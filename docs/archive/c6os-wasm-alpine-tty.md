> **已归档（2026-12-07）**：本文件描述的是wasm32 上真 Alpine + xterm.js TTY 的历史设计，现行文档是 [docs/x64lang-page-pty.md](../x64lang-page-pty.md)。

# Real Alpine wasm userland on c6os + xterm.js TTY

Status: historical wasm32 design note, 2026-12-03. Superseded by the
x86_64/x64lang path in `docs/x64lang-alpine-on-c6os.md` and implemented by
`docs/c6os-x4d-real-process.md`. The "no fork/exec" statements below describe
the old wasm32 single-process image, not the current X4d path.

## Clarified requirement

- Alpine's wasm32 userland (BusyBox 1.38.0 and friends) must **actually run on
  the c6os wasm kernel**, not on `tools/wasm-linux/linux-host.mjs`.
- The browser page uses **xterm.js as the c6os TTY**, exactly like the current
  c6os wasm agent TUI: xterm <-> SharedArrayBuffer <-> Worker <-> c6os console.
- The same c6os wasm core and the same Linux-ABI adapter must be usable from
  Node and from the browser.
- In that Alpine shell, `uya-agent` must start the real uya-agent TUI. This is
  a c6os task/phase, not an iframe and not a fake guest binary.

## Current facts

- `build/wasm-linux/busybox.wasm` is Alpine-edge BusyBox 1.38.0 built for the
  wasm32 Linux ABI (`linux.syscall` asm-generic numbers). It runs under
  `tools/wasm-linux/linux-host.mjs`; that host is a **JS emulation**, not c6os.
- c6os exports `lx_syscall_wasm(nr, a1..a6)` with **x86-64** numbering and a
  kernel linear memory with a 2 MiB limit. Guest pointers are 32-bit offsets in
  the guest's own memory, so an adapter must copy every pointer argument
  through a bounded c6os scratch page.
- `tools/wasm-linux/run-c6os-hello.mjs` already proves the adapter shape for a
  hello guest: asm-generic -> x86-64 number mapping, guest `write` copied into
  c6os scratch, c6os TTY output through `c6_wasm_write`. BusyBox starts under
  that adapter but currently stops at `wasm_get_args` (argv not provided) and
  missing `prctl`/fs numbers.
- c6os has no fork/exec/process model in its current ABI. Alpine BusyBox must
  use its fork-free path for the first milestone; `apk`/external exec is not
  claimed until a process model exists.

## Decomposition

### M1. Node proof: BusyBox shell on c6os

- New adapter (prototype in `/tmp` first): instantiate c6os, then
  `busybox.wasm` as a wasm32 Linux guest.
- asm-generic -> c6os x86-64 mapping for the shell/applet subset:
  read/write/openat/close/fstat/newfstatat/getdents64/ioctl/fcntl/lseek/
  getcwd/clock_gettime/nanosleep/getpid/gettid/brk(local)/set_tid_address/
  set_thread_area/wasm_get_args/prctl/rt_sigaction.
- argv via `wasm_get_args`; VFS from `web/alpine/image` in Node; stdout/stderr
  through the c6os console (`c6_wasm_write`).
- Acceptance: `sh -c 'echo hi; ls /'` prints real `hi` and real image listing;
  trace shows c6os `c6_wasm_write` bytes and no `-ENOSYS` for reached calls.

### M2. Same adapter in a browser Worker + xterm.js

- Extract the adapter into a shared module; Node and browser provide the host
  bindings (fs image, SAB input/output, randomness, timer).
- Page: xterm.js <-> SAB <-> Worker <-> c6os TTY. No page-side command
  emulation for the shell.
- Acceptance: static Pages checker + headless browser shows shell prompt,
  `echo hi`, `ls /`; SAB byte counters prove bytes went through c6os.

### M3. `uya-agent` in the same c6os

- Determine whether c6os can co-host BusyBox and the uya-agent module, or
  needs an explicit process/exec boundary. Do not fake a BusyBox applet.
- Target: typing `uya-agent` in the Alpine shell switches the same c6os TTY to
  the real agent TUI; exiting returns to the shell.
- If c6os lacks the process primitives, implement the minimum real task/exec
  boundary in c6os, or report the exact blocker before claiming the command.

### M4. Public Pages

- Build the same static site; deploy to `gh-pages`.
- Public URL is `https://c6lang.github.io/c6os/` unless a custom domain/CNAME
  is supplied by the owner. No API key is embedded; the TUI uses the existing
  localStorage settings panel.

## Risks

- c6os 2 MiB kernel memory vs guest file buffers: adapter must chunk every
  copy and never hand guest pointers to c6os.
- The 17 MB agent plus BusyBox guest memory in one page/worker is heavy; load
  sequentially and keep the agent module out of the initial Alpine boot.
- BusyBox's `wasm_get_args` layout is guest-memory specific; wrong offsets
  appear as "applet not found", not a clean error.
- No fork/exec: shell pipes/command substitution/applets requiring child
  processes may not work; list them rather than fabricate.
- Public GitHub Pages needs cross-origin isolation for SAB; keep the existing
  `coi-serviceworker.js` and test through the Pages-like server.
- Never put an API key in the page, build output, or repository.