#!/usr/bin/env node
/*
 * x64-docker-dynamic.test.mjs — hermetic gate for tools/x64-docker-dynamic.mjs
 * (the stage-D2 dependency resolver the dynamic-image pipeline calls).
 *
 * Hermetic by construction: every "ELF" below is synthesized byte by byte in
 * memory (Ehdr + Phdrs for PT_LOAD/PT_INTERP/PT_DYNAMIC/PT_TLS/PT_GNU_RELRO,
 * a .dynamic array with NEEDED/SONAME/RPATH/RUNPATH/STRTAB/STRSZ, a string
 * table and a minimal or absent section table) and every rootfs is a `Map`
 * behind the documented `{ readFile, listDir, exists }` interface.  No docker,
 * no x64lang, no wasm, no network, no files on disk, no child process: one
 * `node` run is the whole gate and it must stay under ~2 s.
 *
 * What it pins:
 *   1. readElfInfo: kind/isPie/soname/needed/rpath/runpath/TLS/RELRO/
 *      INIT_ARRAY/stripped, and a clear ElfFormatError for non-ELF, ELF32,
 *      ET_REL, non-x86-64 and truncated images;
 *   2. indexRootfs: bySoname + byPath, recursive dirs, first-in-order wins
 *      with the loser in conflicts, non-ELF and broken ELFs skipped / listed,
 *      symlinks recorded (path -> target) and indexed under both names,
 *      /etc/ld-musl-x86_64.path dirs appended, explicit dirs honoured;
 *   3. resolveDynamicModules: static exe (interp null, no needed), the
 *      alpine:3.22 /bin/busybox shape as TWO modules (the symlinked loader and
 *      libc.musl-x86_64.so.1 are one file with roles ['interp','needed']),
 *      needs-of-needs order, one module for a NEEDED reached through different
 *      symlinks, an exe that is itself a symlink, the no-realpath()/readlink()
 *      fallback note, SONAME match when the file name differs, the exact
 *      missing row, the zig `libc.so` vs musl SONAME near-miss (never matched
 *      by name), a 33-module closure (more than the old 16), >64 modules, a
 *      >16 MiB module (which is legal now), a module at the 256 MiB span limit,
 *      a closure over the shared-memory budget, a glibc interpreter/libc
 *      refused and allowed with allowGlibc, a NEEDED cycle,
 *      RUNPATH/$ORIGIN/extraLibDirs, and the byte-identical note;
 *   4. describePlan: role lists (interp+needed) with the alias, the total, the
 *      64 modules x 256 MiB / 2048 MiB hard-limit line, and the refused form.
 *
 * Run: node tools/x64-docker-dynamic.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
	CLOSURE_BYTES_LIMIT,
	DEFAULT_LIB_DIRS,
	ET_DYN,
	ET_EXEC,
	ElfFormatError,
	ExeNotFoundError,
	ClosureTooLargeError,
	GlibcRefusedError,
	MissingModuleError,
	ModuleTooLargeError,
	MODULE_BYTES_LIMIT,
	MODULE_LIMIT,
	TooManyModulesError,
	describePlan,
	indexRootfs,
	readElfInfo,
	resolveDynamicModules,
} from './x64-docker-dynamic.mjs';

/* ------------------------------------------------------------------ *
 * In-memory rootfs: the documented fsLike interface, nothing else.
 * `links` is a path -> target map (a relative target resolves against the
 * link's directory, like a real rootfs); readFile/listDir follow them,
 * readlink/realpath answer like the kernel.
 * ------------------------------------------------------------------ */

function makeRootfs(files, links = {}) {
	const nodes = new Map();
	const ensureDir = (dirPath) => {
		if (nodes.has(dirPath)) return;
		nodes.set(dirPath, { kind: 'dir', names: new Set() });
		if (dirPath === '/') return;
		const at = dirPath.lastIndexOf('/');
		const parent = at <= 0 ? '/' : dirPath.slice(0, at);
		ensureDir(parent);
		nodes.get(parent).names.add(dirPath.slice(at + 1));
	};
	const addEntry = (guestPath, node) => {
		const at = guestPath.lastIndexOf('/');
		const parent = at <= 0 ? '/' : guestPath.slice(0, at);
		ensureDir(parent);
		nodes.set(guestPath, node);
		nodes.get(parent).names.add(guestPath.slice(at + 1));
	};
	ensureDir('/');
	for (const [guestPath, value] of Object.entries(files)) {
		addEntry(guestPath, { kind: 'file', bytes: Buffer.isBuffer(value) ? value : Buffer.from(value) });
	}
	for (const [guestPath, target] of Object.entries(links)) {
		addEntry(guestPath, { kind: 'symlink', target });
	}

	/** Component-wise resolution, exactly what realpath(2) would do. */
	const realpath = (guestPath) => {
		const pending = guestPath.split('/').filter((part) => part.length > 0);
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
			const node = nodes.get(candidate);
			if (node && node.kind === 'symlink') {
				hops += 1;
				if (hops > 40) throw new Error(`ELOOP: ${guestPath}`);
				const parts = node.target.split('/').filter((p) => p.length > 0);
				if (node.target.startsWith('/')) out.length = 0;
				pending.unshift(...parts);
				continue;
			}
			out.push(part);
		}
		const resolved = '/' + out.join('/');
		if (!nodes.has(resolved)) throw new Error(`ENOENT: ${guestPath}`);
		return resolved;
	};

	return {
		readFile(guestPath) {
			const node = nodes.get(realpath(guestPath));
			if (!node || node.kind !== 'file') throw new Error(`EISDIR: ${guestPath}`);
			return node.bytes;
		},
		listDir(guestPath) {
			const node = nodes.get(realpath(guestPath));
			if (!node || node.kind !== 'dir') throw new Error(`ENOTDIR: ${guestPath}`);
			return [...node.names];
		},
		readlink(guestPath) {
			const node = nodes.get(guestPath);
			if (!node || node.kind !== 'symlink') throw new Error(`EINVAL: ${guestPath}`);
			return node.target;
		},
		realpath,
		exists(guestPath) {
			return nodes.has(guestPath);
		},
	};
}

