#!/usr/bin/env node
/*
 * Node host for wasm32-linux modules built against the tombl/musl wasm32
 * sysroot in tools/wasm-linux/.
 *
 * ABI, deliberately not WASI:
 *   - the guest imports `linux.syscall(n, a1..a6)` (asm-generic / wasm32
 *     syscall numbers, 32-bit `long`, return >= 0 or -errno);
 *   - it also imports `linux.get_thread_area()` (musl's `__get_tp`);
 *   - forkable guests additionally import `linux.fork()`, a dedicated
 *     *async* import (see below);
 *   - signal-capable guests export `__indirect_function_table` so the host
 *     can call an installed wasm handler through its table index.  Because
 *     wasm32 function pointers are table indices, value 1 collides with
 *     SIG_IGN; guests that must install a real handler at index 1 import
 *     `linux.sigaction(sig, kind, index, flags, mask)`, an explicit channel
 *     where kind is 0=SIG_DFL / 1=SIG_IGN / 2=handler.  The raw rt_sigaction
 *     ABI is still supported (handler 0=DFL, 1=IGN, >=2=table index).
 *   - execution starts by calling the exported `_start`; `_Exit` ends it via
 *     SYS_exit_group/SYS_exit, which the host turns into a thrown sentinel.
 *
 * Multi-process model (V4, no host spawn): every wasm process owns its own
 * instance, linear memory, libc heap/mmap bookkeeping, thread pointer, fd
 * table and cwd.  `linux.fork()` is a separate import because Asyncify can
 * only suspend at imports it was built to instrument: a normal syscall
 * import cannot be turned into a suspension point after the fact.  For a
 * forkable guest, `wasm-opt --asyncify --pass-arg=asyncify-imports@linux.fork`
 * instruments the call chain; the host snapshots linear memory + all exported
 * globals (including `__stack_pointer`) while Asyncify is unwound, resumes
 * the parent with pid>0, and rewinds the child with fork()==0.  execve(221)
 * loads another wasm module from the guest VFS; wait4(260) reaps its status.
 * Modules without the Asyncify exports keep the original single-process path.
 *
 * Signal delivery (synchronous, no host process, no precomputed result):
 * `rt_sigaction`(134) records the handler per process as a wasm table index
 * plus flags; `kill`(129)/`tkill`(130)/`tgkill`(131) validate the target,
 * build a real 128-byte siginfo and 168-byte ucontext in the guest's *current*
 * linear memory, then call the guest handler through
 * `__indirect_function_table` with `(sig, siginfo*, ucontext*)`.  The guest
 * stack pointer is saved/restored around the call, so host memory beyond the
 * unwinding guest stack stays untouched.  Only signals with an installed
 * handler are delivered; SIG_DFL is a real termination (the syscall throws
 * the same GuestExit sentinel as exit_group), SIG_IGN is a real no-op, and
 * unsupported signal numbers/flags return -EINVAL.  rt_sigprocmask keeps a
 * real per-process 64-bit mask but delivers no signals on its own.
 *
 * The browser TTY line discipline reports an interrupt as a VfsError carrying
 * `errno=EINTR` and `signal=SIGINT` (the byte is already consumed).  syscall()
 * turns that into a real kill(SIGINT) of the current foreground process, then
 * returns -EINTR, so `cat` dies with WIFSIGNALED/130 instead of receiving a
 * literal 0x03.  A byte that arrives while the guest is not reading fd 0
 * (ping(1) loops on its ICMP socket) is taken by the fs shim's
 * takePendingInterruptSync() hook at the next syscall boundary and delivered
 * the same way.  A guest handler that ends in longjmp() traps with
 * `unreachable` on this wasm32 musl build; that specific trap is treated as
 * "handler ran" and the next fd 0 read gets one synthetic newline so the ash
 * command loop can re-prompt (other handler traps still fail).
 *
 * Do not use node:wasi here: WASI Preview 1 has a completely different import
 * surface (`wasi_snapshot_preview1.fd_write`, ...) and different numbers.
 *
 * Implemented syscalls (asm-generic numbering used by musl's wasm32 port):
 *   17 getcwd            23 dup               24 dup3
 *   25 fcntl             29 ioctl             34 mkdirat
 *   35 unlinkat          36 symlinkat         38 renameat
 *   45 truncate          46 ftruncate         48 faccessat
 *   49 chdir             50 fchdir            56 openat
 *   57 close             59 pipe2            61 getdents64        62 _llseek
 *   63 read              64 write            65 readv
 *   66 writev            73 ppoll            78 readlinkat
 *   79 newfstatat        80 fstat            82 fsync
 *   83 fdatasync         88 utimensat        93 exit
 *   94 exit_group        96 set_tid_address 113 clock_gettime
 *  220 clone             221 execve         260 wait4
 *   124 sched_yield    129 kill           130 tkill           131 tgkill
 *   134 rt_sigaction   135 rt_sigprocmask (mask bookkeeping)
 *   160 uname           166 umask           169 gettimeofday
 *   172 getpid          173 getppid         174..177 get*id
 *   178 gettid          198 socket (AF_INET: loopback UDP or options.net)
 *   199 socketpair (AF_UNIX only: real duplex in-memory fds)
 *   200 bind 203 connect 204 getsockname 205 getpeername
 *   206 sendto 207 recvfrom 210 shutdown
 *   208/209 setsockopt/getsockopt (bridge sockets: SO_ERROR + no-op options)
 *   211/212 sendmsg/recvmsg (bridge sockets: iovec + msg_name, no control)
 *   214 brk             215 munmap          222 mmap
 *   226 mprotect        244 set_thread_area 245 wasm_get_args
 *   261 prlimit64       278 getrandom
 *   291 statx -> -ENOSYS (musl then falls back to fstat/newfstatat)
 *   403 clock_gettime64 412 utimensat_time64 414 ppoll_time64
 *   439 faccessat2
 *  1000 host exec bridge (opt-in; see `options.hostExec` below)
 *   1001 pty pair: syscall(1001, int fds[2], flags) -> {master, slave}
 *        (host extension used by the guest openpty shim; no /dev/pts node)
 *
 * PTYs are real duplex fd descriptions sharing two in-memory byte queues.
 * TCGETS/TCSETS* and TIOCGWINSZ/TIOCSWINSZ operate on per-pair state; ECHO
 * and ICANON are honoured for master->slave input.  Job control (fg/bg,
 * process groups, session leader and controlling terminal) is NOT supported.
 *
 * The filesystem side lives in vfs.mjs: guest "/" is a real host directory
 * (`--root`, default the host cwd), with a chroot-style `..` check plus a
 * host-realpath containment check.  Everything else returns -ENOSYS so musl
 * keeps its fallback chains intact.
 *
 * Usage:
 *   node tools/wasm-linux/linux-host.mjs [--root DIR] <module.wasm> [args...]
 *
 * WASM_LINUX_ROOT and WASM_LINUX_CWD can set the exported root and the initial
 * guest cwd.  The import/export lists are printed to stderr so the program's
 * stdout stays byte-for-byte its own output.  Set WASM_LINUX_DEBUG=1 to log
 * unhandled syscalls (and failed ones), or WASM_LINUX_HOST_QUIET=1 to silence
 * the module summary.
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	Vfs,
	VfsError,
	AT_FDCWD,
	errno as E,
	hostErrno,
	openFlags,
} from './vfs.mjs';

const PAGE_SIZE = 65536;

/* asm-generic prot/mmap flags used by the raw wasm32 syscall ABI. */
const PROT_READ = 0x1;
const PROT_WRITE = 0x2;
const PROT_EXEC = 0x4;
const PROT_RW = PROT_READ | PROT_WRITE;
const MAP_PRIVATE = 0x02;
const MAP_ANONYMOUS = 0x20;
const MAP_ALLOWED = MAP_PRIVATE | MAP_ANONYMOUS;

const DEBUG = process.env.WASM_LINUX_DEBUG === '1';

/*
 * H1 loop-back-edge budget: a module instrumented by
 * tools/wasm-browser/instrument-budget.mjs calls `env.__budget(1)` once per
 * backward edge.  The per-edge cost is one add and one compare; the poll
 * (host clock plus the page's shared-memory words) runs once per
 * BUDGET_QUANTUM edges, which is well under the resolution of any clock a
 * spinner cares about.
 */
const BUDGET_QUANTUM = 1 << 14;

/* Guest-side kernel struct sizes (musl wasm32 / asm-generic). */
const KSTAT_SIZE = 104;
const UTSNAME_SIZE = 390;
const TERMIOS_SIZE = 60;
const WINSIZE_SIZE = 8;
const TIMESPEC64_SIZE = 16;
const TIMESPEC32_SIZE = 8;
const TIMEVAL_SIZE = 16;
/* struct itimerval in the pinned wasm32 sysroot: it_interval + it_value of
 * struct timeval, and this ILP32 build has 32-bit time_t / suseconds_t, so
 * the whole struct is 16 bytes (tv_sec@0, tv_usec@4, tv_sec@8, tv_usec@12).
 * Measured, not assumed: BusyBox ping's one-second probe timer arrives as
 * { 0, 0, 1, 0 } -- it_value.tv_sec = 1 at offset 8. */
const ITIMERVAL_SIZE = 16;
const POLLFD_SIZE = 8;
const IOVEC_SIZE = 8;
const RLIMIT64_SIZE = 16;
/* Guest signal ABI: musl wasm32 / asm-generic (measured against the pinned sysroot). */
/*
 * musl wasm32 has no SA_RESTORER in its arch bits, so k_sigaction is
 *   handler@0 / flags@4 / mask@8 (8 bytes)  -- 24 bytes total.
 * The 140-byte userspace `struct sigaction` is never passed to the kernel.
 */
const KSIGACTION_SIZE = 24;
const KSIGACTION_FLAGS = 4;
const KSIGACTION_MASK = 8;
const SIGSET_KERNEL_SIZE = 8; // kernel sigset_t is 64 bits, not musl's 128-byte userspace sigset_t
const SIGINFO_SIZE = 128; // si_signo@0 / si_errno@4 / si_code@8 / si_pid@12 / si_uid@16
const UCONTEXT_SIZE = 168; // musl wasm32 ucontext_t
const UC_SIGMASK = 40; // offsetof(ucontext_t, uc_sigmask) in the pinned sysroot
const SA_SIGINFO = 0x00000004;
const SA_RESTORER = 0x04000000;
const SI_USER = 0;
const SIGALRM = 14; // the one signal an ITIMER_REAL expiry raises
const SIGCHLD = 17; // queued to the parent when a guest child exits
/* SA_RESTART/SA_NODEFER/SA_RESETHAND are harmless for synchronous delivery;
 * SA_ONSTACK/SA_SIGINFO-without-table etc. are validated where relevant.
 * SA_RESTORER is set by musl itself and is required for the wasm32 restorer. */
const SA_RESTART_FLAG = 0x10000000;
const SA_NODEFER = 0x40000000;
const SA_RESETHAND = 0x80000000;
const SA_NOCLDSTOP = 1;
const SA_NOCLDWAIT = 2;
const SA_SUPPORTED =
	SA_NOCLDSTOP | SA_NOCLDWAIT | SA_SIGINFO | SA_RESTORER |
	SA_RESTART_FLAG | SA_NODEFER | SA_RESETHAND;

/* SYS_kill special pid values (asm-generic / Linux). */
const KILL_PROCESS_GROUP = -1;
const KILL_PROCESS_GROUP_ALL = -2; // not supported here

/*
 * Signal numbers: Linux allows 1..64.  musl reserves 32/33 for its internal
 * pthread cancellation signals, which are not meaningful in this guest.
 * SIGKILL(9)/SIGSTOP(19) are valid but never catchable or blockable.
 */
function sigNumberValid(sig) {
	return Number.isInteger(sig) && sig >= 1 && sig <= 64 && sig !== 32 && sig !== 33;
}
function sigCatchable(sig) {
	return sigNumberValid(sig) && sig !== 9 && sig !== 19;
}

const POLLIN = 0x0001;
const POLLPRI = 0x0002;
const POLLOUT = 0x0004;
const POLLERR = 0x0008;
const POLLNVAL = 0x0020;
const POLLHUP = 0x0010;
const POLLRDNORM = 0x0040;
const POLLWRNORM = 0x0100;

/* Verified against the pinned musl wasm32 sysroot:
 *   include/bits/ioctl.h: TCGETS/TCSETS/TCSETSW/TCSETSF, TIOCGWINSZ/TIOCSWINSZ
 *   include/bits/termios.h: struct termios (60 bytes), ICANON, ECHO, VEOF
 */
const TCGETS = 0x5401;
const TCSETS = 0x5402;
const TCSETSW = 0x5403;
const TCSETSF = 0x5404;
const TIOCGWINSZ = 0x5413;
const TIOCSWINSZ = 0x5414;
const FIONREAD = 0x541b;
const PTY_ICANON = 0x0002;
const PTY_ECHO = 0x0008;
const PTY_VEOF = 4;

/* Host extension: obtain a real master/slave fd pair.  Linux has no openpty
 * syscall, so the guest shim calls this instead of faking /dev/ptmx. */
const SYS_PTY_PAIR = 1001;

/*
 * Socket numbers are asm-generic / musl wasm32, NOT x86-64: the generated
 * sysroot header has __NR_socketpair=199 (x86-64 would be 53), socket=198,
 * bind=200, connect=203, sendto=206, recvfrom=207.
 *
 * AF_UNIX socketpair becomes two connected in-memory fd descriptions, so
 * read/write/close/EOF are the real fd operations the guest already performs.
 * AF_INET is a real in-memory loopback datagram model: 16-byte sockaddr_in,
 * port binding conflicts, per-socket datagram queues and source addresses are
 * all guest-visible state.  Without `options.net` the host models loopback
 * only: SOCK_STREAM, sendmsg/recvmsg, socket options and DNS are NOT emulated
 * and return honest errors, never fake success.
 *
 * `options.net` (optional, synchronous) is a bridge to a real network path:
 * AF_INET SOCK_STREAM/SOCK_DGRAM syscalls are delegated to it instead.  In the
 * browser it is backed by a nested Worker holding the WebSocket relay and DoH
 * fetches, so a blocked guest read waits in Atomics.wait while another thread
 * services the network.  The bridge only moves bytes: TLS, if a guest wants it,
 * stays in the guest.
 */
const SYS_SOCKET = 198;
const SYS_SOCKETPAIR = 199;
const SYS_BIND = 200;
const SYS_LISTEN = 201;
const SYS_ACCEPT = 202;
const SYS_CONNECT = 203;
const SYS_GETSOCKNAME = 204;
const SYS_GETPEERNAME = 205;
const SYS_SENDTO = 206;
const SYS_RECVFROM = 207;
const SYS_SETSOCKOPT = 208;
const SYS_GETSOCKOPT = 209;
const SYS_SHUTDOWN = 210;
const SYS_SENDMSG = 211;
const SYS_RECVMSG = 212;
const AF_UNIX = 1; // AF_LOCAL on Linux
const AF_INET = 2;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const IPPROTO_TCP = 6;
const IPPROTO_UDP = 17;
const SOL_SOCKET = 1;
/* Socket options the bridge path accepts as real no-ops: they change kernel
 * buffering/keepalive policy, not who may read or write the connection. */
const SO_REUSEADDR = 2;
const SO_ERROR = 4;
const SO_BROADCAST = 6;
const SO_SNDBUF = 7;
const SO_RCVBUF = 8;
const SO_KEEPALIVE = 9;
const SO_LINGER = 13;
const TCP_NODELAY = 1;
const IP_TTL = 2;
const MSG_DONTWAIT = 0x40;
const MSG_NOSIGNAL = 0x4000;
/* A blocked bridge read/connect is bounded: without a deadline a dead relay or
 * a server that never answers would hang the whole guest forever. */
const NET_IO_TIMEOUT_MS = 60000;
const NET_CONNECT_TIMEOUT_MS = 15000;
const NET_POLL_SLICE_MS = 500;
const SOCK_NONBLOCK = 0o4000;
/* musl's <sys/socket.h> for wasm32: SOCK_CLOEXEC 02000000 (same value as
 * O_CLOEXEC, vfs.mjs's openFlags.CLOEXEC).  One extra zero here made every
 * socket(SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK) fail with ESOCKTNOSUPPORT,
 * which is exactly what musl's own resolver does -- nslookup worked (plain
 * SOCK_DGRAM) while getaddrinfo() failed with EAI_SYSTEM/"bad address". */
const SOCK_CLOEXEC = 0o2000000;
/* sockaddr_in on musl wasm32: family@0 u16, port@2 BE u16, addr@4 BE u32. */
const SOCKADDR_IN_SIZE = 16;
const IN_ADDR_ANY = 0x00000000;
const IN_ADDR_LOOPBACK = 0x7f000001;
const UDP_FIRST_EPHEMERAL = 49152;
const UDP_QUEUE_MAX = 1024 * 1024;

/*
 * AF_INET interface ioctls.  The guest has no physical NIC -- external
 * traffic is a userspace relay -- so the host models exactly one interface,
 * `lo` (127.0.0.1/8), with the values Linux reports for an idle loopback
 * device.  There is no eth0 and no host address to invent.
 *
 * The guest is wasm32/ILP32, so its struct layouts differ from a 64-bit host:
 *   struct ifreq  = 32 bytes: 16-byte ifr_name + 16-byte union (sockaddr is
 *                  16 bytes, struct ifmap 16 bytes);
 *   struct ifconf = 8 bytes: int ifc_len at 0, 4-byte ifc_buf pointer at 4.
 * Verified against the pinned sysroot's <net/if.h>.  Writing x86-64's 40/16
 * would shift every ifreq the guest parses.
 */
const IFNAMSIZ = 16;
const IFREQ_SIZE = 32;
const IFMAP_SIZE = 16;
const IFF_UP = 0x1;
const IFF_LOOPBACK = 0x8;
const IFF_RUNNING = 0x40;
const LO_IFACE_FLAGS = IFF_UP | IFF_LOOPBACK | IFF_RUNNING;
const ARPHRD_LOOPBACK = 772;
const LO_IFNAME = 'lo';
const LO_NETMASK = 0xff000000;
const LO_MTU = 65536;
const LO_TXQLEN = 1000;
const SIOCGIFCONF = 0x8912;
const SIOCGIFFLAGS = 0x8913;
const SIOCGIFADDR = 0x8915;
const SIOCGIFDSTADDR = 0x8917;
const SIOCGIFBRDADDR = 0x8919;
const SIOCGIFNETMASK = 0x891b;
const SIOCGIFMETRIC = 0x891d;
const SIOCGIFMTU = 0x8921;
const SIOCGIFHWADDR = 0x8927;
const SIOCGIFMAP = 0x8970;
const SIOCGIFTXQLEN = 0x8942;
const IF_IOCTLS = new Set([
	SIOCGIFCONF, SIOCGIFFLAGS, SIOCGIFADDR, SIOCGIFDSTADDR, SIOCGIFBRDADDR,
	SIOCGIFNETMASK, SIOCGIFMETRIC, SIOCGIFMTU, SIOCGIFHWADDR, SIOCGIFMAP,
	SIOCGIFTXQLEN,
]);

/* Raw ICMP sockets (BusyBox ping).  Only IPv4 echo is modelled, and only
 * when the bridge exposes a real net.icmpEcho(); otherwise socket() is
 * honestly -EOPNOTSUPP. */
const SOCK_RAW = 3;
const IPPROTO_ICMP = 1;
const NET_ICMP_TIMEOUT_MS = 10000;

/* Linux errno values absent from vfs.mjs's errno table (asm-generic). */
const EI = Object.freeze({
	EDESTADDRREQ: 89,
	ENOTSOCK: 88,
	ENOPROTOOPT: 92,
	EPROTONOSUPPORT: 93,
	ESOCKTNOSUPPORT: 94,
	EOPNOTSUPP: 95,
	EAFNOSUPPORT: 97,
	EADDRINUSE: 98,
	EADDRNOTAVAIL: 99,
	ENETUNREACH: 101,
	ENOBUFS: 105,
	EISCONN: 106,
	ENOTCONN: 107,
	ECONNREFUSED: 111,
	EHOSTUNREACH: 113,
});
const SHUT_RD = 0;
const SHUT_WR = 1;
const SHUT_RDWR = 2;

const UTIME_NOW = 0x3fffffff;
const UTIME_OMIT = 0x3ffffffe;

const textEncoder = new TextEncoder();

export class GuestExit extends Error {
	constructor(code) {
		super(`guest exited with code ${code}`);
		this.name = 'GuestExit';
		this.code = code;
	}
}

/**
 * Default signal action: the guest died from a signal, not from exit_group().
 * `signal` is the raw signal number; wait4 encodes it as WIFSIGNALED and the
 * CLI maps it to the conventional shell status 128 + signal.
 */
export class SignalTermination extends Error {
	constructor(signal) {
		super(`guest terminated by signal ${signal}`);
		this.name = 'SignalTermination';
		this.signal = signal;
	}
}

/** execve() abandons the current image; the host runs the new one inline. */
class ExecRequest extends Error {
	constructor(req) {
		super('guest execve request');
		this.name = 'ExecRequest';
		this.req = req;
	}
}

/**
 * The loop-back-edge budget decided that this process must die.
 *
 * Thrown from inside `env.__budget`, i.e. from a wasm import, so it unwinds
 * exactly the frames of ONE guest process: the shell that started the wedge is
 * a separate wasm instance on the host's pump stack and keeps running.  The
 * host converts it into SIGKILL, so wait4 reports WIFSIGNALED and the guest
 * shell sees the same status 137 a real `kill -9` produces.
 */
class BudgetExceeded extends Error {
	constructor(reason) {
		super('budget: ' + reason);
		this.name = 'BudgetExceeded';
		this.reason = reason;
	}
}

function asI32(value) {
	return value | 0;
}

function asU32(value) {
	return value >>> 0;
}

function splitTimespec64(ns) {
	let sec = ns / 1000000000n;
	let sub = ns % 1000000000n;
	if (sub < 0n) {
		sec -= 1n;
		sub += 1000000000n;
	}
	return [sec, sub];
}

function clockNow(clk) {
	if (clk === 1 || clk === 4 || clk === 7) {
		// CLOCK_MONOTONIC / MONOTONIC_RAW / BOOTTIME
		const now = process.hrtime.bigint();
		return splitTimespec64(now);
	}
	const ms = Date.now();
	return [BigInt(Math.floor(ms / 1000)), BigInt((ms % 1000) * 1000000)];
}

/* ---- virtual /proc ------------------------------------------------------ */

/*
 * Bounded, live /proc provider.  It replaces the static `proc/self/exe`
 * symlink from the image with a real view of this host's guest process table:
 *
 *   /proc/{self,thread-self,<pid>}/{stat,status,cmdline,comm,exe,cwd,root,maps}
 *   /proc/{uptime,meminfo,loadavg,version,stat,mounts}
 *
 * Every number is measured or derived, never scripted:
 *   - pids, ppid, state, argv and cwd come from host.processes;
 *   - starttime/utime are guest-relative clocks and the accounted CPU time;
 *   - VmSize is the linear memory the host has reserved for the process and
 *     VmRSS is what that process has actually taken out of it (see
 *     procfsMemoryBytes);
 *   - MemTotal is the sum of those real reservations over the live processes
 *     and MemFree is the part of it no guest has taken yet (this kernel has
 *     no page cache, so Buffers/Cached/Swap are honestly zero);
 *   - loadavg is an EWMA of the real runnable guest count, sampled when read.
 *
 * Functions that have no backing here stay unsupported; nothing is papered
 * over.  A signal for another guest process is delivered by terminateProcess/
 * signalOtherProcess below (cooperative, at syscall boundaries).
 */
const USER_HZ = 100;
const SYSINFO_SIZE = 312;
const KERNEL_VERSION = '6.0.0-wasm32';
// The guest-visible kernel log ring is bounded like a real dmesg buffer.  It
// is host memory shared by all guest processes, not a per-process snapshot.
const KLOG_MAX_BYTES = 64 * 1024;

function procIno(guestPath) {
	let h = 2166136261;
	for (let i = 0; i < guestPath.length; i++) {
		h ^= guestPath.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0) & 0x7fffffff || 1;
}

/*
 * Bytes one guest process has *actually taken* out of its linear memory.
 *
 * The host reserves more than a command uses: ASYNCIFY_SCRATCH (32 MiB spill
 * area) + 64 MiB heap headroom on top of the image = 102,760,448 B for this
 * BusyBox build.  Reporting that whole reservation as resident memory billed
 * ~98 MiB per live process against a hard-coded 2 GiB budget, so `free`,
 * `top`, /proc/meminfo and sysinfo(2) all lied by two orders of magnitude.
 * What is billed here is the part the guest really owns:
 *
 *   imageBytes  the wasm module bytes the host loaded for this process
 *               (proc.bytes, shared by every fork of the same image);
 *   stackBytes  the linker-configured stack: the initial __stack_pointer of
 *               this instance, i.e. the address the stack grows down from;
 *   brkBytes    the highest brk address above __heap_base served so far --
 *               malloc never returns memory, so the high-water low bound is
 *               the footprint (bridging the gap to the break would bill the
 *               untouched pages in between, so this is the served span);
 *   mmapBytes   the highest end of the anonymous mmap arena handed out so far
 *               (wasm pages cannot be returned to the host, so again a
 *               high-water mark).
 *
 * musl's wasm32 malloc grows the heap itself instead of calling brk(2), so the
 * pages a process caused past its boot reservation (proc.reservedBaseBytes)
 * are billed too, via max(brk + mmap, grown) so a page is never counted twice.
 *
 * A reaped child has already had its runtime released (retireProcessRuntime in
 * sysWaitStatus), so `ex` is gone and it bills 0.  A zombie that has not been
 * waited for yet still pins its linear memory, so it still bills -- the same
 * reason retireProcessRuntime exists.  The Asyncify spill area is a
 * reservation the guest never owns; it is part of MemTotal (see
 * procfsReservedBytes) and therefore shows up as MemFree, never as used.
 * Exported for tools/wasm-linux/check-mem-steady.mjs.
 */
export function procfsMemoryBytes(p) {
	try {
		if (!p || !p.ex) return 0;
		/* Pages the guest grew past the boot reservation are taken by
		 * definition: memory.grow() only ever runs because the guest (or the
		 * host on its behalf) asked for them.  musl's wasm32 malloc grows the
		 * heap with __builtin_wasm_memory_grow instead of brk(2), so this term
		 * is how real malloc traffic shows up; taking the max keeps the brk /
		 * mmap spans from being counted twice when they grew the memory. */
		const grown = Math.max(0, procfsReservedBytes(p) - (p.reservedBaseBytes ?? 0));
		const heap = Math.max((p.brkBytes ?? 0) + (p.mmapBytes ?? 0), grown);
		return (p.imageBytes ?? 0) + (p.stackBytes ?? 0) + heap;
	} catch {
		return 0;
	}
}

/*
 * The linear memory the host has really reserved for one guest process: the
 * byte length of its `WebAssembly.Memory` (image pages + 64 MiB heap headroom
 * + 32 MiB Asyncify spill, grown further by brk/mmap).  MemTotal is derived
 * from this and not from a hard-coded address-space constant, so MemFree is
 * exactly the part of the reservation no guest has touched and MemTotal can
 * never fall below MemFree + used.  Exported for the gates.
 */
export function procfsReservedBytes(p) {
	try {
		if (!p || !p.ex || !p.memoryExport) return 0;
		const mem = p.ex[p.memoryExport.name];
		return mem ? mem.buffer.byteLength : 0;
	} catch {
		return 0;
	}
}

