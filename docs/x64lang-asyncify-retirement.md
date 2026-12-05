# 退役 asyncify：把 guest 调用栈压平到线性内存（结构性改造）

## 目标

线上 x64-alpine 页面（`web/x64-alpine/`）的 shell 客户机
`busybox-sh-uya.wasm` 不再需要 `wasm-opt --asyncify`：fork 之后父/子都能
从**线性内存里的完整执行上下文**继续，而不是靠 asyncify 把 wasm 栈
unwind / rewind 一遍。

## 为什么现在还在用它

- asyncify 在当前产物里**只有一个用途**：fork 边界。
  `tools/x64lang/build-guest-fast.sh:352-359` 跑
  `wasm-opt -O2 --asyncify --pass-arg=asyncify-imports@env.__x64_host_fork`；
  `docs/c6os-x4d-real-process.md:23-26` 写明"只用于 unwind 和 resume fork
  边界的宿主调用栈"。
- 软 MMU、信号引擎、46/47 的 marshalling 都**不需要**它；agent 模块
  （44.8 MB）也刻意不 asyncify。
- 顺带的事实：lift 已经把**客户机**调用帧放在线性内存里
  （`docs/semantics.md` §5：`rsp` 压返回地址、`%x64.state` 成员 11 记录
  期望返回地址、函数入口校验；间接 `call`/`jmp` 已走
  `@__x64_call(i64 target, ptr %st)` 分发器，见
  `src/x64/machine.c6:1973-1995`）。缺的只是**wasm 帧**那一层：直接调用
  仍是 wasm `call`，所以 fork 点上 wasm 栈很深。
- 代价：构建里 asyncify 一段 ~260 s（整个 guest 重建 ≈ 5 min 的 85%）；
  整模块被插桩（体积/启动/执行开销）；每次改运行时都要重跑一遍。

## 为什么 JSPI 顶不上（文档已有结论）

`docs/c6os-linux-abi-x64lang.md:96-107,137-143`：JSPI
（`WebAssembly.Suspending`/`promising`）只能**挂起/恢复**一个 wasm 栈，
规范不提供复制 continuation。`fork` 的子进程必须"在父进程执行上下文的
副本里继续"，所以 JSPI 不是 asyncify 的替代品。它能替代的只是"宿主异步
等待"那半（当前页面用 SAB + `Atomics.wait` 同步等待，还没用到）。

## 两条真正的路线

1. **压平（本文件的主线）**：guest `call`/`ret` 不再累积 wasm 帧，
   `%x64.state` + guest 栈 + 显式返回栈（都在线性内存里）就是完整可复制
   上下文。实现上要么用 LLVM `musttail` → wasm `return_call` /
   `return_call_indirect`（Chrome/V8 已支持 tail calls），要么退回
   "每个基本块回 dispatcher"（性能代价大得多）。
2. **checkpoint/replay**：在明确可重放的 syscall 边界存档（内存 + 寄存器），
   子进程重建。适用范围受限（不可重放的 I/O 状态、异步 relay 会话），
   作为备选记录。
3. **折中：只压平 fork 可达集**。需要复制上下文的只有"从 `_start` 走到
   fork/clone/vfork 的那条调用链"，即 caller-closure of
   `x64_syscall_dispatch` 里 `X64_NR_CLONE`/`FORK`/`VFORK` 三个 arm。
   其余函数（exec 之后才进入的 applet 内部、永不 fork 的工具代码）继续用
   wasm 直接调用，保住内联和直接调用速度。这个集合在 lift IR 上可以用
   调用图可达性算出来，规模是可测的——很可能是"既去掉 asyncify、又不
   明显变慢"的唯一解。

## 与 asyncify 的对照（"更好"要看维度）

| 维度 | asyncify（现状） | 全量压平 | 只压平 fork 可达集 |
| --- | --- | --- | --- |
| 正常路径速度 | 每个函数入口/调用多做一次 `asyncify_get_state()!=0` 检查；分支几乎总是不跳，开销小 | 每个 guest call/ret 变成**间接分派**，且**阻断跨函数内联**（两个分派点之间的函数无法合体优化），大概率更慢 | 只有 fork 可达集变间接；applet 主体保持直接调用/内联，损失面小 |
| 体积 | 全模块带 asyncify 状态机 + 局部变量落盘代码 | 去掉状态机，但加 dispatcher/显式返回栈、丢内联 | 介于两者之间，倾向更小 |
| 构建时间 | 每次重建 +260 s（asyncify 段），全量重建 ≈ 5 min | 去掉该段 ≈ 40 s | 同左 |
| 上下文可复制性 | 靠 unwind/rewind buffer（有嵌套/大小约束），上下文不是"纯数据" | 上下文 = 内存 + 寄存器 + 显式栈，fork/checkpoint/迁移都是 memcpy 级 | 同左（对需要的那条链而言） |
| 前向兼容 | Asyncify 是 JSPI 之前的过渡方案；与 JSPI 同模块组合别扭 | 与 JSPI 天然组合（JSPI 挂起一个扁平 dispatcher 帧），以后做异步宿主 I/O 的干净底座 | 同左 |
| 风险 | 0（现状） | lifter 大改 + 全部 fork/exec/pipeline/subshell gate 重跑 + 性能不确定 | 中：仍需可达性分析、两套调用约定共存、边界的正确性论证 |

