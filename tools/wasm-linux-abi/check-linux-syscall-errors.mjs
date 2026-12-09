#!/usr/bin/env node
/*
 * check-linux-syscall-errors.mjs — the P0-1 + P0-3 gate: the canonical
 * `linux_syscall()` entry cannot regress an error path or an honest refusal.
 *
 * This is `docs/wasm-linux-abi-coverage-design.md` §2 (the measured 620-probe
 * matrix) turned into a real assertion set. It does **not** own a probe list:
 * every probe, spec, host import and verdict comes from
 * `coverage-matrix.mjs` (`runMatrix()`), so the gate and the prototype can
 * never drift. What lives here is only the *contract*:
 *
 *   1. inventory is still the measured one — handled=78, rejected=12,
 *      unknown=273, total=363, probes=620, generic-probe=0 (a handled number
 *      without a bespoke probe spec silently loses its evidence, so it is a
 *      failure, not a warning);
 *   2. 66/78 handled numbers prove **both** a success path and an error path
 *      (`success+errno`), 0 are `errno-only` (a half-implemented number: its
 *      success path was broken) and 0 are `zero-hit` (no probe enters the
 *      branch at all);
 *   3. the 12 `success-only` numbers are an **explicit allowlist** (below),
 *      each with the reason it has no error path by construction. Any other
 *      success-only number is a failure. An allowlisted number that *gains* an
 *      error path is reported as progress (the entry is now stale — remove it);
 *   4. P0-3: the 12 numbers the design says must stay honest refusals
 *      (12/43/46/47/48/49/50/51/52/53/288/299) are asserted three ways:
 *        - source: each is in `lx_reject_nr()` (abi/wasm-linux/impl.c6) and in
 *          neither `lx_forward_nr()` nor any dispatch branch — the semantic
 *          `linux_abi_dispatch()` (abi/linux/linux_abi.c6), the arch-extra
 *          dispatch (impl.c6) or the adapter's exit branch
 *          (abi/wasm-linux/wasm_linux_abi.c6) (a legacy rewire fails here);
 *        - runtime: each probe returns exactly -38 (-ENOSYS) through the
 *          canonical entry;
 *        - corpus: every rejected (12) and unknown (273) number returns -38,
 *          i.e. `enosys-proven=285`. "Approximate success" (the legacy
 *          send=44/recv=45/sendto=46/recvfrom=47 number table) turns this red.
 *
 * The success-only allowlist is honest about *why* there is no error path:
 * either the kernel literally `return 0` (uid/gid/ppid), or the syscall only
 * records state (exit/exit_group), or the value space has no invalid input
 * (umask), or the failure mode is a feature gate / quota that does not live in
 * the argument matrix (socket 41: relay-off is -ENOSYS, fd-table-full is
 * -EMFILE and belongs to the P1 limits gate).
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-linux-syscall-errors.mjs [c6os.wasm]
 *   node tools/wasm-linux-abi/check-linux-syscall-errors.mjs --strict
 *   node tools/wasm-linux-abi/check-linux-syscall-errors.mjs --json
 *
 * --strict is the allowlist-gap view (prototype `--strict` semantics): it also
 * fails while any allowlisted number still has no proven error path, so today
 * it exits 1 with the 12 gaps listed. The gate itself runs without --strict.
 *
 * Env:
 *   WASM_LINUX_ABI_C6OS   override the kernel wasm
 *   (default: build/wasm-core/c6os.wasm when it exists, else the committed
 *    page kernel web/x64-alpine/c6os/build/wasm-load/c6os.wasm — CI has no c6
 *    compiler and must not need a kernel build; both artifacts measure the
 *    same 66/12/0/0/285 matrix)
 *   C6OS_ABI_GATE_SELFTEST_FAKE_SUCCESS_ONLY=nr[,nr…]
 *       Test-only hook: force those rows to `success-only` before the tallies
 *       so the "success-only outside the allowlist" failure path can be proved
 *       without editing this file. Never set it in CI.
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi syscall error-path matrix
 * with the summary line before it
 *   matrix: success+errno=66 success-only=12 errno-only=0 zero-hit=0
 *           enosys-proven=285 allowlist=12
 * On failure every violated invariant prints `FAIL …`, the exit code is 1 and
 * the last line is `FAIL: wasm-linux-abi syscall error-path matrix`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
	REPO,
	DEFAULT_C6OS,
	E,
	errnoName,
	buildInventory,
	runMatrix,
} from './coverage-matrix.mjs';

const PASS_LINE = 'PASS: wasm-linux-abi syscall error-path matrix';
const FAIL_LINE = 'FAIL: wasm-linux-abi syscall error-path matrix';

/* The committed page kernel: the only ABI-compatible wasm a plain CI runner
 * has (web/x64-alpine/build/busybox-sh-uya.wasm is the guest, this is its
 * kernel). Measuring it instead of a fresh build is stated in the log. */
