#!/usr/bin/env bash
#
# Build git 2.55.0 for the wasm32-linux ABI (V1 prerequisite of
# docs/wasm-linux-generic-design.md §5: get git itself running as a wasm guest
# before `git clone` can be part of the self-hosting acceptance).
#
# This is the NO_CURL / NO_OPENSSL / no-subprocess slice: `git init`, `git add`,
# `git commit`, `git rev-parse` run under tools/wasm-linux/linux-host.mjs with
# the musl wasm32 sysroot from tools/wasm-linux/build-musl.sh.  There is no
# libcurl, no TLS and no fork/exec, so `git clone` is out of scope here (see
# README.md for the list of missing pieces).
#
# Inputs are pinned:
#   - git 2.55.0  https://www.kernel.org/pub/software/scm/git/git-2.55.0.tar.xz
#                 sha256 457fdb04dc8728e007d4688695e6912e6f680727920f2a40bf11eacc17505357
#                 (GPL-2.0; the tarball's COPYING is the license)
#   - zlib 1.3.1  https://zlib.net/fossils/zlib-1.3.1.tar.gz
#                 sha256 9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
#                 (zlib license; needed because git deflates every object and
#                 pack -- there is no NO_ZLIB build of git)
#   - a complete build/wasm-linux/sysroot (built on demand by build-musl.sh)
#   - host clang / wasm-ld (LLVM 19), MUSL_CC / MUSL_LD / WASM_LINUX_AR override
#   - a wasm32 compiler-rt builtins archive for the musl long-double helpers
#     (same resolution as build-busybox.sh; WASM_LINUX_COMPILER_RT overrides)
#
# Configuration follows tombl/distro's git 2.55.0 recipe (MIT build scripts,
# git itself GPL-2.0), with the network and subprocess knobs left off:
#   NO_MMAP / NO_REGEX / NO_POSIX_GOODIES / NO_OPENSSL / NO_CURL / NO_EXPAT /
#   NO_PERL / NO_TCLTK / NO_PYTHON / NO_GETTEXT / NO_RUST,
#   NO_INSTALL_HARDLINKS + INSTALL_SYMLINKS, uname_S=Linux,
#   LINK_FUZZ_PROGRAMS= (config.mak.uname's Linux block would pull libFuzzer).
#   NO_PTHREADS is added on purpose: the linux-host has no clone/futex, and
#   git's async helper would otherwise link musl's __clone (which needs a
#   mutable __tls_base global and a thread-create syscall the host does not
#   implement).  git's own dummy_pthread_* helpers cover the single-threaded
#   paths; nothing in init/add/commit needs threads.
#
# The only source-tree-free portability shim is tools/wasm-git/compat/
# (wasm-git-compat.h + wasm-git-compat.c): musl's wasm32 port neither declares
# nor defines fork(), so the force-included header declares it and the linked
# object satisfies it with an honest -1/ENOSYS stub.  It is never invoked by
# init/add/commit; it makes the
# `git maintenance run --auto` child attempt after a commit fail loudly instead
# of pretending to succeed (check-git.mjs disables maintenance.auto, see there).
# The same compat object also supplies the two signal-restorer symbols and a
# local __wasm_copy_siginfo(): musl's wasm32 restore.c declares the latter as
# a `linux.copy_siginfo` import, which linux-host.mjs does not provide.  Without
# it git.wasm instantiates with a LinkError before `git --version` can run.
# git's own NO_MMAP fallback (compat/mmap.c) is used unchanged.
#
# Two final modules are published (both under build/, which is .gitignored):
#   build/wasm-git/git.wasm        V1-V3 module (legacy fork() = ENOSYS stub);
#                                  imports only linux.syscall/get_thread_area
#   build/wasm-git/git-async.wasm  V4 module: relinked with forkshim.c and
#                                  run through asyncify.mjs, so fork() is a
#                                  real linux.fork async import and helper
#                                  processes (git-upload-pack) can run inside
#                                  the guest without host spawn
# Both share the same compiled git objects; only the final link differs.  The
# V1-V3 check keeps its exact import contract, while V4 gets the forkable
# artifact.  git-upload-pack is the same builtin binary invoked under its
# dashed name (git.c dispatches argv[0]="git-upload-pack" to builtin/upload-pack).
#
#   build/wasm-git/src/            extracted + patched-free git source tree
#   build/wasm-git/make.log        full make output (kept on failure too)
#   build/wasm-git/git.stamp       cache key (script/pins/sysroot/compat/toolchain)
#
# Re-running is a cache hit when git.wasm and the stamp agree; set
# WASM_GIT_FORCE=1 to force a clean rebuild (source is re-extracted, so the
# build never uses a half-patched tree).
#
# Environment overrides:
#   WASM_GIT_BUILD_DIR          output/cache root (default <repo>/build/wasm-git)
#   WASM_GIT_SYSROOT            use this musl wasm32 sysroot instead of the
#                               default <WASM_LINUX_BUILD_DIR>/sysroot
#   WASM_LINUX_BUILD_DIR        sysroot/cache root (default <repo>/build/wasm-linux)
#   WASM_LINUX_COMPILER_RT      wasm32 libclang_rt.builtins*.a
#   WASM_LINUX_AR               llvm-ar for git's archives (default: llvm-ar)
#   MUSL_CC / MUSL_LD           compiler / wasm-ld (defaults clang / wasm-ld)
#   JOBS                        make parallelism (default nproc)
#   WASM_GIT_FORCE=1            rebuild even if the cached wasm is current
#
# The script runs no git commands: the kernel.org tarball needs no checkout,
# and GIT-VERSION-GEN falls back to the release tarball's `version` file.
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-git failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
COMPAT_DIR="${TOOLS_DIR}/compat"

