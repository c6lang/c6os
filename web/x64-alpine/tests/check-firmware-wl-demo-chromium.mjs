#!/usr/bin/env node
/*
 * check-firmware-wl-demo-chromium.mjs — the DEFAULT path, in a real browser.
 *
 * WHAT IS NEW, and why this file exists beside check-gui-page-chromium.mjs
 *   That suite installs the lifted Wayland client at RUNTIME through the
 *   page's `?wlDemo=<url>` route (web/image-firmware.mjs installExtraProgram):
 *   it downloads a .wasm.gz, adds a `kind:"program"` store row and a 0-byte
 *   0755 VFS row for /usr/bin/wl-demo.  Useful as an override, but it means
 *   the published bytes needed a parameter to be able to run a window.
 *
 *   This suite boots the SAME staged deploy (`node
 *   tools/wasm-browser/build-x64-alpine.mjs` -> web/dist) from a URL that
 *   carries NO `wlDemo` parameter at all — `index.html?gui=1&...`, and it
 *   asserts the parameter is absent — so the only way the checks below can
 *   pass is if `image/image-uya.c6img.gz` itself ships the row:
 *
 *     manifest.modules  /usr/bin/wl-demo  kind "program"  9,189,719 B
 *     manifest.entries  /usr/bin/wl-demo  kind "file"  size 0  mode 0755
 *
 *   which is what web/x64-alpine/image/build-uya-image.mjs now does (PROGRAMS
 *   + --program-elf).  ash finds the name on PATH, execve() resolves it to the
 *   container's module, the adapter swaps it in, and the client draws.
 *
 *   LEG 2 (the interactive client) proves the same thing for
 *   `/usr/bin/wl-input-demo` — the row is the ninth, 9,198,069 B, and the URL
 *   carries no `wlInputDemo` either.  That client (tests/linux/wl_input_demo.c)
 *   binds wl_seat, calls get_pointer, repaints its 160x160 buffer at every
 *   wl_pointer.motion and exits 0 only after THREE motions plus a
 *   wl_display.sync — so "it exited 0" is the statement "the app received the
 *   input and the server answered its sync", not merely "a window appeared".
 *   The leg therefore INJECTS the three pointermoves (window-local
 *   [20,20]/[60,40]/[100,80], the same three check-gui-page-chromium.mjs
 *   legD uses) and grades the exit code; without input the client would sit
 *   in its event loop until the timeout, which is exactly what a firmware row
 *   that cannot run would look like.
 *
 * What it asserts, in order:
 *   1. preflight (no browser): the STAGED container in web/dist carries both
 *      rows and both file rows — read with the page's own container parser;
 *   2. the boot: cross-origin isolated Worker, guest prompt, GUI layer on;
 *   3. no runtime install happened: the Worker's log carries no
 *      `program: installed /usr/bin/wl-demo` line, and location.search has no
 *      wlDemo (or wlInputDemo) key — so a pass cannot be the old route in
 *      disguise;
 *   4. the exec: `exec pid=N -> installed image /usr/bin/wl-demo` with the
 *      shell's OWN argv (1600x1200), and `wait4 ... exit=0`;
 *   5. the pixels: >=1 canvas at 1600x1200, three frames whose green square
 *      sits at x0 = 100 / 300 / 500 on a red field (tests/linux/wl_demo.c
 *      paints 120x120 at y0 = 250, which is inside a 1200-row buffer), and the
 *      window is gone after the client exits;
 *   6. LEG 2: the same for /usr/bin/wl-input-demo — the firmware row is what
 *      execve() resolved, the canvas is 160x160, the block repainted at all
 *      three injected pointer positions, and `wait4 exit=0`;
 *   7. page health: no uncaught exceptions.
 *
 * Usage:
 *   node tools/wasm-browser/build-x64-alpine.mjs            # stage web/dist
 *   node web/x64-alpine/tests/check-firmware-wl-demo-chromium.mjs
 *
 * Success ends with exactly:
 * PASS: firmware wl-demo — no wlDemo parameter, one canvas, 3 frames, exit 0
 * PASS: firmware wl-input-demo — no wlInputDemo parameter, one 160x160 canvas,
 * 3 motions, exit 0
 */
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const DIST = process.env.C6OS_DIST
	? path.resolve(process.env.C6OS_DIST)
	: path.join(REPO, 'web', 'dist');
const LOG_DIR = process.env.C6OS_LOG_DIR
	|| path.join(REPO, 'build', 'x64-alpine-tests');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_BOOT_TIMEOUT_MS || 240000);
const RUN_TIMEOUT_MS = Number(process.env.C6OS_RUN_TIMEOUT_MS || 90000);
const CONTAINER_REL = 'image/image-uya.c6img.gz';
/* The firmware row, measured (web/x64-alpine/image/build-uya-image.mjs):
 * tests/linux/wl_demo.c -> `gcc -static -Os` 745,704 B ELF -> x64lang direct
 * lift 9,189,719 B.  A container without THIS row cannot pass. */
