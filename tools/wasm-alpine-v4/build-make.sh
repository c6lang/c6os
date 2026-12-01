#!/usr/bin/env bash
#
# Cross-build GNU make 4.4.1 to wasm32-linux and smoke-test it under
# tools/wasm-linux/linux-host.mjs (V4 "real package" step of
# docs/wasm-linux-generic-design.md).
#
# Discipline follows tools/wasm-git/build-git.sh:
#   - source tools/wasm-alpine-v4/pins.env, verify the make tarball against the
#     APKBUILD sha512, and fetch the APKBUILD from the *exact* pinned aports
#     commit (no git commands, no floating branch checkout);
#   - verify the cached digest on EVERY run, so a corrupt cache is fatal;
#   - re-extract a pristine source tree on every real build; config.sub is
#     checked/patched in that scratch tree only, never in the repo;
#   - clang --target=wasm32 -matomics -mbulk-memory --sysroot=<musl sysroot>,
#     musl crt1.o + libc.a + wasm32 compiler-rt, wasm-ld link recipe identical
#     to build-git.sh (no WASI, no env imports);
#   - cache key covers script, pins, compat sources, sysroot and builtins;
#     WASM_ALPINE_MAKE_FORCE=1 forces a clean rebuild;
#   - the published make.wasm is accepted only if its imports are exactly
#     linux.syscall / linux.get_thread_area and it exits 0 for
#     `make -n -f /Makefile all` with a one-rule guest makefile.
#
# A full recipe (`make -f /Makefile all`) is NOT expected to work: the host has
# no fork/exec yet, so the compat fork() returns -1/ENOSYS.  The dry run is the
# honest boundary of this slice; no recipe result is faked.
#
# Environment overrides (mirrors build-git.sh):
#   WASM_ALPINE_MAKE_BUILD_DIR   output/cache root (default <repo>/build/wasm-alpine-v4)
#   WASM_ALPINE_MAKE_SYSROOT     explicit musl wasm32 sysroot (never rebuilt here)
#   WASM_LINUX_BUILD_DIR         sysroot root (default <repo>/build/wasm-linux)
#   WASM_LINUX_COMPILER_RT       wasm32 libclang_rt.builtins*.a
#   WASM_LINUX_AR                llvm-ar
#   MUSL_CC / MUSL_LD            clang / wasm-ld
#   WASM_ALPINE_MAKE_PROXY       proxy URL for source fetches (auto-fallback to
#                                localhost:2334 when a direct fetch fails)
#   JOBS                         host make parallelism (default nproc)
#   WASM_ALPINE_MAKE_FORCE=1     ignore the stamp and rebuild from scratch
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-make failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
PINS="${TOOLS_DIR}/pins.env"
COMPAT="${TOOLS_DIR}/compat/wasm-make-compat.c"
COMPAT_H="${TOOLS_DIR}/compat/wasm-make-compat.h"
HOST_JS="${REPO_ROOT}/tools/wasm-linux/linux-host.mjs"

BUILD_ROOT="${WASM_ALPINE_MAKE_BUILD_DIR:-${REPO_ROOT}/build/wasm-alpine-v4}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
CACHE="${BUILD_ROOT}/cache"
SRC="${BUILD_ROOT}/make-src"
BIN="${BUILD_ROOT}/bin"
OUT_DIR="${BUILD_ROOT}/make"
OUT="${OUT_DIR}/make.wasm"
LOG="${BUILD_ROOT}/make.log"
STAMP="${OUT_DIR}/make.stamp"
COMPAT_OBJ="${BUILD_ROOT}/wasm-make-compat.o"
HOST_TRIPLE="wasm32-unknown-linux-musl"

MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_ALPINE_MAKE_FORCE:-0}"

