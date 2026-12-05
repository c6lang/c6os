#!/usr/bin/env node
/*
 * check-dns-tcp-live.mjs — the deployed-page symptom, in a real browser.
 *
 * The x64-alpine page could not resolve a name: the nested net Worker's
 * `fetch()` DoH request to https://cloudflare-dns.com/dns-query and
 * https://1.1.1.1/dns-query aborts after ~6-8 s, so the guest resolver got
 * SERVFAIL and `wget` printed `wget: bad address 'example.com'`.  The guest's
 * own TCP connections through the relay work, so net-worker.js now asks the
 * same relay for DNS over TCP (u16be(len) + message on <server>:53) and hands
 * the resolver's reply back to the guest verbatim.
 *
 * This check stages nothing itself; it serves the GitHub-Pages layout that
 * `node tools/wasm-browser/build-x64-alpine.mjs --root web/dist` produced
 * (web/dist is a build artifact, not committed), boots it in headless
 * Chromium with the site's own coi-serviceworker isolation, and then:
 *
 *   A. control: a page-context WebSocket to the page's own relay
 *      (<relay>/connect?host=1.1.1.1&port=53) carries u16be+query and returns
 *      a DNS response with at least one answer — the transport the net worker
 *      uses actually works from this origin;
 *   B. control: the page-context DoH fetch is measured and reported (it is the
 *      path that is broken; it is logged, not asserted, because a browser
 *      build or a network that fixes it must not fail this test);
 *   C. `cat /etc/resolv.conf` shows the virtual resolver 127.0.0.1;
 *   D. `wget -O- http://example.com/` prints the real Example Domain HTML
 *      body and no "bad address" line, well inside the ~10 s goal;
 *   E. `printf 'GET / HTTP/1.0\r\n\r\n' | nc -w 5 1.1.1.1 80` returns a real
 *      HTTP status line through the same relay (no DNS involved).
 *
 * The guest is driven with window.__C6OS.type(), which pushes the same bytes
 * into the SAB input ring that the page's xterm keystrokes produce.
 *
 * Usage:
 *   node tools/wasm-browser/build-x64-alpine.mjs --root web/dist
 *   node web/x64-alpine/tests/check-dns-tcp-live.mjs
 *   CHROMIUM=/path/to/chromium C6OS_DIST=/some/dist node ...
 *
 * Success ends with exactly:
 * PASS: x64-alpine guest DNS over TCP (live Chromium)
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
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000);
const WGET_TIMEOUT_MS = Number(process.env.C6OS_DNS_WGET_TIMEOUT_MS || 90000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-dns-live]', ...a);

let assertions = 0;
function assert(condition, message) {
	if (!condition) throw new Error(message);
	assertions++;
}

/* ---- CDP plumbing (same shape as check-full-page.mjs) -------------------- */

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
					}, 60000);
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

