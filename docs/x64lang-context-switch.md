# 在 lift 模型里真正支持 setcontext/swapcontext（并顺手解绑 fork 的 asyncify）

## 症状

`setcontext`/`longjmp`/`swapcontext` 这类"跳到恢复出来的 rip"的路径，在
lift 模型里会走 `@__x64_call(i64 target, ptr %st)`（`src/x64/lift/dispatch.c6`
——对 `@x64_dispatch_addr` 做二分查找，覆盖函数入口、函数内基本块首、运行时
trampoline）。目标块能正常开始执行，但**被放弃的那段 wasm 调用链不会被回收**：
wasm 帧只在 wasm `ret` 时弹出，而 setcontext 是永久的跳转。于是每切换一次
上下文，wasm 栈就多压一截，`swapcontext` 循环 N 次后必然
`Maximum call stack size exceeded`/陷阱。这就是"能跳一次、不能长期切换"的
全部原因，也是 asyncify 在 fork 路径上存在的原因（asyncify 的 unwind/rewind
是在替我们保存并回卷 wasm 帧）。

## 关键事实（决定了修复可以很便宜）

1. **块首是自包含的**。lift 出来的每个 guest 基本块只从 `%x64.state`
   （寄存器/rip/flags）和线性内存取值，块内临时值都是 SSA 局部，**没有跨块
   活的 wasm 局部**。这不是我们新加的要求：间接 `jmp`/`call` 走
   `@__x64_call` 落到"函数中间的基本块首"时，本来就必须满足它（
   `dispatch.c6` 的表里就有 mid-function block leader）。所以
   **"只给 %st + 内存就能在任意块首恢复执行"已经是现状保证**。
2. **客户机调用栈是真的**：`call` 在 `[rsp]` 压返回地址、`ret` 弹回并核对
   （`docs/semantics.md` §5）。返回地址本身就是合法的可派发地址。
3. **派发表已经支持"运行时 trampoline"**（`@x64_dispatch_kind = 1`，调用后
   自己弹客户机帧）。把 musl 的 `setcontext`/`swapcontext` 符号挂成运行时
   trampoline 是**加行数据，不是新机制**。
4. 已构建的 shell guest 里 asyncify 只作用于 `env.__x64_host_fork`，但模块
   **已经导出** `asyncify_start_unwind/stop_unwind/start_rewind/stop_rewind/
   get_state`——所以"今天就要 swapcontext"存在一条 plan B（见下）。

## 修复方案：EH 回卷 + floating 模式

三件事，彼此独立可分期：

### 1. 回卷原语：wasm 异常（零插桩）

- 运行时入口（host 调进来的 `__x64_run(st)` 之类）用 `try_table`/`catch`
  包住对 `_start`/`@__x64_call` 的调用，捕获专用 tag `x64_ctxswitch`。
- `setcontext`/`swapcontext`/fork 子进程启动都只做一件事：把目标上下文
  （rip/rsp/GPR/flags）装进 `%st`，然后 `throw x64_ctxswitch`。
- wasm EH 的异常在 wasm↔wasm 帧之间由引擎原生传播，**中间函数不需要任何
  landing pad / 插桩**——这是它比 asyncify 便宜的根本原因。落到 `try_table`
  之后由运行时决定从哪儿继续（`@__x64_call(st.rip, st)`）。
- 需要验证：本工具链（clang 19.1.4 + wasm-ld + wasm-opt）能发/能过 tag，
  Node 24（V8）与页面用的 Chromium 默认打开该提案。

### 2. floating 模式：让"没有 wasm 帧的链"能正确 ret

父链的 wasm 帧已经被回卷掉，恢复出来的链再执行 guest `ret` 时不能再
`ret void` 回到不存在的 wasm 调用者。给 `%x64.state` 加一个 `floating`
标志，`emit_guest_ret`（`machine.c6`）在弹出/核对返回地址之后按标志分流：

```
if (st.floating) {  call @__x64_call(popped_retaddr, st);  ret void  }
else             {  ret void  }        ; 现状
```

- 正常路径代价：每个 guest `ret` 多一次 load + 一个几乎不跳的分支。
- floating 模式下跳过 member 11（`RET_EXPECTED_MEMBER`）的入口/出口核对：
  那个成员是用来抓"不可能由 `call` 产生的帧"的调试检查，而 floating 模式的
  帧来自内存里的真实 `[rsp]`，不是 wasm 调用链。
- 一旦进入 floating，整条链的 ret 都走派发——就是"按需变慢"的线程化解释器；
  不需要把整个模块压平，直接调用与内联在非 floating 代码里完整保留。

### 3. 符号挂接：把 ucontext 的跳转点交给运行时

`getcontext`/`makecontext` 是纯内存操作，可以继续由 lift 出来的客户机汇编
执行；真正要拦截的是两个"跳"：`setcontext(ctx)` 和 `swapcontext(oucp, ctx)`。
在 `lf_build_dispatch` 里把这两个符号地址加成 `kind = 1` 的运行时
trampoline，运行时实现：

