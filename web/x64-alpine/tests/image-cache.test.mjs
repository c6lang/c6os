#!/usr/bin/env node
/*
 * image-cache.test.mjs — Node tests for the OPFS firmware cache
 * (web/image-cache.mjs) and the Worker-side start-message decision
 * (web/image-firmware.mjs `firmwareStartBytes`).
 *
 * No browser, no guest wasm, no network: the tests pass an in-memory fake
 * Origin Private File System (the subset image-cache.mjs uses) and plain
 * Uint8Arrays.  The fake deliberately models the real browser shape — a
 * StorageManager with ONLY `getDirectory()` (returning the OPFS root
 * FileSystemDirectoryHandle), and `getDirectoryHandle`/`getFileHandle`/
 * `removeEntry`/`keys` on directory handles — so a hidden dependency on the
 * wrong entry point fails here too.
 *
 * Run:
 *   node --test web/x64-alpine/tests/image-cache.test.mjs
 *
 * Covered:
 *   - put -> last roundtrip through the real OPFS entry point, container bytes
 *     byte-identical, key = SHA-256 of the compressed upload (or of the
 *     container for a raw upload);
 *   - a StorageManager that exposes only getDirectory() works, and a missing or
 *     rejecting getDirectory() makes every operation a safe null;
 *   - pruning to maxEntries (oldest files + rows deleted);
 *   - corrupt/garbage index and unknown index versions treated as incompatible
 *     (no throw; the cache is cleared and a later put recovers);
 *   - a missing container file prunes its row and last() returns null;
 *   - QuotaExceededError -> drop all but the new row, retry once; persistent
 *     quota returns null;
 *   - clear() removes every container file and the index;
 *   - version/format safety: rows whose firmware format or cacheVersion is
 *     wrong are pruned, index version mismatches clear the cache, a container
 *     that parses to a different format than its row is pruned, and an older
 *     valid row still restores after an incompatible newest row is evicted;
 *   - firmwareStartBytes: container flag -> raw (no DecompressionStream), gzip
 *     magic wins over a wrong flag, plain container -> raw.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	CACHE_VERSION,
	createImageCache,
} from '../web/image-cache.mjs';
import {
	FIRMWARE_FORMAT,
	FIRMWARE_MAGIC,
	firmwareStartBytes,
	serializeFirmwareContainer,
} from '../web/image-firmware.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

function sha256Hex(bytes) {
	return createHash('sha256').update(bytes).digest('hex');
}

function bytesOf(value) {
	if (value instanceof Uint8Array) return value.slice();
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
	}
	if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
	throw new Error('fake OPFS write expects an ArrayBuffer or typed array');
}

/* ------------------------------------------------------------------------- */
/* In-memory FileSystemDirectoryHandle subset.                                */
/* ------------------------------------------------------------------------- */

class FakeFile {
	constructor(bytes) {
		this.bytes = bytes;
	}
	get size() {
		return this.bytes.byteLength;
	}
	async arrayBuffer() {
		return this.bytes.slice().buffer;
	}
	async text() {
		return decoder.decode(this.bytes);
	}
}

class FakeFileHandle {
	constructor(dir, name) {
		this.dir = dir;
		this.name = name;
	}
	async getFile() {
		const bytes = this.dir.entries.get(this.name);
		if (!bytes) throw new DOMException('missing ' + this.name, 'NotFoundError');
		return new FakeFile(bytes);
	}
	async createWritable() {
		return new FakeWritable(this.dir, this.name);
	}
}

class FakeWritable {
	constructor(dir, name) {
		this.dir = dir;
		this.name = name;
		this.chunks = [];
		this.closed = false;
	}
	async write(chunk) {
		if (this.closed) throw new Error('write after close');
		this.chunks.push(bytesOf(chunk));
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		const storage = this.dir.storage;
		storage.writes += 1;
		if (storage.quotaFailures > 0) {
			storage.quotaFailures -= 1;
			throw new DOMException('quota exceeded', 'QuotaExceededError');
		}
		const total = this.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of this.chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		this.dir.entries.set(this.name, out);
	}
}

