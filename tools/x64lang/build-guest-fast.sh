#!/bin/sh
# SPDX-License-Identifier: MIT
# build-guest-fast.sh -- incremental, memory-bounded wasm32 build for a lifted
# x64lang module (a BusyBox guest, the uya-agent TUI module, ...).
#
# Why this exists
# ---------------
# The lifted IR of a real program is huge: a BusyBox guest is ~100 MB, the
# uya-agent module is ~1.16 GB (7875 functions).  The one-shot line
#
#   clang --target=wasm32 -Oz big.ll x64_runtime.c x64_mmu.c -o out.wasm
#
# re-runs the whole -Oz pipeline over that IR on every build, so changing one
# line of wasm/x64_runtime.c costs the same as a cold build (minutes to tens of
# minutes and GBs of RSS).  Two independent wins are available:
#
#  1. clang already compiles each input TU separately and links the objects
#     with wasm-ld, so the expensive .ll -> .o step can be cached by content.
#     A runtime-only change then recompiles only the small C files and relinks:
#     seconds.  The result is byte-identical to the one-shot clang link.
#
#  2. the .ll -> .o step is one single-threaded -O pipeline over the whole
#     module, which is superlinear in module size.  `--split N` partitions the
#     IR with opt -module-summary + llvm-split, compiles the N parts in
#     parallel and links them.  Measured on the 103 MB BusyBox IR: -O1 one-shot
#     212 s / 3.2 GB / 10.06 MB vs split(8) 41 s / 1.0 GB / 10.84 MB.
#
# usage:
#   build-guest-fast.sh --ir <x.ll> --out <y.wasm>
#                       [--agent] [--opt LEVEL] [--split N|auto] [--jobs J]
#                       [--asyncify] [--cache-dir DIR] [--runtime-dir DIR]
#                       [--force] [--wait] [--gzip]
#
#   --ir FILE         lifted LLVM IR (x64lang --lift-all output)
#   --out FILE        wasm output
#   --agent           agent profile: -DX64_HOST_ARGV=1 instead of
#                     -DX64_ENABLE_FORK=1 and no x64_async_buf export
#   --opt LEVEL       O0|O1|O2|Oz  (default O1: measured same size as Oz on
#                     lifted IR, less time and less peak RSS)
#   --split N|auto    split the IR into N parts compiled in parallel (opt +
#                     llvm-split + wasm-ld); `auto` = one part per ~48 MB of IR,
#                     clamped to 8..44, off for IR under 48 MB
#   --jobs J          concurrent part compiles (default 8).  Peak RSS of a split
#                     build is roughly J x (one part compile), so lower it on a
#                     small or busy host; `auto` = 8
#   --asyncify        run `wasm-opt --asyncify` over the linked wasm (shell
#                     guests with fork); the asyncify imports stay
#                     env.__x64_host_fork
#   --preempt         link the M2 preemption runtime: adds -DX64_PREEMPT=1 and
#                     -DX64_FLAT_CALL=1 (the guest must have been lifted with
#                     `x64lang --preempt`).  The IR carries `musttail` calls,
#                     so clang is given -mtail-call automatically when the IR
#                     has any.  No asyncify pass: a preemptive guest leaves a
#                     blocking host call by returning to the scheduler
#                     (docs/x64lang-asyncify-retirement.md).
#   --smp             build the M1 thread runtime: adds -DX64_SMP=1 and
#                     env.__x64_host_switch to the asyncify import list (so it
#                     implies --asyncify).  The host must then answer
#                     env.__x64_host_smp/switch/now_ns/fd_ready in addition to
#                     the fork services; see docs/x64lang-smp.md.
#   --post-opt        run clang's own post-link pass, `wasm-opt <out> -O<level>
#                     -o <out>` (default on: this is what the one-shot
#                     `clang ... -O1/-O2/-Oz` link does for wasm targets, and it
#                     removes the name section and shrinks the code ~7 %).
#                     `--no-post-opt` skips it for the fastest iteration.
#   --cache-dir DIR   object cache (default $X64LANG_CACHE, else
#                     ${XDG_CACHE_HOME:-$HOME/.cache}/x64lang-wasm)
#   --runtime-dir DIR directory with x64_runtime.c/x64_mmu.c
#                     (default: <ir dir>/wasm)
#   --force           ignore cached objects
#   --wait            block on this build's lock instead of failing fast (the
#                     lock is per IR content + salt, so unrelated builds do
#                     not wait for each other)
#   --gzip            also write <out>.gz (gzip -9 -n)
#
# Exit codes: 0 ok, 2 usage, 3 cache lock busy, 4 missing input/tool,
# 1 build failure.  Every stage prints wall time, RSS-relevant sizes and
# whether it was a cache hit.

