# wasm32-linux Alpine subset manifest (coreutils echo / cat / ls / mkdir / rm / cp / mv / printf / test)

This manifest records a **bounded, reproducible** Alpine-subset cross-build:
nine unmodified upstream coreutils 9.5 applets (`echo`, `cat`, `ls`, `mkdir`,
`rm`, `cp`, `mv`, `printf`, `test`) compiled from the exact source pinned by
`tools/wasm-alpine-v4/pins.env` and run under `tools/wasm-linux/linux-host.mjs`.
It does **not** claim that a full Alpine package, apk/abuild, `apk add`,
fork/exec or signal delivery works in the guest.

## Package choice and justification

`coreutils` was chosen over adding a new aports pin because `pins.env` already
records its 3.20-stable APKBUILD source URL and sha512.  The nine applets cover
the read-only core (`echo`, `cat`, `ls`) plus the file-mutating commands real
make recipes need (`mkdir`, `cp`, `mv`, `rm`) and two control-flow primitives
(`printf`, `test`).  All nine run as standalone wasm32-linux images; none needs
a host subprocess, so the recipe shell can `execve()` them from the guest VFS.

The pinned APKBUILD's `build()` calls `abuild`-provided variables and needs
host `-dev` packages (`acl-dev`, `attr-dev`, `utmps-dev`, `openssl-dev`) plus
`perl`; none are available for a wasm32 cross build.  Therefore the script
**reuses the APKBUILD pin** (fetched from the exact aports commit, checked
field-by-field against `pins.env`, including the unused renameat2 patch
digest) and cross-builds the nine applets directly from the pinned upstream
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
  (verified on every run; it only affects the `cp` reflink/fakeroot path and
  is deliberately NOT applied — `cp` uses the ordinary read/write path).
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

- `build/wasm-alpine-v4/subset/{echo,cat,ls,mkdir,rm,cp,mv,printf,test}.wasm`
- `build/wasm-alpine-v4/coreutils-subset.log`,
  `build/wasm-alpine-v4/subset/subset.stamp`
- Import surface checked for **all nine** modules: exactly `linux.syscall` and
  `linux.get_thread_area`; every module exports `_start` and memory.
- Smoke tests run each applet as a separate wasm32-linux process under
  `linux-host.mjs`, with `WASM_LINUX_CWD=/` and a fresh `--root` initially
  containing only `hello.txt` (`COREUTILS_OK\n`) and `sub/`.  Commands are
  issued in the order shown; `\n` and `\t` denote literal bytes.

| guest command | rc | exact stdout bytes |
| --- | --- | --- |
| `echo hello from echo` | 0 | `hello from echo\n` |
| `cat /hello.txt` | 0 | `COREUTILS_OK\n` |
| `ls -1 /` | 0 | `hello.txt\nsub\n` |
| `mkdir /work` | 0 | (empty) |
| `cp /hello.txt /work/copy.txt` | 0 | (empty) |
| `ls -1 /work` | 0 | `copy.txt\n` |
| `cat /work/copy.txt` | 0 | `COREUTILS_OK\n` |
| `mv /work/copy.txt /work/moved.txt` | 0 | (empty) |
| `cat /work/moved.txt` | 0 | `COREUTILS_OK\n` |
| `rm /work/moved.txt` | 0 | (empty) |
| `rm -r /work` | 0 | (empty) |
| `printf '%s\n' PRINTF_OK` | 0 | `PRINTF_OK\n` |
| `printf 'a\tb\n'` | 0 | `a\tb\n` |
| `test -f /hello.txt` | 0 | (empty) |
| `test -f /no-such-file` | 1 | (empty) |
| `test 1 -eq 2` | 1 | (empty) |

Beyond stdout/rc, the script asserts the host-visible VFS effects: `/work`
exists after `mkdir`; `/work/copy.txt` byte-matches `hello.txt` after `cp`;
the source is gone and `/work/moved.txt` still byte-matches after `mv`; the
file is gone after `rm`; the directory is gone after `rm -r`.  Every stdout is
compared with `cmp` against the exact expected bytes (no command-substitution
newline stripping), stderr must be empty, the rc must equal the value in the
table, and stderr containing a wasm trap (`RuntimeError:`,
`null function or function signature mismatch`, `unreachable executed`) is a
hard failure.  The `test` cases prove rc=1 is a real exit status, not a trap.

