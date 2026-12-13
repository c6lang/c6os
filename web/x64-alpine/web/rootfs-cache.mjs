/*
 * rootfs-cache.mjs — the DISTRIBUTION layer for the published boot assets: read
 * the version manifest, compare it with what OPFS already holds, and download
 * an asset only when it actually moved.
 *
 * It owns two assets, for the same reason and with the same shape:
 *   - the ROOTFS CONTAINER (`image/image-uya.c6img.gz`, 18.8 MB), decided by the
 *     `version` string in `rootfs-version.json` -- 0 bytes on a warm visit;
 *   - the KERNEL (`c6os/build/wasm-load/c6os.wasm`, 543.7 KB), decided by an
 *     HTTP validator (one conditional request, 304 => 0 body bytes) or, when
 *     the host sends none, by the sha256 of the stored bytes.  It is the last
 *     section of this file; see "THE KERNEL'S OPFS COPY" below.
 *
 * Why this module exists: the page used to boot the default image out of
 * `image/image.c6img.gz` shipped inside the Pages artifact.  That makes every
 * deploy carry the rootfs bytes (6.5 MB default, 14.9 MB agent) in the git
 * tree, in the gh-pages branch and in the Pages transfer budget, and it pins
 * the published page to whatever container was committed with it.  The rootfs
 * now lives in versioned GitHub storage (a Release asset or any other
 * anonymous, immutable, CORS-readable URL) and the Pages tree ships only
 * `rootfs-version.json`.  A first visit downloads the asset and keeps it in
 * OPFS; every later visit compares ONE string — the manifest `version` — and
 * boots from disk with zero asset requests.
 *
 * THE DECISION IS A VERSION COMPARE, NOT A CONTENT NEGOTIATION
 * -----------------------------------------------------------
 * `decideRootfs()` is the whole policy and it is pure:
 *
 *   no manifest, row exists      -> 'cache-stale'  (offline; boot the old
 *                                                   version, say which one)
 *   no manifest, no row          -> 'error'        (nothing to boot)
 *   manifest, no row             -> 'download'     ('no-cache')
 *   manifest, row.version equal  -> 'cache'        ('version-match', 0 bytes)
 *   manifest, row.version newer  -> 'cache'        ('version-older-than-manifest'
 *                                                   is impossible: the row
 *                                                   only ever records what the
 *                                                   manifest said)
 *   manifest, version differs    -> 'download'     ('version-changed')
 *   version same, hash differs   -> 'download'     ('manifest-inconsistent':
 *                                                   a manifest whose version
 *                                                   says "same" but whose
 *                                                   sha256 says "different" is
 *                                                   a publishing bug; the hash
 *                                                   wins, so we never serve
 *                                                   bytes the manifest does
 *                                                   not describe)
 *
 * A cache hit does NOT re-hash the stored container: the file name is derived
 * from the manifest's own sha256, so a row that points at an existing file of
 * the recorded length is already content-addressed proof.  `verifyCached`
 * turns full re-hashing on for tests and for `?rootfs_verify=1`.
 *
 * ATOMIC PUBLISH
 * --------------
 * OPFS has no rename primitive in the shipped File System Access API (no
 * `FileSystemFileHandle.move()` is available cross-browser), so "write a temp
 * file then rename" is implemented as the equivalent two-step commit:
 *
 *   1. stream the asset into `staging-<nonce>.gz.part` (nothing references it),
 *   2. verify the STAGED bytes on disk (length + sha256 of what a later boot
 *      will actually read, not of what is still in memory),
 *   3. publish under the content-addressed name `rootfs-<sha256>.gz` by writing
 *      the verified bytes, then re-verify THAT file on disk (length + sha256).
 *      A handle-to-handle copy is deliberately not used: Chromium accepts
 *      `write({data: <FileSystemFileHandle>})` without complaining but stores a
 *      ~29-byte structured-clone stub instead of the file's contents (measured),
 *      which would silently publish garbage),
 *   4. drop the temp file,
 *   5. write `index.json` LAST — the row is the commit point.
 *
 * Anything that dies before step 5 leaves an unreferenced file (swept on the
 * next write), exactly like a stray `.part` after a crashed rename.  A
 * half-written container can therefore never be booted.
 *
 * NO SILENT FALLBACK
 * ------------------
 * A download failure with a cached row is a WARNING and a boot from that row;
 * a download failure with nothing cached is an ERROR with a stable code.  This
 * module never reaches for `image/image.c6img.gz` in the deployed tree: the
 * only in-page fallback is the manifest itself pointing at a same-origin URL,
 * which is how a local dev server (where the file is still in the working
 * tree) keeps working with no network and no Release.  See design.md.
 *
 * Failure/`reason` codes are stable strings (E-prefix for errors) so the Node
 * gate, the loader rows and the README can pin the same wording.
 */

/** Schema version of index.json / of every row.  Bump only with a migration. */
export const ROOTFS_CACHE_VERSION = 1;

/** The `format` string a rootfs manifest must carry. */
export const ROOTFS_MANIFEST_FORMAT = 'c6os-rootfs-distribution/1';

/** The OPFS directory this module owns (separate from uploads/agents). */
export const ROOTFS_DIR_NAME = 'c6os-rootfs';
const INDEX_NAME = 'index.json';
const FILE_PREFIX = 'rootfs-';
const FILE_SUFFIX = '.c6img.gz';
const RAW_SUFFIX = '.c6img';
const STAGING_PREFIX = 'staging-';
const STAGING_SUFFIX = '.part';

/* Two slots by default: the current version plus the one it replaced, so a
 * rollback (a manifest that names an older version again) is a local rename
 * when the browser still holds both. */
const DEFAULT_MAX_ENTRIES = 2;

/* A manifest is a few hundred bytes; refuse anything absurd before parsing. */
export const MAX_MANIFEST_BYTES = 64 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const SLOT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const VERSION_RE = /^[\x20-\x7e]{1,64}$/;

const textEncoder = new TextEncoder();

/* ---- small helpers ------------------------------------------------------- */

function asBytes(value, what) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error(`${what} must be a Uint8Array/ArrayBuffer`);
}

function bytesOf(value) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	/* A Blob or a FileSystemFileHandle: a writable accepts both, so pass them
	 * through untouched (the publish step relies on this). */
	return value;
}

function hex(bytes) {
	let out = '';
	for (let i = 0; i < bytes.length; i += 1) {
		out += bytes[i].toString(16).padStart(2, '0');
	}
	return out;
}

/** SHA-256 in lowercase hex; throws when the host has no WebCrypto. */
export async function sha256Hex(value) {
	const subtle = globalThis.crypto && globalThis.crypto.subtle;
	if (!subtle || typeof subtle.digest !== 'function') {
		throw new Error('crypto.subtle.digest is unavailable');
	}
	return hex(new Uint8Array(await subtle.digest('SHA-256', asBytes(value, 'bytes'))));
}

function isQuotaError(err) {
	if (!err) return false;
	return err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014;
}

function describe(err) {
	if (!err) return 'unknown error';
	if (typeof err === 'string') return err;
	const name = err.name ? err.name + ': ' : '';
	return name + (err.message || String(err));
}

/** A typed failure: `code` is what the README, the gates and the UI pin. */
export function rootfsError(code, message, extra = {}) {
	const err = new Error(message);
	err.name = 'RootfsError';
	err.code = code;
	Object.assign(err, extra);
	return err;
}

/* ---- the manifest -------------------------------------------------------- */

/**
 * Parse and validate `rootfs-version.json`.  Never throws.
 *
 * @returns {{ok:boolean, code:string, message:string, manifest:object|null,
 *            slots:object<string,object>}}
 */
