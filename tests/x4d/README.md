# X4d real-process acceptance

These two probes exercise the X4d c6os process layer with the same runtime
path the page uses (`web/x64-alpine/web/adapter.mjs` + `c6os.wasm` +
`busybox-sh-uya.wasm` + the Alpine image).  Run them from the repository root:

```sh
node tests/x4d/test-proc-tables.mjs
ARGV='["busybox","sh","-c","ls /; echo done"]' node tests/x4d/test-x4d.mjs
```

`test-proc-tables.mjs` drives the exported c6os kernel hooks directly:
`wasm_proc_fd_count(0)`/`wasm_proc_clone(0,1)` prove the fd rows are copied
per process, and a real `rt_sigprocmask(SIG_SETMASK)` syscall proves the
blocked-signal mask is per-process (`slot 0 = 0x200`, `slot 1 = 0x0`).

`test-x4d.mjs` boots the real BusyBox ash, runs `ls /` as a fork + execve +
wait4 child, and prints the runtime result plus `rt.stats()`.  Expected
evidence:

```text
RUN={"exitCode":0,"exitNr":231,"returned":false,"forkCount":1,"execCount":1}
OUTPUT_START
<real Alpine / listing>
done

OUTPUT_END
... processes: pid 1 (sh, ppid 0), pid 2 (ls, ppid 1) ...
```

Optional environment overrides: `GUEST=/path/to/guest.wasm`, `ARGV='[...]'`,
and `INPUT='...'` (scripted stdin).  The guest defaults to
`web/x64-alpine/build/busybox-sh-uya.wasm` (X4e, 1,821,990 B, sha256
`3fcec37d231844488d41da366300680ba5e2aa88ce10148b53f90f6a7e8ab9a6`).
`node-host.mjs` is a copy of the X4d Node TTY/image host adapted to this
repository layout.

## X4e path-syscall forwarding fixture

`test-path-syscalls.mjs` runs a 19 KiB synthetic x64 fixture
(`fixtures/path-syscalls.c`) linked against the same `wasm/x64_runtime.c` as
the BusyBox guest.  The fixture issues the 17 numbers added by
`tools/x64lang/x4d-path-syscalls.patch` (`pread64`, `chdir`, `fchdir`,
`rename`, `unlink`, `symlink`, `chmod`, `fchmod`, `umask`, `statfs`,
`fstatfs`, `unlinkat`, `renameat`, `symlinkat`, `fchmodat`, `renameat2`,
`statx`) and the Node host asserts each path/output pointer arrives as a wasm
linear-memory offset with the expected bytes.

Build it from an x64lang tree (`$X64LANG`), then run the test:

```sh
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/x4d/fixtures/path-syscalls.c -o /tmp/c6os-x4d/build/path-syscalls
$X64LANG/build/x64lang --lift-all /tmp/c6os-x4d/build/path-syscalls \
    -o /tmp/c6os-x4d/build/path-syscalls.ll
clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
    -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
    -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
    /tmp/c6os-x4d/build/path-syscalls.ll \
    $X64LANG/wasm/x64_runtime.c -o /tmp/c6os-x4d/build/path-syscalls.wasm
node tests/x4d/test-path-syscalls.mjs
```

The fixture never touches the c6os kernel: it proves the x64lang runtime
argument transform in isolation.  The kernel-side entries are owned by the
canonical `abi/wasm-linux` work; until that kernel wasm is rebuilt, the same
numbers return `-ENOSYS` from `linux.syscall` in the full shell path.

## X4d fork-like clone3 fixture

`test-clone3.mjs` runs a synthetic x64 fixture (`fixtures/clone3.c`) against
the `X64_ENABLE_FORK` build of the same `wasm/x64_runtime.c`.  It proves the
fork-like `clone3(435)` path added by `tools/x64lang/x4d-clone3.patch`:
fork-like arguments (`flags` empty or `SIGCHLD`, `exit_signal` 0 or `SIGCHLD`,
null child stack) reach `env.__x64_host_fork` and propagate its return value;
`CLONE_VM`, `CLONE_THREAD`, non-null `stack`/`stack_size` and the optional
thread/namespace fields are refused with `-ENOSYS` without touching the fork
bridge; a bad `clone_args` pointer is `-EFAULT` and a size other than 88 is
`-EINVAL`.

Build it from an x64lang tree (`$X64LANG`), then run the test:

```sh
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/x4d/fixtures/clone3.c -o /tmp/c6os-x4d/build/clone3
$X64LANG/build/x64lang --lift-all /tmp/c6os-x4d/build/clone3 \
    -o /tmp/c6os-x4d/build/clone3.ll
clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
    -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
    -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
    -DX64_ENABLE_FORK=1 \
    /tmp/c6os-x4d/build/clone3.ll \
    $X64LANG/wasm/x64_runtime.c -o /tmp/c6os-x4d/build/clone3.wasm
node tests/x4d/test-clone3.mjs
```

The fixture never touches the c6os kernel or the shipped BusyBox guest; it
proves the x64lang runtime decode and host-bridge routing in isolation.

## X4f pipe2 forwarding fixture

`test-pipe2-forward.mjs` runs a small synthetic x64 fixture
(`fixtures/pipe2.c`) linked against the same `wasm/x64_runtime.c` as the
BusyBox guest.  It proves that guest `pipe(22)` and `pipe2(293)` both reach
the canonical `linux.syscall` number `293` with the 8-byte fd pair translated
to a wasm linear-memory offset: the host writes two little-endian i32 fds and
the fixture reads them back.  `pipe(22)` arrives with flags 0, `pipe2` flags
cross untouched (`O_NONBLOCK` as `0x800`; an unknown flag is the host's
`-EINVAL`), and a NULL fd-pair pointer is `-EFAULT` without a host call.

Build it from an x64lang tree (`$X64LANG`), then run the test:

```sh
gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
    -fno-stack-protector -fcf-protection=none -fno-pic \
    tests/x4d/fixtures/pipe2.c -o /tmp/c6os-x4d/build/pipe2
$X64LANG/build/x64lang --lift-all /tmp/c6os-x4d/build/pipe2 \
    -o /tmp/c6os-x4d/build/pipe2.ll
clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
    -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
    -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
    /tmp/c6os-x4d/build/pipe2.ll $X64LANG/wasm/x64_runtime.c \
    -o /tmp/c6os-x4d/build/pipe2.wasm
node tests/x4d/test-pipe2-forward.mjs
```

The fixture never touches the c6os kernel or the shipped BusyBox guest; the
canonical kernel-side `wasm_pipe2(293)` wiring is exercised by the real page
flow once that kernel wasm is rebuilt.