BUILD_ROOT="${WASM_GIT_BUILD_DIR:-${REPO_ROOT}/build/wasm-git}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
CACHE="${BUILD_ROOT}/cache"
SRC="${BUILD_ROOT}/src"
ZLIB_SRC="${BUILD_ROOT}/zlib-src"
ZLIB_OBJ="${BUILD_ROOT}/zlib-build"
ZLIB_LIB="${BUILD_ROOT}/zlib-lib"
BIN="${BUILD_ROOT}/bin"
COMPAT_OBJ="${BUILD_ROOT}/wasm-git-compat.o"
COMPAT_NOFORK_C="${BUILD_ROOT}/wasm-git-compat-nofork.c"
COMPAT_NOFORK_OBJ="${BUILD_ROOT}/wasm-git-compat-nofork.o"
FORKSHIM_C="${REPO_ROOT}/tools/wasm-linux/forkshim.c"
FORKSHIM_OBJ="${BUILD_ROOT}/wasm-git-forkshim.o"
FORK_LINKED="${BUILD_ROOT}/git-fork-linked.wasm"
COMPAT_H="${COMPAT_DIR}/wasm-git-compat.h"
OUT="${BUILD_ROOT}/git.wasm"
ASYNC_OUT="${BUILD_ROOT}/git-async.wasm"
ASYNCIFY_JS="${REPO_ROOT}/tools/wasm-linux/asyncify.mjs"
LOG="${BUILD_ROOT}/make.log"
STAMP="${BUILD_ROOT}/git.stamp"

GIT_VER="2.55.0"
GIT_SHA256="457fdb04dc8728e007d4688695e6912e6f680727920f2a40bf11eacc17505357"
GIT_URL="https://www.kernel.org/pub/software/scm/git/git-${GIT_VER}.tar.xz"
GIT_TARBALL="${CACHE}/git-${GIT_VER}.tar.xz"

ZLIB_VER="1.3.1"
ZLIB_SHA256="9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23"
ZLIB_URL="https://zlib.net/fossils/zlib-${ZLIB_VER}.tar.gz"
ZLIB_TARBALL="${CACHE}/zlib-${ZLIB_VER}.tar.gz"
ZLIB_OBJECTS=(
  adler32 compress crc32 deflate gzclose gzlib gzread gzwrite
  infback inffast inflate inftrees trees uncompr zutil
)

MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_GIT_FORCE:-0}"

if [ -n "${WASM_GIT_SYSROOT:-}" ]; then
  SYSROOT_SRC="explicit"
  SYSROOT="${WASM_GIT_SYSROOT}"
