# Stopping a spinning wasm32 app without a Worker per app

Status (2026-12-07 check): measured research; part of it shipped. The x64-alpine
guest has an
interrupt path at every host poll point — `web/x64-alpine/web/adapter.mjs`'s
`_checkInterrupt` (and `_waitSocketReadable` for socket waits), which is the
rule `docs/ping-ctrl-c-hang-design.md` records — and H1 itself shipped for
`web/alpine` in asset v15 (§11; `ASSET_VERSION` is `'17'` in
`web/alpine/alpine-page.js`). Every number below comes from the
experiments in `/tmp/nokill` (scratch, not in the repo): a loop-head
instrumenter, a toy wasm32 app, the repo's **real** wasm32 BusyBox
(`web/alpine/image/bin/busybox`) run under a patched `tools/wasm-linux/linux-host.mjs`,
and a Chromium harness that runs the same modules in a real `Worker`.

Companion documents:

* `docs/wasm-app-spin-containment.md` — what the two pages do **today** when a
  user app spins (v15 起 `web/alpine` 对没有 syscall 的循环也能在宿主侧杀掉，见该文
  §3.1；`web/x64-alpine` 是 4 s 通知 + 重启). That document's §6(c) conclusion —
  "JSPI/asyncify can only
  suspend at an import call, so they cannot interrupt `jmp $`" — is correct for
  **uninstrumented** code and is what this document re-tests with instrumentation.
* `docs/ping-ctrl-c-hang-design.md` — how a blocking host wait differs from a
  stalled guest, i.e. what the shipped `_checkInterrupt` path produces.
* `docs/x64lang-preemption.md` — the lifter's own preemption points, which is
  hypothesis H5 (the compile-time contract) for code we build.

## 0. Answer in one page

| # | Option | What the user gets | Cost | Verdict |
| --- | --- | --- | --- | --- |
| H1 | **rewrite the module at load time so every loop back edge calls an imported `__budget(n)`; the import `throw`s when the slice is spent** | **per-app SIGKILL inside the one existing Worker**; `wait4` `WIFSIGNALED(SIGKILL)`, shell status `137`, ash prints `Killed`; `^C` works because the check import can read a SAB word the page writes at any time; the shell/other apps keep running | **1.9 ns (Node) / 3.4-6.2 ns (Chromium) per back edge**; +13.7 % on a real `awk` loop; **~2-2.4 s of rewrite time per MB** with a text-round-trip rewriter (needs a binary rewriter for the 11 MB lifted guest); no change to instantiation time | **shipped in `web/alpine` v15, see §11 for the measured result** |
| H2 | same instrumentation, but the check import returns a `Promise` (`WebAssembly.Suspending`), entry wrapped in `WebAssembly.promising` | **suspend with state preserved** in the same Worker; the loader is back in control and can update the page, read the SAB, and either resume or **kill by rejecting** (`137`); no unhandled rejection | **1.3 µs per suspend+resume** (microtask resume); **~4.05 ms** if the yield goes through `setTimeout` (nested-timer clamp) | available in Chromium 139; **add on top of H1 where present**, feature-detect and fall back |
| H3 | V8/engine budget, `--wasm-*` flags, `Atomics` tricks | nothing | — | **ruled out**, see §4 |
| H4 | SAB "deadline" word the app never reads / `Atomics.wait` park inside the check | without instrumentation: **nothing** (measured); with instrumentation: a **resumable freeze** that frees the CPU (`~0 %`) — a whole-guest SIGSTOP in the one-Worker model, not per-app preemption | park+notify works; re-park needs the expected-value handshake | keep as the **escalation** for apps that catch our exception, not as the mechanism |
| H5 | compile-time contract (our lifter, or a `-mbudget-checks` toolchain patch) | same kill, no load-time rewrite | per-iteration call **+282 %** on a tight loop; **amortized check (1 call / 4096 iterations) costs nothing measurable**; covers only apps we build | keep for our own output; **not** the containment mechanism |
| H6 | iframe / `<object>` / second realm | same-site iframe: **wedges the whole page** (measured, no isolation). Cross-site iframe: process-isolated and discardable, but no sync IPC/`wait4`, whole-frame granularity | — | **not usable** as the guest's execution bin |

**Recommendation, updated after shipping it:** H1 is built (§11) — `^C` and a real
`Killed`/`137` now work for any instrumentable module, inside the one Worker, with
no per-app Worker. What is still open is the *trigger*: it instruments on the
loader and caches by path+size+mtime for the life of the Worker, so an `execve`
pays at most once but a Worker restart pays again (§9's install-time,
content-keyed cache is the fix, and §11.6 gives the numbers it must beat). H2 can
now sit behind a feature detect on top. The watchdog stays as the last resort for
modules H1 cannot instrument, and the page says so instead of pretending (§11.4).

---

## 1. Method

Host: Deepin 25, **Chromium 139.0.7258.66** (`--headless=new`), **Node v24.13.1**,
`wasm-opt`/binaryen **120** (native), `wasm-as` (wabt 120), `clang-19`
(`--target=wasm32 -nostdlib`, freestanding).

Scratch tree `/tmp/nokill`:

| file | what |
| --- | --- |
| `instr-text.mjs` | the instrumenter: `wasm-opt -S` → insert `(call $__budget)` after every `(loop` header (+ the import) → `wasm-opt --all-features` back to wasm |
| `spin.c` → `spin.wasm` / `spin-it.wasm` | toy wasm32 app: `spinlog` (call-free spinner that logs every 100k iterations), `work(n)` (counted loop), `work_chk` / `work_chk4k` (compile-time checks, H5) |
| `eh.wat` → `eh.wasm` | a module whose loop head is inside `try_table (catch_all)` — the exception-handling trap (H1 limitation) |
| `busybox32.wasm` → `busybox32-it.wasm` | the repo's real wasm32 BusyBox, instrumented (1418 loops) |
| `host-patched.mjs` + `image/` | copy of `tools/wasm-linux/linux-host.mjs` with a per-process `env.__budget` import and `BudgetExceeded → SIGKILL`; `image/bin/busybox` replaced by the instrumented module |
| `www/`, `serve.mjs` | Chromium harness: COOP/COEP static server, per-mode page + Worker, `/proc`-based CPU sampling of the whole Chromium tree |

Instrumentation is **one check per loop header**, i.e. exactly one per back edge
(the first iteration also passes through it, which only makes the accounting
slightly stricter). Loop counts were cross-checked against
`wasm-opt --print | grep -c '(loop'` on every module.

Repro (all in `/tmp/nokill`):

```sh
node instr-text.mjs busybox32.wasm busybox32-it.wasm
cp busybox32-it.wasm image/bin/busybox
BUDGET_MS=200 node host-patched.mjs --root /tmp/nokill/image /tmp/nokill/image/bin/busybox \
     sh -c '( while :; do :; done ) & p=$!; wait $p; echo status=$?; echo SHELL-ALIVE'
node serve.mjs 'harness.html?mode=throw&limitCalls=2000000'      # H1 in a Worker
node serve.mjs 'harness.html?mode=jspi&slices=20&cancelAfterMs=1500'
node serve.mjs 'harness.html?mode=park&parkAfterMs=200&notifyAfterMs=1500&cancelAfterMs=3000'
node serve.mjs 'harness.html?mode=eh'                            # EH trap
node serve.mjs 'iframe.html?kind=wasm'                           # H6
```

