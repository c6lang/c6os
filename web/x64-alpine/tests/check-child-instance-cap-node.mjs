#!/usr/bin/env node
/*
 * check-child-instance-cap-node.mjs — the host bounds how many guest images
 * are live at once, and gives the memory back when it reaps them.
 *
 * One live guest process is one `WebAssembly.Instance` of the guest module
 * with its own linear memory: ~11 MB of wasm plus a full copy of the parent's
 * linear memory (~41 MB on the shipped busybox), because fork in this model
 * really does copy the image (see `_snapshotProcess`).  Nothing used to bound
 * that count.  Measured: the shipped `uya-agent --selftest` ASYNC round forks
 * 407 processes and reached 8,347 MiB RSS, and two runs like it at the same
 * time took this 64 GB host into swap twice — one of the two had the agent
 * process itself OOM-killed.  `ulimit -v` cannot be used instead (V8 reserves
 * a huge virtual range, so a small `-v` turns `new WebAssembly.Instance()`
 * into a RangeError before any real memory is used).
 *
 * What this suite pins:
 *
 *   1. RESOLVER — `C6OS_MAX_CHILD_INSTANCES` is read as a positive integer,
 *      `0` means "no ceiling", and anything unreadable falls back to the
 *      default ceiling instead of silently meaning "unlimited";
 *   2. PREDICATE — `directForkRefusal(proc, depth, live, cap)` refuses with
 *      -EAGAIN (`instances`) exactly when the ceiling is reached, and the
 *      permanent reasons (`replay-lost`, `nesting`) still win;
 *   3. IN GUEST — with the ceiling at N, a shell that tries N+8 co-resident
 *      children gets N of them: `forkCount` stops at N, `childInstances.live`
 *      never passes N, one `-EAGAIN` refusal is recorded, and the guest sees
 *      the real thing — ash prints
 *      `can't fork: Resource temporarily unavailable` — instead of a
 *      fabricated pid or a wedged host;
 *   4. RELEASE — a thousand-iteration `fork+exec+wait` loop never trips the
 *      ceiling and leaves no live image behind, so the RSS the run borrowed
 *      goes back: the numbers are printed and asserted;
 *   5. ENV — the ceiling really comes from the environment when the caller
 *      does not pass one.
 *
 * Every boot runs in a child process with `--expose-gc` and a hard timeout,
 * so a hang is a failed check instead of a wedged suite, and the RSS it
 * reports is that leg's own.
 *
 * Run:
 *   node web/x64-alpine/tests/check-child-instance-cap-node.mjs
 *   GUEST=/tmp/other.wasm node web/x64-alpine/tests/\
 *       check-child-instance-cap-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const REPO = path.resolve(BASE, '..', '..');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 180000);
const MiB = 1024 * 1024;

/* The ceiling this suite drives.  Small on purpose: the assertion is the same
 * at 8 as at the shipped 16, and 8 co-resident images keep the leg around
 * 250 MiB instead of 550. */
const CAP = 8;
const OVER = CAP + 8;

const { directForkRefusal, resolveMaxLiveInstances, DIRECT_MAX_LIVE_INSTANCES,
	DIRECT_FORK_STEP_MAX } = await import(
	pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);

/* `$((...))` arithmetic is compiled out of this guest, so loop lists are
 * literal. */
function numbers(n) {
	const out = [];
	for (let i = 1; i <= n; i += 1) out.push(String(i));
	return out.join(' ');
}

function rssMiB() {
	return process.memoryUsage().rss / MiB;
}

function peakMiB() {
	try {
		const m = /^VmHWM:\s+(\d+) kB$/m.exec(
			fs.readFileSync('/proc/self/status', 'utf8'));
		return m ? (Number(m[1]) * 1024) / MiB : null;
	} catch {
		return null;
	}
}

/* Give V8 the chance to hand the retired guest images back.  `--expose-gc`
 * (this suite spawns itself with it) makes that deterministic; the allocation
 * churn is the fallback for a build without it. */
function collect() {
	if (typeof global.gc === 'function') {
		global.gc();
		global.gc();
		return true;
	}
	for (let round = 0; round < 64; round += 1) {
		/* 1 MiB each, dropped immediately: enough scavenges to collect the
		 * unreferenced instances in practice. */
		new ArrayBuffer(MiB);
	}
	return false;
}

