#!/bin/sh
# SPDX-License-Identifier: MIT
# run.sh -- the M1 (SMP) acceptance test for the x64lang wasm guest runtime.
#
# What is proven here, all of it from the guest side:
#
#   t_clone_basic   clone(CLONE_VM|CLONE_THREAD) makes a task, not a process:
#                   shared memory, own tid, own stack, an exit that spares the
#                   group, and a clear-tid join.  Also the deterministic switch
#                   order, and that it changes with --ncpu (1 vs N).
#   t_mutex         2 tasks x 100000 futex lock/unlock, exact final count.
#   t_exit          exit(60) ends one thread; the group runs on.
#   t_exit_group    exit_group(231) from a thread ends the group (status 5).
#   t_pipe          a read on an empty pipe parks the task; the writer wakes it.
#   t_sched         gettid / set_tid_address / getcpu / get+setaffinity /
#                   robust-list head: N emulated vCPUs visible to the guest.
#   t_tgkill        tgkill(234) runs the handler on the named task.
#   t_sigfatal      a fatal thread-directed signal is a group death (143).
#   t_idle          nanosleep with nothing runnable sleeps; the host does not
#                   spin (idle_ns vs process CPU time).
#   t_bench         create/join, futex round trip, switch cost, throughput.
#   layout          the %x64.state / SmpRegs 592-byte contract (native).
#
# usage:
#   tests/smp/run.sh                 # build the patched runtime in $WORK and run
#   X64LANG=<lifter> X64LANG_RT=<x64lang tree> WORK=<dir> tests/smp/run.sh
#
# The runtime patch (tools/x64lang/patches/smp-threads.patch) is applied to a
# *copy* of the runtime sources under $WORK/src, so the tree in X64LANG_RT is
# never modified.  The patch is against the signal-engine tree (the one the
# shipped guest wasm is built from): X64LANG_RT must carry X64_SIG_ENGINE, and
# /tmp/sig-verify/base/x64lang (argv-env + signal-engine + mremap + sendmsg +
# socket-names) is the reference.  See docs/x64lang-smp.md 8.
set -u

