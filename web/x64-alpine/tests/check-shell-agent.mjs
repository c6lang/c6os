#!/usr/bin/env node
/*
 * check-shell-agent.mjs — headless Chromium acceptance for the X4c one-page
 * c6os Alpine shell with the real uya-agent TUI started from the guest shell.
 *
 * Proves, in a real browser:
 *   - the GitHub Pages /c6os/ subpath works with no server-provided COOP/COEP:
 *     coi-serviceworker.js registers at scope /c6os/ and the reloaded document
 *     has `crossOriginIsolated === true` and a SharedArrayBuffer;
 *   - the page's xterm.js renders the c6os boot line and the guest's output;
 *   - the guest is the x64lang-lifted x86_64 Alpine BusyBox: `echo hi` and
 *     `ls /` really ran inside c6os (C6_WRITE_* counters grew, no page code
 *     produced those bytes);
 *   - real CDP keystrokes travel xterm -> SAB IN ring -> c6os TTY host, whose
 *     line discipline echoes them and bumps TTY_ECHO_BYTES;
 *   - the page exposes no command-execution API (no eval/exec/run path).
 *
 * Success ends with exactly: PASS: chromium /c6os/ c6os-x64lang-alpine shell + uya-agent TUI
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
/* Host logging is opt-in in the page (index.html `debug: false`).  The
 * default run proves it stays silent; C6OS_PAGE_DEBUG=1 loads ?debug=1 and
 * proves the same [c6os] host lines appear when asked for. */
const PAGE_DEBUG = process.env.C6OS_PAGE_DEBUG === '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check]', ...a);

/* termText() is the raw worker transcript; the full-applet BusyBox `ls`
 * colorizes paths, so word-boundary assertions must run on ANSI-stripped
 * text.  `from` is an optional transcript offset expression. */
const termPlain = (from = null) =>
	'String(window.__C6OS.termText() || "")' +
	(from === null ? '' : '.slice(' + from + ')') +
	'.replace(/\\u001b\\[[0-?]*[ -/]*[@-~]/g, "")';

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

async function pressArrowLeft(cdp) {
	const p = { code: 'ArrowLeft', key: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 };
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...p });
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
	await sleep(120);
}

async function pressCtrlC(cdp) {
	const p = { code: 'KeyC', key: 'c', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 67, modifiers: 2 };
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...p });
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
	await sleep(120);
}