The build is idempotent/cached: the stamp covers pins, script, sysroot, builtins
and toolchain versions; `WASM_ALPINE_SUBSET_FORCE=1` rebuilds from a pristine
tree.  Each rebuild re-extracts the sha512-verified tarball.

## Honest limitations

- These are standalone statically linked wasm images, not an installed Alpine
  package: no `apk`/`abuild`, no `/usr/bin` layout, no dynamic loader.
- The VFS implements path/stat/read/write/create/unlink/rename, not permissions
  or ownership semantics: no real `chmod`/`chown`/ACL enforcement, no suid,
  no hard-link semantics beyond what the host VFS provides.  `mkdir` mode
  bits are accepted but not enforced beyond the VFS's directory model.
- No process spawn: `fork`/`clone` return `-ENOSYS`; the applets never need
  a subprocess in the tested paths.  `cp` uses the ordinary read/write copy
  path — reflink/`copy_file_range` and the APKBUILD's fakeroot renameat2 patch
  are neither available nor applied.  `mv` uses rename within one VFS; a
  cross-device fallback is not exercised.
- Signal handling is stubbed in the compat object (the host delivers no
  signals into the guest), so `test`/`printf`/file applets have no observable
  signal behaviour.
- `test` is verified only for the `-f` predicate and numeric `-eq`; its full
  POSIX predicate matrix is not claimed here.
- A wasm trap is never reported as success: bash's documented exit-time trap
  (see the section below) is a separate build and is not part of this subset.

## Reproduce

```
tools/wasm-alpine-v4/build-subset.sh
# clean rebuild from the verified tarball:
WASM_ALPINE_SUBSET_FORCE=1 tools/wasm-alpine-v4/build-subset.sh
```

No `git` commands, no repository edits outside `tools/wasm-alpine-v4/`, and no
host package manager are used.

---

# GNU bash 5.2.26 bounded non-interactive build (`build-bash.sh`)

This is a **bounded, honest** cross-build of GNU bash under the same wasm32-linux
guest.  It produces a bash that can evaluate non-interactive `-c` command
strings and print correct stdout, but it is **not** a full/interactive bash:
there is no job control, no PTY, no signal delivery and no subprocess spawn.
Its most important limitation is documented in detail below.

## Provenance / exact pins

- aports: `3.20-stable`, commit
  `9d9c124fde0435b175731dd3170ee4899f810718`; `main/bash/APKBUILD` is fetched
  from that commit and its `pkgver`/`pkgrel`/`_myver`/`_patchlevel`/source URL
  are checked against `pins.env` on every run.
- Upstream tarball: `https://ftp.gnu.org/gnu/bash/bash-5.2.tar.gz`,
  sha512
  `5647636223ba336bf33e0c65e516d8ebcf6932de8b44f37bc468eedb87579c628ad44213f78534beb10f47aebb9c6fa670cb0bed3b4e7717e5faf7e9a1ef81ae`.
  This is bash 5.2 plus the complete upstream patch set `bash52-001..026`
  (giving `5.2.26`), i.e. the exact version the pinned Alpine `main/bash`
  `APKBUILD` describes (`pkgver=5.2.26`, `pkgrel=0`).
- All 26 patch URLs (`https://ftp.gnu.org/gnu/bash/bash-5.2-patches/bash52-%03d`)
  and the three aports local files (`bashrc`, `bash-noinfo.patch`,
  `profile-bashrc.sh`) are downloaded to `.part`, sha512-verified against
  `pins.env` on every run (29 entries total), and only then applied to a
  freshly re-extracted pristine source tree.  No digest is cached as trusted;
  a mismatch aborts the build.
- Sysroot: the existing `build/wasm-linux/sysroot` (tombl/musl wasm32 pin);
  compiler-rt: the pinned wasi-sdk `libclang_rt.builtins.a` for wasm32.  Neither
  is rebuilt or modified here.  Toolchain: host `clang` 19.1.4 and `wasm-ld`
  (LLVM 19), both overridable via `MUSL_CC`/`MUSL_LD`.

