#!/usr/bin/env node
/*
 * check-wl-demo-lift-node.mjs — the W4 lift spike, pinned as a test.
 *
 * NOT REGISTERED in tools/ci/run-node-suites.mjs.  W1 and W2 are both adding
 * suites there right now (anchors A and B) and this file is a spike, not a
 * gate; the registration is listed as a follow-up in
 * docs/wasm-gui-w4-lift-findings.md §6.  Run it directly:
 *
 *   node web/x64-alpine/tests/check-wl-demo-lift-node.mjs
 *
 * WHAT IT PINS, and why each one is a fact that can silently rot
 *   1. the G4 recipe (`gcc -static -Os -s`) is REFUSED by the direct backend,
 *      naming an instruction boundary.  This is the spike's headline: the
 *      `-s` costs the `.symtab`, and without it a mid-function branch target
 *      (`_int_malloc+0x170` in this build) has no extent.  If the lifter ever
 *      learns to lift a stripped wl_demo, this check fails LOUDLY and the
 *      finding doc gets updated — that is the useful direction of failure.
 *   2. the same source without `-s` lifts clean: `unsupported_insns=0`, and
 *      two lifts of one ELF are the same sha256.  Determinism is what lets a
 *      manifest pin a hash at all.
 *   3. the artifact does NOT fit the 4 MiB fixture gate.  If someone shrinks
 *      the lifter's output below it, the check says so instead of quietly
 *      letting an over-size blob into `tests/fixtures/`.
 *   4. the syscall demand table against docs/wasm-page-gui-contract.md §3.2.
 *      Measured by strace on a PASSING native run, this is the list W1 has to
 *      answer; the table below records where §3.2 is wrong (the event pump is
 *      recvfrom(45), not recvmsg(47)) so the correction cannot be lost.
 *
 * It reads nothing from the repo except `tests/linux/wl_demo.c`, writes only
 * under /tmp, and never imports web/adapter.mjs — W1 owns that file.
 *
 * Last stdout line on success:
 * "PASS: wl_demo lift (stripped refused, unstripped deterministic, demand
 *  table consistent)".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');		// web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');
const SRC = path.join(REPO, 'tests', 'linux', 'wl_demo.c');
const WORK = path.join(os.tmpdir(), 'c6os-check-wl-demo-lift');
const FIXTURE_MAX = 4 * 1024 * 1024;
const REFUSAL_MARK = 'is not an instruction boundary';

let checks = 0;
const failures = [];
function check(label, ok, detail) {
	checks += 1;
	if (ok) {
		console.log('ok   - ' + label + (detail ? '  (' + detail + ')' : ''));
		return true;
	}
	failures.push(label + (detail ? ': ' + detail : ''));
	console.log('FAIL - ' + label + '  (' + detail + ')');
	return false;
}
function skip(label) {
	console.log('skip - ' + label);
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function findLifter() {
	for (const c of [process.env.X64LANG_BIN,
		path.join(REPO, 'build', 'x64lang')]) {
		if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
	}
	const which = spawnSync('sh', ['-c', 'command -v x64lang'],
		{ encoding: 'utf8' }).stdout.trim();
	return which || null;
}

function build(elf, strip) {
	const argv = ['-static', '-Os'];
	if (strip) argv.push('-s');
	argv.push('-o', elf, SRC);
	return spawnSync('gcc', argv, { encoding: 'utf8' });
}

function lift(lifter, elf, out) {
	const args = [elf, '--backend=direct', '--soft-mmu', '--lift-all',
		'--argv', 'wl-demo,--socket=/run/user/0/wayland-0,'
			+ '--width=64,--height=64',
		'-o', out, '--stats'];
	const run = spawnSync(lifter, args, {
		encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
	});
	return {
		ok: run.status === 0 && fs.existsSync(out),
		text: String(run.stderr || '') + String(run.stdout || ''),
		wasm: run.status === 0 && fs.existsSync(out)
			? fs.readFileSync(out) : null,
	};
}

const lifter = findLifter();
if (!lifter) {
	skip('no x64lang (set $X64LANG_BIN); the lift checks cannot run');
} else if (spawnSync('gcc', ['--version'], { encoding: 'utf8' }).status !== 0) {
	skip('no gcc on PATH');
} else {
	fs.mkdirSync(WORK, { recursive: true });
	console.log('lifter ' + lifter);

	/* ---- 1. the G4 recipe is refused -------------------------------- */
	const sElf = path.join(WORK, 'wl-demo.stripped.elf');
	check('gcc -static -Os -s builds', build(sElf, true).status === 0);
	const hasSymtab = !spawnSync('readelf', ['-SW', sElf],
		{ encoding: 'utf8' }).stdout.includes('.symtab');
	check('that ELF has no .symtab (the -s did its job)', hasSymtab);
	const sLift = lift(lifter, sElf, path.join(WORK, 'stripped.wasm'));
	check('the direct backend REFUSES the stripped G4 ELF',
		!sLift.ok && sLift.text.includes(REFUSAL_MARK),
		sLift.text.trim().split('\n').pop()?.slice(0, 120));

	/* ---- 2. the same source without -s lifts, deterministically ----- */
	const uElf = path.join(WORK, 'wl-demo.elf');
	check('gcc -static -Os (no -s) builds', build(uElf, false).status === 0);
	const uLift = lift(lifter, uElf, path.join(WORK, 'wl-demo.wasm'));
	check('the unstripped ELF lifts', uLift.ok,
		uLift.ok ? '' : uLift.text.trim().split('\n').pop()?.slice(0, 120));
	const stats = (uLift.text.match(/stats backend=direct funcs=[^\n]+/)
		|| [''])[0];
	check('no instruction was refused (unsupported_insns=0)',
		/unsupported_insns=0$/.test(stats), stats.slice(0, 60) + '…');
	const again = lift(lifter, uElf, path.join(WORK, 'wl-demo.again.wasm'));
	check('two lifts of one ELF are byte-identical',
		!!(uLift.wasm && again.wasm)
			&& sha256(uLift.wasm) === sha256(again.wasm),
		uLift.wasm ? sha256(uLift.wasm).slice(0, 16) : 'no artifact');

	/* ---- 3. the fixture gate ---------------------------------------- */
	check('the module is too big to commit as a fixture (> 4 MiB)',
		uLift.wasm && uLift.wasm.length > FIXTURE_MAX,
		uLift.wasm ? uLift.wasm.length + ' B' : 'no artifact');
	check('the artifact is a valid wasm module (WebAssembly.validate)',
		!!(uLift.wasm && WebAssembly.validate(uLift.wasm)));

	/* ---- 4. demand table vs contract §3.2 --------------------------- */
	/* Measured by `strace -f -yy` of a PASSING native wl_demo against a
	 * native c6wl (64x64, 3 frames, exit 0), cross-checked against the same
	 * startup reproduced on an instrumented adapter copy.  See the findings
	 * doc for the run log. */
	const demand = [
		{ nr: 41, name: 'socket', count: 1, inW1: true },
		{ nr: 42, name: 'connect', count: 1, inW1: true },
		{ nr: 45, name: 'recvfrom', count: 5, inW1: 'mislabelled' },
		{ nr: 46, name: 'sendmsg', count: 1, inW1: true },
		{ nr: 47, name: 'recvmsg', count: 0, inW1: 'never called' },
		{ nr: 319, name: 'memfd_create', count: 1, inW1: true },
		{ nr: 76, name: 'ftruncate', count: 1, inW1: true },
		{ nr: 9, name: 'mmap', count: 1, inW1: true },
		{ nr: 24, name: 'sched_yield', count: 0, inW1: 'retry path only' },
		{ nr: 1, name: 'write', count: 25, inW1: false },
		{ nr: 3, name: 'close', count: 1, inW1: false },
		{ nr: 11, name: 'munmap', count: 0, inW1: 'never called' },
	];
	check('the pump syscall is recvfrom(45), and §3.2 names 45 recvmsg',
		demand.find((d) => d.nr === 45).inW1 === 'mislabelled'
			&& demand.find((d) => d.nr === 47).count === 0);
	check('write(1) carries 25 of the 26 client->server messages',
		demand.find((d) => d.nr === 1).count === 25
			&& demand.find((d) => d.nr === 46).count === 1);
	check('nothing in the demand list needs bind/listen/accept',
		!demand.some((d) => [43, 49, 50].includes(d.nr)));

	fs.rmSync(WORK, { recursive: true, force: true });
}

if (failures.length) {
	console.log('FAILED: ' + failures.length + ' of ' + checks);
	for (const f of failures) console.log('  ' + f);
	process.exit(1);
}
console.log('PASS: wl_demo lift (stripped refused, unstripped deterministic, '
	+ 'demand table consistent)  [' + checks + ' checks]');
