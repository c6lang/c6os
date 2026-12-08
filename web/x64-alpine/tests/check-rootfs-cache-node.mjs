#!/usr/bin/env node
/*
 * check-rootfs-cache-node.mjs — offline tests for the rootfs DISTRIBUTION layer
 * (`web/x64-alpine/web/rootfs-cache.mjs`), the manifest it reads
 * (`web/x64-alpine/rootfs-version.json`), the publish tool that writes that
 * file (`tools/x64-rootfs-publish.mjs`) and the deploy wiring that stopped
 * shipping the container itself.
 *
 * The claim under test, in the user's words: "第二次启动只比对版本号，版本一致就
 * 直接用 OPFS 里的缓存，完全不重复下载".  Everything below runs with no browser,
 * no network and no docker: an in-memory fake Origin Private File System (the
 * same subset `image-cache.test.mjs`/`agent-cache.test` model — a
 * StorageManager with ONLY `getDirectory()`), a counting fake fetch, and real
 * gzip bytes built with node:zlib.
 *
 * Run:
 *   node web/x64-alpine/tests/check-rootfs-cache-node.mjs
 *   node tools/ci/run-node-suites.mjs --only rootfs-cache
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
	ROOTFS_CACHE_VERSION,
	ROOTFS_DIR_NAME,
	ROOTFS_MANIFEST_FORMAT,
	createRootfsCache,
	decideRootfs,
	loadRootfsImage,
	parseRootfsManifest,
	rootfsFileName,
	sha256Hex,
} from '../web/rootfs-cache.mjs';
import { formatAssetRow } from '../web/load-progress.mjs';
import { classifyUrl } from '../../../tools/x64-rootfs-publish.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const PAGE = path.join(REPO, 'web', 'x64-alpine');
const MANIFEST_FILE = path.join(PAGE, 'rootfs-version.json');
const CONTAINER_FILE = path.join(PAGE, 'image', 'image-uya.c6img.gz');

const decoder = new TextDecoder('utf8');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const ASSET_URL = 'https://storage.test/rootfs/image.c6img.gz';
const MIRROR_URL = 'https://raw.githubusercontent.com/o/r/tag/image.c6img.gz';
const MANIFEST_URL = 'https://page.test/c6os/rootfs-version.json';

/* -------------------------------------------------------------------------- */
/* The fixture: a small gzip "container" (two gzip members, so inflate gives   */
/* back exactly what was downloaded) and the manifest that describes it.       */
/* -------------------------------------------------------------------------- */

function makeAsset(seed = 7, size = 4096) {
	const container = new Uint8Array(size);
	for (let i = 0; i < size; i += 1) container[i] = (i * 31 + seed) & 0xff;
	const gz = gzipSync(Buffer.concat([
		Buffer.from(container.subarray(0, size / 2)),
		Buffer.from(container.subarray(size / 2)),
	]));
	return { container, gz, encoding: 'gzip' };
}

function assetDoc(asset, over = {}) {
	return {
		slot: 'default',
		version: 'v1',
		sha256: sha256(asset.gz),
		bytes: asset.gz.byteLength,
		encoding: 'gzip',
		urls: [asset.url || ASSET_URL],
		...over,
	};
}

function manifestDoc(asset, over = {}) {
	return JSON.stringify({
		format: ROOTFS_MANIFEST_FORMAT,
		assets: [assetDoc(asset, over)],
	});
}

/* -------------------------------------------------------------------------- */
/* Fake OPFS: StorageManager -> root -> our directory.                         */
/* -------------------------------------------------------------------------- */

class FakeFile {
	constructor(bytes) { this.bytes = bytes; }
	get size() { return this.bytes.byteLength; }
	async arrayBuffer() { return this.bytes.slice().buffer; }
	async text() { return decoder.decode(this.bytes); }
}

class FakeHandle {
	constructor(dir, name, io) { this.dir = dir; this.name = name; this.io = io; }
	async getFile() {
		const bytes = this.dir.files.get(this.name);
		if (bytes === undefined) throw nameError(this.name);
		return new FakeFile(bytes);
	}
	async createWritable() { return new FakeWritable(this.dir, this.name, this.io); }
}

function nameError(name) {
	const err = new Error('NotFoundError: ' + name);
	err.name = 'NotFoundError';
	return err;
}

class FakeWritable {
	constructor(dir, name, io) {
		this.dir = dir;
		this.name = name;
		this.io = io;
		this.buffer = [];
		this.closed = false;
	}
	async write(chunk) {
		if (this.io.throwOnWrite) throw this.io.throwOnWrite;
		if (chunk && typeof chunk === 'object' && chunk.data instanceof FakeHandle) {
			/* WHAT CHROMIUM ACTUALLY DOES (measured, headless Chromium, against a
			 * 6,456,775 B OPFS file): `write({type:'write', data: <handle>})` does
			 * NOT throw and does NOT copy the file — it stores a ~29-byte
			 * structured-clone stub.  The fake models that, so a publish path that
			 * tried to be clever would fail HERE instead of only in a browser. */
			this.buffer.push(new TextEncoder().encode('[structured-clone-stub]'));
			this.io.handleWrites += 1;
			return;
		}
		if (typeof chunk === 'string') { this.buffer.push(new TextEncoder().encode(chunk)); return; }
		if (chunk instanceof ArrayBuffer) { this.buffer.push(new Uint8Array(chunk)); return; }
		if (ArrayBuffer.isView(chunk)) {
			this.buffer.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
			return;
		}
		throw new Error('fake OPFS write cannot accept this chunk');
	}
	async close() {
		const bytes = new Uint8Array(this.buffer.reduce((n, b) => n + b.byteLength, 0));
		let at = 0;
		for (const part of this.buffer) { bytes.set(part, at); at += part.byteLength; }
		/* Simulate a torn write: the file exists but is short. */
		if (this.io.truncateTo !== undefined && this.io.truncateTo >= 0) {
			this.dir.files.set(this.name, bytes.subarray(0, this.io.truncateTo));
		} else {
			this.dir.files.set(this.name, bytes);
		}
		this.io.writes += 1;
		this.closed = true;
	}
}

