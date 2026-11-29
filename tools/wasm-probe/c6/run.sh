#!/usr/bin/env bash
# P0 feasibility probe: *.c6 -> c6 --emit-llvm -> clang wasm32 -> .wasm -> node.
# Self-contained: writes only under build/wasm-probe/c6/.
# The static-initializer probe is expected to FAIL at link time; that failure is
# recorded here and does not make this script fail.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SRC="$HERE"
OUT="$ROOT/build/wasm-probe/c6"
mkdir -p "$OUT"

C6="${C6:-/home/winger/.local/bin/c6}"
CLANG="${CLANG:-/usr/lib/llvm-19/bin/clang}"
NODE="${NODE:-node}"
C6_B="${C6_B:-$(dirname "$C6")}"

C6FLAGS=(-B "$C6_B" -nostdlib --emit-llvm)
CLANGFLAGS=(--target=wasm32-unknown-unknown -nostdlib -Wl,--no-entry \
            -Wl,--export=main -Wl,--allow-undefined)

emit_ir() { # <source stem>
  "$C6" "${C6FLAGS[@]}" -o "$OUT/$1.ll" "$SRC/$1.c6" >"$OUT/$1.c6.log" 2>&1
}
clean_ir() { # <stem>  -- drop c6c's hardcoded x86-64 module asm trampolines
  grep -v '^module asm ' "$OUT/$1.ll" > "$OUT/$1.clean.ll"
}
link_wasm() { # <stem>
  "$CLANG" "${CLANGFLAGS[@]}" -o "$OUT/$1.wasm" "$OUT/$1.clean.ll" \
    >"$OUT/$1.clang.log" 2>&1
}
run_node() { # <stem>
  "$NODE" "$SRC/run_wasm.js" "$OUT/$1.wasm" | tee "$OUT/$1.node.log"
}
fail() { echo "PROBE-FAIL: $*" >&2; exit 1; }

echo "== [1/4] minimal c6 -> wasm -> node (expect main() == 42) =="
emit_ir min && clean_ir min && link_wasm min \
  || fail "c6/clang failed on min.c6 (see $OUT/*.log)"
echo "x86-64 module asm lines dropped: $(grep -c '^module asm ' "$OUT/min.ll" || true)"
run_node min
grep -q '^magic=0061736d$' "$OUT/min.node.log" || fail "bad wasm magic"
grep -q '^main_return=42$' "$OUT/min.node.log" || fail "main() did not return 42"

echo "== [2/4] function-pointer static initializer (expected rejection) =="
emit_ir fp_init && clean_ir fp_init \
  || fail "c6 failed on fp_init.c6"
echo "IR initializer: $(grep -m1 'ptrtoint (ptr @c6_seven to i64)' "$OUT/fp_init.ll" || echo '(none)')"
if "$CLANG" "${CLANGFLAGS[@]}" -o "$OUT/fp_init.wasm" "$OUT/fp_init.clean.ll" \
    >"$OUT/fp_init.clang.log" 2>&1; then
  echo "RESULT=unexpectedly-linked (recheck toolchain)"
else
  grep -m1 'Unsupported expression in static initializer' "$OUT/fp_init.clang.log" \
    | sed 's/^/clang: /' || true
  if grep -q 'Unsupported expression in static initializer' "$OUT/fp_init.clang.log"; then
    echo "RESULT=rejected-as-expected (non-fatal)"
  else
    echo "RESULT=rejected-for-another-reason (see $OUT/fp_init.clang.log)"
  fi
fi

echo "== [3/4] constructors (@__llvm_init / llvm.global_ctors) =="
emit_ir ctor && clean_ir ctor && link_wasm ctor \
  || fail "c6/clang failed on ctor.c6"
echo "IR @__llvm_init count:        $(grep -c 'define internal void @__llvm_init' "$OUT/ctor.ll" || true)"
echo "IR @llvm.global_ctors count: $(grep -c '@llvm.global_ctors' "$OUT/ctor.ll" || true)"
echo "IR explicit ctor call in main: $(grep -c '%cr0 = call i64 %c0()' "$OUT/ctor.ll" || true)"
run_node ctor
grep -q '^calls_after_instantiate=\[\]$' "$OUT/ctor.node.log" || fail "ctor ran at instantiation"
grep -q '^calls_after_main=\[101,202\]$' "$OUT/ctor.node.log" || fail "ctor did not run before main body"

echo "== [4/4] pointer width (c6 IR is 64-bit, wasm32 target is 32-bit) =="
emit_ir ptrsize && clean_ir ptrsize && link_wasm ptrsize \
  || fail "c6/clang failed on ptrsize.c6"
echo "IR pointer-size store: $(grep -m1 'store i64 8, ptr %s0' "$OUT/ptrsize.ll" || echo '(none)')"
run_node ptrsize
grep -q '^main_return=8$' "$OUT/ptrsize.node.log" || fail "sizeof(void*) != 8 in c6 IR"
echo "wasm32 target rejects ptrtoint(ptr -> i64) -- see step [2/4]; pointers there are i32."

echo "wasm-c6-ok"
