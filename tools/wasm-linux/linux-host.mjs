#!/usr/bin/env node
/*
 * Node host for wasm32-linux modules built against the tombl/musl wasm32
 * sysroot in tools/wasm-linux/.
 *
 * ABI, deliberately not WASI:
 *   - the guest imports `linux.syscall(n, a1..a6)` (asm-generic / wasm32
 *     syscall numbers, 32-bit `long`, return >= 0 or -errno);
 *   - it also imports `linux.get_thread_area()` (musl's `__get_tp`);
 *   - execution starts by calling the exported `_start`; `_Exit` ends it via
 *     SYS_exit_group/SYS_exit, which the host turns into a thrown sentinel.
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
 *   57 close             61 getdents64        62 _llseek
 *   63 read              64 write            65 readv
 *   66 writev            73 ppoll            78 readlinkat
 *   79 newfstatat        80 fstat            82 fsync
 *   83 fdatasync         88 utimensat        93 exit
 *   94 exit_group        96 set_tid_address 113 clock_gettime
 *   124 sched_yield    134 rt_sigaction    135 rt_sigprocmask
 *   160 uname           166 umask           169 gettimeofday
 *   172 getpid          173 getppid         174..177 get*id
 *   178 gettid          214 brk             244 set_thread_area
 *   245 wasm_get_args   261 prlimit64       278 getrandom
 *   291 statx -> -ENOSYS (musl then falls back to fstat/newfstatat)
 *   403 clock_gettime64 412 utimensat_time64 414 ppoll_time64
 *   439 faccessat2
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
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	Vfs,
	VfsError,
	errno as E,
	hostErrno,
} from './vfs.mjs';

const PAGE_SIZE = 65536;

const DEBUG = process.env.WASM_LINUX_DEBUG === '1';

/* Guest-side kernel struct sizes (musl wasm32 / asm-generic). */
const KSTAT_SIZE = 104;
const UTSNAME_SIZE = 390;
const TERMIOS_SIZE = 60;
const WINSIZE_SIZE = 8;
const TIMESPEC64_SIZE = 16;
const TIMESPEC32_SIZE = 8;
const TIMEVAL_SIZE = 16;
const POLLFD_SIZE = 8;
const IOVEC_SIZE = 8;
const RLIMIT64_SIZE = 16;

const POLLIN = 0x0001;
const POLLPRI = 0x0002;
const POLLOUT = 0x0004;
const POLLNVAL = 0x0020;
const POLLRDNORM = 0x0040;
const POLLWRNORM = 0x0100;

const TCGETS = 0x5401;
const TIOCGWINSZ = 0x5413;
const FIONREAD = 0x541b;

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
 * @returns {number} process exit code requested by the guest
 */
