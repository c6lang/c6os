/*
 * Browser node:fs shim for the wasm-alpine-pages spike.
 *
 * tools/wasm-linux/linux-host.mjs and tools/wasm-linux/vfs.mjs are written
 * against node:fs.  In the browser this module replaces `node:fs` with an
 * in-memory memfs volume plus the guest's three standard fds:
 *
 *   - fd 0 (stdin):  real EOF (readSync returns 0);
 *   - fd 1 / fd 2:   bytes a guest write() actually asks the host to write
 *                    are captured; nothing is invented;
 *   - every other fd: delegated to memfs.
 *
 * memfs allocates its own fds from 0x7fffffff downwards, so they can never
 * collide with 0/1/2 and no fd translation table is needed here.
 *
 * The capture helpers are exported separately because the default export must
 * stay shaped like node's `fs` module (linux-host/vfs use `fs.openSync`, ...).
 */
import memfsPkg from 'memfs';

const memfs = memfsPkg.fs ?? memfsPkg;

const MAX_CAPTURE_BYTES = 1024 * 1024;
const guestOut = { chunks: [], bytes: 0, dropped: 0 };
const guestErr = { chunks: [], bytes: 0, dropped: 0 };

function capture(sink, view) {
	if (sink.bytes + view.byteLength > MAX_CAPTURE_BYTES) {
		sink.dropped += view.byteLength;
		return;
	}
	const copy = new Uint8Array(view.byteLength);
	copy.set(view);
	sink.chunks.push(copy);
	sink.bytes += copy.byteLength;
}

function decode(sink) {
	const merged = new Uint8Array(sink.bytes);
	let offset = 0;
	for (const chunk of sink.chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

export function __spikeReset() {
	guestOut.chunks.length = 0;
	guestOut.bytes = 0;
	guestOut.dropped = 0;
	guestErr.chunks.length = 0;
	guestErr.bytes = 0;
	guestErr.dropped = 0;
}

export function __spikeGuestStdout() {
	return decode(guestOut);
}

export function __spikeGuestStderr() {
	return decode(guestErr);
}

export function __spikeGuestStdoutBytes() {
	return guestOut.bytes;
}

export function __spikeGuestStderrBytes() {
	return guestErr.bytes;
}

export function __spikeGuestDroppedBytes() {
	return guestOut.dropped + guestErr.dropped;
}

function fsError(code, message) {
	const error = new Error(code + ': ' + message);
	error.code = code;
	return error;
}

/* fstat(0/1/2) shape: character devices, like a real terminal-less stdio. */
function stdStats(bigint) {
	const num = (value) => (bigint ? BigInt(value) : Number(value));
	return {
		dev: num(0),
		ino: num(0),
		mode: num(0o20666),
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
		let view;
		if (typeof data === 'string') {
			view = new TextEncoder().encode(data);
		} else if (ArrayBuffer.isView(data)) {
			const start = offset === undefined || offset === null ? 0 : offset | 0;
			const count =
				length === undefined || length === null ? data.byteLength - start : length | 0;
			view = data.subarray(start, start + count);
		} else {
			throw fsError('EINVAL', 'writeSync expects a string or an ArrayBuffer view');
		}
		capture(fd === 1 ? guestOut : guestErr, view);
		return view.byteLength;
	}
	if (fd === 0) throw fsError('EBADF', 'write on stdin');
	return memfs.writeSync(fd, data, offset, length, position);
}

export function readSync(fd, buffer, offset, length, position) {
	fd = fd | 0;
	if (fd === 0) return 0; // honest EOF: the spike provides no guest input
	if (fd === 1 || fd === 2) throw fsError('EBADF', 'read on stdout/stderr');
	return memfs.readSync(fd, buffer, offset, length, position);
}

export function closeSync(fd) {
	fd = fd | 0;
	if (fd >= 0 && fd <= 2) return; // stdio is owned by the page, not memfs
	return memfs.closeSync(fd);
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

const fs = {
	...memfs,
	constants: memfsPkg.constants ?? memfs.constants,
	readSync,
	writeSync,
	closeSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
};

export default fs;
