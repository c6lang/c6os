#!/usr/bin/env node
/*
 * wasm-size-report.mjs — "where do this module's bytes go, and how does it
 * compress?" for any .wasm. Pure Node (ESM), no npm dependency, no wasm
 * toolchain, no lifter: it reads a binary and reports its section table.
 *
 * WHY (docs/x64lang-direct-d3-plan.md §2.2)
 *   The D5 optimization loop is measured in GZIP bytes, not raw bytes. The
 *   direct backend's 43.0 MB static-busybox module gzips to 3.5 MB while the
 *   shipped IR module is 11.3 MB raw / 1.83 MB gzipped, and `wasm-opt -Oz`
 *   makes the gzipped artifact 34% BIGGER while shrinking the raw one 17%.
 *   "Did this change help?" therefore needs one report that puts raw bytes,
 *   gzip bytes and the section table side by side on the same file, every
 *   time — which is this tool.
 *
 * WHAT IT DOES
 *   1. Parses the binary's section table by hand (magic/version, then
 *      `id:u8 size:uleb128 payload` per section): every section's id, name,
 *      byte length and share of the file. §2.2's own numbers came from exactly
 *      this walk (`code` 10,690,681 / 94.2% for the shipped IR module,
 *      41,893,222 / 97.3% for the direct one), so the tool reproduces them.
 *   2. Reports `raw` (file bytes) and `gz`
 *      (`zlib.gzipSync(bytes, { level: 9 })`), plus each section's own gz, so
 *      the report says WHERE the compressible bytes are and not just how the
 *      file as a whole does.
 *   3. `--insns N` turns both into the KPI's units: B/insn and gz/insn.
 *   4. `--compare A B` puts two artifacts (baseline vs candidate) side by side
 *      with per-section and per-insn deltas — the row D5 writes per change.
 *   5. `--json` for machine use (this is what check-wasm-size-report.mjs
 *      pins, and what a future CI size budget would consume).
 *
 * SECTION NAMES
 *   ids 0–13 are named (custom, type, import, function, table, memory, global,
 *   export, start, elem, code, data, datacount, tag); anything else prints as
 *   `id<N>` instead of guessing. A custom section's own name (its first
 *   length-prefixed string) is shown as a trailing note.
 *
 * GZIP: two implementations, on purpose
 *   The default is the in-process zlib the report is specified in terms of: no
 *   external process, identical on every host, deterministic in CI. Its
 *   deflate is not GNU gzip's — for the 11.3 MB module it reports 1,839,594 B
 *   where `gzip -9 -c` reports 1,831,681 B (0.43%); the section walk is
 *   identical, only the deflate backend differs. `--gzip-cmd` shells out to
 *   the host `gzip` so the numbers quoted in the docs reproduce exactly (it
 *   passes the path, so gzip's header carries FNAME as it did when those
 *   numbers were measured). It is opt-in, so the default has no external
 *   dependency at all.
 *
 * Usage:
 *   node tools/x64lang/wasm-size-report.mjs <file.wasm> [options]
 *   node tools/x64lang/wasm-size-report.mjs --compare A.wasm B.wasm [options]
 *
 *   --insns N          also report B/insn and gz/insn for N x86 instructions
 *   --gzip-level N     zlib level 1..9 (default 9)
 *   --gzip-cmd         measure gz with the host `gzip -N -c` instead of zlib
 *   --no-section-gz    skip the per-section gz column (faster on 40 MB files)
 *   --json             machine-readable report on stdout
 *   -h, --help
 *
 * Exit codes: 0 report rendered, 1 unreadable/invalid input (bad magic,
 * truncated section, missing file), 2 usage error.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/* wasm section id -> name, ids 0–13 (the release-1 set plus `datacount` and
 * the exception-handling `tag`). Ids outside this table are printed as
 * `id<N>`: a future proposal must show up as an unknown id, never as a
 * silently mislabelled section. */
export const SECTION_NAMES = [
	'custom', 'type', 'import', 'function', 'table', 'memory', 'global',
	'export', 'start', 'elem', 'code', 'data', 'datacount', 'tag',
];

