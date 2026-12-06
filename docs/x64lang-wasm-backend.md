# x64lang 原生 wasm 后端（direct backend）

## 目标

给 x64lang 增加一个**原生 wasm 后端**：从 x86-64 直接发射 wasm32 字节码，
不再经过「x86-64 → LLVM IR → clang -Oz → wasm」这条链。产物必须满足与现
有 IR 链**相同的 guest ABI**（同样的导入/导出/内存布局/软 MMU 语义），因而
现有 host、adapter、firmware、动态模块机制全部照用。

动机（实测，钉在 `run-Et7xxG/guest.wasm`，43,130,864 B，code 41,154,772 B）：

- 当前 IR 链：318,738 条 x86 指令 → 129 B wasm/指令，其中地址机制（const
  36.5% + locals 24.1% + arith 11.3% + control 9.4% + global 7.4% + cmp 1.7%
  ≈ 66%，约 27 MB）主要是被内联到每个访存点的软 MMU 翻译；`%st` 寄存器流量
  只占 ≤8%（mem2reg 已经做过），lazy flags 只值 0.2%。
- 直出原型（`/tmp/directwasm/emit.mjs`，WAT + binaryen 136）：覆盖 busybox
  87.6% 的指令，投影 code 4.6–6.2 MB（中位 5.2 MB）、镜像 6.5–8.1 MB（中位
  7.1 MB，约 6x 小），9.4–20.2 B/指令；未覆盖部分用一条 `call $slow` 兜底。
- 中间一步（把软 MMU 走 outline 成 `noinline`）在现有 IR 链里就能拿到 4x，
  与直出后端不冲突，两者可以同时做。

## 架构

```
           ┌────────────── src/x64/wasm/encode.c6   字节码发射器（LEB128、
           │               section、type/func/code/data/elem/import/export）
 x86-64 ──┤
           ├────────────── src/x64/wasm/lower.c6    x64 → wasm 降级（GPR/标志/
           │               访存/分支/调用），复用 decode + lift 的块划分
           │
           └────────────── src/x64/wasm/module.c6   函数/模块组装：locals 分配、
                           分派器、elem 表、热函数直出 / 冷函数回退表
```

- **编码器**：纯 c6，不依赖 clang/binaryen/wabt。API 以「函数体 builder」为
  单位：`w_begin_body` / `w_local_get` / `w_i32_const` / `w_if` / `w_br_table`
  / `w_end` …，最终 `w_finish_module` 产出 `u8[]`。所有长度写两遍或回填
  （先留 5 字节 LEB，再截断）。
- **降级**：x86 的 16 个 GPR、RIP、RFLAGS 映射成 wasm locals（不落内存），
  guest 栈仍在 guest 内存里；flags 用 lazy 方案（记录最后一次写 flags 的操作，
  `jcc`/`setcc`/`adc`/`sbb` 时才物化）；访存走与 IR 链一致的软 MMU 语义
  （窗口表 + 越界 trap），窗口命中时退化成裸 `i64.load/store`。
- **控制流**：每个 x86 函数一个 wasm 函数；块内直落，条件跳转 `br_if`，
  间接跳转/switch 走 `br_table` + 边界 trap（对应现有 reason 4）。跨函数调用
  在同模块内用 `call`，跨模块（动态 DSO）走共享 imported table + 运行时的
  addr→slot 映射（已落地的 module/rtld 基础设施）。
- **兜底（hybrid）**：不在 v1 子集里的指令或函数，整函数交给现有 IR 链编成
  一个 wasm 模块，经共享 table 调用；直出模块里对它的调用是一条 `call_indirect`。
  这样覆盖率不必等子集补齐，第一版就能跑真程序，且直出/回退比例可度量。

## 子集 v1（按 busybox 频次排序）

整数 ALU（add/sub/adc/sbb/and/or/xor/neg/not/inc/dec/cmp/test）、mov/movzx/
movsx、lea、移位/循环移位（含 imm 与 cl 形式）、imul（单/双/三操作数）、
mul/div/idiv、push/pop（guest 栈）、jcc/jmp/call/ret、setcc/cmov、cdqe/cqo、
nop/endbr64、syscall、rdtsc 级别的无害指令。

明确不在 v1：x87/SSE 浮点、字符串指令、复杂 SIMD、signal 返回、TLS 的
general-dynamic（这些整函数回退 IR）。

## 里程碑

| 里程碑 | 内容 | 验收 |
|---|---|---|
| D1 | 编码器 + 垂直切片：hello fixture 直出可运行 wasm | `WebAssembly.validate` 通过；与 IR 链同样 stdout/exit code；`tests/insns.sh` 不受影响 |
| D2 | m2 fixtures（hello/sumloop/args/aluops）直出，与 IR 链逐字节输出一致 | `tests/run.sh` 里新增的直出对照用例全绿 |
| D3 | 覆盖度量 + 回退：busybox 每函数分类，直出/回退比例与体积/速度报告 | 真 guest 能跑 `busybox echo hello`（或明确列出回退函数清单） |
| D4 | 驱动集成：`--backend=ir\|direct\|hybrid`（默认 ir，行为不变），stats 行 `backend=` | 默认产物 hash 不变；直出用例进 `tests/run.sh` |
| D5 | 速度/体积收尾：outline 软 MMU、窗口免翻译、`-Oz` 级常量折叠 | 镜像 ≤ 12 MB（D5 目标）与 guest 基准对照 |

## 风险与约束

- wasm 是结构化控制流：x86 的任意跳转必须先划块；块划分复用 lift 已有的
  leader 集合，新增「直出边界」分析。
- 栈帧/red zone/信号栈：v1 只支持不依赖信号的函数，其余回退。
- trap 语义必须与 IR 链一致（同一个错误串、同一个 reason 编号），否则 host
  侧的 reason 4 处理与测试会分叉。
- 不允许出现「静默跳过」：任何未降级的指令都必须是显式回退或显式 trap。
- 依赖：动态模块/共享表/rtld 已在 x64lang `6b816fc` 落地；直出模块要复用
  同一套导入导出约定（`env.__indirect_function_table`、同一 memory 尺寸）。