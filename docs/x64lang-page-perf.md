# x64-alpine page: performance baseline, landing budget, and regression gates

Status: baseline measured, budget proposed; the gates are **not wired** — every
command in §3 is `node tools/perf/*.mjs` and `tools/perf/` is not in this tree
(§1's prototypes live in the measuring session's `/tmp/perfbase/`). Everything
else here is measured on the tree at the commit this doc was written against,
with the artifacts shipped then — nothing was rebuilt for the numbers below; the
current shipped artifacts are listed in `docs/PROVENANCE.md`.

| artifact | path | bytes | sha256 (head) |
|---|---|---|---|
| guest | `web/x64-alpine/build/busybox-sh-uya.wasm` | 11,060,056 | `3ac7e279c34bb12e…` |
| kernel | `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 515,479 | `4ad37eea5979246f…` |
| image | `web/x64-alpine/image/{manifest.json,image.bin}` | 71,879 / 8,297,278 | 520 entries, blobBytes 8,297,278 |

> 2026-12-07 check: the three rows above are the artifacts as they stood when this
> doc was written (guest `3ac7e279…` is the 2026-12-05 build, see
> `docs/c6os-wasm-ping-raw-socket.md`). The shipped artifacts of record are the
> `guest-x64-alpine-busybox` and kernel entries in `docs/PROVENANCE.md`; this
> table is not maintained as a moving hash record.

Measurement box: Intel Xeon E5-2696 v4 @ 2.20 GHz (44 threads, 62 GB),
Linux (Deepin 25), Node v24.13.1, Chromium 139.0.7258.66. All times are wall
clock; "median" means median of N runs with N stated; syscall samples are
per-call and use p50/p95/p99 where n ≥ 200.

## 1. Method

Five drivers, all of them **existing harnesses** plus read-only
instrumentation, so the numbers are comparable with the rest of the tree:

| driver | what it drives |
|---|---|
| `web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine` | 6 runtimes, required applet set (`ps top wget ifconfig ping`) |
| `web/x64-alpine/tests/check-top-ifconfig-node.mjs --dist web/x64-alpine` | ifconfig, top batch+interactive, fork/exec cwd |
| `web/x64-alpine/tests/check-pty-node.mjs --dist web/x64-alpine` | devfs + minimal pty pair + console line discipline |
| `web/x64-alpine/tests/check-ping-node.mjs --dist web/x64-alpine` | network/ping cases |
| `tools/wasm-browser/*` pattern (CDP + `--headless=new`) | browser path |

Instrumentation was **read-only patches of exported symbols inside the
measuring process** — `Runtime.prototype.instantiateKernel/instantiateGuest`
for boot marks, `Runtime.prototype._createGuestProcess` for a syscall proxy,
`WebAssembly.Memory.prototype.grow` for grow accounting, and
`Object.defineProperty(WebAssembly.Memory.prototype,'buffer')`-free direct
reads for sizes. Prototypes live in `/tmp/perfbase/*.mjs` of the measuring
session (`lib.mjs`, `boot.mjs`, `boot-worker.mjs`, `syscalls.mjs`,
`applets.mjs`, `mem.mjs`, `bridge.mjs`, `idle.mjs`, `browser/bench.mjs`).
They should be vendored as `tools/perf/*` to become the CI commands cited in
§4; the repo itself was not modified by them.

Two instrumentation costs are subtracted everywhere and stated where they
matter:

* syscall proxy: **192 ns/call** untagged, **232 ns/call** tagged
  (`performance.now()` tag writes);
* the harness's output drain (text decode) is not charged to the guest.

**Tier-up caveat.** V8 tiers the lifted wasm up while it runs. Every browser
number below therefore warms up first; §2.8 quantifies the effect (first
command 66.7 ms → steady state 2.9 ms, i.e. 23×). Any gate that samples a
cold process measures Liftoff, not the steady state the user sees after a
second of typing.

## 2. Baseline

### 2.1 Boot to first prompt

Node, main thread, median of 5 (`boot.mjs`), driver =
`createRuntime` from `web/adapter.mjs`:

| phase | ms |
|---|---|
| read + parse image (`manifest.json` 520 entries + `image.bin` 8.3 MB) | 4.55 |
| read both wasm buffers (11.06 MB + 0.52 MB) | 6.25 |
| `new WebAssembly.Module` ×2 (kernel 0.9, guest 8.6) | 9.53 |
| kernel instantiate + `c6os_init()` (42 env imports bound) | 0.51 |
| guest instantiate (`_createGuestProcess`) | 2.18 |
| **`createRuntime` total** | **17.86** |
| guest `run()` start → first bytes drawn | 21.39 |

Node `worker_threads`, median of 5 (`boot-worker.mjs`, same boot as the page
worker, prompt-gated `echo` window):

| phase | ms |
|---|---|
| worker module imports | 9.76 |
| fetch/read wasm from disk | 12.62 |
| `ImageFs` construct (manifest + blob) | 3.27 |
| `createRuntime` | 14.01 |
| run → first output | 47.52 |
| run → first prompt | 51.71 |
| worker start → exit | 58.45 |

Memory at boot: kernel `2,097,152 B`, guest `35,979,264 B` (wasm `minPages=549`,
**no maximum**), `memory.grow` calls during boot: **0**.

### 2.2 Syscall costs

Proxy over `linux.syscall` with nested-frame attribution (a child's whole run
is not charged to the parent's `wait4`), overhead subtracted. Each row is one
measured window in one shell, fixtures built inside the guest image.

| scenario | calls | wall ms | self µs/call | p95 µs | top kinds (self µs) |
|---|---|---|---|---|---|
| `ls -l /` | 196 | 94.7 | 15.76 | 38.4 | `write` 18.2, `lstat` 33.9, `rt_sigprocmask` 6.5 |
| `ls -l /usr/lib` | 211 | 79.6 | — | — | `lstat` 38.1 |
| `find /` | 180 | 93.8 | — | — | `write`, `rt_sigprocmask`, `ioctl` |
| `find /etc` | 546 | 88.2 | — | — | `getdents64` 40.5 ×62, `lstat` ×81, `open` ×31 |
| `cat /etc/passwd` | 182 | 88.9 | — | — | `write`, `rt_sigprocmask`, `ioctl` |
| `echo hi` | 127 | 3.4 | — | — | `write`, `rt_sigprocmask`, `ppoll` |
| `wc -c` of a 1 MiB file | 193 | 68.0 | — | — | `ppoll`, `write` |
| `sort -r /tmp/10k.txt` | 22,878 | 2,528.8 | — | — | **`write` 36.2 ×22,417 = 810.9 ms (32 %)** |
| `top -b -n 3` | 348 | 136.4 | — | — | `open` 59.4 ×31 |
| `ifconfig` | 182 | 109.1 | — | — | `socket` 235.5 ×2, `write` 54.9 |
| `ps` | 152 | 93.8 | — | — | `open` 43.0 |
| `grep -c dev /tmp/10k.txt` | 448 | 1,880.2 | — | — | `read` 24.1 ×257 |
| `wc -l /tmp/200k.txt` | 4,496 | 3,132.2 | — | — | `read` 8.5 ×4,325, p95 12.84 |
| `busybox true` (fork+exec) | 167 | 102.3 | — | — | `write`, `rt_sigprocmask`, `ppoll` |
| empty window (prompt + 2 builtin echos) | 81 | 2.1 | 12.4 | 24.9 | `write` 0.37 ms, `rt_sigprocmask` 0.23 ms |

The single most important ratio in this table: for `ls -l /`, **syscall time
is 3.13 ms of 94.7 ms (3.3 %)**. The other 91.6 ms is lifted guest code
(path formatting, sorting, `printf`). Syscalls are not the bottleneck of the
shell; the lift is. The exception is line-oriented writers (`sort`), where one
`write` per output line costs 36 µs and dominates.

### 2.3 Applet suite

`/tmp/perfbase/applets.mjs` (same `run(argv)` path as
`check-full-applets-node.mjs`), one runtime per applet, 48 applets from
`busybox --list`:

* total **707.8 ms**, median **12 ms**/applet, `busybox --list` itself 77 ms;
* 5 slowest: `dmesg` 109.4 ms (create 31.8 + run 70.5), `busybox` 24, `ash` 23,
  `echo` 18, `tr` 17;
