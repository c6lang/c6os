#!/usr/bin/env node
/*
 * check-direct-coverage-inventory.mjs — pins tools/x64lang/direct-coverage-inventory.mjs.
 *
 * The inventory is the S4 burn-down table of docs/x64lang-direct-d3-plan.md: the
 * per-mnemonic refusal histogram of the image's own programs, which decides what
 * the direct backend has to implement next.  It is only worth anything if the
 * pinned numbers are still the ones the code produces, so this check re-creates
 * the smallest corpus that has the same shape and asserts them:
 *
 *   - a fixture rootfs with 3 ELF entries / 2 unique ELFs / 1 symlink alias and
 *     one survey (a dynamic program plus the shared object its DT_NEEDED names),
 *     synthesized here byte by byte — no x64lang build, no toolchain, no docker;
 *
 *   - a hermetic stub `x64lang` (/bin/sh + absolute node path) that answers
 *     `--version`, `--help` and one survey run with `refused=18`
 *     (`x87=13`, `xadd=5`), so the REAL path is covered end to end: the version
 *     probe, the spawn, the `--record` transcript, the byte search that turns the
 *     printed guest address back into the ELF's own vaddr, the aggregation, and
 *     both renderers;
 *
 *   - `--replay` of that recorded transcript (the offline mode, no x64lang at
 *     all) must reproduce the measured table exactly, and two replays must write
 *     byte-identical JSON and Markdown — the plan's "same input twice, same
 *     bytes" claim;
 *
 *   - the negative legs the tool exists for: a program the transcript does not
 *     cover is a survey ERROR (never a silent 0 refusals), and a non-ELF named by
 *     `--libs` is rejected with its own name in the message and exit 2.
 *
 * Offline and hermetic: no network, no lift, no wasm toolchain, no docker, and
 * no x64lang binary (the stub is a 6-line /bin/sh script written into a temp
 * dir).  Everything the tool measures still comes from the fixture ELFs on disk.
 *
 * Usage: node tools/x64lang/check-direct-coverage-inventory.mjs
 * Exit codes: 0 all assertions passed, 1 a failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TOOL_REL = 'tools/x64lang/direct-coverage-inventory.mjs';
const TOOL = path.join(REPO, TOOL_REL);

/* ---------------------------------------------------------------- fixture */

const FILE_BASE = 0x400000;
const TEXT_OFF = 0x160;
const FILE_SIZE = 0x200;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const ET_DYN = 3;
const EM_X86_64 = 62;
const PHDR64 = 56;
const DYN64 = 16;

const align8 = (v) => (v + 7) & ~7;

/*
 * Minimal ELF64 reader for the fixture: one PT_LOAD covering the whole file at
 * FILE_BASE, an optional PT_INTERP and a PT_DYNAMIC with DT_NEEDED/DT_STRTAB/
 * DT_STRSZ — exactly the subset the inventory reads (its own parser is the code
 * under test; this one exists only to place bytes).  No section headers: the
 * inventory never looks at them.
 */
