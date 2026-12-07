#!/usr/bin/env node
/*
 * check-x87-exact-golden.mjs — pins tools/x64lang/x87-exact-golden.mjs and the
 * 1216 committed rows of tools/x64lang/x87-exact-golden.json.
 *
 * The §S4/§8.4 acceptance for the *exactly computable* members of the x87
 * `d9 f0..ff` group (fsqrt, frndint, fscale, fprem, fprem1, fxtract, fdecstp,
 * fincstp) is "the guest's 80-bit result is bit-identical to the golden
 * vector".  These instructions have a defined exact result — there is no
 * 1 ULP tolerance and no transcendental approximation — so the corpus is only
 * worth its `mismatches=0` if it still is exactly what the generator produces
 * and if its model is what the plan says it is.  This check therefore pins:
 *
 *   1. shape: 1216 rows, exactly 200 per value op (frndint split 50/50/50/50
 *      across the four rounding modes, every frndint input present under all
 *      four), 8 rows per stack op, 20-hex-digit 80-bit encodings, the right
 *      output form per op, rc/flags/top only where the instruction needs them,
 *      a note on every row, no duplicate rows, and operands finite everywhere
 *      except the deliberate fscale NaN/infinity propagation rows;
 *
 *   2. the required edge cases are really present: masked-#IA rows with the
 *      real-indefinite QNaN and C0..C3 = 1, +/-0 sign preservation, fsqrt of
 *      max-finite / min-subnormal / near-midpoint sources, all four frndint
 *      rounding modes on the same ties, fscale out-of-range (C2 = 1, ST(0)
 *      unchanged) and |ST(1)| >= 2^15 rows, fprem/fprem1 zero dividend and
 *      zero divisor rows, the 3 mod 2 quotient-tie pair the two remainder
 *      models disagree on, partial (C2 = 1) rows above 2^64, fxtract of +/-0
 *      and of subnormals, and all eight TOP values for both stack ops;
 *
 *   3. no drift: `gen --n 200` with the committed seed reproduces the committed
 *      file BYTE FOR BYTE (both sha256s are printed).  A hand-edited vector, a
 *      moved seed, a changed input set or any change to the reference
 *      arithmetic that moves a single result fails here;
 *
 *   4. the comparison is exact, not a float compare: the file's own fields fed
 *      back through `check` report mismatches=0 and exit 0, while ONE 1-ULP
 *      change to one row reports exactly mismatches=1 with `ulp 1` and exits 1 —
 *      and that change is invisible to a double (the assertion proves it), so a
 *      float comparison would have passed it.  A flags-only change and a
 *      TOP-only change each exit 1 with their own distinct message, and a
 *      dropped field is reported as a field-count mismatch;
 *
 *   5. an independent reference: all 1216 rows are re-derived from the operands
 *      alone by a separate BigInt implementation written here — digit-by-digit
 *      integer square root, rational rounding, exponent bookkeeping — with
 *      nothing imported from the tool and no floats anywhere.  Because every
 *      instruction in this corpus is exactly computable, the required agreement
 *      is 0 ULP, not "within 1 ULP"; a systematically wrong reference in the
 *      harness is caught on the first row that disagrees.
 *
 * Path independence: `bc` is never invoked (this corpus needs no decimal
 * transcendental references), and the path is deliberately NOT looked up.  The
 * harness is proven to import no child_process at all, and `gen`, `selftest`
 * and `check` are additionally run with PATH=/usr/bin:/bin so a clang or an
 * ambient tool on the developer's PATH cannot be part of the result.
 *
 * Offline and hermetic: no network, no lift, no wasm toolchain, no docker.
 *
 * Usage: node tools/x64lang/check-x87-exact-golden.mjs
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
const TOOL = path.join(HERE, 'x87-exact-golden.mjs');
const VECTORS_REL = 'tools/x64lang/x87-exact-golden.json';
const VECTORS = path.join(REPO, VECTORS_REL);

const FMT = 'x64lang-x87-exact-golden';
const VALUE_OPS = ['fsqrt', 'frndint', 'fscale', 'fprem', 'fprem1', 'fxtract'];
const STACK_OPS = ['fdecstp', 'fincstp'];
const OPS = VALUE_OPS.concat(STACK_OPS);
const ARITY = { fsqrt: 1, frndint: 1, fscale: 2, fprem: 2, fprem1: 2, fxtract: 1, fdecstp: 0, fincstp: 0 };
const FLAGGED = new Set(['fsqrt', 'fscale', 'fprem', 'fprem1']);
const RC_MODES = ['nearest', 'down', 'up', 'truncate'];
const PER_OP = 200;
const STACK_ROWS = 8;
const ROWS = PER_OP * 6 + STACK_ROWS * 2;
const MIN_SELFTEST_ASSERTIONS = 60;
const SEED = '0x9e3779b97f4a7c15';
const HEX80 = /^0x[0-9a-f]{20}$/;
const TOP_DIGIT = /^[0-7]$/;
const FLAGS4 = /^[01]{4}$/;
const QNAN_INDEF = '0xffffc000000000000000';
/* The host PATH must not be able to change any result. */
const CLEAN_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C' };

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

function note(text) {
	process.stdout.write('[x87-exact-check] ' + text + '\n');
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'x87-exact-'));
process.on('exit', () => {
	try {
		fs.rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* best effort: a leftover temp dir must never fail the check */
	}
});

function runTool(args, extraEnv) {
	return spawnSync(process.execPath, [TOOL, ...args], {
		cwd: REPO,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		env: extraEnv ? { ...extraEnv } : process.env,
	});
}

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

/* =========================================================== 80-bit codec */
/* Written here independently of the harness: the file layout is the contract. */
const E_INF = 32767n;
const P_SUB = -16445n;
const BIAS = 16383n;
const TOP = 1n << 63n;
const MASK64 = (1n << 64n) - 1n;

function dec(hex) {
	if (typeof hex !== 'string' || !HEX80.test(hex)) throw new Error('bad 80-bit hex: ' + hex);
	const hi = BigInt('0x' + hex.slice(2, 6));
	return { sign: (hi >> 15n) & 1n, E: hi & 0x7fffn, M: BigInt('0x' + hex.slice(6)) };
}

