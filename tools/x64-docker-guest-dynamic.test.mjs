#!/usr/bin/env node
/*
 * x64-docker-guest-dynamic.test.mjs — hermetic gate for the *dynamic* image
 * path of tools/x64-docker-guest.mjs (stage D5).
 *
 * Hermetic by construction: no docker, no real x64lang, no wasm toolchain, no
 * boot.  Every "ELF" is synthesized byte by byte (Ehdr + PT_LOAD / PT_INTERP /
 * PT_DYNAMIC + a `.dynamic` array with NEEDED/SONAME), the rootfs is a real
 * directory built under a temp dir (so the tool's own guest-path/symlink rules
 * are exercised, not mocked), `--x64lang`/`--clang` are small node stubs that
 * record their argv, and `$PYTHON` is a stub that stages the lift input the
 * way fix-start-sym.py would.  One `node` run is the whole gate.
 *
 * What it pins:
 *   1. the module plan of a synthetic musl-style image: exe + the symlinked
 *      interpreter/libc are TWO modules, one of them with roles
 *      ['interp','needed'] (module identity is the real path);
 *   2. `--dry-run` prints the plan + the exact per-module x64lang/clang argv
 *      and spawns neither (the stub logs stay empty);
 *   3. a real build lifts the exe with `--program-module --table-base 4096` and
 *      each DSO with `--module --rtld --table-base 8192`, links them with the
 *      shared-memory/table contract, and installs the entry module as --out;
 *   4. `--firmware` writes a `/2` container whose `modules[]` rows the adapter's
 *      createModuleStore()/resolveInstalledModule() can load back by SONAME and
 *      by path, with the exe row as the entry (`kind: 'image'`) and every DSO
 *      under /lib/c6os/<soname>.c6wasm;
 *   5. a refused plan (missing NEEDED, >16 modules, glibc loader) exits 1 with
 *      the resolver's diagnosis BEFORE any x64lang spawn (stub log stays empty),
 *      and the JSON error payload carries the plan;
 *   6. a static entry is unchanged (no plan, direct-backend argv);
 *   7. `--backend=direct` on a dynamic image emits the D3 program image: ONE
 *      lift with `--lib` per DSO plus `--soft-mmu`/`--argv`, no clang, ONE
 *      `/2` module row for that one artifact (its `carries` names the plan
 *      modules it already holds; no fake DSO blob), and a refused lift
 *      surfacing as a lift-side diagnosis; `--lib` adds an explicit module to
 *      the plan (IR module rows) and the defaulted backend keeps that IR shape;
 *   8. the exported contract helpers (moduleTableBase/moduleFirmwarePath/
 *      x64langModuleArgs/clangModuleLinkArgs/isDynamicEntry/rootfsFs).
 *
 * Success ends with exactly: PASS <n> checks
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import {
	FIRMWARE_FORMAT_V2,
	parseFirmwareContainerV2,
} from '../web/x64-alpine/web/image-firmware.mjs';
import { createModuleStore, resolveInstalledModule } from '../web/x64-alpine/web/adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, 'x64-docker-guest.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c6x-guest-dynamic-'));
const WORK = path.join(TMP, 'work');
const RUNTIME = path.join(TMP, 'runtime');
const BIN = path.join(TMP, 'bin');
const LOG = path.join(TMP, 'spawn.log');
const PY_STUB = path.join(TMP, 'python-stub');

/* The tool reads $C6X_GUEST_WORK at *import* time (WORK_ROOT) to place the
 * stable lift-input paths; point it at the same scratch dir the child CLI gets
 * so the argv this test predicts is byte-identical to the argv it runs. */
process.env.C6X_GUEST_WORK = WORK;
const {
	MODULE_LINK_EXPORTS,
	SHARED_MEMORY_BYTES,
	SHARED_TABLE_SLOTS,
	TABLE_BASE_STRIDE,
	clangModuleLinkArgs,
	isDynamicEntry,
	moduleFirmwarePath,
	moduleTableBase,
	planModules,
	planSummary,
	resolveModulePlan,
	rootfsFs,
	stableLiftInputPath,
	x64langModuleArgs,
} = await import('./x64-docker-guest.mjs');

let checks = 0;
let failures = 0;

function check(name, cond, detail = '') {
	checks++;
	if (cond) {
		console.log(`ok   ${name}${detail ? `  (${detail})` : ''}`);
	} else {
		failures++;
		console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
	}
	return !!cond;
}

/* ------------------------------------------------------------------ *
 * ELF64 synthesizer (same fixed layout as x64-docker-dynamic.test.mjs):
 *   0x00 Ehdr64 | 0x40 Phdr64*n | PT_INTERP string | .dynamic | strings |
 *   section header table.  One PT_LOAD covers the file with
 *   vaddr = 0x400000 + offset, so the resolver's DT_STRTAB -> offset mapping
 *   runs through a real PT_LOAD.  No .symtab / .dynsym: the tool reads it as a
 *   stripped image and stages it as-is, which is what the real path does for
 *   the stock alpine binaries too.
 * ------------------------------------------------------------------ */

const ET_EXEC = 2;
const ET_DYN = 3;
const FILE_BASE = 0x400000;
const EHDR64 = 64;
const PHDR64 = 56;
const SHDR64 = 64;
const DYN64 = 16;

const align8 = (value) => (value + 7) & ~7;