export function parseRootfsManifest(text) {
	const bad = (code, message) => ({
		ok: false, code, message, manifest: null, slots: {},
	});
	if (typeof text !== 'string' || text.length > MAX_MANIFEST_BYTES) {
		return bad('EMANIFESTSIZE', 'rootfs manifest is missing or larger than ' +
			MAX_MANIFEST_BYTES + ' bytes');
	}
	let doc;
	try {
		doc = JSON.parse(text);
	} catch (err) {
		return bad('EMANIFESTJSON', 'rootfs manifest is not valid JSON: ' +
			describe(err));
	}
	if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
		return bad('EMANIFESTSHAPE', 'rootfs manifest is not an object');
	}
	if (doc.format !== ROOTFS_MANIFEST_FORMAT) {
		return bad('EMANIFESTFORMAT', 'rootfs manifest format is ' +
			JSON.stringify(doc.format) + ', expected ' + ROOTFS_MANIFEST_FORMAT);
	}
	if (!Array.isArray(doc.assets) || doc.assets.length === 0) {
		return bad('EMANIFESTASSETS', 'rootfs manifest has no assets[] entries');
	}
	const slots = {};
	for (const raw of doc.assets) {
		const one = validateAsset(raw);
		if (!one.ok) return bad(one.code, one.message);
		if (Object.prototype.hasOwnProperty.call(slots, one.asset.slot)) {
			return bad('EMANIFESTDUP', 'rootfs manifest lists slot ' +
				JSON.stringify(one.asset.slot) + ' twice');
		}
		slots[one.asset.slot] = one.asset;
	}
	if (!Object.prototype.hasOwnProperty.call(slots, 'default')) {
		return bad('EMANIFESTNOSLOT', 'rootfs manifest has no "default" slot');
	}
	return { ok: true, code: '', message: '', manifest: doc, slots };
}

function validateAsset(raw) {
	const fail = (code, message) => ({ ok: false, code, message, asset: null });
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		return fail('EMANIFESTASSET', 'rootfs manifest asset is not an object');
	}
	if (typeof raw.slot !== 'string' || !SLOT_RE.test(raw.slot)) {
		return fail('EMANIFESTSLOT', 'rootfs manifest asset slot ' +
			JSON.stringify(raw.slot) + ' is not [a-z0-9][a-z0-9._-]{0,31}');
	}
	if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) {
		return fail('EMANIFESTVERSION', 'rootfs manifest slot ' + raw.slot +
			' has no usable version string (1-64 printable chars)');
	}
	if (typeof raw.sha256 !== 'string' || !HEX64.test(raw.sha256)) {
		return fail('EMANIFESTHASH', 'rootfs manifest slot ' + raw.slot +
			' has no sha256 (64 lowercase hex) for the delivered bytes');
	}
	if (!Number.isSafeInteger(raw.bytes) || raw.bytes <= 0) {
		return fail('EMANIFESTBYTES', 'rootfs manifest slot ' + raw.slot +
			' has no positive byte count for the delivered bytes');
	}
	const urls = normalizeUrls(raw.urls === undefined ? raw.url : raw.urls);
	if (!urls.length) {
		return fail('EMANIFESTURL', 'rootfs manifest slot ' + raw.slot +
			' lists no usable download URL');
	}
	/* Same-origin dev paths, used ONLY when the boot is not on a Pages origin:
	 * that is how a working tree with no published release still boots. */
	const devUrls = normalizeDevUrls(raw.devUrls === undefined ? raw.devUrl : raw.devUrls);
	if (raw.encoding !== undefined && raw.encoding !== 'gzip' && raw.encoding !== 'raw') {
		return fail('EMANIFESTENCODING', 'rootfs manifest slot ' + raw.slot +
			' has encoding ' + JSON.stringify(raw.encoding) + ' (gzip|raw)');
	}
	const asset = {
		slot: raw.slot,
		version: raw.version,
		sha256: raw.sha256,
		bytes: raw.bytes,
		urls,
		encoding: raw.encoding === 'raw' ? 'raw' : 'gzip',
		format: typeof raw.format === 'string' ? raw.format : '',
		source: typeof raw.source === 'string' ? raw.source : '',
	};
	/* The container digest is optional, but when present it must be a digest:
	 * it is the second integrity gate (after inflate) and the publish tool
	 * always records it.  It travels as TWO 32-hex keys: one `containerSha256`
	 * key would make an 89-codepoint line in rootfs-version.json, over the
	 * 80-codepoint ceiling, and JSON has no comment syntax to declare an
	 * exemption (AGENTS.md 边界 3).  The halves are joined here so nothing
	 * downstream sees the split; a lone 64-hex key is REFUSED rather than
	 * quietly accepted, because accepting it would be the only path that
	 * boots without the second gate. */
	const cshaHead = raw.containerSha256Head;
	const cshaTail = raw.containerSha256Tail;
	if (cshaHead !== undefined || cshaTail !== undefined) {
		if (typeof cshaHead !== 'string' || !HEX32.test(cshaHead)
			|| typeof cshaTail !== 'string' || !HEX32.test(cshaTail)) {
			return fail('EMANIFESTCSHA', 'rootfs manifest slot ' + raw.slot +
				' has a malformed containerSha256Head/containerSha256Tail' +
				' (32 lowercase hex each)');
		}
		asset.containerSha256 = cshaHead + cshaTail;
	} else if (raw.containerSha256 !== undefined && raw.containerSha256 !== null) {
		return fail('EMANIFESTCSHA', 'rootfs manifest slot ' + raw.slot +
			' carries one containerSha256; split it into containerSha256Head' +
			' + containerSha256Tail (32 hex each) so the manifest line fits');
	}
	if (raw.containerBytes !== undefined && raw.containerBytes !== null) {
		if (!Number.isSafeInteger(raw.containerBytes) || raw.containerBytes <= 0) {
			return fail('EMANIFESTCBYTES', 'rootfs manifest slot ' + raw.slot +
				' has a malformed containerBytes');
		}
		asset.containerBytes = raw.containerBytes;
	}
	if (devUrls.length) asset.devUrls = devUrls;
	return { ok: true, code: '', message: '', asset };
}

/**
 * Accept one URL or a list of mirrors.  Two forms survive:
 *
 *   - a RELATIVE, same-origin `./` path (the default): the single container
 *     ships in the same deploy, so there is no CORS negotiation at all and the
 *     manifest keeps working under the /<repo>/ prefix.  `..` is refused: a
 *     manifest is a page-tree file and must not describe bytes outside it;
 *   - an anonymous absolute https URL: a manifest is a public Pages file, so a
 *     signed or credentialed URL in it is a mistake (or a leaked token), never
 *     a feature, and an address that expires is not a versioned address.
 *
 * The relative form is resolved against the manifest URL by downloadAsset(),
 * so the caller must hand it an ABSOLUTE manifest URL (worker.js does).
 */