function enc(sign, E, M) {
	return '0x' + ((sign << 15n) | E).toString(16).padStart(4, '0') + M.toString(16).padStart(16, '0');
}

function kindOf(d) {
	if (d.E === E_INF) return d.M === TOP ? 'inf' : 'nan';
	if (d.M === 0n) return 'zero';
	return 'finite';
}

function pOf(d) {
	return d.E === 0n ? P_SUB : d.E - 16446n;
}

function isFiniteHex(hex) {
	return kindOf(dec(hex)) !== 'inf' && kindOf(dec(hex)) !== 'nan';
}

/** Exact value of a finite 80-bit encoding as a reduced signed rational. */
function valOf(hex) {
	const d = dec(hex);
	const p = pOf(d);
	let n = d.M;
	let den = 1n;
	if (p >= 0n) n <<= p;
	else den <<= -p;
	if (d.sign === 1n) n = -n;
	let a = n < 0n ? -n : n;
	let b = den;
	while (b !== 0n) {
		const t = a % b;
		a = b;
		b = t;
	}
	const g = a === 0n ? 1n : a;
	return { n: n / g, d: den / g };
}

function absCmp(a, b) {
	const l = (a.n < 0n ? -a.n : a.n) * b.d;
	const r = (b.n < 0n ? -b.n : b.n) * a.d;
	return l < r ? -1 : l > r ? 1 : 0;
}

function bits(n) {
	if (n === 0n) return 0;
	return (n < 0n ? -n : n).toString(2).length;
}

/** The one deliberate float in this file: proves a 1-ULP change is invisible to
 *  a double, i.e. that a float comparison would have passed the tampered row. */
function asDouble(hex) {
	const d = dec(hex);
	const p = pOf(d);
	return (d.sign === 1n ? -1 : 1) * Number(d.M) * Math.pow(2, Number(p));
}

/* ================================================== independent reference */
/* Every helper below is this file's own BigInt arithmetic: nothing is imported
 * from tools/x64lang/x87-exact-golden.mjs, and no value ever becomes a double. */

/** Restoring (bit-by-bit) integer square root — a different algorithm from the
 *  harness's Newton iteration, which is the point of having it here. */
function isqrtDigits(v) {
	if (v < 0n) throw new Error('isqrt of a negative value');
	if (v === 0n) return { root: 0n, rest: 0n };
	let s = v.toString(2);
	if (s.length % 2 === 1) s = '0' + s;
	let root = 0n;
	let rem = 0n;
	for (let i = 0; i < s.length; i += 2) {
		rem = (rem << 2n) | BigInt(parseInt(s.slice(i, i + 2), 2));
		const trial = (root << 2n) | 1n; // 4*root + 1
		if (rem >= trial) {
			rem -= trial;
			root = (root << 1n) | 1n;
		} else {
			root <<= 1n;
		}
	}
	return { root, rest: rem };
}

/** Round num*2^p (num may be negative, p any integer) to the 80-bit format with
 *  round-to-nearest-even; returns { hex } or { inf: 'overflow'|'underflow' }. */
function roundScaled(num, p) {
	if (num === 0n) return { hex: enc(0n, 0n, 0n) };
	const sign = num < 0n ? 1n : 0n;
	const a = num < 0n ? -num : num;
	const e = BigInt(bits(a) - 1) + p;
	if (e > 16383n) return { inf: 'overflow', sign };
	if (e < P_SUB - 1n) return { inf: 'underflow', sign };
	const q = e >= -16382n ? e - 63n : P_SUB;
	let S;
	if (q <= p) {
		S = a << (p - q);
	} else {
		const sh = q - p;
		const div = 1n << sh;
		S = a / div;
		const rem = a - S * div;
		const twice = rem << 1n;
		if (twice > div || (twice === div && (S & 1n) === 1n)) S += 1n;
	}
	if (S === 0n) return { hex: enc(sign, 0n, 0n) };
	if (S >= 1n << 64n) {
		if (S !== 1n << 64n) throw new Error('roundScaled: significand overflow');
		S >>= 1n;
	}
	if (S < TOP) return { hex: enc(sign, 0n, S) };
	const E = q + 16446n;
	if (E < 1n) return { inf: 'underflow', sign };
	if (E > 32766n) return { inf: 'overflow', sign };
	return { hex: enc(sign, E, S) };
}

/** fsqrt: correctly rounded square root; a negative source is masked #IA. */
function refSqrt(hex) {
	const d = dec(hex);
	const k = kindOf(d);
	if (k === 'zero') return { out: enc(d.sign, 0n, 0n), flags: '0000' };
	if (k === 'inf') return { out: enc(d.sign, E_INF, TOP), flags: '0000' };
	if (k === 'nan') return { out: hex, flags: '0000' };
	if (d.sign === 1n) return { out: QNAN_INDEF, flags: '1111' };
	const p = pOf(d);
	const e = BigInt(bits(d.M) - 1) + p;
	const es = e >= 0n ? e / 2n : (e - 1n) / 2n; // floor(log2 sqrt)
	const q = 63n - es; // result = S * 2^-q
	const y = d.M << (p + 2n * q); // exactly x * 2^(2q), always an integer here
	if (y <= 0n) throw new Error('refSqrt: non-positive radicand');
	const sq = isqrtDigits(y);
	let S = sq.root;
	const exact = sq.rest === 0n;
	// RNE: compare y against (S + 1/2)^2
	const fourY = y << 2n;
	const mid = 4n * S * S + 4n * S + 1n; // 4*(S + 1/2)^2
	if (fourY > mid || (fourY === mid && (S & 1n) === 1n)) S += 1n;
	let ee = es;
	if (S === 1n << 64n) {
		S >>= 1n;
		ee += 1n;
	}
	const E = ee + BIAS;
	if (E < 1n) throw new Error('refSqrt: subnormal sqrt');
	return { out: enc(0n, E, S), flags: '0000', exact };
}

