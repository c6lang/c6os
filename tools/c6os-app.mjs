/* SPDX-License-Identifier: MIT */
/*
 * tools/c6os-app.mjs — the `c6os-app/1` container: one app identity, one or
 * more instruction-format artifacts.
 *
 * The contract is docs/c6os-wasm-linux-app.md §0.2 (and docs/x64-installer.md
 * "需要的接口" item 1): a `c6os-app/1` package is a tar whose FIRST member is
 * `manifest.json`, with the app identity (name/version/abi/entry/needs) kept
 * separate from the artifacts.  The installer picks one artifact by the
 * target's ordered `supportedFormats`, resolves `needs` by app identity (never
 * by format), and records the chosen format as `app.format`.
 *
 *   { "format": "c6os-app/1",
 *     "app": { "name", "version", "abi": "c6os-linux/1", "entry", "needs": [] },
 *     "artifacts": [ { "format": "c6wasm"|"x64"|"arm64"|…, "path",
 *                      "sha256", "size", "module": { … } } ],
 *     "install": { "modulesDir", "links": [] } }
 *
 * `artifacts[].path` is the app's install path inside the image (`/bin/sh`);
 * the tar member carrying it is that path without the leading `/`.
 *
 * The only host dependency is `node:crypto` (sha256 for `artifacts[].sha256`);
 * a page-side reader swaps in WebCrypto there, everything else is plain
 * Buffer/Map logic that runs unchanged in the installer and in the tests.
 */
import crypto from 'node:crypto';

export const APP_FORMAT = 'c6os-app/1';
/** The app ABI this reader implements (docs/c6os-wasm-linux-app.md §1). */
export const APP_ABI = 'c6os-linux/1';
export const MANIFEST_MEMBER = 'manifest.json';

/** Artifact formats this reader understands.  An unknown value is refused. */
export const KNOWN_ARTIFACT_FORMATS = ['c6wasm', 'x64', 'arm64', 'riscv64'];

/**
 * Target environments and their ordered format preference (§0.2 rule 1).
 * `c6os-wasm-linux` can only load wasm; a real x64 host takes the x64 build;
 * a wasm-engine-carrying arm64 runner prefers its native format and falls
 * back to wasm.
 */
export const TARGETS = {
	'c6os-wasm-linux': ['c6wasm'],
	'c6os-native': ['x64'],
	'linux-x64': ['x64'],
	x64: ['x64'],
	arm64: ['arm64', 'c6wasm'],
	riscv64: ['riscv64', 'c6wasm'],
};

/** One typed error for every refusal, so callers can map the code to -ENOTSUP. */
export class AppFormatError extends Error {
	constructor(code, message) {
		super(message);
		this.name = 'AppFormatError';
		this.code = code;
	}
}

const fail = (code, message) => {
	throw new AppFormatError(code, message);
};

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function assertKnownFormat(format) {
	if (!KNOWN_ARTIFACT_FORMATS.includes(format)) {
		fail('ENOTSUP', `unknown artifact format ${JSON.stringify(format)} ` +
			`(known: ${KNOWN_ARTIFACT_FORMATS.join(', ')})`);
	}
	return format;
}

/**
 * Resolve a `--target`/`--formats` spec into { name, supportedFormats }.
 * Accepts a target name from TARGETS, a bare artifact format, or an ordered
 * array of formats (the `--formats a,b` override).
 */
export function resolveTarget(spec) {
	if (Array.isArray(spec)) {
		const list = spec.map((f) => String(f).trim()).filter(Boolean);
		if (!list.length) fail('ENOTSUP', '--formats needs at least one format');
		for (const f of list) assertKnownFormat(f);
		return { name: 'custom', supportedFormats: list };
	}
	const name = String(spec || 'c6os-wasm-linux');
	if (Array.isArray(TARGETS[name])) return { name, supportedFormats: [...TARGETS[name]] };
	if (KNOWN_ARTIFACT_FORMATS.includes(name)) return { name: `format-${name}`, supportedFormats: [name] };
	fail('ENOTSUP', `unknown target ${JSON.stringify(name)} ` +
		`(targets: ${Object.keys(TARGETS).join(', ')}; formats: ${KNOWN_ARTIFACT_FORMATS.join(', ')})`);
}

