#!/usr/bin/env node
/*
 * Minimal Node host for wasm32-linux modules built against the tombl/musl
 * wasm32 sysroot in tools/wasm-linux/.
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
 *    64 write             93 exit              94 exit_group
 *    96 set_tid_address  113 clock_gettime    172 getpid
 *   214 brk              244 set_thread_area  245 wasm_get_args
 * Everything else returns -ENOSYS (-38).  musl's own wasm32 brk() is
 * implemented inside libc via __heap_end + memory.grow, so SYS_brk(214) is
 * only provided for ABI completeness (it needs the `__heap_base` export).
 *
 * Usage:
 *   node tools/wasm-linux/linux-host.mjs <module.wasm>
 *
 * The import/export lists are printed to stderr so the program's stdout stays
 * byte-for-byte its own output.  Set WASM_LINUX_DEBUG=1 to log unhandled
 * syscalls, or WASM_LINUX_HOST_QUIET=1 to silence the module summary.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PAGE_SIZE = 65536;

const ENOSYS = -38;
const E2BIG = -7;
const EBADF = -9;
const ENOMEM = -12;
const EFAULT = -14;
const EINVAL = -22;

const textEncoder = new TextEncoder();
const DEBUG = process.env.WASM_LINUX_DEBUG === '1';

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

/**
 * Run a wasm32-linux module under the minimal `linux.syscall` host.
 *
 * @param {string} wasmPath
 * @param {object} [options]
 * @param {string[]} [options.argv] argv passed through SYS_wasm_get_args
 * @param {Record<string,string>} [options.env] env passed through SYS_wasm_get_args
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

	if (verbose) {
		console.error(
			'[linux-host] imports: ' +
				(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)')
		);
		console.error(
			'[linux-host] exports: ' +
				(exports.map((e) => `${e.name}:${e.kind}`).join(', ') || '(none)')
		);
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

	/* ---- write(2) ------------------------------------------------------ */

	function sysWrite(fd, ptr, len) {
		fd = asI32(fd);
		ptr = asU32(ptr);
		len = asI32(len);
		if (len < 0) return EINVAL;
		if (ptr + len > byteLength()) return EFAULT;
		if (fd !== 1 && fd !== 2) return EBADF;
		// Copy before touching the fs: a later memory.grow can detach the
		// visitor's view of the guest buffer.
		const out = Buffer.from(new Uint8Array(memory().buffer, ptr, len));
		try {
			return fs.writeSync(fd, out);
		} catch {
			return EBADF;
		}
	}

	/* ---- clock_gettime(2) ---------------------------------------------- */

	function sysClockGettime(clk, ptr) {
		clk = asI32(clk);
		ptr = asU32(ptr);
		if (ptr + 8 > byteLength()) return EFAULT;

		let sec;
		let nsec;
		if (clk === 1) {
			// CLOCK_MONOTONIC: nanosecond resolution.
			const now = process.hrtime.bigint();
			sec = Number(now / 1000000000n);
			nsec = Number(now % 1000000000n);
		} else {
			// CLOCK_REALTIME and friends: millisecond resolution is enough.
			const ms = Date.now();
			sec = Math.floor(ms / 1000);
			nsec = (ms % 1000) * 1000000;
		}

		// The 113 fallback in musl's wasm32 clock_gettime() expects `long
		// ts[2]` (two i32 values); musl widens that into its 64-bit time_t.
		const dv = view();
		dv.setInt32(ptr, sec | 0, true);
		dv.setInt32(ptr + 4, nsec | 0, true);
		return 0;
	}

	/* ---- brk(2) -------------------------------------------------------- */

	function sysBrk(addr) {
		addr = asU32(addr);
		if (addr === 0) return asI32(brkPointer);
		if (!brkPointer) return ENOSYS;
		if (addr < heapBase) return ENOMEM;

		const mem = memory();
		if (addr > mem.buffer.byteLength) {
			const pages = Math.ceil((addr - mem.buffer.byteLength) / PAGE_SIZE);
			try {
				mem.grow(pages);
			} catch {
				return ENOMEM;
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

	/* ---- wasm_get_args (custom syscall 245) ---------------------------- */

	function sysWasmGetArgs(ptr, cap) {
		ptr = asU32(ptr);
		cap = asI32(cap);

		// struct wasm_process_args {
		//     int len, envc, argc; char **argv, **envp; char data[];
		// };
		const HEADER = 20;
		if (cap < HEADER) return E2BIG;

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

		if (total > cap || ptr + total > byteLength()) return E2BIG;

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

	/* ---- dispatch ------------------------------------------------------ */

	function syscall(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
		switch (asI32(nr)) {
			case 64:
				return sysWrite(a1, a2, a3);
			case 93: // exit
			case 94: // exit_group
				throw new GuestExit(asI32(a1) & 0xff);
			case 96: // set_tid_address
				return 1;
			case 113:
				return sysClockGettime(a1, a2);
			case 172: // getpid
				return 1;
			case 214:
				return sysBrk(a1);
			case 244: // set_thread_area
				return sysSetThreadArea(a1);
			case 245: // wasm_get_args
				return sysWasmGetArgs(a1, a2);
			default:
				if (DEBUG) console.error(`[linux-host] unhandled syscall ${asI32(nr)}`);
				return ENOSYS;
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
	const wasmArg = process.argv[2];
	if (!wasmArg) {
		console.error('usage: node tools/wasm-linux/linux-host.mjs <module.wasm>');
		process.exit(2);
	}

	try {
		const code = runWasm(path.resolve(wasmArg), {
			verbose: process.env.WASM_LINUX_HOST_QUIET !== '1',
		});
		process.exitCode = code;
	} catch (err) {
		console.error(err?.stack ?? String(err));
		process.exitCode = 1;
	}
}