else
  SYSROOT_SRC="build-musl"
  SYSROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}/sysroot"
fi
mkdir -p "${CACHE}"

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

echo "wasm-git: git ${GIT_VER} -> wasm32-linux (NO_CURL, init/add/commit)"
echo "  build root: ${BUILD_ROOT}"
echo "  git pin   : ${GIT_VER} sha256 ${GIT_SHA256}"
echo "  zlib pin  : ${ZLIB_VER} sha256 ${ZLIB_SHA256}"

# ---------------------------------------------------------------------------
# Source tarballs: download once, verify the pinned digest every time.  A
# mismatching cached file is fatal (never silently replaced), so a corrupted
# cache cannot change the build.
# ---------------------------------------------------------------------------
download_verify() {
  local url="$1" dest="$2" want="$3" got
  if [ ! -f "${dest}" ]; then
    echo "  download  : ${url}"
    if command -v curl >/dev/null 2>&1; then
      curl -fL --retry 3 --connect-timeout 20 -o "${dest}.part" "${url}" \
        || die "download failed: ${url}"
    elif command -v wget >/dev/null 2>&1; then
      wget -O "${dest}.part" "${url}" || die "download failed: ${url}"
    else
      die "need curl or wget to fetch ${url}"
    fi
    mv "${dest}.part" "${dest}"
  fi
  got="$(sha256_file "${dest}")"
  [ "${got}" = "${want}" ] \
    || die "sha256 mismatch for ${dest}: got ${got}, want ${want}"
}

# ---------------------------------------------------------------------------
# sysroot: build-musl.sh owns it for the default location.  An explicit
# WASM_GIT_SYSROOT is used as-is and never rebuilt behind the caller's back.
# ---------------------------------------------------------------------------
PHASE=sysroot
if [ ! -f "${SYSROOT}/include/stdio.h" ] || [ ! -f "${SYSROOT}/lib/libc.a" ] \
   || [ ! -f "${SYSROOT}/lib/crt1.o" ]; then
  if [ "${SYSROOT_SRC}" = "explicit" ]; then
    die "incomplete explicit sysroot ${SYSROOT} (need include/stdio.h, lib/libc.a, lib/crt1.o)"
  fi
  echo "  sysroot   : missing, running tools/wasm-linux/build-musl.sh"
  bash "${REPO_ROOT}/tools/wasm-linux/build-musl.sh" || die "build-musl.sh failed"
fi
for f in include/stdio.h lib/libc.a lib/crt1.o; do
  [ -f "${SYSROOT}/${f}" ] || die "incomplete sysroot: missing ${SYSROOT}/${f}"
done
echo "  sysroot   : ${SYSROOT}"

# ---------------------------------------------------------------------------
# Toolchain resolution (same policy as tools/wasm-linux/build-busybox.sh).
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

LLVM_AR="${WASM_LINUX_AR:-}"
if [ -z "${LLVM_AR}" ]; then
  LLVM_AR="$("${MUSL_CC}" --target=wasm32 -print-prog-name=llvm-ar 2>/dev/null || true)"
fi
if [ -z "${LLVM_AR}" ] || ! command -v "${LLVM_AR}" >/dev/null 2>&1; then
  LLVM_AR="$(command -v llvm-ar 2>/dev/null || command -v ar 2>/dev/null || true)"
fi
[ -n "${LLVM_AR}" ] || die "llvm-ar/ar not found (set WASM_LINUX_AR)"
LLVM_AR="$(command -v "${LLVM_AR}")"
echo "  compiler  : ${MUSL_CC} ($("${MUSL_CC}" --version 2>/dev/null | head -1))"
echo "  linker    : ${MUSL_LD}"
echo "  archiver  : ${LLVM_AR}"

# musl wasm32 implements long double in software; vfprintf/strtod pull
# compiler-rt builtins (__extenddftf2, __addtf3, ...) that the host LLVM does
# not ship for wasm32.  Resolve the same archives build-busybox.sh accepts.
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
[ -n "${RTLIB}" ] || die "wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT to a libclang_rt.builtins*.a built for wasm32"
echo "  builtins  : ${RTLIB}"

