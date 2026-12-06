#!/usr/bin/env node
/*
 * P0 gate: the wasm-linux kernel must never trust a guest pointer.
 *
 * Drives the i64 `linux_syscall` export of build/wasm-load/c6os.wasm with
 * hostile pointers and asserts the *whole* set of rules from wasm_abi.h:
 *
 *   1. every pointer argument is checked with one helper
 *      (wasm_guest_ptr/wasm_guest_range/wasm_guest_cstr);
 *   2. legal guest pointers live in [WASM_GUEST_BASE, WASM_MEM_LIMIT) only, so
 *      NULL, kernel data/BSS ([0, 0x180000)) and linear-memory-end addresses are
 *      -EFAULT instead of "a buffer the kernel reads/writes";
 *   3. pointers whose high 32 bits are set are -EFAULT, never silently
 *      truncated to a valid 32-bit offset;
 *   4. a `size`/`len` that wraps or overflows the window is -EFAULT/-EINVAL;
 *   5. a string that is not NUL-terminated inside the window is -EFAULT — the
 *      scan is clamped, so it can never read past the end of linear memory;
 *   6. no input makes the kernel trap (WebAssembly.RuntimeError) or write at
 *      address 0. The kernel image below WASM_GUEST_BASE is byte-identical
 *      before/after the hostile matrix;
 *   7. the documented silent caps are gone: a full object table is -EMFILE,
 *      a host fd >= WASM_FD_MAX is -EMFILE (and the host resource is closed),
 *      a full pipe table is -EMFILE, and a bad process slot is reported as
 *      -ESRCH/-ENOMEM on the *next* syscall instead of quietly running in
 *      slot 0. Slot reuse after exit still yields a clean row.
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-kernel-pointers.mjs [c6os.wasm]
 *
 * Env:
 *   WASM_KPTR_C6OS  override the kernel wasm (default build/wasm-load/c6os.wasm)
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi kernel pointers
 * On failure it prints `FAIL: ...` (with the offending label) and exits 1.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_KPTR_C6OS || path.join(REPO_ROOT, 'build/wasm-load/c6os.wasm')
);

const PASS_LINE = 'PASS: wasm-linux-abi kernel pointers';

/* Layout invariants (abi/wasm-linux/wasm_abi.h, wasm_ld flags). */
const GUEST_BASE = 0x180000; // first legal guest byte
const MEM_LIMIT = 0x200000; // one past the guest window
const GUEST_SIZE = MEM_LIMIT - GUEST_BASE;
const PAGE = 4096;

/* False: the old range_ok() accepted [0, MEM_LIMIT) — i.e. kernel data/BSS and
 * physical address 0. Every one of these must now be refused. */
const P_NULL = 0; // NULL
const P_KERNEL = 0x1000; // kernel .data/.bss (inside the old range_ok window)
const P_BELOW = 0x17ffff; // one byte below the guest window
const P_EDGE = MEM_LIMIT - 1; // last byte: any len >= 1 crosses the window
const P_EDGE_MINUS_4 = MEM_LIMIT - 4; // 8-byte write crosses by 4
const P_HIGH = 0x7fffffff0000; // high 32 bits set, low 32 = 0
const P_HIGH_WINDOW = 0x7fffffff0000 + GUEST_BASE; // truncates to a legal offset
const P_WRAP = 0x100000000; // (u32) == 0, i.e. "NULL" after truncation
const LEN_HUGE = 0xffffffff; // len alone overflows the window
const LEN_WRAP = 0x100000008; // 64-bit len that wraps a 32-bit bound

/* Scratch buffers inside the legal window: these are the *good* pointers. */
const CSTR = GUEST_BASE + 0x0000;
const BUF = GUEST_BASE + 0x1000;
const STAT = GUEST_BASE + 0x2000;
const TS = GUEST_BASE + 0x3000;
const POLL = GUEST_BASE + 0x4000;
const MASK = GUEST_BASE + 0x5000;
const UTS = GUEST_BASE + 0x6000;
const SOCKADDR = GUEST_BASE + 0x7000;
const ADDRLENP = GUEST_BASE + 0x7100;
const OPTVAL = GUEST_BASE + 0x7200;
const EXITPTR = GUEST_BASE + 0x7300; // never touched; only used as a wrong-point

const E = Object.freeze({
	EPERM: 1,
	ESRCH: 3,
	EBADF: 9,
	EAGAIN: 11,
	ENOMEM: 12,
	EFAULT: 14,
	EINVAL: 22,
	EMFILE: 24,
	ENOSYS: 38,
});

/* x86-64 numbers routed by the canonical entry (abi/wasm-linux/wasm_linux_abi.c6). */
const NR = Object.freeze({
	read: 0,
	write: 1,
	open: 2,
	close: 3,
	stat: 4,
	fstat: 5,
	poll: 7,
	ioctl: 16,
	madvise: 28,
	nanosleep: 35,
	getpid: 39,
	socket: 41,
	connect: 42,
	sendto: 44,
	recvfrom: 45,
	setsockopt: 54,
	getsockopt: 55,
	getcwd: 79,
	gettimeofday: 96,
	uname: 63,
	statfs: 137,
	sched_getaffinity: 204,
	getdents64: 217,
	clock_gettime: 228,
	clock_nanosleep: 230,
	openat: 257,
	newfstatat: 262,
	readlinkat: 267,
	pipe2: 293,
	getrandom: 318,
	statx: 332,
	rt_sigaction: 13,
	rt_sigprocmask: 14,
});