class FakeDir {
	constructor(io) {
		this.files = new Map();
		this.io = io;
	}
	async getFileHandle(name, options = {}) {
		if (!this.files.has(name) && !options.create) throw nameError(name);
		if (!this.files.has(name) && options.create) this.files.set(name, new Uint8Array(0));
		return new FakeHandle(this, name, this.io);
	}
	async removeEntry(name) {
		if (!this.files.has(name)) throw nameError(name);
		this.files.delete(name);
		this.io.removes += 1;
	}
	async *keys() { for (const name of this.files.keys()) yield name; }
}

class FakeRoot {
	constructor(io, dirs) { this.io = io; this.dirs = dirs; }
	async getDirectoryHandle(name, options = {}) {
		if (!this.dirs.has(name)) {
			if (!options.create) throw nameError(name);
			this.dirs.set(name, new FakeDir(this.io));
		}
		return this.dirs.get(name);
	}
}

function makeStorage() {
	const io = {
		writes: 0, removes: 0, handleWrites: 0,
		throwOnWrite: null, truncateTo: -1,
	};
	const dirs = new Map();
	const root = new FakeRoot(io, dirs);
	return {
		io, dirs,
		storage: { getDirectory: async () => root },
		created: () => dirs.has(ROOTFS_DIR_NAME),
		dir: () => dirs.get(ROOTFS_DIR_NAME),
	};
}

function makeCache(fake, options = {}) {
	return createRootfsCache({ storage: fake.storage, ...options });
}

/* Counting fetch: `requests` records every GET so "zero downloads" is a number,
 * not a promise. */
function makeNet(map) {
	const net = { requests: [], fail: new Set(), status: new Map() };
	for (const [pattern, value] of Object.entries(map)) {
		net.requests.push(pattern);
		if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
			net.status.set(pattern, value.status || 0);
		}
	}
	net.fetchText = async (url) => {
		network(net, url);
		const body = map[url];
		if (body === undefined) throw new Error('HTTP 404 Not Found: ' + url);
		return typeof body === 'string' ? body : decoder.decode(body);
	};
	net.fetchBytes = async (url) => {
		network(net, url);
		const body = map[url];
		if (body === undefined) throw new Error('HTTP 404 Not Found: ' + url);
		if (typeof body === 'string') throw new Error('HTTP 404 Not Found: ' + url);
		return body;
	};
	return net;
}

function network(net, url) {
	if (!net.calls) net.calls = [];
	net.calls.push(url);
	if (net.fail.has(url)) {
		const err = new Error('network error: offline');
		err.name = 'TypeError';
		throw err;
	}
	const status = net.status.get(url) || 0;
	if (status) throw new Error('HTTP ' + status + ' for ' + url);
}

function count(list, needle) {
	const calls = Array.isArray(list) ? list : (list && list.calls) || [];
	return calls.filter((url) => url.includes(needle)).length;
}

/* The "inspect" the Worker passes: inflate + would-parse.  The fake container is
 * raw bytes, so inflate only has to undo the gzip. */
async function inspect(bytes) {
	return gunzipSync(bytes);
}

async function boot(fake, net, asset, options = {}) {
	const events = { notes: [], warns: [] };
	/* The fake's URL map is shared, so a test can republish the manifest (a new
	 * version, a moved slot) between boots without rebuilding the fixture. */
	if (options.manifestText && fake.map) fake.map[MANIFEST_URL] = options.manifestText;
	const loaded = await loadRootfsImage({
		manifestUrl: MANIFEST_URL,
		slot: 'default',
		cache: makeCache(fake, options.cacheOptions || {}),
		fetchManifest: net.fetchText,
		fetchAsset: net.fetchBytes,
		inspect,
		note: (line) => events.notes.push(line),
		warn: (line) => events.warns.push(line),
		...options.over,
	});
	return { loaded, events };
}

/* -------------------------------------------------------------------------- */
/* 1. the manifest parser                                                      */
/* -------------------------------------------------------------------------- */

test('a well-formed manifest parses and keys its slots', () => {
	const asset = makeAsset();
	const parsed = parseRootfsManifest(manifestDoc(asset));
	assert.equal(parsed.ok, true, parsed.message);
	assert.equal(parsed.manifest.format, ROOTFS_MANIFEST_FORMAT);
	assert.equal(parsed.slots.default.version, 'v1');
	assert.equal(parsed.slots.default.bytes, asset.gz.byteLength);
	assert.deepEqual(parsed.slots.default.urls, [ASSET_URL]);
});

test('a single `url` string is accepted as one-element urls[]', () => {
	const doc = JSON.parse(manifestDoc(makeAsset()));
	delete doc.assets[0].urls;
	doc.assets[0].url = ASSET_URL;
	const parsed = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(parsed.ok, true, parsed.message);
	assert.deepEqual(parsed.slots.default.urls, [ASSET_URL]);
});

const MANIFEST_REJECTIONS = [
	['not JSON at all', 'nope', 'EMANIFESTJSON'],
	['not an object', '"a string"', 'EMANIFESTSHAPE'],
	['the wrong format', JSON.stringify({ format: 'other/1', assets: [] }), 'EMANIFESTFORMAT'],
	['no assets[]', JSON.stringify({ format: ROOTFS_MANIFEST_FORMAT, assets: [] }), 'EMANIFESTASSETS'],
	['assets is not a list', JSON.stringify({ format: ROOTFS_MANIFEST_FORMAT, assets: 3 }), 'EMANIFESTASSETS'],
];