## 2. H1 — load-time instrumentation + throw

### 2.1 The mechanism, in the loader we already have

`tools/wasm-linux/linux-host.mjs` already has the right shape: `runProcess()`
(`tools/wasm-linux/linux-host.mjs:1418`) calls `proc.start()` inside
`try { } catch (err)`, and its `catch` (`:1439-1451`) already classifies `GuestExit`, `SignalTermination` and
`ExecRequest`. A throw from an *import* unwinds the whole wasm stack — there is
no JS-visible frame in between — and lands in exactly that `catch`, as the same
JS object. Nothing new is needed but the classification:

```js
else if (err instanceof BudgetExceeded) signal = 9;   // SIGKILL, this process only
```

With the patch in place, the real guest gives:

```
[budget] kill pid 2 calls 5497088 dt 200.1 ms
Killed
status=137
SHELL-ALIVE
NODE_EXIT=0
```

That is `busybox sh` forking a subshell that spins (`( while :; do :; done )`),
the **child** being killed after 200 ms of syscall-free compute, `wait4`
returning `WIFSIGNALED` with signal 9, ash printing its own `Killed`, `$?` = 137,
and the shell carrying on to the next command in the same thread. A root-level
spin (`busybox sh -c 'while :; do :; done'`) makes the CLI exit **137**.

Status semantics, concretely (the encodings are the host's, not the OS's):

* `runProcess`'s `catch` sets `proc.termSignal = 9` → `runProcess` returns
  `128 + 9 = 137` for the shell and `wait4` (`linux-host.mjs:1325`) puts
  `termSignal & 0x7f` in the low byte → `WIFSIGNALED(status)` true.
* Any `SIGKILL`-reporting tooling (`wait`, `$?`, `ps` state) then sees the same
  thing it would from a real kernel.
* No `Killed` can be produced today, because the loop never returns and
  `Worker.terminate()` kills the whole guest instead of one process.

### 2.2 The same thing in a real browser `Worker`

Harness: one Worker, three sequential apps, SAB control block, page main thread
ticking at 25 ms.

| measured | value |
| --- | --- |
| app 1 (instrumented spinner, 2 000 000 back edges of budget) | **killed**, `signal 9`, `exitCode 137`, 43-56 ms, `err.constructor.name === 'Error'` — the throw landed in the loader, **not** as a V8 unhandled rejection |
| app 2 (same Worker, afterwards, `work(3e6)`) | **ran to completion**, returned its value (750 000 back edges, 22 ms) |
| app 3 (spinner again) | **killed** again — three apps, one Worker, no `terminate()` |
| page main thread during all of it | 8 ticks / 201 ms, **max tick gap 37.7 ms** |
| `^C` from the page (SAB word written at t=300 ms) | app killed **272 ms** after the write, after 12 950 517 back-edge checks |
| control: **uninstrumented** spinner, same setup | page timeout at 3 s, 120 ticks, max gap 26.6 ms, **CPU 118 %**, worker never returns, **no notice**; and with the SAB cancel word set at 300 ms: **nothing happens**, still spinning at 2.5 s |

The `^C` result is the important one operationally: the check import can read a
`SharedArrayBuffer` word the page writes whenever it likes, so the *interrupt is
asynchronous from the page's point of view* even though the guest is inside one
`WebAssembly` call. That is what turns "reload the tab" into a real `^C`.

### 2.3 Per-back-edge cost

| measurement | plain | instrumented | delta |
| --- | --- | --- | --- |
| Node, `work(2e7)` tight loop, 5 000 000 back edges | 50.6 ms | 59.9 ms | **+18.3 %**, **1.9 ns/back edge** |
| Chromium, same loop, best of 5 | 51.1 / 53.4 ms | 67.9 / 84.5 ms | **+33 % … +58 %**, **3.4-6.2 ns/back edge** |
| real app: instrumented wasm32 BusyBox `awk 'BEGIN{for(i=0;i<5e6;i++)x+=i}'` | 18 034 ms | 20 508 ms | **+13.7 %** |
| wasm32 BusyBox `sh -c true` (startup, syscalls, no hot loop) | 91 ms | 92 ms | none |
| wasm32 BusyBox `sh -c '( echo x ); ( echo y )'` (fork+exec) | 267 ms | 276 ms | none |

Per-back-edge cost is the price of one wasm→JS import call with no arguments; it
is the dominant term on a 4-instruction loop and irrelevant on real code (a
`grep`/`tar`/`awk` workload spends its time elsewhere). H5 shows how to get it
to ~0 with a wasm-side counter, at the price of owning the compiler.

### 2.4 Instrumentation cost per MB

Measured with the text round trip (`wasm-opt -S` → edit → `wasm-opt`), which is
what was available offline without writing a binary rewriter:

| module | bytes in | bytes out | loops | wasm→text | edit | text→wasm | **total** | intermediate text |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| toy `spin.wasm` | 929 | 831 | 6 | 18 ms | 1 ms | 16 ms | **35 ms** | 6.6 kB |
| `c6os.wasm` | 540 161 | 504 887 | 49 | 158 ms | 179 ms | 931 ms | **1.27 s** | 12.2 MB |
| wasm32 BusyBox | 1 607 573 | 1 409 537 | 1 418 | 379 ms | 478 ms | 2 436 ms | **3.29 s** | 24.3 MB |
| lifted BusyBox (`web/x64-alpine/build/busybox-sh-uya.wasm`) | 11 060 056 | 11 062 422 | 1 234 | 2 899 ms | 4 981 ms | 18 821 ms | **26.7 s** | **425.8 MB** |

(The lifted-BusyBox row was measured on the asyncify-era artifact, 11,060,056 B;
the shipped flat guest is 11,345,262 B, so its numbers are ~2.6 % higher — the
conclusion is unchanged.)

So ~2 µs/byte for the text pipeline: fine for a 1.6 MB userland (`web/alpine`,
3.3 s once per page load, or cache the instrumented bytes), **not fine** for the
11 MB lifted x64 guest (26.7 s and 425 MB of intermediate text on the page's
thread). The production version should insert bytes in the binary instead:
`call $__budget` is `0x10 <leb128>` = 2-3 bytes placed immediately after a
`loop` opcode and its block type. That needs a full instruction decode of the
code section (to tell a real `loop` opcode from an immediate), but it is a pure
copy with 2-3 bytes spliced in per loop: no re-encoding, no intermediate text,
and it preserves the module byte-for-byte elsewhere (including custom sections,
which the text round trip drops). Expected cost is dominated by the decode —
low single-digit seconds even for 11 MB, **unmeasured here**.

Note that the re-encode shrinks the two real modules (busybox32 −12 %): a
content-addressed cache (`web/alpine/image.json` records `bytes` and `sha256`)
must be regenerated after instrumentation.

### 2.5 The compatibility trap that matters: modules with wasm exception handling

`www/eh.wat` is the realistic shape of `clang -fwasm-exceptions` output: the loop
head is inside `try_table (catch_all $h)`, the app catches, counts, and continues
*inside the protected region*.

| measured | value |
| --- | --- |
| budget limit | 500 checks (every subsequent check throws again) |
| exceptions the app **caught** | **287 in 24 ms wall** |
| times the loader regained control | **0** |
| app state after 287 kills "issued" | still running, still spinning, still inside the Worker |

