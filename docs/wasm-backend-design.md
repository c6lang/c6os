# c6os wasm 后端：运行 uya-agent.wasm（设计稿 v0）

> 目标：把 c6os 内核移植到 wasm 目标（`c6 --emit-llvm → clang --target=wasm32`），
> 在这个后端上**动态加载并运行 uya-agent.wasm**。应用重新编译成 wasm，
> 按 Linux ABI 语义（`@syscall` 号、参数、返回值、`-errno` 约定）编程；网络必须通。
> 不在 c6os 内部塞 wasm 解释器/JIT ——执行引擎是承载 c6os.wasm 的宿主（node /
> wasmtime / WAMR），动态加载通过宿主提供的 instantiate 导入完成。
>
> **最终验收（用户 2026-xx 追加）**：`source ~/opencode-suppurt.conf`（内含
> `UYA_AGENT_BASE_URL=https://opencode.ai/zen/go/v1/`、`UYA_AGENT_API=openai-completions`、
> `UYA_AGENT_MODEL=hy4-flash-free`、API key；该文件只在宿主读取，**不得入库**），
> 在 c6os wasm 后端上运行的 uya-agent.wasm 能执行 `uya-agent "hi"` 并拿到真实
> LLM 回复（不是 mock）。网络链路：wasm socket 导入 → 宿主网络栈（必要时走本机
> http://localhost:2334 混合代理）。
>
> 宿主侧基线已实测：`ss -lntp | grep 2334` 有 hiddify；经代理 `https://api.ipify.org`
> 有出口 IP。`https://opencode.ai/zen/go/v1/chat/completions`（注意 base URL 末尾已有
> `/`，别再拼接出 `//`）**必须带 `x-opencode-session` 头**，否则 400
> `MissingSessionID`；uya-agent 自己会生成该头，P4/P5 的 shim 不要剥掉自定义头。

## 0. 关键结论（先说清楚边界）

1. **现有 `linux/` personality 不能原样搬到 wasm**。它不是"一组 syscall 号"，而是
   x86-64 机器码的二进制兼容层：ring0/ring3、CR3 页表、`syscall`/`int 0x80`、MSR
   LSTAR/FSBASE、ELF64 `PT_LOAD` + auxv + RIP、144B `stat`、1280B `rt_sigframe`。
   wasm 没有特权级、MMU、硬件陷阱、绝对函数地址、可写可执行内存。
   → 保留 Linux 的**系统调用语义**（号表/errno/结构布局），换掉**投递方式**
   （trap → wasm import）和**可执行格式**（ELF64 → wasm module）。
2. **"无解析器"的可行唯一形态**：宿主引擎同时承载 `c6os.wasm` 与 `uya-agent.wasm`；
   宿主 shim 提供 `c6os_instantiate(bytes)` 导入，做模块校验/实例化/import 链接。
   c6os 内部不解析 wasm 字节码。
3. **网络**：wasm 没有 socket。宿主 shim 提供 socket 导入并桥接到宿主 OS 网络栈
   （或 WASI sockets）；uya-agent 自带 TLS，只需 `socket/connect/send/recv/poll/
   getsockopt/getrandom/DNS` 语义即可对外走 HTTPS。
4. **uya-agent.wasm 的生产路径**：Uya 已有 C99 codegen（`src/codegen/c99/`），
   且 `@syscall` 在 C99 路径上写成 `uya_syscallN(...)`；因此走
   `uya build --c99 → clang --target=wasm32-wasi`，把 `uya_syscallN` 实现成
   c6os 的 wasm 导入调用。当前 Uya 工具链**没有**原生 wasm codegen，WAMR
   capability 后端只是魔数校验骨架，都不能直接用。
5. **不可保留的 Linux 语义**：COW fork、mprotect/页保护、硬件信号/ucontext、
   ptrace、真实 ld.so。uya-agent 的 `fork+execve` 用宿主 `spawn` 导入实现等价
   可观察语义（新实例 + 管道 + waitpid/kill），不是真 COW。

## 1. 架构

```
  宿主 (node / wasmtime + shim)
  ┌──────────────────────────────────────────────────────────┐
  │ 共享 linear memory（两模块 import 同一块 memory）        │
  │ imports: tick/console/fs/net/spawn/instantiate/random    │
  │           ↑ 链接        ↑ 链接                          │
  │  c6os.wasm <── syscall imports ── uya-agent.wasm         │
  │  (kernel + abi/wasm-linux)   (@syscall → uya_syscallN)   │
  └──────────────────────────────────────────────────────────┘
```

- `port/wasm/`：纯 C/c6，无 inline asm；tick 与控制台走宿主导入； cooperative
  scheduler（宿主事件循环驱动 `c6os_tick()` / `c6os_run()`）。