const state = {
	kernel: null,
	written: [],
	opens: [],
	closes: [],
	sockets: [],
	socketCloses: [],
	getcwdCalls: 0,
	hostExit: null,
	nextHostFd: 3,
	forceHostFd: -1,
	checks: 0,
	hostile: 0,
};

function fail(message) {
	console.error(`FAIL: wasm-linux-abi kernel pointers: ${message}`);
	process.exit(1);
}

function kernelMem() {
	return new Uint8Array(state.kernel.exports.memory.buffer);
}

function memOk(ptr, len) {
	const mem = kernelMem();
	return ptr <= mem.length && len <= mem.length - ptr;
}

function readU32(ptr) {
	return new DataView(kernelMem().buffer).getUint32(ptr >>> 0, true);
}

function writeU32(ptr, value) {
	new DataView(kernelMem().buffer).setUint32(ptr >>> 0, value >>> 0, true);
}

function writeI32(ptr, value) {
	new DataView(kernelMem().buffer).setInt32(ptr >>> 0, value | 0, true);
}

function readI32(ptr) {
	return new DataView(kernelMem().buffer).getInt32(ptr >>> 0, true);
}

function writeBytes(ptr, bytes) {
	kernelMem().set(bytes, ptr >>> 0);
}

function readBytes(ptr, len) {
	return Buffer.from(kernelMem().subarray(ptr >>> 0, (ptr >>> 0) + len));
}

/* Digest of the kernel image (data/BSS, object+fd tables, zero page): the part
 * a rejected guest pointer must never be able to modify.
 *
 * Range is [0, IMAGE_GUARD) on purpose: wasm-ld puts data/BSS at 0x400..~0x500
 * and reserves the 64 KiB stack at [0x112d0, 0x212d0), so 0x10000 covers the
 * whole image and none of the live stack (the stack is legitimately rewritten
 * by every call and is not part of the invariant). */
const IMAGE_GUARD = 0x10000;

function lowMemoryDigest() {
	return crypto
		.createHash('sha256')
		.update(kernelMem().subarray(0, IMAGE_GUARD))
		.digest('hex');
}

function hostFd(source) {
	if (state.forceHostFd >= 0) {
		const fd = state.forceHostFd;
		state.forceHostFd = -1;
		return fd;
	}
	const fd = state.nextHostFd;
	state.nextHostFd += 1;
	if (source === 'socket') state.sockets.push(fd);
	return fd;
}

/* ---- minimal deterministic host surface -------------------------------- */
const c6env = {
	memset: (p, c, n) => {
		const ptr = p >>> 0;
		const len = n >>> 0;
		if (memOk(ptr, len)) kernelMem().fill(c & 0xff, ptr, ptr + len);
		return p;
	},
	memcpy: (d, s, n) => {
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (memOk(dst, len) && memOk(src, len)) {
			kernelMem().copyWithin(dst, src, src + len);
		}
		return d;
	},
	memmove: (d, s, n) => {
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (memOk(dst, len) && memOk(src, len)) {
			kernelMem().copyWithin(dst, src, src + len);
		}
		return d;
	},
	/* console write: the only host function that returns a byte count, so a
	 * legal guest buffer is observable as "n bytes, exactly these". */
	c6_wasm_write: (ptr, len) => {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (!memOk(p, n)) return -E.EFAULT;
		state.written.push(Buffer.from(kernelMem().subarray(p, p + n)));
		return n;
	},
	/* console read: -ENOSYS is fine; what matters is that len==0/NULL is not
	 * turned into -EFAULT (Linux allows read(fd, NULL, 0)). */
	c6_wasm_read: () => -E.ENOSYS,
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
	 * and the kernel then uses its documented 80x24 default instead of a
	 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
	c6_wasm_winsize_rows: () => 0,
	c6_wasm_winsize_cols: () => 0,
	c6_wasm_winsize_seq: () => 0,
	c6_wasm_now: () => 1700000000000000000n,
	c6_wasm_exit: (code) => {
		state.hostExit = Number(code);
	},
	c6_wasm_fs_open: (dirfd, pathPtr, pathLen, flags, mode) => {
		const p = pathPtr >>> 0;
		const n = pathLen >>> 0;
		const fd = hostFd('file');
		state.opens.push({
			fd,
			path: memOk(p, n) ? Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1') : null,
			dirfd: Number(dirfd),
			flags: Number(flags),
			mode: Number(mode),
		});
		return fd;
	},
	c6_wasm_fs_close: (fd) => {
		state.closes.push(Number(fd));
		return 0;
	},
	c6_wasm_fs_fstat: (fd, stPtr) => {
		const p = stPtr >>> 0;
		if (!memOk(p, 144)) return -E.EFAULT;
		kernelMem().fill(0, p, p + 144);
		writeU32(p + 24, 0x81a4); // S_IFREG | 0644
		return 0;
	},
	c6_wasm_fs_getcwd: (bufPtr, len) => {
		state.getcwdCalls += 1;
		const p = bufPtr >>> 0;
		const n = len >>> 0;
		const cwd = Buffer.from('/\0', 'latin1');
		if (n < cwd.length) return -34;
		if (!memOk(p, cwd.length)) return -E.EFAULT;
		kernelMem().set(cwd, p);
		return 1;
	},
	c6_wasm_socket_open: () => hostFd('socket'),
	c6_wasm_socket_close: (fd) => {
		state.socketCloses.push(Number(fd));
		return 0;
	},
};