function normalizeUrls(value) {
	const list = value === undefined || value === null
		? []
		: (Array.isArray(value) ? value : [value]);
	const out = [];
	for (const item of list) {
		if (typeof item !== 'string' || item.length === 0 || item.length > 2048) continue;
		if (/[\s\x00-\x1f]/.test(item)) continue;
		if (item.startsWith('./')) {
			/* Same-origin form: no scheme, no query/fragment, no escape. */
			if (!item.includes('..') && !/[?#]/.test(item) && !out.includes(item)) {
				out.push(item);
			}
			continue;
		}
		let parsed;
		try {
			parsed = item.startsWith('//') ? new URL('https:' + item) : new URL(item);
		} catch (_) {
			continue;
		}
		/* https everywhere, except a loopback origin: that is how a local test
		 * server stands in for GitHub storage.  A public manifest that names
		 * plain http is refused here AND by the deploy gate. */
		const loopback = /^(?:127(?:\.[0-9]{1,3}){3}|localhost|\[::1\])$/.test(parsed.hostname);
		if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) continue;
		if (parsed.username || parsed.password) continue;
		if (parsed.search || parsed.hash) continue;
		if (out.includes(item)) continue;
		out.push(item);
	}
	return out;
}

/** The dev-only same-origin paths: relative, inside the page tree, no '..'. */
function normalizeDevUrls(value) {
	const list = value === undefined || value === null
		? []
		: (Array.isArray(value) ? value : [value]);
	return list.filter((item) => typeof item === 'string'
		&& item.startsWith('./') && !item.includes('..') && !/[\s\x00-\x1f]/.test(item)
		&& item.length <= 2048);
}

/* ---- the decision table -------------------------------------------------- */

/**
 * The one policy function.  Pure: it compares a parsed asset with a cached
 * row and says what the boot must do.
 *
 * @returns {{action:string, reason:string, message:string}}
 *   `action` is 'cache' | 'download' | 'cache-stale' | 'error'.
 */
export function decideRootfs(input = {}) {
	const { asset = null, row = null } = input;
	if (!asset) {
		if (row) {
			return {
				action: 'cache-stale',
				reason: 'manifest-unavailable',
				message: 'rootfs manifest unavailable: booting cached version ' +
					row.version + ' (not confirmed current)',
			};
		}
		return {
			action: 'error',
			reason: 'no-manifest-no-cache',
			message: 'no rootfs manifest and nothing cached: cannot boot an image',
		};
	}
	if (!row) {
		return {
			action: 'download',
			reason: 'no-cache',
			message: 'no cached rootfs for slot ' + asset.slot +
				': downloading version ' + asset.version,
		};
	}
	if (row.version === asset.version) {
		if (row.sha256 !== asset.sha256 || row.slot !== asset.slot) {
			return {
				action: 'download',
				reason: 'manifest-inconsistent',
				message: 'cached rootfs version ' + row.version + ' names a different ' +
					'sha256 than the manifest: re-downloading',
			};
		}
		return {
			action: 'cache',
			reason: 'version-match',
			message: 'rootfs version ' + row.version + ' unchanged: using the ' +
				'OPFS copy, no download',
		};
	}
	return {
		action: 'download',
		reason: 'version-changed',
		message: 'rootfs version ' + row.version + ' -> ' + asset.version +
			': downloading the new asset',
	};
}

/** The content-addressed file name for one asset: the manifest's own sha256 is
 * the name, so identical bytes published under two versions are ONE file (a
 * rollback to a still-cached version then costs zero downloads).  The suffix
 * records the delivery encoding: the bytes on disk are exactly the bytes the
 * manifest hashes, gz or raw. */
export function rootfsFileName(asset) {
	const suffix = asset && asset.encoding === 'raw' ? RAW_SUFFIX : FILE_SUFFIX;
	return FILE_PREFIX + String((asset && asset.sha256) || 'unknown') + suffix;
}

function rootfsFileNames() {
	return { prefix: FILE_PREFIX, suffix: FILE_SUFFIX, INDEX_NAME };
}

/* ---- the OPFS store ------------------------------------------------------ */

/**
 * Create the cache handle.  `storage` is a StorageManager (`navigator.storage`
 * in a page or a Worker); pass `null` for the "no OPFS" behaviour, where every
 * read returns null and every write is dropped — which is exactly the
 * degradation the boot needs (the caller then re-downloads, or boots nothing).
 */
