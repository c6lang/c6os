# X4d: real fork/execve/wait4 in c6os x86_64 Alpine

Status: implemented and verified, 2026-12-04. This is the current browser/Node
path under `web/x64-alpine/`; it supersedes the X4a fork-free BusyBox
workaround and the X4e fork-only POC.

## What is real

- BusyBox ash runs as a real x64lang-lifted x86_64 Alpine guest on the c6os
  canonical `linux.syscall` ABI.
- `clone(56)` with fork-like flags, `fork(57)` and `vfork(58)` create a new
  guest process with a distinct pid. `execve(59)` re-runs the same
  `busybox-sh-uya.wasm` image with a new argv, and `wait4(61)` returns the
  child status. `ls /` is no longer `APPLET_NOFORK`: it is a real
  fork + execve + wait4 child.
- The c6os per-process tables are **dynamic**, not a fixed 32 slots: each
  process has an fd descriptor row (shared fd objects with reference counts), a
  signal disposition/mask/pending row, and a pid->slot index, all grown on
  first use (2x doubling from `WASM_ARENA_BASE`, the end of the initial 2 MiB
  linear memory, extended with `memory.grow`), so the live process count is
  bounded by wasm linear memory instead of by a table size. The adapter also
  **recycles** kernel slots (sorted free list, slot 0 reserved for the pid-1
  shell): a session that forks 1000 processes still uses slots 0..2.
  `test-proc-tables.mjs` observes parent fdCount=3 / child fdCount=3 and parent
  signal mask `0x200` / child `0x0`;
  `web/x64-alpine/tests/check-proc-slot-node.mjs` pins the recycled slot
  numbers, the >32-slot concurrency path and the per-slot kernel footprint
  (200 sequential fork+exec, 64 co-resident children, 1000-iteration loop).
- The x64lang host bridge exports `__x64_host_fork`, `__x64_host_wait4` and
  `__x64_host_execve`. The adapter keeps one `WebAssembly.Instance` per
  process and snapshots the parent's linear memory on fork.
- The shipped BusyBox ash no longer uses `wasm-opt --asyncify`: the call
  stack is flat (`musttail call @__x64_call` + a per-task return stack), so a
  fork boundary is an ordinary unwind flag and preemption points come from
  the lifter. The runtime still exports the `asyncify_*` ABI names the adapter
  calls, so the JS side needed no change
  (`docs/x64lang-asyncify-retirement.md`). The process model itself is the
  c6os process table plus per-process wasm instances; the 44.8 MB agent
  module was never instrumented.
- `uya-agent` still starts the real 44,805,228 B `uya-agent-tui.wasm` module
  from the Alpine shell, renders its TUI through the c6os TTY, and Ctrl-C
  returns to the same shell.

## Evidence

| test | result |
|---|---|
| `tests/x4d/test-x4d.mjs` | `forkCount=1 execCount=1`, parent pid 1, child pid 2, child ppid 1, `wait4Status=0`, `PASS` |
| `tests/x4d/test-proc-tables.mjs` | fd parent/child `3/3`; signal mask parent `0x200`, child `0x0`; `syscallRc=0` |
| `web/x64-alpine/tests/smoke-shell-agent-node.mjs` | real `ls /`, real `uya-agent` TUI, Ctrl-C back to shell, `agentEncoding=gzip`, transfer `9,509,176 B`, `PASS` |
| `web/x64-alpine/tests/check-shell-agent.mjs` | Chromium: `[x4d] fork parent=1 child=2`, `[x4d] execve pid=2 argv=["ls","/"]`, `[x4d] wait4 ... status=0`, TUI, shell continues, `PASS` |
| `web/x64-alpine/tests/smoke-pipe2-node.mjs` | real builtin `echo hi \| cat` -> `hi`, no guest trap and no `EAGAIN`, shell prompt continues, `PASS` |
| `web/x64-alpine/tests/check-proc-slot-node.mjs` | 200 x `sh -c true` all rc 0 with the slot high-water mark flat at 2 (199 slot reuses); 64 co-resident children -> slots 0..65 with `fdCap`/`sigCap` 128 (the old build rejected slot 32); 1000-iteration fork+exec loop still slots 0..1; kernel tables at 1024 slots = 6,271 KiB arena / 8,320 KiB linear memory; `PASS` |

Artifacts:

| file | bytes | sha256 |
|---|---:|---|
| `web/x64-alpine/build/busybox-sh-uya.wasm` | 1,822,611 | `8dba04f6d59237ac1547260666736c0a0cc355d82511d6fd451ce30a89fcc253` |
| `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 540,161 | `f89e9a747562b760b20c3a49989e3d35bd48c3e23a094be2e40c6bc5ff14f998` |
| `web/x64-alpine/build/uya-agent-tui.wasm` | 44,805,228 | `e6af2920f11c28c6c0cd9cf057617f6227ed55e22aa0a1d23772d8d373332be5` |

## Honest boundaries

- `clone(56)` accepts only fork-like flags (`0` or `SIGCHLD`) with a null
  child stack; `CLONE_VM` and thread semantics are rejected with `-EINVAL`.
  `clone3(435)` accepts the same fork-like shape; `CLONE_VM`, a non-null child
  stack and thread-like flags are refused. `pipe(22)`/`pipe2(293)` are real
  16-slot in-kernel pipes (4 KiB each, nonblocking, EOF/EPIPE/EAGAIN, FIFO
  `fstat`, in-kernel `poll`); their real shell pipeline is covered by
  `web/x64-alpine/tests/smoke-pipe2-node.mjs`.
- `vfork(58)` is modeled as the same private-snapshot fork, not a shared
  address space.
- Each fork snapshots the full **34,340,864 B** wasm linear memory; the
  opt-in software-MMU COW core is not used by this non-soft-MMU shipped
  guest. This is memory-heavy but correct for the shell/agent path.
- `execve` re-runs the same `busybox-sh-uya.wasm` module with new argv. It
  does not load arbitrary x86_64 ELF binaries from the Alpine image; that
  would require a static-ELF loader in x64lang.
- There is still no hardware MMU or hardware page-fault isolation. The c6os
  process table is a software boundary; a buggy guest and the shared wasm
  runtime are not a hardware security boundary.
- ash's `exitshell()` `setjmp`/`longjmp` unwind remains a lift limitation;
  `exitcmd` uses the real libc `_exit(...)` / `exit_group` path instead.

## Reproduce

```sh
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist
node tests/x4d/test-proc-tables.mjs
node tests/x4d/test-x4d.mjs
node web/x64-alpine/tests/smoke-shell-agent-node.mjs
node web/x64-alpine/tests/check-shell-agent.mjs
```

The x64lang-side patch is `tools/x64lang/x4d-process.patch` (baseline:
`/tmp/x64lang-wasmopt5`); the BusyBox source-side patch is
`tools/wasm-linux/busybox-patches/x4d-ash-fork.patch`.

## Public deployment

- GitHub Pages workflow run `47230820307` completed successfully for merge
  commit `9ae3aa7` and force-pushed `gh-pages`.
- Public URL: `https://c6lang.github.io/c6os/` (HTTP 200, 3,453 B page).
- Public headless Chromium acceptance (same `check-shell-agent.mjs` flow with
  `C6OS_PUBLIC_URL=https://c6lang.github.io/c6os/`) returned `PASS` with
  `crossOriginIsolated=true`, `sabAvailable=true`, real `ls /`, `[x4d] fork` /
  `[x4d] execve` / `[x4d] wait4`, the real `uya-agent` TUI, Ctrl-C back to the
  shell, shell-after checks, exit 0, and no page console errors.
- Public asset checks: `busybox-sh-uya.wasm` 1,821,030 B sha `3855ea37...`,
  `c6os.wasm` 352,926 B sha `0af881ac...`, `uya-agent-tui.wasm` 44,805,228 B
  sha `e6af2920...`, gzip copy 9,509,176 B sha `12a73061...`.
- The public page uses the same X4d artifacts as the local Node/Chromium
  acceptance runs; no page-side shell or command API was added.

## 2026-12-04 更新：软 MMU、top/ifconfig、默认日志

- 两个 shipped 客户机都改为 **x64lang 软 MMU** 构建（lift `--soft-mmu`，
  wasm 链接 `-DX64_SOFT_MMU=1` + `wasm/x64_mmu.c`）：4 KiB 页表、内联 L1
  TLB、2 MiB block TLB、C 4-way TLB、真实 `mprotect`/fault 与 refcounted
  COW。BusyBox 客户机仍保留 X4d fork/execve/wait4 进程模型。
- 当前产物（替换本文上方的旧 X4d 数字）：
  | 文件 | bytes | sha256 |
  |---|---:|---|
  | `web/x64-alpine/build/busybox-sh-uya.wasm` | 11,345,262 | `fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1` |
  | `web/x64-alpine/build/uya-agent-tui.wasm.gz` | 15,769,072 | `413d1823fc3de6738f7a95992808e0e5c6a8fdb826c8765a4438997125e38762` (gz-only; raw 172,940,902 B exceeds GitHub 100 MiB) |
- 页面路径仍为“每进程一个 `WebAssembly.Instance` + fork 全内存快照”：软
  MMU 的页表/权限/COW 在进程内生效，但页帧不跨实例共享，因此不宣称页面
  fork 已使用跨进程 COW（x64lang 运行时的 COW 核心已在
  `docs/archive/x64lang-wasm-mmu-opt.md` 的 W2/W2c 中验证）。
- `top`/`ifconfig` 已可用：`top -b -n 1` 输出真实 Mem/CPU/PID 表，交互
  `top` 可 `q`/Ctrl-C 退出；`ifconfig`/`ifconfig lo` 输出
  `lo 127.0.0.1 Mask:255.0.0.0`。需要三个 guest 侧修复（PANDN 操作数顺序、
  x64 runtime 未知 ioctl 参数与 `ppoll`/`mkdir`/`utimensat` 转发、软 MMU
  栈窗口 4 KiB pad）以及页面适配器的 `SIOCGIF*`/真实 `TIOCGWINSZ`/
  `sysinfo(99)`/fork cwd 继承修复。验收：
  `node web/x64-alpine/tests/check-top-ifconfig-node.mjs`。
- 页面/Worker 主机日志默认关闭；`?debug=1`（或
  `window.__C6OS_PAGE.debug = true`）恢复，错误仍显示。见
  `docs/x64lang-soft-mmu-page.md`。
