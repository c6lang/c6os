/*
 * agent-cache.mjs — keep the INFLATED wasm-delivery assets (today: the
 * uya-agent TUI module, `uya-agent-tui.wasm.gz`) in Origin Private File
 * System (OPFS), so a page reload restores the 172.9 MB module from disk
 * instead of re-downloading 15.0 MB and re-inflating it for several seconds.
 *
 * Why OPFS: the page is served from a static host (GitHub Pages) with no
 * server and no content-encoding negotiation, so `fetch()` downloads the
 * `.gz` as an ordinary application/gzip file and the page inflates it with
 * `DecompressionStream('gzip')`.  The bytes are deterministic for a given
 * asset, so the inflate (and the transfer) is pure waste on a reload.  OPFS
 * writes the inflated bytes to disk once and reads them back cheaply;
 * localStorage/IndexedDB are a poor fit for a 165 MB binary blob.  OPFS is
 * origin-private: the data belongs to this page's origin, is never uploaded
 * anywhere, and "clear site data" in the browser removes it.  The cache is a
 * convenience only — when OPFS is missing or full the caller falls back to
 * the pre-existing behaviour (fetch + inflate on every load) and must still
 * boot.
 *
 * The browser API shape matters: `navigator.storage` is a StorageManager with
 * `getDirectory()`, which returns the OPFS *root* handle; `getDirectoryHandle`
 * exists on that root (and on any directory handle), NOT on the StorageManager.
 * The Node fake in `tests/check-agent-cache-node.mjs` models exactly that.
 *
 * Contract (all methods are async and never throw into the caller):
 *   put({ url, label, bytes, gzBytes, gzSha256, inflateMs, etag, lastModified })
 *        -> row on success, null on any failure/invalid bytes/quota.
 *   get(key, expect?)  -> { key, url, label, bytes, meta } or null.
 *   has(key)           -> true when a usable ROW exists (index only, no file
 *                         read): lets a caller skip its network revalidation
 *                         probe when nothing is cached.
 *   clear()            -> true when removed (or absent), null when OPFS is
 *                         unavailable, false on an unexpected error.
 *
 * IDENTITY / THE "STALE AGENT AFTER A DEPLOY" PROBLEM
 * ---------------------------------------------------
 * The delivery URL is NOT content-addressed (`./build/uya-agent-tui.wasm.gz`),
 * so the URL alone cannot prove that the bytes on disk are the bytes the
 * deploy ships.  Two mechanisms keep a stale module from ever being loaded:
 *
 *   - the cache key identifies the delivery SLOT, and the row records what
 *     asset occupied it: `gzSha256` (SHA-256 of the gzip bytes), `gzBytes`
 *     (their length), plus the HTTP validators `etag` / `lastModified` when
 *     the response had them;
 *   - `get(key, expect)` restores a row only when EVERY field the caller
 *     expects matches the recorded one.  A field the caller supplies but the
 *     row does not record is a mismatch ("unknown" is never "unchanged").
 *     A mismatch returns null, so the caller fetches + inflates + re-stores
 *     (which overwrites this slot, validators included).
 *
 * THE PRODUCER MUST RECORD WHAT THE CONSUMER WILL CHECK
 * ----------------------------------------------------
 * "Unknown is never unchanged" is the right rule for safety, but it makes the
 * store side load-bearing: a caller that puts() bytes WITHOUT the validators
 * its own get() will later demand has built a cache that is written on every
 * load and read on none.  That is not hypothetical -- it was the bug in
 * `worker.js::loadAgentAsset()`: it stored the inflated module with no
 * `etag`/`lastModified`, while `lookupCachedGzip()` (adapter.mjs) revalidated
 * with a HEAD whose real ETag could never equal the recorded ''.  Every reload
 * re-validated, missed, re-downloaded, re-inflated and re-stored -- forever,
 * silently, because a cache miss is not an error.  If you add a caller here,
 * pass every validator you have to put(): the row is only as revalidatable as
 * what you recorded in it.
 *
 * Typical caller flow (adapter.mjs `lookupCachedGzip` / `storeCachedGzip`):
 *   key = agentCacheKey({ url })            // the slot
 *   has(key) ? get(key, { url, etag, lastModified, gzBytes }) : fetch+inflate
 * With no URL (in-memory `gzBytes` source, Node tests) the key is
 * `sha256('gzip:' + gzSha256)` instead: the gzip bytes ARE the identity, so a
 * changed asset is a different key and therefore a natural miss.
 *
 * Storage layout inside the origin-private directory `c6os-agents/`:
 *   agent-<key>.wasm    the INFLATED module bytes
 *   index.json          { version: AGENT_CACHE_VERSION, entries: [ ... ] }, last
 *
 * Writing the index last is what makes an interrupted put harmless: a module
 * file with no row is an orphan that get() never considers, and a corrupt or
 * half-written index is treated as incompatible and discarded.  Rows whose
 * `cacheVersion` is not this one are pruned, so bumping AGENT_CACHE_VERSION
 * (or the module's own format, by passing a different `cacheVersion`) evicts
 * old entries instead of loading them.
 *
 * The module has no dependencies (no network, no DOM, no side effects at
 * import time), so it runs unchanged in the page, in a Worker and in Node
 * (the tests pass a fake OPFS).
 */

