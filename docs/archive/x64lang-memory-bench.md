> **已归档（2026-12-07）**：本文件描述的是x64lang 地址窗口/「MMU」性能的测量计划，现行文档是 [docs/x64lang-page-perf.md](../x64lang-page-perf.md)。

# x64lang address-window / "MMU" performance

Status: active measurement plan, 2026-12-03.

## Important correction

x64lang does **not** have an MMU or page table. It maps four fixed software
windows into wasm linear memory (image / stack / heap / mmap); every guest
access is an IR bounds/translation operation (`x64_check_range` / `x64_addr`
shapes), and `mprotect` is a validated no-op. The right measurement is therefore
**software address-translation and memory-window overhead**, not a hardware MMU
TLB/page-walk benchmark.

## Metrics

1. **Sequential read/write**: 8 MiB buffer, 64-bit loads/stores, several
   iterations; report ns/op and MiB/s.
2. **Random read/write**: 8 MiB buffer, pseudo-random 4 KiB pages, report ns/op.
3. **Window crossing**: accesses in image, stack, heap and `mmap` windows in a
   loop; report ns/op (checks are per-window).
4. **Mapping syscalls**: `mmap`/`munmap`/`mprotect` loops; report µs/call.
   `mprotect` is expected to be validation-only, so say so.
5. **Native vs lifted wasm**: same static C fixture, native x64 build vs the
   x64lang-lifted wasm on c6os; report ratio. This includes DBT overhead, so it
   is an upper bound, not pure address translation.

Use `clock_gettime(CLOCK_MONOTONIC)` in the guest and host wall time around the
whole run. Pin a fixed seed; multiple repetitions; report median and p95.
Separate guest-visible time from host/c6os wall time.

## Acceptance

- A single command produces a table with native / wasm ns/op, MiB/s, ratios,
  mapping µs/call, and the exact flags (compiler, `x64lang`, wasm link).
- No claim of "hardware MMU speed"; no fabricated numbers.
- If the fixture cannot lift because of unsupported opcodes, reduce the fixture
  (static, no AVX, -O0/-O2 variants) and report the lift failure separately.

## Risks

- The lifted wasm runs inside Node/c6os; Node/wasm startup and console dominate
  tiny loops, so buffers must be large enough and repetitions reported.
- `clock_gettime` in the guest may itself be a host import; use host timing as a
  cross-check.
- Native and wasm are not instruction-identical (x64lang also lowers to LLVM
  IR); report that limitation.
- Do not touch the real tree for this benchmark; keep code/fixtures under
  `/tmp/x64-mem-bench` and report a patch if a test should be committed.
## Measured results (2026-12-03, this machine)

Harness: `/tmp/x64-mem-bench/check.mjs` -> `PASS: x64lang memory bench`; all 13
checksums identical native / native differential / lifted wasm; one canonical
`linux.syscall` import.

Guest memory loops (median of 3, native vs lifted wasm):

| workload | native ns/op | wasm ns/op | ratio |
| --- | ---: | ---: | ---: |
| seq_read | 0.394 | 21.821 | 55.4x |
| seq_write | 0.465 | 23.487 | 50.5x |
| rand_read | 0.445 | 27.632 | 62.1x |
| rand_write | 0.487 | 24.135 | 49.6x |
| win_image_read | 0.383 | 12.807 | 33.4x |
| win_image_write | 0.465 | 22.695 | 48.8x |
| win_stack_read | 0.383 | 5.401 | 14.1x |
| win_stack_write | 0.545 | 23.460 | 43.1x |
| win_heap_read | 0.442 | 5.621 | 12.7x |
| win_heap_write | 0.524 | 23.070 | 44.0x |
| win_mmap_read | 0.434 | 36.360 | 83.8x |
| win_mmap_write | 0.459 | 23.186 | 50.5x |
| win_cross | 0.719 | 22.442 | 31.2x |

Mapping (median of 3; `mprotect` is currently validation-only):

| workload | native µs/call | wasm µs/call |
| --- | ---: | ---: |
| mmap_loop | 2.982 | 2.686 |
| munmap_loop | 3.178 | 0.276 |
| mprotect_loop | 0.994 | 0.073 |

End-to-end agent (native vs canonical one-import wasm on c6os; 2-3 reps,
redirected output; network and endpoint load dominate):

| path | native | wasm | note |
| --- | ---: | ---: | --- |
| `--version` | 2 ms | 67-69 ms | startup/wasm instantiate dominates; ~34x |
| `--help` (12,611 B) | 6 ms | 67-68 ms | ~11x; absolute ~60 ms |
| `--probe` (real HTTPS) | 11.9-29.1 s | 6.3-6.5 s | endpoint/retry variance; not a speed claim |
| `--chat` (real HTTPS) | 4.6-4.9 s | 8.9-9.5 s | ~1.9x; network wait dominates |

So "50x" is the hot guest-memory-loop ceiling, not a system-wide multiplier.
Startup is ~11-34x but tens of milliseconds; I/O/network/TUI is far below 50x
because the host/network waits dominate. Do not quote a single global ratio.
