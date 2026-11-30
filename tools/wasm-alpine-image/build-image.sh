#!/usr/bin/env bash
#
# Build the wasm-linux "Alpine" base image from artifacts that are already
# in build/.  Nothing is downloaded and no wasm is rebuilt: this script only
# lays out a guest filesystem tree, copies the pinned modules into it, creates
# the BusyBox applet symlinks, and writes image.json.
#
# Inputs (override with the env vars below):
#   build/wasm-linux/sh-async.wasm           BusyBox ash, Asyncify
#   build/wasm-linux/make-recipe-async.wasm  GNU make, Asyncify (optional)
#
# Output:
#   build/wasm-alpine-image/image/           guest "/" exported by linux-host
#   build/wasm-alpine-image/image/image.json manifest (paths sorted)
#
# The script is deterministic: same inputs => same file content (timestamps
# are not recorded).  Last line on success is exactly:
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

# Applets are enumerated from the copied BusyBox module itself (below), so
# this list can never drift from what was actually compiled and linked.
APPLETS=()

die() {
	printf 'FAIL: wasm-alpine-image: %s\n' "$*" >&2
	exit 1
}
trap 'printf "FAIL: wasm-alpine-image: command failed at line %s (status %s)\n" "$LINENO" "$?" >&2' ERR

command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
[ -f "$SH_WASM" ] || die "missing BusyBox module: $SH_WASM"
[ -s "$SH_WASM" ] || die "empty BusyBox module: $SH_WASM"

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
mkdir -p "$IMAGE/bin" "$IMAGE/etc" "$IMAGE/dev" "$IMAGE/home/user" \
	"$IMAGE/root" "$IMAGE/tmp" "$IMAGE/var/tmp" "$IMAGE/usr/bin" "$IMAGE/proc"

# ---- binaries -----------------------------------------------------------

cp "$SH_WASM" "$IMAGE/bin/busybox"
chmod 755 "$IMAGE/bin/busybox"

if [ -f "$MAKE_WASM" ]; then
	cp "$MAKE_WASM" "$IMAGE/bin/make"
	chmod 755 "$IMAGE/bin/make"
fi

# Enumerate the real applet table of the module just copied, through the same
# wasm-linux host the guest runs on.  Relative symlinks bin/<applet> -> busybox
# are enough because BusyBox dispatches on argv[0]'s basename.
NODE_BIN=${NODE:-node}
command -v "$NODE_BIN" >/dev/null 2>&1 || die "node is required to enumerate BusyBox applets"
mapfile -t APPLETS < <(
	WASM_LINUX_HOST_QUIET=1 "$NODE_BIN" "$REPO/tools/wasm-linux/linux-host.mjs" \
		--root "$IMAGE" "$IMAGE/bin/busybox" --list
)
[ "${#APPLETS[@]}" -ge 23 ] || die "busybox --list returned ${#APPLETS[@]} applets (expected at least 23)"
for applet in "${APPLETS[@]}"; do
	[ "$applet" = busybox ] && continue
	ln -sf busybox "$IMAGE/bin/$applet"
done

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

cat > "$IMAGE/etc/resolv.conf" <<'RESOLV'
# No DNS resolver is wired into the wasm-linux host yet.
nameserver 127.0.0.1
RESOLV

# Regular empty file, not a host character device (mknod needs privileges and
# the VFS is a plain directory).  Reads return EOF; writes are not discarded.
: > "$IMAGE/dev/null"
chmod 666 "$IMAGE/dev/null"

# ---- image.json ---------------------------------------------------------

manifest_tmp=$BUILD_DIR/image.json.tmp
{
	printf '{\n'
	printf '  "version": 1,\n'
	printf '  "builtFrom": ['
	sep=''
	for src in "$SH_WASM" "$MAKE_WASM"; do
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
printf 'wasm-alpine-image: %s bytes busybox, %s files, %s symlinks, make=%s\n' \
	"$(stat -c '%s' "$IMAGE/bin/busybox")" "$file_count" "$link_count" \
	"$([ -f "$IMAGE/bin/make" ] && echo yes || echo no)"
printf 'wasm-alpine-image: %s\n' "$(rel_to_repo "$IMAGE")"
echo 'wasm-alpine-image-built'
