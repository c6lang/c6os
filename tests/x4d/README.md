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
`web/x64-alpine/build/busybox-sh-uya.wasm` (X4d, 1,821,030 B).  `node-host.mjs`
is a copy of the X4d Node TTY/image host adapted to this repository layout.