class FakeDir {
	constructor(storage) {
		this.storage = storage;
		this.entries = new Map();
		this.dirs = new Map();
	}
	async getDirectoryHandle(name, options = {}) {
		if (this.dirs.has(name)) return this.dirs.get(name);
		if (!options.create) throw new DOMException('no directory ' + name, 'NotFoundError');
		const dir = new FakeDir(this.storage);
		this.dirs.set(name, dir);
		return dir;
	}
	async getFileHandle(name, options = {}) {
		if (this.entries.has(name)) return new FakeFileHandle(this, name);
		if (!options.create) throw new DOMException('no file ' + name, 'NotFoundError');
		this.entries.set(name, new Uint8Array(0));
		return new FakeFileHandle(this, name);
	}
	async removeEntry(name) {
		if (this.entries.delete(name)) return;
		if (this.dirs.delete(name)) return;
		throw new DOMException('no entry ' + name, 'NotFoundError');
	}
	async *keys() {
		yield* this.entries.keys();
		yield* this.dirs.keys();
	}
}

/* Real StorageManager shape: getDirectory() is the ONLY method image-cache.mjs
 * may use here; getDirectoryHandle() exists on the returned root handle. */
class FakeStorage {
	constructor({ quotaFailures = 0 } = {}) {
		this.quotaFailures = quotaFailures;
		this.writes = 0;
		this.root = new FakeDir(this);
	}
	async getDirectory() {
		return this.root;
	}
}

async function cacheDir(storage, create = false) {
	const root = await storage.getDirectory();
	return root.getDirectoryHandle('c6os-images', create ? { create: true } : {});
}

async function writeRaw(dir, name, text) {
	const handle = await dir.getFileHandle(name, { create: true });
	const writable = await handle.createWritable();
	await writable.write(encoder.encode(text));
	await writable.close();
}

async function readText(dir, name) {
	return (await (await dir.getFileHandle(name)).getFile()).text();
}

async function readIndexJson(storage) {
	const dir = await cacheDir(storage);
	return JSON.parse(await readText(dir, 'index.json'));
}

async function writeIndexJson(storage, index) {
	const dir = await cacheDir(storage, true);
	await writeRaw(dir, 'index.json', JSON.stringify(index));
}

async function dirKeys(dir) {
	const names = [];
	for await (const name of dir.keys()) names.push(name);
	return names.sort();
}

/* A valid firmware container, so the cache roundtrip exercises realistic
 * bytes (the cache itself delegates format validation to the shared parser). */
function makeContainer(tag) {
	const payload = encoder.encode('payload:' + tag);
	const manifest = {
		format: FIRMWARE_FORMAT,
		blob: 'blob.bin',
		blobBytes: payload.byteLength,
		source: 'image-cache.test',
		writable: ['/tmp'],
		entries: [
			{ path: '/', kind: 'dir', mode: 0o755, mtimeMs: 0 },
			{ path: '/hello.txt', kind: 'file', mode: 0o644, mtimeMs: 0, offset: 0, bytes: payload.byteLength, size: payload.byteLength },
		],
	};
	const container = serializeFirmwareContainer(manifest, payload);
	assert.equal(String.fromCharCode(...container.subarray(0, 8)), FIRMWARE_MAGIC);
	return container;
}

const gzSource = (tag) => encoder.encode('fake-gzip-upload:' + tag);

/* ------------------------------------------------------------------------- */
/* Cache tests.                                                               */
/* ------------------------------------------------------------------------- */

