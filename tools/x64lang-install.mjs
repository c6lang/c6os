#!/usr/bin/env node
/*
 * x64lang-install.mjs — the host-side installer: x64 ELF -> wasm modules.
 *
 * docs/x64-installer.md is the contract.  "Install" is translation + caching:
 *
 *   rootfs (dir / .c6img / manifest+blob pair / `c6os-app/1` package)
 *     -> scan for ELF candidates (magic + class); a c6os-app/1 package is an
 *        app identity plus one artifact per instruction format, and the target
 *        (`--target`/`--formats`, ordered) picks exactly one artifact
 *     -> scan for ELF candidates (magic + class)
 *     -> classify (static program / dynamic+PIE program / shared object)
 *     -> translate with x64lang (`--module --rtld` for DSOs, whole-image for a
 *        program until the lifter emits `--program-module`).  A module install
 *        asks for `--backend=ir` (only the IR pipeline emits the loader
 *        metadata these need); a whole-image program gets `--backend=direct`
 *     -> content-addressed cache (elf sha256 x app.format x toolVersion+flags)
 *     -> manifest.json (+ optional `c6os-x64-alpine-image/2` firmware)
 *
 * The output is what the runtime loader consumes: one `.c6wasm` per ELF, a
 * deterministic `manifest.json` (`c6os-modules/1`), and module blobs addressed
 * by their own sha256.  `--verify` runs the installed program through the real
 * c6os adapter + kernel and the installed DSO through a dlopen/dlsym host that
 * shares the same one Memory + one Table contract (docs/wasm.md §2.6).
 *
 * No new dependencies: Node >= 18 only, plus the x64lang tree for a real
 * translation (override with --x64lang; the tool derives the runtime sources
 * from it).  A stub translator (--translator) keeps the test suite hermetic.
 *
 * usage:
 *   node tools/x64lang-install.mjs install <dir|.c6img|.c6app> --out <dir>
 *        [--jobs N] [--cache <dir>] [--x64lang <path>] [--flags ...]
 *        [--target <name>] [--formats a,b] [--backend ir|direct] [--verify]
 *        [--verify-argv "a b c"]
 *        [--verify-call SYM] [--firmware <out.c6img>] [--package <out.c6app>]
 *        [--app-entry <path>] [--translator <cmd>]
 *        [--signature-policy require|allow-unsigned|strict] [--trust-dir DIR]
 *        [--revoked-dir DIR] [--install-conf FILE] [--insecure] [--quiet]
 *   node tools/x64lang-install.mjs verify-installed <name> --out <dir> [--json]
 *
 * Signing (docs/c6os-wasm-linux-app.md §8): a `c6os-app/1` input is verified
 * with `verifyPackage` before anything is unpacked — canonical manifest
 * signature plus every artifact's format/path/sha256/size — and the verdict is
 * recorded per module in the `c6os-modules/1` manifest.  `verify-installed`
 * re-hashes the installed bytes against that record (the optional load-time
 * check §8.4; the loader does not enforce it yet).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
	FIRMWARE_FORMAT,
	FIRMWARE_FORMAT_V2,
	serializeFirmwareContainerV2,
} from '../web/x64-alpine/web/image-firmware.mjs';
import {
	APP_ABI, APP_FORMAT, AppFormatError,
	appKey, artifactModuleMeta, availableFormats, checkAppAbi, deriveApp,
	indexApps, isAppPackage, parseAppPackage, resolveAppNeeds, resolveTarget,
	needsToStrings, selectArtifact, serializeAppPackage,
} from './c6os-app.mjs';
/* §8 signing is the installer's front door: a `c6os-app/1` container is
 * verified with the same canonical digest/signature implementation the signing
 * CLI uses (SIGNING.md §9), before a byte is unpacked.  No dependencies. */
import {
	ERR as SIGN_ERR,
	POLICIES as SIGN_POLICIES,
	defaultRevokedDir,
	verifyPackage,
} from './c6app-manifest.mjs';

/* The container contract (docs/c6os-wasm-linux-app.md §0.2) is part of the
 * installer's public surface: the tests and the page tooling build and read
 * `c6os-app/1` through these, not through a private copy. */
export {
	APP_ABI, APP_FORMAT, AppFormatError, availableFormats, parseAppPackage,
	resolveTarget, selectArtifact, serializeAppPackage,
} from './c6os-app.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

/** Manifest version this installer writes. */
export const MODULES_FORMAT = 'c6os-modules/1';
/** Guest ABI version the adapter/loader contract uses (docs/wasm.md §2.6). */
export const MODULES_ABI = 3;
/*
 * One Memory + one Table per guest; every module declares the same pair.
 *
 * S6b: the geometry follows the module count instead of pinning 4 windows. The
 * table is one 4096-slot window per module the resolver can plan (64) plus the
 * whole-program window, and the shared Memory is 1 GiB, the budget the guest
 * builder also enforces on a closure's total module bytes. Keep these three in
 * sync with tools/x64-docker-guest.mjs; a mismatch is a module that cannot be
 * instantiated. The installer checks nextTable against SHARED_TABLE_SLOTS
 * before it assigns a window, so a table-base overflow is a named refusal.
 */
export const SHARED_MEMORY_BYTES = 1024 * 1024 * 1024;
/** DSO table windows start past the whole-program windows (4096 = 1 window). */
export const TABLE_BASE_STRIDE = 4096;
export const SHARED_TABLE_SLOTS = TABLE_BASE_STRIDE * 65;

const DEFAULT_X64LANG = '/home/winger/x64lang/build/x64lang';
const C6OS_FALLBACK = path.join(REPO, 'web', 'x64-alpine', 'c6os', 'build', 'wasm-load', 'c6os.wasm');

/* ------------------------------------------------------------------------- *
 * Tiny utilities
 * ------------------------------------------------------------------------- */
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function die(msg, code = 2) {
	const err = new Error(msg);
	err.exitCode = code;
	throw err;
}

function log(opts, msg) {
	if (!opts.quiet) process.stderr.write(msg + '\n');
}

/** Shell-like split for --flags/--verify-argv (single quotes respected). */
function splitWords(s) {
	const out = [];
	let cur = '';
	let quote = null;
	for (let i = 0; i < s.length; i += 1) {
		const c = s[i];
		if (quote) {
			if (c === quote) quote = null;
			else cur += c;
			continue;
		}
		if (c === "'" || c === '"') { quote = c; continue; }
		if (c === ' ' || c === '\t') {
			if (cur) { out.push(cur); cur = ''; }
			continue;
		}
		cur += c;
	}
	if (cur) out.push(cur);
	return out;
}

function runCommand(cmd, args, opts = {}) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		child.stdout.on('data', (d) => { out += d; });
		child.stderr.on('data', (d) => { err += d; });
		child.on('error', (e) => resolve({ code: -1, out, err: String(e.message || e) }));
		child.on('close', (code) => resolve({ code: code === null ? -1 : code, out, err }));
	});
}

/* ------------------------------------------------------------------------- *
 * ELF64 reader (no dependencies; only the fields the installer needs)
 * ------------------------------------------------------------------------- */
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_SYMTAB = 6;
const DT_STRSZ = 10;
const DT_SONAME = 14;
const DT_RPATH = 15;
const DT_RUNPATH = 29;

const EM_X86_64 = 62;
const ET_EXEC = 2;
const ET_DYN = 3;

/**
 * Parse an ELF64 file far enough to classify it and read its dynamic linkage.
 * Returns null when the bytes are not an ELF file at all (not a candidate).
 * Throws InstallError with a readable reason when the file is ELF but cannot be
 * installed (wrong class/machine/truncated).
 */
export function parseElf(buf) {
	if (!buf || buf.length < 4) return null;
	if (!(buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)) return null;
	const fail = (reason, code) => {
		const e = new Error(reason);
		e.code = code;
		throw e;
	};
	if (buf.length < 64) fail('truncated ELF header (need 64 bytes)', 'ETRUNCATED');
	const ei_class = buf[4];
	const ei_data = buf[5];
	if (ei_class !== 2) fail(`not ELF64 (EI_CLASS=${ei_class}); only 64-bit x86-64 is installable`, 'EBADCLASS');
	if (ei_data !== 1) fail(`not little-endian (EI_DATA=${ei_data})`, 'EBADDATA');
	const u16 = (o) => buf.readUInt16LE(o);
	const u32 = (o) => buf.readUInt32LE(o);
	const u64 = (o) => Number(buf.readBigUInt64LE(o));
	const e_type = u16(16);
	const e_machine = u16(18);
	const e_entry = u64(24);
	const e_phoff = u64(32);
	const e_phentsize = u16(54);
	const e_phnum = u16(56);
	if (e_machine !== EM_X86_64) {
		fail(`not x86-64 (e_machine=${e_machine}); this installer only translates x86-64 ELF`, 'EBADMACHINE');
	}
	if (e_type !== ET_EXEC && e_type !== ET_DYN) {
		fail(`unsupported ELF type ${e_type} (need ET_EXEC=2 or ET_DYN=3; relocatable/object files cannot run)`, 'EBADTYPE');
	}
	if (e_phnum === 0 || e_phentsize < 56 || e_phoff + e_phnum * e_phentsize > buf.length) {
		fail('truncated or missing program header table', 'ETRUNCATED');
	}
	const loads = [];
	let dynamic = null;
	let interp = null;
	for (let i = 0; i < e_phnum; i += 1) {
		const at = e_phoff + i * e_phentsize;
		const p_type = u32(at);
		const p_offset = u64(at + 8);
		const p_vaddr = u64(at + 16);
		const p_filesz = u64(at + 32);
		const p_memsz = u64(at + 40);
		if (p_offset + p_filesz > buf.length) fail(`PT_LOAD segment ${i} runs past EOF`, 'ETRUNCATED');
		if (p_type === PT_LOAD) loads.push({ offset: p_offset, vaddr: p_vaddr, filesz: p_filesz, memsz: p_memsz });
		else if (p_type === PT_DYNAMIC) dynamic = { offset: p_offset, filesz: p_filesz };
		else if (p_type === PT_INTERP) interp = buf.subarray(p_offset, p_offset + p_filesz).toString('latin1').replace(/\0.*$/, '');
	}
	const vaddrToOffset = (addr) => {
		for (const s of loads) if (addr >= s.vaddr && addr < s.vaddr + s.filesz) return s.offset + (addr - s.vaddr);
		return null;
	};

	const dyn = { needed: [], soname: null, rpath: [], runpath: [] };
	let strtabOff = null;
	let strtabSize = null;
	const entries = [];
	if (dynamic) {
		for (let off = dynamic.offset; off + 16 <= dynamic.offset + dynamic.filesz; off += 16) {
			const tag = Number(buf.readBigInt64LE(off));
			const val = u64(off + 8);
			if (tag === DT_NULL) break;
			entries.push({ tag, val });
			if (tag === DT_STRTAB) strtabOff = vaddrToOffset(val);
			else if (tag === DT_STRSZ) strtabSize = val;
		}
	}
	const cstr = (base, off) => {
		if (base === null || base === undefined) return null;
		const at = base + off;
		if (at < 0 || at >= buf.length) return null;
		let end = at;
		while (end < buf.length && buf[end] !== 0) end += 1;
		return buf.subarray(at, end).toString('utf8');
	};
	if (strtabOff !== null) {
		/* DT_STRSZ bounds the table when the file is truncated at a section
		 * boundary; the actual string reads stay inside the buffer. */
		for (const { tag, val } of entries) {
			if (tag === DT_NEEDED) { const s = cstr(strtabOff, val); if (s) dyn.needed.push(s); }
			else if (tag === DT_SONAME) { const s = cstr(strtabOff, val); if (s) dyn.soname = s; }
			else if (tag === DT_RPATH) dyn.rpath.push(...String(cstr(strtabOff, val) || '').split(':').filter(Boolean));
			else if (tag === DT_RUNPATH) dyn.runpath.push(...String(cstr(strtabOff, val) || '').split(':').filter(Boolean));
		}
	}
	void strtabSize;
	return {
		e_type,
		e_machine,
		e_entry,
		interp,
		hasInterp: interp !== null,
		loads,
		needed: [...new Set(dyn.needed)],
		soname: dyn.soname,
		rpath: [...new Set([...dyn.rpath, ...dyn.runpath])],
		elfType: e_type === ET_EXEC ? 'ET_EXEC' : 'ET_DYN',
	};
}

