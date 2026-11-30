#!/usr/bin/env bash
#
# Build Alpine-edge BusyBox 1.38.0 for wasm32-wasip1.
#
# Inputs are pinned:
#   - BusyBox 1.38.0 source tarball (Alpine edge ships busybox 1.38.0-r8)
#   - wasi-sdk 29.0 (x86_64-linux), unless WASI_SDK_PATH points at a usable one
#   - the WASI Preview 1 patches/shim from breeze833/busybox-wasi, vendored in
#     tools/wasm-alpine/{patches,src,configs}
#
# Output: build/wasm-alpine/busybox.wasm (build/ is gitignored; never commit it).
#
# Re-running this script is safe: the toolchain and tarballs are cached under
# build/wasm-alpine/, while the BusyBox source tree is re-extracted and patched
# from scratch on every run so a failed/partial build cannot leak into the next.
#
# Environment overrides (all optional):
#   WASI_SDK_PATH          use an existing wasi-sdk 29.0 install (skips download)
#   WASM_ALPINE_BUILD_DIR  output/cache directory (default <repo>/build/wasm-alpine)
#   BUSYBOX_VER/BUSYBOX_SHA256/BUSYBOX_URL
#   WASI_SDK_VERSION/WASI_SDK_SHA256/WASI_SDK_URL
#   WASM_ALPINE_WASM_OPT=0 disable the optional wasm-opt -O2 pass
#   HOSTCC                 host C compiler used by BusyBox build helpers (gcc)
set -euo pipefail

STAGE="startup"
die() {
  echo "ERROR: $*" >&2
  exit 1
}
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "ERROR: wasm-alpine build failed during stage: ${STAGE} (exit ${rc})" >&2; fi' EXIT

TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${TOOLS_DIR}/../.." && pwd)"
BUILD_DIR="${WASM_ALPINE_BUILD_DIR:-${REPO_ROOT}/build/wasm-alpine}"
TOOLCHAIN_DIR="${BUILD_DIR}/toolchain"

BUSYBOX_VER="${BUSYBOX_VER:-1.38.0}"
BUSYBOX_SHA256="${BUSYBOX_SHA256:-34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2}"
BUSYBOX_TARBALL="busybox-${BUSYBOX_VER}.tar.bz2"
BUSYBOX_URL="${BUSYBOX_URL:-https://busybox.net/downloads/${BUSYBOX_TARBALL}}"
BUSYBOX_TARBALL_PATH="${BUILD_DIR}/${BUSYBOX_TARBALL}"
BUSYBOX_DIR="${BUILD_DIR}/busybox-${BUSYBOX_VER}"

WASI_SDK_VERSION="${WASI_SDK_VERSION:-29.0}"
WASI_SDK_MAJOR="${WASI_SDK_VERSION%%.*}"
WASI_SDK_TARBALL="wasi-sdk-${WASI_SDK_VERSION}-x86_64-linux.tar.gz"
WASI_SDK_URL="${WASI_SDK_URL:-https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_MAJOR}/${WASI_SDK_TARBALL}}"
WASI_SDK_SHA256="${WASI_SDK_SHA256:-87d1d1a2879d139cdc624b968efad3d4a97b8078cdff95e63ac88ecafd1a0171}"
WASI_SDK_PATH="${WASI_SDK_PATH:-}"

CONFIG="${TOOLS_DIR}/configs/wasi_defconfig"
PATCHES_DIR="${TOOLS_DIR}/patches"
SHIM_DIR="${TOOLS_DIR}/src/shim"
OUTPUT_WASM="${BUILD_DIR}/busybox.wasm"
HOSTCC="${HOSTCC:-gcc}"

PATCHES=(
  ash-forkfree.patch
  ash-hostbuiltin.patch
  ash-shebang.patch
  ash-nested-shell.patch
  applet-interrupt.patch
  ash-shebang-path.patch
  ash-complete-hostbuiltin.patch
)

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command '$1'${2:+ ($2)}"
}

