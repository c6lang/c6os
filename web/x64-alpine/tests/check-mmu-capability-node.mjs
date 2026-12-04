#!/usr/bin/env node
/*
 * check-mmu-capability-node.mjs — the guest software-MMU capability surface.
 *
 * The x64lang guest wasm has an *opt-in* software MMU: a build with
 * -DX64_SOFT_MMU=1 + wasm/x64_mmu.c exports the X64_MMU_EXPORT API
 * (x64_mmu_bootstrap, x64_mmu_init, x64_mmu_map, x64_mmu_protect,
 * x64_mmu_translate, x64_mmu_stat, x64_mmu_fork, ...); a plain build exports
 * none of them.  This test proves the host can tell the two apart, and that
 * the result reaches the status surface without changing default behaviour:
 *
 *   1. detectSoftMmu() on synthetic export objects:
 *      - no MMU exports                    -> present=false, api=[], 'none'
 *      - x64_mmu_bootstrap only (a stub)   -> present=false (need a probe too)
 *      - bootstrap + translate + stat      -> present=true and stats readable
 *      (presence is a capability claim, not proof that every access uses the
 *      page table; see the README "Software MMU" section.)
 *   2. the shipped soft-MMU guest boots and reports 'soft' plus the API names
 *      in rt.mmu / rt.stats(); x64_mmu_stat counters are readable after run.
 *   3. a hand-written wasm module with no x64_mmu_* exports reports 'none'.
 *   4. requireSoftMmu:true with that non-MMU guest fails cleanly instead of
 *      silently running with window range checks only.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-mmu-capability-node.mjs
 *   GUEST=/path/to/other.wasm node web/x64-alpine/tests/check-mmu-capability-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const { createRuntime, detectSoftMmu, softMmuInfo } = await import(
	pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(
	pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);

const failures = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

/* A minimal valid wasm module with `memory` and an empty `_start`, and no
 * x64_mmu_* exports at all.  This is the non-MMU guest shape. */
const NON_MMU_GUEST = Uint8Array.from([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, /* magic + version */
	0x01, 0x04, 0x01, 0x60, 0x00, 0x00, /* type: () -> () */
	0x03, 0x02, 0x01, 0x00, /* func: one of type 0 */
	0x05, 0x03, 0x01, 0x00, 0x01, /* memory: min 1 page */
	0x07, 0x13, 0x02, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
	0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, /* exports */
	0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b, /* code: empty _start */
]);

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

async function bootGuest(guestWasm, options = {}) {
	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	return createRuntime({
		c6osWasm,
		guestWasm,
		tty: new ScriptedTty(),
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh', '-c', 'echo mmu'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
		...options,
	});
}

/* -------------------------------------------------------------------------
 * 1. detectSoftMmu() on synthetic exports objects.
 * ---------------------------------------------------------------------- */
const noneExports = {
	memory: new WebAssembly.Memory({ initial: 1 }),
	_start() {},
	x64_program_abi() { return 1n; },
};
const noneInfo = detectSoftMmu(noneExports);
check(noneInfo.present === false, 'non-MMU exports must not be present');
check(noneInfo.api.length === 0, 'non-MMU exports must report an empty api list');
check(noneInfo.missing.includes('x64_mmu_bootstrap'),
	'non-MMU exports must report x64_mmu_bootstrap as missing');
check(softMmuInfo(noneExports).present === false, 'softMmuInfo() alias disagrees');
console.log(`[synthetic non-MMU] present=${noneInfo.present} api=${JSON.stringify(noneInfo.api)}`);

/* A module that exports the bootstrap name but nothing callable as a table
 * operation is a stub claim, not a soft MMU. */
const stubInfo = detectSoftMmu({
	x64_mmu_bootstrap() { return 0n; },
	x64_mmu_init() {},
});
check(stubInfo.present === false,
	'bootstrap without x64_mmu_translate/x64_mmu_stat must not be present');
check(stubInfo.api.includes('x64_mmu_bootstrap'),
	'stub api list should still show the exported name');
console.log(`[synthetic stub] present=${stubInfo.present} api=${JSON.stringify(stubInfo.api)}`);

/* A non-function property with an MMU-ish name must not count either. */
check(detectSoftMmu({ x64_mmu_bootstrap: 1, x64_mmu_translate: 2 }).present === false,
	'non-function x64_mmu_* properties must not count as capability');