export function sectionName(id) {
	return id >= 0 && id < SECTION_NAMES.length ? SECTION_NAMES[id] : 'id' + id;
}

/** An unreadable / structurally invalid module: the only kind of input this
 *  tool exits non-zero on. */
export class WasmFormatError extends Error {
	constructor(message) {
		super(message);
		this.name = 'WasmFormatError';
	}
}

const HEADER_BYTES = 8;
const MAX_OVERHEAD = 256 * 1024 * 1024;

/* Read one unsigned LEB128 u32 (`value:pos` on success). `what` names the
 * field in the error so a truncated file says which length ran off the end. */
function readU32(bytes, pos, what) {
	let value = 0;
	let shift = 0;
	for (let i = 0; i < 5; i += 1) {
		if (pos >= bytes.length) {
			throw new WasmFormatError(what + ': LEB128 runs past end of file at offset ' + pos);
		}
		const b = bytes[pos];
		pos += 1;
		value += (b & 0x7f) * 2 ** shift;
		if ((b & 0x80) === 0) {
			if (value > 0xffffffff) {
				throw new WasmFormatError(what + ': LEB128 value ' + value + ' does not fit in u32');
			}
			return { value, pos };
		}
		shift += 7;
	}
	throw new WasmFormatError(what + ': LEB128 is longer than 5 bytes (offset ' + pos + ')');
}

/* The first field of a custom section is its name; show it, but never let a
 * malformed one turn a report into a failure (the section table already
 * parsed fine — only the debug label is lost). */
function customSectionName(bytes, payloadOffset, size) {
	try {
		const r = readU32(bytes, payloadOffset, 'custom section name length');
		if (r.value > size - (r.pos - payloadOffset)) return null;
		return bytes.toString('utf8', r.pos, r.pos + r.value);
	} catch {
		return null;
	}
}

/**
 * Walk the wasm section table. Returns one row per section, in file order:
 * `{ id, name, offset, sizeOffset, sizeFieldBytes, payloadOffset, size,
 * customName }`, where `offset` is the section's id byte and `size` is the
 * payload length (the number the table prints).
 *
 * Throws WasmFormatError on bad magic, an unsupported version, a truncated
 * size field, or a section whose declared length runs past the file. This is
 * deliberately strict: a report over a truncated module would silently
 * misattribute bytes.
 */
export function parseWasmSections(input) {
	const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
	if (bytes.length < HEADER_BYTES) {
		throw new WasmFormatError('truncated header: ' + bytes.length +
			' byte(s), a wasm module needs at least 8');
	}
	if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
		throw new WasmFormatError('bad magic: expected 00 61 73 6d (\\0asm), got ' +
			[...bytes.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' '));
	}
	const version = bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24);
	if (version !== 1) {
		throw new WasmFormatError('unsupported wasm version ' + version + ' (only 1 is defined)');
	}
	const sections = [];
	let pos = HEADER_BYTES;
	while (pos < bytes.length) {
		const offset = pos;
		const id = bytes[pos];
		pos += 1;
		const sizeOffset = pos;
		const size = readU32(bytes, pos, 'section ' + sectionName(id) + ' size at offset ' + sizeOffset);
		pos = size.pos;
		const sizeFieldBytes = pos - sizeOffset;
		const payloadOffset = pos;
		const end = payloadOffset + size.value;
		if (end > bytes.length) {
			throw new WasmFormatError('truncated section ' + sectionName(id) +
				': declared ' + size.value + ' byte(s) at offset ' + payloadOffset +
				', only ' + (bytes.length - payloadOffset) + ' left in the file');
		}
		const row = {
			id,
			name: sectionName(id),
			offset,
			sizeOffset,
			sizeFieldBytes,
			payloadOffset,
			size: size.value,
			customName: id === 0 ? customSectionName(bytes, payloadOffset, size.value) : null,
		};
		sections.push(row);
		pos = end;
	}
	return { version, headerBytes: HEADER_BYTES, sections };
}

/* gz of a byte range. `gzipCmd` routes through the host gzip (opt-in), which
 * is what the docs' published gz numbers were measured with. */
