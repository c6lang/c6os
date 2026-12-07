#!/usr/bin/env node
/*
 * check-x87-golden.mjs — pins tools/x64lang/x87-golden.mjs and the committed
 * rows of tools/x64lang/x87-golden.json: the 800 base rows (200 per op) plus the
 * 76 appended fyl2xp1 wide-range rows that close the plan's §9f.3 coverage gap.
 *
 * The §S4 acceptance for the x87 80-bit transcendentals is "the guest's 80-bit
 * result is bit-identical to the golden vector" for N>=200 inputs per
 * instruction (docs/x64lang-direct-d3-plan.md).  Those vectors — not the CPU —
 * define "exact" (real x87 hardware is only ~1 ULP and is not correctly
 * rounded), so a conformance report is only worth its "mismatches=0" if the
 * vectors still are what the generator produces.  This check pins five things:
 *
 *   1. the harness still passes its own selftest and still carries at least its
 *      72 assertions (the count is parsed out of the output, never assumed);
 *
 *   2. no drift: `gen --n 200` with the committed seed reproduces the committed
 *      file BYTE FOR BYTE (both sha256s are printed).  A hand-edited vector, a
 *      moved seed, a new input set or any change to the reference arithmetic
 *      that moves a single result fails here with the first differing byte;
 *
 *   3. shape: 876 rows (200 per op plus the 76 appended §9f.3 fyl2xp1 wide
 *      rows), every `in`/`out` a 20-hex-digit 0x… value, every base input a
 *      finite 80-bit number (the appended tail may carry ±inf/NaN operands),
 *      `fpatan` rows with two inputs (the others with one / two), and a note on
 *      every row;
 *
 *   4. the comparison is bit-exact, not a float compare: the file's own `out`
 *      column fed back through `check` reports mismatches=0 and exits 0, while
 *      ONE 1-ULP change to a single row reports exactly mismatches=1 with
 *      `ulp 1` and exits 1 — and that change is invisible to a double (the
 *      assertion proves it), so a float comparison would have passed it;
 *
 *   5. an independent reference: six rows (at least one per op, chosen by a
 *      seeded rule) are recomputed here from scratch with BigInt fixed-point
 *      series for exp/ln/atan/atanh — no floats, no bc, nothing imported from
 *      the tool — and must agree to within 1 ULP of the 80-bit format.  The
 *      same code then re-derives all rows as one extra assertion, so a
 *      systematically wrong reference in the harness is caught as well.
 *
 * bc: the harness hardcodes /usr/bin/bc for `gen` and `selftest`.  The path is
 * located explicitly (never assumed from the inherited PATH, which CI sets to
 * /usr/bin:/bin), and if bc is genuinely absent the two bc-dependent legs are
 * announced as SKIP lines instead of silently passing.
 *
 * Offline and hermetic: no network, no lift, no wasm toolchain, no docker.  It
 * runs one `gen` (the ~5 s bc batch) plus three tiny `check`/`selftest` runs.
 *
 * Usage: node tools/x64lang/check-x87-golden.mjs
 * Exit codes: 0 all assertions passed, 1 a failure.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TOOL = path.join(HERE, 'x87-golden.mjs');
const VECTORS_REL = 'tools/x64lang/x87-golden.json';
const VECTORS = path.join(REPO, VECTORS_REL);

/* The four instructions, their input arity and the pinned shape. */
const OPS = ['f2xm1', 'fyl2x', 'fyl2xp1', 'fpatan'];
const ARITY = { f2xm1: 1, fyl2x: 2, fyl2xp1: 2, fpatan: 2 };
const ROWS = 876;
const PER_OP = 200;
/* Plan §9f.3: the base corpus stops at |x| = 2^65, so the |x| >= 2^80 and
 * |x| >= 2^854 paths of the landed fyl2xp1 had no oracle row.  These are the
 * rows appended after the four base blocks, and the counts they carry. */
const WIDE_FYL2XP1 = 76;
const PER_OP_COUNTS = {
	f2xm1: 200,
	fyl2x: 200,
	fyl2xp1: 200 + WIDE_FYL2XP1,
	fpatan: 200,
};
const NONFINITE_INPUTS = 20; /* input words in the appended wide rows only */
const DEFINED_ROWS = 38; /* rows whose result the definition fixes, not RNE */
const INDEFINITE = '0xffffc000000000000000';
const QUIET_BIT = 1n << 62n;
const MIN_SELFTEST_ASSERTIONS = 72;
const SEED = '0x9e3779b97f4a7c15';
const BC_SCALE = 60;
const HEX80 = /^0x[0-9a-f]{20}$/;

const started = process.hrtime.bigint();
const failures = [];
let checks = 0;
let skipped = 0;

function ok(cond, what) {
	checks += 1;
	if (cond) {
		process.stdout.write('ok: ' + what + '\n');
	} else {
		failures.push(what);
		process.stdout.write('FAIL: ' + what + '\n');
	}
}

function skip(what) {
	skipped += 1;
	process.stdout.write('SKIP: ' + what + '\n');
}

function note(text) {
	process.stdout.write('[x87-golden-check] ' + text + '\n');
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'x87-golden-'));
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
		maxBuffer: 64 * 1024 * 1024,
	});
}

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ------------------------------------------------------------ 80-bit codec */

