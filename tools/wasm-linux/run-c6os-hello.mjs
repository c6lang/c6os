#!/usr/bin/env node
/*
 * L1: run the SAME musl wasm32-linux `hello.wasm` from L0, but let c6os.wasm
 * own the Linux ABI.
 *
 * Import surface of the guest (unchanged from L0):
 *   linux.syscall(n, a1..a6) -> i32    asm-generic / wasm32 numbering
 *   linux.get_thread_area()  -> i32
 *
 * Host side:
 *   1. instantiate build/wasm-load/c6os.wasm with every `env.c6_wasm_*`
 *      import it declares (fs/net/module-lifecycle stubs return -ENOSYS);
 *   2. `c6os_init()`;
 *   3. instantiate hello.wasm and translate its asm-generic syscalls into the
 *      x86-64 numbered `lx_syscall_wasm(nr, a1..a6)` export.
 *
 * Cross-linear-memory I/O: c6os can only dereference pointers inside its own
 * 2 MiB memory (WASM_MEM_LIMIT), so `write` copies the guest buffer to the
 * scratch page at 0x180000 before forwarding.  c6os then routes fd 1 to its
 * console object, which calls back into `c6_wasm_write`; that import copies
 * the bytes out to stdout.  This is the L1 evidence that the output really
 * travelled through c6os rather than being printed by the host directly.
 *
 * Deliberately NOT the agent path: tools/wasm-host/run-agent.mjs and its
 * `env.uya_wasm_syscall` entry are untouched.
 *
 * Usage:
 *   node tools/wasm-linux/run-c6os-hello.mjs [hello.wasm] [c6os.wasm]
 *
 * Env:
 *   WASM_LINUX_HELLO   override the hello module (default build/wasm-linux/)
 *   WASM_LINUX_C6OS    override c6os.wasm (default build/wasm-load/c6os.wasm)
 *   WASM_LINUX_BUILD_DIR  override the build root for hello.wasm
 *
 * Guest stdout goes to fd 1 byte-for-byte; every diagnostic goes to stderr, so
 * `node ... | cat` still sees only `hello wasm32-linux`.  Exit status is the
 * guest's exit code (0 for this hello).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const DEFAULT_HELLO = path.resolve(
	process.env.WASM_LINUX_HELLO || path.join(BUILD_ROOT, 'hello.wasm')
);
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_LINUX_C6OS || path.join(REPO_ROOT, 'build/wasm-load/c6os.wasm')
);

const PAGE_SIZE = 65536;

/* errno values are identical on both sides (-errno convention). */
const EBADF = -9;
const ENOMEM = -12;
const EFAULT = -14;
const EINVAL = -22;
const ENOSYS = -38;

/*
 * Guest numbers are asm-generic (musl wasm32).  c6os numbers are x86-64.
 * The four socket numbers that c6os drifts on (44/45/46/47 vs 64/65) are
 * intentionally absent from this L1 table: L1 only needs the hello subset and
 * `docs/archive/wasm-linux-abi-gaps.md` §0.2 says not to reuse them.
 */
const G = Object.freeze({
	write: 64,
	exit: 93,
	exit_group: 94,
	set_tid_address: 96,
	clock_gettime: 113,
	getpid: 172,
	gettid: 178,
	brk: 214,
	set_thread_area: 244,
	wasm_get_args: 245,
	clock_gettime64: 403,
});

const C6 = Object.freeze({
	write: 1,
	clock_gettime: 228,
	getpid: 39,
	gettid: 186,
});

const SYS_NAMES = Object.freeze({
	[G.write]: 'write',
	[G.exit]: 'exit',
	[G.exit_group]: 'exit_group',
	[G.set_tid_address]: 'set_tid_address',
	[G.clock_gettime]: 'clock_gettime',
	[G.getpid]: 'getpid',
	[G.gettid]: 'gettid',
	[G.brk]: 'brk',
	[G.set_thread_area]: 'set_thread_area',
	[G.wasm_get_args]: 'wasm_get_args',
	[G.clock_gettime64]: 'clock_gettime64',
});

/*
 * c6os linear-memory scratch.  0x180000 is inside its 2 MiB WASM_MEM_LIMIT and
 * matches the C6.A slot used by the agent bridge.  Writes larger than the
 * remaining 512 KiB are chunked through the same slot.
 */
