#!/usr/bin/env node
/*
 * Job-control gate for the wasm32 Linux host.
 *
 *   node tools/wasm-linux/check-job-control.mjs
 *
 * `cmd & wait` used to wedge the guest session forever: BusyBox ash's
 * waitproc() re-tests wait4(-1, WNOHANG) after every child, and the host
 * answered that *second* call -- the one with no un-reaped child left -- with
 * 0 ("children exist, none changed state") instead of -ECHILD.  ash therefore
 * believed a job was still pending, waited for a SIGCHLD that could never
 * arrive and spun between wait4 and sigsuspend forever.  The fix has two
 * parts: wait4 without a reportable child is -ECHILD (Linux semantics), and
 * rt_sigsuspend() really suspends/resumes instead of returning -ENOSYS.
 *
 * This gate runs the real tools/wasm-linux/linux-host.mjs (the same module the
 * page bundles) against the real BusyBox, in one child process per scenario so
 * a wedge is a clean FAIL (bounded by SPAWN_TIMEOUT_MS) instead of a hung gate.
 * Covered:
 *
 *   1 and-wait     `sleep 0.2 & wait` / `sleep 1 & wait` / `true & wait`
 *                  all reach the next command and wait reports 0;
 *   2 and-wait-pid `wait $!` returns the child's real status (7), `$!` names
 *                  the forked child (alive in /proc, distinct from $$), and
 *                  the pid is gone (kill(pid,0)=ESRCH, /proc/<pid> ENOENT)
 *                  once it has been reaped;
 *   3 two-jobs     two background children at once: distinct pids, both
 *                  waitable, both gone afterwards;
 *   4 exit-with-job a nested shell exits while its background child is still
 *                  live; the caller continues and the session does not hang;
 *   5 jobs         the image has no `jobs` builtin and no `jobs` applet, and
 *                  `kill %1` cannot be resolved by the external kill applet,
 *                  so both must fail *explicitly* (never silently succeed and
 *                  never hang).  This pins the guest limitation; if a rebuilt
 *                  image grows the ash job-control builtins, update this gate
 *                  and web/alpine/README.md instead of relaxing the check;
 *   6 outliving    the root shell exits with a background job still queued:
 *                  runWasm() returns the shell's status promptly, and the
 *                  abandoned job never runs (it stays a record in
 *                  host.processes, so it cannot print).
 *
 * Nothing here is a scripted transcript: every assertion reads bytes the guest
 * itself wrote or the status runWasm() really returned.  The gate prints
 * PASS <n> checks on success and exits 0; any failed check prints FAIL and
 * exits 1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const HOST_JS = path.join(HERE, 'linux-host.mjs');
const SH_ASYNC = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
/* The committed image the page serves: the same BusyBox build the browser
 * session runs, so a gate built on it reproduces page behaviour exactly.  The
 * applet symlinks (bin/sh, ...) are described by image.json, not checked in, so
 * the child materializes a throwaway root with them (see makeGuestRoot). */
const IMAGE_DIR = path.join(REPO_ROOT, 'web', 'alpine', 'image');
const IMAGE_BUSYBOX = path.join(IMAGE_DIR, 'bin', 'busybox');

const CHILD_FLAG = '--child';
const SPAWN_TIMEOUT_MS = 120000;
const GUEST_ENV = { PATH: '/bin:/usr/bin', HOME: '/home/user' };

let checks = 0;

function fail(message) {
	console.error('FAIL: wasm-linux job-control: ' + message);
	process.exit(1);
}

function check(ok, name, detail) {
	checks++;
	if (!ok) fail(name + (detail === undefined ? '' : ' (' + detail + ')'));
}

/* ---- child mode: run one scenario in this process ----------------------- */

