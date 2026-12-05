# What an infinite loop in the guest does to the page

Status: measured on the real page (`web/dist`, headless Chromium, this machine,
node v24.13.1) against the guest artifact that ships in this tree:
`web/x64-alpine/build/busybox-sh-uya.wasm`
(sha256 `fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1`,
11 345 262 B). That build carries `x64_sched_preempts` and the
`guest return stack exhausted (--preempt-retstack)` guard, and it imports
`__x64_host_fork`/`execve`/`wait4` — i.e. the **preemptive** guest with the
return-stack limit (`docs/x64lang-preemption.md`), not the Asyncify one.

The page-side fallback described here exists for the case that artifact *is*
the Asyncify build with no preemption points, so its numbers are kept too: the
same page was measured earlier the same day against
`3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`
(11 060 056 B, exported as "asyncify" below). Nothing in this document is
estimated; every number came out of
`web/x64-alpine/tests/check-spin-containment.mjs` or the same driver run by
hand.

## 0. The short answer

**The system does not die. One core does — and each of the three dead ends is
now answered.**

The guest's wasm runs on a Worker thread. A loop that never syscalls keeps that
thread inside wasm, and **JavaScript cannot preempt wasm**. Everything outside
that thread stays alive:

* the page thread keeps running — its 8 ms timer fired **1208 × in 9.7 s**
  (≈125/s) and `requestAnimationFrame` **583 ×** (≈60/s) *while the guest was
  spinning*, so the HUD, the notice and the DOM never froze;
* the renderer process sat at **101 % of one core**, i.e. exactly one thread,
  sustained (idle baseline on the same page: **0–1 %**);
* after **3.66 s** of unread input the HUD says so
  (`客机 N 秒未读输入（M B 排队）`) and offers **重启客机**, which brings a
  working shell back in **1.02 s** (next command answered in **83 ms**);
* `^C` reaches the guest again. On the shipped preemptive artifact a
  syscall-free loop *does* call back into the host (that is what the budget
  check at loop back edges buys), so the adapter's host hook takes the byte
  there: measured `IN_TAIL +2`, `TTY_ECHO +5`, `WORKER_BEAT +6` within 300 ms
  of the keystroke, the loop stops **in place** (no restart, `recovery null`)
  and the prompt is immediately usable again. In `read(2)` it is **103 ms**
  (asyncify baseline: 103–104 ms, unchanged);
* on the non-preemptive asyncify artifact nothing ever reads the byte, and the
  page now **escalates** it instead of dropping it: `recovery.kind =
  interrupt-undeliverable` after a 1 s grace with a frozen heartbeat, **2.14 s**
  to the recovery and **1.00 s** more to the prompt;
* a pid-1 death is reported and recoverable in place: `客机已退出：退出码 134`
  (the guest's own `x64lang: bad guest address …` guard) or
  `客机已退出：RangeError…` (asyncify), with 重启客机 available in both —
  **1.02 s** back to a working prompt;
* a **page-thread** loop still starves every page timer (1 tick in 6 s), but the
  supervisor Worker recorded the episode from its own thread
  (`blockedMs 6004`, detected **+1743 ms** into it) and surfaced it in the HUD
  the moment the page ran again.

## 1. Measured cases

`CPU %` is the renderer process's `utime+stime` over a 2 s window (one fully
busy thread = 100 %). `notice` is the delay from the typed-but-unread byte to
`status().wedge != null`; the page's budget is `STALL_MS = 4000` plus its 200 ms
backstop, so 3.5–4.3 s is the designed window.

