#!/usr/bin/env node
/*
 * check-cpuinfo-node.mjs — guest-side acceptance for /proc/cpuinfo on the
 * x64-alpine page (web/x64-alpine/web/procfs.mjs).
 *
 * Runs the real page stack in Node against the exact staged web/dist tree:
 * the wasm32 c6os kernel + the lifted x64 BusyBox guest, with the same
 * adapter/vfs/tty modules the browser Worker loads.  It proves, in the guest:
 *
 *   - `cat /proc/cpuinfo` returns the exact bytes the model promises
 *     (byte-exact, including the blank line that ends a processor block);
 *   - `head -n 3 /proc/cpuinfo` prints the first three fields (busybox has no
 *     GNU legacy `-3` form);
 *   - `grep -c '^processor' /proc/cpuinfo` = 1 (the nproc / get_nprocs rule,
 *     see NOTICE below when the busybox build has no `nproc` applet);
 *   - `grep -q sse2 /proc/cpuinfo` succeeds and prints nothing (how tools
 *     probe feature flags), while `grep -q avx /proc/cpuinfo` exits 1, i.e.
 *     the page never advertises a vector extension the lift cannot decode
 *     (docs/semantics.md §2.10).
 *
 * The expected text is hard-coded: /proc/cpuinfo must describe the lifter's
 * fixed virtual CPU, not the host, so it may not vary with the machine this
 * test runs on.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-cpuinfo-node.mjs [--dist web/dist]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let DIST = path.join(REPO, 'web', 'dist');
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') DIST = path.resolve(args[++i]);
	else throw new Error('unknown argument: ' + args[i]);
}
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');

const load = (name) => import(pathToFileURL(path.join(DIST, 'web', name)).href);
const { createRuntime } = await load('adapter.mjs');
const { ImageFs } = await load('vfs.mjs');
const { SabTty } = await load('tty-host.mjs');
const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } = await load('tty-layout.mjs');

const c6osWasm = fs.readFileSync(path.join(DIST, 'c6os', 'build', 'wasm-load', 'c6os.wasm'));
const guestWasm = fs.readFileSync(path.join(DIST, 'build', 'busybox-sh-uya.wasm'));
const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'image', 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(DIST, 'image', manifest.blob || 'image.bin'));

/* Byte-exact contract (same bytes as web/x64-alpine/tests/test-procfs.mjs). */
const EXPECTED_CPUINFO = [
	'processor\t: 0',
	'vendor_id\t: GenuineIntel',
	'cpu family\t: 6',
	'model\t\t: 15',
	'model name\t: c6os virtual x86-64 CPU (x64lang-lifted)',
	'stepping\t: 0',
	'siblings\t: 1',
	'cpu cores\t: 1',
	'fpu\t\t: yes',
	'fpu_exception\t: yes',
	'cpuid level\t: 1',
	'wp\t\t: yes',
	'flags\t\t: fpu de cmov fxsr sse sse2 syscall lm',
	'bugs\t\t:',
	'bogomips\t: 0.00',
].join('\n') + '\n\n';

function drainOutput(sab) {
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const head = Atomics.load(ctrl, I.OUT_HEAD);
	const tail = Atomics.load(ctrl, I.OUT_TAIL);
	let pos = tail;
	let remaining = head - tail;
	let out = '';
	while (remaining > 0) {
		const chunk = Math.min(remaining, TTY_LAYOUT.outputCap);
		const start = pos & TTY_LAYOUT.outputMask;
		const first = Math.min(chunk, TTY_LAYOUT.outputCap - start);
		const bytes = Buffer.concat([
			Buffer.from(views.output.subarray(start, start + first)),
			chunk > first ? Buffer.from(views.output.subarray(0, chunk - first)) : Buffer.alloc(0),
		]);
		out += new TextDecoder('utf-8').decode(bytes);
		pos += chunk;
		remaining -= chunk;
	}
	Atomics.store(ctrl, I.OUT_TAIL, head);
	return out;
}

async function run(argv) {
	/* Fresh ImageFs per run: fd table, tmpfs and procfs are per-process. */
	const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
	const sab = createTtySab();
	const tty = new SabTty(sab, { log: () => {} });
	const rt = await createRuntime({ c6osWasm, guestWasm, image, fs: image.fs, tty, argv, log: () => {} });
	const result = rt.run();
	const out = drainOutput(sab);
	return {
		argv,
		rc: result.exitCode,
		exitNr: result.exitNr,
		/* The guest tty is a terminal: every '\n' came back as '\r\n'. */
		out: out.replace(/\r\n/g, '\n'),
		traps: rt.stats().traps || [],
	};
}

const failures = [];
const logLines = ['dist=' + DIST];
const notices = [];
function check(name, cond, detail = '') {
	const line = (cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' [' + detail + ']' : '');
	console.log(line);
	logLines.push(line);
	if (!cond) failures.push(name + (detail ? ' [' + detail + ']' : ''));
}
function record(r) {
	logLines.push('===== ' + r.argv.join(' ') + ' rc=' + r.rc + ' exitNr=' + r.exitNr +
		' traps=' + JSON.stringify(r.traps));
	logLines.push(r.out);
	return r;
}

