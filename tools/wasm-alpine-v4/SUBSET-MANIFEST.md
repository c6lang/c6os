# wasm32-linux Alpine subset manifest (coreutils echo / cat / ls)

This manifest records a **bounded, reproducible** Alpine-subset cross-build:
three unmodified upstream coreutils 9.5 applets (`echo`, `cat`, `ls`) compiled
from the exact source pinned by `tools/wasm-alpine-v4/pins.env` and run under
`tools/wasm-linux/linux-host.mjs`.  It does **not** claim that a full Alpine
package, apk/abuild, `apk add`, fork/exec or signal delivery works in the guest.

## Package choice and justification

`coreutils` was chosen over adding a new aports pin because `pins.env` already
records its 3.20-stable APKBUILD source URL and sha512, and because these three
applets are useful with the existing BusyBox ash shell (`echo` for output,
`cat` for reading files, `ls` for listing) without needing subprocesses.

The pinned APKBUILD's `build()` calls `abuild`-provided variables and needs
host `-dev` packages (`acl-dev`, `attr-dev`, `utmps-dev`, `openssl-dev`) plus
`perl`; none are available for a wasm32 cross build.  Therefore the script
**reuses the APKBUILD pin** (fetched from the exact aports commit, checked
field-by-field against `pins.env`, including the unused renameat2 patch
digest) and cross-builds the three applets directly from the pinned upstream
tarball.  No host package tooling is faked.

## Provenance / pins (all from `pins.env`, unchanged)

- aports branch: `3.20-stable`, commit
  `9d9c124fde0435b175731dd3170ee4899f810718`.
- APKBUILD: `main/coreutils/APKBUILD` at that commit; `pkgver=9.5`,
  `pkgrel=2`, source `https://ftp.gnu.org/gnu/coreutils/coreutils-9.5.tar.xz`.
- Tarball sha512 (APKBUILD):
  `2ca0deac4dc10a80fd0c6fd131252e99d457fd03b7bd626a6bc74fe5a0529c0a3d48ce1f5da1d3b3a7a150a1ce44f0fbb6b68a6ac543dfd5baa3e71f5d65401c`.
- Unused local patch `renameat2-fakeroot.patch` sha512:
  `a0317f6f42a0f821c6ec6745ff0f6be4ed9d2330ef1f886947a80a0f24dcddc6a28660c1d661da996577cc26b02c095a8aa058e553050acf90bce445ab07136a`
  (verified on every run; it only affects the `cp` reflink path).
- Sysroot: existing `build/wasm-linux/sysroot` (tombl/musl wasm32 pin from
  `pins.env`); compiler-rt: wasi-sdk 2x `wasm32` builtins archive; never
  rebuilt here.

## Exact build flags

Configure (from `${SRC}`, with `CC=<generated wasm-coreutils-cc>` and
`CFLAGS="-O2 -fno-strict-aliasing"`):

```
./configure --host=wasm32-unknown-linux-musl --prefix=/usr --disable-nls \
  --enable-no-install-program=hostname,su,kill,uptime
```

Every compile invocation goes through the generated `wasm-coreutils-cc`:

```
clang --target=wasm32 -matomics -mbulk-memory --sysroot=<sysroot> \
  -include <generated compat header> <automake compile flags>
```

Every link (configure probes and final applets) uses:

```
clang --target=wasm32 -matomics -mbulk-memory --sysroot=<sysroot> \
  -fuse-ld=wasm-ld -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  <sysroot>/lib/crt1.o <generated compat object> <objects> \
  <wasm32 compiler-rt archive> -lc
```

Generated-source fixes, all confined to the pristine scratch tree:

1. `build-aux/config.sub` is checked (the bundled copy accepts the target; a
   system copy is used only if it does not).
2. `lib/config.h`: all `HAVE_DECL_*_UNLOCKED` / `HAVE_DECL_FLOCKFILE` values
   are forced to `0`, because the musl-wasm sysroot has no unlocked stdio
   symbols and configure's compile-only probes misdetect them.  Gnulib then
   aliases `fputs_unlocked` etc. to plain stdio.
3. A generated compat header (force-included in every compile) declares
   `fork()` as returning `-1/ENOSYS`, defines `unreachable()`, `O_BINARY`,
   `O_TEXT`, `ULLONG_WIDTH` and the non-POSIX `S_IS*` macros that gnulib expects
   from glibc.  It includes `<config.h>` when it exists (via `__has_include`,
   so configure's own early probes still compile) to keep gnulib replacement
   headers happy.
4. A generated compat object defines `__clone()` to return `-1/ENOSYS` (stops
   musl `faccessat` from pulling `clone.o`, whose `clone_entry` writes the
   immutable `__tls_base` global and fails wasm validation), plus `signal()`
   and `sigaction()` stubs (stops musl's signal restorer from introducing the
   unsupported `linux.copy_siginfo` host import).  The host does not deliver
   signals into the guest, so no observable applet behaviour is lost.
5. All 72 `BUILT_SOURCES` are generated before linking; otherwise headers such
   as `lib/uchar.h`, `lib/unictype.h` and `src/version.h` are missing.

## Artifacts and verification

- `build/wasm-alpine-v4/subset/{echo,cat,ls}.wasm`
- `build/wasm-alpine-v4/coreutils-subset.log`,
  `build/wasm-alpine-v4/subset/subset.stamp`
- Import surface for all three: exactly `linux.syscall` and
  `linux.get_thread_area`; exports include `_start` and memory.
- Smoke tests (`WASM_LINUX_CWD=/`, fresh `--root` with `hello.txt` and `sub/`):

| command | rc | stdout |
| --- | --- | --- |
| `echo hello from echo` | 0 | `hello from echo` |
| `cat /hello.txt` | 0 | `COREUTILS_OK` |
| `ls -1 /` | 0 | `hello.txt` newline `sub` |

The script checks these outputs byte-for-byte (ignoring the trailing newline
when comparing via command substitution) and fails if any import or rc differs.
It is idempotent/cached: the stamp covers pins, script, sysroot, builtins and
toolchain versions; `WASM_ALPINE_SUBSET_FORCE=1` rebuilds from a pristine tree.

## Reproduce

```
tools/wasm-alpine-v4/build-subset.sh
```

No `git` commands, no repository edits outside `tools/wasm-alpine-v4/`, and no
host package manager are used.