# ---------------------------------------------------------------------------
# Cache check: the stamp covers every input that can change the artifact.
# ---------------------------------------------------------------------------
PHASE=cache
compute_stamp() {
  echo "git_pin: ${GIT_VER} ${GIT_SHA256}"
  echo "zlib_pin: ${ZLIB_VER} ${ZLIB_SHA256}"
  echo "zlib_objects: ${ZLIB_OBJECTS[*]}"
  echo "script_sha256: $(sha256_file "${BASH_SOURCE[0]}")"
  echo "compat_sha256: $(sha256_file "${COMPAT_DIR}/wasm-git-compat.c")$(sha256_file "${COMPAT_DIR}/wasm-git-compat.h")"
  echo "forkshim_sha256: $(sha256_file "${FORKSHIM_C}")"
  echo "asyncify_sha256: $(sha256_file "${ASYNCIFY_JS}")"
  echo "guest_sha256: $(sha256_file "${TOOLS_DIR}/guest/host-exec.c")"
  echo "sysroot_libc: $(sha256_file "${SYSROOT}/lib/libc.a")"
  echo "sysroot_crt1: $(sha256_file "${SYSROOT}/lib/crt1.o")"
  echo "builtins: $(basename "${RTLIB}") $(sha256_file "${RTLIB}")"
  echo "musl_cc: $("${MUSL_CC}" --version 2>/dev/null | head -1)"
  echo "musl_ld: $("${MUSL_LD}" --version 2>/dev/null | head -1)"
}
CUR_STAMP="$(compute_stamp)"
if [ "${FORCE}" != "1" ] && [ -s "${OUT}" ] && [ -s "${ASYNC_OUT}" ] && [ -f "${STAMP}" ] \
   && [ "${CUR_STAMP}" = "$(cat "${STAMP}")" ]; then
  echo "wasm-git: cached git: ${OUT} ($(wc -c < "${OUT}") bytes)"
  echo "wasm-git: cached forkable git: ${ASYNC_OUT} ($(wc -c < "${ASYNC_OUT}") bytes)"
  echo "wasm-git: set WASM_GIT_FORCE=1 to rebuild"
  exit 0
fi
if [ "${FORCE}" = "1" ]; then
  echo "  rebuild   : WASM_GIT_FORCE=1"
  rm -f "${OUT}" "${ASYNC_OUT}" "${FORK_LINKED}" "${STAMP}"
fi

# ---------------------------------------------------------------------------
# Acquire + extract pristine trees.  Every rebuild re-extracts so a previous
# partial make can never leak into the next one.
# ---------------------------------------------------------------------------
PHASE=acquire-source
download_verify "${GIT_URL}" "${GIT_TARBALL}" "${GIT_SHA256}"
download_verify "${ZLIB_URL}" "${ZLIB_TARBALL}" "${ZLIB_SHA256}"
echo "  git src   : ${GIT_TARBALL}"
echo "  zlib src  : ${ZLIB_TARBALL}"

PHASE=extract
rm -rf "${SRC}" "${ZLIB_SRC}"
mkdir -p "${SRC}" "${ZLIB_SRC}"
tar -xJf "${GIT_TARBALL}" -C "${SRC}" --strip-components=1 \
  || die "could not extract ${GIT_TARBALL}"
[ -f "${SRC}/Makefile" ] && [ -f "${SRC}/GIT-VERSION-GEN" ] \
  || die "extracted git tree is incomplete (${SRC}/Makefile missing)"
tar -xzf "${ZLIB_TARBALL}" -C "${ZLIB_SRC}" --strip-components=1 \
  || die "could not extract ${ZLIB_TARBALL}"
[ -f "${ZLIB_SRC}/zlib.h" ] || die "extracted zlib tree is incomplete (zlib.h missing)"
echo "  git tree  : ${SRC} (version $(cat "${SRC}/version" 2>/dev/null || echo unknown))"
echo "  zlib tree : ${ZLIB_SRC}"

