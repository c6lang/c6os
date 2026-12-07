# ping / Ctrl-C hang — design note

## Symptom

On the live x64-alpine page (`https://c6lang.github.io/c6os/`), from the BusyBox
ash prompt:

- `ping qq.com` wedges: no useful progress, and the page appears frozen.
- `Ctrl-C` does not return to the shell (the interrupt is not turned into a
  prompt).

Both symptoms are reported together, so the working assumption is one wedge:
the guest never yields back to the browser/event loop and never reaches a
syscall boundary where SIGINT can be delivered.

## Goal

`ping` must not wedge the page or the shell:

- `ping -c 1 qq.com` finishes in ≤ 10 s with either a real reply (rc 0) or an
  honest error (rc 1/2) — no infinite loop.
- `ping qq.com` (no `-c`) prints its header within ≤ 3 s and `Ctrl-C` returns
  to a working prompt in ≤ 10 s; the page stays responsive.
- Nothing is faked: no invented ICMP replies and no invented DNS answers.

## Hypotheses

1. **ICMP socket is unsupported.** BusyBox `ping` asks for
   `socket(AF_INET, SOCK_RAW|SOCK_DGRAM, IPPROTO_ICMP)`. The adapter's
   `sysSocket()` only special-cases `AF_INET+SOCK_DGRAM` as a *control* socket
   (ifconfig), whose `sendto`/`recvfrom` are `-ENOSYS`; a raw socket is
   forwarded to the kernel and may come back as an error or a descriptor that
   can never become ready. Depending on the exact return, `ping` either errors
   out or retries forever.
2. **Resolver spin, not ICMP.** `getaddrinfo("qq.com")` goes through musl's
   `res_msend.c`, whose only deadline is `CLOCK_MONOTONIC` and whose loop
   continues on `poll() <= 0`. The adapter's virtual-time answer exists only
   for *all-control* wait sets; a relay-backed or mixed set can still spin
   without yielding, so the page's event loop never sees `^C`.
3. **Signal/timer path.** `ping` uses `SIGINT`/`SIGALRM` (`setitimer`/`alarm`)
   to stop; if the kernel does not deliver them while the guest is in the
   retry loop, Ctrl-C cannot break it even if input reaches the tty.
4. **Tight wasm loop starves the browser.** Each adapter-answered `poll()`
   returns immediately; a guest loop that never actually waits can run without
   yielding to the JS event loop, which makes the whole page (not just the
   shell) look frozen.

## Decomposition

1. Reproduce both symptoms with hard timeouts: Node harness (no relay) and
   Chromium page (relay); capture guest output, adapter syscall counters, and
   whether `^C` reaches the guest.
2. Classify the blocking point: DNS vs ICMP socket vs poll spin vs signal
   delivery; static-read `ping.c` / musl resolver / c6os ABI for the exact
   syscalls.
3. Implement the minimal honest fix (adapter and/or BusyBox patch if the guest
   itself loops), keeping `ifconfig`'s control socket and relay paths intact.
4. Add a regression test with a hard timeout; run the existing network and tty
   gates.
5. Commit, push, redeploy, verify the public page artifacts.

## Acceptance criteria

- New test: `ping -c 1 qq.com` returns ≤ 10 s with rc in {0,1,2} and output;
  `ping qq.com` + `^C` returns to the prompt ≤ 10 s; `sleep 100` + `^C` still
  works as the control.
- `check-shell-netfs-node.mjs`, `check-bind-node.mjs`,
  `check-top-ifconfig-node.mjs` and `check-tty-fit.mjs` still PASS.
- No fake network answers; documented behaviour when ICMP cannot traverse the
  page relay.

## Risks

- Raw ICMP cannot traverse a browser relay; the correct outcome may be a fast,
  clear `ping: ...: Operation not permitted/not implemented`, not working ping.
- A BusyBox change requires a guest rebuild (`build-guest-fast.sh`) and a new
  guest sha; the page ships the guest, so it must be re-staged and re-tested.
- The adapter's virtual-time poll is shared with curl/wget; touching it can
  regress the resolver path that took a long time to stabilise.

## Landed: a blocking host-side wait is not a stalled guest