function plainLines(text) {
	return String(text || '').replace(/\r\n?/g, '\n').split('\n');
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
		log('server: ' + server.url + ' (GitHub Pages semantics: no COOP/COEP headers)');
		if (!server.url.includes('/c6os/')) throw new Error('server URL is not a /c6os/ subpath: ' + server.url);

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-x64-alpine-chromium-'));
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
		const interactiveUrl = server.url + (PAGE_DEBUG ? '?debug=1' : '');
		await cdp.send('Page.navigate', { url: interactiveUrl });
		log('navigated ' + interactiveUrl + ' (default guest: interactive Alpine ash' +
			(PAGE_DEBUG ? ', page debug logging on' : ', page debug logging off') + ')');

		/* ---- drive the interactive ash shell with real keystrokes ------- */
		/* First load registers coi-serviceworker and reloads; wait until the
		 * controlled document is actually cross-origin isolated before
		 * touching __C6OS (the first document fails that check by design). */
		await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return null; } })()',
			(s) => s && s.crossOriginIsolated === true &&
				(s.stage === 'running' || s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'cross-origin isolated interactive shell running');
		await evalInPage(cdp, 'window.__C6OS.focus()');
		await typeText(cdp, 'echo hi\r');
		await waitFor(cdp, 'window.__C6OS.termText()',
			(t) => /(^|\n)# /.test(t || '') && /(^|\n)hi(\r?\n|$)/.test(t || ''),
			30000, 'interactive prompt and echo hi');
		await typeText(cdp, 'ls /\r');
		await waitFor(cdp, termPlain(),
			(t) => /\bbin\b/.test(t || '') && /\betc\b/.test(t || '') && /\busr\b/.test(t || ''),
			30000, 'interactive ls / output');
		/* ---- run the real uya-agent TUI through the guest shell ---------- */
		/* The page's worker.js hands the guest a PATH-only envp, so a bare
		 * `uya-agent` runs on the agent's own https://api.deepseek.com/v1
		 * with no API key and the committed binary prints `error: no API
		 * key…` and exits instead of drawing the TUI this case drives (the
		 * same reason smoke-pipe2-node.mjs used to time out).  This suite
		 * proves the page -> SAB -> TTY path, not the network, so it opts
		 * into the documented offline default exactly as a user can:
		 * UYA_AGENT_OFFLINE=1 makes the launch line inject
		 * http://127.0.0.1:9/v1 + sk-c6os-x4b-offline, so the submitted turn
		 * below is a deterministic offline failure. */
		const optInText = await evalInPage(cdp, 'window.__C6OS.termText()');
		const optInLen = String(optInText).length;
		await typeText(cdp, 'export UYA_AGENT_OFFLINE=1\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${optInLen})`,
			(t) => /(^|\n)# /.test(t || ''), 30000,
			'interactive prompt after the offline opt-in');
		const beforeTui = await evalInPage(cdp, 'window.__C6OS.status()');
		const tuiStartLen = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'uya-agent\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${tuiStartLen})`,
			(t) => /Ask anything/.test(t || '') && /Monitor/.test(t || '') &&
				/Full access/.test(t || '') && /ctrl\+p commands/.test(t || ''),
			120000, 'real uya-agent TUI first screen');
		console.log('real uya-agent TUI first screen visible');
		await typeText(cdp, 'hello');
		await sleep(400);
		await pressArrowLeft(cdp);
		await typeText(cdp, 'X');
		await waitFor(cdp, `window.__C6OS.termText().slice(${tuiStartLen})`,
			(t) => String(t || '').includes('hellXo'), 10000, 'TUI left-arrow edit');
		const editText = await evalInPage(cdp, `window.__C6OS.termText().slice(${tuiStartLen})`);
		if (String(editText).includes('helloX')) throw new Error('left arrow was not handled by the TUI');
		console.log('TUI line editor: hellXo');
		await typeText(cdp, '\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${tuiStartLen})`,
			(t) => String(t || '').includes('失败'), 30000, 'TUI offline turn failure');
		console.log('TUI Enter submitted real agent turn (offline failure)');
		const backStartLen = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await pressCtrlC(cdp);
		await sleep(600);
		await pressCtrlC(cdp);
		await waitFor(cdp, `window.__C6OS.termText().slice(${backStartLen})`,
			(t) => /# /.test(String(t || '')), 30000, 'shell prompt after TUI');
		console.log('Ctrl-C twice returned to shell prompt');
		await typeText(cdp, 'echo after\r');
		await waitFor(cdp, `window.__C6OS.termText().slice(${backStartLen})`,
			(t) => /after\r?\n/.test(String(t || '')), 10000, 'echo after output');
		console.log('shell still works after agent: echo after -> after');
		const afterLen = String(await evalInPage(cdp, 'window.__C6OS.termText()')).length;
		await typeText(cdp, 'ls /\r');
		await waitFor(cdp, termPlain(afterLen),
			(t) => /\bbin\b/.test(String(t || '')) && /\betc\b/.test(String(t || '')), 10000, 'ls / after TUI');
		console.log('shell still works after agent: ls / -> real listing');
		await typeText(cdp, 'exit\r');
		const finalStatus = await waitFor(cdp,
			'(() => { try { return window.__C6OS ? window.__C6OS.status() : null; } catch (e) { return { error: String(e) }; } })()',
			(s) => s && (s.state === 'DONE' || s.state === 'FAILED'),
			TIMEOUT_MS, 'interactive shell exit');
		if (finalStatus.state !== 'DONE') {
			throw new Error('page failed before done: ' + JSON.stringify(finalStatus.error || finalStatus));
		}
		const stats = finalStatus.stats || {};
		const wasmMeta = (finalStatus.meta && finalStatus.meta.wasm) || {};
		log('wasm delivery: agentEncoding=' + wasmMeta.agentEncoding +
			' agentTransferBytes=' + wasmMeta.agentTransferBytes +
			' agentBytes=' + wasmMeta.agentBytes);
		if (wasmMeta.agentEncoding !== 'gzip') {
			failures.push('agent was not loaded through the gzip path: ' + wasmMeta.agentEncoding);
		}
		if (!(wasmMeta.agentTransferBytes > 0 && wasmMeta.agentTransferBytes < wasmMeta.agentBytes)) {
			failures.push('agent gzip transferBytes=' + wasmMeta.agentTransferBytes +
				' (raw=' + wasmMeta.agentBytes + ')');
		}
		const moduleRuns = stats.moduleRuns || [];
		if (moduleRuns.length !== 1) failures.push('expected one uya-agent module run, got ' + moduleRuns.length);
		else {
			const run = moduleRuns[0];
			if (run.name !== 'uya-agent') failures.push('module name=' + run.name);
			if (run.rc !== 0) failures.push('module rc=' + run.rc);
			if (run.returned) failures.push('module returned instead of exit');
			if (run.trap) failures.push('module trap=' + run.trap);
			if (!(run.guestCalls > 0)) failures.push('module guestCalls=0');
		}
		for (const [name, value] of [['c6WriteCalls', beforeTui.c6WriteCalls], ['c6WriteBytes', beforeTui.c6WriteBytes], ['guestInBytes', beforeTui.guestInBytes], ['ttyEchoBytes', beforeTui.ttyEchoBytes], ['inHead', beforeTui.inHead]]) {
			if (!(Number.isFinite(value) && finalStatus[name] > value)) failures.push('counter ' + name + ' did not grow across TUI: ' + value + ' -> ' + finalStatus[name]);
		}
		/* The page drains the OUT ring on a timer; wait until every guest byte
		 * of `echo hi` + `ls /` has reached xterm before asserting. */
		await waitFor(cdp, termPlain(),
			(t) => /(^|\n)hi(\r?\n|$)/.test(t || '') &&
				/\bbin\b/.test(t || '') && /\betc\b/.test(t || '') && /\busr\b/.test(t || ''),
			15000, 'guest output drained to xterm');
		const transcriptRaw = await evalInPage(cdp, 'window.__C6OS.termText()');
		const screenBefore = await evalInPage(cdp, 'window.__C6OS.screenText()');
		log('boot: state=' + finalStatus.state +
			' crossOriginIsolated=' + finalStatus.crossOriginIsolated +
			' sab=' + finalStatus.sabAvailable +
			' exit=' + finalStatus.exit.rc +
			' elapsed=' + finalStatus.exit.elapsedMs + 'ms');
		const sw = await evalInPage(cdp,
			'(() => ({ controller: navigator.serviceWorker && navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null, coi: window.__B0_COI__ || null }))()');
		log('coi-serviceworker: ' + JSON.stringify(sw));
		if (!sw || !sw.controller || !/\/c6os\/coi-serviceworker\.js$/.test(sw.controller)) {
			failures.push('coi-serviceworker is not controlling the /c6os/ page: ' + JSON.stringify(sw));
		}
		log('counters after guest: c6WriteCalls=' + finalStatus.c6WriteCalls +
			' c6WriteBytes=' + finalStatus.c6WriteBytes +
			' echoBytes=' + finalStatus.ttyEchoBytes);
		log('terminal after guest:\n' + screenBefore);

		/* ---- real keystrokes -> xterm -> SAB -> c6os tty host ------------- */
		 const baseEcho = finalStatus.ttyEchoBytes || 0;
		const baseInHead = finalStatus.inHead || 0;
		await evalInPage(cdp, 'window.__C6OS.focus()');
		await typeText(cdp, 'typed via xterm\r');
		const echoStatus = await waitFor(cdp,
			'(() => { try { return window.__C6OS.status(); } catch (e) { return { error: String(e) }; } })()',
			(s) => s && (s.ttyEchoBytes || 0) > baseEcho,
			20000, 'tty echo of typed keys');
		await sleep(400);
		const screenAfter = await evalInPage(cdp, 'window.__C6OS.screenText()');
		const transcriptAfter = await evalInPage(cdp, 'window.__C6OS.termText()');
		log('after typing: inHead ' + baseInHead + ' -> ' + echoStatus.inHead +
			', echoBytes ' + baseEcho + ' -> ' + echoStatus.ttyEchoBytes +
			', guestInBytes=' + echoStatus.guestInBytes);

		/* ---- assertions --------------------------------------------------- */
		const text = transcriptRaw || '';
		const lines = plainLines(stripAnsi(text));
		if (!(finalStatus.crossOriginIsolated === true)) failures.push('crossOriginIsolated is false');
		if (!(finalStatus.sabAvailable === true)) failures.push('SharedArrayBuffer unavailable');
		/* Guest software-MMU capability: the shipped x64 guest exports the
		 * opt-in API, the Worker forwards it in `booted`/`exit`, status()
		 * reports 'soft', and the HUD carries the compact indicator.  This is
		 * a capability claim from the exports, not proof of every access. */
		if (finalStatus.mmu !== 'soft') {
			failures.push('status.mmu=' + JSON.stringify(finalStatus.mmu) + " (expected 'soft')");
		}
		if (!Array.isArray(finalStatus.mmuApi) ||
			!finalStatus.mmuApi.includes('x64_mmu_bootstrap')) {
			failures.push('status.mmuApi lacks x64_mmu_bootstrap: ' +
				JSON.stringify(finalStatus.mmuApi));
		}
		const hudText = await evalInPage(cdp,
			"document.getElementById('isolation').textContent");
		log('HUD isolation=' + JSON.stringify(hudText) + ' status.mmu=' + finalStatus.mmu +
			' mmuApi=' + finalStatus.mmuApi.length + ' exports');
		if (!/MMU soft/.test(String(hudText || ''))) {
			failures.push('HUD isolation indicator lacks "MMU soft": ' +
				JSON.stringify(hudText));
		}
		if (!(finalStatus.c6WriteCalls > 0)) failures.push('no c6_wasm_write calls from the guest');
		if (!(finalStatus.c6WriteBytes > 0)) failures.push('c6_wasm_write byte counter is zero');
		if (!(echoStatus.ttyEchoBytes > baseEcho)) failures.push('typed keystrokes were not echoed by the TTY host');
		if (!(echoStatus.inHead > baseInHead)) failures.push('typed bytes never reached the SAB input ring');
		const hiIdx = lines.findIndex((l) => l.trim() === 'hi');
		if (hiIdx < 0) failures.push('guest `echo hi` output line missing');
		const lsBlock = lines.slice(hiIdx + 1).join('\n');
		for (const name of ['bin', 'dev', 'etc', 'usr', 'home', 'lib', 'proc']) {
			if (!new RegExp('(^|\\s)' + name + '(\\s|$)').test(lsBlock)) {
				failures.push(`guest ls / output missing "${name}"`);
			}
		}
		/* Host logging is off by default; the same [c6os] host lines must come
		 * back when the page is loaded with ?debug=1 (C6OS_PAGE_DEBUG=1). */
		const screenText = stripAnsi(screenAll(screenBefore, screenAfter));
		if (PAGE_DEBUG) {
			if (!/\[c6os\] booting c6os wasm kernel/.test(screenText)) {
				failures.push('no visible c6os boot line in xterm (debug on)');
			}
			if (!/guest program \(built into the wasm by x64lang\): busybox ash \(interactive\)/.test(stripAnsi(screenBefore))) {
				failures.push('page does not state the interactive guest provenance (debug on)');
			}
			if (!consoleLines.some((l) => l.includes('[c6os-page]'))) {
				failures.push('no [c6os-page] console log with debug on');
			}
		} else {
			if (/\[c6os\]/.test(screenText)) {
				failures.push('host [c6os] line rendered in xterm with debug off');
			}
			const hostConsole = consoleLines.filter((l) => /\[c6os-page\]|\[worker\]|\[x4d\]/.test(l));
			if (hostConsole.length) {
				failures.push('host console logging emitted with debug off: ' +
					hostConsole.slice(0, 5).join(' | '));
			}
		}
		if (!/typed via xterm/.test(stripAnsi(screenAfter))) {
			failures.push('typed line did not render in xterm');
		}
		if (stats.traps && stats.traps.length) failures.push('adapter traps: ' + stats.traps.join(' | '));
		if (!(stats.guestCalls > 0 && stats.kernelCalls > 0)) failures.push('adapter counters are empty');
		if (!(stats.syscalls && stats.syscalls.getdents64 > 0)) failures.push('guest never called getdents64');
		if (!(finalStatus.exit && finalStatus.exit.rc === 0)) failures.push('interactive shell exit code is not 0');
		if (!/(^|\n)# /.test(stripAnsi(text))) failures.push('interactive prompt "# " missing');
		/* No page-side command execution surface. */
		const apiKeys = await evalInPage(cdp, 'JSON.stringify(Object.keys(window.__C6OS))');
		for (const forbidden of ['exec', 'eval', 'run', 'runCommand', 'spawn', 'system', 'shell']) {
			if (JSON.parse(apiKeys).includes(forbidden)) failures.push('page exposes command API: ' + forbidden);
		}
		const pageSource = await fsp.readFile(path.join(DIST, 'web', 'page.js'), 'utf8');
		if (/eval\s*\(|new Function|child_process|execCommand/.test(pageSource)) {
			failures.push('page.js contains a JavaScript eval/exec path');
		}
		if (pageErrors.length) failures.push('page exceptions: ' + pageErrors.join(' | '));

		if (failures.length) throw new Error(failures.join('; '));

		console.log('--- captured xterm text ---');
		console.log(stripAnsi(screenAfter));
		console.log('--- counters ---');
		console.log(JSON.stringify({
			crossOriginIsolated: finalStatus.crossOriginIsolated,
			sabAvailable: finalStatus.sabAvailable,
			c6WriteCalls: finalStatus.c6WriteCalls,
			c6WriteBytes: finalStatus.c6WriteBytes,
			ttyEchoBytes: echoStatus.ttyEchoBytes,
			guestInBytes: echoStatus.guestInBytes,
			inHead: echoStatus.inHead,
			readCalls: echoStatus.readCalls,
			guestOutBytes: echoStatus.guestOutBytes,
			adapter: {
				guestCalls: stats.guestCalls,
				kernelCalls: stats.kernelCalls,
				c6WriteCalls: stats.c6WriteCalls,
				c6WriteBytes: stats.c6WriteBytes,
				syscalls: stats.syscalls,
				traps: stats.traps,
			},
			exit: finalStatus.exit.rc,
			elapsedMs: finalStatus.exit.elapsedMs,
			consoleErrorLines: consoleLines.filter((l) => /error|exception/i.test(l)).slice(-10),
		}, null, 2));

		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR, 'check-shell-agent.log'), [
			`dist=${DIST}`,
			`url=${server.url}`,
			`crossOriginIsolated=${finalStatus.crossOriginIsolated}`,
			`sabAvailable=${finalStatus.sabAvailable}`,
			`exit=${finalStatus.exit.rc}`,
			`c6_wasm_write_calls=${finalStatus.c6WriteCalls}`,
			`c6_wasm_write_bytes=${finalStatus.c6WriteBytes}`,
			`agent_encoding=${wasmMeta.agentEncoding}`,
			`agent_transfer_bytes=${wasmMeta.agentTransferBytes}`,
			`agent_wasm_bytes=${wasmMeta.agentBytes}`,
			`tty_echo_bytes=${echoStatus.ttyEchoBytes}`,
			`guest_in_bytes=${echoStatus.guestInBytes}`,
			`read_calls=${echoStatus.readCalls}`,
			`stats=${JSON.stringify(stats)}`,
			'--- screen ---',
			stripAnsi(screenAfter),
			'PASS: chromium /c6os/ c6os-x64lang-alpine shell + uya-agent TUI',
		].join('\n') + '\n');
		console.log('PASS: chromium /c6os/ c6os-x64lang-alpine shell + uya-agent TUI');
	} catch (err) {
		console.error('FAIL: chromium /c6os/ c6os-x64lang-alpine shell + uya-agent TUI: ' +
			(err && err.stack ? err.stack : err));
		console.error('page console tail:');
		for (const line of consoleLines.slice(-40)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR, 'check-page.log'),
				'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n' +
				consoleLines.slice(-60).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

function screenAll(...parts) {
	return parts.filter(Boolean).join('\n');
}

main();