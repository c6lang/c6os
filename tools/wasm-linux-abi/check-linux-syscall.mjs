#!/usr/bin/env node
/*
 * M2 gate: drive c6os.wasm's canonical i64 syscall export **directly**
 * (no synthetic guest, no host bridge, no cross-memory copy).
 *
 * The contract under test is the one `docs/x64lang-c6os-integration.md` M2 and
 * `docs/c6os-linux-abi.md` describe:
 *
 *   linux_syscall(i64 nr, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5) -> i64
 *   linux_exit_code() -> i64
 *
 *   - x86_64 Linux numbers, -errno returns, x64 struct layouts;
 *   - nr high 32 bits != 0 (negatives included) -> -EINVAL;
 *   - not in the whitelist -> -ENOSYS (never a legacy same-number forward);
 *   - pointer arguments are *kernel* linear-memory offsets; a bad one is
 *     -EFAULT, not a trap;
 *   - brk / rt_sigaction / rt_sigprocmask -> -ENOSYS (the legacy dispatcher's
 *     fake success must not leak through this entry);
 *   - socket client subset: 41/42/44/45/55 map to the legacy socket
 *     implementation (44 sendto -> legacy 46, 45 recvfrom -> legacy 47),
 *     while 43/46/47/48/49/50/51/52/53/54/288/299 stay -ENOSYS;
 *   - exit / exit_group only record the low 8 bits and return 0, so a host
 *     bridge can raise its GuestExit sentinel; `linux_exit_code()` reads it;
 *   - getcwd returns the Linux length *including* the trailing NUL.
 *
 * The host imports below are the same `env` (c6_wasm_*) surface the browser
 * worker and the guest harness provide, with deterministic answers: stdout is
 * captured into an array, cwd is "/", the wall clock is fixed.
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-linux-syscall.mjs [c6os.wasm]
 *
 * Env:
 *   WASM_LINUX_ABI_C6OS  override the kernel wasm (default
 *                        build/wasm-core/c6os.wasm)
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi canonical linux_syscall
 * On failure it prints `FAIL: ...` and exits 1.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_LINUX_ABI_C6OS || path.join(REPO_ROOT, 'build/wasm-core/c6os.wasm')
);

const PASS_LINE = 'PASS: wasm-linux-abi canonical linux_syscall';

const KERNEL_MEM_LIMIT = 0x200000; // abi/wasm-linux/wasm_abi.h: WASM_MEM_LIMIT
/* Scratch area the kernel's range_ok() accepts and the browser worker uses for
 * cross-memory copies (same 0x180000 block as run-x64lang-guest.mjs). */
const SCRATCH = 0x180000;
const TS_PTR = SCRATCH; // 16-byte timespec
const CWD_PTR = SCRATCH + 32; // getcwd buffer
const STAT_PTR = SCRATCH + 160; // 144-byte x64 struct stat
const WRITE_PTR = SCRATCH + 512; // write(2) source bytes

const E = Object.freeze({
	EBADF: 9,
	EFAULT: 14,
	EINVAL: 22,
	ENOSYS: 38,
	ERANGE: 34,
});

/* x86_64 numbers that must be rejected even though the *legacy* dispatcher
 * accepts some of them. */
const REJECT_NRS = new Map([
	[12, 'brk'],
	[13, 'rt_sigaction'],
	[14, 'rt_sigprocmask'],
	[43, 'accept'],
	[46, 'sendmsg'],
	[47, 'recvmsg'],
	[48, 'shutdown'],
	[49, 'bind'],
	[50, 'listen'],
	[51, 'getsockname'],
	[52, 'getpeername'],
	[53, 'socketpair'],
	[54, 'setsockopt'],
	[288, 'accept4'],
	[299, 'recvmmsg'],
]);

function fail(message) {
	console.error(`FAIL: wasm-linux-abi canonical linux_syscall: ${message}`);
	process.exit(1);
}

function hex(value) {
	return `0x${(value >>> 0).toString(16)}`;
}

/* ---------------- kernel host imports (deterministic) ---------------------- */

const state = {
	kernel: null,
	written: [], // every c6_wasm_write payload, in order
	writeCalls: 0,
	nowCalls: 0,
	hostExit: null, // set if the kernel calls c6_wasm_exit (it must not)
	getcwdCalls: 0,
	socketCalls: [], // fake c6_wasm_socket_* invocations, in order
	socketRecvPayload: Buffer.from('pong!', 'latin1'),
	traps: [],
};

