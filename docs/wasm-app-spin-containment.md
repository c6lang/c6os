# A spinning user app in the page: today's behaviour, and the containment options

Status: measured, not a shipped feature. No production page code was changed for
this document; every number below comes from
`node tools/wasm-browser/check-app-spin.mjs`, which builds a real spinning
wasm32 app (and an apk for it), serves both page trees, and drives a real
Chromium over CDP.

## 1. The question

Wasm has no hardware preemption. A guest `loop` that makes no import call
cannot be interrupted from JavaScript: the Worker is inside one WebAssembly
call and no page event, no `postMessage`, no timer and no `Worker.onerror` can
run on that thread. Everything the page can still do is on the **main thread**.

The two page variants in this repo both keep the guest in one Worker, so the
expected answer is "the Worker wedges, the page stays alive, only killing the
Worker recovers". That is what was measured. The interesting part is what each
page does with it, and what each containment design would cost.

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

Rerun (about 3 minutes, both variants, 25 stable checks):

```sh
node tools/wasm-browser/check-app-spin.mjs            # PASS: user-app spin containment (25 checks)
node tools/wasm-browser/check-app-spin.mjs --variant x64 --no-build
JSON_OUT=/tmp/spin.json node tools/wasm-browser/check-app-spin.mjs
```

It needs Chromium (`CHROMIUM=/usr/bin/chromium`) and
`build/wasm-linux/sysroot` for the wasm32 half (the script looks next to the
checkout/worktree); without the sysroot the alpine half **skips with a printed
reason** and the x64 half still runs. The x64 half needs `web/dist`
(`tools/wasm-browser/build-x64-alpine.mjs --root web/dist` stages it).

## 3. Today (web/alpine — wasm32 userland)

