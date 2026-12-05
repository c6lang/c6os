#!/usr/bin/env node
/*
 * Headless acceptance for the wasm-alpine browser TTY.
 *
 *   node tools/wasm-alpine-pages/browser/check-browser-tty.mjs
 *
 * What it proves (all from a real headless Chromium, not Node):
 *   1. build.mjs produced a Worker bundle containing the real
 *      tools/wasm-linux/linux-host.mjs + vfs.mjs and a minimal BusyBox image;
 *   2. the page starts that bundle as a DedicatedWorker, the Worker fetches
 *      image.json + the image into memfs and runs runWasm('/bin/sh') with
 *      hostExec disabled;
 *   3. the guest ash prints its real banner and cwd-aware prompt through the
 *      SAB output ring to xterm; the first prompt is exactly `/home/user #`,
 *      matching the Worker's real cwd rather than a hardcoded `/ #`;
 *   4. the page side line editor locally echoes the typed command line
 *      `echo ALPINE-WASM-OK`; the guest still produces a separate, real
 *      `ALPINE-WASM-OK` output line (not the command echo), and `ls /bin`
 *      lists busybox - all executed by the wasm guest;
 *   5. `help` is served by the page as a local `[help]` block (48 BusyBox
 *      applets including wget/ifconfig/ping, busybox --list, apk + /repo/wasm,
 *      the curl subset, Tab completion, colored ls and the missing git) that
 *      never enters the guest transcript, and the guest still runs
 *      `ls /bin` afterwards;
 *   6. the root directory is really populated in the Worker memfs: `ls /`
 *      lists the image roots (bin/dev/etc/home/proc/root/tmp), `pwd` initially
 *      prints `/home/user`, `cd /home` leaves prompt `/home #` and `pwd`
 *      `/home`, `cd /tmp` leaves `/tmp #`, `cd /` leaves `/ #`, and `ls /home`
 *      still runs; `ps`, `top -b -n 1` and `free` read the live guest /proc
 *      (real pid 1 row, Mem:/CPU: title rows);
 *   7. interactive full-screen input is real: after `top\r` has painted its
 *      screen, a bare `q` (no Enter) reaches the guest through raw mode, top
 *      exits, the ash prompt returns and a subsequent real `ls /` lists the
 *      image roots again; `Ctrl+C` is exercised as the fallback. `top -b -n 1`
 *      remains on the normal line editor;
 *   8. Ctrl+C is a real terminal SIGINT, not data: `cat` (no args) echoes
 *      `hello`, Ctrl+C terminates it with WIFSIGNALED status 130, `ps` no
 *      longer lists it, the ash prompt returns and `ls /` still runs; Ctrl+C
 *      on an empty prompt does not kill the shell;
 *   9. the integrated apk lifecycle is real guest execution, not page text:
 *      `apk --version` prints apk-tools 2.14.13 for wasm32,
 *      `apk add --root / --allow-untrusted --repository /repo/wasm hello`
 *      prints `Installing hello (1.0-r0)`, `hello` runs the unpacked wasm
 *      payload and prints `hello from wasm apk`, `apk info` lists hello, and
 *      `apk del hello` prints `Purging hello (1.0-r0)`;
 *  10. page, tty-layout import and Worker URLs carry the same ASSET_VERSION
 *      query, so a stale cached Worker cannot silently pair with a new page;
 *  11. page-side Tab completion edits only the local line (command names and
 *      image paths/cwd), `ifconfig lo` reports the real guest loopback, a
 *      real LS_COLORS/TERM/isatty `ls` emits ANSI SGR, a failed `cd` prints
 *      ash's can't-cd error and the shell still answers `echo alive`;
 *  12. then `close()` keeps the EOF rc=0 semantics.
 *
 * Success ends with exactly:  PASS: wasm-alpine 48-applet apk userland
 * Failure prints page console / Worker error / terminal tail and exits 1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const BUILD_ROOT = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'browser');
const SITE_DIR = path.join(BUILD_ROOT, 'site');
const BUNDLE = path.join(BUILD_ROOT, 'alpine-worker.bundle.js');
const BUILD_INFO = path.join(BUILD_ROOT, 'build-info.json');
const BUILD_SCRIPT = path.join(HERE, 'build.mjs');
const SH_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.ALPINE_TTY_TIMEOUT_MS || 120000) || 120000;
const PROMPT_TIMEOUT_MS =
	Number(process.env.ALPINE_TTY_PROMPT_TIMEOUT_MS || 90000) || 90000;
const COMMAND_TIMEOUT_MS =
	Number(process.env.ALPINE_TTY_COMMAND_TIMEOUT_MS || 30000) || 30000;
const EXPECTED_ECHO = 'ALPINE-WASM-OK';
const EXPECTED_BANNER = 'BusyBox v1.38.0';
const EXPECTED_APPLET_COUNT = 48;
const EXPECTED_ASSET_VERSION = '14';
const EXPECTED_INITIAL_PROMPT = '/home/user #';
const PROMPT_LINE_RE = /^(?:\/|~)[^\n]* #\s*$/;
const PROMPT_ANY_RE = /^(?:\/|~)[^\n]* #\s*$/m;
const MISSING_APPLETS = ['git'];
const APK_VERSION = 'apk-tools 2.14.13-r0, compiled for wasm32.';
const APK_ADD_COMMAND =
	'apk add --root / --allow-untrusted --repository /repo/wasm hello';
const APK_INSTALL_RE = /\(1\/1\) Installing hello \(1\.0-r0\)/;
const APK_PURGE_RE = /\(1\/1\) Purging hello \(1\.0-r0\)/;
const HELLO_LINE = 'hello from wasm apk';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-tty]', ...args);
const truncate = (text, max) => {
	const value = String(text == null ? '' : text);
	return value.length > max
		? value.slice(0, max) + '\n... <' + (value.length - max) + ' chars>'
		: value;
};
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const relative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

/* ---- build freshness ----------------------------------------------------- */

const SOURCE_FILES = [
	...fs.readdirSync(HERE)
		.filter((name) => /\.(mjs|js|html)$/.test(name))
		.map((name) => path.join(HERE, name)),
	path.join(REPO_ROOT, 'tools', 'wasm-linux', 'linux-host.mjs'),
	path.join(REPO_ROOT, 'tools', 'wasm-linux', 'vfs.mjs'),
	SH_WASM,
];

function walkFiles(dir, out = []) {
	for (const name of fs.readdirSync(dir)) {
		const file = path.join(dir, name);
		const stat = fs.statSync(file);
		if (stat.isDirectory()) walkFiles(file, out);
		else out.push({ file, mtimeMs: stat.mtimeMs, bytes: stat.size });
	}
	return out;
}

function needsBuild() {
	if (!fs.existsSync(BUNDLE) || !fs.existsSync(BUILD_INFO) ||
		!fs.existsSync(path.join(SITE_DIR, 'alpine.html')) ||
		!fs.existsSync(path.join(SITE_DIR, 'image.json'))) {
		return 'build artifacts missing';
	}
	const builtAt = fs.statSync(BUILD_INFO).mtimeMs;
	for (const file of SOURCE_FILES) {
		if (!fs.existsSync(file)) return 'source missing: ' + relative(file);
		if (fs.statSync(file).mtimeMs > builtAt) return 'source newer: ' + relative(file);
	}
	const imageDirs = [
		process.env.WASM_ALPINE_IMAGE ? path.resolve(process.env.WASM_ALPINE_IMAGE) : null,
		path.join(REPO_ROOT, 'build', 'wasm-alpine-image', 'image'),
		path.join(REPO_ROOT, 'tools', 'wasm-alpine-image', 'image'),
	].filter(Boolean);
	for (const imageDir of imageDirs) {
		if (!fs.existsSync(imageDir) || !fs.statSync(imageDir).isDirectory()) continue;
		for (const entry of walkFiles(imageDir)) {
			if (entry.mtimeMs > builtAt) return 'image newer: ' + relative(entry.file);
		}
	}
	return null;
}

function ensureBuild() {
	const reason = needsBuild();
	if (!reason) {
		log('build artifacts are current');
		return;
	}
	log('rebuilding: ' + reason);
	const result = spawnSync(process.execPath, [BUILD_SCRIPT], {
		cwd: REPO_ROOT,
		stdio: 'inherit',
	});
	if (result.status !== 0) {
		throw new Error('build.mjs failed with status ' + result.status);
	}
}

function verifyBuildInfo() {
	const info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
	const bundle = fs.readFileSync(BUNDLE);
	const siteBundle = fs.readFileSync(path.join(SITE_DIR, 'alpine-worker.bundle.js'));
	const manifestText = fs.readFileSync(path.join(SITE_DIR, 'image.json'), 'utf8');
	const manifest = JSON.parse(manifestText);
	const busybox = fs.readFileSync(path.join(SITE_DIR, 'image', 'bin', 'busybox'));
	const apk = fs.readFileSync(path.join(SITE_DIR, 'image', 'usr', 'bin', 'apk'));
	const repoIndex = fs.readFileSync(
		path.join(SITE_DIR, 'image', 'repo', 'wasm', 'wasm32', 'APKINDEX.tar.gz'));
	const repoPackage = fs.readFileSync(
		path.join(SITE_DIR, 'image', 'repo', 'wasm', 'wasm32', 'hello-1.0-r0.apk'));
	const problems = [];
	if (sha256(bundle) !== info.bundleSha256) problems.push('bundle sha256 mismatch');
	if (bundle.length !== info.bundleBytes) problems.push('bundle size mismatch');
	if (!bundle.equals(siteBundle)) problems.push('site bundle != build bundle');
	if (sha256(manifestText) !== info.image.manifestSha256) {
		problems.push('image.json sha256 mismatch');
	}
	if (sha256(busybox) !== info.image.busyboxSha256) {
		problems.push('site busybox sha256 mismatch');
	}
	if (busybox.length !== info.image.busyboxBytes) {
		problems.push('site busybox size mismatch');
	}
	if (manifest.format !== 'wasm-linux-alpine-image/1') {
		problems.push('image manifest format=' + manifest.format);
	}
	if (!manifest.entries.some((entry) => entry.kind === 'symlink' &&
		entry.path === '/bin/sh' && entry.target === 'busybox')) {
		problems.push('image has no /bin/sh -> busybox symlink');
	}
	if (!manifest.apk || manifest.apk.path !== '/usr/bin/apk') {
		problems.push('image manifest has no /usr/bin/apk metadata');
	} else {
		if (apk.length !== manifest.apk.bytes) problems.push('site apk size mismatch');
		if (sha256(apk) !== manifest.apk.sha256) problems.push('site apk sha256 mismatch');
		if (manifest.apk.version !== 'apk-tools 2.14.13-r0') {
			problems.push('image apk version=' + manifest.apk.version);
		}
	}
	if (apk.length !== info.image.apkBytes) problems.push('build-info apk size mismatch');
	if (sha256(apk) !== info.image.apkSha256) problems.push('build-info apk sha256 mismatch');
	if (!manifest.repo || manifest.repo.path !== '/repo/wasm' ||
		!Array.isArray(manifest.repo.packages) ||
		!manifest.repo.packages.some((pkg) => pkg.name === 'hello' &&
			pkg.path === '/repo/wasm/wasm32/hello-1.0-r0.apk')) {
		problems.push('image manifest has no local /repo/wasm hello package');
	}
	if (repoIndex.length !== info.image.repoIndexBytes) {
		problems.push('site repo index size mismatch');
	}
	if (repoPackage.length !== info.image.repoPackageBytes) {
		problems.push('site repo package size mismatch');
	}
	if (repoPackage.length < 8 || repoPackage[0] !== 0x1f || repoPackage[1] !== 0x8b) {
		problems.push('site hello package is not gzip-compressed');
	}
	if (problems.length) throw new Error('stale build: ' + problems.join(', '));
	return { info, manifest, busybox, apk };
}