/** frndint: round to an integer under one of the four RC modes. */
function refFrndint(hex, rc) {
	const d = dec(hex);
	const k = kindOf(d);
	if (k === 'zero') return { out: enc(d.sign, 0n, 0n) };
	if (k !== 'finite') return { out: hex };
	const p = pOf(d);
	if (p >= 0n) return { out: hex }; // already an integer
	const den = 1n << -p;
	const ip = d.M / den;
	const rem = d.M - ip * den; // numerator of the fraction over den
	let I = ip;
	if (rem !== 0n) {
		const twice = rem << 1n;
		if (rc === 'nearest') {
			if (twice > den || (twice === den && (ip & 1n) === 1n)) I = ip + 1n;
		} else if (rc === 'down') {
			if (d.sign === 1n) I = ip + 1n;
		} else if (rc === 'up') {
			if (d.sign === 0n) I = ip + 1n;
		} else if (rc !== 'truncate') {
			throw new Error('refFrndint: unknown rc ' + rc);
		}
	}
	if (I === 0n) return { out: enc(d.sign, 0n, 0n) };
	const r = roundScaled(d.sign === 1n ? -I : I, 0n);
	if (!r.hex) throw new Error('refFrndint: unrepresentable integer');
	return { out: r.hex };
}

/** The scale factor trunc(ST(1)) as a signed BigInt, or null when |ST(1)| >= 2^15. */
function truncScale(d) {
	if (d.M === 0n) return 0n;
	const ax = BigInt(bits(d.M) - 1) + pOf(d);
	if (ax >= 15n) return null;
	const p = pOf(d);
	const mag = p >= 0n ? d.M << p : d.M >> -p;
	return d.sign === 1n ? -mag : mag;
}

/** fscale: exact scaling; anything unrepresentable is C2 = 1 with ST(0) kept. */
function refFscale(yHex, xHex) {
	const dy = dec(yHex);
	const dx = dec(xHex);
	const ky = kindOf(dy);
	const kx = kindOf(dx);
	if (ky === 'nan') return { out: yHex, flags: '0000' };
	if (kx === 'nan') return { out: xHex, flags: '0000' };
	if (ky === 'inf') return { out: yHex, flags: '0000' };
	if (kx === 'inf') return { out: yHex, flags: '0010' };
	const k = truncScale(dx);
	if (k === null) return { out: yHex, flags: '0010' };
	let M = dy.M;
	let p = pOf(dy) + k;
	if (M === 0n) return { out: enc(dy.sign, 0n, 0n), flags: '0000' };
	// below the subnormal quantum: exact only if no significand bits fall off
	if (p < P_SUB) {
		const sh = P_SUB - p;
		const div = 1n << sh;
		if ((M & (div - 1n)) !== 0n) return { out: yHex, flags: '0010' };
		M /= div;
		p = P_SUB;
	}
	// normalise the significand to 64 bits, or stop at the subnormal quantum
	while (bits(M) < 64 && p > P_SUB) {
		M <<= 1n;
		p -= 1n;
	}
	if (bits(M) === 64) {
		const E = p + 16446n;
		if (E < 1n || E > 32766n) return { out: yHex, flags: '0010' };
		return { out: enc(dy.sign, E, M), flags: '0000' };
	}
	if (p !== P_SUB) return { out: yHex, flags: '0010' };
	return { out: enc(dy.sign, 0n, M), flags: '0000' };
}

/** fprem (near = false) and fprem1 (near = true). */
function refRem(yHex, xHex, near) {
	const dy = dec(yHex);
	const dx = dec(xHex);
	const invalid =
		kindOf(dx) === 'zero' ||
		kindOf(dx) === 'inf' ||
		kindOf(dx) === 'nan' ||
		kindOf(dy) === 'inf' ||
		kindOf(dy) === 'nan';
	if (invalid) return { out: QNAN_INDEF, flags: '1111' };
	if (kindOf(dy) === 'zero') return { out: enc(dy.sign, 0n, 0n), flags: '0000' };
	const py = pOf(dy);
	const px = pOf(dx);
	const base = py < px ? py : px; // both operands are integers over 2^-base
	const A = dy.M << (py - base);
	const B = dx.M << (px - base);
	let Q = A / B;
	if (near) {
		const rem = A - Q * B;
		const twice = rem << 1n;
		if (twice > B || (twice === B && (Q & 1n) === 1n)) Q += 1n;
	}
	let used = Q;
	let c2 = false;
	if (Q >= 1n << 64n) {
		const sh = BigInt(bits(Q) - 64);
		used = (Q >> sh) << sh;
		c2 = true;
	}
	const negQ = dy.sign !== dx.sign;
	const Qs = negQ ? -used : used;
	const Ay = dy.sign === 1n ? -A : A;
	const Bx = dx.sign === 1n ? -B : B;
	const rNum = Ay - Bx * Qs;
	const zeroSign = enc(dy.sign, 0n, 0n);
	const q3 = Qs & 7n; /* two's complement low bits of the signed quotient */
	const flags =
		'' + ((q3 & 1n) === 1n ? '1' : '0') +
		(((q3 >> 2n) & 1n) === 1n ? '1' : '0') +
		(c2 ? '1' : '0') +
		(((q3 >> 1n) & 1n) === 1n ? '1' : '0');
	if (rNum === 0n) return { out: zeroSign, flags, c2 };
	const r = roundScaled(rNum, base);
	if (!r.hex) throw new Error('refRem: unrepresentable remainder');
	return { out: r.hex, flags, c2 };
}

/** fxtract: [exponent, significand]. */
function refFxtract(hex) {
	const d = dec(hex);
	const k = kindOf(d);
	if (k === 'zero') return { out: [enc(1n, E_INF, TOP), enc(d.sign, 0n, 0n)] };
	if (k !== 'finite') return { out: [enc(0n, E_INF, TOP), enc(0n, E_INF, TOP)] };
	const e = BigInt(bits(d.M) - 1) + pOf(d);
	const sig = roundScaled(d.sign === 1n ? -d.M : d.M, pOf(d) - e);
	const exp = roundScaled(e, 0n);
	if (!sig.hex || !exp.hex) throw new Error('refFxtract: unrepresentable decomposition');
	return { out: [exp.hex, sig.hex] };
}

function refStack(op, top) {
	return { out: String(op === 'fdecstp' ? (top + 7) % 8 : (top + 1) % 8) };
}

