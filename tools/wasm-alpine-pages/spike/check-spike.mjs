#!/usr/bin/env node
/*
 * Headless acceptance for the wasm-alpine-pages browser spike.
 *
 *   node tools/wasm-alpine-pages/spike/check-spike.mjs
 *
 * What it proves:
 *   1. the esbuild Worker bundle contains the real
 *      tools/wasm-linux/linux-host.mjs + vfs.mjs (verified against build info);
 *   2. headless Chromium (real browser, not Node) loads spike.html, starts the
 *      bundle as a DedicatedWorker, the Worker fetches hello.wasm into a memfs
 *      VFS and calls the unmodified runWasm();
 *   3. the guest's write(1, "hello wasm32-linux\n") bytes appear as real guest
 *      stdout in both the Worker message and the page DOM, with rc 0.
 *
 * Success ends with:  PASS: wasm-linux hello in browser
 * Failure prints page console / worker error / Chromium stderr and exits 1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const OUT_DIR = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'spike');
const BUNDLE = path.join(OUT_DIR, 'spike-worker.bundle.js');
const BUILD_INFO = path.join(OUT_DIR, 'spike-build.json');
const HELLO_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'hello.wasm');
const BUILD_SCRIPT = path.join(HERE, 'build-spike.mjs');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.SPIKE_TIMEOUT_MS || 60000) || 60000;
const EXPECTED_STDOUT = 'hello wasm32-linux\n';
const EXPECTED_STATE = 'SPIKE-OK';

const SOURCES = [
	'entry-worker.mjs',
	'fs-shim.mjs',
	'process-shim.mjs',
	'crypto-shim.mjs',
	'child-process-shim.mjs',
	'url-shim.mjs',
	'node-buffer-shim.mjs',
	'events-shim.mjs',
	'stream-shim.mjs',
	'globals-install.mjs',
	'inject-process.mjs',
	'inject-buffer.mjs',
	path.join('..', '..', 'wasm-linux', 'linux-host.mjs'),
	path.join('..', '..', 'wasm-linux', 'vfs.mjs'),
].map((file) => path.resolve(HERE, file));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-spike]', ...args);
const truncate = (text, max) => {
	const value = String(text == null ? '' : text);
	return value.length > max
		? value.slice(0, max) + '\n... <' + (value.length - max) + ' chars>'
		: value;
};

function sha256(buffer) {
	return createHash('sha256').update(buffer).digest('hex');
}

function relative(file) {
	return path.relative(REPO_ROOT, file).split(path.sep).join('/');
}

function needsBuild() {
	if (!fs.existsSync(BUNDLE) || !fs.existsSync(BUILD_INFO)) return 'bundle missing';
	const bundleMtime = fs.statSync(BUNDLE).mtimeMs;
	for (const source of SOURCES) {
		if (!fs.existsSync(source)) return 'source missing: ' + relative(source);
		if (fs.statSync(source).mtimeMs > bundleMtime) {
			return 'source newer than bundle: ' + relative(source);
		}
	}
	return null;
}

function ensureBuild() {
	const reason = needsBuild();
	if (!reason) return;
	log('rebuilding: ' + reason);
	const result = spawnSync(process.execPath, [BUILD_SCRIPT], {
		cwd: REPO_ROOT,
		stdio: 'inherit',
	});
	if (result.status !== 0) {
		throw new Error('build-spike.mjs failed with status ' + result.status);
	}
}

function verifyBuildInfo() {
	const info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
	const bundle = fs.readFileSync(BUNDLE);
	const hello = fs.readFileSync(HELLO_WASM);
	const problems = [];
	if (sha256(bundle) !== info.bundleSha256) problems.push('bundle sha256 mismatch');
	if (bundle.length !== info.bundleBytes) problems.push('bundle size mismatch');
	if (sha256(hello) !== info.helloWasmSha256) problems.push('hello.wasm sha256 mismatch');
	if (hello.length !== info.helloWasmBytes) problems.push('hello.wasm size mismatch');
	if (problems.length) {
		throw new Error('stale build: ' + problems.join(', '));
	}
	return { info, bundle, hello };
}

function startServer() {
	const routes = new Map([
		['/', { file: path.join(HERE, 'spike.html'), type: 'text/html; charset=utf-8' }],
		['/spike.html', { file: path.join(HERE, 'spike.html'), type: 'text/html; charset=utf-8' }],
		['/spike-page.js', { file: path.join(HERE, 'spike-page.js'), type: 'text/javascript; charset=utf-8' }],
		['/spike-worker.bundle.js', { file: BUNDLE, type: 'text/javascript; charset=utf-8' }],
		['/hello.wasm', { file: HELLO_WASM, type: 'application/wasm' }],
	]);
	const server = http.createServer((request, response) => {
		let route = null;
		try {
			route = routes.get(new URL(request.url, 'http://127.0.0.1').pathname) || null;
		} catch {
			route = null;
		}
		if (!route) {
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('not found');
			return;
		}
		fs.readFile(route.file, (err, data) => {
			if (err) {
				response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
				response.end('read error: ' + err.message);
				return;
			}
			response.writeHead(200, {
				'Content-Type': route.type,
				'Content-Length': data.length,
				'Cache-Control': 'no-store',
			});
			response.end(data);
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			resolve({
				server,
				port: address.port,
				url: 'http://127.0.0.1:' + address.port + '/',
			});
		});
	});
}

/* ---- minimal CDP client (same approach as tools/wasm-browser/check-offline.mjs) ---- */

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
						reject: (err) => { clearTimeout(timer); rej(err); },
					});
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() {
				try { ws.close(); } catch (_) { /* ignore */ }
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
			let msg;
			try { msg = JSON.parse(event.data); } catch (_) { return; }
			if (msg.id) {
				const entry = pending.get(msg.id);
				if (entry) {
					pending.delete(msg.id);
					if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
					else entry.resolve(msg.result);
				}
			} else if (msg.method) {
				for (const fn of listeners.get(msg.method) || []) {
					try { fn(msg.params || {}); } catch (err) { console.error('[check-spike] listener error: ' + err); }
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
		} catch (_) { /* not written yet */ }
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
				const page = list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
				if (page) return page;
			}
			lastError = new Error('/json/list -> HTTP ' + response.status);
		} catch (err) {
			lastError = err;
		}
		await sleep(100);
	}
	throw new Error('no page target from DevTools: ' + ((lastError && lastError.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: false,
		userGesture: false,
	});
	if (result && result.exceptionDetails) {
		return { __exception: result.exceptionDetails.text || 'exception' };
	}
	return result && result.result ? result.result.value : undefined;
}

