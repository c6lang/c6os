#!/usr/bin/env bash
#
# Build Alpine-edge BusyBox 1.38.0 for the wasm32-linux ABI (L2 of
# docs/wasm-linux-generic-design.md).
#
# Unlike tools/wasm-alpine (Alpine's BusyBox rebuilt for wasm32-wasip1), this
# build uses the tombl/musl wasm32 sysroot from tools/wasm-linux/build-musl.sh:
# it imports only `linux.syscall` / `linux.get_thread_area`, uses asm-generic
# syscall numbers, and runs under tools/wasm-linux/linux-host.mjs (L0/L1) or the
# c6os bridge.  No wasi-libc, no WASI patches, no wasi_snapshot_preview1
# imports.
#
# Inputs are pinned:
#   - BusyBox 1.38.0 tarball (Alpine edge ships busybox 1.38.0-r8),
#     sha256 34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2
#   - a complete build/wasm-linux/sysroot (built on demand via build-musl.sh)
#   - host clang / wasm-ld (LLVM 19); MUSL_CC / MUSL_LD / WASM_LINUX_AR override
#   - a wasm32 compiler-rt builtins archive for the libc long-double helpers
#     (see resolve_builtins below; WASM_LINUX_COMPILER_RT overrides)
#
# Configuration: `make allnoconfig` followed by an explicit sed-enable list
# (CONFIG_BUSYBOX/STATIC/LFS, SH_IS_ASH, ash + its standalone builtins, and a
# fork-free applet set).  The published busybox.wasm stays single-process and
# imports only linux.syscall / linux.get_thread_area; check-busybox.mjs relies
# on that.  The ENOSYS fork/vfork stubs in busybox-compat/ are *weak*, so a
# recipe-shell relink can supply forkshim.c's real async linux.fork instead.
# See tools/wasm-linux/check-make-recipe.mjs for that relink + Asyncify pass.
#
# Output (all under build/, which is .gitignored):
#   build/wasm-linux/busybox.wasm      final module (_start + __heap_base)
#   build/wasm-linux/busybox-src/      extracted + configured source tree
#   build/wasm-linux/busybox-build/    generated CC wrapper, compat object
#   build/wasm-linux/make.log          full make output (kept on failure too)
#   build/wasm-linux/busybox.stamp     cache key (see below)
#
# Re-running is a cache hit when busybox.wasm and the stamp agree; set
# WASM_LINUX_BUSYBOX_FORCE=1 to force a clean re-extract and rebuild.
#
# Environment overrides:
#   WASM_LINUX_BUILD_DIR        output/cache root (default <repo>/build/wasm-linux)
#   WASM_LINUX_BUSYBOX_TARBALL  use this source tarball (otherwise look in
#                               build/wasm-alpine/, then build/wasm-linux/,
#                               then download it from busybox.net)
#   WASM_LINUX_COMPILER_RT      wasm32 libclang_rt.builtins*.a
#   WASM_LINUX_AR               llvm-ar for BusyBox archive building
#   MUSL_CC / MUSL_LD           compiler / wasm-ld (defaults clang / wasm-ld)
#   HOSTCC                      host compiler for BusyBox build helpers (cc)
#   JOBS                        make parallelism (default nproc)
#   WASM_LINUX_BUSYBOX_FORCE=1  rebuild even if the cached wasm is current
#
# The script never writes outside build/wasm-linux, never commits artifacts
# (build/ is ignored), and does not touch tools/wasm-alpine/ sources.
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-busybox failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
COMPAT_DIR="${TOOLS_DIR}/busybox-compat"

BUILD_ROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
SYSROOT="${BUILD_ROOT}/sysroot"
SRC="${BUILD_ROOT}/busybox-src"
WORK="${BUILD_ROOT}/busybox-build"
OUT="${BUILD_ROOT}/busybox.wasm"
LOG="${BUILD_ROOT}/make.log"
STAMP="${BUILD_ROOT}/busybox.stamp"

