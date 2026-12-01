#!/usr/bin/env bash
#
# Build the wasm-linux "Alpine" base image from artifacts that are already
# in build/.  Nothing is downloaded: this script lays out a guest filesystem
# tree, copies the pinned modules into it, creates the BusyBox applet
# symlinks, generates the local wasm package repository, and writes
# image.json.
#
# Inputs (override with the env vars below):
#   build/wasm-linux/sh-async.wasm           BusyBox ash, Asyncify
#   build/wasm-linux/make-recipe-async.wasm  GNU make, Asyncify (optional)
#   build/wasm-apk/apk.wasm                  static apk-tools 2.14.13 (wasm32)
#   build/wasm-apk/hello.wasm                wasm payload for the local repo
#                                            (built from tools/wasm-apk/hello.c
#                                            when missing)
#
# Output:
#   build/wasm-alpine-image/image/           guest "/" exported by linux-host
#     bin/busybox + applet symlinks
#     usr/bin/apk                            real apk-tools, wasm32
#     repo/wasm/wasm32/APKINDEX.tar.gz       generated local repo index
#     repo/wasm/wasm32/hello-1.0-r0.apk      wasm-only package (no ELF)
#     etc/apk/{arch,world,repositories}      arch=wasm32, repo=/repo/wasm
#     lib/apk/db/                            writable-format apk database
#   build/wasm-alpine-image/image/image.json manifest (paths sorted)
#
# The script is deterministic: same inputs => same file content (timestamps
# are not recorded).  The repository is regenerated every run by
# tools/wasm-apk/mkrepo.mjs; nothing under build/wasm-apk/test-root is
# copied in.  Last line on success is exactly:
#   wasm-alpine-image-built
#
# Usage:
#   bash tools/wasm-alpine-image/build-image.sh
#   WASM_ALPINE_BUILD_DIR=/tmp/wai bash tools/wasm-alpine-image/build-image.sh
#
set -euo pipefail
umask 022

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)

BUILD_DIR=${WASM_ALPINE_BUILD_DIR:-$REPO/build/wasm-alpine-image}
IMAGE=$BUILD_DIR/image
LINUX_BUILD=${WASM_LINUX_BUILD_DIR:-$REPO/build/wasm-linux}
SH_WASM=${WASM_LINUX_SH:-$LINUX_BUILD/sh-async.wasm}
MAKE_WASM=${WASM_LINUX_MAKE:-$LINUX_BUILD/make-recipe-async.wasm}
APK_WASM=${WASM_APK_WASM:-$REPO/build/wasm-apk/apk.wasm}
HELLO_WASM=${WASM_APK_HELLO:-$REPO/build/wasm-apk/hello.wasm}
MREPO=$REPO/tools/wasm-apk/mkrepo.mjs
NODE_BIN=${NODE:-node}

# Applets are enumerated from the copied BusyBox module itself (below), so
# this list can never drift from what was actually compiled and linked.
APPLETS=()

die() {
	printf 'FAIL: wasm-alpine-image: %s\n' "$*" >&2
	exit 1
}
trap 'printf "FAIL: wasm-alpine-image: command failed at line %s (status %s)\n" "$LINENO" "$?" >&2' ERR

command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
command -v "$NODE_BIN" >/dev/null 2>&1 || die "node is required"
[ -f "$SH_WASM" ] || die "missing BusyBox module: $SH_WASM"
[ -s "$SH_WASM" ] || die "empty BusyBox module: $SH_WASM"
[ -f "$APK_WASM" ] || die "missing apk module: $APK_WASM (run: bash tools/wasm-apk/build-apk.sh)"
[ -s "$APK_WASM" ] || die "empty apk module: $APK_WASM"
[ -f "$MREPO" ] || die "missing repository generator: $MREPO"

