#!/usr/bin/env node
/*
 * pipe(22)/pipe2(293) kernel gate for c6os.wasm.
 *
 * This drives the canonical i64 `linux_syscall` export directly (same host
 * surface as check-linux-syscall.mjs, with only the minimal deterministic
 * stubs) and checks the purely in-kernel memory pipe:
 *
 *   - pipe2(293, fds, 0) writes two valid, distinct fd i32s (little-endian);
 *   - write(wfd, "hi\n") then read(rfd, ...) returns exactly those bytes;
 *   - read on an empty pipe with a live writer is -EAGAIN (nonblocking);
 *   - read after the last writer is closed is 0 (EOF);
 *   - unsupported pipe2 flags are -EINVAL and a bad fds pointer is -EFAULT;
 *   - fstat(pipe fd) is S_IFIFO|0600;
 *   - poll on a pipe is computed in-kernel (never calls c6_wasm_poll_get);
 *   - write with no readers is -EPIPE, and pipe slots are recycled.
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-pipe2-kernel.mjs [c6os.wasm]
 *
 * Env:
 *   WASM_PIPE2_C6OS  override the kernel wasm (default build/wasm-load/c6os.wasm)
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi pipe2 kernel
 * On failure it prints `FAIL: ...` and exits 1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_PIPE2_C6OS || path.join(REPO_ROOT, 'build/wasm-load/c6os.wasm')
);

const PASS_LINE = 'PASS: wasm-linux-abi pipe2 kernel';
const KERNEL_MEM_LIMIT = 0x200000;

/* Kernel 2 MiB scratch block; the same range check-linux-syscall.mjs uses.
 * These are kernel linear-memory offsets, not guest pointers. */
const SCRATCH = 0x180000;
const PIPE_PTR = SCRATCH; // 2 × i32 fds
const PIPE_PTR2 = SCRATCH + 16;
const BUF_PTR = SCRATCH + 64; // read/write payload
const STAT_PTR = SCRATCH + 160; // 144-byte x64 struct stat
const POLL_PTR = SCRATCH + 384; // struct pollfd (8 bytes)
const BIG_BUF_PTR = SCRATCH + 512;

const E = Object.freeze({
	EBADF: 9,
	EFAULT: 14,
	EINVAL: 22,
	EAGAIN: 11,
	EPIPE: 32,
	ENOSYS: 38,
});

const state = {
	kernel: null,
	written: [],
	pollGetCalls: 0,
	hostExit: null,
};

function fail(message) {
	console.error(`FAIL: wasm-linux-abi pipe2 kernel: ${message}`);
	process.exit(1);
}

function kernelMem() {
	return new Uint8Array(state.kernel.exports.memory.buffer);
}

function kernelRangeOk(ptr, len) {
	const mem = kernelMem();
	return ptr <= mem.length && len <= mem.length - ptr;
}

/* Minimal deterministic c6_wasm_* surface. Anything not stated here is filled
 * with a -ENOSYS-shaped stub after the module import list is known. */
const c6env = {
	memset: (p, c, n) => {
		const ptr = p >>> 0;
		const len = n >>> 0;
		if (kernelRangeOk(ptr, len)) kernelMem().fill(c & 0xff, ptr, ptr + len);
		return p;
	},
	memcpy: (d, s, n) => {
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (kernelRangeOk(dst, len) && kernelRangeOk(src, len)) {
			kernelMem().copyWithin(dst, src, src + len);
		}
		return d;
	},
	memmove: (d, s, n) => {
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (kernelRangeOk(dst, len) && kernelRangeOk(src, len)) {
			kernelMem().copyWithin(dst, src, src + len);
		}
		return d;
	},
	c6_wasm_write: (ptr, len) => {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		state.written.push(Buffer.from(kernelMem().subarray(p, p + n)));
		return n;
	},
	c6_wasm_read: () => -E.ENOSYS,
	c6_wasm_now: () => 1700000000000000000n,
	c6_wasm_exit: (code) => {
		state.hostExit = Number(code);
	},
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
	 * and the kernel then uses its documented 80x24 default instead of a
	 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
	c6_wasm_winsize_rows: () => 0,
	c6_wasm_winsize_cols: () => 0,
	c6_wasm_winsize_seq: () => 0,
	c6_wasm_poll_get: () => {
		state.pollGetCalls += 1;
		return 0;
	},
	c6_wasm_fs_getcwd: (buf, len) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		const cwd = Buffer.from('/\0', 'latin1');
		if (n < cwd.length) return -34;
		if (!kernelRangeOk(p, cwd.length)) return -E.EFAULT;
		kernelMem().set(cwd, p);
		return 1;
	},
	c6_wasm_fs_lseek: () => -38n,
};

