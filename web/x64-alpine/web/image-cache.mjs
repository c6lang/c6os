/*
 * image-cache.mjs — keep the last few DECOMPRESSED firmware containers in
 * Origin Private File System (OPFS), so an uploaded `.c6img.gz` is inflated
 * once instead of on every guest (re)start and survives a page reload.
 *
 * Why OPFS: the page is served from a static host (GitHub Pages) with no
 * server, and localStorage/IndexedDB are a poor fit for 10-200 MB binary
 * blobs; OPFS writes the bytes to disk once and reads them back cheaply.
 * OPFS is origin-private: the data belongs to this page's origin, is never
 * uploaded anywhere, and "clear site data" in the browser removes it.  The
 * cache is a convenience only — when OPFS is missing or full the caller
 * falls back to the pre-existing in-memory behaviour (boot from the upload
 * once, re-download the default image after a reload).
 *
 * The browser API shape matters: `navigator.storage` is a StorageManager with
 * `getDirectory()`, which returns the OPFS *root* handle; `getDirectoryHandle`
 * exists on that root (and on any directory handle), NOT on the StorageManager.
 * Both directions are modelled by the Node fake in the tests.
 *
 * Contract (all methods are async and never throw into the caller):
 *   put({ name, sourceBytes, container, encoding, entries, blobBytes })
 *        -> entry row on success, null on any failure/invalid container/quota.
 *   last()      -> newest USABLE entry `{ key, name, container, meta }` or null.
 *   get(key)    -> that entry, same shape, or null.
 *   clear()     -> true when removed (or absent), null when OPFS is
 *                  unavailable, false on an unexpected error.
 *
 * `sourceBytes` is the file the user picked: for a `.c6img.gz` its gzip bytes
 * are hashed, for a raw `.c6img` the container itself is hashed.  The cache key
 * is the SHA-256 of that upload, so re-uploading the same file replaces its row
 * instead of adding a duplicate.
 *
 * Storage layout inside the origin-private directory `c6os-images/`:
 *   img-<sha256>.c6img   the decompressed container bytes (uncompressed)
 *   index.json           { version: CACHE_VERSION, entries: [ ... ] }, last
 *
 * VERSIONING / FORMAT SAFETY
 * --------------------------
 * Every row records the firmware container `format` (from
 * `parseFirmwareContainer(container).meta.format`, i.e. FIRMWARE_FORMAT from
 * image-firmware.mjs) and the cache schema `cacheVersion` (CACHE_VERSION here).
 * `last()`/`get()` restore a row only when:
 *   - index.version === cacheVersion (an old/unknown schema is cleared),
 *   - row.cacheVersion === cacheVersion,
 *   - row.format === the accepted format,
 *   - the container file exists, has the recorded length, and parsing it
 *     yields exactly `meta.format === row.format`.
 * Any mismatch prunes that row+file and `last()` moves on to the next-newest;
 * if none qualifies it returns null and the page boots the default image.  An
 * unknown firmware format is never migrated in place: bumping FIRMWARE_FORMAT
 * in image-firmware.mjs makes old rows fail the format check and be evicted.
 * The format/cacheVersion are constructor options so the tests can simulate a
 * future bump without editing the constants.
 *
 * Writing the index last is what makes an interrupted put harmless: a container
 * file with no row is an orphan that `last()` never considers, and a corrupt or
 * half-written index is treated as incompatible and discarded.  The module has
 * no dependencies beyond the local firmware container parser (no I/O, no DOM,
 * no side effects at import time), so it runs unchanged in the page, in a
 * Worker and in Node (the tests pass a fake OPFS).
 */

import { FIRMWARE_FORMAT, FIRMWARE_FORMAT_V2, parseFirmwareContainerAny } from './image-firmware.mjs';

const DIR_NAME = 'c6os-images';
const INDEX_NAME = 'index.json';
const DEFAULT_MAX_ENTRIES = 3;
const FILE_PREFIX = 'img-';
const FILE_SUFFIX = '.c6img';

/** Schema version of index.json / of each row.  Bump only with a migration. */
export const CACHE_VERSION = 1;

const textEncoder = new TextEncoder();

/** Normalise Buffer / Uint8Array / TypedArray / ArrayBuffer to Uint8Array. */
function toBytes(value, what) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error(`${what} must be a Uint8Array/Buffer/ArrayBuffer`);
}

function bytesOf(value) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	/* Blob/string are not produced by this module, but a writable accepts them
	 * in the browser; pass them through untouched. */
	return value;
}

function fileName(key) {
	return FILE_PREFIX + key + FILE_SUFFIX;
}

