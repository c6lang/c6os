/*
 * fake-opfs.mjs — a StorageManager whose "OPFS" is a directory on disk.
 *
 * `web/rootfs-cache.mjs` and `web/agent-cache.mjs` reach the origin private
 * file system only through `navigator.storage.getDirectory()`, so a Node test
 * can install a real caching origin without a browser: this module answers
 * that one call with File System Access-shaped handles backed by
 * `fs` (a temp directory), which is what `check-single-file-boot-node.mjs`
 * needs to prove that the SECOND boot of the page makes no container request
 * at all.
 *
 * Only the surface the caches use is modelled (measured from the call sites):
 *
 *   storage.getDirectory()
 *   root.getDirectoryHandle(name[, { create }])
 *   dir.getFileHandle(name[, { create }])
 *   dir.removeEntry(name)
 *   dir.keys()                       async iterator
 *   handle.getFile() -> { size, arrayBuffer(), text() }
 *   handle.createWritable() -> { write(chunk), close() }
 *
 * A missing file or directory rejects with a NotFoundError, exactly as the
 * real API does -- the caches branch on it.
 */
import fs from 'node:fs';
import path from 'node:path';

const encoder = new TextEncoder();

function notFound(name) {
	const err = new Error('NotFoundError: ' + name);
	err.name = 'NotFoundError';
	return err;
}

/* One of the file's chunks, as bytes.  Chromium's writable accepts strings,
 * ArrayBuffers and views; the caches only ever write the latter two. */
function asBytes(chunk) {
	if (typeof chunk === 'string') return encoder.encode(chunk);
	if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	throw new Error('fake OPFS write cannot accept this chunk');
}

class FakeFile {
	constructor(file) {
		this.file = file;
	}
	get size() {
		return fs.statSync(this.file).size;
	}
	async arrayBuffer() {
		const bytes = fs.readFileSync(this.file);
		return bytes.buffer.slice(bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength);
	}
	async text() {
		return fs.readFileSync(this.file, 'utf8');
	}
}

class FakeWritable {
	constructor(file) {
		this.file = file;
		this.parts = [];
	}
	async write(chunk) {
		this.parts.push(Buffer.from(asBytes(chunk)));
	}
	async close() {
		fs.writeFileSync(this.file,
			Buffer.concat(this.parts.map((part) => Buffer.from(part))));
	}
}

class FakeHandle {
	constructor(file) {
		this.file = file;
	}
	async getFile() {
		if (!fs.existsSync(this.file)) throw notFound(path.basename(this.file));
		return new FakeFile(this.file);
	}
	async createWritable() {
		return new FakeWritable(this.file);
	}
}

class FakeDir {
	constructor(dir) {
		this.dir = dir;
	}
	async getFileHandle(name, options = {}) {
		const file = path.join(this.dir, String(name));
		if (!fs.existsSync(file)) {
			if (!options || options.create !== true) throw notFound(String(name));
			fs.writeFileSync(file, Buffer.alloc(0));
		}
		return new FakeHandle(file);
	}
	async removeEntry(name) {
		const file = path.join(this.dir, String(name));
		if (!fs.existsSync(file)) throw notFound(String(name));
		fs.rmSync(file, { recursive: true, force: true });
	}
	async *keys() {
		for (const name of fs.readdirSync(this.dir).sort()) yield name;
	}
}

class FakeRoot {
	constructor(dir) {
		this.dir = dir;
	}
	async getDirectoryHandle(name, options = {}) {
		const dir = path.join(this.dir, String(name));
		if (!fs.existsSync(dir)) {
			if (!options || options.create !== true) throw notFound(String(name));
			fs.mkdirSync(dir, { recursive: true });
		}
		return new FakeDir(dir);
	}
}

/**
 * Install a disk-backed `navigator.storage` on `globalThis`.
 *
 * @param {string} dir  an existing, empty directory (a temp one)
 * @returns {{dir:string, bytes:() => number, reset:() => void}}
 *   `bytes()` is how much the caches have written so far (0 until the first
 *   publish), and `reset()` empties the directory again (a cold origin).
 */
export function installFakeOpfs(dir) {
	fs.mkdirSync(dir, { recursive: true });
	const root = new FakeRoot(dir);
	const storage = { getDirectory: async () => root };
	Object.defineProperty(globalThis, 'navigator',
		{ value: { storage }, configurable: true, writable: true });
	const bytes = () => {
		let total = 0;
		const walk = (at) => {
			for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
				const full = path.join(at, entry.name);
				if (entry.isDirectory()) walk(full);
				else total += fs.statSync(full).size;
			}
		};
		walk(dir);
		return total;
	};
	const reset = () => {
		for (const name of fs.readdirSync(dir)) {
			fs.rmSync(path.join(dir, name), { recursive: true, force: true });
		}
	};
	return { dir, bytes, reset };
}