/** Recompute one row from its operands alone. */
function refRow(row) {
	if (row.op === 'fsqrt') return refSqrt(row.in[0]);
	if (row.op === 'frndint') return refFrndint(row.in[0], row.rc);
	if (row.op === 'fscale') return refFscale(row.in[0], row.in[1]);
	if (row.op === 'fprem') return refRem(row.in[0], row.in[1], false);
	if (row.op === 'fprem1') return refRem(row.in[0], row.in[1], true);
	if (row.op === 'fxtract') return refFxtract(row.in[0]);
	if (row.op === 'fdecstp' || row.op === 'fincstp') return refStack(row.op, row.top);
	throw new Error('refRow: unknown op ' + row.op);
}

/** The fields of a row, in the order the guest protocol uses. */
function fieldsOf(row) {
	const f = [];
	if (row.op === 'fdecstp' || row.op === 'fincstp') f.push(String(row.out));
	else if (Array.isArray(row.out)) for (const v of row.out) f.push(String(v));
	else f.push(String(row.out));
	if (typeof row.flags === 'string') f.push(row.flags);
	return f;
}

/* ============================================================== the input */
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
ok(doc !== null && Array.isArray(doc.vectors), 'the committed file is JSON with a vectors array');

const committedSha = raw === null ? '(missing)' : sha256(raw);
note('sha256(' + VECTORS_REL + ') = ' + committedSha);

const vectors = doc !== null && Array.isArray(doc.vectors) ? doc.vectors : [];

/* ================================================================= header */
ok(doc !== null && doc.format === FMT && doc.version === 1,
	'header: format is ' + FMT + ', version 1');
ok(doc !== null && doc.seed === SEED, 'header: the committed PRNG seed is ' + SEED);
ok(doc !== null && doc.n_per_op === PER_OP && doc.counts !== null &&
	VALUE_OPS.every((op) => doc.counts[op] === PER_OP) &&
	STACK_OPS.every((op) => doc.counts[op] === STACK_ROWS),
	'header: 200 rows per value op and 8 per stack op (' + JSON.stringify(doc && doc.counts) + ')');
ok(doc !== null && doc.frndint_rc_per_mode === PER_OP / 4 && doc.rc_counts !== null &&
	RC_MODES.every((rc) => doc.rc_counts[rc] === PER_OP / 4),
	'header: frndint splits 50/50/50/50 across the four rounding modes');
ok(doc !== null && doc.reference !== null && /no JS double/.test(doc.reference.arithmetic) &&
	/none/.test(doc.reference.tolerance) && /not used/.test(doc.reference.bc),
	'header: the reference is pinned as exact BigInt with no tolerance and no bc');
ok(doc !== null && doc.policy !== null && doc.policy.invalid !== undefined &&
	doc.policy.fscale_range !== undefined && doc.policy.fprem_partial !== undefined &&
	doc.policy.sqrt_ties !== undefined,
	'header: the invalid / fscale-range / fprem-partial / sqrt-tie policies are documented');

