# c6os-linux-abi: uya-agent syscall coverage

Status: implementation and real-agent verification record, 2026-12-04.
Scope: the canonical `c6os-linux-abi` entry (`linux.syscall`, x86-64 syscall
numbers) used by the one-import x64lang guest. The legacy Uya number table is
not used as a fallback: a canonical number never forwards to the same-numbered
legacy call.

## Hard contract

- `linux.syscall(nr, a1..a6) = >=0` is a real result, or `-errno`.
- Unknown/unreachable numbers stay `-ENOSYS`; we do not fake success and do not
  silently skip an instruction.
- A non-zero high 32 bits of `nr` is `-EINVAL`.
- User pointers are 32-bit offsets into the kernel linear memory; the host
  bridge performs guest-memory <-> kernel-scratch copies.
- `brk` is never forwarded to the kernel brk: the guest image is ~9.25 MiB and
  the kernel brk is a 2 MiB-capped kernel heap, so forwarding would corrupt the
  guest. `brk/mmap/mprotect/munmap/arch_prctl` are served by the x64lang
  user-mode runtime; x64lang's local mini-syscall numbers 9/10/11/12/158 are
  intentionally not canonical numbers.

## Verified real uya-agent paths

A real one-shot `uya-agent` was built as a wasm32 x64lang guest with only the
`linux.syscall` import, loaded by the canonical c6os kernel, and run with a
local mock OpenAI endpoint (dummy key, no network secrets).

| path | result |
| --- | --- |
| `--version` | 16 B, exit 0 |
| `--help` | 12,611 B, sha256 `6d75be58abb489bf09961406e8ddc1594127d9e5ad60f822408c5b738765ef7f`, exit 0 |
| `--probe` | HTTP 200 (local mock); the live chain `socket(41)`/`connect(42)`/`sendto(44)`/`recvfrom(45)`/`setsockopt(54)` — the resolver's UDP/53 DNS leg included |
| `--chat "reply OK only"` | exit 0, `pong`, 128 B stdout; mock logged the POST |
| no `C6_WASM_NET` | `socket(41) = -ENOSYS` (gate off, honest refusal) |

The chat path needed one real runtime fix: `wasm/x64_runtime.c` had
`X64_MAX_MAPS 64`; the agent's allocator/config load needs more slots. Raising
it to 1024 (x64lang commit `0e7770b`) changed the canonical chat result from
guest exit 3 to exit 0 with `pong`; the rest of the change set is unrelated.

Real network (not mock): the native one-shot reference reaches the configured
HTTPS OpenAI-compatible endpoint with HTTP 200, leaf
`1e7c7edf606d6ebc3a1a91dd1a99c3c62b7d0602fd64ab23c07c986320f48c67`, and a
real `deepseek-v4.1-flash` completion. The canonical one-import wasm real
network acceptance is recorded separately in
`docs/archive/c6os-linux-abi-real-network.md`（2026-12-03 的验收记录，已归档）; it must not be inferred from the native
reference.

Current acceptance:

```sh
make check-wasm-linux-abi WASM_C6=/home/winger/.c6os/bin/c6.bak
# PASS: x64lang-shaped guest, canonical linux_syscall (checks=260),
# PASS: TCP echo, PASS: signal dispositions (checks=64)
```

The shipped (page) agent's full chain is pinned end to end by
`web/x64-alpine/tests/check-agent-net-node.mjs`: guest `/etc/resolv.conf` ->
UDP/53 DNS through the page relay contract (`socket(41)`, `connect(42)`,
`sendto(44)`, `recvfrom(45)`) -> TCP `connect(42)` -> in-guest TLS with TOFU
pinning the mock leaf -> `setsockopt(54)` -> `POST /v1/responses` HTTP 200.
The launch-configuration half (schemeless `--base-url`/`UYA_AGENT_BASE_URL`
normalization, the agent's own default endpoint, the opt-in offline default
and the "no endpoint configured" notice) is pinned by
`web/x64-alpine/tests/check-agent-argv.mjs`.

## Canonical numbers implemented

