> **已归档（2026-12-07）**：本文件描述的是2026-12-03 的 software-MMU / 进程代价分析，现行文档是 [docs/x64lang-soft-mmu-page.md](../x64lang-soft-mmu-page.md)。

# x64lang software-MMU / process cost and optimization paths

Status: cost analysis, 2026-12-03. Based on the measured memory benchmark and
the fork POC; software-MMU/mprotect POCs are still running, so their numbers are
not final.

## Measured baseline (current x64lang)

- Hot guest memory loops, native vs lifted wasm on c6os: 12.7x (heap read) to
  83.8x (mmap read); seq read 55x, random read 62x.
- End-to-end: `--version` ~34x (2 ms -> 68 ms, startup dominated);
  `--help` ~11x (6 -> 67 ms); real HTTPS chat ~1.9x (network dominated).
- mmap 2.7 us/call, munmap 0.28 us/call, mprotect 0.07 us/call **because
  mprotect is still a no-op**.
- Fork POC (Asyncify, full window snapshot): 32.25 MiB copied, no COW. This is
  the dominant fork cost and is not viable per child for browser/S3.
- These are software window checks + DBT + wasm overhead; not a hardware MMU.

## Cost model for a software MMU

Every guest load/store pays, in the checked path:

1. range/bounds check (current),
2. TLB lookup (tag compare + permission bits),
3. on miss: page-table walk (N levels), permission check, refill,
4. COW check on writes,
5. trap path on violation (rare).

The fast path must be one or two compares; a function call/page walk on every
access will be far slower than the current 12-83x and is not acceptable.

## Optimization paths, in priority order

1. **Keep a non-MMU fast window path.** Most pages are never mprotected. Use a
   per-region "plain" mode with one unsigned range compare
   `(vaddr - base) < size`; switch a page/region to checked/TLB mode only when
   `mprotect` or COW needs it. Avoid paying page-table cost when unused.
2. **Inline TLB fast path in the lifted access.** A small direct-mapped or
   2-way TLB with page tag + combined RWX bits; hit = load/compare/mask, no
   call. On miss call the C slow path. Emit this in the backend rather than a
   per-access C helper call.
3. **Power-of-two aligned windows + guard pages.** Make image/stack/heap/mmap
   windows power-of-two aligned so a single mask/compare validates a whole
   window; place guard regions so overflow traps. This removes add/compare
   sequences from the hot path.
4. **Huge software pages.** 64 KiB/1 MiB mapping granularity for code/image and
   large anonymous mappings reduces TLB tags/page walks; mprotect then updates
   blocks. Keep 4 KiB permission bits only for pages that need it.
5. **Sparse permission table / dirty bitsets.** mprotect and COW should update
   a range bitset, not a page object per page; copy only mapped/dirty pages.
6. **COW, not full snapshot.** Share read-only physical pages; on write copy one
   page and update the process table. Do not copy the 32 MiB windows. Share the
   image/code pages read-only; copy stack/heap pages lazily. Track refcounts and
   a segment map, not a flat bitmap.
7. **Separate address spaces instead of one memory.** One wasm memory/instance
   per process gives isolation and avoids per-access checks for private pages,
   but costs memory and makes fd/console sharing explicit. Best when memory is
   plentiful (browser/Node), not on S3.
8. **Backend split.** On a hardware-MMU host (native ARM64/RISC-V/x86-64), map
   guest windows with real page tables and use hardware faults; remove software
   checks. On wasm/S3, keep the software TLB. Do not mix claims.
9. **C99/native backend for S3.** Avoid the wasm interpreter; emit C11/gnu99 or
   target code, and inline the same fast checks. Measure compile/code size.
10. **Cache/scheduling.** For S3, keep hot code/stack/TLB in SRAM, PSRAM for
    cold data; large pages for PSRAM; avoid per-access C calls that defeat the
    instruction cache.

## What to measure next

- X2c POC: TLB hit/miss ns per access, page walks, mprotect update cost, COW
  copy cost; compare direct vs checked.
- Fork: full snapshot vs segment/dirty-page COW (bytes copied, ns/fork).
- Browser/S3: memory footprint and code size; a 32 MiB snapshot is unacceptable
  on S3.
- Native hardware-MMU backend: page-fault/COW cost vs software; not yet built.