mkdir -p "${CACHE}" "${BIN}" "${OUT_DIR}"
[ -f "${PINS}" ] || die "missing ${PINS}"
[ -f "${COMPAT}" ] || die "missing ${COMPAT}"
[ -f "${COMPAT_H}" ] || die "missing ${COMPAT_H}"
# shellcheck source=pins.env
source "${PINS}"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | awk '{print $NF}'
  else die "no sha256 tool found (sha256sum / shasum / openssl)"; fi
}
sha512_file() {
  if command -v sha512sum >/dev/null 2>&1; then sha512sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 512 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha512 "$1" | awk '{print $NF}'
  else die "no sha512 tool found (sha512sum / shasum / openssl)"; fi
}

# Fetch without mutating an already-verified cache entry.  The github raw pin
# needs the local mixed proxy on this host; honour an explicit override first,
# then direct, then the known local proxy as a fallback.
fetch_url() {
  local url="$1" dest="$2" proxy_used=""
  rm -f "${dest}.part"
  if [ -n "${WASM_ALPINE_MAKE_PROXY:-}" ]; then
    curl -fsSL --retry 3 --connect-timeout 20 \
      -x "${WASM_ALPINE_MAKE_PROXY}" -o "${dest}.part" "${url}" 2>/dev/null \
      && proxy_used=" (proxy ${WASM_ALPINE_MAKE_PROXY})" \
      || die "download failed via ${WASM_ALPINE_MAKE_PROXY}: ${url}"
  elif curl -fsSL --retry 3 --connect-timeout 20 \
      -o "${dest}.part" "${url}" 2>/dev/null; then
    :
  elif curl -fsSL --retry 2 --connect-timeout 10 \
      -x http://localhost:2334 -o "${dest}.part" "${url}" 2>/dev/null; then
    proxy_used=" (proxy localhost:2334)"
  else
    die "download failed: ${url}"
  fi
  mv "${dest}.part" "${dest}"
  echo "${proxy_used}"
}

echo "wasm-alpine-v4: GNU make ${APK_MAKE_PKGVER} -> wasm32-linux (dry-run slice)"
echo "  build root: ${BUILD_ROOT}"

# ---------------------------------------------------------------------------
# Pins: exact aports commit, APKBUILD source URL + sha512, tarball digest.
# ---------------------------------------------------------------------------
PHASE=pins
[[ "${APK_APORTS_COMMIT}" =~ ^[0-9a-f]{40}$ ]] \
  || die "APK_APORTS_COMMIT is not a 40-hex commit: ${APK_APORTS_COMMIT}"
[ "${APK_MAKE_PKGVER}" = "4.4.1" ] \
  || die "this script targets make 4.4.1, pins.env says ${APK_MAKE_PKGVER}"
[[ "${APK_MAKE_SHA512}" =~ ^[0-9a-f]{128}$ ]] \
  || die "APK_MAKE_SHA512 is not a 128-hex APKBUILD digest"

APKBUILD_URL="https://raw.githubusercontent.com/alpinelinux/aports/${APK_APORTS_COMMIT}/main/make/APKBUILD"
APKBUILD="${CACHE}/APKBUILD.make.${APK_APORTS_COMMIT}"
proxy_note="$(fetch_url "${APKBUILD_URL}" "${APKBUILD}")"
apk_ver="$(sed -n 's/^pkgver=//p' "${APKBUILD}" | head -1)"
apk_rel="$(sed -n 's/^pkgrel=//p' "${APKBUILD}" | head -1)"
apk_source="$(sed -n 's/^source="//p' "${APKBUILD}" | head -1 | sed 's/"$//')"
apk_source="${apk_source//\$pkgver/${APK_MAKE_PKGVER}}"
apk_sha512="$(grep -m1 -oE '[0-9a-f]{128}' "${APKBUILD}" | head -1 || true)"
[ "${apk_ver}" = "${APK_MAKE_PKGVER}" ] \
  || die "APKBUILD pkgver ${apk_ver} != pins ${APK_MAKE_PKGVER}"
[ "${apk_rel}" = "${APK_MAKE_PKGREL}" ] \
  || die "APKBUILD pkgrel ${apk_rel} != pins ${APK_MAKE_PKGREL}"
[ "${apk_source}" = "${APK_MAKE_SOURCE_URL}" ] \
  || die "APKBUILD source ${apk_source} != pins ${APK_MAKE_SOURCE_URL}"
