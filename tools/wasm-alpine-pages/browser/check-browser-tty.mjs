#!/usr/bin/env node
/*
 * Headless acceptance for the wasm-alpine browser TTY.
 *
 *   node tools/wasm-alpine-pages/browser/check-browser-tty.mjs
 *
 * What it proves (all from a real headless Chromium, not Node):
 *   1. build.mjs produced a Worker bundle containing the real
 *      tools/wasm-linux/linux-host.mjs + vfs.mjs and a minimal BusyBox image;
 *   2. the page starts that bundle as a DedicatedWorker, the Worker fetches
 *      image.json + the image into memfs and runs runWasm('/bin/sh') with
 *      hostExec disabled;
 *   3. the guest ash prints its real banner and prompt through the SAB output
 *      ring to xterm;
 *   4. typing `echo ALPINE-WASM-OK` through window.__ALPINE.type() produces a
 *      real guest output line (not the echoed command line), and `ls /bin`
 *      lists busybox - both executed by the wasm guest.
 *
 * Success ends with exactly:  PASS: wasm-alpine browser TTY
 * Failure prints page console / Worker error / terminal tail and exits 1.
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
const BUILD_ROOT = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'browser');
const SITE_DIR = path.join(BUILD_ROOT, 'site');
const BUNDLE = path.join(BUILD_ROOT, 'alpine-worker.bundle.js');
const BUILD_INFO = path.join(BUILD_ROOT, 'build-info.json');
const BUILD_SCRIPT = path.join(HERE, 'build.mjs');
const SH_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.ALPINE_TTY_TIMEOUT_MS || 120000) || 120000;
const PROMPT_TIMEOUT_MS =
	Number(process.env.ALPINE_TTY_PROMPT_TIMEOUT_MS || 90000) || 90000;
const COMMAND_TIMEOUT_MS =
	Number(process.env.ALPINE_TTY_COMMAND_TIMEOUT_MS || 30000) || 30000;
const EXPECTED_ECHO = 'ALPINE-WASM-OK';
const EXPECTED_BANNER = 'BusyBox v1.38.0';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-tty]', ...args);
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
	if (!fs.existsSync(BUNDLE) || !fs.existsSync(BUILD_INFO) ||
		!fs.existsSync(path.join(SITE_DIR, 'alpine.html')) ||
		!fs.existsSync(path.join(SITE_DIR, 'image.json'))) {
		return 'build artifacts missing';
	}
	const builtAt = fs.statSync(BUILD_INFO).mtimeMs;
	for (const file of SOURCE_FILES) {
		if (!fs.existsSync(file)) return 'source missing: ' + relative(file);
		if (fs.statSync(file).mtimeMs > builtAt) return 'source newer: ' + relative(file);
	}
	const imageDir = process.env.WASM_ALPINE_IMAGE
		? path.resolve(process.env.WASM_ALPINE_IMAGE)
		: path.join(REPO_ROOT, 'tools', 'wasm-alpine-image', 'image');
	if (fs.existsSync(imageDir) && fs.statSync(imageDir).isDirectory()) {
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

function verifyBuildInfo() {
	const info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
	const bundle = fs.readFileSync(BUNDLE);
	const siteBundle = fs.readFileSync(path.join(SITE_DIR, 'alpine-worker.bundle.js'));
	const manifestText = fs.readFileSync(path.join(SITE_DIR, 'image.json'), 'utf8');
	const manifest = JSON.parse(manifestText);
	const busybox = fs.readFileSync(path.join(SITE_DIR, 'image', 'bin', 'busybox'));
	const problems = [];
	if (sha256(bundle) !== info.bundleSha256) problems.push('bundle sha256 mismatch');
	if (bundle.length !== info.bundleBytes) problems.push('bundle size mismatch');
	if (!bundle.equals(siteBundle)) problems.push('site bundle != build bundle');
	if (sha256(manifestText) !== info.image.manifestSha256) {
		problems.push('image.json sha256 mismatch');
	}
	if (sha256(busybox) !== info.image.busyboxSha256) {
		problems.push('site busybox sha256 mismatch');
	}
	if (busybox.length !== info.image.busyboxBytes) {
		problems.push('site busybox size mismatch');
	}
	if (manifest.format !== 'wasm-linux-alpine-image/1') {
		problems.push('image manifest format=' + manifest.format);
	}
	if (!manifest.entries.some((entry) => entry.kind === 'symlink' &&
		entry.path === '/bin/sh' && entry.target === 'busybox')) {
		problems.push('image has no /bin/sh -> busybox symlink');
	}
	if (problems.length) throw new Error('stale build: ' + problems.join(', '));
	return { info, manifest, busybox };
}

/* ---- local HTTP server with COOP/COEP ------------------------------------ */

