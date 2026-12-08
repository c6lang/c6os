#!/usr/bin/env node
/*
 * check-heavy-run-node.mjs — the heavy-run gate, tested.
 *
 * `tools/ci/heavy-run.mjs` is what keeps two memory-heavy suites from
 * running at once (docs/c6os-x4d-real-process.md, 内存预算).  A gate that
 * silently stops locking is worse than no gate, so this file drives the real
 * tool as a child process and pins:
 *
 *   1. mutex     — two concurrent instances: the second exits 75 at once
 *                  and never starts its command;
 *   2. release   — after the holder exits (status 0) the lock is gone and
 *                  the next run works;
 *   3. passthru  — a non-zero child status comes back unchanged and the
 *                  lock is still cleaned up;
 *   4. --max     — a malformed cap is a usage error (exit 2, no child);
 *   5. report    — every run prints peak RSS / wall / rc;
 *   6. stale     — a dead holder's lock is reclaimed instead of deadlocking
 *                  the machine forever.
 *
 * TMPDIR is a private temp dir, so this never touches a real heavy run's
 * lock; HEAVY_RUN_FORCE_PLAIN=1 keeps the legs fast, and the last leg runs
 * the real backend (systemd-run when the host has it, plain otherwise).
 *
 * Run: node tools/ci/check-heavy-run-node.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TOOL = path.join(HERE, 'heavy-run.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-run-test-'));
const LOCK = path.join(TMP, 'c6os-heavy.lock');
const CHILD = path.join(TMP, 'child.mjs');

/* The wrapped command: announce itself, optionally live a while, optionally
 * take some RSS, then exit with a chosen status. */
fs.writeFileSync(CHILD, `
import fs from 'node:fs';
const [marker, sleepMs, exitCode, rss] = process.argv.slice(2);
fs.writeFileSync(marker, String(process.pid));
const blocks = rss === 'rss' ? [] : null;
if (blocks) for (let i = 0; i < 4e6; i += 1) blocks.push(i);
const ms = Number(sleepMs);
if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
if (blocks) console.log('allocated ' + blocks.length + ' numbers');
process.exit(Number(exitCode));
`.trimStart());

let failures = 0;
function check(label, ok, detail) {
	if (ok) {
		console.log('ok   - ' + label);
		return true;
	}
	failures += 1;
	console.log('FAIL - ' + label + (detail ? '  [' + detail + ']' : ''));
	return false;
}

function tool(args, env = {}) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [TOOL, ...args], {
			cwd: REPO,
			env: {
				...process.env,
				TMPDIR: TMP,
				HEAVY_RUN_FORCE_PLAIN: '1',
				...env,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let out = '';
		let err = '';
		child.stdout.on('data', (chunk) => { out += chunk; });
		child.stderr.on('data', (chunk) => { err += chunk; });
		child.on('close', (code, signal) => resolve({ code, signal, out, err }));
	});
}

const run = (marker, sleepMs, exitCode, extra, env) => tool(
	['--max', '1G', '--', process.execPath, CHILD, marker, sleepMs, exitCode,
		...(extra ? [extra] : [])], env);

async function waitFor(pred, ms) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (pred()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
}

function marker(name) {
	return path.join(TMP, name + '.marker');
}

function peakMiB(out) {
	const m = /\[heavy\] peak RSS ([\d.]+) MiB/.exec(out);
	return m ? Number(m[1]) : NaN;
}

/* ---- 1. mutex: two heavy runs at once ---------------------------------- */
const aMarker = marker('a');
const a = run(aMarker, '1500', '0');
const started = await waitFor(() => fs.existsSync(aMarker), 5000);
check('the holder starts its command', started);
check('the holder holds the lock while it runs', fs.existsSync(LOCK));
let held = null;
try {
	held = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
} catch {
	held = null;
}
check('the lock body carries the holder pid',
	!!held && Number.isInteger(held.pid) && held.pid > 0,
	JSON.stringify(held));
check('the lock body carries a parseable start time',
	!!held && Number.isFinite(Date.parse(held.started)),
	held && held.started);

const bMarker = marker('b');
const bStarted = Date.now();
const b = await run(bMarker, '0', '0');
const bMs = Date.now() - bStarted;
check('a second run is refused with rc 75', b.code === 75, 'rc ' + b.code);
check('the refusal names the running pid',
	!!held && b.err.includes('pid=' + held.pid), JSON.stringify(b.err));
