# tools/wasm-apk — static apk-tools for wasm32-linux

This directory builds the **real apk-tools 2.14.13** (the version in Alpine
3.20 main) as a static wasm32-linux module, creates a **wasm-only local apk
repository**, and proves that `apk add` / `apk info` / `apk del` really unpack
and remove files in the wasm guest.

It does **not** download or install any official x86_64 Alpine package.  The
only `.apk` files used are generated here, and their payload is a wasm module
built by `mkrepo.mjs`.  There is no WASI, no emscripten, and no JavaScript
glue inside `apk.wasm`; the module imports exactly:

```
linux.syscall
linux.get_thread_area
```

`linux.get_thread_area` is musl's `__get_tp()` (the wasm32-linux thread
pointer).  There is no `linux.copy_siginfo` import: musl's signal-restorer
references are satisfied by two never-called stubs in `compat/` because the
host delivers signals by calling the guest handler directly.

## Acceptance

```sh
bash tools/wasm-apk/build-apk.sh
node tools/wasm-apk/check-apk.mjs
```

Real output of the second command (paths shortened):

```
== compile wasm payload ==
hello.wasm: 6328 bytes sha256=b1ec6deb...
...
== apk --version ==
apk-tools 2.14.13-r0, compiled for wasm32.

== apk add hello ==
(1/1) Installing hello (1.0-r0)
OK: 0 MiB in 1 packages
installed /usr/bin/hello: 6328 bytes sha256=b1ec6deb... (matches hello.wasm)
installed /usr/share/hello/README:
Installed by the wasm32-linux apk-tools demo.
This payload is a wasm module; no ELF files are present.
/usr/bin/hello mode=755 size=6328

== apk info ==
$ apk info
hello
$ apk info -L hello
hello-1.0-r0 contains:
usr/bin/hello
usr/share/hello/README

== apk del hello ==
(1/1) Purging hello (1.0-r0)
OK: 0 MiB in 0 packages
/usr/bin/hello and /usr/share/hello/README are gone; apk info no longer lists hello

PASS: wasm apk-tools add/del
```

The host-side test root is `build/wasm-apk/test-root`; the repository is
`<root>/repo/wasm/wasm32/`, and the package is installed into that root by
`tools/wasm-linux/linux-host.mjs` (a real guest process, not a JS mock).

## Files

| path | purpose |
| --- | --- |
| `pins.env` | aports commit, apk-tools/zlib pkgver+sha512, APKBUILD sha256 |
| `build-apk.sh` | fetch+verify, shim self-test, zlib, apk-tools, link, import/version checks |
| `evp-shim/` | OpenSSL-compatible EVP layer: real MD5/SHA1/SHA256/SHA512, no RSA/TLS/X509 |
| `evp-shim/evp-selftest.c` | published-vector tests, run on the host before the wasm build |
| `patches/0001-apk-defines-wasm32-arch.patch` | adds `APK_DEFAULT_ARCH "wasm32"` |
| `compat/` | `linux/magic.h`, fork/mmap/faccessat/restorer compatibility for the wasm link |
| `hello.c` | payload source; `mkrepo.mjs` compiles it to wasm |
| `mkrepo.mjs` | real apk v2 `.apk` + `APKINDEX.tar.gz` writer |
| `check-apk.mjs` | end-to-end add/info/del acceptance |

Build artifacts, sources, logs and the test root live under `build/wasm-apk/`
(gitignored): `apk.wasm`, `hello.wasm`, `logs/`, `downloads/`, `src/`.

## Build recipe (what is actually compiled)

Sources are pinned in `pins.env` and verified on every run:

* apk-tools `v2.14.13` tarball, SHA512 `8156f4e7…a4134e`, 200996 bytes;
* zlib `1.3.2` tarball, SHA512 `70963771…ec4692`, 1502830 bytes;
* `aports@9d9c124fde0435b175731dd3170ee4899f810718`
  `main/apk-tools/APKBUILD` and `main/zlib/APKBUILD`, SHA256 verified, with
  `pkgver`, `pkgrel` and the pinned tarball SHA512 re-checked against the
  fetched APKBUILD before compilation.

The compiler is `clang --target=wasm32 -matomics -mbulk-memory --sysroot=build/wasm-linux/sysroot`,
linked with `wasm-ld`, `-nostdlib -static`, `crt1.o`, `-lc`, and wasm32
compiler-rt builtins from the wasi-sdk resource dir already present in this
tree. No `make` is required; the script passes the same flags the
kbuild-based APKBUILD would use and records them in the script itself.