const SHIPPED_KERNEL = path.join(REPO, 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm');

/* ---------------------------------------------------------------------------
 * The frozen shape of the measured matrix (§2.2). These are the numbers the
 * design measured on 2026-12; changing one is a deliberate, reviewable act.
 * ------------------------------------------------------------------------ */
const EXPECT = Object.freeze({
	handled: 78,
	rejected: 12,
	unknown: 273,
	total: 363,
	probes: 620,
	genericProbe: 0,
	successErrno: 66,
	successOnly: 12,
	errnoOnly: 0,
	zeroHit: 0,
	enosysProven: 285,
	allowlist: 12,
});

/* ---------------------------------------------------------------------------
 * §2.3 — the 12 handled numbers that only prove a success path, with the
 * reason each one cannot have an argument error. This is the allowlist the
 * design asks for; a 13th success-only number is a failure.
 * ------------------------------------------------------------------------ */
const SUCCESS_ONLY_ALLOWLIST = new Map([
	[39, {
		name: 'getpid',
		why: 'read-only accessor (wasm_syscall legacy W_LX_SYS_getpid -> ' +
			'wasm_task_self(), 1 when no slot is selected); nothing can fail',
	}],
	[41, {
		name: 'socket',
		why: 'the relay-off case is -ENOSYS (feature gate, §2.4) and the fd-table-full ' +
			'case is -EMFILE (quota, P1-2 limits gate); domain/type validation lives in ' +
			'the page adapter import, so no argument error exists in this matrix',
	}],
	[60, {
		name: 'exit',
		why: 'only records `a0 & 0xff` and returns 0 (the host bridge expands the exit); ' +
			'a no-op cannot fail',
	}],
	[95, {
		name: 'umask',
		why: 'lx_umask_call() masks any u32 to 0o777 and forwards it; every value is valid',
	}],
	[102, { name: 'getuid', why: '`return 0` — no user model, constant root' }],
	[104, { name: 'getgid', why: '`return 0` — no group model, constant root' }],
	[107, { name: 'geteuid', why: '`return 0` — no user model, constant root' }],
	[108, { name: 'getegid', why: '`return 0` — no group model, constant root' }],
	[110, { name: 'getppid', why: '`return 0` — a standalone kernel has no parent process' }],
	[111, {
		name: 'getpgrp',
		why: 'lx_slot_pgrp() returns the recorded pgrp or the slot pid; both are plain u32s',
	}],
	[186, {
		name: 'gettid',
		why: 'same accessor as getpid (no thread model: tid == pid); nothing can fail',
	}],
	[231, {
		name: 'exit_group',
		why: 'same branch as exit(60): record + return 0, no task to destroy here',
	}],
]);

/* ---------------------------------------------------------------------------
 * §1.3 + §5.5 — the 12 numbers that must stay honest refusals. Rejecting is
 * the contract, not a TODO: implementing any of them silently would hand a
 * guest a "working" brk/accept/bind that the page runtime actually serves
 * above `linux_syscall`, which is exactly the semantic mix-up this blocks.
 * ------------------------------------------------------------------------ */
const MUST_STAY_ENOSYS = new Map([
	[12, 'brk — the kernel brk is the kernel heap, not the guest brk'],
	[43, 'accept — only the client TCP subset is served (41/42/44/45/54/55)'],
	[46, 'sendmsg — needs a msghdr/iovec translation that only a soft-MMU guest has'],
	[47, 'recvmsg — same; gather/scatter re-enters through 44/45'],
	[48, 'shutdown — no cross-memory pointer copy semantics'],
	[49, 'bind — no pointer copy semantics'],
	[50, 'listen — no pointer copy semantics'],
	[51, 'getsockname — no pointer copy semantics'],
	[52, 'getpeername — no pointer copy semantics'],
	[53, 'socketpair — the page runtime handles it with socketpair.patch'],
	[288, 'accept4 — same socket family as 43'],
	[299, 'recvmmsg — same socket family as 46/47'],
]);

/* ------------------------------------------------------------------------ */
const failures = [];
let checked = 0;
/* stdout is reserved for the --json envelope; in that mode the human-readable
 * ok/summary lines go to stderr so the JSON stays parseable. */
let emit = (line) => console.log(line);

function ok(label, value) {
	checked += 1;
	emit(`ok ${label} -> ${value}`);
}

/** expect(label, condition, passValue, failDetail) */
function expect(label, condition, passValue, failDetail) {
	if (condition) ok(label, passValue);
	else failures.push(`${label}: ${failDetail ?? passValue}`);
	return condition;
}

function resolveKernel(argv) {
	const positional = argv.find((a) => !a.startsWith('--'));
	if (positional) return path.resolve(positional);
	if (process.env.WASM_LINUX_ABI_C6OS) return path.resolve(process.env.WASM_LINUX_ABI_C6OS);
	if (fs.existsSync(DEFAULT_C6OS)) return DEFAULT_C6OS;
	if (fs.existsSync(SHIPPED_KERNEL)) return SHIPPED_KERNEL;
	const err = new Error(
		'check-linux-syscall-errors: no kernel wasm found\n' +
		`  looked for ${path.relative(REPO, DEFAULT_C6OS)} and ` +
		`${path.relative(REPO, SHIPPED_KERNEL)}; set WASM_LINUX_ABI_C6OS`
	);
	err.code = 'KERNEL_MISSING';
	throw err;
}

function sha12(file) {
	return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
}

/* Test-only mutation hook (see the header). Mutates verdicts *before* the
 * tallies so the failure path is exercised end to end. */
function applySelftest(rows) {
	const raw = process.env.C6OS_ABI_GATE_SELFTEST_FAKE_SUCCESS_ONLY;
	if (!raw) return;
	const nrs = raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
	for (const nr of nrs) {
		const row = rows.find((r) => r.nr === nr);
		if (!row) {
			failures.push(`selftest: no row for ${nr}`);
			continue;
		}
		row.verdict = 'success-only';
		if (typeof row.valid !== 'number' || row.valid < 0) row.valid = 0;
		console.error(`selftest: forced nr ${nr} (${row.name}) to success-only ` +
			'[C6OS_ABI_GATE_SELFTEST_FAKE_SUCCESS_ONLY]');
	}
	console.error('selftest: this run is NOT a gate result');
}

function main(argv) {
	const strict = argv.includes('--strict');
	const jsonOut = argv.includes('--json');
	if (jsonOut) emit = (line) => console.error(line);
	const started = process.hrtime.bigint();
	const kernel = resolveKernel(argv);

	/* Source-level facts first: they are what "a legacy rewire" breaks. */
	const inv = buildInventory();
	const sourceReject = inv.reject;
	const sourceDispatch = inv.dispatch;
	const sourceForward = inv.forward;

	const matrix = runMatrix({ c6os: kernel });
	const summary = matrix.summary;
	const rows = summary.rows;
	applySelftest(rows);

	/* Re-derive every tally from rows, never from a cached summary field: the
	 * selftest hook and any future row-level change must be visible here. */
	const handled = rows.filter((r) => r.bucket === 'handled');
	const rejected = rows.filter((r) => r.bucket === 'rejected');
	const unknown = rows.filter((r) => r.bucket === 'unknown');
	const successErrno = handled.filter((r) => r.verdict === 'success+errno');
	const successOnly = handled.filter((r) => r.verdict === 'success-only');
	const errnoOnly = handled.filter((r) => r.verdict === 'errno-only');
	const zeroHit = handled.filter((r) => r.verdict === 'no-evidence');
	const traps = rows.filter((r) => r.verdict === 'TRAP');
	const bucketViolations = rows.filter((r) => r.verdict === 'UNEXPECTED');
	const generic = handled.filter((r) => r.generic);
	const enosysProven = rows.filter((r) => r.bucket !== 'handled' && r.valid === -E.ENOSYS);

	if (jsonOut) {
		console.log(JSON.stringify({
			kernel: summary.kernel,
			counts: summary.counts,
			probes: summary.probes,
			verdicts: summary.verdicts,
			gaps: summary.gaps,
			allowlist: [...SUCCESS_ONLY_ALLOWLIST.keys()],
			mustStayEnosys: [...MUST_STAY_ENOSYS.keys()],
		}, null, 2));
	} else {
		emit('# wasm-linux ABI syscall error-path gate (P0-1 + P0-3)');
		emit(`kernel: ${path.relative(REPO, kernel)} sha256:${sha12(kernel)}` +
			(kernel === SHIPPED_KERNEL ? '  (committed page kernel; no c6 build needed)' : ''));
		emit(`inventory: handled=${handled.length} rejected=${rejected.length} ` +
			`unknown=${unknown.length} total=${rows.length} probes=${summary.probes}`);
		emit('');
	}

	/* ---- 1. the measured shape is still the measured shape ------------- */
	expect('inventory handled', handled.length === EXPECT.handled, `${handled.length}`,
		`expected ${EXPECT.handled}, got ${handled.length}`);
	expect('inventory rejected', rejected.length === EXPECT.rejected, `${rejected.length}`,
		`expected ${EXPECT.rejected}, got ${rejected.length}`);
	expect('inventory unknown', unknown.length === EXPECT.unknown, `${unknown.length}`,
		`expected ${EXPECT.unknown}, got ${unknown.length}`);
	expect('inventory total', rows.length === EXPECT.total, `${rows.length}`,
		`expected ${EXPECT.total}, got ${rows.length}`);
	expect('probe count', summary.probes === EXPECT.probes, `${summary.probes}`,
		`expected ${EXPECT.probes}, got ${summary.probes}`);
	expect('generic-probe handled numbers', generic.length === EXPECT.genericProbe,
		`${generic.length}`,
		`expected ${EXPECT.genericProbe} (all handled numbers must keep a bespoke probe ' +
		'spec, otherwise their evidence is silently generic), got ${generic.length}: ` +
		generic.map((r) => `${r.nr}:${r.name}`).join(' '));

	/* ---- 2. the coverage the gate exists to keep ----------------------- */
	expect('success+errno', successErrno.length === EXPECT.successErrno,
		`${successErrno.length}/78`,
		`expected ${EXPECT.successErrno}, got ${successErrno.length}: ` +
		successErrno.map((r) => r.nr).join(','));
	expect('errno-only', errnoOnly.length === EXPECT.errnoOnly, `${errnoOnly.length}`,
		`a number whose success path is broken: ` +
		errnoOnly.map((r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`).join(' '));
	expect('zero-hit', zeroHit.length === EXPECT.zeroHit, `${zeroHit.length}`,
		`no probe entered the branch: ` +
		zeroHit.map((r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`).join(' '));
	expect('no kernel trap', traps.length === 0,
		`0 traps`,
		`trapped: ${traps.map((r) => `${r.nr}:${r.name}`).join(' ')}`);
	expect('no bucket violation', bucketViolations.length === 0,
		'0 violations',
		`a non-handled number answered without -ENOSYS: ` +
		bucketViolations.map((r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`).join(' '));

	/* ---- 3. the explicit success-only allowlist ------------------------ */
	const outsideAllowlist = successOnly.filter((r) => !SUCCESS_ONLY_ALLOWLIST.has(r.nr));
	expect('success-only allowlist', outsideAllowlist.length === 0,
		`${successOnly.length} success-only, all allowlisted`,
		`success-only number(s) outside the allowlist — add an error-path probe or an ` +
		`allowlist entry with a reason: ` +
		outsideAllowlist.map((r) => `${r.nr}:${r.name}`).join(' '));
	expect('allowlist size', SUCCESS_ONLY_ALLOWLIST.size === EXPECT.allowlist,
		`${SUCCESS_ONLY_ALLOWLIST.size}`,
		`expected ${EXPECT.allowlist}, got ${SUCCESS_ONLY_ALLOWLIST.size}`);

	const gainedErrorPath = [];
	for (const [nr, entry] of SUCCESS_ONLY_ALLOWLIST) {
		const row = rows.find((r) => r.nr === nr);
		if (!expect(`allowlist nr ${nr} name`, row?.name === entry.name,
			`${nr}:${entry.name}`,
			`the x86-64 table/rows name ${nr} is ${row?.name}, allowlist says ${entry.name}`)) {
			continue;
		}
		expect(`allowlist nr ${nr} handled`, row?.bucket === 'handled', 'handled',
			`${nr} is ${row?.bucket}, the allowlist only covers handled numbers`);
		if (row && row.verdict === 'success+errno') gainedErrorPath.push(`${nr}:${entry.name}`);
	}
	if (gainedErrorPath.length) {
		emit(`PROGRESS: allowlist entry gained an error path (delete it from ` +
			`SUCCESS_ONLY_ALLOWLIST): ${gainedErrorPath.join(' ')}`);
	}

	/* ---- 4. P0-3: the honest refusals stay honest ---------------------- */
	for (const [nr, why] of MUST_STAY_ENOSYS) {
		expect(`refusal nr ${nr} in lx_reject_nr()`, sourceReject.has(nr),
			`source: rejected (${why.split(' — ')[0]})`,
			`${nr} is no longer rejected in abi/wasm-linux/impl.c6 (lx_reject_nr) — ` +
			'that silently changes the honest-refusal contract');
		expect(`refusal nr ${nr} not dispatched`, !sourceDispatch.has(nr) && !sourceForward.has(nr),
			'not in the dispatch/forward tables',
			`${nr} now has a semantic/arch-extra dispatch branch or a legacy forward — exactly the ` +
			'"looks like success" rewire §5.5 forbids');
		const row = rows.find((r) => r.nr === nr);
		expect(`refusal nr ${nr} returns -38`, row?.bucket === 'rejected' && row?.valid === -E.ENOSYS,
			`${nr}:${row?.name} = ${row ? errnoName(row.valid) : '?'}`,
			`${nr}:${row?.name} answered ${row ? errnoName(row.valid) : '?'} through the ` +
			'canonical entry, must be -ENOSYS(-38)');
	}
	expect('enosys-proven', enosysProven.length === EXPECT.enosysProven,
		`${enosysProven.length}`,
		`expected ${EXPECT.enosysProven} (12 rejected + 273 unknown), got ` +
		`${enosysProven.length}; not -38: ` +
		rows.filter((r) => r.bucket !== 'handled' && r.valid !== -E.ENOSYS)
			.map((r) => `${r.nr}:${r.name}=${errnoName(r.valid)}`).join(' '));

	/* ---- 5. the allowlist as a printed gap view (prototype --strict) ---- */
	emit('');
	emit(`allowlist (success-only: no error path by construction, ` +
		`${SUCCESS_ONLY_ALLOWLIST.size}):`);
	for (const [nr, entry] of SUCCESS_ONLY_ALLOWLIST) {
		const row = rows.find((r) => r.nr === nr);
		const code = row ? row.code : '?';
		emit(`  ${String(nr).padStart(3)} ${entry.name.padEnd(11)} ${code.padEnd(22)} ${entry.why}`);
	}
	emit('');
	emit(`must-stay-ENOSYS (${MUST_STAY_ENOSYS.size}):`);
	const refusals = [...MUST_STAY_ENOSYS.keys()];
	emit('  ' + refusals.map((nr) => `${nr}:${rows.find((r) => r.nr === nr)?.name}`).join(' '));
	emit('');

	if (strict) {
		/* Prototype `--strict` semantics: the remaining allowlist gaps are
		 * still gaps, so exit 1 and list them. This mode is a report, the CI
		 * gate runs without it. */
		const gaps = successOnly;
		emit(`--strict: allowlist gaps (still success-only): ${gaps.length}`);
		for (const r of gaps) emit(`  gap ${r.nr}:${r.name} ${r.code}`);
		if (gaps.length) {
			failures.push(`--strict: ${gaps.length} allowlist gap(s) remain`);
		}
	}

	const seconds = Number(process.hrtime.bigint() - started) / 1e9;
	const summaryLine = `success+errno=${successErrno.length} success-only=${successOnly.length} ` +
		`errno-only=${errnoOnly.length} zero-hit=${zeroHit.length} ` +
		`enosys-proven=${enosysProven.length} allowlist=${SUCCESS_ONLY_ALLOWLIST.size}`;
	emit(`matrix: ${summaryLine}`);
	emit(`checks=${checked} failures=${failures.length} wall=${seconds.toFixed(2)}s`);
	if (failures.length) {
		for (const f of failures) emit(`FAIL ${f}`);
		emit(FAIL_LINE);
		process.exit(1);
	}
	emit(PASS_LINE);
}

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
	console.log('usage: node tools/wasm-linux-abi/check-linux-syscall-errors.mjs ' +
		'[c6os.wasm] [--strict] [--json]');
	process.exit(0);
}
try {
	main(argv);
} catch (err) {
	console.log(`FAIL ${err.message}`);
	console.log(FAIL_LINE);
	process.exit(2);
}
