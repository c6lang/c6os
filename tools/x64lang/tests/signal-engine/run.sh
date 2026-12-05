#!/bin/sh
# SPDX-License-Identifier: MIT
# run.sh -- native signal-engine test.
#
# Builds two real x86-64 static guests (raw syscalls, no libc), lifts them with
# the x64lang lifter, links them with the *patched* runtime as the native
# differential reference (X64_SIG_ENGINE=1) and checks the delivery engine:
#
#   t_sig          ignore, handler+SA_RESTORER, runtime trampoline, blocked
#                  mask, explicit rt_sigreturn, SIG_DFL termination (130)
#   t_sig_restart  -EINTR without SA_RESTART, restart with it, and a host call
#                  that reports -EINTR itself
#
# usage: X64LANG=<lifter> X64LANG_RT=<runtime dir> tests/signal-engine/run.sh
#   X64LANG     default /tmp/x64lang-final/x64lang/build/x64lang
#   X64LANG_RT  default /tmp/argv-env/x64lang   (the tree the patch applies to)
#   WORK        default build/sig-engine
# Last line: PASS: signal engine (native).
set -u

HERE=$(CDPATH= cd "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd "$HERE/../../../.." && pwd)
X64LANG=${X64LANG:-/tmp/x64lang-final/x64lang/build/x64lang}
X64LANG_RT=${X64LANG_RT:-/tmp/argv-env/x64lang}
WORK=${WORK:-$REPO/build/sig-engine}
CLANG=${CLANG:-clang}
FAILED=0

ok()  { printf 'ok: %s\n' "$*"; }
bad() { printf 'FAIL: %s\n' "$*"; FAILED=1; }

if [ ! -x "$X64LANG" ]; then
	echo "run.sh: no lifter at $X64LANG (set X64LANG=...)" >&2
	exit 4
fi
if [ ! -f "$X64LANG_RT/wasm/x64_runtime.c" ]; then
	echo "run.sh: no runtime at $X64LANG_RT/wasm/x64_runtime.c (set X64LANG_RT=...)" >&2
	exit 4
fi

mkdir -p "$WORK"

# 0. The %x64.state member offsets the engine mirrors (RET_EXPECTED_MEMBER at
#    576): a renumbering of the state type must fail here, not at run time.
if $CLANG -c "$HERE/layout.c" -o /dev/null 2>"$WORK/layout.err" &&
   $CLANG --target=wasm32 -c "$HERE/layout.c" -o /dev/null 2>>"$WORK/layout.err"; then
	ok "state layout"
else
	bad "state layout"
	sed 's/^/    /' "$WORK/layout.err"
fi

# 1. The guest: a plain static x86-64 ELF with an entry symbol and no libc.
build_guest() { # $1 = source basename, rest = extra sources
	name=$1
	srcs=$HERE/$1.c
	shift
	for extra in "$@"; do
		srcs="$srcs $HERE/$extra"
	done
	# shellcheck disable=SC2086
	$CLANG -O2 -static -no-pie -nostdlib -fno-builtin -fno-stack-protector \
		-Wl,-e,_start -Wl,--build-id=none $srcs -o "$WORK/$name.elf" || return 1
	"$X64LANG" --lift-all "$WORK/$name.elf" -o "$WORK/$name.ll" --stats || return 1
	return 0
}

# 2. The native reference: the lifted IR + the patched runtime, host codegen.
link_native() { # $1 = guest basename, $2 = extra host C file or ''
	extra=
	if [ -n "$2" ]; then
		extra=$HERE/$2
	fi
	# shellcheck disable=SC2086
	$CLANG -O2 -Wno-override-module -fno-builtin -nostdlib -static \
		-Wl,-e,x64_native_entry -DX64_SIG_ENGINE=1 \
		"$WORK/$1.ll" "$X64LANG_RT/wasm/x64_runtime.c" $extra \
		-o "$WORK/$1.native" || return 1
	return 0
}

run_case() { # $1 = name, $2 = guest basename, $3 = expected exit, $4.. = needles
	name=$1; guest=$2; want=$3; shift 3
	if ! build_guest "$guest" t_sig_asm.S; then
		bad "$name: guest build/lift"; return
	fi
	if ! link_native "$guest" "${HOST_EXTRA:-}"; then
		bad "$name: native link"; return
	fi
	out=$("$WORK/$guest.native" < /dev/null 2>"$WORK/$guest.err")
	code=$?
	if [ "$code" -ne "$want" ]; then
		bad "$name: exit $code, want $want"
		printf '%s\n' "$out" | sed 's/^/    /'
		sed 's/^/    err: /' "$WORK/$guest.err"
		return
	fi
	for needle in "$@"; do
		case $out in
		*"$needle"*) : ;;
		*) bad "$name: output has no '$needle'"; printf '%s\n' "$out" | sed 's/^/    /'; return ;;
		esac
	done
	ok "$name"
}

# t_sig: the whole engine, ending in the SIG_DFL termination (128 + SIGINT).
HOST_EXTRA=
run_case "engine" t_sig 130 start IGN-OK HAND-OK TRAMP-OK BLOCK-OK UNBLOCK-OK RET15-OK
case $? in *) : ;; esac

# t_sig_restart: the scripted host answers the syscall-boundary probe.
HOST_EXTRA=t_sig_host.c
run_case "eintr-restart" t_sig_restart 0 EINTR-OK RESTART-OK PAUSE-EINTR-OK
HOST_EXTRA=

if [ "$FAILED" -ne 0 ]; then
	echo
	echo "FAIL: signal engine (native)"
	exit 1
fi
echo
echo "PASS: signal engine (native)"
exit 0