BUSYBOX_VER="1.38.0"
BUSYBOX_SHA256="34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2"
BUSYBOX_URL="https://busybox.net/downloads/busybox-${BUSYBOX_VER}.tar.bz2"

MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
HOSTCC="${HOSTCC:-cc}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_LINUX_BUSYBOX_FORCE:-0}"

# BusyBox applets that need no host process spawn.  `ash` is included; the
# `sh` applet name comes from CONFIG_SH_IS_ASH (there is no CONFIG_SH symbol).
# With CONFIG_FEATURE_SH_STANDALONE the builtins (echo, printf, redirection)
# run inside the shell, so `sh -c` needs no execve.  Keep this list in sync
# with check-busybox.mjs (it asserts `busybox --list` contains every entry).
APPLETS=(
  echo cat ls grep sed awk wc head tail true false printf uname stat
  cut sort tr mkdir rm touch pwd
  ash
)

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    die "no sha256 tool found (sha256sum / shasum / openssl)"
  fi
}

echo "wasm-linux: BusyBox ${BUSYBOX_VER} -> wasm32-linux"
echo "  build root: ${BUILD_ROOT}"
echo "  source    : ${BUSYBOX_URL} (sha256 ${BUSYBOX_SHA256})"

# ---------------------------------------------------------------------------
# Source tarball: prefer the one already used by the WASI build, then a local
# copy, then download.  Version and checksum are fixed.
# ---------------------------------------------------------------------------
PHASE=acquire-source
TARBALL="${WASM_LINUX_BUSYBOX_TARBALL:-}"
if [ -z "${TARBALL}" ]; then
  for cand in \
    "${REPO_ROOT}/build/wasm-alpine/busybox-${BUSYBOX_VER}.tar.bz2" \
    "${BUILD_ROOT}/busybox-${BUSYBOX_VER}.tar.bz2"
  do
    if [ -f "${cand}" ]; then TARBALL="${cand}"; break; fi
  done
fi
if [ -z "${TARBALL}" ]; then
  TARBALL="${BUILD_ROOT}/busybox-${BUSYBOX_VER}.tar.bz2"
  echo "  source    : not cached, downloading ${BUSYBOX_URL}"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 --connect-timeout 20 -o "${TARBALL}.part" "${BUSYBOX_URL}"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "${TARBALL}.part" "${BUSYBOX_URL}"
  else
    die "tarball missing at ${TARBALL} and neither curl nor wget is available"
  fi
  mv "${TARBALL}.part" "${TARBALL}"
fi
[ -f "${TARBALL}" ] || die "BusyBox tarball not found: ${TARBALL}"
TARBALL_SHA="$(sha256_file "${TARBALL}")"
[ "${TARBALL_SHA}" = "${BUSYBOX_SHA256}" ] \
  || die "sha256 mismatch for ${TARBALL}: got ${TARBALL_SHA}, want ${BUSYBOX_SHA256}"
echo "  tarball   : ${TARBALL}"

# ---------------------------------------------------------------------------
# sysroot: build-musl.sh owns it; invoke it on a cold tree.
# ---------------------------------------------------------------------------
PHASE=sysroot
if [ ! -f "${SYSROOT}/include/stdio.h" ] || [ ! -f "${SYSROOT}/lib/libc.a" ] \
   || [ ! -f "${SYSROOT}/lib/crt1.o" ]; then
  echo "  sysroot   : missing, running build-musl.sh"
  bash "${TOOLS_DIR}/build-musl.sh" || die "build-musl.sh failed"
fi
for f in include/stdio.h lib/libc.a lib/crt1.o; do
  [ -f "${SYSROOT}/${f}" ] || die "incomplete sysroot: missing ${SYSROOT}/${f}"
done
echo "  sysroot   : ${SYSROOT}"

# ---------------------------------------------------------------------------
# Toolchain resolution
# ---------------------------------------------------------------------------
PHASE=toolchain
command -v "${MUSL_CC}" >/dev/null 2>&1 || die "MUSL_CC '${MUSL_CC}' not found"

