#!/usr/bin/env node
/*
 * x64lang-install.test.mjs — the host installer's deterministic suite.
 *
 *   node --test tools/x64lang-install.test.mjs
 *
 * Hermetic by default: a stub translator (`--translator`) produces a minimal
 * valid wasm module, so the suite needs neither the x64lang tree nor clang and
 * runs in CI.  The ELF fixtures are built here byte by byte, so classification,
 * NEEDED/SONAME parsing and every failure path are exercised without shipping
 * binaries.
 *
 * The real-translator legs (a genuine Alpine musl DSO -> `--module --rtld`)
 * are skipped unless X64LANG_BIN is set:
 *
 *   X64LANG_BIN=/home/winger/x64lang/build/x64lang \
 *     node --test tools/x64lang-install.test.mjs
 *
 * What is pinned: ELF classification (static ET_EXEC / PIE / DSO / non-x64 /
 * truncated), NEEDED+SONAME parsing, the manifest schema, content-addressed
 * cache hits on a second run, byte-identical manifests, `failed[]` reasons,
 * the `c6os-x64-alpine-image/2` firmware round-trip (and the clean `/1`
 * rejection), and the adapter's installed-module lookup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TOOL = path.join(HERE, 'x64lang-install.mjs');
const X64LANG_BIN = process.env.X64LANG_BIN || '';

const { parseElf, classifyElf, install, MODULES_FORMAT } = await import(pathToFileURL(TOOL).href);
const firmware = await import(pathToFileURL(path.join(REPO, 'web', 'x64-alpine', 'web', 'image-firmware.mjs')).href);
const adapter = await import(pathToFileURL(path.join(REPO, 'web', 'x64-alpine', 'web', 'adapter.mjs')).href);

/* ------------------------------------------------------------------------- *
 * ELF fixtures (ELF64 little-endian, one PT_LOAD covering the whole file)
 * ------------------------------------------------------------------------- */
const align8 = (n) => (n + 7) & ~7;

export function makeElf({ type = 3, machine = 62, interp = null, soname = null, needed = [] } = {}) {
	const strings = ['\0'];
	const add = (s) => {
		const off = strings.join('').length;
		strings.push(s + '\0');
		return off;
	};
	const neededOffs = needed.map(add);
	const sonameOff = soname ? add(soname) : null;
	const dynstr = Buffer.from(strings.join(''), 'latin1');
	const interpBuf = interp ? Buffer.from(interp + '\0', 'latin1') : null;
	const phnum = 1 + (interpBuf ? 1 : 0) + (needed.length > 0 || soname ? 1 : 0);
	const dataStart = 64 + phnum * 56;
	const interpOff = dataStart;
	const dynstrOff = interpOff + (interpBuf ? interpBuf.length : 0);
	const dynOff = align8(dynstrOff + dynstr.length);
	const dynEntries = [];
	for (const off of neededOffs) dynEntries.push([1, off]);        /* DT_NEEDED */
	if (sonameOff !== null) dynEntries.push([14, sonameOff]);        /* DT_SONAME */
	if (dynEntries.length) {
		dynEntries.push([5, dynstrOff]);                            /* DT_STRTAB */
		dynEntries.push([10, dynstr.length]);                       /* DT_STRSZ */
		dynEntries.push([0, 0]);                                    /* DT_NULL */
	}
	const total = dynOff + dynEntries.length * 16;
	const buf = Buffer.alloc(total, 0);
	/* ELF header */
	buf.writeUInt32BE(0x7f454c46, 0);
	buf[4] = 2;  /* ELFCLASS64 */
	buf[5] = 1;  /* ELFDATA2LSB */
	buf[6] = 1;  /* EV_CURRENT */
	buf.writeUInt16LE(type, 16);
	buf.writeUInt16LE(machine, 18);
	buf.writeBigUInt64LE(0n, 24);           /* e_entry */
	buf.writeBigUInt64LE(64n, 32);          /* e_phoff */
	buf.writeUInt16LE(64, 52);              /* e_ehsize */
	buf.writeUInt16LE(56, 54);              /* e_phentsize */
	buf.writeUInt16LE(phnum, 56);
	/* PT_LOAD over the whole file: vaddr == offset, so the parser's vaddr ->
	 * file-offset translation is the identity (exactly how a real PIE at base
	 * 0 looks). */
	let ph = 64;
	const writePh = (ptype, off, filesz) => {
		buf.writeUInt32LE(ptype, ph);
		buf.writeUInt32LE(5, ph + 4);       /* PF_R|PF_X */
		buf.writeBigUInt64LE(BigInt(off), ph + 8);
		buf.writeBigUInt64LE(BigInt(off), ph + 16);
		buf.writeBigUInt64LE(BigInt(filesz), ph + 32);
		buf.writeBigUInt64LE(BigInt(filesz), ph + 40);
		buf.writeBigUInt64LE(8n, ph + 48);
		ph += 56;
	};
	writePh(1, 0, total);
	if (interpBuf) { writePh(3, interpOff, interpBuf.length); interpBuf.copy(buf, interpOff); }
	if (dynEntries.length) writePh(2, dynOff, dynEntries.length * 16);
	dynstr.copy(buf, dynstrOff);
	dynEntries.forEach(([tag, val], i) => {
		buf.writeBigInt64LE(BigInt(tag), dynOff + i * 16);
		buf.writeBigUInt64LE(BigInt(val), dynOff + i * 16 + 8);
	});
	return buf;
}