/** The same rootfs with the symlink capabilities removed, to pin the fallback. */
function withoutLinks(rootfs) {
	return { readFile: rootfs.readFile, listDir: rootfs.listDir, exists: rootfs.exists };
}

function withoutRealpath(rootfs) {
	return {
		readFile: rootfs.readFile,
		listDir: rootfs.listDir,
		readlink: rootfs.readlink,
		exists: rootfs.exists,
	};
}

/* ------------------------------------------------------------------ *
 * ELF64 synthesizer: layout is fixed so readElfInfo's vaddr -> offset
 * mapping is exercised through a real PT_LOAD.
 *
 *   0x0000  Ehdr64 (64 B)
 *   0x0040  Phdr64 * phnum (56 B each)
 *           PT_INTERP string
 *           .dynamic (16 B per entry)
 *           dynamic string table
 *           section header table (1 or 2 entries)
 *           optional zero padding to `sizePad`
 *
 * One PT_LOAD covers the whole file with vaddr = 0x400000 + file offset.
 * ------------------------------------------------------------------ */

const FILE_BASE = 0x400000;
const EHDR64 = 64;
const PHDR64 = 56;
const SHDR64 = 64;
const DYN64 = 16;

function align8(value) {
	return (value + 7) & ~7;
}

function buildElf(options = {}) {
	const opt = {
		type: ET_DYN,
		machine: 62,
		entry: 0x1000,
		interp: null,
		needed: [],
		soname: null,
		runpath: null,
		rpath: null,
		tls: false,
		relro: false,
		initArray: false,
		dynsymSection: false,
		extraStrings: [],
		sizePad: 0,
		truncate: null,
		badMagic: false,
		elfClass: 2,
		dataEncoding: 1,
		...options,
	};

	const strParts = [Buffer.from([0])];
	let strLen = 1;
	const addString = (value) => {
		const off = strLen;
		const bytes = Buffer.from(value + '\0', 'latin1');
		strParts.push(bytes);
		strLen += bytes.length;
		return off;
	};
	const neededOffs = opt.needed.map(addString);
	const sonameOff = opt.soname ? addString(opt.soname) : null;
	const rpathOff = opt.rpath ? addString(opt.rpath) : null;
	const runpathOff = opt.runpath ? addString(opt.runpath) : null;
	for (const extra of opt.extraStrings) addString(extra);
	const strtab = Buffer.concat(strParts);

	const dyn = [];
	for (const off of neededOffs) dyn.push([1, off]); // DT_NEEDED
	if (sonameOff !== null) dyn.push([14, sonameOff]); // DT_SONAME
	if (rpathOff !== null) dyn.push([15, rpathOff]); // DT_RPATH
	if (runpathOff !== null) dyn.push([29, runpathOff]); // DT_RUNPATH
	if (opt.initArray) dyn.push([25, FILE_BASE + 0x1000]); // DT_INIT_ARRAY
	dyn.push([5, 0]); // DT_STRTAB, patched once the layout is known
	dyn.push([10, strLen]); // DT_STRSZ
	dyn.push([0, 0]); // DT_NULL

	const phnum = 2 + (opt.interp ? 1 : 0) + (opt.tls ? 1 : 0) + (opt.relro ? 1 : 0);
	const phoff = EHDR64;
	const phEnd = phoff + phnum * PHDR64;
	const interpBytes = opt.interp ? Buffer.from(opt.interp + '\0', 'latin1') : null;
	const interpOff = interpBytes ? phEnd : 0;
	const dynOff = align8(phEnd + (interpBytes ? interpBytes.length : 0));
	const dynBytes = dyn.length * DYN64;
	const strtabOff = dynOff + dynBytes;
	const shnum = opt.dynsymSection ? 2 : 1;
	const shoff = align8(strtabOff + strtab.length);
	let total = align8(shoff + shnum * SHDR64);
	if (opt.sizePad) total = Math.max(total, opt.sizePad);
	for (const entry of dyn) {
		if (entry[0] === 5) entry[1] = FILE_BASE + strtabOff;
	}

	const buf = Buffer.alloc(total);
	buf[0] = 0x7f;
	buf[1] = 0x45;
	buf[2] = 0x4c;
	buf[3] = 0x46;
	if (opt.badMagic) buf[0] = 0x00;
	buf[4] = opt.elfClass;
	buf[5] = opt.dataEncoding;
	buf[6] = 1; // EV_CURRENT
	buf.writeUInt16LE(opt.type, 16);
	buf.writeUInt16LE(opt.machine, 18);
	buf.writeUInt32LE(1, 20);
	buf.writeBigUInt64LE(BigInt(opt.entry), 24);
	buf.writeBigUInt64LE(BigInt(phoff), 32);
	buf.writeBigUInt64LE(BigInt(shoff), 40);
	buf.writeUInt16LE(EHDR64, 52);
	buf.writeUInt16LE(PHDR64, 54);
	buf.writeUInt16LE(phnum, 56);
	buf.writeUInt16LE(SHDR64, 58);
	buf.writeUInt16LE(shnum, 60);
	buf.writeUInt16LE(0, 62);

	let at = phoff;
	const writePhdr = (type, flags, offset, vaddr, filesz, memsz, align) => {
		buf.writeUInt32LE(type, at);
		buf.writeUInt32LE(flags, at + 4);
		buf.writeBigUInt64LE(BigInt(offset), at + 8);
		buf.writeBigUInt64LE(BigInt(vaddr), at + 16);
		buf.writeBigUInt64LE(BigInt(vaddr), at + 24);
		buf.writeBigUInt64LE(BigInt(filesz), at + 32);
		buf.writeBigUInt64LE(BigInt(memsz), at + 40);
		buf.writeBigUInt64LE(BigInt(align), at + 48);
		at += PHDR64;
	};
	writePhdr(1, 5, 0, FILE_BASE, total, total, 0x1000); // PT_LOAD
	writePhdr(2, 6, dynOff, FILE_BASE + dynOff, dynBytes, dynBytes, 8); // PT_DYNAMIC
	if (interpBytes) writePhdr(3, 4, interpOff, FILE_BASE + interpOff, interpBytes.length, interpBytes.length, 1);
	if (opt.tls) writePhdr(7, 4, 0, FILE_BASE, 0, 0x20, 8); // PT_TLS
	if (opt.relro) writePhdr(0x6474e552, 4, 0, FILE_BASE, 0x100, 0x100, 1); // PT_GNU_RELRO

	if (interpBytes) interpBytes.copy(buf, interpOff);
	let dynAt = dynOff;
	for (const [tag, value] of dyn) {
		buf.writeBigInt64LE(BigInt(tag), dynAt);
		buf.writeBigUInt64LE(BigInt(value), dynAt + 8);
		dynAt += DYN64;
	}
	strtab.copy(buf, strtabOff);
	if (opt.dynsymSection) buf.writeUInt32LE(11, shoff + SHDR64 + 4); // SHT_DYNSYM

	return opt.truncate === null ? buf : buf.subarray(0, opt.truncate);
}

