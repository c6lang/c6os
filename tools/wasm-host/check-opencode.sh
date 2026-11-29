#!/usr/bin/env bash
# P4a real-egress check.  The API key lives only in ~/opencode-suppurt.conf;
# it is sourced at runtime and never printed or written into the repo.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
CONF="$HOME/opencode-suppurt.conf"
if [ ! -f "$CONF" ]; then
  echo 'SKIP: no egress (no config file)'
  exit 0
fi
# shellcheck disable=SC1090
set -a
. "$CONF"
set +a
if [ -z "${UYA_AGENT_API_KEY:-}" ] || [ -z "${UYA_AGENT_BASE_URL:-}" ]; then
  echo 'SKIP: no egress (config incomplete)'
  exit 0
fi
mkdir -p build/wasm-host
SRC=tools/wasm-host/guest/net_roundtrip.c
OUT=build/wasm-host/net_roundtrip.wasm
if [ ! -f "$OUT" ] || [ "$SRC" -nt "$OUT" ]; then
  clang --target=wasm32-unknown-unknown -O1 -std=c99 -nostdlib -w \
    -Wl,--no-entry -Wl,--import-undefined -Wl,--export-memory \
    -Wl,--export=main -o "$OUT" "$SRC"
fi
if [ ! -f "$OUT" ]; then
  echo 'SKIP: no egress (guest wasm unavailable)'
  exit 0
fi
exec node tools/wasm-host/check-opencode.mjs