* the shipped set is a **48-applet subset**: no `md5sum`, no `seq`, no `awk`,
  `ls` has no `-R`, `find` has no `-type`, `$(( ))` is disabled. Budgets and
  fixtures must use `cat` multipliers and `find | wc -l`, not those.

Real harness wall times on the same box: `check-full-applets-node.mjs`
**724 ms** (PASS), `check-top-ifconfig-node.mjs` **4,468 ms** (PASS),
`check-pty-node.mjs` **1,029 ms** (PASS; single pty pair window 507 ms).

### 2.4 Memory

`mem.mjs`, hooking `WebAssembly.Memory.prototype.grow`:

| item | value |
|---|---|
| boot: bytes / grows | kernel 2,097,152 / 0, guest 35,979,264 / 0 |
| guest peak (after 6 fork+exec commands) | **45,416,448 B (43.3 MiB)** |
| guest final | 45,940,736 B |
| grows during 6 commands | 6, total grow time 6.47 ms, **step 6,291,456 B (6 MiB)** |
| fork: `_snapshotProcess` | **31.2 ms** × 6 = 186.9 ms; 263,061,504 B copied |
| fork: `_restoreSnapshot` | **31.6 ms** × 6 = 189.3 ms |
| new instance (`creates`) | 3.58 ms × 13 = 46.5 ms |
| 6 fork+exec commands, wall | 649.0 ms |

