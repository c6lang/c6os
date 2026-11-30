#!/bin/sh
# Build the Alpine image for the wasm tty bundle with a minimal, real-path
# build context.
#
# Why: in this repository `build/` is often a symlink to a shared worktree build
# directory.  Docker's context contains that symlink, not its target, so
# `COPY build/wasm-tty ...` cannot resolve it.  This script copies the assembled
# bundle into build/docker-context (which is gitignored) and builds there.
#
#   bash tools/wasm-bundle/docker-build.sh [tag] [extra docker build args...]
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$DIR/../.." && pwd)
BUNDLE="$ROOT/build/wasm-tty"

if [ "$#" -gt 0 ]; then
  TAG="$1"
  shift
else
  TAG="c6os-wasm-tty"
fi

if [ ! -f "$BUNDLE/README.md" ] || [ ! -f "$BUNDLE/wasm/c6os.wasm" ]; then
  echo "ERROR: $BUNDLE is missing; run: node tools/wasm-bundle/build-bundle.mjs" >&2
  exit 1
fi

CTX="$ROOT/build/docker-context"
rm -rf "$CTX"
mkdir -p "$CTX/build"
cp -a "$BUNDLE" "$CTX/build/wasm-tty"
cp "$DIR/Dockerfile" "$CTX/Dockerfile"

exec docker build "$@" -f "$CTX/Dockerfile" -t "$TAG" "$CTX"