So: **a module that uses wasm EH can swallow the budget exception and cannot be
killed this way.** It never becomes a V8 unhandled rejection — it is an ordinary
JS exception crossing a wasm frame, and `catch_all` catches it. The app is
*contained* in the sense that it makes almost no forward progress (every back
edge throws), but it burns a core and the loader never gets control.

Escalation that does work (measured, §5): **park instead of throw** — the check
import enters `Atomics.wait`, which raises no exception, so there is nothing to
catch; CPU drops to 0-10 %, the page stays alive and can offer `重启客机`.
The app cannot be *killed* this way (a notify resumes it), so for an EH module
the honest options are park (freeze) and `Worker.terminate()`.

Other traps, found while doing this:

1. **Name collision / signature**: if a module already imports `env.__budget`
   with a different signature, the inserted no-arg call makes the module fail
   validation. Detect it and pick a unique symbol (the text form lets you name
   the import anything; the binary form needs a fresh function index and a
   second import entry, which is legal even for a duplicate `env`/`__budget`
   pair).
2. **Feature flags**: the wasm32 BusyBox needs bulk-memory; `wasm-opt` refuses
   to re-parse without `--all-features` (and `wasm-as` needs
   `--enable-exception-handling` for `try_table`). A flag mismatch looks like a
   corrupt module, so the rewriter must always use `--all-features`.
3. **Instrument before instantiation**: the check runs at first load; a warm
   compiled-module cache has to be keyed by the instrumented bytes. Instrument
   once and cache, do not instrument per process (`execve` in `linux-host.mjs`
   re-instantiates the same module — the instrumented bytes, not the original,
   must be what the VFS holds; that is why the demo copies the instrumented
   module into `image/bin/busybox`).
4. **Per-process budget**: `fork` copies the process, `execve` replaces it; the
   budget must live per process and be reset when a process is created and when
   it re-enters wasm (the patched `runProcess` resets on entry, and on both sides
   of every syscall/fork import so that time spent inside *other* processes —
   `wait4` and pipe pumps run nested in the parent's import — is not charged to
   the parent).
5. **No loops, no check**: loop-head instrumentation cannot see deep recursion or
   one very long straight-line block. Both terminate (stack exhaustion traps,
   straight-line code is finite), but a recursive function with no loop can run
   for a long time without a check. Adding a second insertion point at function
   entry closes most of it.
6. **Modules with their own memory / imported globals / start function**: not
   touched. The instrumented wasm32 BusyBox keeps its `__heap_base`,
   `__stack_pointer`, `__indirect_function_table`, asyncify exports and start
   path and runs `sh`, `awk`, `fork`/`exec`/`wait4` unchanged.
7. **Timing**: a legitimately long syscall-free computation is indistinguishable
   from a spin, so the budget should default to "notice + explicit user action",
   not to an automatic kill (the same policy question
   `docs/wasm-app-spin-containment.md` §6(d) already raises).

## 3. H2 — the same instrumentation, suspended instead of killed (JSPI)

> **Optional, never required (2026-12-05).** H1 alone already delivers what the
> user asked for: `^C` kills a spinning app as **one process** (`Killed`, `137`,
> 219 ms measured on the shipped page) while the shell survives. JSPI only adds
> "freeze instead of kill, and resume later with state preserved" — a nicety for a
> future `^Z`-style freeze, not a dependency. It is **feature-detected**:
> `WebAssembly.Suspending` present → offer the pause affordance; absent → that
> affordance is not shown and the notice → kill/restart path is used unchanged.
> Nothing else in the design changes without it. As of today it is Chromium-only
> (Chrome 137+); Firefox ships it behind a flag and Safari has not shipped it, and
> Node 24 does not have it at all, so treat it strictly as progressive
> enhancement. It also cannot act as a scheduler — §3.4's deadlock measurement
> (entering wasm while suspended) rules that out — so it is not a substitute for
> the guest-side preemption points we already have.

### 3.1 Availability in Chromium 139

Probed in the repo's browser (`jspi-probe.html`):

| API | result |
| --- | --- |
| `WebAssembly.Suspending` | **function** (constructor) |
| `WebAssembly.promising` | **function** |
| `WebAssembly.Function` | **`undefined`** (the old way to build a suspending export is gone — use `new WebAssembly.Suspending(fn)` and `WebAssembly.promising(fn)`) |
| `WebAssembly.JSTag` | present (object) |
| `new WebAssembly.Exception(WebAssembly.JSTag, …)` | throws (do not try to build one by hand) |

JSPI is **available, unflagged**, in Chromium 139 — the document that said JSPI
cannot help was right about *uninstrumented* code and wrong about the
instrumented case.

### 3.2 Cost

`work(2000)` (500 back-edge checks), instrumented, three host variants, best of 5
in the same Worker:

| variant | best | median | per suspend+resume |
| --- | --- | --- | --- |
| no JSPI (plain import, no suspension) | 0.08 ms | 0.32 ms | — |
| suspending import, resume from `queueMicrotask` | **0.74 ms** | 0.77 ms | **1.3 µs** |
| suspending import, resume from `setTimeout(…, 0)` | **2 026.8 ms** | 2 050.5 ms | **4.05 ms** |

The 4 ms is not JSPI: it is Chromium's nested-timer clamp. A real scheduler in a
page will pay either the clamp (timer/message-driven) or must use a SAB
request/reply scheme (`hostdir-fs.mjs` pattern) to get sub-ms slices. **The bare
switch is 1.3 µs.**

### 3.3 Behaviour

* **State is preserved.** A spinner suspended 20 times continued from the same
  stack: 8 058 300 budget checks total, and the app's own progress word read from
  the SAB rose monotonically across all 20 suspensions — `0, 4, 10, 15, 21, 26,
  31, 36, 42, 48, 54, 59, 65, 71, …` (same shape with timer-based resumes,
  7 633 350 checks). No restart, no replay — unlike asyncify, which re-executes
  guest instructions on rewind.
* **Kill by rejection.** The page sets the SAB cancel word; the check import
  returns `Promise.reject(new Error('cancelled'))`; the rejection is thrown at
  the import call site inside wasm, unwinds, and `await entry()` rejects in the
  loader → `signal 9 / exitCode 137`. Measured: killed at 1 156 ms after 4 slices
  and 6 590 137 checks, Worker alive afterwards.
* **It is not a scheduler.** While one app is suspended, entering *any* wasm from
  that isolate hangs the Worker. Trace from the minimal probe
  (`www/jmin-worker.js`): `suspended(calls=500000)` → `timer-fired` → the
  following `instB.exports.work(2e6)` **never returns** (no `B-ran` message, CPU
  idle, page still ticking at 25 ms). So JSPI buys "yield to JS, then resume or
  kill", **not** "run another guest process in the gap". Per-app Workers remain
  the only way to actually overlap two guests.
* **EH modules still swallow it**: a rejection is delivered as a throw at the
  check call site, exactly like H1's exception, so `catch_all` can catch it.
  (This is argued from the measured H1 result; the JSPI-rejection-through-EH case
  itself was not re-measured. Smallest experiment: `www/eh.wat` with
  `runAppJspi` instead of `runApp`.)

### 3.4 Fallback without JSPI

