> **已归档（2026-12-07）**：本文件描述的是x64lang native S3 agent 的完整运行计划（未实现），无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# x64lang native S3 agent: how to guarantee a complete run

Status: corrected feasibility plan, 2026-12-04. The S3 target is **not**
`uya-agent-tui.wasm`. It is the static x86-64 `uya-agent` ELF compiled by
x64lang to **native Xtensa ESP32-S3 instructions** and linked with the c6os
runtime. The wasm artifact remains the browser/Node deliverable only.

## Correct target

```
/home/winger/.local/bin/uya-agent   (x86-64 static ELF, 7,736,712 B)
        |
        v
x64lang  x86-64 lifter -> LLVM IR
        |
        +--> wasm32                (browser / Node; uya-agent-tui.wasm)
        |
        +--> native Xtensa         (S3 target; this document)
              LLVM Xtensa backend or IR -> C -> xtensa-esp32s3-elf-gcc
```

"x64lang-compiled S3 agent" means the last path. A WAMR/wasm interpreter on S3
is a different, slower option and must not be described as native S3 code.

## What exists today

- x64lang's native reference supports **x86-64, aarch64 and riscv64**; Xtensa
  is not a backend. There is no `--emit-c` path in the current tree.
- x64lang can emit LLVM IR (`.ll`) and has a tested wasm32 build. The S3
  backend must either:
  1. add an Xtensa LLVM target (Espressif's normal toolchain is GCC, so this is
     not a small option), or
  2. emit C/gnu99 from x64lang IR and compile with
     `xtensa-esp32s3-elf-gcc` (recommended first path).
- The native agent has these ELF segments:
  `text 5,083,455 B`, `rodata 1,345,516 B`, `eh_frame 332,272 B`,
  `data+relro ~176 KB`, `bss 2,329,792 B`; total section memory ~9.27 MB.
- X4b's lift stats for the same agent: `functions=9766`, `instructions=1094036`,
  `syscalls=111`, `traps=12`, `skipped=94`. The 94 skipped entries were
  identified as AVX/EVEX/SSSE3 glibc IFUNC alternatives, not application code,
  but a native S3 build must prove that every executed path avoids them.
- c6os S3 currently refuses the normal Linux ABI capability gate
  (`MMU|USER|IRQ_USER = 0x7` vs port `0x0`). A software ABI tier is required.
- c6os S3 has 512 KiB SRAM, 16 MB flash and 8 MB PSRAM on the connected board.
  The agent's text/rodata plus the 8.3 MB Alpine image and flash XIP already
  compete for the 16 MB flash; the 8 MB PSRAM must hold data/bss/heap/stack.

## Compression for the native S3 agent

Compression is useful for storage and flashing, but it is not an execution
mode. Measurements of the real native agent:

| item | bytes |
|---|---:|
| x86-64 ELF (not stripped) | 7,736,712 |
| ELF gzip -9 | 2,349,638 |
| ELF zstd -19 | 1,811,544 |
| `.text` | 5,083,455 |
| `.rodata` | 1,345,516 |
| `.bss` | 2,329,792 |

The compressed ELF fits comfortably in the 16 MB flash. However:

- **Flash XIP cannot fetch compressed Xtensa instructions.** The compressed
  image must first be decompressed into PSRAM; executing from the compressed
  image is impossible.
- Boot-time full decompression needs roughly the text size plus data/bss and
  heap. `.text` 5.08 MB + `.bss` 2.33 MB already exceeds the useful part of
  8 MB PSRAM before the TUI heap/stack, so full-image decompression on the
  current board is not a guarantee.
- A better design is **compressed page/chunk storage + on-demand decode into a
  PSRAM code/data cache**. Keep interrupt entry and the hottest startup path
  uncompressed in SRAM or directly XIP from flash; compress cold text/rodata;
  decode a page when first touched and evict clean pages under pressure.
  This needs a loader/page-fault path in the S3 runtime, similar to the demand
  paging work, but for native Xtensa pages rather than wasm.
- For a boot-time full decompression guarantee, use at least **16-32 MB PSRAM**
  and leave headroom for the TUI heap; compression reduces flash, not RAM.
- The x64lang AOT code size may be larger than the x86 `.text`; measure N0/N1
  before choosing the compressed image format.

## Compressed demand paging into VA

The correct mechanism is **not** whole-image decompression. It is a
software-MMU page-in path over a compressed flash backing store:

```
guest VA (64-bit, x86-64 canonical)
   |
   v
4-level software page table (PML4/PDPT/PD/PT, 4 KiB pages)
   | present?
   +-- yes -> PA32 frame + offset
   +-- no  -> page fault handler
                |  backing index: VA page -> flash offset, compressed len,
                |                 uncompressed len, flags (R/W/X)
                |  allocate a PSRAM frame (evict a clean page if needed)
                |  decompress one page/block from flash
                |  install PTE (present, permissions, dirty/COW)
                v
             retry the access
```

