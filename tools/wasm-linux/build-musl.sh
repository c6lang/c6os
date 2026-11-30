#!/usr/bin/env bash
#
# Build the musl wasm32 sysroot used by the L0 "generic Linux program -> wasm32"
# closure (docs/wasm-linux-generic-design.md).
#
# Source: https://github.com/tombl/musl (musl's wasm32 port), pinned to
#   637b0d25dafa7e4740357f25fb0b5e3949f1ed1f
# musl is MIT licensed; the upstream COPYRIGHT file is copied into the sysroot
# as LICENSE.musl.
#
# The pinned arch/wasm32 port already provides:
#   - `linux.syscall` as a wasm import (`<linux,syscall>`), asm-generic numbers
#   - crt_arch.h / _start which asks the host for argv/env via SYS_wasm_get_args
#   - arch.mak with `--target=wasm32 -matomics -mbulk-memory`, SjLj scoped to
#     the two setjmp/siglongjmp objects
#
# Configure note: upstream musl's configure has no `wasm32` case in its
# target->ARCH switch, so `--target=wasm32` fails with "unknown or unsupported
# target".  We add that one case in a throw-away copy under build/wasm-linux/
# (the pinned source itself is never modified) and then run the normal
# configure.  CFLAGS pass `--target=wasm32` so configure's long-double check
# sees wasm32's 64-bit `long double` instead of the host's x87 type; arch.mak
# adds -matomics/-mbulk-memory for the actual make step.
#
# Output (all under build/, which is .gitignored):
#   build/wasm-linux/sysroot/{include,lib/{libc.a,crt1.o,...},LICENSE.musl}
#   build/wasm-linux/SOURCE-PIN   (source URL, pinned commit, toolchain)
#
# Re-running is a cache hit once the sysroot is complete.  Set
# WASM_LINUX_FORCE=1 to rebuild from scratch, WASM_LINUX_KEEP_BUILD=1 to keep
# the scratch tree, WASM_LINUX_BUILD_DIR to move all outputs elsewhere.
#
# Environment overrides:
#   WASM_LINUX_MUSL_SRC   existing tombl/musl checkout (skips clone/checkout)
#   WASM_LINUX_BUILD_DIR  output/cache root (default <repo>/build/wasm-linux)
#   MUSL_CC               C compiler (default clang; must target wasm32)
#   MUSL_LD               wasm-ld executable (default: wasm-ld from PATH)
#   JOBS                  make parallelism (default: nproc)
#
# The script never reads or writes /tmp, no network access is attempted when
# WASM_LINUX_MUSL_SRC points at an existing tree, and no binaries are placed in
# the source tree.
set -euo pipefail

PHASE=startup
die() { echo "ERROR: $*" >&2; exit 1; }
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: build-musl failed in phase: ${PHASE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"

BUILD_ROOT="${WASM_LINUX_BUILD_DIR:-${REPO_ROOT}/build/wasm-linux}"
mkdir -p "${BUILD_ROOT}"
BUILD_ROOT="$(cd "${BUILD_ROOT}" && pwd)"
SYSROOT="${BUILD_ROOT}/sysroot"
SRC_CACHE="${BUILD_ROOT}/musl-src"
WORK="${BUILD_ROOT}/musl-build"
STAGE_ROOT="${BUILD_ROOT}/.sysroot-stage-$$"

MUSL_URL="https://github.com/tombl/musl.git"
MUSL_COMMIT="637b0d25dafa7e4740357f25fb0b5e3949f1ed1f"
MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_LINUX_FORCE:-0}"
KEEP_BUILD="${WASM_LINUX_KEEP_BUILD:-0}"

is_complete_sysroot() {
  [ -f "${SYSROOT}/include/stdio.h" ] &&
  [ -f "${SYSROOT}/lib/libc.a" ] &&
  [ -f "${SYSROOT}/lib/crt1.o" ] &&
  [ -f "${SYSROOT}/LICENSE.musl" ]
}

echo "wasm-linux: musl wasm32 sysroot"
echo "  build root: ${BUILD_ROOT}"
echo "  musl pin  : ${MUSL_COMMIT} (${MUSL_URL})"
echo "  compiler  : ${MUSL_CC}"

if [ "${FORCE}" != "1" ] && is_complete_sysroot; then
  echo "wasm-linux: cached sysroot: ${SYSROOT}"
  echo "wasm-linux: set WASM_LINUX_FORCE=1 to rebuild"
  exit 0
fi

command -v "${MUSL_CC}" >/dev/null 2>&1 || die "MUSL_CC '${MUSL_CC}' not found"

if [ -z "${MUSL_LD}" ]; then
  MUSL_LD="$(command -v wasm-ld 2>/dev/null || true)"
fi
if [ -z "${MUSL_LD}" ]; then
  MUSL_LD="$("${MUSL_CC}" --target=wasm32 -print-prog-name=wasm-ld 2>/dev/null || true)"
  [ -x "${MUSL_LD}" ] || MUSL_LD=""
fi
[ -n "${MUSL_LD}" ] && command -v "${MUSL_LD}" >/dev/null 2>&1 \
  || die "MUSL_LD/wasm-ld not found (install LLVM wasm-ld or set MUSL_LD)"