function gzipBytes(bytes, opts) {
	if (opts.gzipCmd) {
		const out = execFileSync('gzip', ['-' + opts.gzipLevel, '-c'], {
			input: bytes,
			maxBuffer: MAX_OVERHEAD,
		});
		return out.length;
	}
	return zlib.gzipSync(bytes, { level: opts.gzipLevel }).length;
}

/* Whole-file gz. In `--gzip-cmd` mode the path is handed to gzip so the header
 * carries FNAME exactly like `gzip -9 -c <path>` did when the docs' numbers
 * were taken; a section slice has no path and goes through stdin (no FNAME,
 * hence a 20-byte smaller header — the per-section column is a shape, not the
 * published number). */
function gzipFile(filePath, bytes, opts) {
	if (opts.gzipCmd) {
		const out = execFileSync('gzip', ['-' + opts.gzipLevel, '-c', filePath], {
			maxBuffer: MAX_OVERHEAD,
		});
		return out.length;
	}
	return zlib.gzipSync(bytes, { level: opts.gzipLevel }).length;
}

/**
 * Build the report for one module. `options`: `{ gzipLevel = 9, gzipCmd =
 * false, sectionGz = true, insns = null }`.
 *
 * The accounting is checked here, not by the renderer: `sum.total` must equal
 * `raw` byte for byte (header + every section's id byte + size field +
 * payload). `matchesFile` says so; a false there is a bug in this file, never
 * in the input.
 */
export function buildReport(filePath, input, options = {}) {
	const opts = {
		gzipLevel: options.gzipLevel ?? 9,
		gzipCmd: options.gzipCmd ?? false,
		sectionGz: options.sectionGz ?? true,
		insns: options.insns ?? null,
	};
	const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
	const parsed = parseWasmSections(bytes);
	const raw = bytes.length;
	const rows = parsed.sections.map((s) => {
		const share = raw > 0 ? (s.size * 100) / raw : 0;
		const gz = opts.sectionGz
			? gzipBytes(bytes.subarray(s.payloadOffset, s.payloadOffset + s.size), opts)
			: null;
		return {
			...s,
			bytes: s.size,
			percent: share,
			gz,
			gzPercent: gz === null || s.size === 0 ? null : (gz * 100) / s.size,
		};
	});
	const sectionBytes = rows.reduce((acc, r) => acc + r.size, 0);
	const covered = parsed.headerBytes +
		rows.reduce((acc, r) => acc + 1 + r.sizeFieldBytes + r.size, 0);
	const gz = gzipFile(filePath, bytes, opts);
	const insns = opts.insns;
	return {
		file: filePath,
		raw,
		gz,
		gzip: { level: opts.gzipLevel, impl: opts.gzipCmd ? 'gzip-cmd' : 'zlib' },
		headerBytes: parsed.headerBytes,
		version: parsed.version,
		sections: rows,
		sum: {
			sectionCount: rows.length,
			headerBytes: parsed.headerBytes,
			sectionBytes,
			// ids + size fields + payloads + header = the file, or the walk is wrong
			coveredBytes: covered,
			total: raw,
			matchesFile: covered === raw,
		},
		ratio: gz > 0 ? raw / gz : null,
		insns: insns ?? null,
		bytesPerInsn: insns ? raw / insns : null,
		gzPerInsn: insns ? gz / insns : null,
	};
}

/* ------------------------------------------------------------------ format */

const fmt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const pct = (n) => n.toFixed(2) + '%';
const signed = (n) => (n > 0 ? '+' : n < 0 ? '-' : '') + fmt(Math.abs(n));
const signedPct = (n) => (n > 0 ? '+' : n < 0 ? '-' : '') + Math.abs(n).toFixed(2) + '%';
const perInsn = (n) => n.toFixed(2);

function sectionLabel(s) {
	return s.customName ? s.name + ' "' + s.customName + '"' : s.name;
}