- 把当前 `%st` 的 GPR/rsp/rip/flags 写进 `oucp` 的 mcontext（布局按
  musl x86-64 的 `ucontext_t`：`uc_mcontext.gregs[REG_R8..RIP]` 顺序 +
  `uc_sigmask`，sigmask 至少要被保存/恢复成 rt_sigprocmask 一致的东西）；
- 从 `ctx` 读回 GPR/rsp/rip/flags 写进 `%st`，置 `floating = 1`；
- `throw x64_ctxswitch`。

`longjmp` 可以走同一机制的简化版（它只需要回卷+跳），但先别动：
平铺（flat/preempt）客户机的 longjmp 已经在 `preempt-sched` 系列里单独修过
——它不改 member 12 的语义，而是在 setjmp 调用点把 `{ret_top, expected, rsp}`
记进 `@x64_ljsave`、由 `x64lj<addr>` 续点恢复返回栈深度
（`docs/x64lang-preemption.md` §1.1）。注意本系列把 member 12 当作 `floating`
标志，和那边的 `ret_top` 抢同一个成员：两系列不能直接叠加，合流时得先把
`floating` 挪到别的成员。

## 收益

1. `setcontext`/`swapcontext` 在 lift 模型里**真正可用**，切换次数不再
   = wasm 栈深度。
2. 同一套原语可以直接给 **fork 子进程**用：子实例不需要 asyncify 的
   rewind buffer，只要"复制线性内存 + 复制 `%st` + 从 fork 返回地址
   `@__x64_call` 进 floating 模式"。于是
   `tools/x64lang/build-guest-fast.sh` 的 `--asyncify` 段整段消失
   （省 ~260 s/次构建 + 去掉全模块插桩），`docs/x64lang-asyncify-retirement.md`
   的 P3 也就有了比"全量压平"更轻的落点。
3. 快照/迁移/checkpoint 变成同一件事的特例。

## 与"全量压平"的取舍

| 方案 | 正常路径代价 | 切换后正确性 | 改动面 | asyncify 能否去掉 |
| --- | --- | --- | --- | --- |
| 全量压平（S1 在验） | 每个 call/ret 都间接派发，丢跨函数内联 | 是 | lifter 大改 | 能 |
| **本方案（EH + floating）** | 每个 ret 一次 load+分支；call 保持直接调用/内联 | 是（块首自包含） | 运行时 + 派发表加行 + `emit_guest_ret` 分支 | 能 |
| asyncify（现状） | 每个函数一次状态检查 + 全模块状态机 | 是 | 无 | 否 |

## 风险与待验证

- **EH 提案可用性**：引擎/工具链任一侧不支持就退化成"flag 链"（每个调用点
  检查 pending 标志后返回，和 asyncify 同量级但省掉 locals 落盘），或者退回
  全量压平。
- **member 11 / 入口检查**：floating 模式要明确跳过哪些检查，不能放松
  非 floating 的检查（那是调试价值）。
- **信号路径**：`rt_sigframe`/`sigreturn` 也是"恢复上下文再跳"，要用同一
  机制统一，否则会出现两种恢复语义；至少不能互相破坏。
- **fork 子实例**：`%st` 快照必须包含 floating、rsp、rip、GPR、flags 和
  软 MMU 的 per-process 状态（页表/窗口由现有 adapter 快照负责）。
- **`uc_sigmask`**：musl 的 `swapcontext` 会 `rt_sigprocmask`；在 lift 模型里
  信号掩码归运行时管，要保证读写它和客户机看到的一致。
- **性能回归**：ret 分支对所有 applet 生效，要用 `top -b -n 3`/`sort` 之类
  的 call-heavy 场景量一遍（与 S2 的 asyncify 代价表对照）。

## 实测证据（2026-12-05）

- **诊断**（手写 asm fixture，x64lang lift → wasm，Node 宿主）：
  `getcontext`+`setcontext` 单次恢复 → `SINGLE-OK` rc 0；同一 fixture 把恢复
  地址改成"函数中间但不是块首"→ 派发器 reason 4 陷阱（说明**恢复的 rip 必须
  是派发器表里的地址**，即函数入口或块首）。双向 `swapcontext` 循环：
  node 栈 984 KB 时 **2659 次**通过、2660 次
  `Maximum call stack size exceeded`；栈上限 984→6000 KB 时次数
  2659→5600→8500→11550→17500（**线性**），`wasm-ld -z stack-size=16 MiB`
  无影响（限制来自 V8 的 JS 主栈）——这就是"每次切换漏一截 wasm 栈"的定量
  证据。走完整 c6os 内核路径时同样表现（2500 通过 / 2550 溢出）。
- **修复原型**（`/tmp/ctxfix`，lifter 补丁 `ctxswitch.patch`）：LLVM 19 只有
  **legacy EH**（无 `try_table`/exnref），入口一个 landing pad +
  `catch_all`，展开靠 `llvm.wasm.throw`；除了这**一个** pad，其它所有 wasm
  帧零插桩。实测 10^6 次切换 1.48–1.81 s、10^7 次 14.9 s 无溢出；同样的 IR
  把 throw 换成今天的 `call @__x64_call` + `ret`（负对照）在 **2239 次**
  处溢出。Chromium 139 里同一模块 10^6 次 1994.9 ms 通过（`PRM-OK`），
  legacy EH 在 Node 24 与 Chromium 139 都**默认开启**。
