# ESP32-S3 32-bit software MMU: VA window and TLB budget

Status: design note, 2026-12-04. This is a **porting budget**, not a claim that
x64lang already runs on Xtensa. The current wasm software MMU is a 64-bit
address-space prototype and must not be copied byte-for-byte to an S3.

## Assumptions

- ESP32-S3: 32-bit address space, 512 KiB internal SRAM, optional 8 MiB PSRAM,
  no x86-style hardware MMU/page table. Any TLB/page table is software.
- Guest: x86-64 user code translated by x64lang; 4 KiB guest pages.
- Per-process virtual window: **128 MiB**, inside that process's own 4 GiB
  32-bit virtual address space. It is not a slice of one global 4 GiB pool.
- Processes: c6os currently allows 8 wasm tasks. The process count is set by
  task slots, page-table memory and physical RAM, not by `4 GiB / window`.
  A **single shared-window** design (no per-process page-table root) would have
  to keep the sum of all windows under 4 GiB; with per-process page tables
  every process gets its own 4 GiB, so 8 x 128 MiB of VA does not consume a
  global 1 GiB pool.

## Is there an SMMU on ESP32-S3?

No. "SMMU" normally means an Arm System MMU / IO-MMU; ESP32-S3 is Xtensa and has
no such block. What it has is an **external-memory MMU** used by the flash/PSRAM
cache: 64 KiB pages, 512 table entries, 32 MB instruction and 32 MB data
windows, mapping external flash/PSRAM only. Internal SRAM is not translated by
it, and it is not a per-process 4 KiB paging MMU. Access permissions are
enforced by a separate PMS (Permission Management System) block, not by the
MMU.

Therefore an "S3 SMMU port" is not a meaningful target. If the question means
the S3 external-memory MMU, it can be used as a large fixed mapping layer for
flash/PSRAM (and as a second-level cache of 64 KiB pages), but the software page
table/TLB in this document is still required for per-process 4 KiB isolation
and COW. No S3 SMMU or hardware-MMU backend is being implemented in this
project; only the design budget and the wasm software-MMU prototype exist.

## Why the wasm TLB looks huge

Current W2c wasm configuration (`wasm/x64_mmu.c`):

| structure | geometry | coverage | memory |
|---|---:|---:|---:|
| inline L1 4 KiB | 1024 entries direct-mapped, R/W split | 4 MiB VA | 4 x 1024 x 8 = 32 KiB |
| inline L2 2 MiB | 64 entries, R/W split + generation | 128 MiB VA | 5 x 64 x 8 = 2.5 KiB |
| C 4-way TLB | 256 -> 1024 sets, 4 ways, 32 B/entry | grows with working set | 32 -> 128 KiB |

The wasm build uses 8-byte tags/entries because guest addresses are 64-bit.
On a 32-bit S3 those become 4-byte values, and 1024 L1 entries are unnecessary
for a 512 KiB SRAM working set. A 1024-entry L1 is a desktop/wasm tuning, not
an S3 default.

## Recommended S3 configuration

| parameter | value | reason |
|---|---:|---|
| page size | 4 KiB | x86 guest page size; keeps ELF/mmap semantics |
| VA per process | 128 MiB | user requirement; each process has its own 4 GiB VA, so this is a window, not a global partition |
| L1 (4 KiB) | 128 entries direct-mapped or 32 sets x 4 ways | 512 KiB hot coverage, about the SRAM working set |
| L1 memory | 2 x 128 x 4 = 1 KiB (R/W split) | 32-bit tags/entries |
| L2 (2 MiB block) | 16 entries, direct-mapped | 32 MiB block coverage; optional |
| L2 memory | 16 x 4 = 64 B per array | sparse |
| ASID | 8 bits in the tag | no flush on every context switch |
| PTE | 32-bit `pfn | flags` | 8 MiB PSRAM / 4 KiB = 2048 frames, 11 bits |
| page-table shape | 2-level: 64 x 512 PTEs | 128 MiB / 2 MiB = 64 chunks |

