#!/usr/bin/env node
/*
 * x64-docker-dynamic.mjs — deterministic dependency resolver for a dynamic
 * (PT_INTERP + DT_NEEDED) x86-64 executable inside an image rootfs.
 *
 * This is stage D2 of "let tools/x64-docker-guest.mjs lift dynamic images":
 * the ELF reader, the rootfs SONAME index and the module plan the lifter will
 * feed to x64lang.  It is a *pure library*: no docker, no wasm toolchain, no
 * network, no child process, no host filesystem — every byte comes from the
 * caller's `fsLike` ({ readFile(path), listDir(path), exists(path) }, plus the
 * optional readlink(path)/realpath(path) that decide module identity), so the
 * whole resolver runs against an in-memory rootfs in a unit test.
 *
 * MODULE IDENTITY IS THE REAL PATH
 *   One file is one module window, whatever name reached it.  Alpine ships
 *   /lib/ld-musl-x86_64.so.1 as a symlink to libc.musl-x86_64.so.1, so the
 *   interpreter and the `libc.musl-x86_64.so.1` DT_NEEDED are the SAME 646 KiB
 *   libc: the plan has two modules, and the libc row carries
 *   `roles: ['interp','needed']`.  Lifting it twice would waste a window,
 *   duplicate its globals and break inter-module symbol resolution.
 *   `fsLike.realpath(path)` (a real rootfs, or the image manifest's
 *   kind:'symlink' + target) decides identity; when it is absent the resolver
 *   resolves the chain component-wise with `fsLike.readlink(path)`; when
 *   neither exists it falls back to path identity and says so in `notes`.
 *   `indexRootfs` records every symlink it sees in `symlinks` (guest path ->
 *   target) so a manifest-backed adapter can answer `readlink` from it.
 *
 * WHAT IT DOES
 *   1. `readElfInfo(buffer)` parses one ELF64 image: the header (class, data,
 *      machine, type, entry), the program headers for PT_INTERP / PT_DYNAMIC /
 *      PT_TLS / PT_GNU_RELRO, and the `.dynamic` array (DT_NEEDED, DT_SONAME,
 *      DT_RPATH, DT_RUNPATH, DT_FLAGS_1, DT_INIT_ARRAY).  Strings are read
 *      through the dynamic string table (DT_STRTAB -> its PT_LOAD vaddr ->
 *      file offset).  A non-ELF, a 32-bit ELF, a big-endian ELF, a non-x86-64
 *      machine, an ET_REL object and a truncated / unmapped file are all a
 *      clear `ElfFormatError`, never a silent wrong answer.
 *   2. `indexRootfs(fsLike, { dirs })` walks the library directories
 *      (`/lib`, `/usr/lib`, `/lib64`, `/usr/lib64`, plus every dir listed in
 *      /etc/ld-musl-x86_64.path when present) and builds TWO maps:
 *      `bySoname` (DT_SONAME -> guest path) and `byPath` (guest path -> the
 *      parsed `readElfInfo` result plus `.path`).  When two files declare the
 *      same SONAME the one whose file name *is* the SONAME wins (alpine's
 *      /lib/libc.musl-x86_64.so.1 over the /lib/ld-musl-x86_64.so.1 alias);
 *      otherwise the first in search order wins.  Every loser is recorded in
 *      `conflicts` and stays readable through `byPath`, so the plan is stable
 *      and the choice is never silent.  Symlinks seen during the walk are
 *      recorded in `symlinks` (path -> target).
 *   3. `resolveDynamicModules(fsLike, exePath, options)` builds the plan:
 *      module 0 is the main program, module 1 is its PT_INTERP (the lifter
 *      wants the interpreter next to it), then every DT_NEEDED depth-first,
 *      deduplicated by *real* guest path (symlinks resolved), cycle-safe, in
 *      walk order.  A row keeps every role that reached it (`roles`), the
 *      canonical path plus the aliases (`paths`) and its first SONAME.
 *      A DT_NEEDED is matched by SONAME.  Never by file name: a zig-built
 *      binary needs `libc.so`, and an Alpine file `libc.musl-x86_64.so.1`
 *      whose SONAME is `libc.musl-x86_64.so.1` is NOT that library — the
 *      resolver reports the miss and names the file whose *name* is close but
 *      whose SONAME is not, instead of silently linking a musl libc under a
 *      glibc name.
 *   4. `describePlan(plan)` renders the lines the CLI prints (module count,
 *      each role / SONAME / size, the total, and the hard limits).
 *
 * HARD LIMITS (the reason a plan can be refused, not truncated)
 *   - at most 64 modules          -> TooManyModulesError   (E_DYN_TOO_MANY_MODULES)
 *   - at most 256 MiB per module  -> ModuleTooLargeError   (E_DYN_MODULE_TOO_LARGE)
 *                                  (one image span; the lifter's IMAGE_MAX)
 *   - at most 2 GiB of module bytes
 *                                 -> ClosureTooLargeError  (E_DYN_CLOSURE_TOO_LARGE)
 *                                  (every image shares one wasm32 memory)
 *   - every DT_NEEDED resolvable  -> MissingModuleError    (E_DYN_MISSING)
 *   - no glibc loader unless allowed
 *                                 -> GlibcRefusedError     (E_DYN_GLIBC)
 *   A refused plan keeps the full diagnosis (the missing / overLimit / glibc
 *   rows and one typed error per offender) but `modules` is EMPTY: there is no
 *   partial plan a caller could lift by accident.  Check `plan.ok`.
 *
 * WHY 64 MODULES AND 256 MiB (S6b, "remove the caps")
 *   The old 16/16 MiB pair was not arbitrary: the linker placed ET_DYN module i
 *   at MODULE_BASE + i*MODULE_SLOT with MODULE_SLOT = 16 MiB, so 16 modules was
 *   the 256 MiB window between MODULE_BASE and the static TLS window at
 *   0x20000000, and 16 MiB was the slot an image had to fit.  S6b makes the
 *   linker's cursor follow each image's own span (and moves TLS above the
 *   modules when they pass it), so the geometry follows the count; 64 and
 *   256 MiB are then the bounds of the lifter's fixed arrays and of one image
 *   span, not of the layout.  What still refuses: a closure over 64 modules,
 *   one image over 256 MiB, a closure whose module bytes exceed 2 GiB, a
 *   missing DT_NEEDED and glibc.
 *
 * USAGE
 *   import {
 *     readElfInfo, indexRootfs, resolveDynamicModules, describePlan,
 *   } from './x64-docker-dynamic.mjs';
 *
 *   const plan = resolveDynamicModules(fsLike, '/bin/busybox', {
 *     extraLibDirs: ['/usr/local/lib'],   // LD_LIBRARY_PATH-style, searched first
 *     maxModules: 64,                     // default
 *     maxModuleBytes: 256 * 1024 * 1024,  // default
 *     allowGlibc: false,                  // default: refuse ld-linux / libc.so.6
 *   });
 *   if (!plan.ok) for (const err of plan.errors) console.error(err.code + ': ' + err.message);
 *   else for (const line of describePlan(plan)) console.log(line);
 *
 * ALPINE 3.22 /bin/busybox IS THE CANONICAL CASE
 *   ET_DYN PIE, PT_INTERP = /lib/ld-musl-x86_64.so.1,
 *   DT_NEEDED = libc.musl-x86_64.so.1, and /lib/ld-musl-x86_64.so.1 is a
 *   symlink to /lib/libc.musl-x86_64.so.1.  The plan is TWO modules:
 *     [0] exe             /bin/busybox            roles ['exe']
 *     [1] interp+needed   /lib/libc.musl-x86_64.so.1
 *   with module 1's `paths` listing the loader alias and one window, one set of
 *   globals, one module for the libc.
 */