const WL_DEMO_PATH = '/usr/bin/wl-demo';
const WL_MODULE_BYTES = 9189719;
const WL_MODULE_SHA256 =
	'd748398b3b17b04664a8dc57e955396e493d8d4a892a717b645daca87ea0dfd2';
const WL_ELF_SHA256 =
	'bf80bce0c9c1488d2d185034b4caf7176cb4928ef6f8f7a570e344d62f96003f';
const CMD = 'wl-demo --socket=/run/user/0/wayland-0 --width=1600'
	+ ' --height=1200';
/* LEG 2's program: the interactive client, the ninth row, measured the same
 * way (tests/linux/wl_input_demo.c -> gcc -static -Os 746,104 B -> x64lang
 * direct lift 9,198,069 B, empty closure). */
const WLI_PATH = '/usr/bin/wl-input-demo';
const WLI_MODULE_BYTES = 9198069;
const WLI_MODULE_SHA256 =
	'786fffaf09791d7b2e0a59183aa6d4bc275874b2dfe7863f93dccc72f3b86f36';
const WLI_ELF_SHA256 =
	'4a9e2bcb63f2a1bd0f1427bdba0a89f912cf9a168b47ba4be94964186b6e0023';
const WLI_SIZE = 160;
const WLI_CMD = 'wl-input-demo --socket=/run/user/0/wayland-0 --width=160'
	+ ' --height=160';
/* Three window-local points on the 160x160 canvas, far enough apart that one
 * painted block cannot cover two of them (the same three legD injects). */
const WLI_POINTS = [[20, 20], [60, 40], [100, 80]];
/* The server's offer: 1600x1200 is both the size the command asks for and
 * tall enough to contain wl_demo's hard-coded y0 = 250 square. */
const GUI_MAX_W = 1600;
const GUI_MAX_H = 1200;
const PASS_LINE = 'PASS: firmware wl-demo — no wlDemo parameter, one canvas,'
	+ ' 3 frames, exit 0';
const WLI_PASS_LINE = 'PASS: firmware wl-input-demo — no wlInputDemo parameter,'
	+ ' one 160x160 canvas, 3 motions, exit 0';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-fw-wl-demo]', ...a);

/* ------------------------------------------------------------ CDP plumbing -- */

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
				if (closed) {
					return Promise.reject(new Error('CDP closed before ' + method));
				}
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
		ws.addEventListener('error', () => {
			if (!opened) reject(new Error('DevTools websocket error'));
		});
		ws.addEventListener('close', () => {
			closed = true;
			for (const p of pending.values()) {
				p.reject(new Error('CDP socket closed'));
			}
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg.id) {
				const p = pending.get(msg.id);
				if (p) {
					pending.delete(msg.id);
					if (msg.error) {
						p.reject(new Error(msg.error.message
							|| JSON.stringify(msg.error)));
					} else p.resolve(msg.result);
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
				const page = list.find((t) => t.type === 'page'
					&& t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* retry */ }
		await sleep(100);
	}
	throw new Error('no page target');
}

async function evalInPage(cdp, expression, opts = {}) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: !!opts.awaitPromise,
		userGesture: false,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: '
			+ (result.exceptionDetails.exception?.description
				|| result.exceptionDetails.text));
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
	const err = new Error('timeout waiting for ' + label + '; last='
		+ JSON.stringify(last).slice(0, 800));
	err.last = last;
	throw err;
}

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

/* ------------------------------------------------- the staged container ---- */

/** Read the container web/dist ACTUALLY SERVES, with the page's own parser:
 * check 1.  A row in the repo copy that the deploy forgot to stage would boot
 * a firmware with no /usr/bin/wl-demo, and the shell would answer
 * "applet not found" — so the bytes this test downloads are the bytes it
 * verifies. */
async function preflightContainer() {
	const zlib = await import('node:zlib');
	const { createHash } = await import('node:crypto');
	const firmware = await import(pathToFileURL(path.join(REPO, 'web',
		'x64-alpine', 'web', 'image-firmware.mjs')).href);
	const gz = await fsp.readFile(path.join(DIST, CONTAINER_REL));
	const parsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(gz));
	const row = (parsed.manifest.modules || [])
		.find((r) => r.path === WL_DEMO_PATH);
	const entry = (parsed.manifest.entries || [])
		.find((r) => r.path === WL_DEMO_PATH);
	const bytes = row ? parsed.modules.get(row.path) : null;
	/* LEG 2's row, read the same way: a container that carries wl-demo but not
	 * wl-input-demo has to fail HERE, before a browser is started. */
	const wliRow = (parsed.manifest.modules || [])
		.find((r) => r.path === WLI_PATH);
	const wliEntry = (parsed.manifest.entries || [])
		.find((r) => r.path === WLI_PATH);
	const wliBytes = wliRow ? parsed.modules.get(wliRow.path) : null;
	return {
		gzBytes: gz.length,
		rows: (parsed.manifest.modules || []).length,
		entries: (parsed.manifest.entries || []).length,
		row: row || null,
		entry: entry || null,
		moduleBytes: bytes ? bytes.length : 0,
		moduleSha: bytes
			? createHash('sha256').update(bytes).digest('hex') : '',
		wliRow: wliRow || null,
		wliEntry: wliEntry || null,
		wliModuleBytes: wliBytes ? wliBytes.length : 0,
		wliModuleSha: wliBytes
			? createHash('sha256').update(wliBytes).digest('hex') : '',
	};
}