So one fork+exec costs 102.3 ms and **62.8 ms of it is the full 46 MB linear
memory copy**, not guest work. That is the largest single per-process cost in
the stack.

`memory.grow` ladder (Node and Chromium agree):

| target | Node grow / touch | Chromium grow / touch |
|---|---|---|
| 64 MiB | 0.12 / 2.37 ms | 0.02 / 2.38 ms |
| 256 MiB | 0.03 / 8.45 ms | 0.23 / 8.55 ms |
| 1024 MiB | 9.10 / 34.6 ms | 0.14 / 36.46 ms |

The guest's own memory grows to 1 GiB with the same cost (Chromium: 0.28 ms
grow + 26.4 ms touch). The wasm declares no maximum; a `Memory({maximum:
16384})` probe cannot grow past exactly 1 GiB (`WebAssembly.Memory.grow():
Maximum memory size exceeded`), so **1 GiB is the hard ceiling** for any
process-limit arithmetic.

### 2.5 Bridge: pty / FS predictive model

`bridge.mjs` measures the two transports the pty and host-FS work can use, on
the real `tty-layout.mjs` SAB and the real `SabTty` line discipline:

| primitive | median | p95 |
|---|---|---|
| SAB + `Atomics.store/notify` + `Atomics.wait` round trip (worker ↔ host) | **9.57 µs** | 14.10 µs |
| `postMessage` round trip | **20.53 µs** | 36.06 µs |
| tty write, 1 B | 0.589 µs | 1.25 µs |
| tty write, 64 B | 0.721 µs (0.011 µs/B) | 0.78 µs |
| tty write, 1024 B | 2.488 µs (0.0024 µs/B) | 2.99 µs |
| tty canonical read, per delivered byte | 0.127 µs/B | 0.149 µs/B |
| tty **echo** (line discipline, per input byte) | **2.038 µs/B** | — |
| tty `poll` (timeout 0) | 0.833 µs | — |

Model for an FS served across the bridge: one guest syscall (≈ 19.5 µs
self-time for a VFS-shaped call) plus one bridge round trip. With Atomics that
is **29.0 µs/op → 59.0 ms for 2 000 entries**; with `postMessage` it is
39.9 µs/op → 81.2 ms. Independent of transport, the bridge alone is 9.6 µs
(Atomics) or 20.5 µs (`postMessage`) per op, i.e. **`postMessage` is 2.1× the
cost of Atomics and should not be used for per-syscall FS work** — batch per
`getdents64` call instead, or use the SAB.

The echo number is the pty risk: the console path already pays 2.04 µs/byte,
~20× the raw ring write. A pty that copies that per-byte pattern will pay it
twice (pty slave → line discipline → slave read).

### 2.6 Dispatcher / lift overhead

Facts recoverable from the built guest wasm (`3ac7e279…`):

| structure | size | meaning |
|---|---|---|
| table section | 1 table, `funcref`, min = max = **1,348** | `call_indirect` targets |
| data section | 263 segments, 588,633 B | statics |
| segment @ 64,425 | 298,263 B = **74,565 u32 rows**, monotone addresses (`0x28de80…`) | dispatch address table (chunk 1) |
| segment @ 363,441 | 207,693 B = **25,961 (row, offset) pairs**, first field constant `0x100cb` | dispatch target map |
| segment @ 588,747 | 24,399 B | third dispatch chunk / jump table |
| code section | 10,463,854 B | lifted bodies |