set -eu

PROG=build-guest-fast.sh

usage() {
	sed -n '2,99p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
}

log() { printf '[fast] %s\n' "$*" >&2; }
die() {
	printf '%s: %s\n' "$PROG" "$*" >&2
	exit 4
}

# ---------------------------------------------------------------- arguments
IR=
OUT=
PROFILE=shell
OPT=
SPLIT=0
JOBS=
ASYNCIFY=0
POST_OPT=1
CACHE=
RUNTIME_DIR=
FORCE=0
WAIT=0
GZIP=0
ASYNCIFY_LEVEL=O2
SMP=0
PREEMPT=0
FORK_IMPORTS='env.__x64_host_fork'

while [ $# -gt 0 ]; do
	case $1 in
	--ir) IR=$2; shift 2 ;;
	--out) OUT=$2; shift 2 ;;
	--agent) PROFILE=agent; shift ;;
	--opt) OPT=$2; shift 2 ;;
	--split) SPLIT=$2; shift 2 ;;
	--jobs) JOBS=$2; shift 2 ;;
	--asyncify) ASYNCIFY=1; shift ;;
	--smp) SMP=1; ASYNCIFY=1; shift ;;
	--preempt) PREEMPT=1; shift ;;
	--post-opt) POST_OPT=1; shift ;;
	--no-post-opt) POST_OPT=0; shift ;;
	--asyncify-level) ASYNCIFY_LEVEL=$2; shift 2 ;;
	--cache-dir) CACHE=$2; shift 2 ;;
	--runtime-dir) RUNTIME_DIR=$2; shift 2 ;;
	--fork-imports) FORK_IMPORTS=$2; shift 2 ;;
	--force) FORCE=1; shift ;;
	--wait) WAIT=1; shift ;;
	--gzip) GZIP=1; shift ;;
	-h | --help) usage ;;
	*) printf '%s: unknown option %s (try --help)\n' "$PROG" "$1" >&2; exit 2 ;;
	esac
done

[ -n "$IR" ] || { printf '%s: --ir is required\n' "$PROG" >&2; exit 2; }
[ -n "$OUT" ] || { printf '%s: --out is required\n' "$PROG" >&2; exit 2; }
[ -f "$IR" ] || die "no such IR file: $IR"

# ------------------------------------------------------------ profile setup
# Flag sets mirror the canonical one-shot lines (x64lang scripts/build-wasm.sh
# for a guest; the agent link line in docs/x64lang-build-speed.md).
DEFS='-DX64_LINUX_ABI=1 -DX64_SOFT_MMU=1'
EXPORTS='-Wl,--export=_start -Wl,--export-memory
	-Wl,--export=x64_runtime_abi -Wl,--export=x64_last_trap
	-Wl,--export=x64_last_trap_module -Wl,--export=x64_last_trap_offset
	-Wl,--export=__stack_pointer
	-Wl,--export-if-defined=x64_program_abi -Wl,--export-if-defined=x64_mod_names'
case $PROFILE in
shell)
	DEFS="$DEFS -DX64_ENABLE_FORK=1"
	EXPORTS="$EXPORTS -Wl,--export=x64_async_buf"
	;;
agent)
	DEFS="$DEFS -DX64_HOST_ARGV=1"
	ASYNCIFY=0
	;;
esac
if [ "$SMP" = 1 ]; then
	DEFS="$DEFS -DX64_SMP=1"
	FORK_IMPORTS="$FORK_IMPORTS,env.__x64_host_switch"