/* ------------------------------------------------------------------ *
 * 1. readElfInfo
 * ------------------------------------------------------------------ */

test('readElfInfo reads a dynamic PIE: interp, NEEDED, RUNPATH, TLS, RELRO, INIT_ARRAY', () => {
	const bytes = buildElf({
		type: ET_DYN,
		entry: 0x1234,
		interp: '/lib/ld-musl-x86_64.so.1',
		needed: ['libc.musl-x86_64.so.1', 'libz.so.1'],
		runpath: '/opt/a:/opt/b',
		rpath: '/opt/r',
		tls: true,
		relro: true,
		initArray: true,
	});
	const info = readElfInfo(bytes);
	assert.equal(info.kind, 'exe');
	assert.equal(info.machine, 62);
	assert.equal(info.machineName, 'x86-64');
	assert.equal(info.type, ET_DYN);
	assert.equal(info.entry, 0x1234);
	assert.equal(info.interp, '/lib/ld-musl-x86_64.so.1');
	assert.deepEqual(info.needed, ['libc.musl-x86_64.so.1', 'libz.so.1']);
	assert.equal(info.soname, null);
	assert.equal(info.isPie, true);
	assert.equal(info.isStripped, true);
	assert.deepEqual(info.runpath, ['/opt/a', '/opt/b']);
	assert.deepEqual(info.rpath, ['/opt/r']);
	assert.equal(info.hasTls, true);
	assert.equal(info.hasRelro, true);
	assert.equal(info.hasInitArray, true);
	assert.equal(info.sizeBytes, bytes.length);
});

test('readElfInfo: a DSO without PT_INTERP is kind dso, not PIE, and .dynsym means not stripped', () => {
	const bytes = buildElf({ type: ET_DYN, soname: 'libfoo.so.1', dynsymSection: true });
	const info = readElfInfo(bytes);
	assert.equal(info.kind, 'dso');
	assert.equal(info.isPie, false);
	assert.equal(info.soname, 'libfoo.so.1');
	assert.equal(info.interp, null);
	assert.equal(info.isStripped, false);
});

test('readElfInfo: a static ET_EXEC has no interpreter and no NEEDED', () => {
	const info = readElfInfo(buildElf({ type: ET_EXEC, needed: [] }));
	assert.equal(info.kind, 'exe');
	assert.equal(info.interp, null);
	assert.deepEqual(info.needed, []);
	assert.equal(info.isPie, false);
	assert.equal(info.hasTls, false);
	assert.equal(info.hasRelro, false);
});

/* ------------------------------------------------------------------ *
 * 2. indexRootfs
 * ------------------------------------------------------------------ */

test('indexRootfs: bySoname + byPath, recursive dirs, conflicts, non-ELF skipped, musl path file', () => {
	const root = makeRootfs({
		'/lib/liba.so.1': buildElf({ soname: 'liba.so.1' }),
		'/lib/sub/libb.so.2': buildElf({ soname: 'libb.so.2' }),
		'/usr/lib/liba.so.1': buildElf({ soname: 'liba.so.1' }),
		'/usr/lib/README': Buffer.from('not an elf'),
		'/lib/libbroken.so': Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
		'/opt/musl/lib/libm.so.3': buildElf({ soname: 'libm.so.3' }),
		'/opt/priv/libx.so.1': buildElf({ soname: 'libx.so.1' }),
		'/lib/notes.txt': Buffer.from('notes'),
		'/etc/ld-musl-x86_64.path': Buffer.from('/opt/musl/lib\n'),
	}, {
		'/lib/libx.so.1': '/opt/priv/libx.so.1',
		'/lib/notes-link.txt': 'notes.txt',
	});
	const index = indexRootfs(root);
	assert.equal(index.bySoname.get('liba.so.1'), '/lib/liba.so.1');
	assert.equal(index.bySoname.get('libb.so.2'), '/lib/sub/libb.so.2');
	assert.equal(index.bySoname.get('libm.so.3'), '/opt/musl/lib/libm.so.3');
	assert.equal(index.bySoname.get('libx.so.1'), '/lib/libx.so.1');
	assert.equal(index.symlinks.get('/lib/libx.so.1'), '/opt/priv/libx.so.1');
	assert.equal(index.symlinks.get('/lib/notes-link.txt'), 'notes.txt');
	assert.equal(index.byPath.get('/lib/libx.so.1').soname, 'libx.so.1');
	assert.equal(index.byPath.get('/opt/priv/libx.so.1').soname, 'libx.so.1');
	assert.deepEqual(index.pathFileDirs, ['/opt/musl/lib']);
	assert.ok(index.dirs.includes('/opt/musl/lib'));
	assert.equal(index.conflicts.length, 1);
	assert.equal(index.conflicts[0].soname, 'liba.so.1');
	assert.equal(index.conflicts[0].kept, '/lib/liba.so.1');
	assert.equal(index.conflicts[0].ignored, '/usr/lib/liba.so.1');
	assert.equal(index.conflicts[0].reason, 'first-in-search-order');
	const entry = index.byPath.get('/lib/liba.so.1');
	assert.equal(entry.path, '/lib/liba.so.1');
	assert.equal(entry.soname, 'liba.so.1');
	assert.equal(index.unreadable.length, 1);
	assert.match(index.unreadable[0].reason, /ELF/);
	assert.equal(index.truncated, false);
});

