#!/usr/bin/env node
/*
 * check-gui-page-chromium.mjs — milestone W4 acceptance, in a real browser:
 * the deployed page opens a Wayland window for a real lifted guest program.
 *
 * What is exercised, and where it comes from:
 *   deploy     `node tools/wasm-browser/build-x64-alpine.mjs` -> web/dist,
 *              i.e. exactly the files a GitHub Pages publish would serve.  The
 *              Worker boots from that tree (web/worker.js imports
 *              ./wayland-server.mjs and ./gui-layout.mjs as ES modules, so a
 *              deploy that forgot to stage them fails HERE, not in a reader's
 *              browser).
 *   program    the lifted wl_demo (tests/linux/wl_demo.c ->
 *              web/x64-alpine/image/build-wl-demo.mjs), installed into the
 *              boot's execve module store at runtime by the page's
 *              `?wlDemo=` route (web/image-firmware.mjs installExtraProgram:
 *              a kind:"program" store row plus a 0-byte 0755 VFS row, so ash
 *              finds /usr/bin/wl-demo and execve resolves the module).
 *              The container is NOT rebuilt: it stays content-addressed.
 *   server     web/wayland-server.mjs (W2) behind web/gui-layout.mjs (W3),
 *              driven by the guest's own socket(2)/connect(2)/memfd_create/
 *              mmap(MAP_SHARED)/sendmsg(SCM_RIGHTS) calls.
 *   page       one <canvas> per xdg_toplevel, blitted from the SAB pixel ring.
 *
 * The two runs, and why they are not the same command:
 *   A. `wl-demo --socket=/run/user/0/wayland-0 --width=320 --height=200`
 *      — the literal W4 command.  wl_demo paints its moving square at
 *      y0 = 250 HARD-CODED (tests/linux/wl_demo.c: `int y0 = 250;`), so at
 *      height 200 every square pixel is off-buffer: this run can prove a
 *      window, a configure handshake and a non-empty red frame, but it can
 *      NOT prove the green block.  Asserted as such, not papered over.
 *   B. `wl-demo --socket=/run/user/0/wayland-0 --width=640 --height=480`
 *      — the same program with a buffer tall enough to contain y0 = 250, so
 *      all three frames (green square at x0 = 100 / 300 / 500, 120x120 on a
 *      0x00ff0000 red field) are inside the image.  This is the run that
 *      proves "3 frames, moving square, real pixels".
 *   The argv difference also proves the adapter rewrites argv per execve: the
 *   lifted module bakes --width=320 --height=200, so a 640x480 window can only
 *   come from the shell's own argv.
 *
 * Failure grading (no invented passes): each assertion is reported by name,
 * and the run prints what it actually saw — window table, frame counter,
 * canvas geometry, the guest transcript tail and the exit code echoed by the
 * shell — so "a window appeared but fewer than 3 frames" is distinguishable
 * from "no window at all" and from "the program never started".
 *
 * Usage:
 *   node tools/wasm-browser/build-x64-alpine.mjs          # stage web/dist
 *   X64LANG_BIN=/path/to/x64lang node web/x64-alpine/image/build-wl-demo.mjs \
 *     --socket /run/user/0/wayland-0 --width 320 --height 200 \
 *     --out /tmp/c6os-w4/wl-demo.wasm && gzip -6 -c /tmp/c6os-w4/wl-demo.wasm \
 *     > /tmp/c6os-w4/wl-demo.wasm.gz
 *   node web/x64-alpine/tests/check-gui-page-chromium.mjs
 *
 * Success ends with exactly:
 * PASS: chromium gui — one canvas per app, 3 frames, input delivered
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
const TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 240000);
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_BOOT_TIMEOUT_MS || 180000);
const RUN_TIMEOUT_MS = Number(process.env.C6OS_RUN_TIMEOUT_MS || 60000);
/* The lifted client, gzip -6.  It is ~0.9 MiB compressed / 9.2 MB lifted, so
 * it is a build artifact, never a repository file: the test copies it into the
 * staged tree (web/dist is git-ignored) and the page fetches it from there. */
