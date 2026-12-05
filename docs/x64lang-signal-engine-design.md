# x64 guest signal engine — design

## Why

The page's wasm kernel deliberately implements only the *bookkeeping* half of
signals: `rt_sigaction(13)` stores a disposition, `rt_sigprocmask(14)` stores
the blocked mask, and `kill(62)/tkill(200)/tgkill(234)` only set a pending bit
for the calling process (`abi/wasm-linux/wasm_linux_abi.c6:177-190,410-460`).
`rt_sigreturn(15)` and `sigaltstack(131)` are `-ENOSYS`, and the comment says so
explicitly. There is no delivery engine, no `-EINTR`, no handler invocation and
no `rt_sigreturn`.

Consequences on the live page:

- `Ctrl-C` never raises `SIGINT`: `web/x64-alpine/web/tty-host.mjs:193-224`
  clears the edited line and echoes `^C`, but calls no signal path. `sleep 100`,
  `cat`, `ping` therefore cannot be interrupted.
- The agent's TUI works only because it sets raw mode, reads the `0x03` byte
  itself and handles it as a key. That is not a signal.
- `ping`/resolver loops also spin (relay DNS `poll` loop; see
  `docs/ping-ctrl-c-hang-design.md`), which is a separate defect but makes the
  missing `SIGINT` much more visible.

Goal: a real signal engine for the x64 guest, at least for
`SIGINT/SIGQUIT/SIGTERM/SIGKILL/SIGSTOP/SIGCHLD/SIGCONT/SIGALRM`, with
dispositions, masks, pending, process groups/foreground, tty `ISIG` delivery,
`-EINTR` on interruptible waits, handler invocation and `rt_sigreturn`.

## Layers and contract

### 1. wasm kernel (`abi/wasm-linux/wasm_linux_abi.c6`)

Per-slot state (`Lx64ProcState`, one row per guest process, selected by
`wasm_proc_slot_get()`):

- `sig_action[1..64]` (already there: handler/flags/restorer/mask),
- `sig_blocked`, `sig_pending` (already there),
- new: `sig_pid`, `sig_pgrp`, `sig_fore_pgrp`, and a small pid→slot table.

New exports (host-visible; the adapter calls them, the kernel keeps ownership of
the state):

```
i64 wasm_proc_sig_send(u32 slot, u32 sig)        /* queue for one process */
i64 wasm_proc_sig_group_send(i32 pgrp, u32 sig)  /* kill(-pgrp, sig) */
i64 wasm_proc_sig_take(u32 slot)                 /* pending & !blocked, clear, 0=none */
i64 wasm_proc_sig_action(u32 slot, u32 sig, u32 out_ptr) /* 32-byte x64 sigaction */
i64 wasm_proc_sig_blocked(u32 slot)              /* current mask */
i64 wasm_proc_sig_pending(u32 slot)              /* pending bits, for EINTR probes */
i64 wasm_proc_set_ids(u32 slot, i32 pid, i32 pgrp, i32 fore_pgrp)
i64 wasm_proc_set_fore(u32 slot, i32 pgrp)       /* tcsetpgrp / TIOCSPGRP */
```

- `kill(62)`/`tkill`/`tgkill` accept self, another pid in the table, `0`
  (own group), `-pgrp`, and `-1` where Linux allows it. SIGKILL/SIGSTOP cannot
  be caught/ignored; SIGKILL/SIGSTOP are always delivered.
- Default actions per signal: terminate (`INT, QUIT, ILL, ABRT, FPE, SEGV,
  TERM, …`), ignore (`CHLD, CONT, WINCH, URG`), stop (`STOP, TSTP, TTIN, TTOU`
  — may be modelled as STOP only for the foreground check), core (same as
  terminate here).
- A delivery point (runtime-side) consumes `take`; the kernel never invents a
  frame itself.

The kernel must also answer "should this syscall return `-EINTR`?" with the
existing pending/unblocked state: `wasm_proc_sig_pending & ~sig_blocked` and a
handler (or `SIG_DFL` that terminates) means the caller must not silently
restart an interruptible wait.

### 2. x64 runtime (`x64_runtime.c`, external tree, tracked as a patch)

The runtime owns the guest `%rip/%rsp` and memory. New host imports for the
`X64_LINUX_ABI` build (adapter supplies them, kernel backs them):

```
i64 __x64_host_signal_take(void);              /* 0 none, else 1..64 */
i64 __x64_host_signal_info(i64 sig, i64 kind); /* 0 handler,1 flags,2 restorer,3 mask */
i64 __x64_host_signal_pending(void);           /* pending & !blocked */
i64 __x64_host_signal_blocked(void);
```