export function runWasm(wasmPath, options = {}) {
	const argv = options.argv ?? [path.basename(wasmPath)];
	const guestEnv = options.env ?? {};
	const verbose = options.verbose ?? true;

	const bytes = fs.readFileSync(wasmPath);
	const module = new WebAssembly.Module(bytes);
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

	let instance = null;
	let threadArea = 0;
	let fallbackThreadArea = 0;
	let heapBase = 0;
	let brkPointer = 0;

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
		return vfs.write(asI32(fd), getBytes(ptr, len));
	}

	function sysRead(fd, ptr, len) {
		len = asI32(len);
		if (len < 0) return -E.EINVAL;
		checkRange(ptr, len);
		if (len === 0) return 0;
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
				n = vfs.write(asI32(fd), getBytes(bufPtr, bufLen));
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
			const buf = Buffer.allocUnsafe(bufLen);
			let n;
			try {
				n = vfs.read(asI32(fd), buf);
			} catch (err) {
				if (total > 0) return total;
				throw err;
			}
			if (n > 0) putBytes(bufPtr, buf.subarray(0, n));
			total += n;
			if (n < bufLen) break;
		}
		return total;
	}

	function sysClose(fd) {
		return vfs.close(asI32(fd));
	}

	/* ---- lseek: musl wasm32 uses SYS__llseek --------------------------- */

	function sysLlseek(fd, high, low, resultPtr, whence) {
		const offset = (BigInt(asI32(high)) << 32n) | BigInt(asU32(low));
		const next = vfs.llseek(asI32(fd), offset, asI32(whence));
		checkRange(resultPtr, 8);
		view().setBigInt64(asU32(resultPtr), next, true);
		return 0;
	}

	/* ---- stat ---------------------------------------------------------- */

	function sysFstat(fd, statPtr) {
		const kstat = vfs.fstat(asI32(fd));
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

	/* ---- uname / ids / limits ------------------------------------------ */

	function sysUname(ptr) {
		checkRange(ptr, UTSNAME_SIZE);
		const buf = Buffer.alloc(UTSNAME_SIZE);
		const fields = ['Linux', 'wasm-linux', '6.0.0-wasm32', '#1 SMP wasm-linux', 'wasm32', ''];
		fields.forEach((field, index) => buf.write(field, index * 65, 64, 'utf8'));
		putBytes(ptr, buf);
		return 0;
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

	function defaultTermios() {
		const buf = Buffer.alloc(TERMIOS_SIZE);
		buf.writeUInt32LE(0o400 | 0o2000, 0); // iflag: ICRNL|IXON
		buf.writeUInt32LE(0o1 | 0o4, 4); // oflag: OPOST|ONLCR
		buf.writeUInt32LE(0o60 | 0o200, 8); // cflag: CS8|CREAD
		buf.writeUInt32LE(0o1 | 0o2 | 0o10 | 0o20 | 0o40 | 0o1000 | 0o4000, 12);
		buf[17 + 4] = 1; // c_cc[VEOF] (VEOF == 4)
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

	function sysIoctl(fd, request, ptr) {
		fd = asI32(fd);
		request = asU32(request);
		const hostFd = vfs.stdFd(fd);
		switch (request) {
			case TCGETS: {
				if (hostFd < 0 || !isTtyHostFd(hostFd)) return -E.ENOTTY;
				putBytes(ptr, defaultTermios());
				return 0;
			}
			case TIOCGWINSZ: {
				if (hostFd < 0) return -E.ENOTTY;
				putBytes(ptr, ioctlWinsize());
				return 0;
			}
			case FIONREAD: {
				putBytes(ptr, Buffer.alloc(4));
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
			case 3: // F_GETFL
				return vfs.flagsOf(fd);
			case 4: // F_SETFL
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
					revents = events & (POLLIN | POLLPRI | POLLOUT | POLLRDNORM | POLLWRNORM);
				}
			}
			view().setInt16(base + 6, revents, true);
			if (revents) ready++;
		}
		if (ready === 0) {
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

	/* ---- brk(2) -------------------------------------------------------- */

	function sysBrk(addr) {
		addr = asU32(addr);
		if (addr === 0) return asI32(brkPointer);
		if (!brkPointer) return -E.ENOSYS;
		if (addr < heapBase) return -E.ENOMEM;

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
		// Raw Linux brk(2) returns the new program break; the libc wrapper
		// turns that into 0/-1.  musl-wasm32 never issues this syscall.
		return asI32(brkPointer);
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
			case 134: // rt_sigaction
			case 135: // rt_sigprocmask
				return 0;
			case 160:
				return sysUname(a1);
			case 166: // umask (stub: the host umask is left untouched)
				return 0o022;
			case 172: // getpid
			case 173: // getppid
			case 178: // gettid
				return 1;
			case 174: // getuid
			case 175: // geteuid
			case 176: // getgid
			case 177: // getegid
				return 0;

			/* ---- time ---- */
			case 113:
				return sysClockGettime32(a1, a2);
			case 169:
				return sysGettimeofday(a1);
			case 403:
				return sysClockGettime64(a1, a2);

			/* ---- misc ---- */
			case 214:
				return sysBrk(a1);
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

	function syscall(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
		try {
			return dispatch(asI32(nr), a1, a2, a3, a4, a5, a6);
		} catch (err) {
			if (err instanceof GuestExit) throw err;
			let code;
			if (err instanceof VfsError) code = err.errno;
			else if (err instanceof RangeError) code = E.EFAULT;
			else code = hostErrno(err);
			if (DEBUG) {
				console.error(`[linux-host] syscall ${asI32(nr)} -> -${code}: ${err?.message ?? err}`);
			}
			return -code;
		}
	}

	instance = new WebAssembly.Instance(module, {
		linux: {
			syscall,
			get_thread_area: getThreadArea,
		},
	});

	const heap = instance.exports.__heap_base;
	if (heap && typeof heap.value === 'number') {
		heapBase = asU32(heap.value);
		brkPointer = heapBase;
	}

	const start = instance.exports._start;
	if (typeof start !== 'function') {
		throw new Error("module does not export a callable '_start'");
	}

	try {
		start();
		return 0;
	} catch (err) {
		if (err instanceof GuestExit) return err.code;
		throw err;
	}
}

/* ------------------------------------------------------------------------ */

const invokedAsCli =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	const args = process.argv.slice(2);
	let root = process.env.WASM_LINUX_ROOT ?? process.cwd();
	let moduleArg = null;
	const guestArgs = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--root') {
			root = args[++i];
			continue;
		}
		if (arg.startsWith('--root=')) {
			root = arg.slice('--root='.length);
			continue;
		}
		if (!moduleArg) moduleArg = arg;
		else guestArgs.push(arg);
	}

	if (!moduleArg) {
		console.error('usage: node tools/wasm-linux/linux-host.mjs [--root DIR] <module.wasm> [args...]');
		process.exit(2);
	}

	try {
		const code = runWasm(path.resolve(moduleArg), {
			root,
			argv: [path.basename(moduleArg), ...guestArgs],
			verbose: process.env.WASM_LINUX_HOST_QUIET !== '1',
		});
		process.exitCode = code;
	} catch (err) {
		console.error(err?.stack ?? String(err));
		process.exitCode = 1;
	}
}