const SCRATCH = 0x180000;
const SCRATCH_CAP = 0x200000 - SCRATCH;

const MAX_LOGGED_SYSCALLS = 8;

function asI32(value) {
	return value | 0;
}

function asU32(value) {
	return value >>> 0;
}

function nameOf(nr) {
	return SYS_NAMES[nr] || `syscall_${nr}`;
}

function fail(message) {
	throw new Error(message);
}

class GuestExit extends Error {
	constructor(code) {
		super(`guest exited with code ${code}`);
		this.name = 'GuestExit';
		this.code = code;
	}
}

/**
 * Run hello.wasm on top of c6os.wasm.
 *
 * @param {object} [options]
 * @param {string} [options.helloPath]
 * @param {string} [options.c6osPath]
 * @param {(line: string) => void} [options.log] stderr-style diagnostic sink
 * @param {(buf: Buffer) => number} [options.writeStdout] fd-1 sink
 * @returns {{code:number, forwardedSyscalls:number, c6osCalls:number,
 *            localSyscalls:number, kernelWriteCalls:number,
 *            kernelWriteBytes:number, records:object[]}}
 */
export function runC6osHello(options = {}) {
	const helloPath = path.resolve(options.helloPath || DEFAULT_HELLO);
	const c6osPath = path.resolve(options.c6osPath || DEFAULT_C6OS);
	const log = options.log || ((line) => process.stderr.write(`${line}\n`));
	const writeStdout = options.writeStdout || ((buf) => fs.writeSync(1, buf));

	if (!fs.existsSync(c6osPath)) {
		fail(`c6os.wasm not found: ${c6osPath}`);
	}
	if (!fs.existsSync(helloPath)) {
		fail(`hello.wasm not found: ${helloPath} (run node tools/wasm-linux/check-hello.mjs first)`);
	}

	const c6osBytes = fs.readFileSync(c6osPath);
	if (c6osBytes.subarray(0, 4).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const helloBytes = fs.readFileSync(helloPath);
	if (helloBytes.subarray(0, 4).toString('hex') !== '0061736d') {
		fail(`${helloPath} is not a wasm module`);
	}

	/* ---------------- c6os: host imports --------------------------------- */

	let kernel = null;
	let kernelMemory = null;
	let kernelExitCode = null;
	let kernelWriteCalls = 0;
	let kernelWriteBytes = 0;

	const c6env = {
		c6_wasm_now: () => BigInt(Date.now()) * 1000000n,

		// The only console sink c6os exposes.  It gets no fd argument: c6os's
		// fd 1/2 both resolve to the same OBJ_TTY object, so L1 output is
		// stdout (same as the L0 host for fd 1).
		c6_wasm_write: (ptr, len) => {
			const p = asU32(ptr);
			const n = asI32(len);
			if (n < 0) return EINVAL;
			const mem = new Uint8Array(kernel.exports.memory.buffer);
			if (p > mem.length || n > mem.length - p) return EFAULT;
			// Copy out because the guest-side buffer must stay valid even if
			// c6os grows memory later (today it does not).
			const buf = Buffer.from(mem.subarray(p, p + n));
			try {
				const written = writeStdout(buf);
				kernelWriteCalls += 1;
				kernelWriteBytes += buf.length;
				return written;
			} catch {
				return EBADF;
			}
		},

		c6_wasm_exit: (code) => {
			kernelExitCode = asI32(code);
			log(`[c6os-hello] c6os c6_wasm_exit(${kernelExitCode})`);
		},

		c6_wasm_read: () => ENOSYS,
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
		 * and the kernel then uses its documented 80x24 default instead of a
		 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
		c6_wasm_winsize_rows: () => 0,
		c6_wasm_winsize_cols: () => 0,
		c6_wasm_winsize_seq: () => 0,
		c6_wasm_poll_get: () => 0,

		c6_wasm_module_load: () => ENOSYS,
		c6_wasm_module_start: () => ENOSYS,
		c6_wasm_module_step: () => ENOSYS,
		c6_wasm_module_exit: () => ENOSYS,

		c6_wasm_fs_open: () => ENOSYS,
		c6_wasm_fs_read: () => ENOSYS,
		c6_wasm_fs_write: () => ENOSYS,
		c6_wasm_fs_close: () => ENOSYS,
		c6_wasm_fs_fstat: () => ENOSYS,
		c6_wasm_fs_getcwd: () => ENOSYS,
		c6_wasm_fs_readlinkat: () => ENOSYS,
		c6_wasm_fs_mkdir: () => ENOSYS,
		c6_wasm_fs_stat: () => ENOSYS,
		c6_wasm_fs_access: () => ENOSYS,
		c6_wasm_fs_getdents64: () => ENOSYS,
		c6_wasm_fs_unlinkat: () => ENOSYS,
		c6_wasm_fs_renameat: () => ENOSYS,
		c6_wasm_fs_symlinkat: () => ENOSYS,
		c6_wasm_fs_chmod: () => ENOSYS,
		c6_wasm_fs_fchmod: () => ENOSYS,
		c6_wasm_fs_chdir: () => ENOSYS,
		c6_wasm_fs_fchdir: () => ENOSYS,
		c6_wasm_fs_umask: () => ENOSYS,
		c6_wasm_fs_pread64: () => ENOSYS,
		c6_wasm_fs_statfs: () => ENOSYS,
		c6_wasm_fs_fstatfs: () => ENOSYS,
		c6_wasm_fs_statx: () => ENOSYS,

/* UNIT-TEST-ONLY deterministic xorshift32 stub: fills the requested
		 * range so callers see real-shaped entropy.  Production hosts use
		 * crypto.randomFillSync / crypto.getRandomValues. */
		c6_wasm_getrandom: (() => {
			let randState = 0x12345678;
			return (buf, len) => {
				const p = buf >>> 0;
				const n = len >>> 0;
				const mem = new Uint8Array(kernel.exports.memory.buffer);
				if (p > mem.length || n > mem.length - p) return EFAULT;
				for (let i = 0; i < n; i++) {
					randState ^= randState << 13;
					randState >>>= 0;
					randState ^= randState >>> 17;
					randState ^= randState << 5;
					randState >>>= 0;
					mem[p + i] = randState & 0xff;
				}
				return n;
			};
		})(),

		c6_wasm_socket_open: () => ENOSYS,
		c6_wasm_socket_connect: () => ENOSYS,
		c6_wasm_socket_send: () => ENOSYS,
		c6_wasm_socket_recv: () => ENOSYS,
		c6_wasm_socket_sendto: () => ENOSYS,
		c6_wasm_socket_recvfrom: () => ENOSYS,
		c6_wasm_socket_close: () => ENOSYS,
		c6_wasm_getsockopt: () => ENOSYS,
		c6_wasm_setsockopt: () => ENOSYS,

		// i64-returning imports must yield BigInt in JS.
		c6_wasm_fs_lseek: () => BigInt(ENOSYS),

		// Not imported by today's wasm kernel, but harmless and present in
		// case the port starts using the compiler's mem* helpers.
		memset: (dst, value, n) => {
			const p = asU32(dst);
			const len = asU32(n);
			new Uint8Array(kernel.exports.memory.buffer).fill(asU32(value) & 0xff, p, p + len);
			return dst;
		},
		memcpy: (dst, src, n) => {
			const d = asU32(dst);
			const s = asU32(src);
			const len = asU32(n);
			new Uint8Array(kernel.exports.memory.buffer).copyWithin(d, s, s + len);
			return dst;
		},
		memmove: (dst, src, n) => {
			const d = asU32(dst);
			const s = asU32(src);
			const len = asU32(n);
			new Uint8Array(kernel.exports.memory.buffer).copyWithin(d, s, s + len);
			return dst;
		},
	};

	const c6osModule = new WebAssembly.Module(c6osBytes);
	const c6osImports = WebAssembly.Module.imports(c6osModule);
	for (const imp of c6osImports) {
		const id = `${imp.module}.${imp.name}`;
		if (imp.module !== 'env' || imp.kind !== 'function' || typeof c6env[imp.name] !== 'function') {
			fail(`c6os imports ${id} (${imp.kind}) but this bridge does not provide it`);
		}
	}

	kernel = new WebAssembly.Instance(c6osModule, { env: c6env });
	kernelMemory = kernel.exports.memory;
	if (!(kernelMemory instanceof WebAssembly.Memory)) {
		fail('c6os.wasm exports no linear memory');
	}
	if (typeof kernel.exports.c6os_init !== 'function') {
		fail('c6os.wasm does not export c6os_init');
	}
	if (typeof kernel.exports.lx_syscall_wasm !== 'function') {
		fail('c6os.wasm does not export lx_syscall_wasm');
	}
	if (kernelMemory.buffer.byteLength < SCRATCH + 16) {
		fail(`c6os memory is ${kernelMemory.buffer.byteLength} B, smaller than the bridge scratch`);
	}

	log(`[c6os-hello] c6os=${c6osPath} bytes=${c6osBytes.length} imports=${c6osImports.length}`);
	kernel.exports.c6os_init();
	log(`[c6os-hello] c6os_init=ok memory=${kernelMemory.buffer.byteLength}`);

	/* ---------------- hello guest: module shape -------------------------- */

	const helloModule = new WebAssembly.Module(helloBytes);
	const helloImports = WebAssembly.Module.imports(helloModule);
	const allowed = new Set(['linux.syscall', 'linux.get_thread_area']);
	for (const imp of helloImports) {
		const id = `${imp.module}.${imp.name}`;
		if (imp.kind !== 'function' || !allowed.has(id)) {
			fail(`hello.wasm imports unsupported '${id}' (${imp.kind})`);
		}
	}
	if (!helloImports.some((imp) => `${imp.module}.${imp.name}` === 'linux.syscall')) {
		fail("hello.wasm does not import 'linux.syscall'");
	}
	const helloExports = WebAssembly.Module.exports(helloModule);
	if (!helloExports.some((exp) => exp.kind === 'memory')) {
		fail('hello.wasm exports no memory');
	}
	if (!helloExports.some((exp) => exp.kind === 'function' && exp.name === '_start')) {
		fail("hello.wasm does not export '_start'");
	}
	log(
		`[c6os-hello] hello=${helloPath} bytes=${helloBytes.length} imports=` +
			helloImports.map((imp) => `${imp.module}.${imp.name}`).join(',')
	);

	/* ---------------- guest state / bridge helpers ----------------------- */

	let guest = null;
	let guestMemory = null;
	let threadArea = 0;
	let fallbackThreadArea = 0;
	let heapBase = 0;
	let brkPointer = 0;

	let c6osCalls = 0;
	let forwardedSyscalls = 0;
	let localSyscalls = 0;
	const forwardedByName = new Map();
	const records = [];
	const unknownSyscalls = new Set();

	function guestBytes() {
		return new Uint8Array(guestMemory.buffer);
	}

	function guestView() {
		return new DataView(guestMemory.buffer);
	}

	function kernelBytes() {
		return new Uint8Array(kernel.exports.memory.buffer);
	}

	function guestRangeOk(ptr, len) {
		const size = guestMemory.buffer.byteLength;
		return ptr <= size && len <= size - ptr;
	}

	/* Forward to c6os's x86-64 numbered export; returns a JS number or -errno. */
	function c6Call(nr, a1, a2, a3, a4, a5, a6) {
		c6osCalls += 1;
		try {
			const ret = kernel.exports.lx_syscall_wasm(
				BigInt(nr),
				BigInt(a1 ?? 0),
				BigInt(a2 ?? 0),
				BigInt(a3 ?? 0),
				BigInt(a4 ?? 0),
				BigInt(a5 ?? 0),
				BigInt(a6 ?? 0)
			);
			return Number(BigInt.asIntN(64, ret));
		} catch (err) {
			log(`[c6os-hello] c6os trap in nr=${nr}: ${err && err.message ? err.message : err}`);
			return EFAULT;
		}
	}

	function note(nr, ret, detail, forwarded) {
		const record = { nr, name: nameOf(nr), ret, detail, forwarded };
		records.push(record);
		if (forwarded) {
			forwardedSyscalls += 1;
			forwardedByName.set(nr, (forwardedByName.get(nr) || 0) + 1);
		} else {
			localSyscalls += 1;
		}
		if (records.length <= MAX_LOGGED_SYSCALLS) {
			log(`[c6os-hello] syscall ${record.name}(${nr})->${ret} ${detail}`);
		}
	}

	/* ---- write(2): guest buffer -> c6os scratch -> c6os console -------- */

	function sysWrite(fd, ptr, count) {
		fd = asI32(fd);
		ptr = asU32(ptr);
		count = asI32(count);
		if (count < 0) return EINVAL;
		if (count === 0) return 0;
		if (!guestRangeOk(ptr, count)) return EFAULT;

		let done = 0;
		while (done < count) {
			const chunk = Math.min(count - done, SCRATCH_CAP);
			kernelBytes().set(guestBytes().subarray(ptr + done, ptr + done + chunk), SCRATCH);
			const ret = c6Call(C6.write, fd, SCRATCH, chunk, 0, 0, 0);
			if (ret < 0) return done > 0 ? done : ret;
			done += ret;
			if (ret < chunk) break; // short write: surface it like POSIX write(2)
		}
		return done;
	}

	/* ---- clock_gettime(2): 113 (two i32) and 403 (16-byte time64) ------ */

	function sysClockGettime(clk, ptr, wide) {
		clk = asI32(clk);
		ptr = asU32(ptr);
		const size = wide ? 16 : 8;
		if (!guestRangeOk(ptr, size)) return EFAULT;

		const kv = kernelBytes();
		kv.fill(0, SCRATCH, SCRATCH + 16);
		const ret = c6Call(C6.clock_gettime, clk, SCRATCH, 0, 0, 0, 0);
		if (ret !== 0) return ret;

		if (wide) {
			// c6os fills struct WasmTimespec { i64 sec, i64 nsec } = 16 B, which
			// is exactly the wasm32 time64 layout musl's fallback asks for.
			guestBytes().set(kernelBytes().subarray(SCRATCH, SCRATCH + 16), ptr);
			return 0;
		}

		// musl's 113 fallback expects `long ts[2]` (two 32-bit words): widen
		// each c6os i64 field back down to the wasm32 register-sized slot.
		const dv = new DataView(kernel.exports.memory.buffer);
		const sec = dv.getBigInt64(SCRATCH, true);
		const nsec = dv.getBigInt64(SCRATCH + 8, true);
		const gv = guestView();
		gv.setInt32(ptr, Number(BigInt.asIntN(32, sec)), true);
		gv.setInt32(ptr + 4, Number(BigInt.asIntN(32, nsec)), true);
		return 0;
	}

	/* ---- brk(2): guest-local heap ------------------------------------- */

	/*
	 * NOT forwarded to c6os `brk` (x86-64 nr 12): g_brk points into the
	 * kernel's own linear memory, while a guest break must live in the
	 * guest's memory.  musl-wasm32 implements brk() itself with
	 * __builtin_wasm_memory_grow and never issues this syscall, but keeping
	 * the L0 semantics makes the bridge usable for other static programs.
	 */
	function sysBrk(addr) {
		addr = asU32(addr);
		if (!heapBase) return ENOSYS;
		if (addr === 0) return asI32(brkPointer);
		if (addr < heapBase) return ENOMEM;

		const size = guestMemory.buffer.byteLength;
		if (addr > size) {
			const pages = Math.ceil((addr - size) / PAGE_SIZE);
			try {
				guestMemory.grow(pages);
			} catch {
				return ENOMEM;
			}
		}
		brkPointer = addr;
		return asI32(brkPointer);
	}

	/* ---- thread pointer ------------------------------------------------ */

	function getThreadArea() {
		if (threadArea) return asI32(threadArea);
		if (fallbackThreadArea) return asI32(fallbackThreadArea);
		// Same fallback as the L0 host for a program that asks for __get_tp
		// before __init_tp has run: one zeroed guest page.
		try {
			const pagesBefore = guestMemory.grow(1);
			fallbackThreadArea = asU32(pagesBefore * PAGE_SIZE);
			new Uint8Array(guestMemory.buffer, fallbackThreadArea, PAGE_SIZE).fill(0);
			return asI32(fallbackThreadArea);
		} catch {
			return 0;
		}
	}

	/* ---- asm-generic -> c6os x86-64 dispatch --------------------------- */

	function syscall(rawNr, a1, a2, a3, a4) {
		const nr = asU32(rawNr);
		let ret;

		switch (nr) {
			case G.write: {
				ret = sysWrite(a1, a2, a3);
				note(nr, ret, `via c6os write(${asI32(a1)})`, true);
				return ret;
			}
			case G.exit:
			case G.exit_group: {
				ret = asI32(a1) & 0xff;
				note(nr, ret, 'local exit (unwinds _start)', false);
				throw new GuestExit(ret);
			}
			case G.set_thread_area: {
				threadArea = asU32(a1);
				note(nr, 0, `local thread_area=0x${threadArea.toString(16)}`, false);
				return 0;
			}
			case G.set_tid_address: {
				// musl stores this return value as td->tid; returning 0 makes
				// __init_tp fail and the pin traps (unreachable) on startup.
				note(nr, 1, 'local tid=1', false);
				return 1;
			}
			case G.wasm_get_args: {
				// hello ignores argv/env and its linear memory is zeroed, so the
				// untouched wasm_process_args reads back as argc=0/envc=0.
				note(nr, 0, 'local (zeroed args => argc=0)', false);
				return 0;
			}
			case G.clock_gettime: {
				ret = sysClockGettime(a1, a2, false);
				note(nr, ret, 'via c6os clock_gettime(228)', true);
				return ret;
			}
			case G.clock_gettime64: {
				ret = sysClockGettime(a1, a2, true);
				note(nr, ret, 'via c6os clock_gettime(228)', true);
				return ret;
			}
			case G.getpid: {
				ret = c6Call(C6.getpid, 0, 0, 0, 0, 0, 0);
				note(nr, ret, 'via c6os getpid(39)', true);
				return ret;
			}
			case G.gettid: {
				ret = c6Call(C6.gettid, 0, 0, 0, 0, 0, 0);
				note(nr, ret, 'via c6os gettid(186)', true);
				return ret;
			}
			case G.brk: {
				ret = sysBrk(a1);
				note(nr, ret, 'local guest brk (per-linear-memory)', false);
				return ret;
			}
			default: {
				if (!unknownSyscalls.has(nr)) {
					unknownSyscalls.add(nr);
					log(`[c6os-hello] unhandled guest syscall ${nr} (${nameOf(nr)}) -> -ENOSYS`);
				}
				note(nr, ENOSYS, 'local -ENOSYS', false);
				return ENOSYS;
			}
		}
	}

	/* ---------------- instantiate the guest and run ---------------------- */

	guest = new WebAssembly.Instance(helloModule, {
		linux: {
			syscall,
			get_thread_area: getThreadArea,
		},
	});
	guestMemory = guest.exports.memory;
	const heap = guest.exports.__heap_base;
	if (heap && typeof heap.value === 'number') {
		heapBase = asU32(heap.value);
		brkPointer = heapBase;
	}
	const start = guest.exports._start;
	if (typeof start !== 'function') {
		fail("hello.wasm does not export a callable '_start'");
	}

	const stdoutBefore = kernelWriteBytes;
	log('[c6os-hello] entering guest _start');
	let code = 0;
	try {
		start();
	} catch (err) {
		if (err instanceof GuestExit) {
			code = err.code;
		} else {
			throw err;
		}
	}

	/* ---------------- evidence summary ---------------------------------- */

	const forwardedNames = [...forwardedByName.entries()]
		.map(([nr, n]) => `${nameOf(nr)}=${n}`)
		.join(' ');
	log(`[c6os-hello] forwarded syscall count=${forwardedSyscalls}`);
	log(
		`[c6os-hello] forwarded via c6os: ${forwardedNames || 'none'} ` +
			`(lx_syscall_wasm calls=${c6osCalls})`
	);
	log(`[c6os-hello] local syscalls=${localSyscalls}`);
	log(
		`[c6os-hello] c6_wasm_write calls=${kernelWriteCalls} ` +
			`bytes=${kernelWriteBytes} (this run=${kernelWriteBytes - stdoutBefore})`
	);
	log(`[c6os-hello] kernel exit code recorded=${kernelExitCode === null ? 'none' : kernelExitCode}`);
	log(`[c6os-hello] guest exit code=${code}`);

	return {
		code,
		forwardedSyscalls,
		c6osCalls,
		localSyscalls,
		kernelWriteCalls,
		kernelWriteBytes,
		records,
	};
}

/* ------------------------------------------------------------------------ */

const invokedAsCli =
	process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	const positional = process.argv.slice(2);
	if (positional.length > 2) {
		console.error('usage: node tools/wasm-linux/run-c6os-hello.mjs [hello.wasm] [c6os.wasm]');
		process.exitCode = 2;
	} else {
		try {
			const result = runC6osHello({
				helloPath: positional[0],
				c6osPath: positional[1],
			});
			process.exitCode = result.code;
		} catch (err) {
			console.error(`FAIL: wasm-linux c6os hello: ${err && err.stack ? err.stack : err}`);
			process.exitCode = 1;
		}
	}
}