test('put -> last roundtrip keeps the decompressed container byte-identical', async () => {
	const storage = new FakeStorage();
	/* The fake must match the browser: the StorageManager has no
	 * getDirectoryHandle; that lives on the root directory handle. */
	assert.equal(typeof storage.getDirectory, 'function');
	assert.equal(storage.getDirectoryHandle, undefined);
	const cache = createImageCache({ storage });
	const container = makeContainer('roundtrip');
	const sourceBytes = gzSource('roundtrip');

	const row = await cache.put({
		name: 'alpine.c6img.gz',
		sourceBytes,
		container,
		encoding: 'gzip',
		entries: 999,
		blobBytes: 999,
	});
	assert.ok(row, 'put returned null');
	assert.equal(row.key, sha256Hex(sourceBytes), 'key is not SHA-256(sourceBytes)');
	assert.equal(row.format, FIRMWARE_FORMAT);
	assert.equal(row.cacheVersion, CACHE_VERSION);
	assert.equal(row.entries, 2, 'row.entries must come from the parsed container');

	const hit = await cache.last();
	assert.ok(hit, 'last() returned null after put()');
	assert.equal(hit.key, row.key);
	assert.equal(hit.name, 'alpine.c6img.gz');
	assert.deepEqual(Array.from(hit.container), Array.from(container), 'container bytes changed');
	assert.equal(hit.meta.format, FIRMWARE_FORMAT);
	assert.equal(hit.meta.encoding, 'gzip');
	assert.equal(hit.meta.sourceBytes, sourceBytes.byteLength);
	assert.equal(hit.meta.containerBytes, container.byteLength);
	assert.equal(hit.meta.entries, 2);
	assert.ok(hit.meta.blobBytes > 0);

	/* The stored file is the DECOMPRESSED container, not the gzip upload. */
	const dir = await cacheDir(storage);
	assert.notEqual(container[0], 0x1f);
	const keys = await dirKeys(dir);
	assert.ok(keys.includes('img-' + row.key + '.c6img'));
	assert.ok(keys.includes('index.json'));
	assert.deepEqual(Array.from((await cache.get(row.key)).container), Array.from(container));

	const index = await readIndexJson(storage);
	assert.equal(index.version, CACHE_VERSION);
	assert.equal(index.entries[0].format, FIRMWARE_FORMAT);
	assert.equal(index.entries[0].cacheVersion, CACHE_VERSION);
	assert.equal(index.entries[0].containerBytes, container.byteLength);
});

test('cache works against a StorageManager that exposes only getDirectory()', async () => {
	const base = new FakeStorage();
	const storage = { getDirectory: () => base.getDirectory() };
	assert.equal(storage.getDirectoryHandle, undefined);
	const cache = createImageCache({ storage });
	const container = makeContainer('only-get-directory');

	const row = await cache.put({ name: 'only.c6img', container, encoding: 'raw' });
	assert.ok(row, 'put returned null against a getDirectory()-only StorageManager');
	const hit = await cache.last();
	assert.ok(hit, 'last() returned null against a getDirectory()-only StorageManager');
	assert.equal(hit.key, row.key);
	assert.deepEqual(Array.from(hit.container), Array.from(container));
	assert.equal((await readIndexJson(base)).entries.length, 1);
});

test('missing or rejecting getDirectory() makes every operation a safe null', async () => {
	/* Missing method entirely (an old/unsupported browser). */
	const missing = createImageCache({ storage: {} });
	assert.equal(await missing.put({ name: 'x.c6img', container: makeContainer('missing'), encoding: 'raw' }), null);
	assert.equal(await missing.last(), null);
	assert.equal(await missing.get('0'.repeat(64)), null);
	assert.equal(await missing.clear(), null);

	/* Present but rejecting (permission/security failure). */
	const rejecting = createImageCache({
		storage: {
			async getDirectory() {
				throw new DOMException('denied', 'SecurityError');
			},
		},
	});
	assert.equal(await rejecting.put({ name: 'x.c6img', container: makeContainer('rejecting'), encoding: 'raw' }), null);
	assert.equal(await rejecting.last(), null);
	assert.equal(await rejecting.get('0'.repeat(64)), null);
	assert.equal(await rejecting.clear(), null);
});

test('raw upload hashes the container when no sourceBytes is given', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const container = makeContainer('raw');

	const row = await cache.put({
		name: 'alpine.c6img',
		container,
		encoding: 'raw',
	});
	assert.ok(row);
	assert.equal(row.key, sha256Hex(container));
	assert.equal(row.encoding, 'raw');
	assert.equal(row.sourceBytes, container.byteLength);
	assert.deepEqual(Array.from((await cache.last()).container), Array.from(container));
});

test('put with the same upload replaces its row instead of duplicating it', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage, maxEntries: 3 });
	const container = makeContainer('dup');
	const sourceBytes = gzSource('dup');
	const first = await cache.put({ name: 'a.c6img.gz', sourceBytes, container, encoding: 'gzip' });
	const second = await cache.put({ name: 'a-renamed.c6img.gz', sourceBytes, container, encoding: 'gzip' });
	assert.equal(first.key, second.key);
	const index = await readIndexJson(storage);
	assert.equal(index.entries.length, 1);
	assert.equal(index.entries[0].name, 'a-renamed.c6img.gz');
});

