#!/usr/bin/env bash
#
# Reproducible Alpine-subset cross-build: coreutils 9.5 `echo`, `cat`, `ls`,
# `mkdir`, `rm`, `cp`, `mv`, `printf`, `test` to wasm32-linux, smoke-tested
# under tools/wasm-linux/linux-host.mjs.
#
# Scope / justification (see SUBSET-MANIFEST.md):
#   Alpine's coreutils APKBUILD at the pins.env aports commit is fetched and
#   byte-checked, but its build() needs abuild plus host -dev packages
#   (acl, attr, utmps, openssl) and `perl`, none of which exist in this wasm
#   cross environment.  We therefore reuse the APKBUILD's *source pin* and
#   digest, then cross-build nine unmodified upstream applets directly from
#   the pinned tarball with the exact flags recorded in SUBSET-MANIFEST.md.
#   No apk/abuild is emulated and no other coreutils program is claimed.
#
# Discipline follows build-make.sh:
#   - source pins.env; fetch the APKBUILD from the exact pinned aports commit;
#     verify pkgver/pkgrel/source URL/sha512 against the pins on every run;
#     also verify the pinned (unused) renameat2 patch digest;
#   - verify the cached tarball digest on EVERY run, so a corrupt cache is
#     fatal; re-extract a pristine source tree on every real build;
#   - clang --target=wasm32 -matomics -mbulk-memory --sysroot=<musl sysroot>,
#     musl crt1.o + libc.a + wasm32 compiler-rt, wasm-ld link recipe identical
#     to build-make.sh (no WASI);
#   - cache key covers script, pins, compat sources (embedded heredocs),
#     sysroot, builtins and compiler versions; WASM_ALPINE_SUBSET_FORCE=1
#     forces a clean rebuild;
#   - each published binary is accepted only if its imports are exactly
#     linux.syscall / linux.get_thread_area and its smoke output matches the
#     expected bytes with exit 0.
#
# Environment overrides:
#   WASM_ALPINE_SUBSET_BUILD_DIR   output/cache root (default <repo>/build/wasm-alpine-v4)
#   WASM_ALPINE_SUBSET_SYSROOT     explicit musl wasm32 sysroot (never rebuilt here)
#   WASM_LINUX_BUILD_DIR           sysroot root (default <repo>/build/wasm-linux)
#   WASM_LINUX_COMPILER_RT         wasm32 libclang_rt.builtins*.a
#   WASM_LINUX_AR                  llvm-ar
#   MUSL_CC / MUSL_LD              clang / wasm-ld
#   WASM_ALPINE_SUBSET_PROXY       proxy URL for source fetches (auto-fallback to
#                                  localhost:2334 when a direct fetch fails)
#   JOBS                           host make parallelism (default nproc)
#   WASM_ALPINE_SUBSET_FORCE=1     ignore the stamp and rebuild from scratch
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-subset failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
PINS="${TOOLS_DIR}/pins.env"
HOST_JS="${REPO_ROOT}/tools/wasm-linux/linux-host.mjs"

BUILD_ROOT="${WASM_ALPINE_SUBSET_BUILD_DIR:-${REPO_ROOT}/build/wasm-alpine-v4}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
CACHE="${BUILD_ROOT}/cache"
SRC="${BUILD_ROOT}/coreutils-src"
BIN="${BUILD_ROOT}/bin"
OUT_DIR="${BUILD_ROOT}/subset"
LOG="${BUILD_ROOT}/coreutils-subset.log"
STAMP="${OUT_DIR}/subset.stamp"
COMPAT_H="${BIN}/wasm-coreutils-compat.h"
COMPAT_C="${BIN}/wasm-coreutils-compat.c"
COMPAT_OBJ="${BIN}/wasm-coreutils-compat.o"
HOST_TRIPLE="wasm32-unknown-linux-musl"
APPLETS=(echo cat ls mkdir rm cp mv printf test)

MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_ALPINE_SUBSET_FORCE:-0}"

mkdir -p "${CACHE}" "${BIN}" "${OUT_DIR}"
[ -f "${PINS}" ] || die "missing ${PINS}"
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

