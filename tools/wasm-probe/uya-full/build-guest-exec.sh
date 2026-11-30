#!/usr/bin/env bash
# PROTOTYPE ONLY: build the guest-exec patched full-agent wasm.
#
# Reuses the already-generated single-TU C (build/wasm-probe/uya-full/
# agent.wasm.c), rewrites sh_run_foreground() to call env.uya_guest_exec via
# guest-exec-patch.py, and compiles it with the same clang flags as run.sh.
# The default artifact (agent.wasm) is never read or written here.
#
# Outputs:
#   build/wasm-probe/uya-full/agent.guest-exec.c
#   build/wasm-probe/uya-full/agent.guest-exec.o
#   build/wasm-probe/uya-full/agent-guest-exec.wasm
#
# Last line on success: wasm-uya-agent-guest-exec-ok
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
BUILD="$ROOT/build/wasm-probe/uya-full"
CC="${CC:-clang}"
NODE="${NODE:-node}"

PRISTINE="$BUILD/agent.wasm.c"
PATCHED="$BUILD/agent.guest-exec.c"
OBJ="$BUILD/agent.guest-exec.o"
OUT="$BUILD/agent-guest-exec.wasm"
LOGS="$BUILD/logs"

command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 not found" >&2; exit 1; }
command -v "$CC" >/dev/null 2>&1 || { echo "FAIL: clang not found: $CC" >&2; exit 1; }
command -v "$NODE" >/dev/null 2>&1 || { echo "FAIL: node not found: $NODE" >&2; exit 1; }
[ -f "$PRISTINE" ] || { echo "FAIL: missing $PRISTINE (run run.sh first)" >&2; exit 1; }
[ -f "$BUILD/agent_libc_protos.h" ] || { echo "FAIL: missing agent_libc_protos.h" >&2; exit 1; }
[ -d "$BUILD/fakeinc" ] || { echo "FAIL: missing fakeinc/" >&2; exit 1; }

mkdir -p "$LOGS"

echo "== guest-exec patch =="
python3 "$HERE/guest-exec-patch.py" "$PRISTINE" "$PATCHED"

echo "== clang wasm32 compile (guest-exec) =="
timeout 1800 "$CC" --target=wasm32-unknown-unknown -std=c99 -O0 \
    -fno-builtin -w -ferror-limit=150 -nostdlib \
    -I"$BUILD/fakeinc" -include "$HERE/shim.c" \
    -include "$BUILD/agent_libc_protos.h" \
    -c "$PATCHED" -o "$OBJ" >"$LOGS/cc.guest-exec.log" 2>&1 || {
        echo "FAIL: clang compile failed; last errors:" >&2
        grep -m 20 'error:' "$LOGS/cc.guest-exec.log" >&2 || tail -20 "$LOGS/cc.guest-exec.log" >&2
        exit 1
    }

echo "== link (guest-exec) =="
link_attempt() {
    local tag="$1"; shift
    local log="$LOGS/link.guest-exec.$tag.log"
    echo "+ link[$tag]"
    if timeout 600 "$CC" --target=wasm32-unknown-unknown -nostdlib "$@" \
        -Wl,--import-undefined -Wl,--allow-undefined \
        "$OBJ" -o "$OUT" >"$log" 2>&1; then
        return 0
    fi
    tail -8 "$log" >&2 || true
    return 1
}

if ! link_attempt both -Wl,--no-entry -Wl,--export=main \
        -Wl,--export=__main_argc_argv -Wl,--export-memory; then
    if ! link_attempt only-entry -Wl,--no-entry \
            -Wl,--export=__main_argc_argv -Wl,--export-memory; then
        link_attempt all -Wl,--no-entry -Wl,--export-all -Wl,--export-memory \
            || { echo "FAIL: wasm link failed" >&2; exit 1; }
    fi
fi

echo "== verify imports =="
"$NODE" - "$OUT" <<'JS'
const fs = require('node:fs');
const file = process.argv[2];
const mod = new WebAssembly.Module(fs.readFileSync(file));
const imports = WebAssembly.Module.imports(mod).map((i) => i.module + '.' + i.name);
const exports = WebAssembly.Module.exports(mod).map((e) => e.name);
if (!imports.includes('env.uya_guest_exec')) {
  console.error('FAIL: env.uya_guest_exec missing from imports: ' + imports.join(','));
  process.exit(1);
}
if (!exports.includes('memory') || !exports.includes('__main_argc_argv')) {
  console.error('FAIL: expected memory + __main_argc_argv exports, got ' + exports.join(','));
  process.exit(1);
}
console.log('imports=' + imports.join(','));
console.log('exports=' + exports.join(','));
JS

echo "built: $OUT ($(stat -c %s "$OUT") bytes)"
echo "wasm-uya-agent-guest-exec-ok"
