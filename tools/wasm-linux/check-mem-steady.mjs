#!/usr/bin/env node
/*
 * Steady-memory / steady-table gate for the wasm32 Alpine page stack
 * (web/alpine).
 *
 *   node tools/wasm-linux/check-mem-steady.mjs
 *
 * Every guest process reserves ASYNCIFY_SCRATCH (32 MiB) + heap headroom
 * (64 MiB) + the image = 102,760,448 B of wasm linear memory.  Two related
 * regressions are pinned here:
 *
 * 1. Runtime retention.  A finished command used to pin that reservation
 *    forever because the reaped child's runtime stayed reachable from
 *    host.processes; `top`/`free` and the browser tab then grew by ~98 MiB per
 *    command.  Retirement happens at the reap (retireProcessRuntime), so:
 *      - Σ procfsMemoryBytes(host.processes) stays within pid1 + 64 KiB;
 *      - process.memoryUsage().external growth stays <= 3 x 102,760,448 B (a
 *        major GC runs at each sample so the number is retention, not a
 *        deferred collector).
 *
 * 2. Unbounded tables.  host.processes used to keep every finished record for
 *    the whole session (~1 KB each), the waiter's `children` array kept the
 *    same records, and the loopback socket set (inetSockets) was append-only.
 *    After 200 sequential commands the process table must be back to the live
 *    process count (<= 8, in practice 1) and the socket table to 0.  This
 *    stack has no `cwdByPid` map: the cwd is a string on each process's own
 *    Vfs, which the same record pruning releases.
 *
 * POSIX semantics must stay untouched by both: `$?` of `sh -c 'exit 7'` is 7,
 * a command substitution sees its child's status, wait4 on an already reaped
 * pid is -ECHILD, /proc/<pid> is gone (listing and direct lookup), and
 * kill(pid, 0) is ESRCH for it.  A done child that has NOT been waited for yet
 * keeps its runtime, so wait4 can still resolve it -- pid 1 is exactly that
 * zombie when runWasm() returns.
 *
 * The guest root is the image the page serves when it is present
 * (WASM_ALPINE_IMAGE, build/wasm-alpine-image/image, tools/wasm-alpine-image/
 * image, build/wasm-alpine-pages/browser/image); otherwise the gate builds a
 * throwaway root from build/wasm-linux/sh-async.wasm or, failing that, from
 * the committed web/alpine/image/bin/busybox (the same binary the image
 * contains).  No host process is spawned by the guest and no kernel or guest
 * rebuild is involved.
 *
 * `cmd & ; wait` is covered by tools/wasm-linux/check-job-control.mjs, not
 * here: this gate stays on the sequential path so one widget can be measured
 * at a time.
 *
 * Success ends with exactly: PASS <n> checks
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const HOST_JS = path.join(HERE, 'linux-host.mjs');
const SH_ASYNC = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
const IMAGE_BUSYBOX = path.join(REPO_ROOT, 'web', 'alpine', 'image', 'bin', 'busybox');

/* One raw `sh -c true`: 32 MiB Asyncify scratch + 64 MiB heap headroom +
 * 2 MiB image, i.e. the linear memory the host reserves for one asyncify
 * BusyBox.  Kept only for the host-retention budget below: the *billed* memory
 * of a process is much smaller (image + configured stack + what it really
 * took), see procfsMemoryBytes(). */
const PER_PROC = 102760448;
const SLACK = 64 * 1024; // pid 1's own accounting noise (allocator headers)
const SEQUENCE = 200;
const TABLE_MAX = 8; // live processes allowed when 200 commands are done
const EXTERNAL_BUDGET = 3 * PER_PROC;
const ECHILD = -10; // asm-generic Linux errno

let checks = 0;

function fail(message) {
	cleanupTempRoots();
	console.error('FAIL: wasm-linux mem-steady: ' + message);
	process.exit(1);
}

function check(ok, name, detail) {
	checks++;
	if (!ok) fail(name + (detail === undefined ? '' : ' (' + detail + ')'));
}

/* A major GC is required for the external-memory number to mean retention:
 * wasm linear memories are freed by the collector, so a run without a GC
 * would report 200 deferred reservations as growth.  This works as a plain
 * `node <file>` invocation (no --expose-gc flag). */