/** Read exported dynamic symbols (name, st_value, st_info/bind/type). */
export function readDynsyms(buf) {
	try {
		const e_phoff = Number(buf.readBigUInt64LE(32));
		const e_phnum = buf.readUInt16LE(56);
		const e_phentsize = buf.readUInt16LE(54);
		const loads = [];
		let dynamic = null;
		for (let i = 0; i < e_phnum; i += 1) {
			const at = e_phoff + i * e_phentsize;
			const t = buf.readUInt32LE(at);
			const off = Number(buf.readBigUInt64LE(at + 8));
			const va = Number(buf.readBigUInt64LE(at + 16));
			const fs = Number(buf.readBigUInt64LE(at + 32));
			if (t === PT_LOAD) loads.push({ off, va, fs });
			else if (t === PT_DYNAMIC) dynamic = { off, fs };
		}
		if (!dynamic) return [];
		const v2o = (addr) => {
			for (const s of loads) if (addr >= s.va && addr < s.va + s.fs) return s.off + (addr - s.va);
			return null;
		};
		let symtab = null;
		let strtab = null;
		let syment = 24;
		for (let off = dynamic.off; off + 16 <= dynamic.off + dynamic.fs; off += 16) {
			const tag = Number(buf.readBigInt64LE(off));
			const val = Number(buf.readBigUInt64LE(off + 8));
			if (tag === DT_NULL) break;
			if (tag === DT_SYMTAB) symtab = v2o(val);
			else if (tag === DT_STRTAB) strtab = v2o(val);
			else if (tag === 11 /* DT_SYMENT */) syment = val;
		}
		if (symtab === null || strtab === null) return [];
		const out = [];
		/* The dynamic symbol table is NUL-terminated only by DT_HASH/GNU_HASH
		 * count; walk it until a symbol whose name offset is 0 and value 0 hides
		 * a real entry, bounded by the file.  The .gnu.hash table length is not
		 * read, so a conservative cap keeps a corrupt file from looping. */
		const cap = 65536;
		for (let i = 1; i < cap; i += 1) {
			const at = symtab + i * syment;
			if (at + syment > buf.length) break;
			const st_name = buf.readUInt32LE(at);
			const st_info = buf[at + 4];
			const st_shndx = buf.readUInt16LE(at + 6);
			const st_value = Number(buf.readBigUInt64LE(at + 8));
			const st_size = Number(buf.readBigUInt64LE(at + 16));
			const bind = st_info >> 4;
			const type = st_info & 0xf;
			if (st_name === 0 && st_value === 0 && st_size === 0) {
				/* One zero row is the terminator; GNU hash puts it at index 0
				 * only, so a later all-zero row means the end of the table. */
				if (i > 0) break;
				continue;
			}
			if (st_shndx === 0) continue;             /* undefined */
			if (bind !== 1 && bind !== 2) continue;   /* GLOBAL / WEAK */
			if (type !== 1 && type !== 2) continue;   /* FUNC / OBJECT */
			const nameOff = strtab + st_name;
			if (nameOff >= buf.length) continue;
			let end = nameOff;
			while (end < buf.length && buf[end] !== 0) end += 1;
			const name = buf.subarray(nameOff, end).toString('utf8');
			if (!name) continue;
			out.push({ name, addr: st_value, size: st_size, func: type === 1, weak: bind === 2 });
		}
		return out;
	} catch {
		return [];
	}
}

/** Classify one parsed ELF. `referenced` is the set of basenames some NEEDED names. */
export function classifyElf(parsed, relPath, referenced) {
	const base = path.basename(relPath);
	if (parsed.hasInterp) {
		return {
			kind: 'program',
			reason: 'dynamic/PIE program (PT_INTERP)',
			program: true,
			dynamic: true,
		};
	}
	if (parsed.e_type === ET_EXEC) {
		return { kind: 'program', reason: 'static ET_EXEC program (no PT_INTERP)', program: true, dynamic: false };
	}
	/* ET_DYN without an interpreter: a shared object, whether or not it names
	 * itself.  A library referenced by NEEDED or under a lib directory with a
	 * .so name is unambiguous; everything else ET_DYN is still a DSO because
	 * that is the only thing it can be. */
	const libish = parsed.soname !== null || referenced.has(base) || /\.so(\.|$)/.test(base) || /^\/(lib|usr\/lib)\//.test(relPath);
	return {
		kind: 'dso',
		reason: libish
			? `shared object (ET_DYN${parsed.soname ? `, SONAME=${parsed.soname}` : ''})`
			: 'shared object (ET_DYN, no interpreter)',
		program: false,
		dynamic: false,
	};
}

/* ------------------------------------------------------------------------- *
 * Rootfs access: a filesystem directory, a firmware container, or the
 * manifest+blob image pair the page ships.
 * ------------------------------------------------------------------------- */
function readMaybeGzip(file) {
	const buf = fs.readFileSync(file);
	if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
		return { bytes: buf, gzip: true };
	}
	return { bytes: buf, gzip: false };
}

/**
 * Open a rootfs.  Returns { entries, readFile(entry), source, kind, image }
 * where `image` (manifest+blob) is available when the input already carries
 * one, so --firmware and --verify reuse it instead of rebuilding.
 */
export async function openRootfs(rootfs) {
	const st = await fsp.stat(rootfs);
	if (st.isDirectory()) {
		/* The page ships the Alpine rootfs as manifest.json + blob (image.bin).
		 * Treat a directory carrying that pair as an image, not as a tree. */
		const manifestPath = path.join(rootfs, 'manifest.json');
		if (fs.existsSync(manifestPath)) {
			try {
				const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
				if (typeof manifest.format === 'string' && manifest.format.startsWith('c6os-x64-alpine-image/')
					&& typeof manifest.blob === 'string') {
					const blobPath = path.join(rootfs, manifest.blob);
					if (fs.existsSync(blobPath)) {
						return imageRootfs(fs.readFileSync(blobPath), manifest, rootfs);
					}
				}
			} catch (err) {
				if (err && err.name === 'FirmwareError') throw err;
			}
		}
		return dirRootfs(rootfs);
	}
	const { bytes, gzip } = readMaybeGzip(rootfs);
	if (gzip || (bytes.length > 12 && bytes.subarray(0, 8).toString('latin1') === 'C6XIMG1\n')) {
		let raw = bytes;
		if (gzip) {
			const zlib = await import('node:zlib');
			raw = zlib.gunzipSync(bytes);
		}
		const { parseFirmwareContainer } = await import('../web/x64-alpine/web/image-firmware.mjs');
		const parsed = parseFirmwareContainer(raw);
		return imageRootfs(parsed.blob, parsed.manifest, rootfs);
	}
	/* A `c6os-app/1` package (tar, plain or gzipped) is an app input: the
	 * artifacts inside it are the candidates, chosen by target format. */
	if (isAppPackage(bytes)) {
		const pkg = parseAppPackage(bytes);
		/* Keep the container bytes: §8 verification runs on them verbatim. */
		pkg.tarBytes = bytes;
		return packageRootfs(pkg, rootfs);
	}
	if (gzip) {
		const zlib = await import('node:zlib');
		const raw = zlib.gunzipSync(bytes);
		if (isAppPackage(raw)) {
			const pkg = parseAppPackage(raw);
			pkg.tarBytes = raw;
			return packageRootfs(pkg, rootfs);
		}
	}
	if (bytes.length > 2 && bytes[0] === 0x7f && bytes[1] === 0x45) {
		die(`${rootfs} is an ELF file, not a rootfs; pass the directory or the .c6img`);
	}
	die(`${rootfs} is neither a directory, a c6os-app/1 package, ` +
		'a firmware container, nor an image manifest');
}

/** A `c6os-app/1` input: the packages are expanded by the install driver. */
function packageRootfs(pkg, source) {
	return {
		source,
		kind: 'package',
		packages: [pkg],
		image: null,
		entries: [],
		allEntries: [],
		readFile: () => die(`${source} is a c6os-app/1 package; read its artifacts, not files`),
	};
}

function imageRootfs(blob, manifest, source) {
	const entries = manifest.entries.filter((e) => e.kind === 'file');
	return {
		source,
		kind: 'image',
		image: { manifest, blob },
		entries,
		readFile: (e) => blob.subarray(e.offset, e.offset + e.bytes),
		allEntries: manifest.entries,
	};
}

function dirRootfs(root) {
	const allEntries = [];
	const files = [];
	const walk = (dir, guestDir) => {
		const list = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
		for (const d of list) {
			const full = path.join(dir, d.name);
			const guest = `${guestDir === '/' ? '' : guestDir}/${d.name}`;
			if (d.isDirectory()) {
				allEntries.push({ path: guest, kind: 'dir', mode: fs.statSync(full).mode & 0o7777 });
				walk(full, guest);
			} else if (d.isSymbolicLink()) {
				allEntries.push({ path: guest, kind: 'symlink', target: fs.readlinkSync(full), mode: 0o777 });
			} else if (d.isFile()) {
				const stt = fs.statSync(full);
				const rec = { path: guest, kind: 'file', mode: stt.mode & 0o7777, size: stt.size, full };
				allEntries.push(rec);
				files.push({ ...rec, readFile: () => fs.readFileSync(full) });
			}
		}
	};
	allEntries.push({ path: '/', kind: 'dir', mode: fs.statSync(root).mode & 0o7777 });
	walk(root, '/');
	return {
		source: root,
		kind: 'dir',
		image: null,
		entries: files,
		readFile: (e) => fs.readFileSync(e.full),
		allEntries,
	};
}

/** Build a `c6os-x64-alpine-image/1` manifest + blob from a directory rootfs. */
export function buildImage(rootfs, sourceName) {
	const entries = [];
	const chunks = [];
	let offset = 0;
	const sorted = [...rootfs.allEntries].sort((a, b) => {
		if (a.path === '/') return -1;
		if (b.path === '/') return 1;
		return a.path < b.path ? -1 : 1;
	});
	for (const e of sorted) {
		if (e.kind === 'dir') {
			entries.push({ path: e.path, kind: 'dir', mode: e.mode });
		} else if (e.kind === 'symlink') {
			entries.push({ path: e.path, kind: 'symlink', mode: e.mode, target: e.target });
		} else {
			const bytes = rootfs.readFile(e);
			entries.push({ path: e.path, kind: 'file', mode: e.mode, size: bytes.length, offset, bytes: bytes.length });
			chunks.push(bytes);
			offset += bytes.length;
		}
	}
	return {
		manifest: {
			format: FIRMWARE_FORMAT,
			source: sourceName || rootfs.source,
			generatedAt: 0,
			blob: 'image.bin',
			blobBytes: offset,
			writable: ['/tmp', '/var/tmp', '/root', '/home', '/run', '/dev/shm'],
			entries,
		},
		blob: Buffer.concat(chunks),
	};
}

/* ------------------------------------------------------------------------- *
 * Translator drivers
 * ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------- *
 * Backend selection
 *
 * x64lang's default is the direct wasm encoder (docs/x64lang-backend-default.md
 * §1), but the direct emitter has no *module* rows yet: `--module`, `--rtld`,
 * `--table-base` and `--program-module` only exist on the IR pipeline, and the
 * tool refuses them on direct with
 *   `x64lang: --module/--rtld/--table-base describe IR loader metadata (D3)`
 * (gap register B2, which keeps module emission IR-only, and A8 for
 * `--program-module`: both open).  So a module install asks for `--backend=ir`
 * and a whole-image program stays on the direct backend.  There is no silent
 * fallback: an explicit `--backend=direct` on a module install is a usage
 * error here, before any bytes are produced.
 * ------------------------------------------------------------------------- */