The lift's own accounting is recorded (not for this exact guest) in
`docs/x64lang-jump-tables.md`: `dispatcher=109694` rows for a reachable lift
and `dispatcher=218938` for `--lift-all --soft-mmu` on the agent. The shipped
guest wasm carries no name section, so the IR-level row count cannot be
re-derived from the artifact; the ~216 k figure used below is the
`--lift-all` scale, and the row counts that *are* in the shipped wasm are the
74,565 + 25,961 + 1,348 above.

Per-dispatch cost on this box's V8: **51.3 ns** over a 65,536-row table and
**57 ns** at the ~216 k-row geometry. Implied ceiling: **17.5 M dispatches/s**.
Measured against it:

* `wc -l` of 223,600 lines / ~1.45 MB in 3.09 s of non-syscall time = **0.47
  MB/s**, i.e. ~37 dispatches per byte at 57 ns;
* `grep -c` over 11,180 lines in 1.87 s of non-syscall time = ~15.6 µs/byte
  (regex-engine shaped, ~275 dispatches/byte);
* `ls -l /` ≈ 91.6 ms of lifted code for ~190 entries = **0.48 ms/entry**.

Call-heavy overhead per call is therefore ~57 ns × dispatches-per-call; a
1 M-call applet loop costs ~57 ms of pure dispatch. Reducing rows or fusing
blocks is the only lever that moves the 0.47 MB/s number.

### 2.7 Idle CPU

`idle.mjs`: guest in a Worker, main thread asleep, prompt idle for 3 s, CPU
from `process.cpuUsage()` (whole process, all threads):

* wall 3,002.7 ms, CPU 3.67 ms → **0.122 %**. The tty poll loop really does
  sleep; a 2 % idle budget is generous.

### 2.8 Browser (Chromium 139.0.7258.66, `--headless=new`, CDP)

Same staged tree served with COOP/COEP, worker built exactly like
`web/worker.js` (`/tmp/perfbase/browser/bench.mjs`, median of 3):

| phase | ms |
|---|---|
| fetch all four assets over HTTP (11.06 MB + 0.52 MB + 8.3 MB + manifest) | 40.6 |
| compile kernel + guest (`new WebAssembly.Module`) | 13.9 (1.7 + 12.2) |
| `createRuntime` (compile 12.0 + kernel 1.2 + guest instantiate 4.6) | 18.2 |
| run → first output | 112.3 |
| **worker start → first prompt (bench worker, no page extras)** | **254.5** |
| same guest compiled with `compileStreaming` | 39.7 |
| **stage `uya-agent-tui.wasm.gz`** (fetch 15,769,072 B + gunzip → 172,940,902 B, i.e. `loadWasmAsset` from `web/worker.js`'s boot `Promise.all`) | **773.0** |
| **worker start → first prompt, page boot path (agent staged too)** | **1,021** |

The **real page** (`/index.html`, `window.__C6OS.termText()` until `# `), 89×24,
`crossOriginIsolated: true`: **1,289–1,337 ms** to first prompt over 4 runs.
Of that, 773 ms (**60 %**) is staging the agent wasm — fetched and gunzipped
to 172,940,902 B before the prompt, although the guest only needs it when it
runs `uya-agent`. Re-running the same worker boot without it gives 254.5 ms.
The remaining ~270 ms is the page's own module graph (xterm.js 489 KB,
`page.js`, `hostdir-*`, `procfs`, `net-bridge`), `MountedFs`, and the
`coi-serviceworker` reload. This is the biggest user-visible boot cost and it
is **not wasm compile and not the guest**.

Tier-up (30 repeated shell builtins, `echo 'RU''N-i'`, per-command wall time):

```
66.7, 6.4, 4.2, 9.1, 7.2, … steady 2.8–3.3  (first/steady = 23×)
```

Steady state is reached after ~5 commands. Warm-up is mandatory before any
browser timing.

Grow ladder in Chromium for the *real* guest memory: 64 MiB 0.04+2.07 ms,
256 MiB 0.18+6.24 ms, 1 GiB 0.28+26.36 ms, **no OOM**.

## 3. Budget for the landing features

Every row: what is measured, where it stands today, the budget the landing
feature must respect, the exact command that measures it, and what a
violation means.

