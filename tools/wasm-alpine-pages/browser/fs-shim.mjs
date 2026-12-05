/*
 * Browser node:fs shim for the wasm-alpine TTY page.
 *
 * tools/wasm-linux/linux-host.mjs and tools/wasm-linux/vfs.mjs are written
 * against node:fs.  In the browser this module replaces `node:fs` with an
 * in-memory memfs volume plus the guest's three standard fds:
 *
 *   fd 0 (stdin):  a real blocking terminal read (tty-state.mjs): the Worker
 *                  waits for page keyboard bytes and returns EOF only after the
 *                  page closes the input;
 *   fd 1 / fd 2:   bytes the guest actually write(2)s are pushed into the
 *                  shared output ring (flow-controlled by the page);
 *   every other fd: delegated to memfs.
 *
 * memfs allocates its own fds from 0x7fffffff downwards, so they can never
 * collide with 0/1/2 and no fd translation table is needed here.
 *
 * The default export must stay shaped like node's `fs` module because
 * linux-host/vfs use fs.openSync, fs.statSync, fs.realpathSync, ...; the stdio
 * overrides are spread on top of memfs.
 */
import memfsPkg from 'memfs';
import {
	ttyInputAvailable,
	ttyPublishBudgetEdges,
	ttyRead,
	ttyTakeKillRequest,
	ttyTakePendingInterrupt,
	ttyWrite,
} from './tty-state.mjs';

const memfs = memfsPkg.fs ?? memfsPkg;

/*
 * Sandbox containment witness for the guest root.
 *
 * Vfs._insideRoot() accepts `realPath === root ||
 * realPath.startsWith(root + path.sep)`.  With root "/" that prefix is "//",
 * which no real absolute path starts with, so every guest open would be
 * rejected with EACCES (hidden inside execve as ENOENT).  This memfs volume is
 * mounted at "/", i.e. the whole volume *is* the guest root, so reporting "/"
 * as the containment witness is exact here.  The host only uses realpath for
 * that sandbox check (vfs.mjs:442/462); file data still goes through the real
 * memfs path returned by Vfs.resolve().
 *
 * entry-worker sets the guest root before calling runWasm(); for any
 * non-"/" root the unmodified memfs realpath is used.
 */
let guestRoot = null;
const memfsRealpathSync = memfs.realpathSync;

export function __setGuestRoot(root) {
	guestRoot = typeof root === 'string' ? root : null;
}

export function realpathSync(file, options) {
	const real = memfsRealpathSync(file, options);
	if (guestRoot === '/') return '/';
	return real;
}

function fsError(code, message) {
	const error = new Error(code + ': ' + message);
	error.code = code;
	return error;
}

function asView(data, offset, length) {
	if (typeof data === 'string') return new TextEncoder().encode(data);
	if (ArrayBuffer.isView(data)) {
		const start = offset === undefined || offset === null ? 0 : offset | 0;
		const count =
			length === undefined || length === null ? data.byteLength - start : length | 0;
		if (start < 0 || count < 0 || start + count > data.byteLength) {
			throw fsError('EINVAL', 'writeSync buffer range');
		}
		return data.subarray(start, start + count);
	}
	throw fsError('EINVAL', 'writeSync expects a string or an ArrayBuffer view');
}

/* fstat(0/1/2) shape: character devices, exactly what a terminal fd is. */
function stdStats(bigint) {
	const num = (value) => (bigint ? BigInt(value) : Number(value));
	return {
		dev: num(0),
		ino: num(0),
		mode: num(0o20620), // S_IFCHR | 0620 (crw--w----)
		nlink: num(1),
		uid: num(0),
		gid: num(0),
		rdev: num(0),
		size: num(0),
		blksize: num(4096),
		blocks: num(0),
		atimeMs: 0,
		mtimeMs: 0,
		ctimeMs: 0,
		birthtimeMs: 0,
		atimeNs: 0n,
		mtimeNs: 0n,
		ctimeNs: 0n,
		birthtimeNs: 0n,
		atime: new Date(0),
		mtime: new Date(0),
		ctime: new Date(0),
		birthtime: new Date(0),
		isFile: () => false,
		isDirectory: () => false,
		isBlockDevice: () => false,
		isCharacterDevice: () => true,
		isSymbolicLink: () => false,
		isFIFO: () => false,
		isSocket: () => false,
	};
}

export function writeSync(fd, data, offset, length, position) {
	fd = fd | 0;
	if (fd === 1 || fd === 2) {
		const view = asView(data, offset, length);
		return ttyWrite(view);
	}
	if (fd === 0) throw fsError('EBADF', 'write on stdin');
	return memfs.writeSync(fd, data, offset, length, position);
}

export function readSync(fd, buffer, offset, length, position) {
	fd = fd | 0;
	if (fd === 0) {
		// Real blocking read: the guest only gets bytes the page typed, and
		// EOF only after the page said so.
		return ttyRead(buffer, offset, length);
	}
	if (fd === 1 || fd === 2) throw fsError('EBADF', 'read on stdout/stderr');
	return memfs.readSync(fd, buffer, offset, length, position);
}

/*
 * Poll/ppoll readiness for the SAB-backed terminal.  `linux-host` calls this
 * only when it exists; returning null would mean "unknown" and is reserved
 * for stdin states the shim cannot inspect.  fd 0 is the input ring, so the
 * number of unread bytes is exact.
 */