fi
if [ "$PREEMPT" = 1 ]; then
	DEFS="$DEFS -DX64_PREEMPT=1 -DX64_FLAT_CALL=1"
fi

# -------------------------------------------------------------- wasm EH mode
# A lifted module carries a wasm EH landing pad when it was lifted with
# --fault-signals (docs/x64lang-fault-signals.md): @__x64_run has one invoke of
# @__x64_call and one catch_all, so a guest fault can unwind to the signal
# entry instead of killing the page session.  Such a module only links when the
# driver enables the exception-handling target feature -- clang creates the
# tag from `llvm.wasm.throw` only under -fwasm-exceptions -- and the runtime
# must then call the emitted throw helper instead of exiting, which is what
# -DX64_FAULT_EH says.  Detected from the IR so the artifact and its flags can
# never disagree: a build of the old IR gets the old flags and the old bytes.
EH_FLAGS=
case ${X64_GUEST_EH:-auto} in
0) ;;
*)
	if grep -q 'catchswitch' "$IR"; then
		EH_FLAGS='-fwasm-exceptions'
		DEFS="$DEFS -DX64_CTXSWITCH=1 -DX64_FAULT_EH=1"
	fi
	;;
esac

[ -n "$OPT" ] || OPT=O1
case $OPT in
O0 | O1 | O2 | O3 | Oz) ;;
*) printf '%s: bad --opt %s (want O0|O1|O2|Oz)\n' "$PROG" "$OPT" >&2; exit 2 ;;
esac

if [ -z "$RUNTIME_DIR" ]; then
	RUNTIME_DIR=$(dirname -- "$IR")/wasm
fi
[ -f "$RUNTIME_DIR/x64_runtime.c" ] || die "no x64_runtime.c in --runtime-dir $RUNTIME_DIR"
[ -f "$RUNTIME_DIR/x64_mmu.c" ] || die "no x64_mmu.c in --runtime-dir $RUNTIME_DIR"

CC=${CLANG:-clang}
WASMOPT=${WASM_OPT:-wasm-opt}
LLVM_OPT=${LLVM_OPT:-opt}
LLVM_SPLIT=${LLVM_SPLIT:-llvm-split}
command -v "$CC" >/dev/null 2>&1 || die "clang not found (set CLANG=)"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum not found"
if [ "$ASYNCIFY" = 1 ] || { [ "$POST_OPT" = 1 ] && [ "$OPT" != O0 ]; }; then
	command -v "$WASMOPT" >/dev/null 2>&1 || die "wasm-opt not found (set WASM_OPT=)"
fi

[ -n "$CACHE" ] || CACHE=${X64LANG_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/x64lang-wasm}
mkdir -p "$CACHE" || die "cannot create cache dir $CACHE"
OUT_DIR=$(dirname -- "$OUT")
mkdir -p "$OUT_DIR"

# ------------------------------------------------------- wasm tail calls
# A flat-call-stack IR (lifted with `x64lang --preempt`) chains the dispatcher
# with `musttail`, and the wasm backend only lowers `musttail` when the
# tail-call feature is on.  Detected from the IR itself so a build of an
# ordinary IR gets exactly the old flags and the old bytes.
TS_TAIL=
if grep -q 'musttail' "$IR"; then
	TS_TAIL=-mtail-call
fi

# ------------------------------------------------------------------- timing
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1fs", b - a }'; }
size_of() { wc -c <"$1" | tr -d ' '; }
human() {
	awk -v n="$1" 'BEGIN {
		if (n >= 1048576) printf "%.1fMB", n / 1048576;
		else if (n >= 1024) printf "%.1fKB", n / 1024;
		else printf "%dB", n }'
}
stage() { printf '[fast] %-22s %8s  %10s  %s\n' "$1" "$2" "$4" "$3" >&2; }

