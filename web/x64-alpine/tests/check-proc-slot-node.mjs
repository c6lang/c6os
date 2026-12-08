#!/usr/bin/env node
/*
 * check-proc-slot-node.mjs — the c6os wasm-linux kernel no longer has a
 * 32-process ceiling, and the page recycles kernel slots instead of burning
 * one slot number per process ever forked.
 *
 * What used to happen (all four tables were `[WASM_PROC_MAX]` arrays with
 * WASM_PROC_MAX == 32):
 *
 *   abi/wasm-linux/wasm_syscall.c6    g_fd_obj[32][256], g_fd_ready[32]
 *   abi/wasm-linux/wasm_linux_abi.c6  g_lx64_procs[32], g_lx64_pid_map[32]
 *
 * while the host allocated slot numbers monotonically
 * (`this.nextKernelSlot++`, never reused).  So the 33rd *process ever
 * created* — not the 33rd live process — failed with EINVAL and the page
 * stopped being able to fork.  A `for i in $(seq 200); do sh -c true; done`
 * therefore died around iteration 30 even though only two processes were
 * alive at a time.
 *
 * This test pins the two properties the fix has to keep:
 *
 *   1. CHURN — 200 sequential `sh -c true` (fork+exec+wait, one at a time)
 *      all exit 0 and the highest kernel slot number stays flat (2), i.e.
 *      slots are recycled and the kernel tables do not grow with session
 *      length.
 *   2. CONCURRENCY — 64 background children (`sleep 1 &`) are all live at
 *      once: the kernel must hold >32 slots, so its tables grow past the old
 *      limit (fdCap/sigCap >= 33).  Every child slot is handed back to the
 *      free list when the shell reaps it.
 *   3. LONG LOOP — 1000 fork+exec+wait iterations with a constant slot
 *      high-water mark, which is the case that killed the old build.
 *   4. MEMORY — the per-slot kernel footprint, measured by growing the kernel
 *      tables to 32/256/1024 slots directly through the exports (no guest
 *      image involved): this is what bounds the live process count now.
 *
 * Honest limits, printed and checked here:
 *   - `sleep` in this guest advances a virtual clock (see
 *     lx_clock_nanosleep), so the concurrent children are co-resident
 *     (runnable, holding fd/signal rows) rather than running in parallel; the
 *     adapter is a single-threaded cooperative scheduler.
 *   - One live guest process is one WebAssembly.Instance of an ~11 MB wasm
 *     module with ~41 MB of linear memory, so the practical ceiling for
 *     *guest* processes is linear memory, not the kernel table.  The kernel
 *     side is measured here exactly; the guest side is reported as bytes.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-proc-slot-node.mjs
 *   CHURN=200 CONC=64 LOOP=1000 node web/x64-alpine/tests/check-proc-slot-node.mjs
 *
 * The three guest legs (churn, concurrency, long loop) fork 1,264 processes
 * between them and cost ~2,000 MiB of host RSS, so they are OPT-IN: without
 * `C6OS_HEAVY_TESTS=1` each one prints
 * `skip (heavy: set C6OS_HEAVY_TESTS=1)` and the suite still exits 0.  The
 * kernel-table memory leg (4) needs no guest process and always runs.  Run the
 * heavy form through the wrapper, one at a time:
 *
 *   C6OS_HEAVY_TESTS=1 node tools/ci/heavy-run.mjs --max 12G -- \
 *       node web/x64-alpine/tests/check-proc-slot-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { heavyEnabled, heavyGate } from './heavy-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const CHURN = Number(process.env.CHURN || 200);
const CONC = Number(process.env.CONC || 64);
const LOOP = Number(process.env.LOOP || 1000);

const { createRuntime } = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);

const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}
function note(msg) {
	notes.push(msg);
	console.log('NOTE ' + msg);
}
function kb(n) {
	return n === null || n === undefined ? 'null' : `${(n / 1024).toFixed(1)} KiB`;
}

/* A tty with no input: a top-level process that reads it gets EAGAIN, which is
 * exactly what an idle terminal does.  `write` captures the guest output. */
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
const guestBytes = fs.statSync(GUEST).size;

