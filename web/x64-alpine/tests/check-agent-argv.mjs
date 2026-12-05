#!/usr/bin/env node
/*
 * check-agent-argv.mjs — prove the real uya-agent TUI module receives the
 * shell's argv and exported environment through the lifted guest.
 *
 * This pins two lifted-runtime fixes that are otherwise only visible as a
 * silent trap: (1) the relative-32 jump-table lifter patch, and (2) the
 * agent's argv/env handoff (the old module died in
 * `__strncmp_sse2` at 0x8837c0 while scanning argv/env).
 *
 * `uya-agent --print-config` prints the effective configuration and exits, so
 * the agent's own code (not a fixture) reports what the runtime put on its
 * initial stack.  Three runs, in one shell session:
 *   1. plain `uya-agent --print-config`      -> baked offline defaults (cli)
 *   2. `export UYA_AGENT_BASE_URL/API_KEY`   -> values from the environment
 *   3. `uya-agent --base-url ... --api-key`  -> values from argv
 *
 * The agent masks api_key in its --print-config output (`sk-…test`), exactly
 * like the native build, so the assertions check the masked display form:
 * the key is not the unmasked input, it keeps the visible tail, and it is
 * shorter than the plaintext.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-agent-argv.mjs
 * Env:
 *   REPO       repo root (default: this file's ../../../)
 *   DIST       staged tree (default: <REPO>/web/dist)
 *   GUEST      lifted BusyBox shell (default: <REPO>/web/x64-alpine/build/busybox-sh-uya.wasm)
 *   AGENT_GZ   gzipped agent module (default: <REPO>/web/x64-alpine/build/uya-agent-tui.wasm.gz)
 *   LOG=1      echo guest console output to stderr
 *
 * Build the staged tree first:
 *   node tools/wasm-browser/build-x64-alpine.mjs --quiet
 *
 * Success ends with exactly:
 * PASS: real uya-agent received argv + exported environ (--print-config x3)
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.env.REPO || path.resolve(HERE, '..', '..', '..'));
const DIST = path.resolve(process.env.DIST || path.join(REPO, 'web', 'dist'));
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(REPO, 'web', 'x64-alpine', 'build', 'busybox-sh-uya.wasm');
const AGENT_GZ = process.env.AGENT_GZ
	? path.resolve(process.env.AGENT_GZ)
	: path.join(REPO, 'web', 'x64-alpine', 'build', 'uya-agent-tui.wasm.gz');
const C6OS = path.join(DIST, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(DIST, 'image');
const MODULES = path.join(DIST, 'web');

for (const [name, file] of Object.entries({ c6os: C6OS, guest: GUEST, agentGz: AGENT_GZ,
	imageManifest: path.join(IMAGE_DIR, 'manifest.json'),
	imageBlob: path.join(IMAGE_DIR, 'image.bin') })) {
	if (!fs.existsSync(file)) {
		throw new Error('staged asset missing (' + name + '): ' + file +
			'\nrun: node tools/wasm-browser/build-x64-alpine.mjs --quiet');
	}
}

const { createRuntime } = await import(pathToFileURL(path.join(MODULES, 'adapter.mjs')).href);
const { ImageFs } = await import(pathToFileURL(path.join(MODULES, 'vfs.mjs')).href);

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
	output() { return Buffer.concat(this.chunks).toString('utf8'); }
}

const agentBytes = gunzipSync(fs.readFileSync(AGENT_GZ));
const imports = WebAssembly.Module.imports(new WebAssembly.Module(agentBytes));
const importNames = imports.map((i) => i.module + '.' + i.name);
const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

const RUN1_URL = 'http://127.0.0.1:9/v1';      /* baked offline default */
const RUN2_URL = 'http://127.0.0.1:8123/v1';   /* from exported environ */
const RUN3_URL = 'http://127.0.0.1:8124/v1';   /* from argv */
const ENV_KEY = 'sk-env-test';
const ARGV_KEY = 'sk-argv-test';

const input = [
	'uya-agent --print-config',
	'export UYA_AGENT_BASE_URL=' + RUN2_URL,
	'export UYA_AGENT_API_KEY=' + ENV_KEY,
	'uya-agent --print-config',
	'uya-agent --base-url ' + RUN3_URL + ' --api-key ' + ARGV_KEY + ' --print-config',
	'exit',
	'',
].join('\n');

