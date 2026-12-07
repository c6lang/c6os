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
 *   1. plain `uya-agent --print-config`      -> the agent's own default
 *      endpoint (the page injects no endpoint; must be source `default`)
 *   2. `export UYA_AGENT_BASE_URL/API_KEY`   -> values from the environment,
 *      the base URL typed *schemeless* and normalized to https://
 *   3. `uya-agent --base-url ... --api-key`  -> values from argv, also typed
 *      schemeless and normalized
 *
 * Before those (and without booting the ~173 MB agent module) the test pins
 * the pure launch plan: every schemeless shape (`host:port/v1`, `host/v1`,
 * `127.0.0.1:8080/v1`) becomes `https://…`, explicit `http://`/`https://`
 * stay byte-identical, no dead `127.0.0.1:9` endpoint is injected when the
 * user configured one, the offline triple is opt-in (`UYA_AGENT_OFFLINE=1`)
 * and loses to a user endpoint, and each launch reports its endpoint decision
 * in one `[agent] …` line (the bare launch says "no endpoint configured").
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

const { createRuntime, planAgentModuleArgv, normalizeAgentEndpoint, AGENT_OFFLINE_ENDPOINT } =
	await import(pathToFileURL(path.join(MODULES, 'adapter.mjs')).href);
const { ImageFs } = await import(pathToFileURL(path.join(MODULES, 'vfs.mjs')).href);

/* ------------------------------------------------------------------------- */
/* Fast, no-boot unit checks: the launch plan is pure.  This is the expensive
 * part's contract stated in microseconds (the agent module costs ~2 min to
 * inflate, so every argv/env shape is pinned here first). */
const failures = [];
const unitFailures = [];
function same(label, got, want) {
	if (JSON.stringify(got) === JSON.stringify(want)) return;
	unitFailures.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
}
function shape(label, input, want) {
	same(label, normalizeAgentEndpoint(input), want);
}
/* Every schemeless shape a user types becomes https://; explicit schemes
 * stay byte-identical. */