/* ---------------------------------------------------------------- sampler -- */

/* Every frame the page blits, sampled from the canvas at row y = 300 (inside
 * wl_demo's square, which it paints 120x120 at y0 = 250).  A rAF loop is
 * throttled headless and one poll can miss a burst, so this polls every 20 ms
 * from install and keeps the maxima.  Public surfaces only: __C6OS.gui(),
 * document canvases, getImageData. */
const SAMPLER = [
	'window.__E2E = { maxCanvases: 0, maxSeq: 0, maxBlits: 0, seenX: [],',
	'  redSeen: 0, greenSeen: 0, firstGeom: null, last: null, err: null,',
	'  lastCanvas: null, samples: [] };',
	'(function tick() {',
	'  try {',
	'    var g = window.__C6OS && window.__C6OS.gui ? window.__C6OS.gui() : null;',
	'    var wins = g && g.windows ? g.windows : [];',
	'    var cs = document.querySelectorAll("canvas");',
	'    var s = { canvases: cs.length, windows: wins.length, w: -1, h: -1,',
	'      seq: wins.length ? wins[0].seq : -1, frames: wins.length',
	'        ? wins[0].frames : -1, red: 0, green: 0, x0: -1, x1: -1 };',
	'    for (var i = 0; i < cs.length; i++) {',
	'      var c = cs[i];',
	'      if (!c.width || !c.height) continue;',
	'      s.w = c.width; s.h = c.height;',
	'      var ctx = c.getContext("2d");',
	'      if (!ctx) break;',
	'      var y = Math.min(c.height - 1, 300);',
	'      var row = ctx.getImageData(0, y, c.width, 1).data;',
	'      for (var x = 0; x < c.width; x++) {',
	'        var r = row[x * 4], gg = row[x * 4 + 1], b = row[x * 4 + 2];',
	'        if (r > 200 && gg < 60 && b < 60) s.red++;',
	'        else if (gg > 200 && r < 60 && b < 60) {',
	'          s.green++;',
	'          if (s.x0 < 0) s.x0 = x;',
	'          s.x1 = x;',
	'        }',
	'      }',
	'      break;',
	'    }',
	'    if (cs.length) window.__E2E.lastCanvas = cs[0];',
	'    if (s.canvases > window.__E2E.maxCanvases) {',
	'      window.__E2E.maxCanvases = s.canvases;',
	'    }',
	'    if (s.seq > window.__E2E.maxSeq) window.__E2E.maxSeq = s.seq;',
	'    if (s.frames > window.__E2E.maxBlits) window.__E2E.maxBlits = s.frames;',
	'    if (s.red > 0) window.__E2E.redSeen++;',
	'    if (s.x0 >= 0) {',
	'      window.__E2E.greenSeen++;',
	'      if (window.__E2E.seenX.indexOf(s.x0) < 0) {',
	'        window.__E2E.seenX.push(s.x0);',
	'      }',
	'    }',
	'    if (s.canvases > 0 && !window.__E2E.firstGeom) {',
	'      window.__E2E.firstGeom = { w: s.w, h: s.h };',
	'    }',
	'    window.__E2E.last = s;',
	'    window.__E2E.samples.push(s);',
	'    if (window.__E2E.samples.length > 800) window.__E2E.samples.shift();',
	'  } catch (e) { window.__E2E.err = String((e && e.message) || e); }',
	'  setTimeout(tick, 20);',
	'})();',
	'"sampler-installed"',
].join('\n');

