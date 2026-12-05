#!/usr/bin/env node
/*
 * check-cursor-blink.mjs — headless Chromium acceptance for the terminal
 * cursor on the c6os-wasm-linux page (web/x64-alpine).
 *
 * A real terminal blinks its cursor while it has focus and draws a hollow
 * (inactive) cursor while it does not.  The page used to hardcode
 * `cursorBlink: false`, so the cursor was a static block.  This test proves
 * the policy the page now implements, against the tree staged by
 * `node tools/wasm-browser/build-x64-alpine.mjs`:
 *
 *   1. before the guest shell exists the cursor does NOT blink: the boot
 *      overlay is still up, the terminal is not focused, `cursorBlink` is
 *      false and the cell is drawn with xterm's inactive style (outline);
 *   2. with the shell prompt up, the terminal focused and the page visible,
 *      the cursor BLINKS: screenshots of the cursor cell taken ~350 ms apart
 *      differ, and keep differing over a second pair 350 ms later (a real
 *      animation, not one stale frame);
 *   3. after the guest writes output the cursor still blinks (the guest byte
 *      path must not leave it off);
 *   4. with the terminal blurred the cursor is STATIC for 700 ms and uses the
 *      inactive outline style (xterm's `cursorInactiveStyle`);
 *   5. while the page is hidden (`Page.setWebLifecycleState` frozen ->
 *      document.visibilityState 'hidden') the cursor cell is static and the
 *      page has switched `cursorBlink` off, so the animation/repaint timer is
 *      gone; when the page is shown again the blinking resumes;
 *   6. after a firmware-upload reboot (`term.reset()` in the reboot path) the
 *      cursor still blinks and the cell is the right colour again (the
 *      theme's cursor colour).
 *
 * The cell is read as PIXELS (CDP Page.captureScreenshot clipped to the cursor
 * cell, decoded here: 8-bit PNG) and cross-checked against the page's own
 * probe `window.__C6OS.cursor()`: { blink, blinkAllowed, inactiveStyle,
 * cursorStyle, colour, background, focused, visible, bootDone, animated }.
 * `animated` is the renderer's truth (a cursor cell carrying xterm's blink
 * class); `blink` is only the option, which xterm additionally gates on the
 * terminal being focused.
 *
 * The pre-boot state is shorter than a screenshot round trip, so it is
 * recorded in the document itself: a script installed with
 * Page.addScriptToEvaluateOnNewDocument samples the page every 5 ms from
 * first paint to the first guest byte and keeps the LAST snapshot taken while
 * the shell did not exist yet (window.__C6OS_cursorProbe).
 *
 *   --cost  also measures the price of blinking (default off): a 5-minute
 *           idle window with the blink policy on and another with it off
 *           (`?noblink=1`: identical page, guest and focus), plus a hidden
 *           window, using CDP Performance.getMetrics deltas (main-thread
 *           TaskDuration and RecalcStyleCount/LayoutCount, i.e. the repaint
 *           wakeups), and keystroke echo latency (median/p95/max) in both
 *           legs.  --cost-window-ms / --hidden-window-ms / --echo-samples
 *           tune it.  With --cost the run FAILS if the blink-on leg costs
 *           more than 0.3 CPU points over the `?noblink=1` control, or
 *           recalculates style more than 2 times per 45 s: a regression back
 *           to xterm's per-frame `background-color` blink (~60 recalcs/s)
 *           cannot land unnoticed.
 *
 * Usage:
 *   node tools/wasm-browser/check-cursor-blink.mjs [--dist web/dist] [--no-build]
 *        [--chromium /usr/bin/chromium] [--timeout-ms 180000] [--cost]
 *        [--cost-window-ms 300000] [--hidden-window-ms 30000]
 *        [--echo-samples 40] [--quiet]
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/ cursor blink (focused, unfocused, hidden, reboot)
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BUILD = path.join(HERE, 'build-x64-alpine.mjs');
const SRC_PAGE = path.join(REPO, 'web', 'x64-alpine', 'web', 'page.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-cursor-blink]', ...args);
const rel = (p) => path.relative(REPO, p) || p;

/* ------------------------------------------------------------------ args */
const args = process.argv.slice(2);
const opt = {
	dist: process.env.C6OS_DIST ? path.resolve(process.env.C6OS_DIST) : path.join(REPO, 'web', 'dist'),
	build: process.env.C6OS_SKIP_BUILD !== '1',
	chromium: process.env.CHROMIUM || '/usr/bin/chromium',
	timeoutMs: Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000),
	cost: false,
	costWindowMs: 5 * 60 * 1000,
	hiddenWindowMs: 30 * 1000,
	echoSamples: 40,
	quiet: false,
};
for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	if (arg === '--dist') opt.dist = path.resolve(args[++i]);
	else if (arg === '--no-build') opt.build = false;
	else if (arg === '--chromium') opt.chromium = args[++i];
	else if (arg === '--timeout-ms') opt.timeoutMs = Number(args[++i]);
	else if (arg === '--cost') opt.cost = true;
	else if (arg === '--cost-window-ms') opt.costWindowMs = Math.max(1000, Number(args[++i]) || 0);
	else if (arg === '--hidden-window-ms') opt.hiddenWindowMs = Math.max(1000, Number(args[++i]) || 0);
	else if (arg === '--echo-samples') opt.echoSamples = Math.max(1, Number(args[++i]) || 1);
	else if (arg === '--quiet') opt.quiet = true;
	else if (arg === '--help' || arg === '-h') {
		console.log('usage: node tools/wasm-browser/check-cursor-blink.mjs ' +
			'[--dist web/dist] [--no-build] [--cost] [--cost-window-ms N] [--hidden-window-ms N]');
		process.exit(0);
	} else {
		throw new Error('unknown argument: ' + arg);
	}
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

/* Stage only when the staged page is not the page under test: a build is a
 * full re-copy (40 MB) and other suites share web/dist, so an up-to-date tree
 * is left alone. */
function ensureDist() {
	for (const name of ['index.html', 'web/page.js']) {
		const staged = path.join(opt.dist, name);
		const source = path.join(REPO, 'web', 'x64-alpine', name);
		let same = false;
		try {
			same = existsSync(staged) && readFileSync(staged).equals(readFileSync(source));
		} catch {
			same = false;
		}
		if (!same) {
			if (!opt.build) {
				throw new Error('staged ' + name + ' is stale and --no-build was given: ' +
					rel(opt.dist));
			}
			log('staging ' + rel(opt.dist) + ' with build-x64-alpine.mjs');
			const result = spawnSync(process.execPath, [BUILD, '--root', opt.dist, '--quiet'], {
				cwd: REPO, stdio: 'inherit',
			});
			if (result.status !== 0) throw new Error('build-x64-alpine.mjs failed (' + result.status + ')');
			return;
		}
	}
	log('staged page is current: ' + rel(opt.dist));
}

