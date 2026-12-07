#!/usr/bin/env node
/**
 * tools/x64lang/x87-golden.mjs
 *
 * Golden-vector harness for the x87 80-bit transcendental instructions
 * (f2xm1, fyl2x, fyl2xp1, fpatan), for the direct-backend x87 model.
 *
 *   node tools/x64lang/x87-golden.mjs gen [--n 200] [--out tools/x64lang/x87-golden.json]
 *   node tools/x64lang/x87-golden.mjs check --vectors <vectors.json> --got <results.txt>
 *   node tools/x64lang/x87-golden.mjs selftest
 *
 * Reference standard (docs/x64lang-direct-d3-plan.md §S4): the result rounded
 * correctly to a 64-bit significand, round-to-nearest-even, over the 80-bit
 * extended range.  Real x87 hardware is only guaranteed to ~1 ULP and is NOT
 * correctly rounded, so these vectors — not the CPU — define "exact".
 *
 * 80-bit hex layout used everywhere in this file and in the vector file
 * (20 hex digits after "0x", i.e. the "logical" x87 value layout):
 *
 *     0x  S E E E E  M M M M M M M M M M M M M M M M
 *         ^^^^^^^^  ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
 *         16 bits   64 bits
 *
 *   digits 1..4  : (sign << 15) | (biased exponent E)   -- 16 bits
 *   digits 5..20 : significand M, explicit integer bit in bit 63
 *
 *   value = (-1)^sign * M * 2^(E - 16446)    for E >= 1   (normal, M in [2^63,2^64))
 *   value = (-1)^sign * M * 2^(-16445)       for E == 0   (subnormal, M in [1,2^63))
 *   E == 0x7fff && M == 0x8000000000000000  : +/- infinity
 *   E == 0x7fff && M != 0x8000000000000000  : NaN
 *   E == 0     && M == 0                    : +/- zero
 *   exponent bias 16383.
 *
 * Examples: 1.0 = 0x3fff8000000000000000, 2^-16382 (min normal) =
 * 0x00018000000000000000, min subnormal 2^-16445 = 0x00000000000000000001.
 *
 * No floats are used on any vector value: bc supplies 60-digit decimal
 * references, BigInt does the exact rational arithmetic and the final
 * round-to-nearest-even to 64 bits.  The tool depends only on /usr/bin/bc
 * (GNU bc, scale=60) and Node; it does not need a built lifter.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

const BC_PATH = '/usr/bin/bc';
const BC_SCALE = 60;
const PRNG_SEED = 0x9e3779b97f4a7c15n;
const DEFAULT_N = 200;
const DEFAULT_VECTORS = 'tools/x64lang/x87-golden.json';

const MASK64 = (1n << 64n) - 1n;
const TOP = 1n << 63n; // 2^63, the explicit integer bit
const E_INF = 32767n;
const E_BIAS = 16383n;
const MAX_E = 32766n; // biased exponent of the largest finite value
const P_SUB = -16445n; // 2^P_SUB is the subnormal quantum (min subnormal)
const MIN_NORMAL_E = -16382n; // floor(log2(smallest normal))

const FIVE = 5n;
const TEN = 10n;

const R_ONE = ratOf(1n, 1n);
const R_TWO = ratOf(2n, 1n);
const R_THREE = ratOf(3n, 1n);
const R_FOUR = ratOf(4n, 1n);
const R_SIX = ratOf(6n, 1n);

// ---------------------------------------------------------------------------
// exact rational arithmetic (BigInt numerator / positive denominator)
// ---------------------------------------------------------------------------

function gcdBI(a, b) {
  if (a < 0n) a = -a;
  if (b < 0n) b = -b;
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

/** Build a reduced rational; the sign is carried by `n`. */
function ratOf(n, d) {
  if (d === 0n) throw new Error('rational with zero denominator');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return { n: 0n, d: 1n };
  const g = gcdBI(n, d);
  return { n: n / g, d: d / g };
}

function rAdd(a, b) {
  return ratOf(a.n * b.d + b.n * a.d, a.d * b.d);
}
function rSub(a, b) {
  return ratOf(a.n * b.d - b.n * a.d, a.d * b.d);
}
function rMul(a, b) {
  return ratOf(a.n * b.n, a.d * b.d);
}
function rDiv(a, b) {
  if (b.n === 0n) throw new Error('division by zero rational');
  return ratOf(a.n * b.d, a.d * b.n);
}
function rNeg(a) {
  return { n: -a.n, d: a.d };
}
function rAbs(a) {
  return { n: a.n < 0n ? -a.n : a.n, d: a.d };
}
function rIsZero(a) {
  return a.n === 0n;
}

/** -1 / 0 / 1 without floats. */
function cmpRat(a, b) {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

// ---------------------------------------------------------------------------
// decimal text <-> rational  (bc speaks finite decimals)
// ---------------------------------------------------------------------------

/** Parse "123", "-.5", "0.0001", "-3.1415" into an exact rational. */
function decToRat(text) {
  let s = String(text).trim();
  let neg = false;
  if (s.startsWith('-')) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[1] === '' && (m[2] === undefined || m[2] === ''))) {
    throw new Error(`cannot parse decimal number: ${JSON.stringify(text)}`);
  }
  const ip = m[1] || '';
  const fp = m[2] || '';
  let n = BigInt((ip + fp) || '0');
  const d = TEN ** BigInt(fp.length);
  if (neg) n = -n;
  return ratOf(n, d);
}

/** Exact decimal text for a dyadic rational (denominator a power of two). */
function decString(v) {
  const neg = v.n < 0n;
  let num = neg ? -v.n : v.n;
  const den = v.d;
  const dk = pow2Exponent(den);
  if (dk === null) {
    throw new Error('decString: denominator is not a power of two');
  }
  if (num === 0n) return neg ? '-0' : '0';
  const digits = (num * FIVE ** dk).toString();
  const k = Number(dk);
  let s;
  if (k === 0) {
    s = digits;
  } else {
    const padded = digits.padStart(k + 1, '0');
    s = padded.slice(0, padded.length - k) + '.' + padded.slice(padded.length - k);
  }
  return (neg ? '-' : '') + s;
}

/** Exact decimal text for num / 10^k (k >= 0, num >= 0). */
function scaledDecString(num, k) {
  const s = num.toString();
  const kk = Number(k);
  if (kk === 0) return s;
  const padded = s.padStart(kk + 1, '0');
  return padded.slice(0, padded.length - kk) + '.' + padded.slice(padded.length - kk);
}

/** k if n == 2^k (n > 0), else null. */
function pow2Exponent(n) {
  if (n <= 0n) return null;
  const s = n.toString(2);
  if (s.indexOf('1', 1) !== -1) return null;
  return BigInt(s.length - 1);
}

/** Exact log2 of a positive rational if it is a power of two, else null. */
function log2ExactPow2(v) {
  if (v.n <= 0n) return null;
  const a = pow2Exponent(v.n);
  if (a === null) return null;
  const b = pow2Exponent(v.d);
  if (b === null) return null;
  return a - b;
}

/** floor(log2(n/d)) for n > 0, d > 0. */
function floorLog2(n, d) {
  let e = BigInt(n.toString(2).length - d.toString(2).length);
  const ge = (k) => (k >= 0n ? n >= d << k : n << -k >= d);
  while (!ge(e)) e -= 1n;
  while (ge(e + 1n)) e += 1n;
  return e;
}

/** |v| < 10^-k ? */
function rAbsLt10Pow(v, k) {
  const p = TEN ** BigInt(k);
  return rAbs(v).n * p < v.d;
}
/** |v| < 10^+k ? (not needed for negatives of the same form; kept explicit) */
function rAbsGt10Pow(v, k) {
  const p = TEN ** BigInt(k);
  return rAbs(v).n > v.d * p;
}

// ---------------------------------------------------------------------------
// 80-bit codec
// ---------------------------------------------------------------------------

function bitlen(n) {
  return n === 0n ? 0 : n.toString(2).length;
}

/** Build the 20-hex-digit 80-bit form from its fields. */
function enc80(sign, E, M) {
  if (sign !== 0n && sign !== 1n) throw new Error('enc80: bad sign');
  if (E < 0n || E > 0x7fffn) throw new Error(`enc80: bad exponent ${E}`);
  if (M < 0n || M > MASK64) throw new Error(`enc80: bad significand ${M}`);
  const hi = (sign << 15n) | E;
  return '0x' + hi.toString(16).padStart(4, '0') + M.toString(16).padStart(16, '0');
}

/** Parse the 20-hex-digit 80-bit form. */
function dec80(text) {
  const s = String(text).trim().toLowerCase();
  const m = /^0x([0-9a-f]{20})$/.exec(s);
  if (!m) throw new Error(`not an 80-bit hex value: ${JSON.stringify(text)}`);
  const hi = BigInt('0x' + m[1].slice(0, 4));
  const M = BigInt('0x' + m[1].slice(4));
  return { sign: (hi >> 15n) & 1n, E: hi & 0x7fffn, M };
}

function isZero(v) {
  return v.E === 0n && v.M === 0n;
}

/** Exact signed rational value of a finite 80-bit number. */
function ratOf80(v) {
  if (v.E === E_INF) throw new Error('ratOf80: non-finite value');
  const p = v.E === 0n ? P_SUB : v.E - 16446n;
  let n = v.M;
  let d = 1n;
  if (p >= 0n) n <<= p;
  else d <<= -p;
  if (v.sign === 1n) n = -n;
  return ratOf(n, d);
}

/**
 * Decompose a dyadic rational into {neg, p, M} with value = (-1)^neg * M * 2^p,
 * where M has 64 significant bits for normals and p == P_SUB for subnormals.
 * Throws if the value is not exactly representable.
 */
function decomposeRat(v) {
  const neg = v.n < 0n;
  let num = neg ? -v.n : v.n;
  const den = v.d;
  const dk = pow2Exponent(den);
  if (dk === null) throw new Error('decomposeRat: non-dyadic rational');
  let p = -dk;
  if (num === 0n) return { neg, p: P_SUB, M: 0n };
  if (num >= 1n << 64n) {
    const extra = BigInt(bitlen(num) - 64);
    if ((num & ((1n << extra) - 1n)) !== 0n) {
      throw new Error('decomposeRat: value needs more than 64 significand bits');
    }
    num >>= extra;
    p += extra;
  }
  while (num < TOP && p > P_SUB) {
    num <<= 1n;
    p -= 1n;
  }
  if (num >= 1n << 64n) throw new Error('decomposeRat: internal overflow');
  if (num >= TOP) return { neg, p, M: num };
  if (p !== P_SUB) throw new Error('decomposeRat: value below the subnormal quantum');
  return { neg, p, M: num };
}

/** Encode an exactly representable dyadic rational as 80-bit hex. */
function encRat(v) {
  const { neg, p, M } = decomposeRat(v);
  return enc80FromParts(neg, p, M);
}

function enc80FromParts(neg, p, M) {
  if (M === 0n) return enc80(neg ? 1n : 0n, 0n, 0n);
  if (M >= TOP) {
    const E = p + 16446n;
    if (E < 1n || E > MAX_E) {
      throw new Error(`value out of the finite 80-bit range (E=${E})`);
    }
    return enc80(neg ? 1n : 0n, E, M);
  }
  if (p !== P_SUB) throw new Error('subnormal with p != P_SUB');
  return enc80(neg ? 1n : 0n, 0n, M);
}