test('a manifest that cannot be trusted is rejected with a stable code', () => {
	for (const [what, text, code] of MANIFEST_REJECTIONS) {
		const parsed = parseRootfsManifest(text);
		assert.equal(parsed.ok, false, 'expected rejection for ' + what);
		assert.equal(parsed.code, code, 'wrong code for ' + what + ': ' + parsed.message);
	}
});

test('every field the cache decision depends on is required', () => {
	const base = () => JSON.parse(manifestDoc(makeAsset()));
	const cases = [
		['slot', (doc) => { doc.assets[0].slot = 'Not A Slot!'; }, 'EMANIFESTSLOT'],
		['version', (doc) => { doc.assets[0].version = ''; }, 'EMANIFESTVERSION'],
		['sha256', (doc) => { doc.assets[0].sha256 = 'deadbeef'; }, 'EMANIFESTHASH'],
		['bytes', (doc) => { doc.assets[0].bytes = 0; }, 'EMANIFESTBYTES'],
		['encoding', (doc) => { doc.assets[0].encoding = 'zstd'; }, 'EMANIFESTENCODING'],
		['containerSha256Head', (doc) => {
			doc.assets[0].containerSha256Head = 'zz';
		}, 'EMANIFESTCSHA'],
		['half a container digest', (doc) => {
			doc.assets[0].containerSha256Head = 'a'.repeat(32);
		}, 'EMANIFESTCSHA'],
		['one containerSha256 key', (doc) => {
			doc.assets[0].containerSha256 = 'a'.repeat(64);
		}, 'EMANIFESTCSHA'],
		['containerBytes', (doc) => { doc.assets[0].containerBytes = -5; }, 'EMANIFESTCBYTES'],
		['urls', (doc) => { doc.assets[0].urls = []; }, 'EMANIFESTURL'],
	];
	for (const [field, mutate, code] of cases) {
		const doc = base();
		mutate(doc);
		const parsed = parseRootfsManifest(JSON.stringify(doc));
		assert.equal(parsed.ok, false, field + ' must be required');
		assert.equal(parsed.code, code, 'wrong code for ' + field + ': ' + parsed.message);
	}
});

test('the container digest is two 32-hex halves, joined at parse time', () => {
	/* WHY the split: one `containerSha256` key made an 89-codepoint line in
	 * rootfs-version.json, over the 80-codepoint ceiling, and JSON has no
	 * comment syntax to declare an exemption.  The manifest carries
	 * head+tail; the cache sees one 64-hex digest. */
	const head = 'f513f97fe0b0dbfd4c6005390abef12e';
	const tail = '551ec8372f94492c5a4483eeed03ed34';
	const doc = JSON.parse(manifestDoc(makeAsset(), {
		containerSha256Head: head, containerSha256Tail: tail,
	}));
	const parsed = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(parsed.ok, true, parsed.message);
	assert.equal(parsed.slots.default.containerSha256, head + tail,
		'the halves are joined into the 64-hex digest');
	delete doc.assets[0].containerSha256Head;
	delete doc.assets[0].containerSha256Tail;
	const none = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(none.ok, true, 'the digest stays optional: ' + none.message);
	assert.equal(none.slots.default.containerSha256, undefined,
		'no halves, no digest');
});

test('a URL list keeps a same-origin ./ path and anonymous https only', () => {
	const doc = JSON.parse(manifestDoc(makeAsset()));
	doc.assets[0].urls = ['ftp://host/file.gz', 'https://u:p@host/f', 'https://host/f?sig=abc'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTURL');
	doc.assets[0].urls = ['https://host/f.gz'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).ok, true);
	/* THE DEFAULT FORM: a same-origin relative path.  The single container ships
	 * in the same deploy, so its URL has no scheme and needs no CORS. */
	doc.assets[0].urls = ['./image/image-uya.c6img.gz'];
	const rel = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(rel.ok, true, rel.message);
	assert.deepEqual(rel.slots.default.urls, ['./image/image-uya.c6img.gz']);
	/* A path that escapes the page tree is not a same-origin page asset. */
	doc.assets[0].urls = ['../escape.c6img.gz'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTURL');
	doc.assets[0].urls = ['./image/a.c6img.gz?x=1'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTURL');
	/* devUrls keep their own (dev-origin-only) meaning and still refuse '..'. */
	doc.assets[0].urls = ['https://host/f.gz'];
	doc.assets[0].devUrls = ['./image/image-uya.c6img.gz', '../escape.gz'];
	const parsed = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(parsed.ok, true, parsed.message);
	assert.deepEqual(parsed.slots.default.devUrls, ['./image/image-uya.c6img.gz']);
});

test('plain http is refused, except on a loopback origin', () => {
	/* The one exception exists for a local test server standing in for GitHub
	 * storage (the browser E2E); a public manifest that names http is refused. */
	const doc = JSON.parse(manifestDoc(makeAsset()));
	doc.assets[0].urls = ['http://cdn.example.com/image.c6img.gz'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTURL',
		'plain http on a public host is not a download URL');
	doc.assets[0].urls = ['http://127.0.0.1:8099/c6os/image/image.c6img.gz'];
	const loop = parseRootfsManifest(JSON.stringify(doc));
	assert.equal(loop.ok, true, loop.message);
	assert.equal(loop.slots.default.urls[0], 'http://127.0.0.1:8099/c6os/image/image.c6img.gz');
	doc.assets[0].urls = ['http://localhost:8099/image.c6img.gz'];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).ok, true, 'localhost is loopback too');
});

test('the slot map needs a "default" and no duplicates', () => {
	const asset = makeAsset();
	const doc = JSON.parse(manifestDoc(asset));
	doc.assets = [{ ...doc.assets[0], slot: 'agent' }];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTNOSLOT');
	doc.assets = [doc.assets[0], doc.assets[0]];
	assert.equal(parseRootfsManifest(JSON.stringify(doc)).code, 'EMANIFESTDUP');
});