const DIR_NAME = 'c6os-agents';
const INDEX_NAME = 'index.json';
const FILE_PREFIX = 'agent-';
const FILE_SUFFIX = '.wasm';
/* One delivery slot per page today (the single uya-agent module).  The
 * inflated module is ~165 MB, so the cap is deliberately small: a second URL
 * must not silently double the disk use. */
const DEFAULT_MAX_ENTRIES = 1;

/** Schema version of index.json / of each row.  Bump only with a migration. */
export const AGENT_CACHE_VERSION = 1;

/* One `write()` per this many module bytes.  A 172.9 MB module is written as
 * ~22 chunks instead of one 172.9 MB write: a single huge write has to be
 * copied whole through the File System Access stream, and when it fails (quota
 * is the realistic failure for 165 MiB) the error costs the ENTIRE module
 * rather than the chunk that hit the limit, with nothing to retry from.  A
 * multiple of 64 KiB so no chunk straddles an OPFS segment boundary badly. */
const WRITE_CHUNK_BYTES = 8 * 1024 * 1024;

const textEncoder = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;

/** Monotonic-ish clock for durations; falls back to Date.now() off-DOM. */
export function now() {
	return typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now();
}

/** Normalise Buffer / Uint8Array / TypedArray / ArrayBuffer to Uint8Array. */
function toBytes(value, what) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error(`${what} must be a Uint8Array/Buffer/ArrayBuffer`);
}

/** Same as toBytes but passes Blob/string through (a writable accepts them). */
function bytesOf(value) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return value;
}

function fileName(key) {
	return FILE_PREFIX + key + FILE_SUFFIX;
}

