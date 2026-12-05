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
#   - wasm-opt (binaryen) for the Asyncify pass that makes the shell forkable
#
# Configuration: `make allnoconfig` followed by an explicit sed-enable list
# (CONFIG_BUSYBOX/STATIC/LFS, SH_IS_ASH, ash + its standalone builtins, the
# process/filesystem applets, and only the FEATURE_* symbols those applets need
# at runtime).  The published busybox.wasm stays single-process and imports
# only linux.syscall / linux.get_thread_area; check-busybox.mjs relies on that.
# The ENOSYS fork/vfork stubs in busybox-compat/ are *weak*, so a second link
# supplies forkshim.c's real async `linux.fork` import and runs it through
# `wasm-opt --asyncify` (see tools/wasm-linux/check-make-recipe.mjs and
# tools/wasm-v4/check-v4.mjs for the same recipe).  That second artifact is
# what the Alpine image ships as /bin/busybox, so ash can fork/exec external
# applets and ps/top/less/vi work instead of failing with ENOSYS.
#
# Output (all under build/, which is .gitignored):
#   build/wasm-linux/busybox.wasm      single-process module (_start +
#                                      __heap_base), linux.syscall only
#   build/wasm-linux/sh-async.wasm     same BusyBox objects + real fork,
#                                      Asyncify-instrumented; image /bin/busybox
#   build/wasm-linux/busybox-src/      extracted + configured source tree
#   build/wasm-linux/busybox-build/    generated CC wrapper, compat objects
#   build/wasm-linux/make.log          full make output (kept on failure too)
#   build/wasm-linux/busybox.stamp     cache key (see below)
#
# Re-running is a cache hit when both wasm modules and the stamp agree; set
# WASM_LINUX_BUSYBOX_FORCE=1 to force a clean re-extract and rebuild.
#
# Environment overrides:
#   WASM_LINUX_BUILD_DIR        output/cache root (default <repo>/build/wasm-linux)
#   WASM_LINUX_BUSYBOX_TARBALL  use this source tarball (otherwise look in
#                               build/wasm-alpine/, then build/wasm-linux/,
#                               then download it from busybox.net)
#   WASM_LINUX_COMPILER_RT      wasm32 libclang_rt.builtins*.a
#   WASM_LINUX_AR               llvm-ar for BusyBox archive building
#   WASM_OPT                    binaryen wasm-opt (default wasm-opt)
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
SH_LINKED="${BUILD_ROOT}/sh-fork-linked.wasm"
SH_OUT="${BUILD_ROOT}/sh-async.wasm"
LOG="${BUILD_ROOT}/make.log"
STAMP="${BUILD_ROOT}/busybox.stamp"

BUSYBOX_VER="1.38.0"
BUSYBOX_SHA256="34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2"
BUSYBOX_URL="https://busybox.net/downloads/busybox-${BUSYBOX_VER}.tar.bz2"

MUSL_CC="${MUSL_CC:-clang}"
MUSL_LD="${MUSL_LD:-}"
HOSTCC="${HOSTCC:-cc}"
WASM_OPT="${WASM_OPT:-wasm-opt}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
FORCE="${WASM_LINUX_BUSYBOX_FORCE:-0}"