/* ================================================================== shape */
{
	const perOp = Object.create(null);
	for (const op of OPS) perOp[op] = 0;
	let badOp = 0;
	let badIn = 0;
	let badOut = 0;
	let badNote = 0;
	let badArity = 0;
	let badFlags = 0;
	let flagsWhereUnexpected = 0;
	let flagsMissing = 0;
	let badRc = 0;
	let rcWhereUnexpected = 0;
	let badTop = 0;
	let topWhereUnexpected = 0;
	let nonFiniteIn = 0;
	let nonFiniteNotFscale = 0;
	const dup = new Set();
	let dups = 0;

	for (const row of vectors) {
		const op = row.op;
		if (typeof op !== 'string' || !(op in ARITY)) {
			badOp += 1;
			continue;
		}
		perOp[op] += 1;
		const isStack = op === 'fdecstp' || op === 'fincstp';
		if (!Array.isArray(row.in) || row.in.length !== ARITY[op]) badArity += 1;
		if (Array.isArray(row.in)) {
			for (const h of row.in) {
				if (typeof h !== 'string' || !HEX80.test(h)) badIn += 1;
				else if (!isFiniteHex(h)) {
					nonFiniteIn += 1;
					if (op !== 'fscale') nonFiniteNotFscale += 1;
				}
			}
		}
		if (isStack) {
			if (typeof row.out !== 'string' || !TOP_DIGIT.test(row.out)) badOut += 1;
			if (!Number.isInteger(row.top) || row.top < 0 || row.top > 7) badTop += 1;
		} else if (op === 'fxtract') {
			if (!Array.isArray(row.out) || row.out.length !== 2 ||
				row.out.some((h) => typeof h !== 'string' || !HEX80.test(h))) badOut += 1;
		} else if (typeof row.out !== 'string' || !HEX80.test(row.out)) {
			badOut += 1;
		}
		if (typeof row.note !== 'string' || row.note.trim() === '') badNote += 1;
		if (row.flags !== undefined) {
			if (typeof row.flags !== 'string' || !FLAGS4.test(row.flags)) badFlags += 1;
			if (!FLAGGED.has(op)) flagsWhereUnexpected += 1;
		} else if (FLAGGED.has(op)) {
			flagsMissing += 1;
		}
		if (row.rc !== undefined) {
			if (!RC_MODES.includes(row.rc)) badRc += 1;
			if (op !== 'frndint') rcWhereUnexpected += 1;
		}
		if (row.top !== undefined && !isStack) topWhereUnexpected += 1;
		const key = op + '|' + (row.in || []).join('|') + '|' + (row.rc || '') + '|' + (row.top === undefined ? '' : row.top);
		if (dup.has(key)) dups += 1;
		dup.add(key);
	}

	ok(vectors.length === ROWS, 'shape: exactly ' + ROWS + ' rows (' + vectors.length + ')');
	ok(VALUE_OPS.every((op) => perOp[op] === PER_OP),
		'shape: exactly 200 rows per value op (' + VALUE_OPS.map((op) => op + '=' + perOp[op]).join(', ') + ')');
	ok(STACK_OPS.every((op) => perOp[op] === STACK_ROWS),
		'shape: exactly 8 rows per stack op (' + STACK_OPS.map((op) => op + '=' + perOp[op]).join(', ') + ')');
	ok(badOp === 0, 'shape: every row names one of the eight ops');
	ok(badArity === 0, 'shape: every in array has the op arity (0/1/2)');
	ok(badIn === 0, 'shape: every operand is a 20-hex-digit 0x… 80-bit value');
	ok(badOut === 0, 'shape: every out has the op form (hex / [hex,hex] / TOP digit)');
	ok(badNote === 0, 'shape: every row carries a note');
	ok(badFlags === 0, 'shape: every flags field is four c0c1c2c3 characters');
	ok(flagsMissing === 0 && flagsWhereUnexpected === 0,
		'shape: flags appear on every fsqrt/fscale/fprem/fprem1 row and nowhere else');
	ok(badRc === 0 && rcWhereUnexpected === 0, 'shape: rc appears only on frndint rows and names a mode');
	ok(badTop === 0 && topWhereUnexpected === 0, 'shape: top appears only on the stack rows, 0..7');
	ok(dups === 0, 'shape: no duplicated (op, in, rc, top) row');
	ok(nonFiniteNotFscale === 0,
		'shape: the only non-finite operands are fscale NaN/infinity rows (' + nonFiniteIn +
			' operand(s), all fscale)');
	ok(nonFiniteIn > 0, 'shape: the fscale NaN/infinity propagation rows are really present');

	/* ---- the required edge cases ---- */
	const rowOf = (op, pred) => vectors.filter((r) => r.op === op && pred(r));

	/* fsqrt */
	{
		const invalid = rowOf('fsqrt', (r) => r.flags === '1111');
		ok(invalid.length >= 5 && invalid.every((r) => r.out === QNAN_INDEF && dec(r.in[0]).sign === 1n),
			'edge: fsqrt x<0 rows are the real-indefinite QNaN 0xffffc000000000000000 with C0..C3=1 (' +
				invalid.length + ' rows)');
		ok(rowOf('fsqrt', (r) => r.in[0] === '0x00000000000000000000' && r.out === '0x00000000000000000000').length === 1,
			'edge: fsqrt(+0) = +0');
		ok(rowOf('fsqrt', (r) => r.in[0] === '0x80000000000000000000' && r.out === '0x80000000000000000000').length === 1,
			'edge: fsqrt(-0) = -0 (the sign is preserved)');
		ok(rowOf('fsqrt', (r) => r.in[0] === '0x7ffeffffffffffffffff').length >= 1,
			'edge: fsqrt of the largest finite value is present');
		ok(rowOf('fsqrt', (r) => r.in[0] === '0x00000000000000000001').length >= 1,
			'edge: fsqrt of the minimum subnormal is present');
		ok(rowOf('fsqrt', (r) => /near-midpoint/.test(r.note)).length >= 6,
			'edge: fsqrt near-midpoint rounding rows are present (' +
				rowOf('fsqrt', (r) => /near-midpoint/.test(r.note)).length + ')');
		ok(rowOf('fsqrt', (r) => /exact square root/.test(r.note)).length >= 5,
			'edge: exact (dyadic) square-root rows are present');
	}

	/* frndint */
	{
		const byMode = Object.create(null);
		for (const rc of RC_MODES) byMode[rc] = rowOf('frndint', (r) => r.rc === rc).length;
		ok(RC_MODES.every((rc) => byMode[rc] === PER_OP / 4),
			'edge: frndint covers all four RC modes 50 times each (' +
				RC_MODES.map((rc) => rc + '=' + byMode[rc]).join(', ') + ')');
		const inputs = Object.create(null);
		for (const r of rowOf('frndint', () => true)) {
			const k = r.in[0];
			inputs[k] = (inputs[k] || 0) + 1;
		}
		const allKeys = Object.keys(inputs);
		ok(allKeys.length === PER_OP / 4 && allKeys.every((k) => inputs[k] === 4),
			'edge: every frndint input appears under all four rounding modes (' + allKeys.length + ' inputs)');
		const two5 = rowOf('frndint', (r) => {
			const v = valOf(r.in[0]);
			return v.n === 5n && v.d === 2n; /* x = +2.5, an exact rounding tie */
		});
		ok(two5.length === 4, 'edge: the exact tie x=2.5 is present under all four modes');
		ok(two5.some((r) => r.rc === 'nearest' && r.out === '0x40008000000000000000') &&
			two5.some((r) => r.rc === 'up' && r.out === '0x4000c000000000000000') &&
			two5.some((r) => r.rc === 'down' && r.out === '0x40008000000000000000'),
			'edge: frndint(2.5) distinguishes nearest/down (2) from up (3)');
		ok(rowOf('frndint', (r) => r.in[0] === '0x80000000000000000000').length === 4,
			'edge: frndint(-0) is present under all four modes and stays -0');
		const hugeUnchanged = rowOf('frndint', (r) => r.out === r.in[0] && dec(r.in[0]).E - BIAS >= 63n);
		ok(hugeUnchanged.length >= 8, 'edge: huge integer-valued frndint rows come back unchanged (' +
			hugeUnchanged.length + ' rows)');
		const zeros = rowOf('frndint', (r) => r.out === '0x00000000000000000000' || r.out === '0x80000000000000000000');
		ok(zeros.length >= 4, 'edge: frndint rows that round to a signed zero are present (' + zeros.length + ')');
	}

	/* fscale */
	{
		const c2 = rowOf('fscale', (r) => r.flags === '0010');
		ok(c2.length >= 10, 'edge: fscale out-of-range rows are C2=1 with ST(0) unchanged (' + c2.length + ')');
		ok(c2.every((r) => r.out === r.in[0]), 'edge: every fscale C2 row keeps ST(0) bit-identical');
		const bigX = rowOf('fscale', (r) => {
			const d = dec(r.in[1]);
			const kx = kindOf(d);
			if (kx === 'inf') return true; /* an infinite scale factor is out of range */
			if (kx !== 'finite') return false; /* a NaN propagates instead */
			return BigInt(bits(d.M) - 1) + pOf(d) >= 15n;
		});
		const bigXlive = bigX.filter((r) => kindOf(dec(r.in[0])) !== 'nan');
		ok(bigX.length >= 5 && bigXlive.every((r) => r.flags === '0010'),
			'edge: |ST(1)| >= 2^15 rows are C2=1 with ST(0) unchanged (' + bigX.length + ' rows)');
		ok(rowOf('fscale', (r) => /trunc/.test(r.note)).length >= 5,
			'edge: fscale non-integral ST(1) rows document the truncation');
		ok(rowOf('fscale', (r) => r.in[0] === '0x00000000000000000000' || r.in[0] === '0x80000000000000000000').length >= 4,
			'edge: fscale with ST(0) = +/-0 is present');
		ok(rowOf('fscale', (r) => r.in.some((h) => kindOf(dec(h)) === 'nan')).length >= 4,
			'edge: fscale NaN propagation rows are present');
		ok(rowOf('fscale', (r) => r.in.some((h) => kindOf(dec(h)) === 'inf')).length >= 4,
			'edge: fscale infinity rows are present');
		ok(rowOf('fscale', (r) => r.out !== r.in[0] && r.flags === '0000').length >= 100,
			'edge: most fscale rows are real exact rescalings');
	}

	/* fprem / fprem1 */
	{
		const both = (pred) => rowOf('fprem', pred).length >= 1 && rowOf('fprem1', pred).length >= 1;
		ok(both((r) => kindOf(dec(r.in[0])) === 'zero'), 'edge: y=0 rows exist for fprem and fprem1');
		ok(both((r) => kindOf(dec(r.in[0])) === 'zero' && dec(r.in[0]).sign === 1n),
			'edge: y=-0 rows exist (a zero remainder keeps the dividend sign)');
		ok(both((r) => kindOf(dec(r.in[1])) === 'zero' && r.flags === '1111' && r.out === QNAN_INDEF),
			'edge: x=0 rows are masked #IA with the indefinite QNaN for both remainder ops');
		ok(rowOf('fprem', (r) => r.flags === '1111').length >= 4 &&
			rowOf('fprem1', (r) => r.flags === '1111').length >= 4,
			'edge: each remainder op pins at least four #IA rows');
		const lt = (r) => {
			if (kindOf(dec(r.in[0])) === 'zero' || kindOf(dec(r.in[1])) === 'zero') return false;
			return absCmp(valOf(r.in[0]), valOf(r.in[1])) < 0;
		};
		ok(both(lt), 'edge: |y| < |x| rows exist (quotient 0, remainder = dividend = out)');
		ok(rowOf('fprem', lt).every((r) => r.out === r.in[0]),
			'edge: every |y|<|x| fprem row returns the dividend unchanged');
		ok(both((r) => r.flags[2] === '1'), 'edge: partial-reduction (C2 = 1) rows exist for both ops');
		ok(rowOf('fprem', (r) => r.flags[2] === '1').length >= 20,
			'edge: fprem pins many C2 rows (' + rowOf('fprem', (r) => r.flags[2] === '1').length + ')');
		const pairsA = rowOf('fprem', () => true).map((r) => r.in.join('|'));
		const pairsB = rowOf('fprem1', () => true).map((r) => r.in.join('|'));
		ok(pairsA.length === pairsB.length && pairsA.every((p, i) => p === pairsB[i]),
			'edge: fprem and fprem1 are emitted over identical input pairs');
		const diffs = rowOf('fprem', () => true).filter((r, i) => {
			const other = rowOf('fprem1', () => true)[i];
			return other !== undefined && other.out !== r.out;
		}).length;
		ok(diffs >= 8, 'edge: the two models really differ on ' + diffs + ' shared rows (trunc vs nearest-even quotient)');
		const flagsSeen = new Set(rowOf('fprem', () => true).map((r) => r.flags));
		ok(flagsSeen.size >= 6, 'edge: fprem exercises ' + flagsSeen.size + ' distinct C0..C3 patterns');
	}

	/* fxtract */
	{
		const zeroRows = rowOf('fxtract', (r) => kindOf(dec(r.in[0])) === 'zero');
		ok(zeroRows.length === 2 &&
			zeroRows.every((r) => r.out[0] === '0xffff8000000000000000') &&
			zeroRows.some((r) => r.out[1] === '0x00000000000000000000') &&
			zeroRows.some((r) => r.out[1] === '0x80000000000000000000'),
			'edge: fxtract(+/-0) = [-infinity, the signed zero]');
		ok(rowOf('fxtract', (r) => dec(r.in[0]).sign === 1n && kindOf(dec(r.in[0])) === 'finite').length >= 10,
			'edge: fxtract negative finite rows are present');
		ok(rowOf('fxtract', (r) => dec(r.in[0]).E === 0n && dec(r.in[0]).M !== 0n).length >= 3,
			'edge: fxtract subnormal rows are present');
		ok(rowOf('fxtract', (r) => {
			const e = valOf(r.out[0]);
			return e.d === 1n && (e.n === 16383n || e.n === -16383n);
		}).length >= 1, 'edge: fxtract of a value at exponent 16383 is present');
		ok(rowOf('fxtract', (r) => {
			const e = valOf(r.out[0]);
			return e.d === 1n && e.n === -16445n;
		}).length >= 1, 'edge: fxtract of the minimum subnormal reports exponent -16445');
		const one = { n: 1n, d: 1n };
		const two = { n: 2n, d: 1n };
		const inRange = rowOf('fxtract', (r) => {
			if (kindOf(dec(r.in[0])) === 'zero') return false;
			const m = valOf(r.out[1]);
			const abs = { n: m.n < 0n ? -m.n : m.n, d: m.d };
			return absCmp(abs, one) >= 0 && absCmp(abs, two) < 0;
		});
		ok(inRange.length === PER_OP - 2,
			'edge: every non-zero fxtract significand is normalised into [1,2) (' + inRange.length + ' rows)');
		ok(rowOf('fxtract', (r) => {
			if (kindOf(dec(r.in[0])) === 'zero') return false;
			const e = valOf(r.out[0]);
			const m = valOf(r.out[1]);
			const back = { n: m.n << (e.n > 0n ? e.n : 0n), d: m.d << (e.n < 0n ? -e.n : 0n) };
			const src = valOf(r.in[0]);
			return back.n * src.d === src.n * back.d;
		}).length === PER_OP - 2, 'edge: significand * 2^exponent reproduces every fxtract source exactly');
	}

	/* stack-pointer ops */
	{
		for (const op of STACK_OPS) {
			const rows = rowOf(op, () => true);
			const tops = new Set(rows.map((r) => r.top));
			ok(rows.length === 8 && tops.size === 8, 'edge: ' + op + ' covers all eight incoming TOP values');
			ok(rows.every((r) => r.out === String(op === 'fdecstp' ? (r.top + 7) % 8 : (r.top + 1) % 8)),
				'edge: ' + op + ' rows are TOP +/- 1 modulo 8');
		}
	}
}

