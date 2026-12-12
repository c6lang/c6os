/*
 * image-firmware.mjs — single-file x86-64 firmware container: parser + serializer.
 *
 * Shared, dependency-free module used by the page (browser) and by the
 * `tools/x64-docker-image.mjs` packer (Node).  It has no Node-only imports, does
 * no I/O and has no side effects at import time, so both runtimes can import it
 * as-is.
 *
 * Container layout (integers little-endian), one file, nothing else:
 *
 *   offset 0        8 bytes     magic  ASCII "C6XIMG1\n"
 *   offset 8        4 bytes     u32    manifest JSON length in bytes
 *   offset 12       N bytes     manifest JSON (UTF-8), tab-indented or not
 *   offset 12+N     B bytes     blob: every regular file's bytes concatenated
 *                               in manifest entry order
 *
 * The manifest is exactly the `c6os-x64-alpine-image/1` document that
 * build-image.mjs emits and that vfs.mjs consumes (entries with path/kind/mode/
 * mtimeMs and, for files, offset+bytes into the blob; `writable` lists the
 * absolute tmpfs mount points).  The in-container copy drops nothing and adds
 * nothing: it is the same object, JSON-encoded.
 *
 * TRANSPORT / COMPRESSION
 * -----------------------
 * The container as defined above is *not* compressed.  The distributed
 * `.c6img.gz` firmware file is this container run through gzip.  Inflating is
 * the caller's job, deliberately, so this module stays synchronous and works
 * identically in both runtimes:
 *
 *   browser:  const buf = await new Response(
 *               file.stream().pipeThrough(new DecompressionStream('gzip'))
 *             ).arrayBuffer();
 *             const { manifest, blob } = parseFirmwareContainer(buf);
 *
 *   Node:     import zlib from 'node:zlib';
 *             const { manifest, blob } =
 *               parseFirmwareContainer(zlib.gunzipSync(fs.readFileSync(p)));
 *
 * A caller that wants to sniff an upload before inflating can use
 * `isFirmwareContainer()` on the *container* bytes (magic-only check), or on
 * the first gzip member's payload once inflated.  A `.c6img.gz` file itself
 * starts with the gzip magic `1f 8b`, so an upload box can reject the wrong file
 * type before decompressing, then parse after inflating:
 *
 * VALIDATION
 * ----------
 * `parseFirmwareContainer()` is strict: bad magic, truncated header or
 * payload, an oversized manifest length, a manifest that is not JSON or not the
 * expected format, a `blobBytes` that disagrees with the actual blob length,
 * any non-absolute entry path or `writable` mount point, duplicate entry paths,
 * a missing root directory entry, or a file entry whose `offset`/`bytes` window
 * falls outside the blob all throw a `FirmwareError` with a stable `code`.  The
 * page can therefore trust the returned manifest, and a corrupted upload fails
 * loudly instead of half-booting.
 *
 * HARDLINKS
 * ---------
 * A `kind: 'file'` entry may carry an optional `hardlink` field naming another
 * entry whose bytes it shares: Docker images hardlink every busybox applet to
 * `/bin/busybox`, and the packer stores the payload once (see
 * `tools/x64-docker-image.mjs`).  Such an entry has `offset: 0` and `bytes: 0`
 * and no bytes in the blob.  Validation keeps the field strictly optional (a
 * manifest without it behaves exactly as before) and rejects misuse:
 *   EBADPATH   hardlink is not a non-empty absolute normalised path, or it
 *              points at the entry itself
 *   EBADENTRY  hardlink is set on a dir/symlink entry, or does not name an
 *              existing `kind: 'file'` entry, or names another hardlink (no
 *              chains)
 *   EBADENTRY  hardlink entry carries a payload (offset !== 0 or bytes !== 0)
 * The target entry must be the payload owner, so a reader can resolve every
 * link in one step.
 *
 * Errors carry `{ name: 'FirmwareError', code, offset?, path? }`:
 *   EBADTYPE ETRUNCATED EBADMAGIC EOVERSIZE EBADJSON EBADMANIFEST
 *   EBADBLOBLEN EBADPATH EBADMODE EBADOFFSET EBADENTRY ELENGTH
 */

/** 8-byte ASCII magic that starts every firmware container. */
export const FIRMWARE_MAGIC = 'C6XIMG1\n';

/** Manifest `format` value this module accepts. */
export const FIRMWARE_FORMAT = 'c6os-x64-alpine-image/1';

/**
 * Version 2 adds the installed wasm modules to the same container:
 *
 *   offset 0            8 bytes  magic "C6XIMG1\n"
 *   offset 8            4 bytes  u32 manifest JSON length
 *   offset 12           N bytes  manifest JSON (`c6os-x64-alpine-image/2`)
 *   offset 12+N         B bytes  the /1 blob (the rootfs files, unchanged)
 *   offset 12+N+B       M bytes  the modules blob: every `.c6wasm` in
 *                                `manifest.modules` order, offset/bytes
 *                                relative to the start of this region
 *
 * The framing, the manifest JSON encoding, the /1 entry validation and the
 * module validation are shared with version 1, so a `/2` container never
 * drifts from the `/1` format.  A `/1` reader rejects a `/2` container with
 * `EBADMANIFEST` *before* it looks at the blob lengths: the format field is
 * checked first, so the failure is "this is a newer format", never a confusing
 * truncated-payload error.  See serializeFirmwareContainerV2().
 */
export const FIRMWARE_FORMAT_V2 = 'c6os-x64-alpine-image/2';

/** Bytes before the manifest JSON: magic + u32 length. */
export const FIRMWARE_HEADER_BYTES = FIRMWARE_MAGIC.length + 4;