export function createRootfsCache(options = {}) {
	const {
		storage = globalThis.navigator?.storage ?? null,
		dirName = ROOTFS_DIR_NAME,
		maxEntries = DEFAULT_MAX_ENTRIES,
		cacheVersion = ROOTFS_CACHE_VERSION,
		verifyCached = false,
	} = options;
	const acceptedCacheVersion = Number.isSafeInteger(cacheVersion) && cacheVersion > 0
		? cacheVersion
		: ROOTFS_CACHE_VERSION;
	const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0
		? maxEntries
		: DEFAULT_MAX_ENTRIES;
	const hashOnRead = verifyCached === true;
	let cachedDir = null;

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
		cachedDir = await root.getDirectoryHandle(dirName, { create: true });
		return cachedDir;
	}

	/* index.json is the commit point, so a corrupt or foreign-schema index is
	 * treated as "nothing cached" (and cleared), never as "boot these bytes". */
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
				updated: Date.now(),
				entries: rows,
			})));
		} finally {
			await writable.close();
		}
	}

	async function readRow(dir, name) {
		try {
			const handle = await dir.getFileHandle(name);
			return new Uint8Array(await (await handle.getFile()).arrayBuffer());
		} catch {
			return null;
		}
	}

	/* One row per slot; the newest write for a slot wins. */
	async function rowFor(dir, slot) {
		const index = await readIndex(dir);
		if (!index.compatible) {
			await removeAll(dir);
			return { compatible: false, row: null };
		}
		for (let i = index.rows.length - 1; i >= 0; i -= 1) {
			if (index.rows[i].slot === slot) return { compatible: true, row: index.rows[i] };
		}
		return { compatible: true, row: null };
	}

	/**
	 * The cached asset for one slot, or null.  `asset` (when given) is the
	 * parsed manifest entry: a row whose file is missing/truncated/unparsable
	 * is pruned, so the caller's next decision is a plain 'download'.
	 */
	async function lookup(slot, asset = null) {
		try {
			if (typeof slot !== 'string' || !slot) return null;
			const dir = await dirForRead();
			if (!dir) return null;
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return null;
			}
			const mine = index.rows.filter((row) => row.slot === slot);
			if (!mine.length) return null;
			/* The row whose VERSION the manifest asks for wins over the newest
			 * one: that is what makes a rollback to a still-cached version a
			 * local hit instead of a download. */
			const wanted = asset && asset.version
				? mine.find((row) => row.version === asset.version)
				: undefined;
			const row = wanted || mine[mine.length - 1];
			const name = row.file || rootfsFileName(row);
			let bytes = null;
			try {
				const handle = await dir.getFileHandle(name);
				const file = await handle.getFile();
				if (Number.isSafeInteger(file.size) && file.size === row.bytes) {
					bytes = new Uint8Array(await file.arrayBuffer());
				}
			} catch {
				bytes = null;
			}
			if (!bytes) {
				await prune(dir, row);
				return null;
			}
			if (hashOnRead) {
				const got = await sha256Hex(bytes);
				if (got !== row.sha256) {
					await prune(dir, row);
					return null;
				}
			}
			if (asset && asset.sha256 && row.sha256 !== asset.sha256) {
				return { row, bytes, mismatch: true };
			}
			return { row, bytes, mismatch: false };
		} catch {
			return null;
		}
	}

	async function prune(dir, row) {
		try {
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return;
			}
			await removeNamed(dir, row.file || rootfsFileName(row));
			/* Rows are re-validated on every read, so identity is (slot, version),
			 * not object equality. */
			await writeIndex(dir, index.rows.filter((item) => !(item.slot === row.slot
				&& item.version === row.version)));
		} catch {
			/* Best effort: a later lookup retries. */
		}
	}

	async function removeNamed(dir, name) {
		try {
			await dir.removeEntry(name);
		} catch {
			/* Already gone is the desired state. */
		}
	}

	async function removeAll(dir) {
		const names = [];
		try {
			for await (const name of dir.keys()) {
				if (name === INDEX_NAME) continue;
				if (name.startsWith(FILE_PREFIX) || name.startsWith(STAGING_PREFIX)) {
					names.push(name);
				}
			}
		} catch {
			return;
		}
		for (const name of names) await removeNamed(dir, name);
	}

	/** Every row, oldest first — the HUD's "what is on disk" list. */
	async function entries() {
		try {
			const dir = await dirForRead();
			if (!dir) return [];
			const index = await readIndex(dir);
			return index.compatible ? index.rows : [];
		} catch {
			return [];
		}
	}

	/**
	 * Publish one downloaded asset.  Returns the committed row, or null when
	 * OPFS is unavailable, or throws a RootfsError when the bytes or the
	 * staging write are wrong (never a half-committed cache).
	 */
	async function publish(asset, bytes, meta = {}) {
		const data = asBytes(bytes, 'bytes');
		if (!data.byteLength) throw rootfsError('EEMPTYASSET', 'refusing to cache an empty rootfs asset');
		const dir = await dirForWrite();
		if (!dir) return null;
		const name = rootfsFileName(asset);
		const index = await readIndex(dir);
		if (!index.compatible) await removeAll(dir);

		/* Already content-addressed on disk?  Then the commit is one index
		 * write: this is what makes a rollback to a still-cached version free. */
		let staged = await readRow(dir, name);
		if (staged) {
			const got = await sha256Hex(staged);
			if (got !== asset.sha256) {
				await removeNamed(dir, name);
				staged = null;
			}
		}
		if (!staged) {
			staged = await stageAndVerify(dir, asset, data);
		}
		/* 5. commit: the row goes in last. */
		const row = {
			slot: asset.slot,
			version: asset.version,
			sha256: asset.sha256,
			bytes: asset.bytes,
			file: name,
			url: String(meta.url || asset.urls[0] || ''),
			encoding: asset.encoding,
			format: String(asset.format || ''),
			source: String(asset.source || ''),
			containerSha256: String(asset.containerSha256 || ''),
			containerBytes: Number.isSafeInteger(asset.containerBytes)
				? asset.containerBytes
				: -1,
			cacheVersion: acceptedCacheVersion,
			savedAt: Date.now(),
		};
		await commit(dir, row, index.compatible ? index.rows : []);
		return row;
	}

	/* Steps 1-4 of the atomic publish (see the header). */
	async function stageAndVerify(dir, asset, data) {
		const staging = STAGING_PREFIX + Date.now().toString(36) + '-' +
			Math.random().toString(36).slice(2, 10) + STAGING_SUFFIX;
		let wrote = false;
		try {
			const tempHandle = await dir.getFileHandle(staging, { create: true });
			const writable = await tempHandle.createWritable();
			try {
				await writable.write(bytesOf(data));
			} finally {
				await writable.close();
			}
			wrote = true;
			const onDisk = await readRow(dir, staging);
			if (!onDisk) {
				throw rootfsError('ESTAGELOST', 'rootfs staging file vanished before it could be verified');
			}
			if (onDisk.byteLength !== asset.bytes) {
				throw rootfsError('ESTAGESIZE', 'rootfs asset is ' + onDisk.byteLength +
					' B on disk, manifest says ' + asset.bytes + ' B');
			}
			const got = await sha256Hex(onDisk);
			if (got !== asset.sha256) {
				throw rootfsError('EHASH', 'rootfs asset sha256 ' + got +
					' != manifest ' + asset.sha256, { got, want: asset.sha256 });
			}
			/* Publish: write the verified bytes a second time under the final,
			 * content-addressed name, then verify THAT object on disk too.  A
			 * handle-to-handle copy is NOT used: Chromium accepts
			 * `write({type:'write', data: <FileSystemFileHandle>})` without
			 * throwing but stores a ~29-byte structured-clone stub instead of the
			 * file (measured in headless Chromium against the 24,337,385 B container
			 * the page shipped at the time; the current one is 34,052,653 B), so it
			 * would silently publish garbage.  The re-verify
			 * below is what makes that class of host bug a typed failure instead
			 * of a corrupt cache. */
			const finalName = rootfsFileName(asset);
			const finalHandle = await dir.getFileHandle(finalName, { create: true });
			const out = await finalHandle.createWritable();
			try {
				await out.write(bytesOf(data));
			} finally {
				await out.close();
			}
			const published = await readRow(dir, finalName);
			if (!published || published.byteLength !== asset.bytes) {
				await removeNamed(dir, finalName);
				throw rootfsError('EPUBLISH', 'rootfs publish wrote ' +
					(published ? published.byteLength : 0) + ' B, expected ' +
					asset.bytes + ' B');
			}
			const publishedHash = await sha256Hex(published);
			if (publishedHash !== asset.sha256) {
				await removeNamed(dir, finalName);
				throw rootfsError('EPUBLISH', 'rootfs publish re-read sha256 ' + publishedHash
					+ ' != manifest ' + asset.sha256);
			}
			/* 4. the staging object has served its purpose: drop it (a failed
			 * drop is harmless — removeAll() sweeps `staging-*` on the next
			 * write — but a successful one keeps the directory honest). */
			await removeNamed(dir, staging);
			return published;
		} catch (err) {
			if (wrote) {
				/* Never leave the staging file behind on a failed publish. */
				await removeNamed(dir, staging);
			}
			throw err;
		}
	}

	/* Keep at most `cap` rows.  Rows are per (slot, version), so the current and
	 * the previous version of one slot can coexist -- that is the cache a
	 * rollback reads.  A file two rows share is kept until the last row goes. */
	async function commit(dir, row, rows) {
		const kept = rows.filter((item) => !(item.slot === row.slot
			&& item.version === row.version));
		kept.push(row);
		kept.sort((a, b) => a.savedAt - b.savedAt);
		while (kept.length > cap) {
			const oldest = kept.shift();
			const shared = kept.some((item) => (item.file || rootfsFileName(item))
				=== (oldest.file || rootfsFileName(oldest)));
			if (!shared) await removeNamed(dir, oldest.file || rootfsFileName(oldest));
		}
		await writeIndex(dir, kept);
	}

	/** Drop every row (and file) this slot owns -- the HUD's "re-fetch this". */
	async function remove(slot) {
		try {
			const dir = await dirForRead();
			if (!dir) return false;
			const index = await readIndex(dir);
			if (!index.compatible) {
				await removeAll(dir);
				return true;
			}
			const mine = index.rows.filter((row) => row.slot === slot);
			if (!mine.length) return true;
			const rest = index.rows.filter((row) => row.slot !== slot);
			for (const row of mine) {
				const name = row.file || rootfsFileName(row);
				if (!rest.some((item) => (item.file || rootfsFileName(item)) === name)) {
					await removeNamed(dir, name);
				}
			}
			await writeIndex(dir, rest);
			return true;
		} catch {
			return false;
		}
	}

	async function clear() {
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
				return true;
			}
			await removeAll(dir);
			return true;
		} catch {
			return false;
		}
	}

	return {
		lookup, publish, remove, clear, entries,
		dirName, maxEntries: cap, verifyCached: hashOnRead,
		names: rootfsFileNames(),
	};
}

