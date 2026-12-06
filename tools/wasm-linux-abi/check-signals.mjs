#!/usr/bin/env node
/*
 * Focused direct-kernel gate for the canonical entry's signal surface
 * (M4: real single-process dispositions, no fake asynchronous delivery).
 *
 * Drives `linux_syscall(i64 nr, i64 a0..a5) -> i64` on build/wasm-core/c6os.wasm
 * with no synthetic guest and no host bridge: pointers are kernel linear-memory
 * offsets, exactly the contract wasm_linux_abi.c6 implements.
 *
 * Asserts:
 *   1. rt_sigaction(13) installs SIGPIPE SIG_IGN and returns SIG_DFL as old;
 *      a follow-up query shows the installed disposition (not a dropped action).
 *   2. rt_sigaction installs a SIGUSR1 handler with SA_RESTART|SA_RESTORER and
 *      the whole 32-byte action round-trips (handler/flags/restorer/mask).
 *   3. SIGKILL/SIGSTOP cannot be caught or ignored: SIG_IGN/handler -> -EINVAL;
 *      a SIG_DFL act is accepted as a no-op.
 *   4. rt_sigprocmask(14) blocks SIGUSR1 and returns the old empty mask, then
 *      unblocks and returns the blocked mask; SIGKILL/SIGSTOP are never blocked.
 *   5. bad sigsetsize -> -EINVAL, bad pointer -> -EFAULT (both directions).
 *   6. rt_sigreturn(15) stays -ENOSYS (no real signal frame exists).
 *   7. sigaltstack(131) stays -ENOSYS.
 *   8. kill(62)/tkill(200)/tgkill(234) keep honest pending-bit state: a blocked
 *      signal is recorded, SIG_IGN is dropped, SIG_DFL cannot be delivered but
 *      is recorded as pending, and non-self targets are -ESRCH.
 *   9. the per-slot engine (wasm_proc_sig_* / wasm_proc_set_ids exports):
 *      self kill, cross-slot kill/tkill/tgkill, kill(-pgrp)/kill(0)/kill(-1)
 *      and wasm_proc_sig_group_send, take returns the lowest and clears it,
 *      blocked-then-unblocked delivery, SIG_IGN drop at send time, SIGKILL
 *      delivery (and the fact it cannot be blocked), per-slot isolation of
 *      masks/pending/dispositions, foreground-pgrp routing, and the documented
 *      default-action table.
 *  10. a non-signal syscall fingerprint (pid/tid/write/read/uname/getcwd/
 *      clock_gettime/prlimit64/sched_getaffinity/madvise/prctl) is byte
 *      identical before and after the engine work.
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-signals.mjs [c6os.wasm]
 *
 * Env:
 *   WASM_LINUX_ABI_C6OS  override the kernel wasm (default build/wasm-core/c6os.wasm)
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi signal dispositions
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_LINUX_ABI_C6OS || path.join(REPO_ROOT, 'build/wasm-core/c6os.wasm')
);
const PASS_LINE = 'PASS: wasm-linux-abi signal dispositions';

const KERNEL_MEM_LIMIT = 0x200000; // abi/wasm-linux/wasm_abi.h: WASM_MEM_LIMIT
const SCRATCH = 0x180000; // kernel scratch block used by the other direct gates
const ACT_NEW = SCRATCH + 0x100; // 32-byte x64 struct sigaction (input)
const ACT_OLD = SCRATCH + 0x140; // 32-byte x64 struct sigaction (old output)
const SET_PTR = SCRATCH + 0x180; // 8-byte kernel sigset (input)
const OLD_PTR = SCRATCH + 0x188; // 8-byte kernel sigset (old output)
const ZERO_PTR = SCRATCH + 0x190; // 8-byte zero sigset

const E = Object.freeze({
	ESRCH: 3,
	EFAULT: 14,
	EINVAL: 22,
	ENOSYS: 38,
});

const SIGINT = 2;
const SIGKILL = 9;
const SIGUSR1 = 10;
const SIGUSR2 = 12;
const SIGPIPE = 13;
const SIGTERM = 15;
const SIGCHLD = 17;
const SIGCONT = 18;
const SIGSTOP = 19;
const SIGWINCH = 28;

const SIG_DFL = 0n;
const SIG_IGN = 1n;
const SA_RESTORER = 0x04000000n;
const SA_RESTART = 0x10000000n;

const SIG_BLOCK = 0;
const SIG_UNBLOCK = 1;
const SIG_SETMASK = 2;

function fail(message) {
	console.error(`FAIL: wasm-linux-abi signal dispositions: ${message}`);
	process.exit(1);
}

function hex(value) {
	return `0x${(value >>> 0).toString(16)}`;
}

/* ---------------- kernel host imports (deterministic no-ops) -------------- */

