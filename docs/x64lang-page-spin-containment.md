# What an infinite loop in the guest does to the page

Status: measured on the real page (`web/dist`, headless Chromium, this machine,
node v24.13.1) against the **shipped Asyncify guest**
`web/x64-alpine/build/busybox-sh-uya.wasm`
(sha256 `3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`,
11 060 056 B). Nothing in this document is estimated; every number below came
out of `web/x64-alpine/tests/check-spin-containment.mjs` or the same driver run
by hand. The preemption mechanism itself is `docs/x64lang-preemption.md`; this
file is only about **what the page does when a guest refuses to give control
back**.

## 0. The short answer

**The system does not die. One core does.** The guest is a wasm module running
on a Worker thread; a loop that never syscalls keeps that thread inside wasm
forever. Everything outside that thread stays alive:

* the page thread keeps running — its 8 ms timer fired **1199 × in 9.6 s**
  (≈125/s) and `requestAnimationFrame` **578 ×** (≈60/s) *while the guest was
  spinning*, so the HUD, the notice and the DOM never froze;
* the renderer process sat at **101–104 % of one core**, i.e. exactly one
  thread, sustained (idle baseline on the same page: **0 %**);
* after **4 s** of unread input the HUD says so
  (`客机 N 秒未读输入（M B 排队）`) and offers **重启客机**, which brings a
  working shell back in **1.03 s** (next command answered in **83–85 ms**);
* `^C` does **not** work: it is queued and never read.

The genuinely bad cases are not the spin itself; they are (a) a **pid-1 guest
fault**, after which the page offers no visible restart control at all, and
(b) a **page-thread loop**, where by construction nothing can fire — see §3.

## 1. Measured cases

`CPU %` is the renderer process's `utime+stime` over a 2 s window (one fully
busy thread = 100 %). `notice` is the delay from the typed-but-unread byte to
`status().wedge != null`; the page's budget is `STALL_MS = 4000` plus its 200 ms
backstop, so 3.5–4.3 s is the designed window.

| case | input | guest CPU | stall notice | `^C` | page / HUD | recovery |
| --- | --- | --- | --- | --- | --- | --- |
| 1. user-space spin | `IFS=; while :; do :; done` at the ash prompt | **101–104 %** (one core), guest OUT ring quiet 0 B for 12 s | **3.55–3.59 s** after the first unread byte, `wedge.seconds=4`, text `客机 4 秒未读输入（1 B 排队）`, age counts up to 9 s | queued, never read: `IN_HEAD +1`, `IN_TAIL +0`, echo `+0`, `WORKER_BEAT +0`, guest out `+0` | alive: 125 ticks/s + 60 rAF/s; `#wedge` visible, no exception | **重启客机 → prompt in 1027 ms**, next command 85 ms |
| 2. spin + a real command in flight | `sh -c 'sleep 1000' &` then the spin; control first: `sleep 1000` + `^C` | 102.7 % (one core) | 4 s, `9 s 未读输入（21 B 排队）` | control `^C` on a foreground `sleep` works (**103–104 ms** to prompt); after the spin `^C` is queued and unread (`IN_TAIL +0`) | alive | same restart: **prompt 1022 ms**, probe 83 ms. `jobs` and `echo …` typed after `^C` were **not even echoed** and never ran (0 bytes consumed) |
| 3a. guest recursion in a child | `sh -c 'f(){ f; }; f'` | n/a (dies in 243 ms) | none (the shell is healthy) | n/a | no page error, no `#err` | **silent**: echo at 122 ms, prompt back 121 ms later, *no message at all*; shell alive, next command 82 ms |
| 3b. guest recursion in pid 1 | `f(){ f; }; f` | n/a (dies in 154–204 ms) | **none offered** (`#wedge` hidden) | n/a | `state=FAILED`, `#err` = `RangeError: Maximum call stack size exceeded` + stack | **no visible control**; programmatic click on the (hidden) restart button took 1026 ms, a reload took 1136 ms — a user has only the reload |
| 4. host (page-thread) loop | `while (Date.now() - T < N) {}` injected via CDP | n/a (page thread, not the guest) | **cannot appear** | n/a | 8 s block: **2** timer ticks and **6** rAF in 8 s (healthy: 1000 / 960); a queued `1+1` returned after **7603 ms** | none in-page; only the browser's own "page unresponsive" UI. Nothing in the page can interrupt it |

Case-3 details worth keeping:

* the fault is a V8 `RangeError` (wasm stack exhausted), **not** the lifter's
  return-stack trap: the shipped artifact is the nested-frame Asyncify build, so
  trap reason 9 (`--preempt-retstack`, §4) does not apply to it;