async function evalInPage(cdp, expression, awaitPromise = false) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise, userGesture: false,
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
		} catch { /* execution context is replaced by the COI reload */ }
		await sleep(150);
	}
	throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last).slice(0, 800)}`);
}

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

/* ---- page-context DNS probes -------------------------------------------- */

/*
 * Runs in the page: a raw DNS-over-TCP exchange through the page's own relay,
 * exactly what net-worker.js does (u16be(len) + query, u16be + reply).
 */
const PAGE_WS_DNS_PROBE = `(async () => {
	const base = (window.__C6OS_PAGE && window.__C6OS_PAGE.relayUrl) || '';
	const url = base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\\/+$/, '') +
		'/connect?host=1.1.1.1&port=53';
	const name = 'example.com';
	const labels = [];
	for (const label of name.split('.')) {
		const bytes = new TextEncoder().encode(label);
		labels.push(bytes.length, ...bytes);
	}
	labels.push(0);
	const query = new Uint8Array([0x4c, 0x4c, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0,
		...labels, 0, 1, 0, 1]);
	const framed = new Uint8Array(2 + query.length);
	framed[0] = query.length >> 8;
	framed[1] = query.length & 0xff;
	framed.set(query, 2);
	const started = performance.now();
	return await new Promise((resolve) => {
		let settled = false;
		let ws = null;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			try { if (ws) ws.close(); } catch (_) {}
			resolve({ url, ms: Math.round(performance.now() - started), ...value });
		};
		const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), 9000);
		try { ws = new WebSocket(url); } catch (error) {
			clearTimeout(timer);
			finish({ ok: false, error: 'ctor: ' + error.message });
			return;
		}
		ws.binaryType = 'arraybuffer';
		let buffered = new Uint8Array(0);
		ws.onopen = () => ws.send(framed);
		ws.onerror = () => { clearTimeout(timer); finish({ ok: false, error: 'websocket error' }); };
		ws.onclose = (event) => {
			clearTimeout(timer);
			finish({ ok: false, error: 'closed ' + ((event && event.code) || 0) });
		};
		ws.onmessage = (event) => {
			const chunk = new Uint8Array(event.data);
			const next = new Uint8Array(buffered.length + chunk.length);
			next.set(buffered, 0);
			next.set(chunk, buffered.length);
			buffered = next;
			if (buffered.length < 2) return;
			const length = (buffered[0] << 8) | buffered[1];
			if (buffered.length < 2 + length) return;
			clearTimeout(timer);
			const message = buffered.slice(2, 2 + length);
			finish({
				ok: true,
				bytes: message.length,
				id: (message[0] << 8) | message[1],
				rcode: message[3] & 0x0f,
				answers: (message[6] << 8) | message[7],
			});
		};
	});
})()`;

/* Runs in the page: the DoH request the net Worker used to depend on. */
const PAGE_DOH_PROBE = `(async () => {
	const started = performance.now();
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 9000);
		const res = await fetch('https://cloudflare-dns.com/dns-query?name=example.com&type=A', {
			headers: { accept: 'application/dns-json' },
			signal: controller.signal,
			cache: 'no-store',
		});
		clearTimeout(timer);
		const json = await res.json();
		return {
			ok: true,
			status: res.status,
			ms: Math.round(performance.now() - started),
			answers: Array.isArray(json && json.Answer) ? json.Answer.length : 0,
		};
	} catch (error) {
		return {
			ok: false,
			ms: Math.round(performance.now() - started),
			error: String((error && (error.name + ': ' + error.message)) || error),
		};
	}
})()`;

/* ---- main ---------------------------------------------------------------- */

async function main() {
	let server = null;
	let child = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const pageErrors = [];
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
			throw new Error('chromium not executable: ' + CHROMIUM +
				' (set CHROMIUM=/path/to/chromium)');
		});
		await fsp.access(path.join(DIST, 'web', 'net-worker.bundle.js')).catch(() => {
			throw new Error('web/dist is not staged; run: node tools/wasm-browser/' +
				'build-x64-alpine.mjs --root web/dist');
		});

		server = await startPagesServer({ port: 0, root: DIST, prefix: '/c6os', quiet: true });
		const pageUrl = server.url;
		log('server: ' + server.url + ' -> ' + DIST);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-dns-live-chromium-'));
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
			log('page: ' + line.slice(0, 600));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] ' + (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });
		log('navigated ' + pageUrl + ' (x64 Alpine page, live public relay)');

		/* coi-serviceworker reloads the page once; only the controlled document
		 * is cross-origin isolated. */
		const status = await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.crossOriginIsolated === true && s.worker === true &&
				(s.stage === 'running' || s.state === 'DONE'),
			BOOT_TIMEOUT_MS, 'cross-origin isolated x64 shell running');
		log('status: worker=' + status.worker +
			' crossOriginIsolated=' + status.crossOriginIsolated +
			' stage=' + status.stage + ' state=' + status.state);
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /# /.test(String(t || '')), 60000, 'guest shell prompt');
		await evalInPage(cdp, 'window.__C6OS.focus()');

		/* ---- A. the relay DNS-over-TCP transport, from this page -------- */
		const wsProbe = await evalInPage(cdp, PAGE_WS_DNS_PROBE, true);
		log('page WebSocket DNS-over-TCP: ' + JSON.stringify(wsProbe));
		assert(wsProbe && wsProbe.ok === true,
			'the relay must carry DNS over TCP from this page: ' + JSON.stringify(wsProbe));
		assert(wsProbe.answers >= 1 && wsProbe.rcode === 0,
			'the DNS reply must carry answers: ' + JSON.stringify(wsProbe));

		/* ---- B. the DoH path this change no longer depends on ----------- */
		const dohProbe = await evalInPage(cdp, PAGE_DOH_PROBE, true);
		log('page DoH fetch control: ' + JSON.stringify(dohProbe));

		/* ---- C..E. drive the guest -------------------------------------- */
		const mark = async () => String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		const typeCommand = async (text) => {
			await evalInPage(cdp, 'window.__C6OS.type(' + JSON.stringify(text) + ')');
		};
		const fresh = async (from) =>
			stripAnsi(await evalInPage(cdp, `window.__C6OS.termText().slice(${from})`));

		let from = await mark();
		await typeCommand('cat /etc/resolv.conf\r');
		const resolv = await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
			(t) => /nameserver/.test(String(t || '')), 30000, 'guest /etc/resolv.conf');
		log('guest resolv.conf: ' + JSON.stringify(
			stripAnsi(resolv).split('\n').map((line) => line.trim()).filter(Boolean).slice(-2)));
		assert(/nameserver 127\.0\.0\.1/.test(stripAnsi(resolv)),
			'the guest resolver must be the virtual 127.0.0.1:53: ' +
			JSON.stringify(stripAnsi(resolv).slice(-200)));

		/* D. the actual symptom: wget must resolve, then fetch over the relay. */
		from = await mark();
		const wgetStarted = Date.now();
		await typeCommand('wget -O- http://example.com/\r');
		const wgetText = await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
			(t) => /example domain/i.test(String(t || '')) ||
				/bad address|can't connect|Connection refused/.test(String(t || '')),
			WGET_TIMEOUT_MS, 'guest wget http://example.com/');
		const wgetMs = Date.now() - wgetStarted;
		const wgetPlain = stripAnsi(wgetText);
		if (/bad address/i.test(wgetPlain)) {
			throw new Error('guest still cannot resolve: ' +
				JSON.stringify(wgetPlain.slice(-400)));
		}
		assert(/example domain/i.test(wgetPlain),
			'wget must print the real Example Domain body, got: ' +
			JSON.stringify(wgetPlain.slice(-400)));
		log('guest wget: resolved + fetched in ' + wgetMs + ' ms');
		const htmlLine = wgetPlain.split('\n')
			.map((line) => line.trim())
			.find((line) => /<title>|Example Domain/.test(line));
		log('guest wget body: ' + JSON.stringify(htmlLine));

		/* E. a plain relay TCP control with no DNS in the path at all. */
		from = await mark();
		await typeCommand("printf 'GET / HTTP/1.0\\r\\n\\r\\n' | nc -w 5 1.1.1.1 80\r");
		const ncText = await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
			(t) => /HTTP\/1\.[01] \d{3}/.test(String(t || '')) ||
				/can't connect|Connection refused|timed out/.test(String(t || '')),
			60000, 'guest nc 1.1.1.1 80');
		const ncPlain = stripAnsi(ncText);
		const statusLine = (ncPlain.match(/HTTP\/1\.[01] \d{3}[^\n]*/) || [])[0];
		assert(Boolean(statusLine),
			'nc through the relay must return an HTTP status line, got: ' +
			JSON.stringify(ncPlain.slice(-400)));
		log('guest nc control: ' + JSON.stringify(statusLine.trim()));

		const finalStats = await evalInPage(cdp,
			'(() => { try { return window.__C6OS.status(); } catch (e) { return null; } })()');
		if (pageErrors.length) {
			throw new Error('page exceptions: ' + pageErrors.join(' | '));
		}
		log('final page status: state=' + (finalStats && finalStats.state) +
			' stage=' + (finalStats && finalStats.stage) +
			' guestOutBytes=' + (finalStats && finalStats.guestOutBytes));
		log('checks: ' + assertions + ' assertions');
		console.log('PASS: x64-alpine guest DNS over TCP (live Chromium)');
	} catch (error) {
		console.error('FAIL: x64-alpine guest DNS over TCP (live Chromium): ' +
			(error && (error.stack || error.message || error)));
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			const text = cdp ? await evalInPage(cdp, 'window.__C6OS ? window.__C6OS.termText() : ""') : '';
			console.error('guest transcript tail:');
			console.error(stripAnsi(text).trim().split('\n').slice(-30).join('\n'));
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();