## Honest guidance

- Without a fast-path/TLB design, software MMU isolation will be much slower
  than the already 12-83x checked path; it may still be faster than an x86
  interpreter for hot code, but must be measured.
- Do not quote the current mprotect 0.07 us as a real protection cost; it is a
  no-op.
- Do not claim process isolation from mprotect alone; it needs per-process
  address spaces/contexts and a TCB boundary.

## Measured software mprotect POC (X2b, 2026-12-03)

Working copy only; real tree not yet changed. 4 KiB sparse page-permission table
(8192 slots) + call-based `__x64_perm_read/__x64_perm_write` after every guest
load/store; real mprotect updates permissions, `read`/`write`/`writev` return
`-EFAULT`; no host mprotect. Nine-mode fixture passes; full x64lang suite
`529 ok, 1 skip`; wasm size budget still 8175 B.

Pinned memory loop (50M iterations, one 1-byte load + one 1-byte store each =
100M guest accesses, taskset -c 0, 5 runs):

- unmodified baseline median: **604 ms**
- patched software-permission median: **1462 ms**
- overhead: **~2.4x**, **+8.6 ns per guest access** (~17 ns per load+store)

This is on top of the existing 12-83x native-vs-lifted wasm gap. The call-based
check is the obvious target: an inlined tag/bitmap check or a TLB fast path
should reduce the per-access cost, and pages that never use mprotect should stay
on a single range-check path.

Known limits: PROT_EXEC not enforced (translated wasm code, no guest fetch path);
ranges must stay within one window/mapping; several syscall out-params bypass
the check; RELRO not protected; mprotect on wholly unmapped ranges returns
`-ENOMEM` unlike Linux's 0 (model divergence, tested).

## Concrete optimization backlog from the measurement

1. Inline the permission test in lifted load/store lowering; remove the C call
   from the hot path (expected largest win).
2. Per-page 2-bit RW permission bitmap + single mask/compare; no page object.
3. Only switch a region to checked mode after the first mprotect/mmap that
   needs it; keep the plain `(addr-base)<size` range path otherwise.
4. Huge software pages (64 KiB/1 MiB) for image/mmap; block permission updates.
5. Extend syscall copy-in/out to the same table (close the documented gaps).
6. COW: share read-only physical pages, copy only on first write; avoid the
   32.25 MiB full snapshot fork.
7. Hardware-MMU target: real page tables/faults; remove software checks.

## X2c software-MMU isolation POC (standalone, 2026-12-03)

POC only, not integrated into x64lang yet. 4 KiB page tables, 2 processes,
16 MiB arena, 64-entry TLB; PROT_NONE/read-only faults, mprotect RW, fork/COW,
context switch and TLB invalidation all pass (6/6 acceptance rows; C99 -O2
warning-clean; ASAN/UBSAN clean).

Measured on the POC (1,000,000 accesses/workload; direct baseline):

| workload | direct ns/op | MMU ns/op | ratio |
| --- | ---: | ---: | ---: |
| read hot (TLB hits) | 0.647 | 20.303 | 31.4x |
| read cold (page walk) | 2.497 | 28.130 | 11.3x |
| read hot no TLB | 2.497 (approx.) | 21.147 | 32.7x |
| write hot (TLB hits) | 0.545 | 18.729 | 34.4x |
| write cold (page walk) | 3.548 | 34.193 | 9.6x |

Micro-costs: mprotect 4 KiB page 64.7 ns; fork page-table clone 7.2 us; COW
first write + 4 KiB copy 679 ns.

Integration recommendation: 256-entry 4-way TLB (or 512 direct-mapped with
ASID) and 512-2048 TB entries per process. These numbers are a helper-call POC,
not the final x64lang with inline fast path.

## Sequencing (important)

W1 (inline wasm fast path, sub-212) was started against the **old call-based
mprotect permission table**. It was stopped: optimizing that layer before X2c
integration would likely be thrown away. Correct order is now:

1. X2c POC done (this section).
2. X2d: integrate the page table/TLB/context/COW core into x64lang wasm access
   lowering as an opt-in mode; default semantics preserved.
3. W1: inline the TLB fast path on the integrated layer (in x64lang), then W2
   completeness and W3 benchmark gates.