The instrumentation is identical; only the host's check function changes
(`throw` vs `return new Promise`). Feature-detect with
`typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function'`
and fall back to H1. No module rebuild, no second code path in the guest. The
fallback path is the one measured in §2.2.

## 4. H3 — engine-level budget: ruled out

Enumerated in Chromium 139 (`h3.html`):

```
Object.keys(WebAssembly) = compile, compileStreaming, instantiate, instantiateStreaming, promising, validate
(non-enumerable: Suspending, JSTag, Module, Instance, Memory, Table, Global, Tag, Exception, …)
WebAssembly.Module.prototype    = [constructor]
WebAssembly.Instance.prototype  = [constructor, exports]
```

1. **No execution-control API at all.** There is no `fuel`, no interrupt handle, no
   per-call time limit, no cancel token — search over `WebAssembly` and its
   prototypes finds nothing resembling them. Compilation is bounded by
   `WebAssembly.validate`/`compile`; execution is not bounded by anything.
2. **Chromium/V8 flags are process-startup only.** `--js-flags=--wasm-…`
   (`--liftoff`, `--no-liftoff`, `--wasm-tier-up`, `--wasm-dynamic-tiering`, …)
   are read by the browser process before any renderer is created; a page cannot
   set them for its own renderer (it would have to relaunch the process, which a
   page cannot do). There is no wall-clock wasm budget flag in the first place.
3. **`Atomics` cannot interrupt execution.** `Atomics.wait` blocks the calling
   thread, and the page's main thread cannot even call it
   (`TypeError: Atomics.wait cannot be called in this context`, measured).
   `Atomics.notify` wakes a *waiter* — i.e. you need a park point, which is
   instrumentation (§5). A `SharedArrayBuffer` word is only observed by code that
   reads it: with the uninstrumented spinner the page wrote the cancel word at
   300 ms and the app was still spinning at 2 500 ms (§2.2).
4. The only engine-level kill is `Worker.terminate()` (whole Worker) or
   discarding a frame/process (§8).

## 5. H4 — SAB deadline word, and `Atomics.wait` as a park

**Without instrumentation it cannot work** — measured: cancel word at 300 ms,
uninstrumented spinner still running at 2 500 ms, page fine, CPU 118 %.

**With the check import, parking does work, and the hypothesis's parenthetical is
wrong: a parked thread *can* be resumed.** The check import does
`Atomics.wait(i32, W_NOTIFY, expected, timeout)`; the page does
`Atomics.notify(...)` from the main thread (it is not blocked, the worker is):

| measured (`mode=park`, park at 200 ms, notify at 1 500 ms, `^C` at 3 000 ms) | value |
| --- | --- |
| CPU per 200 ms sample | 269 %, 85 %, then **0, 0, 0, 0, 0, 0, 0** while parked, then 90, 100, 130, 119, 104, 100, 105 after the notify |
| app progress while parked | frozen (shared log word stops moving) |
| resume | **works**, state preserved (log/calls continue from where they stopped) |
| `^C` after the resume | killed, `signal 9`, `exitCode 137`, 63 312 692 checks |
| re-park | needs the expected-value handshake: after the first notify the word no longer matches, so `Atomics.wait` returns `not-equal` immediately and the app runs free (measured in the EH-park run: after the notify the CPU went back to ~100 %) |

What it can and cannot do:

* **Can**: free the CPU (~0 %) while a human decides, then resume *or* (if the
  release path throws) kill; cannot be caught by a `catch_all` app, which makes
  it the only in-thread containment for EH modules (§2.5).
* **Cannot**: preempt one app in favour of another. In the single-Worker model a
  park freezes the *whole guest* (all processes share the thread), so it is a
  guest-wide SIGSTOP, not per-app scheduling. It also gives no status to report
  unless it is followed by a kill.

## 6. H5 — the compile-time contract

Same counted loop, same module, three ways of getting the check in (Node, best of
5, `work(2e7)` = 5 000 000 back edges):

| build | time | delta |
| --- | --- | --- |
| `work(n)`, no check | 50.6 ms | — |
| `work(n)` + **load-time** loop-head instrumentation (§2.3) | 59.9 ms | **+18.3 %** (1.9 ns/edge) |
| `work_chk(n)`: C source calls `__budget()` **every iteration** | 193.5 ms | **+282 %** — and it also stops LLVM's unrolling (20 M calls instead of 5 M) |
| `work_chk4k(n)`: `if ((i & 0xfff) == 0) __budget();` | 44.2 ms | **within noise (−12.7 %, i.e. codegen luck)** |

So a compile-time contract is *not* cheaper by construction: a naive per-iteration
call is much worse than the load-time pass, because the inserted call defeats
unrolling. It is cheaper only when the check is amortized by a wasm-side counter,
and then it is essentially free. That is the shape to give our own toolchains:

* the **lifter** already has this (`tools/x64lang/patches/preempt-sched.patch`:
  back-edge leaders, `rep` loop heads, a mid-block point every 256 instructions;
  slice p50 221 µs / p99 782 µs, switch 0.9-1.9 µs, +66 % on a 6-instruction
  loop, **3.65 ns per checkpoint**), and it is not shipped (the pinned
  `busybox-sh-uya.wasm` exports no `x64_sched_*`);
* for wasm32 user apps a `-mbudget-checks`-style patch would do the same, but it
  only covers apps we build — third-party modules still need H1's load-time pass.

Verdict: **load-time instrumentation is the mechanism; compile-time checks are a
per-toolchain optimization.** Use one check import for both so the host has a
single implementation.

## 7. H6 — iframe / `<object>` / second realm

Same page, iframe running a `WebAssembly` spin (`iframe.html?kind=wasm`):

| arrangement | parent's 50 ms interval | Chromium-tree CPU | verdict |
| --- | --- | --- | --- |
| same-origin iframe (`/spin-frame.html`) | **0 ticks** — the parent never fires again, its own timeout handler never runs (harness reports `kind: timeout`, no result POST) | 100-125 % | **no isolation at all**: the iframe shares the renderer main thread, so a spinning frame wedges the whole page — strictly worse than a Worker |
| different port, same site (`127.0.0.1:8081`) | **0 ticks** | 100 % | still wedged — site isolation is per *site*, not per origin/port |
| different site (`localhost:8081`) | **100 ticks / 5 s** (parent stays alive) | 100 % | process-isolated: the frame's renderer spins, the parent is fine |
| different site, **`iframe.remove()` at 2 000 ms** | 100 ticks / 5 s | **drops to 5-10 %** after removal | the frame's renderer is discarded, so this *is* a kill — but see below |

Why it is still not usable as the guest's execution bin: a cross-site frame
cannot share a `SharedArrayBuffer` with the parent (that needs same-origin +
COOP/COEP, which is exactly what makes it not cross-site), so the synchronous
syscall/tty bridge the host relies on is impossible — only `postMessage`
(async, per-task) remains; there is no `wait4` status, the guest's process table
and VFS would have to live in the frame, and the "kill" is whole-frame with no
bookkeeping. It is a worse Worker, not a better one.

## 8. Ranking