const state = {
	kernel: null,
	traps: [],
	hostExit: null,
	writeCalls: 0,
	rand: 0x12345678, /* UNIT-TEST-ONLY xorshift32 seed */
};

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
	c6_wasm_write: (ptr, len) => {
		const p = ptr >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		state.writeCalls += 1;
		return n;
	},
	c6_wasm_read: () => -E.ENOSYS,
	c6_wasm_now: () => 1700000000n * 1000000000n,
	c6_wasm_exit: (code) => {
		state.hostExit = Number(code);
	},
	c6_wasm_fs_getcwd: (buf, len) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		const cwd = Buffer.from('/\0', 'latin1');
		if (n < cwd.length) return -34; /* -ERANGE */
		if (!kernelRangeOk(p, cwd.length)) return -E.EFAULT;
		kernelMem().set(cwd, p);
		return 1;
	},
	/* UNIT-TEST-ONLY deterministic xorshift32 stand-in for getrandom(318).
	 * PRODUCTION hosts (tools/wasm-host/run-agent.mjs, web/host-worker.js)
	 * use real CSPRNG entropy; this harness only checks signal paths, never
	 * randomness quality, and must stay deterministic. */
	c6_wasm_getrandom: (buf, len, flags) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const mem = kernelMem();
		for (let i = 0; i < n; i++) {
			state.rand = (state.rand ^ (state.rand << 13)) >>> 0;
			state.rand = (state.rand ^ (state.rand >>> 17)) >>> 0;
			state.rand = (state.rand ^ (state.rand << 5)) >>> 0;
			mem[p + i] = state.rand & 0xff;
		}
		return n;
	},
	c6_wasm_fs_open: () => -E.ENOSYS,
	c6_wasm_fs_read: () => -E.ENOSYS,
	c6_wasm_fs_write: () => -E.ENOSYS,
	c6_wasm_fs_close: () => -E.ENOSYS,
	c6_wasm_fs_fstat: () => -E.ENOSYS,
	c6_wasm_fs_lseek: () => BigInt(-E.ENOSYS),
	c6_wasm_fs_readlinkat: () => -E.ENOSYS,
	c6_wasm_fs_mkdir: () => -E.ENOSYS,
	c6_wasm_fs_stat: () => -E.ENOSYS,
	c6_wasm_fs_access: () => -E.ENOSYS,
	c6_wasm_fs_getdents64: () => -E.ENOSYS,
	c6_wasm_fs_unlinkat: () => -E.ENOSYS,
	c6_wasm_fs_renameat: () => -E.ENOSYS,
	c6_wasm_fs_symlinkat: () => -E.ENOSYS,
	c6_wasm_fs_chmod: () => -E.ENOSYS,
	c6_wasm_fs_fchmod: () => -E.ENOSYS,
	c6_wasm_fs_chdir: () => -E.ENOSYS,
	c6_wasm_fs_fchdir: () => -E.ENOSYS,
	c6_wasm_fs_umask: () => -E.ENOSYS,
	c6_wasm_fs_pread64: () => -E.ENOSYS,
	c6_wasm_fs_statfs: () => -E.ENOSYS,
	c6_wasm_fs_fstatfs: () => -E.ENOSYS,
	c6_wasm_fs_statx: () => -E.ENOSYS,
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
	 * and the kernel then uses its documented 80x24 default instead of a
	 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
	c6_wasm_winsize_rows: () => 0,
	c6_wasm_winsize_cols: () => 0,
	c6_wasm_winsize_seq: () => 0,
	c6_wasm_poll_get: () => 0,
	c6_wasm_module_load: () => -E.ENOSYS,
	c6_wasm_module_start: () => -E.ENOSYS,
	c6_wasm_module_step: () => -E.ENOSYS,
	c6_wasm_module_exit: () => -E.ENOSYS,
	c6_wasm_socket_open: () => -E.ENOSYS,
	c6_wasm_socket_connect: () => -E.ENOSYS,
	c6_wasm_socket_send: () => -E.ENOSYS,
	c6_wasm_socket_recv: () => -E.ENOSYS,
	c6_wasm_socket_sendto: () => -E.ENOSYS,
	c6_wasm_socket_recvfrom: () => -E.ENOSYS,
	c6_wasm_socket_close: () => 0,
	c6_wasm_getsockopt: () => -E.ENOSYS,
	c6_wasm_setsockopt: () => -E.ENOSYS,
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

function readU64(ptr) {
	const dv = new DataView(kernelMem().buffer, ptr, 8);
	return dv.getBigUint64(0, true);
}

function writeU64(ptr, value) {
	const dv = new DataView(kernelMem().buffer, ptr, 8);
	dv.setBigUint64(0, BigInt.asUintN(64, value), true);
}

function writeAction(ptr, handler, flags, restorer, mask) {
	writeU64(ptr, handler);
	writeU64(ptr + 8, flags);
	writeU64(ptr + 16, restorer);
	writeU64(ptr + 24, mask);
}

function readAction(ptr) {
	return {
		handler: readU64(ptr),
		flags: readU64(ptr + 8),
		restorer: readU64(ptr + 16),
		mask: readU64(ptr + 24),
	};
}

function expectAction(label, actual, expected) {
	if (
		actual.handler !== expected.handler ||
		actual.flags !== expected.flags ||
		actual.restorer !== expected.restorer ||
		actual.mask !== expected.mask
	) {
		fail(
			`${label}: got handler=${actual.handler} flags=${actual.flags} ` +
				`restorer=${actual.restorer} mask=${actual.mask}, want ` +
				`handler=${expected.handler} flags=${expected.flags} ` +
				`restorer=${expected.restorer} mask=${expected.mask}`
		);
	}
	ok(
		label,
		`handler=${actual.handler} flags=0x${actual.flags.toString(16)} ` +
			`restorer=0x${actual.restorer.toString(16)} mask=0x${actual.mask.toString(16)}`
	);
}

/* ---------------- main ---------------------------------------------------- */

