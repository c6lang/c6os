# Guest and kernel memory ceilings (X2m memmax)

Status: design note + measurements, 2026-12-05. Companion to
`docs/c6os-linux-abi-x64lang.md` (the lifted-BusyBox ABI) and
`docs/c6os-x4d-real-process.md` (fork/exec). Landing patches and the rebuild
recipe are in the handoff directory listed under "Landing" below; nothing in
`web/x64-alpine/build/` is touched by this note.

## Question

The page-stack guest (x64lang-lifted BusyBox + the soft-MMU runtime) was pinned
to small fixed windows: a 4 MiB brk window and a 16 MiB (later 256 MiB) mmap
window. Both were emitted as *static globals*, so their size was the hard cap on
how much memory one guest process could ever use, no matter how much the browser
offered. This note records what actually bounded the guest, what changed, and
what the new ceiling is.

## Answer in one table

| window | before (shipped guest) | after (memmax guest) |
| --- | --- | --- |
| brk / `malloc` | 4 MiB (`@x64_heap`, data 4 MiB) | 128 MiB, span 256 MiB, demand-paged per 4 KiB page |
| anonymous `mmap` | 256 MiB at `0x10000000` | 1 GiB at `0x80000000` (span 2 GiB, guard page at 3 GiB) |
| declared wasm memory max | none | 4 GiB (`--max-memory=4294967296`) |
| initial linear memory | 34.3 MiB | 14.3 MiB (windows are no longer `.bss`) |
| kernel memory | 2 MiB initial, grows on demand (arena) | same + an explicit 4 GiB declared max |

Both `--soft-mmu` windows are *address space*, not storage: the page table
decides every access, the heap materializes one frame per fault, and the mmap
window is materialized by `sys_mmap`. That is why enlarging them is nearly free
and why the initial memory actually went *down*: the window globals are now a
one-page placeholder instead of a second copy of the window.

Window mode (the non-MMU build) is untouched: there the global *is* the memory,
so its size is the real cap and the emitted IR is byte-identical to before (the
lifter was diffed on the `hello` fixture: window-mode IR identical; soft-MMU IR
differs only in the five layout lines).

## What bounded what (audit)

Guest side, all in the x64lang tree (`tools/x64lang/patches/`):

| location | bounded | decision |
| --- | --- | --- |
| `src/x64/machine.c6:57-59` `HEAP_SIZE` / `MMAP_SIZE` | window size, window mode | unchanged (window mode) |
| `src/x64/lift.c6` globals emission | `@x64_heap` / `@x64_mmap` `.bss` | soft-MMU: 1 page placeholder; window mode unchanged |
| `src/x64/lift.c6` window table | `@x64_mmu_win_{base,span,data}` rows | soft-MMU: 128 MiB heap row, 1 GiB mmap row at 2 GiB |
| `wasm/x64_runtime.c:2434` `x64_mmap_span()` | mmap bump limit | reads `x64_mmu_mmap_limit()` (kind-3 row) -> 1 GiB, no code change |
| `wasm/x64_runtime.c:2321` `sys_brk` | brk | reads `@x64_heap_base`/`@x64_heap_size` -> 128 MiB, no code change |
| `wasm/x64_mmu.c:368` `mmu_mem_reserve()` | arena growth step | 512 KiB steps of `memory.grow`; grows to whatever the engine allows |
| `wasm/x64_mmu.c:3268` `mmu_map_backed_impl()` | frames per mapping | unchanged: a mapping takes its frames at map time (arena grows; wasm pages commit lazily) |
| `wasm/x64_mmu.c:2318` `dem_page()` | heap first-touch | unchanged, now covers a 128 MiB window |

Kernel side (c6os): the kernel already grows its own linear memory on demand
above `WASM_ARENA_BASE` (`abi/wasm-linux/wasm_syscall.c6:108` `wasm_arena_alloc`
-> `abi/wasm-linux/wasm_mem.ll` `c6_wasm_mem_grow`), so process/fd/signal tables
are bounded by the engine, not by a constant. What was still fixed:

| location | bounded | decision |
| --- | --- | --- |
| `Makefile:4653-4655` `WASM_CLANGFLAGS` | kernel wasm memory ceiling | add `-Wl,--max-memory=4294967296` (declared max; initial stays 2097152) |
| `abi/wasm-linux/wasm_abi.h:369` `WASM_MEM_LIMIT` | the adapter's *staging window* in the kernel's low memory | not a ceiling, now named as one: adapter-side rename to `KERNEL_SCRATCH_END` |
| `abi/wasm-linux/wasm_abi.h:370-371` `WASM_BRK_BASE/LIMIT` | kernel-served brk (agent modules only) | unchanged: the x64 guest does its own brk in the runtime; the region sits *inside* the staging window, so it must not grow |
| `web/x64-alpine/web/adapter.mjs:40` `KERNEL_MEM_LIMIT` | looked like a kernel ceiling | renamed `KERNEL_SCRATCH_END`; the checks around it are all bounds checks on the staging window, and `_kernelBytes()`/`_kernelRangeOk()` re-read `buffer.byteLength`, so kernel growth cannot stale a view |
| `adapter.mjs:1586/1603` `S_DATA_CAP` (496 KiB) | per-attempt staging chunk, **not** guest buffer size | unchanged and correct: reads short-read at 496 KiB, writes loop in 496 KiB chunks |

## Measurements

Artifacts (`--split auto --asyncify --opt Oz`, runtime dir = shipped baseline):

| artifact | sha256 | size |
| --- | --- | --- |
| control (shipped layout, rebuilt) | `3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb` | 11,060,056 B |
| memmax | `18451f696ea7bda52a260ec7febd842647cab256f8522f968038c44590601d09` | 11,060,059 B |