| case | input | guest CPU | stall notice | `^C` | page / HUD | recovery |
| --- | --- | --- | --- | --- | --- | --- |
| 0. control | `sleep 1000` + `^C` | n/a (guest in `read(2)`) | none | **works: prompt in 103 ms**, no restart (`recovery null`), next command 83 ms | — | none needed |
| A. spin **that syscalls** | `while :; do echo hi >/dev/null; done` + `^C` | one core-ish | none (it stops before the budget) | **prompt in 102 ms**, `guestState 1`, `recovery null`: a real interrupt, not a restart | — | none needed; next command 83 ms |
| B1. syscall-free spin, shipped (preemptive) guest | `IFS=; while :; do :; done` | **101 %** (one core) | **3.66 s**, `wedge.seconds=4`, `客机 4 秒未读输入（1 B 排队）` → counts up to `10 秒` | **taken in-guest** at a host poll point: `IN_TAIL +2`, echo `+5`, beat `+6`, guest out `+9` within 300 ms; loop stops in place, `recovery null` | alive: 125 ticks/s + 60 rAF/s; `#wedge` visible, no exception | none needed; prompt usable at once, next command 84 ms |
| B2. same spin, asyncify guest (earlier artifact) | same | 101–104 % | 3.55–3.66 s | **queued and never read**: `IN_TAIL +0`, echo `+0`, beat `+0`, `interruptQueued=true` — then **escalated**: `interrupt-undeliverable` at **2.14 s**, prompt **1.00 s** later | alive | automatic (the queued `^C` is the user's request); next command 83 ms |
| C1. recursion in a child | `sh -c 'f(){ f; }; f'; echo rc=$?` | n/a (dies in 729 ms) | none (the shell is healthy) | n/a | no page error, no `#err` | **contained and diagnosed**: `x64lang: bad guest address … width 8` + `rc=134` (asyncify: `Segmentation fault` + `rc=139`); prompt back 729 ms, next command 82 ms |
| C2. recursion in pid 1 | `f(){ f; }; f` | n/a (tree gone in 761 ms) | none (no guest left) | n/a | `state=DONE`, `#wedge` **visible**: `客机已退出：退出码 134` + 重启客机 (asyncify: `FAILED`, `#err` + `客机已退出：RangeError…`) | **重启客机 → prompt in 1024 ms**, next command 83 ms, notice cleared |
| D. host (page-thread) loop | `while (Date.now() - T < N) {}` injected via CDP | n/a (page thread, not the guest) | the page's own notice cannot appear (its thread is looping) | n/a | 6 s block: **1** timer tick (healthy: 250/2 s ≈ 750 per 6 s); a queued `1+1` returned after **5599–5601 ms** | **supervisor**: `page-unresponsive` recorded while blocked (`blockedMs 6004`, detected **+1743 ms**, `guestStalled {unread 1, beatAgeMs 6750}`), HUD `监督: 页面线程停摆 6 s（客机同时未读输入 1 B）`, restart request raised; 重启客机 → prompt 1018–1023 ms |

Notes worth keeping:

* the `^C` hook is `adapter.mjs` `_checkInterrupt(where)`: it peeks the ring
  (`tty.peekInterrupt()`), remembers the **currently running** process as the
  interrupt target (pid 1 included — the old `_checkChildInterrupt` skipped
  `cur.pid === 1`), takes the byte through the line discipline so it becomes a
  pending `SIGINT` for that process's kernel slot, and runs at every point
  where host code runs inside the guest: `dispatch()`,
  `__x64_host_signal_take`, `__x64_host_signal_pending`, `_idleOnce()`.
  `signal.hostTakes`/`hostSends` count the deliveries;
* a child fault leaves the guest through the *signal* path now
  (`proc.termSignal = SIGSEGV`, `exitCode = 128 + 11`), so `$?` is `139` and
  busybox ash prints `Segmentation fault` where it reports a signalled job
  (measured on the asyncify artifact: the subshell form printed it). The
  preemptive artifact catches the same fault earlier, in its own return-stack
  guard, and prints `x64lang: bad guest address …` with status `134`; both are
  diagnoses, and the silent `exit 127` that busybox ash says nothing about is
  gone either way;
* for pid 1 a fault is re-raised by the adapter (`if (proc.pid === 1) throw
  err`), the worker posts `{type:'exit', rc:-1, error}`, and the page turns that
  into `status.guestFault`; a guarded or ordinary exit arrives as a plain
  `{type:'exit', rc}` and the page records `status.guestGone`. Both render the
  same notice + restart control.

## 2. What the design guarantees now

| # | guarantee | evidence |
| --- | --- | --- |
| 1 | the guest never blocks the **page thread**: the HUD, the notice, timers and repaint keep running during any guest loop | 125 ticks/s + 60 rAF/s during a 101 % spin (case B) |
| 2 | a stall that involves unread input is **named** after 4 s, with the unread byte count and a live age counter | `#wedge` text `客机 4→10 秒未读输入（1 B 排队）` |
| 3 | `^C` reaches the **selected/foreground process, pid 1 included**, wherever the guest calls into the host | case A: 102 ms to prompt on a syscall-taking spin; case B1: taken in-guest on a syscall-free one; case 0: 103 ms in `read(2)`; all three leave `recovery null` and steal no bytes |
| 4 | a `^C` that nothing can consume is **not dropped**: after 1 s of grace with a frozen heartbeat the page restarts the guest on the user's behalf and records why | case B2 (asyncify): `recovery.kind = interrupt-undeliverable`, 2.14 s to the recovery, 1.00 s more to the prompt |
| 5 | the offered recovery always works: `worker.terminate()` kills a wasm thread stuck in an infinite loop | 重启客机 → prompt in 1018–1024 ms, 3/3 runs this session; a new SAB, a cleared transcript, a re-attached host dir |
| 6 | a guest fault in a **non-pid-1** process is contained and diagnosed | case C1: prompt back in 729 ms, `rc=134` + `x64lang: …` (shipped), next command 82 ms, no page exception |
| 7 | a **pid-1** death is reported *and recoverable*, whether it ends in `FAILED` (Worker error) or `DONE` (clean/guarded exit) | case C2: tree gone in 761 ms, `#wedge` = `客机已退出：退出码 134` + 重启客机, prompt back in 1024 ms, next command 83 ms |
| 8 | a page-thread block is **observed, recorded and surfaced** even though the page thread itself cannot run | case D: `page-unresponsive` with `blockedMs 6004`, `#supervisor` text, `supervisor.restartRequest` |
| 9 | the whole contract is machine-readable (`pumpMode`, `stallMs`, `wedge`, `guestFault`, `guestGone`, `recovery`, `interruptQueued`, `interruptGraceMs`, `supervisor`) and is asserted | `check-idle-hidden.mjs` + `check-spin-containment.mjs` |

What it does **not** guarantee:

1. that a `^C` becomes a `SIGINT` **inside** a guest loop with no host call at
   all: the byte is never read. The page can only end the guest, and does
   (case B2). Which of the two happens is a property of the shipped guest, so
   the test asserts the *outcome* (a prompt comes back, the byte is never
   dropped) and reports the path;
2. a prior task keeps running while another spins — unless the guest's own
   scheduler preempts it, which the shipped build does at its budget-check
   points (the *mechanism* is measured in `tools/x64lang/tests/preempt/`; this
   document only measures the page);
3. a restart that is *automatic* for a legitimate long command: the supervisor
   only **records, surfaces and asks** (`supervisor-restart-request`); the page
   restarts only for an explicit user `^C` or a click on 重启客机;
4. protection against a page-thread loop blocking *itself*: the supervisor
   reports it after the fact, it cannot interrupt the page thread — no browser
   API can.

### 2.1 Why `^C` needs both a hook and an escalation

* `tty-host.mjs` turns the `VINTR` byte into `SIGINT` inside the line
  discipline (`processByte`), which runs from `drainInputRing()` — i.e. from a
  guest `read(2)`/`poll(2)` (`SabTty.read()` / `SabTty.pollWait()`). Unchanged.
* `_checkInterrupt(where)` is the host hook (see §1 notes). On a preemptive
  guest it runs at every host poll point, including the ones a syscall-free
  loop reaches, so `^C` is an ordinary interrupt (case B1).
* An asyncify guest has **no** poll point inside a syscall-free loop, so the
  hook cannot fire. That is why the *page* carries the second half:
  `checkLiveness()` notices a queued `^C` (`interruptQueued`) whose heartbeat has
  been frozen for `INTERRUPT_GRACE_MS = 1000` — measured from the later of the
  last beat and the moment the byte was first seen, so a guest between two
  syscalls still gets a full second — and restarts the guest on the strength of
  the user's own keystroke, recording `status.recovery` (case B2). While such a
  `^C` is in flight the stall notice is deliberately *not* raised: the user's
  keystroke is not a stall.

## 3. Case D: the supervisor Worker

The watchdog used to live only on the page's main thread (`checkLiveness`,
`drain`, `renderWedge`) — the same thread the HUD and the restart button need.
A page thread that loops runs **no** timers and **no** message tasks (measured:
1 tick in a 6 s block against ~750, and a trivial `1+1` queued behind it took
5599 ms), so it cannot notice anything about itself.