export const BACKENDS = ['ir', 'direct'];

/** True when the task emits a wasm *module* (DSO rows / loader metadata). */
export function isModuleTask(entry) {
	return entry.kind === 'dso' || entry.moduleKind === 'program-module';
}

/** The backend a task needs when the user did not ask for one. */
export function defaultBackend(entry) {
	return isModuleTask(entry) ? 'ir' : 'direct';
}

/** The flags a DSO module is built with (canonical, hashed into the cache key). */
export function moduleFlags(tableBase, extra = []) {
	return [
		'--module', '--rtld', `--table-base=${tableBase}`,
		'--import-memory', '--import-table',
		`--initial-memory=${SHARED_MEMORY_BYTES}`, `--max-memory=${SHARED_MEMORY_BYTES}`,
		'--global-base=1048576', '--linux-abi', ...extra,
	];
}

/**
 * The flags a whole-image program is built with.
 *
 * `-DX64_ENABLE_FORK=1` is what makes the program's own `argc`/`argv` real:
 * under bare `-DX64_LINUX_ABI` the runtime has no process interface and hands
 * every guest a synthetic `argv = ["x64lang"]`, so `busybox echo hello` would
 * answer "applet not found".  The fork imports it also emits (`__x64_host_fork`
 * and friends) are exactly the ones the shipped shell guest already imports, so
 * an installed image is a drop-in for that module — it does not turn the image
 * into a fork-capable guest, it only restores the argv contract.
 */
export function imageFlags(extra = []) {
	return ['--image', '--export-memory', '--linux-abi', '-DX64_ENABLE_FORK=1', ...extra];
}

const MODULE_LINK_EXPORTS = [
	'_start', '__x64_call', 'x64_runtime_abi', 'x64_last_trap', 'x64_last_trap_module',
	'x64_last_trap_offset', 'x64_program_abi', 'x64_mod_names', 'x64_dispatch_addr',
	'x64_dispatch_fn', 'x64_dispatch_kind', 'x64_rtld_slot_addr', 'x64_rtld_slot_slot',
	'x64_rtld_slot_count', 'x64_module_base', 'x64_module_size', 'x64_module_table_base',
	'x64_module_table_count', 'x64_module_table_addrs', 'x64_module_table_slots',
	'x64_module_table_kinds', 'x64_rtld_register_module', 'x64_rtld_register_export',
	'x64_rtld_finish_module', 'x64_rtld_stat', 'x64_rtld_at_base', 'x64_slot_lookup',
	'__x64_rtld_import', '_initialize',
];

const IMAGE_LINK_EXPORTS = [
	'_start', 'x64_runtime_abi', 'x64_last_trap', 'x64_last_trap_module',
	'x64_last_trap_offset', 'x64_program_abi', 'x64_mod_names',
];

/** Discover the tool version and whether it has --program-module. */
export async function probeTool(x64lang) {
	const version = await runCommand(x64lang, ['--version']);
	if (version.code !== 0) die(`cannot run ${x64lang} --version: ${(version.err || version.out).trim()}`);
	const m = /x64lang\s+([0-9][^\s]*)/.exec(version.out + version.err);
	const help = await runCommand(x64lang, ['--help']);
	const programModule = /\B--program-module\b/.test(help.out + help.err);
	return { version: m ? m[1] : 'unknown', programModule, path: x64lang };
}

/**
 * Translate one ELF.  `task` carries everything the cache key and the
 * translator need.  Returns { bytes, meta } with the module bytes.
 *
 * A real translation is the same two steps scripts/build-wasm.sh performs:
 * x64lang emits LLVM IR, clang+wasm-ld links it with the shared runtime C.  The
 * installer does it directly (instead of shelling out to the script) so the
 * runtime sources are derived from --x64lang and every flag is recorded in the
 * manifest and the cache key.
 */
export async function translateTask(task, ctx) {
	const { entry } = task;
	const tool = ctx.tool;
	const runtimeDir = path.join(path.dirname(path.dirname(tool.path)), 'wasm');
	const llPath = path.join(task.workDir, 'module.ll');
	const outPath = path.join(task.workDir, 'module.c6wasm');
	const clang = ctx.clang;
	/* The backend is picked per task, not by x64lang's default: module emission
	 * is IR-only (see "Backend selection"), a program stays direct.  A
	 * `--backend=` smuggled through `--flags` is dropped here so the resolved
	 * one is the only one on the command line (clang would reject it anyway). */
	const backend = entry.backend || defaultBackend(entry);
	const extraFlags = ctx.extraFlags.filter((f) => !/^--backend=/.test(f));

	if (isModuleTask(entry)) {
		const liftArgs = [task.elfPath, `--backend=${backend}`, '-o', llPath];
		if (entry.moduleKind === 'program-module') liftArgs.push('--program-module');
		else liftArgs.push('--module', '--rtld');
		liftArgs.push('--table-base', String(entry.tableBase), ...extraFlags);
		const lifted = await runCommand(tool.path, liftArgs);
		if (lifted.code !== 0) return { ok: false, stage: 'lift', detail: (lifted.err || lifted.out).trim() };
		const linkArgs = [
			'--target=wasm32', '-Oz', '-Wno-override-module', '-nostdlib',
			'-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--import-table',
			`-Wl,--initial-memory=${SHARED_MEMORY_BYTES}`, `-Wl,--max-memory=${SHARED_MEMORY_BYTES}`,
			'-Wl,--global-base=1048576', `-Wl,--table-base=${entry.tableBase}`,
			'-Wl,--allow-undefined',
			...MODULE_LINK_EXPORTS.map((n) => `-Wl,--export-if-defined=${n}`),
			'-DX64_RTLD=1', '-DX64_LINUX_ABI=1',
			llPath, path.join(runtimeDir, 'x64_runtime.c'), path.join(runtimeDir, 'x64_rtld.c'),
			...extraFlags, '-o', outPath,
		];
		const linked = await runCommand(clang, linkArgs);
		if (linked.code !== 0) return { ok: false, stage: 'link', detail: (linked.err || linked.out).trim() };
	} else {
		const liftArgs = [task.elfPath, `--backend=${backend}`, '-o', llPath];
		for (const dep of entry.deps || []) liftArgs.push('--lib', dep.elfPath);
		for (const dir of entry.libDirs || []) liftArgs.push('--lib-path', dir);
		liftArgs.push(...extraFlags);
		const lifted = await runCommand(tool.path, liftArgs);
		if (lifted.code !== 0) return { ok: false, stage: 'lift', detail: (lifted.err || lifted.out).trim() };
		const linkArgs = [
			'--target=wasm32', '-Oz', '-Wno-override-module', '-nostdlib',
			'-Wl,--no-entry', '-Wl,--export-memory',
			...IMAGE_LINK_EXPORTS.filter((n) => n !== '_start').map((n) => `-Wl,--export-if-defined=${n}`),
			'-Wl,--export=_start',
			'-Wl,--allow-undefined', '-DX64_LINUX_ABI=1', '-DX64_ENABLE_FORK=1',
			llPath, path.join(runtimeDir, 'x64_runtime.c'),
			...extraFlags, '-o', outPath,
		];
		const linked = await runCommand(clang, linkArgs);
		if (linked.code !== 0) return { ok: false, stage: 'link', detail: (linked.err || linked.out).trim() };
	}
	const bytes = fs.readFileSync(outPath);
	await fsp.rm(llPath, { force: true });
	await fsp.rm(outPath, { force: true });
	return { ok: true, bytes };
}

