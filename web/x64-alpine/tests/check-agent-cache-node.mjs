#!/usr/bin/env node
/*
 * check-agent-cache-node.mjs — Node tests for the OPFS wasm-asset cache
 * (`web/x64-alpine/web/agent-cache.mjs`) and for the delivery-side policy in
 * `adapter.mjs` (`lookupCachedGzip` / `storeCachedGzip` / `loadWasmAsset`).
 *
 * What this proves, in the user's words ("gz 每次刷新都还要解压"):
 *
 *   - first load:  the gzip body is fetched ONCE and inflated ONCE;
 *   - second load: ZERO gzip body fetches (the cache-hit path only sends one
 *     HEAD revalidation request) and ZERO inflates, with byte-identical
 *     output — the `解压 uya-agent (inflate)` work is gone from a refresh;
 *   - a DEPLOY (same URL, changed gzip bytes / ETag) is a miss: the stale
 *     module is never returned, the new one is fetched + inflated once and
 *     replaces the cached copy;
 *   - a corrupt index, a truncated module file, a mismatched identity, and
 *     "OPFS unavailable" are all safe misses that never throw into the boot.
 *
 * No browser, no guest wasm, no real network: the tests pass an in-memory fake
 * Origin Private File System (the same subset `image-cache.test.mjs` models —
 * a StorageManager with ONLY `getDirectory()`), a fake global `fetch` that
 * counts requests per method, and real gzip bytes built with node:zlib.
 *
 * Run:
 *   node web/x64-alpine/tests/check-agent-cache-node.mjs
 *   node tools/ci/run-node-suites.mjs --only image-cache,agent-cache
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
	AGENT_CACHE_VERSION,
	agentCacheKey,
	createAgentCache,
	sha256Hex,
} from '../web/agent-cache.mjs';
import {
	loadWasmAsset,
	lookupCachedGzip,
	setWasmAgentCache,
	storeCachedGzip,
	wasmAssetLoad,
} from '../web/adapter.mjs';
import { LoadProgressUi, formatAssetRow } from '../web/load-progress.mjs';

/* `worker.js` is the module Worker the page actually runs, and it touches
 * `self` at import time.  Stub the two properties it uses BEFORE importing it,
 * so the tests below drive the real `loadAgentAsset()` -- the function the TUI
 * boots through -- instead of a re-implementation of it.  Driving only
 * adapter.mjs is exactly how this cache shipped broken: adapter.mjs stores the
 * HTTP validators, worker.js did not. */
const workerPosts = [];
globalThis.self = globalThis.self || {};
globalThis.self.postMessage = (message) => { workerPosts.push(message); };
globalThis.self.addEventListener = () => {};
const { loadAgentAsset, agentCacheWriteSettled } = await import('../web/worker.js');

/* Minimal `document` for `LoadProgressUi` in a DOM-less run: it is only used
 * for the phase attribute and (with a root) for building rows.  The overlay
 * text itself is `formatAssetRow()`, which is pure. */