function buildElf(options = {}) {
	const opt = { type: ET_DYN, machine: 62, entry: 0x1000, interp: null, needed: [], soname: null, sizePad: 0, ...options };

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
	const strtab = Buffer.concat(strParts);

	const dyn = [];
	for (const off of neededOffs) dyn.push([1, off]); // DT_NEEDED
	if (sonameOff !== null) dyn.push([14, sonameOff]); // DT_SONAME
	dyn.push([5, 0]); // DT_STRTAB (patched below)
	dyn.push([10, strLen]); // DT_STRSZ
	dyn.push([0, 0]); // DT_NULL

	const phnum = 2 + (opt.interp ? 1 : 0);
	const phoff = EHDR64;
	const phEnd = phoff + phnum * PHDR64;
	const interpBytes = opt.interp ? Buffer.from(opt.interp + '\0', 'latin1') : null;
	const interpOff = interpBytes ? phEnd : 0;
	const dynOff = align8(phEnd + (interpBytes ? interpBytes.length : 0));
	const dynBytes = dyn.length * DYN64;
	const strtabOff = dynOff + dynBytes;
	const shoff = align8(strtabOff + strtab.length);
	let total = align8(shoff + SHDR64);
	if (opt.sizePad) total = Math.max(total, opt.sizePad);
	for (const entry of dyn) if (entry[0] === 5) entry[1] = FILE_BASE + strtabOff;

	const buf = Buffer.alloc(total);
	buf[0] = 0x7f;
	buf[1] = 0x45;
	buf[2] = 0x4c;
	buf[3] = 0x46;
	buf[4] = 2; // ELF64
	buf[5] = 1; // little-endian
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
	buf.writeUInt16LE(1, 60);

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

	if (interpBytes) interpBytes.copy(buf, interpOff);
	let dynAt = dynOff;
	for (const [tag, value] of dyn) {
		buf.writeBigInt64LE(BigInt(tag), dynAt);
		buf.writeBigUInt64LE(BigInt(value), dynAt + 8);
		dynAt += DYN64;
	}
	strtab.copy(buf, strtabOff);
	return buf;
}

/* ------------------------------------------------------------------ *
 * rootfs fixtures: a real directory tree, so symlinks/realpath are the
 * tool's own guest-rooted implementation.
 * ------------------------------------------------------------------ */