test('indexRootfs honours explicit dirs (and still appends the musl path file)', () => {
	const root = makeRootfs({
		'/lib/liba.so.1': buildElf({ soname: 'liba.so.1' }),
		'/opt/musl/lib/libm.so.3': buildElf({ soname: 'libm.so.3' }),
		'/etc/ld-musl-x86_64.path': Buffer.from('/opt/musl/lib\n'),
	});
	const index = indexRootfs(root, { dirs: ['/opt/musl/lib'] });
	assert.deepEqual([...index.bySoname.keys()], ['libm.so.3']);
	assert.deepEqual(index.dirs, ['/opt/musl/lib']);
	assert.ok(DEFAULT_LIB_DIRS.includes('/lib') && DEFAULT_LIB_DIRS.includes('/usr/lib64'));
});

/* ------------------------------------------------------------------ *
 * 3. resolveDynamicModules
 * ------------------------------------------------------------------ */

test('static executable: interp null, one module, no missing rows', () => {
	const exe = buildElf({ type: ET_EXEC });
	const plan = resolveDynamicModules(makeRootfs({ '/bin/static': exe }), '/bin/static');
	assert.equal(plan.ok, true);
	assert.equal(plan.interp, null);
	assert.equal(plan.interpGuestPath, null);
	assert.equal(plan.modules.length, 1);
	assert.deepEqual(plan.modules[0], {
		role: 'exe',
		roles: ['exe'],
		guestPath: '/bin/static',
		paths: ['/bin/static'],
		soname: null,
		needed: [],
		sizeBytes: exe.length,
	});
	assert.deepEqual(plan.missing, []);
	assert.deepEqual(plan.errors, []);
	assert.equal(plan.limits.maxModules, MODULE_LIMIT);
	assert.equal(plan.limits.maxModuleBytes, MODULE_BYTES_LIMIT);
});