function createProcfs(host) {
	function liveProcs() {
		const out = [];
		for (const p of host.processes.values()) {
			if (p.state === 'replaced' || p.reaped) continue;
			out.push(p);
		}
		out.sort((a, b) => a.pid - b.pid);
		return out;
	}

	function findProc(pid) {
		const p = host.processes.get(pid);
		if (!p || p.state === 'replaced' || p.reaped) return null;
		return p;
	}

	function commOf(p) {
		const raw = (p.execPath || p.argv?.[0] || '?').split('/').filter(Boolean).pop() || '?';
		return raw.replace(/[()\s]/g, '_').slice(0, 15);
	}

	function stateOf(p) {
		if (p.state === 'done' || p.exitCode !== null) return 'Z';
		if (p.state === 'blocked') return 'S';
		return 'R';
	}

	function stateText(p) {
		const ch = stateOf(p);
		return `${ch} (${ch === 'R' ? 'running' : ch === 'S' ? 'sleeping' : 'zombie'})`;
	}

	function startTicks(p) {
		const ns = (p.startNs ?? host.bootNs) - host.bootNs;
		return Math.max(0, Number(ns / 10000000n));
	}

	function uptimeNs() {
		return process.hrtime.bigint() - host.bootNs;
	}

	function uptimeSec() {
		return Number(uptimeNs()) / 1e9;
	}

	function cpuSec() {
		return host.sched.cpuNs / 1e9;
	}

	function loadAverages() {
		const now = process.hrtime.bigint();
		const dt = Number(now - host.sched.loadAtNs) / 1e9;
		host.sched.loadAtNs = now;
		let nr = 0;
		for (const p of host.processes.values()) {
			if (p.state === 'running' || p.state === 'runnable') nr++;
		}
		const step = (old, halfLife) => {
			const decay = dt > 0 ? Math.exp(-dt / halfLife) : 1;
			return old * decay + nr * (1 - decay);
		};
		host.sched.load = [
			step(host.sched.load[0], 60),
			step(host.sched.load[1], 300),
			step(host.sched.load[2], 900),
		];
		return host.sched.load;
	}

	function info() {
		const live = liveProcs();
		let used = 0;
		for (const p of live) used += procfsMemoryBytes(p);
		let reserved = 0;
		for (const p of live) reserved += procfsReservedBytes(p);
		// `used` can only exceed `reserved` if a process grew linear memory
		// without the host bumping its reservation; keep free non-negative so
		// no reader has to defend against a negative field.
		const totalKb = Math.floor(reserved / 1024);
		const freeKb = Math.max(0, totalKb - Math.floor(used / 1024));
		return {
			uptimeSec: uptimeSec(),
			cpuSec: cpuSec(),
			loads: loadAverages(),
			totalBytes: totalKb * 1024,
			freeBytes: freeKb * 1024,
			usedBytes: used,
			procs: live.length,
			created: host.sched.created,
			syscalls: host.sched.syscalls,
			lastPid: host.nextPid - 1,
		};
	}

	/*
	 * /proc/net/dev describes the same single interface the ioctls do.  The
	 * counters are real zeros: no packet has ever crossed a NIC in this guest
	 * (external traffic is a userspace relay, not an interface).  The second
	 * line contains "compressed" so BusyBox parses the 16-column v2 layout.
	 */
	function netDevText() {
		return [
			'Inter-|   Receive                                                |  Transmit',
			' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
			'    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0',
		].join('\n') + '\n';
	}

	function meminfoText() {
		const i = info();
		const kb = (bytes) => Math.floor(bytes / 1024);
		return [
			`MemTotal:       ${kb(i.totalBytes)} kB`,
			`MemFree:        ${kb(i.freeBytes)} kB`,
			`MemAvailable:   ${kb(i.freeBytes)} kB`,
			'Buffers:        0 kB',
			'Cached:         0 kB',
			'SwapCached:     0 kB',
			'Active:         0 kB',
			'Inactive:       0 kB',
			'SwapTotal:      0 kB',
			'SwapFree:       0 kB',
			'Dirty:          0 kB',
			'Writeback:      0 kB',
			'Shmem:          0 kB',
			'SReclaimable:   0 kB',
		].join('\n') + '\n';
	}

	function statText() {
		const i = info();
		const totalTicks = Math.max(0, Math.floor(i.uptimeSec * USER_HZ));
		const userTicks = Math.min(totalTicks, Math.floor(i.cpuSec * USER_HZ));
		const idleTicks = Math.max(0, totalTicks - userTicks);
		let running = 0;
		let blocked = 0;
		for (const p of host.processes.values()) {
			if (p.state === 'running' || p.state === 'runnable') running++;
			else if (p.state === 'blocked') blocked++;
		}
		return [
			`cpu  ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
			`cpu0 ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
			`intr ${i.syscalls} 0 0 0 0 0 0 0 0 0`,
			`ctxt ${i.syscalls}`,
			`btime ${Math.floor(Date.now() / 1000 - i.uptimeSec)}`,
			`processes ${i.created}`,
			`procs_running ${running}`,
			`procs_blocked ${blocked}`,
		].join('\n') + '\n';
	}

	function statusText(p) {
		// VmSize is the address space the host reserved for this image,
		// VmRSS the part the guest has actually taken (procfsMemoryBytes).
		// A zombie reports 0 for both, like Linux.
		const dead = p.state === 'done';
		const sizeKb = dead ? 0 : Math.floor(procfsReservedBytes(p) / 1024);
		const rssKb = dead ? 0 : Math.floor(procfsMemoryBytes(p) / 1024);
		return [
			`Name:\t${commOf(p)}`,
			'Umask:\t0022',
			`State:\t${stateText(p)}`,
			`Tgid:\t${p.pid}`,
			'Ngid:\t0',
			`Pid:\t${p.pid}`,
			`PPid:\t${p.parentPid || 0}`,
			'TracerPid:\t0',
			'Uid:\t0\t0\t0\t0',
			'Gid:\t0\t0\t0\t0',
			`FDSize:\t${p.vfs.fds.filter(Boolean).length}`,
			'Groups:\t',
			`VmSize:\t${sizeKb} kB`,
			`VmRSS:\t${rssKb} kB`,
			'VmData:\t0 kB',
			'VmStk:\t0 kB',
			'VmExe:\t0 kB',
			'VmLib:\t0 kB',
			'Threads:\t1',
			'SigQ:\t0/1024',
			'SigPnd:\t0000000000000000',
			'ShdPnd:\t0000000000000000',
			'SigBlk:\t0000000000000000',
			'SigIgn:\t0000000000000000',
			'SigCgt:\t0000000000000000',
			'CapInh:\t0000000000000000',
			'CapPrm:\t0000000000000000',
			'CapEff:\t0000000000000000',
			'CapBnd:\t0000000000000000',
			'Seccomp:\t0',
			'Cpus_allowed:\t1',
			'Cpus_allowed_list:\t0',
			'voluntary_ctxt_switches:\t0',
			'nonvoluntary_ctxt_switches:\t0',
		].join('\n') + '\n';
	}

	function statLine(p) {
		/* Field 23 is vsize (the reserved linear memory, matching
		 * /proc/<pid>/status VmSize and BusyBox ps's VSZ column); field 24 is
		 * the resident set, i.e. the part the guest has taken. */
		const dead = p.state === 'done';
		const vsize = dead ? 0 : procfsReservedBytes(p);
		const mem = dead ? 0 : procfsMemoryBytes(p);
		const ticks = startTicks(p);
		// proc(5) expresses rss in system pages.  musl wasm32 reports a 64 KiB
		// page size (the WebAssembly page), and BusyBox multiplies by it.
		const rssPages = Math.ceil(mem / 65536);
		return [
			`${p.pid} (${commOf(p)}) ${stateOf(p)} ${p.parentPid || 0}`,
			`${p.pid} ${p.pid} 0 -1 0`,
			'0 0 0 0 0 0 0 0', // minflt..cstime (fields 10-17)
			'20 0 1 0', // priority, nice, num_threads, itrealvalue
			ticks,
			vsize,
			rssPages,
			'18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0',
		].join(' ') + '\n';
	}

	function cmdlineOf(p) {
		const argv = p.argv ?? [];
		if (!argv.length) return Buffer.alloc(0);
		return Buffer.from(argv.join('\0') + '\0');
	}

	function mapsText(p) {
		if (typeof p.guestMaps === 'function') return p.guestMaps();
		// One contiguous mapping: the whole linear memory the host reserved.
		const size = Math.max(0, procfsReservedBytes(p));
		return `00000000-${size.toString(16).padStart(8, '0')} rw-p 00000000 00:00 0 [wasm-memory]\n`;
	}

	function dirNode(path, entries, inoPath) {
		return {
			kind: 'dir',
			ino: procIno(inoPath ?? path),
			entries: entries.map((name) => ({
				name,
				d_type: name === 'self' || name === 'thread-self' ? 10 : 0,
				ino: procIno(path + '/' + name),
			})),
		};
	}

	function fileNode(path, content) {
		return { kind: 'file', ino: procIno(path), content: Buffer.isBuffer(content) ? content : Buffer.from(content) };
	}

	function linkNode(path, target) {
		return { kind: 'link', ino: procIno(path), target };
	}

	const ROOT_FILES = ['uptime', 'meminfo', 'loadavg', 'version', 'stat', 'mounts'];
	const PID_FILES = ['stat', 'status', 'cmdline', 'comm', 'maps'];
	const PID_LINKS = ['exe', 'cwd', 'root'];

	function lookup(callerPid, guestPath, options = {}) {
		const follow = options.follow !== false;
		if (guestPath === '/proc') {
			const names = ['self', 'thread-self', ...ROOT_FILES, 'net'];
			for (const p of liveProcs()) names.push(String(p.pid));
			const node = dirNode('/proc', names);
			node.entries = node.entries.map((e) => ({
				...e,
				d_type: e.name === 'self' || e.name === 'thread-self' ? 10
					: ROOT_FILES.includes(e.name) ? 8 : 4,
			}));
			return node;
		}
		if (!guestPath.startsWith('/proc/')) return null;

		const segs = guestPath.slice('/proc/'.length).split('/').filter(Boolean);
		if (!segs.length) return null;

		if (segs.length === 1 && ROOT_FILES.includes(segs[0])) {
			const path = '/proc/' + segs[0];
			switch (segs[0]) {
				case 'uptime': {
					const i = info();
					const idle = Math.max(0, i.uptimeSec - i.cpuSec);
					return fileNode(path, `${i.uptimeSec.toFixed(2)} ${idle.toFixed(2)}\n`);
				}
				case 'meminfo':
					return fileNode(path, meminfoText());
				case 'loadavg': {
					const i = info();
					let running = 0;
					for (const p of host.processes.values()) {
						if (p.state === 'running' || p.state === 'runnable') running++;
					}
					return fileNode(path,
						`${i.loads.map((n) => n.toFixed(2)).join(' ')} ${running}/${i.procs} ${i.lastPid}\n`);
				}
				case 'version':
					return fileNode(path,
						'Linux version 6.0.0-wasm32 (wasm-linux@wasm32) (clang) #1 SMP wasm32\n');
				case 'stat':
					return fileNode(path, statText());
				case 'mounts':
					return fileNode(path, 'rootfs / rootfs rw,relatime 0 0\n');
				default:
					return null;
			}
		}

		if (segs[0] === 'net') {
			// BusyBox ifconfig reads /proc/net/dev for the interface list and
			// the (real, all-zero) counters.  Only `lo` exists.
			if (segs.length === 1) {
				return {
					kind: 'dir',
					ino: procIno('/proc/net'),
					entries: [{ name: 'dev', d_type: 8, ino: procIno('/proc/net/dev') }],
				};
			}
			if (segs.length === 2 && segs[1] === 'dev') {
				return fileNode('/proc/net/dev', netDevText());
			}
			return null;
		}

		if (segs[0] === 'self' || segs[0] === 'thread-self') {
			if (!callerPid) return null;
			if (segs.length === 1) {
				if (!follow) return linkNode('/proc/' + segs[0], String(callerPid));
				segs[0] = String(callerPid);
			} else {
				segs[0] = String(callerPid);
			}
		}

		if (!/^\d+$/.test(segs[0])) return null;
		const pid = Number(segs[0]);
		const p = findProc(pid);
		if (!p) return null;

		if (segs.length === 1) {
			return dirNode(`/proc/${pid}`, [...PID_LINKS, ...PID_FILES].sort());
		}
		if (segs.length !== 2) return null;
		const name = segs[1];
		const path = `/proc/${pid}/${name}`;
		switch (name) {
			case 'stat': return fileNode(path, statLine(p));
			case 'status': return fileNode(path, statusText(p));
			case 'cmdline': return fileNode(path, cmdlineOf(p));
			case 'comm': return fileNode(path, commOf(p) + '\n');
			case 'maps': return fileNode(path, mapsText(p));
			case 'exe': {
				const target = p.execPath || p.argv?.[0] || '/bin/busybox';
				return follow ? { kind: 'redirect', path: target } : linkNode(path, target);
			}
			case 'cwd': {
				const target = p.vfs.getcwd();
				return follow ? { kind: 'redirect', path: target } : linkNode(path, target);
			}
			case 'root':
				return follow ? { kind: 'redirect', path: '/' } : linkNode(path, '/');
			default: return null;
		}
	}

	return { lookup, info };
}

/*
 * vfs.resolve() computes AT_FDCWD host paths from the cwd components but
 * forgets to prefix them (only dirfd-relative paths keep their base).  Git's
 * enter_repo() chdir()s into /src/.git and then stats "./HEAD"; spawned
 * upload-pack processes need cwd-relative names to work for the pipe-driven
 * clone to reach the real repository.
 *
 * This lives at module scope on purpose: a per-process Vfs is kept for the
 * lifetime of its zombie record (cwd/fd semantics), so a wrapper created
 * inside makeProcess() would keep that process's whole closure context --
 * including its WebAssembly.Instance and linear memory -- reachable from
 * host.processes.  Nothing here references per-process state.
 */
function installCwdRelativeResolve(vfs) {
	const baseResolve = vfs.resolve.bind(vfs);
	vfs.resolve = (dirfd, raw, options) => {
		if (typeof raw === 'string' && !raw.startsWith('/') &&
			(dirfd === AT_FDCWD || dirfd === undefined || dirfd === null)) {
			const cwd = vfs.getcwd();
			raw = cwd === '/' ? '/' + raw : cwd + '/' + raw;
		}
		return baseResolve(dirfd, raw, options);
	};
}


/**
 * Run a wasm32-linux module under the `linux.syscall` host.
 *
 * @param {string} wasmPath
 * @param {object} [options]
 * @param {string[]} [options.argv] argv passed through SYS_wasm_get_args
 * @param {Record<string,string>} [options.env] env passed through SYS_wasm_get_args
 * @param {string} [options.root] host directory exported as guest "/"
 * @param {string} [options.cwd] initial guest cwd (default "/")
 * @param {boolean} [options.verbose] print the module's import/export lists
 * @param {object} [options.net] synchronous network bridge (see below);
 *   absent means AF_INET stays the in-memory loopback datagram model
 * @param {(bytes: Uint8Array) => object} [options.instrument] loop-back-edge
 *   rewriter (tools/wasm-browser/instrument-budget.mjs).  When given, EVERY
 *   module this host instantiates -- the initial image and anything a guest
 *   execve()s, including apps an `apk add` wrote into the guest VFS after boot
 *   -- is rewritten before instantiation and cached by path+size+mtime, so a
 *   fork/exec storm pays for the rewrite once.  Without it (plain Node CLI)
 *   nothing is rewritten and no budget check exists.
 * @param {object} [options.budgetSink] filled with what the loader did:
 *   { path: 'instrumented'|'fallback'|'absent', modules, failures, loops,
 *     elapsedMs } -- the page reports it so it never claims coverage it lacks.
 * @param {number} [options.timeoutMs] wall-clock deadline for the whole run.
 *   Only an instrumented module (H1: one `env.__budget` check per loop back
 *   edge) can honour it while the guest spins; an uninstrumented one keeps
 *   running because wasm cannot be preempted.
 * @param {object} [options.hostSink] diagnostics object for Node gates.
 *   runWasm stores the live `host` (the guest process table) on it and adds
 *   `probeWait4(waiter, pid)` (the real wait-status scan, for reaped pids
 *   only); if the caller defines `sink.onReap(child, waiter)` it is called
 *   once after every wait4 reap.  `tools/wasm-linux/check-mem-steady.mjs`
 *   uses this to measure per-process memory without a second runtime copy.
 * @returns {number} process exit code requested by the guest
 */