/** Render one module's report as the plain text the CLI prints. */
export function formatReport(report) {
	const lines = [];
	const head = (label, value) => lines.push('[wasm-size] ' + label.padEnd(9) + value);
	head('file', report.file);
	head('raw', fmt(report.raw) + ' B');
	head('gz', fmt(report.gz) + ' B  (' +
		pct(report.raw ? (report.gz * 100) / report.raw : 0) + ' of raw, ' +
		(report.ratio === null ? '-' : report.ratio.toFixed(2) + 'x') + ')  ' +
		(report.gzip.impl === 'zlib' ? 'zlib' : 'gzip -' + report.gzip.level + ' -c') +
		' level ' + report.gzip.level);
	head('header', fmt(report.headerBytes) + ' B  (' +
		pct(report.raw ? (report.headerBytes * 100) / report.raw : 0) + ')');
	head('sections', String(report.sections.length));
	lines.push('[wasm-size]');
	lines.push('[wasm-size]    id  ' + 'name'.padEnd(10) + 'bytes'.padStart(12) +
		'% raw'.padStart(9) + 'gz'.padStart(12) + 'gz %'.padStart(8));
	for (const s of report.sections) {
		lines.push('[wasm-size] ' + String(s.id).padStart(4) + '  ' + s.name.padEnd(10) +
			fmt(s.bytes).padStart(12) + pct(s.percent).padStart(9) +
			(s.gz === null ? '-'.padStart(12) : fmt(s.gz).padStart(12)) +
			(s.gzPercent === null ? '-'.padStart(8) : pct(s.gzPercent).padStart(8)) +
			(s.customName ? '  "' + s.customName + '"' : ''));
	}
	lines.push('[wasm-size]');
	lines.push('[wasm-size] sum      ' + fmt(report.sum.headerBytes) + ' B header + ' +
		fmt(report.sum.sectionBytes) + ' B payload + ' +
		fmt(report.sum.coveredBytes - report.sum.headerBytes - report.sum.sectionBytes) +
		' B section ids/size fields = ' + fmt(report.sum.coveredBytes) + ' B  ' +
		(report.sum.matchesFile ? 'ok (= file size)' : 'MISMATCH (file has ' + fmt(report.raw) + ' B)'));
	if (report.insns) {
		lines.push('[wasm-size] insns    ' + fmt(report.insns) + ' (given)');
		lines.push('[wasm-size] B/insn   ' + perInsn(report.bytesPerInsn) +
			'      gz/insn  ' + perInsn(report.gzPerInsn));
	}
	return lines.join('\n') + '\n';
}

/** Render a baseline-vs-candidate comparison (per section, aggregated by name
 *  so three custom sections do not become three unrelated rows). */
