> **已归档（2026-12-07）**：本文件描述的是ESP32-S3 64 位 guest VA → 32 位物理地址的移植预算（未实现），无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# ESP32-S3 software MMU: 64-bit guest VA -> 32-bit physical address

Status: design note, 2026-12-04. This is a **porting budget**, not a claim that
x64lang already runs on Xtensa. The current wasm software MMU is a 64-bit
address-space prototype; the S3 backend keeps the 64-bit guest VA and only
narrows the physical address to 32 bits.

## Assumptions

- ESP32-S3: 32-bit **physical** address, 512 KiB internal SRAM, optional
  8 MiB PSRAM, no x86-style hardware MMU/page table. Any TLB/page table is a
  software MMU (SMMU here means software MMU, not Arm System MMU).
- The board currently connected on `/dev/ttyACM0` reports **16 MB flash and
  8 MB embedded PSRAM** (`esptool flash-id`: ESP32-S3 QFN56 rev v0.2,
  `Embedded PSRAM 8MB (AP_3v3)`). The PSRAM is **not enabled or used by the
  current c6os S3 port**; all current c6os data still lives in the 512 KiB
  SRAM. Flash XIP is only partially working: `port/s3/flash.c` maps IROM/DROM
  and configures I-cache, but large/high-offset flash code still has
  unresolved fetch traps (see `docs/wifi-plan.md` §82-83). Treat this board as
  512 KiB SRAM + 16 MB flash storage until PSRAM and full XIP are actually
  implemented.
- Guest: x86-64 user code translated by x64lang; **64-bit guest VA**, 4 KiB
  guest pages.
- Per-process VA: the x86-64 canonical lower half (47-bit VA for 4-level
  paging; 57-bit optional with 5-level paging). Each process has its own
  page-table root. A 128 MiB or 4 GiB number is a **guest mapping window**, not
  the process VA limit.
- Process count: c6os currently allows 8 wasm tasks. It is limited by task
  slots, page-table memory and **resident physical RAM**, not by VA size.

## Is there an SMMU on ESP32-S3?

No hardware SMMU. "SMMU" normally means an Arm System MMU / IO-MMU; ESP32-S3 is
Xtensa and has no such block. What it has is an **external-memory MMU** used by
the flash/PSRAM cache: 64 KiB pages, 512 table entries, 32 MB instruction and
32 MB data windows, mapping external flash/PSRAM only. Internal SRAM is not
translated by it, and it is not a per-process 4 KiB paging MMU. Access
permissions are enforced by a separate PMS (Permission Management System)
block, not by the MMU.

Therefore an "S3 SMMU port" is not a meaningful target. If the question means
the S3 external-memory MMU, it can be used as a large fixed mapping layer for
flash/PSRAM (and as a second-level cache of 64 KiB pages), but the software page
table/TLB in this document is still required for per-process 4 KiB isolation
and COW. No S3 SMMU or hardware-MMU backend is being implemented in this
project; only the design budget and the wasm software-MMU prototype exist.

## 64-bit VA, 32-bit PA

The guest VA must stay 64-bit. Do not truncate a pointer to 32 bits and do not
require the guest image/stack to fit below 4 GiB: x64lang's current stack at
`0x7fffff010000` is valid lower-canonical x86-64 VA. Only the **physical page
frame number** is 32-bit on S3.

Use a sparse 4-level radix page table per process, like x86-64 4-level paging:

| level | index bits | entry covers | table size |
|---|---:|---:|---:|
| PML4 | 9 (VA 47:39) | 512 GiB | 4 KiB |
| PDPT | 9 (VA 38:30) | 1 GiB | 4 KiB |
| PD | 9 (VA 29:21) | 2 MiB | 4 KiB |
| PT | 9 (VA 20:12) | 4 KiB page | 4 KiB |

A 4-byte table entry is enough on S3: a leaf PTE is `pfn | flags` (20-bit PFN
for 4 GiB/4 KiB frames + permission/COW bits); an intermediate entry stores
the 32-bit physical address of the next table (4 KiB aligned, low 12 bits for
flags). Root pointer is also 32-bit. The page walk consumes a 64-bit VPN and
produces a 32-bit PA; the guest never sees the physical address.

Sparse cost is what matters:

- one PML4 root: 4 KiB per process;
- one PDPT per 512 GiB VA region touched: 4 KiB;
- one PD per 1 GiB region touched: 4 KiB;
- one PT per 2 MiB region touched: 4 KiB.

A minimal process with the image at `0x400000` and the stack near
`0x7fffff010000` touches two distant PML4 entries; its page tables are roughly
16-32 KiB before any additional heap/mmap regions. A fully populated 128 MiB
window is 128 KiB of PTEs; a fully populated 4 GiB window is 4 MiB. Neither is
allocated unless the guest actually maps all those pages. The full 47-bit VA
space is never fully populated.

TLB tags must carry the 64-bit VPN plus ASID. A 32-64 entry TLB is enough for a
64 KiB RSS; the VA width does not require a wide TLB, only correct 64-bit tags.

## Why the wasm TLB looks huge

Current W2c wasm configuration (`wasm/x64_mmu.c`):

| structure | geometry | coverage | memory |
|---|---:|---:|---:|
| inline L1 4 KiB | 1024 entries direct-mapped, R/W split | 4 MiB VA | 4 x 1024 x 8 = 32 KiB |
| inline L2 2 MiB | 64 entries, R/W split + generation | 128 MiB VA | 5 x 64 x 8 = 2.5 KiB |
| C 4-way TLB | 256 -> 1024 sets, 4 ways, 32 B/entry | grows with working set | 32 -> 128 KiB |

The wasm build uses 8-byte tags/entries because guest addresses are 64-bit.
On S3 the tags remain 64-bit, but the entry count should be much smaller. A
1024-entry L1 is a desktop/wasm tuning, not an S3 default.

## Recommended S3 configuration

| parameter | value | reason |
|---|---|---|
| page size | 4 KiB | x86 guest page size; keeps ELF/mmap semantics |
| VA per process | 64-bit x86-64 canonical lower half (47-bit; 57-bit optional) | guest pointers are 64-bit; S3 only narrows the physical address |
| L1 (4 KiB) | 64 entries direct-mapped or 16 sets x 4 ways | 256 KiB hot coverage, about the SRAM working set |
| L1 memory | 2 x 64 x 8 = 1 KiB tags, plus PA/flags | 64-bit VPN tags, R/W split |
| L2 (2 MiB block) | 16 entries, direct-mapped | 32 MiB block coverage; optional |
| L2 memory | 16 x 8 = 128 B per array | sparse |
| ASID | 8 bits in the tag | no flush on every context switch |
| PTE | 32-bit PFN plus flags | 4 GiB / 4 KiB = 1,048,576 frames, 20-bit PFN |
| page-table shape | 4-level radix: PML4/PDPT/PD/PT, 512 entries each | 4 KiB pages, sparse 64-bit VA |

A fully populated 4 GiB window needs 4 MiB of PTEs; a fully populated 128 MiB
window needs 128 KiB. Keep only mapped tables in SRAM, and consider cold table
pages in PSRAM while hot tables and the TLB stay internal. The VA number itself
is not a memory allocation.

## 512 KiB SRAM only: how many RSS=64 KiB processes?

First separate **resident memory** from **virtual address space**:

- If "128 MiB process" means **128 MiB resident**, the answer is **0**. The
  whole SRAM is 512 KiB, so even one process cannot be 128 MiB resident.
- A **64-bit VA** process with a 64 KiB RSS is the relevant case. The 64-bit VA
  is cheap if sparse; the real budget is RSS plus page tables.
- With 64 KiB RSS, a minimal 64-bit process also needs roughly 16-32 KiB of
  page tables for its image+stack regions. After 64-128 KiB kernel/TLB, a
  512 KiB SRAM board fits roughly **3-5 processes**, not 8. If page tables live
  in PSRAM and only RSS is internal, the count can approach the c6os cap of 8.
  These are budgets, not measured S3 numbers.
- At 32 KiB RSS it can approach 8 tasks; at 128 KiB RSS about 2-3; at 256 KiB
  RSS 1; at 128 MiB resident 0.
- The real x64lang Alpine BusyBox shell is a 1.6 MB wasm module, and the real
  uya-agent TUI module is 44.8 MB. Neither can live in 512 KiB SRAM. A
  512 KiB-only board can run microbenchmarks and tiny translated guests, not
  the real Alpine shell/TUI unless code is executed from external flash or
  PSRAM (and even then the working data set is limited).

