/*
 * hostdir-mock-handle.mjs — a `FileSystemDirectoryHandle`-shaped test double
 * backed by a real directory on disk (used by check-hostdir-node.mjs).
 *
 * The point of the mock is not convenience but *fidelity to the browser API
 * surface the executor actually uses*:
 *
 *   getFileHandle(name, {create}) / getDirectoryHandle(name, {create})
 *   removeEntry(name, {recursive}) / values() / kind / name
 *   fileHandle.getFile() -> File-like { size, lastModified, slice(), stream() }
 *   fileHandle.createWritable({keepExistingData}) ->
 *       writable { write({type:'write', position, data}), truncate(size),
 *                  close(), abort() }
 *   fileHandle.move(parent, name)          (omitted in the "no move" case)
 *
 * The writable mirrors the important browser behaviour: writes go to a *swap*
 * buffer and only `close()` commits them to the real file, so `getFile()`
 * keeps returning the committed contents while a writer is open.  That is
 * exactly what the executor's base-file + overlay logic has to handle; a mock
 * that wrote through immediately would hide the bug.
 *
 * Errors are real DOMExceptions (NotFoundError, TypeMismatchError,
 * InvalidModificationError, ...), so domErrorToErrno() is exercised too.
 */
import fs from 'node:fs';
import path from 'node:path';

const enc = new TextEncoder();

/** A File-like snapshot of one real file, reading only the requested range. */
class MockFile {
	constructor(abs) {
		this.abs = abs;
		this.name = path.basename(abs);
	}

	get size() { return fs.statSync(this.abs).size; }

	get lastModified() { return fs.statSync(this.abs).mtimeMs; }

	get type() { return ''; }

	slice(start = 0, end = undefined) {
		const st = fs.statSync(this.abs);
		const from = Math.max(0, Math.min(st.size, start | 0));
		const to = end === undefined ? st.size : Math.max(from, Math.min(st.size, end | 0));
		return {
			size: to - from,
			arrayBuffer: async () => {
				const buf = Buffer.alloc(to - from);
				const fd = fs.openSync(this.abs, 'r');
				try {
					let off = 0;
					while (off < buf.length) {
						const n = fs.readSync(fd, buf, off, buf.length - off, from + off);
						if (n <= 0) break;
						off += n;
					}
					return buf.buffer.slice(buf.byteOffset, buf.byteOffset + off);
				} finally {
					fs.closeSync(fd);
				}
			},
			text: async () => fs.readFileSync(this.abs, 'utf8').slice(from, to),
		};
	}

	async arrayBuffer() { return this.slice(0).arrayBuffer(); }

	async text() { return fs.readFileSync(this.abs, 'utf8'); }

	stream() { return new Blob([fs.readFileSync(this.abs)]).stream(); }
}

/**
 * The swap-file writable: keepExistingData copies the current contents into an
 * in-memory buffer, writes/truncate edit that buffer, close() commits it.
 */
class MockWritable {
	constructor(abs, keepExistingData) {
		this.abs = abs;
		const existing = keepExistingData && fs.existsSync(abs) ? fs.readFileSync(abs) : null;
		this.size = existing ? existing.length : 0;
		/* Capacity doubles instead of tracking every write: a real browser
		 * does not copy the whole file on each 256 KiB write, and an O(n^2)
		 * mock would turn the 64 MiB throughput test into a mock benchmark. */
		this.swap = new Uint8Array(existing ? Math.max(4096, this.size * 2) : 4096);
		if (existing) this.swap.set(existing);
		this.closed = false;
		this.commits = 0;
	}

	_grow(size) {
		if (size > this.size) this.size = size;
		if (size <= this.swap.length) return;
		let cap = Math.max(4096, this.swap.length);
		while (cap < size) cap *= 2;
		const next = new Uint8Array(cap);
		next.set(this.swap);
		this.swap = next;
	}

	async write(chunk) {
		if (this.closed) throw new DOMException('stream is closed', 'InvalidStateError');
		const type = (chunk && chunk.type) || 'write';
		if (type === 'truncate') {
			await this.truncate(chunk.size | 0);
			return;
		}
		if (type !== 'write') throw new DOMException('unsupported write type ' + type, 'NotSupportedError');
		const data = chunk.data instanceof Uint8Array
			? chunk.data
			: (chunk.data instanceof ArrayBuffer
				? new Uint8Array(chunk.data)
				: enc.encode(String(chunk.data == null ? '' : chunk.data)));
		const pos = chunk.position == null ? this.swap.length : Math.max(0, chunk.position | 0);
		this._grow(pos + data.length);
		this.swap.set(data, pos);
	}

	async truncate(size) {
		if (this.closed) throw new DOMException('stream is closed', 'InvalidStateError');
		const want = Math.max(0, size | 0);
		this._grow(want);
		/* Shrinking zero-fills nothing; growing leaves the gap zeroed because
		 * the capacity buffer is already zero and `size` is what counts. */
		this.size = want;
		if (want < this.swap.length) this.swap.fill(0, want);
	}