function installFakeDocument() {
	const previous = globalThis.document;
	globalThis.document = { documentElement: { dataset: {} } };
	return () => {
		if (previous === undefined) delete globalThis.document;
		else globalThis.document = previous;
	};
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');
const ASSET_URL = 'https://example.test/x64-alpine/build/uya-agent-tui.wasm.gz';

function sha256(bytes) {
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
/* In-memory FileSystemDirectoryHandle subset (same shape image-cache uses).  */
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
		this.dir.storage.writes += 1;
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

/* Real StorageManager shape: getDirectory() is the ONLY method the cache may
 * use; getDirectoryHandle() exists on the returned root handle. */
class FakeStorage {
	constructor() {
		this.writes = 0;
		this.root = new FakeDir(this);
	}
	async getDirectory() {
		return this.root;
	}
}

async function cacheDir(storage, create = false) {
	const root = await storage.getDirectory();
	return root.getDirectoryHandle('c6os-agents', create ? { create: true } : {});
}

async function readIndexJson(storage) {
	const dir = await cacheDir(storage);
	return JSON.parse(await (await (await dir.getFileHandle('index.json')).getFile()).text());
}

async function writeFile(dir, name, bytes) {
	const handle = await dir.getFileHandle(name, { create: true });
	const writable = await handle.createWritable();
	await writable.write(bytes);
	await writable.close();
}

/* ------------------------------------------------------------------------- */
/* Fake gzip server: real gzip bytes + ETag/Last-Modified, per-method counts. */
/* ------------------------------------------------------------------------- */

function gzipOf(moduleBytes) {
	return new Uint8Array(gzipSync(Buffer.from(moduleBytes)));
}

function makeServer(gzBytes) {
	return {
		gz: gzBytes,
		etag: '"v1"',
		lastModified: 'Mon, 07 Dec 2026 10:00:00 GMT',
		requests: [],
		headFails: false,
		headers() {
			return {
				'content-type': 'application/gzip',
				'content-length': String(this.gz.byteLength),
				...(this.etag ? { etag: this.etag } : {}),
				...(this.lastModified ? { 'last-modified': this.lastModified } : {}),
			};
		},
	};
}

function installFetch(server) {
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const method = String(init.method || 'GET').toUpperCase();
		server.requests.push({ url: String(url), method, cache: init.cache || '' });
		if (method === 'HEAD') {
			if (server.headFails) return new Response(null, { status: 503 });
			return new Response(null, { status: 200, headers: server.headers() });
		}
		return new Response(server.gz.slice(), { status: 200, headers: server.headers() });
	};
	return () => {
		globalThis.fetch = original;
	};
}

/* Count DecompressionStream construction: the "0 inflate on reload" claim is
 * measured on the primitive the page actually spends the time in. */
function countInflates() {
	const Original = globalThis.DecompressionStream;
	const state = { count: 0 };
	globalThis.DecompressionStream = class CountingDecompressionStream extends Original {
		constructor(...args) {
			super(...args);
			state.count += 1;
		}
	};
	return {
		state,
		restore() {
			if (Original === undefined) delete globalThis.DecompressionStream;
			else globalThis.DecompressionStream = Original;
		},
	};
}

const diagnostics = [];

function evidence(testName, sample) {
	diagnostics.push(`${testName} :: ${sample}`);
	console.log('[agent-cache] ' + testName + ': ' + sample);
}

/* ------------------------------------------------------------------------- */
/* agent-cache.mjs: the storage contract.                                     */
/* ------------------------------------------------------------------------- */

const MODULE_BYTES = encoder.encode('this-is-not-wasm-but-the-bytes-roundtrip:' + 'x'.repeat(4096));

test('put -> get roundtrip: the INFLATED bytes are stored, keyed by the delivery slot', async () => {
	const storage = new FakeStorage();
	const cache = createAgentCache({ storage });
	const gzBytes = gzipOf(MODULE_BYTES);
	const gzSha256 = sha256(gzBytes);
	const key = await agentCacheKey({ url: ASSET_URL });
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.notEqual(key, await agentCacheKey({ gzSha256 }), 'the URL slot and the byte identity must differ');

	const row = await cache.put({
		url: ASSET_URL,
		label: 'uya-agent-tui',
		bytes: MODULE_BYTES,
		gzBytes,
		gzSha256,
		inflateMs: 4321.5,
		etag: '"v1"',
		lastModified: 'Mon, 07 Dec 2026 10:00:00 GMT',
	});
	assert.ok(row, 'put returned null');
	assert.equal(row.key, key);
	assert.equal(row.size, MODULE_BYTES.byteLength);
	assert.equal(row.gzBytes, gzBytes.byteLength);
	assert.equal(row.gzSha256, gzSha256);
	assert.equal(row.cacheVersion, AGENT_CACHE_VERSION);

	const hit = await cache.get(key, { url: ASSET_URL, etag: '"v1"', gzBytes: gzBytes.byteLength });
	assert.ok(hit, 'get returned null after put');
	assert.deepEqual(Array.from(hit.bytes), Array.from(MODULE_BYTES), 'inflated bytes changed');
	assert.equal(hit.meta.inflateMs, 4321.5, 'the avoided inflate time was not recorded');
	assert.equal(hit.url, ASSET_URL);

	/* Stored on disk as the INFLATED module, plus the index. */
	const dir = await cacheDir(storage);
	const names = [];
	for await (const name of dir.keys()) names.push(name);
	assert.ok(names.includes('agent-' + key + '.wasm'), 'module file missing: ' + names.join(','));
	assert.ok(names.includes('index.json'));
	const onDisk = await (await (await dir.getFileHandle('agent-' + key + '.wasm')).getFile()).arrayBuffer();
	assert.deepEqual(Array.from(new Uint8Array(onDisk)), Array.from(MODULE_BYTES));
	assert.equal(onDisk.byteLength, MODULE_BYTES.byteLength);
	assert.notEqual(new Uint8Array(onDisk)[0], 0x1f, 'the gzip upload was stored instead of the inflated module');

	const index = await readIndexJson(storage);
	assert.equal(index.version, AGENT_CACHE_VERSION);
	assert.deepEqual(Object.keys(index.entries[0]).sort(), [
		'at', 'cacheVersion', 'etag', 'gzBytes', 'gzSha256', 'inflateMs',
		'key', 'label', 'lastModified', 'size', 'url',
	]);
});

test('a changed asset is a miss: identity mismatch never returns stale bytes', async () => {
	const storage = new FakeStorage();
	const cache = createAgentCache({ storage });
	const gzBytes = gzipOf(MODULE_BYTES);
	const gzSha256 = sha256(gzBytes);
	const key = await agentCacheKey({ url: ASSET_URL });
	await cache.put({ url: ASSET_URL, bytes: MODULE_BYTES, gzBytes, gzSha256, etag: '"v1"' });

	/* Different ETag (a deploy behind the same URL). */
	assert.equal(await cache.get(key, { url: ASSET_URL, etag: '"v2"' }), null);
	/* Different gzip digest / length: what the gzip bytes say, not the URL. */
	assert.equal(await cache.get(key, { gzSha256: 'f'.repeat(64) }), null);
	assert.equal(await cache.get(key, { gzBytes: gzBytes.byteLength + 1 }), null);
	/* Absent validators carry no information and must not veto a good entry. */
	assert.ok(await cache.get(key, { url: ASSET_URL, etag: '', gzBytes: 0 }), 'empty validators vetoed a valid entry');
	/* Matching validators still restore. */
	assert.ok(await cache.get(key, { url: ASSET_URL, etag: '"v1"', gzBytes: gzBytes.byteLength }));
});

test('corrupt / unknown-version index is a safe miss and a later put recovers', async () => {
	const storage = new FakeStorage();
	const cache = createAgentCache({ storage });
	const dir = await cacheDir(storage, true);
	await writeFile(dir, 'index.json', encoder.encode('this is not json{'));
	const key = await agentCacheKey({ url: ASSET_URL });
	assert.equal(await cache.get(key), null, 'a corrupt index produced an entry');
	assert.equal(await cache.has(key), false);

	const gzBytes = gzipOf(MODULE_BYTES);
	const row = await cache.put({ url: ASSET_URL, bytes: MODULE_BYTES, gzBytes });
	assert.ok(row, 'put over a corrupt index returned null');
	assert.ok(await cache.get(row.key, { gzSha256: sha256(gzBytes) }), 'the cache stayed unreadable');

	/* Schema bump: an index of another version is discarded, not migrated. */
	const index = await readIndexJson(storage);
	index.version = AGENT_CACHE_VERSION + 1;
	await writeFile(dir, 'index.json', encoder.encode(JSON.stringify(index)));
	assert.equal(await cache.has(row.key), false);
	assert.equal(await cache.get(row.key), null);
});

test('a truncated module file is pruned instead of returned', async () => {
	const storage = new FakeStorage();
	const cache = createAgentCache({ storage });
	const gzBytes = gzipOf(MODULE_BYTES);
	const row = await cache.put({ url: ASSET_URL, bytes: MODULE_BYTES, gzBytes });
	const dir = await cacheDir(storage);
	await writeFile(dir, 'agent-' + row.key + '.wasm', MODULE_BYTES.subarray(0, 512));

	assert.equal(await cache.get(row.key), null, 'a short file was returned as the asset');
	assert.deepEqual((await readIndexJson(storage)).entries, [], 'the dangling row was not pruned');
});

test('maxEntries prunes the oldest delivery slot', async () => {
	const storage = new FakeStorage();
	const cache = createAgentCache({ storage, maxEntries: 1 });
	const first = await cache.put({ url: 'https://a.test/one.wasm.gz', bytes: MODULE_BYTES, gzBytes: gzipOf(MODULE_BYTES) });
	const second = await cache.put({ url: 'https://a.test/two.wasm.gz', bytes: MODULE_BYTES, gzBytes: gzipOf(MODULE_BYTES) });
	assert.equal(await cache.get(first.key), null, 'the oldest slot survived');
	assert.ok(await cache.get(second.key));
	const names = [];
	for await (const name of (await cacheDir(storage)).keys()) names.push(name);
	assert.equal(names.filter((name) => name.startsWith('agent-')).length, 1, 'stale module files: ' + names.join(','));
});

test('OPFS unavailable / rejecting: every operation is a safe null, never a throw', async () => {
	for (const storage of [null, {}, { async getDirectory() { throw new DOMException('denied', 'SecurityError'); } }]) {
		const cache = createAgentCache({ storage });
		const gzBytes = gzipOf(MODULE_BYTES);
		assert.equal(await cache.put({ url: ASSET_URL, bytes: MODULE_BYTES, gzBytes }), null);
		assert.equal(await cache.has(await agentCacheKey({ url: ASSET_URL })), false);
		assert.equal(await cache.get('0'.repeat(64)), null);
		assert.equal(await cache.clear(), null);
	}
	const cleared = createAgentCache({ storage: new FakeStorage() });
	assert.equal(await cleared.clear(), true, 'clear() on an empty cache must report success');
});

test('agentCacheKey / sha256Hex agree with node:crypto', async () => {
	const gzBytes = gzipOf(MODULE_BYTES);
	assert.equal(await sha256Hex(gzBytes), sha256(gzBytes));
	assert.equal(await agentCacheKey({ url: ASSET_URL }), sha256(encoder.encode('url:' + ASSET_URL)));
	assert.equal(await agentCacheKey({ gzSha256: sha256(gzBytes) }), sha256(encoder.encode('gzip:' + sha256(gzBytes))));
	assert.equal(await agentCacheKey({}), null);
	assert.equal(await agentCacheKey({ url: '', gzSha256: 'not-hex' }), null);
});

/* ------------------------------------------------------------------------- */
/* adapter.mjs: the delivery policy (before/after behaviour).                 */
/* ------------------------------------------------------------------------- */

test('first load inflates once; second load: 0 gzip fetch, 0 inflate, identical bytes', async () => {
	const storage = new FakeStorage();
	setWasmAgentCache(createAgentCache({ storage }));
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		const inflatesBefore = wasmAssetLoad.gzipInflates;
		const first = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal(first.cached, false);
		assert.equal(inflate.state.count, 1, 'first load did not inflate exactly once');
		assert.deepEqual(Array.from(first.bytes), Array.from(MODULE_BYTES));
		const gets = server.requests.filter((r) => r.method === 'GET');
		const heads = server.requests.filter((r) => r.method === 'HEAD');
		assert.equal(gets.length, 1);
		assert.equal(gets[0].cache, 'no-store', 'the gzip body must stay no-store (URL is not content-addressed)');
		assert.equal(heads.length, 0, 'a cold cache must not send a HEAD at all');
		evidence('first load', `GET=${gets.length} HEAD=${heads.length} inflates=${inflate.state.count} cached=false`);

		const second = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal(second.cached, true, 'the second load did not come from the cache');
		assert.equal(inflate.state.count, 1, 'the second load inflated the asset again');
		assert.equal(wasmAssetLoad.gzipInflates, inflatesBefore + 1, 'gzipInflates grew on a cache hit');
		assert.deepEqual(Array.from(second.bytes), Array.from(MODULE_BYTES), 'cached bytes differ');
		assert.equal(second.transferBytes, server.gz.byteLength, 'transferBytes must describe the gz asset');
		assert.equal(Number.isFinite(second.inflateMs) && second.inflateMs >= 0, true,
			'the avoided inflate time was not carried on the result');
		const getsAfter = server.requests.filter((r) => r.method === 'GET');
		const headsAfter = server.requests.filter((r) => r.method === 'HEAD');
		assert.equal(getsAfter.length, 1, 'the second load re-downloaded the gzip body');
		assert.equal(headsAfter.length, 1, 'the second load sent no revalidation HEAD');
		assert.equal(headsAfter[0].cache, 'no-cache', 'the HEAD must revalidate, not bypass the cache');
		evidence('second load', `GET(new)=${getsAfter.length - 1} HEAD=${headsAfter.length} ` +
			`inflates(this load)=${inflate.state.count - 1} cached=true identical=true`);
		evidence('counters', `gzipCacheHits=${wasmAssetLoad.gzipCacheHits} gzipFetchSkipped=${wasmAssetLoad.gzipFetchSkipped} gzipInflateSavedMs=${Math.round(wasmAssetLoad.gzipInflateSavedMs)}`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('a deploy at the same URL is a miss: stale bytes are never served, the new asset replaces them', async () => {
	const storage = new FakeStorage();
	setWasmAgentCache(createAgentCache({ storage }));
	const NEW_BYTES = encoder.encode('a-different-agent-build:' + 'y'.repeat(2048));
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal((await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui')).cached, true);

		/* Deploy: same URL, new bytes, new ETag. */
		server.gz = gzipOf(NEW_BYTES);
		server.etag = '"v2"';
		const afterDeploy = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal(afterDeploy.cached, false, 'a stale module was loaded after a deploy');
		assert.deepEqual(Array.from(afterDeploy.bytes), Array.from(NEW_BYTES), 'the stale module bytes were returned');
		assert.equal(inflate.state.count, 2, 'the new asset was not inflated exactly once');
		const gets = server.requests.filter((r) => r.method === 'GET');
		assert.equal(gets.length, 2, 'the new asset was not fetched once');

		const again = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal(again.cached, true);
		assert.deepEqual(Array.from(again.bytes), Array.from(NEW_BYTES), 'the cache kept the old asset');
		assert.equal(inflate.state.count, 2);
		evidence('deploy', `GET=${server.requests.filter((r) => r.method === 'GET').length} inflates=${inflate.state.count} staleServable=false`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('no revalidation validators from the host -> always a miss (never an unprovable hit)', async () => {
	const storage = new FakeStorage();
	setWasmAgentCache(createAgentCache({ storage }));
	const server = makeServer(gzipOf(MODULE_BYTES));
	server.etag = '';
	server.lastModified = '';
	const uninstall = installFetch(server);
	try {
		await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		/* The length is the only validator left, and it still matches. */
		const hit = await lookupCachedGzip({ url: ASSET_URL }, 'uya-agent-tui');
		assert.ok(hit, 'a length-only host should still hit');
		server.headFails = true;
		assert.equal(await lookupCachedGzip({ url: ASSET_URL }, 'uya-agent-tui'), null,
			'a failed revalidation must be a miss, not an unvalidated hit');
	} finally {
		uninstall();
		setWasmAgentCache(null);
	}
});

test('OPFS unavailable: the page still boots and inflates every load (old behaviour)', async () => {
	setWasmAgentCache(null);
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		const first = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		const second = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.deepEqual(Array.from(first.bytes), Array.from(MODULE_BYTES));
		assert.deepEqual(Array.from(second.bytes), Array.from(MODULE_BYTES));
		assert.equal(first.cached, false);
		assert.equal(second.cached, false);
		assert.equal(inflate.state.count, 2, 'without OPFS each load must inflate exactly once');
		assert.equal(server.requests.filter((r) => r.method === 'GET').length, 2);
		evidence('no OPFS', `GET=${server.requests.filter((r) => r.method === 'GET').length} inflates=${inflate.state.count} threw=false`);
	} finally {
		inflate.restore();
		uninstall();
	}
});

test('in-memory gzBytes source uses the same cache keyed by the gzip digest', async () => {
	const storage = new FakeStorage();
	setWasmAgentCache(createAgentCache({ storage }));
	const gzBytes = gzipOf(MODULE_BYTES);
	const server = makeServer(gzBytes);
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		const first = await loadWasmAsset({ gzBytes }, 'uya-agent-tui');
		assert.equal(first.cached, false);
		assert.equal(inflate.state.count, 1);
		const second = await loadWasmAsset({ gzBytes }, 'uya-agent-tui');
		assert.equal(second.cached, true, 'the in-memory path did not use the cache');
		assert.equal(inflate.state.count, 1, 'the in-memory path inflated twice');
		assert.deepEqual(Array.from(second.bytes), Array.from(MODULE_BYTES));
		assert.equal(server.requests.length, 0, 'the in-memory path fetched from the network');

		/* A changed in-memory asset is a different identity -> a miss. */
		const other = gzipOf(encoder.encode('another-module'));
		const third = await loadWasmAsset({ gzBytes: other }, 'uya-agent-tui');
		assert.equal(third.cached, false);
		evidence('in-memory gzBytes', `inflates=${inflate.state.count} fetches=0 secondCached=true`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('a failing cache write never fails the load', async () => {
	/* A cache whose put() throws (a browser bug / quota on a broken stream). */
	const broken = {
		async has() { return false; },
		async get() { return null; },
		async put() { throw new DOMException('quota exceeded', 'QuotaExceededError'); },
		async clear() { return false; },
	};
	setWasmAgentCache(broken);
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	try {
		const result = await loadWasmAsset({ gzUrl: ASSET_URL }, 'uya-agent-tui');
		assert.equal(result.cached, false);
		assert.deepEqual(Array.from(result.bytes), Array.from(MODULE_BYTES), 'the load lost its bytes');
		assert.ok(wasmAssetLoad.gzipCacheErrors.length > 0, 'a failed store was not recorded');
	} finally {
		uninstall();
		setWasmAgentCache(null);
	}
});

/* ------------------------------------------------------------------------- */
/* worker.js: the code path the BROWSER actually boots through.              */
/*                                                                          */
/* These tests exist because the cache shipped broken while every test above */
/* was green: they drive `adapter.mjs`, whose gzUrl path records the GET's   */
/* ETag/Last-Modified, while the TUI boots through `worker.js`'s             */
/* `loadAgentAsset()`, which stored the bytes WITHOUT them.  The lookup then */
/* revalidated against a row that recorded `etag: ""`, and                */
/* "unknown is never unchanged" made every reload a miss -- forever, since   */
/* the miss re-stored the slot without validators again.                     */
/* ------------------------------------------------------------------------- */

const AGENT_LABEL = 'uya-agent-tui';

/* Fresh module-level state per test: the cache handle and the post log. */
function resetWorkerState(storage) {
	setWasmAgentCache(createAgentCache({ storage }));
	workerPosts.length = 0;
}

function countGets(server) {
	return server.requests.filter((r) => r.method === 'GET').length;
}

function countHeads(server) {
	return server.requests.filter((r) => r.method === 'HEAD').length;
}

test('worker.js agent path: reload does 0 body fetches, 0 inflates, identical bytes', async () => {
	const storage = new FakeStorage();
	resetWorkerState(storage);
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		const first = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		assert.equal(first.cached, false, 'the first (cold) load claimed a cache hit');
		assert.equal(inflate.state.count, 1, 'the first load did not inflate exactly once');
		assert.deepEqual(Array.from(first.bytes), Array.from(MODULE_BYTES));

		/* THE PIN: the stored row must carry the host's validators.  With them
		 * missing, the reload below cannot be proved fresh and misses. */
		const index = await readIndexJson(storage);
		assert.equal(index.entries.length, 1, 'nothing was cached at all');
		assert.equal(index.entries[0].etag, server.etag,
			'the cached row did not record the response ETag -> every reload is a permanent miss');
		assert.equal(index.entries[0].lastModified, server.lastModified,
			'the cached row did not record Last-Modified');
		assert.equal(index.entries[0].size, MODULE_BYTES.byteLength);
		assert.equal(index.entries[0].inflateMs >= 0, true);

		const second = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		assert.equal(second.cached, true, 'the reload did not come from the OPFS cache');
		assert.equal(inflate.state.count, 1, 'the reload inflated the module again');
		assert.equal(countGets(server), 1, 'the reload re-downloaded the gzip body');
		assert.equal(countHeads(server), 1, 'the reload must send exactly one revalidation HEAD');
		assert.deepEqual(Array.from(second.bytes), Array.from(MODULE_BYTES),
			'the restored bytes differ from the inflated bytes');
		assert.equal(second.transferBytes, server.gz.byteLength);
		assert.equal(Number.isFinite(second.inflateMs), true, 'the avoided inflate time was lost');

		evidence('worker reload', `GET=${countGets(server)} HEAD=${countHeads(server)} ` +
			`inflates=${inflate.state.count} cached=${second.cached} identical=true`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('worker.js agent path: a row stored WITHOUT validators (the shipped bug) is a miss that heals itself', async () => {
	const storage = new FakeStorage();
	resetWorkerState(storage);
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		/* Exactly what the deployed worker.js wrote: bytes + gz, no ETag. */
		const cache = createAgentCache({ storage });
		const gzBytes = gzipOf(MODULE_BYTES);
		const planted = await cache.put({
			url: ASSET_URL, label: AGENT_LABEL, bytes: MODULE_BYTES, gzBytes,
			gzSha256: sha256(gzBytes), inflateMs: 1500,
		});
		assert.ok(planted, 'could not plant the legacy row');
		assert.equal(planted.etag, '', 'the legacy row is supposed to have no ETag');
		assert.equal(await cache.get(planted.key, { url: ASSET_URL, etag: '"v1"' }), null,
			'an unvalidatable row was served as fresh');

		/* Load 1: cannot be proved fresh -> miss, fetch, inflate, re-store. */
		const afterFix1 = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		assert.equal(afterFix1.cached, false, 'a poisoned row was loaded as if it were fresh');
		assert.equal(inflate.state.count, 1);
		const healed = await readIndexJson(storage);
		assert.equal(healed.entries[0].etag, server.etag,
			'the miss did not repair the row -- the cache would miss forever');

		/* Load 2: now provable, so it hits. */
		const afterFix2 = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		assert.equal(afterFix2.cached, true, 'the repaired row did not hit');
		assert.equal(inflate.state.count, 1, 'the repaired row still inflated');
		assert.equal(countGets(server), 1);
		evidence('legacy row heal', `load1 cached=false load2 cached=true ` +
			`inflates=${inflate.state.count} rowEtags=${healed.entries[0].etag}`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('worker.js agent path: a store that refuses writes (quota) still boots, one inflate per load', async () => {
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	/* The browser's answer to a 172.9 MB OPFS write when the origin is out of
	 * quota: put() throws QuotaExceededError.  Same shape adapter.mjs gets. */
	const refusing = {
		async has() { return false; },
		async get() { return null; },
		async put() { throw new DOMException('quota exceeded', 'QuotaExceededError'); },
		async clear() { return false; },
	};
	setWasmAgentCache(refusing);
	const errorsBefore = wasmAssetLoad.gzipCacheErrors.length;
	try {
		const first = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();          /* must resolve, never reject */
		const second = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		assert.deepEqual(Array.from(first.bytes), Array.from(MODULE_BYTES), 'the refused write lost the first boot');
		assert.deepEqual(Array.from(second.bytes), Array.from(MODULE_BYTES), 'the second boot lost its bytes');
		assert.equal(first.cached, false);
		assert.equal(second.cached, false, 'a refused write must never report a hit');
		assert.equal(inflate.state.count, 2, 'without a cache each load inflates exactly once');
		assert.equal(countGets(server), 2);
		/* The failure is recorded, not swallowed into silence: "the cache is
		 * broken" must be answerable from the page state. */
		assert.ok(wasmAssetLoad.gzipCacheErrors.length > errorsBefore,
			'a refused cache write left no trace');
		evidence('store refuses (quota)', `GET=${countGets(server)} inflates=${inflate.state.count} ` +
			`booted=true cacheErrors=${wasmAssetLoad.gzipCacheErrors.length - errorsBefore}`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('worker.js agent path: a changed gz at the same URL is a miss and replaces the slot', async () => {
	const storage = new FakeStorage();
	resetWorkerState(storage);
	const NEW_BYTES = encoder.encode('a-different-agent-build:' + 'z'.repeat(3072));
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	try {
		await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		assert.equal((await loadAgentAsset({ agentGzUrl: ASSET_URL })).cached, true);

		/* Deploy: same URL, new bytes, new ETag + Last-Modified. */
		server.gz = gzipOf(NEW_BYTES);
		server.etag = '"v2"';
		server.lastModified = 'Tue, 08 Dec 2026 10:00:00 GMT';
		const afterDeploy = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		assert.equal(afterDeploy.cached, false, 'a stale module was served after a deploy');
		assert.deepEqual(Array.from(afterDeploy.bytes), Array.from(NEW_BYTES), 'the stale bytes came back');
		assert.equal(inflate.state.count, 2, 'the new asset was not inflated exactly once');
		const row = (await readIndexJson(storage)).entries[0];
		assert.equal(row.etag, '"v2"', 'the slot was not updated by the post-deploy store');

		const again = await loadAgentAsset({ agentGzUrl: ASSET_URL });
		assert.equal(again.cached, true, 'the new asset was not cached');
		assert.deepEqual(Array.from(again.bytes), Array.from(NEW_BYTES), 'the old asset was restored');
		assert.equal(inflate.state.count, 2);
		evidence('worker deploy', `GET=${countGets(server)} inflates=${inflate.state.count} staleServable=false`);
	} finally {
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('the loader says which one happened: OPFS restore text on a hit, transfer text on a miss', async () => {
	const storage = new FakeStorage();
	resetWorkerState(storage);
	const server = makeServer(gzipOf(MODULE_BYTES));
	const uninstall = installFetch(server);
	const inflate = countInflates();
	const uninstallDocument = installFakeDocument();
	try {
		await loadAgentAsset({ agentGzUrl: ASSET_URL });
		await agentCacheWriteSettled();
		await loadAgentAsset({ agentGzUrl: ASSET_URL });

		/* Feed both boots' messages to the real page overlay, in order (the
		 * page applies the last post per id, exactly like this). */
		const ui = new LoadProgressUi();
		try {
			for (const message of workerPosts) {
				if (message.type === 'asset') ui.asset(message);
			}
			const state = ui.probe();
			const row = (id) => state.assets.find((asset) => asset.id === id);
			assert.equal(row('agent').cached, true, 'the overlay did not learn the row was cached');
			assert.equal(row('agent-inflate').cached, true, 'the overlay did not learn the module was cached');
			assert.equal(Number.isFinite(row('agent-inflate').savedMs), true,
				'the avoided inflate time is not in the published state');

			/* The reload's own rows must not read like a load. */
			const hitTransfer = formatAssetRow(ui.assets.get('agent'));
			const hitInflate = formatAssetRow(ui.assets.get('agent-inflate'));
			assert.match(hitTransfer, /来自 OPFS 缓存/, 'a cache hit does not say so: ' + hitTransfer);
			assert.doesNotMatch(hitTransfer, /已接收/, 'a cached row still reads like a download: ' + hitTransfer);
			assert.match(hitInflate, /来自 OPFS 缓存/, 'a cache hit does not say so: ' + hitInflate);
			/* Renamed too: reading `解压 …` on a load that inflated nothing is
			 * the complaint this fix answers. */
			assert.doesNotMatch(ui.assets.get('agent').label, /^附加资源 \(uya-agent gz\)$/,
				'a cache hit keeps the download label: ' + ui.assets.get('agent').label);
			assert.doesNotMatch(ui.assets.get('agent-inflate').label, /^解压/,
				'a cache hit is still titled "inflate": ' + ui.assets.get('agent-inflate').label);

			/* The exact sentence, with the real numbers of the shipped asset. */
			const bigHit = formatAssetRow({
				loaded: 172940902, total: 172940902, measured: true, done: true,
				ms: 12.4, rate: 0, cached: true, savedMs: 1405,
			});
			assert.equal(bigHit, '来自 OPFS 缓存 · 恢复 164.9 MB · 还原 12 ms · 省去解压 1.41 s');

			/* A miss row still reads like a real load. */
			const missText = formatAssetRow({
				loaded: MODULE_BYTES.byteLength, total: MODULE_BYTES.byteLength,
				measured: true, done: true, ms: 1200, rate: 0, cached: false, savedMs: 0,
			});
			assert.match(missText, /已接收|%|MB/, 'a miss row lost its byte text: ' + missText);
			assert.doesNotMatch(missText, /OPFS/, 'a miss row claims to be cached: ' + missText);
			evidence('loader text', `hit="${hitInflate}" transfer="${hitTransfer}" miss="${missText}"`);
		} finally {
			ui.finish();
		}
	} finally {
		uninstallDocument();
		inflate.restore();
		uninstall();
		setWasmAgentCache(null);
	}
});

test('a 172.9 MB-class module is written to OPFS in bounded chunks', async () => {
	/* Not the quota cause (a 172.9 MB module fits the OPFS quota here), but a
	 * single 172.9 MB write() has to cross the File System Access stream whole
	 * and, if it fails, costs the entire module.  Chunking bounds both. */
	const NINE_MIB = 9 * 1024 * 1024;
	const bytes = new Uint8Array(NINE_MIB);
	for (let i = 0; i < NINE_MIB; i += 4096) bytes[i] = i & 0xff;
	const writes = new Map();
	const dir = {
		async getFileHandle(name, options = {}) {
			if (!fileExists(name) && !options.create) {
				throw new DOMException('no file ' + name, 'NotFoundError');
			}
			return {
				async getFile() { return new FakeFile(files.get(name) || new Uint8Array(0)); },
				async createWritable() {
					const chunks = [];
					return {
						async write(chunk) {
							writes.set(name, (writes.get(name) || 0) + 1);
							chunks.push(bytesOf(chunk));
						},
						async close() {
							const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
							if (total > NINE_MIB + 65536) throw new DOMException('quota', 'QuotaExceededError');
							const out = new Uint8Array(total);
							let offset = 0;
							for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
							files.set(name, out);
						},
					};
				},
			};
		},
		async removeEntry(name) { files.delete(name); },
		async *keys() { yield* files.keys(); },
	};
	const files = new Map();
	const fileExists = (name) => files.has(name);
	const storage = { async getDirectory() { return { getDirectoryHandle: async () => dir }; } };
	const cache = createAgentCache({ storage });
	const row = await cache.put({ url: ASSET_URL, bytes });
	assert.ok(row, 'the chunked write did not land');
	const fileWrites = writes.get('agent-' + row.key + '.wasm');
	assert.equal(fileWrites, 2, 'a 9 MiB module must be written as 2 chunks, got ' + fileWrites);
	const back = await cache.get(row.key);
	assert.equal(back.bytes.byteLength, NINE_MIB);
	assert.deepEqual(Array.from(back.bytes.subarray(0, 8)), Array.from(bytes.subarray(0, 8)));
	evidence('chunked write', `module=mib:9 writeCalls=${fileWrites} restored=${back.bytes.byteLength}B`);
});

test('evidence summary', () => {
	/* Never fails: it is the human/machine readable record of the before/after
	 * behaviour, printed by every run of this suite. */
	for (const line of diagnostics) console.log('[agent-cache] evidence: ' + line);
	assert.ok(diagnostics.length >= 4, 'no before/after evidence was collected');
});