test('prunes the oldest rows and files down to maxEntries', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage, maxEntries: 2 });
	const containers = ['one', 'two', 'three'].map((tag) => makeContainer(tag));
	const rows = [];
	for (let i = 0; i < containers.length; i++) {
		rows.push(await cache.put({ name: 'img-' + i + '.c6img', container: containers[i], encoding: 'raw' }));
	}
	const dir = await cacheDir(storage);
	const keys = await dirKeys(dir);
	assert.equal(await cache.get(rows[0].key), null, 'oldest entry was not pruned');
	assert.ok(await cache.get(rows[1].key));
	assert.ok(await cache.get(rows[2].key));
	assert.ok(!keys.includes('img-' + rows[0].key + '.c6img'), 'oldest container file was not deleted');
	assert.equal(keys.filter((name) => name.startsWith('img-')).length, 2);
	const index = await readIndexJson(storage);
	assert.deepEqual(index.entries.map((e) => e.key), [rows[1].key, rows[2].key]);
});

test('garbage index is ignored: last() returns null, a later put recovers', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const dir = await cacheDir(storage, true);
	await writeRaw(dir, 'index.json', 'this is not json{');
	assert.equal(await cache.last(), null, 'corrupt index threw or produced an entry');

	const container = makeContainer('recover');
	const row = await cache.put({ name: 'recovered.c6img', container, encoding: 'raw' });
	assert.ok(row);
	const hit = await cache.last();
	assert.ok(hit, 'put after a garbage index left an unreadable cache');
	assert.deepEqual(Array.from(hit.container), Array.from(container));
	assert.equal((await readIndexJson(storage)).entries.length, 1);
});

test('put over a corrupt index keeps the new container readable', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const dir = await cacheDir(storage, true);
	await writeRaw(dir, 'index.json', 'garbage{');
	const container = makeContainer('put-over-garbage');

	/* No last() in between: the incompatible-index cleanup must run BEFORE the
	 * new container is written, or removeAll() deletes the file the row names. */
	const row = await cache.put({ name: 'put-over-garbage.c6img', container, encoding: 'raw' });
	assert.ok(row, 'put over a corrupt index returned null');
	const hit = await cache.last();
	assert.ok(hit, 'put wrote a row whose container had been deleted by the cleanup');
	assert.equal(hit.key, row.key);
	assert.deepEqual(Array.from(hit.container), Array.from(container));
	assert.deepEqual(Array.from((await cache.get(row.key)).container), Array.from(container));
});

test('index with the wrong version/shape is incompatible', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const dir = await cacheDir(storage, true);
	await writeRaw(dir, 'index.json', JSON.stringify({ version: 99, entries: [{ key: 'x' }] }));
	assert.equal(await cache.last(), null);
	await writeRaw(dir, 'index.json', JSON.stringify({ version: CACHE_VERSION, entries: 'nope' }));
	assert.equal(await cache.last(), null);
});

test('a missing container file prunes its row and last() returns null', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const container = makeContainer('gone');
	const row = await cache.put({ name: 'gone.c6img', container, encoding: 'raw' });
	const dir = await cacheDir(storage);
	await dir.removeEntry('img-' + row.key + '.c6img');

	assert.equal(await cache.last(), null, 'index says the entry exists but the file is gone');
	const index = await readIndexJson(storage);
	assert.deepEqual(index.entries, [], 'the dangling row was not pruned');
	assert.equal(await cache.get(row.key), null);
});

test('QuotaExceededError drops all but the new row and retries once', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage, maxEntries: 3 });
	const oldA = await cache.put({ name: 'old-a.c6img', container: makeContainer('old-a'), encoding: 'raw' });
	const oldB = await cache.put({ name: 'old-b.c6img', container: makeContainer('old-b'), encoding: 'raw' });
	const writesBefore = storage.writes;

	/* The next close (the new container file) fails with quota; the fallback
	 * must delete the old containers and succeed on the retry. */
	storage.quotaFailures = 1;
	const row = await cache.put({
		name: 'new.c6img',
		container: makeContainer('new'),
		encoding: 'raw',
	});
	assert.ok(row, 'the quota fallback did not succeed');
	assert.ok(storage.writes >= writesBefore + 2, 'no retry was attempted: ' + (storage.writes - writesBefore));
	assert.equal(await cache.get(oldA.key), null, 'old row survived the quota fallback');
	assert.equal(await cache.get(oldB.key), null, 'old row survived the quota fallback');
	assert.ok(await cache.get(row.key));
});