function asNonNegativeInt(value, fallback = 0) {
	return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function hex(bytes) {
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

/**
 * SHA-256 of some bytes as lowercase hex.  Exported because callers and tests
 * must derive the same digests the cache keys on (and because the gzip
 * identity is a caller-visible value, recorded in the index).
 */
export async function sha256Hex(bytes) {
	const subtle = globalThis.crypto && globalThis.crypto.subtle;
	if (!subtle || typeof subtle.digest !== 'function') {
		throw new Error('crypto.subtle.digest is unavailable');
	}
	return hex(new Uint8Array(await subtle.digest('SHA-256', toBytes(bytes, 'bytes'))));
}

/**
 * The cache key for one delivery slot.
 *
 *   { url }                    -> the slot key (`sha256('url:' + url)`), used
 *                                 when the asset is addressed by URL and its
 *                                 bytes are not known before the fetch;
 *   { gzSha256 }               -> `sha256('gzip:' + gzSha256)`, used when the
 *                                 gzip bytes are in hand (in-memory source),
 *                                 so a different asset is a different key.
 *
 * Returns null when neither is usable (the caller then simply does not cache).
 */
export async function agentCacheKey({ url = '', gzSha256 = '' } = {}) {
	try {
		if (typeof url === 'string' && url.length > 0) {
			return await sha256Hex(textEncoder.encode('url:' + url));
		}
		if (typeof gzSha256 === 'string' && HEX64.test(gzSha256)) {
			return await sha256Hex(textEncoder.encode('gzip:' + gzSha256));
		}
	} catch {
		/* crypto.subtle unavailable: caching is optional, never fatal. */
	}
	return null;
}

/** A row from index.json.  A row with a usable key is returned even when its
 * version fields are missing, so the caller can prune its file. */
function validateRow(row) {
	if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
	if (typeof row.key !== 'string' || !HEX64.test(row.key)) return null;
	return {
		key: row.key,
		cacheVersion: row.cacheVersion,
		url: typeof row.url === 'string' ? row.url : '',
		label: typeof row.label === 'string' && row.label.length > 0 ? row.label : row.key,
		gzSha256: typeof row.gzSha256 === 'string' ? row.gzSha256 : '',
		gzBytes: asNonNegativeInt(row.gzBytes),
		size: Number.isSafeInteger(row.size) ? row.size : -1,
		inflateMs: Number.isFinite(row.inflateMs) && row.inflateMs >= 0 ? row.inflateMs : 0,
		etag: typeof row.etag === 'string' ? row.etag : '',
		lastModified: typeof row.lastModified === 'string' ? row.lastModified : '',
		at: Number.isFinite(row.at) ? row.at : 0,
	};
}

/* Fields `get(key, expect)` compares.  Anything else in `expect` is ignored. */
const EXPECT_FIELDS = ['url', 'gzSha256', 'gzBytes', 'size', 'etag', 'lastModified'];

/**
 * Create a cache handle.  `storage` is a StorageManager (`navigator.storage`);
 * pass `null` to make every operation a no-op that returns null, which is
 * exactly the "OPFS unavailable" behaviour.
 *
 * `cacheVersion` is injectable only so tests can simulate a future bump
 * (production always uses the imported constant).
 */
export function createAgentCache({
	storage = globalThis.navigator?.storage,
	dirName = DIR_NAME,
	maxEntries = DEFAULT_MAX_ENTRIES,
	cacheVersion = AGENT_CACHE_VERSION,
} = {}) {
	const acceptedCacheVersion = Number.isSafeInteger(cacheVersion) && cacheVersion > 0
		? cacheVersion
		: AGENT_CACHE_VERSION;
	const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
	/* Last successfully opened directory.  Reads do not create it: merely
	 * booting the page must not leave an empty `c6os-agents/` behind, and a
	 * missing directory is a normal "nothing cached" answer. */
	let cachedDir = null;

	/* StorageManager -> OPFS root -> our directory.  `getDirectory` is the only
	 * entry point the StorageManager has; `getDirectoryHandle` lives on the
	 * returned root handle. */
	async function dirForRead() {
		if (!storage || typeof storage.getDirectory !== 'function') return null;
		if (cachedDir) return cachedDir;
		try {
			const root = await storage.getDirectory();
			cachedDir = await root.getDirectoryHandle(dirName);
			return cachedDir;
		} catch {
			return null;
		}
	}

	async function dirForWrite() {
		if (!storage || typeof storage.getDirectory !== 'function') return null;
		const root = await storage.getDirectory();
		const dir = await root.getDirectoryHandle(dirName, { create: true });
		cachedDir = dir;
		return dir;
	}

	/* Read the index.  `compatible` is false when the schema version is not
	 * this one or the document is corrupt: such a cache is not migrated, it is
	 * cleared by the caller.  A missing index is a normal empty cache. */
	async function readIndex(dir) {
		let text;
		try {
			const handle = await dir.getFileHandle(INDEX_NAME);
			text = await (await handle.getFile()).text();
		} catch {
			return { compatible: true, rows: [] };
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { compatible: false, rows: [] };
		}
		if (
			parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ||
			parsed.version !== acceptedCacheVersion || !Array.isArray(parsed.entries)
		) {
			return { compatible: false, rows: [] };
		}
		const rows = [];
		for (const raw of parsed.entries) {
			const row = validateRow(raw);
			if (row) rows.push(row);
		}
		return { compatible: true, rows };
	}

	async function writeIndex(dir, rows) {
		const handle = await dir.getFileHandle(INDEX_NAME, { create: true });
		const writable = await handle.createWritable();
		try {
			await writable.write(textEncoder.encode(JSON.stringify({
				version: acceptedCacheVersion,
				entries: rows,
			})));
		} finally {
			/* close() is what commits; on an error it still releases the stream. */
			await writable.close();
		}
	}

	async function writeModule(dir, key, bytes) {
		const handle = await dir.getFileHandle(fileName(key), { create: true });
		const writable = await handle.createWritable();
		try {
			const data = bytesOf(bytes);
			/* A BigInt64-length Blob/string has no chunking arithmetic we can do
			 * here; pass it through whole, exactly as before. */
			const total = typeof data.byteLength === 'number' ? data.byteLength : 0;
			if (!total || total <= WRITE_CHUNK_BYTES) {
				await writable.write(data);
			} else {
				const view = data instanceof Uint8Array
					? data
					: new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
				for (let offset = 0; offset < total; offset += WRITE_CHUNK_BYTES) {
					await writable.write(view.subarray(offset, Math.min(total, offset + WRITE_CHUNK_BYTES)));
				}
			}
		} finally {
			await writable.close();
		}
	}

	async function removeFile(dir, key) {
		try {
			await dir.removeEntry(fileName(key));
		} catch {
			/* Already gone is the desired state. */
		}
	}

	/* Delete every cache-owned file (module + index) but keep the directory. */
	async function removeAll(dir) {
		const names = [];
		try {
			for await (const name of dir.keys()) {
				if (name === INDEX_NAME || (name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX))) {
					names.push(name);
				}
			}
		} catch {
			return;
		}
		for (const name of names) {
			try {
				await dir.removeEntry(name);
			} catch {
				/* Keep clearing the rest. */
			}
		}
	}

	async function pruneRow(dir, key) {
		try {
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return;
			}
			await removeFile(dir, key);
			await writeIndex(dir, index.rows.filter((row) => row.key !== key));
		} catch {
			/* Best-effort self-heal; a later call retries. */
		}
	}

	/* Rows that can never be restored under the current schema are dropped
	 * (and their files deleted) on the next write. */
	async function dropIncompatible(dir, rows, keepKey) {
		const kept = [];
		for (const row of rows) {
			if (row.key === keepKey) continue;
			if (row.cacheVersion !== acceptedCacheVersion) {
				await removeFile(dir, row.key);
				continue;
			}
			kept.push(row);
		}
		return kept;
	}

	/** True when `expect` describes exactly the row we have. */
	function matches(row, expect) {
		if (expect === null || typeof expect !== 'object') return true;
		for (const field of EXPECT_FIELDS) {
			if (!(field in expect)) continue;
			const want = expect[field];
			/* The caller only passes validators it actually has; an empty one
			 * carries no information and must not veto a good entry. */
			if (want === undefined || want === null || want === '') continue;
			if (field === 'gzBytes' || field === 'size') {
				if (!Number.isSafeInteger(want) || want <= 0) continue;
				if (row[field] !== want) return false;
				continue;
			}
			if (typeof want === 'string') {
				if (row[field] !== want) return false;
			}
		}
		return true;
	}

	/**
	 * One put attempt.  `single` is the quota fallback: keep only the new row.
	 * Throws on storage errors so put() can decide whether to retry.
	 */
	async function putOnce(record, single) {
		if (!storage || record === null || typeof record !== 'object') return null;
		let bytes;
		try {
			bytes = toBytes(record.bytes, 'bytes');
		} catch {
			return null;
		}
		/* An empty module is never a valid wasm asset; storing it would make
		 * every later load "succeed" with nothing. */
		if (!bytes.byteLength) return null;
		const gzBytes = record.gzBytes === undefined || record.gzBytes === null
			? null
			: toBytes(record.gzBytes, 'gzBytes');
		const url = typeof record.url === 'string' ? record.url : '';
		const gzSha256 = typeof record.gzSha256 === 'string' && HEX64.test(record.gzSha256)
			? record.gzSha256
			: (gzBytes ? await sha256Hex(gzBytes) : '');
		if (!url && !gzSha256) return null;
		const key = typeof record.key === 'string' && HEX64.test(record.key)
			? record.key
			: await agentCacheKey({ url, gzSha256 });
		if (!key) return null;
		const dir = await dirForWrite();
		if (!dir) return null;
		const row = {
			key,
			cacheVersion: acceptedCacheVersion,
			url,
			label: String(record.label || url || key),
			gzSha256,
			gzBytes: gzBytes ? gzBytes.byteLength : asNonNegativeInt(record.gzBytes),
			size: bytes.byteLength,
			inflateMs: Number.isFinite(record.inflateMs) && record.inflateMs >= 0 ? record.inflateMs : 0,
			etag: typeof record.etag === 'string' ? record.etag : '',
			lastModified: typeof record.lastModified === 'string' ? record.lastModified : '',
			at: Date.now(),
		};

		/* Read the index (and discard an unknown/corrupt one) BEFORE writing the
		 * new module: removeAll() deletes every cache file, so doing it after
		 * writeModule() would delete the very file this row references. */
		const index = await readIndex(dir);
		if (!index.compatible) await removeAll(dir);

		/* Write the module next.  If this fails (typically quota) a compatible
		 * old index/files are still consistent and put() retries with `single`. */
		await writeModule(dir, key, bytes);

		let rows = index.compatible ? await dropIncompatible(dir, index.rows, key) : [];
		rows.push(row);
		if (single) {
			for (const old of rows) {
				if (old.key !== key) await removeFile(dir, old.key);
			}
			rows = [row];
		} else {
			/* Oldest first.  Array#sort is stable, so rows written in the same
			 * millisecond keep index order and the earliest insertion goes first. */
			rows.sort((a, b) => a.at - b.at);
			while (rows.length > cap) {
				const oldest = rows.shift();
				await removeFile(dir, oldest.key);
			}
		}
		await writeIndex(dir, rows);
		return row;
	}

	async function put(record) {
		try {
			return await putOnce(record, false);
		} catch (err) {
			if (!isQuotaError(err)) return null;
			/* Quota: keep only the asset being stored and try once more.  The
			 * old entries are what is consuming the space. */
			try {
				return await putOnce(record, true);
			} catch {
				return null;
			}
		}
	}

	async function has(key) {
		try {
			if (typeof key !== 'string' || !HEX64.test(key)) return false;
			const dir = await dirForRead();
			if (!dir) return false;
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return false;
			}
			const row = index.rows.find((r) => r.key === key);
			return !!row && row.cacheVersion === acceptedCacheVersion && row.size > 0;
		} catch {
			return false;
		}
	}

	/**
	 * Restore one entry.  Returns null (never throws) when the row is missing,
	 * of another schema, unreadable, has the wrong length, or does not match
	 * `expect`.  A row that fails here is pruned unless the mismatch is "the
	 * asset changed" (which the caller detects through `expect`): pruning a
	 * still-perfectly-readable module because its ETag moved would only cost
	 * another 165 MB write, and the next put() overwrites the slot anyway.
	 */
	async function get(key, expect = null) {
		try {
			if (typeof key !== 'string' || !HEX64.test(key)) return null;
			const dir = await dirForRead();
			if (!dir) return null;
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return null;
			}
			const row = index.rows.find((r) => r.key === key);
			if (!row) return null;
			if (row.cacheVersion !== acceptedCacheVersion) {
				await pruneRow(dir, key);
				return null;
			}
			/* Identity first: a row whose validators disagree describes an
			 * asset we must not serve, so the (large) module is not even read.
			 * It is left in place because the caller re-fetches and re-puts
			 * this same slot, which overwrites both the row and the file. */
			if (!matches(row, expect)) return null;
			let bytes = null;
			try {
				const handle = await dir.getFileHandle(fileName(key));
				const buf = new Uint8Array(await (await handle.getFile()).arrayBuffer());
				/* The row's length is the integrity check: a short/truncated
				 * file is not the asset, so it is pruned, not returned. */
				if (buf.byteLength > 0 && buf.byteLength === row.size) bytes = buf;
			} catch {
				bytes = null;
			}
			if (!bytes) {
				await pruneRow(dir, key);
				return null;
			}
			return {
				key: row.key,
				url: row.url,
				label: row.label,
				bytes,
				meta: {
					cacheVersion: row.cacheVersion,
					gzSha256: row.gzSha256,
					gzBytes: row.gzBytes,
					size: row.size,
					inflateMs: row.inflateMs,
					etag: row.etag,
					lastModified: row.lastModified,
					at: row.at,
				},
			};
		} catch {
			return null;
		}
	}

	async function clear() {
		/* No usable OPFS: nothing to report, and the page treats null as "not
		 * cached" (the same shape as put/has/get). */
		if (!storage || typeof storage.getDirectory !== 'function') return null;
		let root;
		try {
			root = await storage.getDirectory();
		} catch {
			return null;
		}
		try {
			let dir;
			try {
				dir = await root.getDirectoryHandle(dirName);
			} catch {
				/* No cache directory: already clear. */
				return true;
			}
			await removeAll(dir);
			return true;
		} catch {
			return false;
		}
	}

	return { put, has, get, clear, dirName, maxEntries: cap };
}

function isQuotaError(err) {
	if (!err) return false;
	return err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014;
}

export default createAgentCache;