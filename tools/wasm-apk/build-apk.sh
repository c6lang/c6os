#!/usr/bin/env bash
# tools/wasm-apk/build-apk.sh -- build apk-tools 2.14.13 as a static
# wasm32-linux module against the existing musl sysroot.
#
# This is a cross build, not an Alpine x86_64 package extraction:
#   * sources are the pinned apk-tools and zlib tarballs (pins.env), with
#     pkgver/pkgrel/sha512 re-checked against the pinned APKBUILDs every run;
#   * OpenSSL is NOT cross-compiled.  tools/wasm-apk/evp-shim supplies the EVP
#     digest surface (real MD5/SHA1/SHA256/SHA512, no RSA/PEM/TLS/X509); the
#     shim's own self-test must pass on the host before the wasm build starts;
#   * the output imports only linux.syscall and linux.get_thread_area.  The
#     latter is musl's __get_tp(); there is no WASI, no emscripten and no
#     JS glue embedded in the module.
#
# Usage:  bash tools/wasm-apk/build-apk.sh
# Env:    WASM_APK_PROXY=http://host:port   proxy for the source downloads
#         CLANG=clang  WASM_LD=/path/to/wasm-ld  WASM_LINUX_SYSROOT=...
# Output: build/wasm-apk/apk.wasm  (plus build/wasm-apk/logs/*.log)
#
# Nothing here writes to the sysroot or to the shared checkout.
set -euo pipefail
shopt -s nullglob

SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$SELF_DIR/../.." && pwd)
# shellcheck source=pins.env
source "$SELF_DIR/pins.env"

OUT="$ROOT/build/wasm-apk"
DOWNLOADS="$OUT/downloads"
SRC="$OUT/src"
BLD="$OUT/build"
OBJ="$BLD/obj"
LOGS="$OUT/logs"
SYSROOT="${WASM_LINUX_SYSROOT:-$ROOT/$WASM_LINUX_SYSROOT_DEFAULT}"
CLANG="${CLANG:-clang}"
AR="${AR:-$(command -v llvm-ar || command -v ar)}"
APK_WASM="$OUT/apk.wasm"

mkdir -p "$DOWNLOADS" "$SRC" "$BLD" "$OBJ" "$LOGS"
LOG="$LOGS/build-apk.log"
exec > >(tee -a "$LOG") 2>&1

die() { echo "build-apk: ERROR: $*" >&2; exit 1; }
say() { echo "==> $*"; }

say "apk-tools $APK_APKTOOLS_PKGVER-r$APK_APKTOOLS_PKGREL, zlib $APK_ZLIB_PKGVER, sysroot $SYSROOT"
[ -f "$SYSROOT/lib/crt1.o" ] || die "missing $SYSROOT/lib/crt1.o (build tools/wasm-linux first)"
[ -f "$SYSROOT/lib/libc.a" ] || die "missing $SYSROOT/lib/libc.a"
[ -f "$SELF_DIR/evp-shim/shim.c" ] || die "missing evp-shim sources"
command -v "$CLANG" >/dev/null || die "clang not found"
command -v patch >/dev/null || die "patch not found"
command -v node >/dev/null || die "node not found (needed for the import check)"

WASM_LD="${WASM_LD:-$("$CLANG" -print-prog-name=wasm-ld 2>/dev/null || true)}"
[ -n "$WASM_LD" ] && [ -x "$WASM_LD" ] || die "wasm-ld not found; set WASM_LD=/path/to/wasm-ld"
say "clang: $("$CLANG" --version | head -1)"
say "wasm-ld: $WASM_LD"

# ---------------------------------------------------------------------------
# compiler-rt builtins for wasm32.  clang's own resource dir on this distro
# has no wasm32 builtins, so reuse the wasi-sdk resource dir already present in
# this repository's build tree (or /tmp for a freshly bootstrapped tree).
# ---------------------------------------------------------------------------
BUILTINS=""
for cand in \
	"$SYSROOT/lib/libclang_rt.builtins-wasm32.a" \
	"$SYSROOT/lib/libclang_rt.builtins.a" \
	/tmp/wasm-alpine/wasi-sdk-*/lib/clang/*/lib/wasm32-unknown-wasi/libclang_rt.builtins.a \
	"$ROOT"/build/wasm-alpine/toolchain/wasi-sdk/lib/clang/*/lib/wasm32-*/libclang_rt.builtins.a