if [ -z "${MUSL_LD}" ]; then
  MUSL_LD="$(command -v wasm-ld 2>/dev/null || true)"
fi
if [ -z "${MUSL_LD}" ]; then
  MUSL_LD="$("${MUSL_CC}" --target=wasm32 -print-prog-name=wasm-ld 2>/dev/null || true)"
  [ -n "${MUSL_LD}" ] && [ -x "${MUSL_LD}" ] || MUSL_LD=""
fi
[ -n "${MUSL_LD}" ] || die "wasm-ld not found (install LLVM wasm-ld or set MUSL_LD)"
MUSL_LD="$(command -v "${MUSL_LD}")"
echo "  compiler  : ${MUSL_CC} ($("${MUSL_CC}" --version 2>/dev/null | head -1))"
echo "  linker    : ${MUSL_LD}"

LLVM_AR="${WASM_LINUX_AR:-}"
if [ -z "${LLVM_AR}" ]; then
  LLVM_AR="$("${MUSL_CC}" --target=wasm32 -print-prog-name=llvm-ar 2>/dev/null || true)"
fi
if [ -z "${LLVM_AR}" ] || ! command -v "${LLVM_AR}" >/dev/null 2>&1; then
  LLVM_AR="$(command -v llvm-ar 2>/dev/null || command -v ar 2>/dev/null || true)"
fi
[ -n "${LLVM_AR}" ] || die "llvm-ar/ar not found (set WASM_LINUX_AR)"
LLVM_AR="$(command -v "${LLVM_AR}")"
echo "  archiver  : ${LLVM_AR}"

# The musl wasm32 libc implements long double in software; its vfprintf/strtod
# objects reference compiler-rt builtins (__extenddftf2, __addtf3, ...), which
# the host LLVM 19 does not ship for wasm32.  Prefer a resource-dir archive if a
# target-aware clang has one, then a wasi-sdk install (pure freestanding
# builtins -- no libc/WASI objects are pulled from it).  Nothing is copied.
resolve_builtins() {
  local f resdir
  if [ -n "${WASM_LINUX_COMPILER_RT:-}" ]; then
    [ -f "${WASM_LINUX_COMPILER_RT}" ] || die "WASM_LINUX_COMPILER_RT=${WASM_LINUX_COMPILER_RT} does not exist"
    printf '%s\n' "${WASM_LINUX_COMPILER_RT}"
    return 0
  fi
  resdir="$("${MUSL_CC}" --print-resource-dir 2>/dev/null || true)"
  for f in \
    "${resdir:-/nonexistent}"/lib/wasm32-unknown-unknown/libclang_rt.builtins*.a \
    "${resdir:-/nonexistent}"/lib/wasm32-*/libclang_rt.builtins*.a \
    "${WASI_SDK_PATH:-/nonexistent}"/lib/clang/*/lib/wasm32-unknown-wasip1/libclang_rt.builtins*.a \
    "${WASI_SDK_PATH:-/nonexistent}"/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a \
    "${BUILD_ROOT}/../wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-unknown-wasip1/libclang_rt.builtins*.a \
    "${BUILD_ROOT}/../wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-*/libclang_rt.builtins*.a \
    "${REPO_ROOT}/build/wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-unknown-wasip1/libclang_rt.builtins*.a \
    "${REPO_ROOT}/build/wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-*/libclang_rt.builtins*.a \
    /usr/lib/llvm-*/lib/clang/*/lib/wasm32-unknown-wasip1/libclang_rt.builtins*.a \
    /usr/lib/llvm-*/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a
  do
    if [ -f "${f}" ]; then printf '%s\n' "${f}"; return 0; fi
  done
  return 1
}
RTLIB="$(resolve_builtins || true)"
[ -n "${RTLIB}" ] || die "wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT to a libclang_rt.builtins*.a built for wasm32 (BusyBox's stdio/long-double path needs it)"
echo "  builtins  : ${RTLIB}"