/**
 * Upper bound for the manifest JSON length inside one container.  The Alpine
 * manifest is ~72 KiB and a big distro rootfs is a few hundred KiB; 16 MiB is
 * far beyond anything sane while still bounding a hostile header.
 */
export const FIRMWARE_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

/** Upper bound for `manifest.entries.length`. */
export const FIRMWARE_MAX_ENTRIES = 2_000_000;

/**
 * Default tmpfs mount points made writable on top of the read-only image.
 * Packed manifests normally carry this exact list; exported so packers do not
 * have to duplicate it.
 */
export const FIRMWARE_WRITABLE = ['/tmp', '/var/tmp', '/root', '/home', '/run', '/dev/shm'];

const ENTRY_KINDS = new Set(['dir', 'file', 'symlink']);

const textEncoder = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });

/** Error type thrown by this module; `code` is stable and machine-readable. */
export class FirmwareError extends Error {
	constructor(code, message, extra) {
		super(`firmware: ${message}`);
		this.name = 'FirmwareError';
		this.code = code;
		if (extra) Object.assign(this, extra);
	}
}

function fail(code, message, extra) {
	throw new FirmwareError(code, message, extra);
}

/** Normalise Buffer / Uint8Array / any TypedArray / ArrayBuffer to Uint8Array. */
function asBytes(input, what = 'bytes') {
	if (input instanceof Uint8Array) return input;
	if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	if (input instanceof ArrayBuffer) return new Uint8Array(input);
	return fail('EBADTYPE', `${what} must be a Uint8Array/Buffer/ArrayBuffer`);
}

/** Absolute, already-normalised POSIX guest path, or throw. */
function checkAbsolutePath(p, what) {
	if (typeof p !== 'string') fail('EBADPATH', `${what}: path must be a string`, { path: p });
	if (p.length === 0) fail('EBADPATH', `${what}: path must not be empty`, { path: p });
	if (p.includes('\0')) fail('EBADPATH', `${what}: path contains NUL`, { path: p });
	if (!p.startsWith('/')) fail('EBADPATH', `${what}: path must be absolute: ${JSON.stringify(p)}`, { path: p });
	if (p === '/') return p;
	if (p.endsWith('/')) fail('EBADPATH', `${what}: path must not end with "/": ${JSON.stringify(p)}`, { path: p });
	const segments = p.slice(1).split('/');
	for (const seg of segments) {
		if (seg === '') fail('EBADPATH', `${what}: path has an empty segment: ${JSON.stringify(p)}`, { path: p });
		if (seg === '.') fail('EBADPATH', `${what}: path is not normalised ("."): ${JSON.stringify(p)}`, { path: p });
		if (seg === '..') fail('EBADPATH', `${what}: path is not normalised (".."): ${JSON.stringify(p)}`, { path: p });
	}
	return p;
}

function checkMode(mode, what) {
	if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
		fail('EBADMODE', `${what}: mode must be an integer 0..0o7777, got ${JSON.stringify(mode)}`);
	}
}

function checkNonNegativeInt(value, what) {
	if (!Number.isSafeInteger(value) || value < 0) {
		fail('EBADENTRY', `${what} must be a non-negative safe integer, got ${JSON.stringify(value)}`);
	}
	return value;
}

/**
 * Validate a manifest against a blob of `blobLength` bytes.
 * Returns counters `{ entries, dirs, files, symlinks }`.
 * Used by both parse and serialize so nothing invalid is ever emitted or read.
 */