# ---------------------------------------------------------------------------
# zlib static library.  git's Makefile only passes -lz; the generated CC
# wrapper adds -I/-L for this tree, so no ZLIB_PATH install step is needed.
# ---------------------------------------------------------------------------
PHASE=zlib
rm -rf "${ZLIB_OBJ}" "${ZLIB_LIB}"
mkdir -p "${ZLIB_OBJ}" "${ZLIB_LIB}"
for f in "${ZLIB_OBJECTS[@]}"; do
  "${MUSL_CC}" --target=wasm32 -matomics -mbulk-memory --sysroot="${SYSROOT}" \
    -O2 -fno-strict-aliasing -DHAVE_UNISTD_H -DHAVE_HIDDEN \
    -I"${ZLIB_SRC}" -c "${ZLIB_SRC}/${f}.c" -o "${ZLIB_OBJ}/${f}.o" \
    || die "compiling zlib ${f}.c failed"
done
"${LLVM_AR}" rcs "${ZLIB_LIB}/libz.a" "${ZLIB_OBJ}"/*.o \
  || die "archiving zlib failed"
echo "  zlib lib  : ${ZLIB_LIB}/libz.a ($(wc -c < "${ZLIB_LIB}/libz.a") bytes)"

# ---------------------------------------------------------------------------
# Generated cross-compiler wrapper.  git's Makefile hard-assigns CC=cc and
# invokes it for both -c and link; the wrapper supplies the wasm target and
# the static musl startup only for the final link.  Everything comes from
# Makefile variables plus this wrapper; the git tree itself stays unpatched.
# ---------------------------------------------------------------------------
PHASE=wrappers
mkdir -p "${BIN}"
export WASM_GIT_SYSROOT="${SYSROOT}"
export WASM_GIT_LD="${MUSL_LD}"
export WASM_GIT_ZLIB_SRC="${ZLIB_SRC}"
export WASM_GIT_ZLIB_LIB="${ZLIB_LIB}"
export WASM_GIT_RTLIB="${RTLIB}"
export WASM_GIT_COMPAT_DIR="${COMPAT_DIR}"
export WASM_GIT_COMPAT_H="${COMPAT_H}"
export WASM_GIT_CRT1="${SYSROOT}/lib/crt1.o"

cat > "${BIN}/wasm-git-cc" <<'EOS'
#!/usr/bin/env bash
# Generated by tools/wasm-git/build-git.sh: wasm32-linux cross CC for git.
# Compile mode force-includes the compat header (musl-wasm has no fork
# declaration); link mode supplies musl's crt1.o/libc.a, zlib and the honest
# fork() stub.  The git source tree itself is never patched.
COMMON=(--target=wasm32 -matomics -mbulk-memory --sysroot="$WASM_GIT_SYSROOT")
mode=link
for a in "$@"; do
  case "$a" in
    -c|-S|-E|-M|-MM) mode=compile ;;
    -print-*|-dumpmachine|-dumpversion|--version|--help|-v) mode=passthru ;;
  esac
done
if [ "$mode" = passthru ]; then exec clang "$@"; fi
if [ "$mode" = compile ]; then
  exec clang "${COMMON[@]}" -I"$WASM_GIT_ZLIB_SRC" \
    -I"$WASM_GIT_COMPAT_DIR" -include "$WASM_GIT_COMPAT_H" "$@"
fi
# -nostdlib: the host LLVM ships no wasm32 runtime, so link musl's crt1.o +
# libc.a by hand.  $WASM_GIT_COMPAT_OBJ and $WASM_GIT_EXTRA_OBJS choose the
# final-link flavour: the V1-V3 compat object with its ENOSYS fork stub, or the
# no-fork compat plus forkshim.c for the Asyncify build.  compiler-rt is last
# for the long-double helpers.
COMPAT_OBJS=($WASM_GIT_COMPAT_OBJ)
EXTRA_OBJS=($WASM_GIT_EXTRA_OBJS)
EXTRA_EXPORTS=()
if [ -n "${WASM_GIT_EXTRA_EXPORT:-}" ]; then
  EXTRA_EXPORTS+=("-Wl,--export=${WASM_GIT_EXTRA_EXPORT}")
fi
exec clang "${COMMON[@]}" -fuse-ld="$WASM_GIT_LD" \
  -L"$WASM_GIT_ZLIB_LIB" -L"$WASM_GIT_SYSROOT/lib" \
  -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  "${EXTRA_EXPORTS[@]}" \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  "$WASM_GIT_CRT1" "${COMPAT_OBJS[@]}" "${EXTRA_OBJS[@]}" "$@" \
  "$WASM_GIT_RTLIB" -lc
EOS
chmod +x "${BIN}/wasm-git-cc"

PHASE=compat
"${BIN}/wasm-git-cc" -O2 -c "${COMPAT_DIR}/wasm-git-compat.c" -o "${COMPAT_OBJ}" \
  || die "compiling tools/wasm-git/compat/wasm-git-compat.c failed"
# Same compat helpers, but with its fork stub renamed so forkshim.c can supply
# the real async import in the V4 link.  The git source tree stays unpatched.
printf '%s\n' \
  '/* Generated by tools/wasm-git/build-git.sh: no ENOSYS fork stub here. */' \
  '#define fork wasm_git_compat_disabled_fork' \
  "#include \"${COMPAT_DIR}/wasm-git-compat.c\"" > "${COMPAT_NOFORK_C}"