/* ------------------------------------------------------------------------- *
 * App identity
 * ------------------------------------------------------------------------- */

/** Needs may be `"name"`, `"name@version"` or `{name, version}`. */
export function normalizeNeeds(needs) {
	if (needs === undefined || needs === null) return [];
	if (!Array.isArray(needs)) fail('EBADMANIFEST', 'app.needs must be an array');
	return needs.map((n) => {
		if (typeof n === 'string' && n) {
			const at = n.lastIndexOf('@');
			if (at > 0) return { name: n.slice(0, at), version: n.slice(at + 1) };
			return { name: n, version: null };
		}
		if (n && typeof n === 'object' && typeof n.name === 'string' && n.name) {
			return { name: n.name, version: n.version === undefined || n.version === null ? null : String(n.version) };
		}
		fail('EBADMANIFEST', `bad app.needs entry ${JSON.stringify(n)}`);
	});
}

export const appKey = (app) => `${app.name}@${app.version}`;

/** The identity an ELF-derived install gets when no package declared one. */
export function deriveApp({ path: filePath, kind, soname }) {
	const base = String(filePath).split('/').pop() || String(filePath);
	const name = kind === 'dso' ? (soname || base) : base;
	return {
		name,
		version: '0',
		abi: APP_ABI,
		entry: kind === 'dso' ? null : filePath,
		needs: [],
	};
}

/** Internal needs form ({name, version}) -> the container's identity strings. */
export function needsToStrings(needs) {
	return (needs || []).map((n) => {
		if (typeof n === 'string') return n;
		if (!n || typeof n.name !== 'string') fail('EBADMANIFEST', `bad app.needs entry ${JSON.stringify(n)}`);
		return n.version === undefined || n.version === null || n.version === '' ? n.name : `${n.name}@${n.version}`;
	});
}

/** Validate one app block from a package manifest. */
function validateApp(app) {
	if (!app || typeof app !== 'object') fail('EBADMANIFEST', 'app must be an object');
	if (typeof app.name !== 'string' || !app.name) fail('EBADMANIFEST', 'app.name must be a non-empty string');
	if (app.version === undefined || app.version === null || app.version === '') {
		fail('EBADMANIFEST', 'app.version is required (a version-less app cannot be resolved by identity)');
	}
	if (typeof app.abi !== 'string' || !app.abi) fail('EBADMANIFEST', 'app.abi must be a string');
	if (app.entry !== undefined && app.entry !== null && typeof app.entry !== 'string') {
		fail('EBADMANIFEST', 'app.entry must be a string or null');
	}
	return {
		name: app.name,
		version: String(app.version),
		abi: app.abi,
		entry: app.entry === undefined ? null : app.entry,
		needs: normalizeNeeds(app.needs),
	};
}

/** The module metadata a prebuilt `c6wasm` artifact carries (§0.2 example). */
export function artifactModuleMeta(entry, { memoryBytes = 0, tableSlots = null } = {}) {
	const program = entry.kind === 'program' || entry.kind === 'image';
	const slots = Number.isFinite(tableSlots) ? Number(tableSlots)
		: (Number.isFinite(entry.tableBase) ? Number(entry.tableBase) : null);
	return {
		kind: program ? 'program' : 'dso',
		soname: entry.soname === undefined ? null : entry.soname,
		needed: Array.isArray(entry.needed) ? [...entry.needed] : [],
		memoryBytes: Number(memoryBytes) || 0,
		/* The canonical manifest validator (tools/c6app-manifest.mjs) accepts an
		 * absent `tableSlots` or a non-negative integer, not `null`: an unknown
		 * slot count is omitted rather than written as null. */
		...(Number.isInteger(slots) && slots >= 0 ? { tableSlots: slots } : {}),
	};
}