/** Run the exchange with a stub translator (`--translator`). */
export async function stubTranslate(translator, task, ctx) {
	const request = {
		elfPath: task.elfPath,
		elfSha256: task.entry.elfSha256,
		kind: task.entry.kind,
		moduleKind: task.entry.moduleKind || null,
		backend: task.entry.backend || defaultBackend(task.entry),
		flags: task.entry.flags,
		tableBase: task.entry.tableBase,
		outDir: task.workDir,
		x64lang: ctx.tool.path,
	};
	const res = await new Promise((resolve) => {
		const child = spawn(translator, [], { stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		child.stdout.on('data', (d) => { out += d; });
		child.stderr.on('data', (d) => { err += d; });
		child.on('error', (e) => resolve({ code: -1, out, err: String(e.message) }));
		child.on('close', (code) => resolve({ code, out, err }));
		child.stdin.end(JSON.stringify(request));
	});
	if (res.code !== 0) return { ok: false, stage: 'stub', detail: (res.err || res.out).trim() };
	let meta = {};
	try { meta = JSON.parse(res.out); } catch { /* no metadata is allowed */ }
	const bytes = fs.readFileSync(path.join(task.workDir, meta.module || 'module.c6wasm'));
	return { ok: true, bytes, meta };
}

/* ------------------------------------------------------------------------- *
 * Module inspection: imports/exports/ABI/exports table from the wasm itself
 * ------------------------------------------------------------------------- */
function wasmHost(module) {
	const imports = WebAssembly.Module.imports(module);
	const memory = new WebAssembly.Memory({ initial: SHARED_MEMORY_BYTES / 65536, maximum: SHARED_MEMORY_BYTES / 65536 });
	const table = new WebAssembly.Table({ initial: SHARED_TABLE_SLOTS, maximum: SHARED_TABLE_SLOTS, element: 'anyfunc' });
	const syscalls = [];
	const env = {
		memory,
		__indirect_function_table: table,
		__x64_host_load_module: () => -6n,
		__x64_host_unload_module: () => -6n,
	};
	const linux = {
		syscall: (...args) => {
			syscalls.push(Number(BigInt.asIntN(64, BigInt(args[0] ?? 0))));
			return -38n; /* -ENOSYS: inspection never executes guest code */
		},
	};
	const inst = new WebAssembly.Instance(
		module,
		{ env: new Proxy(env, { get: (t, k) => (k in t ? t[k] : () => -38n) }), linux },
	);
	return { memory, table, instance: inst, syscalls, imports };
}

/** Read a guest pointer out of an exported data global (wasm32 offset). */
function dataAt(instance, name) {
	const g = instance.exports[name];
	return g && typeof g.value === 'number' ? g.value : null;
}

/**
 * Inspect one produced module: imports, ABI, and (for a DSO) the published
 * dispatch rows plus the ELF's exported symbols resolved to table slots.  This
 * is the descriptor the loader consumes — the manifest carries it so the
 * adapter does not have to re-derive the layout by guessing.
 */
export function inspectModule(moduleBytes, { dynsyms = [], tableBase = 0 } = {}) {
	const module = new WebAssembly.Module(moduleBytes);
	const imports = WebAssembly.Module.imports(module)
		.filter((i) => i.module !== 'env' || i.name !== 'memory' && i.name !== '__indirect_function_table')
		.map((i) => `${i.module}.${i.name}`)
		.sort();
	const hasRuntimeAbi = WebAssembly.Module.exports(module).some((e) => e.name === 'x64_runtime_abi' && e.kind === 'function');
	let abi = hasRuntimeAbi ? MODULES_ABI : 2;
	let exports = [];
	let tableBaseSeen = null;
	try {
		const host = wasmHost(module);
		const inst = host.instance;
		if (typeof inst.exports.x64_runtime_abi === 'function') {
			const v = Number(inst.exports.x64_runtime_abi());
			if (Number.isFinite(v) && v > 0) abi = v;
		}
		const addrAt = dataAt(inst, 'x64_dispatch_addr');
		const fnAt = dataAt(inst, 'x64_dispatch_fn');
		const kindAt = dataAt(inst, 'x64_dispatch_kind');
		const modBaseAt = dataAt(inst, 'x64_module_base');
		const tblBaseAt = dataAt(inst, 'x64_module_table_base');
		const dv = new DataView(host.memory.buffer);
		const u64 = (at) => (at === null ? null : dv.getBigUint64(at, true));
		const moduleBase = u64(modBaseAt);
		tableBaseSeen = tblBaseAt === null ? null : Number(u64(tblBaseAt));
		if (addrAt !== null && fnAt !== null) {
			/* The row count is bounded by the ELF's own symbol count plus the
			 * lifter's runtime trampolines; 65536 is a hard stop, never a guess. */
			const rows = [];
			for (let i = 0; i < 65536; i += 1) {
				const addr = dv.getBigUint64(addrAt + i * 8, true);
				if (addr === 0n && i > 0) break;
				const slot = dv.getUint32(fnAt + i * 4, true);
				const kind = kindAt === null ? 0 : new Uint8Array(host.memory.buffer)[kindAt + i];
				rows.push({ addr: Number(addr), slot, kind });
				if (kindAt !== null && kind === 255) break;
			}
			if (moduleBase !== null) {
				const byAddr = new Map(rows.map((r) => [r.addr, r]));
				for (const s of dynsyms) {
					if (!s.addr) continue;
					const row = byAddr.get(Number(moduleBase) + s.addr);
					if (!row) continue;
					exports.push({ name: s.name, addr: row.addr, slot: row.slot, kind: row.kind === 0 ? 'func' : 'object' });
				}
				exports.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			}
		}
	} catch {
		/* Inspection is best effort: a module that cannot be instantiated in
		 * isolation is still installed, and --verify reports the real reason. */
	}
	void tableBase;
	return { module, imports, abi, exports, tableBase: tableBaseSeen };
}

/* ------------------------------------------------------------------------- *
 * Cache
 * ------------------------------------------------------------------------- */
function flagsHash(entry) {
	const canon = JSON.stringify({
		kind: entry.kind,
		moduleKind: entry.moduleKind || null,
		flags: entry.flags,
		deps: (entry.deps || []).map((d) => d.elfSha256).sort(),
	});
	return sha256(Buffer.from(canon, 'utf8')).slice(0, 16);
}

function cacheDirFor(cache, entry) {
	/* Rule 4: the chosen artifact format is part of the key — the same app as
	 * x64 and as a prebuilt c6wasm is two different artifacts, never one hit.
	 * §8.4: the signer is part of the key too — identical bytes signed by a
	 * different keyId are a different trust decision, not a cache hit. */
	const fmt = sanitize(entry.format || 'x64');
	const signer = entry.signerKeyId ? `-${sanitize(entry.signerKeyId)}` : '';
	return path.join(cache, entry.elfSha256, `${fmt}-${sanitize(entry.toolVersion)}-${flagsHash(entry)}${signer}`);
}

/* Directories written before `app.format` joined the key.  Only an x64 input
 * could be cached that way, and the content is identical, so a re-run after
 * the upgrade still counts as a hit instead of translating everything again.
 * A signed input never falls back: its key carries the signer. */
function legacyCacheDirFor(cache, entry) {
	if ((entry.format || 'x64') !== 'x64') return null;
	if (entry.signerKeyId) return null;
	return path.join(cache, entry.elfSha256, `${sanitize(entry.toolVersion)}-${flagsHash(entry)}`);
}

/** Apps of a previous install in the same --out, for `needs` resolution. */
function readInstalledApps(outDir) {
	try {
		const m = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
		if (m && m.format === MODULES_FORMAT && Array.isArray(m.apps)) return m.apps;
	} catch { /* no registry yet */ }
	return [];
}

function sanitize(s) {
	return String(s).replace(/[^A-Za-z0-9._-]/g, '_');
}

/* ------------------------------------------------------------------------- *
 * Verification hosts
 * ------------------------------------------------------------------------- */

/**
 * Boot an installed whole-image program the way the page does: the real c6os
 * kernel + the real adapter, with the installed module as the guest wasm and
 * the image's own VFS.  This is not a puppeted shim — `_start` runs.
 */
export async function verifyImage({ imageBytes, image, argv, quiet }) {
	const adapterPath = path.join(REPO, 'web', 'x64-alpine', 'web', 'adapter.mjs');
	const vfsPath = path.join(REPO, 'web', 'x64-alpine', 'web', 'vfs.mjs');
	const c6os = process.env.C6OS_WASM ? path.resolve(process.env.C6OS_WASM) : C6OS_FALLBACK;
	if (!fs.existsSync(c6os)) {
		return { verified: false, error: `c6os kernel not found at ${c6os}; set C6OS_WASM` };
	}
	const [{ createRuntime }, { ImageFs }] = await Promise.all([
		import(pathToFileURL(adapterPath).href),
		import(pathToFileURL(vfsPath).href),
	]);
	let out = '';
	let err = '';
	const tty = {
		read: () => new Uint8Array(0),
		write: (bytes) => { out += Buffer.from(bytes).toString('latin1'); return bytes.length; },
		writeErr: (bytes) => { err += Buffer.from(bytes).toString('latin1'); },
		poll: () => 0,
		setTermios: () => {},
		windowSize: () => ({ rows: 24, cols: 80 }),
	};
	const fsObj = new ImageFs(image.manifest, image.blob);
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(c6os),
		guestWasm: imageBytes,
		image: { manifest: image.manifest, blob: image.blob, fs: fsObj },
		fs: fsObj,
		tty,
		argv,
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: quiet ? () => {} : (line) => process.stderr.write(`[verify] ${line}\n`),
	});
	const res = rt.run();
	return {
		verified: res.exitCode === 0,
		host: 'c6os-adapter',
		argv,
		rc: res.exitCode,
		output: out.slice(0, 4096),
		stderr: err.slice(0, 1024),
		forkCount: res.forkCount,
		execCount: res.execCount,
	};
}

/**
 * dlopen + dlsym for an installed DSO module under the same one-Memory +
 * one-Table contract, then (optionally) call one symbol through the shared
 * table and read %st.rax.  A DSO has no `_start`, so this host is the honest
 * "dlopen": instantiate with the shared pair, run the module's own
 * constructor hook, then resolve the manifest's export rows exactly as
 * dlsym() resolves them.
 */
export function verifyDso({ moduleBytes, entry, callSymbol }) {
	const module = new WebAssembly.Module(moduleBytes);
	const host = wasmHost(module);
	const inst = host.instance;
	const steps = [];
	steps.push('instantiate');
	const initialized = [];
	for (const name of ['_initialize', 'x64_init_module']) {
		if (typeof inst.exports[name] === 'function') {
			try {
				inst.exports[name](0);
				initialized.push(name);
			} catch (e) {
				return { verified: false, error: `${name} trapped: ${e && e.message}`, steps };
			}
		}
	}
	steps.push(...initialized.map((n) => `call ${n}`));
	const symbols = (entry.exports || []).map((s) => s.name);
	steps.push(`dlsym ${symbols.length} symbol(s)`);
	let call = null;
	if (callSymbol) {
		const sym = (entry.exports || []).find((s) => s.name === callSymbol);
		if (!sym) return { verified: false, error: `dlsym(${callSymbol}): symbol not exported by the module`, steps };
		const fn = host.table.get(sym.slot);
		if (typeof fn !== 'function') {
			return { verified: false, error: `dlsym(${callSymbol}): table slot ${sym.slot} is empty`, steps };
		}
		/* %x64.state starts with [16 x i64] registers: regs[0] is rax.  Zeroed
		 * state = all-zero arguments, which is what a dlsym smoke call wants. */
		const st = 0x1000;
		new Uint8Array(host.memory.buffer, st, 512).fill(0);
		let trapped = null;
		try {
			fn(st);
		} catch (e) {
			trapped = String((e && e.message) || e);
		}
		const rax = new DataView(host.memory.buffer).getBigInt64(st, true);
		steps.push(`call ${callSymbol} -> rax=${rax}`);
		call = { symbol: callSymbol, rax: Number(rax), trapped };
		if (trapped) return { verified: false, error: `call ${callSymbol} trapped: ${trapped}`, steps, call };
	}
	return { verified: true, host: 'shared-memory-table', steps, symbols, call };
}

/**
 * The fallback verifier for a program module the lifter cannot boot standalone
 * (a `--program-module` artifact without the c6os image): check that the same
 * shared pair instantiates it and that its ABI probes answer.
 */
export function verifyModuleShape({ moduleBytes }) {
	const module = new WebAssembly.Module(moduleBytes);
	const host = wasmHost(module);
	const inst = host.instance;
	const hasStart = typeof inst.exports._start === 'function';
	const abi = typeof inst.exports.x64_runtime_abi === 'function'
		? Number(inst.exports.x64_runtime_abi()) : null;
	return {
		verified: hasStart || abi !== null,
		host: 'shared-memory-table',
		steps: ['instantiate'],
		start: hasStart,
		abi,
	};
}

/* ------------------------------------------------------------------------- *
 * Package signing (§8 of docs/c6os-wasm-linux-app.md, SIGNING.md)
 *
 * The installer is a verification point, not a signer: it verifies the
 * container's canonical-manifest signature and every artifact's
 * format/path/sha256/size *before* unpacking, records the provenance in the
 * `c6os-modules/1` manifest, and can re-check the installed bytes on demand.
 * There is no "warn and continue" path (§8.4): a rejected package aborts.
 * ------------------------------------------------------------------------- */

/** Signature rejection → process exit code (usage errors stay 2). */
export const SIGN_EXIT = Object.freeze({
	[SIGN_ERR.ENOSIG]: 10,
	[SIGN_ERR.EKEYREJECTED]: 11,
	[SIGN_ERR.EBADMSG]: 12,
	[SIGN_ERR.ENOTSUP]: 13,
	[SIGN_ERR.EPOLICY]: 13,
});

/** Trust store / config paths the *installed system* uses (§8.3). */
export const DEFAULT_TRUST_DIR = '/etc/c6os/trust.d';
export const DEFAULT_INSTALL_CONF = '/etc/c6os/install.conf';

/* The host tool is a developer tool: with no --signature-policy and no
 * install.conf it installs unsigned local builds, but records
 * verified:false/insecure:true and says so.  The guest installer and any
 * production path use `require` (§8.3); a config file can pin that here too. */
export const DEFAULT_SIGNATURE_POLICY = 'allow-unsigned';

