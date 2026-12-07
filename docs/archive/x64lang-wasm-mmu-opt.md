> **已归档（2026-12-07）**：本文件描述的是2026-12-03 的 Wasm software-MMU 优化计划，现行文档是 [docs/x64lang-soft-mmu-page.md](../x64lang-soft-mmu-page.md)。

# Wasm software-MMU optimization plan

Status: active, 2026-12-03. First implementation target is the wasm32 backend;
native/hardware-MMU and S3 follow only after the wasm numbers are in.

## Baselines (same machine)

- Native vs current lifted wasm hot memory: 12-83x (seq/random ~50-62x).
- X2b call-based software permission check: 100M guest accesses 604 ms baseline
  -> 1462 ms patched, ~2.4x, +8.6 ns/access.
- mprotect itself is cheap once real; per-access checks are the cost.
- Fork currently copies 32.25 MiB; COW is separate work.

## W1 (first, wasm32): inline, lazy, bitmap

1. **Inline permission fast path** in `src/x64/machine.c6`:
   - replace `call __x64_perm_read/write` after every load/store with inline
     wasm instructions;
   - one global `g_prot_active` flag: if no page is currently protected, only
     the existing range check runs (no call, no bitmap load);
   - when active, compute page index, load a 1-byte permission bitmap, test
     R/W bit; branch to the slow fault path on denial.
2. **Bitmap**: 2 bits per 4 KiB page over the modeled windows (R/W), sparse
   only when mprotect is used. mprotect fills/clears ranges word-at-a-time.
3. **Lazy mode**: `mmap` default permissions keep the page unprotected; the
   first `mprotect` that removes a permission flips `g_prot_active`; restoring
   all permissions can clear it.
4. **Combine range + permission**: reuse `x64_addr`'s range test; do not add a
   second bounds check.
5. **Syscall copy-in/out**: keep read/write/writev `-EFAULT`; add the same
   bitmap check to the other copy paths in W2.
6. **Fast path for image/stack/heap**: only checked when `g_prot_active`;
   mmap window protected only after mmap/mprotect.

## W2: coarse and completeness

- Huge software pages (64 KiB/1 MiB) for image and large mappings; mprotect
  updates block bitmaps.
- `PROT_EXEC` semantics: translated wasm has no guest instruction-fetch path;
  document as unsupported, do not silently accept.
- RELRO: optional real protection for data pages.
- Extend syscall out-params (clock/gettimeofday/stat/getcwd/poll/socket options).
- mprotect ranges spanning mappings: split by page, not reject, if tests allow;
  or keep the documented -ENOMEM limit.
- COW later: share read-only pages, copy on write, refcounts; avoid full snapshot.

## W3: benchmark and gate

- `bench_loop.c` 100M guest accesses pinned: baseline / call-check / inline /
  TLB; report median and p95.
- `tests/mprotect_sw.sh` 69 checks, full `tests/run.sh` (529 ok, 1 skip) and
  wasm budget.
- Acceptance for W1: all mprotect tests pass; inline overhead lower than the
  call version and closer to baseline; no silent no-op; wasm size budget holds.
- Do not claim hardware-MMU speed; separate native hardware-MMU backend later.

## Risks

- Inlining in the lifter must preserve access size/alignment, atomics, vector
  and syscall copy paths; a missing site is a silent hole.
- `g_prot_active` must be per-process if multiple address spaces/contexts exist;
  a global flag is only correct for the current single-context wasm model.
- Bitmap indexing must cover image/stack/heap/mmap and guard windows without
  overflowing the wasm memory.
- If wasm branch cost negates the call savings, report it; do not hide.
## W1 result (2026-12-04)

Working copy `/tmp/x64lang-wasmopt2`; not yet merged to the real x64lang tree.

- 256-entry direct-mapped inline TLB, split read/write arrays; hit path has no
  helper call and no permission-bit test; miss calls the existing C slow path.
- `tests/mmu_sw.sh`: 76 ok, 0 fail, PASS (two processes/same VA different PA,
  PROT_NONE/RO faults, mprotect RW, COW, image/stack, wasm host tests).
- Default mode: lifted IR and three wasm artifacts byte-identical to the
  pre-change lifter; default suite 560 ok, 1 skip (only pre-existing
  `tests/m3_cache.sh` failure, reproduced on pristine).
- Bench (1e6 accesses, 15 runs, p50/p95 ns/access):

| fixture | direct | helper-call (X2d) | inline TLB (W1) |
|---|---:|---:|---:|
| hot 8 pages | 8.67 / 8.92 | 26.36 / 28.19 | **8.27 / 8.50** |
| cold 1024 pages | 8.57 / 8.80 | 66.39 / 67.36 | 69.46 / 72.16 |
| mprotect | 302 / 813 | 294 / 461 | 297 / 495 |

Hot path is 3.2x faster than helper and below the direct window path. The cold
1024-page loop thrashes a 256-entry direct-mapped TLB (+3.1 ns/access, +4.6%);
this is an honest capacity tradeoff, not a hidden win. Wasm sizes: hello-mmu
14999 B, bench-hot-mmu 16343 B, bench-mprotect 17227 B; default budgets
unaffected.

W2 should add a 1024-entry 4-way (or 1024 direct-mapped) TLB, block permissions,
syscall copy-in/out completeness and COW refcounts; W3 then locks the benchmark
gate.