/* ------------------------------------------------------------------------- *
 * Minimal ustar reader/writer (no dependency, deterministic output)
 * ------------------------------------------------------------------------- */
const BLOCK = 512;

function cstr(buf, off, len) {
	let end = off;
	const limit = off + len;
	while (end < limit && buf[end] !== 0) end += 1;
	return buf.subarray(off, end).toString('utf8');
}

function octal(buf, off, len) {
	if (buf[off] & 0x80) { /* base-256 */
		let v = 0;
		for (let i = off + 1; i < off + len; i += 1) v = v * 256 + buf[i];
		return v;
	}
	const s = cstr(buf, off, len).trim();
	if (!s) return 0;
	if (!/^[0-7]+$/.test(s)) fail('EBADTAR', `bad octal field ${JSON.stringify(s)} at offset ${off}`);
	return parseInt(s, 8);
}

function headerChecksum(header) {
	let sum = 0;
	for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : header[i];
	return sum;
}

function parsePax(data) {
	const out = {};
	let at = 0;
	while (at < data.length) {
		const space = data.indexOf(0x20, at);
		if (space < 0) break;
		const len = parseInt(data.subarray(at, space).toString('latin1'), 10);
		if (!Number.isFinite(len) || len <= 0) break;
		const rec = data.subarray(space + 1, at + len - 1).toString('utf8'); /* drop the \n */
		const eq = rec.indexOf('=');
		if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
		at += len;
	}
	return out;
}

const pad512 = (n) => Math.ceil(n / BLOCK) * BLOCK;

/** A file that starts with a ustar header is treated as a package candidate. */
export function isAppPackage(bytes) {
	return Buffer.isBuffer(bytes) && bytes.length >= BLOCK + 8
		&& bytes[257] === 0x75 && bytes[258] === 0x73 && bytes[259] === 0x74
		&& bytes[260] === 0x61 && bytes[261] === 0x72; /* "ustar" */
}

/**
 * Parse a `c6os-app/1` tar.  Returns the manifest plus the member bytes keyed
 * by member name (no leading slash).  Refusals are typed AppFormatError.
 */
