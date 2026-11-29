#!/usr/bin/env bash
# P1b feasibility probe: FULL uya-agent (196 Uya sources, single TU) -> C99 ->
# clang wasm32 -> node.  All outputs stay under build/wasm-probe/uya-full/.
# Contract: always exit 0; last line is wasm-uya-full-ok or wasm-uya-full-partial.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
BUILD="$ROOT/build/wasm-probe/uya-full"
AGENT="${AGENT:-/home/winger/uya-agent}"
LAUNCHER="$AGENT/uya/bin/uya"
SYS_UYA="${UYA:-/home/winger/uya/uya/bin/uya}"
CLANG="${CC:-clang}"
NODE="${NODE:-node}"
LOG="$BUILD/run.log"
FAILFILE="$BUILD/FAILURE.txt"
FINDINGS="$HERE/FINDINGS.md"
FINAL="wasm-uya-full-partial"
trap 'printf "%s\n" "$FINAL"' EXIT

mkdir -p "$BUILD/logs" "$BUILD/fakeinc"
: > "$LOG"
rm -f "$FAILFILE"

say() { printf '%s\n' "$*" | tee -a "$LOG"; }
run() { say "+ $*"; "$@" >>"$LOG" 2>&1; }
fail() {
    say "PARTIAL: $*"
    printf '%s\n' "$*" > "$FAILFILE"
    python3 "$HERE/categorize.py" "$FINDINGS" "$BUILD/logs/"*.log >/dev/null 2>&1 || true
    exit 0
}
categorise() {
    python3 "$HERE/categorize.py" "$FINDINGS" "$BUILD/logs/"*.log | tee -a "$LOG"
}

say "== uya-full: single-TU C99 -> wasm32 -> node =="
command -v "$CLANG" >/dev/null 2>&1 || fail "clang not found: $CLANG"
command -v "$NODE" >/dev/null 2>&1 || fail "node not found: $NODE"
command -v make >/dev/null 2>&1 || fail "make not found (needed for print-src)"

# The source list has a meaningful dependency order; take it from the Makefile.
SRC_LINE="$(make -s -C "$AGENT" print-src)" || fail "cannot read SRC from $AGENT/Makefile"
SRCS=()
for f in $SRC_LINE; do SRCS+=("$AGENT/$f"); done
say "sources: ${#SRCS[@]} .uya files"
printf '%s\n' "${SRCS[@]}" > "$BUILD/sources.txt"

run python3 "$HERE/make_fakeinc.py" "$BUILD/fakeinc" || fail "fakeinc generation failed"
[ -f "$BUILD/agent_libc_protos.h" ] || fail "agent libc prototypes not copied"

# 1. Uya -> one C99 TU.  Try the agent's pinned launcher first (its stdlib is
# the one the sources were written against), then progressively looser
# fallback variants with the system compiler.
GEN_OK=0
if [ "${FORCE_GEN:-0}" != "1" ] && [ -f "$BUILD/agent.gen.c" ] && \
   [ "$(stat -c %s "$BUILD/agent.gen.c" 2>/dev/null || echo 0)" -gt 1000000 ]; then
    say "gen: reuse cached $(stat -c %s "$BUILD/agent.gen.c")-byte C"
    GEN_OK=1
fi

gen_attempt() {
    local tag="$1" compiler="$2" ostarget="$3"
    shift 3
    local l="$BUILD/logs/gen.$tag.log"
    say "+ gen[$tag]: $compiler TARGET_OS=$ostarget $*"
    rm -f "$BUILD/agent.gen.c"
    ( time env TARGET_OS="$ostarget" TARGET_ARCH=x86_64 \
          TARGET_TRIPLE=x86_64-windows-gnu \
          "$compiler" build --no-split-c --c99 "$@" "${SRCS[@]}" \
          -o "$BUILD/agent.gen.c" ) > "$l" 2>&1
    local rc=$?
    local sz=0
    [ -f "$BUILD/agent.gen.c" ] && sz="$(stat -c %s "$BUILD/agent.gen.c")"
    say "gen[$tag]: rc=$rc size=$sz"
    if [ "$rc" -eq 0 ] && [ "$sz" -gt 1000000 ]; then return 0; fi
    tail -5 "$l" | tee -a "$LOG"
    return 1
}

