#!/usr/bin/env node
/*
 * M2/M3 验收：让 c6os.wasm 的**规范 i64 入口**接住一个 x64lang 形状的
 * wasm32 guest。
 *
 * x64lang 提升出来的模块只导入一条函数：
 *
 *   linux.syscall(nr:i64, a1..a6:i64) -> i64
 *
 * 其中号是 x86_64 Linux 号、返回值是 -errno、指针参数是 guest 自己线性内存里
 * 的 32 位偏移（x64lang 的 x64_addr() 之后的值）。c6os 只认自己内存里的指针，
 * 所以本驱动在 `linux.syscall` 的 JS 闭包里做按号跨内存拷贝：
 *
 *   guest 线性内存 --copy--> c6os scratch(0x180000) --linux_syscall--> c6os
 *   guest 线性内存 <--copy-- c6os scratch            <--linux_syscall-- c6os
 *
 * 绑定优先级：
 *   1. `kernel.exports.linux_syscall`（规范入口，i64×7：nr + a0..a5）——
 *      号表/`-EINVAL`/`-ENOSYS` 全由内核负责，本驱动的闭包只做跨内存拷贝与
 *      exit sentinel，**不再维护宿主侧号白名单**；
 *   2. 旧内核只有 legacy `lx_syscall_wasm`（i64×7：nr + a0..a5）时回退到它并
 *      打印一行 warn；此时保留宿主侧号白名单（legacy 对同号语义不同，socket
 *      号直接 -ENOSYS），getcwd 也没有结尾 NUL，断言会明确失败而不是假装通过。
 *
 * 两种 guest 来源：
 *   - 默认：每次用 clang 重编 synthetic-guest.c（x64lang 形状的合成 guest），
 *     断言它写出的固定文本、getcwd/clock_gettime/getpid 等证据；
 *   - `WASM_LINUX_ABI_GUEST=<path>`：跳过编译，直接跑该 wasm —— 用于
 *     **真实 x64lang 产物**。此时仍断言 imports 恰为一条 `linux.syscall`、
 *     exports 含 `memory`/`_start`，但不再断言合成文本，改为打印 guest 的
 *     stdout hex/可打印文本与 exit code；exit 仍必须经 `linux.syscall` 的
 *     sentinel 展开（sentinel 语义保留），并逐条打印 guest 发起的
 *     `linux.syscall` 与其返回值，便于定位是 x64lang 侧传参还是 c6os 侧语义。
 *
 * 用法：
 *   node tools/wasm-linux-abi/run-x64lang-guest.mjs [c6os.wasm]
 *   WASM_LINUX_ABI_GUEST=/tmp/x64lang/build/hello-linux-abi.wasm \
 *     node tools/wasm-linux-abi/run-x64lang-guest.mjs [c6os.wasm]
 *
 * 环境变量：
 *   WASM_LINUX_ABI_GUEST      非空时跑该 wasm（真实产物），不编译合成 guest
 *   WASM_LINUX_ABI_C6OS       覆盖内核 wasm（默认 build/wasm-core/c6os.wasm）
 *   WASM_LINUX_ABI_BUILD_DIR  覆盖产物目录（默认 build/wasm-linux-abi）
 *   WASM_LINUX_ABI_CLANG      覆盖 clang（默认 PATH 里的 clang）
 *   C6_WASM_NET=1             用 makeImports/net-worker 提供真实 Node TCP
 *                             socket host imports（默认全部 -ENOSYS）
 *   C6_WASM_NET_TRACE=1       gate 开启时打印 net-worker 的调试轨迹
 *
 * 干净构建必须用支持 wasm32 target 的 c6（默认 c6c 0.6.7 没有）：
 *   make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak
 *
 * 成功最后一行固定为：
 *   PASS: wasm-linux-abi x64lang-shaped guest
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeImports } from '../wasm-host/imports.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_DIR = path.resolve(
	process.env.WASM_LINUX_ABI_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux-abi')
);
const DEFAULT_C6OS = path.resolve(
	process.env.WASM_LINUX_ABI_C6OS || path.join(REPO_ROOT, 'build/wasm-core/c6os.wasm')
);
const GUEST_SRC = path.join(TOOLS_DIR, 'synthetic-guest.c');
const GUEST_WASM = path.join(BUILD_DIR, 'synthetic-guest.wasm');
const CLANG = process.env.WASM_LINUX_ABI_CLANG || 'clang';

/* 外部 guest：真实 x64lang 产物（例如 hello-linux-abi.wasm）。 */
const GUEST_FILE = process.env.WASM_LINUX_ABI_GUEST
	? path.resolve(process.env.WASM_LINUX_ABI_GUEST)
	: '';
const EXTERNAL = GUEST_FILE !== '';

/* 必须与 synthetic-guest.c 的 k_text 逐字节一致；只在合成模式下断言。 */
const EXPECTED_STDOUT =
	'c6os wasm-linux-abi: hello from x64lang-shaped guest\n';

const PAGE_SIZE = 65536;
const KERNEL_MEM_LIMIT = 0x200000; // abi/wasm-linux/wasm_abi.h: WASM_MEM_LIMIT
/* 与 web/host-worker.js 的 C6.A、tools/wasm-linux/run-c6os-hello.mjs 同一块：
 * 内核 2 MiB 线性内存里 0x180000 起的暂存区，内核 range_ok() 认它。 */
const SCRATCH = 0x180000;
const SCRATCH_CAP = KERNEL_MEM_LIMIT - SCRATCH; // 512 KiB
const SCRATCH_TZ = SCRATCH + 16;
const SCRATCH_REM = SCRATCH + 32;
/* readlinkat bridge: path at SCRATCH, link contents written to a separate
 * 4 KiB page so a full path never overlaps the output. */
const SCRATCH_LINKBUF = SCRATCH + 0x2000;
/* Signal bridge: x64 `struct sigaction` is 32 bytes, kernel sigset 8 bytes.
 * Separate slots so act and old can coexist when both pointers are non-NULL. */
const SCRATCH_SIGACT = SCRATCH + 0x4000;
const SCRATCH_SIGOLD = SCRATCH + 0x4020;
const SCRATCH_SIGSET = SCRATCH + 0x4040;
const SCRATCH_SIGSET_OLD = SCRATCH + 0x4048;
/* Socket bridge scratch: buffers use the low part of the scratch block, the
 * descriptor/result metadata lives in its last 4 KiB so a 508 KiB payload
 * cannot overwrite it. */
const SCRATCH_SOCKET_META = SCRATCH + SCRATCH_CAP - 0x1000;
const SCRATCH_SOCKET_ADDR = SCRATCH_SOCKET_META;
const SCRATCH_SOCKET_ADDRLEN = SCRATCH_SOCKET_META + 1024;
const SCRATCH_SOCKET_OPTVAL = SCRATCH_SOCKET_META + 2048;
const SCRATCH_SOCKET_OPTLEN = SCRATCH_SOCKET_META + 3072;
const SCRATCH_SOCKET_BUF_CAP = SCRATCH_CAP - 0x1000;

const E = Object.freeze({
	EBADF: 9,
	EFAULT: 14,
	EIO: 5,
	EINVAL: 22,
	ENOSYS: 38,
	ERANGE: 34,
	ENOTTY: 25,
	ENOENT: 2,
	ENOTDIR: 20,
	EACCES: 13,
	ELOOP: 40,
	ENAMETOOLONG: 36,
	ENOPROTOOPT: 92,
});

/*
 * **回退模式专用**号表（旧内核只有 legacy `lx_syscall_wasm` 时使用）。
 * 规范入口 `linux_syscall` 存在时这张表不参与任何判断：nr 的高 32 位校验、
 * 白名单和 -ENOSYS 全在核心里；这里只保留 legacy 分派层真正能接住的号。
 *
 * socket 号已全部从表里移除：规范语义下 socket 族（41/42/44/45/46/47/55/…）
 * 就是 -ENOSYS —— legacy 号表的 send=44/recv=45/sendto=46/recvfrom=47 与 x64
 * 的 44=sendto/45=recvfrom/46=sendmsg/47=recvmsg 不同义，不能转发。
 */
const LEGACY_KNOWN = new Set([
	0, 1, 3, 5, 7, 8, 12, 13, 14, 16, 32, 33, 35, 39, 60, 72, 79, 96, 186,
	228, 231, 257, 292,
]);

/* 仅用于诊断输出；不是白名单（号表由内核负责）。 */
const NAME = new Map([
	[0, 'read'], [1, 'write'], [2, 'open'], [3, 'close'], [5, 'fstat'], [7, 'poll'],
	[8, 'lseek'], [12, 'brk'], [13, 'rt_sigaction'], [14, 'rt_sigprocmask'],
	[15, 'rt_sigreturn'], [16, 'ioctl'], [32, 'dup'], [33, 'dup2'], [35, 'nanosleep'],
	[39, 'getpid'], [41, 'socket'], [42, 'connect'], [44, 'send'],
	[45, 'recv'], [46, 'sendto'], [47, 'recvfrom'], [54, 'setsockopt'], [55, 'getsockopt'],
	[60, 'exit'], [62, 'kill'], [72, 'fcntl'], [79, 'getcwd'], [96, 'gettimeofday'],
	[131, 'sigaltstack'], [186, 'gettid'], [200, 'tkill'], [228, 'clock_gettime'],
	[231, 'exit_group'], [234, 'tgkill'],
	[257, 'openat'], [267, 'readlinkat'], [292, 'dup3'],
]);

class GuestExit extends Error {
	constructor(code) {
		super(`guest exit_group(${code})`);
		this.name = 'GuestExit';
		this.code = code;
	}
}

/* 由 main() 填好，供 fail() 在失败路径上补打 guest 的 syscall 轨迹。 */
let ACTIVE_STATE = null;