/* Read independently of the harness: 0x + (sign<<15|exp:16) + (significand:64). */
function decode80(hex) {
	const m = HEX80.exec(hex);
	if (!m) throw new Error('not an 80-bit hex value: ' + JSON.stringify(hex));
	const hi = BigInt('0x' + hex.slice(2, 6));
	return { sign: (hi >> 15n) & 1n, E: hi & 0x7fffn, M: BigInt('0x' + hex.slice(6)) };
}

function isFinite80(v) {
	return v.E !== 0x7fffn;
}

/* value = M * 2^p: p = -16445 for subnormals/zero, E-16446 for normals. */
function partsOf(v) {
	return { p: v.E === 0n ? -16445 : Number(v.E) - 16446, M: v.M };
}

/* The one deliberate float in this file: used only to *prove* that a 1-ULP
 * difference is invisible to a double, i.e. that a float compare would miss it. */
function floatOf80(hex) {
	const v = decode80(hex);
	const { p, M } = partsOf(v);
	return (v.sign === 1n ? -1 : 1) * Number(M) * Math.pow(2, p);
}

/* ------------------------------------------------------------------- bc */

const BC_CANDIDATES = [
	'/usr/bin/bc',
	'/bin/bc',
	'/usr/local/bin/bc',
	'/usr/pkg/bin/bc',
	'/opt/homebrew/bin/bc',
];
const HARNESS_BC = '/usr/bin/bc'; // hardcoded in tools/x64lang/x87-golden.mjs

function findBc() {
	for (const candidate of BC_CANDIDATES) {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			/* try the next one */
		}
	}
	return null;
}

/* --------------------------------------------------------------- the file */

note('repo: ' + REPO);
note('vectors: ' + VECTORS_REL);

let raw = null;
try {
	raw = fs.readFileSync(VECTORS);
} catch {
	raw = null;
}
ok(raw !== null, 'the committed vector file exists (' + VECTORS_REL + ')');

let doc = null;
if (raw !== null) {
	try {
		doc = JSON.parse(raw.toString('utf8'));
	} catch {
		doc = null;
	}
}
ok(doc !== null && Array.isArray(doc.vectors),
	'the committed vector file is JSON with a vectors array');

const committedSha = raw === null ? '(missing)' : sha256(raw);
note('sha256(' + VECTORS_REL + ') = ' + committedSha);

/* The header pins the reference standard and the generator inputs. */
ok(doc !== null && doc.format === 'x64lang-x87-golden' && doc.version === 1,
	'header: format is x64lang-x87-golden, version 1');
ok(doc !== null && doc.seed === SEED,
	'header: the committed PRNG seed is ' + SEED + ' (what gen uses)');
ok(doc !== null && doc.n_per_op === PER_OP && doc.counts !== null &&
	OPS.every((op) => doc.counts[op] === PER_OP_COUNTS[op]),
	'header: n_per_op is 200 and counts say 200 per op plus the ' + WIDE_FYL2XP1 +
		' appended §9f.3 wide fyl2xp1 rows');
ok(doc !== null && doc.supplement !== null && typeof doc.supplement === 'object' &&
	doc.supplement.fyl2xp1_wide === WIDE_FYL2XP1,
	'header: the ' + WIDE_FYL2XP1 + ' appended §9f.3 wide rows are declared');
ok(doc !== null && doc.bc !== null && doc.bc.tool === HARNESS_BC &&
	doc.bc.scale === BC_SCALE && doc.bc.invocations === 1,
	'header: the reference is pinned (bc -l at scale ' + BC_SCALE + ', one batch)');

const vectors = doc !== null && Array.isArray(doc.vectors) ? doc.vectors : [];

/* ------------------------------------------------------------------ shape */

