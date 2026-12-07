#!/usr/bin/env node
/*
 * M2 gate: drive c6os.wasm's canonical i64 syscall export **directly**
 * (no synthetic guest, no host bridge, no cross-memory copy).
 *
 * The contract under test is the one `docs/archive/x64lang-c6os-integration.md` M2 and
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
 *   - brk -> -ENOSYS (the legacy dispatcher's fake kernel heap must not leak
 *     through this entry); rt_sigaction/rt_sigprocmask are real dispositions in
 *     the canonical entry and are covered by check-signals.mjs;
 *   - socket client subset: 41/42/44/45/54/55 map to the legacy socket
 *     implementation (44 sendto -> legacy 46, 45 recvfrom -> legacy 47);
 *     54 setsockopt is handled by the canonical entry with x64 optval/optlen
 *     semantics (TCP_NODELAY / SO_KEEPALIVE / SO_RCVTIMEO / SO_SNDTIMEO only),
 *     while 43/46/47/48/49/50/51/52/53/288/299 stay -ENOSYS;
 *   - open(2) reuses the openat host channel with AT_FDCWD and returns a real
 *     fd; readlinkat(267) copies link bytes without a trailing NUL and applies
 *     Linux truncation for short buffers;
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
import { ImageFs } from '../../web/x64-alpine/web/vfs.mjs';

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
	ENOENT: 2,
	ENOPROTOOPT: 92,
	ESRCH: 3,
	EEXIST: 17,
	EACCES: 13,
	ENOTDIR: 20,
	EISDIR: 21,
	EROFS: 30,
	ENOTEMPTY: 39,
});

/* x86_64 numbers that must be rejected even though the *legacy* dispatcher
 * accepts some of them. */