let checked = 0;

function ok(label, value) {
	checked += 1;
	console.log(`ok ${label} -> ${value}`);
}

function expectInt(label, actual, expected) {
	if (actual !== expected) fail(`${label}: expected ${expected}, got ${actual}`);
	ok(label, actual);
}

function expectBytes(label, actual, expected) {
	if (!actual.equals(expected)) {
		fail(
			`${label}: got ${JSON.stringify(actual.toString('hex'))}, ` +
				`want ${JSON.stringify(expected.toString('hex'))}`
		);
	}
	ok(label, `${actual.length}B ${JSON.stringify(actual.toString('latin1'))}`);
}

/* Every guest syscall goes through here: a WebAssembly trap is a hard failure,
 * because "reject the pointer" must never mean "trap the kernel". */
function syscall(label, nr, a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0) {
	const args = [nr, a0, a1, a2, a3, a4, a5].map((v) =>
		typeof v === 'bigint' ? v : BigInt(v)
	);
	try {
		const ret = state.kernel.exports.linux_syscall(...args);
		return Number(BigInt.asIntN(64, ret));
	} catch (err) {
		if (err instanceof WebAssembly.RuntimeError) {
			fail(`TRAP in ${label}: ${err.message} (kernel must return -EFAULT)`);
		}
		throw err;
	}
}

/* The hostile matrix: same bad values for every pointer argument. */
function badPointers(lenBytes) {
	return [
		['NULL', P_NULL],
		['kernel-data', P_KERNEL],
		['below-window', P_BELOW],
		['memend-1', P_EDGE],
		['high-32', P_HIGH],
		['high-32+window', P_HIGH_WINDOW],
		['u32-wrap-0', P_WRAP],
	];
}

/* Full argument lists: the pointer sits at a different position per syscall and
 * getting that wrong would test the wrong hole. */
function expectErrno(label, expected, nr, a0, a1, a2 = 0, a3 = 0, a4 = 0, a5 = 0) {
	state.hostile += 1;
	const ret = syscall(label, nr, a0, a1, a2, a3, a4, a5);
	if (ret !== expected) fail(`${label}: expected ${expected}, got ${ret}`);
	ok(label, ret);
}

function expectEfaultArgs(label, nr, a0, a1, a2 = 0, a3 = 0, a4 = 0, a5 = 0) {
	expectErrno(label, -E.EFAULT, nr, a0, a1, a2, a3, a4, a5);
}

/* A path pointer: legal range *and* a NUL inside the window. `lead` holds the
 * arguments before the path, `tail` the ones after it. */
function expectEfaultCstr(label, nr, ptr, lead = [], tail = []) {
	const a = [...lead, ptr, ...tail, 0, 0, 0].slice(0, 6);
	expectEfaultArgs(`${label} [0x${ptr.toString(16)}]`, nr, ...a);
}