function validateRow(raw) {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
	if (typeof raw.slot !== 'string' || !SLOT_RE.test(raw.slot)) return null;
	if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) return null;
	if (typeof raw.sha256 !== 'string' || !HEX64.test(raw.sha256)) return null;
	if (!Number.isSafeInteger(raw.bytes) || raw.bytes <= 0) return null;
	if (raw.cacheVersion !== undefined && raw.cacheVersion !== ROOTFS_CACHE_VERSION) {
		return null;
	}
	return {
		slot: raw.slot,
		version: raw.version,
		sha256: raw.sha256,
		bytes: raw.bytes,
		file: typeof raw.file === 'string' && raw.file ? raw.file : rootfsFileName(raw),
		url: typeof raw.url === 'string' ? raw.url : '',
		encoding: raw.encoding === 'raw' ? 'raw' : 'gzip',
		format: typeof raw.format === 'string' ? raw.format : '',
		source: typeof raw.source === 'string' ? raw.source : '',
		containerSha256: typeof raw.containerSha256 === 'string' ? raw.containerSha256 : '',
		containerBytes: Number.isSafeInteger(raw.containerBytes) ? raw.containerBytes : -1,
		cacheVersion: ROOTFS_CACHE_VERSION,
		savedAt: Number.isFinite(raw.savedAt) ? raw.savedAt : 0,
	};
}

/* ---- the boot-time orchestration ---------------------------------------- */

/**
 * Resolve and load the default rootfs for one boot.  This is the ONLY place
 * that decides whether bytes cross the network, and every branch is reported
 * through `note`/`warn` so the loader and the HUD can show it.
 *
 * @param {object} options
 *   manifestUrl   the Pages-shipped `rootfs-version.json` (tiny, always
 *                 fetched; this is the ONE request a warm boot makes)
 *   slot          which manifest asset this boot wants ('default' today)
 *   cache         a createRootfsCache() handle (null = no OPFS)
 *   fetchManifest async (url) => text; ONE attempt, failures are expected
 *   fetchManifestRetry
 *                 async (url) => text; the retryable form (the Worker's
 *                 measured asset path), used when nothing is cached yet
 *   fetchAsset    async (url, hint) => Uint8Array; the measured, retryable
 *                 download (the Worker passes its fetchAsset wrapper)
 *   inspect       async (bytes) => anything; inflate + parse, so nothing is
 *                 ever cached that the page cannot boot
 *   note/warn     (message) => void
 * @returns {Promise<{source:string, version:string, asset:object, bytes:Uint8Array,
 *                    container:Uint8Array, transferBytes:number, url:string,
 *                    message:string, notice:string}>}
 */
export async function loadRootfsImage(options = {}) {
	const {
		manifestUrl = '',
		slot = 'default',
		cache = null,
		fetchManifest = null,
		fetchManifestRetry = null,
		fetchAsset = null,
		inspect = null,
		note = () => {},
		warn = () => {},
	} = options;
	if (!manifestUrl) {
		throw rootfsError('EMANIFESTURL', 'rootfs: no manifest URL is configured');
	}
	const cached = cache ? await cache.lookup(slot) : null;
	/* A warm boot (something cached) only ever needs ONE cheap manifest attempt:
	 * if it fails, the cached version boots with a notice.  A cold boot has
	 * nothing to fall back to, so it gets the retryable path (a failed row with
	 * a 重试 button) instead of an instant error. */
	const fetched = await tryManifest(cached ? fetchManifest : (fetchManifestRetry
		|| fetchManifest), manifestUrl, cached);
	const asset = fetched.parsed && fetched.parsed.ok ? assetFor(fetched.parsed, slot) : null;
	/* When the manifest names a version the newest row does not match, ask the
	 * cache for THAT version: a rollback to bytes this origin still holds must
	 * not cost a download (rootfs-<sha>.gz is content-addressed, and rows are
	 * per slot + version). */
	let row = cached;
	if (cache && asset && cached && cached.row.version !== asset.version) {
		const exact = await cache.lookup(slot, asset);
		if (exact && !exact.mismatch) row = exact;
	}
	/* A row whose bytes do not carry the sha256 the manifest names is not a
	 * candidate for a cache hit, whatever its version string says. */
	const usable = row && !row.mismatch ? row : null;
	const plan = decideRootfs({ asset, row: usable ? usable.row : null });

	if (plan.action === 'cache' || plan.action === 'cache-stale') {
		note(plan.message);
		if (plan.action === 'cache-stale') warn(plan.message);
		return {
			source: plan.action === 'cache' ? 'cache' : 'cache-stale',
			version: usable.row.version,
			asset: asset || usable.row,
			bytes: usable.bytes,
			container: inspect ? await inspect(usable.bytes) : null,
			transferBytes: 0,
			url: usable.row.url || '',
			message: plan.message,
			notice: plan.action === 'cache-stale' ? plan.message : '',
		};
	}
	if (plan.action === 'error') {
		throw rootfsError('ENOROOTFS', plan.message + ' (' + fetched.reason + ')');
	}

	note(plan.message);
	const download = await downloadAsset({
		asset, fetchAsset, note, warn,
		devUrls: options.allowDevUrls === true && !!asset.devUrls,
		base: manifestUrl,
	});
	if (download.error) {
		/* The one degradation that is a policy, not a bug: the network failed
		 * but this origin already has a container.  Boot it and say so. */
		if (!usable) throw download.error;
		const stale = decideRootfs({ asset: null, row: usable.row });
		warn(stale.message + ' (download failed: ' + describe(download.error) + ')');
		return {
			source: 'cache-stale',
			version: usable.row.version,
			asset: usable.row,
			bytes: usable.bytes,
			container: inspect ? await inspect(usable.bytes) : null,
			transferBytes: download.received || 0,
			url: download.url || usable.row.url || '',
			message: stale.message,
			notice: stale.message + ' (download failed: ' + describe(download.error) + ')',
		};
	}
	const container = inspect ? await inspect(download.bytes) : null;
	if (cache) {
		/* The publish verifies sha256/length on disk and commits index.json
		 * last; a verification failure throws here and caches nothing. */
		let committed = null;
		try {
			committed = await cache.publish(asset, download.bytes, { url: download.url });
		} catch (err) {
			if (err && err.code === 'EHASH') throw err;
			/* A storage error: the boot still works, but the next one pays the
			 * download again, so this must be said. */
			warn('rootfs not cached (' + describe(err) + '): this boot downloaded ' +
				asset.version + ' and so will the next one');
		}
		if (committed === null) {
			warn('rootfs cache unavailable (no OPFS): every boot re-downloads version '
				+ asset.version);
		}
	} else {
		warn('rootfs cache unavailable (no OPFS): every boot re-downloads version '
			+ asset.version);
	}
	return {
		source: 'download',
		version: asset.version,
		asset,
		bytes: download.bytes,
		container,
		transferBytes: download.bytes.byteLength,
		url: download.url,
		message: 'rootfs version ' + asset.version + ' downloaded (' +
			download.bytes.byteLength + ' B)',
		notice: '',
	};
}

/* One manifest fetch: failures are normal (offline, first paint of a deploy
 * while the CDN still serves a stale page), so they degrade to a reason string
 * rather than an exception. */
async function tryManifest(fetchManifest, manifestUrl, row) {
	if (typeof fetchManifest !== 'function') {
		return { parsed: null, reason: 'manifest fetcher unavailable' };
	}
	let text;
	try {
		text = await fetchManifest(manifestUrl);
	} catch (err) {
		return {
			parsed: null,
			reason: row ? 'manifest fetch failed' : 'manifest fetch failed: ' + describe(err),
			error: err,
		};
	}
	return { parsed: parseRootfsManifest(text), reason: '' };
}

