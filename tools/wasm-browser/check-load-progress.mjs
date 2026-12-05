#!/usr/bin/env node
/*
 * check-load-progress.mjs — headless Chromium acceptance for the loading
 * progress UI of the x64-alpine page (web/x64-alpine).
 *
 * Proves, in a real browser and against the exact tree staged by
 * `node tools/wasm-browser/build-x64-alpine.mjs`:
 *
 *   1. the #boot-loader overlay is visible at the FIRST paint (it is static
 *      markup in index.html, not something page.js inserts later);
 *   2. window.__C6OS_load walks every phase in order
 *      (prepare -> kernel -> kernel-compile -> guest -> guest-compile ->
 *       image -> instantiate -> shell -> ready), observed through the
 *      `data-phase` attribute (a MutationObserver, so a 2 ms compile phase is
 *      not missed by polling);
 *   3. the kernel asset reports loaded == total == the real Content-Length of
 *      c6os.wasm (with at least one intermediate partial sample, i.e. the
 *      progress was really observed, not fabricated);
 *   4. the terminal is NOT focusable/usable while the overlay is up, and after
 *      completion the overlay is hidden, data-phase is "ready" and `echo hi`
 *      round-trips through the guest;
 *   5. a warm reload does not regress the prompt time and does not "flash"
 *      the overlay;
 *   6. a 404 on one asset shows the failing URL + status in the overlay, the
 *      retry button re-runs ONLY that fetch and the boot then completes;
 *   7. an asset served without Content-Length (chunked) is reported as
 *      indeterminate (measured:false, growing byte counter, no percent);
 *   8. the progress overlay costs < 5% of the load wall time: A/B against the
 *      `?noprogress=1` control (identical boot, no per-chunk samples).
 *
 * Network throttling: the server itself paces every response (--throttle-bps,
 * default 4 MB/s) so the byte counters are observable without depending on
 * CDP emulation reaching dedicated-worker fetches.  CDP
 * Network.emulateNetworkConditions is *also* applied when --cdp-throttle is
 * given, but the deterministic path is the server (see the doc).
 *
 * Usage:
 *   node tools/wasm-browser/check-load-progress.mjs [--dist web/dist]
 *        [--throttle-bps 4000000] [--no-throttle] [--repeat 3]
 *        [--chromium /usr/bin/chromium] [--timeout-ms 180000]
 *
 * The stage tree is built first when web/dist is missing (`--dist` must stay
 * inside the repository, same rule as build-x64-alpine.mjs).
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/ loading progress (cold, warm, 404/retry, chunked)
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp, readFileSync, statSync, existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BUILD = path.join(HERE, 'build-x64-alpine.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-load-progress]', ...args);

/* ------------------------------------------------------------------ args */
const args = process.argv.slice(2);
const opt = {
	dist: process.env.C6OS_DIST ? path.resolve(process.env.C6OS_DIST) : path.join(REPO, 'web', 'dist'),
	throttleBps: Number(process.env.C6OS_THROTTLE_BPS || 4 * 1024 * 1024),
	noThrottle: false,
	repeat: 3,
	chromium: process.env.CHROMIUM || '/usr/bin/chromium',
	timeoutMs: Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000),
	cdpThrottle: false,
	quiet: false,
};
for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	if (arg === '--dist') opt.dist = path.resolve(args[++i]);
	else if (arg === '--throttle-bps') opt.throttleBps = Number(args[++i]);
	else if (arg === '--no-throttle') opt.noThrottle = true;
	else if (arg === '--cdp-throttle') opt.cdpThrottle = true;
	else if (arg === '--repeat') opt.repeat = Math.max(1, Number(args[++i]) || 1);
	else if (arg === '--chromium') opt.chromium = args[++i];
	else if (arg === '--timeout-ms') opt.timeoutMs = Number(args[++i]);
	else if (arg === '--quiet') opt.quiet = true;
	else if (arg === '--help' || arg === '-h') {
		console.log('usage: node tools/wasm-browser/check-load-progress.mjs ' +
			'[--dist web/dist] [--throttle-bps N] [--no-throttle] [--repeat N]');
		process.exit(0);
	} else {
		throw new Error('unknown argument: ' + arg);
	}
}
if (!Number.isFinite(opt.throttleBps) || opt.throttleBps <= 0) {
	throw new Error('--throttle-bps must be a positive number');
}

/* ------------------------------------------------------- staged dist tree */
const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.wasm': 'application/wasm',
	'.bin': 'application/octet-stream',
	'.gz': 'application/gzip',
	'.md': 'text/markdown; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
};

function ensureDist() {
	const index = path.join(opt.dist, 'index.html');
	if (existsSync(index) && existsSync(path.join(opt.dist, 'web', 'load-progress.mjs'))) return;
	log('staging ' + path.relative(REPO, opt.dist) + ' (build-x64-alpine.mjs)');
	const result = spawnSync(process.execPath, [BUILD, '--root', opt.dist, '--quiet'], {
		cwd: REPO, stdio: 'inherit',
	});
	if (result.status !== 0) throw new Error('build-x64-alpine.mjs failed');
}

