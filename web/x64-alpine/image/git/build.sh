#!/bin/sh
# build.sh — how the firmware's /usr/bin/git ELF was produced.
#
# This is the SOURCE RECIPE, not a build step `make git` runs: building git
# needs docker and network (apk + the kernel.org tarball), which the repo's
# other lift targets (make wl-demo, make wl-input-demo) deliberately avoid —
# those compile 118 lines of our own C with the host gcc.  `make git` therefore
# lifts this ELF when it is present at build/git.elf, and otherwise asserts the
# row out of the published container; see web/x64-alpine/image/build-git.mjs.
#
# Run inside the alpine the container is built from (proxy via the environment):
#
#   docker run --rm -v "$PWD:/w" -w /w \
#     -e http_proxy=http://127.0.0.1:2334 -e https_proxy=http://127.0.0.1:2334 \
#     alpine:3.22-uya sh web/x64-alpine/image/git/build.sh /w/build/git.elf
#
# Result expected (docs/PROVENANCE.md, §image-uya.c6img.gz):
#   4,097,368 B, sha256 55b83504…e12b, `git version 2.49.1`
# A different sha means a different toolchain or a different git release; the
# lift pin in build-git.mjs will then refuse the module, so re-measure both pins.
set -eu

OUT=${1:-build/git.elf}
GIT_VERSION=2.49.1
DEST=/tmp/gitsrc-install

apk add --no-cache build-base linux-headers zlib-dev perl
cd /tmp
wget -q -O git.tar.xz \
  "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz"
tar xf git.tar.xz
cd "git-${GIT_VERSION}"

# NO_CURL / NO_OPENSSL: the guest gets NO HTTPS.  `git clone https://…`,
# `fetch`, `push` over http(s) cannot work — that is the accepted boundary of
# this row (docs/PROVENANCE.md).  Without them git drags libcurl + libcrypto +
# libz + libzstd + libidn2 into the closure and the lift grows again.
# NO_REGEX: build git's own compat regex instead of the system one — with the
# system regex the build drags an extra DSO into the closure and the lift pin
# moves; measured this way the closure is exactly musl + libz.  NO_GETTEXT: no
# locale catalogs.  NO_PERL/NO_PYTHON/NO_TCLTK: the scripted porcelain stays
# out of the binary (its helpers that matter, git-request-pull etc., are sh).
# NO_INSTALL_HARDLINKS: git's install then makes the /usr/libexec/git-core
# plumbing SYMLINKS to the git binary instead of hardlinks to one inode —
# symlinks survive the tar -> rootfs -> container trip as one 0-byte row each,
# while hardlinks would become a full copy of the 4 MB binary per builtin.
NO_NATIVE="\
  NO_CURL=1 NO_OPENSSL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 \
  NO_PYTHON=1 NO_INSTALL_HARDLINKS=1 NO_REGEX=1"

make -j"$(nproc)" $NO_NATIVE CFLAGS="-Os -fno-strict-aliasing" prefix=/usr
make $NO_NATIVE prefix=/usr install "DESTDIR=$DEST"

# strip --strip-all is REQUIRED, and it is the opposite of the wl-demo rule
# (there the ELF must stay unstripped so the lifter can find function
# boundaries).  Here the direct backend refuses the unstripped binary: its
# `_start` symbol is NOTYPE with size 0, so the lifter cannot prove the entry
# point is a sized function and stops with "entry point is not the start of a
# sized function".  Stripping 19,301,936 B down to 4,097,368 B removes the
# problem and most of the module's size.
strip --strip-all "$DEST/usr/bin/git"
cp "$DEST/usr/bin/git" "$OUT"

"$OUT" --version
sha256sum "$OUT"
