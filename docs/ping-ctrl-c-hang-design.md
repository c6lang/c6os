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