/* ---- local HTTP server with COOP/COEP ------------------------------------ */

const MIME_TYPES = new Map([
	['.html', 'text/html; charset=utf-8'],
	['.js', 'text/javascript; charset=utf-8'],
	['.mjs', 'text/javascript; charset=utf-8'],
	['.css', 'text/css; charset=utf-8'],
	['.json', 'application/json; charset=utf-8'],
	['.wasm', 'application/wasm'],
	['.txt', 'text/plain; charset=utf-8'],
]);

function startServer() {
	const server = http.createServer((request, response) => {
		let pathname;
		try {
			pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
		} catch {
			response.writeHead(400).end('bad url');
			return;
		}
		if (pathname === '/' || pathname === '') pathname = '/index.html';
		const file = path.resolve(SITE_DIR, '.' + pathname);
		if (file !== SITE_DIR && !file.startsWith(SITE_DIR + path.sep)) {
			response.writeHead(403).end('forbidden');
			return;
		}
		fs.readFile(file, (error, data) => {
			if (error) {
				response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
				response.end('not found: ' + pathname);
				return;
			}
			const type = MIME_TYPES.get(path.extname(file).toLowerCase()) ||
				'application/octet-stream';
			response.writeHead(200, {
				'Content-Type': type,
				'Content-Length': data.length,
				'Cache-Control': 'no-store',
				// Required for SharedArrayBuffer in a non-cross-origin-isolated
				// deployment.  GitHub Pages needs coi-serviceworker.js instead.
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});
			response.end(data);
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			resolve({
				server,
				url: 'http://127.0.0.1:' + server.address().port + '/',
			});
		});
	});
}

/* ---- minimal CDP client (same approach as the spike checker) -------------- */