/* ---------- ELF constants (just the ones this resolver reads) ---------- */

export const EM_X86_64 = 62;
export const ET_EXEC = 2;
export const ET_DYN = 3;

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const PT_TLS = 7;
const PT_GNU_RELRO = 0x6474e552;

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
const DT_SONAME = 14;
const DT_RPATH = 15;
const DT_INIT_ARRAY = 25;
const DT_RUNPATH = 29;
const DT_PREINIT_ARRAY = 32;
const DT_FLAGS_1 = 0x6ffffffb;

const SHT_SYMTAB = 2;
const SHT_DYNSYM = 11;

const EI_NIDENT = 16;
const EHDR64_SIZE = 64;
const PHDR64_SIZE = 56;
const SHDR64_SIZE = 64;
const DYN64_SIZE = 16;

/** The library directories a dynamic loader searches (LD_LIBRARY_PATH-style
 * additions go *before* these). */
export const DEFAULT_LIB_DIRS = Object.freeze(['/lib', '/usr/lib', '/lib64', '/usr/lib64']);

/** musl reads one directory per line from this file at startup; when the
 * rootfs has one its dirs are searchable too (after the standard dirs). */
export const MUSL_PATH_FILES = Object.freeze(['/etc/ld-musl-x86_64.path']);

/*
 * The lifter's hard limits, each one a fact the lifter enforces too, never a
 * policy of the resolver's own:
 *
 *   MODULE_LIMIT         x64.link's MODULE_MAX (src/x64/link.c6): the fixed
 *                        module table. 64 since S6b (was 16).
 *   MODULE_BYTES_LIMIT   x64.elf's IMAGE_MAX (src/x64/elf.c6): the largest one
 *                        image span the parser accepts. 256 MiB since S6b
 *                        (was the 16 MiB MODULE_SLOT an image had to fit).
 *                        node's 54 MB ELF is the case that forced it.
 *   CLOSURE_BYTES_LIMIT  the direct backend backs every module image in ONE
 *                        wasm32 linear memory. The fixed process windows cost
 *                        ~30 MiB, so 2 GiB of module images leaves half of the
 *                        4 GiB address space for those, the host's own
 *                        allocations and an engine's memory limit. A closure
 *                        whose SUM exceeds it is refused with its numbers,
 *                        because no per-module bound can see the sum.
 */
export const MODULE_LIMIT = 64;
export const MODULE_BYTES_LIMIT = 256 * 1024 * 1024;
export const CLOSURE_BYTES_LIMIT = 2 * 1024 * 1024 * 1024;

const MAX_WALK_DEPTH = 8;
const MAX_INDEX_FILES = 4096;
const MAX_DYN_ENTRIES = 65536;

/* ---------- errors: one class per refusal reason ---------- */

/**
 * Base class of every resolver refusal.  `code` is stable, the message is the
 * human diagnosis; `detail` is spread onto the instance (so a caller can read
 * `err.soname`, `err.from`, `err.sizeBytes`, ...).
 */
export class DynamicResolveError extends Error {
	constructor(code, message, detail = {}) {
		super(message);
		this.name = 'DynamicResolveError';
		this.code = code;
		Object.assign(this, detail);
	}
}

/** The bytes are not a usable ELF64 x86-64 image. */
export class ElfFormatError extends DynamicResolveError {
	constructor(message, detail = {}) {
		super('E_ELF_FORMAT', message, detail);
		this.name = 'ElfFormatError';
	}
}

/** The main program is not readable from the rootfs. */
export class ExeNotFoundError extends DynamicResolveError {
	constructor(message, detail = {}) {
		super('E_DYN_NO_EXE', message, detail);
		this.name = 'ExeNotFoundError';
	}
}

/** A DT_NEEDED (or the PT_INTERP) has no provider in the rootfs. */
export class MissingModuleError extends DynamicResolveError {
	constructor(row, message) {
		super('E_DYN_MISSING', message, { from: row.from, soname: row.soname, nameMatch: row.nameMatch });
		this.name = 'MissingModuleError';
	}
}

/** More than `maxModules` modules would be needed. */
export class TooManyModulesError extends DynamicResolveError {
	constructor(rows, message) {
		super('E_DYN_TOO_MANY_MODULES', message, { rows });
		this.name = 'TooManyModulesError';
	}
}

/** One module is larger than the per-module window limit. */
export class ModuleTooLargeError extends DynamicResolveError {
	constructor(row, message) {
		super('E_DYN_MODULE_TOO_LARGE', message, { guestPath: row.guestPath, soname: row.soname, sizeBytes: row.sizeBytes, limitBytes: row.limitBytes });
		this.name = 'ModuleTooLargeError';
	}
}

/** The closure's total module bytes do not fit the memory the images share. */
export class ClosureTooLargeError extends DynamicResolveError {
	constructor(totalBytes, message) {
		super('E_DYN_CLOSURE_TOO_LARGE', message, { totalBytes, limitBytes: CLOSURE_BYTES_LIMIT });
		this.name = 'ClosureTooLargeError';
	}
}

/** A glibc loader / glibc libc is in the plan and `allowGlibc` is false. */
export class GlibcRefusedError extends DynamicResolveError {
	constructor(row, message) {
		super('E_DYN_GLIBC', message, { guestPath: row.guestPath, soname: row.soname, kind: row.kind });
		this.name = 'GlibcRefusedError';
	}
}

/* ---------- small helpers ---------- */

function toBuffer(value) {
	if (value == null) return null;
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	return null;
}

function u64(buf, off, what) {
	const v = buf.readBigUInt64LE(off);
	if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new ElfFormatError(`${what} at file offset 0x${off.toString(16)} is too large to address (${v})`);
	}
	return Number(v);
}

function i64(buf, off) {
	return Number(buf.readBigInt64LE(off));
}

function hex(value) {
	return '0x' + Number(value).toString(16);
}

function basename(guestPath) {
	const at = guestPath.lastIndexOf('/');
	return at < 0 ? guestPath : guestPath.slice(at + 1);
}

function dirname(guestPath) {
	const at = guestPath.lastIndexOf('/');
	if (at <= 0) return '/';
	return guestPath.slice(0, at);
}

function joinGuest(dir, name) {
	const base = dir === '/' ? '' : dir.replace(/\/+$/, '');
	return base + '/' + name;
}

function normalizeDir(dir) {
	if (typeof dir !== 'string' || !dir.startsWith('/')) return null;
	return resolveGuestPath(dir);
}