# ---------------------------------------------------------------------------
# Cache check: rebuild only when the inputs (script, tarball, sysroot,
# compat glue, builtins) changed.
# ---------------------------------------------------------------------------
SCRIPT_SHA="$(sha256_file "${BASH_SOURCE[0]}")"
COMPAT_SHA="$(sha256_file "${COMPAT_DIR}/wasm-compat.h")$(sha256_file "${COMPAT_DIR}/wasm-compat.c")"

compute_stamp() {
  echo "script_sha256: ${SCRIPT_SHA}"
  echo "tarball_sha256: ${TARBALL_SHA}"
  echo "compat_sha256: ${COMPAT_SHA}"
  echo "sysroot_libc: $(sha256_file "${SYSROOT}/lib/libc.a")"
  echo "sysroot_crt1: $(sha256_file "${SYSROOT}/lib/crt1.o")"
  echo "builtins: $(basename "${RTLIB}") $(sha256_file "${RTLIB}")"
  echo "musl_cc: $("${MUSL_CC}" --version 2>/dev/null | head -1)"
  echo "musl_ld: $("${MUSL_LD}" --version 2>/dev/null | head -1)"
  echo "applets: ${APPLETS[*]}"
}

PHASE=cache
if [ "${FORCE}" != "1" ] && [ -s "${OUT}" ] && [ -f "${STAMP}" ] \
   && [ "$(compute_stamp)" = "$(cat "${STAMP}")" ]; then
  echo "wasm-linux: cached busybox: ${OUT} ($(wc -c < "${OUT}") bytes)"
  echo "wasm-linux: set WASM_LINUX_BUSYBOX_FORCE=1 to rebuild"
  exit 0
fi

if [ "${FORCE}" = "1" ]; then
  echo "  rebuild   : WASM_LINUX_BUSYBOX_FORCE=1"
  rm -f "${OUT}" "${STAMP}"
fi

# ---------------------------------------------------------------------------
# Extract a pristine source tree.  build/wasm-alpine/busybox-1.38.0/ is NOT
# used: that tree is patched for WASI and keeps build artifacts.
# ---------------------------------------------------------------------------
PHASE=extract
rm -rf "${SRC}" "${WORK}"
mkdir -p "${SRC}" "${WORK}/bin"
tar -xjf "${TARBALL}" -C "${SRC}" --strip-components=1 \
  || die "could not extract ${TARBALL}"
[ -f "${SRC}/libbb/appletlib.c" ] || die "extracted tree is incomplete (libbb/appletlib.c missing)"
echo "  source    : extracted to ${SRC}"

# ---------------------------------------------------------------------------
# Configure: allnoconfig + explicit sed enables (no menuconfig, no .config
# vendored in the repo).
# ---------------------------------------------------------------------------
PHASE=configure
(cd "${SRC}" && make -s allnoconfig HOSTCC="${HOSTCC}") >/dev/null \
  || die "make allnoconfig failed"

enable_config() {
  local sym="$1"
  if grep -qx "${sym}=y" "${SRC}/.config"; then
    return 0
  fi
  if grep -qx "# ${sym} is not set" "${SRC}/.config"; then
    sed -i "s/^# ${sym} is not set$/${sym}=y/" "${SRC}/.config"
  else
    printf '%s=y\n' "${sym}" >> "${SRC}/.config"
  fi
}

enable_config CONFIG_BUSYBOX
enable_config CONFIG_STATIC
enable_config CONFIG_LFS