"${BIN}/wasm-git-cc" -O2 -c "${COMPAT_NOFORK_C}" -o "${COMPAT_NOFORK_OBJ}" \
  || die "compiling the no-fork compat object failed"
"${BIN}/wasm-git-cc" -O2 -c "${FORKSHIM_C}" -o "${FORKSHIM_OBJ}" \
  || die "compiling tools/wasm-linux/forkshim.c failed"
echo "  compat    : ${COMPAT_OBJ} + ${COMPAT_NOFORK_OBJ} + ${FORKSHIM_OBJ}"

# V1-V3 host-bridge trampoline: a tiny wasm guest that forwards one JSON
# request to syscall 1000.  It is NOT linked into git.wasm; git's own import
# list stays limited to linux.syscall / linux.get_thread_area.
PHASE=guest
GUEST_DIR="${TOOLS_DIR}/guest"
mkdir -p "${BUILD_ROOT}/guest"
"${BIN}/wasm-git-cc" -O2 -c "${GUEST_DIR}/host-exec.c" \
  -o "${BUILD_ROOT}/guest/host-exec.o" \
  || die "compiling tools/wasm-git/guest/host-exec.c failed"
WASM_GIT_COMPAT_OBJ="${COMPAT_OBJ}" "${BIN}/wasm-git-cc" -o "${BUILD_ROOT}/guest/host-exec.wasm" \
  "${BUILD_ROOT}/guest/host-exec.o" \
  || die "linking tools/wasm-git/guest/host-exec.wasm failed"
echo "  guest     : ${BUILD_ROOT}/guest/host-exec.wasm"

# ---------------------------------------------------------------------------
# Build.  `make git` links one binary twice from the same objects: first the
# V1-V3 module with the ENOSYS fork stub, then the V4 module with the real
# async fork import.  git-upload-pack is not a separate build target: it is
# this same binary dispatched by argv[0] (see git.c's cmd_main).
# ---------------------------------------------------------------------------
PHASE=make
echo "wasm-git: make -j${JOBS} (log: ${LOG})"
MAKEVARS=(
  "CC=${BIN}/wasm-git-cc"
  "AR=${LLVM_AR}"
  "uname_S=Linux"
  "NO_RUST=YesPlease"
  "NO_MMAP=YesPlease"
  "NO_REGEX=YesPlease"
  "NO_POSIX_GOODIES=YesPlease"
  "NO_OPENSSL=YesPlease"
  "NO_CURL=YesPlease"
  "NO_EXPAT=YesPlease"
  "NO_PERL=YesPlease"
  "NO_TCLTK=YesPlease"
  "NO_PYTHON=YesPlease"
  "NO_GETTEXT=YesPlease"
  "NO_PTHREADS=YesPlease"
  "NO_INSTALL_HARDLINKS=YesPlease"
  "INSTALL_SYMLINKS=YesPlease"
  "LINK_FUZZ_PROGRAMS="
  "COMPUTE_HEADER_DEPENDENCIES=no"
)
make_git() {
  local append="$1"; shift
  if [ "${append}" = "append" ]; then
    if ! ( cd "${SRC}" && env "$@" make -j"${JOBS}" "${MAKEVARS[@]}" git ) >>"${LOG}" 2>&1; then
      git_build_failed
    fi
  elif ! ( cd "${SRC}" && env "$@" make -j"${JOBS}" "${MAKEVARS[@]}" git ) >"${LOG}" 2>&1; then
    git_build_failed
  fi
  [ -s "${SRC}/git" ] || die "make succeeded but ${SRC}/git is missing"
}
git_build_failed() {
  echo "---- first error in ${LOG} ----" >&2
  grep -m1 -nE 'error:|fatal error:|undefined symbol|wasm-ld: error|wasm-validator error' "${LOG}" >&2 || true
  echo "---- tail of ${LOG} ----" >&2
  tail -n 30 "${LOG}" >&2 || true
  die "git build failed (full log: ${LOG})"
}

