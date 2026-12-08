#!/usr/bin/env node
/*
 * smoke-pipe2-node.mjs — Node acceptance for the staged /c6os/ page.
 *
 * Boots the exact files that `node tools/wasm-browser/build-x64-alpine.mjs`
 * staged into web/dist: real x86_64 Alpine BusyBox ash, the first shell
 * command is `echo hi | cat` (real pipe2), then `ls /`, followed by the real
 * uya-agent TUI through the guest builtin `uya-agent`, edits a line, exits the
 * TUI with Ctrl-C twice, and returns to the same shell prompt.
 *
 * Usage:
 *   node web/x64-alpine/tests/smoke-pipe2-node.mjs [--dist web/dist]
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

/* ---- the guest's fake endpoint group (why this suite needs one) --------
 * The committed agent only reaches its TUI when an endpoint is configured:
 * a bare `uya-agent` keeps the agent's own https://api.deepseek.com/v1
 * with no API key, so it prints `error: no API key. set UYA_AGENT_API_KEY /
 * DEEPSEEK_API_KEY / OPENAI_API_KEY` plus a hint and exits -- no TUI, and
 * the prompt wait below times out on a machine without real credentials
 * (that is exactly how this suite failed in CI).
 *
 * This suite proves the real shell/pipe/TUI plumbing, not the network, so
 * the guest gets an explicit *fake* endpoint group: a key that is not real,
 * a model name that is not real, and the historical dead loopback
 * (127.0.0.1:9 -- nothing ever listens) so the submitted turn fails at
 * connect().  These three strings are the *only* source of that config and
 * they travel on the guest's own envp vector (see the Worker below), which
 * createRuntime fills from this array plus its PATH/ENV defaults.  Nothing
 * is read from process.env: a developer's or the CI runner's real
 * UYA_AGENT_* / DEEPSEEK_API_KEY / OPENAI_API_KEY cannot leak into the
 * guest, so the turn below stays a deterministic offline failure and the
 * suite can never quietly become a live-network test. */
