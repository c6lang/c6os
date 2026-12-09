# Pages ping EAGAIN — design

## Problem (deployed GitHub Pages, live shell)

```
/ # ping qq.com
PING qq.com (113.108.81.189): 56 data bytes
64 bytes from 113.108.81.189: seq=0 ttl=53 time=0.000 ms
ping: recvfrom: Resource temporarily unavailable
^C
/ # ping localhost
PING localhost (127.0.0.1): 56 data bytes
64 bytes from 127.0.0.1: seq=0 ttl=64 time=0.000 ms
ping: recvfrom: Resource temporarily unavailable
^C
```

One reply, then BusyBox prints the EAGAIN diagnostic and the loop stalls until interrupted.
Both remote (via relay) and loopback shapes fail the same way. Node gates are green; node
harnesses exercise the adapter with an in-process FakeRelay, not the nested net-worker path
the page actually uses.

## What the page actually runs (verified by reading the code)

```
guest busybox ping (x64lang-lifted wasm, --asyncify)
  -> c6os wasm kernel (abi/wasm-linux)
  -> host imports: web/x64-alpine/web/worker.js + web/x64-alpine/web/adapter.mjs
       adapter IS this port's socket layer: sysRecvfrom wait layers
         _waitSocketReadable(fd, 5000ms)  (100ms poll slices, kernel poll(7) + _pollCtx)
         kernelCall(45)                   (blocking recvfrom)
         EAGAIN escalation loop           (MAX_TIMED_RECV_MS=15000)
       SocketHost (web/x64-alpine/web/net-host.mjs) -> net bridge
  -> SAB RPC (web/x64-alpine/web/net-bridge.mjs; NET_CMD; rpc timeout 6000ms RECVFROM,
       also POLL timeout+5000ms, SENDTO 10000ms)
  -> nested net worker (web/x64-alpine/web/net-worker.bundle.js;
       source tools/wasm-alpine-pages/browser/net-worker.js; rebuild via that dir's build.mjs)
       RECVFROM: await waitFor(queue>0||closed, ICMP_RAW_RECV_WAIT_MS=5000) then shift or -EAGAIN
       readiness(): icmp -> queue.length ? POLLIN : POLLOUT
       SENDTO probe: await icmpRawEcho(timeout 2000, budget 8000); busy -> -EAGAIN
```

Loopback is answered in-page by `LocalIcmpHost` (adapter.mjs): with a bridge, a
SocketHost-owned raw fd gets a local queue (`watch`); `sendto` to 127/8 reflects locally,
other destinations delegate; `recvfrom` pops the local queue first, empty → delegate
(`undefined`) to SocketHost; `poll` → POLLIN if queue non-empty else delegate/POLLOUT.

Descriptor classification for the wait: `sysRecvfrom` asks the kernel
(`_kernSyscall(55, fdv, 1, 4, ...)` getsockopt) whether the fd is a socket, because a fork
child's raw socket carries a kernel number (0 after ping's `dup2`) that `SocketHost.has()`
does not know.

## Candidate root causes (to be distinguished by evidence, ranked)

1. **Timer ownership / SIGALRM masking.** The EAGAIN escalation loop reads
   `_timerOf(currentProc)` and breaks when `timer.deadline === 0` or the 15 s guard expires,
   answering the worker's bounded `-EAGAIN`. If ping's ITIMER_REAL is armed on a different
   process object than `currentProc` at recvfrom time (fork child + dup2), or the pending
   SIGALRM bit is masked (`_signalPending` excludes masked bits, see sub-31's hint), the
   wait loop exits with EAGAIN instead of EINTR and the next probe is never sent.
   Evidence needed: trace of `_timerOf` deadline/arm counts and `_signalPending` bits
   around the first EAGAIN.

2. **Readiness/recv disagreement reaching the guest.** `_waitSocketReadable` returns
   `'timeout'` after 5 s believing the worker will answer; the final `kernelCall(45)`
   then calls the net worker RECVFROM which itself waits 5 s and answers `-EAGAIN`;
   the escalation loop is the only thing turning that into EINTR. If the escalation
   loop's timer precondition is false, the guest sees EAGAIN. This is layer 1 seen from
   the other side: which precondition fails in the browser but not in node?

3. **Budget stacking across the RPC.** Adapter budget 5 s + net-worker wait 5 s + RPC
   timeout 6 s: the nested `Atomics.wait` RPC can time out before the worker answers,
   and the bridge's timeout path may surface as `-EAGAIN` (7000-ish?). Node harnesses
   never cross this because FakeRelay blocks synchronously in-process.

4. **Probe budget / 'busy'.** net-worker SENDTO probe is synchronous in the worker
   (`await icmpRawEcho`, budget 8 s). If ping sends probe 2 while probe 1 is still in
   flight at the relay, `icmpErrno('busy') → EAGAIN` on sendto; but the screenshot shows
   the diagnostic on **recvfrom**, so this is a secondary suspect.

## Fix shape (narrowed by evidence)

- One authoritative rule, enforced in the adapter: a blocking `recvfrom` on a socket
  blocks until data arrives or a signal interrupts it (`-EINTR`), and **never** returns
  `-EAGAIN` to the guest. `-EAGAIN` may only escape for `MSG_DONTWAIT`/`O_NONBLOCK`.
- The post-EAGAIN escalation loop must re-poll readiness and re-check signals until the
  caller's own deadline (the armed ITIMER_REAL), not break to EAGAIN because a helper
  read the wrong process row. Timer lookup must follow the fd's owner process, not
  whichever process happens to be `currentProc`.
- Every wait slice keeps the page liveness contract: tty poll + `_checkInterrupt` +
  `_beat()`, so a queued `^C` becomes SIGINT inside the wait and WORKER_BEAT never
  freezes (page restart rule must never fire).
- 127/8 stays answered locally even with a relay configured; zero 127/8 ICMP reaches
  the relay. Remote ICMP still goes through the relay (measured RTT, one in-flight).

## Regression gate (must be red before, green after)

A browser-shaped harness exercising the REAL nested path: real
`tools/wasm-alpine-pages/browser/net-worker.js` running in a `worker_threads` Worker
behind the real `web/x64-alpine/web/net-bridge.mjs` SAB RPC, with a stub relay WebSocket
endpoint counting ICMP frames per host. Cases:
- `ping -c 3 127.0.0.1` with relay configured → 3 replies seq=0,1,2 ttl=64, true 3/3
  statistics, no `recvfrom:` line, relay ICMP count for 127/8 == 0.
- `ping -c 2 <external>` via stub relay → 2 measured replies, no `recvfrom:` line.

## Acceptance (all run by monitor, not only worker-claimed)

- New gate: red pre-fix (proven by negative control), green post-fix.
- `node web/x64-alpine/tests/check-ping-node.mjs` PASS
- `node web/x64-alpine/tests/check-ping-loopback-node.mjs` PASS
- `node web/x64-alpine/tests/check-ping-loopback-bridge-node.mjs` PASS
- `node web/x64-alpine/tests/check-ping-interrupt-node.mjs` PASS (6 cases, ^C → stats, no restart)
- `node web/x64-alpine/tests/check-sleep-node.mjs` PASS
- `node --test tools/c6os-arch/` 56/56
- `node tests/x4d/test-x4d.mjs` PASS
- `node tools/ci/run-node-suites.mjs --only ping,ping-loopback,ping-loopback-bridge,ping-interrupt,sleep` PASS
- Live evidence: headless Chromium transcript of `ping -c 3 127.0.0.1` (three replies,
  no `recvfrom:` line).