	async seek() {
		/* The executor only uses explicit positions; a seek is a no-op here. */
	}

	async close() {
		if (this.closed) return;
		this.closed = true;
		fs.writeFileSync(this.abs, this.swap.subarray(0, this.size));
		this.commits += 1;
	}

	async abort() { this.closed = true; }
}

/** Handler for one real file.  `move` is only installed when the test allows it. */
class MockFileHandle {
	constructor(owner, abs) {
		this.owner = owner;
		this.abs = abs;
		this.name = path.basename(abs);
		this.kind = 'file';
		if (owner.withMove) {
			this.move = async (destDir, newName) => {
				const target = path.join(destDir.abs, String(newName));
				if (fs.existsSync(target)) {
					throw new DOMException('destination exists', 'InvalidModificationError');
				}
				fs.renameSync(this.abs, target);
				this.abs = target;
				this.name = path.basename(target);
			};
		}
	}

	async getFile() {
		if (!fs.existsSync(this.abs) || fs.statSync(this.abs).isDirectory()) {
			throw new DOMException(this.name, 'NotFoundError');
		}
		return new MockFile(this.abs);
	}

	async createWritable(options = {}) {
		return new MockWritable(this.abs, options.keepExistingData === true);
	}

	async isSameEntry(other) { return !!other && other.abs === this.abs; }

	async queryPermission() { return 'granted'; }
}

/** Directory half of the mock; child handles share the same owner flags. */
class MockDirHandle {
	constructor(owner, abs) {
		this.owner = owner;
		this.abs = abs;
		this.name = path.basename(abs) || abs;
		this.kind = 'directory';
	}

	_child(abs, isDir) {
		return isDir ? new MockDirHandle(this.owner, abs) : new MockFileHandle(this.owner, abs);
	}

	async getFileHandle(name, options = {}) {
		const target = path.join(this.abs, String(name));
		if (fs.existsSync(target)) {
			if (fs.statSync(target).isDirectory()) {
				throw new DOMException(String(name), 'TypeMismatchError');
			}
			return new MockFileHandle(this.owner, target);
		}
		if (options.create !== true) throw new DOMException(String(name), 'NotFoundError');
		fs.writeFileSync(target, '');
		return new MockFileHandle(this.owner, target);
	}

	async getDirectoryHandle(name, options = {}) {
		const target = path.join(this.abs, String(name));
		if (fs.existsSync(target)) {
			if (!fs.statSync(target).isDirectory()) {
				throw new DOMException(String(name), 'TypeMismatchError');
			}
			return new MockDirHandle(this.owner, target);
		}
		if (options.create !== true) throw new DOMException(String(name), 'NotFoundError');
		fs.mkdirSync(target);
		return new MockDirHandle(this.owner, target);
	}

	async removeEntry(name, options = {}) {
		const target = path.join(this.abs, String(name));
		if (!fs.existsSync(target)) throw new DOMException(String(name), 'NotFoundError');
		const st = fs.statSync(target);
		if (!st.isDirectory()) {
			fs.unlinkSync(target);
			return;
		}
		if (options.recursive === true) {
			fs.rmSync(target, { recursive: true, force: true });
			return;
		}
		if (fs.readdirSync(target).length > 0) {
			throw new DOMException(String(name), 'InvalidModificationError');
		}
		fs.rmdirSync(target);
	}

	async *values() {
		for (const entry of fs.readdirSync(this.abs, { withFileTypes: true })) {
			yield this._child(path.join(this.abs, entry.name), entry.isDirectory());
		}
	}

	async *entries() {
		for await (const handle of this.values()) yield [handle.name, handle];
	}

	async *keys() {
		for await (const handle of this.values()) yield handle.name;
	}

	async resolve() { return null; }

	async isSameEntry(other) { return !!other && other.abs === this.abs; }

	async queryPermission() { return 'granted'; }
}

/**
 * Root handle for a real directory.
 *
 * @param {string} root absolute path of an existing directory under /tmp
 * @param {{withMove?: boolean}} [options] `withMove:false` models a browser
 *        without FileSystemHandle.move(), to exercise the streaming
 *        copy+delete rename fallback.
 */
export function createMockDirectoryHandle(root, { withMove = true } = {}) {
	const owner = { withMove: withMove !== false };
	const st = fs.statSync(root);
	if (!st.isDirectory()) throw new Error('mock handle root is not a directory: ' + root);
	return new MockDirHandle(owner, root);
}

/** Same deterministic byte pattern the node test writes into /host/big.bin. */
export function deterministicBytes(size) {
	const out = new Uint8Array(size);
	let x = 0x12345678;
	for (let i = 0; i < size; i += 1) {
		x ^= (x << 13) >>> 0;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= (x << 5) >>> 0;
		x >>>= 0;
		out[i] = x & 0xff;
	}
	return out;
}