let nowNanos = 1700000000n * 1000000000n; // 2023-11-14T22:13:20Z

function kernelMem() {
	return new Uint8Array(state.kernel.exports.memory.buffer);
}

function kernelRangeOk(ptr, len) {
	const mem = kernelMem();
	return ptr <= mem.length && len <= mem.length - ptr;
}

const c6env = {
	// clang -nostdlib lowers llvm.memset/memcpy/memmove to these imports.
	memset: (p, c, n) => {
		const mem = kernelMem();
		const ptr = p >>> 0;
		const len = n >>> 0;
		if (!kernelRangeOk(ptr, len)) return p;
		mem.fill(c & 0xff, ptr, ptr + len);
		return p;
	},
	memcpy: (d, s, n) => {
		const mem = kernelMem();
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (!kernelRangeOk(dst, len) || !kernelRangeOk(src, len)) return d;
		mem.copyWithin(dst, src, src + len);
		return d;
	},
	memmove: (d, s, n) => {
		const mem = kernelMem();
		const dst = d >>> 0;
		const src = s >>> 0;
		const len = n >>> 0;
		if (!kernelRangeOk(dst, len) || !kernelRangeOk(src, len)) return d;
		mem.copyWithin(dst, src, src + len);
		return d;
	},

	// Console writes are captured, never printed: the assertion is on bytes.
	c6_wasm_write: (ptr, len) => {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		state.written.push(Buffer.from(kernelMem().subarray(p, p + n)));
		state.writeCalls += 1;
		return n;
	},

	// No task/stdin in a standalone kernel instance.
	c6_wasm_read: () => -E.ENOSYS,

	c6_wasm_now: () => {
		state.nowCalls += 1;
		nowNanos += 1000000n; // +1ms, so tv_sec is nonzero and monotonic
		return nowNanos;
	},

	c6_wasm_exit: (code) => {
		state.hostExit = Number(code);
	},

	// Same ABI as web/host-worker.js fsGetcwd: writes "cwd\0", returns the
	// length WITHOUT the NUL.  The canonical entry must add the NUL itself.
	c6_wasm_fs_getcwd: (buf, len) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		const cwd = Buffer.from('/\0', 'latin1');
		state.getcwdCalls += 1;
		if (n < cwd.length) return -E.ERANGE;
		if (!kernelRangeOk(p, cwd.length)) return -E.EFAULT;
		kernelMem().set(cwd, p);
		return 1;
	},

	c6_wasm_poll_get: () => 0,

	c6_wasm_module_load: () => -E.ENOSYS,
	c6_wasm_module_start: () => -E.ENOSYS,
	c6_wasm_module_step: () => -E.ENOSYS,
	c6_wasm_module_exit: () => -E.ENOSYS,

	c6_wasm_fs_open: () => -E.ENOSYS,
	c6_wasm_fs_read: () => -E.ENOSYS,
	c6_wasm_fs_write: () => -E.ENOSYS,
	c6_wasm_fs_close: () => -E.ENOSYS,
	c6_wasm_fs_fstat: () => -E.ENOSYS,
	c6_wasm_fs_lseek: () => BigInt(-E.ENOSYS), // i64 return must be BigInt

	/* Socket host imports: deterministic fake transport. Every call is
	 * recorded so the gate can assert the canonical number mapping. */
	c6_wasm_socket_open: (domain, type, protocol) => {
		state.socketCalls.push({
			name: 'open',
			args: [domain >>> 0, type >>> 0, protocol >>> 0],
		});
		return 7;
	},
	c6_wasm_socket_connect: (fd, addr, addrlen) => {
		state.socketCalls.push({
			name: 'connect',
			args: [fd >>> 0, addr >>> 0, addrlen >>> 0],
		});
		return 0;
	},
	c6_wasm_socket_send: (...args) => {
		state.socketCalls.push({ name: 'send', args: args.map((v) => v >>> 0) });
		return -E.ENOSYS;
	},
	c6_wasm_socket_recv: (...args) => {
		state.socketCalls.push({ name: 'recv', args: args.map((v) => v >>> 0) });
		return -E.ENOSYS;
	},
	c6_wasm_socket_sendto: (fd, buf, len, flags, addr, addrlen) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const bytes = Buffer.from(kernelMem().subarray(p, p + n));
		state.socketCalls.push({
			name: 'sendto',
			args: [fd >>> 0, p, n, flags >>> 0, addr >>> 0, addrlen >>> 0],
			bytes,
		});
		return n;
	},
	c6_wasm_socket_recvfrom: (fd, buf, len, flags, addr, addrlenp) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const payload = state.socketRecvPayload.subarray(
			0,
			Math.min(n, state.socketRecvPayload.length)
		);
		kernelMem().set(payload, p);
		state.socketCalls.push({
			name: 'recvfrom',
			args: [fd >>> 0, p, n, flags >>> 0, addr >>> 0, addrlenp >>> 0],
			bytes: Buffer.from(payload),
		});
		return payload.length;
	},
	c6_wasm_socket_close: (fd) => {
		state.socketCalls.push({ name: 'close', args: [fd >>> 0] });
		return 0;
	},
	c6_wasm_getsockopt: (fd, level, optname, optval, optlen) => {
		const vp = optval >>> 0;
		const lp = optlen >>> 0;
		if (vp !== 0 && !kernelRangeOk(vp, 4)) return -E.EFAULT;
		if (lp !== 0 && !kernelRangeOk(lp, 4)) return -E.EFAULT;
		if (vp !== 0) writeU32(vp, 0x12345678);
		if (lp !== 0) writeU32(lp, 4);
		state.socketCalls.push({
			name: 'getsockopt',
			args: [fd >>> 0, level >>> 0, optname >>> 0, vp, lp],
		});
		return 0;
	},

	__c6_th_join_all: () => {},
};