const FAKE_ENDPOINT = 'http://127.0.0.1:9/v1';
const FAKE_KEY = 'sk-test-not-a-real-key';
const FAKE_MODEL = 'test-model';
const GUEST_ENVP = [
	'UYA_AGENT_BASE_URL=' + FAKE_ENDPOINT,
	'UYA_AGENT_API_KEY=' + FAKE_KEY,
	'UYA_AGENT_MODEL=' + FAKE_MODEL,
];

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
		/* Fake config only, never process.env: see GUEST_ENVP above. */
		envp: GUEST_ENVP.slice(),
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
function checkPipeTranscript(scope) {
	const add = (msg) => { if (!failures.includes(msg)) failures.push(msg); };
	if (scope.includes('guest trap')) add('pipe2 transcript contains guest trap');
	if (scope.includes('Resource temporarily unavailable')) {
		add('pipe2 transcript contains Resource temporarily unavailable');
	}
	if (/(?:^|[\r\n])cat:/.test(scope)) add('pipe2 transcript contains cat:');
	if (!/(?:^|[\r\n])hi\r?(?=[\r\n]|$)/.test(scope)) {
		add('pipe2 transcript has no standalone hi line');
	}
}
try {
	const deadline = Date.now() + 120000;
	while (!reply && Date.now() < deadline) { drainOutput(); await sleep(25); }
	if (!reply || reply.type !== 'ready') throw new Error('worker never ready: ' + JSON.stringify(reply));

	await waitForText('# ', 30000, 'shell prompt');
	console.log('shell prompt visible');
	const pipeStart = transcript.length;
	push('echo hi | cat\r');
	await waitForText('hi\r\n', 10000, 'pipe2 echo hi | cat output');
	const pipeTranscript = transcript.slice(pipeStart);
	checkPipeTranscript(pipeTranscript);
	console.log('echo hi | cat -> hi');
	push('ls /\r');
	await waitForText('etc', 10000, 'ls / etc');
	await waitForText('bin', 10000, 'ls / bin');
	console.log('ls / -> real Alpine listing');

	const tuiStart = transcript.length;
	push('uya-agent\r');
	await waitForText('Ask anything', 120000, 'TUI prompt', tuiStart);
	await waitForText('Monitor', 20000, 'TUI Monitor', tuiStart);
	await waitForText('Full access', 20000, 'TUI Full access', tuiStart);
	await waitForText('ctrl+p commands', 20000, 'TUI ctrl+p', tuiStart);
	/* The status bar names the model the agent resolved, so this proves the
	 * fake group above actually reached the guest binary (rather than the
	 * TUI coming up on some other configuration). */
	await waitForText(FAKE_MODEL, 20000, 'TUI model', tuiStart);
	console.log('real TUI first screen visible (model=' + FAKE_MODEL + ')');
	push('hello');
	await sleep(400);
	push('\x1b[D');
	push('X');
	await waitForText('hellXo', 10000, 'left-arrow edit', tuiStart);
	if (transcript.slice(tuiStart).includes('helloX')) failures.push('left arrow was not handled');
	console.log('TUI line editor: hellXo');
	const turnStart = transcript.length;
	push('\r');
	/* '失败' on its own is not proof the turn ran: the agent prints
	 * `warning: 信号处理器安装失败…` while it starts, so this wait (scoped to
	 * tuiStart) can be satisfied by that warning.  The request-failure line
	 * the dead endpoint produces is what pins the turn outcome, so wait for
	 * it before judging the transcript. */
	await waitForText('失败', 30000, 'offline turn failure', tuiStart);
	await waitForText('请求失败', 30000, 'agent request failure after Enter');
	console.log('TUI Enter submitted real agent turn (offline failure)');
	/* ---- keep this green honest -------------------------------------
	 * Without a key the agent never starts the TUI at all (it exits with
	 * `error: no API key…` before the first frame), so the prompt waits above
	 * already rule that path out.  These checks pin the rest: the failure the
	 * turn reports is the agent's *request*-failure line (the dead
	 * 127.0.0.1:9 connect), never the no-credentials hint, and the line that
	 * was submitted is the edited one -- so `FAKE_*` really travelled through
	 * the guest envp to the binary instead of the suite going green on a
	 * local refusal. */
	const turnRegion = transcript.slice(turnStart);
	if (/no API key|没有可用的 API 凭据/.test(transcript.slice(tuiStart))) {
		failures.push('turn failed on credentials, not on a real request ' +
			'(the guest envp never reached the agent)');
	}
	if (!/hellXo/.test(turnRegion)) {
		failures.push('the submitted turn did not carry the edited line: ' +
			JSON.stringify(turnRegion.slice(-400)));
	}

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

	/* The shipped agent imports the one ABI entry point plus the argv/env
	 * services the x64 host gained in 0e8b225 (env.__x64_host_arg/argc/env/
	 * envc), so accepting only linux.syscall would reject the real binary.
	 * The set is still closed: any other module/name, a missing service or a
	 * duplicate import fails.  Everything must be a function -- the adapter
	 * provides these five and nothing else to a loaded module. */
	const EXPECTED_AGENT_IMPORTS = [
		'env.__x64_host_arg',
		'env.__x64_host_argc',
		'env.__x64_host_env',
		'env.__x64_host_envc',
		'linux.syscall',
	];
	const agentImports = imports.map((x) => x.module + '.' + x.name).sort();
	const unexpectedImports = agentImports.filter((key) => !EXPECTED_AGENT_IMPORTS.includes(key));
	const missingImports = EXPECTED_AGENT_IMPORTS.filter((key) => !agentImports.includes(key));
	const nonFunctionImports = imports.filter((x) => x.kind !== 'function')
		.map((x) => x.module + '.' + x.name + ' (' + x.kind + ')');
	if (unexpectedImports.length || missingImports.length ||
		agentImports.length !== EXPECTED_AGENT_IMPORTS.length) {
		failures.push('agent imports ' + JSON.stringify(agentImports) +
			', want exactly ' + JSON.stringify(EXPECTED_AGENT_IMPORTS) +
			(unexpectedImports.length ? ' (unexpected: ' + unexpectedImports.join(', ') + ')' : '') +
			(missingImports.length ? ' (missing: ' + missingImports.join(', ') + ')' : ''));
	}
	if (nonFunctionImports.length) {
		failures.push('agent imports a non-function: ' + nonFunctionImports.join(', '));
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
	checkPipeTranscript(transcript);

	fs.mkdirSync(LOG_DIR, { recursive: true });
	const clean = transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
	fs.writeFileSync(path.join(LOG_DIR, 'smoke-shell-agent-node.log'), [
		'dist=' + DIST,
		'guest=' + staged.guest,
		'guestEnvp=' + JSON.stringify(GUEST_ENVP) +
			' (fake endpoint group; no host environment is read)',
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
		failures.length ? 'FAIL: ' + failures.join('; ') : 'PASS: real shell pipe2 echo hi | cat',
	].join('\n') + '\n');
	if (failures.length) throw new Error(failures.join('; '));
	console.log('PASS: real shell pipe2 echo hi | cat');
} catch (err) {
	console.error('FAIL: ' + ((err && err.stack) || err));
	process.exitCode = 1;
} finally {
	clearInterval(timer);
	draining = false;
	try { await worker.terminate(); } catch { /* ignore */ }
}