function assetFor(parsed, slot) {
	if (!parsed || !parsed.ok) return null;
	return parsed.slots[slot] || null;
}

/* Try the manifest's URLs in order; a 404/CORS/proxy failure on one mirror is
 * not a boot failure while another mirror still answers. */
async function downloadAsset({ asset, fetchAsset, note, warn, devUrls = false, base = '' }) {
	if (typeof fetchAsset !== 'function') {
		return { error: rootfsError('EFETCHER', 'rootfs: no downloader is configured') };
	}
	/* The manifest's same-origin dev paths are appended, and only off a Pages
	 * origin: they are how a working tree with no published release boots, never
	 * a way for the deployed page to reach an artifact it no longer ships. */
	const candidates = asset.urls.concat(devUrls ? asset.devUrls || [] : []);
	let lastError = null;
	for (const listed of candidates) {
		let url = listed;
		if (!/^https?:/i.test(listed)) {
			try {
				url = new URL(listed, base).href;
			} catch (_) {
				continue;
			}
		}
		try {
			const bytes = await fetchAsset(url, asset);
			const data = asBytes(bytes, 'asset bytes');
			if (data.byteLength !== asset.bytes) {
				lastError = rootfsError('ESIZE', 'rootfs asset from ' + url + ' is ' +
					data.byteLength + ' B, manifest says ' + asset.bytes + ' B');
				warn('rootfs mirror ' + url + ': ' + describe(lastError));
				continue;
			}
			/* Hash the bytes BEFORE they are trusted (the staging file is hashed
			 * again on disk, which also catches a torn write). */
			const got = await sha256Hex(data);
			if (got !== asset.sha256) {
				lastError = rootfsError('EHASH', 'rootfs asset from ' + url +
					' has sha256 ' + got + ', manifest says ' + asset.sha256);
				warn('rootfs mirror ' + url + ': ' + describe(lastError));
				continue;
			}
			note('rootfs asset from ' + url);
			return { bytes: data, url, error: null };
		} catch (err) {
			lastError = err;
			warn('rootfs mirror ' + url + ' failed: ' + describe(err));
		}
	}
	return { error: lastError || rootfsError('EDOWNLOAD', 'rootfs download failed'), received: 0 };
}

/* ======================================================================= *
 * The KERNEL: `c6os.wasm` in OPFS too.
 *
 * Same problem as the container above, one asset smaller: 543.7 KB of
 * deterministic wasm that was re-downloaded in full on every boot, even a
 * reload that restored the container from OPFS.  Same shape of solution:
 * an OPFS copy, an index.json commit point, and a cheap validation compare
 * (a conditional request whose 304 costs 0 body bytes, or a sha256 of the
 * stored bytes when the host sends no validators).
 *
 * `createKernelCache()` owns the storage; `loadKernelBytes()` owns the
 * policy and the one network decision a boot makes for it.
 * ======================================================================= */
/*
 * THE KERNEL'S OPFS COPY (section of rootfs-cache.mjs): keep the c6os kernel
 * (`c6os/build/wasm-load/c6os.wasm`, 543.7 KB) in Origin Private File
 * System (OPFS), so a reload restores it from disk instead of downloading
 * the whole 543.7 KB again.
 *
 * Why this module exists: the rootfs container already boots from OPFS on a
 * warm visit (web/rootfs-cache.mjs, `version` compare => 0 asset bytes), but
 * the kernel was still fetched in full on every single boot — the one warm-up
 * transfer a user could see crossing the network after the "来自 OPFS 缓存"
 * container row.  The kernel is a build artifact of this deploy: deterministic
 * bytes for a given URL, 543.7 KB of `application/wasm`, identical on every
 * reload.  Re-downloading it is pure waste, and it is small enough that OPFS
 * holds it without a quota conversation.
 *
 * THE VALIDATION IS CHEAP, THE DECISION IS A VERSION OF ONE FILE
 * ------------------------------------------------------------
 * The delivery URL is NOT content-addressed (`./c6os/build/wasm-load/
 * c6os.wasm`), so "there is a file on disk" is not proof that it is still the
 * file this deploy ships.  `decideKernel()` is the whole policy and it is
 * pure:
 *
 *   no row                          -> 'download'   ('no-cache')
 *   row with etag/last-modified     -> 'revalidate' ('conditional')
 *   row with no validator           -> 'cache'      ('sha256')
 *
 *   - 'revalidate' costs ONE conditional request: `If-None-Match` /
 *     `If-Modified-Since` built from the validators the row recorded.  A 304
 *     means "unchanged": the cached bytes are booted and ZERO body bytes
 *     crossed the network.  A 200 means the asset moved: the response body IS
 *     the new kernel and is streamed once and re-stored.  GitHub Pages sends
 *     an `etag` for wasm, which is why this is the normal path — but nothing
 *     here depends on it existing.
 *   - 'cache' is the no-validator fallback: the row's `sha256` is recomputed
 *     over the stored bytes (556 KB hashes in about a millisecond) and a match
 *     is a hit.  No request at all.  The digest is what makes "the bytes on
 *     disk are the bytes we stored" a fact instead of a hope.
 *   - a revalidation PROBE that fails (offline, a network error) boots the
 *     stored kernel and says so: the bytes are a real, digest-verified kernel,
 *     and a warm visit with no connectivity must not sit on a 重试 button when
 *     a usable kernel is already on disk.
 *
 * A ROW IS ONLY AS REVALIDATABLE AS WHAT THE PRODUCER RECORDED
 * -----------------------------------------------------------
 * `store()` writes exactly what `decideKernel()` will later branch on:
 * `etag`/`lastModified` from the response (possibly empty), the byte length
 * and the sha256 of the bytes written.  A producer that dropped the validators
 * would silently turn every boot into the 'sha256' path — still correct, but
 * blind to a deploy.  See agent-cache.mjs for the same trap with the inflated
 * agent module (it cost every reload a re-download).
 *
 * ATOMIC PUBLISH, NO HALF-WRITTEN KERNEL
 * --------------------------------------
 * OPFS has no rename primitive in the shipped File System Access API, so the
 * commit order is the equivalent: write the bytes file, verify THAT file on
 * disk (length + sha256 of what a later boot will actually read), then write
 * `index.json` LAST.  The index is the commit point: anything that dies before
 * it leaves an unreferenced file (swept by the next store), and a row whose
 * file is missing/truncated/is not the recorded digest is pruned and treated
 * as "nothing cached", never as "boot these bytes".
 *
 * Storage layout inside the origin-private directory `c6os-kernel/`:
 *   kernel-<key>.wasm   the kernel bytes (`key` = sha256 of the URL: the
 *                       delivery SLOT, so two URLs cannot collide)
 *   index.json          { version, updated, entries: [ ... ] }, written last
 *
 * It lives HERE, next to the rootfs container cache, instead of in a module
 * of its own: `tools/wasm-browser/build-x64-alpine.mjs` carries the
 * deployed module graph as an explicit FILES list, so a new `web/*.mjs`
 * would 404 on the published page until that list (and VERSION_SOURCES)
 * learned about it.  The mechanism is the rootfs one: an index.json commit
 * point, an atomic publish, and a `version`/validator compare instead of a
 * content negotiation.  No network, no DOM, no side effects at import time:
 * it runs unchanged in the page, in the Worker and in Node (the tests pass
 * a fake OPFS).
 */


/** Schema version of index.json / of every row.  Bump only with a migration. */
export const KERNEL_CACHE_VERSION = 1;

/** The OPFS directory this module owns (separate from rootfs/agents/images). */
export const KERNEL_DIR_NAME = 'c6os-kernel';

