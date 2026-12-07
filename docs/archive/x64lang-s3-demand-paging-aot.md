> **已归档（2026-12-07）**：本文件描述的是S3 demand-paging / AOT 可行性笔记（未实现），无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# S3 demand-paging / AOT feasibility for x64lang and uya-agent

Status: feasibility note, 2026-12-04. This document analyzes the **browser/Node
wasm artifact** only. Correction: the S3 target is not `uya-agent-tui.wasm`;
the S3 target is x64lang-compiled native Xtensa code. See
`docs/archive/x64lang-s3-native-agent.md` for that design. The wasm memory-floor
analysis here remains valid for any attempt to interpret the wasm artifact on
an MCU, but it is not the S3 delivery plan.

This is an analysis, not an implemented milestone. It answers whether
compressed demand paging or AOT can make the real x86_64 `uya-agent` TUI run on
the connected ESP32-S3 **through the wasm artifact**.

## Baseline

| item | value | source |
|---|---:|---|
| connected board flash | 16 MB | `esptool flash-id` |
| connected board PSRAM | 8 MB embedded | `esptool flash-id` feature string |
| internal SRAM | 512 KiB | ESP32-S3 datasheet |
| `uya-agent-tui.wasm` raw | 44,805,228 B | file |
| wasm code section | 34,990,674 B | section parser |
| wasm data section | 9,782,070 B | section parser |
| wasm functions | 10,249 | `wasm-opt --metrics` |
| wasm table entries | 9,789 | `wasm-opt --metrics` |
| wasm memory-data | 9,748,910 B | `wasm-opt --metrics` |
| wasm linear-memory minimum | **49,152,000 B** (750 x 64 KiB pages) | memory section `01 00 ee 05` |
| gzip -9 | 9,509,195 B | measured |
| zstd -19 | 6,449,766 B | measured |
| x64lang software MMU | 4 KiB pages, TLB, COW | W2c |
| c6os wasm loader | full-module, 2 MiB linear-memory budget | current c6os |
| c6os S3 port | native C/.c6 runtime, no wasm engine | `port/s3` |

The average wasm function body is about 3.4 KiB (34.99 MB / 10,249), so a
function-level compressed chunk table is technically possible; it is not a
page-granularity wasm image.

## The hard memory floor

The module's memory section is `01 00 ee 05`: one memory, flags 0, minimum
`0x2ee` = 750 pages = **49,152,000 B** of linear memory. This is independent of
how the module is loaded: a normal wasm instantiation must provide that
address space, and the module's `memoryBytes` observed in the X4c run is
indeed 49,152,000 B.

Consequences:

- **Normal instantiation on the current S3 is impossible.** 49 MB of linear
  memory does not fit in 8 MB PSRAM, let alone 512 KiB SRAM.
- Loading the module bytes (44.8 MB raw) and its memory (49 MB) at the same time
  needs more than 90 MB of physical memory unless the module is streamed or
  AOT-compiled and demand-paged.
- A "guarantee" of arbitrary complete execution requires enough PSRAM for the
  full 49 MB linear memory plus runtime overhead: **at least 64 MB PSRAM** and
  enough flash for the code image. Compression alone cannot change this.
- Demand paging can substitute physical frames with a compressed flash backing
  store only if the runtime is changed to make wasm linear memory sparse and
  page-faulted. That is a new runtime milestone, not a flag; and a guarantee
  still depends on the hot working set being below the PSRAM budget.

## Demand paging feasibility

### What "load compressed agent into VA" actually means

VA is an address range, not storage. A 44.8 MB agent easily fits in a 64-bit VA
(a fully mapped 44.8 MB range costs about 44 KiB of 4 KiB PTEs), but every page
that executes or is read must still be backed by a physical frame. The workable
design is a **compressed backing store + page-fault decoder**:

1. reserve the agent VA range with PTEs not-present;
2. keep compressed chunks and a `{VA page -> flash offset, compressed length}`
   index in the 16 MB flash;