# Never mutate an already-verified cache entry: download to .part first.
fetch_url() {
  local url="$1" dest="$2" proxy_used=""
  rm -f "${dest}.part"
  if [ -n "${WASM_ALPINE_SUBSET_PROXY:-}" ]; then
    curl -fsSL --retry 3 --connect-timeout 20 \
      -x "${WASM_ALPINE_SUBSET_PROXY}" -o "${dest}.part" "${url}" 2>/dev/null \
      && proxy_used=" (proxy ${WASM_ALPINE_SUBSET_PROXY})" \
      || die "download failed via ${WASM_ALPINE_SUBSET_PROXY}: ${url}"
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

echo "wasm-alpine-v4: coreutils ${APK_COREUTILS_PKGVER} subset (${APPLETS[*]}) -> wasm32-linux"
echo "  build root: ${BUILD_ROOT}"

# ---------------------------------------------------------------------------
 # Pins: exact aports commit, APKBUILD source URL + sha512, tarball digest.
# ---------------------------------------------------------------------------
PHASE=pins
[[ "${APK_APORTS_COMMIT}" =~ ^[0-9a-f]{40}$ ]] \
  || die "APK_APORTS_COMMIT is not a 40-hex commit: ${APK_APORTS_COMMIT}"
[ "${APK_COREUTILS_PKGVER}" = "9.5" ] \
  || die "this script targets coreutils 9.5, pins.env says ${APK_COREUTILS_PKGVER}"
[[ "${APK_COREUTILS_SHA512}" =~ ^[0-9a-f]{128}$ ]] \
  || die "APK_COREUTILS_SHA512 is not a 128-hex APKBUILD digest"
[[ "${APK_COREUTILS_LOCAL_SHA512}" =~ ^[0-9a-f]{128}$ ]] \
  || die "APK_COREUTILS_LOCAL_SHA512 is not a 128-hex patch digest"

APKBUILD_URL="https://raw.githubusercontent.com/alpinelinux/aports/${APK_APORTS_COMMIT}/main/coreutils/APKBUILD"
APKBUILD="${CACHE}/APKBUILD.coreutils.${APK_APORTS_COMMIT}"
proxy_note="$(fetch_url "${APKBUILD_URL}" "${APKBUILD}")"
apk_ver="$(sed -n 's/^pkgver=//p' "${APKBUILD}" | head -1)"
apk_rel="$(sed -n 's/^pkgrel=//p' "${APKBUILD}" | head -1)"
apk_source="$(sed -n 's/^source="//p' "${APKBUILD}" | head -1 | sed 's/"$//')"
apk_source="${apk_source//\$pkgver/${APK_COREUTILS_PKGVER}}"
apk_sha512="$(grep -m1 -oE '[0-9a-f]{128}' "${APKBUILD}" | head -1 || true)"
[ "${apk_ver}" = "${APK_COREUTILS_PKGVER}" ] \
  || die "APKBUILD pkgver ${apk_ver} != pins ${APK_COREUTILS_PKGVER}"
[ "${apk_rel}" = "${APK_COREUTILS_PKGREL}" ] \
  || die "APKBUILD pkgrel ${apk_rel} != pins ${APK_COREUTILS_PKGREL}"
[ "${apk_source}" = "${APK_COREUTILS_SOURCE_URL}" ] \
  || die "APKBUILD source ${apk_source} != pins ${APK_COREUTILS_SOURCE_URL}"
[ "${apk_sha512}" = "${APK_COREUTILS_SHA512}" ] \
  || die "APKBUILD sha512 ${apk_sha512} != pins ${APK_COREUTILS_SHA512}"
echo "  aports    : ${APK_APORTS_COMMIT} (${APK_APORTS_BRANCH}) APKBUILD verified${proxy_note}"
echo "  coreutils : ${apk_ver}-r${apk_rel} sha512 ${apk_sha512}"

# The APKBUILD's only local source is a fakeroot renameat2 patch used by cp;
# verify the pinned copy but do not apply it (cp builds without it and the
# guest host has no fakeroot renameat2).
PATCH_URL="https://raw.githubusercontent.com/alpinelinux/aports/${APK_APORTS_COMMIT}/main/coreutils/${APK_COREUTILS_LOCAL_SOURCES}"
PATCH="${CACHE}/coreutils-${APK_COREUTILS_LOCAL_SOURCES}.${APK_APORTS_COMMIT}"
proxy_note="$(fetch_url "${PATCH_URL}" "${PATCH}")"
patch_sha512="$(sha512_file "${PATCH}")"
[ "${patch_sha512}" = "${APK_COREUTILS_LOCAL_SHA512}" ] \
  || die "sha512 mismatch for ${PATCH}: got ${patch_sha512}, want ${APK_COREUTILS_LOCAL_SHA512}"
echo "  patch     : ${APK_COREUTILS_LOCAL_SOURCES} sha512 MATCH (unused by this subset)${proxy_note}"

TARBALL="${CACHE}/coreutils-${APK_COREUTILS_PKGVER}.tar.xz"
if [ ! -f "${TARBALL}" ]; then
  proxy_note="$(fetch_url "${APK_COREUTILS_SOURCE_URL}" "${TARBALL}")"
  echo "  download  : ${APK_COREUTILS_SOURCE_URL}${proxy_note}"
fi
got_sha512="$(sha512_file "${TARBALL}")"
[ "${got_sha512}" = "${APK_COREUTILS_SHA512}" ] \
  || die "sha512 mismatch for ${TARBALL}: got ${got_sha512}, want ${APK_COREUTILS_SHA512}"
echo "  tarball   : ${TARBALL} (sha512 MATCH)"

# ---------------------------------------------------------------------------
 # Sysroot + toolchain (same resolution policy as build-make.sh).
# ---------------------------------------------------------------------------
PHASE=sysroot
if [ -n "${WASM_ALPINE_SUBSET_SYSROOT:-}" ]; then
  SYSROOT_SRC="explicit"
  SYSROOT="${WASM_ALPINE_SUBSET_SYSROOT}"
else
  SYSROOT_SRC="build-musl"
  SYSROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}/sysroot"
