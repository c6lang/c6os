# BusyBox 1.38.0 build-time patches

`build-busybox.sh` extracts a pristine BusyBox 1.38.0 tree under
`build/wasm-linux/busybox-src/` and applies every `*.patch` here (sorted by
name, `patch -p1`) before configuring, except the `x4d-*.patch` and
`x4e-*.patch` files, which belong to the separate x86_64-musl source tree used
by the x64lang lift (see the last sections). The tarball and any vendored source
are never modified; the patch hash is part of `busybox.stamp`, so editing a
patch forces a rebuild.

## 0001-ash-cd-report-error-without-longjmp.patch

`cd /nonexistent` used to print `can't cd to ...` and then die with
`RuntimeError: unreachable`, losing the shell.

Root cause: `cdcmd()` calls `ash_msg_and_raise_perror()` →
`raise_exception()` → `longjmp()`. The pinned musl wasm32 port implements
`setjmp`/`longjmp` with LLVM's **Wasm SjLj** lowering: `__wasm_longjmp()` uses
`__builtin_wasm_throw(tag 1, ...)` and the frame that called `setjmp()` needs a
catchpad. Clang only emits those catchpads when the translation unit is
compiled with `-mllvm -wasm-enable-sjlj`. ash.o was not, so `longjmp()` resolved
to musl's `longjmp()`, whose body is `__builtin_trap()` → `unreachable`.

The proper fix was tried first: add `-mllvm -wasm-enable-sjlj` to the generated
cross CC's `BASE` flags. A minimal `setjmp()`/`longjmp()` program built that way
runs correctly through the sysroot, so the toolchain supports it. But the
image's `/bin/busybox` is `sh-async.wasm`, which is produced by
`wasm-opt --asyncify`; binaryen 120's Asyncify pass rejects modules that carry
WebAssembly exception-handling instructions:

```
unexpected expression type
UNREACHABLE executed at ./src/passes/Asyncify.cpp:1142!
```

No newer `wasm-opt` is available here, and the single-process `busybox.wasm`
must behave identically to the shipped shell, so SjLj is not enabled at all.