function asNonNegativeInt(value, fallback = 0) {
	return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** Hex-encode a digest as lowercase (OPFS names are case-sensitive). */
function hex(bytes) {
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
	return out;
}

async function sha256Hex(bytes) {
	const subtle = globalThis.crypto && globalThis.crypto.subtle;
	if (!subtle || typeof subtle.digest !== 'function') {
		throw new Error('crypto.subtle.digest is unavailable');
	}
	return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)));
}

function isQuotaError(err) {
	if (!err) return false;
	return err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014;
}

/**
 * A row from index.json.  A row with a usable key is returned even when its
 * version/format fields are missing, so `last()` can prune its file; the
 * version/format checks happen in loadEntry().
 */
function validateRow(row) {
	if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;
	if (typeof row.key !== 'string' || !/^[0-9a-f]{64}$/.test(row.key)) return null;
	return {
		key: row.key,
		name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.key,
		format: typeof row.format === 'string' ? row.format : '',
		cacheVersion: row.cacheVersion,
		encoding: row.encoding === 'gzip' ? 'gzip' : 'raw',
		sourceBytes: asNonNegativeInt(row.sourceBytes),
		containerBytes: Number.isSafeInteger(row.containerBytes) ? row.containerBytes : -1,
		entries: asNonNegativeInt(row.entries),
		blobBytes: asNonNegativeInt(row.blobBytes),
		savedAt: Number.isFinite(row.savedAt) ? row.savedAt : 0,
	};
}

/**
 * Create a cache handle.  `storage` is a StorageManager
 * (`navigator.storage`); pass `null` to make every operation a no-op that
 * returns null, which is exactly the "OPFS unavailable" behaviour.
 *
 * `format` / `cacheVersion` default to the current firmware container format
 * and cache schema; they are injectable only so tests can simulate a future
 * bump (production always uses the imports).
 */