do
	[ -f "$cand" ] && { BUILTINS="$cand"; break; }
done
[ -n "$BUILTINS" ] || die "wasm32 libclang_rt.builtins.a not found (set BUILTINS=... or install wasi-sdk)"
say "builtins: $BUILTINS"

# ---------------------------------------------------------------------------
# verified downloads.  A cached file is re-verified; a bad cache is fatal.
# ---------------------------------------------------------------------------
PROXY_ARGS=()
if [ -n "${WASM_APK_PROXY:-}" ]; then
	PROXY_ARGS=(-x "$WASM_APK_PROXY")
elif [ -n "${HTTPS_PROXY:-}" ]; then
	PROXY_ARGS=(-x "$HTTPS_PROXY")
elif [ -n "${https_proxy:-}" ]; then
	PROXY_ARGS=(-x "$https_proxy")
fi

download() {
	local url=$1 dest=$2 tmp="$2.part"
	rm -f "$tmp"
	if ! curl -fsSL --retry 3 --connect-timeout 20 "${PROXY_ARGS[@]}" -o "$tmp" "$url"; then
		rm -f "$tmp"
		if [ ${#PROXY_ARGS[@]} -eq 0 ] &&
		   curl -fsS -m 2 -x http://127.0.0.1:2334 https://api.ipify.org >/dev/null 2>&1; then
			say "direct download failed; retrying through local proxy 127.0.0.1:2334"
			curl -fsSL --retry 3 -x http://127.0.0.1:2334 -o "$tmp" "$url" ||
				{ rm -f "$tmp"; return 1; }
		else
			return 1
		fi
	fi
	mv "$tmp" "$dest"
}

sha512_of() { sha512sum "$1" | awk '{print $1}'; }
sha256_of() { sha256sum "$1" | awk '{print $1}'; }

fetch_verified() {
	local url=$1 dest=$2 want=$3 bytes=$4 algo=$5 got
	if [ -f "$dest" ]; then
		if [ "$algo" = sha512 ]; then got=$(sha512_of "$dest"); else got=$(sha256_of "$dest"); fi
		if [ "$got" = "$want" ] && [ "$(stat -c %s "$dest")" = "$bytes" ]; then
			say "cached $(basename "$dest") ($bytes bytes, $algo verified)"
			return 0
		fi
		say "cached $(basename "$dest") failed verification; re-downloading"
		rm -f "$dest"
	fi
	say "fetch $url"
	download "$url" "$dest" || die "download failed: $url"
	if [ "$algo" = sha512 ]; then got=$(sha512_of "$dest"); else got=$(sha256_of "$dest"); fi
	[ "$got" = "$want" ] || die "$(basename "$dest"): $algo $got != pinned $want"
	[ "$(stat -c %s "$dest")" = "$bytes" ] ||
		die "$(basename "$dest"): size $(stat -c %s "$dest") != pinned $bytes"
	say "verified $(basename "$dest") $algo=$got"
}

fetch_apkbuild() {
	local name=$1 rel=$2 want=$3 dest="$DOWNLOADS/APKBUILD.$1"
	if [ -f "$dest" ] && [ "$(sha256_of "$dest")" = "$want" ]; then
		say "cached APKBUILD.$name (sha256 verified)"
		return 0
	fi
	rm -f "$dest"
	download "$APK_APORTS_RAW_BASE/main/$rel/APKBUILD" "$dest" ||
		die "cannot fetch aports/$rel/APKBUILD"
	[ "$(sha256_of "$dest")" = "$want" ] ||
		die "APKBUILD.$name sha256 $(sha256_of "$dest") != pinned $want"
	say "verified APKBUILD.$name sha256=$want"
}

# The APKBUILD size is not pinned, so fetch_apkbuild() above does the digest
# check directly.  This helper re-reads pkgver/pkgrel and requires the pinned
# tarball sha512 to appear in the APKBUILD's sha512sums block.
check_apkbuild_fields() {
	local file=$1 name=$2 ver=$3 rel=$4 sha=$5 got
	got=$(sed -n 's/^pkgver=//p' "$file" | head -1)
	[ "$got" = "$ver" ] || die "$name APKBUILD pkgver=$got != $ver"
	got=$(sed -n 's/^pkgrel=//p' "$file" | head -1)
	[ "$got" = "$rel" ] || die "$name APKBUILD pkgrel=$got != $rel"
	grep -q "$sha" "$file" || die "$name APKBUILD does not contain pinned sha512 $sha"
	say "$name APKBUILD pkgver=$ver pkgrel=$rel sha512 pin present"
}

# ---------------------------------------------------------------------------
# step 1: sources and their APKBUILD pins
# ---------------------------------------------------------------------------
fetch_apkbuild apk-tools apk-tools "$APK_APKTOOLS_APKBUILD_SHA256"
fetch_apkbuild zlib zlib "$APK_ZLIB_APKBUILD_SHA256"
check_apkbuild_fields "$DOWNLOADS/APKBUILD.apk-tools" apk-tools \
	"$APK_APKTOOLS_PKGVER" "$APK_APKTOOLS_PKGREL" "$APK_APKTOOLS_SHA512"
check_apkbuild_fields "$DOWNLOADS/APKBUILD.zlib" zlib \
	"$APK_ZLIB_PKGVER" "$APK_ZLIB_PKGREL" "$APK_ZLIB_SHA512"

APK_TARBALL="$DOWNLOADS/apk-tools-v$APK_APKTOOLS_PKGVER.tar.gz"
ZLIB_TARBALL="$DOWNLOADS/zlib-$APK_ZLIB_PKGVER.tar.gz"
fetch_verified "$APK_APKTOOLS_SOURCE_URL" "$APK_TARBALL" \
	"$APK_APKTOOLS_SHA512" "$APK_APKTOOLS_TARBALL_BYTES" sha512
fetch_verified "$APK_ZLIB_SOURCE_URL" "$ZLIB_TARBALL" \
	"$APK_ZLIB_SHA512" "$APK_ZLIB_TARBALL_BYTES" sha512

# ---------------------------------------------------------------------------
# step 2: EVP shim self-test on the host compiler.  The wasm binary must never
# be built from digest code that has not matched published vectors.
# ---------------------------------------------------------------------------
say "host self-test of evp-shim (MD5/SHA1/SHA256/SHA512 vectors)"
HOST_CC="${HOST_CC:-cc}"
"$HOST_CC" -std=gnu11 -O2 -Wall -Wextra -Wno-unused-parameter \
	-I"$SELF_DIR/evp-shim/include" \
	"$SELF_DIR/evp-shim/shim.c" "$SELF_DIR/evp-shim/evp-selftest.c" \
	-o "$BLD/evp-selftest"
"$BLD/evp-selftest"

# ---------------------------------------------------------------------------
# step 3: zlib 1.3.2 static (apk's only third-party library)
# ---------------------------------------------------------------------------
say "build zlib $APK_ZLIB_PKGVER"
ZLIB_DIR="$SRC/zlib-$APK_ZLIB_PKGVER"
rm -rf "$ZLIB_DIR"
tar -xzf "$ZLIB_TARBALL" -C "$SRC"
ZLIB_OBJ="$BLD/zlib"
rm -rf "$ZLIB_OBJ"; mkdir -p "$ZLIB_OBJ"
ZLIB_SRCS=(adler32 compress crc32 deflate gzclose gzlib gzread gzwrite
	infback inffast inflate inftrees trees uncompr zutil)
for f in "${ZLIB_SRCS[@]}"; do
	"$CLANG" --target=wasm32 -matomics -mbulk-memory -O2 -fno-strict-aliasing \
		--sysroot="$SYSROOT" -DHAVE_UNISTD_H -I"$ZLIB_DIR" \
		-c "$ZLIB_DIR/$f.c" -o "$ZLIB_OBJ/$f.o"
done
"$AR" rcs "$ZLIB_OBJ/libz.a" "$ZLIB_OBJ"/*.o
say "zlib: $(stat -c %s "$ZLIB_OBJ/libz.a") bytes"

# ---------------------------------------------------------------------------
# step 4: evp-shim static object for wasm
# ---------------------------------------------------------------------------
say "build evp-shim for wasm32"
"$CLANG" --target=wasm32 -matomics -mbulk-memory -O2 --sysroot="$SYSROOT" \
	-I"$SELF_DIR/evp-shim/include" -c "$SELF_DIR/evp-shim/shim.c" \
	-o "$OBJ/evp-shim.o"
"$AR" rcs "$BLD/libcrypto-shim.a" "$OBJ/evp-shim.o"

# ---------------------------------------------------------------------------
# step 5: apk-tools sources, generated headers, wasm32 arch patch
# ---------------------------------------------------------------------------
say "prepare apk-tools $APK_APKTOOLS_PKGVER sources"
APK_DIR="$SRC/$APK_APKTOOLS_BUILDDIR"
rm -rf "$APK_DIR"
tar -xzf "$APK_TARBALL" -C "$SRC"
patch -d "$APK_DIR" -p1 --batch --forward \
	< "$SELF_DIR/patches/0001-apk-defines-wasm32-arch.patch"
grep -q '"wasm32"' "$APK_DIR/src/apk_defines.h" ||
	die "wasm32 arch patch did not apply"

# apk's build generates help.h (Lua) and libfetch error tables.  Lua is
# disabled, matching the APKBUILD's LUA=no path; the error tables are generated
# exactly as Make.rules does.
printf '#define NO_HELP\n' > "$APK_DIR/src/help.h"
(cd "$APK_DIR" &&
	sh libfetch/errlist.sh ftp_errlist FTP libfetch/ftp.errors > libfetch/ftperr.h &&
	sh libfetch/errlist.sh http_errlist HTTP libfetch/http.errors > libfetch/httperr.h)

say "build evp-shim wasm32 object and compat object"
COMPAT_INC="$SELF_DIR/compat/include"
"$CLANG" --target=wasm32 -matomics -mbulk-memory -O2 --sysroot="$SYSROOT" \
	-I"$COMPAT_INC" -c "$SELF_DIR/compat/wasm-apk-compat.c" -o "$OBJ/compat.o"

APK_CFLAGS=(
	--target=wasm32 -matomics -mbulk-memory -O2 --sysroot="$SYSROOT"
	-std=gnu11 -Wall -Wstrict-prototypes
	-Wno-single-bit-bitfield-constant-conversion
	-Wno-unused-parameter -Wno-unused-but-set-variable
	-D_GNU_SOURCE -D__linux -D__linux__ -D_FILE_OFFSET_BITS=64 -D_ATFILE_SOURCE
	-DOPENSSL_NO_ENGINE
	-DAPK_VERSION="\"$APK_APKTOOLS_PKGVER-r$APK_APKTOOLS_PKGREL\""
	-I"$APK_DIR/src" -I"$APK_DIR/libfetch"
	-I"$SELF_DIR/evp-shim/include" -I"$COMPAT_INC" -I"$ZLIB_DIR"
	-include "$COMPAT_INC/wasm-apk-compat.h"
)

say "compile apk-tools sources for wasm32"
APK_SRCS=(common database package commit solver version atom blob hash print io
	io_url io_gunzip io_archive help app_add app_del app_fix app_update
	app_upgrade app_info app_list app_search app_manifest app_policy app_stats
	app_cache app_version app_index app_fetch app_verify app_dot app_audit
	apk-static)
for f in "${APK_SRCS[@]}"; do
	"$CLANG" "${APK_CFLAGS[@]}" -c "$APK_DIR/src/$f.c" -o "$OBJ/apk-$f.o"
done
FETCH_SRCS=(common fetch file ftp http)
for f in "${FETCH_SRCS[@]}"; do
	"$CLANG" "${APK_CFLAGS[@]}" -c "$APK_DIR/libfetch/$f.c" -o "$OBJ/fetch-$f.o"
done
say "compiled ${#APK_SRCS[@]} apk objects + ${#FETCH_SRCS[@]} libfetch objects"

# ---------------------------------------------------------------------------
# step 6: link static wasm (no WASI, no shared libraries, no dynamic imports)
# ---------------------------------------------------------------------------
say "link apk.wasm"
"$CLANG" --target=wasm32 -matomics -mbulk-memory -O2 --sysroot="$SYSROOT" \
	-fuse-ld="$WASM_LD" -nostdlib -static \
	-Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
	-Wl,--stack-first -Wl,-z,stack-size=1048576 \
	"$SYSROOT/lib/crt1.o" "$OBJ/compat.o" "$OBJ"/apk-*.o "$OBJ"/fetch-*.o \
	"$ZLIB_OBJ/libz.a" "$BLD/libcrypto-shim.a" "$BUILTINS" -lc \
	-o "$APK_WASM"
say "apk.wasm: $(stat -c %s "$APK_WASM") bytes sha256=$(sha256_of "$APK_WASM")"

# ---------------------------------------------------------------------------
# step 7: verify import surface and run the real binary under linux-host.mjs
# ---------------------------------------------------------------------------
say "verify imports/exports"
node - "$APK_WASM" <<'EOF'
const fs = require("fs");
const wasm = process.argv[2];
const mod = new WebAssembly.Module(fs.readFileSync(wasm));
const imports = WebAssembly.Module.imports(mod);
const names = imports.map((i) => `${i.module}.${i.name}`);
const allowed = new Set(["linux.syscall", "linux.get_thread_area"]);
console.log("imports: " + (names.join(", ") || "(none)"));
for (const imp of imports) {
  const key = `${imp.module}.${imp.name}`;
  if (imp.kind !== "function" || !allowed.has(key)) {
    console.error(`FAIL: unexpected import ${key}:${imp.kind}`);
    process.exit(1);
  }
}
for (const need of allowed) {
  if (!names.includes(need)) {
    console.error(`FAIL: missing expected import ${need}`);
    process.exit(1);
  }
}
const exports = WebAssembly.Module.exports(mod);
if (!exports.some((e) => e.name === "_start" && e.kind === "function")) {
  console.error("FAIL: no exported _start");
  process.exit(1);
}
if (!exports.some((e) => e.kind === "memory")) {
  console.error("FAIL: no exported memory");
  process.exit(1);
}
console.log("PASS: import surface is linux.syscall + linux.get_thread_area only");
EOF

say "run apk --version under tools/wasm-linux/linux-host.mjs"
SMOKE_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/wasm-apk-version.XXXXXX")
trap 'rm -rf "${SMOKE_ROOT:-}"; rm -f "${APK_WASM}.tmp"' EXIT
VERSION=$(node "$ROOT/tools/wasm-linux/linux-host.mjs" --root "$SMOKE_ROOT" \
	"$APK_WASM" --version 2>"$LOGS/version.stderr")
EXPECTED="apk-tools $APK_APKTOOLS_PKGVER-r$APK_APKTOOLS_PKGREL, compiled for wasm32."
printf 'version stdout: %s\n' "$VERSION"
[ "$VERSION" = "$EXPECTED" ] || die "apk --version: '$VERSION' != '$EXPECTED'"
say "PASS: apk-tools $APK_APKTOOLS_PKGVER-r$APK_APKTOOLS_PKGREL runs in the wasm32-linux guest"
say "output: $APK_WASM"
say "logs:   $LOGS"
