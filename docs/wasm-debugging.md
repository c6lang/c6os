# wasm 程序单步调试（c6os / uya-agent / 通用 wasm32-linux）

> 前提：c6os 不内嵌解释器/JIT；单步能力来自**承载 wasm 的引擎**
> （Node/V8、浏览器 V8、Wasmtime/WAMR）。所以“调试器”要么是 V8 Inspector，
> 要么是引擎的 GDB/LLDB stub，而不是 c6os 里的一个调试模块。

## 0. 先分清四种“单步”

| 层级 | 粒度 | 需要什么 | 本仓库现状 |
|---|---|---|---|
| 系统调用边界 | 一条 syscall | 宿主 import 的断点 | **最实用**，现在就可用 |
| wasm 指令 | 一条 wasm op | 引擎 debugger | Node/V8 Inspector 可用 |
| 源码行 | C/Uya 行 | `-g` DWARF + 引擎 DWARF 支持 | 当前未开 `-g` |
| 调用/事件追踪 | 函数/系统调用序列 | 插桩或 trace | `UYA_WASM_TRACE=1` 已有 |

## 1. 系统调用边界单步（推荐先做）

agent 的所有 guest syscall 都经过 `tools/wasm-host/run-agent.mjs` 的
`agentSyscall()`；c6os 侧则经过 `c6env` 的 `c6_wasm_*` import。把断点设
在这里，等于“以 syscall 为指令”单步，不会被 wasm 指令流淹没。

```sh
# 在真实 tty 里起 TUI，并在 JS 入口前暂停
node --inspect-brk tools/wasm-host/run-agent.mjs --tui
```

- 打开 `chrome://inspect` → target `run-agent.mjs` → Sources；
- 在 `agentSyscall()`、`c6env.c6_wasm_read/write/socket_*`、`ttyWinRead()`
  上设断点；条件断点可用 `nr === 45`（recv）等；
- Step Over 把 syscall 当原子操作；Step Into 会进 c6os 的 wasm 代码；
- 在 Console 里用 `SYSNAMES[nr]`、`agentInstance.exports.memory`、
  `Buffer.from(agentInstance.exports.memory.buffer).subarray(ptr,ptr+n)` 看参数/缓冲区；
- 用 `UYA_WASM_TRACE=1` 先打印 syscall 序列，再决定断在哪一条。

headless 同理：

```sh
node --inspect-brk tools/wasm-host/run-agent.mjs
# 等断点后继续，跑 uya-agent hi
```

## 2. wasm 指令级单步（Node/V8 Inspector）

两种入口：

1. **Chrome DevTools**：`chrome://inspect` → 选中 node target → Sources →
   左侧会列出 `wasm://wasm/...` 模块（c6os.wasm 和 agent.wasm 各一个）。
   点开是 wasm 反汇编；行内断点 + Step Into/Over/Out 就是指令级单步。
2. **CDP 脚本**（适合自动化/CI）：

```js
// 伪代码：任何 CDP 客户端（本仓库 check-*.mjs 已有实现）
await cdp.send('Debugger.enable');
// Debugger.scriptParsed 事件里 url 以 wasm:// 开头的就是 wasm 模块
await cdp.send('Debugger.setBreakpoint', {
  location: { scriptId, lineNumber, columnNumber },
});
await cdp.send('Debugger.stepInto');   // 单步
await cdp.send('Debugger.evaluateOnCallFrame', { callFrameId, expression: '...' });
```

- `wasm://` 的 line/column 对应 wasm 函数体偏移，不是 C 源码行；
- 本仓库的 `tools/wasm-browser/check-*.mjs` 已经有 CDP 连接，可复用；
- 浏览器页面调试 worker：DevTools → Sources → Workers →
  `host-worker.js`；或在 `chrome://inspect/#workers` 单独挂 worker。

## 3. 源码行级单步

### 3.1 需要的构建条件