async function main() {
	const c6osPath = path.resolve(process.argv[2] || DEFAULT_C6OS);
	if (!fs.existsSync(c6osPath)) {
		console.error(`c6os.wasm not found: ${c6osPath}`);
		console.error('build it first:');
		console.error('  make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak');
		fail('kernel wasm is missing');
	}

	const kernelBytes = new Uint8Array(fs.readFileSync(c6osPath));
	if (Buffer.from(kernelBytes.subarray(0, 4)).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const module = new WebAssembly.Module(kernelBytes);
	const exportsList = WebAssembly.Module.exports(module).map((exp) => exp.name);
	console.log(`kernel=${c6osPath} bytes=${kernelBytes.length}`);
	for (const wanted of [
		'memory',
		'c6os_init',
		'linux_syscall',
		'linux_exit_code',
		'linux_sig_pending',
		'wasm_proc_select',
		'wasm_proc_set_ids',
		'wasm_proc_set_fore',
		'wasm_proc_sig_mask',
		'wasm_proc_sig_send',
		'wasm_proc_sig_group_send',
		'wasm_proc_sig_take',
		'wasm_proc_sig_action',
		'wasm_proc_sig_blocked',
		'wasm_proc_sig_pending',
		'wasm_proc_sig_default',
	]) {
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
	const arity = state.kernel.exports.linux_syscall.length;
	if (arity !== 7) {
		fail(`linux_syscall export takes ${arity} i64, expected 7 (nr + a0..a5)`);
	}
	const memory = state.kernel.exports.memory;
	if (!(memory instanceof WebAssembly.Memory) || memory.buffer.byteLength < KERNEL_MEM_LIMIT) {
		fail('c6os.wasm exports no usable linear memory');
	}
	state.kernel.exports.c6os_init();
	console.log(`kernel_init=ok memory=${memory.buffer.byteLength}`);

	const call = (nr, a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0) => {
		const args = [nr, a0, a1, a2, a3, a4, a5].map((value) => BigInt(value));
		try {
			return Number(BigInt.asIntN(64, state.kernel.exports.linux_syscall(...args)));
		} catch (err) {
			state.traps.push(`${String(nr)}: ${(err && err.message) || err}`);
			throw err;
		}
	};
	const pending = () =>
		BigInt.asUintN(64, state.kernel.exports.linux_sig_pending());

	/* Sanity: the self pid used by kill/tkill/tgkill is whatever legacy
	 * getpid(39) reports (1 when no wasm task is running). */
	const pid = call(39);
	if (pid <= 0) fail(`getpid(39) returned ${pid}`);

	/* ---- 1. SIGPIPE SIG_IGN, old action must be SIG_DFL ----------------- */
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	writeAction(ACT_NEW, SIG_IGN, SA_RESTORER | SA_RESTART, 0x866f60n, 0n);
	expectInt(
		'rt_sigaction(SIGPIPE, SIG_IGN, old, 8)',
		call(13, SIGPIPE, ACT_NEW, ACT_OLD, 8),
		0
	);
	expectAction('SIGPIPE old action is SIG_DFL', readAction(ACT_OLD), {
		handler: SIG_DFL,
		flags: 0n,
		restorer: 0n,
		mask: 0n,
	});
	/* A query (act=NULL) must show the installed disposition: the action was
	 * really stored, not dropped like the legacy fake success. */
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	expectInt('rt_sigaction(SIGPIPE, NULL, old, 8) query', call(13, SIGPIPE, 0, ACT_OLD, 8), 0);
	expectAction('SIGPIPE installed disposition is visible', readAction(ACT_OLD), {
		handler: SIG_IGN,
		flags: SA_RESTORER | SA_RESTART,
		restorer: 0x866f60n,
		mask: 0n,
	});
	expectInt('rt_sigaction(SIGPIPE, NULL, NULL, 8)', call(13, SIGPIPE, 0, 0, 8), 0);

	/* ---- 2. SIGUSR1 handler with SA_RESTART round-trips ----------------- */
	const USR1_ACT = {
		handler: 0x401234n,
		flags: SA_RESTART | SA_RESTORER,
		restorer: 0x402000n,
		mask: 1n << 9n, // sigset bit for signal 10
	};
	writeAction(ACT_NEW, USR1_ACT.handler, USR1_ACT.flags, USR1_ACT.restorer, USR1_ACT.mask);
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	expectInt(
		'rt_sigaction(SIGUSR1, handler|SA_RESTART, old, 8)',
		call(13, SIGUSR1, ACT_NEW, ACT_OLD, 8),
		0
	);
	expectAction('SIGUSR1 old action is SIG_DFL', readAction(ACT_OLD), {
		handler: SIG_DFL,
		flags: 0n,
		restorer: 0n,
		mask: 0n,
	});
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	expectInt('rt_sigaction(SIGUSR1, NULL, old, 8) query', call(13, SIGUSR1, 0, ACT_OLD, 8), 0);
	expectAction('SIGUSR1 action round-trips (SA_RESTART|SA_RESTORER)', readAction(ACT_OLD), USR1_ACT);

	/* ---- 3. SIGKILL/SIGSTOP cannot be caught or ignored ----------------- */
	writeAction(ACT_NEW, SIG_IGN, 0n, 0n, 0n);
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	expectInt(
		'rt_sigaction(SIGKILL, SIG_IGN) rejected',
		call(13, SIGKILL, ACT_NEW, ACT_OLD, 8),
		-E.EINVAL
	);
	const untouched = Buffer.from(kernelMem().subarray(ACT_OLD, ACT_OLD + 32)).equals(
		Buffer.alloc(32, 0xaa)
	);
	if (!untouched) fail('failed SIGKILL sigaction must not write the old action');
	ok('failed SIGKILL sigaction leaves old action untouched', '32 bytes');
	writeAction(ACT_NEW, 0x1234n, 0n, 0n, 0n);
	expectInt(
		'rt_sigaction(SIGSTOP, handler) rejected',
		call(13, SIGSTOP, ACT_NEW, 0, 8),
		-E.EINVAL
	);
	writeAction(ACT_NEW, SIG_DFL, 0n, 0n, 0n);
	expectInt('rt_sigaction(SIGKILL, SIG_DFL) accepted as no-op', call(13, SIGKILL, ACT_NEW, 0, 8), 0);
	expectInt('rt_sigaction(SIGSTOP, SIG_DFL) accepted as no-op', call(13, SIGSTOP, ACT_NEW, 0, 8), 0);
	expectInt('rt_sigaction(sig=0) rejected', call(13, 0, 0, 0, 8), -E.EINVAL);
	expectInt('rt_sigaction(sig=65) rejected', call(13, 65, 0, 0, 8), -E.EINVAL);
	writeAction(ACT_NEW, SIG_DFL, 0n, 0n, 0n);
	expectInt('rt_sigaction(sig=64) accepted (x64 _NSIG boundary)', call(13, 64, ACT_NEW, 0, 8), 0);

	/* ---- 4. rt_sigprocmask: real blocked register ----------------------- */
	writeU64(ZERO_PTR, 0n);
	writeU64(SET_PTR, 1n << 9n); // SIGUSR1 bit
	kernelMem().fill(0xaa, OLD_PTR, OLD_PTR + 8);
	expectInt(
		'rt_sigprocmask(SIG_BLOCK, {SIGUSR1}, old, 8)',
		call(14, SIG_BLOCK, SET_PTR, OLD_PTR, 8),
		0
	);
	expectBig('block returns old empty mask', readU64(OLD_PTR), 0n);

	kernelMem().fill(0xaa, OLD_PTR, OLD_PTR + 8);
	expectInt(
		'rt_sigprocmask(SIG_UNBLOCK, {SIGUSR1}, old, 8)',
		call(14, SIG_UNBLOCK, SET_PTR, OLD_PTR, 8),
		0
	);
	expectBig('unblock returns the blocked mask', readU64(OLD_PTR), 1n << 9n);

	/* SIGKILL/SIGSTOP bits can be set by the caller but are never stored. */
	writeU64(SET_PTR, (1n << 8n) | (1n << 18n) | (1n << 9n)); // KILL|STOP|USR1
	expectInt(
		'rt_sigprocmask(SIG_SETMASK, {SIGKILL,SIGSTOP,SIGUSR1}, old, 8)',
		call(14, SIG_SETMASK, SET_PTR, OLD_PTR, 8),
		0
	);
	expectBig('setmask returns old empty mask', readU64(OLD_PTR), 0n);
	expectInt('rt_sigprocmask(SIG_SETMASK, NULL, old, 8)', call(14, SIG_SETMASK, 0, OLD_PTR, 8), 0);
	expectBig('SIGKILL/SIGSTOP never enter blocked mask', readU64(OLD_PTR), 1n << 9n);
	writeU64(SET_PTR, 0n);
	expectInt(
		'rt_sigprocmask(SIG_SETMASK, {}, old, 8)',
		call(14, SIG_SETMASK, SET_PTR, OLD_PTR, 8),
		0
	);
	expectBig('setmask clear returns previous mask', readU64(OLD_PTR), 1n << 9n);
	expectInt('rt_sigprocmask(how=-1) rejected', call(14, -1, 0, 0, 8), -E.EINVAL);
	expectInt('rt_sigprocmask(how=3) rejected', call(14, 3, 0, 0, 8), -E.EINVAL);

	/* ---- 5. bad sigsetsize / bad pointer -------------------------------- */
	for (const size of [0, 4, 16]) {
		expectInt(
			`rt_sigaction(sigsetsize=${size}) rejected`,
			call(13, SIGUSR1, 0, 0, size),
			-E.EINVAL
		);
		expectInt(
			`rt_sigprocmask(sigsetsize=${size}) rejected`,
			call(14, SIG_BLOCK, 0, 0, size),
			-E.EINVAL
		);
	}
	writeAction(ACT_NEW, SIG_DFL, 0n, 0n, 0n);
	expectInt('rt_sigaction(bad act ptr)', call(13, SIGUSR1, 0xfffffff0, 0, 8), -E.EFAULT);
	expectInt('rt_sigaction(bad old ptr)', call(13, SIGUSR1, 0, 0xfffffff0, 8), -E.EFAULT);
	expectInt(
		'rt_sigaction(act ptr with high 32 bits)',
		call(13, SIGUSR1, 0x100000000n, 0, 8),
		-E.EFAULT
	);
	expectInt('rt_sigprocmask(bad set ptr)', call(14, SIG_BLOCK, 0xfffffff0, 0, 8), -E.EFAULT);
	expectInt('rt_sigprocmask(bad old ptr)', call(14, SIG_BLOCK, 0, 0xfffffff0, 8), -E.EFAULT);

	/* ---- 6. rt_sigreturn stays -ENOSYS (no signal frame exists) --------- */
	kernelMem().fill(0xaa, ACT_OLD, ACT_OLD + 32);
	expectInt('rt_sigreturn(15) stays -ENOSYS', call(15, ACT_OLD, 0, 0, 0), -E.ENOSYS);
	const sigreturnUntouched = Buffer.from(kernelMem().subarray(ACT_OLD, ACT_OLD + 32)).equals(
		Buffer.alloc(32, 0xaa)
	);
	if (!sigreturnUntouched) fail('rt_sigreturn must not touch memory when unimplemented');
	ok('rt_sigreturn leaves memory untouched', '-ENOSYS');

	/* ---- 7. sigaltstack stays -ENOSYS ----------------------------------- */
	expectInt('sigaltstack(131) stays -ENOSYS', call(131, ACT_NEW, ACT_OLD), -E.ENOSYS);

	/* ---- 8. kill/tkill/tgkill: honest pending-bit semantics ------------- */
	expectBig('pending starts empty', pending(), 0n);
	expectInt('kill(self, SIGPIPE) with SIG_IGN', call(62, pid, SIGPIPE), 0);
	expectBig('SIG_IGN drops (no pending bit)', pending(), 0n);

	/* Block SIGUSR1, then send it: blocked -> pending bit recorded. */
	writeU64(SET_PTR, 1n << 9n);
	expectInt(
		'block SIGUSR1 before kill',
		call(14, SIG_BLOCK, SET_PTR, OLD_PTR, 8),
		0
	);
	expectInt('kill(self, SIGUSR1) while blocked', call(62, pid, SIGUSR1), 0);
	const afterBlockedKill = pending();
	if ((afterBlockedKill & (1n << 9n)) === 0n) {
		fail(`blocked SIGUSR1 not recorded as pending: ${afterBlockedKill}`);
	}
	ok('blocked SIGUSR1 recorded in pending', `0x${afterBlockedKill.toString(16)}`);

	/* Unblock: without a delivery engine the bit stays pending (documented),
	 * it must not be silently lost or fake-delivered. */
	writeU64(SET_PTR, 1n << 9n);
	expectInt(
		'unblock SIGUSR1 after kill',
		call(14, SIG_UNBLOCK, SET_PTR, OLD_PTR, 8),
		0
	);
	if ((pending() & (1n << 9n)) === 0n) {
		fail('pending bit disappeared on unblock without a delivery engine');
	}
	ok('pending survives unblock (no async delivery)', `0x${pending().toString(16)}`);

	expectInt('kill(self, 0) existence probe', call(62, pid, 0), 0);
	expectInt('kill(non-self pid, SIGUSR1)', call(62, pid + 1000, SIGUSR1), -E.ESRCH);
	expectInt('kill(self, sig=65)', call(62, pid, 65), -E.EINVAL);
	expectInt('kill(self, sig=-1)', call(62, pid, -1), -E.EINVAL);

	/* SIGTERM has SIG_DFL: no handler can run, but the effect is recorded as
	 * pending rather than claiming delivery. */
	expectInt('kill(self, SIGTERM) with SIG_DFL', call(62, pid, SIGTERM), 0);
	if ((pending() & (1n << 14n)) === 0n) {
		fail(`SIG_DFL SIGTERM not recorded as pending: ${pending()}`);
	}
	ok('SIG_DFL SIGTERM recorded as pending', `0x${pending().toString(16)}`);

	expectInt('tgkill(self, self, SIGUSR2)', call(234, pid, pid, SIGUSR2), 0);
	if ((pending() & (1n << 11n)) === 0n) {
		fail(`tgkill SIGUSR2 not recorded as pending: ${pending()}`);
	}
	ok('tgkill(self, self) recorded as pending', `0x${pending().toString(16)}`);
	expectInt('tgkill(non-self tgid)', call(234, pid + 1, pid, SIGUSR2), -E.ESRCH);
	expectInt('tgkill(non-self tid)', call(234, pid, pid + 1, SIGUSR2), -E.ESRCH);
	expectInt('tkill(self, SIGUSR2)', call(200, pid, SIGUSR2), 0);
	expectInt('tkill(non-self tid)', call(200, pid + 1, SIGUSR2), -E.ESRCH);
	expectInt('tkill(tid=0)', call(200, 0, SIGUSR2), -E.EINVAL);

	/* ==== 10. per-slot signal engine (kill/pid/pgrp/take/defaults) ====== */

	/* Non-signal syscall fingerprint, taken BEFORE any slot is registered and
	 * compared again after everything is unregistered: the signal engine must
	 * not perturb ordinary calls. */
	const FP_UTS = SCRATCH + 0x200; /* 390-byte struct utsname */
	const FP_CWD = SCRATCH + 0x300; /* 64-byte cwd buffer */
	const FP_TS = SCRATCH + 0x380; /* 16-byte timespec */
	const FP_RLIM = SCRATCH + 0x3a0; /* 16-byte rlimit */
	const FP_CPU = SCRATCH + 0x3c0; /* 8-byte cpumask */
	const FP_SMALL = SCRATCH + 0x3d0; /* 16-byte scratch for -EBADF probes */
	const SLOT_ACT = SCRATCH + 0x400; /* 32-byte sigaction readback buffer */
	const FP_BYTES = FP_CPU + 8 - FP_UTS;

	function nonSignalFingerprint() {
		/* Poison the write targets so a missing write is visible in the hex. */
		kernelMem().fill(0x5a, FP_UTS, FP_CPU + 8);
		const results = [
			call(39), /* getpid */
			call(186), /* gettid */
			call(110), /* getppid */
			call(1, 99, FP_SMALL, 1), /* write(bad fd) -> -EBADF */
			call(0, 99, FP_SMALL, 1), /* read(bad fd) -> -EBADF */
			call(63, FP_UTS), /* uname */
			call(79, FP_CWD, 64), /* getcwd */
			call(228, 0, FP_TS), /* clock_gettime */
			call(302, 0, 0, 0, FP_RLIM), /* prlimit64(old) */
			call(204, 0, 8, FP_CPU), /* sched_getaffinity */
			call(28, 0, 0, 0), /* madvise(len=0) */
			call(157, 3, 0), /* prctl(PR_GET_DUMPABLE) */
		];
		const written = Buffer.from(kernelMem().subarray(FP_UTS, FP_UTS + FP_BYTES));
		return `${JSON.stringify(results)}:${written.toString('hex')}`;
	}

	const fpBefore = nonSignalFingerprint();

	/* i64 exports take/return BigInt; i32 (slot/sig/pid) exports take Numbers. */
	const eng = (name, ...args) => {
		if (typeof state.kernel.exports[name] !== 'function') {
			fail(`missing kernel export '${name}'`);
		}
		return Number(BigInt.asIntN(64, state.kernel.exports[name](...args)));
	};
	const engU = (name, ...args) => BigInt.asUintN(64, state.kernel.exports[name](...args));
	const bitOf = (sig) => 1n << BigInt(sig - 1);
	const selectSlot = (slot) => state.kernel.exports.wasm_proc_select(slot);
	const setIds = (slot, slotPid, slotPgrp, slotFore) =>
		eng('wasm_proc_set_ids', slot, slotPid, slotPgrp, slotFore);
	const slotPending = (slot) => engU('wasm_proc_sig_pending', slot);
	const slotBlocked = (slot) => engU('wasm_proc_sig_blocked', slot);
	const slotTake = (slot) => eng('wasm_proc_sig_take', slot);

	/* Sections 1-8 intentionally left real pending bits on slot 0 (blocked
	 * SIGUSR1, SIGTERM, ...). Drain them first so every engine expectation
	 * below is about this section only. */
	const drainSlot = (slot) => {
		let n = 0;
		while (slotTake(slot) !== 0) {
			n += 1;
			if (n > 64) fail(`slot ${slot} pending never drained`);
		}
		return n;
	};
	const drained = [0, 1, 2, 3].map(drainSlot);
	expectInt('slot 0 had earlier pending bits to drain', drained[0] >= 1 ? 1 : 0, 1);
	expectInt('slot 1 starts clean', drained[1], 0);
	expectInt('slot 2 starts clean', drained[2], 0);
	expectInt('slot 3 starts clean', drained[3], 0);

	/* Four guest processes: 100/100 (the shell), 101/200, 102/200, 103/300. */
	expectInt('wasm_proc_set_ids(0, pid 100, pgrp 100)', setIds(0, 100, 100, 0), 0);
	expectInt('wasm_proc_set_ids(1, pid 101, pgrp 200)', setIds(1, 101, 200, 0), 0);
	expectInt('wasm_proc_set_ids(2, pid 102, pgrp 200)', setIds(2, 102, 200, 0), 0);
	expectInt('wasm_proc_set_ids(3, pid 103, pgrp 300)', setIds(3, 103, 300, 0), 0);
	expectInt('duplicate pid across slots rejected', setIds(3, 102, 300, 0), -E.EINVAL);
	expectInt('negative pid rejected', setIds(3, -5, 300, 0), -E.EINVAL);
	/* The per-process tables are dynamic now (no WASM_PROC_MAX=32): slot 32
	 * must be accepted and grown on demand.  A slot number beyond the address
	 * space arithmetic limit is still rejected.  The probe row is unregistered
	 * again so the pgrp totals below stay about slots 0-3. */
	expectInt('slot 32 accepted (dynamic tables)', setIds(32, 3200, 3200, 0), 0);
	expectInt('slot 32 unregistered for the checks below', setIds(32, 0, 0, 0), 0);
	expectInt('slot >= WASM_PROC_SLOT_MAX rejected',
		setIds(262144, 200, 200, 0), -E.EINVAL);

	/* ---- 10a. self kill by pid, cross-slot kill/tkill/tgkill ---------- */
	selectSlot(0);
	expectInt('kill(self pid 100, SIGTERM)', call(62, 100, SIGTERM), 0);
	expectBig('slot 0 pending has SIGTERM', slotPending(0), bitOf(SIGTERM));
	expectBig('slot 1 untouched by self kill', slotPending(1), 0n);

	expectInt('kill(101, SIGUSR1) from slot 0', call(62, 101, SIGUSR1), 0);
	expectBig('slot 1 got SIGUSR1', slotPending(1), bitOf(SIGUSR1));
	expectBig('slot 0 unchanged (still only SIGTERM)', slotPending(0), bitOf(SIGTERM));
	expectInt('kill(9999, SIGUSR1)', call(62, 9999, SIGUSR1), -E.ESRCH);
	expectInt('kill(self pid, sig=0) probe', call(62, 100, 0), 0);
	expectInt('tkill(101, SIGUSR2)', call(200, 101, SIGUSR2), 0);
	expectBig('slot 1 pending is USR1|USR2', slotPending(1), bitOf(SIGUSR1) | bitOf(SIGUSR2));
	expectInt('tgkill(101, 101, SIGINT)', call(234, 101, 101, SIGINT), 0);
	expectInt('tgkill(101, 100, SIGINT) -> ESRCH', call(234, 101, 100, SIGINT), -E.ESRCH);

	/* ---- 10b. take returns the lowest and clears it ------------------- */
	expectInt('take slot 1 -> SIGINT (lowest)', slotTake(1), SIGINT);
	expectBig('slot 1 pending after INT take', slotPending(1), bitOf(SIGUSR1) | bitOf(SIGUSR2));
	expectInt('take slot 1 -> SIGUSR1', slotTake(1), SIGUSR1);
	expectInt('take slot 1 -> SIGUSR2', slotTake(1), SIGUSR2);
	expectInt('take slot 1 -> none left', slotTake(1), 0);
	expectBig('slot 1 pending is empty', slotPending(1), 0n);

	/* ---- 10c. SIGKILL/SIGSTOP are unblockable and always delivered ---- */
	selectSlot(1);
	writeU64(SET_PTR, bitOf(SIGKILL) | bitOf(SIGSTOP));
	expectInt('slot 1 SETMASK {SIGKILL,SIGSTOP}', call(14, SIG_SETMASK, SET_PTR, 0, 8), 0);
	expectBig('SIGKILL/SIGSTOP never enter the blocked mask', slotBlocked(1), 0n);
	expectInt('wasm_proc_sig_send(1, SIGKILL)', eng('wasm_proc_sig_send', 1, SIGKILL), 0);
	expectBig('SIGKILL pending despite mask attempts', slotPending(1), bitOf(SIGKILL));
	expectInt('take slot 1 -> SIGKILL', slotTake(1), SIGKILL);
	expectInt('wasm_proc_sig_send(1, SIGSTOP)', eng('wasm_proc_sig_send', 1, SIGSTOP), 0);
	expectInt('take slot 1 -> SIGSTOP', slotTake(1), SIGSTOP);

	/* ---- 10d. SIG_IGN is dropped at the send point -------------------- */
	writeAction(ACT_NEW, SIG_IGN, 0n, 0n, 0n);
	expectInt('slot 1 rt_sigaction(SIGUSR1, SIG_IGN)', call(13, SIGUSR1, ACT_NEW, 0, 8), 0);
	expectInt('wasm_proc_sig_send(1, SIGUSR1) with SIG_IGN', eng('wasm_proc_sig_send', 1, SIGUSR1), 0);
	expectBig('SIG_IGN dropped, no pending bit', slotPending(1), 0n);
	expectInt('take slot 1 -> none after SIG_IGN', slotTake(1), 0);

	/* ---- 10e. blocked -> pending -> unblock -> delivered -------------- */
	writeU64(SET_PTR, bitOf(SIGUSR1));
	expectInt('slot 1 block SIGUSR1', call(14, SIG_BLOCK, SET_PTR, OLD_PTR, 8), 0);
	expectBig('slot 1 blocked mask holds SIGUSR1', slotBlocked(1), bitOf(SIGUSR1));
	expectInt('wasm_proc_sig_send(1, SIGUSR1) while blocked', eng('wasm_proc_sig_send', 1, SIGUSR1), 0);
	expectBig('blocked signal is not deliverable yet', slotPending(1), 0n);
	expectBig(
		'raw pending still holds the blocked signal',
		engU('linux_sig_pending'),
		bitOf(SIGUSR1)
	);
	expectInt('take slot 1 while blocked -> none', slotTake(1), 0);
	expectInt('slot 1 unblock SIGUSR1', call(14, SIG_UNBLOCK, SET_PTR, OLD_PTR, 8), 0);
	expectBig('unblock makes the signal deliverable', slotPending(1), bitOf(SIGUSR1));
	expectInt('take slot 1 after unblock -> SIGUSR1', slotTake(1), SIGUSR1);
	expectBig('slot 1 pending empty again', slotPending(1), 0n);

	/* ---- 10f. group send / kill(-pgrp) / kill(0) / kill(-1) ----------- */
	expectInt('wasm_proc_sig_send(1, 0) probe', eng('wasm_proc_sig_send', 1, 0), 0);
	expectInt('group_send(pgrp 200, SIGUSR2) -> 2 procs', eng('wasm_proc_sig_group_send', 200, SIGUSR2), 2);
	expectBig('slot 1 (pgrp 200) got SIGUSR2', slotPending(1), bitOf(SIGUSR2));
	expectBig('slot 2 (pgrp 200) got SIGUSR2', slotPending(2), bitOf(SIGUSR2));
	expectBig('slot 3 (pgrp 300) untouched', slotPending(3), 0n);
	expectInt('group_send(999, SIGUSR2)', eng('wasm_proc_sig_group_send', 999, SIGUSR2), -E.ESRCH);
	expectInt('group_send(-1, SIGUSR2)', eng('wasm_proc_sig_group_send', -1, SIGUSR2), -E.EINVAL);
	expectInt('group_send(200, sig 65)', eng('wasm_proc_sig_group_send', 200, 65), -E.EINVAL);

	selectSlot(0);
	expectInt('kill(-200, SIGTERM) from slot 0', call(62, -200, SIGTERM), 0);
	expectBig('slot 1 got group SIGTERM', slotPending(1) & bitOf(SIGTERM), bitOf(SIGTERM));
	expectBig('slot 2 got group SIGTERM', slotPending(2) & bitOf(SIGTERM), bitOf(SIGTERM));
	expectBig('slot 3 untouched by kill(-200)', slotPending(3), 0n);
	expectInt('kill(-999, SIGTERM)', call(62, -999, SIGTERM), -E.ESRCH);
	expectInt('kill(0, SIGINT) from slot 0 (own pgrp)', call(62, 0, SIGINT), 0);
	expectBig('slot 0 got SIGINT', slotPending(0) & bitOf(SIGINT), bitOf(SIGINT));
	expectBig('slot 1 untouched by kill(0)', slotPending(1) & bitOf(SIGINT), 0n);
	expectInt('kill(-1, SIGCONT)', call(62, -1, SIGCONT), 0);
	expectBig('slot 1 got SIGCONT', slotPending(1) & bitOf(SIGCONT), bitOf(SIGCONT));
	expectBig('slot 2 got SIGCONT', slotPending(2) & bitOf(SIGCONT), bitOf(SIGCONT));
	expectBig('slot 3 got SIGCONT', slotPending(3) & bitOf(SIGCONT), bitOf(SIGCONT));
	expectBig('caller excluded from kill(-1)', slotPending(0) & bitOf(SIGCONT), 0n);

	/* Foreground pgrp: group_send(0, ...) targets it (the tty ^C path). */
	expectInt('wasm_proc_set_fore(0, pgrp 200)', eng('wasm_proc_set_fore', 0, 200), 0);
	expectInt('group_send(0, SIGWINCH) -> foreground pgrp', eng('wasm_proc_sig_group_send', 0, SIGWINCH), 2);
	expectBig('slot 1 got WINCH', slotPending(1) & bitOf(SIGWINCH), bitOf(SIGWINCH));
	expectInt('wasm_proc_set_fore(0, 0) clears it', eng('wasm_proc_set_fore', 0, 0), 0);
	expectInt('group_send(0, ...) with no foreground pgrp', eng('wasm_proc_sig_group_send', 0, SIGWINCH), -E.ESRCH);

	/* ---- 10g. per-slot dispositions are isolated ---------------------- */
	selectSlot(0);
	writeAction(ACT_NEW, 0x401000n, SA_RESTART, 0x402000n, bitOf(SIGINT));
	expectInt('slot 0 rt_sigaction(SIGUSR1, handler)', call(13, SIGUSR1, ACT_NEW, 0, 8), 0);
	expectInt('wasm_proc_sig_action(0, SIGUSR1)', eng('wasm_proc_sig_action', 0, SIGUSR1, SLOT_ACT), 0);
	expectAction('slot 0 disposition via export', readAction(SLOT_ACT), {
		handler: 0x401000n,
		flags: SA_RESTART,
		restorer: 0x402000n,
		mask: bitOf(SIGINT),
	});
	expectInt('wasm_proc_sig_action(1, SIGUSR1)', eng('wasm_proc_sig_action', 1, SIGUSR1, SLOT_ACT), 0);
	expectAction('slot 1 disposition stays SIG_IGN', readAction(SLOT_ACT), {
		handler: SIG_IGN,
		flags: 0n,
		restorer: 0n,
		mask: 0n,
	});
	expectInt('wasm_proc_sig_action(sig=0)', eng('wasm_proc_sig_action', 0, 0, SLOT_ACT), -E.EINVAL);
	expectInt('wasm_proc_sig_action(sig=65)', eng('wasm_proc_sig_action', 0, 65, SLOT_ACT), -E.EINVAL);
	expectInt(
		'wasm_proc_sig_action(out of range)',
		eng('wasm_proc_sig_action', 0, SIGUSR1, 0xfffffff0),
		-E.EFAULT
	);
	/* The slot tables are dynamic (no WASM_PROC_MAX=32): slot 32 and slot 99
	 * are legal and grow the table; only a slot number past
	 * WASM_PROC_SLOT_MAX is out of range. */
	expectInt('wasm_proc_sig_send(slot=32) is legal now',
		eng('wasm_proc_sig_send', 32, SIGUSR1), 0);
	expectInt('wasm_proc_sig_send(slot=99) is legal now',
		eng('wasm_proc_sig_send', 99, SIGUSR1), 0);
	expectInt('wasm_proc_sig_send(slot=262144) out of range',
		eng('wasm_proc_sig_send', 262144, SIGUSR1), -E.EINVAL);
	expectInt('wasm_proc_sig_send(sig=65)', eng('wasm_proc_sig_send', 0, 65), -E.EINVAL);
	expectInt('wasm_proc_sig_take(slot=99) is legal now',
		eng('wasm_proc_sig_take', 99), SIGUSR1);
	expectInt('wasm_proc_sig_take(slot=262144) out of range',
		eng('wasm_proc_sig_take', 262144), -E.EINVAL);
	expectInt('wasm_proc_sig_blocked(slot=32)', eng('wasm_proc_sig_blocked', 32), 0);
	expectInt('wasm_proc_sig_blocked(slot=262144) out of range',
		eng('wasm_proc_sig_blocked', 262144), -E.EINVAL);
	/* The SIGUSR1 queued on slot 32 above is real: take it, then the row is
	 * empty again (and slot 0's own pending bits are untouched by it). */
	expectInt('wasm_proc_sig_pending(slot=32) carries the queued SIGUSR1',
		eng('wasm_proc_sig_pending', 32), 1 << (SIGUSR1 - 1));
	expectInt('wasm_proc_sig_take(slot=32) returns it',
		eng('wasm_proc_sig_take', 32), SIGUSR1);
	expectInt('wasm_proc_sig_pending(slot=32) is empty again',
		eng('wasm_proc_sig_pending', 32), 0);
	expectInt('wasm_proc_sig_pending(slot=262144) out of range',
		eng('wasm_proc_sig_pending', 262144), -E.EINVAL);

	/* ---- 10h. documented default actions ------------------------------ */
	for (const [sig, want] of [
		[1, 1], [SIGINT, 1], [3, 1], [4, 1], [6, 1], [8, 1], [SIGKILL, 1],
		[SIGUSR1, 1], [11, 1], [SIGUSR2, 1], [14, 1], [SIGTERM, 1],
		[SIGCHLD, 0], [SIGCONT, 0], [23, 0], [SIGWINCH, 0],
		[SIGSTOP, 2], [20, 2], [21, 2], [22, 2],
	]) {
		expectInt(`wasm_proc_sig_default(${sig})`, eng('wasm_proc_sig_default', sig), want);
	}
	expectInt('wasm_proc_sig_default(0)', eng('wasm_proc_sig_default', 0), -E.EINVAL);
	expectInt('wasm_proc_sig_default(65)', eng('wasm_proc_sig_default', 65), -E.EINVAL);

	/* ---- 10i. unregister: back to the legacy single-process mapping --- */
	expectInt('unregister slot 0', setIds(0, 0, 0, 0), 0);
	expectInt('unregister slot 1', setIds(1, 0, 0, 0), 0);
	expectInt('unregister slot 2', setIds(2, 0, 0, 0), 0);
	expectInt('unregister slot 3', setIds(3, 0, 0, 0), 0);
	selectSlot(0);
	expectInt('pid 100 is gone after unregister', call(62, 100, SIGUSR1), -E.ESRCH);
	expectInt('kill(self pid 1, SIGTERM) works again', call(62, 1, SIGTERM), 0);

	const fpAfter = nonSignalFingerprint();
	if (fpAfter !== fpBefore) {
		fail(`non-signal syscalls changed:\n  before=${fpBefore}\n  after =${fpAfter}`);
	}
	ok('non-signal syscall fingerprint byte-identical', '12 calls + 464 bytes');

	/* ---- 11. no kernel trap anywhere ---------------------------------- */
	if (state.traps.length !== 0) {
		fail('kernel trapped: ' + state.traps.join('; '));
	}
	if (state.hostExit !== null) {
		fail(`signal gate must not call c6_wasm_exit (got ${state.hostExit})`);
	}

	console.log(`checks=${checked} pid=${pid}`);
	console.log(PASS_LINE);
}

const invokedAsCli =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	main().catch((err) => {
		fail(`unexpected error: ${(err && err.stack) || err}`);
	});
}