function validateManifest(manifest, blobLength) {
	if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
		fail('EBADMANIFEST', 'manifest must be a JSON object');
	}
	if (manifest.format !== FIRMWARE_FORMAT && manifest.format !== FIRMWARE_FORMAT_V2) {
		fail(
			'EBADMANIFEST',
			`manifest.format is ${JSON.stringify(manifest.format)}, expected ${JSON.stringify(FIRMWARE_FORMAT)}` +
				` or ${JSON.stringify(FIRMWARE_FORMAT_V2)}`
		);
	}
	if (typeof manifest.blob !== 'string' || manifest.blob.length === 0) {
		fail('EBADMANIFEST', 'manifest.blob must be a non-empty string');
	}
	if (manifest.blobBytes !== blobLength) {
		fail(
			'EBADBLOBLEN',
			`manifest.blobBytes is ${JSON.stringify(manifest.blobBytes)} but the blob is ${blobLength} bytes`
		);
	}
	if (typeof manifest.source !== 'string') {
		fail('EBADMANIFEST', 'manifest.source must be a string');
	}
	if (manifest.sourceSha256 !== undefined && typeof manifest.sourceSha256 !== 'string') {
		fail('EBADMANIFEST', 'manifest.sourceSha256 must be a string when present');
	}

	const writable = manifest.writable;
	if (!Array.isArray(writable)) fail('EBADMANIFEST', 'manifest.writable must be an array');
	const seenWritable = new Set();
	for (const w of writable) {
		checkAbsolutePath(w, 'manifest.writable');
		if (seenWritable.has(w)) fail('EBADPATH', `manifest.writable has a duplicate: ${JSON.stringify(w)}`, { path: w });
		seenWritable.add(w);
	}

	const entries = manifest.entries;
	if (!Array.isArray(entries) || entries.length === 0) {
		fail('EBADMANIFEST', 'manifest.entries must be a non-empty array');
	}
	if (entries.length > FIRMWARE_MAX_ENTRIES) {
		fail('EOVERSIZE', `manifest.entries has ${entries.length} rows (limit ${FIRMWARE_MAX_ENTRIES})`);
	}

	const counts = { entries: entries.length, dirs: 0, files: 0, symlinks: 0 };
	const seen = new Set();
	/* Hardlinked rows are resolved after the loop: a link may name an entry that
	 * appears later in the table, so the existence/kind/chain checks need every
	 * path first. */
	const hardlinks = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		const where = `manifest.entries[${i}]`;
		if (e === null || typeof e !== 'object' || Array.isArray(e)) fail('EBADENTRY', `${where} must be an object`);
		checkAbsolutePath(e.path, where);
		if (seen.has(e.path)) fail('EBADPATH', `${where}: duplicate entry path ${JSON.stringify(e.path)}`, { path: e.path });
		seen.add(e.path);
		if (typeof e.kind !== 'string' || !ENTRY_KINDS.has(e.kind)) {
			fail('EBADENTRY', `${where}: kind must be one of dir|file|symlink, got ${JSON.stringify(e.kind)}`, { path: e.path });
		}
		/* The optional hardlink alias belongs to regular files only: a directory
		 * or a symlink with one is a corrupt (or hand-made) manifest. */
		if (e.hardlink !== undefined && e.kind !== 'file') {
			fail('EBADENTRY', `${where}: only file entries may carry "hardlink" (${e.path} is ${e.kind})`, { path: e.path });
		}
		checkMode(e.mode, where);
		if (e.mtimeMs !== undefined && !Number.isFinite(e.mtimeMs)) {
			fail('EBADENTRY', `${where}: mtimeMs must be a number when present`, { path: e.path });
		}

		if (e.kind === 'dir') {
			counts.dirs++;
		} else if (e.kind === 'symlink') {
			if (typeof e.target !== 'string' || e.target.length === 0) {
				fail('EBADENTRY', `${where}: symlink ${e.path} needs a non-empty target`, { path: e.path });
			}
			if (e.target.includes('\0')) fail('EBADENTRY', `${where}: symlink target contains NUL`, { path: e.path });
			counts.symlinks++;
		} else {
			counts.files++;
			const offset = checkNonNegativeInt(e.offset, `${where}.offset`);
			const bytes = checkNonNegativeInt(e.bytes, `${where}.bytes`);
			if (e.size !== undefined) checkNonNegativeInt(e.size, `${where}.size`);
			if (offset + bytes > blobLength) {
				fail(
					'EBADOFFSET',
					`${where}: file ${e.path} window offset=${offset} bytes=${bytes} ` +
						`ends past blob end ${blobLength}`,
					{ path: e.path, offset }
				);
			}
			if (offset + bytes > Number.MAX_SAFE_INTEGER) {
				fail('EBADOFFSET', `${where}: file ${e.path} window overflows`, { path: e.path, offset });
			}
			if (e.hardlink !== undefined) {
				checkAbsolutePath(e.hardlink, `${where}.hardlink`);
				if (e.hardlink === e.path) {
					fail('EBADPATH', `${where}: file ${e.path} cannot be its own hardlink target`, { path: e.path });
				}
				/* The payload lives in the target's window; a hardlink with bytes
				 * of its own would make the blob ambiguous. */
				if (offset !== 0 || bytes !== 0) {
					fail(
						'EBADENTRY',
						`${where}: hardlink ${e.path} must not carry payload ` +
							`(offset=${offset} bytes=${bytes}, expected 0/0)`,
						{ path: e.path }
					);
				}
				hardlinks.push({ path: e.path, target: e.hardlink, where });
			}
		}
	}

	/* Second pass: every hardlink must name a payload owner. */
	if (hardlinks.length > 0) {
		const byPath = new Map();
		for (const e of entries) byPath.set(e.path, e);
		for (const h of hardlinks) {
			const target = byPath.get(h.target);
			if (!target) {
				fail('EBADENTRY', `${h.where}: hardlink ${h.path} names ${JSON.stringify(h.target)}, which is not in entries`, {
					path: h.path,
				});
			}
			if (target.kind !== 'file') {
				fail('EBADENTRY', `${h.where}: hardlink ${h.path} names ${h.target}, which is ${target.kind}, not a file`, {
					path: h.path,
				});
			}
			if (target.hardlink !== undefined) {
				fail('EBADENTRY', `${h.where}: hardlink ${h.path} names ${h.target}, which is itself a hardlink (chains are not allowed)`, {
					path: h.path,
				});
			}
		}
	}

	if (!seen.has('/')) fail('EBADMANIFEST', 'manifest.entries is missing the root directory entry "/"');
	const root = entries.find((e) => e.path === '/');
	if (root.kind !== 'dir') fail('EBADENTRY', 'the root entry "/" must be kind "dir"');

	return counts;
}

/** Cheap magic-only sniff; does not validate the rest of the container. */
export function isFirmwareContainer(bytes) {
	let u8;
	try {
		u8 = asBytes(bytes);
	} catch {
		return false;
	}
	if (u8.byteLength < FIRMWARE_MAGIC.length) return false;
	for (let i = 0; i < FIRMWARE_MAGIC.length; i++) {
		if (u8[i] !== FIRMWARE_MAGIC.charCodeAt(i)) return false;
	}
	return true;
}

/** True when the bytes start with the gzip magic `1f 8b`. */
function hasGzipMagic(u8) {
	return u8.byteLength >= 2 && u8[0] === 0x1f && u8[1] === 0x8b;
}

/**
 * Decide what a Worker `start` message's `imageFirmwareBytes` actually is.
 *
 * The page now caches the *decompressed* container and sends it with
 * `imageFirmwareIsContainer: true`, so a restart must not gunzip it again.
 * The gzip magic is still sniffed first and wins over the flag: a caller that
 * sets the flag on a `.c6img.gz` file is inflating, not skipping a step.  The
 * result tells the Worker whether to call DecompressionStream at all; this
 * function itself is pure and has no compression dependency, which is why the
 * decision is testable in Node.
 *
 * @param {{imageFirmwareBytes: Uint8Array|ArrayBuffer|ArrayBufferView,
 *          imageFirmwareIsContainer?: boolean}} message
 * @returns {{bytes: Uint8Array, encoding: 'raw'|'gzip'}} `raw` means the bytes
 *   are already the container and must NOT be inflated.
 */