# Guest paths in the manifest are relative to the image root and use '/'.
rel_to_repo() {
	case "$1" in
		"$REPO"/*) printf '%s' "${1#"$REPO"/}" ;;
		*) printf '%s' "$1" ;;
	esac
}
json_escape() {
	local s=$1
	s=${s//\\/\\\\}
	s=${s//\"/\\\"}
	printf '%s' "$s"
}

# ---- fresh tree ---------------------------------------------------------

rm -rf "$IMAGE"
mkdir -p "$IMAGE/bin" "$IMAGE/sbin" "$IMAGE/etc" "$IMAGE/dev" \
	"$IMAGE/home/user" "$IMAGE/root" "$IMAGE/tmp" "$IMAGE/var/tmp" \
	"$IMAGE/var/cache/apk" "$IMAGE/usr/bin" "$IMAGE/proc" \
	"$IMAGE/etc/apk" "$IMAGE/lib/apk/db" "$IMAGE/repo/wasm/wasm32"

# ---- binaries -----------------------------------------------------------

cp "$SH_WASM" "$IMAGE/bin/busybox"
chmod 755 "$IMAGE/bin/busybox"

if [ -f "$MAKE_WASM" ]; then
	cp "$MAKE_WASM" "$IMAGE/bin/make"
	chmod 755 "$IMAGE/bin/make"
fi

# The real apk-tools module is a standalone wasm binary, not a BusyBox
# applet: /usr/bin is on PATH, so the guest runs it through ordinary execve.
cp "$APK_WASM" "$IMAGE/usr/bin/apk"
chmod 755 "$IMAGE/usr/bin/apk"

# Enumerate the real applet table of the module just copied, through the same
# wasm-linux host the guest runs on.  Relative symlinks bin/<applet> -> busybox
# are enough because BusyBox dispatches on argv[0]'s basename.
mapfile -t APPLETS < <(
	WASM_LINUX_HOST_QUIET=1 "$NODE_BIN" "$REPO/tools/wasm-linux/linux-host.mjs" \
		--root "$IMAGE" "$IMAGE/bin/busybox" --list
)
[ "${#APPLETS[@]}" -ge 23 ] || die "busybox --list returned ${#APPLETS[@]} applets (expected at least 23)"
for applet in "${APPLETS[@]}"; do
	[ "$applet" = busybox ] && continue
	ln -sf busybox "$IMAGE/bin/$applet"
done

# ---- local wasm package repository --------------------------------------

# mkrepo writes /repo/wasm/wasm32/{APKINDEX.tar.gz,hello-1.0-r0.apk}.  The
# package payload is a wasm module compiled from tools/wasm-apk/hello.c, so
# there is no ELF anywhere in this repository.  When hello.wasm is missing,
# generate it with the same sysroot/compiler used by check-apk.mjs instead of
# asking the caller to copy a build/ artifact by hand.
if [ ! -f "$HELLO_WASM" ]; then
	mkdir -p "$(dirname "$HELLO_WASM")"
	printf 'wasm-alpine-image: building %s from tools/wasm-apk/hello.c\n' \
		"$(rel_to_repo "$HELLO_WASM")" >&2
	REPO_ROOT=$REPO HELLO_OUT=$HELLO_WASM MREPO_URL=$MREPO "$NODE_BIN" \
		--input-type=module -e '
const { buildHelloWasm } = await import(process.env.MREPO_URL);
buildHelloWasm(process.env.REPO_ROOT, process.env.HELLO_OUT);
'
fi
[ -s "$HELLO_WASM" ] || die "empty hello payload: $HELLO_WASM"
"$NODE_BIN" "$MREPO" --root "$IMAGE" --hello "$HELLO_WASM" >/dev/null

# apk-tools needs /etc/apk/arch, a world file and a writable database.  The
# browser VFS is memfs (writable); the host image tree is a normal directory,
# so check-image can run a real add/del cycle on a copy.
printf 'wasm32\n' > "$IMAGE/etc/apk/arch"
: > "$IMAGE/etc/apk/world"
printf '/repo/wasm\n' > "$IMAGE/etc/apk/repositories"
: > "$IMAGE/lib/apk/db/installed"
: > "$IMAGE/lib/apk/db/triggers"
: > "$IMAGE/lib/apk/db/lock"
# One 1 KiB all-zero block is a valid empty ustar archive, matching what
# `apk --initdb` writes for scripts.tar.
dd if=/dev/zero of="$IMAGE/lib/apk/db/scripts.tar" bs=1024 count=1 status=none
chmod 600 "$IMAGE/lib/apk/db/lock"
chmod 644 "$IMAGE/lib/apk/db/installed" "$IMAGE/lib/apk/db/triggers" \
	"$IMAGE/lib/apk/db/scripts.tar" "$IMAGE/etc/apk/arch" \
	"$IMAGE/etc/apk/world" "$IMAGE/etc/apk/repositories"

# ---- configuration files ------------------------------------------------

cat > "$IMAGE/etc/profile" <<'PROFILE'
PATH=/bin:/usr/bin
export PATH
PS1='\w \$ '
export PS1
PROFILE

cat > "$IMAGE/etc/passwd" <<'PASSWD'
root:x:0:0:root:/root:/bin/sh
user:x:1000:1000:user:/home/user:/bin/sh
PASSWD

printf 'c6os-wasm\n' > "$IMAGE/etc/hostname"

# Local names stay local: no guest binary here reaches the network except
# through the host bridge, and `localhost` must never trigger a DNS lookup.
cat > "$IMAGE/etc/hosts" <<'HOSTS'
127.0.0.1	localhost
::1		localhost
HOSTS

cat > "$IMAGE/etc/resolv.conf" <<'RESOLV'
# The host answers UDP:53 for 127.0.0.1 itself: in the browser the nested
# net Worker turns these queries into DNS-over-HTTPS requests.  The Node host
# has no built-in resolver of its own -- it answers UDP:53 only when the caller
# injects `options.net` (tools/wasm-linux/linux-host.mjs is the injection
# point) -- so a bare Node run gets a clean name-resolution failure instead of
# a fake answer.  No guest binary ever dials the network directly.
nameserver 127.0.0.1
options timeout:5 attempts:2
RESOLV

# Device nodes.  These files are EMPTY REGULAR PLACEHOLDERS, not character
# devices: the host exports a plain directory and mknod needs privileges.  The
# VFS in tools/wasm-linux/vfs.mjs special-cases these exact guest paths
# (DEVICE_NODES) and gives them real character-device behaviour:
#   /dev/urandom, /dev/random  read() -> fresh host randomness (crypto.randomBytes)
#   /dev/null                  read() -> EOF, write() -> discarded
# The placeholders exist only so readdir/stat can list the paths.
: > "$IMAGE/dev/null"
: > "$IMAGE/dev/urandom"
: > "$IMAGE/dev/random"
chmod 666 "$IMAGE/dev/null" "$IMAGE/dev/urandom" "$IMAGE/dev/random"

# ---- image.json ---------------------------------------------------------

manifest_tmp=$BUILD_DIR/image.json.tmp
{
	printf '{\n'
	printf '  "version": 1,\n'
	printf '  "builtFrom": ['
	sep=''
	for src in "$SH_WASM" "$MAKE_WASM" "$APK_WASM" "$HELLO_WASM"; do
		[ -f "$src" ] || continue
		printf '%s"%s"' "$sep" "$(json_escape "$(rel_to_repo "$src")")"
		sep=', '
	done
	printf '],\n'
	printf '  "files": ['
	sep=''
	while IFS= read -r path; do
		rel=${path#"$IMAGE"/}
		mode=$(stat -c '%a' "$path")
		size=$(stat -c '%s' "$path")
		sha=$(sha256sum "$path" | awk '{print $1}')
		printf '%s\n    {"path": "%s", "mode": "%s", "size": %s, "sha256": "%s"}' \
			"$sep" "$(json_escape "$rel")" "$mode" "$size" "$sha"
		sep=','
	done < <(find "$IMAGE" -type f | LC_ALL=C sort)
	printf '\n  ],\n'
	printf '  "symlinks": ['
	sep=''
	while IFS= read -r path; do
		rel=${path#"$IMAGE"/}
		target=$(readlink "$path")
		printf '%s\n    {"path": "%s", "target": "%s"}' \
			"$sep" "$(json_escape "$rel")" "$(json_escape "$target")"
		sep=','
	done < <(find "$IMAGE" -type l | LC_ALL=C sort)
	printf '\n  ]\n'
	printf '}\n'
} > "$manifest_tmp"

mv "$manifest_tmp" "$IMAGE/image.json"
chmod 644 "$IMAGE/image.json"

# ---- summary ------------------------------------------------------------

file_count=$(find "$IMAGE" -type f | wc -l)
link_count=$(find "$IMAGE" -type l | wc -l)
apk_bytes=$(stat -c '%s' "$IMAGE/usr/bin/apk")
hello_apk=$(stat -c '%s' "$IMAGE/repo/wasm/wasm32/hello-1.0-r0.apk")
printf 'wasm-alpine-image: %s bytes busybox, %s applets, apk %s bytes, hello.apk %s bytes\n' \
	"$(stat -c '%s' "$IMAGE/bin/busybox")" "${#APPLETS[@]}" "$apk_bytes" "$hello_apk"
printf 'wasm-alpine-image: %s files, %s symlinks, make=%s\n' \
	"$file_count" "$link_count" \
	"$([ -f "$IMAGE/bin/make" ] && echo yes || echo no)"
printf 'wasm-alpine-image: %s\n' "$(rel_to_repo "$IMAGE")"
echo 'wasm-alpine-image-built'