{
	const perOp = Object.create(null);
	for (const op of OPS) perOp[op] = 0;
	let badOp = 0;
	let badOut = 0;
	let badIn = 0;
	let badArity = 0;
	let nonFiniteIn = 0;
	let wideNonFiniteIn = 0;
	let foreignNonFiniteIn = 0;
	let noNote = 0;
	for (let i = 0; i < vectors.length; i += 1) {
		const row = vectors[i];
		if (typeof row.op !== 'string' || !(row.op in ARITY)) badOp += 1;
		else perOp[row.op] += 1;
		if (typeof row.out !== 'string' || !HEX80.test(row.out)) badOut += 1;
		if (!Array.isArray(row.in) || row.in.length !== ARITY[row.op]) badArity += 1;
		if (Array.isArray(row.in)) {
			for (const h of row.in) {
				if (typeof h !== 'string' || !HEX80.test(h)) badIn += 1;
				else if (!isFinite80(decode80(h))) {
					nonFiniteIn += 1;
					/* Only the appended §9f.3 tail may carry inf/NaN operands. */
					if (i >= ROWS - WIDE_FYL2XP1 && row.op === 'fyl2xp1') wideNonFiniteIn += 1;
					else foreignNonFiniteIn += 1;
				}
			}
		}
		if (typeof row.note !== 'string' || row.note.trim() === '') noNote += 1;
	}
	ok(vectors.length === ROWS, 'shape: exactly ' + ROWS + ' rows (' + vectors.length + ')');
	ok(OPS.every((op) => perOp[op] === PER_OP_COUNTS[op]),
		'shape: 200 base rows per op plus the ' + WIDE_FYL2XP1 + ' appended fyl2xp1 rows (' +
			OPS.map((op) => op + '=' + perOp[op]).join(', ') + ')');
	ok(badOp === 0, 'shape: every row names one of the four ops');
	ok(badOut === 0, 'shape: every out is a 20-hex-digit 0x… value');
	ok(badIn === 0, 'shape: every in is a 20-hex-digit 0x… value');
	ok(nonFiniteIn === NONFINITE_INPUTS && wideNonFiniteIn === NONFINITE_INPUTS &&
		foreignNonFiniteIn === 0,
		'shape: exactly ' + NONFINITE_INPUTS + ' non-finite input words, all in the ' +
			'appended fyl2xp1 tail (' + nonFiniteIn + ' total, ' + wideNonFiniteIn +
			' wide, ' + foreignNonFiniteIn + ' foreign)');
	ok(badArity === 0,
		'shape: input arity matches the op (f2xm1 1, fyl2x/fyl2xp1 2, fpatan 2 — ' +
			'fpatan rows carry two inputs)');
	ok(noNote === 0, 'shape: every row carries a note');

	/* The policy rows the plan quotes: the model must really produce ±inf and -0. */
	const policy = { inf: 0, nan: 0, negZero: 0, subnormal: 0 };
	for (const row of vectors) {
		const v = decode80(row.out);
		if (v.E === 0x7fffn) {
			if (v.M === 1n << 63n) policy.inf += 1;
			else policy.nan += 1;
		} else if (v.M === 0n) {
			if (v.sign === 1n) policy.negZero += 1;
		} else if (v.M < 1n << 63n) policy.subnormal += 1;
	}
	ok(policy.inf === 17,
		'policy: the vector file contains 17 infinity rows, 4 overflow plus the ' +
			'defined -1/+inf ones (' + policy.inf + ')');
	ok(policy.nan === 18,
		'policy: the vector file contains 18 NaN rows: 12 indefinite (#IA) and 6 ' +
			'quieted NaN operands (' + policy.nan + ')');
	ok(vectors.filter((row) => row.out === INDEFINITE).length === 12,
		'policy: exactly 12 rows carry the x87 indefinite ' + INDEFINITE);
	ok(policy.negZero === 9,
		'policy: the vector file contains 9 negative-zero rows: 8 negative ' +
			'underflows plus 1 signed zero product (' + policy.negZero + ')');
	ok(policy.subnormal > 0,
		'policy: the vector file exercises the subnormal results (' + policy.subnormal + ' rows)');
}

/* -------------------------------------------- the comparison is bit-exact */

/* The file's own `out` column, in vector order, is what a conforming guest
 * prints; feeding it back through `check` must be a clean pass. */
function gotFromOuts(rows) {
	return rows.map((row) => row.out).join('\n') + '\n';
}

let tamperIndex = -1;
const positiveGotPath = path.join(TMP, 'got-positive.txt');
const negativeGotPath = path.join(TMP, 'got-negative.txt');

if (vectors.length !== ROWS) {
	skip('check: the vector file is not the expected ' + ROWS + ' rows, comparison legs not run');
} else {
	/* Positive leg: the file's own out column. */
	fs.writeFileSync(positiveGotPath, gotFromOuts(vectors));
	const positiveRun = runTool(['check', '--vectors', VECTORS_REL, '--got', positiveGotPath]);
	ok(positiveRun.status === 0,
		'check: the file\'s own out values round-trip with exit 0 (status ' +
			positiveRun.status + ')');
	ok(new RegExp('N=' + ROWS + ' mismatches=0').test(positiveRun.stdout),
		'check: the positive pass reports N=' + ROWS + ' mismatches=0 (' +
			(/N=\d+ mismatches=\d+/.exec(positiveRun.stdout) || ['no summary line'])[0] + ')');

	/* Negative leg: one neighbouring 1-ULP value, chosen deterministically
	 * among the normal rows whose neighbour collapses to the same double. */
	const tampered = vectors.map((row) => row.out);
	for (let i = 0; i < vectors.length; i += 1) {
		const out = vectors[i].out;
		const v = decode80(out);
		if (v.E === 0n || v.E === 0x7fffn) continue; // normals only
		const last = out.slice(-1);
		if (last === 'f') continue; // a carry would move more than 1 ULP
		const bumped = out.slice(0, -1) + (parseInt(last, 16) + 1).toString(16);
		if (floatOf80(out) !== floatOf80(bumped)) continue; // must be a double blind spot
		/* One hex digit in the last nibble of the 64-bit significand is exactly
		 * one ULP of the 80-bit format. */
		tamperIndex = i;
		tampered[i] = bumped;
		break;
	}
	ok(tamperIndex >= 0,
		'negative: found a row whose 1-ULP neighbour is invisible to a double');
	if (tamperIndex >= 0) {
		const original = vectors[tamperIndex].out;
		const bumped = tampered[tamperIndex];
		note('tamper: row ' + tamperIndex + ' (' + vectors[tamperIndex].op + ') ' +
			original + ' -> ' + bumped + ' (one hex digit, exactly 1 ULP)');
		ok(floatOf80(original) === floatOf80(bumped),
			'negative: the 1-ULP change is the SAME double (' + floatOf80(original) +
				'), so a float compare could not see it');
		let differing = 0;
		for (let i = 0; i < vectors.length; i += 1) {
			if (tampered[i] !== vectors[i].out) differing += 1;
		}
		ok(differing === 1, 'negative: exactly one of the ' + ROWS + ' rows was changed');

		fs.writeFileSync(negativeGotPath, gotFromOuts(tampered.map((out) => ({ out }))));
		const negativeRun = runTool(['check', '--vectors', VECTORS_REL, '--got', negativeGotPath]);
		ok(negativeRun.status === 1,
			'negative: check exits 1 on a single 1-ULP change (status ' +
				negativeRun.status + ')');
		ok(new RegExp('N=' + ROWS + ' mismatches=1').test(negativeRun.stdout),
			'negative: check reports exactly mismatches=1');
		ok(/(^|\n) {2}ulp +1(\n|$)/.test(negativeRun.stdout),
			'negative: check reports the distance as "ulp 1" (bit-exact, not approximate)');
		ok(new RegExp('(^|\\n)row ' + tamperIndex + ' ').test(negativeRun.stdout),
			'negative: check names the tampered row (' + tamperIndex + ')');
		/* And the positive expectation really does fail on this input. */
		ok(!/mismatches=0/.test(negativeRun.stdout),
			'negative: the tampered file fails the positive expectation, as designed');
	} else {
		skip('negative: no suitable 1-ULP tamper row, check leg not run');
	}
}