* for a child the adapter converts that into `exit 127`, and busybox ash prints
  nothing for `WIFEXITED 127`. The child's death is therefore **invisible**; the
  *shipped* artifact has no fault-signals engine (that is a separate build,
  `docs/x64lang-fault-signals.md`), so no `Segmentation fault` line appears;
* for pid 1 the adapter re-raises by design (`if (proc.pid === 1) throw err`),
  the worker posts `{type:'exit', rc:-1, error}`, and the page shows `#err`.

## 2. What the current design actually guarantees

| # | guarantee | evidence |
| --- | --- | --- |
| 1 | the guest never blocks the **page thread**: the HUD, the notice, timers and repaint keep running during any guest loop | 125 ticks/s + 60 rAF/s during a 101 % spin (case 1) |
| 2 | a stall that involves unread input is **named** after 4 s, with the unread byte count and a live age counter | `#wedge` text `客机 4→9 秒未读输入（1 B 排队）` |
| 3 | the offered recovery always works: `worker.terminate()` kills a wasm thread stuck in an infinite loop | 重启客机 → prompt in 1027–1030 ms, 4/4 runs; a new SAB, a cleared transcript, a re-attached host dir |
| 4 | a guest fault in a **non-pid-1** process is contained: the session survives and the shell keeps answering | case 3a: prompt back in 243 ms, next command 82 ms, no page exception |
| 5 | a **pid-1** guest fault is reported, not silent | case 3b: `FAILED` in 154–204 ms, `#err` carries the RangeError stack |
| 6 | the stall watchdog's own contract is machine-readable (`pumpMode`, `stallMs`, `wedge`) and is asserted | `check-idle-hidden.mjs` + `check-spin-containment.mjs` |

What it does **not** guarantee:

1. `^C` into a loop that makes no syscall — the byte is never read, so the line
   discipline never turns it into `SIGINT` (case 1, case 2);
2. any guest-side progress while one task spins: the guest has one wasm thread
   and no preemption, so a background job starves too (case 2);
3. a diagnostic when a *child* dies from a fault in the shipped artifact
   (case 3a — silent);
4. any recovery control after a pid-1 death: `checkLiveness()` is disarmed for a
   `FAILED` page (`const finished = state === 'DONE' || 'FAILED'`), and the
   worker still drains typed bytes into its tty host, so the tty never looks
   unread either. Both roads to the restart button are closed (case 3b);
5. protection against a **page-thread** loop (case 4).

### 2.1 Why `^C` cannot reach a spinning guest (code paths)

* `tty-host.mjs` turns the `VINTR` byte into `SIGINT` inside the line
  discipline (`processByte`), which runs only from `drainInputRing()` — i.e. from
  a guest `read(2)`/`poll(2)` (`SabTty.read()` / `SabTty.pollWait()`).
* `adapter.mjs:1163` `_checkChildInterrupt()` peeks the ring
  (`tty.peekInterrupt()`) and takes the `^C` through the line discipline, but
  **only for a child** (`cur.pid !== 1`) and **only at a guest syscall
  boundary**.
* So for a syscall-free loop there is no consumer of the ring at all: the byte
  stays in the SAB (measured `IN_TAIL +0`), nothing is echoed, and no signal is
  raised.

## 3. Case 4 is a design gap, not a bug to patch

The watchdog lives on the page's main thread (`checkLiveness`, `drain`,
`renderWedge`), and so does everything else the user could use: timers, message
handlers, the restart button. A page thread that loops runs **no** timers and
**no** message tasks — measured: 1–2 ticks in a 6–8 s block against ~1000, and a
trivial `1+1` queued behind it took 5600–7603 ms. Therefore:

* the notice cannot appear (it is produced by the thread that is looping);
* 重启客机 cannot be clicked (its handler is on the same thread);
* the OUT ring cannot be drained, so even a *healthy* guest's output would back
  up behind the loop.

Nothing in the page can interrupt it. Only browser-level machinery can (the
"page unresponsive" dialog, closing the tab). Note this is **independent of the
guest**: it would also freeze a page with no guest at all. There is no such loop
in `page.js` today (the drain paths are bounded and the host-dir executor
awaits), so this is a latent hazard, not a live defect — but a design change,
not a patch, is what closes it (§5).

## 4. What preemption changes when the flat guest ships

The mechanism (flat `musttail` call stack, a 5-instruction budget check at loop
back edges / `rep` heads / every 256th mid-block instruction, `reason 9` for a
return stack over 65 536) is built and measured in
`tools/x64lang/tests/preempt/`; the guest is **not shipped** because its fork
answers `ENOSYS` (`docs/x64lang-preemption.md` §6.4).

### 4.1 What I could measure on the real page today

The preemptive guest from the scratch tree (`/tmp/preempt2/guest/busybox-p.wasm`,
11 343 539 B, sha256 `af87bea1…`) was served to the same page (a copy of
`web/dist` with that one artifact substituted — the shipped file was not
touched):