**诚实结论**：它不会"无条件比 asyncify 更好"。在构建时间、上下文可复制
（fork/快照/迁移）、前向兼容（JSPI）上明显更好；在正常路径性能上**大概率
更差**（间接分派 + 丢内联），所以必须先用 spike 量出数字再决定。若量出来
全量更慢，压平 fork 可达集（路线 3）是更可能的落点；再退一步还可以只把
asyncify 收紧到 `add-list`。所有这些都必须在同一套 fork 语义 gate 下
验收，不能只看"ping/shell 还能跑"。

## 实测（2026-12-05，可行性 spike）

- **无 asyncify 的构建本身是通的**：同一 IR/运行时去掉 `--asyncify`，
  26.3 s 出 10,394,637 B（`ee90d095…`），12 个 import 里没有 asyncify 名字、
  仍有 `env.__x64_host_fork`。但一跑就露底：x4d gate 直接
  `TypeError: proc.exports.asyncify_start_unwind is not a function`
  （`forkCount=0`，同一 guest 换成线上 asyncify 版则
  `forkCount=1 execCount=1` PASS）、`echo hi | cat` 超时、
  `check-ping --case pingEchoOne` 陷阱（rc=null）。也就是说
  **adapter 的 `_hostFork`/子进程启动调用 `asyncify_start_unwind`/
  `start_rewind` 这组导出**。这一条当时读成"退役 asyncify 必须改 adapter"，
  落地时证伪了：flat 运行时可以**自己实现同一组导出**（`x64_fork_*`，
  `export_name="asyncify_*"`），adapter 一行不改（见文末结论）。
  另外 `--asyncify` 重建在 300.2 s 内逐字节复现了线上 `d30b3f46…`。
- **压平可行**：LLVM 19.1.4 的 `-mtail-call` + IR `musttail` 确实降成 wasm
  `return_call`/`return_call_indirect`，且允许参数不同（`void(ptr)` 尾调
  `void(i64,ptr)` 可编译），所以冻结的 `@__x64_call(i64,ptr)` 签名不用改。
  lifter 6 文件 +253/−19 的原型（`/tmp/flatstack/flat-call-stack.patch`）在
  静态 fixture 上跑 **250 000 层递归** `depth=250000 result=250007`，与
  native 逐字节一致；同样 fixture 用今天的 lowering 在 **10 000 层**
  就 `Maximum call stack size exceeded`。`wasm-dis` 里 16 个
  `return_call` + 1 个 `return_call_indirect`。Node 24 与 headless
  Chromium 139 都能跑 10M 层尾调用模块。
- **代价**：派发器（二分查找，65 536 行）每次 51.3 ns，直接调用 0.36 ns；
  shell guest 的表约 216 k 行 → 每次**调用和返回**各约 57 ns。这是全量压平
  的主要风险点，必须和 asyncify 的状态检查开销对比后再定。
- **硬要求**（压平后必须补）：调用者的"期望返回地址"现在存在 SSA 临时值里
  跨 wasm `call`，压平后要改成线性内存里的显式返回栈；`syscall` 之后的指令
  要成为块首；signal/init-fini/IFUNC 这类运行时发起的入口需要非尾调用的
  派发变体；`longjmp`/`rt_sigreturn` 要回卷返回栈深度。预计全量落地
  ~700–900 行。
- **更轻的替代路径已原型**：`docs/x64lang-context-switch.md` 的
  "EH 回卷 + floating ret" 不需要压平全部调用，正常路径只在 guest `ret`
  处加一个分支，同样能让 fork 子进程从复制的 `%st` 直接进派发器——如果
  压平的性能测量不理想，这条是首选落点。

## 阶段 1（本轮，只做可行性与失败基线，不动线上路径）

- **P0 失败基线**：按线上配方但去掉 `--asyncify` 重建 shell guest，跑
  fork 相关 gate，记录**具体**怎么坏（异常/陷阱/挂死/结果错误）。
  这是"asyncify 到底买到了什么"的唯一可信证据。