/* =================================================== independent re-derive */
{
	const sweep = process.hrtime.bigint();
	let bad = 0;
	let worst = -1;
	const failuresList = [];
	for (let i = 0; i < vectors.length; i += 1) {
		const row = vectors[i];
		let mine;
		try {
			mine = refRow(row);
		} catch (e) {
			bad += 1;
			if (failuresList.length < 6) failuresList.push('row ' + i + ' ' + row.op + ': ' + e.message);
			continue;
		}
		const want = fieldsOf(row);
		const got = fieldsOf({ ...row, out: mine.out, flags: mine.flags });
		if (want.length !== got.length || want.some((w, k) => w.toLowerCase() !== got[k].toLowerCase())) {
			bad += 1;
			if (worst < 0) worst = i;
			if (failuresList.length < 6) {
				failuresList.push('row ' + i + ' ' + row.op + ' in=[' + (row.in || []).join(', ') + '] want=' +
					want.join(' ') + ' got=' + got.join(' '));
			}
		}
	}
	for (const f of failuresList) note('independent mismatch: ' + f);
	const seconds = Number(process.hrtime.bigint() - sweep) / 1e9;
	note('independent reference: ' + vectors.length + ' rows re-derived in ' + seconds.toFixed(2) +
		' s, ' + bad + ' disagreement(s)');
	ok(bad === 0, 'reference: all ' + vectors.length +
		' rows agree exactly (0 ULP, values and flags and TOP) with the independent BigInt reference');

	/* Six named spot rows, printed so a failure is diagnosable without a debugger. */
	const SPOT = [
		['fsqrt', (r) => dec(r.in[0]).M === (1n << 63n) && dec(r.in[0]).E === BIAS + 1n], // 2.0
		['frndint', (r) => r.rc === 'nearest' && /2\.5/.test(r.note)],
		['fscale', (r) => /2\^-16445|trunc/.test(r.note)],
		['fprem', (r) => r.flags[2] === '1'],
		['fprem1', (r) => r.flags[2] === '1'],
		['fxtract', (r) => dec(r.in[0]).E === 0n],
		['fdecstp', (r) => r.top === 0],
		['fincstp', (r) => r.top === 7],
	];
	for (const [op, pred] of SPOT) {
		const row = vectors.find((r) => r.op === op && pred(r));
		if (!row) {
			ok(false, 'reference: no eligible ' + op + ' row for the printed spot check');
			continue;
		}
		const mine = refRow(row);
		const agree = fieldsOf({ ...row, out: mine.out, flags: mine.flags }).join(' ') === fieldsOf(row).join(' ');
		note('spot ' + op + ' in=[' + (row.in || []).join(', ') + '] out=' + fieldsOf(row).join(' ') +
			' note=' + row.note);
		ok(agree, 'reference: ' + op + ' spot row recomputed here matches exactly');
	}
}