function findBusybox() {
	for (const candidate of [SH_ASYNC, IMAGE_BUSYBOX]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

/* A throwaway guest root with bin/busybox + the applet symlinks the image
 * manifest describes.  The image ships only regular files because the applet
 * symlinks are manifest entries, so the gate cannot use web/alpine/image as a
 * root directly; /usr/bin/apk and /repo/wasm are not needed here. */
function makeGuestRoot() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-jobctl-'));
	for (const dir of ['bin', 'proc', 'tmp', 'dev', 'home/user']) {
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	}
	const source = findBusybox();
	if (!source) {
		fs.rmSync(root, { recursive: true, force: true });
		return null;
	}
	fs.copyFileSync(source, path.join(root, 'bin', 'busybox'));
	fs.chmodSync(path.join(root, 'bin', 'busybox'), 0o755);
	fs.symlinkSync('busybox', path.join(root, 'bin', 'sh'));
	return root;
}

async function childMain() {
	const id = process.argv[3];
	const scenario = SCENARIOS.find((s) => s.id === id);
	if (!scenario) fail('unknown scenario ' + id);
	const root = makeGuestRoot();
	if (!root) {
		fail('no BusyBox to run: build build/wasm-linux/sh-async.wasm with ' +
			'tools/wasm-linux/build-busybox.sh, or check out web/alpine/image/bin/busybox');
	}
	const { runWasm } = await import(pathToFileURL(HOST_JS).href);
	const sink = {};
	let rc = 1;
	try {
		rc = runWasm(path.join(root, 'bin', 'sh'), {
			root,
			argv: ['sh', '-c', scenario.script],
			env: GUEST_ENV,
			verbose: false,
			hostSink: sink,
		});
	} finally {
		const host = sink.host;
		/* Diagnostics the parent asserts on: what the process table looks like
		 * when runWasm has already returned, i.e. after the session ended. */
		const records = [];
		if (host && host.processes) {
			for (const p of host.processes.values()) {
				records.push({
					pid: p.pid,
					state: p.state,
					reaped: p.reaped === true,
					exec: (p.argv && p.argv[0]) || p.execPath || '?',
				});
			}
		}
		fs.rmSync(root, { recursive: true, force: true });
		process.stdout.write('\n__rc=' + rc + '\n');
		process.stdout.write('__records=' + JSON.stringify(records) + '\n');
	}
}

/* ---- parent mode: spawn each scenario and assert on real bytes --------- */

function runScenario(id) {
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), CHILD_FLAG, id], {
		timeout: SPAWN_TIMEOUT_MS,
		encoding: 'utf8',
		maxBuffer: 8 * 1024 * 1024,
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
	const timedOut = result.error && result.error.code === 'ETIMEDOUT';
	const stdout = result.stdout ?? '';
	const stderr = result.stderr ?? '';
	if (timedOut) {
		fail(id + ' wedged: no result after ' + SPAWN_TIMEOUT_MS + ' ms (the ' +
			'cmd & wait hang).  Transcript so far:\n' + stdout + stderr);
	}
	if (result.error) fail(id + ' could not be spawned: ' + result.error.message);
	check(result.status === 0, id + ' child exited ' + result.status, stderr);
	check(!/(^|\n)\s+at\s/.test(stderr), id + ' host reported a JS stack trace:\n' + stderr);
	const rc = /__rc=(-?\d+)/.exec(stdout);
	check(rc, id + ' child did not report the guest exit status');
	const records = /__records=(\[.*\])/.exec(stdout);
	check(records, id + ' child did not report the final process table');
	return {
		/* The guest's own stdout and stderr, as bytes: BusyBox writes shell
		 * diagnostics (`jobs: not found`) to fd 2, and both streams are real
		 * guest writes through the host's fd table. */
		out: stdout + '\n' + stderr,
		stdout,
		stderr,
		rc: Number(rc[1]),
		records: JSON.parse(records[1]),
	};
}

function expectMatch(run, id, pattern, name) {
	const m = pattern.exec(run.out);
	check(m, id + ': ' + name + ' is missing from the transcript:\n' + run.out);
	return m;
}

function expectValue(run, id, key, expected) {
	const m = expectMatch(run, id, new RegExp('(?:^|\\n)' + key + '=(\\S+)', 'm'),
		key + ' was not printed');
	check(m[1] === String(expected), id + ': ' + key + ' was ' + m[1] +
		', expected ' + expected + '\n' + run.out);
	return m[1];
}