# BusyBox applets that need no host process spawn.  `ash` is included; the
# `sh` applet name comes from CONFIG_SH_IS_ASH (there is no CONFIG_SH symbol).
# With CONFIG_FEATURE_SH_STANDALONE the builtins (echo, printf, redirection)
# run inside the shell, so `sh -c` needs no execve.  Keep this list in sync
# with check-busybox.mjs (it asserts `busybox --list` contains every entry).
#
# The first 23 entries are the original, single-process base image.  The rest
# are still compiled by the same `make` and are present in *both* modules; the
# fork-free ones (ps, free, top's batch mode, df, ...) also work in the
# single-process busybox.wasm, while those that exec (less/vi/...) need the
# Asyncify'd sh-async.wasm.  Applets that genuinely cannot be compiled are not
# listed here: they must be reported as excluded rather than faked.
APPLETS=(
  echo cat ls grep sed awk wc head tail true false printf uname stat
  cut sort tr mkdir rm touch pwd
  ash
  ps top free kill
  find tar gzip less vi clear sleep date env xargs which du df mount
  uptime dmesg
  # Network: a client-only nc (no CONFIG_NC_SERVER: this host returns an honest
  # EOPNOTSUPP for listen/accept) and nslookup with BusyBox's own resolver, so
  # the query path is sendto/read over the guest's UDP:53 socket rather than
  # musl's recvmsg-based resolver.
  # wget is the real HTTP/HTTPS client: connect() goes through the host's
  # socket bridge (host-side relay in the browser, Node sockets natively), so
  # the guest never needs a direct network.  HTTPS uses BusyBox's internal TLS
  # (see FEATURES below); there is no host TLS helper and no CA verification.
  #
  # ifconfig/ping are the network-diagnostics surface.  Both are real BusyBox
  # applets, not text stubs: ifconfig reads the host's virtual `lo` through
  # SIOCGIFCONF/SIOCGIFFLAGS/... (linux-host.mjs), and ping sends a real ICMP
  # echo request through its AF_INET/SOCK_RAW socket to the bridge's
  # net.icmpEcho(), which answers only when a real relay measured a real echo.
  # There is no eth0 and no external IP in this guest, so ifconfig must never
  # print one.
  nc nslookup wget ifconfig ping
)