/* ------------------------------------------------------ selftest and no drift */

const bcPath = findBc();
const bcUsable = bcPath === HARNESS_BC;
if (bcPath === null) {
	note('bc is not installed, so tools/x64lang/x87-golden.mjs cannot run gen or selftest');
	note('the shape, check and independent-reference legs above and below still ran');
	skip('selftest: bc is genuinely missing on this machine');
	skip('determinism: bc is genuinely missing on this machine');
} else if (!bcUsable) {
	ok(false, 'bc was found at ' + bcPath + ', but tools/x64lang/x87-golden.mjs ' +
		'hardcodes ' + HARNESS_BC + ' (gen and selftest need it there)');
} else {
	note('bc: ' + bcPath);

	/* 1. selftest — the harness' own assertions, count parsed, never assumed. */
	const selftest = runTool(['selftest']);
	const selftestLine = /selftest ok: (\d+) assertions/.exec(selftest.stdout || '');
	const assertionCount = selftestLine ? Number(selftestLine[1]) : -1;
	ok(selftest.status === 0, 'selftest: exits 0');
	ok(assertionCount >= MIN_SELFTEST_ASSERTIONS,
		'selftest: reports ' + (assertionCount < 0 ? 'no assertion count' : assertionCount) +
			' assertions (must be >= ' + MIN_SELFTEST_ASSERTIONS + ')');

	/* 2. no drift — regenerate with the committed seed and compare bytes. */
	const regenPath = path.join(TMP, 'regen.json');
	const gen = runTool(['gen', '--n', String(PER_OP), '--out', regenPath]);
	ok(gen.status === 0, 'gen --n 200 exits 0');
	if (gen.status !== 0) {
		note('gen failed: ' + ((gen.stderr || gen.stdout || '').trim().split('\n').pop() ||
			'no output'));
	}
	let regen = null;
	try {
		regen = fs.readFileSync(regenPath);
	} catch {
		regen = null;
	}
	ok(regen !== null, 'gen --n 200 wrote a vector file');
	const regenSha = regen === null ? '(none)' : sha256(regen);
	note('sha256(regen)      = ' + regenSha);
	if (regen !== null) {
		const identical = raw !== null && regen.length === raw.length && regen.equals(raw);
		if (!identical && raw !== null) {
			const limit = Math.min(regen.length, raw.length);
			let at = 0;
			while (at < limit && regen[at] === raw[at]) at += 1;
			note('first difference at byte ' + at + ' (regen ' + regen.length + ' B, ' +
				'committed ' + raw.length + ' B)');
			const slice = (buf) => JSON.stringify(buf.subarray(at, at + 60).toString('utf8'));
			note('  regen    : ' + slice(regen));
			note('  committed: ' + slice(raw));
			/* A different bc build is an environment change, not a vector edit —
			 * say so instead of leaving the reader to diff 158 KB by hand. */
			try {
				const a = JSON.parse(raw.toString('utf8'));
				const b = JSON.parse(regen.toString('utf8'));
				if (JSON.stringify(a.vectors) === JSON.stringify(b.vectors)) {
					note('the rows are identical; the header differs (bc here: ' +
						JSON.stringify(b.bc) + ' vs committed ' + JSON.stringify(a.bc) + ')');
				}
			} catch {
				/* unparseable output is already reported above */
			}
		}
		ok(identical,
			'no drift: gen --n 200 reproduces the committed file byte for byte ' +
			'(sha256 ' + regenSha + ')');
	} else {
		skip('no drift: gen produced no file, byte comparison not run');
	}
}

/* ------------------------------------ independent reference (BigInt, no bc) */

/*
 * A deliberately separate implementation of the reference: fixed-point
 * BigDecimal-style numbers (value = n * 2^e, |n| < 2^256, round-to-nearest-even
 * on every operation) and power series for expm1 / ln / atan / atanh.  No
 * floats, no bc, and nothing imported from tools/x64lang/x87-golden.mjs, so it
 * can disagree with the harness only if one of the two is wrong.
 */
const BF_BITS = 256;
const BF_EPS = BF_BITS + 8; // a term this far below the sum no longer matters

const BF_ZERO = { n: 0n, e: 0 };
const BF_ONE = { n: 1n, e: 0 };
const BF_HALF = { n: 1n, e: -1 };
const BF_TWO = { n: 2n, e: 0 };

function bitlen(n) {
	return n === 0n ? 0 : (n < 0n ? -n : n).toString(2).length;
}