HERE=$(CDPATH= cd "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd "$HERE/../../../.." && pwd)
X64LANG=${X64LANG:-/tmp/x64lang-final/x64lang/build/x64lang}
X64LANG_RT=${X64LANG_RT:-/tmp/sig-verify/base/x64lang}
WORK=${WORK:-$REPO/build/smp}
CLANG=${CLANG:-clang}
NODE=${NODE:-node}
WASMOPT=${WASM_OPT:-wasm-opt}
PATCH=$REPO/tools/x64lang/patches/smp-threads.patch
FAILED=0

ok()  { printf 'ok: %s\n' "$*"; }
bad() { printf 'FAIL: %s\n' "$*"; FAILED=1; }

if [ ! -x "$X64LANG" ]; then
	echo "run.sh: no lifter at $X64LANG (set X64LANG=...)" >&2
	exit 4
fi
if [ ! -f "$X64LANG_RT/wasm/x64_runtime.c" ]; then
	echo "run.sh: no runtime at $X64LANG_RT/wasm/x64_runtime.c" >&2
	exit 4
fi

# ------------------------------------------------------------ runtime source
mkdir -p "$WORK/src/x64lang/wasm"
cp "$X64LANG_RT/wasm/x64_runtime.c" "$WORK/src/x64lang/wasm/x64_runtime.c"
if grep -q X64_SMP "$WORK/src/x64lang/wasm/x64_runtime.c"; then
	ok "runtime already carries the SMP block"
else
	if [ -f "$PATCH" ]; then
		( cd "$WORK/src" && patch -p1 -s < "$PATCH" ) || {
			echo "run.sh: cannot apply $PATCH" >&2
			exit 4
		}
		ok "applied $(basename "$PATCH")"
	else
		echo "run.sh: $X64LANG_RT/wasm/x64_runtime.c has no SMP support and $PATCH is missing" >&2
		echo "run.sh: the patch is against a signal-engine tree (docs/x64lang-smp.md 8)" >&2
		exit 4
	fi
fi
RT=$WORK/src/x64lang/wasm/x64_runtime.c

# ------------------------------------------------------------------- building
# The lifted IR is target independent; the wasm32 link is the same one-shot
# clang line tests/signal-engine/run-wasm.sh uses, plus -DX64_SMP=1, plus the
# post-link asyncify pass that turns the switch import into a real unwind.
build_wasm() { # $1 = guest basename, $2 = extra runtime defines, $3 = extra
	      #      guest (C) defines
	name=$1
	extra=${2:-}
	gextra=${3:-}
	$CLANG -O2 -static -no-pie -nostdlib -fno-builtin -fno-stack-protector \
		-Wl,-e,_start -Wl,--build-id=none $gextra \
		"$HERE/$name.c" "$HERE/smp_clone.S" -o "$WORK/$name.elf" || return 1
	"$X64LANG" --lift-all "$WORK/$name.elf" -o "$WORK/$name.ll" --stats \
		> "$WORK/$name.lift.log" 2>&1 || return 1
	$CLANG --target=wasm32 -Oz -Wno-override-module -nostdlib \
		-Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
		-Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
		-DX64_ENABLE_FORK=1 -DX64_SMP=1 $extra \
		"$WORK/$name.ll" "$RT" -o "$WORK/$name.link.wasm" || return 1
	"$WASMOPT" -O2 --asyncify \
		"--pass-arg=asyncify-imports@env.__x64_host_switch" \
		"$WORK/$name.link.wasm" -o "$WORK/$name.wasm" || return 1
	return 0
}

# -------------------------------------------------------------------- running
# expect <guest> <want-exit> <grep-for> [extra host args...]
expect() {
	guest=$1; want=$2; wantline=$3; shift 3
	log=$WORK/$guest.log
	"$NODE" "$HERE/host.mjs" "$WORK/$guest.wasm" --expect-exit "$want" "$@" \
		> "$log" 2>&1
	rc=$?
	# the host exits with the guest's status; 100 is its own "expectation
	# mismatch" code and 111 a detected deadlock
	if [ "$rc" -eq 100 ] || [ "$rc" -eq 111 ]; then
		bad "$guest (host rc=$rc, wanted $want)"
		sed 's/^/    /' "$log"
		return 1
	fi
	if [ -n "$wantline" ] && ! grep -q "$wantline" "$log"; then
		bad "$guest: no '$wantline' in the output"
		sed 's/^/    /' "$log"
		return 1
	fi
	ok "$guest"
	return 0
}

wc_line() { wc -l < "$1" | tr -d ' '; }

# guest 1: tasks, deterministic order, and the vCPU count
for t in t_clone_basic t_mutex t_exit t_pipe t_sched t_tgkill t_bench; do
	build_wasm "$t" || bad "$t: wasm build"
done
build_wasm t_exit_group || bad "t_exit_group: wasm build"
build_wasm t_sigfatal || bad "t_sigfatal: wasm build"
build_wasm t_idle || bad "t_idle: wasm build"

expect t_clone_basic 0 'PASS t_clone_basic' --ncpu 4
grep -q 'events=CPcpx' "$WORK/t_clone_basic.log" &&
	ok "t_clone_basic: 4 vCPUs, child first (events=CPcpx)" ||
	bad "t_clone_basic: expected events=CPcpx"

expect t_clone_basic 0 'PASS t_clone_basic' --ncpu 1
grep -q 'events=PpCcx' "$WORK/t_clone_basic.log" &&
	ok "t_clone_basic: --ncpu 1 changes the order (events=PpCcx)" ||
	bad "t_clone_basic: expected events=PpCcx with --ncpu 1"

expect t_mutex 0 'PASS t_mutex' --ncpu 2
expect t_exit 0 'PASS t_exit' --ncpu 4
expect t_pipe 0 'PASS t_pipe' --ncpu 2
expect t_sched 0 'PASS t_sched' --ncpu 4
grep -q '^ncpu=4$' "$WORK/t_sched.log" &&
	ok "t_sched: sched_getaffinity reports 4 online vCPUs" ||
	bad "t_sched: expected ncpu=4"
expect t_tgkill 0 'PASS t_tgkill' --ncpu 2

# exit_group: status 5 and the main task never got to print
expect t_exit_group 5 '' --ncpu 2 &&
	{ grep -q NOTREACHED "$WORK/t_exit_group.log" &&
		bad "t_exit_group: the main task survived exit_group" ||
		ok "t_exit_group: the group died, status 5"; }

# a fatal thread-directed signal: group death, status 143
expect t_sigfatal 143 '' --ncpu 2 &&
	{ grep -q NOTREACHED "$WORK/t_sigfatal.log" &&
		bad "t_sigfatal: the main task survived SIGTERM" ||
		ok "t_sigfatal: SIGTERM killed the group, status 143"; }

# one sleeping task: the host must sleep, not spin
expect t_idle 0 'PASS t_idle' --ncpu 4 --stats
IDLE_NS=$(sed -n 's/.*"idle_ns":\([0-9]*\).*/\1/p' "$WORK/t_idle.log")
CPU_US=$(sed -n 's/.*"cpu_user_us":\([0-9]*\).*/\1/p' "$WORK/t_idle.log")
if [ -n "$IDLE_NS" ] && [ "$IDLE_NS" -ge 350000000 ]; then
	ok "t_idle: the host slept ${IDLE_NS}ns instead of spinning"
else
	bad "t_idle: idle_ns=${IDLE_NS:-?} (wanted >= 350000000)"
fi
if [ -n "$CPU_US" ] && [ "$CPU_US" -lt 200000 ]; then
	ok "t_idle: process CPU ${CPU_US}us for a 400ms sleep"
else
	bad "t_idle: process CPU ${CPU_US:-?}us (wanted < 200000)"
fi

# numbers
if expect t_bench 0 'PASS t_bench' --ncpu 4 --stats; then
	grep '^BENCH ' "$WORK/t_bench.log" | sed 's/^/    /'
	grep -q 'counter_total=400000' "$WORK/t_bench.log" &&
		ok "t_bench: 2 tasks x 200000 increments, none lost" ||
		bad "t_bench: counter_total"
fi

# the preemption budget: the same guest with and without it
build_wasm t_preempt "-DX64_SMP_PREEMPT=1 -DX64_SMP_PREEMPT_STRIDE=16 -DX64_SMP_SLICE_NS=200000ULL" \
	"-DSMP_EXPECT_PREEMPT=1" &&
	expect t_preempt 0 'the budget interleaved the two loops' --ncpu 2 &&
	sed -n 's/^/    budget: /p' "$WORK/t_preempt.log"
build_wasm t_preempt "" "" &&
	expect t_preempt 0 'the loops cannot overlap' --ncpu 2 &&
	sed -n 's/^/    no budget: /p' "$WORK/t_preempt.log"

# native layout check
$CLANG -O1 -o "$WORK/layout" "$HERE/layout.c" &&
	"$WORK/layout" > "$WORK/layout.log" 2>&1 &&
	ok "layout" || { bad "layout"; sed 's/^/    /' "$WORK/layout.log" 2>/dev/null; }

if [ "$FAILED" -ne 0 ]; then
	echo
	echo "FAIL: smp (M1)"
	exit 1
fi
echo
echo "PASS: smp (M1)"
exit 0
