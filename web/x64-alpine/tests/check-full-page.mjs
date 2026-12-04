#!/usr/bin/env node
/*
 * check-full-page.mjs — headless Chromium acceptance for the alternate
 * /c6os/full/ page: the full-feature wasm32 Alpine BusyBox shell built from
 * web/alpine (48 BusyBox applets, image/, apk, curl wrapper, net bridge).
 *
 * Proves, in a real browser and against the exact files staged by
 * `node tools/wasm-browser/build-x64-alpine.mjs`:
 *   - /c6os/full/ boots its DedicatedWorker under GitHub Pages semantics
 *     (no server COOP/COEP headers; isolation comes from coi-serviceworker.js);
 *   - `window.__ALPINE.status().worker === true`;
 *   - `crossOriginIsolated === true` and SharedArrayBuffer is available;
 *   - the guest transcript contains the real BusyBox v1.38.0 banner;
 *   - typing `echo FULL-PAGE-OK` at the shell prompt makes the guest emit
 *     FULL-PAGE-OK.
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/full/ full-feature wasm32 Alpine BusyBox shell
 */
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const DIST = process.env.C6OS_DIST
	? path.resolve(process.env.C6OS_DIST)
	: path.join(REPO, 'web', 'dist');
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 120000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-full]', ...a);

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
						resolve: (v) => { clearTimeout(timer); res(v); },
						reject: (e) => { clearTimeout(timer); rej(e); },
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
		ws.addEventListener('open', () => { opened = true; resolve(api); });
		ws.addEventListener('error', () => { if (!opened) reject(new Error('DevTools websocket error')); });
		ws.addEventListener('close', () => {
			closed = true;
			for (const p of pending.values()) p.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg.id) {
				const p = pending.get(msg.id);
				if (p) {
					pending.delete(msg.id);
					if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
					else p.resolve(msg.result);
				}
			} else if (msg.method) {
				for (const fn of listeners.get(msg.method) || []) {
					try { fn(msg.params || {}); } catch { /* ignore */ }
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
	throw new Error('chromium did not write DevToolsActivePort');
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (res.ok) {
				const list = await res.json();
				const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* retry */ }
		await sleep(100);
	}
	throw new Error('no page target');
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: false, userGesture: false,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: ' +
			(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch { /* execution context may be replaced by the COI reload */ }
		await sleep(120);
	}
	throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last).slice(0, 800)}`);
}

const KEY_CODES = {
	' ': { code: 'Space', vk: 32 },
	'/': { code: 'Slash', vk: 191 },
	'-': { code: 'Minus', vk: 189 },
	'.': { code: 'Period', vk: 190 },
};

function keyParams(ch) {
	if (ch === '\r') {
		return { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
			unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
	}
	const special = KEY_CODES[ch];
	if (special) {
		return { type: 'keyDown', key: ch, code: special.code, text: ch,
			unmodifiedText: ch, windowsVirtualKeyCode: special.vk, nativeVirtualKeyCode: special.vk };
	}
	const upper = ch.toUpperCase();
	return { type: 'keyDown', key: ch, code: 'Key' + upper, text: ch,
		unmodifiedText: ch, windowsVirtualKeyCode: upper.charCodeAt(0),
		nativeVirtualKeyCode: upper.charCodeAt(0) };
}

function keyUpParams(ch) {
	if (ch === '\r') {
		return { type: 'keyUp', key: 'Enter', code: 'Enter',
			windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
	}
	const special = KEY_CODES[ch];
	if (special) {
		return { type: 'keyUp', key: ch, code: special.code,
			windowsVirtualKeyCode: special.vk, nativeVirtualKeyCode: special.vk };
	}
	const upper = ch.toUpperCase();
	return { type: 'keyUp', key: ch, code: 'Key' + upper,
		windowsVirtualKeyCode: upper.charCodeAt(0), nativeVirtualKeyCode: upper.charCodeAt(0) };
}

async function typeText(cdp, text) {
	for (const ch of String(text)) {
		await cdp.send('Input.dispatchKeyEvent', keyParams(ch));
		await cdp.send('Input.dispatchKeyEvent', keyUpParams(ch));
		await sleep(25);
	}
}

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

async function main() {
	let server = null;
	let child = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const pageErrors = [];
	const failures = [];
	const cleanup = async () => {
		if (cdp) cdp.close();
		if (child) {
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			if (child.exitCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 2000);
					child.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		if (server) { try { await server.close(); } catch { /* ignore */ } }
		if (profileDir) { try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch { /* ignore */ } }
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM);
		});
		server = await startPagesServer({ port: 0, root: DIST, prefix: '/c6os', quiet: false });
		const pageUrl = new URL('full/', server.url).href;
		log('server: ' + server.url + ' -> ' + DIST);
		log('navigated ' + pageUrl + ' (full-feature wasm32 Alpine page)');

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-full-page-chromium-'));
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync', '--disable-extensions',
			'--mute-audio', '--no-proxy-server', '--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
			'--window-size=1400,900', '--remote-allow-origins=*',
			'--remote-debugging-port=0', '--user-data-dir=' + profileDir,
			'about:blank',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stderr.on('data', (buf) => {
			const line = String(buf).trim();
			if (line) consoleLines.push('[chromium] ' + line.slice(0, 500));
		});
		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map((a) => a.value !== undefined ? a.value : a.description || a.type).join(' ');
			consoleLines.push(line);
			console.log('[page] ' + line.slice(0, 900));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] ' + (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
			console.error('[page] ' + line.slice(0, 2000));
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });

		/* First load registers coi-serviceworker and reloads; wait for the
		 * controlled document before touching __ALPINE. */
		const status = await waitFor(cdp,
			'(() => { try { return window.__ALPINE ? window.__ALPINE.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.worker === true && s.crossOriginIsolated === true &&
				(s.promptSeen === true || s.stage === 'shell-starting'),
			TIMEOUT_MS, 'cross-origin isolated full-page worker + shell');
		log('status: worker=' + status.worker +
			' crossOriginIsolated=' + status.crossOriginIsolated +
			' sabAvailable=' + status.sabAvailable +
			' stage=' + status.stage +
			' state=' + status.state +
			' applets=' + ((status.imageMeta && status.imageMeta.busybox &&
				status.imageMeta.busybox.applets && status.imageMeta.busybox.applets.length) || '?'));
		await waitFor(cdp, 'window.__ALPINE ? window.__ALPINE.termText() : ""',
			(t) => /BusyBox v1\.38\.0/.test(String(t || '')),
			TIMEOUT_MS, 'BusyBox v1.38.0 banner');
		const banner = await evalInPage(cdp, 'window.__ALPINE.termText()');
		log('guest banner: ' + stripAnsi(banner).trim().split('\n').filter(Boolean)[0]);

		const startLen = String(await evalInPage(cdp, 'window.__ALPINE.termText()')).length;
		await evalInPage(cdp, 'window.__ALPINE.focus()');
		await typeText(cdp, 'echo FULL-PAGE-OK\r');
		const echoText = await waitFor(cdp, `window.__ALPINE.termText().slice(${startLen})`,
			(t) => /FULL-PAGE-OK/.test(String(t || '')),
			30000, 'guest echo FULL-PAGE-OK');
		log('guest echo visible: ' + JSON.stringify(stripAnsi(echoText).trim().slice(-200)));

		const transcript = await evalInPage(cdp, 'window.__ALPINE.termText()');
		const screen = await evalInPage(cdp, 'window.__ALPINE.screenText()');
		const localEcho = await evalInPage(cdp, 'window.__ALPINE.localEchoText()');
		log('screen bytes=' + String(screen || '').length +
			' localEcho=' + JSON.stringify(String(localEcho || '').slice(-160)));
		const sw = await evalInPage(cdp,
			'(() => ({ controller: navigator.serviceWorker && navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null, coi: window.__B0_COI__ || null }))()');
		log('coi-serviceworker: ' + JSON.stringify(sw));

		if (!(status.worker === true)) failures.push('window.__ALPINE.status().worker is not true');
		if (!(status.crossOriginIsolated === true)) failures.push('crossOriginIsolated is false');
		if (!(status.sabAvailable === true)) failures.push('SharedArrayBuffer unavailable');
		if (!/BusyBox v1\.38\.0/.test(String(transcript || ''))) {
			failures.push('guest transcript is missing "BusyBox v1.38.0"');
		}
		if (!/FULL-PAGE-OK/.test(String(transcript || ''))) {
			failures.push('guest transcript is missing FULL-PAGE-OK');
		}
		if (!/echo FULL-PAGE-OK/.test(String(screen || '') + '\n' + String(localEcho || ''))) {
			failures.push('typed command did not render in the terminal screen');
		}
		if (!sw || !sw.controller || !/\/c6os\/full\/coi-serviceworker\.js$/.test(sw.controller)) {
			failures.push('coi-serviceworker is not controlling /c6os/full/: ' + JSON.stringify(sw));
		}
		if (pageErrors.length) failures.push('page exceptions: ' + pageErrors.join(' | '));

		if (failures.length) throw new Error(failures.join('; '));

		console.log('--- captured transcript (guest bytes) ---');
		console.log(stripAnsi(transcript).trim());
		console.log('--- status ---');
		console.log(JSON.stringify({
			worker: status.worker,
			crossOriginIsolated: status.crossOriginIsolated,
			sabAvailable: status.sabAvailable,
			stage: status.stage,
			state: status.state,
			applets: status.imageMeta && status.imageMeta.busybox
				? status.imageMeta.busybox.applets.length : null,
			imageEntries: status.imageMeta ? status.imageMeta.entries : null,
			netRelay: status.netConfig ? status.netConfig.relayUrl : null,
		}, null, 2));

		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR, 'check-full-page.log'), [
			`dist=${DIST}`,
			`url=${pageUrl}`,
			`worker=${status.worker}`,
			`crossOriginIsolated=${status.crossOriginIsolated}`,
			`sabAvailable=${status.sabAvailable}`,
			`applets=${status.imageMeta && status.imageMeta.busybox
				? status.imageMeta.busybox.applets.length : '?'}`,
			'--- transcript ---',
			stripAnsi(transcript),
			'PASS: chromium /c6os/full/ full-feature wasm32 Alpine BusyBox shell',
		].join('\n') + '\n');
		console.log('PASS: chromium /c6os/full/ full-feature wasm32 Alpine BusyBox shell');
	} catch (err) {
		console.error('FAIL: chromium /c6os/full/ full-feature wasm32 Alpine BusyBox shell: ' +
			(err && err.stack ? err.stack : err));
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR, 'check-full-page.log'),
				'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n' +
				consoleLines.slice(-60).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();
