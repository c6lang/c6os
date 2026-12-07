#!/usr/bin/env node
/*
 * check-proc-mem-node.mjs — the x64 page's memory numbers must be honest.
 *
 * What this pins (see docs/x64-proc-memory-accounting.md for the definitions):
 *
 *   1. ONE DEFINITION OF A PROCESS.  /proc/meminfo (and sysinfo(2)) sum memory
 *      over `liveProcs()` — the very set /proc lists — and a record that cannot
 *      run bills nothing.  A reaped child therefore contributes 0.
 *
 *   2. RESIDENT IS REAL USAGE.  Per-process resident is the soft-MMU frame
 *      counter (x64_mmu_stat(23) × 4 KiB), the pages the process has actually
 *      taken, not `memory.buffer.byteLength`.  The same number is what
 *      /proc/<pid>/status calls VmRSS, what /proc/<pid>/stat reports as rss
 *      (field 24) and what top's RSS column prints.
 *
 *   3. MEMTOTAL IS A REAL BOUND.  It is the frame pool the live instances hold
 *      (x64_mmu_stat(28) × 4 KiB), not a hard-coded 2 GiB, so MemFree = total −
 *      resident stays positive on a mostly idle guest instead of pinning at 0
 *      and making every later byte look like growth.
 *
 * How the guest is sampled matters: `cat /proc/meminfo` forks, and a forked
 * child of the shipped guest is short-lived (its `sleep` advances a virtual
 * clock), so a forked sampler can never observe the three background children
 * this test creates.  The samples that must see a co-resident child are taken
 * with shell BUILTINS only ("while read l; do echo ...; done < /proc/..."),
 * which runs in the shell process itself and therefore samples the idle guest
 * that is actually there.  `top -b -n 2` is still run as a real applet.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-proc-mem-node.mjs
 *   GUEST=/tmp/other.wasm node web/x64-alpine/tests/check-proc-mem-node.mjs
 *
 * Each guest boot happens in a child process with a hard timeout, so a hang is
 * a test failure instead of a wedged suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);
const CHURN = 20;

/* `$((...))` arithmetic is compiled out of this guest, so the loop list is
 * literal. */
function numbers(n) {
	const out = [];
	for (let i = 1; i <= n; i += 1) out.push(String(i));
	return out.join(' ');
}

/* ---- the two guest scripts ----------------------------------------------
 *
 * idle  builtins only: nothing forks, so every sample is the same single
 *       shell process and the accounting can be checked exactly.
 * work  the reported scenarios: 20 sequential `sh -c true`, three concurrent
 *       background children, two repeated batch `top` runs, one forked
 *       `cat /proc/meminfo`. */
const SCRIPTS = {
	idle: [
		'while read l; do echo "MI:$l"; done < /proc/meminfo',
		'while read l; do echo "ST:$l"; done < /proc/1/status',
	].join('\n') + '\n',
	work: [
		'while read l; do echo "PRE:$l"; done < /proc/meminfo',
		`for i in ${numbers(CHURN)}; do sh -c true || echo CHURN_FAIL; done`,
		'while read l; do echo "POST20:$l"; done < /proc/meminfo',
		'echo "PIDS:" /proc/[0-9]*',
		'for i in 1 2 3; do sleep 1 & done',
		'while read l; do echo "CONC3:$l"; done < /proc/meminfo',
		'while read l; do echo "CONCSTAT:$l"; done < /proc/stat',
		'top -b -n 2',
		'top -b -n 2',
		'cat /proc/meminfo',
	].join('\n') + '\n',
};