function parseConsoleArg(arg) {
	if (!arg) return '';
	if (arg.value !== undefined) {
		return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
	}
	if (arg.unserializableValue !== undefined) return arg.unserializableValue;
	if (arg.description) return arg.description;
	return arg.type || '?';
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
						resolve: (value) => { clearTimeout(timer); res(value); },
						reject: (error) => { clearTimeout(timer); rej(error); },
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

		ws.addEventListener('open', () => {
			opened = true;
			resolve(api);
		});
		ws.addEventListener('error', () => {
			if (!opened) reject(new Error('DevTools websocket error'));
		});
		ws.addEventListener('close', () => {
			closed = true;
			for (const entry of pending.values()) entry.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let message;
			try { message = JSON.parse(event.data); } catch { return; }
			if (message.id) {
				const entry = pending.get(message.id);
				if (!entry) return;
				pending.delete(message.id);
				if (message.error) {
					entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
				} else {
					entry.resolve(message.result);
				}
			} else if (message.method) {
				for (const fn of listeners.get(message.method) || []) {
					try { fn(message.params || {}); } catch (error) {
						console.error('[check-tty] listener error: ' + error);
					}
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
	throw new Error('chromium did not write DevToolsActivePort within ' + timeoutMs + 'ms');
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			const response = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (response.ok) {
				const list = await response.json();
				const page = list.find((target) => target.type === 'page' &&
					target.webSocketDebuggerUrl);
				if (page) return page;
			}
			lastError = new Error('/json/list -> HTTP ' + response.status);
		} catch (error) {
			lastError = error;
		}
		await sleep(100);
	}
	throw new Error('no page target from DevTools: ' +
		((lastError && lastError.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression,
		returnByValue: true,
		awaitPromise: false,
		userGesture: true,
	});
	if (result && result.exceptionDetails) {
		return { __exception: result.exceptionDetails.text || 'exception' };
	}
	return result && result.result ? result.result.value : undefined;
}

const PROBE_EXPR =
	'(() => { const a = window.__ALPINE; if (!a) return null; ' +
	'let s = null, t = "", scr = "", echo = "", pending = ""; ' +
	'try { s = a.status(); } catch (e) { s = { statusError: String(e) }; } ' +
	'try { t = a.termText(); } catch (e) { t = ""; } ' +
	'try { scr = a.screenText ? a.screenText() : ""; } catch (e) { scr = ""; } ' +
	'try { echo = a.localEchoText ? a.localEchoText() : ""; } catch (e) { echo = ""; } ' +
	'try { pending = a.pendingLine ? a.pendingLine() : ""; } catch (e) { pending = ""; } ' +
	'return JSON.stringify({ status: s, text: t.slice(-20000), textLen: t.length, ' +
	'screen: String(scr).slice(-30000), echo: String(echo).slice(-4000), ' +
	'pending: String(pending).slice(-4000) }); })()';

async function probe(cdp) {
	const raw = await evalInPage(cdp, PROBE_EXPR);
	if (typeof raw !== 'string' || !raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/*
 * The guest really colors its output (TERM=xterm-256color, LS_COLORS set and
 * stdout is a tty), so the raw guest transcript carries sequences such as
 * "\x1b[1;32mbusybox\x1b[m".  Line-level comparisons are written against the
 * visible text, and a `\b` word boundary cannot match between the "m" that
 * terminates an SGR sequence and the entry's first letter - `/\bbusybox\b/`
 * fails on "\x1b[1;32mbusybox\x1b[m" even though the terminal shows busybox.
 * Strip CSI/OSC/Fe escapes for matching only.  The transcript itself is never
 * rewritten: the dedicated color assertion below still reads raw
 * `\x1b[...m` bytes straight out of `probe.text`.
 */
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_FE_RE = /\x1b[@-Z\\-_]/g;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/;
const ANSI_SGR_ALL_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text) {
	return String(text == null ? '' : text)
		.replace(ANSI_OSC_RE, '')
		.replace(ANSI_CSI_RE, '')
		.replace(ANSI_FE_RE, '');
}

function linesOf(text) {
	return stripAnsi(text)
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.split('\n')
		.map((line) => line.replace(/[ \t]+$/, ''));
}

/*
 * Guest output can begin on the same line as the shell prompt: ash writes
 * "/home/user # " without a newline and a command's first output byte follows.
 * The prompt is cwd-aware (PS1='${PWD} # '), so strip any leading prompt
 * (including repeated prompts after empty commands) before comparing.  The
 * page line editor writes the command echo locally, but the guest transcript
 * passed here contains only bytes received from the guest, so the exact
 * comparison still rejects an echoed "echo <word>" command line.
 */
const PROMPT_PREFIX_RE = /^(?:(?:\/|~)[^\n]*? #\s*)+/;
function stripPromptPrefix(line) {
	return String(line).replace(PROMPT_PREFIX_RE, '').trim();
}

function findGuestOutputLine(text, expected) {
	return linesOf(text).filter((line) => stripPromptPrefix(line) === expected);
}

/* Match the locally echoed command line on the rendered screen. */
function findCommandEchoLine(text, command) {
	return linesOf(text).filter((line) => stripPromptPrefix(line) === command);
}

function findLine(text, regex) {
	return linesOf(text).filter((line) => regex.test(line));
}

/*
 * Return only guest output produced after `mark` (an absolute transcript
 * length measured before typing).  PROBE_EXPR returns the transcript
 * tail-capped, so map the absolute mark into the returned window.
 */
function freshText(value, mark) {
	const text = String(value.text || '');
	const dropped = Math.max(0, Number(value.textLen || text.length) - text.length);
	return text.slice(Math.max(0, mark - dropped));
}

function lastPromptRow(text) {
	const rows = linesOf(text).filter((line) => line.trim());
	return rows.length ? rows[rows.length - 1] : '';
}

/* A cwd-aware ash prompt: "/home/user #", "/home #", "/ #", "~ #". */
function isPromptRow(line) {
	return PROMPT_LINE_RE.test(String(line == null ? '' : line).trim());
}

function lastPromptLine(text) {
	const rows = linesOf(text).filter((line) => isPromptRow(line));
	return rows.length ? rows[rows.length - 1].trim() : '';
}

/*
 * The guest shell has no line editing and never echoes the typed line (the
 * page owns local echo), so ash's next prompt can follow the previous prompt
 * on the same guest-only transcript line: "/home/user # /home #".  Collect
 * every "<PWD> # " occurrence and return the last path, i.e. the cwd ash
 * itself printed most recently.  This reads guest bytes only, never the
 * page's local echo.
 */
function lastGuestPromptPath(text) {
	const plain = linesOf(text).join('\n');
	const matches = [...plain.matchAll(/(\/[^\n#]*?) #/g)];
	return matches.length ? matches[matches.length - 1][1].trim() : '';
}

/*
 * Change directory through the real guest shell, then prove both halves of
 * the cwd contract: ash prints "<dir> #" and the next `pwd` prints <dir>.
 */
async function assertCdPrompt(cdp, dir, expectedPrompt, expectedPwd) {
	const command = 'cd ' + dir + '\r';
	await typeWithCdp(cdp, command);
	log('typed via CDP key events: ' + JSON.stringify(command));
	const promptProbe = await waitFor(
		cdp,
		({ screen }) => {
			const rows = linesOf(screen);
			const cdRow = rows.findIndex((line) =>
				stripPromptPrefix(line) === 'cd ' + dir);
			const after = rows.slice(cdRow + 1).filter((line) => line.trim());
			return cdRow >= 0 && after.length > 0 &&
				after[after.length - 1].trim().endsWith(expectedPrompt);
		},
		COMMAND_TIMEOUT_MS,
		'ash prompt ' + expectedPrompt + ' after cd ' + dir
	);
	const promptLine = lastPromptRow(promptProbe.screen);
	if (!promptLine.trim().endsWith(expectedPrompt)) {
		throw new Error('cd ' + dir + ' did not leave prompt ' +
			JSON.stringify(expectedPrompt) + '; screen tail:\n' +
			truncate(linesOf(promptProbe.screen).slice(-25).join('\n'), 2500));
	}
	log('assertion: cd ' + dir + ' -> prompt ' + JSON.stringify(promptLine.trim()));

	const markProbe = await probe(cdp);
	const mark = markProbe ? Number(markProbe.textLen) || 0 : 0;
	await typeWithCdp(cdp, 'pwd\r');
	log('typed via CDP key events: "pwd\\\\r" (after cd ' + dir + ')');
	const pwdProbe = await waitFor(
		cdp,
		(value) => findGuestOutputLine(freshText(value, mark), expectedPwd).length > 0,
		COMMAND_TIMEOUT_MS,
		'pwd output ' + expectedPwd + ' after cd ' + dir
	);
	log('assertion: cd ' + dir + ' -> pwd printed ' +
		JSON.stringify(findGuestOutputLine(freshText(pwdProbe, mark), expectedPwd)
			.slice(-1)[0]));
	return pwdProbe;
}

async function waitFor(cdp, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last = null;
	let lastError = null;
	while (Date.now() < deadline) {
		try {
			last = await probe(cdp);
			if (last && last.status && last.status.state === 'FAILED') {
				throw new Error('page state FAILED: ' +
					(last.status.error || '<no error>') +
					(last.status.workerError && last.status.workerError.stack
						? '\n' + last.status.workerError.stack
						: ''));
			}
			if (last && predicate(last)) return last;
		} catch (error) {
			if (String(error && error.message).startsWith('page state FAILED')) throw error;
			lastError = error;
		}
		await sleep(120);
	}
	const detail = last
		? 'state=' + JSON.stringify(last.status) + '\nterminal tail:\n' +
			truncate(linesOf(last.text).slice(-30).join('\n'), 3000) +
			(last.screen ? '\nscreen tail:\n' +
				truncate(linesOf(last.screen).slice(-30).join('\n'), 3000) : '')
		: 'no __ALPINE probe' + (lastError ? ' (' + lastError.message + ')' : '');
	throw new Error('timeout waiting for ' + label + ': ' + detail);
}

async function typeInPage(cdp, text) {
	const expression =
		'(() => { try { return window.__ALPINE.type(' + JSON.stringify(text) + '); } ' +
		'catch (e) { return "ERR:" + e; } })()';
	return evalInPage(cdp, expression);
}

async function typeWithCdp(cdp, text) {
	await evalInPage(cdp, 'window.__ALPINE ? window.__ALPINE.focus() : false');
	for (const char of text) {
		if (char === '\r' || char === '\n') {
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'keyDown', key: 'Enter', code: 'Enter',
				windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
				text: '\r', unmodifiedText: '\r',
			});
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'keyUp', key: 'Enter', code: 'Enter',
				windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
			});
			continue;
		}
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyDown', key: char, text: char, unmodifiedText: char,
		});
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp', key: char,
		});
	}
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
	let serverInfo = null;
	let chromium = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const chromiumLog = [];

	const cleanup = async () => {
		if (cdp) cdp.close();
		if (chromium) {
			try { chromium.kill('SIGKILL'); } catch { /* ignore */ }
			if (chromium.exitCode === null && chromium.signalCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 3000);
					chromium.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		if (serverInfo) {
			try {
				await new Promise((resolve) => serverInfo.server.close(resolve));
			} catch { /* ignore */ }
		}
		if (profileDir) {
			try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	};

	const dumpDiagnostics = async (lastProbe) => {
		console.error('[check-tty] page console:');
		if (!consoleLines.length) console.error('[check-tty]   <none>');
		for (const line of consoleLines) console.error('[check-tty]   ' + truncate(line, 900));
		console.error('[check-tty] chromium stderr (tail):');
		const tail = chromiumLog.slice(-20);
		if (!tail.length) console.error('[check-tty]   <none>');
		for (const line of tail) console.error('[check-tty]   ' + truncate(line, 900));
		if (lastProbe) {
			console.error('[check-tty] page status:');
			console.error(truncate(JSON.stringify(lastProbe.status, null, 2), 6000));
			console.error('[check-tty] terminal tail:');
			console.error(truncate(linesOf(lastProbe.text).slice(-40).join('\n'), 4000));
			if (lastProbe.screen) {
				console.error('[check-tty] terminal screen tail:');
				console.error(truncate(linesOf(lastProbe.screen).slice(-40).join('\n'), 4000));
			}
		}
	};

	try {
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM +
				' (set CHROMIUM=/path/to/chromium)');
		});

		ensureBuild();
		const { info, manifest, busybox, apk } = verifyBuildInfo();
		log('build: bundle ' + info.bundleBytes + ' bytes sha256=' + info.bundleSha256);
		log('build: busybox ' + busybox.length + ' bytes sha256=' +
			info.image.busyboxSha256);
		log('build: apk ' + apk.length + ' bytes sha256=' + info.image.apkSha256 +
			' (' + info.image.apkVersion + ')');
		log('build: repo hello-1.0-r0.apk ' + info.image.repoPackageBytes +
			' bytes, index ' + info.image.repoIndexBytes + ' bytes');
		log('build: image source=' + info.image.source + ' (' + info.image.sourceKind +
			', ' + info.image.entries + ' entries)');
		log('build: bundled real host inputs: ' + [
			'tools/wasm-linux/linux-host.mjs',
			'tools/wasm-linux/vfs.mjs',
			'tools/wasm-alpine-pages/browser/tty-state.mjs',
		].map((name) => info.inputs.includes(name) ? name : 'MISSING ' + name).join(', '));

		serverInfo = await startServer();
		const pageUrl = serverInfo.url;
		log('server: ' + pageUrl + ' (site + COOP/COEP headers)');

		for (const [route, expectedType] of [
			['/', 'text/html'],
			['/alpine-worker.bundle.js', 'javascript'],
			['/image.json', 'application/json'],
			['/vendor/xterm/xterm.js', 'javascript'],
			['/image/bin/busybox', 'octet-stream'],
		]) {
			const response = await fetch(new URL(route, pageUrl), { cache: 'no-store' });
			const body = await response.arrayBuffer();
			const type = response.headers.get('content-type') || '';
			if (!response.ok) throw new Error('fetch ' + route + ' -> HTTP ' + response.status);
			if (!type.includes(expectedType)) {
				throw new Error('fetch ' + route + ' content-type=' + type);
			}
			log('served ' + route + ': HTTP 200, ' + body.byteLength + ' bytes, ' + type);
		}

		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'alpine-tty-chromium-'));
		const args = [
			'--headless=new',
			'--no-sandbox',
			'--disable-gpu',
			'--disable-dev-shm-usage',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			'--disable-component-update',
			'--disable-sync',
			'--disable-extensions',
			'--mute-audio',
			'--remote-allow-origins=*',
			'--remote-debugging-port=0',
			'--user-data-dir=' + profileDir,
			'about:blank',
		];
		chromium = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		chromium.stdout.on('data', (buffer) => {
			for (const line of String(buffer).split(/\r?\n/)) {
				if (line.trim()) chromiumLog.push('stdout: ' + line);
			}
		});
		chromium.stderr.on('data', (buffer) => {
			for (const line of String(buffer).split(/\r?\n/)) {
				if (line.trim()) chromiumLog.push('stderr: ' + line);
			}
		});
		chromium.once('error', (error) => chromiumLog.push('spawn error: ' + error.message));

		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const version = await (await fetch(
			'http://127.0.0.1:' + devtoolsPort + '/json/version')).json();
		log('chromium pid=' + chromium.pid + ' devtools port=' + devtoolsPort);
		log('chromium: ' + version.Browser);
		log('chromium UA: ' + version['User-Agent']);

		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);

		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map(parseConsoleArg).join(' ');
			consoleLines.push(line);
			console.log('[check-tty] ' + truncate(line, 1000));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const details = params.exceptionDetails || {};
			const text = (details.exception && details.exception.description) ||
				details.text || 'uncaught exception';
			const line = '[page:exception] ' + text;
			consoleLines.push(line);
			console.error('[check-tty] ' + truncate(line, 1000));
		});
		cdp.on('Log.entryAdded', (params) => {
			const entry = params.entry || {};
			const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
				(entry.url ? ' ' + entry.url : '');
			consoleLines.push(line);
			console.log('[check-tty] ' + truncate(line, 1000));
		});

		await cdp.send('Runtime.enable');
		await cdp.send('Log.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });
		log('navigated; waiting for the real ash prompt (timeout ' +
			PROMPT_TIMEOUT_MS + 'ms)');

		const promptProbe = await waitFor(
			cdp,
			({ status, text }) =>
				status && status.worker === true &&
				(status.promptSeen === true || PROMPT_ANY_RE.test(text)),
			PROMPT_TIMEOUT_MS,
			'shell prompt ' + EXPECTED_INITIAL_PROMPT
		);
		const status = promptProbe.status;
		if (status.assetVersion !== EXPECTED_ASSET_VERSION) {
			throw new Error('page assetVersion ' + JSON.stringify(status.assetVersion) +
				' != expected ' + JSON.stringify(EXPECTED_ASSET_VERSION) +
				'; bump index.html/page/Worker together');
		}
		if (!String(status.workerUrl || '').includes('?v=' + EXPECTED_ASSET_VERSION)) {
			throw new Error('Worker URL is not versioned with ?v=' +
				EXPECTED_ASSET_VERSION + ': ' + JSON.stringify(status.workerUrl));
		}
		log('asset version: ' + status.assetVersion + ' worker=' +
			JSON.stringify(status.workerUrl));
		log('worker: scope=' + ((status.workerEnv && status.workerEnv.scope) || '?') +
			' window=' + ((status.workerEnv && status.workerEnv.hasWindow) || false) +
			' coi=' + ((status.workerEnv && status.workerEnv.crossOriginIsolated) || false) +
			' sab=' + ((status.workerEnv && status.workerEnv.sharedArrayBuffer) || false));
		log('worker UA: ' + ((status.workerEnv && status.workerEnv.userAgent) || 'n/a'));
		log('image: ' + JSON.stringify(status.image || null));
		log('tty: ' + status.cols + 'x' + status.rows + '; hostExec disabled=' +
			JSON.stringify(status.options && status.options.hostExec));
		if (!linesOf(promptProbe.text).some((line) => line.includes(EXPECTED_BANNER))) {
			throw new Error('guest banner "' + EXPECTED_BANNER + '" not seen; terminal:\n' +
				truncate(linesOf(promptProbe.text).slice(-25).join('\n'), 2500));
		}
		log('guest banner: ' + JSON.stringify(EXPECTED_BANNER));
		const initialPromptLine = lastPromptLine(promptProbe.text);
		if (initialPromptLine !== EXPECTED_INITIAL_PROMPT) {
			throw new Error('initial prompt is ' + JSON.stringify(initialPromptLine) +
				', expected ' + JSON.stringify(EXPECTED_INITIAL_PROMPT) +
				'; terminal tail:\n' +
				truncate(linesOf(promptProbe.text).slice(-25).join('\n'), 2500));
		}
		log('prompt: ' + JSON.stringify(initialPromptLine));

		// The first prompt must reflect the Worker's real cwd, not a static
		// "/ #": ask the guest itself.
		await typeWithCdp(cdp, 'pwd\r');
		log('typed via CDP key events: "pwd\\\\r" (initial cwd)');
		const initialPwdProbe = await waitFor(
			cdp,
			({ text }) => findGuestOutputLine(text, '/home/user').length > 0,
			COMMAND_TIMEOUT_MS,
			'initial guest pwd /home/user'
		);
		log('assertion: initial pwd printed ' + JSON.stringify(
			findGuestOutputLine(initialPwdProbe.text, '/home/user').slice(-1)[0]));

		// ---- command 0c: page-side Tab completion --------------------------
		//
		// Tab is consumed by the page line editor and must NEVER be written
		// into the guest input ring.  Commands complete from the applet list,
		// path arguments from image.json plus the cwd learned from the real
		// ash prompt.  Completion only redraws the local line.
		const completionProbe = await waitFor(
			cdp,
			({ status }) => status && status.completion &&
				status.completion.ready === true,
			10000,
			'page Tab completion map'
		);
		const completionInfo = completionProbe.status.completion;
		if (!completionInfo || completionInfo.paths < 20) {
			throw new Error('completion map has too few paths: ' +
				JSON.stringify(completionInfo));
		}
		if (completionInfo.source !== 'image.json') {
			throw new Error('completion map did not load image.json: ' +
				JSON.stringify(completionInfo));
		}
		const guestEnv = (completionProbe.status.options &&
			completionProbe.status.options.env) || {};
		if (guestEnv.TERM !== 'xterm-256color' ||
			!guestEnv.LS_COLORS || guestEnv.LS_COLORS === 'none' ||
			guestEnv.ENV !== '/etc/profile') {
			throw new Error('Worker guest env has no TERM/LS_COLORS/ENV: ' +
				JSON.stringify(guestEnv));
		}
		log('completion: ' + completionInfo.paths + ' paths from ' +
			completionInfo.source + '; guest env TERM=' + guestEnv.TERM +
			' LS_COLORS=' + guestEnv.LS_COLORS.length + ' bytes ENV=' +
			guestEnv.ENV);

		// Command-name completion: "ec" + Tab -> "echo", zero guest bytes.
		await typeInPage(cdp, 'ec');
		const ecQueued = await typeInPage(cdp, '\t');
		if (ecQueued !== 0) {
			throw new Error('Tab queued ' + JSON.stringify(ecQueued) +
				' guest bytes; it must stay page-side');
		}
		const ecProbe = await waitFor(
			cdp,
			({ pending, screen }) => pending === 'echo' &&
				lastPromptRow(screen).includes('echo'),
			COMMAND_TIMEOUT_MS,
			'Tab completion ec -> echo'
		);
		if (/[\t]/.test(String(ecProbe.echo || ''))) {
			throw new Error('Tab byte leaked into the local echo log');
		}
		log('assertion: "ec" + Tab -> pendingLine ' +
			JSON.stringify(ecProbe.pending) + ' (0 guest bytes)');
		for (let i = 0; i < 4; i++) await typeInPage(cdp, '\x7f');
		await waitFor(cdp, ({ pending }) => pending === '', COMMAND_TIMEOUT_MS,
			'pendingLine cleared after Tab completion');

		// Path completion uses the cwd (/home/user) from the real prompt:
		// "cd /ho" + Tab -> "cd /home/", then Enter prints "/home #".
		await typeInPage(cdp, 'cd /ho');
		const cdTabQueued = await typeInPage(cdp, '\t');
		if (cdTabQueued !== 0) {
			throw new Error('path Tab queued ' + JSON.stringify(cdTabQueued) +
				' guest bytes; it must stay page-side');
		}
		const cdTabProbe = await waitFor(
			cdp,
			({ pending }) => /^cd \/home\/?$/.test(pending),
			COMMAND_TIMEOUT_MS,
			'Tab completion cd /ho -> cd /home'
		);
		log('assertion: "cd /ho" + Tab -> pendingLine ' +
			JSON.stringify(cdTabProbe.pending));
		await typeWithCdp(cdp, '\r');
		// The guest does not echo the submitted line, so in the guest-only
		// transcript the new prompt directly follows the previous one
		// ("/home/user # /home #").  Accept that concatenation but still
		// demand two independent facts: ash's last printed prompt path is
		// /home, and the rendered screen (local echo + guest output) shows a
		// "/home #" prompt row after the echoed "cd /home/" command.
		const cdTabPromptProbe = await waitFor(
			cdp,
			({ text, screen }) => {
				const rows = linesOf(screen);
				const echoRow = rows.findIndex((line) =>
					stripPromptPrefix(line) === 'cd /home/');
				return lastGuestPromptPath(text) === '/home' &&
					echoRow >= 0 &&
					rows.slice(echoRow + 1).some((line) =>
						line.trim() === '/home #');
			},
			COMMAND_TIMEOUT_MS,
			'guest prompt /home # after Tab-completed cd'
		);
		log('assertion: Enter after Tab completion printed ' +
			JSON.stringify('/home #') + '; last guest prompt path=' +
			JSON.stringify(lastGuestPromptPath(cdTabPromptProbe.text)));

		// ---- command 0b: CJK/grapheme-aware local editing --------------------
		const cjkLine = '中文测试';
		const cjkTyped = await typeInPage(cdp, cjkLine);
		log('typed via __ALPINE.type(): ' + JSON.stringify(cjkLine) +
			' -> bytes queued=' + JSON.stringify(cjkTyped));
		const cjkProbe = await waitFor(
			cdp,
			({ pending, screen }) => pending === cjkLine &&
				lastPromptRow(screen).includes(cjkLine),
			COMMAND_TIMEOUT_MS,
			'pendingLine and screen current row = ' + JSON.stringify(cjkLine)
		);
		log('assertion: CJK pendingLine=' + JSON.stringify(cjkProbe.pending));
		log('assertion: CJK screen current row=' +
			JSON.stringify(lastPromptRow(cjkProbe.screen)));

		const pendingAfterDelete = [];
		for (let i = 0; i < 4; i++) {
			await typeInPage(cdp, '\x7f');
			const afterDelete = await probe(cdp);
			pendingAfterDelete.push(afterDelete ? afterDelete.pending : null);
		}
		log('assertion: pendingLine after each of 4 Backspaces=' +
			JSON.stringify(pendingAfterDelete));
		const expectedPending = ['中文测', '中文', '中', ''];
		if (JSON.stringify(pendingAfterDelete) !== JSON.stringify(expectedPending)) {
			throw new Error('CJK grapheme deletion sequence is ' +
				JSON.stringify(pendingAfterDelete) + ', expected ' +
				JSON.stringify(expectedPending));
		}
		const erasedProbe = await waitFor(
			cdp,
			({ pending, screen }) => pending === '' &&
				!/[中文测试]/.test(lastPromptRow(screen)),
			COMMAND_TIMEOUT_MS,
			'pendingLine empty and no CJK glyph on the current screen row'
		);
		const erasedRow = lastPromptRow(erasedProbe.screen);
		if (/[中文测试]/.test(erasedRow)) {
			throw new Error('CJK glyphs remain after 4 Backspaces; current row=' +
				JSON.stringify(erasedRow));
		}
		log('assertion: after 4 Backspaces pendingLine=' +
			JSON.stringify(erasedProbe.pending) + ', screen current row=' +
			JSON.stringify(erasedRow));

		// Enter must send the complete UTF-8 line to the real guest.  `中文`
		// is not a BusyBox applet, so the guest reports not-found; the shell
		// must survive and print its real cwd prompt again.
		const cjkBeforeSubmit = await probe(cdp);
		const cjkSubmitMark = cjkBeforeSubmit
			? Number(cjkBeforeSubmit.textLen) || 0 : 0;
		await typeInPage(cdp, '中文\r');
		log('typed via __ALPINE.type(): "中文\\\\r"');
		const cjkSubmitProbe = await waitFor(
			cdp,
			(value) => {
				if (!value.status || value.status.state === 'FAILED') return false;
				return value.pending === '' &&
					freshText(value, cjkSubmitMark).includes('中文') &&
					isPromptRow(lastPromptRow(value.screen));
			},
			COMMAND_TIMEOUT_MS,
			'guest shell prompt after submitting 中文'
		);
		const cjkFresh = freshText(cjkSubmitProbe, cjkSubmitMark);
		if (/RuntimeError|unreachable|trap/i.test(cjkFresh)) {
			throw new Error('submitting 中文 crashed the guest; tail:\n' +
				truncate(linesOf(cjkFresh).slice(-20).join('\n'), 2500));
		}
		log('assertion: 中文 Enter returned to shell prompt ' +
			JSON.stringify(lastPromptRow(cjkSubmitProbe.screen)));

		// ---- command 1: echo ------------------------------------------------
		const echoCommand = 'echo ' + EXPECTED_ECHO + '\r';
		let typed = await typeInPage(cdp, echoCommand);
		log('typed via __ALPINE.type(): ' + JSON.stringify(echoCommand) +
			' -> bytes queued=' + JSON.stringify(typed));
		let echoProbe = null;
		try {
			echoProbe = await waitFor(
				cdp,
				({ text }) => findGuestOutputLine(text, EXPECTED_ECHO).length > 0,
				COMMAND_TIMEOUT_MS,
				'guest output line ' + EXPECTED_ECHO
			);
		} catch (error) {
			log('__ALPINE.type() produced no output line; falling back to CDP key events');
			await typeWithCdp(cdp, echoCommand);
			echoProbe = await waitFor(
				cdp,
				({ text }) => findGuestOutputLine(text, EXPECTED_ECHO).length > 0,
				COMMAND_TIMEOUT_MS,
				'guest output line ' + EXPECTED_ECHO + ' (CDP keys)'
			);
		}
		const echoLines = findGuestOutputLine(echoProbe.text, EXPECTED_ECHO);
		if (!echoLines.length) throw new Error('no exact guest output line ' + EXPECTED_ECHO);
		log('assertion: exact guest output line ' + JSON.stringify(EXPECTED_ECHO) +
			' (not the echoed command line)');

		// The page-side line editor must show the typed line, and the guest's
		// answer must be a second, independent line on the same screen.
		const commandEchoLines = findCommandEchoLine(
			echoProbe.screen, 'echo ' + EXPECTED_ECHO);
		if (!commandEchoLines.length) {
			throw new Error('page-local command-line echo "echo ' + EXPECTED_ECHO +
				'" not found on the terminal screen; screen tail:\n' +
				truncate(linesOf(echoProbe.screen).slice(-25).join('\n'), 2500));
		}
		log('assertion: page-local command-line echo ' +
			JSON.stringify(commandEchoLines.slice(-1)[0].trim()));
		if (!String(echoProbe.echo || '').includes('echo ' + EXPECTED_ECHO)) {
			throw new Error('local echo log does not contain "echo ' + EXPECTED_ECHO + '"');
		}
		const screenOutputLines = findGuestOutputLine(echoProbe.screen, EXPECTED_ECHO);
		if (!screenOutputLines.length) {
			throw new Error('independent guest output line ' + EXPECTED_ECHO +
				' not found on the terminal screen; screen tail:\n' +
				truncate(linesOf(echoProbe.screen).slice(-25).join('\n'), 2500));
		}
		const screenCommandLine = commandEchoLines.slice(-1)[0];
		if (screenCommandLine.trim() === screenOutputLines.slice(-1)[0].trim()) {
			throw new Error('command echo and guest output are the same line');
		}
		log('assertion: independent guest line on screen ' +
			JSON.stringify(screenOutputLines.slice(-1)[0].trim()));

		// ---- command 2: page-local help -------------------------------------
		const helpCommand = 'help\r';
		typed = await typeInPage(cdp, helpCommand);
		log('typed via __ALPINE.type(): ' + JSON.stringify(helpCommand) +
			' -> bytes queued=' + JSON.stringify(typed));
		const helpProbe = await waitFor(
			cdp,
			({ screen }) =>
				findLine(screen, /^\s*\[help\]/).length > 0 &&
				findLine(screen, /\bbusybox --list\b/).length > 0 &&
				findLine(screen,
					new RegExp('BusyBox applets in this image \\(' +
						EXPECTED_APPLET_COUNT + '\\):')).length > 0 &&
				findLine(screen, /\bapk\b/).length > 0 &&
				findLine(screen, /\/repo\/wasm\b/).length > 0 &&
				findLine(screen, /\bgit\b/).length > 0 &&
				findLine(screen, /\bwget\b/).length > 0 &&
				findLine(screen, /\bifconfig\b/).length > 0 &&
				findLine(screen, /\bping\b/).length > 0 &&
				findLine(screen, /\bcurl\b/).length > 0 &&
				findLine(screen, /\bTab\b/).length > 0 &&
				findLine(screen, /LS_COLORS/).length > 0 &&
				findLine(screen, /\bagent\.html\b/).length > 0,
			COMMAND_TIMEOUT_MS,
			'page-local [help] text with ' + EXPECTED_APPLET_COUNT +
				' applets, apk, /repo/wasm, curl, ifconfig/ping, Tab, color and uya-agent'
		);
		const helpEcho = findCommandEchoLine(helpProbe.screen, 'help');
		if (!helpEcho.length) {
			throw new Error('local echo of the help command not found; screen tail:\n' +
				truncate(linesOf(helpProbe.screen).slice(-25).join('\n'), 2500));
		}
		log('assertion: local echo of ' + JSON.stringify('help') + ' -> ' +
			JSON.stringify(helpEcho.slice(-1)[0].trim()));
		if (!new RegExp('BusyBox applets in this image \\(' + EXPECTED_APPLET_COUNT +
			'\\):').test(helpProbe.screen)) {
			throw new Error('[help] does not state the ' + EXPECTED_APPLET_COUNT +
				'-applet BusyBox count; screen tail:\n' +
				truncate(linesOf(helpProbe.screen).slice(-25).join('\n'), 2500));
		}
		for (const applet of MISSING_APPLETS) {
			if (!findLine(helpProbe.screen, new RegExp('\\b' + applet + '\\b')).length) {
				throw new Error('[help] does not mention missing applet ' + JSON.stringify(applet));
			}
		}
		if (!/apk-tools 2\.14\.13/.test(helpProbe.screen) ||
			!/\/repo\/wasm/.test(helpProbe.screen)) {
			throw new Error('[help] does not explain the real apk binary and local wasm repo; ' +
				'screen tail:\n' +
				truncate(linesOf(helpProbe.screen).slice(-25).join('\n'), 2500));
		}
		if (!/Official Alpine x86_64 packages are NOT usable/.test(helpProbe.screen)) {
			throw new Error('[help] does not state that official x86_64 packages are unusable');
		}
		if (/Not in this wasm base image:.*\bapk\b/.test(helpProbe.screen)) {
			throw new Error('[help] still claims apk is missing from the image');
		}
		if (/Not in this wasm image:.*\bwget\b/.test(helpProbe.screen)) {
			throw new Error('[help] still claims wget is missing from the image');
		}
		for (const [regex, label] of [
			[/\bifconfig\b/, 'ifconfig'],
			[/\bping\b/, 'ping'],
			[/\bcurl\b/, 'curl'],
			[/\bTab\b/, 'Tab completion'],
			[/LS_COLORS/, 'colored ls / LS_COLORS'],
			[/agent\.html/, 'uya-agent agent.html link'],
		]) {
			if (!regex.test(helpProbe.screen)) {
				throw new Error('[help] does not mention ' + label + '; screen tail:\n' +
					truncate(linesOf(helpProbe.screen).slice(-30).join('\n'), 3000));
			}
		}
		if (/curl.*\blibcurl\b/i.test(helpProbe.screen) &&
			!/not libcurl/i.test(helpProbe.screen)) {
			throw new Error('[help] mentions libcurl without the not-libcurl boundary');
		}
		if (findLine(helpProbe.text, /\[help\]/).length) {
			throw new Error('[help] leaked into the guest transcript; it must be local page text');
		}
		log('assertion: [help] is page-local (absent from guest transcript), lists ' +
			EXPECTED_APPLET_COUNT + ' BusyBox applets plus /usr/bin/apk, ' +
			'/repo/wasm, curl/ifconfig/ping, Tab, colored ls and agent.html, ' +
			'and names missing ' + MISSING_APPLETS.join('/'));

		// ---- command 3: ls /bin ---------------------------------------------
		// The guest still has a live shell after the page-local help: the page
		// sent only a bare newline, so ash prints its prompt and runs the next
		// real command normally.
		const lsCommand = 'ls /bin\r';
		typed = await typeInPage(cdp, lsCommand);
		log('typed via __ALPINE.type(): ' + JSON.stringify(lsCommand) +
			' -> bytes queued=' + JSON.stringify(typed));
		let lsProbe = null;
		try {
			lsProbe = await waitFor(
				cdp,
				({ text }) => findLine(text, /\bbusybox\b/).length > 0,
				COMMAND_TIMEOUT_MS,
				'ls /bin output containing busybox'
			);
		} catch (error) {
			log('ls via __ALPINE.type() produced no busybox line; falling back to CDP keys');
			await typeWithCdp(cdp, lsCommand);
			lsProbe = await waitFor(
				cdp,
				({ text }) => findLine(text, /\bbusybox\b/).length > 0,
				COMMAND_TIMEOUT_MS,
				'ls /bin output containing busybox (CDP keys)'
			);
		}
		const lsLines = findLine(lsProbe.text, /\bbusybox\b/);
		log('assertion: ls /bin output line(s) containing busybox: ' +
			JSON.stringify(lsLines.slice(-2)));
		if (!lsLines.some((line) => /\bsh\b/.test(line))) {
			log('note: ls /bin line did not also contain sh (column layout); ' +
				'busybox + no fabrications is the assertion');
		}

		// ---- command 4: ls / (the image root must not be empty) -------------
		// The Worker installs /bin /dev /etc /home /proc /root /tmp as real
		// memfs directories.  An empty `ls /` means the manifest/install or the
		// VFS getdents path lost them, so require the actual directory names.
		const ROOT_ENTRIES = ['bin', 'dev', 'etc', 'home', 'proc', 'root', 'tmp'];
		const rootCommand = 'ls /\r';
		await typeWithCdp(cdp, rootCommand);
		log('typed via CDP key events: ' + JSON.stringify(rootCommand));
		const rootProbe = await waitFor(
			cdp,
			({ text }) => ROOT_ENTRIES.every((name) =>
				findLine(text, new RegExp('\\b' + name + '\\b')).length > 0),
			COMMAND_TIMEOUT_MS,
			'ls / output listing ' + ROOT_ENTRIES.join(',')
		);
		const rootLines = linesOf(rootProbe.text).filter((line) =>
			ROOT_ENTRIES.some((name) => new RegExp('\\b' + name + '\\b').test(line)));
		log('assertion: ls / listed the image roots: ' +
			JSON.stringify(rootLines.slice(-3)));
		if (!findCommandEchoLine(rootProbe.screen, 'ls /').length) {
			throw new Error('local echo of "ls /" not found on the terminal screen');
		}

		// ---- command 4b: real ANSI color from LS_COLORS/TERM/isatty ---------
		//
		// xterm's screen buffer strips SGR, so the only valid evidence is the
		// raw guest transcript (probe.text).  BusyBox ls enables its default
		// color path only when TERM is non-dumb, LS_COLORS is set/non-"none",
		// and stdout is a tty; the Worker supplies all three.  A plain listing
		// (no ESC sequence) must fail.
		const colorBefore = await probe(cdp);
		const colorMark = colorBefore ? Number(colorBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, rootCommand);
		log('typed via CDP key events: "ls \\\\r" (color check)');
		const colorProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, colorMark);
				return ROOT_ENTRIES.every((name) =>
					findLine(fresh, new RegExp('\\b' + name + '\\b')).length > 0) &&
					ANSI_SGR_RE.test(fresh) &&
					isPromptRow(lastPromptRow(value.screen));
			},
			COMMAND_TIMEOUT_MS,
			'colored ls / with an ESC [ ... m SGR sequence'
		);
		const colorFresh = freshText(colorProbe, colorMark);
		if (!ANSI_SGR_RE.test(colorFresh)) {
			throw new Error('ls / produced no real ANSI SGR sequence ' +
				'(LS_COLORS/TERM/isatty color path is off); raw tail:\n' +
				truncate(JSON.stringify(colorFresh.slice(-1500)), 1500));
		}
		const sgrSequences = colorFresh.match(ANSI_SGR_ALL_RE) || [];
		log('assertion: ls / emitted ' + sgrSequences.length +
			' real SGR sequences, e.g. ' +
			JSON.stringify(sgrSequences.slice(0, 4)));

		// ---- command 5: cd /home + pwd --------------------------------------
		// cd must reach the real memfs directory; a failed chdir (or a Worker
		// trap) leaves pwd at /home/user and/or puts the page into FAILED.
		const cdCommand = 'cd /home\r';
		await typeWithCdp(cdp, cdCommand);
		log('typed via CDP key events: ' + JSON.stringify(cdCommand));
		// Type pwd only after ash has printed the prompt for cd, like a person
		// would; otherwise the local echo lands before the prompt and the row
		// is a bare "pwd" instead of "/home # pwd".
		const cdPromptProbe = await waitFor(
			cdp,
			({ screen }) => {
				const rows = linesOf(screen);
				const cdRow = rows.findIndex((line) =>
					stripPromptPrefix(line) === 'cd /home');
				return cdRow >= 0 &&
					rows.slice(cdRow + 1).some((line) =>
						line.trim() === '/home #');
			},
			COMMAND_TIMEOUT_MS,
			'ash prompt /home # after cd /home'
		);
		const cdPromptLine = linesOf(cdPromptProbe.screen)
			.filter((line) => isPromptRow(line) && line.trim() === '/home #')
			.slice(-1)[0];
		if (!cdPromptLine) {
			throw new Error('cd /home did not leave the /home # prompt; screen tail:\n' +
				truncate(linesOf(cdPromptProbe.screen).slice(-25).join('\n'), 2500));
		}
		log('assertion: cd /home -> prompt ' + JSON.stringify(cdPromptLine.trim()));
		const pwdCommand = 'pwd\r';
		await typeWithCdp(cdp, pwdCommand);
		log('typed via CDP key events: ' + JSON.stringify(pwdCommand));
		const cdProbe = await waitFor(
			cdp,
			({ text }) => findGuestOutputLine(text, '/home').length > 0,
			COMMAND_TIMEOUT_MS,
			'pwd output /home after cd /home'
		);
		const chdirErrors = findLine(cdProbe.text,
			/can't cd|No such file|not a directory|RuntimeError|trap/i);
		if (chdirErrors.length) {
			throw new Error('cd /home reported an error: ' +
				JSON.stringify(chdirErrors.slice(-3)) + '\nscreen tail:\n' +
				truncate(linesOf(cdProbe.screen).slice(-25).join('\n'), 2500));
		}
		if (!findCommandEchoLine(cdProbe.screen, 'cd /home').length ||
			!findCommandEchoLine(cdProbe.screen, 'pwd').length) {
			throw new Error('local echo of cd /home or pwd missing; screen tail:\n' +
				truncate(linesOf(cdProbe.screen).slice(-25).join('\n'), 2500));
		}
		log('assertion: cd /home -> pwd printed ' +
			JSON.stringify(findGuestOutputLine(cdProbe.text, '/home').slice(-1)[0].trim()));

		// ---- command 6: ls /home (still alive after chdir) ------------------
		const lsHomeCommand = 'ls /home\r';
		const lsHomeBefore = await probe(cdp);
		const lsHomeMark = lsHomeBefore ? Number(lsHomeBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, lsHomeCommand);
		log('typed via CDP key events: ' + JSON.stringify(lsHomeCommand));
		const lsHomeProbe = await waitFor(
			cdp,
			(value) => findLine(freshText(value, lsHomeMark), /\buser\b/).length > 0,
			COMMAND_TIMEOUT_MS,
			'ls /home output containing user'
		);
		log('assertion: ls /home output line(s): ' +
			JSON.stringify(findLine(freshText(lsHomeProbe, lsHomeMark), /\buser\b/)
				.slice(-2)));

		// ---- command 6c: ifconfig lo (guest virtual loopback only) ----------
		const ifconfigBefore = await probe(cdp);
		const ifconfigMark = ifconfigBefore ? Number(ifconfigBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'ifconfig lo\r');
		log('typed via CDP key events: "ifconfig lo\\\\r"');
		const ifconfigProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, ifconfigMark);
				return /127\.0\.0\.1/.test(fresh) && /\bUP\b/.test(fresh) &&
					/\bLOOPBACK\b/.test(fresh) &&
					isPromptRow(lastPromptRow(value.screen));
			},
			COMMAND_TIMEOUT_MS,
			'ifconfig lo output 127.0.0.1/UP/LOOPBACK and a prompt'
		);
		const ifconfigFresh = freshText(ifconfigProbe, ifconfigMark);
		if (!/255\.0\.0\.0/.test(ifconfigFresh)) {
			throw new Error('ifconfig lo did not print the /8 netmask; raw tail:\n' +
				truncate(ifconfigFresh.slice(-1500), 1500));
		}
		if (/\beth[0-9]+\b/.test(ifconfigFresh)) {
			throw new Error('ifconfig invented a non-loopback NIC: ' +
				JSON.stringify(findLine(ifconfigFresh, /\beth[0-9]+\b/).slice(0, 2)));
		}
		if (/RuntimeError|VfsError|not found|trap/i.test(ifconfigFresh)) {
			throw new Error('ifconfig lo failed or crashed: ' +
				truncate(ifconfigFresh.slice(-1500), 1500));
		}
		log('assertion: ifconfig lo -> ' + JSON.stringify(
			findLine(ifconfigFresh, /127\.0\.0\.1/).slice(-1)[0]));

		// ---- command 6b: cd /tmp then cd / (cwd-aware prompt) ---------------
		await assertCdPrompt(cdp, '/tmp', '/tmp #', '/tmp');
		await assertCdPrompt(cdp, '/', '/ #', '/');

		// ---- command 6d: a failed cd must not kill the guest shell ----------
		const badCdBefore = await probe(cdp);
		const badCdMark = badCdBefore ? Number(badCdBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'cd /nonexistent\r');
		log('typed via CDP key events: "cd /nonexistent\\\\r"');
		const badCdProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, badCdMark);
				return /can't cd/i.test(fresh) &&
					isPromptRow(lastPromptRow(value.screen));
			},
			COMMAND_TIMEOUT_MS,
			'ash can\'t-cd error and shell prompt after cd /nonexistent'
		);
		const badCdFresh = freshText(badCdProbe, badCdMark);
		if (/RuntimeError|unreachable|trap/i.test(badCdFresh)) {
			throw new Error('failed cd crashed the guest; tail:\n' +
				truncate(badCdFresh.slice(-1500), 1500));
		}
		log('assertion: cd /nonexistent -> ' + JSON.stringify(
			findLine(badCdFresh, /can't cd/i).slice(-1)[0]));
		const aliveBefore = await probe(cdp);
		const aliveMark = aliveBefore ? Number(aliveBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'echo alive\r');
		log('typed via CDP key events: "echo alive\\\\r"');
		const aliveProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(
				freshText(value, aliveMark), 'alive').length > 0,
			COMMAND_TIMEOUT_MS,
			'echo alive output after a failed cd'
		);
		if (/RuntimeError|unreachable|trap/i.test(freshText(aliveProbe, aliveMark))) {
			throw new Error('guest shell died after a failed cd');
		}
		log('assertion: echo alive still ran after cd /nonexistent');

		// ---- command 7: ps (live guest /proc) -------------------------------
		const psCommand = 'ps\r';
		const psBefore = await probe(cdp);
		const psMark = psBefore ? Number(psBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, psCommand);
		log('typed via CDP key events: ' + JSON.stringify(psCommand));
		const psProbe = await waitFor(
			cdp,
			(value) => linesOf(freshText(value, psMark)).some((line) =>
				/^\s*1\s+root\s+\S+\s+[RSDZ]\b/.test(line)),
			COMMAND_TIMEOUT_MS,
			'ps output with a live pid 1 row'
		);
		const psFresh = freshText(psProbe, psMark);
		const psRows = linesOf(psFresh).filter((line) =>
			/^\s*1\s+root\s+\S+\s+[RSDZ]\b/.test(line));
		if (!psRows.length) {
			throw new Error('ps printed no live pid 1 row; screen tail:\n' +
				truncate(linesOf(psProbe.screen).slice(-25).join('\n'), 2500));
		}
		if (/RuntimeError|VfsError|not found/.test(psFresh)) {
			throw new Error('ps reported a shell/trap failure: ' +
				truncate(psFresh.slice(-1500), 1500));
		}
		log('assertion: ps live row ' + JSON.stringify(psRows.slice(-1)[0].trim()));

		// ---- command 8: top -b -n 1 ----------------------------------------
		const topCommand = 'top -b -n 1\r';
		await typeWithCdp(cdp, topCommand);
		log('typed via CDP key events: ' + JSON.stringify(topCommand));
		const topProbe = await waitFor(
			cdp,
			({ text }) =>
				linesOf(text).some((line) => /Mem:\s+\d+K used/.test(line)) &&
				linesOf(text).some((line) => /^CPU:/.test(line.trim())) &&
				linesOf(text).some((line) => /^\s*PID\s+PPID\b/.test(line)),
			COMMAND_TIMEOUT_MS,
			'top -b -n 1 title/system rows'
		);
		if (/can't open|RuntimeError|VfsError|unrecognized option/.test(topProbe.text)) {
			throw new Error('top -b -n 1 reported a failure: ' +
				truncate(topProbe.text.slice(-1500), 1500));
		}
		log('assertion: top -b -n 1 printed Mem:/CPU:/PID header rows');

		// ---- command 8b: interactive top + single-key q ---------------------
		// `top` without -b is a full-screen program: it wants single key bytes,
		// not a locally edited line.  Type `top`, wait for its screen, send a
		// bare `q` (no Enter), then prove ash's prompt returned and `ls /` is
		// still executed by the real guest.
		const beforeTopInteractive = await probe(cdp);
		const topInteractiveMark = beforeTopInteractive
			? Number(beforeTopInteractive.textLen) || 0
			: 0;
		await typeWithCdp(cdp, 'top\r');
		log('typed via CDP key events: "top\\\\r"');
		await sleep(1500);
		const topActive = await probe(cdp);
		log('interactive top screen tail before q: ' +
			JSON.stringify(linesOf(topActive && topActive.screen).filter((line) =>
				line.trim()).slice(-4)));
		const topActiveFresh = freshText(topActive, topInteractiveMark);
		if (!topActive || !topActive.status || topActive.status.interactive !== true) {
			throw new Error('page did not enter interactive mode for top: ' +
				JSON.stringify(topActive && topActive.status));
		}
		if (!findLine(topActiveFresh, /\bMem:\s*\d+K used/).length &&
			!findLine(topActiveFresh, /\bPID\s+PPID\b/).length) {
			throw new Error('interactive top did not paint its screen; fresh output:\n' +
				truncate(linesOf(topActiveFresh).slice(-20).join('\n'), 2500));
		}
		await typeWithCdp(cdp, 'q');
		log('typed single key via CDP: "q" (no Enter)');
		const topExitProbe = await waitFor(
			cdp,
			(value) => isPromptRow(lastPromptRow(freshText(value, topInteractiveMark))),
			COMMAND_TIMEOUT_MS,
			'ash prompt after interactive top + q'
		);
		if (topExitProbe.status && topExitProbe.status.interactive !== false) {
			throw new Error('page still in interactive mode after top exit: ' +
				JSON.stringify(topExitProbe.status.interactive));
		}
		log('assertion: q exited interactive top and restored prompt ' +
			JSON.stringify(lastPromptRow(freshText(topExitProbe, topInteractiveMark))));

		const beforeAfterTopRoot = await probe(cdp);
		const afterTopRootMark = beforeAfterTopRoot
			? Number(beforeAfterTopRoot.textLen) || 0
			: Number(topExitProbe.textLen) || 0;
		await typeWithCdp(cdp, 'ls /\r');
		log('typed via CDP key events after top: "ls /\\\\r"');
		const afterTopRootProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, afterTopRootMark);
				return ROOT_ENTRIES.every((name) =>
					findLine(fresh, new RegExp('\\b' + name + '\\b')).length > 0);
			},
			COMMAND_TIMEOUT_MS,
			'ls / real root output after interactive top'
		);
		const afterTopRootFresh = freshText(afterTopRootProbe, afterTopRootMark);
		if (/can't cd|not found|RuntimeError|VfsError/.test(afterTopRootFresh)) {
			throw new Error('ls / after interactive top reported an error: ' +
				truncate(linesOf(afterTopRootFresh).slice(-25).join('\n'), 2500));
		}
		log('assertion: ls / after q listed ' + ROOT_ENTRIES.join(',') + ': ' +
			JSON.stringify(linesOf(afterTopRootFresh).filter((line) =>
				ROOT_ENTRIES.some((name) =>
					new RegExp('\\b' + name + '\\b').test(line))).slice(-3)));

		// ---- command 8c: Ctrl+C fallback for interactive full-screen --------
		const beforeTopCtrl = await probe(cdp);
		const topCtrlMark = beforeTopCtrl
			? Number(beforeTopCtrl.textLen) || 0
			: Number(afterTopRootProbe.textLen) || 0;
		await typeWithCdp(cdp, 'top\r');
		log('typed via CDP key events: "top\\\\r" (Ctrl+C fallback)');
		await sleep(1200);
		const topCtrlActive = await probe(cdp);
		const topCtrlFresh = freshText(topCtrlActive, topCtrlMark);
		if (!topCtrlActive || !topCtrlActive.status ||
			topCtrlActive.status.interactive !== true) {
			throw new Error('page did not enter interactive mode for top (Ctrl+C): ' +
				JSON.stringify(topCtrlActive && topCtrlActive.status));
		}
		if (!findLine(topCtrlFresh, /\bMem:\s*\d+K used/).length &&
			!findLine(topCtrlFresh, /\bPID\s+PPID\b/).length) {
			throw new Error('interactive top did not paint before Ctrl+C; fresh output:\n' +
				truncate(linesOf(topCtrlFresh).slice(-20).join('\n'), 2500));
		}
		await typeInPage(cdp, '\x03');
		log('sent Ctrl+C byte through __ALPINE.type()');
		const topCtrlProbe = await waitFor(
			cdp,
			(value) => isPromptRow(lastPromptRow(freshText(value, topCtrlMark))),
			COMMAND_TIMEOUT_MS,
			'ash prompt after interactive top + Ctrl+C'
		);
		if (topCtrlProbe.status && topCtrlProbe.status.interactive !== false) {
			throw new Error('page still in interactive mode after Ctrl+C: ' +
				JSON.stringify(topCtrlProbe.status.interactive));
		}
		log('assertion: Ctrl+C exited interactive top and restored prompt');

		// ---- command 8d: Ctrl+C is a real SIGINT for foreground cat --------
		// `cat` has no signal handler, so the terminal VINTR byte must be
		// consumed by the line discipline and delivered as SIGINT.  It must
		// not be written to cat as ordinary input (which would print ^C and
		// keep reading forever).
		const beforeCat = await probe(cdp);
		const catMark = beforeCat
			? Number(beforeCat.textLen) || 0
			: Number(topCtrlProbe.textLen) || 0;
		await typeWithCdp(cdp, 'cat\r');
		log('typed via CDP key events: "cat\\\\r"');
		await typeWithCdp(cdp, 'hello\r');
		log('typed while cat was reading: "hello\\\\r"');
		const catHelloProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, catMark), 'hello').length > 0,
			COMMAND_TIMEOUT_MS,
			'cat wrote hello as real guest output'
		);
		log('assertion: cat wrote real guest output "hello"');
		await typeInPage(cdp, '\x03');
		log('sent Ctrl+C byte through __ALPINE.type() while cat was running');
		const catExitProbe = await waitFor(
			cdp,
			(value) => isPromptRow(lastPromptRow(freshText(value, catMark))),
			COMMAND_TIMEOUT_MS,
			'ash prompt after Ctrl+C interrupted cat'
		);
		const catFresh = freshText(catExitProbe, catMark);
		if (/RuntimeError|VfsError|trap/i.test(catFresh)) {
			throw new Error('Ctrl+C on cat reported a host failure:\n' +
				truncate(linesOf(catFresh).slice(-25).join('\n'), 2500));
		}
		if (!findGuestOutputLine(catFresh, 'hello').length) {
			throw new Error('cat did not produce its real hello output before Ctrl+C');
		}
		log('assertion: Ctrl+C interrupted cat and restored prompt ' +
			JSON.stringify(lastPromptRow(catFresh)));

		// The shell's wait status must be WIFSIGNALED(SIGINT), i.e. 130.
		const beforeCatStatus = await probe(cdp);
		const catStatusMark = beforeCatStatus
			? Number(beforeCatStatus.textLen) || 0
			: Number(catExitProbe.textLen) || 0;
		await typeWithCdp(cdp, 'echo $?\r');
		log('typed via CDP key events: "echo $?\\\\r" (cat wait status)');
		const catStatusProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, catStatusMark), '130').length > 0,
			COMMAND_TIMEOUT_MS,
			'shell $? == 130 after SIGINT killed cat'
		);
		log('assertion: cat wait status is 130 (128 + SIGINT)');

		// No cat process may remain in the live guest /proc.
		const beforeCatPs = await probe(cdp);
		const catPsMark = beforeCatPs
			? Number(beforeCatPs.textLen) || 0
			: Number(catStatusProbe.textLen) || 0;
		await typeWithCdp(cdp, 'ps\r');
		log('typed via CDP key events after cat: "ps\\\\r"');
		const catPsProbe = await waitFor(
			cdp,
			(value) => linesOf(freshText(value, catPsMark)).some((line) =>
				/^\s*1\s+root\s+\S+\s+[RSDZ]\b/.test(line)),
			COMMAND_TIMEOUT_MS,
			'ps after Ctrl+C interrupted cat'
		);
		const catPsFresh = freshText(catPsProbe, catPsMark);
		const catRows = linesOf(catPsFresh).filter((line) =>
			/^\s*\d+\s+/.test(line) && /\bcat\b/.test(line));
		if (catRows.length) {
			throw new Error('cat is still visible in ps after Ctrl+C: ' +
				JSON.stringify(catRows.slice(-3)));
		}
		log('assertion: ps after Ctrl+C has no cat row');

		const beforeCatRoot = await probe(cdp);
		const catRootMark = beforeCatRoot
			? Number(beforeCatRoot.textLen) || 0
			: Number(catPsProbe.textLen) || 0;
		await typeWithCdp(cdp, 'ls /\r');
		log('typed via CDP key events after cat: "ls /\\\\r"');
		const catRootProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, catRootMark);
				return ROOT_ENTRIES.every((name) =>
					findLine(fresh, new RegExp('\\b' + name + '\\b')).length > 0);
			},
			COMMAND_TIMEOUT_MS,
			'ls / real output after Ctrl+C interrupted cat'
		);
		const catRootFresh = freshText(catRootProbe, catRootMark);
		if (/can't cd|not found|RuntimeError|VfsError/.test(catRootFresh)) {
			throw new Error('ls / after Ctrl+C on cat reported an error:\n' +
				truncate(linesOf(catRootFresh).slice(-25).join('\n'), 2500));
		}
		log('assertion: ls / after Ctrl+C on cat listed ' +
			ROOT_ENTRIES.join(',') + ': ' +
			JSON.stringify(linesOf(catRootFresh).filter((line) =>
				ROOT_ENTRIES.some((name) =>
					new RegExp('\\b' + name + '\\b').test(line))).slice(-3)));

		// ---- command 8e: Ctrl+C on an empty prompt must not kill ash -------
		const beforeShellInt = await probe(cdp);
		const shellIntMark = beforeShellInt
			? Number(beforeShellInt.textLen) || 0
			: Number(catRootProbe.textLen) || 0;
		await typeInPage(cdp, '\x03');
		log('sent Ctrl+C byte through __ALPINE.type() on an empty prompt');
		const shellIntProbe = await waitFor(
			cdp,
			(value) => isPromptRow(lastPromptRow(freshText(value, shellIntMark))),
			COMMAND_TIMEOUT_MS,
			'ash prompt after Ctrl+C on an empty line'
		);
		log('assertion: Ctrl+C on an empty prompt restored ' +
			JSON.stringify(lastPromptRow(freshText(shellIntProbe, shellIntMark))));
		const beforeShellAlive = await probe(cdp);
		const shellAliveMark = beforeShellAlive
			? Number(beforeShellAlive.textLen) || 0
			: Number(shellIntProbe.textLen) || 0;
		await typeWithCdp(cdp, 'echo SHELL-ALIVE\r');
		log('typed after empty-prompt Ctrl+C: "echo SHELL-ALIVE\\\\r"');
		const shellAliveProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, shellAliveMark), 'SHELL-ALIVE').length > 0,
			COMMAND_TIMEOUT_MS,
			'guest SHELL-ALIVE output after empty-prompt Ctrl+C'
		);
		log('assertion: ash is still alive after empty-prompt Ctrl+C');

		// ---- command 9: free ------------------------------------------------
		const freeCommand = 'free\r';
		const freeBefore = await probe(cdp);
		const freeMark = freeBefore ? Number(freeBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, freeCommand);
		log('typed via CDP key events: ' + JSON.stringify(freeCommand));
		const freeProbe = await waitFor(
			cdp,
			(value) => {
				const fresh = freshText(value, freeMark);
				return /Mem:\s+\d+/.test(fresh) && /Swap:\s+\d+/.test(fresh);
			},
			COMMAND_TIMEOUT_MS,
			'free Mem:/Swap: rows'
		);
		const freeFresh = freshText(freeProbe, freeMark);
		if (/can't open|RuntimeError|VfsError|not found/.test(freeFresh)) {
			throw new Error('free reported a failure: ' +
				truncate(freeFresh.slice(-1500), 1500));
		}
		log('assertion: free printed Mem:/Swap: rows');

		// ---- command 10: apk --version -------------------------------------
		const apkVersionBefore = await probe(cdp);
		const apkVersionMark = apkVersionBefore
			? Number(apkVersionBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'apk --version\r');
		log('typed via CDP key events: "apk --version\\\\r"');
		const apkVersionProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, apkVersionMark),
				APK_VERSION).length > 0,
			COMMAND_TIMEOUT_MS,
			'apk --version line ' + JSON.stringify(APK_VERSION)
		);
		const apkVersionFresh = freshText(apkVersionProbe, apkVersionMark);
		if (/RuntimeError|VfsError|not found|can't execute/.test(apkVersionFresh)) {
			throw new Error('apk --version reported a shell/trap failure: ' +
				truncate(apkVersionFresh.slice(-1500), 1500));
		}
		log('assertion: apk --version -> ' +
			JSON.stringify(findGuestOutputLine(apkVersionFresh, APK_VERSION)
				.slice(-1)[0].trim()));

		// ---- command 11: apk add hello -------------------------------------
		const apkAddBefore = await probe(cdp);
		const apkAddMark = apkAddBefore ? Number(apkAddBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, APK_ADD_COMMAND + '\r');
		log('typed via CDP key events: ' + JSON.stringify(APK_ADD_COMMAND));
		const apkAddProbe = await waitFor(
			cdp,
			(value) => linesOf(freshText(value, apkAddMark))
				.some((line) => APK_INSTALL_RE.test(line)),
			COMMAND_TIMEOUT_MS,
			'apk add "Installing hello (1.0-r0)"'
		);
		const apkAddFresh = freshText(apkAddProbe, apkAddMark);
		if (!/OK:\s+\d+\s+MiB in 1 packages/.test(apkAddFresh)) {
			throw new Error('apk add did not print "OK: ... in 1 packages"; tail:\n' +
				truncate(linesOf(apkAddFresh).slice(-25).join('\n'), 2500));
		}
		if (/RuntimeError|VfsError|unable to select|not found/.test(apkAddFresh)) {
			throw new Error('apk add reported a failure: ' +
				truncate(apkAddFresh.slice(-1500), 1500));
		}
		log('assertion: apk add line ' + JSON.stringify(
			linesOf(apkAddFresh).find((line) => APK_INSTALL_RE.test(line)).trim()) +
			' plus "OK: ... in 1 packages"');

		// ---- command 12: hello (the unpacked wasm payload) -----------------
		const helloBefore = await probe(cdp);
		const helloMark = helloBefore ? Number(helloBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'hello\r');
		log('typed via CDP key events: "hello\\\\r"');
		const helloProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, helloMark),
				HELLO_LINE).length > 0,
			COMMAND_TIMEOUT_MS,
			'hello output ' + JSON.stringify(HELLO_LINE)
		);
		const helloFresh = freshText(helloProbe, helloMark);
		if (/not found|can't execute|RuntimeError|VfsError/.test(helloFresh)) {
			throw new Error('hello reported a shell/trap failure: ' +
				truncate(helloFresh.slice(-1500), 1500));
		}
		log('assertion: hello printed ' +
			JSON.stringify(findGuestOutputLine(helloFresh, HELLO_LINE)
				.slice(-1)[0].trim()));

		// ---- command 13: apk info lists hello ------------------------------
		const apkInfoBefore = await probe(cdp);
		const apkInfoMark = apkInfoBefore ? Number(apkInfoBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'apk info\r');
		log('typed via CDP key events: "apk info\\\\r"');
		const apkInfoProbe = await waitFor(
			cdp,
			(value) => findGuestOutputLine(freshText(value, apkInfoMark),
				'hello').length > 0,
			COMMAND_TIMEOUT_MS,
			'apk info output listing hello'
		);
		const apkInfoFresh = freshText(apkInfoProbe, apkInfoMark);
		if (/RuntimeError|VfsError|not found|can't execute/.test(apkInfoFresh)) {
			throw new Error('apk info reported a shell/trap failure: ' +
				truncate(apkInfoFresh.slice(-1500), 1500));
		}
		log('assertion: apk info listed hello');

		// ---- command 14: apk del hello -------------------------------------
		const apkDelBefore = await probe(cdp);
		const apkDelMark = apkDelBefore ? Number(apkDelBefore.textLen) || 0 : 0;
		await typeWithCdp(cdp, 'apk del hello\r');
		log('typed via CDP key events: "apk del hello\\\\r"');
		const apkDelProbe = await waitFor(
			cdp,
			(value) => linesOf(freshText(value, apkDelMark))
				.some((line) => APK_PURGE_RE.test(line)),
			COMMAND_TIMEOUT_MS,
			'apk del "Purging hello (1.0-r0)"'
		);
		const apkDelFresh = freshText(apkDelProbe, apkDelMark);
		if (!/OK:\s+\d+\s+MiB in 0 packages/.test(apkDelFresh)) {
			throw new Error('apk del did not print "OK: ... in 0 packages"; tail:\n' +
				truncate(linesOf(apkDelFresh).slice(-25).join('\n'), 2500));
		}
		if (/RuntimeError|VfsError|not found|can't execute/.test(apkDelFresh)) {
			throw new Error('apk del reported a shell/trap failure: ' +
				truncate(apkDelFresh.slice(-1500), 1500));
		}
		log('assertion: apk del line ' + JSON.stringify(
			linesOf(apkDelFresh).find((line) => APK_PURGE_RE.test(line)).trim()) +
			' plus "OK: ... in 0 packages"');

		// ---- graceful EOF (no `exit` builtin) -------------------------------
		// The asyncified ash image traps on the `exit` builtin (its longjmp
		// crosses Asyncify), but a real EOF makes it leave the shell cleanly.
		// Closing the page input is therefore the supported way to end it.
		const closed = await evalInPage(cdp,
			'(() => { try { return window.__ALPINE.close(); } catch (e) { return "ERR:" + e; } })()');
		log('page closed guest input (EOF): ' + JSON.stringify(closed));
		const exitProbe = await waitFor(
			cdp,
			({ status }) => status && status.state === 'DONE' &&
				status.exit && status.exit.rc === 0,
			20000,
			'guest EOF exit rc=0'
		);
		log('guest EOF exit: ' + JSON.stringify({
			state: exitProbe.status.state,
			rc: exitProbe.status.exit.rc,
			error: exitProbe.status.exit.error,
			elapsedMs: exitProbe.status.elapsedMs,
		}));

		// ---- evidence --------------------------------------------------------
		const finalProbe = exitProbe;
		const finalStatus = finalProbe.status;
		log('worker stages: ' + JSON.stringify(finalStatus.stage));
		log('worker log tail:');
		for (const line of (finalStatus.workerLog || []).slice(-10)) {
			log('  ' + line);
		}
		log('guest stats: ' + JSON.stringify(finalStatus.stats || finalStatus));
		log('guest input bytes=' + finalStatus.guestInBytes +
			', output bytes=' + finalStatus.guestOutBytes +
			', read(0) calls=' + finalStatus.readCalls +
			', Atomics.wait calls=' + finalStatus.waitCalls);
		log('page local echo bytes=' + finalStatus.localEchoBytes +
			', submitted lines=' + finalStatus.submittedLines +
			', help count=' + finalStatus.helpCount);
		log('image: ' + JSON.stringify(finalStatus.image || status.image || null));
		log('exit: ' + JSON.stringify(finalStatus.exit || null));
		const transcript = finalProbe.text;
		log('terminal screen tail (local echo + guest output):');
		console.log(linesOf(finalProbe.screen).slice(-30).join('\n'));
		log('guest transcript tail (guest bytes only):');
		console.log(linesOf(transcript).slice(-25).join('\n'));

		await cleanup();
		console.log('PASS: wasm-alpine 48-applet apk userland');
		return 0;
	} catch (error) {
		const reason = (error && error.message) || String(error);
		let lastProbe = null;
		try {
			if (cdp) lastProbe = await probe(cdp);
		} catch { /* ignore */ }
		await dumpDiagnostics(lastProbe);
		console.error('[check-tty] FAIL: ' + reason);
		await cleanup();
		return 1;
	}
}

main()
	.then((code) => process.exit(code))
	.catch((error) => {
		console.error('[check-tty] fatal: ' + ((error && error.stack) || error));
		console.error('FAIL: wasm-alpine browser TTY');
		process.exit(1);
	});