# --------------------------------------------------------------- build lock
# The lock is taken per build, not per cache.  Its key is the IR content
# sha256 plus SALT (CLANG_ID|OPT|DEFS|PROFILE|SPLIT) -- exactly the key the
# object and split caches already use (ir-$IR_SHA-$SALT.o and
# split-$IR_SHA-$SALT/), so two invocations that could produce the same
# artifact still serialise, while two different guests -- or the same IR with
# a different --opt/--split -- proceed concurrently without touching each
# other: every cached path is content-addressed (the runtime objects are keyed
# by their own source sha) and each key gets its own split dir, so there is
# nothing shared to protect.
#
# What the old single $CACHE/.build.lock bought was headroom rather than
# exclusion: two multi-GB -O compiles on one host thrash swap.  That budget is
# now the caller's job -- N concurrent big links multiply peak RSS, so keep the
# sum of the concurrent `--jobs` within what the machine has (see README).
# flock is released automatically on any exit path.
IR_BYTES=$(size_of "$IR")
CLANG_ID=$("$CC" --version | head -1)
SALT=$(printf '%s|%s|%s|%s|%s' "$CLANG_ID" "$OPT" "$DEFS" "$PROFILE" "$SPLIT" | sha256sum | cut -c1-16)

# --split auto: one part per ~48 MB, clamped; off for small IR.
if [ "$SPLIT" = auto ]; then
	SPLIT=$((IR_BYTES / 50331648))
	[ "$SPLIT" -lt 8 ] && SPLIT=0
	[ "$SPLIT" -gt 44 ] && SPLIT=44
fi
if [ "$SPLIT" != 0 ]; then
	case $SPLIT in
	'' | *[!0-9]*) printf '%s: --split wants a number or auto, got %s\n' "$PROG" "$SPLIT" >&2; exit 2 ;;
	esac
	command -v "$LLVM_OPT" >/dev/null 2>&1 || die "$LLVM_OPT not found (opt from LLVM)"
	command -v "$LLVM_SPLIT" >/dev/null 2>&1 || die "$LLVM_SPLIT not found (needs LLVM >= 14)"
fi
[ -n "$JOBS" ] && [ "$JOBS" != auto ] || JOBS=8
case $JOBS in
'' | *[!0-9]*) printf '%s: --jobs wants a number\n' "$PROG" >&2; exit 2 ;;
esac

T_HASH=$(now)
IR_SHA=$(sha256sum "$IR" | cut -c1-32)
stage "hash ir" "$(since "$T_HASH" "$(now)")" "$(human "$IR_BYTES")" "sha256:$(printf %s "$IR_SHA" | cut -c1-10)"
log "ir      $(basename -- "$IR")  opt=-$OPT profile=$PROFILE split=$SPLIT jobs=$JOBS"
log "cache   $CACHE"

# Lock on the same key as the object/split caches (see the comment above):
# same IR + same salt serialises, anything else runs in parallel.
LOCK=$CACHE/.build-$IR_SHA-$SALT.lock
HOLDER=$CACHE/.build-$IR_SHA-$SALT.holder
exec 9>"$LOCK"
if [ "$WAIT" = 1 ]; then
	flock 9 || die "cannot lock $LOCK"
else
	if ! flock -n 9; then
		holder=$(cat "$HOLDER" 2>/dev/null || echo 'another build')
		printf '%s: cache lock busy (%s); wait or use --wait\n' "$PROG" "$holder" >&2
		exit 3
	fi
fi
printf 'pid %s since %s\n' "$$" "$(date '+%H:%M:%S')" >"$HOLDER"
FAIL_MARK=$CACHE/.failed.$$
trap 'rm -f "$HOLDER" "$FAIL_MARK"' EXIT HUP INT TERM
# The TOTAL stage measures this build, not the time spent queued behind a
# --wait, so the clock starts once the lock is held (as it did before).
T0=$(now)
log "lock    $(basename -- "$LOCK")"