**Invariant.** The page may only restart a guest it can prove is not running
host code.  `WORKER_BEAT` freezing is that proof *only* while the guest thread
is outside every host call: a host-side wait that blocks in one JS/Atomics call
for longer than `INTERRUPT_GRACE_MS` (1 s) is indistinguishable, from the SAB,
from a guest spinning in wasm -- and the page then does exactly what it
promises and restarts the guest, losing the typed state.

So: **any adapter wait that can park the Worker for longer than the page's 1 s
interrupt grace must spend its budget in slices that take the normal host poll
points** -- `_checkInterrupt()` (queued VINTR -> SIGINT, due timers,
SIGWINCH) and `_idleOnce()` (which also bumps `WORKER_BEAT`).  A wait that does
this is not a stalled guest, and the page must not be taught otherwise.

**What broke (`ping` + `^C`).**  The net worker answers `RECVFROM` on an empty
raw-ICMP queue after `ICMP_RAW_RECV_WAIT_MS` (5 s) inside a single host import
(`net-worker.bundle.js`).  `ping` spends most of every probe interval in
exactly that call, so a `^C` pressed while ping ran sat in the IN ring with the
beat frozen for > 1 s: `decideInterrupt()` answered `RESTART`
(`interrupt-undeliverable`) and the page rebooted the guest instead of letting
BusyBox's SIGINT handler print the statistics.  Observed before the fix, same
`decideInterrupt()` on the same SAB:

```
^C 送不进客机…已按 ^C 重启客机，屏幕上的命令会丢失。
recovery {"kind":"interrupt-undeliverable","at":3640,"unread":1,"beatAgeMs":3114}
```

**Fix (adapter).**  `sysRecvfrom()` classifies the descriptor with the
*kernel* (`getsockopt(55, SOL_SOCKET, SO_ERROR)`, `-EBADF` for non-sockets),
not with `SocketHost.has(fd)`: the kernel owns the guest-fd -> host-fd mapping,
and a fork child's raw socket carries a kernel number (0 for `ping`) while the
bridge knows it as host fd 3.  A blocking socket read then waits in
`_waitSocketReadable()`: one `poll(2)` per `RAW_ICMP_POLL_SLICE_MS` (100 ms),
each a *real* blocking host poll (`_pollCtx` hands the slice timeout to
`SocketHost.poll()` -> the net worker's `waitFor()`), with `_checkInterrupt()`
and `_idleOnce()` between slices.  A signal reports `-EINTR` exactly like the
post-`EAGAIN` path; the budget expiring keeps the worker's documented
`-EAGAIN` bound.  There is no new spin: a 2.1 s wait measured 26 blocking polls
and 26 idle ticks, i.e. one wakeup per ~81 ms -- the same order as the page's
200 ms pump backstop, not a busy loop.

**`$?` is the guest's, not the adapter's.**  BusyBox `ping` exits normally from
its SIGINT handler (`print_stats_and_exit()`: `exit(nrecv == 0 || ...)`), so
`$?` is `0` after `^C` when replies arrived and `1` when none did -- it is not
`130`, and nothing in this fix fabricates either number.  The shell prints it
in the same session, and the gate asserts both values plus `130` for
`sleep 100` + `^C`; a restart would have reset `$?` to 0, which is why "no
`interrupt-undeliverable` record" is an assertion, not a comment.

**Escalation kept.**  A guest thread that runs no host code at all still
freezes the beat and still escalates (`recovery.kind =
interrupt-undeliverable`).  Note the measured shape of the shipped guest:
`IFS=; while :; do :; done` takes the runtime's signal probe
(`__x64_host_signal_pending`) at loop back-edges, so `^C` lands there in ~25 ms
without a restart -- the frozen beat alone must never restart a guest that is
still reading.  The gate pins both halves.

**Gate.**  `web/x64-alpine/tests/check-ping-interrupt-node.mjs` -- guest in a
Worker, the real `decideInterrupt()` on the main thread, the page's own
`queuedInterrupt()`/beat accounting, a relay with the deployed 5 s empty-queue
wait: `ping qq.com` + `^C`, `ping -c 50 qq.com` + `^C`, a no-reply relay
(`$?=1`), `sleep 100` + `^C` (`$?=130`), the real spin, and a frozen guest
thread.  Measured: statistics printed and the prompt back in ~100 ms, no
restart.