Dependency decisions:

* **zlib 1.3.2** — built static from the pinned source (`libz.a`, 15 objects).
  It is apk's only enabled third-party library.
* **OpenSSL** — not cross-compiled and not linked.  `pins.env` names the
  replacement explicitly: `evp-shim (real MD5/SHA1/SHA256/SHA512; no
  RSA/PEM/TLS/X509)`.  apk-tools 2.14 has no configure switch to remove
  OpenSSL: package identity, `datahash` and installed-file hashes all use
  `<openssl/evp.h>`.  The shim rather than stubbing apk's logic keeps every
  checksum real.  `--allow-untrusted` is required because RSA signature
  verification is absent (and `PEM_read_bio_PUBKEY` always returns NULL).
* **Lua** — disabled (`LUA=no` equivalent): `src/help.h` is generated as
  `#define NO_HELP` instead of running `genhelp.lua`.
* **Shared libraries** — none.  `apk.static`'s object set is linked into one
  static wasm module.  `-ldl` is not needed for the wasm link.
* **libfetch TLS** — the HTTP/FTP code is compiled, but `SSL_library_init()`
  returns 0, so an `https://` repository fails cleanly with "network
  connection aborted"/unsupported TLS rather than sending plaintext.  The
  local repository is a directory path, so libfetch is not used for this
  demo.
* **WASI / emscripten** — not used.

## Package repository format

`mkrepo.mjs` writes the apk 2.x format as consumed by apk-tools 2.14:

* `.apk` = two concatenated gzip members: control tar (`.PKGINFO`, one
  trailing zero block) then data tar (files, two zero blocks);
* `C:` in `APKINDEX` = SHA1 over the **stored (compressed) control gzip
  member**, base64 (`Q1…`) — this is the package identity apk verifies;
* `.PKGINFO datahash` = SHA256 over the **stored (compressed) data gzip
  member**;
* every regular file has a PAX extended header
  `APK-TOOLS.checksum.SHA1=<hex>`; without it apk 2.14 warns "packages
  without embedded checksums" and marks the package's files broken;
* `APKINDEX.tar.gz` = gzip tar containing `DESCRIPTION` and `APKINDEX`.

The payload is `usr/bin/hello` (wasm, mode 0755) plus
`usr/share/hello/README`; there is no ELF file anywhere in the repository.
`check-apk.mjs` asserts the installed bytes equal the compiled `hello.wasm`
byte-for-byte, checks `/lib/apk/db/installed`, and confirms removal.

An empty guest root needs `--initdb` once:

```
apk --root / --initdb --allow-untrusted --repository /repo/wasm add hello
```

## Known limits / not done

* **No network repositories.**  The wasm host has no TCP stack and libfetch's
  TLS engine is intentionally absent, so `http://`/`https://` and CDN repos
  are unsupported.  Only a local directory repository works (this demo).
* **No signature verification.**  Use `--allow-untrusted`; RSA/PEM/X509 are
  absent and every such entry point fails.  There is no key store.
* **No official Alpine x86_64 packages.**  They cannot be instantiated by the
  wasm guest; this repository contains wasm payloads only.
* **Package scripts and triggers are not supported.**  `fork()` exists in the
  link only to satisfy apk's script runner and returns `-ENOSYS`; the demo
  package has no scripts/triggers.  `mknodat` is also absent, so `/dev` nodes
  are not created by `--initdb` (apk ignores those failures).
* **No xattrs / file capabilities.**  The host returns `ENOTSUP`/`ENODATA`
  for the xattr syscalls; apk tolerates this but packages relying on xattrs
  will not preserve them.
* **No file-backed mmap and no multiple data parts.**  apk's mmap istream is
  behind `if (0)` and uses normal fd reads; packages with multiple data
  sections are outside this demo.
* **Host changes required for this guest.**  `tools/wasm-linux/linux-host.mjs`
  gained `flock`, `fchmodat`, `fchownat` and xattr handling (previously
  `-ENOSYS`), and its CLI now stops parsing host `--root` after the module
  path so a guest `apk --root / …` cannot change the sandbox root.
  `tools/wasm-linux/vfs.mjs` gained `chmodat`/`chownat`.

## Rebuilding after the first run

Downloads and sources are cached under `build/wasm-apk/`; every cached file is
re-verified.  `WASM_APK_PROXY=http://host:port` (or the standard
`HTTPS_PROXY`/`https_proxy`) selects a download proxy; if no proxy is set and
the direct download fails, the script tries `127.0.0.1:2334` once, which is
the local proxy used in this environment.