# ash is the /bin/sh applet.  SH_IS_* is a Kconfig choice, so replace the
# allnoconfig default with SH_IS_ASH and drop the other members; leaving a
# stale "# CONFIG_SH_IS_NONE is not set" next to "=y" makes oldconfig reject
# the inconsistent choice state.  CONFIG_FEATURE_SH_STANDALONE runs applets
# as builtins inside ash, so `sh -c 'echo hi > file'` needs no execve/fork.
sed -i \
  -e 's/^CONFIG_SH_IS_NONE=y$/CONFIG_SH_IS_ASH=y/' \
  -e 's/^CONFIG_SH_IS_HUSH=y$/CONFIG_SH_IS_ASH=y/' \
  -e '/^# CONFIG_SH_IS_ASH is not set$/d' \
  -e '/^# CONFIG_SH_IS_HUSH is not set$/d' \
  -e '/^# CONFIG_SH_IS_NONE is not set$/d' \
  "${SRC}/.config"
grep -qx 'CONFIG_SH_IS_ASH=y' "${SRC}/.config" \
  || printf 'CONFIG_SH_IS_ASH=y\n' >> "${SRC}/.config"
enable_config CONFIG_ASH
enable_config CONFIG_FEATURE_SH_STANDALONE

for applet in "${APPLETS[@]}"; do
  enable_config "CONFIG_${applet^^}"
done

PHASE=oldconfig
# BusyBox's Kconfig (Linux 2.6 era) re-prompts for every symbol under
# `oldconfig`, so answer all prompts with their .config default.  The `yes`
# side gets SIGPIPE when make is done: ignore it, but keep make's status.
OLDLOG="${WORK}/oldconfig.log"
set +o pipefail
if ! (cd "${SRC}" && yes '' | make -s oldconfig HOSTCC="${HOSTCC}") >"${OLDLOG}" 2>&1; then
  set -o pipefail
  echo "---- tail of ${OLDLOG} ----" >&2
  tail -n 20 "${OLDLOG}" >&2 || true
  die "make oldconfig failed (full log: ${OLDLOG})"
fi
set -o pipefail

REQUIRED=(CONFIG_BUSYBOX CONFIG_STATIC CONFIG_LFS CONFIG_SH_IS_ASH CONFIG_ASH CONFIG_FEATURE_SH_STANDALONE)
for applet in "${APPLETS[@]}"; do REQUIRED+=("CONFIG_${applet^^}"); done
missing=()
for sym in "${REQUIRED[@]}"; do
  grep -qx "${sym}=y" "${SRC}/.config" || missing+=("${sym}")
done
[ "${#missing[@]}" -eq 0 ] \
  || die "config did not enable: ${missing[*]} (see ${SRC}/.config)"
if grep -qx 'CONFIG_NOMMU=y' "${SRC}/.config"; then die "CONFIG_NOMMU must stay off"; fi
echo "  config    : $(grep -c '^CONFIG_.*=y' "${SRC}/.config") symbols, applets: ${APPLETS[*]}"

# ---------------------------------------------------------------------------
# Generated cross-compiler wrappers.  BusyBox's scripts/trylink probes the
# linker with $CC for every optional flag, so both compile and link modes have
# to work; link mode supplies the static musl startup and runtime explicitly.
# ---------------------------------------------------------------------------
PHASE=wrappers
export WASM_BB_SYSROOT="${SYSROOT}"
export WASM_BB_LD="${MUSL_LD}"
export WASM_BB_COMPAT_DIR="${COMPAT_DIR}"
export WASM_BB_COMPAT_H="${COMPAT_DIR}/wasm-compat.h"
export WASM_BB_COMPAT_OBJ="${WORK}/wasm-compat.o"
export WASM_BB_RTLIB="${RTLIB}"

cat > "${WORK}/bin/zcc" <<'EOS'
#!/bin/bash
# Generated by tools/wasm-linux/build-busybox.sh: wasm32-linux cross CC.
BASE=(--target=wasm32 -matomics -mbulk-memory --sysroot="$WASM_BB_SYSROOT"
      -fuse-ld="$WASM_BB_LD"
      -I"$WASM_BB_COMPAT_DIR" -include "$WASM_BB_COMPAT_H"
      -Wno-implicit-function-declaration -Wno-int-conversion
      -Wno-incompatible-pointer-types -Wno-unused-value)