async function main() {
	let serverInfo = null;
	let chromium = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const chromiumLog = [];

	const cleanup = async () => {
		if (cdp) cdp.close();
		if (chromium) {
			try { chromium.kill('SIGKILL'); } catch (_) { /* ignore */ }
			if (chromium.exitCode === null && chromium.signalCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 3000);
					chromium.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		if (serverInfo) {
			try { await new Promise((resolve) => serverInfo.server.close(resolve)); } catch (_) { /* ignore */ }
		}
		if (profileDir) {
			try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
		}
	};

	const dumpDiagnostics = () => {
		console.error('[check-spike] page console:');
		if (!consoleLines.length) console.error('[check-spike]   <none>');
		for (const line of consoleLines) console.error('[check-spike]   ' + truncate(line, 800));
		console.error('[check-spike] chromium stderr (tail):');
		const tail = chromiumLog.slice(-30);
		if (!tail.length) console.error('[check-spike]   <none>');
		for (const line of tail) console.error('[check-spike]   ' + truncate(line, 800));
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error(
				'chromium not executable: ' + CHROMIUM + ' (set CHROMIUM=/path/to/chromium)'
			);
		});
		if (!fs.existsSync(HELLO_WASM)) {
			throw new Error('missing ' + relative(HELLO_WASM));
		}

		ensureBuild();
		const { info, bundle, hello } = verifyBuildInfo();
		log('build: bundle ' + bundle.length + ' bytes sha256=' + info.bundleSha256);
		log('build: hello.wasm ' + hello.length + ' bytes sha256=' + info.helloWasmSha256);
		log('build: bundled real host inputs: ' + [
			'tools/wasm-linux/linux-host.mjs',
			'tools/wasm-linux/vfs.mjs',
		].map((name) => info.inputs.includes(name) ? name : 'MISSING ' + name).join(', '));

		serverInfo = await startServer();
		const pageUrl = serverInfo.url;
		log('server: ' + pageUrl + ' (spike.html + bundle + hello.wasm, no COOP/COEP needed)');

		const probes = [
			['/', 'text/html'],
			['/spike-worker.bundle.js', 'javascript'],
			['/hello.wasm', 'application/wasm'],
		];
		for (const [route, expectedType] of probes) {
			const response = await fetch(new URL(route, pageUrl), { cache: 'no-store' });
			const body = await response.arrayBuffer();
			const type = response.headers.get('content-type') || '';
			if (!response.ok) throw new Error('fetch ' + route + ' -> HTTP ' + response.status);
			if (!type.includes(expectedType)) {
				throw new Error('fetch ' + route + ' content-type=' + type + ' (expected ' + expectedType + ')');
			}
			log('served ' + route + ': HTTP 200, ' + body.byteLength + ' bytes, ' + type);
		}

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'spike-chromium-'));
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
		chromium.once('error', (err) => chromiumLog.push('spawn error: ' + err.message));

		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const version = await (await fetch('http://127.0.0.1:' + devtoolsPort + '/json/version')).json();
		log('chromium pid=' + chromium.pid + ' devtools port=' + devtoolsPort);
		log('chromium: ' + version.Browser);
		log('chromium UA: ' + version['User-Agent']);

		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);

		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map(parseConsoleArg).join(' ');
			consoleLines.push(line);
			console.log('[check-spike] ' + truncate(line, 1000));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			const text = (details.exception && details.exception.description) ||
				details.text || 'uncaught exception';
			const line = '[page:exception] ' + text;
			consoleLines.push(line);
			console.error('[check-spike] ' + truncate(line, 1000));
		});
		cdp.on('Log.entryAdded', (params) => {
			const entry = params.entry || {};
			const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
				(entry.url ? ' ' + entry.url : '');
			consoleLines.push(line);
			console.log('[check-spike] ' + truncate(line, 1000));
		});

		await cdp.send('Runtime.enable');
		await cdp.send('Log.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });
		log('navigated; waiting for Worker SPIKE-OK (timeout ' + TIMEOUT_MS + 'ms)');

		const statusExpr =
			'(() => { try { return window.__SPIKE_STATUS__ ? JSON.stringify(window.__SPIKE_STATUS__) : null; } catch (e) { return null; } })()';
		const deadline = Date.now() + TIMEOUT_MS;
		let status = null;
		let lastPageError = null;
		while (Date.now() < deadline) {
			let raw;
			try {
				raw = await evalInPage(cdp, statusExpr);
			} catch (err) {
				lastPageError = err;
				await sleep(100);
				continue;
			}
			if (raw && typeof raw === 'object' && raw.__exception) {
				lastPageError = new Error(String(raw.__exception));
			} else if (typeof raw === 'string' && raw.length) {
				try {
					status = JSON.parse(raw);
				} catch (_) { /* ignore partial JSON */ }
			}
			if (status && (status.state === EXPECTED_STATE || status.state === 'SPIKE-FAIL')) break;
			await sleep(100);
		}
		if (!status && lastPageError) {
			log('last page evaluation error: ' + lastPageError.message);
		}

		let dom = '';
		try {
			dom = String(await evalInPage(cdp, 'document.body ? document.body.innerText : ""') || '');
		} catch (_) { /* ignore */ }
		let title = '';
		try {
			title = String(await evalInPage(cdp, 'document.title || ""') || '');
		} catch (_) { /* ignore */ }

		if (!status) {
			throw new Error('page never exposed window.__SPIKE_STATUS__ (DOM: ' + truncate(dom, 1000) + ')');
		}

		const env = status.workerEnvironment || {};
		const problems = [];
		if (status.state !== EXPECTED_STATE) {
			problems.push('state=' + status.state + (status.error ? ' error=' + status.error : ''));
		}
		if (status.worker !== true) problems.push('page did not start a Worker');
		if (status.workerUrl !== 'spike-worker.bundle.js') {
			problems.push('workerUrl=' + status.workerUrl);
		}
		if (status.rc !== 0) problems.push('guest rc=' + status.rc);
		if (status.guestStdout !== EXPECTED_STDOUT) {
			problems.push('guest stdout=' + JSON.stringify(status.guestStdout));
		}
		if (status.guestStderr) problems.push('guest stderr=' + JSON.stringify(status.guestStderr));
		if (status.guestDroppedBytes) problems.push('guest output dropped bytes=' + status.guestDroppedBytes);
		if (env.scope !== 'DedicatedWorkerGlobalScope') problems.push('worker scope=' + env.scope);
		if (env.hasWindow !== false) problems.push('worker saw window=' + env.hasWindow);
		if (env.hasRequire !== false) problems.push('worker saw require=' + env.hasRequire);
		if (env.processShim !== 'wasm-alpine-pages') {
			problems.push('worker process shim marker=' + env.processShim);
		}
		if (!/HeadlessChrome|Chromium/i.test(String(env.userAgent || ''))) {
			problems.push('worker UA=' + JSON.stringify(env.userAgent));
		}
		if (!/Chrome\/|Chromium\//i.test(String(version.Browser || ''))) {
			problems.push('browser version=' + version.Browser);
		}
		if (!dom.includes('hello wasm32-linux')) {
			problems.push('DOM has no hello output');
		}
		if (!dom.includes(EXPECTED_STATE)) problems.push('DOM has no ' + EXPECTED_STATE);
		if (title !== EXPECTED_STATE) problems.push('document.title=' + JSON.stringify(title));

		if (problems.length) {
			console.error('[check-spike] status: ' + truncate(JSON.stringify(status), 4000));
			console.error('[check-spike] DOM:\n' + truncate(dom, 3000));
			throw new Error(problems.join('; '));
		}

		log('execution: headless Chromium page -> DedicatedWorker (not Node)');
		log('worker scope: ' + env.scope + ' (window=' + env.hasWindow +
			', require=' + env.hasRequire + ')');
		log('worker UA: ' + env.userAgent);
		log('worker location: ' + env.location);
		log('worker process shim: ' + env.processShim + ' (Node global replaced by esbuild inject)');
		log('wasm in memfs: ' + status.wasmBytes + ' bytes');
		log('guest stdout: ' + JSON.stringify(status.guestStdout));
		log('guest stderr: ' + JSON.stringify(status.guestStderr || ''));
		log('guest rc: ' + status.rc + ' (elapsed ' + status.elapsedMs + 'ms)');
		log('DOM contains: ' + JSON.stringify(EXPECTED_STDOUT));
		log('worker host stdout: ' + JSON.stringify(status.hostStdout || ''));
		log('worker host stderr: ' + JSON.stringify(status.hostStderr || ''));

		await cleanup();
		console.log('PASS: wasm-linux hello in browser');
		return 0;
	} catch (err) {
		const reason = (err && err.message) || String(err);
		dumpDiagnostics();
		console.error('[check-spike] FAIL: ' + reason);
		await cleanup();
		return 1;
	}
}

main()
	.then((code) => process.exit(code))
	.catch((err) => {
		console.error('[check-spike] fatal: ' + ((err && err.stack) || err));
		console.error('FAIL: wasm-linux hello in browser');
		process.exit(1);
	});