/** Resolve `.` / `..` / duplicate slashes in a guest path (an image path is
 * never resolved on the host).  Used for exePath, search dirs and the
 * $ORIGIN-expanded RUNPATH dirs, which really can contain `..`. */
function resolveGuestPath(guestPath) {
	const parts = [];
	for (const part of guestPath.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return '/' + parts.join('/');
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolve a guest path to the one file it names.  `fsLike.realpath()` wins
 * when the adapter has it (a real rootfs, or an image manifest that knows its
 * kind:'symlink' entries); otherwise the chain is resolved component by
 * component with `fsLike.readlink()`; otherwise the path is already the
 * identity.  Never touches the host filesystem.
 */
function realPathOf(fsLike, guestPath) {
	const normalized = resolveGuestPath(guestPath);
	if (typeof fsLike.realpath === 'function') {
		try {
			const resolved = fsLike.realpath(normalized);
			if (typeof resolved === 'string' && resolved.startsWith('/')) return resolveGuestPath(resolved);
		} catch {
			/* fall through to readlink / path identity */
		}
	}
	if (typeof fsLike.readlink === 'function') {
		try {
			return realpathViaReadlink(fsLike, normalized);
		} catch {
			/* a symlink loop or an unreadable component: keep the path */
		}
	}
	return normalized;
}

/** Component-wise symlink resolution using only readlink(); `..` and absolute
 * targets are handled in guest space.  Throws on a loop (ELOOP). */
function realpathViaReadlink(fsLike, guestPath) {
	const pending = resolveGuestPath(guestPath).split('/').filter((part) => part.length > 0);
	const out = [];
	let hops = 0;
	while (pending.length > 0) {
		const part = pending.shift();
		if (part === '.') continue;
		if (part === '..') {
			out.pop();
			continue;
		}
		const candidate = '/' + [...out, part].join('/');
		let target = null;
		try {
			target = fsLike.readlink(candidate);
		} catch {
			target = null;
		}
		if (typeof target === 'string' && target.length > 0) {
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) {
				throw new Error(`ELOOP: more than ${MAX_SYMLINK_HOPS} symbolic links while resolving ${guestPath}`);
			}
			const targetParts = target.split('/').filter((p) => p.length > 0);
			if (target.startsWith('/')) out.length = 0;
			pending.unshift(...targetParts);
			continue;
		}
		out.push(part);
	}
	return '/' + out.join('/');
}

function uniqueDirs(list) {
	const out = [];
	const seen = new Set();
	for (const raw of list) {
		const dir = normalizeDir(raw);
		if (!dir || seen.has(dir)) continue;
		seen.add(dir);
		out.push(dir);
	}
	return out;
}

function splitSearchPath(value) {
	return String(value).split(':').filter((part) => part.length > 0);
}

/** The `libc` of `libfoo.so.1` / `libc.musl-x86_64.so.1`; used only to NAME a
 * near-miss in a missing-DT_NEEDED diagnosis, never to accept one. */
function libFamily(name) {
	const dot = name.indexOf('.');
	return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes)) return String(bytes);
	if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
	if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB';
	return bytes + ' B';
}

function formatLimitBytes(bytes) {
	const mib = bytes / (1024 * 1024);
	return Number.isInteger(mib) ? mib + ' MiB' : formatBytes(bytes);
}

/* ---------- ELF64 reader ---------- */

/**
 * Parse one ELF64 x86-64 image.
 *
 * @param {Buffer|Uint8Array} buffer  the whole file
 * @returns {{
 *   kind: 'exe'|'dso', machine: number, machineName: string, type: number,
 *   entry: number, interp: string|null, needed: string[], soname: string|null,
 *   isPie: boolean, isStripped: boolean, rpath: string[], runpath: string[],
 *   hasTls: boolean, hasRelro: boolean, hasInitArray: boolean,
 *   flags1: number|null, sizeBytes: number,
 * }}
 *   kind is 'exe' for ET_EXEC and for a PT_INTERP-bearing ET_DYN (a PIE
 *   executable), 'dso' for a plain ET_DYN shared object.  `isPie` is that
 *   PT_INTERP-bearing ET_DYN.  `isStripped` is true when there is no
 *   SHT_SYMTAB and no SHT_DYNSYM section (a section table that is absent or
 *   out of bounds counts as stripped — conservative for the lifter, which
 *   then synthesises the entry from the code).
 * @throws {ElfFormatError} for a non-ELF, a non-ELF64, big-endian, non-x86-64,
 *   ET_REL, a truncated header/program table, an interp/dynamic segment past
 *   EOF, or an unreadable dynamic string table.
 */