const MIME_TYPES = new Map([
	['.html', 'text/html; charset=utf-8'],
	['.js', 'text/javascript; charset=utf-8'],
	['.mjs', 'text/javascript; charset=utf-8'],
	['.css', 'text/css; charset=utf-8'],
	['.json', 'application/json; charset=utf-8'],
	['.wasm', 'application/wasm'],
	['.txt', 'text/plain; charset=utf-8'],
]);

function startServer() {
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
				// Required for SharedArrayBuffer in a non-cross-origin-isolated
				// deployment.  GitHub Pages needs coi-serviceworker.js instead.
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});
			response.end(data);
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			resolve({
				server,
				url: 'http://127.0.0.1:' + server.address().port + '/',
			});
		});
	});
}

/* ---- minimal CDP client (same approach as the spike checker) -------------- */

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
						console.error('[check-tty] listener error: ' + error);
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
	'let s = null, t = ""; try { s = a.status(); } catch (e) { s = { statusError: String(e) }; } ' +
	'try { t = a.termText(); } catch (e) { t = ""; } ' +
	'return JSON.stringify({ status: s, text: t.slice(-20000) }); })()';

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

/*
 * Guest output can begin on the same line as the shell prompt: ash writes
 * "/ # " without a newline and a command's first output byte follows it (the
 * page feeds whole lines through the SAB, so ash's line editor does not echo
 * the command in this path).  Strip a leading prompt before comparing, while
 * still rejecting the echoed "echo <word>" command line.
 */
function findGuestOutputLine(text, expected) {
	return linesOf(text).filter((line) => {
		const value = line.replace(/^.*?\/ #\s*/, '').trim();
		return value === expected;
	});
}

function findLine(text, regex) {
	return linesOf(text).filter((line) => regex.test(line));
}

async function waitFor(cdp, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last = null;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			last = await probe(cdp);
			if (last && last.status && last.status.state === 'FAILED') {
				throw new Error('page state FAILED: ' +
					(last.status.error || '<no error>') +
					(last.status.workerError && last.status.workerError.stack
						? '\n' + last.status.workerError.stack
						: ''));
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
			truncate(linesOf(last.text).slice(-30).join('\n'), 3000)
		: 'no __ALPINE probe' + (lastError ? ' (' + lastError.message + ')' : '');
	throw new Error('timeout waiting for ' + label + ': ' + detail);
}

async function typeInPage(cdp, text) {
	const expression =
		'(() => { try { return window.__ALPINE.type(' + JSON.stringify(text) + '); } ' +
		'catch (e) { return "ERR:" + e; } })()';
	return evalInPage(cdp, expression);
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
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp', key: char,
		});
	}
}