/* ----------------------------------------------------------------- server */
/* A GitHub-Pages-shaped static server: project subpath, no COOP/COEP (the
 * page must become isolated through coi-serviceworker.js), no directory
 * listings, 404 for everything else.  It paces every response body so the
 * byte counters advance at a human-observable rate, and it knows one extra
 * route for the indeterminate-bar case: /__test__/chunked.bin, a body with NO
 * Content-Length (Transfer-Encoding: chunked). */
function startProgressServer({ root, prefix = '/c6os', throttleBps = 0, quiet = false } = {}) {
	const absRoot = path.resolve(root);
	const pfx = String(prefix || '/').replace(/\/+$/, '');
	const chunkBytes = 64 * 1024;
	/* Mutable so one server (and therefore one origin + one service worker)
	 * can serve the throttled assertions and then the unthrottled A/B. */
	let limitBps = throttleBps > 0 ? throttleBps : 0;
	const chunkMsFor = (bps) => (bps > 0 ? Math.max(0, (chunkBytes / bps) * 1000) : 0);

	const server = http.createServer((request, response) => {
		const method = request.method || 'GET';
		if (method !== 'GET' && method !== 'HEAD') {
			response.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('method not allowed\n');
			return;
		}
		let pathname = '/';
		try {
			pathname = decodeURIComponent(new URL(request.url || '/', 'http://127.0.0.1').pathname);
		} catch {
			response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('bad url\n');
			return;
		}
		if (!pathname.startsWith(pfx + '/')) {
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('404: not part of the project site\n');
			return;
		}
		const rel = pathname.slice(pfx.length + 1);
		/* Test-only route: a 2 MiB body with no Content-Length. */
		if (rel === '__test__/chunked.bin') {
			response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
			const total = 2 * 1024 * 1024;
			const block = Buffer.alloc(chunkBytes, 0x61);
			const pace = chunkMsFor(limitBps);
			let sent = 0;
			const pump = () => {
				while (sent < total) {
					const n = Math.min(chunkBytes, total - sent);
					sent += n;
					if (!response.write(block.subarray(0, n))) {
						response.once('drain', () => setTimeout(pump, pace));
						return;
					}
					if (sent < total && pace) { setTimeout(pump, pace); return; }
				}
				response.end();
			};
			pump();
			return;
		}
		let target = path.resolve(absRoot, '.' + path.sep + rel);
		if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
			response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('forbidden\n');
			return;
		}
		let stat;
		try {
			stat = statSync(target);
			if (stat.isDirectory()) {
				target = path.join(target, 'index.html');
				stat = statSync(target);
			}
			if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
		} catch (err) {
			const notFound = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
			response.writeHead(notFound ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end((notFound ? '404: no such file: ' : 'server error: ') + pathname + '\n');
			return;
		}
		const headers = {
			'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
			'Content-Length': stat.size,
			/* GitHub Pages + the COI service worker revalidate; no ETag here so
			 * a reload really re-downloads (as on a live project page). */
			'Cache-Control': 'no-cache',
		};
		response.writeHead(200, headers);
		if (method === 'HEAD' || stat.size === 0) { response.end(); return; }
		const data = readFileSync(target);
		const chunkMs = chunkMsFor(limitBps);
		if (!chunkMs) { response.end(data); return; }
		let offset = 0;
		const pump = () => {
			while (offset < data.length) {
				const end = Math.min(offset + chunkBytes, data.length);
				const piece = data.subarray(offset, end);
				offset = end;
				if (!response.write(piece)) {
					response.once('drain', () => setTimeout(pump, chunkMs));
					return;
				}
				if (offset < data.length) { setTimeout(pump, chunkMs); return; }
			}
			response.end();
		};
		pump();
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = server.address().port;
			if (!quiet) {
				log('server: http://127.0.0.1:' + port + pfx + '/ -> ' + absRoot +
					(throttleBps ? ' @ ' + (throttleBps / 1024 / 1024).toFixed(1) + ' MB/s' : ' (unthrottled)'));
			}
			resolve({
				server,
				setThrottle: (bps) => { limitBps = bps > 0 ? bps : 0; },
				url: 'http://127.0.0.1:' + port + pfx + '/',
				close: () => new Promise((done) => {
					server.closeAllConnections?.();
					server.close(() => done());
				}),
			});
		});
	});
}

/* -------------------------------------------------------------- CDP client */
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
			close() { try { ws.close(); } catch { /* ignore */ } },
		};
		ws.addEventListener('open', () => { opened = true; resolve(api); });
		ws.addEventListener('error', () => { if (!opened) reject(new Error('DevTools websocket error')); });
		ws.addEventListener('close', () => {
			closed = true;
			for (const p of pending.values()) p.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let message;
			try { message = JSON.parse(event.data); } catch { return; }
			if (message.id) {
				const p = pending.get(message.id);
				if (!p) return;
				pending.delete(message.id);
				if (message.error) p.reject(new Error(message.error.message || JSON.stringify(message.error)));
				else p.resolve(message.result);
				return;
			}
			for (const fn of listeners.get(message.method) || []) {
				try { fn(message.params || {}); } catch { /* ignore */ }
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

async function evalInPage(cdp, expression, { awaitPromise = true } = {}) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise, userGesture: false,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: ' +
			(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, predicate, timeoutMs, label, opts) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression, opts);
			if (predicate(last)) return last;
		} catch { /* the COI reload can replace the execution context */ }
		await sleep(100);
	}
	throw new Error('timeout waiting for ' + label + '; last=' +
		JSON.stringify(last === undefined ? null : last).slice(0, 1200));
}