The patch replaces the raise in the one path that matters with a normal builtin
failure: report the saved errno, `return 2` (BusyBox's raise path sets
`exitstatus = 2`, and `evalbltin()` stores the builtin's return value), and let
the shell continue. That is the same observable behavior dash/BusyBox ash
produce on x86-64 (`cd /nope; echo $?` → error on stderr, status 2, shell
alive). `chdir()` is still really attempted; nothing fakes success.

Other ash error paths still raise, so e.g. a redirection setup failure can
still longjmp and trap. That is a known limitation of the Asyncify + no-SjLj
combination, not something this patch hides: it is scoped to `cd`, the path the
image regression exercises. (Normal shell exit, `EXEXIT`/`EXEND`, is handled
separately by `0003-*`.)

## 0002-busybox-no-applet-entry.patch

`busybox --list` must report the image's pinned 48 applets
(`tools/wasm-alpine-image/check-image.mjs` rejects any extra name). With
`CONFIG_BUSYBOX=y`, `CONFIG_FEATURE_SH_STANDALONE=y` and
`CONFIG_FEATURE_TAB_COMPLETION=y`, BusyBox's own
`libbb/appletlib.c` adds a 49th applet-table entry named `busybox`:

```c
/* Insert "busybox" into applet table as well.
 * This makes standalone shell tab-complete this name too. */
//applet:IF_BUSYBOX(IF_FEATURE_SH_STANDALONE(IF_FEATURE_TAB_COMPLETION(APPLET(busybox, ...))))
```

`CONFIG_FEATURE_TAB_COMPLETION` (and the libbb line editing it depends on) is
deliberately **off** in this build: the guest is not attached to a real kernel
PTY, so `lineedit_read_key()`'s poll/read returns `EAGAIN`, lineedit returns
-1, and ash's `cmdloop()` reads that as `NODE_EOF` — an interactive `sh` then
printed its prompt and exited without reading a command. Line editing and Tab
completion are page-side now (`tools/wasm-alpine-pages/browser/alpine-page.js`
consumes the Tab byte before it reaches the guest ring), so that entry is not
compiled today either. Both `CONFIG_FEATURE_SH_STANDALONE` and
`CONFIG_BUSYBOX` remain required (the standalone shell is what lets `sh -c` run
applets in-process in the fork-free `busybox.wasm`; `CONFIG_BUSYBOX` is what
compiles `busybox --list`), and the patch stays as a guard so the inventory
never becomes 49 names if tab completion is ever turned back on. Upstream itself
notes the entry is unnecessary for dispatch: `run_applet_and_exit()` routes any
name prefixed with `busybox` to `busybox_main()`. So the patch drops only that
`APPLET(...)` line, keeping the declaration, the usage strings and the
dispatcher intact. `busybox --list`, `busybox --install` and
`busybox <applet>` are unchanged; the only thing the patch could ever remove is
tab completion of the literal word `busybox`, which the image never advertises.

## 0003-ash-exit-without-longjmp.patch

A non-interactive shell still trapped at normal exit: `sh -c 'echo A; echo B'`
printed both lines and then died with `RuntimeError: unreachable` (exit status
1, so the image checks called it "killed the shell"), and `sh -c 'exit 7'` lost
its status the same way. It is the same no-SjLj constraint as 0001, but on the
path every `-c` script takes: ash marks the last command with `EV_EXIT`,
`evaltree()` ends with `raise_exception(EXEND)`, and the `exit` builtin calls
`raise_exception(EXEXIT)`. `ash_main()`'s `main_handler` used to catch both
with `longjmp()` and then run `exitshell()`; the longjmp is what traps.

The patch handles exactly those two exception types inside `raise_exception()`:
it records `exception_type`, calls `exitreset()` (for `EXEXIT` that copies
`savestatus` -- the `exit N` argument -- into `exitstatus`, and drops pending
redirections) and then `exitshell()`, which runs the `EXIT` trap, flushes stdio
and calls the real `_exit(exitstatus)` syscall. Nothing is faked and no other
exception changes: `EXERROR`/`EXINT` still `longjmp()`, so a genuine ash error
that raises still traps (the same known limitation 0001 documents). `vforked`
children still `_exit()` before this branch, and `_exit()` only terminates the
current guest process, so forked subshells, pipeline elements and command
substitutions still exit without disturbing their parent.

Observable behavior now matches x86-64 BusyBox ash and dash: `sh -c 'echo A;
echo B'` exits 0 after printing both lines, `sh -c 'exit 7'` exits 7 (through
`busybox.wasm` and through `sh-async.wasm`), and an `EXIT` trap runs once with
the right status (`trap 'exit 5' EXIT; exit 3` still exits 5).

## x4d-ash-fork.patch (x64lang x86_64-musl flavour, not applied here)

This patch records the BusyBox source changes behind the x64lang guest that
first shipped as `web/x64-alpine/build/busybox-sh-uya.wasm` (11,055,149 B,
sha256 `5213d6728cec83eff1f9899768dd6784f57afae0aa6875be61299750ac8b5ebb`; that
build is now **superseded** by the `x4e-*` tty fix, i.e. the current
11,058,873 B / sha256
`d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08`; the page
guest also carries the signal-engine runtime). It is built
with the **x86_64-linux-musl** target and then lifted to wasm32 by x64lang.  It
is *not* used by `build-busybox.sh`; the build script skips `x4d-*.patch` on
purpose because the wasm32 artifact stays a single-process image and relies on
`0003-ash-exit-without-longjmp.patch`.

Against pristine BusyBox 1.38.0 it changes:

- `coreutils/ls.c` and `include/applets.h`: `APPLET_NOEXEC(ls, ...)` becomes
  plain `APPLET(ls, ...)`, so `ls` is a real fork + execve child instead of an
  in-process noexec applet.  This is what makes the X4d `forkCount=1
  execCount=1` evidence possible.
- `shell/ash.c`: the `uya-agent` builtin (`C6OS_NR_MODULE_RUN` syscall), the
  `evalstring()` `EV_EXIT` normal return and the `pwd` direct `full_write1_str`
  output used by the X4d lift, and `exitcmd()` calling the libc `_exit(...)`
  (`exit_group`) directly instead of `raise_exception(EXEXIT)`, because the
  x64lang lift cannot unwind ash's `longjmp()` exception path (the saved target
  is observed as a bad guest address).
- `shell/ash.c`, the `uya-agent` builtin's arguments: the module-run syscall
  now carries the command's own `argv` and the exported shell environment
  (`C6OS_NR_MODULE_RUN` takes `(long)argv, (long)argc, (long)envp, (long)envc`),
  so the module instance sees `uya-agent --base-url ...` exactly as typed
  instead of a build-time constant vector.  `environ` is rebuilt through
  `listvars(VEXPORT, ...)` for the call and restored afterwards, because ash
  keeps the C-level `environ` at the *initial* environment and only marks
  changes in `vartab`; that is the same reason the nofork-applet path rebuilds
  the vector.  The runtime side is `tools/x64lang/patches/argv-env.patch`
  (X64_HOST_ARGV: `env.__x64_host_argc/envc/env/arg`), and the guest's
  `web/adapter.mjs` host copies the strings out of the instance's linear memory
  before it instantiates the module.

### Why the argv/env builtin change is folded in (not a `0004-*.patch`)