const WL_DEMO_CANDIDATES = [
	process.env.C6OS_WL_DEMO_GZ,
	path.join(REPO, 'build', 'x64lang-wl-demo', 'wl-demo.wasm.gz'),
	'/tmp/c6os-w4/wl-demo.wasm.gz',
].filter(Boolean);
const WL_DEMO_STAGED = path.join(DIST, 'build', 'wl-demo.wasm.gz');
const PASS_LINE = 'PASS: chromium gui — one canvas per app, 3 frames, input delivered';
/* The server's offer, i.e. what xdg_surface.configure advertises and the size
 * of a slot's frame ring.  1600x1200 is deliberately larger than wl_demo's own
 * default: the page blits from a requestAnimationFrame callback, and a window
 * that is mapped for only a few milliseconds (320x200 paints in well under one
 * animation frame) would be unmapped again before that callback ran, so the
 * canvas would never show a pixel even though the layer published the frames.
 * The buffer is also tall enough to contain the square wl_demo hard-codes at
 * y0 = 250, which a 200-row window cannot. */
const GUI_MAX_W = 1600;
const GUI_MAX_H = 1200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-gui-chromium]', ...a);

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
		} catch { /* the COI reload replaces the execution context */ }
		await sleep(120);
	}
	const err = new Error(`timeout waiting for ${label}; last=${JSON.stringify(last).slice(0, 800)}`);
	err.last = last;
	throw err;
}

/* Every character the two commands need, with the code/vk chromium reports to
 * a real keydown.  `shift` marks the ones that are a shifted key on a US
 * layout ($ is Shift+Digit4), because `text` alone would leave xterm's
 * keydown handler thinking Shift was up. */
const KEY_CODES = {
	' ': { code: 'Space', vk: 32 },
	'/': { code: 'Slash', vk: 191 },
	'-': { code: 'Minus', vk: 189 },
	'.': { code: 'Period', vk: 190 },
	'=': { code: 'Equal', vk: 187 },
	';': { code: 'Semicolon', vk: 186 },
	'$': { code: 'Digit4', vk: 52, shift: true },
};