/* ---------------- assertions ---------------------------------------------- */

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

function expectBig(label, actual, expected) {
	if (typeof actual !== 'bigint' || actual !== expected) {
		fail(`${label}: expected ${expected}n, got ${String(actual)}`);
	}
	ok(label, `${actual}n`);
}

function expectBytes(label, actual, expected) {
	if (!actual.equals(expected)) {
		fail(
			`${label}: got ${JSON.stringify(actual.toString('hex'))} ` +
				`(${JSON.stringify(actual.toString('latin1'))}), ` +
				`want ${JSON.stringify(expected.toString('hex'))}`
		);
	}
	ok(label, `${actual.length} bytes ${JSON.stringify(actual.toString('latin1'))}`);
}

function readI64(ptr) {
	const dv = new DataView(kernelMem().buffer, ptr, 8);
	return dv.getBigInt64(0, true);
}

function readU32(ptr) {
	const dv = new DataView(kernelMem().buffer, ptr, 4);
	return dv.getUint32(0, true);
}

function writeU32(ptr, value) {
	const dv = new DataView(kernelMem().buffer, ptr, 4);
	dv.setUint32(0, value >>> 0, true);
}

/* Assert the last fake host-socket invocation: exact import and exact
 * (already zero-extended u32) arguments. Returns the recorded call so a test
 * can inspect the bytes it copied. */
function expectSocketCall(label, name, expectedArgs) {
	const call = state.socketCalls[state.socketCalls.length - 1];
	if (!call || call.name !== name) {
		fail(
			`${label}: last host socket call was ${call ? call.name : 'none'}, ` +
				`want ${name}`
		);
	}
	const actual = call.args.map((value) => value >>> 0);
	const wanted = expectedArgs.map((value) => value >>> 0);
	if (
		actual.length !== wanted.length ||
		actual.some((value, index) => value !== wanted[index])
	) {
		fail(
			`${label}: ${name} args [${actual.join(', ')}], ` +
				`want [${wanted.join(', ')}]`
		);
	}
	ok(label, `${name}(${actual.join(', ')})`);
	return call;
}

/* ---------------- main ---------------------------------------------------- */

