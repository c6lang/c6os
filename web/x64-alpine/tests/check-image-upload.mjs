#!/usr/bin/env node
/*
 * check-image-upload.mjs — headless Chromium acceptance for the page's manual
 * firmware upload (HUD "upload image").
 *
 * The user picks a `.c6img.gz` (produced by tools/x64-docker-image.mjs); the
 * page reads it locally, inflates/validates it with web/image-firmware.mjs,
 * terminates the old Worker and re-boots the SAME wasm guest from the uploaded
 * image.  Nothing is sent to a server and the image runs inside the wasm guest.
 *
 * Proves, in a real browser against the staged /c6os/ tree:
 *   - the HUD has a real <input type=file id="image-upload"> with the firmware
 *     accept list, and the picker label is present;
 *   - window.__C6OS.upload(<tiny firmware>) resolves { ok:true }, status.upload
 *     reports { name, bytes, encoding:'gzip', source:'upload' } and the
 *     Worker's meta.image.source is 'upload' (it did NOT fetch image.bin);
 *   - the re-booted guest shell is really the uploaded rootfs: `ls /` lists
 *     UPLOADED and `cat /UPLOADED` prints the marker;
 *   - an invalid (corrupt-gzip) upload resolves { ok:false }, shows #err, and
 *     leaves the previous guest RUNNING (a typed `echo still-alive` still
 *     answers) with status.stage restored and status.state not FAILED.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-image-upload.mjs [--dist DIR] [--no-build]
 * Env:
 *   C6OS_DIST           staged tree to serve (default web/dist)
 *   C6OS_SKIP_BUILD=1   do not run tools/wasm-browser/build-x64-alpine.mjs
 *   CHROMIUM            chromium binary (default /usr/bin/chromium)
 *   C6OS_PAGE_TIMEOUT_MS guest-boot timeout (default 300000)
 *
 * Success ends with exactly:
 * PASS: chromium /c6os/ image upload boots the guest from the uploaded firmware
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';
import { buildTinyFirmware, UPLOAD_MARKER } from './image-upload-fixture.mjs';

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[upload]', ...a);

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

async function waitFor(cdp, expression, predicate, timeoutMs, label, awaitPromise = false) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression, awaitPromise);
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

async function main() {
	let server = null;
	let child = null;
	let cdp = null;
	let profileDir = null;
	let fixture = null;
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
		if (fixture) { try { await fixture.cleanup(); } catch { /* ignore */ } }
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM);
		});
		fixture = await buildTinyFirmware();
		log('firmware fixture ' + fixture.path + ' (' + fixture.bytes.length + ' B gz)');
		stageDist();
		server = await startPagesServer({ port: 0, root: DIST, prefix: '/c6os', quiet: false });
		log('server: ' + server.url + ' -> ' + DIST);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-image-upload-chromium-'));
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

		/* First load registers coi-serviceworker and reloads; wait for the
		 * isolated document and the initial interactive shell. */
		await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.crossOriginIsolated === true &&
				(s.stage === 'running' || s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'cross-origin isolated guest running');
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /(^|\n)# /.test(stripAnsi(String(t || ''))), TIMEOUT_MS,
			'initial interactive prompt');
		log('initial guest shell prompt visible');

		/* ---- HUD control is present -------------------------------------- */
		const hud = await evalInPage(cdp, `(() => {
			const input = document.getElementById('image-upload');
			const label = document.getElementById('upload-label');
			return {
				input: !!input,
				type: input ? input.type : null,
				accept: input ? input.accept : null,
				label: label ? label.textContent.trim() : null,
				title: label ? label.title : null,
				status: document.getElementById('upload-status').textContent,
			};
		})()`);
		log('HUD upload control: ' + JSON.stringify(hud));
		if (!hud || !hud.input || hud.type !== 'file') failures.push('HUD has no file input#image-upload');
		if (!hud || !/\.c6img/.test(String(hud.accept || ''))) {
			failures.push('upload input accept list lacks .c6img: ' + JSON.stringify(hud && hud.accept));
		}
		if (!hud || !/upload image/i.test(String(hud.label || ''))) {
			failures.push('upload label missing: ' + JSON.stringify(hud && hud.label));
		}
		if (!hud || !/wasm guest/i.test(String(hud.title || ''))) {
			failures.push('upload label title does not say the image runs in the wasm guest');
		}

		/* ---- valid upload: boot the guest from the tiny firmware ---------- */
		const b64 = Buffer.from(fixture.bytes).toString('base64');
		const uploaded = await evalInPage(cdp, `(async () => {
			const bin = atob(${JSON.stringify(b64)});
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
			return await window.__C6OS.upload(bytes, 'tiny.c6img.gz');
		})()`, true);
		log('__C6OS.upload -> ' + JSON.stringify(uploaded));
		if (!uploaded || uploaded.ok !== true) {
			throw new Error('valid firmware upload was rejected: ' + JSON.stringify(uploaded));
		}
		if (uploaded.bytes !== fixture.bytes.length) {
			failures.push('upload.bytes=' + uploaded.bytes + ' != file size ' + fixture.bytes.length);
		}
		if (uploaded.encoding !== 'gzip') failures.push('upload.encoding=' + uploaded.encoding);

		const booted = await waitFor(cdp,
			'(() => { try { return window.__C6OS.status(); } catch (e) { return { error: String(e) }; } })()',
			(s) => s && s.upload && s.upload.source === 'upload' &&
				s.meta && s.meta.image && s.meta.image.source === 'upload' &&
				s.stage === 'running',
			TIMEOUT_MS, 'uploaded firmware guest running');
		log('uploaded boot: upload=' + JSON.stringify(booted.upload) +
			' meta.image=' + JSON.stringify(booted.meta && booted.meta.image));
		if (booted.upload.bytes !== fixture.bytes.length) {
			failures.push('status.upload.bytes=' + booted.upload.bytes + ' != ' + fixture.bytes.length);
		}
		if (booted.upload.encoding !== 'gzip') failures.push('status.upload.encoding=' + booted.upload.encoding);
		if (!(booted.meta.image.entries >= 4)) failures.push('meta.image.entries=' + booted.meta.image.entries);
		if (!(booted.meta.image.blobBytes > 0)) failures.push('meta.image.blobBytes=' + booted.meta.image.blobBytes);

		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /(^|\n)# /.test(stripAnsi(String(t || ''))), 60000,
			'prompt of the uploaded guest');
		const lsStart = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await evalInPage(cdp, 'window.__C6OS.focus()');
		await typeText(cdp, 'ls /\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${lsStart})`,
			(t) => /UPLOADED/.test(stripAnsi(String(t || ''))), 30000, 'ls / UPLOADED');
		log('uploaded guest `ls /` -> UPLOADED');
		const catStart = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'cat /UPLOADED\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${catStart})`,
			(t) => stripAnsi(String(t || '')).includes(UPLOAD_MARKER.trim()), 30000,
			'cat /UPLOADED marker');
		log('uploaded guest `cat /UPLOADED` -> ' + JSON.stringify(UPLOAD_MARKER.trim()));
		const hudAfter = await evalInPage(cdp, `(() => ({
			status: document.getElementById('upload-status').textContent,
			err: document.getElementById('err').style.display,
			errText: document.getElementById('err').textContent,
		}))()`);
		log('HUD after upload: ' + JSON.stringify(hudAfter));
		if (!/tiny\.c6img\.gz/.test(String(hudAfter.status || ''))) {
			failures.push('HUD upload status does not name the firmware: ' + JSON.stringify(hudAfter.status));
		}
		if (hudAfter.err !== 'none' && hudAfter.err !== '') {
			failures.push('#err is showing after a valid upload: ' + JSON.stringify(hudAfter.errText));
		}

		/* ---- invalid upload: reject, keep the live guest ------------------ */
		const beforeBad = await evalInPage(cdp, 'window.__C6OS.status()');
		const bad = await evalInPage(cdp, `(async () => await window.__C6OS.upload(
			new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0xde, 0xad]),
			'broken.c6img.gz'))()`, true);
		log('invalid upload -> ' + JSON.stringify(bad));
		if (!bad || bad.ok !== false) failures.push('invalid firmware upload was not rejected: ' + JSON.stringify(bad));
		if (!bad || !bad.error) failures.push('invalid upload returned no error text');
		const badUi = await waitFor(cdp, `(() => {
			const s = window.__C6OS.status();
			const err = document.getElementById('err');
			return {
				display: err.style.display, text: err.textContent,
				uploadError: s.uploadError, state: s.state, stage: s.stage,
				worker: s.worker,
			};
		})()`, (v) => v && v.display === 'block' && /rejected/i.test(String(v.text || '')),
		20000, '#err shows the rejected upload');
		log('invalid upload UI: ' + JSON.stringify(badUi));
		if (!badUi.uploadError) failures.push('status.uploadError is empty after a rejected upload');
		if (badUi.state === 'FAILED') failures.push('rejected upload marked the live guest FAILED');
		if (badUi.stage === 'upload') failures.push('rejected upload left stage at "upload"');
		if (badUi.worker !== true) failures.push('rejected upload stopped the Worker (status.worker=' + badUi.worker + ')');
		if (!beforeBad || beforeBad.worker !== true) failures.push('initial guest was not running before the bad upload');

		/* The old guest still owns the same SAB/terminal. */
		const aliveStart = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await evalInPage(cdp, 'window.__C6OS.focus()');
		await typeText(cdp, 'echo still-alive\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${aliveStart})`,
			(t) => /still-alive\r?\n/.test(stripAnsi(String(t || ''))), 30000,
			'old guest still answers after a rejected upload');
		log('old guest still runs after the rejected upload');
		const afterBad = await evalInPage(cdp, 'window.__C6OS.status()');
		if (!(afterBad.c6WriteBytes > beforeBad.c6WriteBytes)) {
			failures.push('c6_wasm_write bytes did not grow after the rejected upload');
		}

		/* ---- exit the uploaded guest ------------------------------------- */
		await typeText(cdp, 'exit\r');
		const finalStatus = await waitFor(cdp,
			'(() => { try { return window.__C6OS.status(); } catch (e) { return { error: String(e) }; } })()',
			(s) => s && (s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'uploaded shell exit');
		if (finalStatus.state !== 'DONE') {
			failures.push('uploaded guest failed on exit: ' + JSON.stringify(finalStatus.error || finalStatus));
		}
		log('uploaded guest exit rc=' + (finalStatus.exit && finalStatus.exit.rc) +
			' elapsedMs=' + (finalStatus.exit && finalStatus.exit.elapsedMs));

		/* ---- page hygiene: no host logging by default -------------------- */
		const hostConsole = consoleLines.filter((l) => /\[c6os-page\]|\[worker\]|\[x4d\]/.test(l));
		if (hostConsole.length) {
			failures.push('host console logging emitted with debug off: ' + hostConsole.slice(0, 5).join(' | '));
		}
		if (pageErrors.length) failures.push('page exceptions: ' + pageErrors.join(' | '));

		if (failures.length) throw new Error(failures.join('; '));

		const screen = stripAnsi(await evalInPage(cdp, 'window.__C6OS.screenText()'));
		console.log('--- uploaded guest screen ---');
		console.log(screen);
		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR, 'check-image-upload.log'), [
			`dist=${DIST}`,
			`url=${server.url}`,
			`firmware=${fixture.path}`,
			`firmware_bytes=${fixture.bytes.length}`,
			`upload=${JSON.stringify(booted.upload)}`,
			`meta_image=${JSON.stringify(booted.meta.image)}`,
			`invalid_upload=${JSON.stringify(bad)}`,
			`old_guest_after_reject=alive (c6WriteBytes ${beforeBad.c6WriteBytes} -> ${afterBad.c6WriteBytes})`,
			`exit_rc=${finalStatus.exit && finalStatus.exit.rc}`,
			'--- screen ---',
			screen,
			'PASS: chromium /c6os/ image upload boots the guest from the uploaded firmware',
		].join('\n') + '\n');
		console.log('PASS: chromium /c6os/ image upload boots the guest from the uploaded firmware');
	} catch (err) {
		console.error('FAIL: chromium /c6os/ image upload: ' +
			(err && err.stack ? err.stack : err));
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR, 'check-image-upload.log'),
				'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n' +
				consoleLines.slice(-60).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();