# --------------------------------------------------------------- runtime C
# Small files that change often: key by content, recompile when they differ.
compile_c() {
	src=$1
	sha=$(sha256sum "$src" | cut -c1-32)
	obj=$CACHE/$(basename -- "$src" .c)-$sha-$SALT.o
	if [ "$FORCE" = 0 ] && [ -s "$obj" ]; then
		stage "compile $(basename -- "$src")" cached "$(human "$(size_of "$obj")")" "HIT $(basename "$obj")"
	else
		t1=$(now)
		tmp=$obj.tmp.$$
		# shellcheck disable=SC2086
		"$CC" --target=wasm32 -"$OPT" -Wno-override-module -fno-builtin \
			$DEFS -c "$src" -o "$tmp" || die "clang -c failed for $src"
		mv -f "$tmp" "$obj"
		stage "compile $(basename -- "$src")" "$(since "$t1" "$(now)")" "$(human "$(size_of "$obj")")" "MISS $(basename "$obj")"
	fi
	printf '%s\n' "$obj"
}
RT_OBJ=$(compile_c "$RUNTIME_DIR/x64_runtime.c")
MMU_OBJ=$(compile_c "$RUNTIME_DIR/x64_mmu.c")

# ---------------------------------------------------------- lifted IR -> objects
# One object per translation unit, cached by content sha256.  A runtime-only
# change reuses every one of them and goes straight to the link.
OBJS=
IR_HIT=0
if [ "$SPLIT" = 0 ]; then
	IR_KEY=$CACHE/ir-$IR_SHA-$SALT.o
	if [ "$FORCE" = 0 ] && [ -s "$IR_KEY" ]; then
		IR_HIT=1
		stage "compile ir (-$OPT)" cached "$(human "$(size_of "$IR_KEY")")" "HIT $(basename "$IR_KEY")"
	else
		t1=$(now)
		tmp=$IR_KEY.tmp.$$
		# -Wno-override-module: the lifted IR carries no target triple.
		"$CC" --target=wasm32 -"$OPT" -Wno-override-module $EH_FLAGS $TS_TAIL \
			-c "$IR" -o "$tmp" ||
			{ rm -f "$tmp"; die "clang -c failed for $IR"; }
		mv -f "$tmp" "$IR_KEY"
		stage "compile ir (-$OPT)" "$(since "$t1" "$(now)")" "$(human "$(size_of "$IR_KEY")")" "MISS $(basename "$IR_KEY")"
	fi
	OBJS=$IR_KEY
else
	SPLIT_DIR=$CACHE/split-$IR_SHA-$SALT
	mkdir -p "$SPLIT_DIR"
	if [ "$FORCE" = 0 ] && [ -f "$SPLIT_DIR/.ok" ] && [ "$(cat "$SPLIT_DIR/.ok")" = "$SPLIT" ]; then
		IR_HIT=1
		stage "split ir" cached - "HIT $SPLIT parts"
	else
		rm -f "$SPLIT_DIR/.ok" "$SPLIT_DIR"/part-*.bc "$SPLIT_DIR"/p*.o
		# 1. module summary bitcode (opt -module-summary writes the index
		#    llvm-split needs; a plain .ll has no summary).
		BC=$SPLIT_DIR/ir.bc
		t1=$(now)
		if [ "$FORCE" = 1 ] || [ ! -s "$BC" ]; then
			"$LLVM_OPT" -module-summary "$IR" -o "$BC.tmp.$$" || die "opt -module-summary failed"
			mv -f "$BC.tmp.$$" "$BC"
			stage "opt -module-summary" "$(since "$t1" "$(now)")" "$(human "$(size_of "$BC")")" "$(basename "$BC")"
		else
			stage "opt -module-summary" cached "$(human "$(size_of "$BC")")" "HIT $(basename "$BC")"
		fi
		# 2. partition (llvm-split externalizes cross-partition symbols so
		#    wasm-ld puts them back together).
		t1=$(now)
		"$LLVM_SPLIT" -j "$SPLIT" -o "$SPLIT_DIR/part.bc" "$BC" || die "llvm-split failed"
		i=0
		while [ "$i" -lt "$SPLIT" ]; do
			mv -f "$SPLIT_DIR/part.bc$i" "$SPLIT_DIR/part-$i.bc"
			i=$((i + 1))
		done
		stage "llvm-split -j $SPLIT" "$(since "$t1" "$(now)")" "$(human "$(cat "$SPLIT_DIR"/part-*.bc | wc -c)")" "$SPLIT parts"
		# 3. parallel per-part codegen, in waves so the total RSS stays
		#    about JOBS x one part instead of SPLIT x one part.
		t1=$(now)
		i=0
		while [ "$i" -lt "$SPLIT" ]; do
			end=$((i + JOBS))
			[ "$end" -le "$SPLIT" ] || end=$SPLIT
			while [ "$i" -lt "$end" ]; do
				(
					"$CC" --target=wasm32 -"$OPT" -Wno-override-module \
						$EH_FLAGS $TS_TAIL \
						-c "$SPLIT_DIR/part-$i.bc" -o "$SPLIT_DIR/p$i.o.tmp.$$" &&
						mv -f "$SPLIT_DIR/p$i.o.tmp.$$" "$SPLIT_DIR/p$i.o"
				) || : >"$FAIL_MARK" &
				i=$((i + 1))
			done
			wait
			[ ! -f "$FAIL_MARK" ] || die "a part compile failed (see clang output above)"
		done
		parts_bytes=$(cat "$SPLIT_DIR"/p*.o 2>/dev/null | wc -c)
		stage "compile parts (jobs=$JOBS)" "$(since "$t1" "$(now)")" "$(human "$parts_bytes")" "$SPLIT objects"
		printf '%s\n' "$SPLIT" >"$SPLIT_DIR/.ok"
	fi
	i=0
	while [ "$i" -lt "$SPLIT" ]; do
		OBJS="$OBJS $SPLIT_DIR/p$i.o"
		i=$((i + 1))
	done