[ "${apk_sha512}" = "${APK_MAKE_SHA512}" ] \
  || die "APKBUILD sha512 ${apk_sha512} != pins ${APK_MAKE_SHA512}"
echo "  aports    : ${APK_APORTS_COMMIT} (${APK_APORTS_BRANCH}) APKBUILD verified${proxy_note}"
echo "  make pin  : ${apk_ver}-r${apk_rel} sha512 ${apk_sha512}"

TARBALL="${CACHE}/make-${APK_MAKE_PKGVER}.tar.gz"
if [ ! -f "${TARBALL}" ]; then
  proxy_note="$(fetch_url "${APK_MAKE_SOURCE_URL}" "${TARBALL}")"
  echo "  download  : ${APK_MAKE_SOURCE_URL}${proxy_note}"
fi
got_sha512="$(sha512_file "${TARBALL}")"
[ "${got_sha512}" = "${APK_MAKE_SHA512}" ] \
  || die "sha512 mismatch for ${TARBALL}: got ${got_sha512}, want ${APK_MAKE_SHA512}"
echo "  tarball   : ${TARBALL} (sha512 MATCH)"

# ---------------------------------------------------------------------------
# Sysroot + toolchain (same resolution policy as tools/wasm-git/build-git.sh).
# ---------------------------------------------------------------------------
PHASE=sysroot
if [ -n "${WASM_ALPINE_MAKE_SYSROOT:-}" ]; then
  SYSROOT_SRC="explicit"
  SYSROOT="${WASM_ALPINE_MAKE_SYSROOT}"
else
  SYSROOT_SRC="build-musl"
  SYSROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}/sysroot"
fi
for f in include/stdio.h lib/libc.a lib/crt1.o; do
  [ -f "${SYSROOT}/${f}" ] || die "incomplete sysroot ${SYSROOT}: missing ${f}"
done
echo "  sysroot   : ${SYSROOT} (${SYSROOT_SRC})"

PHASE=toolchain
command -v "${MUSL_CC}" >/dev/null 2>&1 || die "MUSL_CC '${MUSL_CC}' not found"
if [ -z "${MUSL_LD}" ]; then MUSL_LD="$(command -v wasm-ld 2>/dev/null || true)"; fi
if [ -z "${MUSL_LD}" ]; then
  MUSL_LD="$("${MUSL_CC}" --target=wasm32 -print-prog-name=wasm-ld 2>/dev/null || true)"
  [ -n "${MUSL_LD}" ] && [ -x "${MUSL_LD}" ] || MUSL_LD=""
fi
[ -n "${MUSL_LD}" ] || die "wasm-ld not found (install LLVM wasm-ld or set MUSL_LD)"
MUSL_LD="$(command -v "${MUSL_LD}")"
LLVM_AR="${WASM_LINUX_AR:-}"
if [ -z "${LLVM_AR}" ]; then
  LLVM_AR="$("${MUSL_CC}" --target=wasm32 -print-prog-name=llvm-ar 2>/dev/null || true)"
fi
if [ -z "${LLVM_AR}" ] || ! command -v "${LLVM_AR}" >/dev/null 2>&1; then
  LLVM_AR="$(command -v llvm-ar 2>/dev/null || command -v ar 2>/dev/null || true)"
fi
[ -n "${LLVM_AR}" ] || die "llvm-ar/ar not found (set WASM_LINUX_AR)"
LLVM_AR="$(command -v "${LLVM_AR}")"

