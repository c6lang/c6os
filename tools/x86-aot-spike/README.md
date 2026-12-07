# tools/x86-aot-spike

Bounded feasibility spike for **static x86_64 -> LLVM IR -> wasm32 AOT**.
It does not try to run Alpine packages.  The analysis and measured results
are in [`../../docs/archive/x86-to-wasm-aot-feasibility.md`](../../docs/archive/x86-to-wasm-aot-feasibility.md).

Two independent paths are checked in:

1. `retdec/` — a real third-party lifter path.  RetDec v5.0 decompiled a
   no-libc static x86_64 hello to C and backend LLVM IR; `build_and_run.sh`
   rewrites the 64-bit data layout to wasm32, compiles the IR with LLVM 19,
   supplies a tiny `__asm_syscall` shim, and runs the module in Node.
2. `lift_x86_64_to_llvm.py` — a deliberately small hand-written lifter for
   the exact instruction subset in `guest/`.  It turns a static `_start`
   into LLVM IR (`mov/lea/add/sub/inc/dec/xor/and/or/cmp/test`, direct
   `jcc/jmp`, `syscall`, `ret`), embeds the guest PT_LOAD window as a global
   byte array, and imports one host `syscall` function.  It is not a general
   binary translator: calls, PIE/relocations, SSE/x87, TLS, indexed or
   register-indirect memory operands, indirect jumps and self-modifying code
   are hard errors.

## Run

```sh
# capstone is the only non-standard Python dependency
python3 -m pip install --user capstone
./build_and_verify.sh

# optional boundary probe on a real static utility
PROBE_BIN=/path/to/busybox-static ./build_and_verify.sh

# RetDec path (no RetDec installation needed; artifacts are checked in)
./retdec/build_and_run.sh
```

Requires gcc, clang 19 + wasm-ld, Node >= 18, Python 3 + capstone; qemu is
optional but used for the reference timings.

## Files

| path | purpose |
|---|---|
| `guest/hello_x86_64.c` | no-libc static hello, raw `write`/`exit` syscalls |
| `guest/sumloop_x86_64.S` | 100M-iteration runtime probe; trip count and accumulator live in `.data` |
| `lift_x86_64_to_llvm.py` | bounded x86_64 -> LLVM IR lifter |
| `run_wasm.mjs` | Node host: `write`/`exit`/`brk` shim + guest-address mapping |
| `bench.py` | native / qemu / wasm timings and exit-code checks |
| `build_and_verify.sh` | end-to-end build, lift, run, compare, time |
| `retdec/` | RetDec v5.0 artifacts, syscall shim, wasm build/run script |

`build/` is ignored by the repository's `build/` rule.

## Scope notes

* Guest memory accesses are emitted as `load volatile`/`store volatile`.
  Without that, LLVM constant-folded the entire 100M-iteration arithmetic
  loop into the closed-form `n(n+1)/2` at `-O2`; the wasm "benchmark" then
  ran in 0.09 ms and measured nothing.
* Guest addresses must fit below 4 GiB.  The 32-bit address-space narrowing
  is the central x86_64 -> wasm32 caveat; a general implementation needs
  wasm64/memory64 or an explicit sandbox/mapping layer.
* Syscalls are only an ABI shim, not recovered semantics.  The RetDec path
  makes the gap visible: RetDec models `syscall` as `__asm_syscall(rdi, rsi,
  rdx)` and drops the number in `rax` (probed with three tiny binaries; see
  the main document).
