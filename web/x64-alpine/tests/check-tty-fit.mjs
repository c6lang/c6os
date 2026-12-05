#!/usr/bin/env node
/*
 * check-tty-fit.mjs — headless Chromium acceptance for "the xterm fills the
 * page and the guest TTY follows it".
 *
 * The page used to pin xterm to 100x30 (`index.html` cols/rows), so on a
 * normal viewport only a small block of the page was used and the guest was
 * told the same wrong size through the SAB COLS/ROWS words (the x64 adapter
 * answers TIOCGWINSZ from them).  page.js now fits the terminal to the real
 * #term box after open() and before the Worker starts, and re-fits on window
 * resize / after the font loads.
 *
 * Proves, in a real browser against the staged /c6os/ tree:
 *   - booting at 640x480 gives a *fitted* size (not the 100x30 fallback) and
 *     the page still reaches the interactive guest prompt;
 *   - status().cols/rows, the SAB COLS/ROWS words and the guest's own
 *     TIOCGWINSZ read-back agree.  The lifted guest has no `stty` applet, so
 *     the read-back is the first frame of BusyBox `top`, which queries
 *     ioctl(TIOCGWINSZ) and truncates every painted line to cols-1 and stops
 *     painting at the row count (at 20x5 it paints exactly 5 lines, the
 *     longest being 19 chars);
 *   - a 1600x900 viewport fits >= 120 cols / >= 30 rows, and the cell count
 *     equals floor(box / cell) exactly (the terminal really fills the box);
 *   - window.__C6OS.resize(80,24) is honoured by status, the SAB and the
 *     guest (manual override survives until the next window resize);
 *   - shrinking back to 640x480 re-fits down and the guest still works;
 *   - an absurd 120x100 viewport clamps to the documented floor 20x5.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-tty-fit.mjs [--dist DIR] [--no-build]
 * Env:
 *   C6OS_DIST            staged tree to serve (default web/dist)
 *   C6OS_SKIP_BUILD=1    do not run tools/wasm-browser/build-x64-alpine.mjs
 *   CHROMIUM             chromium binary (default /usr/bin/chromium)
 *   C6OS_PAGE_TIMEOUT_MS guest-boot timeout (default 300000)
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/ tty fitted to the page (cols/rows follow the viewport)
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let DIST = process.env.C6OS_DIST
	? path.resolve(process.env.C6OS_DIST)
	: path.join(REPO, 'web', 'dist');
let NO_BUILD = process.env.C6OS_SKIP_BUILD === '1';
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') DIST = path.resolve(args[++i]);
	else if (args[i] === '--no-build') NO_BUILD = true;
	else throw new Error('unknown argument: ' + args[i]);
}
const BUILD_SCRIPT = path.join(REPO, 'tools', 'wasm-browser', 'build-x64-alpine.mjs');
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 300000);

/* The page fit clamps to these; the test recomputes the same box/cell math
 * to prove the terminal fills the container instead of a fixed 100x30. */
const FIT_MIN_COLS = 20;
const FIT_MAX_COLS = 300;
const FIT_MIN_ROWS = 5;
const FIT_MAX_ROWS = 120;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[tty-fit]', ...a);
const clampInt = (value, lo, hi) => Math.max(lo, Math.min(hi, Math.floor(Number(value) || 0)));

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

function stageDist() {
	if (NO_BUILD) return;
	log('staging ' + DIST + ' with ' + path.basename(BUILD_SCRIPT));
	const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--root', DIST, '--quiet'], {
		cwd: REPO,
		encoding: 'utf8',
	});
	if (res.status !== 0) {
		throw new Error('dist staging failed (' + res.status + '):\n' +
			String(res.stdout || '').slice(-2000) + '\n' + String(res.stderr || '').slice(-2000));
	}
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
		} catch { /* context may be loading */ }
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

/* Everything the fit touches, measured in the page: the reported size, the
 * SAB words behind TIOCGWINSZ, the renderer cell metrics and the #term box,
 * plus the cols/rows an exact fit of that box would produce. */
const GEOMETRY_EXPR = `(() => {
	const s = window.__C6OS.status();
	const el = document.getElementById('term');
	const cs = getComputedStyle(el);
	const boxW = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
	const boxH = el.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
	const cw = (s.cell && s.cell.w) || 0;
	const ch = (s.cell && s.cell.h) || 0;
	return {
		cols: s.cols, rows: s.rows,
		sabCols: s.sabCols, sabRows: s.sabRows, resizeSeq: s.resizeSeq,
		cellW: cw, cellH: ch, boxW, boxH,
		expectCols: cw > 0 ? Math.floor(boxW / cw) : 0,
		expectRows: ch > 0 ? Math.floor(boxH / ch) : 0,
		innerW: window.innerWidth, innerH: window.innerHeight,
		state: s.state, stage: s.stage,
	};
})()`;