resolve_builtins() {
  local f resdir
  if [ -n "${WASM_LINUX_COMPILER_RT:-}" ]; then
    [ -f "${WASM_LINUX_COMPILER_RT}" ] \
      || die "WASM_LINUX_COMPILER_RT=${WASM_LINUX_COMPILER_RT} does not exist"
    printf '%s\n' "${WASM_LINUX_COMPILER_RT}"
    return 0
  fi
  resdir="$("${MUSL_CC}" --print-resource-dir 2>/dev/null || true)"
  for f in \
    "${resdir:-/nonexistent}"/lib/wasm32-unknown-unknown/libclang_rt.builtins*.a \
    "${resdir:-/nonexistent}"/lib/wasm32-*/libclang_rt.builtins*.a \
    "${WASI_SDK_PATH:-/nonexistent}"/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a \
    "${BUILD_ROOT}/../wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-*/libclang_rt.builtins*.a \
    "${REPO_ROOT}/build/wasm-alpine/toolchain/wasi-sdk/lib/clang/"*/lib/wasm32-*/libclang_rt.builtins*.a \
    /usr/lib/llvm-*/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a
  do
    if [ -f "${f}" ]; then printf '%s\n' "${f}"; return 0; fi
  done
  return 1
}
RTLIB="$(resolve_builtins || true)"
[ -n "${RTLIB}" ] || die "wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT"
echo "  compiler  : ${MUSL_CC} ($("${MUSL_CC}" --version 2>/dev/null | head -1))"
echo "  linker    : ${MUSL_LD}"
echo "  archiver  : ${LLVM_AR}"
echo "  builtins  : ${RTLIB}"

CONFIGURE_FLAGS=(
  "--host=${HOST_TRIPLE}"
  "--prefix=/usr"
  "--disable-nls"
  "--disable-job-server"
  "--disable-posix-spawn"
  "--disable-load"
)

compute_stamp() {
  echo "aports_commit: ${APK_APORTS_COMMIT}"
  echo "make_pin: ${APK_MAKE_PKGVER}-r${APK_MAKE_PKGREL} ${APK_MAKE_SHA512}"
  echo "pins_sha256: $(sha256_file "${PINS}")"
  echo "script_sha256: $(sha256_file "${BASH_SOURCE[0]}")"
  echo "compat_sha256: $(sha256_file "${COMPAT}")$(sha256_file "${COMPAT_H}")"
  echo "sysroot_libc: $(sha256_file "${SYSROOT}/lib/libc.a")"
  echo "sysroot_crt1: $(sha256_file "${SYSROOT}/lib/crt1.o")"
  echo "builtins: $(basename "${RTLIB}") $(sha256_file "${RTLIB}")"
  echo "musl_cc: $("${MUSL_CC}" --version 2>/dev/null | head -1)"
  echo "musl_ld: $("${MUSL_LD}" --version 2>/dev/null | head -1)"
  echo "configure: ${CONFIGURE_FLAGS[*]}"
}

# ---------------------------------------------------------------------------
# Cache check: recomputing the stamp is cheap; rebuilding is not.
# ---------------------------------------------------------------------------
PHASE=cache
CUR_STAMP="$(compute_stamp)"
if [ "${FORCE}" != "1" ] && [ -s "${OUT}" ] && [ -f "${STAMP}" ] \
   && [ "${CUR_STAMP}" = "$(cat "${STAMP}")" ]; then
  echo "wasm-make: cached module ${OUT} ($(wc -c < "${OUT}") bytes)"
  echo "wasm-make: set WASM_ALPINE_MAKE_FORCE=1 to rebuild"