function bfNorm(n, e) {
	if (n === 0n) return { n: 0n, e: 0 };
	const negative = n < 0n;
	if (negative) n = -n;
	const bits = bitlen(n);
	if (bits > BF_BITS) {
		const shift = bits - BF_BITS;
		const rest = n & ((1n << BigInt(shift)) - 1n);
		n >>= BigInt(shift);
		e += shift;
		const half = 1n << BigInt(shift - 1);
		if (rest > half || (rest === half && (n & 1n) === 1n)) n += 1n;
		if (bitlen(n) > BF_BITS) {
			n >>= 1n;
			e += 1;
		}
	}
	return { n: negative ? -n : n, e };
}

function bfAdd(a, b) {
	if (a.n === 0n) return { n: b.n, e: b.e };
	if (b.n === 0n) return { n: a.n, e: a.e };
	const e = Math.min(a.e, b.e);
	return bfNorm((a.n << BigInt(a.e - e)) + (b.n << BigInt(b.e - e)), e);
}

function bfSub(a, b) {
	return bfAdd(a, { n: -b.n, e: b.e });
}

function bfMul(a, b) {
	return bfNorm(a.n * b.n, a.e + b.e);
}

function bfDiv(a, b) {
	if (b.n === 0n) throw new Error('division by zero');
	if (a.n === 0n) return BF_ZERO;
	const guard = BF_EPS + bitlen(b.n) - bitlen(a.n);
	const shift = guard < 0 ? 0 : guard;
	return bfNorm((a.n << BigInt(shift)) / b.n, a.e - b.e - shift);
}

function bfCmp(a, b) {
	if (a.n === 0n) return b.n === 0n ? 0 : b.n < 0n ? 1 : -1;
	if (b.n === 0n) return a.n < 0n ? -1 : 1;
	if (a.n < 0n !== b.n < 0n) return a.n < 0n ? -1 : 1;
	const e = Math.min(a.e, b.e);
	const x = a.n << BigInt(a.e - e);
	const y = b.n << BigInt(b.e - e);
	return x < y ? -1 : x > y ? 1 : 0;
}

function bfCmpAbs(a, b) {
	return bfCmp({ n: a.n < 0n ? -a.n : a.n, e: a.e }, { n: b.n < 0n ? -b.n : b.n, e: b.e });
}

function bfNeg(a) {
	return { n: -a.n, e: a.e };
}

/** |a| <= |s| * 2^-BF_EPS: the tail of a series has stopped mattering. */
function bfNegligible(a, s) {
	if (a.n === 0n) return true;
	if (s.n === 0n) return false;
	const ea = a.e;
	const es = s.e - BF_EPS;
	const e = Math.min(ea, es);
	const x = (a.n < 0n ? -a.n : a.n) << BigInt(ea - e);
	const y = (s.n < 0n ? -s.n : s.n) << BigInt(es - e);
	return x <= y;
}

/** 2 * atanh(u) = ln((1+u)/(1-u)); converges ~5 bits/term for |u| <= 0.2. */
function atanhTwice(u) {
	if (u.n === 0n) return BF_ZERO;
	const u2 = bfMul(u, u);
	let term = u;
	let sum = u;
	let k = 1n;
	for (;;) {
		term = bfMul(term, u2);
		const t = bfDiv(term, { n: 2n * k + 1n, e: 0 });
		sum = bfAdd(sum, t);
		k += 1n;
		if (bfNegligible(t, sum)) break;
		if (k > 20000n) throw new Error('atanh did not converge');
	}
	return bfMul(BF_TWO, sum);
}

/** exp(t) - 1 by its power series; |t| <= ln 2, so there is no cancellation. */
function expm1(t) {
	if (t.n === 0n) return BF_ZERO;
	let term = t;
	let sum = t;
	let k = 2n;
	for (;;) {
		term = bfDiv(bfMul(term, t), { n: k, e: 0 });
		sum = bfAdd(sum, term);
		k += 1n;
		if (bfNegligible(term, sum)) break;
		if (k > 2000n) throw new Error('expm1 did not converge');
	}
	return sum;
}

function isqrtBi(v) {
	if (v < 2n) return v;
	let x = v;
	let y = (x + 1n) / 2n;
	while (y < x) {
		x = y;
		y = (x + v / x) / 2n;
	}
	return x;
}

function bfSqrt(a) {
	if (a.n < 0n) throw new Error('square root of a negative value');
	if (a.n === 0n) return BF_ZERO;
	let n = a.n;
	let e = a.e;
	const shift = BF_BITS + 24 - bitlen(n);
	if (shift >= 0) {
		n <<= BigInt(shift);
		e -= shift;
	} else {
		n >>= BigInt(-shift);
		e += -shift;
	}
	if (e % 2 !== 0) {
		n <<= 1n;
		e -= 1;
	}
	return bfNorm(isqrtBi(n), e / 2);
}

/** atan(x) for 0 <= x <= 1: three halvings (atan x = 2 atan(x/(1+sqrt(1+x²))))
 *  then the Taylor series. */
function atanUnit(x0) {
	if (x0.n === 0n) return BF_ZERO;
	let x = x0;
	let doublings = 0;
	for (let i = 0; i < 3; i += 1) {
		x = bfDiv(x, bfAdd(BF_ONE, bfSqrt(bfAdd(BF_ONE, bfMul(x, x)))));
		doublings += 1;
	}
	const x2 = bfMul(x, x);
	let term = x;
	let sum = x;
	let j = 1n;
	let minus = true;
	for (;;) {
		term = bfMul(term, x2);
		const t = bfDiv(term, { n: 2n * j + 1n, e: 0 });
		sum = minus ? bfSub(sum, t) : bfAdd(sum, t);
		minus = !minus;
		j += 1n;
		if (bfNegligible(t, sum)) break;
		if (j > 20000n) throw new Error('atan did not converge');
	}
	let theta = sum;
	for (let i = 0; i < doublings; i += 1) theta = bfMul(BF_TWO, theta);
	return theta;
}