function readU32(ptr) {
	return new DataView(kernelMem().buffer).getUint32(ptr >>> 0, true);
}

function writeU32(ptr, value) {
	new DataView(kernelMem().buffer).setUint32(ptr >>> 0, value >>> 0, true);
}

function writeBytes(ptr, bytes) {
	kernelMem().set(bytes, ptr >>> 0);
}

function readBytes(ptr, len) {
	return Buffer.from(kernelMem().subarray(ptr >>> 0, (ptr >>> 0) + len));
}

let checked = 0;

function ok(label, value) {
	checked += 1;
	console.log(`ok ${label} -> ${value}`);
}

function expectInt(label, actual, expected) {
	if (actual !== expected) {
		fail(`${label}: expected ${expected}, got ${actual}`);
	}
	ok(label, actual);
}

function expectBytes(label, actual, expected) {
	if (!actual.equals(expected)) {
		fail(
			`${label}: got ${JSON.stringify(actual.toString('hex'))}, ` +
				`want ${JSON.stringify(expected.toString('hex'))}`
		);
	}
	ok(label, `${actual.length} bytes ${JSON.stringify(actual.toString('latin1'))}`);
}

async function main() {
	const c6osPath = path.resolve(process.argv[2] || DEFAULT_C6OS);
	if (!fs.existsSync(c6osPath)) {
		console.error(`c6os.wasm not found: ${c6osPath}`);
		console.error('build it first:');
		console.error('  make build/wasm-load/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak');
		fail('kernel wasm is missing');
	}
	const kernelBytes = new Uint8Array(fs.readFileSync(c6osPath));
	if (Buffer.from(kernelBytes.subarray(0, 4)).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const module = new WebAssembly.Module(kernelBytes);

	for (const imp of WebAssembly.Module.imports(module)) {
		if (typeof c6env[imp.name] !== 'function') {
			c6env[imp.name] = () => -E.ENOSYS;
		}
	}
	state.kernel = new WebAssembly.Instance(module, { env: c6env });
	state.kernel.exports.c6os_init();

	const call = (nr, a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0) => {
		const ret = state.kernel.exports.linux_syscall(
			...[nr, a0, a1, a2, a3, a4, a5].map((value) => BigInt(value))
		);
		return Number(BigInt.asIntN(64, ret));
	};

	const readFds = (ptr) => ({
		rfd: new DataView(kernelMem().buffer).getInt32(ptr >>> 0, true),
		wfd: new DataView(kernelMem().buffer).getInt32((ptr >>> 0) + 4, true),
	});

	/* ---- 1. pipe2: two valid, distinct fds ------------------------------- */
	expectInt('pipe2(fds, 0)', call(293, PIPE_PTR, 0), 0);
	const fds = readFds(PIPE_PTR);
	ok('pipe2 fds', `r=${fds.rfd} w=${fds.wfd}`);
	if (!Number.isInteger(fds.rfd) || !Number.isInteger(fds.wfd)) {
		fail(`pipe2 fds are not integers: ${JSON.stringify(fds)}`);
	}
	if (fds.rfd < 0 || fds.wfd < 0 || fds.rfd >= 256 || fds.wfd >= 256) {
		fail(`pipe2 fds out of range: ${JSON.stringify(fds)}`);
	}
	if (fds.rfd === fds.wfd) {
		fail(`pipe2 returned the same fd twice: ${fds.rfd}`);
	}
	checked += 1;

	/* ---- 2. write "hi\n", read it back ----------------------------------- */
	const payload = Buffer.from('hi\n', 'latin1');
	writeBytes(BUF_PTR, payload);
	expectInt('write(wfd, "hi\\n")', call(1, fds.wfd, BUF_PTR, payload.length, 0), 3);
	expectInt('read(rfd, buf, 8)', call(0, fds.rfd, BIG_BUF_PTR, 8, 0), 3);
	expectBytes('read payload', readBytes(BIG_BUF_PTR, 3), payload);
	expectInt('read empty pipe with writer -> -EAGAIN', call(0, fds.rfd, BIG_BUF_PTR, 8, 0), -E.EAGAIN);

	/* ---- 3. fstat: S_IFIFO | 0600 ---------------------------------------- */
	expectInt('fstat(rfd)', call(5, fds.rfd, STAT_PTR, 0, 0, 0), 0);
	const stMode = readU32(STAT_PTR + 24);
	const stNlink = readU32(STAT_PTR + 16);
	if (stMode !== (0x1000 | 0x180)) {
		fail(`fstat st_mode = 0x${stMode.toString(16)}, want 0x1180`);
	}
	if (stNlink !== 1) fail(`fstat st_nlink = ${stNlink}, want 1`);
	ok('fstat mode', `0o${(stMode & 0o7777).toString(8)} (S_IFIFO)`);

	/* ---- 4. poll is computed in-kernel ----------------------------------- */
	writeU32(POLL_PTR, fds.rfd >>> 0); // fd
	new DataView(kernelMem().buffer).setUint16(POLL_PTR + 4, 0x0001, true); // POLLIN
	new DataView(kernelMem().buffer).setUint16(POLL_PTR + 6, 0, true);
	expectInt('write poll byte', call(1, fds.wfd, BUF_PTR, 1, 0), 1);
	const pollBefore = state.pollGetCalls;
	expectInt('poll(read end with data)', call(7, POLL_PTR, 1, 0, 0, 0), 1);
	const revents = new DataView(kernelMem().buffer).getUint16(POLL_PTR + 6, true);
	if ((revents & 0x0001) === 0) fail(`poll revents = 0x${revents.toString(16)}, want POLLIN`);
	ok('poll revents', `0x${revents.toString(16)} POLLIN`);
	expectInt('read poll byte', call(0, fds.rfd, BIG_BUF_PTR, 8, 0), 1);
	if (state.pollGetCalls !== pollBefore) {
		fail('poll on a pipe called c6_wasm_poll_get');
	}
	ok('poll no host call', state.pollGetCalls);

	/* ---- 5. close writer -> EOF; POLLHUP on the read end ------------------ */
	expectInt('close(wfd)', call(3, fds.wfd, 0, 0, 0, 0), 0);
	expectInt('read after last writer -> EOF', call(0, fds.rfd, BIG_BUF_PTR, 8, 0), 0);
	new DataView(kernelMem().buffer).setUint16(POLL_PTR + 6, 0, true);
	expectInt('poll(read end after writer close)', call(7, POLL_PTR, 1, 0, 0, 0), 1);
	const hup = new DataView(kernelMem().buffer).getUint16(POLL_PTR + 6, true);
	if ((hup & 0x0010) === 0) fail(`poll revents = 0x${hup.toString(16)}, want POLLHUP`);
	ok('poll revents', `0x${hup.toString(16)} POLLHUP`);
	expectInt('close(rfd)', call(3, fds.rfd, 0, 0, 0, 0), 0);

	/* ---- 6. error paths --------------------------------------------------- */
	expectInt('pipe2 bad flags -> -EINVAL', call(293, PIPE_PTR2, 0x1), -E.EINVAL);
	expectInt('pipe2 bad pointer -> -EFAULT', call(293, 0xfffffff0, 0), -E.EFAULT);

	/* ---- 7. no readers -> -EPIPE ----------------------------------------- */
	expectInt('pipe2(fds2, O_NONBLOCK)', call(293, PIPE_PTR2, 0x800), 0);
	const fds2 = readFds(PIPE_PTR2);
	expectInt('close(reader)', call(3, fds2.rfd, 0, 0, 0, 0), 0);
	expectInt('write with no readers -> -EPIPE', call(1, fds2.wfd, BUF_PTR, 2, 0), -E.EPIPE);
	expectInt('close(writer)', call(3, fds2.wfd, 0, 0, 0, 0), 0);

	/* ---- 8. slot recycling: 20 create/close cycles > WASM_PIPE_MAX ------- */
	for (let i = 0; i < 20; i += 1) {
		if (call(293, PIPE_PTR2, 0) !== 0) {
			fail(`pipe2 create cycle ${i} failed (pipe slots not recycled)`);
		}
		const f = readFds(PIPE_PTR2);
		if (call(3, f.rfd, 0, 0, 0, 0) !== 0 || call(3, f.wfd, 0, 0, 0, 0) !== 0) {
			fail(`pipe2 close cycle ${i} failed`);
		}
	}
	ok('pipe slot recycling', '20 cycles');

	if (state.hostExit !== null) {
		fail(`kernel called c6_wasm_exit(${state.hostExit})`);
	}
	ok('checked', checked);
	console.log(PASS_LINE);
}

main().catch((err) => {
	fail(`unexpected exception: ${(err && err.stack) || err}`);
});
