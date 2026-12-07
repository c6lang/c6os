/*
 * Headless acceptance for real wget HTTP/HTTPS from the wasm Alpine guest.
 *
 * Proves, from the real wasm Alpine guest inside headless Chromium:
 *   a) `wget -O - http://127.0.0.1:<port>/...` reaches a local Node HTTP
 *      server through the local WebSocket relay, the server records the real
 *      request line, and the guest prints the server's real body;
 *   b) `wget -O - https://127.0.0.1:<port>/...` speaks TLS *inside the guest*
 *      with BusyBox's internal TLS (no host TLS helper): the local Node HTTPS
 *      server completes a real handshake, records the request and the guest
 *      prints the decrypted body.  BusyBox deliberately does not verify the
 *      certificate chain and says so on stderr
 *      ("note: TLS certificate validation not implemented"); that expected
 *      note is captured and asserted, never hidden;
 *   c) a DoH-resolved hostname is REQUIRED and proves the whole hostname path
 *      together: getaddrinfo() -> musl resolver -> guest UDP:53 -> DoH JSON ->
 *      TCP relay -> SNI `wget.wasm.test` -> internal TLS in the guest.  The
 *      local DoH endpoint must have been queried for exactly this name (at
 *      least one A record) and the HTTPS server must have received
 *      `servername === wget.wasm.test`; any failure here fails the check;
 *   c2) `curl -sS https://<DoH name>/...` (the generated /usr/bin/curl front
 *      end, not libcurl) reaches the same local HTTPS server over the same
 *      relay + internal TLS path and prints the real body, while surfacing
 *      the "TLS certificate validation not implemented" boundary;
 *   d) `wget` on a refused relay fails visibly instead of hanging (the guest
 *      gets a clean error and the shell prompt returns).
 *
 * The self-signed certificate is generated at test time with openssl into a
 * throwaway directory; no key or certificate is committed.
 *
 * Everything is local: the site, the relay, the HTTP/HTTPS targets and the
 * DoH endpoint are started by this script.  No public relay/resolver is used.
 *
 * Success ends with exactly:  PASS: wasm-alpine browser wget+curl http+https+dns
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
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
const TIMEOUT_MS = Number(process.env.ALPINE_WGET_TIMEOUT_MS || 240000) || 240000;
const PROMPT_TIMEOUT_MS =
	Number(process.env.ALPINE_WGET_PROMPT_TIMEOUT_MS || 90000) || 90000;
const COMMAND_TIMEOUT_MS =
	Number(process.env.ALPINE_WGET_COMMAND_TIMEOUT_MS || 60000) || 60000;

const HTTP_PATH = '/wget-http';
const HTTP_BODY = 'WASM-ALPINE-WGET-HTTP-OK';
const HTTPS_PATH = '/wget-https';
const HTTPS_BODY = 'WASM-ALPINE-WGET-HTTPS-OK';
const DNS_PATH = '/wget-dns';
const DNS_BODY = 'WASM-ALPINE-WGET-DNS-TLS-OK';
const CURL_PATH = '/wget-curl';
const CURL_BODY = 'WASM-ALPINE-CURL-HTTPS-OK';
const NS_NAME = 'wget.wasm.test';
const NS_ADDR = '127.0.0.1';
const TLS_NOTE_RE = /TLS certificate validation not implemented/i;
const EXPECTED_ASSET_VERSION = '17';

const PROMPT_LINE_RE = /^(?:\/|~)[^\n]* #\s*$/;
const PROMPT_ANY_RE = /^(?:\/|~)[^\n]* #\s*$/m;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-wget]', ...args);
const truncate = (text, max) => {
	const value = String(text == null ? '' : text);
	return value.length > max
		? value.slice(0, max) + '\n... <' + (value.length - max) + ' chars>'
		: value;
};
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const relative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

/* ---- build freshness (same inputs as check-browser-net.mjs) -------------- */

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
		if (info.netWorkerSha256 !== sha256(bundle)) problems.push('net worker sha256 mismatch');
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

