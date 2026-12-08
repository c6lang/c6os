#!/usr/bin/env node
/*
 * heavy-run.mjs — the one way to start a memory-heavy job.
 *
 * A guest/agent suite needs GBs of RSS (docs/c6os-x4d-real-process.md 内存
 * 预算): two at once push a 64 GB box into swap, and `ulimit -v` cannot
 * bound a wasm guest (V8 reserves a huge virtual range, so a small -v makes
 * `new WebAssembly.Instance()` throw before any real RAM is used).
 *
 *   mutex  — $TMPDIR/c6os-heavy.lock, O_EXCL, pid+start inside; a live
 *            holder exits 75 at once, a dead one is reclaimed.
 *   cap    — systemd-run --user --scope -p MemoryMax=<--max> when that
 *            works here, a plain spawn otherwise.
 *   report — peak RSS / wall / rc, so a log says what the job cost.  A job
 *            that dies inside one sampling window (wall < SAMPLE_MS) was
 *            never seen at its peak, so the run also prints a `note:` line
 *            saying that figure is a lower bound; the note never touches the
 *            exit status.
 *   assert — optional `--max-rss <MB>`: the job's peak RSS must stay under
 *            that many MiB, or the run exits 99 after the child is gone.  Off
 *            by default (a cap that silently fired on every suite would turn
 *            a measurement into a flaky gate); a suite whose budget is known
 *            states it, and the log then carries the number that broke.
 *
 * Usage: node tools/ci/heavy-run.mjs --max 12G [--max-rss 1200] -- \
 *            node <test.mjs> [args...]
 * Env: TMPDIR (lock dir), HEAVY_RUN_FORCE_PLAIN=1 (skip systemd-run).
 * Exit: the command's status (137 = OOM kill), 75 = lock held, 2 = usage,
 *       99 = the run finished but its peak RSS passed --max-rss.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EX_TEMPFAIL = 75;
const EX_USAGE = 2;
const EX_RSS = 99;
const LOCK_NAME = 'c6os-heavy.lock';
const SAMPLE_MS = 100;
const UNITS = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

function die(msg) {
	process.stderr.write('[heavy] ' + msg + '\n');
	process.exit(EX_USAGE);
}

function parseMax(text) {
	const m = /^([0-9]+(?:\.[0-9]+)?)([KMG])?B?$/i.exec(String(text || ''));
	if (!m) die('--max "' + text + '" is not a size (e.g. 12G, 512M)');
	const unit = (m[2] || '').toUpperCase();
	const n = Number(m[1]);
	if (!(n > 0)) die('--max "' + text + '" must be greater than zero');
	return { max: n + unit, bytes: n * UNITS[unit] };
}

/* `--max-rss` is a plain MiB count: it is an assertion about this suite's
 * budget, not a cgroup size, so it takes no unit suffix and no fraction. */
function parseMaxRss(text) {
	if (!/^[0-9]+$/.test(String(text || ''))) {
		die('--max-rss "' + text + '" is not a whole number of MiB (e.g. 1200)');
	}
	const mib = Number(text);
	if (!(mib > 0)) die('--max-rss "' + text + '" must be greater than zero');
	return mib;
}

function readLock(file) {
	let held = null;
	try { held = JSON.parse(String(fs.readFileSync(file))); } catch {}
	return held && Number.isInteger(held.pid) && held.pid > 0 ? held : null;
}

function alive(pid) {
	try { process.kill(pid, 0); } catch (err) { return err.code === 'EPERM'; }
	return true;
}

function refuse(file, held) {
	process.stderr.write(!held
		? '[heavy] 锁文件 ' + file + ' 内容无法解析；确认没有重活在跑后删掉它\n'
		: '[heavy] 另一个重活正在跑（pid=' + held.pid + '，开始于 ' +
			held.started + '），本次拒绝执行；锁：' + file + '\n');
	process.exit(EX_TEMPFAIL);
}

/* `wx` is the atomic part (O_CREAT|O_EXCL): one process wins the create, so
 * two runs can never both see "no lock".  A dead holder is unlinked and the
 * create raced again; the loser then sees EEXIST plus a live pid and exits
 * 75.  An unparseable lock is refused, never silently stolen. */
function acquireLock() {
	const file = path.join(process.env.TMPDIR || os.tmpdir(), LOCK_NAME);
	const body = JSON.stringify({ pid: process.pid,
		started: new Date().toISOString() }) + '\n';
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			fs.writeFileSync(file, body, { flag: 'wx' });
			return file;
		} catch (err) {
			if (err.code !== 'EEXIST') {
				die('cannot create ' + file + ' (' + err.code + ')');
			}
		}
		const held = readLock(file);
		if (!held) refuse(file, null);
		if (alive(held.pid)) refuse(file, held);
		process.stderr.write('[heavy] 回收死锁（pid=' + held.pid + ' 已不在）\n');
		try { fs.unlinkSync(file); } catch { /* lost the reclaim race */ }
	}
	die('cannot acquire ' + file + ' after 3 attempts');
}

/* VmHWM is the kernel's high-water mark for one process, so a 100 ms poll
 * cannot miss a peak that lasted longer; the post-exit sample is 0 and the
 * max() ignores it. */
function hwmBytes(pid) {
	try {
		const m = /^VmHWM:\s+(\d+) kB$/m.exec(
			fs.readFileSync('/proc/' + pid + '/status', 'utf8'));
		return m ? Number(m[1]) * 1024 : 0;
	} catch { return 0; }
}