Worst-case PTE storage for a fully populated 128 MiB process:
`64 x 512 x 4 B = 128 KiB`, plus 256 B of root entries. That is too much to
keep unconditionally in 512 KiB SRAM; allocate PTE tables only for mapped
2 MiB chunks, and consider putting cold PTE tables in PSRAM while keeping the
hot ones and the TLB in internal SRAM. Typical sparse guests use far less.

A smaller alternative for a 512 KiB-SRAM-only board: 64 L1 entries (256 KiB
coverage), 8 L2 entries (16 MiB), and a 32 MiB process window. The 128 MiB
window is fine only if PSRAM is present or the guest is sparse.

## If the process VA is 512 MiB

512 MiB fits in a 32-bit process address space; it is a larger **window**, not
a larger pointer. With 4 KiB pages it is `131072` pages, so a fully populated
one-level PTE array is `512 KiB` per process (`131072 x 4 B`), and 8 processes
would need 4 MiB of page tables. That is not something to keep in 512 KiB
SRAM; use 2-level sparse tables (256 x 2 MiB chunks, root 1 KiB, PTE tables
allocated only for mapped chunks) and/or put cold tables in PSRAM.

TLB coverage does not have to cover the whole 512 MiB. L1 128 entries still
covers 512 KiB of hot pages; L2 16 x 2 MiB covers 32 MiB of blocks. If the
resident working set is only 8 MiB PSRAM, those are the pages that matter; a
512 MiB VA is mostly unmapped/sparse.

Process count is a separate question:

- **One shared global 32-bit window** (no per-process page-table root): at most
  `4 GiB / 512 MiB = 8` windows total. This is the only case where 4 GiB is a
  global limit.
- **Per-process page tables**: every process has its own 4 GiB VA, so process
  count is not `4 GiB / 512 MiB`. It is limited by c6os task slots (currently
  8), page-table memory, ASIDs and physical RAM. Eight processes can each have
  a 512 MiB VA window and still fit the 32-bit virtual model.
- **512 MiB of physical PSRAM** is a different resource: it limits resident
  pages, not VA. At 128 MiB per process, four processes are fully resident; at
  512 MiB per process, one is fully resident. COW/overcommit and sparse
  mappings let more processes exist, but they contend for the same physical
  page frames.

## 512 KiB SRAM only: how many 128 MiB processes?

First separate **resident memory** from **virtual address window**:

- If "128 MiB process" means **128 MiB resident**, the answer is **0**. The
  whole SRAM is 512 KiB, so even one process cannot be 128 MiB resident; the
  kernel, TLB and page tables take part of that 512 KiB.
- If it means a **128 MiB VA window with a small sparse resident set**, the
  window itself is cheap; process count is set by c6os task slots (8), page
  tables and actual resident pages. A minimal sparse process needs one 4 KiB
  PTE table per mapped 2 MiB chunk (plus a few bytes of root), not 128 KiB
  unless the whole 128 MiB is mapped.
- A **fully populated** 128 MiB VA needs 128 KiB of PTEs (`32768 x 4 B`) per
  process. With 512 KiB total, at most three such page tables fit before
  kernel/TLB/code; that is still not three 128 MiB-resident processes, because
  the data pages themselves must also live in SRAM.
- A rough resident budget after kernel/TLB and sparse tables leaves about
  350-400 KiB for guest pages. At 32 KiB RSS/process that is 8 processes
  (c6os cap); at 64 KiB about 5-6; at 128 KiB about 3; at 256 KiB 1; at 128 MiB
  zero. These are budgets, not measured S3 numbers.
- The real x64lang Alpine BusyBox shell is a 1.6 MB wasm module, and the real
  uya-agent TUI module is 44.8 MB. Neither can live in 512 KiB SRAM. A
  512 KiB-only board can run microbenchmarks and tiny translated guests, not
  the real Alpine shell/TUI unless code is executed from external flash or
  PSRAM (and even then the working data set is limited).