try {
	/* 1. cat /proc/cpuinfo: byte-exact. */
	const cat = record(await run(['cat', '/proc/cpuinfo']));
	check('cat /proc/cpuinfo exits 0', cat.rc === 0, 'rc=' + cat.rc);
	check('cat /proc/cpuinfo is byte-exact', cat.out === EXPECTED_CPUINFO, JSON.stringify(cat.out));
	check('cat /proc/cpuinfo has no traps', cat.traps.length === 0, cat.traps.join('|'));

	/* 2. head: the first three fields, exactly. busybox `head` has no GNU
	 * legacy `-3` form (it rejects it as an unknown option), so the normal
	 * `head -n 3` spelling is used. */
	const head = record(await run(['head', '-n', '3', '/proc/cpuinfo']));
	check('head -n 3 /proc/cpuinfo exits 0', head.rc === 0, 'rc=' + head.rc);
	check('head -n 3 /proc/cpuinfo is the first three lines',
		head.out === EXPECTED_CPUINFO.split('\n').slice(0, 3).join('\n') + '\n', JSON.stringify(head.out));
	notices.push('busybox `head` rejects the GNU `-3` form; used `head -n 3` for the first-three-lines check');

	/* 3. nproc. The shipped busybox build may not compile the `nproc`
	 * applet; probe `busybox --list` first so the check is honest instead of
	 * silently skipped. The nproc algorithm (count `processor` lines) is
	 * asserted either way. */
	const list = record(await run(['busybox', '--list']));
	const applets = list.out.split('\n').map((s) => s.trim()).filter(Boolean);
	const grepCount = record(await run(['grep', '-c', '^processor', '/proc/cpuinfo']));
	check('grep -c ^processor /proc/cpuinfo = 1', grepCount.rc === 0 && grepCount.out.trim() === '1', JSON.stringify(grepCount.out));
	if (applets.includes('nproc')) {
		const nproc = record(await run(['busybox', 'nproc']));
		check('busybox nproc reports 1 processor', nproc.rc === 0 && nproc.out.trim() === '1', JSON.stringify(nproc.out));
	} else {
		notices.push('busybox-sh-uya.wasm has no `nproc` applet (busybox --list: ' + applets.length +
			' applets); asserted the equivalent nproc rule (grep -c ^processor = 1) instead');
		console.log('NOTICE busybox --list has no nproc applet; nproc rule covered by grep -c ^processor');
	}

	/* 4. Feature probes the way tools do it: a match is quiet success, a
	 * non-match is exit status 1 with no output. AVX must not be advertised. */
	const sse2 = record(await run(['grep', '-q', 'sse2', '/proc/cpuinfo']));
	check('grep -q sse2 /proc/cpuinfo rc=0 and no output', sse2.rc === 0 && sse2.out === '', 'rc=' + sse2.rc + ' out=' + JSON.stringify(sse2.out));
	const avx = record(await run(['grep', '-q', 'avx', '/proc/cpuinfo']));
	check('grep -q avx /proc/cpuinfo rc=1 and no output', avx.rc === 1 && avx.out === '', 'rc=' + avx.rc + ' out=' + JSON.stringify(avx.out));
	const tsc = record(await run(['grep', '-q', 'tsc', '/proc/cpuinfo']));
	check('grep -q tsc /proc/cpuinfo rc=1 (model has no TSC bit)', tsc.rc === 1, 'rc=' + tsc.rc);
	const flags = record(await run(['grep', '^flags', '/proc/cpuinfo']));
	check('grep ^flags prints exactly the modelled flags line',
		flags.rc === 0 && flags.out === 'flags\t\t: fpu de cmov fxsr sse sse2 syscall lm\n', JSON.stringify(flags.out));

	const trapLines = [];
	for (const r of [cat, head, grepCount, sse2, avx, tsc, flags]) {
		for (const t of r.traps) trapLines.push(r.argv.join(' ') + ': ' + t);
	}
	check('no command trapped', trapLines.length === 0, trapLines.join('|'));

	fs.mkdirSync(LOG_DIR, { recursive: true });
	fs.writeFileSync(path.join(LOG_DIR, 'check-cpuinfo-node.log'),
		logLines.join('\n') + '\n' + notices.map((n) => 'NOTICE ' + n + '\n').join('') +
		(failures.length ? '' : 'PASS: /proc/cpuinfo is the fixed virtual CPU model\n'));
	if (failures.length) throw new Error(failures.join('; '));
	console.log('PASS: /proc/cpuinfo is the fixed virtual CPU model (1 processor, SSE2 baseline, no host probe)');
} catch (err) {
	console.error('FAIL: ' + (err && err.message ? err.message : err));
	process.exit(1);
}