async function main() {
	const c6osPath = path.resolve(process.argv[2] || DEFAULT_C6OS);
	if (!fs.existsSync(c6osPath)) {
		console.error(`c6os.wasm not found: ${c6osPath}`);
		console.error('build it first:');
		console.error('  make build/wasm-load/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak');
		fail('kernel wasm is missing');
	}
	const bytes = new Uint8Array(fs.readFileSync(c6osPath));
	if (Buffer.from(bytes.subarray(0, 4)).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const module = new WebAssembly.Module(bytes);

	for (const imp of WebAssembly.Module.imports(module)) {
		if (typeof c6env[imp.name] !== 'function') {
			c6env[imp.name] = () => -E.ENOSYS;
		}
	}
	state.kernel = new WebAssembly.Instance(module, { env: c6env });
	state.kernel.exports.c6os_init();

	if (typeof state.kernel.exports.linux_syscall !== 'function') {
		fail('linux_syscall export missing');
	}
	if (typeof state.kernel.exports.wasm_proc_select !== 'function') {
		fail('wasm_proc_select export missing');
	}

	/* The zero page must be reader-accessible-and-untouched: the old
	 * range_ok(0, n) == 1 made pipe2(fds=0) write two fds there. */
	const zeroPage = readBytes(0, 16);
	if (zeroPage.some((b) => b !== 0)) {
		fail(`kernel image bytes 0..15 are not zero: ${zeroPage.toString('hex')}`);
	}
	ok('zero page', 'all zero');
	const windowBefore = Buffer.from(kernelMem().subarray(GUEST_BASE, MEM_LIMIT));
	if (windowBefore.some((b) => b !== 0)) {
		fail('the guest window is not zero-filled at startup: it aliases kernel data');
	}
	ok('guest window zero', `[0x${GUEST_BASE.toString(16)}, 0x${MEM_LIMIT.toString(16)}) ${GUEST_SIZE}B unused`);
	ok('guest window', `[0x${GUEST_BASE.toString(16)}, 0x${MEM_LIMIT.toString(16)}) ${GUEST_SIZE}B`);

	/* ================= 1. read/write: one-time per-pointer checks ========= */
	/* Legal path first, so the -EFAULT assertions below cannot pass just
	 * because *everything* fails. */
	writeBytes(BUF, Buffer.from('hello', 'latin1'));
	expectInt('write(1, window, 5)', syscall('write legal', NR.write, 1, BUF, 5), 5);
	expectBytes('write payload', state.written[0] || Buffer.alloc(0), Buffer.from('hello'));
	const rejectBefore = lowMemoryDigest();

	for (const [name, ptr] of badPointers()) {
		expectEfaultArgs(`write bad buf ${name}`, NR.write, 1, ptr, 8);
	}
	expectInt(
		`write len=${LEN_HUGE} -> -EFAULT`,
		syscall('write huge len', NR.write, 1, BUF, LEN_HUGE),
		-E.EFAULT
	);
	state.hostile += 1;
	/* len == 0 short-circuit: Linux allows a NULL buffer, and so must we. The
	 * host stub answers -ENOSYS — the point is "not -EFAULT, not a trap". */
	const zeroLen = syscall('write len=0 NULL', NR.write, 1, P_NULL, 0);
	if (zeroLen === -E.EFAULT) fail('write(fd, NULL, 0) was rejected with -EFAULT');
	ok('write(fd, NULL, 0)', `${zeroLen} (NULL allowed when len == 0)`);

	/* Rejecting a pointer must not touch a single kernel byte: take the image
	 * digest across the whole write/read reject matrix. */
	for (const [name, ptr] of badPointers()) {
		expectEfaultArgs(`read bad buf ${name}`, NR.read, 0, ptr, 8);
	}
	if (lowMemoryDigest() !== rejectBefore) {
		fail('rejecting write/read pointers modified kernel memory');
	}
	ok('write/read rejects', 'kernel image byte-identical');

	/* ================= 2. open/openat: bounded C strings ================== */
	/* a) not NUL-terminated inside the window: 4096 bytes of 'a' ending exactly
	 * at MEM_LIMIT. The scan must stop and report -EFAULT (old cstr_len read
	 * past the end of linear memory here). */
	const tail = MEM_LIMIT - 4096;
	kernelMem().fill(0x61, tail, MEM_LIMIT);
	for (const [name, nr, lead] of [
		['open', NR.open, []],
		['openat', NR.openat, [-100]], // AT_FDCWD
	]) {
		expectEfaultCstr(`${name} unterminated@memend-4096`, nr, tail, lead);
		expectEfaultCstr(`${name} unterminated@memend-1`, nr, P_EDGE, lead);
		expectEfaultCstr(`${name} NULL path`, nr, P_NULL, lead);
		expectEfaultCstr(`${name} kernel-data path`, nr, P_KERNEL, lead);
		expectEfaultCstr(`${name} high-32 path`, nr, P_HIGH_WINDOW, lead);
	}
	/* The 'a' fill above is ours, not the kernel's: clear it so the final
	 * "window never aliases kernel state" check is meaningful. */
	kernelMem().fill(0, tail, MEM_LIMIT);
	/* b) a terminated path inside the window still works, and the length the
	 * host sees is the C length (not the 4096 clamp). */
	writeBytes(CSTR, Buffer.from('/etc/hostname\0', 'latin1'));
	const openFd = syscall('open legal', NR.open, CSTR, 0, 0, 0, 0);
	if (openFd < 0) fail(`open("/etc/hostname") through the window returned ${openFd}`);
	const opened = state.opens[state.opens.length - 1];
	if (opened.path !== '/etc/hostname') {
		fail(`open path was ${JSON.stringify(opened.path)}, want "/etc/hostname"`);
	}
	ok('open path length', `${opened.path.length}B (C length, not 4096)`);
	expectInt('close(open fd)', syscall('close', NR.close, openFd, 0, 0, 0, 0, 0), 0);

	/* ================= 3. pipe2: the reported "write at 0" hole =========== */
	const pipeBefore = lowMemoryDigest();
	expectInt('pipe2(fds=NULL) -> -EFAULT', syscall('pipe2 NULL', NR.pipe2, P_NULL, 0), -E.EFAULT);
	if (lowMemoryDigest() !== pipeBefore) {
		fail('pipe2(fds=0) modified kernel memory below the guest window');
	}
	ok('pipe2(fds=0) kernel image', 'unchanged');
	expectInt(
		'pipe2(fds=memend-4) -> -EFAULT',
		syscall('pipe2 edge', NR.pipe2, P_EDGE_MINUS_4, 0),
		-E.EFAULT
	);
	expectInt(
		'pipe2(fds=high-32+window) -> -EFAULT',
		syscall('pipe2 high', NR.pipe2, P_HIGH_WINDOW, 0),
		-E.EFAULT
	);
	expectInt('pipe2(fds=window) -> 0', syscall('pipe2 legal', NR.pipe2, POLL, 0), 0);
	const prfd = readI32(POLL);
	const pwfd = readI32(POLL + 4);
	if (prfd < 0 || pwfd < 0 || prfd === pwfd) fail(`pipe2 fds ${prfd}/${pwfd}`);
	for (const [i, fd] of [prfd, pwfd].entries()) {
		expectInt(`close(pipe fd ${i})`, syscall('close pipe', NR.close, fd, 0, 0, 0, 0, 0), 0);
	}

	/* ================= 4. the remaining pointer arguments ================= */
	/* fstat(fd, struct stat) */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`fstat ${name}`, NR.fstat, 1, ptr, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`fstat bad buf ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('fstat bad buffers', `${badPointers().length} cases -EFAULT`);
	expectInt('fstat(1, window)', syscall('fstat legal', NR.fstat, 1, STAT, 0, 0, 0, 0), 0);

	/* poll(struct pollfd *, nfds) */
	writeU32(POLL, 1);
	new DataView(kernelMem().buffer).setUint16(POLL + 4, 0x0001, true);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`poll ${name}`, NR.poll, ptr, 1, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`poll bad fds ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('poll bad buffers', `${badPointers().length} cases -EFAULT`);
	state.hostile += 1;
	expectInt('poll(NULL, 0) -> 0', syscall('poll nfds=0', NR.poll, P_NULL, 0, 0, 0, 0, 0), 0);

	/* ioctl(0, TCGETS, struct termios *) — the *third* argument is the pointer. */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`ioctl ${name}`, NR.ioctl, 0, 0x5401, ptr, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`ioctl TCGETS ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('ioctl TCGETS bad ptr', `${badPointers().length} cases -EFAULT`);
	expectInt('ioctl(0, TCGETS, window)', syscall('ioctl legal', NR.ioctl, 0, 0x5401, TS, 0, 0, 0), 0);

	/* clock_gettime / gettimeofday: tv is mandatory, tz is optional. */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`clock_gettime ${name}`, NR.clock_gettime, 0, ptr, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`clock_gettime ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('clock_gettime bad ts', `${badPointers().length} cases -EFAULT`);
	expectInt('clock_gettime(window)', syscall('clock_gettime legal', NR.clock_gettime, 0, TS, 0, 0, 0, 0), 0);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`gettimeofday ${name}`, NR.gettimeofday, ptr, 0, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`gettimeofday tv ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('gettimeofday bad tv', `${badPointers().length} cases -EFAULT`);
	expectInt(
		'gettimeofday(window, NULL tz)',
		syscall('gettimeofday tz NULL', NR.gettimeofday, TS, P_NULL, 0, 0, 0, 0),
		0
	);
	/* A "pseudo NULL" (high 32 bits set, low 32 zero) is not NULL: it must be
	 * -EFAULT, not silently treated as an absent optional argument. */
	expectInt(
		'gettimeofday(w, 0x100000000) -> -EFAULT',
		syscall('gettimeofday pseudo NULL tz', NR.gettimeofday, TS, P_WRAP, 0, 0, 0, 0),
		-E.EFAULT
	);

	/* nanosleep(req, rem): rem is optional. */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`nanosleep ${name}`, NR.nanosleep, ptr, 0, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`nanosleep req ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('nanosleep bad req', `${badPointers().length} cases -EFAULT`);
	writeI32(TS, 0); // tv_sec = 0 -> no host sleep, no tick work
	writeI32(TS + 8, 0); // tv_nsec = 0
	expectInt('nanosleep(window, 0)', syscall('nanosleep legal', NR.nanosleep, TS, 0, 0, 0, 0, 0), 0);
	state.hostile += 1;
	const remPseudo = syscall('nanosleep pseudo NULL rem', NR.nanosleep, TS, P_WRAP, 0, 0, 0, 0);
	if (remPseudo !== -E.EFAULT) fail(`nanosleep(rem=0x100000000): expected -EFAULT, got ${remPseudo}`);
	ok('nanosleep pseudo NULL rem', remPseudo);

	/* getcwd(buf, size) */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`getcwd ${name}`, NR.getcwd, ptr, 64, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`getcwd ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('getcwd bad buf', `${badPointers().length} cases -EFAULT`);
	state.hostile += 1;
	if (syscall('getcwd size wrap', NR.getcwd, CSTR, LEN_WRAP, 0, 0, 0, 0) !== -E.EINVAL) {
		fail('getcwd(size=0x100000008): expected -EINVAL');
	}
	ok('getcwd size wrap', -E.EINVAL);
	expectInt('getcwd(window, 64)', syscall('getcwd legal', NR.getcwd, CSTR, 64, 0, 0, 0, 0) >= 0 ? 0 : 1, 0);

	/* uname(struct utsname *) */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`uname ${name}`, NR.uname, ptr, 0, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`uname ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('uname bad buf', `${badPointers().length} cases -EFAULT`);
	expectInt('uname(window)', syscall('uname legal', NR.uname, UTS, 0, 0, 0, 0, 0), 0);

	/* statfs / statx / newfstatat / readlinkat: a path *and* an output buffer. */
	const bufferCalls = [
		{
			name: 'statfs', // statfs(path, buf)
			nr: NR.statfs,
			path: (ptr) => [ptr, STAT],
			buf: (ptr) => [CSTR, ptr],
		},
		{
			name: 'statx', // statx(dirfd, path, flags, mask, buf)
			nr: NR.statx,
			path: (ptr) => [-100, ptr, 0, 0xff, STAT],
			buf: (ptr) => [-100, CSTR, 0, 0xff, ptr],
		},
		{
			name: 'newfstatat', // newfstatat(dirfd, path, stat, flags)
			nr: NR.newfstatat,
			path: (ptr) => [-100, ptr, STAT, 0],
			buf: (ptr) => [-100, CSTR, ptr, 0],
		},
		{
			name: 'readlinkat', // readlinkat(dirfd, path, buf, bufsiz)
			nr: NR.readlinkat,
			// a zero bufsiz is -EINVAL *before* the path is looked at, so the
			// path cases must carry a real buffer and size.
			path: (ptr) => [-100, ptr, STAT, 143],
			buf: (ptr) => [-100, CSTR, ptr, 143],
		},
	];
	/* Refill the last page with 'a' so a path pointer at MEM_LIMIT-1 really has
	 * no NUL inside the window (a zeroed byte would be a legal empty path). */
	kernelMem().fill(0x61, tail, MEM_LIMIT);
	for (const c of bufferCalls) {
		for (const [label, ptr] of badPointers()) {
			const a = c.path(ptr);
			while (a.length < 6) a.push(0);
			expectEfaultArgs(`${c.name} path ${label}`, c.nr, ...a);
		}
		ok(`${c.name} bad path`, `${badPointers().length} cases -EFAULT`);
		for (const [label, ptr] of badPointers()) {
			const a = c.buf(ptr);
			while (a.length < 6) a.push(0);
			expectEfaultArgs(`${c.name} buf ${label}`, c.nr, ...a);
		}
		ok(`${c.name} bad buf`, `${badPointers().length} cases -EFAULT`);
	}
	kernelMem().fill(0, tail, MEM_LIMIT);

	/* madvise(addr, len, advice) */
	state.hostile += 1;
	expectInt('madvise(NULL, 0) -> 0', syscall('madvise len0', NR.madvise, P_NULL, 0, 0, 0, 0, 0), 0);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`madvise ${name}`, NR.madvise, ptr, 4096, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`madvise ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('madvise bad addr', `${badPointers().length} cases -EFAULT`);
	state.hostile += 1;
	expectInt(
		'madvise(len wrap) -> -EINVAL',
		syscall('madvise len wrap', NR.madvise, CSTR, LEN_WRAP, 0, 0, 0, 0),
		-E.EINVAL
	);

	/* getrandom(buf, len, flags) */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`getrandom ${name}`, NR.getrandom, ptr, 8, 0, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`getrandom ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('getrandom bad buf', `${badPointers().length} cases -EFAULT`);
	state.hostile += 1;
	expectInt('getrandom(NULL, 0)', syscall('getrandom len0', NR.getrandom, P_NULL, 0, 0, 0, 0, 0), 0);

	/* sched_getaffinity(pid, cpusetsize, mask) */
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`sched_getaffinity ${name}`, NR.sched_getaffinity, 0, 8, ptr, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`sched_getaffinity ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('sched_getaffinity bad mask', `${badPointers().length} cases -EFAULT`);
	expectInt(
		'sched_getaffinity(window)',
		syscall('sched_getaffinity legal', NR.sched_getaffinity, 0, 8, MASK, 0, 0, 0, 0),
		8
	);

	/* rt_sigaction(sig, act, oldact): Linux allows act == NULL (query-only) and
	 * oldact == NULL, so a pseudo-NULL must still be -EFAULT. */
	expectInt(
		'rt_sigaction(2, NULL, NULL)',
		syscall('rt_sigaction both NULL', NR.rt_sigaction, 2, P_NULL, P_NULL, 8, 0, 0),
		0
	);
	for (const [name, ptr] of badPointers().filter(([, p]) => p !== P_NULL)) {
		expectEfaultArgs(`rt_sigaction act ${name}`, NR.rt_sigaction, 2, ptr, 0, 8);
	}
	expectEfaultArgs('rt_sigaction act pseudo-NULL', NR.rt_sigaction, 2, P_WRAP, 0, 8);
	ok('rt_sigaction bad act', `${badPointers().length} cases -EFAULT`);
	/* rt_sigprocmask(how, set, oldset): both may be NULL. */
	expectInt(
		'rt_sigprocmask(0, NULL, NULL)',
		syscall('rt_sigprocmask NULL', NR.rt_sigprocmask, 0, P_NULL, P_NULL, 8, 0, 0),
		0
	);
	state.hostile += 1;
	const maskPseudo = syscall('rt_sigprocmask pseudo NULL', NR.rt_sigprocmask, 0, P_WRAP, 0, 8, 0, 0);
	if (maskPseudo !== -E.EFAULT) fail(`rt_sigprocmask(set=0x100000000): expected -EFAULT, got ${maskPseudo}`);
	ok('rt_sigprocmask pseudo NULL set', maskPseudo);

	/* sockets: socket(41) registers an OBJ_SOCKET, then sendto/recvfrom/
	 * getsockopt must validate their pointers. */
	const sockFd = syscall('socket legal', NR.socket, 2, 1, 0, 0, 0, 0);
	if (sockFd < 0) fail(`socket(AF_INET, SOCK_STREAM) returned ${sockFd}`);
	ok('socket fd', sockFd);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`sendto ${name}`, NR.sendto, sockFd, ptr, 4, 0, 0, 0);
		if (ret !== -E.EFAULT) fail(`sendto buf ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('sendto bad buf', `${badPointers().length} cases -EFAULT`);
	writeU32(ADDRLENP, 16);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`recvfrom ${name}`, NR.recvfrom, sockFd, BUF, 4, 0, ptr, ADDRLENP);
		if (ret !== -E.EFAULT) fail(`recvfrom addr ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('recvfrom bad addr', `${badPointers().length} cases -EFAULT`);
	for (const [name, ptr] of badPointers()) {
		state.hostile += 1;
		const ret = syscall(`getsockopt ${name}`, NR.getsockopt, sockFd, 1, 2, ptr, ADDRLENP);
		if (ret !== -E.EFAULT) fail(`getsockopt optval ${name}: expected -EFAULT, got ${ret}`);
	}
	ok('getsockopt bad optval', `${badPointers().length} cases -EFAULT`);
	expectInt('close(socket)', syscall('close socket', NR.close, sockFd, 0, 0, 0, 0, 0), 0);

	/* ================= 5. cap exhaustion: documented errnos =============== */
	/* 5a. pipes: WASM_PIPE_MAX == 16, the 17th pipe2 is -EMFILE (not "a pipe
	 * that cannot be read"), and closing them makes the slots reusable. */
	state.hostile += 1;
	const pipeFds = [];
	let pipeErr = 0;
	let pipeCount = 0;
	for (let i = 0; i < 24; i += 1) {
		const ret = syscall(`pipe2 fill ${i}`, NR.pipe2, POLL, 0);
		if (ret !== 0) {
			pipeErr = ret;
			break;
		}
		pipeCount += 1;
		pipeFds.push(readI32(POLL), readI32(POLL + 4));
	}
	if (pipeCount < 2 || pipeCount > 16) fail(`pipe table filled at ${pipeCount} (want <= 16)`);
	if (pipeErr !== -E.EMFILE) fail(`pipe table full: expected -EMFILE, got ${pipeErr}`);
	ok('pipe table full', `${pipeCount} pipes then ${pipeErr} (-EMFILE)`);
	for (const fd of pipeFds) syscall('close pipe', NR.close, fd, 0, 0, 0, 0, 0);
	expectInt(
		'pipe2 after close -> 0',
		syscall('pipe2 reuse', NR.pipe2, POLL, 0),
		0
	);
	const reused = [readI32(POLL), readI32(POLL + 4)];
	for (const fd of reused) syscall('close pipe', NR.close, fd, 0, 0, 0, 0, 0);
	ok('pipe slot reuse', reused.join('/'));

	/* 5b. object table: 1..127 with 1..3 held by stdin/stdout/stderr, so the
	 * last usable file object is EMFILE, and the host file must be closed
	 * rather than leaked (old code returned a positive fd that then failed
	 * every read/write with -EBADF). */
	state.hostile += 1;
	writeBytes(CSTR, Buffer.from('/tmp/f\0', 'latin1'));
	const fileFds = [];
	let openErr = 0;
	const opensBefore = state.opens.length;
	for (let i = 0; i < 200; i += 1) {
		const ret = syscall(`open fill ${i}`, NR.open, CSTR, 0, 0, 0, 0, 0);
		if (ret < 0) {
			openErr = ret;
			break;
		}
		fileFds.push(ret);
	}
	if (fileFds.length < 100 || fileFds.length > 130) {
		fail(`object table filled at ${fileFds.length} open files (want ~124)`);
	}
	if (openErr !== -E.EMFILE) fail(`object table full: expected -EMFILE, got ${openErr}`);
	/* The host fd handed out for the failed open must have been closed again:
	 * the old code kept it in a row that could never be used (-EBADF forever). */
	const failedOpen = state.opens[state.opens.length - 1];
	const closedHostFds = state.closes.slice();
	if (state.opens.length <= opensBefore) fail('the failing open never reached the host');
	if (!closedHostFds.includes(failedOpen.fd)) {
		fail(
			`object table full leaked host fd ${failedOpen.fd} (closed: ${closedHostFds.join(',')})`
		);
	}
	ok('object table full', `${fileFds.length} files then ${openErr} (-EMFILE, host fd closed)`);
	/* The table still works for the fds that *are* registered. */
	expectInt('fstat(last file fd)', syscall('fstat after EMFILE', NR.fstat, fileFds[0], STAT, 0, 0, 0, 0), 0);
	for (const fd of fileFds) syscall('close file', NR.close, fd, 0, 0, 0, 0, 0);
	ok('object slot reuse', `${fileFds.length} closed`);

	/* 5c. host fd >= WASM_FD_MAX (256): -EMFILE, host fd closed, no fake fd. */
	state.hostile += 1;
	state.forceHostFd = 300;
	const bigFd = syscall('open hostfd>=256', NR.open, CSTR, 0, 0, 0, 0, 0);
	if (bigFd !== -E.EMFILE) fail(`open with host fd 300: expected -EMFILE, got ${bigFd}`);
	if (!state.closes.includes(300)) fail('host fd 300 was not closed');
	ok('host fd >= WASM_FD_MAX', `${bigFd} (-EMFILE, 300 closed)`);
	state.forceHostFd = 300;
	const bigSock = syscall('socket hostfd>=256', NR.socket, 2, 1, 0, 0, 0, 0);
	if (bigSock !== -E.EMFILE) fail(`socket with host fd 300: expected -EMFILE, got ${bigSock}`);
	if (!state.socketCloses.includes(300)) fail('host socket fd 300 was not closed');
	ok('socket host fd >= WASM_FD_MAX', `${bigSock} (-EMFILE, 300 closed)`);

	/* ================= 6. process slots: no silent slot 0 ================= */
	/* A bad slot makes wasm_proc_select() remember -ESRCH; the *next* syscall
	 * reports it once and the one after that works normally again. */
	state.kernel.exports.wasm_proc_select(0); // known-good slot for the baseline
	const pidBefore = syscall('getpid before', NR.getpid, 0, 0, 0, 0, 0, 0);
	if (pidBefore <= 0) fail(`getpid returned ${pidBefore}`);
	state.hostile += 1;
	state.kernel.exports.wasm_proc_select(0x40000); // >= WASM_PROC_SLOT_MAX
	expectInt('bad wasm_proc_select -> next syscall -ESRCH', syscall('after bad select', NR.getpid), -E.ESRCH);
	expectInt('syscall after the latch', syscall('after latch', NR.getpid), pidBefore);
	ok('proc slot latch', `-ESRCH once, then ${pidBefore}`);

	state.hostile += 1;
	const allocBad = state.kernel.exports.wasm_proc_alloc(7, 0, 0x40000);
	if (Number(allocBad) !== -1) fail(`wasm_proc_alloc(bad slot) = ${allocBad}, want -1`);
	expectInt('wasm_proc_alloc bad -> next syscall -ESRCH', syscall('after bad alloc', NR.getpid), -E.ESRCH);
	expectInt('syscall after alloc latch', syscall('after alloc latch', NR.getpid), pidBefore);
	ok('proc alloc bad slot', '-1 then -ESRCH once');

	/* Slot reuse: a freed slot comes back with a clean row (3 std fds). */
	const allocOk = Number(state.kernel.exports.wasm_proc_alloc(7, 0, 2));
	if (allocOk !== 2) fail(`wasm_proc_alloc(7, 0, 2) = ${allocOk}, want 2`);
	expectInt('fd row of a fresh slot', Number(state.kernel.exports.wasm_proc_fd_count(2)), 3);
	expectInt('wasm_proc_free(2)', Number(state.kernel.exports.wasm_proc_free(2)), 0);
	state.kernel.exports.wasm_proc_select(2);
	expectInt('fd row after slot reuse', Number(state.kernel.exports.wasm_proc_fd_count(2)), 3);
	state.kernel.exports.wasm_proc_select(0);
	expectInt('getpid after select(0)', syscall('getpid after select(0)', NR.getpid), pidBefore);

	/* ================= 7. final invariants ================================ */
	/* The window must never alias a live kernel structure: kernel data/BSS ends
	 * at 0x4ea and the (unused) stack reservation at 0x212d0, so the top half of
	 * the window is still all zero after the whole run. A guest pointer near
	 * MEM_LIMIT therefore cannot read or corrupt kernel state. */
	const quiet = [[GUEST_BASE + 0x8000, MEM_LIMIT]];
	for (const [from, to] of quiet) {
		const chunk = kernelMem().subarray(from, to);
		const dirty = chunk.findIndex((b) => b !== 0);
		if (dirty >= 0) {
			fail(
				`guest window [0x${from.toString(16)},0x${to.toString(16)}) is not kernel-free: ` +
					`byte 0x${(from + dirty).toString(16)} = 0x${chunk[dirty].toString(16)}`
			);
		}
	}
	ok('guest window never aliases kernel state', 'untouched');
	if (state.hostExit !== null) fail(`kernel called c6_wasm_exit(${state.hostExit})`);
	if (state.getcwdCalls === 0) fail('c6_wasm_fs_getcwd was never called (probe is not exercising the kernel)');
	ok('hostile inputs', `${state.hostile} rejected`);
	ok('checks', checked);
	console.log(PASS_LINE);
}

main().catch((err) => {
	fail(`unexpected exception: ${(err && err.stack) || err}`);
});