/* Boot one runtime and run `script` through `busybox sh -c`.  `options` is
 * merged over the boot arguments: the concurrency leg uses it to lift the
 * host-side child-instance ceiling, because what it measures is the *kernel*
 * row count, not how many images the host is willing to hold. */
async function runGuest(script, options = {}) {
	const tty = new IdleTty();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh', '-c', script],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
		...options,
	});
	const t0 = Date.now();
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	const stats = rt.stats();
	return {
		rc, trap, stats,
		ms: Date.now() - t0,
		out: tty.output().toString('utf8'),
		rssBytes: process.memoryUsage().rss,
	};
}

/* `$((...))` arithmetic is compiled out of this guest (`sh: line 1: syntax
 * error: support for $((arith)) is disabled`), so loops use a literal list. */
function numbers(n) {
	const out = [];
	for (let i = 1; i <= n; i += 1) out.push(String(i));
	return out.join(' ');
}

/* ------------------------------------------------------------------------- */
/* 1. CHURN: 200 sequential fork+exec+wait, all rc 0, slot high-water flat.  */
/* ------------------------------------------------------------------------- */
/* The body is a function, so gating it is one call: re-indenting
 * the block would rewrite lines this change is not about. */
async function churnLeg() {
console.log(`== churn: ${CHURN} x \`sh -c true\``);
const churn = await runGuest(
	`for i in ${numbers(CHURN)}; do sh -c true || echo "CHURNFAIL $i"; done\n` +
	'echo CHURN_DONE\n');
console.log(`   rc=${churn.rc} forks=${churn.stats.forkCount} execs=${churn.stats.execCount} ` +
	`ms=${churn.ms} maxSlot=${churn.stats.kernelSlots.max} ` +
	`reuses=${churn.stats.kernelSlots.reuses} released=${churn.stats.kernelSlots.released}`);
check(churn.trap === null, `churn: trap ${churn.trap}`);
check(/CHURN_DONE/.test(churn.out), 'churn: missing CHURN_DONE');
check(!/CHURNFAIL/.test(churn.out), 'churn: at least one `sh -c true` exited non-zero');
check(churn.stats.forkCount === CHURN, `churn: forkCount ${churn.stats.forkCount} != ${CHURN}`);
check(churn.stats.execCount === CHURN, `churn: execCount ${churn.stats.execCount} != ${CHURN}`);
check(churn.stats.kernelSlots.max <= 3,
	`churn: slot high-water ${churn.stats.kernelSlots.max} grew with session length`);
check(churn.stats.kernelSlots.reuses >= CHURN - 1,
	`churn: only ${churn.stats.kernelSlots.reuses} slot reuses for ${CHURN} processes`);
}

if (heavyGate(`churn: ${CHURN} forks inside the guest`)) await churnLeg();
/* ------------------------------------------------------------------------- */
/* 2. CONCURRENCY: N live children at once -> kernel tables past 32 slots.   */
/* ------------------------------------------------------------------------- */
/* The body is a function, so gating it is one call: re-indenting
 * the block would rewrite lines this change is not about. */
