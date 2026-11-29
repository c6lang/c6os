#!/usr/bin/env bash
# P4a acceptance: mock HTTP gateway + minimal wasm guest through the shim.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
mkdir -p build/wasm-host
SRC=tools/wasm-host/guest/net_roundtrip.c
OUT=build/wasm-host/net_roundtrip.wasm
if [ ! -f "$OUT" ] || [ "$SRC" -nt "$OUT" ]; then
  clang --target=wasm32-unknown-unknown -O1 -std=c99 -nostdlib -w \
    -Wl,--no-entry -Wl,--import-undefined -Wl,--export-memory \
    -Wl,--export=main -o "$OUT" "$SRC"
  echo "built: $OUT"
fi
node tools/wasm-host/run.mjs "$@"