For a 512 KiB-SRAM-only board, use a 32 MiB VA window per process rather than
128 MiB: a fully populated 32 MiB page table is 32 KiB, and a 64-entry L1
covers 256 KiB of hot pages. 128 MiB windows belong on a PSRAM-equipped S3.

## 64-bit guest VA -> 32-bit process VA

Address translation is the MMU's job. On x86-64 that is hardware; on S3 there
is no equivalent general-purpose per-process MMU, so `wasm/x64_mmu.c` plays
the MMU role in software. The lifter only computes the guest's 64-bit
effective address and narrows it to the process window; it must not own the
page table. The exact division is:

```
guest x86-64 EA (64-bit)
  -> lifter: canonical/range check, subtract/validate window -> VA32
  -> software MMU: TLB lookup -> page-table walk -> PTE permissions/COW
  -> PA32 (SRAM/PSRAM)
```

Keep that split: `mmu_fast_probe` is the TLB fast path, `mmu_resolve` is the
page-table walk, and `mprotect`/COW/fault handling are MMU operations. The
lifter's narrowing is not a substitute for the MMU and never produces a
physical address by itself. If S3's external-memory MMU is used, it can map a
large fixed physical window (like a hardware second level); it still does not
provide per-process 4 KiB permissions, so the software page table remains the
authority for isolation.

Do **not** truncate arbitrary 64-bit pointers. Use one fixed low-4 GiB window
per process and validate before narrowing:

```
WINDOW_BASE = 0x00400000      // same as x64lang's image base
WINDOW_SIZE = 0x08000000      // 128 MiB
WINDOW_END  = 0x08400000
```

1. **Load/relocate** the x86-64 image at `WINDOW_BASE`, put brk/heap/mmap in
   the same window, and set the initial RSP near `WINDOW_END - 16`. The current
   wasm stack at `0x7fffff010000` is above 4 GiB and must be moved down for
   S3; it is a startup value, not an x86 architectural constant.
2. In the lifter, after the 64-bit effective address is computed, narrow and
   validate (the MMU lookup is a separate step):

```
if ((u64)va >> 32 != 0) trap/EFAULT;       // no silent wrap
if (va < WINDOW_BASE || va >= WINDOW_END) trap/EFAULT;
va32 = (u32)va;
off  = va32 - WINDOW_BASE;
```

3. The software MMU turns `off` into a physical address:
   `vpn = off >> 12; pa = page_table[root][vpn] + (off & 0xfff);`
   TLB tags are 32-bit `vpn` plus ASID; PTE entries are 32-bit. Context switch
   changes the page-table root and ASID; it does not rewrite guest pointers.
4. Syscall pointers go through the same `va64 -> va32` validator. `mmap`,
   `brk`, `shmat`, etc. return `WINDOW_BASE + offset` as a 64-bit value, so the
   guest sees a normal x86-64 pointer that happens to fit in 32 bits.
5. If a guest binary has a fixed non-PIE address outside the window, reject it
   at load time (or relocate it explicitly); never alias it by masking bits.

Because every process uses the **same** 128 MiB virtual window, two processes
can have the same guest VA (for example the same ELF at `0x400000`) with
different page-table roots. That is the process isolation mechanism; ASID/TLB
tags prevent cross-process hits. Per-process different windows are possible
but require relocation and more complicated pointer translation.

## Practical checks

- 128 MiB / 4 KiB = 32,768 pages; a full PTE set is 128 KiB. Measure sparse
  occupancy before choosing PSRAM vs SRAM for page tables.
- L1 128 entries covers only 512 KiB; a 8 MiB PSRAM working set will miss L1.
  Use L2 for 2 MiB blocks, or accept page walks; measure with the same
  hot/cold/wide fixture used by W2c.
- Keep the TLB and hot page tables in internal SRAM; PSRAM page walks add
  latency and can be interrupted by cache misses.
- These numbers are a starting budget, not a benchmark result. Port the W2c
  `hot 8 pages`, `cold 1024 pages`, and `wide 8 MiB` fixtures and report real
  S3 p50/p95 before freezing the geometry.