At every return from `__x64_syscall()` to guest code:

1. `sig = __x64_host_signal_take()`.
2. `SIG_DFL` → terminate the guest with `128 + sig` (SIGKILL/STOP always);
   `SIG_IGN` → continue; handler address → build an x64 `rt_sigframe` on the
   guest stack:
   - save the interrupted register context (`ucontext`),
   - push `siginfo` (si_signo, si_code = SI_USER/SI_KERNEL, si_pid/uid),
   - push a return address; use the action's `restorer` when `SA_RESTORER`, else
     a runtime trampoline that executes `rt_sigreturn`,
   - set `%rdi = sig`, `%rsi = &siginfo`, `%rdx = &ucontext`, `%rip = handler`,
     block the action's mask (plus the delivered signal unless `SA_NODEFER`).
3. `rt_sigreturn(15)` restores the saved context and mask, and returns to the
   interrupted instruction. `SA_RESTART` on the interrupted syscall restarts it;
   otherwise the interrupted wait already returned `-EINTR`.

Interruptible calls: `read/write(0/1)`, `poll/ppoll`, `nanosleep/
clock_nanosleep`, `wait4`, `recvfrom/recvmsg`, `connect`, `accept`, `pause`,
`sigsuspend`, and `futex`. A pending unblocked signal makes them return
`-EINTR` (unless `SA_RESTART`, where the runtime retries after the handler).

The runtime patch is committed as
`tools/x64lang/patches/signal-engine.patch`; the rebuilt guest wasm is staged
and its sha recorded.

### 3. Adapter / tty (`web/x64-alpine/web/*`)

- Wire the four host imports to the kernel exports (select the current slot
  first, exactly like the existing per-process fd/signal row).
- Give each forked x64 process a pid/slot and pgrp; the shell's child becomes
  the foreground pgrp.
- `tty-host.mjs` `processByte()`: on `0x03` with `ISIG` set, send `SIGINT` to
  the foreground pgrp (fallback: all children of the shell); do not swallow it
  when ISIG is off (raw-mode agent still reads the byte).
- While a child runs synchronously inside `_hostWait4`, the worker thread is
  inside wasm; the page thread still writes `0x03` into the SAB input ring. The
  adapter must peek that ring at child syscall boundaries and inject
  `wasm_proc_sig_send(child_slot, SIGINT)`, so `sleep`/`cat`/`ping` can be
  interrupted even though the input byte never reaches `tty-host`'s normal
  drain path.
- `tcsetpgrp`/`TIOCSPGRP` keep the foreground pgrp; `setpgid/getpgid` are
  minimum support for ash job control (or a documented fallback).
- `sigaltstack(131)` may stay `-ENOSYS` unless a real consumer exists; do not
  fake it.

## Acceptance

- `SIG_DFL`: a guest handler-less `sleep 100` + `^C` returns to the prompt
  ≤ 2 s; `cat` + `^C` likewise; `ping qq.com` + `^C` likewise; the shell stays
  usable.
- `SIG_IGN`: a guest that ignores `SIGINT` survives `^C`.
- Handler + `rt_sigreturn`: a guest that installs a handler (with and without
  `SA_RESTORER`) runs it, prints from it, and returns to the interrupted code;
  `SA_RESTART` restarts a blocking read, without it the read returns `-EINTR`.
- `rt_sigprocmask`: a blocked `SIGINT` stays pending until unblocked; then it
  is delivered.
- `kill(pid)`/`kill(-pgrp)`/`tkill`/`tgkill` target the right slot; `SIGKILL`
  terminates immediately; `SIGSTOP` stops (or is documented as unsupported).
- Raw-mode agent: `^C` is still consumed by its TUI, not turned into a signal.
- Page regressions: `check-shell-netfs`, `check-bind`, `check-top-ifconfig`,
  `check-tty-fit`, `check-agent-argv`, the new `check-ping` and
  `check-signal-node` all PASS.
- No fake `rt_sigreturn`/`sigaltstack`: unsupported pieces stay honest errors.

## Risks

- The runtime is an external tree; the guest must be rebuilt and re-staged, so
  a page deploy depends on a new guest sha.
- The synchronous `wait4` child execution means input pumping and signal
  delivery must be checked at syscall boundaries; a naive `kill` alone does not
  wake a child blocked in a host `poll`/`nanosleep`.
- Process groups / job control in BusyBox ash are minimal; the foreground-pgrp
  fallback (all children) must be explicit and tested.
- `-EINTR`/`SA_RESTART` mistakes can turn ordinary reads into `EINTR` loops;
  the existing resolver/curl virtual-time work is the main regression surface.