async function geometry(cdp) {
	return evalInPage(cdp, GEOMETRY_EXPR);
}

/* Wait until the reported size and the SAB words stop moving (the fit is
 * debounced), then hand back the settled measurement. */
async function settleGeometry(cdp, label, timeoutMs = 20000) {
	const deadline = Date.now() + timeoutMs;
	let prev = null;
	while (Date.now() < deadline) {
		const g = await geometry(cdp);
		if (prev && g &&
			g.cols === prev.cols && g.rows === prev.rows &&
			g.sabCols === prev.sabCols && g.sabRows === prev.sabRows &&
			g.boxW === prev.boxW && g.boxH === prev.boxH) {
			return g;
		}
		prev = g;
		await sleep(150);
	}
	throw new Error('geometry did not settle (' + label + '); last=' + JSON.stringify(prev));
}

async function setViewport(cdp, width, height) {
	await cdp.send('Emulation.setDeviceMetricsOverride', {
		width, height, deviceScaleFactor: 1, mobile: false,
	});
	/* A real browser fires resize for a viewport change; dispatch one too so
	 * the page's debounced re-fit is not at the mercy of headless emulation. */
	await evalInPage(cdp, "window.dispatchEvent(new Event('resize'))");
	log(`viewport -> ${width}x${height}`);
}

/* Type one guest command through the same path a user's keyboard takes
 * (xterm onData -> SAB IN ring -> c6os tty -> guest read(2)) and return the
 * ANSI-stripped transcript of its echo + output + next prompt. */
async function guestCommand(cdp, command, timeoutMs = 90000) {
	const from = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
	await evalInPage(cdp, 'window.__C6OS.focus()');
	await typeText(cdp, command + '\r');
	const text = await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
		(t) => {
			const plain = stripAnsi(String(t || ''));
			const lines = plain.split(/\r?\n/);
			let i = lines.length - 1;
			while (i >= 0 && lines[i].trim() === '') i -= 1;
			/* done when the shell has printed the next prompt below output */
			return i > 0 && /^#\s*$/.test(lines[i]);
		}, timeoutMs, 'guest command "' + command + '"');
	return stripAnsi(String(text || ''));
}

/* BusyBox `top` is the guest's own TIOCGWINSZ read-back (the lifted image has
 * no stty applet): it sizes every painted line to cols-1 and stops painting at
 * the row count.  Type `top`, grab the first complete frame, quit. */
