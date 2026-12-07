#!/usr/bin/env node
/*
 * check-wasm-size-report.mjs — pins tools/x64lang/wasm-size-report.mjs.
 *
 * The D5 loop is "measure gz, keep the change only if gz drops", so the
 * measuring tool is now load-bearing: if it silently mis-walks a section
 * table, or reports a gz length that is not the gz of the bytes it counted,
 * every optimization decision downstream is wrong in a way no runtime test
 * would catch. This check pins the tool's accounting instead of its numbers:
 *
 *   1. a tiny module synthesized here (header + memory + custom + data) — the
 *      section walk must account for EVERY byte (8 B header + each section's
 *      id byte + size field + payload == the file size, checked by re-walking
 *      the report's own offsets), the custom section's name must be read out
 *      of its payload, and `raw`/`gz` must equal an independent zlib call
 *      (both `gzipSync` and the streaming Gzip path, so a broken field cannot
 *      agree with itself);
 *   2. the committed guest, `web/x64-alpine/build/busybox-sh-uya.wasm` — the
 *      *shape* of the report, not magic numbers: it must contain `code` at
 *      > 80% of the file and a `data` section, every section must be a known
 *      id (0–13), the section table plus the header must sum to the file
 *      size, and 0 < gz < raw (a module that "compresses" to more than it
 *      started as, or to nothing, means the wrong bytes reached zlib);
 *   3. the CLI contracts the plan's KPI workflow depends on: `--json` parses
 *      and agrees with the in-process report, `--compare` reports the real
 *      raw/gz delta against a second module, `--no-section-gz` really drops
 *      the per-section column, `--insns N` divides by N, and a bad-magic file
 *      exits 1 instead of printing a report.
 *
 * Offline and hermetic: no network, no lift, no wasm toolchain, no docker. It
 * reads one committed 11 MB artifact and gzips it a few times (~5 s).
 *
 * Usage: node tools/x64lang/check-wasm-size-report.mjs
 * Exit codes: 0 all assertions passed, 1 a failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
	WasmFormatError,
	buildReport,
	formatCompare,
	formatReport,
	parseWasmSections,
	sectionName,
} from './wasm-size-report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TOOL = path.join(HERE, 'wasm-size-report.mjs');
const ARTIFACT_REL = 'web/x64-alpine/build/busybox-sh-uya.wasm';
const ARTIFACT = path.join(REPO, ARTIFACT_REL);

const started = process.hrtime.bigint();
const failures = [];
let checks = 0;

function ok(cond, what) {
	checks += 1;
	if (cond) {
		process.stdout.write('ok: ' + what + '\n');
	} else {
		failures.push(what);
		process.stdout.write('FAIL: ' + what + '\n');
	}
}

const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const signedFmt = (n) => (n > 0 ? '+' : n < 0 ? '-' : '') + fmt(Math.abs(n));

/* One temp dir for the CLI legs that need a path (the CLI takes files, not
 * buffers); removed on exit whatever happens. */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-size-report-'));
process.on('exit', () => {
	try {
		fs.rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* best effort: a leftover temp dir must never fail the check */
	}
});