> 2026-12-07 check: the command column **cannot be run as written** —
> `tools/perf/` is not in this tree. Those names are the intended CI spelling
> for the prototypes described in §1 (`/tmp/perfbase/*.mjs`), not commands that
> exist today, so the gates are not "ready to wire" until the scripts are
> vendored. The today/budget numbers below are the measurements and proposals
> of the writing session.

| # | metric | today | budget | command | violation means |
|---|---|---|---|---|---|
| P1 | worker start → first prompt (Node, median of 5) | 51.7 ms | **≤ 80 ms** | `node tools/perf/boot-bench.mjs --dist web/x64-alpine --runs 5` | boot path grew; pty/FS init is running before the first prompt |
| P2 | `createRuntime` (Node) | 17.9 ms | **≤ 30 ms** | same | wasm compile/instantiate regression |
| P3 | memory.grow during boot | 0 | **0** | `node tools/perf/mem-bench.mjs` | a new subsystem reserves memory at boot instead of lazily |
| P4 | worker start → first prompt (Chromium 139) | 254.5 ms | **≤ 400 ms** | `node tools/perf/browser-bench.mjs --runs 3` | browser-specific boot regression |
| P5 | real page → first prompt (Chromium, median of 4) | 1,334 ms (1,289–1,337) | **≤ 1,600 ms** | same | page-level assets/serialization regressed |
| P6 | idle CPU at prompt, 3 s | 0.122 % | **≤ 2 %** | `node tools/perf/idle-bench.mjs --idle-ms 3000` | a poll loop or timer started spinning |
| P7 | fork+exec (`busybox true`) | 102.3 ms | **≤ 120 ms** | `node tools/perf/syscalls.mjs --scenario forkexec` | new per-fork work (process-limit bookkeeping) on the critical path |
| P8 | snapshot + restore per fork | 31.2 + 31.6 ms | **≤ 20 ms total** | `node tools/perf/mem-bench.mjs` | still copying all 46 MB (target: dirty-page watermark) |
| P9 | `write` self-time (`ls -l /`) | 18.2 µs | **≤ 22 µs** | `node tools/perf/syscalls.mjs --scenario ls-l-root` | output path got more copying |
| P10 | `lstat` / `open` / `getdents64` self-time | 33.9 / 43.0 / 40.5 µs | **≤ 10 µs** | `node tools/perf/syscalls.mjs --scenario find-etc` | VFS lookup still a linear scan (fix: index manifest once) |
| P11 | syscalls for `ls -l /` | 196 | **≤ 220** | `node tools/perf/syscalls.mjs --scenario ls-l-root` | FS layer multiplies syscalls (e.g. per-entry `stat` on top of `getdents`) |
| P12 | bridged FS op (`Atomics` transport) | 9.57 µs | **≤ 15 µs** | `node tools/perf/bridge-bench.mjs` | transport changed to `postMessage` (20.5 µs) or a per-byte protocol |
| P13 | `postMessage` round trip | 20.5 µs | **not on any syscall path** | same | a host-FS/pty request is routed through `postMessage` |
| P14 | tty echo per input byte | 2.04 µs | **≤ 2.5 µs** | `node tools/perf/bridge-bench.mjs --tty` | pty echo adds a second line-discipline pass |
| P15 | pty suite (`check-pty-node`) | 1,029 ms | **≤ 1,500 ms** | `node web/x64-alpine/tests/check-pty-node.mjs --dist web/x64-alpine` | pty open/teardown work grew |
| P16 | 2,000-entry `ls -lR` (predicted) | 59.0 ms bridge + 960 ms lift | **≤ 1.2 s**, FS share **≤ 100 ms** | `node tools/perf/fs-bench.mjs --entries 2000` | the FS layer costs more per entry than the guest's own formatting |
| P17 | `sort -r /tmp/10k.txt` | 2,528.8 ms (811 ms writes) | **≤ 1,800 ms** | `node tools/perf/syscalls.mjs --scenario sort-10k` | per-line `write` not coalesced |
| P18 | `wc -l` of 1.45 MB | 3,132.2 ms | **≤ 3,400 ms** | `node tools/perf/syscalls.mjs --scenario wc-200k` | dispatcher/lift throughput regression |
| P19 | per-dispatch at ≤ 216 k rows | 57 ns | **≤ 60 ns** | `node tools/perf/dispatch-bench.mjs` | lift grew the table or lost block fusion |
| P20 | guest peak memory, 6 commands | 45.4 MB | **≤ 56 MB** | `node tools/perf/mem-bench.mjs` | a leak or an over-eager grow |
| P21 | grow step | 6 MiB | **≥ 16 MiB** | `node tools/perf/mem-bench.mjs` | grow churn returned |
| P22 | 1 GiB ladder | 0.28+26.4 ms, no OOM | **≤ 50 ms, no OOM** | `node tools/perf/browser-bench.mjs` | the 1 GiB ceiling moved (wasm maximum) |
| P23 | 48-applet suite | 707.8 ms | **≤ 1,000 ms** | `node tools/perf/applets-bench.mjs` | per-applet instantiation got slower |
| P24 | `check-full-applets-node` wall | 724 ms | **≤ 1,500 ms** | `node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine` | the required-applet path regressed (whole suite, 6 runtimes) |
| P25 | `check-ping-node` wall (network path, 3 s sleep included) | 32,497 ms | **≤ 40,000 ms** | `node web/x64-alpine/tests/check-ping-node.mjs --dist web/x64-alpine` | relay RTT/sleep accounting or DNS path regressed; network path must stay insensitive to pty/FS work |
| P26 | agent asset staged before first prompt | 773 ms (15,769,072 B → 172,940,902 B) | **≤ 100 ms** | `node tools/perf/browser-bench.mjs` | the agent wasm is still fetched+inflated during boot instead of when `uya-agent` runs |