- `abi/wasm-linux/`：syscall 号表（`include/c6os/linux_abi.h` 的号沿用）、
  `stat`/`timespec` 等结构布局、参数从线性内存取（不再从 `LxRegs` 取）。
- 动态加载：`c6os_load_module(bytes)` → 宿主 `instantiate` → 得到导出表
  (`_start`/`memory`)，登记为 c6os 进程；`exit` 后宿主回收实例。
- 网络：`socket/connect/bind/listen/accept/send/recv/poll/getsockopt` 等走宿主
  socket 导入；`getaddrinfo` 可用宿主导入或 uya-agent 自带 DNS（UDP socket）。
- 安全边界：显式 manifest（允许的文件路径、host、端口、子进程白名单）。

## 2. 分解与验收（按序施工，每步可独立验收）

| 任务 | 内容 | 验收命令 / 期望 |
|---|---|---|
| **P0** c6→wasm 编译可行性 | 最小 c6 TU 经 `--emit-llvm` → `clang --target=wasm32-unknown-unknown` → `.wasm`，node 运行打印；查静态初始化器 `ptrtoint` 拒绝、构造器、指针宽度 | `bash tools/wasm-probe/run-c6.sh` → `wasm-c6-ok` |
| **P1** Uya→wasm 编译可行性 | 最小含 `@syscall` 的 Uya 程序走 `--c99` → `clang --target=wasm32-wasi`，`uya_syscallN` shim 转宿主导入，node 运行打印 | `bash tools/wasm-probe/run-uya.sh` → `wasm-uya-syscall-ok` |
| **P2** c6os wasm 内核骨架 | `port/wasm` + `abi/wasm-linux` 最小集（write/read/exit/clock/nanosleep/brk），内核调度在 wasm 下跑起来 | `make check-wasm-core` → `PASS: wasm core` |
| **P3** 动态加载 + 宿主 shim | `c6os_instantiate` 导入、进程登记、模块生命周期；加载 P1 的最小 app 并运行 | `make check-wasm-load` → `PASS: wasm dynamic load` |
| **P4** 网络通 | socket 导入 + 本地 echo/mock LLM 网关；最小 wasm app 经 c6os 发 HTTPS/HTTP 成功；确认 `https://opencode.ai/zen/go/v1/` 可达（必要时经 localhost:2334 代理） | `make check-wasm-net` → `PASS: wasm net` |
| **P5** uya-agent.wasm 端到端 | 全量 Uya 源码 C99→wasm；`--tui-demo` 离线跑通；mock 网关 e2e；**最终** source `~/opencode-suppurt.conf` 后执行 `uya-agent "hi"`，拿到真实 LLM 回复 | `make check-wasm-uya-agent` → demo + `PORTABLE-OK`；`make check-wasm-uya-live` → 输出非空且非 mock |

## 3. 风险与对策

- **c6 IR 重定向到 wasm32**：P0 实测可行，但有绕行：本机 c6 0.6.6
  (`/home/winger/.local/bin/c6`) 默认 IR 带 124 行 x86-64 `module asm`（需剔除）、
  指针按 64 位建模、函数指针静态初始化器被 wasm32 拒绝。
  **更优路径**：本机另一份较新的 c6c `/home/winger/c6/tcc/c6` 已实现
  `l_arch_wasm()` / `@__llvm_init` / `llvm.global_ctors`，支持
  `--target=wasm32-unknown-unknown`（P0 旁证已验证 `sizeof(void*)=4`），
  P2 优先用它，免掉 grep 后处理；若不稳定再用 `--emit-ctu` + clang 直编 C99。
  构造器在裸 wasm 里只在首次调用导出函数时执行，必须显式导出 init。
- **静态函数指针初始化**：wasm 拒绝 `ptrtoint` 静态初始化；必须让 `@__llvm_init`
  构造器在 `_start` 前执行（c6os 现在不跑构造器）。
- **32 位指针 vs 64 位 VA 常量**：现有 `STACK_TOP=0x7fffffffe000` 等越界；
  `config.h` 的布局常量移到 `abi/wasm-linux` 并给 wasm 专用值（共享线性内存内偏移）。
- **uya-agent 体量与 C99 路径**：15.2 万行、182 TU；C99 codegen 的 split-C /
  libc stub 需适配；P1 先做最小闭环再上全量。
- **fork/execve**：真 fork 不可行；用 spawn 导入 + 管道 + waitpid 保留可观察语义；
  `run_shell` 工具的超时 SIGKILL 用宿主 kill 导入。
