> **已归档（2026-12-07）**：本文件描述的是x64lang 跑在 ESP32-S3 以及未来 Linux ABI 的可行性笔记（自述 Not implemented），无单独替代文档；现行入口见仓库根 [README.md](../../README.md) 的文档表。

# x64lang on ESP32-S3 and a future Linux ABI

Status: feasibility notes, 2026-12-03. Not implemented, not measured on S3.

## Short answer

- x64lang has no hardware MMU; its "MMU" is four software address windows with
  bounds/translation helpers. That model is **portable in principle** to a
  no-MMU MCU, but it needs a code-generation/execution backend and a memory
  budget, not just a flag.
- A **static DBT** is usually faster than an x86 interpreter for hot code, but
  this is not guaranteed on ESP32-S3. Current x64lang wasm shows 12-83x slower
  than native for guest-memory loops; an S3 build adds a 240 MHz Xtensa core,
  no hardware page protection, PSRAM/cache latency, and software checks on
  every access. Compare on the actual board before claiming a win.
- Adding an "x64lang ESP32-S3 backend" alone is **not enough**. It also needs
  the runtime memory windows shrunk to S3 RAM/PSRAM, a syscall/pointer model,
  and a process/memory policy (software COW if fork is wanted).
- c6os on S3 currently **refuses** the Linux ABI: the Makefile capability gate
  requires `MMU|USER|IRQ_USER = 0x7`, while port `s3` has `0x0`. A future
  "software Linux ABI" tier is feasible for pointer-safe syscalls, but without
  hardware isolation/faults it cannot honestly be the same Linux ABI as
  x86_64/wasm. fork/COW remains a software process layer.

## Execution options on S3

1. **WAMR/WASM interpreter** of the existing x64lang wasm32 artifact.
   - No new compiler backend; portable C; runs in PSRAM.
   - Slow (wasm interpreter on 240 MHz) and x64lang's lifted code is large.
   - First thing to benchmark; best effort/feasibility ratio.
2. **WAMR AOT / LLVM Xtensa backend** of the wasm/x64lang IR.
   - Requires a working Xtensa LLVM backend (Espressif toolchain is GCC-based;
     upstream LLVM Xtensa is not a normal target).
   - Best steady-state speed if code fits flash/PSRAM.
3. **x64lang IR → C → xtensa-esp32s3-elf-gcc**.
   - Reuses the existing GCC toolchain; avoids writing an LLVM backend.
   - Needs a correct IR-to-C runtime for 64-bit ops, guest memory windows,
     traps, and syscalls; code size large; long build times.
4. **Native Xtensa lowering inside x64lang** (new backend).
   - Most work; must lower x86 flags, 64-bit ops, atomics, SSE, traps to
     Xtensa; then link a runtime for a 32-bit, no-MMU target.

## Memory budget reality

- x64lang guest windows today: image up to ~9.25 MiB, stack 8 MiB, heap 4 MiB,
  mmap 16 MiB; ~37 MiB plus code. ESP32-S3 has 512 KiB SRAM and (board
  dependent) 2-8 MiB PSRAM; code lives in flash.
- A static BusyBox is ~1 MiB x86; lifted code/runtime is far larger. The static
  x86_64 uya-agent is 7.7 MiB; lifted code and windows will not fit in internal
  RAM. Only a heavily reduced guest (small static applet, tiny windows) is a
  realistic first target.
- Shrink windows, use PSRAM for data, keep hot code/stack in SRAM; measure
  cache misses and PSRAM latency.

## Linux ABI on S3: what is missing

- No MMU, no page faults, no privilege separation; `copy_from_user` cannot rely
  on hardware faults. Every pointer validation is software.
- No hardware user/kernel transition; syscall entry/exit must be a software
  gate (or Xtensa exception), with the kernel and user sharing one address
  space.
- c6os currently gates Linux ABI on `MMU|USER|IRQ_USER`; a new capability tier
  (e.g. `C6OS_LINUX_ABI_SOFTWARE`) would need to be explicit in the port
  capabilities and docs, and must not be described as equivalent isolation.
- fork/exec/wait need software process contexts and memory snapshots/COW; the
  x64lang POC already showed an Asyncify fork/wait4 with a full 32.25 MiB
  snapshot, which is far too heavy for S3. A dirty-page/segment model is
  required.
- User/kernel pointer safety and syscall coverage are separate from the
  instruction backend; both must be implemented and tested.

## Recommended sequence

1. Measure the existing x64lang wasm32 artifact under WAMR on an S3 (or a
   cycle-accurate proxy) with a tiny static guest and PSRAM; report boot, code
   size, memory, and benchmark numbers. Do not claim native speed.
2. If feasible, shrink windows and try IR→C/GCC or an AOT path for a small
   static program.
3. Only then design the software Linux ABI tier and process layer; keep it
   single-process first, no fork guarantee.
4. Compare against an x86 interpreter/LiteOS baseline on the same board; report
   both, not a theoretical multiplier.

## Honest claims