else
  if [ "${FORCE}" = "1" ]; then
    echo "  rebuild   : WASM_ALPINE_MAKE_FORCE=1"
    rm -f "${OUT}" "${STAMP}"
  fi

  # -------------------------------------------------------------------------
  # Pristine tree; config.sub is only ever touched here (never in the repo).
  # -------------------------------------------------------------------------
  PHASE=extract
  rm -rf "${SRC}"
  mkdir -p "${SRC}"
  tar -xzf "${TARBALL}" -C "${SRC}" --strip-components=1 \
    || die "could not extract ${TARBALL}"
  [ -f "${SRC}/configure" ] && [ -f "${SRC}/Makefile.in" ] \
    || die "extracted make tree is incomplete"
  echo "  source    : ${SRC} (pristine re-extract)"

  PHASE=config-sub
  CONFIG_SUB="${SRC}/build-aux/config.sub"
  [ -f "${CONFIG_SUB}" ] || die "no build-aux/config.sub in the make tarball"
  cs_origin="tarball"
  cs_result="$(bash "${CONFIG_SUB}" "${HOST_TRIPLE}" 2>/dev/null || true)"
  if [ "${cs_result}" != "${HOST_TRIPLE}" ]; then
    [ -f /usr/share/misc/config.sub ] \
      || die "bundled config.sub rejects ${HOST_TRIPLE} and no system copy exists"
    cp /usr/share/misc/config.sub "${CONFIG_SUB}"
    chmod +x "${CONFIG_SUB}"
    cs_origin="system copy"
    cs_result="$(bash "${CONFIG_SUB}" "${HOST_TRIPLE}" 2>/dev/null || true)"
  fi
  [ "${cs_result}" = "${HOST_TRIPLE}" ] \
    || die "config.sub still rejects ${HOST_TRIPLE}: '${cs_result}'"
  echo "  config.sub: scratch ${cs_origin} accepts ${HOST_TRIPLE}"

  # -------------------------------------------------------------------------
  # Generated CC wrapper.  Compile tests get the declare-only fork header;
  # -E (including gnulib's flag probe, which parses the preprocessed text)
  # and -print-* probes stay untouched.  Link tests and the final binary get
  # musl startup, libc, the compat object and compiler-rt.
  # -------------------------------------------------------------------------
  PHASE=wrappers
  export WASM_ALPINE_MAKE_SYSROOT="${SYSROOT}"
  export WASM_ALPINE_MAKE_LD="${MUSL_LD}"
  export WASM_ALPINE_MAKE_RTLIB="${RTLIB}"
  export WASM_ALPINE_MAKE_CRT1="${SYSROOT}/lib/crt1.o"
  export WASM_ALPINE_MAKE_COMPAT_OBJ="${COMPAT_OBJ}"
  export WASM_ALPINE_MAKE_COMPAT_H="${COMPAT_H}"
  cat > "${BIN}/wasm-make-cc" <<'EOS'
#!/usr/bin/env bash
# Generated by tools/wasm-alpine-v4/build-make.sh: wasm32-linux cross CC.
# Compile-only probes force-include a declare-only fork header (musl-wasm hides
# fork behind #ifndef __wasm__).  -E stays plain: gnulib reads its preprocessed
# output as compiler flags.  Link probes and the final make binary use musl's
# crt1.o/libc.a and the local fork/signal compat object; no WASI.
COMMON=(--target=wasm32 -matomics -mbulk-memory --sysroot="$WASM_ALPINE_MAKE_SYSROOT")
mode=link
for a in "$@"; do
  case "$a" in
    -E) mode=passthru ;;
    -c|-S|-M|-MM) mode=compile ;;
    -print-*|-dumpmachine|-dumpversion|--version|--help|-v) mode=passthru ;;
  esac
done
if [ "$mode" = passthru ]; then exec clang "$@"; fi
if [ "$mode" = compile ]; then
  exec clang "${COMMON[@]}" -include "$WASM_ALPINE_MAKE_COMPAT_H" "$@"
fi
exec clang "${COMMON[@]}" -fuse-ld="$WASM_ALPINE_MAKE_LD" \
  -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  "$WASM_ALPINE_MAKE_CRT1" "$WASM_ALPINE_MAKE_COMPAT_OBJ" "$@" \
  "$WASM_ALPINE_MAKE_RTLIB" -lc