sha256_of() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "${file}" | awk '{print $NF}'
  else
    die "no sha256 tool found (need sha256sum, shasum, or openssl)"
  fi
}

verify_sha256() {
  local want="$1" file="$2" got
  got="$(sha256_of "${file}")"
  if [ "${got}" != "${want}" ]; then
    die "sha256 mismatch for $(basename "${file}"): expected ${want}, got ${got}"
  fi
  echo "sha256 ok: $(basename "${file}")"
}

select_wasi_sdk() {
  if [ -n "${WASI_SDK_PATH}" ] && [ -x "${WASI_SDK_PATH}/bin/clang" ]; then
    echo "Using wasi-sdk from WASI_SDK_PATH: ${WASI_SDK_PATH}"
    return 0
  fi

  local cached="${TOOLCHAIN_DIR}/wasi-sdk"
  if [ -x "${cached}/bin/clang" ]; then
    WASI_SDK_PATH="${cached}"
    echo "Using cached wasi-sdk: ${WASI_SDK_PATH}"
    return 0
  fi

  mkdir -p "${TOOLCHAIN_DIR}"
  local tarball="${TOOLCHAIN_DIR}/${WASI_SDK_TARBALL}"
  if [ ! -f "${tarball}" ]; then
    need_cmd curl "needed to download wasi-sdk; or set WASI_SDK_PATH"
    STAGE="download wasi-sdk ${WASI_SDK_VERSION}"
    echo "Downloading ${WASI_SDK_TARBALL} (~114 MB) ..."
    rm -f "${tarball}.part"
    if ! curl -fL --retry 3 --connect-timeout 20 -o "${tarball}.part" "${WASI_SDK_URL}"; then
      rm -f "${tarball}.part"
      die "could not download ${WASI_SDK_URL}; set WASI_SDK_PATH to an existing wasi-sdk ${WASI_SDK_VERSION} to build offline"
    fi
    mv "${tarball}.part" "${tarball}"
  fi

  STAGE="verify wasi-sdk tarball"
  verify_sha256 "${WASI_SDK_SHA256}" "${tarball}"

  STAGE="extract wasi-sdk ${WASI_SDK_VERSION}"
  local tmp="${TOOLCHAIN_DIR}/extract.$$"
  rm -rf "${tmp}" "${cached}"
  mkdir -p "${tmp}"
  if ! tar -xzf "${tarball}" -C "${tmp}"; then
    rm -rf "${tmp}"
    die "could not extract ${tarball}"
  fi
  local extracted
  extracted="$(find "${tmp}" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "${extracted}" ]; then
    rm -rf "${tmp}"
    die "unexpected wasi-sdk archive layout in ${tarball}"
  fi
  mv "${extracted}" "${cached}"
  rm -rf "${tmp}"
  if [ ! -x "${cached}/bin/clang" ]; then
    die "wasi-sdk extraction incomplete (${cached}/bin/clang missing)"
  fi
  WASI_SDK_PATH="${cached}"
  echo "Using downloaded wasi-sdk: ${WASI_SDK_PATH}"
}

echo "=========================================================="
echo " Building Alpine-edge BusyBox ${BUSYBOX_VER} for wasm32-wasip1"
echo "=========================================================="
echo "Repo:      ${REPO_ROOT}"
echo "Build dir: ${BUILD_DIR}"

STAGE="check host prerequisites"
need_cmd tar
need_cmd make
need_cmd "${HOSTCC}" "BusyBox build helpers need a host C compiler"
need_cmd patch
need_cmd perl
need_cmd bzip2 "BusyBox source is a .tar.bz2"
mkdir -p "${BUILD_DIR}"

STAGE="select wasi-sdk"
select_wasi_sdk
[ -x "${WASI_SDK_PATH}/bin/clang" ] || die "wasi-sdk clang not found at ${WASI_SDK_PATH}/bin/clang"
echo "wasi-sdk:  ${WASI_SDK_PATH}"