function buildElf({ interp = null, needed = [], text = Buffer.alloc(0) } = {}) {
	const strParts = [Buffer.from([0])];
	let strLen = 1;
	const addString = (value) => {
		const off = strLen;
		const bytes = Buffer.from(`${value}\0`, 'latin1');
		strParts.push(bytes);
		strLen += bytes.length;
		return off;
	};
	const neededOffs = needed.map(addString);
	const strtab = Buffer.concat(strParts);
	const dyn = [];
	for (const off of neededOffs) dyn.push([1, off]); // DT_NEEDED
	dyn.push([5, 0]); // DT_STRTAB, patched below
	dyn.push([10, strLen]); // DT_STRSZ
	dyn.push([0, 0]); // DT_NULL

	const phnum = 2 + (interp === null ? 0 : 1);
	const phoff = 64;
	const phEnd = phoff + phnum * PHDR64;
	const interpBytes = interp === null ? null : Buffer.from(`${interp}\0`, 'latin1');
	const interpOff = interpBytes === null ? 0 : phEnd;
	const dynOff = align8(phEnd + (interpBytes === null ? 0 : interpBytes.length));
	const dynBytes = dyn.length * DYN64;
	const strtabOff = dynOff + dynBytes;
	if (strtabOff + strtab.length > TEXT_OFF) {
		throw new Error('fixture layout overlap: the load segment exceeds TEXT_OFF');
	}
	for (const entry of dyn) if (entry[0] === 5) entry[1] = FILE_BASE + strtabOff;

	const buf = Buffer.alloc(Math.max(FILE_SIZE, TEXT_OFF + text.length));
	buf.write('\x7fELF', 0, 'latin1');
	buf[4] = 2; // ELFCLASS64
	buf[5] = 1; // ELFDATA2LSB
	buf[6] = 1; // EV_CURRENT
	buf.writeUInt16LE(ET_DYN, 0x10);
	buf.writeUInt16LE(EM_X86_64, 0x12);
	buf.writeUInt32LE(1, 0x14);
	buf.writeBigUInt64LE(BigInt(FILE_BASE + TEXT_OFF), 0x18); // e_entry
	buf.writeBigUInt64LE(BigInt(phoff), 0x20);
	buf.writeBigUInt64LE(0n, 0x28); // e_shoff: no sections
	buf.writeUInt16LE(64, 0x34); // e_ehsize
	buf.writeUInt16LE(PHDR64, 0x36);
	buf.writeUInt16LE(phnum, 0x38);
	buf.writeUInt16LE(0, 0x3a);
	buf.writeUInt16LE(0, 0x3c);
	buf.writeUInt16LE(0, 0x3e);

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
	writePhdr(PT_LOAD, 5, 0, FILE_BASE, buf.length, buf.length, 0x1000);
	if (interpBytes !== null) {
		writePhdr(PT_INTERP, 4, interpOff, FILE_BASE + interpOff, interpBytes.length, interpBytes.length, 1);
	}
	writePhdr(PT_DYNAMIC, 6, dynOff, FILE_BASE + dynOff, dynBytes, dynBytes, 8);

	if (interpBytes !== null) interpBytes.copy(buf, interpOff);
	let dynAt = dynOff;
	for (const [tag, value] of dyn) {
		buf.writeBigUInt64LE(BigInt(tag), dynAt);
		buf.writeBigUInt64LE(BigInt(value), dynAt + 8);
		dynAt += DYN64;
	}
	strtab.copy(buf, strtabOff);
	text.copy(buf, TEXT_OFF);
	return buf;
}

/* ------------------------------------------------------------------ setup */

const started = process.hrtime.bigint();
let checks = 0;
const failures = [];

function ok(cond, what) {
	checks += 1;
	if (cond) {
		process.stdout.write(`ok: ${what}\n`);
	} else {
		failures.push(what);
		process.stdout.write(`FAIL: ${what}\n`);
	}
}

function eq(actual, expected, what) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	ok(a === b, a === b ? what : `${what} (got ${a}, expected ${b})`);
}

