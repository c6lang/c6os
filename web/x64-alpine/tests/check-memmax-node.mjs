#!/usr/bin/env node
/*
 * check-memmax-node.mjs — the guest page stack can use the whole wasm32 ceiling.
 *
 * The page-stack guest (x64lang IR + the soft-MMU runtime) used to be pinned to
 * small fixed windows: a 16 MiB mmap window in the linker constants and a 4 MiB
 * brk window, both emitted as static globals whose size was the hard cap.  This
 * test proves the X2m layout -- 128 MiB of brk address space and a 1 GiB mmap
 * window whose span reaches the wasm32 ceiling -- and that the ceiling is real:
 *
 *   1. the artifact's declared memory limit (its memory section) permits the
 *      4 GiB wasm32 maximum, and its initial memory is *not* the window size
 *      (the windows are address space, not .bss);
 *   2. the emitted window table passes the lifter's own geometry rule and the
 *      kind-3 (mmap) row really is >= 1 GiB of usable address space;
 *   3. brk/heap is demand-paged: touching one page 1 MiB into a 128 MiB window
 *      grows linear memory by about a page, not by the window;
 *   4. a 64 MiB / 256 MiB / 1 GiB mapping ladder works through the same
 *      x64_mmu_map call sys_mmap uses, and each rung reports its peak
 *      `memory.buffer.byteLength` and wall time;
 *   5. the ceiling answers ENOMEM, not a trap: a mapping that does not fit
 *      returns -1 through the API and leaves the buffer size unchanged;
 *   6. after freeing, the pages are gone (a probe of the freed range misses)
 *      and the guest still runs a real command -- the page stack and the tty
 *      path are intact.
 *
 * The test drives the guest's own exported page-stack API
 * (x64_mmu_window_get / x64_mmu_map / x64_mmu_poke / x64_mmu_stat), because
 * that is exactly the entry point sys_mmap and the demand fault path use; it
 * does not re-implement any of it in JS.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-memmax-node.mjs
 *   GUEST=/tmp/memmax/memmax.wasm node .../check-memmax-node.mjs
 *
 * Exit code 0 = every assertion held.  Every measurement is printed, so the
 * numbers can be quoted even when the artifact changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
/* Out-of-tree runs (a candidate artifact built under /tmp) keep the harness in
 * the repo but the kernel/image/vfs from the checkout: X64ALPINE_BASE names it. */
const BASE = process.env.X64ALPINE_BASE
	? path.resolve(process.env.X64ALPINE_BASE)
	: path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const WASM32_MAX = 4 * GIB;

const failures = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}
function mib(n) { return (n / MIB).toFixed(1) + ' MiB'; }

/* -------------------------------------------------------------------------
 * 1. The artifact's declared memory ceiling, from its own memory section.
 *
 * wasm-ld writes one memory type: flags 0x00 (min only) or 0x01 (min+max).
 * A module without a maximum can still grow to the engine's wasm32 limit, but
 * only a declared maximum is a *contract*; the memmax build declares 4 GiB.
 * ---------------------------------------------------------------------- */
function memorySection(bytes) {
	let off = 8;
	let minPages = null;
	let maxPages = null;
	while (off + 1 <= bytes.length) {
		const id = bytes[off];
		off += 1;
		let len = 0;
		let shift = 0;
		for (;;) {
			const b = bytes[off];
			off += 1;
			len |= (b & 0x7f) << shift;
			shift += 7;
			if (!(b & 0x80)) break;
		}
		const end = off + len;
		if (id === 5) {
			const count = bytes[off];
			let p = off + 1;
			if (count < 1) break;
			const flags = bytes[p];
			p += 1;
			let min = 0;
			shift = 0;
			for (;;) {
				const b = bytes[p];
				p += 1;
				min |= (b & 0x7f) << shift;
				shift += 7;
				if (!(b & 0x80)) break;
			}
			minPages = min;
			if (flags & 0x01) {
				let max = 0;
				shift = 0;
				for (;;) {
					const b = bytes[p];
					p += 1;
					max |= (b & 0x7f) << shift;
					shift += 7;
					if (!(b & 0x80)) break;
				}
				maxPages = max;
			}
			break;
		}
		off = end;
	}
	return { minPages, maxPages };
}

const guestBytes = fs.readFileSync(GUEST);
const declared = memorySection(guestBytes);
const declaredMax = declared.maxPages === null ? null : declared.maxPages * 65536;
const declaredMin = declared.minPages === null ? null : declared.minPages * 65536;
console.log(`guest=${GUEST} bytes=${guestBytes.length}`);
console.log(`[memory section] initial=${declaredMin} (${mib(declaredMin)}) ` +
	`max=${declaredMax === null ? 'none' : `${declaredMax} (${mib(declaredMax)})`}`);
