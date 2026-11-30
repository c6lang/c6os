# wasm 指令级 ≠ 抢占式调度

> 结论：**调试器的“指令级单步”不能实现 Linux ABI 的抢占式调度。**
> 能做到的是“指令/基本块级**插桩** + 宿主调度”，但要做到任意指令处
> 中断并**恢复**，需要 wasm stack switching/continuation，或每个任务独立
> 实例 + asyncify/解释器；当前 c6os wasm 后端仍是**协作式**。

## 1. 为什么单步调试不能当调度器

抢占式调度的硬要求：在任意指令处中断当前任务，保存
`PC / 操作数栈 / 局部变量 / 调用栈 / TLS`，切到另一个任务，之后还能
**原样恢复**。

- wasm 没有硬件定时器中断，也没有可投递的异步信号；
- 一个 wasm 实例通常只有一条线性栈；标准里没有“保存/恢复当前调用栈”的
  可移植 API；
- V8 Inspector 的 `Debugger.pause` / `stepInto` 是**停整个引擎**给调试器看，
  不是给宿主一个可恢复的调度点；生产环境不能靠它切任务；
- 调试器停下时，当前 guest 状态在引擎内部，**不能序列化后换任务再恢复**；
  单步每一步都要调试器往返，速度也不可能承载 VPS。

所以“按 wasm 指令级单步”最多是**观察**，不是调度机制。

## 2. 真正能做出抢占点的层次

| 方案 | 抢占点粒度 | 能否恢复当前任务 | 代价/现状 |
|---|---|---|---|
| 协作 yield（syscall/return） | 仅显式点 | 能（任务函数自己返回） | **c6os wasm 现状**，无 CPU 抢占 |
| 编译期插桩：循环回边/函数入口插 `yield` | 基本块/回边 | 需要 stack switching 或每任务独立实例；否则只能让 C 任务返回 | 透明、开销中等；最现实的“近似抢占” |
| Wasmtime fuel | 按指令计数，耗尽即 trap | trap 会展开栈；需 async/fiber/stack switching 才能续跑 | 适合预算/看门狗，不是调度器 |
| Wasmtime epoch interruption | 函数入口/循环头检查 | 同上，trap 展开 | 适合超时/看门狗 |
| 每个任务一个 wasm 实例 + 宿主调度 | 仅在 import/yield 点 | 能切实例；不能切同一实例内部栈 | 内存/通信开销，c6os 单内核模型要拆 |
| 宿主解释器（WAMR/wasm3 等） | 每条 wasm 指令 | 解释器可保存/恢复 PC+栈 | 真指令级，但慢；等于换执行引擎 |
| wasm stack switching / continuation（WasmFX） | 安全点/任意可挂起点 | 能 | 提案/实验阶段，是真正的方向 |

Wasmtime 的 async/fiber 支持可以在**宿主调用**或 epoch 回调处让出，但不是
“任意 wasm 指令”抢占；它也不是 c6os 当前 Node/V8 宿主的能力。

## 3. Linux ABI 语义还差什么

Linux 的抢占依赖定时器中断 + 信号帧 + 内核/用户栈切换。c6os 的 wasm ABI
目前：

- `rt_sigaction`/`rt_sigprocmask` 是**恒成功 stub**，没有真实信号投递；
- `nanosleep` 用 `os_tick_advance()` 推进虚拟时钟，不是把 CPU 让给别的任务；
- `port/wasm/wasm_sched.h` 明确是协作式：“任务函数跑完一段（return 或
  yield）就把 CPU 交回调度循环”，`c6os_run()` 只是跑这个循环；
- 因此 Linux 程序在 wasm 里如果长时间不 syscall（例如 `make` 的编译循环、
  `gzip` 压缩、`git` 打包），会独占执行，直到返回/显式 yield。

## 4. 对 c6os wasm VPS 的可行路线

1. **短期（不改语义）**：保持协作调度；所有阻塞 syscall 都是让出点；
   I/O 密集的 git clone/build 大多能交错。CPU 密集段会饿死其他任务。
2. **近似抢占**：在编译 guest（通用 wasm32-linux 程序）时插入
   “循环回边/函数入口 → `c6os_yield` 导入”的 pass；c6os 调度器在 yield 点
   切换任务。但要恢复被插入点处的 C 栈，仍需要 stack switching 或
   asyncify；否则只能要求任务函数是“可返回”的协作体。
3. **watchdog**：宿主用 Wasmtime epoch/fuel（或 V8 terminate）在超时后
   终止失控实例；这是保护，不是抢占。
4. **真抢占**：等 wasm stack switching/continuation 或采用支持指令计数的
   解释器宿主；届时可做“每条指令/安全点可中断、可恢复”的调度。

## 5. 一句话答复

“指令级单步”只能调试，不能调度；**指令/回边级插桩 + 可恢复栈**
才可能做抢占，而后者不是调试器能力，是执行引擎/编译器变换能力。
在 c6os 当前 Node/V8 + 协作调度器上，Linux ABI 的任意点抢占尚未实现。