async function concLeg() {
console.log(`== concurrency: ${CONC} x \`sleep 1 &\` + wait`);
const conc = await runGuest(
	`for i in ${numbers(CONC)}; do sleep 1 & done\n` +
	'ls /proc >/dev/null\n' +
	'wait\n' +
	'echo CONC_DONE\n',
	/* This leg's subject is the KERNEL row count, so the host-side
	 * child-image ceiling is lifted: 64 co-resident guest images is
	 * exactly what `C6OS_MAX_CHILD_INSTANCES=0` exists for (the default
	 * 16 is a page default, not a kernel limit). */
	{ maxChildInstances: 0 });
const cs = conc.stats.kernelSlots;
console.log(`   rc=${conc.rc} forks=${conc.stats.forkCount} execs=${conc.stats.execCount} ` +
	`ms=${conc.ms} maxSlot=${cs.max} fdCap=${cs.fdCap} sigCap=${cs.sigCap} ` +
	`free=${cs.free.length} released=${cs.released}`);
check(conc.trap === null, `concurrency: trap ${conc.trap}`);
check(/CONC_DONE/.test(conc.out), 'concurrency: missing CONC_DONE');
check(conc.stats.forkCount === CONC + 1,
	`concurrency: forkCount ${conc.stats.forkCount} != ${CONC + 1} (children + ls)`);
/* The background children are created runnable and stay alive until `wait`
 * reaps them, so the slot high-water mark is exactly the simultaneous live
 * set: the shell + CONC children (+ the `ls` child) all own a row at once. */
check(cs.max >= CONC + 1,
	`concurrency: slot high-water ${cs.max} < ${CONC + 1}, children were not co-resident`);
/* The old kernel rejected slot 32; holding CONC > 32 rows at once is the
 * regression this test exists for. */
check(cs.max > 32 || CONC <= 32,
	`concurrency: only ${cs.max} slots ever used, the >32-slot path was not exercised`);
check(cs.fdCap >= cs.max && cs.sigCap >= cs.max,
	`concurrency: table cap fd=${cs.fdCap} sig=${cs.sigCap} below slot high-water ${cs.max}`);
check(cs.released >= CONC - 1,
	`concurrency: only ${cs.released} slots released for ${CONC} children`);
note(`concurrent children are co-resident (runnable) but not running in ` +
	`parallel: the adapter is a single-threaded cooperative scheduler and this ` +
	`guest's sleep(1) advances a virtual clock, so it returns without blocking.`);
}

if (heavyGate(`concurrency: ${CONC} live children in the guest`)) {
	await concLeg();
}
/* ------------------------------------------------------------------------- */
/* 3. LONG LOOP: 1000 fork+exec+wait with a constant slot high-water mark.   */
/* ------------------------------------------------------------------------- */
/* The body is a function, so gating it is one call: re-indenting
 * the block would rewrite lines this change is not about. */
async function loopLeg() {
console.log(`== long loop: ${LOOP} fork+exec+wait`);
const loop = await runGuest(
	`for i in ${numbers(LOOP)}; do sh -c true || echo "LOOPFAIL $i"; done\n` +
	'echo LOOP_DONE\n');
const ls2 = loop.stats.kernelSlots;
console.log(`   rc=${loop.rc} forks=${loop.stats.forkCount} execs=${loop.stats.execCount} ` +
	`ms=${loop.ms} maxSlot=${ls2.max} reuses=${ls2.reuses} released=${ls2.released} ` +
	`rss=${(loop.rssBytes / (1 << 20)).toFixed(0)}MiB`);
check(loop.trap === null, `long loop: trap ${loop.trap}`);
check(/LOOP_DONE/.test(loop.out), 'long loop: missing LOOP_DONE');
check(!/LOOPFAIL/.test(loop.out), 'long loop: at least one iteration exited non-zero');
check(loop.stats.forkCount === LOOP, `long loop: forkCount ${loop.stats.forkCount} != ${LOOP}`);
check(loop.stats.execCount === LOOP, `long loop: execCount ${loop.stats.execCount} != ${LOOP}`);
check(ls2.max <= 3, `long loop: slot high-water ${ls2.max} grew to the process count`);
note(`after ${LOOP} processes the kernel still uses slots 0..${ls2.max - 1} ` +
	`(next=${ls2.next}, freed=${ls2.released}, reused=${ls2.reuses})`);
}