function note(text) {
	process.stdout.write(`[direct-coverage-check] ${text}\n`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-coverage-'));
process.on('exit', () => {
	try {
		fs.rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* best effort: a leftover temp dir must never fail the check */
	}
});

const ROOTFS = path.join(TMP, 'rootfs');
const SURVEY_LOG = path.join(TMP, 'survey-log.json');
const STUB = path.join(TMP, 'x64lang');

/* The stub prints one survey run for any program; only its `survey` lines are
 * read, and the refusal bytes it names (`d9 f0`) are the ones the fixture
 * program really carries at TEXT_OFF. */
const SURVEY_OUTPUT = [
	'x64lang: survey backend=direct plan=120 reached=118 emitted=100 refused=18 ' +
		'functions=9 blocks=21 instructions=412 syscalls=4 first_refusal=0x11054a7a',
	'x64lang: survey refusal_first 0x11054a7a [d9 f0] x87 unsupported by the direct backend',
	'x64lang: survey refusal x87=13',
	'x64lang: survey refusal xadd=5',
].join('\n');

function writeFixture() {
	fs.mkdirSync(path.join(ROOTFS, 'bin'), { recursive: true });
	fs.mkdirSync(path.join(ROOTFS, 'lib'), { recursive: true });
	/* bin/prog: dynamic program, DT_NEEDED libfoo.so, and the two refusal bytes. */
	fs.writeFileSync(
		path.join(ROOTFS, 'bin', 'prog'),
		buildElf({
			interp: '/lib/ld-musl-x86_64.so.1',
			needed: ['libfoo.so'],
			text: Buffer.from([0xd9, 0xf0, 0x90, 0x90, 0x90, 0x90]),
		}),
	);
	/* bin/prog-alias: the same inode, so it must be an alias, never a second survey. */
	fs.symlinkSync('prog', path.join(ROOTFS, 'bin', 'prog-alias'));
	/* lib/libfoo.so: a shared object with no PT_INTERP and no DT_NEEDED. */
	fs.writeFileSync(path.join(ROOTFS, 'lib', 'libfoo.so'), buildElf());
	/* A non-ELF that `--libs` must refuse by name. */
	fs.writeFileSync(path.join(ROOTFS, 'lib', 'README.txt'), 'this is not an elf\n');

	/* The hermetic stub: /bin/sh, absolute node, no PATH lookup anywhere. */
	fs.writeFileSync(
		STUB,
		[
			'#!/bin/sh',
			'case "$1" in',
			'  --version) echo "x64lang 0.3.0-direct (hermetic stub)";;',
			'  --help) echo "usage: x64lang <elf> [--backend=direct] [--survey] [--soft-mmu] [--lib <path>]";;',
			"  *) cat <<'C6OS_SURVEY_EOF'",
			SURVEY_OUTPUT,
			'C6OS_SURVEY_EOF',
			'     ;;',
			'esac',
			'',
		].join('\n'),
		{ mode: 0o755 },
	);
}

function runTool(args, options = {}) {
	return spawnSync(process.execPath, [TOOL, ...args], {
		cwd: REPO,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		env: process.env,
		...options,
	});
}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ------------------------------------------------------------------ legs */

note(`repo: ${REPO}`);
note(`tool: ${TOOL_REL}`);
ok(fs.existsSync(TOOL), `the tool exists (${TOOL_REL})`);

writeFixture();
note(`fixture rootfs: ${ROOTFS}`);
note(`stub x64lang: ${STUB}`);

/* Leg A — the REAL path (stub binary): probe, spawn, locate, aggregate, record. */
const realJson = path.join(TMP, 'real.json');
const realMd = path.join(TMP, 'real.md');
const real = runTool([
	'--x64lang', STUB,
	'--rootfs', ROOTFS,
	'--json', realJson,
	'--md', realMd,
	'--record', SURVEY_LOG,
]);
ok(real.status === 0, `real run (stub x64lang) exits 0 (status ${real.status})`);
if (real.status !== 0) note(`stderr: ${(real.stderr || '').trim().split('\n').slice(0, 3).join(' | ')}`);
ok(fs.existsSync(SURVEY_LOG), '--record wrote the survey transcript');

const corpusLine =
	/corpus: 3 ELF files, 2 unique \(1 aliases\), 1 survey\(s\), 0 error\(s\)/;
ok(corpusLine.test(real.stdout),
	'the corpus line accounts for every file: 3 ELF files, 2 unique, 1 alias, 1 survey, 0 errors');
ok(/^x87\s+13\s+1\s+bin\/prog:0x400160\s+d9 f0\s*$/m.test(real.stdout),
	'the x87 row is 13 sites and its example is the ELF vaddr recovered from the bytes ' +
		'(bin/prog:0x400160, bytes d9 f0)');
ok(/^xadd\s+5\s+1\s+-\s+-\s*$/m.test(real.stdout),
	'the xadd row is 5 sites with no site address (only refusal_first carries one)');
ok(/(^|\n)refused=18(\n|$)/.test(real.stdout) && /(^|\n)fail: refused=18(\n|$)/.test(real.stdout),
	'the pinned shape is refused=18 with status "fail: refused=18"');

let realModel = null;
try {
	realModel = readJson(realJson);
} catch {
	realModel = null;
}
ok(realModel !== null, '--json wrote a parseable report');
if (realModel !== null) {
	eq(realModel.corpus,
		{ elfFiles: 3, unique: 2, aliases: 1, brokenLinks: 0, surveys: 1, ok: 1, errors: 0, skipped: 0 },
		'json: corpus = 3 ELF files / 2 unique / 1 alias / 1 survey / 0 errors');
	eq(realModel.totals.refused, 18, 'json: totals.refused is 18');
	eq([realModel.totals.namedSites, realModel.totals.unclassifiedSites], [18, 0],
		'json: the 18 refusals are all named (x87 13 + xadd 5), none unclassified');
	eq(realModel.mnemonics.map((m) => [m.mnemonic, m.sites, m.files]),
		[['x87', 13, 1], ['xadd', 5, 1]],
		'json: mnemonics are x87=13 and xadd=5, one program each (sorted by sites)');
	eq(realModel.mnemonics[0].example,
		{ file: 'bin/prog', addr: '0x400160', bytes: 'd9 f0', guestAddr: '0x11054a7a', offset: 0x160, kind: 'vaddr', ambiguous: false },
		'json: the example is the ELF vaddr + offset recovered by searching the file for d9 f0');
	eq(realModel.files.map((f) => [f.file, f.kind, f.role, f.aliases]),
		[
			['bin/prog', 'program-dynamic', 'survey', ['bin/prog-alias']],
			['lib/libfoo.so', 'library-static', 'covered', []],
		],
		'json: the alias is one ELF entry (never surveyed twice) and the DSO is covered by the program');
	eq(realModel.files[1].coveredBy, 'bin/prog',
		'json: the covered DSO names the survey that reached it');
	eq(realModel.programs.map((p) => [p.file, p.libs, p.status]),
		[['bin/prog', ['lib/libfoo.so'], 'ok']],
		'json: one survey run, with its DT_NEEDED closure passed as --lib');
	ok(/--backend=direct --survey --soft-mmu --lib lib\/libfoo\.so$/.test(realModel.programs[0].command),
		'json: the recorded command is the pinned survey invocation');
	eq(realModel.x64lang.version, 'x64lang 0.3.0-direct (hermetic stub)',
		'json: the x64lang version comes from the binary probe, not a guess');
}

/* Leg B — `--replay`: the offline mode, twice, on the transcript Leg A wrote. */
const replayA = { json: path.join(TMP, 'replay-a.json'), md: path.join(TMP, 'replay-a.md') };
const replayB = { json: path.join(TMP, 'replay-b.json'), md: path.join(TMP, 'replay-b.md') };
const replayRun = (out) => runTool([
	'--rootfs', ROOTFS,
	'--replay', SURVEY_LOG,
	'--json', out.json,
	'--md', out.md,
]);
const a = replayRun(replayA);
const b = replayRun(replayB);
ok(a.status === 0 && b.status === 0,
	`--replay runs without any x64lang binary, twice (status ${a.status}/${b.status})`);
ok(fs.existsSync(replayA.md) && fs.existsSync(replayB.md), '--replay wrote both reports');

let replayModel = null;
try {
	replayModel = readJson(replayA.json);
} catch {
	replayModel = null;
}
ok(replayModel !== null, '--replay --json wrote a parseable report');
if (replayModel !== null) {
	eq([replayModel.ok, replayModel.status], [false, 'fail: refused=18'],
		'--replay reproduces the status (refusals are data, not errors: exit 0)');
	eq(replayModel.totals.refused, 18, '--replay reproduces refused=18');
	eq(replayModel.mnemonics.map((m) => [m.mnemonic, m.sites]),
		[['x87', 13], ['xadd', 5]],
		'--replay reproduces the x87 13 / xadd 5 histogram');
	ok(replayModel.replay !== undefined &&
		typeof replayModel.replay.file === 'string' &&
		/^\d{4}-\d\d-\d\dT/.test(replayModel.replay.recordedAt || ''),
		'--replay marks the report as replayed and carries the recording time');
	eq(replayModel.startedAt, replayModel.replay.recordedAt,
		'--replay takes its wall clock from the transcript (deterministic reports)');
	if (realModel !== null) {
		const table = (model) => ({
			corpus: model.corpus,
			totals: model.totals,
			mnemonics: model.mnemonics,
			files: model.files,
			status: model.status,
			ok: model.ok,
			refusals: model.programs.map((p) => [p.refusals, p.namedSites, p.unclassified, p.totals]),
		});
		eq(table(replayModel), table(realModel),
			'the replayed table is identical to the one measured on the real path');
	}
}

const sameBytes = (left, right) => {
	try {
		return fs.readFileSync(left).equals(fs.readFileSync(right));
	} catch {
		return false;
	}
};
ok(sameBytes(replayA.json, replayB.json),
	'"same input twice, same bytes": two --replay runs write byte-identical JSON');
ok(sameBytes(replayA.md, replayB.md),
	'"same input twice, same bytes": two --replay runs write byte-identical Markdown');

const mdHead = fs.existsSync(replayA.md) ? fs.readFileSync(replayA.md, 'utf8') : '';
ok(/^\| x64lang \| .*hermetic stub.*\|$/m.test(mdHead),
	'the Markdown report names the binary that produced the recording');
ok(/^\| corpus \| 3 ELF files, 2 unique \(1 aliases\), 1 survey run\(s\), 0 error\(s\) \|$/m.test(mdHead),
	'the Markdown report carries the same corpus accounting line');

/* Leg C — a transcript that does not cover a planned program is an ERROR. */
const shortLog = path.join(TMP, 'short-log.json');
try {
	fs.writeFileSync(shortLog, `${JSON.stringify({
		tool: 'direct-coverage-inventory',
		format: 'direct-coverage-survey-log',
		version: 1,
		recordedAt: '2026-12-07T00:00:00.000Z',
		x64lang: { path: '/opt/x64lang/bin/x64lang', version: 'x64lang 0.3.0-direct' },
		runs: [{ file: 'bin/somewhere-else', exitCode: 0, signal: null, durationMs: 1, missing: [], output: '' }],
	}, null, 2)}\n`);
} catch {
	/* the leg below reports the missing file as a failure */
}
const shortJson = path.join(TMP, 'short.json');
const short = runTool(['--rootfs', ROOTFS, '--replay', shortLog, '--json', shortJson]);
let shortModel = null;
try {
	shortModel = readJson(shortJson);
} catch {
	shortModel = null;
}
ok(short.status === 0 && shortModel !== null && shortModel.corpus.errors === 1,
	'a transcript entry the plan needs but does not have becomes 1 survey error (never 0 refusals)');
if (shortModel !== null) {
	ok(shortModel.warnings.some((w) => /no recorded survey for bin\/prog/.test(w)),
		'the missing run is reported by name (bin/prog) instead of being invented');
	eq(shortModel.totals.programs, 0, 'no program is counted when its run is missing');
}

/* Leg D — a non-ELF input is rejected BY NAME with exit 2 (usage). */
const nonElf = runTool([
	'--rootfs', ROOTFS,
	'--replay', SURVEY_LOG,
	'--libs', 'lib/README.txt',
]);
ok(nonElf.status === 2, `--libs <non-ELF> exits 2 (status ${nonElf.status})`);
ok(/--libs lib\/README\.txt: not an ELF file/.test(nonElf.stderr || ''),
	'the rejection names the file: "--libs lib/README.txt: not an ELF file"');

/* Leg E — the two modes cannot be mixed with the toolchain flags. */
const mixed = runTool(['--rootfs', ROOTFS, '--replay', SURVEY_LOG, '--record', SURVEY_LOG]);
ok(mixed.status === 2 && /--replay and --record cannot be combined/.test(mixed.stderr || ''),
	'--replay --record is a usage error (exit 2), not a silently ignored flag');
const both = runTool(['--rootfs', ROOTFS, '--replay', SURVEY_LOG, '--x64lang', STUB]);
ok(both.status === 2 && /do not pass --x64lang/.test(both.stderr || ''),
	'--replay --x64lang is a usage error, so a report can never claim it measured x64lang');

/* ---------------------------------------------------------------- summary */

const seconds = Number(process.hrtime.bigint() - started) / 1e9;
process.stdout.write(`checks: ${checks} assertions in ${seconds.toFixed(2)}s\n`);
if (failures.length) {
	process.stdout.write(`direct-coverage-inventory: FAIL (${failures.length}/${checks} assertions failed)\n`);
	process.exit(1);
}
process.stdout.write(`direct-coverage-inventory: ok (${checks} assertions, ${seconds.toFixed(2)} s)\n`);
process.exit(0);