export function firmwareStartBytes(message) {
	const value = message && message.imageFirmwareBytes;
	if (value === undefined || value === null) {
		fail('EBADTYPE', 'imageFirmwareBytes is required when firmware is supplied');
	}
	const bytes = asBytes(value, 'imageFirmwareBytes');
	/* `imageFirmwareIsContainer` documents the page's intent (and is accepted
	 * from the start message), but the two magic bytes are the authoritative
	 * test: a gzip upload must inflate even if the flag is wrong, and a
	 * container never starts with 1f 8b. */
	return { bytes, encoding: hasGzipMagic(bytes) ? 'gzip' : 'raw' };
}

/**
 * Parse one firmware container.
 *
 * @param {Uint8Array|ArrayBuffer} bytes  uncompressed container bytes
 * @returns {{manifest:object, blob:Uint8Array, meta:{magic:string, format:string,
 *   manifestBytes:number, blobBytes:number, totalBytes:number, entries:number,
 *   dirs:number, files:number, symlinks:number}}}
 */
export function parseFirmwareContainer(bytes) {
	const u8 = asBytes(bytes, 'firmware container');
	const total = u8.byteLength;
	if (total < FIRMWARE_HEADER_BYTES) {
		fail('ETRUNCATED', `container is ${total} bytes, need at least ${FIRMWARE_HEADER_BYTES} (magic + length)`);
	}
	for (let i = 0; i < FIRMWARE_MAGIC.length; i++) {
		if (u8[i] !== FIRMWARE_MAGIC.charCodeAt(i)) {
			fail(
				'EBADMAGIC',
				`bad magic: expected ${JSON.stringify(FIRMWARE_MAGIC)}, ` +
					`got ${JSON.stringify(String.fromCharCode(...u8.subarray(0, FIRMWARE_MAGIC.length)))}`
			);
		}
	}
	const manifestBytes = ((u8[8] | (u8[9] << 8) | (u8[10] << 16) | (u8[11] << 24)) >>> 0);
	if (manifestBytes > FIRMWARE_MAX_MANIFEST_BYTES) {
		fail('EOVERSIZE', `manifest length ${manifestBytes} exceeds the ${FIRMWARE_MAX_MANIFEST_BYTES}-byte limit`);
	}
	if (manifestBytes === 0) fail('EBADMANIFEST', 'manifest length is zero');
	const blobStart = FIRMWARE_HEADER_BYTES + manifestBytes;
	if (blobStart > total) {
		fail('ETRUNCATED', `container is ${total} bytes but the manifest alone needs ${blobStart}`);
	}
	let json;
	try {
		json = strictDecoder.decode(u8.subarray(FIRMWARE_HEADER_BYTES, blobStart));
	} catch (err) {
		fail('EBADMANIFEST', `manifest is not valid UTF-8: ${err.message}`);
	}
	let manifest;
	try {
		manifest = JSON.parse(json);
	} catch (err) {
		fail('EBADMANIFEST', `manifest JSON does not parse: ${err.message}`);
	}
	/*
	 * Reject a newer format *first*, before the length checks: a `/2` container
	 * carries a modules blob after the `/1` blob, which would otherwise surface
	 * as a confusing "trailing bytes" (ELENGTH) or "blob too short" error.  The
	 * stable answer is "this reader is too old", which is what lets an old page
	 * show an honest message instead of a corruption warning.
	 */
	if (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)
		&& manifest.format === FIRMWARE_FORMAT_V2) {
		fail(
			'EBADMANIFEST',
			`container format is ${JSON.stringify(FIRMWARE_FORMAT_V2)}, but this reader only ` +
				`understands ${JSON.stringify(FIRMWARE_FORMAT)} (upgrade the reader)`,
			{ format: manifest.format }
		);
	}
	/*
	 * The blob is the rest of the container, but its *declared* length is
	 * authoritative: a declared length past the end means the upload was cut
	 * short, and bytes past the declared end mean a corrupted/trailing payload.
	 * Both are rejected here, before the manifest is validated against the blob.
	 */
	const declared = manifest && typeof manifest === 'object' ? manifest.blobBytes : undefined;
	if (!Number.isSafeInteger(declared) || declared < 0) {
		fail('EBADMANIFEST', `manifest.blobBytes must be a non-negative integer, got ${JSON.stringify(declared)}`);
	}
	const available = total - blobStart;
	if (declared > available) {
		fail('EBADBLOBLEN', `manifest.blobBytes is ${declared} but only ${available} byte(s) follow the manifest`);
	}
	if (declared < available) {
		fail('ELENGTH', `container has ${available - declared} trailing byte(s) after the declared blob`);
	}
	const blob = u8.subarray(blobStart, blobStart + declared);
	const counts = validateManifest(manifest, blob.byteLength);
	return {
		manifest,
		blob,
		meta: {
			magic: FIRMWARE_MAGIC,
			format: manifest.format,
			manifestBytes,
			blobBytes: blob.byteLength,
			totalBytes: total,
			entries: counts.entries,
			dirs: counts.dirs,
			files: counts.files,
			symlinks: counts.symlinks,
		},
	};
}