export function readElfInfo(buffer) {
	const buf = toBuffer(buffer);
	if (!buf) {
		throw new ElfFormatError(`expected the ELF image as a Buffer or Uint8Array, got ${buffer === null ? 'null' : typeof buffer}`);
	}
	if (buf.length < EI_NIDENT) {
		throw new ElfFormatError(`not an ELF file: only ${buf.length} byte(s), need at least an ${EI_NIDENT}-byte e_ident`);
	}
	const magic = [0x7f, 0x45, 0x4c, 0x46];
	for (let i = 0; i < magic.length; i += 1) {
		if (buf[i] !== magic[i]) {
			throw new ElfFormatError(`not an ELF file: magic ${[...buf.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')} (expected 7f 45 4c 46)`);
		}
	}
	if (buf.length < EHDR64_SIZE) {
		throw new ElfFormatError(`truncated ELF: ${buf.length} byte(s), an ELF64 header is ${EHDR64_SIZE}`);
	}
	const elfClass = buf[4];
	if (elfClass !== 2) {
		throw new ElfFormatError(`unsupported ELF class ${elfClass} (${elfClass === 1 ? 'ELF32' : 'unknown'}): only ELF64 (class 2) x86-64 images can be lifted`);
	}
	const elfData = buf[5];
	if (elfData !== 1) {
		throw new ElfFormatError(`unsupported ELF data encoding ${elfData} (${elfData === 2 ? 'big-endian' : 'unknown'}): only little-endian (ELFDATA2LSB=1) images can be lifted`);
	}
	const identVersion = buf[6];
	if (identVersion !== 1) {
		throw new ElfFormatError(`unsupported ELF ident version ${identVersion}: only EV_CURRENT (1) is valid`);
	}
	const machine = buf.readUInt16LE(18);
	if (machine !== EM_X86_64) {
		throw new ElfFormatError(`unsupported ELF machine ${machine}: only x86-64 (EM_X86_64=${EM_X86_64}) can be lifted`);
	}
	const type = buf.readUInt16LE(16);
	if (type !== ET_EXEC && type !== ET_DYN) {
		const label = type === 1 ? 'relocatable object' : `type ${type}`;
		throw new ElfFormatError(`unsupported ELF type ${type} (${label}): only ET_EXEC (${ET_EXEC}) and ET_DYN (${ET_DYN}) are liftable`);
	}
	const entry = u64(buf, 24, 'e_entry');
	const phoff = u64(buf, 32, 'e_phoff');
	const shoff = u64(buf, 40, 'e_shoff');
	const phentsize = buf.readUInt16LE(54);
	const phnum = buf.readUInt16LE(56);
	const shentsize = buf.readUInt16LE(58);
	const shnum = buf.readUInt16LE(60);

	if (phnum === 0) {
		throw new ElfFormatError('ELF has no program headers (a stripped-of-PHDR or corrupt image): an executable or DSO must carry PT_LOAD/PT_DYNAMIC');
	}
	if (phentsize !== PHDR64_SIZE) {
		throw new ElfFormatError(`unsupported program header size ${phentsize}: ELF64 uses ${PHDR64_SIZE}`);
	}
	if (phnum > 1024) {
		throw new ElfFormatError(`absurd program header count ${phnum}`);
	}
	if (phoff + phnum * PHDR64_SIZE > buf.length) {
		throw new ElfFormatError(`truncated ELF: program header table ends at ${phoff + phnum * PHDR64_SIZE} but the file is ${buf.length} bytes`);
	}

	const phdrs = [];
	for (let i = 0; i < phnum; i += 1) {
		const at = phoff + i * PHDR64_SIZE;
		const ph = {
			type: buf.readUInt32LE(at),
			flags: buf.readUInt32LE(at + 4),
			offset: u64(buf, at + 8, `p_offset of phdr ${i}`),
			vaddr: u64(buf, at + 16, `p_vaddr of phdr ${i}`),
			filesz: u64(buf, at + 32, `p_filesz of phdr ${i}`),
			memsz: u64(buf, at + 40, `p_memsz of phdr ${i}`),
		};
		phdrs.push(ph);
	}

	const interpSeg = phdrs.find((p) => p.type === PT_INTERP) || null;
	const dynSeg = phdrs.find((p) => p.type === PT_DYNAMIC) || null;
	const hasTls = phdrs.some((p) => p.type === PT_TLS);
	const hasRelro = phdrs.some((p) => p.type === PT_GNU_RELRO);

	let interp = null;
	if (interpSeg) {
		if (interpSeg.filesz === 0) throw new ElfFormatError('PT_INTERP is empty');
		if (interpSeg.offset + interpSeg.filesz > buf.length) {
			throw new ElfFormatError(`truncated ELF: PT_INTERP at ${hex(interpSeg.offset)}+${interpSeg.filesz} runs past the ${buf.length}-byte file`);
		}
		let end = buf.indexOf(0, interpSeg.offset);
		if (end < 0 || end > interpSeg.offset + interpSeg.filesz) end = interpSeg.offset + interpSeg.filesz;
		interp = buf.toString('latin1', interpSeg.offset, end);
		if (interp.length === 0) throw new ElfFormatError('PT_INTERP names an empty interpreter path');
	}

	let needed = [];
	let soname = null;
	let rpath = [];
	let runpath = [];
	let hasInitArray = false;
	let flags1 = null;
	if (dynSeg) {
		if (dynSeg.offset + dynSeg.filesz > buf.length) {
			throw new ElfFormatError(`truncated ELF: PT_DYNAMIC at ${hex(dynSeg.offset)}+${dynSeg.filesz} runs past the ${buf.length}-byte file`);
		}
		const count = Math.floor(dynSeg.filesz / DYN64_SIZE);
		if (count > MAX_DYN_ENTRIES) throw new ElfFormatError(`absurd .dynamic entry count ${count}`);
		const tags = [];
		for (let i = 0; i < count; i += 1) {
			const at = dynSeg.offset + i * DYN64_SIZE;
			const tag = i64(buf, at);
			const val = u64(buf, at + 8, '.dynamic d_val');
			if (tag === DT_NULL) break;
			tags.push({ tag, val });
		}
		let strtabVaddr = null;
		let strsz = null;
		for (const t of tags) {
			if (t.tag === DT_STRTAB && strtabVaddr === null) strtabVaddr = t.val;
			else if (t.tag === DT_STRSZ && strsz === null) strsz = t.val;
		}
		let strtabOff = null;
		if (strtabVaddr !== null) {
			/* A vaddr mapped by a PT_LOAD is the normal case.  A hand-written
			 * ELF without PT_LOAD may give DT_STRTAB as a plain file offset;
			 * accept that so the parser stays usable on synthetic images. */
			const mapped = vaddrToOffset(phdrs, strtabVaddr);
			if (mapped !== null) strtabOff = mapped;
			else if (strsz !== null && strtabVaddr + strsz <= buf.length) strtabOff = strtabVaddr;
		}
		const strLimit = strtabOff === null ? 0 : (strsz !== null ? strtabOff + strsz : buf.length);

		/** Read a NUL-terminated string at `off` inside the dynamic string table. */
		const readStr = (off, what) => {
			if (strtabOff === null) {
				throw new ElfFormatError(`${what} cannot be read: the ELF has no usable DT_STRTAB/DT_STRSZ (got strtab ${strtabVaddr === null ? 'missing' : hex(strtabVaddr)})`);
			}
			const start = strtabOff + off;
			if (start >= buf.length || start >= strLimit) {
				throw new ElfFormatError(`${what} string offset ${off} is outside the dynamic string table (DT_STRSZ ${strsz === null ? 'missing' : strsz})`);
			}
			const end = buf.indexOf(0, start);
			if (end < 0 || end >= Math.min(strLimit, buf.length)) {
				throw new ElfFormatError(`${what} string at string-table offset ${off} is not NUL-terminated inside the string table`);
			}
			return buf.toString('latin1', start, end);
		};

		for (const t of tags) {
			if (t.tag === DT_NEEDED) needed.push(readStr(t.val, 'DT_NEEDED'));
			else if (t.tag === DT_SONAME && soname === null) soname = readStr(t.val, 'DT_SONAME');
			else if (t.tag === DT_RPATH) rpath = splitSearchPath(readStr(t.val, 'DT_RPATH'));
			else if (t.tag === DT_RUNPATH) runpath = splitSearchPath(readStr(t.val, 'DT_RUNPATH'));
			else if (t.tag === DT_INIT_ARRAY || t.tag === DT_PREINIT_ARRAY) hasInitArray = true;
			else if (t.tag === DT_FLAGS_1) flags1 = t.val;
		}
	}

	const isStripped = scanStripped(buf, shoff, shnum, shentsize);
	const isPie = type === ET_DYN && interp !== null;

	return {
		kind: type === ET_EXEC ? 'exe' : (interp !== null ? 'exe' : 'dso'),
		machine,
		machineName: 'x86-64',
		type,
		entry,
		interp,
		needed,
		soname,
		isPie,
		isStripped,
		rpath,
		runpath,
		hasTls,
		hasRelro,
		hasInitArray,
		flags1,
		sizeBytes: buf.length,
	};
}

/* A hand-built ELF may give DT_STRTAB as a plain file offset; that is legal
 * enough to parse, so it is not an error (see the DT_STRTAB branch above). */

function vaddrToOffset(phdrs, vaddr) {
	for (const p of phdrs) {
		if (p.type !== PT_LOAD) continue;
		if (vaddr >= p.vaddr && vaddr < p.vaddr + p.filesz) return p.offset + (vaddr - p.vaddr);
	}
	return null;
}

