/*
 * Headless acceptance check for the browser network path.
 *
 * Proves, from the real wasm Alpine guest inside headless Chromium:
 *   a) `nslookup <name>` reaches the guest's virtual 127.0.0.1:53 socket, the
 *      nested net Worker performs a real DNS-over-HTTPS JSON request against a
 *      local DoH endpoint, and the guest prints the address that endpoint
 *      returned (the endpoint's answer is unique to this run);
 *   b) a real TCP client (`nc` in ash, piped an HTTP/1.0 request) reaches a
 *      local HTTP server through the WebSocket relay, and the guest prints the
 *      server's real response (its request line is recorded server-side);
 *   c) with a relay URL that refuses connections, the guest gets a visible
 *      connect error and the shell prompt returns instead of hanging.
 *
 * Everything is local: the site, the relay, the HTTP target and the DoH
 * endpoint are started by this script; no public relay or resolver is used.
 *
 * Success ends with exactly:  PASS: wasm-alpine browser network
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelayServer } from '../../../tools/ws-relay/relay-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const BUILD_ROOT = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'browser');
const SITE_DIR = path.join(BUILD_ROOT, 'site');
const NET_WORKER_BUNDLE = path.join(BUILD_ROOT, 'net-worker.bundle.js');
const BUILD_INFO = path.join(BUILD_ROOT, 'build-info.json');
const BUILD_SCRIPT = path.join(HERE, 'build.mjs');
const SH_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.ALPINE_NET_TIMEOUT_MS || 180000) || 180000;
const PROMPT_TIMEOUT_MS =
	Number(process.env.ALPINE_NET_PROMPT_TIMEOUT_MS || 90000) || 90000;
const COMMAND_TIMEOUT_MS =
	Number(process.env.ALPINE_NET_COMMAND_TIMEOUT_MS || 45000) || 45000;

/* Unique to this run: the checker's DoH endpoint is the only source of it. */
const NS_NAME = 'netcheck.wasm.test';
const NS_ADDR = '203.0.113.7';
const HTTP_PATH = '/from-guest';
const HTTP_BODY = 'WASM-ALPINE-NET-OK';
const EXPECTED_ASSET_VERSION = '15';

const PROMPT_LINE_RE = /^(?:\/|~)[^\n]* #\s*$/;
const PROMPT_ANY_RE = /^(?:\/|~)[^\n]* #\s*$/m;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-net]', ...args);
const truncate = (text, max) => {
	const value = String(text == null ? '' : text);
	return value.length > max
		? value.slice(0, max) + '\n... <' + (value.length - max) + ' chars>'
		: value;
};
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const relative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

/* ---- build freshness ----------------------------------------------------- */

const SOURCE_FILES = [
	...fs.readdirSync(HERE)
		.filter((name) => /\.(mjs|js|html)$/.test(name))
		.map((name) => path.join(HERE, name)),
	path.join(REPO_ROOT, 'tools', 'wasm-linux', 'linux-host.mjs'),
	path.join(REPO_ROOT, 'tools', 'wasm-linux', 'vfs.mjs'),
	SH_WASM,
];

function walkFiles(dir, out = []) {
	for (const name of fs.readdirSync(dir)) {
		const file = path.join(dir, name);
		const stat = fs.statSync(file);
		if (stat.isDirectory()) walkFiles(file, out);
		else out.push({ file, mtimeMs: stat.mtimeMs, bytes: stat.size });
	}
	return out;
}

function needsBuild() {
	if (!fs.existsSync(BUILD_INFO) ||
		!fs.existsSync(NET_WORKER_BUNDLE) ||
		!fs.existsSync(path.join(SITE_DIR, 'alpine.html')) ||
		!fs.existsSync(path.join(SITE_DIR, 'net-worker.bundle.js'))) {
		return 'build artifacts missing';
	}
	const builtAt = fs.statSync(BUILD_INFO).mtimeMs;
	for (const file of SOURCE_FILES) {
		if (!fs.existsSync(file)) return 'source missing: ' + relative(file);
		if (fs.statSync(file).mtimeMs > builtAt) return 'source newer: ' + relative(file);
	}
	for (const imageDir of [
		process.env.WASM_ALPINE_IMAGE ? path.resolve(process.env.WASM_ALPINE_IMAGE) : null,
		path.join(REPO_ROOT, 'build', 'wasm-alpine-image', 'image'),
	].filter(Boolean)) {
		if (!fs.existsSync(imageDir) || !fs.statSync(imageDir).isDirectory()) continue;
		for (const entry of walkFiles(imageDir)) {
			if (entry.mtimeMs > builtAt) return 'image newer: ' + relative(entry.file);
		}
	}
	return null;
}