const KERNEL_INDEX_NAME = 'index.json';
const KERNEL_FILE_PREFIX = 'kernel-';
const KERNEL_FILE_SUFFIX = '.wasm';

/* One delivery slot: the single kernel this page boots.  A second URL must
 * not silently double the disk use. */
const KERNEL_MAX_ENTRIES = 1;

/* A kernel is ~544 KB.  Refuse anything absurd before it reaches the disk: a
 * mis-configured URL that serves an HTML error page or a huge blob must not
 * land in OPFS under the kernel's name. */
export const MAX_KERNEL_BYTES = 16 * 1024 * 1024;

const KERNEL_HEX64 = /^[0-9a-f]{64}$/;

const kernelEncoder = new TextEncoder();

/* ---- small helpers ------------------------------------------------------- */

function kernelAsBytes(value, what) {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	throw new Error(`${what} must be a Uint8Array/ArrayBuffer`);
}

/** Monotonic-ish clock for durations; falls back to Date.now() off-DOM. */
function clockMs() {
	return typeof performance !== 'undefined'
		&& typeof performance.now === 'function'
		? performance.now()
		: Date.now();
}

function kernelInt(value, fallback = 0) {
	const n = Number(value);
	return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

/** A row is usable only when every field it will be used for is sane. */
function validateKernelRow(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const url = typeof raw.url === 'string' ? raw.url : '';
	const key = typeof raw.key === 'string' ? raw.key : '';
	const file = typeof raw.file === 'string' ? raw.file : '';
	const bytes = kernelInt(raw.bytes);
	const sha256 = typeof raw.sha256 === 'string' ? raw.sha256 : '';
	if (!url || !KERNEL_HEX64.test(key) || !file || !(bytes > 0)) return null;
	if (!KERNEL_HEX64.test(sha256)) return null;
	return {
		url,
		key,
		file,
		bytes,
		sha256,
		etag: typeof raw.etag === 'string' ? raw.etag : '',
		lastModified: typeof raw.lastModified === 'string' ? raw.lastModified : '',
		savedAt: kernelInt(raw.savedAt),
	};
}

/** A stable, filesystem-safe slot name for a delivery URL. */
export async function kernelCacheKey({ url = '' } = {}) {
	return sha256Hex(kernelEncoder.encode('kernel:' + String(url || '')));
}

/* ---- the policy (pure) --------------------------------------------------- */

/**
 * What a boot should do with the kernel, from the cache row alone.
 *
 * @param {{row?: object|null}} input  a row from `lookup()`, or null
 * @returns {{source:'download'|'revalidate'|'cache', reason:string}}
 */
export function decideKernel(input = {}) {
	const { row = null } = input || {};
	if (!row) return { source: 'download', reason: 'no-cache' };
	if (row.etag || row.lastModified) {
		return { source: 'revalidate', reason: 'conditional' };
	}
	return { source: 'cache', reason: 'sha256' };
}

/** The conditional request headers for one row (empty when it has none). */
export function kernelValidatorHeaders(row) {
	const headers = {};
	if (row && row.etag) headers['If-None-Match'] = String(row.etag);
	if (row && row.lastModified) {
		headers['If-Modified-Since'] = String(row.lastModified);
	}
	return headers;
}

/* ---- the OPFS cache ----------------------------------------------------- */

/**
 * Create the cache handle.  `storage` is a StorageManager (`navigator.storage`
 * in a page or a Worker); pass `null` for the "no OPFS" behaviour, where every
 * read returns null and every write is dropped — the caller then downloads
 * exactly as it did before this module existed.
 */
export function createKernelCache(options = {}) {
	const {
		storage = globalThis.navigator?.storage ?? null,
		dirName = KERNEL_DIR_NAME,
		maxEntries = KERNEL_MAX_ENTRIES,
		cacheVersion = KERNEL_CACHE_VERSION,
	} = options;
	const accepted = Number.isSafeInteger(cacheVersion) && cacheVersion > 0
		? cacheVersion
		: KERNEL_CACHE_VERSION;
	const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0
		? maxEntries
		: KERNEL_MAX_ENTRIES;
	let cachedDir = null;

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
		cachedDir = await root.getDirectoryHandle(dirName, { create: true });
		return cachedDir;
	}

	/* index.json is the commit point: a corrupt or foreign-schema index is
	 * "nothing cached" (and is cleared), never "boot these bytes". */
	async function readIndex(dir) {
		let text;
		try {
			const handle = await dir.getFileHandle(KERNEL_INDEX_NAME);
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
			parsed.version !== accepted || !Array.isArray(parsed.entries)
		) {
			return { compatible: false, rows: [] };
		}
		const rows = [];
		for (const raw of parsed.entries) {
			const row = validateKernelRow(raw);
			if (row) rows.push(row);
		}
		return { compatible: true, rows };
	}

	async function writeIndex(dir, rows) {
		const handle = await dir.getFileHandle(KERNEL_INDEX_NAME, { create: true });
		const writable = await handle.createWritable();
		try {
			await writable.write(kernelEncoder.encode(JSON.stringify({
				version: accepted,
				updated: Date.now(),
				entries: rows,
			})));
		} finally {
			await writable.close();
		}
	}

	async function readFile(dir, name) {
		try {
			const handle = await dir.getFileHandle(name);
			return new Uint8Array(await (await handle.getFile()).arrayBuffer());
		} catch {
			return null;
		}
	}

	async function removeAll(dir) {
		try {
			const names = [];
			for await (const name of dir.keys()) names.push(String(name));
			for (const name of names) {
				try {
					await dir.removeEntry(name);
				} catch { /* a raced deletion is not a problem */ }
			}
		} catch { /* nothing to sweep */ }
	}

	/* Everything the index references, except the files still referenced by a
	 * surviving row.  A store sweeps this before committing. */
	async function sweep(dir, rows) {
		const keep = new Set([KERNEL_INDEX_NAME]);
		for (const row of rows) keep.add(row.file);
		try {
			const names = [];
			for await (const name of dir.keys()) names.push(String(name));
			for (const name of names) {
				if (keep.has(name)) continue;
				try {
					await dir.removeEntry(name);
				} catch { /* ignore */ }
			}
		} catch { /* the directory is not enumerable: nothing to sweep */ }
	}

	/**
	 * The cached kernel for `url`, or null.
	 *
	 * The stored bytes are re-hashed on every read (556 KB, about a
	 * millisecond): that is the "no validator was recorded" proof, and it also
	 * catches a truncated/corrupted file.  A row that fails it is pruned and
	 * reported as a miss.
	 *
	 * @returns {Promise<null|{bytes:Uint8Array, meta:object, restoreMs:number}>}
	 */
	async function lookup({ url = '' } = {}) {
		const wanted = String(url || '');
		if (!wanted) return null;
		const dir = await dirForRead();
		if (!dir) return null;
		const started = clockMs();
		const index = await readIndex(dir);
		if (!index.compatible) {
			await removeAll(dir);
			return null;
		}
		const row = index.rows.filter((item) => item.url === wanted).pop();
		if (!row) return null;
		const bytes = await readFile(dir, row.file);
		if (!bytes || bytes.byteLength !== row.bytes) {
			await prune(dir, row);
			return null;
		}
		let digest;
		try {
			digest = await sha256Hex(bytes);
		} catch {
			/* No WebCrypto here: the row cannot be verified, so it is not
			 * used.  The caller downloads (exactly the old behaviour). */
			return null;
		}
		if (digest !== row.sha256) {
			await prune(dir, row);
			return null;
		}
		return {
			bytes,
			meta: row,
			restoreMs: clockMs() - started,
		};
	}

	/* Drop one row (and its file) without disturbing the others. */
	async function prune(dir, row) {
		try {
			const index = await readIndex(dir);
			if (!index.compatible) return;
			const rows = index.rows.filter((item) => item.key !== row.key);
			await writeIndex(dir, rows);
			await dir.removeEntry(row.file);
		} catch { /* ignore */ }
	}

	/**
	 * Publish `bytes` as the kernel for `url`.  Never throws: a failure is
	 * "not cached", which the next boot simply re-downloads.
	 *
	 * @param {{url:string, bytes:Uint8Array, etag?:string,
	 *          lastModified?:string}} input
	 * @returns {Promise<object|null>} the row written, or null
	 */
	async function store(input = {}) {
		try {
			const url = String(input.url || '');
			const bytes = kernelAsBytes(input.bytes, 'kernel bytes');
			if (!url || !(bytes.byteLength > 0)
				|| bytes.byteLength > MAX_KERNEL_BYTES) {
				return null;
			}
			const dir = await dirForWrite();
			if (!dir) return null;
			const key = await kernelCacheKey({ url });
			const file = KERNEL_FILE_PREFIX + key + KERNEL_FILE_SUFFIX;
			const sha256 = await sha256Hex(bytes);
			const handle = await dir.getFileHandle(file, { create: true });
			const writable = await handle.createWritable();
			try {
				await writable.write(bytes);
			} finally {
				await writable.close();
			}
			/* Verify what a LATER boot will read, not the bytes still in
			 * memory: a short write would otherwise be published as good. */
			const onDisk = await readFile(dir, file);
			if (!onDisk || onDisk.byteLength !== bytes.byteLength
				|| (await sha256Hex(onDisk)) !== sha256) {
				try {
					await dir.removeEntry(file);
				} catch { /* ignore */ }
				return null;
			}
			const row = {
				url,
				key,
				file,
				bytes: bytes.byteLength,
				sha256,
				etag: String(input.etag || ''),
				lastModified: String(input.lastModified || ''),
				savedAt: Date.now(),
			};
			const index = await readIndex(dir);
			const rows = index.compatible ? index.rows : [];
			const kept = rows.filter((item) => item.key !== key);
			kept.push(row);
			await sweep(dir, kept.slice(-cap));
			await writeIndex(dir, kept.slice(-cap));
			return row;
		} catch {
			return null;
		}
	}

	/** The recorded row for `url` without reading the bytes (a cheap "is
	 * anything cached" check for the caller's revalidation probe). */
	async function has({ url = '' } = {}) {
		const wanted = String(url || '');
		if (!wanted) return false;
		const dir = await dirForRead();
		if (!dir) return false;
		const index = await readIndex(dir);
		if (!index.compatible) return false;
		return index.rows.some((row) => row.url === wanted);
	}

	/** Remove everything this module owns; true when the directory is gone. */
	async function clear() {
		const dir = await dirForRead();
		if (!dir) return false;
		await removeAll(dir);
		return true;
	}

	return { lookup, store, has, clear };
}

