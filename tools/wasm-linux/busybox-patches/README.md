# BusyBox 1.38.0 build-time patches

`build-busybox.sh` extracts a pristine BusyBox 1.38.0 tree under
`build/wasm-linux/busybox-src/` and applies every `*.patch` here (sorted by
name, `patch -p1`) before configuring. The tarball and any vendored source are
never modified; the patch hash is part of `busybox.stamp`, so editing a patch
forces a rebuild.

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