function ensureBuild() {
	const reason = needsBuild();
	if (!reason) {
		log('build artifacts are current');
		return;
	}
	log('rebuilding: ' + reason);
	const result = spawnSync(process.execPath, [BUILD_SCRIPT], {
		cwd: REPO_ROOT,
		stdio: 'inherit',
	});
	if (result.status !== 0) {
		throw new Error('build.mjs failed with status ' + result.status);
	}
}

function verifySite() {
	const info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
	const problems = [];
	if (!info.netWorker || info.netWorker !== 'build/wasm-alpine-pages/browser/net-worker.bundle.js') {
		problems.push('build-info has no nested net worker entry');
	}
	if (!fs.existsSync(NET_WORKER_BUNDLE)) {
		problems.push('net worker bundle missing');
	} else {
		const bundle = fs.readFileSync(NET_WORKER_BUNDLE);
		if (info.netWorkerBytes !== bundle.length) problems.push('net worker size mismatch');
		if (info.netWorkerSha256 !== sha256(bundle)) problems.push('net worker sha256 mismatch');
		const text = bundle.toString('utf8');
		if (!text.includes('/connect?host=')) problems.push('net worker has no relay path');
		if (!text.includes('application/dns-json')) problems.push('net worker has no DoH accept');
		const siteBundle = fs.readFileSync(path.join(SITE_DIR, 'net-worker.bundle.js'));
		if (!siteBundle.equals(bundle)) problems.push('site net worker != build net worker');
	}
	const page = fs.readFileSync(path.join(SITE_DIR, 'alpine.html'), 'utf8');
	if (!page.includes('alpine-page.js?v=' + EXPECTED_ASSET_VERSION)) {
		problems.push('index.html does not load asset version ' + EXPECTED_ASSET_VERSION);
	}
	if (problems.length) throw new Error('stale build: ' + problems.join(', '));
	return info;
}

/* ---- local servers ------------------------------------------------------- */

const MIME_TYPES = new Map([
	['.html', 'text/html; charset=utf-8'],
	['.js', 'text/javascript; charset=utf-8'],
	['.mjs', 'text/javascript; charset=utf-8'],
	['.css', 'text/css; charset=utf-8'],
	['.json', 'application/json; charset=utf-8'],
	['.wasm', 'application/wasm'],
	['.txt', 'text/plain; charset=utf-8'],
]);

function listen(server, host = '127.0.0.1') {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, host, () => resolve(server.address().port));
	});
}

function startSiteServer() {
	const server = http.createServer((request, response) => {
		let pathname;
		try {
			pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
		} catch {
			response.writeHead(400).end('bad url');
			return;
		}
		if (pathname === '/' || pathname === '') pathname = '/index.html';
		const file = path.resolve(SITE_DIR, '.' + pathname);
		if (file !== SITE_DIR && !file.startsWith(SITE_DIR + path.sep)) {
			response.writeHead(403).end('forbidden');
			return;
		}
		fs.readFile(file, (error, data) => {
			if (error) {
				response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
				response.end('not found: ' + pathname);
				return;
			}
			const type = MIME_TYPES.get(path.extname(file).toLowerCase()) ||
				'application/octet-stream';
			response.writeHead(200, {
				'Content-Type': type,
				'Content-Length': data.length,
				'Cache-Control': 'no-store',
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});
			response.end(data);
		});
	});
	return listen(server).then((port) => ({
		server,
		port,
		url: 'http://127.0.0.1:' + port + '/',
	}));
}

/* A raw HTTP/1.0 target: the request line is recorded as server-side proof. */
function startHttpTarget() {
	const state = { requests: [] };
	const server = net.createServer((socket) => {
		let buffer = Buffer.alloc(0);
		let answered = false;
		const answer = () => {
			if (answered) return;
			answered = true;
			const requestLine = buffer.toString('utf8').split('\r\n')[0];
			state.requests.push(requestLine);
			const body = Buffer.from(HTTP_BODY + '\n');
			socket.end(
				'HTTP/1.0 200 OK\r\n' +
				'Content-Type: text/plain\r\n' +
				'Content-Length: ' + body.length + '\r\n' +
				'Connection: close\r\n' +
				'\r\n' + body.toString('utf8')
			);
		};
		socket.on('data', (chunk) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (buffer.includes('\r\n\r\n') || buffer.length > 65536) answer();
		});
		socket.on('error', () => { /* client closed */ });
	});
	return listen(server).then((port) => ({
		server,
		port,
		state,
		stop: () => new Promise((resolve) => server.close(resolve)),
	}));
}