3. on a fault, allocate a frame, decompress the page/chunk into SRAM or PSRAM,
   install the PTE, and retry; evict clean read-only pages under pressure;
4. writable pages need a dirty backing store (or a fixed resident budget).

This is not the same as `mmap` of a compressed file: ordinary mmap cannot
execute gzip bytes. It is also not Flash XIP: XIP fetches **native,
uncompressed instructions** from an MMU-mapped flash window; compressed bytes
must be decoded first.

### Why the current stack cannot just enable it

- x64lang's software MMU has `mmu_resolve` and TLBs, but no page-fault/backing
  store path. A missing page currently means a trap/EFAULT, not "decode from
  flash".
- c6os's wasm loader expects a complete module in its linear-memory budget; it
  has no chunked code cache. Its current budget is far below 44.8 MB.
- The S3 c6os port is native C/.c6; there is no wasm interpreter running on the
  board. "Demand-page the wasm file" on S3 therefore first requires a wasm
  runtime, which does not exist today.
- Browser WebAssembly instantiation also requires the full decompressed module
  (streaming compilation can reduce peak copies, but not the module size).
  Browsers have enough RAM; they do not need this mechanism.

### Physical budget

- Code cache: if the hot code working set is `H_code`, it must fit in PSRAM
  alongside the data cache, page tables, stacks and kernel. On an 8 MB PSRAM
  board a realistic budget is roughly 5-6 MB for code+data, not 8 MB.
- Data: the wasm data section alone is 9.78 MB. If all of it is required
  resident, it already exceeds 8 MB PSRAM. Demand paging helps only if most of
  it is cold read-only data and the writable/hot set is much smaller. This must
  be measured; it is not safe to assume.
- 512 KiB SRAM-only: no full agent; only a tiny microbenchmark can fit.

### Verdict

Demand paging is **technically meaningful as a new milestone**, but it is not a
configuration change and not a near-term path to the full agent on the current
board. Its first useful deliverable would be a **measured hot-set trace**, not a
loader change. If the hot set is below about 5 MB and the writable data set is
small, a POC is justified; otherwise the board is memory-infeasible.

## AOT feasibility