/** Read `signature-policy` from an install.conf (INI-ish `key = value`). */
export function signaturePolicyFromConf(file) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
	for (const line of text.split('\n')) {
		const m = /^\s*(signature[-_]policy)\s*[:=]\s*(\S+)\s*(?:[#;].*)?$/.exec(line);
		if (m) return m[2];
	}
	return null;
}

/**
 * Merge the CLI/API signature options with the config file and defaults.
 * A bad policy is `-EPOLICY`; `--insecure` is only meaningful (and legal)
 * under `allow-unsigned`, where it must record verified:false.
 */
export function resolveSignatureOptions(opts = {}) {
	let policy = opts.signaturePolicy || null;
	if (!policy && opts.installConf !== false) {
		const conf = opts.installConf || process.env.C6OS_INSTALL_CONF || DEFAULT_INSTALL_CONF;
		policy = signaturePolicyFromConf(conf);
	}
	policy = policy || DEFAULT_SIGNATURE_POLICY;
	if (!SIGN_POLICIES.includes(policy)) {
		die(`-EPOLICY: unknown signature policy ${JSON.stringify(policy)} ` +
			`(known: ${SIGN_POLICIES.join(', ')})`, SIGN_EXIT[SIGN_ERR.EPOLICY]);
	}
	const trustDir = path.resolve(opts.trustDir || DEFAULT_TRUST_DIR);
	const revokedDir = opts.revokedDir ? path.resolve(opts.revokedDir) : defaultRevokedDir(trustDir);
	if (opts.insecure && policy !== 'allow-unsigned') {
		die(`--insecure is only allowed with --signature-policy allow-unsigned ` +
			`(--insecure was given under ${JSON.stringify(policy)}); ` +
			'it records verified:false insecure:true and never claims a verified install');
	}
	return { policy, trustDir, revokedDir, insecure: !!opts.insecure };
}

/**
 * Map a `verifyPackage` result to the §8.4 error the installer reports.
 * The library calls a signature that does not verify `-EKEYREJECTED`; §8.4's
 * rows distinguish "bytes disagree with the signature" (-EBADMSG) from
 * "unknown/revoked/unsupported key" (-EKEYREJECTED), so a trusted anchor over
 * a different digest is reported as -EBADMSG (that is what a one-byte manifest
 * tamper is).
 */
export function signatureFailureCode(result) {
	if (result.ok) return null;
	if (!result.artifacts || result.artifacts.ok !== true) {
		return (result.artifacts && result.artifacts.code) || result.code || SIGN_ERR.EBADMSG;
	}
	if (result.code === SIGN_ERR.ENOSIG) return SIGN_ERR.ENOSIG;
	if (result.code === SIGN_ERR.ENOTSUP) return SIGN_ERR.ENOTSUP;
	if (result.code === SIGN_ERR.EPOLICY) return SIGN_ERR.EPOLICY;
	if ((result.signatures || []).some((s) => s.trusted && s.error === 'signature does not verify')) {
		return SIGN_ERR.EBADMSG;
	}
	return result.code || SIGN_ERR.EKEYREJECTED;
}

/** `<code>: <app>: signature verification failed keyId=… alg=…` + reasons. */
export function signatureFailureMessage(label, result, code) {
	const bad = (result.signatures || []).find((s) => s.error) || {};
	const meta = bad.keyId ? ` keyId=${bad.keyId} alg=${bad.alg || '(none)'}` : '';
	const lines = [
		...(result.reasons || []),
		...((result.artifacts && result.artifacts.reasons) || []),
	].filter(Boolean);
	return [`${code}: ${label}: signature verification failed${meta}`, ...lines.map((l) => `  ${l}`)].join('\n');
}

/** The provenance fields recorded per module (§8.4) and per app row. */
function provenanceOf(pkg, artifactSha256) {
	const sig = (pkg && pkg.signature) || null;
	return {
		digest: sig ? sig.digest : null,
		signerKeyId: sig ? sig.signerKeyId : null,
		signerRole: sig ? sig.signerRole : null,
		verified: !!sig && sig.verified === true,
		insecure: sig ? sig.insecure === true : true,
		artifactSha256: artifactSha256 || null,
	};
}

/** Roll every package's record into the manifest's top-level `signature`. */
function signatureSummary(sigOpts, records) {
	return {
		policy: sigOpts.policy,
		trustDir: sigOpts.trustDir,
		revokedDir: sigOpts.revokedDir,
		verified: records.length > 0 && records.every((r) => r.verified),
		insecure: records.length === 0 ? true : records.some((r) => r.insecure),
		digest: (records.find((r) => r.digest) || {}).digest ?? null,
		signerKeyId: (records.find((r) => r.signerKeyId) || {}).signerKeyId ?? null,
		packages: records,
	};
}

/**
 * Re-verify an installed app from disk: the module file's sha256 must equal the
 * recorded `moduleSha256`, and for a `c6wasm` artifact (installed byte for byte)
 * also the recorded `artifactSha256`.  This is the check the loader can call
 * (§8.4, optional); the installer does not enforce it at load time yet.
 */
export function verifyInstalled(name, opts = {}) {
	const outDir = path.resolve(opts.out || '.');
	const manifestPath = path.join(outDir, 'manifest.json');
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	} catch (err) {
		const e = new Error(`-ENOENT: ${manifestPath}: ${err.message}`);
		e.exitCode = 2;
		throw e;
	}
	const apps = (manifest.apps || []).filter((a) => a.name === name);
	if (!apps.length) {
		const e = new Error(`-ENOENT: no installed app named ${JSON.stringify(name)} in ${manifestPath}`);
		e.exitCode = 2;
		throw e;
	}
	const appPaths = new Set(apps.map((a) => a.path));
	const rows = (manifest.entries || []).filter((e) => appPaths.has(e.path));
	const entries = rows.map((e) => {
		const file = path.join(outDir, e.module);
		const row = {
			path: e.path,
			format: e.format ?? null,
			artifactSha256: e.artifactSha256 ?? null,
			moduleSha256: e.moduleSha256 ?? null,
			file: e.module,
			actualSha256: null,
			ok: false,
			error: null,
		};
		try {
			row.actualSha256 = sha256(fs.readFileSync(file));
		} catch (err) {
			row.error = `${file}: ${err.message}`;
			return row;
		}
		if (row.moduleSha256 && row.actualSha256 !== row.moduleSha256) {
			row.error = `${e.path}: on-disk module sha256 ${row.actualSha256} != recorded moduleSha256 ${row.moduleSha256}`;
			return row;
		}
		if (e.format === 'c6wasm' && row.artifactSha256 && row.actualSha256 !== row.artifactSha256) {
			row.error = `${e.path}: on-disk module sha256 ${row.actualSha256} != signed artifact sha256 ${row.artifactSha256}`;
			return row;
		}
		row.ok = true;
		return row;
	});
	const ok = entries.length > 0 && entries.every((r) => r.ok);
	return {
		name,
		out: outDir,
		ok,
		verified: ok,
		signature: manifest.signature ? {
			policy: manifest.signature.policy ?? null,
			verified: manifest.signature.verified === true,
			insecure: manifest.signature.insecure === true,
			signerKeyId: manifest.signature.signerKeyId ?? null,
		} : null,
		apps: apps.map((a) => ({
			name: a.name, version: a.version, format: a.format, signerKeyId: a.signerKeyId ?? null,
		})),
		entries,
	};
}

/* ------------------------------------------------------------------------- *
 * The install driver
 * ------------------------------------------------------------------------- */
