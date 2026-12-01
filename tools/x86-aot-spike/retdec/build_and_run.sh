#!/usr/bin/env bash
# Compile the checked-in RetDec v5.0 backend LLVM IR to wasm32 and run it.
#
# hello_nosys.retdec.ll was produced by RetDec v5.0 (build 2022-12-08,
# commit 53e55b4b) from the same no-libc static x86_64 hello as
# ../../guest/hello_x86_64.c:
#
#   retdec-decompiler --silent -o hello_nosys.c hello_nosys
#
# RetDec writes hello_nosys.c, hello_nosys.ll and hello_nosys.bc.  The .ll
# is the decompiler pipeline's backend LLVM IR (high-level, registers
# folded, !insn.addr preserved), not a clang recompile of the generated C
# and not a raw per-instruction IR.
#
# The original IR uses 64-bit pointers; wasm32 needs 32-bit pointers.
# Rewriting p:64:64 -> p:32:32 is sound only because every pointer in this
# tiny program fits below 4 GiB.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BUILD=$ROOT/build
CLANG=${CLANG:-clang}
NODE=${NODE:-node}
mkdir -p "$BUILD"

sed 's|^target datalayout = .*|target datalayout = "e-m:e-p:32:32-i64:64-n32:64-S128"|' \
	"$ROOT/hello_nosys.retdec.ll" > "$BUILD/hello_nosys.wasm32.ll"
grep -q 'p:32:32' "$BUILD/hello_nosys.wasm32.ll"

"$CLANG" --target=wasm32 -O2 -nostdlib \
	-Wl,--no-entry -Wl,--export=_start -Wl,--allow-undefined \
	-Wl,--export-memory \
	"$BUILD/hello_nosys.wasm32.ll" "$ROOT/syscall_shim.ll" \
	-o "$BUILD/hello_nosys.retdec.wasm"

out=$("$NODE" "$ROOT/../run_wasm.mjs" \
	--wasm "$BUILD/hello_nosys.retdec.wasm" \
	--manifest "$ROOT/manifest.json")
expected='hello from statically lifted x86_64'

if [ "$out" = "$expected" ]; then
	echo "PASS: RetDec v5.0 IR -> wasm32 printed: $out"
else
	echo "FAIL: expected [$expected], got [$out]" >&2
	exit 1
fi
