> **已归档（2026-12-07）**：本文件描述的是X4d 遗留项（canonical ABI 路径与进程接口）的收口追踪表，现行文档是 [docs/c6os-x4d-real-process.md](../c6os-x4d-real-process.md)。

# X4d 遗留项收口：canonical ABI 路径与进程接口

Status: active design note, 2026-12-04. Scope is the explicit open follow-ups
in `docs/c6os-linux-abi-agent-coverage.md` plus the two syscall gaps named in
`docs/c6os-x4d-real-process.md`; it does not claim hardware-MMU isolation.

## Goal

Make the remaining useful syscall surface real on the x86_64 Alpine browser /
Node path, with the same `linux.syscall` ABI and no fabricated successes:

1. **Path mutation syscalls**: `unlink`/`unlinkat`, `rename`/`renameat`,
   `symlink`/`symlinkat`, `chmod`/`fchmodat`, `chdir`/`fchdir`, `umask`,
   `pread64`, `statfs`/`fstatfs`, `statx`.
2. **Process/IPC gaps**: `pipe2` and the fork-like `clone3` path.
3. Keep the existing X4d `fork`/`execve`/`wait4`, fd-row, and signal-row
   behavior unchanged.

## Decomposition

| work item | layer | acceptance |
|---|---|---|
| A. Path syscall forwarding | x64lang runtime patch (`/tmp/c6os-x4d/x64lang-w2c`) | synthetic x64 guest issues each number and observes the expected return and written structures |
| B. Path syscall semantics | `abi/wasm-linux/wasm_linux_abi.c6` + `wasm_syscall.c6` | `tools/wasm-linux-abi/check-linux-syscall.mjs` extended; every path call has a real fd/path/error result |
| C. Host VFS mutations | `web/x64-alpine/web/vfs.mjs` + `web/adapter.mjs` | direct adapter/path fixture: create/write/read/rename/link/chmod/stat/remove within `/tmp`, relative paths and `cwd` included; the minimal BusyBox build has only `cat/echo/ls/pwd/true` applets, so shell-level mutation applets are not claimed |
| D. `pipe2` | c6os fd object table + x64lang forwarding | `echo hi | cat` returns `hi`; pipe read/write/close are real |
| E. `clone3` | x64lang `clone3` decode to fork-like path | synthetic guest checks fork-like flags accepted, `CLONE_VM`/non-null child stack rejected |
| F. Regression + docs | tests + docs | `make check-wasm-linux-abi`, X4d Node smoke, Chromium check all PASS; artifacts/hashes updated |

## Acceptance criteria

- `make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak` remains
  green (or a documented, explicitly accepted subset if a pre-existing gate is
  outside this task).
- New path-syscall probe: every syscall returns `>= 0` or a specific `-errno`;
  no `ENOSYS` for the scoped numbers; a deliberately bad pointer returns
  `-EFAULT`; no page-side fake command path.
- Real shell probe (Node, same `web/x64-alpine` adapter) where the minimal
  BusyBox applet set allows it: `cd`/`pwd` builtins and `ls`/`cat`; mutation
  applets (`mkdir/rm/mv/ln/chmod`) are not present in this BusyBox config, so
  path mutations are verified by the canonical ABI fixture against the real
  adapter and are not claimed as shell applet commands.
- `pipe2` probe: a real shell pipeline (`echo hi | cat`) returns `hi` and the
  guest exit is 0.
- `clone3` probe: fork-like `clone3` creates a real child; `CLONE_VM` and a
  non-null child stack return `-EINVAL`/the documented refusal, never fake a
  thread.
- Browser Chromium check: existing `check-shell-agent.mjs` still `PASS`; if
  page artifacts change, `build-x64-alpine.mjs` and Pages deployment succeed.

## Non-goals / hard boundaries

- Hardware MMU, real page-fault isolation, arbitrary static-ELF `execve`, and
  full COW in the shipped non-soft-MMU guest remain explicitly out of scope;
  the full-memory snapshot is still reported honestly.
- Browser raw TCP server sockets (`bind`/`listen`/`accept`) are not available
  from a static GitHub Pages worker; they must stay a documented host-capability
  boundary unless a Node-only bridge is separately specified.
- No fake success for unknown syscalls; unsupported numbers remain `-ENOSYS`.

## Risks

- x64lang guest rebuild is outside the c6os repo (`/tmp/c6os-x4d` tree); keep
  the runtime patch in `tools/x64lang/` and record exact build commands.
- BusyBox applet set is intentionally minimal; tests use a purpose-built
  synthetic x64 guest unless the applet is known to exist.
- `statx`/`statfs` struct layout is easy to get subtly wrong; tests must assert
  field offsets and sizes, not just return codes.
- Adding c6os host imports requires updating every host harness that
  instantiates `c6os.wasm`; the existing Node/Chromium adapter must be kept in
  sync.

## Status

- Path increment committed as `ce59eaf` (`wasm-linux-abi: implement X4d path
  mutation syscalls`): canonical `check-linux-syscall` 397 checks PASS, path
  fixture PASS, Node X4d smoke PASS, Chromium shell/TUI regression PASS.
- Clone3 forwarding committed as `a762836`; fixture PASS (`forkCalls=3`,
  thread-like flags refused); patch is `tools/x64lang/x4d-clone3.patch`.
- Pipe2 adapter/x64lang forwarding committed as `137ab06`; synthetic fixture
  PASS (`PIPE2-FIXTURE-OK`, flags 0/2048/1).
- Pipe2 kernel committed as `444b571`; `check-pipe2-kernel.mjs` 26 checks PASS
  and `check-linux-syscall.mjs` 397 checks PASS. The process-fd cleanup fix
  (`1f9d53b`, `wasm_proc_free` on child exit) removes the stale pipe endpoints;
  the ash `evaltreenr` fix ends an `EV_EXIT` child with its exit status instead
  of aborting on `hlt`; `84a69ad` rebuilds the guest. Final artifacts are guest
  1,822,611 B sha256
  `8dba04f6d59237ac1547260666736c0a0cc355d82511d6fd451ce30a89fcc253`
  and kernel 515,479 B sha256
  `77d27fc9e785737d5ae1ba9c099ee8adfdc9a4884451424cda50407f1d23cc93`.
- Real shell pipeline acceptance is now recorded by
  `web/x64-alpine/tests/smoke-pipe2-node.mjs`: builtin `echo hi | cat` prints
  a single `hi`, has no `guest trap`/`EAGAIN`, and the shell prompt continues.
  All X4d follow-ups in this note are closed; the raw TCP server-socket calls
  remain the documented browser/Pages boundary.

## Reproduce

```sh
make build/wasm-load/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
node tools/wasm-linux-abi/check-linux-syscall.mjs build/wasm-load/c6os.wasm
node tools/wasm-linux-abi/check-pipe2-kernel.mjs build/wasm-load/c6os.wasm
node tests/x4d/test-path-syscalls.mjs
node tests/x4d/test-clone3.mjs
node tests/x4d/test-pipe2-forward.mjs
node web/x64-alpine/tests/smoke-shell-agent-node.mjs
node web/x64-alpine/tests/smoke-pipe2-node.mjs
node web/x64-alpine/tests/check-shell-agent.mjs
```