/* ---- the one call a boot makes ----------------------------------------- */

/**
 * Resolve the kernel bytes for `url` through the cache.
 *
 * The whole network policy lives here so it is testable without a Worker:
 *
 *   - nothing cached            -> `fetchBytes(url)` (a streamed, retryable
 *                                  download), then `store()`;
 *   - cached + validator        -> ONE conditional request: 304 is a hit (0
 *                                  body bytes), 200's body is the new kernel
 *                                  (stored); a probe ERROR boots the cached
 *                                  bytes with a notice (offline);
 *   - cached + no validator     -> the digest checked by `lookup()` IS the
 *                                  validation: no request at all.
 *
 * @param {{url:string, cache?:object|null,
 *          fetchBytes:Function, revalidate:Function}} options
 *   `fetchBytes(url)` streams the asset and resolves to
 *   `{bytes, etag, lastModified, ms}`; `revalidate(url, headers)` issues the
 *   conditional request and resolves to
 *   `{notModified:boolean, bytes?:Uint8Array, etag?, lastModified?}`.
 * @returns {Promise<{bytes:Uint8Array, source:string, reason:string,
 *   transferBytes:number, ms:number, restoreMs:number, validated:string,
 *   etag:string, lastModified:string, notice:string}>}
 */
export async function loadKernelBytes(options = {}) {
	const {
		url = '',
		cache = null,
		fetchBytes = null,
		revalidate = null,
	} = options;
	if (typeof fetchBytes !== 'function') {
		throw new Error('loadKernelBytes needs a fetchBytes(url) function');
	}
	const started = clockMs();
	const hit = cache ? await cache.lookup({ url }) : null;
	const decision = decideKernel({ row: hit ? hit.meta : null });
	const base = {
		source: 'download',
		reason: decision.reason,
		transferBytes: 0,
		/* A cache hit restores bytes without a transfer, so `measured` is
		 * false there and the caller's row must not show a byte ratio; a
		 * download keeps the streaming fetch's own verdict. */
		measured: false,
		restoreMs: hit ? hit.restoreMs : 0,
		validated: '',
		etag: hit ? hit.meta.etag : '',
		lastModified: hit ? hit.meta.lastModified : '',
		notice: '',
		stored: false,
	};
	const cached = (notice) => ({
		...base,
		bytes: hit.bytes,
		source: notice ? 'cache-stale' : 'cache',
		transferBytes: 0,
		measured: false,
		ms: clockMs() - started,
		validated: decision.reason === 'conditional' ? 'conditional' : 'sha256',
		notice: notice || '',
	});

	if (decision.source === 'cache') return cached('');
	if (decision.source === 'revalidate') {
		if (typeof revalidate !== 'function') return cached('');
		let probe;
		try {
			probe = await revalidate(url, kernelValidatorHeaders(hit.meta));
		} catch (err) {
			const why = String((err && err.message) || err);
			return cached('revalidation failed (' + why + '); booted the '
				+ 'digest-verified OPFS copy');
		}
		if (probe && probe.notModified) {
			return {
				...cached(''),
				etag: String(probe.etag || base.etag),
				lastModified: String(probe.lastModified || base.lastModified),
			};
		}
		/* The body of the 200 IS the kernel: stream it and re-publish. */
		if (probe && probe.bytes && probe.bytes.byteLength) {
			const stored = cache
				? await cache.store({
					url,
					bytes: probe.bytes,
					etag: probe.etag || '',
					lastModified: probe.lastModified || '',
				})
				: null;
			return {
				...base,
				bytes: probe.bytes,
				transferBytes: probe.bytes.byteLength,
				measured: probe.measured === true,
				ms: clockMs() - started,
				validated: 'body',
				etag: probe.etag || '',
				lastModified: probe.lastModified || '',
				stored: !!stored,
			};
		}
		return cached('revalidation returned neither 304 nor bytes');
	}

	/* Nothing cached: the ordinary download, streamed and retryable. */
	const fetched = await fetchBytes(url);
	const bytes = kernelAsBytes(fetched.bytes, 'kernel bytes');
	const stored = cache
		? await cache.store({
			url,
			bytes,
			etag: fetched.etag || '',
			lastModified: fetched.lastModified || '',
		})
		: null;
	return {
		...base,
		bytes,
		transferBytes: bytes.byteLength,
		measured: fetched.measured === true,
		ms: clockMs() - started,
		validated: 'body',
		etag: String(fetched.etag || ''),
		lastModified: String(fetched.lastModified || ''),
		stored: !!stored,
	};
}