function scanStripped(buf, shoff, shnum, shentsize) {
	if (!shoff || !shnum || shentsize < SHDR64_SIZE) return true;
	if (shoff + shnum * shentsize > buf.length) return true;
	for (let i = 0; i < shnum; i += 1) {
		const type = buf.readUInt32LE(shoff + i * shentsize + 4);
		if (type === SHT_SYMTAB || type === SHT_DYNSYM) return false;
	}
	return true;
}

/* ---------- rootfs index ---------- */

/** Is this the first four bytes of an ELF image?  Cheap gate before parsing. */
function looksElf(buf) {
	return buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
}

function readGuestFile(fsLike, guestPath) {
	let value;
	try {
		value = fsLike.readFile(guestPath);
	} catch {
		return null;
	}
	return toBuffer(value);
}

/** Read the dirs listed in /etc/ld-musl-x86_64.path (one per line, blank and
 * '#' lines skipped).  A missing file is simply no extra dirs. */
function readMuslPathDirs(fsLike) {
	const dirs = [];
	for (const file of MUSL_PATH_FILES) {
		const buf = readGuestFile(fsLike, file);
		if (!buf) continue;
		for (const raw of buf.toString('latin1').split('\n')) {
			const line = raw.trim();
			if (!line || line.startsWith('#')) continue;
			const dir = normalizeDir(line);
			if (dir) dirs.push(dir);
		}
	}
	return dirs;
}

/**
 * Index every ELF under the library search dirs of `fsLike`.
 *
 * @param {{readFile: Function, listDir: Function, exists?: Function,
 *          readlink?: Function, realpath?: Function}} fsLike
 *   synchronous guest-rooted filesystem: `readFile(path)` returns a Buffer /
 *   Uint8Array (throws or returns null for a directory / missing path),
 *   `listDir(path)` returns child names (throws or returns null for a file /
 *   missing path), `readlink(path)` returns a symlink's target (throws for a
 *   regular file) and `realpath(path)` returns the resolved guest path.  The
 *   last two are optional: with neither, module identity is the path itself.
 * @param {{dirs?: string[]}} [options]  override the search dirs; the dirs of
 *   /etc/ld-musl-x86_64.path are always appended when the file exists.
 * @returns {{
 *   bySoname: Map<string, string>, byPath: Map<string, object>,
 *   dirs: string[], pathFileDirs: string[], symlinks: Map<string, string>,
 *   conflicts: object[], unreadable: object[], scanned: number,
 *   truncated: boolean,
 * }}
 *   `bySoname` maps DT_SONAME -> guest path (the canonical file name wins over
 *   a loader alias, else the first in walk order), `byPath` maps guest path ->
 *   readElfInfo() result plus `.path` (a symlink is indexed under its path and
 *   under its resolved path), `symlinks` maps guest path -> raw link target.
 */
export function indexRootfs(fsLike, options = {}) {
	if (!fsLike || typeof fsLike.readFile !== 'function' || typeof fsLike.listDir !== 'function') {
		throw new TypeError('indexRootfs(fsLike) needs { readFile(path), listDir(path) } (optional readlink/realpath decide symlink identity)');
	}
	const pathFileDirs = readMuslPathDirs(fsLike);
	const dirs = uniqueDirs([...(options.dirs ?? DEFAULT_LIB_DIRS), ...pathFileDirs]);
	const bySoname = new Map();
	const byPath = new Map();
	const symlinks = new Map();
	const conflicts = [];
	const unreadable = [];
	const visited = new Set();
	const queue = dirs.map((dir) => ({ dir, depth: 0 }));
	let scanned = 0;
	let truncated = false;

	while (queue.length > 0) {
		const { dir, depth } = queue.shift();
		/* A symlinked library directory (/lib64 -> /usr/lib64) must be walked
		 * once, and a symlink loop must not spin. */
		const dirKey = realPathOf(fsLike, dir);
		if (visited.has(dirKey) || depth > MAX_WALK_DEPTH) continue;
		visited.add(dirKey);
		let names = null;
		try {
			names = fsLike.listDir(dir);
		} catch {
			names = null; // missing dir, or a file that readFile already covered
		}
		if (!names) continue;
		if (!Array.isArray(names)) {
			throw new TypeError(`fsLike.listDir(${JSON.stringify(dir)}) must return an array of names (got ${typeof names})`);
		}
		const sorted = [...names].sort();
		for (const name of sorted) {
			if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/')) continue;
			const child = joinGuest(dir, name);
			let linkTarget = null;
			if (typeof fsLike.readlink === 'function') {
				try {
					linkTarget = fsLike.readlink(child);
				} catch {
					linkTarget = null;
				}
			}
			const isLink = typeof linkTarget === 'string' && linkTarget.length > 0;
			if (isLink) symlinks.set(child, linkTarget);
			const realChild = isLink ? realPathOf(fsLike, child) : child;
			/* readFile follows symlinks on a real rootfs; a manifest-backed
			 * adapter has no bytes for a symlink entry, so read the target. */
			let buf = readGuestFile(fsLike, child);
			if (!buf && realChild !== child) buf = readGuestFile(fsLike, realChild);
			if (!buf) {
				queue.push({ dir: child, depth: depth + 1 });
				if (realChild !== child) queue.push({ dir: realChild, depth: depth + 1 });
				continue;
			}
			if (scanned >= MAX_INDEX_FILES) {
				truncated = true;
				break;
			}
			scanned += 1;
			if (!looksElf(buf)) continue;
			let info;
			try {
				info = readElfInfo(buf);
			} catch (err) {
				unreadable.push({ path: child, reason: err instanceof Error ? err.message : String(err) });
				continue;
			}
			info.path = child;
			byPath.set(child, info);
			if (realChild !== child && !byPath.has(realChild)) byPath.set(realChild, { ...info, path: realChild });
			if (!info.soname) continue;
			const kept = bySoname.get(info.soname);
			if (kept === undefined) {
				bySoname.set(info.soname, child);
				continue;
			}
			if (kept === child) continue;
			/* Two files declare the same SONAME (alpine's
			 * /lib/ld-musl-x86_64.so.1 and /lib/libc.musl-x86_64.so.1 both say
			 * libc.musl-x86_64.so.1).  The one whose *file name* is the SONAME
			 * is the library; the other is a loader alias.  Still never match a
			 * DT_NEEDED by file name — this only picks the canonical provider
			 * among files that already declare that SONAME. */
			const keptCanonical = basename(kept) === info.soname;
			const childCanonical = basename(child) === info.soname;
			if (!keptCanonical && childCanonical) {
				bySoname.set(info.soname, child);
				conflicts.push({ soname: info.soname, kept: child, ignored: kept, reason: 'canonical-file-name' });
			} else {
				conflicts.push({ soname: info.soname, kept, ignored: child, reason: keptCanonical ? 'first-in-search-order' : 'canonical-file-name' });
			}
		}
		if (truncated) break;
	}

	return { bySoname, byPath, dirs, pathFileDirs, symlinks, conflicts, unreadable, scanned, truncated };
}

