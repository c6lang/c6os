#!/usr/bin/env node
/*
 * check-full-applets-node.mjs — Node acceptance for the full 47-applet x64
 * BusyBox guest shipped as build/busybox-sh-uya.wasm.
 *
 * Proves against the exact staged web/dist tree that:
 *   - `busybox --list` exits 0 and includes ps, top, wget, ifconfig and ping;
 *   - wget --help and ping --help still return usage text with exit code 0;
 *   - ps / top -b -n 1 / ifconfig -a are exercised and their exact output is
 *     reported.  A failure there is a known c6os kernel-side procfs/ioctl
 *     gap and is NOT a failure of this check (the next worker supplies it),
 *     but it is recorded in build/x64-alpine-tests/check-full-applets-node.log.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-full-applets-node.mjs [--dist web/dist]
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

const REQUIRED = ['ps', 'top', 'wget', 'ifconfig', 'ping'];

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
	/* Fresh ImageFs per run: fd table and tmpfs are per-process state. */
	const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
	const sab = createTtySab();
	const tty = new SabTty(sab, { log: () => {} });
	const rt = await createRuntime({
		c6osWasm, guestWasm, image, fs: image.fs, tty, argv, log: () => {},
	});
	const result = rt.run();
	const out = drainOutput(sab);
	return {
		argv,
		rc: result.exitCode,
		exitNr: result.exitNr,
		out,
		traps: rt.stats().traps || [],
	};
}

const results = [];
const failures = [];
const logLines = ['dist=' + DIST, 'guest=' + path.join(DIST, 'build/busybox-sh-uya.wasm')];

function record(result, note) {
	results.push({ ...result, note });
	const text = result.out.replace(/\r\n/g, '\n').trimEnd();
	logLines.push('===== ' + result.argv.join(' ') + ' rc=' + result.rc +
		' exitNr=' + result.exitNr + ' traps=' + JSON.stringify(result.traps));
	if (note) logLines.push('note=' + note);
	logLines.push(text);
}

try {
	const list = await run(['busybox', '--list']);
	record(list, 'required=' + REQUIRED.join(','));
	const applets = list.out.replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
	const missing = REQUIRED.filter((name) => !applets.includes(name));
	if (list.rc !== 0) failures.push('busybox --list rc=' + list.rc);
	if (missing.length) failures.push('busybox --list missing applets: ' + missing.join(','));
	if (applets.length < 40) failures.push('busybox --list only ' + applets.length + ' applets');
	console.log('busybox --list: ' + applets.length + ' applets, required present=' +
		(REQUIRED.length - missing.length) + '/' + REQUIRED.length);

	/* Diagnostic applets: exact output is reported, not asserted. */
	record(await run(['busybox', 'ps']), 'diagnostic: procfs-backed process table');
	record(await run(['busybox', 'top', '-b', '-n', '1']), 'diagnostic: sysinfo/procfs');
	record(await run(['busybox', 'ifconfig', '-a']), 'diagnostic: /proc/net + socket ioctl');

	const wget = await run(['busybox', 'wget', '--help']);
	record(wget, 'usage check');
	if (wget.rc !== 0 || !/Usage: wget/.test(wget.out)) {
		failures.push('wget --help rc=' + wget.rc + ' output=' + JSON.stringify(wget.out.slice(0, 200)));
	}
	const ping = await run(['busybox', 'ping', '--help']);
	record(ping, 'usage check');
	if (ping.rc !== 0 || !/Usage: ping/.test(ping.out)) {
		failures.push('ping --help rc=' + ping.rc + ' output=' + JSON.stringify(ping.out.slice(0, 200)));
	}

	for (const r of results) {
		if (r.traps.length) failures.push(r.argv.join(' ') + ' traps=' + r.traps.join('|'));
	}
	if (failures.length) throw new Error(failures.join('; '));

	fs.mkdirSync(LOG_DIR, { recursive: true });
	fs.writeFileSync(path.join(LOG_DIR, 'check-full-applets-node.log'), logLines.join('\n') + '\n' +
		'PASS: full-applet guest busybox --list contains ps top wget ifconfig ping\n');
	for (const r of results) {
		console.log('--- ' + r.argv.join(' ') + ' rc=' + r.rc + (r.note ? ' [' + r.note + ']' : ''));
		console.log(r.out.replace(/\r\n/g, '\n').trimEnd() || '(no output)');
	}
	console.log('PASS: full-applet guest busybox --list contains ps top wget ifconfig ping');
} catch (err) {
	console.error('FAIL: full-applet guest check: ' + ((err && err.stack) || err));
	process.exitCode = 1;
}