/* ----------------------------------------------------------------- server */
/* A GitHub-Pages-shaped static server (project subpath, no directory
 * listings, 404 for everything else) that also sends COOP/COEP: this test is
 * about a stable document's cursor, not about the isolation delivery, so it
 * must not go through coi-serviceworker.js (that reloads the page once and
 * would throw the observation away). */
function startStaticServer({ root, prefix = '/c6os' } = {}) {
	const absRoot = path.resolve(root);
	const pfx = String(prefix || '/').replace(/\/+$/, '');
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
		const relPath = pathname.slice(pfx.length + 1);
		const target = path.resolve(absRoot, '.' + path.sep + relPath);
		if (target !== absRoot && !target.startsWith(absRoot + path.sep)) {
			response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('forbidden\n');
			return;
		}
		let file = target;
		let stat;
		try {
			stat = statSync(file);
			if (stat.isDirectory()) {
				file = path.join(file, 'index.html');
				stat = statSync(file);
			}
			if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
		} catch (err) {
			const notFound = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
			response.writeHead(notFound ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
			response.end('not found: ' + pathname + '\n');
			return;
		}
		response.writeHead(200, {
			'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
			'Content-Length': stat.size,
			'Cache-Control': 'no-store',
			/* The page asserts crossOriginIsolated; serving it directly keeps
			 * the document stable (no COI service-worker reload). */
			'Cross-Origin-Opener-Policy': 'same-origin',
			'Cross-Origin-Embedder-Policy': 'require-corp',
			'Cross-Origin-Resource-Policy': 'same-origin',
		});
		if (method === 'HEAD') { response.end(); return; }
		response.end(readFileSync(file));
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			resolve({
				server,
				url: 'http://127.0.0.1:' + server.address().port + pfx + '/',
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

async function waitFor(cdp, expression, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch { /* the page may be mid-navigation */ }
		await sleep(50);
	}
	throw new Error('timeout waiting for ' + label + '; last=' +
		JSON.stringify(last === undefined ? null : last).slice(0, 800));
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

/* --------------------------------------------------------------- PNG decode */
/* The screenshots come back as 8-bit truecolour PNGs (no interlace).  Only
 * what is needed here: enough to read the pixels of the cursor cell. */
function decodePng(buffer) {
	if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47 ||
		buffer.readUInt32BE(4) !== 0x0d0a1a0a) {
		throw new Error('not a PNG');
	}
	let pos = 8;
	let ihdr = null;
	const idat = [];
	while (pos + 8 <= buffer.length) {
		const length = buffer.readUInt32BE(pos);
		const type = buffer.toString('latin1', pos + 4, pos + 8);
		const data = buffer.subarray(pos + 8, pos + 8 + length);
		if (type === 'IHDR') {
			ihdr = {
				width: data.readUInt32BE(0),
				height: data.readUInt32BE(4),
				bitDepth: data[8],
				colorType: data[9],
				interlace: data[12],
			};
		} else if (type === 'IDAT') {
			idat.push(data);
		} else if (type === 'IEND') {
			break;
		}
		pos += 12 + length;
	}
	if (!ihdr) throw new Error('PNG has no IHDR');
	if (ihdr.bitDepth !== 8 || ihdr.interlace !== 0 ||
		(ihdr.colorType !== 6 && ihdr.colorType !== 2)) {
		throw new Error('unsupported PNG (depth ' + ihdr.bitDepth + ', colour type ' +
			ihdr.colorType + ', interlace ' + ihdr.interlace + ')');
	}
	const channels = ihdr.colorType === 6 ? 4 : 3;
	const stride = ihdr.width * channels;
	const raw = inflateSync(Buffer.concat(idat));
	const out = Buffer.alloc(ihdr.height * stride);
	let prev = Buffer.alloc(stride);
	let rp = 0;
	for (let y = 0; y < ihdr.height; y += 1) {
		const filter = raw[rp];
		rp += 1;
		const line = raw.subarray(rp, rp + stride);
		rp += stride;
		const cur = out.subarray(y * stride, (y + 1) * stride);
		for (let x = 0; x < stride; x += 1) {
			const a = x >= channels ? cur[x - channels] : 0;
			const b = prev[x];
			const c = x >= channels ? prev[x - channels] : 0;
			let value = line[x];
			if (filter === 1) value = (value + a) & 0xff;
			else if (filter === 2) value = (value + b) & 0xff;
			else if (filter === 3) value = (value + ((a + b) >> 1)) & 0xff;
			else if (filter === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a);
				const pb = Math.abs(p - b);
				const pc = Math.abs(p - c);
				const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
				value = (value + pr) & 0xff;
			} else if (filter !== 0) {
				throw new Error('bad PNG filter ' + filter);
			}
			cur[x] = value;
		}
		prev = cur;
	}
	return { width: ihdr.width, height: ihdr.height, channels, data: out };
}

function pixelAt(png, x, y) {
	const px = Math.max(0, Math.min(png.width - 1, Math.round(x)));
	const py = Math.max(0, Math.min(png.height - 1, Math.round(y)));
	const off = (py * png.width + px) * png.channels;
	return [png.data[off], png.data[off + 1], png.data[off + 2]];
}

/* The cursor cell is painted one colour, so its middle pixel is the colour in
 * question (a block cursor fills whole pixels; no antialiasing to fight). */
function centrePixel(png) {
	return pixelAt(png, (png.width - 1) / 2, (png.height - 1) / 2);
}

function parseColour(value) {
	const match = /^#([0-9a-f]{6})$/i.exec(String(value || ''));
	if (!match) return null;
	const n = parseInt(match[1], 16);
	return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function colourDistance(a, b) {
	return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

const fmtRgb = (rgb) => (rgb ? 'rgb(' + rgb.join(',') + ')' : '<none>');

/* ------------------------------------------------------------------ recorder */
/* Runs in every document before the page module.  The terminal is only
 * unfocused for a boot; by the time a screenshot could be taken the shell is
 * already there, so the pre-boot evidence is captured here: the LAST snapshot
 * in which the shell did not exist yet, and the first one in which it did. */
const RECORDER = `(() => {
  const rec = window.__C6OS_cursorProbe = {
    preBoot: null, preBootFirst: null, booted: null, samples: 0,
  };
  const snapshot = () => {
    if (!window.__C6OS || typeof window.__C6OS.cursor !== 'function') return null;
    const cursor = window.__C6OS.cursor();
    const cells = document.querySelectorAll('.xterm-cursor');
    const loader = document.getElementById('boot-loader');
    const active = document.activeElement;
    return {
      at: Math.round(performance.now()),
      termBytes: window.__C6OS.termText().length,
      bootDone: cursor.bootDone === true,
      cursor,
      cells: cells.length,
      cellCls: cells.length ? String(cells[0].className || '') : '',
      blinkCells: document.querySelectorAll('.xterm-cursor-blink').length,
      outlineCells: document.querySelectorAll('.xterm-cursor-outline').length,
      activeCls: active ? String(active.className || active.tagName || '') : '',
      loaderShown: !!loader && loader.hidden !== true &&
        getComputedStyle(loader).display !== 'none',
    };
  };
  const install = () => {
    if (!document.documentElement) { setTimeout(install, 0); return; }
    let bootedAt = 0;
    const timer = setInterval(() => {
      const sample = snapshot();
      if (!sample) return;
      rec.samples += 1;
      if (!sample.bootDone) {
        if (!rec.preBootFirst) rec.preBootFirst = sample;
        rec.preBoot = sample;
        return;
      }
      /* finishBoot() arms the blink and re-renders on the next frame; keep
       * sampling for a moment so "booted" shows the running animation
       * rather than the frame in between. */
      if (!bootedAt) bootedAt = sample.at;
      rec.booted = sample;
      if (sample.at - bootedAt > 300) clearInterval(timer);
    }, 5);
  };
  install();
})();`;

/* --------------------------------------------------------------- chromium */
async function launchChromium() {
	const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-cursor-blink-'));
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
		if (line) stderrLines.push(line.slice(0, 300));
	});
	const port = await waitDevToolsPort(profileDir, 20000);
	const target = await waitPageTarget(port, 10000);
	const cdp = await connectCdp(target.webSocketDebuggerUrl);
	const pageErrors = [];
	const consoleLines = [];
	cdp.on('Runtime.consoleAPICalled', (params) => {
		const line = '[' + (params.type || 'log') + '] ' +
			(params.args || []).map((a) => a.value !== undefined ? a.value : a.description || a.type).join(' ');
		consoleLines.push(line);
		if (params.type === 'error') console.error('[page:error] ' + line.slice(0, 600));
	});
	cdp.on('Runtime.exceptionThrown', (params) => {
		const detail = params.exceptionDetails || {};
		const line = '[page:exception] ' + (detail.exception?.description || detail.text || 'uncaught');
		pageErrors.push(line);
		console.error(line.slice(0, 1200));
	});
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');
	await cdp.send('Performance.enable');
	await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORDER });
	return {
		child, cdp, profileDir, pageErrors, consoleLines, stderrLines,
		async close() {
			cdp.close();
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			await sleep(150);
			await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/* ------------------------------------------------------- cursor cell probes */
async function pageCursor(cdp) {
	const value = await evalInPage(cdp,
		'(() => (window.__C6OS && window.__C6OS.cursor ? window.__C6OS.cursor() : null))()');
	return value && typeof value === 'object' ? value : { missing: true };
}

/* Viewport rect of the rendered cursor cell, plus which visual kind it is
 * (xterm puts xterm-cursor-block/-bar/-underline/-outline on the cell). */
async function cursorCell(cdp) {
	return evalInPage(cdp, `(() => {
		const el = document.querySelector('.xterm-cursor');
		if (!el) return { found: false };
		const r = el.getBoundingClientRect();
		const cls = String(el.className || '');
		return {
			found: true,
			x: r.x, y: r.y, width: r.width, height: r.height,
			cls,
			blinkClass: /\\bxterm-cursor-blink\\b/.test(cls),
			outline: /\\bxterm-cursor-outline\\b/.test(cls),
			block: /\\bxterm-cursor-block\\b/.test(cls),
		};
	})()`);
}

/* One clipped screenshot of the cursor cell, decoded to pixels.  The clip is
 * in CSS pixels; `scale: 1` keeps one image pixel per CSS pixel. */
async function captureCell(cdp, cell) {
	const x = Math.max(0, Math.floor(cell.x));
	const y = Math.max(0, Math.floor(cell.y));
	const width = Math.max(4, Math.ceil(cell.width));
	const height = Math.max(4, Math.ceil(cell.height));
	const shot = await cdp.send('Page.captureScreenshot', {
		format: 'png',
		captureBeyondViewport: false,
		clip: { x, y, width, height, scale: 1 },
	});
	return decodePng(Buffer.from(shot.data, 'base64'));
}

/* Consecutive frames `gapMs` apart.  The cell rect is re-read before every
 * frame: xterm replaces the cursor span whenever it re-renders a row, and a
 * rect cached across a re-render would sample a cell nobody paints any more.
 * The blink is a 1 s square wave (500 ms lit / 500 ms dim), so one 350 ms
 * pair can land inside a single half; the callers ask for several samples and
 * the assertions require the oscillation, not one lucky frame. */
async function sampleFrames(cdp, getCell, count, gapMs) {
	const frames = [];
	for (let i = 0; i < count; i += 1) {
		if (i) await sleep(gapMs);
		const startedAt = Date.now();
		const cell = await getCell();
		if (!cell || cell.found !== true) {
			frames.push({ at: startedAt, pixel: null, signature: null, cell: cell || null });
			continue;
		}
		const png = await captureCell(cdp, cell);
		frames.push({
			at: startedAt,
			cell: { x: Math.round(cell.x), y: Math.round(cell.y), cls: cell.cls },
			pixel: centrePixel(png),
			signature: png.data.toString('base64'),
		});
	}
	let differingPairs = 0;
	let missing = 0;
	for (let i = 1; i < frames.length; i += 1) {
		if (frames[i].signature === null || frames[i - 1].signature === null) { missing += 1; continue; }
		if (frames[i].signature !== frames[i - 1].signature) differingPairs += 1;
	}
	const pixels = frames.map((f) => f.pixel);
	const rects = frames.map((f) => (f.cell ? f.cell.x + ',' + f.cell.y : 'none'));
	return {
		frames,
		differingPairs,
		missing,
		pixels,
		rects,
		spanMs: frames[frames.length - 1].at - frames[0].at,
	};
}

function classifyFrames(pixels, lit, dim) {
	return pixels.map((px) => {
		const toLit = colourDistance(px, lit);
		const toDim = colourDistance(px, dim);
		if (toLit <= 24 && toLit <= toDim) return 'lit';
		if (toDim <= 24) return 'dim';
		return 'other';
	});
}

function transitions(states) {
	let count = 0;
	for (let i = 1; i < states.length; i += 1) if (states[i] !== states[i - 1]) count += 1;
	return count;
}

/* ------------------------------------------------------------- page states */
/* Headless Chromium reports document.hasFocus() === false even for the
 * focused element, and xterm considers the terminal focused only when its
 * textarea is focused AND document.hasFocus().  Focus emulation gives the page
 * the state of a focused foreground tab.  It has to be (re-)enabled after
 * every navigation. */
async function armFocusEmulation(cdp) {
	await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await waitFor(cdp, 'document.hasFocus()', (value) => value === true, 10000,
		'document.hasFocus() under focus emulation');
}

async function focusTerminal(cdp) {
	await armFocusEmulation(cdp);
	await evalInPage(cdp, 'window.__C6OS.focus()');
	await waitFor(cdp, '(() => ({ focus: document.hasFocus(), ' +
		'cursor: window.__C6OS ? window.__C6OS.cursor() : null }))()',
		(state) => !!state && state.focus === true && !!state.cursor && state.cursor.focused === true,
		10000, 'the focused terminal');
}

/* With focus emulation on, Chromium keeps the page "active" and
 * Page.setWebLifecycleState cannot hide it; with it off, freezing is the
 * documented route to document.visibilityState === 'hidden'.  Showing the
 * page again is done by turning focus emulation back on, which also restores
 * the foreground state blinking needs. */
async function setPageHidden(cdp) {
	await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
	await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
	await waitFor(cdp, 'document.visibilityState', (value) => value === 'hidden', 10000,
		'document.visibilityState === "hidden"');
}

async function setPageVisible(cdp) {
	await cdp.send('Page.setWebLifecycleState', { state: 'active' });
	await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await waitFor(cdp, 'document.visibilityState', (value) => value === 'visible', 10000,
		'document.visibilityState === "visible"');
}

/* ------------------------------------------------------------- cost probes */
async function performanceMetrics(cdp) {
	const result = await cdp.send('Performance.getMetrics');
	const metrics = {};
	for (const entry of result.metrics || []) metrics[entry.name] = entry.value;
	return metrics;
}

/* An idle window: only the cursor can be animating, nothing else changes.
 * `settleMs` lets the renders caused by the preceding echo phase (xterm paints
 * output on the next frame) quiesce before the counters are sampled; the window
 * is about steady-state idle, and a 60 Hz blink would still show ~45*60
 * recalcs in it. */
async function idleWindow(cdp, windowMs, settleMs = 750) {
	if (settleMs > 0) await sleep(settleMs);
	const before = await performanceMetrics(cdp);
	const startedAt = Date.now();
	await sleep(windowMs);
	const after = await performanceMetrics(cdp);
	const wallMs = Date.now() - startedAt;
	const delta = (name) => (after[name] || 0) - (before[name] || 0);
	const taskSeconds = delta('TaskDuration');
	const per = (value) => (wallMs > 0 ? (value * 1000) / wallMs : 0);
	return {
		wallMs,
		taskSeconds,
		cpuPct: per(taskSeconds * 1000),
		scriptSeconds: delta('ScriptDuration'),
		recalcStyle: delta('RecalcStyleCount'),
		layoutCount: delta('LayoutCount'),
		recalcStyleSeconds: delta('RecalcStyleDuration'),
		layoutSeconds: delta('LayoutDuration'),
		perSecond: {
			cpuPct: per(taskSeconds * 1000),
			recalcStyle: per(delta('RecalcStyleCount')),
			layout: per(delta('LayoutCount')),
		},
	};
}

/* Keystroke -> echo round trip: the byte goes through the SAB into c6os's tty
 * line discipline and comes back through the Worker and the page's drain
 * timer, so this is the latency a user sees.  Measured inside one evaluate()
 * so the harness cannot add to it. */
function echoLatencyScript(samples) {
	return `(async () => {
		const out = [];
		const waitForGrowth = (before) => new Promise((resolve) => {
			const id = setInterval(() => {
				if (window.__C6OS.termText().length > before) { clearInterval(id); resolve(); }
			}, 1);
		});
		for (let i = 0; i < ${samples}; i += 1) {
			const before = window.__C6OS.termText().length;
			const t0 = performance.now();
			window.__C6OS.type('x');
			await waitForGrowth(before);
			out.push(performance.now() - t0);
			const beforeBackspace = window.__C6OS.termText().length;
			window.__C6OS.type('\\u007f');
			await waitForGrowth(beforeBackspace);
		}
		return out;
	})()`;
}

function stats(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
	return {
		n: sorted.length,
		min: sorted[0],
		median: pick(0.5),
		p95: pick(0.95),
		max: sorted[sorted.length - 1],
		mean: sorted.reduce((a, b) => a + b, 0) / (sorted.length || 1),
	};
}

/* --------------------------------------------------------------------- run */
async function main() {
	let server = null;
	let browser = null;
	let fixture = null;
	const failures = [];
	const measurements = {};
	const report = (line) => { if (!opt.quiet) console.log('  ' + line); };
	const fail = (message) => { failures.push(message); console.error('[check-cursor-blink] FAIL: ' + message); };
	const check = (ok, message, detail) => {
		if (!ok) fail(message + (detail === undefined ? '' : ' (' + JSON.stringify(detail) + ')'));
		return ok;
	};

	const cleanup = async () => {
		if (fixture && fixture.cleanup) await fixture.cleanup().catch(() => {});
		if (browser) await browser.close();
		if (server) await server.close();
	};

	const shellState = `(() => ({
		api: !!(window.__C6OS && window.__C6OS.cursor),
		ready: !!(window.__C6OS_load && window.__C6OS_load.phase === 'ready'),
		termBytes: window.__C6OS ? window.__C6OS.termText().length : 0,
		probe: window.__C6OS_cursorProbe || null,
	}))()`;

	try {
		await fsp.access(opt.chromium, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + opt.chromium);
		});
		ensureDist();
		for (const [name, file] of Object.entries({
			page: path.join(opt.dist, 'index.html'),
			stagedPage: path.join(opt.dist, 'web', 'page.js'),
			kernel: path.join(opt.dist, 'c6os', 'build', 'wasm-load', 'c6os.wasm'),
			guest: path.join(opt.dist, 'build', 'busybox-sh-uya.wasm'),
			image: path.join(opt.dist, 'image', 'image.bin'),
		})) {
			if (!existsSync(file)) throw new Error('staged asset missing (' + name + '): ' + file);
		}
		if (!readFileSync(path.join(opt.dist, 'web', 'page.js')).equals(readFileSync(SRC_PAGE))) {
			throw new Error('staged web/page.js is not ' + rel(SRC_PAGE));
		}

		/* The reboot leg uploads a real (tiny) firmware container, produced by
		 * the same packer the user's `.c6img` comes from. */
		if (!opt.quiet) log('building the tiny firmware fixture for the reboot leg');
		const { buildTinyFirmware } = await import(
			new URL('../../web/x64-alpine/tests/image-upload-fixture.mjs', import.meta.url).href);
		fixture = await buildTinyFirmware();
		measurements.fixtureBytes = fixture.bytes.byteLength;

		server = await startStaticServer({ root: opt.dist, prefix: '/c6os' });
		if (!opt.quiet) log('server: ' + server.url + ' -> ' + rel(opt.dist));
		browser = await launchChromium();
		const { cdp } = browser;
		const pageUrl = server.url + 'index.html';

		/* A failed pixel assertion is hard to argue about in text, so keep the
		 * last frame of a red run next to the other test artifacts. */
		const saveFailureShot = async () => {
			try {
				const shot = await cdp.send('Page.captureScreenshot',
					{ format: 'png', captureBeyondViewport: false });
				const file = path.join(REPO, 'build', 'x64-alpine-tests',
					'check-cursor-blink-fail.png');
				await fsp.mkdir(path.dirname(file), { recursive: true });
				await fsp.writeFile(file, Buffer.from(shot.data, 'base64'));
				log('failure screenshot: ' + rel(file));
				log('page console (last lines): ' + JSON.stringify(browser.consoleLines.slice(-12)));
			} catch { /* the browser may already be gone */ }
		};

		/* ---- 1. boot: focus the shell, then read the recorded pre-boot ---- */
		await cdp.send('Page.navigate', { url: pageUrl });
		await waitFor(cdp, shellState,
			(s) => !!s && s.ready === true && s.termBytes > 0, 120000, 'the shell prompt');
		await focusTerminal(cdp);
		/* xterm paints the prompt row on the next frame after the guest bytes
		 * arrive; sampling before that would photograph an empty cell. */
		await waitFor(cdp, `(() => ({
			screen: window.__C6OS.screenText(),
			cursor: window.__C6OS.cursor(),
			cells: document.querySelectorAll('.xterm-cursor').length,
		}))()`,
		(s) => !!s && typeof s.screen === 'string' && /#\s*$/.test(s.screen) &&
			!!s.cursor && s.cells > 0,
		30000, 'the rendered shell prompt');

		/* The recorder keeps sampling for a moment after the first guest byte,
		 * so read it now, not at the instant the shell appeared. */
		const preProbe = (await evalInPage(cdp, 'window.__C6OS_cursorProbe || null')) || {};
		measurements.preBoot = {
			first: preProbe.preBootFirst || null,
			last: preProbe.preBoot || null,
			booted: preProbe.booted || null,
			samples: preProbe.samples,
		};
		report('pre-boot last snapshot: ' + JSON.stringify(preProbe.preBoot));
		if (check(!!preProbe.preBoot,
			'the pre-boot state was never observed (the page exposes no ' +
			'window.__C6OS.cursor() probe, or the shell existed before the ' +
			'recorder could sample)', Object.keys(preProbe))) {
			const pre = preProbe.preBoot;
			check(pre.loaderShown === true, 'the boot overlay was not up before the shell existed', pre);
			check(pre.cursor.blink === false,
				'cursorBlink is on before the guest shell exists', pre.cursor);
			check(pre.cursor.blinkAllowed === true,
				'the blink policy is disabled (only ?noblink=1 may do that)', pre.cursor);
			check(pre.cursor.bootDone === false,
				'bootDone was already true in the pre-boot snapshot', pre.cursor);
			check(pre.cursor.focused === false,
				'the terminal was focused before the shell existed', pre.cursor);
			check(pre.blinkCells === 0,
				'a cursor cell is blinking before the shell exists', pre.cellCls);
			check(!/xterm-helper-textarea/.test(pre.activeCls),
				'the terminal textarea had focus before the shell existed', pre.activeCls);
			/* Before the first guest byte xterm has usually not painted a
			 * cursor cell at all (the screen is blank) - the strongest form
			 * of "not blinking".  If it has, the cell must be the inactive
			 * outline xterm draws for an unfocused terminal. */
			if (pre.cells === 0) {
				report('pre-boot: no cursor cell painted yet (blank screen)');
			} else {
				check(pre.outlineCells > 0 && !/xterm-cursor-blink/.test(pre.cellCls),
					'the pre-boot cursor is not drawn in the inactive outline style', pre.cellCls);
			}
		}
		check(!!preProbe.booted && preProbe.booted.cursor.blink === true,
			'the post-boot snapshot does not have cursorBlink on',
			preProbe.booted && preProbe.booted.cursor);
		check(!!preProbe.booted && preProbe.booted.blinkCells > 0 &&
			/xterm-cursor-blink/.test(preProbe.booted.cellCls),
			'the post-boot cursor cell has no blink animation',
			preProbe.booted && preProbe.booted.cellCls);

		/* ---- 2. shell prompt: focused + visible => blinking ------------- */
		const bootCursor = await pageCursor(cdp);
		measurements.boot = { cursor: bootCursor };
		report('after boot: cursor=' + JSON.stringify(bootCursor));
		check(bootCursor.blink === true, 'cursorBlink is not on after finishBoot', bootCursor);
		check(bootCursor.animated === true, 'the cursor cell has no blink animation', bootCursor);
		check(bootCursor.inactiveStyle === 'outline',
			'cursorInactiveStyle is not the explicit outline', bootCursor.inactiveStyle);
		const lit = parseColour(bootCursor.colour);
		const dim = parseColour(bootCursor.background);
		check(!!lit && !!dim, 'the page did not report the theme cursor/background colours',
			{ colour: bootCursor.colour, background: bootCursor.background });

		let cell = await cursorCell(cdp);
		check(cell.found === true, 'no .xterm-cursor element is rendered after boot');
		const focusRun = await sampleFrames(cdp, () => cursorCell(cdp), 9, 350);
		const focusStates = classifyFrames(focusRun.pixels, lit, dim);
		measurements.focusRun = {
			cell: { x: cell.x, y: cell.y, w: cell.width, h: cell.height },
			states: focusStates,
			pixels: focusRun.pixels,
			differingPairs: focusRun.differingPairs,
			transitions: transitions(focusStates),
			spanMs: focusRun.spanMs,
			cls: cell.cls,
		};
		report('focused: cell ' + JSON.stringify(measurements.focusRun.cell) +
			' rects=' + focusRun.rects.join(' ') +
			' states=' + focusStates.join(',') +
			' pixels=' + JSON.stringify(focusRun.pixels) +
			' pairs-differ=' + focusRun.differingPairs +
			' over ' + focusRun.spanMs + ' ms');
		check(focusRun.missing === 0, 'the cursor cell disappeared between frames',
			focusRun.rects);
		check(focusRun.differingPairs >= 2,
			'the cursor cell did not change between screenshots ~350 ms apart ' +
			'(is blink still off?): ' + focusRun.differingPairs + ' differing pairs of ' +
			(focusRun.frames.length - 1), focusRun.pixels);
		check(focusStates.includes('lit') && focusStates.includes('dim'),
			'the cursor cell never showed both the lit and the dim state: ' +
			focusStates.join(',') + ' (pixels ' + JSON.stringify(focusRun.pixels) + ')');
		const litPixels = focusRun.pixels.filter((px, i) => focusStates[i] === 'lit');
		if (lit && litPixels.length) {
			const worst = Math.max(...litPixels.map((px) => colourDistance(px, lit)));
			measurements.litColour = { theme: lit, observed: litPixels[0], worstDistance: worst };
			check(worst <= 24,
				'the lit cursor cell is not the theme cursor colour ' + fmtRgb(lit) +
				' (worst distance ' + worst.toFixed(1) + '): ' +
				JSON.stringify(litPixels.slice(0, 3)));
		}
		check(focusRun.spanMs >= 2000,
			'the blink sample window is too short to prove an animation', focusRun.spanMs);

		/* ---- 3. guest output must not leave the blink off --------------- */
		await evalInPage(cdp, 'window.__C6OS.focus()');
		const beforeEcho = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'echo blink-ok\r');
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => String(t || '').slice(beforeEcho).split(/\r?\n/)
				.some((line) => line.trim() === 'blink-ok'),
			30000, 'the guest output after the keystrokes');
		cell = await cursorCell(cdp);
		const afterOutputRun = await sampleFrames(cdp, () => cursorCell(cdp), 7, 350);
		const afterOutputStates = classifyFrames(afterOutputRun.pixels, lit, dim);
		measurements.afterOutput = {
			states: afterOutputStates,
			pixels: afterOutputRun.pixels,
			cell: cell,
			differingPairs: afterOutputRun.differingPairs,
			transitions: transitions(afterOutputStates),
		};
		report('after guest output: states=' + afterOutputStates.join(',') +
			' pixels=' + JSON.stringify(afterOutputRun.pixels) +
			' cell=' + JSON.stringify(cell) +
			' pairs-differ=' + afterOutputRun.differingPairs);
		check(afterOutputRun.differingPairs >= 2,
			'the cursor stopped blinking after the guest wrote output',
			afterOutputRun.differingPairs);
		const afterOutputCursor = await pageCursor(cdp);
		check(afterOutputCursor.blink === true && afterOutputCursor.animated === true,
			'the guest output path left the blink off', afterOutputCursor);

		/* ---- 4. unfocused => inactive style, static for 700 ms --------- */
		await evalInPage(cdp, `(() => {
			if (document.activeElement && typeof document.activeElement.blur === 'function') {
				document.activeElement.blur();
			}
			return true;
		})()`);
		await waitFor(cdp, 'window.__C6OS.cursor()',
			(c) => !!c && c.focused === false, 10000, 'the blurred terminal');
		const blurredCursor = await pageCursor(cdp);
		const blurredCell = await cursorCell(cdp);
		measurements.blurred = { cursor: blurredCursor, cell: blurredCell };
		report('blurred: cursor=' + JSON.stringify(blurredCursor) +
			' cell.cls=' + blurredCell.cls);
		check(blurredCursor.blink === true,
			'blurring the terminal changed the blink policy (it must stay armed)',
			blurredCursor);
		check(blurredCell.outline === true,
			'the unfocused cursor is not the inactive outline style', blurredCell.cls);
		const blurredRun = await sampleFrames(cdp, () => cursorCell(cdp), 3, 350);
		measurements.blurredRun = {
			pixels: blurredRun.pixels,
			differingPairs: blurredRun.differingPairs,
			spanMs: blurredRun.spanMs,
		};
		report('blurred: pixels=' + JSON.stringify(blurredRun.pixels) +
			' pairs-differ=' + blurredRun.differingPairs + ' over ' + blurredRun.spanMs + ' ms');
		check(blurredRun.spanMs >= 650,
			'the unfocused sample window is shorter than 700 ms', blurredRun.spanMs);
		check(blurredRun.differingPairs === 0,
			'the unfocused cursor cell changed (it must be static)', blurredRun.pixels);
		await focusTerminal(cdp);

		/* ---- 5. hidden page: no blink, no repaint timer ---------------- */
		await setPageHidden(cdp);
		const hiddenCursor = await pageCursor(cdp);
		measurements.hidden = { cursor: hiddenCursor };
		report('hidden: cursor=' + JSON.stringify(hiddenCursor));
		check(hiddenCursor.visible === false, 'the page does not report itself hidden', hiddenCursor);
		check(hiddenCursor.blink === false,
			'cursorBlink is still on while the page is hidden ' +
			'(a background tab would keep the repaint timer)', hiddenCursor);
		const hiddenCell = await cursorCell(cdp);
		const hiddenRun = await sampleFrames(cdp, () => cursorCell(cdp), 3, 350);
		measurements.hiddenRun = {
			pixels: hiddenRun.pixels,
			differingPairs: hiddenRun.differingPairs,
			spanMs: hiddenRun.spanMs,
			cell: hiddenCell,
		};
		report('hidden: pixels=' + JSON.stringify(hiddenRun.pixels) +
			' pairs-differ=' + hiddenRun.differingPairs + ' over ' + hiddenRun.spanMs + ' ms');
		check(hiddenRun.differingPairs === 0,
			'the cursor cell still changes while the page is hidden', hiddenRun.pixels);
		if (opt.cost) {
			measurements.hiddenIdle = await idleWindow(cdp, opt.hiddenWindowMs);
			report('hidden idle: cpu=' + measurements.hiddenIdle.cpuPct.toFixed(3) + '%' +
				' styleRecalc=' + measurements.hiddenIdle.recalcStyle +
				' layout=' + measurements.hiddenIdle.layoutCount +
				' over ' + measurements.hiddenIdle.wallMs + ' ms');
			check(measurements.hiddenIdle.recalcStyle === 0 &&
				measurements.hiddenIdle.layoutCount === 0,
				'the hidden page still repaints its cursor (there is a wakeup left)',
				measurements.hiddenIdle.perSecond);
		}

		/* shown again: the blink must resume without a new boot */
		await setPageVisible(cdp);
		await focusTerminal(cdp);
		/* cursorBlink was switched off while hidden: xterm re-renders the cell
		 * with the animation on the next frame after it is armed again. */
		await waitFor(cdp, 'window.__C6OS.cursor()',
			(c) => !!c && c.animated === true, 4000, 'the restarted cursor animation')
			.catch(() => {});
		const shownCursor = await pageCursor(cdp);
		const shownCell = await cursorCell(cdp);
		measurements.shown = { cursor: shownCursor, cell: shownCell };
		report('shown again: cursor=' + JSON.stringify(shownCursor) +
			' cell.cls=' + shownCell.cls);
		check(shownCursor.blink === true,
			'the blink did not come back after the page was shown', shownCursor);
		check(shownCursor.animated === true,
			'the cursor animation did not restart after the page was shown', shownCursor);
		const shownRun = await sampleFrames(cdp, () => cursorCell(cdp), 7, 350);
		const shownStates = classifyFrames(shownRun.pixels, lit, dim);
		measurements.shownRun = { states: shownStates, differingPairs: shownRun.differingPairs };
		report('shown again: states=' + shownStates.join(',') +
			' pairs-differ=' + shownRun.differingPairs);
		check(shownRun.differingPairs >= 2,
			'the cursor did not resume blinking after the page was shown', shownRun.pixels);

		/* ---- 6. reboot (term.reset()) keeps blinking, right colour ----- */
		const uploadResult = await evalInPage(cdp, `(async () => {
			const raw = Uint8Array.from(atob('${Buffer.from(fixture.bytes).toString('base64')}'),
				(c) => c.charCodeAt(0));
			return await window.__C6OS.upload(raw, 'tiny.c6img.gz');
		})()`);
		measurements.upload = uploadResult;
		report('reboot upload: ' + JSON.stringify(uploadResult));
		check(!!uploadResult && uploadResult.ok === true,
			'the firmware upload (the reboot path) was rejected', uploadResult);
		/* stopWorker() ran term.reset() and cleared the transcript; the new
		 * guest boots from the uploaded image and writes a fresh prompt. */
		await waitFor(cdp, `(() => ({
			termBytes: window.__C6OS.termText().length,
			cursor: window.__C6OS.cursor(),
		}))()`,
		(s) => !!s && s.termBytes > 0 && !!s.cursor,
		120000, 'the rebooted guest prompt');
		await focusTerminal(cdp);
		const rebootCursor = await pageCursor(cdp);
		const rebootCell = await cursorCell(cdp);
		measurements.reboot = { cursor: rebootCursor, cell: rebootCell };
		report('after reboot: cursor=' + JSON.stringify(rebootCursor) +
			' cell.cls=' + rebootCell.cls);
		check(rebootCursor.blink === true && rebootCursor.animated === true,
			'term.reset() in the reboot path left the blink off', rebootCursor);
		const rebootRun = await sampleFrames(cdp, () => cursorCell(cdp), 7, 350);
		const rebootStates = classifyFrames(rebootRun.pixels, lit, dim);
		const rebootLit = rebootRun.pixels.filter((px, i) => rebootStates[i] === 'lit');
		measurements.rebootRun = {
			states: rebootStates,
			differingPairs: rebootRun.differingPairs,
			litPixels: rebootLit,
		};
		report('after reboot: states=' + rebootStates.join(',') +
			' pairs-differ=' + rebootRun.differingPairs +
			' lit=' + JSON.stringify(rebootLit.slice(0, 3)));
		check(rebootRun.differingPairs >= 2,
			'the cursor does not blink after the reboot', rebootRun.differingPairs);
		check(rebootStates.includes('lit') && rebootStates.includes('dim'),
			'after the reboot the cursor cell is never lit/dim: ' + rebootStates.join(','));
		if (lit && rebootLit.length) {
			const worst = Math.max(...rebootLit.map((px) => colourDistance(px, lit)));
			measurements.rebootColour = { theme: lit, observed: rebootLit[0], worstDistance: worst };
			check(worst <= 24,
				'after term.reset() the cursor cell is the wrong colour (theme ' +
				fmtRgb(lit) + ', worst distance ' + worst.toFixed(1) + '): ' +
				JSON.stringify(rebootLit.slice(0, 3)));
		}

		/* ---- 7. optional cost measurement (the price of blinking) ------ */
		if (opt.cost) {
			const measureLeg = async (label, url, expectBlink) => {
				await cdp.send('Page.navigate', { url });
				await waitFor(cdp, shellState,
					(s) => !!s && s.ready === true && s.termBytes > 0, 120000,
					'the shell prompt (' + label + ')');
				await focusTerminal(cdp);
				/* `termBytes > 0` can be true before finishBoot() has armed the
				 * blink policy, and the renderer applies `.xterm-cursor-blink` on
				 * the render that follows focus + cursorBlink=true.  Wait for the
				 * leg to be in its measured state instead of sampling a frame too
				 * early (the ?noblink=1 control must conversely settle to no
				 * animation). */
				await waitFor(cdp,
					'(() => (window.__C6OS && window.__C6OS.cursor ? window.__C6OS.cursor() : null))()',
					(c) => !!c && c.bootDone === true && (expectBlink
						? c.focused === true && c.blink === true && c.animated === true
						: c.blink === false && c.animated === false),
					10000, 'the ' + label + ' cursor state');
				const cursor = await pageCursor(cdp);
				const echoSamples = await evalInPage(cdp, echoLatencyScript(opt.echoSamples));
				const idle = await idleWindow(cdp, opt.costWindowMs);
				const echo = stats(echoSamples);
				report(label + ': cursorBlink=' + cursor.blink + ' animated=' + cursor.animated +
					' idle cpu=' + idle.cpuPct.toFixed(3) + '%' +
					' styleRecalc=' + idle.recalcStyle + ' layout=' + idle.layoutCount +
					' echo median=' + echo.median.toFixed(2) + ' ms' +
					' p95=' + echo.p95.toFixed(2) + ' ms' +
					' max=' + echo.max.toFixed(2) + ' ms');
				return { cursor, idle, echo, echoSamples };
			};
			measurements.costOn = await measureLeg('blink on', pageUrl, true);
			measurements.costOff = await measureLeg('blink off (?noblink=1)', pageUrl + '?noblink=1', false);
			check(measurements.costOn.cursor.blink === true &&
				measurements.costOn.cursor.animated === true,
				'the blink-on cost leg was not actually blinking', measurements.costOn.cursor);
			check(measurements.costOff.cursor.blink === false,
				'the ?noblink=1 control still had cursorBlink on', measurements.costOff.cursor);
			measurements.costDelta = {
				cpuPct: measurements.costOn.idle.cpuPct - measurements.costOff.idle.cpuPct,
				recalcStylePerSecond: measurements.costOn.idle.perSecond.recalcStyle -
					measurements.costOff.idle.perSecond.recalcStyle,
				echoMedianMs: measurements.costOn.echo.median - measurements.costOff.echo.median,
				echoP95Ms: measurements.costOn.echo.p95 - measurements.costOff.echo.p95,
				echoMaxMs: measurements.costOn.echo.max - measurements.costOff.echo.max,
			};
			/* Budget: an idle, focused terminal must not pay for the blink.
			 * xterm 6 used to animate the cursor cell's background-color/color
			 * per frame (~60 style recalcs/s, ~10 CPU points); a
			 * compositor-only blink costs no main-thread style work.  The
			 * thresholds are deliberately the honest ones from the task:
			 *   - style recalcs while idle <= 2 per 45 s (scaled to the actual
			 *     window, so the 5-minute default is just as meaningful);
			 *   - CPU (TaskDuration) delta vs the ?noblink=1 control <= 0.3
			 *     points.  A 60 Hz blink is ~10 points and fails loudly. */
			const recalcBudgetPer45s = 2;
			const recalcBudget = Math.max(recalcBudgetPer45s,
				Math.ceil((opt.costWindowMs / 45000) * recalcBudgetPer45s));
			check(measurements.costOn.idle.recalcStyle <= recalcBudget,
				'the idle blink still recalculates style ' +
				measurements.costOn.idle.recalcStyle + ' times in ' +
				Math.round(measurements.costOn.idle.wallMs) + ' ms (budget ' +
				recalcBudget + ', i.e. <= 2 per 45 s): the cursor animation is ' +
				'back on the main thread', measurements.costOn.idle.perSecond);
			check(measurements.costDelta.cpuPct <= 0.3,
				'blinking an idle terminal costs ' +
				measurements.costDelta.cpuPct.toFixed(3) + ' CPU points over the ' +
				'?noblink=1 control (budget 0.3)', measurements.costDelta);
		}

		/* ---- report ---------------------------------------------------- */
		if (!opt.quiet) {
			console.log('');
			console.log('MEASURED');
			console.log('  pre-boot (last snapshot with no shell): cursor=' +
				JSON.stringify(measurements.preBoot.last && measurements.preBoot.last.cursor) +
				' cell.cls=' + (measurements.preBoot.last && measurements.preBoot.last.cellCls));
			console.log('  focused+visible: cell ' + JSON.stringify(measurements.focusRun.cell) +
				' states=' + measurements.focusRun.states.join(',') +
				' differing-pairs=' + measurements.focusRun.differingPairs +
				' transitions=' + measurements.focusRun.transitions +
				' over ' + measurements.focusRun.spanMs + ' ms, cls=' + measurements.focusRun.cls);
			console.log('  lit colour: ' + JSON.stringify(measurements.litColour));
			console.log('  unfocused: ' + measurements.blurredRun.differingPairs +
				' differing pairs over ' + measurements.blurredRun.spanMs + ' ms, cls=' +
				measurements.blurred.cell.cls);
			console.log('  hidden: ' + measurements.hiddenRun.differingPairs +
				' differing pairs over ' + measurements.hiddenRun.spanMs + ' ms, cursorBlink=' +
				measurements.hidden.cursor.blink);
			console.log('  shown again: ' + measurements.shownRun.differingPairs +
				' differing pairs, cursorBlink=' + measurements.shown.cursor.blink);
			console.log('  reboot: ' + measurements.rebootRun.differingPairs +
				' differing pairs, colour=' + JSON.stringify(measurements.rebootColour));
			if (opt.cost) {
				const on = measurements.costOn.idle;
				const off = measurements.costOff.idle;
				console.log('  cost, blink ON  (' + opt.costWindowMs + ' ms): cpu=' +
					on.cpuPct.toFixed(3) + '% task=' + on.taskSeconds.toFixed(3) + ' s' +
					' styleRecalc=' + on.recalcStyle + ' (' +
					on.perSecond.recalcStyle.toFixed(2) + '/s) layout=' + on.layoutCount +
					' (' + on.perSecond.layout.toFixed(2) + '/s)');
				console.log('  cost, blink OFF (' + opt.costWindowMs + ' ms): cpu=' +
					off.cpuPct.toFixed(3) + '% task=' + off.taskSeconds.toFixed(3) + ' s' +
					' styleRecalc=' + off.recalcStyle + ' (' +
					off.perSecond.recalcStyle.toFixed(2) + '/s) layout=' + off.layoutCount +
					' (' + off.perSecond.layout.toFixed(2) + '/s)');
				console.log('  cost delta: cpu=' + measurements.costDelta.cpuPct.toFixed(3) +
					' points, styleRecalc=' +
					measurements.costDelta.recalcStylePerSecond.toFixed(2) + '/s');
				console.log('  keystroke echo: on median ' +
					measurements.costOn.echo.median.toFixed(2) + ' ms / p95 ' +
					measurements.costOn.echo.p95.toFixed(2) + ' ms / max ' +
					measurements.costOn.echo.max.toFixed(2) + ' ms; off median ' +
					measurements.costOff.echo.median.toFixed(2) + ' ms / p95 ' +
					measurements.costOff.echo.p95.toFixed(2) + ' ms / max ' +
					measurements.costOff.echo.max.toFixed(2) + ' ms');
				console.log('  keystroke echo delta (on - off): median ' +
					measurements.costDelta.echoMedianMs.toFixed(2) + ' ms, p95 ' +
					measurements.costDelta.echoP95Ms.toFixed(2) + ' ms, max ' +
					measurements.costDelta.echoMaxMs.toFixed(2) + ' ms');
				console.log('  hidden idle  (' + opt.hiddenWindowMs + ' ms): cpu=' +
					measurements.hiddenIdle.cpuPct.toFixed(3) + '% styleRecalc=' +
					measurements.hiddenIdle.recalcStyle + ' layout=' +
					measurements.hiddenIdle.layoutCount);
			}
			console.log('');
		}
		if (browser.pageErrors.length) {
			fail('page exceptions: ' + browser.pageErrors.slice(0, 3).join(' | '));
		}
		if (failures.length) {
			await saveFailureShot();
			process.exitCode = 1;
			return;
		}
		log('all assertions passed');
		console.log('PASS: chromium /c6os/ cursor blink (focused, unfocused, hidden, reboot)');
	} finally {
		await cleanup();
	}
}

main().catch(async (err) => {
	console.error('[check-cursor-blink] FAIL: ' + ((err && (err.stack || err.message)) || err));
	process.exit(1);
});