EOS
  chmod +x "${BIN}/wasm-make-cc"

  PHASE=compat
  "${BIN}/wasm-make-cc" -O2 -c "${COMPAT}" -o "${COMPAT_OBJ}" \
    || die "compiling ${COMPAT} failed"
  echo "  compat    : ${COMPAT_OBJ} (fork -> ENOSYS, no linux.copy_siginfo import)"

  # -------------------------------------------------------------------------
  # configure + host make, both captured in make.log.
  # -------------------------------------------------------------------------
  PHASE=configure
  : > "${LOG}"
  if ! ( cd "${SRC}" && CC="${BIN}/wasm-make-cc" CFLAGS="-O2 -fno-strict-aliasing" \
       ./configure "${CONFIGURE_FLAGS[@]}" ) >>"${LOG}" 2>&1; then
    echo "---- configure error tail (${LOG}) ----" >&2
    tail -n 40 "${LOG}" >&2 || true
    die "configure failed (full log: ${LOG})"
  fi
  echo "  configure : OK (${CONFIGURE_FLAGS[*]})"

  PHASE=make
  if ! ( cd "${SRC}" && make -j"${JOBS}" ) >>"${LOG}" 2>&1; then
    echo "---- first error in ${LOG} ----" >&2
    grep -m1 -nE 'error:|fatal error:|undefined symbol|wasm-ld: error|wasm-validator error' "${LOG}" >&2 || true
    echo "---- tail of ${LOG} ----" >&2
    tail -n 40 "${LOG}" >&2 || true
    die "make build failed (full log: ${LOG})"
  fi
  [ -s "${SRC}/make" ] || die "make succeeded but ${SRC}/make is missing"

  PHASE=publish
  cp "${SRC}/make" "${OUT}.tmp" || die "could not copy the linked make binary"
  mv "${OUT}.tmp" "${OUT}"
  compute_stamp > "${STAMP}.tmp"
  mv "${STAMP}.tmp" "${STAMP}"
  echo "  published : ${OUT} ($(wc -c < "${OUT}") bytes)"
  echo "  log       : ${LOG}"
  echo "  stamp     : ${STAMP}"
fi

# ---------------------------------------------------------------------------
# Acceptance: import surface + a real dry-run under linux-host.mjs.
# ---------------------------------------------------------------------------
PHASE=verify
node -e '
const fs = require("fs");
const wasm = process.argv[1];
const m = new WebAssembly.Module(fs.readFileSync(wasm));
const imports = WebAssembly.Module.imports(m);
const exports = WebAssembly.Module.exports(m);
const allowed = new Set(["linux.syscall", "linux.get_thread_area"]);
console.log("  imports   : " + (imports.map(i => `${i.module}.${i.name}`).join(", ") || "(none)"));
console.log("  exports   : " + exports.map(e => `${e.name}:${e.kind}`).join(", "));
for (const imp of imports) {
  if (imp.kind !== "function" || !allowed.has(`${imp.module}.${imp.name}`)) {
    console.error(`FAIL: unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
    process.exit(1);
  }
}
const names = new Set(exports.map(e => e.name));
for (const name of ["_start"]) {
  if (!names.has(name)) { console.error(`FAIL: missing export ${name}`); process.exit(1); }
}
if (!exports.some(e => e.kind === "memory")) {
  console.error("FAIL: module exports no memory"); process.exit(1);
}
' "${OUT}" || die "module import/export check failed"

smoke_root="$(mktemp -d "${TMPDIR:-/tmp}/wasm-make-smoke.XXXXXX")"
trap 'rc=$?; rm -rf "${smoke_root:-}"; if [ "$rc" -ne 0 ]; then echo "ERROR: build-make failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT
printf '.PHONY: all\nall:\n\t@echo RECIPE_RAN > ran\n' > "${smoke_root}/Makefile"
smoke_rc=0
WASM_LINUX_ROOT="${smoke_root}" WASM_LINUX_CWD=/ \
  node "${HOST_JS}" --root "${smoke_root}" "${OUT}" -n -f /Makefile all \
  >"${BUILD_ROOT}/make-smoke.stdout" 2>"${BUILD_ROOT}/make-smoke.stderr" \
  || smoke_rc=$?
echo "  smoke     : make -n -f /Makefile all -> exit ${smoke_rc}"
if [ "${smoke_rc}" -ne 0 ]; then
  echo "---- guest stderr ----" >&2
  tail -n 30 "${BUILD_ROOT}/make-smoke.stderr" >&2 || true
  die "dry-run smoke failed with exit ${smoke_rc}"
fi
if [ -e "${smoke_root}/ran" ]; then
  die "recipe ran during make -n (ran marker exists)"
fi
echo "  smoke     : no recipe spawned (ran marker absent)"
echo "PASS: wasm make 4.4.1 builds and dry-runs under linux-host.mjs"