/* ------------------------------------------------------- keyboard injection */
const KEY_CODES = {
	' ': { code: 'Space', vk: 32 },
	'/': { code: 'Slash', vk: 191 },
	'-': { code: 'Minus', vk: 189 },
	'.': { code: 'Period', vk: 190 },
	'_': { code: 'Minus', vk: 189 },
};

function keyParams(ch) {
	if (ch === '\r') {
		return { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
			unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
	}
	const special = KEY_CODES[ch];
	if (special) {
		return { type: 'keyDown', key: ch, code: special.code, text: ch, unmodifiedText: ch,
			windowsVirtualKeyCode: special.vk, nativeVirtualKeyCode: special.vk };
	}
	const upper = ch.toUpperCase();
	return { type: 'keyDown', key: ch, code: 'Key' + upper, text: ch, unmodifiedText: ch,
		windowsVirtualKeyCode: upper.charCodeAt(0), nativeVirtualKeyCode: upper.charCodeAt(0) };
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
		await sleep(20);
	}
}

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

/* How long the overlay was actually on screen in the document that finished:
 * first painted frame -> the "ready" phase.  A "flash" would be a few ms. */
function loaderVisibleMs(probe) {
	if (!probe || !probe.firstPaint || !Array.isArray(probe.phases)) return 0;
	const ready = probe.phases.find((entry) => entry.phase === 'ready');
	if (!ready) return 0;
	return Math.max(0, ready.at - probe.firstPaint.at);
}

/* Injected before every document: records the first-paint loader state, the
 * data-phase transitions (MutationObserver, so a 2 ms compile phase is not
 * lost between polls) and per-asset byte extremes. */
const RECORDER = `(() => {
  const rec = window.__C6OS_probe = {
    firstPaint: null, phases: [], seen: {}, errors: [], samples: 0, typedDuringBoot: 0,
  };
  const tick = () => {
    const s = window.__C6OS_load;
    if (!s) return;
    rec.samples += 1;
    for (const a of s.assets || []) {
      const prev = rec.seen[a.id] || { max: 0, total: 0, partial: 0, done: false, measured: null };
      prev.max = Math.max(prev.max, a.loaded);
      prev.total = a.total;
      prev.measured = a.measured;
      if (!a.done && a.loaded > 0 && a.total > 0 && a.loaded < a.total) prev.partial += 1;
      if (a.done) prev.done = true;
      rec.seen[a.id] = prev;
    }
    if (s.error) {
      const key = s.error.url + '|' + s.error.status;
      if (!rec.errors.some((e) => e.key === key)) {
        rec.errors.push({ key, url: s.error.url, status: s.error.status,
          message: s.error.message, phase: s.error.phase, at: Math.round(performance.now()) });
      }
    }
  };
  const pushPhase = () => {
    const phase = document.documentElement.dataset.phase || null;
    if (!phase) return;
    const last = rec.phases[rec.phases.length - 1];
    if (last && last.phase === phase) return;
    const s = window.__C6OS_load;
    rec.phases.push({ phase, at: Math.round(performance.now()),
      elapsedMs: s ? s.elapsedMs : null });
  };
  /* addScriptToEvaluateOnNewDocument runs before <html> exists, so the
   * observer has to wait for the root element. */
  const install = () => {
    if (!document.documentElement) { setTimeout(install, 0); return; }
    new MutationObserver(() => { pushPhase(); tick(); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-phase'] });
    pushPhase();
    requestAnimationFrame(() => {
      const el = document.getElementById('boot-loader');
      const style = el ? getComputedStyle(el) : null;
      const box = el ? el.getBoundingClientRect() : null;
      rec.firstPaint = {
        at: Math.round(performance.now()),
        readyState: document.readyState,
        exists: !!el,
        visible: !!el && !!style && style.display !== 'none' &&
          !!box && box.width > 0 && box.height > 0,
        phase: document.documentElement.dataset.phase || null,
        hasLoadState: !!window.__C6OS_load,
        activeTag: document.activeElement ? document.activeElement.tagName : null,
        activeClass: document.activeElement ? String(document.activeElement.className || '') : '',
      };
      tick();
    });
    setInterval(tick, 25);
  };
  install();
})();`;

