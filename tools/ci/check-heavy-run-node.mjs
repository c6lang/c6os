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
 * The RSS legs are timing-sensitive by construction: the plain backend
 * measures a peak by sampling the child's /proc/<pid>/status VmHWM while that
 * child is alive (heavy-run.mjs SAMPLE_MS), and the high-water mark dies with
 * the process — a reaped child has no /proc entry and an unreaped zombie
 * keeps `State` but no VmHWM, and node exposes getrusage(RUSAGE_SELF) only,
 * so there is no after-the-fact read to fall back on.  A real heavy suite
 * lives for minutes, so the sampler always sees it; the synthetic job here
 * must model that instead of dying inside the first interval (which is what
 * it did: on a fast CI runner it was reaped between two samples and every
 * peak collapsed to node's startup RSS).  RSS_HOLD_MS is therefore derived
 * from the tool's own interval and asserted below.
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

/* The wrapped command: announce itself, optionally take some RSS, hold it
 * for the requested time, then exit with a chosen status.  The allocation is
 * kept referenced across the hold on purpose: VmHWM only stops growing when
 * the pages are released, so a sampler that runs during the hold sees the
 * peak (see RSS_HOLD_MS below). */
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

/* How long a synthetic heavy job must hold its peak: many times the interval
 * the tool samples at, read out of the tool itself so the two numbers cannot
 * drift apart.  Twelve intervals means a runner would have to starve the
 * tool's timer twelve times in a row to miss the peak — and a timer starved
 * that badly would also make the `wall` figure meaningless. */
const SAMPLE_MS = Number(
	(/^const SAMPLE_MS = (\d+);/m.exec(fs.readFileSync(TOOL, 'utf8')) ||
		[])[1]);
const RSS_HOLD_MS = Number.isFinite(SAMPLE_MS) && SAMPLE_MS > 0
	? SAMPLE_MS * 12
	: 1200;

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

/* Checked before any leg runs: the RSS legs are only meaningful if the
 * synthetic job outlives the sampler, so a later change to either the tool's
 * interval or this hold fails here with the reason instead of flaking on a
 * fast host. */
check('the synthetic heavy job outlives the sampler interval',
	Number.isFinite(SAMPLE_MS) && RSS_HOLD_MS >= SAMPLE_MS * 10,
	RSS_HOLD_MS + ' ms hold vs ' + SAMPLE_MS + ' ms sample interval');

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
const c = await run(cMarker, String(RSS_HOLD_MS), '0', 'rss');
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

/* ---- 4b. --max-rss: the budget assertion ------------------------------
 *
 * Off by default (a cap that fired on every suite would make the gate flaky),
 * so the legs below pass it explicitly: over the threshold the run must exit
 * 99 AND say what it measured, under it the child's own status passes through
 * unchanged.  A malformed value is a usage error before any child starts.
 * Every allocating leg holds its peak for RSS_HOLD_MS, so the number the tool
 * judges is a measured peak and not whatever the sampler happened to catch. */
const rssOverMarker = marker('rss-over');
const rssOver = await tool(['--max', '1G', '--max-rss', '16', '--',
	process.execPath, CHILD, rssOverMarker, String(RSS_HOLD_MS), '0', 'rss']);
check('a run over --max-rss exits 99', rssOver.code === 99,
	'rc ' + rssOver.code + ' ' + JSON.stringify(rssOver.out.slice(-200)));
check('the over-budget report names the measured peak and the threshold',
	/\[heavy\] rss over: peak [\d.]+ MiB > --max-rss 16 MiB/.test(rssOver.out),
	JSON.stringify(rssOver.out));
check('the measured peak in that line is the real one',
	peakMiB(rssOver.out) > 16, peakMiB(rssOver.out) + ' MiB');
check('the rss cap is announced up front',
	/\[heavy\] rss cap 16 MiB \(--max-rss\)/.test(rssOver.out),
	JSON.stringify(rssOver.out.slice(0, 200)));
check('the command really ran before the budget was judged',
	fs.existsSync(rssOverMarker));
check('the lock is released after an over-budget run',
	!fs.existsSync(LOCK));

const rssUnderMarker = marker('rss-under');
const rssUnder = await tool(['--max', '1G', '--max-rss', '4000', '--',
	process.execPath, CHILD, rssUnderMarker, String(RSS_HOLD_MS), '0',
	'rss']);
check('a run under --max-rss passes the child status through',
	rssUnder.code === 0, 'rc ' + rssUnder.code);
check('an under-budget run prints no over line',
	!/rss over:/.test(rssUnder.out), JSON.stringify(rssUnder.out));
const rssPassMarker = marker('rss-pass');
const rssPass = await tool(['--max', '1G', '--max-rss=4000', '--',
	process.execPath, CHILD, rssPassMarker, '0', '3']);
check('a non-zero child status still passes through under the budget',
	rssPass.code === 3, 'rc ' + rssPass.code);
check('--max-rss=<MB> is accepted as one argument', rssPass.code === 3
	&& /rss cap 4000 MiB/.test(rssPass.out), JSON.stringify(rssPass.out));
const rssBadMarker = marker('rss-bad');
for (const bad of ['banana', '0', '-5', '1.5', '']) {
	const r = await tool(['--max', '1G', '--max-rss', bad, '--',
		process.execPath, CHILD, rssBadMarker, '0', '0']);
	check('--max-rss ' + JSON.stringify(bad) + ' is refused with rc 2',
		r.code === 2, 'rc ' + r.code + ' ' + JSON.stringify(r.err));
}
check('a refused --max-rss starts no command', !fs.existsSync(rssBadMarker));

/* ---- 4c. a job too short to be sampled says so, and still passes ------
 *
 * The sampler can only see a job that outlives one interval, so a sub-window
 * job's peak is a lower bound.  The tool must say that in one `note:` line
 * and change nothing else: the status stays the child's, and an under-budget
 * run does not become a failure.  `/bin/true` is used rather than a node
 * child on purpose — node's own startup can approach a sample window on a
 * loaded runner, and this leg has to be far below it to mean anything. */
const hasTrue = fs.existsSync('/bin/true');
const short = await tool(['--max', '1G', '--max-rss', '16', '--',
	hasTrue ? '/bin/true' : process.execPath, ...(hasTrue ? [] : ['-e', '0'])]);
check('a job too short to sample still passes under its budget',
	short.code === 0, 'rc ' + short.code + ' ' + JSON.stringify(short.out));
check('the report flags a sub-window peak as a lower bound',
	new RegExp('\\[heavy\\] note: job shorter than one sample window \\(' +
		SAMPLE_MS + ' ms\\), peak RSS is a lower bound').test(short.out),
	JSON.stringify(short.out));
check('the lower-bound note is a note, not a budget failure',
	!/rss over:/.test(short.out) && /\[heavy\] rc 0/.test(short.out),
	JSON.stringify(short.out));
check('the note is absent once the job outlives the window',
	!/note: job shorter than one sample window/.test(c.out),
	JSON.stringify(c.out));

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
	'--max-rss budget, report, stale reclaim)');