export function parseAppPackage(bytes) {
	if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
	if (!isAppPackage(bytes)) fail('EBADTAR', 'not a tar archive (no ustar header at offset 257)');
	const members = new Map();
	let off = 0;
	let first = true;
	let pax = null;
	let longName = null;
	for (;;) {
		if (off + BLOCK > bytes.length) break;
		const header = bytes.subarray(off, off + BLOCK);
		if (header.every((b) => b === 0)) break;
		if (headerChecksum(header) !== octal(header, 148, 8)) {
			fail('EBADTAR', `tar header checksum mismatch at offset ${off}`);
		}
		const type = String.fromCharCode(header[156] || 0x30);
		let name = cstr(header, 0, 100);
		const prefix = cstr(header, 345, 155);
		if (prefix) name = `${prefix}/${name}`;
		const size = octal(header, 124, 12);
		const dataOff = off + BLOCK;
		if (dataOff + size > bytes.length) fail('EBADTAR', `tar member ${JSON.stringify(name)} is truncated`);
		const data = bytes.subarray(dataOff, dataOff + size);
		if (type === 'x' || type === 'X') { pax = parsePax(data); off = dataOff + pad512(size); continue; }
		if (type === 'L') { longName = cstr(data, 0, data.length); off = dataOff + pad512(size); continue; }
		if (type === 'K' || type === 'g') { off = dataOff + pad512(size); continue; }
		if (pax && typeof pax.path === 'string' && pax.path) name = pax.path;
		if (longName) { name = longName; longName = null; }
		pax = null;
		if (first) {
			const norm = name.replace(/^\.\//, '');
			if (type !== '5' && norm !== MANIFEST_MEMBER) {
				fail('EBADMANIFEST', `first tar member must be ${MANIFEST_MEMBER}, found ${JSON.stringify(norm)}`);
			}
			first = false;
		}
		if (type === '0' || type === '\0' || type === '7') {
			members.set(name.replace(/^\.\//, ''), Buffer.from(data));
		}
		off = dataOff + pad512(size);
	}
	if (!members.has(MANIFEST_MEMBER)) fail('EBADMANIFEST', `tar archive has no ${MANIFEST_MEMBER} member`);
	let manifest;
	try {
		manifest = JSON.parse(members.get(MANIFEST_MEMBER).toString('utf8'));
	} catch (err) {
		fail('EBADMANIFEST', `manifest.json is not valid JSON: ${err.message}`);
	}
	return validateManifest(manifest, members);
}

function validateManifest(manifest, members) {
	if (!manifest || typeof manifest !== 'object') fail('EBADMANIFEST', 'manifest.json must hold an object');
	if (manifest.format !== APP_FORMAT) {
		/* An older/newer container must be refused by name, never half-read. */
		fail('EBADFORMAT', `container format is ${JSON.stringify(manifest.format)}, ` +
			`but this reader only understands ${JSON.stringify(APP_FORMAT)}`);
	}
	const app = validateApp(manifest.app);
	if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
		fail('EBADMANIFEST', 'artifacts must be a non-empty array');
	}
	const seen = new Set();
	const artifacts = manifest.artifacts.map((a, i) => {
		if (!a || typeof a !== 'object') fail('EBADMANIFEST', `artifacts[${i}] must be an object`);
		assertKnownFormat(a.format);
		if (typeof a.path !== 'string' || !a.path.startsWith('/')) {
			fail('EBADMANIFEST', `artifacts[${i}].path must be an absolute install path`);
		}
		if (!/^[0-9a-f]{64}$/.test(String(a.sha256 || ''))) {
			fail('EBADMANIFEST', `artifacts[${i}].sha256 must be 64 lowercase hex digits`);
		}
		if (!Number.isFinite(a.size) || a.size < 0) fail('EBADMANIFEST', `artifacts[${i}].size must be a byte count`);
		if (a.format === 'c6wasm') {
			if (!a.module || typeof a.module !== 'object') {
				fail('EBADMANIFEST', `artifacts[${i}] is c6wasm but carries no module metadata`);
			}
			if (a.module.kind !== 'program' && a.module.kind !== 'dso') {
				fail('EBADMANIFEST', `artifacts[${i}].module.kind must be "program" or "dso"`);
			}
		}
		const member = a.path.replace(/^\/+/, '');
		if (!members.has(member)) fail('EBADTAR', `artifact ${a.path} has no tar member ${JSON.stringify(member)}`);
		seen.add(a.format);
		return { ...a, size: Number(a.size) };
	});
	const install = manifest.install && typeof manifest.install === 'object'
		? { modulesDir: String(manifest.install.modulesDir || '/usr/lib/c6os-modules'), links: Array.isArray(manifest.install.links) ? manifest.install.links : [] }
		: { modulesDir: '/usr/lib/c6os-modules', links: [] };
	return { format: APP_FORMAT, app, artifacts, install, members };
}

/** The formats a package actually carries, in manifest order. */
export function availableFormats(pkg) {
	return [...new Set((pkg.artifacts || []).map((a) => a.format))];
}

/**
 * Rule 2: take the first artifact whose format appears in the target's ordered
 * preference; none → `ENOTSUP: no artifact for target formats […], have […]`.
 * The bytes are verified against the manifest (sha256 + size) before use.
 */
export function selectArtifact(pkg, supportedFormats) {
	const formats = Array.isArray(supportedFormats) ? supportedFormats : [supportedFormats];
	for (const want of formats) {
		const artifact = (pkg.artifacts || []).find((a) => a.format === want);
		if (!artifact) continue;
		const member = artifact.path.replace(/^\/+/, '');
		const bytes = pkg.members.get(member);
		if (!bytes) fail('EBADTAR', `artifact ${artifact.path} has no tar member ${JSON.stringify(member)}`);
		if (bytes.length !== artifact.size) {
			fail('EBADHASH', `artifact ${artifact.path} is ${bytes.length} bytes, manifest says ${artifact.size}`);
		}
		const got = sha256(bytes);
		if (got !== artifact.sha256) {
			fail('EBADHASH', `artifact ${artifact.path} sha256 ${got} != manifest ${artifact.sha256}`);
		}
		return { artifact, bytes, format: artifact.format };
	}
	fail('ENOTSUP', `no artifact for target formats [${formats.join(',')}], ` +
		`have [${availableFormats(pkg).join(',')}]`);
}

/* ------------------------------------------------------------------------- *
 * Writing
 * ------------------------------------------------------------------------- */

function splitUstarName(name) {
	if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
	const cut = name.lastIndexOf('/');
	if (cut <= 0) fail('EBADTAR', `member name ${JSON.stringify(name)} does not fit a ustar header`);
	const prefix = name.slice(0, cut);
	const base = name.slice(cut + 1);
	if (Buffer.byteLength(prefix) > 155 || Buffer.byteLength(base) > 100) {
		fail('EBADTAR', `member name ${JSON.stringify(name)} does not fit a ustar header`);
	}
	return { name: base, prefix };
}

function ustarHeader(name, size) {
	const { name: base, prefix } = splitUstarName(name);
	const header = Buffer.alloc(BLOCK, 0);
	header.write(base, 0, 100, 'utf8');
	header.write('0000644\0', 100, 8, 'latin1');   /* mode */
	header.write('0000000\0', 108, 8, 'latin1');   /* uid */
	header.write('0000000\0', 116, 8, 'latin1');   /* gid */
	header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'latin1');
	header.write('00000000000\0', 136, 12, 'latin1'); /* mtime: 0, deterministic */
	header.write('        ', 148, 8, 'latin1');    /* checksum placeholder */
	header.write('0', 156, 1, 'latin1');           /* regular file */
	header.write('ustar\0', 257, 6, 'latin1');
	header.write('00', 263, 2, 'latin1');
	header.write('0000000\0', 329, 8, 'latin1');   /* devmajor */
	header.write('0000000\0', 337, 8, 'latin1');   /* devminor */
	header.write(prefix, 345, 155, 'utf8');
	const sum = headerChecksum(header);
	header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
	return header;
}

/**
 * Serialize a `c6os-app/1` package.  `members` maps an artifact install path
 * (with or without the leading `/`) to its bytes; sha256/size are computed
 * here, so the manifest can never disagree with the archive.  Output is
 * deterministic (mtime 0, ids 0, member order = manifest, manifest first).
 */
export function serializeAppPackage({ app, artifacts, install }, members) {
	const appNorm = validateApp(app);
	if (!Array.isArray(artifacts) || artifacts.length === 0) {
		fail('EBADMANIFEST', 'serializeAppPackage needs at least one artifact');
	}
	const rows = [];
	const blobs = [];
	for (const a of artifacts) {
		assertKnownFormat(a.format);
		if (typeof a.path !== 'string' || !a.path.startsWith('/')) {
			fail('EBADMANIFEST', `artifact path must be absolute, got ${JSON.stringify(a.path)}`);
		}
		const key = a.path.replace(/^\/+/, '');
		const bytes = members instanceof Map ? members.get(a.path) || members.get(key) : members[a.path] || members[key];
		if (!bytes) fail('EBADTAR', `no bytes supplied for artifact ${a.path}`);
		const row = { format: a.format, path: a.path };
		if (a.format === 'c6wasm') {
			if (!a.module || typeof a.module !== 'object') {
				fail('EBADMANIFEST', `artifact ${a.path} is c6wasm but carries no module metadata`);
			}
			const slots = Number(a.module.tableSlots);
			row.module = {
				kind: a.module.kind === 'program' ? 'program' : 'dso',
				soname: a.module.soname === undefined ? null : a.module.soname,
				needed: Array.isArray(a.module.needed) ? [...a.module.needed] : [],
				memoryBytes: Number(a.module.memoryBytes) || 0,
				/* Absent, never null: the canonical validator's rule. */
				...(Number.isInteger(slots) && slots >= 0 ? { tableSlots: slots } : {}),
			};
		}
		row.sha256 = sha256(bytes);
		row.size = bytes.length;
		rows.push(row);
		blobs.push({ key, bytes });
	}
	const manifest = {
		format: APP_FORMAT,
		/* `entry` is the program's start path; a library has none, and the
		 * canonical validator wants the field absent rather than null.  `needs`
		 * is written as app-identity strings (name@version), never the internal
		 * {name, version} form. */
		app: {
			name: appNorm.name,
			version: appNorm.version,
			abi: appNorm.abi,
			...(appNorm.entry ? { entry: appNorm.entry } : {}),
			needs: needsToStrings(appNorm.needs),
		},
		artifacts: rows,
		install: {
			modulesDir: (install && install.modulesDir) || '/usr/lib/c6os-modules',
			links: install && Array.isArray(install.links) ? install.links : [],
		},
	};
	const chunks = [];
	const manifestBytes = Buffer.from(JSON.stringify(manifest, null, '\t') + '\n', 'utf8');
	chunks.push(ustarHeader(MANIFEST_MEMBER, manifestBytes.length), manifestBytes,
		Buffer.alloc(pad512(manifestBytes.length) - manifestBytes.length, 0));
	for (const { key, bytes } of blobs) {
		chunks.push(ustarHeader(key, bytes.length), bytes,
			Buffer.alloc(pad512(bytes.length) - bytes.length, 0));
	}
	chunks.push(Buffer.alloc(BLOCK * 2, 0));
	return Buffer.concat(chunks);
}

/* ------------------------------------------------------------------------- *
 * App-identity rules across a whole install (needs / abi)
 * ------------------------------------------------------------------------- */

/** Index installed apps by identity: name -> version -> row, plus name@version. */
export function indexApps(apps) {
	const byName = new Map();
	const byKey = new Map();
	for (const a of apps || []) {
		if (!a || !a.name) continue;
		const key = `${a.name}@${a.version}`;
		if (!byName.has(a.name)) byName.set(a.name, new Map());
		byName.get(a.name).set(String(a.version), a);
		if (!byKey.has(key)) byKey.set(key, a);
	}
	return { byName, byKey };
}

/**
 * Rule 3: `needs` are app identities, independent of artifact format.  A need
 * resolves to any installed app of that name, or to the exact version when it
 * names one.  Returns the missing list, ready for a readable failed[] row.
 */
export function resolveAppNeeds(index, needs) {
	const wanted = normalizeNeeds(needs);
	const resolved = [];
	const missing = [];
	for (const need of wanted) {
		const versions = index.byName.get(need.name);
		const hit = versions && (need.version === null ? [...versions.values()][0] : versions.get(need.version));
		if (hit) resolved.push({ need, app: hit });
		else missing.push(need.version === null ? need.name : `${need.name}@${need.version}`);
	}
	return { resolved, missing };
}

/**
 * Rule 5: one app version must keep one `app.abi` across formats.  Returns
 * the violations ({key, abis}) so the install can refuse the mixed set.
 */
export function checkAppAbi(apps) {
	const seen = new Map();
	for (const a of apps || []) {
		if (!a || !a.name) continue;
		const key = `${a.name}@${a.version}`;
		if (!seen.has(key)) seen.set(key, new Set());
		seen.get(key).add(String(a.abi));
	}
	const violations = [];
	for (const [key, abis] of seen) {
		if (abis.size > 1) violations.push({ key, abis: [...abis] });
	}
	return { violations };
}