export function formatCompare(a, b) {
	const lines = [];
	const head = (label, value) => lines.push('[wasm-size] ' + label.padEnd(9) + value);
	const rawDelta = b.raw - a.raw;
	const gzDelta = b.gz - a.gz;
	head('compare', 'A ' + a.file);
	head('', 'B ' + b.file);
	head('gzip', (a.gzip.impl === 'zlib' ? 'zlib' : 'gzip -' + a.gzip.level) + ' level ' +
		a.gzip.level + ', same setting for both rows');
	lines.push('[wasm-size]');
	const pad = (s, w) => String(s).padStart(w);
	const dRaw = signed(rawDelta) + ' (' + signedPct(a.raw ? (rawDelta * 100) / a.raw : 0) + ')';
	const dGz = signed(gzDelta) + ' (' + signedPct(a.gz ? (gzDelta * 100) / a.gz : 0) + ')';
	lines.push('[wasm-size] ' + 'row'.padEnd(5) + pad('raw', 24) + pad('gz', 25));
	lines.push('[wasm-size] ' + 'A'.padEnd(5) + pad(fmt(a.raw), 24) + pad(fmt(a.gz), 25));
	lines.push('[wasm-size] ' + 'B'.padEnd(5) + pad(fmt(b.raw), 24) + pad(fmt(b.gz), 25));
	lines.push('[wasm-size] ' + 'delta'.padEnd(5) + pad(dRaw, 24) + pad(dGz, 25));
	lines.push('[wasm-size]');
	lines.push('[wasm-size] per section (raw bytes, aggregated by name; delta % is against A)');
	lines.push('[wasm-size] ' + 'name'.padEnd(12) + 'A'.padStart(12) + 'B'.padStart(12) +
		'delta'.padStart(12) + 'delta %'.padStart(9) + 'A gz'.padStart(12) + 'B gz'.padStart(12));
	const names = [];
	const byName = (r) => {
		const m = new Map();
		for (const s of r.sections) {
			const cur = m.get(s.name) || { bytes: 0, gz: 0 };
			cur.bytes += s.bytes;
			cur.gz += s.gz === null ? 0 : s.gz;
			m.set(s.name, cur);
		}
		return m;
	};
	const ma = byName(a);
	const mb = byName(b);
	for (const n of ma.keys()) names.push(n);
	for (const n of mb.keys()) if (!names.includes(n)) names.push(n);
	for (const n of names) {
		const va = ma.get(n) || { bytes: 0, gz: 0 };
		const vb = mb.get(n) || { bytes: 0, gz: 0 };
		const d = vb.bytes - va.bytes;
		/* A section that only exists on one side is "new"/"gone", not a 0.00%
		 * delta off a zero denominator. */
		const rel = va.bytes === 0
			? (vb.bytes === 0 ? '0.00%' : 'new')
			: signedPct((d * 100) / va.bytes);
		lines.push('[wasm-size] ' + n.padEnd(12) + fmt(va.bytes).padStart(12) +
			fmt(vb.bytes).padStart(12) + signed(d).padStart(12) +
			rel.padStart(9) + fmt(va.gz).padStart(12) + fmt(vb.gz).padStart(12));
	}
	if (a.insns && b.insns) {
		lines.push('[wasm-size]');
		lines.push('[wasm-size] per insn (A ' + fmt(a.insns) + ', B ' + fmt(b.insns) + ')');
		lines.push('[wasm-size] ' + 'row'.padEnd(5) + 'B/insn'.padStart(10) + 'gz/insn'.padStart(10));
		lines.push('[wasm-size] ' + 'A'.padEnd(5) + perInsn(a.bytesPerInsn).padStart(10) +
			perInsn(a.gzPerInsn).padStart(10));
		lines.push('[wasm-size] ' + 'B'.padEnd(5) + perInsn(b.bytesPerInsn).padStart(10) +
			perInsn(b.gzPerInsn).padStart(10));
		lines.push('[wasm-size] ' + 'delta'.padEnd(5) +
			signed(+(b.bytesPerInsn - a.bytesPerInsn).toFixed(2)).padStart(10) +
			signed(+(b.gzPerInsn - a.gzPerInsn).toFixed(2)).padStart(10));
	}
	return lines.join('\n') + '\n';
}

/** JSON shape for `--json` (one object per module; a compare adds `delta`). */
export function reportToJson(report) {
	return {
		file: report.file,
		raw: report.raw,
		gz: report.gz,
		gzip: report.gzip,
		version: report.version,
		headerBytes: report.headerBytes,
		ratio: report.ratio,
		sections: report.sections.map((s) => ({
			id: s.id,
			name: s.name,
			customName: s.customName,
			offset: s.offset,
			sizeFieldBytes: s.sizeFieldBytes,
			bytes: s.bytes,
			percent: s.percent,
			gz: s.gz,
			gzPercent: s.gzPercent,
		})),
		sum: report.sum,
		insns: report.insns,
		bytesPerInsn: report.bytesPerInsn,
		gzPerInsn: report.gzPerInsn,
	};
}

function compareJson(a, b) {
	const byName = (r) => {
		const m = new Map();
		for (const s of r.sections) {
			const cur = m.get(s.name) || { bytes: 0, gz: 0 };
			cur.bytes += s.bytes;
			cur.gz += s.gz === null ? 0 : s.gz;
			m.set(s.name, cur);
		}
		return m;
	};
	const ma = byName(a);
	const mb = byName(b);
	const names = [...ma.keys()];
	for (const n of mb.keys()) if (!names.includes(n)) names.push(n);
	return {
		mode: 'compare',
		a: reportToJson(a),
		b: reportToJson(b),
		delta: {
			raw: b.raw - a.raw,
			rawPercent: a.raw ? ((b.raw - a.raw) * 100) / a.raw : 0,
			gz: b.gz - a.gz,
			gzPercent: a.gz ? ((b.gz - a.gz) * 100) / a.gz : 0,
			sections: names.map((n) => {
				const va = ma.get(n) || { bytes: 0, gz: 0 };
				const vb = mb.get(n) || { bytes: 0, gz: 0 };
				return {
					name: n,
					aBytes: va.bytes,
					bBytes: vb.bytes,
					deltaBytes: vb.bytes - va.bytes,
					aGz: va.gz,
					bGz: vb.gz,
					deltaGz: vb.gz - va.gz,
				};
			}),
		},
	};
}