The S3 rule is therefore: **per-process VA = full 64-bit guest VA; physical
frames = 32-bit; RSS quota = 64 KiB**; a 128 MiB/4 GiB mapping window is only a
lifter/MVP choice. The 512 KiB SRAM board is still limited by RSS and page
tables, not by VA.

## Flash XIP and on-demand decode

The connected board has 16 MB flash and 8 MB embedded PSRAM. The real
`uya-agent-tui.wasm` measures:

| item | bytes |
|---|---:|
| raw wasm | 44,805,228 |
| code section | 34,990,674 |
| data section | 9,782,070 |
| gzip -9 | 9,509,195 |
| zstd -19 | 6,449,766 |

Facts that constrain the design:

- **Flash XIP executes native instructions from an MMU-mapped flash window.**
  It cannot execute gzip/zstd bytes, and it cannot "XIP" a wasm binary directly.
  Compression and XIP are different mechanisms: compression saves storage and
  transfer; XIP saves RAM by fetching instructions from flash.
- For wasm on S3, a viable on-demand scheme must split the **code section** into
  independently compressed function/chunk blocks, keep an index in flash, and
  decode a block into a bounded PSRAM/SRAM code cache on first use. The wasm
  loader/interpreter must support random access to function bodies; the current
  c6os loader assumes a complete module in its 2 MiB linear-memory budget, so
  this is a new loader, not a config flag.
- The **data section alone is 9.78 MB**, larger than the board's 8 MB PSRAM.
  Even with perfect code compression, the full wasm instance cannot be resident.
  Lazy data-page decode from flash could help read-only pages, but writable data,
  stack, heap and page tables still need RAM. The current board is therefore
  not sufficient for the full uya-agent TUI without trimming the agent,
  external PSRAM, or a different execution model.
- A more realistic S3 path is **AOT**: translate x64lang output to Xtensa native
  code once, put text in the 16 MB flash XIP window, keep data/heap in PSRAM,
  and trim the agent's 9.8 MB data image. That is a separate backend milestone;
  it is not implemented and is not the current wasm path.
- For the **browser**, gzip 9.5 MB (or zstd 6.45 MB) is useful for transfer:
  fetch the compressed asset and decompress with `DecompressionStream` before
  `WebAssembly.instantiate`. This does not reduce the 44.8 MB in-memory module,
  and it does not make the module runnable on 512 KiB SRAM.

So "Flash XIP + on-demand decode" is a valid direction for code storage, but it
does not solve the data-section/PSRAM limit on the current board. Do not claim
the 44.8 MB agent runs on S3 from gzip or XIP alone.

## Can a compressed agent be loaded into VA?

Yes, but only as **compressed demand paging**, not as a normal file mmap and
not as XIP. The VA is an address range, not storage: a 44.8 MB agent easily fits
in a 64-bit VA (a fully mapped 44.8 MB range needs only about 44 KiB of 4 KiB
PTEs), but every executing/read page still needs a physical frame in SRAM or
PSRAM.

The workable scheme is:

1. Reserve the agent's VA range with PTEs marked not-present; keep the compressed
   chunks and a `{VA page -> flash offset, compressed length}` index in the
   16 MB flash.
2. On a guest/interpreter access to a missing page, allocate a physical frame,
   decompress that page/block from flash, install the PTE, and retry the access.
   Read-only code/rodata pages can be evicted and re-decoded; writable pages need
   a dirty-page backing store or a fixed resident budget.
3. Size the cache for the hot working set, not for the whole 44.8 MB. With
   8 MB PSRAM, the resident hot set must stay below roughly 8 MB minus page
   tables, stacks and kernel; with 512 KiB SRAM only, only a tiny microbenchmark
   fits.

Limits on the current implementation:

- c6os's wasm loader currently expects a complete module in its linear-memory
  budget; it has no compressed backing store or page-fault path. x64lang's
  software MMU has `mmu_resolve`, but no demand pager and no swap.
- A **wasm** module cannot simply be mapped compressed into VA and executed:
  the wasm engine must validate/compile the module bytes. For native AOT code,
  normal demand paging is straightforward; for wasm, the loader/interpreter
  must be extended to decode function/data chunks on demand.