- **P1 压平可行性 spike**：在 lift 产出的 LLVM IR 层证明压平能表达：
  小 fixture（递归 call/ret + syscall + exit）用 `musttail` 间接分派跑通，
  输出与 native 逐字节一致，而且 **wasm 栈不随 guest 递归深度增长**
  （深度大到"攒帧必炸"的量级仍能跑完）。
- **P2 工程分解**：改动文件/行数量级、每次 guest call 的额外成本、
  构建时间变化、对信号引擎（rt_sigframe）、软 MMU、adapter 的
  `_hostFork` 契约（子进程改成"从复制上下文进 dispatcher"）的影响清单。
- P3（不在本轮）：全量改造 + 全部 gate + 重新发布；asyncify 段的移除
  才算完成。

## 验收（阶段 1）

1. P0：无 asyncify 的 guest 能构建；`WebAssembly.Module.imports` 里没有
   asyncify 辅助 import、仍有 `env.__x64_host_fork`；fork/pipeline 测试的
   失败点与错误信息被原文记录。
2. P1：fixture 在 Node 宿主里执行深递归 + fork 语义，输出与 native 一致；
   wasm 反汇编里能看到 `return_call_indirect`（或等价证据）；
   给出"栈深恒定"的测量方法与结果。
3. P2：一份可执行的分解，含每项的前置条件与风险；lifter 改动必须以
   patch 形式落到 `tools/x64lang/patches/`（基线 sha 写清楚），因为
   x64lang 源码树只在 `/tmp`，易失。

## 风险

- 压平把 guest call/ret 变成间接分派，可能明显变慢（shell 启动/交互）。
  必须量化后再决定是否全量上线。
- clang 19.1.4 对 IR `musttail` → wasm tail call 的支持要实测；若不支持，
  压平的实现路径与性能结论都要重估。
- 与 DNS 修复（`docs/x64lang-sendmsg-recvmsg-dns.md`）共用同一个 guest
  重建流程和 runtime 补丁栈：两条线不能同时安装
  `web/x64-alpine/build/busybox-sh-uya.wasm`。本阶段所有产物只在 `/tmp`。
- asyncify 的移除必须与 fork 语义的完整性一起验收：`vfork`、`clone3`
  子进程栈、`execve` 后的实例、`wait4` 状态、以及 fork 后**不 exec**
  的子 shell（管道/子 shell/命令替换）都要在同一轮 gate 里覆盖。

## 结论（M2，2026-12-05）：flat guest 已出厂，asyncify 已移除

`web/x64-alpine/build/busybox-sh-uya.wasm` 现在是**不带 asyncify** 的 flat +
`--preempt` 产物，fork/exec/管道/子 shell 全部在同一个 adapter 下工作，六套
gate 全绿。**adapter 与页面没有为它改一行代码**。

### 产物与构建

```
sh tools/x64lang/build-guest-fast.sh --ir busybox-p.ll --out busybox-sh-uya.wasm \
    --opt O1 --split 0 --jobs 8 --runtime-dir <打过补丁的 x64lang>/wasm --preempt
11 345 262 B   sha256 fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1
构建 191.8 s（3m12 wall，一次 clang -O1 通吃 113 MB IR）
```

`--preempt` 给运行时加 `-DX64_PREEMPT=1 -DX64_FLAT_CALL=1`；IR 里出现
`musttail` 时脚本自己补 `-mtail-call`（wasm 后端不给这个 feature 就报
`WebAssembly 'tail-call' feature not enabled`）。**必须 `--split 0`**：
split 路径的 `llvm-split` 会对 `musttail call void @__x64_call(i64, ptr)`
的参数个数不一致报 `cannot guarantee tail call`（同一份 IR 的 one-shot
`clang` 路径可以，因为 clang 自己带 `-disable-verify`）。
asyncify 段（`wasm-opt --asyncify`）在同等规模上要 ~260 s，所以去掉的是那
260 s；出厂件从 `11 060 056 B` 变成 `11 345 262 B`（+285 206 B，+2.6 %：
多出返回栈、派发器和 mid-block 点，asyncify 自己的 instrumented 代码不比
它们小）。

### fork 到底是怎么断的（此前的三条猜测都不对）

ash 用的是 **`fork(57)` / `vfork(58)`**，不是 `clone(56)` 也不是
`clone3(435)`——给 syscall 默认分支加一次性 nr 记录后直接看到
`nr=0x39`/`0x3a`，而且 `X64_NR_FORK`/`X64_NR_VFORK` 的 arm 一直在调用
`__x64_host_fork()`。主机侧 fork 也确实发生了（`fork parent=1 child=2
snapshot=25.8MB`），子进程随后以 `exit=2` 退出，父进程打印
`sh: can't fork: Function not implemented`。