/** Exact decimal text (the known expansions of pi and ln 2) -> BigFloat. */
function parseDecimal(text) {
	const m = /^(\d*)\.(\d*)$/.exec(text);
	if (!m) throw new Error('cannot parse decimal ' + text);
	const digits = BigInt((m[1] || '0') + m[2]);
	return bfDiv({ n: digits, e: 0 }, { n: 10n ** BigInt(m[2].length), e: 0 });
}

/* 70 digits are overwhelmingly more than the 64-bit significand needs (they are
 * quoted here, not read from the harness, so a change there cannot move them). */
const PI = parseDecimal('3.1415926535897932384626433832795028841971693993751058209749445923078164');
const LN2 = parseDecimal('0.6931471805599453094172321214581765680755001343602552541206800094933936');
const HALF_PI = bfMul(BF_HALF, PI);

/** ln(M * 2^p) for an exact dyadic (M > 0). */
function lnParts(M, p) {
	if (M <= 0n) throw new Error('ln of a non-positive value');
	let d = bitlen(M) - 1; // m = M/2^d in [1,2); ln = ln(m) + (d+p) ln2
	if (M * M > 1n << BigInt(2 * d + 1)) d += 1; // m > sqrt(2): halve it
	const twoD = 1n << BigInt(d);
	const u = bfDiv({ n: M - twoD, e: 0 }, { n: M + twoD, e: 0 }); // (m-1)/(m+1), exact numerator
	const lm = atanhTwice(u);
	const e = d + p;
	return e === 0 ? lm : bfAdd(lm, bfMul({ n: BigInt(e), e: 0 }, LN2));
}

/** 2^x - 1 for |x| <= 1. */
function exp2m1(x) {
	return expm1(bfMul(x, LN2));
}

/** ln(1 + x) for x > -1, with x = sign * M * 2^p. */
function ln1pParts(M, p, sign) {
	if (M === 0n) return BF_ZERO;
	const x = { n: sign < 0n ? -M : M, e: p };
	const k = -p - 1; // |x| <= 1/2  <=>  M <= 2^k
	if (k >= 0 && M <= 1n << BigInt(k)) {
		/* w = x/(2+x), |w| <= 1/3.  For a tiny x this keeps the relative
		 * precision that forming 1+x in 256 bits would destroy. */
		return atanhTwice(bfDiv(x, bfAdd(BF_TWO, x)));
	}
	/* |x| > 1/2: 1+x is an exact dyadic; form it exactly and take its log. */
	let v;
	let vp;
	if (p >= 0) {
		const mi = M << BigInt(p);
		v = sign < 0n ? mi - 1n : mi + 1n;
		vp = 0;
	} else {
		const base = 1n << BigInt(-p);
		v = sign < 0n ? base - M : base + M;
		vp = p;
	}
	if (v <= 0n) throw new Error('log of a non-positive 1+x');
	return lnParts(v, vp);
}

/** Build a 20-hex-digit 80-bit value from its fields (the file's own layout). */
function encode80(sign, E, M) {
	return '0x' + ((sign << 15n) | E).toString(16).padStart(4, '0') +
		M.toString(16).padStart(16, '0');
}

/*
 * The fyl2xp1 rows whose result is fixed by the instruction definition rather
 * than by correct rounding.  Evaluated from the two encodings alone, against
 * the standard the plan's §9f records: NaN -> the quieted payload, x = -1 ->
 * -inf (#Z), x < -1 -> indefinite (#IA), x = +/-0 -> the committed +0 unless
 * the other operand is infinite, x = +inf -> +-inf by y's sign, y = inf -> +-inf,
 * y = 0 -> the signed zero product.  Returns null inside the ordinary
 * (correctly rounded, finite, x > -1) domain -- those rows are checked against
 * the BigInt series reference instead.
 */
function fyl2xp1Defined(ins) {
	const x = decode80(ins[0]);
	const y = decode80(ins[1]);
	const TOP = 1n << 63n;
	const xNaN = x.E === 0x7fffn && x.M !== TOP;
	const yNaN = y.E === 0x7fffn && y.M !== TOP;
	if (xNaN || yNaN) {
		const src = xNaN ? x : y;
		return { out: encode80(src.sign, 0x7fffn, src.M | QUIET_BIT), why: 'NaN operand' };
	}
	const yInf = y.E === 0x7fffn;
	const yZero = y.E === 0n && y.M === 0n;
	if (x.E === 0x7fffn) {
		if (x.sign === 1n) return { out: INDEFINITE, why: 'x = -inf' };
		if (yZero) return { out: INDEFINITE, why: 'x = +inf, y = 0 (0*inf)' };
		return { out: encode80(y.sign, 0x7fffn, TOP), why: 'x = +inf' };
	}
	if (x.E === 0n && x.M === 0n) {
		if (yInf) return { out: INDEFINITE, why: 'x = +-0, y = inf (0*inf)' };
		return { out: encode80(0n, 0n, 0n), why: 'x = +-0 -> committed +0' };
	}
	if (x.sign === 1n && x.E === 16383n && x.M === TOP) {
		if (yZero) return { out: INDEFINITE, why: 'x = -1, y = 0 (0*inf)' };
		return { out: encode80(y.sign ^ 1n, 0x7fffn, TOP), why: 'x = -1 -> -inf (#Z)' };
	}
	if (x.sign === 1n && (x.E > 16383n || (x.E === 16383n && x.M > TOP))) {
		return { out: INDEFINITE, why: 'x < -1' };
	}
	if (yInf) return { out: encode80(y.sign ^ x.sign, 0x7fffn, TOP), why: 'y = inf' };
	if (yZero) return { out: encode80(y.sign ^ x.sign, 0n, 0n), why: 'y = 0' };
	return null;
}