function makeImage(name, files, links = {}) {
	const root = path.join(TMP, name);
	for (const [guestPath, bytes] of Object.entries(files)) {
		const host = path.join(root, guestPath.replace(/^\//, ''));
		fs.mkdirSync(path.dirname(host), { recursive: true });
		fs.writeFileSync(host, bytes);
	}
	for (const [guestPath, target] of Object.entries(links)) {
		const host = path.join(root, guestPath.replace(/^\//, ''));
		fs.mkdirSync(path.dirname(host), { recursive: true });
		fs.symlinkSync(target, host);
	}
	return root;
}

const INTERP = '/lib/ld-musl-x86_64.so.1';
const LIBC = 'libc.musl-x86_64.so.1';

/** The alpine:3.22 /bin/busybox shape: PT_INTERP -> symlink -> the same libc
 * file that is also DT_NEEDED. */
function muslImage(name = 'musl-img', extraFiles = {}, needed = [LIBC]) {
	return makeImage(
		name,
		{
			'/bin/app': buildElf({ type: ET_DYN, interp: INTERP, needed }),
			'/lib/libc.musl-x86_64.so.1': buildElf({ type: ET_DYN, soname: LIBC }),
			'/etc/motd': Buffer.from('dynamic\n'),
			...extraFiles,
		},
		{ '/lib/ld-musl-x86_64.so.1': LIBC }
	);
}

/* ------------------------------------------------------------------ *
 * tool stubs: x64lang, clang, python (fix-start-sym).  Every spawn is
 * appended to $STUB_LOG so a test can assert "never spawned".
 * ------------------------------------------------------------------ */

const X64LANG_STUB = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'x64lang', args }) + '\n');
/* the stamp's provenance probe (x64lang --version) writes no output file */
if (!args.includes('-o')) { process.stdout.write('x64lang 0.4.0-m3 (stub)\n'); process.exit(0); }
const out = args[args.indexOf('-o') + 1];
if (!out) { process.stderr.write('x64lang stub: no -o\n'); process.exit(2); }
if (process.env.STUB_X64LANG_FAIL && args.some((a) => a.includes(process.env.STUB_X64LANG_FAIL))) {
  process.stderr.write('x64lang stub: forced failure\n');
  process.exit(1);
}
fs.writeFileSync(out, '; stub IR for ' + JSON.stringify(args) + '\n');
`;

const CLANG_STUB = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool: 'clang', args }) + '\n');
const out = args[args.indexOf('-o') + 1];
if (!out) { process.stderr.write('clang stub: no -o\n'); process.exit(2); }
fs.writeFileSync(out, 'c6wasm-stub:' + require('path').basename(out));
`;

const PYTHON_STUB = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
/* fix-start-sym.py <in> <out>: stage the input as-is (a stripped ELF) */
fs.copyFileSync(args[0], args[1]);
`;

function writeStubs() {
	fs.mkdirSync(BIN, { recursive: true });
	for (const [name, source] of [['x64lang', X64LANG_STUB], ['clang', CLANG_STUB], [PY_STUB, PYTHON_STUB]]) {
		const target = path.isAbsolute(name) ? name : path.join(BIN, name);
		fs.writeFileSync(target, source, { mode: 0o755 });
		fs.chmodSync(target, 0o755);
	}
	fs.mkdirSync(RUNTIME, { recursive: true });
	for (const file of ['x64_runtime.c', 'x64_mmu.c', 'x64_rtld.c']) fs.writeFileSync(path.join(RUNTIME, file), `/* ${file} */\n`);
}

function spawnLog() {
	if (!fs.existsSync(LOG)) return [];
	return fs
		.readFileSync(LOG, 'utf8')
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
}

function resetLog() {
	fs.writeFileSync(LOG, '');
}

function runCli(argv) {
	return spawnSync(
		process.execPath,
		[TOOL, '--rootfs', argv.rootfs, '--exe', '/bin/app', '--x64lang', path.join(BIN, 'x64lang'), '--clang', path.join(BIN, 'clang'), '--runtime-dir', RUNTIME, ...argv.args],
		{
			encoding: 'utf8',
			timeout: 120000,
			env: {
				...process.env,
				PYTHON: PY_STUB,
				C6X_GUEST_WORK: WORK,
				STUB_LOG: LOG,
				STUB_X64LANG_FAIL: argv.failLift || '',
			},
		}
	);
}

function jsonOf(result) {
	const text = String(result.stdout || '').trim();
	if (!text) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/* ------------------------------------------------------------------ *
 * 0. exported contract helpers (no child process)
 * ------------------------------------------------------------------ */

check('moduleTableBase(0) is the first window (4096)', moduleTableBase(0) === 4096, String(moduleTableBase(0)));
check('moduleTableBase steps by TABLE_BASE_STRIDE', moduleTableBase(2) - moduleTableBase(1) === TABLE_BASE_STRIDE, `${moduleTableBase(1)} -> ${moduleTableBase(2)}`);
check('TABLE_BASE_STRIDE is 4096 (installs.mjs contract)', TABLE_BASE_STRIDE === 4096 && SHARED_TABLE_SLOTS === TABLE_BASE_STRIDE * 65, String(SHARED_TABLE_SLOTS));
check('SHARED_MEMORY_BYTES is 1 GiB (installs.mjs contract)', SHARED_MEMORY_BYTES === 1073741824, String(SHARED_MEMORY_BYTES));

check(
	'x64langModuleArgs: the main program is a --program-module with its table window',
	JSON.stringify(x64langModuleArgs({ elf: '/e/app', out: '/w/0.ll', tableBase: 4096, kind: 'exe' })) ===
		JSON.stringify(['/e/app', '--backend=ir', '-o', '/w/0.ll', '--program-module', '--table-base', '4096']),
	JSON.stringify(x64langModuleArgs({ elf: '/e/app', out: '/w/0.ll', tableBase: 4096, kind: 'exe' }))
);
check(
	'x64langModuleArgs: a DSO is --module --rtld with its table window',
	JSON.stringify(x64langModuleArgs({ elf: '/e/lib.so', out: '/w/1.ll', tableBase: 8192, kind: 'dso' })) ===
		JSON.stringify(['/e/lib.so', '--backend=ir', '-o', '/w/1.ll', '--module', '--rtld', '--table-base', '8192']),
	JSON.stringify(x64langModuleArgs({ elf: '/e/lib.so', out: '/w/1.ll', tableBase: 8192, kind: 'dso' }))
);
const linkArgs = clangModuleLinkArgs({ ll: '/w/1.ll', out: '/w/1.c6wasm', tableBase: 8192, runtimeDir: RUNTIME });
check('clangModuleLinkArgs imports memory and table', linkArgs.includes('-Wl,--import-memory') && linkArgs.includes('-Wl,--import-table'));
check('clangModuleLinkArgs pins the module table window', linkArgs.includes('-Wl,--table-base=8192'), JSON.stringify(linkArgs.filter((a) => a.startsWith('-Wl,--table-base'))));
check('clangModuleLinkArgs pins the shared memory size', linkArgs.includes('-Wl,--initial-memory=1073741824') && linkArgs.includes('-Wl,--max-memory=1073741824'));
check('clangModuleLinkArgs defines X64_RTLD/X64_LINUX_ABI', linkArgs.includes('-DX64_RTLD=1') && linkArgs.includes('-DX64_LINUX_ABI=1'));
check(
	'clangModuleLinkArgs exports the runtime symbol set',
	MODULE_LINK_EXPORTS.every((name) => linkArgs.includes(`-Wl,--export-if-defined=${name}`)) && linkArgs.includes('-Wl,--no-entry'),
	`${MODULE_LINK_EXPORTS.length} exports`
);
check(
	'clangModuleLinkArgs links both runtime sources',
	linkArgs.includes(path.join(RUNTIME, 'x64_runtime.c')) && linkArgs.includes(path.join(RUNTIME, 'x64_rtld.c'))
);
check('isDynamicEntry: PT_INTERP is dynamic', isDynamicEntry({ interpreter: INTERP, needed: [] }) === true);
check('isDynamicEntry: DT_NEEDED alone is dynamic', isDynamicEntry({ interpreter: null, needed: ['libz.so.1'] }) === true);
check('isDynamicEntry: static is not dynamic', isDynamicEntry({ interpreter: null, needed: [] }) === false);
check(
	'moduleFirmwarePath: DSO under /lib/c6os/<soname>.c6wasm',
	moduleFirmwarePath({ kind: 'dso', soname: 'libfoo.so.1', guestPath: '/usr/lib/libfoo.so.1.2' }) === '/lib/c6os/libfoo.so.1.c6wasm',
	moduleFirmwarePath({ kind: 'dso', soname: 'libfoo.so.1', guestPath: '/usr/lib/libfoo.so.1.2' })
);
check('moduleFirmwarePath: the entry keeps its guest path', moduleFirmwarePath({ kind: 'exe', soname: null, guestPath: '/bin/app' }) === '/bin/app');

/* rootfsFs: the fsLike the resolver gets, guest-rooted, symlinks resolved
 * inside the image and never against the host. */
const fsProbeImage = muslImage('fs-probe');
const probeFs = rootfsFs(fsProbeImage);
check('rootfsFs.readlink answers the link target', probeFs.readlink(INTERP) === LIBC, String(probeFs.readlink(INTERP)));
check('rootfsFs.realpath resolves inside the image', probeFs.realpath(INTERP) === '/lib/libc.musl-x86_64.so.1', String(probeFs.realpath(INTERP)));
check('rootfsFs.exists is false for a missing path', probeFs.exists('/lib/nope.so') === false);
check('rootfsFs.listDir lists /lib', (probeFs.listDir('/lib') || []).includes('libc.musl-x86_64.so.1'), JSON.stringify(probeFs.listDir('/lib')));
check('rootfsFs.readFile returns the bytes', Buffer.isBuffer(probeFs.readFile('/bin/app')) && probeFs.readFile('/bin/app').length > 0);
check('rootfsFs never escapes the root', probeFs.readFile('/../../etc/passwd') === null, 'guest-absolute paths only');

/* the resolver directly, on the same fsLike the tool builds (no spawn) */
check('resolveModulePlan is exported for the CLI path', typeof resolveModulePlan === 'function');
check('planModules is exported', typeof planModules === 'function');
check('planSummary is exported', typeof planSummary === 'function');

writeStubs();

/* the tool's own resolver pass over the same image */
const planProbe = resolveModulePlan({ rootfs: fsProbeImage, entryGuestPath: '/bin/app', libPaths: [], libs: [] });
check('plan: two modules (exe + the symlinked interpreter/libc)', planProbe.plan.ok && planProbe.plan.modules.length === 2, JSON.stringify(planProbe.plan.modules.map((m) => m.guestPath)));
check(
	'plan: the interpreter and the NEEDED libc are ONE module with both roles',
	planProbe.plan.modules[1].roles.includes('interp') && planProbe.plan.modules[1].roles.includes('needed'),
	JSON.stringify(planProbe.plan.modules[1]?.roles)
);
check('plan: module 0 is the entry', planProbe.plan.modules[0].guestPath === '/bin/app', planProbe.plan.modules[0]?.guestPath);

/* ------------------------------------------------------------------ *
 * 1. --dry-run: the plan + the exact argv, nothing spawned
 * ------------------------------------------------------------------ */

resetLog();
const dryImage = muslImage('dry-img');
let result = runCli({ rootfs: dryImage, args: ['--dry-run', '--json'] });
let summary = jsonOf(result);
let stderr = String(result.stderr || '');
check('dry-run exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-400)}`);
check('dry-run never spawns x64lang or clang', spawnLog().length === 0, JSON.stringify(spawnLog()));
check('dry-run reports the dynamic plan', summary?.dynamic === true && summary?.plan?.moduleCount === 2, JSON.stringify(summary?.plan?.moduleCount));
check('dry-run plan carries the resolver table', /dynamic plan|module 0/.test(stderr) && /16 modules x 16 MiB|hard limits/.test(stderr), stderr.slice(0, 200));
check('dry-run exe names PT_INTERP', summary?.exe?.interpreter === INTERP, JSON.stringify(summary?.exe?.interpreter));
check('dry-run argv has one entry per module', summary?.argv?.length === 2, JSON.stringify(summary?.argv?.length));
check(
	'dry-run exe argv is a --program-module at table 4096',
	JSON.stringify(summary?.argv?.[0]?.x64lang?.slice(1)) === JSON.stringify(['--backend=ir', '-o', summary?.argv?.[0]?.x64lang?.[3], '--program-module', '--table-base', '4096']) &&
		summary?.argv?.[0]?.tableBase === 4096,
	JSON.stringify(summary?.argv?.[0]?.x64lang)
);
check(
	'dry-run DSO argv is --module --rtld at table 8192',
	summary?.argv?.[1]?.x64lang?.includes('--module') && summary?.argv?.[1]?.x64lang?.includes('--rtld') && summary?.argv?.[1]?.x64lang?.includes('8192'),
	JSON.stringify(summary?.argv?.[1]?.x64lang)
);
check(
	'dry-run argv names the stable lift input for the module content',
	summary?.argv?.[0]?.elf === stableLiftInputPath(summary?.plan?.modules?.[0]?.elfSha256),
	`${summary?.argv?.[0]?.elf} vs ${stableLiftInputPath(summary?.plan?.modules?.[0]?.elfSha256)}`
);
check('dry-run module rows carry roles + firmware paths', summary?.plan?.modules?.[1]?.firmwarePath === '/lib/c6os/libc.musl-x86_64.so.1.c6wasm', JSON.stringify(summary?.plan?.modules?.[1]?.firmwarePath));
check(
	'dry-run clang argv is per module, with the table window',
	summary?.argv?.[1]?.clang?.includes('-Wl,--table-base=8192') && summary?.argv?.[1]?.clang?.[0] === '--target=wasm32',
	JSON.stringify(summary?.argv?.[1]?.clang?.slice(0, 3))
);