STAGE="fetch BusyBox ${BUSYBOX_VER} source"
if [ ! -f "${BUSYBOX_TARBALL_PATH}" ]; then
  need_cmd curl "needed to download BusyBox; place ${BUSYBOX_TARBALL} in ${BUILD_DIR} to build offline"
  echo "Downloading ${BUSYBOX_TARBALL} ..."
  rm -f "${BUSYBOX_TARBALL_PATH}.part"
  if ! curl -fL --retry 3 --connect-timeout 20 -o "${BUSYBOX_TARBALL_PATH}.part" "${BUSYBOX_URL}"; then
    rm -f "${BUSYBOX_TARBALL_PATH}.part"
    die "could not download ${BUSYBOX_URL}; place ${BUSYBOX_TARBALL} in ${BUILD_DIR} to build offline"
  fi
  mv "${BUSYBOX_TARBALL_PATH}.part" "${BUSYBOX_TARBALL_PATH}"
fi
verify_sha256 "${BUSYBOX_SHA256}" "${BUSYBOX_TARBALL_PATH}"

STAGE="extract BusyBox source"
rm -rf "${BUSYBOX_DIR}"
tar -C "${BUILD_DIR}" -xjf "${BUSYBOX_TARBALL_PATH}"
[ -f "${BUSYBOX_DIR}/shell/ash.c" ] || die "BusyBox source extraction failed (${BUSYBOX_DIR}/shell/ash.c missing)"

STAGE="apply BusyBox patches"
# busybox 1.38.0's mode_string.c assumes the target libc exposes a fullmode_t;
# wasi-libc's mode_t is a bare u32. Same source fix as busybox-wasi.
if [ -f "${BUSYBOX_DIR}/libbb/mode_string.c" ]; then
  perl -0777 -i -pe 's/^#\s*if \(S_IRWXU.*?== 07777\n#\s*undef mode_t\n#\s*define mode_t unsigned short\n#\s*endif\n//ms' "${BUSYBOX_DIR}/libbb/mode_string.c"
else
  die "expected ${BUSYBOX_DIR}/libbb/mode_string.c for the mode_t source fix"
fi

for p in "${PATCHES[@]}"; do
  [ -f "${PATCHES_DIR}/${p}" ] || die "vendored patch missing: ${PATCHES_DIR}/${p}"
  echo "applying ${p}"
  if ! patch --no-backup-if-mismatch -p1 -d "${BUSYBOX_DIR}" < "${PATCHES_DIR}/${p}"; then
    die "patch failed: ${p} (BusyBox source not in the expected 1.38.0 state)"
  fi
done

STAGE="configure BusyBox (wasi_defconfig)"
[ -f "${CONFIG}" ] || die "vendored config missing: ${CONFIG}"
cp "${CONFIG}" "${BUSYBOX_DIR}/.config"
set +o pipefail
yes "" | make -C "${BUSYBOX_DIR}" oldconfig HOSTCC="${HOSTCC}" >/dev/null 2>&1 || true
set -o pipefail
grep -q '^CONFIG_ASH=y' "${BUSYBOX_DIR}/.config" || die "wasi_defconfig did not yield CONFIG_ASH=y"

STAGE="probe wasi-sdk exception-handling flags"
SJLJ_FLAGS=(-mexception-handling -mllvm -wasm-enable-sjlj)
if echo 'int main(void){return 0;}' | "${WASI_SDK_PATH}/bin/clang" -x c - -c "${SJLJ_FLAGS[@]}" -mllvm -wasm-use-legacy-eh=true -o /dev/null 2>/dev/null; then
  SJLJ_FLAGS+=(-mllvm -wasm-use-legacy-eh=true)
fi
CFLAGS_WASM=(
  "${SJLJ_FLAGS[@]}"
  -fno-sanitize=all
  -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID
  -D_WASI_EMULATED_PROCESS_CLOCKS -D_GNU_SOURCE -DSOCK_RDM=4
  -idirafter "${SHIM_DIR}/musl-compat"
  -include "${SHIM_DIR}/wasi_compat.h" -I"${SHIM_DIR}"
  -Wno-implicit-function-declaration -Wno-int-conversion
  -Wno-incompatible-pointer-types -Wno-error
)