`web/supervisor.js` is a second Worker on its own thread. It:

* is handed the tty SAB at start-up (`{type:'watch', sab, ctrlInts, stallMs,
  pageSilentMs, state, guestAlive}`) and samples 5 `Atomics.load`s every
  `sampleMs = 250` ms — no polling of the page, no per-frame work;
* keeps `WORKER_BEAT` and the ring heads as its liveness source: page silence
  ≥ `pageSilentMs = 1500` ms is a page-thread stall, and
  `guestState === 1 && unread > 0 && beatAge >= stallMs` is a guest stall (both
  read from the SAB, not from the page's labels, so they stay true when the page
  is stuck);
* **owns the guest Worker handle**: `page.js` creates the guest *through* it
  (`{type:'guest-start'|'guest-post'|'guest-stop'}`), so the thread that can
  `terminate()` a wedged guest is not the thread that is wedged;
* records up to 32 events in a ring (`page-unresponsive` with `blockedMs`,
  `seconds`, `guestStalled`; `guest-stall` when a frozen beat is followed by
  progress), pushes them to the page (`{type:'supervisor-event'}`), and — only
  when the stall coincided with queued guest input — raises
  `{type:'supervisor-restart-request'}`;
* **never restarts on its own**. The page shows the event in `#supervisor`
  (`监督: 页面线程停摆 6 s（客机同时未读输入 1 B）`) and the ordinary notice +
  重启客机 stay the only actor.