shape('host:port/v1', '160.202.238.28:7866/v1', 'https://160.202.238.28:7866/v1');
shape('host/v1', 'agent.example/v1', 'https://agent.example/v1');
shape('127.0.0.1:8080/v1', '127.0.0.1:8080/v1', 'https://127.0.0.1:8080/v1');
shape('https:// unchanged', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1');
shape('http:// unchanged', 'http://127.0.0.1:8124/v1', 'http://127.0.0.1:8124/v1');

const planOf = (argv, env) => planAgentModuleArgv(argv, env.slice());
const has = (argv, value) => argv.includes(value);
const deadEndpoint = (argv) =>
	[has(argv, AGENT_OFFLINE_ENDPOINT), has(argv, 'sk-c6os-x4b-offline')];

let plan = planOf(['uya-agent', '--base-url', '160.202.238.28:7866/v1'], []);
same('argv host:port normalized', plan.argv[plan.argv.indexOf('--base-url') + 1],
	'https://160.202.238.28:7866/v1');
same('argv host:port source', plan.endpointSource, 'argv');
same('argv host:port notice', plan.notice,
	'[agent] uya-agent: endpoint=https://160.202.238.28:7866/v1 (source: argv)');
same('argv host:port no dead endpoint', deadEndpoint(plan.argv), [false, false]);

plan = planOf(['uya-agent', '--base-url=agent.example/v1'], []);
same('argv =VALUE normalized', plan.argv.find((a) => a.startsWith('--base-url=')),
	'--base-url=https://agent.example/v1');
same('argv =VALUE notice', plan.notice,
	'[agent] uya-agent: endpoint=https://agent.example/v1 (source: argv)');

plan = planOf(['uya-agent'], ['UYA_AGENT_BASE_URL=127.0.0.1:8080/v1']);
same('env UYA_AGENT_BASE_URL normalized', plan.envp[0],
	'UYA_AGENT_BASE_URL=https://127.0.0.1:8080/v1');
same('env source', plan.endpointSource, 'env');
same('env: no dead endpoint injected', has(plan.argv, '--base-url'), false);
same('env notice', plan.notice,
	'[agent] uya-agent: endpoint=https://127.0.0.1:8080/v1 (source: env)');

plan = planOf(['uya-agent'], []);
same('bare launch endpoint', plan.endpoint, null);
same('bare launch injects no --base-url', has(plan.argv, '--base-url'), false);
same('bare launch notice names UYA_AGENT_BASE_URL',
	/UYA_AGENT_BASE_URL/.test(plan.notice || ''), true);
same('bare launch notice is one [agent] line',
	String(plan.notice).startsWith('[agent] ') && !String(plan.notice).includes('\n'), true);

plan = planOf(['uya-agent'], ['UYA_AGENT_OFFLINE=1']);
same('offline opt-in endpoint', plan.endpoint, AGENT_OFFLINE_ENDPOINT);
same('offline opt-in injects the dead group', deadEndpoint(plan.argv), [true, true]);
same('offline opt-in notice names the opt-in', /UYA_AGENT_OFFLINE/.test(plan.notice || ''), true);

plan = planOf(['uya-agent', '--base-url', 'https://right.example/v1'],
	['UYA_AGENT_OFFLINE=1']);
same('user endpoint beats offline opt-in',
	[deadEndpoint(plan.argv)[0], has(plan.argv, 'https://right.example/v1')], [false, true]);

if (unitFailures.length) {
	console.error('FAIL (unit): ' + unitFailures.join('; '));
	process.exit(1);
}
console.log('unit: endpoint normalization + launch plan (no boot)');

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

/* Run 1 is a bare launch: the page injects no endpoint, so the agent's own
 * default is reported ((source: default)).  Runs 2/3 are *schemeless* values
 * -- exactly what a user types -- and must arrive at the agent as https://. */
const RUN1_URL = 'https://api.deepseek.com/v1';   /* agent's own default */
const RUN2_INPUT = '127.0.0.1:8123/v1';          /* schemeless, from env */
const RUN2_URL = 'https://' + RUN2_INPUT;
const RUN3_INPUT = '127.0.0.1:8124/v1';          /* schemeless, from argv */
const RUN3_URL = 'https://' + RUN3_INPUT;
const ENV_KEY = 'sk-env-test';
const ARGV_KEY = 'sk-argv-test';

const input = [
	'uya-agent --print-config',
	'export UYA_AGENT_BASE_URL=' + RUN2_INPUT,
	'export UYA_AGENT_API_KEY=' + ENV_KEY,
	'uya-agent --print-config',
	'uya-agent --base-url ' + RUN3_INPUT + ' --api-key ' + ARGV_KEY + ' --print-config',
	'exit',
	'',
].join('\n');

const agentLogs = [];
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
	log: (m) => {
		if (String(m).startsWith('[agent] ')) agentLogs.push(String(m));
		if (process.env.LOG) console.error(m);
	},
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

if (trap) failures.push('trap: ' + trap);
if (rc !== 0) failures.push('shell rc=' + rc);
if (runs.length !== 3) failures.push('moduleRuns=' + runs.length + ' (want 3)');
if (runs.some((r) => r.trap)) {
	failures.push('module trap: ' +
		JSON.stringify(runs.filter((r) => r.trap).map((r) => ({ name: r.name, trap: r.trap }))));
}
if (baseUrls.length !== 3) failures.push('base_url lines=' + baseUrls.length + ' (want 3)');
if (apiKeys.length !== 3) failures.push('api_key lines=' + apiKeys.length + ' (want 3)');

if (baseUrls[0] && !(baseUrls[0].url === RUN1_URL && baseUrls[0].source === 'default')) {
	failures.push('run1 base_url=' + JSON.stringify(baseUrls[0]) +
		' (want the agent\'s own default ' + RUN1_URL + ' / source default: no endpoint injected)');
}
if (baseUrls[1] && !(baseUrls[1].url === RUN2_URL && baseUrls[1].source === 'env')) {
	failures.push('run2 base_url=' + JSON.stringify(baseUrls[1]) +
		' (want env ' + RUN2_URL + ': schemeless ' + RUN2_INPUT + ' normalized to https)');
}
if (baseUrls[2] && !(baseUrls[2].url === RUN3_URL && baseUrls[2].source === 'cli')) {
	failures.push('run3 base_url=' + JSON.stringify(baseUrls[2]) +
		' (want argv ' + RUN3_URL + ': schemeless ' + RUN3_INPUT + ' normalized to https)');
}

/* Each launch reports its endpoint decision in one `[agent]` line: the bare
 * run says "no endpoint configured", the configured runs name the endpoint
 * and its source.  The page turns the first into a terminal/HUD notice. */
console.log('agentLogs=' + JSON.stringify(agentLogs));
if (agentLogs.length !== 3) {
	failures.push('agent launch notices=' + agentLogs.length + ' (want one per run: 3)');
} else {
	if (!/no endpoint configured/.test(agentLogs[0]) ||
		!/UYA_AGENT_BASE_URL/.test(agentLogs[0])) {
		failures.push('run1 agent notice=' + JSON.stringify(agentLogs[0]) +
			' (want a no-endpoint line that names UYA_AGENT_BASE_URL)');
	}
	if (!agentLogs[1].includes('endpoint=' + RUN2_URL) ||
		!agentLogs[1].includes('source: env')) {
		failures.push('run2 agent notice=' + JSON.stringify(agentLogs[1]) +
			' (want endpoint=' + RUN2_URL + ' source: env)');
	}
	if (!agentLogs[2].includes('endpoint=' + RUN3_URL) ||
		!agentLogs[2].includes('source: argv')) {
		failures.push('run3 agent notice=' + JSON.stringify(agentLogs[2]) +
			' (want endpoint=' + RUN3_URL + ' source: argv)');
	}
}
if (stats.agent && !(stats.agent.endpoint === RUN3_URL &&
	stats.agent.endpointSource === 'argv' &&
	String(stats.agent.notice).includes('endpoint=' + RUN3_URL))) {
	failures.push('stats().agent=' + JSON.stringify(stats.agent) +
		' (want the last (run3) launch: ' + RUN3_URL + ' / argv / matching notice)');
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