/* Plain HTTP target: records the real request line and answers with a body. */
function startHttpTarget() {
	const state = { requests: [] };
	const server = http.createServer((request, response) => {
		state.requests.push({
			method: request.method,
			url: request.url,
			host: String(request.headers.host || ''),
			userAgent: String(request.headers['user-agent'] || ''),
		});
		const body = Buffer.from(HTTP_BODY + '\n');
		response.writeHead(200, {
			'Content-Type': 'text/plain',
			'Content-Length': body.length,
			Connection: 'close',
		});
		response.end(body);
	});
	return listen(server).then((port) => ({
		server,
		port,
		state,
		url: 'http://127.0.0.1:' + port + HTTP_PATH,
		stop: () => new Promise((resolve) => server.close(resolve)),
	}));
}

/* Generate a throwaway self-signed certificate (never committed). */
function generateSelfSignedCert(dir) {
	const key = path.join(dir, 'key.pem');
	const cert = path.join(dir, 'cert.pem');
	const args = [
		'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
		'-keyout', key, '-out', cert,
		'-days', '1',
		'-subj', '/CN=' + NS_NAME,
		'-addext', 'subjectAltName=DNS:' + NS_NAME + ',IP:127.0.0.1',
	];
	const result = spawnSync('openssl', args, { encoding: 'utf8' });
	if (result.error) {
		throw new Error('openssl is required to generate the test certificate: ' +
			result.error.message);
	}
	if (result.status !== 0) {
		throw new Error('openssl certificate generation failed: ' +
			truncate(result.stderr || result.stdout, 2000));
	}
	return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

/*
 * HTTPS target: a real TLS server.  BusyBox internal TLS does not verify the
 * certificate (expected), but the handshake, cipher and application data are
 * real and recorded here.
 */
function startHttpsTarget(certDir) {
	const state = { requests: [], handshakes: [] };
	const { key, cert } = generateSelfSignedCert(certDir);
	const server = https.createServer({
		key,
		cert,
		// BusyBox offers TLS 1.2 ECDHE-RSA-AES128-GCM-SHA256; keep the test
		// server permissive enough for a self-signed RSA certificate.
		minVersion: 'TLSv1.2',
	}, (request, response) => {
		state.requests.push({
			method: request.method,
			url: request.url,
			host: String(request.headers.host || ''),
			encrypted: request.socket.encrypted === true,
			protocol: request.socket.getProtocol ? request.socket.getProtocol() : null,
			servername: request.socket.servername || null,
		});
		const body = Buffer.from(request.url === DNS_PATH
			? DNS_BODY + '\n'
			: request.url === CURL_PATH
				? CURL_BODY + '\n'
				: HTTPS_BODY + '\n');
		response.writeHead(200, {
			'Content-Type': 'text/plain',
			'Content-Length': body.length,
			Connection: 'close',
		});
		response.end(body);
	});
	server.on('secureConnection', (socket) => {
		state.handshakes.push({
			protocol: socket.getProtocol ? socket.getProtocol() : null,
			cipher: socket.getCipher ? (socket.getCipher() || {}).name : null,
			servername: socket.servername || null,
			authorized: socket.authorized === true,
		});
	});
	server.on('tlsClientError', (error) => {
		state.handshakes.push({ error: String(error && error.message) });
	});
	return listen(server).then((port) => ({
		server,
		port,
		state,
		url: 'https://127.0.0.1:' + port + HTTPS_PATH,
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
						console.error('[check-wget] listener error: ' + error);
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
	'let s = null, t = "", scr = ""; ' +
	'try { s = a.status(); } catch (e) { s = { statusError: String(e) }; } ' +
	'try { t = a.termText(); } catch (e) { t = ""; } ' +
	'try { scr = a.screenText ? a.screenText() : ""; } catch (e) { scr = ""; } ' +
	'return JSON.stringify({ status: s, text: t.slice(-30000), textLen: t.length, ' +
	'screen: String(scr).slice(-40000) }); })()';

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
				throw new Error('page state FAILED: ' + (last.status.error || '<no error>'));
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
	return value;
}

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

/* Run one wget command and wait until its body row is followed by a prompt. */
async function runWget(cdp, command, body, label) {
	const before = await probe(cdp);
	const mark = Number(before && before.textLen) || 0;
	await typeWithCdp(cdp, command + '\r');
	log('typed: ' + JSON.stringify(command));
	const value = await waitFor(
		cdp,
		({ screen }) => {
			const rows = linesOf(screen);
			const index = rows.findIndex((line) => line.includes(body));
			if (index < 0) return false;
			return rows.slice(index + 1).some((line) => isPromptRow(line));
		},
		COMMAND_TIMEOUT_MS,
		label
	);
	return { value, mark };
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
	let site = null;
	let httpTarget = null;
	let httpsTarget = null;
	let doh = null;
	let relay = null;
	let chromium = null;
	let cdp = null;
	let profileDir = null;
	let certDir = null;
	const consoleLines = [];
	const chromiumLog = [];

	const watchdog = setTimeout(() => {
		console.error('[check-wget] global timeout after ' + TIMEOUT_MS + 'ms');
		try { if (chromium) chromium.kill('SIGKILL'); } catch { /* ignore */ }
		process.exit(2);
	}, TIMEOUT_MS);

	const cleanup = async () => {
		clearTimeout(watchdog);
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
		for (const next of [site, httpTarget, httpsTarget, doh]) {
			if (next && next.server) {
				try { await new Promise((resolve) => next.server.close(resolve)); } catch { /* ignore */ }
			}
		}
		if (relay) {
			try { await relay.close(); } catch { /* ignore */ }
		}
		for (const dir of [profileDir, certDir]) {
			if (dir) {
				try { await fsp.rm(dir, { recursive: true, force: true }); } catch { /* ignore */ }
			}
		}
	};

	const dumpDiagnostics = async (lastProbe) => {
		console.error('[check-wget] page console:');
		if (!consoleLines.length) console.error('[check-wget]   <none>');
		for (const line of consoleLines) console.error('[check-wget]   ' + truncate(line, 900));
		console.error('[check-wget] chromium stderr (tail):');
		const tail = chromiumLog.slice(-20);
		if (!tail.length) console.error('[check-wget]   <none>');
		for (const line of tail) console.error('[check-wget]   ' + truncate(line, 900));
		if (lastProbe) {
			console.error('[check-wget] page status:');
			console.error(truncate(JSON.stringify(lastProbe.status, null, 2), 8000));
			console.error('[check-wget] guest transcript tail:');
			console.error(truncate(linesOf(lastProbe.text).slice(-40).join('\n'), 5000));
			console.error('[check-wget] screen tail:');
			console.error(truncate(linesOf(lastProbe.screen).slice(-40).join('\n'), 5000));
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
		certDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'alpine-wget-cert-'));
		httpsTarget = await startHttpsTarget(certDir);
		doh = await startDohServer();
		relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
		log('site: ' + site.url);
		log('relay: ' + relay.url + '/connect?host=...&port=... (local, no TLS)');
		log('http target: ' + httpTarget.url);
		log('https target: ' + httpsTarget.url + ' (self-signed, generated at test time)');
		log('doh endpoint: ' + doh.url);

		const goodPageUrl = site.url +
			'?relay=' + encodeURIComponent(relay.url) +
			'&doh=' + encodeURIComponent(doh.url);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'alpine-wget-chromium-'));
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
			console.log('[check-wget] ' + truncate(line, 1000));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			const text = (details.exception && details.exception.description) ||
				details.text || 'uncaught exception';
			consoleLines.push('[page:exception] ' + text);
			console.error('[check-wget] [page:exception] ' + truncate(text, 1000));
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');

		const promptProbe = await waitPrompt(cdp, goodPageUrl, 'wget page');
		log('assertion: page loaded with net bridge ready, relay=' +
			JSON.stringify(promptProbe.status.netBridge.relay) +
			', doh endpoints=' + JSON.stringify(promptProbe.status.netBridge.doh));

		/* ---- (a) wget HTTP through the relay --------------------------- */
		const httpResult = await runWget(
			cdp,
			'wget -T 20 -q -O - http://127.0.0.1:' + httpTarget.port + HTTP_PATH,
			HTTP_BODY,
			'wget http body ' + HTTP_BODY + ' and returning prompt'
		);
		for (const line of linesOf(freshText(httpResult.value, httpResult.mark))
			.filter((line) => line.includes(HTTP_BODY)).slice(-3)) {
			log('guest wget http: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		if (!httpTarget.state.requests.some((entry) =>
			entry.method === 'GET' && entry.url === HTTP_PATH)) {
			throw new Error('the local HTTP target never saw GET ' + HTTP_PATH +
				': ' + JSON.stringify(httpTarget.state.requests));
		}
		const netAfterHttp = await waitNetStats(
			cdp,
			(net) => Number(net.wsOpened) >= 1 && Number(net.bytesIn) >= 1,
			'after wget http'
		);
		const httpConnect = (netAfterHttp.connects || []).find((entry) =>
			entry && entry.host === '127.0.0.1' && Number(entry.port) === httpTarget.port);
		if (!httpConnect || httpConnect.ok !== true) {
			throw new Error('relay connection record for the HTTP target is not ok: ' +
				JSON.stringify(netAfterHttp.connects));
		}
		log('http target saw: ' + JSON.stringify(httpTarget.state.requests));
		log('net stats: wsOpened=' + netAfterHttp.wsOpened +
			' bytesIn=' + netAfterHttp.bytesIn + ' bytesOut=' + netAfterHttp.bytesOut);
		log('assertion: wget fetched a real HTTP body through the relay');

		/* ---- (b) wget HTTPS: TLS inside the guest ---------------------- */
		const httpsResult = await runWget(
			cdp,
			'wget -T 20 -q -O - https://127.0.0.1:' + httpsTarget.port + HTTPS_PATH,
			HTTPS_BODY,
			'wget https body ' + HTTPS_BODY + ' and returning prompt'
		);
		const httpsFresh = freshText(httpsResult.value, httpsResult.mark);
		for (const line of linesOf(httpsFresh)
			.filter((line) => line.includes(HTTPS_BODY) || TLS_NOTE_RE.test(line))
			.slice(-4)) {
			log('guest wget https: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		if (!findLine(httpsFresh, TLS_NOTE_RE).length) {
			throw new Error('BusyBox did not print the expected internal-TLS note ' +
				'"TLS certificate validation not implemented"; tail:\n' +
				truncate(linesOf(httpsFresh).slice(-20).join('\n'), 2500));
		}
		if (!httpsTarget.state.handshakes.some((entry) => entry.protocol)) {
			throw new Error('the local HTTPS server recorded no completed TLS handshake: ' +
				JSON.stringify(httpsTarget.state.handshakes));
		}
		if (!httpsTarget.state.requests.some((entry) =>
			entry.method === 'GET' && entry.url === HTTPS_PATH && entry.encrypted)) {
			throw new Error('the local HTTPS server never saw an encrypted GET ' + HTTPS_PATH +
				': ' + JSON.stringify(httpsTarget.state.requests));
		}
		const handshake = httpsTarget.state.handshakes.filter((entry) => entry.protocol)[0];
		log('https handshake: ' + JSON.stringify(handshake));
		log('https request: ' + JSON.stringify(
			httpsTarget.state.requests.filter((entry) => entry.url === HTTPS_PATH)[0]));
		log('assertion: wget completed a real TLS handshake in the guest and printed the body');
		log('note: BusyBox internal TLS does not verify certificates (expected: ' +
			'the note was captured above)');

		/* ---- (c) DoH-resolved name: DNS + relay + internal TLS --------- */
		const dnsQueriesBefore = doh.state.queries.length;
		const dnsResult = await runWget(
			cdp,
			'wget -T 20 -q -O - https://' + NS_NAME + ':' + httpsTarget.port + DNS_PATH,
			DNS_BODY,
			'wget https body ' + DNS_BODY + ' for the DoH-resolved name'
		);
		const dnsFresh = freshText(dnsResult.value, dnsResult.mark);
		for (const line of linesOf(dnsFresh)
			.filter((line) => line.includes(DNS_BODY) || TLS_NOTE_RE.test(line))
			.slice(-4)) {
			log('guest wget dns: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		const dnsQueries = doh.state.queries.slice(dnsQueriesBefore);
		log('DoH endpoint saw: ' + JSON.stringify(dnsQueries));
		if (!dnsQueries.some((query) => query.name === NS_NAME && query.type === 'A')) {
			throw new Error('the local DoH endpoint was not queried for an A record of ' +
				NS_NAME + ' (all queries: ' + JSON.stringify(doh.state.queries) + ')');
		}
		const foreignQueries = dnsQueries.filter((query) => query.name !== NS_NAME);
		if (foreignQueries.length) {
			throw new Error('the local DoH endpoint was queried for names other than ' +
				NS_NAME + ' while resolving it: ' + JSON.stringify(foreignQueries));
		}
		const dnsRequest = httpsTarget.state.requests.find((entry) => entry.url === DNS_PATH);
		if (!dnsRequest || dnsRequest.servername !== NS_NAME) {
			throw new Error('the HTTPS server did not receive SNI ' + NS_NAME + ' for ' +
				DNS_PATH + ': ' + JSON.stringify(httpsTarget.state.requests));
		}
		if (!dnsRequest.encrypted) {
			throw new Error('the hostname request for ' + DNS_PATH +
				' did not arrive over TLS: ' + JSON.stringify(dnsRequest));
		}
		if (!findLine(dnsFresh, new RegExp(DNS_BODY)).length) {
			throw new Error('the guest did not print the body ' + DNS_BODY +
				' for the DoH-resolved name; tail:\n' +
				truncate(linesOf(dnsFresh).slice(-20).join('\n'), 2500));
		}
		if (!findLine(dnsFresh, TLS_NOTE_RE).length) {
			throw new Error('BusyBox did not print the internal-TLS note for the ' +
				'DoH-resolved name; tail:\n' +
				truncate(linesOf(dnsFresh).slice(-20).join('\n'), 2500));
		}
		log('https request: ' + JSON.stringify(dnsRequest));
		log('assertion: getaddrinfo -> musl resolver -> UDP:53 -> DoH -> relay TCP -> ' +
			'SNI ' + NS_NAME + ' -> internal TLS in the guest');

		/* ---- (c2) curl front end: real /bin/wget, real HTTPS body ------ */
		//
		// /usr/bin/curl is a generated POSIX-sh front end (not libcurl).  The
		// interactive ash gets it from the real script (or the /etc/profile
		// function on hosts that cannot exec a shebang); either way the body
		// must come from the same relay + internal TLS path as wget.
		const curlResult = await runWget(
			cdp,
			'curl -sS https://' + NS_NAME + ':' + httpsTarget.port + CURL_PATH,
			CURL_BODY,
			'curl https body ' + CURL_BODY + ' and returning prompt'
		);
		const curlFresh = freshText(curlResult.value, curlResult.mark);
		for (const line of linesOf(curlFresh)
			.filter((line) => line.includes(CURL_BODY) || TLS_NOTE_RE.test(line))
			.slice(-4)) {
			log('guest curl: ' + JSON.stringify(stripPromptPrefix(line)));
		}
		const curlRequest = httpsTarget.state.requests.find((entry) =>
			entry.method === 'GET' && entry.url === CURL_PATH);
		if (!curlRequest) {
			throw new Error('the local HTTPS server never saw the curl GET ' + CURL_PATH +
				': ' + JSON.stringify(httpsTarget.state.requests));
		}
		if (!curlRequest.encrypted || curlRequest.servername !== NS_NAME) {
			throw new Error('the curl request did not arrive over TLS with SNI ' + NS_NAME +
				': ' + JSON.stringify(curlRequest));
		}
		if (!findLine(curlFresh, new RegExp(CURL_BODY)).length) {
			throw new Error('curl did not print the real body ' + CURL_BODY +
				'; tail:\n' + truncate(linesOf(curlFresh).slice(-20).join('\n'), 2500));
		}
		if (!findLine(curlFresh, TLS_NOTE_RE).length) {
			throw new Error('curl did not surface the BusyBox internal-TLS note with -sS; ' +
				'tail:\n' + truncate(linesOf(curlFresh).slice(-20).join('\n'), 2500));
		}
		if (/unsupported option|not found|No such file/i.test(curlFresh)) {
			throw new Error('curl is not usable in the guest shell: ' +
				truncate(linesOf(curlFresh).slice(-20).join('\n'), 2500));
		}
		log('curl request: ' + JSON.stringify(curlRequest));
		log('assertion: curl -sS fetched the real HTTPS body through /bin/wget ' +
			'(not libcurl) and printed the internal-TLS boundary');

		/* ---- (d) refused relay: visible failure, no hang --------------- */
		const deadPort = await closedPort();
		const badPageUrl = site.url +
			'?relay=' + encodeURIComponent('ws://127.0.0.1:' + deadPort) + '&doh=';
		await cdp.send('Page.navigate', { url: 'about:blank' });
		const badPrompt = await waitPrompt(cdp, badPageUrl, 'refused-relay page');
		const beforeFail = await probe(cdp);
		const failMark = Number(beforeFail && beforeFail.textLen) || 0;
		const failCommand = 'wget -T 10 -q -O - http://127.0.0.1:' + httpTarget.port + HTTP_PATH + '\r';
		const startedFail = Date.now();
		await typeWithCdp(cdp, failCommand);
		log('typed: ' + JSON.stringify(failCommand.trim()));
		const failProbe = await waitFor(
			cdp,
			({ screen, text }) => {
				const rows = linesOf(screen);
				const errorRow = rows.findIndex((line) =>
					/can't connect to remote host|Connection refused|Invalid argument|Network is unreachable/.test(line));
				if (errorRow >= 0 && rows.slice(errorRow + 1).some((line) => isPromptRow(line))) {
					return true;
				}
				const freshPrompt = linesOf(freshText({ text, textLen: text.length }, failMark))
					.some((line) => isPromptRow(line));
				return errorRow >= 0 && freshPrompt;
			},
			COMMAND_TIMEOUT_MS,
			'visible wget connect error and returning prompt without a relay'
		);
		const failLines = linesOf(failProbe.screen)
			.filter((line) => /can't connect|refused|Invalid argument|unreachable/i.test(line));
		if (!failLines.length) {
			throw new Error('no visible wget connect error for the refused relay; tail:\n' +
				truncate(linesOf(failProbe.screen).slice(-20).join('\n'), 2500));
		}
		log('guest error: ' + JSON.stringify(stripPromptPrefix(failLines.slice(-1)[0])));
		log('assertion: refused relay produced a visible wget error in ' +
			(Date.now() - startedFail) + 'ms and the prompt returned (no hang)');

		clearTimeout(watchdog);
		console.log('PASS: wasm-alpine browser wget+curl http+https+dns');
	} catch (error) {
		const lastProbe = cdp ? await probe(cdp).catch(() => null) : null;
		await dumpDiagnostics(lastProbe);
		throw error;
	} finally {
		await cleanup();
	}
}

main().catch((error) => {
	console.error('[check-wget] FAIL: ' + ((error && error.stack) || error));
	process.exit(1);
});