// ---------------------------------------------------------------------------
// correct rounding to the 80-bit format (round-to-nearest-even)
// ---------------------------------------------------------------------------

/**
 * Round an exact rational to the 80-bit format.
 *
 * Policy (documented in the vector file):
 *   - normal results: round to a 64-bit significand with RNE; carries bump
 *     the exponent;
 *   - a result that rounds above the largest finite value becomes infinity
 *     (the RNE tie at 2^16384-2^16319 lands on the even significand 2^64,
 *     i.e. infinity);
 *   - subnormal results: round to the 2^-16445 quantum with RNE; ties go to
 *     the even significand (0 is even); a carry into 2^63 yields the
 *     smallest normal;
 *   - exact zero keeps the sign of the rational (gen never emits -0).
 */
function roundTo80(v) {
  const neg = v.n < 0n;
  const sign = neg ? 1n : 0n;
  const n = neg ? -v.n : v.n;
  const d = v.d;
  if (n === 0n) return enc80(sign, 0n, 0n);

  const e = floorLog2(n, d);
  if (e >= MIN_NORMAL_E) {
    // normal: quantum is 2^(e-63)
    const sh = 63n - e;
    let N = n;
    let D = d;
    if (sh >= 0n) N <<= sh;
    else D <<= -sh;
    let q = N / D;
    const r = N % D;
    const twice = r * 2n;
    if (twice > D || (twice === D && (q & 1n) === 1n)) q += 1n;
    let ee = e;
    if (q === 1n << 64n) {
      q >>= 1n;
      ee += 1n;
    }
    const E = ee + E_BIAS;
    if (E > MAX_E) return enc80(sign, E_INF, TOP); // overflow -> infinity
    return enc80(sign, E, q);
  }

  // subnormal: quantum is 2^P_SUB
  let N = n << -P_SUB;
  const D = d;
  let q = N / D;
  const r = N % D;
  const twice = r * 2n;
  if (twice > D || (twice === D && (q & 1n) === 1n)) q += 1n;
  if (q === 0n) return enc80(sign, 0n, 0n);
  if (q >= TOP) return enc80(sign, 1n, TOP); // rounded up to the smallest normal
  return enc80(sign, 0n, q);
}

// ---------------------------------------------------------------------------
// deterministic PRNG (splitmix64, BigInt)
// ---------------------------------------------------------------------------

function makeRng(seed) {
  let s = seed & MASK64;
  return function next() {
    s = (s + 0x9e3779b97f4a7c15n) & MASK64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  };
}

function rndInt(rng, count) {
  if (count <= 0n) throw new Error('rndInt: empty range');
  return rng() % count;
}

function rndRange(rng, lo, hi) {
  return lo + rndInt(rng, hi - lo + 1n);
}

function rndMant(rng) {
  return (rng() | TOP) & MASK64; // uniform in [2^63, 2^64)
}

/** Weighted pick: groups = [[lo, hi, weight], ...]. */
function pickGroup(rng, groups) {
  let total = 0;
  for (const g of groups) total += g[2];
  let x = Number(rndInt(rng, BigInt(total)));
  for (const g of groups) {
    if (x < g[2]) return [g[0], g[1]];
    x -= g[2];
  }
  return [groups[0][0], groups[0][1]];
}

// ---------------------------------------------------------------------------
// value structs: {hex, neg, p, M, rat}
// ---------------------------------------------------------------------------

function mkVal(neg, p, M) {
  return {
    hex: enc80FromParts(neg, p, M),
    neg,
    p,
    M,
    rat: rPartsToRat(neg, p, M),
  };
}

function rPartsToRat(neg, p, M) {
  let n = M;
  let d = 1n;
  if (p >= 0n) n <<= p;
  else d <<= -p;
  if (neg) n = -n;
  return ratOf(n, d);
}

function valOfRat(v) {
  const { neg, p, M } = decomposeRat(v);
  return { hex: enc80FromParts(neg, p, M), neg, p, M, rat: v };
}

/** Compact "~2^k" magnitude label for notes (no floats). */
function magLabel(v) {
  let e;
  if (v.M >= TOP) e = v.p + 63n;
  else e = BigInt(bitlen(v.M) - 1) + P_SUB;
  return '2^' + e.toString();
}

/** |value| < 1e-25 (the cancellation threshold used by the series branches). */
const TINY = (v) => rAbsLt10Pow(v, 25);

// ---------------------------------------------------------------------------
// reference constants (bc in gen, hardcoded in selftest)
// ---------------------------------------------------------------------------

// Known decimal expansions used by `selftest` as independent ground truth
// (60 fractional digits, exactly what GNU bc prints at scale=60).
const PI_60 = '3.141592653589793238462643383279502884197169399375105820974944';
const LN2_60 = '0.693147180559945309417232121458176568075500134360255254120680';

function constantsFromDecimals(piText, ln2Text) {
  return { pi: decToRat(piText), ln2: decToRat(ln2Text) };
}

// ---------------------------------------------------------------------------
// bc driver: one batched invocation for everything
// ---------------------------------------------------------------------------

function unwrapBcOutput(out) {
  const raw = out.split('\n');
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    let s = raw[i];
    if (s === '' && i === raw.length - 1) break;
    // GNU bc wraps output at 70 columns with a trailing backslash.
    while (s.endsWith('\\') && i + 1 < raw.length) {
      s = s.slice(0, -1) + raw[++i];
    }
    if (s !== '') lines.push(s);
  }
  return lines;
}

/**
 * Run one bc process.  `exprs` is the list of unique bc expressions; lines
 * "L" (ln 2) and "P" (pi = 4*atan(1)) are always evaluated in the same batch.
 * Returns {ln2, pi, vals} where vals[i] is the rational value of exprs[i].
 */