Startup/process state: `60 exit`, `231 exit_group`, `102 getuid`, `104 getgid`,
`107 geteuid`, `108 getegid`, `110 getppid`, `111 getpgrp`, `157 prctl`,
`160 setrlimit`, `204 sched_getaffinity`, `218 set_tid_address`,
`273 set_robust_list`, `302 prlimit64`, `334 rseq`.
Memory/random/time: `28 madvise`, `63 uname`, `230 clock_nanosleep`,
`318 getrandom`, `79 getcwd`, `2 open`, `4 stat`, `21 access`,
`83 mkdir`, `217 getdents64`, `262 newfstatat`, `267 readlinkat`,
`439 faccessat2`.
Signals: `13 rt_sigaction`, `14 rt_sigprocmask`, `62 kill`, `200 tkill`,
`234 tgkill` (real disposition/mask/pending tables; no asynchronous delivery
engine, so `rt_sigreturn`/`sigaltstack` remain outside the implemented set).
Networking: `41 socket`, `42 connect`, `44 sendto`, `45 recvfrom`,
`54 setsockopt`, `55 getsockopt` (real TCP/UDP to the host worker; gate off
returns `-ENOSYS`). `46 sendmsg`/`47 recvmsg` are not separate ABI entries on
purpose: the guest runtime marshals the msghdr/iovec through the soft MMU and
re-enters them as `44/45`, which is the path the live uya-agent resolver
actually takes. `53 socketpair` is adapter-owned: the adapter keeps the pair
objects and serves the syscall itself, so it never reaches this ABI table.
I/O core served by the same canonical bridge: `read`, `write`, `close`,
`gettimeofday`, `getpid`, `gettid`, `dup`, `dup2`, `fcntl`, `pipe(22)` and
`pipe2(293)`.

## Process creation/execution implemented by X4d

- `fork(57)`, `vfork(58)` and `clone(56)` with fork-like flags (`0` or
  `SIGCHLD`, null child stack; `CLONE_VM`/threads rejected), `execve(59)` for
  the same `busybox-sh-uya.wasm` image, and `wait4(61)` with a real status.
- `clone3(435)` with fork-like flags (`0` or `SIGCHLD`, null child stack);
  `CLONE_VM`, a non-null child stack and thread-like flags are refused, never
  faked as threads.
- `pipe(22)`/`pipe2(293)` use 16 in-kernel 4 KiB nonblocking pipes with real
  EOF/EPIPE/EAGAIN behavior, FIFO `fstat` and in-kernel `poll`; no host
  imports are involved.
- Dynamic per-process c6os tables (grown on first use with `memory.grow`; no
  fixed 32-slot ceiling): fd descriptor rows with shared object/refcount
  semantics, and per-process signal disposition/mask/pending rows. The host
  recycles kernel slots instead of burning one slot number per process ever
  forked. This is a software process boundary, not a hardware MMU.
- Details and evidence: `docs/c6os-x4d-real-process.md`.

## Explicitly not implemented (kept `-ENOSYS`)

- `CLONE_VM`/thread semantics; arbitrary ELF `execve` loading from the Alpine
  image (X4d re-runs the same BusyBox module).
- Cross-process event/thread objects: `futex`, `epoll_*`, `eventfd2`,
  `signalfd4` (no thread/event model in the single-guest kernel).
- **Not** `socketpair`/`sendmsg`/`recvmsg`: this list used to claim they were
  unimplemented, which is stale. `53 socketpair` is owned by the adapter
  (web/x64-alpine/web/adapter.mjs keeps the pair ends, blocking wait and
  poll), and `46/47` are folded onto the already-real `44/45` by the guest
  runtime patch — the live uya-agent network chain uses 41/42/44/45/54 and
  never issues 46/47/53 at all.
- Asynchronous signal delivery: `rt_sigreturn`, `sigaltstack` (the disposition
  table is real, but there is no delivery engine).
- `sysinfo`/`getrusage` (no trustworthy host statistics to report).

These are listed rather than returning a fabricated success. Child-only numbers
seen only in bwrap/git/selftest subprocesses are likewise not claimed as agent
coverage; the main agent paths use the set above.

## Production changes

- c6os: `c7e6001` open/readlinkat/setsockopt, `4e7e289` M3 file/process state,
  `80248b9` M4 signals, `42f65e1` misc (`getrandom`, `uname`, `prctl`, ...),
  `ce59eaf` X4e path mutation, `444b571` X4f in-kernel `pipe2`, `1f9d53b`
  process fd-row release on exit.
- x64lang: `29e2d0b` one-import `X64_LINUX_ABI` variant, `3f09ae9` canonical
  TCP forwarding, `0e7770b` `X64_MAX_MAPS 1024`, `a762836` fork-like `clone3`
  forwarding, `137ab06` `pipe(22)/pipe2(293)` forwarding; `84a69ad` rebuilds
  the web guest for the clean `echo hi | cat` pipeline.

## Open follow-ups

Server-side socket calls (`bind/listen/accept/getsockname/getpeername/shutdown`)
remain a documented browser/Pages boundary. The X4e file mutation calls
(`unlink/rename/symlink/chmod/chdir/umask/pread64/statfs/statx`) are implemented
in `ce59eaf`; X4f `clone3` forwarding and kernel `pipe(22)/pipe2(293)` are
implemented in `a762836`/`444b571` and verified by the X4d/X4f fixtures and the
canonical `check-linux-syscall`/`check-pipe2-kernel` gates. The final real
pipeline `echo hi | cat` also passes in `smoke-pipe2-node.mjs` without a guest
trap or `EAGAIN`.