### 3.1 Feature-specific landing budgets (what the budget is *for*)

**pty (line discipline, `/dev/ptmx`, `/dev/pts/N`)**

* pty pair creation (`open /dev/ptmx` + `grantpt` + `unlockpt` + `open
  /dev/pts/0`) ≤ **2 ms** — today the single-pair window in `check-pty-node`
  is 507 ms including devfs setup, so the new work is invisible against it.
* echo ≤ **2.5 µs/byte** (P14). The console path is already at 2.04 µs/byte;
  a pty must reuse `SabTty`'s line discipline, not repeat it.
* requests across the bridge use the SAB, not `postMessage` (P12/P13).
* an idle pty read must return `-EAGAIN` without a host round trip
  (already asserted by `check-pty-node`); poll latency honours the guest
  timeout ±5 ms.

**FS (host-directory mount / extra image layers)**

* per-op: ≤ 10 µs lookup (P10) — requires indexing `manifest.entries` into
  `Map<path, entry>` and `Map<dir, children[]>` **once** at `ImageFs`
  construction (520 entries, ~1 ms one-off), instead of a scan per syscall.
* per-`getdents64` batching: one bridge round trip per call, not per entry.
* syscall counts must not grow (P11): `ls -l /` stays ≤ 220, `find /etc`
  stays ≤ 600.
* 2,000-entry `ls -lR`: **≤ 1.2 s**, of which the FS path ≤ 100 ms. The
  predicted split is bridge 59 ms + lift ~960 ms (0.48 ms/entry), so the FS
  layer is allowed 10 % of the wall time; anything more and the feature, not
  the guest, is the cost.

**memory**

* boot does **not** grow the guest memory (P3); first grow happens on demand.
* grow step ≥ **16 MiB** (P21); peak with 6 commands ≤ **56 MB** (P20).
* the wasm ceiling is **1 GiB** (no maximum declared; `maximum:16384` cannot
  be exceeded). Any pool of per-process memories must fit under it.
* the boot path must not hold the inflated 172,940,902 B agent wasm (P26) —
  today it does, on top of the 46 MB guest memory.
* fork must stop copying all 46 MB: snapshot+restore ≤ **20 ms** (P8), via a
  dirty watermark or by re-instantiation (3.6 ms) for exec-only children.

**process limit**

* with 45.9 MB/process the 1 GiB ceiling allows **at most 22** processes
  before `memory.grow` starts failing; a safe cap is **16** with ≥ 25 % head
  room. The limit must be enforced *before* the instance is created, so a
  rejected fork costs nothing (today a rejected fork would already have paid
  a 31 ms snapshot).
* `ps` must show the cap; `fork+exec` must stay ≤ 120 ms at the cap (P7).
* hard failure mode when the cap is hit: `fork()` returns `-EAGAIN`,
  `wait4`/`exit` unchanged, no leaked SAB rings.

## 4. Hot list (top 10, measured)

