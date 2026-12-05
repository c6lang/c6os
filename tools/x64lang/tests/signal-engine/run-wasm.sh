#!/bin/sh
# SPDX-License-Identifier: MIT
# run-wasm.sh -- wasm32 signal-engine test.
#
# Takes the same two lifted guests the native test uses (they are target
# independent: the lifter always consumes an x86-64 ELF) and links them against
# the patched runtime in the production X64_LINUX_ABI shape:
#
#   imports: linux.syscall + env.__x64_host_signal_{take,info,pending,blocked}
#
# run-wasm.mjs then supplies a stand-in host with the kernel's per-process
# signal row (dispositions, blocked mask, pending bits) and checks the same
# behaviour the native reference shows, plus the SIGINT default termination.
#
# usage: X64LANG=<lifter> X64LANG_RT=<runtime dir> tests/signal-engine/run-wasm.sh
# Last line: PASS: signal engine (wasm).
set -u

HERE=$(CDPATH= cd "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd "$HERE/../../../.." && pwd)
X64LANG=${X64LANG:-/tmp/x64lang-final/x64lang/build/x64lang}
X64LANG_RT=${X64LANG_RT:-/tmp/argv-env/x64lang}
WORK=${WORK:-$REPO/build/sig-engine}
CLANG=${CLANG:-clang}
NODE=${NODE:-node}
FAILED=0

ok()  { printf 'ok: %s\n' "$*"; }
bad() { printf 'FAIL: %s\n' "$*"; FAILED=1; }

if [ ! -x "$X64LANG" ]; then
	echo "run-wasm.sh: no lifter at $X64LANG (set X64LANG=...)" >&2
	exit 4
fi
if [ ! -f "$X64LANG_RT/wasm/x64_runtime.c" ]; then
	echo "run-wasm.sh: no runtime at $X64LANG_RT/wasm/x64_runtime.c" >&2
	exit 4
fi
mkdir -p "$WORK"

build_wasm() { # $1 = guest basename
	name=$1
	# shellcheck disable=SC2086
	$CLANG -O2 -static -no-pie -nostdlib -fno-builtin -fno-stack-protector \
		-Wl,-e,_start -Wl,--build-id=none \
		"$HERE/$name.c" "$HERE/t_sig_asm.S" -o "$WORK/$name.elf" || return 1
	"$X64LANG" --lift-all "$WORK/$name.elf" -o "$WORK/$name.ll" --stats || return 1
	$CLANG --target=wasm32 -Oz -Wno-override-module -nostdlib \
		-Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
		-Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
		"$WORK/$name.ll" "$X64LANG_RT/wasm/x64_runtime.c" \
		-o "$WORK/$name.wasm" || return 1
	return 0
}

case_run() { # $1 = guest, $2 = scenario, $3 = extra env
	guest=$1; scen=$2
	if [ ! -f "$WORK/$guest.wasm" ]; then
		build_wasm "$guest" || { bad "$guest: wasm build"; return; }
	fi
	# shellcheck disable=SC2086
	if SIG_VERBOSE=1 "$NODE" "$HERE/run-wasm.mjs" "$WORK/$guest.wasm" "$scen" \
		> "$WORK/$guest.$scen.log" 2>&1; then
		ok "$guest/$scen"
	else
		bad "$guest/$scen"
		sed 's/^/    /' "$WORK/$guest.$scen.log"
	fi
}

build_wasm t_sig || echo "build failed: t_sig"
build_wasm t_sig_restart || echo "build failed: t_sig_restart"
case_run t_sig engine
case_run t_sig_restart eintr-restart

if [ "$FAILED" -ne 0 ]; then
	echo
	echo "FAIL: signal engine (wasm)"
	exit 1
fi
echo
echo "PASS: signal engine (wasm)"
exit 0