const STATIC_EXEC = () => makeElf({ type: 2 });
const PIE_PROGRAM = () => makeElf({ type: 3, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libbar.so.1'] });
const DSO = (soname, needed = []) => makeElf({ type: 3, soname, needed });

/* A minimal valid wasm module: magic + version, no sections. */
const EMPTY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

/* ------------------------------------------------------------------------- *
 * Hermetic rootfs + stub translator
 * ------------------------------------------------------------------------- */
async function makeRootfs(tmp) {
	const rootfs = path.join(tmp, 'rootfs');
	const put = async (rel, bytes) => {
		const p = path.join(rootfs, rel);
		await fsp.mkdir(path.dirname(p), { recursive: true });
		await fsp.writeFile(p, bytes);
	};
	await put('bin/static-prog', STATIC_EXEC());
	await put('bin/pie-prog', PIE_PROGRAM());
	await put('lib/libfoo.so', DSO('libfoo.so', ['libbar.so.1']));
	await put('lib/libbar.so.1', DSO('libbar.so.1'));
	await put('bin/truncated', STATIC_EXEC().subarray(0, 40));
	await put('bin/arm-prog', makeElf({ type: 2, machine: 183 }));
	await put('bin/README', Buffer.from('this is not an ELF file\n'));
	return rootfs;
}

async function makeStub(tmp) {
	const script = path.join(tmp, 'stub-translator.mjs');
	await fsp.writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let body = '';
for await (const chunk of process.stdin) body += chunk;
const req = JSON.parse(body);
fs.writeFileSync(path.join(req.outDir, 'module.c6wasm'), Buffer.from([0,97,115,109,1,0,0,0]));
process.stdout.write(JSON.stringify({ module: 'module.c6wasm', stub: true, flags: req.flags }));
`);
	const wrapper = path.join(tmp, 'stub-translator');
	await fsp.writeFile(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
	await fsp.chmod(wrapper, 0o755);
	return wrapper;
}

async function withTmp(fn) {
	const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'x64lang-install-test-'));
	try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

const baseOpts = (tmp, translator, out = 'out') => ({
	rootfs: path.join(tmp, 'rootfs'),
	out: path.join(tmp, out),
	cache: path.join(tmp, 'cache'),
	translator,
	x64lang: path.join(tmp, 'no-x64lang'),
	jobs: 2,
	quiet: true,
});

/* ------------------------------------------------------------------------- *
 * 1. ELF classification and dynamic-linkage parsing
 * ------------------------------------------------------------------------- */
test('parseElf classifies a static ET_EXEC program (no PT_INTERP)', () => {
	const p = parseElf(STATIC_EXEC());
	assert.ok(p, 'ELF magic is recognised');
	assert.equal(p.elfType, 'ET_EXEC');
	assert.equal(p.hasInterp, false);
	assert.equal(p.interp, null);
	assert.deepEqual(p.needed, []);
	const cls = classifyElf(p, '/bin/static-prog', new Set());
	assert.equal(cls.kind, 'program');
	assert.equal(cls.program, true);
	assert.equal(cls.dynamic, false);
});

test('parseElf classifies a PIE program by PT_INTERP and keeps its NEEDED', () => {
	const p = parseElf(PIE_PROGRAM());
	assert.equal(p.elfType, 'ET_DYN');
	assert.equal(p.hasInterp, true);
	assert.equal(p.interp, '/lib/ld-musl-x86_64.so.1');
	assert.deepEqual(p.needed, ['libbar.so.1']);
	const cls = classifyElf(p, '/bin/pie-prog', new Set(['libbar.so.1']));
	assert.equal(cls.kind, 'program');
	assert.equal(cls.dynamic, true);
});

test('parseElf reads SONAME/NEEDED/RPATH from .dynamic', () => {
	const p = parseElf(DSO('libfoo.so', ['libbar.so.1', 'libc.musl-x86_64.so.1']));
	assert.equal(p.elfType, 'ET_DYN');
	assert.equal(p.hasInterp, false);
	assert.equal(p.soname, 'libfoo.so');
	assert.deepEqual(p.needed, ['libbar.so.1', 'libc.musl-x86_64.so.1']);
	const cls = classifyElf(p, '/lib/libfoo.so', new Set(['libbar.so.1']));
	assert.equal(cls.kind, 'dso');
});

test('a non-ELF file is not a candidate; a truncated ELF is a typed failure', () => {
	assert.equal(parseElf(Buffer.from('hello world\n')), null);
	assert.throws(() => parseElf(STATIC_EXEC().subarray(0, 20)), (err) => err.code === 'ETRUNCATED');
});

test('a non-x86-64 ELF is rejected with a machine reason, not translated', () => {
	assert.throws(
		() => parseElf(makeElf({ type: 2, machine: 183 })),
		(err) => err.code === 'EBADMACHINE' && /not x86-64/.test(err.message)
	);
});

/* ------------------------------------------------------------------------- *
 * 2. Install: manifest schema, store, failed[]
 * ------------------------------------------------------------------------- */
test('install writes the manifest schema, a content-addressed store, and failed[]', async () => {
	await withTmp(async (tmp) => {
		const rootfs = await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		const { manifest, report } = await install(baseOpts(tmp, translator));
		assert.equal(manifest.format, MODULES_FORMAT);
		assert.equal(report.entries, 4, 'static program + PIE program + two DSOs');
		assert.equal(report.failed, 2, 'truncated ELF + aarch64 ELF');

		const byPath = new Map(manifest.entries.map((e) => [e.path, e]));
		assert.equal(byPath.get('/bin/static-prog').kind, 'image', 'no --program-module: whole-image fallback');
		assert.equal(byPath.get('/bin/pie-prog').kind, 'image', 'PIE falls back to the whole-image path');
		assert.equal(byPath.get('/lib/libfoo.so').kind, 'dso');
		assert.equal(byPath.get('/lib/libfoo.so').soname, 'libfoo.so');
		assert.deepEqual(byPath.get('/lib/libfoo.so').needed, ['libbar.so.1']);
		assert.equal(byPath.get('/lib/libbar.so.1').kind, 'dso');
		assert.ok(!byPath.has('/bin/README'), 'a non-ELF file is not recorded at all');

		for (const e of manifest.entries) {
			for (const key of ['path', 'kind', 'soname', 'needed', 'module', 'elfSha256',
				'tool', 'toolVersion', 'flags', 'abi', 'imports', 'verified']) {
				assert.ok(Object.prototype.hasOwnProperty.call(e, key), `${e.path} has "${key}"`);
			}
			assert.match(e.module, /^modules\/[0-9a-f]{64}\.c6wasm$/);
			const bytes = fs.readFileSync(path.join(tmp, 'out', e.module));
			const { createHash } = await import('node:crypto');
			assert.equal(createHash('sha256').update(bytes).digest('hex'), e.moduleSha256);
			assert.ok(Array.isArray(e.flags) && e.flags.length > 0);
		}

		const reasons = manifest.failed.map((f) => `${f.path} ${f.code} ${f.reason}`).join('\n');
		assert.match(reasons, /\/bin\/truncated ETRUNCATED/);
		assert.match(reasons, /\/bin\/arm-prog EBADMACHINE/);
	});
});

test('a second install over the same input hits the content-addressed cache', async () => {
	await withTmp(async (tmp) => {
		await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		const first = await install(baseOpts(tmp, translator));
		assert.equal(first.report.cache.misses, 4);
		assert.equal(first.report.cache.hits, 0);
		const second = await install(baseOpts(tmp, translator));
		assert.equal(second.report.cache.hits, 4);
		assert.equal(second.report.cache.misses, 0);
		assert.equal(second.report.cache.hitRate, 1);
		assert.ok(second.report.timeMs <= Math.max(50, first.report.timeMs), 'a cache hit is not slower than a cold run');
	});
});

test('the manifest is byte-identical on a re-run (reproducible install)', async () => {
	await withTmp(async (tmp) => {
		await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		await install(baseOpts(tmp, translator));
		const first = await fsp.readFile(path.join(tmp, 'out', 'manifest.json'));
		await install(baseOpts(tmp, translator, 'out2'));
		const second = await fsp.readFile(path.join(tmp, 'out2', 'manifest.json'));
		assert.deepEqual(second, first);
	});
});

test('an unresolved DT_NEEDED lands in failed[] with a readable reason', async () => {
	await withTmp(async (tmp) => {
		const rootfs = path.join(tmp, 'rootfs');
		await fsp.mkdir(path.join(rootfs, 'bin'), { recursive: true });
		await fsp.writeFile(path.join(rootfs, 'bin', 'dyn'), makeElf({ type: 3, interp: '/lib/ld-musl-x86_64.so.1', needed: ['libmissing.so.9'] }));
		const translator = await makeStub(tmp);
		const { manifest } = await install({ ...baseOpts(tmp, translator), rootfs });
		assert.equal(manifest.entries.length, 0);
		assert.equal(manifest.failed.length, 1);
		assert.match(manifest.failed[0].reason, /unresolved DT_NEEDED "libmissing\.so\.9"/);
	});
});

/* ------------------------------------------------------------------------- *
 * 3. /2 firmware + adapter lookup
 * ------------------------------------------------------------------------- */
test('--firmware writes a c6os-x64-alpine-image/2 container that /1 rejects cleanly', async () => {
	await withTmp(async (tmp) => {
		await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		const fw = path.join(tmp, 'out.c6img');
		const { manifest } = await install({ ...baseOpts(tmp, translator), firmware: fw });
		const bytes = fs.readFileSync(fw);
		const parsed = firmware.parseFirmwareContainerV2(bytes);
		assert.equal(parsed.manifest.format, firmware.FIRMWARE_FORMAT_V2);
		assert.equal(parsed.manifest.modules.length, manifest.entries.length);
		assert.equal(parsed.modules.size, manifest.entries.length);
		for (const row of parsed.manifest.modules) {
			assert.ok(parsed.modules.get(row.path), `module blob for ${row.path}`);
			assert.equal(parsed.modules.get(row.path).length, row.bytes);
		}
		/* The /1 reader must refuse it up front, with a stable code and a
		 * message that says "newer format", never a length error. */
		assert.throws(
			() => firmware.parseFirmwareContainer(bytes),
			(err) => err.name === 'FirmwareError' && err.code === 'EBADMANIFEST'
				&& new RegExp(firmware.FIRMWARE_FORMAT_V2).test(err.message)
		);
	});
});

test('adapter module store: exact path, SONAME, basename, and readable misses', async () => {
	await withTmp(async (tmp) => {
		await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		const { manifest } = await install(baseOpts(tmp, translator));
		const modules = new Map();
		for (const e of manifest.entries) {
			modules.set(e.module, fs.readFileSync(path.join(tmp, 'out', e.module)));
		}
		const store = adapter.createModuleStore({ manifest, modules });
		assert.equal(adapter.resolveInstalledModule(store, '/lib/libfoo.so').entry.path, '/lib/libfoo.so');
		assert.equal(adapter.resolveInstalledModule(store, 'libfoo.so').entry.soname, 'libfoo.so');
		assert.equal(adapter.resolveInstalledModule(store, 'libbar.so.1').entry.path, '/lib/libbar.so.1');
		assert.equal(adapter.resolveInstalledModule(store, '/bin/static-prog').entry.kind, 'image');
		assert.equal(adapter.resolveInstalledModule(store, '/bin/static-prog').bytes.length, EMPTY_WASM.length);

		assert.throws(
			() => adapter.resolveInstalledModule(store, 'libmissing.so'),
			(err) => err.name === 'ModuleStoreError' && err.code === 'ENOTFOUND'
				&& /no installed module for "libmissing\.so"/.test(err.message)
		);
		assert.throws(
			() => adapter.resolveInstalledModule(adapter.createModuleStore({ manifest, modules: new Map() }), '/lib/libfoo.so'),
			(err) => err.code === 'ENOBYTES'
		);
		assert.throws(
			() => adapter.resolveInstalledModule(null, '/lib/libfoo.so'),
			(err) => err.code === 'ENOSTORE'
		);

		/* A /2 firmware store resolves through the same helper. */
		const fw = path.join(tmp, 'out.c6img');
		await install({ ...baseOpts(tmp, translator), firmware: fw });
		const v2 = firmware.parseFirmwareContainerV2(fs.readFileSync(fw));
		const fwStore = adapter.createModuleStore({ manifest: v2.manifest, modules: v2.modules });
		assert.equal(adapter.resolveInstalledModule(fwStore, 'libfoo.so').entry.kind, 'dso');
		assert.equal(adapter.resolveInstalledModule(fwStore, 'libbar.so.1').entry.kind, 'dso');
	});
});

/* ------------------------------------------------------------------------- *
 * 4. Real translator legs (skipped without X64LANG_BIN)
 * ------------------------------------------------------------------------- */
const realTest = X64LANG_BIN ? test : test.skip;

realTest('real x64lang: an Alpine musl DSO installs with --module --rtld and dlsym resolves', async () => {
	await withTmp(async (tmp) => {
		/* Pull the committed Alpine image's real musl DSO out of the image
		 * pair, so this leg translates a genuine stripped ET_DYN. */
		const imageDir = path.join(REPO, 'web', 'x64-alpine', 'image');
		const imgManifest = JSON.parse(fs.readFileSync(path.join(imageDir, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(imageDir, imgManifest.blob));
		const row = imgManifest.entries.find((e) => e.path === '/lib/ld-musl-x86_64.so.1');
		assert.ok(row, 'the committed image carries lib/ld-musl-x86_64.so.1');
		const rootfs = path.join(tmp, 'rootfs');
		await fsp.mkdir(path.join(rootfs, 'lib'), { recursive: true });
		await fsp.writeFile(path.join(rootfs, 'lib', 'ld-musl-x86_64.so.1'), blob.subarray(row.offset, row.offset + row.bytes));
		const { manifest, report } = await install({
			...baseOpts(tmp, null),
			rootfs,
			x64lang: X64LANG_BIN,
			verify: true,
			verifyCall: null,
		});
		assert.equal(report.entries, 1);
		const entry = manifest.entries[0];
		assert.equal(entry.kind, 'dso');
		assert.ok(entry.imports.includes('linux.syscall'));
		assert.ok(entry.moduleSha256 && entry.size > 0);
		assert.ok(entry.smokeVerified, `dlopen+dlsym failed: ${JSON.stringify(entry.verify)}`);
		assert.ok(entry.exports.length > 0, 'the DSO publishes dlsym-visible symbols');
	});
});

/* ------------------------------------------------------------------------- *
 * 5. c6os-app/1: one app identity, one artifact per instruction format
 *    (docs/c6os-wasm-linux-app.md §0.2)
 * ------------------------------------------------------------------------- */
const appc = await import(pathToFileURL(path.join(HERE, 'c6os-app.mjs')).href);
const { createHash } = await import('node:crypto');
const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

const APP_ID = (over = {}) => ({ name: 'libfoo', version: '1.0', abi: appc.APP_ABI, entry: null, needs: [], ...over });

const packApp = ({ app, artifacts, members }) => appc.serializeAppPackage(
	{ app, artifacts, install: { modulesDir: '/usr/lib/c6os-modules', links: [] } },
	new Map(members),
);

/* The two artifacts of one app: the same identity, different instruction sets. */
const BOTH_FORMATS = () => packApp({
	app: APP_ID(),
	artifacts: [
		{ format: 'c6wasm', path: '/lib/libfoo.so.c6wasm', module: { kind: 'dso', soname: 'libfoo.so', needed: [], memoryBytes: 67108864, tableSlots: 4096 } },
		{ format: 'x64', path: '/lib/libfoo.so' },
	],
	members: [['lib/libfoo.so.c6wasm', EMPTY_WASM], ['lib/libfoo.so', STATIC_EXEC()]],
});

/* A tar built by hand, for the refusals the writer itself can never produce. */
function rawTar(entries) {
	const chunks = [];
	for (const { name, data } of entries) {
		const h = Buffer.alloc(512, 0);
		h.write(name, 0, 100, 'utf8');
		h.write('0000644\0', 100, 8, 'latin1');
		h.write('0000000\0', 108, 8, 'latin1');
		h.write('0000000\0', 116, 8, 'latin1');
		h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
		h.write('00000000000\0', 136, 12, 'latin1');
		h.write('        ', 148, 8, 'latin1');
		h.write('0', 156, 1, 'latin1');
		h.write('ustar\0', 257, 6, 'latin1');
		h.write('00', 263, 2, 'latin1');
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
		h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
		chunks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return Buffer.concat(chunks);
}

test('c6os-app/1: manifest.json is the first member, hashes are computed, output is deterministic', () => {
	const pkgBytes = BOTH_FORMATS();
	assert.equal(pkgBytes.subarray(0, 13).toString('latin1'), 'manifest.json', 'first tar member is the manifest');
	const pkg = appc.parseAppPackage(pkgBytes);
	assert.equal(pkg.format, appc.APP_FORMAT);
	assert.equal(appc.appKey(pkg.app), 'libfoo@1.0');
	assert.equal(pkg.app.abi, appc.APP_ABI);
	const wasmRow = pkg.artifacts.find((a) => a.format === 'c6wasm');
	assert.equal(wasmRow.sha256, sha256hex(EMPTY_WASM), 'sha256 is computed from the member bytes');
	assert.equal(wasmRow.size, EMPTY_WASM.length);
	assert.deepEqual(wasmRow.module, { kind: 'dso', soname: 'libfoo.so', needed: [], memoryBytes: 67108864, tableSlots: 4096 });
	assert.deepEqual(pkg.members.get('lib/libfoo.so'), STATIC_EXEC());
	/* mtime 0, ids 0, member order = manifest order: the archive itself is
	 * reproducible, not just its manifest. */
	const again = packApp({
		app: APP_ID(),
		artifacts: pkg.artifacts,
		members: [['lib/libfoo.so.c6wasm', EMPTY_WASM], ['lib/libfoo.so', STATIC_EXEC()]],
	});
	assert.deepEqual(again, pkgBytes);
});

test('artifact selection takes the first supported format, in target preference order', () => {
	const pkg = appc.parseAppPackage(BOTH_FORMATS());
	assert.deepEqual(appc.availableFormats(pkg), ['c6wasm', 'x64']);
	assert.equal(appc.selectArtifact(pkg, ['c6wasm']).format, 'c6wasm');
	assert.equal(appc.selectArtifact(pkg, ['x64']).format, 'x64');
	assert.equal(appc.selectArtifact(pkg, ['arm64', 'c6wasm']).format, 'c6wasm');
	assert.equal(appc.selectArtifact(pkg, ['x64', 'c6wasm']).format, 'x64', 'the target order wins');
	assert.equal(appc.selectArtifact(pkg, ['c6wasm', 'x64']).format, 'c6wasm');
	assert.throws(
		() => appc.selectArtifact(pkg, ['arm64']),
		(err) => err.code === 'ENOTSUP'
			&& /no artifact for target formats \[arm64\], have \[c6wasm,x64\]/.test(err.message),
	);
	assert.deepEqual(appc.resolveTarget('c6os-wasm-linux'), { name: 'c6os-wasm-linux', supportedFormats: ['c6wasm'] });
	assert.deepEqual(appc.resolveTarget('linux-x64').supportedFormats, ['x64']);
	assert.deepEqual(appc.resolveTarget('arm64').supportedFormats, ['arm64', 'c6wasm']);
	assert.deepEqual(appc.resolveTarget(['riscv64', 'c6wasm']).supportedFormats, ['riscv64', 'c6wasm']);
});

test('the container refuses other versions, unknown formats, a bad first member and corrupt bytes', () => {
	/* A newer container is refused by name, never half-read. */
	const bumped = Buffer.from(BOTH_FORMATS());
	bumped.write('"c6os-app/2"', bumped.indexOf('"c6os-app/1"'), 'latin1');
	assert.throws(() => appc.parseAppPackage(bumped),
		(err) => err.code === 'EBADFORMAT' && /"c6os-app\/2"/.test(err.message));

	/* An unknown instruction format is a refusal, not a silently ignored artifact. */
	const unknown = Buffer.from(BOTH_FORMATS());
	unknown.write('"x65"', unknown.indexOf('"x64"'), 'latin1');
	assert.throws(() => appc.parseAppPackage(unknown),
		(err) => err.code === 'ENOTSUP' && /unknown artifact format "x65"/.test(err.message));

	/* First member must be manifest.json. */
	assert.throws(() => appc.parseAppPackage(rawTar([{ name: 'README', data: Buffer.from('hi\n') }])),
		(err) => err.code === 'EBADMANIFEST' && /first tar member must be manifest\.json/.test(err.message));

	/* Header damage is caught, not interpreted. */
	const corrupt = Buffer.from(BOTH_FORMATS());
	corrupt[0] ^= 0xff;
	assert.throws(() => appc.parseAppPackage(corrupt),
		(err) => err.code === 'EBADTAR' && /checksum mismatch/.test(err.message));

	/* A manifest naming an artifact the archive does not carry. */
	const missing = rawTar([{
		name: 'manifest.json',
		data: Buffer.from(JSON.stringify({
			format: appc.APP_FORMAT,
			app: APP_ID(),
			artifacts: [{ format: 'x64', path: '/bin/x', sha256: '0'.repeat(64), size: 1 }],
		})),
	}]);
	assert.throws(() => appc.parseAppPackage(missing),
		(err) => err.code === 'EBADTAR' && /has no tar member/.test(err.message));

	/* sha256 is verified before the bytes are used. */
	const payload = Buffer.from('PAYLOAD-0123456789-abcdef');
	const small = packApp({ app: APP_ID(), artifacts: [{ format: 'x64', path: '/bin/x' }], members: [['bin/x', payload]] });
	const tampered = Buffer.from(small);
	tampered[tampered.indexOf('PAYLOAD-0123456789-abcdef')] ^= 0x01;
	assert.throws(() => appc.selectArtifact(appc.parseAppPackage(tampered), ['x64']),
		(err) => err.code === 'EBADHASH' && /sha256/.test(err.message));
});

test('installing a package records app.format and keys the cache by it', async () => {
	await withTmp(async (tmp) => {
		const pkgPath = path.join(tmp, 'libfoo.c6app');
		await fsp.writeFile(pkgPath, BOTH_FORMATS());
		const base = {
			rootfs: pkgPath, jobs: 2, quiet: true, x64lang: path.join(tmp, 'no-x64lang'),
		};
		const wasm = await install({ ...base, out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'), target: 'c6os-wasm-linux' });
		assert.equal(wasm.report.entries, 1);
		assert.deepEqual(wasm.manifest.target, { name: 'c6os-wasm-linux', supportedFormats: ['c6wasm'] });
		assert.equal(wasm.manifest.entries[0].format, 'c6wasm');
		assert.equal(wasm.manifest.entries[0].kind, 'dso');
		assert.equal(wasm.manifest.apps[0].format, 'c6wasm');
		assert.equal(wasm.manifest.apps[0].name, 'libfoo');
		assert.equal(wasm.manifest.apps[0].version, '1.0');
		assert.equal(wasm.manifest.apps[0].abi, appc.APP_ABI);
		assert.equal(wasm.manifest.tool, 'none', 'a prebuilt-only install runs no translator');
		const dirs = fs.readdirSync(path.join(tmp, 'cache')).filter((n) => n !== '_elfs');
		assert.equal(dirs.length, 1);
		const keys = fs.readdirSync(path.join(tmp, 'cache', dirs[0]));
		assert.ok(keys.some((k) => k.startsWith('c6wasm-prebuilt-')), `cache key carries the format: ${keys}`);

		/* Second install: a cache hit, still no translator. */
		const again = await install({ ...base, out: path.join(tmp, 'out2'), cache: path.join(tmp, 'cache'), target: 'c6os-wasm-linux' });
		assert.equal(again.report.cache.hits, 1);
		assert.equal(again.report.cache.misses, 0);

		/* The same package for a real x64 target takes the other artifact, under
		 * a different cache key — one app, two artifacts, no shared hit. */
		const translator = await makeStub(tmp);
		const x64 = await install({ ...base, out: path.join(tmp, 'out3'), cache: path.join(tmp, 'cache3'), target: 'linux-x64', translator });
		assert.equal(x64.manifest.entries[0].format, 'x64');
		assert.equal(x64.manifest.apps[0].format, 'x64');
		assert.equal(x64.manifest.target.name, 'linux-x64');
		const xdirs = fs.readdirSync(path.join(tmp, 'cache3')).filter((n) => n !== '_elfs');
		const xkeys = fs.readdirSync(path.join(tmp, 'cache3', xdirs[0]));
		assert.ok(xkeys.some((k) => k.startsWith('x64-stub-')), `x64 cache key: ${xkeys}`);
	});
});

test('a package with no artifact for the target fails with -ENOTSUP and both lists', async () => {
	await withTmp(async (tmp) => {
		const p = path.join(tmp, 'x64only.c6app');
		await fsp.writeFile(p, packApp({
			app: APP_ID({ name: 'x64only' }),
			artifacts: [{ format: 'x64', path: '/bin/x' }],
			members: [['bin/x', STATIC_EXEC()]],
		}));
		await assert.rejects(
			() => install({ rootfs: p, out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'), target: 'c6os-wasm-linux', quiet: true }),
			(err) => /-ENOTSUP: x64only@1\.0: no artifact for target formats \[c6wasm\], have \[x64\]/.test(err.message),
		);
	});
});

test('needs resolve by app identity, and a missing need is failed[] rather than skipped', async () => {
	await withTmp(async (tmp) => {
		const translator = await makeStub(tmp);
		const dir = path.join(tmp, 'pkgs');
		await fsp.mkdir(dir, { recursive: true });
		const put = async (file, app, artifactPath, elf) => {
			await fsp.writeFile(path.join(dir, file), packApp({
				app,
				artifacts: [{ format: 'x64', path: artifactPath }],
				members: [[artifactPath.replace(/^\//, ''), elf]],
			}));
		};
		await put('libfoo.c6app', APP_ID({ name: 'libfoo', version: '1.0' }), '/lib/libfoo.so', DSO('libfoo.so'));
		await put('main.c6app', APP_ID({ name: 'main', version: '1.0', entry: '/bin/main.so', needs: ['libfoo@1.0'] }), '/bin/main.so', DSO('main.so'));
		await put('broken.c6app', APP_ID({ name: 'broken', version: '1.0', entry: '/bin/broken.so', needs: ['ghost@9'] }), '/bin/broken.so', DSO('broken.so'));
		const run = (out, cache) => install({
			rootfs: dir, out: path.join(tmp, out), cache: path.join(tmp, cache),
			translator, x64lang: path.join(tmp, 'no-x64lang'), jobs: 2, quiet: true, target: 'linux-x64',
		});
		const { manifest, report } = await run('out', 'cache');
		assert.equal(report.entries, 2, 'libfoo + main installed');
		assert.equal(report.failed, 1, 'only the app whose need is missing');
		assert.deepEqual(manifest.apps.map((a) => `${a.name}@${a.version}[${a.format}]`).sort(),
			['libfoo@1.0[x64]', 'main@1.0[x64]'], 'needs were resolved by identity, across packages');
		assert.equal(manifest.failed[0].code, 'ENEEDAPP');
		assert.match(manifest.failed[0].reason, /unresolved needs "ghost@9"/);
		/* The second app resolves against what the first install registered:
		 * install paths only, the installed registry is read from --out. */
		const only = path.join(tmp, 'only-main');
		await fsp.mkdir(only, { recursive: true });
		await fsp.writeFile(path.join(only, 'main.c6app'), await fsp.readFile(path.join(dir, 'main.c6app')));
		const second = await install({
			rootfs: only, out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'),
			translator, x64lang: path.join(tmp, 'no-x64lang'), jobs: 2, quiet: true, target: 'linux-x64',
		});
		assert.equal(second.manifest.failed.length, 0, 'main@1.0 resolves against the installed libfoo@1.0');
	});
});

test('one app version with two app.abis is refused as a mixed set', async () => {
	await withTmp(async (tmp) => {
		const translator = await makeStub(tmp);
		const dir = path.join(tmp, 'pkgs');
		await fsp.mkdir(dir, { recursive: true });
		await fsp.writeFile(path.join(dir, 'a.c6app'), packApp({
			app: APP_ID({ name: 'dup', version: '1.0', abi: 'c6os-linux/1' }),
			artifacts: [{ format: 'x64', path: '/lib/a.so' }], members: [['lib/a.so', DSO('a.so')]],
		}));
		await fsp.writeFile(path.join(dir, 'b.c6app'), packApp({
			app: APP_ID({ name: 'dup', version: '1.0', abi: 'c6os-linux/2' }),
			artifacts: [{ format: 'x64', path: '/lib/b.so' }], members: [['lib/b.so', DSO('b.so')]],
		}));
		const { manifest, report } = await install({
			rootfs: dir, out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'),
			translator, x64lang: path.join(tmp, 'no-x64lang'), jobs: 2, quiet: true, target: 'linux-x64',
		});
		assert.equal(report.entries, 0, 'a mixed-abi app is not installed');
		assert.equal(manifest.failed.length, 1);
		assert.equal(manifest.failed[0].code, 'EABIMIX');
		assert.match(manifest.failed[0].reason, /more than one app\.abi \(c6os-linux\/1, c6os-linux\/2\)/);
	});
});

test('--package emits a c6os-app/1 with both formats, and that package installs without a translator', async () => {
	await withTmp(async (tmp) => {
		const rootfs = path.join(tmp, 'rootfs');
		await fsp.mkdir(path.join(rootfs, 'lib'), { recursive: true });
		await fsp.writeFile(path.join(rootfs, 'lib', 'libfoo.so'), DSO('libfoo.so'));
		const translator = await makeStub(tmp);
		const pkgPath = path.join(tmp, 'out.c6app');
		const { manifest } = await install({
			rootfs, out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'),
			translator, x64lang: path.join(tmp, 'no-x64lang'), jobs: 2, quiet: true, package: pkgPath,
		});
		const pkg = appc.parseAppPackage(fs.readFileSync(pkgPath));
		assert.deepEqual(pkg.artifacts.map((a) => a.format), ['c6wasm', 'x64']);
		assert.equal(pkg.app.name, 'libfoo.so');
		assert.equal(pkg.app.abi, appc.APP_ABI);
		assert.equal(pkg.artifacts.find((a) => a.format === 'c6wasm').sha256, manifest.entries[0].moduleSha256);
		assert.equal(pkg.artifacts.find((a) => a.format === 'x64').sha256, manifest.entries[0].elfSha256);
		assert.deepEqual(pkg.artifacts.find((a) => a.format === 'c6wasm').module.kind, 'dso');

		const wasm = await install({
			rootfs: pkgPath, out: path.join(tmp, 'out2'), cache: path.join(tmp, 'cache2'),
			x64lang: path.join(tmp, 'no-x64lang'), quiet: true, target: 'c6os-wasm-linux',
		});
		assert.equal(wasm.manifest.entries[0].format, 'c6wasm');
		assert.equal(wasm.manifest.tool, 'none');

		/* More than one installed app needs an explicit --app-entry. */
		await makeRootfs(path.join(tmp, 'multi'));
		await assert.rejects(
			() => install({
				rootfs: path.join(tmp, 'multi', 'rootfs'), out: path.join(tmp, 'out3'), cache: path.join(tmp, 'cache3'),
				translator, x64lang: path.join(tmp, 'no-x64lang'), quiet: true, package: path.join(tmp, 'multi.c6app'),
			}),
			(err) => /--package needs --app-entry/.test(err.message),
		);
	});
});

test('an x64 cache entry written before app.format joined the key still hits', async () => {
	await withTmp(async (tmp) => {
		await makeRootfs(tmp);
		const translator = await makeStub(tmp);
		const first = await install(baseOpts(tmp, translator));
		assert.equal(first.report.cache.misses, 4);
		const cache = path.join(tmp, 'cache');
		let renamed = 0;
		for (const sha of fs.readdirSync(cache)) {
			if (sha === '_elfs') continue;
			const dir = path.join(cache, sha);
			for (const key of fs.readdirSync(dir)) {
				if (!key.startsWith('x64-')) continue;
				fs.renameSync(path.join(dir, key), path.join(dir, key.slice(4)));
				renamed += 1;
			}
		}
		assert.equal(renamed, 4, 'the pre-format layout is what an older installer wrote');
		const second = await install(baseOpts(tmp, translator));
		assert.equal(second.report.cache.misses, 0);
		assert.equal(second.report.cache.hits, 4);
	});
});

/* ------------------------------------------------------------------------- *
 * 6. Signing (docs/c6os-wasm-linux-app.md §8, SIGNING.md §9)
 *
 * The installer is a verification point: container signature + artifact bytes
 * before unpack, provenance in `c6os-modules/1`, optional re-check on disk.
 * `tools/c6app-manifest.mjs` is the one canonical implementation; these tests
 * sign with it and install through the real CLI.
 * ------------------------------------------------------------------------- */
const siglib = await import(pathToFileURL(path.join(HERE, 'c6app-manifest.mjs')).href);
const SIGN_CLI = path.join(HERE, 'c6app-sign.mjs');
const MKPKG = path.join(HERE, 'guest-installer', 'mkpkg.mjs');

/* Fresh publishers for this run; private keys only ever live in memory. */
const PUB = siglib.generateKeyPair();
const OTHER = siglib.generateKeyPair();

/** A trust.d directory holding anchors for the given keys. */
function trustDirWith(dir, keys) {
	fs.mkdirSync(dir, { recursive: true });
	for (const k of keys) {
		fs.writeFileSync(siglib.trustKeyPath(dir, k.keyId),
			siglib.formatTrustKey(k.rawPublicKey, { keyId: k.keyId, alg: k.alg }));
	}
	return dir;
}

/** Re-pack a container with signatures over its canonical manifest (§8.1). */
function signPackage(bytes, keys = [PUB]) {
	const pkg = siglib.readPackage(bytes, 'test-package');
	let manifest = JSON.parse(pkg.manifestText);
	for (const k of keys) manifest = siglib.addSignature(manifest, siglib.signManifest(manifest, k.privateKeyPem, { role: 'publisher' }));
	const files = new Map(pkg.members
		.filter((m) => m.type === 'file' && m.name !== 'manifest.json')
		.map((m) => [m.name, m.data]));
	return siglib.packPackage(manifest, files);
}

const runCli = (args) => spawnSync(process.execPath, args, { encoding: 'utf8' });

/** Shared install options: this suite never has a real translator. */
const sigOpts = (tmp, over = {}) => ({
	out: path.join(tmp, 'out'), cache: path.join(tmp, 'cache'),
	x64lang: path.join(tmp, 'no-x64lang'), jobs: 2, quiet: true,
	signaturePolicy: 'require', ...over,
});

test('a signed package installs with verified:true and records provenance per module', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const pkgPath = path.join(tmp, 'libfoo.signed.c6app');
		await fsp.writeFile(pkgPath, signPackage(BOTH_FORMATS()));
		const { manifest, report } = await install({ rootfs: pkgPath, trustDir: trust, ...sigOpts(tmp) });

		assert.equal(report.signature.policy, 'require');
		assert.equal(report.signature.verified, true);
		assert.equal(report.signature.signerKeyId, PUB.keyId);
		const e = manifest.entries[0];
		assert.equal(e.verified, true, '`verified` is the §8 provenance verdict');
		assert.equal(e.insecure, false);
		assert.equal(e.signerKeyId, PUB.keyId);
		assert.equal(e.signerRole, 'publisher');
		assert.match(e.digest, /^[0-9a-f]{64}$/, 'the canonical manifest digest is recorded');
		assert.equal(e.format, 'c6wasm');
		assert.equal(e.artifactSha256, sha256hex(EMPTY_WASM));
		assert.equal(e.artifactSha256, e.moduleSha256, 'a prebuilt c6wasm is installed byte for byte');
		assert.equal(manifest.apps[0].signerKeyId, PUB.keyId);
		assert.equal(manifest.signature.policy, 'require');
		assert.equal(manifest.signature.verified, true);

		/* Rule 4 + §8.4: the chosen format and the signer are the cache key. */
		const shaDir = fs.readdirSync(path.join(tmp, 'cache')).find((n) => n !== '_elfs');
		const keys = fs.readdirSync(path.join(tmp, 'cache', shaDir));
		assert.ok(keys.some((k) => k.startsWith('c6wasm-') && k.endsWith(PUB.keyId)),
			`cache key carries format + signerKeyId: ${keys}`);
	});
});

test('install <pkg> prints verified:true (CLI, subcommand form)', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const pkgPath = path.join(tmp, 'libfoo.signed.c6app');
		await fsp.writeFile(pkgPath, signPackage(BOTH_FORMATS()));
		const out = path.join(tmp, 'out');
		const r = runCli([TOOL, 'install', pkgPath, '--out', out, '--target', 'c6os-wasm-linux',
			'--signature-policy', 'require', '--trust-dir', trust]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stderr, /signature: policy require, 1 package\(s\), verified:true/);
		const report = JSON.parse(r.stdout);
		assert.equal(report.signature.verified, true);
		const written = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
		assert.equal(written.entries[0].verified, true);
		assert.equal(written.entries[0].signerKeyId, PUB.keyId);
	});
});

test('a tampered manifest byte is -EBADMSG (exit 12) and nothing is written', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const tampered = Buffer.from(signPackage(BOTH_FORMATS()));
		const at = tampered.indexOf('"version": "1.0"');
		assert.ok(at > 0, 'the manifest member carries the version field the test edits');
		tampered.write('"version": "1.9"', at, 'latin1');
		const pkgPath = path.join(tmp, 'tampered.c6app');
		await fsp.writeFile(pkgPath, tampered);
		const out = path.join(tmp, 'out');
		const r = runCli([TOOL, 'install', pkgPath, '--out', out, '--signature-policy', 'require', '--trust-dir', trust, '--quiet']);
		assert.equal(r.status, 12, `expected -EBADMSG: ${r.stderr}`);
		assert.match(r.stderr, /-EBADMSG/);
		assert.match(r.stderr, /keyId=[0-9a-f]{32} alg=ed25519/, 'the reason names the keyId and algorithm');
		assert.equal(fs.existsSync(out), false, 'a rejected package writes nothing at all');
	});
});

test('an unknown keyId is -EKEYREJECTED (exit 11) and names the key', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [OTHER]);
		const pkgPath = path.join(tmp, 'libfoo.signed.c6app');
		await fsp.writeFile(pkgPath, signPackage(BOTH_FORMATS()));
		const out = path.join(tmp, 'out');
		const r = runCli([TOOL, 'install', pkgPath, '--out', out, '--signature-policy', 'require', '--trust-dir', trust, '--quiet']);
		assert.equal(r.status, 11, `expected -EKEYREJECTED: ${r.stderr}`);
		assert.match(r.stderr, /-EKEYREJECTED/);
		assert.match(r.stderr, new RegExp(`keyId=${PUB.keyId}`));
		assert.match(r.stderr, /not in the trust store/);
		assert.equal(fs.existsSync(out), false);
	});
});

test('a missing signature under require is -ENOSIG (exit 10)', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const pkgPath = path.join(tmp, 'unsigned.c6app');
		await fsp.writeFile(pkgPath, BOTH_FORMATS());
		const out = path.join(tmp, 'out');
		const r = runCli([TOOL, 'install', pkgPath, '--out', out, '--signature-policy', 'require', '--trust-dir', trust, '--quiet']);
		assert.equal(r.status, 10, `expected -ENOSIG: ${r.stderr}`);
		assert.match(r.stderr, /-ENOSIG/);
		assert.match(r.stderr, /carries no signature/);
		assert.equal(fs.existsSync(out), false);
	});
});

test('--insecure under allow-unsigned installs and records verified:false insecure:true', async () => {
	await withTmp(async (tmp) => {
		const unsigned = path.join(tmp, 'unsigned.c6app');
		await fsp.writeFile(unsigned, BOTH_FORMATS());
		const dev = await install({
			rootfs: unsigned,
			...sigOpts(tmp, { signaturePolicy: 'allow-unsigned', insecure: true }),
		});
		assert.equal(dev.report.signature.policy, 'allow-unsigned');
		assert.equal(dev.report.signature.verified, false);
		assert.equal(dev.report.signature.insecure, true);
		assert.equal(dev.manifest.entries[0].verified, false);
		assert.equal(dev.manifest.entries[0].insecure, true);
		assert.equal(dev.manifest.entries[0].signerKeyId, null);

		/* The default policy for this host tool is allow-unsigned (a local
		 * unsigned build still installs) but it never claims verified. */
		const dflt = await install({
			rootfs: unsigned,
			...sigOpts(tmp, { signaturePolicy: null, installConf: false, out: path.join(tmp, 'out0') }),
		});
		assert.equal(dflt.report.signature.policy, 'allow-unsigned');
		assert.equal(dflt.report.signature.verified, false);
		assert.equal(dflt.report.signature.insecure, true);

		/* Even a signature that verifies is not claimed when --insecure is on. */
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const signed = path.join(tmp, 'signed.c6app');
		await fsp.writeFile(signed, signPackage(BOTH_FORMATS()));
		const pinned = await install({
			rootfs: signed, trustDir: trust,
			...sigOpts(tmp, { signaturePolicy: 'allow-unsigned', insecure: true, out: path.join(tmp, 'out2') }),
		});
		assert.equal(pinned.report.signature.verified, false);
		assert.equal(pinned.manifest.entries[0].insecure, true);

		/* --insecure is not a bypass: only allow-unsigned accepts it. */
		const out = path.join(tmp, 'out3');
		const r = runCli([TOOL, 'install', signed, '--out', out, '--signature-policy', 'require', '--insecure', '--quiet']);
		assert.equal(r.status, 2, r.stderr);
		assert.match(r.stderr, /--insecure is only allowed with --signature-policy allow-unsigned/);
		assert.equal(fs.existsSync(out), false);
	});
});

test('strict rejects one untrusted signature; require accepts the trusted one', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const pkgPath = path.join(tmp, 'two-signers.c6app');
		await fsp.writeFile(pkgPath, signPackage(BOTH_FORMATS(), [PUB, OTHER]));

		const req = await install({ rootfs: pkgPath, trustDir: trust, ...sigOpts(tmp, { out: path.join(tmp, 'out-req') }) });
		assert.equal(req.report.signature.verified, true, 'one trusted publisher suffices under require');
		assert.equal(req.manifest.entries[0].signerKeyId, PUB.keyId);

		const out = path.join(tmp, 'out-strict');
		const r = runCli([TOOL, 'install', pkgPath, '--out', out, '--signature-policy', 'strict', '--trust-dir', trust, '--quiet']);
		assert.equal(r.status, 11, `expected -EKEYREJECTED: ${r.stderr}`);
		assert.match(r.stderr, /-EKEYREJECTED/);
		assert.match(r.stderr, new RegExp(`keyId=${OTHER.keyId}`), 'strict names the untrusted key');
		assert.equal(fs.existsSync(out), false);
	});
});

test('verify-installed re-hashes the installed module and detects a modification', async () => {
	await withTmp(async (tmp) => {
		const trust = trustDirWith(path.join(tmp, 'trust.d'), [PUB]);
		const pkgPath = path.join(tmp, 'libfoo.signed.c6app');
		await fsp.writeFile(pkgPath, signPackage(BOTH_FORMATS()));
		const out = path.join(tmp, 'out');
		const inst = runCli([TOOL, 'install', pkgPath, '--out', out, '--signature-policy', 'require', '--trust-dir', trust, '--quiet']);
		assert.equal(inst.status, 0, inst.stderr);

		const ok = runCli([TOOL, 'verify-installed', 'libfoo', '--out', out, '--json']);
		assert.equal(ok.status, 0, ok.stdout + ok.stderr);
		const parsed = JSON.parse(ok.stdout);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.verified, true);
		assert.equal(parsed.signature.signerKeyId, PUB.keyId);
		assert.equal(parsed.entries[0].actualSha256, sha256hex(EMPTY_WASM));
		assert.equal(parsed.entries[0].artifactSha256, sha256hex(EMPTY_WASM));

		/* One byte changed on disk: same size, different sha256. */
		const file = path.join(out, parsed.entries[0].file);
		const modified = Buffer.from(fs.readFileSync(file));
		modified[modified.length - 1] ^= 0xff;
		fs.writeFileSync(file, modified);
		const bad = runCli([TOOL, 'verify-installed', 'libfoo', '--out', out]);
		assert.equal(bad.status, 1, bad.stdout);
		assert.match(bad.stdout, /verified:false/);
		assert.match(bad.stdout, /FAIL/);
		assert.match(bad.stdout, /recorded moduleSha256|signed artifact sha256/);

		const missing = runCli([TOOL, 'verify-installed', 'ghost', '--out', out]);
		assert.equal(missing.status, 2);
		assert.match(missing.stderr, /no installed app named "ghost"/);
	});
});

/* A tiny real wasm program: `_start` writes HELLO to fd 1 through
 * `linux.syscall` and returns 0.  Hand-encoded so the end-to-end leg needs no
 * wasm toolchain; it is a genuine module, not a hash fixture. */
const HELLO = Buffer.from('hello from c6app\n', 'utf8');
function uleb(n) {
	const out = [];
	let v = n;
	do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v);
	return Buffer.from(out);
}
function wasmSection(id, parts) {
	const body = Buffer.concat(parts);
	return Buffer.concat([Buffer.from([id]), uleb(body.length), body]);
}
function helloProgram() {
	const magic = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	/* type 0: (i64 x8) -> i64 (the syscall import); type 1: () -> i64 (_start) */
	const types = wasmSection(1, [Buffer.from([
		2, 0x60, 8, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 1, 0x7e,
		0x60, 0, 1, 0x7e,
	])]);
	const imports = wasmSection(2, [
		Buffer.from([1, 5]), Buffer.from('linux', 'latin1'),
		Buffer.from([7]), Buffer.from('syscall', 'latin1'), Buffer.from([0, 0]),
	]);
	const funcs = wasmSection(3, [Buffer.from([1, 1])]);
	const memory = wasmSection(5, [Buffer.from([1, 0, 1])]); /* 1 page, not shared */
	const exports = wasmSection(7, [
		Buffer.from([2, 6]), Buffer.from('memory', 'latin1'), Buffer.from([2, 0, 6]),
		Buffer.from('_start', 'latin1'), Buffer.from([0, 1]),
	]);
	const body = Buffer.concat([
		Buffer.from([0]),                  /* no locals */
		Buffer.from([0x42, 0x01]),         /* i64.const 1: SYS_write */
		Buffer.from([0x42, 0x01]),         /* i64.const 1: fd 1 */
		Buffer.from([0x42, 0x00]),         /* i64.const 0: message offset */
		Buffer.from([0x42, HELLO.length]), /* i64.const len */
		Buffer.from([0x42, 0, 0x42, 0, 0x42, 0, 0x42, 0]), /* four 0 args */
		Buffer.from([0x10, 0x00]),         /* call linux.syscall */
		Buffer.from([0x1a]),               /* drop its result */
		Buffer.from([0x42, 0x00]),         /* i64.const 0: exit code */
		Buffer.from([0x0b]),               /* end */
	]);
	const code = wasmSection(10, [Buffer.from([1]), uleb(body.length), body]);
	const data = wasmSection(11, [Buffer.from([1, 0, 0x41, 0x00, 0x0b]), uleb(HELLO.length), HELLO]);
	return Buffer.concat([magic, types, imports, funcs, memory, exports, code, data]);
}

/** Exec the installed module the way the loader does: `_start`, capturing write. */
function execModule(bytes) {
	const module = new WebAssembly.Module(bytes);
	let memory = null;
	const writes = [];
	const instance = new WebAssembly.Instance(module, {
		linux: {
			syscall: (...args) => {
				const [nr, fd, ptr, len] = args.map((a) => Number(a));
				if (nr === 1 && fd === 1) {
					writes.push(Buffer.from(new Uint8Array(memory.buffer, ptr, len)));
					return BigInt(len);
				}
				return -38n;
			},
		},
	});
	memory = instance.exports.memory;
	const rc = Number(instance.exports._start());
	return { rc, output: Buffer.concat(writes).toString('utf8') };
}

test('end to end: mkpkg -> c6app-sign sign -> install -> exec prints the app output', async () => {
	await withTmp(async (tmp) => {
		const wasm = helloProgram();
		const pkgDir = path.join(tmp, 'src');
		await fsp.mkdir(path.join(pkgDir, 'bin'), { recursive: true });
		await fsp.writeFile(path.join(pkgDir, 'bin', 'hello.c6wasm'), wasm);
		await fsp.writeFile(path.join(pkgDir, 'manifest.json'), `${JSON.stringify({
			format: 'c6os-app/1',
			app: { name: 'hello', version: '1.0', abi: appc.APP_ABI, entry: '/bin/hello', needs: [] },
			artifacts: [{
				format: 'c6wasm', path: '/bin/hello.c6wasm',
				module: { kind: 'program', soname: null, needed: [], memoryBytes: 65536, tableSlots: 1024 },
				sha256: sha256hex(wasm), size: wasm.length,
			}],
			install: { modulesDir: '/usr/lib/c6os-modules', links: [] },
		}, null, 2)}\n`);

		/* pack (mkpkg) -> sign (the real CLI) -> install -> exec. */
		const plain = path.join(tmp, 'hello.c6app');
		const pack = runCli([MKPKG, pkgDir, '--out', plain, '--quiet']);
		assert.equal(pack.status, 0, pack.stderr);
		assert.equal(fs.readFileSync(plain).subarray(257, 262).toString('latin1'), 'ustar');

		const keys = path.join(tmp, 'keys');
		assert.equal(runCli([SIGN_CLI, 'keygen', '--out', keys]).status, 0);
		const trust = path.join(tmp, 'trust.d');
		assert.equal(runCli([SIGN_CLI, 'trust', 'add', trust, path.join(keys, 'c6app-signing.pub')]).status, 0);
		const signed = path.join(tmp, 'hello.signed.c6app');
		const signRun = runCli([SIGN_CLI, 'sign', '--tar', plain, '--key',
			path.join(keys, 'c6app-signing.pem'), '--role', 'publisher', '--out', signed]);
		assert.equal(signRun.status, 0, signRun.stderr);

		const out = path.join(tmp, 'out');
		const inst = runCli([TOOL, 'install', signed, '--out', out, '--target', 'c6os-wasm-linux',
			'--signature-policy', 'require', '--trust-dir', trust]);
		assert.equal(inst.status, 0, inst.stderr);
		const report = JSON.parse(inst.stdout);
		assert.equal(report.signature.verified, true);
		assert.equal(report.entries, 1);
		const written = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
		assert.equal(written.entries[0].verified, true);
		assert.equal(written.entries[0].format, 'c6wasm');

		/* exec the installed bytes and read what the app wrote. */
		const installed = fs.readFileSync(path.join(out, written.entries[0].module));
		const exec = execModule(installed);
		assert.equal(exec.rc, 0);
		assert.equal(exec.output, 'hello from c6app\n');
	});
});