MUSL_LD_PATH="$(command -v "${MUSL_LD}")"
echo "  linker    : ${MUSL_LD_PATH}"

if [ "${FORCE}" = "1" ]; then
  rm -rf "${SYSROOT}" "${STAGE_ROOT}"
fi

PHASE=acquire-source
if [ -n "${WASM_LINUX_MUSL_SRC:-}" ]; then
  SRC="$(cd "${WASM_LINUX_MUSL_SRC}" && pwd)"
  [ -f "${SRC}/arch/wasm32/syscall_arch.h" ] \
    || die "WASM_LINUX_MUSL_SRC=${SRC} is not a tombl/musl wasm32 tree"
  [ -f "${SRC}/COPYRIGHT" ] \
    || die "WASM_LINUX_MUSL_SRC=${SRC} has no COPYRIGHT (musl license)"
  echo "  source    : ${SRC} (external; expected pin ${MUSL_COMMIT})"
else
  command -v git >/dev/null 2>&1 \
    || die "git not found; set WASM_LINUX_MUSL_SRC to an existing tombl/musl checkout"
  if [ ! -f "${SRC_CACHE}/arch/wasm32/syscall_arch.h" ]; then
    echo "  source    : cloning ${MUSL_URL}"
    rm -rf "${SRC_CACHE}"
    git clone --depth 1 "${MUSL_URL}" "${SRC_CACHE}" \
      || die "git clone of ${MUSL_URL} failed"
  fi
  HEAD_REV="$(git -C "${SRC_CACHE}" rev-parse HEAD 2>/dev/null || true)"
  if [ "${HEAD_REV}" != "${MUSL_COMMIT}" ]; then
    echo "  source    : pinning commit ${MUSL_COMMIT}"
    if ! git -C "${SRC_CACHE}" fetch --depth 1 origin "${MUSL_COMMIT}"; then
      # Some servers refuse fetch-by-SHA on a shallow clone; deepen instead.
      git -C "${SRC_CACHE}" fetch --unshallow origin \
        || git -C "${SRC_CACHE}" fetch origin \
        || die "git fetch of pinned commit failed"
    fi
    git -C "${SRC_CACHE}" -c advice.detachedHead=false checkout --detach "${MUSL_COMMIT}" \
      || die "git checkout of pinned commit failed"
  fi
  SRC="${SRC_CACHE}"
fi

PHASE=copy-source
rm -rf "${WORK}" "${STAGE_ROOT}"
mkdir -p "${WORK}"
cp -a "${SRC}/." "${WORK}/"
rm -rf "${WORK}/.git"

PHASE=patch-configure
if ! grep -q '^wasm32\*) ARCH=wasm32 ;;' "${WORK}/configure"; then
  sed -i 's/^unknown) fail /wasm32*) ARCH=wasm32 ;;\nunknown) fail /' "${WORK}/configure"
fi
grep -q '^wasm32\*) ARCH=wasm32 ;;' "${WORK}/configure" \
  || die "could not add the wasm32 case to configure"

PHASE=configure
(
  cd "${WORK}"
  CC="${MUSL_CC}" CFLAGS="--target=wasm32 -O2" \
    ./configure --target=wasm32 --disable-shared --enable-static \
      --prefix="${STAGE_ROOT}"
) || die "configure failed"

PHASE=make
( cd "${WORK}" && make -j"${JOBS}" CC="${MUSL_CC}" LD="${MUSL_LD_PATH}" ) \
  || die "make failed"

PHASE=install
( cd "${WORK}" && make install ) || die "make install failed"

for f in include/stdio.h lib/libc.a lib/crt1.o; do
  [ -f "${STAGE_ROOT}/${f}" ] || die "installed sysroot is missing ${f}"
done

# bin/musl-clang is a host-target wrapper; this sysroot is static + cross only.
rm -rf "${STAGE_ROOT}/bin"
cp "${SRC}/COPYRIGHT" "${STAGE_ROOT}/LICENSE.musl"

PHASE=publish
{
  echo "source: ${MUSL_URL}"
  echo "commit: ${MUSL_COMMIT}"
  echo "license: MIT (see sysroot/LICENSE.musl)"
  echo "musl_cc: $("${MUSL_CC}" --version 2>/dev/null | head -1)"
  echo "musl_ld: ${MUSL_LD_PATH} ($("${MUSL_LD_PATH}" --version 2>/dev/null | head -1))"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "${BUILD_ROOT}/SOURCE-PIN"

rm -rf "${SYSROOT}"
mv "${STAGE_ROOT}" "${SYSROOT}"

if [ "${KEEP_BUILD}" != "1" ]; then
  rm -rf "${WORK}"
fi

echo "wasm-linux: sysroot ready: ${SYSROOT}"
echo "  libc.a : $(du -h "${SYSROOT}/lib/libc.a" | cut -f1)"
echo "  crt1.o : $(du -h "${SYSROOT}/lib/crt1.o" | cut -f1)"
echo "  license: ${SYSROOT}/LICENSE.musl"
echo "  pin    : ${BUILD_ROOT}/SOURCE-PIN"