> **Decision (2026-12-05): no per-app Worker.** We are not building the
> "one Worker per app" model. The measured price is a per-syscall cross-thread
> round trip (~23 µs for a `postMessage` ping-pong on this host, vs 123 ns for
> the in-worker task switch and 2.5 ns per preemption point — a ~190× tax), plus
> one 11 MB linear memory per process (wasm memory cannot be shared or
> transferred between Workers), plus losing our own quantum/priority/SIGALRM
> scheduling to the browser, plus rewriting fd/pipe/`wait4`/signal/tty state as
> cross-thread protocols. That buys memory isolation, which the soft MMU's
> permission bits already approximate, and which is not what users hit: what
> users hit is a spinning app they cannot stop. H1 + H2 + H4 closes that in the
> architecture we already have. The containment policy therefore lives in the
> check import; the session-level watchdog (`web/alpine` HUD + the x64
> supervisor Worker) stays as the last resort for modules H1 cannot instrument.

1. **H1 — load-time loop-head instrumentation + throwing check import.** Per-app
   `SIGKILL` with a real `137`, inside the Worker we already have; `^C` works;
   covers third-party modules; +13.7 % on a real workload. **Build it.**
2. **H2 — JSPI on top of H1** (optional, feature-detected, **not on the critical
   path**). Adds pause/resume with state preserved and a clean kill by rejection
   at 1.3 µs. Absent in the browser → no pause affordance, everything else
   unchanged; Chromium-only today. Do not use it as a scheduler (measured
   deadlock when entering wasm while suspended).
3. **H4 — park** as the escalation for apps that catch our exception (EH
   modules), and as "freeze, the human decides". Small addition to the same check
   import.
4. **H5 — compile-time checks** for our own toolchains (the lifter already has
   them). Keep it, but as an optimization on top of H1's import, not as the
   containment mechanism.
5. **H3 — engine flags/APIs**: nothing exists.
6. **H6 — iframe/realm**: no usable isolation, no usable kill.

### Best non-Worker option, and whether to build it instead of per-app Workers

**H1 + H2 + H4 behind one check import.** It gives, today, in the architecture
that exists:

* `^C` and any timeout policy kill **one app**, not the session;
* `wait4` reports `WIFSIGNALED(SIGKILL)` / `137` — the shell can print `Killed`
  and go on;
* the page's notice/restart machinery becomes a last resort instead of the only
  recovery;
* it works for the wasm32 userland (`web/alpine`, 3.3 s to instrument 1.6 MB) and
  for the lifted guest (`web/x64-alpine`) once the rewriter inserts bytes
  directly instead of going through text.

It does **not** give: isolation from a hostile module (it can `catch_all`, it can
call our imports directly, it can rewrite its own memory), a way to kill an EH
module, memory/CPU accounting per process, or protection for a module whose
instrumentation fails. A per-app Worker would give the hard boundary back, but it
is **not** being built (§8 decision): we accept these limits, and the
module-level gaps are covered by the session watchdog (honest notice + explicit
restart) rather than by isolation. The two are complementary in principle —
H1's check import is the SIGKILL/SIGINT *policy* channel, a per-app Worker would
be the *hard boundary* — but only the policy channel pays for itself here.

### Concrete first PR (small, testable)

1. `tools/wasm-browser/instrument-budget.mjs` — binary rewriter: decode the code
   section, append `0x10 <leb>` after every `loop` block type, add an
   `env.__budget` import; validate with `WebAssembly.validate` and check the loop
   count against `wasm-opt --print | grep -c '(loop'`. Fall back to the text
   pipeline for modules it cannot decode.
2. `tools/wasm-linux/linux-host.mjs`: add `env: { __budget }` to the import
   object (`:4700`), `BudgetExceeded → signal = 9` in `runProcess`'s `catch`
   (`:1439-1441`), a per-process budget created in `createProcess`, reset on process
   entry and on both sides of `syscall`/`fork`; default "200 ms of syscall-free
   compute, notice first, kill on request", with `run --timeout N` for an
   automatic kill.
3. `tools/wasm-alpine-pages/browser/entry-worker.mjs` (and the built bundle):
   instrument the module at first load, keep the instrumented bytes in the memfs
   so `execve` re-instantiates instrumented bytes, not the original.
4. Page: add a `BUDGET_CANCEL` word next to `GUEST_STATE`/`READ_CALLS` in the
   existing SAB and set it from `^C` (`alpine-page.js:1037 interruptLine`), so
   `^C` reaches a spinner; keep the watchdog/restart from
   `web/x64-alpine/web/page.js:721` for everything the budget cannot reach.
5. Tests: extend `tools/wasm-browser/check-app-spin.mjs` with the instrumented
   cases (kill within one slice, status `137`, page unchanged, second command
   runs afterwards) and keep `eh.wasm` as the documented
   known-limitation/escalation case.

## 9. Install once, not rewrite per launch

The first PR above instruments "at first load". That is the wrong *trigger* even
when the mechanism is right: a 1.6 MB app costs ~3.3 s and the lifted guest
~25 s per cold launch, and every reload of the page pays it again because the
guest memfs is memory. Treat instrumentation as an **installation step** with a
cache keyed on content, so a given module is rewritten at most once per
instrumenter revision:

* **Key**: `sha256(raw module)` + `instrumenter_rev` + the policy parameters that
  change the emitted code (`--budget-block K`, block granularity). Anything else
  (slice length, timeout, kill policy) is runtime state and must **not**
  invalidate the cache.
* **Cache**: an OPFS directory (`/c6os/budget/`) holding `<key>.wasm` plus an
  `index.json` with `{rawSha, rawBytes, instrSha, instrBytes, loops, rev, ms,
  status}`. OPFS survives reload, `apk add` and reboot of the guest, which the
  memfs does not; a side copy under `/usr/lib/c6os/budget/` (or the image) keeps
  it visible and testable from inside the guest.
* **Install points**: (a) `apk add` / package unpack — instrument each `*.wasm`
  the package installs, before the first `execve`; (b) a host-directory drop —
  instrument on first execution and cache; (c) image build — pre-instrument the
  apps we ship, so the browser never rewrites anything at boot, and pin raw +
  instrumented sha in `docs/PROVENANCE.md`.
* **Runner**: `linux-host.mjs` loads the cached instrumented bytes on the key
  match; on a miss it instruments once (with the boot-loader progress UI, not a
  frozen page), writes the cache, then instantiates. On a rewriter rejection it
  records `status: "unsupported"` in the index and runs the raw module with the
  watchdog as the only recovery — it must **not** retry the rewrite on every
  launch.
* **Idempotency**: the rewriter stamps a `c6os.budget` custom section with the
  rev; an already-instrumented module is passed through untouched (that is also
  what makes the image path and the runtime path safe to mix).
* **Invalidation**: bumping `instrumenter_rev` wipes the cache once; the index
  records the rev per entry so a mixed cache is never silently used.
* **Tests that make it real**: boot twice and assert **zero** rewrites on the
  second boot and on the second run of the same app; assert the cache hit is
  what `execve` instantiated (same `instrSha`); assert a rev bump invalidates
  exactly once; assert `unsupported` is sticky; and report the cache's bytes on
  disk against the OPFS quota.

### 9.1 "Still installed after a restart" is a persistence question, not an instrumentation one

`web/alpine` today has **no persistent filesystem**: the root is memfs, `apk add`
writes into it, and a page reload erases everything the user installed (measured:
after a reload the prompt comes back in 326 ms and the `apk`-installed app is
gone). OPFS is used in this repo only for the `web/x64-alpine` host-directory
mount test. So an instrumented cache in OPFS would survive while the **app it
belongs to does not** — an install step that only caches instrumentation is not
an installer.