test('an oversized manifest is refused before it is parsed', () => {
	const padded = JSON.stringify({
		format: ROOTFS_MANIFEST_FORMAT,
		assets: [{ ...assetDoc(makeAsset()), pad: 'x'.repeat(70 * 1024) }],
	});
	assert.equal(parseRootfsManifest(padded).code, 'EMANIFESTSIZE');
});

/* -------------------------------------------------------------------------- */
/* 2. the decision table                                                       */
/* -------------------------------------------------------------------------- */

test('the cache decision is a version compare, and only that', () => {
	const asset = assetDoc(makeAsset());
	const row = { ...asset, savedAt: 1 };
	const cases = [
		['no row at all', { asset, row: null }, 'download', 'no-cache'],
		['version unchanged', { asset, row }, 'cache', 'version-match'],
		['version moved', { asset, row: { ...row, version: 'v0' } }, 'download', 'version-changed'],
		['version same, hash differs', { asset, row: { ...row, sha256: 'f'.repeat(64) } },
			'download', 'manifest-inconsistent'],
		['manifest unreadable, row exists', { asset: null, row }, 'cache-stale', 'manifest-unavailable'],
		['manifest unreadable, nothing cached', { asset: null, row: null }, 'error', 'no-manifest-no-cache'],
	];
	for (const [what, input, action, reason] of cases) {
		const decided = decideRootfs(input);
		assert.equal(decided.action, action, what + ' -> action');
		assert.equal(decided.reason, reason, what + ' -> reason');
		assert.ok(decided.message.length > 0, what + ' must explain itself');
	}
});

test('rootfsFileName is deterministic and filesystem-safe', () => {
	const asset = assetDoc(makeAsset(), { version: 'alpine:3.22 / r1' });
	const name = rootfsFileName(asset);
	assert.equal(name, rootfsFileName(asset));
	assert.ok(!/[ /]/.test(name), 'unsafe characters in ' + name);
	assert.ok(name.includes(asset.sha256), 'the name must carry the content hash');
});

/* -------------------------------------------------------------------------- */
/* 3. the OPFS store: atomic publish, version keys, self-healing               */
/* -------------------------------------------------------------------------- */

test('publish commits one row and leaves no staging file behind', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	const cache = makeCache(fake);
	const row = await cache.publish(doc, asset.gz, { url: ASSET_URL });
	assert.equal(row.version, 'v1');
	assert.equal(row.sha256, doc.sha256);
	assert.equal(row.bytes, asset.gz.byteLength);
	const dir = fake.dir();
	assert.equal(dir.files.get(row.file).byteLength, asset.gz.byteLength);
	for (const name of dir.files.keys()) {
		assert.ok(!name.endsWith('.part'), 'staging file left behind: ' + name);
	}
	/* index.json is the commit point and is written after the data file. */
	const index = JSON.parse(decoder.decode(dir.files.get('index.json')));
	assert.equal(index.version, ROOTFS_CACHE_VERSION);
	assert.equal(index.entries.length, 1);
});

test('a hash mismatch caches NOTHING (no half cache, no row)', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	const cache = makeCache(fake);
	/* The host delivers bytes that do not match the manifest (a truncated CDN
	 * object, a swapped asset): the verify-before-commit path must refuse. */
	const lie = { ...doc, sha256: 'a'.repeat(64) };
	await assert.rejects(() => cache.publish(lie, asset.gz), (err) => {
		assert.equal(err.code, 'EHASH', 'code');
		return true;
	});
	const dir = fake.dir();
	assert.equal(dir.files.has('index.json'), false, 'a row must not exist');
	for (const name of dir.files.keys()) {
		assert.ok(!name.endsWith('.part'), 'staging file left behind: ' + name);
	}
});

test('a torn staging write is caught by the on-disk verify', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	fake.io.truncateTo = Math.floor(asset.gz.byteLength / 2);
	const cache = makeCache(fake);
	await assert.rejects(() => cache.publish(doc, asset.gz), (err) => {
		assert.equal(err.code, 'ESTAGESIZE', 'code');
		return true;
	});
	assert.equal(fake.dir().files.has('index.json'), false);
});

/* Regression for the real-browser bug this suite could not see before: a host
 * that ACCEPTS `write({data: fileHandle})` but stores a stub instead of the
 * file must not end up with a stub in the cache.  The fake now behaves exactly
 * like headless Chromium, so this fails if publish ever goes back to trusting a
 * handle-to-handle copy. */
test('publish never trusts a handle-to-handle copy, even when the host accepts it', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	const cache = makeCache(fake);
	const row = await cache.publish(doc, asset.gz, { url: ASSET_URL });
	assert.equal(fake.io.handleWrites, 0,
		'publish must write bytes, not hand a FileSystemFileHandle to the writer');
	const stored = fake.dir().files.get(row.file);
	assert.equal(stored.byteLength, asset.gz.byteLength, 'the cache holds the real asset');
	assert.equal(await sha256Hex(stored), sha256(asset.gz), 'the cache holds THE asset');
	const hit = await cache.lookup('default');
	assert.equal(hit.row.file, row.file);
	assert.equal(decoder.decode(hit.bytes), decoder.decode(asset.gz));
});

test('a version bump over identical bytes rewrites NO data file', async () => {
	const asset = makeAsset();
	const fake = makeStorage();
	const cache = makeCache(fake);
	await cache.publish(assetDoc(asset, { version: 'v1' }), asset.gz, { url: ASSET_URL });
	const afterFirst = fake.io.writes;
	assert.ok(afterFirst >= 2, 'the first publish must write data + index');
	await cache.publish(assetDoc(asset, { version: 'v2' }), asset.gz, { url: ASSET_URL });
	assert.equal(fake.io.writes, afterFirst + 1,
		'only index.json may be written when the bytes are already cached');
	const hit = await cache.lookup('default');
	assert.equal(hit.row.version, 'v2');
});