/* Probe the shape the run will use — a user scope AND a MemoryMax — since a
 * host can have the binary and still refuse either. */
function pickBackend() {
	if (process.env.HEAVY_RUN_FORCE_PLAIN === '1') {
		return { kind: 'plain', why: 'HEAVY_RUN_FORCE_PLAIN=1' };
	}
	const probe = spawnSync('systemd-run', ['--user', '--scope', '--quiet',
		'-p', 'MemoryMax=64M', '--', 'true'], {
		stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
	if (probe.error) return { kind: 'plain', why: 'systemd-run not found' };
	if (probe.status === 0) return { kind: 'systemd-run' };
	const first = String(probe.stderr || '').trim().split('\n')[0];
	return { kind: 'plain', why: 'systemd-run unusable: ' + first };
}

const argv = process.argv.slice(2);
let max = null;
let maxRssText = null;
let command = null;
for (let i = 0; i < argv.length; i += 1) {
	const a = argv[i];
	if (a === '--') {
		command = argv.slice(i + 1);
		break;
	}
	if (a === '--max') max = argv[++i];
	else if (a.startsWith('--max=')) max = a.slice(6);
	else if (a === '--max-rss') maxRssText = argv[++i];
	else if (a.startsWith('--max-rss=')) maxRssText = a.slice(10);
	else if (a === '-h' || a === '--help') {
		process.stdout.write('usage: node tools/ci/heavy-run.mjs ' +
			'--max 12G -- <command> [args...]\n  75: lock held\n');
		process.exit(0);
	} else die('unknown argument "' + a + '" (put the command after --)');
}
if (max == null) die('--max is required (e.g. --max 12G)');
if (!command || command.length === 0) die('no command: put it after --');
const cap = parseMax(max);
const maxRss = maxRssText === null ? null : parseMaxRss(maxRssText);
const backend = pickBackend();
const lock = acquireLock();
let holding = true;

function release() {
	if (!holding) return;
	holding = false;
	try {
		const held = readLock(lock);
		if (held && held.pid === process.pid) fs.unlinkSync(lock);
	} catch {
		/* best effort: never mask the job's own status */
	}
}
process.on('exit', release);
process.stdout.write('[heavy] lock ' + lock + ' (pid ' + process.pid + ')\n');
process.stdout.write(backend.kind === 'systemd-run'
	? '[heavy] cap ' + cap.max + ' (' + (cap.bytes / 1024 ** 3).toFixed(1) +
		' GiB) via systemd-run --user --scope\n'
	: '[heavy] cap none (' + backend.why + '); serialised only\n');
process.stdout.write('[heavy] cmd ' + command.join(' ') + '\n');
if (maxRss !== null) {
	process.stdout.write('[heavy] rss cap ' + maxRss + ' MiB (--max-rss)\n');
}

let file = command[0];
let args = command.slice(1);
if (backend.kind === 'systemd-run') {
	file = 'systemd-run';
	args = ['--user', '--scope', '--quiet', '-p', 'MemoryMax=' + cap.max,
		'--', ...command];
}
const started = process.hrtime.bigint();
const child = spawn(file, args, { stdio: 'inherit' });
let peak = 0;
function sample() {
	if (child.pid) peak = Math.max(peak, hwmBytes(child.pid));
}
sample();
const sampler = setInterval(sample, SAMPLE_MS);

/* A ^C must take the child down with the lock, or the next run would sit
 * next to a still-running heavy job. */
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
	process.on(sig, () => {
		if (child.exitCode !== null || child.signalCode !== null) {
			process.exit(1);
		}
		void child.kill(sig);
	});
}

child.on('error', (err) => {
	clearInterval(sampler);
	process.stderr.write('[heavy] spawn failed: ' + err.message + '\n');
	process.exit(EX_USAGE);
});

child.on('close', (code, signal) => {
	clearInterval(sampler);
	sample();
	const wall = Number(process.hrtime.bigint() - started) / 1e9;
	const rc = code !== null ? code : 128 + (os.constants.signals[signal] || 0);
	const peakMiB = peak / 1024 ** 2;
	process.stdout.write('[heavy] peak RSS ' + peakMiB.toFixed(1) +
		' MiB\n[heavy] wall ' + wall.toFixed(1) + ' s\n[heavy] rc ' + rc +
		(signal ? ' (' + signal + ')' : '') + '\n');
	/* A job that died inside one sampling window was never observed at its
	 * peak: all the sampler could read is where it stood when it was last
	 * seen, so the number is a lower bound, not a measurement.  Say so — a
	 * silent under-read is exactly how a budget assertion stops asserting.
	 * Informational only: the status below is unchanged. */
	if (wall * 1000 < SAMPLE_MS) {
		process.stdout.write('[heavy] note: job shorter than one sample ' +
			'window (' + SAMPLE_MS + ' ms), peak RSS is a lower bound\n');
	}
	/* The budget check is reported before the exit either way: a passing run
	 * has to show how close it was, or the next suite's number means
	 * nothing. */
	if (maxRss !== null && peakMiB > maxRss) {
		process.stdout.write('[heavy] rss over: peak ' + peakMiB.toFixed(1) +
			' MiB > --max-rss ' + maxRss + ' MiB (rc ' + EX_RSS + ')\n');
		process.exit(EX_RSS);
	}
	process.exit(rc);
});