/* ---------- module plan ---------- */

/**
 * Build the deterministic module plan for `exePath`.
 *
 * Module order is fixed: [0] the main program, [1] its interpreter (when it
 * has one), then every DT_NEEDED depth-first in the order the ELF lists them.
 * Rows are deduplicated by the *real* path (symlinks resolved), so the alpine
 * `ld-musl-x86_64.so.1 -> libc.musl-x86_64.so.1` pair is ONE module with
 * `roles: ['interp','needed']`; reaching a row again keeps its position and
 * appends the role.  Cycles therefore terminate on the already-seen real path.
 *
 * @param {{readFile: Function, listDir: Function,
 *          readlink?: Function, realpath?: Function}} fsLike
 * @param {string} exePath  absolute guest path of the main program, e.g. /bin/busybox
 * @param {{
 *   maxModules?: number,       // default 64 (counts deduplicated modules)
 *   maxModuleBytes?: number,   // default 256 MiB (one image span)
 *   maxClosureBytes?: number,  // default 2 GiB (the sum of all module bytes)
 *   extraLibDirs?: string[],   // LD_LIBRARY_PATH-style, searched before /lib ...
 *   allowGlibc?: boolean,      // default false: refuse ld-linux / libc.so.6
 * }} [options]
 * @returns {{
 *   ok: boolean, exePath: string, interp: string|null, interpGuestPath: string|null,
 *   modules: Array<{role:'exe'|'interp'|'needed', roles:string[],
 *                   guestPath:string, paths:string[], soname:string|null,
 *                   needed:string[], sizeBytes:number}>,
 *   missing: Array<{from:string, soname:string, nameMatch:string|null}>,
 *   overLimit: Array<object>, glibc: Array<object>, notes: string[],
 *   errors: DynamicResolveError[],
 *   limits: {maxModules:number, maxModuleBytes:number, maxClosureBytes:number},
 *   searchedDirs: string[],
 * }}
 *   `guestPath` is the canonical (symlink-free) file, `paths[0]` is that same
 *   path and the rest are the aliases that reached it; `role` is `roles[0]`.
 *   `modules` is EMPTY whenever `ok` is false: the diagnosis is complete
 *   (missing / overLimit / glibc / notes / errors) but there is no partial
 *   plan to lift.  For a missing interpreter the `soname` field of the row
 *   holds the PT_INTERP path.
 * @throws {ExeNotFoundError} when the main program is not readable
 * @throws {ElfFormatError} when the main program is not a usable ELF
 */