test('the newest row per slot wins and older slots are capped', async () => {
	const fake = makeStorage();
	const cache = makeCache(fake, { maxEntries: 2 });
	const one = makeAsset(1);
	const two = makeAsset(2);
	const three = makeAsset(3);
	await cache.publish(assetDoc(one, { slot: 'default' }), one.gz, {});
	await cache.publish(assetDoc(two, { slot: 'agent', version: 'v2' }), two.gz, {});
	await cache.publish(assetDoc(three, { slot: 'other', version: 'v3' }), three.gz, {});
	const rows = await cache.entries();
	assert.equal(rows.length, 2, 'cap');
	assert.equal(rows.map((row) => row.version).sort().join(','), 'v2,v3',
		'the oldest slot is the one that goes');
	const dir = fake.dir();
	const dataFiles = [...dir.files.keys()].filter((name) => name.startsWith('rootfs-'));
	assert.equal(dataFiles.length, 2, 'the evicted container file must be gone');
});

test('lookup self-heals: missing file, short file, corrupt index', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	{
		const fake = makeStorage();
		const cache = makeCache(fake);
		const row = await cache.publish(doc, asset.gz, {});
		fake.dir().files.delete(row.file);
		assert.equal(await cache.lookup('default'), null, 'a missing file is not a hit');
		assert.equal((await cache.entries()).length, 0, 'and its row is pruned');
	}
	{
		const fake = makeStorage();
		const cache = makeCache(fake);
		const row = await cache.publish(doc, asset.gz, {});
		fake.dir().files.set(row.file, asset.gz.subarray(0, 10));
		assert.equal(await cache.lookup('default'), null, 'a short file is not a hit');
	}
	{
		const fake = makeStorage();
		const cache = makeCache(fake);
		await cache.publish(doc, asset.gz, {});
		fake.dir().files.set('index.json', new TextEncoder().encode('{ this is not json'));
		assert.equal(await cache.lookup('default'), null, 'a corrupt index is empty');
	}
	{
		/* A future schema version must not be read as today's cache. */
		const fake = makeStorage();
		const cache = makeCache(fake);
		await cache.publish(doc, asset.gz, {});
		const index = JSON.parse(decoder.decode(fake.dir().files.get('index.json')));
		index.version = ROOTFS_CACHE_VERSION + 1;
		fake.dir().files.set('index.json', new TextEncoder().encode(JSON.stringify(index)));
		assert.equal(await cache.lookup('default'), null, 'a foreign schema is empty');
	}
});

test('verifyCached catches a same-length tamper that a length check cannot', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	const cache = makeCache(fake, { verifyCached: true });
	const row = await cache.publish(doc, asset.gz, {});
	const bytes = fake.dir().files.get(row.file);
	bytes[3] ^= 0xff;
	assert.equal(await cache.lookup('default'), null, 'the hash must veto it');
	assert.equal((await cache.entries()).length, 0, 'and prune it');
	/* Without verifyCached the same file passes on length alone. */
	const lenient = makeCache(makeStorage());
	await lenient.publish(doc, asset.gz, {});
	assert.ok((await lenient.lookup('default')).bytes.byteLength === asset.gz.byteLength);
});

test('clear/remove report the OPFS states the boot distinguishes', async () => {
	const asset = makeAsset();
	const doc = assetDoc(asset);
	const fake = makeStorage();
	const cache = makeCache(fake);
	await cache.publish(doc, asset.gz, {});
	assert.equal(await cache.remove('default'), true);
	assert.equal(await cache.lookup('default'), null);
	assert.equal(await cache.clear(), true);
	const absent = createRootfsCache({ storage: { getDirectory: null } });
	assert.equal(await absent.clear(), null, 'no OPFS is null, not false');
	assert.equal(await absent.lookup('default'), null);
	assert.equal(await absent.publish(doc, asset.gz, {}), null);
});

test('a quota failure leaves the previous commit intact', async () => {
	const asset = makeAsset();
	const fake = makeStorage();
	const cache = makeCache(fake);
	const first = assetDoc(asset, { version: 'v1' });
	await cache.publish(first, asset.gz, {});
	const quorum = new Error('exceeded');
	quorum.name = 'QuotaExceededError';
	fake.io.throwOnWrite = quorum;
	const other = assetDoc(makeAsset(99), { version: 'v2' });
	await assert.rejects(() => cache.publish(other, other.__bytes || makeAsset(99).gz, {}));
	fake.io.throwOnWrite = null;
	const hit = await cache.lookup('default');
	assert.equal(hit.row.version, 'v1', 'the old commit still boots');
});

/* -------------------------------------------------------------------------- */
/* 4. the boot-time behaviour, counted in requests                             */
/* -------------------------------------------------------------------------- */

async function fixture(options = {}) {
	const asset = makeAsset();
	const doc = assetDoc(asset, options.docOver || {});
	const map = { [MANIFEST_URL]: options.manifestText ?? manifestDoc(asset, options.docOver), [ASSET_URL]: asset.gz };
	if (options.mirror) map[MIRROR_URL] = asset.gz;
	const fake = options.fake || makeStorage();
	fake.map = map;
	const net = makeNet(map);
	if (options.failUrls) for (const url of options.failUrls) net.fail.add(url);
	return { asset, doc, fake, net, map };
}