export function runWasm(wasmPath, options = {}) {
	const argv = options.argv ?? [path.basename(wasmPath)];
	const guestEnv = options.env ?? {};
	const verbose = options.verbose ?? true;
	// Opt-in V1-V3 host spawn bridge.  Disabled by default: a normal wasm
	// program cannot spawn native processes.  When enabled, guest syscall 1000
	// runs a native command with cwd/env paths translated into the VFS root.
	const hostExec = options.hostExec ?? null;

	/* ---- H1 module loader (loop-back-edge instrumentation) ---------------
	 * The browser passes tools/wasm-browser/instrument-budget.mjs here.  It has
	 * to run on the *loader*, not on the image on disk: a wasm app usually
	 * reaches this guest through `apk add`, which writes the file into the
	 * guest VFS at runtime, long after the image was built.  Instrumenting
	 * execve() covers the shipped binaries and those late arrivals with one
	 * mechanism.
	 *
	 * The rewrite costs ~180 ms for the 1.6 MB BusyBox, and applets are forks
	 * of it that exec /proc/self/exe, so results are cached by
	 * host path + size + mtime: a fork storm pays once, and replacing the file
	 * (apk upgrade) invalidates the entry on its own.
	 */
	const instrumentBytes = typeof options.instrument === 'function'
		? options.instrument
		: null;
	const budgetSink = options.budgetSink && typeof options.budgetSink === 'object'
		? options.budgetSink
		: null;
	/* Diagnostics-only sink (see options.hostSink).  It never changes guest
	 * behaviour: the host object is stored for inspection and onReap/probe
	 * are optional callbacks a gate may provide. */
	const hostSink = options.hostSink && typeof options.hostSink === 'object'
		? options.hostSink
		: null;
	const moduleCache = new Map(); // hostPath -> { size, mtimeMs, bytes, module, kind }

	function recordBudget(kind, detail) {
		if (!budgetSink) return;
		budgetSink.exec = budgetSink.exec || {
			path: 'absent', modules: [], failures: [], loops: 0, elapsedMs: 0,
		};
		const exec = budgetSink.exec;
		if (kind === 'instrumented') {
			exec.path = 'instrumented';
			exec.loops += detail.loops | 0;
			exec.elapsedMs += detail.elapsedMs | 0;
			exec.modules.push({
				path: detail.path, loops: detail.loops | 0,
				bytesIn: detail.bytesIn, bytes: detail.bytesOut,
				elapsedMs: detail.elapsedMs | 0,
			});
		} else if (kind === 'fallback') {
			exec.path = exec.path === 'instrumented' ? 'fallback' : 'fallback';
			exec.failures.push(detail);
		}
	}

	/*
	 * Read + (optionally) instrument one module.  Returns { bytes, module }.
	 * A module the rewriter refuses keeps its original bytes: the guest still
	 * runs, and the page is told that this session has no kill path for it.
	 */
	function loadModule(hostPath, fallbackRead) {
		let stat = null;
		try { stat = fs.statSync(hostPath); } catch { stat = null; }
		if (stat && !stat.isFile()) stat = null;
		const cached = stat ? moduleCache.get(hostPath) : null;
		if (cached && stat && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
			return cached; // bytes + module already prepared
		}
		const original = fallbackRead();
		if (!instrumentBytes) return { bytes: original, module: null, kind: 'absent' };
		const startedAt = Date.now();
		let entry;
		try {
			/* The host path is the second argument so a content-keyed installer
			 * (tools/wasm-alpine-pages/browser/installer.mjs) can answer from its
			 * own store without rewriting anything; a hook that ignores it is
			 * still a valid `(bytes) => result` rewriter. */
			const result = instrumentBytes(original, hostPath);
			// Compile inside the try: a rewrite that does not compile is a
			// failure, not something to hand to the guest.
			const compiled = new WebAssembly.Module(result.bytes);
			entry = {
				size: stat ? stat.size : original.length,
				mtimeMs: stat ? stat.mtimeMs : 0,
				bytes: result.bytes,
				module: compiled,
				kind: 'instrumented',
			};
			recordBudget('instrumented', {
				path: hostPath,
				loops: result.alreadyInstrumented ? 0 : result.loops,
				bytesIn: result.bytesIn,
				bytesOut: result.bytesOut,
				elapsedMs: Date.now() - startedAt,
			});
		} catch (error) {
			entry = {
				size: stat ? stat.size : original.length,
				mtimeMs: stat ? stat.mtimeMs : 0,
				bytes: original,
				module: null,
				kind: 'fallback',
			};
			recordBudget('fallback', {
				path: hostPath,
				reason: String((error && (error.reason || error.message)) || error),
				offset: Number.isInteger(error && error.offset) ? error.offset : null,
			});
		}
		if (stat) moduleCache.set(hostPath, entry);
		return entry;
	}

	/* The loader may return different bytes than the file holds (instrumented),
	 * so take both from it. */
	const loaded = loadModule(wasmPath, () => fs.readFileSync(wasmPath));
	const bytes = loaded.bytes;
	const module = loaded.module ?? new WebAssembly.Module(bytes);
	const imports = WebAssembly.Module.imports(module);
	const exports = WebAssembly.Module.exports(module);

	const vfs = new Vfs({
		root: options.root ?? process.env.WASM_LINUX_ROOT ?? process.cwd(),
		cwd: options.cwd ?? process.env.WASM_LINUX_CWD ?? '/',
	});

	if (verbose) {
		console.error(
			'[linux-host] imports: ' +
				(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)')
		);
		console.error(
			'[linux-host] exports: ' +
				(exports.map((e) => `${e.name}:${e.kind}`).join(', ') || '(none)')
		);
		console.error(`[linux-host] root: ${vfs.root} (guest /)`);
	}

	const memoryExport = exports.find((e) => e.kind === 'memory');
	if (!memoryExport) {
		throw new Error('module exports no memory; the wasm32-linux host needs it');
	}
	const startExport = exports.find((e) => e.kind === 'function' && e.name === '_start');
	if (!startExport) {
		throw new Error("module does not export '_start'");
	}

	/* ---- process registry ------------------------------------------------ */

	// git's fork sites sit deep in its call graph; 256 KiB of Asyncify spill
	// space (enough for make/sh) traps with `unreachable` during unwind.
	const ASYNCIFY_SCRATCH = 32 * 1024 * 1024;
	const ASYNC_METHODS = [
		'asyncify_start_unwind', 'asyncify_stop_unwind',
		'asyncify_start_rewind', 'asyncify_stop_rewind', 'asyncify_get_state',
	];
	const bootNs = process.hrtime.bigint();
	const host = {
		processes: new Map(),
		nextPid: 2,
		// Absolute wall-clock deadline for the whole run (0 = none).  Enforced
		// by env.__budget, i.e. only for instrumented modules.
		deadlineMs: options.deadlineMs ??
			(options.timeoutMs ? Date.now() + options.timeoutMs : 0),
		// Forked/exec'd children are *runnable*, not running: the guest is
		// single-threaded, so a blocking pipe read or wait4 on this host
		// cooperatively advances them instead of pretending they finished.
		runnable: [],
		bootNs,
		// Live scheduler accounting backing /proc/stat, /proc/uptime and
		// sysinfo(2).  cpuNs is wall time actually spent inside guest code.
		sched: { created: 0, syscalls: 0, cpuNs: 0, load: [0, 0, 0], loadAtNs: bootNs },
	};

	const procfs = createProcfs(host);
	vfs.procfs = procfs;
	if (hostSink) {
		hostSink.host = host;
		/* The real wait4 scan, not a copy of it: gates ask what wait4(pid)
		 * returns *now*.  Call it only for an already-reaped pid -- a live
		 * child would run the pump/unwind path. */
		hostSink.probeWait4 = (waiter, pid) => sysWaitStatus(waiter, pid, 0, 0);
		/* Table sizes the gates measure.  The loopback port namespace and the
		 * runnable queue live in this closure, so a gate cannot read them
		 * from `host` alone; these stay read-only views. */
		hostSink.tables = {
			processes: () => host.processes.size,
			inetSockets: () => inetSockets.size,
			runnable: () => host.runnable.length,
		};
	}

	/* ---- optional network bridge ----------------------------------------- */
	/*
	 * `options.net` is a *synchronous* bridge object (browser: SAB RPC to a
	 * nested Worker; tests may pass a native one).  Methods and their results:
	 *
	 *   socket(fd, domain, type, protocol) -> 0 | -errno
	 *   bind(fd, host, port)               -> 0 | -errno
	 *   connect(fd, host, port)            -> 0 | -errno   (may complete async)
	 *   send(fd, bytes)                    -> nbytes | -errno
	 *   recv(fd, max)                      -> { n, bytes?, eof? }  n=0+eof is EOF
	 *   sendto(fd, bytes, host, port)      -> nbytes | -errno
	 *   recvfrom(fd, max)                  -> { n, bytes?, host?, port? }
	 *   close(fd) / shutdown(fd, how)      -> 0 | -errno
	 *   getsockname(fd) / getpeername(fd)  -> { host, port } | null
	 *   getsockopt(fd, level, opt)         -> value | -errno
	 *   poll(fd, events, timeoutMs)        -> revents (blocking up to timeoutMs)
	 *   stats?()                           -> opaque diagnostics object
	 *
	 * Guest fd numbers are allocated by the VFS fd table *first* and then
	 * handed to the bridge, so net.socket(fd, ...) always receives exactly the
	 * number the guest's socket(2) returned.  dup/fork keep that bridge id;
	 * only the last VFS reference closes the underlying connection.  Because
	 * the id is the guest fd number, a socket must not be held open only
	 * through a dup while the original number is closed and reused; nc,
	 * nslookup and the shell never do that.
	 */
	const net = options.net ?? null;

	/** A thrown bridge error -> Linux -errno (bridge returns are already negative). */
	function netErrorValue(err) {
		if (err && Number.isInteger(err.syserrno)) return err.syserrno;
		if (err && Number.isInteger(err.errno)) {
			return err.errno < 0 ? err.errno : -err.errno;
		}
		const code = err && err.code;
		if (typeof code === 'string') {
			if (Object.prototype.hasOwnProperty.call(EI, code)) return -EI[code];
			if (Object.prototype.hasOwnProperty.call(E, code)) return -E[code];
		}
		return -E.EIO;
	}

	/** Call one bridge method and normalise "number | thrown error" to -errno. */
	function netCall(method, args) {
		if (!net) return -E.ENOSYS;
		if (typeof net[method] !== 'function') return -EI.EOPNOTSUPP;
		try {
			const value = net[method](...args);
			return typeof value === 'number' ? value : (value == null ? 0 : value);
		} catch (err) {
			if (DEBUG) {
				console.error(`[linux-host] net.${method} failed: ${err?.message ?? err}`);
			}
			return netErrorValue(err);
		}
	}

	/** Drop one VFS reference to a bridge socket; the last one really closes it. */
	function releaseNetFd(desc) {
		desc.refs = (desc.refs ?? 1) - 1;
		if (desc.refs > 0) return;
		if (net) netCall('close', [desc.netFd]);
	}

	function ipv4Text(addr) {
		const value = addr >>> 0;
		return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.');
	}

	function ipv4Value(text) {
		const parts = String(text ?? '').trim().split('.');
		if (parts.length !== 4) return IN_ADDR_ANY;
		let value = 0;
		for (const part of parts) {
			const octet = Number(part);
			if (!Number.isInteger(octet) || octet < 0 || octet > 255) return IN_ADDR_ANY;
			value = ((value << 8) | octet) >>> 0;
		}
		return value;
	}

	/* ---- guest-visible kernel log (dmesg) -------------------------------- */

	/*
	 * Bounded kernel log ring shared by every guest process.  Entries record
	 * this host instance's real boot facts (runtime, wasm image size, memory
	 * budget, init argv); dmesg reads them back through syslog(2).  Nothing
	 * here is a pre-recorded transcript.
	 */
	const klog = { text: '' };

	function klogBytes() {
		return Buffer.byteLength(klog.text, 'utf8');
	}

	function klogAppend(message) {
		const elapsed = process.hrtime.bigint() - host.bootNs;
		const seconds = Number(elapsed / 1000000000n);
		const usec = Number((elapsed % 1000000000n) / 1000n);
		const stamp =
			'<6>[' + String(seconds).padStart(5, ' ') + '.' +
			String(usec).padStart(6, '0') + '] ';
		klog.text += stamp + String(message).replace(/\s+$/, '') + '\n';
		let total = klogBytes();
		while (total > KLOG_MAX_BYTES) {
			const cut = klog.text.indexOf('\n');
			if (cut < 0) {
				klog.text = '';
				break;
			}
			klog.text = klog.text.slice(cut + 1);
			total = klogBytes();
		}
	}

	klogAppend(`Linux version ${KERNEL_VERSION} (wasm32-linux) #1 SMP`);
	klogAppend(`Host runtime: Node ${process.version} ${process.platform}/${process.arch}`);
	klogAppend(`Loaded ${bytes.length}-byte wasm image for ${path.basename(wasmPath)}`);
	klogAppend('Memory: wasm32 guest linear memory, one private address space ' +
		'per process (see /proc/meminfo)');
	klogAppend('wasm32-linux: linux.syscall bridge + Asyncify fork/exec');
	klogAppend(`Run ${argv[0] ?? path.basename(wasmPath)} as init`);

	/* ---- pipe(2) descriptors (host-side fd plumbing, no VFS host fds) ----- */

	/*
	 * A pipe is a shared in-memory byte queue.  Each end is an fd description
	 * in the VFS table; the writer/reader counts are derived from the live fd
	 * tables of every guest process, so EOF and EPIPE are real states rather
	 * than guesses (dup and fork add slots, close/exec/exit remove them).
	 * There is no fake data: the only bytes in a pipe are those a guest
	 * actually wrote into it.
	 */
	const PIPE_MAX = 64 * 1024 * 1024;

	/*
	 * Per-process pipe helpers live inside makeProcess(): the fd table there
	 * is the process's own table, not the root process's table.  Only the
	 * global writer/reader accounting belongs at this level.
	 */
	function pipeEndCount(pipe, endpoint) {
		let n = 0;
		for (const p of host.processes.values()) {
			if (p.state === 'done' || p.state === 'replaced') continue;
			for (const desc of p.vfs.fds) {
				if (!desc) continue;
				if (desc.kind === 'pipe' && desc.pipe === pipe && desc.endpoint === endpoint) n++;
				// A socketpair fd owns one read queue and one write queue; both
				// sides must be counted or close/EOF would be a guess.
				else if (desc.kind === 'socket' &&
					(endpoint === 'read' ? desc.rpipe === pipe : desc.wpipe === pipe)) n++;
				// A pty fd is duplex, but it still owns one queue per
				// direction; EOF/EPIPE must follow the live fd tables.
				else if (desc.kind === 'pty' &&
					(endpoint === 'read' ? desc.rpipe === pipe : desc.wpipe === pipe)) n++;
			}
		}
		return n;
	}

	/** execve closes every CLOEXEC fd; without this a fork/exec child's
	 *  notification pipe would stay open and its parent would wait forever. */
	function closeCloexecFds(table) {
		const socks = new Set();
		for (let fd = 0; fd < table.fds.length; fd++) {
			const desc = table.fds[fd];
			if (!desc || !desc.cloexec) continue;
			table.fds[fd] = null;
			if (desc.kind === 'inet') socks.add(desc.sock);
			if (desc.kind === 'ninet') releaseNetFd(desc);
			else table._release(desc);
		}
		for (const sk of socks) retireInetSocket(sk);
	}

	/** Process exit really closes its fds, which can be a pipe's last writer. */
	function clearProcessFds(table) {
		const pipes = new Set();
		const socks = new Set();
		for (let fd = 0; fd < table.fds.length; fd++) {
			const desc = table.fds[fd];
			table.fds[fd] = null;
			if (desc) {
				if (desc.kind === 'pipe') pipes.add(desc.pipe);
				else if (desc.kind === 'socket') pipes.add(desc.wpipe);
				else if (desc.kind === 'inet') socks.add(desc.sock);
				else if (desc.kind === 'pty') {
					pipes.add(desc.rpipe);
					pipes.add(desc.wpipe);
				}
				if (desc.kind === 'ninet') releaseNetFd(desc);
				else table._release(desc);
			}
		}
		// A process exit may have dropped the last writer of a pipe.
		for (const pipe of pipes) wakePipeReaders(pipe);
		for (const sk of socks) retireInetSocket(sk);
	}

	function queueProcess(proc) {
		proc.state = 'runnable';
		host.runnable.push(proc);
	}

	/** Wake guests suspended in wait4() for a child that just finished. */
	function wakeWaiters(child) {
		for (const proc of child.waiters) {
			proc.snapshot = proc.waitSnapshot;
			proc.waitSnapshot = null;
			queueProcess(proc);
		}
		child.waiters.clear();
	}

	/** Wake every guest suspended on a pipe that just became readable/closed. */
	function wakePipeReaders(pipe) {
		for (const proc of pipe.blocked) {
			proc.snapshot = proc.pipeBlockSnapshot;
			proc.pipeBlockSnapshot = null;
			queueProcess(proc);
		}
		pipe.blocked.clear();
	}

	/*
	 * Guests suspended in rt_sigsuspend(2).  A real kernel wakes them when a
	 * signal becomes deliverable; here that state is host-side (pendingSignals)
	 * so the process is queued and re-enters the syscall, which either delivers
	 * the signal and returns -EINTR or suspends again.
	 */
	const sigSuspendWaiters = new Set();

	function wakeSignalWaiters() {
		for (const proc of [...sigSuspendWaiters]) {
			if (!proc.sigSuspendSnapshot) continue;
			sigSuspendWaiters.delete(proc);
			proc.snapshot = proc.sigSuspendSnapshot;
			proc.sigSuspendSnapshot = null;
			queueProcess(proc);
		}
	}

	/*
	 * A finished child is a SIGCHLD to its parent, like a real kernel.  The
	 * signal is only *queued*: this host has no asynchronous signal delivery,
	 * so it is handed over at the next rt_sigprocmask unmask or rt_sigsuspend
	 * (deliverPending), which is where BusyBox ash's handler expects it.
	 */
	function notifyParentExited(child) {
		const parent = host.processes.get(child.parentPid);
		if (!parent || parent === child) return;
		if (parent.state === 'done' || parent.state === 'replaced') return;
		parent.pendingSignals.add(SIGCHLD);
		wakeSignalWaiters();
	}

	/*
	 * AF_INET loopback: sockets are in-memory objects shared by the fd
	 * descriptions that reference them.  A port is bound only while at least
	 * one live fd still points at its socket -- exactly like the pipe
	 * writer/reader counts above, this is derived from the real fd tables
	 * rather than from a "closed" flag a guest could leave stale after
	 * dup/fork/exec.
	 */
	const inetSockets = new Set();
	let udpNextPort = UDP_FIRST_EPHEMERAL;

	function inetFdCount(sk) {
		let n = 0;
		for (const p of host.processes.values()) {
			if (p.state === 'done' || p.state === 'replaced') continue;
			for (const desc of p.vfs.fds) {
				if (desc && desc.kind === 'inet' && desc.sock === sk) n++;
			}
		}
		return n;
	}

	function isLoopbackAddr(addr) {
		return addr === IN_ADDR_ANY || (addr >>> 24) === 127;
	}

	/** The source a loopback socket uses when bound to INADDR_ANY. */
	function inetLocalAddr(sk) {
		return sk.addr === IN_ADDR_ANY ? IN_ADDR_LOOPBACK : sk.addr;
	}

	function portInUse(port, addr) {
		if (!port) return false;
		for (const sk of inetSockets) {
			if (sk.port !== port || inetFdCount(sk) === 0) continue;
			if (addr === IN_ADDR_ANY || sk.addr === IN_ADDR_ANY || addr === sk.addr) return true;
		}
		return false;
	}

	/** Prefer an exact destination-address bind; otherwise the wildcard bind. */
	function inetReceiver(port, addr) {
		let wildcard = null;
		for (const sk of inetSockets) {
			if (sk.port !== port || sk.shutRD || inetFdCount(sk) === 0) continue;
			if (sk.addr === addr) return sk;
			if (sk.addr === IN_ADDR_ANY) wildcard = sk;
		}
		return wildcard;
	}

	/*
	 * Drop a loopback socket from the port namespace once no live fd refers to
	 * it.  inetSockets used to be append-only: every socket a session ever
	 * created (nc, nslookup, wget, ...) stayed in the Set forever, even though
	 * portInUse()/inetReceiver() already skip entries whose inetFdCount() is 0.
	 * Closing the last fd is the real end of the socket, so that is where it
	 * leaves the table (a blocked recvfrom is woken first, as before).
	 */
	function retireInetSocket(sk) {
		if (inetFdCount(sk) !== 0) return;
		inetSockets.delete(sk);
		wakeInetReaders(sk);
	}

	function wakeInetReaders(sk) {
		for (const proc of sk.blocked) {
			proc.snapshot = proc.inetBlockSnapshot;
			proc.inetBlockSnapshot = null;
			queueProcess(proc);
		}
		sk.blocked.clear();
	}

	function inetAutoBind(sk) {
		for (let i = 0; i <= 65535 - UDP_FIRST_EPHEMERAL; i++) {
			const port = UDP_FIRST_EPHEMERAL + ((udpNextPort - UDP_FIRST_EPHEMERAL + i) %
				(65536 - UDP_FIRST_EPHEMERAL));
			if (!portInUse(port, sk.addr)) {
				sk.port = port;
				udpNextPort = port === 65535 ? UDP_FIRST_EPHEMERAL : port + 1;
				return 0;
			}
		}
		return -EI.ENOBUFS;
	}

	/** Advance runnable guest processes until the optional condition holds. */
	function pump(until) {
		let steps = 0;
		while ((!until || !until()) && steps++ < 100000) {
			const proc = host.runnable.shift();
			if (!proc) break;
			if (proc.state !== 'runnable') continue;
			runProcess(proc);
		}
	}

	/** Fork inherits the fd table: open file descriptions (and their offsets)
	 *  are shared, so clone the slots while retaining each description. */
	function cloneVfs(src) {
		const copy = new Vfs({
			root: src.root,
			cwd: src.getcwd(),
			procfs: src.procfs ?? null,
			procPid: src.procPid ?? null,
		});
		copy.fds = src.fds.map((desc) => {
			if (!desc) return null;
			if (desc.kind === 'std') return desc; // host stdio is shared
			desc.refs = (desc.refs ?? 1) + 1;
			return desc;
		});
		return copy;
	}

	function snapshotProcess(proc) {
		const mem = proc.ex[proc.memoryExport.name];
		return {
			bytes: Buffer.from(new Uint8Array(mem.buffer)),
			globals: WebAssembly.Module.exports(proc.module)
				.filter((e) => e.kind === 'global')
				.map((e) => [e.name, proc.ex[e.name].value]),
		};
	}

	function restoreSnapshot(proc, snap) {
		const mem = proc.ex[proc.memoryExport.name];
		const need = Math.ceil(snap.bytes.length / PAGE_SIZE);
		const have = mem.buffer.byteLength / PAGE_SIZE;
		if (need > have) mem.grow(need - have);
		new Uint8Array(mem.buffer, 0, snap.bytes.length).set(snap.bytes);
		for (const [name, value] of snap.globals) {
			try {
				const global = proc.ex[name];
				if (global instanceof WebAssembly.Global) global.value = value;
			} catch {
				// immutable exports (`__heap_base`) keep their linked value
			}
		}
		// The snapshot already contains Asyncify's spill area at the exact
		// unwound state; do not reinitialize it or the rewind loses its
		// saved locals/call chain.
	}

	function initAsyncifyArea(proc) {
		if (!proc.asyncify || !proc.asyncBuf) return;
		const dv = new DataView(proc.ex[proc.memoryExport.name].buffer);
		dv.setInt32(proc.asyncBuf, proc.asyncBuf + 8, true);
		dv.setInt32(proc.asyncBuf + 4, proc.asyncBuf + ASYNCIFY_SCRATCH, true);
	}

	function createProcess(spec) {
		const proc = makeProcess({ ...spec, pid: spec.pid ?? host.nextPid++ });
		host.processes.set(proc.pid, proc);
		host.sched.created++;
		if (proc.vfs.procfs) proc.vfs.procPid = proc.pid;
		return proc;
	}

	/*
	 * A reaped child can never run guest code again.  Its pid, exit status,
	 * comm/argv and the record itself stay in host.processes (POSIX zombie
	 * semantics: wait4(-1), /proc bookkeeping and the parent's children list
	 * still see it), but the wasm runtime behind it -- the instance, its
	 * exports, `_start`, the /proc/<pid>/maps closure and any fork/wait/pipe
	 * snapshot of its linear memory -- is unreachable.  Dropping those
	 * references is what actually frees the per-process linear memory
	 * (~ASYNCIFY_SCRATCH + heap headroom + image); nothing else ever reads
	 * them once the child is reaped.
	 */
	function retireProcessRuntime(child) {
		child.instance = null;
		child.ex = null;
		child.start = null;
		child.guestMaps = null;
		child.memoryExport = null;
		child.snapshot = null;
		child.waitSnapshot = null;
		child.pipeBlockSnapshot = null;
		child.inetBlockSnapshot = null;
		child.sigSuspend = null;
		child.sigSuspendSnapshot = null;
		// The memory accounting dies with the runtime: procfsMemoryBytes()
		// bills 0 from here on, and a reaped record is dropped entirely
		// (pruneReapedProcess), so no number survives the process.
		child.imageBytes = 0;
		child.stackBytes = 0;
		child.brkBytes = 0;
		child.mmapBytes = 0;
		child.reservedBaseBytes = 0;
		child.blockedOn = null;
	}

	/*
	 * POSIX: a child that has been waited for leaves no trace.  The record is
	 * kept only while it is a *zombie* -- "a done child that has not been
	 * waited for yet must stay resolvable for wait4".  After the reap nothing
	 * live references it any more: wait4's scan already skipped reaped
	 * records, /proc/<pid> was already absent (findProc/liveProcs skip them)
	 * and kill(pid, 0) already answered ESRCH, so dropping the record here is
	 * not a semantic change -- it is the difference between one ~1 KB record
	 * per command for the whole session and a table that stays at the live
	 * process count.  A second wait4 on the pid still takes the no-candidate
	 * branch and reports -ECHILD, exactly as before.
	 */
	function pruneReapedProcess(child) {
		for (const p of host.processes.values()) {
			let index = p.children.indexOf(child);
			while (index >= 0) {
				p.children.splice(index, 1);
				index = p.children.indexOf(child);
			}
		}
		const queued = host.runnable.indexOf(child);
		if (queued >= 0) host.runnable.splice(queued, 1);
		if (host.processes.get(child.pid) === child) host.processes.delete(child.pid);
	}

	/** Reap a finished child and write the Linux wait status into guest memory. */
	function sysWaitStatus(proc, pid, statusPtr, options) {
		pid = asI32(pid);
		options = asI32(options);
		let child = null;
		for (const candidate of proc.children) {
			if (candidate.reaped) continue;
			if (pid <= 0 || candidate.pid === pid) { child = candidate; break; }
		}
		if (!child) {
			/*
			 * Linux fails wait4() with ECHILD as soon as the caller has no
			 * child left to report, WNOHANG or not (WNOHANG only means
			 * "return 0 if children exist but none changed state").  This
			 * used to return 0 here, which made BusyBox ash's `wait` builtin
			 * believe a background job was still pending: waitproc() saw 0,
			 * skipped its break, and fell into rt_sigsuspend waiting for a
			 * SIGCHLD that could never arrive -- the `cmd & wait` wedge.
			 */
			return -E.ECHILD;
		}
		if (child.exitCode === null) {
			if (child.state === 'runnable') {
				pump(() => child.state === 'done' || child.exitCode !== null);
			}
			// execve replaces the child object in the parent's table; follow
			// the replacement so wait4 observes the new image's exit status.
			while (child.replacedBy) child = child.replacedBy;
			if (child.exitCode === null) {
				if (options & 1) return 0; // WNOHANG: child not finished yet
				if (proc.asyncify && !proc.waitingFor) {
					// The child is still on the pump stack (or blocked on a
					// pipe).  Suspend this guest exactly like a blocking pipe
					// read: linux.syscall is Asyncify-instrumented, so the
					// snapshot preserves the guest stack and the waiter is
					// woken when the child actually exits.
					proc.ex.asyncify_start_unwind(proc.asyncBuf);
					proc.waitingFor = child;
					return -E.EAGAIN; // discarded while unwinding
				}
				return -E.ECHILD;
			}
		}
		child.reaped = true;
		/* Reap is the only point where the runtime is released: the child
		 * exited earlier (runProcess marked it 'done'), and a zombie that has
		 * not been waited yet must stay resolvable for wait4.  Right after
		 * that the record itself is dropped -- nothing can reference it now. */
		retireProcessRuntime(child);
		pruneReapedProcess(child);
		if (hostSink && typeof hostSink.onReap === 'function') {
			try { hostSink.onReap(child, proc); } catch { /* diagnostics */ }
		}
		if (statusPtr) {
			const mem = proc.ex[proc.memoryExport.name].buffer;
			if (asU32(statusPtr) + 4 > mem.byteLength) return -E.EFAULT;
			const dv = new DataView(mem);
			const status = child.termSignal
				? child.termSignal & 0x7f // WIFSIGNALED: low byte is the signal
				: (child.exitCode & 0xff) << 8;
			dv.setInt32(asU32(statusPtr), status, true);
		}
		return child.pid;
	}

	function viewOf(proc) {
		return new DataView(proc.ex[proc.memoryExport.name].buffer);
	}

	/** execve path lookup: bare names are searched in the guest's PATH. */
	function execResolvePath(proc, req, env) {
		const raw = req.path;
		if (raw.includes('/')) return raw;
		const search = env.PATH ?? proc.env?.PATH ?? process.env.PATH ?? '';
		for (const dir of search.split(':')) {
			const candidate = dir ? `${dir}/${raw}` : raw;
			try {
				const target = proc.vfs.resolve(-100, candidate);
				if (fs.existsSync(target.hostPath)) return candidate;
			} catch {
				// not in this PATH entry
			}
		}
		return raw;
	}

	/*
	 * execve replaces the current image but keeps the pid, the parent and the
	 * fd table (minus CLOEXEC fds).  The new process becomes runnable; it is
	 * advanced by wait4/pipe reads, never executed ahead of its parent's
	 * writes.  Returning undefined tells runProcess that this process image
	 * is gone and its replacement is scheduled.
	 */
	function runExec(proc, req) {
		const env = {};
		for (const entry of req.envp ?? []) {
			const eq = entry.indexOf('=');
			if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
		}
		let bytes;
		let module;
		let guestPath = req.path;
		let execPath = req.path;
		for (const candidate of [req.path, execResolvePath(proc, req, env)]) {
			try {
				const target = proc.vfs.resolve(-100, candidate);
				const prepared = loadModule(target.hostPath,
					() => fs.readFileSync(target.hostPath));
				bytes = prepared.bytes;
				module = prepared.module ?? new WebAssembly.Module(bytes);
				guestPath = candidate;
				// /proc/self/exe resolves through the VFS to the real guest
				// path; preserve that identity for cmdline/comm instead of
				// recording the magic link name.
				execPath = target.guestPath ?? candidate;
				break;
			} catch {
				// try the next candidate (bare name via PATH)
			}
		}
		if (!module) throw new VfsError(E.ENOENT, `execve: ${req.path}`);
		const vfs = cloneVfs(proc.vfs); // exec keeps cwd + fd table
		closeCloexecFds(vfs);
		const next = createProcess({
			pid: proc.pid,
			parentPid: proc.parentPid,
			bytes,
			module,
			vfs,
			argv: req.argv?.length ? req.argv : [guestPath],
			env,
			startMode: 'normal',
			startNs: proc.startNs,
			execPath,
		});
		// execve replaces the image: dispositions reset to SIG_DFL and the
		// signal mask is inherited (POSIX).  New processes start with an
		// empty table, so only the mask must be carried over here.
		next.signalMask = proc.signalMask;
		next.children = proc.children;
		for (const child of next.children) child.parentPid = next.pid;
		host.processes.set(proc.pid, next);
		for (const p of host.processes.values()) {
			const index = p.children.indexOf(proc);
			if (index >= 0) p.children[index] = next;
		}
		proc.state = 'replaced';
		proc.replacedBy = next;
		queueProcess(next);
		return undefined;
	}

	/** Drive one process to completion, including fork/exec/wait recursion. */
	function runProcess(proc) {
		if (proc.state === 'done' || proc.state === 'replaced') return proc.exitCode;
		if (proc.state === 'running') return undefined; // re-entrant pump guard
		if (proc.state === 'blocked') return undefined;
		proc.state = 'running';
		if (proc.snapshot) {
			restoreSnapshot(proc, proc.snapshot);
			proc.snapshot = null;
		}
		let mode = proc.startMode;
		for (;;) {
			if (mode === 'unwind') proc.ex.asyncify_start_unwind(proc.asyncBuf);
			else if (mode === 'rewind') proc.ex.asyncify_start_rewind(proc.asyncBuf);

			let code = 0;
			let signal = 0; // non-zero: killed by a signal (WIFSIGNALED)
			let replaced = false;
			// Fresh budget window: a guest resumed after a blocking syscall or
			// an Asyncify rewind must not be charged for the time it waited.
			proc.budget.edges = 0;
			const cpuStart = process.hrtime.bigint();
			try {
				proc.start();
				code = proc.exitCode ?? 0;
			} catch (err) {
				if (err instanceof GuestExit) code = err.code;
				else if (err instanceof SignalTermination) signal = err.signal;
				else if (err instanceof BudgetExceeded) {
					// The instrumented loop asked to die (kill request or
					// --timeout).  Only SIGKILL is produced here, so wait4's
					// WIFSIGNALED and the shell's 137 match `kill -9`.
					signal = 9;
					proc.killedByBudget = err.reason;
				}
				else if (err instanceof ExecRequest) {
					runExec(proc, err.req);
					replaced = true;
				} else if (proc.pid !== 1) {
					// A trap in a forked child must not leak into the parent's
					// syscall as an errno: record the child as reaped so wait4
					// can observe its status instead of hanging forever.
					code = 0;
				} else throw err;
			} finally {
				// Real guest CPU accounting for /proc/stat and sysinfo(2).
							host.sched.cpuNs += Number(process.hrtime.bigint() - cpuStart);
			}
			if (replaced) return undefined; // the new image is on the runnable queue

			if (proc.blockedPipe) {
				// Asyncify unwound to _start from inside linux.syscall.  Keep a
				// snapshot of the exact spill state until another process
				// makes this pipe readable, then rewind and resume here.
				proc.pipeBlockSnapshot = snapshotProcess(proc);
				proc.ex.asyncify_stop_unwind();
				proc.blockedPipe.blocked.add(proc);
				proc.blockedOn = proc.blockedPipe;
				proc.blockedPipe = null;
				proc.state = 'blocked';
				proc.startMode = 'rewind';
				return undefined;
			}

			if (proc.blockedInet) {
				// An Asyncify guest blocked in recvfrom() resumes exactly where
				// it stopped once a datagram arrives or the reader shuts down.
				proc.inetBlockSnapshot = snapshotProcess(proc);
				proc.ex.asyncify_stop_unwind();
				proc.blockedInet.blocked.add(proc);
				proc.blockedOn = proc.blockedInet;
				proc.blockedInet = null;
				proc.state = 'blocked';
				proc.startMode = 'rewind';
				return undefined;
			}

			if (proc.waitingFor) {
				// wait4() unwound while its child was still running on the
				// pump stack.  Snapshot the exact spill state and resume when
				// that child exits.
				proc.waitSnapshot = snapshotProcess(proc);
				proc.ex.asyncify_stop_unwind();
				proc.waitingFor.waiters.add(proc);
				proc.blockedOn = proc.waitingFor;
				proc.waitingFor = null;
				proc.state = 'blocked';
				proc.startMode = 'rewind';
				return undefined;
			}

			if (proc.sigSuspend) {
				// rt_sigsuspend(2) unwound: the guest is waiting for a signal
				// that only this host can queue.  Keep the Asyncify spill
				// state; wakeSignalWaiters() rewinds it when one arrives.
				proc.sigSuspendSnapshot = snapshotProcess(proc);
				proc.ex.asyncify_stop_unwind();
				sigSuspendWaiters.add(proc);
				proc.state = 'blocked';
				proc.startMode = 'rewind';
				return undefined;
			}

			if (proc.forkRequests.length) {
				// Still unwound: capture the exact guest state at the fork site.
				proc.forkRequests.shift();
				const snap = snapshotProcess(proc);
				proc.ex.asyncify_stop_unwind();
				const child = createProcess({
					bytes: proc.bytes,
					module: proc.module,
					vfs: cloneVfs(proc.vfs),
					argv: proc.argv,
					env: proc.env,
					parentPid: proc.pid,
					// fork(2) copies the address space: the child inherits the
					// heap/mmap pages the parent had already taken.
					brkBytes: proc.brkBytes,
					mmapBytes: proc.mmapBytes,
					snapshot: snap,
					startMode: 'rewind',
					forkReturn: 0,
					// fork(2) keeps the executable identity: ash re-execs
					// bb_busybox_exec_path (/proc/self/exe) in its children.
					execPath: proc.execPath,
				});
				// fork inherits signal dispositions and the signal mask.
				child.signalTable = new Map(
					[...proc.signalTable].map(([sig, act]) => [sig, { ...act }])
				);
				child.signalMask = proc.signalMask;
				proc.children.push(child);
				proc.forkReturn = child.pid;
				queueProcess(child);
				mode = 'rewind';
				continue;
			}
			if (proc.asyncify && proc.ex.asyncify_get_state() !== 0) {
				if (mode === 'unwind') proc.ex.asyncify_stop_unwind();
				else proc.ex.asyncify_stop_rewind();
			}
			proc.exitCode = code;
			proc.termSignal = signal;
			proc.state = 'done';
			wakeWaiters(proc);
			notifyParentExited(proc);
			clearProcessFds(proc.vfs);
			// Shell convention for signal termination; wait4 uses termSignal.
			return signal ? 128 + signal : code;
		}
	}

	/* ---- one process: all libc/heap/fd state lives in this closure -------- */
	/*
	 * Asyncify cannot suspend at a regular `linux.syscall` import: binaryen
	 * only instruments imports named in `--pass-arg=asyncify-imports@...`.
	 * That is why fork uses its own `linux.fork` import.  Every process can
	 * be instantiated from a memory+globals snapshot and resumed in rewind
	 * mode, so parent and child keep genuinely separate wasm memories.
	 */
	function makeProcess(spec) {
		const module = spec.module;
		const bytes = spec.bytes;
		const imports = WebAssembly.Module.imports(module);
		const exports = WebAssembly.Module.exports(module);
		const vfs = spec.vfs;
		// cwd-relative AT_FDCWD lookups keep working without capturing this
		// process's closure context (see installCwdRelativeResolve).
		installCwdRelativeResolve(vfs);
		const argv = spec.argv;
		const guestEnv = spec.env;
		const memoryExport = exports.find((e) => e.kind === 'memory');
		if (!memoryExport) throw new Error('module exports no memory; the wasm32-linux host needs it');
		const startExport = exports.find((e) => e.kind === 'function' && e.name === '_start');
		if (!startExport) throw new Error("module does not export '_start'");
		const exportNames = new Set(exports.map((e) => e.name));
		const asyncify = ASYNC_METHODS.every((name) => exportNames.has(name));
		const tableExport = exports.find((e) => e.kind === 'table' && e.name === '__indirect_function_table');
		const proc = {
			pid: spec.pid,
			parentPid: spec.parentPid ?? 0,
			startNs: spec.startNs ?? process.hrtime.bigint(),
			execPath: spec.execPath ?? ('/' + (String(argv?.[0] ?? 'wasm').split('/').filter(Boolean).pop() || 'wasm')),
			module, bytes, vfs, argv, env: guestEnv, memoryExport, asyncify,
			// Handlers are per process (NOT global): fork copies this table,
			// execve starts with an empty one.  Values are {index, flags, mask}.
			signalTable: new Map(),
			signalMask: 0n, // live 64-bit kernel sigmask; bit (sig-1)
			pendingSignals: new Set(), // blocked signals waiting for an unmask
			signalTableExport: tableExport ?? null,
			signalFrame: null, // lazily allocated guest signal frame
			// ITIMER_REAL only (see sysSetitimer).  A fresh image starts with
			// no timer: fork(2) does not inherit interval timers and execve(2)
			// disarms them (POSIX), and every one of those paths builds its
			// process here, so no fork/exec site has to clear this.
			itimerReal: null,
			// A guest handler that used longjmp() traps (see deliverSignal):
			// the interrupted TTY read is resumed with one synthetic newline so
			// the guest's command loop starts a fresh line and re-prompts.
			signalResumeRead: false,
			asyncBuf: 0,
			// Run normally up to the async fork import.  Starting an Asyncify
			// unwind before _start would unwind at _start's entry (its wrapper is
			// instrumented), so libc startup/syscalls would never have run when
			// the snapshot is taken.  forkImport() starts the unwind itself.
			startMode: spec.startMode ?? 'normal',
			forkReturn: spec.forkReturn ?? 0,
			snapshot: spec.snapshot ?? null,
			forkRequests: [],
			children: [],
			waiters: new Set(),
			// rt_sigsuspend(2) bookkeeping (see sysRtSigsuspend): non-null
			// while the guest is unwound inside a signal wait, with the mask
			// to restore when the wait ends.  The snapshot is the exact
			// Asyncify spill state at that point, like pipeBlockSnapshot.
			sigSuspend: null,
			sigSuspendSnapshot: null,
			exitCode: null,
			reaped: false,
			// H1 budget state.  Per process: `edges` counts back edges since
			// the last poll, `spentEdges` is the honest monotonic total the
			// page shows, and `killed` keeps a decision from being undone by
			// the next syscall reset.
			budget: { edges: 0, spentEdges: 0, polls: 0, killed: false, reason: null },
			killedByBudget: null,
			instance: null,
			ex: null,
			/*
			 * What this process has taken out of its linear memory, for
			 * /proc/<pid>/{status,stat} and /proc/meminfo.  Plain numbers, not
			 * accessors: a closure here would keep this process's instance and
			 * linear memory reachable from its zombie record (the reason
			 * installCwdRelativeResolve lives at module scope).  See
			 * procfsMemoryBytes for the definition; retireProcessRuntime nulls
			 * them together with the runtime.
			 */
			imageBytes: spec.imageBytes ?? (spec.bytes?.length ?? 0),
			stackBytes: 0, // set from the instance's initial __stack_pointer
			brkBytes: spec.brkBytes ?? 0, // fork inherits the parent's high-water
			mmapBytes: spec.mmapBytes ?? 0,
			// Byte length right after this instance's boot reservation was
			// made; anything above it was grown on the guest's behalf.
			reservedBaseBytes: 0,
			// Container this process is parked on (pipe, loopback socket or
			// the child it waits for).  Only signal delivery uses it: unpark()
			// must take the process out of the right blocked set.
			blockedOn: null,
		};

	let instance = null;
	let threadArea = 0;
	let fallbackThreadArea = 0;
	let heapBase = 0;
	let brkPointer = 0;
	// Anonymous mmap arena: real, dereferenceable addresses in wasm linear
	// memory, allocated above every page the brk heap / thread pointer can
	// claim.  `mappings` is the live map; `freeRanges` are munmap'd holes.
	let brkCeiling = 0;
	let brkLimit = 0; // Asyncify's spill area starts here: never let malloc reach it
	let mmapArena = 0;
	let mmapNext = 0;
	const mappings = new Map(); // start -> { start, pages, prot }
	let freeRanges = []; // sorted, coalesced [{ start, pages }]
	// flock(2) is process-scoped here: one Node host runs one guest process at
	// a time, so a real host-side flock would only ever contend with itself.
	// Key by host path to at least reject two fds in this process.
	const flockOwners = new Map(); // hostPath -> guest fd

	function memory() {
		const mem = instance?.exports?.[memoryExport.name];
		if (!(mem instanceof WebAssembly.Memory)) {
			throw new Error(`export '${memoryExport.name}' is not a WebAssembly.Memory`);
		}
		return mem;
	}

	function view() {
		return new DataView(memory().buffer);
	}

	function byteLength() {
		return memory().buffer.byteLength;
	}

	/* ---- guest memory access ------------------------------------------- */

	function checkRange(ptr, len) {
		ptr = asU32(ptr);
		len = asI32(len);
		if (len < 0 || ptr + len > byteLength()) throw new VfsError(E.EFAULT);
	}

	function getBytes(ptr, len) {
		checkRange(ptr, len);
		if (len === 0) return Buffer.alloc(0);
		// Copy up front: memory.grow in a later call would detach a view.
		return Buffer.from(new Uint8Array(memory().buffer, asU32(ptr), len));
	}

	function putBytes(ptr, buf) {
		if (buf.length === 0) return;
		checkRange(ptr, buf.length);
		new Uint8Array(memory().buffer, asU32(ptr), buf.length).set(buf);
	}

	function getU16(ptr) {
		checkRange(ptr, 2);
		return view().getUint16(asU32(ptr), true);
	}

	function getI32(ptr) {
		checkRange(ptr, 4);
		return view().getInt32(asU32(ptr), true);
	}

	function getU32(ptr) {
		checkRange(ptr, 4);
		return view().getUint32(asU32(ptr), true);
	}

	/* ---- this process's pipe fds --------------------------------------- */

	function isPipeFd(fd) {
		try {
			const kind = vfs._get(fd).kind;
			return kind === 'pipe' || kind === 'socket' || kind === 'pty' ||
				kind === 'inet' || kind === 'ninet';
		} catch {
			return false;
		}
	}

	let pipeSeq = 0;

	function newQueue(nonblock) {
		return { id: ++pipeSeq, data: Buffer.alloc(0), blocked: new Set(), nonblock: !!nonblock };
	}

	function makePipe(flags) {
		const pipe = newQueue(false);
		const cloexec = !!(asI32(flags) & openFlags.CLOEXEC);
		const readFd = vfs._alloc({ kind: 'pipe', endpoint: 'read', pipe, refs: 1, cloexec });
		const writeFd = vfs._alloc({ kind: 'pipe', endpoint: 'write', pipe, refs: 1, cloexec });
		return [readFd, writeFd];
	}

	/** One queue of a duplex socketpair fd: what it reads, or what it writes. */
	function socketQueue(desc, endpoint) {
		return endpoint === 'read' ? desc.rpipe : desc.wpipe;
	}

	function queueFor(fd, endpoint) {
		const desc = vfs._get(fd);
		if (desc.kind === 'socket' || desc.kind === 'pty') return socketQueue(desc, endpoint);
		if (desc.kind === 'pipe' && desc.endpoint === endpoint) return desc.pipe;
		throw new VfsError(E.EBADF);
	}

	/*
	 * AF_UNIX socketpair(2): two fds, each able to read what its peer writes.
	 * Two of the existing byte queues are joined crosswise; no bytes are
	 * manufactured, and dup/fork/close simply add or drop fd references to
	 * those queues, so EOF/EPIPE are derived from live fd tables.
	 */
	function sysSocketpair(domain, type, protocol, fdsPtr) {
		checkRange(fdsPtr, 8);
		if (asI32(domain) !== AF_UNIX) return -EI.EAFNOSUPPORT;
		const flags = asI32(type);
		const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
		if (baseType !== SOCK_STREAM && baseType !== SOCK_DGRAM) return -EI.ESOCKTNOSUPPORT;
		if (asI32(protocol) !== 0) return -EI.EPROTONOSUPPORT;
		const cloexec = !!(flags & SOCK_CLOEXEC);
		const nonblock = !!(flags & SOCK_NONBLOCK);
		const a2b = newQueue(nonblock);
		const b2a = newQueue(nonblock);
		const fd0 = vfs._alloc({
			kind: 'socket', rpipe: b2a, wpipe: a2b, refs: 1, cloexec, nonblock,
		});
		const fd1 = vfs._alloc({
			kind: 'socket', rpipe: a2b, wpipe: b2a, refs: 1, cloexec, nonblock,
		});
		view().setInt32(asU32(fdsPtr), fd0, true);
		view().setInt32(asU32(fdsPtr) + 4, fd1, true);
		return 0;
	}

	/* ---- AF_INET loopback datagram sockets ----------------------------- */

	function inetNonblock(desc) {
		return !!(desc.statusFlags & openFlags.NONBLOCK);
	}

	function inetDesc(fd) {
		const desc = vfs._get(fd);
		if (desc.kind !== 'inet') throw new VfsError(EI.ENOTSOCK);
		return desc;
	}

	/** Guest struct sockaddr_in: 16 B, family LE, port/addr in network order. */
	function readSockaddrIn(ptr, addrlen) {
		if (!ptr || asI32(addrlen) < SOCKADDR_IN_SIZE) throw new VfsError(E.EINVAL);
		const buf = getBytes(ptr, SOCKADDR_IN_SIZE);
		if (buf.readUInt16LE(0) !== AF_INET) throw new VfsError(EI.EAFNOSUPPORT);
		return { port: buf.readUInt16BE(2), addr: buf.readUInt32BE(4) };
	}

	function sockaddrIn(addr, port) {
		const buf = Buffer.alloc(SOCKADDR_IN_SIZE);
		buf.writeUInt16LE(AF_INET, 0);
		buf.writeUInt16BE(port & 0xffff, 2);
		buf.writeUInt32BE(addr >>> 0, 4);
		return buf;
	}

	/** This host models loopback only; everything else is an honest error. */
	function routeAddr(addr) {
		if (addr === IN_ADDR_ANY) return IN_ADDR_LOOPBACK;
		if ((addr >>> 24) !== 127) throw new VfsError(EI.EHOSTUNREACH);
		return addr;
	}

	function sysSocket(domain, type, protocol) {
		if (asI32(domain) !== AF_INET) return -EI.EAFNOSUPPORT;
		const flags = asI32(type);
		const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
		const proto = asI32(protocol);
		/*
		 * Raw ICMP (BusyBox ping).  This is only creatable when the bridge can
		 * really perform an echo: the socket's sendto calls
		 * net.icmpEcho(host, packet, timeoutMs).  Without that method the guest
		 * must see -EOPNOTSUPP, never a socket that would fake replies.
		 */
		if (baseType === SOCK_RAW) {
			if (proto !== IPPROTO_ICMP) return -EI.EPROTONOSUPPORT;
			if (!net || typeof net.icmpEcho !== 'function') return -EI.EOPNOTSUPP;
			return vfs._alloc({
				kind: 'icmp', queue: [], bytes: 0, refs: 1,
				cloexec: !!(flags & SOCK_CLOEXEC),
				statusFlags: (flags & SOCK_NONBLOCK) ? openFlags.NONBLOCK : 0,
				localAddr: IN_ADDR_ANY, localPort: 0,
				shutRD: false, shutWR: false,
			});
		}
		// A configured network bridge owns both stream and datagram sockets.
		// Without it, only the in-memory loopback datagram model exists: do
		// not pretend a datagram queue is a TCP connection.
		if (net) return netSocket(domain, type, protocol);
		if (baseType !== SOCK_DGRAM) return -EI.ESOCKTNOSUPPORT;
		if (proto !== 0 && proto !== IPPROTO_UDP) return -EI.EPROTONOSUPPORT;
		const sk = {
			id: ++pipeSeq, port: 0, addr: IN_ADDR_ANY, peer: null,
			shutRD: false, shutWR: false, queue: [], bytes: 0,
			blocked: new Set(),
		};
		inetSockets.add(sk);
		return vfs._alloc({
			kind: 'inet', sock: sk, refs: 1,
			cloexec: !!(flags & SOCK_CLOEXEC),
			statusFlags: (flags & SOCK_NONBLOCK) ? openFlags.NONBLOCK : 0,
		});
	}

	function sysBind(fd, addrPtr, addrlen) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			return netBindDesc(desc, readSockaddrIn(addrPtr, addrlen));
		}
		if (desc.kind === 'icmp') {
			// ping -I ADDR binds the source address before sending.  The raw
			// socket can only claim the loopback address it really owns.
			const sa = readSockaddrIn(addrPtr, addrlen);
			if (sa.addr !== IN_ADDR_ANY && !isLoopbackAddr(sa.addr)) return -EI.EADDRNOTAVAIL;
			desc.localAddr = sa.addr;
			desc.localPort = sa.port;
			return 0;
		}
		const sk = inetDesc(fd).sock;
		const sa = readSockaddrIn(addrPtr, addrlen);
		if (!isLoopbackAddr(sa.addr)) return -EI.EADDRNOTAVAIL;
		if (sk.port) return -E.EINVAL; // Linux: rebinding a bound socket
		sk.addr = sa.addr;
		if (sa.port === 0) return inetAutoBind(sk);
		if (sa.port < 1 || portInUse(sa.port, sa.addr)) return -EI.EADDRINUSE;
		sk.port = sa.port;
		return 0;
	}

	function sysConnect(fd, addrPtr, addrlen) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			return netConnectDesc(desc, readSockaddrIn(addrPtr, addrlen));
		}
		if (desc.kind === 'icmp') {
			// connect(2) on a raw socket only records a default peer; it sends
			// no probe.  sendto(..., NULL) then uses it.
			const sa = readSockaddrIn(addrPtr, addrlen);
			desc.peer = { addr: sa.addr, port: sa.port };
			return 0;
		}
		const sk = inetDesc(fd).sock;
		const sa = readSockaddrIn(addrPtr, addrlen);
		if (!sa.port) return -E.EINVAL;
		sk.peer = { addr: routeAddr(sa.addr), port: sa.port };
		if (!sk.port) {
			const rc = inetAutoBind(sk);
			if (rc < 0) return rc;
		}
		return 0;
	}

	function writeSockaddr(addrPtr, addrlenPtr, addr, port) {
		if (!addrPtr) return;
		const sa = sockaddrIn(addr, port);
		if (asU32(addrlenPtr)) {
			const cap = getU32(addrlenPtr);
			if (cap > 0) putBytes(addrPtr, sa.subarray(0, Math.min(cap, sa.length)));
			view().setUint32(asU32(addrlenPtr), sa.length, true);
		}
	}

	function sysGetsockname(fd, addrPtr, addrlenPtr) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			const name = netNameOf(desc, 'getsockname');
			writeSockaddr(addrPtr, addrlenPtr, name ? ipv4Value(name.host) : 0,
				name ? name.port : 0);
			return 0;
		}
		if (desc.kind === 'icmp') {
			writeSockaddr(addrPtr, addrlenPtr, desc.localAddr ?? IN_ADDR_ANY,
				desc.localPort ?? 0);
			return 0;
		}
		const sk = inetDesc(fd).sock;
		writeSockaddr(addrPtr, addrlenPtr, sk.addr, sk.port);
		return 0;
	}

	function sysGetpeername(fd, addrPtr, addrlenPtr) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			const name = netNameOf(desc, 'getpeername') ||
				(desc.peer ? { host: desc.peer.host, port: desc.peer.port } : null);
			if (!name || !name.port) return -EI.ENOTCONN;
			writeSockaddr(addrPtr, addrlenPtr, ipv4Value(name.host), name.port);
			return 0;
		}
		if (desc.kind === 'icmp') {
			if (!desc.peer) return -EI.ENOTCONN;
			writeSockaddr(addrPtr, addrlenPtr, desc.peer.addr, desc.peer.port);
			return 0;
		}
		const sk = inetDesc(fd).sock;
		if (!sk.peer) return -EI.ENOTCONN;
		writeSockaddr(addrPtr, addrlenPtr, sk.peer.addr, sk.peer.port);
		return 0;
	}

	/** Deliver one real datagram; no receiver is ECONNREFUSED, not success. */
	function deliverDatagram(sk, bytes, dstAddr, dstPort) {
		const dst = inetReceiver(dstPort, dstAddr);
		if (!dst) return -EI.ECONNREFUSED;
		if (dst.bytes + bytes.length > UDP_QUEUE_MAX) return -E.EAGAIN;
		dst.queue.push({ data: bytes, addr: inetLocalAddr(sk), port: sk.port });
		dst.bytes += bytes.length;
		wakeInetReaders(dst);
		return bytes.length;
	}

	function sysSendto(fd, ptr, len, flags, addrPtr, addrlen) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			const f = asI32(flags);
			if (f & ~(MSG_NOSIGNAL | MSG_DONTWAIT)) return -EI.EOPNOTSUPP;
			return netSendFrom(desc, ptr, len, addrPtr, addrlen);
		}
		if (desc.kind === 'icmp') {
			// The bridge probe is synchronous, so MSG_DONTWAIT cannot be
			// honoured; reject it instead of pretending it was.
			if (asI32(flags) & ~MSG_NOSIGNAL) return -EI.EOPNOTSUPP;
			return icmpSendFrom(desc, ptr, len, addrPtr, addrlen);
		}
		if (asI32(flags) !== 0) return -EI.EOPNOTSUPP;
		const sk = inetDesc(fd).sock;
		if (sk.shutWR) return -E.EPIPE;
		let dstAddr;
		let dstPort;
		if (addrPtr) {
			const sa = readSockaddrIn(addrPtr, addrlen);
			if (!sa.port) return -E.EINVAL;
			if (sk.peer) return -EI.EISCONN;
			dstAddr = routeAddr(sa.addr);
			dstPort = sa.port;
		} else {
			if (!sk.peer) return -EI.ENOTCONN;
			dstAddr = sk.peer.addr;
			dstPort = sk.peer.port;
		}
		const bytes = getBytes(ptr, len);
		if (!sk.port) {
			const rc = inetAutoBind(sk);
			if (rc < 0) return rc;
		}
		return deliverDatagram(sk, bytes, dstAddr, dstPort);
	}

	function sysRecvfrom(fd, ptr, len, flags, srcPtr, addrlenPtr) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		const desc0 = vfs._get(fd);
		if (desc0.kind === 'ninet') {
			const f = asI32(flags);
			if (f & ~MSG_DONTWAIT) return -EI.EOPNOTSUPP;
			if (desc0.shutRD) return 0; // real EOF after shutdown(SHUT_RD)
			return netRecvInto(desc0, ptr, len, srcPtr, addrlenPtr, !!(f & MSG_DONTWAIT));
		}
		if (desc0.kind === 'icmp') {
			const f = asI32(flags);
			if (f & ~MSG_DONTWAIT) return -EI.EOPNOTSUPP;
			return icmpRecvInto(desc0, ptr, len, srcPtr, addrlenPtr, !!(f & MSG_DONTWAIT));
		}
		if (asI32(flags) !== 0) return -EI.EOPNOTSUPP;
		const desc = inetDesc(fd);
		const sk = desc.sock;
		if (sk.shutRD) return 0; // real EOF after shutdown(SHUT_RD)
		if (sk.queue.length === 0) {
			pump(() => sk.queue.length > 0 || sk.shutRD);
			if (sk.queue.length === 0) {
				if (inetNonblock(desc)) return -E.EAGAIN;
				if (proc.asyncify && !proc.blockedInet) {
					proc.ex.asyncify_start_unwind(proc.asyncBuf);
					proc.blockedInet = sk;
					return -E.EAGAIN; // discarded: the guest is unwinding
				}
				return -E.EAGAIN; // no guest threads: honest "would block"
			}
		}
		const pkt = sk.queue.shift();
		sk.bytes -= pkt.data.length;
		const n = Math.min(len, pkt.data.length);
		putBytes(ptr, pkt.data.subarray(0, n));
		writeSockaddr(srcPtr, addrlenPtr, pkt.addr, pkt.port);
		return n; // datagram semantics: unread tail is discarded, like Linux
	}

	/** read(2)/write(2) are valid on a connected UDP socket. */
	function inetWrite(fd, ptr, len) {
		const desc = inetDesc(fd);
		if (!desc.sock.peer) return -EI.ENOTCONN;
		return sysSendto(fd, ptr, len, 0, 0, 0);
	}

	function inetRead(fd, ptr, len) {
		return sysRecvfrom(fd, ptr, len, 0, 0, 0);
	}

	/* ---- raw ICMP sockets (BusyBox ping) -------------------------------- */

	/*
	 * A guest AF_INET/SOCK_RAW/IPPROTO_ICMP socket proxies the bridge's
	 * synchronous net.icmpEcho(host, packet, timeoutMs).  The guest builds a
	 * real ICMP echo request (type 8, id, seq, timestamped payload); sendto
	 * hands those exact bytes to the bridge, which performs a real probe on
	 * the relay and returns the echo reply.  The reply is validated (type 0,
	 * matching id/seq) and queued for recvfrom as the IPv4+ICMP bytes a raw
	 * socket read delivers.  Nothing here invents a reply: with no bridge
	 * method, socket() already failed with -EOPNOTSUPP.
	 */
	function icmpNonblock(desc) {
		return !!(desc.statusFlags & openFlags.NONBLOCK);
	}

	function icmpIpv4Value(text) {
		const value = String(text ?? '');
		if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null;
		const parts = value.split('.').map(Number);
		if (parts.some((n) => n > 255)) return null;
		return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
	}

	/** ICMP message inside an optional IPv4 header, or null if malformed. */
	function icmpMessageOf(bytes) {
		if (!bytes || bytes.length < 8) return null;
		let ihl = 0;
		if (bytes.length >= 20 && (bytes[0] >> 4) === 4) {
			ihl = (bytes[0] & 0x0f) * 4;
			if (bytes[9] !== IPPROTO_ICMP || ihl < 20 || ihl + 8 > bytes.length) return null;
		}
		return { message: ihl ? bytes.subarray(ihl) : bytes, ihl };
	}

	function ipv4Checksum(header) {
		let sum = 0;
		for (let i = 0; i + 1 < header.length; i += 2) sum += header.readUInt16BE(i);
		while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
		return (~sum) & 0xffff;
	}

	/**
	 * Validate one bridge reply and translate it into what recvfrom returns.
	 * A missing/mismatched reply is -EIO, never a locally synthesized packet.
	 */
	function icmpQueueReply(desc, reply, req, dstAddr) {
		const full = reply.ipPacket ? Buffer.from(reply.ipPacket) : null;
		const source = full ?? (reply.packet ? Buffer.from(reply.packet) : null);
		if (!source) return -E.EIO;
		const parsed = icmpMessageOf(source);
		if (!parsed) return -E.EIO;
		if (parsed.message[0] !== 0 || parsed.message[1] !== 0) return -E.EIO; // echo reply
		if (parsed.message.readUInt16BE(4) !== req.id ||
			parsed.message.readUInt16BE(6) !== req.seq) return -E.EIO;
		let packet;
		let srcAddr;
		if (parsed.ihl) {
			// A whole IPv4 packet: exactly the form a raw ICMP socket read
			// returns, and BusyBox's unpack4() expects the IP header.
			packet = source;
			srcAddr = source.readUInt32BE(12);
		} else {
			// Headerless bridge answer: wrap the *real* ICMP reply in the IPv4
			// header a raw socket read needs.  Only addressing bookkeeping
			// (src/ttl/checksum) is local; the reply bytes are the bridge's.
			srcAddr = icmpIpv4Value(reply.src);
			if (srcAddr === null) srcAddr = dstAddr;
			let ttl = Number(reply.ttl);
			if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) ttl = 64;
			packet = Buffer.alloc(20 + parsed.message.length);
			packet[0] = 0x45; // IPv4, IHL = 5 words
			packet.writeUInt16BE(packet.length, 2);
			packet[8] = ttl;
			packet[9] = IPPROTO_ICMP;
			packet.writeUInt32BE(srcAddr >>> 0, 12);
			packet.writeUInt32BE(dstAddr >>> 0, 16);
			packet.writeUInt16BE(ipv4Checksum(packet.subarray(0, 20)), 10);
			parsed.message.copy(packet, 20);
		}
		desc.queue.push({ data: packet, addr: srcAddr, port: 0 });
		desc.bytes += packet.length;
		return packet.length;
	}

	function icmpSendFrom(desc, ptr, len, addrPtr, addrlen) {
		if (desc.shutWR) return -E.EPIPE;
		let dstAddr;
		if (addrPtr) {
			dstAddr = readSockaddrIn(addrPtr, addrlen).addr;
		} else if (desc.peer) {
			dstAddr = desc.peer.addr;
		} else {
			return -EI.EDESTADDRREQ; // raw sockets require a destination
		}
		if (dstAddr === IN_ADDR_ANY) return -EI.EADDRNOTAVAIL;
		const packet = Buffer.from(getBytes(ptr, len));
		// Only an IPv4 echo request can be handed to a real probe.
		if (packet.length < 8 || packet[0] !== 8 || packet[1] !== 0) return -E.EINVAL;
		const req = { id: packet.readUInt16BE(4), seq: packet.readUInt16BE(6) };
		// Synchronous on purpose: the bridge waits for the real echo (bounded
		// by NET_ICMP_TIMEOUT_MS), so the reply is queued before ping reads.
		const reply = netCall('icmpEcho', [ipv4Text(dstAddr), packet, NET_ICMP_TIMEOUT_MS]);
		if (typeof reply === 'number') return reply < 0 ? reply : -E.EIO;
		if (!reply || typeof reply !== 'object') return -E.EIO;
		const queued = icmpQueueReply(desc, reply, req, dstAddr);
		return queued < 0 ? queued : len;
	}

	/* How long one raw-ICMP recvfrom may wait for an armed ITIMER_REAL, and
	 * how often it re-checks.  Bounded on purpose: the timer is the only thing
	 * that can end such a wait, so after it fires the call returns EINTR. */
	const ICMP_TIMED_WAIT_MS = 10_000;
	const ICMP_TIMED_POLL_MS = 20;

	function icmpRecvInto(desc, ptr, len, srcPtr, addrlenPtr, nonblock) {
		if (desc.shutRD) return 0;
		if (desc.queue.length === 0) {
			/*
			 * With an armed ITIMER_REAL this is a *blocking* read, like real
			 * Linux: BusyBox ping arms its probe timer and then waits in
			 * recvfrom, and a host that answers would-block immediately makes
			 * it print "recvfrom: Resource temporarily unavailable" once per
			 * poll instead of waiting for the next probe's reply.  The wait is
			 * bounded by the timer (which is also the only thing allowed to
			 * end it) and fires SIGALRM through fireDueTimers(), the same
			 * signal path as ^C.  With no timer armed nothing changes.
			 */
			const until = Date.now() + Math.min(
				timerRemainingMs(proc) + 1000, ICMP_TIMED_WAIT_MS);
			/* Armed means "has a deadline", not "time is left": a wait that
			 * ended on a spent deadline would return would-block instead of
			 * the EINTR the timer is supposed to raise. */
			const armed = () => !!(proc.itimerReal && proc.itimerReal.deadline);
			while (!nonblock && !icmpNonblock(desc) && armed() &&
				desc.queue.length === 0 && !desc.shutRD && Date.now() < until) {
				if (fireDueTimers() > 0) return -E.EINTR;
				pump(() => desc.queue.length > 0 || desc.shutRD);
				if (desc.queue.length > 0 || desc.shutRD) break;
				sleepMs(ICMP_TIMED_POLL_MS);
			}
			if (desc.queue.length === 0) {
				pump(() => desc.queue.length > 0 || desc.shutRD);
			}
			if (desc.queue.length === 0) {
				if (nonblock || icmpNonblock(desc)) return -E.EAGAIN;
				// sendto() already waited for the bridge and queued its reply,
				// so an empty queue means nothing real is pending.  Report
				// would-block instead of pouring a synthetic packet into a raw
				// socket (the inet path uses the same no-guest-threads answer).
				return -E.EAGAIN;
			}
		}
		const pkt = desc.queue.shift();
		desc.bytes -= pkt.data.length;
		const n = Math.min(len, pkt.data.length);
		putBytes(ptr, pkt.data.subarray(0, n));
		writeSockaddr(srcPtr, addrlenPtr, pkt.addr, 0);
		return n; // datagram semantics: the unread tail is discarded
	}

	function icmpSetsockopt(level, opt) {
		level = asI32(level);
		opt = asI32(opt);
		// Buffer/broadcast policy only: the bridge owns flow control and the
		// relay owns the probe, so these are real no-ops, nothing else.
		const accepted = level === SOL_SOCKET &&
			(opt === SO_REUSEADDR || opt === SO_BROADCAST || opt === SO_SNDBUF ||
				opt === SO_RCVBUF || opt === SO_KEEPALIVE) ||
			level === 0 && opt === IP_TTL;
		return accepted ? 0 : -EI.ENOPROTOOPT;
	}

	function icmpGetsockopt(optvalPtr, optlenPtr) {
		const buf = Buffer.alloc(4); // SO_ERROR only: a real socket, no error
		if (optvalPtr) putBytes(optvalPtr, buf);
		if (optlenPtr) {
			const len = Buffer.alloc(4);
			len.writeUInt32LE(4, 0);
			putBytes(optlenPtr, len);
		}
		return 0;
	}

	function sysShutdown(fd, how) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') return netShutdownDesc(desc, how);
		if (desc.kind === 'icmp') {
			how = asI32(how);
			if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -E.EINVAL;
			if (how === SHUT_RD || how === SHUT_RDWR) {
				desc.shutRD = true;
				desc.queue.length = 0;
				desc.bytes = 0;
			}
			if (how === SHUT_WR || how === SHUT_RDWR) desc.shutWR = true;
			return 0;
		}
		const sk = inetDesc(fd).sock;
		how = asI32(how);
		if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -E.EINVAL;
		if (how === SHUT_RD || how === SHUT_RDWR) {
			sk.shutRD = true;
			sk.queue.length = 0;
			sk.bytes = 0;
			wakeInetReaders(sk);
		}
		if (how === SHUT_WR || how === SHUT_RDWR) sk.shutWR = true;
		return 0;
	}

	/* ---- bridge-backed AF_INET sockets (options.net) -------------------- */

	/*
	 * In this mode the guest sees real TCP/UDP sockets: the VFS fd table owns
	 * the number, and every data-path syscall below maps one-to-one onto a
	 * bridge call.  Nothing is acknowledged that the bridge did not do: a
	 * failed connect returns the bridge's errno, a closed stream returns 0,
	 * and a blocked read waits (bounded) for data/EOF/error instead of
	 * claiming success.
	 */
	function netNonblock(desc) {
		return !!(desc.statusFlags & openFlags.NONBLOCK);
	}

	/** Allocate the guest fd first, then let the bridge use that exact number. */
	function netSocket(domain, type, protocol) {
		const flags = asI32(type);
		const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
		if (baseType !== SOCK_STREAM && baseType !== SOCK_DGRAM) {
			return -EI.ESOCKTNOSUPPORT;
		}
		const proto = asI32(protocol);
		const wantProto = baseType === SOCK_STREAM ? IPPROTO_TCP : IPPROTO_UDP;
		if (proto !== 0 && proto !== wantProto) return -EI.EPROTONOSUPPORT;
		const desc = {
			kind: 'ninet', netFd: -1, sockType: baseType, refs: 1,
			cloexec: !!(flags & SOCK_CLOEXEC),
			statusFlags: (flags & SOCK_NONBLOCK) ? openFlags.NONBLOCK : 0,
			peer: null, shutRD: false, shutWR: false,
		};
		const fd = vfs._alloc(desc);
		const rc = netCall('socket', [fd, AF_INET, baseType, proto]);
		if (rc < 0) {
			vfs.fds[fd] = null;
			return rc;
		}
		desc.netFd = fd;
		return fd;
	}

	function netBindDesc(desc, sa) {
		return netCall('bind', [desc.netFd, ipv4Text(sa.addr), sa.port]);
	}

	function netNameOf(desc, method) {
		if (!net || typeof net[method] !== 'function') return null;
		try {
			const value = net[method](desc.netFd);
			if (!value || typeof value !== 'object') return null;
			return { host: String(value.host ?? ''), port: Number(value.port) | 0 };
		} catch {
			return null;
		}
	}

	/*
	 * Stream connect(2) blocks until the handshake ends.  The bridge starts
	 * the connection asynchronously (a WebSocket upgrade), so wait for
	 * POLLOUT/POLLERR and turn a pending error into the real errno; a relay
	 * that never answers ends in -ETIMEDOUT instead of a hang.
	 */
	function netConnectDesc(desc, sa) {
		if (!sa.port) return -E.EINVAL;
		const host = ipv4Text(sa.addr);
		const rc = netCall('connect', [desc.netFd, host, sa.port]);
		if (rc < 0) return rc;
		desc.peer = { host, port: sa.port };
		if (desc.sockType === SOCK_DGRAM) return 0;
		const deadline = Date.now() + NET_CONNECT_TIMEOUT_MS;
		for (;;) {
			const revents = netPollFd(desc, POLLOUT | POLLERR | POLLHUP, 250);
			if (revents & POLLOUT) return 0;
			if (revents & (POLLERR | POLLHUP)) {
				const err = netCall('getsockopt', [desc.netFd, SOL_SOCKET, SO_ERROR]);
				if (err < 0) return err;
				if (err > 0) return -err;
				return -EI.ECONNREFUSED;
			}
			if (Date.now() >= deadline) return -E.ETIMEDOUT;
		}
	}

	function netSendFrom(desc, ptr, len, addrPtr, addrlen) {
		if (desc.shutWR) return -E.EPIPE;
		const bytes = getBytes(ptr, len);
		let rc;
		if (addrPtr) {
			const sa = readSockaddrIn(addrPtr, addrlen);
			if (!sa.port) return -E.EINVAL;
			if (desc.peer) return -EI.EISCONN;
			rc = netCall('sendto', [desc.netFd, bytes, ipv4Text(sa.addr), sa.port]);
		} else {
			if (!desc.peer) return -EI.ENOTCONN;
			rc = netCall('send', [desc.netFd, bytes]);
		}
		if (rc < 0) return rc;
		return Math.min(rc, bytes.length);
	}

	/**
	 * One receive attempt, repeated while a blocking socket would-block.
	 * Returns the bridge record so recvfrom can also surface the source.
	 */
	function netRecvRecord(desc, maxLen, nonblock) {
		const datagram = desc.sockType === SOCK_DGRAM;
		const method = datagram ? 'recvfrom' : 'recv';
		const deadline = Date.now() + NET_IO_TIMEOUT_MS;
		for (;;) {
			if (typeof net[method] !== 'function') return { n: -EI.EOPNOTSUPP };
			const started = Date.now();
			let record;
			try {
				const value = net[method](desc.netFd, maxLen);
				record = value && typeof value === 'object' ? value : { n: value };
			} catch (err) {
				if (DEBUG) {
					console.error(`[linux-host] net.${method} failed: ${err?.message ?? err}`);
				}
				return { n: netErrorValue(err) };
			}
			const n = Number(record.n);
			if (Number.isFinite(n) && n > 0) return record;
			if (Number.isFinite(n) && n < 0 && n !== -E.EAGAIN) return record;
			// n === 0 with eof is a real TCP EOF, not "no data yet".
			if (n === 0 && record.eof) return record;
			if (nonblock || netNonblock(desc)) return { n: -E.EAGAIN };
			if (Date.now() >= deadline) return { n: -E.EAGAIN };
			// A bridge that answers EAGAIN immediately must not become a busy
			// loop; yielding one millisecond is enough for the network thread.
			if (Date.now() - started < 5) sleepMs(1);
		}
	}

	function netRecvInto(desc, ptr, len, srcPtr, addrlenPtr, nonblock) {
		const record = netRecvRecord(desc, len, nonblock);
		const n = Number(record.n);
		if (!Number.isFinite(n) || n <= 0) return Number.isFinite(n) ? n : -E.EIO;
		const bytes = record.bytes ? Buffer.from(record.bytes) : Buffer.alloc(0);
		const take = Math.min(len, bytes.length);
		if (take > 0) putBytes(ptr, bytes.subarray(0, take));
		if (desc.sockType === SOCK_DGRAM && srcPtr && take > 0) {
			const host = record.host ?? (desc.peer ? desc.peer.host : '');
			const port = Number(record.port ?? (desc.peer ? desc.peer.port : 0)) | 0;
			writeSockaddr(srcPtr, addrlenPtr, ipv4Value(host), port);
		}
		// Datagram semantics: an unread tail is discarded, exactly like Linux.
		return take;
	}

	function netPollFd(desc, events, timeoutMs) {
		const wanted = asI32(events) | POLLERR | POLLHUP | POLLNVAL;
		const rc = netCall('poll', [desc.netFd, asI32(events), Math.max(0, timeoutMs | 0)]);
		if (rc < 0) return 0;
		return rc & wanted;
	}

	function netShutdownDesc(desc, how) {
		how = asI32(how);
		if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -E.EINVAL;
		if (how === SHUT_RD || how === SHUT_RDWR) desc.shutRD = true;
		if (how === SHUT_WR || how === SHUT_RDWR) desc.shutWR = true;
		// This bridge protocol is a single WebSocket per connection with no
		// half-close frame, so shutdown(SHUT_WR) only stops further guest
		// writes; close(2) (or the peer's FIN) ends the tunnel.
		return 0;
	}

	function netSetsockopt(fd, level, opt) {
		vfs._get(fd); // ENOTSOCK/EBADF for a non-socket fd
		level = asI32(level);
		opt = asI32(opt);
		// Buffering/keepalive policy, not reachability: accepted as a no-op
		// because the bridge owns its own flow control.  Nothing else is
		// claimed to be supported.
		const accepted =
			(level === SOL_SOCKET && (opt === SO_REUSEADDR || opt === SO_SNDBUF ||
				opt === SO_RCVBUF || opt === SO_KEEPALIVE || opt === SO_LINGER)) ||
			(level === IPPROTO_TCP && opt === TCP_NODELAY) ||
			(level === 0 && opt === IP_TTL);
		return accepted ? 0 : -EI.ENOPROTOOPT;
	}

	function netGetsockopt(fd, level, opt, optvalPtr, optlenPtr) {
		const desc = vfs._get(fd);
		level = asI32(level);
		opt = asI32(opt);
		if (level === SOL_SOCKET && opt === SO_ERROR) {
			const value = netCall('getsockopt', [desc.netFd, level, opt]);
			const errnoValue = value < 0 ? -value : value;
			if (optvalPtr) {
				const buf = Buffer.alloc(4);
				buf.writeInt32LE(errnoValue, 0);
				putBytes(optvalPtr, buf);
			}
			if (optlenPtr) {
				const len = Buffer.alloc(4);
				len.writeUInt32LE(4, 0);
				putBytes(optlenPtr, len);
			}
			return 0;
		}
		return -EI.ENOPROTOOPT;
	}

	/** Gather a guest iovec array into one buffer (no control messages). */
	function gatherIov(iovPtr, count) {
		const parts = [];
		let total = 0;
		for (let i = 0; i < count; i++) {
			const base = asU32(iovPtr) + i * IOVEC_SIZE;
			const ptr = getU32(base);
			const len = asI32(getU32(base + 4));
			if (len < 0) return null;
			if (len === 0) continue;
			checkRange(ptr, len);
			parts.push(getBytes(ptr, len));
			total += len;
		}
		return { data: total ? Buffer.concat(parts, total) : Buffer.alloc(0), total };
	}

	/* msghdr on 32-bit musl: name, namelen, iov, iovlen, control, controllen, flags. */
	const MSGHDR_SIZE = 28;

	function sysNinetSendmsg(desc, msgPtr, flags) {
		const allowed = MSG_NOSIGNAL | MSG_DONTWAIT;
		if (asI32(flags) & ~allowed) return -EI.EOPNOTSUPP;
		checkRange(msgPtr, MSGHDR_SIZE);
		const dv = view();
		const base = asU32(msgPtr);
		const namePtr = dv.getUint32(base, true);
		const nameLen = dv.getUint32(base + 4, true);
		const iovPtr = dv.getUint32(base + 8, true);
		const iovLen = dv.getInt32(base + 12, true);
		if (iovLen < 0 || iovLen > 1024) return -E.EINVAL;
		const gathered = gatherIov(iovPtr, iovLen);
		if (!gathered) return -E.EINVAL;
		if (namePtr) {
			const sa = readSockaddrIn(namePtr, nameLen);
			if (desc.peer) return -EI.EISCONN;
			if (!sa.port) return -E.EINVAL;
			if (desc.shutWR) return -E.EPIPE;
			return netCall('sendto', [desc.netFd, gathered.data, ipv4Text(sa.addr), sa.port]);
		}
		if (desc.shutWR) return -E.EPIPE;
		if (!desc.peer) return -EI.ENOTCONN;
		return netCall('send', [desc.netFd, gathered.data]);
	}

	function sysNinetRecvmsg(desc, msgPtr, flags) {
		if (asI32(flags) & ~(MSG_DONTWAIT | MSG_NOSIGNAL)) return -EI.EOPNOTSUPP;
		checkRange(msgPtr, MSGHDR_SIZE);
		const dv = view();
		const base = asU32(msgPtr);
		const namePtr = dv.getUint32(base, true);
		const nameCap = dv.getUint32(base + 4, true);
		const iovPtr = dv.getUint32(base + 8, true);
		const iovLen = dv.getInt32(base + 12, true);
		if (iovLen < 0 || iovLen > 1024) return -E.EINVAL;
		let total = 0;
		for (let i = 0; i < iovLen; i++) {
			const iovBase = asU32(iovPtr) + i * IOVEC_SIZE;
			total += Math.max(0, asI32(getU32(iovBase + 4)));
		}
		const record = netRecvRecord(desc, total, !!(asI32(flags) & MSG_DONTWAIT));
		const n = Number(record.n);
		if (!Number.isFinite(n) || n <= 0) return Number.isFinite(n) ? n : -E.EIO;
		const bytes = record.bytes ? Buffer.from(record.bytes) : Buffer.alloc(0);
		let copied = 0;
		for (let i = 0; i < iovLen && copied < bytes.length; i++) {
			const iovBase = asU32(iovPtr) + i * IOVEC_SIZE;
			const ptr = getU32(iovBase);
			const cap = Math.max(0, asI32(getU32(iovBase + 4)));
			if (cap === 0) continue;
			const take = Math.min(cap, bytes.length - copied);
			putBytes(ptr, bytes.subarray(copied, copied + take));
			copied += take;
		}
		if (namePtr && nameCap >= SOCKADDR_IN_SIZE && desc.sockType === SOCK_DGRAM) {
			const host = record.host ?? (desc.peer ? desc.peer.host : '');
			const port = Number(record.port ?? (desc.peer ? desc.peer.port : 0)) | 0;
			putBytes(namePtr, sockaddrIn(ipv4Value(host), port));
			dv.setUint32(base + 4, SOCKADDR_IN_SIZE, true);
		}
		// No ancillary data exists here, so msg_flags/msg_controllen stay 0.
		return copied;
	}


	/*
	 * A PTY pair joins two of the same byte queues crosswise, plus real
	 * per-pair termios/winsize state and a minimal line discipline.  There
	 * are no host fds, no host processes and no precomputed bytes: master
	 * writes become slave input (optionally echoed/canonical), slave writes
	 * become master input, and closes really change the fd refcounts.
	 */
	let ptySeq = 0;

	function appendQueue(queue, bytes) {
		if (pipeEndCount(queue, 'read') === 0) return -E.EPIPE;
		if (queue.data.length + bytes.length > PIPE_MAX) return -E.EAGAIN;
		queue.data = Buffer.concat([queue.data, bytes]);
		wakePipeReaders(queue);
		return bytes.length;
	}

	function ptyInput(tty, bytes) {
		const lflag = tty.termios.readUInt32LE(12);
		const echo = (lflag & PTY_ECHO) !== 0;
		const canonical = (lflag & PTY_ICANON) !== 0;
		const veof = tty.termios[17 + PTY_VEOF];
		let echoed = Buffer.alloc(0);
		let delivered = Buffer.alloc(0);
		for (const byte of bytes) {
			const one = Buffer.from([byte]);
			if (echo && byte !== veof) echoed = Buffer.concat([echoed, one]);
			if (!canonical) {
				delivered = Buffer.concat([delivered, one]);
				continue;
			}
			if (byte === veof) {
				delivered = Buffer.concat([delivered, tty.pending]);
				tty.pending = Buffer.alloc(0);
			} else {
				tty.pending = Buffer.concat([tty.pending, one]);
				if (byte === 10) {
					delivered = Buffer.concat([delivered, tty.pending]);
					tty.pending = Buffer.alloc(0);
				}
			}
		}
		if (echoed.length) {
			const n = appendQueue(tty.b2a, echoed);
			if (n < 0) return n;
		}
		if (delivered.length) return appendQueue(tty.a2b, delivered);
		return bytes.length; // canonical mode may buffer a partial line
	}

	function sysPtyPair(fdsPtr, flags) {
		checkRange(fdsPtr, 8);
		const fl = asI32(flags) & ~(openFlags.CLOEXEC | openFlags.NONBLOCK);
		if (fl !== 0) return -E.EINVAL;
		const cloexec = !!(asI32(flags) & openFlags.CLOEXEC);
		const nonblock = !!(asI32(flags) & openFlags.NONBLOCK);
		const a2b = newQueue(nonblock); // master input -> slave
		const b2a = newQueue(nonblock); // slave output -> master
		const winsize = Buffer.alloc(WINSIZE_SIZE);
		winsize.writeUInt16LE(24, 0);
		winsize.writeUInt16LE(80, 2);
		const tty = {
			id: ++ptySeq, termios: defaultTermios(), winsize,
			pending: Buffer.alloc(0), a2b, b2a,
		};
		const masterFd = vfs._alloc({
			kind: 'pty', tty, endpoint: 'master', rpipe: b2a, wpipe: a2b,
			refs: 1, cloexec, nonblock,
		});
		const slaveFd = vfs._alloc({
			kind: 'pty', tty, endpoint: 'slave', rpipe: a2b, wpipe: b2a,
			refs: 1, cloexec, nonblock,
		});
		view().setInt32(asU32(fdsPtr), masterFd, true);
		view().setInt32(asU32(fdsPtr) + 4, slaveFd, true);
		return 0;
	}

	function ptyWrite(fd, ptr, len) {
		const desc = vfs._get(fd);
		if (desc.kind !== 'pty') return pipeWrite(fd, ptr, len);
		if (len === 0) return 0;
		const bytes = getBytes(ptr, len);
		return desc.endpoint === 'master'
			? ptyInput(desc.tty, bytes)
			: appendQueue(desc.wpipe, bytes);
	}

	function pipeRead(fd, ptr, len) {
		const pipe = queueFor(fd, 'read');
		if (pipe.data.length === 0 && !pipe.nonblock) {
			// Give any children that can write this queue a chance to run
			// before reporting EAGAIN/EOF, exactly like a blocking read on a
			// real pipe/socket would wait for a writer.
			pump(() => pipe.data.length > 0 || pipeEndCount(pipe, 'write') === 0);
		}
		if (pipe.data.length === 0) {
			if (pipeEndCount(pipe, 'write') === 0) return 0; // real EOF
			if (pipe.nonblock) return -E.EAGAIN;
			if (proc.asyncify && !proc.blockedPipe) {
				// Suspend this guest until a writer writes or closes.  The
				// syscall import is Asyncify-instrumented, so unwinding here
				// saves the full guest stack and runProcess() can snapshot it.
				proc.ex.asyncify_start_unwind(proc.asyncBuf);
				proc.blockedPipe = pipe;
				return -E.EAGAIN; // ignored: the guest is unwinding
			}
			return -E.EAGAIN;
		}
		const n = Math.min(len, pipe.data.length);
		putBytes(ptr, pipe.data.subarray(0, n));
		pipe.data = pipe.data.subarray(n);
		return n;
	}

	function pipeWrite(fd, ptr, len) {
		const pipe = queueFor(fd, 'write');
		if (pipeEndCount(pipe, 'read') === 0) return -E.EPIPE;
		const bytes = getBytes(ptr, len);
		if (pipe.data.length + bytes.length > PIPE_MAX) return -E.EAGAIN;
		pipe.data = Buffer.concat([pipe.data, bytes]);
		wakePipeReaders(pipe);
		return bytes.length;
	}

	function closePipeFd(fd) {
		const desc = vfs._get(fd);
		if (desc.kind === 'ninet') {
			vfs.fds[asI32(fd)] = null;
			releaseNetFd(desc);
			return true;
		}
		if (desc.kind !== 'pipe' && desc.kind !== 'socket' && desc.kind !== 'pty' &&
			desc.kind !== 'inet') return false;
		vfs.fds[asI32(fd)] = null;
		if (desc.kind === 'inet') {
			// A port stays bound only while an fd references the socket;
			// dropping the last one also releases any blocked recvfrom and
			// removes the socket from the port namespace.
			retireInetSocket(desc.sock);
			return true;
		}
		if (desc.kind === 'pty') {
			// Both halves of the pair are duplex: dropping either fd can
			// make the peer's read queue reach real EOF.
			for (const queue of [desc.rpipe, desc.wpipe]) {
				if (pipeEndCount(queue, 'write') === 0) wakePipeReaders(queue);
			}
			return true;
		}
		const writeQueue = desc.kind === 'socket' ? desc.wpipe
			: (desc.endpoint === 'write' ? desc.pipe : null);
		if (writeQueue && pipeEndCount(writeQueue, 'write') === 0) wakePipeReaders(writeQueue);
		return true;
	}

	function readGuestString(ptr) {
		ptr = asU32(ptr);
		const len = byteLength();
		if (ptr >= len) throw new VfsError(E.EFAULT);
		const bytes = new Uint8Array(memory().buffer);
		let end = ptr;
		while (end < len && bytes[end] !== 0) end++;
		if (end >= len) throw new VfsError(E.EFAULT);
		return Buffer.from(bytes.subarray(ptr, end)).toString('utf8');
	}

	/** A NULL-terminated char *[] from guest memory (argv/envp for execve). */
	function readPtrArray(ptr, limit = 256) {
		const base = asU32(ptr);
		const out = [];
		for (let i = 0; i < limit; i++) {
			const value = getU32(base + i * 4);
			if (value === 0) break;
			out.push(readGuestString(value));
		}
		return out;
	}

	/* ---- opt-in host spawn bridge ------------------------------------- */

	/*
	 * Guest ABI: syscall(1000, jsonPtr, jsonLen, outPtr, outCap).
	 * JSON: { argv: string[], cwd?: guestPath, env?: object, timeoutMs?: int }
	 * Returns the byte count needed in outPtr (>= 0), with the first four
	 * bytes holding the child's exit status (little-endian i32) and the rest
	 * holding its stdout.  Host stderr is forwarded directly.  With
	 * outCap === 0 this only reports the required size.
	 *
	 * This is the V1-V3 escape hatch from docs/wasm-linux-generic-design.md
	 * §5: the native process sees the guest root as its own filesystem, so all
	 * files it writes land in the exported guest tree.  It is NOT V4.
	 */
	function sysHostExec(jsonPtr, jsonLen, outPtr, outCap) {
		if (!hostExec || hostExec.enabled !== true) return -E.ENOSYS;
		let req;
		try {
			req = JSON.parse(getBytes(jsonPtr, jsonLen).toString('utf8'));
		} catch {
			return -E.EINVAL;
		}
		const rawArgv = Array.isArray(req.argv) ? req.argv.map((x) => String(x)) : [];
		if (rawArgv.length === 0) return -E.EINVAL;
		const allow = Array.isArray(hostExec.allow) ? hostExec.allow : [];
		if (!allow.includes(rawArgv[0]) && !allow.includes(path.basename(rawArgv[0]))) {
			if (DEBUG) console.error(`[linux-host] host exec denied: ${rawArgv[0]}`);
			return -E.EACCES;
		}
		// Guest-absolute argv entries are paths into the exported root.  Map
		// them (and cwd/env above) so the native child reads/writes the same
		// tree the wasm guest sees; option strings starting with '-' pass
		// through untouched.
		const argv = rawArgv.map((x) => {
			if (!x.startsWith('/')) return x;
			try {
				return vfs.resolve(-100, x).hostPath;
			} catch {
				return x;
			}
		});
		let hostCwd;
		try {
			hostCwd = vfs.resolve(-100, req.cwd ?? '/').hostPath;
		} catch {
			return -E.EACCES;
		}
		const env = { ...process.env };
		// Only path-valued variables are translated; PATH itself must stay a
		// host search path or the native child cannot find git/make/clang.
		const pathKeys = new Set([
			'HOME', 'TMPDIR', 'TEMP', 'TMP', 'PWD',
			'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_GLOBAL',
		]);
		for (const [key, value] of Object.entries(req.env ?? {})) {
			const str = String(value);
			if (pathKeys.has(key) && str.startsWith('/')) {
				try {
					env[key] = vfs.resolve(-100, str).hostPath;
					continue;
				} catch {
					// fall through: keep the literal value
				}
			}
			env[key] = str;
		}
		const res = spawnSync(argv[0], argv.slice(1), {
			cwd: hostCwd,
			env,
			encoding: 'buffer',
			timeout: Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 0,
			maxBuffer: 128 * 1024 * 1024,
		});
		if (res.error) {
			if (DEBUG) console.error(`[linux-host] host exec failed: ${res.error.message}`);
			return -E.EIO;
		}
		// Report paths in guest terms, not as host temp directories.
		const scrub = (buf) => {
			if (!buf?.length) return Buffer.alloc(0);
			return Buffer.from(
				buf.toString('utf8')
					.split(`${vfs.root}/`)
					.join('/')
					.split(vfs.root)
					.join('/')
			);
		};
		const stderr = scrub(res.stderr);
		if (stderr.length) process.stderr.write(stderr);
		const stdout = scrub(res.stdout);
		const status = res.status ?? 128 + (res.signal ? 1 : 0);
		const need = 4 + stdout.length;
		if (outCap >= need && outCap > 0) {
			view().setInt32(asU32(outPtr), status, true);
			putBytes(asU32(outPtr) + 4, stdout);
		}
		return need;
	}

	/* ---- struct kstat (104 B, musl wasm32 kstat.h) --------------------- */

	function writeKstat(ptr, st) {
		checkRange(ptr, KSTAT_SIZE);
		const dv = view();
		const p = asU32(ptr);
		dv.setBigUint64(p + 0, BigInt.asUintN(64, st.dev), true);
		dv.setBigUint64(p + 8, BigInt.asUintN(64, st.ino), true);
		dv.setUint32(p + 16, st.mode >>> 0, true);
		dv.setUint32(p + 20, st.nlink >>> 0, true);
		dv.setUint32(p + 24, st.uid >>> 0, true);
		dv.setUint32(p + 28, st.gid >>> 0, true);
		dv.setBigUint64(p + 32, BigInt.asUintN(64, st.rdev), true);
		dv.setBigUint64(p + 40, 0n, true); // __pad
		dv.setBigInt64(p + 48, BigInt.asIntN(64, st.size), true);
		dv.setInt32(p + 56, st.blksize | 0, true);
		dv.setInt32(p + 60, 0, true); // __pad2
		dv.setBigInt64(p + 64, BigInt.asIntN(64, st.blocks), true);
		dv.setInt32(p + 72, st.atimeSec | 0, true);
		dv.setInt32(p + 76, st.atimeNsec | 0, true);
		dv.setInt32(p + 80, st.mtimeSec | 0, true);
		dv.setInt32(p + 84, st.mtimeNsec | 0, true);
		dv.setInt32(p + 88, st.ctimeSec | 0, true);
		dv.setInt32(p + 92, st.ctimeNsec | 0, true);
		dv.setUint32(p + 96, 0, true);
		dv.setUint32(p + 100, 0, true);
	}

	/* ---- basic syscalls ------------------------------------------------ */

	function sysWrite(fd, ptr, len) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		const kind = vfs._get(fd).kind;
		if (kind === 'ninet') {
			// write(2) on a connected socket: the bridge's send path, and
			// ENOTCONN for an unconnected datagram socket, exactly like Linux.
			return netSendFrom(vfs._get(fd), ptr, len, 0, 0);
		}
		if (kind === 'inet') return inetWrite(fd, ptr, len);
		if (kind === 'icmp') {
			const desc = vfs._get(fd);
			if (!desc.peer) return -EI.ENOTCONN; // raw socket: no default peer
			return icmpSendFrom(desc, ptr, len, 0, 0);
		}
		if (kind === 'pty') return ptyWrite(fd, ptr, len);
		if (kind === 'pipe' || kind === 'socket') return pipeWrite(fd, ptr, len);
		return vfs.write(asI32(fd), getBytes(ptr, len));
	}

	function sysRead(fd, ptr, len) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		checkRange(ptr, len);
		if (len === 0) return 0;
		const kind = vfs._get(fd).kind;
		if (kind === 'ninet') {
			const desc = vfs._get(fd);
			if (desc.shutRD) return 0;
			return netRecvInto(desc, ptr, len, 0, 0, false);
		}
		if (kind === 'inet') return inetRead(fd, ptr, len);
		if (kind === 'icmp') return icmpRecvInto(vfs._get(fd), ptr, len, 0, 0, false);
		if (isPipeFd(fd)) return pipeRead(fd, ptr, len);
		if (proc.signalResumeRead && asI32(fd) === 0 && kind === 'std') {
			proc.signalResumeRead = false;
			putBytes(ptr, Buffer.from('\n'));
			return 1;
		}
		const buf = Buffer.allocUnsafe(len);
		const n = vfs.read(asI32(fd), buf);
		if (n > 0) putBytes(ptr, buf.subarray(0, n));
		return n;
	}

	function sysWritev(fd, iovPtr, count) {
		count = asI32(count);
		if (count < 0 || count > 1024) return -E.EINVAL;
		let total = 0;
		for (let i = 0; i < count; i++) {
			const base = asU32(iovPtr) + i * IOVEC_SIZE;
			const bufPtr = getU32(base);
			const bufLen = asI32(getU32(base + 4));
			if (bufLen < 0) return total > 0 ? total : -E.EINVAL;
			if (bufLen === 0) continue;
			let n;
			try {
				const kind = vfs._get(fd).kind;
				n = kind === 'ninet' ? netSendFrom(vfs._get(fd), bufPtr, bufLen, 0, 0)
					: kind === 'inet' ? inetWrite(fd, bufPtr, bufLen)
						: kind === 'icmp' ? (vfs._get(fd).peer
							? icmpSendFrom(vfs._get(fd), bufPtr, bufLen, 0, 0)
							: -EI.ENOTCONN)
							: kind === 'pty' ? ptyWrite(fd, bufPtr, bufLen)
								: isPipeFd(fd) ? pipeWrite(fd, bufPtr, bufLen)
									: vfs.write(asI32(fd), getBytes(bufPtr, bufLen));
				if (n < 0) throw new VfsError(-n);
			} catch (err) {
				if (total > 0) return total;
				throw err;
			}
			total += n;
			if (n < bufLen) break;
		}
		return total;
	}

	function sysReadv(fd, iovPtr, count) {
		count = asI32(count);
		if (count < 0 || count > 1024) return -E.EINVAL;
		let total = 0;
		for (let i = 0; i < count; i++) {
			const base = asU32(iovPtr) + i * IOVEC_SIZE;
			const bufPtr = getU32(base);
			const bufLen = asI32(getU32(base + 4));
			if (bufLen < 0) return total > 0 ? total : -E.EINVAL;
			if (bufLen === 0) continue;
			checkRange(bufPtr, bufLen);
			const buf = (isPipeFd(fd) || vfs._get(fd).kind === 'icmp') ? null
				: Buffer.allocUnsafe(bufLen);
			let n;
			try {
				if (vfs._get(fd).kind === 'ninet') {
					n = netRecvInto(vfs._get(fd), bufPtr, bufLen, 0, 0, false);
				} else if (vfs._get(fd).kind === 'inet') {
					n = inetRead(fd, bufPtr, bufLen);
				} else if (vfs._get(fd).kind === 'icmp') {
					n = icmpRecvInto(vfs._get(fd), bufPtr, bufLen, 0, 0, false);
				} else if (isPipeFd(fd)) {
					n = pipeRead(fd, bufPtr, bufLen);
				} else {
					n = vfs.read(asI32(fd), buf);
				}
				if (n < 0) throw new VfsError(-n);
			} catch (err) {
				// A partial read must not turn a TTY interrupt into success:
				// the signal has to reach syscall()'s delivery path.
				if (total > 0 && err?.signal === undefined) return total;
				throw err;
			}
			if (buf && n > 0) putBytes(bufPtr, buf.subarray(0, n));
			total += n;
			if (n < bufLen) break;
		}
		return total;
	}

	/* ---- advisory locks ------------------------------------------------ */

	/*
	 * apk-tools opens lib/apk/db/lock and takes flock(LOCK_EX|LOCK_NB) before
	 * writing the installed database.  A wasm guest has no kernel lock table,
	 * and a Node host runs one guest at a time, so the honest emulation is a
	 * per-host-process map keyed by host path: two guest fds in this process
	 * conflict, a closed fd releases its claim, and LOCK_NB reports the
	 * conflict instead of blocking forever.  Cross-process exclusion is not
	 * provided; run one host per root.
	 */
	function sysFlock(fd, op) {
		fd = asI32(fd);
		op = asI32(op);
		const desc = vfs._get(fd);
		const key = desc.hostPath ?? `guest-fd:${fd}`;
		const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
		if (op & LOCK_UN) {
			if (flockOwners.get(key) === fd) flockOwners.delete(key);
			return 0;
		}
		if ((op & (LOCK_SH | LOCK_EX)) === 0) return -E.EINVAL;
		const owner = flockOwners.get(key);
		if (owner !== undefined && owner !== fd) {
			return op & LOCK_NB ? -E.EAGAIN : 0;
		}
		flockOwners.set(key, fd);
		return 0;
	}

	function sysClose(fd) {
		fd = asI32(fd);
		if (closePipeFd(fd)) return 0;
		let key = `guest-fd:${fd}`;
		try {
			key = vfs._get(fd).hostPath ?? key;
		} catch {
			/* invalid fd: vfs.close() below returns the real EBADF */
		}
		if (flockOwners.get(key) === fd) flockOwners.delete(key);
		return vfs.close(fd);
	}

	/* ---- lseek: musl wasm32 uses SYS__llseek --------------------------- */

	function sysLlseek(fd, high, low, resultPtr, whence) {
		if (isPipeFd(fd) || vfs._get(fd).kind === 'icmp') return -E.ESPIPE;
		const offset = (BigInt(asI32(high)) << 32n) | BigInt(asU32(low));
		const next = vfs.llseek(asI32(fd), offset, asI32(whence));
		checkRange(resultPtr, 8);
		view().setBigInt64(asU32(resultPtr), next, true);
		return 0;
	}

	/* ---- stat ---------------------------------------------------------- */

	function sysFstat(fd, statPtr) {
		let kstat;
		const kind = vfs._get(fd).kind;
		if (kind === 'ninet') {
			// A socket fd has no meaningful size; SS_FDINFO-style consumers
			// only care that it is S_IFSOCK and not pollable as a regular file.
			kstat = { ...vfs._syntheticStdKstat(), mode: 0o140000, size: 0n };
		} else if (kind === 'inet') {
			const sk = vfs._get(fd).sock;
			kstat = {
				...vfs._syntheticStdKstat(),
				mode: 0o140000,
				size: BigInt(sk.bytes),
			};
		} else if (kind === 'icmp') {
			// Raw socket: S_IFSOCK, size = bytes waiting in the reply queue.
			kstat = {
				...vfs._syntheticStdKstat(),
				mode: 0o140000,
				size: BigInt(vfs._get(fd).bytes),
			};
		} else if (isPipeFd(fd)) {
			const desc = vfs._get(fd);
			const queue = desc.kind === 'pipe' ? desc.pipe : desc.rpipe;
			kstat = {
				...vfs._syntheticStdKstat(),
				mode: desc.kind === 'socket' ? 0o140000
					: (desc.kind === 'pty' ? 0o020000 : 0o10000),
				size: BigInt(queue.data.length),
			};
		} else {
			kstat = vfs.fstat(asI32(fd));
		}
		writeKstat(statPtr, kstat);
		return 0;
	}

	function sysFstatat(dirfd, pathPtr, statPtr, flags) {
		const kstat = vfs.statAt(asI32(dirfd), readGuestString(pathPtr), asI32(flags));
		writeKstat(statPtr, kstat);
		return 0;
	}

	/* ---- directories --------------------------------------------------- */

	function encodeDirent(entry) {
		let name = Buffer.from(entry.name, 'utf8');
		if (name.length > 255) name = name.subarray(0, 255);
		const reclen = (19 + name.length + 1 + 7) & ~7;
		const record = Buffer.alloc(reclen);
		record.writeBigUInt64LE(BigInt.asUintN(64, entry.ino), 0);
		record.writeBigInt64LE(BigInt.asIntN(64, entry.d_off), 8);
		record.writeUInt16LE(reclen, 16);
		record.writeUInt8(entry.d_type & 0xff, 18);
		name.copy(record, 19);
		return record;
	}

	function sysGetdents64(fd, ptr, len) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		checkRange(ptr, len);
		const { data, count, eof } = vfs.getdents(asI32(fd), len, encodeDirent);
		if (count === 0) return eof ? 0 : -E.EINVAL;
		putBytes(ptr, data);
		return data.length;
	}

	/* ---- cwd ----------------------------------------------------------- */

	function sysGetcwd(ptr, size) {
		size = asI32(size);
		if (size <= 0) return -E.EINVAL;
		const bytes = Buffer.from(vfs.getcwd() + '\0');
		if (bytes.length > size) return -E.ERANGE;
		putBytes(ptr, bytes);
		return bytes.length;
	}

	/* ---- time ---------------------------------------------------------- */

	function sysClockGettime64(clk, ptr) {
		checkRange(ptr, TIMESPEC64_SIZE);
		const [sec, nsec] = clockNow(asI32(clk));
		const dv = view();
		dv.setBigInt64(asU32(ptr), BigInt.asIntN(64, sec), true);
		dv.setBigInt64(asU32(ptr) + 8, BigInt.asIntN(64, nsec), true);
		return 0;
	}

	function sysClockGettime32(clk, ptr) {
		checkRange(ptr, TIMESPEC32_SIZE);
		const [sec, nsec] = clockNow(asI32(clk));
		const dv = view();
		dv.setInt32(asU32(ptr), Number(sec) | 0, true);
		dv.setInt32(asU32(ptr) + 4, Number(nsec) | 0, true);
		return 0;
	}

	function sysGettimeofday(ptr) {
		checkRange(ptr, TIMEVAL_SIZE);
		const ms = Date.now();
		const dv = view();
		dv.setBigInt64(asU32(ptr), BigInt(Math.floor(ms / 1000)), true);
		dv.setBigInt64(asU32(ptr) + 8, BigInt((ms % 1000) * 1000), true);
		return 0;
	}

	/* ---- per-process ITIMER_REAL (setitimer/getitimer/alarm) -------------
	 *
	 * ITIMER_REAL is the only interval timer this host can back: it is wall
	 * clock, and everything a handler needs (a signal) already exists here.
	 * ITIMER_VIRTUAL/ITIMER_PROF would need per-process CPU accounting, which
	 * this cooperative single-threaded host does not have, so they are
	 * refused with the reason instead of being faked.
	 *
	 * An expiry becomes a real SIGALRM: it is delivered through the same
	 * sysSignalSend()/deliverSignal() path as kill(2) and ^C -- a handler runs
	 * synchronously at the syscall boundary and a blocked SIGALRM stays
	 * pending in proc.pendingSignals until rt_sigprocmask unblocks it.  There
	 * is no second delivery mechanism.
	 *
	 * POSIX semantics honoured here:
	 *   - it_value = 0 disarms; it_interval = 0 is a one-shot;
	 *   - a repeating timer re-arms from the expiry, not from the moment the
	 *     host noticed, and missed expirations coalesce into one pending
	 *     SIGALRM (standard signals are not queued);
	 *   - setitimer(2) reports the *previous* setting through old_value, and
	 *     alarm(2) reports the seconds that were left on the previous alarm;
	 *   - fork(2) leaves the child disarmed, execve(2) disarms, exit(2) is
	 *     irrelevant (the process is gone).
	 * musl implements alarm(2) as setitimer(ITIMER_REAL) with it_interval = 0,
	 * so syscall 103 is the whole surface; asm-generic has no __NR_alarm.
	 */
	const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

	function timerOf(p) {
		const target = p || proc;
		if (!target) return null;
		if (!target.itimerReal) {
			target.itimerReal = {
				deadline: 0, // Date.now() ms of the next expiry; 0 = disarmed
				interval: 0, // repeat period in ms; 0 = one-shot
				expiries: 0, // how many times this timer really expired
			};
		}
		return target.itimerReal;
	}

	function timerRemainingMs(p) {
		const t = p ? p.itimerReal : null;
		if (!t || !t.deadline) return 0;
		return Math.max(0, t.deadline - Date.now());
	}

	/** Arm (valueMs > 0) or disarm, returning the previous remaining ms. */
	function timerSet(p, valueMs, intervalMs) {
		const target = p || proc;
		const t = timerOf(target);
		if (!t) return 0;
		const previous = timerRemainingMs(target);
		const value = Number.isFinite(valueMs) ? Math.max(0, Math.round(valueMs)) : 0;
		const interval = Number.isFinite(intervalMs)
			? Math.max(0, Math.round(intervalMs)) : 0;
		if (!(value > 0)) {
			t.deadline = 0;
			t.interval = 0;
			return previous;
		}
		t.deadline = Date.now() + Math.min(value, MAX_TIMER_MS);
		t.interval = Math.min(interval, MAX_TIMER_MS);
		return previous;
	}

	function timerDisarm(p) {
		const t = p && p.itimerReal;
		if (!t) return false;
		t.deadline = 0;
		t.interval = 0;
		return true;
	}

	/** 0 for ITIMER_REAL, else a negative errno with the honest reason. */
	function timerWhich(raw) {
		const which = asI32(raw);
		if (which === 0) return 0;
		if (which === 1 || which === 2) return -E.ENOSYS; // no guest CPU clock
		return -E.EINVAL;
	}

	/** struct itimerval -> { intervalMs, valueMs } (no allocation, like the
	 *  rest of this host: the values are read straight into Numbers). */
	function readItimervalMs(ptr) {
		checkRange(ptr, ITIMERVAL_SIZE);
		const dv = view();
		const field = (off) => dv.getInt32(asU32(ptr) + off, true);
		return {
			intervalMs: field(0) * 1000 + field(4) / 1000,
			valueMs: field(8) * 1000 + field(12) / 1000,
		};
	}

	function writeTimevalMs(ptr, off, ms) {
		const dv = view();
		const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
		dv.setInt32(asU32(ptr) + off, Math.floor(total / 1000) | 0, true);
		dv.setInt32(asU32(ptr) + off + 4, (total % 1000) * 1000, true);
	}

	function writeItimervalMs(ptr, intervalMs, remainingMs) {
		checkRange(ptr, ITIMERVAL_SIZE);
		writeTimevalMs(ptr, 0, intervalMs);
		writeTimevalMs(ptr, 8, remainingMs);
	}

	function sysSetitimer(which, newPtr, oldPtr) {
		const bad = timerWhich(which);
		if (bad < 0) return bad;
		if (asU32(newPtr) === 0) return -E.EFAULT;
		const next = readItimervalMs(newPtr);
		if (asU32(oldPtr) !== 0) checkRange(oldPtr, ITIMERVAL_SIZE);
		const previous = proc.itimerReal;
		const previousInterval = previous ? previous.interval : 0;
		const previousRemaining = timerRemainingMs(proc);
		timerSet(proc, next.valueMs, next.intervalMs);
		if (asU32(oldPtr) !== 0) {
			writeItimervalMs(oldPtr, previousInterval, previousRemaining);
		}
		return 0;
	}

	function sysGetitimer(which, curPtr) {
		const bad = timerWhich(which);
		if (bad < 0) return bad;
		const timer = proc.itimerReal;
		writeItimervalMs(
			curPtr,
			timer ? timer.interval : 0,
			timerRemainingMs(proc)
		);
		return 0;
	}

	/**
	 * Turn every due ITIMER_REAL into a pending SIGALRM and say how many of
	 * them belong to the *running* process.  Called at the syscall boundary
	 * (syscallImpl) -- the same place ^C is taken.  A timer owned by another
	 * process can only be delivered when that process is the running one, so
	 * it is left pending instead of being called into from here.
	 */
	function fireDueTimers() {
		if (!host || !host.processes || host.processes.size === 0) return 0;
		const now = Date.now();
		let mine = 0;
		for (const p of host.processes.values()) {
			const t = p.itimerReal;
			if (!t || !t.deadline || now < t.deadline) continue;
			if (p.state === 'done' || p.state === 'replaced' || p.exitCode !== null) {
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
			if (p === proc) {
				if (sysSignalSend(SIGALRM, proc.pid, 0) === 0) mine += 1;
			} else {
				p.pendingSignals.add(SIGALRM);
			}
		}
		return mine;
	}

	/* ---- uname / ids / limits ------------------------------------------ */

	function sysUname(ptr) {
		checkRange(ptr, UTSNAME_SIZE);
		const buf = Buffer.alloc(UTSNAME_SIZE);
		const fields = ['Linux', 'wasm-linux', KERNEL_VERSION, '#1 SMP wasm-linux', 'wasm32', ''];
		fields.forEach((field, index) => buf.write(field, index * 65, 64, 'utf8'));
		putBytes(ptr, buf);
		return 0;
	}

	/*
	 * sysinfo(2): musl's `struct sysinfo` is ILP32 on wasm32 (312 bytes).
	 * BusyBox free/uptime/ps call this directly, so it must agree with the
	 * /proc files above.
	 */
	function sysSysinfo(ptr) {
		checkRange(ptr, SYSINFO_SIZE);
		const info = procfs.info();
		const dv = view();
		const u32 = (off, value) => dv.setUint32(asU32(ptr) + off, value >>> 0, true);
		u32(0, Math.floor(info.uptimeSec));
		for (let i = 0; i < 3; i++) {
			u32(4 + i * 4, Math.floor(info.loads[i] * 65536));
		}
		u32(16, info.totalBytes);
		u32(20, info.freeBytes);
		u32(24, 0); // sharedram
		u32(28, 0); // bufferram
		u32(32, 0); // totalswap
		u32(36, 0); // freeswap
		dv.setUint16(asU32(ptr) + 40, info.procs & 0xffff, true);
		dv.setUint16(asU32(ptr) + 42, 0, true); // pad
		u32(44, 0); // totalhigh
		u32(48, 0); // freehigh
		u32(52, 1); // mem_unit: bytes
		return 0;
	}

	/*
	 * syslog(2) / klogctl(3) for `dmesg`.  musl wasm32 defines SYS_syslog as
	 * 116 (bits/syscall.h and asm-generic/unistd.h agree; 103 is setitimer),
	 * so the guest reaches these handlers through nr 116.  Only the actions
	 * this host can honestly back are implemented; console control and live
	 * dump return ENOSYS, bad types return EINVAL.
	 */
	function klogRead(bufPtr, len) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		const data = Buffer.from(klog.text, 'utf8');
		const n = Math.min(data.length, len);
		if (n === 0) return 0;
		if (asU32(bufPtr) === 0) return -E.EFAULT; // NULL buffer, non-zero size
		putBytes(bufPtr, data.subarray(0, n));
		return n;
	}

	function sysSyslog(type, bufPtr, len) {
		type = asI32(type);
		len = asI32(len);
		switch (type) {
		case 0: // SYSLOG_ACTION_CLOSE
			return 0;
		case 1: // SYSLOG_ACTION_OPEN: needs a kernel console this host lacks
			return -E.EPERM;
		case 2: // SYSLOG_ACTION_READ: non-destructive; empty is EAGAIN
			if (klogBytes() === 0) return -E.EAGAIN;
			return klogRead(bufPtr, len);
		case 3: // SYSLOG_ACTION_READ_ALL
			return klogRead(bufPtr, len);
		case 4: { // SYSLOG_ACTION_READ_CLEAR
			const n = klogRead(bufPtr, len);
			if (n >= 0) klog.text = '';
			return n;
		}
		case 5: // SYSLOG_ACTION_CLEAR
			klog.text = '';
			return 0;
		case 6: // SYSLOG_ACTION_CONSOLE_OFF
		case 7: // SYSLOG_ACTION_CONSOLE_ON
			return -E.ENOSYS; // no console device is modeled
		case 8: { // SYSLOG_ACTION_CONSOLE_LEVEL
			const level = asI32(len);
			if (level < 1 || level > 8) return -E.EINVAL;
			return -E.ENOSYS;
		}
		case 9: // SYSLOG_ACTION_SIZE_UNREAD (no per-reader cursor here)
		case 10: // SYSLOG_ACTION_SIZE_BUFFER
			return klogBytes();
		case 11: // SYSLOG_ACTION_DUMP
			return -E.ENOSYS;
		default:
			return -E.EINVAL;
		}
	}

	function sysGetrandom(ptr, len, flags) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		checkRange(ptr, len);
		if (len === 0) return 0;
		putBytes(ptr, crypto.randomBytes(len));
		return len;
	}

	const INFINITY64 = 0xffffffffffffffffn;
	const RLIMITS = new Map([
		[0, INFINITY64], // CPU
		[1, INFINITY64], // FSIZE
		[2, 8n * 1024n * 1024n], // DATA
		[3, 8n * 1024n * 1024n], // STACK
		[4, INFINITY64], // CORE
		[5, INFINITY64], // RSS
		[6, 1024n], // NPROC
		[7, 1024n], // NOFILE
		[8, 64n * 1024n], // MEMLOCK
		[9, 8n * 1024n * 1024n], // AS
	]);

	function sysPrlimit64(pid, resource, newPtr, oldPtr) {
		if (newPtr !== 0 && newPtr !== null) {
			// Accept and ignore: the host has no per-guest rlimit accounting.
		}
		if (!oldPtr) return 0;
		checkRange(oldPtr, RLIMIT64_SIZE);
		const limit = RLIMITS.get(asI32(resource)) ?? INFINITY64;
		const dv = view();
		dv.setBigUint64(asU32(oldPtr), limit, true);
		dv.setBigUint64(asU32(oldPtr) + 8, limit, true);
		return 0;
	}

	/* ---- ioctl / fcntl -------------------------------------------------- */

	function isTtyHostFd(hostFd) {
		if (hostFd === 0) return process.stdin.isTTY === true;
		if (hostFd === 1) return process.stdout.isTTY === true;
		if (hostFd === 2) return process.stderr.isTTY === true;
		return false;
	}

	/*
	 * Honest readiness / FIONREAD state for the fd kinds the VFS actually
	 * owns.  `null` means "cannot determine" -- callers must report no
	 * readiness (never invent the events the guest asked for).  Unknown or
	 * invalid fds throw EBADF via vfs._get(), as they do for read/write.
	 */
	function fdAvailableBytes(fd) {
		const desc = vfs._get(asI32(fd));
		if (desc.kind === 'pipe') {
			return desc.endpoint === 'read' ? desc.pipe.data.length : 0;
		}
		if (desc.kind === 'socket' || desc.kind === 'pty') return desc.rpipe.data.length;
		if (desc.kind === 'inet') return desc.sock.shutRD ? 0 : desc.sock.bytes;
		if (desc.kind === 'icmp') return desc.shutRD ? 0 : desc.bytes;
		// The bridge owns the receive queue, so an exact count is unknowable
		// without a round trip; poll(2) asks the bridge instead of guessing.
		if (desc.kind === 'ninet') return null;
		if (desc.kind === 'dev') {
			// /dev/urandom always has bytes to give and /dev/null is defined to
			// read EOF immediately; both are therefore always poll-readable.
			// The exact count is meaningless for a character device, so report
			// the smallest positive "at least one read can make progress".
			return (desc.flags & 0o3) === 0o1 ? 0 : 1; // O_WRONLY: not readable
		}
		if (desc.kind === 'std') {
			if (desc.hostFd !== 0) return null; // stdout/stderr: write-only here
			/*
			 * Node has no portable non-blocking "bytes waiting" query on
			 * stdin.  A browser shim can, however, own a SAB-backed stdin and
			 * expose an exact count; without that hook poll(2) must stay
			 * pessimistic (readiness would make read(2) block on an empty
			 * stdin), while with it a full-screen app can see a key that has
			 * already reached the SAB.
			 */
			if (typeof fs.fdAvailableBytesSync === 'function') {
				try {
					const available = fs.fdAvailableBytesSync(desc.hostFd);
					if (typeof available === 'number' && available >= 0) return available;
				} catch {
					// An unreadiness probe must never break poll(2).
				}
			}
			return null;
		}
		if (desc.kind !== 'file') return null; // dirs, O_PATH handles
		const acc = desc.flags & 0o3; // openFlags.ACCMODE (guest O_RDONLY/WRONLY/RDWR)
		if (acc === 0o1) return 0; // O_WRONLY: no bytes can be read
		try {
			const size = fs.fstatSync(desc.hostFd, { bigint: true }).size;
			const left = size - BigInt(desc.position);
			if (left <= 0n) return 0;
			return Number(left > BigInt(0x7fffffff) ? 0x7fffffff : left);
		} catch {
			return null;
		}
	}

	function fdWritable(fd) {
		const desc = vfs._get(asI32(fd));
		if (desc.kind === 'pipe') {
			return desc.endpoint === 'write' && pipeEndCount(desc.pipe, 'read') > 0;
		}
		if (desc.kind === 'socket' || desc.kind === 'pty') {
			return pipeEndCount(desc.wpipe, 'read') > 0;
		}
		if (desc.kind === 'inet') return !desc.sock.shutWR;
		if (desc.kind === 'icmp') return !desc.shutWR;
		if (desc.kind === 'ninet') return !desc.shutWR;
		if (desc.kind === 'dev') return (desc.flags & 0o3) !== 0o0; // readable-only fd
		if (desc.kind === 'std') return desc.hostFd === 1 || desc.hostFd === 2;
		// Regular files are always poll-writable (as on Linux); directory and
		// O_PATH handles have no determined write readiness.
		return desc.kind === 'file';
	}

	function defaultTermios() {
		const buf = Buffer.alloc(TERMIOS_SIZE);
		buf.writeUInt32LE(0o400 | 0o2000, 0); // iflag: ICRNL|IXON
		buf.writeUInt32LE(0o1 | 0o4, 4); // oflag: OPOST|ONLCR
		buf.writeUInt32LE(0o60 | 0o200, 8); // cflag: CS8|CREAD
		buf.writeUInt32LE(0o1 | 0o2 | 0o10 | 0o20 | 0o40 | 0o1000 | 0o4000, 12);
		buf[17 + 0] = 3; // c_cc[VINTR] (VINTR == 0, Ctrl+C)
		buf[17 + 4] = 4; // c_cc[VEOF] (VEOF == 4, Ctrl+D)
		buf[17 + 6] = 1; // c_cc[VMIN]
		buf.writeUInt32LE(15, 52); // ispeed: B38400
		buf.writeUInt32LE(15, 56); // ospeed: B38400
		return buf;
	}

	function ioctlWinsize() {
		const buf = Buffer.alloc(WINSIZE_SIZE);
		const cols = Number(process.stdout.columns) || 80;
		const rows = Number(process.stdout.rows) || 24;
		buf.writeUInt16LE(rows, 0);
		buf.writeUInt16LE(cols, 2);
		return buf;
	}

	/* ---- virtual loopback interface (AF_INET ioctls) -------------------- */

	function putI32(ptr, value) {
		const buf = Buffer.alloc(4);
		buf.writeInt32LE(value | 0, 0);
		putBytes(ptr, buf);
	}

	/** Read the NUL-terminated ifr_name the guest wrote (max IFNAMSIZ). */
	function ifNameAt(ptr) {
		const raw = getBytes(ptr, IFNAMSIZ);
		const end = raw.indexOf(0);
		return raw.toString('latin1', 0, end < 0 ? raw.length : end);
	}

	/*
	 * SIOCGIFCONF + the per-interface SIOCGIF* requests, answered from the
	 * one interface this host really has: `lo`.  A name that is not `lo` is
	 * -ENODEV (Linux's errno for an absent device), an unknown request stays
	 * -ENOTTY, and attribute *writes* (SIOCSIFFLAGS, SIOCSIFADDR, ...) are
	 * not modelled at all, so they fall through to -ENOTTY instead of
	 * pretending the kernel accepted a change.  Only inet/ninet socket fds
	 * reach this function.
	 */
	function sysIfIoctl(request, ptr) {
		const base = asU32(ptr);
		if (request === SIOCGIFCONF) {
			// struct ifconf { int ifc_len; char *ifc_buf; } (8 B on wasm32)
			if (!base) return -E.EFAULT;
			const cap = getI32(base);
			if (cap < 0) return -E.EINVAL;
			let used = 0;
			if (cap >= IFREQ_SIZE) {
				const bufPtr = getU32(base + 4);
				if (!bufPtr) return -E.EFAULT;
				checkRange(bufPtr, IFREQ_SIZE);
				const req = Buffer.alloc(IFREQ_SIZE);
				req.write(LO_IFNAME, 0, 'latin1');
				sockaddrIn(IN_ADDR_LOOPBACK, 0).copy(req, IFNAMSIZ);
				putBytes(bufPtr, req);
				used = IFREQ_SIZE;
			}
			// Kernel semantics: ifc_len becomes the number of bytes written.
			putI32(base, used);
			return 0;
		}
		if (!base) return -E.EFAULT;
		if (ifNameAt(base) !== LO_IFNAME) return -E.ENODEV;
		const union = base + IFNAMSIZ;
		switch (request) {
			case SIOCGIFFLAGS: {
				const buf = Buffer.alloc(2);
				buf.writeInt16LE(LO_IFACE_FLAGS, 0);
				putBytes(union, buf);
				return 0;
			}
			case SIOCGIFADDR:
			case SIOCGIFDSTADDR:
				// lo is not point-to-point; Linux reports the local address
				// for SIOCGIFDSTADDR too.
				putBytes(union, sockaddrIn(IN_ADDR_LOOPBACK, 0));
				return 0;
			case SIOCGIFBRDADDR:
				// No broadcast address on loopback: 0.0.0.0, like Linux.
				putBytes(union, sockaddrIn(IN_ADDR_ANY, 0));
				return 0;
			case SIOCGIFNETMASK:
				putBytes(union, sockaddrIn(LO_NETMASK, 0));
				return 0;
			case SIOCGIFHWADDR: {
				const sa = Buffer.alloc(SOCKADDR_IN_SIZE);
				sa.writeUInt16LE(ARPHRD_LOOPBACK, 0); // sa_data stays all-zero
				putBytes(union, sa);
				return 0;
			}
			case SIOCGIFMETRIC:
				// Linux reports 0; ifconfig prints max(metric, 1).
				putI32(union, 0);
				return 0;
			case SIOCGIFMTU:
				putI32(union, LO_MTU);
				return 0;
			case SIOCGIFTXQLEN:
				putI32(union, LO_TXQLEN);
				return 0;
			case SIOCGIFMAP:
				// struct ifmap: all-zero (no irq/mem/io/dma on lo).
				putBytes(union, Buffer.alloc(IFMAP_SIZE));
				return 0;
			default:
				return -E.ENOTTY;
		}
	}

	function sysIoctl(fd, request, ptr) {
		fd = asI32(fd);
		request = asU32(request);
		const desc = vfs._get(fd);
		const ptyDesc = desc.kind === 'pty' ? desc : null;
		const hostFd = desc.kind === 'std' ? desc.hostFd : -1;
		// Interface ioctls are socket ioctls on real Linux (ifconfig uses a
		// SOCK_DGRAM socket); a regular file gets the -ENOTTY default below.
		if ((desc.kind === 'inet' || desc.kind === 'ninet') && IF_IOCTLS.has(request)) {
			return sysIfIoctl(request, ptr);
		}
		switch (request) {
			case TCGETS: {
				if (ptyDesc) {
					putBytes(ptr, ptyDesc.tty.termios);
					return 0;
				}
				if (!isTtyHostFd(hostFd)) return -E.ENOTTY;
				putBytes(ptr, defaultTermios());
				return 0;
			}
			case TCSETS:
			case TCSETSW:
			case TCSETSF: {
				// Store the guest's real bytes, per PTY pair.  Without a PTY
				// there is no terminal state to change: never fake success.
				if (!ptyDesc) return -E.ENOTTY;
				checkRange(ptr, TERMIOS_SIZE);
				ptyDesc.tty.termios = Buffer.from(getBytes(ptr, TERMIOS_SIZE));
				if (request === TCSETSF) { // TCSAFLUSH: discard unread input
					ptyDesc.tty.pending = Buffer.alloc(0);
					ptyDesc.tty.a2b.data = Buffer.alloc(0);
				}
				return 0;
			}
			case TIOCGWINSZ: {
				if (ptyDesc) {
					putBytes(ptr, ptyDesc.tty.winsize);
					return 0;
				}
				if (!isTtyHostFd(hostFd)) return -E.ENOTTY;
				putBytes(ptr, ioctlWinsize());
				return 0;
			}
			case TIOCSWINSZ: {
				if (!ptyDesc) return -E.ENOTTY;
				checkRange(ptr, WINSIZE_SIZE);
				ptyDesc.tty.winsize = Buffer.from(getBytes(ptr, WINSIZE_SIZE));
				return 0;
			}
			case FIONREAD: {
				// Only the byte count we can actually account for is reported;
				// for std/dir/O_PATH fds that is zero, never a guessed value.
				const available = fdAvailableBytes(fd) ?? 0;
				const buf = Buffer.alloc(4);
				buf.writeInt32LE(available, 0);
				putBytes(ptr, buf);
				return 0;
			}
			default:
				return -E.ENOTTY;
		}
	}

	function sysFcntl(fd, cmd, arg) {
		fd = asI32(fd);
		cmd = asI32(cmd);
		arg = asI32(arg);
		switch (cmd) {
			case 0: // F_DUPFD
				return vfs.dupAtLeast(fd, arg);
			case 1: // F_GETFD
				return vfs.getFdFlags(fd);
			case 2: // F_SETFD
				return vfs.setFdFlags(fd, arg);
			case 3: { // F_GETFL
				if (isPipeFd(fd) || vfs._get(fd).kind === 'icmp') {
					const desc = vfs._get(fd);
					const base = (desc.kind === 'socket' || desc.kind === 'pty' ||
						desc.kind === 'inet' || desc.kind === 'icmp') ? openFlags.RDWR
						: (desc.endpoint === 'read' ? openFlags.RDONLY : openFlags.WRONLY);
					return base | (desc.statusFlags ?? 0) | (desc.nonblock ? openFlags.NONBLOCK : 0);
				}
				return vfs.flagsOf(fd);
			}
			case 4: // F_SETFL
				if (isPipeFd(fd) || vfs._get(fd).kind === 'icmp') {
					vfs._get(fd).statusFlags = arg & ~openFlags.ACCMODE;
					return 0;
				}
				return vfs.setStatusFlags(fd, arg);
			case 1030: // F_DUPFD_CLOEXEC
				return vfs.dupAtLeast(fd, arg);
			default:
				return -E.EINVAL;
		}
	}

	/* ---- poll ---------------------------------------------------------- */

	function sleepMs(ms) {
		if (!(ms > 0)) return;
		const capped = Math.min(ms, 5000);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, capped);
	}

	function readTimespecAt(ptr, is64) {
		if (!ptr) return null;
		const p = asU32(ptr);
		if (is64) {
			checkRange(p, TIMESPEC64_SIZE);
			const dv = view();
			return [Number(dv.getBigInt64(p, true)), Number(dv.getBigInt64(p + 8, true))];
		}
		checkRange(p, TIMESPEC32_SIZE);
		return [getI32(p), getI32(p + 4)];
	}

	function sysPpoll(fdsPtr, nfds, timeoutPtr, sigmask, sigsetsize, is64) {
		nfds = asI32(nfds);
		if (nfds < 0 || nfds > 4096) return -E.EINVAL;
		checkRange(fdsPtr, nfds * POLLFD_SIZE);
		function scan() {
			let ready = 0;
			for (let i = 0; i < nfds; i++) {
				const base = asU32(fdsPtr) + i * POLLFD_SIZE;
				const fd = view().getInt32(base, true);
				const events = view().getInt16(base + 4, true);
				let revents = 0;
				if (fd >= 0) {
					if (!vfs.hasFd(fd)) {
						revents = POLLNVAL;
					} else {
						const readMask = POLLIN | POLLPRI | POLLRDNORM;
						const writeMask = POLLOUT | POLLWRNORM;
						const desc = vfs._get(asI32(fd));
						if (desc.kind === 'ninet') {
							// Only the bridge knows whether queued bytes, EOF, a
							// connection failure or writability is real; ask it
							// with a zero timeout instead of guessing.
							revents = netPollFd(desc, events, 0) &
								(events | POLLERR | POLLHUP | POLLNVAL);
						} else {
							const available = fdAvailableBytes(fd);
							if ((events & readMask) && available !== null && available > 0) {
								revents |= events & readMask;
							}
							if (isPipeFd(fd)) {
								const d = desc;
								if (d.kind === 'inet') {
									// shutdown(SHUT_RD) is a real readable EOF here.
									if (d.sock.shutRD) revents |= POLLIN;
								} else if (d.kind === 'socket') {
									if (pipeEndCount(d.rpipe, 'write') === 0) revents |= POLLIN | POLLHUP;
									if (pipeEndCount(d.wpipe, 'read') === 0) revents |= POLLHUP;
								} else {
									if (d.endpoint === 'read' && pipeEndCount(d.pipe, 'write') === 0) {
										revents |= POLLIN | POLLHUP;
									}
									if (d.endpoint === 'write' && pipeEndCount(d.pipe, 'read') === 0) {
										revents |= POLLHUP;
									}
								}
							}
							if ((events & writeMask) && fdWritable(fd)) {
								revents |= events & writeMask;
							}
						}
					}
				}
				view().setInt16(base + 6, revents, true);
				if (revents) ready++;
			}
			return ready;
		}
		let ready = scan();
		if (ready === 0 && host.runnable.length) {
			// A guest polling a pipe with no data must let the writer child
			// run; otherwise xread()'s EAGAIN -> poll() loop would spin.
			pump();
			ready = scan();
		}
		let waitedOnBridge = false;
		if (ready === 0 && net) {
			/*
			 * Bridge sockets become ready on another thread (the relay's
			 * WebSocket), so sleeping here would miss the wakeup until the
			 * timeout expired.  Block in the bridge for short slices and
			 * rescan instead; the guest asked to wait, so this is not a
			 * busy loop, and POLLNVAL/POLLHUP still end it when the socket
			 * disappears or the peer closes.
			 */
			const watched = [];
			for (let i = 0; i < nfds; i++) {
				const base = asU32(fdsPtr) + i * POLLFD_SIZE;
				const fd = view().getInt32(base, true);
				const events = view().getInt16(base + 4, true);
				if (fd < 0 || events === 0 || !vfs.hasFd(fd)) continue;
				if (vfs._get(fd).kind !== 'ninet') continue;
				watched.push({ fd, events });
			}
			if (watched.length) {
				waitedOnBridge = true;
				const ts = readTimespecAt(timeoutPtr, is64);
				const timeoutMs = ts ? Math.max(0, ts[0] * 1000 + ts[1] / 1e6) : null;
				const deadline = timeoutMs === null ? Infinity : Date.now() + timeoutMs;
				for (;;) {
					const remaining = deadline === Infinity ? NET_POLL_SLICE_MS
						: Math.max(0, deadline - Date.now());
					if (remaining === 0) break;
					const slice = Math.min(NET_POLL_SLICE_MS, remaining);
					for (const item of watched) {
						if (!vfs.hasFd(item.fd)) break;
						if (netPollFd(vfs._get(item.fd), item.events, slice)) break;
					}
					ready = scan();
					if (ready > 0) break;
					if (host.runnable.length) {
						pump();
						ready = scan();
						if (ready > 0) break;
					}
					if (deadline !== Infinity && Date.now() >= deadline) break;
					// Every watched socket is gone: scan() has set POLLNVAL.
					if (!watched.some((item) => vfs.hasFd(item.fd))) break;
				}
			}
		}
		if (ready === 0 && !waitedOnBridge) {
			const ts = readTimespecAt(timeoutPtr, is64);
			if (ts) sleepMs(ts[0] * 1000 + ts[1] / 1e6);
		}
		return ready;
	}

	/* ---- utimensat ----------------------------------------------------- */

	function readTimesPair(ptr, is64) {
		if (!ptr) return null;
		const p = asU32(ptr);
		if (is64) {
			checkRange(p, 32);
			const dv = view();
			const result = [];
			for (let i = 0; i < 2; i++) {
				const sec = Number(dv.getBigInt64(p + i * 16, true));
				const nsec = Number(dv.getBigInt64(p + i * 16 + 8, true));
				result.push([sec, nsec]);
			}
			return result;
		}
		checkRange(p, 16);
		return [
			[getI32(p), getI32(p + 4)],
			[getI32(p + 8), getI32(p + 12)],
		];
	}

	function sysUtimensat(dirfd, pathPtr, timesPtr, flags, is64) {
		const raw = pathPtr === 0 ? null : readGuestString(pathPtr);
		const times = readTimesPair(timesPtr, is64);
		return vfs.utimensat(asI32(dirfd), raw, times, asI32(flags));
	}

	/* ---- ftruncate / truncate ------------------------------------------ */

	function joinLoHi(low, high) {
		return (BigInt(asI32(high)) << 32n) | BigInt(asU32(low));
	}

	/* ---- wasm_get_args (custom syscall 245) ---------------------------- */

	function sysWasmGetArgs(ptr, cap) {
		ptr = asU32(ptr);
		cap = asI32(cap);

		// struct wasm_process_args {
		//     int len, envc, argc; char **argv, **envp; char data[];
		// };
		const HEADER = 20;
		if (cap < HEADER) return -E.E2BIG;

		const envEntries = Object.entries(guestEnv).map(([k, v]) => `${k}=${v}`);
		let cursor = ptr + HEADER;
		const argvArray = cursor;
		cursor += 4 * (argv.length + 1);
		const envArray = cursor;
		cursor += 4 * (envEntries.length + 1);
		const stringsStart = cursor;

		const strings = [...argv, ...envEntries].map((s) => textEncoder.encode(s));
		const stringsBytes = strings.reduce((n, b) => n + b.length + 1, 0);
		const total = stringsStart - ptr + stringsBytes;

		if (total > cap || ptr + total > byteLength()) return -E.E2BIG;

		const dv = view();
		dv.setInt32(ptr + 0, total, true);
		dv.setInt32(ptr + 4, envEntries.length, true);
		dv.setInt32(ptr + 8, argv.length, true);
		dv.setInt32(ptr + 12, argvArray, true);
		dv.setInt32(ptr + 16, envArray, true);

		let offset = stringsStart;
		let n = 0;
		const putString = (bytes) => {
			new Uint8Array(memory().buffer, offset, bytes.length).set(bytes);
			offset += bytes.length;
			new Uint8Array(memory().buffer, offset, 1)[0] = 0;
			offset += 1;
		};

		for (let i = 0; i < argv.length; i++) {
			dv.setInt32(argvArray + i * 4, offset, true);
			putString(strings[n++]);
		}
		dv.setInt32(argvArray + argv.length * 4, 0, true);

		for (let i = 0; i < envEntries.length; i++) {
			dv.setInt32(envArray + i * 4, offset, true);
			putString(strings[n++]);
		}
		dv.setInt32(envArray + envEntries.length * 4, 0, true);

		return 0;
	}

	/* ---- execve / wait4 ------------------------------------------------ */

	function sysExecve(pathPtr, argvPtr, envpPtr) {
		const req = {
			path: readGuestString(pathPtr),
			argv: readPtrArray(argvPtr),
			envp: readPtrArray(envpPtr),
		};
		// The current image is abandoned; the host loads the target synchronously.
		throw new ExecRequest(req);
	}

	function sysWait4(pid, statusPtr, options, rusage) {
		return sysWaitStatus(proc, pid, statusPtr, options);
	}

	/* ---- signal disposition / delivery --------------------------------- */
	/*
	 * Everything here is real state in *this* process's closure, not a
	 * fake-success stub.  The guest's function pointer is a wasm table index;
	 * the host calls it via __indirect_function_table after saving/restoring
	 * the guest stack pointer.  No native process is spawned and no result is
	 * precomputed: the handler's own wasm code runs and can write memory.
	 *
	 * wasm32 has a real ABI ambiguity: SIG_IGN is the integer 1 and a real
	 * handler's table index also starts at 1.  Raw rt_sigaction(134) therefore
	 * treats handler>=2 as a handler; guests that link signal-shim.c call the
	 * explicit `linux.sigaction` import with a separate kind argument, which
	 * removes the ambiguity.  Both paths end in the same deliverSignal().
	 *
	 * Delivery happens at a syscall boundary (synchronously), never by
	 * interrupting arbitrary guest instructions.  A blocked signal becomes
	 * pending and is delivered when rt_sigprocmask unblocks it -- this is
	 * required because musl's raise() blocks SIGUSR1 around tkill().
	 *
	 * Limitations, documented rather than faked:
	 *   - no process groups (-1/-2) and no threads: those are -ESRCH, while a
	 *     positive pid that names another live guest process (a child or a
	 *     sibling) is a real target -- see signalOtherProcess below;
	 *   - SIG_DFL terminates with WIFSIGNALED status; stop signals are
	 *     -EINVAL (no stopped state on a single-threaded host);
	 *   - ucontext is a structurally valid zeroed musl wasm32 ucontext (no
	 *     register file exists at a wasm call boundary).
	 */
	function signalHandlerIndex() {
		if (!proc.signalTableExport) return null;
		try {
			return instance?.exports?.[proc.signalTableExport.name] ?? null;
		} catch {
			return null;
		}
	}

	function storeDisposition(sig, kind, index, flags, mask) {
		if (!sigNumberValid(sig) || (kind < 0 || kind > 2)) return -E.EINVAL;
		if (!sigCatchable(sig) && kind !== 0) return -E.EINVAL;
		if ((asU32(flags) & ~SA_SUPPORTED) !== 0) return -E.EINVAL;
		if (kind === 0) proc.signalTable.delete(sig);
		else proc.signalTable.set(sig, {
			kind, index: asU32(index), flags: asU32(flags), mask: asU32(mask),
		});
		return 0;
	}

	/** Explicit, unambiguous install channel used by tools/wasm-linux/signal-shim.c. */
	function sysExplicitSigaction(sig, kind, index, flags, mask) {
		return storeDisposition(sig, asI32(kind), asU32(index), asU32(flags), asU32(mask));
	}

	function sysGetSigaction(sig, outPtr) {
		if (!sigNumberValid(sig)) return -E.EINVAL;
		checkRange(outPtr, 16);
		const act = proc.signalTable.get(sig);
		const dv = view();
		dv.setUint32(asU32(outPtr), act?.kind ?? 0, true);
		dv.setUint32(asU32(outPtr) + 4, act?.index ?? 0, true);
		dv.setUint32(asU32(outPtr) + 8, act?.flags ?? 0, true);
		dv.setUint32(asU32(outPtr) + 12, act?.mask ?? 0, true);
		return 0;
	}

	function sysRtSigaction(sig, actPtr, oldPtr, sigsetSize) {
		sig = asI32(sig);
		if (!sigCatchable(sig) || asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -E.EINVAL;
		checkRange(actPtr, KSIGACTION_SIZE);
		if (oldPtr) {
			checkRange(oldPtr, KSIGACTION_SIZE);
			const old = proc.signalTable.get(sig);
			const dv = view();
			dv.setUint32(asU32(oldPtr), old ? asU32(old.index) : 0, true);
			dv.setUint32(asU32(oldPtr) + KSIGACTION_FLAGS, old?.flags ?? 0, true);
			dv.setUint32(asU32(oldPtr) + KSIGACTION_MASK, old?.mask ?? 0, true);
		}
		if (!actPtr) return 0; // query only

		const dv = view();
		const handler = dv.getUint32(asU32(actPtr), true);
		const flags = dv.getUint32(asU32(actPtr) + KSIGACTION_FLAGS, true);
		const mask = dv.getUint32(asU32(actPtr) + KSIGACTION_MASK, true);
		// 0 => SIG_DFL, 1 => SIG_IGN, >=2 => table index.  Index 1 cannot be
		// expressed here because it is reserved for SIG_IGN; signal-shim.c
		// uses linux.sigaction for that case.
		const kind = handler === 0 ? 0 : handler === 1 ? 1 : 2;
		return storeDisposition(sig, kind, handler, flags, mask);
	}

	function deliverPending() {
		// The lowest-numbered unblocked pending signal goes first, like Linux.
		for (const sig of [...proc.pendingSignals].sort((a, b) => a - b)) {
			if ((proc.signalMask & (1n << BigInt(sig - 1))) !== 0n) continue;
			proc.pendingSignals.delete(sig);
			deliverSignal(sig);
			return; // delivery may change the mask; resume after the syscall
		}
	}

	/** Is there a pending signal deliverable under the current mask? */
	function pendingDeliverable() {
		for (const sig of proc.pendingSignals) {
			if ((proc.signalMask & (1n << BigInt(sig - 1))) === 0n) return true;
		}
		return false;
	}

	/*
	 * rt_sigsuspend(2): atomically swap in `set`, wait for a signal, then
	 * restore the previous mask and return -EINTR after the handler ran.
	 *
	 * This is what BusyBox ash's `wait` builtin does when a background child
	 * has not finished yet (shell/ash.c waitproc(): wait4(WNOHANG) -> 0, then
	 * sigsuspend until SIGCHLD).  Returning -ENOSYS here made that loop spin
	 * forever: the guest called the syscall again and again, no signal could
	 * ever be delivered, and the session wedged.  The syscall import is
	 * Asyncify-instrumented, so an empty pending set unwinds the guest and
	 * wakeSignalWaiters() rewinds it once notifyParentExited() has queued
	 * SIGCHLD -- the same suspend/resume shape as a blocking pipe read.
	 */
	function sysRtSigsuspend(setPtr, sigsetSize) {
		if (asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -E.EINVAL;
		if (!setPtr) return -E.EFAULT;
		checkRange(setPtr, SIGSET_KERNEL_SIZE);
		const dv = view();
		const set = BigInt(dv.getUint32(asU32(setPtr), true)) |
			(BigInt(dv.getUint32(asU32(setPtr) + 4, true)) << 32n);
		if (!proc.sigSuspend) proc.sigSuspend = { restore: proc.signalMask };
		proc.signalMask = set; // sigsuspend substitutes the mask while waiting
		if (pendingDeliverable()) {
			const restore = proc.sigSuspend.restore;
			proc.sigSuspend = null;
			proc.signalMask = restore;
			deliverPending();
			return -E.EINTR;
		}
		if (!asyncify) {
			// No Asyncify: nothing can be suspended, so report the gap
			// honestly instead of returning success and spinning the guest.
			const restore = proc.sigSuspend.restore;
			proc.sigSuspend = null;
			proc.signalMask = restore;
			return -E.ENOSYS;
		}
		// Unwind: runProcess() snapshots the spill state and marks this process
		// blocked; a later signal rewinds it into this function.  A wakeup
		// without a deliverable signal simply unwinds again.
		proc.ex.asyncify_start_unwind(proc.asyncBuf);
		return -E.EAGAIN; // discarded while unwinding
	}

	function sysRtSigprocmask(how, setPtr, oldPtr, sigsetSize) {
		how = asI32(how);
		if (how !== 0 && how !== 1 && how !== 2) return -E.EINVAL;
		if (asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -E.EINVAL;
		if (oldPtr) {
			checkRange(oldPtr, SIGSET_KERNEL_SIZE);
			view().setUint32(asU32(oldPtr), Number(proc.signalMask & 0xffffffffn), true);
			view().setUint32(asU32(oldPtr) + 4, Number((proc.signalMask >> 32n) & 0xffffffffn), true);
		}
		if (!setPtr) return 0; // query only
		checkRange(setPtr, SIGSET_KERNEL_SIZE);
		const dv = view();
		const bits = BigInt(dv.getUint32(asU32(setPtr), true)) |
			(BigInt(dv.getUint32(asU32(setPtr) + 4, true)) << 32n);
		if (how === 0) proc.signalMask |= bits; // SIG_BLOCK
		else if (how === 1) proc.signalMask &= ~bits; // SIG_UNBLOCK
		else proc.signalMask = bits; // SIG_SETMASK
		deliverPending();
		return 0;
	}

	/**
	 * What SIG_DFL means for this signal on this host: 'terminate',
	 * 'ignore' (harmless ones) or 'unsupported' (stop signals have no
	 * representation on a single-threaded host).
	 */
	function defaultActionKind(sig) {
		if (sig === 17 /* SIGCHLD */ || sig === 18 /* SIGCONT */ ||
			sig === 23 /* SIGURG */ || sig === 28 /* SIGWINCH */) return 'ignore';
		if (sig === 20 || sig === 21 || sig === 22 || sig === 24 || sig === 26) {
			return 'unsupported';
		}
		return 'terminate';
	}

	/** SIG_DFL for this process: terminate, ignore, or refuse a stop signal. */
	function defaultSignalAction(sig) {
		const kind = defaultActionKind(sig);
		if (kind === 'ignore') return 0;
		if (kind === 'unsupported') return -E.EINVAL;
		// A signal death is distinct from exit_group(): wait4 reports
		// WIFSIGNALED and the CLI uses the conventional 128 + signal status.
		throw new SignalTermination(sig & 0x7f);
	}

	/** Allocate one reusable frame region above guest heap/mmap/Asyncify data. */
	function signalFrame() {
		if (proc.signalFrame) return proc.signalFrame;
		const highest = Math.max(
			byteLength(), brkCeiling, brkPointer, mmapNext,
			proc.asyncBuf ? proc.asyncBuf + ASYNCIFY_SCRATCH : 0
		);
		const siginfoPtr = alignPage(highest) + 4096;
		const ucPtr = siginfoPtr + SIGINFO_SIZE;
		const sp = alignPage(ucPtr + UCONTEXT_SIZE) + 64 * 1024;
		if (sp > 0x7fffffff) return null;
		const mem = memory();
		if (sp > mem.buffer.byteLength) {
			try {
				mem.grow(Math.ceil((sp - mem.buffer.byteLength) / PAGE_SIZE));
			} catch {
				return null;
			}
		}
		proc.signalFrame = { siginfoPtr, ucPtr, sp };
		return proc.signalFrame;
	}

	function deliverSignal(sig) {
		const entry = proc.signalTable.get(sig);
		if (!entry || entry.kind === 0) return defaultSignalAction(sig);
		if (entry.kind === 1) return 0; // SIG_IGN really does nothing

		const table = signalHandlerIndex();
		if (!table) return -E.EINVAL; // no table: cannot call a guest handler
		if (entry.index >= table.length || typeof table.get(entry.index) !== 'function') {
			return -E.EINVAL;
		}
		if (entry.flags & SA_RESETHAND) proc.signalTable.delete(sig); // one-shot

		const frame = signalFrame();
		if (!frame) return -E.ENOMEM;
		const mem = memory();
		new Uint8Array(mem.buffer, frame.siginfoPtr, SIGINFO_SIZE + UCONTEXT_SIZE).fill(0);
		const dv = new DataView(mem.buffer);
		dv.setInt32(frame.siginfoPtr, sig, true); // si_signo
		dv.setInt32(frame.siginfoPtr + 4, 0, true); // si_errno
		dv.setInt32(frame.siginfoPtr + 8, SI_USER, true); // si_code
		dv.setInt32(frame.siginfoPtr + 12, proc.pid, true); // si_pid (self-sent)
		dv.setInt32(frame.siginfoPtr + 16, 0, true); // si_uid (guest uid 0)
		const block = proc.signalMask | (1n << BigInt(sig - 1));
		if (!(entry.flags & SA_NODEFER)) {
			dv.setUint32(frame.ucPtr + UC_SIGMASK, Number(block & 0xffffffffn), true);
			dv.setUint32(frame.ucPtr + UC_SIGMASK + 4, Number((block >> 32n) & 0xffffffffn), true);
		}

		const spGlobal = instance.exports.__stack_pointer;
		const spBefore = spGlobal?.value ?? 0;
		const prevMask = proc.signalMask;
		if (!(entry.flags & SA_NODEFER)) proc.signalMask = block;
		try {
			if (spGlobal) spGlobal.value = frame.sp;
			const fn = table.get(entry.index);
			fn(sig, frame.siginfoPtr, frame.ucPtr); // REAL call into guest code
		} catch (err) {
			/*
			 * BusyBox ash handles SIGINT with raise_interrupt(), which ends
			 * in longjmp().  This musl wasm32 build's longjmp is an
			 * `unreachable` trap, and a nonlocal jump cannot resume through
			 * the host JS frame that invoked the handler.  The handler really
			 * ran (it already set $? to 130 and dropped the input line); mark
			 * the next fd 0 read for a synthetic newline so ash's command
			 * loop starts a fresh line and re-prompts, instead of its
			 * EINTR-retrying safe_read() looping forever.  Only this specific
			 * trap is swallowed: other handler traps still fail.
			 */
			if (sig === 2 && err instanceof WebAssembly.RuntimeError &&
				/unreachable/.test(String(err.message))) {
				proc.signalResumeRead = true;
				return 0;
			}
			throw err;
		} finally {
			if (spGlobal) spGlobal.value = spBefore;
			proc.signalMask = prevMask;
		}
		return 0;
	}

	/**
	 * The live guest process a positive pid names, or null.  Every guest
	 * process is a real record in host.processes, so kill(2) can address a
	 * sibling: a pid that is unknown, already reaped or an image execve()
	 * replaced answers ESRCH exactly like Linux.
	 */
	function liveProcessOf(pid) {
		const target = host.processes.get(pid);
		if (!target || target === proc) return null;
		if (target.state === 'done' || target.state === 'replaced') return null;
		if (target.exitCode !== null) return null;
		return target;
	}

	/*
	 * A signal for another guest process, delivered cooperatively:
	 *
	 *   - the default action (terminate / ignore / unsupported) is decided by
	 *     defaultActionKind, exactly as for a self-sent signal;
	 *   - a guest handler is *queued* in the target's pendingSignals and runs
	 *     at its next signal-mask boundary (sigprocmask/sigsuspend), which is
	 *     where this host delivers every pending signal.  A parked target is
	 *     resumed so it can reach that boundary; there is no asynchronous
	 *     interruption of a blocking read, so a handler does not arrive while
	 *     the target sits in one -- honest limitation, documented in the page
	 *     README;
	 *   - a target that is *running* is refused with -EPERM: it is an ancestor
	 *     on the JS stack, and tearing its instance down under a live frame
	 *     would corrupt both processes.
	 */
	function signalOtherProcess(target, sig) {
		if (target.state === 'running') return -E.EPERM;
		const entry = target.signalTable.get(sig);
		if (sig !== 9 /* SIGKILL is never catchable or ignorable */
			&& entry && entry.kind === 1) return 0; // SIG_IGN
		if (sig !== 9 && entry && entry.kind === 2) {
			target.pendingSignals.add(sig);
			unparkForSignal(target);
			return 0;
		}
		const kind = defaultActionKind(sig);
		if (kind === 'ignore') return 0;
		if (kind === 'unsupported') return -E.EINVAL;
		// terminateProcess() unwires a parked target as well: it can die
		// without ever being resumed.
		return terminateProcess(target, sig) ? 0 : -E.ESRCH;
	}

	/**
	 * End another guest process the way SIG_DFL would: record the signal as
	 * the status now, so wait4()/the shell see WIFSIGNALED and 128+signal.
	 * Every host-side reference to the process is unwired; the record itself
	 * stays a zombie until its parent reaps it (pruneReapedProcess).
	 */
	function terminateProcess(target, signal) {
		if (!target || target.state === 'running') return false;
		if (target.state === 'done' || target.state === 'replaced') return false;
		target.exitCode = target.exitCode ?? 0;
		target.termSignal = signal;
		target.state = 'done';
		target.pendingSignals.clear();
		target.blockedOn = null;
		sigSuspendWaiters.delete(target);
		wakeWaiters(target);
		notifyParentExited(target);
		clearProcessFds(target.vfs);
		return true;
	}

	/**
	 * Resume a process parked on a pipe, a loopback socket or wait4() because a
	 * signal for it arrived.  It is the same move wakePipeReaders()/
	 * wakeInetReaders()/wakeWaiters() make: restore the Asyncify snapshot and
	 * queue it.  blockedOn is the container the process was parked on.
	 */
	function unparkForSignal(target) {
		if (target.state !== 'blocked') return false;
		const snapshot = target.pipeBlockSnapshot ?? target.inetBlockSnapshot ??
			target.waitSnapshot ?? target.sigSuspendSnapshot;
		if (!snapshot) return false;
		const on = target.blockedOn;
		if (on && on.blocked instanceof Set) on.blocked.delete(target);
		else if (on && on.waiters instanceof Set) on.waiters.delete(target);
		sigSuspendWaiters.delete(target);
		target.blockedOn = null;
		target.pipeBlockSnapshot = null;
		target.inetBlockSnapshot = null;
		target.waitSnapshot = null;
		target.sigSuspendSnapshot = null;
		target.snapshot = snapshot;
		queueProcess(target);
		return true;
	}

	function sysSignalSend(sig, pid, targtid) {
		sig = asI32(sig);
		pid = asI32(pid);
		targtid = asI32(targtid);
		/*
		 * Signal 0 is the null signal: kill(pid, 0) only asks whether the
		 * target exists and may be signalled (same uid everywhere here).
		 * BusyBox `kill -0 PID` and every "is it still alive" probe uses it,
		 * so it must not be rejected as an invalid signal number.
		 */
		if (sig === 0) {
			if (pid === KILL_PROCESS_GROUP || pid === KILL_PROCESS_GROUP_ALL) return -E.ESRCH;
			if (targtid !== undefined && targtid !== 0 && targtid !== proc.pid) return -E.ESRCH;
			if (pid === 0 || pid === proc.pid) return 0;
			return liveProcessOf(pid) ? 0 : -E.ESRCH;
		}
		if (!sigNumberValid(sig)) return -E.EINVAL;

		// No process groups and no threads exist here; a thread-directed
		// signal that is not this tid is ESRCH, like an unknown pid.
		const self = proc.pid; // gettid() == getpid() here
		if (pid === KILL_PROCESS_GROUP || pid === KILL_PROCESS_GROUP_ALL ||
			(targtid !== undefined && targtid !== 0 && targtid !== self)) {
			return -E.ESRCH;
		}
		if (pid !== 0 && pid !== self) {
			// A real other guest process (child, sibling, parent's sibling).
			const target = liveProcessOf(pid);
			if (!target) return -E.ESRCH;
			return signalOtherProcess(target, sig);
		}

		// SIGKILL/SIGSTOP are never catchable or blockable.
		if (sig === 9 || sig === 19) return defaultSignalAction(sig);

		const entry = proc.signalTable.get(sig);
		if ((!entry || entry.kind === 0) && sig === 9) return defaultSignalAction(sig);
		const sigBit = 1n << BigInt(sig - 1);
		if ((proc.signalMask & sigBit) !== 0n) {
			proc.pendingSignals.add(sig); // real pending state, delivered on unmask
			return 0;
		}
		return deliverSignal(sig);
	}

	/* ---- brk(2) -------------------------------------------------------- */

	function sysBrk(addr) {
		addr = asU32(addr);
		if (addr === 0) return asI32(brkPointer);
		if (!brkPointer) return -E.ENOSYS;
		if (addr < heapBase) return -E.ENOMEM;
		// mmap pages live above the arena start; the brk heap may never grow
		// into them, so keep the two allocators disjoint.
		if (mmapArena && addr > mmapArena) return -E.ENOMEM;
		if (brkLimit && addr > brkLimit) return -E.ENOMEM;

		const mem = memory();
		if (addr > mem.buffer.byteLength) {
			const pages = Math.ceil((addr - mem.buffer.byteLength) / PAGE_SIZE);
			try {
				mem.grow(pages);
			} catch {
				return -E.ENOMEM;
			}
		}
		brkPointer = addr;
		brkCeiling = Math.max(brkCeiling, addr);
		// Real footprint: the highest break above __heap_base this process has
		// been served (malloc never gives memory back).  Billing the whole
		// span from heapBase to the arena would count untouched pages.
		if (addr > heapBase) proc.brkBytes = Math.max(proc.brkBytes, addr - heapBase);
		// Raw Linux brk(2) returns the new program break; the libc wrapper
		// turns that into 0/-1.  musl-wasm32 never issues this syscall.
		return asI32(brkPointer);
	}

	/* ---- anonymous mmap / munmap / mprotect ---------------------------- */

	/*
	 * Raw asm-generic ABI (musl's wasm32 headers may not declare these):
	 *   mmap(addr, length, prot, flags, fd, offset)
	 *   munmap(addr, length)
	 *   mprotect(addr, length, prot)
	 * wasm32 `long`/`off_t` are 32 bit, so only a6's low word is the offset.
	 *
	 * Only PROT_READ|PROT_WRITE and exactly MAP_PRIVATE|MAP_ANONYMOUS are
	 * accepted: MAP_FIXED and unknown bits are rejected instead of being
	 * silently ignored.  `addr` must be 0 or a page-aligned address this
	 * allocator has returned (a hint into a munmap'd hole reuses that hole).
	 * Every returned address is a real wasm linear-memory address, backed by
	 * memory.grow(), and the pages are zeroed like a fresh anon mapping.
	 */
	const MAX_GUEST_ADDR = 0x100000000;

	function alignPage(value) {
		// Arithmetic, not bitwise: bitwise ops truncate to signed 32-bit and
		// would break guest addresses in the upper half of wasm32 memory.
		return Math.ceil(value / PAGE_SIZE) * PAGE_SIZE;
	}

	function initMmapArena() {
		if (mmapArena) return;
		const occupied = Math.max(
			byteLength(),
			brkCeiling,
			brkPointer,
			fallbackThreadArea ? fallbackThreadArea + PAGE_SIZE : 0,
			heapBase
		);
		mmapArena = alignPage(occupied);
		mmapNext = mmapArena;
	}

	function mappingEnd(m) {
		return m.start + m.pages * PAGE_SIZE;
	}

	function sortedMappings() {
		return [...mappings.values()].sort((a, b) => a.start - b.start);
	}

	/** True iff every page in [start, end) is currently mapped. */
	function isMapped(start, end) {
		let covered = start;
		for (const m of sortedMappings()) {
			if (m.start > covered) return false;
			const stop = Math.min(mappingEnd(m), end);
			if (stop > covered) covered = stop;
			if (covered >= end) return true;
		}
		return false;
	}

	/** Split any mapping crossing start/end into page-aligned pieces. */
	function splitMappings(start, end) {
		const next = [];
		for (const m of mappings.values()) {
			const mEnd = mappingEnd(m);
			if (mEnd <= start || m.start >= end) {
				next.push(m);
				continue;
			}
			if (m.start < start) {
				next.push({ start: m.start, pages: (start - m.start) / PAGE_SIZE, prot: m.prot });
			}
			const lo = Math.max(m.start, start);
			const hi = Math.min(mEnd, end);
			next.push({ start: lo, pages: (hi - lo) / PAGE_SIZE, prot: m.prot });
			if (mEnd > end) {
				next.push({ start: end, pages: (mEnd - end) / PAGE_SIZE, prot: m.prot });
			}
		}
		mappings.clear();
		for (const m of next) mappings.set(m.start, m);
	}

	/** Remove [start, end) from the live map, splitting partial mappings. */
	function carveMappings(start, end) {
		splitMappings(start, end);
		for (const m of sortedMappings()) {
			if (m.start >= start && mappingEnd(m) <= end) mappings.delete(m.start);
		}
	}

	function addFreeRange(start, pages) {
		freeRanges.push({ start, pages });
		freeRanges.sort((a, b) => a.start - b.start);
		const merged = [];
		for (const f of freeRanges) {
			const tail = merged[merged.length - 1];
			if (tail && tail.start + tail.pages * PAGE_SIZE === f.start) {
				tail.pages += f.pages;
			} else {
				merged.push({ ...f });
			}
		}
		freeRanges = merged;
	}

	/** Take `pages` pages at `start` out of a previously munmap'd hole. */
	function takeFreeRange(block, start, pages) {
		const keep = [];
		for (const f of freeRanges) {
			if (f !== block) {
				keep.push(f);
				continue;
			}
			const fEnd = f.start + f.pages * PAGE_SIZE;
			if (f.start < start) keep.push({ start: f.start, pages: (start - f.start) / PAGE_SIZE });
			if (fEnd > start + pages * PAGE_SIZE) {
				keep.push({
					start: start + pages * PAGE_SIZE,
					pages: (fEnd - start - pages * PAGE_SIZE) / PAGE_SIZE,
				});
			}
		}
		freeRanges = keep.sort((a, b) => a.start - b.start);
	}

	function parseMappingRange(addr, length) {
		const start = asU32(addr);
		const size = asU32(length);
		if (size === 0 || size > 0x7fffffff) return null; // 0 => EINVAL, huge => ENOMEM below
		const pages = alignPage(size) / PAGE_SIZE;
		if (start % PAGE_SIZE !== 0 || pages > Math.floor((MAX_GUEST_ADDR - start) / PAGE_SIZE)) {
			return null;
		}
		return { start, pages, end: start + pages * PAGE_SIZE };
	}

	function sysMmap(addr, length, prot, flags, fd, offset) {
		prot = asI32(prot);
		flags = asI32(flags);
		// fd is unused by Linux for MAP_ANONYMOUS.  wasm32 off_t is 32 bit;
		// accept a wide JS/BigInt argument but use only its low word.
		const offsetLow =
			typeof offset === 'bigint' ? Number(offset & 0xffffffffn) : asU32(offset);
		if (prot !== PROT_RW || flags !== MAP_ALLOWED || offsetLow !== 0) return -E.EINVAL;
		const size = asU32(length);
		if (size > 0x7fffffff) return -E.ENOMEM;
		const range = parseMappingRange(addr, length);
		if (!range) return -E.EINVAL;

		initMmapArena();
		// The guest's own malloc may have grown linear memory into our next
		// unused page; never hand out a page it already owns.
		if (mmapNext < byteLength()) mmapNext = alignPage(byteLength());

		let start;
		let hole = null;
		if (range.start === 0) {
			hole = freeRanges.find((f) => f.pages >= range.pages) ?? null;
			start = hole ? hole.start : mmapNext;
		} else {
			// A non-zero hint must be an earlier mmap address and must now
			// be free; pointing at a live mapping is not MAP_FIXED (rejected).
			hole =
				freeRanges.find(
					(f) => range.start >= f.start && range.end <= f.start + f.pages * PAGE_SIZE
				) ?? null;
			if (range.start < mmapArena || !hole) return -E.EINVAL;
			start = range.start;
		}

		const end = start + range.pages * PAGE_SIZE;
		if (hole) {
			takeFreeRange(hole, start, range.pages);
		} else {
			mmapNext = end;
		}

		const mem = memory();
		if (end > mem.buffer.byteLength) {
			const growPages = Math.ceil((end - mem.buffer.byteLength) / PAGE_SIZE);
			try {
				mem.grow(growPages);
			} catch {
				return -E.ENOMEM;
			}
		}
		// Fresh anonymous mappings are zero-filled, including on hole reuse.
		new Uint8Array(memory().buffer, start, range.pages * PAGE_SIZE).fill(0);
		mappings.set(start, { start, pages: range.pages, prot });
		// Anonymous mappings can never be returned to the host (wasm pages do
		// not shrink), so the arena high-water is this process's real mmap
		// footprint.  Hole reuse does not move it.
		if (mmapNext > mmapArena) {
			proc.mmapBytes = Math.max(proc.mmapBytes, mmapNext - mmapArena);
		}
		return asI32(start);
	}

	function sysMunmap(addr, length) {
		const range = parseMappingRange(addr, length);
		if (!range) return -E.EINVAL;
		if (!isMapped(range.start, range.end)) return -E.EINVAL;
		carveMappings(range.start, range.end);
		addFreeRange(range.start, range.pages);
		return 0;
	}

	function sysMprotect(addr, length, prot) {
		/*
		 * Honest bookkeeping only: WebAssembly linear memory has no per-page
		 * protection bits, so this cannot enforce PROT_READ/PROT_EXEC or stop
		 * writes after a PROT_READ mapping.  We validate the arguments and
		 * update our mapping records, never claiming real mprotect semantics.
		 */
		prot = asI32(prot);
		const range = parseMappingRange(addr, length);
		if (!range || (prot & ~(PROT_READ | PROT_WRITE | PROT_EXEC)) !== 0) return -E.EINVAL;
		if (!isMapped(range.start, range.end)) return -E.ENOMEM;
		splitMappings(range.start, range.end);
		for (const m of sortedMappings()) {
			if (m.start >= range.start && mappingEnd(m) <= range.end) {
				mappings.set(m.start, { ...m, prot });
			}
		}
		return 0;
	}

	/* ---- thread pointer ------------------------------------------------ */

	function sysSetThreadArea(ptr) {
		threadArea = asU32(ptr);
		return 0;
	}

	function getThreadArea() {
		if (threadArea) return asI32(threadArea);
		if (fallbackThreadArea) return asI32(fallbackThreadArea);

		// A program that reaches __get_tp before __init_tp still needs a
		// writable, zeroed pthread struct.  Reserve one guest page for it.
		const mem = memory();
		try {
			const oldPages = mem.grow(1);
			fallbackThreadArea = asU32(oldPages * PAGE_SIZE);
			new Uint8Array(mem.buffer, fallbackThreadArea, PAGE_SIZE).fill(0);
			// If the mmap arena is already live, this freshly grown page must
			// not be handed out as an anonymous mapping later.
			if (mmapArena && fallbackThreadArea >= mmapNext) {
				mmapNext = fallbackThreadArea + PAGE_SIZE;
			}
			return asI32(fallbackThreadArea);
		} catch {
			return 0;
		}
	}

	/* ---- dispatch ------------------------------------------------------ */

	function dispatch(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
		switch (nr) {
			/* ---- fs / fd ---- */
			case 17:
				return sysGetcwd(a1, a2);
			case 23: // dup
				return vfs.dup(asI32(a1));
			case 24: // dup3
				return vfs.dup3(asI32(a1), asI32(a2), asI32(a3));
			case 25:
				return sysFcntl(a1, a2, a3);
			case 29:
				return sysIoctl(a1, a2, a3);
			case 34: // mkdirat
				return vfs.mkdirat(asI32(a1), readGuestString(a2), asI32(a3));
			case 35: // unlinkat
				return vfs.unlinkat(asI32(a1), readGuestString(a2), asI32(a3));
			case 36: // symlinkat(target, newdirfd, linkpath)
				return vfs.symlinkat(readGuestString(a1), asI32(a2), readGuestString(a3));
			case 38: // renameat
				return vfs.renameat(asI32(a1), readGuestString(a2), asI32(a3), readGuestString(a4));
			case 32: // flock(fd, operation)
				return sysFlock(a1, a2);
			/* Extended attributes are not represented by the exported host
			 * tree.  apk-tools treats ENOTSUP/ENODATA as "no xattrs" and only
			 * needs flistxattr/fgetxattr for package file hashing. */
			case 5: // setxattr
			case 6: // lsetxattr
			case 7: // fsetxattr
			case 14: // removexattr
			case 15: // lremovexattr
			case 16: // fremovexattr
				return -E.ENOTSUP;
			case 8: // getxattr
			case 9: // lgetxattr
			case 10: // fgetxattr
				return -E.ENODATA;
			case 11: // listxattr
			case 12: // llistxattr
			case 13: // flistxattr
				return 0;
			case 53: // fchmodat(dirfd, path, mode, flags)
				return vfs.chmodat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));
			case 54: // fchownat(dirfd, path, uid, gid, flags)
				return vfs.chownat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4), asI32(a5));
			case 45: // truncate(path, low, high)
				return vfs.truncate(readGuestString(a1), joinLoHi(a2, a3));
			case 46: // ftruncate(fd, low, high)
				return vfs.ftruncate(asI32(a1), joinLoHi(a2, a3));
			case 48: // faccessat
				return vfs.faccessat(asI32(a1), readGuestString(a2), asI32(a3), 0);
			case 49: // chdir
				return vfs.chdir(readGuestString(a1));
			case 50: // fchdir
				return vfs.fchdir(asI32(a1));
			case 56: // openat(dirfd, path, flags, mode)
				return vfs.openat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));
			case 57:
				return sysClose(a1);
			case 59: { // pipe2(fds[2], flags): real in-memory guest fds
				checkRange(a1, 8);
				const [readFd, writeFd] = makePipe(a2);
				view().setInt32(asU32(a1), readFd, true);
				view().setInt32(asU32(a1) + 4, writeFd, true);
				return 0;
			}
			/* ---- AF_INET sockets: loopback UDP, or options.net ---- */
			case SYS_SOCKET:
				return sysSocket(a1, a2, a3);
			case SYS_BIND:
				return sysBind(a1, a2, a3);
			case SYS_CONNECT:
				return sysConnect(a1, a2, a3);
			case SYS_GETSOCKNAME:
				return sysGetsockname(a1, a2, a3);
			case SYS_GETPEERNAME:
				return sysGetpeername(a1, a2, a3);
			case SYS_SENDTO:
				return sysSendto(a1, a2, a3, a4, a5, a6);
			case SYS_RECVFROM:
				return sysRecvfrom(a1, a2, a3, a4, a5, a6);
			case SYS_SHUTDOWN:
				return sysShutdown(a1, a2);
			case SYS_LISTEN: // no listen/accept model: honest EOPNOTSUPP
			case SYS_ACCEPT:
				return -EI.EOPNOTSUPP;
			case SYS_SETSOCKOPT:
			case SYS_GETSOCKOPT:
			case SYS_SENDMSG: // no ancillary data; iovec paths are real
			case SYS_RECVMSG: {
				const desc = vfs._get(asI32(a1));
				if (desc.kind === 'icmp') {
					if (nr === SYS_SETSOCKOPT) return icmpSetsockopt(a2, a3);
					if (nr === SYS_GETSOCKOPT) return icmpGetsockopt(a4, a5);
					return -EI.EOPNOTSUPP; // no ancillary data on a raw socket
				}
				if (desc.kind === 'inet' || desc.kind === 'socket') {
					return -EI.EOPNOTSUPP; // no option state on the loopback model
				}
				if (desc.kind !== 'ninet') return -EI.ENOTSOCK;
				if (nr === SYS_SETSOCKOPT) return netSetsockopt(a1, a2, a3);
				if (nr === SYS_GETSOCKOPT) return netGetsockopt(a1, a2, a3, a4, a5);
				if (nr === SYS_SENDMSG) return sysNinetSendmsg(desc, a2, a3);
				return sysNinetRecvmsg(desc, a2, a3);
			}
			case SYS_SOCKETPAIR: // socketpair(domain, type, protocol, fds[2])
				return sysSocketpair(a1, a2, a3, a4);
			case SYS_PTY_PAIR: // openpty shim: syscall(1001, fds[2], flags)
				return sysPtyPair(a1, a2);
			case 61:
				return sysGetdents64(a1, a2, a3);
			case 62:
				return sysLlseek(a1, a2, a3, a4, a5);
			case 63:
				return sysRead(a1, a2, a3);
			case 64:
				return sysWrite(a1, a2, a3);
			case 65:
				return sysReadv(a1, a2, a3);
			case 66:
				return sysWritev(a1, a2, a3);
			case 73:
				return sysPpoll(a1, a2, a3, a4, a5, false);
			case 78: // readlinkat(dirfd, path, buf, bufsize)
				return sysReadlinkat(a1, a2, a3, a4);
			case 79:
				return sysFstatat(a1, a2, a3, a4);
			case 80:
				return sysFstat(a1, a2);
			case 82: // fsync
			case 83: // fdatasync
				return vfs.fsync(asI32(a1));
			case 88:
				return sysUtimensat(a1, a2, a3, a4, false);

			/* ---- process / ids ---- */
			case 93: // exit
			case 94: // exit_group
				throw new GuestExit(asI32(a1) & 0xff);
			case 96: // set_tid_address
				return 1;
			case 99: // set_robust_list
			case 100: // get_robust_list
				return 0;
			case 124: // sched_yield
				return 0;
			case 220: // clone: a synchronous syscall cannot be an Asyncify
				// suspension point.  fork/vfork must go through `linux.fork`.
				return -E.ENOSYS;
			case 221: // execve(path, argv, envp): load a wasm image from the VFS
				return sysExecve(a1, a2, a3);
			case 260: // wait4(pid, status, options, rusage)
				return sysWait4(a1, a2, a3, a4);
			case 129: // kill(pid, sig)
				return sysSignalSend(a2, a1);
			case 130: // tkill(tid, sig) -- musl wasm32 raise(3) uses this
				return sysSignalSend(a2, proc.pid, a1);
			case 131: // tgkill(tgid, tid, sig)
				return sysSignalSend(a3, a1, a2);
			case 134: // rt_sigaction(sig, act, old, sigsetsize)
				return sysRtSigaction(a1, a2, a3, a4);
			case 133: // rt_sigsuspend(set, sigsetsize)
				return sysRtSigsuspend(a1, a2);
			case 135: // rt_sigprocmask(how, set, old, sigsetsize)
				return sysRtSigprocmask(a1, a2, a3, a4);
			case 160:
				return sysUname(a1);
			case 166: // umask (stub: the host umask is left untouched)
				return 0o022;
			case 172: // getpid
			case 178: // gettid
				return proc.pid;
			case 173: // getppid
				return proc.parentPid || 1;
			case 174: // getuid
			case 175: // geteuid
			case 176: // getgid
			case 177: // getegid
				return 0;

			/* ---- opt-in native spawn bridge (V1-V3) ---- */
			case 1000:
				return sysHostExec(a1, a2, a3, a4);

			/* ---- time ---- */
			case 102: // getitimer(which, cur_value)
				return sysGetitimer(a1, a2);
			case 103: // setitimer(which, new_value, old_value); also musl's alarm(2)
				return sysSetitimer(a1, a2, a3);
			case 113:
				return sysClockGettime32(a1, a2);
			case 116: // syslog(2): dmesg reads the kernel log ring
				return sysSyslog(a1, a2, a3);
			case 169:
				return sysGettimeofday(a1);
			case 179: // sysinfo(struct sysinfo *)
				return sysSysinfo(a1);
			case 403:
				return sysClockGettime64(a1, a2);

			/* ---- memory ---- */
			case 214: // brk
				return sysBrk(a1);
			case 215: // munmap
				return sysMunmap(a1, a2);
			case 222: // mmap(addr, len, prot, flags, fd, offset low word)
				return sysMmap(a1, a2, a3, a4, a5, a6);
			case 226: // mprotect (bookkeeping only; wasm has no page protections)
				return sysMprotect(a1, a2, a3);

			/* ---- misc ---- */
			case 244: // set_thread_area
				return sysSetThreadArea(a1);
			case 245: // wasm_get_args
				return sysWasmGetArgs(a1, a2);
			case 261:
				return sysPrlimit64(a1, a2, a3, a4);
			case 278:
				return sysGetrandom(a1, a2, a3);
			case 291: // statx: musl must fall back to fstat/newfstatat
				return -E.ENOSYS;
			case 412:
				return sysUtimensat(a1, a2, a3, a4, true);
			case 414:
				return sysPpoll(a1, a2, a3, a4, a5, true);
			case 439: // faccessat2
				return vfs.faccessat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));

			default:
				if (DEBUG) console.error(`[linux-host] unhandled syscall ${nr}`);
				return -E.ENOSYS;
		}
	}

	function sysReadlinkat(dirfd, pathPtr, bufPtr, bufsize) {
		bufsize = asI32(bufsize);
		if (bufsize < 0) return -E.EINVAL;
		const value = vfs.readlinkat(asI32(dirfd), readGuestString(pathPtr));
		const n = Math.min(value.length, bufsize);
		if (n > 0) putBytes(bufPtr, value.subarray(0, n));
		return n;
	}

	/*
	 * The import name `linux.syscall` has two guest shapes:
	 *   - musl / wasm32:   (i32×7) -> i32, asm-generic numbers, Number words;
	 *   - c6os-linux-abi:  (i64×7) -> i64, x86_64 numbers, BigInt words.
	 * The WebAssembly JS-API value conversion is strict per signature (an i64
	 * import needs BigInt in and out), and the caller's shape is visible in the
	 * arguments: a BigInt nr means the canonical c6os-linux-abi entry, so it
	 * gets the x64 dispatcher below and a BigInt result.  Number callers keep
	 * the exact old code path (asm-generic dispatch, VINTR prelude, Asyncify
	 * rewind): the musl/legacy behavior is unchanged.
	 */
	function syscall(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
		if (typeof nr !== 'bigint') {
			return syscallImpl(nr, a1, a2, a3, a4, a5, a6);
		}
		return BigInt(syscallX64(nr, a1, a2, a3, a4, a5, a6));
	}

	/*
	 * Canonical (c6os-linux-abi v0) subset: x86_64 numbers over the same VFS
	 * and helpers.  Only calls whose argument and struct shapes already match
	 * the x64 kernel buffer are wired here.  Deliberately NOT wired (honest
	 * -ENOSYS instead of a wasm32-shaped lie): fstat (musl's stat layout is
	 * ILP32, the canonical one is 144 bytes), ioctl/termios, mmap, signals and
	 * every other number.  check-probe.mjs (M0/M2) is the consumer of this
	 * subset.
	 */
	function syscallX64(nr, a1, a2, a3, a4, a5, a6) {
		void a5;
		void a6;
		host.sched.syscalls++;
		// Same Asyncify rewind rule as the legacy entry: a rewind that ends in
		// this import must be stopped here.
		if (asyncify && proc.ex.asyncify_get_state() === 2) {
			proc.ex.asyncify_stop_rewind();
		}
		const n = Number(BigInt.asIntN(64, nr));
		const num = (v) => Number(BigInt.asIntN(64, v)); // fd / pointer / flag word
		try {
			switch (n) {
				case 0: // read(fd, buf, count)
					return sysRead(num(a1), num(a2), num(a3));
				case 1: // write(fd, buf, count)
					return sysWrite(num(a1), num(a2), num(a3));
				case 3: // close(fd)
					return sysClose(num(a1));
				case 8: // lseek(fd, off:i64, whence)
					return Number(vfs.llseek(num(a1), BigInt.asIntN(64, a2), num(a3)));
				case 39: // getpid
				case 186: // gettid
					return proc.pid;
				case 53: // socketpair(domain, type, protocol, fds[2])
					return sysSocketpair(num(a1), num(a2), num(a3), num(a4));
				case 60: // exit
				case 231: // exit_group
					throw new GuestExit(num(a1) & 0xff);
				case 72: // fcntl(fd, cmd, arg)
					return sysFcntl(num(a1), num(a2), num(a3));
				case 79: // getcwd(buf, size): Linux returns the length with NUL
					return sysGetcwd(num(a1), num(a2));
				case 96: // gettimeofday(tv, tz)
					return sysGettimeofday(num(a1));
				case 228: // clock_gettime(clk, ts): x64 16-byte timespec
					return sysClockGettime64(num(a1), num(a2));
				case 257: // openat(dirfd, path, flags, mode)
					return vfs.openat(
						num(a1),
						readGuestString(num(a2)),
						num(a3),
						num(a4)
					);
				case 263: // unlinkat(dirfd, path, flags)
					return vfs.unlinkat(num(a1), readGuestString(num(a2)), num(a3));
				default:
					return -E.ENOSYS;
			}
		} catch (err) {
			if (err instanceof GuestExit || err instanceof ExecRequest ||
				err instanceof SignalTermination || err instanceof BudgetExceeded) throw err;
			if (err instanceof VfsError) return -err.errno;
			if (err instanceof RangeError) return -E.EFAULT;
			return -hostErrno(err);
		}
	}

	function syscallImpl(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
		host.sched.syscalls++;
		// The syscall import is Asyncify-instrumented so a blocking pipe read
		// can suspend here.  On rewind the guest calls this import again; the
		// rewind must be stopped inside the import, exactly like linux.fork.
		if (asyncify && proc.ex.asyncify_get_state() === 2) {
			proc.ex.asyncify_stop_rewind();
		}
		try {
			/*
			 * A terminal VINTR (0x03) is line-discipline input, not data for
			 * the foreground program.  ttyRead() can only take it while the
			 * guest is reading fd 0, but real kernels signal the foreground
			 * process as soon as the byte arrives.  ping(1) is the concrete
			 * case: it loops on its raw ICMP socket and never reads stdin, so
			 * a Ctrl+C typed while it runs must be consumed here.  The shim
			 * returns true only after consuming the byte, which also stops
			 * ttyRead()'s fallback from delivering the same interrupt twice.
			 */
			let pendingInterrupt = false;
			if (typeof fs.takePendingInterruptSync === 'function') {
				try {
					pendingInterrupt = fs.takePendingInterruptSync() === true;
				} catch {
					pendingInterrupt = false; // a controller probe must not break a syscall
				}
			}
			if (pendingInterrupt) {
				const sent = sysSignalSend(2, proc.pid, 0); // SIGINT
				if (sent < 0) return sent;
				return -E.EINTR;
			}
			/*
			 * An armed ITIMER_REAL is polled at the same boundary: its expiry
			 * raises SIGALRM through the ordinary signal path (handler runs
			 * here, or the signal stays pending if it is blocked), and the
			 * interrupted call reports EINTR exactly like the ^C case above.
			 * With no timer armed this is a map-size check and nothing else,
			 * so no syscall gains a wait it did not already have.
			 */
			if (fireDueTimers() > 0) return -E.EINTR;
			return dispatch(asI32(nr), a1, a2, a3, a4, a5, a6);
		} catch (err) {
			// A budget kill is a process death, never an errno: let it unwind
			// to runProcess() so it becomes SIGKILL/137 like any other kill.
			if (err instanceof GuestExit || err instanceof ExecRequest ||
				err instanceof SignalTermination || err instanceof BudgetExceeded) throw err;
			/*
			 * The browser TTY consumes VINTR (0x03) in the line discipline and
			 * reports EINTR plus the signal to deliver.  Turn it into a real
			 * SIGINT for this (the foreground) guest process: SIG_DFL throws
			 * SignalTermination above, a guest handler runs synchronously,
			 * and a blocked signal stays pending in proc.pendingSignals.
			 * The interrupt byte is already consumed, so never re-deliver it
			 * on the way back to user space.
			 */
			if (err instanceof VfsError && err.signal !== undefined) {
				const sent = sysSignalSend(err.signal, proc.pid, 0);
				if (sent < 0) return sent;
				return -E.EINTR;
			}
			let code;
			if (err instanceof VfsError) code = err.errno;
			else if (err instanceof RangeError) code = E.EFAULT;
			else code = hostErrno(err);
			if (DEBUG) {
				console.error(`[linux-host] syscall ${asI32(nr)} -> -${code}: ${err?.message ?? err}`);
			}
			return -code;
		} finally {
			/*
			 * A syscall ends the current budget window.  A blocking read can
			 * legitimately wait for seconds; charging that time to the loop
			 * that sits around it would make the checker report a wedge that
			 * is not there.  Only the edge counter restarts: `spentEdges`,
			 * `polls` and a pending `killed` decision are honest totals.
			 */
			proc.budget.edges = 0;
		}
	}

	/* ---- env.__budget: the H1 loop-back-edge check ----------------------- */
	/*
	 * Spliced in by tools/wasm-browser/instrument-budget.mjs after every `loop`
	 * opcode, so it runs once per iteration of every loop in the module.  It is
	 * the only thing that can interrupt a guest loop that makes no imports:
	 * wasm has no preemption, and neither the page nor this host can stop a
	 * running instance from outside without terminating the whole Worker --
	 * which would take the shell and every other process with it.
	 *
	 * Policy: notice first, kill only on an explicit request.
	 *   - a poll never kills a healthy process.  A legitimately long
	 *     computation keeps running: the poll only looks at real signals (a
	 *     kill request from the page, an expired `--timeout`, a pending VINTR);
	 *   - SIGKILL is the only kill issued from this path, so wait4 reports
	 *     WIFSIGNALED and the shell sees 137, exactly like `kill -9`;
	 *   - a ^C typed while the guest spins becomes a real SIGINT.  A guest that
	 *     ignores SIGINT (a backgrounded subshell does) keeps running, exactly
	 *     like Linux; the page's kill request is then the honest way out.
	 */
	function budgetPoll() {
		const budget = proc.budget;
		budget.edges = 0;
		budget.polls += 1;
		budget.spentEdges += BUDGET_QUANTUM;
		// Publish before anything can throw: this word is how the page tells
		// "the checker is alive and the app is really looping" from "nobody is
		// checking" while the Worker thread is wedged inside the guest.
		if (typeof fs.publishBudgetEdges === 'function') {
			try { fs.publishBudgetEdges(budget.spentEdges); } catch { /* diagnostics */ }
		}
		if (budget.killed) throw new BudgetExceeded(budget.reason || 'killed');
		if (host.deadlineMs && Date.now() >= host.deadlineMs) {
			budget.killed = true;
			budget.reason = 'timeout';
			throw new BudgetExceeded('run --timeout expired');
		}
		if (typeof fs.takeBudgetKill === 'function') {
			let kill = false;
			try { kill = fs.takeBudgetKill() === true; } catch { kill = false; }
			if (kill) {
				budget.killed = true;
				budget.reason = 'kill requested';
				throw new BudgetExceeded('kill requested by the page');
			}
		}
		if (typeof fs.takePendingInterruptSync === 'function') {
			let pending = false;
			try { pending = fs.takePendingInterruptSync() === true; } catch { pending = false; }
			if (pending) {
				// Same delivery path the syscall boundary uses: SIG_DFL ends the
				// process here, a guest handler runs, SIG_IGN is a real no-op.
				const sent = sysSignalSend(2, proc.pid, 0);
				if (sent < 0 && DEBUG) {
					console.error('[linux-host] budget SIGINT -> ' + sent);
				}
			}
		}
	}

	function budgetImport(n) {
		const budget = proc.budget;
		budget.edges += asI32(n) || 0;
		if (budget.edges < BUDGET_QUANTUM) return;
		budgetPoll();
	}

	/*
	 * Dedicated async import.  Asyncify can only unwind at imports it was
	 * built to instrument, so fork is NOT a syscall: a musl shim defines
	 * fork()/vfork() in terms of this import and the guest is passed through
	 * `wasm-opt --asyncify --pass-arg=asyncify-imports@linux.fork`.
	 *
	 * State 1 (unwinding) -> discard this pass's result; the host snapshots
	 * the process after `_start` unwinds.  State 2 (rewinding) -> stop the
	 * rewind *inside* the import so code after the fork call really runs, and
	 * return pid>0 (parent) or 0 (child).  State 0 -> start a new unwind for
	 * a later fork in the same process.
	 */
	function forkImport() {
		if (!asyncify) {
			// Plain (un-instrumented) module: run a copy of this memory as the
			// child right now.  It cannot preserve guest locals, so forkable
			// programs must use the Asyncify build.
			const snap = snapshotProcess(proc);
			const child = createProcess({
				bytes, module, vfs: cloneVfs(vfs), argv, env: guestEnv,
				parentPid: proc.pid, snapshot: snap, startMode: 'normal',
				execPath: proc.execPath,
				brkBytes: proc.brkBytes, mmapBytes: proc.mmapBytes,
			});
			child.signalTable = new Map(
				[...proc.signalTable].map(([sig, act]) => [sig, { ...act }])
			);
			child.signalMask = proc.signalMask;
			proc.children.push(child);
			child.exitCode = runProcess(child);
			return child.pid;
		}
		const state = proc.ex.asyncify_get_state();
		if (state === 2) {
			proc.ex.asyncify_stop_rewind();
			return proc.forkReturn;
		}
		proc.forkRequests.push(proc.pid);
		if (state === 0) proc.ex.asyncify_start_unwind(proc.asyncBuf);
		return -1; // discarded while unwinding
	}

	instance = new WebAssembly.Instance(module, {
		/*
		 * H1: the rewriter adds `(import "env" "__budget" (func (param i32)))`
		 * and one `call` per loop back edge.  Extra import namespaces are
		 * legal, so every module gets the same object whether or not it was
		 * instrumented; an instrumented module simply calls it.
		 */
		env: { __budget: budgetImport },
		linux: {
			syscall,
			get_thread_area: getThreadArea,
			fork: forkImport,
			// Explicit signal-disposition channel.  wasm32 function pointers
			// are table indices, so raw value 1 (SIG_IGN) collides with a
			// real handler at table index 1; guests can pass the kind here.
			sigaction: sysExplicitSigaction,
			get_sigaction: sysGetSigaction,
		},
	});
	proc.instance = instance;
	proc.ex = instance.exports;
	/* The linker-configured stack: the stack grows down from the initial
	 * __stack_pointer, so its value is the stack reservation this image
	 * declared.  Captured before any guest code runs (deliverSignal and
	 * restoreSnapshot move the pointer later). */
	const initialSp = instance.exports.__stack_pointer;
	proc.stackBytes = initialSp && typeof initialSp.value === 'number'
		? asU32(initialSp.value) : 0;
	/* Baseline for "grown past the boot reservation"; the Asyncify block below
	 * raises it to the real reservation (image + heap headroom + spill). */
	proc.reservedBaseBytes = instance.exports[memoryExport.name].buffer.byteLength;

	const heap = instance.exports.__heap_base;
	if (heap && typeof heap.value === 'number') {
		heapBase = asU32(heap.value);
		brkPointer = heapBase;
	}

	const start = instance.exports._start;
	if (typeof start !== 'function') {
		throw new Error("module does not export a callable '_start'");
	}

	if (asyncify) {
		// Reserve a scratch region for Asyncify's spill stack above everything
		// the guest might allocate.  `start_unwind(data)` reads [data] = end of
		// spill area, [data+4] = start, so both must be inside linear memory.
		// Crucially, malloc/brk and mmap must not be allowed to grow over those
		// two header words: git allocates heavily before its first fork, and
		// an overwritten header traps `unreachable` inside start_unwind.
		const mem = instance.exports[memoryExport.name];
		const heapHeadroom = 64 * 1024 * 1024;
		const buf = Math.ceil(
			(Math.max(mem.buffer.byteLength, 2 * 1024 * 1024) + heapHeadroom) / PAGE_SIZE
		) * PAGE_SIZE;
		const needPages = Math.ceil((buf + ASYNCIFY_SCRATCH) / PAGE_SIZE);
		const havePages = mem.buffer.byteLength / PAGE_SIZE;
		if (needPages > havePages) mem.grow(needPages - havePages);
		proc.asyncBuf = buf;
		brkLimit = buf;
		mmapArena = Math.ceil((buf + ASYNCIFY_SCRATCH) / PAGE_SIZE) * PAGE_SIZE;
		mmapNext = mmapArena;
		proc.reservedBaseBytes = mem.buffer.byteLength;
		initAsyncifyArea(proc);
	}

	proc.start = start;
	// /proc/<pid>/maps: wasm linear memory is one real, contiguous mapping;
	// there are no host pages behind individual guest ranges to describe.
	proc.guestMaps = () => {
		const end = byteLength();
		const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
		return `${hex(0)}-${hex(end)} rw-p 00000000 00:00 0 [wasm-linear-memory]\n`;
	};
	return proc;
	}

	// /proc/<pid>/exe should name the guest-visible executable path, not the
	// host path the CLI was given.
	const rootGuestExe = (() => {
		if (options.exePath) return options.exePath;
		const rel = path.relative(vfs.root, path.resolve(wasmPath));
		if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
			return '/' + rel.split(path.sep).join('/');
		}
		return '/' + path.basename(wasmPath);
	})();

	const root = createProcess({
		pid: 1,
		bytes,
		module,
		vfs,
		argv,
		env: guestEnv,
		execPath: rootGuestExe,
	});
	runProcess(root);
	// The root image itself can execve() (ash's last-command optimisation).
	// Follow the replacement so its output/exit status are not dropped, then
	// keep advancing children while the root is blocked on them.
	let finalRoot = root;
	while (finalRoot.state === 'replaced' && finalRoot.replacedBy) finalRoot = finalRoot.replacedBy;
	while (finalRoot.state !== 'done' && host.runnable.length) {
		pump();
		while (finalRoot.state === 'replaced' && finalRoot.replacedBy) finalRoot = finalRoot.replacedBy;
	}
	// A signal death uses the shell convention (128 + signal); wait4 uses
	// finalRoot.termSignal directly, so keep both representations distinct.
	return finalRoot.termSignal ? 128 + finalRoot.termSignal : (finalRoot.exitCode ?? 0);
}

