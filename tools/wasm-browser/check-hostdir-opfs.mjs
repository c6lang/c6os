#!/usr/bin/env node
/*
 * check-hostdir-opfs.mjs — headless Chromium acceptance for the host-directory
 * mount (File System Access API) at /c6os/.
 *
 * There is no way to drive a real `showDirectoryPicker()` in automation (it is
 * a user-gesture browser dialog), so this test injects a real
 * FileSystemDirectoryHandle instead: an **OPFS** directory created by the page
 * (`navigator.storage.getDirectory()`) is passed to the same entry point the
 * picker uses, `window.__C6OS.hostDir.mountHandle(handle, {point:'/host'})`.
 * From there the path is exactly the user path: page main thread owns the
 * handle and awaits it, the guest Worker parks in Atomics.wait on a SAB, and
 * the guest sees a normal directory at /host.
 *
 * Proves against the staged /c6os/ tree in a real browser:
 *   - the HUD has the mount-point input (`#hostdir-point`, default /host), the
 *     `#hostdir-open` button (打开本机目录…), a `#hostdir-remount` button that
 *     appears only while mounted, and a hidden `#hostdir-unmount`;
 *   - mountHandle resolves {ok:true}, status.hostDir reports mounted + point,
 *     and the HUD status text names the directory;
 *   - the guest really reads the host directory: `ls /host` lists the OPFS
 *     fixtures, `wc -c /host/big.bin` is the 1 MiB fixture;
 *   - the guest really writes it: `echo MARK-X > /host/w.txt` + `cat` shows the
 *     marker, and reading the OPFS file back in the page returns the same bytes
 *     (i.e. the bytes crossed the SAB bridge into the browser's file system);
 *   - `mkdir`/`touch`/`rm` change the OPFS directory, and after `rm` the OPFS
 *     `getFileHandle` throws NotFoundError;
 *   - typing /mnt/usb and pressing 更改挂载点 moves the *same* handle there
 *     without a new pick or grant: the guest reads/writes /mnt/usb, /host is
 *     ENOENT, /proc/mounts and `df` follow the new point, and a refused change
 *     (`/etc` -> image-collision) leaves the live mount untouched and explains
 *     itself in the HUD;
 *   - unmount() makes the point -ENOENT for the guest and clears the HUD;
 *   - {handle, point} persists in IndexedDB and a real Page.reload() brings the
 *     mount back at /data (input, HUD, /proc/mounts and the guest all agree);
 *   - the bridge never timed out (stats.timeouts === 0), i.e. the blocking
 *     handshake works with a browser main thread.
 *
 * Usage:
 *   node tools/wasm-browser/check-hostdir-opfs.mjs [--dist DIR] [--no-build]
 * Env:
 *   C6OS_DIST           staged tree to serve (default web/dist)
 *   C6OS_SKIP_BUILD=1   use the staged tree as-is
 *   CHROMIUM            chromium binary (default /usr/bin/chromium)
 *   C6OS_PAGE_TIMEOUT_MS guest-boot timeout (default 300000)
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/ host directory mount (File System Access over OPFS)
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from './serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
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
const BUILD_SCRIPT = path.join(HERE, 'build-x64-alpine.mjs');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 300000);
const BIG_BYTES = 1024 * 1024;
const LINE_COUNT = 20000;
const OPFS_DIR = 'c6os-hostdir-test';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[hostdir]', ...a);

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

function stageDist() {
	if (NO_BUILD) return;
	log('staging ' + DIST + ' with ' + path.basename(BUILD_SCRIPT));
	const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--root', DIST, '--quiet'], {
		cwd: REPO, encoding: 'utf8',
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

async function evalInPage(cdp, expression, awaitPromise = false, userGesture = false) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise, userGesture,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: ' +
			(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, predicate, timeoutMs, label, awaitPromise = false) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression, awaitPromise);
			if (predicate(last)) return last;
		} catch { /* the context may be reloading */ }
		await sleep(120);
	}
	throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last).slice(0, 800)}`);
}

/* The keystrokes this script types.  Shifted characters need modifiers=8 so
 * chromium reports the shifted key rather than the base one. */
const KEY_CODES = {
	' ': { code: 'Space', vk: 32 },
	'/': { code: 'Slash', vk: 191 },
	'-': { code: 'Minus', vk: 189 },
	'.': { code: 'Period', vk: 190 },
	"'": { code: 'Quote', vk: 222 },
	'>': { code: 'Period', vk: 190, shift: true },
	'<': { code: 'Comma', vk: 188, shift: true },
	';': { code: 'Semicolon', vk: 186 },
};

function keyParams(ch) {
	if (ch === '\r') {
		return { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
			unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
	}
	const special = KEY_CODES[ch];
	if (special) {
		const modifiers = special.shift ? 8 : 0;
		return { type: 'keyDown', key: ch, code: special.code, text: ch,
			unmodifiedText: special.shift ? ch.toLowerCase() : ch,
			windowsVirtualKeyCode: special.vk, nativeVirtualKeyCode: special.vk, modifiers };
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
	const upper = ch.toUpperCase();
	return { type: 'keyUp', key: ch, code: 'Key' + upper,
		windowsVirtualKeyCode: upper.charCodeAt(0), nativeVirtualKeyCode: upper.charCodeAt(0) };
}

async function typeText(cdp, text) {
	for (const ch of String(text)) {
		await cdp.send('Input.dispatchKeyEvent', keyParams(ch));
		await cdp.send('Input.dispatchKeyEvent', keyUpParams(ch));
		await sleep(22);
	}
}

/* Click a HUD element the way a user would (a real input event with the
 * transient activation a permission request needs). */
async function clickHud(cdp, id) {
	const box = await evalInPage(cdp, `(() => {
		const el = document.getElementById(${JSON.stringify(id)});
		if (!el) return null;
		el.scrollIntoView({ block: 'center' });
		const r = el.getBoundingClientRect();
		return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
	})()`);
	if (!box || !box.w) throw new Error('#' + id + ' is not clickable: ' + JSON.stringify(box));
	for (const type of ['mousePressed', 'mouseReleased']) {
		await cdp.send('Input.dispatchMouseEvent', {
			type, x: box.x, y: box.y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0,
		});
	}
	await sleep(60);
	return box;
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

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-hostdir-chromium-'));
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync', '--disable-extensions',
			'--mute-audio', '--no-proxy-server', '--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
			'--window-size=1280,800', '--remote-allow-origins=*',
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
		await cdp.send('Page.navigate', { url: server.url });
		log('navigated ' + server.url);

		await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.crossOriginIsolated === true &&
				(s.stage === 'running' || s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'cross-origin isolated guest running');
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /(^|\n)# /.test(stripAnsi(String(t || ''))), TIMEOUT_MS,
			'initial interactive prompt');
		log('guest shell prompt visible');

		/* Type one guest command and wait until its output matches `expect`. */
		const run = async (line, expect, label) => {
			const cut = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
			await evalInPage(cdp, 'window.__C6OS.focus()');
			await typeText(cdp, line + '\r');
			await waitFor(cdp, `window.__C6OS.termText().slice(${cut})`,
				(t) => expect.test(stripAnsi(String(t || ''))), 45000, label);
			log('guest `' + line + '` -> ' + label);
		};

		/* ---- 1. the HUD control exists ----------------------------------- */
		const hudBefore = await evalInPage(cdp, `(() => {
			const open = document.getElementById('hostdir-open');
			const off = document.getElementById('hostdir-unmount');
			const st = document.getElementById('hostdir-status');
			const pt = document.getElementById('hostdir-point');
			const rm = document.getElementById('hostdir-remount');
			return {
				point: pt ? { tag: pt.tagName, value: pt.value, type: pt.type } : null,
				remount: rm ? { hidden: rm.hidden, text: rm.textContent.trim() } : null,
				open: !!open,
				openText: open ? open.textContent.trim() : null,
				openTitle: open ? open.title : null,
				openTag: open ? open.tagName : null,
				unmount: !!off,
				unmountHidden: off ? off.hidden : null,
				unmountText: off ? off.textContent.trim() : null,
				status: st ? st.textContent : null,
				supported: window.__C6OS.hostDir.supported(),
			};
		})()`);
		log('HUD host-dir control: ' + JSON.stringify(hudBefore));
		if (!hudBefore || !hudBefore.open) failures.push('HUD has no #hostdir-open button');
		if (hudBefore && hudBefore.openTag !== 'BUTTON') {
			failures.push('#hostdir-open is a <' + hudBefore.openTag + '>, not a <button> (showDirectoryPicker needs a click)');
		}
		if (!hudBefore || !/打开本机目录/.test(String(hudBefore.openText || ''))) {
			failures.push('the open button does not say 打开本机目录…: ' + JSON.stringify(hudBefore && hudBefore.openText));
		}
		if (!hudBefore || !/File System Access/.test(String(hudBefore.openTitle || ''))) {
			failures.push('the open button title does not explain what is mounted');
		}
		if (!hudBefore || hudBefore.unmount !== true || hudBefore.unmountHidden !== true) {
			failures.push('the unmount button must exist and start hidden: ' + JSON.stringify(hudBefore));
		}
		if (!hudBefore || !hudBefore.point || hudBefore.point.tag !== 'INPUT') {
			failures.push('the HUD has no mount-point <input>: ' + JSON.stringify(hudBefore && hudBefore.point));
		} else if (hudBefore.point.value !== '/host') {
			failures.push('the mount-point input starts at ' + JSON.stringify(hudBefore.point.value) + ', expected "/host"');
		}
		if (!hudBefore || !hudBefore.remount || hudBefore.remount.hidden !== true) {
			failures.push('the 更改挂载点 button must exist and start hidden: ' + JSON.stringify(hudBefore && hudBefore.remount));
		}
		if (!hudBefore || hudBefore.supported !== true) {
			failures.push('hostDir.supported() is false in this chromium: ' + JSON.stringify(hudBefore && hudBefore.supported));
		}

		/* ---- 2. fixtures inside a real OPFS directory --------------------- */
		const fixture = await evalInPage(cdp, `(async () => {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_DIR)}, { create: true });
			const existing = [];
			for await (const [name, h] of dir.entries()) existing.push([name, h.kind]);
			for (const [name, kind] of existing) await dir.removeEntry(name, { recursive: kind === 'directory' });
			const write = async (name, data) => {
				const fh = await dir.getFileHandle(name, { create: true });
				const w = await fh.createWritable();
				await w.write({ type: 'write', position: 0, data });
				await w.close();
			};
			const big = new Uint8Array(${BIG_BYTES});
			let x = 0x12345678;
			for (let i = 0; i < big.length; i += 1) {
				x ^= (x << 13) >>> 0; x >>>= 0;
				x ^= x >>> 17;
				x ^= (x << 5) >>> 0; x >>>= 0;
				big[i] = x & 0xff;
			}
			await write('big.bin', big);
			const lines = [];
			for (let i = 1; i <= ${LINE_COUNT}; i += 1) lines.push('line-' + String(i).padStart(5, '0') + '-payload');
			await write('lines.txt', new TextEncoder().encode(lines.join('\\n') + '\\n'));
			await write('seed.txt', new TextEncoder().encode('seed-content\\n'));
			return { name: dir.name, kind: dir.kind, kept: existing.length, big: big.length };
		})()`, true);
		log('OPFS fixture: ' + JSON.stringify(fixture));
		if (!fixture || fixture.kind !== 'directory') failures.push('could not create the OPFS fixture directory: ' + JSON.stringify(fixture));

		/* ---- 3. mount it through the user entry point --------------------- */
		const mounted = await evalInPage(cdp, `(async () => {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_DIR)});
			return await window.__C6OS.hostDir.mountHandle(dir, { point: '/host', source: 'opfs' });
		})()`, true);
		log('hostDir.mountHandle -> ' + JSON.stringify(mounted));
		if (!mounted || mounted.ok !== true) {
			throw new Error('mountHandle rejected the OPFS directory: ' + JSON.stringify(mounted));
		}
		const statusMounted = await waitFor(cdp, 'window.__C6OS.hostDir.status()',
			(s) => s && s.mounted === true && s.point === '/host', 30000, 'host directory mounted');
		log('hostDir.status -> mounted=' + statusMounted.mounted + ' point=' + statusMounted.point +
			' name=' + JSON.stringify(statusMounted.name));
		if (!statusMounted.name) failures.push('status.hostDir.name is empty');
		if (statusMounted.permission && statusMounted.permission !== 'granted') {
			failures.push('status.hostDir.permission=' + statusMounted.permission);
		}

		const hudMounted = await evalInPage(cdp, `(() => {
			const off = document.getElementById('hostdir-unmount');
			const st = document.getElementById('hostdir-status');
			return { hidden: off.hidden, text: st.textContent };
		})()`);
		log('HUD while mounted: ' + JSON.stringify(hudMounted));
		if (hudMounted.hidden !== false) failures.push('#hostdir-unmount is still hidden after mounting');
		if (!hudMounted.text || !hudMounted.text.length) failures.push('#hostdir-status is empty after mounting');

		/* ---- 3b. the mount point is the user's choice --------------------- */
		/* Same handle, same grant, new path: type it in the HUD and press
		 * 更改挂载点.  No picker, no permission prompt. */
		const MP = '/mnt/usb';
		const ESC_MP = MP.replace(/\//g, '\\/');
		const typed = await evalInPage(cdp, `(() => {
			const pt = document.getElementById('hostdir-point');
			const rm = document.getElementById('hostdir-remount');
			pt.value = ${JSON.stringify(MP)};
			pt.dispatchEvent(new Event('input', { bubbles: true }));
			return { value: pt.value, remountHidden: rm.hidden };
		})()`);
		log('typed mount point: ' + JSON.stringify(typed));
		if (!typed || typed.remountHidden !== false) {
			failures.push('the 更改挂载点 button stays hidden while mounted: ' + JSON.stringify(typed));
		}
		await clickHud(cdp, 'hostdir-remount');
		const statusMoved = await waitFor(cdp, 'window.__C6OS.hostDir.status()',
			(s) => s && s.mounted === true && s.point === MP, 30000, 'remounted at ' + MP);
		log('after 更改挂载点: point=' + statusMoved.point + ' name=' + JSON.stringify(statusMoved.name));
		if (statusMoved.name !== statusMounted.name) {
			failures.push('the remount re-picked a different directory: ' + JSON.stringify(statusMoved.name));
		}

		await run('ls ' + MP, /seed\.txt/, 'the mount is visible at ' + MP);
		await run('ls /host', /No such file or directory/, '/host is ENOENT once the mount moved');
		await run('cat /proc/mounts', new RegExp('hostdir ' + ESC_MP + ' hostdir rw'), '/proc/mounts lists the new point');
		await run('df ' + MP, new RegExp('hostdir .*' + ESC_MP), 'df names the mount point and its own capacity');

		/* Every invalid point is refused with its own code, and a refused
		 * remount leaves the live mount where it was. */
		const refused = await evalInPage(cdp, `window.__C6OS.hostDir.remount('/etc')`, true);
		log('hostDir.remount("/etc") -> ' + JSON.stringify(refused));
		if (!refused || refused.ok !== false) {
			failures.push('remount to the image path /etc was accepted: ' + JSON.stringify(refused));
		} else if (refused.code !== 'image-collision') {
			failures.push('remount(/etc) returned code ' + JSON.stringify(refused.code) + ', expected image-collision');
		}
		const stillMounted = await evalInPage(cdp, 'window.__C6OS.hostDir.status()');
		log('status after the refused remount: ' + JSON.stringify(stillMounted).slice(0, 300));
		if (!stillMounted || stillMounted.mounted !== true || stillMounted.point !== MP) {
			failures.push('a refused remount lost the live mount: ' + JSON.stringify(stillMounted));
		}
		const codes = await evalInPage(cdp, `(() => {
			const out = {};
			for (const p of ['/', '/a/../b', '/a//b', '/host/sub', 'host', ${JSON.stringify(MP)} + '/']) {
				try { out[p] = window.__C6OS.hostDir.validate(p); }
				catch (err) { out[p] = { error: String(err && err.message) }; }
			}
			return out;
		})()`);
		log('validate() codes: ' + JSON.stringify(Object.fromEntries(
			Object.entries(codes || {}).map(([k, v]) => [k, v && v.code]))));
		const wantCodes = {
			'/': 'root',
			'/a/../b': 'dot-segment',
			'/a//b': 'empty-segment',
			'/host/sub': 'nested',
			host: 'not-absolute',
			[MP + '/']: 'trailing-slash',
		};
		for (const [point, code] of Object.entries(wantCodes)) {
			const got = (codes || {})[point] || {};
			if (got.ok !== false || got.code !== code) {
				failures.push('validate(' + JSON.stringify(point) + ') = ' +
					JSON.stringify(got) + ', expected code ' + JSON.stringify(code));
			}
		}
		const hudReason = await evalInPage(cdp, `(() => {
			const st = document.getElementById('hostdir-status');
			return { text: st.textContent, bad: st.getAttribute('data-bad') };
		})()`);
		if (!hudReason || !/image|shadowing|\/etc/i.test(String(hudReason.text || ''))) {
			failures.push('the HUD does not explain why /etc was refused: ' + JSON.stringify(hudReason));
		}
		const inputAfterRefusal = await evalInPage(cdp,
			`document.getElementById('hostdir-point').value`);
		if (inputAfterRefusal !== MP) {
			failures.push('the mount-point input shows ' + JSON.stringify(inputAfterRefusal) +
				' after a refused change, expected ' + MP);
		}

		/* ---- 4. the guest reads and writes the host directory ------------ */
		await run('ls -d ' + MP, new RegExp(ESC_MP + '\\s*\\n'), 'the mount point exists');
		await run("echo MA''RK-X > " + MP + '/w.txt', /(^|\n)# /, 'shell prompt after the write');
		await run('cat ' + MP + '/w.txt', /MARK-X/, 'cat of the file the guest just wrote');
		await run('wc -c ' + MP + '/big.bin', new RegExp('\\b' + BIG_BYTES + '\\b'), 'wc -c of the 1 MiB OPFS fixture');
		await run("sed -n '19999p' " + MP + '/lines.txt', /line-19999-payload/, 'a read at a deep offset');
		await run('mkdir ' + MP + '/hd', /(^|\n)# /, 'mkdir in the mount');
		await run('touch ' + MP + '/t.txt', /(^|\n)# /, 'touch (utimensat is a documented no-op)');
		await run('ls ' + MP, /w\.txt/, 'ls ' + MP + ' after mkdir/touch');

		/* The bytes must be in the *browser's* file system, not just in the
		 * guest's overlay: read the OPFS file back in the page. */
		const readBack = await evalInPage(cdp, `(async () => {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_DIR)});
			const out = {};
			for (const name of ['w.txt', 'hd', 't.txt']) {
				try {
					const fh = await dir.getFileHandle(name);
					const file = await fh.getFile();
					out[name] = { size: file.size, text: await file.text() };
				} catch (err) {
					out[name] = { error: String(err && err.name) };
				}
			}
			try { out.hdDir = (await dir.getDirectoryHandle('hd')).kind; }
			catch (err) { out.hdDir = 'error:' + String(err && err.name); }
			return out;
		})()`, true);
		log('OPFS after guest writes: ' + JSON.stringify(readBack));
		if (!readBack || !readBack['w.txt'] || readBack['w.txt'].text !== 'MARK-X\n') {
			failures.push('the guest write did not reach the OPFS file: ' + JSON.stringify(readBack && readBack['w.txt']));
		}
		if (readBack && readBack.hdDir !== 'directory') {
			failures.push('mkdir in the mount did not create an OPFS directory: ' + JSON.stringify(readBack && readBack.hdDir));
		}
		if (readBack && (!readBack['t.txt'] || readBack['t.txt'].error)) {
			failures.push('touch did not create the OPFS file: ' + JSON.stringify(readBack && readBack['t.txt']));
		}

		await run('rm ' + MP + '/w.txt', /(^|\n)# /, 'rm in the mount');
		await run('cat ' + MP + '/w.txt', /No such file or directory/, 'the removed file is gone for the guest');
		const gone = await evalInPage(cdp, `(async () => {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_DIR)});
			try { await dir.getFileHandle('w.txt'); return 'still-there'; }
			catch (err) { return String(err && err.name); }
		})()`, true);
		log('OPFS after rm: w.txt -> ' + gone);
		if (gone !== 'NotFoundError') failures.push('rm did not remove the OPFS file: ' + gone);

		/* ---- 5. unmount hides it from the guest -------------------------- */
		const unmounted = await evalInPage(cdp, 'window.__C6OS.hostDir.unmount()', true);
		log('hostDir.unmount -> ' + JSON.stringify(unmounted));
		if (!unmounted || unmounted.ok !== true) failures.push('unmount() did not resolve ok: ' + JSON.stringify(unmounted));
		await waitFor(cdp, 'window.__C6OS.hostDir.status()',
			(s) => s && s.mounted === false, 15000, 'host directory unmounted');
		await run('ls ' + MP, /No such file or directory/, 'ls ' + MP + ' after unmount is ENOENT');
		const hudAfter = await evalInPage(cdp, `(() => {
			const off = document.getElementById('hostdir-unmount');
			const st = document.getElementById('hostdir-status');
			return { hidden: off.hidden, text: st.textContent, mounted: window.__C6OS.hostDir.status().mounted };
		})()`);
		log('HUD after unmount: ' + JSON.stringify(hudAfter));
		if (hudAfter.hidden !== true) failures.push('#hostdir-unmount is visible after unmount');
		/* The refusal message belonged to a mount point that is now gone: it
		 * must not be left on screen as if the unmount failed. */
		if (/refusing to mount/.test(String(hudAfter.text || ''))) {
			failures.push('a stale refusal message survives a successful unmount: ' + JSON.stringify(hudAfter.text));
		}

		const finalStatus = await evalInPage(cdp, 'window.__C6OS.hostDir.status()');
		log('hostDir.status after unmount: ' + JSON.stringify(finalStatus));
		const exec = finalStatus && finalStatus.executor;
		if (!exec) failures.push('status.hostDir.executor is missing');
		else {
			if (!(exec.requests > 20)) failures.push('the executor only served ' + exec.requests + ' requests');
			if (exec.timeouts) failures.push('the SAB bridge timed out ' + exec.timeouts + ' time(s)');
			if (exec.lastError && exec.errors === exec.requests) {
				failures.push('every host-directory request failed: ' + JSON.stringify(exec.lastError));
			}
			if (exec.errors > exec.requests) failures.push('executor.errors=' + exec.errors);
			if (!(exec.bytesRead >= BIG_BYTES)) {
				failures.push('only ' + exec.bytesRead + ' bytes read from the host directory, expected >= ' + BIG_BYTES);
			}
			/* The guest wrote exactly "MARK-X\n" (7 bytes); mkdir/touch create
			 * empty files, so that is the whole payload. */
			if (!(exec.bytesWritten >= 7)) {
				failures.push('only ' + exec.bytesWritten + ' bytes written to the host directory');
			}
		}
		/* ---- 6. {handle, point} survive a reload ------------------------- */
		const remountedData = await evalInPage(cdp, `(async () => {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_DIR)});
			return await window.__C6OS.hostDir.mountHandle(dir, { point: '/data' });
		})()`, true);
		log('mounted at /data -> ' + JSON.stringify(remountedData));
		if (!remountedData || remountedData.ok !== true) {
			failures.push('could not mount at /data: ' + JSON.stringify(remountedData));
		}
		const stored = await evalInPage(cdp, `(async () => {
			const open = () => new Promise((res, rej) => {
				const req = indexedDB.open('c6os-hostdir');
				req.onsuccess = () => res(req.result);
				req.onerror = () => rej(req.error);
			});
			let db = null;
			try {
				db = await open();
				if (!db.objectStoreNames.contains('handles')) return { ok: false, error: 'no handles store' };
				const rec = await new Promise((res, rej) => {
					const tx = db.transaction('handles', 'readonly');
					const q = tx.objectStore('handles').get('last');
					q.onsuccess = () => res(q.result);
					q.onerror = () => rej(q.error);
				});
				if (!rec) return { ok: false, error: 'no record' };
				return { ok: true, point: rec.point, name: String((rec.handle && rec.handle.name) || ''),
					kind: rec.handle && rec.handle.kind };
			} catch (err) {
				return { ok: false, error: String((err && err.name) || err) };
			} finally { try { if (db) db.close(); } catch { /* ignore */ } }
		})()`, true);
		log('persisted record: ' + JSON.stringify(stored));
		if (!stored || stored.ok !== true || stored.point !== '/data') {
			failures.push('the mount point was not persisted together with the handle: ' + JSON.stringify(stored));
		}

		await cdp.send('Page.reload', { ignoreCache: false });
		await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(x) => x && (x.stage === 'running' || x.state === 'DONE' || x.state === 'FAILED'),
			TIMEOUT_MS, 'guest booting after the reload');
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /(^|\n)# /.test(stripAnsi(String(t || ''))), TIMEOUT_MS, 'prompt after the reload');
		log('guest shell prompt visible again after the reload');
		let restoredStatus = null;
		try {
			restoredStatus = await waitFor(cdp, 'window.__C6OS.hostDir.status()',
				(s) => s && s.mounted === true && s.point === '/data', 25000,
				'the saved mount restored after the reload');
		} catch {
			/* The browser may want a click to re-grant: do exactly what the user
			 * does — press 打开本机目录…. */
			log('auto-restore did not happen; clicking #hostdir-open');
			await clickHud(cdp, 'hostdir-open');
			restoredStatus = await waitFor(cdp, 'window.__C6OS.hostDir.status()',
				(s) => s && s.mounted === true && s.point === '/data', 30000,
				'the saved mount restored after a click');
		}
		log('restored: point=' + restoredStatus.point + ' name=' + JSON.stringify(restoredStatus.name));
		const restoredInput = await evalInPage(cdp, 'document.getElementById("hostdir-point").value');
		if (restoredInput !== '/data') {
			failures.push('after the reload the mount-point input shows ' +
				JSON.stringify(restoredInput) + ', expected "/data"');
		}
		await run('ls /data', /seed\.txt/, 'the restored mount is live at /data in the guest');
		await run('cat /proc/mounts', /hostdir \/data hostdir rw/, '/proc/mounts after the restore');
		const restoredHud = await evalInPage(cdp, 'document.getElementById("hostdir-status").textContent');
		if (!/\/data/.test(String(restoredHud || ''))) {
			failures.push('the HUD does not name /data after the reload: ' + JSON.stringify(restoredHud));
		}

		if (pageErrors.length) {
			failures.push('page exceptions: ' + pageErrors.slice(0, 5).join(' | '));
		}

		if (failures.length) {
			console.error('FAIL: chromium host directory mount (' + failures.length + '):');
			for (const f of failures) console.error('  - ' + f);
			const text = stripAnsi(String(await evalInPage(cdp, 'window.__C6OS.termText()').catch(() => '')));
			console.error('--- guest transcript tail ---');
			console.error(text.split('\n').slice(-40).join('\n'));
			process.exitCode = 1;
			return;
		}
		console.log('PASS: chromium /c6os/ host directory mount (File System Access over OPFS)');
	} finally {
		await cleanup();
	}
}

main().catch(async (err) => {
	console.error('FAIL: chromium host directory mount: ' + ((err && err.stack) || err));
	process.exit(1);
});