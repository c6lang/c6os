# x64 page: what the memory numbers mean

The x64 page (`web/x64-alpine`) synthesizes `/proc` from the adapter's live
process table.  Before this change its memory numbers were two different
definitions in one file, and both were wrong in the same direction:

* `resident` was `memory.buffer.byteLength` — the whole wasm **address space**,
  a reservation that only grows — so every process in `top` claimed to use its
  entire linear memory.
* `/proc/meminfo` summed that over `state !== 'replaced'`, i.e. including
  records the parent had already reaped, while the `/proc` listing used
  `liveProcs()` (which skips them).  One file, two definitions of "a process".
* `MemTotal` was a hard-coded 2 GiB (`runtime.memTotalBytes`), a machine this
  guest does not have: one instance reserves 19–25 MiB, so the number is
  crossed at ~100 live processes and `MemFree` then pins at 0 — the clamp hides
  it — while in the normal case it read as "2 GB free" on a guest whose whole
  memory is a few MiB per process.  `sysinfo(2)` returned the same constant
  from a second place, so the two could not even be corrected together.

The result was the user-visible "always growing / about to OOM" reading in
`top` and `free` on a guest that was idle: `top` printed 24 MiB RSS for an idle
`sh` (its whole reservation) and `free` printed 2 GB total.

## The definitions now

| number | definition | source |
| --- | --- | --- |
| live set | `liveProcs()`: every record that is neither `replaced` nor `reaped` | the same list `/proc` lists |
| **resident** | 4 KiB frames the process has actually taken out of the soft MMU's frame pool | `x64_mmu_stat(23)` × 4096 |
| **MemTotal** | the frame pool those processes hold | Σ `x64_mmu_stat(28)` × 4096 |
| **MemFree** | `MemTotal − resident`, clamped at 0 | `procfs.info()` |
| address space | `memory.buffer.byteLength` (reporter only, never billed) | the wasm linear memory |

`resident ≤ MemTotal` holds per record by construction: the capacity is floored
at the usage (`max(cap, used)`), so a build that reports one counter and not
the other can never make the machine accounting negative.  The `MemFree` clamp
is a second safety net for the same reason, not the normal path.

Frames are **demand-paged**: the guest's page tables carry demand markers and a
frame is allocated on first touch, so an idle `sh` with a ~24 MiB linear memory
has ~2–3 MiB resident.  The frame pool is per `WebAssembly.Instance` — every
guest process is its own instance — and it grows by doubling when it fills up,
so `MemTotal` is "the memory the live guest instances hold right now" and
`MemFree` stays a positive fraction of it instead of decaying to 0.

## Where each field comes from

All of these are the *same* quantity, computed in `web/x64-alpine/web/procfs.mjs`
(`procMemory()`):

| surface | field | meaning |
| --- | --- | --- |
| `/proc/meminfo` | `MemTotal` | Σ frame pools of the live set |
| | `MemFree`, `MemAvailable` | `MemTotal − resident` (clamped) |
| `/proc/<pid>/stat` | field 23 (`vsize`) | address space |
| | field 24 (`rss`) | resident **pages** |
| `/proc/<pid>/status` | `VmSize` | address space |
| | `VmRSS` | resident in kB |
| `/proc/<pid>/maps` | range end | address space |
| `sysinfo(2)` | `totalram`, `freeram` | exactly `info()` — no second source of truth |
| `top` | `Mem:` used/free, `RSS`, `%RSS` | derived by busybox from the two files above |

The adapter no longer has a `memTotalBytes` field: `/proc` is the only place a
memory total is computed, and `sysinfo(2)` asks it.

`MemAvailable` is `MemFree` (there is no page cache to reclaim) and
`Buffers`/`Cached`/`Slab`/`SwapTotal` stay 0 for the same reason: this runtime
has no such pools.  Guest frames are already counted as resident, so nothing
that is reclaimable is hidden there.

## What is deliberately not counted

* **The address space / module reservation.**  Counting it as "used" is the
  original bug.  A freshly forked child that has not run a single instruction
  owns ~19 MiB of linear memory and bills **0 resident**.