# Pass 1: the exact V1-V3 module (no linux.fork import).  Publish it before
# the second link overwrites ${SRC}/git.
make_git fresh "WASM_GIT_COMPAT_OBJ=${COMPAT_OBJ}"
cp "${SRC}/git" "${OUT}.tmp" || die "could not copy the linked git binary"
mv "${OUT}.tmp" "${OUT}"

# Pass 2: the same objects, no ENOSYS fork stub, forkshim.c + __stack_pointer.
rm -f "${SRC}/git"
make_git append \
  "WASM_GIT_COMPAT_OBJ=${COMPAT_NOFORK_OBJ}" \
  "WASM_GIT_EXTRA_OBJS=${FORKSHIM_OBJ}" \
  "WASM_GIT_EXTRA_EXPORT=__stack_pointer"

# ---------------------------------------------------------------------------
# Publish + stamp
# ---------------------------------------------------------------------------
PHASE=publish
cp "${SRC}/git" "${FORK_LINKED}.tmp" || die "could not copy the forkable link"
mv "${FORK_LINKED}.tmp" "${FORK_LINKED}"

PHASE=asyncify
# Instrument both suspension points: linux.fork creates processes, and
# linux.syscall lets the host block a guest on an empty pipe (git's clone
# protocol alternates pipe reads and writes between parent and upload-pack).
WASM_OPT_BIN="${WASM_OPT:-wasm-opt}"
"${WASM_OPT_BIN}" "${FORK_LINKED}" --asyncify \
  '--pass-arg=asyncify-imports@linux.fork,linux.syscall' \
  -o "${ASYNC_OUT}.tmp" \
  || die "Asyncify pass on the forkable git link failed"
mv "${ASYNC_OUT}.tmp" "${ASYNC_OUT}"

# Fail the build rather than publish a module with the wrong ABI.
IMPORTS="$(node -e 'const fs=require("fs");const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));console.log(WebAssembly.Module.imports(m).map(i=>`${i.module}.${i.name}`).sort().join(","))' "${ASYNC_OUT}")" \
  || die "cannot decode ${ASYNC_OUT}"
[ "${IMPORTS}" = "linux.fork,linux.get_thread_area,linux.syscall" ] \
  || die "forkable git has unexpected imports: ${IMPORTS}"
for sym in __stack_pointer asyncify_start_unwind asyncify_stop_unwind \
           asyncify_start_rewind asyncify_stop_rewind asyncify_get_state; do
  node -e 'const fs=require("fs");const e=WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(process.argv[1])));process.exit(e.some(x=>x.name===process.argv[2])?0:1)' \
    "${ASYNC_OUT}" "${sym}" || die "forkable git is missing export ${sym}"
done

compute_stamp > "${STAMP}.tmp"
mv "${STAMP}.tmp" "${STAMP}"

SIZE="$(wc -c < "${OUT}")"
echo "wasm-git: git ${GIT_VER} ready: ${OUT} (${SIZE} bytes)"
echo "wasm-git: forkable git ready: ${ASYNC_OUT} ($(wc -c < "${ASYNC_OUT}") bytes)"
echo "  config    : NO_CURL NO_OPENSSL NO_MMAP NO_REGEX NO_POSIX_GOODIES NO_PTHREADS"
echo "  deps      : musl sysroot + zlib ${ZLIB_VER} (both static, no wasi imports)"
echo "  async abi : ${IMPORTS} + Asyncify exports"
echo "  log       : ${LOG}"
echo "  stamp     : ${STAMP}"