test('FIRST boot: one manifest GET, one asset GET, and the container is cached', async () => {
	const fx = await fixture();
	const { loaded } = await boot(fx.fake, fx.net, fx.asset);
	assert.equal(loaded.source, 'download');
	assert.equal(loaded.transferBytes, fx.asset.gz.byteLength);
	assert.equal(count(fx.net.calls, 'rootfs-version.json'), 1);
	assert.equal(count(fx.net.calls, 'image.c6img.gz'), 1);
	assert.equal(decoder.decode(loaded.container), decoder.decode(fx.asset.container));
});

test('SECOND boot: the version string matches, so ZERO asset requests', async () => {
	const fx = await fixture();
	await boot(fx.fake, fx.net, fx.asset);
	const before = (fx.net.calls || []).length;
	const second = await boot(fx.fake, fx.net, fx.asset);
	assert.equal(second.loaded.source, 'cache', 'source');
	assert.equal(second.loaded.transferBytes, 0, 'no bytes crossed the network');
	assert.equal(count(fx.net.calls.slice(before), 'image.c6img.gz'), 0,
		'the container must not be requested again');
	assert.equal(count(fx.net.calls.slice(before), 'rootfs-version.json'), 1,
		'and the only request is the version manifest');
	assert.equal(decoder.decode(second.loaded.container), decoder.decode(fx.asset.container),
		'the cached container is byte-identical');
	assert.match(second.loaded.message, /unchanged: using the OPFS copy/);
});

test('the loader row for a cache hit says OPFS, never "received"', () => {
	const row = formatAssetRow({
		id: 'firmware', loaded: 6456775, total: 6456775, measured: false,
		cached: true, done: true, ms: 12, rate: 0,
	});
	assert.match(row, /OPFS/, row);
	assert.doesNotMatch(row, /已接收/, row);
});

test('a version bump downloads exactly once more, and the new version is cached', async () => {
	const fx = await fixture();
	await boot(fx.fake, fx.net, fx.asset);
	const manifestV2 = manifestDoc(fx.asset, { version: 'v2' });
	const second = await boot(fx.fake, fx.net, fx.asset, {
		manifestText: manifestV2,
		over: {},
	});
	/* Same bytes, new version string: the download still happens (the manifest
	 * is the authority on what version this is), and the DATA file is reused. */
	assert.equal(second.loaded.source, 'download');
	assert.equal(count(fx.net.calls, 'rootfs-version.json'), 2);
	const third = await boot(fx.fake, fx.net, fx.asset, { manifestText: manifestV2 });
	assert.equal(third.loaded.source, 'cache');
	const rows = await makeCache(fx.fake).entries();
	/* Rows are per (slot, version): the version this boot replaced stays until
	 * the cap evicts it, which is what makes a rollback free. */
	assert.equal(rows.length, 2, 'both versions are recorded');
	assert.equal(rows[rows.length - 1].version, 'v2', 'the newest row wins');
});

test('offline with a cache: boot the cached version and SAY which one', async () => {
	const fx = await fixture();
	await boot(fx.fake, fx.net, fx.asset);
	fx.net.fail.add(MANIFEST_URL);
	const offline = await boot(fx.fake, fx.net, fx.asset);
	assert.equal(offline.loaded.source, 'cache-stale');
	assert.equal(offline.loaded.transferBytes, 0);
	assert.equal(offline.loaded.version, 'v1');
	assert.match(offline.loaded.notice, /manifest unavailable/i);
	assert.ok(offline.events.warns.length >= 1, 'the warning must be reported, not swallowed');
	assert.equal(offline.loaded.bytes.byteLength > 0, true, 'the container still boots');
});

test('offline with NO cache: a typed error, and no silent in-repo fallback', async () => {
	const fx = await fixture();
	fx.net.fail.add(MANIFEST_URL);
	await assert.rejects(() => boot(fx.fake, fx.net, fx.asset), (err) => {
		assert.equal(err.code, 'ENOROOTFS', 'code');
		assert.match(err.message, /no rootfs manifest and nothing cached/, err.message);
		return true;
	});
	assert.equal(count(fx.net.calls, 'image.c6img.gz'), 0,
		'nothing may reach for the in-tree container from here');
});

test('a dead asset URL with a cache degrades to the cache; without one it errors', async () => {
	const withCache = await fixture();
	await boot(withCache.fake, withCache.net, withCache.asset);
	withCache.net.fail.add(ASSET_URL);
	/* The version moved, so the download is attempted; it fails, and the row
	 * this origin already has boots instead. */
	const bumped = await boot(withCache.fake, withCache.net, withCache.asset, {
		manifestText: manifestDoc(withCache.asset, { version: 'v2' }),
	});
	assert.equal(bumped.loaded.source, 'cache-stale');
	assert.match(bumped.loaded.notice, /download failed/, bumped.loaded.notice);

	const cold = await fixture();
	cold.net.fail.add(ASSET_URL);
	await assert.rejects(() => boot(cold.fake, cold.net, cold.asset), (err) => {
		assert.equal(err.code === 'ENOROOTFS' || err.code === 'EDOWNLOAD' || /network error/.test(err.message), true,
			'expected a download failure, got ' + err.code + ': ' + err.message);
		return true;
	});
});

test('a corrupt download is never cached, and the next boot retries', async () => {
	const fx = await fixture();
	/* Same length, different bytes: the size gate passes, the sha256 gate must
	 * still refuse it (a swapped CDN object is the realistic failure).  Copy
	 * first: Buffer#slice is a VIEW, so flipping a bit would corrupt the
	 * fixture's own bytes and the "retry" below would still fail. */
	const lie = Buffer.from(fx.asset.gz);
	lie[lie.length >> 1] ^= 0xff;
	fx.map[ASSET_URL] = lie;
	await assert.rejects(() => boot(fx.fake, fx.net, fx.asset), (err) => {
		assert.equal(err.code, 'EHASH', 'code');
		return true;
	});
	assert.equal((await makeCache(fx.fake).entries()).length, 0, 'nothing was committed');
	const before = fx.net.calls.length;
	fx.map[ASSET_URL] = fx.asset.gz;
	const retry = await boot(fx.fake, fx.net, fx.asset);
	assert.equal(retry.loaded.source, 'download', 'the bad cache did not poison the slot');
	assert.equal(fx.net.calls.length > before, true);
});

