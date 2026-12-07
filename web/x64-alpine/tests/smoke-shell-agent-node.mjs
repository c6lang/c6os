#!/usr/bin/env node
/*
 * smoke-shell-agent-node.mjs — Node acceptance for the staged /c6os/ page.
 *
 * Boots the exact files that `node tools/wasm-browser/build-x64-alpine.mjs`
 * staged into web/dist: real x86_64 Alpine BusyBox ash, `echo hi`, `ls /`,
 * then the real uya-agent TUI through the guest builtin `uya-agent`, edits a
 * line, exits the TUI with Ctrl-C twice, and returns to the same shell prompt.
 *
 * Usage:
 *   node web/x64-alpine/tests/smoke-shell-agent-node.mjs [--dist web/dist]
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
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

const staged = {
	c6os: path.join(DIST, 'c6os', 'build', 'wasm-load', 'c6os.wasm'),
	guest: path.join(DIST, 'build', 'busybox-sh-uya.wasm'),
	agentGz: path.join(DIST, 'build', 'uya-agent-tui.wasm.gz'),
	imageDir: path.join(DIST, 'image'),
	modulesDir: path.join(DIST, 'web'),
};
for (const [name, file] of Object.entries(staged)) {
	if (!fs.existsSync(file)) throw new Error('staged asset missing (' + name + '): ' + file);
}
const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
	await import(pathToFileURL(path.join(staged.modulesDir, 'tty-layout.mjs')).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const guestBytes = gunzipSync(fs.readFileSync(staged.agentGz));
const imports = WebAssembly.Module.imports(new WebAssembly.Module(guestBytes));

console.log('dist=' + DIST);
console.log('base=file://' + DIST + '/');
console.log('guestUrl=./build/busybox-sh-uya.wasm -> ' + staged.guest);
console.log('agentUrl=null (gz-only; raw module exceeds the GitHub 100 MB limit)');
console.log('agentGzUrl=./build/uya-agent-tui.wasm.gz -> ' + staged.agentGz);
console.log('c6osUrl=./c6os/build/wasm-load/c6os.wasm -> ' + staged.c6os);
console.log('imageManifestUrl=./image/manifest.json -> ' + path.join(staged.imageDir, 'manifest.json'));
console.log('imageBlobUrl=./image/image.bin -> ' + path.join(staged.imageDir, 'image.bin'));
console.log('agentBytes=' + guestBytes.length);
console.log('agentImports=' + JSON.stringify(imports.map((x) => x.module + '.' + x.name)));

const sab = createTtySab();
const views = attachTtyViews(sab);
const ctrl = views.ctrl;
const decoder = new TextDecoder('utf-8');
let transcript = '';
let draining = true;

function drainOutput() {
	while (draining) {
		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		const avail = head - tail;
		if (avail <= 0) return;
		const n = Math.min(avail, TTY_LAYOUT.outputCap);
		const bytes = new Uint8Array(n);
		const start = tail & TTY_LAYOUT.outputMask;
		const first = Math.min(n, TTY_LAYOUT.outputCap - start);
		bytes.set(views.output.subarray(start, start + first), 0);
		if (n > first) bytes.set(views.output.subarray(0, n - first), first);
		Atomics.store(ctrl, I.OUT_TAIL, tail + n);
		Atomics.notify(ctrl, I.OUT_TAIL);
		transcript += decoder.decode(bytes, { stream: true });
	}
}
function push(text) {
	const bytes = new TextEncoder().encode(text);
	let off = 0;
	while (off < bytes.length) {
		const head = Atomics.load(ctrl, I.IN_HEAD);
		const tail = Atomics.load(ctrl, I.IN_TAIL);
		const free = TTY_LAYOUT.inputCap - (head - tail);
		if (free <= 0) { drainOutput(); continue; }
		const n = Math.min(free, bytes.length - off);
		views.input.set(bytes.subarray(off, off + n), head & TTY_LAYOUT.inputMask);
		Atomics.store(ctrl, I.IN_HEAD, head + n);
		Atomics.notify(ctrl, I.IN_HEAD);
		off += n;
	}
	return bytes.length;
}
async function waitForText(marker, timeoutMs, label, from = 0) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		drainOutput();
		if (transcript.indexOf(marker, from) >= 0) return true;
		await sleep(25);
	}
	throw new Error('timeout waiting for ' + (label || marker) +
		' (tail=' + JSON.stringify(transcript.slice(-800)) + ')');
}

const worker = new Worker(new URL('./smoke-worker.mjs', import.meta.url), {
	workerData: {
		sab,
		c6osPath: staged.c6os,
		guestPath: staged.guest,
		agentPath: null,
		agentGzPath: staged.agentGz,
		imageDir: staged.imageDir,
		modulesDir: staged.modulesDir,
	},
});
let reply = null;
let readyInfo = null;
worker.on('message', (m) => {
	if (m.type === 'ready') {
		readyInfo = m;
		console.log('worker ready: kernelMemory=' + m.kernelMemory + ' guestMemory=' + m.guestMemory +
			' agentEncoding=' + m.agentEncoding + ' agentTransferBytes=' + m.agentTransferBytes);
	}
	reply = m;
});
worker.on('error', (err) => { reply = { type: 'error', error: String((err && err.stack) || err) }; });
worker.on('exit', (code) => { if (!reply) reply = { type: 'error', error: 'worker exited ' + code }; });

const timer = setInterval(drainOutput, 5);
const failures = [];
try {
	const deadline = Date.now() + 120000;
	while (!reply && Date.now() < deadline) { drainOutput(); await sleep(25); }
	if (!reply || reply.type !== 'ready') throw new Error('worker never ready: ' + JSON.stringify(reply));

	await waitForText('# ', 30000, 'shell prompt');
	console.log('shell prompt visible');
	push('echo hi\r');
	await waitForText('hi\r\n', 10000, 'echo hi output');
	console.log('echo hi -> hi');
	push('ls /\r');
	await waitForText('etc', 10000, 'ls / etc');
	await waitForText('bin', 10000, 'ls / bin');
	console.log('ls / -> real Alpine listing');

	/* The TUI needs *some* configured endpoint to start.  The page no longer
	 * injects the dead loopback triple: a bare `uya-agent` now runs on the
	 * agent's own https://api.deepseek.com/v1 with no API key, so the
	 * committed agent prints `error: no API key…` instead of the TUI.  This
	 * suite proves the shell/TUI plumbing, not the network, so it opts into
	 * the documented offline default exactly as a page user can:
	 * UYA_AGENT_OFFLINE=1 makes the launch line inject
	 * http://127.0.0.1:9/v1 + sk-c6os-x4b-offline, and the submitted turn
	 * below is then a deterministic offline failure. */
	const optInStart = transcript.length;
	push('export UYA_AGENT_OFFLINE=1\r');
	await waitForText('# ', 10000, 'shell prompt after offline opt-in', optInStart);

	const tuiStart = transcript.length;
	push('uya-agent\r');
	await waitForText('Ask anything', 120000, 'TUI prompt', tuiStart);
	await waitForText('Monitor', 20000, 'TUI Monitor', tuiStart);
	await waitForText('Full access', 20000, 'TUI Full access', tuiStart);
	await waitForText('ctrl+p commands', 20000, 'TUI ctrl+p', tuiStart);
	console.log('real TUI first screen visible');
	push('hello');
	await sleep(400);
	push('\x1b[D');
	push('X');
	await waitForText('hellXo', 10000, 'left-arrow edit', tuiStart);
	if (transcript.slice(tuiStart).includes('helloX')) failures.push('left arrow was not handled');
	console.log('TUI line editor: hellXo');
	push('\r');
	await waitForText('失败', 30000, 'offline turn failure', tuiStart);
	console.log('TUI Enter submitted real agent turn (offline failure)');

	const backStart = transcript.length;
	push('\x03');
	await sleep(600);
	push('\x03');
	await waitForText('# ', 30000, 'shell prompt after TUI', backStart);
	console.log('Ctrl-C twice returned to shell prompt');
	push('echo after\r');
	await waitForText('after\r\n', 10000, 'echo after output');
	console.log('shell still works after agent: echo after -> after');
	const lsAfterStart = transcript.length;
	push('ls /\r');
	await waitForText('etc', 10000, 'ls after agent etc', lsAfterStart);
	await waitForText('bin', 10000, 'ls after agent bin', lsAfterStart);
	console.log('shell still works after agent: ls / -> real listing');
	const exitStart = transcript.length;
	push('exit\r');
	const exitDeadline = Date.now() + 30000;
	while ((!reply || reply.type === 'ready') && Date.now() < exitDeadline) { drainOutput(); await sleep(50); }
	if (!reply || reply.type !== 'exit') throw new Error('no exit result: ' + JSON.stringify(reply));
	console.log('exit rc=' + reply.rc + ' exitNr=' + reply.exitNr);

	const stats = reply.stats;
	const runs = stats.moduleRuns || [];
	console.log('moduleRuns=' + JSON.stringify(runs));
	console.log('stats=' + JSON.stringify({
		guestCalls: stats.guestCalls,
		kernelCalls: stats.kernelCalls,
		traps: stats.traps,
		syscalls: stats.syscalls,
	}));
	const counters = {
		c6WriteCalls: Atomics.load(ctrl, I.C6_WRITE_CALLS),
		c6WriteBytes: Atomics.load(ctrl, I.C6_WRITE_BYTES),
		readCalls: Atomics.load(ctrl, I.READ_CALLS),
		guestInBytes: Atomics.load(ctrl, I.GUEST_IN_BYTES),
		ttyEchoBytes: Atomics.load(ctrl, I.TTY_ECHO_BYTES),
	};
	console.log('counters=' + JSON.stringify(counters));

	/* The opt-in really reached the launch policy: stats().agent must report
	 * the dead endpoint as the offline source, not "no endpoint configured"
	 * (which is what makes the agent refuse to start without a key). */
	const launch = stats.agent || {};
	if (launch.offline !== true || launch.endpointSource !== 'offline') {
		failures.push('agent launch did not use UYA_AGENT_OFFLINE=1: ' +
			JSON.stringify(launch));
	}

	/* Accepted agent shapes: the old baked-argv artifact imports only
	 * linux.syscall, the host-argv build adds the four process-string
	 * imports so the guest builtin's argv/environ reach the module. */
	const importNames = imports.map((x) => x.module + '.' + x.name);
	const hostArgvImports = new Set([
		'env.__x64_host_argc', 'env.__x64_host_envc',
		'env.__x64_host_arg', 'env.__x64_host_env',
	]);
	const bakedArgv = importNames.length === 1 && importNames[0] === 'linux.syscall';
	const hostArgv = importNames.length === 5 && importNames[0] === 'linux.syscall' &&
		importNames.slice(1).every((n) => hostArgvImports.has(n));
	if (!bakedArgv && !hostArgv) {
		failures.push('agent imports not linux.syscall[:host argv]: ' + importNames.join(','));
	}
	if (reply.rc !== 0) failures.push('worker rc=' + reply.rc);
	if (!runs.length) failures.push('no module run recorded');
	else {
		const run = runs[0];
		if (run.name !== 'uya-agent') failures.push('module name=' + run.name);
		if (run.rc !== 0) failures.push('module rc=' + run.rc);
		if (run.returned) failures.push('module returned instead of exit');
		if (run.trap) failures.push('module trap=' + run.trap);
		if (!(run.guestCalls > 0)) failures.push('module guestCalls=0');
	}
	if (stats.traps.length) failures.push('adapter traps=' + stats.traps.join('|'));
	if (!readyInfo || readyInfo.agentEncoding !== 'gzip') {
		failures.push('agent was not loaded through the gzip path: ' +
			(readyInfo && readyInfo.agentEncoding));
	}
	if (!readyInfo || !(readyInfo.agentTransferBytes > 0 &&
		readyInfo.agentTransferBytes < guestBytes.length)) {
		failures.push('agent gzip transferBytes=' + (readyInfo && readyInfo.agentTransferBytes) +
			' (raw=' + guestBytes.length + ')');
	}
	if (stats.agentWasmEncoding !== 'gzip') {
		failures.push('runtime agentWasmEncoding=' + stats.agentWasmEncoding);
	}
	if (!(counters.c6WriteCalls > 0)) failures.push('no c6_wasm_write');
	if (!(counters.c6WriteBytes > 0)) failures.push('no c6 bytes');
	if (!(counters.readCalls > 0)) failures.push('no read calls');
	if (!(counters.guestInBytes > 0)) failures.push('no guest input bytes');

	fs.mkdirSync(LOG_DIR, { recursive: true });
	const clean = transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
	fs.writeFileSync(path.join(LOG_DIR, 'smoke-shell-agent-node.log'), [
		'dist=' + DIST,
		'guest=' + staged.guest,
		'agent=gz-only (no raw module published)',
		'agentGz=' + staged.agentGz,
		'agentEncoding=' + (readyInfo && readyInfo.agentEncoding),
		'agentTransferBytes=' + (readyInfo && readyInfo.agentTransferBytes),
		'agentBytes=' + guestBytes.length,
		'rc=' + reply.rc,
		'moduleRuns=' + JSON.stringify(runs),
		'counters=' + JSON.stringify(counters),
		'stats=' + JSON.stringify(stats.syscalls),
		'--- stripped transcript (tail) ---',
		clean.slice(-20000),
		failures.length ? 'FAIL: ' + failures.join('; ') : 'PASS: node /c6os/ staged shell -> uya-agent TUI -> shell',
	].join('\n') + '\n');
	if (failures.length) throw new Error(failures.join('; '));
	console.log('PASS: node /c6os/ staged shell -> uya-agent TUI -> shell');
} catch (err) {
	console.error('FAIL: ' + ((err && err.stack) || err));
	process.exitCode = 1;
} finally {
	clearInterval(timer);
	draining = false;
	try { await worker.terminate(); } catch { /* ignore */ }
}