/**
 * Serialize `manifest` + `blob` into one firmware container.
 *
 * The manifest is re-encoded compactly (the layout is stable but whitespace is
 * not significant), `blobBytes` is filled in from the blob, and the whole
 * manifest is validated first so we never emit a container the parser (or the
 * page VFS) would reject.
 *
 * @param {object} manifest  c6os-x64-alpine-image/1 manifest
 * @param {Uint8Array|ArrayBuffer} [blob]
 * @returns {Uint8Array} container bytes (uncompressed; gzip it for .c6img.gz)
 */
export function serializeFirmwareContainer(manifest, blob) {
	const blobBytes = blob === undefined || blob === null ? new Uint8Array(0) : asBytes(blob, 'blob');
	if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
		fail('EBADMANIFEST', 'manifest must be a JSON object');
	}
	if (manifest.blobBytes !== undefined && manifest.blobBytes !== blobBytes.byteLength) {
		fail(
			'EBADBLOBLEN',
			`manifest.blobBytes is ${JSON.stringify(manifest.blobBytes)} but the blob is ${blobBytes.byteLength} bytes`
		);
	}
	const full = { ...manifest, blobBytes: blobBytes.byteLength };
	const counts = validateManifest(full, blobBytes.byteLength);
	void counts;
	const json = textEncoder.encode(JSON.stringify(full));
	if (json.byteLength > FIRMWARE_MAX_MANIFEST_BYTES) {
		fail('EOVERSIZE', `manifest JSON is ${json.byteLength} bytes (limit ${FIRMWARE_MAX_MANIFEST_BYTES})`);
	}
	const out = new Uint8Array(FIRMWARE_HEADER_BYTES + json.byteLength + blobBytes.byteLength);
	for (let i = 0; i < FIRMWARE_MAGIC.length; i++) out[i] = FIRMWARE_MAGIC.charCodeAt(i);
	new DataView(out.buffer).setUint32(FIRMWARE_MAGIC.length, json.byteLength, true);
	out.set(json, FIRMWARE_HEADER_BYTES);
	out.set(blobBytes, FIRMWARE_HEADER_BYTES + json.byteLength);
	return out;
}

/* ======================================================================== *
 * Version 2: the /1 container plus installed wasm modules
 * ======================================================================== */

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Validate `manifest.modules` against a modules blob of `modulesBytes`.
 * Returns the counters `{ modules, bytes }`.  A module row is the installer's
 * manifest entry plus `offset`/`bytes`/`sha256`, all of which are required: a
 * module the loader cannot address or verify must never reach a page.
 */
function validateModules(manifest, modulesBytes) {
	const rows = manifest.modules;
	if (!Array.isArray(rows)) fail('EBADMANIFEST', 'manifest.modules must be an array');
	if (rows.length > FIRMWARE_MAX_ENTRIES) {
		fail('EOVERSIZE', `manifest.modules has ${rows.length} rows (limit ${FIRMWARE_MAX_ENTRIES})`);
	}
	if (manifest.modulesBytes !== modulesBytes) {
		fail(
			'EBADBLOBLEN',
			`manifest.modulesBytes is ${JSON.stringify(manifest.modulesBytes)} but the modules blob is ${modulesBytes} bytes`
		);
	}
	const seen = new Set();
	let total = 0;
	for (let i = 0; i < rows.length; i++) {
		const m = rows[i];
		const where = `manifest.modules[${i}]`;
		if (m === null || typeof m !== 'object' || Array.isArray(m)) fail('EBADENTRY', `${where} must be an object`);
		checkAbsolutePath(m.path, `${where}.path`);
		if (seen.has(m.path)) fail('EBADPATH', `${where}: duplicate module path ${JSON.stringify(m.path)}`, { path: m.path });
		seen.add(m.path);
		if (typeof m.kind !== 'string' || !['program', 'dso', 'image'].includes(m.kind)) {
			fail('EBADENTRY', `${where}: kind must be program|dso|image, got ${JSON.stringify(m.kind)}`, { path: m.path });
		}
		if (typeof m.sha256 !== 'string' || !SHA256_HEX.test(m.sha256)) {
			fail('EBADENTRY', `${where}: sha256 must be 64 lowercase hex digits`, { path: m.path });
		}
		if (typeof m.elfSha256 !== 'string' || !SHA256_HEX.test(m.elfSha256)) {
			fail('EBADENTRY', `${where}: elfSha256 must be 64 lowercase hex digits`, { path: m.path });
		}
		if (m.soname !== null && typeof m.soname !== 'string') {
			fail('EBADENTRY', `${where}: soname must be a string or null`, { path: m.path });
		}
		if (!Array.isArray(m.needed) || m.needed.some((n) => typeof n !== 'string')) {
			fail('EBADENTRY', `${where}: needed must be an array of strings`, { path: m.path });
		}
		const offset = checkNonNegativeInt(m.offset, `${where}.offset`);
		const bytes = checkNonNegativeInt(m.bytes, `${where}.bytes`);
		if (bytes === 0) fail('EBADENTRY', `${where}: a module row must carry bytes`, { path: m.path });
		if (offset + bytes > modulesBytes) {
			fail(
				'EBADOFFSET',
				`${where}: module ${m.path} window offset=${offset} bytes=${bytes} ends past the modules blob (${modulesBytes})`,
				{ path: m.path, offset }
			);
		}
		if (m.exports !== undefined) {
			if (!Array.isArray(m.exports)) fail('EBADENTRY', `${where}: exports must be an array`, { path: m.path });
			for (const x of m.exports) {
				if (x === null || typeof x !== 'object') fail('EBADENTRY', `${where}: export rows must be objects`, { path: m.path });
				if (typeof x.name !== 'string' || x.name.length === 0) {
					fail('EBADENTRY', `${where}: export name must be a non-empty string`, { path: m.path });
				}
				checkNonNegativeInt(x.slot, `${where}.exports[].slot`);
				checkNonNegativeInt(x.addr, `${where}.exports[].addr`);
			}
		}
		total += bytes;
	}
	return { modules: rows.length, bytes: total };
}

