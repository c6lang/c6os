# NOTICE — wasm Alpine BusyBox + apk TTY

This site publishes a wasm32 build of a small, Alpine-like userland: BusyBox
1.38.0 (ash and 41 applets), apk-tools 2.14.13 (wasm32), musl (wasm32 port),
zlib 1.3.2, and a local wasm-only `hello` package. It runs in the browser under
`tools/wasm-linux/linux-host.mjs`; there is no emulator and no remote TTY.

**Compiling or translating a program does not change its copyright.** The
wasm binaries are compiled/translated output and derivative works of the
upstream programs; they remain under the upstream licenses. Recipients get
only the right to use the binary under those licenses, not copyright
ownership or a right to relicense the upstream code. The copyright notices of
the upstream authors are retained in the pinned sources and in the license
texts below.

**本镜像不是官方 Alpine。This is not official Alpine software and is not an
official Alpine Linux release; it is not endorsed by the Alpine Linux
project.** It is a small wasm-only subset with
no network, TLS, package-signature chain, or official x86_64 package set.
"Alpine" is used descriptively only.

**本 NOTICE 不是法律意见。This NOTICE is not legal advice.** Obtain
independent legal review before commercial redistribution.

---

## Components, pins, and copyright

| Component | Pin / version | License | Copyright / upstream |
| --- | --- | --- | --- |
| BusyBox | 1.38.0 | GPL-2.0-only | BusyBox contributors; the upstream `LICENSE` states that version 2 is the only version under which this BusyBox may be distributed. <https://busybox.net/downloads/busybox-1.38.0.tar.bz2> (sha256 `34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2`) |
| apk-tools | 2.14.13-r0 | GPL-2.0-only | Natanael Copa, Timo Teräs and other apk-tools/Alpine contributors; the pinned APKBUILD says `license="GPL-2.0-only"` and the sources carry SPDX `GPL-2.0-only`. <https://gitlab.alpinelinux.org/alpine/apk-tools/-/archive/v2.14.13/apk-tools-v2.14.13.tar.gz> (sha512 `8156f4e726625703a2b12a6bfd71af01423fdc07cbfd12aaffda8c6f256da3434480301c78357967d9c2ae4fc7ab2d6178379a77a18334f10a06eccb27a4134e`) |
| libfetch (inside apk-tools) | apk-tools 2.14.13 | BSD-3-Clause | Dag-Erling Smørgrav, Joerg Sonnenberger, Thomas Klausner, Noel Kuntze; notice text below. |
| musl wasm32 port | commit `637b0d25dafa7e4740357f25fb0b5e3949f1ed1f` | MIT | Copyright © 2005-2020 Rich Felker, et al.; upstream <https://musl.libc.org/>, wasm32 port <https://github.com/tombl/musl.git>. |
| zlib | 1.3.2 | Zlib | Copyright (C) 1995-2026 Jean-loup Gailly and Mark Adler; <https://zlib.net/fossils/zlib-1.3.2.tar.gz> (sha512 `70963771ea5d763614278a69b474f09b7d237ef8f53b675a10fe31d9923aeef601504b35d7ebd1b1e7f347e9ebb048e6b3b47fffdf137e7bdc7e8d5eb4ec4692`). |
| hello | 1.0-r0 | MIT | Project code (`tools/wasm-apk/hello.c`); the generated package metadata declares `L:MIT`. |
| c6 toolchain | build-time only | as declared by its upstream project (recorded as MIT) | The compiler is not embedded in the wasm image or served by this site; this repository does not redistribute it. |
| c6os page/worker code, `wasm/c6os.wasm` | this repository | Apache-2.0 | Copyright the c6os project contributors; see repository `LICENSE`. |
| xterm.js (legacy TUI page) | 6.0.0 | MIT | The xterm.js authors, SourceLair, Christopher Jeffrey; vendored license at site root `vendor/xterm/LICENSE`. |