| check | result |
| --- | --- |
| boots the ash shell on the real page | **yes**, 1240 ms (asyncify build: 1136–1495 ms) |
| builtin round trip (`echo`) | **83 ms** — same as the shipped guest |
| external applet (`ls /`) | `sh: can't fork: Function not implemented` — fork is still not through it |
| `while :; do :; done` + `^C` | renderer **101.3 %** (one core, unchanged); `^C` queued and unread (`IN_TAIL +0`, echo `+0`); **no prompt in 12 s**; probe after `^C` unanswered in 9 s |
| page during the preempt spin | 1505 timer ticks in 12 s (≈125/s) — the HUD is alive, as in the shipped build |

So **preemption alone does not fix `^C` on the page**: it makes the guest's own
scheduler fair, but the `^C` byte in the SAB is still only converted into
`SIGINT` by the line discipline, and the guest's new signal poll asks the
*kernel* pending mask, not the ring:

* `sched_poll_signals()` → `env.__x64_host_signal_pending` →
  `adapter.mjs:796 _signalPending()` → `wasm_proc_sig_pending(slot)`, i.e. the
  c6os kernel's pending word (`adapter.mjs:3310`).

A host timer therefore *does* reach a spinning guest (proof below), while a
keyboard `^C` does not — the byte has not become a signal yet.

### 4.2 What the shipped preempt guest will change

| after the flat guest ships | before | after | evidence |
| --- | --- | --- | --- |
| interrupt latency for a syscall-free loop | none (never) | bounded: 256 guest instructions ≈ **2.6 µs**, quantum 20 000 points ≈ **221 µs p50 / 302 µs steady max** per slice | `docs/x64lang-preemption.md` §4.2, `fx/spinners` (p50 236 µs, p99 766 µs this run) |
| a host-timer signal delivered to a spinning guest | not possible | **yes, 5/5**, handler runs on the interrupted stack | rerun today: `node tools/x64lang/tests/preempt/harness.mjs --wasm fx/alarm-preempt.wasm --quantum 20000` → `exit=0 preempts=17`; `--wasm fx/alarm-wall.wasm --quantum 1000000000 --wall 2000000 --wall-period 64` → `exit=0 wallHits=5` |
| other guest tasks while one spins | starve (one wasm thread, no yield) | run: round robin, **400 switches / 399 preemptions / 200 slices per task, 20 000 guest instructions per slice** in `fx/spinners`, 60–90 ns per switch | same harness, rerun today |
| deep recursion | V8 `RangeError` → child exits 127 silently (case 3a) | guest trap `reason 9` at the call that would overflow 65 536 frames → `exit=132` on the ordinary fault path | `deep.c -DDEPTH=200000` → `guest trap at 0x401011 reason 9` |
| `^C` into a spinning guest | never | **still not, unless one host-side hook is added**: at a preemption point the host must `peekInterrupt()/takeInterrupt()` for the selected pid too (what `_checkChildInterrupt()` already does for children, `adapter.mjs:1163`). With that, the `^C` becomes a pending `SIGINT` and the 5/5 delivery path above applies | measured above: the preempt guest alone left `^C` queued and unread for 12 s |
| a page-thread loop (case 4) | nothing | **nothing** — preemption is guest-side | — |

Cost model to keep in mind (same doc): +66 % on a 6-instruction loop
(3.65 ns per preemption point), −4 % on call-heavy code, +0.2 % code size for
mid-block points at K=256.

## 5. What needs a design change (not a patch)

1. **Move the liveness watchdog off the page's main thread.** A second Worker
   (or the guest Worker's own timer, which keeps running when the page thread is
   stuck) that owns the SAB, samples `WORKER_BEAT`/ring heads and can
   `terminate()` the guest Worker would make case 4 recoverable and would keep
   case 1's notice honest even if the page thread is busy. Today the observer and
   the observed share one thread.
2. **Give a `FAILED` page a visible restart control.** After a pid-1 guest death
   the page knows the guest is gone (`state=FAILED`) and still hides the only
   button that can bring it back. Either the HUD shows 重启客机 whenever
   `state === 'FAILED'`, or `checkLiveness()` stops treating `FAILED` as "nothing
   to report".
3. **A host-side `^C` peek at preemption points** (see §4.2) so that the one key
   every user reaches for becomes a real interrupt; that is one hook plus the
   signal-delivery path that is already proven 5/5.
4. **Ship the fault-signals engine with the guest** (or accept silence): today a
   child fault is invisible in the terminal, so "my command did nothing" has no
   explanation.

## 6. Reproduce

```sh
# the shipped page (the artifact is not rebuilt by this)
node web/x64-alpine/tests/check-spin-containment.mjs          # PASS: 22 checks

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