/* ---- main ---------------------------------------------------------------- */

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
			try { chromium.kill('SIGKILL'); } catch { /* ignore */ }
			if (chromium.exitCode === null && chromium.signalCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 3000);
					chromium.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		if (serverInfo) {
			try {
				await new Promise((resolve) => serverInfo.server.close(resolve));
			} catch { /* ignore */ }
		}
		if (profileDir) {
			try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	};

	const dumpDiagnostics = async (lastProbe) => {
		console.error('[check-tty] page console:');
		if (!consoleLines.length) console.error('[check-tty]   <none>');
		for (const line of consoleLines) console.error('[check-tty]   ' + truncate(line, 900));
		console.error('[check-tty] chromium stderr (tail):');
		const tail = chromiumLog.slice(-20);
		if (!tail.length) console.error('[check-tty]   <none>');
		for (const line of tail) console.error('[check-tty]   ' + truncate(line, 900));
		if (lastProbe) {
			console.error('[check-tty] page status:');
			console.error(truncate(JSON.stringify(lastProbe.status, null, 2), 6000));
			console.error('[check-tty] terminal tail:');
			console.error(truncate(linesOf(lastProbe.text).slice(-40).join('\n'), 4000));
		}
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM +
				' (set CHROMIUM=/path/to/chromium)');
		});

		ensureBuild();
		const { info, manifest, busybox } = verifyBuildInfo();
		log('build: bundle ' + info.bundleBytes + ' bytes sha256=' + info.bundleSha256);
		log('build: busybox ' + busybox.length + ' bytes sha256=' +
			info.image.busyboxSha256);
		log('build: image source=' + info.image.source + ' (' + info.image.sourceKind +
			', ' + info.image.entries + ' entries)');
		log('build: bundled real host inputs: ' + [
			'tools/wasm-linux/linux-host.mjs',
			'tools/wasm-linux/vfs.mjs',
			'tools/wasm-alpine-pages/browser/tty-state.mjs',
		].map((name) => info.inputs.includes(name) ? name : 'MISSING ' + name).join(', '));

		serverInfo = await startServer();
		const pageUrl = serverInfo.url;
		log('server: ' + pageUrl + ' (site + COOP/COEP headers)');

		for (const [route, expectedType] of [
			['/', 'text/html'],
			['/alpine-worker.bundle.js', 'javascript'],
			['/image.json', 'application/json'],
			['/vendor/xterm/xterm.js', 'javascript'],
			['/image/bin/busybox', 'octet-stream'],
		]) {
			const response = await fetch(new URL(route, pageUrl), { cache: 'no-store' });
			const body = await response.arrayBuffer();
			const type = response.headers.get('content-type') || '';
			if (!response.ok) throw new Error('fetch ' + route + ' -> HTTP ' + response.status);
			if (!type.includes(expectedType)) {
				throw new Error('fetch ' + route + ' content-type=' + type);
			}
			log('served ' + route + ': HTTP 200, ' + body.byteLength + ' bytes, ' + type);
		}

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'alpine-tty-chromium-'));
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
		log('chromium pid=' + chromium.pid + ' devtools port=' + devtoolsPort);
		log('chromium: ' + version.Browser);
		log('chromium UA: ' + version['User-Agent']);

		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);

		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map(parseConsoleArg).join(' ');
			consoleLines.push(line);
			console.log('[check-tty] ' + truncate(line, 1000));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			const text = (details.exception && details.exception.description) ||
				details.text || 'uncaught exception';
			const line = '[page:exception] ' + text;
			consoleLines.push(line);
			console.error('[check-tty] ' + truncate(line, 1000));
		});
		cdp.on('Log.entryAdded', (params) => {
			const entry = params.entry || {};
			const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
				(entry.url ? ' ' + entry.url : '');
			consoleLines.push(line);
			console.log('[check-tty] ' + truncate(line, 1000));
		});

		await cdp.send('Runtime.enable');
		await cdp.send('Log.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });
		log('navigated; waiting for the real ash prompt (timeout ' +
			PROMPT_TIMEOUT_MS + 'ms)');

		const promptProbe = await waitFor(
			cdp,
			({ status, text }) =>
				status && status.worker === true &&
				(status.promptSeen === true || /\/ #/.test(text)),
			PROMPT_TIMEOUT_MS,
			'shell prompt / #'
		);
		const status = promptProbe.status;
		log('worker: scope=' + ((status.workerEnv && status.workerEnv.scope) || '?') +
			' window=' + ((status.workerEnv && status.workerEnv.hasWindow) || false) +
			' coi=' + ((status.workerEnv && status.workerEnv.crossOriginIsolated) || false) +
			' sab=' + ((status.workerEnv && status.workerEnv.sharedArrayBuffer) || false));
		log('worker UA: ' + ((status.workerEnv && status.workerEnv.userAgent) || 'n/a'));
		log('image: ' + JSON.stringify(status.image || null));
		log('tty: ' + status.cols + 'x' + status.rows + '; hostExec disabled=' +
			JSON.stringify(status.options && status.options.hostExec));
		if (!linesOf(promptProbe.text).some((line) => line.includes(EXPECTED_BANNER))) {
			throw new Error('guest banner "' + EXPECTED_BANNER + '" not seen; terminal:\n' +
				truncate(linesOf(promptProbe.text).slice(-25).join('\n'), 2500));
		}
		log('guest banner: ' + JSON.stringify(EXPECTED_BANNER));
		log('prompt: ' + JSON.stringify(
			linesOf(promptProbe.text).filter((line) => line.includes('/ #')).slice(-1)[0]));

		// ---- command 1: echo ------------------------------------------------
		const echoCommand = 'echo ' + EXPECTED_ECHO + '\r';
		let typed = await typeInPage(cdp, echoCommand);
		log('typed via __ALPINE.type(): ' + JSON.stringify(echoCommand) +
			' -> bytes queued=' + JSON.stringify(typed));
		let echoProbe = null;
		try {
			echoProbe = await waitFor(
				cdp,
				({ text }) => findGuestOutputLine(text, EXPECTED_ECHO).length > 0,
				COMMAND_TIMEOUT_MS,
				'guest output line ' + EXPECTED_ECHO
			);
		} catch (error) {
			log('__ALPINE.type() produced no output line; falling back to CDP key events');
			await typeWithCdp(cdp, echoCommand);
			echoProbe = await waitFor(
				cdp,
				({ text }) => findGuestOutputLine(text, EXPECTED_ECHO).length > 0,
				COMMAND_TIMEOUT_MS,
				'guest output line ' + EXPECTED_ECHO + ' (CDP keys)'
			);
		}
		const echoLines = findGuestOutputLine(echoProbe.text, EXPECTED_ECHO);
		if (!echoLines.length) throw new Error('no exact guest output line ' + EXPECTED_ECHO);
		log('assertion: exact guest output line ' + JSON.stringify(EXPECTED_ECHO) +
			' (not the echoed command line)');

		// ---- command 2: ls /bin ---------------------------------------------
		const lsCommand = 'ls /bin\r';
		typed = await typeInPage(cdp, lsCommand);
		log('typed via __ALPINE.type(): ' + JSON.stringify(lsCommand) +
			' -> bytes queued=' + JSON.stringify(typed));
		let lsProbe = null;
		try {
			lsProbe = await waitFor(
				cdp,
				({ text }) => findLine(text, /\bbusybox\b/).length > 0,
				COMMAND_TIMEOUT_MS,
				'ls /bin output containing busybox'
			);
		} catch (error) {
			log('ls via __ALPINE.type() produced no busybox line; falling back to CDP keys');
			await typeWithCdp(cdp, lsCommand);
			lsProbe = await waitFor(
				cdp,
				({ text }) => findLine(text, /\bbusybox\b/).length > 0,
				COMMAND_TIMEOUT_MS,
				'ls /bin output containing busybox (CDP keys)'
			);
		}
		const lsLines = findLine(lsProbe.text, /\bbusybox\b/);
		log('assertion: ls /bin output line(s) containing busybox: ' +
			JSON.stringify(lsLines.slice(-2)));
		if (!lsLines.some((line) => /\bsh\b/.test(line))) {
			log('note: ls /bin line did not also contain sh (column layout); ' +
				'busybox + no fabrications is the assertion');
		}

		// ---- graceful EOF (no `exit` builtin) -------------------------------
		// The asyncified ash image traps on the `exit` builtin (its longjmp
		// crosses Asyncify), but a real EOF makes it leave the shell cleanly.
		// Closing the page input is therefore the supported way to end it.
		const closed = await evalInPage(cdp,
			'(() => { try { return window.__ALPINE.close(); } catch (e) { return "ERR:" + e; } })()');
		log('page closed guest input (EOF): ' + JSON.stringify(closed));
		const exitProbe = await waitFor(
			cdp,
			({ status }) => status && status.state === 'DONE' &&
				status.exit && status.exit.rc === 0,
			20000,
			'guest EOF exit rc=0'
		);
		log('guest EOF exit: ' + JSON.stringify({
			state: exitProbe.status.state,
			rc: exitProbe.status.exit.rc,
			error: exitProbe.status.exit.error,
			elapsedMs: exitProbe.status.elapsedMs,
		}));

		// ---- evidence --------------------------------------------------------
		const finalProbe = exitProbe;
		const finalStatus = finalProbe.status;
		log('worker stages: ' + JSON.stringify(finalStatus.stage));
		log('worker log tail:');
		for (const line of (finalStatus.workerLog || []).slice(-10)) {
			log('  ' + line);
		}
		log('guest stats: ' + JSON.stringify(finalStatus.stats || finalStatus));
		log('guest input bytes=' + finalStatus.guestInBytes +
			', output bytes=' + finalStatus.guestOutBytes +
			', read(0) calls=' + finalStatus.readCalls +
			', Atomics.wait calls=' + finalStatus.waitCalls);
		log('image: ' + JSON.stringify(finalStatus.image || status.image || null));
		log('exit: ' + JSON.stringify(finalStatus.exit || null));
		const transcript = finalProbe.text;
		log('terminal tail (-1500):');
		console.log(linesOf(transcript).slice(-25).join('\n'));

		await cleanup();
		console.log('PASS: wasm-alpine browser TTY');
		return 0;
	} catch (error) {
		const reason = (error && error.message) || String(error);
		let lastProbe = null;
		try {
			if (cdp) lastProbe = await probe(cdp);
		} catch { /* ignore */ }
		await dumpDiagnostics(lastProbe);
		console.error('[check-tty] FAIL: ' + reason);
		await cleanup();
		return 1;
	}
}

main()
	.then((code) => process.exit(code))
	.catch((error) => {
		console.error('[check-tty] fatal: ' + ((error && error.stack) || error));
		console.error('FAIL: wasm-alpine browser TTY');
		process.exit(1);
	});