export async function install(options) {
	const started = process.hrtime.bigint();
	const opts = {
		rootfs: null, out: null, cache: null, jobs: Math.max(1, Math.min(8, os.cpus().length || 1)),
		x64lang: DEFAULT_X64LANG, flags: [], verify: false, verifyArgv: null, verifyCall: null,
		firmware: null, translator: null, quiet: false, clang: process.env.CLANG || 'clang',
		target: 'c6os-wasm-linux', formats: null, package: null, appEntry: null,
		signaturePolicy: null, trustDir: null, revokedDir: null, insecure: false, installConf: null,
		...options,
	};
	if (!opts.rootfs) die('--rootfs is required');
	if (!opts.out) die('--out is required');
	const sigOpts = resolveSignatureOptions(opts);
	const rootfs = await openRootfs(path.resolve(opts.rootfs));

	/* ---- 0. signature verification, before anything is unpacked -------- */
	/* §8.4's install-time check: `verifyPackage` on the container bytes checks
	 * the canonical-manifest signature and every artifact's
	 * format/path/sha256/size.  A rejected package aborts the run before the
	 * output directory is even created (nothing is written for bad bytes). */
	const signatureRecords = [];
	const verifyOne = (pkg, bytes, source) => {
		const res = verifyPackage(bytes, {
			policy: sigOpts.policy, trustDir: sigOpts.trustDir, revokedDir: sigOpts.revokedDir, name: source,
		});
		const code = signatureFailureCode(res);
		if (code) {
			const err = new Error(signatureFailureMessage(appKey(pkg.app), res, code));
			err.signatureCode = code;
			err.exitCode = SIGN_EXIT[code] || 1;
			throw err;
		}
		const record = {
			app: appKey(pkg.app),
			/* `verified` means a trusted, non-revoked signature that checks out;
			 * allow-unsigned sets `insecure` on the result even when it lets the
			 * package through, and that must never read as verified. */
			verified: res.ok === true && res.insecure !== true && !sigOpts.insecure,
			insecure: !!sigOpts.insecure || res.insecure === true,
			policy: res.policy,
			digest: res.digest,
			signerKeyId: res.signerKeyId,
			signerRole: res.signerRole,
			reasons: [...(res.reasons || [])],
		};
		pkg.signature = record;
		signatureRecords.push(record);
		return record;
	};
	/* A single .c6app input is verified here, before the mkdir below. */
	if (rootfs.kind === 'package') {
		for (const pkg of rootfs.packages) verifyOne(pkg, pkg.tarBytes, rootfs.source);
	}

	await fsp.mkdir(opts.out, { recursive: true });
	const cache = opts.cache ? path.resolve(opts.cache) : path.join(path.resolve(opts.out), 'cache');
	await fsp.mkdir(cache, { recursive: true });
	const storeDir = path.join(path.resolve(opts.out), 'modules');
	await fsp.mkdir(storeDir, { recursive: true });

	/* The target declares its ordered format preference (§0.2 rule 1); every
	 * artifact choice and every cache key below is made against it. */
	const target = resolveTarget(opts.formats && opts.formats.length ? opts.formats : opts.target);
	opts.targetName = target.name;
	opts.supportedFormats = target.supportedFormats;
	const packages = [...(rootfs.packages || [])];

	/* ---- 1. scan + classify ------------------------------------------- */
	const candidates = [];
	const failed = [];
	for (const e of rootfs.entries) {
		let bytes = null;
		try { bytes = rootfs.readFile(e); } catch (err) {
			failed.push({ path: e.path, reason: `unreadable: ${err && err.message}`, code: 'EIO' });
			continue;
		}
		/* A directory rootfs may carry `c6os-app/1` packages next to plain
		 * files; they are app inputs, not ELF candidates. */
		if (isAppPackage(bytes)) {
			let pkg;
			try { pkg = parseAppPackage(bytes); }
			catch (err) { failed.push({ path: e.path, code: (err && err.code) || 'EBADTAR', reason: err.message }); continue; }
			pkg.tarBytes = bytes;
			verifyOne(pkg, bytes, e.path);
			packages.push(pkg);
			continue;
		}
		let parsed;
		try { parsed = parseElf(bytes); } catch (err) {
			failed.push({ path: e.path, reason: err.message, code: err.code || 'EBADELF' });
			continue;
		}
		if (!parsed) continue;
		const sha = sha256(bytes);
		/* A file taken from a directory has no package signature: honest
		 * provenance is "not signed" (verified:false, insecure:true). */
		candidates.push({ path: e.path, bytes, parsed, sha, format: 'x64', provenance: provenanceOf(null, sha) });
	}

	const signature = signatureSummary(sigOpts, signatureRecords);
	log(opts, `signature: policy ${signature.policy}, ${signature.packages.length} package(s), ` +
		`verified:${signature.verified}, insecure:${signature.insecure}` +
		(signature.signerKeyId ? `, keyId=${signature.signerKeyId}` : ''));
	if (signature.insecure && signature.packages.length) {
		log(opts, 'signature: warning: provenance is recorded verified:false insecure:true ' +
			'(install.conf --signature-policy require for production)');
	}

	/* ---- 1b. one artifact per package, by target preference ------------ */
	const prebuilt = [];
	for (const pkg of packages) {
		let chosen;
		try {
			chosen = selectArtifact(pkg, opts.supportedFormats);
		} catch (err) {
			/* Rule 2: no artifact for this target is a readable refusal that
			 * names both lists, never a silent skip.  When the whole input is
			 * one package there is nothing else left to install, so it is a
			 * hard failure and the CLI exits non-zero with the reason. */
			if (rootfs.kind === 'package' && err && err.code === 'ENOTSUP') {
				die(`-ENOTSUP: ${appKey(pkg.app)}: ${err.message}`);
			}
			failed.push({
				path: pkg.app.entry || appKey(pkg.app),
				code: (err && err.code) || 'ENOTSUP',
				reason: `${appKey(pkg.app)}: ${err.message}`,
			});
			continue;
		}
		/* `artifacts[].path` is the artifact file inside the package (the c6wasm
		 * member carries that suffix); the app's install path is `app.entry` for
		 * a program, and the artifact path with the format suffix removed for a
		 * library, so a package and a rootfs install the same `/bin/x`. */
		const installPath = pkg.app.entry
			|| (chosen.format === 'c6wasm' ? chosen.artifact.path.replace(/\.c6wasm$/, '') : chosen.artifact.path);
		if (chosen.format === 'c6wasm') {
			prebuilt.push({
				path: installPath, app: pkg.app, artifact: chosen.artifact, bytes: chosen.bytes,
				provenance: provenanceOf(pkg, chosen.artifact.sha256),
			});
			continue;
		}
		if (chosen.format !== 'x64') {
			failed.push({
				path: chosen.artifact.path, code: 'ENOTSUP',
				reason: `${appKey(pkg.app)}: artifact format ${JSON.stringify(chosen.format)} ` +
					'has no translator on this host',
			});
			continue;
		}
		let parsedPkg;
		try { parsedPkg = parseElf(chosen.bytes); } catch (err) {
			failed.push({ path: chosen.artifact.path, code: err.code || 'EBADELF', reason: `${appKey(pkg.app)}: ${err.message}` });
			continue;
		}
		if (!parsedPkg) {
			failed.push({ path: chosen.artifact.path, code: 'EBADELF', reason: `${appKey(pkg.app)}: artifact is not an x64 ELF` });
			continue;
		}
		const sha = sha256(chosen.bytes);
		candidates.push({
			path: installPath, bytes: chosen.bytes, parsed: parsedPkg,
			sha, app: pkg.app, format: chosen.format,
			provenance: provenanceOf(pkg, sha),
		});
	}

	/* NEEDED basenames: a DSO is anything some other ELF asks for. */
	const referenced = new Set();
	for (const c of candidates) for (const n of c.parsed.needed) referenced.add(n);

	/* Index every ELF by basename and by SONAME so NEEDED/DT_NEEDED can be
	 * resolved inside the rootfs (never from the host). */
	const byBasename = new Map();
	const bySoname = new Map();
	for (const c of candidates) {
		byBasename.set(path.basename(c.path), c);
		if (c.parsed.soname) bySoname.set(c.parsed.soname, c);
	}
	for (const p of prebuilt) {
		const meta = p.artifact.module || {};
		const rec = {
			path: p.path, bytes: p.bytes, prebuilt: p,
			parsed: { soname: meta.soname || null, needed: Array.isArray(meta.needed) ? meta.needed : [], rpath: [] },
		};
		if (meta.soname) bySoname.set(meta.soname, rec);
		byBasename.set(path.basename(p.path), rec);
	}
	const resolveNeeded = (name, from) => {
		if (bySoname.has(name)) return bySoname.get(name);
		if (byBasename.has(name)) return byBasename.get(name);
		const sp = from.parsed.rpath || [];
		for (const dir of sp) {
			const cand = `${dir === '$ORIGIN' ? path.dirname(from.path) : dir}/${name}`;
			const hit = candidates.find((c) => c.path === cand);
			if (hit) return hit;
		}
		return null;
	};

	/* ---- 2. build translation tasks ------------------------------------ */
	/* A prebuilt-only install (every package brought a c6wasm artifact) never
	 * runs a translator, so it must not require one to be installed either. */
	const tool = opts.translator
		? { path: opts.x64lang, version: 'stub', programModule: false }
		: (candidates.length ? await probeTool(opts.x64lang) : { path: opts.x64lang, version: 'prebuilt', programModule: false });
	const tableBases = new Map();
	let nextTable = TABLE_BASE_STRIDE; /* slot 0..4095 is the process main window */
	const tasks = [];
	const directModules = [];
	for (const c of candidates) {
		const cls = classifyElf(c.parsed, c.path, referenced);
		const entry = {
			path: c.path,
			kind: cls.kind,
			moduleKind: cls.kind === 'dso' ? 'module' : (tool.programModule ? 'program-module' : 'image'),
			program: !!cls.program,
			dynamic: !!cls.dynamic,
			soname: c.parsed.soname,
			needed: c.parsed.needed,
			elfSha256: c.sha,
			tool: opts.translator ? 'stub' : 'x64lang',
			toolVersion: tool.version,
			abi: MODULES_ABI,
			deps: [],
			libDirs: [],
		};
		/* Rule 3/4: the app identity comes from the package when there is one
		 * (format-independent), otherwise it is derived from the file; the
		 * chosen artifact format is what the cache key and app.format record. */
		entry.app = c.app || deriveApp({ path: c.path, kind: cls.kind, soname: c.parsed.soname });
		entry.format = c.format || 'x64';
		/* §8.4 provenance: what signed this app, and the exact artifact bytes
		 * that were chosen.  Part of the cache key (a different signer is a
		 * different trust decision, even over identical bytes). */
		entry.provenance = c.provenance || provenanceOf(null, c.sha);
		entry.signerKeyId = entry.provenance.signerKeyId;
		if (entry.kind === 'dso' || entry.moduleKind === 'program-module') {
			if (!tableBases.has(entry.elfSha256)) {
				if (nextTable + TABLE_BASE_STRIDE > SHARED_TABLE_SLOTS) {
					const e = new Error(
						`the shared table holds ${SHARED_TABLE_SLOTS} slots = ` +
						`${SHARED_TABLE_SLOTS / TABLE_BASE_STRIDE - 1} module windows, but ` +
						`this install needs another for ${entry.path}; raise ` +
						`SHARED_TABLE_SLOTS together with tools/x64-docker-guest.mjs`);
					e.code = 'ETABLEFULL';
					throw e;
				}
				tableBases.set(entry.elfSha256, nextTable);
				nextTable += TABLE_BASE_STRIDE;
			}
			entry.tableBase = tableBases.get(entry.elfSha256);
			entry.flags = moduleFlags(entry.tableBase, opts.flags);
		} else {
			/* Whole-image fallback.  A dynamic program is statically bound to
			 * the rootfs's own NEEDED set, so the image is self-contained and
			 * the missing --program-module cannot silently change its meaning. */
			entry.tableBase = 4096;
			for (const n of entry.needed) {
				const dep = resolveNeeded(n, c);
				if (dep && dep.prebuilt) {
					failed.push({
						path: c.path, code: 'ENEEDEDELF',
						reason: `DT_NEEDED "${n}" is only available as a prebuilt c6wasm module; ` +
							'a whole-image link needs its x64 ELF',
					});
					entry.missingNeeded = n;
					break;
				}
				if (!dep) {
					failed.push({ path: c.path, reason: `unresolved DT_NEEDED "${n}" inside the rootfs`, code: 'ENEEDED' });
					entry.missingNeeded = n;
					break;
				}
				if (!entry.deps.some((d) => d.elfSha256 === sha256(dep.bytes))) {
					entry.deps.push({ path: dep.path, elfPath: dep.path, elfSha256: sha256(dep.bytes), basename: path.basename(dep.path) });
					const dir = path.posix.dirname(dep.path);
					if (!entry.libDirs.includes(dir)) entry.libDirs.push(dir);
				}
			}
			if (entry.missingNeeded) { entry.failed = true; }
			entry.flags = imageFlags(opts.flags);
		}
		/* The backend is a per-task decision (see "Backend selection"): a module
		 * asks for `--backend=ir`, a whole-image program stays on direct.  An
		 * explicit `--backend=direct` over a module is fatal — collected here so
		 * the error names every module at once, before anything is written. */
		entry.backend = opts.backend || defaultBackend(entry);
		if (opts.backend === 'direct' && isModuleTask(entry)) directModules.push(entry);
		/* Only an explicit backend that differs from the per-task default can
		 * change the bytes, so only that enters the flags hash.  The default
		 * module key stays exactly what it was before direct became x64lang's
		 * default, which is what reuses every existing module cache entry. */
		if (opts.backend && opts.backend !== defaultBackend(entry)
			&& !entry.flags.includes(`--backend=${opts.backend}`)) {
			entry.flags.push(`--backend=${opts.backend}`);
		}
		if (entry.failed) continue;
		tasks.push({ c, entry, elfPath: c.path, workDir: null });
	}
	if (directModules.length) {
		die(`--backend=direct cannot install ${directModules.length} module(s) ` +
			`(${directModules.map((e) => e.path).join(', ')}): x64lang\'s direct emitter has no ` +
			'--module/--rtld rows yet (docs/x64lang-gap-register.md B2, B6), so it rejects them with ' +
			'"--module/--rtld/--table-base describe IR loader metadata (D3)" and the install would just ' +
			'fail. Drop --backend=direct: module installs ask x64lang for --backend=ir automatically, ' +
			'whole-image programs stay on direct.');
	}
	for (const p of prebuilt) {
		const meta = p.artifact.module || {};
		const kind = meta.kind === 'program' ? 'program' : 'dso';
		tasks.push({
			prebuilt: p,
			elfPath: null,
			workDir: null,
			entry: {
				path: p.path,
				kind,
				moduleKind: kind === 'program' ? 'image' : 'module',
				program: kind === 'program',
				dynamic: true,
				soname: meta.soname === undefined ? null : meta.soname,
				needed: Array.isArray(meta.needed) ? [...meta.needed] : [],
				elfSha256: p.artifact.sha256,
				tool: 'c6os-app',
				toolVersion: 'prebuilt',
				abi: MODULES_ABI,
				deps: [],
				libDirs: [],
				tableBase: Number.isFinite(meta.tableSlots) ? Number(meta.tableSlots) : 4096,
				format: 'c6wasm',
				app: p.app,
				provenance: p.provenance,
				signerKeyId: p.provenance ? p.provenance.signerKeyId : null,
				flags: ['--prebuilt', '--format=c6wasm'],
				/* Nothing is translated; the backend column says so. */
				backend: 'prebuilt',
			},
		});
	}
	tasks.sort((a, b) => (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0));

	/* The translator reads the ELF from disk; a container rootfs has no files,
	 * so materialise exactly the candidates the tasks need. */
	const elfDir = path.join(cache, '_elfs');
	await fsp.mkdir(elfDir, { recursive: true });
	for (const t of tasks) {
		if (t.prebuilt) continue;
		const p = path.join(elfDir, t.entry.elfSha256);
		if (!fs.existsSync(p)) await fsp.writeFile(p, t.c.bytes);
		t.elfPath = p;
	}
	for (const t of tasks) {
		for (const d of t.entry.deps) {
			const dep = byBasename.get(d.basename);
			const p = path.join(elfDir, d.elfSha256);
			if (dep && !fs.existsSync(p)) await fsp.writeFile(p, dep.bytes);
			d.elfPath = p;
		}
	}

	/* ---- 3. translate (parallel, cache-first) -------------------------- */
	const ctx = { tool, extraFlags: opts.flags, clang: opts.clang };
	let hits = 0;
	let misses = 0;
	const results = new Map();
	const queue = tasks.slice();
	const readHit = (dir) => {
		try {
			const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
			const cached = path.join(dir, 'module.c6wasm');
			if (!meta.moduleSha256 || !fs.existsSync(cached)) return null;
			const bytes = fs.readFileSync(cached);
			return sha256(bytes) === meta.moduleSha256 ? { bytes, meta } : null;
		} catch {
			return null;
		}
	};
	const workers = Array.from({ length: Math.min(opts.jobs, queue.length || 1) }, async () => {
		for (;;) {
			const t = queue.shift();
			if (!t) return;
			const dir = cacheDirFor(cache, t.entry);
			const modPath = path.join(dir, 'module.c6wasm');
			const metaPath = path.join(dir, 'meta.json');
			let hit = readHit(dir);
			if (!hit) {
				const legacy = legacyCacheDirFor(cache, t.entry);
				if (legacy) hit = readHit(legacy);
			}
			if (hit) {
				hits += 1;
				results.set(t.entry.path, { ok: true, bytes: hit.bytes, meta: hit.meta, entry: t.entry });
				continue;
			}
			misses += 1;
			await fsp.mkdir(dir, { recursive: true });
			t.workDir = dir;
			if (t.prebuilt) {
				/* A prebuilt c6wasm artifact is installed, not translated: copy its
				 * bytes into the store and record what the module itself declares. */
				const bytes = t.prebuilt.bytes;
				const inspection = inspectModule(bytes, { dynsyms: [], tableBase: t.entry.tableBase });
				const meta = {
					elfSha256: t.entry.elfSha256,
					kind: t.entry.kind,
					moduleKind: 'prebuilt',
					/* Which x64lang code generator produced the bytes (see
					 * "Backend selection"); `prebuilt` means none ran. */
					backend: 'prebuilt',
					flags: t.entry.flags,
					tool: t.entry.tool,
					toolVersion: t.entry.toolVersion,
					abi: inspection.abi,
					moduleSha256: sha256(bytes),
					size: bytes.length,
					imports: inspection.imports,
					exports: inspection.exports,
					tableBase: inspection.tableBase,
					format: t.entry.format,
					app: t.entry.app,
					prebuilt: true,
				};
				await fsp.writeFile(modPath, bytes);
				await fsp.writeFile(metaPath, JSON.stringify(meta, null, '\t') + '\n');
				results.set(t.entry.path, { ok: true, bytes, meta, entry: t.entry });
				continue;
			}
			const startedOne = process.hrtime.bigint();
			const res = opts.translator
				? await stubTranslate(opts.translator, t, ctx)
				: await translateTask(t, ctx);
			const ms = Number(process.hrtime.bigint() - startedOne) / 1e6;
			if (!res.ok) {
				results.set(t.entry.path, { ok: false, stage: res.stage, detail: res.detail, entry: t.entry });
				continue;
			}
			const moduleSha = sha256(res.bytes);
			await fsp.writeFile(modPath, res.bytes);
			const inspection = inspectModule(res.bytes, { dynsyms: readDynsyms(t.c.bytes), tableBase: t.entry.tableBase });
			const meta = {
				elfSha256: t.entry.elfSha256,
				kind: t.entry.kind,
				moduleKind: t.entry.moduleKind,
				backend: t.entry.backend || defaultBackend(t.entry),
				flags: t.entry.flags,
				tool: t.entry.tool,
				toolVersion: t.entry.toolVersion,
				abi: inspection.abi,
				moduleSha256: moduleSha,
				size: res.bytes.length,
				imports: inspection.imports,
				exports: inspection.exports,
				tableBase: inspection.tableBase,
				translateMs: Math.round(ms),
				deps: (t.entry.deps || []).map((d) => d.elfSha256),
				format: t.entry.format,
				app: t.entry.app,
				...(res.meta || {}),
			};
			await fsp.writeFile(metaPath, JSON.stringify(meta, null, '\t') + '\n');
			results.set(t.entry.path, { ok: true, bytes: res.bytes, meta, entry: t.entry });
		}
	});
	await Promise.all(workers);

	/* ---- 4. publish the content-addressed store + manifest ------------- */
	const entries = [];
	for (const t of tasks) {
		const r = results.get(t.entry.path);
		if (!r || !r.ok) {
			failed.push({
				path: t.entry.path,
				reason: r ? `${r.stage}: ${firstLine(r.detail)}` : 'translation produced no result',
				code: r ? `E${String(r.stage || 'translate').toUpperCase()}` : 'ETRANSLATE',
			});
			continue;
		}
		const rel = `modules/${r.meta.moduleSha256}.c6wasm`;
		const dst = path.join(path.resolve(opts.out), rel);
		if (!fs.existsSync(dst)) await fsp.writeFile(dst, r.bytes);
		/* §8.4 provenance, per module: canonical manifest digest, signer, what
		 * was actually verified, and the sha256 of the chosen artifact. */
		const prov = t.entry.provenance || provenanceOf(null, t.entry.elfSha256);
		if (prov.verified && prov.artifactSha256 && t.entry.format === 'c6wasm'
			&& prov.artifactSha256 !== r.meta.moduleSha256) {
			/* A prebuilt c6wasm is installed byte for byte; if the module that
			 * landed is not the signed artifact, the install is not verified. */
			prov.verified = false;
			prov.insecure = true;
		}
		const entry = {
			path: t.entry.path,
			kind: t.entry.kind === 'program' && t.entry.moduleKind === 'image' ? 'image' : t.entry.kind,
			/* `app.format` is the artifact format the target took (rule 4); it is
			 * part of the cache key and the installed manifest. */
			format: t.entry.format || 'x64',
			moduleFormat: 'c6wasm',
			app: t.entry.app,
			soname: t.entry.soname,
			needed: [...t.entry.needed].sort(),
			module: rel,
			elfSha256: t.entry.elfSha256,
			artifactSha256: prov.artifactSha256 || t.entry.elfSha256,
			digest: prov.digest,
			signerKeyId: prov.signerKeyId,
			signerRole: prov.signerRole,
			verified: prov.verified === true,
			insecure: prov.insecure !== false,
			tool: t.entry.tool,
			toolVersion: t.entry.toolVersion,
			/* Which x64lang code generator built this module: `ir` for module
			 * emission (DSO / --program-module), `direct` for a whole image,
			 * `prebuilt` when the bytes came from a c6os-app/1 artifact. */
			backend: r.meta.backend || t.entry.backend || defaultBackend(t.entry),
			flags: [...t.entry.flags],
			abi: r.meta.abi,
			imports: [...r.meta.imports].sort(),
			moduleSha256: r.meta.moduleSha256,
			size: r.meta.size,
			smokeVerified: false,
			...(t.entry.kind === 'dso' ? { exports: r.meta.exports || [], tableBase: r.meta.tableBase } : {}),
		};
		entries.push({ entry, result: r, task: t });
	}

	/* ---- 4b. app identity rules (c6os-app/1 §0.2 rules 3 and 5) --------- */
	const registry = readInstalledApps(path.resolve(opts.out));
	const appRows = entries.map((r) => ({
		name: r.entry.app.name,
		version: r.entry.app.version,
		abi: r.entry.app.abi,
		entry: r.entry.app.entry,
		needs: r.entry.app.needs || [],
		format: r.entry.format,
		moduleFormat: 'c6wasm',
		signerKeyId: r.entry.signerKeyId ?? null,
		path: r.entry.path,
		module: r.entry.module,
	}));
	const dropped = new Set();
	/* Rule 5 spans installs: the registry already holds apps, so a second
	 * install of the same identity with another app.abi is the mixed set. */
	for (const v of checkAppAbi([...registry, ...appRows]).violations) {
		for (const r of entries) if (appKey(r.entry.app) === v.key) dropped.add(r.entry.path);
		failed.push({
			path: v.key, code: 'EABIMIX',
			reason: `app ${v.key} declares more than one app.abi (${v.abis.join(', ')}); ` +
				'one app version keeps one abi across formats',
		});
	}
	/* Rule 3: `needs` resolve by app identity, never by artifact format.  The
	 * registry is this run's apps plus everything already installed in --out. */
	const appIndex = indexApps([...registry, ...appRows]);
	for (const r of entries) {
		if (dropped.has(r.entry.path)) continue;
		const res = resolveAppNeeds(appIndex, r.entry.app.needs || []);
		if (!res.missing.length) continue;
		dropped.add(r.entry.path);
		failed.push({
			path: r.entry.path, code: 'ENEEDAPP',
			reason: `unresolved needs ${res.missing.map((m) => JSON.stringify(m)).join(', ')} ` +
				'(no installed app with that identity)',
		});
	}
	if (dropped.size) {
		const kept = entries.filter((r) => !dropped.has(r.entry.path));
		entries.length = 0;
		entries.push(...kept);
	}

	/* ---- 5. --verify --------------------------------------------------- */
	if (opts.verify) {
		let image = rootfs.image;
		const haveImage = !!image || rootfs.kind !== 'package';
		if (!image && haveImage) image = buildImage(rootfs, opts.rootfs);
		const verifyArgv = opts.verifyArgv ? splitWords(opts.verifyArgv) : null;
		let firstImage = true;
		for (const rec of entries) {
			const e = rec.entry;
			const base = path.basename(e.path);
			try {
				if (e.kind === 'dso') {
					e.verify = verifyDso({ moduleBytes: rec.result.bytes, entry: e, callSymbol: opts.verifyCall });
				} else if (e.kind === 'image' && !haveImage) {
					/* A c6os-app/1 input carries no filesystem to boot; the module
					 * shape is still checked, and the reason says what is missing. */
					e.verify = verifyModuleShape({ moduleBytes: rec.result.bytes });
					e.verify.filesystem = 'missing (c6os-app/1 package input)';
				} else if (e.kind === 'image') {
					/* --verify-argv names the applet argv for the first program
					 * image (e.g. "echo hello" for busybox); every other image
					 * gets its own `--help` smoke (busybox answers `--version`
					 * with "applet not found"). */
					const argv = verifyArgv && firstImage ? [base, ...verifyArgv] : [base, '--help'];
					firstImage = false;
					e.verify = await verifyImage({ imageBytes: rec.result.bytes, image, argv, quiet: opts.quiet });
				} else {
					e.verify = verifyModuleShape({ moduleBytes: rec.result.bytes });
				}
			} catch (err) {
				e.verify = { verified: false, error: String((err && err.message) || err) };
			}
			/* `verified` in the manifest is the §8 provenance verdict; the boot
			 * smoke result is kept separately, so a passing `--verify` can never
			 * make an unsigned package look verified. */
			e.smokeVerified = e.verify.verified === true;
			if (!e.smokeVerified) log(opts, `verify failed for ${e.path}: ${e.verify.error || `rc=${e.verify.rc}`}`);
		}
	}

	/* ---- 6. manifest (deterministic: sorted, no times) ------------------ */
	entries.sort((a, b) => (a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0));
	failed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : (a.reason < b.reason ? -1 : 1)));
	const usedTranslator = entries.some((r) => r.entry.tool === 'x64lang');
	const manifest = {
		format: MODULES_FORMAT,
		abi: MODULES_ABI,
		tool: opts.translator ? 'stub' : (usedTranslator ? 'x64lang' : 'none'),
		toolVersion: usedTranslator ? tool.version : 'none',
		flags: [...opts.flags],
		rootfs: rootfs.kind === 'dir' ? '.' : path.basename(String(opts.rootfs)),
		target: { name: opts.targetName, supportedFormats: [...opts.supportedFormats] },
		/* §8.4: the policy the run used and the verdict, so a reader can tell
		 * a `require` install from a dev `allow-unsigned` one without replaying
		 * the signatures.  Per-module provenance lives in entries[]. */
		signature,
		apps: entries.map((r) => ({
			name: r.entry.app.name,
			version: r.entry.app.version,
			abi: r.entry.app.abi,
			entry: r.entry.app.entry,
			/* §0.2: needs are app identities (strings), not the internal form. */
			needs: needsToStrings(r.entry.app.needs),
			format: r.entry.format,
			signerKeyId: r.entry.signerKeyId ?? null,
			path: r.entry.path,
			module: r.entry.module,
		})),
		entries: entries.map((r) => ({
			...r.entry,
			app: { ...r.entry.app, needs: needsToStrings(r.entry.app.needs) },
		})),
		failed,
	};
	const manifestText = JSON.stringify(manifest, null, '\t') + '\n';
	await fsp.writeFile(path.join(path.resolve(opts.out), 'manifest.json'), manifestText);

	/* ---- 7. optional firmware ----------------------------------------- */
	if (opts.firmware) {
		if (!rootfs.image && rootfs.kind === 'package') {
			die('--firmware needs a rootfs image; a c6os-app/1 package carries no filesystem (pass the image/dir)');
		}
		let image = rootfs.image;
		if (!image) image = buildImage(rootfs, opts.rootfs);
		const modules = [];
		const chunks = [];
		let offset = 0;
		for (const rec of entries) {
			const bytes = rec.result.bytes;
			modules.push({
				path: rec.entry.path,
				kind: rec.entry.kind,
				soname: rec.entry.soname,
				needed: rec.entry.needed,
				module: rec.entry.module,
				sha256: rec.entry.moduleSha256,
				elfSha256: rec.entry.elfSha256,
				tableBase: rec.entry.tableBase ?? null,
				exports: rec.entry.exports || [],
				offset,
				bytes: bytes.length,
			});
			chunks.push(bytes);
			offset += bytes.length;
		}
		const container = serializeFirmwareContainerV2(
			{
				...image.manifest,
				format: FIRMWARE_FORMAT_V2,
				modules,
			},
			image.blob,
			Buffer.concat(chunks),
		);
		await fsp.writeFile(path.resolve(opts.firmware), container);
	}

	/* ---- 7b. optional c6os-app/1 package ------------------------------- */
	if (opts.package) {
		if (!entries.length) die('--package needs at least one installed app');
		let pick = null;
		if (opts.appEntry) pick = entries.find((r) => r.entry.path === opts.appEntry);
		else if (entries.length === 1) pick = entries[0];
		if (!pick) {
			die(`--package needs --app-entry <path> when ${entries.length} apps are installed ` +
				`(have ${entries.map((r) => r.entry.path).join(', ')})`);
		}
		const memberOf = (p) => p.replace(/^\/+/, '');
		const artifacts = [];
		const members = new Map();
		const wasmPath = `${pick.entry.path}.c6wasm`;
		artifacts.push({
			format: 'c6wasm',
			path: wasmPath,
			module: artifactModuleMeta(pick.entry, {
				memoryBytes: SHARED_MEMORY_BYTES,
				tableSlots: pick.entry.tableBase,
			}),
		});
		members.set(memberOf(wasmPath), pick.result.bytes);
		/* Keep the x64 build in the same package when this install consumed one:
		 * one app identity, two formats, exactly the shape §0.2 describes. */
		if (pick.task.c && pick.entry.format !== 'c6wasm') {
			artifacts.push({ format: pick.entry.format, path: pick.entry.path });
			members.set(memberOf(pick.entry.path), pick.task.c.bytes);
		}
		const pkgBytes = serializeAppPackage(
			{ app: pick.entry.app, artifacts, install: { modulesDir: '/usr/lib/c6os-modules', links: [] } },
			members,
		);
		await fsp.writeFile(path.resolve(opts.package), pkgBytes);
		log(opts, `package: ${appKey(pick.entry.app)} -> ${opts.package} ` +
			`(${artifacts.map((a) => a.format).join('+')}, ${pkgBytes.length} B)`);
	}

	const totalMs = Number(process.hrtime.bigint() - started) / 1e6;
	const report = {
		rootfs: rootfs.source,
		kind: rootfs.kind,
		target: { name: opts.targetName, supportedFormats: [...opts.supportedFormats] },
		signature,
		packages: packages.length,
		apps: entries.length,
		formats: entries.reduce((acc, r) => {
			acc[r.entry.format] = (acc[r.entry.format] || 0) + 1;
			return acc;
		}, {}),
		entries: entries.length,
		failed: failed.length,
		modules: entries.length,
		/* Which backend each module was actually translated with, so a plain
		 * install is provably on direct and a DSO install on IR. */
		backends: entries.reduce((acc, r) => {
			const b = r.entry.backend || defaultBackend(r.entry);
			acc[b] = (acc[b] || 0) + 1;
			return acc;
		}, {}),
		moduleBytes: entries.reduce((n, r) => n + r.entry.size, 0),
		jobs: opts.jobs,
		firstRun: misses > 0,
		cache: {
			hits,
			misses,
			hitRate: hits + misses === 0 ? 0 : Number((hits / (hits + misses)).toFixed(4)),
			dir: cache,
		},
		timeMs: Math.round(totalMs),
	};
	const backendText = Object.entries(report.backends).map(([b, n]) => `${n} ${b}`).join(', ') || 'none';
	log(opts, `install: ${report.entries} module(s) (${backendText}), ${report.failed} failed, ` +
		`${report.moduleBytes} module byte(s), cache ${hits} hit / ${misses} miss ` +
		`(${(report.cache.hitRate * 100).toFixed(1)}%), ${report.timeMs} ms, jobs=${opts.jobs}`);
	return { manifest, report, outDir: path.resolve(opts.out) };
}