export function createImageCache({
	storage = globalThis.navigator?.storage,
	dirName = DIR_NAME,
	maxEntries = DEFAULT_MAX_ENTRIES,
	format = FIRMWARE_FORMAT,
	cacheVersion = CACHE_VERSION,
} = {}) {
	const acceptedFormat = typeof format === 'string' && format.length > 0 ? format : FIRMWARE_FORMAT;
	const acceptedCacheVersion = Number.isSafeInteger(cacheVersion) && cacheVersion > 0
		? cacheVersion
		: CACHE_VERSION;
	const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
	/* Last successfully opened directory.  Reads do not create it: merely
	 * booting the page must not leave an empty `c6os-images/` behind, and a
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
	 * this one or the document is corrupt/garbage: such a cache is not
	 * migrated, it is cleared by the caller (last/put/get).  A missing index is
	 * a normal empty cache, not an incompatible one. */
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

	async function writeContainer(dir, key, container) {
		const handle = await dir.getFileHandle(fileName(key), { create: true });
		const writable = await handle.createWritable();
		try {
			await writable.write(bytesOf(container));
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

	/* Delete every cache-owned file (containers + index) but keep the directory.
	 * Used when the index schema is unknown/corrupt: there is nothing safe to
	 * keep and no in-place migration. */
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

	/**
	 * Load + validate one row.  Returns the public entry or null after pruning
	 * the row (version/format mismatch, missing/short file, unparsable
	 * container, or parse format disagreeing with the row).
	 */
	async function loadEntry(dir, row) {
		if (row.cacheVersion !== acceptedCacheVersion || row.format !== acceptedFormat) {
			await pruneRow(dir, row.key);
			return null;
		}
		let container = null;
		try {
			const handle = await dir.getFileHandle(fileName(row.key));
			const buf = new Uint8Array(await (await handle.getFile()).arrayBuffer());
			/* The row's length is the first integrity check; parsing below is
			 * the authoritative format check. */
			if (buf.byteLength > 0 && buf.byteLength === row.containerBytes) container = buf;
		} catch {
			container = null;
		}
		if (!container) {
			await pruneRow(dir, row.key);
			return null;
		}
		let parsed;
		try {
			parsed = parseFirmwareContainerAny(container);
		} catch {
			parsed = null;
		}
		/* The bytes must still be the format the row claims.  With the bundled
		 * parser this also rejects a future format that an old row recorded. */
		if (!parsed || parsed.meta.format !== row.format) {
			await pruneRow(dir, row.key);
			return null;
		}
		return {
			key: row.key,
			name: row.name,
			container,
			meta: {
				format: row.format,
				encoding: row.encoding,
				sourceBytes: row.sourceBytes,
				containerBytes: row.containerBytes,
				entries: row.entries,
				blobBytes: row.blobBytes,
				savedAt: row.savedAt,
			},
		};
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
			/* Best-effort self-heal; a later last() will retry. */
		}
	}

	/* Rows that can never be restored under the current format/version are
	 * dropped (and their files deleted) on the next write, so a format bump
	 * evicts the old images instead of accumulating them. */
	async function dropIncompatible(dir, rows, keepKey) {
		const kept = [];
		for (const row of rows) {
			if (row.key === keepKey) continue;
			if (row.cacheVersion !== acceptedCacheVersion || row.format !== acceptedFormat) {
				await removeFile(dir, row.key);
				continue;
			}
			kept.push(row);
		}
		return kept;
	}

	/**
	 * One put attempt.  `single` is the quota fallback: keep only the new row.
	 * Throws on storage errors so put() can decide whether to retry.
	 */
	async function putOnce(record, single) {
		if (!storage || record === null || typeof record !== 'object') return null;
		const container = toBytes(record.container, 'container');
		/* Store only a container this page (and the shared parser) accepts, and
		 * record the format the parser reports: the row then self-describes and
		 * a FIRMWARE_FORMAT bump invalidates it automatically. */
		let meta;
		try {
			meta = parseFirmwareContainerAny(container).meta;
		} catch {
			return null;
		}
		/* A page that accepts /1 also accepts the /2 container built on top of
		 * it; an explicitly pinned format still wins. */
		const formatOk = meta.format === acceptedFormat
			|| (acceptedFormat === FIRMWARE_FORMAT && meta.format === FIRMWARE_FORMAT_V2);
		if (!formatOk) return null;
		const source = record.sourceBytes === undefined || record.sourceBytes === null
			? container
			: toBytes(record.sourceBytes, 'sourceBytes');
		const key = await sha256Hex(source);
		const dir = await dirForWrite();
		if (!dir) return null;
		const row = {
			key,
			name: String(record.name || key),
			format: meta.format,
			cacheVersion: acceptedCacheVersion,
			encoding: record.encoding === 'gzip' ? 'gzip' : 'raw',
			sourceBytes: source.byteLength,
			containerBytes: container.byteLength,
			entries: meta.entries,
			blobBytes: meta.blobBytes,
			savedAt: Date.now(),
		};

		/* Read the index (and discard an unknown/corrupt one) BEFORE writing the
		 * new container: removeAll() deletes every cache file, so doing it after
		 * writeContainer() would delete the very file this row references. */
		const index = await readIndex(dir);
		if (!index.compatible) await removeAll(dir);

		/* Write the container next.  If this fails (typically quota) a compatible
		 * old index/files are still consistent and put() retries with `single`. */
		await writeContainer(dir, key, container);

		let rows = index.compatible ? await dropIncompatible(dir, index.rows, key) : [];
		rows.push(row);
		if (single) {
			for (const old of rows) {
				if (old.key !== key) await removeFile(dir, old.key);
			}
			rows = [row];
		} else {
			/* Oldest first.  Array#sort is stable, so rows saved in the same
			 * millisecond keep index order and the earliest insertion is dropped
			 * first. */
			rows.sort((a, b) => a.savedAt - b.savedAt);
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
			/* Quota: keep only the image being uploaded and try once more.  The
			 * old containers are what is consuming the space. */
			try {
				return await putOnce(record, true);
			} catch {
				return null;
			}
		}
	}

	async function last() {
		try {
			const dir = await dirForRead();
			if (!dir) return null;
			const index = await readIndex(dir);
			if (!index.compatible) {
				/* Old schema or a corrupt index: nothing is known to be safe. */
				await removeAll(dir);
				return null;
			}
			if (index.rows.length === 0) return null;
			/* Newest savedAt wins; equal timestamps fall back to the later index
			 * position (the most recently written row). */
			const candidates = index.rows
				.map((row, pos) => ({ row, pos }))
				.sort((a, b) => (b.row.savedAt - a.row.savedAt) || (b.pos - a.pos));
			for (const { row } of candidates) {
				const hit = await loadEntry(dir, row);
				if (hit) return hit;
			}
			return null;
		} catch {
			return null;
		}
	}

	async function get(key) {
		try {
			if (typeof key !== 'string') return null;
			const dir = await dirForRead();
			if (!dir) return null;
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return null;
			}
			const row = index.rows.find((r) => r.key === key);
			if (!row) return null;
			return await loadEntry(dir, row);
		} catch {
			return null;
		}
	}

	async function clear() {
		/* No usable OPFS: nothing to report, and the page treats null as "not
		 * cached" (the same shape as put/last/get). */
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

	return { put, last, get, clear };
}

export default createImageCache;