/* --------------------------------------------------------------------- cli */

const USAGE = [
	'usage: node tools/x64lang/wasm-size-report.mjs <file.wasm> [options]',
	'       node tools/x64lang/wasm-size-report.mjs --compare A.wasm B.wasm [options]',
	'',
	'  --insns N          also report B/insn and gz/insn for N x86 instructions',
	'  --gzip-level N     zlib level 1..9 (default 9)',
	'  --gzip-cmd         measure gz with the host `gzip -N -c` (reproduces the',
	'                     docs numbers exactly; default is in-process zlib)',
	'  --no-section-gz    skip the per-section gz column',
	'  --json             machine-readable report on stdout',
	'  -h, --help',
	'',
	'exit: 0 report rendered, 1 unreadable/invalid input, 2 usage error',
].join('\n') + '\n';

function usageError(message) {
	process.stderr.write('[wasm-size] ' + message + '\n' + USAGE);
	process.exit(2);
}

function readModule(filePath) {
	const resolved = path.resolve(filePath);
	let bytes;
	try {
		bytes = fs.readFileSync(resolved);
	} catch (err) {
		throw new WasmFormatError('cannot read ' + filePath + ': ' + err.message);
	}
	return { resolved, bytes };
}

export function main(argv) {
	const files = [];
	const opts = { gzipLevel: 9, gzipCmd: false, sectionGz: true, insns: null };
	let json = false;
	let compare = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		switch (arg) {
			case '-h':
			case '--help':
				process.stdout.write(USAGE);
				process.exit(0);
				break;
			case '--json': json = true; break;
			case '--gzip-cmd': opts.gzipCmd = true; break;
			case '--no-section-gz': opts.sectionGz = false; break;
			case '--compare': compare = true; break;
			case '--gzip-level': {
				const v = Number(argv[++i]);
				if (!Number.isInteger(v) || v < 1 || v > 9) usageError('--gzip-level needs 1..9');
				opts.gzipLevel = v;
				break;
			}
			case '--insns': {
				const v = Number(argv[++i]);
				if (!Number.isInteger(v) || v <= 0) usageError('--insns needs a positive integer');
				opts.insns = v;
				break;
			}
			default:
				if (arg.startsWith('-')) usageError('unknown option: ' + arg);
				files.push(arg);
		}
	}
	if (compare) {
		if (files.length !== 2) usageError('--compare needs exactly two .wasm paths');
	} else if (files.length !== 1) {
		usageError(files.length ? 'one .wasm path expected, got ' + files.length : 'no input file');
	}

	try {
		if (compare) {
			const a = readModule(files[0]);
			const b = readModule(files[1]);
			const ra = buildReport(a.resolved, a.bytes, opts);
			const rb = buildReport(b.resolved, b.bytes, opts);
			if (json) {
				process.stdout.write(JSON.stringify(compareJson(ra, rb), null, 2) + '\n');
			} else {
				process.stdout.write(formatCompare(ra, rb));
			}
		} else {
			const one = readModule(files[0]);
			const report = buildReport(one.resolved, one.bytes, opts);
			if (json) {
				process.stdout.write(JSON.stringify(reportToJson(report), null, 2) + '\n');
			} else {
				process.stdout.write(formatReport(report));
			}
		}
	} catch (err) {
		if (err instanceof WasmFormatError) {
			process.stderr.write('[wasm-size] error: ' + err.message + '\n');
			process.exit(1);
		}
		throw err;
	}
	process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2));
}