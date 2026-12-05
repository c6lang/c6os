/*
 * app-store.mjs — the OPFS side of the wasm-alpine installer.
 *
 * WHY THIS FILE EXISTS
 *   `web/alpine` has no persistent filesystem: the guest root is memfs, so an
 *   `apk add`ed app disappears on reload.  Instrumenting a module on the
 *   loader (§11 of docs/wasm-app-interrupt-options.md) is therefore not enough
 *   to call the result an *installation*: the bytes it belongs to are gone.
 *   This module is the one persistent layer behind both halves:
 *
 *     /c6os/installed/index.json             the store's manifest
 *     /c6os/installed/<rawSha>/raw.wasm      the module exactly as installed
 *     /c6os/installed/<rawSha>/instr.wasm    the rewriter's output for it
 *
 * WHY OPFS
 *   It is the only durable, per-origin, quota-managed filesystem a page and its
 *   Worker both have.  It survives reload, a Worker restart and a browser
 *   restart; it is *not* a filesystem the guest can see, and "clear site data"
 *   removes it — both facts are stated in the HUD (see the store note in
 *   web/alpine/index.html) because the installer must not promise more than the
 *   platform keeps.
 *
 * KEY
 *   The directory is content-addressed by `sha256(raw)`; the entry KEY is
 *   `<rawSha>.<rev>.<policy>` where rev is `INSTRUMENTER_REV` and policy is
 *   `emittedPolicyTag()` — the only inputs that change the emitted bytes.
 *   Slice length, timeout and kill policy are runtime state and deliberately
 *   absent: changing them must never invalidate an installed app.
 *
 * WHO WRITES
 *   The Worker writes at boot (verification repairs: dropping an invalidated
 *   `instr.wasm`, deleting a torn entry) because it is the component that can
 *   still await: it does all of this before the guest starts.  During the
 *   session the guest is synchronous and the Worker cannot await anything, so
 *   it posts `store-*` messages and the PAGE writes (alpine-page.js).  A boot
 *   write always completes before the first session write, so index.json is
 *   never modified by two components at once.
 */
import {
	INSTRUMENTER_REV,
	emittedPolicyTag,
} from '../../wasm-browser/instrument-budget.mjs';

export const STORE_FORMAT = 'c6os-installed/1';
export const STORE_ROOT_DIR = 'c6os';
export const STORE_INSTALLED_DIR = 'installed';
export const STORE_INDEX_FILE = 'index.json';
export const STORE_RAW_FILE = 'raw.wasm';
export const STORE_INSTR_FILE = 'instr.wasm';

/** `<rawSha>.<rev>.<policy>`: sha256(raw) + instrumenter rev + emitted-code policy. */
export function entryKey(rawSha, rev = INSTRUMENTER_REV, policy = emittedPolicyTag()) {
	return String(rawSha) + '.' + (rev | 0) + '.' + String(policy);
}

export function storeIdentity() {
	return { rev: INSTRUMENTER_REV, policy: emittedPolicyTag(), format: STORE_FORMAT };
}

export function emptyIndex() {
	return {
		format: STORE_FORMAT,
		rev: INSTRUMENTER_REV,
		policy: emittedPolicyTag(),
		updatedAt: 0,
		entries: {},
	};
}

/** Normalize a parsed index.json; anything unreadable becomes an empty index. */
export function normalizeIndex(parsed) {
	if (!parsed || typeof parsed !== 'object' || typeof parsed.entries !== 'object' ||
		parsed.entries === null) {
		return emptyIndex();
	}
	const entries = {};
	for (const [key, value] of Object.entries(parsed.entries)) {
		if (!value || typeof value !== 'object') continue;
		const rawSha = String(value.rawSha || '');
		if (!/^[0-9a-f]{64}$/.test(rawSha)) continue;
		entries[key] = {
			key,
			rawSha,
			rawBytes: Number(value.rawBytes) || 0,
			instrSha: typeof value.instrSha === 'string' ? value.instrSha : '',
			instrBytes: Number(value.instrBytes) || 0,
			loops: Number(value.loops) || 0,
			rev: Number(value.rev) || 0,
			policy: String(value.policy || ''),
			ms: Number(value.ms) || 0,
			status: value.status === 'unsupported' || value.status === 'pending'
				? value.status : 'instrumented',
			reason: value.reason ? String(value.reason) : null,
			offset: Number.isInteger(value.offset) ? value.offset : null,
			path: typeof value.path === 'string' ? value.path : '',
			source: value.source === 'image' || value.source === 'exec' ? value.source : 'apk',
			apk: value.apk && typeof value.apk === 'object'
				? {
					name: String(value.apk.name || ''),
					version: String(value.apk.version || ''),
					provides: Array.isArray(value.apk.provides)
						? value.apk.provides.map(String) : [],
					origin: value.apk.origin ? String(value.apk.origin) : '',
				}
				: null,
			installedAt: Number(value.installedAt) || 0,
			lastUsedAt: Number(value.lastUsedAt) || 0,
			uses: Number(value.uses) || 0,
			verifyError: value.verifyError ? String(value.verifyError) : null,
			bytesIn: Number(value.bytesIn) || 0,
			bytesOut: Number(value.bytesOut) || 0,
		};
	}
	return {
		format: STORE_FORMAT,
		rev: Number(parsed.rev) || 0,
		policy: String(parsed.policy || ''),
		updatedAt: Number(parsed.updatedAt) || 0,
		entries,
	};
}

/* ---- capability ---------------------------------------------------------- */