```sh
# 对 clang 生成的 C/wasm（agent、BusyBox、通用 wasm32-linux）
clang --target=wasm32 ... -g -O0 -fno-omit-frame-pointer ...
# 链接时不要 strip；wasm-ld 默认保留 .debug_*

# 对 c6os 内核（c6 -> IR -> clang）
# Makefile 的 WASM_CLANGFLAGS 加 -g；但 c6 目前不产 .c6 的 DWARF 行表，
# 只能得到 wasm/生成 IR 级调试信息，不能按 .c6 源码行单步。
```

当前 `tools/wasm-probe/uya-full/run.sh` 只用了 `-O0`，**没有 `-g`**；
`build/wasm-probe/uya-full/agent.wasm` 没有 DWARF（`llvm-dwarfdump` 为空）。
想按生成 C（`build/wasm-probe/uya-full/agent.wasm.c`）单步，先加 `-g`；
想按 `.uya` 单步，还需要 Uya C99 codegen 产 `#line`/DWARF，当前没有。

### 3.2 引擎

- **V8/Chrome DevTools**：支持 wasm DWARF，可在 Sources 里按 C 源码设断点；
  对 Node 的 inspector，wasm disassembly 一定可用，DWARF 源码视图取决于版本。
- **Wasmtime + LLDB（官方支持）**：
  ```sh
  clang foo.c -g -o foo.wasm
  wasmtime run -g 1234 foo.wasm
  # 另一终端（需要带 wasm 支持的 lldb，wasi-sdk 自带）
  /opt/wasi-sdk/bin/lldb
  (lldb) process connect --plugin wasm connect://127.0.0.1:1234
  (lldb) b my_function
  (lldb) continue
  ```
  这是 guest-only 单步；`-D debug-info` + `gdb/lldb -- wasmtime run ...`
  还能同时调宿主。注意：本仓库的 c6os/agent 宿主是 **JS**，Wasmtime 要能跑
  它们，得先用 Rust/Wasmtime 重写 `c6_wasm_*`/`uya_wasm_syscall` 这些 import
  （现有 `tools/wasm-host` 是 Node 版，不能直接喂给 wasmtime CLI）。
- **WAMR**：有 debug engine/GDB stub，适合把宿主换成 WAMR 时做指令级单步；
  同样需要实现 c6os 的 host imports。

## 4. 插桩/追踪（没有 DWARF 时）

- `UYA_WASM_TRACE=1`：打印每条 guest syscall（`run-agent.mjs` 的
  `onSyscall`），足够定位“卡在哪个 syscall”。
- 在 `c6_wasm_*` / `agentSyscall` 里加 `console.error`/计数器，或条件断点。
- C 侧 `-finstrument-functions` + `__cyg_profile_func_enter/exit` 记录调用；
- 静态工具：
  ```sh
  wasm-objdump -d build/.../agent.wasm
  wasm2wat build/.../agent.wasm -o /tmp/agent.wat
  wasm-tools print build/.../agent.wasm
  llvm-dwarfdump --debug-info build/.../agent.wasm
  ```
  用 `wasm-objdump` 的函数 offset 对应 V8 的 wasm 断点位置。

## 5. 本仓库的推荐顺序

1. `UYA_WASM_TRACE=1` 看 syscall 序列；
2. `node --inspect-brk tools/wasm-host/run-agent.mjs --tui`，在
   `agentSyscall` / `c6env.c6_wasm_*` 设条件断点；
3. 需要看 guest 指令时，Chrome DevTools 打开 `wasm://`，在函数入口断点；
4. 需要 C 源码行时，用 `-g` 重建 agent（生成 C 行），或把宿主换成
   Wasmtime/WAMR + LLDB/GDB；
5. c6os 内核本身目前更适合 **syscall 边界 + wasm 指令级**，不要期待
   `.c6` 源码行级；c6 的 DWARF 行表是另一个工具链任务。