#!/bin/sh
# build-fixtures.sh -- build the preemption fixtures in both modes.
#
#   ./build-fixtures.sh              # every fixture
#   ./build-fixtures.sh spinners rep # a subset
#
# Each fixture is compiled to a static ELF (gcc -nostdlib), then lifted twice:
#
#   <f>-base.wasm      the artifact today's builds produce: nested wasm frames,
#                      no preemption points, no scheduler
#   <f>-preempt.wasm   flat call stack + preemption points + the scheduler core
#
# The guest addresses the harness needs (a task entry, the watched cell) are
# printed at the end; they come from nm and only move when a fixture source
# changes, so the README records them too.
#
# TREE defaults to the repository root; BWS and CC override the build script
# and the C compiler.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
# The x64lang source tree is not vendored in this repository: point X64LANG at
# a checkout with patches/flat-call-stack.patch and patches/preempt-sched.patch
# applied and ./build.sh run.
X64LANG=${X64LANG:-}
if [ -z "$X64LANG" ] && [ ! -x "$HERE/x64lang/scripts/build-wasm.sh" ]; then
    echo "build-fixtures.sh: set X64LANG=/path/to/patched/x64lang" >&2
    exit 2
fi
X64LANG=${X64LANG:-$HERE/x64lang}
BWS=${BWS:-$X64LANG/scripts/build-wasm.sh}
FX=${FX:-$HERE/fx}
CC=${CC:-gcc}
CFLAGS="-nostdlib -static -no-pie -O2 -fno-asynchronous-unwind-tables
        -fno-stack-protector -fcf-protection=none -fno-pic -Wl,-e,_start
        -Wl,--build-id=none"
cd "$FX"

for f in ${*:-spinners alarm rep num calls straight}; do
    if [ -f "$f.c" ]; then
        $CC $CFLAGS -o "$f.elf" "$f.c"
    else
        $CC -nostdlib -static -no-pie -fno-pic -Wl,-e,_start \
            -Wl,--build-id=none -o "$f.elf" "$f.S"
    fi
    # --lift-all: a preemptive task entry is only dispatchable if it was
    # lifted, and a counter only the harness reads is not reachable from the
    # ELF entry, so a reachability-based lift leaves it out.
    $BWS "$f.elf" "$f-base.wasm" --lift-all --linux-abi >/dev/null
    $BWS "$f.elf" "$f-preempt.wasm" --lift-all --preempt --linux-abi >/dev/null
    printf '== %-10s base %6s bytes   preempt %6s bytes\n' "$f" \
        "$(stat -c%s "$f-base.wasm")" "$(stat -c%s "$f-preempt.wasm")"
done
# The wall-clock refinement is a distinct artifact (its check is emitted only
# when the lifter is told to), so the alarm has a third build.
if [ -f alarm.elf ]; then
    $BWS alarm.elf alarm-wall.wasm --lift-all --preempt --preempt-wall 64 \
        --linux-abi >/dev/null
fi

echo "== guest addresses (task entry / watched cell)"
for f in spinners rep alarm straight; do
    [ -f "$f.elf" ] || continue
    nm -n "$f.elf" | grep -E ' (spinB|countA|countB|spin_c|sum|handler|sigs|ticks|spin_other|acc_straight)$' \
        | sed "s/^/   $f /"
done