/* ------------------------------------------------------------------ *
 * 2. real build: two lifts, two links, entry installed as --out
 * ------------------------------------------------------------------ */

resetLog();
const outDir = path.join(TMP, 'out');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'guest.wasm');
result = runCli({ rootfs: dryImage, args: ['--json', '--out', outFile] });
summary = jsonOf(result);
stderr = String(result.stderr || '');
const log = spawnLog();
/* the stamp's provenance probe (`x64lang --version`) is not a lift */
const lifts = log.filter((entry) => entry.tool === 'x64lang' && !entry.args.includes('--version'));
const links = log.filter((entry) => entry.tool === 'clang');
check('build probes the compiler identity for the stamp', log.some((e) => e.tool === 'x64lang' && e.args.includes('--version')), JSON.stringify(log.map((e) => e.args[0])));
check('build exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-500)}`);
check('build spawns one x64lang per module', lifts.length === 2, JSON.stringify(lifts.map((l) => l.args)));
check('build spawns one clang per module', links.length === 2, JSON.stringify(links.map((l) => l.args[0])));
check('build lifts the entry first', /--program-module/.test(lifts[0]?.args.join(' ') || ''), JSON.stringify(lifts[0]?.args));
check('build lifts the DSO as a module', lifts[1]?.args.includes('--module') && lifts[1]?.args.includes('--rtld'), JSON.stringify(lifts[1]?.args));
check(
	'build never mixes the module flags',
	!lifts[0]?.args.includes('--module') && !lifts[1]?.args.includes('--program-module'),
	JSON.stringify({ l0: lifts[0]?.args, l1: lifts[1]?.args })
);
check('build uses the IR backend for every module', lifts.every((l) => l.args.includes('--backend=ir')));
check('build table bases are 4096 then 8192', lifts[0]?.args.includes('4096') && lifts[1]?.args.includes('8192'), JSON.stringify(lifts.map((l) => l.args.slice(-3))));
check('build writes the entry module as --out', fs.existsSync(outFile) && fs.readFileSync(outFile).toString().startsWith('c6wasm-stub:'), fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8').slice(0, 40) : 'missing');
check('build installs the stamp sidecar', fs.existsSync(`${outFile}.stamp.json`), `${outFile}.stamp.json`);
check(
	'build summary carries per-module bytes/sha and argv',
	summary?.plan?.modules?.length === 2 && summary.plan.modules.every((m) => m.moduleBytes > 0 && /^[0-9a-f]{64}$/.test(m.moduleSha256)),
	JSON.stringify(summary?.plan?.modules?.map((m) => ({ b: m.moduleBytes, s: m.moduleSha256?.slice(0, 8) })))
);
check('build summary backend is modules', summary?.build?.backend?.used === 'modules', JSON.stringify(summary?.build?.backend?.used));
let stamp = null;
try {
	stamp = JSON.parse(fs.readFileSync(`${outFile}.stamp.json`, 'utf8'));
} catch {
	stamp = null;
}
check('build stamp records the module table', stamp?.backend?.modules?.length === 2, JSON.stringify(stamp?.backend?.modules));
check(
	'build stderr prints the module table and the plan',
	/module\s+\[1\/2\] exe \/bin\/app/.test(stderr) && /c6os\/libc\.musl-x86_64\.so\.1\.c6wasm/.test(stderr),
	stderr.split('\n').filter((l) => l.includes('module')).slice(0, 3).join(' | ')
);

/* ------------------------------------------------------------------ *
 * 3. --firmware: a /2 container the adapter can read back
 * ------------------------------------------------------------------ */

resetLog();
const fwFile = path.join(outDir, 'guest.c6img.gz');
result = runCli({ rootfs: dryImage, args: ['--json', '--out', path.join(outDir, 'guest-fw.wasm'), '--firmware', fwFile, '--gzip'] });
summary = jsonOf(result);
stderr = String(result.stderr || '');
check('firmware build exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-500)}`);
check('firmware file exists', fs.existsSync(fwFile));
check('--gzip writes the entry module gz', fs.existsSync(`${path.join(outDir, 'guest-fw.wasm')}.gz`));
check('firmware summary is /2', summary?.firmware?.format === FIRMWARE_FORMAT_V2, JSON.stringify(summary?.firmware?.format));
check('firmware summary counts the modules', summary?.firmware?.modules === 2, JSON.stringify(summary?.firmware?.modules));
check(
	'firmware summary lists the entry + the DSO path',
	JSON.stringify(summary?.firmware?.moduleTable?.map((row) => row.path)) ===
		JSON.stringify(['/bin/app', '/lib/c6os/libc.musl-x86_64.so.1.c6wasm']),
	JSON.stringify(summary?.firmware?.moduleTable?.map((row) => row.path))
);

let parsed = null;
try {
	parsed = parseFirmwareContainerV2(gunzipSync(fs.readFileSync(fwFile)));
} catch (err) {
	check('firmware parses as a /2 container', false, err.message);
}
check('firmware parses as a /2 container', parsed?.manifest?.format === FIRMWARE_FORMAT_V2, JSON.stringify(parsed?.manifest?.format));
check('firmware manifest keeps the rootfs entries', (parsed?.manifest?.entries ?? []).some((e) => e.path === '/bin/app'), JSON.stringify(parsed?.manifest?.entries?.length));
check('firmware manifest has the modules[] table', Array.isArray(parsed?.manifest?.modules) && parsed.manifest.modules.length === 2, JSON.stringify(parsed?.manifest?.modules?.length));
const rows = parsed?.manifest?.modules ?? [];
check('firmware entry row is kind image at the guest path', rows[0]?.path === '/bin/app' && rows[0]?.kind === 'image', JSON.stringify(rows[0] && { p: rows[0].path, k: rows[0].kind }));
check('firmware DSO row is kind dso under /lib/c6os', rows[1]?.path === '/lib/c6os/libc.musl-x86_64.so.1.c6wasm' && rows[1]?.kind === 'dso', JSON.stringify(rows[1] && { p: rows[1].path, k: rows[1].kind }));
check('firmware DSO row keeps the SONAME', rows[1]?.soname === LIBC, JSON.stringify(rows[1]?.soname));
check('firmware rows carry tableBase 4096/8192', rows[0]?.tableBase === 4096 && rows[1]?.tableBase === 8192, JSON.stringify(rows.map((r) => r.tableBase)));
check(
	'firmware rows carry sha256 + elfSha256 as 64 lowercase hex',
	rows.every((r) => /^[0-9a-f]{64}$/.test(r.sha256) && /^[0-9a-f]{64}$/.test(r.elfSha256)),
	JSON.stringify(rows.map((r) => ({ s: r.sha256?.slice(0, 8), e: r.elfSha256?.slice(0, 8) })))
);
check(
	'firmware rows carry a contiguous modules blob',
	rows.length === 2 && rows[0]?.offset === 0 && rows[1]?.offset === rows[0]?.bytes && parsed?.modulesBlob?.length === rows[0].bytes + rows[1].bytes,
	JSON.stringify(rows.map((r) => ({ o: r.offset, b: r.bytes })))
);
check(
	'firmware modulesBlob bytes are the linked modules',
	parsed?.modulesBlob?.subarray(rows[1].offset, rows[1].offset + rows[1].bytes).toString() === 'c6wasm-stub:module-1.c6wasm',
	parsed?.modulesBlob?.subarray(rows[1].offset, rows[1].offset + rows[1].bytes).toString()
);

/* the adapter (unmodified) reads the manifest back */
let adapterOk = false;
try {
	const modules = new Map();
	for (const row of rows) modules.set(row.module || row.path, parsed.modulesBlob.subarray(row.offset, row.offset + row.bytes));
	const store = createModuleStore({ manifest: parsed.manifest, modules, modulesBlob: parsed.modulesBlob });
	const bySoname = resolveInstalledModule(store, LIBC);
	const byPath = resolveInstalledModule(store, '/lib/c6os/libc.musl-x86_64.so.1.c6wasm');
	const byBasename = resolveInstalledModule(store, 'libc.musl-x86_64.so.1');
	adapterOk =
		bySoname.entry.kind === 'dso' &&
		bySoname.entry.tableBase === 8192 &&
		byPath.entry === bySoname.entry &&
		byBasename.entry === bySoname.entry &&
		bySoname.bytes.length === rows[1].bytes &&
		resolveInstalledModule(store, '/bin/app').entry.kind === 'image';
} catch (err) {
	adapterOk = false;
	check('adapter resolves the installed modules', false, err.message);
}
check('adapter resolveInstalledModule finds the DSO by SONAME, path and basename', adapterOk);

/* ------------------------------------------------------------------ *
 * 4. refused plans: exit 1 with the diagnosis, no x64lang spawn
 * ------------------------------------------------------------------ */

function refusedCase(name, image, expect) {
	resetLog();
	const res = runCli({ rootfs: image, args: ['--json', '--out', path.join(outDir, `${name}.wasm`)] });
	const body = jsonOf(res);
	const text = `${String(res.stderr || '')}${String(res.stdout || '')}`;
	check(`${name}: exits 1`, res.status === 1, `exit ${res.status}: ${text.slice(-300)}`);
	check(`${name}: reports EDYNAMICPLAN`, body?.code === 'EDYNAMICPLAN', JSON.stringify(body?.code));
	const diagnosed = `${body?.error ?? ''}\n${JSON.stringify(body?.plan?.errors ?? [])}`;
	check(`${name}: names the offender`, expect.test(diagnosed), diagnosed.slice(0, 300));
	check(`${name}: JSON payload carries the refused plan`, body?.plan?.ok === false && (body?.plan?.errors?.length ?? 0) > 0, JSON.stringify(body?.plan?.errors?.slice(0, 2)));
	check(`${name}: never spawns x64lang`, spawnLog().filter((e) => e.tool === 'x64lang').length === 0, JSON.stringify(spawnLog()));
	return text;
}

const missingImage = muslImage('missing-img', {}, [LIBC, 'libz.so.1']);
const missingText = refusedCase('missing-needed', missingImage, /libz\.so\.1|missing/i);
check('missing-needed: stderr prints the REFUSED plan table', /REFUSED/.test(missingText) && /error:/.test(missingText), missingText.slice(0, 300));

const tooManyFiles = {};
const tooManyNeeded = [];
for (let i = 0; i < 65; i += 1) {
	const soname = `libm${i}.so`;
	tooManyNeeded.push(soname);
	tooManyFiles[`/lib/${soname}`] = buildElf({ type: ET_DYN, soname });
}
const tooManyImage = makeImage('too-many-img', {
	'/bin/app': buildElf({ type: ET_DYN, needed: tooManyNeeded }),
	...tooManyFiles,
});
const tooManyText = refusedCase('too-many-modules', tooManyImage, /too many|64/i);
check('too-many-modules: says the 64-module limit', /64/.test(tooManyText), tooManyText.slice(0, 200));

const glibcImage = makeImage(
	'glibc-img',
	{
		'/bin/app': buildElf({ type: ET_DYN, interp: '/lib64/ld-linux-x86-64.so.2', needed: ['libc.so.6'] }),
		'/lib/libc.so.6': buildElf({ type: ET_DYN, soname: 'libc.so.6' }),
	},
	{ '/lib64/ld-linux-x86-64.so.2': '/lib/libc.so.6' }
);
refusedCase('glibc', glibcImage, /glibc/i);

/* ------------------------------------------------------------------ *
 * 5. static entry: unchanged (no plan, direct-backend argv)
 * ------------------------------------------------------------------ */

const staticImage = makeImage('static-img', {
	'/bin/app': buildElf({ type: ET_EXEC, entry: 0x401000, needed: [] }),
	'/etc/motd': Buffer.from('static\n'),
});
resetLog();
result = runCli({ rootfs: staticImage, args: ['--dry-run', '--json'] });
summary = jsonOf(result);
check('static dry-run exits 0', result.status === 0, `exit ${result.status}: ${String(result.stderr || '').slice(-300)}`);
check('static dry-run has no plan', summary?.plan === null, JSON.stringify(summary?.plan));
check('static dry-run keeps the direct-backend argv', summary?.argv?.[0]?.x64lang?.includes('--backend=direct') && summary?.argv?.[0]?.kind === 'exe', JSON.stringify(summary?.argv?.[0]?.x64lang));
check('static dry-run spawns nothing', spawnLog().length === 0, JSON.stringify(spawnLog()));

/* ------------------------------------------------------------------ *
 * 6. overrides: --backend=direct emits the D3 program image, --lib adds a module
 * ------------------------------------------------------------------ */

/* 6a. the printed command line: ONE direct lift, --lib per DSO in plan order,
 *     --soft-mmu + --argv, and nothing spawned by --dry-run. */
resetLog();
result = runCli({ rootfs: dryImage, args: ['--backend=direct', '--dry-run', '--json'] });
summary = jsonOf(result);
stderr = String(result.stderr || '');
const directArgv = summary?.argv?.[0]?.x64lang ?? [];
check('direct dry-run exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-400)}`);
check('direct dry-run spawns no compiler', spawnLog().length === 0, JSON.stringify(spawnLog()));
check('direct dry-run prints ONE program lift, not one per module', summary?.argv?.length === 1, JSON.stringify(summary?.argv?.length));
check('direct dry-run uses --backend=direct', directArgv.includes('--backend=direct'), JSON.stringify(directArgv));
check('direct dry-run passes --soft-mmu (the multi-module window table)', directArgv.includes('--soft-mmu'), JSON.stringify(directArgv));
check(
	'direct dry-run passes --lib once per DSO, in plan order',
	JSON.stringify(directArgv.filter((a, i) => directArgv[i - 1] === '--lib')) ===
		JSON.stringify([stableLiftInputPath(summary?.plan?.modules?.[1]?.elfSha256)]),
	JSON.stringify(directArgv)
);
check('direct dry-run bakes --argv', directArgv.includes('--argv') && directArgv[directArgv.indexOf('--argv') + 1] === 'app', JSON.stringify(directArgv.slice(-6)));
check('direct dry-run names the DSOs the one image covers', summary?.argv?.[0]?.covers?.length === 2, JSON.stringify(summary?.argv?.[0]?.covers));

/* 6b. the real build: one x64lang spawn, no clang, --out is the program image,
 *     and the plan's DSO is carried inside it rather than rowed as a blob. */
resetLog();
const directOut = path.join(outDir, 'guest-direct.wasm');
result = runCli({ rootfs: dryImage, args: ['--backend=direct', '--json', '--out', directOut] });
summary = jsonOf(result);
stderr = String(result.stderr || '');
const directLog = spawnLog();
const directLifts = directLog.filter((entry) => entry.tool === 'x64lang' && !entry.args.includes('--version'));
check('direct build exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-500)}`);
check('direct build spawns exactly one x64lang lift', directLifts.length === 1, JSON.stringify(directLifts.map((l) => l.args)));
check('direct build spawns no clang', directLog.filter((e) => e.tool === 'clang').length === 0, JSON.stringify(directLog.map((e) => e.tool)));
check(
	'the one lift covers the program: entry + --lib DSO',
	directLifts[0]?.args[0] === stableLiftInputPath(summary?.plan?.modules?.[0]?.elfSha256) &&
		directLifts[0]?.args.includes('--lib') &&
		directLifts[0]?.args[directLifts[0]?.args.indexOf('--lib') + 1] === stableLiftInputPath(summary?.plan?.modules?.[1]?.elfSha256),
	JSON.stringify(directLifts[0]?.args)
);
check('direct build writes the program image as --out', fs.existsSync(directOut) && fs.readFileSync(directOut, 'utf8').startsWith('; stub IR'), fs.existsSync(directOut) ? fs.readFileSync(directOut, 'utf8').slice(0, 40) : 'missing');
check('direct build reports used backend direct-modules', summary?.build?.backend?.used === 'direct-modules', JSON.stringify(summary?.build?.backend?.used));
check(
	'direct build gives the entry the image bytes and marks the DSO as carried',
	summary?.plan?.modules?.length === 2 &&
		summary.plan.modules[0].moduleBytes === fs.statSync(directOut).size &&
		/^[0-9a-f]{64}$/.test(summary.plan.modules[0].moduleSha256) &&
		summary.plan.modules[0].carriedBy === null &&
		summary.plan.modules[1].moduleBytes === null &&
		summary.plan.modules[1].moduleSha256 === null &&
		summary.plan.modules[1].carriedBy === '/bin/app',
	JSON.stringify(summary?.plan?.modules?.map((m) => ({ b: m.moduleBytes, c: m.carriedBy })))
);
check(
	'direct build logs ONE module row and what the image carries',
	/ONE module row: \/bin\/app carries 1 plan module/.test(stderr) &&
		/-> 1 module row \(the image carries 2 module\(s\)\)/.test(stderr),
	stderr.split('\n').filter((l) => /module row/.test(l)).join(' | ')
);

/* 6c. `/2` firmware: ONE row for the one artifact, `carries` naming the plan
 *     modules inside it; the adapter resolves the entry and does not pretend
 *     the DSO has a blob of its own. */
resetLog();
const directFw = path.join(outDir, 'guest-direct.c6img.gz');
result = runCli({ rootfs: dryImage, args: ['--backend=direct', '--json', '--out', path.join(outDir, 'guest-direct-fw.wasm'), '--firmware', directFw] });
summary = jsonOf(result);
stderr = String(result.stderr || '');
check('direct firmware build exits 0', result.status === 0, `exit ${result.status}: ${stderr.slice(-500)}`);
check(
	'direct firmware summary has ONE row that carries both plan modules',
	summary?.firmware?.modules === 1 &&
		summary?.firmware?.moduleTable?.length === 1 &&
		summary?.firmware?.moduleTable?.[0]?.path === '/bin/app' &&
		JSON.stringify(summary?.firmware?.moduleTable?.[0]?.carries) ===
			JSON.stringify(['/bin/app', '/lib/c6os/libc.musl-x86_64.so.1.c6wasm']) &&
		summary?.firmware?.carried === 1,
	JSON.stringify({ n: summary?.firmware?.modules, tbl: summary?.firmware?.moduleTable, carried: summary?.firmware?.carried })
);
let directParsed = null;
try {
	directParsed = parseFirmwareContainerV2(gunzipSync(fs.readFileSync(directFw)));
} catch (err) {
	check('direct firmware parses as a /2 container', false, err.message);
}
const directRows = directParsed?.manifest?.modules ?? [];
check('direct firmware parses as a /2 container with one row', directParsed?.manifest?.format === FIRMWARE_FORMAT_V2 && directRows.length === 1, JSON.stringify(directParsed?.manifest?.format));
check(
	'the one row is the whole modules blob and records what it carries',
	directRows[0]?.offset === 0 &&
		directRows[0]?.bytes === directParsed?.modulesBlob?.length &&
		JSON.stringify(directRows[0]?.carries) ===
			JSON.stringify(['/bin/app', '/lib/c6os/libc.musl-x86_64.so.1.c6wasm']),
	JSON.stringify({ o: directRows[0]?.offset, b: directRows[0]?.bytes, blob: directParsed?.modulesBlob?.length, c: directRows[0]?.carries })
);
let directAdapterOk = false;
let directDsoMiss = null;
try {
	const modules = new Map();
	for (const row of directRows) modules.set(row.module || row.path, directParsed.modulesBlob.subarray(row.offset, row.offset + row.bytes));
	const store = createModuleStore({ manifest: directParsed.manifest, modules, modulesBlob: directParsed.modulesBlob });
	const entry = resolveInstalledModule(store, '/bin/app');
	try {
		resolveInstalledModule(store, LIBC);
	} catch (err) {
		directDsoMiss = err;
	}
	directAdapterOk =
		entry.entry.kind === 'image' &&
		entry.bytes.length === directRows[0].bytes &&
		!!directDsoMiss &&
		directDsoMiss.code === 'ENOTFOUND';
} catch (err) {
	directAdapterOk = false;
	check('direct adapter resolves the installed modules', false, err.message);
}
check(
	'direct adapter loads the entry image and reports the DSO as absent (not a fake blob)',
	directAdapterOk,
	JSON.stringify({ miss: directDsoMiss && directDsoMiss.code })
);

/* 6d. a direct lift refusal is a LIFT diagnosis (the lifter's line), not a
 *     tool-argument error, and leaves no artifact. */
resetLog();
const directFailOut = path.join(outDir, 'guest-direct-fail.wasm');
const directFailFw = path.join(outDir, 'guest-direct-fail.c6img.gz');
result = runCli({ rootfs: dryImage, args: ['--backend=direct', '--json', '--out', directFailOut, '--firmware', directFailFw], failLift: '--lib' });
const directFail = jsonOf(result);
stderr = String(result.stderr || '');
check('a failed direct lift exits 1', result.status === 1, `exit ${result.status}`);
check('a failed direct lift is a lift-side diagnosis (ELIFTMODULE)', directFail?.code === 'ELIFTMODULE', JSON.stringify(directFail?.code));
check(
	'a failed direct lift quotes the lifter line and names the program',
	/failed to lift/.test(String(directFail?.error || '')) &&
		/forced failure/.test(String(directFail?.error || '')) &&
		(directFail?.hints ?? []).some((h) => /libc\.musl-x86_64\.so\.1/.test(h)),
	JSON.stringify({ error: String(directFail?.error || '').slice(-200), hints: directFail?.hints })
);
check('a failed direct lift writes no artifact', !fs.existsSync(directFailOut) && !fs.existsSync(directFailFw));

resetLog();
const libImage = muslImage('lib-img', { '/opt/x/libextra.so.1': buildElf({ type: ET_DYN, soname: 'libextra.so.1' }) }, [LIBC]);
result = runCli({ rootfs: libImage, args: ['--dry-run', '--json', '--lib-path', '/opt/x', '--lib', '/opt/x/libextra.so.1'] });
summary = jsonOf(result);
check('--lib dry-run exits 0', result.status === 0, `exit ${result.status}: ${String(result.stderr || '').slice(-300)}`);
check('--lib adds a third module (roles [lib])', summary?.plan?.moduleCount === 3 && summary?.plan?.modules?.[2]?.roles?.[0] === 'lib', JSON.stringify(summary?.plan?.modules?.map((m) => m.roles)));
check('--lib module gets its own table window', summary?.argv?.[2]?.tableBase === 12288, JSON.stringify(summary?.argv?.map((a) => a.tableBase)));
check('--lib module is a DSO argv', summary?.argv?.[2]?.x64lang?.includes('--module'), JSON.stringify(summary?.argv?.[2]?.x64lang));

/* ------------------------------------------------------------------ *
 * 7. a lift failure names the module, and no firmware is written
 * ------------------------------------------------------------------ */

resetLog();
result = runCli({ rootfs: dryImage, args: ['--out', path.join(outDir, 'fail.wasm'), '--firmware', path.join(outDir, 'fail.c6img.gz')], failLift: 'module-1' });
stderr = String(result.stderr || '');
check('a failed module lift exits 1', result.status === 1, `exit ${result.status}`);
check(
	'a failed module lift names the module, not the entry',
	/module 1/.test(stderr) && /libc\.musl-x86_64\.so\.1/.test(stderr) && /failed to lift/.test(stderr),
	stderr.slice(-400)
);
check('a failed module lift writes no firmware', !fs.existsSync(path.join(outDir, 'fail.c6img.gz')));
check(
	'a failed module lift stops the pipeline (entry lifted+linked, failing module not linked)',
	spawnLog().filter((e) => e.tool === 'x64lang' && !e.args.includes('--version')).length === 2 &&
		spawnLog().filter((e) => e.tool === 'clang').length === 1,
	JSON.stringify(spawnLog().map((e) => e.tool))
);

/* ------------------------------------------------------------------ *
 * 8. --help documents the dynamic default
 * ------------------------------------------------------------------ */

const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8' });
check('--help exits 0', help.status === 0, `exit ${help.status}`);
check('--help documents --clang', /--clang\b/.test(String(help.stdout || '')));
check('--help says dynamic entries are built as modules', /dynamic/i.test(String(help.stdout || '')) && /module/i.test(String(help.stdout || '')));
check('--help is not static-only any more', !/static only|static-only|refuse[ds]? a dynamic/i.test(String(help.stdout || '')), String(help.stdout || '').slice(0, 200));

/* ---------------------------------------------------------------- finish -- */
try {
	fs.rmSync(TMP, { recursive: true, force: true });
} catch {
	/* best effort */
}

if (failures > 0) {
	console.error(`FAIL ${failures}/${checks} checks`);
	process.exit(1);
}
console.log(`PASS ${checks} checks`);