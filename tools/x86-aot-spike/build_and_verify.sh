#!/usr/bin/env bash
# End-to-end verification of the bounded x86_64 -> LLVM IR -> wasm32 spike.
#
# Requirements: gcc, clang 19 + wasm-ld, node >= 18, python3 + capstone,
# and optionally qemu-x86_64.  It never touches the network.
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BUILD=$ROOT/build
CC=${CC:-gcc}
CLANG=${CLANG:-clang}
NODE=${NODE:-node}
PYTHON=${PYTHON:-python3}
QEMU=${QEMU:-qemu-x86_64}
PROBE_BIN=${PROBE_BIN:-}

mkdir -p "$BUILD"

if ! "$PYTHON" -c 'import capstone' 2>/dev/null; then
	echo "error: python capstone module is required" >&2
	echo "  $PYTHON -m pip install --user capstone" >&2
	exit 1
fi

echo "== toolchain =="
"$CC" --version | head -1
"$CLANG" --version | head -1
"$NODE" --version
"$PYTHON" -c 'import capstone; print("capstone", capstone.__version__)'

echo
echo "== build static x86_64 guests =="
"$CC" -O2 -static -nostdlib -no-pie -fno-pic -fno-stack-protector \
	-fno-asynchronous-unwind-tables -fcf-protection=none -mno-red-zone \
	"$ROOT/guest/hello_x86_64.c" -o "$BUILD/hello_x86_64"
"$CC" -nostdlib -static -no-pie -fno-pic -fno-stack-protector \
	-fno-asynchronous-unwind-tables \
	"$ROOT/guest/sumloop_x86_64.S" -o "$BUILD/sumloop_x86_64"
file "$BUILD/hello_x86_64" "$BUILD/sumloop_x86_64" | sed 's/^/  /'

echo
echo "== native / qemu reference =="
"$BUILD/hello_x86_64" > "$BUILD/hello.native.out"
native_loop_rc=0
"$BUILD/sumloop_x86_64" || native_loop_rc=$?
echo "  native hello stdout: $(cat "$BUILD/hello.native.out")"
echo "  native sumloop exit: $native_loop_rc"
if command -v "$QEMU" >/dev/null 2>&1; then
	"$QEMU" "$BUILD/hello_x86_64" > "$BUILD/hello.qemu.out"
	qemu_loop_rc=0
	"$QEMU" "$BUILD/sumloop_x86_64" || qemu_loop_rc=$?
	cmp -s "$BUILD/hello.native.out" "$BUILD/hello.qemu.out"
	echo "  qemu hello stdout matches native; sumloop exit: $qemu_loop_rc"
else
	echo "  qemu-x86_64 not found; skipping reference run"
fi

echo
echo "== lift x86_64 -> LLVM IR -> wasm32 =="
"$PYTHON" "$ROOT/lift_x86_64_to_llvm.py" "$BUILD/hello_x86_64" \
	--out-ll "$BUILD/hello_x86_64.ll" \
	--out-manifest "$BUILD/hello_x86_64.manifest.json"
"$PYTHON" "$ROOT/lift_x86_64_to_llvm.py" "$BUILD/sumloop_x86_64" \
	--out-ll "$BUILD/sumloop_x86_64.ll" \
	--out-manifest "$BUILD/sumloop_x86_64.manifest.json"

for name in hello_x86_64 sumloop_x86_64; do
	"$CLANG" --target=wasm32 -O2 -nostdlib \
		-Wl,--no-entry -Wl,--export=_start -Wl,--export=guest_base \
		-Wl,--export-memory -Wl,--allow-undefined \
		"$BUILD/$name.ll" -o "$BUILD/$name.wasm"
	ls -l "$BUILD/$name.wasm" | sed 's/^/  /'
done

echo
echo "== run lifted wasm in node =="
"$NODE" "$ROOT/run_wasm.mjs" --wasm "$BUILD/hello_x86_64.wasm" \
	--manifest "$BUILD/hello_x86_64.manifest.json" > "$BUILD/hello.wasm.out"
if ! cmp -s "$BUILD/hello.native.out" "$BUILD/hello.wasm.out"; then
	echo "FAIL: wasm hello output differs from native" >&2
	diff -u "$BUILD/hello.native.out" "$BUILD/hello.wasm.out" >&2 || true
	exit 1
fi
echo "  wasm hello stdout: $(cat "$BUILD/hello.wasm.out")"

wasm_loop_rc=0
"$NODE" "$ROOT/run_wasm.mjs" --wasm "$BUILD/sumloop_x86_64.wasm" \
	--manifest "$BUILD/sumloop_x86_64.manifest.json" || wasm_loop_rc=$?
if [ "$wasm_loop_rc" -ne "$native_loop_rc" ]; then
	echo "FAIL: wasm sumloop exit $wasm_loop_rc != native $native_loop_rc" >&2
	exit 1
fi
echo "  wasm sumloop exit: $wasm_loop_rc (matches native)"

echo
echo "== timings =="
"$PYTHON" "$ROOT/bench.py" --root "$ROOT" --node "$NODE" --qemu "$QEMU" \
	$(command -v "$QEMU" >/dev/null 2>&1 || echo --skip-qemu)

echo
echo "== boundedness probe (expected failure) =="
if [ -n "$PROBE_BIN" ]; then
	set +e
	"$PYTHON" "$ROOT/lift_x86_64_to_llvm.py" "$PROBE_BIN" \
		--out-ll "$BUILD/probe.ll" --out-manifest "$BUILD/probe.json" \
		2> "$BUILD/probe.err"
	probe_rc=$?
	set -e
	if [ "$probe_rc" -eq 0 ]; then
		echo "FAIL: lifter unexpectedly accepted $PROBE_BIN" >&2
		exit 1
	fi
	echo "  lifter rejected $(basename "$PROBE_BIN") with exit $probe_rc:"
	sed 's/^/    /' "$BUILD/probe.err"
else
	echo "  PROBE_BIN not set; example:"
	echo "    PROBE_BIN=/path/to/busybox-static $0"
fi

echo
echo "PASS: static x86_64 -> LLVM IR -> wasm32 AOT spike (bounded instruction subset)"