/* ------------------------------------------------------------------------- */
/* Child mode: boot one runtime, run one script, print one JSON line.        */
/* ------------------------------------------------------------------------- */
if (process.argv[2] === '--boot') {
	const mode = process.argv[3];
	class IdleTty {
		constructor() { this.chunks = []; }
		read() { return new Uint8Array(0); }
		readInto() { return 0; }
		poll() { return 0; }
		pollWait() { return 0; }
		write(bytes) {
			this.chunks.push(Buffer.from(bytes));
			return bytes.length;
		}
		setTermios() {}
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
	}
	const { createRuntime } = await import(
		pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(
		pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
	const manifest = JSON.parse(
		fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob
		|| 'image.bin'));
	const SCRIPTS = {
		/* N+8 co-resident children: one more than the ceiling allows. */
		cap: `for i in ${numbers(OVER)}; do sleep 1 & done\n`
			+ 'wait\necho CAP_DONE\n',
		/* Sequential churn: one child at a time, a thousand times. */
		churn: `for i in ${numbers(1000)}; do sh -c true ||`
			+ ' echo "CHURNFAIL"; done\necho CHURN_DONE\n',
		env: 'echo ENV_DONE\n',
	};
	const script = SCRIPTS[mode];
	if (!script) {
		process.stdout.write('@@CASE@@' + JSON.stringify(
			{ error: 'unknown mode ' + mode }) + '\n');
		process.exit(2);
	}
	const tty = new IdleTty();
	const options = {
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh', '-c', script],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	};
	/* Only the `cap` and `churn` legs pass a ceiling explicitly; `env` is the
	 * leg that proves the environment alone is enough. */
	if (mode !== 'env') options.maxChildInstances = CAP;
	const rt = await createRuntime(options);
	const rssBefore = rssMiB();
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	const peak = peakMiB();
	const stats = rt.stats();
	const liveDuring = stats.childInstances.live;
	const gc = collect();
	const rssAfter = rssMiB();
	process.stdout.write('@@CASE@@' + JSON.stringify({
		mode, rc, trap, gc,
		out: tty.output().toString('utf8'),
		forks: stats.forkCount,
		execs: stats.execCount,
		childInstances: stats.childInstances,
		liveDuring, rssBefore, peak, rssAfter,
		guestBytes: fs.statSync(GUEST).size,
	}) + '\n');
	process.exit(0);
}

/* ------------------------------------------------------------------------- */
/* Parent mode: run the legs and assert.                                     */
/* ------------------------------------------------------------------------- */
let failures = 0;
let checks = 0;
function check(label, ok, detail) {
	checks += 1;
	if (!ok) failures += 1;
	console.log((ok ? 'ok   - ' : 'FAIL - ') + label
		+ (!ok && detail ? '  [' + detail + ']' : ''));
	return ok;
}

function runCase(mode, env = {}) {
	const res = spawnSync(process.execPath,
		['--expose-gc', fileURLToPath(import.meta.url), '--boot', mode],
		{
			cwd: REPO,
			env: { ...process.env, ...env },
			encoding: 'utf8',
			timeout: CASE_TIMEOUT_MS,
			maxBuffer: 16 * MiB,
		});
	const line = String(res.stdout || '').split('\n')
		.find((l) => l.startsWith('@@CASE@@'));
	if (!line) {
		return { error: 'no case line (rc ' + res.status + ', signal '
			+ res.signal + '): ' + String(res.stderr || '').slice(-400) };
	}
	return JSON.parse(line.slice('@@CASE@@'.length));
}

const fmt = (n) => (typeof n === 'number' ? n.toFixed(1) : String(n));

/* ---- 1. the ceiling resolver ------------------------------------------- */
console.log('== 1. C6OS_MAX_CHILD_INSTANCES resolver');
check('the default ceiling is ' + DIRECT_MAX_LIVE_INSTANCES + ' children',
	DIRECT_MAX_LIVE_INSTANCES === 16, String(DIRECT_MAX_LIVE_INSTANCES));
check('unset falls back to the default',
	resolveMaxLiveInstances(undefined) === DIRECT_MAX_LIVE_INSTANCES);
check('an empty value falls back to the default',
	resolveMaxLiveInstances('') === DIRECT_MAX_LIVE_INSTANCES);
check('a positive integer is used as is',
	resolveMaxLiveInstances('8') === 8 && resolveMaxLiveInstances(24) === 24);
check('0 lifts the ceiling instead of meaning "refuse everything"',
	resolveMaxLiveInstances('0') === 0);
for (const bad of ['banana', '-3', '1.5', ' 1e3', null]) {
	check(JSON.stringify(bad) + ' is unreadable, so the default holds '
		+ '(never "unlimited")',
		resolveMaxLiveInstances(bad) === DIRECT_MAX_LIVE_INSTANCES,
		String(resolveMaxLiveInstances(bad)));
}

/* ---- 2. the pure refusal predicate ------------------------------------- */
console.log('== 2. directForkRefusal with a ceiling');
const EAGAIN = -11;
const ENOSYS = -38;
const full = directForkRefusal({}, 0, CAP, CAP);
check('a full host refuses the fork', full !== null);
check('the refusal is -EAGAIN', !!full && full.errno === EAGAIN,
	full ? 'errno=' + full.errno : 'null');
check('and says it is the live-image ceiling',
	!!full && full.why === 'instances', full ? full.why : 'null');
check('one image below the ceiling may still fork',
	directForkRefusal({}, 0, CAP - 1, CAP) === null);
check('a ceiling of 0 never refuses',
	directForkRefusal({}, 0, 4096, 0) === null);
check('nesting still wins over the ceiling (the host stack is the limit)',
	directForkRefusal({}, DIRECT_FORK_STEP_MAX, CAP, CAP).why === 'nesting');
check('an unfaithful history still wins (it is the permanent reason)',
	directForkRefusal({ replayLost: 281 }, 0, CAP, CAP).errno === ENOSYS);
check('a probe counted as a guest fork stays inside the ceiling',
	directForkRefusal({}, 0, CAP, CAP + 1) === null);

/* ---- 3. in guest: N+8 attempts, N children ----------------------------- */
console.log('== 3. in guest: ' + CAP + ' allowed, ' + OVER + ' attempted');
const capCase = runCase('cap');
if (!check('the capped leg ran', !capCase.error, capCase.error)) {
	console.log('\nFAIL: child-instance cap (' + failures + ' failing check'
		+ (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('   forks=' + capCase.forks + ' refused='
	+ capCase.childInstances.refused + ' live=' + capCase.liveDuring
	+ ' max=' + capCase.childInstances.max
	+ ' rss before=' + fmt(capCase.rssBefore) + ' MiB, peak='
	+ fmt(capCase.peak) + ' MiB, after gc=' + fmt(capCase.rssAfter)
	+ ' MiB');
check('the ceiling the runtime reports is the one that was asked for',
	capCase.childInstances.max === CAP, String(capCase.childInstances.max));
check('exactly ' + CAP + ' forks succeeded, the N+1st did not',
	capCase.forks === CAP, String(capCase.forks));
check('the live image count never passed the ceiling',
	capCase.liveDuring <= CAP, String(capCase.liveDuring));
check('the refusal was recorded as such (not as a fabricated child)',
	capCase.childInstances.refused >= 1,
	String(capCase.childInstances.refused));
check('the guest was told the truth: ash prints the EAGAIN text',
	/can't fork: Resource temporarily unavailable/.test(capCase.out),
	JSON.stringify(capCase.out.slice(-120)));
check('the host survived the refusal (no trap, no wedged call)',
	capCase.trap === null, String(capCase.trap));

/* ---- 4. release: churn does not accumulate ----------------------------- */
console.log('== 4. 1000 sequential forks under the ceiling, memory returned');
const churnCase = runCase('churn');
if (check('the churn leg ran', !churnCase.error, churnCase.error)) {
	const grew = churnCase.rssAfter - churnCase.rssBefore;
	console.log('   forks=' + churnCase.forks + ' execs='
		+ churnCase.execs + ' refused=' + churnCase.childInstances.refused
		+ ' live=' + churnCase.liveDuring
		+ ' rss before=' + fmt(churnCase.rssBefore) + ' MiB, peak='
		+ fmt(churnCase.peak) + ' MiB, after gc=' + fmt(churnCase.rssAfter)
		+ ' MiB (delta ' + fmt(grew) + ' MiB, gc='
		+ churnCase.gc + ')');
	check('the whole churn ran', /CHURN_DONE/.test(churnCase.out)
		&& !/CHURNFAIL/.test(churnCase.out),
		JSON.stringify(churnCase.out.slice(-120)));
	check('all ' + capCase.forks + '+ forks happened one at a time',
		churnCase.forks === 1000, String(churnCase.forks));
	check('a sequential loop never trips the ceiling',
		churnCase.childInstances.refused === 0,
		String(churnCase.childInstances.refused));
	check('no guest image is left live once every child was reaped',
		churnCase.liveDuring === 0, String(churnCase.liveDuring));
	/* 512 MiB, not the ~90 MiB a quiet run shows: V8 collects on its own
	 * schedule, so the number moves between runs (measured 88 and 218 on the
	 * same tree).  A real leak is 1000 x ~27 MB = 27 GB, four orders away. */
	check('the release really returns the memory (< 512 MiB held after '
		+ '1000 forks)', grew < 512, fmt(grew) + ' MiB');
}

/* ---- 5. the ceiling comes from the environment ------------------------ */
console.log('== 5. C6OS_MAX_CHILD_INSTANCES=3 alone is enough');
const envCase = runCase('env', { C6OS_MAX_CHILD_INSTANCES: '3' });
if (check('the env leg ran', !envCase.error, envCase.error)) {
	check('the runtime read the ceiling from the environment',
		envCase.childInstances.max === 3,
		String(envCase.childInstances.max));
	check('an idle boot owns no child image at all',
		envCase.childInstances.live === 0,
		String(envCase.childInstances.live));
}

/* ---- summary ----------------------------------------------------------- */
console.log('\nguest: ' + path.relative(REPO, GUEST) + ' ('
	+ fmt(capCase.guestBytes / MiB) + ' MiB); ceiling '
	+ DIRECT_MAX_LIVE_INSTANCES + ' by default, '
	+ 'C6OS_MAX_CHILD_INSTANCES overrides, 0 lifts');
if (failures) {
	console.log('\nFAIL: fork child-instance ceiling (' + failures
		+ ' failing check' + (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('\nPASS: fork child-instance ceiling (' + checks
	+ ' checks: resolver, predicate, in-guest -EAGAIN, release, env)');