check('the refusal says why, in the documented words',
	/另一个重活正在跑/.test(b.err), JSON.stringify(b.err));
check('the refused run never starts its command', !fs.existsSync(bMarker));
/* the holder lives 1.5 s, so a run that queued would need >= 1 s here */
check('the refusal does not wait for the holder', bMs < 1000, bMs + ' ms');

const aDone = await a;
check('the holder itself finishes normally', aDone.code === 0,
	'rc ' + aDone.code);
check('the lock is gone once the holder exits', !fs.existsSync(LOCK));

/* ---- 2. the next run works, and reports what it cost ------------------- */
const cMarker = marker('c');
const c = await run(cMarker, '400', '0', 'rss');
check('a run after the lock is released succeeds', c.code === 0,
	'rc ' + c.code + ' ' + JSON.stringify(c.err));
check('and its command really ran', fs.existsSync(cMarker));
check('the lock is released again', !fs.existsSync(LOCK));
check('the report prints peak RSS', Number.isFinite(peakMiB(c.out)),
	JSON.stringify(c.out));
check('peak RSS is measured, not a placeholder', peakMiB(c.out) >= 16,
	peakMiB(c.out) + ' MiB');
check('the report prints wall time', /\[heavy\] wall [\d.]+ s/.test(c.out));
check('the report prints the exit status', /\[heavy\] rc 0/.test(c.out));

/* ---- 3. a failing child: status through, lock cleaned ----------------- */
const dMarker = marker('d');
const d = await run(dMarker, '0', '3');
check('a non-zero command status is passed through', d.code === 3,
	'rc ' + d.code);
check('the report names it too', /\[heavy\] rc 3/.test(d.out),
	JSON.stringify(d.out));
check('the lock is cleaned up after a failure', !fs.existsSync(LOCK));

/* ---- 4. a malformed cap is a usage error, before any command ---------- */
const badMarker = marker('bad');
for (const bad of ['banana', '0', '', '12Q', '-1G']) {
	const r = await tool(['--max', bad, '--', process.execPath, CHILD,
		badMarker, '0', '0']);
	check('--max ' + JSON.stringify(bad) + ' is refused with rc 2',
		r.code === 2, 'rc ' + r.code + ' ' + JSON.stringify(r.err));
}
check('a refused --max starts no command', !fs.existsSync(badMarker));
const missing = await tool(['--', process.execPath, CHILD, badMarker,
	'0', '0']);
check('a missing --max is refused with rc 2', missing.code === 2,
	'rc ' + missing.code);
check('a missing command is refused with rc 2',
	(await tool(['--max', '1G'])).code === 2);
check('no lock is left behind by a usage error', !fs.existsSync(LOCK));

/* ---- 5. a dead holder is reclaimed, not waited on --------------------- */
const deadPid = await new Promise((resolve) => {
	const c = spawn(process.execPath, ['-e', 'process.exit(0)']);
	c.on('close', () => resolve(c.pid));
});
fs.writeFileSync(LOCK, JSON.stringify({ pid: deadPid,
	started: new Date().toISOString() }) + '\n');
const eMarker = marker('e');
const e = await run(eMarker, '0', '0');
check('a dead holder does not block the next run', e.code === 0,
	'rc ' + e.code + ' ' + JSON.stringify(e.err));
check('the reclaim is reported with the dead pid',
	e.err.includes('回收死锁') && e.err.includes('pid=' + deadPid),
	JSON.stringify(e.err));
check('the lock is cleaned up after a reclaim', !fs.existsSync(LOCK));

/* ---- 6. the real backend (systemd-run here, plain on a host without it) */
const fMarker = marker('f');
const f = await run(fMarker, '0', '0', '', { HEAVY_RUN_FORCE_PLAIN: '' });
check('the production backend runs the command', f.code === 0 &&
	fs.existsSync(fMarker), 'rc ' + f.code + ' ' + JSON.stringify(f.err));
check('the production backend reports a cap line',
	/\[heavy\] cap /.test(f.out), JSON.stringify(f.out));
check('the production backend releases the lock', !fs.existsSync(LOCK));

/* ---- summary ---------------------------------------------------------- */
fs.rmSync(TMP, { recursive: true, force: true });
if (failures) {
	console.log('\nFAIL: heavy-run gate (' + failures + ' failing check' +
		(failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('\nPASS: heavy-run gate (mutex, release, passthrough, --max, ' +
	'report, stale reclaim)');