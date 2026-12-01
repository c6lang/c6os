#!/usr/bin/env bash
#
# Cross-build the c6 core to wasm32-linux and smoke-test it under
# tools/wasm-linux/linux-host.mjs (V4 "wasmized toolchain" step).
#
# Discipline: no git commands, no source patches.  Every c6 translation unit
# is compiled with the wasm32-linux musl sysroot and the force-included
# compat header from this directory; the final module is linked strictly
# (no --allow-undefined) with musl's crt1.o/libc.a and wasm32 compiler-rt.
# Accepted only if its imports are exactly linux.syscall /
# linux.get_thread_area, `c6.wasm --version` exits 0 under the host, and
# `c6.wasm --emit-llvm` writes a real textual IR module in the guest.
#
# Env overrides:
#   WASM_C6_BUILD_DIR        scratch output root (default /tmp/build/wasm-c6)
#   C6_SRC_DIR               c6 source root (default /home/winger/c6)
#   WASM_LINUX_BUILD_DIR     sysroot root (default <repo>/build/wasm-linux)
#   WASM_LINUX_COMPILER_RT   wasm32 libclang_rt.builtins*.a
#   MUSL_CC / MUSL_LD        clang / wasm-ld
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-c6 failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
COMPAT_H="${TOOLS_DIR}/wasm-c6-compat.h"
COMPAT_C="${TOOLS_DIR}/wasm-c6-compat.c"
HOST_JS="${REPO_ROOT}/tools/wasm-linux/linux-host.mjs"
C6_SRC="${C6_SRC_DIR:-/home/winger/c6}"

BUILD_ROOT="${WASM_C6_BUILD_DIR:-/tmp/build/wasm-c6}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
OBJ="${BUILD_ROOT}/obj-split"
OUT="${BUILD_ROOT}/c6.wasm"
LOG="${BUILD_ROOT}/build.log"
COMPAT_OBJ="${BUILD_ROOT}/wasm-c6-compat.o"

[ -f "${COMPAT_H}" ] && [ -f "${COMPAT_C}" ] || die "missing compat files in ${TOOLS_DIR}"
[ -f "${HOST_JS}" ] || die "missing host ${HOST_JS}"
[ -f "${C6_SRC}/tcc/tcc.c" ] || die "c6 source not found at ${C6_SRC}"
mkdir -p "${OBJ}"

PHASE=sysroot
SYSROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}/sysroot"
for f in include/stdio.h lib/libc.a lib/crt1.o; do
  [ -f "${SYSROOT}/${f}" ] || die "incomplete sysroot ${SYSROOT}: missing ${f}"
done

PHASE=toolchain
MUSL_CC="${MUSL_CC:-clang}"
command -v "${MUSL_CC}" >/dev/null 2>&1 || die "MUSL_CC '${MUSL_CC}' not found"
MUSL_LD="${MUSL_LD:-}"
if [ -z "${MUSL_LD}" ]; then MUSL_LD="$("${MUSL_CC}" --target=wasm32 -print-prog-name=wasm-ld 2>/dev/null || true)"; fi
if [ -z "${MUSL_LD}" ] || ! command -v "${MUSL_LD}" >/dev/null 2>&1; then
  MUSL_LD="$(command -v wasm-ld 2>/dev/null || true)"
fi
[ -n "${MUSL_LD}" ] || die "wasm-ld not found (set MUSL_LD)"
MUSL_LD="$(command -v "${MUSL_LD}")"

LLVM_NM="${LLVM_NM:-}"
if [ -z "${LLVM_NM}" ]; then
  LLVM_NM="$("${MUSL_CC}" --target=wasm32 -print-prog-name=llvm-nm 2>/dev/null || true)"
fi
if [ -z "${LLVM_NM}" ] || ! command -v "${LLVM_NM}" >/dev/null 2>&1; then
  LLVM_NM="$(command -v llvm-nm 2>/dev/null || true)"
fi
[ -n "${LLVM_NM}" ] || die "llvm-nm not found (set LLVM_NM)"
LLVM_NM="$(command -v "${LLVM_NM}")"

RTLIB="${WASM_LINUX_COMPILER_RT:-}"
if [ -z "${RTLIB}" ]; then
  for f in /tmp/wasm-alpine/wasi-sdk-29/lib/clang/*/lib/wasm32-*/libclang_rt.builtins.a \
           "${REPO_ROOT}/build/wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-*/libclang_rt.builtins.a; do
    if [ -f "${f}" ]; then RTLIB="${f}"; break; fi
  done
fi
[ -f "${RTLIB:-/nonexistent}" ] || die "wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT"
echo "build-c6: sysroot=${SYSROOT} cc=${MUSL_CC} ld=${MUSL_LD} builtins=${RTLIB}"