check(declaredMin !== null, 'the guest must declare a memory');
check(declaredMax === null || declaredMax >= WASM32_MAX,
	`declared maximum ${declaredMax} must permit the 4 GiB wasm32 ceiling`);
/* The windows are address space in soft-MMU mode: the initial memory must not
 * grow by the mmap window (1 GiB) just because the window did. */
check(declaredMin === null || declaredMin < 64 * MIB,
	`initial memory ${declaredMin} must stay small (windows are not .bss)`);

/* -------------------------------------------------------------------------
 * 2. Boot the real guest through the adapter, then drive its page stack.
 * ---------------------------------------------------------------------- */
const { createRuntime } = await import(
	pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(
	pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);

class ScriptedTty {
	constructor(input = '') {
		this.input = Buffer.from(input, 'utf8');
		this.pos = 0;
		this.chunks = [];
		this.termios = null;
	}
	read(max) {
		if (this.pos >= this.input.length) return new Uint8Array(0);
		const n = Math.min(max, this.input.length - this.pos);
		const out = this.input.subarray(this.pos, this.pos + n);
		this.pos += n;
		return new Uint8Array(out);
	}
	readInto(dst, off, len) {
		const bytes = this.read(len);
		dst.set(bytes, off);
		return bytes.length;
	}
	poll() { return this.pos < this.input.length ? 0x1 : 0; }
	pollWait() { return 0; }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	setTermios(buf) { this.termios = Buffer.from(buf); }
	windowSize() { return { cols: 100, rows: 30 }; }
	output() { return Buffer.concat(this.chunks); }
}

const c6osWasm = fs.readFileSync(C6OS);
const manifest = JSON.parse(fs.readFileSync(
	path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
const tty = new ScriptedTty();
const rt = await createRuntime({
	c6osWasm,
	guestWasm: guestBytes,
	tty,
	fs: new ImageFs(manifest, blob),
	argv: ['busybox', 'sh', '-c', 'echo memmax-after-free'],
	envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
	log: () => {},
});
const ex = rt.guest.exports;
const mem = rt.guestMemory;
if (!(mem instanceof WebAssembly.Memory)) {
	console.error('FAIL: guest exports no memory');
	process.exit(1);
}
check(typeof ex.x64_mmu_map === 'function', 'guest must export x64_mmu_map');
check(typeof ex.x64_mmu_window_get === 'function', 'guest must export x64_mmu_window_get');

/* The views are re-created after every growth: a wasm memory.grow detaches the
 * old ArrayBuffer, so a cached view would throw instead of measuring. */
function u64At(ptr) { return Number(new DataView(mem.buffer).getBigUint64(ptr, true)); }
function byteAt(ptr) { return new Uint8Array(mem.buffer)[ptr]; }

ex.x64_mmu_init();
check(Number(ex.x64_mmu_bootstrap()) === 0, 'x64_mmu_bootstrap() must succeed');
check(Number(ex.x64_mmu_window_check()) === 0,
	'every emitted window must satisfy the span/guard-page geometry rule');

const pid = Number(ex.x64_mmu_current_pid());
const outPtr = Number(ex.x64_mmu_reserve(64n));
check(outPtr !== 0, 'x64_mmu_reserve(64) must return a scratch block');
const rows = [];
const nwin = Number(ex.x64_mmu_window_count());
for (let i = 0; i < nwin; i += 1) {
	check(Number(ex.x64_mmu_window_get(BigInt(i), outPtr)) === 0, `window_get(${i})`);
	rows.push({
		index: i,
		base: u64At(outPtr),
		span: u64At(outPtr + 8),
		data: u64At(outPtr + 16),
		kind: u64At(outPtr + 24),
	});
}
console.log('[window table] index base span data kind');
for (const r of rows) {
	console.log(`  ${r.index}  0x${r.base.toString(16)} span=${mib(r.span)} ` +
		`data=${mib(r.data)} kind=${r.kind}`);
}
const heapRow = rows.find((r) => r.kind === 2 && r.base !== 0 && r.data >= 64 * MIB)
	|| rows.find((r) => r.kind === 2);
const mmapRow = rows.find((r) => r.kind === 3);
check(mmapRow !== undefined, 'the guest must emit a kind-3 (mmap) window row');
check(heapRow !== undefined, 'the guest must emit a kind-2 (heap) window row');
check(mmapRow && mmapRow.data >= GIB,
	`mmap window must offer >= 1 GiB of usable address space (got ` +
	`${mmapRow ? mib(mmapRow.data) : 'none'})`);
check(heapRow && heapRow.data >= 64 * MIB,
	`heap window must offer >= 64 MiB of address space (got ` +
	`${heapRow ? mib(heapRow.data) : 'none'})`);

/* -------------------------------------------------------------------------
 * 3. brk/heap: one page faulted in at a time, and the whole 128 MiB usable.
 *
 * Phase A proves demand paging: touching one page 1 MiB into the window grows
 * linear memory by about a page, not by the window.  Phase B proves capacity:
 * touching every page of the window really does materialize all of it, which is
 * what a guest `malloc(128 MiB); memset(...)` does.
 * ---------------------------------------------------------------------- */
const startBytes = mem.buffer.byteLength;
/* A 64-bit pattern, so a 32-bit-truncating path cannot pass by accident. */
const HEAP_WORD = 0x6d656d6d61786fn;
const heapWindow = heapRow.data;

/* Phase A: demand. */
const demandOff = 1 * MIB;
const tDemand = process.hrtime.bigint();
let rcDemand = Number(ex.x64_mmu_poke(pid, BigInt(heapRow.base + demandOff), 8n, HEAP_WORD));
const msDemand = Number(process.hrtime.bigint() - tDemand) / 1e6;
const demandBytes = mem.buffer.byteLength;
console.log(`[brk demand] heap+${mib(demandOff)}: rc=${rcDemand} ` +
	`readback=0x${ex.x64_mmu_peek(pid, BigInt(heapRow.base + demandOff), 8n).toString(16)} ` +
	`memory=${mib(demandBytes)} (+${mib(demandBytes - startBytes)}) ${msDemand.toFixed(2)} ms`);
check(rcDemand === 0, `poking heap+${demandOff} must succeed`);
check(ex.x64_mmu_peek(pid, BigInt(heapRow.base + demandOff), 8n) === HEAP_WORD,
	`readback at heap+${demandOff} must match`);
check(demandBytes - startBytes < 8 * MIB,
	`one heap page must be demand-paged, not the window ` +
	`(grew ${mib(demandBytes - startBytes)})`);

/* Phase B: capacity.  One poke per 4 KiB page across the whole window. */
const npages = heapWindow / 0x1000;
let touched = 0;
let badTouch = 0;
const tSweep = process.hrtime.bigint();
for (let i = 0; i < npages; i += 1) {
	const va = heapRow.base + i * 0x1000;
	const v = HEAP_WORD + BigInt(i & 0xff);
	if (Number(ex.x64_mmu_poke(pid, BigInt(va), 8n, v)) !== 0) badTouch += 1;
	else touched += 1;
}
const msSweep = Number(process.hrtime.bigint() - tSweep) / 1e6;
const sweepBytes = mem.buffer.byteLength;
console.log(`[brk capacity] touched ${touched}/${npages} pages of a ${mib(heapWindow)} ` +
	`window (${badTouch} failed) memory=${mib(sweepBytes)} ` +
	`(+${mib(sweepBytes - startBytes)}) ${msSweep.toFixed(0)} ms`);
check(badTouch === 0, `every page of the heap window must be writable (${badTouch} failed)`);
check(touched === npages, `the sweep must cover every page (${touched}/${npages})`);
check(sweepBytes - startBytes >= heapWindow * 0.9,
	`a fully touched ${mib(heapWindow)} heap window must materialize it ` +
	`(grew ${mib(sweepBytes - startBytes)})`);
/* Sampled readback: the first, middle and last page still hold their pattern. */
for (const i of [0, Math.floor(npages / 2), npages - 1]) {
	const v = HEAP_WORD + BigInt(i & 0xff);
	check(ex.x64_mmu_peek(pid, BigInt(heapRow.base + i * 0x1000), 8n) === v,
		`heap page ${i} must read back its pattern`);
}
check(Number(ex.x64_mmu_stat(47n)) >= npages / 2,
	`demand_pages stat must count the faults (got ${Number(ex.x64_mmu_stat(47n))})`);

/* -------------------------------------------------------------------------
 * 4. The mapping ladder: 64 MiB / 256 MiB / 1 GiB, through x64_mmu_map.
 * ---------------------------------------------------------------------- */
const ROMAPS = [64 * MIB, 256 * MIB, GIB];
let bump = 0;
let peak = mem.buffer.byteLength;
let lastBase = 0;
const ladder = [];
for (const size of ROMAPS) {
	const base = mmapRow.base + bump;
	lastBase = base;
	bump += size;
	const t0 = process.hrtime.bigint();
	const rc = Number(ex.x64_mmu_map(pid, BigInt(base), BigInt(size), 3));
	const ms = Number(process.hrtime.bigint() - t0) / 1e6;
	peak = Math.max(peak, mem.buffer.byteLength);
	ladder.push({ size, base, rc, ms, peak: mem.buffer.byteLength });
	console.log(`[mmap ladder] ${mib(size)}: rc=${rc} memory=${mib(mem.buffer.byteLength)} ` +
		`peak=${mib(peak)} ${ms.toFixed(1)} ms`);
	check(rc === 0, `mapping ${mib(size)} must succeed (rc=${rc})`);
	if (rc === 0) {
		/* Touch both ends through the page table: the frames are real. */
		for (const at of [base, base + size - 0x1000]) {
			const prc = Number(ex.x64_mmu_poke(pid, BigInt(at), 8n, 0x1234n));
			check(prc === 0, `touching ${mib(size)} mapping at 0x${at.toString(16)}`);
			check(Number(ex.x64_mmu_peek(pid, BigInt(at), 8n)) === 0x1234,
				`readback at 0x${at.toString(16)} of the ${mib(size)} mapping`);
		}
	}
}
check(peak - startBytes >= GIB,
	`the ladder must push linear memory past 1 GiB (reached ${mib(peak)}, ` +
	`started at ${mib(startBytes)})`);

/* -------------------------------------------------------------------------
 * 5. Past the ceiling: ENOMEM through the API, never a trap or a truncation.
 * ---------------------------------------------------------------------- */
const beforeEnomem = mem.buffer.byteLength;
let enomemTrap = null;
let enomemRc = 0;
try {
	enomemRc = Number(ex.x64_mmu_map(pid, BigInt(mmapRow.base + bump),
		BigInt(3 * GIB), 3));
} catch (err) {
	enomemTrap = err;
}
const afterEnomem = mem.buffer.byteLength;
console.log(`[ceiling] map(3 GiB) -> rc=${enomemRc} ` +
	`threw=${enomemTrap === null ? 'no' : String(enomemTrap.message)} ` +
	`memory=${mib(afterEnomem)} (was ${mib(beforeEnomem)})`);
check(enomemTrap === null, `an over-ceiling mapping must not trap (${String(
	enomemTrap && enomemTrap.message)})`);
check(enomemRc === -1, `an over-ceiling mapping must return -1/ENOMEM, got ${enomemRc}`);
const enomemGrowth = afterEnomem - beforeEnomem;
check(enomemGrowth < 64 * MIB,
	`a failed over-ceiling mapping must not cost anything near its size ` +
	`(grew ${mib(enomemGrowth)}; the arena keeps what it already grew)`);
/* And it must not have stolen frames from the live mappings. */
check(Number(ex.x64_mmu_peek(pid, BigInt(lastBase + GIB - 0x1000), 8n)) === 0x1234,
	'the 1 GiB mapping must still read back after the failed one');

/* -------------------------------------------------------------------------
 * 6. Free everything: the pages are gone, and the guest still works.
 * ---------------------------------------------------------------------- */
const framesBeforeUnmap = Number(ex.x64_mmu_stat(23n));   /* high-water mark */
bump = 0;
for (const size of ROMAPS) {
	const base = mmapRow.base + bump;
	bump += size;
	check(Number(ex.x64_mmu_unmap(pid, BigInt(base), BigInt(size))) === 0,
		`unmapping ${mib(size)}`);
}
const framesAfterUnmap = Number(ex.x64_mmu_stat(23n));
console.log(`[free] frames handed out ${framesBeforeUnmap} -> ${framesAfterUnmap} ` +
	`(high-water mark; unmaps=${Number(ex.x64_mmu_stat(13n))})`);
check(Number(ex.x64_mmu_stat(13n)) >= ROMAPS.length,
	'every unmap must be counted by the page stack');
check(Number(ex.x64_mmu_peek(pid, BigInt(mmapRow.base), 8n)) === 0,
	'a freed address must miss in the page table');
/* linear memory cannot shrink -- a wasm module keeps what it grew -- so the
 * honest statement is that the *arena* is reusable, not that the buffer shrank. */
console.log(`[free] memory stays at ${mib(mem.buffer.byteLength)} ` +
	'(wasm cannot shrink); arena bytes_used=' +
	`${Number(ex.x64_mmu_bytes_used())}`);
check(Number(ex.x64_mmu_bytes_used()) > 0, 'the arena must still be usable after free');

const result = rt.run();
const output = tty.output().toString('utf8');
const stats = rt.stats();
console.log(`[guest after free] exitCode=${result.exitCode} ` +
	`output=${JSON.stringify(output.slice(0, 80))}`);
console.log(`[stats] mmu=${stats.mmu} maps=${stats.mmuStats && stats.mmuStats.maps} ` +
	`memoryBytes=${stats.processes[0] && stats.processes[0].memoryBytes}`);
check(result.exitCode === 0, `guest exit code ${result.exitCode} (expected 0) after free`);
check(output.includes('memmax-after-free'),
	'the guest must still produce its tty output after the ladder');

if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: page stack reaches the wasm32 ceiling, ENOMEM is honest, ' +
		'and the guest survives the ladder');
}