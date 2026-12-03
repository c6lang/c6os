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
EOF