function firstLine(s) {
	return String(s || '').split('\n').find((l) => l.trim()) || '';
}

/* ------------------------------------------------------------------------- *
 * CLI
 *
 * Two shapes are accepted: the historical flag-only form
 * (`--rootfs <pkg> --out <dir>`) and the subcommand form
 * (`install <pkg> …`, `verify-installed <name> …`).  Both reach the same
 * option object, so scripts that predate the subcommands keep working.
 * ------------------------------------------------------------------------- */
/** `--backend` is one of x64lang's two code generators; no "auto". */
function checkBackend(value) {
	if (!BACKENDS.includes(value)) {
		die(`--backend must be ir or direct (got "${value}"): direct is x64lang's default ` +
			'code generator, ir is the LLVM-IR pipeline that also emits DSO modules');
	}
	return value;
}

export function parseArgv(argv) {
	const o = { flags: [], command: 'install' };
	let start = 0;
	if (argv[0] === 'install' || argv[0] === 'verify-installed') {
		o.command = argv[0];
		start = 1;
	}
	const positionals = [];
	const need = (i, name) => {
		if (i + 1 >= argv.length) die(`${name} needs a value`);
		return argv[i + 1];
	};
	for (let i = start; i < argv.length; i += 1) {
		const a = argv[i];
		switch (a) {
		case '--rootfs': o.rootfs = need(i, a); i += 1; break;
		case '--out': o.out = need(i, a); i += 1; break;
		case '--jobs': o.jobs = Math.max(1, Number(need(i, a)) | 0); i += 1; break;
		case '--cache': o.cache = need(i, a); i += 1; break;
		case '--x64lang': o.x64lang = need(i, a); i += 1; break;
		case '--flags': o.flags.push(...splitWords(need(i, a))); i += 1; break;
		case '--verify': o.verify = true; break;
		case '--verify-argv': o.verifyArgv = need(i, a); i += 1; break;
		case '--verify-call': o.verifyCall = need(i, a); i += 1; break;
		case '--target': o.target = need(i, a); i += 1; break;
		case '--formats': o.formats = splitWords(need(i, a).replace(/,/g, ' ')); i += 1; break;
		case '--backend': o.backend = checkBackend(need(i, a)); i += 1; break;
		case '--package': o.package = need(i, a); i += 1; break;
		case '--app-entry': o.appEntry = need(i, a); i += 1; break;
		case '--firmware': o.firmware = need(i, a); i += 1; break;
		case '--translator': o.translator = need(i, a); i += 1; break;
		/* §8 signing */
		case '--signature-policy': o.signaturePolicy = need(i, a); i += 1; break;
		case '--trust-dir': o.trustDir = need(i, a); i += 1; break;
		case '--revoked-dir': o.revokedDir = need(i, a); i += 1; break;
		case '--install-conf': o.installConf = need(i, a); i += 1; break;
		case '--insecure': o.insecure = true; break;
		case '--quiet': o.quiet = true; break;
		case '--json': o.json = true; break;
		case '-h': case '--help': o.help = true; break;
		default:
			/* Also accept the x64lang spelling `--backend=ir`. */
			if (a.startsWith('--backend=')) { o.backend = checkBackend(a.slice('--backend='.length)); break; }
			if (a.startsWith('--')) die(`unknown option ${a}`);
			positionals.push(a);
		}
	}
	if (o.command === 'verify-installed') {
		if (positionals.length !== 1) die('verify-installed needs exactly one <name>');
		o.name = positionals[0];
		if (o.rootfs) die('verify-installed reads --out; --rootfs is for install');
		return o;
	}
	if (positionals.length > 1) die(`unexpected arguments: ${positionals.slice(1).join(' ')}`);
	if (positionals.length === 1) {
		if (o.rootfs) die('give either a positional <pkg> or --rootfs, not both');
		o.rootfs = positionals[0];
	}
	return o;
}