/* -------------------------------------------------------------------------
 * Child mode: boot the real runtime and the real guest, print one JSON line.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--boot') {
	const mode = process.argv[3];
	const script = SCRIPTS[mode];
	if (!script) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown mode ' + mode }) + '\n');
		process.exit(2);
	}
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);

	/* A tty with no input: an idle terminal.  A top-level process that reads it
	 * gets EOF/EAGAIN, which is what the page's empty ring does. */
	class IdleTty {
		constructor() { this.chunks = []; }
		read() { return new Uint8Array(0); }
		readInto() { return 0; }
		poll() { return 0; }
		pollWait() { return 0; }
		write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
		setTermios() {}
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
	}

	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const tty = new IdleTty();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh', '-c', script],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});

	/* The guest's own /proc reads go through ImageFs -> procfs.lookup, so
	 * wrapping lookup captures the process table exactly when the guest asked
	 * for the numbers.  Each row is read the same way procfs reads it
	 * (x64_mmu_stat(23/28) off the record's own exports). */
	const mmuStat = (p, index) => {
		try {
			const ex = p && p.exports;
			return ex && typeof ex.x64_mmu_stat === 'function'
				? Number(ex.x64_mmu_stat(BigInt(index))) : null;
		} catch { return null; }
	};
	const snapshots = [];
	const origLookup = rt.procfs.lookup;
	rt.procfs.lookup = function (callerPid, pathArg, opts) {
		if (pathArg === '/proc/meminfo' && snapshots.length < 40) {
			const info = rt.procfs.info();
			const rows = [];
			for (const p of rt.processes.values()) {
				rows.push({
					pid: p.pid,
					state: p.state,
					reaped: !!p.reaped,
					addr: p.memory ? p.memory.buffer.byteLength : 0,
					frames: mmuStat(p, 23),
					cap: mmuStat(p, 28),
				});
			}
			snapshots.push({
				total: info.totalBytes,
				resident: info.residentBytes,
				free: info.freeBytes,
				procs: info.procs,
				rows,
			});
		}
		return origLookup.call(this, callerPid, pathArg, opts);
	};

	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	const stats = rt.stats();
	const info = rt.procfs.info();
	const records = [...rt.processes.values()].map((p) => ({
		pid: p.pid,
		state: p.state,
		reaped: !!p.reaped,
		/* A record whose runtime was retired has no instance left. */
		hasMemory: !!p.memory,
		hasExports: !!(p.exports && typeof p.exports === 'object'),
	}));
	process.stdout.write('@@CASE@@' + JSON.stringify({
		mode, rc, trap,
		out: tty.output().toString('utf8'),
		forks: stats.forkCount, execs: stats.execCount,
		maxSlot: stats.kernelSlots.max,
		post: { procs: info.procs, total: info.totalBytes, resident: info.residentBytes, free: info.freeBytes },
		records,
		snapshots,
	}) + '\n');
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode.
 * ---------------------------------------------------------------------- */
function boot(mode) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--boot', mode], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 32 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { mode, elapsed, error: `timed out after ${CASE_TIMEOUT_MS}ms`, text };
	}
	if (!line) return { mode, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-2000) };
	return { mode, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}
function note(msg) { notes.push(msg); console.log('NOTE ' + msg); }

/* "MI:MemTotal:       4096 kB" -> { MemTotal: 4096, MemFree: 1712, ... }.
 * Also accepts the colon-less /proc/stat shape ("CONCSTAT:procs_running 4"). */
function tagNumbers(out, tag) {
	const values = {};
	const prefix = tag + ':';
	for (const line of out.split('\n')) {
		if (!line.startsWith(prefix)) continue;
		const m = /^([A-Za-z_()]+):?\s+(\d+)\s*(kB)?$/.exec(line.slice(prefix.length).trim());
		if (m) values[m[1]] = Number(m[2]);
	}
	return values;
}
function tagStatus(out, tag) {
	const values = {};
	const prefix = tag + ':';
	for (const line of out.split('\n')) {
		if (!line.startsWith(prefix)) continue;
		const m = /^([A-Za-z_]+):\t\s*(\d+)\s*kB$/.exec(line.slice(prefix.length));
		if (m) values[m[1]] = Number(m[2]);
	}
	return values;
}
/* Every "Mem:" line busybox top prints, in order, as [usedKB, freeKB, ...]. */
function topMemLines(out) {
	return out.split('\n')
		.filter((l) => l.startsWith('Mem:'))
		.map((l) => [...l.matchAll(/(\d+)K/g)].map((m) => Number(m[1])));
}