# FEATURE_* symbols the applets above need at runtime.  Each depends on the
# applet symbol that enable_applets already turned on; `make oldconfig` then
# keeps them instead of dropping them to allnoconfig's "n" default.
FEATURES=(
  CONFIG_FEATURE_PS_WIDE
  CONFIG_FEATURE_PS_LONG
  CONFIG_FEATURE_TOP_CPU_USAGE_PERCENTAGE
  CONFIG_FEATURE_TOP_CPU_GLOBAL_PERCENTS
  CONFIG_FEATURE_TOP_DECIMALS
  CONFIG_FEATURE_TOP_INTERACTIVE
  CONFIG_FEATURE_TAR_CREATE
  CONFIG_FEATURE_GZIP_DECOMPRESS
  CONFIG_FEATURE_DMESG_PRETTY
  # Re-expand PS1 on every prompt so ${PWD} follows the guest's real cwd.
  # (BusyBox's bash-style \w lives in libbb line editing, which this image
  # deliberately leaves off: the browser page owns line editing.)
  CONFIG_ASH_EXPAND_PRMT
  # nc: -w/-i and the other client extensions.  CONFIG_NC_SERVER is left
  # off on purpose: this host has no listen/accept, so nc must not offer -l.
  CONFIG_NC_EXTRA
  # nslookup: use BusyBox's internal resolver (sendto/read on UDP:53) instead
  # of libc's res_msend, which needs recvmsg and the host's virtual DNS only
  # answers on the simple datagram path.
  CONFIG_FEATURE_NSLOOKUP_BIG

  # wget's `--help` (and every other applet's) prints nothing without
  # SHOW_USAGE: allnoconfig leaves it off, so `--help` would be a silent exit 0.
  CONFIG_SHOW_USAGE

  # wget with BusyBox's internal TLS (no OpenSSL, no host helper).  TLS is a
  # hidden symbol that FEATURE_WGET_HTTPS selects, but list it explicitly so
  # the REQUIRED check proves the TLS code was really configured.
  # Security boundary: internal TLS encrypts with the peer-supplied key but
  # does NOT verify the certificate chain; wget says so on stderr
  # ("note: TLS certificate validation not implemented").
  # This is an MMU build (CONFIG_NOMMU stays off), so wget forks the TLS I/O
  # child in-process (xfork in networking/wget.c) and only uses the ssl_client
  # applet on NOMMU.  No CONFIG_SSL_CLIENT is needed here, and HTTPS only works
  # from the forkable sh-async.wasm, not from the single-process busybox.wasm.
  CONFIG_FEATURE_WGET_HTTPS
  CONFIG_TLS
  # Long options need the global getopt32long() parser enabled.
  CONFIG_LONG_OPTS
  CONFIG_FEATURE_WGET_LONG_OPTIONS
  CONFIG_FEATURE_WGET_TIMEOUT
  CONFIG_FEATURE_WGET_AUTHENTICATION
  CONFIG_FEATURE_WGET_STATUSBAR

  # ifconfig with no arguments must list the interfaces (BusyBox's
  # FEATURE_IFCONFIG_STATUS).  The enumeration itself still comes from real
  # ioctls; the host provides exactly one interface, loopback.
  CONFIG_FEATURE_IFCONFIG_STATUS

  # ping is the full-featured applet: -c/-s/-i/-W/-t option parsing and the
  # per-reply RTT/TTL output.  Without FEATURE_FANCY_PING BusyBox falls back to
  # "HOST is alive!" driven by SIGALRM, which this host does not deliver.
  # PING6/FEATURE_IPV6 stay off: the guest models IPv4 loopback only.
  CONFIG_FEATURE_FANCY_PING

  # Deliberately NOT enabled: CONFIG_FEATURE_EDITING (the libbb line editor)
  # and CONFIG_FEATURE_TAB_COMPLETION.  The browser page owns line editing and
  # Tab completion (tools/wasm-alpine-pages/browser/alpine-page.js consumes the
  # Tab byte before it reaches the guest ring); the guest does not ship libbb
  # lineedit.  Under this host ash is not attached to a real kernel PTY, so
  # lineedit_read_key()'s poll/read returns EAGAIN with no readiness, lineedit
  # returns -1, cmdloop() reads that as NODE_EOF and an interactive `sh` prints
  # its prompt and exits before running anything.  ASH_EXPAND_PRMT still
  # expands PS1 itself, so the prompt text is unchanged and no ANSI prompt is
  # introduced.  The negative assertion after oldconfig keeps both off.

  # Run NOFORK applets (true/false/echo/...) directly in the shell process.
  # Without this, ash's default command path calls vfork() before every applet;
  # the fork-free busybox.wasm has no working vfork, so scripts such as
  # `sh -c 'true'` died with "can't fork: Function not implemented" and then a
  # longjmp trap.  The forkshim only gives sh-async.wasm a real fork; this keeps
  # the single-process artifact honest.
  CONFIG_FEATURE_SH_NOFORK

  # Colored ls.  IS_DEFAULT only turns color on when the guest's LS_COLORS is
  # present (see coreutils/ls.c), so the image/profile keeps control of the
  # policy; `--color=always` works regardless.  Not `grep --color`: BusyBox
  # 1.38 has no such option.
  CONFIG_FEATURE_LS_COLOR
  CONFIG_FEATURE_LS_COLOR_IS_DEFAULT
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
command -v "${WASM_OPT}" >/dev/null 2>&1 \
  || die "wasm-opt '${WASM_OPT}' not found (needed for sh-async.wasm; set WASM_OPT)"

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
echo "  asyncify  : ${WASM_OPT} ($("${WASM_OPT}" --version 2>/dev/null | head -1))"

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
# compat/fork shim, builtins, applet list) changed.
# ---------------------------------------------------------------------------
SCRIPT_SHA="$(sha256_file "${BASH_SOURCE[0]}")"
COMPAT_SHA="$(sha256_file "${COMPAT_DIR}/wasm-compat.h")$(sha256_file "${COMPAT_DIR}/wasm-compat.c")"
FORKSHIM_SHA="$(sha256_file "${TOOLS_DIR}/forkshim.c")"

# Build-time source patches.  They are applied to the throw-away extracted tree
# only (never to the tarball or any vendored source), sorted by name so the
# order is stable.  0001-* is the ash cd error path; 0002-* keeps the applet
# inventory at the pinned 48 names if BusyBox ever adds the standalone-shell
# `busybox` table entry again; 0003-* makes ash's normal exit (EXEXIT/EXEND)
# leave via _exit() instead of the unsupported longjmp().
# x4d-ash-fork.patch and x4e-tty-repoll.patch document the *x86_64-linux-musl*
# BusyBox tree used by the x64lang lift in web/x64-alpine, where a real
# fork/exec process model and ash line editing are wanted.  They are
# intentionally not part of the wasm32 build (whose single process model and
# 0003 semantics must stay unchanged), so skip the whole x4[de]-* family here.
# x4e's diff header carries the feature tree's own paths, so it is applied with
# `patch -p4` (see README.md), not the -p1 below.
PATCH_DIR="${TOOLS_DIR}/busybox-patches"
PATCHES=()
if [ -d "${PATCH_DIR}" ]; then
  while IFS= read -r p; do PATCHES+=("${p}"); done \
    < <(find "${PATCH_DIR}" -maxdepth 1 -name '*.patch' -type f \
         ! -name 'x4[de]-*.patch' | LC_ALL=C sort)
fi
PATCH_SHA=""
if [ "${#PATCHES[@]}" -gt 0 ]; then
  for p in "${PATCHES[@]}"; do
    PATCH_SHA="${PATCH_SHA}$(basename "${p}"):$(sha256_file "${p}")"
  done
fi

compute_stamp() {
  echo "script_sha256: ${SCRIPT_SHA}"
  echo "tarball_sha256: ${TARBALL_SHA}"
  echo "compat_sha256: ${COMPAT_SHA}"
  echo "forkshim_sha256: ${FORKSHIM_SHA}"
  echo "patches_sha256: ${PATCH_SHA}"
  echo "sysroot_libc: $(sha256_file "${SYSROOT}/lib/libc.a")"
  echo "sysroot_crt1: $(sha256_file "${SYSROOT}/lib/crt1.o")"
  echo "builtins: $(basename "${RTLIB}") $(sha256_file "${RTLIB}")"
  echo "musl_cc: $("${MUSL_CC}" --version 2>/dev/null | head -1)"
  echo "musl_ld: $("${MUSL_LD}" --version 2>/dev/null | head -1)"
  echo "wasm_opt: $("${WASM_OPT}" --version 2>/dev/null | head -1)"
  echo "applets: ${APPLETS[*]}"
  echo "features: ${FEATURES[*]}"
}

PHASE=cache
if [ "${FORCE}" != "1" ] && [ -s "${OUT}" ] && [ -s "${SH_OUT}" ] && [ -f "${STAMP}" ] \
   && [ "$(compute_stamp)" = "$(cat "${STAMP}")" ]; then
  echo "wasm-linux: cached busybox: ${OUT} ($(wc -c < "${OUT}") bytes)"
  echo "wasm-linux: cached shell  : ${SH_OUT} ($(wc -c < "${SH_OUT}") bytes)"
  echo "wasm-linux: set WASM_LINUX_BUSYBOX_FORCE=1 to rebuild"
  exit 0
fi

if [ "${FORCE}" = "1" ]; then
  echo "  rebuild   : WASM_LINUX_BUSYBOX_FORCE=1"
  rm -f "${OUT}" "${SH_OUT}" "${SH_LINKED}" "${STAMP}"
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
# Build-time patches (throw-away tree only).  See busybox-patches/README for
# the details: 0001-* keeps ash's cd error path from longjmp()ing (the Asyncify
# artifact cannot carry Wasm EH/SjLj), 0002-* drops the extra "busybox"
# applet-table entry BusyBox can add for standalone-shell tab completion (so
# `busybox --list` stays at the pinned 48 applets even if that feature is ever
# turned back on), and 0003-* makes ash's normal exit (EXEXIT/EXEND: end of
# `sh -c ...`, the `exit` builtin) call _exit() with the real status instead of
# longjmp()ing to ash_main().
# ---------------------------------------------------------------------------
PHASE=patch
if [ "${#PATCHES[@]}" -gt 0 ]; then
  command -v patch >/dev/null 2>&1 || die "patch(1) is required to apply ${PATCH_DIR}/*.patch"
  for p in "${PATCHES[@]}"; do
    echo "  patch     : $(basename "${p}")"
    patch -d "${SRC}" -p1 --forward --batch --no-backup-if-mismatch -i "${p}" \
      >/dev/null || die "could not apply $(basename "${p}") (does it match BusyBox ${BUSYBOX_VER}?)"
  done
else
  echo "  patch     : none"
fi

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
for feature in "${FEATURES[@]}"; do
  enable_config "${feature}"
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
for feature in "${FEATURES[@]}"; do REQUIRED+=("${feature}"); done
missing=()
for sym in "${REQUIRED[@]}"; do
  grep -qx "${sym}=y" "${SRC}/.config" \
    || grep -qx "${sym}" "${SRC}/.config" \
    || missing+=("${sym}")
done
[ "${#missing[@]}" -eq 0 ] \
  || die "config did not enable: ${missing[*]} (see ${SRC}/.config)"
if grep -qx 'CONFIG_NOMMU=y' "${SRC}/.config"; then die "CONFIG_NOMMU must stay off"; fi
# The IPv6 ping applet and the NOMMU ssl_client helper are deliberately off.
# libbb line editing must stay off too: the guest is not a real PTY, lineedit
# gets EAGAIN and ash reads that as EOF (see the FEATURES note above); Tab
# completion belongs to the browser page.
for off in CONFIG_PING6 CONFIG_SSL_CLIENT CONFIG_FEATURE_EDITING CONFIG_FEATURE_TAB_COMPLETION; do
  if grep -qx "${off}=y" "${SRC}/.config"; then die "${off} must stay off"; fi
done
echo "  config    : $(grep -c '^CONFIG_.*=y' "${SRC}/.config") symbols, applets: ${APPLETS[*]}"
echo "  features  : ${FEATURES[*]}"

# ---------------------------------------------------------------------------
# Generated cross-compiler wrappers.  BusyBox's scripts/trylink probes the
# linker with $CC for every optional flag, so both compile and link modes have
# to work; link mode supplies the static musl startup and runtime explicitly.
#
# wasm32 setjmp/longjmp note (why there is no -mllvm -wasm-enable-sjlj here):
# the pinned musl wasm32 port implements setjmp/longjmp with LLVM's Wasm SjLj
# lowering (__wasm_longjmp throws tag 1, the setjmp frame catches it).  That
# requires every caller to be compiled with `-mllvm -wasm-enable-sjlj`, which
# emits WebAssembly exception-handling instructions.  A minimal setjmp/longjmp
# program proves the flag works in this sysroot, but binaryen 120's
# `wasm-opt --asyncify` rejects EH input ("unexpected expression type",
# Asyncify.cpp:1142), so sh-async.wasm -- the image's /bin/busybox -- cannot be
# instrumented if BusyBox carries SjLj.  busybox-patches/0001-* therefore makes
# ash's cd error path report the real errno and return 2 instead of
# longjmp'ing through raise_exception(); that is exactly the observable result
# of dash's evalbltin catch (message on stderr, status 2, shell keeps running)
# and does not fake the chdir.  busybox-patches/0003-* handles the other path on
# the same constraint: ash's normal exit (EXEXIT from the `exit` builtin, EXEND
# from the last `sh -c` command) runs exitreset()+exitshell() in place, so the
# shell calls the real _exit(exitstatus) instead of longjmp()ing to ash_main().
# Do not add the SjLj flag to BASE without re-testing the final
# `wasm-opt --asyncify` step.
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
      # The guest ABI is Linux (same syscalls, /proc, sysinfo), but clang's
      # wasm32-unknown target does not predefine __linux__.  BusyBox keys its
      # /proc-based ps/uptime/free code on it, so define it here just like a
      # real Linux cross compiler would.
      -D__linux__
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
  -Wl,--export-table \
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
# Forkable shell: relink the same objects with forkshim.c (strong fork/vfork
# that imports the async linux.fork) instead of the weak ENOSYS stubs, export
# __stack_pointer, then Asyncify exactly the two imports the host can suspend
# on (linux.fork for fork/vfork, linux.syscall for blocking pipe reads/wait4).
# This mirrors tools/wasm-linux/check-make-recipe.mjs and
# tools/wasm-v4/check-v4.mjs; the resulting module is the image's /bin/busybox.
# ---------------------------------------------------------------------------
PHASE=async-shell
FORKS_O="${WORK}/forkshim.o"
"${WORK}/bin/zcc" -O2 -c "${TOOLS_DIR}/forkshim.c" -o "${FORKS_O}" \
  2>"${WORK}/forkshim.log" \
  || { cat "${WORK}/forkshim.log" >&2; die "compiling tools/wasm-linux/forkshim.c failed"; }

# Every BusyBox object, excluding the host-side kconfig helper objects under
# scripts/ (those are x86-64 and must not enter a wasm link).
mapfile -t BUSYBOX_OBJECTS < <(
  find "${SRC}" -name '*.o' -not -path "${SRC}/scripts/*" | LC_ALL=C sort
)
[ "${#BUSYBOX_OBJECTS[@]}" -gt 0 ] || die "no BusyBox object files found under ${SRC}"

# --export-table lets linux-host.mjs call signal handlers by wasm table index
# (rt_sigaction stores an index; deliverSignal needs the exported table).
echo "wasm-linux: relinking ${#BUSYBOX_OBJECTS[@]} BusyBox objects with linux.fork"
if ! "${MUSL_CC}" --target=wasm32 -matomics -mbulk-memory --sysroot="${SYSROOT}" -O2 \
      -fuse-ld="${MUSL_LD}" -nostdlib -static \
      -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
      -Wl,--export=__stack_pointer -Wl,--export-table \
      -Wl,--stack-first -Wl,-z,stack-size=1048576 \
      "${SYSROOT}/lib/crt1.o" "${WORK}/wasm-compat.o" "${FORKS_O}" \
      "${BUSYBOX_OBJECTS[@]}" "${SRC}/libbb/lib.a" "${RTLIB}" \
      -L"${SYSROOT}/lib" -lc -o "${SH_LINKED}" >"${WORK}/sh-link.log" 2>&1; then
  echo "---- tail of ${WORK}/sh-link.log ----" >&2
  tail -n 30 "${WORK}/sh-link.log" >&2 || true
  die "forkable shell relink failed"
fi
if ! (cd "${WORK}" && "${WASM_OPT}" "${SH_LINKED}" --asyncify \
      --pass-arg=asyncify-imports@linux.fork,linux.syscall \
      -o "${SH_OUT}.tmp") >"${WORK}/sh-asyncify.log" 2>&1; then
  echo "---- tail of ${WORK}/sh-asyncify.log ----" >&2
  tail -n 30 "${WORK}/sh-asyncify.log" >&2 || true
  die "wasm-opt --asyncify failed for ${SH_OUT}"
fi
# binaryen 120 aborts inside Asyncify on unexpected EH constructs but can still
# exit 0, so trust the module, not the status: a valid output file must exist
# and the log must not contain the crash signature.  This is the check that
# catches the rejected SjLj variant: EH input makes binaryen abort here.
if [ ! -s "${SH_OUT}.tmp" ] \
   || grep -qE 'UNREACHABLE|unexpected expression type' "${WORK}/sh-asyncify.log"; then
  echo "---- tail of ${WORK}/sh-asyncify.log ----" >&2
  tail -n 30 "${WORK}/sh-asyncify.log" >&2 || true
  die "wasm-opt --asyncify did not produce a valid module (see ${WORK}/sh-asyncify.log)"
fi
mv "${SH_OUT}.tmp" "${SH_OUT}"
echo "wasm-linux: forkable shell: ${SH_OUT} ($(wc -c < "${SH_OUT}") bytes)"

# ---------------------------------------------------------------------------
# Publish + stamp
# ---------------------------------------------------------------------------
PHASE=publish
cp "${SRC}/busybox_unstripped" "${OUT}.tmp" || die "could not copy busybox_unstripped"
mv "${OUT}.tmp" "${OUT}"
compute_stamp > "${STAMP}.tmp"
mv "${STAMP}.tmp" "${STAMP}"

SIZE="$(wc -c < "${OUT}")"
SH_SIZE="$(wc -c < "${SH_OUT}")"
echo "wasm-linux: BusyBox ${BUSYBOX_VER} ready: ${OUT} (${SIZE} bytes)"
echo "  shell     : ${SH_OUT} (${SH_SIZE} bytes, Asyncify fork/exec)"
echo "  applets   : ${#APPLETS[@]} (${APPLETS[*]})"
echo "  imports   : busybox.wasm: linux.syscall, linux.get_thread_area"
echo "              sh-async.wasm: + linux.fork (verified by check-busybox.mjs)"
echo "  log       : ${LOG}"
echo "  stamp     : ${STAMP}"