/**
 * Parse a `c6os-x64-alpine-image/2` container.
 *
 * @param {Uint8Array|ArrayBuffer} bytes uncompressed container
 * @returns {{manifest:object, blob:Uint8Array, modulesBlob:Uint8Array,
 *   modules:Map<string,Uint8Array>, meta:object}}
 */
export function parseFirmwareContainerV2(bytes) {
	const u8 = asBytes(bytes, 'firmware container');
	const total = u8.byteLength;
	if (total < FIRMWARE_HEADER_BYTES) {
		fail('ETRUNCATED', `container is ${total} bytes, need at least ${FIRMWARE_HEADER_BYTES} (magic + length)`);
	}
	for (let i = 0; i < FIRMWARE_MAGIC.length; i++) {
		if (u8[i] !== FIRMWARE_MAGIC.charCodeAt(i)) {
			fail('EBADMAGIC', `bad magic: expected ${JSON.stringify(FIRMWARE_MAGIC)}`);
		}
	}
	const manifestBytes = ((u8[8] | (u8[9] << 8) | (u8[10] << 16) | (u8[11] << 24)) >>> 0);
	if (manifestBytes > FIRMWARE_MAX_MANIFEST_BYTES) {
		fail('EOVERSIZE', `manifest length ${manifestBytes} exceeds the ${FIRMWARE_MAX_MANIFEST_BYTES}-byte limit`);
	}
	if (manifestBytes === 0) fail('EBADMANIFEST', 'manifest length is zero');
	const blobStart = FIRMWARE_HEADER_BYTES + manifestBytes;
	if (blobStart > total) fail('ETRUNCATED', `container is ${total} bytes but the manifest alone needs ${blobStart}`);
	let json;
	try {
		json = strictDecoder.decode(u8.subarray(FIRMWARE_HEADER_BYTES, blobStart));
	} catch (err) {
		fail('EBADMANIFEST', `manifest is not valid UTF-8: ${err.message}`);
	}
	let manifest;
	try {
		manifest = JSON.parse(json);
	} catch (err) {
		fail('EBADMANIFEST', `manifest JSON does not parse: ${err.message}`);
	}
	if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
		fail('EBADMANIFEST', 'manifest must be a JSON object');
	}
	if (manifest.format === FIRMWARE_FORMAT) {
		fail('EBADMANIFEST', `container is ${JSON.stringify(FIRMWARE_FORMAT)}; use parseFirmwareContainer() (v1)`);
	}
	if (manifest.format !== FIRMWARE_FORMAT_V2) {
		fail('EBADMANIFEST', `manifest.format is ${JSON.stringify(manifest.format)}, expected ${JSON.stringify(FIRMWARE_FORMAT_V2)}`);
	}
	const declared = manifest.blobBytes;
	if (!Number.isSafeInteger(declared) || declared < 0) {
		fail('EBADMANIFEST', `manifest.blobBytes must be a non-negative integer, got ${JSON.stringify(declared)}`);
	}
	const modulesBytes = manifest.modulesBytes;
	if (!Number.isSafeInteger(modulesBytes) || modulesBytes < 0) {
		fail('EBADMANIFEST', `manifest.modulesBytes must be a non-negative integer, got ${JSON.stringify(modulesBytes)}`);
	}
	const available = total - blobStart;
	if (declared + modulesBytes > available) {
		fail('EBADBLOBLEN', `blob+modules need ${declared + modulesBytes} byte(s) but only ${available} follow the manifest`);
	}
	if (declared + modulesBytes < available) {
		fail('ELENGTH', `container has ${available - declared - modulesBytes} trailing byte(s) after the declared payload`);
	}
	const blob = u8.subarray(blobStart, blobStart + declared);
	const modulesBlob = u8.subarray(blobStart + declared, blobStart + declared + modulesBytes);
	const rootCounts = validateManifest(manifest, blob.byteLength);
	const counts = validateModules(manifest, modulesBlob.byteLength);
	const modules = new Map();
	for (const m of manifest.modules) {
		modules.set(m.path, modulesBlob.subarray(m.offset, m.offset + m.bytes));
	}
	return {
		manifest,
		blob,
		modulesBlob,
		modules,
		meta: {
			magic: FIRMWARE_MAGIC,
			format: manifest.format,
			manifestBytes,
			blobBytes: blob.byteLength,
			modulesBytes: modulesBlob.byteLength,
			totalBytes: total,
			entries: rootCounts.entries,
			dirs: rootCounts.dirs,
			files: rootCounts.files,
			symlinks: rootCounts.symlinks,
			modules: counts.modules,
			moduleBytes: counts.bytes,
		},
	};
}

/**
 * Serialize a `/2` container: the `/1` manifest+blob are validated exactly as
 * version 1 validates them, then the modules blob is validated against its
 * own table.  Nothing about the `/1` layout changes, so a `/1` reader that
 * (correctly) refuses this file sees a format error, not a malformed image.
 *
 * @param {object} manifest c6os-x64-alpine-image/2 manifest
 * @param {Uint8Array|ArrayBuffer} [blob] the `/1` rootfs blob
 * @param {Uint8Array|ArrayBuffer} [modulesBlob] the `.c6wasm` bytes
 * @returns {Uint8Array} container bytes (uncompressed)
 */