if (heavyGate(`long loop: ${LOOP} forks inside the guest`)) await loopLeg();
/* ------------------------------------------------------------------------- */
/* 4. MEMORY: per-slot kernel cost, grown through the exports only.          */
/* ------------------------------------------------------------------------- */
console.log('== memory: kernel tables grown to 32 / 256 / 1024 slots');
const memRows = [];
for (const target of [32, 256, 1024]) {
	const tty = new IdleTty();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh', '-c', 'exit'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});
	const kx = rt.kernel.exports;
	/* A stale c6os.wasm (pre-dynamic-tables) has no diagnostics exports; say so
	 * instead of dying on `undefined()`. */
	const haveProbe = typeof kx.wasm_arena_used === 'function' &&
		typeof kx.wasm_arena_bytes === 'function' &&
		typeof kx.wasm_proc_fd_cap === 'function' &&
		typeof kx.wasm_proc_sig_cap === 'function';
	check(haveProbe, `memory: kernel lacks wasm_arena_*/wasm_proc_*_cap exports ` +
		`(stale ${path.basename(C6OS)}? rebuild it)`);
	if (!haveProbe) continue;
	const before = {
		used: Number(kx.wasm_arena_used()), bytes: Number(kx.wasm_arena_bytes()),
		mem: rt.kernelMemory.buffer.byteLength,
		fdCap: Number(kx.wasm_proc_fd_cap()), sigCap: Number(kx.wasm_proc_sig_cap()),
	};
	let allocated = 0;
	for (let slot = 1; slot < target; slot += 1) {
		const pid = 1000 + slot;
		const rcAlloc = Number(kx.wasm_proc_alloc(pid, 1, slot));
		const rcIds = Number(BigInt.asIntN(64, BigInt(kx.wasm_proc_set_ids(slot, pid, pid, 0))));
		if (rcAlloc >= 0 && rcIds === 0) allocated += 1;
	}
	const after = {
		used: Number(kx.wasm_arena_used()), bytes: Number(kx.wasm_arena_bytes()),
		mem: rt.kernelMemory.buffer.byteLength,
		fdCap: Number(kx.wasm_proc_fd_cap()), sigCap: Number(kx.wasm_proc_sig_cap()),
	};
	/* Free every row again so this is a measurement, not a leak. */
	for (let slot = 1; slot < target; slot += 1) {
		Number(BigInt.asIntN(64, BigInt(kx.wasm_proc_free(slot))));
	}
	memRows.push({ target, allocated, before, after, rt });
	console.log(`   slots<${target}: alloc=${allocated} fdCap=${after.fdCap} ` +
		`sigCap=${after.sigCap} arena=${kb(after.used)} (was ${kb(before.used)}) ` +
		`mapped=${kb(after.bytes)} kernelMem=${kb(after.mem)} (was ${kb(before.mem)})`);
	check(allocated === target - 1,
		`memory: only ${allocated}/${target - 1} slots accepted at target ${target}`);
	check(after.fdCap >= target, `memory: fdCap ${after.fdCap} < ${target}`);
	check(after.sigCap >= target, `memory: sigCap ${after.sigCap} < ${target}`);
}
const m1 = memRows[0], m1024 = memRows[memRows.length - 1];
const perSlot = (m1024.after.used - m1.before.used) / 1024;
note(`kernel tables: 1024 slots cost ${kb(m1024.after.used)} of bump arena ` +
	`(~${perSlot.toFixed(0)} B per slot, which includes the 2x waste of doubling: ` +
	`the steady-state row is an fd row 256x4 B + a 2112 B signal row + an 8 B pid ` +
	`slot); kernel linear memory there is ${kb(m1024.after.mem)}.`);
note(`one *guest* process is still one instance of an ${(guestBytes / 1048576).toFixed(1)} MB ` +
	`module with ~41 MB of linear memory, so the practical ceiling for live ` +
	`guest processes is host memory, not the kernel table.`);

/* ------------------------------------------------------------------------- */
console.log('');
for (const msg of notes) console.log('note: ' + msg);
if (failures.length > 0) {
	console.error('FAIL: ' + failures.length + ' check(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	const heavy = heavyEnabled()
		? `(${CHURN} churn, ${CONC} concurrent, ${LOOP} loop, 1024-slot tables)`
		: '(kernel tables only; the guest legs were skipped, '
			+ 'C6OS_HEAVY_TESTS=1 runs them)';
	console.log('PASS: kernel slots are dynamic and recycled ' + heavy);
}