is_asm=0
mode=link
for a in "$@"; do
  case "$a" in
    -c|-S|-E|-M|-MM) mode=compile ;;
    -print-*|-dumpmachine|-dumpversion|--version|--help|-v) mode=passthru ;;
    *.S|*.s|*.sx) is_asm=1 ;;
  esac
done
if [ "$mode" = passthru ]; then exec clang "$@"; fi
if [ "$is_asm" = 1 ]; then
  # BusyBox keeps the x86-64 SHA asm in lib-y unconditionally; it is #if'd
  # out for non-x86 targets, but the compat header is C-only, so assembler
  # translation units must not force-include it.
  exec clang --target=wasm32 -matomics -mbulk-memory \
    --sysroot="$WASM_BB_SYSROOT" -fuse-ld="$WASM_BB_LD" "$@"
fi
if [ "$mode" = compile ]; then exec clang "${BASE[@]}" "$@"; fi
exec clang "${BASE[@]}" -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  "$WASM_BB_SYSROOT/lib/crt1.o" "$WASM_BB_COMPAT_OBJ" "$@" \
  "$WASM_BB_RTLIB" -L"$WASM_BB_SYSROOT/lib" -lc
EOS
chmod +x "${WORK}/bin/zcc"

cat > "${WORK}/bin/zld" <<'EOS'
#!/bin/bash
# Generated by tools/wasm-linux/build-busybox.sh: wasm-ld relocatable driver.
args=()
for x in "$@"; do
  case "$x" in
    -r|-nostdlib|-m|elf_*) ;;
    *) args+=("$x") ;;
  esac
done
exec "$WASM_BB_LD" --relocatable "${args[@]}"
EOS
chmod +x "${WORK}/bin/zld"

PHASE=compat
"${WORK}/bin/zcc" -O2 -c "${COMPAT_DIR}/wasm-compat.c" -o "${WORK}/wasm-compat.o" \
  2>"${WORK}/compat.log" \
  || { cat "${WORK}/compat.log" >&2; die "compiling busybox-compat/wasm-compat.c failed"; }

# ---------------------------------------------------------------------------
# Build.  BusyBox's own final link is used (the wrapper makes it produce the
# static wasm module), so a clean make exit really means the module linked.
# ---------------------------------------------------------------------------
PHASE=make
echo "wasm-linux: make -j${JOBS} (log: ${LOG})"
if ! (cd "${SRC}" && make -j"${JOBS}" \
        CC="${WORK}/bin/zcc" LD="${WORK}/bin/zld" AR="${LLVM_AR}" \
        HOSTCC="${HOSTCC}" SKIP_STRIP=y) > "${LOG}" 2>&1; then
  echo "---- first error in ${LOG} ----" >&2
  grep -m1 -nE 'error:|fatal error:|undefined symbol|wasm-validator error' "${LOG}" >&2 || true
  echo "---- tail of ${LOG} ----" >&2
  tail -n 30 "${LOG}" >&2 || true
  die "BusyBox build failed (full log: ${LOG})"
fi
[ -s "${SRC}/busybox_unstripped" ] || die "make succeeded but ${SRC}/busybox_unstripped is missing"

# ---------------------------------------------------------------------------
# Publish + stamp
# ---------------------------------------------------------------------------
PHASE=publish
cp "${SRC}/busybox_unstripped" "${OUT}.tmp" || die "could not copy busybox_unstripped"
mv "${OUT}.tmp" "${OUT}"
compute_stamp > "${STAMP}.tmp"
mv "${STAMP}.tmp" "${STAMP}"

SIZE="$(wc -c < "${OUT}")"
echo "wasm-linux: BusyBox ${BUSYBOX_VER} ready: ${OUT} (${SIZE} bytes)"
echo "  applets   : ${#APPLETS[@]} (${APPLETS[*]})"
echo "  imports   : linux.syscall, linux.get_thread_area (verified by check-busybox.mjs)"
echo "  log       : ${LOG}"
echo "  stamp     : ${STAMP}"