- The agent's data section is 9.78 MB; all-resident is already larger than the
  8 MB PSRAM. Demand paging can make it fit only if the actual writable/hot
  working set is substantially smaller and the rest is pageable read-only data.
- The **browser** does not need this: it has enough memory for the full 44.8 MB
  module; gzip only reduces transfer. WebAssembly instantiation still needs the
  full decompressed module.

So "compressed agent in VA" is feasible as a new demand-paging/AOT milestone,
but it is not a loader flag. It does not make the current 512 KiB SRAM board run
the full TUI, and on the current 8 MB PSRAM board it depends on measuring a hot
working set below the PSRAM budget.

## 64-bit guest VA -> 32-bit process PA

Address translation is the MMU's job. On x86-64 that is hardware; on S3 there
is no equivalent general-purpose per-process MMU, so `wasm/x64_mmu.c` plays the
MMU role in software. The lifter computes the full 64-bit effective address and
passes it to the software MMU; it must not narrow or own the page table:

```
guest x86-64 EA (64-bit)
  -> lifter: canonical check, no narrowing
  -> software MMU: TLB lookup (64-bit VPN + ASID)
     -> 4-level page walk -> PTE permissions/COW
  -> PA32 (SRAM/PSRAM)
```

Keep that split: `mmu_fast_probe` is the TLB fast path, `mmu_resolve` is the
page-table walk, and `mprotect`/COW/fault handling are MMU operations. The
lifter is not a substitute for the MMU and never produces a physical address by
itself. If S3's external-memory MMU is used, it can map a large fixed physical
window (like a hardware second level); it still does not provide per-process
4 KiB permissions, so the software page table remains the authority for
isolation.

Do **not** truncate arbitrary 64-bit pointers. The only narrowing at the end is
the page-table leaf, which stores a 32-bit PFN:

```
if (!is_canonical_lower(va)) trap/EFAULT;   // sign-extended 47/57-bit VA
vpn  = va >> 12;                            // up to 52 bits
pml4 = (vpn >> 27) & 0x1ff;
pdpt = (vpn >> 18) & 0x1ff;
pd   = (vpn >>  9) & 0x1ff;
pt   =  vpn        & 0x1ff;
pa32 = page_table_walk(pml4, pdpt, pd, pt) + (va & 0xfff);
```

1. **Load/relocate** the x86-64 image at `0x400000`; keep the current x64lang
   stack around `0x7fffff010000` (valid lower canonical), or use another
   64-bit region. No 32-bit relocation is required just because PA is 32-bit.
2. In the lifter, after the 64-bit effective address is computed, validate
   canonicality and pass the full VA to the MMU. Never check
   `(va >> 32) != 0` and never mask to a low 4 GiB window.
3. The software MMU turns the 64-bit VA into a 32-bit PA with the 4-level walk
   above. TLB tags are 64-bit `vpn` plus ASID; PTE entries are 32-bit. A
   context switch changes the page-table root and ASID; it does not rewrite
   guest pointers.
4. Syscall pointers go through the same 64-bit canonical validator. `mmap`,
   `brk`, `shmat`, etc. return 64-bit guest addresses. The physical frames
   behind them remain 32-bit.
5. If a guest binary has a fixed non-PIE address, keep that 64-bit address;
   reject only non-canonical addresses, not addresses above 4 GiB.

Each process has its own page-table root over the 64-bit lower half. Two
processes can therefore have the same guest VA (for example the same ELF at
`0x400000`) with different page-table roots. That is the process isolation
mechanism; ASID/TLB tags prevent cross-process hits.

## Practical checks

- 47-bit lower VA has `2^35` 4 KiB pages; never allocate a flat table. A small
  process's page tables are 16-32 KiB; measure sparse occupancy before choosing
  PSRAM vs SRAM for page tables.
- L1 64 entries covers only 256 KiB; an 8 MiB PSRAM working set will miss L1.
  Use L2 for 2 MiB blocks, or accept page walks; measure with the same
  hot/cold/wide fixture used by W2c.
- Keep the TLB and hot page tables in internal SRAM; PSRAM page walks add
  latency and can be interrupted by cache misses.
- These numbers are a starting budget, not a benchmark result. Port the W2c
  `hot 8 pages`, `cold 1024 pages`, and `wide 8 MiB` fixtures and report real
  S3 p50/p95 before freezing the geometry.