function dumpGuestTrace() {
	const state = ACTIVE_STATE;
	if (!EXTERNAL || state === null || state.syscallTrace.length === 0) return;
	console.error(
		`FAIL-CONTEXT: guest made ${state.syscallTrace.length} linux.syscall call(s):`
	);
	for (const line of state.syscallTrace) console.error('  ' + line);
}

function fail(message) {
	dumpGuestTrace();
	console.error('FAIL: wasm-linux-abi x64lang-shaped guest: ' + message);
	process.exit(1);
}

function nameOf(nr) {
	return NAME.get(nr) || `syscall_${nr}`;
}

function fmtArg(value) {
	const u = BigInt.asUintN(64, value);
	return u <= 0xffffn ? u.toString(10) : '0x' + u.toString(16);
}

/* ---------------- guest 来源：合成编译 / 外部 artifact ---------------------- */

function buildGuest() {
	if (!fs.existsSync(GUEST_SRC)) fail(`guest source missing: ${GUEST_SRC}`);
	fs.mkdirSync(BUILD_DIR, { recursive: true });
	const args = [
		'--target=wasm32-unknown-unknown',
		'-nostdlib',
		'-O1',
		'-Wl,--no-entry',
		'-Wl,--export=_start',
		'-Wl,--export=memory',
		'-Wl,--allow-undefined',
		'-o', GUEST_WASM,
		GUEST_SRC,
	];
	try {
		execFileSync(CLANG, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	} catch (err) {
		const detail = err && err.stderr ? String(err.stderr).trim() : String(err);
		fail(`clang could not build the synthetic guest (${CLANG}): ${detail}`);
	}
	const size = fs.statSync(GUEST_WASM).size;
	console.log(`guest_build=ok compiler=${CLANG} out=${GUEST_WASM} bytes=${size}`);
	return new Uint8Array(fs.readFileSync(GUEST_WASM));
}

function loadGuest() {
	if (!EXTERNAL) return buildGuest();
	if (!fs.existsSync(GUEST_FILE)) {
		fail(`WASM_LINUX_ABI_GUEST points at a missing file: ${GUEST_FILE}`);
	}
	const bytes = new Uint8Array(fs.readFileSync(GUEST_FILE));
	if (
		bytes.length < 8 ||
		Buffer.from(bytes.subarray(0, 4)).toString('hex') !== '0061736d'
	) {
		fail(`WASM_LINUX_ABI_GUEST is not a wasm module: ${GUEST_FILE}`);
	}
	console.log(
		`guest_build=skipped source=external path=${GUEST_FILE} bytes=${bytes.length}`
	);
	return bytes;
}

/* ---------------- 主流程 ----------------------------------------------------- */

async function main() {
	const c6osPath = path.resolve(process.argv[2] || DEFAULT_C6OS);
	if (!fs.existsSync(c6osPath)) {
		console.error(`c6os.wasm not found: ${c6osPath}`);
		console.error('build it first:');
		console.error('  make build/wasm-core/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak');
		console.error('(the default c6c 0.6.7 toolchain has no wasm32 target; use c6.bak)');
		fail('kernel wasm is missing');
	}

	const kernelBytesFile = new Uint8Array(fs.readFileSync(c6osPath));
	if (Buffer.from(kernelBytesFile.subarray(0, 4)).toString('hex') !== '0061736d') {
		fail(`${c6osPath} is not a wasm module`);
	}
	const kernelModule = new WebAssembly.Module(kernelBytesFile);
	const kernelExports = WebAssembly.Module.exports(kernelModule).map((e) => e.name);
	for (const wanted of ['memory', 'c6os_init']) {
		if (!kernelExports.includes(wanted)) {
			fail(`c6os.wasm does not export '${wanted}'`);
		}
	}
	/* 规范入口优先；旧内核只有 legacy 导出时回退（一行 warn + 宿主侧号表）。 */
	const canonicalKernel = kernelExports.includes('linux_syscall');
	if (canonicalKernel && !kernelExports.includes('linux_exit_code')) {
		fail("c6os.wasm exports 'linux_syscall' but not 'linux_exit_code'");
	}
	if (!canonicalKernel) {
		if (!kernelExports.includes('lx_syscall_wasm')) {
			fail("c6os.wasm exports neither 'linux_syscall' nor 'lx_syscall_wasm'");
		}
		console.warn(
			'WARN: c6os.wasm has no canonical linux_syscall export; falling back to ' +
				'legacy lx_syscall_wasm (uya number table: rt_sigaction is a fake ' +
				'success, brk is the kernel heap, getcwd has no trailing NUL)'
		);
	}
	console.log(
		`kernel=${c6osPath} bytes=${kernelBytesFile.length} ` +
			`canonical=${canonicalKernel ? 'linux_syscall' : 'lx_syscall_wasm(fallback)'} ` +
			`exports=${kernelExports.join(',')}`
	);

	/* ---- 状态：内核实例 / guest 内存 / 捕获的事件 ---- */

	const state = {
		kernel: null,
		guestMemory: null,
		kernelWritten: [], // c6_wasm_write 捕获的字节（跨多次写入拼接）
		kernelWriteCalls: 0,
		kernelWriteBytes: 0,
		nowCalls: 0,
		kernelExitCode: null,
		kernelExitRecorded: null, // canonical 内核 linux_exit_code() 的记账值
		kernelTraps: [],
		kernelCalls: 0,
		forwarded: new Map(),
		exitNr: null,
		exitCode: null,
		clockBytes: null,
		cwdBytes: null,
		cwdRet: null,
		cwdGuestPtr: null,
		getpidRet: null,
		guestRunning: false, // 只追踪 _start() 之后 guest 自己发起的调用
		guestCalls: 0,
		syscallTrace: [],
		netCalls: 0,
		netErrors: [],
	};
	ACTIVE_STATE = state;

	let nowNanos = 1700000000n * 1000000000n; // 2023-11-14T22:13:20Z

	/* ---- 可选的真实 Node TCP 宿主（C6_WASM_NET=1） ----
	 * 默认（未设置）保持旧行为：c6_wasm_socket_* 全部 -ENOSYS，现有 gate 的
	 * 确定性不受影响。开启后这些 import 变成对同一个 makeImports 实例的
	 * uya_wasm_syscall 调用，实例绑定 c6os 自己导出的线性内存（指针就是
	 * 内核 offset，无需额外拷贝）。 */
	const NET_GATE = process.env.C6_WASM_NET === '1';
	let netHost = null;
	/* File host：始终开启的 makeImports 实例，只用于 c6_wasm_fs_*。它提供
	 * 真实的 Node fs fd 表（open/read/write/close/fstat/lseek），与 socket
	 * gate 无关——C6_WASM_NET 关闭时 socket 仍然必须 -ENOSYS。 */
	let fsHost = null;

	function fsCall(nr, ...args) {
		if (fsHost === null) return -E.ENOSYS;
		try {
			const ret = fsHost.syscall(BigInt(nr), ...args.map((v) => BigInt(v)));
			return Number(BigInt.asIntN(32, ret));
		} catch (err) {
			const code = err && typeof err.syserrno === 'number' ? err.syserrno : -E.EIO;
			state.netErrors.push(`${nameOf(nr)}: ${(err && err.stack) || err}`);
			return code;
		}
	}

	function fsErrno(err) {
		const map = {
			ENOENT: -E.ENOENT,
			ENOTDIR: -E.ENOTDIR,
			EACCES: -E.EACCES,
			ELOOP: -E.ELOOP,
			ENAMETOOLONG: -E.ENAMETOOLONG,
			EINVAL: -E.EINVAL,
			EFAULT: -E.EFAULT,
			EIO: -E.EIO,
			EBADF: -E.EBADF,
		};
		return map[err && err.code] || -E.EIO;
	}

	/* 与 runner 的 c6_wasm_fs_open 同一口径：dirfd==AT_FDCWD 时按进程 cwd
	 * 解析；其余 dirfd 是宿主 fd（内核已校验过是文件对象），用 /proc/self/fd
	 * 交给 Node；绝对路径按 Linux 忽略 dirfd。 */
	function fsReadlinkatHost(dirfd, pathPtr, pathLen, bufPtr, bufsizRaw) {
		const mem = kernelMem();
		const path = Buffer.from(mem.subarray(pathPtr, pathPtr + pathLen)).toString('utf8');
		const bufsiz = bufsizRaw >>> 0;
		let target = '';
		try {
			let full = path;
			if (dirfd !== -100 && !path.startsWith('/')) {
				full = `/proc/self/fd/${dirfd}/${path}`;
			}
			const out = fs.readlinkSync(full, { encoding: 'buffer' });
			target = out;
		} catch (err) {
			return fsErrno(err);
		}
		const n = Math.min(target.length, bufsiz);
		if (n > 0) mem.set(target.subarray(0, n), bufPtr >>> 0);
		return n;
	}

	function netCall(nr, ...args) {
		if (netHost === null) return -E.ENOSYS;
		state.netCalls += 1;
		try {
			const ret = netHost.syscall(BigInt(nr), ...args.map((v) => BigInt(v)));
			return Number(BigInt.asIntN(32, ret));
		} catch (err) {
			state.netErrors.push(
				`${nameOf(nr)}: ${(err && err.stack) || err}`
			);
			return -E.EIO;
		}
	}

	function kernelMem() {
		return new Uint8Array(state.kernel.exports.memory.buffer);
	}

	function noteForward(nr) {
		state.forwarded.set(nr, (state.forwarded.get(nr) || 0) + 1);
	}

	/* ---- c6os 宿主 import：照抄 tools/wasm-run/run-wasm-core.js 与
	 *      tools/wasm-linux/run-c6os-hello.mjs 的 c6env 形状 ---- */

	const c6env = {
		// clang -nostdlib 会把 llvm.memset/memcpy/memmove 降到这些导入。
		memset: (p, c, n) => {
			const mem = kernelMem();
			const ptr = p >>> 0;
			const len = n >>> 0;
			if (ptr > mem.length || len > mem.length - ptr) return p;
			mem.fill(c & 0xff, ptr, ptr + len);
			return p;
		},
		memcpy: (d, s, n) => {
			const mem = kernelMem();
			const dst = d >>> 0;
			const src = s >>> 0;
			const len = n >>> 0;
			if (dst > mem.length || len > mem.length - dst) return d;
			if (src > mem.length || len > mem.length - src) return d;
			mem.copyWithin(dst, src, src + len);
			return d;
		},
		memmove: (d, s, n) => {
			const mem = kernelMem();
			const dst = d >>> 0;
			const src = s >>> 0;
			const len = n >>> 0;
			if (dst > mem.length || len > mem.length - dst) return d;
			if (src > mem.length || len > mem.length - src) return d;
			mem.copyWithin(dst, src, src + len);
			return d;
		},

		// 内核控制台 -> 本驱动的捕获数组；只在这里出现字节，宿主不直接打印。
		c6_wasm_write: (ptr, len) => {
			const mem = kernelMem();
			const p = ptr >>> 0;
			const n = len >>> 0;
			if (p > mem.length || n > mem.length - p) return -E.EFAULT;
			state.kernelWritten.push(Buffer.from(mem.subarray(p, p + n)));
			state.kernelWriteCalls += 1;
			state.kernelWriteBytes += n;
			return n;
		},

		// 独立模式下没有 task stdin：给确定性的 ENOSYS。
		c6_wasm_read: () => -E.ENOSYS,

		// 每次调用 +1ms，保证 clock_gettime(REALTIME) 非零且单调。
		c6_wasm_now: () => {
			state.nowCalls += 1;
			nowNanos += 1000000n;
			return nowNanos;
		},

		c6_wasm_exit: (code) => {
			state.kernelExitCode = Number(code);
		},

		// 镜像 web/host-worker.js fsGetcwd 的 ABI：写 "cwd\0"，返回不含 NUL 的
		// 长度。getcwd(79) 的桥只把返回长度内的字节拷回 guest，所以 guest 看到
		// 的缓冲没有结尾 NUL —— 这是现有导出的已知缺口，README 有记录。
		c6_wasm_fs_getcwd: (buf, len) => {
			const mem = kernelMem();
			const p = buf >>> 0;
			const n = len >>> 0;
			const cwd = Buffer.from('/\0', 'latin1');
			if (n < cwd.length) return -E.ERANGE;
			if (p > mem.length || cwd.length > mem.length - p) return -E.EFAULT;
			mem.set(cwd, p);
			return 1;
		},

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

		/* File host imports: real Node fs through makeImports, always on and
		 * independent of the C6_WASM_NET socket gate. c6_wasm_fs_open uses
		 * the same fs.openSync path as openat (AT_FDCWD resolved by the
		 * kernel to dirfd=-100); the returned fd is a real makeImports fd. */
		c6_wasm_fs_open: (dirfd, pathPtr, pathLen, flags, mode) =>
			fsCall(257, dirfd, pathPtr, flags, mode),
		c6_wasm_fs_read: (fd, buf, len) => fsCall(0, fd, buf, len),
		c6_wasm_fs_write: (fd, buf, len) => fsCall(1, fd, buf, len),
		c6_wasm_fs_close: (fd) => fsCall(3, fd),
		c6_wasm_fs_fstat: (fd, st) => fsCall(5, fd, st),
		c6_wasm_fs_lseek: (fd, off, whence) => BigInt(fsCall(8, fd, off, whence)),
		c6_wasm_fs_readlinkat: (dirfd, pathPtr, pathLen, bufPtr, bufsiz) =>
			fsReadlinkatHost(dirfd, pathPtr, pathLen, bufPtr, bufsiz),

		/* M3 path-metadata channels: the fsHost is a makeImports instance
		 * bound to the kernel memory, so pointers are already kernel offsets
		 * and Node's real fs is the VFS behind the canonical entry. */
		c6_wasm_fs_mkdir: (dirfd, pathPtr, pathLen, mode) =>
			fsCall(83, pathPtr, mode),
		c6_wasm_fs_stat: (dirfd, pathPtr, pathLen, flags, stPtr) =>
			fsCall(262, dirfd, pathPtr, stPtr, flags),
		c6_wasm_fs_access: (dirfd, pathPtr, pathLen, mode, flags) =>
			fsCall(439, dirfd, pathPtr, mode, flags),
		c6_wasm_fs_getdents64: (fd, bufPtr, count) =>
			fsCall(217, fd, bufPtr, count),
		/* X4d follow-up path mutations: the synthetic guest in this gate never
		 * issues them, so deterministic -ENOSYS stubs keep the link honest;
		 * check-linux-syscall.mjs and the real adapter carry the semantics. */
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

		/* getrandom(318) host channel: REAL entropy from Node's CSPRNG, never
		 * a deterministic fake.  The canonical kernel validates buf/len/flags
		 * against its own linear memory before calling here. */
		c6_wasm_getrandom: (buf, len, flags) => {
			const mem = kernelMem();
			const p = buf >>> 0;
			const n = len >>> 0;
			if (p > mem.length || n > mem.length - p) return -E.EFAULT;
			crypto.randomFillSync(mem, p, n);
			return n;
		},

		/* Socket host imports: gate off -> deterministic -ENOSYS (old
		 * behavior); gate on -> the shared makeImports instance below.
		 * The getSockOpt padding (0 before lenp) matches the legacy
		 * wasm_syscall 55 layout: (fd, level, optname, val, 0, lenp). */
		c6_wasm_socket_open: (d, t, p) => netCall(41, d, t, p),
		c6_wasm_socket_connect: (fd, addr, len) => netCall(42, fd, addr, len),
		c6_wasm_socket_send: (fd, buf, len, flags) =>
			netCall(44, fd, buf, len, flags),
		c6_wasm_socket_recv: (fd, buf, len, flags) =>
			netCall(45, fd, buf, len, flags),
		c6_wasm_socket_sendto: (fd, buf, len, flags, addr, addrlen) =>
			netCall(46, fd, buf, len, flags, addr, addrlen),
		c6_wasm_socket_recvfrom: (fd, buf, len, flags, addr, addrlenp) =>
			netCall(47, fd, buf, len, flags, addr, addrlenp),
		c6_wasm_socket_close: (fd) => netCall(3, fd),
		c6_wasm_getsockopt: (fd, level, optname, optval, optlen) =>
			netCall(55, fd, level, optname, optval, 0, optlen),
		c6_wasm_setsockopt: (fd, level, optname, optval, optlen) =>
			netCall(54, fd, level, optname, optval, optlen),

		__c6_th_join_all: () => {},
	};

	const kernelImports = WebAssembly.Module.imports(kernelModule);
	for (const imp of kernelImports) {
		if (
			imp.module !== 'env' ||
			imp.kind !== 'function' ||
			typeof c6env[imp.name] !== 'function'
		) {
			fail(
				`c6os.wasm imports ${imp.module}.${imp.name} (${imp.kind}) ` +
					'but this harness does not provide it'
			);
		}
	}

	state.kernel = new WebAssembly.Instance(kernelModule, { env: c6env });
	const kernelMemory = state.kernel.exports.memory;
	if (!(kernelMemory instanceof WebAssembly.Memory)) {
		fail('c6os.wasm exports no linear memory');
	}
	if (kernelMemory.buffer.byteLength < KERNEL_MEM_LIMIT) {
		fail(
			`c6os memory is ${kernelMemory.buffer.byteLength} B, ` +
				`smaller than the ${KERNEL_MEM_LIMIT} B ABI scratch limit`
		);
	}
	state.kernel.exports.c6os_init();
	console.log(
		`kernel_init=ok memory=${kernelMemory.buffer.byteLength} ` +
			`imports=${kernelImports.length}`
	);

	/* File host：始终创建（与 NET_GATE 无关）。socket gate 关闭时 netHost
	 * 仍为 null，socket imports 继续返回 -ENOSYS；fs imports 用 fsHost。 */
	fsHost = makeImports({ memory: kernelMemory });
	console.log(`fs_host=on adapter=makeImports memory=${kernelMemory.buffer.byteLength}`);

	/* ONE makeImports instance, bound to the same linear memory the c6os
	 * kernel sees.  Created only after the kernel instance exists, because
	 * c6os exports the WebAssembly.Memory the net worker's Buffer views use. */
	if (NET_GATE) {
		netHost = makeImports({
			memory: kernelMemory,
			trace: process.env.C6_WASM_NET_TRACE === '1',
		});
		console.log(
			`net_gate=on adapter=makeImports memory=${kernelMemory.buffer.byteLength}`
		);
	} else {
		console.log('net_gate=off socket=ENOSYS');
	}

	/* ---- 跨内存桥：guest 偏移 <-> 内核 scratch ---- */

	function guestMem() {
		return new Uint8Array(state.guestMemory.buffer);
	}

	function guestSize() {
		return state.guestMemory.buffer.byteLength;
	}

	function guestRangeOk(ptr, len) {
		const size = guestSize();
		return ptr <= size && len <= size - ptr;
	}

	/* 指针参数：x64lang 的 x64_addr() 是 32 位偏移；高 32 位非 0 = 不是本
	 * guest 的指针，按规范直接 -EFAULT。 */
	function ptrOf(value) {
		const u = BigInt.asUintN(64, value);
		if ((u >> 32n) !== 0n) return null;
		return Number(u);
	}

	/* 长度/大小参数：允许到 u32 上限，超过就不是本线性内存能表达的。 */
	function lenOf(value) {
		const u = BigInt.asUintN(64, value);
		if (u > 0xffffffffn) return null;
		return Number(u);
	}

	function kernelCall(nr, ...args) {
		state.kernelCalls += 1;
		// 规范入口是 i64×7（nr + a0..a5），legacy 也是 i64×7；桥闭包**始终**
		// 传满 7 个 i64，缺的参数补 0n，绝不因入口不同少传（少传就会丢掉
		// 第 6 个系统调用参数）。
		// nr 原样保留 i64：nr 的高 32 位校验是内核的责任，宿主不截断。
		const nrBig = BigInt.asIntN(64, BigInt(nr));
		noteForward(Number(nrBig));
		const a = [];
		const want = 6;
		for (let i = 0; i < want; i += 1) {
			a.push(i < args.length ? BigInt(args[i]) : 0n);
		}
		try {
			const ret = canonicalKernel
				? state.kernel.exports.linux_syscall(nrBig, ...a)
				: state.kernel.exports.lx_syscall_wasm(nrBig, ...a);
			return Number(BigInt.asIntN(64, ret));
		} catch (err) {
			state.kernelTraps.push(
				`${nameOf(Number(nrBig))}: ${(err && err.message) || err}`
			);
			return -E.EIO;
		}
	}

	function guestCstr(ptr, max) {
		const gb = guestMem();
		const end = Math.min(gb.length, ptr + max);
		for (let i = ptr; i < end; i += 1) {
			if (gb[i] === 0) return i - ptr;
		}
		return null;
	}

	function sysWrite(fd, ptrRaw, countRaw, flagsRaw) {
		const ptr = ptrOf(ptrRaw);
		if (ptr === null) return BigInt(-E.EFAULT);
		const count = lenOf(countRaw);
		if (count === null) return BigInt(-E.EFAULT);
		if (count === 0) return 0n;
		if (!guestRangeOk(ptr, count)) return BigInt(-E.EFAULT);

		const flags = Number(BigInt.asIntN(64, flagsRaw) & 0xffffffffn);
		const src = guestMem();
		let done = 0;
		while (done < count) {
			const chunk = Math.min(count - done, SCRATCH_CAP);
			kernelMem().set(src.subarray(ptr + done, ptr + done + chunk), SCRATCH);
			const ret = kernelCall(1, fd, SCRATCH, chunk, flags);
			if (ret < 0) return BigInt(done > 0 ? done : ret);
			done += ret;
			if (ret < chunk) break; // 短写按 POSIX 语义原样返回
		}
		return BigInt(done);
	}

	function sysRead(fd, ptrRaw, countRaw) {
		const ptr = ptrOf(ptrRaw);
		if (ptr === null) return BigInt(-E.EFAULT);
		const count = lenOf(countRaw);
		if (count === null) return BigInt(-E.EFAULT);
		if (count === 0) return 0n;
		if (!guestRangeOk(ptr, count)) return BigInt(-E.EFAULT);

		const ret = kernelCall(0, fd, SCRATCH, count);
		if (ret > 0) {
			const n = Math.min(ret, count);
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + n), ptr);
		}
		return BigInt(ret);
	}

	function sysClockGettime(clk, tsRaw) {
		const ts = ptrOf(tsRaw);
		if (ts === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(ts, 16)) return BigInt(-E.EFAULT);

		kernelMem().fill(0, SCRATCH, SCRATCH + 16);
		const ret = kernelCall(228, clk, SCRATCH);
		if (ret === 0) {
			state.clockBytes = Buffer.from(kernelMem().subarray(SCRATCH, SCRATCH + 16));
			guestMem().set(state.clockBytes, ts);
		}
		return BigInt(ret);
	}

	function sysGettimeofday(tvRaw, tzRaw) {
		const tv = ptrOf(tvRaw);
		if (tv === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(tv, 16)) return BigInt(-E.EFAULT);
		let tzGuest = 0;
		if (BigInt.asUintN(64, tzRaw) !== 0n) {
			const p = ptrOf(tzRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 8)) return BigInt(-E.EFAULT);
			tzGuest = p;
		}

		kernelMem().fill(0, SCRATCH, SCRATCH_REM + 16);
		// 老内核把 timezone 写在 a1 指向的**内核**内存里，所以 a1 必须是
		// 内核 scratch 偏移，不能把 guest 指针原样传进去。
		const ret = kernelCall(96, SCRATCH, tzGuest ? SCRATCH_TZ : 0);
		if (ret === 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + 16), tv);
			if (tzGuest) {
				guestMem().set(
					kernelMem().subarray(SCRATCH_TZ, SCRATCH_TZ + 8),
					tzGuest
				);
			}
		}
		return BigInt(ret);
	}

	function sysGetcwd(bufRaw, sizeRaw) {
		const buf = ptrOf(bufRaw);
		if (buf === null) return BigInt(-E.EFAULT);
		const size = lenOf(sizeRaw);
		if (size === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, size)) return BigInt(-E.EFAULT);

		// 只清到 scratch 容量：size 由内核校验（0 或 >4096 -> -EINVAL），
		// 不在宿主里复制第二套边界规则。
		const clear = Math.min(size, SCRATCH_CAP);
		if (clear > 0) kernelMem().fill(0, SCRATCH, SCRATCH + clear);
		const ret = kernelCall(79, SCRATCH, size);
		state.cwdGuestPtr = buf;
		state.cwdRet = ret;
		if (ret > 0) {
			// 规范 getcwd 返回**含结尾 NUL** 的长度；返回长度内的字节全部
			// 拷回 guest（这是 M2 修掉的旧缺口）。
			const n = Math.min(ret, size);
			state.cwdBytes = Buffer.from(kernelMem().subarray(SCRATCH, SCRATCH + n));
			guestMem().set(state.cwdBytes, buf);
		}
		return BigInt(ret);
	}

	function sysOpenat(dirfd, pathRaw, flagsRaw, modeRaw) {
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		return BigInt(kernelCall(257, dirfd, SCRATCH, flagsRaw, modeRaw));
	}

	function sysOpen(pathRaw, flagsRaw, modeRaw) {
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		return BigInt(kernelCall(2, SCRATCH, flagsRaw, modeRaw));
	}

	function sysFstat(fd, stRaw) {
		const st = ptrOf(stRaw);
		if (st === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
		kernelMem().fill(0, SCRATCH, SCRATCH + 144);
		const ret = kernelCall(5, fd, SCRATCH);
		if (ret === 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + 144), st);
		}
		return BigInt(ret);
	}

	/* rt_sigaction(13)：act/old 都是 guest 里的 x64 32 字节 sigaction；内核
	 * 只认自己的线性内存偏移，所以按方向跨内存拷贝。sig 与 sigsetsize 是
	 * 标量，原样交给内核校验（SIGKILL/SIGSTOP、sigsetsize=8 都在核心里）。 */
	function sysSigaction(sigRaw, actRaw, oldRaw, sigsetsizeRaw) {
		const act = BigInt.asUintN(64, actRaw);
		const old = BigInt.asUintN(64, oldRaw);
		let actK = 0;
		if (act !== 0n) {
			const p = ptrOf(actRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 32)) return BigInt(-E.EFAULT);
			kernelMem().set(guestMem().subarray(p, p + 32), SCRATCH_SIGACT);
			actK = SCRATCH_SIGACT;
		}
		let oldK = 0;
		let oldGuest = 0;
		if (old !== 0n) {
			oldGuest = ptrOf(oldRaw);
			if (oldGuest === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(oldGuest, 32)) return BigInt(-E.EFAULT);
			oldK = SCRATCH_SIGOLD;
		}
		const ret = kernelCall(13, sigRaw, actK, oldK, sigsetsizeRaw);
		if (ret === 0 && oldK !== 0) {
			guestMem().set(kernelMem().subarray(SCRATCH_SIGOLD, SCRATCH_SIGOLD + 32), oldGuest);
		}
		return BigInt(ret);
	}

	/* rt_sigprocmask(14)：set/old 是 8 字节内核 sigset。 */
	function sysSigprocmask(howRaw, setRaw, oldRaw, sigsetsizeRaw) {
		const set = BigInt.asUintN(64, setRaw);
		const old = BigInt.asUintN(64, oldRaw);
		let setK = 0;
		if (set !== 0n) {
			const p = ptrOf(setRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 8)) return BigInt(-E.EFAULT);
			kernelMem().set(guestMem().subarray(p, p + 8), SCRATCH_SIGSET);
			setK = SCRATCH_SIGSET;
		}
		let oldK = 0;
		let oldGuest = 0;
		if (old !== 0n) {
			oldGuest = ptrOf(oldRaw);
			if (oldGuest === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(oldGuest, 8)) return BigInt(-E.EFAULT);
			oldK = SCRATCH_SIGSET_OLD;
		}
		const ret = kernelCall(14, howRaw, setK, oldK, sigsetsizeRaw);
		if (ret === 0 && oldK !== 0) {
			guestMem().set(kernelMem().subarray(SCRATCH_SIGSET_OLD, SCRATCH_SIGSET_OLD + 8), oldGuest);
		}
		return BigInt(ret);
	}

	/* M3：set_tid_address/set_robust_list/rseq 只做指针范围校验、不写内存，
	 * 内核拿到的是内核 scratch 偏移，所以必须先把 guest 指针拷成 scratch
	 * 偏移（或 0）；其余带 rlimit/stat 出参的调用走一进一出拷贝。 */
	const SCRATCH_RLIMIT_NEW = SCRATCH + 48;
	const SCRATCH_RLIMIT_OLD = SCRATCH + 64;
	const SCRATCH_STAT = SCRATCH + 0x400;

	function sysSetTidAddress(tidRaw) {
		if (BigInt.asUintN(64, tidRaw) === 0n) {
			return BigInt(kernelCall(218, 0));
		}
		const p = ptrOf(tidRaw);
		if (p === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(p, 8)) return BigInt(-E.EFAULT);
		return BigInt(kernelCall(218, SCRATCH));
	}

	function sysSetRobustList(headRaw, lenRaw) {
		if (BigInt.asUintN(64, headRaw) === 0n) {
			return BigInt(kernelCall(273, 0, lenRaw));
		}
		const p = ptrOf(headRaw);
		if (p === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(p, 24)) return BigInt(-E.EFAULT);
		return BigInt(kernelCall(273, SCRATCH, lenRaw));
	}

	function sysRseq(ptrRaw, lenRaw, flagsRaw, sigRaw) {
		const p = ptrOf(ptrRaw);
		if (p === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(p, 32)) return BigInt(-E.EFAULT);
		return BigInt(kernelCall(334, SCRATCH, lenRaw, flagsRaw, sigRaw));
	}

	function sysPrlimit64(pidRaw, resRaw, newRaw, oldRaw) {
		let newPtr = 0;
		let oldPtr = 0;
		if (BigInt.asUintN(64, newRaw) !== 0n) {
			newPtr = ptrOf(newRaw);
			if (newPtr === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(newPtr, 16)) return BigInt(-E.EFAULT);
			kernelMem().set(
				guestMem().subarray(newPtr, newPtr + 16),
				SCRATCH_RLIMIT_NEW
			);
		}
		if (BigInt.asUintN(64, oldRaw) !== 0n) {
			oldPtr = ptrOf(oldRaw);
			if (oldPtr === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(oldPtr, 16)) return BigInt(-E.EFAULT);
			kernelMem().fill(0, SCRATCH_RLIMIT_OLD, SCRATCH_RLIMIT_OLD + 16);
		}
		const ret = kernelCall(
			302,
			pidRaw,
			resRaw,
			newPtr ? SCRATCH_RLIMIT_NEW : 0,
			oldPtr ? SCRATCH_RLIMIT_OLD : 0
		);
		if (ret === 0 && oldPtr) {
			guestMem().set(
				kernelMem().subarray(SCRATCH_RLIMIT_OLD, SCRATCH_RLIMIT_OLD + 16),
				oldPtr
			);
		}
		return BigInt(ret);
	}

	function sysSetrlimit(resRaw, limRaw) {
		const p = ptrOf(limRaw);
		if (p === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(p, p + 16), SCRATCH_RLIMIT_NEW);
		return BigInt(kernelCall(160, resRaw, SCRATCH_RLIMIT_NEW));
	}

	function sysMkdir(pathRaw, modeRaw) {
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		return BigInt(kernelCall(83, SCRATCH, modeRaw));
	}

	function sysStat(pathRaw, stRaw) {
		const pathPtr = ptrOf(pathRaw);
		const st = ptrOf(stRaw);
		if (pathPtr === null || st === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		kernelMem().fill(0, SCRATCH_STAT, SCRATCH_STAT + 144);
		const ret = kernelCall(4, SCRATCH, SCRATCH_STAT);
		if (ret === 0) {
			guestMem().set(kernelMem().subarray(SCRATCH_STAT, SCRATCH_STAT + 144), st);
		}
		return BigInt(ret);
	}

	function sysNewfstatat(dirfd, pathRaw, stRaw, flagsRaw) {
		const pathPtr = ptrOf(pathRaw);
		const st = ptrOf(stRaw);
		if (pathPtr === null || st === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(st, 144)) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		kernelMem().fill(0, SCRATCH_STAT, SCRATCH_STAT + 144);
		const ret = kernelCall(262, dirfd, SCRATCH, SCRATCH_STAT, BigInt(flagsRaw));
		if (ret === 0) {
			guestMem().set(kernelMem().subarray(SCRATCH_STAT, SCRATCH_STAT + 144), st);
		}
		return BigInt(ret);
	}

	function sysAccess(pathRaw, modeRaw) {
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		return BigInt(kernelCall(21, SCRATCH, modeRaw));
	}

	function sysFaccessat2(dirfd, pathRaw, modeRaw, flagsRaw) {
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		return BigInt(kernelCall(439, dirfd, SCRATCH, modeRaw, flagsRaw));
	}

	function sysGetdents64(fd, bufRaw, countRaw) {
		const buf = ptrOf(bufRaw);
		const count = lenOf(countRaw);
		if (buf === null || count === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, count)) return BigInt(-E.EFAULT);
		const cap = Math.min(count, SCRATCH_CAP);
		const ret = kernelCall(217, fd, SCRATCH, cap);
		if (ret > 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + Math.min(ret, count)), buf);
		}
		return BigInt(ret);
	}

	function sysNanosleep(reqRaw, remRaw) {
		const req = ptrOf(reqRaw);
		if (req === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(req, 16)) return BigInt(-E.EFAULT);
		let rem = 0;
		if (BigInt.asUintN(64, remRaw) !== 0n) {
			const p = ptrOf(remRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
			rem = p;
		}
		kernelMem().set(guestMem().subarray(req, req + 16), SCRATCH);
		kernelMem().fill(0, SCRATCH_TZ, SCRATCH_TZ + 16);
		const ret = kernelCall(35, SCRATCH, rem ? SCRATCH_TZ : 0);
		if (ret === 0 && rem) {
			guestMem().set(kernelMem().subarray(SCRATCH_TZ, SCRATCH_TZ + 16), rem);
		}
		return BigInt(ret);
	}

	/* getrandom(318)：guest buf -> 内核 scratch -> c6_wasm_getrandom（真实
	 * 熵）-> 拷回 guest。一次最多拷 SCRATCH_CAP，Linux 允许短读。 */
	function sysGetrandom(bufRaw, lenRaw, flagsRaw) {
		const len = lenOf(lenRaw);
		if (len === null) return BigInt(-E.EINVAL);
		if (len === 0) {
			return BigInt(kernelCall(318, 0, 0, flagsRaw));
		}
		const buf = ptrOf(bufRaw);
		if (buf === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, len)) return BigInt(-E.EFAULT);
		const chunk = Math.min(len, SCRATCH_CAP);
		const ret = kernelCall(318, SCRATCH, chunk, flagsRaw);
		if (ret > 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + ret), buf);
		}
		return BigInt(ret);
	}

	/* uname(63)：390 字节固定长度出参。 */
	function sysUname(utsRaw) {
		const uts = ptrOf(utsRaw);
		if (uts === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(uts, 390)) return BigInt(-E.EFAULT);
		kernelMem().fill(0, SCRATCH, SCRATCH + 390);
		const ret = kernelCall(63, SCRATCH);
		if (ret === 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + 390), uts);
		}
		return BigInt(ret);
	}

	/* sched_getaffinity(204)：cpumask 写进 guest。内核只写 8 字节，所以
	 * 拷贝也只需要 8；cpusetsize 只做范围校验。 */
	function sysSchedGetaffinity(pidRaw, cpusetsizeRaw, maskRaw) {
		const cpusetsize = lenOf(cpusetsizeRaw);
		if (cpusetsize === null) return BigInt(-E.EINVAL);
		const mask = ptrOf(maskRaw);
		if (mask === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(mask, cpusetsize)) return BigInt(-E.EFAULT);
		const clear = Math.min(cpusetsize, SCRATCH_CAP);
		if (clear > 0) kernelMem().fill(0, SCRATCH, SCRATCH + clear);
		const ret = kernelCall(204, pidRaw, cpusetsizeRaw, SCRATCH);
		if (ret > 0) {
			const n = Math.min(ret, cpusetsize);
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + n), mask);
		}
		return BigInt(ret);
	}

	/* clock_nanosleep(230)：req/rem 都是 16 字节 timespec。 */
	function sysClockNanosleep(clockidRaw, flagsRaw, reqRaw, remRaw) {
		const req = ptrOf(reqRaw);
		if (req === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(req, 16)) return BigInt(-E.EFAULT);
		let rem = 0;
		if (BigInt.asUintN(64, remRaw) !== 0n) {
			const p = ptrOf(remRaw);
			if (p === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(p, 16)) return BigInt(-E.EFAULT);
			rem = p;
		}
		kernelMem().set(guestMem().subarray(req, req + 16), SCRATCH);
		kernelMem().fill(0, SCRATCH_TZ, SCRATCH_TZ + 16);
		const ret = kernelCall(230, clockidRaw, flagsRaw, SCRATCH, rem ? SCRATCH_TZ : 0);
		if (ret === 0 && rem) {
			guestMem().set(kernelMem().subarray(SCRATCH_TZ, SCRATCH_TZ + 16), rem);
		}
		return BigInt(ret);
	}

	/* madvise(28)：guest 地址空间的范围校验在桥里做；提示型 advice 是
	 * 无副作用 no-op，内核只需要一段合法的内核 scratch 偏移。 */
	function sysMadvise(addrRaw, lenRaw, adviceRaw) {
		const len = lenOf(lenRaw);
		if (len === null) return BigInt(-E.EINVAL);
		const addr = ptrOf(addrRaw);
		if (addr === null) return BigInt(-E.EFAULT);
		if (len > 0 && !guestRangeOk(addr, len)) return BigInt(-E.EFAULT);
		const chunk = Math.min(len, SCRATCH_CAP);
		return BigInt(kernelCall(28, SCRATCH, chunk, adviceRaw));
	}

	function sysIoctl(fd, reqRaw, argRaw) {
		const req = Number(BigInt.asUintN(32, reqRaw));
		const TCGETS = 0x5401;
		const TCSETS = 0x5402;
		const GWINSZ = 0x5413;
		let size = 0;
		let copyOut = false;
		if (req === TCGETS) {
			size = 60;
			copyOut = true;
		} else if (req === TCSETS) {
			size = 60;
		} else if (req === GWINSZ) {
			size = 8;
			copyOut = true;
		} else if (req === 0x5414) {
			size = 8;
		}
		if (size === 0) {
			// 未识别的请求：内核会在解引用之前返回 -ENOTTY，原样转发即可。
			return BigInt(kernelCall(16, fd, req, 0));
		}
		const arg = ptrOf(argRaw);
		if (arg === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(arg, size)) return BigInt(-E.EFAULT);
		kernelMem().set(guestMem().subarray(arg, arg + size), SCRATCH);
		const ret = kernelCall(16, fd, req, SCRATCH);
		if (ret === 0 && copyOut) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + size), arg);
		}
		return BigInt(ret);
	}

	function sysPoll(fdsRaw, nfdsRaw, timeoutRaw) {
		const fds = ptrOf(fdsRaw);
		if (fds === null) return BigInt(-E.EFAULT);
		const nfds = lenOf(nfdsRaw);
		if (nfds === null || nfds > SCRATCH_CAP / 8) return BigInt(-E.EFAULT);
		const bytes = nfds * 8;
		if (bytes > 0 && !guestRangeOk(fds, bytes)) return BigInt(-E.EFAULT);
		if (bytes > 0) kernelMem().set(guestMem().subarray(fds, fds + bytes), SCRATCH);
		const ret = kernelCall(7, fds === 0 ? 0 : SCRATCH, nfds, timeoutRaw);
		if (ret > 0 && bytes > 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + bytes), fds);
		}
		return BigInt(ret);
	}

	/* ---- canonical socket 客户端子集的跨内存桥 --------------------------
	 * guest 指针在 guest 线性内存里；c6os 只认内核线性内存。sockaddr 和
	 * payload 必须拷到 scratch，出参再拷回 guest。socket host import 本身由
	 * c6env 的 netCall 适配器接住（绑定同一块内核内存），不在这一层。 */
	function guestU32(ptr) {
		return new DataView(guestMem().buffer, ptr, 4).getUint32(0, true);
	}

	function setGuestU32(ptr, value) {
		new DataView(guestMem().buffer, ptr, 4).setUint32(0, value >>> 0, true);
	}

	function sysSocket(domainRaw, typeRaw, protocolRaw) {
		return BigInt(kernelCall(41, domainRaw, typeRaw, protocolRaw));
	}

	function sysSocketConnect(fd, addrRaw, addrlenRaw) {
		const addr = ptrOf(addrRaw);
		if (addr === null) return BigInt(-E.EFAULT);
		const addrlen = lenOf(addrlenRaw);
		if (addrlen === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(addr, addrlen)) return BigInt(-E.EFAULT);
		if (addrlen > 1024) return BigInt(-E.EINVAL);
		if (addrlen > 0) {
			kernelMem().set(guestMem().subarray(addr, addr + addrlen), SCRATCH_SOCKET_ADDR);
		}
		return BigInt(kernelCall(42, fd, SCRATCH_SOCKET_ADDR, addrlen));
	}

	function sysSocketSendTo(fd, bufRaw, lenRaw, flagsRaw, addrRaw, addrlenRaw) {
		const buf = ptrOf(bufRaw);
		if (buf === null) return BigInt(-E.EFAULT);
		const count = lenOf(lenRaw);
		if (count === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, count)) return BigInt(-E.EFAULT);
		const chunk = Math.min(count, SCRATCH_SOCKET_BUF_CAP);
		if (chunk > 0) {
			kernelMem().set(guestMem().subarray(buf, buf + chunk), SCRATCH);
		}

		const addrlen = lenOf(addrlenRaw);
		if (addrlen === null) return BigInt(-E.EFAULT);
		let addrK = 0;
		if (BigInt.asUintN(64, addrlenRaw) !== 0n) {
			const addr = ptrOf(addrRaw);
			if (addr === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(addr, addrlen)) return BigInt(-E.EFAULT);
			if (addrlen > 1024) return BigInt(-E.EINVAL);
			if (addrlen > 0) {
				kernelMem().set(
					guestMem().subarray(addr, addr + addrlen),
					SCRATCH_SOCKET_ADDR
				);
			}
			addrK = SCRATCH_SOCKET_ADDR;
		}
		return BigInt(
			kernelCall(44, fd, SCRATCH, chunk, flagsRaw, addrK, addrlen)
		);
	}

	function sysSocketRecvFrom(fd, bufRaw, lenRaw, flagsRaw, addrRaw, addrlenpRaw) {
		const buf = ptrOf(bufRaw);
		if (buf === null) return BigInt(-E.EFAULT);
		const count = lenOf(lenRaw);
		if (count === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, count)) return BigInt(-E.EFAULT);
		const chunk = Math.min(count, SCRATCH_SOCKET_BUF_CAP);

		let guestAddr = 0;
		let guestAddrlen = 0;
		let guestCap = 0;
		let addrK = 0;
		let addrlenK = 0;
		if (BigInt.asUintN(64, addrlenpRaw) !== 0n) {
			const addrlenPtr = ptrOf(addrlenpRaw);
			if (addrlenPtr === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(addrlenPtr, 4)) return BigInt(-E.EFAULT);
			const addr = ptrOf(addrRaw);
			if (addr === null) return BigInt(-E.EFAULT);
			guestCap = guestU32(addrlenPtr);
			if (guestCap < 16) return BigInt(-E.EINVAL);
			if (guestCap > 1024) return BigInt(-E.EINVAL);
			if (!guestRangeOk(addr, guestCap)) return BigInt(-E.EFAULT);
			guestAddr = addr;
			guestAddrlen = addrlenPtr;
			kernelMem().fill(0, SCRATCH_SOCKET_ADDR, SCRATCH_SOCKET_ADDR + 1024);
			setKernelU32(SCRATCH_SOCKET_ADDRLEN, guestCap);
			addrK = SCRATCH_SOCKET_ADDR;
			addrlenK = SCRATCH_SOCKET_ADDRLEN;
		}

		const ret = kernelCall(
			45,
			fd,
			SCRATCH,
			chunk,
			flagsRaw,
			addrK,
			addrlenK
		);
		if (ret > 0) {
			guestMem().set(kernelMem().subarray(SCRATCH, SCRATCH + ret), buf);
		}
		if (addrK !== 0 && ret >= 0) {
			const outLen = Math.min(getKernelU32(SCRATCH_SOCKET_ADDRLEN), guestCap);
			if (outLen > 0) {
				guestMem().set(
					kernelMem().subarray(SCRATCH_SOCKET_ADDR, SCRATCH_SOCKET_ADDR + outLen),
					guestAddr
				);
			}
			setGuestU32(guestAddrlen, outLen);
		}
		return BigInt(ret);
	}

	function sysGetsockopt(fd, levelRaw, optnameRaw, optvalRaw, optlenRaw) {
		const optval = BigInt.asUintN(64, optvalRaw) === 0n ? null : ptrOf(optvalRaw);
		if (BigInt.asUintN(64, optvalRaw) !== 0n && optval === null) {
			return BigInt(-E.EFAULT);
		}
		const optlen = BigInt.asUintN(64, optlenRaw) === 0n ? null : ptrOf(optlenRaw);
		if (BigInt.asUintN(64, optlenRaw) !== 0n && optlen === null) {
			return BigInt(-E.EFAULT);
		}
		if (optval !== null && !guestRangeOk(optval, 4)) return BigInt(-E.EFAULT);
		if (optlen !== null && !guestRangeOk(optlen, 4)) return BigInt(-E.EFAULT);

		const valK = optval === null ? 0 : SCRATCH_SOCKET_OPTVAL;
		const lenK = optlen === null ? 0 : SCRATCH_SOCKET_OPTLEN;
		if (optval !== null) kernelMem().fill(0, SCRATCH_SOCKET_OPTVAL, SCRATCH_SOCKET_OPTVAL + 4);
		if (optlen !== null) setKernelU32(SCRATCH_SOCKET_OPTLEN, guestU32(optlen));

		const ret = kernelCall(55, fd, levelRaw, optnameRaw, valK, lenK);
		if (ret === 0) {
			if (optval !== null) setGuestU32(optval, getKernelU32(SCRATCH_SOCKET_OPTVAL));
			if (optlen !== null) setGuestU32(optlen, getKernelU32(SCRATCH_SOCKET_OPTLEN));
		}
		return BigInt(ret);
	}

	function sysReadlinkat(dirfdRaw, pathRaw, bufRaw, bufsizRaw) {
		const dirfd = Number(BigInt.asIntN(32, dirfdRaw));
		const pathPtr = ptrOf(pathRaw);
		if (pathPtr === null) return BigInt(-E.EFAULT);
		const n = guestCstr(pathPtr, 4096);
		if (n === null) return BigInt(-E.EFAULT);

		const bufsiz = Number(BigInt.asIntN(32, bufsizRaw));
		if (bufsiz <= 0) {
			/* 内核会先按 Linux 语义回 -EINVAL；不需要解引用 buf。 */
			return BigInt(kernelCall(267, dirfd, SCRATCH, 0, bufsizRaw));
		}
		const buf = ptrOf(bufRaw);
		if (buf === null) return BigInt(-E.EFAULT);
		if (!guestRangeOk(buf, bufsiz)) return BigInt(-E.EFAULT);

		kernelMem().set(guestMem().subarray(pathPtr, pathPtr + n + 1), SCRATCH);
		kernelMem().fill(0, SCRATCH_LINKBUF, SCRATCH_LINKBUF + Math.min(bufsiz, 4096));
		const ret = kernelCall(267, dirfd, SCRATCH, SCRATCH_LINKBUF, bufsiz);
		if (ret > 0) {
			guestMem().set(kernelMem().subarray(SCRATCH_LINKBUF, SCRATCH_LINKBUF + ret), buf);
		}
		return BigInt(ret);
	}

	/* setsockopt 的 optlen 是**值**不是指针；optval 指向 guest 内 optlen
	 * 字节的选项值（int 4B、timeval 16B）。拷到 socket meta 的 OPTVAL 页，
	 * 由内核按 level/optname 校验后调 c6_wasm_setsockopt。 */
	function sysSetSockOpt(fd, levelRaw, optnameRaw, optvalRaw, optlenRaw) {
		const optlen = lenOf(optlenRaw);
		if (optlen === null || optlen > 256) return BigInt(-E.EINVAL);
		let valK = 0;
		if (optlen > 0) {
			const optval = ptrOf(optvalRaw);
			if (optval === null) return BigInt(-E.EFAULT);
			if (!guestRangeOk(optval, optlen)) return BigInt(-E.EFAULT);
			kernelMem().set(
				guestMem().subarray(optval, optval + optlen),
				SCRATCH_SOCKET_OPTVAL
			);
			valK = SCRATCH_SOCKET_OPTVAL;
		}
		return BigInt(kernelCall(54, fd, levelRaw, optnameRaw, valK, optlen));
	}

	function getKernelU32(ptr) {
		return new DataView(kernelMem().buffer, ptr, 4).getUint32(0, true);
	}

	function setKernelU32(ptr, value) {
		new DataView(kernelMem().buffer, ptr, 4).setUint32(0, value >>> 0, true);
	}

	function sysExit(nr, codeRaw) {
		const code = Number(BigInt.asIntN(64, codeRaw) & 0xffn);
		state.exitNr = nr;
		state.exitCode = code;
		/* 规范入口的 exit/exit_group 只记账、返回 0（独立模式没有 task，
		 * 不能走 wasm_task_exit()）；先让内核记账，再由 sentinel 展开
		 * guest 栈。legacy 回退不能转发：legacy 的 exit 分支依赖调度器
		 * 上下文，独立模式直接调会炸。 */
		if (canonicalKernel) {
			const ret = kernelCall(nr, codeRaw);
			if (ret !== 0) {
				fail(
					`${nameOf(nr)}(${code}) returned ${ret}, expected 0 ` +
						'(the canonical entry must only record the code)'
				);
			}
			const recorded = Number(
				BigInt.asIntN(64, state.kernel.exports.linux_exit_code())
			);
			if (recorded !== code) {
				fail(`linux_exit_code()=${recorded}, expected ${code}`);
			}
			state.kernelExitRecorded = recorded;
		}
		throw new GuestExit(code);
	}

	/* ---- guest -> kernel 的 linux.syscall 闭包（入参/返回都是 i64） ---- */

	function pushTrace(nrRaw, args, result) {
		if (!EXTERNAL || !state.guestRunning) return;
		state.guestCalls += 1;
		if (state.syscallTrace.length >= 64) {
			if (state.syscallTrace.length === 64) {
				state.syscallTrace.push('... trace truncated at 64 calls ...');
			}
			return;
		}
		const nrU = BigInt.asUintN(64, nrRaw);
		const label =
			nrU <= 0xffffffffn ? nameOf(Number(nrU)) : 'nr_0x' + nrU.toString(16);
		state.syscallTrace.push(
			`${label}(${args.map(fmtArg).join(', ')}) = ${result}`
		);
	}

	/*
	 * 规范模式（内核有 linux_syscall）：闭包只管**跨内存拷贝**与 exit
	 * sentinel；号的高 32 位校验、白名单和 -ENOSYS 全部由内核负责，未知号
	 * 原样转发，宿主不再维护第二套号表。
	 * 回退模式（只有 legacy lx_syscall_wasm）：保留宿主侧号表，因为 legacy
	 * 对同号语义不同（socket 号已按规范直接 -ENOSYS）。
	 */
	function dispatchSyscall(rawNr, rawA0, rawA1, rawA2, rawA3, rawA4, rawA5) {
		const nrU = BigInt.asUintN(64, rawNr);
		if ((nrU >> 32n) !== 0n) {
			if (!canonicalKernel) return BigInt(-E.EINVAL);
			// 内核负责高 32 位校验：把完整 i64 原样转发 -> -EINVAL，绝不在
			// 宿主里截断成低 32 位（那会把 nr=0x100000000 变成 read(0)）。
			return BigInt(
				kernelCall(rawNr, rawA0, rawA1, rawA2, rawA3, rawA4, rawA5)
			);
		}
		const nr = Number(nrU & 0xffffffffn);
		if (!canonicalKernel && !LEGACY_KNOWN.has(nr)) {
			return BigInt(-E.ENOSYS);
		}
		const a = [rawA0, rawA1, rawA2, rawA3, rawA4, rawA5].map((v) =>
			BigInt.asIntN(64, v)
		);
		switch (nr) {
			case 1: // write
				return sysWrite(a[0], a[1], a[2], a[3]);
			case 0: // read
				return sysRead(a[0], a[1], a[2]);
			case 228: // clock_gettime
				return sysClockGettime(a[0], a[1]);
			case 96: // gettimeofday
				return sysGettimeofday(a[0], a[1]);
			case 79: // getcwd
				return sysGetcwd(a[0], a[1]);
			case 2: // open
				return sysOpen(a[0], a[1], a[2]);
			case 267: // readlinkat
				return sysReadlinkat(a[0], a[1], a[2], a[3]);
			case 257: // openat
				return sysOpenat(a[0], a[1], a[2], a[3]);
			case 5: // fstat
				return sysFstat(a[0], a[1]);
			/* M3：路径型 stat/access/mkdir 与进程状态。set_tid_address /
			 * set_robust_list / rseq 不写用户内存，直接转发（指针高 32 位
			 * 仍由内核校验）；带出参的走跨内存拷贝。 */
			case 4: // stat
				return sysStat(a[0], a[1]);
			case 21: // access
				return sysAccess(a[0], a[1]);
			case 83: // mkdir
				return sysMkdir(a[0], a[1]);
			case 160: // setrlimit
				return sysSetrlimit(a[0], a[1]);
			case 217: // getdents64
				return sysGetdents64(a[0], a[1], a[2]);
			case 218: // set_tid_address
				return sysSetTidAddress(a[0]);
			case 273: // set_robust_list
				return sysSetRobustList(a[0], a[1]);
			case 334: // rseq
				return sysRseq(a[0], a[1], a[2], a[3]);
			case 262: // newfstatat
				return sysNewfstatat(a[0], a[1], a[2], a[3]);
			case 302: // prlimit64
				return sysPrlimit64(a[0], a[1], a[2], a[3]);
			case 439: // faccessat2
				return sysFaccessat2(a[0], a[1], a[2], a[3]);
			case 35: // nanosleep
				return sysNanosleep(a[0], a[1]);
			case 230: // clock_nanosleep（相对时间；TIMER_ABSTIME 由内核 -ENOSYS）
				return sysClockNanosleep(a[0], a[1], a[2], a[3]);
			case 318: // getrandom（真实宿主熵）
				return sysGetrandom(a[0], a[1], a[2]);
			case 63: // uname
				return sysUname(a[0]);
			case 204: // sched_getaffinity
				return sysSchedGetaffinity(a[0], a[1], a[2]);
			case 28: // madvise（提示型 no-op）
				return sysMadvise(a[0], a[1], a[2]);
			case 16: // ioctl
				return sysIoctl(a[0], a[1], a[2]);
			case 7: // poll
				return sysPoll(a[0], a[1], a[2]);
			case 60: // exit
			case 231: // exit_group
				return sysExit(nr, a[0]);
			case 39: { // getpid：无指针参数，纯转发
				const ret = kernelCall(39, 0, 0, 0, 0, 0, 0);
				state.getpidRet = ret;
				return BigInt(ret);
			}
			/* 规范 socket 客户端子集：指针参数按内核内存语义跨内存拷贝，
			 * 再交给 canonical linux_syscall（44/45 由内核换号到 legacy
			 * 46/47）。46/47 本身（sendmsg/recvmsg）仍由内核 -ENOSYS。 */
			case 41: // socket
				return sysSocket(a[0], a[1], a[2]);
			case 42: // connect
				return sysSocketConnect(a[0], a[1], a[2]);
			case 44: // sendto（x64 的 send 也走这里）
				return sysSocketSendTo(a[0], a[1], a[2], a[3], a[4], a[5]);
			case 45: // recvfrom
				return sysSocketRecvFrom(a[0], a[1], a[2], a[3], a[4], a[5]);
			case 54: // setsockopt
				return sysSetSockOpt(a[0], a[1], a[2], a[3], a[4]);
			case 55: // getsockopt
				return sysGetsockopt(a[0], a[1], a[2], a[3], a[4]);
			/* 信号处置/掩码有跨内存结构：act/old 32 字节 sigaction、set/old
			 * 8 字节 sigset，必须由宿主桥拷贝，不能把 guest 偏移直接给内核。 */
			case 13: // rt_sigaction
				return sysSigaction(a[0], a[1], a[2], a[3]);
			case 14: // rt_sigprocmask
				return sysSigprocmask(a[0], a[1], a[2], a[3]);
			/* 无指针参数（或指针已在内核内存里）的号：原样转发。
			 * 规范入口里 brk(12)/sendmsg/recvmsg 是 -ENOSYS（内核明确拒绝，
			 * 见 wasm_linux_abi.c6）；只有 legacy 回退才会真落到
			 * wasm_syscall 的同号分支。kill/tkill/tgkill 全标量，直接转发。 */
			case 12: // brk（规范入口 -ENOSYS；legacy 返回的是内核堆）
			case 3: // close
			case 8: // lseek
			case 32: // dup
			case 33: // dup2
			case 46: // sendmsg
			case 47: // recvmsg
			case 62: // kill
			case 72: // fcntl
			case 186: // gettid
			case 200: // tkill
			case 234: // tgkill
			case 292: // dup3
				return BigInt(kernelCall(nr, ...a));
			default:
				// 规范模式：由内核决定（-ENOSYS；socket 族同样落在这里），
				// 宿主不再猜。回退模式已被上面的 LEGACY_KNOWN 拦住。
				return BigInt(kernelCall(nr, ...a));
		}
	}

	function syscall(rawNr, ...rest) {
		const args = [];
		for (let i = 0; i < 6; i += 1) {
			args.push(i < rest.length ? rest[i] : 0n);
		}
		try {
			const ret = dispatchSyscall(rawNr, ...args);
			pushTrace(rawNr, args, `${ret}n`);
			return ret;
		} catch (err) {
			// exit/exit_group 的 sentinel：先记一笔再原样抛出。
			if (err instanceof GuestExit) {
				pushTrace(rawNr, args, `sentinel exit ${err.code}`);
			} else {
				pushTrace(rawNr, args, `threw ${(err && err.name) || err}`);
			}
			throw err;
		}
	}

	/* ---- guest：载入 + 形状断言 + 实例化 ---- */

	console.log(`guest_mode=${EXTERNAL ? 'external' : 'synthetic'}`);
	const guestBytes = loadGuest();
	const guestModule = new WebAssembly.Module(guestBytes);
	const guestImports = WebAssembly.Module.imports(guestModule);
	const guestExports = WebAssembly.Module.exports(guestModule);
	console.log(
		'guest_imports=' +
			guestImports.map((imp) => `${imp.module}.${imp.name}:${imp.kind}`).join(',')
	);
	console.log(
		'guest_exports=' +
			guestExports.map((exp) => `${exp.name}:${exp.kind}`).join(',')
	);
	if (guestImports.length !== 1) {
		fail(`guest must import exactly one function, got ${guestImports.length}`);
	}
	const only = guestImports[0];
	if (
		only.module !== 'linux' ||
		only.name !== 'syscall' ||
		only.kind !== 'function'
	) {
		fail(
			`guest must import only linux.syscall(function), got ` +
				`${only.module}.${only.name}(${only.kind})`
		);
	}
	if (!guestExports.some((exp) => exp.name === 'memory' && exp.kind === 'memory')) {
		fail('guest does not export memory');
	}
	if (!guestExports.some((exp) => exp.name === '_start' && exp.kind === 'function')) {
		fail('guest does not export _start');
	}

	const guestInstance = new WebAssembly.Instance(guestModule, {
		linux: { syscall },
	});
	state.guestMemory = guestInstance.exports.memory;
	if (!(state.guestMemory instanceof WebAssembly.Memory)) {
		fail('guest exports no linear memory');
	}
	if (state.guestMemory.buffer.byteLength < PAGE_SIZE) {
		fail(`guest memory is only ${state.guestMemory.buffer.byteLength} B`);
	}
	console.log(`guest_memory=${state.guestMemory.buffer.byteLength}`);

	/* ---- 桥的边界用例（直接调用闭包，不经过 guest） ---- */

	function expectBridge(label, actual, expected) {
		if (typeof actual !== 'bigint' || actual !== expected) {
			fail(`bridge ${label}: expected ${expected}n, got ${actual}n`);
		}
		console.log(`bridge_ok ${label} -> ${actual}n`);
	}

	// nr 高 32 位非 0 -> -EINVAL；未收录号 -> -ENOSYS；坏 guest 指针 -> -EFAULT。
	expectBridge('nr=0x100000000n', syscall(0x100000000n, 0n, 0n, 0n, 0n, 0n, 0n), -22n);
	expectBridge('nr=9999n', syscall(9999n, 0n, 0n, 0n, 0n, 0n, 0n), -38n);
	expectBridge(
		'write(1, 0xfffffff0, 64)',
		syscall(1n, 1n, 0xfffffff0n, 64n, 0n, 0n, 0n),
		-14n
	);

	/* ---- 跑 guest ---- */

	const stdoutBefore = state.kernelWriteBytes;
	console.log(`guest_enter=_start stdout_before=${stdoutBefore}`);
	let returned = false;
	state.guestRunning = true;
	try {
		guestInstance.exports._start();
		returned = true;
	} catch (err) {
		if (err instanceof GuestExit) {
			console.log(`guest_sentinel=GuestExit code=${err.code}`);
		} else {
			fail(`guest trapped: ${(err && err.stack) || err}`);
		}
	}
	if (returned) fail('guest _start returned without calling exit_group');

	/* ---- 断言与证据 ---- */

	if (state.kernelTraps.length !== 0) {
		fail('kernel trapped: ' + state.kernelTraps.join('; '));
	}
	if (state.kernelExitCode !== null) {
		fail(`exit must be local, but c6_wasm_exit(${state.kernelExitCode}) was called`);
	}
	if (EXTERNAL) {
		/* 真实产物的退出号由 x64lang 决定（hello 用 exit(60)，exit_group(231)
		 * 也接受）；sentinel 语义不变：必须由本驱动抛出 GuestExit 展开 guest
		 * 栈 —— 一旦让 exit 返回，x64lang 的 __builtin_trap() 就会变成 trap。 */
		if (state.exitNr !== 60 && state.exitNr !== 231) {
			fail(
				`guest left via nr=${state.exitNr}, ` +
					'expected exit(60) or exit_group(231)'
			);
		}
	} else if (state.exitNr !== 231) {
		fail(`guest should exit via exit_group(231), got nr=${state.exitNr}`);
	}
	if (state.exitCode !== 0) {
		fail(`guest exit code ${state.exitCode} != 0`);
	}
	if (canonicalKernel && state.kernelExitRecorded !== state.exitCode) {
		fail(
			`kernel recorded exit code ${state.kernelExitRecorded}, ` +
				`guest left with ${state.exitCode}`
		);
	}

	const stdout = Buffer.concat(state.kernelWritten);
	console.log(`stdout_hex=${stdout.toString('hex')}`);
	console.log(`stdout_text=${JSON.stringify(stdout.toString('utf8'))}`);
	if (EXTERNAL) {
		// 外部 guest 不猜内容：hex + 可打印文本 + 字节数就是全部证据。
		console.log(
			`stdout_bytes=${stdout.length} kernel_write_calls=${state.kernelWriteCalls} ` +
				`guest_exit=${state.exitCode} exit_nr=${state.exitNr}`
		);
	} else {
		const expected = Buffer.from(EXPECTED_STDOUT, 'utf8');
		console.log(
			`stdout_bytes=${stdout.length} expected_bytes=${expected.length} ` +
				`kernel_write_calls=${state.kernelWriteCalls}`
		);
		if (!stdout.equals(expected)) {
			fail(
				`stdout mismatch: got ${JSON.stringify(stdout.toString('utf8'))}, ` +
					`want ${JSON.stringify(EXPECTED_STDOUT)}`
			);
		}
	}

	if (!EXTERNAL) {
		/* 合成 guest 的逐号证据：它固定会发这些调用，外部产物不承诺。 */
		const count = (nr) => state.forwarded.get(nr) || 0;
		if (count(1) !== 1) fail(`expected exactly one forwarded write(1), got ${count(1)}`);
		if (count(228) !== 1) {
			fail(`expected exactly one forwarded clock_gettime(228), got ${count(228)}`);
		}
		if (count(79) !== 1) fail(`expected exactly one forwarded getcwd(79), got ${count(79)}`);
		if (count(39) !== 1) fail(`expected exactly one forwarded getpid(39), got ${count(39)}`);
		if (state.nowCalls < 1) fail('c6_wasm_now() was never called');

		if (!state.clockBytes || state.clockBytes.length !== 16) {
			fail('clock_gettime did not leave a 16-byte timespec');
		}
		const clockView = new DataView(
			state.clockBytes.buffer,
			state.clockBytes.byteOffset,
			state.clockBytes.byteLength
		);
		const sec = clockView.getBigInt64(0, true);
		const nsec = clockView.getBigInt64(8, true);
		console.log(`clock_gettime sec=${sec} nsec=${nsec} now_calls=${state.nowCalls}`);
		if (sec <= 0n) fail(`clock_gettime tv_sec=${sec} is not positive`);
		if (nsec < 0n || nsec >= 1000000000n) {
			fail(`clock_gettime tv_nsec=${nsec} out of range`);
		}

		if (state.cwdRet !== 2) {
			fail(
				`getcwd returned ${state.cwdRet}, expected 2 ` +
					'(canonical getcwd includes the trailing NUL)'
			);
		}
		const expectedCwd = Buffer.from('/\0', 'latin1');
		if (!state.cwdBytes || !state.cwdBytes.equals(expectedCwd)) {
			fail(
				`getcwd bytes ${JSON.stringify(
					state.cwdBytes && state.cwdBytes.toString('latin1')
				)} are not the host cwd "/" plus NUL ` +
					`(${JSON.stringify(expectedCwd.toString('latin1'))})`
			);
		}
		console.log(
			`getcwd_out_hex=${state.cwdBytes.toString('hex')} ` +
				`getcwd_out_text=${JSON.stringify(state.cwdBytes.toString('latin1'))} ` +
				`getcwd_guest_ptr=0x${state.cwdGuestPtr.toString(16)} ` +
				`getcwd_ret=${state.cwdRet} getcwd_nul_copied=yes`
		);
		if (state.getpidRet !== 1) {
			fail(`getpid returned ${state.getpidRet}, expected 1 (no task in standalone mode)`);
		}
		console.log(`getpid=${state.getpidRet}`);
	}

	const forwarded = [...state.forwarded.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([nr, n]) => `${nameOf(nr)}=${n}`)
		.join(' ');
	console.log(`forwarded=${forwarded}`);
	console.log(
		`kernel_calls=${state.kernelCalls} guest_exit=${state.exitCode} ` +
			`exit_nr=${state.exitNr}`
	);
	if (EXTERNAL) {
		/* 真实 guest 的每条 linux.syscall 与内核返回值：定位传参/语义偏差。 */
		console.log(`guest_syscall_calls=${state.guestCalls}`);
		for (const line of state.syscallTrace) {
			console.log(`guest_syscall ${line}`);
		}
	}

	if (state.netErrors.length !== 0) {
		fail('net adapter threw: ' + state.netErrors.join('; '));
	}
	console.log(`net_calls=${state.netCalls} net_gate=${NET_GATE ? 'on' : 'off'}`);
	if (netHost !== null) netHost.close();
	if (fsHost !== null) fsHost.close();

	console.log('PASS: wasm-linux-abi x64lang-shaped guest');
}

const invokedAsCli =
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedAsCli) {
	main().catch((err) => {
		fail(`unexpected error: ${(err && err.stack) || err}`);
	});
}