STAGE="generate cross-compiler wrappers"
WORK_BIN="${BUILD_DIR}/work/bin"
OBJ_DIR="${BUILD_DIR}/obj"
rm -rf "${BUILD_DIR}/work"
mkdir -p "${WORK_BIN}" "${OBJ_DIR}"

CLANG_BIN="${WASI_SDK_PATH}/bin/clang"
WASM_LD="${WASI_SDK_PATH}/bin/wasm-ld"
AR_CMD="${WASI_SDK_PATH}/bin/llvm-ar"
for tool in "${CLANG_BIN}" "${WASM_LD}" "${AR_CMD}"; do
  [ -x "${tool}" ] || die "wasi-sdk tool missing or not executable: ${tool}"
done

{
  echo '#!/usr/bin/env bash'
  printf 'exec %q' "${CLANG_BIN}"
  printf ' %q' --target=wasm32-wasi
  for f in "${CFLAGS_WASM[@]}"; do
    printf ' %q' "${f}"
  done
  printf ' "$@"\n'
} > "${WORK_BIN}/zcc"

{
  echo '#!/usr/bin/env bash'
  echo 'args=()'
  echo 'for x in "$@"; do'
  echo '  case "$x" in'
  echo '    -r|-nostdlib|-m|elf_*) ;;'
  echo '    *) args+=("$x") ;;'
  echo '  esac'
  echo 'done'
  printf 'exec %q --relocatable "${args[@]}"\n' "${WASM_LD}"
} > "${WORK_BIN}/zld"

chmod +x "${WORK_BIN}/zcc" "${WORK_BIN}/zld"
export PATH="${WORK_BIN}:${PATH}"

STAGE="compile BusyBox objects"
CORES="$( (nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4) | head -n 1)"
MAKE_LOG="${BUILD_DIR}/make.log"
echo "Compiling with ${CORES} jobs (log: ${MAKE_LOG})"
# BusyBox's own final link is expected to fail under wasm-ld (the fork-free
# build links the objects itself below); only the objects are checked.
make -C "${BUSYBOX_DIR}" -j"${CORES}" CC=zcc LD=zld HOSTCC="${HOSTCC}" AR="${AR_CMD}" SKIP_STRIP=y \
  > "${MAKE_LOG}" 2>&1 || true
for need in libbb/lib.a shell/lib.a libbb/appletlib.o applets/applets.o; do
  if [ ! -f "${BUSYBOX_DIR}/${need}" ]; then
    echo "---- tail of ${MAKE_LOG} ----" >&2
    tail -n 40 "${MAKE_LOG}" >&2 || true
    die "BusyBox compilation did not produce ${need}"
  fi
done

STAGE="compile WASI shims"
"${WORK_BIN}/zcc" -O2 -c "${SHIM_DIR}/wasistubs.c" -o "${OBJ_DIR}/wasistubs.o"
"${WORK_BIN}/zcc" -O2 -c "${SHIM_DIR}/ppoll.c" -o "${OBJ_DIR}/ppoll.o"
"${WORK_BIN}/zcc" -O2 -c "${SHIM_DIR}/rt.c" -o "${OBJ_DIR}/rt.o"

STAGE="locate wasi-sysroot libraries"
SYSROOT_LIB="${WASI_SDK_PATH}/share/wasi-sysroot/lib/wasm32-wasip1"
if [ ! -d "${SYSROOT_LIB}" ]; then
  SYSROOT_LIB="${WASI_SDK_PATH}/share/wasi-sysroot/lib/wasm32-wasi"
fi
[ -d "${SYSROOT_LIB}" ] || die "wasi-sysroot libraries not found under ${WASI_SDK_PATH}/share/wasi-sysroot/lib"

