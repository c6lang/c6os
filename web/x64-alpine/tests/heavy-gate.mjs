/*
 * heavy-gate.mjs — the opt-in switch for "run a big suite inside the guest".
 *
 * The page's default suites are cheap enough to run anywhere (one container
 * inflate plus a handful of guest boots, ~1 GB peak).  A suite that instead
 * drives a *big guest workload* is a different animal: every guest process is
 * one `WebAssembly.Instance` with its own copy of the image, so the suites
 * that fork hundreds of children cost GBs of host RSS and, run two at a time,
 * send a 64 GB machine into swap (docs/c6os-x4d-real-process.md 内存预算).
 *
 * Those legs are therefore opt-in:
 *
 *   C6OS_HEAVY_TESTS=1 node web/x64-alpine/tests/<suite>.mjs
 *
 * Unset, the leg prints one line — `skip (heavy: set C6OS_HEAVY_TESTS=1)` —
 * and the suite still exits 0, so `make check-node-suites` and CI never lose
 * the cheap half of a suite just because its expensive half is off.  Run the
 * heavy form through `tools/ci/heavy-run.mjs` (mutex + cgroup cap):
 *
 *   C6OS_HEAVY_TESTS=1 node tools/ci/heavy-run.mjs --max 12G -- \
 *       node web/x64-alpine/tests/check-proc-slot-node.mjs
 */

/** The opt-in variable.  Only the exact string `1` turns a heavy leg on. */
export const HEAVY_ENV = 'C6OS_HEAVY_TESTS';

/** True when the caller asked for the memory-heavy legs. */
export function heavyEnabled() {
	return process.env[HEAVY_ENV] === '1';
}

/** The one line a skipped leg prints; the reason is always the same. */
export function heavySkipLine() {
	return 'skip (heavy: set ' + HEAVY_ENV + '=1)';
}

/**
 * Report a heavy leg as skipped and answer false, so a caller writes
 * `if (!heavyGate('churn: 200 forks')) { ... }` — never a silent no-op.
 */
export function heavyGate(label) {
	if (heavyEnabled()) return true;
	console.log(heavySkipLine() + ' ' + label);
	return false;
}