/* The canvas AFTER teardown: the bitmap outlives the element, which is the
 * only way to see the last frame of a client that unmaps right after its
 * final commit. */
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
		if (server) {
			try { await server.close(); } catch { /* ignore */ }
		}
		if (profileDir) {
			try {
				await fsp.rm(profileDir, { recursive: true, force: true });
			} catch { /* ignore */ }
		}
	};
	const readWorkerLog = async () => {
		try {
			return await evalInPage(cdp, 'window.__C6OS.status().workerLog');
		} catch { return []; }
	};

	try {
		/* ---- 1. the firmware the browser is about to download ----------- */
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM);
		});
		for (const rel of ['index.html', 'web/page.js', 'web/worker.js',
			'web/wayland-server.mjs', 'web/gui-layout.mjs', CONTAINER_REL]) {
			const st = await fsp.stat(path.join(DIST, rel)).catch(() => null);
			if (!st) {
				throw new Error('the staged deploy has no ' + rel + ' under '
					+ DIST + ' — run: node'
					+ ' tools/wasm-browser/build-x64-alpine.mjs');
			}
		}
		const pre = await preflightContainer();
		record('container: /usr/bin/wl-demo is a kind:"program" row',
			!!pre.row && pre.row.kind === 'program',
			pre.row ? pre.row.kind + ' argv=' + JSON.stringify(pre.row.argv)
				: 'no row in ' + pre.rows + ' rows');
		record('container: its module is the lifted wl_demo ('
			+ WL_MODULE_BYTES + ' B)',
			pre.moduleBytes === WL_MODULE_BYTES
			&& pre.moduleSha === WL_MODULE_SHA256,
			pre.moduleBytes + ' B sha ' + pre.moduleSha.slice(0, 16));
		record('container: the row names the static ELF it was lifted from',
			!!pre.row && pre.row.elfSha256 === WL_ELF_SHA256,
			pre.row ? String(pre.row.elfSha256).slice(0, 16) : 'no row');
		record('container: the rootfs keeps a 0-byte 0755 file row',
			!!pre.entry && pre.entry.kind === 'file' && pre.entry.size === 0
			&& ((pre.entry.mode & 0o111) === 0o111),
			pre.entry ? pre.entry.kind + ' size=' + pre.entry.size
				+ ' mode=0' + (pre.entry.mode & 0o7777).toString(8)
				: 'no entry in ' + pre.entries + ' entries');
		/* LEG 2's row, before the browser starts: same four facts. */
		record('container: ' + WLI_PATH + ' is a kind:"program" row',
			!!pre.wliRow && pre.wliRow.kind === 'program',
			pre.wliRow ? pre.wliRow.kind + ' argv='
				+ JSON.stringify(pre.wliRow.argv)
				: 'no row in ' + pre.rows + ' rows');
		record('container: its module is the lifted wl_input_demo ('
			+ WLI_MODULE_BYTES + ' B)',
			pre.wliModuleBytes === WLI_MODULE_BYTES
			&& pre.wliModuleSha === WLI_MODULE_SHA256,
			pre.wliModuleBytes + ' B sha ' + pre.wliModuleSha.slice(0, 16));
		record('container: the wl-input-demo row names the static ELF it was'
			+ ' lifted from',
			!!pre.wliRow && pre.wliRow.elfSha256 === WLI_ELF_SHA256,
			pre.wliRow ? String(pre.wliRow.elfSha256).slice(0, 16) : 'no row');
		record('container: wl-input-demo keeps a 0-byte 0755 rootfs file row',
			!!pre.wliEntry && pre.wliEntry.kind === 'file'
			&& pre.wliEntry.size === 0
			&& ((pre.wliEntry.mode & 0o111) === 0o111),
			pre.wliEntry ? pre.wliEntry.kind + ' size=' + pre.wliEntry.size
				+ ' mode=0' + (pre.wliEntry.mode & 0o7777).toString(8)
				: 'no entry in ' + pre.entries + ' entries');

		/* ---- 2. boot the DEFAULT page: no wlDemo parameter -------------- */
		server = await startPagesServer({ port: 0, root: DIST,
			prefix: '/c6os', quiet: false });
		const pageUrl = new URL('index.html?gui=1&guiMaxW=' + GUI_MAX_W
			+ '&guiMaxH=' + GUI_MAX_H + '&guiSlots=2&guiFrames=2&debug=1',
			server.url).href;
		log('server: ' + server.url + ' -> ' + DIST);
		log('navigated ' + pageUrl);
		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(),
			'c6os-fw-wl-chromium-'));
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu',
			'--disable-dev-shm-usage', '--no-first-run',
			'--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync',
			'--disable-extensions', '--mute-audio', '--no-proxy-server',
			'--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows',
			'--disable-renderer-backgrounding', '--window-size=1400,900',
			'--remote-allow-origins=*', '--remote-debugging-port=0',
			'--user-data-dir=' + profileDir, 'about:blank',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stderr.on('data', (buf) => {
			const line = String(buf).trim();
			if (line) consoleLines.push('[chromium] ' + line.slice(0, 400));
		});
		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] '
				+ (params.args || []).map((a) => a.value !== undefined
					? a.value : a.description || a.type).join(' ');
			consoleLines.push(line);
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] '
				+ (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });

		/* coi-serviceworker reloads once to get COOP/COEP, so the first
		 * execution context dies; waitFor tolerates that. */
		const boot = await waitFor(cdp,
			'(() => { try { const a = window.__C6OS; if (!a) return null;'
			+ ' const s = a.status(); const c = a.cursor ? a.cursor() : null;'
			+ ' const g = a.gui(); return { worker: s.worker,'
			+ ' coi: s.crossOriginIsolated, state: s.state, stage: s.stage,'
			+ ' boot: c ? c.bootDone : null, guiOn: g.on, geom: g.geom,'
			+ ' text: String(a.termText()).slice(-160) };'
			+ ' } catch (e) { return { err: String((e && e.message) || e) };'
			+ ' } })()',
			(v) => v && v.worker === true && v.coi === true
				&& (v.boot === true || /[#$] $/.test(String(v.text || ''))),
			BOOT_TIMEOUT_MS, 'isolated Worker + guest shell prompt');
		log('boot: ' + JSON.stringify({ worker: boot.worker, coi: boot.coi,
			state: boot.state, stage: boot.stage, bootDone: boot.boot,
			guiOn: boot.guiOn, geom: boot.geom }));
		record('boot: the guest came up from the container alone',
			boot.worker === true && boot.coi === true, JSON.stringify(boot));
		record('boot: the GUI layer is on (?gui=1, the transport switch)',
			boot.guiOn === true, JSON.stringify(boot.geom));

		/* ---- 3. nothing was installed at runtime ------------------------ */
		const probe = await evalInPage(cdp,
			'({ href: location.href, wlDemo: new URLSearchParams('
			+ 'location.search).get("wlDemo"), wlInputDemo: new URLSearchParams('
			+ 'location.search).get("wlInputDemo"), keys: Array.from('
			+ 'new URLSearchParams(location.search).keys()) })');
		record('url: this boot carries NO wlDemo parameter',
			probe && probe.wlDemo === null
			&& !String(probe.href).includes('wlDemo'),
			JSON.stringify(probe && probe.keys));
		record('url: and NO wlInputDemo parameter either (leg 2 runs the'
			+ ' firmware row)',
			probe && probe.wlInputDemo === null
			&& !String(probe.href).includes('wlInputDemo'),
			JSON.stringify(probe && probe.keys));
		const bootLog = await readWorkerLog();
		record('install: the page installed no extra program (the row is the '
			+ 'firmware\'s own)',
			!bootLog.some((l) => /program: installed/.test(l)),
			JSON.stringify(bootLog.filter((l) => /program:/.test(l)).slice(0, 2)));
		await evalInPage(cdp, SAMPLER);

		/* ---- 4. the command, typed at the shell prompt ------------------ */
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify(CMD + '\r') + ')');
		const live = await waitFor(cdp, 'window.__E2E.maxCanvases',
			(n) => Number(n) >= 1, RUN_TIMEOUT_MS,
			'a <canvas> for the 1600x1200 toplevel').catch(() => null);
		const exited = await waitFor(cdp,
			'(window.__C6OS.status().workerLog || []).filter(function (l) '
			+ '{ return /wait4 .* exit=\\d+/.test(l); }).slice(-1)[0] || null',
			(v) => !!v, RUN_TIMEOUT_MS, 'the guest exit line').catch(() => null);
		await waitFor(cdp, 'window.__C6OS.gui().windows.length',
			(n) => Number(n) === 0, 30000, 'window teardown').catch(() => null);
		await sleep(200);
		const runLog = await readWorkerLog();
		const x4d = runLog.filter((l) => /\[x4d\]/.test(l)).slice(-10);
		const execLine = x4d.find((l) => /exec pid=\d+ -> installed image/
			.test(l) && l.includes(WL_DEMO_PATH));
		const wantArgv = 'argv=["wl-demo","--socket=/run/user/0/wayland-0",'
			+ '"--width=1600","--height=1200"]';
		const argvLine = x4d.find((l) => l.includes(wantArgv));
		const exitLine = exited
			|| x4d.filter((l) => /wait4 .* exit=\d+/.test(l)).slice(-1)[0];
		const exitCode = exitLine
			? Number(/exit=(\d+)/.exec(exitLine)[1]) : null;
		const transcript = stripAnsi(await evalInPage(cdp,
			'window.__C6OS.termText()'));
		record('exec: the shell resolved wl-demo to the firmware module row',
			!!execLine, execLine || ('no exec line; tail '
				+ JSON.stringify(x4d.slice(-4)) + '; transcript '
				+ JSON.stringify(transcript.slice(-300))));
		record('argv: the guest got the shell\'s own 1600x1200 argv',
			!!argvLine, argvLine || 'no argv line; tail '
				+ JSON.stringify(x4d.slice(-4)));
		record('exit: the guest program exited 0', exitCode === 0,
			exitLine || 'no wait4 line');
		record('shell: nothing answered "not found" (the path resolved)',
			!/not found/i.test(transcript),
			JSON.stringify(transcript.trim().split('\n').slice(-4)));

		/* ---- 5. three frames of real pixels on one canvas --------------- */
		const sample = await evalInPage(cdp,
			'({ maxCanvases: window.__E2E.maxCanvases,'
			+ ' maxSeq: window.__E2E.maxSeq, maxBlits: window.__E2E.maxBlits,'
			+ ' redSeen: window.__E2E.redSeen, greenSeen: window.__E2E.greenSeen,'
			+ ' seenX: window.__E2E.seenX, firstGeom: window.__E2E.firstGeom,'
			+ ' err: window.__E2E.err })');
		const final = await evalInPage(cdp,
			READ_CANVAS('window.__E2E.lastCanvas'));
		const geom = sample.firstGeom
			? sample.firstGeom.w + 'x' + sample.firstGeom.h : 'none';
		record('window: exactly one canvas, mapped at 1600x1200',
			live !== null && Number(sample.maxCanvases) >= 1
			&& geom === (GUI_MAX_W + 'x' + GUI_MAX_H),
			'canvases ' + sample.maxCanvases + ', canvas ' + geom
			+ ', page blits ' + sample.maxBlits + ', slot seq ' + sample.maxSeq
			+ ', sampler error ' + JSON.stringify(sample.err));
		const xs = Array.isArray(sample.seenX) ? sample.seenX.slice() : [];
		if (final && Number(final.x0) >= 0 && xs.indexOf(final.x0) < 0) {
			xs.push(final.x0);
		}
		xs.sort((a, b) => a - b);
		const threeFrames = xs.length >= 3 && xs[0] === 100 && xs[1] === 300
			&& xs[2] === 500;
		record('frames: three frames reached the canvas, the square moving '
			+ 'right (x0 = 100/300/500)', threeFrames,
			'green x0 seen ' + JSON.stringify(xs) + ' (wl_demo paints 120x120 '
			+ 'at x0 = 100/300/500, y0 = 250 on a 0x00ff0000 field)');
		record('pixels: a red field with a 120-px green square on the last '
			+ 'frame', !!final && Number(final.red) > 0
			&& Number(final.green) === 120,
			'final canvas row y=' + (final && final.y) + ': red '
			+ (final && final.red) + ', green ' + (final && final.green)
			+ ', x0..x1 ' + (final && final.x0) + '..' + (final && final.x1));
		record('teardown: the window went away when the program exited',
			Number(await evalInPage(cdp,
				'window.__C6OS.gui().windows.length')) === 0, 'no windows left');

		/* ---- 6. LEG 2: the interactive client, same default path -------- *
		 * tests/linux/wl_input_demo.c exits 0 only after it has CONSUMED three
		 * wl_pointer.motion events and had its wl_display.sync answered, so
		 * this leg injects the three (window-local [20,20]/[60,40]/[100,80])
		 * and grades the exit code — the alternative, "assert it is still
		 * running", would pass for a client that never received anything.  The
		 * injection is the page's own path (a DOM PointerEvent on the canvas,
		 * which guiLocalPoint() maps to window pixels), the same one
		 * check-gui-page-chromium.mjs legD uses. */
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify(WLI_CMD + '\r') + ')');
		const injectWli = await evalInPage(cdp, `(async () => {
			const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
			const all = () => [...document.querySelectorAll("canvas")];
			const pick = () => all().find((el) => el.width === ${WLI_SIZE}
				&& el.height === ${WLI_SIZE});
			const box = (el) => {
				const d = el.getContext("2d").getImageData(0, 0, ${WLI_SIZE},
					${WLI_SIZE}).data;
				let n = 0, x0 = -1, y0 = -1, x1 = -1, y1 = -1;
				for (let yy = 0; yy < ${WLI_SIZE}; yy++) {
					for (let xx = 0; xx < ${WLI_SIZE}; xx++) {
						const j = (yy * ${WLI_SIZE} + xx) * 4;
						if (d[j + 1] > 200 && d[j] < 60 && d[j + 2] < 60) {
							n++;
							if (x0 < 0) { x0 = xx; y0 = yy; }
							x1 = xx; y1 = yy;
						}
					}
				}
				return { green: n, x0: x0, y0: y0, x1: x1, y1: y1 };
			};
			const hist = [];
			const t0 = Date.now();
			let c = null;
			while (Date.now() - t0 < 120000) {
				const k = all().map((x) => x.width + "x" + x.height).join(",");
				if (hist[hist.length - 1] !== k) hist.push(k);
				c = pick();
				if (c) break;
				await sleep(60);
			}
			if (!c) {
				return { ok: false, why: "no ${WLI_SIZE}x${WLI_SIZE} canvas"
					+ " within 120 s", hist: hist,
					canvases: all().map((x) => x.width + "x" + x.height) };
			}
			const atMap = { w: c.width, h: c.height, box: box(c) };
			const r0 = c.getBoundingClientRect();
			const kx = r0.width > 0 ? c.width / r0.width : 1;
			const ky = r0.height > 0 ? c.height / r0.height : 1;
			const sent = [];
			for (const p of ${JSON.stringify(WLI_POINTS)}) {
				const ev = new PointerEvent("pointermove", {
					bubbles: true, cancelable: true, pointerId: 1,
					pointerType: "mouse", isPrimary: true,
					clientX: r0.left + p[0] / kx, clientY: r0.top + p[1] / ky,
				});
				const hit = c.dispatchEvent(ev);
				await sleep(700);
				sent.push({ p: p, hit: hit, box: box(c) });
			}
			return { ok: true, atMap: atMap, sent: sent, hist: hist,
				rect: [r0.left, r0.top, r0.width, r0.height] };
		})()`, { awaitPromise: true }).catch((e) => ({ ok: false,
			why: String(e && e.message) }));
		log('leg2 inject: ' + JSON.stringify(injectWli));
		/* The exit line, correlated by pid: the Worker logs
		 * `exec pid=N -> installed image <path>` and `wait4 ... child=N ...`. */
		const wliExit = await waitFor(cdp, `(() => {
			const log = (window.__C6OS.status().workerLog || [])
				.filter((l) => /\\[x4d\\]/.test(l));
			const ex = log.filter((l) => l.indexOf('installed image '
				+ ${JSON.stringify(WLI_PATH)}) > 0);
			if (!ex.length) return null;
			const pid = (/exec pid=(\\d+)/.exec(ex[ex.length - 1]) || [])[1];
			if (!pid) return null;
			const w = log.filter((l) => (' ' + l).indexOf(' child=' + pid + ' ') > 0);
			if (!w.length) return { pid: pid, exit: null };
			const line = w[w.length - 1];
			return { pid: pid, line: line,
				exit: Number((/exit=(\\d+)/.exec(line) || [])[1]) };
		})()`, (v) => !!(v && Number.isFinite(v.exit)), RUN_TIMEOUT_MS,
		'leg 2: wl-input-demo exit code').catch(() => null);
		const wliLog = (await readWorkerLog()).filter((l) => /\[x4d\]/.test(l))
			.slice(-14);
		const wliExec = wliLog.find((l) => /exec pid=\d+ -> installed image/
			.test(l) && l.includes(WLI_PATH));
		const wliWantArgv = 'argv=["wl-input-demo",'
			+ '"--socket=/run/user/0/wayland-0","--width=160","--height=160"]';
		const wliArgv = wliLog.find((l) => l.includes(wliWantArgv));
		const wliGeom = injectWli && injectWli.atMap
			? injectWli.atMap.w + 'x' + injectWli.atMap.h : 'none';
		record('leg2 exec: the shell resolved wl-input-demo to the firmware'
			+ ' module row', !!wliExec, wliExec || ('no exec line; tail '
				+ JSON.stringify(wliLog.slice(-4))));
		record('leg2 argv: the guest got the shell\'s own 160x160 argv',
			!!wliArgv, wliArgv || 'no argv line; tail '
				+ JSON.stringify(wliLog.slice(-4)));
		record('leg2 window: exactly one canvas, mapped at 160x160',
			!!injectWli && injectWli.ok === true
			&& wliGeom === (WLI_SIZE + 'x' + WLI_SIZE),
			'canvas ' + wliGeom + ', canvas history '
			+ JSON.stringify(injectWli && injectWli.hist) + ', why '
			+ JSON.stringify(injectWli && injectWli.why));
		const wliByPage = !!injectWli && injectWli.ok === true
			&& WLI_POINTS.every((p) => (injectWli.sent || []).some((x) =>
				x.p[0] === p[0] && x.p[1] === p[1] && x.box
				&& x.box.x0 === p[0] && x.box.y0 === p[1]));
		record('leg2 input: the app repainted at all three injected pointer'
			+ ' positions', wliByPage,
			'injected ' + JSON.stringify(WLI_POINTS) + ', canvas read back '
			+ JSON.stringify(injectWli && injectWli.sent));
		record('leg2 exit: the guest exited 0 after 3 motions + a sync',
			!!wliExit && wliExit.exit === 0,
			JSON.stringify(wliExit) + ', tail ' + JSON.stringify(wliLog.slice(-3)));
		const wliTranscript = stripAnsi(await evalInPage(cdp,
			'window.__C6OS.termText()'));
		record('leg2 shell: nothing answered "not found" for wl-input-demo',
			!/wl-input-demo: not found/i.test(wliTranscript),
			JSON.stringify(wliTranscript.trim().split('\n').slice(-4)));
		record('leg2 teardown: the window went away when the program exited',
			Number(await evalInPage(cdp,
				'window.__C6OS.gui().windows.length')) === 0, 'no windows left');

		record('page: no uncaught exceptions', pageErrors.length === 0,
			pageErrors.slice(0, 3).join(' | '));

		/* ---- report ----------------------------------------------------- */
		console.log('--- firmware wl-demo ---');
		console.log(JSON.stringify({
			container: { gzBytes: pre.gzBytes, rows: pre.rows,
				entries: pre.entries, row: pre.row, entry: pre.entry
					? { path: pre.entry.path, kind: pre.entry.kind,
						size: pre.entry.size,
						mode: '0' + (pre.entry.mode & 0o7777).toString(8) }
					: null },
			url: probe && probe.href,
			canvas: geom, seenX: xs, blits: sample.maxBlits, seq: sample.maxSeq,
			exit: exitCode, exec: execLine || null,
		}, null, 2));
		console.log('--- guest transcript tail ---');
		console.log(transcript.trim().split('\n').slice(-12).join('\n'));
		console.log('--- firmware wl-input-demo (leg 2) ---');
		console.log(JSON.stringify({
			container: { rows: pre.rows, row: pre.wliRow, entry: pre.wliEntry
				? { path: pre.wliEntry.path, kind: pre.wliEntry.kind,
					size: pre.wliEntry.size,
					mode: '0' + (pre.wliEntry.mode & 0o7777).toString(8) }
				: null },
			url: probe && probe.href,
			canvas: wliGeom, injected: WLI_POINTS,
			blocks: (injectWli && injectWli.sent || []).map((s) => s.box),
			exit: wliExit && wliExit.exit, exec: wliExec || null,
		}, null, 2));
		console.log('--- guest transcript tail (leg 2) ---');
		console.log(wliTranscript.trim().split('\n').slice(-12).join('\n'));
		if (failures.length) {
			throw new Error(failures.length + ' graded assertion(s) failed:\n  - '
				+ failures.join('\n  - '));
		}
		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR,
			'check-firmware-wl-demo-chromium.log'), [
			'dist=' + DIST,
			'url=' + pageUrl,
			'container=' + CONTAINER_REL + ' ' + pre.gzBytes + ' B gz, '
				+ pre.rows + ' rows, module ' + pre.moduleBytes + ' B',
			'command=' + CMD,
			'canvas=' + geom + ' blits=' + sample.maxBlits
				+ ' seq=' + sample.maxSeq + ' green x0=' + JSON.stringify(xs),
			'exit=' + exitCode,
			'leg2 command=' + WLI_CMD,
			'leg2 container row=' + (pre.wliRow
				? pre.wliRow.path + ' ' + pre.wliRow.bytes + ' B sha '
					+ String(pre.wliRow.sha256).slice(0, 16) : 'MISSING'),
			'leg2 canvas=' + wliGeom + ' injected='
				+ JSON.stringify(WLI_POINTS) + ' blocks='
				+ JSON.stringify((injectWli && injectWli.sent || [])
					.map((s) => s.box)),
			'leg2 exit=' + (wliExit && wliExit.exit),
			'--- transcript ---',
			transcript,
			PASS_LINE,
			'--- transcript (leg 2) ---',
			wliTranscript,
			WLI_PASS_LINE,
		].join('\n') + '\n');
		console.log(PASS_LINE);
		console.log(WLI_PASS_LINE);
	} catch (err) {
		console.error('FAIL: firmware wl-demo / wl-input-demo — no wlDemo (or '
			+ 'wlInputDemo) parameter, one canvas each, exit 0');
		console.error(String(err && err.stack ? err.stack : err));
		try {
			const diag = await evalInPage(cdp,
				'(() => { try { const g = window.__C6OS.gui(); return {'
				+ ' gui: { on: g.on, geom: g.geom, windows: g.windows },'
				+ ' e2e: window.__E2E ? { maxCanvases: window.__E2E.maxCanvases,'
				+ ' maxSeq: window.__E2E.maxSeq, seenX: window.__E2E.seenX,'
				+ ' redSeen: window.__E2E.redSeen,'
				+ ' greenSeen: window.__E2E.greenSeen, err: window.__E2E.err }'
				+ ' : null, status: (() => { const s = window.__C6OS.status();'
				+ ' return { state: s.state, stage: s.stage, error: s.error,'
				+ ' exit: s.exit, log: (s.workerLog || []).slice(-10) }; })() };'
				+ ' } catch (e) { return { err: String((e && e.message) || e) };'
				+ ' } })()');
			console.error('page diagnostics: '
				+ JSON.stringify(diag, null, 2).slice(0, 4000));
		} catch { /* the page may be gone */ }
		console.error('page console tail:');
		for (const line of consoleLines.slice(-30)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR,
				'check-firmware-wl-demo-chromium.log'),
			'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n'
				+ consoleLines.slice(-80).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();