## Configure / compile / link flags

Configure (from `${SRC}`, `CC=<generated wasm-bash-cc>`,
`CC_FOR_BUILD=cc`, `CFLAGS="-O2 -fno-strict-aliasing"`):

```
./configure --host=wasm32-unknown-linux-musl --prefix=/usr --bindir=/bin \
  --disable-nls --without-bash-malloc --disable-readline \
  --without-installed-readline --without-curses --disable-job-control \
  --enable-minimal-config \
  --enable-alias --enable-array-variables --enable-brace-expansion \
  --enable-command-timing --enable-cond-command --enable-cond-regexp \
  --enable-directory-stack --enable-dparen-arithmetic --enable-extended-glob \
  --enable-function-import --enable-help-builtin --enable-history \
  --enable-multibyte --enable-progcomp --enable-prompt-string-decoding \
  --enable-select --enable-strict-posix-default
```

This keeps a useful non-interactive command language (variables, conditionals,
loops, brace/parameter expansion, pipelines, builtins) without readline,
curses or job control.

Every compile goes through the generated wrapper:

```
clang --target=wasm32 -matomics -mbulk-memory --sysroot=<sysroot> \
  -mexception-handling -mllvm -wasm-enable-sjlj \
  -O2 -fno-strict-aliasing -include <generated compat header> <compile flags>
```

(The SjLJ flags mirror `tools/wasm-alpine/build.sh` so bash's `longjmp` paths
behave like the other wasm32 Alpine ports in this repository.)

Every link uses the same recipe as `build-subset.sh`:

```
clang --target=wasm32 -matomics -mbulk-memory --sysroot=<sysroot> \
  -fuse-ld=wasm-ld -nostdlib -static \
  -Wl,--no-entry -Wl,--export=_start -Wl,--export=__heap_base \
  -Wl,--stack-first -Wl,-z,stack-size=1048576 \
  <sysroot>/lib/crt1.o <generated compat object> <objects> \
  <wasm32 compiler-rt archive> -lc
```

## Scratch-tree patch list (all confined to `build/wasm-alpine-v4/bash-src`)

1. All 26 vendor patches `bash52-001..026` applied `patch -p0` in order.
   The pinned `bash-noinfo.patch` touches only `doc/Makefile.in`; it is
   verified but irrelevant to the binary.
2. Generated compat header, force-included in every compile:
   - `#define NO_MAIN_ENV_ARG 1` — selects bash's two-argument `main`, matching
     the host crt's `__main_void` path (the three-argument form would need
     `__main_argc_argv_envp`, absent from the pinned sysroot).
   - Declares `fork`/`vfork` (hidden by musl-wasm's `unistd.h` under
     `__wasm__`) and `count_all_jobs` (used by generated `y.tab.c` with job
     control disabled but declared only under `JOB_CONTROL`).
3. Generated compat object (honest no-host-feature shims, no faked output):
   - `__clone`, `fork`, `vfork` return `-1/ENOSYS` — this host has no process
     spawn; this also stops musl `faccessat` from pulling `clone.o`, whose
     `clone_entry` writes immutable `__tls_base` and fails wasm validation.
   - `signal`, `sigaction`, `sigprocmask`, `__libc_sigaction`, `__sigaction`
     return "no handler set"/success: the host never delivers signals into the
     guest.  Defining `__libc_sigaction`/`__sigaction` prevents the linker from
     pulling libc's `sigaction.o`, whose `__restore` restorer would introduce
     the unsupported `linux.copy_siginfo` import.
   - `tcgetpgrp`/`tcsetpgrp` return `-1/ENOTTY`; `getpgrp`/`setpgid` reflect a
     single non-interactive process group.
4. Generated `config.h`: `HAVE_FORK`, `HAVE_VFORK`, `HAVE_WAITPID`,
   `HAVE_WAIT4` forced to `0`, `HAVE_DECL_FLOCKFILE` forced to `0`.
5. Scratch `shell.c`: the `NO_MAIN_ENV_ARG` branch's two-line `env = environ`
   initialization is applied unconditionally (its original `__OPENNT` guard
   requires a platform header absent from this sysroot).
