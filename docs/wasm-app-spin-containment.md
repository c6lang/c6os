# A spinning user app in the page: today's behaviour, and the containment options

Status: **shipped for `web/alpine`** (asset version 14; the liveness watchdog was
ported from `web/x64-alpine`, which already had it). The "before" column below is
the measurement this document was originally written from; the "after" column is
the same command run against the shipped page. Every number comes from
`node tools/wasm-browser/check-app-spin.mjs`, which builds a real spinning
wasm32 app (and an apk for it), serves both page trees, and drives a real
Chromium over CDP. What remains genuinely unfixable (a call-free loop) is called
out as such, in the page and here.

## 1. The question

Wasm has no hardware preemption. A guest `loop` that makes no import call
cannot be interrupted from JavaScript: the Worker is inside one WebAssembly
call and no page event, no `postMessage`, no timer and no `Worker.onerror` can
run on that thread. Everything the page can still do is on the **main thread**.

The two page variants in this repo both keep the guest in one Worker, so the
expected answer is "the Worker wedges, the page stays alive, only killing the
Worker recovers". That is what was measured. The interesting part is what each
page does with it: `web/x64-alpine` already turned the kill into a 4 s notice
and a button; `web/alpine` now does the same (this document records the
measurement before and after that change).

## 2. How it was measured

* Host: Deepin 25, Chromium 139.0.7258.66, `--headless=new`, one page per run,
  static server on loopback.
* `web/alpine`: a copy of `web/alpine` plus a temp overlay; two new packages
  (`spin`, `spinio`) are appended to the image's real `/repo/wasm` apk v2
  repository (control+data gzip members, PAX `APK-TOOLS.checksum.SHA1`,
  `APKINDEX` with `C:`/`datahash`), `image.json` lists the new files, and the
  page installs them with the same command it uses for `hello`:
  `apk add --allow-untrusted --repository /repo/wasm spin spinio` (206 ms). The
  page tree is served with `COOP: same-origin` + `COEP: require-corp`.
* `web/x64-alpine`: the staged `web/dist` tree served with
  `tools/wasm-browser/serve-pages.mjs` (GitHub Pages semantics: subpath, no COI
  headers, `coi-serviceworker.js` reload), exactly like the other browser tests.
* The spinning apps are compiled with the repo's own wasm32-linux sysroot
  (`build/wasm-linux/sysroot`, same flags as `tools/wasm-apk/hello.c`):
  * `spin`: `write(1, banner)` then `volatile unsigned long n; for(;;) n++;`
    — **no syscall inside the loop**;
  * `spinio`: same, but `write(2, ".")` every 200 000 iterations — a
    syscall-rich spinner.
* For `web/x64-alpine` the equivalent is the guest shell's own lifted loop:
  `echo SPIN-STARTED; while :; do :; done`. A separately-executable ELF applet
  is not possible on this page: `execve` starts **one instance of the same
  lifted wasm module per process** and there is no ELF loader
  (`web/x64-alpine/web/adapter.mjs:3570-3575`), so a new ELF cannot be carried
  by the image and run. The ash builtin loop is the same machine shape an
  infinite-loop lifted applet would have (guest code, no import call).
* CPU is read from `/proc/<pid>/stat` (utime+stime) for the whole process tree
  of the Chromium this test launched, sampled over 8 s.

Rerun (about 3 minutes; the `web/alpine` half is 32 stable checks):

```sh
node tools/wasm-browser/check-app-spin.mjs --variant alpine   # PASS: user-app spin containment (32 checks)
node tools/wasm-browser/check-app-spin.mjs --variant x64 --no-build
JSON_OUT=/tmp/spin.json node tools/wasm-browser/check-app-spin.mjs   # both variants
```

It needs Chromium (`CHROMIUM=/usr/bin/chromium`) and
`build/wasm-linux/sysroot` for the wasm32 half (the script looks next to the
checkout/worktree); without the sysroot the alpine half **skips with a printed
reason** and the x64 half still runs. The x64 half needs `web/dist`
(`tools/wasm-browser/build-x64-alpine.mjs --root web/dist` stages it).