const SCENARIOS = [
	{
		/* The exact reproduction from the bug report, plus the two shapes that
		 * used to wedge the same way.  Each `wait` must return before the next
		 * command runs, so the last marker is the proof of no wedge. */
		id: 'and-wait',
		script: [
			'sleep 0.2 & wait; echo "s1=$?"',
			'sleep 1 & wait; echo "s2=$?"',
			'true & wait; echo "s3=$?"',
			'echo done-and-wait',
		].join('\n'),
	},
	{
		/* `wait $!` must report the child's own status, and $! must be the pid
		 * the fork really produced: alive in /proc while it exists, ESRCH and
		 * ENOENT after the reap. */
		id: 'and-wait-pid',
		script: [
			"sh -c 'exit 7' & wait $!; echo \"status=$?\"",
			'sleep 1 & p=$!; echo "pid=$p"',
			'echo "self=$$"',
			'kill -0 "$p"; echo "probe=$?"',
			/* No test/[ applet in this image, so presence checks use ls and
			 * case (both real applets/builtins of this BusyBox). */
			'ls -d "/proc/$p" >/dev/null 2>&1; echo "procdir=$?"',
			'case "$p" in "$$") echo same-pid;; *) echo distinct-ok;; esac',
			'wait "$p"; echo "reaped=$?"',
			'kill -0 "$p" 2>/dev/null; echo "gone=$?"',
			'case "$(ls -d "/proc/$p" 2>/dev/null)" in "") echo nodir-ok;; ' +
				'*) echo nodir-stale;; esac',
			'echo done-and-wait-pid',
		].join('\n'),
	},
	{
		/* Two live jobs at once: both pids distinct and addressable, one wait
		 * reaps both, and neither survives it. */
		id: 'two-jobs',
		script: [
			'sleep 1 & a=$!',
			'sleep 1 & b=$!',
			'echo "a=$a"',
			'echo "b=$b"',
			'kill -0 "$a"; echo "a-live=$?"',
			'kill -0 "$b"; echo "b-live=$?"',
			'wait; echo "waited=$?"',
			'kill -0 "$a" 2>/dev/null; echo "a-gone=$?"',
			'kill -0 "$b" 2>/dev/null; echo "b-gone=$?"',
			'echo done-two-jobs',
		].join('\n'),
	},
	{
		/* A nested shell exits while its own background child is still queued;
		 * the caller keeps running and the abandoned job is not waited for. */
		id: 'exit-with-job',
		script: [
			'sh -c \'sleep 5 & echo "inner=$!"; echo inner-done\'',
			'echo "outer=$?"',
			'echo done-exit-with-job',
		].join('\n'),
	},
	{
		/* Honest guest limitations, pinned: no ash job-control builtins in this
		 * image and a kill applet that cannot resolve %1.  What must work is the
		 * host mechanism behind it -- kill(pid, 0) and kill(pid, SIGTERM). */
		id: 'jobs',
		script: [
			'jobs; echo "jobs=$?"',
			'sleep 1 & p=$!',
			'jobs; echo "jobs2=$?"',
			'kill %1; echo "pct=$?"',
			'kill -0 "$p"; echo "probe=$?"',
			'kill "$p"; echo "pidkill=$?"',
			'wait "$p"; echo "status=$?"',
			'kill -0 "$p" 2>/dev/null; echo "gone=$?"',
			'echo done-jobs',
		].join('\n'),
	},
	{
		/* The root shell itself exits with a queued background job.  runWasm
		 * must return the shell's status promptly, and the abandoned job must
		 * never run again -- if it did, it would print orphan-ran. */
		id: 'outliving',
		script: 'sh -c "echo orphan-ran" & echo bye-outliving',
	},
];

/* ---- assertions per scenario ------------------------------------------- */

function assertAndWait() {
	const run = runScenario('and-wait');
	expectMatch(run, 'and-wait', /done-and-wait/, 'done-and-wait');
	expectValue(run, 'and-wait', 's1', 0);
	expectValue(run, 'and-wait', 's2', 0);
	expectValue(run, 'and-wait', 's3', 0);
	check(run.rc === 0, 'and-wait: guest shell exited ' + run.rc);
}

function assertAndWaitPid() {
	const run = runScenario('and-wait-pid');
	expectValue(run, 'and-wait-pid', 'status', 7);
	const pid = Number(expectMatch(run, 'and-wait-pid', /(?:^|\n)pid=(\d+)/m, 'pid')[1]);
	const self = Number(expectMatch(run, 'and-wait-pid', /(?:^|\n)self=(\d+)/m, 'self=$$')[1]);
	check(pid > 1, 'and-wait-pid: $! is not a real pid (' + pid + ')');
	check(self === 1, 'and-wait-pid: the root shell is not pid 1 ($$=' + self + ')');
	check(pid !== self, 'and-wait-pid: $! named the shell itself (' + pid + ')');
	for (const [key, value] of [
		['probe', 0], // kill(pid, 0) on a live child succeeds
		['procdir', 0], // /proc/<pid> exists while the child is live
		['reaped', 0],
		['gone', 1], // ESRCH: the reaped pid is gone
	]) {
		expectValue(run, 'and-wait-pid', key, value);
	}
	expectMatch(run, 'and-wait-pid', /distinct-ok/, 'the $! pid equalled $$');
	expectMatch(run, 'and-wait-pid', /nodir-ok/, 'a stale /proc/<pid> entry survived the reap');
	check(!/nodir-stale|same-pid/.test(run.out),
		'and-wait-pid: /proc/<pid> or pid identity is wrong after the reap');
	expectMatch(run, 'and-wait-pid', /done-and-wait-pid/, 'done-and-wait-pid');
	check(run.rc === 0, 'and-wait-pid: guest shell exited ' + run.rc);
}