- **网络**：宿主 socket 导入 demeanor 与 Linux errno 的映射要逐条核对；P4 用本地
  mock 网关验，再验真实 HTTPS。

## 3.5 实测进展（P0/P1/P1b，均已单独提交）

- **P0**：`bash tools/wasm-probe/c6/run.sh` → `wasm-c6-ok`。`c6 --emit-llvm → clang
  --target=wasm32 → node` 可行；本机 `/home/winger/c6/tcc/c6` 已支持
  `--target=wasm32-unknown-unknown`，为 P2 首选编译器。坑：x86-64 `module asm`、
  `ptrtoint` 静态初始化器被拒、构造器仅在首次调用导出函数时执行、指针 32 位。
- **P1**：`bash tools/wasm-probe/uya/run.sh` → `wasm-uya-syscall-ok`。最小 Uya 程序经
  `--c99` → wasm32，`@syscall` 落成 `uya_syscallN`，经 `uya_windows_syscall` 导入
  `env.uya_wasm_syscall(nr,a1..a6)` 到 JS，实测 nr=1/write 的 payload 正确。
- **P1b**：`bash tools/wasm-probe/uya-full/run.sh` → `wasm-uya-full-ok`。
  **全量 uya-agent（196 个 .uya，35MB 单 TU C）编成 17MB wasm**，node 实例化并跑到
  首个 syscall（nr=186/gettid）。必须用 agent 自带 `/home/winger/uya-agent/uya/bin/uya`
  启动器（系统 uya 的 stdlib 缺 `DnsWaitPump`）；生成 C 需后处理（fakeinc、移除 6 处
  x86 内联汇编、`__builtin_return_address`）。

**P5 启动约定**：P1b 的 harness 把 `uya_win_envp` 等 extern 一律返回 0，只能跑到首个
syscall。真跑 `"hi"` 时，宿主必须在 agent.wasm 线性内存里写入 argv/envp 字符串与
NULL 结尾的 `char*[]`，让 `uya_win_envp()` 返回该数组地址；env 内容在运行时从
`~/opencode-suppurt.conf` 解析（只读、绝不入库），至少包含 `UYA_AGENT_BASE_URL`、
`UYA_AGENT_API_KEY`、`UYA_AGENT_MODEL`、`UYA_AGENT_API`、`UYA_AGENT_CONTEXT_WINDOW`。
`argv` 至少要能让入口把 `"hi"` 当 prompt（headless 路径，不用 TUI/PTY）。
x-opencode-session 头由 uya-agent 自己生成，shim 不得剥掉。

**统一接口约定**：uya-agent.wasm 只导入 `env.uya_wasm_syscall(nr,a1..a6)->i64`；
宿主 shim `tools/wasm-host/imports.mjs` 的 `makeImports({c6os})` 优先把它转发给
c6os.wasm 导出 `lx_syscall_wasm(nr,a1..a6)`，未提供时用 JS 默认实现（供 P4 独立验收）。
P2 的 `abi/wasm-linux` 必须导出同名符号并沿用 Linux x86-64 号表与 `-errno` 约定。

## 3.9 端到端验收结果（P5）

`make check-wasm-core && make check-wasm-load && bash tools/wasm-host/run.sh &&
make check-wasm-uya-live` 全绿；末行实测：

```
PASS: wasm uya-agent hi (reply: Hi! HowcanI help you today?I'm inchat mode, ...)
```

证据链：agent.wasm（17MB，全量 Uya C99→wasm32）经 `c6os_module_load/start/step/exit`
在 c6os.wasm 里动态装载运行；agent 的 `env.uya_wasm_syscall` 转发到 c6os 导出的
`lx_syscall_wasm`（跨线性内存拷贝）；c6os 的 `c6_wasm_fs_*/socket_*` 导入由
`tools/wasm-host/imports.mjs` 接到宿主 DNS（UDP 53）/TLS/HTTP CONNECT(localhost:2334)。
真实 `source ~/opencode-suppurt.conf` 后发往 `opencode.ai/zen/go/v1/chat/completions`，
回复非 mock；API key/session/token 不入库、不入日志。

已知边界（不阻塞 hi）：部分文件 syscall（resolv.conf/TOFU 等）仍 ENOENT；
PTY/TUI、fork/exec 工具调用仍是 stub；回复分片拼接偶有空格缺失。

## 4. 明确不做

- 在 c6os 内嵌 wasm 解释器/JIT（用户明确不要）。
- 未修改的 x86-64 ELF 二进制兼容（这是旧 `linux/` personality 的目标，与 wasm 无关）。
- 多 ABI 同时在线；COW fork、页保护、ptrace、硬件信号帧、
  真实 `ld.so` 动态链接。