/* ------------------------------------------------------------------------ */

const invokedAsCli =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	const args = process.argv.slice(2);
	let root = process.env.WASM_LINUX_ROOT ?? process.cwd();
	let timeoutMs = 0;
	let instrument = false;
	let moduleArg = null;
	const guestArgs = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		// Host options are recognized only before the module.  Everything after
		// the module path belongs to the guest, so `apk --root / ...` cannot
		// silently change the host's sandbox root.
		if (!moduleArg) {
			if (arg === '--root') {
				root = args[++i];
				continue;
			}
			if (arg.startsWith('--root=')) {
				root = arg.slice('--root='.length);
				continue;
			}
			if (arg === '--instrument') {
				instrument = true;
				continue;
			}
			if (arg === '--timeout') {
				timeoutMs = Number(args[++i]);
				continue;
			}
			if (arg.startsWith('--timeout=')) {
				timeoutMs = Number(arg.slice('--timeout='.length));
				continue;
			}
			moduleArg = arg;
			continue;
		}
		guestArgs.push(arg);
	}

	if (!moduleArg) {
		console.error(
			'usage: node tools/wasm-linux/linux-host.mjs [--root DIR] [--timeout MS] ' +
			'<module.wasm> [args...]'
		);
		process.exit(2);
	}

	try {
		let instrumenter = null;
		if (instrument) {
			/* Same rewriter the browser uses.  Opt-in here because a plain Node
			 * host runs one module and must not silently pay 13 % on guest
			 * loops; the browser page has a kill policy that needs it. */
			const mod = await import('../wasm-browser/instrument-budget.mjs');
			instrumenter = (bytes) => mod.instrumentModule(bytes, { validate: true });
		}
		const budgetSink = {};
		const code = runWasm(path.resolve(moduleArg), {
			root,
			argv: [path.basename(moduleArg), ...guestArgs],
			instrument: instrumenter,
			budgetSink,
			timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0,
			verbose: process.env.WASM_LINUX_HOST_QUIET !== '1',
		});
		if (instrument && budgetSink.exec) {
			const b = budgetSink.exec;
			process.stderr.write('[linux-host] budget: ' + b.path + ', ' +
				b.modules.length + ' module(s), ' + b.loops + ' loops, ' +
				b.elapsedMs + ' ms' +
				(b.failures.length
					? ', refused ' + b.failures.length + ': ' +
						b.failures.map((f) => f.path + ' (' + f.reason + ')').join('; ')
					: '') + '\n');
		}
		process.exitCode = code;
	} catch (err) {
		console.error(err?.stack ?? String(err));
		process.exitCode = 1;
	}
}