function runTool(args) {
	return spawnSync(process.execPath, [TOOL, ...args], {
		cwd: REPO,
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
}

/* ------------------------------------------------------- synthesized module */

function uleb(n) {
	const out = [];
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return Buffer.from(out);
}

function section(id, payload) {
	return Buffer.concat([Buffer.from([id]), uleb(payload.length), payload]);
}

/* A structurally valid module: magic/version, a memory section (so the data
 * section below is meaningful), a custom section whose first field is its
 * name, and a data section (one active segment over that memory). Every
 * section is emitted through the `id:u8 size:uleb128 payload` shape the tool
 * has to walk by hand. */
const CUSTOM_NAME = 'size-report-selftest';
const CUSTOM_PAYLOAD = Buffer.concat([
	uleb(CUSTOM_NAME.length),
	Buffer.from(CUSTOM_NAME, 'utf8'),
	Buffer.from('padding so the section is bigger than its own gzip header\n'.repeat(3), 'utf8'),
]);
const MEMORY_PAYLOAD = Buffer.concat([uleb(1), Buffer.from([0x00]), uleb(1)]);
const DATA_PAYLOAD = Buffer.concat([
	uleb(1),                         // one segment
	uleb(0),                         // memory index 0
	Buffer.from([0x41, 0x00, 0x0b]), // (i32.const 0) end
	uleb(4),                         // 4 bytes
	Buffer.from([0xde, 0xad, 0xbe, 0xef]),
]);
const SYNTHETIC = Buffer.concat([
	Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
	section(5, MEMORY_PAYLOAD),
	section(0, CUSTOM_PAYLOAD),
	section(11, DATA_PAYLOAD),
]);
const SYNTHETIC_PATH = path.join(TMP, 'synthetic.wasm');
fs.writeFileSync(SYNTHETIC_PATH, SYNTHETIC);

/* Re-walk the report's own rows: the tool must account for every byte, so the
 * offsets it publishes have to tile the file exactly, and the payload total
 * plus the id/size overhead plus the 8-byte header must be the file size. */
function accountingGap(report) {
	let offset = report.headerBytes;
	let overhead = 0;
	for (const s of report.sections) {
		if (s.offset !== offset) {
			return 'section ' + s.name + ' starts at ' + s.offset + ', expected ' + offset;
		}
		overhead += 1 + s.sizeFieldBytes;
		offset = s.payloadOffset + s.bytes;
	}
	if (offset !== report.raw) return 'sections end at ' + offset + ', file is ' + report.raw;
	const recomputed = report.headerBytes + report.sum.sectionBytes + overhead;
	if (recomputed !== report.raw) {
		return 'header + payload + overhead = ' + recomputed + ', file is ' + report.raw;
	}
	return null;
}

process.stdout.write('[wasm-size-check] repo: ' + REPO + '\n');
process.stdout.write('[wasm-size-check] synthesized module: ' + fmt(SYNTHETIC.length) + ' B\n');

const syntheticReport = buildReport(SYNTHETIC_PATH, SYNTHETIC, { gzipLevel: 9 });
ok(syntheticReport.raw === SYNTHETIC.length,
	'synthetic: raw is the file size (' + fmt(SYNTHETIC.length) + ' B)');
ok(syntheticReport.sections.length === 3,
	'synthetic: 3 sections found (memory, custom, data)');
ok(syntheticReport.sections.map((s) => s.name).join(',') === 'memory,custom,data',
	'synthetic: sections are named memory,custom,data (ids 5,0,11)');
ok(syntheticReport.sections[1].customName === CUSTOM_NAME,
	'synthetic: custom section name read out of its payload ("' + CUSTOM_NAME + '")');
const gap = accountingGap(syntheticReport);
ok(gap === null,
	'synthetic: sections + header tile the file exactly' + (gap === null ? '' : ' — ' + gap));
ok(syntheticReport.sum.matchesFile === true &&
	syntheticReport.sum.coveredBytes === SYNTHETIC.length,
	'synthetic: report.sum.matchesFile and coveredBytes == file size');
const independentGz = zlib.gzipSync(SYNTHETIC, { level: 9 }).length;
ok(syntheticReport.gz === independentGz,
	'synthetic: gz equals an independent zlib.gzipSync(level 9) call (' +
	fmt(independentGz) + ' B)');
/* A second, independently-built gzip: raw deflate plus the fixed 18-byte gzip
 * container (10-byte header with no FNAME + 8-byte CRC/size trailer). If the
 * report's field were derived from anything but the bytes it counted,
 * agreement with one call would hide it. */
const rawDeflateGz = zlib.deflateRawSync(SYNTHETIC, { level: 9 }).length + 18;
ok(syntheticReport.gz === rawDeflateGz,
	'synthetic: gz agrees with raw deflate + 18-byte container (' +
	fmt(rawDeflateGz) + ' B)');
ok(syntheticReport.sections.every((s) => s.gz >= 0 && s.gzPercent !== null),
	'synthetic: every section carries its own gz length');

const syntheticText = formatReport(syntheticReport);
ok(syntheticText.includes('= ' + fmt(SYNTHETIC.length) + ' B  ok (= file size)'),
	'synthetic: the rendered sum line states the accounting result');
const customRow = syntheticText.split('\n').find((l) => /\s+0\s+custom\s/.test(l));
ok(!!customRow && customRow.includes('"' + CUSTOM_NAME + '"'),
	'synthetic: the rendered table labels the custom section with its own name');

/* id -> name mapping: 0–13 named, anything else is `id<N>`, never a guess. */
ok(sectionName(0) === 'custom' && sectionName(8) === 'start' &&
	sectionName(12) === 'datacount' && sectionName(13) === 'tag',
	'section ids 0–13 are named (custom/type/.../datacount/tag)');
ok(sectionName(14) === 'id14' && sectionName(200) === 'id200',
	'unknown section ids print as id<N> (14 -> id14, 200 -> id200)');

/* Invalid input is an error, never a report: bad magic, a short header and a
 * section whose declared length runs past the file. */
function threw(fn) {
	try {
		fn();
		return null;
	} catch (err) {
		return err;
	}
}
const badMagic = threw(() => parseWasmSections(Buffer.from('not a wasm module at all')));
ok(badMagic instanceof WasmFormatError && /bad magic/.test(badMagic.message),
	'bad magic raises WasmFormatError ("bad magic")');
const shortHeader = threw(() => parseWasmSections(Buffer.from([0x00, 0x61, 0x73])));
ok(shortHeader instanceof WasmFormatError && /truncated header/.test(shortHeader.message),
	'a 3-byte file raises WasmFormatError ("truncated header")');
const truncated = threw(() => parseWasmSections(SYNTHETIC.subarray(0, SYNTHETIC.length - 2)));
ok(truncated instanceof WasmFormatError && /truncated section/.test(truncated.message),
	'a section cut short raises WasmFormatError ("truncated section")');

/* --insns N must divide by N: rendered from the synthetic module so the 11 MB
 * artifact is walked exactly once in this check. */
const insnReport = buildReport(SYNTHETIC_PATH, SYNTHETIC, { gzipLevel: 9, insns: 7 });
const insnText = formatReport(insnReport);
ok(Math.abs(insnReport.bytesPerInsn - SYNTHETIC.length / 7) < 1e-9 &&
	Math.abs(insnReport.gzPerInsn - independentGz / 7) < 1e-9 &&
	insnText.includes((SYNTHETIC.length / 7).toFixed(2)) &&
	insnText.includes((independentGz / 7).toFixed(2)),
	'--insns N reports raw/N and gz/N (' + (SYNTHETIC.length / 7).toFixed(2) +
	' B/insn, ' + (independentGz / 7).toFixed(2) + ' gz/insn for N=7)');
const compareText = formatCompare(insnReport, insnReport);
ok(compareText.includes('per section') && compareText.includes('per insn'),
	'--compare renders a per-section and a per-insn table');
ok(compareText.includes(' 0 (0.00%)'),
	'--compare of a module against itself reports a zero delta');

/* --------------------------------------------------------- committed guest */

if (!fs.existsSync(ARTIFACT)) {
	ok(false, 'the committed guest exists (' + ARTIFACT_REL + ')');
} else {
	process.stdout.write('[wasm-size-check] artifact: ' + ARTIFACT_REL + '\n');
	const bytes = fs.readFileSync(ARTIFACT);
	const report = buildReport(ARTIFACT, bytes, { gzipLevel: 9 });

	ok(report.raw === bytes.length,
		'artifact: raw is the file size (' + fmt(report.raw) + ' B)');
	const artifactGap = accountingGap(report);
	ok(artifactGap === null,
		'artifact: section lengths + header + id/size fields == file size' +
		(artifactGap === null ? '' : ' — ' + artifactGap));
	ok(report.sum.matchesFile === true, 'artifact: report.sum.matchesFile is true');
	ok(report.sections.every((s) => !/^id\d+$/.test(s.name)),
		'artifact: every section id is known (0–13)');

	const code = report.sections.find((s) => s.name === 'code');
	const data = report.sections.find((s) => s.name === 'data');
	ok(!!code && !!data, 'artifact: has both a code and a data section');
	ok(!!code && code.bytes > report.raw * 0.8,
		'artifact: code is > 80% of the file (' +
		(code ? fmt(code.bytes) + ' B, ' + code.percent.toFixed(2) + '%' : 'missing') + ')');
	ok(!!data && data.bytes > 0, 'artifact: data is non-empty (' +
		(data ? fmt(data.bytes) + ' B, ' + data.percent.toFixed(2) + '%' : 'missing') + ')');
	ok(!!code && Math.abs(code.percent - (code.bytes * 100) / report.raw) < 1e-9,
		'artifact: code percent is bytes/raw');
	ok(report.gz > 0 && report.gz < report.raw,
		'artifact: 0 < gz < raw (' + fmt(report.gz) + ' B < ' + fmt(report.raw) + ' B)');
	ok(report.gz === zlib.gzipSync(bytes, { level: 9 }).length,
		'artifact: gz equals an independent zlib.gzipSync(level 9) call');

	/* --json must agree with the in-process report, byte for byte on the
	 * numbers the D5 loop compares. */
	const jsonRun = runTool([ARTIFACT_REL, '--json']);
	ok(jsonRun.status === 0, 'cli: --json exits 0');
	let parsedJson = null;
	try {
		parsedJson = JSON.parse(jsonRun.stdout);
	} catch {
		parsedJson = null;
	}
	ok(!!parsedJson, 'cli: --json prints parseable JSON');
	ok(!!parsedJson && parsedJson.raw === report.raw && parsedJson.gz === report.gz,
		'cli: --json raw/gz match the in-process report');
	ok(!!parsedJson && parsedJson.sections.length === report.sections.length &&
		parsedJson.sum.matchesFile === true,
		'cli: --json carries the same section table and a matching sum');

	/* --compare against a second module: the deltas must be arithmetic, not a
	 * rendering accident. A=artifact, B=the tiny synthetic module. */
	const expectRawDelta = SYNTHETIC.length - report.raw;
	const expectGzDelta = independentGz - report.gz;
	const compareRun = runTool(['--compare', ARTIFACT_REL, SYNTHETIC_PATH]);
	ok(compareRun.status === 0, 'cli: --compare exits 0');
	ok(compareRun.stdout.includes(signedFmt(expectRawDelta) + ' ('),
		'cli: --compare raw delta is B-A (' + signedFmt(expectRawDelta) + ' B)');
	ok(compareRun.stdout.includes(signedFmt(expectGzDelta) + ' ('),
		'cli: --compare gz delta is B-A (' + signedFmt(expectGzDelta) + ' B)');

	const compareJsonRun = runTool(['--compare', ARTIFACT_REL, SYNTHETIC_PATH, '--json',
		'--no-section-gz']);
	let compareJson = null;
	try {
		compareJson = JSON.parse(compareJsonRun.stdout);
	} catch {
		compareJson = null;
	}
	ok(!!compareJson && compareJson.delta.raw === expectRawDelta &&
		compareJson.delta.gz === expectGzDelta,
		'cli: --compare --json reports the same deltas');
	ok(!!compareJson &&
		compareJson.delta.sections.length ===
			new Set(report.sections.map((s) => s.name)).size &&
		compareJson.a.sections.every((s) => s.gz === null),
		'cli: --compare --json has one row per section name, and --no-section-gz ' +
		'drops the per-section gz column');
}

/* Unreadable input exits 1 (not 0, not a traceback). */
const bad = path.join(TMP, 'bad.wasm');
fs.writeFileSync(bad, Buffer.from('definitely not wasm\n'));
const badRun = runTool([bad]);
ok(badRun.status === 1 && /bad magic/.test(badRun.stderr),
	'cli: a bad-magic file exits 1 with "bad magic" on stderr');
const missingRun = runTool([path.join(TMP, 'nope.wasm')]);
ok(missingRun.status === 1 && /cannot read/.test(missingRun.stderr),
	'cli: a missing file exits 1 with "cannot read" on stderr');
const usageRun = runTool([]);
ok(usageRun.status === 2, 'cli: no argument exits 2 (usage error)');

/* ------------------------------------------------------------------ summary */

const seconds = Number(process.hrtime.bigint() - started) / 1e9;
process.stdout.write('checks: ' + checks + ' assertions in ' + seconds.toFixed(2) + 's\n');
if (failures.length) {
	process.stdout.write('wasm-size-report: FAIL (' + failures.length + '/' + checks +
		' assertions failed)\n');
	process.exit(1);
}
process.stdout.write('wasm-size-report: ok (' + checks + ' assertions, ' +
	seconds.toFixed(2) + ' s)\n');
process.exit(0);