export function serializeFirmwareContainerV2(manifest, blob, modulesBlob) {
	const blobBytes = blob === undefined || blob === null ? new Uint8Array(0) : asBytes(blob, 'blob');
	const modBytes = modulesBlob === undefined || modulesBlob === null ? new Uint8Array(0) : asBytes(modulesBlob, 'modules blob');
	if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
		fail('EBADMANIFEST', 'manifest must be a JSON object');
	}
	if (manifest.format !== FIRMWARE_FORMAT_V2) {
		fail('EBADMANIFEST', `serializeFirmwareContainerV2 needs format ${JSON.stringify(FIRMWARE_FORMAT_V2)}`);
	}
	if (manifest.blobBytes !== undefined && manifest.blobBytes !== blobBytes.byteLength) {
		fail('EBADBLOBLEN', `manifest.blobBytes is ${JSON.stringify(manifest.blobBytes)} but the blob is ${blobBytes.byteLength} bytes`);
	}
	if (manifest.modulesBytes !== undefined && manifest.modulesBytes !== modBytes.byteLength) {
		fail(
			'EBADBLOBLEN',
			`manifest.modulesBytes is ${JSON.stringify(manifest.modulesBytes)} but the modules blob is ${modBytes.byteLength} bytes`
		);
	}
	const full = { ...manifest, blobBytes: blobBytes.byteLength, modulesBytes: modBytes.byteLength };
	validateManifest(full, blobBytes.byteLength);
	validateModules(full, modBytes.byteLength);
	const json = textEncoder.encode(JSON.stringify(full));
	if (json.byteLength > FIRMWARE_MAX_MANIFEST_BYTES) {
		fail('EOVERSIZE', `manifest JSON is ${json.byteLength} bytes (limit ${FIRMWARE_MAX_MANIFEST_BYTES})`);
	}
	const out = new Uint8Array(FIRMWARE_HEADER_BYTES + json.byteLength + blobBytes.byteLength + modBytes.byteLength);
	for (let i = 0; i < FIRMWARE_MAGIC.length; i++) out[i] = FIRMWARE_MAGIC.charCodeAt(i);
	new DataView(out.buffer).setUint32(FIRMWARE_MAGIC.length, json.byteLength, true);
	out.set(json, FIRMWARE_HEADER_BYTES);
	out.set(blobBytes, FIRMWARE_HEADER_BYTES + json.byteLength);
	out.set(modBytes, FIRMWARE_HEADER_BYTES + json.byteLength + blobBytes.byteLength);
	return out;
}

/**
 * Format-dispatching parse for a caller that accepts both container versions.
 *
 * A `/1` caller that must stay strict keeps calling `parseFirmwareContainer()`
 * (it rejects `/2` up front); this helper is for the page upload box and the
 * image cache, which should carry installed modules through instead of
 * refusing a newer file.  Throws the same `FirmwareError` codes either way.
 */
export function parseFirmwareContainerAny(bytes) {
	const u8 = asBytes(bytes, 'firmware container');
	if (u8.byteLength < FIRMWARE_HEADER_BYTES) {
		fail('ETRUNCATED', `container is ${u8.byteLength} bytes, need at least ${FIRMWARE_HEADER_BYTES} (magic + length)`);
	}
	const manifestBytes = ((u8[8] | (u8[9] << 8) | (u8[10] << 16) | (u8[11] << 24)) >>> 0);
	if (manifestBytes > FIRMWARE_MAX_MANIFEST_BYTES) {
		fail('EOVERSIZE', `manifest length ${manifestBytes} exceeds the ${FIRMWARE_MAX_MANIFEST_BYTES}-byte limit`);
	}
	if (manifestBytes === 0) fail('EBADMANIFEST', 'manifest length is zero');
	const blobStart = FIRMWARE_HEADER_BYTES + manifestBytes;
	if (blobStart > u8.byteLength) {
		fail('ETRUNCATED', `container is ${u8.byteLength} bytes but the manifest alone needs ${blobStart}`);
	}
	let probe;
	try {
		probe = JSON.parse(strictDecoder.decode(u8.subarray(FIRMWARE_HEADER_BYTES, blobStart)));
	} catch (err) {
		fail('EBADMANIFEST', `manifest JSON does not parse: ${err.message}`);
	}
	if (probe && typeof probe === 'object' && probe.format === FIRMWARE_FORMAT_V2) return parseFirmwareContainerV2(u8);
	return parseFirmwareContainer(u8);
}

/**
 * The container's own guest: the module row for the image's entry ELF.
 *
 * A `/2` container built by `tools/x64-docker-guest.mjs` carries ONE module
 * row for the lifted `/bin/busybox` (`kind: "image"`), whose bytes are
 * therefore the guest wasm itself: booting that container does not need a
 * separate `busybox-sh-uya.wasm` download at all.  `needed`/`carries` list the
 * DSO(s) linked into the same module (`/lib/libc.musl-x86_64.so.1` here), and
 * `elfSha256` is the digest of the *native* ELF that was lifted, which is how
 * a reader proves the guest came from the docker image and not from some
 * other build.
 *
 * The declared `sha256` of the module bytes is carried through, not re-hashed
 * here: this function is synchronous and runs in the Worker, and the bytes are
 * either already validated by the page (`parseFirmwareContainerAny`) or, for
 * the default container, by the deploy gate (`tools/wasm-browser/
 * build-x64-alpine.mjs`) and the pre-publish acceptance run.  A `/1` container
 * (no modules table) returns `null`, and the caller keeps its old separate
 * guest path.
 *
 * @param {{manifest:object, modules:Map<string,Uint8Array>}|null} parsed
 *   result of `parseFirmwareContainerAny()`
 * @returns {{path:string, bytes:Uint8Array, sha256:string, elfSha256:string,
 *   needed:string[], carries:string[], tableBase:number}|null}
 */
