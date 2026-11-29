#!/usr/bin/env bash
# P5 acceptance: real uya-agent.wasm on the c6os wasm backend, one-shot `hi`.
# The API config is sourced at runtime and exported to node; keys are NEVER
# echoed, logged or written into the repository.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
CONF="$HOME/opencode-suppurt.conf"
if [ -f "$CONF" ]; then
  # shellcheck disable=SC1090
  set -a
  . "$CONF"
  set +a
fi
mkdir -p build/wasm-host
exec node tools/wasm-host/run-agent.mjs "$@"