test('a download whose LENGTH disagrees with the manifest is refused too', async () => {
	const fx = await fixture();
	/* A different-length object is the truncated-upload failure mode. */
	const short = makeAsset(3, 2048);
	fx.map[ASSET_URL] = short.gz;
	await assert.rejects(() => boot(fx.fake, fx.net, fx.asset), (err) => {
		assert.equal(err.code, 'ESIZE', 'code');
		return true;
	});
	assert.equal((await makeCache(fx.fake).entries()).length, 0, 'nothing was committed');
});

test('mirrors: a 404 on one URL falls through to the next, still one download', async () => {
	const asset = makeAsset();
	const fake = makeStorage();
	const map = {
		[MANIFEST_URL]: manifestDoc(asset, { urls: ['https://dead.test/image.c6img.gz', MIRROR_URL] }),
		[MIRROR_URL]: asset.gz,
	};
	const net = makeNet(map);
	const loaded = await loadRootfsImage({
		manifestUrl: MANIFEST_URL, slot: 'default',
		cache: makeCache(fake), fetchManifest: net.fetchText, fetchAsset: net.fetchBytes,
		inspect, warn: () => {}, note: () => {},
	});
	assert.equal(loaded.source, 'download');
	assert.equal(loaded.url, MIRROR_URL, 'the url that answered is the one recorded');
	assert.equal(count(net.calls, 'dead.test'), 1);
	assert.equal(count(net.calls, 'raw.githubusercontent.com'), 1);
	/* And the warm boot costs nothing on either mirror. */
	const again = await loadRootfsImage({
		manifestUrl: MANIFEST_URL, slot: 'default',
		cache: makeCache(fake), fetchManifest: net.fetchText, fetchAsset: net.fetchBytes,
		inspect, warn: () => {}, note: () => {},
	});
	assert.equal(again.source, 'cache');
	assert.equal(count(net.calls.slice(3), 'image.c6img.gz'), 0);
});

test('a relative asset url is resolved against the MANIFEST url', async () => {
	/* The manifest names './image/image-uya.c6img.gz'; the manifest itself is
	 * fetched from an absolute URL, so that is the base.  Resolving it against
	 * the page origin instead would 404 the moment the page sits under a
	 * /<repo>/ prefix. */
	const asset = makeAsset();
	const fake = makeStorage();
	const resolved = 'https://page.test/c6os/image/image-uya.c6img.gz';
	const manifestText = manifestDoc(asset,
		{ urls: ['./image/image-uya.c6img.gz'] });
	const map = { [MANIFEST_URL]: manifestText, [resolved]: asset.gz };
	const net = makeNet(map);
	const loaded = await loadRootfsImage({
		manifestUrl: MANIFEST_URL, slot: 'default',
		cache: makeCache(fake), fetchManifest: net.fetchText,
		fetchAsset: net.fetchBytes,
		inspect, warn: () => {}, note: () => {},
	});
	assert.equal(loaded.source, 'download');
	assert.equal(loaded.url, resolved, 'resolved against the manifest URL');
	assert.equal(count(net.calls, 'image-uya.c6img.gz'), 1,
		'exactly one asset GET');
	const again = await loadRootfsImage({
		manifestUrl: MANIFEST_URL, slot: 'default',
		cache: makeCache(fake), fetchManifest: net.fetchText,
		fetchAsset: net.fetchBytes,
		inspect, warn: () => {}, note: () => {},
	});
	assert.equal(again.source, 'cache', 'the second boot reads OPFS');
	assert.equal(count(net.calls, 'image-uya.c6img.gz'), 1,
		'and costs no asset GET');
});

test('no OPFS at all: every boot downloads, and says so', async () => {
	const fx = await fixture();
	const noStorage = { io: null, dirs: new Map(), storage: null, created: () => false };
	const first = await boot(noStorage, fx.net, fx.asset);
	assert.equal(first.loaded.source, 'download');
	const second = await boot(noStorage, fx.net, fx.asset);
	assert.equal(second.loaded.source, 'download', 'without OPFS there is nothing to reuse');
	assert.equal(count(fx.net.calls, 'image.c6img.gz'), 2);
	assert.ok(second.events.warns.some((line) => /no OPFS/.test(line)),
		'the reason must be in the warning: ' + second.events.warns.join(' | '));
});

test('a rollback to a still-cached version costs zero bytes', async () => {
	const fx = await fixture();
	await boot(fx.fake, fx.net, fx.asset);
	/* v2 with different bytes... */
	const other = makeAsset(42);
	fx.map[ASSET_URL] = other.gz;
	await boot(fx.fake, fx.net, fx.asset, { manifestText: manifestDoc(other, { version: 'v2' }) });
	const before = fx.net.calls.length;
	/* ...and the manifest points back at v1, which the cap kept. */
	const back = await boot(fx.fake, fx.net, fx.asset, { manifestText: manifestDoc(fx.asset, { version: 'v1' }) });
	assert.equal(back.loaded.source, 'cache', 'v1 is still on disk');
	assert.equal(fx.net.calls.length, before + 1, 'one manifest GET, zero asset GETs');
});

/* -------------------------------------------------------------------------- */
/* 5. the shipped manifest and the wiring that makes it the default            */
/* -------------------------------------------------------------------------- */