const results = [];
for (const mode of ['idle', 'work']) {
	const r = boot(mode);
	results.push(r);
	if (r.error) {
		failures.push(`${mode}: ${r.error}`);
		continue;
	}
	check(r.trap === null, `${mode}: guest trapped: ${r.trap}`);
	check(r.rc === 0, `${mode}: guest exit code ${r.rc}`);

	/* ---- the definitions, exactly, on a single-process guest ----------- */
	if (mode === 'idle') {
		const mi = tagNumbers(r.out, 'MI');
		const st = tagStatus(r.out, 'ST');
		console.log(`   idle meminfo: ${JSON.stringify(mi)}`);
		console.log(`   idle /proc/1/status: VmSize=${st.VmSize} kB VmRSS=${st.VmRSS} kB`);
		check(mi.MemTotal > 0, `idle: MemTotal is ${mi.MemTotal} kB`);
		check(mi.MemTotal !== 2097152,
			'idle: MemTotal is still the hard-coded 2 GiB, not the frame pool');
		check(mi.MemFree > 0, `idle: MemFree collapsed to ${mi.MemFree} kB`);
		check(mi.MemTotal >= mi.MemFree, 'idle: MemTotal < MemFree');
		/* ONE PROCESS, ONE DEFINITION: the shell is the only /proc row, so the
		 * machine numbers must be that one process's frame counters exactly. */
		const snap = r.snapshots && r.snapshots[0];
		check(!!snap, 'idle: no /proc/meminfo snapshot was captured');
		if (snap) {
			check(snap.procs === 1, `idle: /proc/meminfo counts ${snap.procs} processes, expected 1`);
			const row = (snap.rows || []).find((x) => x.pid === 1);
			check(!!row, 'idle: pid 1 missing from the process table');
			if (row && row.frames !== null && row.cap !== null) {
				const used = Math.max(0, row.frames) * 4096;
				const total = Math.max(row.cap, row.frames) * 4096;
				check(snap.resident === used,
					`idle: resident ${snap.resident} != frames*4KiB ${used}`);
				check(snap.total === total,
					`idle: MemTotal ${snap.total} != frame pool*4KiB ${total}`);
				check(mi.MemTotal * 1024 === snap.total,
					`idle: /proc/meminfo MemTotal ${mi.MemTotal} kB != ${snap.total / 1024} kB`);
			}
			/* The address space is much bigger than what is used: that is the
			 * whole point of billing frames instead of reservations. */
			check(row && row.addr > snap.resident,
				'idle: the process billed its whole address space as resident');
		}
		/* An idle sh's RSS is a fraction of its address space, not all of it. */
		check(st.VmSize > 0 && st.VmRSS > 0, `idle: VmSize/VmRSS missing (${JSON.stringify(st)})`);
		if (st.VmSize > 0 && st.VmRSS > 0) {
			check(st.VmRSS <= 0.25 * st.VmSize,
				`idle: VmRSS ${st.VmRSS} kB > 25% of VmSize ${st.VmSize} kB`);
			note(`idle sh: VmRSS ${st.VmRSS} kB of VmSize ${st.VmSize} kB ` +
				`(${(100 * st.VmRSS / st.VmSize).toFixed(1)}%)`);
		}
	}

	/* ---- churn, concurrency, top, reaping ------------------------------ */
	if (mode === 'work') {
		const pre = tagNumbers(r.out, 'PRE');
		const post = tagNumbers(r.out, 'POST20');
		const conc = tagNumbers(r.out, 'CONC3');
		const concStat = tagNumbers(r.out, 'CONCSTAT');
		const pids = (r.out.split('\n').find((l) => l.startsWith('PIDS:')) || '').slice('PIDS:'.length).trim();
		const top = topMemLines(r.out);
		console.log(`   PRE:    ${JSON.stringify(pre)}`);
		console.log(`   POST20: ${JSON.stringify(post)}`);
		console.log(`   CONC3:  ${JSON.stringify(conc)}`);
		console.log(`   PIDS:   ${JSON.stringify(pids)}`);
		console.log(`   top Mem: lines: ${JSON.stringify(top)}`);

		const resident = (m) => m.MemTotal - m.MemFree;
		/* `minFree` is the share of the pool that must be spare.  The pool
		 * doubles when it fills up, so a busy moment can legitimately sit just
		 * under a full pool (observed 88% used); what must never happen is the
		 * old `MemFree = max(0, 2 GiB - address-space sum)` pin at 0. */
		const sane = (tag, m, minFree) => {
			check(m.MemTotal > 0, `${tag}: MemTotal is ${m.MemTotal} kB`);
			check(m.MemFree > 0, `${tag}: MemFree collapsed to 0`);
			check(m.MemTotal >= m.MemFree, `${tag}: MemTotal < MemFree`);
			check(m.MemTotal !== 2097152, `${tag}: MemTotal is still the hard-coded 2 GiB`);
			check(m.MemFree >= minFree * m.MemTotal,
				`${tag}: MemFree ${m.MemFree} kB < ${minFree * 100}% of MemTotal ${m.MemTotal} kB`);
			check(m.MemTotal >= resident(m) + m.MemFree,
				`${tag}: MemTotal < resident + MemFree`);
		};
		sane('PRE', pre, 0.10);
		sane('POST20', post, 0.02);
		sane('CONC3', conc, 0.10);
		check(!/^CHURN_FAIL$/m.test(r.out), 'work: a `sh -c true` in the churn exited non-zero');
		check(r.forks >= CHURN + 1, `work: only ${r.forks} forks, expected >= ${CHURN + 1}`);

		/* A reaped child is gone from /proc: after 20 sequential
		 * fork+exec+wait the only row left is the shell itself. */
		check(pids === '/proc/1',
			`work: after ${CHURN} reaped children /proc still lists ${JSON.stringify(pids)}`);

		/* Three concurrent children: the shell is blocked in `read` with three
		 * background jobs alive, so procs_running counts all four.  The same
		 * sample's snapshot must list them too (one definition). */
		check((concStat.procs_running ?? 0) >= 4,
			`work: procs_running ${concStat.procs_running} < 4, the three children were not co-resident`);
		const concSnap = (r.snapshots || []).find((s) => s.procs >= 4);
		check(!!concSnap, 'work: no /proc/meminfo snapshot saw the three concurrent children');
		if (concSnap) {
			const live = concSnap.rows.filter((p) => p.state !== 'done' && !p.reaped && p.state !== 'replaced');
			check(live.length === concSnap.procs,
				`work: snapshot procs ${concSnap.procs} != live rows ${live.length}`);
			const expectedResident = live.reduce((n, p) => n + (p.frames === null ? p.addr : p.frames * 4096), 0);
			check(concSnap.resident === expectedResident,
				`work: snapshot resident ${concSnap.resident} != live frames*4KiB ${expectedResident}`);
			const expectedTotal = live.reduce((n, p) => n + (p.cap === null ? p.addr : Math.max(p.cap, p.frames) * 4096), 0);
			check(concSnap.total === expectedTotal,
				`work: snapshot MemTotal ${concSnap.total} != live frame pools ${expectedTotal}`);
		}

		/* Repeated `top -b -n 2` on an idle guest: the first screen of each run
		 * is the same machine, so it must read the same.  (Screens after the
		 * first differ because top itself grows between samples -- that is the
		 * observer, not the guest drifting.) */
		check(top.length === 4, `work: expected 4 top "Mem:" lines, got ${top.length}`);
		if (top.length === 4) {
			check(top[0][0] === top[2][0] && top[0][1] === top[2][1],
				`work: repeated top drifted: run1 ${JSON.stringify(top[0])} vs run2 ${JSON.stringify(top[2])}`);
			check(top.every((l) => l[1] > 0), 'work: a top screen reports 0K free');
			note(`repeated top -b -n 2: first screen used/free stays ` +
				`${top[0][0]}K/${top[0][1]}K`);
		}

		/* Reaped records bill 0 and hold no runtime: that is the rule the old
		 * `state !== 'replaced'` sum violated (zombie rows billed a whole
		 * address space each). */
		const reaped = r.records.filter((p) => p.reaped);
		check(reaped.length >= CHURN,
			`work: only ${reaped.length} reaped records for ${CHURN} churn children`);
		check(reaped.every((p) => !p.hasMemory && !p.hasExports),
			'work: a reaped record still owns its instance/linear memory');
		const strayed = r.records.filter((p) => p.reaped && p.state !== 'done');
		check(strayed.length === 0, `work: reaped records in odd states: ${JSON.stringify(strayed)}`);
		/* After the run every child is reaped and the shell is a zombie: no
		 * live process is left, so the live set bills nothing.  This is the
		 * definition, evaluated on a table that still holds 20+ records. */
		check(r.post.resident === 0,
			`work: post-run resident ${r.post.resident} != 0 with only dead/reaped rows left`);
		check(r.post.procs <= 2, `work: post-run /proc still lists ${r.post.procs} processes`);
		note(`post-run: ${reaped.length} reaped records in the table, ` +
			`resident ${r.post.resident} B, /proc lists ${r.post.procs}`);
	}
}

console.log('guest=' + GUEST);
console.log('c6os=' + C6OS);
for (const r of results) {
	const out = (r.out || '').replace(/\n/g, '\\n');
	console.log(`[${r.mode}] ${r.elapsed}ms rc=${r.rc} forks=${r.forks} ` +
		`out=${JSON.stringify(out.slice(0, 200))}`);
}
if (notes.length) {
	console.log('observations:');
	for (const n of notes) console.log('  - ' + n);
}
if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: resident/MemTotal/MemFree are frame-based, reaped children bill 0, ' +
		'and repeated top does not drift');
}