1. **Lifted CPU throughput, 0.47 MB/s** — `wc -l /tmp/200k.txt` 3,132 ms with
   only 38 ms of syscalls; `grep -c` 1,880 ms with 10 ms. At 57 ns/dispatch
   this is ~37 dispatches/byte. *Fix:* enable/keep TurboFan (the browser
   proves 23× headroom on hot paths), fuse dispatcher blocks, and reuse a
   single `Instance` per applet instead of instantiating per exec.
2. **Fork copies the whole linear memory** — snapshot 31.2 ms + restore
   31.6 ms = 62.8 ms of the 102.3 ms fork+exec. *Fix:* dirty-page watermark
   (the image blob is not written), or skip the snapshot for exec-only
   children and re-instantiate (3.6 ms).
3. **`write` at 36.2 µs/line dominates `sort`** — 22,417 calls = 810.9 ms of
   2,528.8 ms. *Fix:* coalesce consecutive writes in the adapter (writev-style
   into `S_DATA`) and add a fast path when the guest buffer already sits in
   the kernel's `S_DATA` window (no scratch copy). Target ≤ 8 µs.
4. **VFS path lookups: `lstat` 33.9 µs, `open` 43–59 µs, `getdents64`
   40.5 µs** — 81 `lstat` calls in `find /etc` alone; on a 2,000-entry tree
   this is 68 ms. *Fix:* index the 520-entry manifest into `Map`s at
   construction. Target ≤ 10 µs.