Message relay: the guest's messages reach the page as `{type:'guest-message',
epoch, data}`, with a monotonic `epoch` per guest Worker so a dead guest's late
`exit {error}` cannot paint a fault over a freshly booted shell (the page drops
any message with `epoch < guestEpoch`).

Cost: the supervisor adds one Worker with a 250 ms timer; the page's own cost is
unchanged (the existing 200 ms backstop also sends `page-beat`, no new
interval). The idle gates — `check-idle-node.mjs`, `check-idle-hidden.mjs`,
`check-cursor-blink.mjs --cost` — are unchanged and green (0 style recalcs/s).

## 4. Preemption, and what it did (not) change

The shipped artifact is the preemptive build: a flat `musttail` call stack, a
budget check at loop back edges / `rep` heads / every 256th mid-block
instruction, and `reason 9` (`guest return stack exhausted
(--preempt-retstack)`) for a return stack over 65 536. The mechanism and its
cost (+66 % on a 6-instruction loop, −4 % on call-heavy code, +0.2 % code size
at K=256) are measured in `tools/x64lang/tests/preempt/` and
`docs/x64lang-preemption.md`.

Measured on the real page today:

| check | result |
| --- | --- |
| boots the ash shell | **1390 ms** |
| builtin round trip (`echo`) | **83 ms** |
| `while :; do :; done` (no syscall) | renderer **101 %** — one core, unchanged by preemption (it is still one thread) |
| `^C` into that loop | **taken at a host poll point**: `IN_TAIL +2`, echo `+5`, beat `+6`, prompt back at once, `recovery null`; the page's fallback was not needed |
| runaway recursion (deep, pid 1) | `x64lang: bad guest address …` + exit status `134`: the guest's own guard, so the page sees a *diagnosable* exit (case C2) rather than the V8 `RangeError` |
| deep recursion in a non-pid-1 process | same diagnostic, shell survives (case C1) |
| a **page-thread** loop (case D) | **unchanged**: preemption is guest-side; the supervisor is what reports it |

So preemption (a) makes the guest's own `^C` reachable without the restart
fallback, and (b) turns runaway recursion into a diagnosis instead of silence.
It does not help the page thread, which is why the supervisor exists. On the
asyncify artifact the same page measured 2.6/2.9 s to the recovery through the
escalation path, `rangeError` → FAILED, and 243 ms child-recursion containment;
those numbers are the B2/C rows above.

## 5. The gaps, closed

1. **`^C` reaches the foreground process (pid 1 included)** — one hook
   (`_checkInterrupt`) at every host poll point, replacing the child-only
   `_checkChildInterrupt`, plus the page-side escalation for a guest that has no
   poll point at all. Case A, B1, B2.
2. **A dead guest offers recovery** — the reason is its own state
   (`status.guestFault` for a Worker-level fault, `status.guestGone` for an
   exit), rendered independently of the liveness watchdog, so the reason and
   重启客机 survive the transition to `FAILED` *and* appear for a plain `DONE`.
   Case C2.
3. **A watchdog that survives a blocked page thread** — `web/supervisor.js`, a
   Worker that owns the SAB and the guest Worker handle, samples from its own
   thread, records the episode (`supervisor.events`) and asks the page to
   restart. Case D.
4. (Bonus) **A child fault is reported through the signal path** instead of the
   silent `exit 127`: `$?` is 139 (asyncify, with `Segmentation fault`) or 134
   with `x64lang: bad guest address` (shipped). Case C1.

## 6. Reproduce

```sh
# the shipped page (the artifact is not rebuilt by this)
node web/x64-alpine/tests/check-spin-containment.mjs          # PASS: 36 checks

# a different staged tree
node web/x64-alpine/tests/check-spin-containment.mjs --dist /path/to/dist

# the preemption fixtures (mechanism only, no page)
cd tools/x64lang/tests/preempt
node harness.mjs --wasm fx/alarm-preempt.wasm --quantum 20000 --label alarm
node harness.mjs --wasm fx/alarm-wall.wasm --quantum 1000000000 \
     --wall 2000000 --wall-period 64 --label alarm-wall
node harness.mjs --wasm fx/spinners-preempt.wasm --spawn 0x401030 \
     --watch 0x402008 --quantum 20000 --label spinners
```

The test skips cleanly (exit 0, `SKIP:` reason) without Chromium, without a
staged tree, or on a platform without `/proc` (its CPU number would otherwise be
invented).