/* Local DNS-over-HTTPS JSON endpoint with CORS, answering only for NS_NAME. */
function startDohServer() {
	const state = { queries: [] };
	const server = http.createServer((request, response) => {
		response.setHeader('Access-Control-Allow-Origin', '*');
		response.setHeader('Access-Control-Allow-Headers', 'accept, content-type');
		response.setHeader('Cache-Control', 'no-store');
		if (request.method === 'OPTIONS') {
			response.writeHead(204).end();
			return;
		}
		let url;
		try {
			url = new URL(request.url, 'http://127.0.0.1');
		} catch {
			response.writeHead(400).end('bad url');
			return;
		}
		if (url.pathname !== '/dns-query') {
			response.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
			return;
		}
		const name = String(url.searchParams.get('name') || '').replace(/\.$/, '').toLowerCase();
		const type = String(url.searchParams.get('type') || 'A').toUpperCase();
		state.queries.push({ name, type, accept: String(request.headers.accept || '') });
		const answer = [];
		if (name === NS_NAME && type === 'A') {
			answer.push({ name: NS_NAME + '.', type: 1, TTL: 60, data: NS_ADDR });
		}
		response.writeHead(200, { 'Content-Type': 'application/dns-json' });
		response.end(JSON.stringify(answer.length
			? { Status: 0, Answer: answer }
			: { Status: 0 }));
	});
	return listen(server).then((port) => ({
		server,
		port,
		state,
		url: 'http://127.0.0.1:' + port + '/dns-query',
		stop: () => new Promise((resolve) => server.close(resolve)),
	}));
}

/* Reserve a port, then close it: the relay URL below refuses connections. */
function closedPort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

/* ---- minimal CDP client -------------------------------------------------- */

function parseConsoleArg(arg) {
	if (!arg) return '';
	if (arg.value !== undefined) {
		return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
	}
	if (arg.unserializableValue !== undefined) return arg.unserializableValue;
	if (arg.description) return arg.description;
	return arg.type || '?';
}

function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		const listeners = new Map();
		let nextId = 1;
		let opened = false;
		let closed = false;

		const api = {
			send(method, params = {}) {
				if (closed) return Promise.reject(new Error('CDP socket closed before ' + method));
				const id = nextId++;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						rej(new Error('CDP timeout: ' + method));
					}, 30000);
					pending.set(id, {
						resolve: (value) => { clearTimeout(timer); res(value); },
						reject: (error) => { clearTimeout(timer); rej(error); },
					});
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() {
				try { ws.close(); } catch { /* ignore */ }
			},
		};

		ws.addEventListener('open', () => {
			opened = true;
			resolve(api);
		});
		ws.addEventListener('error', () => {
			if (!opened) reject(new Error('DevTools websocket error'));
		});
		ws.addEventListener('close', () => {
			closed = true;
			for (const entry of pending.values()) entry.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let message;
			try { message = JSON.parse(event.data); } catch { return; }
			if (message.id) {
				const entry = pending.get(message.id);
				if (!entry) return;
				pending.delete(message.id);
				if (message.error) {
					entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
				} else {
					entry.resolve(message.result);
				}
			} else if (message.method) {
				for (const fn of listeners.get(message.method) || []) {
					try { fn(message.params || {}); } catch (error) {
						console.error('[check-net] listener error: ' + error);
					}
				}
			}
		});
	});
}

async function waitDevToolsPort(profileDir, timeoutMs) {
	const file = path.join(profileDir, 'DevToolsActivePort');
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const text = await fsp.readFile(file, 'utf8');
			const port = parseInt(text.split(/\r?\n/)[0], 10);
			if (Number.isInteger(port) && port > 0) return port;
		} catch { /* not written yet */ }
		await sleep(50);
	}
	throw new Error('chromium did not write DevToolsActivePort within ' + timeoutMs + 'ms');
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			const response = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (response.ok) {
				const list = await response.json();
				const page = list.find((target) => target.type === 'page' &&
					target.webSocketDebuggerUrl);
				if (page) return page;
			}
			lastError = new Error('/json/list -> HTTP ' + response.status);
		} catch (error) {
			lastError = error;
		}
		await sleep(100);
	}
	throw new Error('no page target from DevTools: ' +
		((lastError && lastError.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: false,
		userGesture: true,
	});
	if (result && result.exceptionDetails) {
		return { __exception: result.exceptionDetails.text || 'exception' };
	}
	return result && result.result ? result.result.value : undefined;
}

const PROBE_EXPR =
	'(() => { const a = window.__ALPINE; if (!a) return null; ' +
	'let s = null, t = "", scr = "", pending = ""; ' +
	'try { s = a.status(); } catch (e) { s = { statusError: String(e) }; } ' +
	'try { t = a.termText(); } catch (e) { t = ""; } ' +
	'try { scr = a.screenText ? a.screenText() : ""; } catch (e) { scr = ""; } ' +
	'try { pending = a.pendingLine ? a.pendingLine() : ""; } catch (e) { pending = ""; } ' +
	'return JSON.stringify({ status: s, text: t.slice(-30000), textLen: t.length, ' +
	'screen: String(scr).slice(-40000), pending: String(pending).slice(-4000) }); })()';

