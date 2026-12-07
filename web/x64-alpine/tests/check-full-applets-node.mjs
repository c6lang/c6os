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
 * Env:
 *   GUEST      guest wasm to boot instead of the staged one (default:
 *              <DIST>/build/busybox-sh-uya.wasm).  Same rule as
 *              check-agent-argv.mjs, so the dynamic guest of
 *              docs/x64lang-dynamic-linking.md §9 can be pointed at the moment
 *              it boots:
 *                GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
 *              Only the guest changes: the kernel and the image still come
 *              from --dist, and the applet/FLAG_SURFACE tables stay the gate.
 *   C6OS_LOG_DIR  log directory (default build/x64-alpine-tests)
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
/* `GUEST=` overrides the guest wasm exactly like check-agent-argv.mjs: the
 * value is a path (resolved against the cwd), and the staged default is used
 * when it is unset.  Nothing else about the boot changes, so the same gate
 * works unchanged on the dynamic guest. */
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(DIST, 'build', 'busybox-sh-uya.wasm');
if (!fs.existsSync(GUEST)) {
	throw new Error('guest wasm not found: ' + GUEST +
		(process.env.GUEST
			? ' (from GUEST=; give a path to an existing .wasm module)'
			: '\nrun: node tools/wasm-browser/build-x64-alpine.mjs --quiet'));
}
const guestWasm = fs.readFileSync(GUEST);
const guestSha256 = createHash('sha256').update(guestWasm).digest('hex');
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
const logLines = ['dist=' + DIST, 'guest=' + GUEST,
	'guestSha256=' + guestSha256,
	'guestSource=' + (process.env.GUEST ? 'GUEST env' : 'staged build/busybox-sh-uya.wasm')];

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
	console.log('guest: ' + GUEST + ' (' + guestWasm.byteLength + ' B, sha256 ' +
		guestSha256.slice(0, 12) + '…' + (process.env.GUEST ? ', from GUEST=)' : ')'));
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

	/* Flag surface of the shipped guest (`df -h` printed usage text while
	 * Docker printed human-readable sizes).
	 *
	 * The kernel is not at fault: `df -k`, `df -P` and the statvfs(2) numbers
	 * are right, and the guest's own `df --help` says `df [-PkT]`, i.e. the -h
	 * flag was compiled out.  The shipped guest is the lifted static BusyBox
	 * 1.38.0 from docs/PROVENANCE.md, configured without
	 * CONFIG_FEATURE_HUMAN_READABLE; the image's /bin/busybox is Alpine 3.22's
	 * dynamic-musl v1.37.0, which has it.  The page execs the lifted module,
	 * never the image's /bin/busybox (it is dynamic, so it cannot be lifted
	 * without an ELF loader).
	 *
	 * This table is the gate: it pins what the shipped artifact does today, so
	 * (a) losing a flag that works now is a failure, and (b) a rebuild that
	 * restores -h fails here loudly instead of shipping silently -- flip the
	 * entry and delete the TODO then.  Rebuild: docs/PROVENANCE.md build_command
	 * on the x86_64-musl tree, with CONFIG_FEATURE_HUMAN_READABLE=y; the
	 * parity corpus already gates `df -h`/`du -h`/`ls -lh`/`free -m`
	 * (tools/parity/gen-applets.mjs FLAG_CASES). */
	const FLAG_SURFACE = [
		{ argv: ['busybox', 'df', '-h'], accepts: false, usage: /Usage: df \[-PkT\]/,
			todo: 'CONFIG_FEATURE_HUMAN_READABLE is off in the lifted guest build' },
		{ argv: ['busybox', 'du', '-h', '/etc/hostname'], accepts: false, usage: /Usage: du \[-aHLdclsxk\]/,
			todo: 'CONFIG_FEATURE_HUMAN_READABLE is off in the lifted guest build' },
		{ argv: ['busybox', 'ls', '-h', '/etc/hostname'], accepts: false, usage: /Usage: ls \[/,
			todo: 'CONFIG_FEATURE_HUMAN_READABLE is off in the lifted guest build' },
		{ argv: ['busybox', 'df', '-k'], accepts: true, usage: null,
			todo: '' },
		{ argv: ['busybox', 'free', '-m'], accepts: true, usage: null,
			todo: '' },
	];
	for (const spec of FLAG_SURFACE) {
		const r = await run(spec.argv);
		const label = spec.argv.join(' ');
		record(r, 'flag surface: ' + (spec.accepts ? 'accepted' : 'rejected (known build divergence)'));
		const text = r.out.replace(/\r\n/g, '\n');
		if (spec.accepts) {
			if (r.rc !== 0) failures.push(label + ': expected the flag to be accepted, rc=' + r.rc);
			if (/unrecognized option|Usage: /.test(text)) {
				failures.push(label + ': expected real output, got usage text');
			}
		} else {
			if (r.rc === 0) failures.push(label + ': expected the flag to be rejected (known divergence), rc=0');
			if (!/unrecognized option/.test(text)) failures.push(label + ': expected "unrecognized option" in ' + JSON.stringify(text.slice(0, 160)));
			if (spec.usage && !spec.usage.test(text)) failures.push(label + ': usage line changed: ' + JSON.stringify(text.slice(0, 160)));
			console.log('KNOWN DIVERGENCE (needs guest rebuild): ' + label + ' -> ' +
				JSON.stringify(text.split('\n')[0]) + ' [' + spec.todo + ']');
		}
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