const claimExports = {
	x64_mmu_bootstrap() { return 0n; },
	x64_mmu_translate() { return 0n; },
	x64_mmu_stat() { return 0n; },
};
const claimInfo = detectSoftMmu(claimExports);
check(claimInfo.present === true, 'bootstrap + translate/stat must be present');
check(claimInfo.api.includes('x64_mmu_bootstrap'), 'claim api lacks x64_mmu_bootstrap');
check(claimInfo.stats && claimInfo.stats.accesses === 0,
	'claim stats should be readable (all-zero before any access)');
console.log(`[synthetic claim] present=${claimInfo.present} api=${JSON.stringify(claimInfo.api)} ` +
	`stats=${JSON.stringify(claimInfo.stats)}`);

/* -------------------------------------------------------------------------
 * 2. Shipped soft-MMU guest: capability reaches rt.mmu and rt.stats().
 * ---------------------------------------------------------------------- */
const rt = await bootGuest(fs.readFileSync(GUEST));
console.log(`guest=${GUEST}`);
console.log(`rt.mmu.present=${rt.mmu && rt.mmu.present} ` +
	`apiCount=${rt.mmu && rt.mmu.api.length}`);
check(rt.mmu && rt.mmu.present === true, 'shipped guest must report a soft MMU');
check(rt.mmu && rt.mmu.api.includes('x64_mmu_bootstrap'),
	'rt.mmu.api must contain x64_mmu_bootstrap');
check(rt.mmu && rt.mmu.api.includes('x64_mmu_translate'),
	'rt.mmu.api must contain x64_mmu_translate');
check(rt.mmu && rt.mmu.api.includes('x64_mmu_stat'),
	'rt.mmu.api must contain x64_mmu_stat');

const beforeRun = rt.stats();
check(beforeRun.mmu === 'soft', `pre-run stats.mmu expected 'soft', got '${beforeRun.mmu}'`);
check(beforeRun.mmuApi.includes('x64_mmu_bootstrap'),
	'pre-run stats.mmuApi must contain x64_mmu_bootstrap');
check(beforeRun.mmuRequired === false, 'mmuRequired must default to false');

const result = rt.run();
const stats = rt.stats();
check(result.exitCode === 0, `guest exit code ${result.exitCode} (expected 0)`);
check(stats.mmu === 'soft', `post-run stats.mmu expected 'soft', got '${stats.mmu}'`);
check(stats.mmuApi.includes('x64_mmu_bootstrap'),
	'post-run stats.mmuApi must contain x64_mmu_bootstrap');
check(stats.mmuStats && typeof stats.mmuStats.accesses === 'number',
	'post-run stats.mmuStats must expose numeric x64_mmu_stat counters');
check(stats.processes.every((p) => p.mmu === 'soft'),
	'every guest process must report the same soft-MMU capability');
console.log(`[shipped guest] stats.mmu=${stats.mmu} ` +
	`bootstrap=${stats.mmuApi.includes('x64_mmu_bootstrap')} ` +
	`accesses=${stats.mmuStats && stats.mmuStats.accesses} ` +
	`maps=${stats.mmuStats && stats.mmuStats.maps}`);

/* -------------------------------------------------------------------------
 * 3. Non-MMU guest: honest 'none', no enforcement by default.
 * ---------------------------------------------------------------------- */
const rtNone = await bootGuest(NON_MMU_GUEST);
const noneStats = rtNone.stats();
check(noneStats.mmu === 'none', `non-MMU stats.mmu expected 'none', got '${noneStats.mmu}'`);
check(noneStats.mmuApi.length === 0, 'non-MMU stats.mmuApi must be empty');
check(noneStats.mmuStats === null, 'non-MMU stats.mmuStats must be null');
console.log(`[non-MMU guest] stats.mmu=${noneStats.mmu} api=${JSON.stringify(noneStats.mmuApi)} ` +
	`mmuStats=${JSON.stringify(noneStats.mmuStats)}`);

/* -------------------------------------------------------------------------
 * 4. requireSoftMmu:true rejects the non-MMU guest through the fail path.
 * ---------------------------------------------------------------------- */
let requireError = null;
try {
	await bootGuest(NON_MMU_GUEST, { requireSoftMmu: true });
} catch (err) {
	requireError = err;
}
check(requireError !== null, 'requireSoftMmu:true should reject a non-MMU guest');
check(/requireSoftMmu/.test(String(requireError && requireError.message)),
	'rejection message should name requireSoftMmu: ' +
	String(requireError && requireError.message));
check(/x64_mmu_bootstrap/.test(String(requireError && requireError.message)),
	'rejection message should name the missing x64_mmu_bootstrap API');
console.log(`[requireSoftMmu] rejected: ${String(requireError && requireError.message)}`);

if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: MMU capability detection, status plumbing, and requireSoftMmu');
}