async function topFrame(cdp) {
	const from = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
	await evalInPage(cdp, 'window.__C6OS.focus()');
	await typeText(cdp, 'top\r');
	await sleep(1500);
	const raw = String(await evalInPage(cdp, `window.__C6OS.termText().slice(${from})`) || '');
	await typeText(cdp, 'q');
	await sleep(400);
	await waitFor(cdp, `window.__C6OS.termText().slice(${from})`,
		(t) => /#\s*$/.test(stripAnsi(String(t || '')).replace(/\s+$/, '')),
		20000, 'guest prompt after top');
	/* frames[0] is the echoed command; frames[1] is the first painted frame. */
	const frames = raw.split('\x1b[H');
	const frame = frames.length > 1 ? frames[1] : frames[0];
	const lines = frame
		.split(/\r\n|\r|\n/)
		.map((l) => stripAnsi(l).replace(/\s+$/, ''))
		.filter((l) => l.trim() !== '');
	return {
		lines,
		count: lines.length,
		maxLen: lines.reduce((m, l) => Math.max(m, l.length), 0),
	};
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
		stageDist();
		server = await startPagesServer({ port: 0, root: DIST, prefix: '/c6os', quiet: false });
		log('server: ' + server.url + ' -> ' + DIST);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-tty-fit-chromium-'));
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync', '--disable-extensions',
			'--mute-audio', '--no-proxy-server', '--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
			'--window-size=1600,900', '--remote-allow-origins=*',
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

		/* ---- phase 1: a small viewport still boots, with a fitted size --- */
		await setViewport(cdp, 640, 480).catch(() => {
			/* Emulation needs a loaded document in some Chromium builds; the
			 * --window-size flag still gives a usable viewport. */
			log('Emulation.setDeviceMetricsOverride before navigate failed; using --window-size');
		});
		const url = server.url;
		await cdp.send('Page.navigate', { url });
		log('navigated ' + url);
		await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.crossOriginIsolated === true &&
				(s.stage === 'running' || s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'cross-origin isolated guest running at 640x480');
		await waitFor(cdp, 'window.__C6OS.termText()', (t) => /(^|\n)# /.test(String(t || '')),
			TIMEOUT_MS, 'interactive guest prompt at 640x480');
		await setViewport(cdp, 640, 480);
		const small = await settleGeometry(cdp, 'boot at 640x480');
		log('boot geometry: ' + JSON.stringify(small));

		if (small.innerW > 760 || small.innerH > 560) {
			log('note: viewport is ' + small.innerW + 'x' + small.innerH + ' (requested 640x480)');
		}
		if (small.cols < FIT_MIN_COLS || small.rows < FIT_MIN_ROWS) {
			failures.push('small viewport fit below the floor: ' + small.cols + 'x' + small.rows);
		}
		if (small.cols === 100 && small.rows === 30) {
			failures.push('small viewport still reports the hardcoded 100x30');
		}
		if (small.cols !== clampInt(small.expectCols, FIT_MIN_COLS, FIT_MAX_COLS) ||
			small.rows !== clampInt(small.expectRows, FIT_MIN_ROWS, FIT_MAX_ROWS)) {
			failures.push('small viewport is not an exact fit: got ' + small.cols + 'x' + small.rows +
				' expected ' + small.expectCols + 'x' + small.expectRows +
				' (cell ' + small.cellW + 'x' + small.cellH + ', box ' + small.boxW + 'x' + small.boxH + ')');
		}
		if (small.sabCols !== small.cols || small.sabRows !== small.rows) {
			failures.push('SAB COLS/ROWS ' + small.sabCols + 'x' + small.sabRows +
				' != status ' + small.cols + 'x' + small.rows + ' (boot at 640x480)');
		}
		/* The fitted size (not the 100x30 fallback) must already be in the SAB
		 * when the Worker starts: the guest's first TIOCGWINSZ says so.  At a
		 * 73-col fit BusyBox top's "CPU:" line (75 chars unpainted) is cut to
		 * 72 = cols-1, so the frame width tracks the page width. */
		const bootTop = await topFrame(cdp);
		log('guest top frame at boot: count=' + bootTop.count + ' maxLen=' + bootTop.maxLen +
			' (page ' + small.sabCols + 'x' + small.sabRows + ')');
		if (!(bootTop.count >= 4)) {
			failures.push('guest top painted only ' + bootTop.count + ' lines at boot: ' +
				JSON.stringify(bootTop.lines));
		}
		if (bootTop.maxLen > small.sabCols) {
			failures.push('guest top painted ' + bootTop.maxLen + '-char lines on a ' +
				small.sabCols + '-col page (TIOCGWINSZ not following the page)');
		}
		if (!(bootTop.maxLen >= small.sabCols - 4)) {
			failures.push('guest top lines are ' + bootTop.maxLen + ' chars on a ' +
				small.sabCols + '-col page (top did not use the page width)');
		}

		/* ---- phase 2: a large viewport fits the whole page ----------------- */
		await setViewport(cdp, 1600, 900);
		const large = await settleGeometry(cdp, '1600x900');
		log('large geometry: ' + JSON.stringify(large));
		if (!(large.cols >= 120)) failures.push('1600x900 cols=' + large.cols + ' (< 120, page not fitted)');
		if (!(large.rows >= 30)) failures.push('1600x900 rows=' + large.rows + ' (< 30, page not fitted)');
		if (large.cols !== clampInt(large.expectCols, FIT_MIN_COLS, FIT_MAX_COLS) ||
			large.rows !== clampInt(large.expectRows, FIT_MIN_ROWS, FIT_MAX_ROWS)) {
			failures.push('1600x900 is not an exact fit: got ' + large.cols + 'x' + large.rows +
				' expected ' + large.expectCols + 'x' + large.expectRows);
		}
		if (large.sabCols !== large.cols || large.sabRows !== large.rows) {
			failures.push('SAB COLS/ROWS ' + large.sabCols + 'x' + large.sabRows +
				' != status ' + large.cols + 'x' + large.rows + ' (1600x900)');
		}
		if (!(large.cols > small.cols)) {
			failures.push('window resize did not re-fit larger: ' + small.cols + ' -> ' + large.cols);
		}
		const largeTop = await topFrame(cdp);
		log('guest top frame at 1600x900: count=' + largeTop.count + ' maxLen=' + largeTop.maxLen +
			' (page ' + large.sabCols + 'x' + large.sabRows + ')');
		if (largeTop.maxLen > large.sabCols) {
			failures.push('guest top painted ' + largeTop.maxLen + '-char lines on a ' +
				large.sabCols + '-col page');
		}
		/* 75 chars of top header fit a 187-col page and did not fit the 73-col
		 * one: the guest's own width grew with the page. */
		if (!(largeTop.maxLen > bootTop.maxLen)) {
			failures.push('guest top width did not grow with the page: ' +
				bootTop.maxLen + ' -> ' + largeTop.maxLen + ' chars');
		}

		/* ---- phase 3: the manual override is honoured by page + guest ----- */
		const manual = await evalInPage(cdp, 'window.__C6OS.resize(80, 24)');
		if (!manual || manual.cols !== 80 || manual.rows !== 24) {
			failures.push('__C6OS.resize(80,24) returned ' + JSON.stringify(manual));
		}
		await sleep(300);
		const over = await geometry(cdp);
		log('after manual resize: ' + JSON.stringify(over));
		if (over.cols !== 80 || over.rows !== 24) {
			failures.push('manual resize not applied: ' + over.cols + 'x' + over.rows);
		}
		if (over.sabCols !== 80 || over.sabRows !== 24) {
			failures.push('manual resize did not reach the SAB: ' + over.sabCols + 'x' + over.sabRows);
		}
		if (!(over.resizeSeq > large.resizeSeq)) {
			failures.push('RESIZE_SEQ did not advance: ' + large.resizeSeq + ' -> ' + over.resizeSeq);
		}
		/* A 40-col manual resize puts top's header into the truncating range,
		 * so the guest read-back is numeric: every line is cols-1 = 39 wide. */
		const narrow = await evalInPage(cdp, 'window.__C6OS.resize(40, 12)');
		if (!narrow || narrow.cols !== 40 || narrow.rows !== 12) {
			failures.push('__C6OS.resize(40,12) returned ' + JSON.stringify(narrow));
		}
		await sleep(300);
		const manualTop = await topFrame(cdp);
		log('guest top frame after manual 40x12: count=' + manualTop.count +
			' maxLen=' + manualTop.maxLen);
		if (manualTop.maxLen > 40) {
			failures.push('guest top painted ' + manualTop.maxLen + '-char lines after a manual 40-col resize');
		}
		if (!(manualTop.maxLen >= 36 && manualTop.maxLen <= 39)) {
			failures.push('guest top width after the manual 40x12 is ' + manualTop.maxLen +
				' chars (expected 39 = cols-1)');
		}
		if (!(manualTop.count <= 12)) {
			failures.push('guest top painted ' + manualTop.count + ' lines after a manual 12-row resize');
		}

		/* ---- phase 4: shrinking re-fits down, the guest still works ------- */
		await setViewport(cdp, 640, 480);
		const again = await settleGeometry(cdp, 'back to 640x480');
		log('geometry after shrink: ' + JSON.stringify(again));
		if (!(again.cols < 80)) failures.push('shrink did not re-fit: cols=' + again.cols);
		if (again.sabCols !== again.cols || again.sabRows !== again.rows) {
			failures.push('SAB COLS/ROWS ' + again.sabCols + 'x' + again.sabRows +
				' != status ' + again.cols + 'x' + again.rows + ' (after shrink)');
		}
		const echo = await guestCommand(cdp, 'echo smallok');
		if (!/(^|\n)smallok\r?(\n|$)/.test(echo)) {
			failures.push('guest did not echo smallok after the shrink: ' + JSON.stringify(echo.slice(-120)));
		}

		/* ---- phase 5: the clamp floor holds on an absurd viewport --------- */
		await setViewport(cdp, 120, 100);
		const tiny = await settleGeometry(cdp, '120x100 clamp floor');
		log('geometry at 120x100: ' + JSON.stringify(tiny));
		if (tiny.cols !== FIT_MIN_COLS || tiny.rows !== FIT_MIN_ROWS) {
			failures.push('clamp floor not applied: ' + tiny.cols + 'x' + tiny.rows +
				' (expected ' + FIT_MIN_COLS + 'x' + FIT_MIN_ROWS + ')');
		}
		if (tiny.sabCols !== tiny.cols || tiny.sabRows !== tiny.rows) {
			failures.push('SAB COLS/ROWS ' + tiny.sabCols + 'x' + tiny.sabRows +
				' != status ' + tiny.cols + 'x' + tiny.rows + ' (clamped)');
		}
		/* At the 20x5 floor top paints exactly 5 lines of 19 chars: the guest
		 * reads both clamped dimensions back through TIOCGWINSZ. */
		const tinyTop = await topFrame(cdp);
		log('guest top frame at 120x100 (clamped 20x5): count=' + tinyTop.count +
			' maxLen=' + tinyTop.maxLen);
		if (tinyTop.count !== FIT_MIN_ROWS) {
			failures.push('guest top painted ' + tinyTop.count + ' lines at the ' +
				FIT_MIN_ROWS + '-row floor');
		}
		if (tinyTop.maxLen > FIT_MIN_COLS || tinyTop.maxLen < FIT_MIN_COLS - 2) {
			failures.push('guest top painted ' + tinyTop.maxLen + '-char lines at the ' +
				FIT_MIN_COLS + '-col floor (expected ' + (FIT_MIN_COLS - 1) + ')');
		}

		/* ---- page hygiene ------------------------------------------------- */
		const hud = await evalInPage(cdp, `(() => ({
			isolation: document.getElementById('isolation').textContent,
			counters: document.getElementById('counters').textContent,
			title: document.title,
			err: document.getElementById('err').style.display,
		}))()`);
		log('HUD: ' + JSON.stringify(hud));
		if (hud.err !== 'none' && hud.err !== '') {
			failures.push('#err box is showing: ' + JSON.stringify(hud.err));
		}
		/* Host logging stays off by default (index.html debug: false). */
		if (/\[c6os\]/.test(stripAnsi(await evalInPage(cdp, 'window.__C6OS.termText()')))) {
			failures.push('host [c6os] line rendered in xterm with debug off');
		}
		const hostConsole = consoleLines.filter((l) => /\[c6os-page\]|\[worker\]|\[x4d\]/.test(l));
		if (hostConsole.length) {
			failures.push('host console logging emitted with debug off: ' +
				hostConsole.slice(0, 5).join(' | '));
		}
		if (pageErrors.length) failures.push('page exceptions: ' + pageErrors.join(' | '));

		if (failures.length) throw new Error(failures.join('; '));

		console.log('--- geometry summary ---');
		console.log(JSON.stringify({
			boot_640x480: { cols: small.cols, rows: small.rows, sab: [small.sabCols, small.sabRows], top: bootTop },
			large_1600x900: { cols: large.cols, rows: large.rows, sab: [large.sabCols, large.sabRows], top: largeTop },
			manual_80x24: { cols: over.cols, rows: over.rows, sab: [over.sabCols, over.sabRows] },
			manual_40x12: { cols: narrow.cols, rows: narrow.rows, top: { count: manualTop.count, maxLen: manualTop.maxLen } },
			shrink_640x480: { cols: again.cols, rows: again.rows },
			clamp_120x100: { cols: tiny.cols, rows: tiny.rows, top: { count: tinyTop.count, maxLen: tinyTop.maxLen } },
			cell: { w: large.cellW, h: large.cellH },
			box: { w: large.boxW, h: large.boxH },
		}, null, 2));

		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR, 'check-tty-fit.log'), [
			`dist=${DIST}`,
			`url=${url}`,
			`boot_640x480=${small.cols}x${small.rows} sab=${small.sabCols}x${small.sabRows} top=${bootTop.count}lines/${bootTop.maxLen}chars`,
			`large_1600x900=${large.cols}x${large.rows} sab=${large.sabCols}x${large.sabRows} top=${largeTop.count}lines/${largeTop.maxLen}chars`,
			`manual_80x24=${over.cols}x${over.rows} sab=${over.sabCols}x${over.sabRows}`,
			`manual_40x12=${narrow.cols}x${narrow.rows} top=${manualTop.count}lines/${manualTop.maxLen}chars`,
			`shrink_640x480=${again.cols}x${again.rows}`,
			`clamp_120x100=${tiny.cols}x${tiny.rows} top=${tinyTop.count}lines/${tinyTop.maxLen}chars`,
			`cell=${large.cellW}x${large.cellH} box=${large.boxW}x${large.boxH}`,
			'PASS: chromium /c6os/ tty fitted to the page (cols/rows follow the viewport)',
		].join('\n') + '\n');
		console.log('PASS: chromium /c6os/ tty fitted to the page (cols/rows follow the viewport)');
	} catch (err) {
		console.error('FAIL: chromium /c6os/ tty fitted to the page: ' +
			(err && err.stack ? err.stack : err));
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR, 'check-tty-fit.log'),
				'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n' +
				consoleLines.slice(-60).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();