function majorGc() {
	if (typeof globalThis.gc === 'function') {
		globalThis.gc({ type: 'major' });
		return;
	}
	v8.setFlagsFromString('--expose-gc');
	const gc = vm.runInNewContext('gc');
	if (typeof gc !== 'function') fail('cannot trigger a major GC to measure external memory');
	gc({ type: 'major' });
}

/* ---- guest root ---------------------------------------------------------- */

function completeImage(dir) {
	return fs.existsSync(path.join(dir, 'bin', 'busybox')) &&
		fs.existsSync(path.join(dir, 'bin', 'sh'));
}

function findImage() {
	const candidates = [];
	if (process.env.WASM_ALPINE_IMAGE) {
		candidates.push(path.resolve(process.env.WASM_ALPINE_IMAGE));
	}
	candidates.push(
		path.join(REPO_ROOT, 'build', 'wasm-alpine-image', 'image'),
		path.join(REPO_ROOT, 'tools', 'wasm-alpine-image', 'image'),
		path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'browser', 'image'),
	);
	for (const candidate of candidates) {
		if (completeImage(candidate)) return candidate;
	}
	return null;
}

/* The BusyBox to boot when no complete image is around: the fresh build output
 * if there is one, else the binary committed in the page image (the applet
 * symlinks are manifest entries, so the temp root adds bin/sh itself). */