AOT means translating the x86-64 guest (or x64lang's wasm output) to Xtensa
native code and executing native text from flash XIP. It avoids a wasm engine,
but introduces a new compiler backend.

### What exists

- x64lang currently lifts x86-64 to wasm; that is the browser/Node backend.
- The S3 port is native C/.c6 and has no x86-64 or wasm execution engine.
- `wasm2c`/WABT and an Xtensa LLVM/GCC path are candidates, but `wasm2c` is not
  installed in the current toolchain and an Xtensa wasm AOT flow has not been
  validated.
- Xtensa windowed ABI has call8 range and window-overflow constraints; the port
  already fights call0/windowed return-address traps.
- Flash XIP is only partially working today: `port/s3/flash.c` maps IROM and
  configures I-cache, but high-offset/large flash code still has unresolved
  fetch traps (`docs/wifi-plan.md` §82-83). Putting AOT text in flash requires
  fixing that first.

### Size problem

- The wasm code section is 34.99 MB. Native Xtensa code is not guaranteed to be
  smaller; generated C from wasm2c is usually larger than the input wasm.
- 16 MB flash must hold the app, VFS/image assets, and AOT text. Full agent text
  has no demonstrated path to fit.
- The data section is 9.78 MB, already over 8 MB PSRAM before stack, heap,
  page tables and kernel.
- AOT does not reduce the data section automatically; trimming the agent,
  splitting read-only data, or larger PSRAM is required.

### Verdict

Full-agent AOT on the current 16 MB flash / 8 MB PSRAM board is **low
feasibility** and should not be scheduled as a promised milestone. A small AOT
spike (hello/BusyBox subset) is worth doing to measure code size and validate the
Xtensa toolchain; the full agent should be gated on that measurement and a
larger-memory board.

## Proposed milestone order

### DP-0: hot-set measurement (cheap, go/no-go)

Instrument the Node wasm run to record code/data page touches for the real
`uya-agent` TUI. Report unique 4 KiB pages, repeated-page ratio, peak resident
set, and working-set curve. This costs no board changes and answers whether
demand paging can fit in 8 MB PSRAM.

Acceptance: a trace file and a table of `unique pages`, `hot 80%`, `peak RSS`
for startup and a few TUI actions.

### DP-1: compressed page-fault POC in x64lang wasm

Add a compressed backing store and fault handler to the wasm software MMU for a
synthetic native guest; measure cold fault latency and eviction. Do this in
Node first, not on S3.

Acceptance: a 64 MB sparse guest with a 4-8 MB cache passes correctness and
reports p50/p95 fault latency, hit rate and peak memory.

### DP-2: c6os loader / S3 page cache

Only if DP-0 and DP-1 pass: extend the S3 c6os loader to read compressed chunks
from flash and install pages. This is the first S3-specific demand-paging work.

### AOT-0: toolchain spike

Compile a small native hello through wasm2c/LLVM to Xtensa, run on the board,
and report code/data size and flash XIP behavior. No agent yet.

### AOT-1: BusyBox subset

AOT a small BusyBox applet set with XIP text and PSRAM data. Gate on code fitting
16 MB flash and data fitting 8 MB PSRAM.

### AOT-2: full agent

Only after AOT-1 passes size gates and flash XIP is stable. Expected to require
agent trimming or a larger PSRAM/flash board; do not promise it on the current
board.

## What "guarantee complete run" requires

A complete-run guarantee needs all of these gates, not just "the TUI opened":

1. **Instantiate**: resolve the single `linux.syscall` import, allocate the
   declared 49,152,000 B linear memory, run all data segments, and start the
   module. On the current board this gate already fails for a normal
   instantiation; only a sparse/demand-paged runtime could pass with 8 MB
   PSRAM.
2. **Execute**: run all agent code paths without wasm traps or unimplemented
   opcodes. This requires either a complete wasm engine on S3 (not present) or
   an AOT backend (not present).
3. **TUI**: render the full first screen, accept keyboard input, resize,
   submit a real turn, handle Ctrl-C, and return to the shell. The browser/Node
   harness already proves this for the web build; it does not prove S3.
4. **Network**: real HTTPS model request through c6os WiFi/TLS. This is a
   separate blocker from wasm execution; the current c6os S3 WiFi work is still
   unstable/has unresolved TX/RX issues.
5. **Soak**: repeated turns without OOM, leaks, page-fault storms or watchdog
   resets.

A credible minimum target for a normal (non-demand-paged) S3 build is therefore
**at least 64 MB PSRAM, 32 MB flash, and an AOT or wasm runtime port**. With
demand paging, 16 MB PSRAM may be enough only if the measured hot working set
is comfortably below it; that is not a guarantee for arbitrary workloads.
On the current 8 MB/16 MB board, no software change alone can guarantee the
full module; the honest result is a no-go for full execution.

## Recommendation

1. Do **not** schedule full demand-paging or full AOT for the 44.8 MB agent as
   the next c6os S3 milestone. The data section alone exceeds PSRAM, and the AOT
   code-size path is unproven.
2. Do DP-0 (hot-set measurement) now; it is cheap and decides whether demand
   paging has any chance.
3. Keep the web path on gzip (9.5 MB transfer) and the real browser agent as the
   currently demonstrable product.
4. If S3 support is required, specify a board with at least 16-32 MB PSRAM and
   32 MB flash before committing to AOT/demand-paging engineering, or reduce
   the agent's data/code footprint substantially.

## Evidence needed before changing this verdict

- actual hot-set trace for the real agent (DP-0);
- AOT hello/BusyBox code size on Xtensa (AOT-0/1);
- flash XIP fix for high-offset code (existing blocker);
- measured writable-data footprint, not just the 9.78 MB data-section size.