const tty = new ScriptedTty(input);
const rt = await createRuntime({
	c6osWasm: fs.readFileSync(C6OS),
	guestWasm: fs.readFileSync(GUEST),
	agentWasm: agentBytes,
	agentWasmEncoding: 'gzip',
	agentWasmTransferBytes: fs.statSync(AGENT_GZ).size,
	tty,
	fs: new ImageFs(manifest, blob),
	argv: ['busybox', 'sh'],
	envp: ['PATH=/bin:/sbin:/usr/bin'],
	log: process.env.LOG ? (m) => console.error(m) : () => {},
});
let rc = null;
let trap = null;
try {
	rc = rt.run().exitCode;
} catch (err) {
	trap = String((err && err.stack) || err);
}
const out = tty.output();
const plain = out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const stats = rt.stats();
const runs = stats.moduleRuns || [];

const baseUrls = [...plain.matchAll(/base_url = (\S+)\s+\(source: ([a-z]+)\)/g)]
	.map((m) => ({ url: m[1], source: m[2] }));
const apiKeys = [...plain.matchAll(/api_key = (\S+)\s+\(source: ([a-z]+)\)/g)]
	.map((m) => ({ key: m[1], source: m[2] }));

console.log('agentBytes=' + agentBytes.length + ' agentGzBytes=' + fs.statSync(AGENT_GZ).size +
	' imports=' + JSON.stringify(importNames));
console.log('rc=' + rc + ' trap=' + trap + ' moduleRuns=' +
	JSON.stringify(runs.map((r) => ({ name: r.name, rc: r.rc, trap: r.trap }))));
console.log('base_url=' + JSON.stringify(baseUrls));
console.log('api_key=' + JSON.stringify(apiKeys));

const failures = [];
if (trap) failures.push('trap: ' + trap);
if (rc !== 0) failures.push('shell rc=' + rc);
if (runs.length !== 3) failures.push('moduleRuns=' + runs.length + ' (want 3)');
if (runs.some((r) => r.trap)) {
	failures.push('module trap: ' +
		JSON.stringify(runs.filter((r) => r.trap).map((r) => ({ name: r.name, trap: r.trap }))));
}
if (baseUrls.length !== 3) failures.push('base_url lines=' + baseUrls.length + ' (want 3)');
if (apiKeys.length !== 3) failures.push('api_key lines=' + apiKeys.length + ' (want 3)');

if (baseUrls[0] && !(baseUrls[0].url === RUN1_URL && baseUrls[0].source === 'cli')) {
	failures.push('run1 base_url=' + JSON.stringify(baseUrls[0]) + ' (want baked cli default ' +
		RUN1_URL + ')');
}
if (baseUrls[1] && !(baseUrls[1].url === RUN2_URL && baseUrls[1].source === 'env')) {
	failures.push('run2 base_url=' + JSON.stringify(baseUrls[1]) + ' (want env ' + RUN2_URL + ')');
}
if (baseUrls[2] && !(baseUrls[2].url === RUN3_URL && baseUrls[2].source === 'cli')) {
	failures.push('run3 base_url=' + JSON.stringify(baseUrls[2]) + ' (want argv ' + RUN3_URL + ')');
}

/* The agent masks api_key in --print-config output (native behaviour): the
 * displayed form is not the plaintext, keeps the visible tail, and is
 * shorter.  Assert exactly that instead of the unmasked secret. */
function checkMaskedKey(label, entry, plaintext) {
	if (!entry) return;
	if (entry.key === plaintext) {
		failures.push(label + ' api_key=' + JSON.stringify(entry) +
			' (leaked unmasked ' + plaintext + ')');
		return;
	}
	if (!entry.key.endsWith('test')) {
		failures.push(label + ' api_key=' + JSON.stringify(entry) + ' (want masked form ending in "test")');
		return;
	}
	if (!(entry.key.length < plaintext.length)) {
		failures.push(label + ' api_key=' + JSON.stringify(entry) + ' (not masked: length ' +
			entry.key.length + ' >= ' + plaintext.length + ')');
	}
}
if (apiKeys[1] && apiKeys[1].source !== 'env') {
	failures.push('run2 api_key source=' + apiKeys[1].source + ' (want env)');
}
if (apiKeys[2] && apiKeys[2].source !== 'cli') {
	failures.push('run3 api_key source=' + apiKeys[2].source + ' (want cli)');
}
checkMaskedKey('run2', apiKeys[1], ENV_KEY);
checkMaskedKey('run3', apiKeys[2], ARGV_KEY);

const modeLine = (plain.match(/mode = (\w+)/) || [])[1];
console.log('mode=' + modeLine);
if (failures.length) {
	console.error('FAIL: ' + failures.join('; '));
	console.error('--- tail ---\n' + plain.slice(-3000));
	process.exit(1);
}
console.log('PASS: real uya-agent received argv + exported environ (--print-config x3)');