CRT="${SYSROOT_LIB}/crt1-command.o"
LIBC="${SYSROOT_LIB}/libc.a"
EMU_GETPID="${SYSROOT_LIB}/libwasi-emulated-getpid.a"
EMU_SIGNAL="${SYSROOT_LIB}/libwasi-emulated-signal.a"
EMU_MMAN="${SYSROOT_LIB}/libwasi-emulated-mman.a"
EMU_CLOCKS="${SYSROOT_LIB}/libwasi-emulated-process-clocks.a"
for f in "${CRT}" "${LIBC}" "${EMU_GETPID}" "${EMU_SIGNAL}" "${EMU_MMAN}" "${EMU_CLOCKS}"; do
  [ -f "${f}" ] || die "missing wasi-sdk sysroot library: ${f}"
done
RTLIB="$(find "${WASI_SDK_PATH}" -name 'libclang_rt.builtins*.a' 2>/dev/null \
  | grep -E 'wasm32-unknown-wasi/|wasm32-wasi/|wasm32-unknown-wasip1/|/wasi/' | head -n 1 || true)"
if [ -z "${RTLIB}" ]; then
  RTLIB="$(find "${WASI_SDK_PATH}" -name 'libclang_rt.builtins*.a' 2>/dev/null | head -n 1 || true)"
fi
[ -n "${RTLIB}" ] || die "libclang_rt.builtins*.a not found under ${WASI_SDK_PATH}"
EXTRA_LIBS=("${LIBC}" "${EMU_GETPID}" "${EMU_SIGNAL}" "${EMU_MMAN}" "${EMU_CLOCKS}" "${RTLIB}")

STAGE="link busybox.wasm"
mapfile -t BUILTIN_OBJS < <(find "${BUSYBOX_DIR}" -name built-in.o | sort)
mapfile -t ARCHIVE_LIBS < <(find "${BUSYBOX_DIR}" -name lib.a | sort)
[ "${#BUILTIN_OBJS[@]}" -gt 0 ] || die "no BusyBox built-in.o objects to link"
[ "${#ARCHIVE_LIBS[@]}" -gt 0 ] || die "no BusyBox lib.a archives to link"

LINK_FLAGS=(
  --stack-first -z stack-size=1048576
  --import-undefined
  --wrap fcntl --wrap exit --wrap ioctl --wrap poll
  --wrap raise --wrap read --wrap write --wrap readv --wrap writev
  --wrap __wasilibc_fd_renumber
  --strip-debug
)
"${WASM_LD}" "${LINK_FLAGS[@]}" \
  "${CRT}" "${BUSYBOX_DIR}/libbb/appletlib.o" "${BUSYBOX_DIR}/applets/applets.o" \
  "${BUILTIN_OBJS[@]}" "${ARCHIVE_LIBS[@]}" \
  "${OBJ_DIR}/wasistubs.o" "${OBJ_DIR}/ppoll.o" "${OBJ_DIR}/rt.o" \
  "${EXTRA_LIBS[@]}" -o "${OUTPUT_WASM}"

if [ "${WASM_ALPINE_WASM_OPT:-1}" != "0" ] && command -v wasm-opt >/dev/null 2>&1; then
  STAGE="optimize wasm with wasm-opt"
  echo "Optimizing with wasm-opt -O2 ..."
  if wasm-opt -O2 "${OUTPUT_WASM}" -o "${OUTPUT_WASM}.opt"; then
    mv "${OUTPUT_WASM}.opt" "${OUTPUT_WASM}"
  else
    rm -f "${OUTPUT_WASM}.opt"
    echo "WARNING: wasm-opt failed; keeping the unoptimized module" >&2
  fi
fi

STAGE="verify output"
[ -s "${OUTPUT_WASM}" ] || die "link produced no output at ${OUTPUT_WASM}"
WASM_SIZE="$(wc -c < "${OUTPUT_WASM}")"

echo "Successfully generated: ${OUTPUT_WASM} (${WASM_SIZE} bytes)"
echo "Next: node tools/wasm-alpine/check.mjs"