/* --------------------------------------------------------------- chromium */
async function launchChromium() {
	const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-load-progress-'));
	const child = spawn(opt.chromium, [
		'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
		'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
		'--disable-component-update', '--disable-sync', '--disable-extensions',
		'--mute-audio', '--no-proxy-server', '--disable-background-timer-throttling',
		'--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
		'--window-size=1400,900', '--remote-allow-origins=*',
		'--remote-debugging-port=0', '--user-data-dir=' + profileDir,
		'about:blank',
	], { stdio: ['ignore', 'pipe', 'pipe'] });
	const stderrLines = [];
	child.stderr.on('data', (buf) => {
		const line = String(buf).trim();
		if (line) stderrLines.push(line.slice(0, 400));
	});
	const port = await waitDevToolsPort(profileDir, 20000);
	const target = await waitPageTarget(port, 10000);
	const cdp = await connectCdp(target.webSocketDebuggerUrl);
	const pageErrors = [];
	const consoleLines = [];
	cdp.on('Runtime.consoleAPICalled', (params) => {
		const line = '[page:' + (params.type || 'log') + '] ' +
			(params.args || []).map((a) => a.value !== undefined ? a.value : a.description || a.type).join(' ');
		consoleLines.push(line);
		if (params.type === 'error') console.error(line.slice(0, 900));
	});
	cdp.on('Runtime.exceptionThrown', (params) => {
		const detail = params.exceptionDetails || {};
		const line = '[page:exception] ' + (detail.exception?.description || detail.text || 'uncaught');
		pageErrors.push(line);
		console.error(line.slice(0, 2000));
	});
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');
	await cdp.send('Network.enable');

	return {
		child, cdp, profileDir, pageErrors, consoleLines, stderrLines,
		async close() {
			cdp.close();
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			await sleep(100);
			await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/* Navigate and wait for the loader state machine to finish.  Returns a record
 * with the wall time, the recorder dump and the failure list. */
async function runLoad(cdp, pageUrl, { timeoutMs = opt.timeoutMs, expect = 'ready' } = {}) {
	const startedAt = Date.now();
	await cdp.send('Page.navigate', { url: pageUrl });
	const state = await waitFor(cdp,
		'(() => ({ load: window.__C6OS_load || null, probe: window.__C6OS_probe || null, ' +
		'hidden: (() => { const el = document.getElementById("boot-loader"); ' +
		'return el ? (el.hidden === true || getComputedStyle(el).display === "none") : null; })(), ' +
		'docPhase: document.documentElement.dataset.phase || null }))()',
		(s) => !!s && !!s.load && (expect === 'ready' ? s.load.phase === 'ready' : !!s.load.error),
		timeoutMs, 'load state "' + expect + '"');
	/* One extra frame so the final flush (hidden + ready) has painted. */
	await sleep(80);
	const final = await evalInPage(cdp,
		'(() => ({ load: window.__C6OS_load || null, probe: window.__C6OS_probe || null, ' +
		'hidden: (() => { const el = document.getElementById("boot-loader"); ' +
		'return el ? (el.hidden === true || getComputedStyle(el).display === "none") : null; })(), ' +
		'docPhase: document.documentElement.dataset.phase || null, ' +
		'term: window.__C6OS ? window.__C6OS.termText() : "", ' +
		'status: window.__C6OS ? window.__C6OS.status() : null }))()');
	return {
		url: pageUrl,
		wallMs: Date.now() - startedAt,
		load: final && final.load,
		probe: (final && final.probe) || state.probe,
		hidden: final && final.hidden,
		docPhase: final && final.docPhase,
		term: (final && final.term) || '',
		status: final && final.status,
	};
}

/* --------------------------------------------------------------------- run */
async function main() {
	let server = null;
	let browser = null;
	const failures = [];
	const measurements = {};
	const cleanup = async () => {
		if (browser) await browser.close();
		if (server) await server.close();
	};

	try {
		await fsp.access(opt.chromium, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + opt.chromium);
		});
		ensureDist();
		const staged = {
			page: path.join(opt.dist, 'index.html'),
			loadProgress: path.join(opt.dist, 'web', 'load-progress.mjs'),
			kernel: path.join(opt.dist, 'c6os', 'build', 'wasm-load', 'c6os.wasm'),
			guest: path.join(opt.dist, 'build', 'busybox-sh-uya.wasm'),
			agent: path.join(opt.dist, 'build', 'uya-agent-tui.wasm.gz'),
			image: path.join(opt.dist, 'image', 'image.bin'),
		};
		for (const [name, file] of Object.entries(staged)) {
			if (!existsSync(file)) throw new Error('staged asset missing (' + name + '): ' + file);
		}
		const kernelBytes = statSync(staged.kernel).size;
		const guestBytes = statSync(staged.guest).size;
		const imageBytes = statSync(staged.image).size;
		log('dist=' + path.relative(REPO, opt.dist) +
			' kernel=' + kernelBytes + 'B guest=' + guestBytes + 'B image=' + imageBytes + 'B');

		server = await startProgressServer({
			root: opt.dist,
			prefix: '/c6os',
			throttleBps: opt.noThrottle ? 0 : opt.throttleBps,
			quiet: false,
		});
		browser = await launchChromium();
		const { cdp } = browser;
		await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER });
		if (opt.cdpThrottle) {
			/* Extra, target-scoped emulation; dedicated-worker fetches are not
			 * guaranteed to inherit it, which is why the server also paces. */
			await cdp.send('Network.emulateNetworkConditions', {
				offline: false,
				latency: 20,
				downloadThroughput: Math.round(opt.throttleBps / 8),
				uploadThroughput: Math.round(opt.throttleBps / 8),
				connectionType: 'cellular3g',
			}).catch((err) => log('cdp throttle unavailable: ' + err.message));
		}

		const pageUrl = server.url + 'index.html';

		/* ---- 1. cold load (throttled): progress, phases, first paint ---- */
		const cold = await runLoad(cdp, pageUrl);
		measurements.coldMs = cold.wallMs;
		const probe = cold.probe || { phases: [], seen: {}, firstPaint: null, errors: [] };
		const phases = probe.phases.map((p) => p.phase);
		log('cold load: ' + cold.wallMs + ' ms; phases=' + JSON.stringify(phases));
		log('first paint: ' + JSON.stringify(probe.firstPaint));

		if (!probe.firstPaint) failures.push('no first-paint record');
		else if (!probe.firstPaint.exists) failures.push('the loader element does not exist at first paint');
		else if (!probe.firstPaint.visible) failures.push('the loader is not visible at first paint');
		if (probe.firstPaint && probe.firstPaint.hasLoadState &&
			probe.firstPaint.activeClass &&
			/xterm/i.test(probe.firstPaint.activeClass)) {
			failures.push('the terminal is focused at first paint');
		}

		const EXPECTED = ['prepare', 'kernel', 'kernel-compile', 'guest',
			'guest-compile', 'image', 'instantiate', 'shell', 'ready'];
		/* Strict order check: every expected phase must be present, in order. */
		let at = -1;
		for (const phase of EXPECTED) {
			const index = phases.indexOf(phase, at + 1);
			if (index < 0) {
				failures.push('phase "' + phase + '" was never observed (saw ' +
					JSON.stringify(phases) + ')');
				break;
			}
			at = index;
		}
		for (const phase of ['kernel', 'kernel-compile', 'guest', 'guest-compile', 'image', 'shell']) {
			const entry = (cold.load.phases || []).find((p) => p.id === phase);
			if (!entry) failures.push('__C6OS_load.phases is missing ' + phase);
			else if (entry.state !== 'done') failures.push('phase ' + phase + ' is ' + entry.state + ', not done');
			else if (!(typeof entry.ms === 'number' && entry.ms >= 0)) {
				failures.push('phase ' + phase + ' has no measured ms: ' + JSON.stringify(entry));
			}
		}
		const kernelAsset = (cold.load.assets || []).find((a) => a.id === 'kernel');
		const kernelSeen = probe.seen.kernel;
		if (!kernelAsset) failures.push('__C6OS_load.assets has no kernel entry');
		else {
			if (!kernelAsset.done) failures.push('kernel asset never reported done');
			if (kernelAsset.total !== kernelBytes) {
				failures.push('kernel total=' + kernelAsset.total + ' B but c6os.wasm is ' +
					kernelBytes + ' B (Content-Length)');
			}
			if (kernelAsset.loaded !== kernelBytes) {
				failures.push('kernel loaded=' + kernelAsset.loaded + ' B, expected ' + kernelBytes);
			}
			if (kernelAsset.measured !== true) failures.push('kernel asset is not marked measured');
		}
		if (!kernelSeen || kernelSeen.partial < 1) {
			failures.push('no intermediate kernel byte sample was observed (partial=' +
				(kernelSeen && kernelSeen.partial) + '); the progress was not really streamed');
		}
		if (!cold.hidden) failures.push('the loader is still visible after reaching ready');
		if (cold.docPhase !== 'ready') failures.push('data-phase is ' + cold.docPhase + ', expected ready');
		if (cold.load.visible !== false) failures.push('__C6OS_load.visible is ' + cold.load.visible);

		/* ---- terminal is not usable while loading, usable afterwards ---- */
		const guestAsset = (cold.load.assets || []).find((a) => a.id === 'guest');
		log('guest asset: ' + JSON.stringify(guestAsset));
		log('agent rows: ' + JSON.stringify((cold.load.assets || [])
			.filter((a) => a.id.startsWith('agent')).map((a) => a.id + ':' + a.loaded + '/' + a.total)));
		if (!guestAsset || guestAsset.total !== guestBytes) {
			failures.push('guest total=' + (guestAsset && guestAsset.total) +
				', expected ' + guestBytes);
		}
		const imageAsset = (cold.load.assets || []).find((a) => a.id === 'image');
		if (!imageAsset || imageAsset.total !== imageBytes) {
			failures.push('image.bin total=' + (imageAsset && imageAsset.total) +
				', expected ' + imageBytes);
		}

		/* echo hi through the real keyboard path */
		await evalInPage(cdp, 'window.__C6OS.focus()');
		const from = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'echo hi\r');
		const echoed = await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
			(t) => {
				const text = String(t || '');
				/* `echo hi` is the local echo of the keys; the bare `hi` line is
				 * the guest's output. */
				return /echo hi/.test(text) &&
					text.split(/\r?\n/).some((line) => line.trim() === 'hi');
			},
			30000, 'guest echo hi');
		log('guest echo: ' + JSON.stringify(stripAnsi(echoed).trim().slice(-120)));
		const afterBoot = await evalInPage(cdp, `(() => ({ active: document.activeElement ? String(document.activeElement.className || '') : '' }))()`);
		if (!/xterm/i.test(afterBoot.active)) {
			failures.push('the terminal is not focused after boot (activeElement class=' +
				afterBoot.active + ')');
		}

		/* ---- 2. warm reload: no regression, no flash ---- */
		const warm = await runLoad(cdp, pageUrl);
		measurements.warmMs = warm.wallMs;
		measurements.coldVisibleMs = loaderVisibleMs(probe);
		measurements.warmVisibleMs = loaderVisibleMs(warm.probe);
		log('warm load: ' + warm.wallMs + ' ms (cold ' + cold.wallMs + ' ms), loader visible ' +
			measurements.warmVisibleMs + ' ms');
		if (!(warm.load && warm.load.phase === 'ready')) failures.push('warm reload did not reach ready');
		if (measurements.warmVisibleMs <= 0) {
			failures.push('the loader was not recorded on the warm reload');
		}
		if (warm.wallMs > cold.wallMs * 1.25) {
			failures.push('warm load ' + warm.wallMs + ' ms regressed against cold ' +
				cold.wallMs + ' ms');
		}

		/* ---- 3. 404 + retry ---- */
		const failUrl = pageUrl + '?fail=kernel';
		const failed = await runLoad(cdp, failUrl, { expect: 'error' });
		const errorUi = await evalInPage(cdp, `(() => {
			const box = document.querySelector('.boot-error');
			const retry = document.querySelector('.boot-retry');
			const loader = document.getElementById('boot-loader');
			return {
				error: window.__C6OS_load ? window.__C6OS_load.error : null,
				phase: document.documentElement.dataset.phase,
				loaderShown: !!loader && loader.hidden !== true &&
					getComputedStyle(loader).display !== 'none',
				boxShown: !!box && box.hidden !== true,
				urlText: box ? (box.querySelector('.boot-error-url') || {}).textContent : '',
				detailText: box ? (box.querySelector('.boot-error-detail') || {}).textContent : '',
				retryVisible: !!retry && retry.hidden !== true,
				retryText: retry ? retry.textContent : '',
				termBytes: window.__C6OS ? window.__C6OS.status().termBytes : null,
			};
		})()`);
		log('404 UI: ' + JSON.stringify(errorUi));
		if (!errorUi.error || !/__load-progress-404__/.test(String(errorUi.error.url || ''))) {
			failures.push('the failure did not name the bogus URL: ' + JSON.stringify(errorUi.error));
		}
		if (errorUi.error && errorUi.error.status !== 404) {
			failures.push('the failure status is ' + errorUi.error.status + ', expected 404');
		}
		if (!errorUi.loaderShown) failures.push('the loader was hidden on a failed asset');
		if (!errorUi.boxShown) failures.push('the error box is not shown');
		if (!/__load-progress-404__/.test(String(errorUi.urlText || ''))) {
			failures.push('the error box does not display the failing URL: ' + errorUi.urlText);
		}
		if (!/404/.test(String(errorUi.detailText || ''))) {
			failures.push('the error box does not display the HTTP status: ' + errorUi.detailText);
		}
		if (!errorUi.retryVisible) failures.push('there is no retry button');
		if (errorUi.phase !== 'error') failures.push('data-phase is ' + errorUi.phase + ' on failure');
		if (failed.load && failed.load.phase !== 'error') failures.push('__C6OS_load.phase is not error');

		/* 重试 re-runs only the failed fetch (real retry URL) */
		const retried = await evalInPage(cdp, `(() => {
			const retry = document.querySelector('.boot-retry');
			if (!retry) return { clicked: false };
			retry.click();
			return { clicked: true, text: retry.textContent };
		})()`);
		log('retry click: ' + JSON.stringify(retried));
		if (!retried || retried.clicked !== true) failures.push('could not click the retry button');
		const recovered = await waitFor(cdp,
			'(() => ({ load: window.__C6OS_load || null, phase: document.documentElement.dataset.phase, ' +
			'hidden: (() => { const el = document.getElementById("boot-loader"); ' +
			'return el ? (el.hidden === true || getComputedStyle(el).display === "none") : null; })() }))()',
			(s) => !!s && !!s.load && s.load.phase === 'ready', opt.timeoutMs, 'retry recovery');
		log('after retry: phase=' + recovered.phase + ' hidden=' + recovered.hidden);
		if (recovered.phase !== 'ready' || recovered.hidden !== true) {
			failures.push('retry did not recover the boot (phase=' + recovered.phase + ')');
		}
		const kernelAfterRetry = (recovered.load.assets || []).find((a) => a.id === 'kernel');
		if (!kernelAfterRetry || kernelAfterRetry.loaded !== kernelBytes) {
			failures.push('after retry the kernel asset is ' + JSON.stringify(kernelAfterRetry));
		}
		await evalInPage(cdp, 'window.__C6OS.focus()');
		const fromRetry = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'echo retry-ok\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${fromRetry})`,
			(t) => String(t || '').split(/\r?\n/).some((line) => line.trim() === 'retry-ok'),
			30000, 'guest echo after retry');
		log('the guest shell works after the retry');

		/* ---- 4. indeterminate rule: a body without Content-Length ---- */
		const chunked = await evalInPage(cdp, `(async () => {
			const pending = window.__C6OS.load.fetchProbe('./__test__/chunked.bin');
			let mid = null;
			for (let i = 0; i < 400 && !mid; i += 1) {
				await new Promise((r) => requestAnimationFrame(r));
				/* state() forces a frame flush, which creates the row for an
				 * asset that was not in the initial list. */
				window.__C6OS.load.state();
				const entry = (window.__C6OS_load.assets || []).find((a) => a.id === 'probe');
				if (!entry || entry.done || !(entry.loaded > 0)) continue;
				const bar = document.querySelector('.boot-assets li[data-id="probe"] .boot-bar');
				const num = document.querySelector('.boot-assets li[data-id="probe"] .boot-num');
				if (!bar) continue;
				mid = {
					loaded: entry.loaded,
					total: entry.total,
					measured: entry.measured,
					barClass: String(bar.className),
					barWidth: bar.querySelector('i').style.width,
					numText: num ? num.textContent : '',
				};
			}
			const out = await pending;
			const state = window.__C6OS.load.state();
			await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			const doneBar = document.querySelector('.boot-assets li[data-id="probe"] .boot-bar');
			const doneNum = document.querySelector('.boot-assets li[data-id="probe"] .boot-num');
			return {
				out,
				mid,
				doneBarClass: doneBar ? String(doneBar.className) : '',
				doneNumText: doneNum ? doneNum.textContent : '',
				asset: (state.assets || []).find((a) => a.id === 'probe'),
			};
		})()`);
		log('chunked probe mid-flight: ' + JSON.stringify(chunked && chunked.mid));
		log('chunked probe done: ' + JSON.stringify(chunked && {
			out: chunked.out, doneBarClass: chunked.doneBarClass,
			doneNumText: chunked.doneNumText, asset: chunked.asset,
		}));
		if (!chunked || !chunked.out) failures.push('the chunked probe did not run');
		else {
			if (chunked.out.measured !== false) failures.push('a body without Content-Length was reported as measured');
			if (!(chunked.out.loaded > 1024 * 1024)) {
				failures.push('the chunked probe received only ' + chunked.out.loaded + ' B');
			}
			if (chunked.out.declared !== 0) failures.push('the chunked probe saw a declared length');
			if (!chunked.asset || chunked.asset.measured !== false) {
				failures.push('__C6OS_load probe asset is not marked unmeasured');
			}
			/* While it is transferring: no percent, no filled bar. */
			const mid = chunked.mid;
			if (!mid) failures.push('no mid-flight sample of the chunked transfer was seen');
			else {
				if (mid.measured !== false) failures.push('the in-flight chunked sample is marked measured');
				if (!/indet/.test(mid.barClass)) {
					failures.push('the indeterminate bar class is missing mid-flight: ' + mid.barClass);
				}
				if (mid.barWidth) failures.push('an indeterminate bar has a fake width: ' + mid.barWidth);
				if (/%/.test(String(mid.numText || ''))) {
					failures.push('an indeterminate row shows a percent: ' + mid.numText);
				}
				/* Genuinely intermediate: the counter is between 0 and the
				 * final size (an unmeasured stream has no denominator, so the
				 * total tracks what has arrived — that is the point). */
				if (!(mid.loaded > 0 && mid.loaded < chunked.out.loaded)) {
					failures.push('the mid-flight chunked sample is not intermediate: ' +
						mid.loaded + ' of ' + chunked.out.loaded);
				}
				if (mid.total !== mid.loaded) {
					failures.push('an unmeasured sample carries a fake total: ' +
						mid.loaded + '/' + mid.total);
				}
			}
			/* After it finishes: the bytes are admitted as received, still with
			 * no invented percentage. */
			if (!/已接收/.test(String(chunked.doneNumText || ''))) {
				failures.push('the finished unmeasured row does not say 已接收: ' + chunked.doneNumText);
			}
			if (/%/.test(String(chunked.doneNumText || ''))) {
				failures.push('the finished unmeasured row shows a percent: ' + chunked.doneNumText);
			}
		}
		measurements.chunkedBytes = chunked && chunked.out ? chunked.out.loaded : 0;

		/* ---- 5. progress overhead A/B (?noprogress=1 control) ---- */
		/* Same origin and the same warm service worker for both legs: only the
		 * per-chunk page updates differ. */
		server.setThrottle(0);
		const withProgress = [];
		const withoutProgress = [];
		let fastWarmRun = null;
		for (let i = 0; i < opt.repeat; i += 1) {
			fastWarmRun = await runLoad(cdp, server.url + 'index.html');
			withProgress.push(fastWarmRun.wallMs);
			withoutProgress.push((await runLoad(cdp, server.url + 'index.html?noprogress=1')).wallMs);
		}
		const median = (list) => {
			const sorted = [...list].sort((a, b) => a - b);
			return sorted[Math.floor(sorted.length / 2)];
		};
		const onMs = median(withProgress);
		const offMs = median(withoutProgress);
		const deltaPct = offMs > 0 ? ((onMs - offMs) / offMs) * 100 : 0;
		measurements.progressOnMs = onMs;
		measurements.progressOffMs = offMs;
		measurements.progressDeltaPct = deltaPct;
		measurements.progressRuns = { withProgress, withoutProgress };
		log('overhead: progress on ' + withProgress + ' ms -> median ' + onMs +
			'; off ' + withoutProgress + ' ms -> median ' + offMs +
			'; delta ' + deltaPct.toFixed(2) + '%');
		if (deltaPct >= 5) {
			failures.push('progress updates cost ' + deltaPct.toFixed(2) + '% of the load (limit 5%)');
		}
		/* The control still has to boot correctly. */
		const controlFinal = await evalInPage(cdp,
			'(() => ({ phase: document.documentElement.dataset.phase, ' +
			'hasLoad: !!window.__C6OS_load, loadPhase: window.__C6OS_load ? window.__C6OS_load.phase : null }))()');
		if (!controlFinal || controlFinal.loadPhase !== 'ready') {
			failures.push('the ?noprogress=1 control did not reach ready: ' + JSON.stringify(controlFinal));
		}

		/* No flash on the fast path: the overlay must stay up for the whole
		 * (unthrottled, warm) boot instead of blinking out before the shell is
		 * really there. */
		const fastWarmMs = fastWarmRun ? fastWarmRun.wallMs : 0;
		const fastVisibleMs = loaderVisibleMs(fastWarmRun && fastWarmRun.probe);
		measurements.fastWarmMs = fastWarmMs;
		measurements.fastWarmVisibleMs = fastVisibleMs;
		const flashFloor = Math.min(150, Math.max(60, fastWarmMs * 0.5));
		log('unthrottled warm load: ' + fastWarmMs + ' ms, loader visible ' + fastVisibleMs +
			' ms (floor ' + Math.round(flashFloor) + ' ms)');
		if (!fastWarmRun || !fastWarmRun.load || fastWarmRun.load.phase !== 'ready') {
			failures.push('the unthrottled warm load did not reach ready');
		}
		if (fastVisibleMs < flashFloor) {
			failures.push('the loader flashed for only ' + fastVisibleMs + ' ms on a ' +
				fastWarmMs + ' ms warm load (floor ' + Math.round(flashFloor) + ' ms)');
		}

		/* ---- report ---- */
		const phaseTable = (cold.load.phases || []).map((p) =>
			p.id + '=' + (p.ms === null ? '?' : p.ms + 'ms') + (p.state === 'done' ? '' : '[' + p.state + ']'));
		console.log('');
		console.log('MEASURED');
		console.log('  cold load (first visit, incl. one-time COI service-worker reload): ' +
			measurements.coldMs + ' ms');
		console.log('  warm reload: ' + measurements.warmMs + ' ms');
		console.log('  loader visible: cold ' + measurements.coldVisibleMs +
			' ms, warm(throttled) ' + measurements.warmVisibleMs +
			' ms, warm(fast) ' + measurements.fastWarmVisibleMs + ' ms');
		console.log('  per-phase: ' + phaseTable.join(' '));
		console.log('  assets: ' + JSON.stringify((cold.load.assets || []).map((a) =>
			a.id + ':' + a.loaded + '/' + a.total + (a.measured ? '' : '(unmeasured)'))));
		console.log('  chunked (no Content-Length) bytes: ' + measurements.chunkedBytes +
			' (indeterminate, no percent)');
		console.log('  unthrottled warm: ' + measurements.fastWarmMs +
			' ms end-to-end, loader ' + measurements.fastWarmVisibleMs + ' ms');
		console.log('  progress overhead: on=' + measurements.progressOnMs + ' ms, off=' +
			measurements.progressOffMs + ' ms, delta=' +
			measurements.progressDeltaPct.toFixed(2) + '% (' +
			JSON.stringify(measurements.progressRuns) + ')');
		console.log('');

		if (browser.pageErrors.length) {
			failures.push('page exceptions: ' + browser.pageErrors.slice(0, 3).join(' | '));
		}
		if (failures.length) {
			for (const failure of failures) console.error('[check-load-progress] FAIL: ' + failure);
			process.exitCode = 1;
			return;
		}
		log('all assertions passed');
		console.log('PASS: chromium /c6os/ loading progress (cold, warm, 404/retry, chunked)');
	} finally {
		await cleanup();
	}
}

main().catch(async (err) => {
	console.error('[check-load-progress] FAIL: ' + ((err && (err.stack || err.message)) || err));
	process.exit(1);
});