const USAGE = `usage: node tools/x64lang-install.mjs install <pkg> --out <dir>
   [--jobs N] [--cache <dir>] [--x64lang <path>] [--flags "..."]
   [--target <name>] [--formats a,b] [--backend ir|direct] [--verify]
   [--verify-argv "a b c"]
   [--verify-call SYM] [--firmware <out.c6img>] [--package <out.c6app>]
   [--app-entry <path>] [--translator <cmd>]
   [--signature-policy require|allow-unsigned|strict] [--trust-dir DIR]
   [--revoked-dir DIR] [--install-conf FILE] [--insecure] [--quiet]
       node tools/x64lang-install.mjs verify-installed <name> --out <dir> [--json] [--quiet]

  --rootfs    a rootfs directory, a c6os-app/1 package, an image pair, or a .c6img(.gz)
              (the historical flag form --rootfs <pkg> is still accepted)
  --target    target environment; declares its ordered supportedFormats
              (default c6os-wasm-linux = ["c6wasm"]; linux-x64 = ["x64"])
  --formats   explicit ordered formats, e.g. "arm64,c6wasm" (overrides --target)
  --package   also write a c6os-app/1 package for one installed app (unsigned:
              sign it with tools/c6app-sign.mjs before distributing)
  --app-entry which installed app the package is for (needed when >1 is installed)
  --out       output directory: manifest.json + modules/<sha256>.c6wasm
  --cache     content-addressed cache (default <out>/cache)
  --x64lang   the lifter (default ${DEFAULT_X64LANG})
  --flags     extra translator flags (repeatable, shell-split)
  --verify    boot program images through the c6os adapter; dlopen+dlsym DSOs
  --verify-argv  argv for the first program image (default: <prog> --help)
  --verify-call  call this DSO symbol through the shared table and record %rax
  --firmware  also write a c6os-x64-alpine-image/2 container with the modules
  --translator   run this stub instead of x64lang+clang (hermetic tests)
  --backend      which x64lang code generator to use.  Omitted (the normal case),
              the installer picks per module: DSOs and --program-module get
              --backend=ir (the direct emitter has no --module/--rtld rows yet,
              docs/x64lang-gap-register.md B2, B6) and whole-image programs get
              --backend=direct, x64lang's default.  A DSO/module install with an
              explicit --backend=direct is a usage error (exit 2), never a
              silently broken artifact.  --backend=ir is the escape hatch for
              comparing the two pipelines.

  signing (§8, SIGNING.md).  Every c6os-app/1 input is verified before unpack:
  the canonical manifest signature plus every artifact's format/path/sha256/size.
  --signature-policy  require | allow-unsigned | strict (default: install.conf,
                      else allow-unsigned for this host tool; the guest
                      installer defaults to require)
  --trust-dir     anchors <keyId>.pub (default ${DEFAULT_TRUST_DIR})
  --revoked-dir   revoked keyIds  (default <trust-dir>/../revoked.d)
  --install-conf  signature-policy source (default ${DEFAULT_INSTALL_CONF})
  --insecure      allow-unsigned only: record verified:false insecure:true even
                  when a signature happens to verify
  rejection exit codes: -ENOSIG 10, -EKEYREJECTED 11, -EBADMSG 12, -ENOTSUP/-EPOLICY 13

  verify-installed re-hashes the installed module(s) of <name> against the
  recorded artifactSha256/moduleSha256; exit 0 verified, 1 mismatch, 2 no such app.
`;

async function main() {
	const opts = parseArgv(process.argv.slice(2));
	if (opts.help) { process.stdout.write(USAGE); return 0; }
	if (opts.command === 'verify-installed') {
		try {
			const res = verifyInstalled(opts.name, { out: opts.out || '.', quiet: opts.quiet });
			if (opts.json) process.stdout.write(JSON.stringify(res, null, '\t') + '\n');
			else {
				process.stdout.write(`${res.name}: ${res.ok ? 'verified:true' : 'verified:false'}\n`);
				for (const e of res.entries) {
					process.stdout.write(`  ${e.ok ? 'ok  ' : 'FAIL'} ${e.path} (${e.format}) ${e.actualSha256 || '-'}` +
						`${e.error ? `\n       ${e.error}` : ''}\n`);
				}
			}
			return res.ok ? 0 : 1;
		} catch (err) {
			process.stderr.write(`${err.message}\n`);
			return (err && err.exitCode) || 1;
		}
	}
	if (!opts.rootfs || !opts.out) { process.stderr.write(USAGE); return 2; }
	try {
		const { report } = await install(opts);
		process.stdout.write(JSON.stringify(report, null, '\t') + '\n');
		return 0;
	} catch (err) {
		if (err && err.exitCode) { process.stderr.write(`${err.message}\n`); return err.exitCode; }
		throw err;
	}
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main().then((code) => process.exit(code)).catch((err) => {
		process.stderr.write(`x64lang-install: ${(err && err.stack) || err}\n`);
		process.exit(1);
	});
}