fi

# ---------------------------------------------------------------------- link
PRE=$OUT
[ "$ASYNCIFY" = 0 ] || PRE=$OUT.preasync.$$.wasm
t1=$(now)
# shellcheck disable=SC2086
"$CC" --target=wasm32 -nostdlib -Wl,--no-entry -Wl,--allow-undefined \
	$EH_FLAGS $EXPORTS $OBJS "$RT_OBJ" "$MMU_OBJ" -o "$PRE" ||
	die "wasm-ld link failed"
stage "link (wasm-ld)" "$(since "$t1" "$(now)")" "$(human "$(size_of "$PRE")")" "$(basename -- "$PRE")"

# ------------------------------------------------------------------ post-opt
# clang's wasm driver appends `wasm-opt <out> -O<level> -o <out>` to the link job
# for -O1/-O2/-Oz (see `clang -### ... -o out.wasm`); -O0 gets no such pass.
# Without it the artifact keeps a ~44 KB name section and ~7 % more code, so the
# cached path reproduces it to stay byte-compatible with the one-shot link.
if [ "$POST_OPT" = 1 ] && [ "$OPT" != O0 ]; then
	t1=$(now)
	"$WASMOPT" "$PRE" -"$OPT" -o "$PRE.post.$$" || die "post-link wasm-opt -$OPT failed"
	mv -f "$PRE.post.$$" "$PRE"
	stage "post-opt (-$OPT)" "$(since "$t1" "$(now)")" "$(human "$(size_of "$PRE")")" "wasm-opt"
fi

# ----------------------------------------------------------------- asyncify
if [ "$ASYNCIFY" = 1 ]; then
	t1=$(now)
	"$WASMOPT" -"$ASYNCIFY_LEVEL" --asyncify \
		"--pass-arg=asyncify-imports@$FORK_IMPORTS" "$PRE" -o "$OUT" ||
		die "wasm-opt --asyncify failed"
	rm -f "$PRE"
	stage "asyncify (-$ASYNCIFY_LEVEL)" "$(since "$t1" "$(now)")" "$(human "$(size_of "$OUT")")" "$(basename -- "$OUT")"
fi

if [ "$GZIP" = 1 ]; then
	t1=$(now)
	gzip -9 -n -c "$OUT" >"$OUT.gz"
	stage "gzip -9" "$(since "$t1" "$(now)")" "$(human "$(size_of "$OUT.gz")")" "$(basename -- "$OUT").gz"
fi

if [ "$IR_HIT" = 1 ]; then HIT=hit; else HIT=miss; fi
stage "TOTAL" "$(since "$T0" "$(now)")" "$(human "$(size_of "$OUT")")" "$(basename -- "$OUT") cache=$HIT"
sha256sum "$OUT"
if [ "$GZIP" = 1 ]; then
	sha256sum "$OUT.gz"
fi
exit 0