For "`apk add foo`, restart, `foo` still runs" the same OPFS layer must own the
app as well:

* **Layout**: `/c6os/installed/<rawSha>/raw.wasm`, `instr.wasm`, and an entry in
  `index.json` holding both shas, sizes, `loops`, `rev`, `ms`, `status`, the apk
  metadata (name, version, provides) and the install time. Storing the raw bytes
  is what makes the cache self-sufficient after the memfs is gone.
* **Boot**: read `index.json`, verify each `rawSha` (a torn write must be
  rejected, not executed), verify each `instrSha` against `instr.wasm`, and
  overlay the verified entries onto the read-only image at their apk paths before
  the shell starts — so `apk add` + reload behaves like a real install.
* **Invalidation**: image bump or apk re-install changes `rawSha` → miss →
  rewrite once; `instrumenter_rev` bump → rewrite every entry once. An entry
  whose raw module disappeared from the image is kept (it was installed
  explicitly) and marked as orphaned in the HUD.
* **Space**: two copies per app (raw + instrumented); report the total against
  `navigator.storage.estimate()` and degrade by dropping `instr.wasm` (LRU) while
  keeping `raw.wasm`, which costs one rewrite on the next launch instead of an
  uninstall.
* **Honesty in the UI**: the HUD must say that installed apps live in the browser
  profile and a "clear site data" removes them — otherwise the installer creates
  a stronger promise than the platform can keep.
* **Acceptance**: `apk add` → run → reload → the app is still there, runs, and
  the second launch performs **zero** rewrites; clear OPFS → install again →
  exactly one rewrite; quota pressure → the documented degradation, and the app
  still runs.

## 10. What this does not prove

* No real infinite-loop **ELF** ran on `web/x64-alpine` — that page cannot run one
  (every `execve` starts the same lifted module, no ELF loader,
  `adapter.mjs:3570-3575`). The lifted module *was* instrumented (1 234 loops,
  26.7 s, 425.8 MB of text) but not executed instrumented: that page needs the
  binary rewriter first.
* In-browser instrumentation cost was **not** measured with binaryen.js; the
  numbers in §2.4 are native `wasm-opt`. A JS rewriter in a Worker should be
  faster than the text pipeline but is unbuilt.
* The JSPI-rejection-into-EH-module case is argued, not measured (§3.3).
* Slice/yield cost of a *real* scheduler is not settled: 1.3 µs is the bare
  switch, 4.05 ms is the timer clamp; a SAB park/notify handshake (the
  `hostdir-fs.mjs` pattern) was not measured for this use.
* Memory per Worker, per instrumented module and per suspended wasm stack was not
  measured (only byte sizes of modules and intermediate text are given).
* `worker.terminate()` while the app is parked in `Atomics.wait` was not measured
  (it is expected to work, but "expected" is not "measured").

## 11. Implemented (`web/alpine` v15): H1 with numbers

The "Concrete first PR" in §8 is shipped. One mechanism changed on purpose — the
rewrite runs on the **loader**, not on the image bytes (§11.2) — because apps
arrive through `apk add`, i.e. as files the image never contained.

### 11.1 The rewriter — `tools/wasm-browser/instrument-budget.mjs`

Binary, in JS, browser-safe (every `node:` use sits behind the CLI guard):

* Decodes the code section instruction by instruction — LEB immediates, block
  types, `br_table`, `call_indirect`, `ref.func`, bulk memory, atomics, tail
  calls — and **copies every instruction byte verbatim**. The only immediate it
  re-encodes is the function index of `call` / `ref.func`, shifted by the new
  import. Anything it does not model (`0xfd` SIMD, `0xfb` GC, `0x06`/`0x1a`
  try) is **rejected with its byte offset**, never guessed.
* Preserves **LEB widths** (`u32Padded`). Compilers emit overlong LEBs as
  fixed-width slots; re-encoding them minimally silently corrupts a module that
  still validates — measured here: the code section shrank 288 B and
  `wasm-opt --print` showed `type $4` / `type $5` swapped and
  `call_indirect (type $5)` become `(type $4)`.
* Remaps the `name` section (function names, and local names keyed by function
  index); drops it instead of corrupting it if it cannot be parsed.
* `WebAssembly.validate`s the result, cross-checks the loop count against
  `wasm-opt --all-features --print | grep -ac '(loop'`, and reports
  `bytesOut === bytesIn + insertedBytes`.
* Idempotent: a module that already imports `env.__budget` is passed through
  unchanged (`alreadyInstrumented`).

One check per **loop header**, i.e. one per back edge (strictly: the first entry
also passes it, which only makes the accounting slightly stricter). No
control-flow matching, so indirect branches are covered by construction.

| module | bytes in → out | loops | shifted refs | rewrite |
| --- | --- | --- | --- | --- |
| `build/wasm-tty/wasm/c6os.wasm` (this kernel) | 180 858 → 180 961 | 22 | 157 | 29.8 ms |
| `spin.wasm` (toy app) | 6 247 → 6 358 | 23 | 18 | 6.9 ms |
| `image/bin/busybox` (1.6 MB) | 1 607 573 → 1 613 263 | 1 418 | 6 406 | 179.8 ms |
| lifted 11 MB guest (`busybox-sh-uya.wasm`) | 11 343 539 → 11 347 442 | 971 | 55 573 | 975 ms |

Every case validates, `wasm-opt` agrees on the loop count, and a second run is a
byte-identical pass-through.

### 11.2 Where it is applied — the loader, not the image

`linux-host.mjs` gained `options.instrument` and instruments **every module it
instantiates**: the initial `/bin/sh` and anything a guest `execve()`s. That
covers `apk add`ed apps, which are written into the guest VFS after boot and
which an image-only rewrite could never reach (the plan in §8.3 predates that
observation; it would have left `apk add foo; foo` unkillable).

* Cache key: host path + size + mtime, for the life of the Worker. A fork/exec
  storm pays once; an `apk upgrade` invalidates by itself.
* Compiled `WebAssembly.Module` is cached with the bytes, so even the
  compilation is shared between execs.
* A refused module keeps its **original bytes** and the guest still runs — a
  fallback costs the kill path, never the program.
* `entry-worker.mjs` additionally rewrites the image files at boot (610-655 ms
  for 3 modules in Chromium) and posts `{stage:'budget'}` before the shell
  starts, so the page knows what this session can do before the first prompt.
  The loader then sees `alreadyInstrumented` for those paths — no double work.
* The host fills `budgetSink.exec = {path, modules, failures, loops, elapsedMs}`
  and the Worker reports it in the `exit` message; the CLI prints
  `[linux-host] budget: instrumented, 1 module(s), 1418 loops, 172 ms` (and
  `--instrument` is opt-in there, since a plain Node run must not silently pay
  the 13 %).

### 11.3 Host wiring

* `BUDGET_QUANTUM = 1 << 14` back edges per poll: one `Atomics.load` + a few
  integer compares per 16 384 back edges.
* Per-process state `{edges, spentEdges, polls, killed, reason}`; reset at
  process entry and in `syscallImpl`'s `finally`, so a syscall boundary never
  counts as compute.