6. Generated `Makefile` and `lib/sh/Makefile`: remove the bundled
   `strtoimax.o` from `LIBOBJS` (bash's configure adds it when
   `HAVE_STRTOIMAX=yes`, duplicating the working musl libc symbol at link
   time).  A harmless "strtoimax still referenced" warning is expected.
7. Build order: `make y.tab.c builtins/libbuiltins.a` before the parallel
   `make`, as the pinned APKBUILD does.

All of these edits are regenerated on a pristine tree for every real build;
none touches the repository sources.

## Import surface and unmet host capabilities

The linked module imports **only** the two allowed host functions:

```
linux.syscall:function, linux.get_thread_area:function
```

Exports include `_start` and memory.  No `linux.copy_siginfo`, no async
`linux.fork`, and no `execve`/`wait4` imports survive.  The host itself has
**no**: `fork`/`clone` (returns `-ENOSYS`), `execve`, `wait4`, `rt_sigaction`
delivery, PTYs, host process spawn (disabled by default), so bash cannot spawn
external programs, run background jobs, use job control, or react to signals.
These are stubbed honestly, not emulated with fake output.

## Known limitation: exit-time callable-signature trap

`-c` command strings execute and their stdout is complete and correct, but
the process exits with rc=1 after a wasm trap:

```
RuntimeError: null function or function signature mismatch
    at unwind_frame_run_internal (wasm-function[...])
    at run_unwind_frame / parse_and_execute / run_one_command / main
```

Root cause: bash registers cleanup callbacks through an unprototyped
`Function *` (`int ()`) pointer (`general.h`), while several registered
callbacks are actually `void (char *)` (e.g. `restore_variable`, various
`*_internal` helpers).  On native x86 this works because the ABI ignores the
unused return value; WebAssembly's typed `call_indirect` enforces exact
function signatures, so the wrong table entry type traps during unwind cleanup
at exit.  `--version` exits cleanly because it takes a path with no registered
unwind cleanup.  `run_pending_traps` and `run_unwind_frame` were separately
ruled out as the *origin* of the callback by targeted scratch experiments;
the trap is the registered cleanup callback's type mismatch.

Consequence: this is a **bounded stdout-verified** bash, not a drop-in shell:
callers should treat the trap as a nonzero exit status after output.  The
script deliberately documents this rather than claiming a clean exit.

## Artifacts and verification

- `build/wasm-alpine-v4/subset/bash.wasm` (build log:
  `build/wasm-alpine-v4/bash.log`, cache stamp:
  `build/wasm-alpine-v4/subset/bash.stamp`).
- The script checks the import/export surface strictly, then runs each command
  under `node tools/wasm-linux/linux-host.mjs --root <tmp> <tmp>/bin/bash <args>`
  with host process spawn disabled, comparing stdout byte-for-byte:

| command | stdout | rc |
| --- | --- | --- |
| `--version` | `GNU bash, version 5.2.26(1)-release ...` | 0 |
| `-c 'echo BASH_OK'` | `BASH_OK` | 1 (documented exit trap) |
| `-c 'for i in 1 2 3; do printf "%s " "$i"; done; echo'` | `1 2 3 ` | 1 (documented exit trap) |
| `-c 'IFS= read -r line < /data.txt; echo "$line"'` (guest file, `read` builtin — no external `cat`) | `DATA_OK` | 1 (documented exit trap) |
| `-c 'x=good; if [ "$x" = good ]; then echo VARS_OK; fi'` | `VARS_OK` | 1 (documented exit trap) |

The script accepts rc=1 only when stderr contains the exact
`null function or function signature mismatch` trap; any other rc or output
mismatch fails the build.  Idempotent/cached like `build-subset.sh`; the stamp
covers pins, script, sysroot and toolchain, and `WASM_ALPINE_BASH_FORCE=1`
rebuilds from a pristine tree.

## Reproduce

```
tools/wasm-alpine-v4/build-bash.sh
```

No `git` commands, no repository edits outside `tools/wasm-alpine-v4/`, and no
host process manager or package manager are used.