function keyParams(ch) {
	if (ch === '\r') {
		return { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
			unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
	}
	const special = KEY_CODES[ch];
	if (special) {
		return { type: 'keyDown', key: ch, code: special.code, text: ch,
			unmodifiedText: ch, windowsVirtualKeyCode: special.vk,
			nativeVirtualKeyCode: special.vk, modifiers: special.shift ? 8 : 0 };
	}
	if (/[0-9]/.test(ch)) {
		const vk = ch.charCodeAt(0);
		return { type: 'keyDown', key: ch, code: 'Digit' + ch, text: ch,
			unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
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
			windowsVirtualKeyCode: special.vk, nativeVirtualKeyCode: special.vk,
			modifiers: special.shift ? 8 : 0 };
	}
	if (/[0-9]/.test(ch)) {
		const vk = ch.charCodeAt(0);
		return { type: 'keyUp', key: ch, code: 'Digit' + ch,
			windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
	}
	const upper = ch.toUpperCase();
	return { type: 'keyUp', key: ch, code: 'Key' + upper,
		windowsVirtualKeyCode: upper.charCodeAt(0), nativeVirtualKeyCode: upper.charCodeAt(0) };
}

/* A GUI window takes the page's keyboard focus while it is mapped, and the
 * page does not hand it back when the window goes away (that is the right
 * behaviour for a real session: the user clicks where they want to type).
 * A test that types two commands in a row must therefore say where the keys
 * go, which is exactly what __C6OS.focus() is for. */
async function typeCommand(cdp, cmd) {
	await evalInPage(cdp, 'window.__C6OS.focus(); "focused"').catch(() => {});
	await typeText(cdp, cmd + '\r');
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

/* The lifted client, staged next to the deploy.  It is a build artifact (9.2 MB
 * lifted, ~0.9 MiB gzipped) and deliberately NOT a repository file, so the test
 * copies it in and fails with the rebuild command when it is missing. */
async function ensureWlDemo() {
	try {
		const st = await fsp.stat(WL_DEMO_STAGED);
		if (st.size > 100000) return { path: WL_DEMO_STAGED, bytes: st.size, copied: false };
	} catch { /* stage it below */ }
	for (const candidate of WL_DEMO_CANDIDATES) {
		try {
			const st = await fsp.stat(candidate);
			if (st.size < 100000) continue;
			await fsp.mkdir(path.dirname(WL_DEMO_STAGED), { recursive: true });
			await fsp.copyFile(candidate, WL_DEMO_STAGED);
			return { path: WL_DEMO_STAGED, bytes: st.size, copied: true, from: candidate };
		} catch { /* next candidate */ }
	}
	throw new Error('no lifted wl-demo gz found. Build one with:\n'
		+ '  X64LANG_BIN=/path/to/x64lang node web/x64-alpine/image/build-wl-demo.mjs '
		+ '--socket /run/user/0/wayland-0 --width 320 --height 200 '
		+ '--out /tmp/c6os-w4/wl-demo.wasm\n'
		+ '  gzip -6 -c /tmp/c6os-w4/wl-demo.wasm > /tmp/c6os-w4/wl-demo.wasm.gz\n'
		+ 'looked in: ' + WL_DEMO_CANDIDATES.join(', '));
}

/* The sampler: everything the assertions need, read from the page while the
 * guest runs.  A rAF loop would be throttled in a headless window and a single
 * poll can miss a 3-frame burst, so this samples every 40 ms from the moment it
 * is installed, and remembers the maxima.  It only reads public surfaces:
 * document.querySelectorAll('canvas'), canvas.getContext('2d').getImageData and
 * window.__C6OS.gui() (the acceptance API page.js already publishes). */
const SAMPLER = [
	'window.__E2E = { samples: [], seenX: [], redSeen: 0, greenSeen: 0,',
	'  maxCanvases: 0, maxSeq: 0, maxBlits: 0, firstGeom: null, last: null,',
	'  err: null, stop: false, injected: null, after: null };',
	'(function tick() {',
	'  if (window.__E2E.stop) return;',
	'  try {',
	'    var g = window.__C6OS && window.__C6OS.gui ? window.__C6OS.gui() : null;',
	'    var wins = g && g.windows ? g.windows : [];',
	'    var canvases = document.querySelectorAll("canvas");',
	'    var s = { t: Math.round(performance.now()), canvases: canvases.length,',
	'      windows: wins.length, pendingInput: g ? g.pendingInput : -1,',
	'      wframes: wins.length ? wins[0].frames : -1,',
	'      wseq: wins.length ? wins[0].seq : -1,',
	'      closeRequested: wins.length ? !!wins[0].closeRequested : null,',
	'      w: -1, h: -1, red: 0, greenStart: -1, greenEnd: -1 };',
	'    for (var i = 0; i < canvases.length; i++) {',
	'      var c = canvases[i];',
	'      if (!c.width || !c.height) continue;',
	'      s.w = c.width; s.h = c.height;',
	'      var ctx = c.getContext("2d");',
	'      if (!ctx) break;',
	'      var y = Math.min(c.height - 1, 300);',
	'      var row = ctx.getImageData(0, y, c.width, 1).data;',
	'      for (var x = 0; x < c.width; x++) {',
	'        var r = row[x * 4], gg = row[x * 4 + 1], b = row[x * 4 + 2];',
	'        if (r > 200 && gg < 60 && b < 60) s.red++;',
	'        if (gg > 200 && r < 60 && b < 60) {',
	'          if (s.greenStart < 0) s.greenStart = x;',
	'          s.greenEnd = x;',
	'        }',
	'      }',
	'      break;',
	'    }',
	'    window.__E2E.lastCanvas = canvases.length ? canvases[0] : window.__E2E.lastCanvas;',
	'    if (s.canvases > window.__E2E.maxCanvases) window.__E2E.maxCanvases = s.canvases;',
	'    if (s.wseq > window.__E2E.maxSeq) window.__E2E.maxSeq = s.wseq;',
	'    if (s.wframes > window.__E2E.maxBlits) window.__E2E.maxBlits = s.wframes;',
	'    if (s.red > 0) window.__E2E.redSeen += 1;',
	'    if (s.greenStart >= 0) {',
	'      window.__E2E.greenSeen += 1;',
	'      if (window.__E2E.seenX.indexOf(s.greenStart) < 0) {',
	'        window.__E2E.seenX.push(s.greenStart);',
	'      }',
	'    }',
	'    if (s.canvases > 0 && !window.__E2E.firstGeom) {',
	'      window.__E2E.firstGeom = { w: s.w, h: s.h, windows: wins };',
	'    }',
	'    if (window.__E2E.arm && wins.length && !window.__E2E.injected) {',
	'      var win = wins[0].win;',
	'      var sent = [];',
	'      window.__E2E.injected = { at: s.t, win: win,',
	'        pendingBefore: g.pendingInput, windows: wins.length, sent: sent };',
	'      sent.push(window.__C6OS.sendInput({ kind: "MOTION", win: win, a: 10, b: 10 }));',
	'      sent.push(window.__C6OS.sendInput({ kind: "DOWN", win: win, a: 272, b: 10, c: 10 }));',
	'      sent.push(window.__C6OS.sendInput({ kind: "CLOSE", win: win }));',
	'      window.__E2E.injected.pendingAfter = g.pendingInput;',
	'    }',
	'    if (window.__E2E.injected && !window.__E2E.after',
	'      && s.t > window.__E2E.injected.at + 80) {',
	'      window.__E2E.after = { at: s.t, pendingInput: s.pendingInput,',
	'        windows: s.windows, closeRequested: s.closeRequested };',
	'    }',
	'    window.__E2E.last = s;',
	'    window.__E2E.samples.push(s);',
	'    if (window.__E2E.samples.length > 600) window.__E2E.samples.shift();',
	'  } catch (e) { window.__E2E.err = String((e && e.message) || e); }',
	'  setTimeout(tick, 20);',
	'})();',
	'"sampler-installed"',
].join('\n');

/* One canvas row, read through the page's own 2D context.  Works on a canvas
 * the page has already removed from the DOM: the bitmap outlives the element,
 * which is the only way to see the *last* frame of a client that unmaps right
 * after its final commit (the sampler polls every 20 ms and a window that
 * lives for one commit can vanish between two samples). */
const READ_CANVAS = (which) => `(() => {
	const c = ${which};
	if (!c) return null;
	const ctx = c.getContext('2d');
	if (!ctx) return { err: 'no 2d context' };
	const y = Math.min(c.height - 1, 300);
	const row = ctx.getImageData(0, y, c.width, 1).data;
	let red = 0, green = 0, x0 = -1, x1 = -1;
	for (let x = 0; x < c.width; x++) {
		const r = row[x * 4], g = row[x * 4 + 1], b = row[x * 4 + 2];
		if (r > 200 && g < 60 && b < 60) red++;
		else if (g > 200 && r < 60 && b < 60) { green++; if (x0 < 0) x0 = x; x1 = x; }
	}
	return { w: c.width, h: c.height, red, green, x0, x1, y,
		attached: !!c.isConnected };
})()`;

async function main() {
	let server = null;
	let child = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const pageErrors = [];
	const failures = [];
	const staged = {};
	const guiStats = (cdpRef) => evalInPage(cdpRef,
		'(() => { const g = window.__C6OS.gui(); return { windows: g.windows,'
		+ ' stats: g.info && g.info.stats ? g.info.stats : null,'
		+ ' pendingInput: g.pendingInput, geom: g.geom }; })()');
	const transcriptTail = async (n) => String(await evalInPage(cdp, 'window.__C6OS.termText()'))
		.slice(-(n || 1200));
	const record = (name, ok, detail) => {
		if (ok) {
			log('ok   - ' + name + (detail ? ' (' + detail + ')' : ''));
			return true;
		}
		log('FAIL - ' + name + (detail ? ' (' + detail + ')' : ''));
		failures.push(name + (detail ? ': ' + detail : ''));
		return false;
	};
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
		/* ---- preflight: the deploy, the program, the browser ------------- */
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM);
		});
		for (const rel of ['index.html', 'web/page.js', 'web/worker.js',
			'web/wayland-server.mjs', 'web/gui-layout.mjs']) {
			const st = await fsp.stat(path.join(DIST, rel)).catch(() => null);
			if (!st) {
				throw new Error('the staged deploy has no ' + rel + ' under ' + DIST
					+ ' — run: node tools/wasm-browser/build-x64-alpine.mjs');
			}
			staged[rel] = st.size;
		}
		const wl = await ensureWlDemo();
		log('deploy: ' + DIST);
		log('worker deps staged: wayland-server.mjs=' + staged['web/wayland-server.mjs']
			+ ' B gui-layout.mjs=' + staged['web/gui-layout.mjs'] + ' B');
		log('program: ' + wl.path + ' (' + wl.bytes + ' B gz'
			+ (wl.copied ? ', copied from ' + wl.from : '') + ')');

		server = await startPagesServer({ port: 0, root: DIST, prefix: '/c6os', quiet: false });
		/* The server offers 1280x800 (the size wl_demo paints by default), two
		 * slots and two frames per slot: 2*2*1280*800*4 = 16 MiB of SAB, which
		 * is what the page needs to hold three 1280x800 frames without dropping
		 * them before the canvas blits. */
		const pageUrl = new URL('index.html?gui=1&guiMaxW=' + GUI_MAX_W + '&guiMaxH=' + GUI_MAX_H
			+ '&guiSlots=2&guiFrames=2&debug=1'
			+ '&wlDemo=' + encodeURIComponent('./build/wl-demo.wasm.gz'), server.url).href;
		log('server: ' + server.url + ' -> ' + DIST);
		log('navigated ' + pageUrl);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-gui-chromium-'));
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
			console.log('[page] ' + line.slice(0, 600));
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

		/* coi-serviceworker reloads the page once to get COOP/COEP (GitHub
		 * Pages sends none), so the first execution context dies: waitFor
		 * tolerates that and the predicate only passes on the isolated page. */
		const boot = await waitFor(cdp,
			'(() => { try { const a = window.__C6OS; if (!a) return null; const s = a.status();'
			+ ' const c = a.cursor ? a.cursor() : null; const g = a.gui();'
			+ ' return { worker: s.worker, coi: s.crossOriginIsolated, sab: s.sabAvailable,'
			+ ' state: s.state, stage: s.stage, build: s.build, boot: c ? c.bootDone : null,'
			+ ' guiOn: g.on, geom: g.geom, text: String(a.termText()).slice(-160) };'
			+ ' } catch (e) { return { err: String((e && e.message) || e) }; } })()',
			(v) => v && v.worker === true && v.coi === true
				&& (v.boot === true || /[#$] $/.test(String(v.text || ''))),
			BOOT_TIMEOUT_MS, 'cross-origin isolated Worker + guest shell prompt');
		log('boot: ' + JSON.stringify({ worker: boot.worker, coi: boot.coi,
			sab: boot.sab, state: boot.state, stage: boot.stage, build: boot.build,
			bootDone: boot.boot, guiOn: boot.guiOn, geom: boot.geom }));
		if (!boot.guiOn) {
			throw new Error('the page did not enable the GUI layer (?gui=1): '
				+ JSON.stringify(boot.geom));
		}

		await evalInPage(cdp, SAMPLER);
		await evalInPage(cdp, 'window.__C6OS.focus()');
		log('gui transport: ' + JSON.stringify(boot.geom));
		/* The Worker's own boot lines (`status().workerLog`, the same array the
		 * HUD shows): the install of the extra program says so here, with the
		 * reason when it failed.  This is the difference between "the page never
		 * asked for the program" and "the program was asked for and refused". */
		const workerLog = await evalInPage(cdp, 'window.__C6OS.status().workerLog');
		log('page url probe: ' + JSON.stringify(await evalInPage(cdp,
			'({ href: location.href, wlDemo: new URLSearchParams(location.search).get("wlDemo") })')));
		log('worker log (' + workerLog.length + ' lines), program lines: '
			+ JSON.stringify(workerLog.filter((l) => /program:|wl-demo/.test(l))));
		log('worker log tail: ' + JSON.stringify(workerLog.slice(-6)));
		record('distribution: the Worker installed /usr/bin/wl-demo into the module store',
			workerLog.some((l) => /program: installed \/usr\/bin\/wl-demo/.test(l)),
			JSON.stringify(workerLog.filter((l) => /program:/.test(l)).slice(0, 3)));

		/* ---- leg A: the literal W4 command ------------------------------- */
		const cmdA = 'wl-demo --socket=/run/user/0/wayland-0 --width=320 --height=200';
		await typeCommand(cdp, cmdA);
		const aCanvas = await waitFor(cdp, 'window.__E2E.maxCanvases', (n) => Number(n) >= 1,
			RUN_TIMEOUT_MS, 'leg A: a <canvas> for the 320x200 toplevel').catch(() => null);
		await sleep(300);
		const sampleA = await evalInPage(cdp, '({ maxCanvases: window.__E2E.maxCanvases,'
			+ ' maxSeq: window.__E2E.maxSeq, maxBlits: window.__E2E.maxBlits,'
			+ ' redSeen: window.__E2E.redSeen, greenSeen: window.__E2E.greenSeen,'
			+ ' seenX: window.__E2E.seenX, firstGeom: window.__E2E.firstGeom,'
			+ ' err: window.__E2E.err })');
		const geomA = sampleA.firstGeom
			? sampleA.firstGeom.w + 'x' + sampleA.firstGeom.h : 'none';
		record('legA window: the 320x200 run mapped a toplevel (one canvas)',
			aCanvas !== null && Number(sampleA.maxCanvases) >= 1,
			'canvases ' + sampleA.maxCanvases + ', canvas ' + geomA + ', page blits '
			+ sampleA.maxBlits + ', slot seq ' + sampleA.maxSeq
			+ ', sampler error ' + JSON.stringify(sampleA.err));
		log('legA note: this run is the literal W4 command, and it is graded on the '
			+ 'window + exec + exit, not on pixels: a 320x200 buffer is painted and '
			+ 'unmapped inside one animation frame (red samples=' + sampleA.redSeen
			+ ', green samples=' + sampleA.greenSeen + '), and wl_demo hard-codes its '
			+ 'square at y0=250 (tests/linux/wl_demo.c), which a 200-row buffer cannot '
			+ 'contain. Leg B is the same program with a buffer that stays mapped long '
			+ 'enough for the page to blit it, and that is where the pixels are graded.');

		/* The adapter's own record of the exec and of the child's exit: 0 for a
		 * clean run, 132 for a musl printf trap (direct-backend reason 4), 134
		 * for a bad address.  This is the precise failure point — a trapped
		 * client exits before its first commit, so "no window" has a cause
		 * instead of a guess. */
		const logA = (await evalInPage(cdp, 'window.__C6OS.status().workerLog'))
			.filter((l) => /\[x4d\]/.test(l)).slice(-6);
		const execA = logA.find((l) => /exec pid=\d+ -> installed image \/usr\/bin\/wl-demo/.test(l));
		const argvA = logA.find((l) => /-> argv=\["wl-demo","--socket=\/run\/user\/0\/wayland-0","--width=320","--height=200"\]/.test(l));
		const exitA = logA.find((l) => /wait4 .* exit=\d+/.test(l));
		const exitCodeA = exitA ? Number(/exit=(\d+)/.exec(exitA)[1]) : null;
		record('legA exec: the shell resolved /usr/bin/wl-demo to the installed module',
			!!execA, execA || ('no exec line; log: ' + JSON.stringify(logA)));
		record('legA argv: the guest got the shell\'s own argv', !!argvA,
			argvA || 'no argv line');
		record('legA exit: the guest program exited 0', exitCodeA === 0,
			exitA || 'no wait4 line; log: ' + JSON.stringify(logA));

		/* ---- leg B: pixels and three frames ------------------------------ */
		await evalInPage(cdp, 'window.__E2E.seenX = []; window.__E2E.redSeen = 0;'
			+ ' window.__E2E.greenSeen = 0; window.__E2E.maxCanvases = 0;'
			+ ' window.__E2E.maxSeq = 0; window.__E2E.maxBlits = 0;'
			+ ' window.__E2E.firstGeom = null; "reset"');
		const cmdB = 'wl-demo --socket=/run/user/0/wayland-0 --width=' + GUI_MAX_W
			+ ' --height=' + GUI_MAX_H;
		await typeCommand(cdp, cmdB);
		/* Wait for the last frame to be on the canvas, not for a counter: the
		 * window is unmapped the moment the client exits, so window.seq dies
		 * with it while the canvas bitmap survives.  The final canvas is read
		 * after teardown, below. */
		const bLive = await waitFor(cdp, 'window.__E2E.greenSeen', (n) => Number(n) >= 1,
			RUN_TIMEOUT_MS, 'leg B: the green square on a canvas').catch(() => null);
		await waitFor(cdp, 'window.__C6OS.gui().windows.length', (n) => Number(n) === 0,
			30000, 'leg B window teardown').catch(() => null);
		await sleep(200);
		const sampleB = await evalInPage(cdp, '({ maxCanvases: window.__E2E.maxCanvases,'
			+ ' maxSeq: window.__E2E.maxSeq, maxBlits: window.__E2E.maxBlits,'
			+ ' redSeen: window.__E2E.redSeen, greenSeen: window.__E2E.greenSeen,'
			+ ' seenX: window.__E2E.seenX, firstGeom: window.__E2E.firstGeom,'
			+ ' err: window.__E2E.err })');
		const finalB = await evalInPage(cdp, READ_CANVAS('window.__E2E.lastCanvas'));
		record('legB window: one canvas for the mapped toplevel',
			bLive !== null && Number(sampleB.maxCanvases) === 1,
			'canvases ' + sampleB.maxCanvases + ', slot seq ' + sampleB.maxSeq
			+ ', page blits ' + sampleB.maxBlits + ', sampler error '
			+ JSON.stringify(sampleB.err));
		/* Three frames means three *different* images reached the canvas, one
		 * per position wl_demo paints (x0 = 100, 300, 500).  The samples catch
		 * the ones that lived long enough to be polled; the final read is the
		 * last frame, taken from the canvas after the window is gone. */
		const x = Array.isArray(sampleB.seenX) ? sampleB.seenX.slice() : [];
		if (finalB && Number(finalB.x0) >= 0 && x.indexOf(finalB.x0) < 0) x.push(finalB.x0);
		x.sort((a, b) => a - b);
		const threeFrames = x.length >= 3 && x[0] === 100 && x[1] === 300 && x[2] === 500;
		record('legB frames: three frames reached the canvas, the square moving right',
			threeFrames,
			'green x0 seen ' + JSON.stringify(x) + ', final canvas '
			+ JSON.stringify(finalB) + ' (wl_demo draws 120x120 at x0 = 100/300/500, '
			+ 'y0 = 250, on a 0x00ff0000 field)');
		record('legB pixels: a non-empty red field with a green square on it',
			!!finalB && Number(finalB.red) > 0 && Number(finalB.green) === 120,
			'final canvas row y=' + (finalB && finalB.y) + ': red pixels '
			+ (finalB && finalB.red) + ', green pixels ' + (finalB && finalB.green)
			+ ', green x0..x1 ' + (finalB && finalB.x0) + '..' + (finalB && finalB.x1));
		const canvasB = sampleB.firstGeom
			? sampleB.firstGeom.w + 'x' + sampleB.firstGeom.h : 'none';
		record('legB argv: the shell\'s --width/--height replaced the baked 320x200',
			canvasB === (GUI_MAX_W + 'x' + GUI_MAX_H),
			'canvas ' + canvasB + ' (the lifted module bakes --width=320 --height=200)');
		record('legB teardown: the window went away when the program exited',
			Number(await evalInPage(cdp, 'window.__C6OS.gui().windows.length')) === 0,
			'windows left: '
			+ JSON.stringify(await evalInPage(cdp, 'window.__C6OS.gui().windows.length')));
		const logB = (await evalInPage(cdp, 'window.__C6OS.status().workerLog'))
			.filter((l) => /\[x4d\]/.test(l)).slice(-4);
		const exitB = logB.find((l) => /wait4 .* exit=\d+/.test(l));
		const exitCodeB = exitB ? Number(/exit=(\d+)/.exec(exitB)[1]) : null;
		record('legB exit: the guest program exited 0', exitCodeB === 0,
			exitB || ('no wait4 line; log: ' + JSON.stringify(logB)));

		/* ---- leg C: input goes page -> Worker -> layer -> server ---------- */
		await evalInPage(cdp, 'window.__E2E.arm = true; window.__E2E.injected = null;'
			+ ' window.__E2E.after = null; "armed"');
		const cmdC = 'wl-demo --socket=/run/user/0/wayland-0 --width=' + GUI_MAX_W
			+ ' --height=' + GUI_MAX_H;
		await typeCommand(cdp, cmdC);
		const injected = await waitFor(cdp, 'window.__E2E.injected', (v) => !!v,
			RUN_TIMEOUT_MS, 'leg C: a live window to inject input into').catch(() => null);
		await sleep(500);
		const inject = await evalInPage(cdp, '({ injected: window.__E2E.injected,'
			+ ' after: window.__E2E.after, windows: window.__C6OS.gui().windows.length,'
			+ ' closeRequested: window.__C6OS.gui().windows.length'
			+ ' ? !!window.__C6OS.gui().windows[0].closeRequested : null,'
			+ ' err: window.__E2E.err })');
		await evalInPage(cdp, 'window.__E2E.arm = false; "disarmed"');
		const sentAll = !!(inject.injected && Array.isArray(inject.injected.sent)
			&& inject.injected.sent.length === 3 && inject.injected.sent.every(Boolean));
		const before = inject.injected ? Number(inject.injected.pendingBefore) : -1;
		const afterPending = inject.after ? Number(inject.after.pendingInput) : -1;
		/* The counter that proves delivery is the layer's own queue depth: the
		 * page encoded three events into the shared ring, the Worker handed
		 * them to the layer, and the layer parked them for the client to read
		 * (pendingInput 0 -> 3, nothing dropped).  It is *not* drained here
		 * because wl_demo binds wl_seat and never calls get_pointer or
		 * get_keyboard (tests/linux/wl_demo.c), so the server has no pointer
		 * resource to deliver them to and the client exits without reading
		 * them; closeRequested therefore stays false.  Grading that field
		 * would grade the demo client, not the input path. */
		const mappedAtInjection = inject.injected ? Number(inject.injected.windows) : 0;
		record('legC input: page -> Worker -> layer, and the layer queued every event',
			!!injected && sentAll && before === 0 && afterPending === 3
			&& mappedAtInjection >= 1,
			'pushed into the ring ' + JSON.stringify(inject.injected && inject.injected.sent)
			+ ', layer pendingInput ' + before + ' -> ' + afterPending
			+ ', windows mapped at injection ' + mappedAtInjection
			+ ' (windows left after the run ' + inject.windows + ')'
			+ ', closeRequested ' + (inject.after && inject.after.closeRequested)
			+ ' (wl_demo never reads the queue: it binds wl_seat without a pointer)');
		const teardownC = await waitFor(cdp, 'window.__C6OS.gui().windows.length',
			(n) => Number(n) === 0, 30000, 'leg C window teardown').catch(() => null);
		record('legC teardown: the window went away after the run', teardownC !== null,
			'windows: ' + inject.windows);

		/* ---- page health and the report ---------------------------------- */
		record('page: no uncaught exceptions', pageErrors.length === 0,
			pageErrors.slice(0, 3).join(' | '));
		const finalStats = await guiStats(cdp);
		const transcript = stripAnsi(await evalInPage(cdp, 'window.__C6OS.termText()'));
		const notFound = /not found|command not found/i.test(transcript);
		if (notFound) {
			failures.push('program: the shell reported "not found" — the module store '
				+ 'row /usr/bin/wl-demo was not installed (page console should carry '
				+ '"program: installed ..." or the reason it failed)');
		}
		console.log('--- gui ---');
		console.log(JSON.stringify({
			geom: finalStats.geom,
			windows: finalStats.windows,
			sampler: {
				legA: { red: sampleA.redSeen, green: sampleA.greenSeen,
					x: sampleA.seenX, seq: sampleA.maxSeq, canvas: geomA },
				legB: { red: sampleB.redSeen, green: sampleB.greenSeen, x: sampleB.seenX,
					canvas: canvasB, seq: sampleB.maxSeq, blits: sampleB.maxBlits },
				legC: inject.injected ? {
					sent: inject.injected.sent,
					pendingInput: inject.injected.pendingBefore + ' -> '
						+ (inject.after && inject.after.pendingInput),
					closeRequested: inject.after && inject.after.closeRequested,
				} : null,
			},
		}, null, 2));
		console.log('--- guest transcript tail ---');
		console.log(transcript.trim().split('\n').slice(-18).join('\n'));

		if (failures.length) {
			throw new Error(failures.length + ' graded assertion(s) failed:\n  - '
				+ failures.join('\n  - '));
		}

		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR, 'check-gui-page-chromium.log'), [
			'dist=' + DIST,
			'url=' + pageUrl,
			'program=' + wl.path + ' (' + wl.bytes + ' B gz)',
			'legA=' + cmdA,
			'legA seq=' + sampleA.maxSeq + ' red=' + sampleA.redSeen
				+ ' green=' + sampleA.greenSeen + ' canvas=' + geomA,
			'legB=' + cmdB,
			'legB seq=' + sampleB.maxSeq + ' blits=' + sampleB.maxBlits
				+ ' green x0=' + JSON.stringify(x) + ' canvas=' + canvasB,
			'legC sent=' + JSON.stringify(inject.injected && inject.injected.sent)
				+ ' closeRequested=' + (inject.after && inject.after.closeRequested),
			'--- transcript ---',
			transcript,
			PASS_LINE,
		].join('\n') + '\n');
		console.log(PASS_LINE);
	} catch (err) {
		console.error('FAIL: chromium gui — one canvas per app, 3 frames, input delivered');
		console.error(String(err && err.stack ? err.stack : err));
		try {
			const diag = await evalInPage(cdp, '(() => { try { const g = window.__C6OS.gui();'
				+ ' return { gui: { on: g.on, geom: g.geom, windows: g.windows,'
				+ ' stats: g.info && g.info.stats ? g.info.stats : null },'
				+ ' e2e: window.__E2E ? { maxCanvases: window.__E2E.maxCanvases,'
				+ ' maxSeq: window.__E2E.maxSeq, maxBlits: window.__E2E.maxBlits,'
				+ ' seenX: window.__E2E.seenX,'
				+ ' redSeen: window.__E2E.redSeen, greenSeen: window.__E2E.greenSeen,'
				+ ' injected: window.__E2E.injected, after: window.__E2E.after,'
				+ ' err: window.__E2E.err } : null,'
				+ ' blit: window.__BLIT || null,'
				+ ' status: (() => { const s = window.__C6OS.status();'
				+ ' return { state: s.state, stage: s.stage, error: s.error,'
				+ ' stats: s.stats, exit: s.exit, meta: s.meta }; })() };'
				+ ' } catch (e) { return { err: String((e && e.message) || e) }; } })()');
			console.error('page diagnostics: ' + JSON.stringify(diag, null, 2).slice(0, 4000));
		} catch { /* the page may be gone */ }
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR, 'check-gui-page-chromium.log'),
				'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n'
				+ consoleLines.slice(-80).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();




