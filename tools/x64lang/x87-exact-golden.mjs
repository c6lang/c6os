#!/usr/bin/env node
/**
 * tools/x64lang/x87-exact-golden.mjs
 *
 * Golden-vector harness and checker for the EXACTLY COMPUTABLE members of the
 * x87 `d9 f0..ff` register group (docs/x64lang-direct-d3-plan.md §S4 and §8.4):
 *
 *   fsqrt    d9 fa   ST(0) = sqrt(ST(0))                          one value
 *   frndint  d9 fc   ST(0) = round_to_integer(ST(0)) per CW.RC     one value
 *   fscale   d9 fd   ST(0) = ST(0) * 2^trunc(ST(1))                one value
 *   fprem    d9 f8   ST(0) = ST(0) - ST(1)*trunc(ST(0)/ST(1))      one value + C0..C3
 *   fprem1   d9 f5   ST(0) = IEEE remainder (nearest-even quotient) one value + C0..C3
 *   fxtract  d9 f4   ST(0) = exponent, ST(1) = significand         two values
 *   fdecstp  d9 f6   TOP = (TOP + 7) & 7                           TOP transition
 *   fincstp  d9 f7   TOP = (TOP + 1) & 7                           TOP transition
 *
 * Usage:
 *
 *   node tools/x64lang/x87-exact-golden.mjs gen [--n 200] [--out PATH]
 *   node tools/x64lang/x87-exact-golden.mjs check --vectors F --got F
 *   node tools/x64lang/x87-exact-golden.mjs selftest
 *
 * ---------------------------------------------------------------------------
 * REFERENCE STANDARD
 * ---------------------------------------------------------------------------
 * 80-bit extended precision: one sign bit, a 15-bit biased exponent (bias
 * 16383) and a 64-bit significand with an EXPLICIT integer bit, i.e. a
 * normalised value is (-1)^s * M * 2^(E-16446) with M in [2^63, 2^64); E == 0
 * is the subnormal range with the quantum 2^-16445; E == 0x7fff is infinity
 * (M == 0x8000000000000000) or NaN.  Results are correctly rounded to a
 * 64-bit significand with round-to-nearest-even, evaluated over the full
 * 80-bit range.
 *
 * Every instruction in this file has a defined exact result, so unlike the
 * transcendental corpus (tools/x64lang/x87-golden.mjs, which needs 60-digit
 * `bc -l` references and a 1 ULP tolerance because real x87 hardware is only
 * ~1 ULP accurate) there is exactly one right answer per row here and the
 * comparison is bit-exact with NO tolerance, NO approximation, and no
 * dependence on `bc` at all.  All arithmetic below is BigInt integer /
 * fixed-point (exact dyadics M*2^p and exact rationals n/d); no JS double ever
 * touches a vector value, an operand or a result.  The host CPU is never the
 * oracle — it is not consulted at any point.
 *
 * ---------------------------------------------------------------------------
 * 80-BIT HEX LAYOUT (identical to tools/x64lang/x87-golden.json)
 * ---------------------------------------------------------------------------
 * 20 hex digits after "0x":
 *
 *     0x  S E E E E  M M M M M M M M M M M M M M M M
 *         ^^^^^^^^^^  ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
 *         16 bits     64 bits
 *
 *   digits 1..4  : (sign << 15) | (biased exponent E)
 *   digits 5..20 : significand M, explicit integer bit in bit 63
 *
 *   value = (-1)^sign * M * 2^(E - 16446)   for E >= 1   (normal, M in [2^63,2^64))
 *   value = (-1)^sign * M * 2^-16445        for E == 0   (subnormal, M in [1,2^63))
 *   E == 0x7fff && M == 0x8000000000000000  : +/- infinity
 *   E == 0x7fff && M != 0x8000000000000000  : NaN
 *   E == 0     && M == 0                    : +/- zero
 *
 * Examples: 1.0 = 0x3fff8000000000000000, min normal 2^-16382 =
 * 0x00018000000000000000, min subnormal 2^-16445 = 0x00000000000000000001,
 * max finite = 0x7ffeffffffffffffffff, real-indefinite QNaN = 0xffffc000000000000000.
 *
 * ---------------------------------------------------------------------------
 * ROW SCHEMA  (a superset of x87-golden.json's {op, in, out, note})
 * ---------------------------------------------------------------------------
 *   op     one of fsqrt frndint fscale fprem fprem1 fxtract fdecstp fincstp
 *   in     array of 20-hex-digit 80-bit operands, in x87 stack order
 *            [ST(0)]                    fsqrt frndint fxtract
 *            [ST(0), ST(1)] = [y, x]    fscale fprem fprem1
 *          (finite for every op except the fscale NaN/infinity propagation
 *           rows, which are the only non-finite operands in the file)
 *   out    the defined result
 *            a 20-hex-digit string                 fsqrt frndint fscale fprem fprem1
 *            a two-element array [exponent, significand]  fxtract
 *              (new ST(0) and new ST(1): FXTRAXT replaces ST(0) with the
 *               exponent and pushes the significand into ST(1))
 *            a decimal digit "0".."7"              fdecstp fincstp (TOP after)
 *   rc     only on frndint rows: "nearest" | "down" | "up" | "truncate"
 *          (control-word RC = 00, 01, 10, 11); every frndint input appears
 *          under all four modes.
 *   flags  only where the instruction defines condition codes: the four
 *          characters c0c1c2c3, i.e. "0100" is C1=1 and C0=C2=C3=0.  Only the
 *          x87 condition codes are encoded (never the exception status word).
 *          fsqrt always, fscale always, fprem/fprem1 always.
 *   top    only on fdecstp/fincstp rows: the TOP before the instruction, 0..7.
 *   note   one human sentence per row: what the input exercises plus how the
 *          result was classified (exact / rounded / invalid / partial / out of
 *          range).
 *
 * ---------------------------------------------------------------------------
 * PER-INSTRUCTION MODEL (the whole contract, pinned by this corpus)
 * ---------------------------------------------------------------------------
 * All of it is the §S4/§8.4 "each instruction has one exact truth" contract;
 * where the SDM leaves a case implementation-defined this file picks one
 * answer and says so, and the checker treats that answer as the standard.
 *
 * fsqrt — ST(0) = correctly rounded sqrt(ST(0)), RNE to 64 significand bits.
 *     x = +0 -> +0, x = -0 -> -0 (the sign of a zero is preserved, no
 *     exception).  x < 0 -> masked #IA: out = 0xffffc000000000000000 (the x87
 *     real-indefinite QNaN) and flags c0c1c2c3 = 1111 (C0..C3 = 1).  Exactly
 *     one right answer everywhere else; an exact tie is impossible for an
 *     80-bit source (a dyadic square root of M*2^p with M < 2^64 has at most
 *     33 significand bits, never the 65 a tie needs), so the rounding only
 *     ever compares the exact square against the exact midpoint.  sqrt of any
 *     80-bit value is normal (min sqrt = 2^-8222.5 >> 2^-16382), so no
 *     subnormal or overflow result exists.
 *
 * frndint — ST(0) = ST(0) rounded to an integer under the current CW.RC:
 *     RC=00 nearest (ties to even), RC=01 down (toward -inf), RC=10 up
 *     (toward +inf), RC=11 truncate (toward zero).  The four modes are emitted
 *     for *the same* inputs so the rows are directly comparable.  Values whose
 *     magnitude is already an integer (|x| >= 2^63, i.e. every value with
 *     exponent >= 63) come back unchanged, however large.  A zero that is the
 *     result keeps the sign of the source (-0.5 truncate -> -0).
 *
 * fscale — ST(0) = ST(0) * 2^trunc(ST(1)), exact, no rounding, per §8.4:
 *     "exact scaling; |ST(1)| >= 2^15 or a result out of range -> C2 = 1 and
 *     ST(0) unchanged".  So every case where the exact product needs more than
 *     64 significand bits, overflows, or falls below the 2^-16445 quantum is
 *     reported as flags c0c1c2c3 = 0010 (C2 = 1) with out = ST(0) unchanged —
 *     never silently as an infinity or a zero.  trunc() is toward zero, so a
 *     non-integral ST(1) rounds its *exponent* down in magnitude (3*2^1.5 ->
 *     3*2^1 = 6, 3*2^-2.5 -> 3*2^-2 = 0.75).  NaN operands propagate unchanged
 *     (ST(0)'s NaN wins, then ST(1)'s) with flags 0000; ST(0) = +/-inf stays
 *     +/-inf (flags 0000); ST(1) = +/-inf is out of range (C2 = 1, ST(0)
 *     unchanged).
 *
 * fprem — ST(0) = ST(0) - ST(1)*Q with Q = trunc(ST(0)/ST(1)).
 * fprem1 — the same with Q = round-to-nearest-even(ST(0)/ST(1)), i.e. the
 *     IEEE 754 remainder (|r| <= |x|/2).  The two instructions differ exactly
 *     on the quotient-tie rows (3 mod 2 -> 1 vs -1) and on the C0/C3/C1
 *     quotient bits.
 *     Both: a zero divisor and a NaN/infinite operand are masked #IA (out =
 *     real-indefinite QNaN, flags 1111).  A zero dividend (x != 0) gives the
 *     dividend back with its sign (+0 / -0) and flags 0000.
 *     Both are iterative: when |Q| >= 2^64 the instruction performs ONE partial
 *     reduction (C2 = 1): Q is truncated to its 64 most significant bits
 *     (Q' = sign*floor(|Q|/2^k)*2^k, k = bitlen(|Q|)-64 >= 1) and the partial
 *     remainder r = y - x*Q' is stored — the corpus pins that partial value and
 *     C2 = 1, not a single-shot ideal remainder.  A second pass always
 *     completes (|r/x| < 2^64), so the reduction provably terminates.
 *     When |Q| < 2^64 the reduction completes in one pass (C2 = 0) and r is
 *     exactly representable in 64 significand bits — gen asserts this rather
 *     than assuming it.  Only a partial (C2 = 1) remainder can need more than
 *     64 bits (up to ~128), and it is correctly rounded RNE like any other
 *     80-bit result.
 *     C0/C3/C1 = bits 0,1,2 of the effective quotient Q in two's complement
 *     (Q & 7); C2 = 1 iff the reduction was partial.  A zero remainder is
 *     emitted with the sign of the dividend (-7 mod 7 -> -0), which is the SDM
 *     rule "the sign of the remainder is the sign of the dividend".
 *
 * fxtract — ST(0) = floor(log2|x|) as an 80-bit integer (exact, |exponent| <=
 *     16445), ST(1) = sign(x)*|x|/2^exponent in [1,2).  x = +/-0 -> ST(0) =
 *     -infinity, ST(1) = +/-0 (the sign of the zero is preserved), no C0..C3
 *     (the corpus pins the §8.4 result, not the exception status bits).
 *     x = +/-infinity -> ST(0) = +infinity, ST(1) = +/-infinity (not emitted:
 *     fxtract operands are finite).
 *
 * fdecstp / fincstp — pure stack-pointer transitions: TOP = (TOP+7)&7 and
 *     (TOP+1)&7.  No register content, no tag word, no condition codes; the
 *     rows carry `top` (before) and `out` (after) so the checker compares a TOP
 *     model instead of an 80-bit number.  All eight incoming TOP values are
 *     covered for both instructions (so the wrap 0 -> 7 and 7 -> 0 is pinned).
 *
 * ---------------------------------------------------------------------------
 * THE `got` PROTOCOL
 * ---------------------------------------------------------------------------
 * `check --got F` accepts two shapes:
 *   1. a plain text results file: one line per vector row, whitespace-separated
 *      fields in row order — the value token(s) ([exponent, significand] for
 *      fxtract, the TOP digit for the stack ops) followed by the flags token
 *      (c0c1c2c3) on every row that carries `flags` in the vector file.  Blank
 *      lines are ignored.  A field count that does not match the vector row is
 *      reported as a mismatch.
 *   2. a JSON vector file (same `format`, or the committed file itself): the
 *      rows are compared field by field, which is what makes
 *      `check --vectors F --got F` a self-consistency pass and lets the CI
 *      checker tamper with one field of a copy to prove the comparison bites.
 *
 * Exit codes: gen 0 (or 2 on error), check 0 when every row matches, 1 when at
 * least one row mismatches (the summary line "N=<n> mismatches=<m>" is always
 * printed), 2 for a usage/format error.  selftest 0 when every assertion
 * passes.
 *
 * Nothing here needs a built lifter, a compiler, network access or `bc`: it is
 * pure Node + BigInt, so the same corpus can be regenerated and re-checked on
 * any checkout (CI runs it with PATH=/usr/bin:/bin and clang unreachable).
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;
const TOP = 1n << 63n; // 2^63: the explicit integer bit of a normal
const E_INF = 32767n;
const E_BIAS = 16383n;
const MAX_E = 32766n; // biased exponent of the largest finite value
const P_SUB = -16445n; // 2^P_SUB is the subnormal quantum (min subnormal)
const MIN_NORMAL_E = -16382n; // floor(log2(smallest normal))
const MAX_FIN_E = 16383n; // floor(log2(largest finite))

const POS_ZERO = '0x00000000000000000000';
const NEG_ZERO = '0x80000000000000000000';
const POS_INF = '0x7fff8000000000000000';
const NEG_INF = '0xffff8000000000000000';
const QNAN_INDEF = '0xffffc000000000000000'; // x87 real-indefinite QNaN

const FMT = 'x64lang-x87-exact-golden';
const PRNG_SEED = 0x9e3779b97f4a7c15n;
const DEFAULT_N = 200;
const DEFAULT_VECTORS = 'tools/x64lang/x87-exact-golden.json';

const VALUE_OPS = ['fsqrt', 'frndint', 'fscale', 'fprem', 'fprem1', 'fxtract'];
const STACK_OPS = ['fdecstp', 'fincstp'];
const OPS = VALUE_OPS.concat(STACK_OPS);
const RC_MODES = ['nearest', 'down', 'up', 'truncate'];
const STACK_ROWS = 8; // TOP = 0..7 for both stack ops

const FLAGS_NONE = '0000';
const FLAGS_INVALID = '1111'; // C0..C3 = 1 (masked #IA)
const FLAGS_C2 = '0010'; // only C2 = 1

// ---------------------------------------------------------------------------
// exact arithmetic: BigInt integers, exact dyadics M*2^p, exact rationals n/d
// ---------------------------------------------------------------------------

function bitlen(n) {
  if (n === 0n) return 0;
  if (n < 0n) n = -n;
  return n.toString(2).length;
}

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

/** Reduced rational, sign carried by `n`; the denominator is always > 0. */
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
function cmpRat(a, b) {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

/** value of sign * M * 2^p as an exact rational. */
function ratOfParts(sign, M, p) {
  let n = M;
  let d = 1n;
  if (p >= 0n) n <<= p;
  else d <<= -p;
  if (sign === 1n) n = -n;
  return ratOf(n, d);
}

/** k if n == 2^k (n > 0), else null. */
function pow2Exponent(n) {
  if (n <= 0n) return null;
  const s = n.toString(2);
  if (s.indexOf('1', 1) !== -1) return null;
  return BigInt(s.length - 1);
}

/** floor(log2(n/d)) for n > 0, d > 0. */
function floorLog2(n, d) {
  let e = BigInt(n.toString(2).length - d.toString(2).length);
  const ge = (k) => (k >= 0n ? n >= d << k : n << -k >= d);
  while (!ge(e)) e -= 1n;
  while (ge(e + 1n)) e += 1n;
  return e;
}

/** trunc(n/d) toward zero (d > 0, n may be negative). */
function truncRat(n, d) {
  return n >= 0n ? n / d : -(-n / d);
}

/** n/d rounded to the nearest integer, ties to even (d > 0). */
function roundHalfEvenRat(n, d) {
  const neg = n < 0n;
  const a = neg ? -n : n;
  let q = a / d;
  const r = a % d;
  const twice = r * 2n;
  if (twice > d || (twice === d && (q & 1n) === 1n)) q += 1n;
  return neg ? -q : q;
}

/** floor(sqrt(v)) for v >= 0 (Newton, exact). */
function isqrt(v) {
  if (v < 0n) throw new Error('isqrt of a negative value');
  if (v < 2n) return v;
  let x = 1n << BigInt((bitlen(v) + 1) >> 1); // >= sqrt(v)
  for (;;) {
    const y = (x + v / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

// ---------------------------------------------------------------------------
// 80-bit codec
// ---------------------------------------------------------------------------

function enc80(sign, E, M) {
  if (sign !== 0n && sign !== 1n) throw new Error('enc80: bad sign');
  if (E < 0n || E > 0x7fffn) throw new Error(`enc80: bad exponent ${E}`);
  if (M < 0n || M > MASK64) throw new Error(`enc80: bad significand ${M}`);
  const hi = (sign << 15n) | E;
  return '0x' + hi.toString(16).padStart(4, '0') + M.toString(16).padStart(16, '0');
}

function dec80(text) {
  const s = String(text).trim().toLowerCase();
  const m = /^0x([0-9a-f]{20})$/.exec(s);
  if (!m) throw new Error(`not an 80-bit hex value: ${JSON.stringify(text)}`);
  const hi = BigInt('0x' + m[1].slice(0, 4));
  return { sign: (hi >> 15n) & 1n, E: hi & 0x7fffn, M: BigInt('0x' + m[1].slice(4)) };
}

/** "zero" | "finite" | "inf" | "nan" */
function kindOf(d) {
  if (d.E === E_INF) return d.M === TOP ? 'inf' : 'nan';
  if (d.M === 0n) return 'zero';
  return 'finite';
}

/**
 * Operand/result struct: { sign, M, p, hex, kind }.
 * For finite values the representation is normalised the way the format is:
 * M in [2^63, 2^64) with p = E-16446 for normals, M in [1, 2^63) with
 * p = -16445 for subnormals, M = 0 for zeros.  Non-finite operands keep the
 * raw E/M so a NaN payload can be propagated unchanged.
 */
function valFromParts(sign, M, p) {
  if (M === 0n) return { sign, M: 0n, p: P_SUB, hex: enc80(sign, 0n, 0n), kind: 'zero' };
  let hex;
  if (M < TOP) {
    if (p !== P_SUB) throw new Error(`valFromParts: subnormal with p=${p}`);
    hex = enc80(sign, 0n, M);
  } else {
    const E = p + 16446n;
    if (E < 1n || E > MAX_E) throw new Error(`valFromParts: exponent out of range (p=${p})`);
    hex = enc80(sign, E, M);
  }
  return { sign, M, p, hex, kind: 'finite' };
}

/** Decode a hex operand into the struct above (non-finite allowed). */
function valOfHex(text) {
  const d = dec80(text);
  const kind = kindOf(d);
  if (kind === 'finite' || kind === 'zero') {
    const p = d.E === 0n ? P_SUB : d.E - 16446n;
    return { sign: d.sign, M: d.M, p, hex: text.trim().toLowerCase(), kind };
  }
  return { sign: d.sign, M: d.M, p: 0n, hex: text.trim().toLowerCase(), kind, E: d.E };
}

/** Exact dyadic rational (must already be an 80-bit value). */
function valOfRat(v) {
  const neg = v.n < 0n;
  let num = neg ? -v.n : v.n;
  const dk = pow2Exponent(v.d);
  if (dk === null) throw new Error('valOfRat: non-dyadic rational');
  let p = -dk;
  if (num === 0n) return valFromParts(neg ? 1n : 0n, 0n, P_SUB);
  if (num >= 1n << 64n) {
    const extra = BigInt(bitlen(num) - 64);
    if ((num & ((1n << extra) - 1n)) !== 0n) {
      throw new Error('valOfRat: needs more than 64 significand bits');
    }
    num >>= extra;
    p += extra;
  }
  while (num < TOP && p > P_SUB) {
    num <<= 1n;
    p -= 1n;
  }
  if (num < TOP && p !== P_SUB) throw new Error('valOfRat: below the subnormal quantum');
  return valFromParts(neg ? 1n : 0n, num, p);
}

const R = (n, d) => ratOf(n, d);
const rPow2 = (k) => (k >= 0n ? ratOf(1n << k, 1n) : ratOf(1n, 1n << -k));

/** Compact "~2^k" magnitude label for notes (no floats). */
function magLabel(v) {
  if (v.kind !== 'finite') return v.kind;
  return '2^' + ((v.M >= TOP ? v.p + 63n : BigInt(bitlen(v.M) - 1) + P_SUB).toString());
}

// ---------------------------------------------------------------------------
// correct rounding to the 80-bit format (round-to-nearest-even)
// ---------------------------------------------------------------------------

/**
 * Round an exact rational to the 80-bit format (RNE).
 * Returns { hex, exact } where `exact` means the rational was representable.
 * Policy: normals round to a 64-bit significand (a carry bumps the exponent);
 * a value that rounds above the largest finite becomes infinity; subnormals
 * round to the 2^-16445 quantum (a carry into 2^63 gives the smallest normal);
 * an exact zero keeps the sign of the rational.
 */
function roundTo80Info(v) {
  const neg = v.n < 0n;
  const sign = neg ? 1n : 0n;
  const n = neg ? -v.n : v.n;
  const d = v.d;
  if (n === 0n) return { hex: enc80(sign, 0n, 0n), exact: true };

  const e = floorLog2(n, d);
  if (e >= MIN_NORMAL_E) {
    const sh = 63n - e;
    let N = n;
    let D = d;
    if (sh >= 0n) N <<= sh;
    else D <<= -sh;
    let q = N / D;
    const r = N % D;
    const exact = r === 0n;
    const twice = r * 2n;
    if (twice > D || (twice === D && (q & 1n) === 1n)) q += 1n;
    let ee = e;
    if (q === 1n << 64n) {
      q >>= 1n;
      ee += 1n;
    }
    const E = ee + E_BIAS;
    if (E > MAX_E) return { hex: enc80(sign, E_INF, TOP), exact: false, overflow: true };
    return { hex: enc80(sign, E, q), exact };
  }

  // subnormal: quantum 2^P_SUB
  const N = n << -P_SUB;
  const D = d;
  let q = N / D;
  const r = N % D;
  const exact = r === 0n;
  const twice = r * 2n;
  if (twice > D || (twice === D && (q & 1n) === 1n)) q += 1n;
  if (q === 0n) return { hex: enc80(sign, 0n, 0n), exact, underflow: !exact };
  if (q >= TOP) return { hex: enc80(sign, 1n, TOP), exact };
  return { hex: enc80(sign, 0n, q), exact };
}

function roundTo80(v) {
  return roundTo80Info(v).hex;
}

/**
 * Encode the exact dyadic sign*M*2^p (M >= 0), or report why it is not
 * representable: { range: 'overflow' | 'underflow' | 'inexact' }.
 * 'inexact' covers a value that lies inside the finite range but needs more
 * than 64 significand bits (a subnormal result finer than 2^-16445 quantum).
 */
function encExactDyadic(sign, M, p) {
  if (M === 0n) return { hex: enc80(sign, 0n, 0n) };
  const e = BigInt(bitlen(M) - 1) + p; // floor(log2 |value|)
  if (e > MAX_FIN_E) return { range: 'overflow' };
  if (e < P_SUB) return { range: 'underflow' };
  const q = e >= MIN_NORMAL_E ? e - 63n : P_SUB;
  let S;
  if (q <= p) {
    S = M << (p - q);
  } else {
    const sh = q - p;
    if ((M & ((1n << sh) - 1n)) !== 0n) return { range: 'inexact' };
    S = M >> sh;
  }
  if (S < TOP) {
    if (q !== P_SUB) return { range: 'inexact' };
    return { hex: enc80(sign, 0n, S) };
  }
  const E = q + 16446n;
  if (E < 1n) return { range: 'underflow' };
  if (E > MAX_E) return { range: 'overflow' };
  return { hex: enc80(sign, E, S) };
}

/**
 * Correctly rounded sqrt of the positive 80-bit value M*2^p.
 * Round-to-nearest-even to a 64-bit significand; `exact` is true when the
 * source is a perfect dyadic square.  An exact tie cannot happen for an 80-bit
 * source (see the header), so the midpoint branch below is unreachable for
 * this corpus; it is kept and handled as RNE anyway.
 */
function sqrtTo80(M, p) {
  if (M <= 0n) throw new Error('sqrtTo80: non-positive significand');
  const e = BigInt(bitlen(M) - 1) + p;
  const es = e >= 0n ? e / 2n : (e - 1n) / 2n; // floor(log2 sqrt(x))
  const qe = es - 63n; // quantum exponent of the result significand
  // t = x / 2^(2 qe) = N / D ; only ~2^130 either way, because qe tracks e/2
  const K = p - 2n * qe;
  let N;
  let D;
  if (K >= 0n) {
    N = M << K;
    D = 1n;
  } else {
    N = M;
    D = 1n << -K;
  }
  let s = isqrt(N * D) / D; // floor(sqrt(t)) or one below
  if (N >= (s + 1n) * (s + 1n) * D) s += 1n;
  const exact = N === s * s * D;
  let q = s;
  const lhs = 4n * N;
  const rhs = (4n * s * s + 4n * s + 1n) * D; // 4*(s+1/2)^2
  if (lhs > rhs) q = s + 1n;
  else if (lhs === rhs && (q & 1n) === 1n) q = s + 1n; // tie to even (unreachable)
  let ee = es;
  if (q === 1n << 64n) {
    q >>= 1n;
    ee += 1n;
  }
  const E = ee + E_BIAS;
  if (E > MAX_E) return { hex: enc80(0n, E_INF, TOP), exact: false, overflow: true };
  if (E < 1n) throw new Error('sqrtTo80: subnormal sqrt (impossible for 80-bit inputs)');
  return { hex: enc80(0n, E, q), exact };
}

// ---------------------------------------------------------------------------
// deterministic PRNG (splitmix64, BigInt) — same generator as x87-golden.mjs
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

function rngFor(tag) {
  return makeRng((PRNG_SEED ^ (BigInt(tag) * 0xbf58476d1ce4e5b9n)) & MASK64);
}

function rndValNormal(rng, pLo, pHi, neg) {
  return valFromParts(neg ? 1n : 0n, rndMant(rng), rndRange(rng, pLo, pHi));
}

function rndValSub(rng, neg) {
  return valFromParts(neg ? 1n : 0n, rndRange(rng, 1n, TOP - 1n), P_SUB);
}

function rndVal(rng, groups, neg) {
  const [lo, hi] = pickGroup(rng, groups);
  return rndValNormal(rng, lo, hi, neg);
}

// ---------------------------------------------------------------------------
// flag helpers
// ---------------------------------------------------------------------------

/** c0c1c2c3 from the effective quotient and the partial-reduction bit. */
function remFlags(qUsed, c2) {
  const bits = qUsed & 7n;
  const c0 = (bits & 1n) === 1n ? '1' : '0';
  const c1 = ((bits >> 2n) & 1n) === 1n ? '1' : '0';
  const c3 = ((bits >> 1n) & 1n) === 1n ? '1' : '0';
  return c0 + c1 + (c2 ? '1' : '0') + c3;
}

// ---------------------------------------------------------------------------
// the eight instructions
// ---------------------------------------------------------------------------

/** fsqrt: correctly rounded square root; x < 0 is masked #IA. */
function evalFsqrt(xv) {
  if (xv.kind === 'zero') return { out: xv.hex, flags: FLAGS_NONE, cls: 'zero (sign preserved)' };
  if (xv.kind === 'inf') {
    return { out: xv.sign === 1n ? NEG_INF : POS_INF, flags: FLAGS_NONE, cls: 'infinity' };
  }
  if (xv.kind === 'nan') return { out: xv.hex, flags: FLAGS_NONE, cls: 'NaN propagated' };
  if (xv.sign === 1n) {
    return {
      out: QNAN_INDEF,
      flags: FLAGS_INVALID,
      cls: 'invalid (#IA): real-indefinite QNaN, C0..C3=1',
      invalid: true,
    };
  }
  const r = sqrtTo80(xv.M, xv.p);
  return { out: r.hex, flags: FLAGS_NONE, cls: r.exact ? 'exact square root' : 'correctly rounded (RNE)' };
}

/** frndint: round to an integer under the current RC. */
function evalFrndint(xv, rc) {
  if (xv.kind !== 'finite' && xv.kind !== 'zero') {
    return { out: xv.hex, cls: `${xv.kind} propagated` };
  }
  if (xv.M === 0n) return { out: xv.hex, cls: 'zero (sign preserved)' };
  if (xv.p >= 0n) return { out: xv.hex, cls: 'already an integer: unchanged' };
  const sh = -xv.p;
  const ip = xv.M >> sh;
  const frac = xv.M - (ip << sh);
  let I = ip;
  if (frac !== 0n) {
    const half = 1n << (sh - 1n);
    if (rc === 'nearest') {
      if (frac > half || (frac === half && (ip & 1n) === 1n)) I = ip + 1n;
    } else if (rc === 'down') {
      if (xv.sign === 1n) I = ip + 1n;
    } else if (rc === 'up') {
      if (xv.sign === 0n) I = ip + 1n;
    }
  }
  if (I === 0n) return { out: enc80(xv.sign, 0n, 0n), cls: `${rc}: rounds to a signed zero` };
  const enc = encExactDyadic(xv.sign, I, 0n);
  if (!enc.hex) throw new Error('evalFrndint: integer out of range');
  return { out: enc.hex, cls: `${rc}: ${frac === 0n ? 'exact' : 'rounded up/down'} to an integer` };
}

/** fscale: ST(0)*2^trunc(ST(1)), exact; out of range -> C2=1, ST(0) unchanged. */
function evalFscale(yv, xv) {
  if (yv.kind === 'nan') return { out: yv.hex, flags: FLAGS_NONE, cls: 'ST(0) NaN propagated' };
  if (xv.kind === 'nan') return { out: xv.hex, flags: FLAGS_NONE, cls: 'ST(1) NaN propagated' };
  if (yv.kind === 'inf') return { out: yv.hex, flags: FLAGS_NONE, cls: 'infinity scaled (unchanged)' };
  if (xv.kind === 'inf') {
    return { out: yv.hex, flags: FLAGS_C2, cls: 'ST(1) infinite: out of range, C2=1, ST(0) unchanged' };
  }
  if (xv.M !== 0n) {
    const ax = BigInt(bitlen(xv.M) - 1) + xv.p; // floor(log2 |ST(1)|)
    if (ax >= 15n) {
      return { out: yv.hex, flags: FLAGS_C2, cls: '|ST(1)| >= 2^15: C2=1, ST(0) unchanged' };
    }
  }
  const k = xv.p >= 0n ? xv.M << xv.p : xv.M >> -xv.p;
  const kk = xv.sign === 1n ? -k : k;
  const enc = encExactDyadic(yv.sign, yv.M, yv.p + kk);
  if (!enc.hex) {
    return {
      out: yv.hex,
      flags: FLAGS_C2,
      cls: `result out of range (${enc.range}): C2=1, ST(0) unchanged`,
    };
  }
  return { out: enc.hex, flags: FLAGS_NONE, cls: `exact: ST(0) * 2^${kk.toString()}` };
}

/** fprem ('trunc') / fprem1 ('near'): exact remainder, one partial step if huge. */
function evalRem(yv, xv, mode) {
  const bad =
    xv.kind === 'zero' || xv.kind === 'nan' || xv.kind === 'inf' || yv.kind === 'nan' || yv.kind === 'inf';
  if (bad) {
    const why =
      xv.kind === 'zero' ? 'zero divisor' : xv.kind === 'inf' || yv.kind === 'inf' ? 'infinite operand' : 'NaN operand';
    return { out: QNAN_INDEF, flags: FLAGS_INVALID, cls: `invalid (#IA, ${why}): real-indefinite QNaN, C0..C3=1`, invalid: true };
  }
  if (yv.kind === 'zero') return { out: yv.hex, flags: FLAGS_NONE, cls: 'zero dividend: signed zero, C2=0', q: 0n };

  // |y/x| = (My/Mx) * 2^(py-px) as an exact integer quotient of A/B
  const d = yv.p - xv.p;
  const A = d >= 0n ? yv.M << d : yv.M;
  const B = d >= 0n ? xv.M : xv.M << -d;
  const qmag = mode === 'trunc' ? A / B : roundHalfEvenRat(A, B);
  let qUsedMag = qmag;
  let c2 = false;
  if (qmag >= 1n << 64n) {
    const k = BigInt(bitlen(qmag) - 64);
    qUsedMag = (qmag >> k) << k;
    c2 = true;
  }
  const Q = (yv.sign ^ xv.sign) === 1n ? -qUsedMag : qUsedMag;

  // r = y - x*Q, exactly, at the coarser of the two quanta
  const pm = yv.p < xv.p ? yv.p : xv.p;
  const ynum = (yv.sign === 1n ? -yv.M : yv.M) << (yv.p - pm);
  const xnum = (xv.sign === 1n ? -xv.M : xv.M) << (xv.p - pm);
  const rnum = ynum - xnum * Q;
  const rrat = pm >= 0n ? ratOf(rnum << pm, 1n) : ratOf(rnum, 1n << -pm);
  const flags = remFlags(Q, c2);

  if (rnum === 0n) {
    return {
      out: enc80(yv.sign, 0n, 0n),
      flags,
      cls: `zero remainder (sign of the dividend), C2=${c2 ? 1 : 0}`,
      q: Q,
      c2,
    };
  }
  const r = roundTo80Info(rrat);
  if (!c2 && !r.exact) throw new Error('evalRem: complete remainder was not exact');
  const tail = c2
    ? 'partial reduction (C2=1): 64 most significant quotient bits, remainder RNE-rounded'
    : 'complete in one pass (C2=0): remainder exact';
  return { out: r.hex, flags, cls: tail, q: Q, c2 };
}

/** fxtract: [exponent, significand]; a zero gives -infinity and a signed zero. */
function evalFxtract(xv) {
  if (xv.kind === 'zero') {
    return { out: [NEG_INF, xv.hex], cls: 'zero: exponent -infinity, significand is the signed zero' };
  }
  if (xv.kind === 'inf') return { out: [xv.hex, xv.hex], cls: 'infinity' };
  if (xv.kind === 'nan') return { out: [xv.hex, xv.hex], cls: 'NaN propagated' };
  const e = BigInt(bitlen(xv.M) - 1) + xv.p; // floor(log2 |x|)
  const sig = encExactDyadic(xv.sign, xv.M, xv.p - e);
  const expAbs = e < 0n ? -e : e;
  const exp = encExactDyadic(e < 0n ? 1n : 0n, expAbs, 0n);
  if (!sig.hex || !exp.hex) throw new Error('evalFxtract: decomposition not representable');
  return { out: [exp.hex, sig.hex], cls: `exponent ${e.toString()}, significand in [1,2)` };
}

/** fdecstp / fincstp: the TOP transition only. */
function stackAfter(op, top) {
  if (!Number.isInteger(top) || top < 0 || top > 7) throw new Error(`bad TOP ${top}`);
  return op === 'fdecstp' ? (top + 7) % 8 : (top + 1) % 8;
}

// ---------------------------------------------------------------------------
// input pools: explicit hard cases first, then a seeded random fill
// ---------------------------------------------------------------------------

const POS0 = () => valFromParts(0n, 0n, P_SUB);
const NEG0 = () => valFromParts(1n, 0n, P_SUB);
const FI = (hex) => valOfHex(hex);

/** Build a NaN operand with a chosen payload/sign. */
function nanVal(sign, payload) {
  return { sign, M: payload, p: 0n, hex: enc80(sign, E_INF, payload), kind: 'nan', E: E_INF };
}
const QNAN_A = () => nanVal(0n, 0xc000000000000000n);
const QNAN_B = () => nanVal(1n, 0xc000000000012345n);

// ---- fsqrt -----------------------------------------------------------------

/** x = round80(((2s+1) * 2^(qe-1))^2): sqrt(x) sits within ~1 part in 2^64 of
 *  an exact rounding midpoint, which is as close to a tie as an 80-bit source
 *  can get (a real tie is impossible: see the header). */
function nearTieSqrtInput(s, qe) {
  const t = 2n * s + 1n;
  const sq = t * t; // value = sq * 2^(2*qe-2)
  const p = 2n * qe - 2n;
  const hex = roundTo80(p >= 0n ? ratOf(sq << p, 1n) : ratOf(sq, 1n << -p));
  return FI(hex);
}

function fsqrtHard() {
  const out = [];
  const add = (v, note) => out.push({ ins: [v], note });
  const maxFin = ratOf(((1n << 64n) - 1n) << 16320n, 1n);
  const maxSub = R((1n << 63n) - 1n, 1n << 16445n);
  add(POS0(), 'x=+0');
  add(NEG0(), 'x=-0 (sqrt(-0) = -0, no exception)');
  add(valOfRat(R(1n, 1n)), 'x=1 (exact)');
  add(valOfRat(R(2n, 1n)), 'x=2 (irrational sqrt)');
  add(valOfRat(R(4n, 1n)), 'x=4 (exact 2)');
  add(valOfRat(R(9n, 1n)), 'x=9 (exact 3)');
  add(valOfRat(R(16n, 1n)), 'x=16 (exact 4)');
  add(valOfRat(rPow2(100n)), 'x=2^100 (exact 2^50)');
  add(valOfRat(rPow2(-100n)), 'x=2^-100 (exact 2^-50)');
  add(valOfRat(rPow2(164n)), 'x=2^164 (exact 2^82)');
  add(valOfRat(rPow2(-164n)), 'x=2^-164 (exact 2^-82)');
  add(valOfRat(R(1n, 4n)), 'x=0.25 (exact 0.5)');
  add(valOfRat(R(1n, 16n)), 'x=1/16 (exact 0.25)');
  add(valOfRat(R(1n, 2n)), 'x=0.5');
  add(valOfRat(R(3n, 1n)), 'x=3');
  add(valOfRat(R(5n, 4n)), 'x=1.25');
  add(valOfRat(R((1n << 63n) + 1n, 1n << 63n)), 'x=1+2^-63 (next value above 1)');
  add(valOfRat(R((1n << 64n) - 1n, 1n << 64n)), 'x=1-2^-64 (largest below 1)');
  add(valOfRat(R((3n << 62n) - 1n, 1n << 62n)), 'x=3-2^-62 (just below 3)');
  add(valOfRat(maxFin), 'x=max finite (sqrt ~ 2^8192)');
  add(valOfRat(rPow2(16383n)), 'x=2^16383 (largest power of two)');
  add(valOfRat(rPow2(-16382n)), 'x=2^-16382 (min normal, exact 2^-8191)');
  add(valOfRat(maxSub), 'x=max subnormal');
  add(valOfRat(rPow2(-16445n)), 'x=2^-16445 (min subnormal)');
  add(valOfRat(R(3n, 1n << 16445n)), 'x=3*2^-16445 (min subnormal x3)');
  add(valOfRat(rPow2(-16383n)), 'x=2^-16383 (subnormal power of two)');
  // near-midpoint rounding cases: sqrt(x) sits ~2^-65 relative from a rounding
  // midpoint, the closest an 80-bit source can get (a true tie is impossible)
  for (const [s, qe, tag] of [
    [0xdeadbeefcafebaben | 1n, -63n, 'sqrt near 2^0'],
    [0xfedcba9876543211n, 10n, 'sqrt near 2^10'],
    [0xaaaaaaaaaaaaaaaabn, 1000n, 'sqrt near 2^1000'],
    [0x8000000000000001n, -2000n, 'sqrt near 2^-2000'],
    [0xfffffffffffffff1n, 8000n, 'sqrt near 2^8000'],
    [0x9249249249249249n, -8000n, 'sqrt near 2^-8000'],
  ]) {
    add(nearTieSqrtInput(s, qe), `near-midpoint: x=round80(((2s+1)*2^(${qe}-1))^2) (${tag})`);
  }
  // negatives: masked #IA
  add(valOfRat(R(-1n, 1n)), 'x=-1 (invalid)');
  add(valOfRat(R(-2n, 1n)), 'x=-2 (invalid)');
  add(valOfRat(R(-1n, 2n)), 'x=-0.5 (invalid)');
  add(valOfRat(R(-4n, 1n)), 'x=-4 (invalid, sqrt(4) itself is exact)');
  add(valOfRat(R(-1n, 4n)), 'x=-0.25 (invalid)');
  add(valOfRat(R(-(1n << 64n) + 1n, 1n << 64n)), 'x=-(1-2^-64) (invalid, smallest magnitude below 1)');
  add(valOfRat(rNeg(maxFin)), 'x=-max finite (invalid)');
  add(valOfRat(rNeg(rPow2(16383n))), 'x=-2^16383 (invalid)');
  add(valOfRat(rNeg(rPow2(-16445n))), 'x=-2^-16445 (invalid, smallest magnitude)');
  add(valOfRat(rNeg(maxSub)), 'x=-max subnormal (invalid)');
  return out;
}

function fsqrtPool(n) {
  const rng = rngFor(1);
  const cases = fsqrtHard().slice();
  const groups = [
    [-16445n, -16000n, 8],
    [-16000n, -1000n, 14],
    [-1000n, -65n, 14],
    [-64n, 64n, 30],
    [64n, 1000n, 14],
    [1000n, 16000n, 12],
    [16000n, 16320n, 8],
  ];
  const want = Math.max(n + 80, 160);
  for (let i = 0; i < want; i++) {
    const neg = rndInt(rng, 3n) === 0n;
    const v = (rng() % 12n) === 0n ? rndValSub(rng, neg) : rndVal(rng, groups, neg);
    cases.push({ ins: [v], note: `random x=${neg ? '-' : ''}${magLabel(v)}` });
  }
  return cases;
}

// ---- frndint ---------------------------------------------------------------

function frndintHard() {
  const out = [];
  const add = (v, note) => out.push({ ins: [v], note });
  const maxFin = ratOf(((1n << 64n) - 1n) << 16320n, 1n);
  const maxSub = R((1n << 63n) - 1n, 1n << 16445n);
  const half62 = R((1n << 63n) + 1n, 2n); // 2^62 + 0.5, a tie at a huge magnitude
  const half62b = R((1n << 63n) + 3n, 2n); // 2^62 + 1.5
  add(POS0(), 'x=+0');
  add(NEG0(), 'x=-0 (stays -0)');
  add(valOfRat(R(1n, 2n)), 'x=0.5 (nearest tie -> 0)');
  add(valOfRat(R(-1n, 2n)), 'x=-0.5 (nearest tie -> -0)');
  add(valOfRat(R(3n, 2n)), 'x=1.5 (nearest tie -> 2)');
  add(valOfRat(R(-3n, 2n)), 'x=-1.5 (nearest tie -> -2)');
  add(valOfRat(R(5n, 2n)), 'x=2.5 (nearest tie -> 2)');
  add(valOfRat(R(-5n, 2n)), 'x=-2.5 (nearest tie -> -2)');
  add(valOfRat(R(7n, 2n)), 'x=3.5 (nearest tie -> 4)');
  add(valOfRat(R(-7n, 2n)), 'x=-3.5 (nearest tie -> -4)');
  add(valOfRat(R(1n, 4n)), 'x=0.25');
  add(valOfRat(R(-1n, 4n)), 'x=-0.25');
  add(valOfRat(R(3n, 4n)), 'x=0.75');
  add(valOfRat(R(-3n, 4n)), 'x=-0.75');
  add(valOfRat(R(5n, 4n)), 'x=1.25');
  add(valOfRat(R(-5n, 4n)), 'x=-1.25');
  add(valOfRat(R(11n, 8n)), 'x=1.375');
  add(valOfRat(R(-11n, 8n)), 'x=-1.375');
  add(valOfRat(R(15n, 4n)), 'x=3.75');
  add(valOfRat(R(-15n, 4n)), 'x=-3.75');
  add(valOfRat(R(29n, 8n)), 'x=3.625');
  add(valOfRat(R(-29n, 8n)), 'x=-3.625');
  add(valOfRat(R((1n << 63n) + 1n, 1n << 63n)), 'x=1+2^-63 (just above an integer)');
  add(valOfRat(R((1n << 64n) - 1n, 1n << 64n)), 'x=1-2^-64 (just below an integer)');
  add(valOfRat(R(-(1n << 63n) - 1n, 1n << 63n)), 'x=-(1+2^-63)');
  add(valOfRat(R(-(1n << 64n) + 1n, 1n << 64n)), 'x=-(1-2^-64)');
  add(valOfRat(half62), 'x=2^62+0.5 (nearest tie at a huge magnitude)');
  add(valOfRat(rNeg(half62)), 'x=-(2^62+0.5) (nearest tie, negative)');
  add(valOfRat(half62b), 'x=2^62+1.5 (tie -> even significand)');
  add(valOfRat(rNeg(half62b)), 'x=-(2^62+1.5) (tie -> even significand)');
  add(valOfRat(R(3n, 1n)), 'x=3 (already an integer)');
  add(valOfRat(R(-3n, 1n)), 'x=-3 (already an integer)');
  add(valOfRat(rPow2(63n)), 'x=2^63 (already an integer, huge)');
  add(valOfRat(rNeg(rPow2(63n))), 'x=-2^63');
  add(valOfRat(rPow2(100n)), 'x=2^100 (already an integer)');
  add(valOfRat(rNeg(rPow2(100n))), 'x=-2^100');
  add(valOfRat(maxFin), 'x=max finite (already an integer)');
  add(valOfRat(rNeg(maxFin)), 'x=-max finite (already an integer)');
  add(valOfRat(rPow2(-16382n)), 'x=2^-16382 (min normal)');
  add(valOfRat(rPow2(-16445n)), 'x=2^-16445 (min subnormal)');
  add(valOfRat(rNeg(rPow2(-16445n))), 'x=-2^-16445 (min subnormal, negative)');
  add(valOfRat(maxSub), 'x=max subnormal');
  add(valOfRat(rNeg(maxSub)), 'x=-max subnormal');
  add(valOfRat(R(1n, 1024n)), 'x=2^-10');
  add(valOfRat(R(-1n, 1024n)), 'x=-2^-10');
  add(valOfRat(R(1023n, 1024n)), 'x=1-2^-10');
  add(valOfRat(R(-1023n, 1024n)), 'x=-(1-2^-10)');
  add(valOfRat(R(1025n, 1024n)), 'x=1+2^-10');
  add(valOfRat(R(-1025n, 1024n)), 'x=-(1+2^-10)');
  return out;
}

function frndintPool(n) {
  const rng = rngFor(2);
  const cases = frndintHard().slice();
  const groups = [
    [-16445n, -16000n, 8],
    [-16000n, -1000n, 12],
    [-1000n, -80n, 22],
    [-80n, -1n, 24],
    [-1n, 63n, 26],
    [63n, 16320n, 8],
  ];
  const want = Math.max(n + 80, 160);
  for (let i = 0; i < want; i++) {
    const neg = (rng() & 1n) === 1n;
    const v = (rng() % 12n) === 0n ? rndValSub(rng, neg) : rndVal(rng, groups, neg);
    cases.push({ ins: [v], note: `random x=${neg ? '-' : ''}${magLabel(v)}` });
  }
  return cases;
}

// ---- fscale ----------------------------------------------------------------

function fscaleHard() {
  const out = [];
  const add = (y, x, note) => out.push({ ins: [y, x], note });
  const one = valOfRat(R(1n, 1n));
  const m1 = valOfRat(R(-1n, 1n));
  const three = valOfRat(R(3n, 1n));
  const m3 = valOfRat(R(-3n, 1n));
  const maxf = valOfRat(ratOf(((1n << 64n) - 1n) << 16320n, 1n));
  const minsub = valOfRat(rPow2(-16445n));
  const minnor = valOfRat(rPow2(-16382n));

  // zeros in either operand
  add(POS0(), three, 'y=+0 x=3 (result +0)');
  add(NEG0(), three, 'y=-0 x=3 (result -0)');
  add(POS0(), m3, 'y=+0 x=-3 (result +0)');
  add(NEG0(), m3, 'y=-0 x=-3 (result -0)');
  add(one, POS0(), 'y=1 x=+0 (2^0 = 1)');
  add(one, NEG0(), 'y=1 x=-0 (trunc(-0) = 0)');
  add(m1, POS0(), 'y=-1 x=+0');
  add(m1, NEG0(), 'y=-1 x=-0');
  // small exact scalings
  add(one, one, 'y=1 x=1');
  add(one, m1, 'y=1 x=-1');
  add(one, three, 'y=1 x=3');
  add(one, m3, 'y=1 x=-3');
  add(three, valOfRat(R(2n, 1n)), 'y=3 x=2');
  add(three, valOfRat(R(-2n, 1n)), 'y=3 x=-2');
  add(one, valOfRat(R(15n, 1n)), 'y=1 x=15');
  add(one, valOfRat(R(14n, 1n)), 'y=1 x=14');
  add(one, valOfRat(R(1024n, 1n)), 'y=1 x=1024');
  add(one, valOfRat(R(-1024n, 1n)), 'y=1 x=-1024');
  // non-integral ST(1): truncation of the exponent
  add(three, valOfRat(R(1n, 2n)), 'y=3 x=0.5 (trunc -> 0)');
  add(three, valOfRat(R(-1n, 2n)), 'y=3 x=-0.5 (trunc -> 0)');
  add(three, valOfRat(R(3n, 2n)), 'y=3 x=1.5 (trunc -> 1)');
  add(three, valOfRat(R(-3n, 2n)), 'y=3 x=-1.5 (trunc -> -1)');
  add(three, valOfRat(R(5n, 2n)), 'y=3 x=2.5 (trunc -> 2)');
  add(three, valOfRat(R(-5n, 2n)), 'y=3 x=-2.5 (trunc -> -2)');
  add(valOfRat(R(-7n, 4n)), valOfRat(R(29n, 8n)), 'y=-1.75 x=3.625 (trunc -> 3)');
  add(valOfRat(R(7n, 4n)), valOfRat(R(-29n, 8n)), 'y=1.75 x=-3.625 (trunc -> -3)');
  add(valOfRat(R((1n << 63n) + 1n, 1n << 63n)), valOfRat(R(1n, 2n)),
    'y=1+2^-63 x=0.5 (x truncates to 0)');
  // range edges
  add(one, valOfRat(R(16383n, 1n)), 'y=1 x=16383 (largest exact power of two)');
  add(one, valOfRat(R(16382n, 1n)), 'y=1 x=16382');
  add(one, valOfRat(R(-16382n, 1n)), 'y=1 x=-16382 (min normal)');
  add(one, valOfRat(R(-16383n, 1n)), 'y=1 x=-16383 (subnormal result)');
  add(one, valOfRat(R(-16445n, 1n)), 'y=1 x=-16445 (min subnormal result)');
  add(one, valOfRat(R(-16446n, 1n)), 'y=1 x=-16446 (below the quantum -> C2)');
  add(one, valOfRat(R(16384n, 1n)), 'y=1 x=16384 (overflow -> C2)');
  add(one, valOfRat(R(32767n, 1n)), 'y=1 x=32767 (overflow -> C2)');
  add(one, valOfRat(R(-32767n, 1n)), 'y=1 x=-32767 (underflow -> C2)');
  add(one, valOfRat(R(32768n, 1n)), 'y=1 x=32768 (|x| >= 2^15 -> C2)');
  add(one, valOfRat(R(-32768n, 1n)), 'y=1 x=-32768 (|x| >= 2^15 -> C2)');
  add(one, valOfRat(rPow2(16383n)), 'y=1 x=2^16383 (huge -> C2)');
  add(one, valOfRat(rNeg(rPow2(16383n))), 'y=1 x=-2^16383 (huge negative -> C2)');
  add(one, minsub, 'y=1 x=2^-16445 (trunc -> 0, exact)');
  add(maxf, POS0(), 'y=max finite x=0');
  add(maxf, one, 'y=max finite x=1 (overflow -> C2)');
  add(maxf, m1, 'y=max finite x=-1');
  add(maxf, valOfRat(R(-100n, 1n)), 'y=max finite x=-100');
  add(maxf, minnor, 'y=max finite x=min normal (result overflows -> C2)');
  add(minsub, POS0(), 'y=min subnormal x=0');
  add(minsub, one, 'y=min subnormal x=1 (exact 2^-16444)');
  add(minsub, m1, 'y=min subnormal x=-1 (needs half a quantum -> C2)');
  add(minsub, valOfRat(R(16383n, 1n)), 'y=min subnormal x=16383 (subnormal result)');
  add(minnor, m1, 'y=min normal x=-1 (subnormal result)');
  add(minnor, valOfRat(R(-2n, 1n)), 'y=min normal x=-2 (below the quantum -> C2)');
  add(three, valOfRat(R(16370n, 1n)), 'y=3 x=16370 (normal result)');
  add(valOfRat(R(3n, 1n)), valOfRat(R(-16420n, 1n)), 'y=3 x=-16420 (subnormal result)');
  // NaN / infinity propagation
  add(QNAN_A(), three, 'y=QNaN x=3 (ST(0) NaN propagates)');
  add(QNAN_B(), one, 'y=QNaN(negative payload) x=1 (NaN propagates unchanged)');
  add(one, QNAN_A(), 'y=1 x=QNaN (ST(1) NaN propagates)');
  add(three, QNAN_B(), 'y=3 x=QNaN (ST(1) NaN propagates)');
  add(FI(POS_INF), three, 'y=+inf x=3 (stays +inf)');
  add(FI(NEG_INF), three, 'y=-inf x=3 (stays -inf)');
  add(FI(POS_INF), valOfRat(R(-100n, 1n)), 'y=+inf x=-100');
  add(one, FI(POS_INF), 'y=1 x=+inf (out of range -> C2)');
  add(one, FI(NEG_INF), 'y=1 x=-inf (out of range -> C2)');
  add(QNAN_A(), FI(POS_INF), 'y=QNaN x=+inf (NaN wins)');
  add(FI(POS_INF), QNAN_A(), 'y=+inf x=QNaN (NaN wins)');
  return out;
}

function fscalePool(n) {
  const rng = rngFor(3);
  const cases = fscaleHard().slice();
  const yGroups = [
    [-16445n, -16000n, 10],
    [-16000n, -1000n, 12],
    [-1000n, -1n, 14],
    [-1n, 63n, 20],
    [63n, 1000n, 14],
    [1000n, 16000n, 12],
    [16000n, 16320n, 8],
  ];
  const smallKs = [-40n, -31n, -17n, -8n, -3n, -1n, 0n, 1n, 2n, 5n, 9n, 17n, 31n, 40n, 64n, 200n];
  const want = Math.max(n + 80, 160);
  for (let i = 0; i < want; i++) {
    const negY = (rng() & 1n) === 1n;
    const y = (rng() % 14n) === 0n ? rndValSub(rng, negY) : rndVal(rng, yGroups, negY);
    const mode = Number(rng() % 100n);
    let x;
    let tag;
    if (mode < 70) {
      const k = smallKs[Number(rng() % BigInt(smallKs.length))];
      x = valOfRat(R(k, 1n));
      tag = `x=${k}`;
    } else if (mode < 85) {
      // non-integral scale factor in (-4,4)
      const num = rndRange(rng, -31n, 31n);
      x = valOfRat(R(num, 8n));
      tag = `x=${num}/8 (truncated)`;
    } else {
      const k = rndRange(rng, -16445n, 16383n);
      x = valOfRat(rPow2(k));
      tag = `x=2^${k}`;
    }
    cases.push({ ins: [y, x], note: `random y=${negY ? '-' : ''}${magLabel(y)} ${tag}` });
  }
  return cases;
}

// ---- fprem / fprem1 (one shared pool so the two models are comparable) -----

function remHard() {
  const out = [];
  const add = (y, x, note) => out.push({ ins: [y, x], note });
  const r = (n, d) => valOfRat(R(n, d));
  const pow = (k) => valOfRat(rPow2(k));
  const maxf = valOfRat(ratOf(((1n << 64n) - 1n) << 16320n, 1n));
  const minsub = pow(-16445n);

  // zeros and invalid divisors
  add(POS0(), r(1n, 1n), 'y=+0 x=1');
  add(NEG0(), r(1n, 1n), 'y=-0 x=1 (sign of the dividend preserved)');
  add(POS0(), r(7n, 1n), 'y=+0 x=7');
  add(NEG0(), r(-7n, 1n), 'y=-0 x=-7');
  add(POS0(), POS0(), 'y=0 x=0 (invalid)');
  add(r(1n, 1n), POS0(), 'y=1 x=+0 (zero divisor, invalid)');
  add(r(-1n, 1n), NEG0(), 'y=-1 x=-0 (zero divisor, invalid)');
  add(NEG0(), POS0(), 'y=-0 x=0 (invalid)');
  // |y| < |x|
  add(r(1n, 1n), r(7n, 1n), 'y=1 x=7 (|y|<|x|)');
  add(r(1n, 1n), r(2n, 1n), 'y=1 x=2 (|x| = 2|y|, quotient tie)');
  add(r(1n, 1n), r(4n, 1n), 'y=1 x=4 (|y| = |x|/4)');
  add(r(3n, 1n), r(7n, 1n), 'y=3 x=7');
  add(r(-1n, 1n), r(7n, 1n), 'y=-1 x=7');
  add(r(1n, 1n), r(-7n, 1n), 'y=1 x=-7');
  add(r(-3n, 1n), r(7n, 1n), 'y=-3 x=7');
  add(r(3n, 1n), r(-7n, 1n), 'y=3 x=-7');
  add(minsub, r(1n, 1n), 'y=2^-16445 x=1 (subnormal dividend)');
  add(r(1n, 1n), maxf, 'y=1 x=max finite');
  add(r(-1n, 1n), maxf, 'y=-1 x=max finite');
  // |y| = |x| and small exact multiples
  add(r(7n, 1n), r(7n, 1n), 'y=7 x=7 (exact zero remainder)');
  add(r(-7n, 1n), r(7n, 1n), 'y=-7 x=7 (zero remainder, sign of the dividend)');
  add(r(7n, 1n), r(-7n, 1n), 'y=7 x=-7');
  add(r(-7n, 1n), r(-7n, 1n), 'y=-7 x=-7');
  add(r(1n, 1n), r(1n, 2n), 'y=1 x=0.5 (quotient 2, exact zero)');
  add(r(5n, 4n), r(1n, 4n), 'y=1.25 x=0.25 (exact multiple)');
  // quotient ties: the two instructions must differ here
  add(r(3n, 1n), r(2n, 1n), 'y=3 x=2 (quotient 1.5: trunc 1 vs nearest-even 2)');
  add(r(-3n, 1n), r(2n, 1n), 'y=-3 x=2 (quotient -1.5)');
  add(r(3n, 1n), r(-2n, 1n), 'y=3 x=-2 (quotient -1.5)');
  add(r(-3n, 1n), r(-2n, 1n), 'y=-3 x=-2 (quotient 1.5)');
  add(r(5n, 2n), r(1n, 1n), 'y=2.5 x=1 (quotient tie -> even)');
  add(r(-5n, 2n), r(1n, 1n), 'y=-2.5 x=1 (quotient tie -> even)');
  add(r(7n, 2n), r(1n, 1n), 'y=3.5 x=1 (quotient 3.5 -> nearest-even 4)');
  add(r(-7n, 2n), r(1n, 1n), 'y=-3.5 x=1');
  add(r(5n, 4n), r(1n, 2n), 'y=1.25 x=0.5 (quotient 2.5)');
  add(r(3n, 1n), r(4n, 1n), 'y=3 x=4 (quotient 0.75)');
  add(r(9n, 1n), r(4n, 1n), 'y=9 x=4 (quotient 2.25)');
  add(r(3n, 4n), r(1n, 4n), 'y=0.75 x=0.25 (exact multiple)');
  add(r(-9n, 2n), r(3n, 2n), 'y=-4.5 x=1.5 (exact multiple)');
  add(r(9n, 2n), r(-3n, 2n), 'y=4.5 x=-1.5 (quotient -3)');
  // just off an integer quotient
  add(r((1n << 63n) + 1n, 1n << 63n), r(1n, 1n), 'y=1+2^-63 x=1 (quotient just above 1)');
  add(r(1n, 1n), r((1n << 63n) + 1n, 1n << 63n), 'y=1 x=1+2^-63 (quotient just below 1: trunc 0 vs nearest 1)');
  add(r((1n << 64n) - 1n, 1n << 64n), r(1n, 1n), 'y=1-2^-64 x=1 (quotient just below 1: trunc 0 vs nearest 1)');
  add(r(1n, 1n), r((1n << 64n) - 1n, 1n << 64n), 'y=1 x=1-2^-64 (quotient just above 1)');
  // C2 boundary around 2^64
  add(r((1n << 64n) - 1n, 1n), r(1n, 1n), 'y=2^64-1 x=1 (|Q| = 2^64-1, still complete)');
  add(r((1n << 64n) - 1n, 1n), r(3n, 1n), 'y=2^64-1 x=3 (|Q| = 2^63, complete, remainder 1)');
  add(r(1n << 64n, 1n), r(1n, 1n), 'y=2^64 x=1 (|Q| = 2^64 -> partial, C2=1)');
  add(r(1n, 1n), pow(-64n), 'y=1 x=2^-64 (|Q| = 2^64 -> partial, C2=1)');
  add(r(1n, 1n), pow(-65n), 'y=1 x=2^-65 (partial, every quotient bit kept)');
  // huge quotients: partial reduction with a non-zero remainder
  add(r(3n, 1n), pow(-100n), 'y=3 x=2^-100 (partial, exact partial remainder)');
  add(r(1n, 1n), r(3n, 1n << 163n), 'y=1 x=3*2^-163 (partial, low quotient bits lost)');
  add(r(7n, 1n), r(3n, 1n << 200n), 'y=7 x=3*2^-200');
  add(r(5n, 8n), r(3n, 1n << 300n), 'y=5/8 x=3*2^-300');
  add(maxf, r(1n, 1n), 'y=max finite x=1 (quotient ~ 2^16384, partial)');
  add(maxf, minsub, 'y=max finite x=2^-16445 (largest quotient)');
  add(r(-1n, 1n), minsub, 'y=-1 x=2^-16445 (largest negative quotient)');
  add(maxf, r(-1n, 1n), 'y=max finite x=-1 (partial, negative)');
  add(r(1n, 1n), pow(16383n), 'y=1 x=2^16383 (|y|<|x|)');
  add(pow(16383n), r(3n, 1n), 'y=2^16383 x=3 (partial)');
  add(pow(16383n), pow(-16445n), 'y=2^16383 x=2^-16445 (largest quotient)');
  add(maxf, r(3n, 1n), 'y=max finite x=3 (partial)');
  return out;
}

/** The shared (y, x) pool for fprem and fprem1, so the rows line up. */
function remPairs(n) {
  const key = (c) => c.ins.map((v) => v.hex).join('|');
  const cases = dedupeCases(remHard(), key);
  const rng = rngFor(4);
  const yGroups = [
    [-16445n, -16000n, 8],
    [-16000n, -1000n, 10],
    [-1000n, -64n, 12],
    [-64n, 64n, 20],
    [64n, 500n, 12],
    [500n, 16000n, 10],
    [16000n, 16320n, 8],
  ];
  const want = Math.max(n + 80, 160);
  for (let i = 0; i < want; i++) {
    const negY = (rng() & 1n) === 1n;
    const negX = (rng() & 1n) === 1n;
    const y = (rng() % 10n) === 0n ? rndValSub(rng, negY) : rndVal(rng, yGroups, negY);
    const mode = Number(rng() % 100n);
    let x;
    if (mode < 55) {
      // similar magnitude: the reduction completes in one pass
      const py = y.M >= TOP ? y.p : P_SUB;
      const sh = rndRange(rng, -2n, 2n);
      const px = py + sh < P_SUB ? P_SUB : py + sh;
      x = px === P_SUB ? rndValSub(rng, negX) : valFromParts(negX ? 1n : 0n, rndMant(rng), px);
    } else if (mode < 80) {
      x = rndVal(rng, yGroups, negX);
    } else {
      // wide exponent gap: forces the partial (C2 = 1) path
      const px = P_SUB + rndRange(rng, 0n, 200n);
      x = px === P_SUB ? rndValSub(rng, negX) : valFromParts(negX ? 1n : 0n, rndMant(rng), px);
    }
    cases.push({
      ins: [y, x],
      note: `random y=${negY ? '-' : ''}${magLabel(y)} x=${negX ? '-' : ''}${magLabel(x)}`,
    });
  }
  return cases;
}

// ---- fxtract ---------------------------------------------------------------

function fxtractHard() {
  const out = [];
  const add = (v, note) => out.push({ ins: [v], note });
  const maxFin = ratOf(((1n << 64n) - 1n) << 16320n, 1n);
  const maxSub = R((1n << 63n) - 1n, 1n << 16445n);
  add(POS0(), 'x=+0 (exponent -infinity, significand +0)');
  add(NEG0(), 'x=-0 (exponent -infinity, significand -0)');
  for (const [rr, note] of [
    [R(1n, 1n), 'x=1 (exponent 0, significand 1)'],
    [R(-1n, 1n), 'x=-1 (exponent 0, significand -1)'],
    [R(2n, 1n), 'x=2 (exponent 1)'],
    [R(-2n, 1n), 'x=-2 (exponent 1)'],
    [R(3n, 1n), 'x=3 (significand 1.5)'],
    [R(-3n, 1n), 'x=-3 (significand -1.5)'],
    [R(1n, 2n), 'x=0.5 (exponent -1)'],
    [R(-1n, 2n), 'x=-0.5 (exponent -1)'],
    [R(8n, 1n), 'x=8 (exponent 3)'],
    [R(-8n, 1n), 'x=-8 (exponent 3)'],
    [rPow2(63n), 'x=2^63 (exponent 63)'],
    [rNeg(rPow2(63n)), 'x=-2^63 (exponent 63)'],
    [rPow2(1024n), 'x=2^1024 (exponent 1024)'],
    [rNeg(rPow2(1024n)), 'x=-2^1024'],
    [rPow2(-16382n), 'x=2^-16382 (min normal, exponent -16382)'],
    [rNeg(rPow2(-16382n)), 'x=-2^-16382 (min normal)'],
    [rPow2(-16445n), 'x=2^-16445 (min subnormal, exponent -16445)'],
    [rNeg(rPow2(-16445n)), 'x=-2^-16445 (min subnormal)'],
    [maxSub, 'x=max subnormal'],
    [rNeg(maxSub), 'x=-max subnormal'],
    [maxFin, 'x=max finite (exponent 16383)'],
    [rNeg(maxFin), 'x=-max finite'],
    [rPow2(16383n), 'x=2^16383 (largest exponent)'],
    [R((1n << 63n) + 1n, 1n << 63n), 'x=1+2^-63 (significand just above 1)'],
    [R((1n << 63n) - 1n, 1n << 62n), 'x=2-2^-62 (significand just below 2)'],
    [R((4n << 62n) - 1n, 1n << 62n), 'x=4-2^-62 (significand just below 2)'],
    [R(3n, 4n), 'x=0.75 (exponent -1, significand 1.5)'],
    [R(3n, 8n), 'x=0.375 (exponent -2)'],
    [R((1n << 63n) - 1n, 1n << 62n), 'x=2-2^-62'],
    [rPow2(-16383n), 'x=2^-16383 (subnormal power of two)'],
    [R(3n, 1n << 16445n), 'x=3*2^-16445 (subnormal, exponent -16444)'],
    [R(5n, 1n << 16442n), 'x=5*2^-16442 (subnormal, exponent -16440)'],
  ]) {
    add(valOfRat(rr), note);
  }
  return out;
}


function fxtractPool(n) {
  const rng = rngFor(6);
  const cases = fxtractHard().slice();
  const groups = [
    [-16445n, -16000n, 10],
    [-16000n, -1000n, 14],
    [-1000n, -1n, 16],
    [-1n, 63n, 24],
    [63n, 1000n, 16],
    [1000n, 16000n, 12],
    [16000n, 16320n, 8],
  ];
  const want = Math.max(n + 80, 160);
  for (let i = 0; i < want; i++) {
    const neg = (rng() & 1n) === 1n;
    const v = (rng() % 14n) === 0n ? rndValSub(rng, neg) : rndVal(rng, groups, neg);
    cases.push({ ins: [v], note: `random x=${neg ? '-' : ''}${magLabel(v)}` });
  }
  return cases;
}

// ---------------------------------------------------------------------------
// row construction (dedupe + take the first N per op)
// ---------------------------------------------------------------------------

function dedupeCases(cases, keyOf) {
  const seen = new Set();
  const out = [];
  for (const c of cases) {
    const key = keyOf(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function noteJoin(base, cls) {
  return `${base}; ${cls}`;
}

/** Turn one candidate into a finished JSON row. */
function rowOf(c) {
  const note = c.note;
  if (c.op === 'fdecstp' || c.op === 'fincstp') {
    const after = stackAfter(c.op, c.top);
    return {
      op: c.op,
      in: [],
      top: c.top,
      out: String(after),
      note: `${note}; TOP ${c.top} -> ${after} (mod 8, no tag/register change, no C1)`,
    };
  }
  const ins = c.ins.map((v) => v.hex);
  if (c.op === 'fsqrt') {
    const r = evalFsqrt(c.ins[0]);
    return { op: c.op, in: ins, out: r.out, flags: r.flags, note: noteJoin(note, r.cls) };
  }
  if (c.op === 'frndint') {
    const r = evalFrndint(c.ins[0], c.rc);
    return { op: c.op, in: ins, rc: c.rc, out: r.out, note: noteJoin(note, r.cls) };
  }
  if (c.op === 'fscale') {
    const r = evalFscale(c.ins[0], c.ins[1]);
    return { op: c.op, in: ins, out: r.out, flags: r.flags, note: noteJoin(note, r.cls) };
  }
  if (c.op === 'fprem' || c.op === 'fprem1') {
    const r = evalRem(c.ins[0], c.ins[1], c.op === 'fprem' ? 'trunc' : 'near');
    return { op: c.op, in: ins, out: r.out, flags: r.flags, note: noteJoin(note, r.cls) };
  }
  if (c.op === 'fxtract') {
    const r = evalFxtract(c.ins[0]);
    return { op: c.op, in: ins, out: r.out, note: noteJoin(note, r.cls) };
  }
  throw new Error(`rowOf: unknown op ${c.op}`);
}

/** The whole corpus for a given per-op count (deterministic, no bc). */
function buildVectors(n) {
  if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
  const rcPerMode = Math.floor(n / 4);
  if (rcPerMode < 1) throw new Error('--n must be at least 4 (four rounding modes)');

  const perOp = {};
  const pick = (op, pool, want) => {
    const cases = dedupeCases(pool, (c) => c.op + '|' + c.ins.map((v) => v.hex).join('|') + '|' + (c.rc || ''));
    if (cases.length < want) throw new Error(`${op}: only ${cases.length} distinct candidates, need ${want}`);
    const rows = cases.slice(0, want).map(rowOf);
    perOp[op] = rows;
    return rows;
  };

  // fsqrt / fscale / fxtract: n rows each
  pick(
    'fsqrt',
    fsqrtPool(n).map((c) => ({ op: 'fsqrt', ins: c.ins, note: c.note })),
    n
  );
  // frndint: rcPerMode inputs x 4 rounding modes, interleaved per base input
  {
    const pool = dedupeCases(
      frndintPool(n).map((c) => ({ op: 'frndint', ins: c.ins, note: c.note })),
      (c) => c.ins.map((v) => v.hex).join('|')
    );
    if (pool.length < rcPerMode) {
      throw new Error(`frndint: only ${pool.length} distinct inputs, need ${rcPerMode}`);
    }
    const rows = [];
    for (const c of pool.slice(0, rcPerMode)) {
      for (const rc of RC_MODES) {
        rows.push(rowOf({ op: 'frndint', ins: c.ins, rc, note: `${c.note}, RC=${rc}` }));
      }
    }
    perOp.frndint = rows;
  }
  pick(
    'fscale',
    fscalePool(n).map((c) => ({ op: 'fscale', ins: c.ins, note: c.note })),
    n
  );
  // fprem and fprem1 share the same input pairs, so the divergent rows line up
  {
    const all = remPairs(n);
    if (all.length < n) throw new Error(`fprem: only ${all.length} distinct pairs, need ${n}`);
    const chosen = all.slice(0, n);
    perOp.fprem = chosen.map((c) => rowOf({ op: 'fprem', ins: c.ins, note: c.note }));
    perOp.fprem1 = chosen.map((c) => rowOf({ op: 'fprem1', ins: c.ins, note: c.note }));
  }
  pick(
    'fxtract',
    fxtractPool(n).map((c) => ({ op: 'fxtract', ins: c.ins, note: c.note })),
    n
  );
  // the stack-pointer ops: all eight incoming TOP values, fixed size
  for (const op of STACK_OPS) {
    const rows = [];
    for (let top = 0; top < STACK_ROWS; top++) {
      rows.push(rowOf({ op, in: [], top, note: `TOP=${top}` }));
    }
    perOp[op] = rows;
  }

  const vectors = [];
  const counts = {};
  for (const op of OPS) {
    counts[op] = perOp[op].length;
    vectors.push(...perOp[op]);
  }
  const rcCounts = {};
  for (const rc of RC_MODES) rcCounts[rc] = perOp.frndint.filter((r) => r.rc === rc).length;
  return { vectors, counts, rcCounts, n };
}

// ---------------------------------------------------------------------------
// gen
// ---------------------------------------------------------------------------

function corpusDoc(n) {
  const { vectors, counts, rcCounts } = buildVectors(n);
  return {
    format: FMT,
    version: 1,
    description:
      'Golden reference results for the exactly computable x87 d9 f0..ff instructions ' +
      '(fsqrt, frndint, fscale, fprem, fprem1, fxtract, fdecstp, fincstp), pinned to the ' +
      '80-bit extended format: one right answer per row, no tolerance and no approximation.',
    standard:
      '80-bit extended (64-bit significand, 15-bit exponent, bias 16383), results correctly ' +
      'rounded to a 64-bit significand with round-to-nearest-even over the full 80-bit range. ' +
      'Every instruction in this file is exactly computable, so unlike the transcendental ' +
      'corpus (tools/x64lang/x87-golden.json) a row is the truly defined result, not a ' +
      'correctly rounded transcendental value: hardware is never the oracle here.',
    reference: {
      arithmetic: 'BigInt integer / exact dyadic M*2^p / exact rational n/d; no JS double touches a vector value',
      tolerance: 'none: the comparison is bit-exact (a mismatch also reports the 80-bit ULP distance)',
      oracle: 'the mathematical definition below; the host FPU is not consulted',
      bc: 'not used (this corpus needs no decimal transcendental references)',
      generator: 'tools/x64lang/x87-exact-golden.mjs gen --n ' + n,
    },
    layout:
      '0x<sign:1><exponent:15><significand:64> (20 hex digits after 0x): digits 1-4 = ' +
      '(sign<<15)|biased exponent, digits 5-20 = 64-bit significand with the explicit integer ' +
      'bit in bit 63; bias 16383; value = (-1)^sign * M * 2^(E-16446) for E>=1, ' +
      'value = (-1)^sign * M * 2^-16445 for E==0 (subnormal); E==0x7fff with ' +
      'M==0x8000000000000000 is infinity, any other M is NaN',
    schema: {
      row: '{op, in, out, note} plus rc|flags|top only where the instruction needs them',
      in: 'array of 20-hex-digit 80-bit operands in x87 stack order: [ST(0)] for fsqrt/frndint/fxtract, ' +
        '[ST(0), ST(1)] = [y, x] for fscale/fprem/fprem1; [] for fdecstp/fincstp',
      out: '20-hex-digit 80-bit result for fsqrt/frndint/fscale/fprem/fprem1; ' +
        '[exponent, significand] (new ST(0), new ST(1)) for fxtract; the decimal TOP after for fdecstp/fincstp',
      rc: 'frndint only: nearest|down|up|truncate (control-word RC = 00,01,10,11)',
      flags: 'c0c1c2c3, four characters, only the x87 condition codes (never the exception status word); ' +
        'present on every fsqrt/fscale/fprem/fprem1 row',
      top: 'fdecstp/fincstp only: the TOP before the instruction, 0..7',
      note: 'one sentence per row: the input class plus how the result was classified',
    },
    flags_encoding: {
      order: 'c0c1c2c3',
      clean: FLAGS_NONE,
      invalid_ia: FLAGS_INVALID + ' (masked #IA: out is the real-indefinite QNaN 0xffffc000000000000000, C0..C3 = 1)',
      fscale_c2: FLAGS_C2 + ' (C2 = 1: |ST(1)| >= 2^15 or the exact product is out of range; ST(0) is unchanged)',
      fprem_c2: 'C2 = 1 iff the reduction was partial; C0/C3/C1 = bits 0,1,2 of the effective quotient in two\'s complement',
    },
    ops: {
      fsqrt: 'ST(0) = correctly rounded sqrt(ST(0)), RNE; x < 0 -> masked #IA (indefinite QNaN, C0..C3 = 1); +/-0 keep their sign',
      frndint: 'ST(0) = ST(0) rounded to an integer per CW.RC (nearest-even / down / up / truncate); ' +
        'values that are already integers come back unchanged, including every |x| >= 2^63; a zero result keeps the source sign',
      fscale: 'ST(0) = ST(0) * 2^trunc(ST(1)), exact, no rounding (plan §8.4); ' +
        '|ST(1)| >= 2^15 or an out-of-range product -> C2 = 1 and ST(0) unchanged; NaN propagates, +/-inf ST(0) stays',
      fprem: 'ST(0) = ST(0) - ST(1)*trunc(ST(0)/ST(1)); |Q| >= 2^64 -> one partial reduction (C2 = 1) with the ' +
        '64 most significant quotient bits; zero divisor / NaN / infinity -> masked #IA',
      fprem1: 'ST(0) = the IEEE 754 remainder (Q = round-to-nearest-even(ST(0)/ST(1))), same C2/partial rule and the same #IA cases',
      fxtract: 'ST(0) = floor(log2|x|) as an integer, ST(1) = sign(x)*|x|/2^ST(0) in [1,2); x = +/-0 -> ST(0) = -infinity, ST(1) = +/-0',
      fdecstp: 'TOP = (TOP + 7) & 7; no register content, no tag word, no condition codes',
      fincstp: 'TOP = (TOP + 1) & 7; no register content, no tag word, no condition codes',
    },
    in_order: {
      fsqrt: '[x] = [ST(0)]',
      frndint: '[x] = [ST(0)]',
      fscale: '[y, x] = [ST(0), ST(1)]; result = y * 2^trunc(x)',
      fprem: '[y, x] = [ST(0), ST(1)]; result = y - x*trunc(y/x)',
      fprem1: '[y, x] = [ST(0), ST(1)]; result = y - x*round_half_even(y/x)',
      fxtract: '[x] = [ST(0)]',
      fdecstp: '[] (the incoming TOP is in the `top` field)',
      fincstp: '[] (the incoming TOP is in the `top` field)',
    },
    policy: {
      rounding:
        'no rounding happens anywhere except (a) fsqrt, which is correctly rounded to 64 significand bits ' +
        'with RNE, and (b) a *partial* fprem/fprem1 remainder (C2 = 1), which can need up to ~128 ' +
        'significand bits and is rounded RNE like any other 80-bit result. In the complete (C2 = 0) case ' +
        'the remainder is exactly representable in 64 bits and gen asserts that instead of assuming it.',
      sqrt_ties:
        'an exact tie cannot occur for fsqrt on an 80-bit source: a dyadic square root of M*2^p with ' +
        'M < 2^64 has at most 33 significand bits (sqrt(M) needs at most 32, plus the exponent parity), ' +
        'never the 65 a tie would need, so the rounding decision is always a strict comparison against the ' +
        'exact midpoint. Near-midpoint rows are generated by rounding ((2s+1)*2^(qe-1))^2 back to 80 bits.',
      invalid:
        'masked #IA is always out = 0xffffc000000000000000 (the x87 real-indefinite QNaN) with flags ' +
        'c0c1c2c3 = 1111, the §8.4 convention: fsqrt of a negative value, and fprem/fprem1 with a zero ' +
        'divisor or an infinite/NaN operand',
      fscale_range:
        'per §8.4 the scaling is exact and any of {|ST(1)| >= 2^15, overflow, underflow below 2^-16445, ' +
        'a product needing more than 64 significand bits} is reported as C2 = 1 with ST(0) unchanged — ' +
        'never silently as an infinity or a zero',
      fprem_partial:
        'a huge quotient (|Q| >= 2^64) is reduced ONE step at a time: the quotient keeps its 64 most ' +
        'significant bits, C2 = 1, and the partial remainder is stored; |r/x| < 2^64 afterwards, so the ' +
        'next pass always completes. Both the complete and the partial boundary around 2^64 are pinned.',
      inputs:
        'every operand is a finite 80-bit value except the deliberate fscale NaN/infinity propagation rows ' +
        '(the only non-finite operands in the file)',
      zeros: 'negative zero appears as an operand where the instruction defines its behaviour (+/-0 sign preservation)',
    },
    seed: '0x' + PRNG_SEED.toString(16),
    n_per_op: n,
    frndint_rc_per_mode: Math.floor(n / 4),
    counts,
    rc_counts: rcCounts,
    vectors,
  };
}

function serialize(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function cmdGen(args) {
  let n = DEFAULT_N;
  let outPath = DEFAULT_VECTORS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--n') {
      n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 4) throw new Error('--n must be an integer >= 4');
    } else if (a === '--out') {
      outPath = args[++i];
      if (!outPath) throw new Error('--out needs a path');
    } else {
      throw new Error(`unknown gen option: ${a}`);
    }
  }
  const doc = corpusDoc(n);
  const text = serialize(doc);
  writeFileSync(outPath, text);

  const byOp = new Map();
  for (const row of doc.vectors) {
    const s = byOp.get(row.op) || { n: 0, flags: {} };
    s.n += 1;
    if (row.flags) s.flags[row.flags] = (s.flags[row.flags] || 0) + 1;
    byOp.set(row.op, s);
  }
  const out = [];
  out.push(`seed: ${doc.seed}  n_per_op: ${doc.n_per_op}  frndint rc/mode: ${doc.frndint_rc_per_mode}`);
  for (const op of OPS) {
    const s = byOp.get(op);
    const fl = Object.keys(s.flags)
      .sort()
      .map((k) => `${k}=${s.flags[k]}`)
      .join(' ');
    out.push(`${op}: N=${s.n}${fl ? '  flags ' + fl : ''}`);
  }
  const sha = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  out.push(`wrote ${outPath}: N=${doc.vectors.length} rows, ${Buffer.byteLength(text)} bytes, sha256=${sha}`);
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

/** The tokens a conforming guest must print for one row, in order. */
function tokensOf(row) {
  const t = [];
  if (row.op === 'fdecstp' || row.op === 'fincstp') t.push(String(row.out));
  else if (Array.isArray(row.out)) for (const v of row.out) t.push(String(v));
  else t.push(String(row.out));
  if (typeof row.flags === 'string') t.push(row.flags);
  return t;
}

/** Parallel kind labels: 'value' | 'flags' | 'top'. */
function kindsOf(row) {
  const k = [];
  if (row.op === 'fdecstp' || row.op === 'fincstp') k.push('top');
  else if (Array.isArray(row.out)) k.push('value', 'value');
  else k.push('value');
  if (typeof row.flags === 'string') k.push('flags');
  return k;
}

function ratLabel(v) {
  if (v.d === 1n) return v.n.toString();
  const scaled = (v.n * 1000000n) / v.d;
  const neg = scaled < 0n;
  const a = (neg ? -scaled : scaled).toString().padStart(7, '0');
  const s = `${a.slice(0, a.length - 6)}.${a.slice(a.length - 6)}`.replace(/0+$/, '').replace(/\.$/, '');
  return (neg ? '-' : '') + s;
}

/** ULP distance between two 80-bit encodings, as an exact decimal label. */
function ulpDistance(expHex, gotHex) {
  let A;
  let B;
  try {
    A = dec80(expHex);
    B = dec80(gotHex);
  } catch {
    return 'unparseable';
  }
  if (A.E === E_INF || B.E === E_INF) return 'inf/nan';
  const av = ratOfParts(A.sign, A.M, A.E === 0n ? P_SUB : A.E - 16446n);
  const bv = ratOfParts(B.sign, B.M, B.E === 0n ? P_SUB : B.E - 16446n);
  const diff = ratOf(av.n * bv.d - bv.n * av.d, av.d * bv.d);
  const absDiff = ratOf(diff.n < 0n ? -diff.n : diff.n, diff.d);
  if (absDiff.n === 0n) return '0';
  const ea = av.n === 0n ? null : floorLog2(av.n < 0n ? -av.n : av.n, av.d);
  const eb = bv.n === 0n ? null : floorLog2(bv.n < 0n ? -bv.n : bv.n, bv.d);
  let e;
  if (ea === null) e = eb;
  else if (eb === null) e = ea;
  else e = ea > eb ? ea : eb;
  const ulp = e >= MIN_NORMAL_E ? ratOf(1n, 1n << (63n - e)) : ratOf(1n, 1n << -P_SUB);
  return ratLabel(ratOf(absDiff.n * ulp.n === 0n ? 0n : absDiff.n * ulp.d, absDiff.d * ulp.n));
}

function countLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (s !== '') out.push(s);
  }
  return out;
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
  if (!gotPath) throw new Error('check needs --got <results file>');

  const doc = JSON.parse(readFileSync(vectorsPath, 'utf8'));
  if (doc.format !== FMT || !Array.isArray(doc.vectors)) {
    throw new Error(`${vectorsPath}: not an ${FMT} vector file`);
  }
  const vectors = doc.vectors;

  const gotRaw = readFileSync(gotPath, 'utf8');
  let gotRows; // array of {tokens}
  try {
    const maybe = JSON.parse(gotRaw);
    if (maybe && typeof maybe === 'object' && Array.isArray(maybe.vectors)) {
      gotRows = maybe.vectors.map((r) => ({ tokens: tokensOf(r) }));
    }
  } catch {
    /* not JSON: fall through to the text protocol */
  }
  if (!gotRows) gotRows = countLines(gotRaw).map((line) => ({ tokens: line.split(/\s+/) }));

  if (gotRows.length !== vectors.length) {
    process.stderr.write(
      `check: ${gotPath} has ${gotRows.length} result rows, but ${vectorsPath} has ${vectors.length} vectors\n`
    );
    return 2;
  }

  const bad = [];
  for (let i = 0; i < vectors.length; i++) {
    const row = vectors[i];
    const want = tokensOf(row);
    const kinds = kindsOf(row);
    const got = gotRows[i].tokens;
    if (got.length !== want.length) {
      bad.push({ i, kind: 'fields', row, want, got });
      continue;
    }
    let hit = null;
    for (let k = 0; k < want.length; k++) {
      if (String(got[k]).toLowerCase() === String(want[k]).toLowerCase()) continue;
      hit = { i, kind: kinds[k], row, want, got, at: k };
      break;
    }
    if (hit) bad.push(hit);
  }

  process.stdout.write(`vectors: ${vectorsPath} (${vectors.length} rows)\n`);
  process.stdout.write(`N=${vectors.length} mismatches=${bad.length}\n`);
  for (const b of bad.slice(0, 10)) {
    const r = b.row;
    process.stdout.write(`row ${b.i} op=${r.op} in=[${(r.in || []).join(', ')}] note=${r.note}\n`);
    if (b.kind === 'fields') {
      process.stdout.write(`  expected ${b.want.length} field(s): ${b.want.join(' ')}\n`);
      process.stdout.write(`  got      ${b.got.length} field(s): ${b.got.join(' ')}\n`);
    } else if (b.kind === 'flags') {
      process.stdout.write(`  expected flags c0c1c2c3=${b.want[b.at]}\n`);
      process.stdout.write(`  got      flags c0c1c2c3=${b.got[b.at]}\n`);
    } else if (b.kind === 'top') {
      process.stdout.write(`  expected TOP ${b.want[b.at]}\n`);
      process.stdout.write(`  got      TOP ${b.got[b.at]}\n`);
    } else {
      process.stdout.write(`  expected ${b.want[b.at]}\n`);
      process.stdout.write(`  got      ${b.got[b.at]}\n`);
      process.stdout.write(`  ulp      ${ulpDistance(String(b.want[b.at]), String(b.got[b.at]))}\n`);
    }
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
  function expectVal(hex, wantRat, what) {
    const v = valOfHex(hex);
    if (v.kind !== 'finite' && v.kind !== 'zero') {
      ok(false, `${what} (result is ${v.kind}, not finite)`);
      return;
    }
    const got = ratOfParts(v.sign, v.M, v.p);
    ok(cmpRat(got, wantRat) === 0, `${what} (${hex} ${cmpRat(got, wantRat) === 0 ? '==' : '!='} expected)`);
  }

  // ---- 80-bit codec round-trips ----
  const codecSamples = [
    POS_ZERO,
    NEG_ZERO,
    '0x00000000000000000001', // min subnormal
    '0x00007fffffffffffffff', // max subnormal
    '0x00018000000000000000', // min normal
    '0x3fff8000000000000000', // 1.0
    '0x7ffeffffffffffffffff', // max finite
    POS_INF,
    NEG_INF,
    '0x7fffc000000000000000', // QNaN payload
    QNAN_INDEF,
    '0x3fffb504f333f9de6484', // sqrt(2)
  ];
  for (const h of codecSamples) {
    const v = dec80(h);
    expectHex(enc80(v.sign, v.E, v.M), h, `codec round-trip ${h}`);
  }
  ok(kindOf(dec80(POS_INF)) === 'inf' && kindOf(dec80('0x7fffc000000000000000')) === 'nan',
    'kindOf distinguishes infinity from NaN');
  ok(kindOf(dec80(NEG_ZERO)) === 'zero' && kindOf(dec80('0x00000000000000000001')) === 'finite',
    'kindOf distinguishes a signed zero from a subnormal');

  // ---- exact dyadic encoding ----
  expectHex(encExactDyadic(0n, 1n, 0n).hex, '0x3fff8000000000000000', 'encExactDyadic(1) = 1.0');
  expectHex(encExactDyadic(1n, 3n, -1n).hex, '0xbfffc000000000000000', 'encExactDyadic(-3*2^-1) = -1.5');
  expectHex(encExactDyadic(0n, 1n, P_SUB).hex, '0x00000000000000000001', 'encExactDyadic(2^-16445) is the min subnormal');
  expectHex(encExactDyadic(0n, 1n, MIN_NORMAL_E).hex, '0x00018000000000000000', 'encExactDyadic(2^-16382) is the min normal');
  ok(encExactDyadic(0n, 1n, MAX_FIN_E + 1n).range === 'overflow', 'encExactDyadic reports overflow above the largest finite');
  ok(encExactDyadic(0n, 1n, P_SUB - 1n).range === 'underflow', 'encExactDyadic reports underflow below the quantum');
  ok(encExactDyadic(0n, (1n << 63n) + 1n, P_SUB - 1n).range === 'inexact',
    'encExactDyadic reports a subnormal product finer than the quantum as inexact');
  ok(encExactDyadic(0n, TOP + 1n, P_SUB - 1n).hex === undefined, 'inexact products carry no hex');
  expectHex(encExactDyadic(0n, TOP, P_SUB).hex, '0x00018000000000000000',
    'a 64-bit significand at p=-16445 encodes as the smallest normal');

  // ---- correct rounding (RNE) ----
  const maxF = ratOf(((1n << 64n) - 1n) << 16320n, 1n);
  const ulpMax = ratOf(1n << 16320n, 1n);
  expectHex(roundTo80(rAdd(R(1n, 1n), ratOf(1n, 1n << 64n))), '0x3fff8000000000000000',
    '1+2^-64 is a tie and rounds to 1.0 (RNE, even)');
  expectHex(roundTo80(ratOf((1n << 64n) + 3n, 1n << 64n)), '0x3fff8000000000000002',
    '1+1.5*2^-63 is a tie and rounds to 1+2^-62 (even significand)');
  expectHex(roundTo80(rAdd(maxF, rMul(ratOf(3n, 5n), ulpMax))), POS_INF,
    'max finite + 0.6 ULP overflows to +infinity');
  expectHex(roundTo80(ratOf(-1n, 1n << 16446n)), NEG_ZERO, 'a negative underflow keeps its sign (-0)');
  ok(roundTo80Info(ratOf(1n, 4n)).exact === true, 'roundTo80Info marks an exact square as exact');
  ok(roundTo80Info(ratOf(1n, 3n)).exact === false, 'roundTo80Info marks 1/3 as inexact');

  // ---- fsqrt ----
  expectHex(evalFsqrt(valOfRat(R(4n, 1n))).out, '0x40008000000000000000', 'fsqrt(4) = 2 exactly');
  expectHex(evalFsqrt(valOfRat(R(9n, 1n))).out, '0x4000c000000000000000', 'fsqrt(9) = 3 exactly');
  expectHex(evalFsqrt(valOfRat(R(1n, 4n))).out, '0x3ffe8000000000000000', 'fsqrt(0.25) = 0.5 exactly');
  expectHex(evalFsqrt(valOfRat(R(1n, 1n))).out, '0x3fff8000000000000000', 'fsqrt(1) = 1');
  expectHex(evalFsqrt(valOfRat(R(2n, 1n))).out, '0x3fffb504f333f9de6484', 'fsqrt(2) = the x87 long-double sqrt(2)');
  expectHex(evalFsqrt(valOfRat(rPow2(164n))).out, '0x40518000000000000000', 'fsqrt(2^164) = 2^82 exactly');
  expectHex(evalFsqrt(valOfRat(rPow2(-164n))).out, '0x3fad8000000000000000', 'fsqrt(2^-164) = 2^-82 exactly');
  {
    // independent ground truth for fsqrt(2): floor(sqrt(2^127)) and the RNE bracket
    const M = isqrt(2n ** 127n);
    const v = dec80('0x3fffb504f333f9de6484');
    ok(v.M === M, 'fsqrt(2) significand is floor(sqrt(2^127)) (exact integer square root)');
    ok(M * M <= 2n ** 127n && (M + 1n) * (M + 1n) > 2n ** 127n,
      'fsqrt(2) is bracketed by M and M+1 (exact integer squares)');
    ok(4n * 2n ** 127n < (2n * M + 1n) ** 2n,
      'sqrt(2)*2^63 lies below the midpoint, so RNE rounds down to M (exact integer comparison)');
  }
  {
    // Correct rounding is an interval property: the true sqrt must sit within
    // half an ULP of the result, i.e. x must lie in [lo^2, hi^2] for the two
    // half-ULP neighbours.  Checked with exact rational squares, so it is an
    // independent proof of the rounding step rather than a restatement of it.
    function sqrtIntervalOK(xv, candHex) {
      const o = valOfHex(candHex);
      if (o.kind !== 'finite') return false;
      const e = BigInt(bitlen(o.M) - 1) + o.p;
      const half = rPow2(e - 64n); // half an ULP of the result
      const oRat = ratOfParts(o.sign, o.M, o.p);
      const lo = rSub(oRat, half);
      const hi = rAdd(oRat, half);
      const x = ratOfParts(0n, xv.M, xv.p);
      return cmpRat(x, rMul(lo, lo)) >= 0 && cmpRat(x, rMul(hi, hi)) <= 0;
    }
    const nearTies = [
      [0xdeadbeefcafebaben | 1n, -63n],
      [0xfedcba9876543211n, -63n],
      [0xfedcba9876543211n, 10n],
      [0xaaaaaaaaaaaaaaaabn, 1000n],
      [0x8000000000000001n, -2000n],
      [0xfffffffffffffff1n, 8000n],
      [0x9249249249249249n, -8000n],
    ].map(([s, qe]) => nearTieSqrtInput(s, qe));
    ok(nearTies.length === 7 && nearTies.every((v) => v.kind === 'finite'),
      'all 7 near-midpoint fsqrt sources are finite 80-bit values');
    ok(nearTies.every((v) => sqrtIntervalOK(v, sqrtTo80(v.M, v.p).hex)),
      'every near-midpoint fsqrt result is within half an ULP of the true root (exact interval test)');
    ok(nearTies.every((v) => {
      const good = sqrtTo80(v.M, v.p).hex;
      const d = dec80(good);
      const bumped = enc80(d.sign, d.E, d.M + 1n <= MASK64 ? d.M + 1n : d.M - 1n);
      return !sqrtIntervalOK(v, bumped);
    }), 'the interval test rejects the neighbouring significand (so it really constrains the last bit)');
  }
  expectHex(evalFsqrt(POS0()).out, POS_ZERO, 'fsqrt(+0) = +0');
  expectHex(evalFsqrt(NEG0()).out, NEG_ZERO, 'fsqrt(-0) = -0 (sign preserved, no exception)');
  {
    const r = evalFsqrt(valOfRat(R(-1n, 1n)));
    expectHex(r.out, QNAN_INDEF, 'fsqrt(-1) = the real-indefinite QNaN (#IA)');
    ok(r.flags === FLAGS_INVALID, 'fsqrt(-1) sets C0..C3 = 1');
    ok(evalFsqrt(valOfRat(rPow2(-16445n))).out !== QNAN_INDEF,
      'fsqrt(min subnormal) is a normal result, not an exception');
  }

  // ---- frndint (all four RC modes) ----
  const fh = (rat, rc) => evalFrndint(valOfRat(rat), rc).out;
  expectHex(fh(R(5n, 2n), 'nearest'), '0x40008000000000000000', 'frndint(2.5, nearest) = 2 (tie to even)');
  expectHex(fh(R(5n, 2n), 'down'), '0x40008000000000000000', 'frndint(2.5, down) = 2');
  expectHex(fh(R(5n, 2n), 'up'), '0x4000c000000000000000', 'frndint(2.5, up) = 3');
  expectHex(fh(R(5n, 2n), 'truncate'), '0x40008000000000000000', 'frndint(2.5, truncate) = 2');
  expectHex(fh(R(-5n, 2n), 'nearest'), '0xc0008000000000000000', 'frndint(-2.5, nearest) = -2 (tie to even)');
  expectHex(fh(R(-5n, 2n), 'down'), '0xc000c000000000000000', 'frndint(-2.5, down) = -3');
  expectHex(fh(R(-5n, 2n), 'up'), '0xc0008000000000000000', 'frndint(-2.5, up) = -2');
  expectHex(fh(R(-5n, 2n), 'truncate'), '0xc0008000000000000000', 'frndint(-2.5, truncate) = -2');
  expectHex(fh(R(7n, 2n), 'nearest'), '0x40018000000000000000',
    'frndint(3.5, nearest) = 4 (tie to even)');
  expectHex(fh(R(1n, 2n), 'nearest'), POS_ZERO, 'frndint(0.5, nearest) = +0 (tie to even)');
  expectHex(fh(R(-1n, 2n), 'nearest'), NEG_ZERO, 'frndint(-0.5, nearest) = -0');
  expectHex(fh(R(-1n, 2n), 'truncate'), NEG_ZERO, 'frndint(-0.5, truncate) = -0 (sign preserved)');
  expectHex(fh(R(-1n, 2n), 'down'), '0xbfff8000000000000000', 'frndint(-0.5, down) = -1');
  expectHex(fh(R(1n, 2n), 'up'), '0x3fff8000000000000000', 'frndint(0.5, up) = 1');
  expectVal(fh(rPow2(100n), 'truncate'), rPow2(100n),
    'frndint(2^100, truncate) = 2^100 (huge values are already integers)');
  expectVal(fh(rPow2(100n), 'nearest'), rPow2(100n), 'frndint(2^100, nearest) = 2^100 unchanged');
  expectVal(fh(rNeg(rPow2(100n)), 'down'), rNeg(rPow2(100n)), 'frndint(-2^100, down) = -2^100 unchanged');
  expectVal(fh(R(3n, 1n), 'nearest'), R(3n, 1n), 'frndint(3, nearest) = 3');
  expectHex(fh(R(1n, 1n << 20n), 'nearest'), POS_ZERO, 'frndint(2^-20, nearest) = +0');
  expectHex(fh(R(1n, 1n << 20n), 'up'), '0x3fff8000000000000000', 'frndint(2^-20, up) = 1');
  expectHex(fh(R(1n << 63n, 1n), 'up'), '0x403e8000000000000000', 'frndint(2^63, up) is unchanged (2^63)');

  // ---- fscale ----
  const asVal = (a) => (a && typeof a === 'object' && typeof a.hex === 'string' ? a : valOfRat(a));
  const sc = (y, x) => evalFscale(asVal(y), asVal(x));
  expectVal(sc(R(1n, 1n), R(3n, 1n)).out, R(8n, 1n), 'fscale(1, 3) = 8');
  expectVal(sc(R(1n, 1n), R(-3n, 1n)).out, R(1n, 8n), 'fscale(1, -3) = 0.125');
  expectVal(sc(R(3n, 1n), R(1n, 2n)).out, R(3n, 1n), 'fscale(3, 0.5) = 3 (trunc(0.5) = 0)');
  expectVal(sc(R(3n, 1n), R(-5n, 2n)).out, R(3n, 4n), 'fscale(3, -2.5) = 0.75 (trunc(-2.5) = -2)');
  expectVal(sc(R(-7n, 4n), R(29n, 8n)).out, R(-14n, 1n), 'fscale(-1.75, 3.625) = -14 (trunc = 3)');
  expectVal(sc(R(1n, 1n), R(16383n, 1n)).out, rPow2(16383n),
    'fscale(1, 16383) = 2^16383 exactly (the largest power of two is still finite)');
  {
    const a = sc(R(1n, 1n), rPow2(16383n));
    ok(a.flags === FLAGS_C2 && a.out === '0x3fff8000000000000000',
      'fscale(1, 2^16383): |ST(1)| >= 2^15 -> C2 = 1 and ST(0) unchanged');
    const b = sc(R(1n, 1n), R(-16446n, 1n));
    ok(b.flags === FLAGS_C2, 'fscale(1, -16446): below the quantum -> C2 = 1');
    const c = sc(FI('0x7ffeffffffffffffffff'), R(1n, 1n));
    ok(c.flags === FLAGS_C2 && c.out === '0x7ffeffffffffffffffff', 'fscale(max finite, 1): overflow -> C2 = 1, unchanged');
    const d = sc(NEG0(), R(5n, 1n));
    expectHex(d.out, NEG_ZERO, 'fscale(-0, 5) = -0');
    const e = sc(FI(POS_INF), R(3n, 1n));
    ok(e.out === POS_INF && e.flags === FLAGS_NONE, 'fscale(+inf, 3) = +inf, C2 = 0');
    const f = sc(R(1n, 1n), FI(POS_INF));
    ok(f.flags === FLAGS_C2 && f.out === '0x3fff8000000000000000', 'fscale(1, +inf): out of range -> C2 = 1');
    const g = sc(QNAN_A(), R(3n, 1n));
    ok(g.out === QNAN_A().hex && g.flags === FLAGS_NONE, 'fscale(QNaN, 3) propagates the NaN with C2 = 0');
    const h = sc(R(3n, 1n), QNAN_B());
    ok(h.out === QNAN_B().hex, 'fscale(3, QNaN) propagates the ST(1) NaN unchanged');
    const i = sc(R(3n, 1n), R(-16420n, 1n));
    expectVal(i.out, rMul(R(3n, 1n), rPow2(-16420n)),
      'fscale(3, -16420) = 3*2^-16420 exactly (a subnormal result)');
    ok(i.flags === FLAGS_NONE, 'fscale(3, -16420) is exact, so C2 = 0');
    const j = sc(R((1n << 63n) + 1n, 1n << 63n), R(-16440n, 1n));
    ok(j.flags === FLAGS_C2 && j.out === '0x3fff8000000000000001',
      'fscale(1+2^-63, -16440): the product needs bits below the quantum -> C2 = 1, ST(0) unchanged');
    const k2 = valOfRat(rMul(R(3n, 1n), rPow2(-16443n)));
    expectVal(sc(R(3n, 1n), R(-16443n, 1n)).out, rMul(R(3n, 1n), rPow2(-16443n)),
      'fscale(3, -16443) = 3*2^-16443 exactly (' + magLabel(k2) + ')');
  }

  // ---- fprem / fprem1 ----
  const asV = (a) => (a && typeof a === 'object' && typeof a.hex === 'string' ? a : valOfRat(a));
  const pr = (y, x, mode) => evalRem(asV(y), asV(x), mode);
  expectVal(pr(R(7n, 1n), R(3n, 1n), 'trunc').out, R(1n, 1n), 'fprem(7, 3) = 1');
  expectVal(pr(R(7n, 1n), R(3n, 1n), 'near').out, R(1n, 1n), 'fprem1(7, 3) = 1');
  expectVal(pr(R(-7n, 1n), R(3n, 1n), 'trunc').out, R(-1n, 1n), 'fprem(-7, 3) = -1');
  expectVal(pr(R(-7n, 1n), R(3n, 1n), 'near').out, R(-1n, 1n), 'fprem1(-7, 3) = -1');
  expectVal(pr(R(3n, 1n), R(2n, 1n), 'trunc').out, R(1n, 1n), 'fprem(3, 2) = 1 (trunc quotient)');
  expectVal(pr(R(3n, 1n), R(2n, 1n), 'near').out, R(-1n, 1n), 'fprem1(3, 2) = -1 (nearest-even quotient)');
  expectVal(pr(R(-3n, 1n), R(2n, 1n), 'near').out, R(1n, 1n), 'fprem1(-3, 2) = 1');
  expectVal(pr(R(7n, 2n), R(1n, 1n), 'near').out, R(-1n, 2n), 'fprem1(3.5, 1) = -0.5 (nearest-even quotient 4)');
  expectVal(pr(R(7n, 1n), R(7n, 1n), 'trunc').out, R(0n, 1n), 'fprem(7, 7) = 0');
  expectHex(pr(R(-7n, 1n), R(7n, 1n), 'trunc').out, NEG_ZERO, 'fprem(-7, 7) = -0 (sign of the dividend)');
  expectHex(pr(NEG0(), R(7n, 1n), 'trunc').out, NEG_ZERO, 'fprem(-0, 7) = -0');
  expectHex(pr(R(1n, 1n), POS0(), 'trunc').out, QNAN_INDEF, 'fprem(1, 0) = the indefinite QNaN (#IA)');
  ok(pr(R(1n, 1n), POS0(), 'trunc').flags === FLAGS_INVALID, 'fprem(1, 0) sets C0..C3 = 1');
  {
    const a = pr(R(1n, 1n), rPow2(-64n), 'trunc');
    ok(a.flags[2] === '1', 'fprem(1, 2^-64): |Q| = 2^64 -> C2 = 1 (partial)');
    expectVal(a.out, R(0n, 1n), 'fprem(1, 2^-64) partial remainder is exactly 0');
    const b = pr(R((1n << 64n) - 1n, 1n), rPow2(63n), 'trunc');
    ok(b.flags[2] === '0', 'fprem(2^64-1, 2^63): |Q| = 1 -> C2 = 0 (complete)');
    expectVal(b.out, R((1n << 63n) - 1n, 1n), 'fprem(2^64-1, 2^63) = 2^63-1');
    ok(pr(R(1n << 64n, 1n), R(1n, 1n), 'trunc').flags[2] === '1',
      'fprem(2^64, 1): |Q| = 2^64 exactly -> C2 = 1 (the boundary is inclusive)');
    // partial reduction with a non-zero remainder: it must still make progress
    const yv = valOfRat(R(1n, 1n));
    const xv = valOfRat(rMul(R(3n, 1n), rPow2(-163n)));
    const c = evalRem(yv, xv, 'trunc');
    ok(c.c2 === true, 'fprem(1, 3*2^-163) takes the partial (C2 = 1) path');
    {
      const rv = valOfHex(c.out);
      const rrat = ratOfParts(rv.sign, rv.M, rv.p);
      const absR = rrat.n < 0n ? ratOf(-rrat.n, rrat.d) : rrat;
      const absY = R(1n, 1n);
      ok(cmpRat(absR, absY) < 0,
        'a partial remainder is strictly smaller than the dividend, so each pass makes progress');
      // the effective quotient really is the top 64 bits of the exact one
      const dd = yv.p - xv.p;
      const A = dd >= 0n ? yv.M << dd : yv.M;
      const B = dd >= 0n ? xv.M : xv.M << -dd;
      const qm = A / B;
      const k = BigInt(bitlen(qm) - 64);
      ok(c.q === (qm >> k) << k && (c.q & ((1n << k) - 1n)) === 0n,
        'the partial quotient keeps its 64 most significant bits and drops the low ones');
      ok(qm >= 1n << 64n && c.q >= 1n << 64n, 'the partial quotient stays above the 2^64 test threshold');
    }
    const d = pr(R(3n, 1n), R(2n, 1n), 'trunc');
    ok(d.flags === '1000', 'fprem(3,2): quotient 1 -> C0=1, C3=0, C2=0');
    ok(pr(R(3n, 1n), R(2n, 1n), 'near').flags === '0001', 'fprem1(3,2): quotient 2 -> C3=1, C2=0');
    ok(pr(R(-3n, 1n), R(2n, 1n), 'trunc').flags === '1101',
      'fprem(-3,2): quotient -1 -> two\'s complement low bits 7 (C0,C1,C3 set)');
  }
  ok(remFlags(0n, false) === '0000', 'remFlags(0, complete) = 0000');
  ok(remFlags(1n, false) === '1000', 'remFlags(1, complete) = C0 = 1');
  ok(remFlags(2n, true) === '0011', 'remFlags(2, partial) = C3 = 1, C2 = 1');
  ok(remFlags(-1n, false) === '1101', 'remFlags(-1) uses two\'s complement bits (C0,C1,C3 set)');

  // ---- the complete-case remainder is always exactly representable ----
  {
    const rng = rngFor(99);
    let complete = 0;
    let partial = 0;
    let okAll = true;
    for (let i = 0; i < 400; i++) {
      const y = i % 5 === 0 ? rndValSub(rng, (rng() & 1n) === 1n) : rndValNormal(rng, -200n, 200n, (rng() & 1n) === 1n);
      const x = i % 7 === 0 ? rndValSub(rng, (rng() & 1n) === 1n) : rndValNormal(rng, -120n, 120n, (rng() & 1n) === 1n);
      if (y.M === 0n || x.M === 0n) continue;
      let r;
      try {
        r = evalRem(y, x, i % 2 === 0 ? 'trunc' : 'near');
      } catch {
        okAll = false;
        break;
      }
      if (r.c2) partial++;
      else complete++;
    }
    ok(okAll, 'evalRem never throws on 400 random finite pairs (complete remainders stay exact)');
    ok(complete > 20 && partial > 20, `the random pairs cover both paths (complete=${complete}, partial=${partial})`);
  }

  // ---- fxtract ----
  {
    const fx = (v) => evalFxtract(v);
    const a = fx(valOfRat(R(8n, 1n)));
    expectHex(a.out[0], '0x4000c000000000000000', 'fxtract(8) exponent = 3');
    expectHex(a.out[1], '0x3fff8000000000000000', 'fxtract(8) significand = 1');
    const b = fx(valOfRat(R(-8n, 1n)));
    expectHex(b.out[0], '0x4000c000000000000000', 'fxtract(-8) exponent = 3');
    expectHex(b.out[1], '0xbfff8000000000000000', 'fxtract(-8) significand = -1');
    const c = fx(valOfRat(R(3n, 1n)));
    expectHex(c.out[0], '0x3fff8000000000000000', 'fxtract(3) exponent = 1');
    expectHex(c.out[1], '0x3fffc000000000000000', 'fxtract(3) significand = 1.5');
    const d = fx(POS0());
    expectHex(d.out[0], NEG_INF, 'fxtract(+0) exponent = -infinity');
    expectHex(d.out[1], POS_ZERO, 'fxtract(+0) significand = +0');
    const e = fx(NEG0());
    expectHex(e.out[0], NEG_INF, 'fxtract(-0) exponent = -infinity');
    expectHex(e.out[1], NEG_ZERO, 'fxtract(-0) significand = -0');
    const f = fx(FI('0x00000000000000000001'));
    expectVal(f.out[0], R(-16445n, 1n), 'fxtract(min subnormal) exponent = -16445');
    expectVal(f.out[1], R(1n, 1n), 'fxtract(min subnormal) significand = 1');
    const g = fx(FI('0x7ffeffffffffffffffff'));
    expectVal(g.out[0], R(16383n, 1n), 'fxtract(max finite) exponent = 16383');
    {
      const sig = valOfHex(g.out[1]);
      const sigRat = ratOfParts(sig.sign, sig.M, sig.p);
      const back = rMul(sigRat, rPow2(16383n));
      ok(cmpRat(back, maxF) === 0,
        'fxtract(max finite) significand * 2^16383 reproduces the source exactly');
    }
    const h = fx(FI('0x00000000000000000003'));
    expectVal(h.out[0], R(-16444n, 1n), 'fxtract(3*2^-16445) exponent = -16444');
    expectVal(h.out[1], R(3n, 2n), 'fxtract(3*2^-16445) significand = 1.5');
  }

  // ---- stack-pointer ops ----
  ok(stackAfter('fdecstp', 0) === 7 && stackAfter('fincstp', 7) === 0, 'TOP wraps: fdecstp 0 -> 7, fincstp 7 -> 0');
  ok(stackAfter('fdecstp', 4) === 3 && stackAfter('fincstp', 4) === 5, 'TOP steps in the middle of the ring');
  {
    let all = true;
    const seenDec = new Set();
    const seenInc = new Set();
    for (let t = 0; t < 8; t++) {
      const d = stackAfter('fdecstp', t);
      const i = stackAfter('fincstp', t);
      if (d === t || i === t) all = false;
      seenDec.add(d);
      seenInc.add(i);
    }
    ok(all, 'every TOP transition moves the pointer by exactly one slot');
    ok(seenDec.size === 8 && seenInc.size === 8, 'both stack ops cover all eight TOP values exactly once');
  }

  // ---- corpus-level invariants ----
  {
    const a = buildVectors(8);
    const b = buildVectors(8);
    ok(JSON.stringify(a) === JSON.stringify(b), 'buildVectors is deterministic (same seed, same rows)');
    const c = buildVectors(12);
    ok(JSON.stringify(a) !== JSON.stringify(c), 'buildVectors reacts to a different --n');
    let shape = true;
    for (const op of OPS) {
      if (op === 'fdecstp' || op === 'fincstp') {
        if (a.counts[op] !== STACK_ROWS) shape = false;
      } else if (op === 'frndint') {
        if (a.counts[op] !== 8) shape = false;
      } else if (a.counts[op] !== 8) shape = false;
    }
    ok(shape, 'buildVectors --n 8 emits 8 rows per op (8 TOP rows for the stack ops)');
    ok(a.rcCounts.nearest === 2 && a.rcCounts.down === 2 && a.rcCounts.up === 2 && a.rcCounts.truncate === 2,
      'frndint splits its rows evenly across the four rounding modes');
    const big = buildVectors(200);
    ok(big.counts.fsqrt === 200 && big.counts.fprem === 200 && big.counts.fprem1 === 200 &&
      big.counts.fscale === 200 && big.counts.fxtract === 200 && big.counts.frndint === 200,
      'buildVectors --n 200 emits 200 rows for each of the six value ops');
    // fprem and fprem1 must share their input pairs
    const pairsA = big.vectors.filter((r) => r.op === 'fprem').map((r) => r.in.join('|'));
    const pairsB = big.vectors.filter((r) => r.op === 'fprem1').map((r) => r.in.join('|'));
    ok(pairsA.length === pairsB.length && pairsA.every((p, i) => p === pairsB[i]),
      'fprem and fprem1 are emitted over identical input pairs');
    const differ = big.vectors.filter((r) => r.op === 'fprem').filter((r, i) => {
      const other = big.vectors.filter((q) => q.op === 'fprem1')[i];
      return other && other.out !== r.out;
    }).length;
    ok(differ >= 8, `the two remainder models really differ on ${differ} shared rows (trunc vs nearest-even quotient)`);
    let notes = true;
    for (const row of big.vectors) if (typeof row.note !== 'string' || row.note.trim() === '') notes = false;
    ok(notes, 'every generated row carries a note');
    let invalid = 0;
    let c2 = 0;
    for (const row of big.vectors) {
      if (row.flags === FLAGS_INVALID) invalid++;
      if (row.flags === FLAGS_C2) c2++;
    }
    ok(invalid > 10, `the corpus pins ${invalid} masked-#IA rows`);
    ok(c2 > 10, `the corpus pins ${c2} C2=1 rows (fscale out of range, fprem partial)`);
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
    const detail = process.env.X87_DEBUG && e && e.stack ? e.stack : e && e.message ? e.message : e;
    process.stderr.write(`x87-exact-golden: ${detail}\n`);
    return 2;
  }
  process.stderr.write(
    'usage:\n' +
      '  node tools/x64lang/x87-exact-golden.mjs gen [--n 200] [--out PATH]\n' +
      '  node tools/x64lang/x87-exact-golden.mjs check --vectors <vectors.json> --got <results|vectors.json>\n' +
      '  node tools/x64lang/x87-exact-golden.mjs selftest\n'
  );
  return 2;
}

const rc = main(process.argv.slice(2));
process.exitCode = rc;