export function storeCapability() {
	try {
		const storage = globalThis.navigator && globalThis.navigator.storage;
		if (!storage || typeof storage.getDirectory !== 'function') {
			return { available: false, reason: 'navigator.storage.getDirectory is unavailable' };
		}
		return { available: true, reason: null };
	} catch (error) {
		return { available: false, reason: String((error && error.message) || error) };
	}
}

/* ---- handles ------------------------------------------------------------- */

async function installedDir(create) {
	if (!storeCapability().available) throw new Error('OPFS is unavailable');
	const root = await navigator.storage.getDirectory();
	const c6os = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: !!create });
	return c6os.getDirectoryHandle(STORE_INSTALLED_DIR, { create: !!create });
}

/* The entry directory is keyed by the RAW content hash only: a rev bump
 * replaces instr.wasm in place (exactly one rewrite) instead of orphaning a
 * second copy of the same megabytes. */
async function entryDir(rawSha, create) {
	const parent = await installedDir(create);
	return parent.getDirectoryHandle(rawSha, { create: !!create });
}

export async function readFileFrom(dir, name) {
	try {
		const handle = await dir.getFileHandle(name);
		const file = await handle.getFile();
		return new Uint8Array(await file.arrayBuffer());
	} catch {
		return null;
	}
}

export async function writeFileTo(dir, name, bytes) {
	const handle = await dir.getFileHandle(name, { create: true });
	const writable = await handle.createWritable();
	try {
		await writable.write(bytes);
	} finally {
		await writable.close();
	}
	return bytes.byteLength;
}

export async function removeFileFrom(dir, name) {
	try {
		await dir.removeEntry(name);
		return true;
	} catch {
		return false;
	}
}

/* ---- index --------------------------------------------------------------- */

export async function readIndex() {
	try {
		const dir = await installedDir(false);
		const bytes = await readFileFrom(dir, STORE_INDEX_FILE);
		if (!bytes) return emptyIndex();
		return normalizeIndex(JSON.parse(new TextDecoder().decode(bytes)));
	} catch {
		/* A torn or unparseable index is treated as empty: every app it named
		 * stays on disk but is not overlaid, and the next install rewrites
		 * index.json.  Never throw the boot away for it. */
		return emptyIndex();
	}
}

export async function writeIndex(index) {
	const dir = await installedDir(true);
	index.format = STORE_FORMAT;
	index.rev = INSTRUMENTER_REV;
	index.policy = emittedPolicyTag();
	index.updatedAt = Date.now();
	const bytes = new TextEncoder().encode(JSON.stringify(index));
	await writeFileTo(dir, STORE_INDEX_FILE, bytes);
	return bytes.byteLength;
}

/* ---- entry files --------------------------------------------------------- */

export async function readEntryFile(rawSha, name) {
	try {
		const dir = await entryDir(rawSha, false);
		return await readFileFrom(dir, name);
	} catch {
		return null;
	}
}

export async function writeEntryFile(rawSha, name, bytes) {
	const dir = await entryDir(rawSha, true);
	return writeFileTo(dir, name, bytes);
}

export async function dropEntryInstr(rawSha) {
	try {
		const dir = await entryDir(rawSha, false);
		return await removeFileFrom(dir, STORE_INSTR_FILE);
	} catch {
		return false;
	}
}

export async function deleteEntry(rawSha) {
	try {
		const parent = await installedDir(false);
		await parent.removeEntry(rawSha, { recursive: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Measure the store the way the quota policy needs it: actual file sizes on
 * disk, not the sizes the index recorded (a truncated write must show up).
 */
export async function measureStore(index) {
	const bytes = { raw: 0, instr: 0, index: 0, entries: 0, instrEntries: 0 };
	try {
		const dir = await installedDir(false);
		const indexBytes = await readFileFrom(dir, STORE_INDEX_FILE);
		bytes.index = indexBytes ? indexBytes.byteLength : 0;
		for (const rawDirName of Object.keys(index.entries)) {
			const sha = index.entries[rawDirName].rawSha;
			const raw = await readEntryFile(sha, STORE_RAW_FILE);
			if (raw) bytes.raw += raw.byteLength;
			const instr = await readEntryFile(sha, STORE_INSTR_FILE);
			if (instr) {
				bytes.instr += instr.byteLength;
				bytes.instrEntries += 1;
			}
			bytes.entries += 1;
		}
	} catch {
		/* measurement is diagnostics: an unavailable OPFS is reported by
		 * storeCapability(), not by throwing here */
	}
	return bytes;
}

/** navigator.storage.estimate(), normalized; nulls when the browser omits it. */
export async function storageEstimate() {
	try {
		const storage = globalThis.navigator && globalThis.navigator.storage;
		if (!storage || typeof storage.estimate !== 'function') return null;
		const estimate = await storage.estimate();
		if (!estimate) return null;
		const usage = Number(estimate.usage) || 0;
		const quota = Number(estimate.quota) || 0;
		return {
			usage,
			quota,
			ratio: quota > 0 ? usage / quota : null,
			details: estimate.usageDetails || null,
		};
	} catch {
		return null;
	}
}

export async function sha256Hex(bytes) {
	const subtle = globalThis.crypto && globalThis.crypto.subtle;
	if (!subtle) return null;
	const digest = await subtle.digest('SHA-256', bytes);
	const view = new Uint8Array(digest);
	let hex = '';
	for (const byte of view) hex += byte.toString(16).padStart(2, '0');
	return hex;
}