test('persistent quota returns null instead of throwing', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	storage.quotaFailures = Number.POSITIVE_INFINITY;
	const row = await cache.put({ name: 'huge.c6img', container: makeContainer('huge'), encoding: 'raw' });
	assert.equal(row, null);
	assert.equal(await cache.last(), null);
});

test('clear() removes every container file and the index', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	await cache.put({ name: 'a.c6img', container: makeContainer('a'), encoding: 'raw' });
	await cache.put({ name: 'b.c6img', container: makeContainer('b'), encoding: 'raw' });
	const dir = await cacheDir(storage);
	assert.ok((await dirKeys(dir)).length >= 3);

	assert.equal(await cache.clear(), true);
	assert.equal(await cache.last(), null);
	assert.deepEqual(await dirKeys(dir), []);
});

test('without OPFS every operation is a safe no-op', async () => {
	const cache = createImageCache({ storage: null });
	assert.equal(await cache.put({ name: 'x.c6img', container: makeContainer('x'), encoding: 'raw' }), null);
	assert.equal(await cache.last(), null);
	assert.equal(await cache.get('0'.repeat(64)), null);
	assert.equal(await cache.clear(), null);
});

test('get() of an unknown key is null', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	await cache.put({ name: 'a.c6img', container: makeContainer('a'), encoding: 'raw' });
	assert.equal(await cache.get('f'.repeat(64)), null);
	assert.equal(await cache.get(null), null);
});

/* ------------------------------------------------------------------------- */
/* Version/format safety.                                                     */
/* ------------------------------------------------------------------------- */

test('row with a different firmware format is pruned and last() returns null', async () => {
	for (const other of ['c6os-x64-alpine-image/0', 'c6os-x64-alpine-image/2']) {
		const storage = new FakeStorage();
		const cache = createImageCache({ storage });
		const row = await cache.put({ name: 'other-format.c6img', container: makeContainer('other-format'), encoding: 'raw' });

		const index = await readIndexJson(storage);
		index.entries[0].format = other;
		await writeIndexJson(storage, index);

		assert.equal(await cache.last(), null, 'row format ' + other + ' was restored');
		assert.deepEqual((await readIndexJson(storage)).entries, [], 'row format ' + other + ' was not pruned');
		assert.ok(
			!(await dirKeys(await cacheDir(storage))).includes('img-' + row.key + '.c6img'),
			'container file for row format ' + other + ' was not deleted'
		);
	}
});

test('row with cacheVersion 0 is pruned and last() returns null', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const row = await cache.put({ name: 'old-schema.c6img', container: makeContainer('old-schema'), encoding: 'raw' });

	const index = await readIndexJson(storage);
	index.entries[0].cacheVersion = 0;
	await writeIndexJson(storage, index);

	assert.equal(await cache.last(), null);
	assert.deepEqual((await readIndexJson(storage)).entries, []);
	assert.ok(!(await dirKeys(await cacheDir(storage))).includes('img-' + row.key + '.c6img'));

	/* Rows from the pre-version schema (fields absent) are pruned the same way. */
	const legacy = await cache.put({ name: 'legacy.c6img', container: makeContainer('legacy'), encoding: 'raw' });
	const legacyIndex = await readIndexJson(storage);
	delete legacyIndex.entries[0].cacheVersion;
	delete legacyIndex.entries[0].format;
	await writeIndexJson(storage, legacyIndex);
	assert.equal(await cache.last(), null);
	assert.deepEqual((await readIndexJson(storage)).entries, []);
	assert.ok(!(await dirKeys(await cacheDir(storage))).includes('img-' + legacy.key + '.c6img'));
});

