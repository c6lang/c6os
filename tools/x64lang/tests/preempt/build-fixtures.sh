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
# a checkout with patches/softmmu-ceiling-windows.patch,
# patches/flat-call-stack.patch and patches/preempt-sched.patch applied (in that
# order) and ./build.sh run.
X64LANG=${X64LANG:-}
if [ -z "$X64LANG" ] && [ ! -x "$HERE/x64lang/scripts/build-wasm.sh" ]; then
    echo "build-fixtures.sh: set X64LANG=/path/to/patched/x64lang" >&2
    exit 2
fi
X64LANG=${X64LANG:-$HERE/x64lang}
BWS=${BWS:-$X64LANG/scripts/build-wasm.sh}
FX=${FX:-$HERE/fx}
CC=${CC:-gcc}
cd "$FX"

for f in ${*:-spinners alarm rep num calls straight}; do
    # rep.c and alarm.c are compiled at -O1: at -O2 rep calls memset (not
    # linked, -nostdlib) and alarm uses an aligned SSE store that hits a
    # pre-existing lifter limit. The other fixtures want -O2 (the loop shapes
    # the measurements are about). deep.c must not be -O2 either: gcc rewrites
    # `1 + rec(n - 1)` into a loop with an accumulator, which turns the whole
    # recursion into `return n` and makes the depth fixture meaningless.
    case "$f" in
    rep|alarm|deep) OPT=-O1 ;;
    *) OPT=-O2 ;;
    esac
    CFLAGS="-nostdlib -static -no-pie $OPT -fno-asynchronous-unwind-tables
            -fno-stack-protector -fcf-protection=none -fno-pic -Wl,-e,_start
            -Wl,--build-id=none"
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
# The mid-block point is a lifter knob, so the straight-line fixture ships one
# artifact per K (docs/x64lang-preemption.md section 6.2): the default 256 (in
# straight-preempt.wasm above), K = 0 (loop back edges only -- the whole block
# is one slice) and K = 64 (the code-size comparison).
if [ -f straight.elf ]; then
    $BWS straight.elf straight-b0.wasm --lift-all --preempt --preempt-block 0 \
        --linux-abi >/dev/null
    $BWS straight.elf straight-b64.wasm --lift-all --preempt --preempt-block 64 \
        --linux-abi >/dev/null
fi
# Deep recursion vs the per-task return-stack slice (section 6.2): one depth
# that fits (60000 < 65536, exit 0) and one that must trap reason 9 instead of
# overwriting the next task's frames. Only the preempt build has a return
# stack, so these are preempt-only artifacts.
DCFLAGS="-nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables
         -fno-stack-protector -fcf-protection=none -fno-pic -Wl,-e,_start
         -Wl,--build-id=none"
for spec in "deep60 60000" "deep200 200000"; do
    name=${spec% *}
    depth=${spec#* }
    [ -f deep.c ] || continue
    $CC $DCFLAGS -DDEPTH=$depth -o "$name.elf" deep.c
    $BWS "$name.elf" "$name-preempt.wasm" --lift-all --preempt --linux-abi >/dev/null
    printf '== %-10s preempt %6s bytes   (DEPTH=%s)\n' "$name" \
        "$(stat -c%s "$name-preempt.wasm")" "$depth"
done

echo "== guest addresses (task entry / watched cell)"
for f in spinners rep alarm straight; do
    [ -f "$f.elf" ] || continue
    nm -n "$f.elf" | grep -E ' (spinB|countA|countB|spin_c|sum|handler|sigs|ticks|spin_other|acc_straight)$' \
        | sed "s/^/   $f /"
done