The control rebuild is byte-identical to the shipped guest, so the only
behavioural difference in the memmax artifact is the layout.

`web/x64-alpine/tests/check-memmax-node.mjs`, Node v24.13.1, one guest process:

| step | control | memmax |
| --- | --- | --- |
| memory section | initial 34.3 MiB, max none | initial 14.3 MiB, max 4096 MiB |
| heap window (kind-2 row) | 8 MiB span / 4 MiB data | 256 MiB span / 128 MiB data |
| mmap window (kind-3 row) | `0x10000000`, 256 MiB | `0x80000000`, 2048 MiB span / 1024 MiB data |
| one heap page 1 MiB in | +0.0 MiB (0.4 ms) | +0.0 MiB (0.6 ms) |
| every page of the heap window | 2049/2049 pages, +8.0 MiB, 7 ms | 32768/32768 pages, +129.5 MiB, 121 ms |
| mmap 64 MiB | memory 108.9 MiB, 0.4 ms | memory 210.3 MiB, 0.4 ms |
| mmap 256 MiB | memory 365.7 MiB, 2.9 ms | memory 467.1 MiB, 0.6 ms |
| mmap 1 GiB | memory 1392.7 MiB, 2.4 ms | memory 1494.1 MiB, 2.7 ms |
| map 3 GiB (over the ceiling) | `-1`, no trap, +12 MiB residue | `-1`, no trap, +12 MiB residue |
| after `munmap` | freed address misses, guest runs | freed address misses, guest runs (`exit 0`) |

The control artifact passes everything except the two window-size assertions:
the ladder itself is not what discriminates, the emitted window is.

Engine ceiling, Chromium 139.0.7258.66 (headless, `--dump-dom` probe):

```
declared max 4 GiB: grow 1 GiB -> 1073807360 B (0.2 ms)
                    grow 2 GiB -> 3221291008 B (1.5 ms)
                    grow 1 GiB -> 4294967296 B (2.9 ms)
                    grow +1 page -> THREW Maximum memory size exceeded
no declared max:    grow 3 GiB -> 3221291008 B (1.0 ms)
                    grow to 4 GiB -> 4294967296 B (4.2 ms), +1 page THREW
module, max 4 GiB:  reaches 4095.9 MiB through its exported memory
```

Node v24.13.1 agrees, so a 4 GiB declared maximum is accepted by the engine and
growth stops cleanly at exactly 4 GiB instead of trapping the module.

## Landing

2026-12-07 check: this is no longer a four-patch handoff to apply. What the tree
shows, item by item:

1. The x64lang ceiling windows (old `0001`) — **landed**:
   `tools/x64lang/patches/softmmu-ceiling-windows.patch` (`src/x64/machine.c6`,
   `src/x64/lift.c6`; emits the new rows in `--soft-mmu` mode only), and it is
   listed in the shipped guest's patch series in `docs/PROVENANCE.md`
   (`PROVENANCE.md:91`).
2. The guest's declared 4 GiB maximum (old `0002`) — **landed, but not in
   `tools/x64lang/build-guest-fast.sh`** (that script has no `--max-memory`):
   `web/x64-alpine/tests/check-memmax-node.mjs` asserts it on the artifact
   (assertion 1: the memory section's declared maximum is the wasm32 4 GiB and
   the initial memory is not the window size).
3. The kernel's 4 GiB maximum (old `0003`) — **not in the tree**:
   `Makefile`'s `WASM_CLANGFLAGS` (`Makefile:4667`) has no `--max-memory`.
4. The adapter's `KERNEL_MEM_LIMIT` → `KERNEL_SCRATCH_END` rename (old `0004`)
   — **not in the tree**: `web/x64-alpine/web/adapter.mjs:82` still says
   `KERNEL_MEM_LIMIT` (`SCRATCH_CAP` at :84).

A future change to this layout still needs the full sequence: rebuild the guest
(`tools/x64lang/build-guest-fast.sh`, the IR is
unchanged — only the lifter's layout lines move, so an existing `.ll` can also be
patched textually via `patch-layout4.py`), rebuild `c6os.wasm`, then update any
recorded artifact hashes. All three artifacts change: the guest's memory section
gains a declared maximum, the kernel's likewise.

## Risks and follow-ups

- **Forks pay for the window, not for the window's contents.** A 1 GiB `mmap`
  makes the parent's arena ~1 GiB; the fork snapshot/COW path copies page tables
  and marks frames COW, so a fork *after* a big mapping costs page-table work
  proportional to the mapping, not 1 GiB of bytes. A program that maps 1 GiB and
  then forks repeatedly will be slow; it will not run out of address space.
- **Frames are not reclaimed by `munmap`.** `mmu_alloc` is a bump allocator
  (frames go back to a free stack, but the arena high-water mark only grows), so
  "map 1 GiB, unmap, map 1 GiB" reuses frames but not arena bytes: repeat it 3
  times and a 4 GiB ceiling is gone. This is pre-existing and now much easier to
  hit; a frame-reuse/free-list pass over the arena is the natural follow-up.
- **`fd`/pty buffers and the tty SAB** are unchanged: `WASM_PIPE_SIZE` stays
  4 KiB per pipe and the adapter's staging chunk stays 496 KiB, so bulk I/O
  still costs many calls rather than memory.
- **Declared maximum per instance.** Every forked guest process is its own wasm
  instance, and each now declares a 4 GiB maximum: on 64-bit hosts that is
  reserved virtual address space per process, not committed memory.