export function resolveDynamicModules(fsLike, exePath, options = {}) {
	if (!fsLike || typeof fsLike.readFile !== 'function' || typeof fsLike.listDir !== 'function') {
		throw new TypeError('resolveDynamicModules(fsLike) needs { readFile(path), listDir(path) } (optional readlink/realpath decide symlink identity)');
	}
	const normalizedExe = normalizeDir(exePath);
	if (!normalizedExe) throw new TypeError(`exePath must be an absolute guest path, got ${JSON.stringify(exePath)}`);

	const maxModules = Number.isInteger(options.maxModules) && options.maxModules > 0 ? options.maxModules : MODULE_LIMIT;
	const maxModuleBytes = Number.isFinite(options.maxModuleBytes) && options.maxModuleBytes > 0 ? options.maxModuleBytes : MODULE_BYTES_LIMIT;
	const maxClosureBytes = Number.isFinite(options.maxClosureBytes) && options.maxClosureBytes > 0 ? options.maxClosureBytes : CLOSURE_BYTES_LIMIT;
	const allowGlibc = options.allowGlibc === true;
	const extraLibDirs = uniqueDirs(options.extraLibDirs ?? []);
	const hasRealpath = typeof fsLike.realpath === 'function';
	const hasReadlink = typeof fsLike.readlink === 'function';
	const index = indexRootfs(fsLike, { dirs: [...extraLibDirs, ...DEFAULT_LIB_DIRS] });

	const exeReal = realPathOf(fsLike, normalizedExe);
	let exeBuf = readGuestFile(fsLike, normalizedExe);
	if (!exeBuf && exeReal !== normalizedExe) exeBuf = readGuestFile(fsLike, exeReal);
	if (!exeBuf) {
		throw new ExeNotFoundError(`main program is not readable from the rootfs: ${normalizedExe}`, { guestPath: normalizedExe });
	}
	let exeInfo;
	try {
		exeInfo = readElfInfo(exeBuf);
	} catch (err) {
		if (err instanceof ElfFormatError) throw new ElfFormatError(`main program ${normalizedExe}: ${err.message}`);
		throw err;
	}

	const modules = [];
	const byGuest = new Map();
	const buffers = new Map();
	const missing = [];
	const overLimit = [];
	const glibc = [];
	const notes = [];
	const errors = [];

	/* Module identity is the real path; say which capability decided it. */
	if (!hasRealpath) {
		notes.push(hasReadlink
			? 'fsLike has no realpath(); symlinks are resolved with readlink(), so an aliased loader still folds into one module'
			: 'fsLike has no realpath()/readlink(): module identity is the guest path, so a symlinked interpreter/libc stays a separate module (e.g. /lib/ld-musl-x86_64.so.1 and /lib/libc.musl-x86_64.so.1 are counted twice)');
	}

	/* A refused plan must not silently omit the reason it refused. */
	const unreadableNoteCount = Math.min(index.unreadable.length, 5);
	for (let i = 0; i < unreadableNoteCount; i += 1) {
		const row = index.unreadable[i];
		notes.push(`ignored unreadable ELF ${row.path}: ${row.reason}`);
	}
	if (index.unreadable.length > unreadableNoteCount) {
		notes.push(`ignored ${index.unreadable.length - unreadableNoteCount} more unreadable ELF file(s) under ${index.dirs.join(', ')}`);
	}
	if (index.conflicts.length > 0) {
		const row = index.conflicts[0];
		notes.push(`SONAME ${row.soname} is declared by both ${row.kept} and ${row.ignored}; using ${row.kept} (${row.reason}); the others stay indexed in byPath`);
	}

	/** Is this module a glibc loader / glibc libc?  Returns null or a row. */
	function classifyGlibc(info, buf, guestPath, role) {
		const base = basename(guestPath);
		const sonameName = info.soname ?? '';
		if (role === 'interp' && /^ld-linux.*\.so\.\d+$/.test(base)) {
			return { kind: 'interp', reason: `glibc interpreter ${guestPath}` };
		}
		const libcish = base.startsWith('libc') || sonameName.startsWith('libc');
		if (!libcish) return null;
		if (base === 'libc.so.6' || sonameName === 'libc.so.6') {
			return { kind: 'libc', reason: `glibc libc ${guestPath} (SONAME ${sonameName || 'none'})` };
		}
		if (buf.includes('GLIBC_2')) {
			return { kind: 'libc', reason: `${guestPath} carries GLIBC_ version symbols, so it is a glibc libc` };
		}
		return null;
	}

	/** Add `role` to the row whose real path is `guestPath`, creating the row at
	 * the next position when it is new.  Returns { module, added }. */
	function addModule(role, guestPath, info, buf, requestedPath) {
		if (byGuest.has(guestPath)) {
			const existing = byGuest.get(guestPath);
			if (existing) {
				if (!existing.roles.includes(role)) existing.roles.push(role);
				if (requestedPath && requestedPath !== guestPath && !existing.paths.includes(requestedPath)) {
					existing.paths.push(requestedPath);
				}
			}
			return { module: existing ?? null, added: false };
		}
		if (modules.length >= maxModules) {
			/* Mark the path seen so one over-limit file is one row. */
			byGuest.set(guestPath, null);
			overLimit.push({ guestPath, soname: info.soname ?? null, role, reason: 'too-many-modules', index: modules.length });
			return { module: null, added: false };
		}
		const module = {
			role,
			roles: [role],
			guestPath,
			paths: requestedPath && requestedPath !== guestPath ? [guestPath, requestedPath] : [guestPath],
			soname: info.soname ?? null,
			needed: [...info.needed],
			sizeBytes: buf.length,
		};
		modules.push(module);
		byGuest.set(guestPath, module);
		buffers.set(guestPath, buf);
		if (buf.length > maxModuleBytes) {
			overLimit.push({
				guestPath,
				soname: info.soname ?? null,
				role,
				reason: 'module-too-large',
				sizeBytes: buf.length,
				limitBytes: maxModuleBytes,
			});
		}
		const g = classifyGlibc(info, buf, guestPath, role);
		if (g) glibc.push({ ...g, guestPath, soname: info.soname ?? null, role });
		return { module, added: true };
	}

	/** Read + parse one guest path, resolving symlinks for module identity. */
	function readAt(candidate) {
		const guestPath = realPathOf(fsLike, candidate);
		let buf = readGuestFile(fsLike, candidate);
		if (!buf && guestPath !== candidate) buf = readGuestFile(fsLike, guestPath);
		if (!buf) return null;
		let info;
		try {
			info = readElfInfo(buf);
		} catch (err) {
			notes.push(`ignored unreadable ELF ${candidate}: ${err instanceof Error ? err.message : String(err)}`);
			return null;
		}
		return { guestPath, requested: candidate, info, buf };
	}

	/* The main program is module 0: the lifter wants it first, whatever the
	 * interpreter order is. */
	addModule('exe', exeReal, exeInfo, exeBuf, normalizedExe);

	/* Then the interpreter: the loader the kernel would hand control to. */
	let interpGuestPath = null;
	let interpHit = null;
	let interpAdded = false;
	if (exeInfo.interp) {
		interpHit = readAt(exeInfo.interp);
		if (!interpHit) {
			/* A rootfs adapter may present the loader under a library dir; a
			 * basename hit is worth a note, never a silent substitution. */
			const wanted = basename(exeInfo.interp);
			for (const [candidate] of index.byPath) {
				if (basename(candidate) !== wanted) continue;
				const hit = readAt(candidate);
				if (!hit) continue;
				interpHit = hit;
				notes.push(`PT_INTERP ${exeInfo.interp} is absent; using ${hit.guestPath} because it has the same file name`);
				break;
			}
		}
		if (!interpHit) {
			missing.push({ from: normalizedExe, soname: exeInfo.interp, nameMatch: null });
			notes.push(`PT_INTERP ${exeInfo.interp} from ${normalizedExe}: no such file in the rootfs`);
		} else {
			interpGuestPath = interpHit.guestPath;
			interpAdded = addModule('interp', interpHit.guestPath, interpHit.info, interpHit.buf, interpHit.requested).module !== null;
		}
	}

	/* Resolve one DT_NEEDED for `fromPath`.  Search order is the loader's:
	 * the referrer's DT_RUNPATH (or DT_RPATH) dirs with $ORIGIN expanded, then
	 * the global SONAME index.  An explicit runpath dir is opened by file name
	 * (that is what ld.so does); the global index is matched by SONAME only. */
	function findNameCandidate(name) {
		for (const [guestPath] of index.byPath) {
			if (basename(guestPath) === name) return guestPath;
		}
		const family = libFamily(name);
		for (const [guestPath, info] of index.byPath) {
			if (libFamily(basename(guestPath)) === family) return guestPath;
			if (info.soname && libFamily(info.soname) === family) return guestPath;
		}
		return null;
	}

	function lookupNeeded(fromPath, fromInfo, name) {
		const origin = dirname(fromPath);
		const dirs = [];
		for (const raw of [...fromInfo.runpath, ...fromInfo.rpath]) {
			const expanded = raw.split('${ORIGIN}').join(origin).split('$ORIGIN').join(origin);
			const dir = normalizeDir(expanded);
			if (dir && !dirs.includes(dir)) dirs.push(dir);
		}
		for (const dir of dirs) {
			const candidate = joinGuest(dir, name);
			const hit = readAt(candidate);
			if (!hit) continue;
			if (hit.info.soname && hit.info.soname !== name) {
				notes.push(`DT_NEEDED ${name} from ${fromPath} opened ${candidate} by file name through RUNPATH/RPATH, but its SONAME is ${hit.info.soname}`);
			}
			return hit;
		}
		const resolved = index.bySoname.get(name);
		if (resolved) {
			const hit = readAt(resolved);
			if (hit) return hit;
		}
		return null;
	}

	function resolveNeeded(fromPath, fromInfo) {
		for (const name of fromInfo.needed) {
			const hit = lookupNeeded(fromPath, fromInfo, name);
			if (!hit) {
				const nameMatch = findNameCandidate(name);
				missing.push({ from: fromPath, soname: name, nameMatch });
				if (nameMatch) {
					const info = index.byPath.get(nameMatch);
					const actual = info && info.soname ? info.soname : '(no SONAME)';
					notes.push(`DT_NEEDED ${name} from ${fromPath}: ${nameMatch} looks like it by file name, but its SONAME is ${actual} — DT_NEEDED is matched by SONAME, never by file name`);
				} else {
					const available = [...index.bySoname.keys()].slice(0, 12);
					notes.push(`DT_NEEDED ${name} from ${fromPath}: no file under ${index.dirs.join(', ')} declares that SONAME` +
						(available.length ? ` (available: ${available.join(', ')})` : ' (the index is empty)'));
				}
				continue;
			}
			const added = addModule('needed', hit.guestPath, hit.info, hit.buf, hit.requested).added;
			if (added) resolveNeeded(hit.guestPath, hit.info);
		}
	}

	if (modules.length > 0) resolveNeeded(normalizedExe, exeInfo);
	/* The interpreter's own DT_NEEDED is part of the closure; dedupe by real
	 * path makes this a no-op for anything already reached from the main
	 * program. */
	if (interpAdded && interpHit) resolveNeeded(interpHit.guestPath, interpHit.info);

	/* One file reached under several names is one module; say which names so
	 * the lifter knows the import list must carry them all. */
	for (let i = 0; i < modules.length; i += 1) {
		const module = modules[i];
		if (module.paths.length > 1) {
			notes.push(`module ${i} (${module.guestPath}) is one file reached as ${module.paths.slice(1).join(', ')}; roles: ${module.roles.join(', ')}`);
		}
	}

	/* Byte-identical modules are still legal when the rootfs carries two real
	 * copies (an export instead of a symlink); the lifter wants to know it is
	 * not paying twice. */
	for (let i = 0; i < modules.length; i += 1) {
		for (let j = i + 1; j < modules.length; j += 1) {
			const a = buffers.get(modules[i].guestPath);
			const b = buffers.get(modules[j].guestPath);
			if (!a || !b || a.length !== b.length) continue;
			if (Buffer.compare(a, b) === 0) {
				notes.push(`modules ${i} (${modules[i].guestPath}) and ${j} (${modules[j].guestPath}) are byte-identical; the lifter can share their image`);
			}
		}
	}

	/* The sum check: no per-module bound can see a closure of 64 x 200 MiB.
	 * It is reported as one overLimit row plus one typed error so a caller that
	 * renders overLimit still shows it. */
	const closureBytes = modules.reduce((n, m) => n + m.sizeBytes, 0);
	if (closureBytes > maxClosureBytes) {
		overLimit.push({
			guestPath: normalizedExe,
			soname: null,
			role: 'closure',
			reason: 'closure-too-large',
			sizeBytes: closureBytes,
			limitBytes: maxClosureBytes,
			moduleCount: modules.length,
		});
	}

	/* Diagnostics first, then the typed refusals. */
	for (const row of missing) {
		const hint = row.nameMatch
			? ` (the rootfs has ${row.nameMatch} by name, but DT_NEEDED is matched by SONAME)`
			: '';
		errors.push(new MissingModuleError(row, `missing dependency: DT_NEEDED ${row.soname} of ${row.from} has no provider in the rootfs${hint}`));
	}
	const tooMany = overLimit.filter((row) => row.reason === 'too-many-modules');
	if (tooMany.length > 0) {
		errors.push(new TooManyModulesError(tooMany,
			`too many modules: the plan needs ${modules.length + tooMany.length} modules but the soft-MMU window table holds ${maxModules}`));
	}
	for (const row of overLimit) {
		if (row.reason !== 'module-too-large') continue;
		errors.push(new ModuleTooLargeError(row,
			`module too large: ${row.guestPath} is ${formatBytes(row.sizeBytes)} but one module window is ${formatLimitBytes(row.limitBytes)} (${row.limitBytes} bytes)`));
	}
	for (const row of overLimit) {
		if (row.reason !== 'closure-too-large') continue;
		errors.push(new ClosureTooLargeError(row.sizeBytes,
			`closure too large: ${row.moduleCount} modules hold ${formatBytes(row.sizeBytes)} of image bytes but one wasm32 memory can back ${formatLimitBytes(row.limitBytes)} (${row.limitBytes} bytes); every module image shares it`));
	}
	for (const row of glibc) {
		if (allowGlibc) continue;
		errors.push(new GlibcRefusedError(row,
			`glibc is not liftable: ${row.reason}; pass allowGlibc: true to plan it anyway (the wasm runtime has no glibc loader)`));
	}
	if (allowGlibc && glibc.length > 0) {
		notes.push(`allowGlibc: ${glibc.length} glibc module(s) planned anyway; the wasm runtime has no glibc loader`);
	}

	const ok = errors.length === 0;
	return {
		ok,
		exePath: normalizedExe,
		interp: exeInfo.interp,
		interpGuestPath,
		modules: ok ? modules : [],
		missing,
		overLimit,
		glibc,
		notes,
		errors,
		closureBytes,
		limits: { maxModules, maxModuleBytes, maxClosureBytes },
		searchedDirs: index.dirs,
	};
}