Required implementation details:

1. **Compressed backing store**: store a native-agent image as independently
   compressed 4 KiB (or 64 KiB) pages/blocks in flash. A whole-file gzip file is
   not random-access and cannot be used for page-in; use per-block compression
   (LZ4, heatshrink or zlib per block) plus an index with CRC.
2. **PTE state**: present, readable, writable, executable, dirty, COW and a
   backing-block number. A not-present PTE must be distinguishable from an
   invalid pointer/`-EFAULT`.
3. **Page fault is software on S3**: ESP32-S3 has no hardware page-fault/MMU
   protection for internal RAM. The checker must be inserted into every lifted
   load/store and every code-fetch path; "MMU fault" is a helper trap, not a
   CPU exception. If any access path bypasses the check, the guarantee is
   void.
4. **Code pages**: native Xtensa instruction fetch cannot execute compressed
   bytes. Either:
   - preload/decompress all text into an executable PSRAM region at boot
     (simple, but needs text ~5-10 MB PSRAM), or
   - use function/page-entry trampolines that page-in a code page before
     executing it and evict clean code pages under pressure. This must cover
     direct calls, indirect calls/jumps, returns and interrupt entries.
5. **Writable data**: clean read-only pages can be evicted and re-decoded.
   Dirty data pages need a writable backing store (PSRAM swap or a reserved
   compression arena); if dirty pages exceed the budget, the completion
   guarantee fails.
6. **BSS/zero pages**: allocate on demand as zero pages; do not decompress a
   `.bss` image. This is important for the agent's 2.33 MB `.bss`.

### Budget

| item | native evidence | demand-paging budget |
|---|---:|---|
| text | 5.08 MB x86 (AOT may grow) | executable PSRAM/code cache or flash XIP |
| rodata | 1.35 MB | pageable read-only |
| data/relro | ~0.18 MB | writable pages |
| bss | 2.33 MB | demand-zero |
| page tables | 4-level sparse | ~16-40 KiB |
| decompressor | LZ4/zlib | tens of KiB SRAM/flash |
| PSRAM | 8 MB current | **16-32 MB recommended** for full TUI |

With 8 MB PSRAM, full text + rodata + bss + heap + page cache is too tight; a
smaller AOT image or a larger PSRAM board is required. Compression reduces
flash usage, not the live RSS.

### DP-1 POC status

The portable mechanism is implemented and verified on the host, not yet on the
S3 board:

- 64 MiB guest VA split into 16,384 independent 4 KiB blocks; all blocks
  decompress byte-for-byte.
- PackBits-style byte-RLE backing store: 1,277,560 bytes for 67,108,864 raw
  bytes (1.90%); this is a POC codec, not zlib/gzip.
- 4 MiB cache (1024 frames): 6,000 random reads caused 5,684 page-ins; page-in
  p50 **4.9 µs**, p95 **8.2 µs**; 4,660 clean evictions.
- Dirty 8 MiB phase: p50 **7.7 µs**, p95 **10.9 µs**; 3,584 writebacks.
- Two processes with the same VA and different page-table roots stay isolated;
  COW: 64 copies, page-out/writeback preserves parent/child isolation.
- Lifted wasm guest starts with page 0 and page 1 non-present; first reads fault
  them in; `mprotect` read-only trapping and dirty writeback recovery pass.
- `DEMAND: 83 ok, 0 fail`; existing W2c `MMU-HOST: 207 ok, 0 fail` remains.

Limitations of DP-1: the backing store is append-only (repeated dirty writebacks
grow it), writable demand pages are conservatively marked dirty at page-in, and
cross-page wide accesses still use the old compaction path. These are POC
limits, not architectural blockers. The S3 native backend still needs an
Xtensa code generator and code-page entry checks.

### Acceptance for the demand-paging milestone

- synthetic 64 MB sparse VA guest with 4-8 MB page cache: correct data, COW,
  eviction, and no stale pages;
- cold page-in p50/p95 latency and eviction rate measured;
- agent first frame, line editing, help and exit pass with the compressed
  backing store on Node/host simulation;
- S3 board run only after the native backend and page-fault path exist.

## Complete-run guarantee: five gates

A "complete run" is not one screenshot. Guaranteeing it requires all five gates
to pass on the S3 native binary, with the same deterministic script used on the
x86-64 host oracle.

### G0. Static instruction coverage

- Disassemble the entire x86-64 ELF; enumerate every basic block reachable from
  the entry, callbacks and indirect-call tables.
- x64lang must lower every reachable instruction. Any `skipped` function that
  is reachable is a hard build failure, not a warning.
- The 94 IFUNC alternatives must be resolved to a baseline path or implemented;
  otherwise a CPU dispatch on Xtensa may enter an unlifted body.