fi
for f in include/stdio.h include/wchar.h lib/libc.a lib/crt1.o; do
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
    /usr/lib/llvm-*/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a \
    /tmp/wasm-alpine/wasi-sdk-29/lib/clang/*/lib/wasm32-*/libclang_rt.builtins*.a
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
  "--enable-no-install-program=hostname,su,kill,uptime"
)

compute_stamp() {
  # The compat header/source are heredocs in this script, so its digest covers
  # them; the generated CC wrapper is derived from the toolchain paths above.
  echo "aports_commit: ${APK_APORTS_COMMIT}"
  echo "coreutils_pin: ${APK_COREUTILS_PKGVER}-r${APK_COREUTILS_PKGREL} ${APK_COREUTILS_SHA512}"
  echo "patch_pin: ${APK_COREUTILS_LOCAL_SHA512}"
  echo "pins_sha256: $(sha256_file "${PINS}")"
  echo "script_sha256: $(sha256_file "${BASH_SOURCE[0]}")"
  echo "applet_list: ${APPLETS[*]}"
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
cached=1
for p in "${APPLETS[@]}"; do
  [ -s "${OUT_DIR}/${p}.wasm" ] || cached=0
done
if [ "${FORCE}" != "1" ] && [ "${cached}" = "1" ] && [ -f "${STAMP}" ] \
   && [ "${CUR_STAMP}" = "$(cat "${STAMP}")" ]; then
  echo "coreutils-subset: cached modules in ${OUT_DIR}"
  for p in "${APPLETS[@]}"; do
    echo "  cached    : ${p}.wasm ($(wc -c < "${OUT_DIR}/${p}.wasm") bytes)"
  done
  echo "coreutils-subset: set WASM_ALPINE_SUBSET_FORCE=1 to rebuild"
else
  if [ "${FORCE}" = "1" ]; then
    echo "  rebuild   : WASM_ALPINE_SUBSET_FORCE=1"
  fi
  rm -f "${STAMP}"

  # -------------------------------------------------------------------------
  # Pristine tree; any patch is applied only here (never in the repo).
  # -------------------------------------------------------------------------
  PHASE=extract
  rm -rf "${SRC}"
  mkdir -p "${SRC}"
  tar -xJf "${TARBALL}" -C "${SRC}" --strip-components=1 \
    || die "could not extract ${TARBALL}"
  [ -f "${SRC}/configure" ] && [ -f "${SRC}/Makefile.in" ] \
    || die "extracted coreutils tree is incomplete"
  echo "  source    : ${SRC} (pristine re-extract)"

  PHASE=config-sub
  CONFIG_SUB="${SRC}/build-aux/config.sub"
  [ -f "${CONFIG_SUB}" ] || die "no build-aux/config.sub in the coreutils tarball"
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
  # Generated compat sources (self-contained: no new repo files besides this
  # script and SUBSET-MANIFEST.md).  See the manifest for the rationale of
  # each shim; none of them fakes an applet's output.
  # -------------------------------------------------------------------------
  PHASE=compat
  cat > "${COMPAT_H}" <<'EOS'
#ifndef WASM_CU_COMPAT_H
#define WASM_CU_COMPAT_H
/* Minimal musl-wasm compatibility shims for coreutils 9.5 gnulib sources.
 * Generated by tools/wasm-alpine-v4/build-subset.sh; do not edit in the repo. */
#if defined(__has_include)
# if __has_include(<config.h>)
#  include <config.h>   /* generated by configure; absent during its probes */
# endif
#endif
#include <stdio.h>
#include <limits.h>
#include <sys/types.h>
#include <errno.h>
static inline pid_t fork(void) { errno = ENOSYS; return -1; }
#ifndef unreachable
# define unreachable() __builtin_unreachable()
#endif
#ifndef O_BINARY
# define O_BINARY 0
#endif
#ifndef O_TEXT
# define O_TEXT 0
#endif
#ifndef ULLONG_WIDTH
# define ULLONG_WIDTH 64
#endif
#ifndef S_ISCTG
# define S_ISCTG(m) 0
#endif
#ifndef S_ISDOOR
# define S_ISDOOR(m) 0
#endif
#ifndef S_ISMPB
# define S_ISMPB(m) 0
#endif
#ifndef S_ISMPC
# define S_ISMPC(m) 0
#endif
#ifndef S_ISMPX
# define S_ISMPX(m) 0
#endif
#ifndef S_ISNAM
# define S_ISNAM(m) 0
#endif
#ifndef S_ISNWK
# define S_ISNWK(m) 0
#endif
#ifndef S_ISOFD
# define S_ISOFD(m) 0
#endif
#ifndef S_ISOFL
# define S_ISOFL(m) 0
#endif
#ifndef S_ISPORT
# define S_ISPORT(m) 0
#endif
#ifndef S_ISWHT
# define S_ISWHT(m) 0
#endif
#endif
EOS

  cat > "${COMPAT_C}" <<'EOS'
#include <errno.h>
#include <signal.h>
#include <string.h>

/* faccessat() in musl-wasm otherwise pulls clone.o, whose clone_entry writes
 * an immutable __tls_base global and fails wasm validation. */
int __clone(int (*fn)(void *), void *stack, int flags, void *arg, ...) {
  (void) fn; (void) stack; (void) flags; (void) arg;
  errno = ENOSYS;
  return -1;
}

/* ls calls signal()/sigaction() for SIGPIPE handling.  musl's wasm32 restorer
 * imports linux.copy_siginfo, which linux-host.mjs does not provide; keep the
 * import surface at linux.syscall/get_thread_area by stubbing them.  The host
 * does not deliver host signals into the guest, so no behaviour is lost for
 * the smoke tests. */
typedef void (*sighandler_t)(int);
sighandler_t signal(int sig, sighandler_t handler)
{
  (void) sig; (void) handler;
  return SIG_DFL;
}

int sigaction(int sig, const struct sigaction *act, struct sigaction *oldact)
{
  (void) sig; (void) act;
  if (oldact) memset(oldact, 0, sizeof *oldact);
  return 0;
}
EOS

  export WASM_ALPINE_SUBSET_SYSROOT="${SYSROOT}"
  export WASM_ALPINE_SUBSET_LD="${MUSL_LD}"
  export WASM_ALPINE_SUBSET_RTLIB="${RTLIB}"
  export WASM_ALPINE_SUBSET_CRT1="${SYSROOT}/lib/crt1.o"
  export WASM_ALPINE_SUBSET_COMPAT_OBJ="${COMPAT_OBJ}"
  export WASM_ALPINE_SUBSET_COMPAT_H="${COMPAT_H}"
  cat > "${BIN}/wasm-coreutils-cc" <<'EOS'
#!/usr/bin/env bash
# Generated by tools/wasm-alpine-v4/build-subset.sh: wasm32-linux cross CC.
# Compile probes force-include the declare-only compat header; -E and -print-*
# stay plain (gnulib parses preprocessed output).  Configure-time link probes
# do not need the compat object yet; final links include it once it exists.
COMMON=(--target=wasm32 -matomics -mbulk-memory --sysroot="$WASM_ALPINE_SUBSET_SYSROOT")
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
  exec clang "${COMMON[@]}" -include "$WASM_ALPINE_SUBSET_COMPAT_H" "$@"
fi
compat_link=()
if [ -f "$WASM_ALPINE_SUBSET_COMPAT_OBJ" ]; then
  compat_link=("$WASM_ALPINE_SUBSET_COMPAT_OBJ")
fi
exec clang "${COMMON[@]}" -fuse-ld="$WASM_ALPINE_SUBSET_LD" \
  -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  "$WASM_ALPINE_SUBSET_CRT1" "${compat_link[@]}" "$@" \
  "$WASM_ALPINE_SUBSET_RTLIB" -lc
EOS
  chmod +x "${BIN}/wasm-coreutils-cc"

  # -------------------------------------------------------------------------
  # Configure first: it generates lib/config.h, which the compat header needs.
  # -------------------------------------------------------------------------
  PHASE=configure
  : > "${LOG}"
  if ! ( cd "${SRC}" && CC="${BIN}/wasm-coreutils-cc" CFLAGS="-O2 -fno-strict-aliasing" \
       ./configure "${CONFIGURE_FLAGS[@]}" ) >>"${LOG}" 2>&1; then
    echo "---- configure error tail (${LOG}) ----" >&2
    tail -n 40 "${LOG}" >&2 || true
    die "configure failed (full log: ${LOG})"
  fi
  echo "  configure : OK (${CONFIGURE_FLAGS[*]})"

  PHASE=compat-object
  "${BIN}/wasm-coreutils-cc" -I"${SRC}" -I"${SRC}/lib" -O2 -c "${COMPAT_C}" \
    -o "${COMPAT_OBJ}" || die "compiling ${COMPAT_C} failed"
  echo "  compat    : ${COMPAT_OBJ} (fork/clone/signal shims, no linux.copy_siginfo import)"

  # Generated-config fixes required by this sysroot.

  PHASE=config-fixes
  # musl-wasm has no *_unlocked stdio symbols; configure's compile-only probes
  # misreport them as present.  Force gnulib's plain-stdio aliases instead.
  sed -i -E 's/^#define HAVE_DECL_([A-Z_]*UNLOCKED|FLOCKFILE) 1$/#define HAVE_DECL_\1 0/' \
    "${SRC}/lib/config.h"
  grep -q '^#define HAVE_DECL_FPUTS_UNLOCKED 0$' "${SRC}/lib/config.h" \
    || die "config.h unlocked-stdio fix did not apply"

  # Automake only builds generated headers as part of `all`; ask it for the
  # BUILT_SOURCES list so every applet gets a complete header set.
  printf 'print-built:\n\t@echo $(BUILT_SOURCES)\n' > "${BIN}/coreutils-print.mk"
  built_sources="$( cd "${SRC}" && make -s -f Makefile -f "${BIN}/coreutils-print.mk" print-built )"
  [ -n "${built_sources}" ] || die "could not expand BUILT_SOURCES"
  echo "  headers   : $(echo ${built_sources} | wc -w) built sources"

  PHASE=make
  if ! ( cd "${SRC}" && make -j"${JOBS}" ${built_sources} ) >>"${LOG}" 2>&1; then
    echo "---- generated-header error tail (${LOG}) ----" >&2
    tail -n 40 "${LOG}" >&2 || true
    die "generating coreutils headers failed (full log: ${LOG})"
  fi
  if ! ( cd "${SRC}" && make -j"${JOBS}" \
       $(printf 'src/%s ' "${APPLETS[@]}") ) >>"${LOG}" 2>&1; then
    echo "---- first error in ${LOG} ----" >&2
    grep -m1 -nE 'error:|fatal error:|undefined symbol|wasm-ld: error|wasm-validator error' "${LOG}" >&2 || true
    echo "---- tail of ${LOG} ----" >&2
    tail -n 40 "${LOG}" >&2 || true
    die "coreutils applet build failed (full log: ${LOG})"
  fi

  PHASE=publish
  for p in "${APPLETS[@]}"; do
    [ -s "${SRC}/src/${p}" ] || die "make succeeded but ${SRC}/src/${p} is missing"
    cp "${SRC}/src/${p}" "${OUT_DIR}/${p}.wasm.tmp" || die "could not copy ${p}"
    mv "${OUT_DIR}/${p}.wasm.tmp" "${OUT_DIR}/${p}.wasm"
    echo "  published : ${p}.wasm ($(wc -c < "${OUT_DIR}/${p}.wasm") bytes)"
  done
  compute_stamp > "${STAMP}.tmp"
  mv "${STAMP}.tmp" "${STAMP}"
  echo "  log       : ${LOG}"
  echo "  stamp     : ${STAMP}"
fi

# ---------------------------------------------------------------------------
# Acceptance: import surface + byte-exact smoke tests under linux-host.mjs.
# Every applet (not just the first three) is checked for imports/exports;
# the smoke cases assert exact stdout bytes, exact exit codes, empty stderr
# and host-visible VFS effects.  A wasm trap is never accepted as success.
# ---------------------------------------------------------------------------
PHASE=verify
import_pair_args=()
for p in "${APPLETS[@]}"; do
  import_pair_args+=("${p}" "${OUT_DIR}/${p}.wasm")
done
node -e '
const fs = require("fs");
const allowed = new Set(["linux.syscall", "linux.get_thread_area"]);
for (const [prog, wasm] of Object.entries(Object.fromEntries(process.argv.slice(1).map((a, i, xs) => i % 2 === 0 ? [a, xs[i+1]] : null).filter(Boolean)))) {
  const m = new WebAssembly.Module(fs.readFileSync(wasm));
  const imports = WebAssembly.Module.imports(m);
  const exports = WebAssembly.Module.exports(m);
  console.log(`  ${prog} imports: ` + (imports.map(i => `${i.module}.${i.name}`).join(", ") || "(none)"));
  for (const imp of imports) {
    if (imp.kind !== "function" || !allowed.has(`${imp.module}.${imp.name}`)) {
      console.error(`FAIL: ${prog}: unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
      process.exit(1);
    }
  }
  const names = new Set(exports.map(e => e.name));
  if (!names.has("_start")) { console.error(`FAIL: ${prog}: missing _start`); process.exit(1); }
  if (!exports.some(e => e.kind === "memory")) { console.error(`FAIL: ${prog}: no memory export`); process.exit(1); }
}
' "${import_pair_args[@]}" || die "module import/export check failed"

smoke_root="$(mktemp -d "${TMPDIR:-/tmp}/wasm-coreutils-smoke.XXXXXX")"
trap 'rc=$?; rm -rf "${smoke_root:-}"; if [ "$rc" -ne 0 ]; then echo "ERROR: build-subset failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT
printf 'COREUTILS_OK\n' > "${smoke_root}/hello.txt"
mkdir -p "${smoke_root}/sub"

# run_smoke <label> <prog> <expected_rc> <expected_stdout_bytes> [args...]
# The expected stdout is a shell string of the *exact* bytes (use $'...' for
# newlines/tabs); it is compared with cmp, not with command substitution.
run_smoke() {
  local label="$1" prog="$2" want_rc="$3" want_out="$4" rc=0
  local outf="${OUT_DIR}/smoke-${label}.stdout"
  local errf="${OUT_DIR}/smoke-${label}.stderr"
  local expf="${OUT_DIR}/smoke-${label}.expected"
  shift 4
  WASM_LINUX_ROOT="${smoke_root}" WASM_LINUX_CWD=/ WASM_LINUX_HOST_QUIET=1 \
    node "${HOST_JS}" --root "${smoke_root}" "${OUT_DIR}/${prog}.wasm" "$@" \
    >"${outf}" 2>"${errf}" || rc=$?

  printf '%s' "${want_out}" > "${expf}"
  if ! cmp -s "${outf}" "${expf}"; then
    echo "---- ${label} actual stdout bytes ----" >&2
    od -An -c "${outf}" >&2
    die "${label}: stdout bytes differ from expected"
  fi
  if grep -qF -e 'null function or function signature mismatch' -e 'RuntimeError:' \
       -e 'unreachable executed' "${errf}"; then
    tail -n 20 "${errf}" >&2
    die "${label}: guest trapped; refusing to accept it as success"
  fi
  if [ -s "${errf}" ]; then
    tail -n 20 "${errf}" >&2
    die "${label}: unexpected stderr"
  fi
  [ "${rc}" -eq "${want_rc}" ] \
    || die "${label}: exit ${rc} != expected ${want_rc}"
  echo "  smoke     : ${label} (${prog} $*) -> exit ${rc}, stdout $(wc -c < "${outf}") bytes"
}

# assert_guest_file <guest_path> <exact_bytes>: the VFS is host-visible.
assert_guest_file() {
  local guest_path="$1" want="$2" host_path="${smoke_root}$1"
  local expf="${OUT_DIR}/smoke-expected.tmp"
  [ -f "${host_path}" ] || die "guest file ${guest_path} is not visible at ${host_path}"
  printf '%s' "${want}" > "${expf}"
  cmp -s "${host_path}" "${expf}" || die "guest file ${guest_path} content mismatch"
}

# Read-only applets first; the root listing must be byte-exact before the
# smoke root is mutated.
run_smoke echo-read echo 0 $'hello from echo\n' hello from echo
run_smoke cat-hello cat 0 $'COREUTILS_OK\n' /hello.txt
run_smoke ls-root ls 0 $'hello.txt\nsub\n' -1 /

# Create a directory, write a file into it via cp, and verify both the guest
# listing and the host-visible bytes.
run_smoke mkdir-work mkdir 0 '' /work
[ -d "${smoke_root}/work" ] || die "mkdir /work left no directory on the host"
run_smoke cp-file cp 0 '' /hello.txt /work/copy.txt
assert_guest_file /work/copy.txt $'COREUTILS_OK\n'
run_smoke ls-work ls 0 $'copy.txt\n' -1 /work
run_smoke cat-copy cat 0 $'COREUTILS_OK\n' /work/copy.txt

# Move it: guest rename must remove the source and preserve the bytes.
run_smoke mv-file mv 0 '' /work/copy.txt /work/moved.txt
[ ! -e "${smoke_root}/work/copy.txt" ] || die "mv left the source file behind"
assert_guest_file /work/moved.txt $'COREUTILS_OK\n'
run_smoke cat-moved cat 0 $'COREUTILS_OK\n' /work/moved.txt

# Remove the file, then the now-empty directory (rm -r uses unlinkat with
# AT_REMOVEDIR through the guest VFS).
run_smoke rm-file rm 0 '' /work/moved.txt
[ ! -e "${smoke_root}/work/moved.txt" ] || die "rm left the file behind"
run_smoke rm-dir rm 0 '' -r /work
[ ! -d "${smoke_root}/work" ] || die "rm -r left the directory behind"

# printf: exact stdout bytes including escapes; exit 0.
run_smoke printf-s printf 0 $'PRINTF_OK\n' '%s\n' PRINTF_OK
run_smoke printf-esc printf 0 $'a\tb\n' 'a\tb\n'

# test: both truth values must be real exit codes (0 and 1), never a trap.
run_smoke test-true test 0 '' -f /hello.txt
run_smoke test-missing test 1 '' -f /no-such-file
run_smoke test-false test 1 '' 1 -eq 2

echo "PASS: coreutils 9.5 ${APPLETS[*]} build and run under linux-host.mjs"