function bcBatch(exprs) {
  const lines = [`scale=${BC_SCALE}`];
  lines.push('print "L ", l(2), "\\n"');
  lines.push('print "P ", 4*a(1), "\\n"');
  for (let i = 0; i < exprs.length; i++) {
    lines.push(`print "E${i} ", (${exprs[i]}), "\\n"`);
  }
  const script = lines.join('\n') + '\n';

  let out = '';
  let err = '';
  try {
    out = execFileSync(BC_PATH, ['-l', '-q'], {
      input: script,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
  } catch (e) {
    err = e.stderr ? String(e.stderr) : '';
    throw new Error(`bc failed: ${e.message}${err ? `\n${err}` : ''}`);
  }

  const map = new Map();
  for (const ln of unwrapBcOutput(out)) {
    const m = /^([LP]|E\d+) (.*)$/.exec(ln);
    if (!m) {
      throw new Error(`unexpected bc output line ${JSON.stringify(ln)}${err ? ` (stderr: ${err})` : ''}`);
    }
    if (map.has(m[1])) throw new Error(`duplicate bc tag ${m[1]}`);
    map.set(m[1], m[2]);
  }
  const need = ['L', 'P'];
  for (let i = 0; i < exprs.length; i++) need.push('E' + i);
  for (const tag of need) {
    if (!map.has(tag)) {
      throw new Error(`bc did not produce ${tag}${err ? ` (stderr: ${err})` : ''}`);
    }
  }
  const vals = exprs.map((_, i) => decToRat(map.get('E' + i)));
  return { ln2: decToRat(map.get('L')), pi: decToRat(map.get('P')), vals };
}

function bcVersion() {
  try {
    const out = execFileSync(BC_PATH, ['--version'], {
      encoding: 'utf8',
      maxBuffer: 1 << 20,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    return out.split('\n')[0].trim();
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// reference builders
//
// Every case is {op, ins, note, expr, resolve(bcValue, C)}.  `expr` is a bc
// expression (or null when the value is computed exactly with BigInt);
// `resolve` turns the bc result into the exact reference rational.
// ---------------------------------------------------------------------------

const TWO_RAT = R_TWO;
const THREE_RAT = R_THREE;
const SIX_RAT = R_SIX;

/** f2xm1: ST(0) = 2^ST(0) - 1, x in [-1,1]. */
function caseF2xm1(xv, note) {
  const x = xv.rat;
  if (rIsZero(x)) {
    return { op: 'f2xm1', ins: [xv.hex], note, expr: null, resolve: () => ratOf(0n, 1n) };
  }
  if (cmpRat(x, R_ONE) === 0) {
    return { op: 'f2xm1', ins: [xv.hex], note, expr: null, resolve: () => R_ONE };
  }
  if (cmpRat(x, ratOf(-1n, 1n)) === 0) {
    return {
      op: 'f2xm1',
      ins: [xv.hex],
      note,
      expr: null,
      resolve: () => ratOf(-1n, 2n),
    };
  }
  if (TINY(x)) {
    // 2^x - 1 = t + t^2/2 + t^3/6 with t = x*ln2; exact given ln2 from bc.
    return {
      op: 'f2xm1',
      ins: [xv.hex],
      note,
      expr: null,
      resolve: (_bc, C) => {
        const t = rMul(x, C.ln2);
        const t2 = rMul(t, t);
        const t3 = rMul(t2, t);
        return rAdd(rAdd(t, rDiv(t2, TWO_RAT)), rDiv(t3, SIX_RAT));
      },
    };
  }
  return {
    op: 'f2xm1',
    ins: [xv.hex],
    note,
    expr: `e((${decString(x)})*l(2))-1`,
    resolve: (bc) => bc,
  };
}

/** fyl2x: ST(1) = ST(1) * log2(ST(0)), x > 0. */
function caseFyl2x(xv, yv, note) {
  const x = xv.rat;
  const y = yv.rat;
  const k = log2ExactPow2(x);
  if (k !== null) {
    // x is an exact power of two: log2(x) = k, so the result is exact.
    return {
      op: 'fyl2x',
      ins: [xv.hex, yv.hex],
      note,
      expr: null,
      resolve: () => rMul(y, ratOf(k, 1n)),
    };
  }
  const px = xv.p >= 0n ? `+${xv.p}` : `+(${xv.p})`;
  return {
    op: 'fyl2x',
    ins: [xv.hex, yv.hex],
    note,
    expr: `l(${xv.M})/l(2)${px}`,
    resolve: (bc) => rMul(y, bc),
  };
}

/** fyl2xp1: ST(1) = ST(1) * log2(ST(0)+1), x in (-1,1). */
function caseFyl2xp1(xv, yv, note) {
  const x = xv.rat;
  const y = yv.rat;
  const u = rAdd(R_ONE, x);
  const ku = log2ExactPow2(u);
  if (ku !== null) {
    // 1+x is an exact power of two: the log is an exact integer.
    return {
      op: 'fyl2xp1',
      ins: [xv.hex, yv.hex],
      note,
      expr: null,
      resolve: () => rMul(y, ratOf(ku, 1n)),
    };
  }
  if (TINY(x)) {
    // log2(1+x) = (x - x^2/2 + x^3/3 - x^4/4) / ln2, exact given ln2.
    return {
      op: 'fyl2xp1',
      ins: [xv.hex, yv.hex],
      note,
      expr: null,
      resolve: (_bc, C) => {
        const x2 = rMul(x, x);
        const x3 = rMul(x2, x);
        const x4 = rMul(x2, x2);
        const poly = rSub(
          rAdd(x, rDiv(x3, THREE_RAT)),
          rAdd(rDiv(x2, TWO_RAT), rDiv(x4, R_FOUR))
        );
        return rMul(y, rDiv(poly, C.ln2));
      },
    };
  }
  return {
    op: 'fyl2xp1',
    ins: [xv.hex, yv.hex],
    note,
    expr: `l(${decString(u)})/l(2)`,
    resolve: (bc) => rMul(y, bc),
  };
}

/** fpatan: ST(1) = atan2(ST(1), ST(0)) in radians, (y,x) != (0,0). */
function caseFpatan(yv, xv, note) {
  const y = yv.rat;
  const x = xv.rat;
  const ins = [yv.hex, xv.hex];
  const halfPi = (C) => rDiv(C.pi, TWO_RAT);

  if (rIsZero(x)) {
    // x == 0, y != 0: +/- pi/2
    const s = y.n > 0n ? 1n : -1n;
    return {
      op: 'fpatan',
      ins,
      note,
      expr: null,
      resolve: (_bc, C) => rMul(ratOf(s, 1n), halfPi(C)),
    };
  }
  if (rIsZero(y)) {
    // y == 0: 0 for x>0, pi for x<0 (gen uses +0 only)
    return {
      op: 'fpatan',
      ins,
      note,
      expr: null,
      resolve: (_bc, C) => (x.n > 0n ? ratOf(0n, 1n) : C.pi),
    };
  }

  const r = rDiv(rAbs(y), rAbs(x));
  const quad = (theta, C) => {
    if (x.n > 0n) return y.n > 0n ? theta : rNeg(theta);
    return y.n > 0n ? rSub(C.pi, theta) : rSub(theta, C.pi);
  };

  if (rAbsLt10Pow(r, 25)) {
    // atan(r) = r - r^3/3 + r^5/5 (r < 1e-25: r^5 is below 1e-100 relative)
    const r3 = rMul(r, rMul(r, r));
    const theta = rAdd(r, rDiv(rNeg(r3), THREE_RAT));
    return { op: 'fpatan', ins, note, expr: null, resolve: (_bc, C) => quad(theta, C) };
  }
  if (rAbsGt10Pow(r, 25)) {
    // atan(r) = pi/2 - 1/r + 1/(3r^3)
    const ir = rDiv(R_ONE, r);
    const corr = rSub(ir, rDiv(ir, rMul(THREE_RAT, rMul(r, r))));
    return {
      op: 'fpatan',
      ins,
      note,
      expr: null,
      resolve: (_bc, C) => quad(rSub(halfPi(C), corr), C),
    };
  }

  // moderate ratio: hand bc a 70-digit decimal of r (relative error <= 1e-70)
  const scaled = (r.n * TEN ** 70n) / r.d;
  const rdec = scaledDecString(scaled, 70n);
  return {
    op: 'fpatan',
    ins,
    note,
    expr: `a(${rdec})`,
    resolve: (bc, C) => quad(bc, C),
  };
}

// ---------------------------------------------------------------------------
// input sets: explicit hard cases + seeded random fill
// ---------------------------------------------------------------------------

const R = (n, d) => ratOf(n, d);
const rPow2 = (k) => (k >= 0n ? ratOf(1n << k, 1n) : ratOf(1n, 1n << -k));

function rndValNormal(rng, pLo, pHi, neg) {
  const p = rndRange(rng, pLo, pHi);
  return mkVal(neg, p, rndMant(rng));
}

function rndValSub(rng, neg) {
  return mkVal(neg, P_SUB, rndRange(rng, 1n, TOP - 1n));
}

function rndVal(rng, groups, neg) {
  const [lo, hi] = pickGroup(rng, groups);
  return rndValNormal(rng, lo, hi, neg);
}

// ---- f2xm1 -----------------------------------------------------------------

const F2XM1_TINY_KS = [20n, 40n, 63n, 64n, 70n, 83n, 84n, 100n, 500n, 2000n, 8000n, 16000n, 16382n, 16400n, 16445n];

function f2xm1HardInputs() {
  const out = [];
  const add = (r, note) => out.push({ v: valOfRat(r), note });
  add(R(0n, 1n), 'x=0');
  add(R(1n, 1n), 'x=1 (exact)');
  add(R(-1n, 1n), 'x=-1 (exact)');
  add(R(1n, 2n), 'x=0.5');
  add(R(-1n, 2n), 'x=-0.5');
  add(R(1n, 4n), 'x=0.25');
  add(R(-1n, 4n), 'x=-0.25');
  add(R(3n, 4n), 'x=0.75');
  add(R(-3n, 4n), 'x=-0.75');
  for (const k of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 10n, 12n]) {
    add(rPow2(-k), `x=2^-${k} (power of two)`);
    add(rNeg(rPow2(-k)), `x=-2^-${k} (power of two)`);
  }
  add(R((1n << 64n) - 1n, 1n << 64n), 'x=1-2^-64 (largest below 1)');
  add(R((1n << 63n) - 1n, 1n << 63n), 'x=1-2^-63');
  add(R(1023n, 1024n), 'x=1-2^-10');
  add(rNeg(R((1n << 64n) - 1n, 1n << 64n)), 'x=-1+2^-64');
  add(rNeg(R((1n << 63n) - 1n, 1n << 63n)), 'x=-1+2^-63');
  for (const k of F2XM1_TINY_KS) {
    const r = rPow2(-k);
    const tiny = TINY(r);
    const tag = k >= 16383n ? ' (subnormal input)' : tiny ? ' (cancellation, series)' : '';
    add(r, `x=2^-${k}${tag}`);
    add(rNeg(r), `x=-2^-${k}${tag}`);
  }
  return out;
}

function f2xm1RandomInputs(rng, count) {
  const out = [];
  // |x| < 1 forces p <= -64; the 1e-25 cancellation threshold sits near p=-146
  const groups = [
    [-16445n, -1000n, 20],
    [-1000n, -147n, 20],
    [-146n, -65n, 45],
    [-64n, -64n, 15],
  ];
  for (let i = 0; i < count; i++) {
    const neg = rng() & 1n;
    const v = rndVal(rng, groups, neg === 1n);
    out.push({ v, note: `random x~${magLabel(v)}` });
  }
  return out;
}

// Drop duplicate input encodings, keeping the first (deterministic) one.
function dedupeCases(cases) {
  const seen = new Set();
  const out = [];
  for (const c of cases) {
    const key = c.ins.join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function f2xm1Pool(rng, n) {
  const hard = f2xm1HardInputs().map((c) => caseF2xm1(c.v, c.note));
  const rand = f2xm1RandomInputs(rng, Math.max(3 * n, 300)).map((c) =>
    caseF2xm1(c.v, c.note)
  );
  return dedupeCases(hard.concat(rand));
}

// ---- fyl2x -----------------------------------------------------------------

function fyl2xHardInputs() {
  const out = [];
  const add = (xv, yv, note) => out.push({ x: valOfRat(xv), y: valOfRat(yv), note });
  add(R(1n, 1n), R(1n, 1n), 'x=1 y=1 (log2(1)=0)');
  add(R(1n, 1n), R(-7n, 2n), 'x=1 y=-3.5 (log2(1)=0)');
  add(R(2n, 1n), R(1n, 1n), 'x=2 y=1');
  add(R(1n, 2n), R(1n, 1n), 'x=0.5 y=1');
  add(R(2n, 1n), R(-1n, 1n), 'x=2 y=-1');
  add(R(1024n, 1n), R(1n, 1n), 'x=2^10 y=1');
  add(R(1n, 1024n), R(1n, 1n), 'x=2^-10 y=1');
  for (const k of [1n, 63n, 64n, 100n, 1000n, 10000n, 16000n, 16383n, -1n, -63n, -64n, -100n, -1000n, -10000n, -16000n, -16382n]) {
    add(rPow2(k), R(3n, 1n), `x=2^${k} y=3 (exact power of two)`);
  }
  add(rPow2(-16383n), R(1n, 1n), 'x=2^-16383 (subnormal power of two) y=1');
  add(rPow2(-16445n), R(1n, 1n), 'x=2^-16445 (min subnormal) y=1');
  add(R((1n << 63n) + 1n, 1n << 63n), R(1n, 1n), 'x=1+2^-63 y=1');
  add(R((1n << 64n) - 1n, 1n << 64n), R(1n, 1n), 'x=1-2^-64 y=1');
  add(R((1n << 63n) + 1n, 1n << 63n), rPow2(16383n), 'x=1+2^-63 y=2^16383');
  add(R((1n << 63n) + 1n, 1n << 63n), rPow2(-16400n), 'x=1+2^-63 y=2^-16400 (subnormal result)');
  add(R(3n, 2n), rPow2(-16400n), 'x=1.5 y=2^-16400 (subnormal result)');
  add(R(3n, 2n), rNeg(rPow2(-16400n)), 'x=1.5 y=-2^-16400 (subnormal result)');
  add(R(2n, 1n), rPow2(16380n), 'x=2 y=2^16380 (large result)');
  add(rPow2(16383n), R(1n, 1n), 'x=2^16383 y=1 (largest power of two)');
  add(rPow2(16383n), rPow2(16383n), 'x=2^16383 y=2^16383 (result overflows to +inf)');
  add(rPow2(16383n), rNeg(rPow2(16383n)), 'x=2^16383 y=-2^16383 (result overflows to -inf)');
  add(R(3n, 1n), R(0n, 1n), 'x=3 y=0 (result 0)');
  return out;
}

function fyl2xRandomInputs(rng, count) {
  const out = [];
  const xGroups = [
    [-16445n, -16300n, 10],
    [-16300n, -1000n, 20],
    [-1000n, -64n, 25],
    [-64n, 0n, 20],
    [0n, 128n, 15],
    [128n, 16320n, 10],
  ];
  const yGroups = [
    [-16445n, -16300n, 15],
    [-16300n, -64n, 30],
    [-64n, 64n, 35],
    [64n, 16300n, 20],
  ];
  for (let i = 0; i < count; i++) {
    const subX = (rng() % 20n) === 0n;
    const xv = subX ? rndValSub(rng, false) : rndVal(rng, xGroups, false);
    const negY = (rng() & 1n) === 1n;
    const yv = rndVal(rng, yGroups, negY);
    out.push({ x: xv, y: yv, note: `random x~${magLabel(xv)} y=${negY ? '-' : ''}${magLabel(yv)}` });
  }
  return out;
}

function fyl2xPool(rng, n) {
  const hard = fyl2xHardInputs().map((c) => caseFyl2x(c.x, c.y, c.note));
  const rand = fyl2xRandomInputs(rng, Math.max(3 * n, 300)).map((c) =>
    caseFyl2x(c.x, c.y, c.note)
  );
  return dedupeCases(hard.concat(rand));
}

// ---- fyl2xp1 ---------------------------------------------------------------

const F2XM1P1_TINY_KS = [20n, 40n, 63n, 64n, 70n, 83n, 84n, 100n, 500n, 1000n, 5000n, 10000n, 16000n, 16382n, 16400n, 16445n];

function fyl2xp1HardInputs() {
  const out = [];
  const add = (xv, yv, note) => out.push({ x: valOfRat(xv), y: valOfRat(yv), note });
  add(R(0n, 1n), R(1n, 1n), 'x=0 y=1 (log2(1)=0)');
  add(R(0n, 1n), R(-7n, 1n), 'x=0 y=-7 (log2(1)=0)');
  add(R(0n, 1n), rPow2(100n), 'x=0 y=2^100 (log2(1)=0)');
  add(R(1n, 2n), R(1n, 1n), 'x=0.5 y=1');
  add(R(-1n, 2n), R(1n, 1n), 'x=-0.5 y=1 (1+x=2^-1, exact)');
  add(R(1n, 2n), R(3n, 1n), 'x=0.5 y=3');
  add(R(-1n, 2n), R(3n, 1n), 'x=-0.5 y=3 (1+x=2^-1, exact)');
  add(R(1n, 4n), R(1n, 1n), 'x=0.25 y=1');
  add(R(-1n, 4n), R(1n, 1n), 'x=-0.25 y=1');
  add(R(3n, 4n), R(1n, 1n), 'x=0.75 y=1');
  add(R(-3n, 4n), R(1n, 1n), 'x=-0.75 y=1');
  add(R((1n << 64n) - 1n, 1n << 64n), R(1n, 1n), 'x=1-2^-64 y=1 (largest below 1)');
  for (const k of [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 16n, 32n, 63n, 64n]) {
    const x = rNeg(rSub(R_ONE, rPow2(-k))); // x = -(1 - 2^-k), so 1+x = 2^-k
    add(x, R(1n, 1n), `x=-(1-2^-${k}) y=1 (1+x=2^-${k}, exact)`);
    add(x, R(3n, 1n), `x=-(1-2^-${k}) y=3 (1+x=2^-${k}, exact)`);
  }
  add(R(0n, 1n), R(0n, 1n), 'x=0 y=0 (result 0)');
  add(R(1n, 2n), rPow2(-16400n), 'x=0.5 y=2^-16400 (subnormal result)');
  add(R(-1n, 2n), rPow2(-16400n), 'x=-0.5 y=2^-16400 (exact subnormal result)');
  add(R(3n, 4n), rPow2(-16400n), 'x=0.75 y=2^-16400 (subnormal result)');
  add(R(1n, 2n), rPow2(16370n), 'x=0.5 y=2^16370 (large result)');
  add(rPow2(64n), rPow2(16380n), 'x=2^64 y=2^16380 (result overflows to +inf)');
  add(rPow2(64n), rNeg(rPow2(16380n)), 'x=2^64 y=-2^16380 (result overflows to -inf)');
  add(R(1n, 2n), R(0n, 1n), 'x=0.5 y=0 (result 0)');
  for (const k of F2XM1P1_TINY_KS) {
    const r = rPow2(-k);
    const tiny = TINY(r);
    const tag = k >= 16383n ? ' (subnormal input)' : tiny ? ' (cancellation, series)' : '';
    add(r, R(1n, 1n), `x=2^-${k} y=1${tag}`);
    add(rNeg(r), R(1n, 1n), `x=-2^-${k} y=1${tag}`);
  }
  return out;
}

function fyl2xp1RandomInputs(rng, count) {
  const out = [];
  // x in (-1,1) forces p <= -64
  const xGroups = [
    [-16445n, -1000n, 20],
    [-1000n, -147n, 20],
    [-146n, -65n, 45],
    [-64n, -64n, 15],
  ];
  const yGroups = [
    [-16445n, -16300n, 15],
    [-16300n, -64n, 30],
    [-64n, 64n, 35],
    [64n, 16310n, 20],
  ];
  for (let i = 0; i < count; i++) {
    const negX = (rng() & 1n) === 1n;
    const xv = rndVal(rng, xGroups, negX);
    const negY = (rng() & 1n) === 1n;
    const yv = rndVal(rng, yGroups, negY);
    out.push({ x: xv, y: yv, note: `random x=${negX ? '-' : ''}${magLabel(xv)} y=${negY ? '-' : ''}${magLabel(yv)}` });
  }
  return out;
}

function fyl2xp1Pool(rng, n) {
  const hard = fyl2xp1HardInputs().map((c) => caseFyl2xp1(c.x, c.y, c.note));
  const rand = fyl2xp1RandomInputs(rng, Math.max(3 * n, 300)).map((c) =>
    caseFyl2xp1(c.x, c.y, c.note)
  );
  return dedupeCases(hard.concat(rand));
}

// ---- fyl2xp1 wide-range supplement ----------------------------------------
//
// Plan §9f.3 recorded a coverage gap in the 200 committed rows: x's exponent
// field stops at 16447 (|x| < 2^65), so neither of the landed implementation's
// wide paths is reachable from the corpus -- the |x| >= 2^80 double-double
// path (XT_LOG_LARGE_EF = 16463) and the |x| >= 2^854 payload path
// (XT_LOG_HUGE_EF = 17300, i.e. an exponent field of 17300 and above) -- and no
// special case (-1, < -1, +-inf, NaN, +-0) has a row either.  The rows below
// close that gap.  They are APPENDED after the four 200-row blocks (and after
// every random draw of the seeded PRNG), so every pre-existing row keeps its
// index and its bytes: the extension is purely additive.
//
// The reference for an ordinary input (finite x > -1, finite y) is the same
// exact/BigInt/bc machinery as `caseFyl2xp1`.  For |x| >= 2^854 it uses the
// mathematically equivalent log2(x) form instead: log2(1+x) = log2(x) +
// log2(1+1/x), and 1/x <= 2^-917, so the correction is more than 850 bits below
// the half ulp of a result whose magnitude is at least 854 -- the same argument
// the implementation's payload branch is built on.  The rows whose result is
// fixed by the instruction definition carry an explicit `out` and a note that
// names the rule (indefinite NaN = 0xffffc000000000000000).

const X87_INDEFINITE = '0xffffc000000000000000';
const X87_HUGE_P = 854n; // |x| >= 2^854: the plan's payload boundary

function wideFyl2xp1Case(xv, yv, note) {
  if (log2ExactPow2(rAdd(R_ONE, xv.rat)) === null && xv.M >= TOP && xv.p >= X87_HUGE_P) {
    const px = `+(${xv.p})`;
    return {
      op: 'fyl2xp1',
      ins: [xv.hex, yv.hex],
      note,
      append: true,
      expr: `l(${xv.M})/l(2)${px}`,
      resolve: (bc) => rMul(yv.rat, bc),
    };
  }
  const c = caseFyl2xp1(xv, yv, note);
  c.append = true;
  return c;
}

/** A row whose result is fixed by the definition, not correctly rounded. */
function wideFyl2xp1Special(xhex, yhex, outHex, note) {
  return { op: 'fyl2xp1', ins: [xhex, yhex], note, append: true, specialOut: outHex };
}

const QNAN = '0x7fffc000000000000000';
const X87_QUIET_BIT = 1n << 62n;

function inf80(sign) {
  return enc80(sign, E_INF, TOP);
}

function quietNaN80(hex) {
  const v = dec80(hex);
  return enc80(v.sign, E_INF, v.M | X87_QUIET_BIT);
}

function fyl2xp1WideInputs() {
  const out = [];
  const fin = (xv, yv, note) => out.push(wideFyl2xp1Case(xv, yv, note));
  const spec = (xhex, yhex, outHex, note) =>
    out.push(wideFyl2xp1Special(xhex, yhex, outHex, note));

  const P = (k) => valOfRat(rPow2(k));
  const NP = (k) => valOfRat(rNeg(rPow2(k)));
  const PS = (k) => valOfRat(rPow2(-k)); // 2^-k
  const NS = (k) => valOfRat(rNeg(rPow2(-k))); // -2^-k
  const ONE = valOfRat(R_ONE);
  const THREE = valOfRat(R(3n, 1n));
  const NEG_ONE = valOfRat(R(-1n, 1n));
  const NEG_TWO = valOfRat(R(-2n, 1n));
  const HALF = valOfRat(R(1n, 2n));
  const NEG_HALF = valOfRat(R(-1n, 2n));
  const HALF3 = valOfRat(R(3n, 2n)); // 1.5
  const ZERO = valOfRat(R(0n, 1n));
  const NEG_ZERO = { hex: enc80(1n, 0n, 0n), rat: R(0n, 1n) };
  const INF_P = { hex: inf80(0n), rat: null };
  const INF_N = { hex: inf80(1n), rat: null };
  const NEG_MAX_FINITE = valOfRat(
    rNeg(ratOf(((1n << 64n) - 1n) << 16320n, 1n))
  );
  const MAX_FINITE = valOfRat(ratOf(((1n << 64n) - 1n) << 16320n, 1n));

  // -- small: the 2^-854 region, just below and above on the 80-bit grid -----
  fin(PS(854n), ONE, 'wide small: x=2^-854 y=1 (2^-854-scale, |x| < 2^-80 path)');
  fin(NS(854n), ONE, 'wide small: x=-2^-854 y=1');
  fin(
    valOfRat(rMul(rPow2(-854n), rAdd(R_ONE, rPow2(-63n)))),
    ONE,
    'wide small: x=2^-854*(1+2^-63) y=1 (just above 2^-854)'
  );
  fin(
    valOfRat(rMul(rPow2(-854n), rSub(R_ONE, rPow2(-64n)))),
    ONE,
    'wide small: x=2^-854*(1-2^-64) y=1 (just below 2^-854)'
  );
  fin(
    valOfRat(rNeg(rMul(rPow2(-854n), rAdd(R_ONE, rPow2(-63n))))),
    ONE,
    'wide small: x=-2^-854*(1+2^-63) y=1'
  );
  fin(
    valOfRat(rNeg(rMul(rPow2(-854n), rSub(R_ONE, rPow2(-64n))))),
    ONE,
    'wide small: x=-2^-854*(1-2^-64) y=1'
  );
  fin(PS(853n), ONE, 'wide small: x=2^-853 y=1');
  fin(NS(853n), ONE, 'wide small: x=-2^-853 y=1');
  fin(PS(855n), THREE, 'wide small: x=2^-855 y=3');
  fin(NS(855n), THREE, 'wide small: x=-2^-855 y=3');
  // the |x| < 2^-80 small path and the double-double path meet at 2^-80
  fin(PS(80n), ONE, 'wide small: x=2^-80 y=1 (small/double-double boundary)');
  fin(
    valOfRat(rMul(rPow2(-80n), rAdd(R_ONE, rPow2(-63n)))),
    ONE,
    'wide small: x=2^-80*(1+2^-63) y=1 (just above the boundary)'
  );
  fin(NS(80n), ONE, 'wide small: x=-2^-80 y=1');
  // +-0: the committed standard writes the exact zero product as +0
  spec(ZERO.hex, NEG_ZERO.hex, enc80(0n, 0n, 0n), 'wide small: x=+0 y=-0 -> +0 [spec]');
  spec(NEG_ZERO.hex, ONE.hex, enc80(0n, 0n, 0n), 'wide small: x=-0 y=1 -> +0 [spec]');
  spec(NEG_ZERO.hex, NEG_ZERO.hex, enc80(0n, 0n, 0n), 'wide small: x=-0 y=-0 -> +0 [spec]');

  // -- mid: 2^65 .. the 2^854 region, the |x| >= 2^80 double-double path -----
  fin(P(65n), ONE, 'wide mid: x=2^65 y=1 (just above the old corpus max |x|)');
  fin(P(80n), ONE, 'wide mid: x=2^80 y=1 (XT_LOG_LARGE_EF boundary)');
  fin(P(81n), ONE, 'wide mid: x=2^81 y=1');
  fin(P(128n), valOfRat(R(-3n, 1n)), 'wide mid: x=2^128 y=-3');
  fin(P(512n), ONE, 'wide mid: x=2^512 y=1');
  // mkVal keeps the encoding and the value consistent by construction
  // (value = M * 2^p); the two hand-built encodings below it are checked by the
  // independent reference in check-x87-golden.mjs.
  fin(
    mkVal(0n, 300n, 0xdeadbeefcafebaben),
    ONE,
    'wide mid: x=0xdeadbeefcafebabe*2^300 y=1 (non-power-of-two mantissa)'
  );
  fin(mkVal(0n, 437n, 0xc000000000000000n), ONE, 'wide mid: x=1.5*2^500 y=1');
  fin(HALF3, ONE, 'wide mid: x=1.5 y=1');
  fin(P(854n), ONE, 'wide mid: x=2^854 y=1 (the plan names this magnitude)');
  fin(
    mkVal(0n, 791n, (1n << 63n) + 1n),
    ONE,
    'wide mid: x=2^854*(1+2^-63) y=1 (just above 2^854)'
  );
  fin(P(900n), ONE, 'wide mid: x=2^900 y=1');
  fin(P(916n), ONE, 'wide mid: x=2^916 y=1 (one binade below the payload threshold)');

  // -- >= 2^854: the payload path (exponent field >= 17300) ------------------
  fin(P(917n), ONE, 'wide huge: x=2^917 y=1 (payload path starts at E=17300)');
  fin(
    mkVal(0n, 854n, (1n << 63n) + 1n),
    ONE,
    'wide huge: x=2^917+2^854 y=1 (just above the payload boundary)'
  );
  fin(P(918n), ONE, 'wide huge: x=2^918 y=1');
  fin(P(1024n), ONE, 'wide huge: x=2^1024 y=1 (beyond f64)');
  fin(P(1024n), THREE, 'wide huge: x=2^1024 y=3');
  fin(P(2048n), ONE, 'wide huge: x=2^2048 y=1');
  fin(P(16383n), ONE, 'wide huge: x=2^16383 y=1');
  fin(MAX_FINITE, ONE, 'wide huge: x=max finite y=1');
  fin(P(16383n), valOfRat(rPow2(16380n)), 'wide huge: x=2^16383 y=2^16380 (overflows to +inf)');
  fin(P(16383n), valOfRat(rNeg(rPow2(16380n))), 'wide huge: x=2^16383 y=-2^16380 (overflows to -inf)');
  fin(P(917n), valOfRat(rPow2(-16440n)), 'wide huge: x=2^917 y=2^-16440 (subnormal result)');
  fin(P(917n), valOfRat(R(-1n, 1n)), 'wide huge: x=2^917 y=-1');
  fin(P(1024n), valOfRat(rPow2(16380n)), 'wide huge: x=2^1024 y=2^16380 (overflows to +inf)');
  fin(P(854n), valOfRat(R(-3n, 1n)), 'wide huge: x=2^854 y=-3');

  // -- near 1: the window boundary and the smallest step above it ------------
  fin(
    valOfRat(rSub(R_ONE, rPow2(-63n))),
    ONE,
    'wide near-1: x=1-2^-63 y=1'
  );
  fin(
    valOfRat(rAdd(R_ONE, rPow2(-63n))),
    ONE,
    'wide near-1: x=1+2^-63 y=1 (smallest step above 1)'
  );
  fin(valOfRat(rAdd(R_ONE, rPow2(-63n))), THREE, 'wide near-1: x=1+2^-63 y=3');
  fin(
    valOfRat(rSub(R_ONE, rPow2(-10n))),
    ONE,
    'wide near-1: x=1-2^-10 y=1'
  );

  // -- singular / left of -1 -------------------------------------------------
  spec(
    NEG_ONE.hex,
    ONE.hex,
    inf80(1n),
    'wide singular: x=-1 y=1 -> -inf (#Z) [spec]'
  );
  spec(
    NEG_ONE.hex,
    valOfRat(R(-2n, 1n)).hex,
    inf80(0n),
    'wide singular: x=-1 y=-2 -> +inf (#Z) [spec]'
  );
  spec(
    NEG_ONE.hex,
    ZERO.hex,
    X87_INDEFINITE,
    'wide singular: x=-1 y=+0 -> indefinite (#IA) [spec]'
  );
  spec(
    NEG_ONE.hex,
    valOfRat(rPow2(-16440n)).hex,
    inf80(1n),
    'wide singular: x=-1 y=2^-16440 -> -inf (#Z) [spec]'
  );
  spec(
    valOfRat(rNeg(rAdd(R_ONE, rPow2(-63n)))).hex,
    ONE.hex,
    X87_INDEFINITE,
    'wide singular: x=-(1+2^-63) y=1 (closest x < -1 on the grid) -> indefinite (#IA) [spec]'
  );
  spec(
    valOfRat(R(-3n, 2n)).hex,
    ONE.hex,
    X87_INDEFINITE,
    'wide singular: x=-1.5 y=1 -> indefinite (#IA) [spec]'
  );
  spec(NEG_TWO.hex, ONE.hex, X87_INDEFINITE, 'wide singular: x=-2 y=1 -> indefinite (#IA) [spec]');
  spec(
    NP(63n).hex,
    ONE.hex,
    X87_INDEFINITE,
    'wide singular: x=-2^63 y=1 -> indefinite (#IA) [spec]'
  );
  spec(
    NP(2048n).hex,
    ONE.hex,
    X87_INDEFINITE,
    'wide singular: x=-2^2048 y=1 (huge negative) -> indefinite (#IA) [spec]'
  );
  spec(
    NEG_MAX_FINITE.hex,
    ONE.hex,
    X87_INDEFINITE,
    'wide singular: x=-max finite y=1 (huge negative) -> indefinite (#IA) [spec]'
  );

  // -- non-finite operands ---------------------------------------------------
  spec(INF_P.hex, ONE.hex, inf80(0n), 'wide nonfinite: x=+inf y=1 -> +inf [spec]');
  spec(INF_P.hex, valOfRat(R(-1n, 1n)).hex, inf80(1n), 'wide nonfinite: x=+inf y=-1 -> -inf [spec]');
  spec(INF_P.hex, ZERO.hex, X87_INDEFINITE, 'wide nonfinite: x=+inf y=+0 -> indefinite (#IA) [spec]');
  spec(INF_P.hex, INF_P.hex, inf80(0n), 'wide nonfinite: x=+inf y=+inf -> +inf [spec]');
  spec(INF_N.hex, ONE.hex, X87_INDEFINITE, 'wide nonfinite: x=-inf y=1 -> indefinite (#IA) [spec]');
  spec(INF_N.hex, ZERO.hex, X87_INDEFINITE, 'wide nonfinite: x=-inf y=+0 -> indefinite (#IA) [spec]');
  spec(QNAN, ONE.hex, QNAN, 'wide nonfinite: x=qNaN y=1 -> quieted NaN [spec]');
  spec(
    '0x7fff8000000000000001',
    ONE.hex,
    '0x7fffc000000000000001',
    'wide nonfinite: x=sNaN y=1 -> quieted NaN [spec]'
  );
  spec(
    '0x7fffa000000000000042',
    ONE.hex,
    '0x7fffe000000000000042',
    'wide nonfinite: x=qNaN(payload) y=1 -> NaN, payload kept [spec]'
  );
  spec(INF_P.hex, QNAN, QNAN, 'wide nonfinite: x=+inf y=qNaN -> y quieted NaN [spec]');
  spec(HALF.hex, QNAN, QNAN, 'wide nonfinite: x=0.5 y=qNaN -> quieted NaN [spec]');
  spec(
    HALF.hex,
    '0x7fff8000000000000007',
    '0x7fffc000000000000007',
    'wide nonfinite: x=0.5 y=sNaN -> quieted NaN [spec]'
  );
  spec(HALF.hex, INF_P.hex, inf80(0n), 'wide nonfinite: x=0.5 y=+inf -> +inf [spec]');
  spec(HALF.hex, INF_N.hex, inf80(1n), 'wide nonfinite: x=0.5 y=-inf -> -inf [spec]');
  spec(NEG_HALF.hex, INF_P.hex, inf80(1n), 'wide nonfinite: x=-0.5 y=+inf -> -inf [spec]');
  spec(P(1024n).hex, INF_P.hex, inf80(0n), 'wide nonfinite: x=2^1024 y=+inf -> +inf [spec]');
  spec(ZERO.hex, INF_P.hex, X87_INDEFINITE, 'wide nonfinite: x=+0 y=+inf -> indefinite (#IA) [spec]');
  spec(NEG_ZERO.hex, INF_P.hex, X87_INDEFINITE, 'wide nonfinite: x=-0 y=+inf -> indefinite (#IA) [spec]');
  spec(HALF.hex, NEG_ZERO.hex, enc80(1n, 0n, 0n), 'wide nonfinite: x=0.5 y=-0 -> -0 [spec]');
  spec(NEG_HALF.hex, NEG_ZERO.hex, enc80(0n, 0n, 0n), 'wide nonfinite: x=-0.5 y=-0 -> +0 [spec]');

  return out;
}

function fyl2xp1WidePool() {
  return dedupeCases(fyl2xp1WideInputs());
}

// ---- fpatan ----------------------------------------------------------------

function fpatanHardInputs() {
  const out = [];
  const add = (yv, xv, note) => out.push({ y: valOfRat(yv), x: valOfRat(xv), note });

  // all four quadrants with |y|=|x|=1
  add(R(1n, 1n), R(1n, 1n), '(y,x)=(1,1)');
  add(R(1n, 1n), R(-1n, 1n), '(y,x)=(1,-1)');
  add(R(-1n, 1n), R(1n, 1n), '(y,x)=(-1,1)');
  add(R(-1n, 1n), R(-1n, 1n), '(y,x)=(-1,-1)');
  // axes
  add(R(0n, 1n), R(1n, 1n), '(y,x)=(0,1)');
  add(R(0n, 1n), R(-1n, 1n), '(y,x)=(0,-1)');
  add(R(1n, 1n), R(0n, 1n), '(y,x)=(1,0)');
  add(R(-1n, 1n), R(0n, 1n), '(y,x)=(-1,0)');
  add(R(0n, 1n), rPow2(16000n), '(y,x)=(0,2^16000)');
  add(R(0n, 1n), rNeg(rPow2(16000n)), '(y,x)=(0,-2^16000)');
  add(rPow2(16000n), R(0n, 1n), '(y,x)=(2^16000,0)');
  add(rNeg(rPow2(16000n)), R(0n, 1n), '(y,x)=(-2^16000,0)');
  // nearby ratios / adjacent orders of magnitude
  add(R(2n, 1n), R(1n, 1n), '(y,x)=(2,1)');
  add(R(1n, 1n), R(2n, 1n), '(y,x)=(1,2)');
  add(R(-2n, 1n), R(1n, 1n), '(y,x)=(-2,1)');
  add(R(1n, 1n), R(-2n, 1n), '(y,x)=(1,-2)');
  add(R(2n, 1n), R(-1n, 1n), '(y,x)=(2,-1)');
  add(R(-1n, 1n), R(2n, 1n), '(y,x)=(-1,2)');
  add(R(3n, 1n), R(4n, 1n), '(y,x)=(3,4)');
  add(R(4n, 1n), R(3n, 1n), '(y,x)=(4,3)');
  add(R(-3n, 1n), R(-4n, 1n), '(y,x)=(-3,-4)');
  add(R(-4n, 1n), R(3n, 1n), '(y,x)=(-4,3)');
  add(R(3n, 1n), R(-4n, 1n), '(y,x)=(3,-4)');
  add(R((1n << 63n) + 1n, 1n << 63n), R(1n, 1n), '(y,x)=(1+2^-63,1) (ratio near 1)');
  add(R(1n, 1n), R((1n << 63n) + 1n, 1n << 63n), '(y,x)=(1,1+2^-63) (ratio near 1)');
  add(rPow2(16300n), rPow2(16300n), '(y,x)=(2^16300,2^16300) (ratio 1)');
  add(rNeg(rPow2(16300n)), rPow2(16300n), '(y,x)=(-2^16300,2^16300) (ratio -1)');
  // huge and tiny ratios across the exponent range
  add(rPow2(100n), R(1n, 1n), '(y,x)=(2^100,1) (ratio huge)');
  add(R(1n, 1n), rPow2(100n), '(y,x)=(1,2^100) (ratio tiny)');
  add(rNeg(rPow2(100n)), R(1n, 1n), '(y,x)=(-2^100,1) (ratio huge)');
  add(R(1n, 1n), rNeg(rPow2(100n)), '(y,x)=(1,-2^100) (ratio tiny)');
  add(rPow2(16000n), rPow2(-16000n), '(y,x)=(2^16000,2^-16000) (ratio 2^32000)');
  add(rPow2(-16000n), rPow2(16000n), '(y,x)=(2^-16000,2^16000) (ratio 2^-32000)');
  add(rPow2(16000n), R(1n, 1n), '(y,x)=(2^16000,1) (ratio huge)');
  add(R(1n, 1n), rPow2(16000n), '(y,x)=(1,2^16000) (ratio tiny)');
  add(R(1n, 1n), rPow2(-16445n), '(y,x)=(1,2^-16445) (ratio 2^16445)');
  add(rPow2(-16445n), R(1n, 1n), '(y,x)=(2^-16445,1) (ratio 2^-16445)');
  add(R(-1n, 1n), rNeg(rPow2(16000n)), '(y,x)=(-1,-2^16000) (ratio tiny, quadrant 3)');
  add(rNeg(rPow2(16000n)), rNeg(rPow2(-16000n)), '(y,x)=(-2^16000,-2^-16000) (ratio huge, quadrant 3)');
  add(rNeg(rPow2(-16000n)), rNeg(rPow2(16000n)), '(y,x)=(-2^-16000,-2^16000) (ratio tiny, quadrant 3)');
  // near the max finite value
  const maxFiniteRat = ratOf(((1n << 64n) - 1n) << 16320n, 1n);
  add(maxFiniteRat, R(1n, 1n), '(y,x)=(max finite,1) (ratio huge)');
  add(R(1n, 1n), maxFiniteRat, '(y,x)=(1,max finite) (ratio tiny)');
  return out;
}

function fpatanRandomInputs(rng, count) {
  const out = [];
  const groups = [
    [-16445n, -16300n, 8],
    [-16300n, -1000n, 14],
    [-1000n, -64n, 18],
    [-64n, 64n, 32],
    [64n, 1000n, 14],
    [1000n, 16300n, 14],
  ];
  for (let i = 0; i < count; i++) {
    const mode = Number(rng() % 100n);
    let yv;
    let xv;
    if (mode < 8) {
      // y == 0 (x != 0): the axes
      yv = mkVal(0n, P_SUB, 0n);
      const negX = (rng() & 1n) === 1n;
      xv = (rng() % 8n) === 0n ? rndValSub(rng, negX) : rndVal(rng, groups, negX);
      out.push({ y: yv, x: xv, note: `axes y=0 x~${negX ? '-' : ''}${magLabel(xv)}` });
      continue;
    }
    if (mode < 16) {
      xv = mkVal(0n, P_SUB, 0n);
      const negY = (rng() & 1n) === 1n;
      yv = (rng() % 8n) === 0n ? rndValSub(rng, negY) : rndVal(rng, groups, negY);
      out.push({ y: yv, x: xv, note: `axes x=0 y=${negY ? '-' : ''}${magLabel(yv)}` });
      continue;
    }
    if (mode < 55) {
      // adjacent orders of magnitude: ratio within [1/2, 2]
      const negY = (rng() & 1n) === 1n;
      const negX = (rng() & 1n) === 1n;
      yv = rndVal(rng, groups, negY);
      const pLo = yv.M >= TOP ? yv.p - 1n : P_SUB;
      const pHi = yv.M >= TOP ? yv.p + 1n : P_SUB;
      if (pLo === P_SUB && pHi === P_SUB) {
        xv = rndValSub(rng, negX);
      } else {
        xv = mkVal(negX, rndRange(rng, pLo < -16445n ? -16445n : pLo, pHi), rndMant(rng));
      }
      out.push({ y: yv, x: xv, note: `nearby orders y=${negY ? '-' : ''}${magLabel(yv)} x=${negX ? '-' : ''}${magLabel(xv)}` });
      continue;
    }
    const negY = (rng() & 1n) === 1n;
    const negX = (rng() & 1n) === 1n;
    yv = rndVal(rng, groups, negY);
    xv = rndVal(rng, groups, negX);
    out.push({ y: yv, x: xv, note: `random y=${negY ? '-' : ''}${magLabel(yv)} x=${negX ? '-' : ''}${magLabel(xv)}` });
  }
  return out;
}

function fpatanPool(rng, n) {
  const hard = fpatanHardInputs().map((c) => caseFpatan(c.y, c.x, c.note));
  const rand = fpatanRandomInputs(rng, Math.max(3 * n, 300)).map((c) =>
    caseFpatan(c.y, c.x, c.note)
  );
  return dedupeCases(hard.concat(rand));
}

// ---------------------------------------------------------------------------
// gen
// ---------------------------------------------------------------------------

function buildPools(n) {
  const rng = makeRng(PRNG_SEED);
  // The four base blocks are generated exactly as before, in the same PRNG
  // order, so their rows keep their values and their positions.
  const base = [
    ...f2xm1Pool(rng, n),
    ...fyl2xPool(rng, n),
    ...fyl2xp1Pool(rng, n),
    ...fpatanPool(rng, n),
  ];
  // The §9f.3 wide-range supplement is APPENDED: it never renumbers a base row,
  // and an input that is already present is dropped rather than duplicated.
  const seen = new Set(base.map((c) => c.op + '|' + c.ins.join('|')));
  const wide = [];
  for (const c of fyl2xp1WidePool()) {
    const key = c.op + '|' + c.ins.join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    wide.push(c);
  }
  return base.concat(wide);
}

function collectExprs(cases) {
  const exprs = [];
  const index = new Map();
  for (const c of cases) {
    if (c.expr === null) continue;
    if (!index.has(c.expr)) {
      index.set(c.expr, exprs.length);
      exprs.push(c.expr);
    }
  }
  return { exprs, index };
}

function cmdGen(args) {
  let n = DEFAULT_N;
  let outPath = DEFAULT_VECTORS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--n') {
      n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
    } else if (a === '--out') {
      outPath = args[++i];
      if (!outPath) throw new Error('--out needs a path');
    } else {
      throw new Error(`unknown gen option: ${a}`);
    }
  }

  const cases = buildPools(n);
  const { exprs, index } = collectExprs(cases);

  const bc = bcBatch(exprs);
  const C = { ln2: bc.ln2, pi: bc.pi };

  const opOrder = ['f2xm1', 'fyl2x', 'fyl2xp1', 'fpatan'];
  const perOp = new Map(opOrder.map((o) => [o, []]));
  let dropped = 0;

  /* One row for one case, or null when a NaN reference had to be dropped. */
  const emit = (c) => {
    let out;
    if (c.specialOut !== undefined) {
      // A row whose result is fixed by the instruction definition (-1 -> -inf,
      // x < -1 -> indefinite, NaN/inf/zero operands): the note names the rule.
      out = c.specialOut;
    } else {
      const bcVal = c.expr === null ? null : bc.vals[index.get(c.expr)];
      const ref = c.resolve(bcVal, C);
      out = roundTo80(ref);
      const v = dec80(out);
      if (v.E === E_INF && v.M !== TOP) {
        // NaN cannot be the correct rounding of any of these inputs: treat a
        // NaN reference as a bug in the reference computation and drop it.
        dropped++;
        return null;
      }
    }
    return { op: c.op, in: c.ins, out, note: c.note };
  };

  for (const c of cases) {
    if (c.append) continue;
    if (perOp.get(c.op).length >= n) continue;
    const row = emit(c);
    if (row !== null) perOp.get(c.op).push(row);
  }

  const vectors = [];
  for (const op of opOrder) {
    const rows = perOp.get(op);
    if (rows.length < n) {
      throw new Error(`op ${op}: only ${rows.length} finite candidates for n=${n}`);
    }
    vectors.push(...rows);
  }

  // The §9f.3 wide supplement is appended AFTER the four base blocks, so every
  // pre-existing row keeps its index as well as its bytes.
  const tail = [];
  for (const c of cases) {
    if (!c.append) continue;
    const row = emit(c);
    if (row === null) throw new Error(`wide fyl2xp1 row dropped: ${c.note}`);
    tail.push(row);
  }
  vectors.push(...tail);

  const counts = {};
  for (const op of opOrder) counts[op] = vectors.filter((r) => r.op === op).length;
  const wideRows = tail.length;

  const doc = {
    format: 'x64lang-x87-golden',
    version: 1,
    description:
      'Golden reference results for the x87 80-bit transcendental instructions, ' +
      'correctly rounded to a 64-bit significand with round-to-nearest-even.',
    standard:
      'correctly rounded to 64-bit significand, round-to-nearest-even, over the ' +
      '80-bit extended range; real x87 hardware is only ~1 ULP and is NOT correctly rounded',
    layout:
      '0x<sign:1><exponent:15><significand:64> (20 hex digits after 0x): ' +
      'digits 1-4 = (sign<<15)|biased exponent, digits 5-20 = 64-bit significand ' +
      'with the explicit integer bit in bit 63; bias 16383; ' +
      'value = (-1)^sign * M * 2^(E-16446) for E>=1, ' +
      'value = (-1)^sign * M * 2^-16445 for E==0 (subnormal); ' +
      'E==0x7fff with M==0x8000000000000000 is infinity, any other M is NaN',
    in_order: {
      f2xm1: '[x] (ST(0))',
      fyl2x: '[x, y] (ST(0), ST(1)); result = y * log2(x), x > 0',
      fyl2xp1:
        '[x, y] (ST(0), ST(1)); result = y * log2(1+x); a finite ordinary result ' +
        'needs x > -1, and the appended §9f wide rows also cover x = -1, x < -1, ' +
        '+-inf, NaN and +-0 (those rows are fixed by the instruction definition)',
      fpatan: '[y, x] (ST(1), ST(0)); result = atan2(y, x), (y,x) != (0,0)',
    },
    ops: {
      f2xm1: 'ST(0) = 2^ST(0) - 1, x in [-1,1]',
      fyl2x: 'ST(1) = ST(1) * log2(ST(0)), then pop, x > 0',
      fyl2xp1: 'ST(1) = ST(1) * log2(ST(0)+1), then pop; ordinary results need x > -1',
      fpatan: 'ST(1) = atan2(ST(1), ST(0)) in radians, then pop',
    },
    bc: {
      tool: BC_PATH,
      version: bcVersion(),
      scale: BC_SCALE,
      invocations: 1,
      expressions: exprs.length,
    },
    seed: '0x' + PRNG_SEED.toString(16),
    n_per_op: n,
    counts,
    supplement: {
      fyl2xp1_wide: wideRows,
      position: 'appended after the four base blocks (f2xm1, fyl2x, fyl2xp1, fpatan)',
      why:
        'plan §9f.3 coverage gap: the 200 base fyl2xp1 rows have an x exponent field ' +
        'of at most 16447 (|x| < 2^65), so the |x| >= 2^80 double-double path and the ' +
        '|x| >= 2^854 payload path were unreachable from the corpus, and no special ' +
        'case (-1, < -1, +-inf, NaN, +-0) had a row; these rows are additive, every ' +
        'pre-existing row keeps its index and its bytes',
      buckets: {
        small: '|x| around 2^-854 and the |x| < 2^-80 small path, plus +-0',
        mid: '2^65 .. 2^916, the |x| >= 2^80 double-double path',
        huge: '|x| >= 2^854, including the payload path at an exponent field >= 17300',
        'near-1': 'the 1+-2^-63 window boundary',
        singular: 'x = -1 (#Z) and x < -1 (#IA)',
        nonfinite: 'NaN / +-inf operands on either side',
      },
    },
    policy: {
      overflow:
        'a result whose magnitude rounds at or above 2^16384 becomes +/-infinity (RNE, ties ' +
        'to even); the vector set contains both overflow directions and the model must ' +
        'produce +/-infinity for them',
      underflow:
        'a result below half the smallest subnormal rounds to zero (RNE, ties to even), ' +
        'keeping the sign of the exact value, so a negative underflow yields -0',
      zeros:
        'the base rows never include -0; the appended wide rows do. The committed ' +
        'standard writes the exact zero product as +0 (fyl2x x=1, fyl2xp1 x=+0/-0) ' +
        'unless the other operand is infinite, which is 0*inf -> invalid',
      specials:
        'the appended fyl2xp1 rows whose result is fixed by the definition carry it ' +
        'verbatim: -1 -> -inf (#Z), x < -1 -> indefinite (#IA) = ' + X87_INDEFINITE +
        ', NaN -> the quieted payload, +-inf -> +-inf by the sign rule',
      exact_cases: 'exact powers of two, and 1+x a power of two, are computed exactly with BigInt (no bc)',
      cancellation: 'f2xm1/fyl2xp1 inputs with |x| < 1e-25 use exact series expansions; fpatan ratios outside [1e-25,1e25] use exact series',
      payload: 'fyl2xp1 rows with |x| >= 2^854 take log2(x) + log2(1+1/x); the 1/x correction is below 2^-917, more than 850 bits under the half ulp',
      hardware: 'the vectors are correctly rounded; x87 hardware may differ in the last bit',
    },
    vectors,
  };

  const text = JSON.stringify(doc, null, 2) + '\n';
  writeFileSync(outPath, text);
  const bytes = Buffer.byteLength(text);

  // summary for the acceptance log
  const out = [];
  out.push(`candidates: ${cases.length} rows, ${exprs.length} unique bc expressions in 1 batch`);
  out.push(`bc: ${doc.bc.version} scale=${BC_SCALE}`);
  out.push(`dropped NaN references: ${dropped}`);
  out.push(`supplement: ${wideRows} appended fyl2xp1 wide rows (base ${n}/op unchanged)`);
  for (const op of opOrder) {
    out.push(`${op}: N=${counts[op]}`);
    for (const row of perOp.get(op).slice(0, 3)) out.push('  ' + JSON.stringify(row));
  }
  out.push(`wrote ${outPath}: ${bytes} bytes, ${vectors.length} vectors`);
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

function ratLabel(v) {
  if (v.d === 1n) return v.n.toString();
  const scaled = (v.n * 1000000n) / v.d;
  const neg = scaled < 0n;
  const a = (neg ? -scaled : scaled).toString().padStart(7, '0');
  const s = `${a.slice(0, a.length - 6)}.${a.slice(a.length - 6)}`.replace(/0+$/, '').replace(/\.$/, '');
  return (neg ? '-' : '') + s;
}

/** ULP distance between two 80-bit encodings, as an exact rational label. */
function ulpDistance(expHex, gotHex) {
  let A;
  let B;
  try {
    A = dec80(expHex);
    B = dec80(gotHex);
  } catch {
    return 'unparseable';
  }
  if (A.E === E_INF || B.E === E_INF) return expHex === gotHex ? '0' : 'inf/nan';
  const av = ratOf80(A);
  const bv = ratOf80(B);
  const diff = rAbs(rSub(av, bv));
  if (diff.n === 0n) return '0';
  const ea = rIsZero(av) ? null : floorLog2(rAbs(av).n, av.d);
  const eb = rIsZero(bv) ? null : floorLog2(rAbs(bv).n, bv.d);
  let e;
  if (ea === null) e = eb;
  else if (eb === null) e = ea;
  else e = ea > eb ? ea : eb;
  const ulp = e >= MIN_NORMAL_E ? ratOf(1n, 1n << (63n - e)) : ratOf(1n, 1n << -P_SUB);
  return ratLabel(rDiv(diff, ulp));
}

function cmdCheck(args) {
  let vectorsPath = DEFAULT_VECTORS;
  let gotPath = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--vectors') vectorsPath = args[++i];
    else if (a === '--got') gotPath = args[++i];
    else throw new Error(`unknown check option: ${a}`);
  }
  if (!gotPath) throw new Error('check needs --got <results.txt>');

  const doc = JSON.parse(readFileSync(vectorsPath, 'utf8'));
  if (doc.format !== 'x64lang-x87-golden' || !Array.isArray(doc.vectors)) {
    throw new Error(`${vectorsPath}: not an x87-golden vector file`);
  }
  const vectors = doc.vectors;

  const gotRaw = readFileSync(gotPath, 'utf8').split('\n');
  const got = [];
  for (let i = 0; i < gotRaw.length; i++) {
    const s = gotRaw[i].trim();
    if (s !== '') got.push(s);
  }
  if (got.length !== vectors.length) {
    process.stderr.write(
      `check: ${gotPath} has ${got.length} result lines, but ${vectorsPath} has ${vectors.length} vectors\n`
    );
    return 2;
  }

  const bad = [];
  for (let i = 0; i < vectors.length; i++) {
    if (got[i].toLowerCase() !== vectors[i].out.toLowerCase()) bad.push(i);
  }

  process.stdout.write(`vectors: ${vectorsPath} (${vectors.length} rows)\n`);
  process.stdout.write(`N=${vectors.length} mismatches=${bad.length}\n`);
  for (const i of bad.slice(0, 10)) {
    const v = vectors[i];
    process.stdout.write(`row ${i} op=${v.op} in=[${v.in.join(', ')}] note=${v.note}\n`);
    process.stdout.write(`  expected ${v.out}\n`);
    process.stdout.write(`  got      ${got[i]}\n`);
    process.stdout.write(`  ulp      ${ulpDistance(v.out, got[i])}\n`);
  }
  if (bad.length > 10) process.stdout.write(`... ${bad.length - 10} more mismatches\n`);
  return bad.length === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------
// selftest
// ---------------------------------------------------------------------------

function cmdSelftest() {
  let count = 0;
  const failures = [];
  function ok(cond, what) {
    count++;
    if (cond) {
      process.stdout.write(`ok ${String(count).padStart(2, '0')}: ${what}\n`);
    } else {
      process.stdout.write(`FAIL ${String(count).padStart(2, '0')}: ${what}\n`);
      failures.push(what);
    }
  }
  function expectHex(got, want, what) {
    ok(got === want, `${what} (${got}${got === want ? '' : ` != ${want}`})`);
  }

  // ---- 80-bit codec round-trips ----
  const codecSamples = [
    '0x00000000000000000000', // +0
    '0x80000000000000000000', // -0
    '0x00000000000000000001', // min subnormal
    '0x00007fffffffffffffff', // max subnormal
    '0x00018000000000000000', // min normal
    '0x3fff8000000000000000', // 1.0
    '0xbffec90fdaa22168c235', // -pi/4
    '0x7ffeffffffffffffffff', // max finite
    '0x7fff8000000000000000', // +inf
    '0x7fffc000000000000000', // NaN with payload
    '0x3ffdd413cccfe7799211', // sqrt(2)-1
  ];
  for (const h of codecSamples) {
    const v = dec80(h);
    expectHex(enc80(v.sign, v.E, v.M), h, `codec round-trip ${h}`);
  }
  {
    const v = dec80('0x00018000000000000000');
    ok(v.E === 1n && v.M === TOP && isZero(dec80('0x00000000000000000000')), 'codec fields of min normal');
  }

  // ---- correct rounding (RNE) ----
  const maxF = ratOf(((1n << 64n) - 1n) << 16320n, 1n); // largest finite
  const ulpMax = ratOf(1n << 16320n, 1n); // one ULP at e=16383
  expectHex(roundTo80(rAdd(R_ONE, ratOf(1n, 1n << 64n))), '0x3fff8000000000000000',
    '1+2^-64 is a tie and rounds to 1.0 (RNE, even)');
  expectHex(roundTo80(ratOf((1n << 65n) + 3n, 1n << 65n)), '0x3fff8000000000000001',
    '1+3*2^-65 rounds to 1+2^-63');
  expectHex(roundTo80(ratOf((1n << 64n) + 3n, 1n << 64n)), '0x3fff8000000000000002',
    '1+1.5*2^-63 is a tie and rounds to 1+2^-62 (even significand)');
  expectHex(roundTo80(ratOf((1n << 63n) + 1n, 1n << 63n)), '0x3fff8000000000000001',
    '1+2^-63 is exact');
  expectHex(roundTo80(decToRat('0.1')), '0x3ffbcccccccccccccccd', '0.1 rounded correctly');
  expectHex(roundTo80(decToRat('0.333333333333333333333333333333333')),
    '0x3ffdaaaaaaaaaaaaaaab', '1/3 (as a 33-digit decimal) rounded correctly');
  expectHex(roundTo80(decToRat('1.333333333333333333333333333333333')),
    '0x3fffaaaaaaaaaaaaaaab', '4/3 (as a 33-digit decimal) rounded correctly');

  // overflow policy
  expectHex(roundTo80(maxF), '0x7ffeffffffffffffffff', 'largest finite value is exact');
  expectHex(roundTo80(rAdd(maxF, rMul(ratOf(2n, 5n), ulpMax))), '0x7ffeffffffffffffffff',
    'max finite + 0.4 ULP stays finite');
  expectHex(roundTo80(rAdd(maxF, rMul(ratOf(3n, 5n), ulpMax))), '0x7fff8000000000000000',
    'max finite + 0.6 ULP overflows to +infinity');
  expectHex(roundTo80(rAdd(maxF, rDiv(ulpMax, R_TWO))), '0x7fff8000000000000000',
    'the overflow tie (2^16384-2^16319) rounds to infinity (even)');

  // underflow / subnormal policy
  expectHex(roundTo80(ratOf(1n, 1n << 16445n)), '0x00000000000000000001',
    '2^-16445 is the minimum subnormal');
  expectHex(roundTo80(ratOf(1n, 1n << 16446n)), '0x00000000000000000000',
    'half the minimum subnormal rounds to zero (tie to even)');
  expectHex(roundTo80(ratOf(3n, 1n << 16447n)), '0x00000000000000000001',
    '0.75 * min subnormal rounds up to min subnormal');
  expectHex(roundTo80(ratOf(1n, 1n << 16447n)), '0x00000000000000000000',
    '0.25 * min subnormal rounds to zero');
  expectHex(roundTo80(ratOf(TOP - 1n, 1n << 16445n)), '0x00007fffffffffffffff',
    'largest subnormal is exact');
  expectHex(roundTo80(ratOf(1n, 1n << 16382n)), '0x00018000000000000000',
    '2^-16382 is the smallest normal');
  expectHex(roundTo80(ratOf(5n * TOP - 2n, 5n * (1n << 16445n))), '0x00018000000000000000',
    '0.4 quantum below the smallest normal rounds up to it');
  expectHex(roundTo80(ratOf(-1n, 1n << 16446n)), '0x80000000000000000000',
    'a negative underflow keeps the sign: -0');
  expectHex(roundTo80(ratOf(-3n, 1n << 16447n)), '0x80000000000000000001',
    '-0.75 * min subnormal rounds to -min subnormal');
  expectHex(roundTo80(ratOf(-1n, 2n)), '0xbffe8000000000000000', '-0.5 is exact');

  // ---- independent constants (known decimal expansions of pi and ln2) ----
  const C = constantsFromDecimals(PI_60, LN2_60);
  ok(PI_60.split('.')[1].length === 60 && LN2_60.split('.')[1].length === 60,
    'hardcoded pi/ln2 constants carry 60 fractional digits');
  ok(cmpRat(decToRat(LN2_60), ratOf(BigInt(LN2_60.replace('.', '')), TEN ** 60n)) === 0,
    'the 60-digit ln2 constant parses to an exact rational');
  expectHex(roundTo80(C.pi), '0x4000c90fdaa22168c235', 'rounded pi equals the x87 FLDPI constant');
  expectHex(roundTo80(rDiv(C.pi, R_TWO)), '0x3fffc90fdaa22168c235', 'rounded pi/2');
  expectHex(roundTo80(rDiv(C.pi, R_FOUR)), '0x3ffec90fdaa22168c235', 'rounded pi/4');
  expectHex(roundTo80(rDiv(rMul(R_THREE, C.pi), R_FOUR)), '0x400096cbe3f9990e91a8',
    'rounded 3*pi/4');

  // sqrt(2)-1 without bc: M = floor(sqrt(2^131)) - 2^65, verified with exact
  // integer squares (f2xm1(0.5) = 2^0.5 - 1).
  {
    const isqrt = (v) => {
      if (v < 2n) return v;
      let x = v;
      let y = (x + 1n) / 2n;
      while (y < x) {
        x = y;
        y = (x + v / x) / 2n;
      }
      return x;
    };
    const M = isqrt(2n ** 131n) - (1n << 65n);
    // bracket: M*2^-65 <= sqrt2-1 < (M+1)*2^-65
    const loOK = (M + (1n << 65n)) ** 2n <= 2n * 2n ** 130n;
    const hiOK = (M + 1n + (1n << 65n)) ** 2n > 2n * 2n ** 130n;
    // nearest: the value is below the midpoint (M+0.5)*2^-65
    const midOK = 2n * 2n ** 131n < (2n * (M + (1n << 65n)) + 1n) ** 2n;
    ok(loOK && hiOK && midOK, 'sqrt(2)-1 bracket and midpoint hold in exact integer arithmetic');
    expectHex('0x3ffd' + M.toString(16).padStart(16, '0'), '0x3ffdd413cccfe7799211',
      'floor(sqrt(2^131))-2^65 is the correctly rounded sqrt(2)-1');
  }

  // ---- reference builders ----
  // Exact branches are evaluated here; bc-path cases go through the same
  // single-batch bc driver that `gen` uses, and are compared with the
  // constants above (which are independently known).
  const v1 = valOfRat(R_ONE);
  const v2 = valOfRat(R(2n, 1n));
  const vHalf = valOfRat(R(1n, 2n));
  const vNegHalf = valOfRat(R(-1n, 2n));
  const vNegOne = valOfRat(R(-1n, 1n));
  const vZero = valOfRat(R(0n, 1n));
  const vThree = valOfRat(R(3n, 1n));
  const checkList = [];
  const want = (c, hex, what) => checkList.push({ c, hex, what });

  want(caseFyl2x(v2, v1, ''), '0x3fff8000000000000000', 'fyl2x(2,1) = 1 exactly');
  want(caseFyl2x(vHalf, v1, ''), '0xbfff8000000000000000', 'fyl2x(0.5,1) = -1 exactly');
  want(caseFyl2x(v1, vThree, ''), '0x00000000000000000000', 'fyl2x(1,3) = 0 exactly');
  want(caseFyl2x(valOfRat(rPow2(100n)), vThree, ''), '0x40079600000000000000',
    'fyl2x(2^100,3) = 300 exactly');
  want(caseFyl2xp1(vZero, v1, ''), '0x00000000000000000000', 'fyl2xp1(0,1) = 0 exactly');
  want(caseFyl2xp1(vNegHalf, v1, ''), '0xbfff8000000000000000', 'fyl2xp1(-0.5,1) = -1 exactly');
  want(caseFyl2xp1(valOfRat(rNeg(rSub(R_ONE, rPow2(-64n)))), v1, ''),
    '0xc0058000000000000000', 'fyl2xp1(-(1-2^-64),1) = -64 exactly');
  want(caseF2xm1(vHalf, ''), '0x3ffdd413cccfe7799211',
    'f2xm1(0.5) = sqrt(2)-1 (verified above with integer squares)');
  want(caseF2xm1(v1, ''), '0x3fff8000000000000000', 'f2xm1(1) = 1 exactly');
  want(caseF2xm1(vNegOne, ''), '0xbffe8000000000000000', 'f2xm1(-1) = -0.5 exactly');
  want(caseF2xm1(vNegHalf, ''), '0xbffd95f619980c4336f7',
    'f2xm1(-0.5) = 1/sqrt(2)-1 via the bc path');
  want(caseF2xm1(vZero, ''), '0x00000000000000000000', 'f2xm1(0) = 0 exactly');

  // fpatan quadrants / axes (uses the independent pi constant)
  const vOne = valOfRat(R(1n, 1n));
  want(caseFpatan(vZero, v1, ''), '0x00000000000000000000', 'fpatan(0,1) = 0');
  want(caseFpatan(vZero, vNegOne, ''), '0x4000c90fdaa22168c235', 'fpatan(0,-1) = pi');
  want(caseFpatan(v1, vZero, ''), '0x3fffc90fdaa22168c235', 'fpatan(1,0) = pi/2');
  want(caseFpatan(vNegOne, vZero, ''), '0xbfffc90fdaa22168c235', 'fpatan(-1,0) = -pi/2');
  want(caseFpatan(vOne, vOne, ''), '0x3ffec90fdaa22168c235', 'fpatan(1,1) = pi/4');
  want(caseFpatan(vNegOne, vNegOne, ''), '0xc00096cbe3f9990e91a8',
    'fpatan(-1,-1) = -3*pi/4');
  want(caseFpatan(vOne, vNegOne, ''), '0x400096cbe3f9990e91a8', 'fpatan(1,-1) = 3*pi/4');
  // tiny / huge ratio branches
  const vTiny = valOfRat(rPow2(-16445n));
  want(caseFpatan(vTiny, v1, ''), '0x00000000000000000001',
    'fpatan(2^-16445,1) hits the tiny-ratio series branch');
  want(caseFpatan(v1, vTiny, ''), '0x3fffc90fdaa22168c235',
    'fpatan(1,2^-16445) hits the huge-ratio series branch');
  // a bc-path fyl2xp1 value (1.5 is not a power of two)
  want(caseFyl2xp1(vHalf, vThree, ''), '0x3fffe0a02756f9c1cb6f',
    'fyl2xp1(0.5,3) = 3*log2(1.5) via the bc path');

  {
    const bcNeeded = checkList.filter((x) => x.c.expr !== null);
    const bcr = bcBatch(bcNeeded.map((x) => x.c.expr));
    ok(cmpRat(bcr.ln2, decToRat(LN2_60)) === 0,
      'bc l(2) at scale=60 reproduces the known 60-digit ln2 exactly');
    ok(cmpRat(bcr.pi, decToRat(PI_60)) === 0,
      'bc 4*a(1) at scale=60 reproduces the known 60-digit pi exactly');
    {
      const alt = bcBatch(['sqrt(0.5)-1']);
      expectHex(roundTo80(alt.vals[0]), '0xbffd95f619980c4336f7',
        'f2xm1(-0.5) cross-checked through sqrt(0.5)-1 (independent bc path)');
    }
    let bi = 0;
    for (const x of checkList) {
      let ref;
      if (x.c.expr === null) ref = x.c.resolve(null, C);
      else ref = x.c.resolve(bcr.vals[bi++], C);
      expectHex(roundTo80(ref), x.hex, x.what);
    }
  }

  // ---- decimal text handling ----
  ok(cmpRat(decToRat('0.5'), R(1n, 2n)) === 0, 'decToRat("0.5")');
  ok(cmpRat(decToRat('-.25'), R(-1n, 4n)) === 0, 'decToRat("-.25")');
  ok(cmpRat(decToRat('0'), vZero.rat) === 0 && rIsZero(decToRat('-0')), 'decToRat("0") and "-0"');
  ok(cmpRat(decToRat('1.000000000000000000000000000000000000000000000000000000000001'),
    rAdd(R_ONE, ratOf(1n, 10n ** 60n))) === 0, 'decToRat parses a 60-digit fraction exactly');
  ok(decString(R(3n, 1n)) === '3' &&
    decString(ratOf(1n, 1n << 64n)) ===
      '0.0000000000000000000542101086242752217003726400434970855712890625',
    'decString renders integers and exact dyadic fractions');

  // ---- input-set sanity (no 80-bit encoding generated twice per op) ----
  {
    const rng = makeRng(PRNG_SEED);
    const pools = [
      ['f2xm1', f2xm1Pool(rng, 8)],
      ['fyl2x', fyl2xPool(rng, 8)],
      ['fyl2xp1', fyl2xp1Pool(rng, 8)],
      ['fpatan', fpatanPool(rng, 8)],
    ];
    let allDistinct = true;
    for (const [op, pool] of pools) {
      const seen = new Set();
      for (const c of pool.slice(0, 60)) {
        const key = c.ins.join('|');
        if (seen.has(key)) allDistinct = false;
        seen.add(key);
        for (const h of c.ins) dec80(h); // every input must parse
      }
      void op;
    }
    ok(allDistinct, 'generated inputs are valid and unique within the first 60 rows per op');
  }

  if (failures.length !== 0) {
    process.stdout.write(`selftest FAILED: ${failures.length}/${count} assertions\n`);
    return 1;
  }
  process.stdout.write(`selftest ok: ${count} assertions\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function main(argv) {
  const cmd = argv[0];
  try {
    if (cmd === 'gen') return cmdGen(argv.slice(1));
    if (cmd === 'check') return cmdCheck(argv.slice(1));
    if (cmd === 'selftest') return cmdSelftest();
  } catch (e) {
    process.stderr.write(`x87-golden: ${e && e.message ? e.message : e}\n`);
    return 2;
  }
  process.stderr.write(
    'usage:\n' +
      '  node tools/x64lang/x87-golden.mjs gen [--n 200] [--out tools/x64lang/x87-golden.json]\n' +
      '  node tools/x64lang/x87-golden.mjs check --vectors <vectors.json> --got <results.txt>\n' +
      '  node tools/x64lang/x87-golden.mjs selftest\n'
  );
  return 2;
}

const rc = main(process.argv.slice(2));
process.exitCode = rc;