async function probe(cdp) {
	const raw = await evalInPage(cdp, PROBE_EXPR);
	if (typeof raw !== 'string' || !raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function linesOf(text) {
	return String(text || '')
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/, ''));
}

const PROMPT_PREFIX_RE = /^(?:(?:\/|~)[^\n]*? #\s*)+/;
function stripPromptPrefix(line) {
	return String(line).replace(PROMPT_PREFIX_RE, '').trim();
}

function findLine(text, regex) {
	return linesOf(text).filter((line) => regex.test(line));
}

function isPromptRow(line) {
	return PROMPT_LINE_RE.test(String(line == null ? '' : line).trim());
}

/* Last non-empty transcript/screen row, used to prove a command finished. */
function lastPromptRow(text) {
	const rows = linesOf(text).filter((line) => line.trim());
	return rows.length ? rows[rows.length - 1] : '';
}

function freshText(value, mark) {
	const text = String(value.text || '');
	const dropped = Math.max(0, Number(value.textLen || text.length) - text.length);
	return text.slice(Math.max(0, mark - dropped));
}

async function waitFor(cdp, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last = null;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			last = await probe(cdp);
			if (last && last.status && last.status.state === 'FAILED') {
				throw new Error('page state FAILED: ' + (last.status.error || '<no error>') +
					(last.status.workerError && last.status.workerError.stack
						? '\n' + last.status.workerError.stack : ''));
			}
			if (last && predicate(last)) return last;
		} catch (error) {
			if (String(error && error.message).startsWith('page state FAILED')) throw error;
			lastError = error;
		}
		await sleep(120);
	}
	const detail = last
		? 'state=' + JSON.stringify(last.status) + '\nterminal tail:\n' +
			truncate(linesOf(last.text).slice(-30).join('\n'), 3000) +
			(last.screen ? '\nscreen tail:\n' +
				truncate(linesOf(last.screen).slice(-30).join('\n'), 3000) : '')
		: 'no __ALPINE probe' + (lastError ? ' (' + lastError.message + ')' : '');
	throw new Error('timeout waiting for ' + label + ': ' + detail);
}

async function typeWithCdp(cdp, text) {
	await evalInPage(cdp, 'window.__ALPINE ? window.__ALPINE.focus() : false');
	for (const char of text) {
		if (char === '\r' || char === '\n') {
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'keyDown', key: 'Enter', code: 'Enter',
				windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
				text: '\r', unmodifiedText: '\r',
			});
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'keyUp', key: 'Enter', code: 'Enter',
				windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
			});
			continue;
		}
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyDown', key: char, text: char, unmodifiedText: char,
		});
		await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
	}
}

/* Feed a literal byte string through the page's input path.  Ctrl+C must be a
 * real 0x03 in the SAB ring, not a CDP key with a browser shortcut meaning. */
async function typeInPage(cdp, text) {
	const expression =
		'(() => { try { return window.__ALPINE.type(' + JSON.stringify(text) + '); } ' +
		'catch (e) { return "ERR:" + e; } })()';
	return evalInPage(cdp, expression);
}

async function waitPrompt(cdp, pageUrl, expectedStage) {
	await cdp.send('Page.navigate', { url: pageUrl });
	log('navigated: ' + pageUrl);
	const started = Date.now();
	const value = await waitFor(
		cdp,
		({ status, text }) =>
			status && status.worker === true &&
			(status.promptSeen === true || PROMPT_ANY_RE.test(text)),
		PROMPT_TIMEOUT_MS,
		'shell prompt for ' + expectedStage
	);
	const status = value.status;
	log('prompt after ' + (Date.now() - started) + 'ms; stage=' + status.stage +
		' assetVersion=' + status.assetVersion);
	if (status.assetVersion !== EXPECTED_ASSET_VERSION) {
		throw new Error('page assetVersion ' + JSON.stringify(status.assetVersion) +
			' != ' + JSON.stringify(EXPECTED_ASSET_VERSION));
	}
	if (!status.netBridge || status.netBridge.ready !== true) {
		throw new Error('nested net worker did not become ready: ' +
			JSON.stringify(status.netBridge));
	}
	if (!String(status.netBridge.workerUrl || '').includes('?v=' + EXPECTED_ASSET_VERSION)) {
		throw new Error('net worker URL has no asset version: ' +
			JSON.stringify(status.netBridge.workerUrl));
	}
	return value;
}