COMMON=(--target=wasm32 -matomics -mbulk-memory --sysroot="${SYSROOT}")
# C6_EXT enables c6 language features; ONE_SOURCE=0 keeps each core TU a
# separate object.  tcc.c still #includes tcctools.c unconditionally, so
# tcctools.o is compiled (to prove it builds) but not linked again.
COMPILE=("${COMMON[@]}" -I"${C6_SRC}/tcc" -include "${COMPAT_H}"
         -DC6_EXT -DONE_SOURCE=0 -O2 -std=gnu11)
TUS=(tcctools.c tccpp.c tccgen.c tccdbg.c tccelf.c tccasm.c tccrun.c
     x86_64-gen.c x86_64-link.c i386-asm.c libtcc.c tcc.c c99-link.c
     llvm-gen.c llvm-link.c c99-gen.c)

PHASE=compile
: > "${LOG}"
for tu in "${TUS[@]}"; do
  echo "  CC ${tu}"
  extra=()
  # The native driver hands --emit-llvm / -o x.ll to the embedded LLVM
  # compiler; without this define the option is just ignored and -c writes
  # an ELF object instead of IR.
  [ "${tu}" = tcc.c ] && extra+=(-DCONFIG_EMBED_LLVM)
  "${MUSL_CC}" "${COMPILE[@]}" "${extra[@]}" -c "${C6_SRC}/tcc/${tu}" \
    -o "${OBJ}/${tu%.c}.o" >>"${LOG}" 2>&1 \
    || { tail -n 30 "${LOG}" >&2; die "compile failed: ${tu}"; }
done
echo "  compiled ${#TUS[@]} TUs (superset of the 14 c6 core TUs), zero diagnostics"

PHASE=llvm-embed
# A second, complete compiler is compiled from the same source with
# -DTCC_TARGET_LLVM.  It is the real IR writer: -DTCC_TARGET_LLVM includes
# llvm-gen.c (fprintf/fwrite of a .ll module) and no part of it forks.
# wasm-ld has no objcopy --localize-symbols equivalent, so every global the
# embedded compiler defines is prefixed via -D<sym>=c6llvm_<sym>; the six
# allocator/error helpers that libtcc.c #undefs are renamed in the
# preprocessed scratch file instead.  c6 source itself is never patched,
# and the two compilers keep separate state.
LLVM_DIR="${BUILD_ROOT}/llvm-embed"
mkdir -p "${LLVM_DIR}"
LLVM_DEFS=(-DWASM_C6_COMPAT_NO_LLVM_ALIAS -DTCC_TARGET_LLVM -DONE_SOURCE=1
           -DC6_EXT -Dmain=llvm_main)
echo "  CC tcc.c (-DTCC_TARGET_LLVM, embedded llvm_main)"
"${MUSL_CC}" "${COMMON[@]}" -I"${C6_SRC}/tcc" -include "${COMPAT_H}" \
  "${LLVM_DEFS[@]}" -O2 -std=gnu11 -c "${C6_SRC}/tcc/tcc.c" \
  -o "${LLVM_DIR}/seed.o" >>"${LOG}" 2>&1 \
  || { tail -n 30 "${LOG}" >&2; die "llvm seed compile failed"; }

prefixes=()
while read -r sym; do
  [ -n "${sym}" ] || continue
  [ "${sym}" = llvm_main ] && continue
  prefixes+=("-D${sym}=c6llvm_${sym}")
done < <("${LLVM_NM}" --defined-only --extern-only "${LLVM_DIR}/seed.o" | awk '{print $3}')
echo "  llvm: ${#prefixes[@]} embedded globals prefixed (state stays separate)"

"${MUSL_CC}" "${COMMON[@]}" -E -I"${C6_SRC}/tcc" -include "${COMPAT_H}" \
  "${LLVM_DEFS[@]}" "${prefixes[@]}" -std=gnu11 "${C6_SRC}/tcc/tcc.c" \
  -o "${LLVM_DIR}/llvm-main.i" >>"${LOG}" 2>&1 \
  || { tail -n 30 "${LOG}" >&2; die "llvm preprocess failed"; }
sed -E 's/\b(_tcc_error|tcc_free|tcc_malloc|tcc_mallocz|tcc_realloc|tcc_strdup)\b/c6llvm_\1/g' \
  "${LLVM_DIR}/llvm-main.i" > "${LLVM_DIR}/llvm-main-renamed.i"
"${MUSL_CC}" "${COMMON[@]}" -O2 -std=gnu11 \
  -c "${LLVM_DIR}/llvm-main-renamed.i" -o "${LLVM_DIR}/llvm-main.o" \
  >>"${LOG}" 2>&1 \
  || { tail -n 30 "${LOG}" >&2; die "llvm backend compile failed"; }
leftovers="$({ "${LLVM_NM}" --defined-only --extern-only "${LLVM_DIR}/llvm-main.o" \
  | awk '{print $3}' | grep -v '^c6llvm_' | grep -v '^llvm_main$'; } || true)"