5. **Page boot stages the 173 MB agent wasm before the first prompt** — 773 ms
   of the real page's ~1,300 ms is `loadWasmAsset({gzUrl:
   'build/uya-agent-tui.wasm.gz'})` in `web/worker.js`'s boot `Promise.all`:
   fetch 15,769,072 B, gunzip to **172,940,902 B**, keep it in memory, and
   only ever use it when the guest runs `uya-agent`. *Fix:* move the staging
   to the `uya-agent` exec path (lazy), or keep it gzip until then;
   the worker boot then drops from 1,021 ms to 254.5 ms. Budget: agent
   staging ≤ 100 ms before the first prompt (P26).
   *Partial mitigation shipped (2026-12-07):* the inflated module is cached in
   OPFS (`web/agent-cache.mjs` plus `lookupCachedGzip`/`storeCachedGzip` in
   `web/adapter.mjs`, used by `worker.js`), so a **reload** no longer
   re-downloads 15,769,072 B or re-inflates 172,940,902 B — it sends one
   revalidating `HEAD` and reads the module back from disk (a deploy is a
   miss, so a stale agent is never loaded).  The **cold** boot above still
   pays the 773 ms because the staging is still eager, so P26 (lazy, on the
   `uya-agent` exec path) remains open.  See
   [x64lang-page-load-progress.md](x64lang-page-load-progress.md) §7.
6. **tty echo 2.04 µs/byte** — `drainInputRing` processes byte by byte,
   allocates a `Uint8Array` per byte and issues one ring write per byte.
   *Fix:* echo the whole drained chunk with one `write` and no per-byte
   allocation. Target ≤ 0.5 µs/byte; this is the pty's fixed cost.
7. **Line-buffered writers are syscall-bound** — `sort` 32 % in `write`,
   `cat`/`ls` 18.2 µs per write. Same fix as (3) at the VFS/tty sink; gate
   P17 (`sort` ≤ 1.8 s).
8. **First-exec cold instantiate** — `dmesg` create 31.8 ms vs 3.6 ms for a
   later applet (13 creates = 46.5 ms). *Fix:* pre-instantiate one spare
   applet instance at boot (2.2 ms) and hand it to the first exec. Target
   first-exec create ≤ 8 ms.
9. **Dispatcher geometry** — 74,565 address rows + 25,961 (row, offset)
   pairs + 1,348 table entries; 57 ns/dispatch at ~216 k rows. *Fix:* keep the
   row count ≤ 216 k and fusion on; gate P19 (≤ 60 ns). Row growth is a
   silent 5–10 % tax on every applet.
10. **`memory.grow` churn, 6 MiB steps** — 6 grows for 6 commands, 6.47 ms
    total (small today, but every grow invalidates every cached view). *Fix:*
    grow by ≥ 16 MiB when the guest asks (P21), and re-attach views instead of
    recreating typed arrays per grow.

## 5. Gates and anti-flake recipe

Wire these as CI thresholds; each maps to a row in §3.

**Hard gates (fail the change):** P1, P2, P3, P4, P7, P10, P11, P12, P14, P16,
P18, P19, P20, P24, P26.
**Soft gates (report, fail on two consecutive runs):** P5, P6, P8, P9, P13,
P15, P17, P21, P22, P23, P25.

**Thresholds and tolerance**

* median of **5** runs (Node) / **3** runs (Chromium); a run is the whole
  process, not one window;
* fail only if `median > budget`; warn at `median > 0.9 × budget`;
* tail gates use **p95 with n ≥ 200 samples**, tolerance **+35 %**; medians
  tolerate **+20 %** against the recorded baseline;
* 2-of-3 rule for browser gates: re-run once on failure and require two
  failures to fail the change.

**Anti-flake recipe**

1. **Warm up, then measure.** Run one discarded boot and one discarded
   applet before timing; in Chromium run 5 commands before sampling (§2.8:
   66.7 ms → 2.9 ms).
2. **Pin to one core** (`taskset -c 2`) and run the perf job alone; this box
   has 44 threads and the numbers above move ±15 % under load.
3. **Reuse compilations.** Compile both modules once per process
   (`new WebAssembly.Module`) and re-instantiate; never time `compile` inside
   a per-call window.
4. **Machine-independent ratios** as secondary gates, computed in the same
   process on the same run:
   * `write_µs / lstat_µs < 0.6` (today 0.54) — output path cheap relative to
     lookup;
   * `forkexec_ms / guestInstantiate_ms ≤ 55` (today 102.3 / 2.18 = 46.9);
   * `boot_ms / guestCompile_ms ≤ 6` for the Node worker (today 51.7 / 9.53 =
     5.4) — boot did not grow relative to a fixed CPU-bound workload;
   * calibration constant: median `new WebAssembly.Module(guest)` over 5 runs,
     recorded with every report so a slower CI box is comparable.
5. **Fixed browser**: pin the Chromium version in the gate (139.0.7258.66),
   `--headless=new --no-sandbox --disable-gpu`, fresh `--user-data-dir`,
   `--disable-background-networking`, and read timings from inside the page
   (`performance.now()` next to the event), never from CDP round-trip deltas.
6. **Fixtures inside the image**, built at boot of the measuring shell with
   `cat` multipliers (`find / > /tmp/base.txt`, `cat /tmp/base.txt` ×20 →
   `/tmp/10k.txt`), never from host files: guest-side I/O must not depend on
   host page cache.
7. **Subtract stated instrumentation**: 192–232 ns per proxied syscall, and
   never time the harness drain.

## 6. Predictive model for pty and FS (worked numbers)

*Per syscall on a bridged FS:* 19.5 µs (VFS-shaped guest syscall self-time) +
transport. Atomics **29.0 µs/op**, `postMessage` **39.9 µs/op**.
*Per `ls -lR` of 2,000 entries:* 2,000 × 29.0 µs = **59.0 ms** (Atomics) or
2,000 × 39.9 µs = **81.2 ms** (`postMessage`), plus the guest's own per-entry
lift cost 2,000 × 0.48 ms ≈ **960 ms**. The total is 1.0–1.05 s, and the FS
layer's share is ~6 %. That is why the budget for the FS feature is expressed
as a *share* (≤ 100 ms of the 1.2 s), and why the transport choice (Atomics,
batched) matters more than any per-entry micro-optimization.
*Per pty byte:* console path 2.04 µs/byte echo (already paid) + 0.127 µs/B
read delivery + 0.0024 µs/B ring write. Reusing `SabTty` keeps a pty at
~2.2 µs/byte; a second line-discipline pass doubles it.

## 7. Known limits / open items

* `check-ping-node.mjs` passes in 32.5 s (its own 3 s `sleep` control case plus
  relay cases); it is a wall-time gate only (P25) — the network path must not
  change when pty/FS land.
* The lift's IR row count for *this* guest is not recoverable from the shipped
  wasm (no name section, no build log in the tree); §2.6 uses the wasm's
  table geometry plus the recorded lift accounting for the agent. Vendoring
  `tools/perf/dispatch-bench.mjs` (which times a 65,536-row vs a 216 k-row
  table in V8 directly) removes the dependency on the IR.
* `sort -r` of a 200 k-line file still crashes/hangs the guest (>120 s,
  wasm stack overflow); the 10 k fixture is the largest gateable size.
* Browser numbers cover boot and the shell path only; running `uya-agent`
  itself (the in-guest agent exec) is not measured — only the cost of staging
  its wasm at boot is (P26).