test('alpine:3.22 /bin/busybox: the symlinked loader folds into ONE libc module', () => {
	/* The real shape: /lib/ld-musl-x86_64.so.1 -> libc.musl-x86_64.so.1, so
	 * PT_INTERP and the DT_NEEDED name the same 646 KiB file. */
	const exe = buildElf({ type: ET_DYN, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libc.musl-x86_64.so.1'] });
	const libc = buildElf({ type: ET_DYN, entry: 0x1010, soname: 'libc.musl-x86_64.so.1' });
	const root = makeRootfs({
		'/bin/busybox': exe,
		'/lib/libc.musl-x86_64.so.1': libc,
	}, {
		'/lib/ld-musl-x86_64.so.1': 'libc.musl-x86_64.so.1',
	});
	const plan = resolveDynamicModules(root, '/bin/busybox');
	assert.equal(plan.ok, true);
	assert.equal(plan.interp, '/lib/ld-musl-x86_64.so.1');
	assert.equal(plan.interpGuestPath, '/lib/libc.musl-x86_64.so.1');
	assert.equal(plan.modules.length, 2);
	assert.deepEqual(plan.modules[0].roles, ['exe']);
	assert.equal(plan.modules[0].guestPath, '/bin/busybox');
	assert.deepEqual(plan.modules[0].paths, ['/bin/busybox']);
	assert.deepEqual(plan.modules[0].needed, ['libc.musl-x86_64.so.1']);
	assert.equal(plan.modules[1].guestPath, '/lib/libc.musl-x86_64.so.1');
	assert.deepEqual(plan.modules[1].roles, ['interp', 'needed']);
	assert.equal(plan.modules[1].role, 'interp');
	assert.deepEqual(plan.modules[1].paths, ['/lib/libc.musl-x86_64.so.1', '/lib/ld-musl-x86_64.so.1']);
	assert.equal(plan.modules[1].soname, 'libc.musl-x86_64.so.1');
	assert.equal(plan.modules[1].sizeBytes, libc.length);
	assert.match(plan.notes.join('\n'), /module 1 \(.*\) is one file reached as \/lib\/ld-musl-x86_64\.so\.1; roles: interp, needed/);
	assert.equal(plan.errors.length, 0);
});

test('a NEEDED reached twice through different symlinks is still one module', () => {
	const root = makeRootfs({
		'/opt/app/app': buildElf({ type: ET_EXEC, needed: ['libb.so', 'libc.so'] }),
		'/lib/libb.so': buildElf({ type: ET_DYN, soname: 'libb.so', needed: ['libc.so'], runpath: '/opt/sym' }),
		'/lib/libc-1.0.so': buildElf({ type: ET_DYN, soname: 'libc.so' }),
	}, {
		'/lib/libc.so': 'libc-1.0.so',
		'/opt/sym/libc.so': '/lib/libc-1.0.so',
	});
	const plan = resolveDynamicModules(root, '/opt/app/app');
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.modules.map((m) => m.guestPath), [
		'/opt/app/app',
		'/lib/libb.so',
		'/lib/libc-1.0.so',
	]);
	assert.deepEqual(plan.modules[2].roles, ['needed']);
	/* Reached through libb.so's RUNPATH first, then through the SONAME index. */
	assert.deepEqual(plan.modules[2].paths, ['/lib/libc-1.0.so', '/opt/sym/libc.so', '/lib/libc.so']);
	assert.equal(plan.missing.length, 0);
});

test('an exe that is itself a symlink plans the target as module 0 with aliases', () => {
	const exe = buildElf({ type: ET_EXEC });
	const root = makeRootfs({ '/bin/busybox': exe }, { '/bin/sh': 'busybox' });
	const plan = resolveDynamicModules(root, '/bin/sh');
	assert.equal(plan.ok, true);
	assert.equal(plan.exePath, '/bin/sh');
	assert.equal(plan.modules.length, 1);
	assert.equal(plan.modules[0].guestPath, '/bin/busybox');
	assert.deepEqual(plan.modules[0].roles, ['exe']);
	assert.deepEqual(plan.modules[0].paths, ['/bin/busybox', '/bin/sh']);
	const text = describePlan(plan).join('\n');
	assert.match(text, /\[0\] exe\s+\/bin\/busybox/);
	assert.match(text, /also=\/bin\/sh/);
});

test('no realpath()/readlink(): path identity, the alpine pair counts twice, and a note', () => {
	const exe = buildElf({ type: ET_DYN, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libc.musl-x86_64.so.1'] });
	const libc = buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' });
	const root = makeRootfs({
		'/bin/busybox': exe,
		'/lib/libc.musl-x86_64.so.1': libc,
	}, {
		'/lib/ld-musl-x86_64.so.1': 'libc.musl-x86_64.so.1',
	});
	const plan = resolveDynamicModules(withoutLinks(root), '/bin/busybox');
	assert.equal(plan.ok, true);
	assert.equal(plan.modules.length, 3);
	assert.deepEqual(plan.modules.map((m) => m.guestPath), [
		'/bin/busybox',
		'/lib/ld-musl-x86_64.so.1',
		'/lib/libc.musl-x86_64.so.1',
	]);
	const notes = plan.notes.join('\n');
	assert.match(notes, /no realpath\(\)\/readlink\(\)/);
	assert.match(notes, /counted twice/);
});

test('readlink-only fs: symlinks still fold into one module and the note says how', () => {
	const exe = buildElf({ type: ET_DYN, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libc.musl-x86_64.so.1'] });
	const libc = buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' });
	const root = makeRootfs({
		'/bin/busybox': exe,
		'/lib/libc.musl-x86_64.so.1': libc,
	}, {
		'/lib/ld-musl-x86_64.so.1': 'libc.musl-x86_64.so.1',
	});
	const plan = resolveDynamicModules(withoutRealpath(root), '/bin/busybox');
	assert.equal(plan.ok, true);
	assert.equal(plan.modules.length, 2);
	assert.deepEqual(plan.modules[1].roles, ['interp', 'needed']);
	assert.match(plan.notes.join('\n'), /no realpath\(\); symlinks are resolved with readlink\(\)/);
});

test('needs-of-needs is depth-first after the interpreter', () => {
	const root = makeRootfs({
		'/bin/app': buildElf({ interp: '/lib/ld.so', needed: ['liba.so.1'] }),
		'/lib/ld.so': buildElf({ soname: 'ld.so' }),
		'/lib/liba.so.1': buildElf({ soname: 'liba.so.1', needed: ['libb.so.1'] }),
		'/lib/libb.so.1': buildElf({ soname: 'libb.so.1' }),
	});
	const plan = resolveDynamicModules(root, '/bin/app');
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.modules.map((m) => m.role), ['exe', 'interp', 'needed', 'needed']);
	assert.deepEqual(plan.modules.map((m) => m.guestPath), ['/bin/app', '/lib/ld.so', '/lib/liba.so.1', '/lib/libb.so.1']);
	assert.deepEqual(plan.modules[3].needed, []);
});

test('DT_NEEDED is matched by SONAME even when the file name differs', () => {
	const root = makeRootfs({
		'/app/x': buildElf({ type: ET_EXEC, needed: ['libfoo.so.1'] }),
		'/usr/lib/libfoo-1.2.so': buildElf({ type: ET_DYN, soname: 'libfoo.so.1' }),
	});
	const plan = resolveDynamicModules(root, '/app/x');
	assert.equal(plan.ok, true);
	assert.equal(plan.modules[1].guestPath, '/usr/lib/libfoo-1.2.so');
	assert.equal(plan.modules[1].soname, 'libfoo.so.1');
});

test('a missing library yields the exact missing row and one MissingModuleError', () => {
	const root = makeRootfs({ '/app/x': buildElf({ type: ET_EXEC, needed: ['libmissing.so.9'] }) });
	const plan = resolveDynamicModules(root, '/app/x');
	assert.equal(plan.ok, false);
	assert.deepEqual(plan.modules, []);
	assert.deepEqual(plan.missing, [{ from: '/app/x', soname: 'libmissing.so.9', nameMatch: null }]);
	assert.equal(plan.errors.length, 1);
	assert.ok(plan.errors[0] instanceof MissingModuleError);
	assert.equal(plan.errors[0].code, 'E_DYN_MISSING');
	assert.match(plan.errors[0].message, /libmissing\.so\.9/);
	assert.match(plan.errors[0].message, /\/app\/x/);
	assert.match(plan.notes.join('\n'), /no file under .* declares that SONAME/);
});

test('zig libc.so vs musl SONAME: reported as a near-miss, never matched by file name', () => {
	const root = makeRootfs({
		'/app/zig': buildElf({ type: ET_EXEC, needed: ['libc.so'] }),
		'/lib/libc.musl-x86_64.so.1': buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' }),
	});
	const plan = resolveDynamicModules(root, '/app/zig');
	assert.equal(plan.ok, false);
	assert.deepEqual(plan.missing, [{
		from: '/app/zig',
		soname: 'libc.so',
		nameMatch: '/lib/libc.musl-x86_64.so.1',
	}]);
	assert.match(plan.errors[0].message, /matched by SONAME/);
	const notes = plan.notes.join('\n');
	assert.match(notes, /looks like it by file name/);
	assert.match(notes, /its SONAME is libc\.musl-x86_64\.so\.1/);
});

test('a 33-module closure plans: the retired 16-module cap is gone', () => {
	const needed = [];
	for (let i = 0; i < 32; i += 1) needed.push(`lib${i}.so.1`);
	const files = { '/app/many': buildElf({ type: ET_EXEC, needed }) };
	for (const soname of needed) {
		files[`/lib/${soname}`] = buildElf({ type: ET_DYN, soname });
	}
	const plan = resolveDynamicModules(makeRootfs(files), '/app/many');
	assert.equal(plan.ok, true, plan.errors.map((e) => e.message).join('; '));
	assert.equal(plan.modules.length, 33);
	assert.equal(plan.modules[0].guestPath, '/app/many');
	assert.equal(plan.modules[32].guestPath, '/lib/lib31.so.1');
	assert.equal(plan.limits.maxClosureBytes, CLOSURE_BYTES_LIMIT);
	assert.ok(describePlan(plan).some((line) => line === 'modules: 33/64'));
});

test('more than 64 modules is a TooManyModulesError (and no partial plan)', () => {
	const needed = [];
	for (let i = 0; i < 65; i += 1) needed.push(`lib${i}.so.1`);
	const files = { '/app/many': buildElf({ type: ET_EXEC, needed }) };
	for (const soname of needed) {
		files[`/lib/${soname}`] = buildElf({ type: ET_DYN, soname });
	}
	const plan = resolveDynamicModules(makeRootfs(files), '/app/many');
	assert.equal(plan.ok, false);
	assert.deepEqual(plan.modules, []);
	/* exe + lib0..lib62 is exactly 64 modules; lib63 and lib64 are refused. */
	const tooMany = plan.overLimit.filter((row) => row.reason === 'too-many-modules');
	assert.equal(tooMany.length, 2);
	assert.equal(tooMany[0].index, MODULE_LIMIT);
	assert.equal(tooMany[0].guestPath, '/lib/lib63.so.1');
	assert.equal(tooMany[1].guestPath, '/lib/lib64.so.1');
	assert.ok(plan.errors.some((err) => err instanceof TooManyModulesError && err.code === 'E_DYN_TOO_MANY_MODULES'));
	const err = plan.errors.find((e) => e.code === 'E_DYN_TOO_MANY_MODULES');
	assert.match(err.message, /66 modules/);
	assert.match(err.message, /64/);
});

test('a module larger than 16 MiB plans (node-sized images are legal now)', () => {
	const big = buildElf({ type: ET_DYN, soname: 'libbig.so.1', sizePad: 20 * 1024 * 1024 });
	const root = makeRootfs({
		'/app/x': buildElf({ type: ET_EXEC, needed: ['libbig.so.1'] }),
		'/lib/libbig.so.1': big,
	});
	const plan = resolveDynamicModules(root, '/app/x');
	assert.equal(plan.ok, true, plan.errors.map((e) => e.message).join('; '));
	assert.equal(plan.modules.length, 2);
	assert.equal(plan.modules[1].sizeBytes, big.length);
	assert.equal(plan.closureBytes, plan.modules[0].sizeBytes + big.length);
});

test('a module at the 256 MiB span limit is a ModuleTooLargeError with its size row', () => {
	const big = buildElf({ type: ET_DYN, soname: 'libbig.so.1', sizePad: MODULE_BYTES_LIMIT + 4096 });
	const root = makeRootfs({
		'/app/x': buildElf({ type: ET_EXEC, needed: ['libbig.so.1'] }),
		'/lib/libbig.so.1': big,
	});
	const plan = resolveDynamicModules(root, '/app/x');
	assert.equal(plan.ok, false);
	assert.deepEqual(plan.modules, []);
	assert.equal(plan.overLimit.length, 1);
	assert.equal(plan.overLimit[0].reason, 'module-too-large');
	assert.equal(plan.overLimit[0].guestPath, '/lib/libbig.so.1');
	assert.equal(plan.overLimit[0].sizeBytes, big.length);
	assert.equal(plan.overLimit[0].limitBytes, MODULE_BYTES_LIMIT);
	assert.ok(plan.errors[0] instanceof ModuleTooLargeError);
	assert.equal(plan.errors[0].code, 'E_DYN_MODULE_TOO_LARGE');
	assert.match(plan.errors[0].message, /256 MiB/);
	assert.match(plan.errors[0].message, /libbig\.so\.1/);
});

test('a closure over the shared-memory budget is a ClosureTooLargeError with its numbers', () => {
	/* The budget is an option, so the test does not have to synthesize 2 GiB:
	 * what it pins is that the SUM is checked at all and that the refusal names
	 * the module count, the total and the limit. */
	const needed = ['liba.so.1', 'libb.so.1', 'libc.so.1'];
	const files = { '/app/x': buildElf({ type: ET_EXEC, needed }) };
	for (const soname of needed) files[`/lib/${soname}`] = buildElf({ type: ET_DYN, soname, sizePad: 600 });
	const plan = resolveDynamicModules(makeRootfs(files), '/app/x', { maxClosureBytes: 1024 });
	assert.equal(plan.ok, false);
	assert.deepEqual(plan.modules, []);
	const row = plan.overLimit.find((r) => r.reason === 'closure-too-large');
	assert.ok(row, 'no closure row: ' + JSON.stringify(plan.overLimit));
	assert.equal(row.moduleCount, 4);
	assert.ok(row.sizeBytes > 1024);
	const err = plan.errors.find((e) => e.code === 'E_DYN_CLOSURE_TOO_LARGE');
	assert.ok(err instanceof ClosureTooLargeError);
	assert.match(err.message, /4 modules/);
	assert.match(err.message, /1024/);
});

test('a glibc interpreter and libc.so.6 are refused, and allowGlibc plans them', () => {
	const root = makeRootfs({
		'/bin/glibc-app': buildElf({
			type: ET_DYN,
			interp: '/lib64/ld-linux-x86-64.so.2',
			needed: ['libc.so.6'],
		}),
		'/lib64/ld-linux-x86-64.so.2': buildElf({ type: ET_DYN, soname: 'ld-linux-x86-64.so.2' }),
		'/lib/libc.so.6': buildElf({ type: ET_DYN, soname: 'libc.so.6' }),
	});
	const refused = resolveDynamicModules(root, '/bin/glibc-app');
	assert.equal(refused.ok, false);
	assert.deepEqual(refused.modules, []);
	assert.equal(refused.glibc.length, 2);
	assert.deepEqual(refused.glibc.map((g) => g.kind).sort(), ['interp', 'libc']);
	assert.ok(refused.errors.every((err) => err instanceof GlibcRefusedError));
	assert.equal(refused.errors[0].code, 'E_DYN_GLIBC');
	assert.match(refused.errors[0].message, /allowGlibc/);

	const allowed = resolveDynamicModules(root, '/bin/glibc-app', { allowGlibc: true });
	assert.equal(allowed.ok, true);
	assert.deepEqual(allowed.modules.map((m) => m.role), ['exe', 'interp', 'needed']);
	assert.equal(allowed.glibc.length, 2);
	assert.match(allowed.notes.join('\n'), /allowGlibc/);
});

test('a GLIBC_-versioned libc is recognised without a libc.so.6 SONAME', () => {
	const root = makeRootfs({
		'/app/x': buildElf({ type: ET_EXEC, needed: ['libc-custom.so'] }),
		'/lib/libc-custom.so': buildElf({ type: ET_DYN, soname: 'libc-custom.so', extraStrings: ['GLIBC_2.34'] }),
	});
	const plan = resolveDynamicModules(root, '/app/x');
	assert.equal(plan.ok, false);
	assert.equal(plan.glibc.length, 1);
	assert.equal(plan.glibc[0].kind, 'libc');
	assert.match(plan.glibc[0].reason, /GLIBC_/);
	assert.equal(plan.errors[0].code, 'E_DYN_GLIBC');
});

test('a NEEDED cycle terminates and keeps one module per resolved path', () => {
	const root = makeRootfs({
		'/app/cycle-a': buildElf({ type: ET_DYN, soname: 'libA.so', needed: ['libB.so'] }),
		'/lib/libB.so': buildElf({ type: ET_DYN, soname: 'libB.so', needed: ['libA.so'] }),
		'/lib/libA.so': buildElf({ type: ET_DYN, soname: 'libA.so', needed: ['libB.so'] }),
	});
	const plan = resolveDynamicModules(root, '/app/cycle-a');
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.modules.map((m) => m.guestPath), ['/app/cycle-a', '/lib/libB.so', '/lib/libA.so']);
	assert.deepEqual(plan.missing, []);
});

test('RUNPATH ($ORIGIN and absolute) and extraLibDirs are honoured', () => {
	const files = {
		'/opt/app/bin/app': buildElf({ type: ET_EXEC, needed: ['libpriv.so'], runpath: '$ORIGIN/../lib' }),
		'/opt/app/bin/app-abs': buildElf({ type: ET_EXEC, needed: ['libpriv.so'], runpath: '/opt/app/lib' }),
		'/opt/app/bin/app-bare': buildElf({ type: ET_EXEC, needed: ['libpriv.so'] }),
		'/opt/app/lib/libpriv.so': buildElf({ type: ET_DYN, soname: 'libpriv.so' }),
	};
	const root = makeRootfs(files);
	const origin = resolveDynamicModules(root, '/opt/app/bin/app');
	assert.equal(origin.ok, true);
	assert.equal(origin.modules[1].guestPath, '/opt/app/lib/libpriv.so');

	const absolute = resolveDynamicModules(root, '/opt/app/bin/app-abs');
	assert.equal(absolute.ok, true);
	assert.equal(absolute.modules[1].guestPath, '/opt/app/lib/libpriv.so');

	const bare = resolveDynamicModules(root, '/opt/app/bin/app-bare');
	assert.equal(bare.ok, false);
	assert.deepEqual(bare.missing, [{ from: '/opt/app/bin/app-bare', soname: 'libpriv.so', nameMatch: null }]);

	const viaPath = resolveDynamicModules(root, '/opt/app/bin/app-bare', { extraLibDirs: ['/opt/app/lib'] });
	assert.equal(viaPath.ok, true);
	assert.equal(viaPath.modules[1].guestPath, '/opt/app/lib/libpriv.so');
});

test('a missing interpreter is a missing row, and a same-name fallback is noted', () => {
	const exe = buildElf({ type: ET_DYN, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libc.musl-x86_64.so.1'] });
	const absent = resolveDynamicModules(makeRootfs({
		'/bin/app': exe,
		'/lib/libc.musl-x86_64.so.1': buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' }),
	}), '/bin/app');
	assert.equal(absent.ok, false);
	assert.deepEqual(absent.missing[0], { from: '/bin/app', soname: '/lib/ld-musl-x86_64.so.1', nameMatch: null });
	assert.match(absent.notes.join('\n'), /PT_INTERP \/lib\/ld-musl-x86_64\.so\.1/);

	const fallback = resolveDynamicModules(makeRootfs({
		'/bin/app': exe,
		'/lib64/ld-musl-x86_64.so.1': buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' }),
		'/lib/libc.musl-x86_64.so.1': buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1', entry: 0x1020 }),
	}), '/bin/app');
	assert.equal(fallback.ok, true);
	assert.equal(fallback.interpGuestPath, '/lib64/ld-musl-x86_64.so.1');
	assert.match(fallback.notes.join('\n'), /using \/lib64\/ld-musl-x86_64\.so\.1/);
});

test('dedupe by resolved path, and byte-identical modules are reported in notes', () => {
	const identical = () => buildElf({ type: ET_DYN, soname: 'libc.musl-x86_64.so.1' });
	const root = makeRootfs({
		'/bin/app': buildElf({
			type: ET_DYN,
			interp: '/lib/ld-musl-x86_64.so.1',
			needed: ['libc.musl-x86_64.so.1', 'libc.musl-x86_64.so.1'],
		}),
		'/lib/ld-musl-x86_64.so.1': identical(),
		'/lib/libc.musl-x86_64.so.1': identical(),
	});
	const plan = resolveDynamicModules(root, '/bin/app');
	assert.equal(plan.ok, true);
	assert.equal(plan.modules.length, 3);
	assert.match(plan.notes.join('\n'), /byte-identical/);
});

test('a missing main program is an ExeNotFoundError; a bad one carries the path', () => {
	assert.throws(
		() => resolveDynamicModules(makeRootfs({}), '/bin/nope'),
		(err) => err instanceof ExeNotFoundError && err.code === 'E_DYN_NO_EXE' && /\/bin\/nope/.test(err.message),
	);
	const root = makeRootfs({ '/bin/bad': buildElf({ type: ET_EXEC, truncate: 100 }) });
	assert.throws(
		() => resolveDynamicModules(root, '/bin/bad'),
		(err) => err instanceof ElfFormatError && /main program \/bin\/bad: .*truncated/.test(err.message),
	);
	assert.throws(() => resolveDynamicModules(root, 'bin/bad'), TypeError);
});

/* ------------------------------------------------------------------ *
 * 4. malformed / non-x86-64 inputs
 * ------------------------------------------------------------------ */

test('readElfInfo rejects malformed and non-x86-64 images with a clear ElfFormatError', () => {
	const expectFormat = (fn, pattern) => {
		assert.throws(fn, (err) => {
			assert.ok(err instanceof ElfFormatError, 'expected ElfFormatError, got ' + (err && err.name));
			assert.equal(err.code, 'E_ELF_FORMAT');
			assert.match(err.message, pattern);
			return true;
		});
	};
	expectFormat(() => readElfInfo(Buffer.from('this is not an elf at all')), /not an ELF file/);
	expectFormat(() => readElfInfo(Buffer.alloc(10)), /not an ELF file|truncated/);
	expectFormat(() => readElfInfo(buildElf({ badMagic: true })), /not an ELF file/);
	expectFormat(() => readElfInfo(buildElf({ elfClass: 1 })), /ELF64|ELF class 1/);
	expectFormat(() => readElfInfo(buildElf({ dataEncoding: 2 })), /big-endian|data encoding/);
	expectFormat(() => readElfInfo(buildElf({ machine: 183 })), /EM_X86_64|x86-64/);
	expectFormat(() => readElfInfo(buildElf({ type: 1 })), /ET_EXEC|relocatable/);
	expectFormat(() => readElfInfo(buildElf({ truncate: 32 })), /truncated/);
	expectFormat(() => readElfInfo(buildElf({ truncate: 100 })), /truncated.*program header/);
	expectFormat(() => readElfInfo('a string'), /Buffer or Uint8Array/);
});

/* ------------------------------------------------------------------ *
 * 5. describePlan
 * ------------------------------------------------------------------ */

test('describePlan prints role lists, the total and the 64 modules x 256 MiB hard limits', () => {
	const root = makeRootfs({
		'/bin/busybox': buildElf({ interp: '/lib/ld-musl-x86_64.so.1', needed: ['libc.musl-x86_64.so.1'] }),
		'/lib/libc.musl-x86_64.so.1': buildElf({ soname: 'libc.musl-x86_64.so.1', entry: 0x1020 }),
	}, {
		'/lib/ld-musl-x86_64.so.1': 'libc.musl-x86_64.so.1',
	});
	const plan = resolveDynamicModules(root, '/bin/busybox');
	const lines = describePlan(plan);
	assert.match(lines[0], /^dynamic plan: \/bin\/busybox/);
	assert.ok(lines.some((line) => line === 'modules: 2/64'), lines.join('\n'));
	assert.ok(lines.some((line) => /\[0\] exe\s+\/bin\/busybox/.test(line)));
	assert.ok(lines.some((line) => /\[1\] interp\+needed\s+\/lib\/libc\.musl-x86_64\.so\.1/.test(line)), lines.join('\n'));
	assert.ok(lines.some((line) => /soname=libc\.musl-x86_64\.so\.1/.test(line)));
	assert.ok(lines.some((line) => /also=\/lib\/ld-musl-x86_64\.so\.1/.test(line)), lines.join('\n'));
	assert.ok(lines.some((line) => /^\s+total: .* in 2 module\(s\)/.test(line)));
	const limits = lines.find((line) => line.startsWith('hard limits:'));
	assert.ok(limits, 'no hard-limit line: ' + lines.join('\n'));
	assert.match(limits, /64 modules/);
	assert.match(limits, /256 MiB/);
	assert.match(limits, /per module/);
	assert.match(limits, /2048 MiB of module bytes in total/);

	const refused = describePlan(resolveDynamicModules(
		makeRootfs({ '/app/x': buildElf({ type: ET_EXEC, needed: ['libmissing.so.9'] }) }),
		'/app/x',
	));
	const text = refused.join('\n');
	assert.match(text, /REFUSED/);
	assert.match(text, /E_DYN_MISSING/);
	assert.match(text, /modules: 0\/64/);
	assert.match(text, /missing: libmissing\.so\.9/);
	assert.match(text, /hard limits: 64 modules x 256 MiB/);
	assert.throws(() => describePlan({}), TypeError);
});