## W2 result (recovered after an interrupted worker, 2026-12-04)

Working copy `/tmp/x64lang-wasmopt3`; still not merged to the real x64lang
tree. The worker was interrupted before its final report, so the results below
were re-run from its working copy (`/tmp/w2-mmu-recover.log`).

- **Inline TLB capacity**: 1024-entry direct-mapped fast TLB (read/write
  split), plus a 4-way level-1 C TLB that grows on demand (256 -> 1024 sets
  for a 4096-page loop). The 1024-page cold fixture now fits: MMU cold
  **8.40 ns/access** p50 / 8.46 p95, versus direct 8.73 / 9.00. The previous
  W1 thrash (+3.1 ns) is gone.
- **64 KiB block summaries + 2 MiB block TLB**: a 2 MiB map publishes 32
  uniform blocks; an identical mprotect skips 32 blocks and changes no PTE;
  changing one page retires exactly that block's summary (31 skipped). A 32 MiB
  map (8192 pages) grows the TLB and maps in one call.
- **Syscall buffers**: read/clock_gettime/fstat/poll/ioctl/nanosleep/arch_prctl
  and other out-params now go through the page table; a PROT_READ, PROT_NONE or
  unmapped buffer returns `-EFAULT` (three fixtures) instead of trapping, and
  COW out-parameters are copied before the host stores.
- **COW refcounts**: parent + two children share one frame (refcount 3); a
  child write copies once (original drops to 2, copy is private); parent stays
  at 1 after its own write. COW cost in the 64-page fixture is **2980 ns/page**
  (down from ~13.6 us/page in X2d).
- **PROT_EXEC**: recorded in the PTE and enforced at the host fetch API
  (non-executable and PROT_NONE fetches fault, R|X succeeds). Translated wasm
  still has no guest instruction-fetch path, so this is an API/loader check,
  not a claim that x86 code can execute from a guest page.
- `tests/mmu_sw.sh`: **156 ok, 0 fail, PASS**; module sizes hello-mmu 19883 B,
  mmu-all 36201 B, bench-hot-mmu 21217 B, bench-cold-mmu 21224 B,
  bench-mprotect-mmu 22101 B. Default (non-MMU) `tests/run.sh`: 560 ok, 1 skip;
  the only failure is the pre-existing `tests/m3_cache.sh`, reproduced on a
  pristine copy.
- mprotect through the MMU path measures 131 ns/op in this fixture (direct
  window path 1170 ns/op in the same run; do not compare across machines).

Remaining W2 gaps, stated honestly: no 4-way fast TLB (1024 direct-mapped is
enough for the cold fixture but conflicts on a >4 MiB hot working set); no
RELRO-specific write protection; no guest instruction fetch. W3 should pin the
final numbers and verify no default-mode drift before this is merged.

## W2c result: inline multi-level TLB (2026-12-04)

Working copy `/tmp/x64lang-wasmopt5`. This closes the gap above: W2's 2 MiB
block TLB was only consulted by the C helper `mmu_resolve`; W2c puts it in the
generated wasm fast path too. The inline hierarchy is now L0a 4 KiB
(1024-entry direct-mapped, read/write split) -> L0b 2 MiB block (64 sets,
per-pid generation) -> C 4-way TLB -> page walk.

- `tests/mmu_sw.sh`: **207 ok, 0 fail, PASS**; 11 build checks. New coverage:
  8 MiB (2048-page) wide fixture, mprotect/COW/unmap invalidation inside a
  2 MiB block, two-pid same-VA block isolation (no cross-pid hit), and a
  check-count floor of 160.
- Benchmark (9 whole-fixture runs, p50/p95 ns/access):

| workload | W2 L1-only | W2c L1+L2 | change |
|---|---:|---:|---:|
| hot 8 pages | 8.31 / 8.48 | 8.31 / 8.52 | equal (L2 not on the hot path) |
| cold 1024 pages | 8.32 / 8.83 | 8.38 / 8.52 | noise |
| wide 8 MiB / 2048 pages | 55.73 / 57.41 | **18.24 / 19.05** | **3.06x faster** |

  Counters on the wide fixture: L1 906,674 hits, inline L2 936,524 hits,
  helper misses 2; W2 was 1,840,046 L1 hits and 3,154 helper misses. This is
  the real multi-level win: the 1024-entry direct-mapped L1 conflict half is
  served by the 2 MiB block TLB instead of falling into the C helper.
- Wasm sizes: hello-mmu 20,818 B (+935), mmu-all 45,874 B (+9,673),
  bench-hot-mmu 22,537 B, bench-wide-mmu 22,910 B, bench-mprotect-mmu
  24,073 B. Default (non-MMU) hello-mmu and mmu-all SHA-256 are byte-identical
  to W2; default `tests/run.sh` 560 ok, 1 skip (pre-existing m3_cache only).
- Stale-entry checks: mprotect PROT_READ traps on write, COW child gets a
  private frame, unmap inside a block traps as unmapped, and pid0/pid1 same-VA
  blocks do not share an entry.

Honest limits: the inline L2 only serves uniform 2 MiB chunks with a
consecutive frame run; mixed chunks fall back to L1/helper. There is still no
4-way *fast* L1 and no RELRO-specific protection. W3 must rerun the gate after
W2c; W2c is not merged to the real x64lang tree yet.