/** The four instructions, computed from the 80-bit inputs alone. */
function independentRef(op, ins) {
	if (op === 'f2xm1') {
		const x = decode80(ins[0]);
		const { p, M } = partsOf(x);
		return exp2m1({ n: x.sign === 1n ? -M : M, e: p });
	}
	if (op === 'fyl2x') {
		const x = decode80(ins[0]);
		const y = decode80(ins[1]);
		const { p, M } = partsOf(x);
		const yy = partsOf(y);
		const log2x = bfDiv(lnParts(M, p), LN2);
		return bfMul({ n: y.sign === 1n ? -yy.M : yy.M, e: yy.p }, log2x);
	}
	if (op === 'fyl2xp1') {
		const x = decode80(ins[0]);
		const y = decode80(ins[1]);
		const { p, M } = partsOf(x);
		const yy = partsOf(y);
		const log2p1 = bfDiv(ln1pParts(M, p, x.sign === 1n ? -1n : 1n), LN2);
		return bfMul({ n: y.sign === 1n ? -yy.M : yy.M, e: yy.p }, log2p1);
	}
	/* fpatan: atan2(y, x) in radians. */
	const y = decode80(ins[0]);
	const x = decode80(ins[1]);
	if (x.M === 0n) return y.sign === 1n ? bfNeg(HALF_PI) : HALF_PI; // y != 0
	if (y.M === 0n) return x.sign === 1n ? PI : BF_ZERO; // gen emits +0 only
	const py = partsOf(y).p;
	const px = partsOf(x).p;
	const r = bfDiv({ n: y.M, e: py }, { n: x.M, e: px }); // |y|/|x| > 0
	const theta = bfCmp(r, BF_ONE) > 0
		? bfSub(HALF_PI, atanUnit(bfDiv(BF_ONE, r)))
		: atanUnit(r);
	if (x.sign === 0n) return y.sign === 1n ? bfNeg(theta) : theta;
	const reflected = bfSub(PI, theta);
	return y.sign === 1n ? bfNeg(reflected) : reflected;
}

/** |a - b| as a rational num/den (exact; the 80-bit quantum is 2^p of b). */
function ulpDistance(a, outHex) {
	const out = decode80(outHex);
	const pOut = out.E === 0n ? -16445 : Number(out.E) - 16446;
	const outN = out.sign === 1n ? -out.M : out.M;
	const k = a.e - pOut;
	if (k >= 0) {
		const diff = (a.n << BigInt(k)) - outN;
		return { num: diff < 0n ? -diff : diff, den: 1n };
	}
	const diff = a.n - (outN << BigInt(-k));
	return { num: diff < 0n ? -diff : diff, den: 1n << BigInt(-k) };
}

/** num/den as a fixed-point decimal with three fraction digits (no floats). */
function dec3(num, den) {
	const milli = (num * 1000n) / den;
	return (milli / 1000n).toString() + '.' + (milli % 1000n).toString().padStart(3, '0');
}

/* Anything at or above (2^64-1)*2^16320 rounds to ±infinity; the true RNE
 * threshold is (2^64-0.5)*2^16320, so this floor is safe against the 2^-256. */
const OVERFLOW_FLOOR = { n: (1n << 64n) - 1n, e: 16320 };

const MASK64 = (1n << 64n) - 1n;
function splitmix(seed) {
	let state = seed & MASK64;
	return () => {
		state = (state + 0x9e3779b97f4a7c15n) & MASK64;
		let z = state;
		z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
		z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
		return (z ^ (z >> 31n)) & MASK64;
	};
}

/* One slot per op, plus a second f2xm1 and fpatan, so all four appear and two
 * of the harder kernels appear twice.  The row index comes from a seeded PRNG
 * and is walked forward until the row is eligible, so the pick is stable; rows
 * with a zero operand (the ±pi/2 and 0/pi axes) are skipped so the six checks
 * exercise the series rather than a special case. */
const SPOT_SLOTS = ['f2xm1', 'fyl2x', 'fyl2xp1', 'fpatan', 'f2xm1', 'fpatan'];