/**
 * Render the human summary lines for a plan (the CLI prints them one per line).
 *
 * @param {object} plan  the object returned by resolveDynamicModules()
 * @returns {string[]}
 * @throws {TypeError} when it was not handed a plan
 */
export function describePlan(plan) {
	if (!plan || typeof plan !== 'object' || typeof plan.ok !== 'boolean') {
		throw new TypeError('describePlan(plan) needs the object returned by resolveDynamicModules()');
	}
	const maxModules = plan.limits?.maxModules ?? MODULE_LIMIT;
	const maxModuleBytes = plan.limits?.maxModuleBytes ?? MODULE_BYTES_LIMIT;
	const maxClosureBytes = plan.limits?.maxClosureBytes ?? CLOSURE_BYTES_LIMIT;
	const lines = [];
	/* Both numbers, always: a reader has to be able to tell a refusal caused by
	 * ONE image from a refusal caused by the SUM, and the second is the bound
	 * that actually limits a large closure now that modules are cheap. */
	const limitLine = 'hard limits: ' + maxModules + ' modules x ' + formatLimitBytes(maxModuleBytes) +
		' per module (one image span), ' + formatLimitBytes(maxClosureBytes) +
		' of module bytes in total (every image shares one wasm32 memory)';

	if (plan.ok) {
		lines.push('dynamic plan: ' + plan.exePath +
			(plan.interp ? '  interp=' + plan.interp : '  interp=(none)'));
		lines.push('modules: ' + plan.modules.length + '/' + maxModules);
		let total = 0;
		for (let i = 0; i < plan.modules.length; i += 1) {
			const m = plan.modules[i];
			total += m.sizeBytes;
			const roles = Array.isArray(m.roles) && m.roles.length > 0 ? m.roles.join('+') : String(m.role);
			const aliases = Array.isArray(m.paths) && m.paths.length > 1 ? '  also=' + m.paths.slice(1).join(',') : '';
			lines.push('  [' + i + '] ' + roles.padEnd(16) + ' ' + m.guestPath.padEnd(32) +
				' soname=' + String(m.soname ?? '-').padEnd(24) + ' ' + formatBytes(m.sizeBytes).padStart(9) + aliases);
		}
		lines.push('  total: ' + formatBytes(total) + ' in ' + plan.modules.length + ' module(s)' +
			(total > maxClosureBytes ? '  OVER ' + formatLimitBytes(maxClosureBytes) : ''));
		lines.push(limitLine);
	} else {
		lines.push('dynamic plan: ' + plan.exePath + '  REFUSED' + (plan.interp ? '  interp=' + plan.interp : ''));
		for (const err of plan.errors) {
			lines.push('  error: ' + err.code + ': ' + err.message);
		}
		lines.push('modules: 0/' + maxModules + ' (a refused plan is a diagnosis, not a lift)');
		if (plan.missing.length > 0) {
			lines.push('missing: ' + plan.missing.map((m) => m.soname + ' (' + m.from + ')').join(', '));
		}
		if (plan.overLimit.length > 0) {
			lines.push('over limit: ' + plan.overLimit.map((m) => m.guestPath + ' [' + m.reason + ']').join(', '));
		}
		if (plan.glibc.length > 0) {
			lines.push('glibc: ' + plan.glibc.map((g) => g.guestPath + ' [' + g.kind + ']').join(', '));
		}
		lines.push(limitLine);
	}
	for (const note of plan.notes ?? []) lines.push('note: ' + note);
	return lines;
}