test('index.version 0 is incompatible and cleared', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	await cache.put({ name: 'v0.c6img', container: makeContainer('v0'), encoding: 'raw' });

	const index = await readIndexJson(storage);
	index.version = 0;
	await writeIndexJson(storage, index);

	assert.equal(await cache.last(), null);
	/* "Cleared": no container files and no stale index survive. */
	assert.deepEqual(await dirKeys(await cacheDir(storage)), []);

	/* A valid row still restores after the eviction. */
	const fresh = await cache.put({ name: 'fresh.c6img', container: makeContainer('fresh'), encoding: 'raw' });
	const hit = await cache.last();
	assert.ok(hit);
	assert.equal(hit.key, fresh.key);
	assert.equal((await readIndexJson(storage)).version, CACHE_VERSION);
});

test('container bytes whose parse disagrees with the row format are pruned', async () => {
	const storage = new FakeStorage();
	const writer = createImageCache({ storage });
	const row = await writer.put({ name: 'future.c6img', container: makeContainer('future'), encoding: 'raw' });

	/* Simulate a future FIRMWARE_FORMAT: the row claims /2 and the reader even
	 * accepts /2, but the stored bytes still parse as the current /1. */
	const index = await readIndexJson(storage);
	index.entries[0].format = 'c6os-x64-alpine-image/2';
	await writeIndexJson(storage, index);
	const future = createImageCache({ storage, format: 'c6os-x64-alpine-image/2' });

	assert.equal(await future.last(), null);
	assert.deepEqual((await readIndexJson(storage)).entries, []);
	assert.ok(!(await dirKeys(await cacheDir(storage))).includes('img-' + row.key + '.c6img'));
});

test('a valid older row still restores after an incompatible newest row is pruned', async () => {
	const storage = new FakeStorage();
	const cache = createImageCache({ storage });
	const older = await cache.put({ name: 'older.c6img', container: makeContainer('older'), encoding: 'raw' });
	const newer = await cache.put({ name: 'newer.c6img', container: makeContainer('newer'), encoding: 'raw' });

	const index = await readIndexJson(storage);
	for (const entry of index.entries) {
		if (entry.key === older.key) entry.savedAt = 1000;
		if (entry.key === newer.key) {
			entry.savedAt = 2000;
			entry.format = 'c6os-x64-alpine-image/0';
		}
	}
	await writeIndexJson(storage, index);

	const hit = await cache.last();
	assert.ok(hit, 'the valid older row was not restored');
	assert.equal(hit.key, older.key);
	assert.equal(hit.name, 'older.c6img');
	assert.equal(await cache.get(newer.key), null);
	assert.deepEqual((await readIndexJson(storage)).entries.map((e) => e.key), [older.key]);
});

/* ------------------------------------------------------------------------- */
/* firmwareStartBytes: the Worker must not inflate a cached container.        */
/* ------------------------------------------------------------------------- */

test('firmwareStartBytes: container flag yields the container as raw bytes', () => {
	const container = makeContainer('flagged');
	const result = firmwareStartBytes({
		imageFirmwareBytes: container.buffer,
		imageFirmwareIsContainer: true,
	});
	assert.equal(result.encoding, 'raw');
	assert.deepEqual(Array.from(result.bytes), Array.from(container));
});

test('firmwareStartBytes: gzip magic wins over the container flag', () => {
	const gzipBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
	const result = firmwareStartBytes({
		imageFirmwareBytes: gzipBytes,
		imageFirmwareIsContainer: true,
	});
	assert.equal(result.encoding, 'gzip');
	assert.deepEqual(Array.from(result.bytes), Array.from(gzipBytes));
});

test('firmwareStartBytes: a plain container without the flag is raw', () => {
	const container = makeContainer('plain');
	const result = firmwareStartBytes({ imageFirmwareBytes: container });
	assert.equal(result.encoding, 'raw');
	assert.deepEqual(Array.from(result.bytes), Array.from(container));
});

test('firmwareStartBytes: a cached container never touches DecompressionStream', () => {
	const original = globalThis.DecompressionStream;
	let constructed = 0;
	globalThis.DecompressionStream = function PatchedDecompressionStream() {
		constructed += 1;
		throw new Error('the container path must not inflate');
	};
	try {
		const result = firmwareStartBytes({
			imageFirmwareBytes: makeContainer('no-stream'),
			imageFirmwareIsContainer: true,
		});
		assert.equal(result.encoding, 'raw');
		assert.equal(constructed, 0, 'firmwareStartBytes constructed a DecompressionStream');
	} finally {
		if (original === undefined) delete globalThis.DecompressionStream;
		else globalThis.DecompressionStream = original;
	}
});