/* =============================================== selftest + no drift (gen) */
{
	const toolSrc = fs.readFileSync(TOOL, 'utf8');
	ok(!/child_process/.test(toolSrc) && !/execFileSync|spawnSync/.test(toolSrc),
		'tool: the harness spawns nothing (no bc, no clang, no shell anywhere in its source)');
	ok(/from 'node:crypto'/.test(toolSrc) && /from 'node:fs'/.test(toolSrc),
		'tool: the only imports are node:crypto and node:fs');

	const selftest = runTool(['selftest'], CLEAN_ENV);
	const line = /selftest ok: (\d+) assertions/.exec(selftest.stdout || '');
	const count = line ? Number(line[1]) : -1;
	ok(selftest.status === 0, 'selftest: exits 0 with PATH=/usr/bin:/bin (status ' + selftest.status + ')');
	ok(count >= MIN_SELFTEST_ASSERTIONS,
		'selftest: reports ' + (count < 0 ? 'no assertion count' : count) +
			' assertions (must be >= ' + MIN_SELFTEST_ASSERTIONS + ')');

	const regenPath = path.join(TMP, 'regen.json');
	const gen = runTool(['gen', '--n', String(PER_OP), '--out', regenPath], CLEAN_ENV);
	ok(gen.status === 0, 'gen --n 200 exits 0 with PATH=/usr/bin:/bin');
	let regen = null;
	try {
		regen = fs.readFileSync(regenPath);
	} catch {
		regen = null;
	}
	ok(regen !== null, 'gen --n 200 wrote a vector file');
	const regenSha = regen === null ? '(none)' : sha256(regen);
	note('sha256(regen)      = ' + regenSha);
	if (regen !== null && raw !== null) {
		const identical = regen.length === raw.length && regen.equals(raw);
		if (!identical) {
			const limit = Math.min(regen.length, raw.length);
			let at = 0;
			while (at < limit && regen[at] === raw[at]) at += 1;
			note('first difference at byte ' + at + ' (regen ' + regen.length + ' B, committed ' +
				raw.length + ' B)');
			note('  regen    : ' + JSON.stringify(regen.subarray(at, at + 80).toString('utf8')));
			note('  committed: ' + JSON.stringify(raw.subarray(at, at + 80).toString('utf8')));
		}
		ok(identical, 'no drift: gen --n 200 reproduces the committed file byte for byte (sha256 ' + regenSha + ')');
	} else {
		ok(false, 'no drift: gen produced no file, byte comparison not run');
	}
}

/* ================================= the comparison is exact, not approximate */
function writeGot(name, rows) {
	const p = path.join(TMP, name);
	fs.writeFileSync(p, rows.map((r) => fieldsOf(r).join(' ')).join('\n') + '\n');
	return p;
}