## 3. web/alpine — before and after shipping the watchdog

Both columns are the same test (`--variant alpine --hold-ms 8000`) against the
same overlay; only `web/alpine` changed (v13 → v14). "Before" = the page this
document originally measured; "after" = the shipped page.

| What | Before (v13, no liveness channel) | After (v14, shipped) |
| --- | --- | --- |
| TTY control SAB | 16 ints / 64 B, no heartbeat | 18 ints / 72 B — `OUT_NOTIFY` (output wake) + `WORKER_BEAT` (liveness) |
| Boot to a usable shell prompt | 460 ms | 531 ms (same path; run variance) |
| Normal guest command round trip (`echo SPINBASE`) | 108 ms | 7 ms (event-driven pump: the page drains on the `tty-out` message instead of a timer) |
| `apk add spin spinio` from `/repo/wasm` | 206 ms | 203 ms |
| Spinning app starts (first write reaches the terminal) | 206 ms | 206 ms |
| Terminal echoes typed bytes afterwards | yes (local echo) | yes (local echo) — and now `status().unreadInput` counts them |
| Guest consumes typed bytes | no — `GUEST_IN_BYTES 90 → 90`, `READ_CALLS 4 → 4` | no — `GUEST_IN_BYTES 90 → 90`, `READ_CALLS 4 → 4` |
| `^C` on a **call-free** spin | printed locally, `0x03` written to the ring, nothing else | same, and the notice now says it is stuck: `（含 ^C，送不进去）` |
| `^C` on a **syscall-rich** spin (`spinio`, `write(2)` loop) | not measurable — the byte could never be delivered | **prompt back in 104 ms** (real SIGINT at the next syscall boundary), next command usable |
| `^\` / `^Z` | dropped silently by the line editor | still not delivered (no VQUIT/VSUSP, no job control), but the page prints one line saying so |
| Page main thread alive | yes (+369 20 ms ticks in 8 s) | yes (+369 20 ms ticks in 8 s) |
| HUD honesty | `banner=RUNNING`, `kv-bytes` frozen, no notice, no field | `客机 N 秒未读输入（M B 排队）` + `重启客机`; `status()` carries `workerBeat`, `beatAgeMs`, `unreadInput`, `stallMs`, `pumpMs`, `wedge`, `guestFault`, `layout` |
| Time until the page notices | **never** (30 s measured) | **4549 ms after the spin started** (4 s of frozen beat); notice showed `7 秒未读输入（16 B 排队）` |
| Watchdog text | — | says the tty is not being read; never claims CPU is high |
| Does the page kill anything on its own | — | **no** — never auto-kills; the user presses 重启客机 |
| Worker CPU / process count | 100.6 % of one core (8 processes) | 100.7 % of one core (8 processes) — unchanged, a spinning guest is a spinning guest |
| Recovery | reload the tab only (no terminate path) | **重启客机 = `worker.terminate()` + fresh Worker**: prompt **213 ms**, usable **217 ms**, notice cleared, wedged loop gone |
| Recovery cost | reload loses the whole page (memfs reset) | same memfs reset (the UI says so): `/usr/bin/spin` → `No such file` after the restart |
| Idle pump | `setInterval(drain, 8)` — 125 Hz of SAB polling forever | event-driven (`tty-out` message) + a 200 ms backstop, the same backstop `web/x64-alpine` uses; **0.19 % of one core** of renderer main-thread script time while idle (whole Chromium tree 1.8 %, of which the browser process alone is 1.2 %) |
| Watchdog false positives | — | a long silent computation with queued input shows the same notice — by design: it is a liveness signal, not a CPU limit |

Bottom line for v14: the page still could not preempt a call-free loop and the
Worker still burned one core while it spun, but the page **said** the tty stopped
being read within ~4 s of the input being queued, reported the queue depth and
age, offered one button that ended the spin, and `^C` reached any app that made a
syscall. Only a genuinely call-free loop still needed the restart.

## 3.1 v15 — the call-free loop is now killable (H1 shipped)

`web/alpine` v15 instruments every module the loader instantiates, so a loop back
edge calls `env.__budget(1)`; the host throws at the next poll when the process
should die. Mechanism and cost: `docs/wasm-app-interrupt-options.md` §11.

| What | v14 (watchdog only) | v15 (shipped) |
| --- | --- | --- |
| TTY control SAB | 18 ints / 72 B | **20 ints / 80 B** — `KILL_REQ` + `BUDGET_EDGES` |
| Image rewrite before the shell starts | — | `path=instrumented`, 3 205 loops, **610-655 ms** (3 modules) |
| The in-process check, during an 8 s spin | nothing to count | back edges **7 094 272 → 441 008 128** |
| `^C` on a **call-free** spin, wedged | byte queued forever; `（含 ^C，送不进去）` | **`Killed`, `$?` = 137, 208 ms** — one process, not the Worker |
| The shell afterwards | gone (restart reset memfs) | **still running**, runs the next command, `apk`-installed app still in memfs |
| `sh -c 'while :; do :; done'` + 杀掉卡住的进程 | not possible | prompt **4 ms**, `$?` = **137** |
| A legitimate 300 k-iteration `awk` | — | correct sum, status 0, 1 727 ms, **not** killed |
| `^\` / `^Z` | not delivered | still not delivered (no VQUIT/VSUSP) |
| Notice text | `客机 N 秒未读输入（M B 排队）` | the same **plus `（已跑 K 条回边）`**, so a live check is distinguishable from a dead Worker, and a second button 杀掉卡住的进程 |
| Recovery | 重启客机 only | 杀掉卡住的进程 **or** 重启客机; restart is still the answer for a refused module, and it is now slower (**1 030 ms** vs 213 ms: a new Worker re-instruments the image) |
| Idle cost | 0.19 % main-thread script time | **0.15 %** main-thread script time, 1.5 % of one core for the whole Chromium tree |
| Wedged cost | ~100 % of one core | ~100 % of one core — unchanged; H1 kills it, it does not make it cheap |
| Runtime cost | — | **1.2 ns per back edge** (tight loop), +14.9 % on an `awk` loop, ~0 % on syscall-bound work, plus ~170 ms once per module |

Bottom line for v15: a call-free spin in `web/alpine` is now **one killable
process**. `^C` (while the notice is up) or the HUD button ends it with a real
`Killed`/`137`, the shell and everything `apk` installed survive, and the restart
button remains for the modules the rewriter refuses (SIMD, GC, wasm exception
handling) — which the page reports as `fallback` instead of pretending.

## 4. Today (web/x64-alpine — lifted x86-64 guest)

| What | Measured |
| --- | --- |
| Watchdog budget (`status().stallMs`) | **4000 ms** |
| Boot to a usable shell prompt | **1361 ms** (localhost) |
| Normal guest command round trip | **103 ms** |
| Entering `echo SPIN-STARTED; while :; do :; done` | the echo appears; the loop then wedges the Worker (`workerBeat=62`, frozen; `unreadInput=0`) |
| Notice before anything is typed | **hidden** — the watchdog needs unread bytes, so an idle-looking wedge is silent |
| `^C` | **nothing**: no signal, no output, no prompt, `workerBeat 62 → 62`, the `0x03` byte stays unread |
| Notice after one typed byte | **shown**, `客机 4 秒未读输入（1 B 排队）` + 重启客机 button; `wedge={seconds:4, queued:1, outQuietSeconds:4, beat:62}`; first appearance **~4.1 s after the spin started** (1.3 s after the `^C`, because the beat had already been stopped for ~2.6 s) |
| Typed commands while wedged | neither echo nor output; `unreadInput 16`, `GUEST_IN_BYTES 53 → 53` |
| Page main thread alive | **yes** — the whole page keeps running (top-level document, xterm, HUD, watchdog) |
| Worker CPU / process count | **100.9 % of one core** in the renderer process (Chromium tree: 9 processes) |
| 重启客机 recovery (`worker.terminate()` + fresh Worker) | prompt **1022 ms**, usable **1126 ms**; notice clears; the loop is gone |
| Syscall-rich lifted spinner (`while :; do echo x > /dev/null; done`) | **also wedges**: `workerBeat 63 → 63`, no prompt, one byte unread, `beatAge 1497 → 3001 ms` — syscalls other than the tty read path are not input-pump points |
| Can the shell terminate anything? | no: guest `kill` only writes the kernel's in-Worker signal table; the only terminate is the page's `worker.terminate()` behind the watchdog button |

So this variant is the honest one today: no lie, a 4 s notice, one button, and
~1.1 s to a fresh prompt. It still loses the whole guest (and the running
command), and a legitimate 30 s computation that reads no input will show the
same notice.

## 5. Execution model (same Worker or new Worker?)

**Both variants run every guest process inside the page's single Worker.** A
user app is instantiated *in place*; there is no per-app Worker and no timeout
for a running app.

`web/alpine` (wasm32):

* `web/alpine/alpine-page.js:1602` — the page creates exactly one Worker
  (`new Worker(status.workerUrl, { type: 'module', name: 'wasm-alpine-tty' })`).
  `restartGuest()` (`:1717`) is the only terminate path: `stopWorker()`
  (`:1657`) calls `worker.terminate()` and `startWorker()` builds a fresh Worker,
  so the SAB views, the transcript and the guest are all new.
* `tools/wasm-alpine-pages/browser/entry-worker.mjs:12-18` — that Worker calls
  the unmodified `runWasm()` and "the guest runs synchronously on this Worker
  thread, so once runWasm() starts the only channel that can still reach the
  page is the SAB". The published artifact is the built copy of the same code
  (`web/alpine/alpine-worker.bundle.js`, made by
  `tools/wasm-alpine-pages/browser/build.mjs`).
* `tools/wasm-linux/linux-host.mjs:4700` — every guest process is
  `new WebAssembly.Instance(module, { linux: { syscall, … } })` on that thread
  (same line in the bundle: `web/alpine/alpine-worker.bundle.js:20158`).
  `execve` is `throw new ExecRequest(req)` (`:398`, syscall case `:4425`) and
  the host "runs the new one inline" (`:4780`); `fork`/`wait4` are a JS
  snapshot and a cooperative queue (`forkImport()` at `:4671`,
  `snapshotProcess()` at `:1240`, `pump()`/`runProcess()`), not threads.
* `web/alpine/alpine-page.js:1182` — line-mode `^C` calls `interruptLine()`,
  which writes `0x03` into the ring. Two delivery points turn that byte into a
  real SIGINT: the Worker's `ttyRead()` line discipline (when the guest reads),
  and — for an app that keeps making syscalls without reading stdin —
  `tools/wasm-linux/linux-host.mjs:4617-4630`, which polls
  `fs.takePendingInterruptSync()` at **every syscall boundary** and calls
  `sysSignalSend(2, …)`, so that syscall (and the next read) returns `-EINTR`.
  A guest that makes **no** syscall has neither point; that is the case that
  still needs the restart, and the page says so.
* `web/alpine/alpine-page.js:1204` — `^\`/`^Z` are still not delivered: this
  line discipline has no VQUIT/VSUSP and there is no job control to send them
  to. The page now echoes them and prints one explanatory line instead of
  dropping them silently.
* Liveness channel (new in v14): `web/alpine/tty-layout.mjs` appends
  `OUT_NOTIFY` (page-side output wake — the Worker posts `tty-out` when output
  is pending, so the pump is event-driven) and `WORKER_BEAT` (bumped on every
  tty `read`/`write` path; source of truth
  `tools/wasm-alpine-pages/browser/tty-state.mjs:137,195,224,230`).
  `checkLiveness()` (`alpine-page.js:1399`) shows the notice when
  `unreadInput > 0` and the beat has been frozen for `STALL_MS = 4000` (`:76`) —
  the same number and the same text as `web/x64-alpine` — and never auto-kills.
  A SAB size / ctrl-int mismatch fails loudly at `tty-attached`
  (`TTY layout mismatch: … reload the page …`).
* Idle cost: the only page polling is a 200 ms backstop (`:1650`, `PUMP_MS`),
  and the beat is written only when the guest touches the tty — no per-frame
  work, nothing in the guest's hot path.

`web/x64-alpine` (lifted x86-64):

* `web/x64-alpine/web/page.js:1023` — one `new Worker('./worker.js')`; the
  worker builds one runtime (`web/x64-alpine/web/worker.js:532`).
* `web/x64-alpine/web/adapter.mjs:3353` — one `WebAssembly.Instance` per guest
  process inside that Worker; `:3570-3575` "the x4d exec bridge starts one
  instance of the same wasm module per process … there is no ELF loader";
  `:3319` the guest's only import is `linux.syscall`.
* `adapter.mjs:3359-3365` — signals are taken **at a return from
  `__x64_syscall()` to guest code**, i.e. only when the guest makes a syscall.
  The tty host that would turn `0x03` into SIGINT lives in the same Worker
  (`web/x64-alpine/web/tty-host.mjs`, beat at `:602-612` and on the tty
  read/write paths at `:738`, `:784`).
* Watchdog/terminate: `page.js:721` `STALL_MS = 4000`; `:738`
  `stuck = !finished && queued > 0 && quietMs >= STALL_MS`; `:751` the notice
  text; `:974` `worker.terminate()`; `:1762` the 重启客机 click calls
  `stopWorker(); startWorker();`.
* Asyncify is present in the shipped guest but does not help: the module's
  exports (measured, 50 entries) include the five `asyncify_*` functions and
  **no** `x64_sched_*` (the `--preempt` build is not shipped), and asyncify can
  only unwind at an instrumented import return — a call-free loop has none.

## 6. Design options, with costs

### (a) One Worker per app: app = process, `Worker.terminate()` as SIGKILL

What moves:

* The guest instance, its linear memory and (for x64) the soft-MMU page tables
  move into the app Worker; so does the tty line discipline or a proxy for it.
* The kernel/VFS/process table/fd table must either move with it (each Worker
  runs its own `linux-host.mjs`/`createRuntime`) or stay in the shell Worker and
  be reached over a SAB request/reply bridge. The bridge pattern already exists
  (`web/x64-alpine/web/hostdir-fs.mjs:10-12,118-125`: post one request, park in
  `Atomics.wait`, the other side answers in the SAB) and its limitation is the
  important one: **a Worker blocked in `Atomics.wait`/inside a `runWasm()` call
  cannot answer new requests**, so the kernel side needs its own always-live
  Worker (three tiers), not the shell Worker.
* Sizes that have to be duplicated or shared: c6os kernel module **540 161 B**
  (`web/x64-alpine/c6os/build/wasm-load/c6os.wasm`), lifted BusyBox
  **11 060 056 B**, image **8 297 278 B**; wasm32 BusyBox **1 607 573 B**,
  apk **391 996 B**, user app ~6 KB, page Worker bundle **746 355 B**.
* Instantiation latency: a fresh Worker + full boot is the measured cost —
  x64 **1022-1461 ms** to a prompt, wasm32 **326-460 ms** (localhost, warm
  HTTP cache; add download time on a real deploy). A warm pool removes the
  latency but keeps one instance + linear memory resident per idle process
  (exact RSS not measured here; x64 already gives each process its own memory
  snapshot, so the marginal memory is "one guest linear memory per process").
* `fork`/`wait4`/pipelines change the most: `fork` today is a JS snapshot of
  the parent's linear memory and pipes are in-memory rings
  (`makePipe()` at `linux-host.mjs:1701` builds an in-Worker ring;
  `adapter.mjs:3353`; `web/x64-alpine/README.md:36-38` "one
  `WebAssembly.Instance` per process, snapshots the parent's linear memory on
  fork"). Per-app Workers make
  a fork a new Worker with a copied heap, a pipe a byte stream over SAB, and
  `wait4` a cross-Worker status message. `cmd1 | cmd2` becomes two Workers plus
  a pipe protocol.
* What the shell can then report: a real `Killed` — `wait4` status
  `WIFSIGNALED(SIGKILL)` / exit 137 — because `terminate()` is observable as a
  killed child; today the loop simply never returns, so there is nothing to
  report.

Can interrupt: any app, including a third-party wasm we did not build, by
killing its whole Worker. Cannot interrupt a single app's compute while keeping
its state: it is kill-only (no SIGINT handler, no checkpoint).

Cost: **high** (three-tier Worker + VFS/fd/pipe/wait4 relocation, memory and
latency per idle process, largest semantic risk). This is the right long-term
process model, not a small patch.

### (b) Cooperative checkpoints (rebuild apps with our lifter `--preempt`)

* For the x64lang guest this exists and is measured: `tools/x64lang/tests/preempt/`
  (`docs/x64lang-preemption.md`): a deterministic quantum (default 20 000 loop
  back edges ≈ 120 000 guest instructions), slice p50 **221 µs** / p99
  **782 µs** / steady max **302 µs**, switch **0.9-1.9 µs**, **+66 %** runtime
  on a 6-instruction tight loop (3.65 ns per checkpoint), and SIGALRM delivered
  to a spinning, syscall-free guest **5/5** with the handler on the interrupted
  stack. It is not shipped: the pinned `busybox-sh-uya.wasm` exports no
  `x64_sched_*` (measured this session).
* For wasm32 user apps there is no equivalent in the repo: musl/clang has no
  instrumentation pass, so the app itself would have to be compiled with a
  budget check (e.g. `if ((++n & 0xffff) == 0) host_callcheck();`). Only apps we
  build that way can be interrupted; a third-party `.wasm` cannot be forced —
  the host loads it as an opaque module (`web/x64-alpine/README.md`
  "capability, not proof").

Can interrupt: instrumented code only, at a known point, with real state
preserved (a signal handler or a proper yield). Cannot interrupt arbitrary
third-party wasm, and it costs runtime on every tight loop.

Cost: **medium** for the x64 lifter we own (rebuild + JS scheduler wiring +
the measured overhead); **large** for wasm32 (new compiler/instrumentation
work). For our own apps that make syscalls, `^C` already works today via the
host's per-syscall interrupt poll (§5); this option is what would also cover a
**call-free** loop while keeping the guest's state.

### (c) JSPI / asyncify

They suspend only at an import call. `docs/x64lang-preemption.md` §2 states it
plainly: asyncify "unwinds only at a *return* of the instrumented import … the
replay re-executes guest instructions (memory writes, syscalls) that already
happened"; JSPI "can only suspend and resume a wasm stack at an import boundary
… no `yield` for a frame that never calls an import. It therefore cannot
interrupt `jmp $`". The measurements agree: the shipped x64 guest carries the
five `asyncify_*` exports but the call-free loop wedges anyway, and the
syscall-rich loop that never reads the tty wedges too.

Can interrupt: blocking imports (fork, sleep, read) only. Cannot interrupt the
target shape at all.

Cost: no protection gained for the case this document is about; not worth the
complexity.

### (d) Timeout supervisor (watchdog → terminate the guest's Worker) — **shipped**

* Shipped on `web/x64-alpine`: 4 s without a tty read while input is queued →
  notice + 重启客机 → `worker.terminate()` + fresh Worker, measured **1126 ms**
  to a usable prompt.
* **Now also shipped on `web/alpine`** (asset version 14): `WORKER_BEAT` +
  `OUT_NOTIFY` in the tty SAB, the beat bumped by the Worker's tty read/write
  path, and the x64 `checkLiveness` policy ported verbatim — `STALL_MS = 4000`,
  `unreadInput > 0 && beatAge >= STALL_MS`, the same `客机 N 秒未读输入（M B
  排队）` text, no auto-kill. Measured: notice **4.6 s** after the spin started,
  重启客机 → prompt **213 ms** / usable **217 ms**, notice cleared, wedged loop
  gone. `^C` reaches a spinning app that still makes syscalls (prompt **104 ms**,
  real SIGINT at a syscall boundary, see §5); a genuinely call-free loop keeps
  the byte queued, and the notice says `（含 ^C，送不进去）`.
* What it can interrupt: the **whole guest Worker** (every process, every open
  pipe), so a pipeline dies together and the running command's state is lost.
  It cannot deliver SIGINT to just one app.
* Policy question: a legitimately long computation that reads no input (a
  `tar`/`gzip` of a big tree, a numeric loop) trips the same rule. The shipped
  behaviour is the honest one: **notice + explicit user action, never an
  automatic kill**, and the threshold is described as "the tty is not being
  read", not as a CPU budget. An opt-in `run --timeout N` wrapper is the right
  place for an automatic kill.

Cost: **small** (ported an existing, tested mechanism: two words in the SAB
layout, the beat on the existing read/write paths, ~200 lines page-side, one HUD
notice/button, plus the event-driven pump). Risk: **low**, with one policy
footgun (false positives); it is coarse.

## 7. Ranking, and what was shipped

Ranked by protection gained / (work + risk):

1. **(d) timeout supervisor on `web/alpine`** — covers every wedge shape
   (third-party wasm included), reuses a mechanism already measured on the
   other page, small work, low risk. It is coarse (kills the whole guest), but
   before it the alternative on that page was "reload the tab". **Shipped.**
2. **(b) `--preempt` for the lifted guest** — the only option that would make
   `^C` interrupt a **call-free** spin while keeping the guest; medium work and
   a measured +66 % tight-loop cost; does not cover third-party wasm.
3. **(a) one Worker per app** — **decided against (2026-12-05)**, see
   `docs/wasm-app-interrupt-options.md` §8: per-app SIGKILL and an honest
   `Killed` status are obtained instead by instrumenting the module at load
   (H1), and the isolation per-app Workers buy costs a ~23 µs cross-thread
   round trip per syscall (vs 123 ns for the in-worker switch), one 11 MB
   linear memory per process, and our own quantum/priority scheduling.
4. **(c) JSPI/asyncify** — cannot interrupt a call-free loop; no gain here.

Shipped in one change (asset version 14), exactly the first step this document
recommended:

1. `WORKER_BEAT` (plus `OUT_NOTIFY`, the event-driven output wake) in the
   wasm32 tty SAB, bumped in the Worker's tty read/write path — the same place
   `READ_CALLS`/`GUEST_STATE` are written; the layout size and ctrl-int count
   are checked at `tty-attached` and a mismatch fails loudly;
2. `web/x64-alpine/web/page.js`'s `checkLiveness` policy ported verbatim
   (`STALL_MS = 4000`, `queued > 0 && quiet >= STALL_MS`, the same notice text,
   no auto-kill) with a `重启客机` button that does
   `worker.terminate(); startWorker();` — plus a `FAILED`-guest case that offers
   the same button;
3. this script's alpine assertions flipped from "no notice" to the fixed
   behaviour: notice at ~4 s with age + queue depth, restart in ~0.2 s,
   `^C` interruptible for a syscalling spinner, and the call-free spin still
   needing the restart (asserted, not hidden);
4. the page and this document now state the split plainly: `^C` reaches any app
   that makes a syscall, `^\`/`^Z` cannot be delivered (no VQUIT/VSUSP, no job
   control), and a call-free loop can only be ended by 重启客机 (which resets
   memfs, so apk-installed apps are gone).

That gets the wasm32 page from "silently wedged forever" to "honest notice +
one-click recovery" without touching the execution model.

**Shipped in v15** (same page, asset version 15): the per-app `Killed` semantics
this document listed as the follow-up are now there — via load-time
instrumentation (H1) rather than per-app Workers. Every module the loader
instantiates gets a check per loop back edge, `^C`/the HUD button set `KILL_REQ`,
and the guest dies as one process with `signal = 9`, status 137, `Killed` in the
shell, and no memfs reset (§3.1; mechanism and cost in
`docs/wasm-app-interrupt-options.md` §11). (a) and (b) stay unbuilt: (a) was
decided against for the reasons in §6, and (b) covers only our own toolchain
output, while H1 covers third-party wasm too.

## 8. What this measurement does not prove

* No real infinite-loop **ELF** was run on `web/x64-alpine`, because that page
  cannot run one: every `execve` starts the same lifted module (no ELF loader,
  `adapter.mjs:3570-3575`). The equivalent shape (lifted guest loop, no import)
  was measured.
* Boot/latency numbers are loopback with a warm HTTP cache; a deployed page adds
  the asset download (11.06 MB guest + 8.30 MB image for x64, 1.61 MB BusyBox +
  746 KB bundle for wasm32).
* Memory per idle process / per extra Worker was not measured (only module and
  image sizes are given); no WASM RSS figure is claimed.
* The 4000 ms watchdog is a tty-read policy, not a CPU/time budget: a long
  silent computation and a wedged Worker look the same to it by design.
* Shipped `web/alpine` still cannot preempt a call-free loop: the Worker keeps
  one core busy until the user presses 重启客机. `^C` works only for apps that
  make syscalls (the host polls at each syscall boundary); a wasm32 app that
  makes no call at all is asserted un-interruptible, not hidden.
* Restarting the guest resets the guest's in-memory root.  Apps installed with
  `apk add` now come back from OPFS (§9 below), but every other write (`vi`, a
  shell redirect, `wget`) is still lost with memfs — a real persistence layer
  for arbitrary guest files is not implemented and is not claimed.
* The notice numbers are measured on loopback with a warm cache; on a slow
  deploy the 4 s is still wall-clock from the last tty touch, but the first
  paint of the HUD can add latency that this run does not show.

## 9. Implemented since: a restart no longer re-instruments the image

The watchdog story above is unchanged. What changed is the cost of the recovery
path: the installed-app store (§9/§9.1 of
`docs/wasm-app-interrupt-options.md`, implemented here as
`tools/wasm-alpine-pages/browser/installer.mjs` + `app-store.mjs`) keeps every
instrumented module in OPFS, keyed by `sha256(raw)` + instrumenter rev + emitted
code policy, and overlays the verified entries into the guest VFS before the
shell starts.

Consequences for containment, measured by `check-app-install.mjs`:

| before | now |
| --- | --- |
| a restart or reload re-instruments BusyBox (~610-1 030 ms to the first prompt) | prompt **420-533 ms**, of which the store's verification pass is **191-206 ms**, **0 rewrites** (1 pass-through scan for the `/bin/sh` → busybox alias) |
| an app installed with `apk add` disappeared on restart, so the watchdog's only recovery also destroyed the user's install | the app is verified and overlaid back at its apk path; it runs from the store with 0 rewrites |
| a module the rewriter refuses was retried on every launch | the refusal is sticky in the store (`status: unsupported`), so a launch costs one lookup, not one failed rewrite |
| a torn/corrupt cached module could have been executed | the entry is rejected (never executed), the raw bytes run under the watchdog, and the next boot heals with exactly one rewrite |

The kill path itself is untouched: `KILL_REQ` → the instrumented back-edge check →
`SIGKILL` → exit 137, and the page still never kills on its own.

Idle cost: nothing in the store runs on a timer, so a healthy prompt costs
**1.5 ms of script time over 6 s = 0.026 %** (`ScriptDuration`,
`check-app-install.mjs`) and **0.01 % of the renderer main thread's samples**
(1 sample in 18 617, the 200 ms terminal backstop, `check-app-spin.mjs`). The
renderer's *total* task time at an idle prompt is reported rather than asserted,
because on a loaded host it moves by a full point between two runs of the same
build (0.15-0.26 % vs 0.56-2.32 %) and contains no JS of ours — see
`docs/wasm-app-interrupt-options.md` §11.10.