export function firmwareGuestModule(parsed) {
	if (!parsed || typeof parsed !== 'object') return null;
	const rows = parsed.manifest && Array.isArray(parsed.manifest.modules)
		? parsed.manifest.modules
		: null;
	if (!rows || rows.length === 0) return null;
	if (!(parsed.modules instanceof Map) || parsed.modules.size === 0) return null;
	const row = rows.find((m) => m && m.kind === 'image') || rows[0];
	if (!row || typeof row !== 'object') return null;
	const key = row.path || row.module;
	const bytes = (key && parsed.modules.get(key)) || null;
	if (!bytes || !bytes.byteLength) return null;
	return {
		path: String(key),
		bytes,
		sha256: typeof row.sha256 === 'string' ? row.sha256 : '',
		elfSha256: typeof row.elfSha256 === 'string' ? row.elfSha256 : '',
		needed: Array.isArray(row.needed) ? row.needed.slice() : [],
		carries: Array.isArray(row.carries) ? row.carries.slice() : [],
		tableBase: Number.isSafeInteger(row.tableBase) ? row.tableBase : 0,
	};
}

/**
 * Install one extra `.c6wasm` program into an ALREADY-PARSED firmware, as if
 * the container itself carried it (milestone W4, docs/wasm-gui-w4-lift-findings.md
 * §6: "module store, runtime install — no image rebuild").
 *
 * Why not a container row: a container is content-addressed and pinned (the
 * deploy gate compares its sha256 byte for byte), so a program that is still
 * being iterated on cannot be a row of it.  Everything the page does AFTER the
 * parse reads the two structures this function appends to, so an install here
 * is indistinguishable from an installed row:
 *
 *   - `manifest.modules` gains a `kind:"program"` row, which the adapter's
 *     module store (createModuleStore -> resolveInstalledModule) resolves on
 *     execve() by path and by basename;
 *   - `manifest.entries` gains a 0-byte 0755 `kind:"file"` row, which is what
 *     the published container already does for the ELF of every installed
 *     module: the name exists for `ls`, `stat` and the shell's PATH search,
 *     while the bytes execve runs come from the store;
 *   - `modules` (the path -> bytes Map) gains the module bytes.
 *
 * Nothing is re-serialised, so the container stays byte-identical on the wire
 * and its published sha256 / the rootfs version manifest keep describing it.
 * A `/1` firmware (no modules table) gets one here.
 *
 * @param {{manifest:object, modules:Map<string,Uint8Array>}} fw
 *   the object `parseFirmwareStart()` returned
 * @param {{path:string, bytes:Uint8Array, argv?:string[], mode?:number,
 *   sha256?:string}} spec `path` is the absolute guest path the shell execs.
 *   `bytes` must be a wasm module: the magic is checked, because a store row
 *   whose bytes are not a module turns "command not found" into a trap at
 *   instance creation.
 * @returns {object} the same firmware object, for chaining
 */
export function installExtraProgram(fw, spec) {
	if (!fw || typeof fw !== 'object' || !fw.manifest
		|| typeof fw.manifest !== 'object') {
		fail('EBADMANIFEST', 'installExtraProgram needs a parsed firmware');
	}
	const path = spec && spec.path;
	if (typeof path !== 'string' || !path.startsWith('/') || path.length < 2) {
		fail('EBADPATH', `extra program path ${JSON.stringify(path)} is not absolute`);
	}
	if (path.includes('\0')) fail('EBADPATH', 'extra program path has a NUL');
	const bytes = asBytes(spec.bytes, 'extra program bytes');
	if (bytes.byteLength < 8) {
		fail('EBADENTRY', `extra program ${path} is only ${bytes.byteLength} B`);
	}
	/* \0asm */
	if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73
		|| bytes[3] !== 0x6d) {
		fail('EBADMAGIC', `extra program ${path} is not a wasm module`);
	}
	const manifest = fw.manifest;
	if (!Array.isArray(manifest.entries)) {
		fail('EBADMANIFEST', 'firmware manifest has no entries to install into');
	}
	if (!Array.isArray(manifest.modules)) manifest.modules = [];
	if (manifest.modules.some((m) => m && m.path === path)) {
		fail('EBADENTRY', `extra program ${path} is already installed`);
	}
	/* The Map is what createModuleStore({modules}) reads; a /1 parse has
	 * none, so make one here.  Rows are keyed by path, the key
	 * firmwareApplicationRow() already uses. */
	if (!(fw.modules instanceof Map)) fw.modules = new Map();
	fw.modules.set(path, bytes);
	manifest.modules.push({
		path,
		kind: 'program',
		module: path,
		soname: null,
		needed: [],
		argv: Array.isArray(spec.argv) ? spec.argv.slice() : [path.split('/').pop()],
		sha256: typeof spec.sha256 === 'string' ? spec.sha256 : '',
		offset: 0,
		bytes: bytes.byteLength,
	});
	/* A 0-byte executable row: the name exists for the shell and `ls`, the
	 * bytes live in the store (see the note above).  Skipped when the image
	 * already carries the file, so an installed program never rewrites a row. */
	if (!manifest.entries.some((e) => e && e.path === path)) {
		manifest.entries.push({
			path,
			kind: 'file',
			mode: Number.isInteger(spec.mode) ? spec.mode : 0o755,
			offset: 0,
			bytes: 0,
		});
	}
	if (fw.meta && typeof fw.meta === 'object') {
		fw.meta.modules = (fw.meta.modules || 0) + 1;
		fw.meta.moduleBytes = (fw.meta.moduleBytes || 0) + bytes.byteLength;
		if (Number.isInteger(fw.meta.moduleCount)) fw.meta.moduleCount += 1;
	}
	return fw;
}