- "x64lang's software address windows can be ported to a no-MMU MCU" — yes, in
  principle.
- "An S3 backend alone makes it work" — no.
- "It is faster than emulation" — likely for hot static code, but unproven;
  measure on S3.
- "c6os S3 can have the same Linux ABI" — only as a software, weaker tier;
  current code explicitly refuses the normal Linux ABI gate.
## Native S3 backend vs wasm

Yes: a real x64lang S3 backend means **x86-64 guest code is lowered ahead of
time to Xtensa code and linked with a C runtime**, not run through WebAssembly.
The existing pipeline is:

```
x86-64 ELF -> x64lang -> LLVM IR -> clang/wasm-ld -> wasm32
                             \-> clang -> native x86-64 / aarch64 / riscv64
```

An S3 native target replaces the last arrow with Xtensa code generation and a
target-specific runtime (or, if a reliable LLVM Xtensa backend is unavailable,
IR -> C -> xtensa-esp32s3-elf-gcc). The guest memory windows, traps, syscall
entry, 64-bit helpers and flags stay in the C runtime; there is no wasm
interpreter in that path.

Using WAMR/wasm on S3 is the other option: it still runs the wasm32 artifact
(translated code interpreted/AOT'd), so it is not "native S3 code". It is easier
to port but adds the wasm engine and its memory footprint.

Consequences of native AOT:

- **Speed**: no wasm interpreter; hot guest code runs as Xtensa instructions.
  This is the path that can plausibly beat an x86 interpreter, but it still pays
  software address checks and 64-bit emulation on a 32-bit core.
- **Code size**: all lifted functions are compiled into flash; static BusyBox or
  a 7.7 MB agent can produce a very large image. Select/reach only needed
  code; no JIT.
- **Build time**: AOT happens on the host; the S3 does not compile x86 at boot.
- **Backend work**: Xtensa instruction selection, 64-bit ops, flags/condition
  codes, atomics, SSE lowering, trap/syscall ABI, stack alignment/windowed ABI.
- **No MMU**: permissions remain software; fork/COW remain a software process
  layer.

So: native S3 backend = x86 -> Xtensa, not wasm. A WAMR path = still wasm, and
should not be described as native.

## Would x86-64 -> C99 be better?

For an ESP32-S3 first port, **a C99/GNU-C backend is the pragmatic choice**, but
it is not automatically faster or better than LLVM IR everywhere.

### Where it wins

- **Toolchain availability**: `xtensa-esp32s3-elf-gcc` exists; there is no
  mainstream upstream LLVM Xtensa backend to target. Emitting C (prefer gnu99,
  not strict C99) avoids writing an instruction selector.
- **Bring-up**: generated C is inspectable, diffable and debuggable; the x64
  runtime (`x64_runtime.c`) is already C and can be linked unchanged.
- **Portability**: the same C backend can also feed ARM/RISC-V/wasm toolchains,
  giving a second independent path for differential testing.
- **No wasm interpreter**: native target code, like a native backend.

### Where it loses

- **Strict C99 cannot express the DBT shape**: computed goto / indirect block
  dispatch, byte-level guest memory views, unaligned accesses, 64-bit ops on a
  32-bit target, atomics and explicit traps need GNU extensions, `__int128`,
  `volatile`, aliasing-safe unions, or helper calls. "C99" in practice means
  gnu99/C11 with compiler-specific extensions.
- **Performance is not guaranteed**: x64 flags, partial registers, condition
  codes and fixed register mappings are much easier to model in LLVM IR than
  in portable C. C compilers can reorder/optimize aggressively; the generated
  code may need barriers/volatile that hurt hot loops. A C backend often loses
  to the LLVM IR backend on wasm/native x86.
- **Code size and compile time**: one large C translation unit per guest (or
  thousands of functions) can be very slow to compile and can blow up flash;
  GCC on Xtensa is not a fast JIT.
- **Semantics**: signed overflow is UB in C; x64 guest arithmetic needs
  unsigned/wrapping helpers. Exact x86 flag semantics, unaligned loads, and
  self-modifying code traps require careful modeling. C99 has no portable
  computed goto, no atomics (`stdatomic` is C11), and no standard way to force a
  trap/fault.
- **No free process/MMU**: C99 output still needs the software address checks,
  syscall layer and process/COW model. It does not solve the no-MMU problem.

### Recommendation

- Keep **LLVM IR** as the primary backend for wasm32/Node and native x86-64
  differential; it is already tested.
- Add a **C backend from x64lang IR** (`--emit-c`, gnu99/C11) as an alternative
  target for ESP32-S3 (and as a second differential oracle), reusing
  `x64_runtime.c`; do not replace the LLVM path.
- Emit helper calls for flags, 64-bit ops, address checks and traps; keep the
  generated C free of undefined behavior; test with `-O2` and `-Os` on
  `xtensa-esp32s3-elf-gcc`.
- Benchmark C vs LLVM/native on the same static guest before claiming a speedup.
  For S3, C is likely the only practical first backend; for wasm/x86, LLVM IR
  remains the better performer.
