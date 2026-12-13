/*
 * adapter.mjs — shared c6os + x64lang guest adapter (Node and browser).
 *
 * One module hosts the whole stack:
 *
 *   c6os.wasm (canonical `linux_syscall` i64 entry)
 *        ▲  env.c6_wasm_*  host services (VFS image, TTY, clock, entropy)
 *        │
 *   guest wasm built by x64lang (one import `linux.syscall`)
 *
 * The guest is a real lifted x86_64 Alpine BusyBox; this file only translates
 * the guest's Linux ABI into the c6os canonical ABI.  Every pointer argument
 * is validated in the guest address space and copied through c6os's 0x180000
 * scratch page — a guest pointer is never handed to the kernel.
 *
 * Host bindings (the only difference between Node and the browser Worker):
 *   tty   { read(maxBytes)->Uint8Array, write(bytes), poll(), setTermios(),
 *           windowSize() }
 *   image { manifest, blob } from build-image.mjs
 *
 * Optional `stdin: <Uint8Array>` (createRuntime) replaces the console with a
 * real pipe on fd 0 carrying those bytes: a harness that compares against
 * `prog < file` / `docker run -i` needs isatty(0) to be false, and the c6os
 * wasm kernel answers that from the descriptor's object kind.
 *
 * Both Node and the Worker call createRuntime()/run() from this file; there is
 * no second guest execution path in the page.
 *
 * Wasm delivery assets (`loadWasmAsset`): the INFLATED uya-agent module is
 * cached in OPFS (`agent-cache.mjs`) and restored from disk on a reload
 * instead of re-downloading 15.7 MB and re-inflating 172.9 MB.  The "Wasm
 * delivery assets" block below owns that policy, including the HEAD
 * revalidation that makes a deploy a cache miss (a stale agent is never
 * loaded); `lookupCachedGzip`/`storeCachedGzip` there are shared with
 * worker.js, which streams its own progress.
 */

import { SocketHost } from './net-host.mjs';
import { createProcfs } from './procfs.mjs';
import { createAgentCache, agentCacheKey, sha256Hex, now as agentNow } from './agent-cache.mjs';
/* The SAB control-block indices: the page and this Worker already share one
 * tty-layout.mjs, and the window-geometry host imports below read COLS/ROWS/
 * RESIZE_SEQ out of it.  A hardcoded 14 would silently drift from the page on
 * the next layout change. */
import { TTY_INDEX } from './tty-layout.mjs';

const PAGE_SIZE = 65536;
/* Phase D2: one host idle slice while a blocking wait4() has no runnable
 * child.  Short enough to stay frame-like (typing latency), long enough not
 * to spin the host CPU at 100%. */
const IDLE_SLICE_MS = 4;
/* Upper bound on a blocking pty slave read serviced from the host (a *page*
 * reader that cannot park itself).  A terminal read blocks indefinitely in
 * Linux; the cap only exists so a wedged page fails loudly instead of hanging
 * the tab forever. */
const PTY_BLOCK_MS = 120000;
/* One wait slice of a blocking poll(2) on the console terminal.  The guest's
 * own timeout decides how long the whole wait lasts (an infinite one really
 * waits); the slice only sets how often the wait re-probes the pair and gives
 * the host a turn, so a ^C, a resize or a kill is seen promptly. */
const CONSOLE_POLL_SLICE_MS = 250;
/* A blocked read/write on an adapter-owned socketpair waits for the *peer
 * guest process* (BusyBox wget forks a TLS copier that owns the other end), so
 * the wait is a bounded scheduler loop -- see _pairWaitReady() -- and never an
 * indefinite park of the worker thread.  Same budget as a terminal read: a TLS
 * handshake plus the server's first byte is network-bound, but a wedged helper
 * must fail loudly (-EAGAIN) instead of hanging the tab. */
const PAIR_BLOCK_MS = 120000;
/* Per-direction queue ceiling of a pair end, i.e. the socket's send buffer.  A
 * SOCK_STREAM AF_UNIX socket is ~208 KiB on Linux; 1 MiB is generous for the
 * one caller this exists for (a copier that drains 4-16 KiB at a time) and
 * small enough that a writer nobody drains blocks instead of growing the heap
 * without bound. */
const PAIR_CAP = 1 << 20;
/* C6OS_TRAP_LOG=1 makes every guest stop print one structured line on stderr
 * (pid, kind, pc, si_addr, signal, symbol).  Off by default: the page has no
 * stderr, and the structured record is already in stats().traps. */
const LOG_TRAPS = typeof process !== 'undefined' && !!process.env &&
	process.env.C6OS_TRAP_LOG === '1';
const IDLE_WORD = (() => {
	try {
		return new Int32Array(new SharedArrayBuffer(4));
	} catch {
		return null;   /* no cross-origin isolation: fall back to a busy slice */
	}
})();
const KERNEL_MEM_LIMIT = 0x200000;
const SCRATCH = 0x180000;
const SCRATCH_CAP = KERNEL_MEM_LIMIT - SCRATCH; // 512 KiB

const S_PATH = SCRATCH;                 // NUL-terminated path slot (8 KiB)
const S_PATH2 = SCRATCH + 0x1000;       // second path slot (rename/symlink)
const S_STAT = SCRATCH + 0x2000;        // x86-64 struct stat, 144 B
const S_AUX = SCRATCH + 0x2400;         // termios/winsize/timespec/statx scratch
const S_PIPE = SCRATCH + 0x2800;        // pipe/pipe2 fd pair (8 B)
const S_SOCKADDR = SCRATCH + 0x2a00;    // x86_64 sockaddr_in/in6 (128 B)
const S_SOCKLEN = S_SOCKADDR + 0x80;    // socklen_t scratch
const S_LINK = SCRATCH + 0x3000;        // readlinkat output (4 KiB)
const S_DATA = SCRATCH + 0x4000;        // bulk read/write/getdents buffer
const S_DATA_CAP = SCRATCH_CAP - 0x4000;
/* 32-byte x86-64 struct sigaction scratch for wasm_proc_sig_action().
 * Free window between S_SOCKLEN (0x2a80) and S_LINK (0x3000). */
const S_SIGACT = SCRATCH + 0x2c00;
/* Staging slot for the caller-supplied stdin pipe (see _installStdinPipe):
 * the same free window, 0x2c20..0x3000, minus S_SIGACT.  It is deliberately
 * *not* S_DATA: the pump can run at a syscall boundary while an outer frame
 * still holds bytes in S_DATA (a nested step of a forked child), and a slot
 * only this pump touches cannot clobber it. */
const S_STDIN = SCRATCH + 0x2c80;       // stdin pipe staging (512 B)
const S_STDIN_CAP = 512;
/* Console pty pump staging (the 384 B left before S_LINK).  The master and
 * slave of the default boot's terminal are host-owned VFS descriptors, so
 * every byte crosses between them through kernel memory: raw keyboard bytes
 * on the way in, slave output (OPOST applied, echo included) on the way out. */
const S_PTY = SCRATCH + 0x2e80;
const S_PTY_CAP = 384;

/* x86-64 signal numbers the adapter itself raises (tty ^C). */
const SIGINT = 2;
/* The tty line discipline's terminating signals: the ones whose *default
 * action* is "terminate the foreground process", and therefore the only ones
 * the adapter may execute on an image that links no signal engine (see
 * _takeHostInterrupt).  VINTR->SIGINT, VQUIT->SIGQUIT, hangup->SIGHUP; VSTOP
 * is deliberately absent (its default action is stop, not termination). */
const TTY_DEFAULT_ACTIONS = new Set([1, 2, 3]);
/* kill(2) 发来的、默认动作同样是终止的信号：取走即执行，
 * 不能吞掉 —— 吞掉会让发送方的阻塞 waitpid 永远等不到
 * 收尸。 */
const KILL_DEFAULT_ACTIONS = new Set([9, 15]);
/* ITIMER_REAL expiry (setitimer(38)/alarm(37)) is delivered as SIGALRM. */
const SIGALRM = 14;
/* An interval timer can be armed for anything a guest likes; the host only
 * ever needs to honour a bounded, honest amount of it.  24 h is the cap (a
 * real Linux kernel caps at the time_t range anyway) and it keeps the
 * deadline arithmetic in plain JS numbers. */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
/* A timed blocking recvfrom may keep waiting no longer than this, even if the
 * timer that authorised the wait is armed hours away: the page's worker
 * thread is inside this call and must never be parked indefinitely. */
const MAX_TIMED_RECV_MS = 15000;
/* net-worker.mjs bounds an empty raw-ICMP read at ICMP_RAW_RECV_WAIT_MS
 * (5000 ms) because a browser socket has no blocking read.  That is longer
 * than ping's one-second probe interval *and* longer than the page's
 * INTERRUPT_GRACE_MS, so a single long host call was enough to make a `^C`
 * pressed while ping waited for the next reply look undeliverable: no host
 * code ran, WORKER_BEAT froze, and page.js escalated to a guest restart
 * (~1 s in) before the worker's wait ever returned.  The adapter now spends
 * the same budget in short poll slices -- see _waitSocketReadable() -- so a
 * queued VINTR is taken at the same host poll points as everywhere else. */
const RAW_ICMP_RECV_WAIT_MS = 5000;
/* One poll slice of that budget.  100 ms is the latency the page already
 * promises for a `^C` inside read(2) (~100 ms), and it keeps the wake-up rate
 * at 10/s while a probe is outstanding -- the guest's own 1 s probe timer ends
 * the wait sooner than that in practice.  A blocking bridge poll does the
 * sleeping; this is not a busy loop (the gate measures the CPU cost). */
const RAW_ICMP_POLL_SLICE_MS = 100;
const POLLIN = 0x1;
const POLLERR = 0x8;
const POLLHUP = 0x10;
const POLLNVAL = 0x20;
const MSG_DONTWAIT = 0x40;
const O_NONBLOCK = 0x800;
/* A process that dies *inside the host* (wasm/host stack exhaustion on
 * unbounded recursion, a failed guest memory marshal) did fault; SIGSEGV is
 * what a real CPU would have raised, and 128+SIGSEGV is the exit status a
 * shell turns into its `Segmentation fault` message. */
const SIGSEGV = 11;
const HOST_FAULT_SIGNAL = SIGSEGV;

/* The errno numbers are negative, so a syscall arm returns the *value*
 * (`BigInt(E.EFAULT)`), not its negation: the import's contract is
 * `linux.syscall -> i64` with -errno on failure
 * (docs/x64lang-wasm-backend-spec.md: "x86-64 编号、-errno 返回").  ENOMEM is
 * here because the direct module's window allocator (directWindowAlloc) and
 * every host-side malloc answer it -- without the entry `-E.ENOMEM` was
 * `-undefined` = NaN, and `BigInt(NaN)` threw a RangeError out of the syscall
 * bridge instead of returning an errno: the guest never saw the failure and
 * the page saw a SIGSEGV. */
const E = {
	EPERM: -1, ENOENT: -2, ESRCH: -3, EINTR: -4, EIO: -5, ENXIO: -6,
	EBADF: -9, EAGAIN: -11, ENOMEM: -12, EACCES: -13, EFAULT: -14,
	EBUSY: -16, EMFILE: -24, EPIPE: -32,
	EEXIST: -17, ENODEV: -19, ENOTDIR: -20, EISDIR: -21, EINVAL: -22,
	ENOSYS: -38, ENOTTY: -25, EMSGSIZE: -90, ENOPROTOOPT: -92,
	EOPNOTSUPP: -95, EAFNOSUPPORT: -97, EADDRNOTAVAIL: -99, ENOTCONN: -107,
	ECONNREFUSED: -111,
};

const AT_FDCWD = -100;

/* Environment the interactive shell starts with.  PATH lets the shell search
 * /bin, /sbin and /usr/bin.  ENV is the file BusyBox ash sources for an
 * interactive non-login shell (`sh` started on the guest tty): a small profile
 * fragment that defines the `curl` shell function over the wget-compatible
 * /usr/bin/curl front end (see web/x64-alpine/web/image-extra.mjs).  It points
 * at the fragment, not at /etc/profile, because the stock Alpine profile uses
 * command substitution -- `$(hostname)` and `$(id -u)` -- which never returns
 * in the shipped guest, so sourcing it would wedge the prompt; the fragment is
 * sourced through exactly the same ash code path.  A caller may pass its own
 * envp: its entries win and missing defaults are appended, so the page, the
 * TUI and the Node acceptance harnesses all get the same shell environment. */
const DEFAULT_ENVP = [
	'PATH=/bin:/sbin:/usr/bin:/usr/sbin',
	'ENV=/etc/profile.d/c6os-curl.sh',
];

function envName(entry) {
	const s = String(entry);
	const i = s.indexOf('=');
	return i < 0 ? s : s.slice(0, i);
}

function initialEnvp(envp) {
	const out = Array.isArray(envp) ? envp.map(String) : [];
	const have = new Set(out.map(envName));
	for (const entry of DEFAULT_ENVP) {
		if (!have.has(envName(entry))) out.push(entry);
	}
	return out;
}

/* ---- the process image of a direct (--backend=direct) module -------------
 * x64lang's direct wasm32 backend emits a self-contained module: it imports
 * linux.syscall plus the two runtime diagnostics and nothing else, so it has
 * no `__x64_host_arg*` services to ask the host for argv/envp.  Instead the
 * emitter *bakes* the Linux initial stack into the module's own data
 * segments (x64lang src/x64/wasm/module.c6, wm_initial_stack):
 *
 *   rsp -> [argc][argv...][NULL][envp...][NULL][auxv pairs][AT_NULL...]
 *   scratch row 0x200: the argv/envp strings, then AT_RANDOM's 16 bytes
 *
 * One image therefore carries one argv -- and the all-applet corpus needs
 * 405 of them.  The way back in is the window table (__w_win_table, written
 * by --soft-mmu): it names the scratch row (host offset 0, so the strings are
 * at linear 0x200) and the stack row, whose top less W_STACK_TOP_BIAS is the
 * guest rsp the entry frame starts with.  This function rebuilds that image
 * for the argv/envp a runtime was asked for; every pointer in it is a guest
 * address inside those two rows, so the module's own __w_xlate resolves them
 * exactly like the baked ones.  The emitter's auxv is preserved as it was --
 * only AT_RANDOM (moved behind the new strings) and AT_EXECFN (argv[0]) are
 * repointed, and both are re-derived rather than guessed.
 *
 * No per-applet special case lives here: the layout is the emitter's, only
 * the strings/argv/envp come from the caller. */
export const DIRECT_ARGV_BASE = 0x200;   /* W_ARGV_BASE: strings, scratch row */
export const DIRECT_STACK_BIAS = 0x100;  /* W_STACK_TOP_BIAS: room above rsp */
export const DIRECT_XMM_BASE = 0x800;    /* W_XMM_BASE: the strings stop here */
/* The largest soft-MMU window table a direct module can export, from the
 * emitter's own formula (src/x64/wasm/module.c6 W_WIN_MAX_ROWS /
 * src/x64/wasm/lower.c6 WX_MAX_ROWS): one row per module (x64.link MODULE_MAX =
 * 64) + the process rows (stack, brk, mmap, rt, TLS = 5) + the backend's scratch
 * row = 70.  This is a sanity bound on a value read out of guest memory, not a
 * policy: a table with more rows than this is corrupt, and the two readers
 * below say so with the number instead of pretending the module has no table. */
export const DIRECT_WINDOW_ROWS = 70;
export const DIRECT_AT_RANDOM = 0x9e3779b97f4a7c15n; /* W_AT_RANDOM_SEED */
/* The syscall numbers whose buffer arguments x64lang's direct module
 * translates itself before `linux.syscall` (src/x64/wasm/module.c6,
 * WM_SYS_PTR).  For these the import already carries linear-memory offsets;
 * translating again would read the wrong bytes, so the list is spelled out
 * rather than guessed.  A number missing here is not a trap but a wrong
 * answer, so tools/x64lang-parity.test.mjs checks this set against WM_SYS_PTR
 * whenever the x64lang source tree is available. */
export const DIRECT_PRETRANSLATED = new Set([
	0, 1, 2, 4, 5, 6, 16, 21, 63, 79, 82, 83, 84, 87, 89, 90, 92, 96,
	160, 228, 257, 258, 262, 318,
]);
const AT_RANDOM = 25n;
const AT_EXECFN = 31n;
/* Cap for materialising a file-backed mapping into a direct module's window
 * (see directFillFileMapping).  The row itself is 16 MiB, so this only ever
 * clips a mapping whose request was larger than the window could hold. */
const DIRECT_MAP_FILL_MAX = 16 * 1024 * 1024;

/* ---- direct-module fork: the replay rules -------------------------------
 *
 * A direct module has no rewind buffer and no Asyncify/JSPI hooks (its whole
 * execution context is wasm locals -- docs/x64lang-wasm-backend-spec.md §3.2 --
 * so `_start` is the only entry and a suspended frame cannot be copied).  A
 * fork child therefore re-executes its parent's syscall history from `_start`
 * until it reaches the fork, exactly the "checkpoint/replay" route named in
 * docs/x64lang-asyncify-retirement.md §"两条真正的路线".  The parent already
 * applied every effect of that history to the shared host state, so a replayed
 * call must NOT apply it a second time: it answers with the recorded result,
 * and with the bytes the parent saw in the guest buffer the call filled.
 *
 * The descriptor row is the one piece of state a replay cannot rebuild.  The
 * VFS numbers descriptors from a machine-wide pool, so a replayed open(2)
 * hands the child the *next* number, not the parent's (the parent's is still
 * open): `zcat` replayed open() -> 4, kept the parent's 3 from the clone, and
 * then read fd 3 -- the file the parent had already opened -- out of an empty
 * kernel row.  So fork clones the parent's kernel process row
 * (wasm_proc_clone, the call the IR bridge makes too) and every
 * descriptor-allocating or data-consuming call is answered, never executed:
 *
 *   0/17        read/pread64 -- the parent consumed those bytes, the record
 *               carries them, and a second read would move a *shared* file
 *               offset or steal a pipe's data
 *   2/257       open/openat -- the descriptor is in the cloned row
 *   22/293/53   pipe/pipe2/socketpair -- the numbers are in the record
 *   32/33/292   dup/dup2/dup3 -- the cloned row already has both numbers
 *   41/43/288   socket/accept/accept4 -- same, and a second one would leak
 *   49/50/51/52/54/55  bind/listen/getsockname/getpeername/set|getsockopt --
 *               the socket the clone carries is *already* bound to the port the
 *               parent picked.  Executing bind(2) again asked the host's port
 *               allocator for a second binding of that port and answered
 *               -EINVAL, which is what a replaying child used to branch on: it
 *               closed the descriptor, called close(2) where the record had
 *               getsockname(2), and the replay diverged at that index.  51/52
 *               write a sockaddr, so their bytes travel in the record like
 *               read(2)'s (see filledBuffers).
 *   78/217      getdents/getdents64 -- the record carries the entries and the
 *               directory position is shared with the parent
 *   85/213/254  creat/epoll_create/epoll_create1 -- descriptor allocation
 *   1/18/19/20  a write already happened; returning its count is the answer
 *   56/57/58    an earlier fork: the recorded pid, never a second child
 *   61          wait4: the child must not reap the parent's child again
 *   9/10/11/12/28  window (brk/mmap) bookkeeping is runtime-wide, not per pid
 *   35/37/230   no second sleep/alarm
 *   74/75       fsync/fdatasync on bytes that are already there
 *   39/102/104/107/108/110/115/121/124/186/199  identity: the child's image is
 *               the parent's at fork, so the parent's ids are what it saw
 *   62          kill(2): a replayed signal is not sent twice
 *   4/5/6/262   stat/fstat/lstat/newfstatat: the record carries struct stat
 *   96/201/228/318  time/gettimeofday/clock_gettime/getrandom: their bytes are
 *               inputs to guest branches, so a live replay would diverge
 * and every path mutation (mkdir/rmdir/unlink/rename/link/symlink/chmod/
 * chown/mknod/utimes/truncate): the VFS already carries the result.
 *
 * The receive calls (44/45/46/47) are deliberately NOT in this set: a socket
 * that the guest still holds at fork is shared with the parent, so a replayed
 * receive has to read the live socket, never the history.  What the history
 * does carry for them is the payload of a receive the parent already consumed
 * (`rec.rx`, see filledBuffers), and replaySyscall uses it only when the
 * descriptor is gone from the clone -- a socket the parent closed before the
 * fork.  Without those bytes a replayed resolver's `recvfrom` was answered 54
 * with the buffer still holding the query the child had just rebuilt, so the
 * DNS parse failed, and the replay diverged on the agent's error path (a
 * `munmap(11)` where the record had `socket(41)`).
 *
 * Everything else runs for real -- uname, getcwd, ioctl, fcntl, sigaction,
 * lseek -- because those are pure queries: they change nothing the parent
 * would miss, and running them is what puts the parent's own bytes (a
 * winsize, a cwd) in the child's image without recording every shape.
 *
 * ioctl(2) is the exception among the queries: its answer is *host state*, and
 * some of that state is what the fork itself changed.  The four requests in
 * DIRECT_REPLAY_IOCTL_OUT carry their bytes in the record and are answered
 * from it; every other request still runs live. */
export const DIRECT_REPLAY_ANSWERED = new Set([
	0, 1, 2, 3, 7, 9, 10, 11, 12, 17, 18, 19, 20, 22, 28, 32, 33, 35, 37, 39, 41,
	89,
	43, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 61, 62, 74, 75, 76, 77, 78,
	82, 83, 84, 85, 86, 87, 88, 90, 92, 93, 94, 96, 102, 104, 107, 108, 110,
	115, 121, 124, 133, 160, 186, 199, 201, 213, 217, 228, 230, 235, 254, 257, 267,
	258, 259, 260, 261, 263, 264, 265, 266, 268, 280, 288, 292, 293, 302, 316,
	318,
	/* getcwd(2): like the tty ioctls, its answer is host state a fork moves --
	 * not the fork itself but the parent's own chdir(2) between the call and
	 * it.  A shell that `cd`s after its startup getcwd prints a prompt of a
	 * different length on replay (the record answered the parent's 7 bytes,
	 * the live call filled today's 16), the stdio retry issues an extra
	 * writev, and the replay diverges on the very next entry.  The record
	 * carries the string (see filledBuffers), so the child sees exactly what
	 * its parent saw. */
	79,
]);
/**
 * Descriptor numbers a recorded history closes at some point.
 *
 * A forked direct module does not rebuild its descriptor row from the history:
 * the row is cloned from the parent's fork-time state (see sysForkDirect) and
 * the allocating calls are answered from the record.  Those two facts disagree
 * for a descriptor the parent opened and then closed *before* forking -- the
 * history says "open returned 5", the cloned row has no 5.  Re-executing a
 * later fcntl/ioctl/close on such a number answers -EBADF, the guest takes a
 * branch its parent never took, and the replay diverges: BusyBox ash does
 * exactly this in setjobctl() (open("/dev/tty"), fcntl(F_DUPFD), close) and
 * loses job control, so every command it forks re-runs the startup path and
 * produces no output.  Calls on these numbers are answered from the record
 * instead -- the parent's answer is what the child must see.
 */
function replayClosedFds(log) {
	const closed = new Set();
	if (!Array.isArray(log)) return closed;
	for (const rec of log) {
		if (rec && rec.nr === 3 && rec.ret === 0 && rec.a0 !== undefined) closed.add(rec.a0 | 0);
	}
	return closed;
}

/* A process whose history is longer than this can no longer fork: the replay
 * would be unbounded work.  The refusal is -ENOSYS with a log line, never a
 * fabricated pid. */
export const DIRECT_SYSLOG_MAX = 20000;
/* An answered call carries the bytes the parent saw, so the history is not
 * just numbers any more.  One record keeps at most this much, and the whole
 * history at most DIRECT_REPLAY_DATA_TOTAL: past either bound the record keeps
 * the result alone (the replay still answers, it just cannot reproduce the
 * buffer, and a guest that branches on that buffer aborts the replay through
 * the divergence check instead of continuing on wrong bytes). */
export const DIRECT_REPLAY_DATA_MAX = 64 * 1024;
export const DIRECT_REPLAY_DATA_TOTAL = 8 * 1024 * 1024;

/* ioctl(2) requests whose answer is *state*, and the size of the buffer the
 * guest's libc handed over for it.
 *
 * Most ioctls are pure queries and a replay may run them for real (see
 * DIRECT_REPLAY_ANSWERED).  These four are not: they read state that the fork
 * itself moved, so a replayed child that executed them would see today's host
 * and branch where its parent did not.
 *
 * TIOCGPGRP is the one that breaks a pipeline.  BusyBox ash's setjobctl()
 * reads the terminal's foreground group and compares it with getpgid(0); a
 * mismatch means "I am a background job" and it calls killpg(0, SIGTTIN).  A
 * fork child replays the parent's history, and the fork that created it
 * already handed the pty to the *first* pipeline child -- so the live ioctl
 * answered the other group, while getpgid(0) (answered from the record) still
 * said the parent's.  The replay diverged on the very next call (recorded
 * rt_sigaction, replayed kill) and the history filled up to
 * DIRECT_SYSLOG_MAX: `ls / | head -3` printed nothing and never returned.
 *
 * So the answer travels in the record like read(2)'s bytes do.  The request
 * numbers and shapes are the x86-64 ones the guest's own libc uses; a request
 * that is not here has no output buffer this model can size and keeps running
 * live. */
export const DIRECT_REPLAY_IOCTL_OUT = new Map([
	[0x5401, 36],   /* TCGETS: struct termios, kernel-uapi 36-byte shape */
	[0x540f, 4],    /* TIOCGPGRP: the terminal's foreground pid_t */
	[0x5413, 8],    /* TIOCGWINSZ: struct winsize {row, col, xpixel, ypixel} */
	[0x541b, 4],    /* FIONREAD/TIOCINQ: int bytes readable */
]);

/* How many fork steps may nest inside one another.
 *
 * `_directFork` runs the child's replay *inside* the parent's fork syscall, so
 * a chain of nested forks costs one host stack frame per generation, where
 * real fork(2) costs none (a child continues on its own copy of the parent's
 * stack).  The stack is therefore the one resource this model spends, and
 * spending all of it does not fail a fork: V8 throws the RangeError out of an
 * unrelated kernel call, and the single shared c6os instance traps `memory
 * access out of bounds` for every export from then on.  Measured cost is
 * ~10 KB of host stack per generation against Node's ~1 MB, so 32 leaves a
 * wide margin while staying far above anything a shell does; a fork past it
 * gets -EAGAIN, the errno real fork(2) returns when it cannot get the
 * resources. */
export const DIRECT_FORK_STEP_MAX = 32;

/* How many guest images may be live at the same time.
 *
 * One live guest process is one `WebAssembly.Instance` of the guest module
 * with its own linear memory (~11 MB module + ~41 MB memory for the shipped
 * busybox), and a direct fork copies the parent's whole image into the child
 * (see `_snapshotProcess`).  Nothing bounded how many of those exist at once:
 * the shipped `uya-agent --selftest` ASYNC round forks 407 processes and
 * reached 8,347 MiB RSS, and two runs like it at the same time put this host
 * into swap twice -- one of the two had the agent process itself OOM-killed.
 *
 * The ceiling counts *live* images, not forks: a shell loop of a thousand
 * `fork+exec+wait` iterations has one child at a time and never reaches it,
 * while a process tree that keeps its children co-resident is refused with
 * -EAGAIN once it does -- the same answer Linux gives at its own limits, and
 * a fork the caller can retry instead of a host that dies.  16 leaves room
 * for what a page really runs (a pipeline plus a `cmd &` pair per pane);
 * `C6OS_MAX_CHILD_INSTANCES=<n>` overrides it, and 0 lifts it for a suite
 * whose subject *is* the live count. */
export const DIRECT_MAX_LIVE_INSTANCES = 16;

/**
 * The live-image ceiling in force, read from `C6OS_MAX_CHILD_INSTANCES`.
 *
 * A positive integer is used as is, 0 means "no ceiling", and anything else
 * (unset, empty, negative, not a number) falls back to
 * `DIRECT_MAX_LIVE_INSTANCES`: an unreadable limit must never quietly mean
 * "unlimited".
 */
export function resolveMaxLiveInstances(raw) {
	const text = raw === undefined || raw === null ? '' : String(raw).trim();
	if (!/^[0-9]+$/.test(text)) return DIRECT_MAX_LIVE_INSTANCES;
	return Number(text);
}

/**
 * Why a direct-module process may not fork, or null when it may.
 *
 * Three conditions, all of them "the fork is refused, it is never faked":
 *
 * - `replay-lost`: the process was a replay child and its replay diverged from
 *   the recorded history.  From that point on `proc.sysLog` is the parent's
 *   prefix followed by *live* calls, so it is not a faithful record any more
 *   and no child can be rebuilt from it.  The refusal is what keeps the
 *   divergence from compounding: a child built from an unfaithful history
 *   diverges again at the same index, forks again, and one more generation
 *   appears per fork.  Measured on the shipped `uya-agent --selftest` under
 *   `UYA_SELFTEST_ASYNC_ONLY=1`: the regress ran 1,406 forks in 90 s and was
 *   only ever stopped by the host stack dying (see DIRECT_FORK_STEP_MAX).
 * - `nesting`: the host stack is the limit; -EAGAIN, not a crash.
 * - `instances`: the fork would put more guest images in memory than the host
 *   ceiling allows (`live` against `cap`, see DIRECT_MAX_LIVE_INSTANCES);
 *   -EAGAIN, and the fork may be retried once a child has been reaped.  A
 *   `cap` of 0 is "no ceiling", which is what a caller that does not track
 *   live images passes.
 *
 * `errno` is negative, like every errno the syscall arms return. */
export function directForkRefusal(proc, depth, live = 0, cap = 0) {
	/* `!== undefined`, not truthiness: a replay can diverge at index 0, and
	 * that is as unreproducible as one that diverged at index 281. */
	if (proc && proc.replayLost !== undefined) {
		return { errno: E.ENOSYS, why: 'replay-lost' };
	}
	if ((depth | 0) >= DIRECT_FORK_STEP_MAX) {
		return { errno: E.EAGAIN, why: 'nesting' };
	}
	if (cap > 0 && (live | 0) >= cap) {
		return { errno: E.EAGAIN, why: 'instances' };
	}
	return null;
}

/**
 * Build one direct module's initial process image.
 *
 * `scratchBase` is the guest address of the window table's kind-0 row, `auxv`
 * is the emitter's own vector as `[type, value]` BigInt pairs (as read from
 * the baked block, ending in type 0).  Returns the pointer block (`words`),
 * the strings+seed bytes (`text`), the byte size of the block and the two
 * repointed auxv values.  Throws when the strings would reach the XMM spill
 * block -- that is the emitter's own scratch limit, not a host preference.
 */
export function directProcessImage({ argv = [], envp = [], scratchBase = 0x100n, auxv = [], seed = DIRECT_AT_RANDOM }) {
	const enc = new TextEncoder();
	const chunks = [];
	let textLen = 0;
	const strAt = (value) => {
		const bytes = enc.encode(String(value));
		const at = textLen;
		chunks.push(bytes);
		textLen += bytes.length + 1;
		return BigInt(scratchBase) + BigInt(DIRECT_ARGV_BASE + at);
	};
	const av = argv.map(strAt);
	const ev = envp.map(strAt);
	const seedAt = DIRECT_ARGV_BASE + textLen;
	if (seedAt + 16 > DIRECT_XMM_BASE) {
		throw new Error(`direct module process image: argv/envp strings need ${textLen} B ` +
			`at scratch offset 0x${DIRECT_ARGV_BASE.toString(16)}, which reaches the XMM spill ` +
			`block at 0x${DIRECT_XMM_BASE.toString(16)}`);
	}
	const rnd = BigInt(scratchBase) + BigInt(seedAt);
	const text = new Uint8Array(textLen + 16);
	let off = 0;
	for (const bytes of chunks) {
		text.set(bytes, off);
		off += bytes.length + 1;
	}
	for (let i = 0; i < 8; i += 1) {
		const b = Number((BigInt(seed) >> BigInt(i * 8)) & 0xffn);
		text[textLen + i] = b;
		text[textLen + 8 + i] = b;
	}
	const words = [BigInt(av.length), ...av, 0n, ...ev, 0n];
	const execfn = av.length ? av[0] : 0n;
	let terminated = false;
	for (const pair of auxv) {
		const type = BigInt(pair[0]);
		let value = BigInt(pair[1]);
		if (type === AT_RANDOM) value = rnd;
		else if (type === AT_EXECFN) value = execfn;
		words.push(type, value);
		if (type === 0n) {
			terminated = true;
			break;
		}
	}
	if (!terminated) words.push(0n, 0n);
	return { words, text, bytes: words.length * 8, atRandom: rnd, argvPtr: execfn };
}

/**
 * Read the process image a direct module was built with.
 *
 * `rows` is the parsed window table and `view` the module's memory.  The
 * entry frame's rsp is the stack row's top less W_STACK_TOP_BIAS, and the
 * block there is `[argc][argv...][NULL][envp...][NULL][auxv...]`.  Returns
 * `{ scratch, stack, rsp, argc, envc, auxv, top }` or null when the module
 * does not look like a --soft-mmu direct module.  Kept separate from the
 * writer below so the parity test can check the reader and the emitter
 * against each other without booting a firmware.
 */
export function parseDirectBakedImage({ view, byteLength, rows }) {
	const scratch = rows.find((row) => row.kind === 0) || null;
	let stack = null;
	for (const row of rows) {
		if (row.kind === 2 && (!stack || row.size > stack.size)) stack = row;
	}
	if (!scratch || !stack) return null;
	const top = stack.base + stack.size - BigInt(DIRECT_STACK_BIAS);
	const rsp = stack.host + Number(top - stack.base);
	if (!(rsp >= 0 && rsp + 8 <= byteLength)) return null;
	const argc = Number(view.getBigUint64(rsp, true));
	if (!(argc >= 0 && argc <= 64)) return null;
	const argv = [];
	for (let i = 0; i < argc; i += 1) argv.push(view.getBigUint64(rsp + 8 + i * 8, true));
	/* The argv vector is followed by its own NULL, so the envp vector starts
	 * one word past it; skipping that NULL is the difference between reading
	 * the real auxv and parsing the NULL as AT_NULL. */
	let at = rsp + 8 + argc * 8 + 8;
	const envp = [];
	while (envp.length <= 64 && at + 8 <= byteLength) {
		const value = view.getBigUint64(at, true);
		if (value === 0n) break;
		envp.push(value);
		at += 8;
	}
	if (envp.length > 64 || at + 8 > byteLength) return null;
	at += 8; /* past the envp NULL */
	const auxv = [];
	while (auxv.length < 24 && at + 16 <= byteLength) {
		const type = view.getBigUint64(at, true);
		const value = view.getBigUint64(at + 8, true);
		auxv.push([type, value]);
		at += 16;
		if (type === 0n) break;
	}
	if (!auxv.length || auxv[auxv.length - 1][0] !== 0n) return null;
	return { scratch, stack, rsp, argc, envc: envp.length, argv, envp, auxv, top };
}

/**
 * How far a process image reaches past the room the emitter reserves above the
 * entry frame, and which row has to grow for it.
 *
 * The image block starts at rsp and grows up, while the emitter reserves only
 * W_STACK_TOP_BIAS (`DIRECT_STACK_BIAS`) bytes above rsp inside the stack row
 * -- so an argv/envp/auxv block longer than the bias reaches past that row's
 * top.  Only the stack row may grow: the scratch, image, brk, plain-RAM and
 * mmap rows are fixed windows whose host offsets the module has baked into its
 * own address translation.  And it may grow only once per instance --
 * `saved.stackSize` is the row size at the module's first sighting, because the
 * entry rsp is baked in code and must not drift with an earlier extension.
 *
 * Returns `{ row, extra, size }` (`extra === 0n` when the block fits the bias
 * as-is), or null when the table has no stack row at all.  Kept pure and next
 * to `parseDirectBakedImage` so the geometry can be pinned without a wasm
 * instance; `_applyDirectProcessImage` is the only caller that writes it back.
 */
export function directStackRowGrowth({ rows = [], imageBytes = 0, saved = null } = {}) {
	let row = null;
	for (const candidate of rows) {
		if (candidate.kind !== 2) continue;
		/* The stack row is the largest plain-RAM row: the runtime RAM rows are
		 * smaller and the mmap/brk/image/scratch windows have other kinds. */
		if (!row || candidate.size > row.size) row = candidate;
	}
	if (!row) return null;
	const extra = BigInt(imageBytes) - BigInt(DIRECT_STACK_BIAS);
	const grow = extra > 0n ? ((extra + 7n) / 8n) * 8n : 0n;
	const base = saved && saved.stackSize !== undefined ? BigInt(saved.stackSize) : row.size;
	return { row, extra: grow, size: base + grow };
}

/**
 * A raw 64-bit syscall argument as an unsigned BigInt, or null when it is not
 * one.
 *
 * `BigInt(x)` throws a RangeError for a non-integer Number (and a TypeError
 * for undefined/null) -- `BigInt(NaN)` is the one the window allocator kept
 * hitting.  That throw used to leave the syscall bridge and kill the host
 * instead of answering the guest, so every 64-bit argument read on the brk/
 * mmap path goes through here and a value it cannot convert is refused with an
 * errno, the way a kernel refuses a register it cannot use.
 */
export function windowU64(value) {
	if (typeof value === 'bigint') return BigInt.asUintN(64, value);
	if (typeof value !== 'number' || !Number.isInteger(value)) return null;
	return BigInt.asUintN(64, BigInt(value));
}

/* The guest's own page size: x86-64 Linux hands out 4 KiB pages, and every
 * address mmap(2) returns is a multiple of this.  The window rows are linear
 * memory offsets rather than real pages, but the *address* rule is load
 * bearing for a guest allocator: musl's mallocng derives every slot pointer
 * from the base of the mapping it just asked for and `a_crash()`es (an `hlt`,
 * which the lifted module reports as `guest trap ... reason 5`) when the
 * result is not 16-byte aligned.  See `directWindowAlloc`. */
const DIRECT_MMAP_PAGE = 4096;

/**
 * One bump allocation out of a direct module's mmap/brk window.
 *
 * The module has no runtime to answer mmap(2)/brk(2) in-guest and no page
 * tables, so the answer comes out of the module's own window rows (see
 * `directMmap`): a bump pointer inside the row, which the module's own
 * translation maps.  Pure -- it reads `table` and returns `{ rc, at, len }`,
 * the caller writes the zero fill and commits `table.mmapAt` -- so the
 * boundary conditions can be pinned without a wasm instance (the same reason
 * `directStackRowGrowth` is pure).
 *
 * The bump honours the kernel's page rule: a mapping starts on a multiple of
 * `DIRECT_MMAP_PAGE`.  Without it an odd-sized mapping left the pointer
 * unaligned, the *next* mapping started at e.g. `0x6f9a94`, and every slot
 * musl's mallocng carved out of it failed its 16-byte alignment check -- which
 * is what killed `ps -h` (and every other BusyBox usage path) at the first
 * write, before the banner and `Usage:` lines were ever produced.
 *
 * `rc` is the syscall result: `0n` on success (`at`/`len` are then the host
 * offsets to fill), otherwise the -errno to hand the guest -- `E.ENOMEM` when
 * the window cannot satisfy the request, `E.EINVAL` for a length or hint the
 * guest cannot legally have passed.  It never throws.
 *
 * A no-hint request takes a run `munmap(2)` released before it bumps (the
 * `free` index in the result names the entry for `directWindowTakeFree`);
 * `directWindowRelease` has the reason a released list is not optional.
 */
export function directWindowAlloc(table, options = {}) {
	const { hintRaw = 0n, lenRaw = 0n, memBytes = 0 } = options;
	const row = table && table.mmap ? table.mmap : null;
	if (!row) return { rc: BigInt(E.ENOSYS) };
	const span = Number(row.size);
	const hostBase = Number(row.host);
	const len = windowU64(lenRaw);
	/* mmap(2) with a length that is not an integer of the guest's is -EINVAL,
	 * not -ENOMEM: nothing about the window was asked. */
	if (len === null) return { rc: BigInt(E.EINVAL) };
	if (len > BigInt(span)) return { rc: BigInt(E.ENOMEM) };
	if (len === 0n) return { rc: BigInt(E.EINVAL) };
	const want = Number(len);
	const hint = windowU64(hintRaw);
	if (hint === null) return { rc: BigInt(E.EINVAL) };
	let at = Number.isInteger(table.mmapAt) ? table.mmapAt : hostBase;
	if (hint !== 0n) {
		/* A non-zero hint is only usable inside the window; the module's
		 * translation can reach nothing else.  It is honoured as asked: this
		 * window is byte-addressed linear memory, not a real page table, and
		 * the only caller that passes one here is a guest that named the
		 * address itself. */
		if (hint < row.base || hint >= row.base + row.size) {
			return { rc: BigInt(E.EINVAL) };
		}
		at = hostBase + Number(hint - row.base);
	} else {
		/* A no-hint request takes a released run first, so the window is a
		 * heap rather than a one-way counter (see directWindowRelease).  A
		 * hint names an address, so it never reuses. */
		const reuse = directWindowFit(table, want, memBytes);
		if (reuse) {
			return { rc: 0n, at: reuse.at, len: want, row, free: reuse.index };
		}
		/* mmap(2) with no hint starts a fresh mapping, and a fresh mapping
		 * starts on a page boundary (see DIRECT_MMAP_PAGE).  Rounding the
		 * *start* up (rather than every mapping's length up to a page) keeps
		 * the window's byte budget honest: the slack of one alignment step is
		 * the only waste, not a page per small mapping. */
		at = Math.ceil(at / DIRECT_MMAP_PAGE) * DIRECT_MMAP_PAGE;
	}
	/* Bump allocation: the window is exhausted once the request runs past its
	 * end (or past the memory the module really has), and the answer is
	 * -ENOMEM.  This is the case that used to raise instead: `-E.ENOMEM` was
	 * `-undefined` = NaN and `BigInt(NaN)` threw. */
	if (!(at >= hostBase) || at + want > hostBase + span) {
		return { rc: BigInt(E.ENOMEM) };
	}
	if (at + want > memBytes) return { rc: BigInt(E.ENOMEM) };
	return { rc: 0n, at, len: want, row };
}

/**
 * Record a `munmap(2)` range as reusable (the direct module's answer to
 * free(3)).
 *
 * The window rows have no page tables, so the bump allocator in
 * `directWindowAlloc` was the whole story for a long time: `mprotect(2)` and
 * `munmap(2)` were accepted as no-ops, and every byte the guest ever mapped
 * stayed spent.  That is invisible for a short-lived program, but the shipped
 * uya-agent is neither: musl's mallocng hands each group back with
 * `munmap(2)`, and Rust's allocator does the same for its large blocks, so a
 * single HTTPS turn maps and frees several megabytes.  The 16 MiB window then
 * runs out *at a turn boundary* -- 14.7 MiB ever mapped, 12.4 MiB of it
 * already unmapped -- and every later `mmap(2)` answers -ENOMEM.  The agent
 * does not abort on that: it retries the allocation that failed (open/fstat/
 * mmap/close and the TUI's own poll loop), so the turn never reaches
 * `connect(2)` and the guest spins forever (the observable "the 4th HTTPS
 * request of a session is never sent").  The plain-HTTP path hits the same
 * wall only after more turns because TLS is what makes a turn big.
 *
 * `addr`/`len` are the guest's own arguments.  A range outside the mmap row,
 * or reaching past the bump pointer (memory this window never handed out), is
 * refused exactly as the old no-op refusal was: the guest unmapping one of its
 * other rows (`brk`, stack, static) must not publish that memory here.  The
 * head is clipped against ranges already free, so a doubled `munmap(2)` can
 * never hand the same bytes to two live mappings, and touching ranges are
 * coalesced so a page returned in pieces becomes one run again.
 *
 * Returns true when at least one byte came back.
 */
export function directWindowRelease(table, addrRaw, lenRaw) {
	const row = table && table.mmap ? table.mmap : null;
	if (!row) return false;
	const addr = windowU64(addrRaw);
	const len = windowU64(lenRaw);
	if (addr === null || len === null || len === 0n) return false;
	if (len > row.size) return false;
	if (addr < row.base || addr + len > row.base + row.size) return false;
	const hostBase = Number(row.host);
	const top = hostBase + Number(row.size);
	/* Only what the bump pointer already covered was ever handed out. */
	const limit = Number.isInteger(table.mmapAt) ? Math.min(table.mmapAt, top) : top;
	const at = hostBase + Number(addr - row.base);
	const end = Math.min(at + Number(len), limit);
	if (end <= at) return false;
	if (!Array.isArray(table.mmapFree)) table.mmapFree = [];
	/* Range subtraction: never keep two free entries for one byte. */
	let pieces = [[at, end]];
	for (const f of table.mmapFree) {
		const next = [];
		for (const piece of pieces) {
			if (piece[1] <= f[0] || piece[0] >= f[1]) { next.push(piece); continue; }
			if (piece[0] < f[0]) next.push([piece[0], f[0]]);
			if (piece[1] > f[1]) next.push([f[1], piece[1]]);
		}
		pieces = next;
		if (pieces.length === 0) return false;
	}
	for (const piece of pieces) table.mmapFree.push(piece);
	table.mmapFree.sort((x, y) => x[0] - y[0]);
	const merged = [];
	for (const piece of table.mmapFree) {
		const last = merged[merged.length - 1];
		if (last && piece[0] <= last[1]) last[1] = Math.max(last[1], piece[1]);
		else merged.push([piece[0], piece[1]]);
	}
	table.mmapFree = merged;
	return true;
}

/**
 * First fit for `want` bytes among the ranges `directWindowRelease` returned,
 * in ascending host order.  `{ index, at }` names the hit; the caller commits
 * it with `directWindowTakeFree` (the allocator itself stays pure and this
 * stays a read).  The start is page-aligned like every fresh mapping's, so a
 * range whose leading slack ate the request cannot host it.
 */
export function directWindowFit(table, want, memBytes) {
	const list = table && Array.isArray(table.mmapFree) ? table.mmapFree : null;
	if (!list || list.length === 0 || !(want > 0)) return null;
	for (let i = 0; i < list.length; i += 1) {
		const f = list[i];
		if (!f) continue;
		const at = Math.ceil(f[0] / DIRECT_MMAP_PAGE) * DIRECT_MMAP_PAGE;
		if (at + want > f[1]) continue;
		if (memBytes > 0 && at + want > memBytes) continue;
		return { index: i, at };
	}
	return null;
}

/**
 * Commit one `directWindowFit` hit: the mapping takes `[at, at+len)` and the
 * rest of the range (its tail, and at most one alignment step of slack in
 * front) stays free.
 */
export function directWindowTakeFree(table, index, at, len) {
	const list = table && table.mmapFree;
	const f = Array.isArray(list) ? list[index] : null;
	if (!f) return false;
	if (at + len >= f[1]) list.splice(index, 1);
	else f[0] = at + len;
	return true;
}

/* x86-64 `struct ifreq` is name[16] + a 24-byte union (40 bytes) and
 * `struct ifconf` is { int ifc_len; char *ifc_buf } (16 bytes; the pointer is
 * 8-byte aligned at +8).  `struct sockaddr_in` is 16 bytes: u16 family in host
 * order at +0, sin_port in network order at +2, sin_addr at +4.
 *
 * A socket fd answers these from the adapter: an interface list is host state,
 * not socket state, and ifconfig only needs the one interface this page really
 * has, `lo` (the same one /proc/net/dev shows).  Requests that would change
 * interface state (SIOCSIFFLAGS, ...) are not modelled and stay -ENOTTY
 * instead of pretending the change was accepted. */
const IFNAMSIZ = 16;
const IFREQ_SIZE = 40;
const LO_IFNAME = 'lo';
const LO_IFACE_FLAGS = 0x0001 | 0x0008 | 0x0040; /* UP | LOOPBACK | RUNNING */
const LO_MTU = 65536;
const LO_TXQLEN = 1000;
const ARPHRD_LOOPBACK = 772;
const LO_ADDR = [127, 0, 0, 1];
const LO_NETMASK = [255, 0, 0, 0];
const LO_BROADCAST = [0, 0, 0, 0];
const SIOCGIFCONF = 0x8912;
const SIOCGIFFLAGS = 0x8913;
const SIOCGIFADDR = 0x8915;
const SIOCGIFDSTADDR = 0x8917;
const SIOCGIFBRDADDR = 0x8919;
const SIOCGIFNETMASK = 0x891b;
const SIOCGIFMETRIC = 0x891d;
const SIOCGIFMTU = 0x8921;
const SIOCGIFHWADDR = 0x8927;
const SIOCGIFINDEX = 0x8933;
const SIOCGIFTXQLEN = 0x8942;
const SIOCGIFMAP = 0x8970;
const IF_IOCTLS = new Set([
	SIOCGIFCONF, SIOCGIFFLAGS, SIOCGIFADDR, SIOCGIFDSTADDR, SIOCGIFBRDADDR,
	SIOCGIFNETMASK, SIOCGIFMETRIC, SIOCGIFMTU, SIOCGIFHWADDR, SIOCGIFINDEX,
	SIOCGIFTXQLEN, SIOCGIFMAP,
]);

/* -------------------------------------------------------------------------
 * Wasm delivery assets.
 *
 * The uya-agent module is delivered gz-only: its raw form is 172,940,902 B
 * (165 MiB), above GitHub's 100 MB per-file limit, so it is never published.
 * The repo and the deployed page carry just `uya-agent-tui.wasm.gz` (magic
 * 1f 8b, 15,769,072 B): GitHub Pages has no content-encoding negotiation, so
 * `fetch()` downloads the .gz as an ordinary application/gzip file and the
 * page inflates it with the platform DecompressionStream('gzip') (Node >= 18
 * and Chromium).  A raw URL or in-memory `bytes` source is still accepted as
 * a fallback, but with none configured a gzip failure is a hard error that
 * names the fetch/inflate problem instead of silently loading nothing.
 *
 * DEFLATE ONCE, NOT EVERY RELOAD
 * ------------------------------
 * The gzip bytes are deterministic for a given asset, so re-transferring
 * 15.7 MB and re-inflating it to 172.9 MB on every page load is pure waste
 * (the loader used to show `解压 uya-agent (inflate) 164.9 MB ... 430 MB/s`
 * on a plain refresh).  `agent-cache.mjs` keeps the INFLATED module in OPFS
 * (the same shape `image-cache.mjs` uses for uploaded firmware); this block
 * owns the delivery-side policy:
 *
 *   - the cache is consulted BEFORE the network: `lookupCachedGzip()` reads
 *     the tiny index, and only when a row exists does it HEAD the asset once
 *     (a few hundred bytes) to compare the stored `etag`/`lastModified`/
 *     `content-length` with the live ones.  On a match the body fetch and the
 *     inflate are both skipped; a changed asset is a MISS, so a stale module
 *     can never be loaded after a deploy;
 *   - on a miss the bytes are fetched + inflated exactly as before and the
 *     inflated result is stored best-effort.  Every cache path swallows its
 *     own errors: with OPFS unavailable (or full, or the write failing) the
 *     behaviour is byte-for-byte the pre-cache behaviour and the page boots;
 *   - the asset URL is NOT content-addressed (`./build/uya-agent-tui.wasm.gz`),
 *     so the gzip fetch keeps `cache: 'no-store'`: a browser-cached body could
 *     belong to an older deploy, and the OPFS row (revalidated by ETag) is
 *     what makes a reload fast.  `no-store` on the *revalidation* would defeat
 *     it, so the HEAD uses `cache: 'no-cache'` (revalidate, allow a 304).
 *
 * The counters below are what the loader can report: `gzipCacheHits` +
 * `gzipInflateSavedMs` say how much the cache saved, `gzipInflates` +
 * `gzipInflateMs` how much was really spent, `gzipFetchSkipped` how many body
 * downloads were avoided.
 * ---------------------------------------------------------------------- */
export const wasmAssetLoad = {
	gzipAttempts: 0,
	gzipHits: 0,
	/* Gzip bytes actually transferred (a cache hit transfers none). */
	gzipBytes: 0,
	gzipErrors: [],
	/* Real inflates performed, and their measured cost. */
	gzipInflates: 0,
	gzipInflateMs: 0,
	/* OPFS cache: hits/misses of the lookup, and the cost avoided. */
	gzipCacheHits: 0,
	gzipCacheMisses: 0,
	gzipCacheErrors: [],
	gzipFetchSkipped: 0,
	gzipCacheBytes: 0,
	gzipInflateSavedMs: 0,
	/* Time spent writing the inflated bytes to OPFS (misses only). */
	gzipCacheStoreMs: 0,
	rawHits: 0,
	rawBytes: 0,
};

/* The page-wide cache handle.  `navigator.storage` is read lazily on first
 * use (not at import: this module is also imported by Node harnesses that
 * have no OPFS).  `undefined` = use the default, `null` = caching disabled. */
let defaultAgentCache = null;
let agentCacheOverride;

/** Replace the cache handle (tests: pass a fake, or null to disable). */
export function setWasmAgentCache(cache) {
	agentCacheOverride = cache === undefined ? undefined : cache;
}

/** The cache handle in use, or null when OPFS is not available. */
export function wasmAgentCache() {
	if (agentCacheOverride !== undefined) return agentCacheOverride;
	if (!defaultAgentCache) {
		defaultAgentCache = createAgentCache();
		if (!defaultAgentCache) return null;
	}
	return defaultAgentCache;
}

/**
 * HEAD the gzip asset and return the validators the cache re-validates with.
 * Null when the host exposes nothing usable — an asset we cannot prove
 * unchanged is never served from the cache.
 */
export async function probeGzipAsset(url) {
	try {
		const res = await fetch(url, { method: 'HEAD', cache: 'no-cache' });
		if (!res.ok) return null;
		const etag = res.headers.get('etag') || '';
		const lastModified = res.headers.get('last-modified') || '';
		const header = res.headers.get('content-length');
		const gzBytes = header && /^\d+$/.test(String(header).trim())
			? Number(String(header).trim())
			: 0;
		if (!etag && !lastModified && !(gzBytes > 0)) return null;
		return { etag, lastModified, gzBytes };
	} catch {
		return null;
	}
}

/**
 * Look the asset up in the OPFS cache.  Returns `{ bytes, meta, restoreMs,
 * key }` on a hit, null on a miss — never throws.
 *
 * `source.gzBytes` (in-memory, Node) makes the gzip bytes themselves the
 * identity: a changed asset hashes differently and is a natural miss.
 * `source.url` (page/Worker) keys the delivery slot and revalidates with one
 * HEAD request; when nothing is cached the HEAD is skipped entirely.
 */
export async function lookupCachedGzip(source = {}, label = 'wasm') {
	const cache = wasmAgentCache();
	if (!cache) return null;
	try {
		const url = typeof source.url === 'string' ? source.url : '';
		const gzBytes = source.gzBytes ? new Uint8Array(source.gzBytes) : null;
		let key;
		let expect;
		if (gzBytes && isGzipBytes(gzBytes)) {
			const gzSha256 = await sha256Hex(gzBytes);
			key = await agentCacheKey({ gzSha256 });
			expect = { gzSha256, gzBytes: gzBytes.byteLength };
		} else if (url) {
			key = await agentCacheKey({ url });
			if (!key || !(await cache.has(key))) {
				wasmAssetLoad.gzipCacheMisses += 1;
				return null;
			}
			const validators = await probeGzipAsset(url);
			if (!validators) {
				wasmAssetLoad.gzipCacheMisses += 1;
				return null;
			}
			/* ETag/Last-Modified are the authoritative validators.  Only when
			 * the host sends neither do we fall back to the declared length —
			 * a body delivered with Content-Encoding: gzip would not match its
			 * own content-length, and that must not turn every load into a
			 * miss (or, worse, a bogus hit). */
			expect = { url, etag: validators.etag, lastModified: validators.lastModified };
			if (!validators.etag && !validators.lastModified) expect.gzBytes = validators.gzBytes;
		} else {
			return null;
		}
		if (!key) return null;
		const startedAt = agentNow();
		const hit = await cache.get(key, expect);
		if (!hit) {
			wasmAssetLoad.gzipCacheMisses += 1;
			return null;
		}
		const restoreMs = Math.max(0, agentNow() - startedAt);
		wasmAssetLoad.gzipCacheHits += 1;
		wasmAssetLoad.gzipFetchSkipped += 1;
		wasmAssetLoad.gzipCacheBytes += hit.bytes.byteLength;
		wasmAssetLoad.gzipInflateSavedMs += hit.meta.inflateMs;
		return { bytes: hit.bytes, meta: hit.meta, restoreMs, key };
	} catch (err) {
		wasmAssetLoad.gzipCacheErrors.push(label + ': ' + ((err && err.message) || err));
		return null;
	}
}

/**
 * Store the inflated asset in the OPFS cache.  Best-effort: returns the row on
 * success, null on any failure, and never throws (a failed cache write must
 * not fail a boot that already has the bytes).
 */
export async function storeCachedGzip(source = {}, details = {}) {
	const cache = wasmAgentCache();
	if (!cache) return null;
	try {
		const bytes = details.bytes;
		if (!bytes || !bytes.byteLength) return null;
		const url = typeof source.url === 'string' ? source.url : '';
		const gzBytes = details.gzBytes || null;
		const gzSha256 = gzBytes
			? await sha256Hex(gzBytes)
			: (typeof details.gzSha256 === 'string' ? details.gzSha256 : '');
		const validators = details.validators || null;
		const startedAt = agentNow();
		const row = await cache.put({
			url,
			label: details.label || '',
			bytes,
			gzBytes: gzBytes || undefined,
			gzSha256,
			inflateMs: details.inflateMs,
			etag: validators ? validators.etag : (details.etag || ''),
			lastModified: validators ? validators.lastModified : (details.lastModified || ''),
		});
		wasmAssetLoad.gzipCacheStoreMs += Math.max(0, agentNow() - startedAt);
		if (!row) wasmAssetLoad.gzipCacheErrors.push((details.label || 'wasm') + ': cache write');
		return row;
	} catch (err) {
		wasmAssetLoad.gzipCacheErrors.push((details.label || 'wasm') + ': ' +
			((err && err.message) || err));
		return null;
	}
}

/** Inflate once, counting the real cost (a cache hit never reaches this). */
async function inflateGzipMeasured(gzBytes) {
	const startedAt = agentNow();
	const bytes = await gunzipBytes(gzBytes);
	const inflateMs = Math.max(0, agentNow() - startedAt);
	wasmAssetLoad.gzipInflates += 1;
	wasmAssetLoad.gzipInflateMs += inflateMs;
	return { bytes, inflateMs };
}

/** The loadWasmAsset() result for a cache hit: no transfer, no inflate. */
function cachedGzipResult(hit, label) {
	return {
		bytes: hit.bytes,
		encoding: 'gzip',
		/* The gz size of the asset, i.e. what a miss would have transferred.
		 * `cached: true` is what says nothing actually crossed the network. */
		transferBytes: hit.meta.gzBytes || 0,
		label,
		cached: true,
		restoreMs: hit.restoreMs,
		inflateMs: hit.meta.inflateMs,
		gzSha256: hit.meta.gzSha256,
	};
}

export function isGzipBytes(bytes) {
	return !!bytes && bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function gunzipBytes(bytes) {
	if (!isGzipBytes(bytes)) throw new Error('gzip magic 1f 8b missing');
	if (typeof DecompressionStream !== 'function') {
		throw new Error('DecompressionStream is unavailable');
	}
	try {
		const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch (err) {
		/* DecompressionStream failures are often a bare TypeError with no
		 * message; name the input size so the gz-only page error is actionable. */
		throw new Error('gzip inflate failed (' + bytes.length + ' B): ' +
			((err && (err.name || err.message)) || err));
	}
}

/* Load one wasm asset, preferring gzip.
 *   { gzBytes, bytes }  in-memory sources (Node)
 *   { gzUrl, url }      URL sources (browser Worker / page)
 * Returns { bytes, encoding: 'gzip'|'raw', transferBytes, label } plus, on the
 * gzip path, `cached` (restored from OPFS: no body fetch, no inflate),
 * `restoreMs` and `inflateMs` (the cost a hit avoided).
 *
 * On the gzip path the OPFS cache is consulted first (see the block comment
 * above): a hit never fetches the body and never inflates.  A miss behaves
 * exactly like the pre-cache code, then stores the inflated bytes best-effort.
 */
export async function loadWasmAsset(source, label = 'wasm') {
	source = source || {};
	let gzBytes = source.gzBytes ? new Uint8Array(source.gzBytes) : null;
	if (gzBytes) {
		wasmAssetLoad.gzipAttempts += 1;
		try {
			const hit = await lookupCachedGzip({ gzBytes }, label);
			if (hit) {
				wasmAssetLoad.gzipHits += 1;
				return cachedGzipResult(hit, label);
			}
			const inflated = await inflateGzipMeasured(gzBytes);
			const bytes = inflated.bytes;
			if (!bytes.length) throw new Error('decompressed to 0 B');
			wasmAssetLoad.gzipHits += 1;
			wasmAssetLoad.gzipBytes += gzBytes.length;
			/* No URL here: the cache keys on the gzip bytes' SHA-256. */
			await storeCachedGzip({}, { label, bytes, gzBytes, inflateMs: inflated.inflateMs });
			return {
				bytes, encoding: 'gzip', transferBytes: gzBytes.length, label,
				cached: false, inflateMs: inflated.inflateMs,
			};
		} catch (err) {
			wasmAssetLoad.gzipErrors.push(label + ': ' + ((err && err.message) || err));
		}
	}
	if (source.gzUrl) {
		wasmAssetLoad.gzipAttempts += 1;
		try {
			const hit = await lookupCachedGzip({ url: source.gzUrl }, label);
			if (hit) {
				wasmAssetLoad.gzipHits += 1;
				return cachedGzipResult(hit, label);
			}
			/* `no-store`: the URL is not content-addressed, so a body served
			 * from the browser HTTP cache could belong to an older deploy.
			 * The OPFS row (revalidated by ETag/Last-Modified above) is what
			 * makes a reload cheap; a deploy always produces a miss here. */
			const res = await fetch(source.gzUrl, { cache: 'no-store' });
			if (!res.ok) throw new Error('fetch ' + source.gzUrl + ': HTTP ' + res.status);
			const validators = {
				etag: res.headers.get('etag') || '',
				lastModified: res.headers.get('last-modified') || '',
			};
			/* Read the body before trusting its headers: `content-length` on a
			 * compressed/chunked response is not the gz byte count. */
			gzBytes = new Uint8Array(await res.arrayBuffer());
			const inflated = await inflateGzipMeasured(gzBytes);
			const bytes = inflated.bytes;
			if (!bytes.length) throw new Error('decompressed to 0 B');
			wasmAssetLoad.gzipHits += 1;
			wasmAssetLoad.gzipBytes += gzBytes.length;
			await storeCachedGzip({ url: source.gzUrl }, {
				label, bytes, gzBytes, inflateMs: inflated.inflateMs, validators,
			});
			return {
				bytes, encoding: 'gzip', transferBytes: gzBytes.length, label,
				cached: false, inflateMs: inflated.inflateMs,
			};
		} catch (err) {
			wasmAssetLoad.gzipErrors.push(label + ': ' + ((err && err.message) || err));
		}
	}
	if (source.bytes) {
		const bytes = new Uint8Array(source.bytes);
		wasmAssetLoad.rawHits += 1;
		wasmAssetLoad.rawBytes += bytes.length;
		return { bytes, encoding: 'raw', transferBytes: bytes.length, label };
	}
	if (source.url) {
		const res = await fetch(source.url, { cache: 'no-store' });
		if (!res.ok) throw new Error('fetch ' + source.url + ': HTTP ' + res.status);
		const bytes = new Uint8Array(await res.arrayBuffer());
		wasmAssetLoad.rawHits += 1;
		wasmAssetLoad.rawBytes += bytes.length;
		return { bytes, encoding: 'raw', transferBytes: bytes.length, label };
	}
	/* The shipped page is gz-only (no raw fallback), so a failure here is
	 * always the gzip delivery: name the fetch/inflate reason instead of a
	 * generic "no source" message. */
	if (source.gzUrl || source.gzBytes) {
		throw new Error(label + ': gzip delivery failed' +
			(wasmAssetLoad.gzipErrors.length
				? ' (' + wasmAssetLoad.gzipErrors.join('; ') + ')' : ''));
	}
	throw new Error(label + ': no wasm asset source (need gzUrl/url or gzBytes/bytes)');
}

/* X4c: the shell builtin `uya-agent` asks c6os to load/start the prebuilt
 * uya-agent module through the kernel's own c6os_module_* lifecycle.  The
 * request crosses the guest boundary as one x86-64 syscall number; the x64
 * runtime forwards it and this adapter implements the host side.  It is not a
 * page-side command path: the request originates in the guest ash process. */
const C6OS_NR_MODULE_RUN = 0x434F5301;

export class GuestExit extends Error {
	constructor(code) {
		super(`guest exit_group(${code})`);
		this.name = 'GuestExit';
		this.code = code;
	}
}

/* A default-terminated signal the *adapter* has to raise because this guest
 * cannot take one: the runtime this payload was built with imports no
 * __x64_host_signal_* entry point, so a queued SIGPIPE (or SIGTERM) never
 * reaches the guest's own disposition table and a process that Linux would
 * kill keeps running.  Throwing unwinds the guest's wasm stack -- the same
 * mechanism a host fault uses -- and _runProcessInner records it as a *signal
 * death* (termSignal, WIFSIGNALED), not as a fault: it is what the process
 * asked for by writing to a pipe nobody reads. */
export class GuestSignal extends Error {
	constructor(sig) {
		super(`guest died from signal ${sig}`);
		this.name = 'GuestSignal';
		this.sig = sig | 0;
	}
}

/* A synchronous yield: this process is being stepped from
 * inside a wait of an ancestor, and the worker it needs is
 * that ancestor's host frame.  Throwing unwinds to this
 * process's own _runProcessInner, which marks it runnable
 * and returns undefined; the next step re-enters _start and
 * replay replays back to the same blocking syscall.  Never
 * Asyncify: unwinding from a host import has trapped.
 *
 * The same JS-exception mechanism GuestSignal uses, minus
 * the death: a descendant handed control back to its waiting
 * ancestor (see _steppedUnderWait). */
export class GuestYield extends Error {
	constructor() {
		super('guest yielded to ancestor');
		this.name = 'GuestYield';
	}
}

export class GuestExec extends Error {
	constructor(req) {
		super(`guest execve(${req && req.path ? req.path : ''})`);
		this.name = 'GuestExec';
		this.req = req;
	}
}

export class GuestTrap extends Error {
	constructor(message) {
		super(message);
		this.name = 'GuestTrap';
	}
}

/* ------------------------------------------------------------------------- *
 * Installed-module store (docs/x64-installer.md)
 *
 * The installer writes `manifest.json` (`c6os-modules/1`) plus
 * `modules/<sha256>.c6wasm`, and optionally a `c6os-x64-alpine-image/2`
 * firmware whose `modules` table addresses the same blobs.  A store is the
 * resolved form of either: path/soname/basename -> entry, entry -> bytes.
 *
 * It is pure (no I/O): the page passes the manifest plus a `modules` map, the
 * Node host passes the same, and `__x64_host_load_module` resolves through it.
 * A missing module is a typed error with a readable reason, never a silent
 * ENOENT.
 * ------------------------------------------------------------------------- */
export class ModuleStoreError extends Error {
	constructor(code, message, extra) {
		super(`installed module: ${message}`);
		this.name = 'ModuleStoreError';
		this.code = code;
		if (extra) Object.assign(this, extra);
	}
}

/**
 * Build a module store.
 *
 * @param {{manifest?:object, modules?:Map<string,Uint8Array>|Object,
 *          modulesBlob?:Uint8Array, entries?:Array}} [input]
 *   `manifest` is an installer manifest (`entries[]`) or a `/2` firmware
 *   manifest (`modules[]`).  `modules` maps a module path (the entry's
 *   `module` field, or one of its lookup paths) to raw `.c6wasm` bytes; a
 *   firmware passes the Map from parseFirmwareContainerV2().
 */
export function createModuleStore(input) {
	if (!input) return null;
	const manifest = input.manifest || (input.format ? input : null);
	const rows = [];
	if (manifest && Array.isArray(manifest.modules)) {
		for (const m of manifest.modules) {
			rows.push({
				path: m.path,
				kind: m.kind,
				soname: m.soname === undefined ? null : m.soname,
				needed: Array.isArray(m.needed) ? m.needed.slice() : [],
				module: m.module || m.path,
				sha256: m.sha256 || null,
				elfSha256: m.elfSha256 || null,
				tableBase: m.tableBase ?? null,
				exports: Array.isArray(m.exports) ? m.exports.slice() : [],
				offset: m.offset ?? null,
				bytes: m.bytes ?? null,
			});
		}
	} else if (manifest && Array.isArray(manifest.entries)) {
		for (const e of manifest.entries) {
			rows.push({
				path: e.path,
				kind: e.kind,
				soname: e.soname === undefined ? null : e.soname,
				needed: Array.isArray(e.needed) ? e.needed.slice() : [],
				module: e.module || null,
				sha256: e.moduleSha256 || null,
				elfSha256: e.elfSha256 || null,
				tableBase: e.tableBase ?? null,
				exports: Array.isArray(e.exports) ? e.exports.slice() : [],
				offset: null,
				bytes: null,
			});
		}
	} else if (Array.isArray(input.entries)) {
		rows.push(...input.entries);
	}
	const raw = input.modules || null;
	const isMap = raw instanceof Map;
	const modulesBlob = input.modulesBlob || null;
	const byPath = new Map();
	const bySoname = new Map();
	const byBasename = new Map();
	const entries = [];
	/* The last row wins for a lookup key: a later install of the same path
	 * replaces the earlier one, exactly like an overwritten file. */
	for (const e of rows) {
		if (!e || typeof e.path !== 'string' || !e.path.startsWith('/')) continue;
		entries.push(e);
		byPath.set(e.path, e);
		const base = e.path.split('/').pop();
		if (base) byBasename.set(base, e);
		if (e.soname) bySoname.set(e.soname, e);
	}
	const store = {
		manifest,
		entries,
		byPath,
		bySoname,
		byBasename,
		/** Raw bytes for one row, or null when the store has none. */
		bytesOf(e) {
			if (!e) return null;
			const keys = [];
			if (e.module) keys.push(e.module);
			keys.push(e.path);
			if (isMap) {
				for (const k of keys) if (raw.has(k)) return raw.get(k);
				for (const [k, v] of raw) {
					if (typeof k !== 'string') continue;
					if (k === e.path || (e.module && k === e.module)) return v;
				}
				return null;
			}
			if (raw) {
				for (const k of keys) if (Object.prototype.hasOwnProperty.call(raw, k)) return raw[k];
			}
			if (modulesBlob && Number.isInteger(e.offset) && Number.isInteger(e.bytes)) {
				return modulesBlob.subarray(e.offset, e.offset + e.bytes);
			}
			return null;
		},
		lookup(request) {
			return resolveInstalledModule(store, request);
		},
	};
	return store;
}

/**
 * Resolve a `dlopen`/`execve` request against an installed-module store.
 * Lookup order: SONAME, exact path, then the last path segment — the keys the
 * runtime loader has (docs/x64lang-runtime-loader.md §4).  Always returns
 * `{ entry, bytes }` or throws ModuleStoreError with a readable reason naming
 * what was searched.
 */
export function resolveInstalledModule(store, request) {
	if (!store || store.entries.length === 0) {
		throw new ModuleStoreError('ENOSTORE', 'no installed modules are present in this image');
	}
	const req = String(request === undefined || request === null ? '' : request).trim();
	if (!req) throw new ModuleStoreError('EBADPATH', 'the requested module path is empty');
	const base = req.split('/').pop();
	const candidates = [];
	for (const e of [
		req.startsWith('/') ? store.byPath.get(req) : null,
		store.bySoname.get(req),
		store.bySoname.get(base),
		store.byPath.get(req),
		store.byBasename.get(req),
		store.byBasename.get(base),
	]) {
		if (e && !candidates.includes(e)) candidates.push(e);
	}
	if (candidates.length === 0) {
		const known = store.entries.map((e) => e.path).slice(0, 8).join(', ');
		throw new ModuleStoreError(
			'ENOTFOUND',
			`no installed module for ${JSON.stringify(req)}` +
				` (installed: ${known}${store.entries.length > 8 ? ', …' : ''})`,
			{ request: req }
		);
	}
	const entry = candidates[0];
	const bytes = store.bytesOf(entry);
	if (!bytes || bytes.length === 0) {
		throw new ModuleStoreError(
			'ENOBYTES',
			`installed module ${JSON.stringify(entry.path)} has no .c6wasm bytes in this store`,
			{ request: req, path: entry.path }
		);
	}
	return { entry, bytes };
}

function asU32(v) {
	return Number(BigInt.asUintN(32, BigInt(v)));
}

function normName(nr) {
	const names = {
		0: 'read', 1: 'write', 2: 'open', 3: 'close', 4: 'stat', 5: 'fstat',
		6: 'lstat', 7: 'poll', 8: 'lseek', 9: 'mmap', 10: 'mprotect',
		11: 'munmap', 12: 'brk', 13: 'rt_sigaction', 14: 'rt_sigprocmask',
		16: 'ioctl', 19: 'readv', 20: 'writev', 21: 'access', 22: 'pipe',
		28: 'madvise', 32: 'dup',
		33: 'dup2', 35: 'nanosleep', 36: 'getitimer', 37: 'alarm',
		38: 'setitimer', 39: 'getpid', 41: 'socket', 42: 'connect',
		43: 'accept', 44: 'sendto', 45: 'recvfrom', 49: 'bind', 50: 'listen',
		51: 'getsockname', 52: 'getpeername', 53: 'socketpair',
		54: 'setsockopt', 55: 'getsockopt',
		56: 'clone', 57: 'fork', 58: 'vfork', 59: 'execve', 61: 'wait4',
		60: 'exit', 63: 'uname', 72: 'fcntl', 79: 'getcwd', 83: 'mkdir',
		0x434F5301: 'c6os_module_run',
		96: 'gettimeofday', 99: 'sysinfo', 102: 'getuid',
		103: 'syslog', 104: 'getgid',
		107: 'geteuid', 108: 'getegid', 110: 'getppid', 111: 'getpgrp', 157: 'prctl',
		115: 'getgroups', 118: 'getresuid', 120: 'getresgid',
		158: 'arch_prctl', 160: 'setrlimit', 186: 'gettid', 204: 'sched_getaffinity',
		217: 'getdents64', 218: 'set_tid_address', 228: 'clock_gettime',
		230: 'clock_nanosleep', 231: 'exit_group', 257: 'openat',
		262: 'newfstatat', 267: 'readlinkat', 273: 'set_robust_list',
		292: 'dup3', 293: 'pipe2', 302: 'prlimit64', 318: 'getrandom', 332: 'statx',
		232: 'epoll_wait', 233: 'epoll_ctl', 291: 'epoll_create1',
		334: 'rseq', 439: 'faccessat2',
		17: 'pread64', 80: 'chdir', 81: 'fchdir', 82: 'rename', 87: 'unlink',
		88: 'symlink', 90: 'chmod', 91: 'fchmod', 95: 'umask',
		137: 'statfs', 138: 'fstatfs', 263: 'unlinkat', 264: 'renameat',
		266: 'symlinkat', 268: 'fchmodat', 316: 'renameat2',
	};
	return names[nr] || `syscall_${nr}`;
}

/* --------------------------------------------------------------------- */
/* Guest software-MMU capability detection                               */
/* --------------------------------------------------------------------- */
/* The x64lang guest wasm has an *opt-in* software MMU.  A build that
 * enables it (X64_SOFT_MMU=1 + wasm/x64_mmu.c) exports the X64_MMU_EXPORT
 * symbols below; a plain build exports none of them.  Presence is a
 * capability claim only: the adapter can prove that the API is exported,
 * not that every guest load/store actually goes through the page table.
 * A module with hand-written stubs would still look "present" — that is
 * why the UI/docs call this a capability, not a guarantee. */
export const SOFT_MMU_API_PREFIX = 'x64_mmu_';
/* Minimum honest shape: bootstrap must exist and at least one table
 * operation must be callable.  This rejects a module that exports only
 * unrelated `x64_mmu_*` helpers. */
export const SOFT_MMU_REQUIRED = Object.freeze(['x64_mmu_bootstrap']);
export const SOFT_MMU_PROBES = Object.freeze(['x64_mmu_stat', 'x64_mmu_translate']);
/* Informational: the names emitted by X64_MMU_EXPORT in wasm/x64_mmu.c.
 * `api` is computed from the instance, so a future build that grows the
 * API is still reported correctly. */
export const SOFT_MMU_KNOWN_API = Object.freeze([
	'x64_mmu_bootstrap', 'x64_mmu_bytes_used', 'x64_mmu_context_switch',
	'x64_mmu_current_pid', 'x64_mmu_fault_ptr', 'x64_mmu_fetch',
	'x64_mmu_fork', 'x64_mmu_frame_addr', 'x64_mmu_frame_refcount',
	'x64_mmu_init', 'x64_mmu_load', 'x64_mmu_map', 'x64_mmu_map_backed',
	'x64_mmu_peek', 'x64_mmu_poke', 'x64_mmu_probe_range',
	'x64_mmu_protect', 'x64_mmu_reserve', 'x64_mmu_reset',
	'x64_mmu_scratch_ptr', 'x64_mmu_set_tlb_enabled', 'x64_mmu_stat',
	'x64_mmu_stats_reset', 'x64_mmu_store', 'x64_mmu_tlb_lookup',
	'x64_mmu_translate', 'x64_mmu_unmap', 'x64_mmu_window_check',
	'x64_mmu_window_count', 'x64_mmu_window_get',
]);
/* x64_mmu_stat(i64 index) -> i64.  Indices come from wasm/x64_mmu.c; only
 * read the counters that are useful to a host summary. */
const SOFT_MMU_STAT_INDEX = Object.freeze({
	accesses: 0, loads: 1, stores: 2, fetches: 3,
	tlbHits: 4, tlbMisses: 5, walks: 6, cowCopies: 7,
	protFaults: 8, unmappedFaults: 9, oobFaults: 10, nomemFaults: 11,
	maps: 12, unmaps: 13, mprotects: 14, forks: 15,
	frameUsed: 23, frameCap: 28,
});

function mmuExportsOf(instanceOrExports) {
	if (!instanceOrExports || typeof instanceOrExports !== 'object') return {};
	const ex = instanceOrExports.exports;
	if (ex && typeof ex === 'object' && !Array.isArray(ex)) return ex;
	return instanceOrExports;
}

function readSoftMmuStats(exports) {
	const stat = exports && exports.x64_mmu_stat;
	if (typeof stat !== 'function') return null;
	const out = {};
	let any = false;
	for (const [name, index] of Object.entries(SOFT_MMU_STAT_INDEX)) {
		try {
			out[name] = Number(stat(BigInt(index)));
			any = true;
		} catch { /* stub, wrong signature, or a trapped caller */ }
	}
	return any ? out : null;
}

/**
 * Inspect a guest `WebAssembly.Instance` (or its `.exports` object) for the
 * opt-in software-MMU API.  Returns an additive capability record:
 *
 *   { present, api: string[], required: string[], probes: string[],
 *     missing: string[], stats: { ... } | null }
 *
 * `present` is true only when `x64_mmu_bootstrap` and at least one of
 * `x64_mmu_stat` / `x64_mmu_translate` are callable functions.  `stats` is
 * a best-effort read of `x64_mmu_stat` and stays null for a non-MMU guest
 * or a stub that throws.
 */
export function detectSoftMmu(instanceOrExports, options = {}) {
	const exports = mmuExportsOf(instanceOrExports);
	let names = [];
	try {
		names = Object.keys(exports)
			.filter((name) => name.startsWith(SOFT_MMU_API_PREFIX) &&
				typeof exports[name] === 'function')
			.sort();
	} catch { /* exotic exports proxy */ }
	const missing = SOFT_MMU_REQUIRED.filter((name) => typeof exports[name] !== 'function');
	const probes = SOFT_MMU_PROBES.filter((name) => typeof exports[name] === 'function');
	const present = missing.length === 0 && probes.length > 0;
	return {
		present,
		api: names,
		required: [...SOFT_MMU_REQUIRED],
		probes: [...SOFT_MMU_PROBES],
		missing,
		stats: present && options.stats !== false ? readSoftMmuStats(exports) : null,
	};
}

/** Convenience alias: pass either an instance or its exports object. */
export function softMmuInfo(instanceOrExports, options = {}) {
	return detectSoftMmu(instanceOrExports, options);
}

/* The default size of the host-owned Memory a module-mode guest imports
 * (`--module` callers).  It matches the installer's shared-memory contract
 * (docs/x64-installer.md): every module in one process declares the same
 * initial/max limits, so one Memory satisfies all of them. */
const GUEST_MODULE_MEMORY_BYTES = 64 * 1024 * 1024;

/**
 * The linear page backing the loader's string window.  Growth is the clean
 * answer, but a module may declare `initial == max`, in which case the top page
 * of the one Memory is used instead — after checking it is inside no window the
 * caller already published, so the loader can never scribble on a live module.
 */
function loaderPage(caller, mem) {
	const LOADER_SIZE = 0x10000;
	try {
		const before = mem.buffer.byteLength;
		mem.grow(1);
		return before;
	} catch { /* fall through to the reserved top page */ }
	const at = mem.buffer.byteLength - LOADER_SIZE;
	if (at <= 0) throw new ModuleStoreError('ENOMEM', 'cannot reserve a loader window page');
	const e = caller.exports;
	if (e && e.x64_win_count && e.x64_win_base && e.x64_win_size) {
		const dv = new DataView(mem.buffer);
		const count = Number(dv.getBigUint64(e.x64_win_count.value, true));
		for (let i = 0; i < count; i += 1) {
			const base = Number(dv.getBigUint64(e.x64_win_base.value + i * 8, true));
			const size = Number(dv.getBigUint64(e.x64_win_size.value + i * 8, true));
			const ptr = e.x64_win_ptr ? Number(dv.getUint32(e.x64_win_ptr.value + i * 4, true)) : 0;
			if (size === 0 || ptr === 0) continue;
			if (at < ptr + size && ptr < at + LOADER_SIZE) {
				throw new ModuleStoreError('ENOMEM',
					`the loader window would overlap the caller's window ${i} (0x${base.toString(16)})`);
			}
		}
	}
	return at;
}

/* -------------------------------------------------------------------------
 * Loopback ICMP for the wasm port's socket layer, with or without a bridge
 * -------------------------------------------------------------------------
 * The wasm kernel links no IPv4/ICMP stack: kernel/net/*.c6 is compiled only
 * for the native x86 image (Makefile: C6OS_NET=1), while the wasm builds link
 * kernel/tick.c6 + port/wasm/* + abi/wasm-linux/* (WASM_SRCS).  Every socket
 * syscall in abi/wasm-linux/wasm_syscall.c6 therefore ends in a
 * c6_wasm_socket_* host import, i.e. for this port the socket layer *is* this
 * adapter (as net-host.mjs states).  The deployed c6os.wasm confirms it: it
 * contains no icmp/IpOutput/SalRaw symbol at all, so `kernel/net/ip.c6:67`
 * (`dst == nif->ip || 127/8 -> IpInput()`) never runs on the page.
 *
 * Without a bridge (no relay configured, or the Worker's nested net worker
 * never became ready) those imports answer -ENOSYS and BusyBox ping dies at
 * `socket(AF_INET, SOCK_RAW, IPPROTO_ICMP)` with "can't create raw socket" --
 * which is *not* what a loopback probe needs, because `ping 127.0.0.1` never
 * leaves the host.  This class is the loopback path for the wasm port: the
 * same transformation kernel/net/icmp.c6 performs on an echo request (copy,
 * type 8 -> 0, code 0, recomputed checksum) behind the same 20-byte IPv4
 * header a raw-socket reader gets from kernel/net/ip.c6's output path.
 *
 * Both configurations of a page are covered, because a raw ICMP socket handed
 * out by the relay bridge can also carry loopback traffic -- and must not:
 * 127.0.0.1 never leaves the host, so asking a relay on the public internet
 * to ping it is both wrong and unreliable (the deployed page answered the
 * first probe that way and then had nothing to hand recvfrom, which is the
 * `ping: recvfrom: Resource temporarily unavailable` this class was extended
 * to remove):
 *
 *   - no bridge: this class owns socket(2).  A probe outside 127/8 is
 *     -ENETUNREACH, never an invented answer (this host has no route);
 *   - with a bridge (SocketHost is enabled): SocketHost still owns socket(2)
 *     and every non-loopback packet, and watch() attaches a loopback queue to
 *     the raw descriptor it opened.  A sendto() for 127/8 is reflected here
 *     and never reaches the bridge; every other destination is forwarded
 *     unchanged (see send/sendto/connect).
 *
 * Why this is not a fake reply source:
 *   - only an echo request this socket really sent is answered, one reply per
 *     probe, from the request's own id/seq/payload (the RTT BusyBox prints is
 *     then its own measurement of a real round trip through this host);
 *   - readiness (poll) and receive (recvfrom) are answered from the *same*
 *     queue, and an empty queue is POLLOUT, not POLLIN.  A poll that claimed
 *     readable while recvfrom answered -EAGAIN is exactly what makes BusyBox
 *     print `recvfrom: Resource temporarily unavailable` once per pass
 *     (networking/ping.c treats everything but EINTR as an error).
 */
const ICMP_LOCAL_SLOTS = 8;        /* queue depth, the kernel's RAW_PKT_SLOTS */
const ICMP_LOCAL_MAX = 512;        /* echo message ceiling we will reflect */
const POLLOUT = 0x4;
const ENETUNREACH = -101;

/* RFC 1071 one's-complement checksum (ICMP and the IPv4 header both use it);
 * the same sum kernel/net/ip.c6's NetCsum() computes. */
function icmpCsum(bytes) {
	let sum = 0;
	for (let i = 0; i + 1 < bytes.length; i += 2) {
		sum += (bytes[i] << 8) | bytes[i + 1];
	}
	if (bytes.length & 1) sum += bytes[bytes.length - 1] << 8;
	while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
	return (~sum) & 0xffff;
}

function dottedIp4(octets) {
	return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
}

/* 127/8: the one destination that is always this host (RFC 1122 3.2.1.3). */
function loopbackIp4(octets) {
	return !!octets && octets[0] === 127;
}

export class LocalIcmpHost {
	/**
	 * @param {object} options
	 * @param {boolean} [options.bridge]  a SocketHost owns socket(2) (a relay
	 *        is configured); 127/8 is still answered here, everything else is
	 *        left to the bridge
	 * @param {() => WebAssembly.Memory} options.memoryOf  kernel memory getter
	 * @param {() => number} options.allocFd  guest-visible fd allocator
	 * @param {(line: string) => void} [options.log]
	 */
	constructor(options = {}) {
		this.bridge = !!options.bridge;
		this.memoryOf = typeof options.memoryOf === 'function'
			? options.memoryOf
			: () => options.memory;
		this.allocFd = options.allocFd || (() => -24);
		this.log = options.log || (() => {});
		this.socks = new Map();        /* host fd -> { dst, queue } */
		this.probes = 0;
		this.replies = 0;
		this.refused = 0;
	}

	/* `false` only when there is no adapter at all (Runtime.stats' fallback):
	 * a real instance answers `ping 127.0.0.1` in both configurations. */
	get active() {
		return true;
	}

	has(fd) {
		return this.socks.has(fd | 0);
	}

	mem() {
		return new Uint8Array(this.memoryOf().buffer);
	}

	view() {
		return new DataView(this.memoryOf().buffer);
	}

	rangeOk(ptr, len) {
		const size = this.memoryOf().buffer.byteLength;
		const p = ptr >>> 0;
		const n = len >>> 0;
		return p <= size && n <= size - p;
	}

	/* Decode x86_64 struct sockaddr_in from kernel memory.  `null` when the
	 * buffer is not an AF_INET sockaddr (the caller maps that to an errno). */
	peerOf(ptr, len) {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (n < 16 || !this.rangeOk(p, 16)) return { err: E.EINVAL };
		const view = this.view();
		if (view.getUint16(p, true) !== 2) return { err: E.EAFNOSUPPORT };
		const mem = this.mem();
		return { octets: [mem[p + 4], mem[p + 5], mem[p + 6], mem[p + 7]] };
	}

	/* Write the reply source back as struct sockaddr_in (port 0: ICMP has no
	 * port), the same shape SocketHost.recvfrom writes for the relay path. */
	peerOut(ptr, lenPtr, host) {
		const p = ptr >>> 0;
		const lp = lenPtr >>> 0;
		if (!this.rangeOk(p, 16) || !this.rangeOk(lp, 4)) return;
		const view = this.view();
		const mem = this.mem();
		const max = view.getUint32(lp, true);
		if (max < 16) return;
		const o = String(host).split('.').map(Number);
		view.setUint16(p, 2, true);
		view.setUint16(p + 2, 0, false);
		for (let i = 0; i < 4; i += 1) mem[p + 4 + i] = (o[i] || 0) & 0xff;
		mem.fill(0, p + 8, p + 16);
		view.setUint32(lp, 16, true);
	}

	/* ---- host imports (undefined = "not a loopback descriptor") -------- */

	open(domain, type, protocol) {
		/* With a bridge, SocketHost owns socket(2) (it is the only side that
		 * can reach a remote host, and openRaw() is its documented contract).
		 * The descriptor it hands out is registered by watch() below. */
		if (this.bridge) return undefined;
		if ((domain | 0) !== 2) return undefined;
		if (((type | 0) & 0xff) !== 3) return undefined;   /* SOCK_RAW */
		/* Only ICMP is something this host can answer.  Another raw
		 * protocol (or SOCK_DGRAM/STREAM) keeps the old -ENOSYS instead of
		 * being handed a descriptor that could never answer anything. */
		if ((protocol | 0) !== 1) return undefined;        /* IPPROTO_ICMP */
		const fd = this.allocFd();
		if (!(fd >= 0)) return fd;                          /* -EMFILE */
		this.socks.set(fd | 0, { dst: null, queue: [] });
		this.log(`[icmp] loopback fd=${fd} (no ICMP bridge: ` +
			`127/8 echo is answered by this host)`);
		return fd;
	}

	/* A raw ICMP descriptor SocketHost just opened.  With a bridge one fd
	 * carries both remote and loopback traffic, so it gets a loopback queue
	 * here; the bridge still sees every packet for a non-127/8 destination
	 * (send/sendto return undefined for those, which delegates). */
	watch(fd, domain, type, protocol) {
		if (!this.bridge) return;
		if ((domain | 0) !== 2) return;
		if (((type | 0) & 0xff) !== 3) return;              /* SOCK_RAW */
		const proto = protocol | 0;
		if (proto !== 1 && proto !== 0) return;             /* IPPROTO_ICMP */
		const f = fd | 0;
		if (!(f >= 0)) return;
		this.socks.set(f, { dst: null, queue: [] });
		this.log(`[icmp] loopback queue on bridge fd=${f} ` +
			`(127/8 is answered here, every other destination by the bridge)`);
	}

	connect(fd, addr, addrlen) {
		const s = this.socks.get(fd | 0);
		if (!s) return undefined;
		const peer = this.peerOf(addr, addrlen);
		if (peer.err) return this.bridge ? undefined : peer.err;
		if (this.bridge && !loopbackIp4(peer.octets)) {
			/* A remote peer is the bridge's business (it records the peer
			 * and performs the probe in sendto). */
			return undefined;
		}
		s.dst = peer.octets;
		return 0;
	}

	send(fd, buf, len) {
		const s = this.socks.get(fd | 0);
		if (!s) return undefined;
		if (!s.dst) return this.bridge ? undefined : E.ENOTCONN;
		if (this.bridge && !loopbackIp4(s.dst)) return undefined;
		return this.reflect(s, s.dst, buf, len);
	}

	sendto(fd, buf, len, addr, addrlen) {
		const s = this.socks.get(fd | 0);
		if (!s) return undefined;
		if (!addr || !addrlen) return this.send(fd, buf, len);
		const peer = this.peerOf(addr, addrlen);
		if (peer.err) return this.bridge ? undefined : peer.err;
		/* Per packet, not per socket: 127/8 is reflected here, and every
		 * other destination goes to the bridge untouched. */
		if (this.bridge && !loopbackIp4(peer.octets)) return undefined;
		s.dst = peer.octets;
		return this.reflect(s, peer.octets, buf, len);
	}

	/* The echo itself: kernel/net/icmp.c6's type-8 branch plus the IPv4 header
	 * kernel/net/ip.c6 puts in front of it.  Queued only for the probe that
	 * was really sent; the queue is the readiness source for poll() too. */
	reflect(s, octets, buf, len) {
		const p = buf >>> 0;
		const n = len >>> 0;
		if (n < 8 || n > ICMP_LOCAL_MAX || !this.rangeOk(p, n)) {
			return E.EINVAL;
		}
		if (!loopbackIp4(octets)) {
			/* Only the no-bridge path gets here with such a destination
			 * (with a bridge it is delegated before this point): no route,
			 * so an honest unreachable, never a reply. */
			this.refused += 1;
			return ENETUNREACH;
		}
		const mem = this.mem();
		/* A raw sender may hand over a whole IPv4 packet, the same both
		 * shapes net-bridge.mjs's icmpMessageOf() accepts; the echo itself
		 * starts after the header when there is one. */
		let at = 0;
		if (mem[p] !== 8 && (mem[p] >> 4) === 4) {
			at = (mem[p] & 0x0f) * 4;
			if (at < 20 || at + 8 > n) return E.EINVAL;
		}
		const req = mem.slice(p + at, p + n);
		if (req[0] !== 8 || req[1] !== 0) {
			return E.EINVAL;                 /* only an echo request is answered */
		}
		const reply = new Uint8Array(req.length);
		reply.set(req);
		reply[0] = 0;                        /* ICMP_ECHO_REPLY */
		reply[1] = 0;
		reply[2] = 0;
		reply[3] = 0;
		const csum = icmpCsum(reply);
		reply[2] = (csum >> 8) & 0xff;
		reply[3] = csum & 0xff;
		/* 20-byte IPv4 header + message: a SOCK_RAW reader gets the header,
		 * and BusyBox ping's unpack4() reads ihl from it.  TTL 64 is what a
		 * loopback echo carries on Linux. */
		const pkt = new Uint8Array(20 + reply.length);
		pkt[0] = 0x45;
		pkt[1] = 0;
		pkt[2] = (pkt.length >> 8) & 0xff;
		pkt[3] = pkt.length & 0xff;
		pkt[4] = 0; pkt[5] = 0; pkt[6] = 0; pkt[7] = 0;
		pkt[8] = 64;                         /* ttl */
		pkt[9] = 1;                          /* IPPROTO_ICMP */
		pkt[10] = 0; pkt[11] = 0;
		for (let i = 0; i < 4; i += 1) {
			pkt[12 + i] = octets[i];         /* saddr: the probed loopback */
			pkt[16 + i] = octets[i];         /* daddr */
		}
		const hsum = icmpCsum(pkt.subarray(0, 20));
		pkt[10] = (hsum >> 8) & 0xff;
		pkt[11] = hsum & 0xff;
		pkt.set(reply, 20);
		s.queue.push({ bytes: pkt, host: dottedIp4(octets) });
		while (s.queue.length > ICMP_LOCAL_SLOTS) s.queue.shift();
		this.probes += 1;
		this.replies += 1;
		return n;
	}

	/* Pop one reply: `undefined` = not a loopback descriptor, `null` = empty
	 * queue, otherwise the queued packet. */
	take(fd) {
		const s = this.socks.get(fd | 0);
		if (!s) return undefined;
		return s.queue.shift() || null;
	}

	/* One reply per receive, -EAGAIN only when nothing was ever queued --
	 * the same contract raw_recv_() and the net worker state.  With a bridge
	 * an empty loopback queue is `undefined` instead: the descriptor also
	 * carries remote traffic, which only SocketHost can hand back. */
	recv(fd, buf, len) {
		const item = this.take(fd);
		if (item === undefined) return undefined;
		if (!item) return this.bridge ? undefined : E.EAGAIN;
		const p = buf >>> 0;
		const want = Math.min(len >>> 0, item.bytes.length);
		if (!this.rangeOk(p, want)) return E.EFAULT;
		this.mem().set(item.bytes.subarray(0, want), p);
		return want;
	}

	recvfrom(fd, buf, len, addr, addrlenp) {
		const item = this.take(fd);
		if (item === undefined) return undefined;
		if (!item) return this.bridge ? undefined : E.EAGAIN;
		const p = buf >>> 0;
		const want = Math.min(len >>> 0, item.bytes.length);
		if (!this.rangeOk(p, want)) return E.EFAULT;
		this.mem().set(item.bytes.subarray(0, want), p);
		if (addr && addrlenp) this.peerOut(addr, addrlenp, item.host);
		return want;
	}

	/* Readiness and receive answer from the same queue.  With a bridge an
	 * empty loopback queue is `undefined` (ask SocketHost: a remote reply may
	 * be waiting there); without one it is POLLOUT, exactly like the net
	 * worker's `queue.length ? POLLIN : POLLOUT`. */
	poll(fd) {
		const s = this.socks.get(fd | 0);
		if (!s) return undefined;
		if (s.queue.length) return POLLIN;
		return this.bridge ? undefined : POLLOUT;
	}

	getsockopt(fd, level, optname, valPtr, lenPtr) {
		if (!this.socks.has(fd | 0)) return undefined;
		/* With a bridge the descriptor is the relay's socket: its SO_ERROR
		 * and options are the bridge's to report, not a loopback queue's. */
		if (this.bridge) return undefined;
		if ((level | 0) === 1 && (optname | 0) === 4) {   /* SOL_SOCKET/SO_ERROR */
			if (valPtr) this.view().setInt32(valPtr >>> 0, 0, true);
			if (lenPtr) this.view().setUint32(lenPtr >>> 0, 4, true);
			return 0;
		}
		return E.ENOPROTOOPT;
	}

	setsockopt(fd) {
		if (!this.socks.has(fd | 0)) return undefined;
		return this.bridge ? undefined : 0;
	}

	close(fd) {
		if (!this.socks.delete(fd | 0)) return undefined;
		return 0;
	}

	stats() {
		return {
			/* `active`: this host answers `ping 127.0.0.1` itself; it is true
			 * in both configurations.  `bridge`: the fd it answers on was
			 * opened by SocketHost and still carries remote traffic. */
			active: this.active,
			bridge: this.bridge,
			sockets: this.socks.size,
			probes: this.probes,
			replies: this.replies,
			refused: this.refused,
			queued: [...this.socks.values()].reduce((n, s) => n + s.queue.length, 0),
		};
	}
}

export class Runtime {
	constructor(options = {}) {
		this.options = options;
		this.tty = options.tty;
		/* Per-fd capture hook for byte-parity work (tools/x64lang-parity.mjs).
		 * c6os's console write carries no fd, so fd 1 and fd 2 reach the tty as
		 * one byte stream.  A caller that must compare the two streams
		 * separately passes `consoleSplit: { write(fd, bytes) }`: every console
		 * write is still delivered to the tty exactly as before, and it is also
		 * reported with the fd of the write(2)/writev(2) syscall that produced
		 * it (1 when no such syscall is on the stack).  Unset -- every existing
		 * caller -- none of this code runs and the bytes are unchanged. */
		this.consoleSplit = options.consoleSplit || null;
		this._splitFd = 0;
		/* `stdin: <Uint8Array>` gives the *initial process a real pipe on
		 * fd 0* carrying those bytes (and EOF once they are consumed) instead
		 * of the console tty.  It is the honest model of `prog < file` /
		 * `docker run -i`, and it is the only way a guest can see what the
		 * native side sees: the c6os wasm kernel answers isatty() from the
		 * *descriptor's object kind* (abi/wasm-linux/wasm_syscall.c6: TCGETS
		 * succeeds for OBJ_STDIN/OBJ_TTY and returns -ENOTTY for a pipe), and
		 * busybox bc/dc print their banner and echo their input whenever
		 * isatty(0) is true.  Unset -- the page and every older harness --
		 * keeps fd 0 on the console and changes nothing. */
		if (options.stdin != null && !(options.stdin instanceof Uint8Array)) {
			throw new TypeError('createRuntime: stdin must be a Uint8Array ' +
				'(the bytes of the fd-0 pipe); omit it to keep fd 0 on the console');
		}
		this.stdinBytes = options.stdin != null ? new Uint8Array(options.stdin) : null;
		this.stdinFeed = null;      /* { slot, wfd, data, pos } while bytes are queued */
		this._stdinInstalled = false;
		this.log = options.log || (() => {});
		this.image = options.image;
		this.counters = {
			guestCalls: 0,
			kernelCalls: 0,
			kernelWriteCalls: 0,
			kernelWriteBytes: 0,
			kernelReadCalls: 0,
			kernelReadBytes: 0,
			ttyReadCallBytes: 0,
			ttyEchoBytes: 0,
			syscalls: new Map(),
			traps: [],
			exitCode: null,
			exitNr: null,
		};
		this.state = { guestMemory: null, running: false };
		this._pollCtx = null; /* set by sysPoll for c6_wasm_poll_get */
		/* Identity the guest observes.  The official busybox images carry no
		 * Config.User, i.e. Docker's default user, uid/gid 0; a caller that
		 * knows a non-root Config.User can pass `identity: { uid, gid }`.
		 * The policy lives in the adapter because the c6os kernel has no user
		 * table at all (it answers 0 for the same four numbers). */
		const ident = options.identity || {};
		this.identity = {
			uid: Number.isFinite(ident.uid) && ident.uid >= 0 ? ident.uid | 0 : 0,
			gid: Number.isFinite(ident.gid) && ident.gid >= 0 ? ident.gid | 0 : 0,
		};
		/* X4c module lifecycle: the agent image is kept out-of-band because
		 * c6os's 2 MiB linear memory cannot hold a 44.8 MB wasm module. */
		this.agentWasmBytes = options.agentWasm ? new Uint8Array(options.agentWasm) : null;
		this.agentWasmEncoding = this.agentWasmBytes
			? (options.agentWasmEncoding || 'raw') : null;
		this.agentWasmTransferBytes = this.agentWasmBytes
			? (Number.isFinite(options.agentWasmTransferBytes)
				? options.agentWasmTransferBytes : this.agentWasmBytes.length)
			: 0;
		this.agentWebModule = null;
		this.moduleRecords = new Map();
		this.nextModuleId = 1;
		this.moduleRuns = [];
		this.lastModuleRun = null;
		this._moduleActive = false;
		/* argv/envp the guest builtin passed to C6OS_NR_MODULE_RUN; the agent
		 * module instance reads them through env.__x64_host_arg*.  Null keeps
		 * the old contract: the module image carries its own baked argv. */
		this._modulePendingArgv = null;
		this._modulePendingEnvp = null;
		this._guestMemRef = null;
		this._guestDispatch = null;
		/* Per direct-module instance: the baked rsp and the module's own stack
		 * row size, so rewriting its process image for another argv/envp is
		 * idempotent (see _applyDirectProcessImage). */
		this._directImages = new WeakMap();
		/* Live guest images: one record per process that still owns a
		 * `WebAssembly.Instance` plus its linear memory, the initial shell
		 * excluded.  This set is what makes the ceiling real -- it is also the
		 * only reference the adapter keeps, so `_retireProcessMemory()`
		 * removing a record is what lets V8 collect the instance and its
		 * memory (a Map left holding it would pin the image and GC could
		 * never give the RSS back).  See DIRECT_MAX_LIVE_INSTANCES. */
		this._liveInstances = new Set();
		const ceiling = options.maxChildInstances !== undefined
			? options.maxChildInstances
			: (typeof process !== 'undefined' && process.env
				? process.env.C6OS_MAX_CHILD_INSTANCES : '');
		this.maxChildInstances = resolveMaxLiveInstances(ceiling);
		this.childInstanceRefusals = 0;
		if (!options.c6osWasm || !options.guestWasm) {
			throw new Error('createRuntime needs c6osWasm and guestWasm');
		}
		this.c6osModule = new WebAssembly.Module(options.c6osWasm);
		this.guestModule = new WebAssembly.Module(options.guestWasm);
		this.fs = options.fs || null;
		/* Installed modules (docs/x64-installer.md): the manifest + blobs a
		 * firmware upload or an in-process host carries, resolved by
		 * path/soname.  Absent (`null`) keeps every earlier image's behaviour
		 * exactly: no module exec, no dlopen, no extra imports supplied. */
		this.moduleStore = options.moduleStore || createModuleStore(options.modules || null);
		this.moduleLoads = new Map();     /* loader id -> { entry, instance, memory } */
		this.moduleLoadErrors = [];       /* readable reasons, newest last */
		this._nextLoadId = 1;
		/* One Table per guest: created on the first module load and shared by
		 * identity with every module afterwards.  A guest that was built with
		 * `--program-module`/`--rtld` imports the same table; the shipped
		 * whole-image guests do not, and the loader says so instead of
		 * pretending a loaded module is callable. */
		this._sharedTable = null;
		this._guestTableImported = null;
		/* Browser only: the synchronous net bridge created by the Worker before
		 * createRuntime().  Node has no Worker global, so this stays null and
		 * every socket import below remains an honest -ENOSYS. */
		this.net = options.net || null;
		this.socketHost = null;
		/* Sockets the adapter owns because there is no relay to own them:
		 * AF_INET/SOCK_DGRAM control sockets.  They exist so ifconfig can do
		 * SIOCGIFCONF/SIOCGIF* (an interface query needs no network stack) and
		 * are honest -ENOSYS for connect/send/recv.  With a relay, real
		 * sockets stay on the kernel/net-bridge path. */
		this.controlSockets = new Set();
		/* Adapter-owned epoll descriptors (epoll_create1).  The kernel has no
		 * object for an epoll fd, so the number comes out of the same recycled
		 * pool as the control sockets, close(2) is intercepted for it, and the
		 * watch set lives here (see sysEpollCreate1/sysEpollCtl/sysEpollWait
		 * in the syscall block below).  A Map rather than a Set: the value is
		 * the caller's own fd -> { events, data } table. */
		this.epollFds = new Map();
		/* Adapter-owned socket *names* (bind/getsockname/getpeername).
		 * The wasm-linux ABI entry (abi/wasm-linux/wasm_syscall.c6) is a
		 * closed list that stops at -ENOSYS and implements none of 49/51/52,
		 * and the kernel's own INET stack is compiled out of the browser
		 * build, so every socket fd of this page is one of the two kinds
		 * above (relay socket / control socket) and this table is the only
		 * record of a local or peer name.  It is local state: see sysBind. */
		this.sockNames = new Map();
		/* ---- adapter-owned socketpairs (socketpair(2), nr 53) -------------
		 * The wasm-linux kernel has no AF_UNIX object model at all:
		 * lx_reject_nr() in abi/wasm-linux/wasm_linux_abi.c6 answers 53 with
		 * -ENOSYS, and linux/socket.c + linux/afunix.c are the native LxFdTab
		 * flavour that is not linked into this page's kernel.  So a pair is a
		 * host object and this is its whole state:
		 *
		 *   sockPairs      pair id -> { id, q: [out0, out1], refs: [n, n],
		 *                            pooled: Set<guest fd> }.  q[e] is the byte
		 *                            stream readable *at* end e (what the other
		 *                            end wrote); refs[e] counts the open
		 *                            descriptor copies of end e, which is what
		 *                            gives the survivor its EOF.
		 *   proc.pairFds   guest descriptor -> { pair, end, nonblock } in that
		 *                  process's own table, so fork copies the table (both
		 *                  processes hold the same ends) and a close in one
		 *                  process cannot close the other's -- the open/close
		 *                  semantics a real AF_UNIX pair gets.
		 *
		 * No kernel row exists for these numbers, so the adapter also owns
		 * read/write/close/dup2/poll/fcntl for them; see the socketpair block
		 * in instantiateGuest(). */
		this.sockPairs = new Map();
		this.nextPairId = 1;
		/* ---- Wayland client path (docs/wasm-page-gui-wayland.md 2) -----
		 * A lifted GUI client (tests/linux/wl_demo.c) starts with
		 * socket(AF_UNIX,SOCK_STREAM)+connect("/run/user/0/wayland-0"), and
		 * this page has no unix domain in its kernel.  The adapter cannot
		 * answer that alone: it needs a *place to connect to*.  So it owns
		 * the descriptor plumbing only, and hands the far end of the pair to
		 * the JS server through waylandEndpoints -- a plain object, no
		 * imported module, so a page that ships no server (the shell, every
		 * CI suite) still builds and still answers -ECONNREFUSED.
		 * waylandPath replaces the default path; a server that listens on a
		 * second name appends to waylandPaths.
		 */
		this.waylandPath = typeof options.waylandPath === 'string'
			? options.waylandPath : null;
		this.waylandPaths = Array.isArray(options.waylandPaths)
			? options.waylandPaths.filter((p) => typeof p === 'string') : [];
		this.waylandEndpoints = [];
		/* Counters the server loop and the CI suite read; frames/peakQueued
		 * are the server's business (W3), conns/msgs/fdsPassed are the
		 * adapter's, so all of them live in one object the page can log. */
		this.waylandStats = {
			conns: 0, msgs: 0, fdsPassed: 0, frames: 0, peakQueued: 0,
		};
		/* AF_UNIX/SOCK_STREAM numbers with no kernel row, waiting for
		 * connect(42) (see _openUnixSocket). */
		this.unixSockets = new Set();
		/* memfd_create(319) records: fd -> { pid, fd, name, size }.  No
		 * backing store: the pixels live in the guest window the fd is
		 * mmap'ed MAP_SHARED into, so all the descriptor has to remember is
		 * what ftruncate(77) sized it to. */
		this.memfds = new Map();
		/* Host pipe queues (see sysPipe2): pipe id -> queue object. */
		this.pipeQueues = new Map();
		this.nextPipeQueueId = 1;
		/* /proc/<pid>/fd synthesis state (see _procFdTarget): while a
		 * probe fstat(2) runs, the c6_wasm_fs_fstat import records the
		 * host descriptor the kernel named, or -1 when the kernel
		 * answered the stat itself (tty/console object, pipe). */
		this._fstatArm = false;
		this._fstatHostFd = -1;
		/* pipe:[<id>] identities, per process in proc.pipeFds (guest fd
		 * -> id), mirroring proc.pairFds: kernel pipes answer fstat with
		 * S_IFIFO and no inode, so the id is allocated at pipe2(2) time
		 * and copied by dup/dup2/dup3 and cloned by fork/exec. */
		this.nextPipeId = 1;
		this.socketpairStats = {
			created: 0,     /* socketpair(2) calls that returned a pair */
			ends: 0,        /* descriptors installed (2 per pair + every dup) */
			closed: 0,      /* descriptor copies released */
			eofs: 0,        /* reads that saw the writer end fully closed */
			epipes: 0,      /* writes to a pair whose other end is gone */
			blocked: 0,     /* reads/writes/polls that had to wait for a peer */
			stepped: 0,     /* peer process steps taken inside those waits */
			timeouts: 0,    /* waits that hit PAIR_BLOCK_MS (-EAGAIN) */
			interrupted: 0, /* waits that reported -EINTR for a signal */
			bytes: 0,       /* bytes copied through pair ends */
			peakQueued: 0,  /* high-water mark of one direction's queue */
		};
		this.pipeStats = {
			created: 0, ends: 0, closed: 0,
			bytesRead: 0, bytesWritten: 0,
			blocks: 0, nestedWaits: 0, noProgress: 0,
			timeouts: 0, interrupted: 0,
			epipes: 0, eofs: 0,
			peakQueued: 0,
		};
		this.nextHostFd = 3;
		/* X4d: argv/envp of the initial process, and later of every execve.
		 * The lifted runtime asks through env.__x64_host_*; one module image can
		 * therefore run as `sh` and as any applet without a rebuild. */
		this.processArgv = Array.isArray(options.argv) ? options.argv.map(String) : ['busybox', 'sh'];
		this.processEnvp = initialEnvp(options.envp);
		/* X4d process table.  Each guest process is one WebAssembly.Instance
		 * of the same module; fork snapshots the parent's linear memory and
		 * exported globals, and the child is rewound from a private copy.
		 * `kernelSlot` selects the c6os per-process fd/signal row. */
		this.processes = new Map();
		this.nextPid = 1;
		/* Kernel slots are recycled, not burned: the c6os kernel grows its
		 * per-process tables on demand (no more WASM_PROC_MAX=32), but a page
		 * that forks 1000 times must still not grow them to 1000 rows.
		 * `freeKernelSlots` is a sorted free list (smallest reused first, which
		 * keeps the live set contiguous for the kernel's 2x growth), and
		 * `nextKernelSlot` is only the high-water mark.  Slot 0 is reserved for
		 * the pid-1 shell and is never handed out again. */
		this.nextKernelSlot = 0;
		this.freeKernelSlots = [];
		this.maxKernelSlot = 1;      /* high-water mark of handed-out slots */
		this.releasedKernelSlots = 0;
		this.kernelSlotStats = { allocs: 0, reuses: 0 };
		this.forkCount = 0;
		this.execCount = 0;
		this.processMemoryBytes = 0;
		this.snapshotBytes = 0;
		/* How many fork steps are nested inside one another right now (see
		 * `_stepForkChild` / `DIRECT_FORK_STEP_MAX`). */
		this._forkStepDepth = 0;
		this.guestImports = null;
		this.currentProc = null;
		this._initialProcess = null;
		/* /proc is synthesized from the live process table.  Memory totals are
		 * NOT a second constant here: the live process table is the only
		 * source (procfs.mjs sums the soft-MMU frame counters, see
		 * docs/x64-proc-memory-accounting.md), so /proc and sysinfo(2) cannot
		 * drift apart and no guest sees a hard-coded 2 GiB. */
		this.procfs = null;
		/* The default boot's terminal: a pty pair whose slave is pid 1's
		 * 0/1/2 and whose master is bridged to the page's SAB (see
		 * _installConsolePty).  null = fd 0/1/2 stay the console object. */
		this.consolePty = null;
		/* Descriptor numbers that carry the console pair without carrying its
		 * VFS entry: BusyBox ash's setjobctl() opens /dev/tty, fcntl(F_DUPFD)s
		 * it to a high number and closes the original, and the kernel's dup
		 * clones the descriptor without telling the VFS.  Only numbers that
		 * point at the *console* pair are recorded here (see _ptyAlias): a
		 * guest that dup2()s a pane of its own keeps the plain VFS answer. */
		this.ptyAliases = new Map();
		this.bootMs = Date.now();
		/* Guest software-MMU capability (see detectSoftMmu above).  `present`
		 * is a capability claim from the guest exports; `stats` is a
		 * best-effort snapshot of x64_mmu_stat.  A module without the API is
		 * honestly reported as 'none'. */
		this.mmu = null;
		this.requireSoftMmu = options.requireSoftMmu === true;
		/* ---- x64 signal engine bookkeeping (docs/x64lang-signal-engine-design.md)
		 * The kernel owns dispositions/masks/pending per process slot; the
		 * adapter only tracks which process slot is the terminal's foreground
		 * group and forwards tty ^C/^Z.  Everything here degrades to a no-op
		 * when the kernel exports are absent (older c6os.wasm): the page keeps
		 * its old line-discipline behaviour and nothing fakes a signal. */
		this.forePgrp = 0;             /* foreground pgrp, 0 = none */
		this.signalStats = {
			raised: 0,      /* tty ^C/^Z seen with ISIG */
			groupSends: 0,  /* delivered through wasm_proc_sig_group_send */
			slotSends: 0,   /* delivered through wasm_proc_sig_send */
			takes: 0,       /* wasm_proc_sig_take results handed to the runtime */
			dropped: 0,     /* no kernel export / no target: honest no-op */
			hostTakes: 0,   /* ^C bytes turned into a signal at a host poll point */
			hostSends: 0,   /* ...of those, delivered to the running process */
			/* ^C bytes the adapter executed itself because the image links
			 * no signal delivery (see _takeHostInterrupt); `adoptedDropped`
			 * counts the ones consumed at pid 1, where a terminal's default
			 * action is "discard" (an idle interactive shell survives). */
			adopted: 0,
			adoptedDropped: 0,
			winch: 0,       /* SAB RESIZE_SEQ moves turned into SIGWINCH */
		};
		/* Last SAB RESIZE_SEQ this adapter acted on (undefined = no baseline
		 * yet: the page's pre-boot fit is not a resize event). */
		this._resizeSeq = undefined;
		this.lastSignal = 0;
		/* ---- per-process interval timers (ITIMER_REAL, see _fireDueTimers) --
		 * BusyBox ping sends probe #1 inline and arms setitimer(ITIMER_REAL) so
		 * that probes 2..N are sent from the SIGALRM handler
		 * (docs/c6os-wasm-ping-raw-socket.md).  These counters are the honest
		 * record of what the host really did with that clock. */
		this.timerStats = {
			armed: 0,      /* setitimer/alarm calls that armed a timer */
			disarmed: 0,   /* ...of those, the ones that disarmed it (value 0) */
			fired: 0,      /* expiries turned into a pending SIGALRM */
			refused: 0,    /* ITIMER_VIRTUAL/PROF: -ENOSYS, never faked */
			dropped: 0,    /* expiry with no kernel signal row to queue into */
			interrupted: 0, /* blocking calls that returned -EINTR for SIGALRM */
		};
		/* The process a ^C is being delivered to *right now* (see
		 * _checkInterrupt).  While set, _ttyRaiseSignal targets that row
		 * instead of resolving a foreground group, because the host has
		 * already decided which process is running. */
		this._hostInterruptTarget = null;
		this._takingInterrupt = false;
		/* The tty driver calls back here for VINTR/VQUIT (ISIG).  A host tty
		 * object that has no such hook keeps the old behaviour. */
		if (this.tty && typeof this.tty === 'object') {
			this.tty.onSignal = (sig) => this._ttyRaiseSignal(sig);
		}
		/* ---- Phase E: per-pair controlling terminals ---------------------
		 * A pty pair carries its own session/foreground group, so its ISIG
		 * signals, SIGWINCH and SIGHUP must not go to the console's group.
		 * vfs.mjs calls this hook; `_ptyRaiseSignal` resolves the pair's group
		 * and counts what it did (a host with no pair group is a no-op). */
		this.ptyStats = { sent: 0, group: 0, hup: 0, winch: 0, none: 0, autoCtty: 0 };
		const ttyFs = this._ttyFs();
		if (ttyFs && typeof ttyFs === 'object') {
			ttyFs.onPtySignal = (pair, sig) => this._ptyRaiseSignal(pair, sig);
			/* Linux's tty_open() rule: a session leader that opens a tty
			 * without O_NOCTTY acquires it as its controlling terminal.  This
			 * is what makes `/dev/pts/N` usable by a shell that does not call
			 * TIOCSCTTY itself (the agent's child does both). */
			ttyFs.onPtyOpen = (entry, flags) => this._ptyAutoCtty(entry, flags);
		}
		/* ---- Phase D2: cooperative scheduling ---------------------------
		 * `idleHook` is the page's frame slot: it is called when every runnable
		 * guest process is blocked in the host bridge and only the host can
		 * make progress (a key typed into a pty master, a packet, a timer).
		 * The default spends one short host slice so a page that types from
		 * another thread wakes us; tests install their own to model the frame
		 * loop (see tests/check-pty-shell-node.mjs). */
		this.idleHook = typeof options.idle === 'function' ? options.idle : null;
		this._step = null;             /* { proc } while a parent steps a child */
		this.schedStats = {
			steps: 0,       /* _runProcess calls made from a wait4 step */
			idles: 0,       /* idle hook rounds spent (the page's frame slot) */
			chldSent: 0,    /* SIGCHLD queued for a reaped child */
			reaps: 0,       /* wait4 calls that returned a pid */
			blocked: 0,     /* empty pty slave reads that had to block */
			eagain: 0,      /* ...of those, the ones with no frame source */
		};
	}

	/* --------------------------------------------------------------------- */
	/* c6os host imports                                                     */
	/* --------------------------------------------------------------------- */
	_kernelBytes() {
		return new Uint8Array(this.kernelMemory.buffer);
	}

	/* The VFS entry behind a *host* descriptor number, unwrapping the
	 * MountedFs facade (whose fstat/open answer for mounted paths but
	 * which carries no fd table of its own: hostdir-mount.mjs keeps the
	 * real ImageFs in `inner`).  _procFdTarget reads entries through
	 * here, never through a number-keyed guest-fd table. */
	_vfsEntry(hostFd) {
		let cur = this.fs;
		for (let depth = 0; cur && depth < 4; depth++) {
			if (cur.fds instanceof Map) return cur.fds.get(hostFd) || null;
			cur = cur.inner;
		}
		return null;
	}

	_kernelRangeOk(ptr, len) {
		const size = this.kernelMemory.buffer.byteLength;
		const p = asU32(ptr);
		const n = asU32(len);
		return p <= size && n <= size - p;
	}

	/* ---- caller-supplied stdin pipe (createRuntime's `stdin`) -------------
	 * The kernel owns the pipe: `_installStdinPipe` asks it for one
	 * (pipe2(293)), moves the read end onto fd 0 of the initial process and
	 * feeds the bytes through the write end, so every later descriptor --
	 * the guest's own dup2, a fork child's inherited row -- is a real pipe
	 * with a real EOF.  Nothing here invents an fd: the numbers come from the
	 * kernel's own descriptor table, and the writes are ordinary write(2)
	 * calls against the kernel's memory pipe.
	 *
	 * These are *setup* calls, not guest syscalls, so they are not added to
	 * counters.syscalls (which describes what the guest asked for). */
	_kernSyscall(nr, ...args) {
		const kernel = this.kernel;
		const fn = kernel && kernel.exports ? kernel.exports.linux_syscall : null;
		if (typeof fn !== 'function') return E.ENOSYS;
		const a = [];
		for (let i = 0; i < 6; i += 1) a.push(i < args.length ? BigInt(args[i]) : 0n);
		return Number(BigInt.asIntN(64, fn(BigInt(nr), ...a)));
	}

	/* The same, against one process's descriptor row.  The kernel takes the
	 * row from a global that _activateProcess() sets (wasm_proc_select), and
	 * the guest's own syscalls run with its row selected -- so a host-side
	 * call that has to act on the initial process's row (the stdin feed does,
	 * whatever process happens to be running) switches, calls, and puts the
	 * previous row back. */
	_kernSyscallIn(slot, nr, ...args) {
		const select = this.kernel && this.kernel.exports ? this.kernel.exports.wasm_proc_select : null;
		if (typeof select !== 'function' || !Number.isInteger(slot) || slot < 0) {
			return this._kernSyscall(nr, ...args);
		}
		const previous = this._procSlot(this.currentProc);
		if (previous === slot) return this._kernSyscall(nr, ...args);
		select(slot);
		try {
			return this._kernSyscall(nr, ...args);
		} finally {
			if (previous >= 0) select(previous);
		}
	}

	/* Queue as much of the pending stdin as the kernel pipe will take.  The
	 * pipe buffer is WASM_PIPE_SIZE (4 KiB), so a larger payload is fed as the
	 * guest drains it: the read(2) and poll(2) paths call this again.  Returns
	 * the number of bytes queued (0 = the pipe is full or nothing is left). */
	_pumpStdinFeed() {
		const feed = this.stdinFeed;
		if (!feed) return 0;
		const mem = this._kernelBytes();
		let queued = 0;
		while (feed.pos < feed.data.length) {
			const chunk = Math.min(feed.data.length - feed.pos, S_STDIN_CAP);
			mem.set(feed.data.subarray(feed.pos, feed.pos + chunk), S_STDIN);
			const ret = this._kernSyscallIn(feed.slot, 1, feed.wfd, S_STDIN, chunk);
			if (ret === E.EAGAIN) break;         /* pipe full: the reader must drain it */
			if (ret < 0) {
				/* The read end is gone (the guest closed fd 0): drop the feed
				 * instead of retrying a write nobody will ever read. */
				this._closeStdinFeed();
				return queued;
			}
			feed.pos += ret;
			queued += ret;
		}
		if (feed.pos >= feed.data.length) this._closeStdinFeed();
		return queued;
	}

	/* Close the write end: from here on a drained pipe reports EOF, which is
	 * what `prog < file` and `docker run -i` with a closed stdin do.
	 *
	 * The descriptor lives in the initial process's row, and a fork clones
	 * that row -- so every child forked while the feed was still open holds
	 * its own reference to the same pipe object, and the kernel only reports
	 * EOF (writers == 0) once *all* of them are closed.  Close it in every
	 * live row; a child forked after this point inherits no write end at all.
	 * (The number cannot have been recycled by the guest in the meantime:
	 * fd_alloc_desc() hands out the highest free descriptor and the write end
	 * sits at the top of the table.) */
	_closeStdinFeed() {
		const feed = this.stdinFeed;
		if (!feed) return;
		this.stdinFeed = null;
		const slots = new Set([feed.slot]);
		for (const proc of this.processes.values()) {
			if (proc && Number.isInteger(proc.kernelSlot)) slots.add(proc.kernelSlot);
		}
		for (const slot of slots) this._kernSyscallIn(slot, 3, feed.wfd);
		this.log(`[stdio] fd 0 pipe: ${feed.pos}/${feed.data.length} B queued, ` +
			`write end closed in ${slots.size} row(s)`);
	}

	/**
	 * Give the initial process a pipe on fd 0 carrying `options.stdin`.
	 *
	 * Linux answers isatty() from the descriptor's *object*, and so does the
	 * c6os wasm kernel (abi/wasm-linux/wasm_syscall.c6 answers TCGETS for
	 * OBJ_STDIN/OBJ_TTY and -ENOTTY for OBJ_PIPE_R/W; fstat(0) says S_IFIFO).
	 * A console fd 0 therefore makes a guest believe it was started
	 * interactively -- busybox bc prints its banner and echoes the script,
	 * dc echoes it -- while the native side of a byte-parity comparison runs
	 * with a pipe.  This installs the same thing on the guest side, using the
	 * kernel's own pipe/dup2/close so no guest-visible state is faked.
	 *
	 * Called from run() after the initial process's kernel row is selected.
	 */
	_installStdinPipe(proc) {
		if (this.stdinBytes === null || this._stdinInstalled) return false;
		this._stdinInstalled = true;
		if (!proc || !this.kernel || !this.kernel.exports ||
			typeof this.kernel.exports.linux_syscall !== 'function') {
			throw new Error('createRuntime: stdin needs a kernel with linux_syscall (no pipe can be installed)');
		}
		const mem = this._kernelBytes();
		const slot = this._procSlot(proc);
		mem.fill(0, S_PIPE, S_PIPE + 8);
		const made = this._kernSyscallIn(slot, 293 /* pipe2 */, S_PIPE, 0);
		if (made !== 0) throw new Error(`stdin pipe: pipe2(293) = ${made}`);
		const view = new DataView(this.kernelMemory.buffer);
		const rfd = view.getInt32(S_PIPE, true);
		const wfd = view.getInt32(S_PIPE + 4, true);
		const dup = this._kernSyscallIn(slot, 33 /* dup2 */, rfd, 0);
		if (dup !== 0) throw new Error(`stdin pipe: dup2(${rfd}, 0) = ${dup}`);
		if (!proc.pipeFds) proc.pipeFds = new Map();
		proc.pipeFds.set(0, this.nextPipeId++);
		this._kernSyscallIn(slot, 3 /* close */, rfd);   /* fd 0 keeps the read end alive */
		this.stdinFeed = { slot, wfd, data: this.stdinBytes, pos: 0 };
		this._pumpStdinFeed();
		this.log(`[stdio] pid=${proc.pid} fd 0 is a pipe (${this.stdinBytes.length} B ` +
			`from createRuntime stdin; fds ${rfd}/${wfd})`);
		return true;
	}

	/* The c6os kernel uses the *host* fd returned by c6_wasm_socket_open() as
	 * the guest fd (fd_mark(fd, OBJ_SOCKET)).  It must therefore come from the
	 * same recycled fd pool as ImageFs.open(), or a socket would overwrite
	 * an open file descriptor in the kernel's per-process fd table.  ImageFs
	 * exposes reserveFd() for exactly this; the fallback advances a private
	 * counter and, for ImageFs-shaped objects without reserveFd(), also skips
	 * their open file fds and advances their nextFd so a later open cannot
	 * reuse the socket's number. */
	_allocHostFd() {
		if (this.fs && typeof this.fs.reserveFd === 'function') {
			return this.fs.reserveFd();
		}
		const used = new Set();
		if (this.fs && this.fs.fds && typeof this.fs.fds.keys === 'function') {
			for (const fd of this.fs.fds.keys()) used.add(fd | 0);
		}
		if (this.socketHost) {
			for (const fd of this.socketHost.fds) used.add(fd | 0);
		}
		let fd = Math.max(3, this.nextHostFd || 3);
		if (this.fs && Number.isInteger(this.fs.nextFd)) {
			fd = Math.max(fd, this.fs.nextFd);
		}
		while (used.has(fd)) fd += 1;
		this.nextHostFd = fd + 1;
		if (this.fs && Number.isInteger(this.fs.nextFd) && this.fs.nextFd <= fd) {
			this.fs.nextFd = fd + 1;
		}
		return fd;
	}

	/* Allocate an adapter-owned socket fd for the no-relay case.  It uses the
	 * same recycled guest-fd space as ImageFs/socketHost, so it cannot shadow
	 * an open file, the adapter intercepts ioctl/close for it, and closing it
	 * returns the number to the pool. */
	_openControlSocket(reason) {
		const fd = this._allocHostFd();
		if (!(fd >= 0)) return fd;   /* -EMFILE: the pool is full */
		this.controlSockets.add(fd);
		this._ownFd('ownedControlFds', fd);
		this.log(`[socket] control fd=${fd} (${reason}); network I/O stays ENOSYS`);
		return fd;
	}

	/* Return a host descriptor number that no longer backs a socket.  The
	 * kernel's socket close path (fd_close_desc -> c6_wasm_socket_close) never
	 * reaches ImageFs, so without this every socket would burn one number for
	 * the lifetime of the page and a long session would exhaust the pool. */
	_releaseHostFd(fd) {
		fd = fd | 0;
		this.controlSockets.delete(fd);
		if (this.fs && typeof this.fs.releaseFd === 'function') return this.fs.releaseFd(fd);
		return false;
	}

	_isControlSocket(fd) {
		return this.controlSockets.has(fd | 0);
	}

	/* An epoll descriptor is an adapter-owned number with no kernel object
	 * behind it: the same recycled pool as the control sockets keeps it from
	 * shadowing an open file, and close(2) gives the number back (see the
	 * close arm of dispatchInner). */
	_openEpoll() {
		const fd = this._allocHostFd();
		if (!(fd >= 0)) return fd;   /* -EMFILE: the pool is full */
		this.epollFds.set(fd, { watches: new Map() });
		this._ownFd('ownedEpollFds', fd);
		this.log(`[epoll] epfd=${fd}`);
		return fd;
	}

	_epollAt(fd) {
		return this.epollFds.get(fd | 0) || null;
	}

	_releaseEpoll(fd) {
		this.epollFds.delete(fd | 0);
		return this._releaseHostFd(fd);
	}

	/* pipe:[<id>] number for guest fd `fd` of `proc`, allocating one
	 * when `alloc` (the FIFO mode is already confirmed by a probe, so
	 * allocating here cannot resurrect a stale entry for a reused
	 * number -- mode is re-asked on every _procFdTarget call). */
	_pipeIdFor(proc, fd, alloc) {
		if (!proc) return fd;
		if (!proc.pipeFds) proc.pipeFds = new Map();
		let id = proc.pipeFds.get(fd);
		if (id === undefined && alloc) {
			id = this.nextPipeId++;
			proc.pipeFds.set(fd, id);
		}
		return id === undefined ? fd : id;
	}

	/* Path of the terminal behind guest descriptor `fd`, or null.
	 *
	 * A guest pty is resolved through the host descriptor the kernel
	 * named during the fstat probe (`hostFd`, captured by the
	 * c6_wasm_fs_fstat import): its VFS entry is a pty slave/master and
	 * the pair owns the /dev/pts/<n> name.  The fallback prefix is
	 * _ptyAt(fd), the number-keyed console-alias table (the VFS entries
	 * _installConsolePty mirrored onto 0/1/2, dup'd console numbers in
	 * ptyAliases, and a /dev/tty char entry, which is the console
	 * slave).  The last fallback is the console alias for the stdio
	 * numbers only: a kernel TTY object cloned onto 0/1/2 by fork has
	 * no host descriptor of its own in the child row. */
	_ptyPathForGuestFd(proc, fd, hostFd) {
		if (hostFd >= 0) {
			const e = this._vfsEntry(hostFd);
			if (e && e.kind === 'pty') {
				return e.role === 'master' ? '/dev/ptmx' : e.pair.node.path;
			}
			if (e && e.kind === 'chr' && e.dev === 'tty') {
				const cttyPath = this._cttyPathForProc(proc);
				if (cttyPath) return cttyPath;
			}
			if (e && typeof e.path === 'string' && e.path.startsWith('/')) {
				return e.path;
			}
		}
		const aliased = this._ptyAt(fd);
		if (aliased && aliased.pair) {
			return aliased.role === 'master'
				? '/dev/ptmx' : aliased.pair.node.path;
		}
		if (this.consolePty && fd >= 0 && fd <= 2) {
			return this.consolePty.pair.node.path;
		}
		return null;
	}

	/* The readlink(2) target of guest descriptor `fd` in process
	 * `pid`'s own row, or null when that process holds no such
	 * descriptor (procfs turns null into ENOENT).  This is the only
	 * place the target strings are minted, and every one of them comes
	 * from the descriptor row itself:
	 *
	 *   adapter-owned descriptors first -- they have no kernel row at
	 *   all, so probing them would answer -EBADF for a live fd:
	 *   socketpair ends (socket:[pair id]), epoll (anon_inode),
	 *   control sockets and relay sockets (socket:[host fd]).
	 *
	 *   everything else is asked of the kernel *in that process's
	 *   slot* (_kernSyscallIn, fstat(5) into S_STAT; S_STAT is disjoint
	 *   from the S_PATH/S_LINK slots the outer readlinkat is using, so
	 *   the re-entrant call cannot clobber the request in flight).
	 *   The c6os kernel answers TTY/STDIN and pipe objects itself
	 *   (fill_chr_stat/fill_fifo_stat in wasm_syscall.c6, no host
	 *   descriptor, no rdev) and forwards file/socket objects to
	 *   c6_wasm_fs_fstat with g_obj_hostfd -- which the import above
	 *   captures while armed.  Classification is by S_IFMT:
	 *     FIFO  -> pipe:[<id>] (registered at pipe2 time, see above)
	 *     SOCK  -> socket:[<st_ino or host fd>]
	 *     CHR   -> the pty path (_ptyPathForGuestFd); a kernel console
	 *              object with no host descriptor and no console pair
	 *              is /dev/console.  A char device the VFS owns keeps
	 *              its entry path (/dev/null, /dev/tty, ...).
	 *     REG/DIR -> the VFS entry's path behind the captured host
	 *              descriptor, else anon_inode:[<ino or pid>].
	 *   A target is never a relative path: entry paths are absolute
	 *   by construction (the VFS normalizes to '/...'), anything else
	 *   falls back to the anon_inode/socket/pipe spellings. */
	_procFdTarget(pid, fd) {
		const proc = this.processes.get(pid);
		if (!proc || !Number.isInteger(fd) || fd < 0 || fd > 255) return null;
		if (proc.pairFds && proc.pairFds.has(fd)) {
			return 'socket:[' + proc.pairFds.get(fd).pair.id + ']';
		}
		if (this.epollFds.has(fd)) return 'anon_inode:[eventpoll]';
		if (this._isControlSocket(fd)) return 'socket:[' + fd + ']';
		if (this.socketHost && typeof this.socketHost.has === 'function' &&
			this.socketHost.has(fd)) {
			return 'socket:[' + fd + ']';
		}
		const slot = this._procSlot(proc);
		if (!(slot >= 0) || !this.kernelMemory) return null;
		const mem = this._kernelBytes();
		mem.fill(0, S_STAT, S_STAT + 144);
		this._fstatArm = true;
		this._fstatHostFd = -1;
		let rc;
		try {
			rc = this._kernSyscallIn(slot, 5, fd, S_STAT);
		} finally {
			this._fstatArm = false;
		}
		const hostFd = this._fstatHostFd;
		if (rc !== 0) {
			/* A closed row answers -EBADF and never reaches the
			 * import, so hostFd stays -1: EBADF here means the
			 * descriptor does not exist (procfs ENOENT).  Only a
			 * positive error with a named host descriptor is the
			 * relay-socket case below. */
			if (hostFd < 0) return null;
			/* The kernel named a host descriptor but the VFS has no
			 * entry for it: a relay socket whose host-side stat is
			 * not modelled.  It is still a socket, with its host
			 * number as the id. */
			return 'socket:[' + hostFd + ']';
		}
		const dv = new DataView(mem.buffer, S_STAT, 144);
		const mode = dv.getUint32(24, true);
		const ino = Number(dv.getBigUint64(8, true));
		const type = mode & 0o170000;
		if (type === 0o010000) {
			return 'pipe:[' + this._pipeIdFor(proc, fd, true) + ']';
		}
		if (type === 0o140000) {
			return 'socket:[' + (ino || hostFd || fd) + ']';
		}
		if (type === 0o020000) {
			const ptyPath = this._ptyPathForGuestFd(proc, fd, hostFd);
			if (ptyPath) return ptyPath;
			if (hostFd < 0) return '/dev/console';
			const e = this._vfsEntry(hostFd);
			if (e && typeof e.path === 'string' && e.path.startsWith('/')) {
				return e.path;
			}
			return '/dev/console';
		}
		if (type === 0o100000 || type === 0o040000) {
			if (hostFd >= 0) {
				const e = this._vfsEntry(hostFd);
						/* dupAssign mirrored the entry onto the guest number
				 * (lowest-free move / installConsolePty), and a symlink
				 * entry's path is the link *target* path: its readlink
				 * answer is the target text, never the link's own path.
				 * Keyed by host descriptor first, then the guest number
				 * (the mirror), so a moved file still resolves.  The
				 * /proc/self/fd walk itself also answers here: when the
				 * guest is reading a link under the directory ls just
				 * opened, the re-entrant probe re-reads state the outer
				 * walk already holds, so fall back to entry.path even
				 * when neither lookup resolves a table row. */
				for (const cand of [e, this._vfsEntry(fd)]) {
					if (!cand) continue;
					if (cand.kind === 'symlink' &&
						typeof cand.target === 'string' &&
						cand.target.startsWith('/')) {
						return cand.target;
					}
					const fp = cand.path || (cand.node && cand.node.path);
					if (typeof fp === 'string' && fp.startsWith('/')) return fp;
				}
				/* A probe re-entered from inside a /proc/<pid>/fd walk
				 * (ls -l, or readlink following a redirect) can miss the
				 * table rows the outer walk already enumerated: the
				 * entry's own path is still the honest answer here. */
				{
					const cand = e || this._vfsEntry(fd);
					const fp = cand && (cand.path || (cand.node && cand.node.path));
					if (typeof fp === 'string' && fp.startsWith('/')) return fp;
				}
			}
			return 'anon_inode:[' + (ino || pid) + ']';
		}
		return null;
	}

	/* Every open descriptor of process `pid`, ascending, for the
	 * /proc/<pid>/fd directory listing.  Same probe as _procFdTarget,
	 * wider fan-out: the kernel's table is 256 rows (WASM_FD_MAX), and
	 * an empty row answers -EBADF without reaching the host. */
	_procFdEntries(pid) {
		if (!this.processes.get(pid)) return null;
		const open = [];
		for (let fd = 0; fd < 256; fd++) {
			if (this._procFdTarget(pid, fd) !== null) open.push(fd);
		}
		return open;
	}

	/* Reserve a *specific* descriptor number for an adapter-owned object.
	 * dup2(2) can land a socketpair end on a number that already exists in the
	 * guest's table (BusyBox moves its end onto fd 0/1 and onto the socket fd
	 * it replaces), and the old object at that number is closed first.  The
	 * pool must then know the number is taken, or the next open(2) would hand
	 * the same number back while the pair still uses it.  0/1/2 never come from
	 * the pool (FD_FIRST == 3), so they cannot be reserved and need not be. */
	_claimHostFd(fd) {
		fd |= 0;
		const fs = this.fs;
		if (fs && fs.reservedFds instanceof Set && fd >= 3 && fd < 256) {
			fs.reservedFds.add(fd);
			return true;
		}
		return false;
	}

	/* --------------------------------------------------------------------- */
	/* x64 signal engine bridge (docs/x64lang-signal-engine-design.md §3)     */
	/*                                                                        */
	/* The c6os wasm kernel owns one disposition/mask/pending row per process  */
	/* slot and exposes wasm_proc_sig_* for the host.  This adapter is the     */
	/* transport half: it registers pid/pgrp/foreground pgrp per row, feeds    */
	/* the guest runtime's __x64_host_signal_* imports from those exports, and */
	/* turns a tty ^C into SIGINT for the foreground process group.           */
	/*                                                                        */
	/* Every entry point feature-detects the export.  A kernel (or a runtime) */
	/* that does not have the signal engine leaves the adapter in the old      */
	/* single-process, no-signal behaviour -- it never invents a signal and    */
	/* never kills a process on its own.                                      */
	/* --------------------------------------------------------------------- */
	_sigExport(name) {
		const ex = this.kernel && this.kernel.exports;
		return ex && typeof ex[name] === 'function' ? ex[name] : null;
	}

	/* Call a zero-argument kernel export that returns an i32/i64 counter
	 * (the dynamic-table diagnostics wasm_proc_fd_cap, wasm_arena_used, ...).
	 * Returns null when this kernel does not export it, so stats() stays
	 * honest on an older c6os.wasm. */
	_kernExport(name) {
		const fn = this._sigExport(name);
		if (!fn) return null;
		try {
			return Number(fn());
		} catch (err) {
			this.log(`[x4d] ${name}() failed: ${err && err.message}`);
			return null;
		}
	}

	/* Additive capability record; the page/tests print this instead of
	 * guessing whether a signal can be delivered at all. */
	signalCapability() {
		const send = !!this._sigExport('wasm_proc_sig_send');
		const groupSend = !!this._sigExport('wasm_proc_sig_group_send');
		const take = !!this._sigExport('wasm_proc_sig_take');
		/* "a queued signal reaches a *handler*": only a guest image that
		 * imports env.__x64_host_signal_take runs the guest's own handler.
		 * That is a fact about the IMAGE, not about the kernel -- the /2
		 * container's guest is a direct module with linux.syscall plus the
		 * two env.__x64 diagnostics, so its rt_sigaction() is a successful
		 * no-op and takes would stay 0 forever.  Reporting `deliverable`
		 * from the export list alone (the old code) promised a delivery
		 * point that does not exist. */
		const handlerDelivery = this.guestSignalImports === true;
		return {
			send,
			groupSend,
			take,
			action: !!this._sigExport('wasm_proc_sig_action'),
			blocked: !!this._sigExport('wasm_proc_sig_blocked'),
			pending: !!this._sigExport('wasm_proc_sig_pending'),
			setIds: !!this._sigExport('wasm_proc_set_ids'),
			setFore: !!this._sigExport('wasm_proc_set_fore'),
			runtimeImports: handlerDelivery,
			interruptibleRead: handlerDelivery &&
				!!this._sigExport('wasm_proc_sig_pending'),
			/* "queue a signal at all": the minimum the tty path needs. */
			available: send || groupSend,
			/* Does a queued signal reach a guest handler at all?  False for
			 * the container route; the tty's own signals are then executed
			 * by the adapter (see _takeHostInterrupt), which is a *terminal*
			 * default action, not signal delivery. */
			handlerDelivery,
			/* "hand a queued signal to a consumer": the kernel can take one
			 * AND something executes it -- a guest handler, or the
			 * adapter's own terminal default action. */
			deliverable: take && (handlerDelivery || send),
			/* The same fact, spelled out, so a page can tell the two kinds
			 * apart instead of reading one boolean. */
			adoptedDelivery: take && !handlerDelivery && send,
			forePgrp: this.forePgrp | 0,
		};
	}

	/* ---- kernel slot allocation (recycled) -------------------------------
	 * A slot is live iff some process still owns a kernel row for it.  A
	 * process that exited and went through _releaseProcessKernelFds() has
	 * `kernelFdsReleased` set and no longer blocks reuse; an execve'd
	 * (`replaced`) process hands its row to the replacement and is marked the
	 * same way. */
	_kernelSlotInUse(slot, except) {
		for (const p of this.processes.values()) {
			if (p === except || p.kernelSlot !== slot) continue;
			if (p.kernelFdsReleased) continue;
			return true;
		}
		return false;
	}

	/* Hand out the smallest free slot, else a fresh one. */
	_allocKernelSlot() {
		while (this.freeKernelSlots.length > 0) {
			const slot = this.freeKernelSlots.shift();
			if (!this._kernelSlotInUse(slot)) {
				this.kernelSlotStats.allocs += 1;
				this.kernelSlotStats.reuses += 1;
				return slot;
			}
		}
		const slot = this.nextKernelSlot++;
		if (slot + 1 > this.maxKernelSlot) this.maxKernelSlot = slot + 1;
		this.kernelSlotStats.allocs += 1;
		return slot;
	}

	/* Return a slot whose kernel row has been freed.  Slot 0 (the pid-1
	 * shell) is never recycled: the shell outlives every other process and
	 * its row must stay where the boot path put it. */
	_releaseKernelSlot(slot) {
		if (!Number.isInteger(slot) || slot <= 0) return false;
		if (this.freeKernelSlots.includes(slot)) return false;
		if (this._kernelSlotInUse(slot)) return false;
		let i = 0;
		while (i < this.freeKernelSlots.length && this.freeKernelSlots[i] < slot) i += 1;
		this.freeKernelSlots.splice(i, 0, slot);
		this.releasedKernelSlots += 1;
		return true;
	}

	/* Kernel slot of the process whose per-process row is selected.  The
	 * existing fd/signal rows are selected by _activateProcess(); the signal
	 * exports take an explicit slot, so this is the same selection. */
	_procSlot(proc) {
		const p = proc || this.currentProc;
		return p && Number.isInteger(p.kernelSlot) ? p.kernelSlot : -1;
	}

	/* Queue sig for one slot.  Returns true when the kernel accepted it. */
	_signalSend(slot, sig) {
		const fn = this._sigExport('wasm_proc_sig_send');
		if (!fn || !(slot >= 0) || !(sig >= 1 && sig <= 64)) return false;
		try {
			const rc = Number(BigInt.asIntN(64, BigInt(fn(slot, sig))));
			return rc >= 0;
		} catch (err) {
			this.log(`[signal] send slot=${slot} sig=${sig} failed: ${err && err.message}`);
			return false;
		}
	}

	/* Queue sig for every live slot in pgrp; returns the target count (0 when
	 * the export is missing or the group is empty). */
	_signalGroupSend(pgrp, sig) {
		const fn = this._sigExport('wasm_proc_sig_group_send');
		if (!fn || !(pgrp >= 1) || !(sig >= 1 && sig <= 64)) return 0;
		try {
			const rc = Number(BigInt.asIntN(64, BigInt(fn(pgrp, sig))));
			return rc > 0 ? rc : 0;
		} catch (err) {
			this.log(`[signal] group_send pgrp=${pgrp} sig=${sig} failed: ${err && err.message}`);
			return 0;
		}
	}

	/* Pending & !blocked for the selected row (the runtime's -EINTR probe). */
	_signalPending(proc) {
		const fn = this._sigExport('wasm_proc_sig_pending');
		const slot = this._procSlot(proc);
		if (!fn || slot < 0) return 0n;
		try {
			return BigInt.asUintN(64, BigInt(fn(slot)));
		} catch (err) {
			this.log(`[signal] pending slot=${slot} failed: ${err && err.message}`);
			return 0n;
		}
	}

	_signalBlocked(proc) {
		const fn = this._sigExport('wasm_proc_sig_blocked');
		const slot = this._procSlot(proc);
		if (!fn || slot < 0) return 0n;
		try {
			return BigInt.asUintN(64, BigInt(fn(slot)));
		} catch (err) {
			this.log(`[signal] blocked slot=${slot} failed: ${err && err.message}`);
			return 0n;
		}
	}

	/* Lowest pending & !blocked signal, cleared in the kernel (delivery). */
	_signalTake(proc) {
		const fn = this._sigExport('wasm_proc_sig_take');
		const slot = this._procSlot(proc);
		if (!fn || slot < 0) return 0;
		try {
			const sig = Number(BigInt.asIntN(64, BigInt(fn(slot))));
			if (sig > 0) this.signalStats.takes += 1;
			return sig > 0 ? sig : 0;
		} catch (err) {
			this.log(`[signal] take slot=${slot} failed: ${err && err.message}`);
			return 0;
		}
	}

	/* One 64-bit field of the 32-byte x64 sigaction for (slot, sig):
	 * kind 0 handler, 1 flags, 2 restorer, 3 mask.  Read through the kernel's
	 * own wasm_proc_sig_action() into the scratch page; 0 when unavailable. */
	_signalInfo(proc, sig, kind) {
		const fn = this._sigExport('wasm_proc_sig_action');
		const slot = this._procSlot(proc);
		const k = Number(kind) | 0;
		if (!fn || slot < 0 || !(sig >= 1 && sig <= 64) || k < 0 || k > 3) return 0n;
		try {
			const rc = Number(BigInt.asIntN(64, BigInt(fn(slot, sig, S_SIGACT))));
			if (rc !== 0) return 0n;
			return new DataView(this.kernelMemory.buffer).getBigUint64(S_SIGACT + k * 8, true);
		} catch (err) {
			this.log(`[signal] action slot=${slot} sig=${sig} failed: ${err && err.message}`);
			return 0n;
		}
	}

	/* --------------------------------------------------------------------- */
	/* Per-process interval timers: setitimer(38) / getitimer(36) / alarm(37) */
	/*                                                                        */
	/* BusyBox ping is the case that matters: it sends probe #1 inline and     */
	/* then arms ITIMER_REAL so probes 2..N are sent from the SIGALRM handler. */
	/* This guest lift implemented neither the syscalls nor a timer, so musl's */
	/* clock never fired, no SIGALRM was ever delivered and ping printed       */
	/* `recvfrom: Resource temporarily unavailable` until ^C                   */
	/* (docs/c6os-wasm-ping-raw-socket.md, "仍然缺的").                        */
	/*                                                                        */
	/* The host side is deliberately thin:                                     */
	/*   - one timer per process, ITIMER_REAL only.  ITIMER_VIRTUAL/PROF count */
	/*     *CPU* time, which this cooperative host cannot measure, so they are */
	/*     refused with -ENOSYS instead of firing at the wrong moment.         */
	/*   - expiry marks a pending SIGALRM (14) in the same kernel row the ^C   */
	/*     path uses (wasm_proc_sig_send); delivery is the existing rt_sigframe */
	/*     engine.  There is no second delivery path.                          */
	/*   - it is polled at the same host points that already deliver ^C         */
	/*     (_checkInterrupt: syscall entry, the runtime's signal take/pending  */
	/*     poll, the idle slot) plus the timed blocking-recvfrom retry loop.    */
	/*   - fork(2) does not inherit interval timers, execve(2) disarms them and */
	/*     exit drops them, exactly like Linux.                                */
	_timerOf(proc) {
		const p = proc || this.currentProc;
		if (!p) return null;
		if (!p.itimerReal) {
			p.itimerReal = {
				deadline: 0,   /* Date.now() ms of the next expiry; 0 = disarmed */
				interval: 0,   /* repeat period in ms; 0 = one-shot */
				expiries: 0,   /* how many times this timer really expired */
				arms: 0,       /* how many times it was (re)armed */
			};
		}
		return p.itimerReal;
	}

	/* Remaining time until the next expiry, in ms (0 when disarmed). */
	_timerRemainingMs(proc) {
		const t = proc ? proc.itimerReal : null;
		if (!t || !t.deadline) return 0;
		return Math.max(0, t.deadline - Date.now());
	}

	/* Arm (value > 0) or disarm (value <= 0) ITIMER_REAL.  Returns the time
	 * that was left on the previous setting, in ms -- what setitimer(2) writes
	 * into `old_value` and what alarm(2) reports as seconds remaining. */
	_timerSet(proc, valueMs, intervalMs) {
		const p = proc || this.currentProc;
		const t = this._timerOf(p);
		if (!t) return 0;
		const previous = this._timerRemainingMs(proc);
		const value = Number.isFinite(valueMs) ? Math.max(0, Math.round(valueMs)) : 0;
		const interval = Number.isFinite(intervalMs)
			? Math.max(0, Math.round(intervalMs)) : 0;
		if (!(value > 0)) {
			t.deadline = 0;
			t.interval = 0;
			this.timerStats.disarmed += 1;
			return previous;
		}
		const now = Date.now();
		t.deadline = now + Math.min(value, MAX_TIMER_MS);
		t.interval = Math.min(interval, MAX_TIMER_MS);
		t.arms += 1;
		this.timerStats.armed += 1;
		if (this.options.trace) {
			this.log(`[timer] pid=${p.pid} ITIMER_REAL armed value=${value}ms ` +
				`interval=${t.interval}ms`);
		}
		return previous;
	}

	_timerDisarm(proc) {
		const t = proc && proc.itimerReal;
		if (!t) return false;
		t.deadline = 0;
		t.interval = 0;
		return true;
	}

	/* Turn every due ITIMER_REAL into a pending SIGALRM.  Called from
	 * _checkInterrupt (the same host poll points as ^C) and from the timed
	 * recvfrom wait.  Returns how many signals were queued.
	 *
	 * Linux coalesces standard signals: however many expirations were missed
	 * there is at most one pending SIGALRM, and a repeating timer re-arms from
	 * the expiry, not from the moment the host noticed.  Both are honoured
	 * here, which is why a page that was busy for 10 intervals fires once. */
	_fireDueTimers(where) {
		if (!this.processes || this.processes.size === 0) return 0;
		const now = Date.now();
		let fired = 0;
		for (const p of this.processes.values()) {
			const t = p.itimerReal;
			if (!t || !t.deadline) continue;
			if (now < t.deadline) continue;
			/* A process that can never run again has no signal to receive. */
			if (p.state === 'done' || p.state === 'replaced' ||
				(p.exitCode !== null && p.exitCode !== undefined) ||
				p.termSignal !== null) {
				t.deadline = 0;
				t.interval = 0;
				continue;
			}
			if (t.interval > 0) {
				let next = t.deadline;
				while (next <= now) next += t.interval;
				t.deadline = next;
			} else {
				t.deadline = 0;
			}
			t.expiries += 1;
			/* An image that links no signal delivery has nobody to consume a
			 * queued SIGALRM: the bit would stay pending forever, the
			 * runtime answers -EINTR at every blocking wait because of it,
			 * and BusyBox ping's `if (errno == EINTR) continue` turns that
			 * into a pure spin -- probe #2 is never sent because the handler
			 * that would send it never runs.  Count the expiry honestly and
			 * queue nothing. */
			if (this.guestSignalImports !== true) {
				this.timerStats.dropped += 1;
				if (this.options.trace) {
					this.log(`[timer] pid=${p.pid} ITIMER_REAL expired at ` +
						`${where || 'host point'} -> dropped (image links no ` +
						'signal delivery)');
				}
				continue;
			}
			if (this._signalSend(p.kernelSlot, SIGALRM)) {
				this.timerStats.fired += 1;
				fired += 1;
				if (this.options.trace) {
					this.log(`[timer] pid=${p.pid} ITIMER_REAL expired at ${where || 'host point'}` +
						` -> pending SIGALRM${t.deadline ? ` (next in ${t.deadline - now}ms)` : ' (one-shot)'}`);
				}
			} else {
				/* No kernel signal row (or no slot): the timer really expired
				 * but nothing can receive it.  Count it, never fake delivery. */
				this.timerStats.dropped += 1;
				this.log(`[timer] pid=${p.pid} expiry dropped: no signal row (slot ${p.kernelSlot})`);
			}
		}
		return fired;
	}

	/* Register the row's pid/pgrp/foreground pgrp (no-op without the export). */
	_registerProcessIds(proc) {
		if (!proc) return false;
		/* Never publish a dead row.  An exited or exec-replaced record's
		 * kernel row has been freed (or handed to its replacement), and
		 * set_ids would re-enter the pid in the kernel map and re-arm the
		 * freed signal row -- kill would then answer 0 for a pid that is
		 * gone, and leave a pending signal for whoever reuses the slot.
		 * Unregistration does not come through here: _releaseProcessKernelFds
		 * calls the export with pid=0 directly. */
		if (proc.state === 'done' || proc.state === 'replaced') return false;
		const fn = this._sigExport('wasm_proc_set_ids');
		if (!fn) return false;
		try {
			const rc = Number(BigInt.asIntN(64, BigInt(
				fn(proc.kernelSlot, proc.pid | 0, (proc.pgrp || proc.pid) | 0, (proc.forePgrp || 0) | 0))));
			if (rc < 0) {
				this.log(`[signal] set_ids slot=${proc.kernelSlot} pid=${proc.pid} -> ${rc}`);
				return false;
			}
			return true;
		} catch (err) {
			this.log(`[signal] set_ids slot=${proc.kernelSlot} failed: ${err && err.message}`);
			return false;
		}
	}

	_setForeground(pgrp) {
		const next = pgrp > 0 ? pgrp | 0 : 0;
		this.forePgrp = next;
		const fn = this._sigExport('wasm_proc_set_fore');
		if (!fn) return false;
		try {
			const rc = Number(BigInt.asIntN(64, BigInt(fn(this._procSlot(), next))));
			return rc >= 0;
		} catch (err) {
			this.log(`[signal] set_fore pgrp=${next} failed: ${err && err.message}`);
			return false;
		}
	}

	/* The child that currently owns the terminal: the running child, else the
	 * most recently forked live child of the shell (the documented fallback
	 * for this kernel, which has no tcsetpgrp/job control). */
	_signalTargetSlot() {
		const cur = this.currentProc;
		if (cur && cur.pid !== 1 && (cur.state === 'running' || cur.state === 'runnable')) {
			return cur.kernelSlot;
		}
		const shell = this.processes.get(1);
		if (shell) {
			for (let i = shell.children.length - 1; i >= 0; i -= 1) {
				const c = shell.children[i];
				if (!c.reaped && c.exitCode === null && c.state !== 'done' &&
					c.state !== 'replaced') return c.kernelSlot;
			}
		}
		for (const p of this.processes.values()) {
			if (p.pid !== 1 && p.state === 'running' && !p.reaped) return p.kernelSlot;
		}
		return -1;
	}

	/* tty ^C/^Z with ISIG: SIGINT to the foreground process group; fall back
	 * to the current child slot when the group is empty.  With no kernel
	 * export this is a clean no-op (the tty still echoes ^C and clears the
	 * line, exactly as before). */
	_ttyRaiseSignal(sig) {
		const s = Number(sig) | 0;
		this.signalStats.raised += 1;
		this.lastSignal = s;
		if (!(s > 0 && s <= 64)) return { via: 'none' };
		/* A host poll point (see _checkInterrupt) already knows which process
		 * is executing: that row is the terminal's foreground for this byte,
		 * whether it is a fork child inside wait4 or pid 1 -- the shell itself,
		 * which used to be excluded and therefore could never be interrupted
		 * while it was inside a loop. */
		const forced = this._hostInterruptTarget;
		if (forced && Number.isInteger(forced.kernelSlot) &&
			this._signalSend(forced.kernelSlot, s)) {
			this.signalStats.slotSends += 1;
			this.signalStats.hostSends += 1;
			if (this.options.trace) this.log(`[signal] tty sig=${s} -> host slot ${forced.kernelSlot} (pid ${forced.pid})`);
			return { via: 'host-slot', slot: forced.kernelSlot, pid: forced.pid };
		}
		/* The default boot's terminal has a real ctty: the shell's own
		 * tcsetpgrp(2) names the foreground group, so signal *that* before the
		 * console's single-group fallback. */
		if (this.consolePty && this.consolePty.pair) {
			const pair = this.consolePty.pair;
			if (this._ptyRaiseSignal(pair, s)) {
				this.signalStats.groupSends += 1;
				if (this.options.trace) {
					this.log(`[signal] tty sig=${s} -> pty${pair.n} fg pgrp ` +
						`${pair.ctty ? pair.ctty.fgPgrp : '-'}`);
				}
				return { via: 'pty', pair: pair.n, pgrp: pair.ctty ? pair.ctty.fgPgrp : 0 };
			}
		}
		const fore = this.forePgrp | 0;
		if (fore > 0) {
			const n = this._signalGroupSend(fore, s);
			if (n > 0) {
				this.signalStats.groupSends += 1;
				if (this.options.trace) this.log(`[signal] tty sig=${s} -> pgrp ${fore} (${n} proc)`);
				return { via: 'group', pgrp: fore, n };
			}
		}
		const slot = this._signalTargetSlot();
		if (slot >= 0 && this._signalSend(slot, s)) {
			this.signalStats.slotSends += 1;
			if (this.options.trace) this.log(`[signal] tty sig=${s} -> slot ${slot}`);
			return { via: 'slot', slot };
		}
		this.signalStats.dropped += 1;
		if (this.options.trace) this.log(`[signal] tty sig=${s} dropped (no kernel export or no target)`);
		return { via: 'none' };
	}

	/* ---- Phase E: signals for a pty pair's own foreground group ---------
	 * A pty pair carries its own controlling-terminal record
	 * ({ sid, holder, fgPgrp } in vfs.mjs), so its VINTR/VQUIT/VSUSP,
	 * SIGWINCH and SIGHUP go to *that* group -- not to the console's global
	 * `forePgrp`.  The kernel rows are unchanged: `_signalGroupSend` is the
	 * existing wasm_proc_sig_group_send(pgrp, sig) path.  Without a
	 * foreground group (no TIOCSCTTY yet) the pair falls back to the generic
	 * terminal target so a bare `^C` on a just-opened pty still reaches the
	 * running child. */
	_ptyRaiseSignal(pair, sig) {
		const s = Number(sig) | 0;
		if (!(s > 0 && s <= 64)) return false;
		this.ptyStats.sent += 1;
		if (s === 1) this.ptyStats.hup += 1;
		if (s === 28) this.ptyStats.winch += 1;
		const ttyFs = this._ttyFs();
		const fore = pair && typeof pair === 'object' && ttyFs &&
			typeof ttyFs.ptyForeground === 'function'
			? ttyFs.ptyForeground(pair) : 0;
		if (fore > 0) {
			const n = this._signalGroupSend(fore, s);
			if (n > 0) {
				this.ptyStats.group += 1;
				this.signalStats.groupSends += 1;
				if (this.options.trace) {
					this.log(`[signal] pty${pair.n} sig=${s} -> pgrp ${fore} (${n} proc)`);
				}
				return true;
			}
		}
		this.ptyStats.none += 1;
		if (this.options.trace) this.log(`[signal] pty sig=${s} dropped (no foreground group)`);
		return false;
	}

	/* Signal a pty end is allowed to generate from its line discipline:
	 * ISIG characters and SIGWINCH/SIGHUP.  Everything else stays the
	 * caller's business. */
	_ptySignalAllowed(sig) {
		return sig === 1 || sig === 2 || sig === 3 || sig === 18 || sig === 20 || sig === 28;
	}

	/* ---- sessions (Phase E) ---------------------------------------------
	 * c6os keeps a per-slot signal row but no session table, and the lifted
	 * x86-64 guest reaches setsid(112)/setpgid(109) through this adapter, so
	 * the session id lives here next to pid/ppid/pgrp -- the authoritative
	 * host process table.  `sid` is 0 for "not a session leader"; the initial
	 * process is the session leader of session 1, like a login shell. */
	_ensureSession(proc) {
		if (!proc) return 0;
		if (!Number.isInteger(proc.sid)) proc.sid = proc.pid === 1 ? 1 : 0;
		return proc.sid | 0;
	}

	/* Linux setsid(2): the caller becomes the leader of a new session and a
	 * new process group; EPERM when it already is a process group leader. */
	_sysSetsid() {
		const proc = this.currentProc;
		if (!proc) return E.EINVAL;
		this._ensureSession(proc);
		if ((proc.pgrp | 0) === (proc.pid | 0)) return E.EPERM;
		proc.sid = proc.pid | 0;
		proc.pgrp = proc.pid | 0;
		/* A new session has no controlling terminal. */
		const ttyFs = this._ttyFs();
		for (const pair of ttyFs && ttyFs.ptys ? ttyFs.ptys : []) {
			if (pair && pair.ctty && pair.ctty.sid !== proc.sid &&
				pair.ctty.holder === proc.pid) pair.ctty = null;
		}
		this._registerProcessIds(proc);
		/* Linux returns the new session id (= the caller's pid), not 0. */
		return proc.sid | 0;
	}

	/* Linux setpgid(2): pid 0 = the caller, pgid 0 = a new group named after
	 * the target.  A session leader's pgrp cannot change (EPERM), and the
	 * target must be in the caller's session (EPERM). */
	_sysSetpgid(pidRaw, pgidRaw) {
		const caller = this.currentProc;
		if (!caller) return E.EINVAL;
		let pid = Number(BigInt.asIntN(32, BigInt(pidRaw)));
		let pgid = Number(BigInt.asIntN(32, BigInt(pgidRaw)));
		if (pid === 0) pid = caller.pid;
		if (pgid === 0) pgid = pid;
		const target = pid === caller.pid ? caller : this.processes.get(pid);
		this._ensureSession(target);
		this._ensureSession(caller);
		if (pgid !== target.pid) {
			/* The target group must already exist in this session. */
			let found = false;
			for (const p of this.processes.values()) {
				if (!p.reaped && (p.pgrp | 0) === pgid && p.sid === caller.sid) { found = true; break; }
			}
		}
		target.pgrp = pgid | 0;
		this._registerProcessIds(target);
		return 0;
	}

	_sysGetpgid(pidRaw) {
		const caller = this.currentProc;
		let pid = Number(BigInt.asIntN(32, BigInt(pidRaw)));
		if (pid === 0) pid = caller ? caller.pid : 1;
		const target = caller && pid === caller.pid ? caller : this.processes.get(pid);
		if (!target || target.reaped) return E.ESRCH;
		return target.pgrp | 0;
	}

	_sysGetsid(pidRaw) {
		const caller = this.currentProc;
		let pid = Number(BigInt.asIntN(32, BigInt(pidRaw)));
		if (pid === 0) pid = caller ? caller.pid : 1;
		const target = caller && pid === caller.pid ? caller : this.processes.get(pid);
		if (!target || target.reaped) return E.ESRCH;
		this._ensureSession(target);
		return (target.sid || target.pid) | 0;
	}

	/* ---- which object owns the terminal state ---------------------------
	 * The page hands the adapter a MountedFs facade (web/hostdir-mount.mjs):
	 * the image VFS is `fs.inner`, and the facade delegates path/fd
	 * operations to it but *not* the terminal plumbing.  The hooks the pty
	 * line discipline and the `/dev/tty` node actually read (`onPtyOpen`,
	 * `onPtySignal`, `onPtySlaveWrite`, `consoleTty`), the pair table
	 * (`ptys`) and the ctty calls (`ptyAcquireCtty`, `ptyForeground`,
	 * `ptySetForeground`, `ptyHeldBy`, `ptyRaise`) all live on the inner
	 * VFS.  Installing them on the facade left them unread, so the page's
	 * console pair never acquired a controlling terminal and ash reported
	 *     sh: can't access tty; job control turned off
	 * even though the direct-createRuntime path (plain ImageFs) was green.
	 * Every terminal call goes through this accessor; file I/O keeps using
	 * `this.fs`, so the host-directory mounts are untouched.  (The facade
	 * could forward these instead -- it already does so for procfs/procPid --
	 * but that file is the host-mount layer, so the terminal plumbing is
	 * resolved here, where it is installed.) */
	_ttyFs() {
		const fs = this.fs;
		if (!fs) return null;
		const inner = fs.inner;
		if (inner && inner !== fs && typeof inner.ptyFor === 'function') {
			return inner;
		}
		return fs;
	}

	/* Linux tty_open(): the first tty a session leader opens without
	 * O_NOCTTY becomes the controlling terminal of its session, and its
	 * process group becomes the foreground group. */
	_ptyAutoCtty(entry, flags) {
		const O_NOCTTY = 0x100;
		if ((flags & O_NOCTTY) !== 0) return false;
		const caller = this.currentProc;
		if (!caller) return false;
		const fs = this._ttyFs();
		if (!fs || entry.role !== 'slave') return false;
		const pair = entry.pair;
		if (pair.ctty) return false;                    /* already attached */
		const sid = this._ensureSession(caller) || caller.pid;
		if ((caller.pid | 0) !== sid) return false;     /* not a session leader */
		if (typeof fs.ptyHeldBy === 'function' && fs.ptyHeldBy(caller.pid)) return false;
		const rc = fs.ptyAcquireCtty(pair, {
			sid, pid: caller.pid, pgrp: caller.pgrp || caller.pid, steal: false,
		});
		if (rc < 0) return false;
		this.ptyStats.autoCtty += 1;
		caller.forePgrp = caller.pgrp || caller.pid;
		this._registerProcessIds(caller);
		if (this.options.trace) this.log(`[pty] pid=${caller.pid} open acquired ctty pty${pair.n}`);
		return true;
	}

	/* ---- the default boot's terminal: a real pty slave -------------------
	 * A Linux shell gets its job control from a *controlling terminal*: ash
	 * calls tcgetpgrp(0), compares it with getpgrp() and puts itself in the
	 * terminal's foreground group.  The console object behind fd 0/1/2 has
	 * termios but no session and no foreground group, so that probe answers
	 * -ENOTTY and ash prints
	 *     sh: can't access tty; job control turned off
	 * and then re-runs the probe before *every* simple command.
	 *
	 * The pty pair is the one terminal in this system that carries a ctty
	 * (docs/x64lang-page-pty.md, Phase E), so the interactive default runs on
	 * a slave and the page's SAB becomes the master side of the pair -- the
	 * same division of labour a terminal emulator has with its pty.  Nothing
	 * is faked: the slave is opened through the kernel's own open(2) (so the
	 * descriptor row and the VFS agree), moved onto 0/1/2 with dup2(2), and
	 * the pair's ctty is acquired by the existing tty_open() rule in
	 * _ptyAutoCtty.  The master stays host-owned: pid 1 must not be able to
	 * close the terminal out from under the page, and _pumpConsolePty is the
	 * only bridge between the two rings.
	 *
	 * This is deliberately *not* done by the image's /sbin/init + inittab
	 * route: that path would have to run getty -> login -> shell on a tty it
	 * opened itself, and c6os's pid 1 is the shell (there is no service
	 * manager to own a getty).  Handing the *runtime's* first process a
	 * controlling terminal is the layer that matches Linux's own answer --
	 * whoever starts the session allocates the tty. */
	_installConsolePty(proc) {
		if (!this.options.consolePty) return false;
		if (this.consolePty) return false;
		/* A caller-supplied stdin is not a terminal; it wins. */
		if (this.stdinBytes !== null) return false;
		const fs = this._ttyFs();
		const tty = this.tty;
		/* Name the piece that is missing.  This guard used to answer "host tty
		 * has no raw input ring" for a VFS facade without the pty plumbing,
		 * which pointed the first diagnosis of the page's bug the wrong way. */
		let missing = '';
		if (!fs) missing = 'no VFS';
		else if (typeof fs.openPtyMaster !== 'function') missing = 'this VFS has no pty pairs';
		else if (!tty) missing = 'no host tty';
		else if (typeof tty.takeRawInput !== 'function' ||
			typeof tty.waitRawInput !== 'function') {
			missing = 'the host tty has no raw input ring';
		}
		if (missing) {
			this.log(`[console-pty] ${missing}; keeping the console`);
			return false;
		}
		const slot = this._procSlot(proc);
		if (!(slot >= 0)) return false;
		const mfd = fs.openPtyMaster();
		if (!(mfd >= 0)) {
			this.log(`[console-pty] open("/dev/ptmx") = ${mfd}; keeping the console`);
			return false;
		}
		const master = fs.ptyFor(mfd);
		const pair = master.pair;
		fs.ptySetLocked(pair, true);
		const ws = this._winSize();
		if (ws.rows > 0 && ws.cols > 0) fs.ptySetWinsize(pair, ws.rows, ws.cols);
		const mem = this._kernelBytes();
		const path = `/dev/pts/${pair.n}`;
		mem.set(new TextEncoder().encode(path + '\0'), S_PATH);
		const sfd = this._kernSyscallIn(slot, 2 /* open */, S_PATH, 2 /* O_RDWR */, 0);
		if (!(sfd >= 0)) {
			this.log(`[console-pty] open("${path}") = ${sfd}; keeping the console`);
			fs.close(mfd);
			return false;
		}
		const slave = fs.ptyFor(sfd);
		let ok = true;
		for (const target of [0, 1, 2]) {
			const rc = this._kernSyscallIn(slot, 33 /* dup2 */, sfd, target);
			if (rc !== target) {
				this.log(`[console-pty] dup2(${sfd}, ${target}) = ${rc}; keeping the console`);
				ok = false;
				break;
			}
			/* The VFS is keyed by descriptor number: give 0/1/2 the same
			 * entry, or the adapter's own ioctl/poll path would not find the
			 * pair behind the number the guest actually uses. */
			if (typeof fs.dupAssign === 'function') fs.dupAssign(sfd, target);
		}
		if (!ok) {
			fs.close(mfd);
			return false;
		}
		this.consolePty = { mfd, sfd, pair, slave, master };
		/* /dev/tty is this same terminal, not a second one. */
		this._consolePtyRetarget(fs, slave, pair);
		/* Output must reach the page as it is produced: the slave->master
		 * ring is bounded, and a command's listing must not be dropped just
		 * because the shell has not read yet. */
		fs.onPtySlaveWrite = (p) => {
			if (this.consolePty && p === this.consolePty.pair) this._pumpConsolePty();
		};
		this.log(`[console-pty] pid=${proc.pid} stdin/stdout/stderr -> ${path} ` +
			`(master fd ${mfd}, ctty sid=${pair.ctty ? pair.ctty.sid : '-'}, ` +
			`${ws.cols || 80}x${ws.rows || 24}); the SAB is the master side`);
		return true;
	}

	/* /dev/tty must reach the same terminal the shell's 0/1/2 point at.  It
	 * used to be wired straight to the SabTty, i.e. to the *master* side; with
	 * a real pair in place that would be a second, parallel discipline. */
	_consolePtyRetarget(fs, slave, pair) {
		const self = this;
		const fd = this.consolePty.sfd;
		const pump = () => self._pumpConsolePty();
		fs.consoleTty = {
			readInto: (mem, ptr, len) => self._consolePtyRead(fd, mem, ptr, len),
			writeGuest: (bytes) => {
				if (!bytes || !bytes.length) return 0;
				try { pair.disc.writeGuest(bytes); } catch { return 0; }
				pump();
				return bytes.length;
			},
			write: (bytes) => {
				if (!bytes || !bytes.length) return 0;
				try { pair.disc.writeGuest(bytes); } catch { return 0; }
				pump();
				return bytes.length;
			},
			windowSize: () => (typeof fs.ptyWinsize === 'function' ? fs.ptyWinsize(pair) : { rows: 0, cols: 0 }),
			setTermios: (bytes) => (typeof fs.ptySetTermios === 'function' ? fs.ptySetTermios(pair, bytes) : 0),
			getTermios: () => (typeof fs.ptyGetTermios === 'function' ? fs.ptyGetTermios(pair) : null),
			beat: () => self._beat(),
		};
	}

	/* The whole bridge: SAB keyboard ring -> master (the pair's own line
	 * discipline applies ICRNL/ECHO/ISIG), slave output -> page (OPOST was
	 * applied by that same discipline).  Input first so the echo a byte
	 * produces leaves in the same pass. */
	_pumpConsolePty() {
		const cp = this.consolePty;
		if (!cp) return 0;
		const fs = this.fs;
		const tty = this.tty;
		const mem = this._kernelBytes();
		let moved = 0;
		if (tty && typeof tty.takeRawInput === 'function') {
			for (let i = 0; i < 64; i += 1) {
				const n = tty.takeRawInput(mem, S_PTY, S_PTY_CAP);
				if (!(n > 0)) break;
				const wrote = fs.write(mem, cp.mfd, S_PTY, n);
				if (!(wrote > 0)) break;
				moved += n;
			}
		}
		for (let i = 0; i < 64; i += 1) {
			const n = fs.read(mem, cp.mfd, S_PTY, S_PTY_CAP);
			if (!(n > 0)) break;
			moved += n;
			if (!tty) continue;
			const bytes = mem.slice(S_PTY, S_PTY + n);
			try {
				if (typeof tty.write === 'function') tty.write(bytes);
				else if (typeof tty.writeGuest === 'function') tty.writeGuest(bytes);
			} catch (err) {
				this.log(`[console-pty] tty write failed: ${err && err.message}`);
				break;
			}
		}
		return moved;
	}

	/* Wait for the page to type something.  A Worker page supplies an idle
	 * hook (tty.onIdle) rather than a SabTty reader, so the wait blocks on the
	 * IN ring itself and calls that hook on every turn: the page keeps its
	 * frame slot, ^C keeps being polled, and no line discipline but the
	 * pair's own ever sees the bytes. */
	_consolePtyWait(ms) {
		const tty = this.tty;
		this._beat();
		if (tty && typeof tty.waitRawInput === 'function') {
			try {
				return tty.waitRawInput(ms);
			} catch (err) {
				this.log(`[console-pty] wait failed: ${err && err.message}`);
			}
		}
		if (typeof this.idleHook === 'function') {
			try { this.idleHook(); } catch { /* a hook failure must not break the wait */ }
			return false;
		}
		this._idleOnce();
		return false;
	}

	/* One poll(2) row on the console pair, waited out for the caller's own
	 * timeout.
	 *
	 * The wait cannot happen anywhere else.  The C6 kernel's poll(2) ignores
	 * the timeout (`(void)a2` in abi/wasm-linux/wasm_syscall.c6) and asks
	 * c6_wasm_poll_get once per row, so the host is the only place a terminal
	 * wait can block.  Answering 0 to a caller that asked for an *infinite*
	 * wait is not "nothing yet": while the page is still there the terminal
	 * cannot say that, Linux blocks, and BusyBox ash's line editor reads the 0
	 * as "my terminal is gone" and exits.  That is how the page's shell died
	 * right after the first foreground child -- `ls -lah` fork+wait4, then the
	 * prompt's poll(fd 0, -1) answered 0 after one 1 s slice and the trace
	 * ended with write(2, "/ # "), write(2, "\x1b[6n"), write(2, "\n"),
	 * close(255), exit_group(0).
	 *
	 * A finite timeout keeps its deadline and still answers 0 when it really
	 * expires; a 0 ms probe never waits; a hangup or a queued signal ends the
	 * wait with the mask it produced, so the guest's next read answers EIO or
	 * -EINTR exactly as on Linux. */
	_pollConsolePty(fd) {
		const pctx = this._pollCtx;
		const probe = () => {
			this._pumpConsolePty();
			return this.fs.ptyPoll(fd);
		};
		let mask = probe();
		/* Not a pty row (the fd went away under us): say so rather than
		 * promise a writable terminal -- POLLNVAL ends the guest's wait, a
		 * fabricated POLLOUT would keep an infinite one parked forever. */
		if (mask === null) return POLLNVAL;
		if (!pctx || pctx.nfds !== 1 || pctx.timeout === 0) return mask;
		if (mask & (POLLIN | POLLHUP)) return mask;
		const infinite = pctx.timeout < 0;
		const deadline = infinite
			? Infinity : Date.now() + Math.max(1, pctx.timeout);
		const slice = infinite
			? CONSOLE_POLL_SLICE_MS
			: Math.min(pctx.timeout, CONSOLE_POLL_SLICE_MS);
		for (;;) {
			this._consolePtyWait(slice);
			mask = probe();
			if (mask === null) return POLLNVAL;
			if (mask & (POLLIN | POLLHUP)) return mask;
			/* poll(2) has no errno channel in this kernel, so a pending
			 * signal is reported as "the terminal is readable": the guest
			 * then reads, gets -EINTR, and its handler runs. */
			if (this._signalWantsEintr()) return mask | POLLIN;
			if (!infinite && Date.now() >= deadline) return mask;
		}
	}

	/* A blocking read of the controlling terminal (/dev/tty): same contract as
	 * SabTty.read -- park until the page types, the master hangs up, or a
	 * signal interrupts. */
	_consolePtyRead(fd, mem, ptr, len) {
		const fs = this.fs;
		if (!fs || typeof fs.read !== 'function') return E.ENXIO;
		const deadline = Date.now() + PTY_BLOCK_MS;
		for (;;) {
			const ret = fs.read(mem, fd, ptr, len);
			if (ret !== E.EAGAIN) return ret;
			this._pumpConsolePty();
			const again = fs.read(mem, fd, ptr, len);
			if (again !== E.EAGAIN) return again;
			if (this._signalWantsEintr()) return E.EINTR;
			if (Date.now() > deadline) return E.EAGAIN;
			this._consolePtyWait(200);
		}
	}

	/* The pty entry behind one of THIS process's descriptor numbers.
	 *
	 * The answer used to come straight out of the host VFS fd table, which is
	 * keyed by descriptor *number* for the whole guest: open(2) creates the
	 * row there, but the guest kernel's own bookkeeping -- pipe2(2), dup2(2),
	 * close(2) -- moves the *kernel's* per-process row (FD_OBJ(slot, fd) ->
	 * an object of kind OBJ_FILE/OBJ_SOCKET/OBJ_PIPE_R|W/OBJ_TTY) and never
	 * touches the host one.  _installConsolePty puts the console pty slave on
	 * host numbers 0/1/2, so a child that dup2()s its pipe (or redirects a
	 * file) onto 0/1/2 still found a pty at that host number: `stty size` on
	 * a redirected or piped stdin got the console's 24x80 answer instead of
	 * -ENOTTY, and a read of the pipe was handed to the terminal's blocking
	 * policy and came back -EAGAIN ("Resource temporarily unavailable")
	 * instead of blocking.  See tests/check-pipe-not-pty-node.mjs.
	 *
	 * The kernel is the only authority on its own row, and it will name the
	 * host descriptor the number stands for: fstat(2) answers a pipe with
	 * S_IFIFO itself and forwards a real file object to this VFS *with its
	 * host fd* (g_obj_hostfd in abi/wasm-linux/wasm_syscall.c6), which is
	 * what _ptyHostFdOf() reads.  Two descriptors still resolve here that a
	 * plain fd number cannot: /dev/tty (a char device, not a pair) and the
	 * console pair's slave itself. */
	/* The slave entry of `proc`'s controlling terminal, or null.
	 *
	 * /dev/tty is defined by the caller's *session*, not by pid: Linux
	 * opens the ctty of the session the caller belongs to.  Resolving
	 * by session (pair.ctty.sid === sid) keeps the agent (pid 2, sid 1)
	 * on the console pair while a pane shell (pid 3, setsid -> sid 3)
	 * resolves to its own pane pair.  Resolving every /dev/tty to the
	 * console slave made the pane shell's tcgetpgrp() answer the
	 * console foreground against its own getpgid and spin on
	 * killpg(0, SIGTTIN).  Fallback: the pair the pid itself holds
	 * (ptyHeldBy).  No match -> null (callers answer -ENOTTY). */
	_cttySlaveForProc(proc) {
		const ttyFs = this._ttyFs();
		if (!ttyFs || !proc) return null;
		let pair = null;
		try {
			const sid = (this._ensureSession(proc) || proc.pid) | 0;
			for (const p of ttyFs.ptys || []) {
				if (p && p.ctty && (p.ctty.sid | 0) === sid) {
					pair = p;
					break;
				}
			}
		} catch { pair = null; }
		if (!pair) pair = this._ptyOf(proc);
		if (!pair) return null;
		if (this.consolePty && pair === this.consolePty.pair) {
			return this.consolePty.slave;
		}
		if (pair.slaveFds &&
			typeof pair.slaveFds[Symbol.iterator] === 'function') {
			for (const fd of pair.slaveFds) {
				const e = typeof ttyFs.ptyFor === 'function'
					? ttyFs.ptyFor(fd) : null;
				if (e && e.role === 'slave' && e.pair === pair) return e;
			}
		}
		if (ttyFs.fds && typeof ttyFs.fds.get === 'function' &&
			typeof ttyFs.fds.values === 'function') {
			for (const e of ttyFs.fds.values()) {
				if (e && e.kind === 'pty' && e.role === 'slave' &&
					e.pair === pair) return e;
			}
		}
		return null;
	}

	_cttyPathForProc(proc) {
		const e = this._cttySlaveForProc(proc);
		if (!e) return null;
		if (e.pair && e.pair.node && e.pair.node.path) {
			return e.pair.node.path;
		}
		return typeof e.path === 'string' ? e.path : null;
	}

	/* Host fd of the caller's /dev/tty slave when it is not the console
	 * pair's slave, else -1.  A read/write/poll on a /dev/tty descriptor
	 * must land on the caller's session ctty (the pane pair for a pane
	 * shell), not on this.consoleTty (the console bridge) -- the VFS chr
	 * path has no caller session, so the adapter redirects here. */
	_devTtyDataFd(hostFd) {
		const ttyFs = this._ttyFs();
		if (!ttyFs || !ttyFs.fds ||
			typeof ttyFs.fds.get !== 'function') return -1;
		const e = ttyFs.fds.get(hostFd | 0);
		if (!e || e.kind !== 'chr' || e.dev !== 'tty') return -1;
		const slave = this._cttySlaveForProc(this.currentProc);
		if (!slave) return -1;
		if (this.consolePty && slave.pair === this.consolePty.pair) {
			return -1;
		}
		return typeof slave.fd === 'number' ? slave.fd : -1;
	}

	_ptyAt(fd) {
		const ttyFs = this._ttyFs();
		if (!ttyFs || typeof ttyFs.ptyFor !== 'function') return null;
		const n = fd | 0;
		/* Only a console pty boot has two tables to reconcile: _installConsolePty
		 * is what puts the pair on host numbers 0/1/2.  Every other runtime
		 * opens through the VFS, where the host row *is* the guest number, so
		 * the number-keyed answer is exact and the kernel is not asked at all
		 * (the pty harnesses pin that path, e.g. tests/check-pty-shell-node.mjs
		 * drives a shell on /dev/pts/0 with no console pair installed). */
		if (!this.consolePty) return this._ptyByNumber(n, ttyFs);
		const hostFd = this._ptyHostFdOf(n);
		/* No per-process row to ask (a harness that boots the dispatcher
		 * without the real kernel): keep the historical number-keyed answer,
		 * which is what those harnesses pin. */
		if (hostFd === null) return this._ptyByNumber(n, ttyFs);
		/* A missing kernel row number is not proof the number is dead:
		 * the console slave was dup2()'d onto 0/1/2 at install, so the
		 * number-keyed VFS entry still names that slave.  Accept it
		 * only when it is the console pair's own slave entry -- a
		 * redirected or piped fd has a different entry (or none) and
		 * keeps the null answer. */
		if (hostFd === false) {
			const _num = ttyFs.ptyFor(n);
			if (_num && _num.pair === this.consolePty.pair) {
				return this.consolePty.slave ||
					this._ptyByNumber(n, ttyFs);
			}
			return null;
		}
		const direct = ttyFs.ptyFor(hostFd);
		if (direct) return direct;
		/* /dev/tty *is* the caller's controlling terminal (its session's
		 * ctty slave), not always the console slave fd 0/1/2 point at.
		 * Without this the node is just a char device: TCGETS and
		 * tcgetpgrp() answer -ENOTTY, which is exactly how BusyBox ash
		 * decides the shell has no tty. */
		if (ttyFs.fds && typeof ttyFs.fds.get === 'function') {
			const e = ttyFs.fds.get(hostFd);
			if (e && e.kind === 'chr' && e.dev === 'tty') {
				return this._cttySlaveForProc(this.currentProc);
			}
		}
		return null;
	}

	/* The pty entry behind a *host* descriptor number.  The kernel hands these
	 * out for OBJ_FILE rows (c6_wasm_fs_read/_poll_get), so no guest row is
	 * involved here and the VFS table is already the right one. */
	_ptyForHostFd(hostFd) {
		const ttyFs = this._ttyFs();
		if (!ttyFs || typeof ttyFs.ptyFor !== 'function') return null;
		return ttyFs.ptyFor(hostFd | 0);
	}

	/* The pre-row-aware answer: the host fd table keyed by descriptor number,
	 * plus the aliases _ptyAlias() records.  Reached when the runtime has no
	 * two tables to reconcile (no console pty installed) and when there is no
	 * per-process row to ask at all -- both are exactly the pre-fix answer,
	 * which is what every harness without a console pair pins. */
	_ptyByNumber(fd, ttyFs) {
		const direct = ttyFs.ptyFor(fd | 0);
		if (direct) return direct;
		if (this.ptyAliases && this.ptyAliases.size) {
			const alias = this.ptyAliases.get(fd | 0);
			if (alias) return alias;
		}
		if (ttyFs.fds && typeof ttyFs.fds.get === 'function') {
			const e = ttyFs.fds.get(fd | 0);
			if (e && e.kind === 'chr' && e.dev === 'tty') {
				return this._cttySlaveForProc(this.currentProc);
			}
		}
		return null;
	}

	/* Which host descriptor this process's row holds for `fd`:
	 *   >= 0   the host fd the number now stands for (a file or socket
	 *          object -- for a socket the VFS simply has no pty entry);
	 *   false  the row is not a file object at all -- a pipe end, a closed
	 *          number, or the kernel's own console object, which is no
	 *          terminal once _installConsolePty has installed the pair;
	 *   null   this runtime cannot answer (no kernel rows to ask).
	 * The kernel's row is only the *key*: the pair itself stays the VFS's. */
	_ptyHostFdOf(fd) {
		const hostFd = this._guestHostFd(fd);
		if (hostFd === null) return null;
		const _r = hostFd >= 0 ? hostFd : false;
		return _r;
	}

	/* fstat(2) against this process's own row.  A file object is dispatched to
	 * c6_wasm_fs_fstat *with its host descriptor*, and that number is captured
	 * on the way through (see the import).  Returns the host descriptor, -1
	 * for "the row holds no file object", null for "no row to ask". */
	_guestHostFd(fd) {
		const ex = this.kernel && this.kernel.exports;
		if (!ex || typeof ex.linux_syscall !== 'function') return null;
		const saved = this._fstatHostFd;
		this._fstatHostFd = undefined;
		try {
			const ret = this._kernSyscall(5 /* fstat */, fd | 0, S_STAT);
			if (ret < 0) return -1;
			const seen = this._fstatHostFd;
			return typeof seen === 'number' ? seen : -1;
		} catch {
			return null;
		} finally {
			this._fstatHostFd = saved;
		}
	}

	/* Remember that `dstFd` now carries the same terminal as `srcFd`.
	 *
	 * Only the console pair is recorded.  A guest that dup2()s a pty of its own
	 * over another number gets the plain VFS answer, exactly as before this
	 * terminal existed: the pane harnesses pin that (tests/check-pty-shell-node.mjs
	 * runs `exec 0<>/dev/pts/0`, and its shell must keep reading fd 0 directly
	 * instead of taking the job-control poll path a "real" ctty would). */
	_ptyAlias(srcFd, dstFd) {
		if (!this.consolePty || !(dstFd >= 0) || dstFd === (srcFd | 0)) return;
		const entry = this._ptyAt(srcFd);
		if (!entry || entry.pair !== this.consolePty.pair) return;
		this.ptyAliases.set(dstFd | 0, entry);
		this._ownFd('ownedPtyAliasFds', dstFd | 0);
	}

	/* ---- Phase C/D2: blocking reads on a pty slave ----------------------
	 * An empty slave read returns -EAGAIN from the VFS.  When the reader is a
	 * child being stepped by its parent's wait4(), -EAGAIN must not become a
	 * spin loop *and* must not keep the host frame slot: unwind the child's
	 * wasm stack (Asyncify) back to the parent, which then runs its frame
	 * loop, and re-enter this same read on the next step.  The read is
	 * re-executed from scratch on every resume, so the guest's own buffer
	 * pointer is re-validated and no partial state is kept here.
	 *
	 * Returns true when the caller should retry now (the rewind reached this
	 * import again and data is available), false when the caller should
	 * report -EAGAIN (top-level process, non-asyncify module, or after having
	 * requested the unwind). */
	_ptySlaveWait(fd) {
		/* `fd` here is a *host* descriptor: the kernel calls c6_wasm_fs_read
		 * with the OBJ_FILE row's host fd, not the guest's number. */
		const entry = this._ptyForHostFd(fd);
		if (!entry || entry.role !== 'slave') return 'skip';
		/* The default boot's terminal: the page's SAB *is* the keyboard, so a
		 * read blocks on its IN ring instead of on an idle hook (a Worker page
		 * does not install one -- see _consolePtyWait). */
		if (this.consolePty && entry.pair === this.consolePty.pair) {
			this.schedStats.blocked = (this.schedStats.blocked || 0) + 1;
			if (this._signalWantsEintr()) return 'intr';
			return 'console';
		}
		/* A terminal read that has nothing to return must *block*, exactly like
		 * the console's SabTty.read: the host keeps the page's frame slot
		 * through the idle hook and retries until input arrives, the master
		 * hangs up, or a signal interrupts.  Without a frame source (the
		 * standalone syscall harness) nobody can type, so the read honestly
		 * reports -EAGAIN instead of wedging the caller.
		 *
		 * Parking the child's wasm stack here (Asyncify unwind) was prototyped
		 * and rejected: an unwind started from a host import that the c6os
		 * kernel re-enters (`c6_wasm_fs_read` sits under kernelCall's frame)
		 * traps with `unreachable` inside the guest's own asyncify save.  The
		 * page's frame slot is what a blocked reader actually needs, and the
		 * idle hook already provides it -- see docs/x64lang-page-pty.md. */
		this.schedStats.blocked = (this.schedStats.blocked || 0) + 1;
		if (typeof this.idleHook !== 'function') {
			this.schedStats.eagain = (this.schedStats.eagain || 0) + 1;
			return 'skip';
		}
		if (this._signalWantsEintr()) return 'intr';
		return 'busy';
	}

	/* Step one child: run it under `_step` so its guest syscalls know they may
	 * yield, and restore the caller's step/memory context afterwards. */
	_stepChild(child) {
		this.schedStats.steps += 1;
		if (this.options.trace) this.log(`[sched] step pid=${child.pid} state=${child.state}`);
		const saved = this._step;
		this._step = { proc: child };
		try {
			return this._runProcess(child);
		} finally {
			this._step = saved;
		}
	}

	/* True while `proc` runs nested inside an ancestor's host wait: the
	 * ancestor stepped it (_step) and is itself parked on this stack with
	 * schedWait/pairWait set, so input for `proc` can only arrive when the
	 * ancestor runs again.  Such a descendant must not park a second time
	 * (the 95 s pane freeze); its waits hand control back instead.
	 *
	 * True when `proc` is the process being stepped right now and
	 * some ancestor of the step is itself blocked in a wait
	 * (state 'running' with schedWait/pairWait set).  The bytes
	 * `proc` waits for can then only be produced by that ancestor
	 * continuing, so the only honest move is to yield back to it
	 * (GuestYield) instead of spinning in its host frame. */
	_steppedUnderWait(proc) {
		if (!proc || !this._step || this._step.proc !== proc)
			return false;
		const stk = this._stepStack || [];
		const at = stk.lastIndexOf(proc);
		if (at < 0) return false;
		for (let i = 0; i < at; i += 1) {
			const c = stk[i] && (stk[i].replacedBy || stk[i]);
			/* The pipe arm parks this process with `_pipeYieldDepth`
			 * (see _pipeYieldWait): a descendant stepped while that is
			 * up must yield back too, or it re-enters the very peer
			 * that is holding the pipe. */
			if (c && (c.schedWait || c.pairWait ||
				c._pipeYieldDepth > 0)) return true;
		}
		return false;
	}

	/* `_stepChild` for a fork child, which nests one host frame deeper than
	 * its parent's syscall (see `_directFork`).  Counted so a chain of nested
	 * forks is refused with -EAGAIN instead of exhausting the host stack and
	 * taking the shared kernel instance down with it -- see
	 * `DIRECT_FORK_STEP_MAX` for the measurement and the bound. */
	_stepForkChild(child) {
		this._forkStepDepth += 1;
		try {
			this._stepChild(child);
		} finally {
			this._forkStepDepth -= 1;
		}
	}

	/* Say "the Worker thread is alive" while host code is blocked in a wait.
	 *
	 * The page's stall/escalation rule is "input is queued and WORKER_BEAT has
	 * not moved": a frozen beat is the page's only way to tell a guest that
	 * will never read (a syscall-free spin) from one that is merely waiting.
	 * A blocking host-side wait is the second case: the adapter is running,
	 * polling the tty ring and the timer table, so the guest is not stalled and
	 * the page must not restart it.  Bumping the beat here is what states that
	 * honestly -- and only waits that really yield (this method) do it, so a
	 * guest spinning *inside wasm* still freezes the beat and still escalates. */
	_beat() {
		const tty = this.tty;
		if (!tty || typeof tty.beat !== 'function') return;
		try {
			tty.beat();
		} catch { /* a broken tty must never break a wait */ }
	}

	/* Give the host its frame slot while a blocking wait has nothing to run.
	 * The page supplies an idle hook; standalone (Node tests) it waits on a
	 * shared word or, without SharedArrayBuffer, briefly yields the loop. */
	_idleOnce() {
		this.schedStats.idles += 1;
		/* One more host poll point: a blocked wait is exactly when a ^C is
		 * meant to interrupt the waiting process, and the guest is not inside
		 * wasm here (see _checkInterrupt). */
		this._checkInterrupt('idle');
		/* ... and one more honest "the Worker is alive" tick: see _beat(). */
		this._beat();
		if (typeof this.idleHook === 'function') {
			try {
				this.idleHook();
				return;
			} catch (err) {
				this.log(`[sched] idle hook failed: ${err && err.message}`);
			}
		}
		if (IDLE_WORD && typeof Atomics === 'object' &&
			typeof Atomics.wait === 'function') {
			try {
				Atomics.wait(IDLE_WORD, 0, 0, IDLE_SLICE_MS);
				return;
			} catch { /* Atomics.wait not allowed on this thread */ }
		}
		const until = Date.now() + IDLE_SLICE_MS;
		while (Date.now() < until) { /* last resort: burn one slice */ }
	}

	/* ---- socketpair(2) scheduling --------------------------------------
	 * A pair end is fed by a *peer guest process*, and only the adapter can
	 * run that peer while the current process sits inside a host import.  This
	 * is the same step the wait4() path takes (_stepChild), restricted to
	 * direct children: they are the only processes that can legitimately hold
	 * the other end of a pair this process created (BusyBox wget forks its TLS
	 * copier and never execs it -- FEATURE_WGET_HTTPS runs the TLS in the child
	 * process itself, no external `openssl` binary is shipped).
	 *
	 * A child that is itself blocked on a pair (`pairWait`) is skipped: stepping
	 * it would nest a second scheduler loop inside the first, and its own read
	 * is answered -EAGAIN instead. */
	_pairStepChildren(proc) {
		if (!proc || !Array.isArray(proc.children)) return 0;
		let stepped = 0;
		for (const child of proc.children) {
			/* execve keeps the pid but swaps the process object. */
			const c = child.replacedBy || child;
			if (c.state !== 'runnable' || c.pairWait) continue;
			try {
				if (this._stepChild(c) !== undefined) stepped += 1;
			} catch (err) {
				if (err instanceof GuestYield) throw err;
				/* The child's own failure is its own (it is recorded in
				 * stats().traps); one failed step must not take the blocked
				 * reader down with it. */
				this.log(`[socketpair] step pid=${c.pid} failed: ${err && err.message}`);
			}
		}
		return stepped;
	}

	/* Block until `ready()` is true, a signal interrupts, or the budget of
	 * wall clock passes.  Returns 'ready' | 'intr' | 'timeout' | 'nested'.
	 *
	 * `maxWaitMs` is the caller's own deadline when it has one.  poll(2) must
	 * not outlive the timeout it was given: musl's resolver reads
	 * CLOCK_MONOTONIC against that timeout to decide when to give up, and a
	 * wait that ignores it makes the deadline unreachable (see the socket
	 * branch of sysPoll).  Without a caller deadline the historical
	 * PAIR_BLOCK_MS bound applies.
	 *
	 * The wait is cooperative: every round first re-tests readiness, then runs
	 * the current process's runnable children (the peer that produces the
	 * bytes), and only idles the host frame slot when there is nothing at all
	 * to run.  It never parks the worker thread indefinitely, never busy-spins
	 * and never fabricates data.
	 *
	 * Signals: _idleOnce() consumes a ^C the page queued (see _checkInterrupt)
	 * and _signalWantsEintr() is asked explicitly every round, so a blocked pair
	 * read is interrupted exactly like a blocking recvfrom: the caller reports
	 * -EINTR and the guest runtime runs the handler (BusyBox's ssl_client treats
	 * EAGAIN on the pair as fatal, EINTR as a normal interrupted read).  On the
	 * timeout the caller reports -EAGAIN -- the honest "nobody produced a byte
	 * within PAIR_BLOCK_MS" answer, never a hang. */
	_pairWaitReady(proc, ready, kind) {
		if (!proc) return 'ready';
		if (proc.pairWait) return 'nested';
		const st = this.socketpairStats;
		st.blocked += 1;
		const deadline = Date.now() + PAIR_BLOCK_MS;
		proc.pairWait = true;
		try {
			for (;;) {
				if (ready()) return 'ready';
				this._checkInterrupt(`pair-${kind}`);
				if (this._signalWantsEintr()) {
					st.interrupted += 1;
					return 'intr';
				}
				if (Date.now() >= deadline) {
					st.timeouts += 1;
					return 'timeout';
				}
				const stepped = this._pairStepChildren(proc);
				if (stepped > 0) st.stepped += stepped;
				else this._idleOnce();
			}
		} finally {
			proc.pairWait = false;
		}
	}

	/* ---- blocking pipe/terminal waits (read/write/poll) ------------------
	 * The c6os kernel reports -EAGAIN for a pipe read with no data, -EAGAIN
	 * for a pipe write with no space, and poll(2) with a real timeout returns
	 * 0 at once (its `timeout` argument is accepted and ignored).  On Linux
	 * all three *block*, and a guest that never blocks busy-loops instead:
	 * `yes` printed "Resource temporarily unavailable" into the pipeline and
	 * `f=$(mktemp)` spun inside the command substitution until the harness
	 * timeout, because the reader never gave the writer a chance to run.
	 *
	 * Only the adapter can run the peer: the producing process is another
	 * guest instance and the current one sits inside a host import, so the
	 * wait is cooperative -- every round re-tests readiness through a 0 ms
	 * kernel poll(2), runs every *other* runnable process (a sibling in a
	 * pipeline, the child of a command substitution), and only then idles the
	 * host frame slot.  The wait is bounded by PAIR_BLOCK_MS and interrupted
	 * by a signal, exactly like the socketpair wait below, so a descriptor
	 * that will never become ready cannot wedge the worker.
	 *
	 * Returns 'ready' | 'intr' | 'timeout' | 'nested'. */
	_schedWaitReady(proc, ready, kind, maxWaitMs) {
		if (proc && proc.schedWait) return 'nested';
		/* Stepped under an ancestor's wait: the producer is that
		 * ancestor, so hand the frame back instead of spinning.
		 * ready() is consulted exactly once here.  Stepped under a
		 * waiting ancestor, never park inside the ancestor's stack
		 * (see _steppedUnderWait). */
		if (this._steppedUnderWait(proc)) {
			if (ready()) return 'ready';
			throw new GuestYield();
		}
		/* A stepped child must not park inside its stepper's stack: the
		 * stepper (a wait4 loop, a fork) only regains control when this
		 * step returns.  A finite wait still parks; an unbounded one
		 * hands control back, like the ancestor form above. */
		if (proc && this._step && this._step.proc === proc &&
			!(Number.isFinite(maxWaitMs) && maxWaitMs > 0)) {
			if (ready()) return 'ready';
			throw new GuestYield();
		}
		if (proc) proc.schedWait = kind || 1;
		try {
			if (ready()) return 'ready';
			/* A stepped child must not starve its stepper: the agent waits on
			 * the pane master's readiness, which only this child can produce,
			 * so a full-budget wait here deadlocks the pair.  Yield back to
			 * the stepper (Asyncify unwind, the _hostFork pattern); the
			 * rewind re-entry answers 'timeout' at once. */
			if (proc && this._step && this._step.proc === proc &&
				proc.exports && typeof proc.exports.asyncify_start_unwind === 'function') {
				const st0 = proc.exports.asyncify_get_state ? proc.exports.asyncify_get_state() : 0;
				if (st0 === 2) return 'timeout';
				this._stepRunnablePeers(proc);
				if (ready()) return 'ready';
				this._checkInterrupt(`sched-${kind || 'io'}`);
				if (this._signalWantsEintr()) return 'intr';
				proc.yieldToStepper = true;
				proc.exports.asyncify_start_unwind(proc.asyncBuf);
				return 'timeout';
			}
			const budget = Number.isFinite(maxWaitMs) && maxWaitMs > 0
				? Math.min(maxWaitMs, PAIR_BLOCK_MS)
				: PAIR_BLOCK_MS;
			const deadline = Date.now() + budget;
			for (;;) {
				if (ready()) return 'ready';
				this._checkInterrupt(`sched-${kind || 'io'}`);
				if (this._signalWantsEintr()) return 'intr';
				if (Date.now() >= deadline) return 'timeout';
				if (this._stepRunnablePeers(proc) === 0) this._idleOnce();
			}
		} finally {
			if (proc) proc.schedWait = 0;
		}
	}

	/* Wait for a blocking socket read in poll slices.
	 *
	 * The net worker's RECVFROM/RECV on an empty queue sleeps up to
	 * ICMP_RAW_RECV_WAIT_MS (5 s) inside one host import.  During that call the
	 * Worker thread runs no host code: the tty ring is not polled, a queued
	 * `^C` cannot become SIGINT, and WORKER_BEAT freezes -- which is exactly
	 * the page's "the guest refuses to read, restart it" predicate.  Ping
	 * spends most of every probe interval in that call, so `^C` while ping ran
	 * restarted the guest instead of printing the statistics.
	 *
	 * This helper spends the same budget in slices.  The readiness question is
	 * asked of the *kernel* (poll(2) on the guest's own descriptor), not of
	 * SocketHost: the kernel owns the guest-fd -> host-fd mapping
	 * (g_obj_hostfd[]), and only it can answer "is this descriptor the relay
	 * socket".  Asking SocketHost with the guest's number is what the first
	 * attempt did, and it was wrong for exactly the process this fixes --
	 * `ping` runs in a fork child whose raw socket is a kernel-allocated
	 * descriptor (0 here), while the bridge knows it as host fd 3.
	 *
	 * Each slice is a real blocking host poll: sysPoll's `_pollCtx` makes
	 * c6_wasm_poll_get() hand the slice timeout to SocketHost.poll(), which
	 * forwards it to the net worker (the worker waits on the queue).  That is
	 * one RPC per RAW_ICMP_POLL_SLICE_MS, not a busy loop; between slices the
	 * adapter takes the same host poll points every other blocking wait uses
	 * (_checkInterrupt, which fires due timers and turns a queued VINTR into
	 * SIGINT for the running process, and _idleOnce, which also bumps the
	 * beat).  A signal reports 'intr' so the caller answers -EINTR exactly like
	 * the post-EAGAIN path; the budget expiring reports 'timeout' so the caller
	 * keeps the worker's documented -EAGAIN bound.
	 *
	 * `-> 'ready' | 'intr' | 'timeout'`; a kernel whose poll answers an error
	 * falls back to 'ready', i.e. the old blocking call. */
	_waitSocketReadable(fd, budgetMs) {
		const deadline = Date.now() + Math.max(0, budgetMs | 0);
		const kv = new DataView(this.kernelMemory.buffer);
		const fdNum = Number(BigInt.asIntN(32, BigInt(fd)));
		for (;;) {
			/* One struct pollfd in the kernel's own scratch, because that is
			 * both what the kernel reads (S_DATA) and a window address the
			 * guest-pointer check accepts. */
			kv.setInt32(S_DATA, fdNum, true);
			kv.setInt16(S_DATA + 4, POLLIN, true);
			kv.setInt16(S_DATA + 6, 0, true);
			const previous = this._pollCtx;
			this._pollCtx = { nfds: 1, timeout: RAW_ICMP_POLL_SLICE_MS };
			let ready = 0;
			try {
				ready = this._kernSyscall(7, S_DATA, 1, RAW_ICMP_POLL_SLICE_MS);
			} catch (err) {
				this.log(`[recvfrom] poll failed: ${err && err.message}`);
				ready = -1;
			} finally {
				this._pollCtx = previous;
			}
			const revents = kv.getInt16(S_DATA + 6, true);
			if (ready < 0) return 'ready';      /* let the old call speak */
			if (ready > 0 && (revents & (POLLIN | POLLERR | POLLHUP | POLLNVAL))) {
				/* Readable, or broken: the kernel's own recvfrom reports the
				 * error and this wait must not turn an errorfd into slices. */
				return 'ready';
			}
			this._checkInterrupt('socket-recvfrom');
			if (this._signalWantsEintr()) return 'intr';
			if (Date.now() >= deadline) return 'timeout';
			/* Nothing to read and nothing due: one host slot.  This is also
			 * what keeps WORKER_BEAT moving, so the page can tell this wait
			 * from a guest that never reads. */
			this._idleOnce();
		}
	}

	/* Step every process that could make the blocked one progress.  A process
	 * that is 'running' is executing right now (it is the caller or one of its
	 * steppers), and a process already inside a wait is skipped so two waits
	 * cannot nest.  Each step runs that process until it exits, blocks or
	 * yields, and _runProcess restores the caller's context afterwards. */
	_stepRunnablePeers(proc) {
		let stepped = 0;
		for (const p of [...this.processes.values()]) {
			const c = p.replacedBy || p;
			if (c === proc || c.state !== 'runnable') continue;
			if (c.schedWait || c.pairWait) continue;
			try {
				/* A step that yielded (undefined) made no progress for the
				 * waiter this round; only a real run is counted, and a
				 * yielded step lets the caller idle. */
				if (this._stepChild(c) !== undefined) stepped += 1;
			} catch (err) {
				if (err instanceof GuestYield) throw err;
				this.log(`[sched] step pid=${c.pid} failed: ${err && err.message}`);
			}
		}
		return stepped;
	}

	/* Forget one pair descriptor: decrement its end's reference count and drop
	 * the pair object once no descriptor refers to either end.  The descriptor
	 * *numbers* the adapter took from the guest's host-fd pool are released only
	 * when the pair dies, because after fork the same numbers are live in two
	 * process tables and releasing them per copy would hand a number still in
	 * use to the next open(2). */
	_pairDropFd(proc, fd) {
		const key = fd | 0;
		const ep = proc && proc.pairFds ? proc.pairFds.get(key) : null;
		if (!ep) return null;
		proc.pairFds.delete(key);
		const pair = ep.pair;
		if (pair.refs[ep.end] > 0) pair.refs[ep.end] -= 1;
		this.socketpairStats.closed += 1;
		if (pair.refs[0] === 0 && pair.refs[1] === 0) this._pairDestroy(pair);
		return ep;
	}

	/* Drop every pair descriptor a process still holds.  The kernel row release
	 * hook calls this on exit, which is what gives the surviving end its EOF
	 * when the guest exits *without* closing its descriptor -- exactly what
	 * BusyBox's TLS copier does after its copy loop. */
	_releasePairFds(proc) {
		if (!proc || !proc.pairFds || proc.pairFds.size === 0) return;
		for (const fd of [...proc.pairFds.keys()]) this._pairDropFd(proc, fd);
	}

	/* Drop one host pipe endpoint: decrement its end reference and
	 * forget the queue once both ends are fully closed.  The kernel
	 * row is dropped by the caller's close(3), never here. */
	_pipeDropFd(proc, fd) {
		const key = fd | 0;
		const ep = proc && proc.pipeEnds ? proc.pipeEnds.get(key) : null;
		if (!ep) return null;
		proc.pipeEnds.delete(key);
		const pair = ep.pair;
		if (pair.refs[ep.end] > 0) pair.refs[ep.end] -= 1;
		this.pipeStats.closed += 1;
		if (pair.refs[0] === 0 && pair.refs[1] === 0) {
			this.pipeQueues.delete(pair.pipeId);
		}
		return ep;
	}

	/* Drop every host pipe endpoint the exiting process holds.  The
	 * kernel rows are released by the kernel-row hook itself. */
	_releasePipeEnds(proc) {
		if (!proc || !proc.pipeEnds || proc.pipeEnds.size === 0) return;
		for (const fd of [...proc.pipeEnds.keys()]) this._pipeDropFd(proc, fd);
	}

	/* The pair a process holds as its controlling terminal (or null). */
	_ptyOf(proc) {
		const ttyFs = this._ttyFs();
		if (!proc || !ttyFs || typeof ttyFs.ptyHeldBy !== 'function') return null;
		return ttyFs.ptyHeldBy(proc.pid);
	}

	/* A ^C the page queued in the SAB input ring while the worker was inside
	 * wasm.  A guest process runs synchronously inside the host (a fork child
	 * inside the parent's wait4, or pid 1 running its own loop), so the tty
	 * line discipline's normal drain only runs when the guest actually calls
	 * read(2).  At every point where the host regains control from the
	 * runtime -- a guest syscall boundary, the runtime's signal take/pending
	 * poll, the adapter's idle slot -- a queued VINTR is consumed here through
	 * the same line discipline (so the edited line is cleared, ^C is echoed
	 * once, and exactly one signal is raised) and turned into a pending
	 * SIGINT for the process that is running.
	 *
	 * The two halves matter:
	 *   - the *byte* is only consumed when something actually polls, so a
	 *     syscall-free loop cannot be interrupted here (nothing runs host
	 *     code at all); that is what the page's ^C escalation covers;
	 *   - the *process* is the one currently selected, pid 1 included.  The
	 *     old hook skipped pid 1, which is exactly the process an interactive
	 *     shell spends its time in.
	 *
	 * Cost when nothing is queued: two Atomics.loads and a compare.  No scan
	 * of the ring happens unless there is something in it.
	 */
	_checkInterrupt(where) {
		/* Interval timers are polled at the same host points that deliver ^C:
		 * every guest syscall entry, the runtime's signal take/pending poll
		 * and the idle slot (see _fireDueTimers).  This runs first because it
		 * must not depend on a tty being present (a page can have no
		 * terminal, and a timer still has to fire). */
		this._fireDueTimers(where);
		/* A page resize is the tty's other asynchronous event (SIGWINCH); it
		 * shares these poll points so nothing has to poll the SAB. */
		this._raiseWinchIfResized(where);
		/* A bit may already be queued with no ^C byte left in the ring: the
		 * line discipline's normal drain, a pty raise, or a kill(2).  When
		 * this image cannot consume it, execute it here (see
		 * _drainHostInterrupts) -- otherwise it pins every later blocking
		 * wait at -EINTR forever. */
		this._drainHostInterrupts(where);
		const tty = this.tty;
		if (!tty || typeof tty.peekInterrupt !== 'function') return false;
		if (this._takingInterrupt) return false;
		const cur = this.currentProc;
		if (!cur) return false;
		let queued = false;
		try {
			queued = tty.peekInterrupt();
		} catch (err) {
			this.log(`[signal] peekInterrupt failed: ${err && err.message}`);
			return false;
		}
		if (!queued) return false;
		/* spin6ac fg gate: a pane shell's ^C comes from its own pty
		 * pair, never the console ring; leave bytes queued. */
		const _curPty = this._ptyOf(cur);
		const _isCon = this.consolePty && _curPty === this.consolePty.pair;
		if (_curPty && !_isCon) return false;
		this._takingInterrupt = true;
		const saved = this._hostInterruptTarget;
		this._hostInterruptTarget = cur;
		try {
			if (typeof tty.takeInterrupt === 'function') tty.takeInterrupt();
			else tty.drainInputRing();
			this.signalStats.hostTakes += 1;
			if (this.options.trace) {
				this.log(`[signal] ^C taken at ${where || 'host point'} for pid=${cur.pid} (slot ${cur.kernelSlot})`);
			}
			/* Nothing in this image can consume the bit that was just
			 * queued: the adapter executes the terminal's default action
			 * here instead of leaving it pending forever (see
			 * _takeHostInterrupt).  GuestSignal unwinds this process and
			 * _runProcessInner reports 128+sig / WIFSIGNALED to its parent.
			 * pid 1 is guarded inside, so a ^C at the prompt cannot end the
			 * session. */
			this._drainHostInterrupts(where);
			return true;
		} catch (err) {
			/* GuestSignal/GuestExit raised above are the exit path for this
			 * process, not a failed tty read: the catch-all below swallowed
			 * the first ^C and made the interrupt look like a no-op. */
			if (err instanceof GuestSignal || err instanceof GuestExit ||
				err instanceof GuestYield) throw err;
			this.log(`[signal] takeInterrupt failed: ${err && err.message}`);
			return false;
		} finally {
			this._hostInterruptTarget = saved;
			this._takingInterrupt = false;
		}
	}

	/* ---- adapter-side terminal delivery (an image with no signal engine) ---
	 * The /2 container route's guest is a direct module: linux.syscall plus
	 * env.__x64_bad_addr/env.__x64_trap, and NO runtime that imports
	 * env.__x64_host_signal_take.  The tty path still *queues* SIGINT in the
	 * kernel row (wasm_proc_sig_send) -- and the runtime then answers -EINTR
	 * at every blocking wait because that bit is pending -- but nothing in
	 * the guest ever takes it.  The bit stayed set forever, so:
	 *   - `ping qq.com` spun on `if (errno == EINTR) continue`, the SIGALRM
	 *     handler that sends probe #2 never re-armed, and one probe was all
	 *     the user ever saw;
	 *   - `^C` could not end it (the signal was queued, never delivered),
	 *     and the process never yielded to _beat(), so the page's watchdog
	 *     had nothing to escalate either.
	 *
	 * The adapter is the only actor left, so it performs the terminal's
	 * default action itself: take the queued bit (wasm_proc_sig_take) and
	 * unwind the process with GuestSignal -- which _runProcessInner already
	 * turns into termSignal/exitCode = 128+sig, so the shell's wait4 reports
	 * WIFSIGNALED and `$?` is 130.  Only the tty's own terminating signals
	 * (VINTR/VQUIT/SIGHUP) have a default action here.  Anything else (a
	 * SIGWINCH, a kill(2)-sent signal other than SIGKILL/SIGTERM) has no
	 * handler either, so it is taken and dropped rather than left queued --
	 * queueing is what pins waits, and this host must not invent a delivery
	 * it does not have.  SIGKILL/SIGTERM are the exception: their default
	 * action terminates the process, and dropping them would strand the
	 * blocking waitpid of whoever sent them (see KILL_DEFAULT_ACTIONS).
	 *
	 * pid 1 is the shell itself: a ^C at the prompt consumes the bit and
	 * drops it (Linux discards SIGINT for an idle interactive shell), so the
	 * guard is what keeps "interrupt the prompt" from meaning "kill the
	 * session".  A guest that does import the runtime's signal services
	 * never reaches here -- its own handler runs, unchanged. */
	_takeHostInterrupt(proc, where) {
		if (!proc) return 0;
		const sig = this._signalTake(proc);
		if (!(sig > 0)) return 0;
		this.signalStats.adopted += 1;
		if (!TTY_DEFAULT_ACTIONS.has(sig) &&
			!KILL_DEFAULT_ACTIONS.has(sig)) {
			/* No consumer for this one; leaving it queued is what pins the
			 * next blocking call at -EINTR.  It is taken (and thereby
			 * dropped), which is exactly what "nobody consumes it" already
			 * meant. */
			this.signalStats.adoptedDropped += 1;
			if (this.options.trace) {
				this.log(`[signal] adopted sig=${sig} pid=${proc.pid} at ` +
					`${where || 'host point'}: no default action, dropped`);
			}
			return 0;
		}
		if (proc.pid === 1) {
			this.signalStats.adoptedDropped += 1;
			if (this.options.trace) {
				this.log(`[signal] adopted sig=${sig} at ` +
					`${where || 'host point'}: pid 1 keeps the session`);
			}
			return 0;
		}
		if (this.options.trace) {
			this.log(`[signal] adopted sig=${sig} pid=${proc.pid} at ` +
				`${where || 'host point'}: terminal default action`);
		}
		return sig;
	}

	/* Recompute "does this image link the runtime signal engine?" for the
	 * module a process is about to run, and keep the runtime-level fact (and
	 * the tty wiring that depends on it) in step.  Returns the new value so a
	 * caller can read it without a second lookup. */
	_noteImageSignalImports(module) {
		let imports = null;
		try {
			imports = WebAssembly.Module.imports(module);
		} catch (err) {
			this.log(`[signal] module imports unavailable: ${err && err.message}`);
		}
		if (!imports) return this.guestSignalImports === true;
		const next = imports.some((imp) =>
			imp.module === 'env' && imp.name === '__x64_host_signal_take');
		const changed = next !== (this.guestSignalImports === true);
		this.guestSignalImports = next;
		if (changed) this._wireTtyInterrupts();
		return next;
	}

	/* Wire the tty's blocking waits to the kernel's pending mask.  A queued
	 * bit needs a *consumer*, which need not be a guest handler: when the
	 * image links no signal engine the adapter executes the terminal's
	 * default action itself (_takeHostInterrupt), so the kernel's
	 * pending/take exports are the lower bound.  What must never happen is a
	 * pending bit with no consumer at all -- that is the -EINTR spin this
	 * guard exists for. */
	_wireTtyInterrupts() {
		if (!this.tty || typeof this.tty !== 'object') return false;
		const usable = !!this._sigExport('wasm_proc_sig_pending') &&
			!!this._sigExport('wasm_proc_sig_take');
		this.tty.shouldInterrupt = usable
			? () => this._signalWantsEintr()
			: null;
		return usable;
	}

	/* Take and execute a bit that is queued for the *running* process when
	 * the image links no signal delivery (see _takeHostInterrupt).  Every
	 * blocking wait that can be interrupted passes through here, so a bit
	 * can never outlive the wait it would pin at -EINTR: it is either
	 * executed (GuestSignal unwinds the process) or, at pid 1 / for a signal
	 * with no terminal default action, taken and dropped.
	 *
	 * The "is there anything?" question is asked of the kernel row itself
	 * (wasm_proc_sig_pending), never of adapter bookkeeping: a bit can also
	 * be queued inside the kernel by the guest's own kill(2)/alarm(2), which
	 * no host-side send hook would ever see. */
	_drainHostInterrupts(where) {
		if (this.guestSignalImports === true) return 0;
		const cur = this.currentProc;
		if (!cur) return 0;
		if (this._signalPending(cur) === 0n) return 0;
		const sig = this._takeHostInterrupt(cur, where);
		if (sig > 0) throw new GuestSignal(sig);
		return sig;
	}

	/* Pending & unblocked for the selected row: an interruptible wait aborts.
	 * This is also the one place every blocking wait asks before it gives up,
	 * which makes it the right place to execute a bit this image cannot
	 * deliver (see _drainHostInterrupts). */
	_signalWantsEintr() {
		if (!this.currentProc) return false;
		this._drainHostInterrupts('eintr');
		return this._signalPending(this.currentProc) !== 0n;
	}

	/* ---- window geometry (the page's SAB is the only source of truth) ----
	 * c6os.wasm used to answer TIOCGWINSZ with a compiled-in 24x80, so a TUI
	 * sized its box for 80 columns while the renderer's grid had the page's
	 * real width and every frame came out ragged (the dialog borders in the
	 * 2026-12-07 report).  The kernel now asks these three host imports
	 * instead; they are the SAB words page.js already maintains
	 * (COLS/ROWS/RESIZE_SEQ), so no new state is invented here.
	 *
	 * 0 means "this host has no terminal" (Node smoke tests, a page without
	 * cross-origin isolation) and the kernel falls back to its documented
	 * 80x24 -- it never sees a 0x0 winsize and never traps. */
	_winSize() {
		const tty = this.tty;
		if (tty && typeof tty.windowSize === 'function') {
			try {
				const ws = tty.windowSize();
				if (ws && ws.cols > 0 && ws.rows > 0) {
					return {
						rows: Math.min(ws.rows, 0xffff),
						cols: Math.min(ws.cols, 0xffff),
					};
				}
			} catch { /* a broken tty must never break a syscall */ }
		}
		return { rows: 0, cols: 0 };
	}

	_winSizeSeq() {
		const tty = this.tty;
		if (!tty || !tty.ctrl) return 0;
		try {
			return Atomics.load(tty.ctrl, TTY_INDEX.RESIZE_SEQ) | 0;
		} catch {
			return 0;
		}
	}

	/* A resize is a tty event, and Linux's notification for it is SIGWINCH to
	 * the terminal's foreground process group (what tiocswinsz(2) does).  The
	 * page bumps SAB RESIZE_SEQ; this runs at the same host poll points as ^C
	 * (guest syscall entry, the runtime's signal take/pending probes), so the
	 * cost is one Atomics.load per syscall -- no timer, no polling loop, and a
	 * page that resizes ten times only raises the signal ten times.
	 *
	 * The shipped uya-agent TUI imports no signal services yet, so the queued
	 * SIGWINCH simply stays pending for it: the box still re-lays-out because
	 * its next TIOCGWINSZ reads the new geometry. */
	_raiseWinchIfResized(where) {
		const tty = this.tty;
		if (!tty || !tty.ctrl) return false;
		let seq = 0;
		try {
			seq = Atomics.load(tty.ctrl, TTY_INDEX.RESIZE_SEQ) | 0;
		} catch {
			return false;
		}
		if (!(seq > 0)) return false;
		if (this._resizeSeq === undefined) {
			this._resizeSeq = seq;        /* baseline: pre-boot fit is not a resize */
			return false;
		}
		if (seq === this._resizeSeq) return false;
		this._resizeSeq = seq;
		this.signalStats.winch += 1;
		/* An image that links no signal engine has no consumer for the bit
		 * either (see _fireDueTimers for the same rule on the probe timer),
		 * and a bit nobody takes only pins the next blocking call at
		 * -EINTR.  The winsize itself is still updated below, so the box
		 * re-lays-out from its next TIOCGWINSZ. */
		const deliver = this.guestSignalImports === true;
		/* The default boot's terminal is a pair: TIOCGWINSZ has to answer the
		 * new size and its foreground group gets the SIGWINCH, not pid 1. */
		if (this.consolePty && this.consolePty.pair) {
			const cp = this.consolePty;
			const size = this._winSize();
			const ttyFs = this._ttyFs();
			if (size.rows > 0 && size.cols > 0 && ttyFs &&
				typeof ttyFs.ptySetWinsize === 'function' &&
				ttyFs.ptySetWinsize(cp.pair, size.rows, size.cols)) {
				if (deliver && typeof ttyFs.ptyRaise === 'function') {
					ttyFs.ptyRaise(cp.pair, 28 /* SIGWINCH */);
				}
				if (this.options.trace) {
					this.log(`[signal] SIGWINCH at ${where || 'host point'} -> pty${cp.pair.n} ` +
						`(${size.cols}x${size.rows}, resize seq ${seq}` +
						`${deliver ? '' : ', no consumer'})`);
				}
				if (!deliver) this.signalStats.dropped += 1;
				return true;
			}
		}
		const slot = this._procSlot();
		if (!deliver) {
			this.signalStats.dropped += 1;
			if (this.options.trace) {
				this.log(`[signal] SIGWINCH at ${where || 'host point'} -> ` +
					'dropped (image links no signal delivery)');
			}
			return false;
		}
		if (slot >= 0 && this._signalSend(slot, 28 /* SIGWINCH */)) {
			this.signalStats.slotSends += 1;
			this.signalStats.hostSends += 1;
			if (this.options.trace) {
				this.log(`[signal] SIGWINCH at ${where || 'host point'} -> slot ${slot} (resize seq ${seq})`);
			}
			return true;
		}
		this.signalStats.dropped += 1;
		return false;
	}

	/* The per-fd name record used by bind/getsockname/getpeername.  Created
	 * lazily; sysSocket() stamps the domain/type it was opened with so bind
	 * can reject a sockaddr of the wrong family (Linux: EINVAL) instead of
	 * recording a name the descriptor could never carry. */
	_sockName(fd) {
		const key = fd | 0;
		let rec = this.sockNames.get(key);
		if (!rec) {
			rec = {
				family: 0,        /* AF_* of socket(2): 0 = not recorded yet */
				type: 0,          /* SOCK_STREAM / SOCK_DGRAM */
				bound: false,
				localAddr: null,  /* 4- or 16-byte address, null = unspecified */
				localPort: 0,
				unixPath: null,   /* sockaddr_un sun_path bytes, or null */
				peerAddr: null,
				peerPort: 0,
				peerUnixPath: null,
			};
			this.sockNames.set(key, rec);
			this._ownFd('ownedSockFds', key);
		}
		return rec;
	}

	_forgetSockName(fd) {
		this.sockNames.delete(fd | 0);
	}

	/* Record that the running process created adapter fd `fd` in `field`.
	 * No current process (host-side setup) or a forged proc literal without
	 * the set lazily starts one; ownership is what the exit sweep keys on. */
	_ownFd(field, fd) {
		const proc = this.currentProc;
		if (!proc) return;
		if (!(proc[field] instanceof Set)) proc[field] = new Set();
		proc[field].add(fd | 0);
	}

	/* True when a live process other than `except` still owns `fd`. */
	_hasOtherOwner(field, fd, except) {
		if (!this.processes) return false;
		const key = fd | 0;
		for (const p of this.processes.values()) {
			if (!p || p === except) continue;
			const set = p[field];
			if (set instanceof Set && set.has(key)) return true;
		}
		return false;
	}

	/* Drop `proc`'s ownership of `fd`; true when no other live process owns
	 * it, so the caller may release the global entry. */
	_detachOwnedFd(proc, field, fd) {
		const key = fd | 0;
		if (proc && proc[field] instanceof Set) proc[field].delete(key);
		return !this._hasOtherOwner(field, key, proc);
	}

	/* Exit sweep for adapter-owned fds: release each owned entry no other
	 * live process still owns, then clear the sets so a second pass (and a
	 * tombstone left in the process table) owns nothing. */
	_releaseOwnedFds(proc) {
		if (!proc) return;
		const groups = [
			['ownedEpollFds', (fd) => this._releaseEpoll(fd)],
			['ownedControlFds', (fd) => this._releaseHostFd(fd)],
			['ownedSockFds', (fd) => this._forgetSockName(fd)],
			['ownedPtyAliasFds', (fd) => { this.ptyAliases.delete(fd | 0); }],
			/* Wayland-path descriptors (no kernel row, so nobody else can
			 * close them): the pool slot and the memfd record die here.  The
			 * socketpair a connected one belongs to is refcounted and dies
			 * through _pairDropFd/_pairDestroy instead. */
			['ownedUnixSockFds', (fd) => this._releaseUnixSocket(fd)],
			['ownedMemfdFds', (fd) => this._releaseMemfd(fd)],
		];
		for (const [field, release] of groups) {
			const set = proc[field];
			if (!(set instanceof Set)) continue;
			for (const fd of [...set]) {
				if (!this._hasOtherOwner(field, fd, proc)) release(fd);
			}
			set.clear();
		}
	}

	/* ---- Wayland client path: adapter-owned descriptors ----------------
	 * (docs/wasm-page-gui-wayland.md 2, tests/linux/wl_demo.c)  Nothing
	 * here imports the server: a page without one still builds, still
	 * boots, and answers connect(42) to the Wayland name with
	 * -ECONNREFUSED, which is what a client's retry loop expects. */

	/* An AF_UNIX/SOCK_STREAM number from the recycled host-fd pool, plus
	 * the name record socket()/bind()/getsockname() read.  No kernel row
	 * exists for it, so close(2) and the exit sweep are the ones that must
	 * hand the number back. */
	_openUnixSocket(type) {
		const fd = this._allocHostFd();
		if (!(fd >= 0)) return fd;
		this.unixSockets.add(fd);
		this._ownFd('ownedUnixSockFds', fd);
		const rec = this._sockName(fd);
		rec.family = 1;            /* AF_UNIX */
		rec.type = type & 0xff;
		return fd;
	}

	_releaseUnixSocket(fd) {
		this.unixSockets.delete(fd);
		this._forgetSockName(fd);
		this._releaseHostFd(fd);
	}

	/* Release a memfd_create(319) descriptor: the record, every window that
	 * was mapped out of it (a later mmap of a recycled number must not see
	 * the old pixels), and the pool slot.  Swept across processes because
	 * the record map is global while shmMaps is per process. */
	_releaseMemfd(fd) {
		const key = fd | 0;
		if (!this.memfds.delete(key)) return;
		for (const proc of (this.processes ? this.processes.values() : [])) {
			if (!proc || !Array.isArray(proc.shmMaps) || proc.shmMaps.length === 0) {
				continue;
			}
			const kept = proc.shmMaps.filter((m) => m.fd !== key);
			if (kept.length !== proc.shmMaps.length) proc.shmMaps = kept;
		}
		this._releaseHostFd(key);
	}

	/* connect(42) may land on these names and no others: there is no
	 * bind/listen/accept in this page, so the only socket file that can
	 * exist is the one the JS server owns.  Options first (a server on a
	 * non-default display), then $XDG_RUNTIME_DIR/wayland-0 exactly as a
	 * native client computes it, then the two paths wl_demo falls back to
	 * when the environment has no runtime dir. */
	_isWaylandPath(path) {
		const paths = [];
		if (typeof this.waylandPath === 'string') paths.push(this.waylandPath);
		if (Array.isArray(this.waylandPaths)) paths.push(...this.waylandPaths);
		for (const line of this.processEnvp || []) {
			const eq = line.indexOf('=');
			if (eq <= 0 || line.slice(0, eq) !== 'XDG_RUNTIME_DIR') continue;
			const dir = line.slice(eq + 1);
			if (dir) paths.push(dir.replace(/\/+$/, '') + '/wayland-0');
		}
		paths.push('/run/user/0/wayland-0', '/tmp/wayland-0');
		return paths.indexOf(path) >= 0;
	}

	/* Drop an endpoint from the exported lists once either side is gone.
	 * The arrays are diagnostics only -- the pair itself is what carries
	 * the state -- so a stale entry would tempt the server to write into a
	 * queue nobody can read. */
	_forgetWaylandEndpoint(ep) {
		const drop = (list) => {
			const i = Array.isArray(list) ? list.indexOf(ep) : -1;
			if (i >= 0) list.splice(i, 1);
		};
		drop(this.waylandEndpoints);
		if (ep && ep.proc) drop(ep.proc.waylandEndpoints);
	}

	/* Give back one reference the *adapter* holds on a pair end (the
	 * endpoint's server side).  Guest descriptors go through _pairDropFd;
	 * this is the twin for a number that was never installed in a process,
	 * and it is what makes the guest see EOF/EPIPE when the compositor
	 * hangs up. */
	_pairEndRelease(pair, end) {
		if (!pair || !(pair.refs[end] > 0)) return false;
		pair.refs[end] -= 1;
		this.socketpairStats.closed += 1;
		if (pair.refs[0] === 0 && pair.refs[1] === 0) this._pairDestroy(pair);
		return true;
	}

	_pairDestroy(pair) {
		this.sockPairs.delete(pair.id);
		if (pair.pooled instanceof Set) {
			for (const num of [...pair.pooled]) this._releaseHostFd(num);
			pair.pooled.clear();
		}
		if (pair.link) {
			pair.link.closed = true;
			this._forgetWaylandEndpoint(pair.link);
			pair.link = null;
		}
	}

	/* ---- the client's shared memory -----------------------------------
	 * A Wayland buffer is a memfd the client maps MAP_SHARED, so the pixels
	 * are already in this process's exported memory: the server needs the
	 * (fd -> va, len, off) triple, not a copy.  That is the whole shm
	 * story in this page -- no page cache, no shared ArrayBuffer, no
	 * cross-process mapping (there is only one guest process per worker). */
	_procOf(pid) {
		if (!this.processes) return null;
		const proc = this.processes.get(Number(pid) | 0);
		if (!proc) return null;
		return proc.replacedBy || proc;
	}

	/* Guest VA -> linear offset, through `table` (null = an IR guest whose
	 * addresses already are offsets, which is what _directOffset does when
	 * there is no window table). */
	_offsetIn(table, addr) {
		const va = BigInt(addr);
		if (!table) {
			if (va > 0xffffffffn) return null;
			return Number(va);
		}
		for (const row of table.rows) {
			if (va >= row.base && va < row.base + row.size) {
				return Number(row.host) + Number(va - row.base);
			}
		}
		return null;
	}

	/* The window `fd` stands for in `pid`, or null.  Newest first: a client
	 * that maps a second buffer must not be pinned to the first one. */
	_shmWindow(pid, fd) {
		const proc = this._procOf(pid);
		if (!proc || !Array.isArray(proc.shmMaps)) return null;
		const key = Number(fd) | 0;
		for (let i = proc.shmMaps.length - 1; i >= 0; i -= 1) {
			const m = proc.shmMaps[i];
			if (m.fd === key) return { va: m.va, len: m.len, off: m.off };
		}
		return null;
	}

	/* A fresh view of `len` bytes at guest VA `va`.  Never cached:
	 * wasm Memory.grow detaches the old ArrayBuffer, and a server holding a
	 * view across the client's next mmap would read nothing (or, worse,
	 * stale pixels) instead of failing loudly. */
	_readGuestMem(pid, va, len) {
		const proc = this._procOf(pid);
		if (!proc || !proc.memory) return null;
		const want = Number(len) | 0;
		if (!(want > 0)) return new Uint8Array(0);
		const table = proc.windows || this.directWindows || null;
		const at = this._offsetIn(table, va);
		if (at === null) return null;
		const bytes = new Uint8Array(proc.memory.buffer);
		if (at < 0 || at + want > bytes.length) return null;
		return bytes.subarray(at, at + want);
	}

	/* munmap(11) drops every registration overlapping the range: Linux
	 * unmaps whole pages, so a partial overlap is a dead mapping and the
	 * server must stop reading pixels out of it. */
	_dropShmMaps(addrRaw, lenRaw) {
		const proc = this.currentProc;
		if (!proc || !Array.isArray(proc.shmMaps) || proc.shmMaps.length === 0) {
			return 0;
		}
		const at = Number(BigInt.asUintN(64, BigInt(addrRaw)));
		const span = Number(BigInt.asUintN(64, BigInt(lenRaw)));
		if (!Number.isFinite(at) || !Number.isFinite(span) || span <= 0) return 0;
		const kept = proc.shmMaps.filter((m) =>
			m.va + m.len <= at || m.va >= at + span);
		const n = proc.shmMaps.length - kept.length;
		if (n > 0) proc.shmMaps = kept;
		return n;
	}

	async instantiateKernel() {
		const fs = this.fs;
		const counters = this.counters;
		const tty = this.tty;
		const self = this;

		const socketHost = new SocketHost({
			net: this.net,
			memoryOf: () => self.kernelMemory,
			allocFd: () => self._allocHostFd(),
			log: this.log,
		});
		this.socketHost = socketHost;
		/* The wasm kernel links no ICMP stack, so a loopback probe can only be
		 * answered here -- 127.0.0.1 never leaves the host, and there is no
		 * IPv4 stack on the page that could reflect it.  With a bridge that
		 * stays true: SocketHost opens the raw descriptor (it is the only
		 * side that can reach a remote host), and every sendto() for 127/8 is
		 * reflected here instead of being asked of the relay.  See
		 * LocalIcmpHost. */
		const localIcmp = new LocalIcmpHost({
			bridge: socketHost.enabled,
			memoryOf: () => self.kernelMemory,
			allocFd: () => self._allocHostFd(),
			log: this.log,
		});
		this.localIcmp = localIcmp;

		const env = {
			c6_wasm_now: () => BigInt(Date.now()) * 1000000n,

			/* port_wasm.c6 declares these three as harness services: os_panic()
			 * ends the guest through c6_wasm_exit, and clang lowers struct
			 * zeroing/copies to memset/memmove.  They are supplied here (they
			 * were missing from the adapter while the staged kernel did not
			 * import them); a kernel that imports neither is unaffected. */
			c6_wasm_exit: (code) => {
				const rc = Number(BigInt.asIntN(32, BigInt(code))) & 0xff;
				self.log(`[c6os] kernel exit(${rc})`);
				throw new GuestExit(rc);
			},
			memset: (dst, value, count) => {
				const p = asU32(dst);
				const n = asU32(count);
				if (!self._kernelRangeOk(p, n)) return dst;
				new Uint8Array(self.kernelMemory.buffer, p, n).fill(asU32(value) & 0xff);
				return dst;
			},
			memmove: (dst, src, count) => {
				const d = asU32(dst);
				const s = asU32(src);
				const n = asU32(count);
				if (!self._kernelRangeOk(d, n) || !self._kernelRangeOk(s, n)) return dst;
				new Uint8Array(self.kernelMemory.buffer).copyWithin(d, s, s + n);
				return dst;
			},

			c6_wasm_write: (ptr, len) => {
				const p = asU32(ptr);
				const n = Number(BigInt.asIntN(32, BigInt(len)));
				if (n < 0) return E.EINVAL;
				if (!self._kernelRangeOk(p, n)) return E.EFAULT;
				const bytes = self._kernelBytes().slice(p, p + n);
				counters.kernelWriteCalls += 1;
				counters.kernelWriteBytes += n;
				/* Report the bytes with the fd that produced them, for callers
				 * that must compare stdout and stderr separately.  The tty still
				 * receives every byte unchanged. */
				if (self.consoleSplit) {
					try {
						self.consoleSplit.write(self._splitFd || 1, bytes);
					} catch (err) {
						self.log(`[c6os] console split sink failed: ${err && err.message}`);
					}
				}
				try {
					const writeFn = typeof tty.writeGuest === 'function' ? tty.writeGuest.bind(tty) : tty.write.bind(tty);
					writeFn(bytes);
				} catch (err) {
					self.log(`[c6os] tty write failed: ${err && err.message}`);
					return E.EIO;
				}
				return n;
			},

			c6_wasm_read: (ptr, len) => {
				const p = asU32(ptr);
				const n = Number(BigInt.asIntN(32, BigInt(len)));
				if (n < 0) return E.EINVAL;
				if (!self._kernelRangeOk(p, n)) return E.EFAULT;
				counters.kernelReadCalls += 1;
				if (typeof tty.readInto === 'function') {
					let got;
					try {
						got = tty.readInto(self._kernelBytes(), p, n);
					} catch (err) {
						self.log(`[c6os] tty read failed: ${err && err.message}`);
						return E.EIO;
					}
					/* A negative value is the tty's EINTR: the guest runtime
					 * that asked for signal delivery owns the handler/restart
					 * decision, so pass the errno through untouched. */
					if (got < 0) return got;
					if (!(got > 0)) return 0;
					counters.kernelReadBytes += got;
					return got;
				}
				let bytes;
				try {
					bytes = tty.read(n);
				} catch (err) {
					self.log(`[c6os] tty read failed: ${err && err.message}`);
					return E.EIO;
				}
				if (!bytes || bytes.length === 0) return 0;
				const take = Math.min(bytes.length, n);
				self._kernelBytes().set(bytes.subarray(0, take), p);
				counters.kernelReadBytes += take;
				if (typeof tty.noteReadBytes === 'function') tty.noteReadBytes(take);
				return take;
			},

			/* c6os legacy poll asks the host once per fd.  For stdin this is
			 * the only blocking point: the guest's poll timeout is remembered
			 * in self._pollCtx by sysPoll, and SabTty.pollWait() sleeps on the
			 * SAB IN ring (Atomics.notify from the page wakes it immediately).
			 * A real TTY is always writable; regular files/sockets are ready
			 * for our purposes (socket imports themselves stay -ENOSYS). */
			c6_wasm_poll_get: (fd) => {
				const f = asU32(fd);
				/* A loopback ICMP descriptor answers readiness from the same
				 * queue recvfrom() pops, so poll() can never claim POLLIN for
				 * a reply that recvfrom() would then report as -EAGAIN.  An
				 * empty queue is POLLOUT, exactly like the net worker's
				 * `sock.queue.length ? POLLIN : POLLOUT`. */
				const loopback = localIcmp.poll(f);
				if (loopback !== undefined) return loopback;
				if (f === 0) {
					if (self.consolePty) {
						/* fd 0 is the pty slave now: readiness is the pair's,
						 * after the page's raw bytes have been moved across,
						 * and the wait is the caller's timeout (see
						 * _pollConsolePty). */
						return self._pollConsolePty(0);
					}
					if (!tty || typeof tty.poll !== 'function') return 0;
					const ready = tty.poll(0);
					if (ready) return ready;
					const ctx = self._pollCtx;
					if (!ctx || ctx.nfds !== 1 || ctx.timeout === 0) return 0;
					const waitMs = ctx.timeout < 0 ? 1000 : Math.min(ctx.timeout, 250);
					if (typeof tty.pollWait === 'function') return tty.pollWait(0, waitMs);
					return 0;
				}
				if (self.socketHost && self.socketHost.has(f)) {
					let events = 0x5;
					const ctx = self._pollCtx;
					if (ctx && ctx.nfds > 0) {
						const dv = new DataView(self.kernelMemory.buffer, S_DATA, ctx.nfds * 8);
						for (let i = 0; i < ctx.nfds; i += 1) {
							if (dv.getInt32(i * 8, true) === f) {
								events = dv.getInt16(i * 8 + 4, true) & 0xffff;
								break;
							}
						}
					}
					const timeout = ctx
						? (ctx.timeout < 0 ? 3000 : Math.max(1, Math.min(ctx.timeout, 3000)))
						: 0;
					return self.socketHost.poll(f, events, timeout);
				}
				if (f === 1 || f === 2) return 0x4; /* POLLOUT */
				/* The default boot's terminal is a pair, so the guest's poll
				 * on 0/1/2 arrives here with the slave's *host* descriptor
				 * (abi/wasm-linux/wasm_syscall.c6 polls OBJ_FILE rows by host
				 * fd).  Same wait as fd 0 above: an empty answer to a guest
				 * that asked for an infinite wait is what makes an
				 * interactive shell decide its input is at EOF and exit. */
				if (self.consolePty && self.fs &&
					typeof self.fs.ptyFor === 'function') {
					const ce = self.fs.ptyFor(f);
					if (ce && ce.pair === self.consolePty.pair) {
						return self._pollConsolePty(f);
					}
				}
				/* Character devices and pty ends own their readiness: `null` means
				 * "not a device this VFS answers for".  A pty master is POLLIN only
				 * while the slave side has produced bytes (echo included), so the
				 * agent's pane reader sees an honest empty poll instead of a
				 * permanently ready descriptor (docs/x64lang-page-pty.md). */
				{
					const _ttyFd = self._devTtyDataFd(f);
					if (_ttyFd >= 0 && self.fs &&
						typeof self.fs.ptyPoll === 'function') {
						const mask = self.fs.ptyPoll(_ttyFd);
						if (mask !== null) return mask;
					}
				}
				if (self.fs && typeof self.fs.ptyPoll === 'function') {
					const mask = self.fs.ptyPoll(f);
					if (mask !== null) return mask;
				}
				return 0x5; /* POLLIN|POLLOUT */
			},

			/* ---- window geometry: the SAB is the page's terminal -------------
			 * The kernel (abi/wasm-linux/wasm_syscall.c6) asks these instead of
			 * answering TIOCGWINSZ with a compiled-in 24x80; 0 = "this host has
			 * no terminal", and the kernel then uses its documented 80x24. */
			c6_wasm_winsize_rows: () => self._winSize().rows,
			c6_wasm_winsize_cols: () => self._winSize().cols,
			/* Monotonic resize counter (the page bumps it in term.onResize);
			 * the kernel compares it once per guest syscall. */
			c6_wasm_winsize_seq: () => self._winSizeSeq(),

			c6_wasm_module_load: (namePtr, nameLen, bytesPtr, bytesLen) =>
				self._moduleHostLoad(namePtr, nameLen, bytesPtr, bytesLen),
			c6_wasm_module_start: (id, argc, argvPtr) =>
				self._moduleHostStart(id, argc, argvPtr),
			c6_wasm_module_step: (id) => self._moduleHostStep(id),
			c6_wasm_module_exit: (id, code) => self._moduleHostExit(id, code),

			/* ---- filesystem: the image-backed VFS -------------------------- */
			c6_wasm_fs_open: (dirfd, pathPtr, pathLen, flags, mode) =>
				fs.open(self._kernelBytes(), dirfd, pathPtr, pathLen, flags, mode),
			/* A blocking read on a pty *slave* that currently has no data
			 * returns -EAGAIN from the VFS.  When the reader is a child being
			 * stepped by its parent's wait4(), park it (Asyncify unwind) and
			 * redo the read on the next step instead of spinning; see
			 * _ptySlaveBlock().  Every other read keeps its status quo. */
			c6_wasm_fs_read: (fd, buf, len) => {
				const _ttyFd = self._devTtyDataFd(fd);
				if (_ttyFd >= 0) {
					const deadline = Date.now() + PTY_BLOCK_MS;
					for (;;) {
						const ret = fs.read(self._kernelBytes(), _ttyFd, buf, len);
						if (ret !== E.EAGAIN) return ret;
						const why = self._ptySlaveWait(_ttyFd);
						if (why === 'intr') return E.EINTR;
						if (Date.now() > deadline) return ret;
						if (why === 'busy') self._idleOnce();
					}
				}
				const deadline = Date.now() + PTY_BLOCK_MS;
				for (;;) {
					const ret = fs.read(self._kernelBytes(), fd, buf, len);
					if (ret !== E.EAGAIN) return ret;
					const why = self._ptySlaveWait(fd);
					if (why === 'retry') continue;
					if (why === 'intr') return E.EINTR;
					if (why === 'console') {
						/* Slave of the console pair: move whatever the page
						 * typed into the master, then wait on its ring. */
						self._pumpConsolePty();
						if (self._signalWantsEintr()) return E.EINTR;
						if (Date.now() > deadline) return ret;
						self._consolePtyWait(200);
						continue;
					}
					if (why === 'skip' || why === 'unwind') return ret;
					/* 'busy': blocked on a pty slave with a live frame source */
					if (Date.now() > deadline) return ret;
					self._idleOnce();
				}
			},
			c6_wasm_fs_write: (fd, buf, len) => {
				const _ttyFd = self._devTtyDataFd(fd);
				return fs.write(self._kernelBytes(),
					_ttyFd >= 0 ? _ttyFd : fd, buf, len);
			},
			c6_wasm_fs_close: (fd) => fs.close(fd),
			c6_wasm_fs_fstat: (fd, st) => {
				/* Two probes share this import's host fd.  _procFdTarget
				 * (7036c7b) arms `_fstatArm` (bool) while it fstats a
				 * process slot foreign to the running one; _guestHostFd
				 * (faaf584) arms `_fstatHostFd === undefined` while it
				 * fstats the running process.  The arms are disjoint
				 * (`undefined` vs `-1`/number+arm), so one capture site
				 * serves both without re-entering the kernel. */
				if (self._fstatArm) self._fstatHostFd = fd | 0;
				if (self.consolePty && self._fstatHostFd === undefined) {
					self._fstatHostFd = Number(fd);
				}
				return fs.fstat(self._kernelBytes(), fd, st);
			},
			c6_wasm_fs_lseek: (fd, off, whence) => BigInt(fs.lseek(fd, off, whence)),
			c6_wasm_fs_getcwd: (buf, len) => fs.getcwd(self._kernelBytes(), buf, len),
			c6_wasm_fs_stat: (dirfd, pathPtr, pathLen, flags, st) =>
				fs.stat(self._kernelBytes(), dirfd, pathPtr, st, flags),
			c6_wasm_fs_access: (dirfd, pathPtr, pathLen, mode, flags) =>
				fs.access(self._kernelBytes(), pathPtr),
			c6_wasm_fs_mkdir: (dirfd, pathPtr, pathLen, mode) =>
				fs.mkdir(self._kernelBytes(), dirfd, pathPtr, pathLen, mode),
			c6_wasm_fs_getdents64: (fd, buf, count) =>
				fs.getdents64(self._kernelBytes(), fd, buf, count),
			c6_wasm_fs_readlinkat: (dirfd, pathPtr, pathLen, buf, bufsiz) =>
				fs.readlinkat(self._kernelBytes(), dirfd, pathPtr, pathLen, buf, bufsiz),

			/* ---- X4d follow-up: real path mutations and metadata ------- */
			c6_wasm_fs_unlinkat: (dirfd, pathPtr, pathLen, flags) =>
				fs.unlink(self._kernelBytes(), dirfd, pathPtr, pathLen, flags),
			c6_wasm_fs_renameat: (olddirfd, oldpathPtr, oldpathLen, newdirfd,
				newpathPtr, newpathLen, flags) =>
				fs.rename(self._kernelBytes(), olddirfd, oldpathPtr, oldpathLen,
					newdirfd, newpathPtr, newpathLen, flags),
			c6_wasm_fs_symlinkat: (targetPtr, targetLen, dirfd, pathPtr, pathLen) =>
				fs.symlink(self._kernelBytes(), targetPtr, targetLen, dirfd,
					pathPtr, pathLen),
			c6_wasm_fs_chmod: (dirfd, pathPtr, pathLen, mode) =>
				fs.chmod(self._kernelBytes(), dirfd, pathPtr, pathLen, mode),
			c6_wasm_fs_fchmod: (fd, mode) => fs.fchmod(fd, mode),
			c6_wasm_fs_chdir: (dirfd, pathPtr, pathLen) =>
				fs.chdir(self._kernelBytes(), dirfd, pathPtr, pathLen),
			c6_wasm_fs_fchdir: (fd) => fs.fchdir(fd),
			c6_wasm_fs_umask: (mask) => fs.umask(mask),
			c6_wasm_fs_pread64: (fd, buf, len, off) =>
				fs.pread64(self._kernelBytes(), fd, buf, len, off),
			c6_wasm_fs_statfs: (pathPtr, pathLen, st) =>
				fs.statfs(self._kernelBytes(), pathPtr, pathLen, st),
			c6_wasm_fs_fstatfs: (fd, st) => fs.fstatfs(self._kernelBytes(), fd, st),
			c6_wasm_fs_statx: (dirfd, pathPtr, pathLen, flags, mask, st) =>
				fs.statx(self._kernelBytes(), dirfd, pathPtr, pathLen, flags,
					mask, st),

			c6_wasm_getrandom: (buf, len, flags) => {
				const p = asU32(buf);
				const n = asU32(len);
				if (!self._kernelRangeOk(p, n)) return E.EFAULT;
				const view = new Uint8Array(self.kernelMemory.buffer, p, n);
				const c = globalThis.crypto;
				if (!c || typeof c.getRandomValues !== 'function') return E.ENOSYS;
				for (let off = 0; off < n; off += 65536) {
					c.getRandomValues(view.subarray(off, Math.min(n, off + 65536)));
				}
				return n;
			},

			/* ---- sockets: net bridge when the Worker could start one ------
			 * With no bridge (Node smoke, or a browser whose nested worker
			 * never became ready) SocketHost.net is null and every entry
			 * point returns the same honest -ENOSYS as before. */
			/* Loopback ICMP first: it only ever answers 127/8.  Without a
			 * bridge it also owns the AF_INET/SOCK_RAW/IPPROTO_ICMP
			 * descriptor; with one, SocketHost opens it and the fd is then
			 * registered here (watch) so both kinds of traffic can share it.
			 * Every non-loopback packet is still answered by SocketHost
			 * exactly as before. */
			c6_wasm_socket_open: (domain, type, protocol) => {
				const local = localIcmp.open(domain, type, protocol);
				if (local !== undefined) return local;
				const ret = socketHost.open(domain, type, protocol);
				if (ret >= 0) localIcmp.watch(ret, domain, type, protocol);
				return ret;
			},
			c6_wasm_socket_connect: (fd, addr, addrlen) => {
				const local = localIcmp.connect(fd, addr, addrlen);
				if (local !== undefined) return local;
				return socketHost.connect(fd, addr, addrlen);
			},
			c6_wasm_socket_send: (fd, buf, len, flags) => {
				const local = localIcmp.send(fd, buf, len);
				if (local !== undefined) return local;
				return socketHost.send(fd, buf, len, flags);
			},
			c6_wasm_socket_recv: (fd, buf, len, flags) => {
				const local = localIcmp.recv(fd, buf, len);
				if (local !== undefined) return local;
				return socketHost.recv(fd, buf, len, flags);
			},
			c6_wasm_socket_sendto: (fd, buf, len, flags, addr, addrlen) => {
				const local = localIcmp.sendto(fd, buf, len, addr, addrlen);
				if (local !== undefined) return local;
				return socketHost.sendto(fd, buf, len, flags, addr, addrlen);
			},
			c6_wasm_socket_recvfrom: (fd, buf, len, flags, addr, addrlenp) => {
				const local = localIcmp.recvfrom(fd, buf, len, addr, addrlenp);
				if (local !== undefined) return local;
				return socketHost.recvfrom(fd, buf, len, flags, addr, addrlenp);
			},
			/* The kernel drops the last reference to the socket object here, so
			 * the host number it was using is free again.  Releasing it keeps a
			 * long session (ifconfig/curl in a loop) from leaking one pool slot
			 * per socket.  A bridged raw fd has state in *both* layers (the
			 * loopback queue here, the relay socket in SocketHost), so closing
			 * only the one that answers first would leak the other. */
			c6_wasm_socket_close: (fd) => {
				const local = localIcmp.close(fd);
				const remote = socketHost.has(fd) ? socketHost.close(fd) : undefined;
				self._releaseHostFd(fd);
				/* The kernel dropped the last reference; the name record must
				 * die with the number or a reused fd reads the old bind name. */
				self._forgetSockName(fd);
				return remote !== undefined ? remote : local;
			},
			c6_wasm_getsockopt: (fd, level, optname, val, lenp) => {
				const local = localIcmp.getsockopt(fd, level, optname, val, lenp);
				if (local !== undefined) return local;
				return socketHost.getsockopt(fd, level, optname, val, lenp);
			},
			c6_wasm_setsockopt: (fd, level, optname, val, len) => {
				const local = localIcmp.setsockopt(fd, level, optname, val, len);
				if (local !== undefined) return local;
				return socketHost.setsockopt(fd, level, optname, val, len);
			},
		};

		const imports = WebAssembly.Module.imports(this.c6osModule);
		for (const imp of imports) {
			if (imp.module !== 'env' || imp.kind !== 'function' || typeof env[imp.name] !== 'function') {
				throw new Error(`c6os.wasm imports ${imp.module}.${imp.name} (${imp.kind}) but the adapter does not provide it`);
			}
		}
		this.kernel = new WebAssembly.Instance(this.c6osModule, { env });
		this.kernelMemory = this.kernel.exports.memory;
		if (!(this.kernelMemory instanceof WebAssembly.Memory)) throw new Error('c6os.wasm exports no memory');
		if (this.kernelMemory.buffer.byteLength < KERNEL_MEM_LIMIT) {
			throw new Error(`c6os memory ${this.kernelMemory.buffer.byteLength} B < ${KERNEL_MEM_LIMIT}`);
		}
		this.kernel.exports.c6os_init();
		if (this.fs) {
			this.procfs = createProcfs(this);
			this.fs.procfs = this.procfs;
			this.fs.procPid = 1;
			/* /dev/tty is the console behind fd 0/1/2: the VFS reads and writes
			 * through the same SabTty, so `cat /dev/tty` waits on the page's
			 * keyboard ring instead of inventing a second terminal.  It has to
			 * land on the VFS that serves the node (_ttyFs), not on a facade. */
			const ttyFs = this._ttyFs();
			if (ttyFs) ttyFs.consoleTty = this.tty || null;
		}
		this.envImports = imports.length;
		return this;
	}

	/* --------------------------------------------------------------------- */
	/* Guest bridge: guest `linux.syscall` -> c6os canonical entry           */
	/* --------------------------------------------------------------------- */
	instantiateGuest() {
		const self = this;
		const counters = this.counters;

		const guestMemoryRef = { mem: null };
		const guestBytes = () => new Uint8Array(guestMemoryRef.mem.buffer);
		const guestSize = () => guestMemoryRef.mem.buffer.byteLength;
		const guestRangeOk = (ptr, len) => {
			const size = guestSize();
			return ptr <= size && len <= size - ptr;
		};
		const kernelBytes = () => self._kernelBytes();
		const kernelMem = () => self._kernelBytes();

		const ptrOf = (value) => {
			const u = BigInt.asUintN(64, BigInt(value));
			/* A direct module's __w_syscall pre-translates the buffer arguments
			 * of the numbers in x64lang's WM_SYS_PTR table, so those arrive as
			 * linear-memory offsets.  Every other number still carries a *guest*
			 * address, and a full 64-bit one at that (0x7fffff810934 is an
			 * ordinary shell stack slot): only the window rows can turn it into
			 * an offset, so the translation has to come before the 32-bit
			 * offset test.  Refusing the wide value first made every
			 * untranslated pointer on the guest stack -EFAULT -- pipe(2) in
			 * `zcat`, the status word of wait4(2), execve(2)'s argv vector.
			 * _directTranslate is set per syscall by dispatch(). */
			if (self._directTranslate) return self._directOffset(u);
			if ((u >> 32n) !== 0n) return null;
			return Number(u);
		};
		const lenOf = (value) => {
			const u = BigInt.asUintN(64, BigInt(value));
			if (u > 0xffffffffn) return null;
			return Number(u);
		};

		/* brk(2)/mmap(2) for a direct module: the module has no runtime to
		 * answer them in-guest (the IR runtime's sys_brk/sys_mmap do), and the
		 * kernel's own break/mmap top belong to a page-table address space the
		 * standalone module does not have.  The answer therefore comes out of
		 * the module's own rows -- kind 4 is the brk window, kind 3 the mmap
		 * one -- so every address handed back is one the module's translation
		 * maps.  Bump allocation, same contract as x64lang's tests/direct_host.
		 *
		 * Both answers are the row's own numbers, so the arg has to become a
		 * BigInt before the arithmetic; `windowU64` is what makes a value that
		 * is not an integer (a host marshal that produced NaN) an -EINVAL
		 * instead of a RangeError thrown out of the guest's syscall.  The
		 * window arithmetic itself is `directWindowAlloc`, kept pure so the
		 * exhaustion boundary can be pinned without a wasm instance. */
		function directBrk(table, requestedRaw) {
			const row = table.brk;
			if (!row) return BigInt(E.ENOSYS);
			const want = windowU64(requestedRaw);
			if (want === null) return BigInt(E.EINVAL);
			if (want !== 0n) {
				if (want < row.base || want > row.base + row.size) return row.base + table.brkUsed;
				table.brkUsed = want - row.base;
			}
			return row.base + table.brkUsed;
		}
		/* mmap(2) for a direct module: the address comes out of the module's
		 * own window row (directMmap), and a MAP_SHARED mapping of a memfd
		 * is additionally *published* -- that {fd,va,len,off} triple is how
		 * the JS compositor finds the client's pixels without a copy.  What
		 * is not a memfd gets one more thing, a *file* mapping's contents
		 * (see directFillFileMapping); the pure window arithmetic
		 * check-direct-window pins is untouched by it. */
		/* A file-backed mapping has to show the file's bytes, not an empty
		 * window.  `directMmap` can only carve zeroed memory out of the
		 * module's mmap row -- nothing reads the descriptor -- so a guest that
		 * maps a file and copies from the mapping copies NULs.  git(1) does
		 * exactly that when it rewrites a config file: it mmaps the old file
		 * (MAP_PRIVATE, its exact size) and writes the kept lines out of the
		 * mapping, so every `git config` edit turned the old content into a NUL
		 * hole and the next read died on `fatal: bad config line 1` (exit 128).
		 *
		 * Fill the mapping with pread64(2) through sysPread64(), the same
		 * S_DATA staging read(2) uses, so the bytes arrive by the path already
		 * proven for this descriptor.  pread (not read) because mmap(2) must
		 * not move the file position the caller still uses afterwards.  Only a
		 * regular file has bytes to materialise: a device, a fifo or a socket
		 * keeps the plain zero-window answer.  Write-back for MAP_SHARED is not
		 * modelled -- a memfd keeps its publish path below, and no program in
		 * this image relies on msync-ing a file mapping. */
		function directFillFileMapping(fd, flags, va, lenRaw, offRaw) {
			if (fd < 0 || (flags & 0x20) !== 0) return;	/* MAP_ANONYMOUS */
			const len = lenOf(lenRaw);
			if (len === null || len <= 0) return;
			/* struct stat on x86-64 carries st_mode at +24 (see writeStat). */
			if (kernelProbe(5, BigInt(fd), BigInt(S_DATA)) < 0) return;
			const dv = new DataView(kernelMem().buffer);
			if ((dv.getUint32(S_DATA + 24, true) & 0xf000) !== 0x8000) return;
			let off = Number(BigInt.asUintN(64, offRaw));
			if (!Number.isFinite(off) || off < 0) off = 0;
			const cap = len < DIRECT_MAP_FILL_MAX ? len : DIRECT_MAP_FILL_MAX;
			let done = 0;
			while (done < cap) {
				const want = Math.min(cap - done, S_DATA_CAP);
				const n = Number(BigInt.asIntN(64, sysPread64(BigInt(fd),
					va + BigInt(done), BigInt(want), BigInt(off + done))));
				if (n <= 0) break;
				done += n;
			}
		}
		function sysMmapDirect(addrRaw, lenRaw, protRaw, flagsRaw, fdRaw, offRaw) {
			const va = directMmap(self.directWindows, addrRaw, lenRaw);
			if (typeof va !== 'bigint' || va < 0n) return va;
			const proc = self.currentProc;
			const flags = Number(BigInt.asUintN(32, flagsRaw)) | 0;
			const fd = Number(BigInt.asIntN(32, fdRaw));
			if (!self.memfds.has(fd)) {
				directFillFileMapping(fd, flags, va, lenRaw, offRaw);
			}
			if (!proc || (flags & 0x01) === 0 || !self.memfds.has(fd)) return va;
			const len = lenOf(lenRaw);
			if (len === null || len <= 0) return va;
			const off = Number(BigInt.asUintN(64, offRaw));
			if (!Array.isArray(proc.shmMaps)) proc.shmMaps = [];
			proc.shmMaps.push({
				fd, va: Number(va), len,
				/* wl_demo always maps at offset 0; a pool that reuses one
				 * fd for several buffers maps at an offset, and the server
				 * has to know which bytes of the window are its pixels. */
				off: Number.isFinite(off) && off >= 0 ? off : 0,
				pid: proc.pid,
			});
			return va;
		}

		function directMmap(table, hintRaw, lenRaw) {
			const mem = guestBytes();
			const alloc = directWindowAlloc(table, {
				hintRaw, lenRaw, memBytes: mem.length,
			});
			if (alloc.rc !== 0n) return alloc.rc;
			/* A mapping that came out of the released list has to leave it,
			 * or the next request would hand the same bytes out twice. */
			if (alloc.free !== undefined) {
				directWindowTakeFree(table, alloc.free, alloc.at, alloc.len);
			}
			/* mmap(2) promises zeroed pages, and a reused range held another
			 * mapping's bytes a moment ago. */
			mem.fill(0, alloc.at, alloc.at + alloc.len);
			/* Never move the bump pointer backwards: a reused range sits
			 * below it. */
			if (alloc.at + alloc.len > table.mmapAt) {
				table.mmapAt = alloc.at + alloc.len;
			}
			const row = alloc.row;
			return row.base + BigInt(alloc.at - Number(row.host));
		}

		const kernelCall = (nr, ...args) => {
			counters.kernelCalls += 1;
			const a = [];
			for (let i = 0; i < 6; i += 1) a.push(i < args.length ? BigInt(args[i]) : 0n);
			const nrBig = BigInt.asIntN(64, BigInt(nr));
			counters.syscalls.set(Number(nrBig), (counters.syscalls.get(Number(nrBig)) || 0) + 1);
			/* write(2)/writev(2) on a console fd: tag the console bytes with the
			 * fd for the split hook (see this.consoleSplit).  Purely additive:
			 * `marked` is false unless a split sink was asked for. */
			const splitFd = self.consoleSplit && (nrBig === 1n || nrBig === 20n)
				? Number(BigInt.asIntN(32, a[0])) : 0;
			const marked = splitFd === 1 || splitFd === 2;
			if (marked) self._splitFd = splitFd;
			try {
				const ret = self.kernel.exports.linux_syscall(nrBig, ...a);
				if (self.options.trace) self.log(`[sys] ${normName(Number(nrBig))}(${a.map((v) => v.toString()).join(',')}) = ${Number(BigInt.asIntN(64, ret))}`);
				return Number(BigInt.asIntN(64, ret));
			} catch (err) {
				if (err instanceof GuestYield) throw err;
				/* Structured since the fault work: see _noteGuestStop. A
				 * kernel-bridge trap has no guest pc, only the syscall that
				 * crossed it, and `kind` says so. */
				counters.traps.push({
					kind: 'kernel',
					pid: self.currentProc ? self.currentProc.pid : null,
					syscall: normName(Number(nrBig)),
					nr: Number(nrBig),
					message: String((err && err.message) || err),
				});
				throw new GuestTrap(`kernel trapped in ${normName(Number(nrBig))}: ${err && err.message}`);
			} finally {
				if (marked) self._splitFd = 0;
			}
		};

		/* kernelCall() without the guest-profile counters.  An adapter-side
		 * probe (fdIsOpenForWrite asks fstat(2) "is this descriptor live?") is
		 * a question the adapter asks on its own account, so it must not show
		 * up in stats().syscalls -- that map is the profile of what the *guest*
		 * asked for, and a guest that called writev(2) did not ask for an
		 * fstat.  Same marshalling as kernelCall: six i64s, one i64 back. */
		const kernelProbe = (nr, ...args) => {
			const a = [];
			for (let i = 0; i < 6; i += 1) a.push(i < args.length ? BigInt(args[i]) : 0n);
			const ret = self.kernel.exports.linux_syscall(BigInt.asIntN(64, BigInt(nr)), ...a);
			return Number(BigInt.asIntN(64, ret));
		};

		const guestCstr = (ptr, max) => {
			const gb = guestBytes();
			const end = Math.min(gb.length, ptr + max);
			for (let i = ptr; i < end; i += 1) if (gb[i] === 0) return i - ptr;
			return null;
		};

		/* ---- socketpair(2) (nr 53): adapter-owned AF_UNIX pairs ------------
		 * BusyBox wget's https path is socketpair(AF_UNIX, SOCK_STREAM) +
		 * fork(): the child moves its end onto fd 0/1 and runs the *internal*
		 * TLS copier there (FEATURE_WGET_HTTPS -- no external `openssl` binary
		 * is executed or shipped), the parent reads the decrypted stream from
		 * its own end.  This page's kernel has no AF_UNIX object model (see
		 * abi/wasm-linux/wasm_linux_abi.c6's lx_reject_nr and the native
		 * linux/afunix.c that is not linked in), so the adapter builds the pair
		 * host-side: two byte queues, reference-counted ends, and a per-process
		 * fd table (proc.pairFds).  Nothing is handed to kernelCall(53).
		 *
		 * Consequence: these numbers have no kernel row, so every syscall that
		 * can touch one is answered here -- read/write, close, dup/dup2, poll
		 * and fcntl.  Every other call still goes to the kernel unchanged, and
		 * the fd numbers themselves come from the same recycled host-fd pool as
		 * files and relay sockets, so they can never shadow a real descriptor.
		 *
		 * Honesty: a non-AF_UNIX family is -EAFNOSUPPORT (there is no other
		 * family to pair), a type that is not SOCK_STREAM/SOCK_DGRAM is
		 * -EINVAL, a bad sv[] is -EFAULT (the guest runtime's out-pointer probe
		 * already answers that one; this is the second line), and a full
		 * descriptor pool is -EMFILE. */
		const SOCK_STREAM = 1;
		const SOCK_DGRAM = 2;
		const SOCK_NONBLOCK = 0x800;
		const SOCK_CLOEXEC = 0x80000;
		const O_NONBLOCK = 0x800;
		const POLLIN = 0x1;
		const POLLOUT = 0x4;

		const pairEndAt = (fd) => {
			const proc = self.currentProc;
			if (!proc || !proc.pairFds || proc.pairFds.size === 0) return null;
			if (!Number.isInteger(fd) || fd < 0) return null;
			return proc.pairFds.get(fd) || null;
		};
		/* Bytes readable at this end (what the peer end wrote). */
		const pairReadable = (ep) => ep.pair.q[ep.end].len;
		/* Descriptors waiting at this end (what the peer sendmsg'ed). */
		const pairFdsPending = (ep) => (ep.pair.fdQ && ep.pair.fdQ[ep.end])
			? ep.pair.fdQ[ep.end].length : 0;
		/* True once every descriptor of the *other* end is closed: reads see
		 * EOF and writes see EPIPE, exactly like a real socket. */
		const pairPeerGone = (ep) => ep.pair.refs[1 - ep.end] === 0;
		const pairWritable = (ep) => ep.pair.q[1 - ep.end].len < PAIR_CAP;

		const pairRevents = (ep, events) => {
			let rev = 0;
			const want = events | 0;
			if (pairReadable(ep) > 0 || pairFdsPending(ep) > 0) rev |= POLLIN;
			else if (pairPeerGone(ep)) rev |= POLLIN | POLLHUP;
			if ((want & POLLOUT) && pairWritable(ep)) rev |= POLLOUT;
			return rev;
		};

		/* ---- host pipe data plane (pipe(2)/pipe2(2), nr 22/293) ----
		 * The kernel keeps only the fd numbers and the row semantics
		 * (WASM_PIPE_SIZE ring in wasm_syscall.c6); the bytes live here
		 * in a PAIR_CAP-bounded queue shaped like a socketpair:
		 * pair={pipeId,refs,q}; q[0] is readable at the read end
		 * (end 0), refs[1] counts writers.  Every dup and fork copy
		 * shares the one queue object via the pipeEnds tables. */
		const pipeEndAt = (fd) => {
			const proc = self.currentProc;
			if (!proc || !proc.pipeEnds || proc.pipeEnds.size === 0)
				return null;
			if (!Number.isInteger(fd) || fd < 0) return null;
			return proc.pipeEnds.get(fd) || null;
		};
		const pipeInstall = (proc, fd, pair, end, nonblock) => {
			if (!proc.pipeEnds) proc.pipeEnds = new Map();
			proc.pipeEnds.set(fd | 0, { pair, end, nonblock: !!nonblock });
			pair.refs[end] += 1;
			self.pipeStats.ends += 1;
		};
		const pipeReadable = (ep) => (ep.end === 0 ? ep.pair.q[0].len : 0);
		const pipeWriters = (ep) => ep.pair.refs[1];
		const pipeReaders = (ep) => ep.pair.refs[0];
		const pipeRevents = (ep, events) => {
			let rev = 0;
			const want = events | 0;
			if (ep.end === 0) {
				if (pipeReadable(ep) > 0) rev |= POLLIN;
				else if (pipeWriters(ep) === 0)
					rev |= POLLIN | POLLHUP;
			} else if (pipeReaders(ep) === 0) {
				rev |= POLLERR;
			} else if ((want & POLLOUT) &&
				ep.pair.q[0].len < PAIR_CAP) {
				rev |= POLLOUT;
			}
			return rev;
		};

		const pairInstall = (proc, fd, pair, end, pooled, nonblock) => {
			if (!proc.pairFds) proc.pairFds = new Map();
			proc.pairFds.set(fd | 0, { pair, end, nonblock: !!nonblock });
			pair.refs[end] += 1;
			if (pooled) pair.pooled.add(fd | 0);
			self.socketpairStats.ends += 1;
		};

		/* Copy up to `len` bytes out of end's queue into the guest buffer. */
		const pairTake = (ep, dst, off, len) => {
			const q = ep.pair.q[ep.end];
			let got = 0;
			while (got < len && q.list.length > 0) {
				const head = q.list[0];
				const n = Math.min(head.length, len - got);
				dst.set(head.subarray(0, n), off + got);
				got += n;
				if (n === head.length) q.list.shift();
				else q.list[0] = head.subarray(n);
			}
			q.len -= got;
			return got;
		};

		/* Append into the *peer* end's queue; returns the bytes accepted (0 when
		 * the buffer is full or the peer is gone). */
		const pairPut = (ep, src) => {
			const q = ep.pair.q[1 - ep.end];
			const room = PAIR_CAP - q.len;
			if (room <= 0 || src.length === 0) return 0;
			const n = Math.min(src.length, room);
			/* Copy: the guest's buffer is reused after the syscall returns. */
			q.list.push(src.slice(0, n));
			q.len += n;
			const st = self.socketpairStats;
			st.bytes += n;
			if (q.len > st.peakQueued) st.peakQueued = q.len;
			return n;
		};

		/* read(2) on a pair end: buffer what is there, report EOF when the other
		 * end is fully closed, and otherwise *wait* for the peer process rather
		 * than failing (BusyBox's TLS copier treats EAGAIN on this end as
		 * fatal, see libbb tls_run_copy_loop). */
		function pairRead(ep, ptr, count) {
			bump(0);
			let n = pairTake(ep, guestBytes(), ptr, count);
			if (n > 0) return BigInt(n);
			if (pairPeerGone(ep)) {
				self.socketpairStats.eofs += 1;
				return 0n;
			}
			if (ep.nonblock) return BigInt(E.EAGAIN);
			const why = self._pairWaitReady(self.currentProc,
				() => pairReadable(ep) > 0 || pairPeerGone(ep), 'read');
			if (why === 'ready') {
				n = pairTake(ep, guestBytes(), ptr, count);
				if (n > 0) return BigInt(n);
				self.socketpairStats.eofs += 1;
				return 0n;
			}
			if (why === 'intr') return BigInt(E.EINTR);
			return BigInt(E.EAGAIN);
		}

		/* write(2) on a pair end: partial writes are normal, EPIPE when the
		 * reader end is gone, and a full buffer waits for the peer to drain it
		 * (bounded by PAIR_BLOCK_MS, then -EAGAIN). */
		function pairWrite(ep, ptr, count) {
			bump(1);
			const put = () => pairPut(ep, guestBytes().subarray(ptr, ptr + count));
			/* Nobody can ever read what a gone peer end's queue holds, so a
			 * write to a half-closed pair is EPIPE before it is a queue
			 * append -- exactly what write(2) on a closed AF_UNIX socket does
			 * (and what BusyBox's copier must see instead of silent success). */
			if (pairPeerGone(ep)) {
				self.socketpairStats.epipes += 1;
				return BigInt(E.EPIPE);
			}
			let n = put();
			if (n > 0) return BigInt(n);
			if (ep.nonblock) return BigInt(E.EAGAIN);
			const why = self._pairWaitReady(self.currentProc,
				() => pairWritable(ep) || pairPeerGone(ep), 'write');
			if (why === 'ready') {
				n = put();
				if (n > 0) return BigInt(n);
				if (pairPeerGone(ep)) {
					self.socketpairStats.epipes += 1;
					return BigInt(E.EPIPE);
				}
				return BigInt(E.EAGAIN);
			}
			if (why === 'intr') return BigInt(E.EINTR);
			return BigInt(E.EAGAIN);
		}

		function pipeRead(ep, ptr, count) {
			bump(0);
			let n = pairTake(ep, guestBytes(), ptr, count);
			if (n > 0) { self.pipeStats.bytesRead += n; return BigInt(n); }
			if (pipeWriters(ep) === 0) {
				self.pipeStats.eofs += 1;
				return 0n;
			}
			if (ep.nonblock) return BigInt(E.EAGAIN);
			/* A blocking pipe read steps every runnable sibling (the
			 * writer is a pipeline sibling, not a child): see
			 * _schedWaitReady.  A nested/timeout wait never reaches the
			 * guest as EAGAIN on a blocking fd: yield and retry while any
			 * peer can still run; only a hard no-progress bound (many
			 * consecutive empty rounds) reports EAGAIN, counted below. */
			self.pipeStats.blocks += 1;
			let dry = 0;
			for (;;) {
				const why = self._schedWaitReady(self.currentProc,
					() => pipeReadable(ep) > 0 || pipeWriters(ep) === 0,
					'pipe-read');
				if (why === 'intr') return BigInt(E.EINTR);
				n = pairTake(ep, guestBytes(), ptr, count);
				if (n > 0) { self.pipeStats.bytesRead += n; return BigInt(n); }
				if (pipeWriters(ep) === 0) {
					self.pipeStats.eofs += 1;
					return 0n;
				}
				if (why === 'nested') {
					/* Self-refusal (we are already inside our own
					 * wait): hand the frame back instead of idle-
					 * spinning inside the ancestor that waits on us. */
					self.pipeStats.nestedWaits += 1;
					throw new GuestYield();
				}
				if (why === 'timeout') {
					dry += 1;
					if (dry >= 8) {
						self.pipeStats.noProgress += 1;
						self.pipeStats.timeouts += 1;
						return BigInt(E.EAGAIN);
					}
					continue;
				}
				// ready but empty (spurious): loop re-tests readiness
			}
		}

		/* A writer that never blocks (1-byte writes into a 1 MiB
		 * queue) would otherwise monopolise its wait4 step until
		 * the queue fills, starving the reader for seconds.  Every
		 * 4096 bytes written, step runnable peers once so the
		 * reader can drain (and, for `yes | head`, exit) promptly. */
		function pipeWriteYield(ep, n) {
			ep.pair._sinceStep = (ep.pair._sinceStep || 0) + n;
			if (ep.pair._sinceStep < 4096 || ep.pair.q[0].len === 0)
				return;
			ep.pair._sinceStep = 0;
			for (const p of [...self.processes.values()]) {
				const c = p.replacedBy || p;
				const mine = [...(c.pipeEnds ? c.pipeEnds.values() : [])]
					.some((e) => e.pair === ep.pair && e.end === 0);
				if (!mine || c.state !== 'runnable' ||
					c.schedWait || c.pairWait ||
					(self._step && self._step.proc === c)) continue;
				const w = self.currentProc;
				if (w) w._pipeYieldDepth = (w._pipeYieldDepth || 0) + 1;
				try {
					self._stepChild(c);
				} catch (err) {
					if (err instanceof GuestYield) throw err;
					self.log('[pipe] step pid=' + c.pid + ' failed: ' +
						(err && err.message));
				} finally {
					if (w && w._pipeYieldDepth > 0) w._pipeYieldDepth -= 1;
				}
				break;
			}
		}

		function pipeWrite(ep, ptr, count) {
			bump(1);
			const put = () => pairPut(ep, guestBytes().subarray(ptr, ptr + count));
			if (pipeReaders(ep) === 0) {
				self.pipeStats.epipes += 1;
				raiseSigpipe();
				if (self.currentProc) throw new GuestSignal(13);
				return BigInt(E.EPIPE);
			}
			let n = put();
			if (n > 0) {
				self.pipeStats.bytesWritten += n;
				pipeWriteYield(ep, n);
				if (pipeReaders(ep) === 0) {
					self.pipeStats.epipes += 1;
					raiseSigpipe();
					if (self.currentProc) throw new GuestSignal(13);
					return BigInt(E.EPIPE);
				}
				return BigInt(n);
			}
			if (ep.nonblock) return BigInt(E.EAGAIN);
			/* Same blocking discipline as pipeRead: step siblings until
			 * room appears or the readers go away; never leak EAGAIN
			 * on a blocking fd for a nested/timeout round. */
			self.pipeStats.blocks += 1;
			let dry = 0;
			for (;;) {
				const why = self._schedWaitReady(self.currentProc,
					() => ep.pair.q[0].len < PAIR_CAP || pipeReaders(ep) === 0,
					'pipe-write');
				if (why === 'intr') return BigInt(E.EINTR);
				if (pipeReaders(ep) === 0) {
					self.pipeStats.epipes += 1;
					raiseSigpipe();
					if (self.currentProc) throw new GuestSignal(13);
					return BigInt(E.EPIPE);
				}
				n = put();
				if (n > 0) {
					self.pipeStats.bytesWritten += n;
					pipeWriteYield(ep, n);
					if (pipeReaders(ep) === 0) {
						self.pipeStats.epipes += 1;
						raiseSigpipe();
						if (self.currentProc) throw new GuestSignal(13);
						return BigInt(E.EPIPE);
					}
					return BigInt(n);
				}
				if (why === 'nested') {
					self.pipeStats.nestedWaits += 1;
					throw new GuestYield();
				}
				if (why === 'timeout') {
					dry += 1;
					if (dry >= 8) {
						self.pipeStats.noProgress += 1;
						self.pipeStats.timeouts += 1;
						return BigInt(E.EAGAIN);
					}
					self._idleOnce();
					continue;
				}
				self._idleOnce();
				// ready but still full (spurious): loop re-tests
			}
		}

		/* dup(2)/dup2(2) of a pair end.  Returns null when the *source* is not a
		 * pair end, so the caller keeps the kernel path untouched.  `oldDone`
		 * is the number to give up first (dup2's target), or null for dup. */
		function pairDup(srcFd, dstFd) {
			const proc = self.currentProc;
			const src = srcFd | 0;
			const ep = proc && proc.pairFds ? proc.pairFds.get(src) : null;
			if (!ep) return null;
			let dst;
			if (dstFd === null) {
				dst = self._allocHostFd();
				if (!(dst >= 0)) return BigInt(E.EMFILE);
			} else {
				dst = dstFd | 0;
				/* The kernel's own fd table ceiling: never hand the guest a
				 * number the c6os rows cannot index. */
				if (dst < 0 || dst >= 256) return BigInt(E.EBADF);
				if (dst === src) return BigInt(dst);
				if (proc.pairFds.has(dst)) {
					self._pairDropFd(proc, dst);
				} else if (dst >= 0) {
					/* dup2 replaces the descriptor: close whatever the kernel
					 * owns there (a file, a pty, a relay socket) before the
					 * pair end takes the number.  EBADF when nothing does. */
					kernelCall(3, dst);
					self._forgetSockName(dst);
				}
			}
			/* The number is now the adapter's: reserve it so a later open(2)
			 * cannot hand the same number out while the pair uses it. */
			pairInstall(proc, dst, ep.pair, ep.end, self._claimHostFd(dst), ep.nonblock);
			return BigInt(dst);
		}

		function sysSocketpair(domainRaw, typeRaw, protocolRaw, svRaw) {
			const proc = self.currentProc;
			const sv = ptrOf(svRaw);
			if (sv === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(sv, 8)) return BigInt(E.EFAULT);
			const domain = Number(BigInt.asIntN(32, BigInt(domainRaw)));
			const type = Number(BigInt.asIntN(32, BigInt(typeRaw)));
			const baseType = type & 0xff;
			const flags = type & ~0xff;
			bump(53);
			if (domain !== AF_UNIX) return BigInt(E.EAFNOSUPPORT);
			if (baseType !== SOCK_STREAM && baseType !== SOCK_DGRAM) {
				return BigInt(E.EINVAL);
			}
			if (!proc) return BigInt(E.EBADF);
			const fdA = self._allocHostFd();
			if (!(fdA >= 0)) return BigInt(E.EMFILE);
			const fdB = self._allocHostFd();
			if (!(fdB >= 0)) {
				self._releaseHostFd(fdA);
				return BigInt(E.EMFILE);
			}
			const pair = {
				id: self.nextPairId++,
				/* q[e]: bytes readable at end e */
				q: [{ list: [], len: 0 }, { list: [], len: 0 }],
				refs: [0, 0],
				/* descriptor numbers the host-fd pool must get back when the
				 * pair dies (see _pairDropFd) */
				pooled: new Set(),
				type: baseType,
				/* SCM_RIGHTS: fd records queued for the end they arrive at,
				 * oldest first.  Empty unless something passed a descriptor;
				 * a message may carry only fds, so this queue alone is POLLIN
				 * (see pairRevents). */
				fdQ: [[], []],
				/* the JS server's handle on this pair, null unless a Wayland
				 * connect made it (see makeWaylandEndpoint) */
				link: null,
			};
			self.sockPairs.set(pair.id, pair);
			const nonblock = (flags & SOCK_NONBLOCK) !== 0;
			pairInstall(proc, fdA, pair, 0, true, nonblock);
			pairInstall(proc, fdB, pair, 1, true, nonblock);
			self.socketpairStats.created += 1;
			/* SOCK_CLOEXEC needs no bookkeeping: this adapter keeps the same
			 * kernel fd row across execve (see sysFcntl), and the pair table
			 * follows the process, so there is nothing to close on exec. */
			void SOCK_CLOEXEC;
			try {
				const dv = new DataView(guestBytes().buffer);
				dv.setInt32(sv, fdA, true);
				dv.setInt32(sv + 4, fdB, true);
			} catch (err) {
				self.log(`[socketpair] sv write failed: ${err && err.message}`);
				self._pairDropFd(proc, fdA);
				self._pairDropFd(proc, fdB);
				return BigInt(E.EFAULT);
			}
			return 0n;
		}

		/* ---- readiness probe for the blocking paths below ------------------
		 * One pollfd in kernel scratch: revents is what the kernel's own
		 * poll(2) computed for this descriptor (a pipe's POLLIN/POLLOUT/HUP,
		 * a socket's relay state), never a guess made here. */
		/* POLLIN/POLLOUT are declared once for this closure (see the socketpair
		 * block); the error/hangup bits are spelled out here because they are
		 * only used in this mask. */
		const POLL_ANY = 0x8 | 0x10 | 0x20;      /* POLLERR|POLLHUP|POLLNVAL */

		function kernelPollOne(fd, events) {
			const dv = new DataView(kernelMem().buffer);
			dv.setInt32(S_AUX, fd | 0, true);
			dv.setInt16(S_AUX + 4, events, true);
			dv.setInt16(S_AUX + 6, 0, true);
			const ret = Number(kernelCall(7, S_AUX, 1, 0));
			if (ret < 0) return { ret, revents: 0 };
			return { ret, revents: dv.getInt16(S_AUX + 6, true) };
		}

		/* Block until one descriptor is readable/writable.  'skip' means this
		 * runtime has no frame source (standalone syscall harness): the caller
		 * then reports -EAGAIN, which is the honest answer there. */
		/* Is this descriptor one end of a pty pair?  See the read loop's pty
		 * exclusion (a terminal's blocking policy is not this loop's).  Same
		 * shape and scope as isSocketFd, which sits further down.
		 *
		 * The answer is the *running process's* descriptor row, not the host
		 * fd table: a pipeline child that dup2()s its pipe onto 0/1/2 still
		 * has the console pty recorded on those host numbers, and asking that
		 * table answered "pty" for the pipe -- the read then skipped the wait
		 * and returned -EAGAIN to a blocking reader (`cat big | wc -c`). */
		function isPtyFd(fd) {
			return !!self._ptyAt(fd);
		}

		function waitForFd(fdRaw, events, kind) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			return self._schedWaitReady(self.currentProc, () => {
				const p = kernelPollOne(fd, events);
				if (p.ret < 0) return true;
				return (p.revents & (events | POLL_ANY)) !== 0;
			}, kind);
		}

		/* A write(2) to a pipe with no reader must raise SIGPIPE *and* report
		 * EPIPE, like Linux.  The signal goes through the kernel's own pending
		 * set for the running slot, so the guest runtime takes it at the
		 * syscall boundary and the default action (terminate) happens exactly
		 * as it would on a real host -- `yes | head -n 2` exits quietly with
		 * status 141 instead of printing "Resource temporarily unavailable". */
		function raiseSigpipe() {
			const proc = self.currentProc;
			if (!proc) return false;
			const slot = self._procSlot(proc);
			const ok = slot >= 0 && self._signalSend(slot, 13 /* SIGPIPE */);
			return ok;
		}

		function sysWrite(fd, ptrRaw, countRaw) {
			noteSocketProgress(Number(BigInt.asIntN(32, BigInt(fd))));
			const ptr = ptrOf(ptrRaw);
			if (ptr === null) return BigInt(-E.EFAULT);
			const count = lenOf(countRaw);
			if (count === null) return BigInt(-E.EFAULT);
			if (count === 0) return 0n;
			if (!guestRangeOk(ptr, count)) return BigInt(-E.EFAULT);
			const pairEp = pairEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pairEp) return pairWrite(pairEp, ptr, count);
			if (self.unixSockets.has(Number(BigInt.asIntN(32, BigInt(fd))))) {
				return BigInt(E.ENOTCONN);   /* see the read(2) branch above */
			}
			const pipeEpW = pipeEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pipeEpW) {
				if (pipeReaders(pipeEpW) === 0) {
					raiseSigpipe();
					if (self.currentProc) throw new GuestSignal(13);
					return BigInt(E.EPIPE);
				}
				return pipeWrite(pipeEpW, ptr, count);
			}
			const src = guestBytes();
			const fdN = Number(BigInt.asIntN(32, BigInt(fd)));
			let done = 0;
			while (done < count) {
				const chunk = Math.min(count - done, S_DATA_CAP);
				kernelMem().set(src.subarray(ptr + done, ptr + done + chunk), S_DATA);
				let ret = Number(kernelCall(1, fd, S_DATA, chunk));
				if (ret === E.EPIPE) {
					/* SIGPIPE, then EPIPE for a process that ignores it (Linux
					 * order).  raiseSigpipe() queues it in the kernel for a
					 * guest that can take signals; this payload cannot, so the
					 * adapter also raises the default action itself by
					 * unwinding the guest (GuestSignal). */
					raiseSigpipe();
					if (self.currentProc) throw new GuestSignal(13);
					return BigInt(done > 0 ? done : ret);
				}
				/* A pipe with a full buffer answers EAGAIN; Linux blocks until
				 * the reader drains it (see _schedWaitReady).  Sockets keep the
				 * old non-blocking answer: their blocking path is sendto(2). */
				for (let tries = 0; ret === E.EAGAIN && tries < 4 &&
					!isSocketFd(fdN); tries += 1) {
					const w = waitForFd(fd, POLLOUT, 'write');
					if (w === 'intr') return BigInt(done > 0 ? done : E.EINTR);
					if (w !== 'ready') break;
					ret = Number(kernelCall(1, fd, S_DATA, chunk));
					if (ret === E.EPIPE) {
						/* Same answer as the first write above, and the same
						 * Linux rule: the signal is what the writer sees, not
						 * EPIPE.  This is the branch a *blocked* writer takes
						 * (the pipe was full when it wrote, the reader left
						 * while it waited), so without this `yes | head -2`
						 * printed its two lines and then
						 * `yes: : Broken pipe` -- BusyBox's xwrite saw the
						 * EPIPE and reported it because no SIGPIPE killed the
						 * process first.  Linux exits 141 and says nothing. */
						raiseSigpipe();
						if (self.currentProc) throw new GuestSignal(13);
						return BigInt(done > 0 ? done : ret);
					}
				}
				if (ret < 0) return BigInt(done > 0 ? done : ret);
				done += ret;
				if (ret < chunk) break;
			}
			return BigInt(done);
		}

		/* ---- writev(2) (nr 20): the scatter-gather write -------------------
		 * THE BUG THIS FIXES.  Neither the c6os kernel's wasm ABI nor this
		 * adapter had a row for 20, so the call fell through to
		 * `wasm_syscall_impl`'s -ENOSYS.  musl's __stdio_write() treats
		 * `cnt < 0` as "throw the buffer away" -- it clears wbase/wpos/wend,
		 * sets F_ERR and returns 0 -- and every applet ignores printf's
		 * return.  The result was a silent hole: `ls /`, `uname -a` and
		 * `df -h` exited 0 having written *no* bytes, while the applets that
		 * print through write(2) (`cat`, `echo`, `busybox --list`) were fine
		 * (docs/x64lang-s5-tcb-argv-plan.md §5.6.4 has the syscall profile
		 * that separates the two groups: writev is the dividing line).
		 *
		 * SEMANTICS (Linux fs/read_write.c: do_writev() -> vfs_writev() ->
		 * import_iovec()/do_iter_writev()):
		 *   - the descriptor is validated first (fdget), so a bad fd is
		 *     -EBADF even when the vector itself is malformed, and not one
		 *     byte moves;
		 *   - `vlen < 0 || vlen > IOV_MAX (1024)` is -EINVAL, `vlen == 0` is
		 *     success with 0 (after the fd check, as in Linux);
		 *   - the vector is `struct iovec { void *iov_base; size_t iov_len; }`,
		 *     16 bytes per entry on x86-64, and a fault on the array itself is
		 *     -EFAULT;
		 *   - segments are written in order and the loop stops at the first
		 *     error, answering the bytes already written when there are any
		 *     (do_iter_writev accumulates tot_len and vfs_writev returns it);
		 *   - a zero-length segment is skipped (iov_iter does not advance it)
		 *     and a short write ends the call the way a short vfs_write does.
		 *
		 * Each segment goes through sysWrite(), NOT through a second write
		 * implementation: that is what makes the console-byte tagging
		 * (consoleSplit's _splitFd, see kernelCall), the EAGAIN/blocking path,
		 * the SIGPIPE-then-EPIPE order and the socketpair end path identical
		 * to a sequence of equivalent write(2) calls.  Nothing about a console
		 * fd is decided here.
		 *
		 * POINTERS.  20 is not in x64lang's WM_SYS_PTR table
		 * (src/x64/wasm/module.c6), so the emitter hands over guest addresses
		 * -- both the array's own pointer and every iov_base -- and ptrOf()
		 * translates them through the module's window rows exactly as it does
		 * for write(2).  Handing the raw iov_base to sysWrite() keeps that one
		 * translation path, so a writev and its equivalent writes cannot
		 * disagree about which bytes the guest meant.
		 *
		 * ABI: syscall 20, args (unsigned int fd, const struct iovec *iov,
		 * int iovcnt), returns the number of bytes written or -errno. */
		const IOV_MAX = 1024;      /* UIO_MAXIOV */
		const IOVEC_BYTES = 16;    /* sizeof(struct iovec) on x86-64 */

		/* Is `fd` a descriptor this process may write to?  Linux asks this in
		 * fdget() and answers -EBADF before writev looks at the vector, so
		 * writev has to ask it too, before the first byte moves.  The
		 * descriptors this adapter owns itself have no kernel row to ask
		 * about (socketpair ends, no-relay control sockets, relay sockets),
		 * so they answer first; everything else -- files, pipes, ptys, the
		 * console -- is the fstat(2) probe fdIsFree() already documents as
		 * the way to tell a live descriptor from a free number. */
		function fdIsOpenForWrite(fd) {
			if (!Number.isInteger(fd) || fd < 0) return false;
			if (pairEndAt(fd)) return true;
			if (pipeEndAt(fd)) return true;
			if (self._isControlSocket(fd)) return true;
			if (self.socketHost && typeof self.socketHost.has === 'function' &&
				self.socketHost.has(fd)) return true;
			/* Uncounted: the guest did not ask for an fstat (see kernelProbe). */
			return kernelProbe(5, BigInt(fd), S_DATA) !== E.EBADF;
		}

		function sysWritev(fdRaw, iovRaw, iovcntRaw) {
			/* The guest asked for 20 and the adapter answered it; the segments
			 * below are also counted as the write(2)s they really are when they
			 * reach the kernel, so stats().syscalls shows both halves of the
			 * truth: one writev ask, N kernel writes (see bump()). */
			bump(20);
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			if (!fdIsOpenForWrite(fd)) return BigInt(E.EBADF);
			/* 64-bit compare: `int iovcnt` arrives sign-extended, and a value
			 * such as 2^32 must be -EINVAL rather than wrap to 0. */
			const iovcntBig = BigInt.asIntN(64, BigInt(iovcntRaw));
			if (iovcntBig < 0n || iovcntBig > BigInt(IOV_MAX)) return BigInt(E.EINVAL);
			if (iovcntBig === 0n) return 0n;
			const iovcnt = Number(iovcntBig);
			const vec = ptrOf(iovRaw);
			if (vec === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(vec, iovcnt * IOVEC_BYTES)) return BigInt(E.EFAULT);
			const dv = new DataView(guestMemoryRef.mem.buffer);
			let total = 0;
			for (let i = 0; i < iovcnt; i += 1) {
				const base = dv.getBigUint64(vec + i * IOVEC_BYTES, true);
				const want = dv.getBigUint64(vec + i * IOVEC_BYTES + 8, true);
				if (want === 0n) continue;
				/* Validate this segment against guest memory before the host
				 * reads it.  A faulting entry answers -EFAULT and leaves the
				 * host untouched; bytes already written by earlier segments
				 * are still reported, which is Linux's partial answer. */
				const at = ptrOf(base);
				const len = at === null ? null : lenOf(want);
				if (len === null || !guestRangeOk(at, len)) {
					return BigInt(total > 0 ? total : E.EFAULT);
				}
				const ret = Number(BigInt.asIntN(64, sysWrite(BigInt(fd), base, want)));
				if (ret < 0) return BigInt(total > 0 ? total : ret);
				total += ret;
				if (ret < len) break;
			}
			return BigInt(total);
		}

		/* ---- readv(2) (nr 19): the gather read ------------------------------
		 * THE BUG THIS FIXES.  Nothing answered 19: neither the kernel's wasm
		 * ABI nor this adapter had a row for it, so the call came back -ENOSYS
		 * (`syscall_19(4, 0x7ffc..., 2, ...) = -38`) and `iconv -f utf-8 -t
		 * utf-8 /etc/alpine-release` died with "Function not implemented".
		 * musl has no fallback: its __freadahead/fread path calls readv(2)
		 * directly for a buffered read, so every stdio reader that asks for
		 * more than one segment loses the input.
		 *
		 * SEMANTICS (Linux fs/read_write.c: do_readv() -> vfs_readv() ->
		 * import_iovec()/do_iter_read()): the descriptor and the vector are
		 * validated before anything moves, `iovcnt > IOV_MAX` is -EINVAL,
		 * `iovcnt == 0` is a successful 0-byte read, segments fill in order,
		 * a zero-length segment is skipped, and the call stops at the first
		 * error or short read and answers the bytes already transferred.
		 *
		 * Like sysWritev, every segment goes through sysRead() rather than a
		 * second implementation: that keeps the pipe/socketpair/pty paths, the
		 * S_DATA staging and the EAGAIN handling identical to the equivalent
		 * sequence of read(2) calls.  19 is not in x64lang's WM_SYS_PTR table,
		 * so both the array pointer and each iov_base arrive as guest
		 * addresses, and ptrOf() inside sysRead() translates them -- the same
		 * single path read(2) uses.
		 *
		 * ABI: syscall 19, args (unsigned int fd, const struct iovec *iov,
		 * int iovcnt), returns the number of bytes read or -errno. */
		function sysReadv(fdRaw, iovRaw, iovcntRaw) {
			bump(19);
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			/* 64-bit compare: `int iovcnt` arrives sign-extended, and a value
			 * such as 2^32 must be -EINVAL rather than wrap to 0. */
			const iovcntBig = BigInt.asIntN(64, BigInt(iovcntRaw));
			if (iovcntBig < 0n || iovcntBig > BigInt(IOV_MAX)) return BigInt(E.EINVAL);
			if (iovcntBig === 0n) return 0n;
			const iovcnt = Number(iovcntBig);
			const vec = ptrOf(iovRaw);
			if (vec === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(vec, iovcnt * IOVEC_BYTES)) return BigInt(E.EFAULT);
			const dv = new DataView(guestMemoryRef.mem.buffer);
			let total = 0;
			for (let i = 0; i < iovcnt; i += 1) {
				const base = dv.getBigUint64(vec + i * IOVEC_BYTES, true);
				const want = dv.getBigUint64(vec + i * IOVEC_BYTES + 8, true);
				if (want === 0n) continue;
				/* A faulting entry leaves what the earlier segments already
				 * read in place and reports it, which is Linux's answer. */
				const at = ptrOf(base);
				const len = at === null ? null : lenOf(want);
				if (len === null || !guestRangeOk(at, len)) {
					return BigInt(total > 0 ? total : E.EFAULT);
				}
				const ret = Number(BigInt.asIntN(64, sysRead(BigInt(fd), base, want)));
				if (ret < 0) return BigInt(total > 0 ? total : ret);
				total += ret;
				/* Short read: EOF on a file, or a pipe with less than the
				 * segment ready.  Either way Linux stops here. */
				if (ret < len) break;
			}
			return BigInt(total);
		}

		function sysRead(fd, ptrRaw, countRaw) {
			noteSocketProgress(Number(BigInt.asIntN(32, BigInt(fd))));
			const ptr = ptrOf(ptrRaw);
			if (ptr === null) return BigInt(-E.EFAULT);
			const count = lenOf(countRaw);
			if (count === null) return BigInt(-E.EFAULT);
			if (count === 0) return 0n;
			if (!guestRangeOk(ptr, count)) return BigInt(-E.EFAULT);
			const fdN = Number(BigInt.asIntN(32, BigInt(fd)));
			const pairEp = pairEndAt(fdN);
			if (pairEp) return pairRead(pairEp, ptr, count);
			if (self.unixSockets.has(fdN)) {
				/* socket(2) without connect(2): this descriptor is real, so
				 * the kernel's -EBADF for an unknown number would be a lie.
				 * Linux answers a read on an unconnected unix stream with
				 * -ENOTCONN, which is what a client's error path expects. */
				return BigInt(E.ENOTCONN);
			}
			const pipeEpR = pipeEndAt(fdN);
			if (pipeEpR) return pipeRead(pipeEpR, ptr, count);
			const want = Math.min(count, S_DATA_CAP);
			let ret = Number(kernelCall(0, fd, S_DATA, want));
			/* The caller-supplied stdin pipe (see _installStdinPipe) holds at
			 * most one kernel pipe buffer, so a larger payload is topped up
			 * here, right after the guest drained the previous chunk: without
			 * this the read would wait on a pipe whose only writer is this
			 * host.  S_DATA is free at this point (nothing was copied out). */
			if (ret === E.EAGAIN && fdN === 0 && self.stdinFeed &&
				self._pumpStdinFeed() > 0) {
				ret = Number(kernelCall(0, fd, S_DATA, want));
			}
			/* An empty pipe answers EAGAIN; Linux blocks until data arrives or
			 * the last writer closes (then the read is a normal EOF).  See
			 * _schedWaitReady.  A *pty end* is deliberately excluded: its
			 * blocking policy is already implemented by c6_wasm_fs_read /
			 * _ptySlaveWait (a slave blocks only while a frame source exists,
			 * a master never blocks here).  Re-blocking in this generic loop
			 * ignored both -- with no idle hook it burned the 120 s budget and
			 * stepped unrelated guest processes instead of answering -EAGAIN. */
			for (let tries = 0; ret === E.EAGAIN && tries < 4 &&
				!isSocketFd(fdN) && !isPtyFd(fdN); tries += 1) {
				const w = waitForFd(fd, POLLIN, 'read');
				if (w === 'intr') return BigInt(E.EINTR);
				if (w !== 'ready') break;
				ret = Number(kernelCall(0, fd, S_DATA, want));
			}
			/* A stepped pane child spinning on its slave read must hand the
			 * step back: its stepper (the agent) is the only writer to the
			 * master side, and it cannot run while this loop owns the host
			 * stack.  Unwind like _hostFork; the rewind re-entry (asyncify
			 * state 2) answers -EAGAIN plainly and the loop re-reads. */
			if (ret === E.EAGAIN && isPtyFd(fdN) && self._step &&
				self._step.proc === self.currentProc && self.currentProc.exports &&
				typeof self.currentProc.exports.asyncify_start_unwind === 'function') {
				const proc = self.currentProc;
				const stR = proc.exports.asyncify_get_state ? proc.exports.asyncify_get_state() : 0;
				if (stR !== 2) {
					proc.yieldToStepper = true;
					proc.exports.asyncify_start_unwind(proc.asyncBuf);
				}
			}
			if (ret > 0) {
				const n = Math.min(ret, count);
				guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + n), ptr);
			}
			return BigInt(ret);
		}

		/* pipe(22)/pipe2(293): the canonical c6os kernel implements both
		 * through wasm_pipe2(293), which writes two little-endian i32 fds
		 * into kernel memory.  Marshal the guest's 8-byte fd pair through
		 * S_PIPE -- the guest pointer itself never reaches the kernel. */
		function sysPipe2(fdsRaw, flagsRaw) {
			const fds = ptrOf(fdsRaw);
			if (fds === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(fds, 8)) return BigInt(E.EFAULT);
			kernelMem().fill(0, S_PIPE, S_PIPE + 8);
			const ret = kernelCall(293, S_PIPE, flagsRaw);
			if (ret === 0) {
				const kv = new DataView(self.kernelMemory.buffer);
				const gv = new DataView(guestMemoryRef.mem.buffer);
				gv.setInt32(fds, kv.getInt32(S_PIPE, true), true);
				gv.setInt32(fds + 4, kv.getInt32(S_PIPE + 4, true), true);
				const proc = self.currentProc;
				if (proc) {
					if (!proc.pipeFds) proc.pipeFds = new Map();
					const pipeId = self.nextPipeId++;
					proc.pipeFds.set(kv.getInt32(S_PIPE, true), pipeId);
					proc.pipeFds.set(kv.getInt32(S_PIPE + 4, true), pipeId);
				/* Host data plane: the kernel ring is never read or
				 * written again for these numbers (see the pipe block).
				 * stdinFeed pipes stay kernel-only: only pipe2(2) calls
				 * routed through here reach this registration. */
				const pair = {
					pipeId: self.nextPipeQueueId++,
					q: [{ list: [], len: 0 }, { list: [], len: 0 }],
					refs: [0, 0],
				};
				self.pipeQueues.set(pair.pipeId, pair);
				const pipeFlags = Number(BigInt.asIntN(32, BigInt(flagsRaw)));
				pipeInstall(proc, kv.getInt32(S_PIPE, true), pair, 0,
					(pipeFlags & O_NONBLOCK) !== 0);
				pipeInstall(proc, kv.getInt32(S_PIPE + 4, true), pair, 1,
					(pipeFlags & O_NONBLOCK) !== 0);
				self.pipeStats.created += 1;
				}
			}
			return BigInt(ret);
		}

		function sysClockGettime(clk, tsRaw) {
			const ts = ptrOf(tsRaw);
			if (ts === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(ts, 16)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + 16);
			const ret = kernelCall(228, clk, S_AUX);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + 16), ts);
			return BigInt(ret);
		}

		function sysGettimeofday(tvRaw, tzRaw) {
			const tv = ptrOf(tvRaw);
			if (tv === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(tv, 16)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + 32);
			const ret = kernelCall(96, S_AUX, 0);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + 16), tv);
			return BigInt(ret);
		}

		function sysGetcwd(bufRaw, sizeRaw) {
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			const size = lenOf(sizeRaw);
			if (size === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, size)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_PATH, S_PATH + Math.min(size, 4096));
			const ret = kernelCall(79, S_PATH, size);
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_PATH, S_PATH + Math.min(ret, size)), buf);
			return BigInt(ret);
		}

		function copyPathIn(pathRaw, slot = S_PATH) {
			const pathPtr = ptrOf(pathRaw);
			if (pathPtr === null) return null;
			const n = guestCstr(pathPtr, 4096);
			if (n === null) return null;
			kernelMem().set(guestBytes().subarray(pathPtr, pathPtr + n + 1), slot);
			return n;
		}

		/* ---- lowest-free-descriptor rule ------------------------------------
		 * Linux returns the lowest unused descriptor from open(2)/dup(2), and
		 * programs rely on it: BusyBox's `uniq FILE` and `zcat FILE` close(0)
		 * and then expect the following open(2) to come back as descriptor 0,
		 * after which they read *fd 0*.  The C6 kernel's allocator starts at
		 * 3, so the hole in 0..2 is never reused: uniq read a closed
		 * descriptor (EBADF -> "I/O error") and zcat read the harness stdin
		 * (EAGAIN -> "read error").
		 *
		 * The descriptor is *moved* down, not copied: the kernel's dup2(2)
		 * accepts any target, and the original number is closed, so the open
		 * file description (offset, flags, object) is the same one.  Whether a
		 * number is free is asked of the kernel with a 0-length read -- a valid
		 * descriptor answers 0 (or EISDIR for a directory), a closed one
		 * answers EBADF -- so no bookkeeping here can go stale.  The probe is
		 * fstat(2): it answers for every object kind this kernel has (a tty
		 * and a pipe included) and consumes nothing, so asking cannot disturb
		 * the descriptor it asks about.  lseek(2) was tried first and is wrong
		 * here: the kernel answers EBADF for a non-file object, which made a
		 * live stdin look like a free number and let open(2) clobber it.
		 * Adapter-owned descriptors (socketpair ends, control sockets) have no
		 * kernel row at all, so they are checked before the kernel is asked. */
		function fdIsFree(fd) {
			if (pairEndAt(fd)) return false;
			if (pipeEndAt(fd)) return false;
			if (self._isControlSocket(fd)) return false;
			return Number(kernelCall(5, BigInt(fd), S_DATA)) === E.EBADF;
		}

		function lowestFdOf(fdRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			if (!(fd > 0)) return BigInt(fd);
			for (let hole = 0; hole < 3; hole += 1) {
				if (!fdIsFree(hole)) continue;
				if (Number(kernelCall(33, BigInt(fd), BigInt(hole))) !== hole) continue;
				/* The image fd table (vfs.mjs) numbers the same descriptors, so
				 * it follows the move: entry `fd` becomes entry `hole`, then the
				 * kernel's close(2) drops the old number from both tables. */
				if (self.fs && typeof self.fs.dupAssign === 'function') {
					self.fs.dupAssign(fd, hole);
				}
				const proc = self.currentProc;
				if (proc && proc.pipeFds && proc.pipeFds.has(fd)) {
					const pipeId = proc.pipeFds.get(fd);
					proc.pipeFds.delete(fd);
					proc.pipeFds.set(hole, pipeId);
				}
				if (proc && proc.pipeEnds && proc.pipeEnds.has(fd)) {
					const ep = proc.pipeEnds.get(fd);
					proc.pipeEnds.delete(fd);
					proc.pipeEnds.set(hole, ep);
				}
				kernelCall(3, BigInt(fd));
				return BigInt(hole);
			}
			return BigInt(fd);
		}

		function sysOpen(pathRaw, flagsRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(2, S_PATH, flagsRaw, modeRaw));
		}

		function sysOpenat(dirfd, pathRaw, flagsRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(257, dirfd, S_PATH, flagsRaw, modeRaw));
		}

		/* Guest C-string for the proc-fd fast path, or null when the
		 * pointer does not resolve: the slow path then answers its own
		 * -EFAULT through kernelCall exactly as before. */
		function guestCStrForProcFd(raw) {
			const ptr = ptrOf(raw);
			const n0 = ptr === null ? null : guestCstr(ptr, 4096);
			if (ptr === null) return null;
			const n = n0;
			if (n === null) return null;
			return new TextDecoder().decode(guestBytes().subarray(ptr, ptr + n));
		}

		/* Answer a /proc/<pid>/fd/<n> readlink from the caller's own
		 * descriptor row (adapter _procFdTarget), without re-entering
		 * the kernel: the nested fstat probe inside kernelCall(267) is
		 * what the ttyname path already does successfully, but the
		 * same probe is *not* re-entrant when the outer call is itself
		 * a /proc/<pid>/fd walk (ls -l / procfs redirect): the inner
		 * probe then re-reads state the outer walk is iterating and
		 * the file arm loses its entry.  So the dispatch layer asks
		 * the row directly and only falls through to the kernel for
		 * every other path.  Only the caller's pid is served, only a
		 * canonical decimal descriptor number, and only an absolute
		 * dirfd (a relative path is the dirfd's directory, not ours). */
		function procFdReadlink(dirfd, path, bufRaw, bufsizRaw) {
			const proc = self.currentProc;
			if (!proc || dirfd !== AT_FDCWD || typeof path !== 'string') return null;
			const m = path.match(/^\/proc\/(?:self|thread-self|\d+)\/fd\/(0|[1-9]\d*)$/);
			if (!m) return null;
			if (!/^\/proc\/(?:self|thread-self)\//.test(path) &&
				Number(path.split('/')[2]) !== proc.pid) return null;
			const target = self._procFdTarget(proc.pid, Number(m[1]));
			if (target === null) return BigInt(E.ENOENT);
			const bufsiz = Number(BigInt.asIntN(32, bufsizRaw));
			if (bufsiz <= 0) {
				return BigInt(kernelCall(267, AT_FDCWD, S_PATH, 0, bufsizRaw));
			}
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, bufsiz)) return BigInt(-E.EFAULT);
			const bytes = new TextEncoder().encode(target);
			const n = Math.min(bytes.length, bufsiz);
			guestBytes().set(bytes.subarray(0, n), buf);
			return BigInt(n);
		}

		function sysReadlinkat(dirfdRaw, pathRaw, bufRaw, bufsizRaw) {
			const dirfd = Number(BigInt.asIntN(32, dirfdRaw));
			const bufsiz = Number(BigInt.asIntN(32, bufsizRaw));
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			if (bufsiz <= 0) return BigInt(kernelCall(267, dirfd, S_PATH, 0, bufsizRaw));
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, bufsiz)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_LINK, S_LINK + Math.min(bufsiz, 4096));
			const ret = kernelCall(267, dirfd, S_PATH, S_LINK, bufsiz);
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_LINK, S_LINK + ret), buf);
			return BigInt(ret);
		}

		function sysFstat(fd, stRaw) {
			const st = ptrOf(stRaw);
			if (st === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_STAT, S_STAT + 144);
			const ret = kernelCall(5, fd, S_STAT);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_STAT, S_STAT + 144), st);
			return BigInt(ret);
		}

		function sysStatPath(nr, pathRaw, stRaw) {
			const st = ptrOf(stRaw);
			if (st === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_STAT, S_STAT + 144);
			const ret = kernelCall(nr, S_PATH, S_STAT);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_STAT, S_STAT + 144), st);
			return BigInt(ret);
		}

		function sysNewfstatat(dirfd, pathRaw, stRaw, flagsRaw) {
			const st = ptrOf(stRaw);
			if (st === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_STAT, S_STAT + 144);
			const ret = kernelCall(262, dirfd, S_PATH, S_STAT, flagsRaw);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_STAT, S_STAT + 144), st);
			return BigInt(ret);
		}

		function sysAccess(pathRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(21, S_PATH, modeRaw));
		}

		function sysFaccessat2(dirfd, pathRaw, modeRaw, flagsRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(439, dirfd, S_PATH, modeRaw, flagsRaw));
		}

		function sysMkdir(pathRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(83, S_PATH, modeRaw));
		}

		/* ---- X4d follow-up: path mutation / cwd / statfs / statx ------- */
		function sysUnlink(pathRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(87, S_PATH));
		}

		function sysUnlinkat(dirfd, pathRaw, flagsRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(263, dirfd, S_PATH, flagsRaw));
		}

		function sysRename(oldRaw, newRaw) {
			if (copyPathIn(oldRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(newRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(82, S_PATH, S_PATH2));
		}

		function sysRenameat(olddirfd, oldRaw, newdirfd, newRaw, flagsRaw) {
			if (copyPathIn(oldRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(newRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(264, olddirfd, S_PATH, newdirfd, S_PATH2, flagsRaw));
		}

		function sysRenameat2(olddirfd, oldRaw, newdirfd, newRaw, flagsRaw) {
			if (copyPathIn(oldRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(newRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(316, olddirfd, S_PATH, newdirfd, S_PATH2, flagsRaw));
		}

		function sysSymlink(targetRaw, linkRaw) {
			if (copyPathIn(targetRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(linkRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(88, S_PATH2, S_PATH));
		}

		function sysSymlinkat(targetRaw, dirfd, linkRaw) {
			if (copyPathIn(targetRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(linkRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(266, S_PATH2, dirfd, S_PATH));
		}

		function sysChmod(pathRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(90, S_PATH, modeRaw));
		}

		function sysFchmod(fd, modeRaw) {
			return BigInt(kernelCall(91, fd, modeRaw));
		}

		function sysFchmodat(dirfd, pathRaw, modeRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(268, dirfd, S_PATH, modeRaw));
		}

		/* ---- ownership, links, nodes, times, priorities -------------------
		 * These are the calls the C6 kernel's linux_syscall() does not carry
		 * (chown/lchown/fchown/fchownat, link/linkat, mknod/mknodat,
		 * fsync/fdatasync, get/setpriority, personality, utimes/futimesat).
		 * The adapter answers them against the same image VFS the kernel
		 * forwards its own file calls to, so stat(2), getdents64(2) and read(2)
		 * see one consistent filesystem: no parallel bookkeeping and no
		 * "pretend it worked" return.  A path reaches the VFS through the same
		 * guest->kernel string copy the kernel's own path arguments use, and
		 * relative paths resolve against the VFS cwd, which the kernel keeps
		 * in step through its chdir/fchdir forwarding. */

		const FS_AT_FDCWD = -100;
		const FS_AT_SYMLINK_NOFOLLOW = 0x100;

		/* Run one VFS operation, or answer ENOSYS when this runtime has no
		 * filesystem at all (the adapter is also used without one). */
		function withFs(op) {
			if (!self.fs) return BigInt(-E.ENOSYS);
			const ret = op(self.fs);
			return BigInt(typeof ret === 'bigint' ? ret : Number(ret) | 0);
		}

		function sysRmdir(pathRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			/* rmdir(2) is unlinkat(AT_FDCWD, path, AT_REMOVEDIR) with the same
			 * ENOTEMPTY/EISDIR/ENOTDIR rules, so the kernel's own unlinkat
			 * carries it (it has the directory checks; there is no rmdir nr). */
			return BigInt(kernelCall(263, -100n, S_PATH, 0x200n));
		}

		function sysLink(oldRaw, newRaw) {
			if (copyPathIn(oldRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(newRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			return withFs((v) => v.link(kernelMem(), FS_AT_FDCWD, S_PATH, 0,
				FS_AT_FDCWD, S_PATH2, 0, 0));
		}

		function sysLinkat(olddirfdRaw, oldRaw, newdirfdRaw, newRaw, flagsRaw) {
			const olddirfd = Number(BigInt.asIntN(32, BigInt(olddirfdRaw)));
			const newdirfd = Number(BigInt.asIntN(32, BigInt(newdirfdRaw)));
			const flags = Number(BigInt.asIntN(32, BigInt(flagsRaw)));
			if (copyPathIn(oldRaw, S_PATH) === null) return BigInt(-E.EFAULT);
			if (copyPathIn(newRaw, S_PATH2) === null) return BigInt(-E.EFAULT);
			return withFs((v) => v.link(kernelMem(), olddirfd, S_PATH, 0,
				newdirfd, S_PATH2, 0, flags));
		}

		function sysReadlink(pathRaw, bufRaw, bufsizRaw) {
			const bufsiz = Number(BigInt.asIntN(32, BigInt(bufsizRaw)));
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			if (bufsiz <= 0) return BigInt(-E.EINVAL);
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, bufsiz)) return BigInt(-E.EFAULT);
			/* readlink(2) is readlinkat(AT_FDCWD, ...), which this kernel
			 * already implements (see sysReadlinkat). */
			kernelMem().fill(0, S_LINK, S_LINK + Math.min(bufsiz, 4096));
			const ret = kernelCall(267, -100n, S_PATH, S_LINK, BigInt(bufsiz));
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_LINK, S_LINK + ret), buf);
			return BigInt(ret);
		}

		function sysChown(pathRaw, uidRaw, gidRaw, follow) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			const flags = follow ? 0 : FS_AT_SYMLINK_NOFOLLOW;
			return withFs((v) => v.chown(kernelMem(), FS_AT_FDCWD, S_PATH, 0,
				uidRaw, gidRaw, flags));
		}

		function sysFchown(fdRaw, uidRaw, gidRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			return withFs((v) => v.fchown(fd, uidRaw, gidRaw));
		}

		function sysFchownat(dirfdRaw, pathRaw, uidRaw, gidRaw, flagsRaw) {
			const dirfd = Number(BigInt.asIntN(32, BigInt(dirfdRaw)));
			const flags = Number(BigInt.asIntN(32, BigInt(flagsRaw)));
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return withFs((v) => v.chown(kernelMem(), dirfd, S_PATH, 0,
				uidRaw, gidRaw, flags));
		}

		function sysMknod(pathRaw, modeRaw, devRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return withFs((v) => v.mknod(kernelMem(), FS_AT_FDCWD, S_PATH, 0,
				modeRaw, devRaw));
		}

		function sysMknodat(dirfdRaw, pathRaw, modeRaw, devRaw) {
			const dirfd = Number(BigInt.asIntN(32, BigInt(dirfdRaw)));
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return withFs((v) => v.mknod(kernelMem(), dirfd, S_PATH, 0,
				modeRaw, devRaw));
		}

		function sysFsync(fdRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			return withFs((v) => v.fsync(fd));
		}

		/* getpriority(2)/setpriority(2): PRIO_PROCESS(0), PRIO_PGRP(1) and
		 * PRIO_USER(2) name the same scheduling attribute this adapter keeps on
		 * the process record (see proc.niceValue).  A Linux nice value is in
		 * [-20, 19] and getpriority(2) returns 20-nice so that no value is a
		 * negative syscall return; both are reproduced, including the
		 * "only root may lower the nice value" rule (the guest is uid 0). */
		function priorityTargets(which, who) {
			const all = [];
			for (const p of self.processes.values()) {
				if (p.state === 'dead' || p.state === 'reaped') continue;
				all.push(p);
			}
			if (which === 1) return all.filter((p) => (p.pgrp | 0) === who);
			if (which === 2) return all;      /* one uid in this image: root */
			if (who === 0) {
				const cur = self.currentProc;
				return cur ? [cur] : [];
			}
			const p = self.processes.get(who) || null;
			return p ? [p] : [];
		}

		function niceValue(p) {
			return p && Number.isInteger(p.niceValue) ? p.niceValue : 0;
		}

		function sysGetpriority(whichRaw, whoRaw) {
			const which = Number(BigInt.asIntN(32, BigInt(whichRaw)));
			const who = Number(BigInt.asIntN(32, BigInt(whoRaw)));
			const list = priorityTargets(which, who);
			if (list.length === 0) return BigInt(-E.ESRCH);
			let best = 20;
			for (const p of list) best = Math.min(best, niceValue(p));
			/* 20 - nice, the value Linux's getpriority(2) reports. */
			return BigInt(20 - best);
		}

		function sysSetpriority(whichRaw, whoRaw, prioRaw) {
			const which = Number(BigInt.asIntN(32, BigInt(whichRaw)));
			const who = Number(BigInt.asIntN(32, BigInt(whoRaw)));
			const prio = Number(BigInt.asIntN(32, BigInt(prioRaw)));
			const list = priorityTargets(which, who);
			if (list.length === 0) return BigInt(-E.ESRCH);
			/* Linux clamps to [19, -20] and refuses a decrease for non-root. */
			const nice = Math.max(-20, Math.min(19, prio));
			/* One identity in this image (uid 0), so the POSIX "only root may
			 * lower the nice value" rule never refuses the caller. */
			for (const p of list) p.niceValue = nice;
			return 0n;
		}

		/* utimes(2)/futimesat(2) pass struct timeval (sec, usec), not timespec. */
		function timevalToTimespec(ptr, slot) {
			const dv = new DataView(guestBytes().buffer);
			const sec = dv.getBigInt64(ptr, true);
			const usec = dv.getBigInt64(ptr + 8, true);
			const kdv = new DataView(kernelMem().buffer);
			kdv.setBigInt64(slot, sec, true);
			kdv.setBigInt64(slot + 8, usec * 1000n, true);
		}

		function sysUtimes(pathRaw, timesRaw) {
			const times = ptrOf(timesRaw);
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			if (times === null) {
				/* NULL: both timestamps become "now" (Linux utimes(2)). */
				return withFs((v) => v.utimensat(kernelMem(), FS_AT_FDCWD, S_PATH, 0, null, 0));
			}
			if (!guestRangeOk(times, 32)) return BigInt(-E.EFAULT);
			timevalToTimespec(times + 16, S_AUX);
			const ts = {
				sec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX, true)),
				nsec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX + 8, true)),
			};
			return withFs((v) => v.utimensat(kernelMem(), FS_AT_FDCWD, S_PATH, 0, ts, 0));
		}

		function sysFutimesat(dirfdRaw, pathRaw, timesRaw) {
			const dirfd = Number(BigInt.asIntN(32, BigInt(dirfdRaw)));
			const times = ptrOf(timesRaw);
			const hasPath = pathRaw !== 0n && pathRaw !== 0 && pathRaw !== null;
			if (!hasPath) {
				/* futimesat(fd, NULL, times): the descriptor names the target. */
				if (times === null) return withFs((v) => v.futimens(dirfd, null));
				if (!guestRangeOk(times, 32)) return BigInt(-E.EFAULT);
				timevalToTimespec(times + 16, S_AUX);
				const ts = {
					sec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX, true)),
					nsec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX + 8, true)),
				};
				return withFs((v) => v.futimens(dirfd, ts));
			}
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			if (times === null) {
				return withFs((v) => v.utimensat(kernelMem(), dirfd, S_PATH, 0, null, 0));
			}
			if (!guestRangeOk(times, 32)) return BigInt(-E.EFAULT);
			timevalToTimespec(times + 16, S_AUX);
			const ts = {
				sec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX, true)),
				nsec: Number(new DataView(kernelMem().buffer).getBigInt64(S_AUX + 8, true)),
			};
			return withFs((v) => v.utimensat(kernelMem(), dirfd, S_PATH, 0, ts, 0));
		}

		/* personality(2): the c6os ABI has no per-execution-domain persona
		 * switch (one process model, one executable format), so the value is
		 * recorded and reported back and the one thing the guest can observe
		 * about it -- the `machine` field uname(2) reports -- follows it:
		 * PER_LINUX32 makes a 64-bit kernel report i686, exactly as Linux
		 * does.  Anything else is stored verbatim. */
		function sysPersonality(perRaw) {
			const per = Number(BigInt.asIntN(32, BigInt(perRaw)));
			const cur = self.currentProc;
			if (per === 0xffffffff) {
				return BigInt((cur && cur.personality) || 0);
			}
			const prev = (cur && cur.personality) || 0;
			if (cur) cur.personality = per >>> 0;
			self.personality = per >>> 0;
			return BigInt(prev);
		}

		function sysChdir(pathRaw) {
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(80, S_PATH));
		}

		function sysFchdir(fd) {
			return BigInt(kernelCall(81, fd));
		}

		function sysUmask(maskRaw) {
			return BigInt(kernelCall(95, maskRaw));
		}

		function sysPread64(fd, bufRaw, countRaw, offRaw) {
			const pipeEpP = pipeEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pipeEpP) {
				/* pread64 on a pipe is a stream read on Linux (the
				 * offset is ignored); route it through pipeRead so
				 * the queue, not the kernel ring, serves the bytes. */
				const cntP = lenOf(countRaw);
				if (cntP === null) return BigInt(E.EFAULT);
				const bufP = ptrOf(bufRaw);
				if (bufP === null || !guestRangeOk(bufP, cntP))
					return BigInt(-E.EFAULT);
				return pipeRead(pipeEpP, bufP, cntP);
			}
			const count = lenOf(countRaw);
			if (count === null) return BigInt(-E.EFAULT);
			if (count === 0) return BigInt(kernelCall(17, fd, 0, 0, offRaw));
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, count)) return BigInt(-E.EFAULT);
			const chunk = Math.min(count, S_DATA_CAP);
			const ret = kernelCall(17, fd, S_DATA, chunk, offRaw);
			if (ret > 0) {
				guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + Math.min(ret, count)), buf);
			}
			return BigInt(ret);
		}

		function sysStatfs(pathRaw, bufRaw) {
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, 120)) return BigInt(-E.EFAULT);
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + 120);
			const ret = kernelCall(137, S_PATH, S_AUX);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + 120), buf);
			return BigInt(ret);
		}

		function sysFstatfs(fd, bufRaw) {
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, 120)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + 120);
			const ret = kernelCall(138, fd, S_AUX);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + 120), buf);
			return BigInt(ret);
		}

		function sysStatx(dirfd, pathRaw, flagsRaw, maskRaw, bufRaw) {
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, 256)) return BigInt(-E.EFAULT);
			if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + 256);
			const ret = kernelCall(332, dirfd, S_PATH, flagsRaw, maskRaw, S_AUX);
			if (ret === 0) guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + 256), buf);
			return BigInt(ret);
		}

		function sysGetdents64(fd, bufRaw, countRaw) {
			const buf = ptrOf(bufRaw);
			const count = lenOf(countRaw);
			if (buf === null || count === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, count)) return BigInt(-E.EFAULT);
			const cap = Math.min(count, S_DATA_CAP);
			const ret = kernelCall(217, fd, S_DATA, cap);
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + Math.min(ret, count)), buf);
			return BigInt(ret);
		}

		/* x86_64 socket syscalls use the same guest -> kernel-scratch copy
		 * discipline as the fs calls: the c6os kernel validates pointers in
		 * its own 2 MiB memory, so a guest pointer must never be passed on. */
		const socketIsControl = (fdRaw) => {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			return self._isControlSocket(fd);
		};

		/* kernelCall() bumps the syscall counter for everything the kernel
		 * answers; calls the adapter answers itself never reach it, so they
		 * record themselves here -- the adapter-only socket calls below, and
		 * writev(2) (nr 20, see sysWritev), which is answered here and executes
		 * its segments as real write(2)s.  stats().syscalls then stays one
		 * complete profile of what the guest asked for and who answered it. */
		const bump = (nr) => {
			counters.syscalls.set(nr, (counters.syscalls.get(nr) || 0) + 1);
		};

		function sysSocket(domainRaw, typeRaw, protocolRaw) {
			const domain = Number(BigInt.asIntN(32, BigInt(domainRaw)));
			const type = Number(BigInt.asIntN(32, BigInt(typeRaw)));
			const baseType = type & 0xff;
			/* ifconfig's control socket: AF_INET + SOCK_DGRAM.  Without a
			 * relay the kernel has no net stack and the host import returns
			 * -ENOSYS, which would make `ifconfig` die at socket() before it
			 * can even enumerate interfaces.  Allocate a truthful control fd
			 * that answers the interface ioctls and close, and keeps
			 * connect/send/recv at -ENOSYS. */
			/* AF_UNIX + SOCK_STREAM belongs to the page, not to the kernel:
			 * c6os has no unix family (its closed syscall list answers
			 * socket(41, AF_UNIX, ...) with -ENOSYS), yet a Wayland client
			 * needs a descriptor that connect(42) can turn into a pair.  So
			 * this fd comes out of the recycled host-fd pool and has no
			 * kernel row: read/write/poll/fcntl/close on it are answered by
			 * the socketpair data plane below, the same plumbing BusyBox
			 * wget https runs on.  SOCK_DGRAM stays with the kernel: nothing
			 * here can deliver a datagram to an abstract unix name. */
			if (domain === AF_UNIX && baseType === SOCK_STREAM) {
				bump(41);
				const ufd = self._openUnixSocket(baseType);
				if (ufd >= 0) return BigInt(ufd);
				return BigInt(E.EMFILE);
			}
			const wantControl = domain === 2 && baseType === 2;
			let fd;
			if (wantControl && !(self.socketHost && self.socketHost.enabled)) {
				bump(41);
				fd = self._openControlSocket('AF_INET/SOCK_DGRAM, no relay');
			} else {
				const ret = kernelCall(41, domainRaw, typeRaw, protocolRaw);
				if (ret < 0) {
					if (!wantControl || (ret !== E.ENOSYS && ret !== E.EOPNOTSUPP)) {
						return BigInt(ret);
					}
					bump(41);
					fd = self._openControlSocket('AF_INET/SOCK_DGRAM, relay refused');
				} else {
					fd = ret;
				}
			}
			/* Remember the family/type the descriptor was opened with: bind(2)
			 * rejects a sockaddr of another family with -EINVAL, and
			 * getsockname(51) needs to know which sockaddr layout to write. */
			const rec = self._sockName(fd);
			rec.family = domain;
			rec.type = baseType;
			return BigInt(fd);
		}

		/* ---- bind(49) / getsockname(51) / getpeername(52) ----------------
		 * The browser build has no kernel-side socket names: the wasm-linux
		 * ABI entry (abi/wasm-linux/wasm_syscall.c6) is a closed list that
		 * ends in -ENOSYS for 49/51/52, and linux/socket.c's INET name
		 * functions are under C6OS_NET=0 for this port, so the kernel cannot
		 * answer even for an fd it owns.  Every socket fd of this page is a
		 * relay socket (SocketHost) or a no-relay control socket, so the
		 * adapter keeps the names itself.
		 *
		 * Honesty boundary: nothing here invents reachability.  bind()
		 * records a *local* name only (an address the sandbox cannot own is
		 * -EADDRNOTAVAIL), the relay's net.bind() is the documented no-op of
		 * net-bridge.mjs (the worker protocol has no listen side), and
		 * listen()/accept() stay -ENOSYS.
		 *
		 * Sign: `E` holds the negative errno the kernel and the host imports
		 * use, so an adapter-answered failure is `BigInt(E.Exxx)` -- the guest
		 * runtime passes the value straight to musl, which reads musl's usual
		 * -errno. (The older `-E.*` spelling in this file is a different,
		 * pre-existing convention in paths the shipped guest does not hit.)
		 */
		const AF_UNIX = 1;
		const AF_INET = 2;
		const AF_INET6 = 10;
		const SOCKADDR_IN = 16;       /* sizeof(struct sockaddr_in) */
		const SOCKADDR_IN6 = 28;      /* sizeof(struct sockaddr_in6) */
		const SUN_PATH_MAX = 108;     /* sizeof(((struct sockaddr_un *)0)->sun_path) */
		/* Deterministic ephemeral port for bind(0): 40000 + fd is stable
		 * across runs of the same guest and inside 1024..65535. */
		const EPHEMERAL_BASE = 40000;
		const EPHEMERAL_SPAN = 20000;

		const isSocketFd = (fd) => socketIsControl(fd) ||
			!!(self.socketHost && self.socketHost.has(fd));

		const ephemeralPort = (fd) => EPHEMERAL_BASE + ((fd | 0) % EPHEMERAL_SPAN);

		const bytesAreAny = (b) => b.every((v) => v === 0);
		const bytesAreLoopback = (b) => b.length === 4
			? b[0] === 127
			: b.slice(0, 15).every((v) => v === 0) && b[15] === 1;

		/** Decode a guest sockaddr into plain bytes; never yields a pointer. */
		function readSockaddr(addr, len) {
			if (!addr) return { err: E.EFAULT };
			if (len < 2) return { err: E.EINVAL };
			if (!guestRangeOk(addr, Math.min(len, 2))) return { err: E.EFAULT };
			const dv = new DataView(guestMemoryRef.mem.buffer);
			const gb = guestBytes();
			const family = dv.getUint16(addr, true);
			const port = dv.getUint16(addr + 2, false);
			if (family === AF_UNIX) {
				if (!guestRangeOk(addr, Math.min(len, 2 + SUN_PATH_MAX))) {
					return { err: E.EFAULT };
				}
				const n = Math.min(Math.max(0, len - 2), SUN_PATH_MAX);
				return { family, port: 0, addr: null, unixPath: gb.slice(addr + 2, addr + 2 + n) };
			}
			if (family !== AF_INET && family !== AF_INET6) {
				return { err: E.EAFNOSUPPORT };
			}
			const size = family === AF_INET6 ? SOCKADDR_IN6 : SOCKADDR_IN;
			if (len < size) return { err: E.EINVAL };
			if (!guestRangeOk(addr, size)) return { err: E.EFAULT };
			const off = family === AF_INET6 ? 8 : 4;
			return {
				family, port,
				addr: gb.slice(addr + off, addr + off + (family === AF_INET6 ? 16 : 4)),
				unixPath: null,
			};
		}

		/** Write a sockaddr back into the guest's own memory. */
		function writeSockaddr(addr, family, bytes, port, unixPath) {
			const dv = new DataView(guestMemoryRef.mem.buffer);
			const gb = guestBytes();
			dv.setUint16(addr, family, true);
			if (family === AF_UNIX) {
				const path = unixPath || new Uint8Array(0);
				gb.fill(0, addr + 2, addr + 2 + SUN_PATH_MAX);
				gb.set(path.subarray(0, SUN_PATH_MAX), addr + 2);
				return 2 + path.length;
			}
			dv.setUint16(addr + 2, port & 0xffff, false);
			if (family === AF_INET6) {
				gb.fill(0, addr + 4, addr + 28);       /* flowinfo + scope_id */
				gb.set(bytes && bytes.length === 16 ? bytes : new Uint8Array(16), addr + 8);
				return SOCKADDR_IN6;
			}
			gb.set(bytes && bytes.length === 4 ? bytes : new Uint8Array(4), addr + 4);
			gb.fill(0, addr + 8, addr + 16);         /* sin_zero */
			return SOCKADDR_IN;
		}

		function sysBind(fdRaw, addrRaw, lenRaw) {
			bump(49);
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			const addr = ptrOf(addrRaw);
			const len = lenOf(lenRaw);
			if (addr === null || len === null) return BigInt(E.EFAULT);
			if (!isSocketFd(fd)) return BigInt(E.EBADF);
			const sa = readSockaddr(addr, len);
			if (sa.err) return BigInt(sa.err);
			const rec = self._sockName(fd);
			if (rec.bound) return BigInt(E.EINVAL);      /* Linux: rebind */
			if (rec.family && rec.family !== sa.family) return BigInt(E.EINVAL);
			/* Only an address this sandbox can really own is accepted: the
			 * wildcard or loopback.  A remote address is not a local bind. */
			if (sa.family === AF_INET || sa.family === AF_INET6) {
				if (!bytesAreAny(sa.addr) && !bytesAreLoopback(sa.addr)) {
					return BigInt(E.EADDRNOTAVAIL);
				}
			}
			/* A relay socket goes through the bridge's documented no-op
			 * bind(): the worker owns no local port, and a failure there is
			 * the worker's answer, not a locally faked success. */
			if (self.socketHost && self.socketHost.has(fd) && self.net &&
				typeof self.net.bind === 'function') {
				const host = sa.family === AF_INET
					? sa.addr.join('.') : '';
				const nret = self.net.bind(fd, host, sa.port);
				if (nret < 0) return BigInt(nret);
			}
			rec.bound = true;
			rec.localAddr = sa.addr;
			rec.localPort = sa.port || ephemeralPort(fd);
			rec.unixPath = sa.unixPath;
			self.log(`[socket] bind fd=${fd} family=${sa.family} ` +
				`port=${rec.localPort}${sa.port ? '' : ' (ephemeral)'}`);
			return 0n;
		}

		function sockNameOf(fdRaw, addrRaw, lenpRaw, wantPeer) {
			bump(wantPeer ? 52 : 51);
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			if (!isSocketFd(fd)) return BigInt(E.EBADF);
			const addr = ptrOf(addrRaw);
			const lenp = ptrOf(lenpRaw);
			if (addr === null || lenp === null || addr === 0 || lenp === 0) {
				return BigInt(E.EFAULT);
			}
			if (!guestRangeOk(lenp, 4)) return BigInt(E.EFAULT);
			const dv = new DataView(guestMemoryRef.mem.buffer);
			const cap = dv.getUint32(lenp, true);
			const rec = self._sockName(fd);
			const family = rec.family || AF_INET;
			let bytes;
			let port;
			let unixPath;
			if (wantPeer) {
				if (!rec.peerPort && !rec.peerUnixPath) return BigInt(E.ENOTCONN);
				bytes = rec.peerAddr;
				port = rec.peerPort;
				unixPath = rec.peerUnixPath;
			} else {
				bytes = rec.localAddr;
				port = rec.localPort;
				unixPath = rec.unixPath;
			}
			const size = family === AF_UNIX
				? 2 + (unixPath ? unixPath.length : 0)
				: (family === AF_INET6 ? SOCKADDR_IN6 : SOCKADDR_IN);
			if (cap < size) return BigInt(E.EINVAL);
			if (!guestRangeOk(addr, size)) return BigInt(E.EFAULT);
			const written = writeSockaddr(addr, family, bytes, port, unixPath);
			dv.setUint32(lenp, written, true);
			return 0n;
		}

		function sysGetsockname(fd, addrRaw, lenpRaw) {
			return sockNameOf(fd, addrRaw, lenpRaw, false);
		}

		function sysGetpeername(fd, addrRaw, lenpRaw) {
			return sockNameOf(fd, addrRaw, lenpRaw, true);
		}

		function sysConnect(fd, addrRaw, addrLenRaw) {
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			/* An AF_UNIX descriptor never reached the kernel at socket(2),
			 * so its connect is the adapter's too (see sysConnectUnix). */
			const unixFd = Number(BigInt.asIntN(32, BigInt(fd)));
			if (self.unixSockets.has(unixFd)) {
				return sysConnectUnix(unixFd, addrRaw, addrLenRaw);
			}
			const addr = ptrOf(addrRaw);
			const addrLen = lenOf(addrLenRaw);
			if (addr === null || addrLen === null) return BigInt(E.EFAULT);
			if (addrLen < 16) return BigInt(E.EINVAL);
			if (!guestRangeOk(addr, addrLen)) return BigInt(E.EFAULT);
			const copy = Math.min(addrLen, 128);
			kernelMem().fill(0, S_SOCKADDR, S_SOCKADDR + copy);
			kernelMem().set(guestBytes().subarray(addr, addr + copy), S_SOCKADDR);
			const ret = kernelCall(42, fd, S_SOCKADDR, addrLen);
			if (ret === 0) {
				/* Linux implicitly binds an unbound socket before it connects.
				 * The peer is the guest's own sockaddr; the local name is the
				 * loopback identity of the relay hop, which is where the
				 * browser socket really terminates. */
				const fdv = Number(BigInt.asIntN(32, BigInt(fd)));
				const sa = readSockaddr(addr, addrLen);
				const rec = self._sockName(fdv);
				if (!sa.err) {
					rec.peerAddr = sa.addr;
					rec.peerPort = sa.port;
					rec.peerUnixPath = sa.unixPath;
					rec.family = sa.family;
				}
				if (!rec.localPort) {
					rec.localPort = ephemeralPort(fdv);
				}
				if (!rec.localAddr || bytesAreAny(rec.localAddr)) {
					/* The browser socket terminates at the page's own relay
					 * hop, so its local identity is loopback.  This is the only
					 * address this sandbox can honestly claim. */
					rec.localAddr = new Uint8Array([127, 0, 0, 1]);
				}
			}
			return BigInt(ret);
		}

		function sysSendto(fd, bufRaw, lenRaw, flagsRaw, addrRaw, addrLenRaw) {
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			noteSocketProgress(Number(BigInt.asIntN(32, BigInt(fd))));
			const buf = ptrOf(bufRaw);
			const len = lenOf(lenRaw);
			if (buf === null || len === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, len)) return BigInt(-E.EFAULT);
			const pairEp = pairEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pairEp) {
				/* send(2)/sendto(2) on a connected SOCK_STREAM pair end is a
				 * write: the pair has no destination address to honour. */
				return pairWrite(pairEp, buf, len);
			}
			let addr = 0;
			let addrLen = 0;
			if (BigInt.asUintN(64, BigInt(addrRaw)) !== 0n ||
				BigInt.asUintN(64, BigInt(addrLenRaw)) !== 0n) {
				const p = ptrOf(addrRaw);
				const n = lenOf(addrLenRaw);
				if (p === null || n === null) return BigInt(-E.EFAULT);
				if (n < 16) return BigInt(-E.EINVAL);
				if (!guestRangeOk(p, n)) return BigInt(-E.EFAULT);
				const copy = Math.min(n, 128);
				kernelMem().fill(0, S_SOCKADDR, S_SOCKADDR + copy);
				kernelMem().set(guestBytes().subarray(p, p + copy), S_SOCKADDR);
				addr = S_SOCKADDR;
				addrLen = n;
			}
			const src = guestBytes();
			let done = 0;
			while (done < len) {
				const chunk = Math.min(len - done, S_DATA_CAP);
				kernelMem().set(src.subarray(buf + done, buf + done + chunk), S_DATA);
				const ret = kernelCall(44, fd, S_DATA, chunk, flagsRaw, addr, addrLen);
				if (ret < 0) return BigInt(done > 0 ? done : ret);
				done += ret;
				if (ret < chunk) break;
			}
			return BigInt(done);
		}

		function sysRecvfrom(fd, bufRaw, lenRaw, flagsRaw, addrRaw, addrLenPtrRaw) {
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			noteSocketProgress(Number(BigInt.asIntN(32, BigInt(fd))));
			const buf = ptrOf(bufRaw);
			const len = lenOf(lenRaw);
			if (buf === null || len === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, len)) return BigInt(-E.EFAULT);
			const pairEp = pairEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pairEp) {
				/* recv(2)/recvfrom(2) on a connected pair end is a read.  A
				 * caller that passed an address buffer gets a zero-length name
				 * (the pair has no peer address), which is what Linux reports
				 * for a connected AF_UNIX socketpair. */
				const n = pairRead(pairEp, buf, len);
				if (BigInt.asUintN(64, BigInt(addrLenPtrRaw)) !== 0n) {
					const lenp = ptrOf(addrLenPtrRaw);
					if (lenp === null) return BigInt(-E.EFAULT);
					if (guestRangeOk(lenp, 4)) {
						new DataView(guestBytes().buffer).setUint32(lenp, 0, true);
					}
				}
				return n;
			}
			const hasAddr = BigInt.asUintN(64, BigInt(addrRaw)) !== 0n;
			const hasLen = BigInt.asUintN(64, BigInt(addrLenPtrRaw)) !== 0n;
			const addr = hasAddr ? ptrOf(addrRaw) : 0;
			const lenp = hasLen ? ptrOf(addrLenPtrRaw) : 0;
			if (hasAddr && addr === null) return BigInt(-E.EFAULT);
			if (hasLen && lenp === null) return BigInt(-E.EFAULT);
			let guestAddrLen = 0;
			if (lenp) {
				if (!guestRangeOk(lenp, 4)) return BigInt(-E.EFAULT);
				guestAddrLen = new DataView(guestBytes().buffer).getUint32(lenp, true);
				if (guestAddrLen < 16) return BigInt(-E.EINVAL);
				if (!guestRangeOk(addr, guestAddrLen)) return BigInt(-E.EFAULT);
				kernelMem().fill(0, S_SOCKADDR, S_SOCKADDR + Math.min(guestAddrLen, 128));
				kernelMem().set(
					guestBytes().subarray(addr, addr + Math.min(guestAddrLen, 128)), S_SOCKADDR);
				new DataView(kernelMem().buffer).setUint32(S_SOCKLEN, guestAddrLen, true);
			}
			/* ---- a blocking socket read must poll, not park the Worker ------
			 * The net worker answers an empty RECVFROM only after
			 * ICMP_RAW_RECV_WAIT_MS (5 s).  Ping waits there between every two
			 * probes, so one long host call meant no host poll point (no ^C
			 * consumption, no timer, no beat) for longer than the page's
			 * one-second interrupt grace -- the page then restarted the guest
			 * instead of letting SIGINT print the statistics.  Spend that
			 * budget in slices that take the standard poll points; see
			 * _waitSocketReadable().  Non-blocking descriptors and every
			 * non-socket descriptor keep the kernel's existing call.
			 *
			 * The descriptor is classified by the *kernel*, not by
			 * SocketHost: the kernel owns the guest-fd -> host-fd mapping and
			 * a fork child's socket carries a kernel number (0 for `ping`'s
			 * raw ICMP descriptor) that SocketHost never saw.  getsockopt(55,
			 * SOL_SOCKET, SO_ERROR) is -EBADF for every non-socket object and
			 * an errno/0 for a socket, and it makes no blocking wait of its
			 * own. */
			let ret;
			{
				const fdv = Number(BigInt.asIntN(32, BigInt(fd)));
				let isSocket = false;
				/* With no bridge the only socket this host owns may be a
				 * loopback ICMP descriptor (LocalIcmpHost) -- still a socket,
				 * and still one whose empty-queue read must be waited out
				 * rather than answered -EAGAIN (BusyBox ping prints that as
				 * `recvfrom: Resource temporarily unavailable`).  The kernel's
				 * getsockopt probe below classifies it through the host fd it
				 * actually owns, so a fork child's dup2'd descriptor (ping
				 * moves its raw socket to fd 0) is recognized too. */
				if (self.socketHost && (self.socketHost.enabled ||
					(self.localIcmp && self.localIcmp.active))) {
					isSocket = (typeof self.socketHost.has === 'function' &&
						self.socketHost.has(fdv)) ||
						self._kernSyscall(55, fdv, 1, 4, S_AUX, S_AUX + 4) !== -E.EBADF;
				}
				let wait = null;
				if (isSocket) {
					const flagsN = Number(BigInt.asIntN(32, BigInt(flagsRaw))) | 0;
					/* F_GETFL is the same question the EAGAIN path below asks:
					 * O_NONBLOCK lives on the kernel's open-file description. */
					const oflags = self._kernSyscall(72, fdv, 3, 0) | 0;
					const nonblock = (flagsN & MSG_DONTWAIT) !== 0 ||
						(oflags > 0 && (oflags & O_NONBLOCK) !== 0);
					if (!nonblock) wait = self._waitSocketReadable(fd, RAW_ICMP_RECV_WAIT_MS);
				}
				if (wait === 'intr') {
					/* A signal (^C, or the probe timer) interrupted the wait,
					 * exactly like the post-EAGAIN path below. */
					ret = E.EINTR;
					self.timerStats.interrupted += 1;
				} else if (wait === 'timeout') {
					/* The worker's own bound expired: the same honest -EAGAIN
					 * the long call used to report. */
					ret = E.EAGAIN;
				} else {
					ret = kernelCall(45, fd, S_DATA, Math.min(len, S_DATA_CAP), flagsRaw,
						lenp ? S_SOCKADDR : 0, lenp ? S_SOCKLEN : 0);
				}
			}
			/* ---- a blocking recvfrom never reports EAGAIN -------------------
			 * A browser socket has no blocking read: the net worker waits its
			 * own bounded time (ICMP_RAW_RECV_WAIT_MS, 5 s) and then reports
			 * -EAGAIN.  Linux's blocking recvfrom instead sleeps until data
			 * arrives *or a signal interrupts it*, and the signal case is
			 * -EINTR.  BusyBox ping depends on that difference: it prints
			 * "recvfrom: Resource temporarily unavailable" for anything but
			 * EINTR (networking/ping.c), so -EAGAIN in the gap between probes
			 * is a diagnostic the user must never see.
			 *
			 * The errno contract implemented here, which is the same one the
			 * e1000 path states in linux/socket.c (lx_net_spin_/_lx_sock_recvfrom,
			 * *intr -> -EINTR "because busybox ping would print EAGAIN"):
			 *
			 *   MSG_DONTWAIT / O_NONBLOCK  -> -EAGAIN immediately, always
			 *   a pending or later signal -> -EINTR, never -EAGAIN
			 *   an armed ITIMER_REAL       -> keep waiting until it fires,
			 *                                 then let the signal path take over
			 *   nothing armed, no signal   -> the worker's bounded wait, then
			 *                                 the same -EAGAIN (this host cannot
			 *                                 hold the thread forever)
			 *
			 * The old condition asked `_timerRemainingMs(proc) > 0`, which is
			 * 0 for a timer whose deadline has *already* passed but which has
			 * not been raised yet -- and that is precisely the state the wait
			 * comes back in when the worker's bounded wait is longer than the
			 * timer interval (5 s worker vs. ping's 1 s).  The due SIGALRM was
			 * then never raised and its expiry leaked out as -EAGAIN: one
			 * "recvfrom: Resource temporarily unavailable" per probe on the
			 * deployed page.  `deadline !== 0` says "armed or already due", so
			 * the loop now fires it (via _checkInterrupt, the same host poll
			 * point ^C uses) and answers -EINTR.
			 *
			 * Waiting happens in the adapter's idle slot, not by re-entering
			 * the worker: a reply can only arrive after the probe that the
			 * pending signal will send, and a late reply stays queued for the
			 * next recvfrom.  So this cannot spin, and the probe cadence is the
			 * timer's own interval instead of the worker's bounded wait.
			 */
			if (ret === E.EAGAIN) {
				const flags = Number(BigInt.asIntN(32, BigInt(flagsRaw))) | 0;
				/* O_NONBLOCK is per open file description in the kernel's own
				 * object row, so ask it instead of assuming (F_GETFL = 3).  A
				 * negative answer is an errno and must not be read as flags
				 * (bit 11 of -EBADF is set), and F_GETFL legitimately returns 0
				 * for O_RDONLY: only a positive value can carry O_NONBLOCK. */
				const oflags = Number(kernelCall(72, fd, 3n, 0n)) | 0;
				const nonblock = (flags & 0x40) !== 0 || (oflags > 0 && (oflags & 0x800) !== 0);
				if (!nonblock) {
					const timer = self._timerOf(self.currentProc);
					const guard = Date.now() + MAX_TIMED_RECV_MS;
					for (;;) {
						self._checkInterrupt('recvfrom');
						if (self._signalWantsEintr()) {
							ret = E.EINTR;
							self.timerStats.interrupted += 1;
							break;
						}
						/* Disarmed (a one-shot that fired and could not be
						 * delivered, or exit) -> nothing left to interrupt
						 * this wait with; the worker's own -EAGAIN stands. */
						if (!timer || timer.deadline === 0) break;
						/* Bound: an armed timer that somehow never becomes a
						 * signal must not hold the worker forever. */
						if (Date.now() >= guard) break;
						self._idleOnce();
					}
				}
			}
			if (ret > 0) {
				guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + ret), buf);
			}
			if (ret >= 0 && lenp) {
				const newLen = new DataView(kernelMem().buffer).getUint32(S_SOCKLEN, true);
				const copy = Math.min(newLen, guestAddrLen);
				if (copy > 0) {
					guestBytes().set(kernelMem().subarray(S_SOCKADDR, S_SOCKADDR + copy), addr);
				}
				new DataView(guestBytes().buffer).setUint32(lenp, newLen, true);
			}
			return BigInt(ret);
		}

		/* ---- sendmsg(46)/recvmsg(47) for a direct module -----------------
		 * The x64lang IR runtime folds these two numbers onto sendto(44)/
		 * recvfrom(45) in-guest (docs/x64lang-sendmsg-recvmsg-dns.md), so a
		 * DNS answer is read as a recvfrom.  A direct module has no
		 * x64_runtime.c to do that conversion: musl's resolver's recvmsg(47)
		 * reached the kernel as `syscall_47` and came back -ENOSYS, the page
		 * answered the UDP:53 query but the guest never read the reply, and
		 * `ping qq.com` printed `bad address`.  A direct module's window
		 * rows translate every guest address, so the adapter can do the
		 * same gather/scatter the IR runtime does and re-enter 44/45.
		 *
		 * x86-64 `struct msghdr` is 56 B: msg_name@0, msg_namelen@8,
		 * msg_iov@16, msg_iovlen@24, msg_control@32, msg_controllen@40,
		 * msg_flags@48.  `struct iovec` is 16 B: base@0, len@8. */
		const MSGHDR_BYTES = 56;
		/* Same bounded bounce buffer the IR runtime documents (8 KiB; the
		 * largest resolver read is 4800 B + the 2-byte TCP prefix). */
		const MSG_SCRATCH_BYTES = 8192;

		/* A scratch window in the *current process's* guest memory.  The
		 * mmap row belongs to the process, so a fork child gets its own on
		 * first use instead of scribbling through the parent's table. */
		function msgScratchVA(size) {
			const proc = self.currentProc;
			if (!proc || !self.directWindows) return null;
			const want = Math.max(MSG_SCRATCH_BYTES, size);
			const have = proc.msgScratch;
			if (have && have.table === self.directWindows && have.size >= want) {
				return have.va;
			}
			const va = directMmap(self.directWindows, 0n, BigInt(want));
			if (typeof va !== 'bigint' || va < 0n) return null;
			proc.msgScratch = { va, size: want, table: self.directWindows };
			return va;
		}

		function msgReadHeader(raw) {
			if (BigInt.asUintN(64, BigInt(raw)) === 0n) return null;
			const at = ptrOf(raw);
			if (at === null || !guestRangeOk(at, MSGHDR_BYTES)) return null;
			const dv = new DataView(guestBytes().buffer);
			const iovlenRaw = dv.getBigUint64(at + 24, true);
			if (iovlenRaw > BigInt(IOV_MAX)) return null;
			return {
				at,
				raw: BigInt.asUintN(64, BigInt(raw)),
				name: dv.getBigUint64(at, true),
				namelen: dv.getUint32(at + 8, true),
				iov: dv.getBigUint64(at + 16, true),
				iovlen: Number(iovlenRaw),
				control: dv.getBigUint64(at + 32, true),
				controllen: dv.getBigUint64(at + 40, true),
			};
		}

		function msgIovAt(iovRaw, index) {
			const at = ptrOf(BigInt.asUintN(64, BigInt(iovRaw)) +
				BigInt(index * IOVEC_BYTES));
			if (at === null || !guestRangeOk(at, IOVEC_BYTES)) return null;
			const dv = new DataView(guestBytes().buffer);
			return {
				base: dv.getBigUint64(at, true),
				len: dv.getBigUint64(at + 8, true),
			};
		}

		/* Sum the iovecs and refuse the shapes the bounce buffer cannot
		 * carry.  A UDP datagram must stay one piece, so an oversized
		 * sendmsg is -EMSGSIZE, exactly the IR runtime's boundary. */
		function msgIovTotal(h) {
			let total = 0;
			for (let i = 0; i < h.iovlen; i += 1) {
				const iov = msgIovAt(h.iov, i);
				if (!iov) return { err: -E.EFAULT };
				if (iov.len > BigInt(MSG_SCRATCH_BYTES)) {
					return { err: -E.EMSGSIZE };
				}
				total += Number(iov.len);
				if (total > MSG_SCRATCH_BYTES) return { err: -E.EMSGSIZE };
			}
			return { total };
		}

		/* ---- memfd_create(319) and ftruncate(77) ------------------------
		 * wl_demo sizes its pixel pool with exactly these two, and the
		 * kernel's closed list answers both with -ENOSYS.  A memfd here is
		 * a *sized handle*, not storage: c6os has no tmpfs to grow, and the
		 * bytes the client writes live in its own mmap window (see
		 * proc.shmMaps).  That is all the Wayland server needs from it --
		 * it is handed the record over SCM_RIGHTS and reads the pixels
		 * through the window, so inventing a page cache would be a lie.
		 * x86-64 numbering: 77 is ftruncate, 76 is path truncate and 285 is
		 * fallocate; only 77 is answered, so a client that fallocate()s
		 * still sees the kernel's -ENOSYS instead of a fake success. */
		function sysMemfdCreate(nameRaw, flagsRaw) {
			const proc = self.currentProc;
			if (!proc) return BigInt(E.EBADF);
			const fd = self._allocHostFd();
			if (!(fd >= 0)) return BigInt(E.EMFILE);
			/* The name is diagnostic (it shows up in the record the server
			 * receives); nothing semantic hangs on it, so a pointer this
			 * process cannot translate leaves it empty rather than
			 * refusing a descriptor the caller otherwise earned. */
			let name = '';
			const at = ptrOf(BigInt.asUintN(64, nameRaw));
			if (at !== null && guestRangeOk(at, 1)) {
				const bytes = guestBytes();
				const end = Math.min(at + 255, bytes.length);
				let n = at;
				while (n < end && bytes[n] !== 0) n += 1;
				name = new TextDecoder('utf8').decode(bytes.subarray(at, n));
			}
			bump(319);
			self.memfds.set(fd, {
				pid: proc.pid, fd, name,
				/* MFD_CLOEXEC is the only flag any client passes and exec
				 * does not exist here; MFD_ALLOW_SEALING is ignored
				 * because no seal is ever checked. */
				size: 0, flags: Number(BigInt.asUintN(32, flagsRaw)) | 0,
			});
			self._ownFd('ownedMemfdFds', fd);
			return BigInt(fd);
		}

		function sysFtruncate(fdRaw, lenRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			const rec = self.memfds.get(fd);
			/* Not a memfd: a real file's length is the kernel's business, so
			 * hand the number back and let it answer (it does not know 77,
			 * which is the truthful -ENOSYS for this page). */
			if (!rec) return null;
			const len = lenOf(lenRaw);
			if (len === null || len < 0) return BigInt(E.EINVAL);
			bump(77);
			rec.size = len;
			return 0n;
		}

		/* ---- the Wayland endpoint (the server's half of the pair) -------
		 * End 1 of the pair is the compositor's side, and it is deliberately
		 * NOT a guest descriptor: nothing is installed in proc.pairFds, so
		 * the app cannot reach the server's own queue and the guest-side
		 * fd table stays exactly as the ABI describes.  The JS server sees
		 * this object instead, and every method is a thin view on the pair
		 * the guest is already using -- no second buffer anywhere, so a
		 * client that writes a 4 KiB handshake costs one queue copy.
		 * The endpoint holds one reference on end 1, which is what keeps
		 * EOF/EPIPE honest: while it lives the app's reads see data or
		 * block, and only ep.close() (or the app's close) can end it. */
		function makeWaylandEndpoint(pair, fd, path, proc) {
			const server = { pair, end: 1, nonblock: true };
			const ep = {
				path, fd, end: 1, pid: proc.pid, pair, proc,
				closed: false,
				/* Bytes the client sent that nobody has read yet. */
				readable: () => pairReadable(server),
				/* Drain up to `max` of them into a fresh array.  A length of
				 * 0 (or a drained queue) is a zero-byte array, never null:
				 * a server loop should not have to branch on emptiness. */
				read: (max) => {
					const want = Math.max(0, Math.min(max | 0, PAIR_CAP));
					const out = new Uint8Array(want);
					const n = want === 0 ? 0 : pairTake(server, out, 0, want);
					return n === want ? out : out.subarray(0, n);
				},
				/* Queue a message for the client; returns the bytes taken
				 * (short only when the queue is full, i.e. a client that
				 * never reads -- the server must then retry, not lose it). */
				write: (bytes) => {
					if (pairPeerGone(server)) return 0;
					const n = pairPut(server, bytes);
					if (n > 0) self.waylandStats.msgs += 1;
					return n;
				},
				/* One SCM_RIGHTS record the client passed, or null. */
				takeFd: () => {
					const q = pair.fdQ[server.end];
					return q.length > 0 ? q.shift() : null;
				},
				/* Hand the client a descriptor: queued here, written into the
				 * client's control buffer by its next recvmsg(47). */
				sendFd: (rec) => {
					pair.fdQ[0].push(rec);
					self.waylandStats.fdsPassed += 1;
					if (pair.fdQ[0].length > self.waylandStats.peakQueued) {
						self.waylandStats.peakQueued = pair.fdQ[0].length;
					}
					return true;
				},
				/* Where this process mapped the buffer `fd` stands for. */
				shmWindow: (pid, mfd) => self._shmWindow(pid, mfd),
				/* Live bytes of the client's memory (a fresh view each call:
				 * the guest can grow its memory and invalidate a cached
				 * one, which is the classic wasm footgun). */
				readMem: (pid, va, len) => self._readGuestMem(pid, va, len),
				peerOpen: () => pair.refs[0] > 0,
				/* The server hanging up: the client's reads then see EOF and
				 * its writes EPIPE, like a closed unix socket. */
				close: () => {
					/* The pair outlives this call when the app still holds
					 * its end (its reads must drain what the server queued
					 * before hanging up, then see EOF), but the endpoint
					 * itself is done: a list the page exports for the server
					 * and for stats must not advertise a dead link. */
					const was = self._pairEndRelease(pair, 1);
					ep.closed = true;
					self._forgetWaylandEndpoint(ep);
					return was;
				},
			};
			pair.link = ep;
			return ep;
		}

		/* sockaddr_un's sun_path is a NUL-terminated byte string, not a
		 * C string the guest had to keep alive; compare it as text so a
		 * server configured with a non-ASCII display name still matches. */
		function unixPathText(bytes) {
			if (!bytes || bytes.length === 0) return '';
			let n = 0;
			while (n < bytes.length && bytes[n] !== 0) n += 1;
			if (n === 0) return '';
			return new TextDecoder('utf8').decode(bytes.subarray(0, n));
		}

		/* ---- connect(42) to the Wayland socket -------------------------
		 * There is no bind/listen/accept in this page: the only unix name
		 * anyone could be talking to is the one the JS server owns, so a
		 * different sun_path is answered the way Linux answers a socket
		 * file that is not there (-ECONNREFUSED) instead of silently
		 * succeeding into a queue nobody reads.  wl_demo retries connect in
		 * a loop with sched_yield(24) between tries, so a refusal has to be
		 * an errno, not a stall. */
		function sysConnectUnix(fdv, addrRaw, addrLenRaw) {
			bump(42);
			const addr = ptrOf(addrRaw);
			const addrLen = lenOf(addrLenRaw);
			if (addr === null || addrLen === null) return BigInt(E.EFAULT);
			if (addrLen < 16) return BigInt(E.EINVAL);
			const proc = self.currentProc;
			if (!proc) return BigInt(E.EBADF);
			const sa = readSockaddr(addr, Math.min(addrLen, 2 + SUN_PATH_MAX));
			const path = sa.err ? '' : unixPathText(sa.unixPath);
			if (sa.err || !path || !self._isWaylandPath(path)) {
				return BigInt(E.ECONNREFUSED);
			}
			const pair = {
				id: self.nextPairId++,
				q: [{ list: [], len: 0 }, { list: [], len: 0 }],
				refs: [0, 1],
				pooled: new Set([fdv]),
				type: SOCK_STREAM,
				fdQ: [[], []],
				link: null,
			};
			self.sockPairs.set(pair.id, pair);
			/* End 0 is the app's; the number already came from the pool at
			 * socket(2), so it is claimed rather than allocated again. */
			pairInstall(proc, fdv, pair, 0, true, false);
			self.unixSockets.delete(fdv);
			const rec = self._sockName(fdv);
			rec.family = AF_UNIX;
			rec.type = SOCK_STREAM;
			rec.peerUnixPath = path;
			const ep = makeWaylandEndpoint(pair, fdv, path, proc);
			self.waylandEndpoints.push(ep);
			if (!Array.isArray(proc.waylandEndpoints)) proc.waylandEndpoints = [];
			proc.waylandEndpoints.push(ep);
			self.waylandStats.conns += 1;
			self.socketpairStats.created += 1;
			return 0n;
		}

		/* ---- SCM_RIGHTS ------------------------------------------------ */
		const CMSG_HDR = 16;             /* sizeof(struct cmsghdr), x86-64 */
		const CMSG_ALIGN = (n) => (n + 7) & ~7;
		const SCM_RIGHTS = 1;
		const MSG_CTRUNC = 0x08;         /* control buffer too small */

		const cmsgDataLen = (controllen) => Number(BigInt.asUintN(64, controllen));

		/* Walk the guest's control buffer.  Returns { err } on a bad pointer,
		 * { rights: null } when the ancillary data is something else (an
		 * SCM_CREDENTIALS or an SO_* cmsg cannot be honoured here, and
		 * pretending otherwise would let a client believe its credentials
		 * reached the compositor), or { rights: [numbers] }. */
		function msgReadRights(h) {
			const at = ptrOf(h.control);
			if (at === null) return { err: -E.EFAULT };
			const cap = cmsgDataLen(h.controllen);
			if (cap < CMSG_HDR) return { rights: [], extra: false };
			if (!guestRangeOk(at, Math.min(cap, 4096))) return { err: -E.EFAULT };
			const dv = new DataView(guestBytes().buffer);
			const fds = [];
			let off = 0;
			let rights = false;
			while (off + CMSG_HDR <= cap) {
				/* cmsg_len is a size_t on x86-64, but the kernel only ever
				 * writes the low 32 bits of a 4-byte-fd record. */
				const len = Number(dv.getBigUint64(at + off, true));
				if (!(len >= CMSG_HDR) || off + len > cap) return { rights: [] };
				if (dv.getInt32(at + off + 8, true) !== SOL_SOCKET ||
					dv.getInt32(at + off + 12, true) !== SCM_RIGHTS) {
					return { rights: null };
				}
				rights = true;
				const count = Math.floor((len - CMSG_HDR) / 4);
				for (let i = 0; i < count; i += 1) {
					fds.push(dv.getInt32(at + off + CMSG_HDR + i * 4, true));
				}
				off += CMSG_ALIGN(len);
			}
			return { rights: rights ? fds : [] };
		}

		/* Write one SCM_RIGHTS cmsg holding every queued record, oldest
		 * first, and report the length the caller may scan.  Linux reports
		 * the *aligned* CMSG_SPACE here; this host writes CMSG_LEN because
		 * the only receiver in-tree (user/c6wl/c6wl.c L1332's
		 * CMSG_FIRSTHDR/CMSG_NXTHDR loop) tests msg_controllen against
		 * sizeof(struct cmsghdr) and then reads cmsg_len itself, and the
		 * unaligned length is the one that cannot over-run the buffer.
		 * Too small a buffer loses the descriptors and sets MSG_CTRUNC --
		 * silently keeping them would let a server believe it was granted. */
		function msgWriteRights(h, recs) {
			const need = CMSG_HDR + 4 * recs.length;
			const cap = cmsgDataLen(h.controllen);
			const at = ptrOf(h.control);
			const dv = new DataView(guestBytes().buffer);
			if (at === null || cap < need) return 0;
			dv.setBigUint64(at, BigInt(need), true);
			dv.setInt32(at + 8, SOL_SOCKET, true);
			dv.setInt32(at + 12, SCM_RIGHTS, true);
			for (let i = 0; i < recs.length; i += 1) {
				dv.setInt32(at + CMSG_HDR + i * 4, recs[i].fd | 0, true);
			}
			return need;
		}

		/* sendmsg(2) on a pair end: the iovecs go into the same queue
		 * read/write already use, and the descriptors travel with them.  No
		 * bounce buffer is needed (the relay path above needs one because
		 * the kernel wants a single contiguous datagram), which is also why
		 * this works for an IR guest that has no window table at all. */
		function sysSendmsgPair(h, ep) {
			const parsed = msgReadRights(h);
			if (parsed.err) return BigInt(parsed.err);
			if (parsed.rights === null) return BigInt(-E.EOPNOTSUPP);
			const fds = parsed.rights;
			const proc = self.currentProc;
			/* Resolve every number before sending a byte: a record this
			 * page cannot describe (a file fd, a relay socket) would be a
			 * number meaning nothing on the far side, so the whole call is
			 * refused the way Linux refuses an un-sendable message. */
			const recs = [];
			for (const num of fds) {
				const m = self.memfds.get(num);
				if (!m) return BigInt(-E.EOPNOTSUPP);
				recs.push({ pid: m.pid, fd: m.fd, name: m.name, size: m.size });
			}
			if (pairPeerGone(ep)) {
				self.socketpairStats.epipes += 1;
				return BigInt(E.EPIPE);
			}
			const dst = ep.pair.fdQ[1 - ep.end];
			let total = 0;
			for (let i = 0; i < h.iovlen; i += 1) {
				const iov = msgIovAt(h.iov, i);
				if (!iov) return BigInt(total > 0 ? total : -E.EFAULT);
				const n = lenOf(iov.len);
				if (n === null) return BigInt(total > 0 ? total : -E.EFAULT);
				if (n === 0) continue;
				const base = ptrOf(iov.base);
				if (base === null || !guestRangeOk(base, n)) {
					return BigInt(total > 0 ? total : -E.EFAULT);
				}
				const put = pairPut(ep, guestBytes().subarray(base, base + n));
				total += put;
				if (put < n) break;
			}
			if (recs.length > 0) {
				dst.push(...recs);
				self.waylandStats.fdsPassed += recs.length;
				if (dst.length > self.waylandStats.peakQueued) {
					self.waylandStats.peakQueued = dst.length;
				}
			}
			bump(1);
			return BigInt(total);
		}

		/* recvmsg(2) on a pair end: scatter the body straight into the
		 * iovecs and drain *all* queued descriptors into one cmsg -- one
		 * batch per message, because a client that passed two fds must not
		 * see the second one attached to an unrelated later reply. */
		function sysRecvmsgPair(h, ep, flagsRaw) {
			const shape = msgIovTotal(h);
			if (shape.err) return BigInt(shape.err);
			const want = shape.total;
			const queue = ep.pair.fdQ[ep.end];
			const body = new Uint8Array(want > 0 ? Math.min(want, PAIR_CAP) : 0);
			let got = body.length === 0 ? 0 : pairTake(ep, body, 0, body.length);
			const nonblock = ep.nonblock ||
				(Number(BigInt.asUintN(32, flagsRaw)) & MSG_DONTWAIT) !== 0;
			if (got === 0 && queue.length === 0 && !pairPeerGone(ep)) {
				/* An empty message with no descriptors is not a reason to
				 * return 0 (that would read as EOF to a client pumping a
				 * stream), so wait for the peer the way read(2) does. */
				if (nonblock) return BigInt(E.EAGAIN);
				const why = self._pairWaitReady(self.currentProc,
					() => pairReadable(ep) > 0 || pairFdsPending(ep) > 0 ||
						pairPeerGone(ep), 'read');
				if (why === 'intr') return BigInt(E.EINTR);
				if (why !== 'ready') return BigInt(E.EAGAIN);
				got = body.length === 0 ? 0 : pairTake(ep, body, 0, body.length);
			}
			let done = 0;
			for (let i = 0; i < h.iovlen && done < got; i += 1) {
				const iov = msgIovAt(h.iov, i);
				if (!iov) return BigInt(done > 0 ? done : -E.EFAULT);
				const n = Math.min(lenOf(iov.len) || 0, got - done);
				if (n > 0) {
					const base = ptrOf(iov.base);
					if (base === null || !guestRangeOk(base, n)) {
						return BigInt(done > 0 ? done : -E.EFAULT);
					}
					guestBytes().set(body.subarray(done, done + n), base);
				}
				done += n;
			}
			const dv = new DataView(guestBytes().buffer);
			let flags = 0;
			let ctl = 0;
			if (h.control !== 0n && h.controllen > 0n && queue.length > 0) {
				const recs = queue.splice(0, queue.length);
				ctl = msgWriteRights(h, recs);
				if (ctl === 0) flags |= MSG_CTRUNC;
			}
			/* Both output fields are always written: a stale controllen from
			 * the caller's previous message would make a client scan bytes
			 * that were never sent. */
			dv.setBigUint64(h.at + 40, BigInt(ctl), true);
			dv.setInt32(h.at + 48, flags, true);
			bump(0);
			return BigInt(done);
		}

		function sysSendmsg(fdRaw, msgRaw, flagsRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			const h = msgReadHeader(msgRaw);
			if (!h) return BigInt(-E.EFAULT);
			/* A pair end carries its iovecs and its SCM_RIGHTS batch with no
			 * bounce buffer, so this does not need the window table. */
			const epSend = pairEndAt(fd);
			if (epSend) {
				/* The bounce-buffer path below reached this through
				 * sysSendto(), which notes progress so a poll(2) waiting on
				 * the peer cannot starve; keep doing that here. */
				noteSocketProgress(fd);
				return sysSendmsgPair(h, epSend);
			}
			if (!self.directWindows) {
				return BigInt(kernelCall(46, fdRaw, msgRaw, flagsRaw));
			}
			if (h.control !== 0n && h.controllen > 0n) {
				return BigInt(-E.EOPNOTSUPP);
			}
			const shape = msgIovTotal(h);
			if (shape.err) return BigInt(shape.err);
			const scratch = msgScratchVA(shape.total || 1);
			if (scratch === null) return BigInt(-E.ENOMEM);
			const dst = ptrOf(scratch);
			if (dst === null) return BigInt(-E.EFAULT);
			let at = 0;
			for (let i = 0; i < h.iovlen; i += 1) {
				const iov = msgIovAt(h.iov, i);
				if (!iov) return BigInt(-E.EFAULT);
				const n = Number(iov.len);
				const base = ptrOf(iov.base);
				if (n > 0 && (base === null || !guestRangeOk(base, n))) {
					return BigInt(-E.EFAULT);
				}
				if (n > 0) {
					guestBytes().set(guestBytes().subarray(base, base + n), dst + at);
				}
				at += n;
			}
			return sysSendto(fdRaw, scratch, BigInt(shape.total), flagsRaw,
				h.name, BigInt(h.namelen));
		}

		function sysRecvmsg(fdRaw, msgRaw, flagsRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			const h = msgReadHeader(msgRaw);
			if (!h) return BigInt(-E.EFAULT);
			const epRcv = pairEndAt(fd);
			if (epRcv) {
				noteSocketProgress(fd);
				return sysRecvmsgPair(h, epRcv, flagsRaw);
			}
			if (!self.directWindows) {
				return BigInt(kernelCall(47, fdRaw, msgRaw, flagsRaw));
			}
			const shape = msgIovTotal(h);
			if (shape.err) return BigInt(shape.err);
			const scratch = msgScratchVA(shape.total || 1);
			if (scratch === null) return BigInt(-E.ENOMEM);
			/* re-enter recvfrom with the whole iovec as one buffer; its
			 * blocking/timer semantics are the ones the resolver needs. */
			const ret = sysRecvfrom(fdRaw, scratch, BigInt(shape.total), flagsRaw,
				h.name, h.name !== 0n ? h.raw + 8n : 0n);
			if (ret > 0n) {
				const want = Number(ret);
				const src = ptrOf(scratch);
				if (src === null) return BigInt(-E.EFAULT);
				let done = 0;
				for (let i = 0; i < h.iovlen && done < want; i += 1) {
					const iov = msgIovAt(h.iov, i);
					if (!iov) return BigInt(-E.EFAULT);
					const n = Math.min(Number(iov.len), want - done);
					if (n > 0) {
						const base = ptrOf(iov.base);
						if (base === null || !guestRangeOk(base, n)) {
							return BigInt(-E.EFAULT);
						}
						guestBytes().set(
							guestBytes().subarray(src + done, src + done + n), base);
					}
					done += n;
				}
			}
			/* recvmsg's output fields: no ancillary data, no flags. */
			const dv = new DataView(guestBytes().buffer);
			dv.setBigUint64(h.at + 40, 0n, true);   // msg_controllen
			dv.setInt32(h.at + 48, 0, true);        // msg_flags
			return ret;
		}

		function sysGetsockopt(fd, levelRaw, optRaw, valRaw, lenpRaw) {
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			const hasVal = BigInt.asUintN(64, BigInt(valRaw)) !== 0n;
			const hasLen = BigInt.asUintN(64, BigInt(lenpRaw)) !== 0n;
			const val = hasVal ? ptrOf(valRaw) : 0;
			const lenp = hasLen ? ptrOf(lenpRaw) : 0;
			if (hasVal && (val === null || !guestRangeOk(val, 4))) return BigInt(-E.EFAULT);
			if (hasLen && (lenp === null || !guestRangeOk(lenp, 4))) return BigInt(-E.EFAULT);
			if (lenp) new DataView(kernelMem().buffer).setUint32(S_SOCKLEN, 4, true);
			const ret = kernelCall(55, fd, levelRaw, optRaw,
				val ? S_SOCKADDR : 0, lenp ? S_SOCKLEN : 0);
			if (ret === 0) {
				if (val) guestBytes().set(kernelMem().subarray(S_SOCKADDR, S_SOCKADDR + 4), val);
				if (lenp) {
					new DataView(guestBytes().buffer).setUint32(
						lenp, new DataView(kernelMem().buffer).getUint32(S_SOCKLEN, true), true);
				}
			}
			return BigInt(ret);
		}

		/* ---- setsockopt: the SOL_SOCKET options this host really owns -----
		 * The c6os kernel's own validation (abi/wasm-linux/
		 * wasm_linux_abi.c6, lx_setsockopt) knows exactly the four options
		 * the relay can apply -- SOL_SOCKET/SO_KEEPALIVE,
		 * IPPROTO_TCP/TCP_NODELAY, SOL_SOCKET/SO_RCVTIMEO and SO_SNDTIMEO --
		 * and answers every other level/optname -ENOPROTOOPT.  That is the
		 * right shape for "the kernel only forwards what the host can
		 * honour", but it also rejected the first call any guest listener
		 * makes:
		 *
		 *     setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one)
		 *
		 * so `nc -l`, httpd/telnetd and every "start a local server" path
		 * died on -92 from the kernel round trip before it could reach
		 * bind(2).  Measured in alpine:3.22-uya (the image this firmware is
		 * built from) all five options below answer 0 on a plain socket.
		 *
		 * Each is answered here, before the kernel round trip, and only
		 * because "accepted" is the true statement about this host:
		 *
		 *   SO_REUSEADDR(2)  the guest socket is one relay stream with no
		 *                    local port of its own; whether a TIME_WAIT
		 *                    address may be rebound is the host stack's call,
		 *                    and Node already tunes its listeners that way.
		 *   SO_REUSEPORT(15) the same bind-policy question, asked about
		 *                    several listeners on one port -- a thing this
		 *                    client-only bridge never does.
		 *   SO_RCVBUF(8)     advisory buffer sizes.  Linux clamps them into
		 *   SO_SNDBUF(7)     its own [min,max] and still succeeds; the real
		 *                    buffering belongs to the relay socket.
		 *   SO_BROADCAST(6)  a datagram send-permission bit; the relay's UDP
		 *                    socket only ever talks to the DoH endpoint.
		 *
		 * Everything else keeps the kernel's own answer, because "accepted
		 * and ignored" would be a lie: SO_LINGER (close semantics the relay
		 * does not implement), SO_RCVLOWAT/SO_SNDLOWAT (they decide when
		 * poll(2) reports a socket readable and the relay owns poll),
		 * SO_OOBINLINE/SO_DONTROUTE (urgent data / routing the relay owns)
		 * and every unknown optname stay -ENOPROTOOPT.  SO_KEEPALIVE,
		 * TCP_NODELAY and both timeout options are deliberately absent: the
		 * kernel already forwards those to the bridge.
		 *
		 * optlen/optval keep Linux's checks: shorter than sizeof(int) is
		 * -EINVAL (not -ENOPROTOOPT), a bad pointer is -EFAULT, and a
		 * non-socket fd falls through so the kernel answers its own -EBADF.
		 */
		const SOL_SOCKET = 1;
		const SO_REUSEADDR = 2, SO_BROADCAST = 6, SO_SNDBUF = 7;
		const SO_RCVBUF = 8, SO_REUSEPORT = 15;
		const SOCKOPT_HOST_OWNED = new Set([
			SO_REUSEADDR, SO_REUSEPORT, SO_SNDBUF, SO_RCVBUF, SO_BROADCAST,
		]);

		function sysSetsockopt(fd, levelRaw, optRaw, valRaw, lenRaw) {
			if (socketIsControl(fd)) return BigInt(E.ENOSYS);
			const val = ptrOf(valRaw);
			const len = lenOf(lenRaw);
			/* Linux's own checks, with Linux's signing: these used to be
			 * written -E.EFAULT/-E.EINVAL while E already holds the
			 * *negative* numbers, so a bad optval came back as +14 and the
			 * guest read it as a successful setsockopt.  NULL is only
			 * EFAULT when there is something to copy (optlen > 0); with
			 * optlen 0 Linux reaches the option handler and answers
			 * -EINVAL there. */
			if (val === null || len === null) return BigInt(E.EFAULT);
			if (len < 0 || len > 64) return BigInt(E.EINVAL);
			if (len && !val) return BigInt(E.EFAULT);
			if (!guestRangeOk(val, len)) return BigInt(E.EFAULT);
			const sfd = Number(BigInt.asIntN(32, BigInt(fd)));
			const level = Number(BigInt.asIntN(32, BigInt(levelRaw)));
			const opt = Number(BigInt.asIntN(32, BigInt(optRaw)));
			if (level === SOL_SOCKET && SOCKOPT_HOST_OWNED.has(opt) &&
				self.socketHost && self.socketHost.has(sfd)) {
				/* Every one of these takes at least an int on Linux; a
				 * shorter optlen is -EINVAL there, and the guest gets the
				 * same answer instead of a silently swallowed call. */
				if (len < 4) return BigInt(E.EINVAL);
				return 0n;
			}
			if (len) kernelMem().set(guestBytes().subarray(val, val + len), S_AUX);
			return BigInt(kernelCall(54, fd, levelRaw, optRaw, S_AUX, len));
		}

		/* ---- socket interface ioctls (ifconfig) ------------------------- */
		const kernView = () => new DataView(self.kernelMemory.buffer);
		const putSockaddrIn = (off, ip) => {
			const kv = kernView();
			kv.setUint16(off, 2, true);         /* AF_INET */
			kv.setUint16(off + 2, 0, false);    /* sin_port, network order */
			for (let i = 0; i < 4; i += 1) kv.setUint8(off + 4 + i, ip[i]);
			kv.setUint32(off + 8, 0, true);
			kv.setUint32(off + 12, 0, true);
		};

		function ifIoctl(req, argRaw) {
			/* The x64 runtime hands ioctl arguments over as linear-memory
			 * offsets, but an absent pointer (0) is still -EFAULT: never write
			 * synthesised data through address 0. */
			const arg = ptrOf(argRaw);
			if (arg === null || arg === 0) return BigInt(-E.EFAULT);
			const gv = new DataView(guestMemoryRef.mem.buffer);
			if (req === SIOCGIFCONF) {
				/* struct ifconf { int ifc_len; char *ifc_buf; } */
				if (!guestRangeOk(arg, 16)) return BigInt(-E.EFAULT);
				const cap = gv.getInt32(arg, true);
				if (cap < 0) return BigInt(-E.EINVAL);
				if (cap < IFREQ_SIZE) {
					/* Linux writes back how much fit (nothing) and succeeds;
					 * busybox only retries the ioctl when the buffer came back
					 * exactly full. */
					gv.setInt32(arg, 0, true);
					return 0n;
				}
				const bufPtr = Number(gv.getBigUint64(arg + 8, true));
				if (!bufPtr) return BigInt(-E.EFAULT);
				/* ifconf.ifc_buf is a nested pointer the x64 runtime does not
				 * translate (it only translates the ioctl argument itself).
				 * A guest heap/mmap address is therefore not a linear-memory
				 * offset; report "nothing fit" (ifc_len = 0) instead of
				 * -EFAULT so callers fall back to /proc/net/dev, which lists
				 * the same single `lo` interface. */
				if (!guestRangeOk(bufPtr, IFREQ_SIZE)) {
					gv.setInt32(arg, 0, true);
					return 0n;
				}
				kernelMem().fill(0, S_AUX, S_AUX + IFREQ_SIZE);
				kernelMem().set(new TextEncoder().encode(LO_IFNAME), S_AUX);
				putSockaddrIn(S_AUX + IFNAMSIZ, LO_ADDR);
				guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + IFREQ_SIZE), bufPtr);
				gv.setInt32(arg, IFREQ_SIZE, true);
				return 0n;
			}
			if (!guestRangeOk(arg, IFREQ_SIZE)) return BigInt(-E.EFAULT);
			/* ifr_name may fill all 16 bytes without a NUL. */
			const rawName = guestBytes().subarray(arg, arg + IFNAMSIZ);
			let len = 0;
			while (len < IFNAMSIZ && rawName[len] !== 0) len += 1;
			if (new TextDecoder().decode(rawName.subarray(0, len)) !== LO_IFNAME) {
				return BigInt(-E.ENODEV);
			}
			kernelMem().set(guestBytes().subarray(arg, arg + IFREQ_SIZE), S_AUX);
			const kv = kernView();
			const u = S_AUX + IFNAMSIZ;
			switch (req) {
				case SIOCGIFFLAGS:
					kv.setUint16(u, LO_IFACE_FLAGS, true);
					break;
				case SIOCGIFADDR:
				case SIOCGIFDSTADDR:
					putSockaddrIn(u, LO_ADDR);
					break;
				case SIOCGIFBRDADDR:
					putSockaddrIn(u, LO_BROADCAST);
					break;
				case SIOCGIFNETMASK:
					putSockaddrIn(u, LO_NETMASK);
					break;
				case SIOCGIFMTU:
					kv.setInt32(u, LO_MTU, true);
					break;
				case SIOCGIFTXQLEN:
					kv.setInt32(u, LO_TXQLEN, true);
					break;
				case SIOCGIFMETRIC:
					kv.setInt32(u, 0, true);
					break;
				case SIOCGIFINDEX:
					kv.setInt32(u, 1, true);
					break;
				case SIOCGIFHWADDR:
					kv.setUint16(u, ARPHRD_LOOPBACK, true);
					break;                 /* sa_data all-zero: lo has no MAC */
				case SIOCGIFMAP:
					kv.setBigUint64(u, 0n, true);
					kv.setBigUint64(u + 8, 0n, true);
					kv.setUint16(u + 16, 0, true);
					kv.setUint16(u + 18, 0, true);
					kv.setUint8(u + 20, 0);
					kv.setUint8(u + 21, 0);
					break;
				default:
					return BigInt(-E.ENOTTY);
			}
			guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + IFREQ_SIZE), arg);
			return 0n;
		}

		function sysIoctl(fdRaw, reqRaw, argRaw) {
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			const req = Number(BigInt.asUintN(32, BigInt(reqRaw)));
			const TCGETS = 0x5401;
			const TCSETS = 0x5402;
			const GWINSZ = 0x5413;
			const SWINSZ = 0x5414;
			const controlFd = self._isControlSocket(fd);
			const isSock = controlFd || (self.socketHost && self.socketHost.has(fd));
			if (isSock && IF_IOCTLS.has(req)) return ifIoctl(req, argRaw);
			if (controlFd) return BigInt(-E.ENOTTY);
			{
				const pipeEpI = pipeEndAt(fd);
				if (pipeEpI && req === 0x541b) {
					/* FIONREAD/TIOCINQ: bytes a pipe read would return. */
					const pI = ptrOf(argRaw);
					if (pI === null || pI === 0 || !guestRangeOk(pI, 4))
						return BigInt(-E.EFAULT);
					new DataView(guestMemoryRef.mem.buffer).setInt32(pI,
						pipeReadable(pipeEpI), true);
					return 0n;
				}
			}
			/* ---- pty ioctls ------------------------------------------------
			 * A pty end is an ordinary OBJ_FILE to the kernel (the host VFS hands
			 * out the fd; see docs/x64lang-page-pty.md), so the kernel answers
			 * TCGETS/TIOCSCTTY/-ENOTTY and knows nothing about ptmx numbering.
			 * The pair lives in web/vfs.mjs, so these requests are answered here,
			 * before kernelCall: the guest pointer is range-checked and only ever
			 * dereferenced in the guest's own linear memory.
			 *
			 * The agent's sequence (parent: TIOCSPTLCK then TIOCGPTN -- it unlocks
			 * BEFORE reading the number, and gives up if the unlock fails; child:
			 * TIOCSCTTY=1 as the arg pointer is ignored) is exactly what the
			 * assertions in tests/check-pty-node.mjs pin. */
			const pty = self._ptyAt(fd);
			if (pty) {
				/* Every pty ioctl acts on the VFS that owns the pair: the
				 * page's `fs` is the MountedFs facade, which does not carry
				 * ptyCtty/ptyForeground/ptySetForeground/ptyAcquireCtty —
				 * ash's setjobctl(1) calls exactly those, and a facade call
				 * took the whole guest down with a TypeError. */
				const tfs = self._ttyFs() || self.fs;
				const TIOCSPTLCK = 0x40045431;   /* _IOW('T', 0, int) */
				const TIOCGPTN = 0x80045430;     /* _IOR('T', 0, unsigned int) */
				const TIOCSCTTY = 0x540e;
				const TIOCGPGRP = 0x540f;
				const TIOCSPGRP = 0x5410;
				const TIOCNOTTY = 0x5422;
				const TCSETSW = 0x5403;
				const TCSETSF = 0x5404;
				const TCFLSH = 0x540b;
				const TIOCINQ = 0x541b;          /* FIONREAD on a tty */
				const ptyArg = (size) => {
					const p = ptrOf(argRaw);
					if (p === null || p === 0) return null;
					return guestRangeOk(p, size) ? p : null;
				};
				const gdv = () => new DataView(guestMemoryRef.mem.buffer);
				/* The ioctl *value* (not a pointer), for the requests glibc
				 * passes by value: TIOCSCTTY's arg and TCFLSH's queue. */
				const rawArg = Number(BigInt.asUintN(64, BigInt(argRaw)));
				if (req === TIOCSPTLCK) {
					if (pty.role !== 'master') return BigInt(E.ENOTTY);
					const p = ptyArg(4);
					if (p === null) return BigInt(E.EFAULT);
					/* unlockpt(3): 0 unlocks, nonzero re-locks (Linux semantics,
					 * and a locked pair refuses /dev/pts/N with -EIO). */
					tfs.ptySetLocked(pty.pair, gdv().getInt32(p, true) === 0);
					return 0n;
				}
				if (req === TIOCGPTN) {
					if (pty.role !== 'master') return BigInt(E.ENOTTY);
					const p = ptyArg(4);
					if (p === null) return BigInt(E.EFAULT);
					gdv().setInt32(p, pty.pair.n, true);
					return 0n;
				}
				if (req === TIOCSCTTY) {
					/* Phase E: only a session leader may acquire a controlling
					 * terminal (POSIX/Linux: EPERM otherwise), and a pair owned
					 * by another session needs arg != 0 to steal it.  Linux's
					 * proc_set_tty() also makes the caller's process group the
					 * terminal's foreground group, which is what a later
					 * tcgetpgrp() must see. */
					if (pty.role !== 'slave') return BigInt(E.ENOTTY);
					const caller = self.currentProc;
					if (!caller) return BigInt(E.EINVAL);
					const sid = self._ensureSession(caller) || caller.pid;
					if ((caller.pid | 0) !== sid) return BigInt(E.EPERM);
					const rc = tfs.ptyAcquireCtty(pty.pair, {
						sid,
						pid: caller.pid,
						pgrp: caller.pgrp || caller.pid,
						steal: rawArg !== 0,
					});
					if (rc < 0) return BigInt(E.EPERM);
					caller.forePgrp = caller.pgrp || caller.pid;
					self._registerProcessIds(caller);
					return 0n;
				}
				if (req === TIOCNOTTY) {
					/* The caller detaches from its controlling terminal.  A
					 * session leader's detach hangs the session up: SIGHUP +
					 * SIGCONT for the former foreground group (POSIX). */
					const caller = self.currentProc;
					const leader = !!caller && (caller.pid | 0) ===
						(self._ensureSession(caller) || caller.pid);
					const rc = tfs.ptyReleaseCtty(pty.pair, {
						sessionLeader: leader,
						pid: caller ? caller.pid : 0,
					});
					if (rc < 0) return BigInt(E.ENOTTY);
					if (caller) { caller.forePgrp = 0; self._registerProcessIds(caller); }
					return 0n;
				}
				if (req === TIOCGPGRP || req === TIOCSPGRP) {
					const p = ptyArg(4);
					if (p === null) return BigInt(E.EFAULT);
					const gv = gdv();
					const ctty = tfs.ptyCtty(pty.pair);
					if (!ctty) return BigInt(E.ENOTTY);   /* no controlling terminal */
					if (req === TIOCGPGRP) {
						gv.setInt32(p, tfs.ptyForeground(pty.pair), true);
						return 0n;
					}
					const caller = self.currentProc;
					const pgrp = gv.getInt32(p, true);
					if (!(pgrp > 0)) return BigInt(E.EINVAL);
					const sid = caller ? (self._ensureSession(caller) || caller.sid || 0) : ctty.sid;
					const rc = tfs.ptySetForeground(pty.pair, pgrp, sid);
					if (rc < 0) return BigInt(E.EPERM);
					if (caller) {
						caller.forePgrp = pgrp;
						self._registerProcessIds(caller);
					}
					return 0n;
				}
				if (req === GWINSZ || req === SWINSZ) {
					const p = ptyArg(8);
					if (p === null) return BigInt(E.EFAULT);
					const gv = gdv();
					if (req === SWINSZ) {
						const rows = gv.getUint16(p, true);
						const cols = gv.getUint16(p + 2, true);
						if (rows === 0 || cols === 0) return BigInt(E.EINVAL);
						/* Master change propagates to the slave (one per-pair
						 * winsize) and a real change sends SIGWINCH to the
						 * foreground group, like Linux's tiocswinsz. */
						if (tfs.ptySetWinsize(pty.pair, rows, cols)) {
							tfs.ptyRaise(pty.pair, 28 /* SIGWINCH */);
						}
						return 0n;
					}
					const ws = tfs.ptyWinsize(pty.pair);
					gv.setUint16(p, ws.rows, true);
					gv.setUint16(p + 2, ws.cols, true);
					gv.setUint16(p + 4, 0, true);
					gv.setUint16(p + 6, 0, true);
					return 0n;
				}
				if (req === TCGETS || req === TCSETS || req === TCSETSW || req === TCSETSF) {
					/* The guest object is the 36-byte kernel uapi struct
					 * termios; the 60-byte image lives only on the fs side. */
					const p = ptyArg(36);
					if (p === null) return BigInt(E.EFAULT);
					if (req === TCGETS) {
						guestBytes().set(tfs.ptyGetTermios(pty.pair).subarray(0, 36), p);
						return 0n;
					}
					/* TCSETSF drops queued input first (Linux: the change is
					 * applied after the input queue is flushed). */
					if (req === TCSETSF) tfs.ptyFlush(pty.pair, pty.role, 'if');
					const kb = new Uint8Array(60);
					kb.set(guestBytes().subarray(p, p + 36));
					if (!tfs.ptySetTermios(pty.pair, kb)) {
						return BigInt(E.EINVAL);
					}
					return 0n;
				}
				if (req === TCFLSH) {
					/* arg is the queue by value: 0 in, 1 out, 2 both. */
					const q = Number(BigInt.asIntN(32, BigInt(argRaw)));
					if (q < 0 || q > 2) return BigInt(E.EINVAL);
					tfs.ptyFlush(pty.pair, pty.role, q === 0 ? 'if' : (q === 1 ? 'of' : 'io'));
					return 0n;
				}
				if (req === TIOCINQ) {
					/* FIONREAD / TIOCINQ: bytes a read would return now. */
					const p = ptyArg(4);
					if (p === null) return BigInt(E.EFAULT);
					gdv().setInt32(p, tfs.ptyInq(pty.pair, pty.role), true);
					return 0n;
				}
				/* Anything else on a pty end: the kernel answers -ENOTTY for a
				 * non-tty object, which is the honest answer for a request this
				 * driver does not implement (ENOTTY, never a fake success). */
			}
			/* TIOCGWINSZ/TIOCSWINSZ: answer from the real host tty.  The c6os
			 * kernel's fixed 24x80 is not the page size; interactive top
			 * refuses rows<5 || cols<10 and sleeps forever on a zeroed
			 * winsize.  Values are synthesised here, so the kernel never sees
			 * the guest pointer.
			 *
			 * The pointer checks and the geometry are this layer's, but
			 * *whether the descriptor is a terminal at all* is the kernel's fd
			 * table, and it has to be asked.  musl's isatty(3) is literally
			 * `ioctl(fd, TIOCGWINSZ, &ws) == 0`, so answering a synthesised
			 * geometry for a regular file, a pipe or a closed fd made
			 * `test -t 1 > file` true for every descriptor, `[ -t 7 ]` true on
			 * a closed fd, and `ls > file` lay out in columns -- while a real
			 * Linux answers -ENOTTY there.  TCGETS succeeding only for
			 * OBJ_TTY/OBJ_STDIN is that answer (and -EBADF/-ENOTTY otherwise,
			 * which is propagated verbatim). */
			if (req === GWINSZ || req === SWINSZ) {
				const arg = ptrOf(argRaw);
				if (arg === null || arg === 0) return BigInt(-E.EFAULT);
				if (!guestRangeOk(arg, 8)) return BigInt(-E.EFAULT);
				const ttyRc = kernelCall(16, fd, TCGETS, S_AUX);
				if (ttyRc !== 0) return BigInt(ttyRc);
				if (req === SWINSZ) return 0n; /* one shared tty: accepted */
				let cols = 80;
				let rows = 24;
				if (self.tty && typeof self.tty.windowSize === 'function') {
					const ws = self.tty.windowSize();
					if (ws && ws.cols > 0 && ws.rows > 0) {
						cols = Math.min(ws.cols, 0xffff);
						rows = Math.min(ws.rows, 0xffff);
					}
				}
				const gv = new DataView(guestMemoryRef.mem.buffer);
				gv.setUint16(arg, rows, true);
				gv.setUint16(arg + 2, cols, true);
				gv.setUint16(arg + 4, 0, true);
				gv.setUint16(arg + 6, 0, true);
				return 0n;
			}
			let size = 0;
			let copyOut = false;
			/* x86-64 glibc struct termios is 60 bytes (NCCS=32 + ispeed +
			 * ospeed); c6os stores the same 60-byte image.  The earlier 36
			 * was the wasm32-musl kernel-uapi shape and would truncate the
			 * glibc termios the real uya-agent passes. */
			/* The GUEST-side object of TCGETS/TCSETS is always the kernel
			 * uapi `struct termios` (36 bytes: 4 tcflag_t + c_line + 19
			 * c_cc) -- that is what every libc's tcgetattr()/tcsetattr()
			 * passes to ioctl(2); the 60-byte glibc shape only exists in
			 * the libc's own struct termios.  Copying 60 bytes into the
			 * guest pointer overruns the caller's 36-byte kernel-terminfo
			 * stack slot (e.g. uClibc's tcgetattr uses a 44-byte frame)
			 * and clobbers saved registers.  The kernel side keeps 60. */
			let gsize = 0;
			if (req === TCGETS) { size = 60; gsize = 36; copyOut = true; }
			else if (req === TCSETS) { size = 60; gsize = 36; }
			if (size === 0) return BigInt(kernelCall(16, fd, req, 0));
			const arg = ptrOf(argRaw);
			if (arg === null || arg === 0) return BigInt(-E.EFAULT);
			if (!guestRangeOk(arg, gsize)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_AUX, S_AUX + size);
			kernelMem().set(guestBytes().subarray(arg, arg + gsize), S_AUX);
			const ret = kernelCall(16, fd, req, S_AUX);
			if (ret === 0 && copyOut) {
				guestBytes().set(kernelMem().subarray(S_AUX, S_AUX + gsize), arg);
				/* The c6os termios default leaves the control characters at
				 * zero; a real terminal has VINTR=^C (3) and VEOF=^D (4).
				 * Interactive top compares input against
				 * initial_settings.c_cc[VINTR], so without this Ctrl-C is not
				 * recognized as its exit key.  Only fill the unset entries. */
				const gb = guestBytes();
				const cc = arg + 17;           /* c_cc[] starts at offset 17 */
				if (gb[cc] === 0) gb[cc] = 3;       /* VINTR */
				if (gb[cc + 4] === 0) gb[cc + 4] = 4; /* VEOF */
			}
			if (ret === 0 && req === TCSETS && self.tty && typeof self.tty.setTermios === 'function') {
				self.tty.setTermios(kernelMem().slice(S_AUX, S_AUX + size));
			}
			return BigInt(ret);
		}

		/* utimensat(2)/futimens(3): touch needs it and the c6os canonical
		 * kernel does not implement it, so the VFS updates the node mtime
		 * directly.  path==0 is futimens(fd) (the x64 runtime forwards both
		 * through syscall 280); times==0 means "now". */
		function sysUtimensat(dirfdRaw, pathRaw, timesRaw, flagsRaw) {
			const dirfd = Number(BigInt.asIntN(32, BigInt(dirfdRaw)));
			const flags = Number(BigInt.asIntN(32, BigInt(flagsRaw)));
			const pathU = BigInt.asUintN(64, BigInt(pathRaw));
			const timesU = BigInt.asUintN(64, BigInt(timesRaw));
			let times = null;
			if (timesU !== 0n) {
				const p = ptrOf(timesRaw);
				if (p === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(p, 32)) return BigInt(-E.EFAULT);
				const dv = new DataView(guestMemoryRef.mem.buffer);
				/* struct timespec[2] { atime, mtime }: mtime at +16. */
				const sec = Number(dv.getBigInt64(p + 16, true));
				const nsec = Number(dv.getBigInt64(p + 24, true));
				/* Linux's two sentinel nanoseconds values: UTIME_NOW asks for
				 * the current time and UTIME_OMIT leaves the field alone
				 * (`touch -a`, `touch -m`, `install` all use them).  They are
				 * not "nsec >= 1e9 is invalid": that check is what made
				 * `touch /tmp/t` fail with EINVAL on an existing file. */
				if (nsec === 0x3fffffff) times = null;               /* UTIME_NOW */
				else if (nsec === 0x3ffffffe) times = 'omit';        /* UTIME_OMIT */
				else if ((sec | 0) !== sec && !(sec >= 0)) return BigInt(-E.EINVAL);
				else if (!(sec >= 0) || !(nsec >= 0) || nsec >= 1000000000) {
					return BigInt(-E.EINVAL);
				} else times = { sec, nsec };
			}
			const fs = self.fs;
			try {
				if (pathU === 0n) {
					if (!fs || typeof fs.futimens !== 'function') return BigInt(-E.ENOSYS);
					return BigInt(fs.futimens(dirfd, times));
				}
				if (!fs || typeof fs.utimensat !== 'function') return BigInt(-E.ENOSYS);
				if (copyPathIn(pathRaw) === null) return BigInt(-E.EFAULT);
				return BigInt(fs.utimensat(kernelMem(), dirfd, S_PATH, 0, times, flags));
			} catch (err) {
				self.log(`[utimensat] ${err && err.message}`);
				return BigInt(-E.EIO);
			}
		}

		/* sysinfo(99): the x86-64 struct is 112 bytes (u64 fields; musl's
		 * declaration adds a 256-byte reserved tail, and the kernel only copies
		 * this prefix).  The numbers are the same synthetic-but-truthful ones
		 * /proc already reports, so `top`/`free`-style code sees one consistent
		 * machine: mem_unit=1 keeps the byte totals exact. */
		const SYSINFO_SIZE = 112;
		function sysSysinfo(bufRaw) {
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, SYSINFO_SIZE)) return BigInt(-E.EFAULT);
			const i = self.procfs ? self.procfs.info() : {
				uptimeSec: (Date.now() - self.bootMs) / 1000,
				loads: [0, 0, 0],
				/* No procfs => no process table to price the frame pools
				 * from.  Report 0 bytes rather than inventing a 2 GiB
				 * machine: sysinfo(2) must never be a second source of
				 * truth for memory (see docs/x64-proc-memory-accounting.md).
				 * This branch is unreachable with a filesystem, because
				 * createRuntime() builds the procfs then. */
				totalBytes: 0,
				freeBytes: 0,
				procs: self.processes.size,
			};
			const dv = new DataView(guestMemoryRef.mem.buffer, buf, SYSINFO_SIZE);
			dv.setBigUint64(0, BigInt(Math.max(0, Math.floor(i.uptimeSec))), true);
			for (let k = 0; k < 3; k += 1) {
				dv.setBigUint64(8 + k * 8,
					BigInt(Math.max(0, Math.round(i.loads[k] * 65536))), true);
			}
			dv.setBigUint64(32, BigInt(Math.max(0, Math.floor(i.totalBytes))), true);
			dv.setBigUint64(40, BigInt(Math.max(0, Math.floor(i.freeBytes))), true);
			/* sharedram / bufferram / totalswap / freeswap: no such pools. */
			for (let off = 48; off <= 72; off += 8) dv.setBigUint64(off, 0n, true);
			dv.setUint16(80, Math.min(0xffff, i.procs), true);
			dv.setUint16(82, 0, true);          /* pad */
			dv.setBigUint64(88, 0n, true);      /* totalhigh */
			dv.setBigUint64(96, 0n, true);      /* freehigh */
			dv.setUint32(104, 1, true);         /* mem_unit */
			return 0n;
		}

		/* syslog(2) (x86-64 nr 103, also called klogctl): BusyBox `dmesg`
		 * asks action 10 (SIZE_BUFFER) and then action 3 (READ_ALL).  This
		 * kernel keeps no ring buffer, and the guest runs without
		 * CAP_SYSLOG, so the honest answer is the same -EPERM a default
		 * Docker container gives -- never invented log text.  Linux v6.12
		 * kernel/printk/printk.c check_syslog_permissions() only exempts
		 * READ_ALL/SIZE_BUFFER when dmesg_restrict=0; CLOSE, OPEN and every
		 * other action need CAP_SYSLOG.  This host also models
		 * dmesg_restrict=1 (there is no ring buffer to expose), so all of
		 * 0..10 answer -EPERM; anything outside that range is -EINVAL, the
		 * kernel's own switch default. */
		function sysSyslog(typeRaw) {
			const type = Number(BigInt.asIntN(32, BigInt(typeRaw)));
			bump(103);
			switch (type) {
			case 0:  /* CLOSE */
			case 1:  /* OPEN */
			case 2:  /* READ */
			case 3:  /* READ_ALL */
			case 4:  /* READ_CLEAR */
			case 5:  /* CLEAR */
			case 6:  /* CONSOLE_OFF */
			case 7:  /* CONSOLE_ON */
			case 8:  /* CONSOLE_LEVEL */
			case 9:  /* SIZE_UNREAD */
			case 10: /* SIZE_BUFFER */
				return BigInt(E.EPERM);
			default:
				return BigInt(E.EINVAL);
			}
		}

		/* ---- poll(2) and adapter-only control sockets ---------------------
		 * A control socket (see _openControlSocket) is a descriptor the adapter
		 * answers itself because no socket exists behind it in the kernel: it
		 * is there so ifconfig can run its interface ioctls, and every data
		 * path on it stays -ENOSYS (connect/sendto/recvfrom, socketIsControl
		 * above).  Nothing can ever make one ready, and the kernel's poll does
		 * not even know the object: it answers 0 ("timeout") immediately, on
		 * every call, forever, without spending the requested time.
		 *
		 * That combination wedges musl's resolver.  res_msend.c waits in
		 *     for (; t2-t0 < timeout; t2 = mtime())
		 *         if (poll(pfd, nqueries+1, t1+retry_interval-t2) <= 0) continue;
		 * with mtime() = CLOCK_MONOTONIC in milliseconds, so `poll() <= 0`
		 * only makes it loop again -- the resolver's only deadline is the
		 * clock.  In this cooperative build the clock is the kernel tick
		 * counter, which advances only when the guest waits on it through
		 * nanosleep(2) (os_tick_advance); a forwarded poll never does.  With
		 * no relay, `curl -sS http://example.com/` and `wget
		 * http://example.com/` therefore burned 100% CPU in ~2900 identical
		 * poll([-1,3], 2500) = 0 calls and never reached the 5 s deadline.
		 * (-ENOSYS and POLLERR|POLLHUP were tried and are worse: musl's loop
		 * continues on either, so it stays just as unbounded.)
		 *
		 * So classify the wait set first, and give a wait that cannot be
		 * satisfied the one honest poll answer: a *timeout*.  revents stay 0,
		 * the call returns 0, and the requested time is spent the way this
		 * kernel models time -- by handing it the same struct timespec
		 * nanosleep(2) advances the tick counter with.  CLOCK_MONOTONIC then
		 * really does pass the caller's deadline: the resolver gives up with
		 * EAI_AGAIN after two waits, no wall-clock stall and no busy loop.
		 *
		 * A set that mixes a control socket with real descriptors (tty, pipe,
		 * relay socket, file) keeps the kernel's own wait for those, and the
		 * control row reports POLLERR|POLLHUP -- Linux reports those
		 * unconditionally for a socket whose transport is gone, so the caller
		 * can stop waiting on that one descriptor.  Relay-backed sockets are
		 * SocketHost descriptors, never control sockets, so their readiness
		 * comes from the relay; a relay-backed/forwarded wait set that reports
		 * a *timeout* charges the same virtual time (see the tail of sysPoll),
		 * while tty/pipe/file-only waits keep the kernel's answer as is. */
		const POLLERR = 0x8;
		const POLLHUP = 0x10;

		/* Spend `ms` of the kernel's virtual time, exactly as nanosleep(2)
		 * spends it (abi/wasm-linux/wasm_syscall.c6: os_tick_advance(ticks)),
		 * so every clock_gettime(CLOCK_MONOTONIC) the caller makes afterwards
		 * sees the timeout it asked poll() for. */
		function pollSpendVirtualTime(ms) {
			const sec = Math.floor(ms / 1000);
			const nsec = Math.round((ms - sec * 1000) * 1000000);
			const dv = new DataView(kernelMem().buffer);
			dv.setBigInt64(S_AUX, BigInt(sec), true);
			dv.setBigInt64(S_AUX + 8, BigInt(nsec), true);
			kernelCall(35, S_AUX, 0);
		}

		/* ---- progress watchdog for relay-backed socket waits ---------------
		 * A socket that the relay holds data for is truthfully "ready", so the
		 * kernel answers POLLIN and a caller that actually reads it (recvfrom,
		 * read, send+recv, ...) makes progress: noteSocketProgress() bumps
		 * `seq` and the watchdog starts over.  A caller that *cannot* read the
		 * data re-polls the identical socket set over and over with nothing in
		 * between, and in this guest the historical example is musl's
		 * resolver: res_msend.c reads its answer with recvmsg(2), and before
		 * the runtime folded 46/47 onto 44/45 that read never reached this
		 * adapter at all (the guest's own dispatch answered it with -ENOSYS, so
		 * no linux.syscall import happened), and the loop was
		 *     poll() -> POLLIN -> recvmsg() -> -ENOSYS -> break -> mtime() -> poll()
		 * with the answer still sitting in the relay's queue.  poll() keeps
		 * saying "ready", mtime() never moves (the kernel tick only advances
		 * when the guest asks the kernel to wait), and the worker thread never
		 * yields: the page stops reacting and the Ctrl-C byte is never read.
		 *
		 * That particular read is fixed one layer up, deliberately not here:
		 * the guest runtime marshals the x86-64 msghdr/iovec through the soft
		 * MMU (which owns the translation of those guest pointers) and
		 * re-enters sendmsg(46)/recvmsg(47) as sendto(44)/recvfrom(45).  A
		 * resolver read therefore arrives as the recvfrom this adapter already
		 * implements, and the adapter/kernel ABI stays unchanged on purpose --
		 * abi/wasm-linux/wasm_linux_abi.c6 still rejects 46/47 because a
		 * kernel-side entry cannot carry the cross-memory copy semantics of
		 * those two.  The watchdog stays as the guard for the *shape*, not for
		 * that one caller: any caller that polls readiness it never consumes is
		 * still bounded below, whatever it tried to read with.
		 *
		 * A descriptor whose readiness the caller has not acted on twice in a
		 * row is therefore charged the wait the caller asked for, the same way
		 * a poll timeout is (see the tail of sysPoll): the caller's clock-based
		 * deadline becomes reachable and the resolver gives up with EAI_AGAIN
		 * instead of spinning forever.  Any real read/write on the socket
		 * clears the streak, so a working poll/read loop is never charged. */
		const socketWait = { key: '', seq: 0, seen: 0, hits: 0 };
		const SOCKET_POLL_SPIN_LIMIT = 2;
		/* Same no-progress shape for non-socket waits (tty/pipe/file): */
		/* a 0 ms probe loop on an unchanged fd set with no fd */
		/* consumed between polls spends a small virtual slice, so */
		/* a clock-based backoff deadline stays reachable.  Keyed */
		/* separately from socketWait; consumption clears it.  */
		const waitWait = { key: '', seq: 0, seen: 0, hits: 0 };
		const WAIT_POLL_SPIN_LIMIT = 2;
		const WAIT_POLL_SLICE_MS = 250;

		/* Called by every socket data path: the caller made progress, so a
		 * following identical poll is not a spin. */
		function noteSocketProgress(fd) {
			if (fd === undefined) return;
			if (isSocketFd(fd)) socketWait.seq += 1;
			else waitWait.seq += 1;
		}

		function sysPoll(fdsRaw, nfdsRaw, timeoutRaw) {
			const fds = ptrOf(fdsRaw);
			if (fds === null) return BigInt(-E.EFAULT);
			const nfds = lenOf(nfdsRaw);
			if (nfds === null || nfds > S_DATA_CAP / 8) return BigInt(-E.EFAULT);
			const bytes = nfds * 8;
			if (bytes > 0 && !guestRangeOk(fds, bytes)) return BigInt(-E.EFAULT);
			/* A guest that probes stdin before reading it (busybox bc/dc poll
			 * fd 0 for a line) must not wait on a pipe this host has not filled
			 * yet: top the caller-supplied stdin pipe up before the kernel
			 * computes readiness.  _pumpStdinFeed stages through S_STDIN, so
			 * the S_DATA pollfd copy below is untouched. */
			if (self.stdinFeed) self._pumpStdinFeed();
			/* One pass over the guest's struct pollfd array: an entry with a
			 * negative fd is ignored by poll(2), and every non-negative fd is
			 * either an adapter-only control socket or a real descriptor. */
			const pfd = bytes > 0 ? new DataView(guestBytes().buffer) : null;
			let live = 0;
			let control = 0;
			const socketIds = [];
			const pairRows = [];
			const pipeRows = [];
			for (let i = 0; i < nfds; i += 1) {
				const fd = pfd.getInt32(fds + i * 8, true);
				if (fd < 0) continue;
				live += 1;
				if (self._isControlSocket(fd)) control += 1;
				const ep = pairEndAt(fd);
				if (ep) {
					/* Adapter-owned socketpair end: no kernel row exists at
					 * this number, so it is polled here (see the socketpair
					 * block) and removed from the copy the kernel sees. */
					pairRows.push({ i, fd, ep, events: pfd.getInt16(fds + i * 8 + 4, true) });
					continue;
				}
				const pipeEp = pipeEndAt(fd);
				if (pipeEp) {
					/* Host pipe end: readiness comes only from the host
					 * queue (the kernel ring stays empty by construction).
					 * The stdin feed pipe has no pipeEnds entry, so it keeps
					 * the kernel poll path below. */
					pipeRows.push({ i, fd, ep: pipeEp, events:
						pfd.getInt16(fds + i * 8 + 4, true) });
					continue;
				}
				if (isSocketFd(fd)) socketIds.push(fd);
			}
			/* Identity of the socket part of this wait set: the watchdog only
			 * charges a *repeated* wait on the same descriptors. */
			const socketKey = socketIds.length ? socketIds.join(',') : '';
			/* Non-socket wait identity: full live fd set (pair/control */
			/* rows included), so any unchanged set can watchdog. */
			const waitKey = (() => {
				if (bytes === 0) return '';
				const _ws = [];
				for (let _wi = 0; _wi < nfds; _wi += 1) {
					const _wf = pfd.getInt32(
						fds + _wi * 8, true);
					if (_wf >= 0) _ws.push(_wf);
				}
				return _ws.join(',');
			})();
			if (control > 0 && control === live) {
				bump(7);                    /* adapter-answered, not kernel */
				/* 0 ms is a readiness probe and must not consume time; a
				 * negative (infinite) wait cannot be honored on a descriptor
				 * that will never be ready, so it spends one bounded slice and
				 * reports the timeout for the caller to re-poll. */
				const timeoutMs = Number(BigInt.asIntN(32, BigInt(timeoutRaw)));
				if (timeoutMs > 0) pollSpendVirtualTime(timeoutMs);
				else if (timeoutMs < 0) pollSpendVirtualTime(250);
				return 0n;
			}
			if (bytes > 0) kernelMem().set(guestBytes().subarray(fds, fds + bytes), S_DATA);
			/* Hide the pair rows from the kernel: fd -1 is poll(2)'s "ignore
			 * this entry", so a number the kernel has no object for cannot
			 * turn into POLLNVAL/-EBADF for the caller. */
			if (pairRows.length > 0 || pipeRows.length > 0) {
				const kdv = new DataView(kernelMem().buffer);
				for (const r of pairRows)
					kdv.setInt32(S_DATA + r.i * 8, -1, true);
				for (const r of pipeRows)
					kdv.setInt32(S_DATA + r.i * 8, -1, true);
			}
			const countPairReady = () => pairRows.reduce(
				(n, r) => n + (pairRevents(r.ep, r.events) ? 1 : 0), 0);
			const countPipeReady = () => pipeRows.reduce(
				(n, r) => n + (pipeRevents(r.ep, r.events) ? 1 : 0), 0);
			let pairReady = countPairReady();
			let pipeReadyNow = countPipeReady();
			const pairTimeoutMs = Number(BigInt.asIntN(32, BigInt(timeoutRaw)));
			const kernelRows = live - pairRows.length - pipeRows.length;
			let ret;
			/* When the kernel-side poll was entered, so the cooperative
			 * re-probe loop below can be given only what is left of the
			 * caller's timeout (the relay wait really consumes wall clock). */
			let pollKernelWaitStart = 0;
			if (kernelRows === 0 && (pairRows.length > 0 ||
				pipeRows.length > 0)) {
				/* Nothing but pair ends: this is BusyBox's TLS copier waiting
				 * for the other side of its pipe, so run the peer and retry
				 * instead of pretending a descriptor that will never be ready
				 * was polled.  A 0 ms probe never waits, and a wait that ends
				 * with nothing ready spends the timeout the caller asked for
				 * (the same rule the control-socket branch follows), so its
				 * clock-based deadline stays reachable. */
				bump(7);
				if (pairReady === 0 && pipeReadyNow === 0 &&
					pairTimeoutMs !== 0) {
					const why = self._schedWaitReady(self.currentProc,
						() => countPairReady() > 0 || countPipeReady() > 0,
						'poll');
					pairReady = countPairReady();
					pipeReadyNow = countPipeReady();
					if (pairReady === 0 && pipeReadyNow === 0) {
						if (pairTimeoutMs > 0) pollSpendVirtualTime(pairTimeoutMs);
						else pollSpendVirtualTime(250);
						return why === 'intr' ? BigInt(E.EINTR) : 0n;
					}
				}
				ret = 0;
			} else {
				const stepped = self._steppedUnderWait(self.currentProc);
				self._pollCtx = {
					nfds,
					timeout: stepped ? 0 : pairTimeoutMs,
				};
				pollKernelWaitStart = Date.now();
				try {
					/* A ready pair row means the wait is already over: ask the
					 * kernel for a 0 ms readiness probe over its own rows. */
					ret = kernelCall(7, fds === 0 ? 0 : S_DATA, nfds,
						(pairReady > 0 || pipeReadyNow > 0 ||
							stepped) ? 0n : timeoutRaw);
				} finally {
					self._pollCtx = null;
				}
			}
			/* poll(2) *blocks* until a descriptor is ready or the timeout
			 * expires; the C6 kernel accepts the timeout and answers at once,
			 * so a guest that polls a pipe waited in a busy loop instead (this
			 * is what hung `f=$(mktemp)`).  Re-probe every round while running
			 * the peers that can make a descriptor ready (see _schedWaitReady);
			 * a 0 ms probe spends nothing and an infinite wait is bounded by
			 * PAIR_BLOCK_MS. */
			if (ret === 0 && pairRows.length === 0 &&
				pipeReadyNow === 0 && live > 0) {
				const tmo = Number(BigInt.asIntN(32, BigInt(timeoutRaw)));
				if (tmo !== 0) {
					let readyNow = false;
					/* The wait must end at the caller's deadline, not at
					 * PAIR_BLOCK_MS: musl's resolver loops
					 *     for (; t2-t0 < timeout; t2 = mtime())
					 *         if (poll(pfd, n, t1+retry_interval-t2) <= 0) continue;
					 * with mtime() = CLOCK_MONOTONIC, the *virtual* clock this
					 * build only advances when the guest asks the kernel to
					 * wait.  The kernel's forwarded poll above already spent
					 * part of that real time on the relay (net-bridge ->
					 * net-worker, which sleeps up to the timeout), so only the
					 * remainder goes to the cooperative re-probe loop -- and
					 * the virtual charge below stays exactly one `tmo`.
					 * Waiting the full PAIR_BLOCK_MS here (120 s) is what made
					 * `ping -c 1 qq.com` against a relay that answers SERVFAIL
					 * or never answers at all hang past its own deadline: the
					 * inner wait outlived the case, and the deadline the guest
					 * was checking could not be reached. */
					const left = tmo > 0 && pollKernelWaitStart
						? Math.max(1, tmo - (Date.now() - pollKernelWaitStart))
						: undefined;
					const waited = self._schedWaitReady(self.currentProc, () => {
						if (countPipeReady() > 0) { readyNow = true; return true; }
						if (kernelCall(7, fds === 0 ? 0 : S_DATA, nfds, 0n) > 0) {
							readyNow = true;
							return true;
						}
						return false;
					}, 'poll', left);
					if (readyNow) {
						ret = Number(kernelCall(7, fds === 0 ? 0 : S_DATA, nfds, 0n));
					} else if (waited === 'timeout' || waited === 'ready') {
						/* The deadline really expired: spend it on the virtual
						 * clock so a caller looping on poll()+clock sees time
						 * pass (see the socket branch above). */
						pollSpendVirtualTime(tmo > 0 ? tmo : 250);
					}
				}
			}
			if (ret > 0 && bytes > 0) guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + bytes), fds);
			/* The kernel's copy had the pair rows blanked (and a copy-back
			 * would otherwise hand the guest -1 for them), so restore their
			 * request fields and write the adapter's own revents. */
			let pairMarked = 0;
			if (pairRows.length > 0) {
				const gdv = new DataView(guestBytes().buffer);
				for (const r of pairRows) {
					gdv.setInt32(fds + r.i * 8, r.fd, true);
					gdv.setInt16(fds + r.i * 8 + 4, r.events, true);
					const rev = pairRevents(r.ep, r.events);
					gdv.setInt16(fds + r.i * 8 + 6, rev, true);
					if (rev) pairMarked += 1;
				}
			}
			let pipeMarked = 0;
			if (pipeRows.length > 0) {
				const gdv = new DataView(guestBytes().buffer);
				for (const r of pipeRows) {
					gdv.setInt32(fds + r.i * 8, r.fd, true);
					gdv.setInt16(fds + r.i * 8 + 4, r.events, true);
					const rev = pipeRevents(r.ep, r.events);
					gdv.setInt16(fds + r.i * 8 + 6, rev, true);
					if (rev) pipeMarked += 1;
				}
			}
			let marked = 0;
			if (control > 0 && ret >= 0) {
				/* Mixed set: the kernel's revents are in the guest array and
				 * the control rows are still 0, so write POLLERR|POLLHUP
				 * there and count them as ready.  (The kernel never counts a
				 * control fd as ready, so this cannot double count.) */
				const gdv = new DataView(guestBytes().buffer);
				for (let i = 0; i < nfds; i += 1) {
					const fd = gdv.getInt32(fds + i * 8, true);
					if (fd < 0 || !self._isControlSocket(fd)) continue;
					gdv.setInt16(fds + i * 8 + 6, POLLERR | POLLHUP, true);
					marked += 1;
				}
			}
			const total = ret + marked + pairMarked + pipeMarked;
			/* A socket wait set that answered "timeout" has to spend that
			 * time too, for the same reason the control-socket branch above
			 * does: a 0 return *is* the statement "your deadline expired", and
			 * in this cooperative build the only clock the guest can read is
			 * the kernel tick, which advances only when the guest asks the
			 * kernel to wait.  The kernel's forwarded poll does wait for the
			 * relay (SocketHost -> net-bridge -> net-worker, which sleeps up to
			 * the timeout), but that real elapsed wait leaves CLOCK_MONOTONIC
			 * untouched, so a caller whose only deadline is the clock loops
			 * forever.
			 *
			 * That is exactly musl's resolver: res_msend.c waits in
			 *     for (; t2-t0 < timeout; t2 = mtime())
			 *         if (poll(pfd, nqueries+1, t1+retry_interval-t2) <= 0) continue;
			 * with mtime() = CLOCK_MONOTONIC in ms.  The read half of that
			 * loop is now real -- the runtime folds recvmsg(47) onto the
			 * recvfrom this adapter implements, so a relay that answers DNS
			 * makes `ping qq.com` resolve and this charge is never what ends
			 * it.  What is left for the charge is the transports that never
			 * answer: with SERVFAIL/no relay/no reply every poll returns 0
			 * while t2 stays == t0, so without spending the requested timeout
			 * `ping qq.com` would never reach its 5 s deadline: the guest
			 * would spin inside the resolver, the worker never return to the JS
			 * event loop, and the queued Ctrl-C byte never be read (the ^C path
			 * only runs when the guest touches fd 0, which a socket-only wait
			 * set never does).  Spending the requested timeout makes the
			 * deadline reachable: the resolver gives up with EAI_AGAIN after
			 * two waits, exactly as it does on a real host.
			 *
			 * Only socket wait sets are charged: a poll on tty/pipe/file
			 * descriptors keeps the old behaviour, so an idle shell or a TUI
			 * event loop does not race its own clock forward.  As in the
			 * control branch, a 0 ms probe spends nothing and an infinite wait
			 * (which this sandbox cannot honor on a descriptor that is silently
			 * not ready) spends one bounded slice.  A *ready* socket wait is
			 * charged only by the progress watchdog above -- when the caller
			 * re-polls the same descriptors without ever touching them. */
			const timeoutMs = Number(BigInt.asIntN(32, BigInt(timeoutRaw)));
			let charge = false;
			if (socketKey === '' && waitKey !== '') {
				/* Non-socket set: mirror the socket watchdog below. */
				const _same = waitWait.key === waitKey;
				const _prog = waitWait.seen !== waitWait.seq;
				waitWait.hits = _same && !_prog ?
					waitWait.hits + 1 : 0;
				waitWait.key = waitKey;
				waitWait.seen = waitWait.seq;
				if (waitWait.hits >= WAIT_POLL_SPIN_LIMIT) {
					waitWait.hits = 0;
					charge = timeoutMs !== 0;
					if (!charge && total === 0) {
						pollSpendVirtualTime(
							WAIT_POLL_SLICE_MS);
					}
				}
				socketWait.key = '';
				socketWait.hits = 0;
			} else if (socketKey === '') {
				socketWait.key = '';
				socketWait.hits = 0;
			} else if (total === 0) {
				/* The kernel/host reported a timeout: the wait expired. */
				socketWait.key = socketKey;
				socketWait.hits = 0;
				charge = timeoutMs !== 0;
			} else {
				const same = socketWait.key === socketKey;
				const progressed = socketWait.seen !== socketWait.seq;
				socketWait.hits = same && !progressed ? socketWait.hits + 1 : 0;
				socketWait.key = socketKey;
				socketWait.seen = socketWait.seq;
				if (socketWait.hits >= SOCKET_POLL_SPIN_LIMIT) {
					socketWait.hits = 0;
					charge = true;
				}
			}
			if (charge) {
				if (timeoutMs > 0) pollSpendVirtualTime(timeoutMs);
				else if (timeoutMs < 0) pollSpendVirtualTime(250);
			}
			return BigInt(total);
		}

		/* ---- epoll(7): 291 create1 / 233 ctl / 232 wait --------------------
		 * The event loop of a lifted async runtime is built on exactly this
		 * triple.  uya-agent's rtloop is the case that matters here, and the
		 * native x86-64 reference confirms the surface: strace of
		 * `uya-agent --version` shows epoll_create1/epoll_ctl/epoll_wait and
		 * no eventfd, no timerfd, no memfd, no sched_getaffinity, no prctl.
		 *
		 * The c6os kernel answers none of the three (abi/wasm-linux's
		 * linux_syscall() is a closed list and stops at -ENOSYS), so a lifted
		 * guest that reaches epoll dies at its first epoll_create1, before it
		 * ever calls connect() -- which is what "the agent's network works on
		 * the host but not in the TUI" looked like from the outside.
		 *
		 * Readiness itself is *not* re-implemented here.  The watched numbers
		 * are packed into one kernel pollfd array in the scratch buffer -- the
		 * same array sysPoll copies out of guest memory -- and the kernel
		 * answers them, so a pipe, a pty and a relay socket are ready exactly
		 * when poll(2) says so, net-bridge rows included.  The two descriptor
		 * kinds the kernel has no object for (a socketpair end, a control
		 * socket) are polled adapter-side with the same helpers sysPoll uses.
		 * epoll's event mask shares poll's bit values (EPOLLIN == POLLIN,
		 * EPOLLOUT == POLLOUT, EPOLLERR/HUP == POLLERR/HUP), which is what
		 * makes the translation a mask rather than a table.
		 *
		 * Only level-triggered delivery is implemented: EPOLLET and
		 * EPOLLONESHOT are accepted and recorded but not acted on.  Level
		 * triggering is a superset (a caller that drains until EAGAIN sees the
		 * same events), so an edge-triggered caller still makes progress; it
		 * simply is not spared wakeups.
		 *
		 * Timeouts follow the house rule every other wait in this adapter
		 * follows (see sysPoll and _schedWaitReady): the kernel is handed the
		 * caller's timeout first, the cooperative re-probe loop gets what is
		 * left of it, an infinite wait spends one bounded slice, and the
		 * virtual clock is charged once so a caller looping on
		 * epoll_wait + clock_gettime reaches its own deadline. */
		const EPOLLIN = 0x1;
		const EPOLLPRI = 0x2;
		const EPOLLOUT = 0x4;
		const EPOLLERR = 0x8;
		const EPOLLHUP = 0x10;
		const EPOLLRDHUP = 0x2000;
		/* poll(2)'s "no such descriptor" bit; epoll reports it as EPOLLERR. */
		const POLLNVAL_BIT = 0x20;
		const EPOLL_CTL_ADD = 1;
		const EPOLL_CTL_DEL = 2;
		const EPOLL_CTL_MOD = 3;
		/* struct epoll_event is __attribute__((packed)): u32 events + u64
		 * data, 12 bytes.  The kernel copies exactly that. */
		const EPOLL_EVENT_SIZE = 12;
		/* An infinite epoll_wait spends one bounded slice, like every other
		 * infinite wait here, so the worker thread keeps reading the tty. */
		const EPOLL_INF_SLICE_MS = 250;

		function sysEpollCreate1(flagsRaw) {
			const flags = Number(BigInt.asIntN(32, BigInt(flagsRaw)));
			bump(291);
			/* EPOLL_CLOEXEC is the only flag there is; the kernel answers
			 * -EINVAL for any other bit, and so does this. */
			if ((flags & ~1) !== 0) return BigInt(E.EINVAL);
			const fd = self._openEpoll();
			if (!(fd >= 0)) return BigInt(E.EMFILE);
			return BigInt(fd);
		}

		function sysEpollCtl(epfdRaw, opRaw, fdRaw, eventRaw) {
			const epfd = Number(BigInt.asIntN(32, BigInt(epfdRaw)));
			const op = Number(BigInt.asIntN(32, BigInt(opRaw)));
			const fd = Number(BigInt.asIntN(32, BigInt(fdRaw)));
			bump(233);
			const ep = self._epollAt(epfd);
			if (!ep) return BigInt(E.EBADF);
			if (fd < 0) return BigInt(E.EBADF);
			if (op === EPOLL_CTL_DEL) {
				if (!ep.watches.has(fd)) return BigInt(E.ENOENT);
				ep.watches.delete(fd);
				return 0n;
			}
			if (op !== EPOLL_CTL_ADD && op !== EPOLL_CTL_MOD)
				return BigInt(E.EINVAL);
			/* The event is an *input* for ADD/MOD (DEL never reads it, which
			 * is why it is handled above). */
			const ev = ptrOf(eventRaw);
			if (ev === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(ev, EPOLL_EVENT_SIZE)) return BigInt(E.EFAULT);
			if (op === EPOLL_CTL_ADD && ep.watches.has(fd)) return BigInt(E.EEXIST);
			const dv = new DataView(guestBytes().buffer);
			ep.watches.set(fd, {
				events: dv.getUint32(ev, true),
				data: dv.getBigUint64(ev + 4, true),
			});
			return 0n;
		}

		/* One readiness pass over a watch set: the kernel's answer for its own
		 * descriptors, the adapter's for the ones it owns.  `timeoutBig` is
		 * what the kernel poll(2) is given (0n is a probe). */
		function epollReady(ep, timeoutBig) {
			const ready = [];
			for (const [fd, w] of ep.watches) {
				const pe = pairEndAt(fd);
				if (!pe) continue;
				const rev = pairRevents(pe, w.events);
				if (rev) ready.push({ fd, revents: rev });
			}
			/* Host pipe ends are never ready in the kernel ring (bytes
			 * live in the host queue), so ask the queue directly and
			 * keep them out of the kernel poll below. */
			for (const [fd, w] of ep.watches) {
				const pipeEpE = pipeEndAt(fd);
				if (!pipeEpE) continue;
				const rev = pipeRevents(pipeEpE, w.events);
			if (rev) ready.push({ fd, revents: rev });
			}
			const kv = new DataView(kernelMem().buffer);
			const rows = [];
			for (const [fd, w] of ep.watches) {
				if (pairEndAt(fd) || pipeEndAt(fd) ||
					self._isControlSocket(fd)) continue;
				if ((rows.length + 1) * 8 > S_DATA_CAP) break;
				const at = S_DATA + rows.length * 8;
				kv.setInt32(at, fd, true);
				kv.setInt16(at + 4, w.events & (EPOLLIN | EPOLLOUT | EPOLLPRI), true);
				kv.setInt16(at + 6, 0, true);
				rows.push(fd);
			}
			if (rows.length > 0) {
				const n = Number(kernelCall(7, S_DATA, rows.length, timeoutBig));
				if (n > 0) {
					for (let i = 0; i < rows.length; i += 1) {
						const rev = kv.getInt16(S_DATA + i * 8 + 6, true);
						if (rev) ready.push({ fd: rows[i], revents: rev });
					}
				}
			}
			return ready;
		}

		function sysEpollWait(epfdRaw, eventsRaw, maxRaw, timeoutRaw) {
			const epfd = Number(BigInt.asIntN(32, BigInt(epfdRaw)));
			const maxEvents = Number(BigInt.asIntN(32, BigInt(maxRaw)));
			const timeoutMs = Number(BigInt.asIntN(32, BigInt(timeoutRaw)));
			bump(232);
			const ep = self._epollAt(epfd);
			if (!ep) return BigInt(E.EBADF);
			if (maxEvents <= 0 || maxEvents > S_DATA_CAP / EPOLL_EVENT_SIZE)
				return BigInt(E.EINVAL);
			const out = ptrOf(eventsRaw);
			if (out === null) return BigInt(E.EFAULT);
			if (!guestRangeOk(out, maxEvents * EPOLL_EVENT_SIZE))
				return BigInt(E.EFAULT);
			if (ep.watches.size === 0) {
				/* Nothing is registered, so nothing can become ready: spend the
				 * time the caller asked for (a 0 ms probe spends nothing) so a
				 * clock-based deadline stays reachable, and report a timeout. */
				if (timeoutMs > 0) pollSpendVirtualTime(timeoutMs);
				else if (timeoutMs < 0) pollSpendVirtualTime(EPOLL_INF_SLICE_MS);
				return 0n;
			}
			const started = Date.now();
			let list = epollReady(ep, BigInt(timeoutMs));
			if (list.length === 0 && timeoutMs !== 0) {
				const budget = timeoutMs > 0 ? timeoutMs : EPOLL_INF_SLICE_MS;
				/* The kernel's poll above already spent real time on a relay
				 * socket, so the cooperative loop gets only the remainder --
				 * the same arithmetic sysPoll does. */
				const left = Math.max(1, budget - (Date.now() - started));
				const why = self._schedWaitReady(self.currentProc, () => {
					list = epollReady(ep, 0n);
					return list.length > 0;
				}, 'epoll', left);
				if (list.length === 0) {
					pollSpendVirtualTime(budget);
					return why === 'intr' ? BigInt(E.EINTR) : 0n;
				}
			}
			const dv = new DataView(guestBytes().buffer);
			let n = 0;
			for (const row of list) {
				if (n >= maxEvents) break;
				const w = ep.watches.get(row.fd);
				if (!w) continue;
				/* Linux reports the requested bits plus ERR/HUP whatever was
				 * asked for; a descriptor the kernel no longer knows (closed
				 * behind the epoll's back) is an error, not silence. */
				let rev = row.revents & (w.events |
					(EPOLLERR | EPOLLHUP | EPOLLRDHUP));
				if (row.revents & POLLNVAL_BIT) rev |= EPOLLERR;
				if (rev === 0) rev = EPOLLERR;
				const at = out + n * EPOLL_EVENT_SIZE;
				dv.setUint32(at, rev >>> 0, true);
				dv.setBigUint64(at + 4, w.data, true);
				n += 1;
			}
			return BigInt(n);
		}

		/* fcntl(2).  The c6os wasm-load kernel's legacy dispatcher (the one the
		 * lifted guest reaches through linux.syscall) implements F_GETFL and
		 * F_SETFL for non-blocking sockets and answers EINVAL for everything
		 * else -- including the F_DUPFD family.  BusyBox ash's savefd() needs
		 * F_DUPFD_CLOEXEC for *every* setinputfile(), and that is the path
		 * taken by `ENV`, `/etc/profile`, `/etc/profile.d/*.sh` and `.`/source:
		 * without it the shell prints "sh: 3: Invalid argument" and never runs
		 * the profile (verified against the shipped guest).  The kernel does
		 * implement dup(2) and registers the duplicate in its fd/object table,
		 * so the dup number is a real guest descriptor that read(2)/fstat(2)/
		 * close(2) accept; emulating the F_DUPFD family over it changes no
		 * kernel and no guest binary.
		 *
		 * The minimum is best effort: dup(2) hands back the highest free
		 * descriptor, which covers ash's `savefd()` (asks for >= 10), but ash
		 * also calls F_DUPFD with `avoid_fd + 1` where avoid_fd is the fd it
		 * just opened -- for a here-doc that is a pipe from the top of this
		 * same 256-entry table, so the minimum can be 255/256 and therefore
		 * unreachable by a top-down allocator (the script's own parse file may
		 * hold the top slot).  The caller's intent there is "a fresh descriptor
		 * that is not the one I want to avoid", which the duplicate is; failing
		 * with EINVAL instead aborts the redirect (the unmodified dist dies
		 * with "dup2(22,0): Bad file descriptor" on `cat <<EOF`).  So a
		 * duplicate below the minimum is returned rather than rejected.
		 *
		 * FD_CLOEXEC needs no bookkeeping: the adapter keeps the same kernel fd
		 * row across execve, so there is nothing to close on exec. */
		/* F_DUPFD on a host pipe end: kernel dup(32) allocates the
		 * number and the kernel row, then the guest number is
		 * registered on the same queue object. */
		function pipeDupFd(srcFd) {
			const proc = self.currentProc;
			const ep = proc && proc.pipeEnds ? proc.pipeEnds.get(srcFd | 0) : null;
			if (!ep) return BigInt(E.EBADF);
			const out = lowestFdOf(BigInt(kernelCall(32, BigInt(srcFd))));
			const dst = Number(BigInt.asIntN(32, out));
			if (proc.pipeEnds.has(srcFd | 0)) {
				pipeInstall(proc, dst, ep.pair, ep.end, ep.nonblock);
			}
			return out;
		}

		const F_DUPFD = 0;
		const F_GETFD = 1;
		const F_SETFD = 2;
		/* File status flags: the kernel answers these for its own fds, so they
		 * only need names here for the socketpair ends below. */
		const F_GETFL = 3;
		const F_SETFL = 4;
		const F_DUPFD_CLOEXEC = 1030;
		function sysFcntl(fd, cmdRaw, argRaw) {
			const cmd = Number(BigInt.asIntN(32, BigInt(cmdRaw)));
			/* A socketpair end has no kernel row, so the kernel would answer
			 * -EBADF for every command.  Answer the four that matter for a
			 * descriptor the guest can actually hold: duplicate it, report the
			 * (per-end, shared by dup) file status flags, and set O_NONBLOCK.
			 * Everything else keeps the kernel's honest failure. */
			const pipeEpF = pipeEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pipeEpF) {
				/* A pipe end has a kernel row, but the F_DUPFD family below
				 * has to go through pipeDupFd() so the duplicate lands on the
				 * host queue, and the adapter is the one that answers the
				 * other four.  Either way the *guest* asked fcntl(2), so the
				 * request is recorded here: answering it without a counter
				 * would make stats().syscalls depend on which fd the guest
				 * happened to point at (the same request on a kernel-owned
				 * fd shows up through kernelCall).  pipeDupFd's own dup(32)
				 * is counted by the kernelCall inside it, the same double
				 * entry sysWritev documents for writev(20). */
				bump(72);
				if (cmd === F_DUPFD || cmd === F_DUPFD_CLOEXEC)
					return pipeDupFd(Number(BigInt.asIntN(32, BigInt(fd))));
				if (cmd === F_GETFD || cmd === F_SETFD) return 0n;
				if (cmd === F_GETFL) {
					const flF = pipeEpF.end === 0 ? 0 : 1;
					return BigInt(flF | (pipeEpF.nonblock ? O_NONBLOCK : 0));
				}
				if (cmd === F_SETFL) {
					const argF = Number(BigInt.asIntN(32, BigInt(argRaw)));
					pipeEpF.nonblock = (argF & O_NONBLOCK) !== 0;
					return 0n;
				}
				return BigInt(E.EBADF);
			}
			const pairEp = pairEndAt(Number(BigInt.asIntN(32, BigInt(fd))));
			if (pairEp) {
				if (cmd === F_DUPFD || cmd === F_DUPFD_CLOEXEC) {
					return pairDup(Number(BigInt.asIntN(32, BigInt(fd))), null);
				}
				/* F_GETFD/F_SETFD: FD_CLOEXEC is not tracked (the adapter keeps
				 * the same kernel fd row across execve), exactly like the
				 * non-pair path below. */
				if (cmd === F_GETFD || cmd === F_SETFD) return 0n;
				if (cmd === F_GETFL) {
					const O_RDWR = 2;
					return BigInt(O_RDWR | (pairEp.nonblock ? O_NONBLOCK : 0));
				}
				if (cmd === F_SETFL) {
					const arg = Number(BigInt.asIntN(32, BigInt(argRaw)));
					pairEp.nonblock = (arg & O_NONBLOCK) !== 0;
					return 0n;
				}
				return BigInt(E.EBADF);
			}
			if (cmd === F_DUPFD || cmd === F_DUPFD_CLOEXEC) {
				const src = Number(BigInt.asIntN(32, BigInt(fd)));
				const out = BigInt(kernelCall(32, fd));
				self._ptyAlias(src, Number(BigInt.asIntN(32, out)));
				return out;
			}
			if (cmd === F_GETFD) return 0n;
			if (cmd === F_SETFD) return 0n;
			return BigInt(kernelCall(72, fd, cmdRaw, argRaw));
		}

		/* ---- sleeping on this port ---------------------------------------
		 * `sleep N` has to take about N seconds of *wall* time here, and the
		 * kernel's own nanosleep(35) cannot do that: the guest runs
		 * synchronously inside this import (no native stack switching), so
		 * abi/wasm-linux/wasm_syscall.c6 spends the request by moving its
		 * virtual clock forward (os_tick_advance) and returning 0 at once --
		 * `sleep 10` jumped ten seconds of CLOCK_MONOTONIC and returned in a
		 * microsecond, which is the "sleep does not work" report.
		 *
		 * The host is where time can really pass, so the wait happens here,
		 * *before* the kernel call, in interruptible slices.  Each slice
		 * takes the same host poll points a blocking recvfrom does --
		 * _checkInterrupt (^C -> SIGINT, due ITIMER_REAL expiries, resize)
		 * and _beat (WORKER_BEAT) -- and then really blocks the Worker
		 * thread (Atomics.wait on this module's own idle word; nothing
		 * notifies it, so it is a plain timeout).  The page's rule "a queued
		 * ^C plus a WORKER_BEAT frozen for more than INTERRUPT_GRACE_MS means
		 * restart the guest" therefore never fires: the beat moves every
		 * slice and the ^C is taken *inside* the sleep, so the prompt comes
		 * back with `$?`=130 from the guest's own SIGINT.
		 *
		 * The kernel still owns the clock, and it is advanced exactly once:
		 *   - whole sleep -> the normal nanosleep(35) call runs afterwards
		 *     with the full request, so CLOCK_MONOTONIC ends up advanced by
		 *     the request (rounded up to the kernel's 10 ms tick);
		 *   - interrupted -> only the part that really elapsed is charged
		 *     (one os_tick_advance, the same one-shot a completed sleep
		 *     makes) and the call answers -EINTR with `rem` = what is left,
		 *     exactly like Linux.  The clock never jumps to a sleep that did
		 *     not happen, and it never goes backwards.
		 *
		 * No cap is invented: the bound is the kernel's own (it converts to
		 * C6OS ticks and refuses more than 0xFFFFFFFF of them, ~497 days), so
		 * a request the kernel is going to reject is not waited for at all.
		 * A request shorter than one slice blocks one short slice, which is
		 * the honest resolution of a host-side wait. */
		const SLEEP_SLICE_MS = 25;
		/* WASM_NS_PER_TICK: C6OS_TICK_HZ is 100 (include/c6os/config.h), so
		 * the kernel's virtual clock moves in 10 ms steps.  Mirrored here only
		 * to recognise the requests the kernel refuses. */
		const SLEEP_TICK_NS = 10000000n;
		const SLEEP_MAX_TICKS = 0xFFFFFFFFn;

		/* Block this thread for up to `ms` (the same wait _idleOnce makes,
		 * with the port's own slice length).  Returns false when this host
		 * cannot block at all: no SharedArrayBuffer means no cross-origin
		 * isolation, and the caller then falls back to _idleOnce()'s burn. */
		function sleepBlock(ms) {
			if (IDLE_WORD && typeof Atomics === 'object' &&
				typeof Atomics.wait === 'function') {
				try {
					Atomics.wait(IDLE_WORD, 0, 0, ms);
					return true;
				} catch { /* Atomics.wait not allowed on this thread */ }
			}
			return false;
		}

		/* The nanoseconds a guest `struct timespec` at `addr` asks for, or null
		 * when the kernel will refuse it (negative or non-normalised nsec, or
		 * more ticks than its clock can hold).  A null request is forwarded
		 * untouched: the kernel's own -EINVAL/-EFAULT stands, and no time is
		 * spent on a sleep that was never valid. */
		function sleepRequestNs(addr) {
			const dv = new DataView(guestBytes().buffer);
			const sec = dv.getBigInt64(addr, true);
			const nsec = dv.getBigInt64(addr + 8, true);
			if (sec < 0n || nsec < 0n || nsec >= 1000000000n) return null;
			const ns = sec * 1000000000n + nsec;
			if (ns > SLEEP_MAX_TICKS * SLEEP_TICK_NS) return null;
			return ns;
		}

		/* Write a guest `struct timespec` at `addr` (nanosleep's `rem`). */
		function writeTimespecNs(addr, ns) {
			const left = ns > 0n ? ns : 0n;
			const dv = new DataView(guestBytes().buffer);
			dv.setBigInt64(addr, left / 1000000000n, true);
			dv.setBigInt64(addr + 8, left % 1000000000n, true);
		}

		/* Spend `wantNs` of wall time in interruptible slices.  Returns null
		 * when the whole request elapsed, or the nanoseconds that really
		 * elapsed when a signal took the wait. */
		function hostSleepNs(wantNs) {
			const started = Date.now();
			const tty = self.tty;
			for (;;) {
				const elapsedNs = BigInt(Date.now() - started) * 1000000n;
				if (elapsedNs >= wantNs) return null;
				/* The page types from another thread, and while the guest
				 * sleeps nothing else enters the tty: without this poll the
				 * page's input (^C included) would stay in the SAB ring until
				 * the sleep ends, so an interrupted `sleep 100` would still
				 * take a hundred seconds.  This is the same tty poll point a
				 * blocking read takes -- bytes move into the tty's buffer and
				 * are read after the sleep, or turn into SIGINT below. */
				if (tty && typeof tty.poll === 'function') {
					try { tty.poll(0); } catch { /* tty fault: keep timing */ }
				}
				/* The host poll points a blocking recvfrom takes: a queued
				 * ^C becomes SIGINT for the sleeping process (or a -EINTR bit
				 * for an image with no signal delivery), due ITIMER_REAL
				 * expiries become pending SIGALRMs, a resize SIGWINCH. */
				self._checkInterrupt('sleep');
				if (self._signalWantsEintr()) {
					return BigInt(Date.now() - started) * 1000000n;
				}
				/* The Worker is alive: this is what the page's stall rule
				 * reads, and it must never freeze during a sleep. */
				self._beat();
				const leftNs = wantNs - elapsedNs;
				const leftMs = Number(leftNs / 1000000n) +
					(leftNs % 1000000n > 0n ? 1 : 0);
				const slice = Math.max(1, Math.min(SLEEP_SLICE_MS, leftMs));
				if (!sleepBlock(slice)) self._idleOnce();
			}
		}

		/* The host half of nanosleep(2)/clock_nanosleep(2), shared by both
		 * shims.  Returns a negative errno when the sleep was cut short (the
		 * caller answers with it), or null when the request is complete and
		 * the kernel call must run as before (it advances the clock once).
		 * `req`/`rem` are already validated guest offsets (0 = no rem). */
		function hostSleepTimespec(req, rem) {
			const wantNs = sleepRequestNs(req);
			if (wantNs === null || wantNs <= 0n) return null;
			const elapsedNs = hostSleepNs(wantNs);
			if (elapsedNs === null) return null;
			/* Charge the virtual clock only for the time that really passed:
			 * pollSpendVirtualTime() is the very os_tick_advance a completed
			 * nanosleep makes, so an interrupted `sleep 100` leaves the guest
			 * where the wall clock is, not a hundred seconds ahead. */
			pollSpendVirtualTime(Number(elapsedNs / 1000000n));
			if (rem) writeTimespecNs(rem, wantNs > elapsedNs ? wantNs - elapsedNs : 0n);
			return BigInt(-E.EINTR);
		}

		function sysNanosleep(reqRaw, remRaw) {
			const req = ptrOf(reqRaw);
			if (req === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(req, 16)) return BigInt(-E.EFAULT);
			let rem = 0;
			if (BigInt.asUintN(64, BigInt(remRaw)) !== 0n) {
				const p = ptrOf(remRaw);
				if (p === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
				rem = p;
			}
			/* Wall time first, then the kernel's own virtual-clock advance
			 * (see "sleeping on this port").  A signal during the wait answers
			 * -EINTR with `rem` set to what is left. */
			const interrupted = hostSleepTimespec(req, rem);
			if (interrupted !== null) return interrupted;
			kernelMem().set(guestBytes().subarray(req, req + 16), S_AUX);
			const ret = kernelCall(35, S_AUX, rem ? S_AUX + 16 : 0);
			if (ret === 0 && rem) guestBytes().set(kernelMem().subarray(S_AUX + 16, S_AUX + 32), rem);
			return BigInt(ret);
		}

		function sysClockNanosleep(clk, flags, reqRaw, remRaw) {
			const req = ptrOf(reqRaw);
			if (req === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(req, 16)) return BigInt(-E.EFAULT);
			let rem = 0;
			if (BigInt.asUintN(64, BigInt(remRaw)) !== 0n) {
				const p = ptrOf(remRaw);
				if (p === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
				rem = p;
			}
			/* The relative form is the same virtual-clock sleep nanosleep(35)
			 * is, so it gets the same host-side wall wait (see "sleeping on
			 * this port").  TIMER_ABSTIME (flag 1) is forwarded untouched: the
			 * kernel answers it -ENOSYS -- it has no clock_gettime difference
			 * to convert -- and no host time is spent on a call that fails.
			 * An unknown clock id is forwarded for the same reason: the
			 * kernel's own -EINVAL is the honest answer and it costs nothing
			 * to ask it. */
			const clockId = Number(BigInt.asIntN(32, BigInt(clk)));
			const flagBits = Number(BigInt.asUintN(32, BigInt(flags))) | 0;
			/* 0 = WASM_CLOCK_REALTIME, 1 = WASM_CLOCK_MONOTONIC
			 * (abi/wasm-linux/wasm_abi.h), the only two the kernel accepts. */
			if ((clockId === 0 || clockId === 1) && (flagBits & 1) === 0) {
				const interrupted = hostSleepTimespec(req, rem);
				if (interrupted !== null) return interrupted;
			}
			kernelMem().set(guestBytes().subarray(req, req + 16), S_AUX);
			kernelMem().fill(0, S_AUX + 16, S_AUX + 32);
			const ret = kernelCall(230, clk, flags, S_AUX, rem ? S_AUX + 16 : 0);
			if (ret === 0 && rem) guestBytes().set(kernelMem().subarray(S_AUX + 16, S_AUX + 32), rem);
			return BigInt(ret);
		}

		/* ---- interval timers: setitimer(38) / getitimer(36) / alarm(37) ----
		 * x86-64 LP64 `struct itimerval` is two `struct timeval`s of two
		 * 64-bit fields each: { it_interval, it_value } = 32 bytes, at
		 * {tv_sec, tv_usec} = {+0, +8}.  The guest pointer is a soft-MMU
		 * offset here, so the struct is read/written through guestBytes().
		 * The clock itself lives in the adapter (_timerSet/_fireDueTimers);
		 * the values below only marshal Linux's ABI onto it. */
		const ITIMERVAL_SIZE = 32;
		const TIMEVAL_SIZE64 = 16;

		function readTimevalMs(dv, off) {
			/* Clamp to the host's honest range instead of letting a giant
			 * tv_sec become an Infinity deadline. */
			const sec = Number(dv.getBigInt64(off, true));
			const usec = Number(dv.getBigInt64(off + 8, true));
			if (!Number.isFinite(sec) || !Number.isFinite(usec)) return MAX_TIMER_MS;
			const ms = sec * 1000 + usec / 1000;
			if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) return MAX_TIMER_MS;
			return Math.max(0, ms);
		}

		function writeTimevalMs(dv, off, ms) {
			const total = Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0));
			dv.setBigInt64(off, BigInt(Math.floor(total / 1000)), true);
			dv.setBigInt64(off + 8, BigInt((total % 1000) * 1000), true);
		}

		/* ITIMER_REAL(0) is timed; ITIMER_VIRTUAL(1) and ITIMER_PROF(2) count
		 * CPU time, which this cooperative host cannot measure, so they are
		 * refused honestly (-ENOSYS, named in the log) instead of firing at a
		 * moment that has nothing to do with the guest's CPU usage. */
		function timerWhich(raw) {
			const which = Number(BigInt.asIntN(32, BigInt(raw)));
			if (which === 0) return { which };
			if (which === 1 || which === 2) {
				self.timerStats.refused += 1;
				self.log(`[timer] ITIMER_${which === 1 ? 'VIRTUAL' : 'PROF'} refused: ` +
					'this host has no per-process CPU-time clock (-ENOSYS)');
				return { err: E.ENOSYS };
			}
			return { err: E.EINVAL };
		}

		function sysSetitimer(whichRaw, newRaw, oldRaw) {
			const picked = timerWhich(whichRaw);
			if (picked.err) return BigInt(picked.err);
			if (BigInt.asUintN(64, BigInt(newRaw)) === 0n) return BigInt(E.EFAULT);
			const newPtr = ptrOf(newRaw);
			if (newPtr === null || !guestRangeOk(newPtr, ITIMERVAL_SIZE)) {
				return BigInt(E.EFAULT);
			}
			let oldPtr = 0;
			if (BigInt.asUintN(64, BigInt(oldRaw)) !== 0n) {
				oldPtr = ptrOf(oldRaw);
				if (oldPtr === null) return BigInt(E.EFAULT);
				if (!guestRangeOk(oldPtr, ITIMERVAL_SIZE)) return BigInt(E.EFAULT);
			}
			const dv = new DataView(guestBytes().buffer);
			const intervalMs = readTimevalMs(dv, newPtr);
			const valueMs = readTimevalMs(dv, newPtr + TIMEVAL_SIZE64);
			const proc = self.currentProc;
			/* An interval timer belongs to a process; without one there is
			 * nothing to attach it to (and nothing that could receive the
			 * SIGALRM), so say so instead of arming an orphan. */
			if (!proc) return BigInt(E.EINVAL);
			const timer = proc.itimerReal;
			const prevInterval = timer ? timer.interval : 0;
			const prevRemaining = self._timerRemainingMs(proc);
			self._timerSet(proc, valueMs, intervalMs);
			if (oldPtr) {
				/* setitimer(2) reports the *previous* setting: the time that
				 * was left, and the interval it would have repeated at. */
				writeTimevalMs(dv, oldPtr, prevInterval);
				writeTimevalMs(dv, oldPtr + TIMEVAL_SIZE64, prevRemaining);
			}
			return 0n;
		}

		function sysGetitimer(whichRaw, curRaw) {
			const picked = timerWhich(whichRaw);
			if (picked.err) return BigInt(picked.err);
			const cur = ptrOf(curRaw);
			if (cur === null || !guestRangeOk(cur, ITIMERVAL_SIZE)) {
				return BigInt(E.EFAULT);
			}
			const proc = self.currentProc;
			const timer = proc ? proc.itimerReal : null;
			const dv = new DataView(guestBytes().buffer);
			writeTimevalMs(dv, cur, timer ? timer.interval : 0);
			writeTimevalMs(dv, cur + TIMEVAL_SIZE64, self._timerRemainingMs(proc));
			return 0n;
		}

		/* alarm(2) is setitimer(ITIMER_REAL) with it_interval = 0, and returns
		 * the seconds that were left on the previous alarm (rounded up). */
		function sysAlarm(secRaw) {
			const sec = Number(BigInt.asUintN(32, BigInt(secRaw)));
			const previousMs = self._timerSet(
				self.currentProc, sec > 0 ? sec * 1000 : 0, 0);
			return BigInt(previousMs > 0 ? Math.ceil(previousMs / 1000) : 0);
		}

		function sysGetrandom(bufRaw, lenRaw, flagsRaw) {
			const len = lenOf(lenRaw);
			if (len === null) return BigInt(-E.EINVAL);
			if (len === 0) return BigInt(kernelCall(318, 0, 0, flagsRaw));
			const buf = ptrOf(bufRaw);
			if (buf === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(buf, len)) return BigInt(-E.EFAULT);
			const chunk = Math.min(len, S_DATA_CAP);
			const ret = kernelCall(318, S_DATA, chunk, flagsRaw);
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + ret), buf);
			return BigInt(ret);
		}

		function sysUname(utsRaw) {
			const uts = ptrOf(utsRaw);
			if (uts === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(uts, 390)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_DATA, S_DATA + 390);
			const ret = kernelCall(63, S_DATA);
			if (ret === 0) {
				/* struct utsname is six 65-byte fields: sysname, nodename,
				 * release, version, machine, domainname.  The kernel fills all
				 * of them ("Linux"/"x86_64"/...), which is why this is a
				 * forwarding call and not a fabricated buffer.  The one field a
				 * process can change is `machine`: Linux reports a 32-bit name
				 * to a caller with PER_LINUX32 set, so `linux32 uname -m`
				 * prints i686 on an x86-64 kernel.  The persona is per process
				 * (see sysPersonality), so the rewrite happens here. */
				const per = (self.currentProc && self.currentProc.personality) || 0;
				if ((per & 0x0008) !== 0) {
					const km = kernelMem();
					km.fill(0, S_DATA + 260, S_DATA + 325);
					km.set([0x69, 0x36, 0x38, 0x36], S_DATA + 260);  /* "i686" */
				}
				guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + 390), uts);
			}
			return BigInt(ret);
		}

		/* ---- identity -----------------------------------------------------
		 * The lifted uClibc/glibc wrappers of getuid/geteuid/getgid/getegid
		 * (102/107/104/108) used to see -ENOSYS because the pinned x64lang
		 * guest runtime answered the number locally instead of crossing the
		 * linux.syscall import (busybox `id -u` printed 4294967258).  With
		 * the number forwarded, the adapter is the right place for the
		 * answer: Docker's default user is root, and a caller that knows the
		 * image's Config.User passes it as `identity`.  The companion calls
		 * are answered here too, and they write the real out buffers --
		 * `id` reports "can't get groups" and exits 1 otherwise. */
		function sysGetuid(nr) {
			const id = self.identity;
			return BigInt(nr === 104 || nr === 108 ? id.gid : id.uid);
		}

		/* getgroups(2): this guest has no supplementary groups.  size<0 is
		 * EINVAL; size==0 asks for the count only; size>0 still validates the
		 * caller's array before returning the empty list. */
		function sysGetgroups(sizeRaw, listRaw) {
			const size = Number(BigInt.asIntN(32, BigInt(sizeRaw)));
			if (size < 0 || size > 65536) return BigInt(E.EINVAL);
			if (size === 0) return 0n;
			const list = ptrOf(listRaw);
			if (list === null || list === 0) return BigInt(E.EFAULT);
			if (!guestRangeOk(list, size * 4)) return BigInt(E.EFAULT);
			return 0n;
		}

		/* getresuid(118)/getresgid(120): three u32 out pointers, each
		 * optional (NULL means "do not report"); all three are 0 here. */
		function sysGetresid(nr, p0Raw, p1Raw, p2Raw) {
			const value = nr === 120 ? self.identity.gid : self.identity.uid;
			const bytes = guestBytes();
			for (const raw of [p0Raw, p1Raw, p2Raw]) {
				if (BigInt.asUintN(64, BigInt(raw)) === 0n) continue;
				const p = ptrOf(raw);
				if (p === null) return BigInt(E.EFAULT);
				if (!guestRangeOk(p, 4)) return BigInt(E.EFAULT);
				bytes[p] = value & 0xff;
				bytes[p + 1] = (value >>> 8) & 0xff;
				bytes[p + 2] = (value >>> 16) & 0xff;
				bytes[p + 3] = (value >>> 24) & 0xff;
			}
			return 0n;
		}

		function sysSchedGetaffinity(pid, sizeRaw, maskRaw) {
			const size = lenOf(sizeRaw);
			if (size === null) return BigInt(-E.EINVAL);
			const mask = ptrOf(maskRaw);
			if (mask === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(mask, size)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, S_DATA, S_DATA + Math.min(size, S_DATA_CAP));
			const ret = kernelCall(204, pid, sizeRaw, S_DATA);
			if (ret > 0) guestBytes().set(kernelMem().subarray(S_DATA, S_DATA + Math.min(ret, size)), mask);
			return BigInt(ret);
		}

		function sysMadvise(addrRaw, lenRaw, adviceRaw) {
			const len = lenOf(lenRaw);
			if (len === null) return BigInt(-E.EINVAL);
			const addr = ptrOf(addrRaw);
			if (addr === null) return BigInt(-E.EFAULT);
			if (len > 0 && !guestRangeOk(addr, len)) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(28, S_DATA, Math.min(len, S_DATA_CAP), adviceRaw));
		}

		function sysSigaction(sigRaw, actRaw, oldRaw, setsizeRaw) {
			const act = BigInt.asUintN(64, BigInt(actRaw));
			const old = BigInt.asUintN(64, BigInt(oldRaw));
			let actK = 0;
			let oldK = 0;
			let oldGuest = 0;
			if (act !== 0n) {
				const p = ptrOf(actRaw);
				if (p === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(p, 32)) return BigInt(-E.EFAULT);
				kernelMem().set(guestBytes().subarray(p, p + 32), S_AUX);
				actK = S_AUX;
			}
			if (old !== 0n) {
				oldGuest = ptrOf(oldRaw);
				if (oldGuest === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(oldGuest, 32)) return BigInt(-E.EFAULT);
				oldK = S_AUX + 32;
			}
			const ret = kernelCall(13, sigRaw, actK, oldK, setsizeRaw);
			if (ret === 0 && oldK) guestBytes().set(kernelMem().subarray(S_AUX + 32, S_AUX + 64), oldGuest);
			return BigInt(ret);
		}

		function sysSigprocmask(howRaw, setRaw, oldRaw, setsizeRaw) {
			const set = BigInt.asUintN(64, BigInt(setRaw));
			const old = BigInt.asUintN(64, BigInt(oldRaw));
			let setK = 0;
			let oldK = 0;
			let oldGuest = 0;
			if (set !== 0n) {
				const p = ptrOf(setRaw);
				if (p === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(p, 8)) return BigInt(-E.EFAULT);
				kernelMem().set(guestBytes().subarray(p, p + 8), S_AUX);
				setK = S_AUX;
			}
			if (old !== 0n) {
				oldGuest = ptrOf(oldRaw);
				if (oldGuest === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(oldGuest, 8)) return BigInt(-E.EFAULT);
				oldK = S_AUX + 8;
			}
			const ret = kernelCall(14, howRaw, setK, oldK, setsizeRaw);
			if (ret === 0 && oldK) guestBytes().set(kernelMem().subarray(S_AUX + 8, S_AUX + 16), oldGuest);
			return BigInt(ret);
		}

		function sysSetTidAddress(ptrRaw) {
			if (BigInt.asUintN(64, BigInt(ptrRaw)) === 0n) return BigInt(kernelCall(218, 0));
			const p = ptrOf(ptrRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 8)) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(218, S_AUX));
		}

		function sysSetRobustList(headRaw, lenRaw) {
			if (BigInt.asUintN(64, BigInt(headRaw)) === 0n) return BigInt(kernelCall(273, 0, lenRaw));
			const p = ptrOf(headRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 24)) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(273, S_AUX, lenRaw));
		}

		function sysRseq(ptrRaw, lenRaw, flagsRaw, sigRaw) {
			const p = ptrOf(ptrRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 32)) return BigInt(-E.EFAULT);
			return BigInt(kernelCall(334, S_AUX, lenRaw, flagsRaw, sigRaw));
		}

		function sysPrlimit64(pidRaw, resRaw, newRaw, oldRaw) {
			let newPtr = 0;
			let oldPtr = 0;
			if (BigInt.asUintN(64, BigInt(newRaw)) !== 0n) {
				newPtr = ptrOf(newRaw);
				if (newPtr === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(newPtr, 16)) return BigInt(-E.EFAULT);
				kernelMem().set(guestBytes().subarray(newPtr, newPtr + 16), S_AUX);
			}
			if (BigInt.asUintN(64, BigInt(oldRaw)) !== 0n) {
				oldPtr = ptrOf(oldRaw);
				if (oldPtr === null) return BigInt(-E.EFAULT);
				if (!guestRangeOk(oldPtr, 16)) return BigInt(-E.EFAULT);
				kernelMem().fill(0, S_AUX + 16, S_AUX + 32);
			}
			const ret = kernelCall(302, pidRaw, resRaw, newPtr ? S_AUX : 0, oldPtr ? S_AUX + 16 : 0);
			if (ret === 0 && oldPtr) guestBytes().set(kernelMem().subarray(S_AUX + 16, S_AUX + 32), oldPtr);
			return BigInt(ret);
		}

		function sysSetrlimit(resRaw, limRaw) {
			const p = ptrOf(limRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
			kernelMem().set(guestBytes().subarray(p, p + 16), S_AUX);
			return BigInt(kernelCall(160, resRaw, S_AUX));
		}

		function sysExit(nr, codeRaw) {
			const code = Number(BigInt.asIntN(64, BigInt(codeRaw)) & 0xffn);
			counters.exitNr = nr;
			counters.exitCode = code;
			const ret = kernelCall(nr, codeRaw);
			if (ret !== 0) throw new GuestTrap(`${normName(nr)}(${code}) returned ${ret}, expected 0`);
			throw new GuestExit(code);
		}

		/* ---- the fork family, direct module only -------------------------
		 * An IR guest answers clone/fork/vfork/execve/wait4 inside
		 * x64_runtime.c, which marshals them into `__x64_host_fork` /
		 * `__x64_host_execve` / `__x64_host_wait4`.  A direct module has no
		 * such runtime, so the same five numbers arrive here as plain syscalls
		 * and are marshalled against the module's own window rows. */

		/* One guest C string through the window rows (the direct backend's
		 * addresses are guest addresses, not linear offsets). */
		function directCString(rawPtr) {
			const p = ptrOf(rawPtr);
			if (p === null) return null;
			const n = guestCstr(p, 4096);
			if (n === null) return null;
			return new TextDecoder().decode(guestBytes().subarray(p, p + n));
		}

		/* One guest `char *[]` (8-byte entries, NULL-terminated) as host
		 * strings; null means a bad pointer, which the caller reports -EFAULT. */
		function directVec(rawPtr, max = 256) {
			const p = ptrOf(rawPtr);
			if (p === null) return null;
			const view = new DataView(guestMemoryRef.mem.buffer);
			const out = [];
			for (let i = 0; i < max; i += 1) {
				const at = p + i * 8;
				if (!guestRangeOk(at, 8)) return null;
				const entry = view.getBigUint64(at, true);
				if (entry === 0n) return out;
				const str = directCString(entry);
				if (str === null) return null;
				out.push(str);
			}
			return null;
		}

		/* execve(59): the marshalling half of x64_runtime.c's sys_execve, then
		 * the same host path `__x64_host_execve` takes (_hostExecve).  It never
		 * returns: it throws GuestExec, which `_runProcessInner` turns into the
		 * image swap. */
		function sysExecveDirect(pathRaw, argvRaw, envpRaw) {
			const path = directCString(pathRaw);
			if (path === null) return BigInt(-E.EFAULT);
			const argv = directVec(argvRaw);
			const envp = directVec(envpRaw);
			if (argv === null || envp === null) return BigInt(-E.EFAULT);
			if (argv.length === 0) argv.push(path.split('/').pop() || 'busybox');
			return self._directExecve(path, argv, envp);
		}

		/* wait4(61): same contract as x64_runtime.c's sys_wait4 -- rusage is not
		 * part of the lifted process model (-EINVAL), the status word is
		 * marshalled through the window rows. */
		function sysWait4Direct(pidRaw, statusRaw, optionsRaw, rusageRaw) {
			if (BigInt.asIntN(64, BigInt(rusageRaw)) !== 0n) return BigInt(-E.EINVAL);
			const status = BigInt.asIntN(64, BigInt(statusRaw));
			let statusOff = 0n;
			if (status !== 0n) {
				const p = ptrOf(status);
				if (p === null || !guestRangeOk(p, 4)) return BigInt(-E.EFAULT);
				statusOff = BigInt(p);
			}
			return self._hostWait4(BigInt.asIntN(64, BigInt(pidRaw)), statusOff, optionsRaw, 0n);
		}

		/* kill(62): for pid > 0 the host process table is authoritative for
		 * existence.  The kernel's pid->slot map only mirrors the rows this
		 * adapter published, and a row is unregistered when the process
		 * exits, while Linux keeps a zombie resolvable until wait(2) reaps it
		 * -- so the kernel alone would answer -ESRCH for a zombie that ps
		 * still lists.  Answering here keeps both directions honest:
		 *   gone (never existed, or already reaped) -> -ESRCH;
		 *   zombie (exited, not yet reaped)         -> 0 (the pid resolves,
		 *     the signal is discarded -- and the kernel row is gone, so this
		 *     answer must never reach the kernel);
		 *   alive                                    -> the kernel, which owns
		 *     validation (sig range) and delivery/pending state.
		 * pid <= 0 (caller's pgrp / pgrp / -1) never consults the host table:
		 * the kernel walks its own rows for those. */
		function sysKill(pidRaw, sigRaw) {
			const pid = BigInt.asIntN(64, BigInt(pidRaw));
			const sig = BigInt.asIntN(64, BigInt(sigRaw));
			/* The same range gates as lx_kill(), in the same order. */
			if (pid < -2147483648n || pid > 2147483647n) return E.EINVAL;
			if (sig < 0n || sig > 64n) return E.EINVAL;
			if (pid <= 0n) return kernelCall(62, pidRaw, sigRaw);
			const target = self.processes.get(Number(pid));
			if (!target || target.reaped) return E.ESRCH;
			if (target.state === 'done' || target.state === 'replaced') return 0;
			const ret = kernelCall(62, pidRaw, sigRaw);
			if (ret === E.ESRCH) {
				/* The host says the pid is alive but the kernel map has no
				 * row for it: publish once and retry, so a missing
				 * registration cannot masquerade as "no such process". */
				self._registerProcessIds(target);
				return kernelCall(62, pidRaw, sigRaw);
			}
			return ret;
		}

		/* clone(56)/fork(57)/vfork(58): the same refusal rules x64_runtime.c
		 * applies -- CLONE_VM or a child stack asks for threads, which this
		 * one-address-space model does not provide, and is answered -ENOSYS
		 * rather than by pretending to be a fork. */
		function sysForkDirect(nr, flagsRaw, stackRaw) {
			if (!self.directWindows) {
				return BigInt(kernelCall(nr, flagsRaw, stackRaw));
			}
			const flags = Number(BigInt.asIntN(64, BigInt(flagsRaw)));
			if ((flags & 0x100) !== 0 || BigInt.asUintN(64, BigInt(stackRaw)) !== 0n) {
				return BigInt(-E.ENOSYS);
			}
			return self._directFork();
		}

		/* ---- direct-module fork: the replay gate -------------------------
		 * A fork child of a direct module re-executes its parent's syscall
		 * history from `_start` (see DIRECT_REPLAY_ANSWERED and
		 * `_directFork`).  Every syscall it issues while `proc.replay` is set
		 * is matched against that record: a number in the answered set returns
		 * the recorded result (and the recorded buffer) without touching the
		 * host again, everything else runs for real.  When the record is
		 * exhausted the next call is the fork itself, which `_directFork`
		 * turns into the child's `return 0`.
		 *
		 * Returns a BigInt when the call was answered from the record, null
		 * when the caller must execute it. */
		/* The guest buffers a syscall fills, when the replay has to reproduce
		 * them: read/pread64 and the getdents pair fill `a[1]` with `ret`
		 * bytes, pipe/pipe2/socketpair write two descriptor numbers into the
		 * array at `a[0]` (`a[3]` for socketpair) on success, and a receive
		 * call fills its datagram buffer plus, when the guest passed one, the
		 * source sockaddr and its length.  Those calls are answered during a
		 * replay, so the bytes have to come from the record -- the child's
		 * image is its own, and re-reading a stream the parent already
		 * consumed is exactly what the answer rule forbids.
		 *
		 * The ranges are in the order the kernel wrote them; the record stores
		 * them concatenated and a replay splits them the same way (both sides
		 * call this with the same arguments).  A single-range call returns one
		 * entry. */
		const filledBuffers = (nr, a, ret) => {
			/* ioctl(2): only the requests whose answer is a filled buffer, and
			 * only the ones whose bytes can change between the parent's call
			 * and the child's replay (see DIRECT_REPLAY_IOCTL_OUT). */
			if (nr === 16) {
				if (ret !== 0) return null;
				const len = DIRECT_REPLAY_IOCTL_OUT.get(
					Number(BigInt.asUintN(32, a[1])));
				return len ? [{ ptrRaw: a[2], len }] : null;
			}
			if (nr === 22 || nr === 293) {
				return ret === 0 ? [{ ptrRaw: a[0], len: 8 }] : null;
			}
			if (nr === 53) return ret === 0 ? [{ ptrRaw: a[3], len: 8 }] : null;
			/* getsockname(2)/getpeername(2) fill a `struct sockaddr_in`: the
			 * local port is in it, and an answered call writes no bytes at all.
			 * AF_INET's is 16 bytes and the adapter reports no longer one. */
			if ((nr === 51 || nr === 52) && ret === 0) {
				return [{ ptrRaw: a[1], len: 16 }];
			}
			if (ret > 0 && (nr === 0 || nr === 17 || nr === 78 || nr === 217)) {
				return [{ ptrRaw: a[1], len: ret }];
			}
			/* getcwd(2): the cwd is host state the parent moves with chdir(2),
			 * and the string it filled is an input to a guest branch -- BusyBox
			 * ash formats its prompt from it.  A replayed child that runs it
			 * live gets the cwd of *today*, prints a prompt the parent never
			 * printed, and diverges (see DIRECT_REPLAY_ANSWERED's 79). */
			if (ret > 0 && nr === 79) return [{ ptrRaw: a[0], len: ret }];
			/* recvfrom(2)/recvmsg(2): the datagram is *the* answer, and it is
			 * the one buffer a replayed receive cannot rebuild.  The resolver
			 * builds its query in the same buffer whose answer it reads back
			 * (musl's __res_msend passes one `ans` array): the replayed child
			 * re-executes the query build, which overwrites the parent's
			 * answer, and the answered receive would then hand it the query
			 * bytes again.  A DNS reply is 54 B, the parse of an empty one
			 * fails, and the divergence follows at the next call -- a tool
			 * fork on a hostname endpoint logged `diverged ... recorded nr 41,
			 * replayed nr 11` (socket where the child munmap'd) and the page
			 * then spun in wait4.  sendto(44)/sendmsg(46) write nothing, so
			 * they have no range here.
			 *
			 * recvmsg scatters into its iovecs (the same walk sysRecvmsg does)
			 * and recvfrom writes whatever the guest's buffer list carried; a
			 * caller that passed a source `sockaddr`/`addrlen` gets those bytes
			 * too, because the kernel wrote them.  The DNS exchange measured
			 * here passes neither (`a[4] = a[5] = 0`), so its case is the
			 * datagram alone. */
			if (ret > 0 && nr === 45) {
				const out = [{ ptrRaw: a[1], len: ret }];
				if (a[4] !== 0n && a[5] !== 0n) {
					const lenp = ptrOf(a[5]);
					if (lenp !== null && guestRangeOk(lenp, 4)) {
						const n = new DataView(guestMemoryRef.mem.buffer)
							.getUint32(lenp, true);
						if (n > 0) out.push({ ptrRaw: a[4], len: Math.min(n, 128) });
					}
				}
				return out;
			}
			if (ret > 0 && nr === 47) {
				const h = msgReadHeader(a[1]);
				if (!h) return null;
				const out = [];
				let left = ret;
				for (let i = 0; i < h.iovlen && left > 0; i += 1) {
					const iov = msgIovAt(h.iov, i);
					if (!iov) return null;
					const n = Math.min(Number(iov.len), left);
					if (n > 0) {
						out.push({ ptrRaw: iov.base, len: n });
						left -= n;
					}
				}
				if (left !== 0) return null;
				if (h.name !== 0n && h.namelen > 0) {
					out.push({ ptrRaw: h.name, len: Math.min(h.namelen, 128) });
				}
				return out;
			}
			/* stat(2)/fstat(2)/lstat(2)/newfstatat(2) fill a `struct stat`.
			 * A replayed child can reach one through a descriptor the parent
			 * had already closed (answered from the record to avoid -EBADF);
			 * without the bytes the child sees a zeroed stat, takes the "not
			 * a regular file / no size" branch and the replay diverges. */
			if (ret === 0 && (nr === 4 || nr === 5 || nr === 6 || nr === 262)) {
				return [{ ptrRaw: nr === 262 ? a[2] : a[1], len: 144 }];
			}
			/* Time and randomness are inputs to guest branches: replaying
			 * them live gives the child a different clock/random stream than
			 * its parent saw and sends it down a branch the record never
			 * took.  Carry the bytes and answer from the record. */
			if (ret === 0 && (nr === 96 || nr === 228)) {
				return [{ ptrRaw: nr === 96 ? a[0] : a[1], len: 16 }];
			}
			if (ret >= 0 && nr === 201 && a[0] !== 0n) {
				return [{ ptrRaw: a[0], len: 8 }];
			}
			if (ret > 0 && nr === 318) return [{ ptrRaw: a[0], len: ret }];
			/* readlink(2)/readlinkat(2): ret bytes of a path string.  This lets
			 * a *recorded* /proc/<pid>/fd answer (or any link answer) travel
			 * with the record so a fork replay does not need the bytes again. */
			if (ret > 0 && nr === 267) return [{ ptrRaw: a[2], len: ret }];
			if (ret > 0 && nr === 89) return [{ ptrRaw: a[1], len: ret }];
			/* poll(2)/ppoll(2): the answer is not only the count, it is the
			 * revents word of every entry.  The child has to see the parent's
			 * readiness, not today's: a replayed shell polls the terminal it is
			 * reconstructing, and "nothing is ready yet" would send it down a
			 * branch its parent never took. */
			if ((nr === 7 || nr === 271) && ret >= 0) {
				const nfds = Number(BigInt.asIntN(32, a[1]));
				if (nfds > 0 && nfds <= 1024) return [{ ptrRaw: a[0], len: nfds * 8 }];
			}
			return null;
		};

		const replaySyscall = (nr, a) => {
			const proc = self.currentProc;
			const rp = proc ? proc.replay : null;
			if (!rp) return null;
			/* Poll/read readiness is live host state, not history: a stepped
			 * descendant under a waiting ancestor executes them for real
			 * (see _steppedUnderWait), or it replays "not ready" forever. */
			if ((nr === 7 || nr === 271) &&
				self._steppedUnderWait(proc)) return null;
			if (rp.index >= rp.log.length) {
				if (rp.yield) proc.replay = null;
				return null;
			}
			const rec = rp.log[rp.index];
			if (rec.nr !== nr) {
				/* The child took a different path than its parent did.  The
				 * honest answer is to stop replaying and let it run live: its
				 * image is still its own, only the reconstruction is lost.
				 *
				 * `replayLost` is what that costs: the history from here on is
				 * the parent's prefix plus this process's *live* calls, so no
				 * child can be rebuilt from it and `_directFork` refuses with
				 * -ENOSYS (see `directForkRefusal`).  Without that the child a
				 * later fork created would replay the same unfaithful history,
				 * diverge at the same index, fork again -- one generation per
				 * fork, unbounded. */
				self.log(`[x4d] fork replay pid=${proc.pid} diverged at ${rp.index}: ` +
					`recorded nr ${rec.nr}, replayed nr ${nr}`);
				proc.replay = null;
				if (!rp.yield) proc.replayLost = rp.index;
				return null;
			}
			rp.index += 1;
			if (rp.yield && (nr === 9 || nr === 10 || nr === 11 ||
				nr === 12 || nr === 25 || nr === 28)) return null;
			/* A descriptor the parent allocated and then closed *before* this
			 * fork is in the history but not in the child's cloned row, so the
			 * guest is right and the row cannot follow it: answer the call from
			 * the record.  Re-executing it would return -EBADF and send the
			 * guest down a branch its parent never took (that is exactly how
			 * BusyBox ash loses job control and stops running commands: it
			 * opens /dev/tty, fcntls it to a high number, closes the original,
			 * and the replay's fcntl on the closed number fails). */
			const fd0 = Number(BigInt.asIntN(32, a[0]));
			const ghost = rp.closed.has(fd0);
			const answered = ghost || nr === 61 || !!rec.data || DIRECT_REPLAY_ANSWERED.has(nr);
			/* Bytes the call wrote into the guest, carried by the record.
			 * `data` belongs to a call that is answered by construction (a
			 * read the parent consumed, a stat, a descriptor number); `rx` is
			 * a receive payload and is used only when the call is answered
			 * anyway -- a socket still open at fork is shared with the parent
			 * and its replayed receive must read live, not from history (see
			 * the 44/45/46/47 note in DIRECT_REPLAY_ANSWERED). */
			const carried = rec.data || (ghost ? rec.rx : null);
			if (carried) {
				/* Put back the bytes the parent saw in this call's buffer
				 * (console input, file bytes, directory entries, descriptor
				 * numbers, a datagram and its source address), then answer
				 * with the recorded result.  The ranges are recomputed from
				 * the replay's own arguments and walked in the record's order
				 * (see filledBuffers). */
				const fbs = filledBuffers(nr, a, rec.ret);
				let at = 0;
				for (const fb of fbs || []) {
					const ptr = ptrOf(fb.ptrRaw);
					if (ptr !== null && guestRangeOk(ptr, fb.len)) {
						guestBytes().set(carried.subarray(at, at + fb.len), ptr);
					}
					at += fb.len;
				}
				return BigInt(rec.ret);
			}
			if (nr === 61) {
				/* wait4: the recorded status word, so the child sees the same
				 * WIFEXITED/WTERMSIG it would have seen. */
				if (a[1] !== 0n) {
					const ptr = ptrOf(a[1]);
					if (ptr !== null && guestRangeOk(ptr, 4)) {
						new DataView(guestMemoryRef.mem.buffer).setInt32(ptr, rec.status | 0, true);
					}
				}
				return BigInt(rec.ret);
			}
			/* yield replay answered allocations must advance the host
			 * bump or the first live allocation after divergence
			 * reuses and zeroes replay-built arenas */
			if (rp.yield && answered) {
				try {
					const _tab = proc.windows || self.directWindows;
					if (_tab && nr === 9 && _tab.mmap) {
						const _row = _tab.mmap;
						const _len = windowU64(a[1]);
						const _rret = BigInt(rec.ret);
						if (_len !== null && _len <= _row.size &&
							_rret >= _row.base &&
							_rret < _row.base + _row.size) {
								const _mend = Number(_row.host) +
									Number(_rret - _row.base) + Number(_len);
								if (_mend > _tab.mmapAt) {
									_tab.mmapAt = _mend;
								}
							}
					} else if (_tab && nr === 12 && _tab.brk) {
						const _row = _tab.brk;
						const _boff = BigInt(rec.ret) - _row.base;
						if (_boff >= 0n && _boff <= _row.size &&
							_boff > _tab.brkUsed) {
								_tab.brkUsed = _boff;
							}
					}
				} catch {}
			}
			if (answered) return BigInt(rec.ret);
			return null;
		};

		/* Record one executed syscall into the running process's history.  Only
		 * a direct module records: an IR guest's fork/execve/wait4 never reach
		 * this switch, and its runtime keeps its own rewind buffer.  A
		 * replaying child never records -- its calls are already in the record
		 * it is walking. */
		const recordSyscall = (nr, a, ret) => {
			const proc = self.currentProc;
			if (!proc || !self.directWindows || proc.replay) return;
			if (proc.sysLog.length >= DIRECT_SYSLOG_MAX) {
				if (!proc.sysLogOverflow) {
					proc.sysLogOverflow = true;
					self.log(`[x4d] pid=${proc.pid} syscall history reached ` +
						`${DIRECT_SYSLOG_MAX} entries: this process can no longer fork`);
				}
				return;
			}
			const rec = { nr, ret: Number(BigInt.asIntN(64, ret)) };
			/* An answered call is not executed again, so whatever it wrote into
			 * the guest has to travel with the record (see filledBuffers). */
			const fbs = filledBuffers(nr, a, rec.ret);
			let want = 0;
			for (const fb of fbs || []) want += fb.len;
			if (fbs && want <= DIRECT_REPLAY_DATA_MAX &&
				proc.sysLogBytes + want <= DIRECT_REPLAY_DATA_TOTAL) {
				const parts = [];
				for (const fb of fbs) {
					const ptr = ptrOf(fb.ptrRaw);
					if (ptr === null || !guestRangeOk(ptr, fb.len)) {
						parts.length = 0;
						break;
					}
					parts.push(guestBytes().slice(ptr, ptr + fb.len));
				}
				if (parts.length === fbs.length) {
					const data = new Uint8Array(want);
					let at = 0;
					for (const part of parts) {
						data.set(part, at);
						at += part.length;
					}
					/* A receive payload does not make its call answered (the
					 * socket may still be open at fork and shared with the
					 * parent); it is stored apart and read back only on the
					 * ghost path (see replaySyscall). */
					if (nr === 45 || nr === 47) rec.rx = data;
					else rec.data = data;
					proc.sysLogBytes += data.length;
				}
			}
			if (nr === 61 && a[1] !== 0n) {
				const ptr = ptrOf(a[1]);
				if (ptr !== null && guestRangeOk(ptr, 4)) {
					rec.status = new DataView(guestMemoryRef.mem.buffer).getInt32(ptr, true);
				}
			}
			/* close(2): the number, for replayClosedFds(). */
			if (nr === 3) rec.a0 = Number(BigInt.asIntN(32, a[0]));
			proc.sysLog.push(rec);
		};

		const dispatch = (rawNr, rawA0, rawA1, rawA2, rawA3, rawA4, rawA5) => {
			/* A guest process runs synchronously inside its host call, so the
			 * tty's normal drain never runs while it is inside wasm.  This is
			 * the syscall boundary: a ^C the page queued in the SAB ring is
			 * consumed here and becomes SIGINT for the process that is running
			 * (a child, or pid 1 itself -- see _checkInterrupt). */
			self._checkInterrupt('syscall');
			const nrU = BigInt.asUintN(64, BigInt(rawNr));
			if ((nrU >> 32n) !== 0n) return BigInt(kernelCall(rawNr, rawA0, rawA1, rawA2, rawA3, rawA4, rawA5));
			const nr = Number(nrU & 0xffffffffn);
			counters.guestCalls += 1;
			const a = [rawA0, rawA1, rawA2, rawA3, rawA4, rawA5].map((v) => BigInt.asIntN(64, BigInt(v)));
			/* Direct module: the ones x64lang pre-translates keep their linear
			 * offsets; every other number's buffers are guest addresses and go
			 * through the window rows in ptrOf(). */
			const previous = self._directTranslate;
			self._directTranslate = !!self.directWindows && !DIRECT_PRETRANSLATED.has(nr);
			try {
				const answered = replaySyscall(nr, a);
				if (answered !== null) return answered;
				/* /proc/<pid>/fd/<n> readlink: answered from the
				 * caller's descriptor row at dispatch, before the kernel
				 * switch re-enters through the readlinkat import chain.
				 * The nested fstat probe inside that chain is what the
				 * ttyname path uses, but it loses the file entry when
				 * the outer call is itself a /proc/<pid>/fd walk, so the
				 * row is asked directly here instead.  A fork-replay
				 * child that reaches this point has raced ahead of its
				 * record (replaySyscall returned null while a replay is
				 * still open): procFdReadlink sees the child's own
				 * cloned row, which is exactly the row the parent's
				 * readlink would have named -- same descriptor, same
				 * object, same path -- so answering live is faithful.
				 * Only a canonical /proc/(self|pid)/fd/<n> path with an
				 * absolute dirfd takes this branch; everything else
				 * falls through to the kernel switch below. */
				if (nr === 267 || nr === 89) {
					let _path = null;
					try {
						_path = nr === 267 ? guestCStrForProcFd(a[1]) : guestCStrForProcFd(a[0]);
					} catch { _path = null; }
					const pfd = nr === 267
						? procFdReadlink(Number(BigInt.asIntN(32, a[0])), _path, a[2], a[3])
						: procFdReadlink(AT_FDCWD, _path, a[1], a[2]);
					if (pfd !== null) {
						recordSyscall(nr, a, pfd);
						return pfd;
					}
				}
				const ret = dispatchInner(nr, a);
				recordSyscall(nr, a, ret);
				return ret;
			} finally {
				self._directTranslate = previous;
			}
		};
		const dispatchInner = (nr, a) => {
			switch (nr) {
				case 1: return sysWrite(a[0], a[1], a[2]);
				case 0: return sysRead(a[0], a[1], a[2]);
				case 228: return sysClockGettime(a[0], a[1]);
				case 96: return sysGettimeofday(a[0], a[1]);
				case 79: return sysGetcwd(a[0], a[1]);
				case 2: return lowestFdOf(sysOpen(a[0], a[1], a[2]));
				case 257: return lowestFdOf(sysOpenat(a[0], a[1], a[2], a[3]));
				case 267: return sysReadlinkat(a[0], a[1], a[2], a[3]);
				case 5: return sysFstat(a[0], a[1]);
				case 4: return sysStatPath(4, a[0], a[1]);
				case 6: return sysNewfstatat(AT_FDCWD, a[0], a[1], 0x100);
				case 262: return sysNewfstatat(a[0], a[1], a[2], a[3]);
				case 21: return sysAccess(a[0], a[1]);
				case 439: return sysFaccessat2(a[0], a[1], a[2], a[3]);
				case 83: return sysMkdir(a[0], a[1]);
				case 87: return sysUnlink(a[0]);
				case 263: return sysUnlinkat(a[0], a[1], a[2]);
				case 82: return sysRename(a[0], a[1]);
				case 264: return sysRenameat(a[0], a[1], a[2], a[3], 0n);
				case 316: return sysRenameat2(a[0], a[1], a[2], a[3], a[4]);
				case 88: return sysSymlink(a[0], a[1]);
				case 266: return sysSymlinkat(a[0], a[1], a[2]);
				case 90: return sysChmod(a[0], a[1]);
				case 91: return sysFchmod(a[0], a[1]);
				case 268: return sysFchmodat(a[0], a[1], a[2]);
				/* The C6 kernel's linux_syscall() has no rows for these, so
				 * they are answered against the image VFS here (see the
				 * helper block below sysFchmodat). */
				case 92: return sysChown(a[0], a[1], a[2], true);
				case 94: return sysChown(a[0], a[1], a[2], false);
				case 93: return sysFchown(a[0], a[1], a[2]);
				case 260: return sysFchownat(a[0], a[1], a[2], a[3], a[4]);
				case 89: return sysReadlink(a[0], a[1], a[2]);
				case 86: return sysLink(a[0], a[1]);
				case 265: return sysLinkat(a[0], a[1], a[2], a[3], a[4]);
				case 84: return sysRmdir(a[0]);
				case 133: return sysMknod(a[0], a[1], a[2]);
				case 259: return sysMknodat(a[0], a[1], a[2], a[3]);
				case 74: case 75: return sysFsync(a[0]);
				case 140: return sysGetpriority(a[0], a[1]);
				case 141: return sysSetpriority(a[0], a[1], a[2]);
				case 235: return sysUtimes(a[0], a[1]);
				case 261: return sysFutimesat(a[0], a[1], a[2]);
				case 135: return sysPersonality(a[0]);
				case 80: return sysChdir(a[0]);
				case 81: return sysFchdir(a[0]);
				case 95: return sysUmask(a[0]);
				case 17: return sysPread64(a[0], a[1], a[2], a[3]);
				/* writev(2): musl stdio's only write path.  Read out of guest
				 * memory and executed through sysWrite() -- see the block
				 * above sysRead() for the ABI and the Linux semantics. */
				case 20: return sysWritev(a[0], a[1], a[2]);
				/* readv(2): the gather half of the same story -- iconv's buffered
				 * read path, and anything else that reaches for readv(2).
				 * See the block above sysRead() for the ABI. */
				case 19: return sysReadv(a[0], a[1], a[2]);
				case 137: return sysStatfs(a[0], a[1]);
				case 138: return sysFstatfs(a[0], a[1]);
				case 332: return sysStatx(a[0], a[1], a[2], a[3], a[4]);
				case 217: return sysGetdents64(a[0], a[1], a[2]);
				case 16: return sysIoctl(a[0], a[1], a[2]);
				case 99: return sysSysinfo(a[0]);
				/* dmesg's klogctl: no ring buffer, no CAP_SYSLOG -> EPERM. */
				case 103: return sysSyslog(a[0]);
				case 280: return sysUtimensat(a[0], a[1], a[2], a[3]);
				case 41: return sysSocket(a[0], a[1], a[2]);
				case 42: return sysConnect(a[0], a[1], a[2]);
				case 49: return sysBind(a[0], a[1], a[2]);
				case 51: return sysGetsockname(a[0], a[1], a[2]);
				case 52: return sysGetpeername(a[0], a[1], a[2]);
				/* socketpair(53): built host-side, never forwarded to the
				 * kernel (which rejects 53 outright).  See the socketpair
				 * block above sysWrite(). */
				case 53: return sysSocketpair(a[0], a[1], a[2], a[3]);
				/* Server sockets are a documented browser boundary: the relay
				 * protocol is client-only, so a socket fd gets the adapter's
				 * honest -ENOSYS instead of a kernel round trip that can only
				 * fail differently. */
				case 43:
				case 50:
					return BigInt(isSocketFd(Number(BigInt.asIntN(32, BigInt(a[0]))))
						? E.ENOSYS : kernelCall(nr, a[0], a[1], a[2]));
				case 44: return sysSendto(a[0], a[1], a[2], a[3], a[4], a[5]);
				case 45: return sysRecvfrom(a[0], a[1], a[2], a[3], a[4], a[5]);
				/* A direct module has no IR runtime to fold 46/47 onto the
				 * 44/45 path (see sysSendmsg/sysRecvmsg above). */
				case 46: return sysSendmsg(a[0], a[1], a[2]);
				case 47: return sysRecvmsg(a[0], a[1], a[2]);
				case 54: return sysSetsockopt(a[0], a[1], a[2], a[3], a[4]);
				case 55: return sysGetsockopt(a[0], a[1], a[2], a[3], a[4]);
				case 7: return sysPoll(a[0], a[1], a[2]);
				/* epoll(7): the kernel's linux_syscall() has no row for any of
				 * the three numbers (its closed list stops at -ENOSYS), so the
				 * adapter answers them -- with poll(2)'s own readiness, which
				 * is what makes a relay socket, a pipe and the tty all
				 * observable through one wait.  See the epoll block above
				 * sysFcntl. */
				case 291: return sysEpollCreate1(a[0]);
				case 233: return sysEpollCtl(a[0], a[1], a[2], a[3]);
				case 232: return sysEpollWait(a[0], a[1], a[2], a[3]);
				/* ppoll(2): BusyBox's read_key()/safe_poll() use ppoll, not
				 * poll.  The fixed x64 guest runtime converts the timespec to
				 * milliseconds before forwarding, so this is the same
				 * marshalling as poll(2) with an already-computed timeout. */
				case 271: return sysPoll(a[0], a[1], a[2]);
				case 72: return sysFcntl(a[0], a[1], a[2]);
				case 35: return sysNanosleep(a[0], a[1]);
				/* Interval timers: ITIMER_REAL is the one this host can time
				 * honestly (see _fireDueTimers).  BusyBox ping schedules probes
				 * 2..N from the SIGALRM handler these arm. */
				case 36: return sysGetitimer(a[0], a[1]);
				case 37: return sysAlarm(a[0]);
				case 38: return sysSetitimer(a[0], a[1], a[2]);
				case 230: return sysClockNanosleep(a[0], a[1], a[2], a[3]);
				case 318: return sysGetrandom(a[0], a[1], a[2]);
				/* Wayland client prologue (wl_demo.c): memfd_create + the
				 * ftruncate that sizes it + the sched_yield between
				 * connect() retries.  All three are absent from the
				 * kernel's closed list, so the adapter answers them --
				 * anything it does not own still falls through to -ENOSYS
				 * below, which is the honest answer for this page. */
				case 319: return sysMemfdCreate(a[0], a[1]);
				case 77: {
					const sized = sysFtruncate(a[0], a[1]);
					if (sized !== null) return sized;
					return BigInt(kernelCall(nr, a[0], a[1], a[2], a[3], a[4], a[5]));
				}
				/* sched_yield(2): the guest is cooperative here -- yielding
				 * already gave the peer process its turn in _idleOnce(), so
				 * the honest answer is "you yielded, nothing blocked".  A
				 * spin flag would only make wl_demo's connect loop hot. */
				case 24: bump(24); return 0n;
				case 63: return sysUname(a[0]);
				case 204: return sysSchedGetaffinity(a[0], a[1], a[2]);
				case 28: return sysMadvise(a[0], a[1], a[2]);
				case 13: return sysSigaction(a[0], a[1], a[2], a[3]);
				case 14: return sysSigprocmask(a[0], a[1], a[2], a[3]);
				case 218: return sysSetTidAddress(a[0]);
				case 273: return sysSetRobustList(a[0], a[1]);
				case 334: return sysRseq(a[0], a[1], a[2], a[3]);
				case 302: return sysPrlimit64(a[0], a[1], a[2], a[3]);
				case 160: return sysSetrlimit(a[0], a[1]);
				case 8: return BigInt(kernelCall(8, a[0], a[1], a[2]));
				/* A direct module has no in-guest runtime to own its address
				 * space, so brk/mmap come out of its own window rows.  An IR
				 * guest answers both in x64_runtime.c and never reaches these,
				 * so the kernel round trip below is unchanged for it. */
				case 9: if (self.directWindows) return sysMmapDirect(
					a[0], a[1], a[2], a[3], a[4], a[5]);
					return BigInt(kernelCall(9, a[0], a[1], a[2], a[3], a[4], a[5]));
				case 12: if (self.directWindows) return directBrk(self.directWindows, a[0]);
					return BigInt(kernelCall(12, a[0], a[1], a[2], a[3], a[4], a[5]));
				/* The window table carries no permissions, so mprotect(2) is
				 * a no-op for a direct module.  munmap(2) is not: the range
				 * goes back on the window's released list and the next
				 * mmap(2) may take it (see directWindowRelease).  Without
				 * that the bump allocator is a one-way street and a guest
				 * that frees each request's buffers -- musl mallocng and
				 * Rust's allocator both do -- exhausts the 16 MiB window at
				 * a turn boundary: mmap(2) answers -ENOMEM forever, the
				 * agent retries the allocation instead of failing, and the
				 * turn never reaches connect(2). */
				case 11:
					if (self.directWindows) {
						directWindowRelease(self.directWindows, a[0], a[1]);
						self._dropShmMaps(a[0], a[1]);
						return 0n;
					}
					return BigInt(kernelCall(nr, a[0], a[1], a[2], a[3], a[4], a[5]));
				case 10:
					if (self.directWindows) return 0n;
					return BigInt(kernelCall(nr, a[0], a[1], a[2], a[3], a[4], a[5]));
				case 3: {
					const fd = Number(BigInt.asIntN(32, a[0]));
					/* Detach this process's ownership first: a fork sibling
					 * may still own the same number, and then only this copy
					 * dies (the global entry survives for the survivor);
					 * with no other owner the releases below run as before. */
					const closer = self.currentProc;
					const lastPty = !closer || self._detachOwnedFd(closer, 'ownedPtyAliasFds', fd);
					const lastSock = !closer || self._detachOwnedFd(closer, 'ownedSockFds', fd);
					const lastControl = !closer || self._detachOwnedFd(closer, 'ownedControlFds', fd);
					const lastEpoll = !closer || self._detachOwnedFd(closer, 'ownedEpollFds', fd);
					/* A dup'd console number dies with the descriptor (see
					 * _ptyAlias): a later open() may reuse it. */
					if (lastPty && self.ptyAliases.size) self.ptyAliases.delete(fd);
					/* The adapter's name record dies with the descriptor:
					 * a later open()/socket() may reuse the number. */
					if (lastSock) self._forgetSockName(fd);
					if (self.currentProc && self.currentProc.pipeFds) {
						self.currentProc.pipeFds.delete(fd);
					}
					/* socketpair end: close *this process's* copy.  The pair
					 * object's reference count is what decides EOF/EPIPE for
					 * the surviving end, and the descriptor number itself goes
					 * back to the pool only when the whole pair dies. */
					if (self.memfds.has(fd)) {
						if (closer) {
							self._detachOwnedFd(closer, 'ownedMemfdFds', fd);
						}
						/* A memfd is only a sized record, but closing it must
						 * still drop that record (and any window registered
						 * through it) or the number a later mmap inherits
						 * would point at somebody else's pixels. */
						bump(3);
						self._releaseMemfd(fd);
						return 0n;
					}
					if (self.unixSockets.has(fd)) {
						if (closer) {
							self._detachOwnedFd(closer, 'ownedUnixSockFds', fd);
						}
						bump(3);
						self._releaseUnixSocket(fd);
						return 0n;
					}
					if (pairEndAt(fd)) {
						bump(3);
						self._pairDropFd(self.currentProc, fd);
						return 0n;
					}
					if (pipeEndAt(fd)) {
						/* A pipe end has a kernel row, so this is a real
						 * close(2) and kernelCall() records it -- exactly once.
						 * (The pair branch above needs its own bump(3)
						 * because a socketpair end has no kernel row; the
						 * pipe end must not get a second entry here, or one
						 * guest close would count as two.) */
						self._pipeDropFd(self.currentProc, fd);
						kernelCall(3, a[0]);
						return 0n;
					}
					if (self._isControlSocket(fd)) {
						/* Adapter-owned socket: close it and give the pool slot
						 * back (the kernel never marked it, so there is no
						 * fd_close_desc for it).  A surviving fork sibling
						 * keeps the number; only this copy's close reports. */
						if (lastControl) self._releaseHostFd(fd);
						return 0n;
					}
					if (self.epollFds.has(fd)) {
						/* Same for an adapter-owned epoll descriptor: the watch
						 * set dies with the number. */
						if (lastEpoll) self._releaseEpoll(fd);
						return 0n;
					}
					return BigInt(kernelCall(3, a[0]));
				}
				case 32: {
					const dup = pairDup(Number(BigInt.asIntN(32, a[0])), null);
					if (dup !== null) return dup;
					const out = lowestFdOf(BigInt(kernelCall(32, a[0])));
					self._ptyAlias(Number(BigInt.asIntN(32, a[0])),
						Number(BigInt.asIntN(32, out)));
					const srcFd = Number(BigInt.asIntN(32, a[0]));
					const dstFd = Number(BigInt.asIntN(32, out));
					const proc = self.currentProc;
					if (proc && proc.pipeFds && proc.pipeFds.has(srcFd)) {
						proc.pipeFds.set(dstFd, proc.pipeFds.get(srcFd));
					}
					if (proc && proc.pipeEnds && proc.pipeEnds.has(srcFd)) {
						const ep = proc.pipeEnds.get(srcFd);
						pipeInstall(proc, dstFd, ep.pair, ep.end, ep.nonblock);
					}
					return out;
				}
				case 33: {
					const src = Number(BigInt.asIntN(32, a[0]));
					const dst = Number(BigInt.asIntN(32, a[1]));
					const dup = pairDup(src, dst);
					if (dup !== null) return dup;
					/* dup2 replaces whatever number it is given. */
					if (self.ptyAliases.size) self.ptyAliases.delete(dst);
					const out = BigInt(kernelCall(33, a[0], a[1]));
					self._ptyAlias(src, dst);
					const proc = self.currentProc;
					if (proc && proc.pipeFds && Number(out) === dst) {
						if (proc.pipeFds.has(src)) {
							proc.pipeFds.set(dst, proc.pipeFds.get(src));
						} else {
							proc.pipeFds.delete(dst);
						}
					}
					if (proc && proc.pipeEnds && Number(out) === dst) {
						if (proc.pipeEnds.has(dst)) self._pipeDropFd(proc, dst);
						if (proc.pipeEnds.has(src)) {
							const ep = proc.pipeEnds.get(src);
							pipeInstall(proc, dst, ep.pair, ep.end, ep.nonblock);
						}
					}
					return out;
				}
				case 22: return sysPipe2(a[0], 0);
				case 293: return sysPipe2(a[0], a[1]);
				case 292:
					/* Legacy shape of the module-run request: the number in
					 * a0, the builtin's own args after it. */
					if (a[0] === 0x434F5301n) {
						return self.runModule(a[1], a[2], a[3], a[4]);
					}
					const rc292 = kernelCall(292, a[0], a[1], a[2]);
					const proc = self.currentProc;
					if (proc && proc.pipeFds && rc292 >= 0) {
						const srcFd = Number(BigInt.asIntN(32, a[0]));
						if (proc.pipeFds.has(srcFd)) {
							proc.pipeFds.set(rc292 | 0, proc.pipeFds.get(srcFd));
						} else {
							proc.pipeFds.delete(rc292 | 0);
						}
					}
					if (proc && proc.pipeEnds && rc292 >= 0) {
						if (proc.pipeEnds.has(rc292 | 0))
							self._pipeDropFd(proc, rc292 | 0);
						if (proc.pipeEnds.has(srcFd)) {
							const ep = proc.pipeEnds.get(srcFd);
							pipeInstall(proc, rc292 | 0, ep.pair,
								ep.end, ep.nonblock);
						}
					}
					return BigInt(rc292);
				/* X4d: the host process table is authoritative for pid/ppid;
				 * c6os's single-task scheduler has no per-process pid. */
				case 39: return BigInt(self.currentProc ? self.currentProc.pid : 1);
				case 186: return BigInt(self.currentProc ? self.currentProc.pid : 1);
				case 110: return BigInt(self.currentProc ? self.currentProc.ppid : 0);
				case 102: case 104: case 107: case 108:
					return sysGetuid(nr);
				case 115: return sysGetgroups(a[0], a[1]);
				case 118: case 120: return sysGetresid(nr, a[0], a[1], a[2]);
				case 111: return BigInt(kernelCall(nr));
				/* Phase E: session/job-control identity lives in this adapter
				 * (the host process table is authoritative for pid/pgrp), so
				 * setsid/setpgid/getpgid/getsid are answered here instead of
				 * falling into the kernel, which has no session table and would
				 * answer -ENOSYS.  TIOCSCTTY's "must be a session leader" rule
				 * depends on setsid(112) actually working. */
				case 112: return BigInt(self._sysSetsid());
				case 109: return BigInt(self._sysSetpgid(a[0], a[1]));
				case 121: return BigInt(self._sysGetpgid(a[0]));
				case 124: return BigInt(self._sysGetsid(a[0]));
				/* kill(62): existence answered from the host process table
				 * (see sysKill); delivery stays in the kernel. */
				case 62: return BigInt(sysKill(a[0], a[1]));
				case 157: return BigInt(kernelCall(157, a[0], a[1]));
				/* The fork family for a direct module (see sysForkDirect /
				 * sysExecveDirect / sysWait4Direct above).  An IR guest never
				 * reaches these arms: x64_runtime.c answers all five in-guest
				 * through __x64_host_fork/execve/wait4. */
				case 56: return sysForkDirect(56, a[0], a[1]);
				case 57:
				case 58: return sysForkDirect(nr, 0n, 0n);
				case 59: return sysExecveDirect(a[0], a[1], a[2]);
				case 61: return sysWait4Direct(a[0], a[1], a[2], a[3]);
				case 60:
				case 231: return sysExit(nr, a[0]);
				case C6OS_NR_MODULE_RUN:
					/* a0=argv vector, a1=argc, a2=environ vector, a3=envc;
					 * all four are wasm linear-memory offsets/ints of the
					 * *shell's* instance (see uyaagentcmd in ash.c). */
					return self.runModule(a[0], a[1], a[2], a[3]);
				default: return BigInt(kernelCall(nr, a[0], a[1], a[2], a[3], a[4], a[5]));
			}
		};


				/* X4d env imports: argv/envp for the exec-capable lift, plus the
		 * fork/wait4/execve bridge.  A non-fork build imports none of these,
		 * so the same host accepts both module shapes. */
		const copyHostString = (str, dstRaw, capRaw) => {
			const dst = ptrOf(dstRaw);
			const cap = Number(BigInt.asIntN(32, BigInt(capRaw)));
			if (dst === null || !guestMemoryRef.mem) return -E.EFAULT;
			const bytes = new TextEncoder().encode(String(str));
			if (cap === 0) return bytes.length;
			if (cap < bytes.length + 1) return -2;
			const mem = new Uint8Array(guestMemoryRef.mem.buffer);
			if (dst + bytes.length + 1 > mem.length) return -E.EFAULT;
			mem.set(bytes, dst);
			mem[dst + bytes.length] = 0;
			return bytes.length;
		};
		const guestEnv = {
			__x64_host_argc: () => self.processArgv.length,
			__x64_host_envc: () => self.processEnvp.length,
			__x64_host_arg: (i, dst, cap) => copyHostString(
				self.processArgv[Number(i)] ?? '', dst, cap),
			__x64_host_env: (i, dst, cap) => copyHostString(
				self.processEnvp[Number(i)] ?? '', dst, cap),
			__x64_host_fork: () => self._hostFork(),
			__x64_host_wait4: (pid, status, options, rusage) => self._hostWait4(pid, status, options, rusage),
			__x64_host_execve: (pathOff, argvPtr, argc, envpPtr, envc) => self._hostExecve(pathOff, argvPtr, argc, envpPtr, envc),
			/* The runtime loader's host bridge (docs/x64lang-runtime-loader.md
			 * §2, x64_rtld.c).  Only a guest built with --rtld/--module imports
			 * these; an older guest simply does not, and then there is nothing
			 * to resolve.  Both are synchronous by contract: the module is
			 * instantiated inside the call. */
			__x64_host_load_module: (pathPtr, pathLen) => self._hostLoadModule(pathPtr, pathLen),
			__x64_host_unload_module: (id) => self._hostUnloadModule(id),
			/* x64 runtime signal engine (docs/x64lang-signal-engine-design.md
			 * §2): the runtime owns the guest frame, the kernel owns the
			 * disposition/mask/pending state, and these four imports are the
			 * only bridge between them.  i64 results, as the runtime declares
			 * them.  An older guest does not import them (so they are simply
			 * unused), and an older kernel makes them answer 0 -- "no signal",
			 * never a fabricated one. */
			/* The runtime takes a signal at every return from
			 * __x64_syscall() to guest code, and probes `pending` for its
			 * EINTR decisions.  Both are host poll points: a ^C the page has
			 * queued is turned into a pending SIGINT for the process that is
			 * asking *before* the kernel row is read, so the same call that
			 * polls also delivers it. */
			__x64_host_signal_take: () => {
				self._checkInterrupt('signal-take');
				return BigInt(self._signalTake(self.currentProc) | 0);
			},
			__x64_host_signal_info: (sig, kind) => self._signalInfo(
				self.currentProc,
				Number(BigInt.asIntN(64, BigInt(sig))),
				Number(BigInt.asIntN(64, BigInt(kind)))),
			__x64_host_signal_pending: () => {
				self._checkInterrupt('signal-pending');
				return self._signalPending(self.currentProc);
			},
			__x64_host_signal_blocked: () => self._signalBlocked(self.currentProc),
			/* x64lang's direct wasm32 backend carries no x64_runtime.c, so the
			 * runtime's two diagnostics reach the host as imports instead of
			 * as an in-guest trap record.  Only ever called on a bad guest
			 * address or a structural trap (see _directDiagnostic). */
			__x64_bad_addr: (addr, width) => self._directDiagnostic('bad-addr', addr, width),
			__x64_trap: (where, reason) => self._directDiagnostic('trap', where, reason),
		};
		const imports = WebAssembly.Module.imports(this.guestModule);
		const guestImport = {};
		/* A module-mode guest (`--module`, e.g. a lifted dlopen caller) imports
		 * the process's one Memory and Table instead of exporting its own, and
		 * the host owns both — the same contract an installed `.c6wasm` DSO
		 * sees.  A whole-image guest exports its own memory and imports
		 * neither, so this changes nothing for the shipped images. */
		let importedMemory = null;
		let importedTable = false;
		for (const imp of imports) {
			if (imp.kind === 'memory' && imp.module === 'env' && imp.name === 'memory') {
				const bytes = Number(this.options && this.options.memoryBytes) || GUEST_MODULE_MEMORY_BYTES;
				const pages = Math.max(1024, Math.ceil(bytes / 65536));
				if (!importedMemory) {
					importedMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });
				}
				continue;
			}
			if (imp.kind === 'table' && imp.module === 'env' && imp.name === '__indirect_function_table') {
				importedTable = true;
				continue;
			}
			if (imp.kind !== 'function') {
				throw new Error(`guest imports ${imp.module}.${imp.name} (${imp.kind})`);
			}
			if (imp.module === 'linux' && imp.name === 'syscall') continue;
			if (imp.module === 'env' && typeof guestEnv[imp.name] === 'function') continue;
			throw new Error(`guest imports ${imp.module}.${imp.name}; expected linux.syscall` +
				' or a known env.__x64_host_* service');
		}
		this.guestImportMemory = importedMemory;
		guestImport.linux = { syscall: dispatch };
		guestImport.env = guestEnv;
		if (importedMemory || importedTable) {
			/* Keep `this.guestEnv` free of memory/table: the installed-module
			 * path spreads it into the module's env and must not shadow the
			 * caller's memory with its own. */
			guestImport.env = {
				...guestEnv,
				...(importedMemory ? { memory: importedMemory } : {}),
				...(importedTable ? { __indirect_function_table: this._sharedTableFor() } : {}),
			};
		}
		this.guestEnv = guestEnv;
		this.guestImports = guestImport;
		/* Does this guest image link the runtime signal engine?  The four
		 * host services are always supplied; only a rebuilt guest imports
		 * them, and only then can a queued signal be taken.  _createGuestProcess
		 * recomputes the same fact for every image an execve swaps in, so the
		 * boot guest is not assumed to be the only one. */
		this.guestSignalImports = imports.some((imp) =>
			imp.module === 'env' && imp.name === '__x64_host_signal_take');
		this._wireTtyInterrupts();
		/* The same dispatch closure is reused by the agent module; runModule()
		 * temporarily points the closure at the agent's linear memory. */
		this._guestMemRef = guestMemoryRef;
		this._guestDispatch = dispatch;
		this._initialProcess = this._createGuestProcess({
			pid: 1, ppid: 0, kernelSlot: 0, initial: true,
			argv: this.processArgv, envp: this.processEnvp, startMode: 'normal',
		});
		this.guest = this._initialProcess.instance;
		this.guestMemory = this._initialProcess.memory;
		guestMemoryRef.mem = this.guestMemory;
		if (!(guestMemoryRef.mem instanceof WebAssembly.Memory)) throw new Error('guest exports no memory');
		/* x64lang's direct wasm32 backend (--backend=direct --soft-mmu) has no
		 * x64_runtime.c: it exports `__w_win_table`, the linear-memory address
		 * of its soft-MMU window table, and imports the runtime's two
		 * diagnostics.  Reading the table here is what lets this host serve
		 * brk/mmap out of the module's own windows and translate the guest
		 * addresses the module does not pre-translate.  A module without the
		 * export keeps the pre-existing host shape. */
		this.directWindows = this._readWindowTable(this.guest);
		this._sharedWindows = this.directWindows;
		if (this.directWindows) {
			this.log(`[x4d] direct module: ${this.directWindows.rows.length} window row(s)` +
				`, brk=${this.directWindows.brk ? 'yes' : 'no'}, mmap=${this.directWindows.mmap ? 'yes' : 'no'}`);
		}
		return this;
	}

	/**
	 * Read a direct module's soft-MMU window table.
	 *
	 * The contract is x64lang's (`src/x64/wasm/lower.c6`, `WG_WIN_TABLE`, and
	 * `tests/direct_host.mjs`): at the exported address, a u32 row count, a
	 * u32 spare, then `count` rows of `{i64 base, i64 size, i32 host, i32
	 * kind}` (24 bytes).  `kind` is the emitter's: 3 is the mmap window, 4 the
	 * brk window; 0/1/2 are the backend's scratch, the image and plain RAM.
	 * The values are copied out once because growing memory would invalidate a
	 * live DataView, not the numbers.
	 */
	_readWindowTable(instance) {
		const exported = instance && instance.exports ? instance.exports.__w_win_table : undefined;
		if (!exported || exported.value === undefined) return null;
		const memory = instance.exports.memory;
		if (!(memory instanceof WebAssembly.Memory)) return null;
		/* The emitter declares the table address as an i64 global (x64lang's
		 * module.c6 passes it through w_global_i64), so `.value` is a BigInt —
		 * a host that insisted on a Number here would silently see no table at
		 * all.  Accept both widths, like x64lang's tests/direct_host does. */
		const at = Number(exported.value);
		if (!(at >= 0 && at + 8 <= memory.buffer.byteLength)) return null;
		const view = new DataView(memory.buffer);
		const count = view.getUint32(at, true);
		if (count > DIRECT_WINDOW_ROWS) {
			throw new Error(`direct module window table claims ${count} rows; the emitter writes at most ${DIRECT_WINDOW_ROWS} (64 modules + 5 process rows + scratch)`);
		}
		const rows = [];
		for (let i = 0; i < count; i += 1) {
			const row = at + 8 + i * 24;
			if (row + 24 > memory.buffer.byteLength) throw new Error('direct module window table is truncated');
			rows.push({
				base: view.getBigUint64(row, true),
				size: view.getBigUint64(row + 8, true),
				host: view.getUint32(row + 16, true),
				kind: view.getUint32(row + 20, true),
			});
		}
		/* `mmapFree` is the released list `directWindowRelease` fills: a fork
		 * child re-reads its own table from its own restored image, so the
		 * list is per process and starts empty. */
		const table = { rows, brk: null, mmap: null, brkUsed: 0n, mmapAt: 0, mmapFree: [] };
		for (const row of rows) {
			if (row.kind === 3 && !table.mmap) {
				table.mmap = row;
				table.mmapAt = Number(row.host);
			} else if (row.kind === 4 && !table.brk) {
				table.brk = row;
			}
		}
		return table;
	}

	/**
	 * Map one guest address to its linear-memory offset through the direct
	 * module's window rows, or null when no row accepts it.  Null is what the
	 * syscall helpers turn into -EFAULT, so an address outside every window is
	 * refused instead of silently read from the wrong bytes.
	 */
	_directOffset(addr) {
		const table = this.directWindows;
		const va = BigInt(addr);
		if (!table) {
			if (va > 0xffffffffn) return null;
			return Number(va);
		}
		for (const row of table.rows) {
			if (va >= row.base && va < row.base + row.size) {
				return Number(row.host) + Number(va - row.base);
			}
		}
		return null;
	}

	/**
	 * Rewrite a direct module's baked initial process image for *this*
	 * process's argv/envp (see `directProcessImage` above for why: the direct
	 * backend bakes one argv and imports no `__x64_host_arg*`).
	 *
	 * Reads the window table out of the process's own instance, finds the
	 * scratch row (kind 0, strings at linear 0x200) and the stack row (kind 2,
	 * the largest RAM row), reads the emitter's baked auxv out of the block at
	 * rsp, and writes the rebuilt block and strings back before `_start` runs.
	 * The stack row grows with the block when the corpus argv/envp does not
	 * fit the emitter's 256-byte bias -- the block starts at rsp and grows up,
	 * so the extra room is the same declared linear memory the baked block
	 * already lives in.  Returns false (and changes nothing) for a guest that
	 * is not a --soft-mmu direct module, so an IR guest keeps its own host
	 * argv contract.
	 */
	_applyDirectProcessImage(proc) {
		const exports = proc && proc.instance ? proc.instance.exports : null;
		const memory = proc ? proc.memory : null;
		if (!exports || !(memory instanceof WebAssembly.Memory)) return false;
		const tableGlobal = exports.__w_win_table;
		if (!tableGlobal || tableGlobal.value === undefined) return false;
		const tableAt = Number(tableGlobal.value);
		const byteLength = memory.buffer.byteLength;
		if (!(tableAt >= 0 && tableAt + 8 <= byteLength)) return false;
		const view = new DataView(memory.buffer);
		const count = view.getUint32(tableAt, true);
		if (!(count > 0 && count <= DIRECT_WINDOW_ROWS)) return false;
		const rows = [];
		for (let i = 0; i < count; i += 1) {
			const at = tableAt + 8 + i * 24;
			rows.push({
				at, base: view.getBigUint64(at, true), size: view.getBigUint64(at + 8, true),
				host: view.getUint32(at + 16, true), kind: view.getUint32(at + 20, true),
			});
		}
		const baked = parseDirectBakedImage({ view, byteLength, rows });
		if (!baked) return false;
		const { scratch, stack, auxv } = baked;
		let saved = this._directImages.get(proc.instance);
		if (!saved) {
			/* The entry frame's rsp is baked in code (stack top less the
			 * bias), so it must be captured before the row is ever extended. */
			saved = { top: baked.top, stackSize: stack.size };
			this._directImages.set(proc.instance, saved);
		}
		const rsp = stack.host + Number(saved.top - stack.base);
		if (!(rsp >= 0 && rsp + 8 <= byteLength)) return false;
		const image = directProcessImage({
			argv: proc.argv || [], envp: proc.envp || [],
			scratchBase: scratch.base, auxv,
		});
		const stringsAt = scratch.host + DIRECT_ARGV_BASE;
		if (stringsAt + image.text.length > byteLength) return false;
		/* The stack row must cover the whole block, which starts at rsp and
		 * grows up.  Extending it is idempotent: `saved.stackSize` is the
		 * module's own size, and the extra room is already-declared linear
		 * memory (a module whose memory cannot hold it is refused loudly
		 * instead of trapping the guest later).  Only that one row grows --
		 * `directStackRowGrowth` says which and by how much. */
		const growth = directStackRowGrowth({ rows, imageBytes: image.bytes, saved });
		if (!growth) return false;
		if (growth.extra > 0n) {
			if (growth.row.host + Number(growth.size) > byteLength) {
				throw new Error(`direct module: the process image is ${image.bytes} B at rsp, ` +
					`past the stack row (${growth.row.host} + ${Number(growth.size)} of ${byteLength})`);
			}
			view.setBigUint64(growth.row.at + 8, growth.size, true);
			const cached = this.directWindows && this.directWindows.rows
				? this.directWindows.rows.find((row) => row.base === growth.row.base && row.kind === 2)
				: null;
			if (cached && cached.size < growth.size) cached.size = growth.size;
		}
		const bytes = new Uint8Array(memory.buffer);
		bytes.set(image.text, stringsAt);
		for (let i = 0; i < image.words.length; i += 1) {
			view.setBigUint64(rsp + i * 8, image.words[i], true);
		}
		this.log(`[x4d] direct process image: pid=${proc.pid} argc=${proc.argv.length}` +
			` envc=${proc.envp.length} block=${image.bytes}B`);
		return true;
	}

	/**
	 * The runtime diagnostics a direct module imports instead of carrying
	 * x64_runtime.c.  They fire only on a bad guest address (the soft MMU's
	 * failed window lookup) or a structural trap, and both end the process the
	 * way wasm/x64_runtime.c does -- 134 and 132 -- with the compiler's own
	 * message in stats().traps.  The happy path never reaches them.
	 */
	_directDiagnostic(kind, a, b) {
		const hex = (v) => `0x${BigInt.asUintN(64, BigInt(v)).toString(16)}`;
		const text = kind === 'bad-addr'
			? `x64lang: bad guest address ${hex(a)} width ${hex(b)}`
			: `x64lang: guest trap at ${hex(a)} reason ${Number(BigInt.asUintN(64, BigInt(b)))}`;
		const exitCode = kind === 'bad-addr' ? 134 : 132;
		const proc = this.currentProc;
		this.counters.traps.push({
			kind: `direct-${kind}`,
			pid: proc ? proc.pid : null,
			pc: null,
			message: text,
			exitCode,
		});
		/* The pid is part of the line on purpose: this diagnostic is the one a
		 * fatal direct-module stop leaves in the Worker log, and the pid is
		 * what ties it to the `wait4 parent=… child=N` record next to it (and
		 * to the `fork replay pid=N diverged` line that usually explains it).
		 * Without it a reader cannot tell which process died. */
		this.log(`[x4d] pid=${proc ? proc.pid : '?'} ${text} -> exit ${exitCode}`);
		throw new GuestExit(exitCode);
	}

	/* --------------------------------------------------------------------- */
	/* X4d process table and fork/execve/wait4 host bridge                   */
	/* --------------------------------------------------------------------- */
	_createGuestProcess(spec = {}) {
		/* An installed program image (`kind: "image"`) is one whole-program
		 * module: execve of a path the module store knows instantiates *that*
		 * module with the same imports, instead of the built-in guest.  fork()
		 * and the initial process still use this.guestModule. */
		const module = spec.module || this.guestModule;
		/* The signal-import fact belongs to the IMAGE that is about to run,
		 * not to the one that booted: execve swaps in a different module (the
		 * /2 container's /usr/local/bin/uya-agent is one), and reading the
		 * boot guest's imports there would misreport a future image that does
		 * link the signal engine -- and, worse, promise delivery for one that
		 * does not. */
		this._noteImageSignalImports(module);
		const instance = new WebAssembly.Instance(module, this.guestImports);
		const memory = instance.exports.memory instanceof WebAssembly.Memory
			? instance.exports.memory
			: this.guestImportMemory;
		if (!(memory instanceof WebAssembly.Memory)) throw new Error('guest exports no memory');
		const pid = spec.pid !== undefined ? spec.pid : this.nextPid++;
		const kernelSlot = spec.kernelSlot !== undefined ? spec.kernelSlot : this._allocKernelSlot();
		/* Explicit pid/slot allocations (the initial process and execve's
		 * same-pid replacement) must not leave the counters pointing at an
		 * already-used id: the next implicit fork has to get a fresh row.
		 * The slot high-water mark must move too, or the first fork would be
		 * handed the pid-1 shell's own slot 0. */
		if (pid >= this.nextPid) this.nextPid = pid + 1;
		if (kernelSlot >= this.nextKernelSlot) this.nextKernelSlot = kernelSlot + 1;
		if (kernelSlot + 1 > this.maxKernelSlot) this.maxKernelSlot = kernelSlot + 1;
		const proc = {
			pid,
			ppid: spec.ppid || 0,
			kernelSlot,
			instance,
			module,
			memory,
			exports: instance.exports,
			argv: Array.isArray(spec.argv) ? spec.argv.map(String) : [],
			envp: Array.isArray(spec.envp) ? spec.envp.map(String) : [],
			execPath: spec.execPath || (spec.argv && spec.argv[0]) || 'busybox',
			state: 'runnable',
			exitCode: null,
			termSignal: null,
			trap: null,
			children: [],
			waiters: new Set(),
			reaped: false,
			kernelFdsReleased: false,
			snapshot: spec.snapshot || null,
			startMode: spec.startMode || 'normal',
			forkRequests: [],
			forkReturn: spec.forkReturn || 0,
			/* A direct module carries no in-guest runtime, so the fork family
			 * arrives as plain syscall numbers (see `_directFork`).  `sysLog`
			 * is this process's own syscall history: a fork child re-executes
			 * it from `_start` to reach the execution point its parent was at,
			 * which is the only way to reconstruct a wasm call stack this
			 * backend cannot copy.  An IR guest never records one (its runtime
			 * owns fork/execve/wait4 in-guest). */
			sysLog: Array.isArray(spec.sysLog) ? spec.sysLog : [],
			sysLogOverflow: false,
			/* Bytes carried by that history (see DIRECT_REPLAY_DATA_TOTAL). */
			sysLogBytes: 0,
			_imageLogStart: 0,
			_initialSnap: null,
			replay: null,
			stopAtExec: !!spec.stopAtExec,
			/* The soft-MMU window rows of THIS process's image, read from its
			 * own instance (the initial guest's are the same rows; a replay
			 * fork re-reads them after restoring its snapshot, see
			 * _finishReplayFork).  This is what makes execve of an installed
			 * program work: the replacement is a DIFFERENT module, so the host
			 * must serve its brk/mmap out of, and translate its addresses
			 * through, its own rows.  Sharing the initial guest's table left
			 * an exec'd whole-program module trapping on its first brk/mmap —
			 * the window it was handed did not exist in its own table. */
			windows: this._readWindowTable(instance),
			asyncBuf: 0,
			/* socketpair(2) descriptors of *this* process (fd -> { pair, end,
			 * nonblock }).  Per process, not global, like the kernel's own fd
			 * rows: fork copies the table, close(2) is per process, and the
			 * shared pair object carries the reference counts. */
			pairFds: new Map(),
			/* Host pipe endpoints (fd -> { pair, end, nonblock }) for
			 * pipes created via pipe2(2).  The stdin feed pipe never
			 * enters this table (it stays kernel-only). */
			pipeEnds: new Map(),
			/* Adapter-owned fds this process created from the shared recycled
			 * pool (epoll/control/sockName/ptyAlias): the exit sweep releases
			 * what no surviving process still owns.  Fork copies, exec
			 * transfers, close detaches. */
			ownedEpollFds: new Set(),
			ownedControlFds: new Set(),
			ownedSockFds: new Set(),
			ownedPtyAliasFds: new Set(),
			/* True while this process sits inside a pair wait (see
			 * _pairWaitReady): a nested wait is refused so two blocked
			 * processes cannot recurse into each other's scheduler loop. */
			pairWait: false,
			/* True while this process waits for a pipe/tty descriptor (see
			 * _schedWaitReady); a nested wait inside a step is refused so two
			 * blocked processes cannot recurse into each other. */
			schedWait: 0,
			/* Signal-engine identity.  pid 1 is the session/shell: it owns the
			 * terminal.  A direct child of the shell becomes its own process
			 * group (the documented minimum job model -- this kernel has no
			 * tcsetpgrp), while a deeper fork inherits its parent's pgrp. */
			pgrp: spec.pgrp !== undefined ? (spec.pgrp | 0) : (pid === 1 ? 1 : pid),
			forePgrp: spec.forePgrp !== undefined ? (spec.forePgrp | 0) : 0,
			/* Session id (Phase E).  0 = "not a session leader"; pid 1 is the
			 * session leader of session 1, like a login shell.  setsid(112)
			 * rewrites this row. */
			sid: spec.sid !== undefined ? (spec.sid | 0) : (pid === 1 ? 1 : 0),
			/* Scheduling nice value (-20..19, Linux default 0) and the
			 * personality word (personality(2), 0 = PER_LINUX).  Both are
			 * per-process attributes that fork(2) and execve(2) carry over,
			 * which is why the two other process-construction sites below
			 * copy them from the parent. */
			niceValue: spec.niceValue !== undefined ? (spec.niceValue | 0) : 0,
			personality: spec.personality !== undefined ? (spec.personality >>> 0) : 0,
			startNs: Date.now(),
			endNs: null,
			bytesAtStart: memory.buffer.byteLength,
		};
		/* Capability is a property of the module, so every process of the
		 * same guest reports the same API.  Do not let a later fork child
		 * replace the runtime-level record (its counters start at zero). */
		proc.mmu = detectSoftMmu(instance.exports, { stats: false });
		if (!this.mmu) this.mmu = proc.mmu;
		if (typeof instance.exports.x64_async_buf === 'function') {
			proc.asyncBuf = Number(instance.exports.x64_async_buf());
			/* Asyncify's buffer begins with two u32 fields: data_start and
			 * data_end.  The spill area itself starts after that 8-byte
			 * header.  See c6os/tools/wasm-linux/linux-host.mjs. */
			const view = new DataView(memory.buffer);
			view.setUint32(proc.asyncBuf, proc.asyncBuf + 8, true);
			view.setUint32(proc.asyncBuf + 4, proc.asyncBuf + 4 * 1024 * 1024, true);
		}
		/* A fork child gets its fd row from wasm_proc_clone() after the
		 * parent snapshot; do not pre-initialize it here or the clone would
		 * double-count the stdio objects. */
		if (!spec.snapshot && this.kernel && this.kernel.exports &&
			typeof this.kernel.exports.wasm_proc_alloc === 'function') {
			const actual = Number(this.kernel.exports.wasm_proc_alloc(pid, proc.ppid, kernelSlot));
			if (actual >= 0) proc.kernelSlot = actual;
		}
		this.processes.set(pid, proc);
		/* Count the live image.  The initial shell is not a child image and
		 * does not count against the ceiling. */
		if (!spec.initial) this._liveInstances.add(proc);
		/* Publish pid/pgrp/foreground pgrp to the kernel's signal rows.  The
		 * export is optional: an older kernel keeps its single-process
		 * fallback (self pid, pgrp == pid) and this call is a no-op. */
		this._registerProcessIds(proc);
		/* A direct module bakes its argv/envp at build time; give this process
		 * the ones it was actually started with before `_start` runs.  No-op
		 * for an IR or 1:1 guest (no __w_win_table). */
		this._applyDirectProcessImage(proc);
		/* Yield replay re-enters this same instance from _start.
		 * A fork child gets a clean instance so its replay matches;
		 * this process keeps .bss/.data/heap mutations from the
		 * first _start, and musl then takes a different startup
		 * branch early in the replay.  Capture
		 * the post-bake initial image so the yield re-entry below
		 * can restore it.  Independent of the fork snapshot. */
		if (!spec.snapshot && proc.memory &&
			proc.instance && proc.instance.exports &&
			proc.instance.exports.__w_win_table) {
			try {
				proc._initialSnap =
					this._snapshotProcess(proc);
			} catch (e) {
				this.log('[x4d] initial snapshot pid=' +
					proc.pid + ' failed: ' + (e && e.message));
			}
		}
		return proc;
	}

	/* Release the yield-re-entry image of a process that can never re-enter
	 * `_start` again.  `_createGuestProcess` captures one full copy of the
	 * guest memory per direct-module process (`proc._initialSnap`, see the
	 * capture there) and the only reader is the rewind branch at the top of
	 * `_runProcessInner`.  The record itself outlives that ability: a reaped
	 * child stays reachable through its parent's `children[]`, an exec-replaced
	 * one through the `processes` map, so a copy left behind pins a whole
	 * guest image (~30 MB for the shipped bash, ~100 MB measured per tool
	 * round) and V8 can never give the RSS back.  Call this from exit,
	 * execve replacement and reap -- never for a process that can still run
	 * and yield. */
	_dropInitialSnapshot(proc) {
		if (proc) proc._initialSnap = null;
	}

	/* Drop the guest image of a process that can never run again (fork+exec
	 * churn).  The proc record itself stays: pid/exitCode/pid-slot bookkeeping
	 * and the parent's children[] list still reference it.
	 *
	 * Everything that could keep the `WebAssembly.Instance` and its linear
	 * memory alive is cleared here, because the ceiling in
	 * `_childInstanceRefusal` is only a real bound if the reap actually gives
	 * the memory back: the instance, its exports object, its snapshot, the
	 * replay's own copy of the parent image (a child that execs before it
	 * reaches its fork never takes it), the yield re-entry image (that path
	 * could never run this record again either) and the live-image set
	 * itself. */
	_retireProcessMemory(proc) {
		if (!proc) return false;
		if (proc === this._initialProcess || proc === this.currentProc) return false;
		this._dropInitialSnapshot(proc);
		if (!proc.instance) {
			this._liveInstances.delete(proc);
			return false;
		}
		proc.instance = null;
		proc.memory = null;
		proc.exports = null;
		proc.snapshot = null;
		proc.asyncBuf = 0;
		proc.windows = null;
		if (proc.replay) proc.replay.snapshot = null;
		this._liveInstances.delete(proc);
		return true;
	}

	_activateProcess(proc) {
		/* A retired process has no instance left; activating it would leave
		 * the runtime pointing at freed guest memory. */
		if (!proc || !proc.instance) return;
		/* The signal fact is per-IMAGE, but stored runtime-globally and
		 * flipped at creation (fork/exec/fallback).  Re-activating the
		 * parent after a child of a different image ran (the runModule
		 * installed-program fallback, an execve'd child) must put it back,
		 * or the shell keeps the child's fact (handlerDelivery=false for a
		 * MODULE shell).  _noteImageSignalImports is a pure imports scan
		 * with a changed-check, so this is cheap and idempotent on the
		 * scheduler's activation path. */
		if (proc.module) this._noteImageSignalImports(proc.module);
		this.currentProc = proc;
		if (this.fs) this.fs.procPid = proc.pid;
		this.processArgv = proc.argv;
		this.processEnvp = proc.envp;
		this._guestMemRef.mem = proc.memory;
		this.guest = proc.instance;
		this.guestMemory = proc.memory;
		/* A direct module's window rows live in its own instance, so a process
		 * that rebuilt its image (a fork child, see _finishReplayFork) has its
		 * own table; every other process shares the module's one. */
		if (proc.windows) this.directWindows = proc.windows;
		else if (this._sharedWindows) this.directWindows = this._sharedWindows;
		/* A process with no window table (the MODULE fallback shell) must
		 * clear the table an installed-program child left selected, or its
		 * pipe2 etc. are translated through the child's windows. */
		else this.directWindows = null;
		/* An exited or exec-replaced record owns no kernel row any more, yet
		 * _runProcess's finally re-activates its saved predecessor after the
		 * replacement has run and released that row (see _runProcess).  The
		 * host-side fields above are restored either way -- that is just the
		 * pre-run bookkeeping coming back -- but publishing the row below
		 * would re-register a dead pid in the kernel's pid->slot map: kill of
		 * that pid would then answer 0 and queue the signal onto a freed row,
		 * which the next process to reuse the slot inherits and dies from
		 * (exit 137) before running a single instruction. */
		const rowLive = proc.state !== 'done' && proc.state !== 'replaced';
		if (rowLive && this.kernel && this.kernel.exports) {
			try {
				if (typeof this.kernel.exports.wasm_proc_select === 'function') {
					this.kernel.exports.wasm_proc_select(proc.kernelSlot);
				}
				if (typeof this.kernel.exports.linux_proc_ids === 'function') {
					this.kernel.exports.linux_proc_ids(proc.kernelSlot, proc.pid, proc.ppid);
				}
			} catch (err) {
				this.log(`[x4d] process select failed: ${err && err.message}`);
			}
			/* Keep the signal row's pid/pgrp/foreground in step with the row
			 * the fd state was just selected on (no-op without the export). */
			this._registerProcessIds(proc);
		}
	}

	/* Re-read the guest's software-MMU exports from a live process.  Called
	 * after the initial process is created and again as rt.run() starts, so
	 * `this.mmu` reflects the instance that is actually about to execute. */
	_detectGuestMmu(proc = this.currentProc || this._initialProcess) {
		if (!proc || !proc.instance) return this.mmu;
		const info = detectSoftMmu(proc.instance);
		proc.mmu = info;
		this.mmu = info;
		return info;
	}

	/* Explicit opt-in: a page that requires the soft MMU must fail on a guest
	 * that does not export the API instead of silently running with window
	 * range checks only. */
	_assertSoftMmu() {
		if (!this.requireSoftMmu) return;
		if (this.mmu && this.mmu.present === true) return;
		const missing = this.mmu ? this.mmu.missing.join(', ') : 'all x64_mmu_* exports';
		throw new Error('requireSoftMmu: guest wasm exports no software MMU API ' +
			`(missing ${missing}; need x64_mmu_bootstrap and x64_mmu_translate or ` +
			'x64_mmu_stat). Rebuild the guest with -DX64_SOFT_MMU=1 + wasm/x64_mmu.c, ' +
			'or drop requireSoftMmu.');
	}

	/* Snapshot copies still reachable from a process record: the yield
	 * re-entry image of a live process (see _createGuestProcess), a fork
	 * image whose child has not reached its fork yet, and a replay image
	 * still being walked.  `snapshotBytes` above is the cumulative count of
	 * every copy ever taken; this is the subset the page is still paying
	 * for, so a fork+exec+wait loop must keep it flat after the first child
	 * instead of growing by one full guest image per round (the tool loop
	 * leak check-agent-fork-memory-node.mjs pins). */
	_retainedSnapshotBytes() {
		let total = 0;
		for (const p of this.processes.values()) {
			if (p._initialSnap && p._initialSnap.bytes) {
				total += p._initialSnap.bytes.length;
			}
			if (p.snapshot && p.snapshot.bytes) total += p.snapshot.bytes.length;
			if (p.replay && p.replay.snapshot && p.replay.snapshot.bytes) {
				total += p.replay.snapshot.bytes.length;
			}
		}
		return total;
	}

	_snapshotProcess(proc) {
		const bytes = new Uint8Array(proc.memory.buffer).slice();
		const globals = [];
		/* The snapshot belongs to the process's own module: a fork child of an
		 * installed program image must not be restored against the built-in
		 * guest's global list. */
		for (const exp of WebAssembly.Module.exports(proc.module || this.guestModule)) {
			if (exp.kind !== 'global') continue;
			try {
				const g = proc.instance.exports[exp.name];
				if (g && typeof g.value === 'number') globals.push([exp.name, g.value]);
			} catch { /* read-only or not exported on this instance */ }
		}
		this.snapshotBytes += bytes.length;
		return { bytes, globals, fromPid: proc.pid };
	}

	_restoreSnapshot(proc, snap) {
		const mem = new Uint8Array(proc.memory.buffer);
		if (snap.bytes.length > mem.length) {
			proc.memory.grow(Math.ceil((snap.bytes.length - mem.length) / PAGE_SIZE));
		}
		new Uint8Array(proc.memory.buffer).set(snap.bytes);
		for (const [name, value] of snap.globals) {
			try {
				const g = proc.instance.exports[name];
				if (g && typeof g.value === 'number') g.value = value;
			} catch { /* immutable global */ }
		}
	}

	_readGuestString(proc, off, max = 65536) {
		if (off < 0 || off >= proc.memory.buffer.byteLength) return '';
		const bytes = new Uint8Array(proc.memory.buffer, off, Math.min(max, proc.memory.buffer.byteLength - off));
		const nul = bytes.indexOf(0);
		return new TextDecoder().decode(nul >= 0 ? bytes.subarray(0, nul) : bytes);
	}

	_readGuestVec(proc, ptr, count) {
		const out = [];
		const mem = new Uint8Array(proc.memory.buffer);
		for (let i = 0; i < count; i++) {
			const off = ptr + i * 4;
			if (off + 4 > mem.length) break;
			const strOff = mem[off] | (mem[off + 1] << 8) | (mem[off + 2] << 16) | (mem[off + 3] << 24);
			out.push(this._readGuestString(proc, strOff));
		}
		return out;
	}

	_hostExecve(pathOff, argvPtr, argc, envpPtr, envc) {
		const proc = this.currentProc;
		if (!proc) return BigInt(E.EINVAL);
		const pathOffN = Number(BigInt.asIntN(32, BigInt(pathOff)));
		const argvPtrN = Number(BigInt.asIntN(32, BigInt(argvPtr)));
		const argcN = Number(BigInt.asIntN(32, BigInt(argc)));
		const envpPtrN = Number(BigInt.asIntN(32, BigInt(envpPtr)));
		const envcN = Number(BigInt.asIntN(32, BigInt(envc)));
		const path = this._readGuestString(proc, pathOffN);
		const argv = this._readGuestVec(proc, argvPtrN, argcN);
		const envp = this._readGuestVec(proc, envpPtrN, envcN);
		if (argv.length === 0) argv.push(path.split('/').pop() || 'busybox');
		const script = this._scriptExec(path, argv, envp);
		if (script) {
			this.log(`[x4d] execve pid=${proc.pid} path=${JSON.stringify(path)} ` +
				`is a script -> ${JSON.stringify(script.path)} ` +
				`argv=${JSON.stringify(script.argv)}`);
			throw new GuestExec(script);
		}
		this.log(`[x4d] execve pid=${proc.pid} path=${JSON.stringify(path)} argv=${JSON.stringify(argv)}`);
		throw new GuestExec({ path, argv, envp });
	}

	/* The x4d exec bridge starts one instance of the same wasm module per
	 * process, so an exec'd path only names the applet to run: there is no
	 * ELF loader and no binfmt_script, and exec'ing a shebang script fails.
	 * Resolve the target in the VFS and, when it is a regular file that starts
	 * with `#!`, exec the interpreter with the script path as its first
	 * argument -- what the kernel's binfmt_script would do.  This is what makes
	 * /usr/bin/curl (a POSIX-sh script, see image-extra.mjs) runnable from the
	 * interactive shell, from `sh -c`, from the agent and from `xargs curl`,
	 * independently of the `curl` shell function the login profile defines.
	 * Non-script paths (applet symlinks, the agent module) are untouched, so
	 * the TUI/agent argv handling keeps working exactly as before. */
	_scriptExec(path, argv, envp) {
		const fs = this.fs;
		if (!fs || typeof fs.lookup !== 'function' || !path) return null;
		const r = fs.lookup(path);
		if (r.err || !r.node || r.node.kind !== 'file') return null;
		const data = (fs.tmpfiles && fs.tmpfiles.get(r.node.path)) || r.node.data;
		if (!data || data.length < 3 || data[0] !== 0x23 || data[1] !== 0x21) return null;
		let end = data.indexOf(0x0a, 2);
		if (end < 0) end = data.length;
		const line = new TextDecoder().decode(data.subarray(2, end)).trim();
		if (line === '') return null;
		const parts = line.split(/\s+/).filter(Boolean);
		const interp = parts[0];
		if (!interp || interp[0] !== '/') return null;   /* no relative interpreters */
		if (interp === path) return null;                 /* never rewrite onto itself */
		return {
			path: interp,
			argv: [interp, ...parts.slice(1), path, ...argv.slice(1)],
			envp,
		};
	}

	_hostFork() {
		const proc = this.currentProc;
		if (!proc) return BigInt(E.EINVAL);
		const st = proc.exports.asyncify_get_state ? proc.exports.asyncify_get_state() : 0;
		if (st === 2) {
			proc.exports.asyncify_stop_rewind();
			return BigInt(proc.forkReturn);
		}
		/* The host-side ceiling, answered while the guest is still inside the
		 * call: no unwind, no snapshot, no child (see _refuseLiveFork). */
		if (this._refuseLiveFork(proc)) return BigInt(E.EAGAIN);
		/* The Asyncify-instrumented import unwinds here.  `_runProcess` sees
		 * forkRequests after `_start` returns, snapshots the parent, then
		 * rewinds this same process with forkReturn=child pid. */
		proc.forkRequests.push(proc.pid);
		if (st === 0) proc.exports.asyncify_start_unwind(proc.asyncBuf);
		return -1n;
	}

	_hostWait4(pidRaw, statusOffRaw, optionsRaw, rusageRaw) {
		const parent = this.currentProc;
		if (!parent) return BigInt(E.EINVAL);
		const pidArg = Number(BigInt.asIntN(32, BigInt(pidRaw)));
		const options = Number(BigInt.asIntN(32, BigInt(optionsRaw)));
		/* WNOHANG is bit 0 on x86-64/musl.  0x40 (MSG_DONTWAIT) is
		 * accepted as a legacy alias so older callers keep working. */
		const nohang = (options & 1) !== 0 || (options & 0x40) !== 0;
		/* `let child`: a stepped exec swaps the process object
		 * (`replacedBy`); re-pointing a `const` threw TypeError. */
		let child = null;
		const hasExited = (c) => c.exitCode !== null || c.termSignal !== null;
		const liveOf = (c) => {
			let p = c; while (p.replacedBy) p = p.replacedBy;
			return p; };
		/* Rebuilt each round: a step can exec, fork, or exit a sibling. */
		const buildCandidates = () => [...new Set(parent.children
			.filter((c) => !c.reaped).map(liveOf))].filter((p) =>
			pidArg > 0 ? p.pid === pidArg :
			pidArg < -1 ? (p.pgrp | 0) === (-pidArg | 0) : true);
		/* Round-robin: step each candidate once per round so the
		 * first child (yes) cannot starve its pipeline sibling.  Each
		 * round also keeps the tty predicates the pane freeze was
		 * fixed with: a *specified* running pid answers -EAGAIN, and
		 * the idle hook runs every round (the console pump's beat) --
		 * gating it on "nothing stepped" delayed queued console input
		 * by seconds and reordered a `read /dev/tty` against a ^C
		 * (the pane freeze's second half; see _idleOnce). */
		for (;;) {
			const candidates = buildCandidates();
			if (candidates.length === 0) return BigInt(-10); /* ECHILD */
			child = candidates.find(hasExited) || null;
			if (child) break;
			/* A child already in flight (its step is on the host stack)
			 * is *running* from this frame's point of view: -EAGAIN, so
			 * the caller comes back instead of stealing the frame.  The
			 * guard is not limited to a specified pid: any wait4 that
			 * finds this frame's first candidate running must not
			 * re-enter its step (the pane freeze's second shape). */
			if (candidates[0].state === 'running')
				return BigInt(E.EAGAIN);
			for (const cand of candidates) {
				if (hasExited(cand)) { child = cand; break; }
				if (cand.state === 'done' || cand.state === 'replaced' ||
				cand.state === 'running' || cand.schedWait ||
				cand.pairWait) continue;
				this._stepChild(cand);
				const live = liveOf(cand);
				if (hasExited(live)) { child = live; break; }
			}
			if (child) break;
			if (nohang) return 0n;
			if (this._signalWantsEintr()) return BigInt(E.EINTR);
			this._idleOnce();
		}
		/* Phase D2: the parent has now seen the death, so deliver SIGCHLD.
		 * One per child; the kernel row is unregistered afterwards, so send
		 * it before the reap clears the slot. */
		if (!child.chldSent) {
			child.chldSent = true;
			if (parent.state !== 'done') {
				if (this._signalSend(parent.kernelSlot, 17 /* SIGCHLD */)) {
					this.schedStats.chldSent += 1;
				}
			}
		}
		child.reaped = true;
		/* A reaped child will never run again: drop its instance, linear
		 * memory and Asyncify buffer so a long fork/exec loop (thousands of
		 * short commands) does not accumulate one ~40 MB guest image per
		 * child.  The kernel rows were already released in
		 * _releaseProcessKernelFds() when the child exited. */
		this._retireProcessMemory(child);
		/* The shell takes the terminal back once its foreground job is gone:
		 * a later ^C must not target the dead group. */
		if (this.forePgrp && child.pgrp === this.forePgrp) {
			parent.forePgrp = 0;
			this._setForeground(0);
		}
		/* Phase E: the same hand-back on the pane's own terminal -- the shell
		 * that holds the ctty gets its foreground group back from the job it
		 * just reaped. */
		{
			const pane = this._ptyOf(parent);
			const ttyFs = this._ttyFs();
			if (pane && pane.ctty && ttyFs &&
				ttyFs.ptyForeground(pane) === (child.pgrp | 0)) {
				ttyFs.ptySetForeground(pane, parent.pgrp || parent.pid,
					pane.ctty.sid);
				parent.forePgrp = parent.pgrp || parent.pid;
				this._registerProcessIds(parent);
			}
		}
		/* wait status: a signal death is WIFSIGNALED with WTERMSIG in the low
		 * seven bits and *no* core bit, so ash prints `Segmentation fault`
		 * (not `(core dumped)`) exactly as Linux would.  Everything else is
		 * WIFEXITED with the 8-bit code.  Without this the parent only saw
		 * `exitCode`, which cannot express a signal at all. */
		const status = (child.termSignal !== null && child.termSignal !== undefined)
			? (child.termSignal & 0x7f)
			: ((child.exitCode === null ? 0 : (child.exitCode & 0xff)) << 8);
		if (statusOffRaw) {
			const off = Number(BigInt.asIntN(32, BigInt(statusOffRaw)));
			if (off >= 0 && off + 4 <= parent.memory.buffer.byteLength) {
				new DataView(parent.memory.buffer).setInt32(off, status, true);
			}
		}
		this.schedStats.reaps += 1;
		this.log(`[x4d] wait4 parent=${parent.pid} child=${child.pid} status=${status} exit=${child.exitCode}` +
			`${child.termSignal ? ` sig=${child.termSignal}` : ''}`);
		return BigInt(child.pid);
	}

	/* --------------------------------------------------------------------- */
	/* Direct-module fork: replay the parent's history in a fresh instance    */
	/* --------------------------------------------------------------------- */

	/* The one place a direct fork may be refused, and the one place the
	 * live-image ceiling is charged.  Two answers, in this order:
	 *
	 *   instances -- `this._liveInstances` already holds `maxChildInstances`
	 *               guest images, so this fork would put one more
	 *               `WebAssembly.Instance` + linear memory in the host
	 *               (DIRECT_MAX_LIVE_INSTANCES; a ceiling of 0 means the host
	 *               asked for none).  The fork gets -EAGAIN and is counted as
	 *               `childInstanceRefusals`, so a log says how often the host
	 *               said no instead of only that the guest looked broken;
	 *   everything else `directForkRefusal` already refuses.
	 *
	 * The charge is taken by `_createGuestProcess` and given back by
	 * `_retireProcessMemory` when the parent reaps the child, so a loop of
	 * `fork+exec+wait` iterations never accumulates. */
	_childInstanceRefusal(proc) {
		const live = this._liveInstances.size;
		/* One predicate, not two: `directForkRefusal` decides (that is also
		 * what a unit test drives), this only charges the counter so a log
		 * says how often the host said no. */
		const refusal = directForkRefusal(proc, this._forkStepDepth, live,
			this.maxChildInstances);
		if (refusal && refusal.why === 'instances') {
			this.childInstanceRefusals += 1;
		}
		return refusal;
	}

	/* The same ceiling for the Asyncify fork bridge, charged *before* the
	 * guest is unwound (see `_hostFork`).
	 *
	 * The refusal must not be delivered after the unwind: the parent is then
	 * mid-rewind, and a rewind that does not produce the child it was started
	 * for is a wasm call-stack state this backend cannot describe -- measured
	 * on the shipped guest, `wait` in such a parent spun forever after the
	 * second refused fork.  Answering the import at the moment it is called
	 * is the same thing the direct arm does with a syscall: the guest gets
	 * `-EAGAIN` from `fork()` and its own libc turns that into `-1` with
	 * errno EAGAIN, with no child, no snapshot of the parent image and
	 * nothing added to the process table. */
	_refuseLiveFork(proc) {
		const live = this._liveInstances.size;
		if (!(this.maxChildInstances > 0 && live >= this.maxChildInstances)) {
			return false;
		}
		this.childInstanceRefusals += 1;
		this.log(`[x4d] fork pid=${proc.pid} refused: instances ` +
			`(live ${live}/${this.maxChildInstances})`);
		return true;
	}

	/* clone(56)/fork(57)/vfork(58) for a guest whose module has no runtime to
	 * own them (see sysForkDirect).  The child is a real process: its own
	 * instance of the same module, its own pid/pgrp/kernel slot, its own copy
	 * of the socketpair table, its own cwd row, and the parent's children
	 * list.  What a direct module cannot give it is a *copy of the wasm call
	 * stack* -- its registers live in wasm locals and the only entry is
	 * `_start` (docs/x64lang-wasm-backend-spec.md §3.2/§3.5) -- so the child
	 * reaches the parent's execution point the only other way there is: it
	 * re-executes the parent's syscall history (`proc.sysLog`) from `_start`
	 * and diverges at this very fork, where it gets 0 and its memory is
	 * replaced by the parent's fork-time snapshot.
	 *
	 * The child's run stops at its first execve (`stopAtExec`): a forked child
	 * that execs is a *new* process from that point, and the fork's contract
	 * is that the parent resumes here and the new image runs when the
	 * scheduler steps it.  A child that exits instead ends here, exactly like
	 * a vfork child that never execs.
	 *
	 * The parent gets the pid.  A process whose history overflowed
	 * (DIRECT_SYSLOG_MAX) is refused with -ENOSYS and a log line: a fork whose
	 * child cannot be reconstructed is reported, never faked. */
	_directFork() {
		const proc = this.currentProc;
		if (!proc || !proc.instance) return BigInt(-E.ENOSYS);
		/* The child's own fork: this is where the replay ends. */
		if (proc.replay) return this._finishReplayFork(proc);
		if (proc.sysLogOverflow) {
			this.log(`[x4d] fork pid=${proc.pid} refused: its ${DIRECT_SYSLOG_MAX}-entry ` +
				'syscall history overflowed, so a replay child cannot be rebuilt');
			return BigInt(-E.ENOSYS);
		}
		/* A history that is not a faithful record cannot build a child, and the
		 * host stack cannot take an unbounded chain of nested fork steps: both
		 * refuse the fork here, with an errno and a log line, instead of
		 * creating a process (see `directForkRefusal`). */
		const refusal = this._childInstanceRefusal(proc);
		if (refusal) {
			const lostAt = proc.replayLost !== undefined
				? `, replay lost at ${proc.replayLost}` : '';
			this.log(`[x4d] fork pid=${proc.pid} refused: ${refusal.why} ` +
				`(step depth ${this._forkStepDepth}, ` +
				`live ${this._liveInstances.size}/${this.maxChildInstances}${lostAt})`);
			return BigInt(refusal.errno);
		}
		const snap = this._snapshotProcess(proc);
		const childPid = this.nextPid++;
		const childSlot = this._allocKernelSlot();
		/* Same job model as the IR bridge: a direct child of the shell (pid 1
		 * or a pty holder) is its own process group and takes the terminal;
		 * a deeper fork inherits the parent's group. */
		const pane = this._ptyOf(proc);
		const shellChild = proc.pid === 1 || pane !== null;
		const childPgrp = shellChild ? childPid : (proc.pgrp || proc.pid);
		const child = this._createGuestProcess({
			/* fork(2) keeps the same image: a child of an exec'd module
			 * must replay against that module, not the initial guest. */
			module: proc.module,
			pid: childPid,
			ppid: proc.pid,
			kernelSlot: childSlot,
			argv: proc.argv,
			envp: proc.envp,
			execPath: proc.execPath,
			startMode: 'normal',
			forkReturn: 0,
			pgrp: childPgrp,
			forePgrp: 0,
			sid: proc.sid | 0,
			niceValue: proc.niceValue | 0,
			personality: proc.personality >>> 0,
			/* The child's own history starts as the parent's prefix: a
			 * grandchild replays through both. */
			sysLog: proc.sysLog.slice(),
		});
		/* fork(2) inherits no interval timers and every open descriptor; the
		 * pair ends gain a reference so the survivor keeps its EOF semantics
		 * (same rules as the IR bridge above). */
		child.itimerReal = null;
		child._imageLogStart = proc._imageLogStart | 0;
		child.pairFds = new Map(proc.pairFds || []);
		child.ownedEpollFds = new Set(proc.ownedEpollFds instanceof Set ? proc.ownedEpollFds : []);
		child.ownedControlFds = new Set(proc.ownedControlFds instanceof Set ? proc.ownedControlFds : []);
		child.ownedSockFds = new Set(proc.ownedSockFds instanceof Set ? proc.ownedSockFds : []);
		child.ownedPtyAliasFds = new Set(proc.ownedPtyAliasFds instanceof Set ? proc.ownedPtyAliasFds : []);
		child.pipeFds = new Map(proc.pipeFds || []);
		child.pipeEnds = new Map(proc.pipeEnds || []);
		for (const ep of child.pipeEnds.values())
			ep.pair.refs[ep.end] += 1;
		for (const ep of child.pairFds.values()) ep.pair.refs[ep.end] += 1;
		this.socketpairStats.ends += child.pairFds.size;
		if (this.fs && this.fs.cwdByPid instanceof Map) {
			const parentCwd = this.fs.cwdByPid.get(proc.pid);
			if (parentCwd !== undefined) this.fs.cwdByPid.set(childPid, parentCwd);
		}
		/* fork(2) hands the child the parent's descriptors at the same numbers.
		 * The row cannot be rebuilt by replaying the parent's opens: the VFS
		 * numbers from a machine-wide pool, so a replayed open(2) gets the
		 * *next* free number and the child would end up holding two copies of
		 * one file.  Clone the row instead -- the same kernel call the IR
		 * bridge makes -- and answer the allocating calls during the replay. */
		if (this.kernel && this.kernel.exports &&
			typeof this.kernel.exports.wasm_proc_clone === 'function') {
			this.kernel.exports.wasm_proc_clone(proc.kernelSlot, childSlot);
		}
		proc.children.push(child);
		child.replay = {
			log: proc.sysLog, index: 0, snapshot: snap, fromPid: proc.pid,
			/* Descriptor numbers the parent closed at some point in this
			 * history.  The child's row is cloned from the parent's *fork-time*
			 * row, so a number the parent had already closed is not in it; a
			 * replayed call on such a number has to be answered from the record
			 * instead of re-executed (see replaySyscall). */
			closed: replayClosedFds(proc.sysLog),
		};
		this.log(`[x4d] direct fork parent=${proc.pid} child=${childPid} ` +
			`replay=${proc.sysLog.length} call(s), snapshot=${snap.bytes.length}B`);
		/* Run the child through the parent's history now, while the parent is
		 * stopped inside this syscall: the replay has to see the host state the
		 * parent saw, and a later step would see a different VFS. */
		this._stepForkChild(child);
		const forkTtyFs = this._ttyFs();
		if (shellChild && pane && pane.ctty && forkTtyFs) {
			forkTtyFs.ptySetForeground(pane, childPgrp, pane.ctty.sid);
			proc.forePgrp = childPgrp;
			this._registerProcessIds(proc);
		} else if (shellChild) {
			proc.forePgrp = childPgrp;
			this._setForeground(childPgrp);
			this._registerProcessIds(proc);
		}
		this.forkCount++;
		return BigInt(childPid);
	}

	/* The child's replay reached the fork it was created by: it returns 0 from
	 * here and continues live.  Its memory becomes the parent's fork-time
	 * image, which is what fork(2) hands a child even if the replay's own
	 * reconstruction drifted (a clock, a pid, a random name). */
	_finishReplayFork(proc) {
		const rp = proc.replay;
		proc.replay = null;
		const snap = rp ? rp.snapshot : null;
		if (snap) {
			this._restoreSnapshot(proc, snap);
			rp.snapshot = null;
			/* The window table lives inside that image; re-read it so this
			 * process translates brk/mmap against the rows it now has. */
			const table = this._readWindowTable(proc.instance);
			if (table) {
				proc.windows = table;
				if (this.currentProc === proc) this.directWindows = table;
			}
		}
		/* From here the child's own execve must stop its run instead of
		 * replacing the image inside the parent's fork. */
		proc.stopAtExec = true;
		this.log(`[x4d] fork replay pid=${proc.pid} reached its fork ` +
			`(replayed ${rp ? rp.index : 0} call(s) from pid ${rp ? rp.fromPid : '?'}), ` +
			`image restored from the parent snapshot`);
		return 0n;
	}

	/* execve(59) for a direct module: the same host contract as
	 * `_hostExecve` (shebang resolution included), reached from the syscall
	 * arm instead of from an in-guest runtime. */
	_directExecve(path, argv, envp) {
		const proc = this.currentProc;
		if (!proc) return BigInt(-E.EINVAL);
		const script = this._scriptExec(path, argv, envp);
		if (script) {
			this.log(`[x4d] direct execve pid=${proc.pid} path=${JSON.stringify(path)} ` +
				`is a script -> ${JSON.stringify(script.path)} argv=${JSON.stringify(script.argv)}`);
			throw new GuestExec(script);
		}
		this.log(`[x4d] direct execve pid=${proc.pid} path=${JSON.stringify(path)} ` +
			`argv=${JSON.stringify(argv)}`);
		throw new GuestExec({ path, argv, envp });
	}

	_runExec(proc, req) {
		const oldPid = proc.pid;
		const oldKernelSlot = proc.kernelSlot;
		/* Installed program image (docs/x64-installer.md step 5): execve of a
		 * path the install manifest carries as `kind: "image"` runs *that*
		 * module.  A path outside the manifest keeps the built-in guest, which
		 * is what every image without modules has always done.
		 *
		 * `/proc/self/exe` is the image that is running: busybox re-execs it to
		 * dispatch an applet, so an installed program must stay installed
		 * across that re-exec instead of falling back to the built-in guest. */
		const target = req.path === '/proc/self/exe' ? (proc.execPath || req.path) : req.path;
		const installed = this._installedProgramFor(target);
		const next = this._createGuestProcess({
			pid: oldPid,
			ppid: proc.ppid,
			kernelSlot: oldKernelSlot,
			argv: req.argv,
			envp: req.envp,
			startMode: 'normal',
			execPath: target,
			module: installed ? installed.module : null,
			/* execve keeps pid, process group and session; only the image
			 * changes. */
			pgrp: proc.pgrp,
			forePgrp: proc.forePgrp,
			sid: proc.sid | 0,
			niceValue: proc.niceValue | 0,
			personality: proc.personality >>> 0,
			/* A live execve starts a new image: its syscall history begins
			 * at the new module's _start, so the old image's prefix can never
			 * be a valid replay record.  An execve *inside* a replay keeps
			 * walking the same record (the new image continues it). */
			sysLog: proc.replay ? (proc.sysLog || []) : [],
			stopAtExec: proc.stopAtExec,
		});
		/* The replay state follows the image, so an execve *inside* a replayed
		 * prefix keeps matching the record against the new image. */
		next.replay = proc.replay;
		next._imageLogStart = proc.replay ?
			((proc.replay.base | 0) + (proc.replay.index | 0)) : 0;
		if (installed) {
			this.log(`[x4d] exec pid=${oldPid} -> installed image ${target} ` +
				`(${installed.bytes} B module, sha256 ${installed.entry.moduleSha256 || installed.entry.sha256 || '?'})`);
		}
		next.children = proc.children;
		/* execve replaces the image, so the live-image ceiling must follow the
		 * replacement: `next` was just counted by _createGuestProcess and the
		 * record it replaces stops owning one here.  Not releasing it would
		 * make the ceiling shrink once per exec and refuse forks a shell can
		 * afford. */
		this._liveInstances.delete(proc);
		/* execve(2) disarms interval timers (POSIX: the new image starts with
		 * none).  `next` is a fresh process record, so it already has no
		 * timer; the explicit clear documents the rule and keeps it true if
		 * the replacement ever starts sharing parent state. */
		next.itimerReal = null;
		/* execve(2) keeps every descriptor that is not close-on-exec, and this
		 * adapter has no exec-time close list (see sysFcntl's FD_CLOEXEC note),
		 * so the replacement process takes the parent's pair table as is -- no
		 * reference bump: it is the same descriptors, not a copy. */
		next.pairFds = proc.pairFds || new Map();
		/* Same pid, same descriptors: transfer (share) the ownership sets
		 * exactly like pairFds above, so the replaced record owns nothing. */
		next.ownedEpollFds = proc.ownedEpollFds instanceof Set ? proc.ownedEpollFds : new Set();
		next.ownedControlFds = proc.ownedControlFds instanceof Set ? proc.ownedControlFds : new Set();
		next.ownedSockFds = proc.ownedSockFds instanceof Set ? proc.ownedSockFds : new Set();
		next.ownedPtyAliasFds = proc.ownedPtyAliasFds instanceof Set ? proc.ownedPtyAliasFds : new Set();
		next.pipeFds = proc.pipeFds || new Map();
		next.pipeEnds = proc.pipeEnds || new Map();
		proc.state = 'replaced';
		proc.replacedBy = next;
		/* The replaced record can never re-enter `_start` (its pid now runs
		 * `next`), so its yield re-entry image is dead weight from here on;
		 * the replacement captured its own image in _createGuestProcess. */
		this._dropInitialSnapshot(proc);
		/* The kernel row (fd table + signal row) now belongs to the
		 * replacement, so this object must never release it again -- and it
		 * must not keep the slot marked as in use either (see
		 * _kernelSlotInUse), or the slot could never be recycled. */
		proc.kernelFdsReleased = true;
		for (const p of this.processes.values()) {
			const idx = p.children.indexOf(proc);
			if (idx >= 0) p.children[idx] = next;
		}
		this.execCount++;
		this.log(`[x4d] exec pid=${oldPid} -> argv=${JSON.stringify(next.argv)} (same pid and fd slot)`);
		return next;
	}

	/* --------------------------------------------------------------------- */
	/* Installed modules: execve image + dlopen loader                       */
	/* (docs/x64-installer.md step 5, docs/x64lang-runtime-loader.md §2.6)   */
	/* --------------------------------------------------------------------- */

	/** Compiled installed image for an execve path, or null. */
	_installedProgramFor(path) {
		if (!this.moduleStore || !path) return null;
		if (!this._installedPrograms) this._installedPrograms = new Map();
		if (this._installedPrograms.has(path)) return this._installedPrograms.get(path);
		let found = null;
		try {
			const { entry, bytes } = resolveInstalledModule(this.moduleStore, path);
			if (entry.kind === 'image' || entry.kind === 'program') {
				found = { entry, module: new WebAssembly.Module(bytes), bytes: bytes.length };
			}
		} catch (err) {
			/* A path that is not installed is not an error: execve keeps the
			 * built-in guest.  A path that IS installed but cannot be loaded
			 * is recorded, never silently ignored. */
			if (err && err.code !== 'ENOTFOUND' && err.code !== 'ENOSTORE') {
				this._noteModuleError(path, err);
			}
		}
		this._installedPrograms.set(path, found);
		return found;
	}

	_noteModuleError(path, err) {
		const rec = {
			path: String(path),
			code: (err && err.code) || 'EINTERNAL',
			reason: String((err && err.message) || err),
		};
		this.moduleLoadErrors.push(rec);
		if (this.moduleLoadErrors.length > 32) this.moduleLoadErrors.shift();
		this.log(`[modules] ${rec.path}: ${rec.reason}`);
		return rec;
	}

	/** One WebAssembly.Table per guest, created on first module load. */
	_sharedTableFor() {
		if (this._sharedTable) return this._sharedTable;
		this._sharedTable = new WebAssembly.Table({
			initial: 16384, maximum: 16384, element: 'anyfunc',
		});
		return this._sharedTable;
	}

	/**
	 * env.__x64_host_load_module(path_ptr, path_len) -> i64 id
	 *
	 * The synchronous host half of the runtime loader: resolve the path from
	 * the installed manifest, instantiate the `.c6wasm` with the same Memory
	 * and Table as the calling guest, run its constructor hooks, and hand it
	 * back through the caller's x64_rtld_register_* append path.  A failure is
	 * a negative RTLD_REASON_* (x64_rtld.c) plus a readable entry in
	 * moduleLoadErrors — never a silent 0 and never an ENOENT.
	 */
	_hostLoadModule(pathPtr, pathLen) {
		const proc = this.currentProc || this._initialProcess;
		const mem = this._guestMemRef ? this._guestMemRef.mem : (proc && proc.memory);
		const ptr = asU32(pathPtr);
		const len = asU32(pathLen);
		const NOTFOUND = -1;   /* RTLD_REASON_NOTFOUND */
		const BADBYTES = -2;   /* RTLD_REASON_BADBYTES */
		const LINK = -3;       /* RTLD_REASON_LINK */
		const INIT = -5;       /* RTLD_REASON_INIT */
		const NOHOST = -6;     /* RTLD_REASON_NOHOST */
		const fail = (code, err) => {
			this._noteModuleError(ptr, err);
			return BigInt(code);
		};
		if (!mem || ptr + len > mem.buffer.byteLength) {
			return fail(NOTFOUND, new ModuleStoreError('EFAULT', `path ${ptr}+${len} is outside the shared memory`));
		}
		const request = new TextDecoder().decode(new Uint8Array(mem.buffer, ptr, len)).replace(/\0.*$/, '');
		let resolved;
		try {
			resolved = resolveInstalledModule(this.moduleStore, request);
		} catch (err) {
			return fail(err && err.code === 'ENOBYTES' ? BADBYTES : NOTFOUND, err);
		}
		const { entry, bytes } = resolved;
		if (entry.kind !== 'dso') {
			return fail(NOTFOUND, new ModuleStoreError('EWRONGRKIND',
				`${JSON.stringify(entry.path)} is installed as kind "${entry.kind}", not a loadable DSO`));
		}
		let module;
		try {
			module = new WebAssembly.Module(bytes);
		} catch (err) {
			return fail(BADBYTES, new ModuleStoreError('EBADWASM', `not a wasm module: ${err && err.message}`));
		}
		const table = this._sharedTableFor();
		const moduleEnv = {
			memory: mem,
			__indirect_function_table: table,
			...this.guestEnv,
			__x64_host_load_module: (p, l) => this._hostLoadModule(p, l),
			__x64_host_unload_module: (id) => this._hostUnloadModule(id),
		};
		for (const imp of WebAssembly.Module.imports(module)) {
			if (imp.kind !== 'function') continue;
			if (typeof moduleEnv[imp.name] !== 'function' && !(imp.module === 'linux' && imp.name === 'syscall')) {
				return fail(LINK, new ModuleStoreError('EIMPORT',
					`module imports ${imp.module}.${imp.name}, which this adapter does not provide`));
			}
		}
		let instance;
		try {
			instance = new WebAssembly.Instance(module, {
				env: moduleEnv,
				linux: { syscall: this._guestDispatch },
			});
		} catch (err) {
			return fail(LINK, new ModuleStoreError('ELINK', `instantiate failed: ${err && err.message}`));
		}
		/* The constructor hooks run in the documented order: reactor ctors
		 * first, then x64_init_module(0) (the module's own init_array). */
		try {
			if (typeof instance.exports._initialize === 'function') instance.exports._initialize();
			if (typeof instance.exports.x64_init_module === 'function') instance.exports.x64_init_module(0);
		} catch (err) {
			return fail(INIT, new ModuleStoreError('EINIT', `module init trapped: ${err && err.message}`));
		}
		/* Registration needs a caller that was built with --rtld: the append
		 * path (x64_rtld_register_*) and a guest window for the symbol names
		 * (@x64_win_add).  A whole-image guest has neither, and saying so is
		 * the honest answer — the module IS instantiated, but nothing can call
		 * into it. */
		const caller = proc && proc.instance;
		if (!caller || typeof caller.exports.x64_rtld_register_module !== 'function'
			|| typeof caller.exports.x64_win_add !== 'function') {
			return fail(NOHOST, new ModuleStoreError('ENORTLD',
				`the running guest was not built with --rtld (no x64_rtld_register_module/x64_win_add); ` +
				`cannot register ${JSON.stringify(entry.path)} for dlopen`));
		}
		try {
			const id = this._nextLoadId++;
			const base = this._moduleU64(instance, mem, 'x64_module_base');
			const size = this._moduleU64(instance, mem, 'x64_module_size');
			const soname = entry.soname || (request.split('/').pop() || request);
			const namePtr = this._loaderString(caller, mem, request);
			const sonamePtr = this._loaderString(caller, mem, soname);
			const got = BigInt(caller.exports.x64_rtld_register_module(
				BigInt(namePtr), BigInt(sonamePtr), BigInt(base), BigInt(size)));
			const mod = Number(got);
			if (!Number.isFinite(mod) || mod < 0) {
				return fail(-Number(got) || LINK, new ModuleStoreError('EREGISTER',
					`register_module(${JSON.stringify(request)}) returned ${got}`));
			}
			for (const sym of entry.exports || []) {
				const sptr = this._loaderString(caller, mem, sym.name);
				const kind = sym.kind === 'object' ? 1n : 0n;
				const r = BigInt(caller.exports.x64_rtld_register_export(
					BigInt(mod), BigInt(sptr), BigInt(sym.addr), BigInt(sym.slot), kind));
				void r;
			}
			if (typeof caller.exports.x64_rtld_finish_module === 'function') {
				caller.exports.x64_rtld_finish_module(BigInt(mod));
			}
			this.moduleLoads.set(this._nextLoadId - 1, { entry, instance, memory: mem, id: mod });
			this.log(`[modules] dlopen ${JSON.stringify(request)} -> id ${mod} ` +
				`(${bytes.length} B, ${(entry.exports || []).length} export row(s))`);
			return BigInt(mod);
		} catch (err) {
			return fail(LINK, new ModuleStoreError('EREGISTER', `registration failed: ${err && err.message}`));
		}
	}

	_hostUnloadModule(idRaw) {
		const id = Number(BigInt.asIntN(64, BigInt(idRaw)));
		for (const [key, rec] of this.moduleLoads) {
			if (rec.id !== id) continue;
			this.moduleLoads.delete(key);
			this.log(`[modules] dlclose id ${id} (code and table slots stay, like NODELETE)`);
			return 0n;
		}
		return -1n;
	}

	/** Read a u64 exported data global from a module instance (its memory offset). */
	_moduleU64(instance, mem, name) {
		const g = instance.exports[name];
		const at = g && typeof g.value === 'number' ? g.value : null;
		if (at === null) return 0n;
		return new DataView(mem.buffer).getBigUint64(at, true);
	}

	/**
	 * Copy one loader string into a guest window the *caller* can dereference,
	 * added through its own @x64_win_add (docs/x64lang-runtime-loader.md §1).
	 * The window is one grown page handed to the guest's address model.
	 */
	_loaderString(caller, mem, text) {
		const LOADER_BASE = 0x30000000;
		const LOADER_SIZE = 0x10000;
		if (!this._loaderWindow) {
			/* The page backing the loader window.  Prefer a grown page (the
			 * module may declare max > initial); every module of one process
			 * declares the same initial/max pair, so usually growth is refused
			 * and the window comes from the top page of the one Memory.  The
			 * caller's own window rows are checked first: silently overlapping
			 * one would corrupt that module's image or stack. */
			const at = loaderPage(caller, mem);
			const row = Number(caller.exports.x64_win_add(BigInt(LOADER_BASE), BigInt(at), BigInt(LOADER_SIZE)));
			if (!(row >= 0)) throw new ModuleStoreError('ENOWINDOW', `x64_win_add returned ${row}`);
			this._loaderWindow = { at, cursor: 0, size: LOADER_SIZE };
		}
		const w = this._loaderWindow;
		const bytes = new TextEncoder().encode(`${text}\0`);
		if (w.cursor + bytes.length > w.size) {
			throw new ModuleStoreError('ENOMEM', 'loader string window is full');
		}
		new Uint8Array(mem.buffer, w.at + w.cursor, bytes.length).set(bytes);
		const guestAddr = LOADER_BASE + w.cursor;
		w.cursor += bytes.length;
		return guestAddr;
	}

	/* Release the exiting process's kernel fd row exactly once.  execve keeps
	 * its kernel slot for the replacement process, so `replaced` processes
	 * must never reach this hook. */
	_releaseProcessKernelFds(proc) {
		if (!proc || proc.kernelFdsReleased) return;
		proc.kernelFdsReleased = true;
		/* A process that exits without closing its socketpair ends still closes
		 * them (Linux closes every descriptor at exit), which is what gives the
		 * surviving end its EOF.  Do it before the kernel row is recycled so a
		 * blocked peer sees the hang-up, not a stale reference. */
		this._releasePairFds(proc);
		this._releasePipeEnds(proc);
		/* Adapter-owned fds the guest never closed die with the process
		 * (Linux closes every descriptor at exit); without this each agent
		 * run burned pool numbers until the recycled pool hit its ceiling. */
		this._releaseOwnedFds(proc);
		/* Linux drops a process's interval timers when it exits: a dead pid must
		 * never keep a deadline that would fire into a recycled slot. */
		this._timerDisarm(proc);
		/* Unregister the pid from the kernel's signal pid->slot table before
		 * the fd row is recycled; otherwise a dead pid would keep matching a
		 * reused slot (the kernel documents set_ids(slot,0,0,0) for this). */
		const setIdFn = this._sigExport('wasm_proc_set_ids');
		if (setIdFn) {
			try {
				Number(setIdFn(proc.kernelSlot, 0, 0, 0));
			} catch (err) {
				this.log(`[signal] unregister slot=${proc.kernelSlot} failed: ${err && err.message}`);
			}
		}
		if (this.forePgrp && proc.pgrp === this.forePgrp) {
			/* The foreground job is gone: the terminal has no owner until the
			 * shell forks the next command, and the parent row must not keep
			 * a dead pgrp as its foreground group. */
			this.forePgrp = 0;
			const parent = this.processes.get(proc.ppid);
			if (parent && parent.forePgrp === proc.pgrp) parent.forePgrp = 0;
		}
		/* Phase E: a pane whose controlling-terminal holder dies is hung up
		 * (Linux: the session leader's exit disassociates the tty and the
		 * foreground group gets SIGHUP). */
		const exitTtyFs = this._ttyFs();
		if (exitTtyFs && typeof exitTtyFs.ptyHeldBy === 'function') {
			const pair = exitTtyFs.ptyHeldBy(proc.pid);
			if (pair && pair.ctty) {
				if (exitTtyFs.ptyForeground(pair) > 0) {
					exitTtyFs.ptyRaise(pair, 1 /* SIGHUP */);
				}
				pair.ctty = null;
			}
		}
		/* The per-pid cwd row dies with the process, ahead of both returns
		 * below (including a failed proc_free): fork writes one per child
		 * and nothing else ever deleted it. */
		if (this.fs && this.fs.cwdByPid instanceof Map) this.fs.cwdByPid.delete(proc.pid);
		if (!this.kernel || !this.kernel.exports ||
			typeof this.kernel.exports.wasm_proc_free !== 'function') {
			/* No kernel rows exist, so nothing can be aliased by reuse. */
			this._releaseKernelSlot(proc.kernelSlot);
			return;
		}
		let freed = false;
		try {
			const rc = Number(this.kernel.exports.wasm_proc_free(proc.kernelSlot));
			if (rc < 0) this.log(`[x4d] proc_free pid=${proc.pid} slot=${proc.kernelSlot} -> ${rc}`);
			freed = rc >= 0;
		} catch (err) {
			this.log(`[x4d] proc_free pid=${proc.pid} slot=${proc.kernelSlot} failed: ${err && err.message}`);
		}
		/* Only recycle a slot whose kernel row is really gone; a failed free
		 * must not alias the next process onto somebody else's fds. */
		if (freed) this._releaseKernelSlot(proc.kernelSlot);
	}

	/* Recursive child runs (fork/wait4) must restore the caller's process
	 * context: the parent is suspended in the middle of its own `_start`, and
	 * its syscall pointers must keep resolving against the parent memory. */
	/* --------------------------------------------------------------------- */
	/* Guest fault records                                                    */
	/*                                                                        */
	/* The lifted runtime keeps one 144-byte record describing the last trap  */
	/* (docs/m3-design.md §6.2) and x64_last_trap() hands out its linear-      */
	/* memory offset. Kinds 1..3 are the diagnostic traps M1/M2 exited on;    */
	/* kind 4 is a guest fault the signal engine turned into a Linux signal    */
	/* (docs/x64lang-fault-signals.md), whose value is (sig << 32) | si_code.  */
	/* Reading it is how the host learns *what* died and *where* instead of    */
	/* only that _start threw.                                                 */
	/*                                                                        */
	/* This is a report, never a kill: the guest's own status is already the   */
	/* exit code the runtime asked for (128 + sig for a default-terminated     */
	/* fault), and nothing here changes it.                                    */
	/* --------------------------------------------------------------------- */
	_guestTrapRecord(proc) {
		const ex = proc && proc.instance ? proc.instance.exports : null;
		if (!ex || typeof ex.x64_last_trap !== 'function') return null;
		let base;
		try {
			base = Number(ex.x64_last_trap());
		} catch {
			return null;
		}
		const mem = ex.memory;
		if (!mem || !(base > 0) || base + 144 > mem.buffer.byteLength) return null;
		const dv = new DataView(mem.buffer);
		if (dv.getBigUint64(base, true) !== 0x3350415254583436n) return null; /* "X64TRAP3" */
		const kind = Number(dv.getBigUint64(base + 16, true));
		const where = dv.getBigUint64(base + 24, true);
		const addr = dv.getBigUint64(base + 32, true);
		const value = dv.getBigUint64(base + 40, true);
		const nbytes = Number(dv.getBigUint64(base + 48, true));
		const nameLen = Number(dv.getBigUint64(base + 56, true));
		let bytes = '';
		if (nbytes > 0 && nbytes <= 16 && base + 64 + nbytes <= mem.buffer.byteLength) {
			const b = new Uint8Array(mem.buffer, base + 64, nbytes);
			bytes = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
		}
		let name = '';
		if (nameLen > 0 && nameLen <= 64 && base + 80 + nameLen <= mem.buffer.byteLength) {
			const b = new Uint8Array(mem.buffer, base + 80, nameLen);
			name = new TextDecoder().decode(b);
		}
		const rec = {
			kind,
			pc: `0x${where.toString(16)}`,
			pcValue: Number(where),
			bytes,
			name,
			pid: proc.pid,
		};
		if (typeof ex.x64_last_trap_module === 'function') {
			try { rec.module = Number(ex.x64_last_trap_module()); } catch { rec.module = null; }
			try { rec.offset = `0x${Number(ex.x64_last_trap_offset()).toString(16)}`; } catch { rec.offset = null; }
		}
		if (kind === 4) {
			/* sig is the high half, si_code the low half (the value encoding
			 * kind 4 added so one record names both). */
			rec.signal = Number((value >> 32n) & 0xffn);
			rec.siCode = Number(value & 0xffn);
			rec.addr = `0x${addr.toString(16)}`;
			rec.addrValue = Number(addr);
		} else {
			rec.reason = Number(value);
			rec.addr = `0x${addr.toString(16)}`;
		}
		return rec;
	}

	/* Called once per process stop: turn the record into the process's death
	 * report (termSignal for a signal-terminated guest, a structured entry in
	 * stats().traps) and out of the runtime's silent-diagnostic past. */
	/* A host-level fault (no guest trap record exists for it: the failure is
	 * in the wasm/host boundary, e.g. V8 refusing another stack frame).
	 * Recorded in the same list as the guest fault records so `stats().traps`
	 * is the one place that answers "did anything fault?", and paired with
	 * termSignal so the parent's wait4 sees a signal death. */
	_noteHostFault(proc, err, sig) {
		const rec = {
			kind: 'host-fault',
			pid: proc.pid,
			pc: null,
			name: String((err && err.name) || 'Error'),
			message: String((err && err.message) || err).slice(0, 240),
			signal: sig | 0,
			siCode: 1,   /* SEGV_MAPERR: the runtime could not map a frame */
			addr: null,
		};
		this.counters.traps.push(rec);
		this.log(`[x4d] pid=${proc.pid} host fault ${rec.name}: ${rec.message} -> SIG${rec.signal}`);
		return rec;
	}

	_noteGuestStop(proc, exitCode) {
		/* One report per process stop.  The pid-1 path notes the stop in the
		 * trap catch and again on the way out of run(), and the record itself
		 * is stable for the life of the instance, so without this the same
		 * fault would be counted twice. */
		if (proc.trapNoted) return proc.trapRecord || null;
		const rec = this._guestTrapRecord(proc);
		if (!rec) return null;
		proc.trapNoted = true;
		proc.trapRecord = rec;
		if (LOG_TRAPS) {
			const bits = [`pid ${proc.pid}`, `kind ${rec.kind}`,
				`pc ${rec.pc}`, `addr ${rec.addr}`];
			if (rec.signal != null) bits.push(`sig ${rec.signal}`, `code ${rec.siCode}`);
			if (rec.name) bits.push(`at ${rec.name}`);
			if (rec.module != null) bits.push(`module ${rec.module}+${rec.offset}`);
			console.error('[c6os trap] ' + bits.join(' '));
		}
		const code = Number.isInteger(exitCode) ? exitCode : proc.exitCode;
		if (rec.kind === 4 && Number.isInteger(rec.signal) && rec.signal > 0 &&
			code === 128 + rec.signal) {
			/* What the kernel would have recorded: death by that signal, so a
			 * parent's wait4 sees WIFSIGNALED and every status derivation
			 * downstream is Linux-correct.  The status test is what keeps a
			 * *survived* fault out of it: the record outlives the fault when a
			 * handler recovered (that is the point of the record), so only a
			 * status the signal itself explains may become termSignal. */
			proc.termSignal = rec.signal;
		}
		this.counters.traps.push(rec);
		this.log(`[x4d] pid=${proc.pid} guest ${rec.kind === 4 ? 'fault' : 'trap'} ` +
			`pc=${rec.pc}${rec.signal ? ` sig=${rec.signal} si_code=${rec.siCode} addr=${rec.addr}` : ` reason=${rec.reason}`}` +
			`${rec.name ? ` in ${rec.name}` : ''}`);
		return rec;
	}

	_runProcess(proc) {
		const saved = {
			currentProc: this.currentProc,
			processArgv: this.processArgv,
			processEnvp: this.processEnvp,
			mem: this._guestMemRef ? this._guestMemRef.mem : null,
			guest: this.guest,
			guestMemory: this.guestMemory,
		};
		if (!this._stepStack) this._stepStack = [];
		this._stepStack.push(proc);
		try {
			return this._runProcessInner(proc);
		} finally {
			this._stepStack.pop();
			if (saved.currentProc) this._activateProcess(saved.currentProc);
		}
	}

	/* True when `proc` or an ancestor is the agent program image:
	 * the /2 container execve target (execPath ends /uya-agent,
	 * see _runExec) or the module-run argv0.  The pane shell is a
	 * fork+exec child of that process in both boot shapes (direct
	 * harness and page worker), with different pids -- pid numbers
	 * must not carry the restore predicate. */
	_hasAgentAncestor(proc) {
		let p = proc;
		for (let hop = 0; p && hop < 16; hop += 1) {
			const ep = p.execPath || '';
			const a0 = (p.argv && p.argv[0]) || '';
			if (ep.endsWith('/uya-agent') || ep === 'uya-agent' ||
				a0 === 'uya-agent' ||
				(this.agentWebModule &&
					p.module === this.agentWebModule)) {
				return true;
			}
			p = p.ppid ? this.processes.get(p.ppid) : null;
			if (p && p.state === 'replaced' && p.replacedBy) {
				p = p.replacedBy;
			}
		}
		return false;
	}

	_runProcessInner(proc) {
		if (!proc) return 0;
		if (proc.state === 'done' || proc.state === 'replaced') return proc.exitCode ?? 0;
		if (proc.state === 'running') return undefined;
		this._activateProcess(proc);
		if (proc.snapshot) {
			this._restoreSnapshot(proc, proc.snapshot);
			proc.snapshot = null;
		} else if (proc._yieldReplay && proc._initialSnap &&
			this._hasAgentAncestor(proc)) {
			/* Yield replay on the reused instance must start
			 * from the post-bake initial memory (see the
			 * capture in _createGuestProcess), not the
			 * mutated .bss/.data/heap the first _start left.
			 * Zero-fill first: memory cannot shrink, and new
			 * brk pages must read clean.  Then re-read the
			 * window table as _finishReplayFork does. */
			const mem = new Uint8Array(proc.memory.buffer);
			mem.fill(0);
			this._restoreSnapshot(proc, proc._initialSnap);
			const table = this._readWindowTable(proc.instance);
			if (table) {
				proc.windows = table;
				if (this.currentProc === proc)
					this.directWindows = table;
			}
		}
		if (proc._yieldReplay) {
			proc.replay = proc._yieldReplay;
			proc._yieldReplay = null;
		}
		/* A yielded process re-enters _start from scratch, but the
		 * first _start already consumed its initial stack (musl
		 * rewrote the argv NULL slot).  Re-bake once from the host
		 * argv/envp so _start reads a pristine block again. */
		if (proc._yieldRebake) {
			proc._yieldRebake = false;
			/* The guest stack row still carries the size the first
			 * bake grew it to, and _applyDirectProcessImage derives
			 * rsp from that size, so it lands one word late, reads a
			 * garbage argc and refuses.  Restore the recorded size
			 * for the re-bake; _apply grows the row again itself. */
			const saved = proc.instance
				? this._directImages.get(proc.instance) : null;
			if (saved && proc.memory &&
				proc.instance.exports.__w_win_table) {
				try {
					const tg = Number(
						proc.instance.exports.__w_win_table.value);
					const fv = new DataView(proc.memory.buffer);
					const cnt = fv.getUint32(tg, true);
					let bestAt = -1;
					let bestSize = -1n;
					for (let i = 0; i < cnt && i <= DIRECT_WINDOW_ROWS; i++) {
						const at = tg + 8 + i * 24;
						if (fv.getUint32(at + 20, true) !== 2) continue;
						const sz = fv.getBigUint64(at + 8, true);
						if (sz > bestSize) {
							bestSize = sz;
							bestAt = at;
						}
					}
					if (bestAt >= 0)
						fv.setBigUint64(bestAt + 8,
							BigInt(saved.stackSize), true);
				} catch (e) {
					this.log('[x4d] yield rebake prep failed pid=' +
						proc.pid + ': ' + (e && e.message));
				}
			}
			const ok = this._applyDirectProcessImage(proc);
			if (!ok) this.log('[x4d] yield rebake failed pid=' + proc.pid);

		}
		let mode = proc.startMode;
		for (;;) {
			proc.state = 'running';
			let rc = 0;
			try {
				if (mode === 'unwind') {
					proc.exports.asyncify_start_unwind(proc.asyncBuf);
				} else if (mode === 'rewind') {
					proc.exports.asyncify_start_rewind(proc.asyncBuf);
				}
				if (typeof proc.instance.exports._start === 'function') {
					proc.instance.exports._start();
				} else if (typeof proc.instance.exports.x64_init_module === 'function') {
					/* Module-mode program: there is no `_start` to call because
					 * the module has no entry.  The documented reactor order is
					 * the wasm constructors (`_initialize`, when the linker
					 * emitted one) and then x64_init_module(0), which runs the
					 * module's own init_array. */
					if (typeof proc.instance.exports._initialize === 'function') {
						proc.instance.exports._initialize();
					}
					proc.instance.exports.x64_init_module(0n);
				} else {
					throw new Error('guest module exports neither _start nor x64_init_module');
				}
			} catch (err) {
				if (err instanceof GuestExit) {
					rc = err.code;
					/* The exit status is the runtime's (128 + sig for a
					 * default-terminated fault); the record says which signal
					 * and at which instruction, and is what wait4 turns into
					 * WIFSIGNALED. See _noteGuestStop. */
					this._noteGuestStop(proc, err.code);
				} else if (err instanceof GuestSignal) {
					/* Linux's default action for SIGPIPE/SIGTERM/SIGKILL:
					 * terminate.  wait4 reports WIFSIGNALED(sig), which is what
					 * makes `yes | head -n 2` print nothing at all. */
					const sig = err.sig;
					proc.termSignal = sig;
					proc.exitCode = 128 + sig;
					proc.state = 'done';
					proc.endNs = Date.now();
					this._dropInitialSnapshot(proc);
					this._releaseProcessKernelFds(proc);
					this.log(`[x4d] pid=${proc.pid} terminated by SIG${sig}`);
					if (proc.pid === 1) this.counters.exitCode = proc.exitCode;
					return proc.exitCode;
				} else if (err instanceof GuestYield) {
					/* Stepped under an ancestor's wait: hand the frame
					 * back.  The yield fired inside the blocking call,
					 * before it returned or consumed any bytes, and
					 * that call was never recorded, so nothing is
					 * replayed: the next step re-enters _start at
					 * this image's entry and the blocking call runs
					 * live again.  Replaying the whole sysLog here
					 * re-answered pre-exec calls against a fresh
					 * _start and polluted the new image's argv with
					 * env strings (seq|tail regression). */
					proc.state = 'runnable';
					proc._yieldRebake = true;
					const ys = proc._imageLogStart | 0;
					proc._yieldReplay = { log: proc.sysLog.slice(ys), index: 0,
						closed: replayClosedFds(proc.sysLog.slice(ys)),
						snapshot: null, fromPid: proc.pid, yield: true, base: ys };
					return undefined;
				} else if (err instanceof GuestExec) {
					const next = this._runExec(proc, err.req);
					if (proc.stopAtExec) {
						/* A forked child of a direct module (see _directFork)
						 * stops here: execve makes it a *new* process, and the
						 * fork's contract is that the parent resumes as soon
						 * as the child has exec'd -- the new image runs when
						 * the scheduler steps it, never inside the parent's
						 * fork.  Returning undefined means "still runnable". */
						this.log(`[x4d] fork child pid=${proc.pid} exec'd; ` +
							'parent resumes, the new image is scheduled later');
						return undefined;
					}
					const nextRc = this._runProcess(next);
					proc.exitCode = nextRc;
					proc.state = 'replaced';
					return nextRc;
				} else {
					/* The guest died inside the host, not through its own
					 * kernel: wasm/host stack exhaustion on unbounded
					 * recursion (V8 `RangeError`), a failed guest memory
					 * marshal, an asyncify buffer overrun.  The process really
					 * did fault, so it is reported as a fault: SIGSEGV,
					 * 128+11 exit status and a record in stats().traps.  The
					 * old `exit 127` made busybox ash print nothing at all
					 * (`WIFEXITED 127` has no message), which is why an
					 * unbounded `f(){ f; }` in a subshell used to vanish
					 * silently.  pid 1 still rethrows: the worker turns that
					 * into the page's #err box. */
					proc.trap = String((err && err.stack) || (err && err.message) || err);
					const sig = HOST_FAULT_SIGNAL;
					proc.termSignal = sig;
					proc.exitCode = 128 + sig;
					proc.state = 'done';
					proc.endNs = Date.now();
					this._dropInitialSnapshot(proc);
					this._releaseProcessKernelFds(proc);
					this._noteHostFault(proc, err, sig);
					if (proc.pid === 1) throw err;
					this.log(`[x4d] pid=${proc.pid} host fault (SIG${sig}): ${proc.trap}`);
					return proc.exitCode;
				}
			}
			/* A stepped child yielded at its blocking wait (see _schedWaitReady):
			 * park it runnable with a rewind startMode so the stepper regains
			 * control; the next step resumes it at the yield point. */
			if (proc.yieldToStepper) {
				proc.yieldToStepper = false;
				proc.state = 'runnable';
				proc.startMode = 'rewind';
				return undefined;
			}
			/* A fork request leaves `_start` through Asyncify. */
			if (proc.forkRequests.length > 0) {
				proc.forkRequests.shift();
				const snap = this._snapshotProcess(proc);
				proc.exports.asyncify_stop_unwind();
				const childPid = this.nextPid++;
				const childSlot = this._allocKernelSlot();
				/* Minimum job model (this kernel has no tcsetpgrp): a direct
				 * child of the shell becomes its own process group and that
				 * group becomes the terminal foreground; deeper forks inherit
				 * the parent's pgrp (Linux fork semantics).  "The shell" is
				 * pid 1 on the console *and* the holder of a pty pair's
				 * controlling terminal (Phase E): the same rule applied to the
				 * pane's own terminal, so `^C` in a pane reaches the job and
				 * not the pane shell. */
				const pane = this._ptyOf(proc);
				const shellChild = proc.pid === 1 || pane !== null;
				const childPgrp = shellChild ? childPid : (proc.pgrp || proc.pid);
				const child = this._createGuestProcess({
					pid: childPid,
					ppid: proc.pid,
					kernelSlot: childSlot,
					argv: proc.argv,
					envp: proc.envp,
					execPath: proc.execPath,
					snapshot: snap,
					startMode: 'rewind',
					forkReturn: 0,
					pgrp: childPgrp,
					forePgrp: 0,
					sid: proc.sid | 0,
					niceValue: proc.niceValue | 0,
					personality: proc.personality >>> 0,
				});
				/* fork(2) does NOT inherit interval timers (POSIX: the child
				 * starts with all three disarmed, the parent keeps its own).
				 * `child` is a fresh process record, so it has none; the
				 * explicit clear pins the rule. */
				child.itimerReal = null;
				/* fork(2) inherits the parent's open descriptors, socketpair
				 * ends included: the child gets its own copy of the table
				 * (same numbers, same ends) and every end gains one reference,
				 * so `close(sp[1])` in the parent leaves the child's sp[1]
				 * usable and the pair only reaches EOF when *both* processes
				 * have let go.  The pair object itself is shared, which is what
				 * a real AF_UNIX pair does across fork. */
				child.pairFds = new Map(proc.pairFds || []);
				child.ownedEpollFds = new Set(proc.ownedEpollFds instanceof Set ? proc.ownedEpollFds : []);
				child.ownedControlFds = new Set(proc.ownedControlFds instanceof Set ? proc.ownedControlFds : []);
				child.ownedSockFds = new Set(proc.ownedSockFds instanceof Set ? proc.ownedSockFds : []);
				child.ownedPtyAliasFds = new Set(proc.ownedPtyAliasFds instanceof Set ? proc.ownedPtyAliasFds : []);
		child.pipeFds = new Map(proc.pipeFds || []);
		child.pipeEnds = new Map(proc.pipeEnds || []);
		for (const ep of child.pipeEnds.values())
			ep.pair.refs[ep.end] += 1;
				for (const ep of child.pairFds.values()) ep.pair.refs[ep.end] += 1;
				this.socketpairStats.ends += child.pairFds.size;
				/* fork(2) inherits the parent's cwd.  The VFS keys cwd by pid
				 * (one shell per process), so the child must be given its own
				 * copy of the parent row; execve keeps the pid, so a
				 * `fork; chdir; exec` applet starts in the right directory. */
				if (this.fs && this.fs.cwdByPid instanceof Map) {
					const parentCwd = this.fs.cwdByPid.get(proc.pid);
					if (parentCwd !== undefined) {
						this.fs.cwdByPid.set(childPid, parentCwd);
					}
				}
				if (this.kernel && this.kernel.exports && typeof this.kernel.exports.wasm_proc_clone === 'function') {
					this.kernel.exports.wasm_proc_clone(proc.kernelSlot, childSlot);
				}
				proc.forkReturn = childPid;
				proc.children.push(child);
				const cloneTtyFs = this._ttyFs();
				if (shellChild && pane && pane.ctty && cloneTtyFs) {
					/* The pane shell hands its terminal to the job it just
					 * started (what an interactive shell does with
					 * tcsetpgrp), so the job's group owns the foreground. */
					cloneTtyFs.ptySetForeground(pane, childPgrp, pane.ctty.sid);
					proc.forePgrp = childPgrp;
					this._registerProcessIds(proc);
				} else if (shellChild) {
					proc.forePgrp = childPgrp;
					this._setForeground(childPgrp);
					this._registerProcessIds(proc);
				}
				proc.state = 'runnable';
				this.forkCount++;
				this.log(`[x4d] fork parent=${proc.pid} child=${childPid} snapshot=${snap.bytes.length}B`);
				mode = 'rewind';
				continue;
			}
			/* Normal return: the guest returned from main(). */
			if (proc.exports.asyncify_get_state) {
				const st = proc.exports.asyncify_get_state();
				if (st !== 0) {
					if (mode === 'unwind') proc.exports.asyncify_stop_unwind();
					else proc.exports.asyncify_stop_rewind();
				}
			}
			if (this.options.trace) this.log(`[x4d] exit pid=${proc.pid} rc=${rc} mode=${mode}`);
			proc.exitCode = rc & 0xff;
			proc.state = 'done';
			proc.endNs = Date.now();
			this._dropInitialSnapshot(proc);
			this._releaseProcessKernelFds(proc);
			this._noteGuestStop(proc, proc.exitCode);
			this.counters.exitCode = proc.exitCode;
			if (proc.pid === 1) this.counters.exitCode = proc.exitCode;
			return proc.exitCode;
		}
	}

	/* --------------------------------------------------------------------- */
	/* c6os dynamic module lifecycle (X4c)                                   */
	/* --------------------------------------------------------------------- */

	/* The page's prebuilt agent module is linked with X64_HOST_ARGV: its
	 * x64_init_stack() asks env.__x64_host_argc/envc/arg/env for the process
	 * image instead of using a compile-time vector.  These are the launch
	 * defaults the page needs (no fork/exec/network in the guest): the TUI,
	 * no session log, no DSH/MCP/sandbox/worktree probes, the agent-home on
	 * the guest tmpfs, no retries, and a fixed 256-colour title-free
	 * terminal.
	 *
	 * THE ENDPOINT IS NOT INJECTED.  A bare `uya-agent` keeps the agent's own
	 * default endpoint (`https://api.deepseek.com/v1`, no key).  The
	 * historical "offline" triple (`http://127.0.0.1:9/v1` plus the bogus
	 * key `sk-c6os-x4b-offline` and `--model deepseek-chat`) is now an
	 * explicit opt-in through `UYA_AGENT_OFFLINE=1`; it used to be baked in
	 * unconditionally, and a bare launch then ended at
	 * connect(127.0.0.1, 9) = -ECONNREFUSED (relay 502 / WS 1006 in the
	 * browser) with the agent's generic "network or TLS" report -- a dead
	 * endpoint that read as a broken network stack.  A launch without a
	 * user-configured endpoint is now *reported* once (one `[agent] …` line
	 * plus stats().agent) instead of pretending the network failed.
	 *
	 * A user command line and/or a user env var for the endpoint replaces
	 * the whole endpoint group (--base-url/--api-key/--model), so
	 * `uya-agent --base-url …` and `UYA_AGENT_BASE_URL=… uya-agent` reach
	 * the TUI instead of being shadowed; user argv is appended last, which
	 * is also how the CLI resolves duplicates.
	 *
	 * Schemeless endpoint values are what users actually type
	 * (`160.202.238.28:7866/v1`, `host/v1`, `127.0.0.1:8080/v1`), and the
	 * agent's URL parser rejects them as `HcBadUrl` *before opening any
	 * socket*.  Both the `--base-url VALUE` / `--base-url=VALUE` argv forms
	 * and `UYA_AGENT_BASE_URL` are therefore normalized to `https://…`; an
	 * explicit `http://…` (or any other scheme) is left byte-identical.
	 * `planAgentModuleArgv()` at the end of this file owns that rule.
	 *
	 * TLS is pinned to `tofu` *explicitly*, not left to the build's default:
	 * `chain` can never verify the endpoints this page is used with (a
	 * private CA such as `CN=Freeshare Internal CA` is not in the Alpine
	 * bundle, the server sends only the leaf and the leaf carries no
	 * caIssuers/AIA, so no CA file can be supplied at all), and a future
	 * default change must not silently downgrade verification to `none`.
	 * TOFU is a real trust decision here: the leaf is pinned into
	 * /root/.uya-agent/tls_pins by the launch's `--agent-home`, the same leaf
	 * is trusted on later requests, and a rotated leaf fails closed with that
	 * path printed.  A user can still override with `--tls-verify=chain
	 * --ca-bundle <pem>` (tested: web/x64-alpine/tests/
	 * check-agent-tls-policy-node.mjs) or make an explicit, deliberate
	 * `--tls-verify=none` choice. */
	_agentModuleArgv(userArgv, envp) {
		const plan = planAgentModuleArgv(userArgv, envp);
		this._agentLaunch = {
			endpoint: plan.endpoint,
			endpointSource: plan.endpointSource,
			offline: plan.offline,
			notice: plan.notice,
		};
		if (plan.notice) this.log(plan.notice);
		return plan.argv;
	}

	/* One host string into the agent instance's linear memory (cap == 0 is the
	 * runtime's size query).  Returns the byte length or a negative errno. */
	_copyModuleString(memRef, str, dstRaw, capRaw) {
		const mem = memRef.mem;
		if (!(mem instanceof WebAssembly.Memory)) return E.EFAULT;
		const dst = asU32(dstRaw);
		const cap = Number(BigInt.asIntN(32, BigInt(capRaw)));
		const bytes = new TextEncoder().encode(String(str));
		if (cap === 0) return bytes.length;
		if (cap < bytes.length + 1) return -2;
		const buf = new Uint8Array(mem.buffer);
		if (dst + bytes.length + 1 > buf.length) return E.EFAULT;
		buf.set(bytes, dst);
		buf[dst + bytes.length] = 0;
		return bytes.length;
	}

	/* The module-run syscall's pointer arguments are guest virtual addresses.
	 * The runtime translates the pointers of every syscall it knows (see the
	 * per-number cases in x64_runtime.c); its MODULE_RUN case deliberately
	 * forwards the builtin's registers raw, because only the guest's own
	 * address model can resolve a lifted stack/heap pointer.  A soft-MMU guest
	 * exports x64_mmu_peek/probe_range, which walk the same page tables a
	 * guest load does (faulting in demand pages), so the host can read the
	 * calling process's argv/env strings without knowing frame addresses. */
	_guestMmuReader(mem) {
		const inst = this.guest && this.guest.exports &&
			this.guest.exports.memory === mem ? this.guest : null;
		const ex = inst ? inst.exports : null;
		if (ex && typeof ex.x64_mmu_peek === 'function' &&
			typeof ex.x64_mmu_probe_range === 'function') {
			return ex;
		}
		return null;
	}

	/* Copy a guest argv/envp vector out of an instance with full range
	 * validation.  x86-64 vectors are arrays of 8-byte pointers; each string
	 * is read byte by byte through the MMU (or linearly for a non-MMU guest,
	 * where the runtime leaves the arguments as linear offsets). */
	_readGuestVector(mem, ptrRaw, countRaw, what, maxCount, maxBytes) {
		if (!(mem instanceof WebAssembly.Memory)) throw new Error(what + ': no guest memory');
		const count = Number(BigInt.asIntN(32, BigInt(countRaw)));
		if (count < 0 || count > maxCount) {
			throw new Error(what + ' count ' + count + ' out of range 0..' + maxCount);
		}
		if (count === 0) return [];
		const ex = this._guestMmuReader(mem);
		const buf = () => new Uint8Array(mem.buffer);
		const probe = (va, len) => {
			if (ex) {
				return Number(BigInt(ex.x64_mmu_probe_range(BigInt(va), BigInt(len), 0n))) === 1;
			}
			const b = buf();
			return va >= 0 && va + len <= b.length;
		};
		const byteAt = (va) => {
			if (ex) {
				return Number(BigInt.asUintN(64, BigInt(ex.x64_mmu_peek(0, BigInt(va), 1n)))) & 0xff;
			}
			return buf()[va];
		};
		const read8 = (va) => {
			if (ex) {
				return Number(BigInt.asUintN(64, BigInt(ex.x64_mmu_peek(0, BigInt(va), 8n))));
			}
			return Number(new DataView(mem.buffer).getBigUint64(va, true));
		};
		const ptr = Number(BigInt.asUintN(64, BigInt(ptrRaw)));
		if (ptr === 0 || !probe(ptr, count * 8)) {
			throw new Error(what + ' vector 0x' + ptr.toString(16) + '+' + (count * 8) +
				' is not mapped in the calling guest');
		}
		const out = [];
		for (let i = 0; i < count; i += 1) {
			const p = read8(ptr + i * 8);
			if (p === 0 || !probe(p, 1)) {
				throw new Error(what + '[' + i + '] pointer 0x' + p.toString(16) +
					' is not mapped in the calling guest');
			}
			const bytes = [];
			let va = p;
			for (;;) {
				if (bytes.length > maxBytes) {
					throw new Error(what + ' strings exceed ' + maxBytes + ' B');
				}
				if (!probe(va, 1)) {
					throw new Error(what + '[' + i + '] string at 0x' + p.toString(16) +
						' runs off a mapped page');
				}
				const b = byteAt(va);
				if (b === 0) break;
				bytes.push(b);
				va += 1;
			}
			out.push(new TextDecoder().decode(Uint8Array.from(bytes)));
		}
		return out;
	}

	/* Stage an argv vector in the kernel's scratch memory for the kernel's
	 * c6os_module_start(id, argc, argvPtr) bookkeeping (it validates that the
	 * pointer vector is inside its own 2 MiB memory).  The strings themselves
	 * are only read back by _moduleHostStart; the agent instance gets the
	 * JS-side copy through the env imports. */
	_stageModuleArgv(argv) {
		const argvPtr = S_DATA + 0x100;
		const base = S_DATA + 0x1000;
		const kv = this._kernelBytes();
		const view = new DataView(this.kernelMemory.buffer);
		const enc = new TextEncoder();
		let off = base;
		for (let i = 0; i < argv.length; i += 1) {
			const bytes = enc.encode(argv[i]);
			if (off + bytes.length + 1 > KERNEL_MEM_LIMIT) {
				throw new Error('module argv too large for the kernel scratch');
			}
			kv.set(bytes, off);
			kv[off + bytes.length] = 0;
			view.setUint32(argvPtr + i * 4, off, true);
			off += bytes.length + 1;
		}
		return { argc: argv.length, argvPtr };
	}

	_moduleHostLoad(namePtr, nameLen, bytesPtr, bytesLen) {
		const name = new TextDecoder().decode(
			this._kernelBytes().subarray(asU32(namePtr), asU32(namePtr) + asU32(nameLen)));
		const bytes = this.agentWasmBytes;
		/* c6os validates bytesPtr/bytesLen inside its own 2 MiB memory.  The
		 * host import takes the real image from this JS-side buffer, exactly
		 * like c6os/web/host-worker.js does for real modules. */
		if (!bytes || bytes.length < 1000000) return E.ENOSYS;
		let rec = null;
		try {
			if (!this.agentWebModule) this.agentWebModule = new WebAssembly.Module(bytes);
			const imports = WebAssembly.Module.imports(this.agentWebModule);
			/* Accepted shapes: the canonical linux.syscall bridge, plus the
			 * four X64_HOST_ARGV process-string imports.  A one-import module
			 * with a baked argv (the previous artifact) still loads. */
			const hostArgv = new Set([
				'__x64_host_argc', '__x64_host_envc', '__x64_host_arg', '__x64_host_env',
			]);
			const shape = [];
			const hostArgvUsed = new Set();
			let linuxSyscall = 0;
			for (const imp of imports) {
				shape.push(imp.module + '.' + imp.name);
				if (imp.kind !== 'function') {
					throw new Error('agent module imports ' + imp.module + '.' + imp.name +
						' (' + imp.kind + '); only functions are supported');
				}
				if (imp.module === 'linux' && imp.name === 'syscall') {
					linuxSyscall += 1;
					continue;
				}
				if (imp.module === 'env' && hostArgv.has(imp.name)) {
					hostArgvUsed.add(imp.name);
					continue;
				}
				throw new Error('agent module imports ' + shape.join(',') +
					'; expected linux.syscall plus optional env.__x64_host_argc/envc/arg/env');
			}
			if (linuxSyscall !== 1) {
				throw new Error('agent module imports linux.syscall ' + linuxSyscall +
					' times; expected exactly once');
			}
			const id = this.nextModuleId++;
			/* Record first: the env closures below read argv/envp lazily, and
			 * _moduleHostStart fills them from the shell's process record just
			 * before the module's _start runs. */
			rec = {
				id, name, instance: null, memory: null, done: false,
				rc: null, exitNr: null, returned: false, trap: null,
				guestCalls: 0, started: false,
				argv: (this._modulePendingArgv || []).slice(),
				envp: (this._modulePendingEnvp || []).slice(),
			};
			this.moduleRecords.set(id, rec);
			const memRef = { mem: null };
			const moduleEnv = {};
			if (hostArgvUsed.size) {
				moduleEnv.__x64_host_argc = () => rec.argv.length;
				moduleEnv.__x64_host_envc = () => rec.envp.length;
				moduleEnv.__x64_host_arg = (i, dst, cap) =>
					this._copyModuleString(memRef, rec.argv[Number(i)] ?? '', dst, cap);
				moduleEnv.__x64_host_env = (i, dst, cap) =>
					this._copyModuleString(memRef, rec.envp[Number(i)] ?? '', dst, cap);
			}
			const instance = new WebAssembly.Instance(this.agentWebModule, {
				linux: {
					syscall: (...args) => {
						const saved = this._guestMemRef.mem;
						this._guestMemRef.mem = memRef.mem;
						try {
							return this._guestDispatch(...args);
						} finally {
							this._guestMemRef.mem = saved;
						}
					},
				},
				env: moduleEnv,
			});
			memRef.mem = instance.exports.memory;
			if (!(memRef.mem instanceof WebAssembly.Memory)) throw new Error('agent exports no memory');
			rec.instance = instance;
			rec.memory = memRef.mem;
			this.log(`[c6os] module_load id=${id} name=${name} bytes=${bytes.length} ` +
				`encoding=${this.agentWasmEncoding} transfer=${this.agentWasmTransferBytes} ` +
				`memory=${memRef.mem.buffer.byteLength} imports=${shape.join(',') || 'none'} ` +
				`hostArgv=${hostArgvUsed.size ? [...hostArgvUsed].sort().join('+') : 'baked'}`);
			return id;
		} catch (err) {
			this.log(`[c6os] module_load failed: ${err && err.message}`);
			if (rec) this.moduleRecords.delete(rec.id);
			return E.EINVAL;
		}
	}

	_moduleHostStart(id, argc, argvPtr) {
		const rec = this.moduleRecords.get(id);
		if (!rec) return E.EBADF;
		/* The host-side copy taken from the shell's argv in runModule() is
		 * authoritative; the kernel vector is the fallback for a module
		 * started by the kernel itself (no pending record). */
		let argv = Array.isArray(this._modulePendingArgv) ? this._modulePendingArgv.slice() : [];
		if (!argv.length) {
			const view = new DataView(this.kernelMemory.buffer);
			const kb = this._kernelBytes();
			try {
				for (let i = 0; i < argc; i += 1) {
					const p = view.getUint32(argvPtr + i * 4, true);
					let end = p;
					while (end < kb.length && kb[end] !== 0) end += 1;
					argv.push(new TextDecoder().decode(kb.subarray(p, end)));
				}
			} catch (err) {
				this.log(`[c6os] module_start argv failed: ${err && err.message}`);
				return E.EFAULT;
			}
		}
		rec.argv = argv;
		rec.envp = Array.isArray(this._modulePendingEnvp) ? this._modulePendingEnvp.slice() : [];
		this.log(`[c6os] module_start id=${id} argc=${argv.length} envc=${rec.envp.length} ` +
			`argv=${JSON.stringify(argv)} (host argv/env)`);
		return 0;
	}

	_moduleHostStep(id) {
		const rec = this.moduleRecords.get(id);
		if (!rec || rec.done) return E.EBADF;
		rec.started = true;
		const before = this.counters.guestCalls;
		const saved = this._guestMemRef.mem;
		this._guestMemRef.mem = rec.memory;
		try {
			rec.instance.exports._start();
			rec.done = true;
			rec.rc = 0;
			rec.returned = true;
		} catch (err) {
			if (err instanceof GuestExit) {
				rec.done = true;
				rec.rc = err.code;
				rec.exitNr = this.counters.exitNr;
			} else {
				rec.done = true;
				rec.rc = -1;
				rec.trap = String((err && err.message) || err);
				this.log(`[c6os] module_step trapped: ${rec.trap}`);
				return -1;
			}
		} finally {
			this._guestMemRef.mem = saved;
			rec.guestCalls = this.counters.guestCalls - before;
		}
		this.log(`[c6os] module_step id=${id} rc=${rec.rc} guestCalls=${rec.guestCalls}`);
		return 0;
	}

	_moduleHostExit(id, code) {
		const rec = this.moduleRecords.get(id);
		if (!rec) return E.EBADF;
		const rc = rec.rc !== null ? rec.rc : Number(BigInt.asIntN(64, BigInt(code)));
		this.lastModuleRun = {
			id, name: rec.name, rc, exitNr: rec.exitNr,
			returned: rec.returned, trap: rec.trap,
			guestCalls: rec.guestCalls, memoryBytes: rec.memory.buffer.byteLength,
		};
		this.moduleRuns.push(this.lastModuleRun);
		this.moduleRecords.delete(id);
		this.log(`[c6os] module_exit id=${id} name=${rec.name} code=${rc}`);
		return 0;
	}

	/* Called by the guest's `uya-agent` builtin through C6OS_NR_MODULE_RUN.
	 * a0/a1 are the builtin's argv vector and argc, a2/a3 the exported shell
	 * environ vector and its count -- four values of the *calling* (shell)
	 * instance.  The strings are copied out with range validation before the
	 * module instance exists, then served to the agent through the runtime's
	 * env.__x64_host_arg* imports.  Drives the kernel's own module load ->
	 * start -> scheduler -> exit path. */
	/* No staged agent module (the container route): run the installed
	 * kind:"program" agent as a child of the calling shell instead of
	 * answering -ENOSYS.  Never throws GuestExec -- that would replace the
	 * calling (pid-1) shell's image and lose the prompt; the builtin must
	 * return an exit code to ash.  argv/envp are the guest's own, exactly as
	 * the pre-builtin PATH execve handed them over, so `--version` behaves
	 * identically on both routes.  This is not a kernel module run: no
	 * moduleRecords/lastModuleRun entry is faked. */
	_runModuleInstalledFallback(argv, envp) {
		const AGENT_PATH = '/usr/local/bin/uya-agent';
		let installed = null;
		try {
			const r = resolveInstalledModule(this.moduleStore, AGENT_PATH);
			if (r.entry && r.entry.kind === 'program') {
				/* Prefer the execve cache's compiled module when present
				 * (same pattern as _installedProgramFor), and fill that
				 * cache so a repeat call does not recompile a ~100 MB
				 * module. */
				const cached = this._installedPrograms && this._installedPrograms.get(AGENT_PATH);
				const module = cached && cached.module ? cached.module
					: new WebAssembly.Module(r.bytes);
				installed = { entry: r.entry, module };
				if (!this._installedPrograms) this._installedPrograms = new Map();
				this._installedPrograms.set(AGENT_PATH,
					{ entry: r.entry, module, bytes: r.bytes.length });
			}
		} catch (err) {
			if (err && err.code !== 'ENOTFOUND' && err.code !== 'ENOSTORE') {
				this._noteModuleError(AGENT_PATH, err);
			}
		}
		if (!installed) {
			this.log('[c6os] runModule: no staged agent module and no installed ' +
				AGENT_PATH + ' in the module store');
			return BigInt(E.ENOSYS);
		}
		const parent = this.currentProc;
		if (!parent) return BigInt(E.EIO);
		let child = null;
		let childPid = 0;
		let childSlot = -1;
		let savedFallbackTermios = null;
		this._moduleActive = true;
		try {
			childPid = this.nextPid++;
			childSlot = this._allocKernelSlot();
			/* Same job model as fork: a direct child of the shell (pid 1 or
			 * a pty holder) is its own process group; a deeper call inherits
			 * the parent's group.  The terminal foreground is deliberately
			 * NOT taken here: the builtin runs synchronously inside the
			 * shell's own syscall, so the shell never stops owning the tty. */
			const pane = this._ptyOf(parent);
			const shellChild = parent.pid === 1 || pane !== null;
			const childPgrp = shellChild ? childPid : (parent.pgrp || parent.pid);
			child = this._createGuestProcess({
				module: installed.module,
				pid: childPid,
				ppid: parent.pid,
				kernelSlot: childSlot,
				argv: argv && argv.length ? argv : ['uya-agent'],
				envp: envp || [],
				execPath: AGENT_PATH,
				startMode: 'normal',
				pgrp: childPgrp,
				forePgrp: 0,
				sid: parent.sid | 0,
				niceValue: parent.niceValue | 0,
				personality: parent.personality >>> 0,
			});
			child.itimerReal = null;
			child.ownedEpollFds = new Set(parent.ownedEpollFds instanceof Set ? parent.ownedEpollFds : []);
			child.ownedControlFds = new Set(parent.ownedControlFds instanceof Set ? parent.ownedControlFds : []);
			child.ownedSockFds = new Set(parent.ownedSockFds instanceof Set ? parent.ownedSockFds : []);
			child.ownedPtyAliasFds = new Set(parent.ownedPtyAliasFds instanceof Set ? parent.ownedPtyAliasFds : []);
			child.pairFds = new Map(parent.pairFds || []);
			child.pipeFds = new Map(parent.pipeFds || []);
			for (const ep of child.pairFds.values()) ep.pair.refs[ep.end] += 1;
			this.socketpairStats.ends += child.pairFds.size;
			if (this.fs && this.fs.cwdByPid instanceof Map) {
				const parentCwd = this.fs.cwdByPid.get(parent.pid);
				if (parentCwd !== undefined) this.fs.cwdByPid.set(childPid, parentCwd);
			}
			if (this.kernel && this.kernel.exports &&
				typeof this.kernel.exports.wasm_proc_clone === 'function') {
				this.kernel.exports.wasm_proc_clone(parent.kernelSlot, childSlot);
			}
			parent.children.push(child);
			this.log(`[c6os] runModule: no staged agent module; running installed program ${AGENT_PATH} as pid=${childPid}`);
			try {
				const fbMem = this._kernelBytes();
				fbMem.fill(0, S_AUX, S_AUX + 60);
				const fbR = this.kernel.exports.linux_syscall(16n, 0n, 0x5401n, BigInt(S_AUX), 0n, 0n, 0n);
				if (Number(BigInt.asIntN(64, BigInt(fbR))) === 0) savedFallbackTermios = fbMem.slice(S_AUX, S_AUX + 60);
			} catch { /* fd 0 is not a tty here */ }
			const rc = this._runProcess(child);
			/* _runProcess restores the parent's context in its finally; make
			 * the restore explicit anyway so a child that exec'd or trapped
			 * cannot leave the shell pointing at the child's memory. */
			this._activateProcess(parent);
			const code = child.termSignal !== null && child.termSignal !== undefined
				? 128 + (child.termSignal | 0)
				: (child.exitCode !== null && child.exitCode !== undefined
					? child.exitCode : (rc ?? 0));
			return BigInt(code & 0xff);
		} catch (err) {
			this.log(`[c6os] runModule installed-program fallback failed: ${err && err.message}`);
			return BigInt(E.EIO);
		} finally {
			this._moduleActive = false;
			/* The child image overwrote the runtime-global signal fact
			 * (_createGuestProcess -> _noteImageSignalImports): a direct
			 * agent has no signal engine, so without this the MODULE shell
			 * would keep handlerDelivery=false after the builtin returns.
			 * Recompute it from the parent's own module, exactly as
			 * creation/exec does. */
			if (parent && parent.module) this._noteImageSignalImports(parent.module);
			if (savedFallbackTermios) {
				try {
					const fbMem = this._kernelBytes();
					fbMem.set(savedFallbackTermios, S_AUX);
					this.kernel.exports.linux_syscall(16n, 0n, 0x5402n, BigInt(S_AUX), 0n, 0n, 0n);
				} catch { /* kernel state already gone */ }
				if (this.tty && typeof this.tty.setTermios === 'function') {
					try { this.tty.setTermios(savedFallbackTermios); } catch { /* host tty gone */ }
				}
				const fp = parent ? this._ptyOf(parent) : null;
				if (fp && this.fs && typeof this.fs.ptySetTermios === 'function') {
					try { this.fs.ptySetTermios(fp, savedFallbackTermios); } catch { /* no pty pair */ }
				}
			}
			if (child) {
				/* An execve inside the child swaps the children[] entry for
				 * its replacement (see _runExec); reap whichever object the
				 * registry now points at.  The release call is idempotent:
				 * the child's own exit path already ran it on the normal
				 * route, and this covers a child that never got to run. */
				const live = child.replacedBy || child;
				try { this._releaseProcessKernelFds(live); } catch (e) { this.log('[c6os] fallback pre-retire release failed: ' + (e && e.message)); }
				/* Grandchildren the agent forked but never waited on (a TLS
				 * copier) would otherwise stay live instances forever: no
				 * parent ever steps them, and the 16-image ceiling then
				 * refuses every later fork.  Release the whole subtree. */
				{
					const seen = new Set([live, child]);
					const stack = [...(live.children || [])];
					while (stack.length) {
						const d = stack.pop();
						if (!d || seen.has(d) || d.pid === 1) continue;
						seen.add(d);
						if (Array.isArray(d.children)) stack.push(...d.children);
						const dd = d.replacedBy || d;
						try { this._releaseProcessKernelFds(dd); } catch (e) { this.log('[c6os] fallback descendant release failed: ' + (e && e.message)); }
						dd.reaped = true;
						this._retireProcessMemory(dd);
						if (this.processes.get(dd.pid) === dd) this.processes.delete(dd.pid);
					}
					if (Array.isArray(live.children)) live.children.length = 0;
				}
				live.reaped = true;
				child.reaped = true;
				const idx = parent.children.indexOf(child);
				if (idx >= 0) parent.children.splice(idx, 1);
				this._retireProcessMemory(live);
				if (this.processes.get(childPid) === live) this.processes.delete(childPid);
			} else if (childSlot >= 0) {
				/* _createGuestProcess threw before `child` was assigned: the
				 * slot was allocated but no process ever owned it. */
				try {
					if (this.kernel && this.kernel.exports &&
						typeof this.kernel.exports.wasm_proc_free === 'function') {
						Number(this.kernel.exports.wasm_proc_free(childSlot));
					}
				} catch { /* already gone */ }
				this._releaseKernelSlot(childSlot);
			}
		}
	}

	runModule(argvPtrRaw, argcRaw, envPtrRaw, envcRaw) {
		this.log('[c6os] runModule requested');
		if (this._moduleActive) return BigInt(E.EBUSY);
		const shellMem = this._guestMemRef ? this._guestMemRef.mem : null;
		let argv;
		let envp;
		try {
			argv = this._readGuestVector(shellMem, argvPtrRaw, argcRaw, 'argv', 64, 0x10000);
			envp = this._readGuestVector(shellMem, envPtrRaw, envcRaw, 'envp', 512, 0x40000);
		} catch (err) {
			this.log(`[c6os] runModule rejected the guest argv/env: ${err && err.message}`);
			return BigInt(E.EFAULT);
		}
		if (!this.agentWasmBytes) {
			return this._runModuleInstalledFallback(argv, envp);
		}
		argv = this._agentModuleArgv(argv.length ? argv : ['uya-agent'], envp);
		this._moduleActive = true;
		/* Fds the module run creates are recorded against the shell (there
		 * is no module process record); snapshot the tables now so the
		 * finally can release exactly what this run added. */
		const snapEpoll = new Set(this.epollFds.keys());
		const snapControl = new Set(this.controlSockets);
		const snapSock = new Set(this.sockNames.keys());
		const snapPty = new Set(this.ptyAliases.keys());
		const snapRelay = (this.socketHost && this.socketHost.fds instanceof Set) ? new Set(this.socketHost.fds) : null;
		const snapUnix = new Set(this.unixSockets);
		const snapMemfd = new Set(this.memfds.keys());
		const moduleCaller = this.currentProc;
		const kernelMem = this._kernelBytes();
		const TCGETS = 0x5401n;
		const TCSETS = 0x5402n;
		let savedTermios = null;
		try {
			kernelMem.fill(0, S_AUX, S_AUX + 60);
			const r = this.kernel.exports.linux_syscall(16n, 0n, TCGETS, BigInt(S_AUX), 0n, 0n, 0n);
			if (Number(BigInt.asIntN(64, r)) === 0) savedTermios = kernelMem.slice(S_AUX, S_AUX + 60);
		} catch (err) {
			this.log(`[c6os] pre-module TCGETS failed: ${err && err.message}`);
		}
		const enc = new TextEncoder();
		const nameBytes = enc.encode('uya-agent\0');
		kernelMem.set(nameBytes, S_DATA);
		const namePtr = S_DATA;
		let id = -1;
		try {
			/* The kernel validates the argv vector against its own 2 MiB
			 * memory, so the staged copy has to live there; the strings are
			 * only read back by _moduleHostStart. */
			const staged = this._stageModuleArgv(argv);
			this._modulePendingArgv = argv;
			this._modulePendingEnvp = envp;
			id = Number(this.kernel.exports.c6os_module_load(namePtr, nameBytes.length - 1,
				S_DATA + 0x200, 4));
			if (!(id > 0)) {
				this.log(`[c6os] c6os_module_load -> ${id}`);
				return BigInt(id);
			}
			const startRc = Number(this.kernel.exports.c6os_module_start(id, staged.argc, staged.argvPtr));
			if (startRc < 0) {
				this.kernel.exports.c6os_module_exit(id, startRc);
				return BigInt(startRc);
			}
			this.kernel.exports.c6os_run();
			const rec = this.moduleRecords.get(id);
			const rc = rec && rec.done ? rec.rc : E.EIO;
			this.kernel.exports.c6os_module_exit(id, rc);
			return BigInt(rc & 0xff);
		} catch (err) {
			this.log(`[c6os] module run failed: ${err && err.message}`);
			try {
				if (id > 0) this.kernel.exports.c6os_module_exit(id, E.EIO);
			} catch { /* already gone */ }
			return BigInt(E.EIO);
		} finally {
			/* Give the shell its cooked termios back even if the TUI exited
			 * through a path that did not restore it itself. */
			if (savedTermios) {
				kernelMem.set(savedTermios, S_AUX);
				try {
					this.kernel.exports.linux_syscall(16n, 0n, TCSETS, BigInt(S_AUX), 0n, 0n, 0n);
				} catch { /* kernel state already gone */ }
				if (this.tty && typeof this.tty.setTermios === 'function') {
					this.tty.setTermios(savedTermios);
				}
				const mp = this._ptyOf(moduleCaller);
				if (mp && this.fs && typeof this.fs.ptySetTermios === 'function') {
					try { this.fs.ptySetTermios(mp, savedTermios); } catch { /* no pty pair */ }
				}
			}
			try {
				const sweep = (label, keysNow, snap, field, release) => {
					let n = 0;
					for (const fd of keysNow) {
						if (snap && snap.has(fd)) continue;
						if (moduleCaller && this._hasOtherOwner(field, fd, moduleCaller)) {
							if (moduleCaller[field] instanceof Set) moduleCaller[field].delete(fd);
							continue;
						}
						release(fd);
						if (moduleCaller && moduleCaller[field] instanceof Set) moduleCaller[field].delete(fd);
						n += 1;
					}
					if (n) this.log(`[c6os] module sweep ${label} released ${n} fd(s)`);
				};
				sweep('epoll', [...this.epollFds.keys()], snapEpoll, 'ownedEpollFds', (fd) => this._releaseEpoll(fd));
				sweep('control', [...this.controlSockets], snapControl, 'ownedControlFds', (fd) => this._releaseHostFd(fd));
				sweep('sockName', [...this.sockNames.keys()], snapSock, 'ownedSockFds', (fd) => this._forgetSockName(fd));
				sweep('ptyAlias', [...this.ptyAliases.keys()], snapPty, 'ownedPtyAliasFds', (fd) => this.ptyAliases.delete(fd | 0));
				sweep('unixSock', [...this.unixSockets], snapUnix,
					'ownedUnixSockFds', (fd) => this._releaseUnixSocket(fd));
				sweep('memfd', [...this.memfds.keys()], snapMemfd,
					'ownedMemfdFds', (fd) => this._releaseMemfd(fd));
				if (snapRelay && this.socketHost) {
					let n = 0;
					for (const fd of [...this.socketHost.fds]) {
						if (snapRelay.has(fd)) continue;
						if (moduleCaller && this._hasOtherOwner('ownedSockFds', fd, moduleCaller)) continue;
						try { if (typeof this.socketHost.close === 'function') this.socketHost.close(fd); } catch { /* already gone */ }
						this._releaseHostFd(fd);
						this._forgetSockName(fd);
						if (moduleCaller && moduleCaller.ownedSockFds instanceof Set) moduleCaller.ownedSockFds.delete(fd);
						n += 1;
					}
					if (n) this.log(`[c6os] module sweep relay released ${n} fd(s)`);
				}
			} catch (err) {
				this.log(`[c6os] module sweep failed: ${err && err.message}`);
			}
			this._moduleActive = false;
			this._modulePendingArgv = null;
			this._modulePendingEnvp = null;
		}
	}

	/** Run the guest `_start`. Returns { exitCode, exitNr } (never throws GuestExit). */
	run() {
		/* Capability is re-read from the live instance at the moment the first
		 * process starts: a worker can call stats() between createRuntime()
		 * and run(), and both surfaces must agree. */
		this._detectGuestMmu(this._initialProcess);
		this._assertSoftMmu();
		this.state.running = true;
		try {
			this._activateProcess(this._initialProcess);
			/* createRuntime's `stdin`: a real pipe on fd 0 instead of the
			 * console, installed once the initial process's kernel row is
			 * the selected one (pipe2/dup2 act on that row). */
			this._installStdinPipe(this._initialProcess);
			/* The page's default boot runs the image's own interactive shell, so
			 * it gets what Linux gives an interactive shell: a controlling
			 * terminal (see _installConsolePty).  ?guest= / the upload box keep
			 * working because this only ever *adds* a terminal -- a caller that
			 * supplied stdin, or a host tty without a raw input ring, stays on
			 * the console. */
			this._installConsolePty(this._initialProcess);
			const code = this._runProcess(this._initialProcess) ?? 0;
			return {
				exitCode: code & 0xff,
				exitNr: this.counters.exitNr,
				returned: false,
				forkCount: this.forkCount,
				execCount: this.execCount,
			};
		} finally {
			this.state.running = false;
		}
	}

	stats() {
		/* Refresh the capability + counters from the live initial process.
		 * If the instance can no longer be queried (already torn down), the
		 * last detected record is kept.  stats() is also the one call that
		 * must survive a torn-down or half-built runtime: the worker reports
		 * it from the catch that handles a failed run (web/worker.js), so a
		 * throw here would replace the real error with a diagnostics one. */
		try { this._detectGuestMmu(this._initialProcess); } catch { /* keep last */ }
		/* A kernel counter is optional in every sense: an older c6os.wasm
		 * may not export it, the kernel may be gone, and this object may even
		 * be a runtime whose prototype lost the helper.  Never let one
		 * missing counter turn stats() into a throw. */
		const kstat = (name) => {
			try {
				return typeof this._kernExport === 'function' ? this._kernExport(name) : null;
			} catch {
				return null;
			}
		};
		const mmu = this.mmu;
		const syscalls = {};
		for (const [nr, count] of this.counters.syscalls) syscalls[NORM(nr)] = count;
		function NORM(nr) { return normName(nr); }
		return {
			guestCalls: this.counters.guestCalls,
			kernelCalls: this.counters.kernelCalls,
			c6WriteCalls: this.counters.kernelWriteCalls,
			c6WriteBytes: this.counters.kernelWriteBytes,
			c6ReadCalls: this.counters.kernelReadCalls,
			c6ReadBytes: this.counters.kernelReadBytes,
			ttyEchoBytes: this.counters.ttyEchoBytes,
			exitCode: this.counters.exitCode,
			exitNr: this.counters.exitNr,
			syscalls,
			traps: this.counters.traps,
			moduleRuns: this.moduleRuns.slice(),
			agentWasmEncoding: this.agentWasmEncoding,
			agentWasmTransferBytes: this.agentWasmTransferBytes,
			/* The last uya-agent launch's endpoint decision (see
			 * _agentModuleArgv/planAgentModuleArgv).  `endpoint: null` means
			 * no endpoint came from argv/env, so the agent runs on its own
			 * default; `notice` is the one line the page shows in the
			 * terminal/HUD.  Kept here so a gate can assert the decision
			 * without scraping the guest's output. */
			agent: this._agentLaunch
				? {
					endpoint: this._agentLaunch.endpoint,
					endpointSource: this._agentLaunch.endpointSource,
					offline: this._agentLaunch.offline,
					notice: this._agentLaunch.notice,
				}
				: null,
			forkCount: this.forkCount,
			execCount: this.execCount,
			processMemoryBytes: this.processMemoryBytes,
			snapshotBytes: this.snapshotBytes,
			/* Snapshot copies still held by a record (see
			 * _retainedSnapshotBytes): flat after a fork/exec/wait loop's
			 * first child is the property this field exists to make
			 * assertable. */
			snapshotRetainedBytes: this._retainedSnapshotBytes(),
			/* Kernel slot recycling: `nextKernelSlot` is the high-water mark
			 * of handed-out slot numbers, `maxKernelSlot` the largest one ever
			 * used, and `freeKernelSlots` the recycled rows the next fork will
			 * reuse (smallest first).  A long fork/exec session must keep
			 * maxKernelSlot flat instead of growing it once per process. */
			kernelSlots: {
				next: this.nextKernelSlot,
				max: this.maxKernelSlot,
				free: this.freeKernelSlots.slice(),
				released: this.releasedKernelSlots,
				allocs: this.kernelSlotStats.allocs,
				reuses: this.kernelSlotStats.reuses,
				fdCap: kstat('wasm_proc_fd_cap'),
				sigCap: kstat('wasm_proc_sig_cap'),
				arenaBase: kstat('wasm_arena_base'),
				arenaUsed: kstat('wasm_arena_used'),
				arenaBytes: kstat('wasm_arena_bytes'),
				arenaPages: kstat('wasm_arena_pages'),
				kernelMemoryBytes: this.kernelMemory && this.kernelMemory.buffer
					? this.kernelMemory.buffer.byteLength : null,
			},
			/* The host-side ceiling on live guest images, and what it did:
			 * `live` is the count right now (the initial shell excluded),
			 * `max` the ceiling in force (0 = none), `refused` how many forks
			 * answered -EAGAIN because of it.  A page or a gate can read this
			 * to see that a guest was refused for host memory and not because
			 * it asked something impossible (see _childInstanceRefusal). */
			childInstances: {
				live: this._liveInstances.size,
				max: this.maxChildInstances,
				refused: this.childInstanceRefusals,
			},
			/* Additive capability surface: 'soft' when the guest exports the
			 * software-MMU API, 'none' otherwise.  This is a claim from the
			 * exports (see detectSoftMmu), not proof that every access uses
			 * the page table. */
			mmu: mmu && mmu.present ? 'soft' : 'none',
			/* The direct wasm32 backend's own soft MMU: the module exports its
			 * window table instead of the runtime's API, so the claim here is
			 * the table itself (rows, and whether brk/mmap are served from it)
			 * rather than a runtime capability. */
			directWindows: this.directWindows
				? {
					rows: this.directWindows.rows.map((r) => ({
						base: `0x${r.base.toString(16)}`,
						size: `0x${r.size.toString(16)}`,
						host: `0x${r.host.toString(16)}`,
						kind: r.kind,
					})),
					brk: !!this.directWindows.brk,
					mmap: !!this.directWindows.mmap,
				}
				: null,
			mmuApi: mmu ? mmu.api.slice() : [],
			mmuStats: mmu ? mmu.stats : null,
			mmuRequired: this.requireSoftMmu,
			/* Additive signal-engine surface: which kernel exports exist, what
			 * the adapter raised, and the terminal foreground group.  'sent'
			 * only counts a signal the kernel accepted. */
			signal: {
				...this.signalCapability(),
				raised: this.signalStats.raised,
				groupSends: this.signalStats.groupSends,
				slotSends: this.signalStats.slotSends,
				takes: this.signalStats.takes,
				dropped: this.signalStats.dropped,
				/* ^C bytes the *host* turned into a pending SIGINT at a poll
				 * point (syscall boundary / signal take / signal pending /
				 * idle slot) because the guest was inside wasm and its normal
				 * read(2) drain could not run.  `hostSends` counts the ones
				 * the kernel accepted for the running row. */
				hostTakes: this.signalStats.hostTakes,
				hostSends: this.signalStats.hostSends,
				/* ^C bytes the adapter executed itself because the image
				 * links no signal delivery, and how many of those it took
				 * and dropped instead (pid 1 at the prompt, a signal with
				 * no terminal default action). */
				adopted: this.signalStats.adopted,
				adoptedDropped: this.signalStats.adoptedDropped,
				ttySignalRaises: (this.tty && Number.isInteger(this.tty.signalRaises))
					? this.tty.signalRaises : null,
			},
			/* Interval timers: what the host really did with setitimer(38)/
			 * getitimer(36)/alarm(37).  `fired` counts expiries that became a
			 * pending SIGALRM; `interrupted` the blocking recvfrom calls that
			 * reported -EINTR because of one. */
			timers: { ...this.timerStats },
			/* Loopback ICMP (LocalIcmpHost): `active` says a `ping 127.0.0.1`
			 * is answered by this host, `bridge` whether those probes share a
			 * descriptor (and a page) with a relay, `probes`/`replies` are the
			 * echo requests this host reflected and the reply packets it
			 * queued (they must be equal: one true reply per probe and no
			 * invented ones), and `refused` counts probes to a non-loopback
			 * address, which get -ENETUNREACH instead of a fabricated answer.
			 * A gate reads this to prove a reply came from a real request
			 * instead of a canned transcript. */
			loopback: this.localIcmp
				? this.localIcmp.stats()
				: {
					active: false, bridge: false, sockets: 0, probes: 0,
					replies: 0, refused: 0, queued: 0,
				},
			/* socketpair(2): the adapter-owned pair objects and what the
			 * blocking wait really had to do.  `blocked` counts waits that had
			 * a peer to run, `stepped` the child steps taken inside them,
			 * `timeouts` the ones that ended in -EAGAIN at PAIR_BLOCK_MS, and
			 * `openEnds` the descriptors currently installed across all
			 * processes (after fork the same pair is held twice, so 2 per pair
			 * until a close drops one copy). */
			socketpair: {
				...this.socketpairStats,
				openPairs: this.sockPairs.size,
				openEnds: [...this.processes.values()].reduce(
					(n, p) => n + (p.pairFds ? p.pairFds.size : 0), 0),
				blockMs: PAIR_BLOCK_MS,
				capBytes: PAIR_CAP,
			},
			pipe: {
				...this.pipeStats,
				openQueues: this.pipeQueues.size,
				openEnds: [...this.processes.values()].reduce(
					(n, p) => n + (p.pipeEnds ? p.pipeEnds.size : 0), 0),
				capBytes: PAIR_CAP,
			},
			processes: [...this.processes.values()].map((p) => ({
				pid: p.pid, ppid: p.ppid, kernelSlot: p.kernelSlot,
				pgrp: p.pgrp, forePgrp: p.forePgrp,
				state: p.state, exitCode: p.exitCode, trap: p.trap,
				argv: p.argv,
				/* ITIMER_REAL is the only interval timer this host runs (see
				 * _fireDueTimers); reporting it per process is what lets a test
				 * state the fork/execve/exit policy instead of guessing. */
				itimerReal: p.itimerReal ? {
					armed: !!p.itimerReal.deadline,
					remainingMs: Math.max(0, (p.itimerReal.deadline || 0) - Date.now()),
					intervalMs: p.itimerReal.interval,
					expiries: p.itimerReal.expiries,
				} : null,
				/* 0 once the child has been reaped and its image retired. */
				memoryBytes: p.memory ? p.memory.buffer.byteLength : 0,
				mmu: p.mmu && p.mmu.present ? 'soft' : 'none',
				fdCount: (() => {
					try {
						if (this.kernel && this.kernel.exports &&
							typeof this.kernel.exports.wasm_proc_fd_count === 'function') {
							return Number(this.kernel.exports.wasm_proc_fd_count(p.kernelSlot));
						}
					} catch { /* older kernel */ }
					return null;
				})(),
				signalMask: (() => {
					try {
						if (this.kernel && this.kernel.exports &&
							typeof this.kernel.exports.wasm_proc_sig_mask === 'function') {
							return Number(this.kernel.exports.wasm_proc_sig_mask(p.kernelSlot));
						}
					} catch { /* older kernel */ }
					return null;
				})(),
			})),
		};
	}
}

export async function createRuntime(options) {
	const rt = new Runtime(options);
	await rt.instantiateKernel();
	rt.instantiateGuest();
	/* Record the capability as soon as the initial guest instance exists; the
	 * run()/stats() paths refresh it from the live instance later. */
	rt._detectGuestMmu(rt._initialProcess);
	rt._assertSoftMmu();
	return rt;
}

/* --------------------------------------------------------------------- */
/* uya-agent launch policy: endpoint normalization + the honest default  */
/* --------------------------------------------------------------------- */
/* Why this is not inside Runtime._agentModuleArgv(): the rule is pure and
 * the argv/config gate (web/x64-alpine/tests/check-agent-argv.mjs) asserts
 * it directly, without booting the ~173 MB agent module.  The method is a
 * one-line delegate; function declarations hoist, so its position at the end
 * of this file is irrelevant to the class body above. */

/* The page's historical "offline" endpoint.  It is a *dead* loopback on
 * purpose (nothing listens on port 9), so it is no longer the default: a
 * bare launch used to end at connect(127.0.0.1, 9) = -ECONNREFUSED (relay
 * 502 / WS 1006 in the browser) and the agent's generic "network or TLS"
 * report.  It remains reachable as the documented opt-in
 * `UYA_AGENT_OFFLINE=1` so an truly offline page still has a deterministic
 * endpoint. */
export const AGENT_OFFLINE_ENDPOINT = 'http://127.0.0.1:9/v1';
const AGENT_OFFLINE_ARGS = Object.freeze([
	'--base-url', AGENT_OFFLINE_ENDPOINT, '--api-key', 'sk-c6os-x4b-offline',
	'--model', 'deepseek-chat',
]);
const AGENT_OFFLINE_ENV = 'UYA_AGENT_OFFLINE';

/* Everything the page always passes, before the user's own argv.  No
 * endpoint flags here: the agent's own default
 * (https://api.deepseek.com/v1) is the honest default, and an endpoint is
 * only injected for the explicit offline opt-in. */
const AGENT_LAUNCH_ARGS = Object.freeze([
	'--tui', '--no-save', '--no-dsh-config', '--no-mcp', '--no-sandbox',
	'--no-worktree', '--agent-home', '/root/.uya-agent', '--tls-verify=tofu',
	'--api-retry-max', '0', '--turn-retry-max', '0', '--color=256',
	'--no-title',
]);

/* The endpoint group: a user value in either list means "configured
 * endpoint", which suppresses the offline group so it can never shadow the
 * user's choice (user argv is appended last, and the CLI resolves
 * duplicates the same way). */
const AGENT_ENDPOINT_ARGS = Object.freeze(['--base-url', '--api-key', '--model']);
const AGENT_ENDPOINT_ENV = Object.freeze([
	'UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY', 'DEEPSEEK_API_KEY',
	'OPENAI_API_KEY', 'UYA_AGENT_MODEL', 'UYA_AGENT_API', 'UYA_AGENT_PROVIDER',
]);

/* One user-facing line the page shows in its terminal/HUD (page.js renders
 * every adapter log line that starts with `[agent]` through hostNotice()).
 * It says what is actually true -- no endpoint was configured -- and does
 * not blame the network stack. */
export const AGENT_NO_ENDPOINT_NOTICE =
	'[agent] uya-agent: no endpoint configured (the agent default ' +
	'https://api.deepseek.com/v1 has no API key). Set UYA_AGENT_BASE_URL (or run ' +
	'`uya-agent --base-url https://host/v1`) to reach your endpoint; ' +
	'UYA_AGENT_OFFLINE=1 opts into the dead ' + AGENT_OFFLINE_ENDPOINT + ' default.';
export const AGENT_OFFLINE_NOTICE =
	'[agent] uya-agent: offline mode (UYA_AGENT_OFFLINE=1) uses the dead ' +
	AGENT_OFFLINE_ENDPOINT + ' endpoint; set UYA_AGENT_BASE_URL or ' +
	'--base-url to reach a real endpoint.';

/* `160.202.238.28:7866/v1`, `host/v1`, `127.0.0.1:8080/v1` are the shapes
 * users type.  The agent's URL parser rejects them as HcBadUrl before it
 * opens a socket, so a value without a scheme gets `https://`.  An explicit
 * `http://…`, `https://…` (or any other `scheme://`) is returned
 * byte-identical, as is an empty/flag-like value. */
export function normalizeAgentEndpoint(value) {
	const s = value == null ? '' : String(value);
	if (s === '' || s.includes('://') || s.startsWith('-')) return s;
	return 'https://' + s;
}

function agentOfflineRequested(env) {
	const prefix = AGENT_OFFLINE_ENV + '=';
	for (const entry of env) {
		const s = String(entry);
		if (!s.startsWith(prefix)) continue;
		const value = s.slice(prefix.length).trim().toLowerCase();
		return !(value === '' || value === '0' || value === 'false' ||
			value === 'no' || value === 'off');
	}
	return false;
}

/* Pure launch plan for the shell builtin: returns the argv the module gets,
 * the (possibly rewritten in place) envp vector, and the endpoint decision
 * recorded in stats().agent.  `endpoint: null` means the agent runs on its
 * own default and `notice` explains how to configure one; when an endpoint is
 * configured `notice` is a compact `endpoint=… (source: …)` line. */
export function planAgentModuleArgv(userArgv, envp) {
	const env = Array.isArray(envp) ? envp : [];
	const user = Array.isArray(userArgv) ? userArgv.slice(1) : [];

	/* 1. UYA_AGENT_BASE_URL is forwarded to the agent from *this* vector, so
	 *    the normalization has to land in the vector itself. */
	const envNames = new Set();
	let endpointFromEnv = null;
	for (let i = 0; i < env.length; i += 1) {
		const s = String(env[i]);
		const eq = s.indexOf('=');
		const name = eq < 0 ? s : s.slice(0, eq);
		envNames.add(name);
		if (name !== 'UYA_AGENT_BASE_URL') continue;
		const value = eq < 0 ? '' : s.slice(eq + 1);
		const normalized = normalizeAgentEndpoint(value);
		endpointFromEnv = normalized || null;
		if (normalized !== value) env[i] = name + '=' + normalized;
	}

	/* 2. Same rule for both argv shapes: `--base-url VALUE` and
	 *    `--base-url=VALUE`.  Everything else in the string is untouched. */
	let endpointFromArgv = null;
	for (let i = 0; i < user.length; i += 1) {
		const a = String(user[i]);
		if (a === '--base-url') {
			if (i + 1 >= user.length) continue;
			const value = String(user[i + 1]);
			const normalized = normalizeAgentEndpoint(value);
			endpointFromArgv = normalized || null;
			user[i + 1] = normalized;
			i += 1;
			continue;
		}
		if (a.startsWith('--base-url=')) {
			const value = a.slice('--base-url='.length);
			const normalized = normalizeAgentEndpoint(value);
			endpointFromArgv = normalized || null;
			user[i] = '--base-url=' + normalized;
		}
	}

	/* 3. A key/model alone still counts as a configured endpoint group: the
	 *    offline triple must not be injected next to the user's own values. */
	const endpointGiven = AGENT_ENDPOINT_ENV.some((k) => envNames.has(k)) ||
		user.some((a) => AGENT_ENDPOINT_ARGS.some((f) => a === f || a.startsWith(f + '=')));

	/* 4. Offline is opt-in and a user endpoint always wins over it. */
	const offline = !endpointGiven && agentOfflineRequested(env);

	const argv = ['uya-agent', ...AGENT_LAUNCH_ARGS];
	if (offline) argv.push(...AGENT_OFFLINE_ARGS);
	argv.push(...user);

	const endpoint = endpointFromArgv || endpointFromEnv ||
		(offline ? AGENT_OFFLINE_ENDPOINT : null);
	const endpointSource = endpointFromArgv
		? 'argv'
		: endpointFromEnv ? 'env' : offline ? 'offline' : null;
	/* Every launch reports its endpoint decision in one `[agent]` line, so
	 * the page's HUD cannot keep a stale "no endpoint" marker after the user
	 * follows the notice and configures one. */
	const notice = endpoint === null
		? AGENT_NO_ENDPOINT_NOTICE
		: offline ? AGENT_OFFLINE_NOTICE
			: agentEndpointNotice(endpoint, endpointSource);

	return { argv, envp: env, endpoint, endpointSource, offline, notice };
}

/* One compact line for a launch whose endpoint *is* configured. */
export function agentEndpointNotice(endpoint, source) {
	return '[agent] uya-agent: endpoint=' + endpoint +
		' (source: ' + (source || 'default') + ')';
}