export function fdAvailableBytesSync(fd) {
	fd = fd | 0;
	if (fd === 0) return ttyInputAvailable();
	return null;
}

/*
 * Consume a pending terminal VINTR (0x03) without waiting for a guest read.
 * linux-host calls this at a syscall boundary so a foreground process that
 * never reads stdin (ping loops on its ICMP socket) still receives SIGINT.
 * Returns true only when an interrupt byte was really taken.
 */
export function takePendingInterruptSync() {
	return ttyTakePendingInterrupt();
}

/*
 * Loop-back-edge budget hooks (H1).  linux-host calls these from env.__budget,
 * the import that tools/wasm-browser/instrument-budget.mjs splices in after
 * every `loop` opcode:
 *
 *   takeBudgetKill()      - the page asked for this process to die; consumes
 *                           the request so exactly one process is killed;
 *   publishBudgetEdges(n) - honest back-edge total for the page's HUD, and the
 *                           only liveness evidence that escapes a wedged
 *                           Worker (no messages can be posted from there).
 *
 * Both are optional from the host's point of view (node:fs has neither), which
 * is what keeps the Node CLI working without a page.
 */
export function takeBudgetKill() {
	return ttyTakeKillRequest();
}

export function publishBudgetEdges(edges) {
	ttyPublishBudgetEdges(edges);
}

/* ---- install point (a): the guest just wrote a file --------------------- */

/*
 * `apk add` unpacks a package by opening each member for write, writing its
 * bytes and closing it — through Vfs.write(), i.e. through these three calls.
 * That makes "the guest installed a `*.wasm` app" observable exactly at the
 * moment it becomes one, before any execve can see it.
 *
 * The hook is registered by installer.mjs and is deliberately dumb here: this
 * shim only reports `(path, bytes)` for files that were *written* and closed
 * (or renamed into place). Deciding whether the bytes are a wasm module, and
 * instrumenting them once, happens there.
 */
let fileInstalledHook = null;
let fileRenamedHook = null;

export function __setFileInstalledHook(hook) {
	fileInstalledHook = typeof hook === 'function' ? hook : null;
}

export function __setFileRenamedHook(hook) {
	fileRenamedHook = typeof hook === 'function' ? hook : null;
}

/* Host fds opened for writing, mapped to their memfs path.  Only these can turn
 * into an installed app; every other close is untouched (the check on close is
 * one Set lookup). */
const writeFds = new Map();

const C = memfsPkg.constants ?? memfs.constants ?? {};
const WRITE_BITS = (C.O_WRONLY || 1) | (C.O_RDWR || 2) | (C.O_CREAT || 64) |
	(C.O_TRUNC || 512) | (C.O_APPEND || 1024);

function opensForWrite(flags) {
	if (typeof flags === 'number') return (flags & WRITE_BITS) !== 0;
	if (typeof flags === 'string') return /[wa+]/.test(flags);
	return false;
}

function reportWritten(path) {
	if (!fileInstalledHook || typeof path !== 'string' || !path.startsWith('/')) return;
	let bytes;
	try {
		bytes = memfs.readFileSync(path);
	} catch {
		return; // removed again before we looked
	}
	try {
		fileInstalledHook(path, new Uint8Array(bytes));
	} catch {
		/* An install hook failure must never break the guest's close(2). */
	}
}

export function openSync(file, flags, mode) {
	const fd = memfs.openSync(file, flags, mode);
	if (opensForWrite(flags) && typeof file === 'string') writeFds.set(fd, file);
	return fd;
}

export function renameSync(from, to) {
	memfs.renameSync(from, to);
	if (fileRenamedHook) {
		try {
			fileRenamedHook(String(from), String(to));
		} catch { /* same rule as above */ }
	}
	/* A write fd that was renamed keeps writing to the new path. */
	for (const [fd, path] of writeFds) {
		if (path === from) writeFds.set(fd, to);
	}
}

export function closeSync(fd) {
	fd = fd | 0;
	if (fd >= 0 && fd <= 2) return; // stdio is owned by the page, not memfs
	const written = writeFds.get(fd);
	if (written !== undefined) writeFds.delete(fd);
	const result = memfs.closeSync(fd);
	if (written !== undefined) reportWritten(written);
	return result;
}

export function fstatSync(fd, options) {
	fd = fd | 0;
	if (fd >= 0 && fd <= 2) return stdStats(!!(options && options.bigint));
	return memfs.fstatSync(fd, options);
}

export function fsyncSync(fd) {
	fd = fd | 0;
	if (fd >= 0 && fd <= 2) return 0;
	return memfs.fsyncSync(fd);
}

export function ftruncateSync(fd, len) {
	fd = fd | 0;
	if (fd >= 0 && fd <= 2) throw fsError('EINVAL', 'ftruncate on stdio');
	return memfs.ftruncateSync(fd, len);
}

export function lstatSync(file, options) {
	return memfs.lstatSync(file, options);
}

export function readlinkSync(file, options) {
	return memfs.readlinkSync(file, options);
}

const fs = {
	...memfs,
	constants: memfsPkg.constants ?? memfs.constants,
	readSync,
	writeSync,
	openSync,
	closeSync,
	renameSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	fdAvailableBytesSync,
	takePendingInterruptSync,
	takeBudgetKill,
	publishBudgetEdges,
	realpathSync,
	__setFileInstalledHook,
	__setFileRenamedHook,
};

export default fs;