| What | Measured |
| --- | --- |
| Boot to a usable shell prompt | **460 ms** (localhost) |
| Normal guest command round trip (`echo SPINBASE`) | **108 ms** |
| `apk add` of `spin` + `spinio` from `/repo/wasm` | **206 ms** (`(1/2) Installing spin (1.0-r0)` …) |
| Spinning app starts (first write reaches the terminal) | **206 ms** after Enter |
| Terminal echoes typed bytes afterwards | **yes** — the page line editor keeps working (local echo of `echo NEVERREAD` is visible) |
| Guest consumes typed bytes (30 s window) | **no** — `GUEST_IN_BYTES 90 → 90`, `READ_CALLS 4 → 4`, no prompt, guest transcript byte-identical (frozen) |
| `^C` | **nothing in the guest.** The page prints `^C` locally and writes `0x03` to the input ring; the guest never reads it, so no SIGINT, no prompt |
| `^\` and `^Z` | **nothing — they never even reach the ring.** The line editor drops every other C0 control (`alpine-page.js:738`) |
| Page main thread alive | **yes** — a page-owned 20 ms interval ticked **+1473** times in 30 s; `__ALPINE.status()` still answers; HUD still renders |
| HUD honesty | `banner=RUNNING`, `stage=shell-starting`, `kv-bytes` frozen at 1026 — no notice, no error, no wedge field |
| Any watchdog on this variant | **none** (`terminate`/`watchdog`/`stall`/`restart` never appear in `alpine-page.js`; the only buttons are the relay ones) |
| Worker CPU / process count | **100.6 % of one core** in the renderer process (Chromium tree: 8 processes) |
| How long until the page notices | **never** (30 s measured, nothing changes at all) |
| Recovery | only **reload the tab** (there is no terminate/restart control, and no shell command can reach it) |
| Reload → usable prompt | prompt **326 ms**, first command round trip **433 ms**; the apk-installed app is gone (memfs reset: `ls /usr/bin/spin` → `No such file`) |
| Syscall-rich spinner (`spinio`) | **still unread**: +10 478 bytes of guest output in 6 s (page looks alive!), `GUEST_IN_BYTES +0`, `READ_CALLS +0`, no prompt |

Bottom line for this variant: the page is fine and looks fine, the Worker burns
one core forever, `^C`/`^\`/`^Z` do nothing, no timeout exists, and the user can
only reload the tab.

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

* `web/alpine/alpine-page.js:1286` — the page creates exactly one Worker
  (`new Worker(status.workerUrl, { type: 'module', name: 'wasm-alpine-tty' })`).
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
* `web/alpine/alpine-page.js:724-727` — line-mode `^C` calls `interruptLine()`
  (`:1037`), which writes `0x03` into the ring; only the **guest's read(2)**
  turns that byte into SIGINT (the Worker's tty line discipline). A guest that
  never reads therefore never sees it. `:738` drops `^\\`/`^Z` before the ring.
* No terminate path exists: `alpine-page.js` has no `worker.terminate()`, no
  watchdog and no restart control; the shell has no command that can reach the
  page. Reload is the only recovery.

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
work). This is the only option that makes `^C` actually work on the spin for
our own apps.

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

### (d) Timeout supervisor (watchdog → terminate the guest's Worker)

* Already shipped on `web/x64-alpine`: 4 s without a tty read while input is
  queued → notice + 重启客机 → `worker.terminate()` + fresh Worker, measured
  **1126 ms** to a usable prompt.
* Missing on `web/alpine`: no beat, no watchdog, no terminate, no button. The
  page's SAB already carries `GUEST_STATE`, `READ_CALLS`, `WAIT_CALLS`; it
  needs one `WORKER_BEAT` word bumped by the bundle's tty read/write path plus
  the page-side policy.
* What it can interrupt: the **whole guest Worker** (every process, every open
  pipe), so a pipeline dies together and the running command's state is lost.
  It cannot deliver SIGINT to just one app.
* Policy question: a legitimately long computation that reads no input (a
  `tar`/`gzip` of a big tree, a numeric loop) trips the same rule. The honest
  default is what `web/x64-alpine` does today: **notice + explicit user action,
  never an automatic kill**, and describe the threshold as "the tty is not
  being read", not as a CPU budget. An opt-in `run --timeout N` wrapper is the
  right place for an automatic kill.

Cost: **small** (port an existing, tested mechanism: a beat word in the bundle,
~80-120 lines page-side, one HUD notice/button; reuse the same SAB layout).
Risk: **low**, with one policy footgun (false positives); it is coarse.

## 7. Ranking and the first thing to ship

Ranked by protection gained / (work + risk):

1. **(d) timeout supervisor on `web/alpine`** — covers every wedge shape
   (third-party wasm included), reuses a mechanism already measured on the
   other page, small work, low risk. It is coarse (kills the whole guest), but
   today the alternative on that page is "reload the tab".
2. **(b) `--preempt` for the lifted guest** — the only option that makes `^C`
   really interrupt a spinning app while keeping the guest; medium work and a
   measured +66 % tight-loop cost; does not cover third-party wasm.
3. **(a) one Worker per app** — the correct long-term model (per-app SIGKILL,
   honest `Killed` status, isolation), but the largest change: kernel/VFS/fd/
   pipe/`wait4` relocation, ~1 s per process instance, one linear memory per
   idle process, 8-9 browser processes already for one page.
4. **(c) JSPI/asyncify** — cannot interrupt a call-free loop; no gain here.

**Ship (d) first.** Smallest first step, in one PR:

1. add `WORKER_BEAT` to the wasm32 tty SAB and bump it in the Worker bundle's
   tty read/write path (the same place `READ_CALLS`/`GUEST_STATE` are written);
2. port `web/x64-alpine/web/page.js`'s `checkLiveness` policy verbatim
   (`STALL_MS = 4000`, `queued > 0 && quiet >= STALL_MS`, notice text, no
   auto-kill) and add a `重启客机` button that does
   `worker.terminate(); startWorker();` — the page has no terminate path today;
3. flip this script's alpine assertions from "no notice" to "notice at ~4 s +
   recovery in ~0.5 s", which is the acceptance evidence.

That gets the wasm32 page from "silently wedged forever" to "honest notice +
one-click recovery" without touching the execution model. (a) and (b) remain
the follow-ups if per-app `Killed` semantics or a working `^C` are required.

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