* On exhaustion the import **throws** `BudgetExceeded`; `runProcess` classifies
  it as `signal = 9` and `wait4` computes `termSignal & 0x7f`, which the return
  convention turns into `128 + 9 = 137`. The shell prints `Killed` and
  `$?` is 137 — exactly as on Linux for a SIGKILLed child.
* A poll also delivers a queued `VINTR` as a real SIGINT
  (`takePendingInterruptSync` + `sysSignalSend(2)`), so `^C` reaches a
  call-free loop without any page-side restart.
* `run --timeout N` / `options.timeoutMs` arms `host.deadlineMs`, which the same
  poll checks: an explicit timeout is the one automatic kill. Nothing else kills.

### 11.4 Page policy — notice first, kill on an explicit action

* `CTRL_INTS` 18 → 20: `KILL_REQ` (18) and `BUDGET_EDGES` (19). `sabBytes`
  270 416.
* The page never kills on its own. When the beat freezes it shows
  `客机 N 秒未读输入（M B 排队）（已跑 K 条回边）` — the back-edge count is the
  live evidence that the in-process check is alive — plus **杀掉卡住的进程**
  (`KILL_REQ`) next to **重启客机** (terminate + fresh Worker).
* `^C` while that notice is up becomes `KILL_REQ` instead of a byte the app
  cannot read. `^C` at any other time still writes `0x03`, which the budget
  poll turns into a real SIGINT (status 130).
* If `KILL_REQ` is not consumed within 4 s the page says so
  (`客机没有响应杀掉请求`) and points at the restart — the honest answer for a
  module the rewriter refused.
* `status()` gained `budgetPath / budgetLoops / budgetModules / budgetFailures /
  budgetInstallMs / budgetSpent / killRequests / killPending`, and `wedge`
  carries `instrumented` and `budgetMoving`.

### 11.5 Acceptance gate — `check-app-spin.mjs --variant alpine --hold-ms 8000`

`PASS: user-app spin containment (49 checks)` for the alpine half at that point (the whole file is now 69 checks across both variants, 55 for `--variant alpine`). The H1 additions:

| assertion | measured |
| --- | --- |
| image really instrumented before the shell starts | `path=instrumented`, 3 205 loops, 610-655 ms |
| the check really runs inside the call-free spin | back edges 7 094 272 → 441 008 128 in 8 s |
| `^C` on the wedged app | `Killed`, `$?` = **137**, 208 ms |
| the shell survives and runs the next command | yes |
| it was a process kill, not a restart | `/usr/bin/spin` still in memfs |
| `sh -c 'while :; do :; done'` + 杀掉卡住的进程 | prompt in **4 ms**, `$?` = **137** |
| a legitimate 300 k-iteration `awk` | correct sum, status 0, 1 727 ms, not killed |
| SIMD / wasm-EH modules | refused with reason + byte offset |
| a refused module | still runs on its original bytes (fallback), reported as such |
| restart with a wedge on screen | prompt 1 030 ms, notice clears, memfs reset |

The restart number is the one regression: v14 restarted in 213 ms, v15 pays the
image rewrite again (~610 ms) because the cache is per-Worker. A restart is an
explicit, rare action, and §9's install-time cache is what would make it cheap.

### 11.6 Cost, measured

Same host, same image, only `--instrument` differs (median of 3, Node host):

| workload | off | on | total | one-off rewrite | runtime |
| --- | --- | --- | --- | --- | --- |
| tight 20 M-iteration loop | 110 ms | 142 ms | +28.4 % | 8 ms | **+21.1 %** = **1.2 ns per back edge** |
| `awk` 1 M-iteration loop | 3 747 ms | 4 474 ms | +19.4 % | 170 ms | +14.9 % |
| `sort` 200 k lines | 594 ms | 763 ms | +28.5 % | 169 ms | **0.0 %** |
| `grep -r` over `/etc` `/lib` | 531 ms | 684 ms | +28.9 % | 167 ms | −2.6 % (noise) |
| 100 × `echo` in ash | 124 ms | 296 ms | +139 % | 177 ms | −3.8 % (noise) |

Read it as two costs: **1.2 ns per back edge** while a loop runs (1.6 ns of
theoretical overhead per edge here, in line with the 1.9 ns/edge of §2.3), and
**~170 ms per module** to rewrite BusyBox once. Short commands are dominated by
the rewrite; long computations by the per-edge check. Syscall-bound work pays
nothing measurable, because the check only runs on back edges.

In the browser: **0.15 % of the renderer main thread** while the guest is idle at
a prompt (`TaskDuration` over 6 s; the whole Chromium tree 1.5 %, browser process
1.2 %). A wedged guest still burns ~100 % of one core — H1 kills it; it does not
make a spinning app cheap.

### 11.7 Still true, still open

* Modules with wasm exception handling are **refused** (a `catch_all` would eat
  the kill), as are SIMD and GC modules; they run uninstrumented and the
  watchdog/restart is their only recovery. The page never claims otherwise.