`build-busybox.sh` applies every `*.patch` here except `x4d-*.patch` to the
pristine wasm32 tree, and this hunk's context is the **already x4d-patched**
`ash.c` (both the comment and `uyaagentcmd()` come from this file).  A separate
`0004-ash-host-argv.patch` would therefore fail the wasm32 build, so the change
is folded into `x4d-ash-fork.patch`, which `build-busybox.sh` skips.  The fold
was verified by reverse-applying both original patches to the built tree,
regenerating the diff, and re-applying it: the result is byte-identical to the
tree the shipped guest was built from.

### `.config` delta for the x64lang flavour (config-only, no source patch)

The merged guest turns ash's line editor on.  The wasm32 image keeps the same
options off and `0002-*` covers that side; no source patch is involved here, it
is configuration only:

| symbol | x86_64-musl (x4d guest) | wasm32 (`build-busybox.sh`) |
| --- | --- | --- |
| `CONFIG_FEATURE_EDITING` | `y` | not set |
| `CONFIG_FEATURE_EDITING_MAX_LEN` | `1024` | `0` |
| `CONFIG_FEATURE_EDITING_HISTORY` | `64` | `0` |
| `CONFIG_FEATURE_TAB_COMPLETION` | `y` | not set |
| `CONFIG_FEATURE_USERNAME_COMPLETION` | `y` | not set |
| `CONFIG_FEATURE_EDITING_FANCY_PROMPT` | `y` | not set |
| `CONFIG_ASH_BASH_COMPAT` | `y` | not set |

The x64lang guest reads its stdin through the page's tty ring, which delivers
keystrokes instead of the poll/read `EAGAIN` that disables line editing in the
PTY-less wasm32 image.  Because `CONFIG_FEATURE_TAB_COMPLETION` is on in this
flavour, keep checking that `busybox --list` still reports the pinned 48
applets after a rebuild (the `0002-*` concern).

Apply it only to the x86_64-musl BusyBox tree used for the x64lang lift:

```sh
patch -p1 < tools/wasm-linux/busybox-patches/x4d-ash-fork.patch
```

## x4e-tty-repoll.patch (x64lang x86_64-musl flavour, not applied here)

sha256 `3c4898d009b7f65a507e94568c7e4323a90477ab7b779b33d7e7a7f252432afd`
(943 B, one hunk, +12 lines, in `libbb/read_key.c`).  It belongs to the same
x86_64-musl/line-editing feature tree as `x4d-ash-fork.patch`, so
`build-busybox.sh` skips the whole `x4[de]-*` family and this patch is never
applied to the wasm32 tree.

**What it fixes:** an interactive ash used to exit after ~1 s of idle at the
prompt.  The wasm tty host can only serve `poll(fd, 1, -1)` as a bounded slice
(that is the only way to stay interruptible), and it reports 0 ready fds when
the slice expires.  `libbb/read_key.c` treated that `poll()==0` as a real
timeout and returned `EAGAIN`; `lineedit_read_key()` broke out,
`read_line_input()` returned length 0, and ash's `preadfd()` read `nr == 0` as
EOF and exited.  When the caller asked for an **infinite** wait (`timeout < 0`)
a zero-ready poll cannot be a timeout, so the patch re-polls (`goto
start_over`) instead of returning `EAGAIN`.  Finite timeouts (TMOUT) keep
returning `EAGAIN`, so nothing else changes.

**It cannot apply with the `-p1` the wasm32 build uses:** the diff was captured
from the feature tree and its header carries that tree's absolute paths
(`/tmp/guest-tty/.../libbb/read_key.c`), so it applies with `patch -p4`.  The
hunk context itself does match pristine BusyBox 1.38.0 `libbb/read_key.c`, so it
is a pure feature-tree addition rather than a wasm32 change:

```sh
patch -p4 < tools/wasm-linux/busybox-patches/x4e-tty-repoll.patch
```

**Rebuilt guest (supersedes `5213d672…`):**

| | bytes | sha256 |
| --- | --- | --- |
| `busybox-sh-uya.wasm` (old, `x4d` only) | 11,055,149 | `5213d6728cec83eff1f9899768dd6784f57afae0aa6875be61299750ac8b5ebb` |
| `busybox-sh-uya.wasm` (new, `x4d` + `x4e` + signal runtime) | 11,058,873 | `d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08` |
| new `.wasm.gz` | 2,005,679 | `b655aaebe00837f8e1d3c61bf8be3829480975c152f07f4138d6679768943f65` |

The lift recipe also needed the layout patcher fixed: use
`tools/x64lang/patch-layout.py` (the `patch-layout3.py` lineage — literal
string replacements with exact-occurrence checks), not the older
`re.search()`/`assert len(parts)==6` version that aborts on the `[i64 …]`
table rows.