/* Poll the page until the net stats satisfy `predicate`. */
async function waitNetStats(cdp, predicate, label) {
	const deadline = Date.now() + COMMAND_TIMEOUT_MS;
	let last = null;
	while (Date.now() < deadline) {
		last = await probe(cdp);
		if (last && last.status && last.status.net && predicate(last.status.net)) {
			return last.status.net;
		}
		await sleep(200);
	}
	throw new Error('timeout waiting for net stats ' + label + '; last=' +
		JSON.stringify(last && last.status && last.status.net));
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
	let site = null;
	let httpTarget = null;
	let doh = null;
	let relay = null;
	let chromium = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const chromiumLog = [];

	const cleanup = async () => {
		if (cdp) cdp.close();
		if (chromium) {
			try { chromium.kill('SIGKILL'); } catch { /* ignore */ }
			if (chromium.exitCode === null && chromium.signalCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 3000);
					chromium.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		for (const next of [site, httpTarget, doh]) {
			if (next && next.server) {
				try { await new Promise((resolve) => next.server.close(resolve)); } catch { /* ignore */ }
			}
		}
		if (relay) {
			try { await relay.close(); } catch { /* ignore */ }
		}
		if (profileDir) {
			try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	};

	const dumpDiagnostics = async (lastProbe) => {
		console.error('[check-net] page console:');
		if (!consoleLines.length) console.error('[check-net]   <none>');
		for (const line of consoleLines) console.error('[check-net]   ' + truncate(line, 900));
		console.error('[check-net] chromium stderr (tail):');
		const tail = chromiumLog.slice(-20);
		if (!tail.length) console.error('[check-net]   <none>');
		for (const line of tail) console.error('[check-net]   ' + truncate(line, 900));
		if (lastProbe) {
			console.error('[check-net] page status:');
			console.error(truncate(JSON.stringify(lastProbe.status, null, 2), 8000));
			console.error('[check-net] guest transcript tail:');
			console.error(truncate(linesOf(lastProbe.text).slice(-40).join('\n'), 5000));
		}
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM +
				' (set CHROMIUM=/path/to/chromium)');
		});

		ensureBuild();
		const info = verifySite();
		log('build: bundle ' + info.bundleBytes + ' bytes sha256=' + info.bundleSha256);
		log('build: net worker ' + info.netWorkerBytes + ' bytes sha256=' +
			info.netWorkerSha256);

		site = await startSiteServer();
		httpTarget = await startHttpTarget();
		doh = await startDohServer();
		relay = await startRelayServer({ host: '127.0.0.1', port: 0, icmpEchoOnly: true });
		log('site: ' + site.url);
		log('relay: ' + relay.url + '/connect?host=...&port=... (local, no TLS)');
		log('relay: ' + relay.url + '/icmp echoes the request locally (test-only)');
		log('http target: http://127.0.0.1:' + httpTarget.port + HTTP_PATH);
		log('doh endpoint: ' + doh.url);

		const goodPageUrl = site.url +
			'?relay=' + encodeURIComponent(relay.url) +
			'&doh=' + encodeURIComponent(doh.url);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'alpine-net-chromium-'));
		const args = [
			'--headless=new',
			'--no-sandbox',
			'--disable-gpu',
			'--disable-dev-shm-usage',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			'--disable-component-update',
			'--disable-sync',
			'--disable-extensions',
			'--mute-audio',
			'--remote-allow-origins=*',
			'--remote-debugging-port=0',
			'--user-data-dir=' + profileDir,
			'about:blank',
		];
		chromium = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		chromium.stdout.on('data', (buffer) => {
			for (const line of String(buffer).split(/\r?\n/)) {
				if (line.trim()) chromiumLog.push('stdout: ' + line);
			}
		});
		chromium.stderr.on('data', (buffer) => {
			for (const line of String(buffer).split(/\r?\n/)) {
				if (line.trim()) chromiumLog.push('stderr: ' + line);
			}
		});
		chromium.once('error', (error) => chromiumLog.push('spawn error: ' + error.message));

		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const version = await (await fetch(
			'http://127.0.0.1:' + devtoolsPort + '/json/version')).json();
		log('chromium pid=' + chromium.pid + ' devtools port=' + devtoolsPort +
			' (' + version.Browser + ')');

		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map(parseConsoleArg).join(' ');
			consoleLines.push(line);
			console.log('[check-net] ' + truncate(line, 1000));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			const text = (details.exception && details.exception.description) ||
				details.text || 'uncaught exception';
			consoleLines.push('[page:exception] ' + text);
			console.error('[check-net] [page:exception] ' + truncate(text, 1000));
		});
		cdp.on('Log.entryAdded', (params) => {
			const entry = params.entry || {};
			const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '');
			consoleLines.push(line);
			console.log('[check-net] ' + truncate(line, 1000));
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Log.enable');
		await cdp.send('Page.enable');

		/* ---- (a) nslookup through the guest's virtual DNS ------------- */
		const promptProbe = await waitPrompt(cdp, goodPageUrl, 'network page');
		log('assertion: page loaded with net bridge ready, relay=' +
			JSON.stringify(promptProbe.status.netBridge.relay) +
			', doh endpoints=' + JSON.stringify(promptProbe.status.netBridge.doh));

		let mark = Number(promptProbe.textLen) || 0;
		const nsCommand = 'nslookup ' + NS_NAME + '\r';
		await typeWithCdp(cdp, nsCommand);
		log('typed: ' + JSON.stringify(nsCommand.trim()));
		const nsProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, mark);
				return findLine(fresh, new RegExp('\\b' + NS_ADDR.replace(/\./g, '\\.') + '\\b')).length > 0 &&
					findLine(fresh, new RegExp('Name:\\s*' + NS_NAME.replace(/\./g, '\\.') + '\\b')).length > 0;
			},
			COMMAND_TIMEOUT_MS,
			'nslookup answer ' + NS_ADDR + ' for ' + NS_NAME
		);
		const nsLines = linesOf(freshText(nsProbe, mark))
			.filter((line) => /Server:|Address:|Name:/.test(line));
		if (!doh.state.queries.some((query) => query.name === NS_NAME)) {
			throw new Error('the local DoH endpoint was never queried for ' + NS_NAME +
				'; queries=' + JSON.stringify(doh.state.queries));
		}
		if (!doh.state.queries.some((query) => /application\/dns-json/i.test(query.accept))) {
			throw new Error('DoH request did not use application/dns-json: ' +
				JSON.stringify(doh.state.queries));
		}
		const netAfterDns = await waitNetStats(
			cdp,
			(net) => Number(net.dnsQueries) >= 1 && Number(net.dohOk) >= 1 &&
				Number(net.dnsAnswers) >= 1,
			'after nslookup'
		);
		log('DoH endpoint saw: ' + doh.state.queries
			.map((query) => query.type + ' ' + query.name + ' (accept=' + query.accept + ')')
			.join(', '));
		for (const line of nsLines.slice(-6)) {
			log('guest nslookup: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		log('net stats: dnsQueries=' + netAfterDns.dnsQueries +
			' dohOk=' + netAfterDns.dohOk +
			' dnsAnswers=' + netAfterDns.dnsAnswers +
			' lastQname=' + JSON.stringify(netAfterDns.lastQname));
		log('assertion: guest printed the address supplied by the local DoH endpoint');

		/* ---- (b) real TCP through the relay --------------------------- */
		const httpCommand =
			"printf 'GET " + HTTP_PATH + " HTTP/1.0\\r\\nHost: netcheck\\r\\n\\r\\n' | " +
			'nc -w 15 127.0.0.1 ' + httpTarget.port + '\r';
		mark = Number((await probe(cdp)).textLen) || mark;
		await typeWithCdp(cdp, httpCommand);
		log('typed: ' + JSON.stringify(httpCommand.trim()));
		const httpProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, mark);
				return findLine(fresh, /HTTP\/1\.0 200/).length > 0 &&
					findLine(fresh, new RegExp(HTTP_BODY)).length > 0;
			},
			COMMAND_TIMEOUT_MS,
			'HTTP/1.0 200 + ' + HTTP_BODY + ' through the relay'
		);
		const httpLines = linesOf(freshText(httpProbe, mark))
			.filter((line) => /HTTP\/1\.0 200|Content-Type|WASM-ALPINE-NET-OK/.test(line));
		if (httpTarget.state.requests.length === 0) {
			throw new Error('the local HTTP target never received a request');
		}
		if (!httpTarget.state.requests.some((line) =>
			line.includes('GET ' + HTTP_PATH + ' HTTP/1.0'))) {
			throw new Error('HTTP target request line mismatch: ' +
				JSON.stringify(httpTarget.state.requests));
		}
		const netAfterTcp = await waitNetStats(
			cdp,
			(net) => Number(net.wsOpened) >= 1 && Number(net.bytesIn) >= 1,
			'after nc'
		);
		const connect = (netAfterTcp.connects || []).find((entry) =>
			entry && entry.host === '127.0.0.1' && Number(entry.port) === httpTarget.port);
		if (!connect || connect.ok !== true) {
			throw new Error('relay connection record is not ok: ' +
				JSON.stringify(netAfterTcp.connects));
		}
		log('http target saw: ' + JSON.stringify(httpTarget.state.requests));
		for (const line of httpLines.slice(-6)) {
			log('guest http: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		log('net stats: wsOpened=' + netAfterTcp.wsOpened +
			' framesIn=' + netAfterTcp.framesIn +
			' bytesIn=' + netAfterTcp.bytesIn +
			' bytesOut=' + netAfterTcp.bytesOut +
			' connects=' + JSON.stringify(netAfterTcp.connects));
		log('assertion: guest fetched a real HTTP response through the WebSocket relay');

		/* ---- (b2) unbounded ping must stop on a real Ctrl+C ------------- */
		/*
		 * ping(1) never reads stdin: it loops on its raw ICMP socket.  A
		 * terminal interrupt is a line-discipline action taken when the byte
		 * arrives, so a foreground process that is not blocked in read(0)
		 * must still receive SIGINT.  The old page/Worker only consumed
		 * 0x03 inside ttyRead(), so this byte stayed in the SAB ring and
		 * `ping 127.0.0.1` (no -c) ran and flooded forever.  This section
		 * fails on that behaviour and passes only when the prompt really
		 * returns and a subsequent command executes.
		 */
		const boundedMark = Number((await probe(cdp)).textLen) || 0;
		const boundedPing = 'ping -c 1 127.0.0.1; echo PING-RC=$?\r';
		await typeWithCdp(cdp, boundedPing);
		log('typed: ' + JSON.stringify(boundedPing.trim()));
		const boundedProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, boundedMark);
				return /time[=<]/.test(fresh) && /PING-RC=0/.test(fresh) &&
					isPromptRow(lastPromptRow(fresh));
			},
			COMMAND_TIMEOUT_MS,
			'bounded ping -c 1 reply and PING-RC=0'
		);
		const boundedFresh = freshText(boundedProbe, boundedMark);
		if (/ping: .*recvfrom|Network is unreachable|can't connect/.test(boundedFresh)) {
			throw new Error('bounded ping failed:\n' +
				truncate(linesOf(boundedFresh).slice(-25).join('\n'), 2500));
		}
		log('assertion: bounded ping -c 1 got an echo reply and PING-RC=0');

		const pingMark = Number(boundedProbe.textLen) || 0;
		const pingFloodRe = /ping:\s*recvfrom:.*Resource temporarily unavailable/;
		const unboundedPing = 'ping 127.0.0.1\r';
		await typeWithCdp(cdp, unboundedPing);
		log('typed: ' + JSON.stringify(unboundedPing.trim()) + ' (no -c)');
		const pingRunning = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, pingMark);
				// The unroutable-interrupt bug floods recvfrom errors so fast
				// that the banner can scroll out of the captured tail; a flood
				// line is itself proof that unbounded ping is the foreground
				// process.  On the fixed host the banner/RTT path is typical.
				return (/PING 127\.0\.0\.1/.test(fresh) && /time[=<]/.test(fresh)) ||
					pingFloodRe.test(fresh);
			},
			COMMAND_TIMEOUT_MS,
			'unbounded ping banner/RTT or its recvfrom flood'
		);
		const runningFresh = freshText(pingRunning, pingMark);
		if (isPromptRow(lastPromptRow(runningFresh))) {
			throw new Error('unbounded ping returned a prompt before Ctrl+C:\n' +
				truncate(linesOf(runningFresh).slice(-20).join('\n'), 2500));
		}

		await typeInPage(cdp, '\x03');
		log('sent Ctrl+C byte through __ALPINE.type() while ping was running');
		const pingInterrupted = await waitFor(
			cdp,
			(value) => isPromptRow(lastPromptRow(freshText(value, pingMark))),
			10000,
			'ash prompt after Ctrl+C interrupted unbounded ping'
		);
		const pingFresh = freshText(pingInterrupted, pingMark);
		if (/RuntimeError|VfsError|trap/i.test(pingFresh)) {
			throw new Error('Ctrl+C on ping reported a host failure:\n' +
				truncate(linesOf(pingFresh).slice(-25).join('\n'), 2500));
		}
		log('assertion: Ctrl+C interrupted unbounded ping and restored prompt ' +
			JSON.stringify(lastPromptRow(pingFresh)));

		// The interrupt is terminal input, not a request for more replies.
		// The SAB may still hold already-produced flood bytes, so let the page
		// drain it, then prove the guest is quiet: no new recvfrom errors, no
		// new guest output, and a prompt still at the end of the transcript.
		const floodCount = (text) => linesOf(text).filter((line) =>
			pingFloodRe.test(line)).length;
		await sleep(1500);
		const settledA = await probe(cdp);
		const settledAMark = Number(pingMark) || 0;
		await sleep(1500);
		const settledB = await probe(cdp);
		const freshA = freshText(settledA, settledAMark);
		const freshB = freshText(settledB, settledAMark);
		const floodA = floodCount(freshA);
		const floodB = floodCount(freshB);
		const bytesA = Number(settledA && settledA.status && settledA.status.guestOutBytes);
		const bytesB = Number(settledB && settledB.status && settledB.status.guestOutBytes);
		if (floodB > floodA) {
			throw new Error('ping kept flooding after SIGINT: ' + floodA +
				' -> ' + floodB + ' recvfrom errors\n' +
				truncate(linesOf(freshB).slice(-20).join('\n'), 2500));
		}
		if (Number.isFinite(bytesA) && Number.isFinite(bytesB) && bytesB > bytesA) {
			throw new Error('guest kept writing after SIGINT: guestOutBytes ' +
				bytesA + ' -> ' + bytesB);
		}
		if (!isPromptRow(lastPromptRow(freshB))) {
			throw new Error('ash prompt did not remain after ping was interrupted: ' +
				JSON.stringify(lastPromptRow(freshB)));
		}
		log('assertion: no continuing recvfrom flood after SIGINT (' +
			floodB + ' lines) and the prompt remained');

		const aliveMark = Number(settledB.textLen) || 0;
		await typeWithCdp(cdp, 'echo PING-ALIVE\r');
		await waitFor(
			cdp,
			(value) => findLine(freshText(value, aliveMark), /\bPING-ALIVE\b/)
				.some((line) => stripPromptPrefix(line) === 'PING-ALIVE'),
			COMMAND_TIMEOUT_MS,
			'guest PING-ALIVE output after interrupted ping'
		);
		log('assertion: shell still executes a command after the interrupted ping');

		/* ---- (c) a refused relay must fail visibly, not hang ---------- */
		const deadPort = await closedPort();
		const badPageUrl = site.url +
			'?relay=' + encodeURIComponent('ws://127.0.0.1:' + deadPort) + '&doh=';
		await cdp.send('Page.navigate', { url: 'about:blank' });
		const badPrompt = await waitPrompt(cdp, badPageUrl, 'failing-relay page');
		log('assertion: failure page loaded; relay=' +
			JSON.stringify(badPrompt.status.netBridge.relay) +
			', doh endpoints=' + JSON.stringify(badPrompt.status.netBridge.doh));
		mark = Number(badPrompt.textLen) || 0;
		const failCommand = 'nc -w 5 127.0.0.1 ' + httpTarget.port + '\r';
		const startedFail = Date.now();
		await typeWithCdp(cdp, failCommand);
		log('typed: ' + JSON.stringify(failCommand.trim()));
		const failProbe = await waitFor(
			cdp,
			(value) => {
				const rows = linesOf(value.screen);
				const fresh = linesOf(freshText(value, mark));
				const errorRow = rows.findIndex((line) =>
					/can't connect to remote host|Connection refused|Invalid argument|Network is unreachable/.test(line));
				if (errorRow < 0) return false;
				const promptAfter = rows.slice(errorRow + 1).some((line) => isPromptRow(line));
				const freshPrompt = fresh.some((line) => isPromptRow(line));
				return promptAfter || freshPrompt;
			},
			COMMAND_TIMEOUT_MS,
			'visible connect error and returning prompt without a relay'
		);
		const failLines = linesOf(freshText(failProbe, mark))
			.filter((line) => /can't connect|refused|Invalid argument|unreachable/i.test(line));
		if (!failLines.length) {
			throw new Error('no visible connect error for the refused relay; tail:\n' +
				truncate(linesOf(freshText(failProbe, mark)).slice(-20).join('\n'), 2500));
		}
		const failElapsed = Date.now() - startedFail;
		const netAfterFail = await waitNetStats(
			cdp,
			(net) => Number(net.wsErrors) >= 1 || Number(net.wsClosed) >= 1 ||
				Boolean(net.lastError),
			'after refused relay'
		);
		for (const line of failLines.slice(-4)) {
			log('guest error: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		log('net stats: wsErrors=' + netAfterFail.wsErrors +
			' wsClosed=' + netAfterFail.wsClosed +
			' lastError=' + JSON.stringify(netAfterFail.lastError));
		log('assertion: refused relay produced a visible error in ' + failElapsed +
			'ms and the prompt returned (no hang)');

		console.log('PASS: wasm-alpine browser network');
	} catch (error) {
		const lastProbe = cdp ? await probe(cdp).catch(() => null) : null;
		await dumpDiagnostics(lastProbe);
		throw error;
	} finally {
		await cleanup();
	}
}

main().catch((error) => {
	console.error('[check-net] FAIL: ' + ((error && error.stack) || error));
	process.exit(1);
});