真正的缺陷在 lifter 的 `emit_syscall()`：它**先**把返回值写进 `%rax`，
**再**做 `@x64_unwind_flag` 展开检查。展开后父/子都靠"重入 `@_start` →
重执行该 syscall 的 leader"恢复，而 syscall 号就住在 `%rax` 里——被返回值
（`-1`）覆盖后，重放的那条 syscall 变成 `nr = -1`，落进默认分支返回
`-ENOSYS`。修法是把结果发布挪到检查之后（`src/x64/lower/int.c6`，一行位置
调整 + 注释）。这也解释了为什么"放宽 `sys_clone` 的 CLONE_VM 检查"毫无
变化：那条路径根本没被走到。

### 已经在源码树里的桥（保留）

* 展开路径把 `%st.rip` 存成该 syscall 自己的地址（只在 flag 非零分支上存
  一次），主机快照后父/子都从这条 syscall 恢复，`__x64_host_fork()` 在
  rewind 状态回答另一个 pid（子进程 0），`stop_rewind()` 清 latch。
* `asyncify_start_unwind/start_rewind` 的形参必须是 `i32`（Asyncify 自己的
  ABI）；写 `i64` 会让 JS→wasm 胶水对非整数 `asyncBuf` 做 `BigInt()` 抛
  `Cannot convert 13730976 to a BigInt`。
* 展开后 `@_start` 走 `x64_sched_unwound()` 的返回路径，不跑 fini；恢复走
  `x64_resume_pending()` → `x64_sched_resume()`。
* `sys_clone` 的 vfork 放宽（`CLONE_VM|CLONE_VFORK`、child_stack=0 当 fork）
  仍然保留，给直接走 `clone` 的 libc 用。

### 验收（全绿，产物就是上面那个 sha256）

| gate | 结果 |
|---|---|
| `check-ping-node.mjs` | PASS（含 127.0.0.1 relay、DNS 名字、Ctrl-C 统计块） |
| `check-shell-netfs-node.mjs` | PASS |
| `check-full-applets-node.mjs --dist …` | PASS |
| `smoke-pipe2-node.mjs --dist …` | PASS |
| `tests/x4d/test-x4d.mjs` | PASS（`forkCount=1 execCount=1 wait4Status=0`） |
| `check-pty-shell-node.mjs` | PASS（27 assertions） |
| `make check-node-suites` | PASS 12/12（105.4 s，与旧件同套） |
| 浏览器整页 `web/x64-alpine/tests/check-full-page.mjs` | PASS（91 image entries，COI isolated，0 reloads） |

外加 fork-after-fork 压力：50 次 `echo $i | cat`（100 fork / 50 exec）、
`sh -c 'sh -c "echo deep"'`、三层 `exec` 链、`ls | sort | head`、以及
33 965 904 B（42×`/bin/busybox`）大文件的写入 + 主机侧 md5 校验
（`7cc77ef8a82ec27b9f9923e6839e8203`，44 fork / 44 exec），全部 `exit=0`、
无陷阱。镜像里没有 `md5sum`/`seq`/`awk`/`dd` applet，所以校验和是在主机侧
对 guest 写出的 VFS 节点算的，`$((...))` 算术在 ash 里也被关掉了——脚本用
字面量列表。

### guest 级开销（同一宿主，`bench.mjs` 只计 `rt.run()`）

| workload | asyncify 出厂件 | flat + `--preempt` | 变化 |
|---|---|---|---|
| shell 启动（`true`） | 8.4 ms | 8.9 ms | +6 % |
| `ls -l /usr/bin`（要 fork） | 140.8 ms | 97.3 ms | **-31 %** |
| 内建循环 20×`echo hi >/dev/null` | 35.3 ms | 28.5 ms | **-19 %** |
| 4×`cat /bin/busybox`（3.2 MB） | 2624 ms | 2468 ms | **-6 %** |
| `sort /bin/busybox`（108 303 行） | 20 698 ms | 18 918 ms | **-9 %** |

压平 + 抢占点比它替换掉的 asyncify 件**更快**：去掉每函数的 asyncify 状态机
比抢占点检查贵得多。`--preempt` 开/关在会 fork 的 workload 上没法直接对比
（非 flat、非 asyncify 的 guest 根本不能 fork）；两个不 fork 的 workload 上
flat 基线（同运行时，`X64_PREEMPT` 关）是 8.1 ms / 27.2 ms，即检查本身在
那里分别是 +0.8 ms / +1.3 ms。

### 仍未做

* `fault-signals` / `ctxswitch-setcontext` 两个系列与本补丁栈无关，没进这条
  五补丁链，仍要各自跑 gate。
* `ctxswitch`/`setcontext`（EH 回卷路线）没有再走：压平已经解决了 fork 上下文
  复制，常规路径也没有变慢，这条路线降级为备选。