`uya-agent.wasm` is published for the legacy `agent.html` TUI. It is not part
of the Alpine image and is covered by its own upstream project, not by this
Alpine NOTICE.

## License texts in this directory

| File | Covers |
| --- | --- |
| `BusyBox-GPL-2.0.txt` | BusyBox 1.38.0 (verbatim upstream `LICENSE`) |
| `apk-tools-GPL-2.0.txt` | apk-tools 2.14.13 (verbatim upstream `LICENSE`) |
| `apk-tools-libfetch-BSD.txt` | libfetch files linked into `apk.wasm` |
| `musl-MIT.txt` | musl wasm32 port (verbatim `LICENSE.musl`) |
| `zlib.txt` | zlib 1.3.2 (verbatim upstream `LICENSE`) |
| `hello-MIT.txt` | the local `hello` package |
| `c6os-Apache-2.0.txt` | this repository's page/worker code and `wasm/c6os.wasm` |

The GPL-2.0 texts are reproduced in full. The BSD, MIT, Zlib, and Apache-2.0
texts are reproduced with their copyright notices; no upstream notice has been
removed.

## GPL-2.0 corresponding source and written source offer

The GPL-2.0-only components distributed here are **BusyBox 1.38.0** and
**apk-tools 2.14.13** (including libfetch). Their complete corresponding
source is available from the exact upstream tarballs pinned above, together
with the build recipes, patches, and compatibility shims in this repository:

- `tools/wasm-linux/build-busybox.sh` — BusyBox wasm32 build (upstream URL and
  sha256 are compiled into the script);
- `tools/wasm-linux/build-musl.sh` and `tools/wasm-linux/LICENSE.musl` — the
  musl wasm32 sysroot;
- `tools/wasm-linux/busybox-compat/` and `tools/wasm-linux/forkshim.c` —
  BusyBox wasm/fork compatibility shims;
- `tools/wasm-apk/pins.env`, `tools/wasm-apk/build-apk.sh` — apk-tools, zlib,
  and aports pins with sha512 verification;
- `tools/wasm-alpine-v4/pins.env` — cross-checked BusyBox 1.38.0, musl, and
  WASI SDK pins;
- `tools/wasm-apk/patches/`, `tools/wasm-apk/compat/`,
  `tools/wasm-apk/evp-shim/` — apk-tools wasm32 patch, compatibility layer,
  and the independent EVP digest shim (MD5/SHA1/SHA256/SHA512; no OpenSSL);
- `tools/wasm-alpine-image/build-image.sh`,
  `tools/wasm-alpine-pages/browser/build.mjs`, and
  `tools/wasm-browser/build-pages.mjs` — image and Pages assembly.

**Written offer (GPL-2.0 section 3(b)):** the c6os project will provide, to
any third party, a complete machine-readable copy of the corresponding source
for the GPL-2.0-only components distributed in this image. Request it by
opening an issue at <https://github.com/c6lang/c6os/issues> and naming the
component and version. This offer is valid for at least three years from the
date of distribution, at no charge beyond the cost of physically performing
the source distribution (media/transmission).

Where the repository does not vendor an upstream source tree, the build
scripts download the exact pinned tarball and verify its published digest;
the upstream URL and digest are the authoritative pin.

## Scope / excluded code

The Alpine image contains only the components listed above plus the files
enumerated in `image.json`. It does **not** contain AGPL code, McSema, RetDec,
rev.ng, or any other decompiler framework. Official Alpine x86_64 packages
are not included; the local `/repo/wasm` repository contains only the wasm
`hello` package.

## Legal review

This NOTICE records provenance and pin data; it does not decide legal
questions. In particular, the interaction between this repository's
Apache-2.0 project code (including the compat/evp shims linked into
`apk.wasm`) and the GPL-2.0-only upstream components, the written-offer
mechanics, trademark use, and the exact scope of "corresponding source" must
be reviewed by counsel before commercial distribution.

Last updated: 2026-11-30.