- `floating` 分支在真实 lift 产物上验证过：`emit_guest_ret` 里
  `br i1 %isfl` → `x64flout`（弹 `[%rsp]` 后 `call @__x64_call`）或原
  `ret void`；基线/补丁/强制 floating=1/再过 `wasm-opt -O2` 四种都能跑出
  `EXITCODE: 42`，lifter 自身回归 `ok=57 fail=0 skipped=12` 与未打补丁一致。
- 剩下的坑：LLVM 19 只给**一个硬编码 tag** + `catch_all`（想要专用
  `x64_ctxswitch` tag 需要 exnref/更新 LLVM、libc++abi 的
  `__wasm_lpad_context`，或链接后改 tag 段）；以及 fork 的 `%st` 快照、信号
  路径统一都还没做（`ucontext_t` 编组本轮已做，见下）。

## C2 完成：`getcontext`/`setcontext`/`swapcontext` 落地（2026-12-05）

补丁 `tools/x64lang/patches/ctxswitch-setcontext.patch`（7 文件，+633/−28，
`patch -p1` 干净地落在 `main` 的 x64lang 基线上）。要点：

- **`ucontext_t` 布局从真机机器码读出**（glibc 2.38：`getcontext` 0x401d0、
  `setcontext` 0x42220、`swapcontext` 0x4d510）：`uc_mcontext` 在 0x28，
  `gregs` 顺序、`rip` 存"保存调用的返回地址"、`rsp` 存 +8、12 个 GPR、
  `%rax` 恒 0、掩码在 0x128（经 `rt_sigprocmask`）。
- **运行时**：`getcontext`/`setcontext`/`swapcontext` 作为 kind-1 派发行，
  离开方式是 `throw`；`@__x64_run` 接住后置 `%x64.state` 的 member 12
  `floating` 并 `call @__x64_call(%rip)` 重入；外来异常按身份 `rethrow`
  （已验证 `rethrow identity: true boom`）。
- **构建耦合**：`-fwasm-exceptions` 与 `-DX64_CTXSWITCH=1` 由
  `scripts/build-wasm.sh` 按**产物**（IR 里有无 `catchswitch`）自动加，不是
  全局开关——没有 ctx 原语的模块 import/export 列表不变。

### 独立复验（monitor 侧重跑，非 worker 自述）

- `cp -a` 基线 → `patch -p1` → `./build.sh`：lifter 二进制
  `sha256 1fad2563…` 与 worker 树**逐字节相同**，基线是 `710f6581…`。
- `SWAPS=1000000`：`ctx_switches=999999`，Node 24（1144.9 ms），
  `--stack-size=600` 也照样 1e6（1132.3 ms）；未打补丁的 lifter 在
  2659 次处 `Maximum call stack size exceeded`；把 throw 关掉
  （`-DX64_CTX_NEG=1`）在 4000 次处 FAIL。
- 再过 `wasm-opt -O2` 仍是 1e6 次 / 1186.3 ms；headless Chromium 139
  `SINGLE-OK`、`switches=1`（`CHROMIUM-MATCH`）。
- **代价**：≈1.08–1.14 µs/次切换；call/ret 热循环（5e6 次调用）
  186.3/187.2/187.4/189.2/198.6 ms vs 基线 178.9/179.5/182.1/185.2/290.1
  → **约 +2~4%**；无调用的循环测不出差别。
- **诚实的回归账**：LLVM 19.1.4 把每个 `catchpad` 都降成 `catch_all`；
  x64lang 自身 `tests/run.sh` 是 596 ok/33 FAIL，基线 600 ok/29 FAIL，多出的
  4 个全部来自一个**基线就存在**的前端 bug（`badop` 消息在 throw 与 print
  之间悬垂：基线把消息截到 48 字符，这棵树打成空串；在**基线**里加一行无关
  `fprintf` 也同样"修好"）。没有跨过这个块的 pass→fail。

## 阶段

- C0 诊断（已完成，见上）：确认"单次可用、循环 N 次溢出"以及溢出的 N、
  错误文本。
- C1 不变量验证（已完成）：块首自包含、`[rsp]` 返回地址可派发、EH 在
  工具链/引擎可用。
- C2 原型（**已完成**，见上）：`getcontext`/`setcontext`/`swapcontext` +
  10^6 次切换无 wasm 栈增长，Node/Chromium 一致，给出 `rsp`/`rip` 编组与
  `floating` 重入的 IR 形态。
- C3 fork 解绑：`_hostFork` 子实例改走"复制 `%st` + floating 进派发"，
  去掉 `--asyncify`，全套 fork/exec/wait/pipeline/subshell gate 通过。
- C4（新，SMP/抢占的前置）：`@__x64_run` 的 catch 循环就是任务调度的出口，
  真抢占调度要求"块首/回边预算检查 → `@__x64_preempt`"与这套 throw 重入
  合流；见 `docs/x64lang-smp-feasibility.md` 与抢占任务文档。