[ -z "${leftovers}" ] || die "llvm globals not isolated: ${leftovers}"

PHASE=compat
"${MUSL_CC}" "${COMMON[@]}" -I"${TOOLS_DIR}" -O2 -std=gnu11 \
  -c "${COMPAT_C}" -o "${COMPAT_OBJ}" >>"${LOG}" 2>&1 \
  || die "compat compile failed"
echo "  compat: fork/system -> ENOSYS; execvp/setjmp/longjmp/sem_* from libc.a"

PHASE=link
# Link set: one code generator (x86_64-gen.o), one linker side (llvm-link.o,
# which exercises the fork stub), and the shared front-end TUs.  Mutually
# exclusive alternatives (tcctools.o, x86_64-link.o, llvm-gen.o, c99-gen.o,
# c99-link.o) are compiled above but omitted: they define the same symbols.
LINK_TUS=(tcc libtcc tccpp tccgen tccdbg tccasm tccelf tccrun
          x86_64-gen i386-asm llvm-link)
objs=()
for tu in "${LINK_TUS[@]}"; do objs+=("${OBJ}/${tu}.o"); done
"${MUSL_CC}" "${COMMON[@]}" -fuse-ld="${MUSL_LD}" -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  "${SYSROOT}/lib/crt1.o" "${COMPAT_OBJ}" "${LLVM_DIR}/llvm-main.o" "${objs[@]}" \
  "${RTLIB}" -lc -o "${OUT}" >>"${LOG}" 2>&1 \
  || { tail -n 40 "${LOG}" >&2; die "strict link failed"; }
echo "  linked: ${OUT} ($(wc -c < "${OUT}") bytes, no --allow-undefined)"

PHASE=verify
node -e '
const fs = require("fs");
const bytes = fs.readFileSync(process.argv[1]);
if (!WebAssembly.validate(bytes)) { console.error("FAIL: invalid wasm"); process.exit(1); }
const m = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(m);
const exports = WebAssembly.Module.exports(m);
const allowed = new Set(["linux.syscall", "linux.get_thread_area"]);
console.log("  imports : " + (imports.map(i => `${i.module}.${i.name}:${i.kind}`).join(", ") || "(none)"));
console.log("  exports : " + exports.map(e => `${e.name}:${e.kind}`).join(", "));
for (const imp of imports) {
  if (imp.kind !== "function" || !allowed.has(`${imp.module}.${imp.name}`)) {
    console.error(`FAIL: unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
    process.exit(1);
  }
}
for (const name of ["_start", "memory"]) {
  if (!exports.some(e => e.name === name)) { console.error(`FAIL: missing export ${name}`); process.exit(1); }
}
' "${OUT}" || die "module validation failed"

root="$(mktemp -d "${TMPDIR:-/tmp}/wasm-c6-root.XXXXXX")"
trap 'rc=$?; rm -rf "${root:-}"; if [ "$rc" -ne 0 ]; then echo "ERROR: build-c6 failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT
printf 'int add(int a, int b) { return a + b; }\n' > "${root}/minimal.c"
: > "${BUILD_ROOT}/run-version.stdout"
run_rc=0
WASM_LINUX_ROOT="${root}" WASM_LINUX_CWD=/ \
  node "${HOST_JS}" --root "${root}" "${OUT}" --version \
  >"${BUILD_ROOT}/run-version.stdout" 2>"${BUILD_ROOT}/run-version.stderr" \
  || run_rc=$?
echo "  run     : --version -> exit ${run_rc}"
echo "  stdout  : $(tr '\n' '|' < "${BUILD_ROOT}/run-version.stdout")"
if [ "${run_rc}" -ne 0 ] || ! grep -q '^c6 0\.' "${BUILD_ROOT}/run-version.stdout"; then
  tail -n 30 "${BUILD_ROOT}/run-version.stderr" >&2 || true
  die "--version smoke failed"
fi
# The embedded LLVM writer is exercised by the same guest, with no host exec.
ir_rc=0
WASM_LINUX_ROOT="${root}" WASM_LINUX_CWD=/ \
  node "${HOST_JS}" --root "${root}" "${OUT}" --emit-llvm /minimal.c -o /minimal.ll \
  >"${BUILD_ROOT}/run-ir.stdout" 2>"${BUILD_ROOT}/run-ir.stderr" \
  || ir_rc=$?
echo "  run     : --emit-llvm -> exit ${ir_rc}, $(wc -c < "${root}/minimal.ll" 2>/dev/null || echo 0) bytes"
if [ "${ir_rc}" -ne 0 ] || ! grep -q '^define i32 @add' "${root}/minimal.ll"; then
  tail -n 30 "${BUILD_ROOT}/run-ir.stderr" >&2 || true
  die "--emit-llvm smoke failed"
fi
echo "PASS: c6 core builds to wasm32-linux, runs --version and emits LLVM IR under linux-host.mjs"