async function main() {
	const c6osPath = path.resolve(process.argv[2] || DEFAULT_C6OS);
	if (!fs.existsSync(c6osPath)) {
		console.error(`c6os.wasm not found: ${c6osPath}`);
		console.error('build it first:');
		console.error('  make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak');
		console.error('(the default c6c 0.6.7 toolchain has no wasm32 target; use c6.bak)');
		fail('kernel wasm is missing');
	}

	const kernelBytes = new Uint8Array(fs.readFileSync(c6osPath));
	if (Buffer.from(kernelBytes.subarray(0, 4)).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const module = new WebAssembly.Module(kernelBytes);
	const exportsList = WebAssembly.Module.exports(module).map((exp) => exp.name);
	console.log(`kernel=${c6osPath} bytes=${kernelBytes.length}`);
	console.log(`exports=${exportsList.join(',')}`);
	for (const wanted of ['memory', 'c6os_init', 'linux_syscall', 'linux_exit_code']) {
		if (!exportsList.includes(wanted)) {
			fail(`c6os.wasm does not export '${wanted}'`);
		}
	}

	for (const imp of WebAssembly.Module.imports(module)) {
		if (
			imp.module !== 'env' ||
			imp.kind !== 'function' ||
			typeof c6env[imp.name] !== 'function'
		) {
			fail(
				`c6os.wasm imports ${imp.module}.${imp.name} (${imp.kind}) ` +
					'but this gate does not provide it'
			);
		}
	}

	state.kernel = new WebAssembly.Instance(module, { env: c6env });

	/* 规范入口必须是 i64×7（nr + a0..a5）：wasm 导出函数的 length 反映参数
	 * 个数。少一个参数就意味着第 6 个系统调用参数被静默丢弃（M2 的 6 参
	 * 版本就是这么丢掉 a5 的），所以这里先于任何 syscall 断言它。 */
	const linuxSyscallArity = state.kernel.exports.linux_syscall.length;
	console.log(`linux_syscall_arity=${linuxSyscallArity}`);
	if (linuxSyscallArity !== 7) {
		fail(
			`linux_syscall export takes ${linuxSyscallArity} i64, ` +
				'expected 7 (nr + a0..a5)'
		);
	}
	checked += 1;

	const memory = state.kernel.exports.memory;
	if (!(memory instanceof WebAssembly.Memory)) {
		fail('c6os.wasm exports no linear memory');
	}
	if (memory.buffer.byteLength < KERNEL_MEM_LIMIT) {
		fail(
			`c6os memory is ${memory.buffer.byteLength} B, smaller than the ` +
				`${KERNEL_MEM_LIMIT} B ABI limit`
		);
	}
	state.kernel.exports.c6os_init();
	console.log(
		`kernel_init=ok memory=${memory.buffer.byteLength} ` +
			`imports=${WebAssembly.Module.imports(module).length}`
	);

	const call = (nr, a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0) => {
		const args = [nr, a0, a1, a2, a3, a4, a5].map((value) => BigInt(value));
		try {
			const ret = state.kernel.exports.linux_syscall(...args);
			return Number(BigInt.asIntN(64, ret));
		} catch (err) {
			state.traps.push(`${String(nr)}: ${(err && err.message) || err}`);
			throw err;
		}
	};
	const exitCode = () => {
		const ret = state.kernel.exports.linux_exit_code();
		if (typeof ret !== 'bigint') fail(`linux_exit_code returned ${typeof ret}`);
		return Number(ret);
	};

	/* ---- 1. nr high bits / unknown numbers ----------------------------- */
	expectInt('linux_syscall(nr=0x100000000)', call(0x100000000n), -E.EINVAL);
	expectInt('linux_syscall(nr=-1)', call(-1n), -E.EINVAL);
	expectInt('linux_syscall(nr=9999)', call(9999n), -E.ENOSYS);

	/* ---- 2. write(1): exact bytes through c6_wasm_write ----------------- */
	const payload = Buffer.from('canonical\n', 'latin1');
	kernelMem().set(payload, WRITE_PTR);
	state.written.length = 0;
	state.writeCalls = 0;
	expectInt(
		'write(1, buf, len)',
		call(1, 1, WRITE_PTR, payload.length, 0),
		payload.length
	);
	expectInt('write(1) c6_wasm_write calls', state.writeCalls, 1);
	expectBytes('write(1) captured bytes', Buffer.concat(state.written), payload);
	expectInt('write(1, bad-ptr, 64)', call(1, 1, 0xfffffff0, 64, 0), -E.EFAULT);
	expectInt(
		'write(1, buf, huge-len)',
		call(1, 1, WRITE_PTR, 0x7fffffff, 0),
		-E.EFAULT
	);
	expectInt('read(0, bad-ptr, 16)', call(0, 0, 0xffffffff, 16, 0), -E.EFAULT);
	expectInt('write(dead-fd, buf, 1)', call(1, 77, WRITE_PTR, 1, 0), -E.EBADF);

	/* ---- 3. clock_gettime(228): 16-byte x64 timespec ------------------- */
	kernelMem().fill(0xaa, TS_PTR, TS_PTR + 16);
	expectInt('clock_gettime(REALTIME)', call(228, 0, TS_PTR), 0);
	const sec = readI64(TS_PTR);
	const nsec = readI64(TS_PTR + 8);
	console.log(`clock_gettime sec=${sec} nsec=${nsec} now_calls=${state.nowCalls}`);
	if (sec <= 0n) fail(`clock_gettime tv_sec=${sec} is not positive`);
	if (nsec < 0n || nsec >= 1000000000n) {
		fail(`clock_gettime tv_nsec=${nsec} out of range`);
	}
	ok('clock_gettime wrote 16-byte timespec', `${sec}s ${nsec}ns`);

	/* ---- 4. getcwd(79): return includes the trailing NUL ---------------- */
	kernelMem().fill(0xaa, CWD_PTR, CWD_PTR + 64);
	const cwdRet = call(79, CWD_PTR, 64);
	expectInt('getcwd(buf, 64)', cwdRet, 2);
	const cwd = Buffer.from(kernelMem().subarray(CWD_PTR, CWD_PTR + cwdRet));
	expectBytes('getcwd captured bytes', cwd, Buffer.from('/\0', 'latin1'));
	expectInt('getcwd(buf, size=0)', call(79, CWD_PTR, 0), -E.EINVAL);
	expectInt('getcwd(buf, size=4097)', call(79, CWD_PTR, 4097), -E.EINVAL);
	expectInt('getcwd(bad-ptr, 64)', call(79, 0xfffff000, 64), -E.EFAULT);
	if (state.getcwdCalls < 1) fail('c6_wasm_fs_getcwd was never called');

	/* ---- 5. fstat(5, tty-fd): 144-byte x64 struct stat ------------------ */
	kernelMem().fill(0xaa, STAT_PTR, STAT_PTR + 144);
	expectInt('fstat(1, st)', call(5, 1, STAT_PTR), 0);
	let untouched = 0;
	for (let i = 0; i < 144; i += 1) {
		if (kernelMem()[STAT_PTR + i] === 0xaa) untouched += 1;
	}
	if (untouched !== 0) {
		fail(`fstat wrote only ${144 - untouched}/144 bytes (0xaa left behind)`);
	}
	const mode = readU32(STAT_PTR + 24);
	if (mode !== (0x2000 | 0o666)) {
		fail(`fstat st_mode=${hex(mode)}, want ${hex(0x2000 | 0o666)}`);
	}
	ok('fstat wrote 144-byte x64 stat', `st_mode=${hex(mode)} st_nlink=${readI64(STAT_PTR + 16)}`);
	expectInt('fstat(bad statbuf)', call(5, 1, 0x1ffff0), -E.EFAULT);

	/* ---- 6. exit / exit_group: bookkeeping only ------------------------ */
	expectInt('exit_group(0)', call(231, 0), 0);
	expectInt('linux_exit_code after exit_group(0)', exitCode(), 0);
	expectInt('exit_group(7)', call(231, 7), 0);
	expectInt('linux_exit_code after exit_group(7)', exitCode(), 7);
	expectInt('exit(60, 3)', call(60, 3), 0);
	expectInt('linux_exit_code after exit(3)', exitCode(), 3);
	expectInt('exit_group(256+9) low 8 bits', call(231, 256 + 9), 0);
	expectInt('linux_exit_code after exit_group(265)', exitCode(), 9);
	if (state.hostExit !== null) {
		fail(`exit must be local, but c6_wasm_exit(${state.hostExit}) was called`);
	}
	ok('c6_wasm_exit never called', 'local bookkeeping only');

	/* ---- 7. socket client subset: canonical numbers -> legacy calls ---- */
	const SOCKADDR_PTR = SCRATCH + 768; // 16-byte x64 sockaddr_in
	const SOCKADDR_PTR2 = SCRATCH + 800;
	const SEND_PTR = SCRATCH + 832;
	const RECV_PTR = SCRATCH + 864;
	const OPTVAL_PTR = SCRATCH + 896;
	const OPTLEN_PTR = SCRATCH + 900;
	const ADDRLEN_PTR = SCRATCH + 904;

	const mem = kernelMem();
	mem.fill(0, SOCKADDR_PTR, SOCKADDR_PTR + 16);
	mem[SOCKADDR_PTR] = 0x02; // sin_family = AF_INET (little-endian)
	mem[SOCKADDR_PTR + 1] = 0x00;
	mem[SOCKADDR_PTR + 2] = 0x1f; // sin_port = 8080 (network order)
	mem[SOCKADDR_PTR + 3] = 0x90;
	mem[SOCKADDR_PTR + 4] = 127; // sin_addr = 127.0.0.1 (network order)
	mem[SOCKADDR_PTR + 5] = 0;
	mem[SOCKADDR_PTR + 6] = 0;
	mem[SOCKADDR_PTR + 7] = 1;

	state.socketCalls.length = 0;
	expectInt('socket(AF_INET, SOCK_STREAM, 0)', call(41, 2, 1, 0), 7);
	expectSocketCall('socket(41) -> c6_wasm_socket_open', 'open', [2, 1, 0]);

	expectInt(
		'connect(fd=7, sockaddr_in:8080)',
		call(42, 7, SOCKADDR_PTR, 16),
		0
	);
	expectSocketCall('connect(42) -> c6_wasm_socket_connect', 'connect', [
		7,
		SOCKADDR_PTR,
		16,
	]);
	const family = readU32(SOCKADDR_PTR) & 0xffff; // sin_family is u16
	if (family !== 2) {
		fail(`sockaddr sin_family=${family}, want 2`);
	}
	const portBytes =
		(kernelMem()[SOCKADDR_PTR + 2] << 8) | kernelMem()[SOCKADDR_PTR + 3];
	if (portBytes !== 8080) {
		fail(`sockaddr sin_port=${portBytes}, want 8080`);
	}
	if (readU32(SOCKADDR_PTR + 4) !== 0x0100007f) {
		fail(
			`sockaddr sin_addr=${hex(readU32(SOCKADDR_PTR + 4))}, ` +
				'want 127.0.0.1 (0x0100007f)'
		);
	}
	ok('WasmSockAddr layout', 'family=2 port=8080 addr=127.0.0.1');

	const sockPayload = Buffer.from('hello', 'latin1');
	kernelMem().set(sockPayload, SEND_PTR);
	state.socketCalls.length = 0;
	expectInt(
		'sendto(fd=7, buf, 5, 0, sockaddr_in, 16)',
		call(44, 7, SEND_PTR, sockPayload.length, 0, SOCKADDR_PTR, 16),
		sockPayload.length
	);
	const sendtoCall = expectSocketCall(
		'sendto(44) -> c6_wasm_socket_sendto',
		'sendto',
		[7, SEND_PTR, sockPayload.length, 0, SOCKADDR_PTR, 16]
	);
	expectBytes('sendto host payload', sendtoCall.bytes, sockPayload);

	state.socketCalls.length = 0;
	expectInt(
		'sendto(fd=7, connected, addr=0, addrlen=0)',
		call(44, 7, SEND_PTR, sockPayload.length, 0, 0, 0),
		sockPayload.length
	);
	expectSocketCall('connected sendto -> c6_wasm_socket_sendto', 'sendto', [
		7,
		SEND_PTR,
		sockPayload.length,
		0,
		0,
		0,
	]);

	kernelMem().fill(0xaa, RECV_PTR, RECV_PTR + 32);
	writeU32(ADDRLEN_PTR, 16);
	state.socketCalls.length = 0;
	expectInt(
		'recvfrom(fd=7, buf, 32, 0, sockaddr_out, &addrlen)',
		call(45, 7, RECV_PTR, 32, 0, SOCKADDR_PTR2, ADDRLEN_PTR),
		state.socketRecvPayload.length
	);
	expectSocketCall(
		'recvfrom(45) -> c6_wasm_socket_recvfrom',
		'recvfrom',
		[7, RECV_PTR, 32, 0, SOCKADDR_PTR2, ADDRLEN_PTR]
	);
	expectBytes(
		'recvfrom wrote payload',
		Buffer.from(
			kernelMem().subarray(
				RECV_PTR,
				RECV_PTR + state.socketRecvPayload.length
			)
		),
		state.socketRecvPayload
	);

	state.socketCalls.length = 0;
	expectInt(
		'recvfrom(fd=7, null address)',
		call(45, 7, RECV_PTR, 32, 0, 0, 0),
		state.socketRecvPayload.length
	);
	expectSocketCall(
		'recvfrom null address -> c6_wasm_socket_recvfrom',
		'recvfrom',
		[7, RECV_PTR, 32, 0, 0, 0]
	);

	kernelMem().fill(0xaa, OPTVAL_PTR, OPTVAL_PTR + 8);
	writeU32(OPTLEN_PTR, 4);
	state.socketCalls.length = 0;
	expectInt(
		'getsockopt(fd=7, SOL_SOCKET, SO_ERROR)',
		call(55, 7, 1, 4, OPTVAL_PTR, OPTLEN_PTR),
		0
	);
	expectSocketCall(
		'getsockopt(55) -> c6_wasm_getsockopt',
		'getsockopt',
		[7, 1, 4, OPTVAL_PTR, OPTLEN_PTR]
	);
	expectInt('getsockopt wrote optval', readU32(OPTVAL_PTR), 0x12345678);
	expectInt('getsockopt wrote optlen', readU32(OPTLEN_PTR), 4);

	/* Negative cases: canonical entry must reject without trapping. */
	expectInt(
		'connect(bad sockaddr ptr)',
		call(42, 7, 0xfffffff0, 16),
		-E.EFAULT
	);
	expectInt(
		'connect(short sockaddr=15)',
		call(42, 7, SOCKADDR_PTR, 15),
		-E.EINVAL
	);
	expectInt(
		'sendto(bad buf ptr)',
		call(44, 7, 0xfffffff0, 4, 0, 0, 0),
		-E.EFAULT
	);
	expectInt(
		'sendto(short sockaddr=8)',
		call(44, 7, SEND_PTR, sockPayload.length, 0, SOCKADDR_PTR, 8),
		-E.EINVAL
	);
	expectInt(
		'recvfrom(bad buf ptr)',
		call(45, 7, 0xfffffff0, 4, 0, 0, 0),
		-E.EFAULT
	);
	expectInt(
		'getsockopt(bad optval ptr)',
		call(55, 7, 1, 4, 0xfffffff0, OPTLEN_PTR),
		-E.EFAULT
	);

	/* ---- 8. rejects: no legacy fake success ---------------------------- */
	for (const [nr, name] of REJECT_NRS) {
		expectInt(`${name}(${nr}) rejected`, call(nr), -E.ENOSYS);
	}

	/* ---- 9. legacy entry untouched (same module, same fd tables) -------- */
	const legacyBrk = Number(
		BigInt.asIntN(64, state.kernel.exports.lx_syscall_wasm(12n, 0n, 0n, 0n, 0n, 0n, 0n))
	);
	if (legacyBrk !== 0x100000) {
		fail(`legacy lx_syscall_wasm(brk, 0) = ${hex(legacyBrk)}, want 0x100000`);
	}
	ok('legacy lx_syscall_wasm still exports', 'brk=0x100000');
	const legacySig = Number(
		BigInt.asIntN(64, state.kernel.exports.lx_syscall_wasm(13n, 0n, 0n, 0n, 0n, 0n, 0n))
	);
	if (legacySig !== 0) {
		fail(`legacy lx_syscall_wasm(rt_sigaction) = ${legacySig}, want 0`);
	}
	ok('legacy rt_sigaction fake-success preserved', 0);

	/* ---- 10. no kernel trap anywhere ------------------------------------ */
	if (state.traps.length !== 0) {
		fail('kernel trapped: ' + state.traps.join('; '));
	}

	console.log(`checks=${checked} kernel_write_calls=${state.writeCalls}`);
	console.log(PASS_LINE);
}

const invokedAsCli =
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	main().catch((err) => {
		fail(`unexpected error: ${(err && err.stack) || err}`);
	});
}