test('the committed rootfs-version.json describes the container in this tree', async () => {
	const gz = await readFile(CONTAINER_FILE);
	const text = await readFile(MANIFEST_FILE, 'utf8');
	const parsed = parseRootfsManifest(text);
	assert.equal(parsed.ok, true, parsed.message);
	const asset = parsed.slots.default;
	assert.equal(asset.bytes, gz.byteLength,
		'manifest bytes != image-uya.c6img.gz size');
	assert.equal(asset.sha256, sha256(gz),
		'manifest sha256 != image-uya.c6img.gz sha256');
	const container = gunzipSync(gz);
	if (asset.containerBytes !== undefined) {
		assert.equal(asset.containerBytes, container.byteLength, 'containerBytes');
	}
	if (asset.containerSha256 !== undefined) {
		assert.equal(asset.containerSha256, sha256(container), 'containerSha256');
	}
	assert.match(asset.version, /^[a-z0-9][a-z0-9._-]{2,63}$/, 'version shape');
	assert.equal(asset.format, 'c6os-x64-alpine-image/2', 'the slot must name a /2 container');
});

test('every published URL is a same-origin path or an anonymous CORS address',
	async () => {
		const parsed = parseRootfsManifest(await readFile(MANIFEST_FILE, 'utf8'));
		assert.equal(parsed.manifest.assets.length, 1,
			'the single-file container is exactly one slot');
		for (const asset of parsed.manifest.assets) {
			let readable = 0;
			for (const url of asset.urls) {
				const verdict = classifyUrl(url);
				assert.equal(verdict.ok, true, url + ': ' + verdict.reason);
				if (verdict.cors) readable += 1;
			}
			assert.ok(readable >= 1,
				'the page needs at least one fetchable URL');
		}
		/* Same-origin is the DEFAULT, not a fallback: the container ships next
		 * to this manifest, so the first URL is the relative path that resolves
		 * to the staged copy. */
		assert.equal(parsed.slots.default.urls[0], './image/image-uya.c6img.gz');
		assert.equal(classifyUrl(parsed.slots.default.urls[0]).sameOrigin, true);
	});

test('the publish tool refuses a GitHub Release download URL', () => {
	/* Measured 2026-12-08: the final hop sends no Access-Control-Allow-Origin,
	 * so a manifest that named one would describe bytes no browser can fetch. */
	const verdict = classifyUrl(
		'https://github.com/c6lang/c6os/releases/download/v1/image.c6img.gz');
	assert.equal(verdict.ok, false);
	assert.match(verdict.reason, /Access-Control-Allow-Origin/);
	assert.equal(classifyUrl('./image/image-uya.c6img.gz').ok, true);
	assert.equal(classifyUrl('../escape.c6img.gz').ok, false);
});

test('the page, the Worker and the deploy agree on the new distribution', async () => {
	const [html, pageJs, workerJs, buildJs, pagesYml] = await Promise.all([
		readFile(path.join(PAGE, 'index.html'), 'utf8'),
		readFile(path.join(PAGE, 'web', 'page.js'), 'utf8'),
		readFile(path.join(PAGE, 'web', 'worker.js'), 'utf8'),
		readFile(path.join(REPO, 'tools', 'wasm-browser', 'build-x64-alpine.mjs'), 'utf8'),
		readFile(path.join(REPO, '.github', 'workflows', 'pages.yml'), 'utf8'),
	]);
	assert.match(html, /rootfsVersionUrl:\s*'\.\/rootfs-version\.json'/, 'index.html');
	assert.match(html, /rootfsSlot:\s*'default'/, 'index.html slot');
	assert.match(pageJs, /rootfs:\s*PAGE\.rootfsVersionUrl/, 'page.js resolves the manifest');
	assert.match(pageJs, /rootfsVersionUrl:\s*defaultImage\s*\?\s*defaultImage\.manifestUrl/,
		'page.js sends it');
	assert.match(workerJs, /from '\.\/rootfs-cache\.mjs'/, 'worker.js imports the layer');
	assert.match(workerJs, /if \(message\.rootfsVersionUrl\) return loadRootfsFirmware/,
		'worker.js prefers the manifest path');
	assert.match(workerJs, /function rootfsDevAllowed/, 'worker.js gates the dev fallback');
	/* Staging: ONE container plus the manifest, in both gates. */
	assert.match(buildJs, /\['rootfs-version\.json',\s*'rootfs-version\.json'\]/, 'staged');
	assert.match(buildJs,
		/\['image\/image-uya\.c6img\.gz',\s*'image\/image-uya\.c6img\.gz'\]/,
		'the single container is staged');
	assert.ok(
		!/\['image\/image\.c6img\.gz',\s*'image\/image\.c6img\.gz'\]/
			.test(buildJs)
		&& !/\['image\/image-agent\.c6img\.gz'/.test(buildJs),
		'no second container is staged');
	assert.match(buildJs, /'rootfs-version\.json',\n\]/, 'REQUIRED');
	assert.match(buildJs,
		/const banned of \[[^\]]*image\/image\.c6img\.gz[^\]]*\]/,
		'the build forbids the superseded containers in dist');
	assert.equal(
		pagesYml.split('\n')
			.filter((line) => /^\s+image\/image-uya\.c6img\.gz\s*\\?$/.test(line))
			.length, 2,
		'pages.yml requires the single container in BOTH gates');
	assert.equal(pagesYml.split('\n').filter((line) => /^\s+rootfs-version\.json\s*$/.test(line)).length, 2,
		'pages.yml requires the manifest in BOTH gates');
});

test('the cache directory is private to this layer and versioned', () => {
	const fake = makeStorage();
	const cache = makeCache(fake);
	assert.equal(cache.dirName, ROOTFS_DIR_NAME);
	assert.equal(cache.maxEntries, 2, 'the default holds the current + previous version');
	assert.equal(ROOTFS_DIR_NAME, 'c6os-rootfs');
});