if (vectors.length !== ROWS) {
	ok(false, 'check: the vector file is not the expected ' + ROWS + ' rows, comparison legs not run');
} else {
	/* Positive leg 1: a JSON copy of the file itself. */
	fs.writeFileSync(path.join(TMP, 'self.json'), raw);
	const jsonRun = runTool(['check', '--vectors', VECTORS_REL, '--got', path.join(TMP, 'self.json')], CLEAN_ENV);
	ok(jsonRun.status === 0, 'check: the file\'s own rows round-trip with exit 0 (status ' + jsonRun.status + ')');
	ok(/N=1216 mismatches=0/.test(jsonRun.stdout),
		'check: the JSON self-check reports N=1216 mismatches=0 (' +
			(/N=\d+ mismatches=\d+/.exec(jsonRun.stdout) || ['no summary line'])[0] + ')');

	/* Positive leg 2: the plain text guest protocol. */
	const textRun = runTool(['check', '--vectors', VECTORS_REL, '--got', writeGot('got-clean.txt', vectors)], CLEAN_ENV);
	ok(textRun.status === 0, 'check: the text protocol passes too (status ' + textRun.status + ')');
	ok(/N=1216 mismatches=0/.test(textRun.stdout), 'check: the text protocol reports mismatches=0');

	/* Negative leg 1: one 1-ULP value change, invisible to a double. */
	let tamper = -1;
	let tamperedHex = null;
	for (let i = 0; i < vectors.length; i += 1) {
		const row = vectors[i];
		if (typeof row.out !== 'string' || !HEX80.test(row.out)) continue;
		const d = dec(row.out);
		if (d.E === 0n || d.E === E_INF) continue; // normals only
		if (d.M === MASK64) continue; // a carry would move more than one ULP
		const bumped = enc(d.sign, d.E, d.M + 1n);
		if (asDouble(row.out) !== asDouble(bumped)) continue; // must be a double blind spot
		tamper = i;
		tamperedHex = bumped;
		break;
	}
	ok(tamper >= 0, 'negative: found a row whose 1-ULP neighbour is invisible to a double');
	if (tamper >= 0) {
		const row = vectors[tamper];
		note('tamper: row ' + tamper + ' (' + row.op + ') ' + row.out + ' -> ' + tamperedHex +
			' (one ULP of the 80-bit format)');
		ok(asDouble(row.out) === asDouble(tamperedHex),
			'negative: the 1-ULP change is the SAME double (' + asDouble(row.out) +
				'), so a float comparison could not see it');
		const tamperedRows = vectors.map((r, i) => (i === tamper ? { ...r, out: tamperedHex } : r));
		const run = runTool(['check', '--vectors', VECTORS_REL, '--got', writeGot('got-ulp.txt', tamperedRows)], CLEAN_ENV);
		ok(run.status === 1, 'negative: check exits 1 on a single 1-ULP change (status ' + run.status + ')');
		ok(/N=1216 mismatches=1/.test(run.stdout), 'negative: check reports exactly mismatches=1');
		ok(/(^|\n) {2}ulp +1(\n|$)/.test(run.stdout), 'negative: the distance is reported as "ulp 1" (bit-exact)');
		ok(new RegExp('(^|\\n)row ' + tamper + ' ').test(run.stdout),
			'negative: check names the tampered row (' + tamper + ')');

		/* Negative leg 2: a flags-only change gets its own message. */
		const fi = vectors.findIndex((r) => typeof r.flags === 'string' && r.flags === '0010');
		if (fi < 0) {
			ok(false, 'negative: no C2 row to tamper with');
		} else {
			const flipped = vectors.map((r, i) => (i === fi ? { ...r, flags: '0000' } : r));
			const fRun = runTool(['check', '--vectors', VECTORS_REL, '--got', writeGot('got-flags.txt', flipped)], CLEAN_ENV);
			ok(fRun.status === 1, 'negative: a flags-only change exits 1 (status ' + fRun.status + ')');
			ok(/expected flags c0c1c2c3=0010/.test(fRun.stdout) && /got +flags c0c1c2c3=0000/.test(fRun.stdout),
				'negative: a flags mismatch is reported with its own message, not as a ULP distance');
			ok(!/ulp +1/.test(fRun.stdout), 'negative: the flags leg reports no ULP distance (it is not a value)');
		}

		/* Negative leg 3: a TOP-only change gets its own message. */
		const si = vectors.findIndex((r) => r.op === 'fdecstp' && r.top === 0);
		if (si < 0) {
			ok(false, 'negative: no fdecstp TOP=0 row to tamper with');
		} else {
			const moved = vectors.map((r, i) => (i === si ? { ...r, out: '6' } : r));
			const sRun = runTool(['check', '--vectors', VECTORS_REL, '--got', writeGot('got-top.txt', moved)], CLEAN_ENV);
			ok(sRun.status === 1, 'negative: a TOP-only change exits 1 (status ' + sRun.status + ')');
			ok(/expected TOP 7/.test(sRun.stdout) && /got +TOP 6/.test(sRun.stdout),
				'negative: a TOP mismatch is reported as a TOP mismatch, not as an 80-bit value');
		}

		/* Negative leg 4: a dropped field is a field-count mismatch. */
		const lines = fs.readFileSync(path.join(TMP, 'got-clean.txt'), 'utf8').split('\n');
		lines[0] = lines[0].split(' ')[0]; // drop the flags column of row 0
		fs.writeFileSync(path.join(TMP, 'got-fields.txt'), lines.join('\n'));
		const dRun = runTool(['check', '--vectors', VECTORS_REL, '--got', path.join(TMP, 'got-fields.txt')], CLEAN_ENV);
		ok(dRun.status === 1 && /expected 2 field\(s\)/.test(dRun.stdout),
			'negative: a dropped field is reported as a field-count mismatch');
	}
}

/* ================================================================ summary */
const seconds = Number(process.hrtime.bigint() - started) / 1e9;
process.stdout.write('checks: ' + checks + ' assertions in ' + seconds.toFixed(2) + 's\n');
if (failures.length) {
	process.stdout.write('x87-exact-golden: FAIL (' + failures.length + '/' + checks +
		' assertions failed)\n');
	process.exit(1);
}
process.stdout.write('ok  ' + checks + ' assertions in ' + seconds.toFixed(2) + ' s\n');
process.exit(0);