- Gate command: a coverage report with `reachable_blocks`, `lowered_blocks`,
  `skipped_reachable=0`, and a list of unsupported opcodes.

### G1. Native code generation and ABI

- Build x64lang IR -> C -> `xtensa-esp32s3-elf-gcc` (or a validated LLVM
  Xtensa backend).
- Correctly model x86-64 flags, 64-bit arithmetic on a 32-bit core, stack
  alignment, Xtensa windowed ABI (call8/entry/retw), unaligned accesses, SSE
  scalar/vector ops used by the agent, TLS and static glibc.
- Link with the c6os runtime; text may live in flash XIP, data/bss in PSRAM,
  hot stack/TLB in SRAM.
- Gate: a native `hello` and a small static BusyBox applet run on the board with
  exact stdout and exit codes.

### G2. Memory budget

Use measured, not assumed, numbers. The first ledger is:

| item | current evidence | budget rule |
|---|---:|---|
| text | 5.08 MB x86 (AOT may grow) | flash XIP; must fit 16 MB with VFS/image |
| rodata/eh_frame | 1.68 MB | flash; strip eh_frame if not needed |
| data/relro | ~0.18 MB | PSRAM |
| bss | 2.33 MB | PSRAM, demand-zero |
| heap | unknown | PSRAM; measure high-water |
| stack | configurable | at least 64-256 KiB for TUI; measure |
| page tables/TLB | depends on window design | SRAM/PSRAM |

The current x64lang windows (~9.25 MB image + 8 MB stack + 4 MB heap + 16 MB
mmap) are far too large; shrink them. On the 8 MB PSRAM board, data+bss+heap
+stack+page tables must stay below ~7 MB. A 16 MB or 32 MB PSRAM board is the
safe target for the full agent. The 16 MB flash must also hold the VFS/image;
if not, trim the image or use a 32 MB flash board.

### G3. Syscall and Linux-ABI coverage

- Record all 111 syscalls used by the agent and every runtime path; map each to
  the c6os canonical x86_64 numbers and semantics.
- Implement a c6os S3 **software Linux ABI tier**; current port gate rejects it.
- Pointer validation is software (no hardware fault); every syscall copy-in/out
  path must check ranges and return `-EFAULT`, never silently truncate.
- Gate: syscall histogram has no unexpected `-ENOSYS`/`-EINVAL` in the
  deterministic TUI script; all file, termios, poll, mmap, clock and signal
  calls used by the TUI are covered.

### G4. Differential TUI transcript

- Run the native x86-64 agent on the host and the x64lang AOT S3 binary on the
  board with the same deterministic input script.
- Compare normalized terminal transcripts byte-for-byte: first frame, prompt,
  line editing, help, a failed/offline turn, Ctrl-C, return to shell, exit.
- Gate: no unexplained diff; screenshots saved for both.

### G5. Network and soak

- Real HTTPS model request through c6os WiFi/TLS. This is a separate S3 blocker
  from code generation; the WiFi stack has its own unresolved TX/RX issues.
- Soak: repeated turns for at least 30-60 minutes; no watchdog resets, OOM,
  fd leaks, or growing page-fault rate.
- Gate: network transcript and soak log on the board.

## Milestone order

1. **N0**: x64lang IR -> C -> xtensa GCC hello on S3. Measure code size and
   prove the toolchain/ABI path.
2. **N1**: static BusyBox `sh -c 'echo hi'` on S3 native. Measure text/data and
   flash XIP; no wasm.
3. **N2**: native agent startup and first TUI frame. Gate on G0/G2.
4. **N3**: TUI input, line editing, help and exit. Gate G4.
5. **N4**: real network turn. Gate G5.
6. **N5**: 30-60 minute soak and final complete-run acceptance.

Do not start N2 before N0/N1 pass. Do not claim complete run from a single
screenshot or from the browser test.

## Feasibility verdict

- **Native S3 backend**: not implemented; medium-to-high engineering effort.
  IR -> C -> Xtensa GCC is the pragmatic first path; direct LLVM Xtensa is not
  currently available in the standard toolchain.
- **Full agent on the current 16 MB flash / 8 MB PSRAM board**: **not
  guaranteed and likely too tight** after VFS, code and heap. A 32 MB flash /
  16-32 MB PSRAM board, or a trimmed agent/VFS, is required for a credible
  complete-run guarantee.
- **What can be guaranteed now**: browser/Node complete run of the wasm; and,
  after N0/N1, native S3 execution of small x64lang-compiled programs. The full
  native agent remains a gated milestone, not a current claim.

## What would change the verdict

- measured AOT code size after N0/N1;
- actual heap/stack high-water of the agent;
- G0 coverage with `skipped_reachable=0`;
- WiFi/TLS stability on S3;
- a board with more PSRAM/flash or a trimmed agent image.