* **A reaped child.**  `_retireProcessMemory()` has already dropped its
  instance and linear memory, and it is not in the `/proc` listing; it bills 0.
* **A zombie (`done`, not yet reaped).**  Linux tears the mm down at exit and
  reports no `VmRSS` for a zombie, so a `done` record bills 0 resident and 0
  address space while still being *listed* in `/proc` (a zombie must stay
  visible until its parent reaps it).
* **Kernel state, page tables, the wasm module, the image.**  There is no such
  pool to charge; `Buffers`/`Cached`/`Slab` stay 0 because none exists.
* **Other processes' spare frames.**  The pools are not shared, so nothing is
  "free" for a process other than its own pool.

## Fallback for a guest without the soft MMU

A plain (non-`--soft-mmu`) guest exports no `x64_mmu_stat`, so there are no
frames to read.  The honest fallback is the address space, as **both** the
resident and the bound: an upper bound that never shrinks, which means such a
guest reports `MemFree: 0` — this runtime cannot tell which of its pages are
spare, and inventing a number would be worse.  The shipped x64 guest always
exports the MMU, and `requireSoftMmu: true` can make a non-MMU artifact a boot
failure instead.

An export that throws (a stub, a future signature) falls back the same way
instead of failing the `/proc` read.

## Measured on the shipped guest

The same script on the same guest/kernel, before and after this change
(`free`, then `/proc/meminfo`, then `top -b -n 1`, on an idle guest and again
after 20 sequential `sh -c true`):

```
                             BEFORE (address-space accounting)
idle      free   : Mem: 2097152 total, 24192 used, 2072960 free
idle      top    : Mem: 47872K used, 2049280K free
                   PID 1 RSS 24704 %RSS 1.1      <- RSS = the whole linear memory
after 20  free   : Mem: 2097152 total, 25216 used, 2071936 free
after 20  top    : Mem: 48896K used, 2048256K free
                   /proc/1/status: VmSize 22144 kB, VmRSS 22144 kB

                             AFTER (frame accounting)
idle      free   : Mem: 4096 total, 2384 used, 1712 free
idle      top    : Mem: 4636K used, 1508K free
                   PID 1 RSS 3004 %RSS 48.8       <- frames, of a 6144K pool
after 20  free   : Mem: 4096 total, 3748 used, 348 free
after 20  top    : Mem: 5752K used, 4488K free
                   /proc/1/status: VmSize 22144 kB, VmRSS 392 kB
```

Every "AFTER" number is a snapshot of the live set, so it moves with the
processes that exist at that instant, and `free` and a forked `cat` legitimately
disagree: `free`'s own pool is not created yet (0 frames), while `cat` has
already allocated its first frames and adds its pool to `MemTotal`.  The gate
sampled the later states as `MemFree 472 kB` after 20 reaped children (the pool
is about to double, and does) and `MemFree 3700 kB` with 3 co-resident
children.

Repeated observation with `top -b -n 2` (first screens are the comparable
ones; the second screen always differs because `top` itself grew while it ran):

```
Mem: 6496K used, 3744K free     # first screen of request 1
Mem: 6496K used, 3744K free     # first screen of request 2 (no drift)
```

## Gates

* `web/x64-alpine/tests/test-procfs.mjs` — the definitions on fake records:
  frame-based `MemTotal`/`MemFree`, `VmSize`/`VmRSS`/stat fields, a zombie and
  a reaped record that each hold a linear memory and still bill 0, the
  non-MMU fallback and a throwing `x64_mmu_stat`.
* `web/x64-alpine/tests/check-proc-mem-node.mjs` — the real guest and kernel:
  `MemFree` stays positive on an idle guest, after 20 reaped `sh -c true`
  children and with 3 co-resident background children; a reaped child is gone
  from `/proc` and contributes 0 resident; an idle `sh`'s RSS is ≤ 25% of its
  address space; `MemTotal ≥ resident + MemFree`; and two repeated
  `top -b -n 2` runs do not drift.