if [ "$GEN_OK" -eq 0 ]; then
    if [ -x "$LAUNCHER" ]; then
        gen_attempt pinned-windows "$LAUNCHER" windows && GEN_OK=1
        [ "$GEN_OK" -eq 1 ] || gen_attempt pinned-unknown "$LAUNCHER" unknown && GEN_OK=1
    fi
    if [ "$GEN_OK" -eq 0 ] && [ -x "$SYS_UYA" ]; then
        gen_attempt sys-loose "$SYS_UYA" windows \
            --no-safety-proof --no-strict-div --no-strict-overflow && GEN_OK=1
        if [ "$GEN_OK" -eq 0 ] && [ -x "$(dirname "$SYS_UYA")/uya-hosted" ]; then
            gen_attempt hosted-loose "$(dirname "$SYS_UYA")/uya-hosted" windows \
                --no-safety-proof --no-strict-div --no-strict-overflow && GEN_OK=1
        fi
    fi
fi
[ "$GEN_OK" -eq 1 ] || fail "Uya C99 codegen failed for full SRC (see build/wasm-probe/uya-full/logs/gen.*.log)"

# 2. Patch generated C (headers, Win32 bridge, single-TU fixes).
run python3 "$HERE/preprocess.py" "$BUILD/agent.gen.c" "$BUILD/agent.wasm.c" \
    || fail "preprocess failed"
WASM_C_SIZE="$(stat -c %s "$BUILD/agent.wasm.c")"
say "generated C: $WASM_C_SIZE bytes"

# 3. Compile.  -w hides codegen warnings; real errors are collected verbatim.
CCLOG="$BUILD/logs/cc.log"
say "+ clang wasm32 compile (log $CCLOG)"
timeout 1800 "$CLANG" --target=wasm32-unknown-unknown -std=c99 -O0 \
    -fno-builtin -w -ferror-limit=150 -nostdlib \
    -I"$BUILD/fakeinc" -include "$HERE/shim.c" \
    -include "$BUILD/agent_libc_protos.h" \
    -c "$BUILD/agent.wasm.c" -o "$BUILD/agent.o" > "$CCLOG" 2>&1
CC_RC=$?
say "clang rc=$CC_RC, errors=$(grep -c 'error:' "$CCLOG" || true)"
if [ "$CC_RC" -ne 0 ]; then
    grep -m 20 'error:' "$CCLOG" | tee -a "$LOG" || true
    categorise
    fail "clang wasm32 compile failed (see $CCLOG)"
fi

# 4. Link.  The agent exports plain `main()` (no argc/argv), unlike P1's
# runtime entry; try both explicit exports, then --export-all as a last resort.
LINK_OK=0
link_attempt() {
    local tag="$1"; shift
    local l="$BUILD/logs/link.$tag.log"
    say "+ link[$tag]: $*"
    timeout 600 "$CLANG" --target=wasm32-unknown-unknown -nostdlib "$@" \
        -Wl,--import-undefined -Wl,--allow-undefined \
        "$BUILD/agent.o" -o "$BUILD/agent.wasm" > "$l" 2>&1
    local rc=$?
    say "link[$tag]: rc=$rc"
    [ "$rc" -eq 0 ] && return 0
    tail -8 "$l" | tee -a "$LOG"
    return 1
}
link_attempt both -Wl,--no-entry -Wl,--export=main \
    -Wl,--export=__main_argc_argv -Wl,--export-memory && LINK_OK=1
[ "$LINK_OK" -eq 1 ] || link_attempt main -Wl,--no-entry \
    -Wl,--export=main -Wl,--export-memory && LINK_OK=1
[ "$LINK_OK" -eq 1 ] || link_attempt all -Wl,--no-entry \
    -Wl,--export-all -Wl,--export-memory && LINK_OK=1
[ "$LINK_OK" -eq 1 ] || { categorise; fail "wasm link failed (see $BUILD/logs/link.*.log)"; }

python3 - "$BUILD/agent.wasm" <<'PY' || fail "bad wasm magic"
import sys
b = open(sys.argv[1], 'rb').read(4)
sys.exit(0 if b == b'\x00asm' else 1)
PY
say "wasm: $(stat -c %s "$BUILD/agent.wasm") bytes"

# 5. Instantiate in node: magic/export table, then stop at first syscall.
NODELOG="$BUILD/logs/node.log"
set +e
timeout 300 "$NODE" "$HERE/harness.mjs" "$BUILD/agent.wasm" 2>&1 | tee "$NODELOG" | tee -a "$LOG"
NODE_RC=${PIPESTATUS[0]}
if [ "$NODE_RC" -ne 0 ] || ! grep -q '^wasm-uya-full-ok$' "$NODELOG"; then
    categorise
    fail "node harness did not reach first syscall (rc=$NODE_RC)"
fi

categorise
FINAL="wasm-uya-full-ok"
: # trap prints the final sentinel as the last line