const REJECT_NRS = new Map([
	[12, 'brk'],
	[43, 'accept'],
	[46, 'sendmsg'],
	[47, 'recvmsg'],
	[48, 'shutdown'],
	[49, 'bind'],
	[50, 'listen'],
	[51, 'getsockname'],
	[52, 'getpeername'],
	[53, 'socketpair'],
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
	fsOpenCalls: [], // fake c6_wasm_fs_open invocations, in order
	readlinkCalls: [], // fake c6_wasm_fs_readlinkat invocations, in order
	mkdirCalls: [], // fake c6_wasm_fs_mkdir invocations, in order
	statCalls: [], // fake c6_wasm_fs_stat invocations, in order
	fstatCalls: [], // fake c6_wasm_fs_fstat invocations, in order
	accessCalls: [], // fake c6_wasm_fs_access invocations, in order
	getdentsCalls: [], // fake c6_wasm_fs_getdents64 invocations, in order
	unlinkCalls: [], // fake c6_wasm_fs_unlinkat invocations, in order
	renameCalls: [], // fake c6_wasm_fs_renameat invocations, in order
	symlinkCalls: [], // fake c6_wasm_fs_symlinkat invocations, in order
	chmodCalls: [], // fake c6_wasm_fs_chmod invocations, in order
	fchmodCalls: [], // fake c6_wasm_fs_fchmod invocations, in order
	chdirCalls: [], // fake c6_wasm_fs_chdir invocations, in order
	fchdirCalls: [], // fake c6_wasm_fs_fchdir invocations, in order
	umaskCalls: [], // fake c6_wasm_fs_umask invocations, in order
	preadCalls: [], // fake c6_wasm_fs_pread64 invocations, in order
	statfsCalls: [], // fake c6_wasm_fs_statfs invocations, in order
	fstatfsCalls: [], // fake c6_wasm_fs_fstatfs invocations, in order
	statxCalls: [], // fake c6_wasm_fs_statx invocations, in order
	setsockoptCalls: [], // fake c6_wasm_setsockopt invocations, in order
	getrandomCalls: [], // fake c6_wasm_getrandom invocations, in order
	socketCalls: [], // fake c6_wasm_socket_* invocations, in order
	socketRecvPayload: Buffer.from('pong!', 'latin1'),
	fsCwd: '/',
	fsUmask: 0o022,
	preadContent: Buffer.from('0123456789abcdef', 'latin1'),
	traps: [],
};

let nowNanos = 1700000000n * 1000000000n; // 2023-11-14T22:13:20Z

/* Deterministic test entropy state (see c6_wasm_getrandom below).  Unit-test
 * only; production hosts use crypto.randomFillSync / crypto.getRandomValues. */
let randState = 0x12345678;

/* Deterministic fake readlink targets.  The canonical entry must copy exactly
 * these bytes (no NUL) and truncate to bufsiz like Linux. */
const READLINK_TARGET = 'target-link-long';
const READLINK_TARGETS = new Map([
	['/tmp/c6os-link', READLINK_TARGET],
	['/proc/self/exe', '/usr/local/bin/uya-agent'],
]);

function kernelMem() {
	return new Uint8Array(state.kernel.exports.memory.buffer);
}

function kernelRangeOk(ptr, len) {
	const mem = kernelMem();
	return ptr <= mem.length && len <= mem.length - ptr;
}

/* Deterministic 144-byte x64 struct stat for the fake host VFS. */
function fillFakeStat(ptr, mode, size, ino) {
	const mem = kernelMem();
	const dv = new DataView(mem.buffer);
	const p = ptr >>> 0;
	mem.fill(0, p, p + 144);
	dv.setBigUint64(p, 1n, true); // st_dev
	dv.setBigUint64(p + 8, ino, true); // st_ino
	dv.setBigUint64(p + 16, 1n, true); // st_nlink
	dv.setUint32(p + 24, mode >>> 0, true); // st_mode
	dv.setUint32(p + 28, 1000, true); // st_uid
	dv.setUint32(p + 32, 1000, true); // st_gid
	dv.setBigInt64(p + 48, BigInt(size), true); // st_size
	dv.setBigInt64(p + 56, 4096n, true); // st_blksize
	dv.setBigInt64(p + 64, (BigInt(size) + 511n) / 512n, true); // st_blocks
	for (const off of [72, 88, 104]) {
		dv.setBigInt64(p + off, 1700000000n, true);
		dv.setBigInt64(p + off + 8, 0n, true);
	}
}

/* Deterministic 120-byte x64 struct statfs: nonzero 4 KiB blocks and sane
 * free counts, so the gate can assert the exact offsets the kernel forwards. */
function fillFakeStatfs(ptr) {
	const mem = kernelMem();
	const dv = new DataView(mem.buffer);
	const p = ptr >>> 0;
	mem.fill(0, p, p + 120);
	dv.setBigInt64(p, 0x01021994n, true); // f_type = TMPFS_MAGIC
	dv.setBigInt64(p + 8, 4096n, true); // f_bsize
	dv.setBigInt64(p + 16, 2048n, true); // f_blocks
	dv.setBigInt64(p + 24, 1024n, true); // f_bfree
	dv.setBigInt64(p + 32, 1024n, true); // f_bavail
	dv.setBigInt64(p + 40, 32n, true); // f_files
	dv.setBigInt64(p + 48, 16n, true); // f_ffree
	dv.setUint32(p + 56, 0x63, true); // f_fsid.val[0]
	dv.setUint32(p + 60, 0x6f73, true); // f_fsid.val[1]
	dv.setBigInt64(p + 64, 255n, true); // f_namelen
	dv.setBigInt64(p + 72, 4096n, true); // f_frsize
	dv.setBigInt64(p + 80, 0n, true); // f_flags
	for (let i = 0; i < 4; i += 1) dv.setBigInt64(p + 88 + i * 8, 0n, true);
}

/* Deterministic 256-byte x64 struct statx. */
function fillFakeStatx(ptr) {
	const mem = kernelMem();
	const dv = new DataView(mem.buffer);
	const p = ptr >>> 0;
	mem.fill(0, p, p + 256);
	dv.setUint32(p, 0x7ff, true); // stx_mask = STATX_BASIC_STATS
	dv.setUint32(p + 4, 4096, true); // stx_blksize
	dv.setBigUint64(p + 8, 0n, true); // stx_attributes
	dv.setUint32(p + 16, 1, true); // stx_nlink
	dv.setUint32(p + 20, 0, true); // stx_uid
	dv.setUint32(p + 24, 0, true); // stx_gid
	dv.setUint16(p + 28, 0x81a4, true); // stx_mode = S_IFREG|0644
	dv.setUint16(p + 30, 0, true); // __spare0
	dv.setBigUint64(p + 32, 42n, true); // stx_ino
	dv.setBigInt64(p + 40, 1234n, true); // stx_size
	dv.setBigInt64(p + 48, 3n, true); // stx_blocks
	dv.setBigUint64(p + 56, 0n, true); // stx_attributes_mask
	for (const off of [64, 80, 96, 112]) {
		dv.setBigInt64(p + off, 1700000000n, true);
		dv.setUint32(p + off + 8, 0, true);
		dv.setInt32(p + off + 12, 0, true);
	}
	dv.setUint32(p + 128, 0, true); // stx_rdev_major
	dv.setUint32(p + 132, 0, true); // stx_rdev_minor
	dv.setUint32(p + 136, 0, true); // stx_dev_major
	dv.setUint32(p + 140, 1, true); // stx_dev_minor
	dv.setBigUint64(p + 144, 1n, true); // stx_mnt_id
	dv.setUint32(p + 152, 0, true);
	dv.setUint32(p + 156, 0, true);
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
		const text = state.fsCwd;
		const cwd = Buffer.from(text + '\0', 'latin1');
		state.getcwdCalls += 1;
		if (n < cwd.length) return -E.ERANGE;
		if (!kernelRangeOk(p, cwd.length)) return -E.EFAULT;
		kernelMem().set(cwd, p);
		return Buffer.byteLength(text, 'latin1');
	},

/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
	 * and the kernel then uses its documented 80x24 default instead of a
	 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
	c6_wasm_winsize_rows: () => 0,
	c6_wasm_winsize_cols: () => 0,
	c6_wasm_winsize_seq: () => 0,
	c6_wasm_poll_get: () => 0,

	/* UNIT-TEST-ONLY deterministic getrandom stub.  The production Node host
	 * (run-x64lang-guest.mjs / run-agent.mjs) uses crypto.randomFillSync and the
	 * browser worker uses crypto.getRandomValues; this gate must never pretend
	 * to be a real entropy source, only to be deterministic-but-real-shaped
	 * (varying, session-seeded xorshift32 bytes) so the assertions are stable. */
	c6_wasm_getrandom: (buf, len, flags) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		state.getrandomCalls.push({ buf: p, len: n, flags: flags >>> 0 });
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const mem = kernelMem();
		for (let i = 0; i < n; i += 1) {
			randState ^= randState << 13;
			randState >>>= 0;
			randState ^= randState >>> 17;
			randState ^= randState << 5;
			randState >>>= 0;
			mem[p + i] = randState & 0xff;
		}
		return n;
	},

	c6_wasm_module_load: () => -E.ENOSYS,
	c6_wasm_module_start: () => -E.ENOSYS,
	c6_wasm_module_step: () => -E.ENOSYS,
	c6_wasm_module_exit: () => -E.ENOSYS,

	/* File host imports: deterministic fake for open(2)/readlinkat(267).  The
	 * kernel validates guest/kernel pointers; this fake validates the kernel
	 * side again and records exactly what the canonical handler passed. */
	c6_wasm_fs_open: (dirfd, path, pathlen, flags, mode) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.fsOpenCalls.push({
			dirfd: dirfd | 0,
			path: name,
			flags: flags | 0,
			mode: mode >>> 0,
		});
		return name === '/tmp/c6os-missing' ? -E.ENOENT : 9;
	},
	c6_wasm_fs_read: () => -E.ENOSYS,
	c6_wasm_fs_write: () => -E.ENOSYS,
	c6_wasm_fs_close: () => -E.ENOSYS,
	/* fstat(5) host fake: the canonical entry calls this for tty fds itself
	 * (fill_chr_stat) but newfstatat(fd, "", AT_EMPTY_PATH) reaches here.
	 * Fill all 144 bytes so a partial write is detectable. */
	c6_wasm_fs_fstat: (fd, stPtr) => {
		const p = stPtr >>> 0;
		state.fstatCalls.push({ fd: fd | 0, st: p });
		if (fd !== 9) return -E.EBADF;
		if (!kernelRangeOk(p, 144)) return -E.EFAULT;
		fillFakeStat(p, 0x81a4, 4096n, 11n);
		return 0;
	},
	c6_wasm_fs_lseek: () => BigInt(-E.ENOSYS), // i64 return must be BigInt
	c6_wasm_fs_readlinkat: (dirfd, path, pathlen, buf, bufsiz) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		const b = buf >>> 0;
		const size = bufsiz >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		if (!kernelRangeOk(b, size)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.readlinkCalls.push({
			dirfd: dirfd | 0,
			path: name,
			buf: b,
			bufsiz: size,
		});
		const target = READLINK_TARGETS.get(name);
		if (target === undefined) return -E.ENOENT;
		const bytes = Buffer.from(target, 'latin1');
		const count = Math.min(bytes.length, size);
		if (count > 0) kernelMem().set(bytes.subarray(0, count), b);
		return count;
	},

	/* M3 path-metadata host fakes: deterministic VFS answers. Each one records
	 * exactly what the canonical handler passed after its own validation. */
	c6_wasm_fs_mkdir: (dirfd, path, pathlen, mode) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.mkdirCalls.push({ dirfd: dirfd | 0, path: name, mode: mode >>> 0 });
		return name === '/tmp/c6os-exists' ? -E.EEXIST : 0;
	},
	c6_wasm_fs_stat: (dirfd, path, pathlen, flags, stPtr) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		const sp = stPtr >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		if (!kernelRangeOk(sp, 144)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.statCalls.push({ dirfd: dirfd | 0, path: name, flags: flags | 0, st: sp });
		if (name === '/tmp/c6os-missing') return -E.ENOENT;
		if (name === '/tmp/c6os-notdir') return -E.ENOTDIR;
		fillFakeStat(sp, 0x81a4, 1234n, 7n);
		return 0;
	},
	c6_wasm_fs_access: (dirfd, path, pathlen, mode, flags) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.accessCalls.push({
			dirfd: dirfd | 0,
			path: name,
			mode: mode >>> 0,
			flags: flags | 0,
		});
		if (name === '/tmp/c6os-missing') return -E.ENOENT;
		if (name === '/tmp/c6os-noperm') return -E.EACCES;
		return 0;
	},
	c6_wasm_fs_getdents64: (fd, buf, count) => {
		const p = buf >>> 0;
		const n = count >>> 0;
		state.getdentsCalls.push({ fd: fd | 0, buf: p, count: n });
		if (fd !== 9) return -E.EBADF;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const name = Buffer.from('file.txt\0', 'latin1');
		const reclen = (19 + name.length + 7) & ~7; // name.length includes NUL
		if (n < reclen) return -E.EINVAL;
		const dv = new DataView(kernelMem().buffer);
		dv.setBigUint64(p, 42n, true); // d_ino
		dv.setBigInt64(p + 8, 1n, true); // d_off
		dv.setUint16(p + 16, reclen, true); // d_reclen
		dv.setUint8(p + 18, 8); // DT_REG
		kernelMem().set(name, p + 19);
		return reclen;
	},

	/* X4d follow-up fake host VFS: deterministic path-mutation results. The
	 * kernel validates pointers/fds and only then calls these; each call is
	 * recorded so the gate asserts the exact forwarded path/flags/mode. */
	c6_wasm_fs_unlinkat: (dirfd, path, pathlen, flags) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.unlinkCalls.push({ dirfd: dirfd | 0, path: name, flags: flags | 0 });
		if (name === '/tmp/c6os-unlink-missing') return -E.ENOENT;
		if (name === '/tmp/c6os-unlink-dir') {
			return (flags & 0x200) !== 0 ? 0 : -E.EISDIR;
		}
		return 0;
	},
	c6_wasm_fs_renameat: (olddirfd, oldpath, oldpathlen, newdirfd, newpath, newpathlen, flags) => {
		const op = oldpath >>> 0;
		const np = newpath >>> 0;
		const on = oldpathlen >>> 0;
		const nn = newpathlen >>> 0;
		if (!kernelRangeOk(op, on + 1) || !kernelRangeOk(np, nn + 1)) return -E.EFAULT;
		const oldName = Buffer.from(kernelMem().subarray(op, op + on)).toString('latin1');
		const newName = Buffer.from(kernelMem().subarray(np, np + nn)).toString('latin1');
		state.renameCalls.push({
			olddirfd: olddirfd | 0, oldpath: oldName,
			newdirfd: newdirfd | 0, newpath: newName, flags: flags | 0,
		});
		if (oldName === '/tmp/c6os-rename-missing') return -E.ENOENT;
		if (newName === '/tmp/c6os-exists' && (flags & 1) !== 0) return -E.EEXIST;
		return 0;
	},
	c6_wasm_fs_symlinkat: (target, targetlen, dirfd, path, pathlen) => {
		const tp = target >>> 0;
		const pp = path >>> 0;
		const tn = targetlen >>> 0;
		const pn = pathlen >>> 0;
		if (!kernelRangeOk(tp, tn + 1) || !kernelRangeOk(pp, pn + 1)) return -E.EFAULT;
		const targetName = Buffer.from(kernelMem().subarray(tp, tp + tn)).toString('latin1');
		const linkName = Buffer.from(kernelMem().subarray(pp, pp + pn)).toString('latin1');
		state.symlinkCalls.push({
			target: targetName, dirfd: dirfd | 0, path: linkName,
		});
		if (linkName === '/tmp/c6os-exists') return -E.EEXIST;
		return 0;
	},
	c6_wasm_fs_chmod: (dirfd, path, pathlen, mode) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.chmodCalls.push({ dirfd: dirfd | 0, path: name, mode: mode >>> 0 });
		if (name === '/tmp/c6os-chmod-missing') return -E.ENOENT;
		return 0;
	},
	c6_wasm_fs_fchmod: (fd, mode) => {
		state.fchmodCalls.push({ fd: fd | 0, mode: mode >>> 0 });
		return fd === 9 ? 0 : -E.EBADF;
	},
	c6_wasm_fs_chdir: (dirfd, path, pathlen) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.chdirCalls.push({ dirfd: dirfd | 0, path: name });
		if (name === '/tmp/c6os-chdir-missing') return -E.ENOENT;
		state.fsCwd = name;
		return 0;
	},
	c6_wasm_fs_fchdir: (fd) => {
		state.fchdirCalls.push({ fd: fd | 0 });
		if (fd !== 9) return -E.EBADF;
		state.fsCwd = '/tmp/fd-dir';
		return 0;
	},
	c6_wasm_fs_umask: (mask) => {
		const old = state.fsUmask;
		state.umaskCalls.push({ mask: mask >>> 0, old });
		state.fsUmask = mask & 0o777;
		return old;
	},
	c6_wasm_fs_pread64: (fd, buf, len, off) => {
		const p = buf >>> 0;
		const n = len >>> 0;
		state.preadCalls.push({ fd: fd | 0, buf: p, len: n, off: Number(off) });
		if (fd !== 9) return -E.EBADF;
		if (!kernelRangeOk(p, n)) return -E.EFAULT;
		const offset = Number(off);
		if (!Number.isFinite(offset) || offset < 0) return -E.EINVAL;
		if (offset >= state.preadContent.length) return 0;
		const take = Math.min(n, state.preadContent.length - offset);
		kernelMem().set(state.preadContent.subarray(offset, offset + take), p);
		return take;
	},
	c6_wasm_fs_statfs: (path, pathlen, st) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		const sp = st >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		if (!kernelRangeOk(sp, 120)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.statfsCalls.push({ path: name, st: sp });
		if (name === '/tmp/c6os-statfs-missing') return -E.ENOENT;
		fillFakeStatfs(sp);
		return 0;
	},
	c6_wasm_fs_fstatfs: (fd, st) => {
		const sp = st >>> 0;
		state.fstatfsCalls.push({ fd: fd | 0, st: sp });
		if (fd !== 9) return -E.EBADF;
		if (!kernelRangeOk(sp, 120)) return -E.EFAULT;
		fillFakeStatfs(sp);
		return 0;
	},
	c6_wasm_fs_statx: (dirfd, path, pathlen, flags, mask, st) => {
		const p = path >>> 0;
		const n = pathlen >>> 0;
		const sp = st >>> 0;
		if (!kernelRangeOk(p, n + 1)) return -E.EFAULT;
		if (!kernelRangeOk(sp, 256)) return -E.EFAULT;
		const name = Buffer.from(kernelMem().subarray(p, p + n)).toString('latin1');
		state.statxCalls.push({
			dirfd: dirfd | 0, path: name, flags: flags | 0,
			mask: mask >>> 0, st: sp,
		});
		if (name === '/tmp/c6os-statx-missing') return -E.ENOENT;
		fillFakeStatx(sp);
		return 0;
	},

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
	c6_wasm_setsockopt: (fd, level, optname, optval, optlen) => {
		const vp = optval >>> 0;
		const n = optlen >>> 0;
		if (!kernelRangeOk(vp, n)) return -E.EFAULT;
		state.setsockoptCalls.push({
			name: 'setsockopt',
			args: [fd >>> 0, level >>> 0, optname >>> 0, vp, n],
		});
		if (
			(level === 1 && (optname === 9 || optname === 20 || optname === 21)) ||
			(level === 6 && optname === 1)
		) {
			return 0;
		}
		return -E.ENOPROTOOPT;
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

function readU64(ptr) {
	const dv = new DataView(kernelMem().buffer, ptr, 8);
	return dv.getBigUint64(0, true);
}

function writeU64(ptr, value) {
	const dv = new DataView(kernelMem().buffer, ptr, 8);
	dv.setBigUint64(0, BigInt(value), true);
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

function expectSetSockoptCall(label, expectedArgs) {
	const call = state.setsockoptCalls[state.setsockoptCalls.length - 1];
	if (!call || call.name !== 'setsockopt') {
		fail(`${label}: last host setsockopt call was ${call ? call.name : 'none'}`);
	}
	const actual = call.args.map((value) => value >>> 0);
	const wanted = expectedArgs.map((value) => value >>> 0);
	if (
		actual.length !== wanted.length ||
		actual.some((value, index) => value !== wanted[index])
	) {
		fail(`${label}: setsockopt args [${actual.join(', ')}], want [${wanted.join(', ')}]`);
	}
	ok(label, `setsockopt(${actual.join(', ')})`);
	return call;
}

function expectLastFsOpen(label, expected) {
	const call = state.fsOpenCalls[state.fsOpenCalls.length - 1];
	if (!call) fail(`${label}: c6_wasm_fs_open was never called`);
	if (
		call.dirfd !== expected.dirfd ||
		call.path !== expected.path ||
		call.flags !== expected.flags ||
		call.mode !== expected.mode
	) {
		fail(
			`${label}: fs_open ${JSON.stringify(call)}, want ${JSON.stringify(expected)}`
		);
	}
	ok(label, `fs_open(${call.dirfd}, ${JSON.stringify(call.path)}, ${call.flags}, ${call.mode})`);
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

	/* ---- 4a. getrandom(318) / uname(63) / identity / affinity / prctl --
	 * These are the "cheap but real" single-process numbers implemented by the
	 * canonical entry.  getrandom goes through the c6_wasm_getrandom host
	 * channel (deterministic test stub above); the rest are kernel state. */
	const RAND_BUF = SCRATCH + 1280;
	const UNAME_PTR = SCRATCH + 1408; // 390-byte x64 struct utsname
	const MASK_PTR = SCRATCH + 1856; // 8-byte cpumask (+ tail guard)
	const randSamples = [];

	state.getrandomCalls.length = 0;
	kernelMem().fill(0, RAND_BUF, RAND_BUF + 64);
	expectInt('getrandom(buf, 32, 0)', call(318, RAND_BUF, 32, 0), 32);
	randSamples.push(Buffer.from(kernelMem().subarray(RAND_BUF, RAND_BUF + 32)));
	expectInt('getrandom(buf, 32, GRND_NONBLOCK)', call(318, RAND_BUF, 32, 1), 32);
	randSamples.push(Buffer.from(kernelMem().subarray(RAND_BUF, RAND_BUF + 32)));
	expectInt('getrandom(buf, 32, GRND_RANDOM)', call(318, RAND_BUF, 32, 2), 32);
	randSamples.push(Buffer.from(kernelMem().subarray(RAND_BUF, RAND_BUF + 32)));
	expectInt('getrandom(buf, 32, GRND_INSECURE)', call(318, RAND_BUF, 32, 4), 32);
	randSamples.push(Buffer.from(kernelMem().subarray(RAND_BUF, RAND_BUF + 32)));
	for (let i = 0; i < randSamples.length; i += 1) {
		if (randSamples[i].every((b) => b === 0)) {
			fail(`getrandom sample ${i} is all zero`);
		}
	}
	for (let i = 1; i < randSamples.length; i += 1) {
		if (randSamples[i].equals(randSamples[i - 1])) {
			fail(`getrandom samples ${i - 1}/${i} are identical`);
		}
	}
	ok('getrandom returns non-zero varying bytes', `${randSamples.length} samples`);
	expectInt('getrandom host channel calls', state.getrandomCalls.length, 4);
	expectInt('getrandom last host flags', state.getrandomCalls[3].flags, 4);
	expectInt('getrandom(NULL, 0, 0)', call(318, 0, 0, 0), 0);
	expectInt(
		'getrandom(buf, 16, unknown flag 8)',
		call(318, RAND_BUF, 16, 8),
		-E.EINVAL
	);
	expectInt('getrandom(buf, -1, 0)', call(318, RAND_BUF, -1, 0), -E.EINVAL);
	expectInt('getrandom(NULL, 16, 0)', call(318, 0, 16, 0), -E.EFAULT);
	expectInt(
		'getrandom(bad ptr)',
		call(318, 0xfffffff0, 16, 0),
		-E.EFAULT
	);
	expectInt('getrandom flags=-1', call(318, RAND_BUF, 16, -1), -E.EINVAL);

	/* uname: exactly 390 bytes, six NUL-terminated 65-byte fields. */
	kernelMem().fill(0xaa, UNAME_PTR, UNAME_PTR + 400);
	expectInt('uname(utsname)', call(63, UNAME_PTR), 0);
	const uts = Buffer.from(kernelMem().subarray(UNAME_PTR, UNAME_PTR + 390));
	if (uts.includes(0xaa)) {
		fail('uname did not write all 390 bytes (0xaa left inside utsname)');
	}
	for (let i = 390; i < 400; i += 1) {
		if (kernelMem()[UNAME_PTR + i] !== 0xaa) {
			fail(`uname wrote past 390 bytes at offset ${i}`);
		}
	}
	const utsFields = [
		['sysname', 0, 'Linux'],
		['nodename', 65, 'c6os'],
		['release', 130, 'c6os-wasm'],
		['version', 195, '#1 c6os wasm Linux ABI'],
		['machine', 260, 'x86_64'],
		['domainname', 325, '(none)'],
	];
	for (const [name, off, want] of utsFields) {
		const field = uts.subarray(off, off + 65);
		const nul = field.indexOf(0);
		if (nul < 0) fail(`uname ${name} is not NUL-terminated within 65 bytes`);
		const got = field.subarray(0, nul).toString('latin1');
		if (got !== want) fail(`uname ${name}=${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
	}
	ok('uname 390-byte layout', 'sysname/nodename/release/version/machine/domainname');
	expectInt('uname(NULL)', call(63, 0), -E.EFAULT);
	expectInt('uname(bad ptr)', call(63, 0xfffffff0), -E.EFAULT);
	expectInt(
		'uname(ptr with only 389 bytes left)',
		call(63, 0x200000 - 389),
		-E.EFAULT
	);

	/* Single-process identity: no uid/gid model => 0 (root); no parent => 0;
	 * one process group => self pid. */
	expectInt('getuid()', call(102), 0);
	expectInt('geteuid()', call(107), 0);
	expectInt('getgid()', call(104), 0);
	expectInt('getegid()', call(108), 0);
	expectInt('getppid()', call(110), 0);
	const selfPid = call(39);
	expectInt('getpid()', selfPid, 1);
	expectInt('getpgrp() == getpid()', call(111), selfPid);

	/* sched_getaffinity: exactly one CPU (bit0), 8-byte cpumask. */
	kernelMem().fill(0xff, MASK_PTR, MASK_PTR + 16);
	expectInt('sched_getaffinity(0, 8, mask)', call(204, 0, 8, MASK_PTR), 8);
	if (readI64(MASK_PTR) !== 1n) {
		fail(`sched_getaffinity mask=${readI64(MASK_PTR)}, want 1 (CPU0 only)`);
	}
	if (kernelMem()[MASK_PTR + 8] !== 0xff) {
		fail('sched_getaffinity wrote past the 8-byte cpumask');
	}
	ok('sched_getaffinity writes 1-CPU mask', 'bit0=1');
	expectInt('sched_getaffinity(self pid)', call(204, 1, 8, MASK_PTR), 8);
	expectInt(
		'sched_getaffinity(cpusetsize=4)',
		call(204, 0, 4, MASK_PTR),
		-E.EINVAL
	);
	expectInt('sched_getaffinity(pid=-1)', call(204, -1, 8, MASK_PTR), -E.EINVAL);
	expectInt(
		'sched_getaffinity(pid=1234)',
		call(204, 1234, 8, MASK_PTR),
		-E.ESRCH
	);
	expectInt(
		'sched_getaffinity(NULL mask)',
		call(204, 0, 8, 0),
		-E.EFAULT
	);
	expectInt(
		'sched_getaffinity(huge cpusetsize)',
		call(204, 0, 0x7fffffff, MASK_PTR),
		-E.EFAULT
	);

	/* prctl: only the two options with real single-process state. */
	expectInt('prctl(PR_GET_NO_NEW_PRIVS) initial', call(157, 39), 0);
	expectInt('prctl(PR_SET_NO_NEW_PRIVS, 1)', call(157, 38, 1), 0);
	expectInt('prctl(PR_GET_NO_NEW_PRIVS)', call(157, 39), 1);
	expectInt(
		'prctl(PR_SET_NO_NEW_PRIVS, 0) cannot unset',
		call(157, 38, 0),
		-E.EINVAL
	);
	expectInt('prctl(PR_GET_DUMPABLE) default', call(157, 3), 1);
	expectInt('prctl(PR_SET_DUMPABLE, 0)', call(157, 4, 0), 0);
	expectInt('prctl(PR_GET_DUMPABLE) after 0', call(157, 3), 0);
	expectInt('prctl(PR_SET_DUMPABLE, 2)', call(157, 4, 2), -E.EINVAL);
	expectInt('prctl(PR_SET_DUMPABLE, 1)', call(157, 4, 1), 0);
	expectInt('prctl(PR_GET_DUMPABLE) round-trip', call(157, 3), 1);
	expectInt('prctl(unknown option 999)', call(157, 999), -E.EINVAL);
	expectInt('prctl(PR_SET_NAME=15) unimplemented', call(157, 15, 0), -E.EINVAL);

	/* clock_nanosleep: relative only; TIMER_ABSTIME stays -ENOSYS. */
	const TS2_PTR = SCRATCH + 64;
	const tsView = new DataView(kernelMem().buffer);
	tsView.setBigInt64(TS_PTR, 0n, true);
	tsView.setBigInt64(TS_PTR + 8, 1000000n, true);
	kernelMem().fill(0xaa, TS2_PTR, TS2_PTR + 16);
	expectInt(
		'clock_nanosleep(CLOCK_REALTIME, 0, 1ms, rem)',
		call(230, 0, 0, TS_PTR, TS2_PTR),
		0
	);
	expectBig('clock_nanosleep rem.tv_sec zeroed', readI64(TS2_PTR), 0n);
	expectBig('clock_nanosleep rem.tv_nsec zeroed', readI64(TS2_PTR + 8), 0n);
	expectInt(
		'clock_nanosleep(CLOCK_MONOTONIC, 0, 1ms)',
		call(230, 1, 0, TS_PTR, 0),
		0
	);
	expectInt(
		'clock_nanosleep(TIMER_ABSTIME) honest ENOSYS',
		call(230, 0, 1, TS_PTR, 0),
		-E.ENOSYS
	);
	expectInt(
		'clock_nanosleep(unknown flags=2)',
		call(230, 0, 2, TS_PTR, 0),
		-E.EINVAL
	);
	expectInt(
		'clock_nanosleep(bad clockid=99)',
		call(230, 99, 0, TS_PTR, 0),
		-E.EINVAL
	);
	expectInt(
		'clock_nanosleep(NULL req)',
		call(230, 0, 0, 0, 0),
		-E.EFAULT
	);
	expectInt(
		'clock_nanosleep(bad rem ptr)',
		call(230, 0, 0, TS_PTR, 0xfffffff0),
		-E.EFAULT
	);
	tsView.setBigInt64(TS_PTR + 8, 2000000000n, true);
	expectInt(
		'clock_nanosleep(tv_nsec=2e9)',
		call(230, 0, 0, TS_PTR, 0),
		-E.EINVAL
	);

	/* madvise: only pure-hint advice is a validated no-op. */
	expectInt('madvise(MADV_NORMAL)', call(28, 0x180000, 4096, 0), 0);
	expectInt('madvise(MADV_RANDOM)', call(28, 0x180000, 4096, 1), 0);
	expectInt('madvise(MADV_SEQUENTIAL)', call(28, 0x180000, 4096, 2), 0);
	expectInt('madvise(MADV_WILLNEED)', call(28, 0x180000, 4096, 3), 0);
	expectInt('madvise(len=0)', call(28, 0, 0, 0), 0);
	expectInt('madvise(unaligned addr)', call(28, 0x180001, 4096, 0), -E.EINVAL);
	expectInt('madvise(out-of-range)', call(28, 0x1ff000, 8192, 0), -E.EFAULT);
	expectInt(
		'madvise(MADV_DONTNEED) honest ENOSYS',
		call(28, 0x180000, 4096, 4),
		-E.ENOSYS
	);
	expectInt('madvise(unknown advice 999)', call(28, 0x180000, 4096, 999), -E.EINVAL);

	/* sysinfo/getrusage: no truthful host totals / CPU accounting -> ENOSYS. */
	expectInt(
		'sysinfo(99) stays ENOSYS',
		call(99, STAT_PTR),
		-E.ENOSYS
	);
	expectInt(
		'getrusage(98) stays ENOSYS',
		call(98, 0, STAT_PTR),
		-E.ENOSYS
	);

	/* ---- 4b. open(2) / readlinkat(267) -------------------------------- */
	const OPEN_PATH = SCRATCH + 960;
	const OPEN_MISSING = SCRATCH + 1024;
	const LINK_PATH = SCRATCH + 1088;
	const LINK_BUF = SCRATCH + 1152;
	kernelMem().set(Buffer.from('/tmp/c6os-open\0', 'latin1'), OPEN_PATH);
	kernelMem().set(Buffer.from('/tmp/c6os-missing\0', 'latin1'), OPEN_MISSING);
	kernelMem().set(Buffer.from('/tmp/c6os-link\0', 'latin1'), LINK_PATH);

	state.fsOpenCalls.length = 0;
	expectInt('open(path, O_RDONLY)', call(2, OPEN_PATH, 0, 0), 9);
	expectLastFsOpen('open(2) -> c6_wasm_fs_open', {
		dirfd: -100,
		path: '/tmp/c6os-open',
		flags: 0,
		mode: 0,
	});
	expectInt('open(path, O_CREAT, 0600)', call(2, OPEN_PATH, 0x40, 0o600), 9);
	expectLastFsOpen('open(2) flags/mode preserved', {
		dirfd: -100,
		path: '/tmp/c6os-open',
		flags: 0x40,
		mode: 0o600,
	});
	expectInt('open(missing path)', call(2, OPEN_MISSING, 0, 0), -E.ENOENT);
	expectInt('open(NULL path)', call(2, 0, 0, 0), -E.EFAULT);
	expectInt('open(bad path ptr)', call(2, 0xfffffff0, 0, 0), -E.EFAULT);
	expectInt('open(path, access-mode 3)', call(2, OPEN_PATH, 3, 0), -E.EINVAL);

	state.readlinkCalls.length = 0;
	kernelMem().fill(0xaa, LINK_BUF, LINK_BUF + 64);
	const linkRet = call(267, -100, LINK_PATH, LINK_BUF, 64);
	expectInt('readlinkat(AT_FDCWD, link, buf, 64)', linkRet, READLINK_TARGET.length);
	expectBytes(
		'readlinkat bytes (no trailing NUL)',
		Buffer.from(kernelMem().subarray(LINK_BUF, LINK_BUF + linkRet)),
		Buffer.from(READLINK_TARGET, 'latin1')
	);
	expectInt(
		'readlinkat leaves byte after target untouched',
		kernelMem()[LINK_BUF + READLINK_TARGET.length],
		0xaa
	);

	kernelMem().fill(0xaa, LINK_BUF, LINK_BUF + 8);
	expectInt(
		'readlinkat(link, bufsiz=4) truncates',
		call(267, -100, LINK_PATH, LINK_BUF, 4),
		4
	);
	expectBytes(
		'readlinkat truncated bytes',
		Buffer.from(kernelMem().subarray(LINK_BUF, LINK_BUF + 4)),
		Buffer.from('targ', 'latin1')
	);
	expectInt(
		'readlinkat truncation leaves byte 4 untouched',
		kernelMem()[LINK_BUF + 4],
		0xaa
	);
	expectInt('readlinkat(bufsiz=0)', call(267, -100, LINK_PATH, LINK_BUF, 0), -E.EINVAL);
	expectInt('readlinkat(bufsiz=-1)', call(267, -100, LINK_PATH, LINK_BUF, -1), -E.EINVAL);
	expectInt(
		'readlinkat(bad buf ptr)',
		call(267, -100, LINK_PATH, 0xfffffff0, 16),
		-E.EFAULT
	);
	expectInt('readlinkat(missing path)', call(267, -100, OPEN_MISSING, LINK_BUF, 16), -E.ENOENT);
	expectInt('readlinkat(bad path ptr)', call(267, -100, 0xfffffff0, LINK_BUF, 16), -E.EFAULT);
	/* Linux ignores dirfd for an absolute path. */
	expectInt(
		'readlinkat(bad dirfd, absolute path) succeeds',
		call(267, 77, LINK_PATH, LINK_BUF, 16),
		16
	);
	const LINK_REL = SCRATCH + 1216;
	kernelMem().set(Buffer.from('c6os-link\0', 'latin1'), LINK_REL);
	expectInt(
		'readlinkat(bad dirfd, relative path)',
		call(267, 77, LINK_REL, LINK_BUF, 16),
		-E.EBADF
	);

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

	/* ---- 5b. M3 startup/process state -------------------------------- */
	const TID_PTR = SCRATCH + 0x600;
	const ROBUST_PTR = SCRATCH + 0x640;
	const RSEQ_PTR = SCRATCH + 0x680;
	const LIMIT_PTR = SCRATCH + 0x700;
	const LIMIT_OLD = SCRATCH + 0x720;
	const STAT2_PTR = SCRATCH + 0x760;
	const DENTS_BUF = SCRATCH + 0x800;
	const MK_PATH = SCRATCH + 0x900;
	const STAT_PATH = SCRATCH + 0x940;
	const STAT_REL = SCRATCH + 0x980;
	const MK_EXISTS = SCRATCH + 0x9c0;
	const NOPERM_PATH = SCRATCH + 0xa00;
	const EMPTY_PATH = SCRATCH + 0xa40;

	kernelMem().set(Buffer.from('/tmp/c6os-mkdir\0', 'latin1'), MK_PATH);
	kernelMem().set(Buffer.from('/tmp/c6os-exists\0', 'latin1'), MK_EXISTS);
	kernelMem().set(Buffer.from('/tmp/c6os-stat\0', 'latin1'), STAT_PATH);
	kernelMem().set(Buffer.from('relfile\0', 'latin1'), STAT_REL);
	kernelMem().set(Buffer.from('/tmp/c6os-noperm\0', 'latin1'), NOPERM_PATH);
	kernelMem()[EMPTY_PATH] = 0;

	const tid = call(186);
	expectInt('gettid()', tid, 1);
	expectInt('set_tid_address(ptr) returns gettid', call(218, TID_PTR), tid);
	expectInt('set_tid_address(NULL) returns gettid', call(218, 0), tid);
	expectInt('set_tid_address(bad ptr)', call(218, 0xfffffff0), -E.EFAULT);
	expectInt(
		'set_tid_address(high bits ptr)',
		call(218, 0x100000000n),
		-E.EFAULT
	);

	expectInt('set_robust_list(head, 24)', call(273, ROBUST_PTR, 24), 0);
	expectInt('set_robust_list(NULL, 24)', call(273, 0, 24), 0);
	expectInt('set_robust_list(head, 16)', call(273, ROBUST_PTR, 16), -E.EINVAL);
	expectInt('set_robust_list(head, 0)', call(273, ROBUST_PTR, 0), -E.EINVAL);
	expectInt('set_robust_list(bad ptr)', call(273, 0xfffffff0, 24), -E.EFAULT);

	expectInt('rseq(ptr, 32, 0, 0)', call(334, RSEQ_PTR, 32, 0, 0), 0);
	expectInt(
		'rseq(ptr, 32, 0, RSEQ_SIG)',
		call(334, RSEQ_PTR, 32, 0, 0x53053053),
		0
	);
	expectInt('rseq(ptr, 31, 0, 0)', call(334, RSEQ_PTR, 31, 0, 0), -E.EINVAL);
	expectInt('rseq(ptr, 33, 0, 0)', call(334, RSEQ_PTR, 33, 0, 0), -E.EINVAL);
	expectInt('rseq(ptr, 32, 1, 0)', call(334, RSEQ_PTR, 32, 1, 0), -E.EINVAL);
	expectInt('rseq(ptr, 32, 0, 0x1234)', call(334, RSEQ_PTR, 32, 0, 0x1234), -E.EINVAL);
	expectInt('rseq(NULL, 32, 0, 0)', call(334, 0, 32, 0, 0), -E.EFAULT);
	expectInt('rseq(bad ptr, 32, 0, 0)', call(334, 0xfffffff0, 32, 0, 0), -E.EFAULT);

	/* prlimit64/setrlimit share one table: query -> write -> read back. */
	const STACK_DEFAULT = 8n * 1024n * 1024n;
	kernelMem().fill(0xaa, LIMIT_OLD, LIMIT_OLD + 16);
	expectInt(
		'prlimit64(0, RLIMIT_STACK, NULL, old)',
		call(302, 0, 3, 0, LIMIT_OLD),
		0
	);
	expectBig('prlimit64 RLIMIT_STACK cur default', readU64(LIMIT_OLD), STACK_DEFAULT);
	expectBig('prlimit64 RLIMIT_STACK max default', readU64(LIMIT_OLD + 8), STACK_DEFAULT);
	expectInt(
		'prlimit64(0, RLIMIT_NOFILE, NULL, old)',
		call(302, 0, 7, 0, LIMIT_OLD),
		0
	);
	expectBig('prlimit64 RLIMIT_NOFILE cur default', readU64(LIMIT_OLD), 256n);
	expectBig('prlimit64 RLIMIT_NOFILE max default', readU64(LIMIT_OLD + 8), 256n);

	writeU64(LIMIT_PTR, 2n * 1024n * 1024n);
	writeU64(LIMIT_PTR + 8, 4n * 1024n * 1024n);
	expectInt(
		'prlimit64(0, RLIMIT_STACK, {2M,4M}, old)',
		call(302, 0, 3, LIMIT_PTR, LIMIT_OLD),
		0
	);
	expectBig('prlimit64 old before write', readU64(LIMIT_OLD), STACK_DEFAULT);
	expectInt(
		'prlimit64 query after write',
		call(302, 1, 3, 0, LIMIT_OLD),
		0
	);
	expectBig('prlimit64 round-trip cur', readU64(LIMIT_OLD), 2n * 1024n * 1024n);
	expectBig('prlimit64 round-trip max', readU64(LIMIT_OLD + 8), 4n * 1024n * 1024n);

	writeU64(LIMIT_PTR, 5n * 1024n * 1024n);
	writeU64(LIMIT_PTR + 8, 4n * 1024n * 1024n);
	expectInt(
		'prlimit64(cur > max) rejected',
		call(302, 0, 3, LIMIT_PTR, 0),
		-E.EINVAL
	);
	expectInt('prlimit64(pid=2) ESRCH', call(302, 2, 3, 0, 0), -E.ESRCH);
	expectInt('prlimit64(pid=-1) EINVAL', call(302, -1, 3, 0, 0), -E.EINVAL);
	expectInt('prlimit64(resource=16) EINVAL', call(302, 0, 16, 0, LIMIT_OLD), -E.EINVAL);
	expectInt(
		'prlimit64(bad old ptr)',
		call(302, 0, 3, 0, 0xfffffff0),
		-E.EFAULT
	);

	writeU64(LIMIT_PTR, 128n);
	writeU64(LIMIT_PTR + 8, 256n);
	expectInt('setrlimit(RLIMIT_NOFILE, {128,256})', call(160, 7, LIMIT_PTR), 0);
	expectInt(
		'setrlimit round-trip query',
		call(302, 0, 7, 0, LIMIT_OLD),
		0
	);
	expectBig('setrlimit round-trip cur', readU64(LIMIT_OLD), 128n);
	expectBig('setrlimit round-trip max', readU64(LIMIT_OLD + 8), 256n);
	writeU64(LIMIT_PTR, 4n * 1024n * 1024n);
	writeU64(LIMIT_PTR + 8, 2n * 1024n * 1024n);
	expectInt('setrlimit(cur > max) EINVAL', call(160, 3, LIMIT_PTR), -E.EINVAL);
	expectInt('setrlimit(resource=16) EINVAL', call(160, 16, LIMIT_PTR), -E.EINVAL);
	expectInt('setrlimit(bad ptr)', call(160, 3, 0xfffffff0), -E.EFAULT);

	/* ---- 5c. M3 path metadata: mkdir/stat/newfstatat/access ------- */
	state.mkdirCalls.length = 0;
	expectInt('mkdir(path, 0755)', call(83, MK_PATH, 0o755), 0);
	let last = state.mkdirCalls[state.mkdirCalls.length - 1];
	if (!last || last.dirfd !== -100 || last.path !== '/tmp/c6os-mkdir' || last.mode !== 0o755) {
		fail(`mkdir host call ${JSON.stringify(last)}`);
	}
	ok('mkdir -> c6_wasm_fs_mkdir', JSON.stringify(last));
	expectInt('mkdir(existing) EEXIST', call(83, MK_EXISTS, 0o755), -E.EEXIST);
	expectInt('mkdir(NULL path)', call(83, 0, 0o755), -E.EFAULT);
	expectInt('mkdir(bad path ptr)', call(83, 0xfffffff0, 0o755), -E.EFAULT);
	expectInt('mkdir(path, mode high bits truncated)', call(83, MK_PATH, 0o10755), 0);
	last = state.mkdirCalls[state.mkdirCalls.length - 1];
	if (!last || last.mode !== 0o755) fail(`mkdir mode not masked: ${JSON.stringify(last)}`);
	ok('mkdir mode mask', `mode=${last.mode.toString(8)}`);

	kernelMem().fill(0xaa, STAT2_PTR, STAT2_PTR + 144);
	state.statCalls.length = 0;
	expectInt('stat(path, st)', call(4, STAT_PATH, STAT2_PTR), 0);
	let statUntouched = 0;
	for (let i = 0; i < 144; i += 1) {
		if (kernelMem()[STAT2_PTR + i] === 0xaa) statUntouched += 1;
	}
	if (statUntouched !== 0) fail(`stat wrote only ${144 - statUntouched}/144 bytes`);
	expectInt('stat st_mode', readU32(STAT2_PTR + 24), 0x81a4);
	expectBig('stat st_size', readI64(STAT2_PTR + 48), 1234n);
	expectBig('stat st_ino', readU64(STAT2_PTR + 8), 7n);
	expectInt('stat(bad statbuf)', call(4, STAT_PATH, 0x1ffff0), -E.EFAULT);
	expectInt('stat(missing path)', call(4, OPEN_MISSING, STAT2_PTR), -E.ENOENT);
	expectInt('stat(NULL path)', call(4, 0, STAT2_PTR), -E.EFAULT);
	expectInt('stat(bad path ptr)', call(4, 0xfffffff0, STAT2_PTR), -E.EFAULT);

	state.statCalls.length = 0;
	expectInt(
		'newfstatat(AT_FDCWD, path, st, 0)',
		call(262, -100, STAT_PATH, STAT2_PTR, 0),
		0
	);
	last = state.statCalls[state.statCalls.length - 1];
	if (!last || last.dirfd !== -100 || last.path !== '/tmp/c6os-stat' || last.flags !== 0) {
		fail(`newfstatat host call ${JSON.stringify(last)}`);
	}
	ok('newfstatat -> c6_wasm_fs_stat', JSON.stringify(last));
	state.statCalls.length = 0;
	expectInt(
		'newfstatat(fd=9, "", st, AT_EMPTY_PATH)',
		call(262, 9, EMPTY_PATH, STAT2_PTR, 0x1000),
		0
	);
	last = state.statCalls[state.statCalls.length - 1];
	if (last) fail('AT_EMPTY_PATH must use fstat host channel, not fs_stat');
	const fstatCall = state.fstatCalls[state.fstatCalls.length - 1];
	if (!fstatCall || fstatCall.fd !== 9) fail('AT_EMPTY_PATH did not call fstat(9)');
	ok('newfstatat AT_EMPTY_PATH -> c6_wasm_fs_fstat', `fd=${fstatCall.fd}`);
	expectInt(
		'newfstatat(fd=9, "", st, 0) ENOENT',
		call(262, 9, EMPTY_PATH, STAT2_PTR, 0),
		-E.ENOENT
	);
	expectInt(
		'newfstatat(unknown flags)',
		call(262, -100, STAT_PATH, STAT2_PTR, 0x4000),
		-E.EINVAL
	);
	expectInt(
		'newfstatat(bad statbuf)',
		call(262, -100, STAT_PATH, 0x1ffff0, 0),
		-E.EFAULT
	);
	state.statCalls.length = 0;
	expectInt(
		'newfstatat(9, relative)',
		call(262, 9, STAT_REL, STAT2_PTR, 0),
		0
	);
	last = state.statCalls[state.statCalls.length - 1];
	if (!last || last.dirfd !== 9) fail(`newfstatat relative dirfd ${JSON.stringify(last)}`);
	ok('newfstatat relative dirfd -> host fd', `dirfd=${last.dirfd}`);
	expectInt(
		'newfstatat(bad relative dirfd)',
		call(262, 77, STAT_REL, STAT2_PTR, 0),
		-E.EBADF
	);
	expectInt(
		'newfstatat(bad absolute dirfd ignored)',
		call(262, 77, STAT_PATH, STAT2_PTR, 0),
		0
	);

	state.accessCalls.length = 0;
	expectInt('access(path, F_OK)', call(21, STAT_PATH, 0), 0);
	expectInt('access(missing) ENOENT', call(21, OPEN_MISSING, 4), -E.ENOENT);
	expectInt('access(noperm) EACCES', call(21, NOPERM_PATH, 4), -E.EACCES);
	expectInt('access(mode=8) EINVAL', call(21, STAT_PATH, 8), -E.EINVAL);
	expectInt('access(NULL path)', call(21, 0, 0), -E.EFAULT);
	expectInt('access(bad path ptr)', call(21, 0xfffffff0, 0), -E.EFAULT);
	state.accessCalls.length = 0;
	expectInt(
		'faccessat2(AT_FDCWD, path, X_OK, 0)',
		call(439, -100, STAT_PATH, 1, 0),
		0
	);
	last = state.accessCalls[state.accessCalls.length - 1];
	if (!last || last.mode !== 1 || last.flags !== 0) {
		fail(`faccessat2 host call ${JSON.stringify(last)}`);
	}
	ok('faccessat2 -> c6_wasm_fs_access', JSON.stringify(last));
	expectInt(
		'faccessat2(unknown flags)',
		call(439, -100, STAT_PATH, 0, 0x4000),
		-E.EINVAL
	);
	expectInt(
		'faccessat2(9, relative)',
		call(439, 9, STAT_REL, 0, 0),
		0
	);
	last = state.accessCalls[state.accessCalls.length - 1];
	if (!last || last.dirfd !== 9) fail(`faccessat2 relative dirfd ${JSON.stringify(last)}`);
	ok('faccessat2 relative dirfd -> host fd', `dirfd=${last.dirfd}`);
	expectInt(
		'faccessat2(77, relative) EBADF',
		call(439, 77, STAT_REL, 0, 0),
		-E.EBADF
	);

	/* getdents64: kernel validates the buffer/fd and forwards to the host,
	 * which formats linux_dirent64 records. */
	state.getdentsCalls.length = 0;
	kernelMem().fill(0xaa, DENTS_BUF, DENTS_BUF + 64);
	const dentLen = call(217, 9, DENTS_BUF, 64);
	expectInt('getdents64(fd=9, buf, 64)', dentLen, 32);
	expectBig('getdents64 d_ino', readU64(DENTS_BUF), 42n);
	expectBig('getdents64 d_off', readI64(DENTS_BUF + 8), 1n);
	expectInt('getdents64 d_reclen', new DataView(kernelMem().buffer).getUint16(DENTS_BUF + 16, true), 32);
	expectInt('getdents64 d_type', kernelMem()[DENTS_BUF + 18], 8);
	expectBytes(
		'getdents64 d_name',
		Buffer.from(kernelMem().subarray(DENTS_BUF + 19, DENTS_BUF + 27)),
		Buffer.from('file.txt', 'latin1')
	);
	expectInt('getdents64(bad buf ptr)', call(217, 9, 0xfffffff0, 64), -E.EFAULT);
	expectInt('getdents64(dead fd)', call(217, 77, DENTS_BUF, 64), -E.EBADF);
	expectInt('getdents64(count too small)', call(217, 9, DENTS_BUF, 8), -E.EINVAL);

	/* ---- 5d. X4d follow-up: path mutations, cwd, umask, pread, statfs,
	 * statx.  The canonical entry validates the pointers before the fake
	 * host VFS sees them, so bad-pointer cases must be -EFAULT without a
	 * host call.  Each success path asserts the exact forwarded arguments
	 * and, for the struct calls, the exact x64 byte layout. --------------- */
	const NL_UNLINK = SCRATCH + 0xb00;
	const NL_UNLINK_MISSING = SCRATCH + 0xb40;
	const NL_UNLINK_DIR = SCRATCH + 0xb80;
	const NL_RENAME1 = SCRATCH + 0xbc0;
	const NL_RENAME2 = SCRATCH + 0xc00;
	const NL_RENAME_MISSING = SCRATCH + 0xc40;
	const NL_EXISTS = SCRATCH + 0xc80;
	const NL_TARGET = SCRATCH + 0xcc0;
	const NL_LINK = SCRATCH + 0xd00;
	const NL_CHMOD = SCRATCH + 0xd40;
	const NL_CHMOD_MISSING = SCRATCH + 0xd80;
	const NL_STATFS_MISSING = SCRATCH + 0x1100;
	const NL_TMP = SCRATCH + 0xdc0;
	const NL_CHDIR_MISSING = SCRATCH + 0xe00;
	const NL_REL = SCRATCH + 0xe40;
	const STATFS_PTR = SCRATCH + 0xe80;
	const STATX_PTR = SCRATCH + 0xf40;
	const PREAD_BUF = SCRATCH + 0x1040;
	const CWD2_PTR = SCRATCH + 0x1080;

	kernelMem().set(Buffer.from('/tmp/c6os-unlink\0', 'latin1'), NL_UNLINK);
	kernelMem().set(Buffer.from('/tmp/c6os-unlink-missing\0', 'latin1'), NL_UNLINK_MISSING);
	kernelMem().set(Buffer.from('/tmp/c6os-unlink-dir\0', 'latin1'), NL_UNLINK_DIR);
	kernelMem().set(Buffer.from('/tmp/c6os-rename\0', 'latin1'), NL_RENAME1);
	kernelMem().set(Buffer.from('/tmp/c6os-rename2\0', 'latin1'), NL_RENAME2);
	kernelMem().set(Buffer.from('/tmp/c6os-rename-missing\0', 'latin1'), NL_RENAME_MISSING);
	kernelMem().set(Buffer.from('/tmp/c6os-exists\0', 'latin1'), NL_EXISTS);
	kernelMem().set(Buffer.from('/tmp/c6os-target\0', 'latin1'), NL_TARGET);
	kernelMem().set(Buffer.from('/tmp/c6os-link2\0', 'latin1'), NL_LINK);
	kernelMem().set(Buffer.from('/tmp/c6os-chmod\0', 'latin1'), NL_CHMOD);
	kernelMem().set(Buffer.from('/tmp/c6os-chmod-missing\0', 'latin1'), NL_CHMOD_MISSING);
	kernelMem().set(Buffer.from('/tmp/c6os-statfs-missing\0', 'latin1'), NL_STATFS_MISSING);
	kernelMem().set(Buffer.from('/tmp\0', 'latin1'), NL_TMP);
	kernelMem().set(Buffer.from('/tmp/c6os-chdir-missing\0', 'latin1'), NL_CHDIR_MISSING);
	kernelMem().set(Buffer.from('relfile\0', 'latin1'), NL_REL);

	/* unlink(87) / unlinkat(263). */
	state.unlinkCalls.length = 0;
	expectInt('unlink(path)', call(87, NL_UNLINK), 0);
	let unlinkCall = state.unlinkCalls[state.unlinkCalls.length - 1];
	if (!unlinkCall || unlinkCall.dirfd !== -100 ||
		unlinkCall.path !== '/tmp/c6os-unlink' || unlinkCall.flags !== 0) {
		fail(`unlink host call ${JSON.stringify(unlinkCall)}`);
	}
	ok('unlink -> c6_wasm_fs_unlinkat', JSON.stringify(unlinkCall));
	expectInt('unlink(missing) ENOENT', call(87, NL_UNLINK_MISSING), -E.ENOENT);
	expectInt('unlink(NULL path)', call(87, 0), -E.EFAULT);
	expectInt('unlink(bad path ptr)', call(87, 0xfffffff0), -E.EFAULT);
	state.unlinkCalls.length = 0;
	expectInt('unlinkat(-100, dir, 0) EISDIR', call(263, -100, NL_UNLINK_DIR, 0), -E.EISDIR);
	expectInt('unlinkat(-100, dir, AT_REMOVEDIR)', call(263, -100, NL_UNLINK_DIR, 0x200), 0);
	unlinkCall = state.unlinkCalls[state.unlinkCalls.length - 1];
	if (!unlinkCall || unlinkCall.flags !== 0x200) {
		fail(`unlinkat AT_REMOVEDIR host flags ${JSON.stringify(unlinkCall)}`);
	}
	ok('unlinkat AT_REMOVEDIR forwarded', `flags=0x${unlinkCall.flags.toString(16)}`);
	expectInt('unlinkat(unknown flags)', call(263, -100, NL_UNLINK, 0x400), -E.EINVAL);
	state.unlinkCalls.length = 0;
	expectInt('unlinkat(9, relative)', call(263, 9, STAT_REL, 0), 0);
	unlinkCall = state.unlinkCalls[state.unlinkCalls.length - 1];
	if (!unlinkCall || unlinkCall.dirfd !== 9) {
		fail(`unlinkat relative dirfd ${JSON.stringify(unlinkCall)}`);
	}
	ok('unlinkat relative dirfd -> host fd', `dirfd=${unlinkCall.dirfd}`);
	expectInt('unlinkat(77, relative) EBADF', call(263, 77, STAT_REL, 0), -E.EBADF);

	/* rename(82) / renameat(264) / renameat2(316). */
	state.renameCalls.length = 0;
	expectInt('rename(old, new)', call(82, NL_RENAME1, NL_RENAME2), 0);
	let renameCall = state.renameCalls[state.renameCalls.length - 1];
	if (!renameCall || renameCall.olddirfd !== -100 || renameCall.newdirfd !== -100 ||
		renameCall.oldpath !== '/tmp/c6os-rename' ||
		renameCall.newpath !== '/tmp/c6os-rename2' || renameCall.flags !== 0) {
		fail(`rename host call ${JSON.stringify(renameCall)}`);
	}
	ok('rename -> c6_wasm_fs_renameat', JSON.stringify(renameCall));
	expectInt('rename(missing) ENOENT', call(82, NL_RENAME_MISSING, NL_RENAME2), -E.ENOENT);
	expectInt('rename(NULL old)', call(82, 0, NL_RENAME2), -E.EFAULT);
	expectInt('rename(bad new ptr)', call(82, NL_RENAME1, 0xfffffff0), -E.EFAULT);
	state.renameCalls.length = 0;
	expectInt('renameat(9, rel, -100, abs)', call(264, 9, STAT_REL, -100, NL_RENAME2), 0);
	renameCall = state.renameCalls[state.renameCalls.length - 1];
	if (!renameCall || renameCall.olddirfd !== 9) {
		fail(`renameat relative dirfd ${JSON.stringify(renameCall)}`);
	}
	ok('renameat relative dirfd -> host fd', `dirfd=${renameCall.olddirfd}`);
	expectInt('renameat(77, rel) EBADF', call(264, 77, STAT_REL, -100, NL_RENAME2), -E.EBADF);
	expectInt(
		'renameat2(RENAME_NOREPLACE existing) EEXIST',
		call(316, -100, NL_RENAME1, -100, NL_EXISTS, 1),
		-E.EEXIST
	);
	expectInt(
		'renameat2(RENAME_EXCHANGE unsupported) EINVAL',
		call(316, -100, NL_RENAME1, -100, NL_RENAME2, 2),
		-E.EINVAL
	);

	/* symlink(88) / symlinkat(266). */
	state.symlinkCalls.length = 0;
	expectInt('symlink(target, link)', call(88, NL_TARGET, NL_LINK), 0);
	let symlinkCall = state.symlinkCalls[state.symlinkCalls.length - 1];
	if (!symlinkCall || symlinkCall.target !== '/tmp/c6os-target' ||
		symlinkCall.dirfd !== -100 || symlinkCall.path !== '/tmp/c6os-link2') {
		fail(`symlink host call ${JSON.stringify(symlinkCall)}`);
	}
	ok('symlink -> c6_wasm_fs_symlinkat', JSON.stringify(symlinkCall));
	expectInt('symlink(existing) EEXIST', call(88, NL_TARGET, NL_EXISTS), -E.EEXIST);
	expectInt('symlink(NULL target)', call(88, 0, NL_LINK), -E.EFAULT);
	expectInt('symlink(bad target ptr)', call(88, 0xfffffff0, NL_LINK), -E.EFAULT);
	state.symlinkCalls.length = 0;
	expectInt('symlinkat(target, 9, relative)', call(266, NL_TARGET, 9, STAT_REL), 0);
	symlinkCall = state.symlinkCalls[state.symlinkCalls.length - 1];
	if (!symlinkCall || symlinkCall.dirfd !== 9) {
		fail(`symlinkat relative dirfd ${JSON.stringify(symlinkCall)}`);
	}
	ok('symlinkat relative dirfd -> host fd', `dirfd=${symlinkCall.dirfd}`);

	/* chmod(90) / fchmod(91) / fchmodat(268). */
	state.chmodCalls.length = 0;
	expectInt('chmod(path, 0640)', call(90, NL_CHMOD, 0o640), 0);
	let chmodCall = state.chmodCalls[state.chmodCalls.length - 1];
	if (!chmodCall || chmodCall.dirfd !== -100 ||
		chmodCall.path !== '/tmp/c6os-chmod' || chmodCall.mode !== 0o640) {
		fail(`chmod host call ${JSON.stringify(chmodCall)}`);
	}
	ok('chmod -> c6_wasm_fs_chmod', JSON.stringify(chmodCall));
	expectInt('chmod(missing) ENOENT', call(90, NL_CHMOD_MISSING, 0o640), -E.ENOENT);
	expectInt('chmod(NULL path)', call(90, 0, 0o640), -E.EFAULT);
	expectInt('chmod(bad path ptr)', call(90, 0xfffffff0, 0o640), -E.EFAULT);
	state.fchmodCalls.length = 0;
	expectInt('fchmod(9, 0600)', call(91, 9, 0o600), 0);
	const fchmodCall = state.fchmodCalls[state.fchmodCalls.length - 1];
	if (!fchmodCall || fchmodCall.fd !== 9 || fchmodCall.mode !== 0o600) {
		fail(`fchmod host call ${JSON.stringify(fchmodCall)}`);
	}
	ok('fchmod -> c6_wasm_fs_fchmod', JSON.stringify(fchmodCall));
	expectInt('fchmod(77) EBADF', call(91, 77, 0o600), -E.EBADF);
	state.chmodCalls.length = 0;
	expectInt('fchmodat(-100, path, 0644)', call(268, -100, NL_CHMOD, 0o644), 0);
	chmodCall = state.chmodCalls[state.chmodCalls.length - 1];
	if (!chmodCall || chmodCall.dirfd !== -100 || chmodCall.mode !== 0o644) {
		fail(`fchmodat host call ${JSON.stringify(chmodCall)}`);
	}
	ok('fchmodat -> c6_wasm_fs_chmod', JSON.stringify(chmodCall));

	/* chdir(80) / fchdir(81): the fake getcwd observes the new cwd. */
	state.chdirCalls.length = 0;
	expectInt('chdir(/tmp)', call(80, NL_TMP), 0);
	let chdirCall = state.chdirCalls[state.chdirCalls.length - 1];
	if (!chdirCall || chdirCall.dirfd !== -100 || chdirCall.path !== '/tmp') {
		fail(`chdir host call ${JSON.stringify(chdirCall)}`);
	}
	ok('chdir -> c6_wasm_fs_chdir', JSON.stringify(chdirCall));
	kernelMem().fill(0xaa, CWD2_PTR, CWD2_PTR + 64);
	expectInt('getcwd after chdir(/tmp)', call(79, CWD2_PTR, 64), 5);
	expectBytes(
		'getcwd after chdir bytes',
		Buffer.from(kernelMem().subarray(CWD2_PTR, CWD2_PTR + 5)),
		Buffer.from('/tmp\0', 'latin1')
	);
	expectInt('chdir(missing) ENOENT', call(80, NL_CHDIR_MISSING), -E.ENOENT);
	expectInt('chdir(NULL) EFAULT', call(80, 0), -E.EFAULT);
	expectInt('chdir(bad ptr) EFAULT', call(80, 0xfffffff0), -E.EFAULT);
	state.fchdirCalls.length = 0;
	expectInt('fchdir(9)', call(81, 9), 0);
	const fchdirCall = state.fchdirCalls[state.fchdirCalls.length - 1];
	if (!fchdirCall || fchdirCall.fd !== 9) fail(`fchdir host call ${JSON.stringify(fchdirCall)}`);
	expectInt('getcwd after fchdir', call(79, CWD2_PTR, 64), 12);
	expectBytes(
		'getcwd after fchdir bytes',
		Buffer.from(kernelMem().subarray(CWD2_PTR, CWD2_PTR + 12)),
		Buffer.from('/tmp/fd-dir\0', 'latin1')
	);
	expectInt('fchdir(77) EBADF', call(81, 77), -E.EBADF);
	expectInt('chdir(relative from fake cwd)', call(80, NL_REL), 0);
	kernelMem().set(Buffer.from('/\0', 'latin1'), SCRATCH + 0x10c0);
	expectInt('chdir(/) reset', call(80, SCRATCH + 0x10c0), 0);

	/* umask(95): returns the previous mask and stores the new one. */
	state.umaskCalls.length = 0;
	expectInt('umask(077)', call(95, 0o077), 0o022);
	expectInt('umask(022)', call(95, 0o022), 0o077);
	expectInt('umask host calls', state.umaskCalls.length, 2);
	if (state.umaskCalls[1].mask !== 0o022 || state.fsUmask !== 0o022) {
		fail(`umask state ${JSON.stringify(state.umaskCalls)} fsUmask=${state.fsUmask.toString(8)}`);
	}
	ok('umask stores the masked value', `fsUmask=${state.fsUmask.toString(8)}`);

	/* pread64(17): explicit offset, exact bytes, fd position not consumed. */
	state.preadCalls.length = 0;
	kernelMem().fill(0xaa, PREAD_BUF, PREAD_BUF + 16);
	expectInt('pread64(9, buf, 8, 4)', call(17, 9, PREAD_BUF, 8, 4), 8);
	expectBytes(
		'pread64 bytes at offset 4',
		Buffer.from(kernelMem().subarray(PREAD_BUF, PREAD_BUF + 8)),
		Buffer.from('456789ab', 'latin1')
	);
	const preadCall = state.preadCalls[state.preadCalls.length - 1];
	if (!preadCall || preadCall.fd !== 9 || preadCall.off !== 4 || preadCall.len !== 8) {
		fail(`pread64 host call ${JSON.stringify(preadCall)}`);
	}
	ok('pread64 -> c6_wasm_fs_pread64', JSON.stringify(preadCall));
	expectInt('pread64(negative offset) EINVAL', call(17, 9, PREAD_BUF, 8, -1), -E.EINVAL);
	expectInt('pread64(bad buf ptr)', call(17, 9, 0xfffffff0, 8, 0), -E.EFAULT);
	expectInt('pread64(dead fd) EBADF', call(17, 77, PREAD_BUF, 8, 0), -E.EBADF);
	expectInt('pread64(tty fd 0) ESPIPE', call(17, 0, PREAD_BUF, 8, 0), -29);
	expectInt('pread64(count=0)', call(17, 9, 0, 0, 0), 0);

	/* statfs(137) / fstatfs(138): exact 120-byte x64 struct statfs. */
	kernelMem().fill(0xaa, STATFS_PTR, STATFS_PTR + 128);
	state.statfsCalls.length = 0;
	expectInt('statfs(/tmp, buf)', call(137, NL_TMP, STATFS_PTR), 0);
	expectBig('statfs f_type@0', readI64(STATFS_PTR), 0x01021994n);
	expectBig('statfs f_bsize@8', readI64(STATFS_PTR + 8), 4096n);
	expectBig('statfs f_blocks@16', readI64(STATFS_PTR + 16), 2048n);
	expectBig('statfs f_bfree@24', readI64(STATFS_PTR + 24), 1024n);
	expectBig('statfs f_namelen@64', readI64(STATFS_PTR + 64), 255n);
	if (kernelMem()[STATFS_PTR + 120] !== 0xaa) {
		fail('statfs wrote past the 120-byte struct');
	}
	ok('statfs wrote exactly 120 bytes', 'f_bsize=4096 f_bfree=1024');
	expectInt('statfs(missing) ENOENT', call(137, NL_STATFS_MISSING, STATFS_PTR), -E.ENOENT);
	expectInt('statfs(NULL buf)', call(137, NL_TMP, 0), -E.EFAULT);
	expectInt('statfs(bad path ptr)', call(137, 0xfffffff0, STATFS_PTR), -E.EFAULT);
	state.fstatfsCalls.length = 0;
	expectInt('fstatfs(9, buf)', call(138, 9, STATFS_PTR), 0);
	expectBig('fstatfs f_bsize@8', readI64(STATFS_PTR + 8), 4096n);
	expectInt('fstatfs(77) EBADF', call(138, 77, STATFS_PTR), -E.EBADF);
	expectInt('fstatfs(bad buf ptr)', call(138, 9, 0x1ffff0), -E.EFAULT);

	/* statx(332): exact 256-byte x64 struct statx, field offsets asserted. */
	kernelMem().fill(0xaa, STATX_PTR, STATX_PTR + 264);
	state.statxCalls.length = 0;
	expectInt(
		'statx(-100, path, 0, STATX_BASIC_STATS, buf)',
		call(332, -100, NL_CHMOD, 0, 0x7ff, STATX_PTR),
		0
	);
	const stxDv = new DataView(kernelMem().buffer);
	expectInt('statx stx_mask@0', stxDv.getUint32(STATX_PTR, true), 0x7ff);
	expectInt('statx stx_blksize@4', stxDv.getUint32(STATX_PTR + 4, true), 4096);
	expectInt('statx stx_nlink@16', stxDv.getUint32(STATX_PTR + 16, true), 1);
	expectInt('statx stx_mode@28', stxDv.getUint16(STATX_PTR + 28, true), 0x81a4);
	expectBig('statx stx_ino@32', readU64(STATX_PTR + 32), 42n);
	expectBig('statx stx_size@40', readI64(STATX_PTR + 40), 1234n);
	expectBig('statx stx_blocks@48', readI64(STATX_PTR + 48), 3n);
	expectBig('statx stx_mtime.tv_sec@112', readI64(STATX_PTR + 112), 1700000000n);
	expectInt('statx stx_dev_minor@140', stxDv.getUint32(STATX_PTR + 140, true), 1);
	expectBig('statx stx_mnt_id@144', readU64(STATX_PTR + 144), 1n);
	if (kernelMem()[STATX_PTR + 256] !== 0xaa) {
		fail('statx wrote past the 256-byte struct');
	}
	ok('statx wrote exactly 256 bytes', 'stx_mode@28 stx_size@40 stx_mtime@112');
	const statxCall = state.statxCalls[state.statxCalls.length - 1];
	if (!statxCall || statxCall.dirfd !== -100 ||
		statxCall.path !== '/tmp/c6os-chmod' ||
		statxCall.flags !== 0 || statxCall.mask !== 0x7ff) {
		fail(`statx host call ${JSON.stringify(statxCall)}`);
	}
	ok('statx -> c6_wasm_fs_statx', JSON.stringify(statxCall));
	expectInt(
		'statx(unknown flags) EINVAL',
		call(332, -100, NL_CHMOD, 0x8000, 0, STATX_PTR),
		-E.EINVAL
	);
	expectInt('statx(bad buf ptr)', call(332, -100, NL_CHMOD, 0, 0, 0x1ffff0), -E.EFAULT);
	expectInt('statx(bad path ptr)', call(332, -100, 0xfffffff0, 0, 0, STATX_PTR), -E.EFAULT);
	expectInt(
		'statx(empty path without AT_EMPTY_PATH) ENOENT',
		call(332, 9, EMPTY_PATH, 0, 0, STATX_PTR),
		-E.ENOENT
	);
	state.statxCalls.length = 0;
	expectInt(
		'statx(9, "", AT_EMPTY_PATH)',
		call(332, 9, EMPTY_PATH, 0x1000, 0x7ff, STATX_PTR),
		0
	);
	const statxFdCall = state.statxCalls[state.statxCalls.length - 1];
	if (!statxFdCall || statxFdCall.dirfd !== 9 || statxFdCall.path !== '') {
		fail(`statx AT_EMPTY_PATH host call ${JSON.stringify(statxFdCall)}`);
	}
	ok('statx AT_EMPTY_PATH -> fd host object', `dirfd=${statxFdCall.dirfd}`);

	/* ---- 5e. ImageFs direct: the real host VFS that Node/Chromium use.
	 * This asserts the cwd/umask/statfs/statx semantics the fake host above
	 * only forwards.  It is deterministic and needs no wasm instance. ------ */
	{
		const manifest = {
			format: 'c6os-x64-alpine-image/1',
			writable: ['/tmp'],
			entries: [
				{ path: '/', kind: 'dir', mode: 0o755, mtimeMs: 1700000000000 },
				{ path: '/tmp', kind: 'dir', mode: 0o777, mtimeMs: 1700000000000 },
				{ path: '/bin', kind: 'dir', mode: 0o755, mtimeMs: 1700000000000 },
				{ path: '/bin/busybox', kind: 'file', mode: 0o755, offset: 0, bytes: 4, mtimeMs: 1700000000000 },
			],
		};
		const vfs = new ImageFs(manifest, Uint8Array.from([0x7f, 0x45, 0x4c, 0x46]));
		const vmem = new Uint8Array(65536);
		const vput = (off, text) => {
			const bytes = new TextEncoder().encode(text + '\0');
			vmem.set(bytes, off);
			return bytes.length - 1;
		};
		const expectVfs = (label, actual, expected) => {
			if (actual !== expected) {
				fail(`ImageFs ${label}: expected ${expected}, got ${actual}`);
			}
			ok(`ImageFs ${label}`, actual);
		};

		expectVfs('initial getcwd length', vfs.getcwd(vmem, 0x100, 64), 1);
		if (vmem[0x100] !== 0x2f) fail('ImageFs initial cwd is not "/"');
		expectVfs('initial umask', vfs.umask(0o022), 0o022);
		vput(0x200, '/tmp/d');
		expectVfs('mkdir(/tmp/d, 0777) with umask 022', vfs.mkdir(vmem, -100, 0x200, 5, 0o777), 0);
		expectVfs('mkdir mode masked', vfs.nodes.get('/tmp/d').mode, 0o755);
		expectVfs('chdir(/tmp/d)', vfs.chdir(vmem, -100, 0x200, 5), 0);
		expectVfs('cwd after chdir', vfs.cwd, '/tmp/d');
		vput(0x240, 'a');
		const vfd = vfs.open(vmem, -100, 0x240, 1, 0x42, 0o666); // O_CREAT|O_RDWR
		if (vfd < 3) fail(`ImageFs open(O_CREAT) returned ${vfd}`);
		expectVfs('open(O_CREAT) mode masked', vfs.nodes.get('/tmp/d/a').mode, 0o644);
		vput(0x280, 'hi');
		expectVfs('write(a)', vfs.write(vmem, vfd, 0x280, 2), 2);
		expectVfs('pread64(a, 0)', vfs.pread64(vmem, vfd, 0x2c0, 2, 0), 2);
		if (vmem[0x2c0] !== 0x68 || vmem[0x2c1] !== 0x69) fail('ImageFs pread64 bytes != "hi"');
		ok('ImageFs pread64 bytes', 'hi');
		expectVfs('pread64 past EOF', vfs.pread64(vmem, vfd, 0x2c0, 2, 99), 0);

		vmem.fill(0xaa, 0x300, 0x300 + 264);
		expectVfs('statx(relative a)', vfs.statx(vmem, -100, 0x240, 1, 0, 0x7ff, 0x300), 0);
		const vdv = new DataView(vmem.buffer);
		expectVfs('statx stx_mask', vdv.getUint32(0x300, true), 0x7ff);
		expectVfs('statx stx_blksize', vdv.getUint32(0x304, true), 4096);
		expectVfs('statx stx_mode', vdv.getUint16(0x31c, true), 0o100644);
		expectVfs('statx stx_size', Number(vdv.getBigInt64(0x328, true)), 2);
		if (vmem[0x300 + 256] !== 0xaa) fail('ImageFs statx wrote past 256 bytes');

		vput(0x500, '/tmp');
		vmem.fill(0xaa, 0x540, 0x540 + 128);
		expectVfs('statfs(/tmp)', vfs.statfs(vmem, 0x500, 4, 0x540), 0);
		expectVfs('statfs f_bsize', Number(vdv.getBigInt64(0x548, true)), 4096);
		if (vdv.getBigInt64(0x550, true) <= 0n) fail('ImageFs statfs f_blocks must be nonzero');
		if (vdv.getBigInt64(0x558, true) <= 0n) fail('ImageFs statfs f_bfree must be nonzero');
		ok('ImageFs statfs sane block counts', `${vdv.getBigInt64(0x550, true)}/${vdv.getBigInt64(0x558, true)}`);
		if (vmem[0x540 + 120] !== 0xaa) fail('ImageFs statfs wrote past 120 bytes');

		vput(0x380, 'b');
		expectVfs('rename(a -> b)', vfs.rename(vmem, -100, 0x240, 1, -100, 0x380, 1, 0), 0);
		if (vfs.nodes.has('/tmp/d/a') || !vfs.nodes.has('/tmp/d/b')) fail('ImageFs rename did not move a -> b');
		expectVfs('rename missing same path ENOENT', vfs.rename(vmem, -100, 0x240, 1, -100, 0x240, 1, 0), -2);
		vput(0x700, '/tmp/d/sub');
		expectVfs('rename dir into own subtree EINVAL', vfs.rename(vmem, -100, 0x200, 6, -100, 0x700, 10, 0), -22);
		vput(0x3c0, 'b');
		vput(0x400, 'link');
		expectVfs('symlink(b, link)', vfs.symlink(vmem, 0x3c0, 1, -100, 0x400, 4), 0);
		expectVfs('readlinkat(link)', vfs.readlinkat(vmem, -100, 0x400, 4, 0x440, 16), 1);
		if (vmem[0x440] !== 0x62) fail('ImageFs readlinkat bytes != "b"');
		ok('ImageFs readlinkat bytes', 'b');
		expectVfs('lstat(link)', vfs.stat(vmem, -100, 0x400, 0x480, 0x100), 0);
		expectVfs('lstat(link) st_mode', vdv.getUint32(0x480 + 24, true) & 0o170000, 0o120000);
		expectVfs('chmod(b, 0600)', vfs.chmod(vmem, -100, 0x380, 1, 0o600), 0);
		expectVfs('chmod mode stored', vfs.nodes.get('/tmp/d/b').mode, 0o600);

		expectVfs('unlink(link)', vfs.unlink(vmem, -100, 0x400, 4, 0), 0);
		expectVfs('unlink(b)', vfs.unlink(vmem, -100, 0x380, 1, 0), 0);
		expectVfs('stat(b) after unlink', vfs.stat(vmem, -100, 0x380, 0x480, 0), -2);
		expectVfs('rmdir(/tmp/d)', vfs.unlink(vmem, -100, 0x200, 5, 0x200), 0);

		/* Writes outside the manifest's writable tmpfs stay -EROFS. */
		vput(0x600, '/bin/busybox');
		vput(0x640, '/tmp/copy');
		expectVfs('unlink(/bin/busybox) EROFS', vfs.unlink(vmem, -100, 0x600, 12, 0), -30);
		expectVfs('chmod(/bin/busybox) EROFS', vfs.chmod(vmem, -100, 0x600, 12, 0o777), -30);
		expectVfs('rename(/bin/busybox) EROFS', vfs.rename(vmem, -100, 0x600, 12, -100, 0x640, 9, 0), -30);

		/* fchdir from an O_DIRECTORY fd is real cwd state. */
		vput(0x680, '/tmp');
		const dirfd = vfs.open(vmem, -100, 0x680, 4, 0x10000, 0);
		if (dirfd < 3) fail(`ImageFs open(O_DIRECTORY) returned ${dirfd}`);
		vput(0x6c0, '/');
		expectVfs('chdir(/)', vfs.chdir(vmem, -100, 0x6c0, 1), 0);
		expectVfs('fchdir(dirfd)', vfs.fchdir(dirfd), 0);
		expectVfs('cwd after fchdir', vfs.cwd, '/tmp');
		ok('ImageFs cwd/umask/statfs/statx', 'direct VFS assertions');
	}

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

	/* setsockopt(54): x64 fd/level/optname/optval/optlen (optlen is a value). */
	const SETOPT_TV = SCRATCH + 920;
	const tv = new DataView(kernelMem().buffer);
	writeU32(OPTVAL_PTR, 1);
	state.setsockoptCalls.length = 0;
	expectInt(
		'setsockopt(fd=7, IPPROTO_TCP, TCP_NODELAY, &one, 4)',
		call(54, 7, 6, 1, OPTVAL_PTR, 4),
		0
	);
	expectSetSockoptCall('setsockopt(54) -> c6_wasm_setsockopt', [
		7,
		6,
		1,
		OPTVAL_PTR,
		4,
	]);
	expectInt(
		'setsockopt(fd=7, SOL_SOCKET, SO_KEEPALIVE, &one, 4)',
		call(54, 7, 1, 9, OPTVAL_PTR, 4),
		0
	);
	expectSetSockoptCall('SO_KEEPALIVE -> c6_wasm_setsockopt', [
		7,
		1,
		9,
		OPTVAL_PTR,
		4,
	]);
	tv.setBigInt64(SETOPT_TV, 120n, true);
	tv.setBigInt64(SETOPT_TV + 8, 0n, true);
	expectInt(
		'setsockopt(fd=7, SOL_SOCKET, SO_RCVTIMEO, timeval(120s), 16)',
		call(54, 7, 1, 20, SETOPT_TV, 16),
		0
	);
	expectSetSockoptCall('SO_RCVTIMEO -> c6_wasm_setsockopt', [
		7,
		1,
		20,
		SETOPT_TV,
		16,
	]);
	expectInt(
		'setsockopt(fd=7, SOL_SOCKET, SO_SNDTIMEO, timeval(120s), 16)',
		call(54, 7, 1, 21, SETOPT_TV, 16),
		0
	);
	expectSetSockoptCall('SO_SNDTIMEO -> c6_wasm_setsockopt', [
		7,
		1,
		21,
		SETOPT_TV,
		16,
	]);

	/* Unsupported / malformed setsockopt: honest errno, no host call. */
	let sockoptCallsBefore = state.setsockoptCalls.length;
	expectInt(
		'setsockopt(unknown level=999)',
		call(54, 7, 999, 1, OPTVAL_PTR, 4),
		-E.ENOPROTOOPT
	);
	expectInt(
		'setsockopt(SOL_SOCKET, unknown optname=99)',
		call(54, 7, 1, 99, OPTVAL_PTR, 4),
		-E.ENOPROTOOPT
	);
	if (state.setsockoptCalls.length !== sockoptCallsBefore) {
		fail('unsupported setsockopt must not reach the host channel');
	}
	expectInt(
		'setsockopt(TCP_NODELAY, optlen=2)',
		call(54, 7, 6, 1, OPTVAL_PTR, 2),
		-E.EINVAL
	);
	expectInt(
		'setsockopt(TCP_NODELAY, bad optval ptr)',
		call(54, 7, 6, 1, 0xfffffff0, 4),
		-E.EFAULT
	);
	expectInt(
		'setsockopt(dead fd=77, TCP_NODELAY)',
		call(54, 77, 6, 1, OPTVAL_PTR, 4),
		-E.EBADF
	);
	tv.setBigInt64(SETOPT_TV + 8, 2000000n, true);
	expectInt(
		'setsockopt(SO_RCVTIMEO, tv_usec=2000000)',
		call(54, 7, 1, 20, SETOPT_TV, 16),
		-E.EINVAL
	);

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

	/* ---- 8b. signal entry points are real now (full coverage lives in
	 * check-signals.mjs; this keeps the canonical-entry gate count intact
	 * while asserting 13/14 no longer fall into the reject table). ------ */
	expectInt('rt_sigaction(13) reachable', call(13, 10, 0, 0, 8), 0);
	expectInt('rt_sigprocmask(14) reachable', call(14, 2, 0, 0, 8), 0);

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