function busyboxSource() {
	for (const candidate of [SH_ASYNC, IMAGE_BUSYBOX]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

const tempRoots = [];

function cleanupTempRoots() {
	for (const dir of tempRoots) {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
}

function makeTempRoot() {
	const busybox = busyboxSource();
	if (!busybox) return null;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-mem-steady-'));
	tempRoots.push(root);
	fs.mkdirSync(path.join(root, 'bin'));
	fs.mkdirSync(path.join(root, 'proc'));
	fs.mkdirSync(path.join(root, 'tmp'));
	fs.mkdirSync(path.join(root, 'dev'));
	fs.copyFileSync(busybox, path.join(root, 'bin', 'busybox'));
	fs.chmodSync(path.join(root, 'bin', 'busybox'), 0o755);
	fs.symlinkSync('busybox', path.join(root, 'bin', 'sh'));
	return root;
}

/* ---- guest script -------------------------------------------------------- */

/*
 * `probe=$(...)` prints the child's own pid and exits 7, so the parent can
 * (a) see the command-substitution exit status and (b) address the pid after
 * the child has already been reaped by wait4.  `ls /proc/<pid>` goes through
 * the live procfs provider, and kill(pid, 0) must report the same ESRCH for a
 * reaped pid (a live one now answers 0 -- see check-job-control.mjs) -- both
 * are asserted below from the guest's own exit codes.  The nslookup opens and
 * closes a real loopback UDP socket, which is what puts an entry into (and,
 * after the fix, back out of) the host's inetSockets table.
 */
const GUEST_SCRIPT = [
	...Array.from({ length: SEQUENCE }, () => 'sh -c true'),
	'sh -c "exit 7"',
	'echo "direct=$?"',
	'probe=$(sh -c \'echo $$; exit 7\')',
	'echo "subst=$? probe=$probe"',
	'kill -0 "$probe" 2>/dev/null',
	'echo "kill0=$?"',
	'ls "/proc/$probe" >/dev/null 2>&1',
	'echo "procstat=$?"',
	'nslookup example.com >/dev/null 2>&1',
	'echo "dns=$?"',
	'echo "done"',
].join('\n');

/* ---- run ----------------------------------------------------------------- */

const image = findImage();
const root = image ?? makeTempRoot();
if (!root) {
	fail('no guest root: set WASM_ALPINE_IMAGE=<image dir> (bin/busybox + ' +
		'bin/sh), run bash tools/wasm-alpine-image/build-image.sh, build ' +
		path.relative(REPO_ROOT, SH_ASYNC) + ' with tools/wasm-linux/build-busybox.sh, ' +
		'or check out web/alpine/image/bin/busybox');
}

const { runWasm, procfsMemoryBytes, procfsReservedBytes } =
	await import(pathToFileURL(HOST_JS).href);

/* Capture guest fd 1/2 (vfs.mjs writes them with fs.writeSync) so the gate can
 * parse the guest's own exit codes instead of scraping a terminal. */
let guestOutput = '';
const realWriteSync = fs.writeSync.bind(fs);
fs.writeSync = (fd, buffer, ...rest) => {
	if (fd === 1 || fd === 2) {
		const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
		guestOutput += text;
		return Buffer.isBuffer(buffer) ? buffer.length : Buffer.byteLength(text);
	}
	return realWriteSync(fd, buffer, ...rest);
};

const sink = {};
const samples = [];
let procfs = null;
sink.onReap = (child, waiter) => {
	const host = sink.host;
	procfs = waiter.vfs.procfs;
	const pid1 = procfsMemoryBytes(host.processes.get(1));
	let total = 0;
	for (const p of host.processes.values()) total += procfsMemoryBytes(p);
	majorGc();
	samples.push({
		pid: child.pid,
		total,
		external: process.memoryUsage().external,
		processes: sink.tables.processes(),
		sockets: sink.tables.inetSockets(),
	});
	check(total <= pid1 + SLACK, 'Σ procfsMemoryBytes after reap ' + child.pid +
		' grew to ' + total + ' B (pid1=' + pid1 + ')');

	// The runtime the child will never use again is gone from the record.
	for (const field of ['instance', 'ex', 'start', 'guestMaps', 'memoryExport',
		'snapshot', 'waitSnapshot', 'pipeBlockSnapshot', 'inetBlockSnapshot']) {
		check(child[field] === null, 'reaped pid ' + child.pid + ' still holds ' + field);
	}

	// The record itself is dropped at the reap: nothing can reference it any
	// more, and keeping it grew host.processes by one ~1 KB record per command.
	check(host.processes.get(child.pid) === undefined,
		'reaped pid ' + child.pid + ' is still in host.processes');
	check(!waiter.children.includes(child),
		'reaped pid ' + child.pid + ' is still in its parent\'s children array');
	check(sink.tables.processes() <= TABLE_MAX, 'process table grew to ' +
		sink.tables.processes() + ' after reap ' + child.pid);
	check(sink.tables.inetSockets() <= 1, 'loopback socket table grew to ' +
		sink.tables.inetSockets() + ' closed sockets');

	// ... while every field wait4/procfs/ps consumers read is still there.
	check(child.state === 'done' && child.exitCode !== null && child.pid > 0,
		'reaped pid ' + child.pid + ' lost its zombie status');
	check(typeof child.termSignal === 'number', 'reaped pid ' + child.pid + ' lost termSignal');
	check(typeof child.execPath === 'string' && child.execPath.length > 0,
		'reaped pid ' + child.pid + ' lost execPath (comm)');
	check(Array.isArray(child.argv) && child.argv.length > 0,
		'reaped pid ' + child.pid + ' lost argv (ps)');
	check(child.reaped === true, 'reaped pid ' + child.pid + ' is not marked reaped');

	// wait4 on the reaped pid takes the no-candidate branch: -ECHILD.  This
	// calls the host's real wait-status scan, not a copy.
	check(sink.probeWait4(waiter, child.pid) === ECHILD,
		'wait4 on reaped pid ' + child.pid + ' did not return -ECHILD');

	// /proc/<pid> is gone from both the listing and direct lookup.
	const entry = waiter.vfs.procfs.lookup(waiter.pid, '/proc/' + child.pid);
	check(entry === null, '/proc/' + child.pid + ' still resolves for a reaped pid');
	const listing = waiter.vfs.procfs.lookup(waiter.pid, '/proc');
	check(listing && !listing.entries.some((e) => e.name === String(child.pid)),
		'/proc still lists reaped pid ' + child.pid);

	// Retirement is tied to the reap event: no un-reaped record may lose its
	// runtime, or a zombie that has not been waited yet could not be resolved.
	for (const p of host.processes.values()) {
		if (p.reaped || p.state === 'replaced') continue;
		check(p.ex !== null && p.instance !== null,
			'pid ' + p.pid + ' lost its runtime before being reaped');
	}
};

const memoryBefore = process.memoryUsage();
const exitCode = runWasm(path.join(root, 'bin', 'sh'), {
	root,
	argv: ['sh', '-c', GUEST_SCRIPT],
	env: { PATH: '/bin:/usr/bin', HOME: '/home/user' },
	verbose: false,
	hostSink: sink,
});
for (let i = 0; i < 3; i++) majorGc();
const memoryAfter = process.memoryUsage();
fs.writeSync = realWriteSync;

const host = sink.host;
if (!host || !host.processes) fail('hostSink did not receive the live host object');

/* ---- process-table assertions ------------------------------------------- */

check(exitCode === 0, 'guest shell exited ' + exitCode);
check(samples.length >= SEQUENCE, 'expected >= ' + SEQUENCE + ' reaps, saw ' + samples.length);

const pid1 = procfsMemoryBytes(host.processes.get(1));
let finalTotal = 0;
for (const p of host.processes.values()) finalTotal += procfsMemoryBytes(p);
check(finalTotal <= pid1 + SLACK, 'final Σ procfsMemoryBytes is ' + finalTotal +
	' B (pid1=' + pid1 + '), not pid1 + ' + SLACK);
check(finalTotal < PER_PROC + SLACK, 'final Σ still bills ' +
	(finalTotal / PER_PROC).toFixed(2) + ' x ' + PER_PROC + ' B');

/* After 200 commands the table is back to the live process count: pid 1 plus
 * whatever is still un-reaped. */
check(host.processes.size <= TABLE_MAX, 'process table holds ' + host.processes.size +
	' records after ' + SEQUENCE + ' commands, expected <= ' + TABLE_MAX);
check(sink.tables.inetSockets() === 0, 'loopback socket table holds ' +
	sink.tables.inetSockets() + ' closed sockets after ' + SEQUENCE + ' commands');
check(sink.tables.runnable() === 0, 'runnable queue holds ' + sink.tables.runnable() +
	' stale processes');
const peakProcesses = samples.reduce((max, s) => Math.max(max, s.processes), 0);
check(peakProcesses <= TABLE_MAX, 'process table peaked at ' + peakProcesses +
	' records mid-run, expected <= ' + TABLE_MAX);

/* process.memoryUsage().external includes one-time engine warm-up (module
 * compilation, the first instance's import objects), so the retention budget
 * is measured from the first post-reap sample: by then the first command has
 * run and its runtime has already been retired. */
const steadyBase = samples[0].external;
const externalGrowth = memoryAfter.external - steadyBase;
check(externalGrowth <= EXTERNAL_BUDGET, 'process.memoryUsage().external grew ' +
	externalGrowth + ' B (' + (externalGrowth / PER_PROC).toFixed(2) + 'x ' +
	PER_PROC + ') after the first reap, budget ' + EXTERNAL_BUDGET + ' B');

/* The final number alone could hide a mid-run spike, so every post-reap sample
 * (taken right after a major GC) is checked against the same budget. */
const peakExternal = samples.reduce((max, s) => Math.max(max, s.external), steadyBase);
check(peakExternal - steadyBase <= EXTERNAL_BUDGET,
	'peak sampled external growth reached ' + (peakExternal - steadyBase) + ' B (' +
	((peakExternal - steadyBase) / PER_PROC).toFixed(2) + 'x ' + PER_PROC +
	'), budget ' + EXTERNAL_BUDGET + ' B');

/* A done child that has not been waited yet must keep its runtime: pid 1 is
 * exactly that zombie when runWasm() returns. */
const rootProc = host.processes.get(1);
check(rootProc.state === 'done' && rootProc.reaped === false,
	'pid 1 is not the expected un-waited zombie');
check(rootProc.ex !== null && rootProc.instance !== null,
	'pid 1 lost its runtime at exit instead of at reap (wait4 could not resolve it)');

/* ---- memory accounting contract ----------------------------------------- */

/*
 * The billed footprint of a live process is image + configured stack + what it
 * really took (brk/mmap high-water, or the pages it grew past its reservation),
 * never the ~98 MiB the host reserves.  This is the "does not bill the
 * untouched reserve" contract, and MemTotal/MemFree must agree with it.
 */
const rootUsed = procfsMemoryBytes(rootProc);
const rootReserved = procfsReservedBytes(rootProc);
check(rootUsed < PER_PROC / 4, 'a live BusyBox bills ' + rootUsed + ' B, which still looks ' +
	'like the untouched ' + PER_PROC + ' B reservation');
check(rootReserved >= PER_PROC, 'the linear-memory reservation is only ' + rootReserved +
	' B, expected at least ' + PER_PROC + ' B (asyncify build)');
check(rootUsed < rootReserved, 'used (' + rootUsed + ') is not below the reservation (' +
	rootReserved + ')');
if (procfs) {
	const meminfo = procfs.lookup(1, '/proc/meminfo');
	check(meminfo && meminfo.content, '/proc/meminfo did not resolve from the live procfs');
	const text = meminfo.content.toString('utf8');
	const field = (name) => {
		const m = new RegExp('^' + name + ':\\s+(\\d+) kB', 'm').exec(text);
		return m ? Number(m[1]) : NaN;
	};
	let reserved = 0;
	let used = 0;
	for (const p of host.processes.values()) {
		reserved += procfsReservedBytes(p);
		used += procfsMemoryBytes(p);
	}
	const memTotal = field('MemTotal');
	const memFree = field('MemFree');
	const memAvailable = field('MemAvailable');
	check(memTotal === Math.floor(reserved / 1024), 'MemTotal is ' + memTotal +
		' kB, expected ' + Math.floor(reserved / 1024) + ' kB (the real reservations)');
	check(memFree === Math.max(0, memTotal - Math.floor(used / 1024)),
		'MemFree is ' + memFree + ' kB, expected MemTotal - used');
	check(memAvailable === memFree, 'MemAvailable is ' + memAvailable + ' kB, expected ' +
		memFree + ' kB (this kernel has no reclaimable pages)');
	check(memTotal < 8 * Math.floor(PER_PROC / 1024), 'MemTotal is ' + memTotal +
		' kB for ' + host.processes.size + ' process(es), which is not a per-process bound');
}

/* ---- guest-visible contract --------------------------------------------- */

const out = guestOutput;
const direct = /direct=(\d+)/.exec(out);
check(direct && direct[1] === '7', '$? of `sh -c \'exit 7\'` was ' +
	(direct ? direct[1] : 'absent') + ', expected 7');
const subst = /subst=(\d+) probe=(\d+)/.exec(out);
check(subst && subst[1] === '7', 'command-substitution status was ' +
	(subst ? subst[1] : 'absent') + ', expected 7');
const kill0 = /kill0=(\d+)/.exec(out);
check(kill0 && kill0[1] === '1', 'kill(pid, 0) on a reaped pid reported ' +
	(kill0 ? kill0[1] : 'absent') + ', expected 1 (ESRCH)');
const procstat = /procstat=(\d+)/.exec(out);
check(procstat && procstat[1] === '1', 'ls /proc/<reaped pid> reported ' +
	(procstat ? procstat[1] : 'absent') + ', expected 1 (ENOENT)');
const dns = /dns=(\d+)/.exec(out);
check(dns, 'the nslookup probe did not run: ' + out.slice(-200));
check(/^done$/m.test(out), 'guest did not reach the final `echo done`');

if (subst) {
	const recorded = host.processes.get(Number(subst[2]));
	check(recorded === undefined, 'the reaped pid reported by the guest (' + subst[2] +
		') is still a record in host.processes');
}

cleanupTempRoots();

console.log('guest runtime: ' + (image ? image : 'temp root from ' +
	path.relative(REPO_ROOT, busyboxSource())));
console.log('reaps: ' + samples.length + ', final Σ: ' + finalTotal + ' B, ' +
	'pid1: ' + pid1 + ' B (reserved ' + rootReserved + ' B)');
console.log('tables: processes ' + host.processes.size + ', peak ' + peakProcesses +
	', sockets ' + sink.tables.inetSockets() + ', runnable ' + sink.tables.runnable());
console.log('external: steady base ' + steadyBase + ' B, final +' + externalGrowth +
	' B, peak +' + (peakExternal - steadyBase) + ' B');
console.log('PASS ' + checks + ' checks');