{
	const sweepStart = process.hrtime.bigint();
	let worst = { num: 0n, den: 1n, row: -1 };
	let beyond = 0;
	let infinityRows = 0;
	let infinityOk = 0;
	let definedRows = 0;
	let definedOk = 0;
	for (let i = 0; i < vectors.length; i += 1) {
		const row = vectors[i];
		if (typeof row.op !== 'string' || !(row.op in ARITY) ||
			!Array.isArray(row.in) || row.in.length !== ARITY[row.op] ||
			typeof row.out !== 'string' || !HEX80.test(row.out)) {
			beyond += 1; // a malformed row is already a shape failure
			continue;
		}
		/* fyl2xp1 rows whose result the instruction definition fixes (-1 -> -inf,
		 * x < -1 -> indefinite, NaN / inf / zero operands) are compared against
		 * that rule bit for bit; the rest go through the series reference. */
		if (row.op === 'fyl2xp1') {
			const defined = fyl2xp1Defined(row.in);
			if (defined !== null) {
				definedRows += 1;
				if (row.out === defined.out) {
					definedOk += 1;
				} else {
					beyond += 1;
					if (beyond <= 8) {
						note('defined-result mismatch row ' + i + ' [' + defined.why + '] in=[' +
							row.in.join(', ') + '] out=' + row.out + ' want=' + defined.out);
					}
				}
				continue;
			}
		}
		let mine;
		try {
			mine = independentRef(row.op, row.in);
		} catch {
			beyond += 1;
			continue;
		}
		const out = decode80(row.out);
		if (!isFinite80(out)) {
			infinityRows += 1;
			const signOk = out.sign === 1n ? mine.n < 0n : mine.n > 0n;
			if (signOk && bfCmpAbs(mine, OVERFLOW_FLOOR) >= 0) infinityOk += 1;
			else beyond += 1;
			continue;
		}
		const dist = ulpDistance(mine, row.out);
		if (dist.num > dist.den) {
			beyond += 1;
			if (beyond <= 8) {
				note('reference mismatch row ' + i + ' ' + row.op + ' in=[' + row.in.join(', ') +
					'] out=' + row.out + ' note=' + row.note + ' (' + dec3(dist.num, dist.den) + ' ULP)');
			}
			continue;
		}
		if (dist.num * worst.den > worst.num * dist.den) {
			worst = { num: dist.num, den: dist.den, row: i };
		}
	}
	const sweepSeconds = Number(process.hrtime.bigint() - sweepStart) / 1e9;
	note('independent reference: ' + vectors.length + ' rows re-derived in ' +
		sweepSeconds.toFixed(2) + ' s, worst ' + dec3(worst.num, worst.den) +
		' ULP (row ' + worst.row + '), ' + infinityRows + ' overflow rows, ' +
		definedRows + ' defined-result rows');

	/* The six spot-check rows: each is printed so a failure is diagnosable. */
	const rng = splitmix(0x9e3779b97f4a7c15n);
	for (let slot = 0; slot < SPOT_SLOTS.length; slot += 1) {
		const op = SPOT_SLOTS[slot];
		const opRows = [];
		for (let i = 0; i < vectors.length; i += 1) {
			if (vectors[i].op === op) opRows.push(i);
		}
		if (opRows.length === 0) {
			ok(false, 'reference: no ' + op + ' rows to spot check');
			continue;
		}
		let picked = -1;
		const start = Number(rng() % BigInt(opRows.length));
		for (let step = 0; step < opRows.length; step += 1) {
			const index = opRows[(start + step) % opRows.length];
			const row = vectors[index];
			if (!Array.isArray(row.in) || row.in.length !== ARITY[op]) continue;
			if (typeof row.out !== 'string' || !HEX80.test(row.out)) continue;
			if (!isFinite80(decode80(row.out))) continue; // inf rows are covered below
			if (!row.in.every((h) => HEX80.test(h) && isFinite80(decode80(h)))) continue;
			if (!row.in.every((h) => decode80(h).M !== 0n)) continue; // no axes/special cases
			picked = index;
			break;
		}
		if (picked < 0) {
			ok(false, 'reference: no eligible ' + op + ' row to spot check');
			continue;
		}
		const row = vectors[picked];
		const mine = independentRef(row.op, row.in);
		const dist = ulpDistance(mine, row.out);
		const within = dist.num <= dist.den;
		const out = decode80(row.out);
		const pOut = out.E === 0n ? -16445 : Number(out.E) - 16446;
		note('spot ' + (slot + 1) + ': row ' + picked + ' ' + row.op + ' in=[' +
			row.in.join(', ') + '] out=' + row.out + ' mine=' +
			(mine.n < 0n ? '-' : '') + (mine.n < 0n ? -mine.n : mine.n).toString(16) +
			'p' + (mine.e - pOut) + ' note=' + row.note + ' (' + dec3(dist.num, dist.den) + ' ULP)');
		ok(within,
			'reference: ' + op + ' row ' + picked + ' recomputed here with BigInt series agrees ' +
				'within 1 ULP (' + dec3(dist.num, dist.den) + ' ULP)');
	}

	ok(beyond === 0 && infinityRows > 0 && infinityOk === infinityRows &&
		definedRows === DEFINED_ROWS && definedOk === definedRows,
		'reference: all ' + vectors.length + ' rows agree within 1 ULP, including the ' +
			infinityRows + ' overflow rows and the ' + definedRows +
			' defined-result rows (' + beyond + ' row(s) beyond)');
}

/* ---------------------------------------------------------------- summary */

const seconds = Number(process.hrtime.bigint() - started) / 1e9;
process.stdout.write('checks: ' + checks + ' assertions in ' + seconds.toFixed(2) + 's\n');
if (skipped) {
	process.stdout.write('skipped: ' + skipped + ' leg(s) announced as SKIP above\n');
}
if (failures.length) {
	process.stdout.write('x87-golden: FAIL (' + failures.length + '/' + checks +
		' assertions failed)\n');
	process.exit(1);
}
process.stdout.write('x87-golden: ok (' + checks + ' assertions, ' + seconds.toFixed(2) + ' s)\n');
process.exit(0);