function assertTwoJobs() {
	const run = runScenario('two-jobs');
	const a = Number(expectMatch(run, 'two-jobs', /(?:^|\n)a=(\d+)/m, 'a=$!')[1]);
	const b = Number(expectMatch(run, 'two-jobs', /(?:^|\n)b=(\d+)/m, 'b=$!')[1]);
	check(a > 1 && b > 1, 'two-jobs: background pids are not real (' + a + ', ' + b + ')');
	check(a !== b, 'two-jobs: both background jobs got pid ' + a);
	for (const [key, value] of [
		['a-live', 0], ['b-live', 0], ['waited', 0], ['a-gone', 1], ['b-gone', 1],
	]) {
		expectValue(run, 'two-jobs', key, value);
	}
	expectMatch(run, 'two-jobs', /done-two-jobs/, 'done-two-jobs');
	check(run.rc === 0, 'two-jobs: guest shell exited ' + run.rc);
}

function assertExitWithJob() {
	const run = runScenario('exit-with-job');
	const inner = Number(expectMatch(run, 'exit-with-job', /(?:^|\n)inner=(\d+)/m, 'inner=$!')[1]);
	check(inner > 1, 'exit-with-job: the nested background pid is not real (' + inner + ')');
	expectMatch(run, 'exit-with-job', /inner-done/, 'the nested shell did not finish');
	expectValue(run, 'exit-with-job', 'outer', 0);
	expectMatch(run, 'exit-with-job', /done-exit-with-job/, 'done-exit-with-job');
	check(run.rc === 0, 'exit-with-job: guest shell exited ' + run.rc);
	// The abandoned job must not have been reaped by anybody.
	const live = run.records.filter((r) => !r.reaped && r.pid !== 1);
	check(live.length >= 1, 'exit-with-job: the abandoned background child left no ' +
		'record at all (it should stay until someone waits for it)');
}

function assertJobs() {
	const run = runScenario('jobs');
	// `jobs` really is unavailable in this image: ash was built without the
	// job-control builtins and no jobs applet exists.  Explicit failure only.
	expectValue(run, 'jobs', 'jobs', 127);
	expectValue(run, 'jobs', 'jobs2', 127);
	expectMatch(run, 'jobs', /jobs: not found/, 'the `jobs: not found` diagnostic');
	// `kill %1` is rejected by the external kill applet, which has no shell
	// job table to resolve %1 against.  It must fail, not silently do nothing.
	expectValue(run, 'jobs', 'pct', 1);
	expectMatch(run, 'jobs', /invalid number|no such process/,
		'the `kill %1` diagnostic');
	// ... while the host mechanism it stands for does work.
	expectValue(run, 'jobs', 'probe', 0);
	expectValue(run, 'jobs', 'pidkill', 0);
	expectValue(run, 'jobs', 'status', 143); // SIGTERM -> 128 + 15
	expectValue(run, 'jobs', 'gone', 1);
	expectMatch(run, 'jobs', /done-jobs/, 'done-jobs');
	check(run.rc === 0, 'jobs: guest shell exited ' + run.rc);
}

function assertOutliving() {
	const run = runScenario('outliving');
	expectMatch(run, 'outliving', /bye-outliving/, 'the shell never reached its last command');
	check(run.rc === 0, 'outliving: runWasm returned ' + run.rc + ' for a shell that ' +
		'exited 0 with a queued job');
	// The abandoned job is still a record (nobody reaped it) and, because no
	// pump runs after runWasm() returns, it never executed.
	check(!/orphan-ran/.test(run.out), 'outliving: the abandoned background job ran after ' +
		'the shell exited (it must stay queued, not be advanced)');
	const orphans = run.records.filter((r) => r.pid !== 1 && !r.reaped);
	check(orphans.length === 1, 'outliving: expected exactly one abandoned record, saw ' +
		JSON.stringify(run.records));
	check(orphans[0].state === 'runnable', 'outliving: the abandoned record is ' +
		orphans[0].state + ', expected runnable');
}

/* ---- main --------------------------------------------------------------- */

if (process.argv[2] === CHILD_FLAG) {
	await childMain();
} else {
	const busybox = findBusybox();
	if (!busybox) {
		fail('no BusyBox available: build build/wasm-linux/sh-async.wasm with ' +
			'tools/wasm-linux/build-busybox.sh, or check out web/alpine/image/bin/busybox');
	}
	console.log('guest busybox: ' + path.relative(REPO_ROOT, busybox));
	assertAndWait();
	assertAndWaitPid();
	assertTwoJobs();
	assertExitWithJob();
	assertJobs();
	assertOutliving();
	console.log('PASS ' + checks + ' checks');
}