* A kill is only as timely as the guest's next back edge and the page's 200 ms
  pump, so 208 ms end-to-end; a guest blocked in `Atomics.wait`/a syscall is not
  killable at all (that is H4's park, not H1).
* The *image* rewrite cache is still per-Worker and in-memory; what survives a
  reload is the installed-app store of §11.8 (content-keyed, OPFS).  An image
  module that is not in the store is rewritten once per Worker.
* Wasm-EH/SIMD/GC modules stay refused across launches (the refusal is sticky in
  the store), so a guest that needs one keeps the watchdog as its only recovery.
* The store never re-verifies bytes it did not just write: a first boot trusts
  the sha256 it recorded at install time, and a later boot compares the file
  shas before overlaying (§11.8).

### 11.8 Installed apps survive a reload: the content-keyed OPFS store (§9, §9.1)

`apk add foo` → reload the page → `foo` still runs, and the second launch does
**zero** rewrites. That is `tools/wasm-alpine-pages/browser/installer.mjs` plus
`app-store.mjs`, measured end to end in a real Chromium profile by
`tools/wasm-browser/check-app-install.mjs` (64 checks).

Store layout, under OPFS for this origin:

```
/c6os/installed/index.json            { format, rev, policy, entries[] }
/c6os/installed/<rawSha>/raw.wasm     exactly the bytes apk (or the drop) wrote
/c6os/installed/<rawSha>/instr.wasm   the rewriter's output for them
```

* **Content key** = `sha256(raw bytes)` + instrumenter rev + emitted-code policy
  (`loop-env.__budget`), i.e. the entry key is `<rawSha>.<rev>.<policy>`. Slice
  size and the watchdog timeout are *not* in the key: they do not change a byte
  of emitted code, so they must not invalidate anything.
* The entry *directory* is keyed by `rawSha` alone, so a rev bump replaces
  `instr.wasm` in place — one rewrite, not a second megabyte of orphan.
* `index.json` records both shas and sizes, `loops`, `rev`, `ms`, `status`
  (`instrumented` | `unsupported` | `pending` | `rejected`), the apk owner and
  the install time.

**Install points**, in the order they are tried:

1. **unpack** — the fs shim reports every file written and closed, and every
   rename. A `*.wasm` module is instrumented *before* the first `execve` can see
   it and persisted under its final path. apk hands the payload over twice
   (`/usr/bin/.apk.<sha>` and then the real name); the second sight adopts the
   first rewrite, so an install costs **exactly one rewrite** (asserted).
2. **first execve** — a host-directory drop is instrumented on first execution
   and cached then.
3. **load time** — `instrumentImage()` is kept only as the first-sight fallback
   for an image module the store does not have yet.

**Boot** verifies, then overlays: `rawSha`/size against the image (a torn or
mismatched entry is *never* executed), `instrSha`/size plus the `c6os.budget`
stamp's rev and policy, then `writeFileSync` into the guest VFS before the shell
starts. Two failures are distinguished on purpose:

* **invalidated** — a rev or policy change: the entry is rewritten in this same
  launch, exactly once, and from then on it is a hit again.
* **rejected** — a torn/corrupt `instr.wasm`: the raw bytes run this launch with
  the watchdog, the entry drops to `raw.wasm` only and is marked `pending`, and
  the next boot heals it with exactly one rewrite.

**Idempotency** comes from the `c6os.budget` custom section: a module that
already carries the stamp and the `env.__budget` import passes through
untouched (`passthrough`, no bytes emitted). A guest may overwrite an installed
file with the pristine payload; that still counts as a store hit, because those
are the bytes the entry was made from.

**Quota**: the store reports its own bytes against
`navigator.storage.estimate()`; over its share it drops `instr.wasm` (LRU),
keeps `raw.wasm`, marks the entry `pending` and says so in the HUD. Losing an
`instr.wasm` costs one rewrite on the next launch, not an uninstall.

Measured (`check-app-install.mjs`, headless Chromium 139, one profile reused
across the reload so OPFS survives):

| step | measurement |
| --- | --- |
| first boot, empty store | prompt **2 093 ms** (1 183-1 251 ms on an idle machine); 3 image modules rewritten (BusyBox 1 418 loops, 371 ms) |
| `apk add appinst` | 408 ms wall; app 6 440 B → 6 645 B, 25 loops, ~4 ms; **1 rewrite, 1 scan** in the session |
| store after install | 5 entries, HUD `2 apps + 3 image · 5.5 MiB`, key `<rawSha>.1.loop-env.__budget` |
| **reload** | prompt **752 ms**, store boot **206 ms**, 5 entries overlaid, **0 rewrites**, 1 scan (the `/bin/sh` → busybox alias, a pass-through), 3 hits, 0 puts, `index.json` untouched |
| second launch of the app | runs from the store, 0 rewrites |
| rev bump (`?storeRev=2`) | 4 instrumented entries invalidated, 3 image modules rewritten at boot + the app rebuilt once on its first `execve` (4 total), next launch 0 rewrites / 0 emitting scans |
| tampered `instr.wasm` | entry rejected (`size mismatch`), 0 rewrites, app runs on raw + watchdog; healed with exactly 1 rewrite |
| forced ceiling (`?storeMaxBytes=4096`) | `degraded{reason:"forced store ceiling", dropped:4, freed:2 875 113 B, keptRaw:true}`; next launch rewrites exactly those 4 |
| idle cost at a prompt | **0.026 %** of script time (1.5 ms over 6 002 ms, `ScriptDuration`) and **0.01 %** of the renderer's sampled main-thread time (1 sample in 18 617 — the 200 ms terminal backstop); the renderer's *total* task time is reported, not asserted (§11.10) |

Reading the numbers: the reload is dominated by the *image* install into memfs
(98 entries, 2.88 MB) and the two module instantiations the shell needs; the
store's own share is the 191-206 ms verification pass, and it removes every
rewrite (≈610 ms of BusyBox rewriting in v15, §11.5).

### 11.9 Measured limits of the host around a kill (not the store)

Two behaviours of `tools/wasm-linux/linux-host.mjs` show up when a guest is
*pushed* (many applets, many modules) and they are recorded here because the
acceptance gate has to work around them — they are not store bugs and the store
does not cause them:

* **A child started right after a SIGKILL can exit 0 and print nothing.** After
  `杀掉卡住的进程` killed a `sh -c 'while :; do :; done'` child, the next
  `awk 'BEGIN{print "AWKPROBE"}'` left `$?` = 0 and the terminal never saw the
  line; `echo` builtins and the shell's own prompt kept working, and a Worker
  restart restored printing immediately. A restart is therefore inserted before
  the applet checks in `check-app-spin.mjs`; with the store that restart costs
  **0 rewrites** and one prompt-to-prompt Worker boot.
* **Executing BusyBox through a second distinct applet path can trap the shell**
  (`RuntimeError: unreachable`, same wasm stack every time, e.g.
  `wasm-function[352]`). Reproduced with the exec hook bypassed entirely (no
  rewriter call, no store hit), so it is the host's per-path module cache plus
  the asyncify fork/exec path, not the installer. Repeated execution of the
  *same* applet path is unaffected (8 × `ls /` in a row), and a fresh Worker
  resets it. The installer still makes this cheap to recover from, and the
  reload check in `check-app-install.mjs` deliberately exercises one applet
  (`ls /`) so it proves the overlay wrote runnable bytes without asserting on
  that host bug.

Both are candidates for the same fix in the host later (a content-keyed module
cache keyed by the resolved image, plus releasing a killed child's snapshot
before the next fork); neither affects the store's guarantees.

### 11.10 Why the idle assertion is a share, not an absolute percentage

The store is passive when nothing happens: it has no timer, no periodic
refresh and no background write, and that is the property the idle check has to
prove. The first version of `check-app-spin.mjs` asserted it with one absolute
number, the renderer's `TaskDuration` over 6 s, and called it "script time".
That conflates two different things, and on a 44-core developer box the second
one is not stable:

| measurement, same build | window 1..5 |
| --- | --- |
| `TaskDuration`, cursor repaint on | 0.56 / 0.58 / 0.60 / **1.32** / **2.32** % |
| `TaskDuration`, cursor repaint on, next run | 0.15 / 0.15 / 0.18 / 0.18 / 0.26 % |
| `TaskDuration`, cursor repaint off | 0.14 / 0.14 / 0.15 / 0.15 / 0.15 % |
| this page's own JS (CDP sampling profile, 250 µs) | **0.01 %** — one sample, `pumpNow` |

`TaskDuration` is the renderer main thread's *total* task time: Blink's
style/layout/paint, GC and the host's own tasks all land in it, and the docs'
pre-change baseline (0.19 %) sits inside the very same band. A ceiling on it is
therefore a coin flip against host load — so the gate reports all of it
(distribution per configuration, plus the delta between repaint-on and
repaint-off, which is 0.01-0.02 points: even the terminal's own periodic
repaint is not our cost) and asserts the measurements a regression would move:

* this page's own JS is **≤ 0.2 %** of the renderer main thread while idle
  (measured 0.01 %, i.e. the 200 ms terminal backstop and nothing else);
* **no** store, OPFS or index frame appears in the idle profile at all;
* the store's `puts` / `writes` / `rewrites` / `scans` are unchanged across the
  whole 60 s measurement, and `index.json.updatedAt` is unchanged in
  `check-app-install.mjs`;
* the coarse whole-tree CPU figure stays far below a busy page, and the worst
  window is an order of magnitude under it.

`check-app-install.mjs` keeps an absolute assertion because it measures the
other metric — `ScriptDuration`, JS only, 1.5 ms over 6 s = **0.026 %** against
a 0.5 % bar — which is stable because it excludes Blink's work entirely.
