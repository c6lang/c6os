#!/usr/bin/env node
/*
 * check-app-spin.mjs — what a spinning user app does to each page variant.
 *
 *   node tools/wasm-browser/check-app-spin.mjs                # both variants
 *   node tools/wasm-browser/check-app-spin.mjs --variant alpine
 *   node tools/wasm-browser/check-app-spin.mjs --variant x64 --no-build
 *   JSON_OUT=/tmp/spin.json node tools/wasm-browser/check-app-spin.mjs
 *
 * THE QUESTION
 *   Wasm has no hardware preemption: a guest `loop` that makes no import call
 *   cannot be interrupted from JavaScript.  This script measures what that
 *   costs a user on the two page variants in this repo:
 *
 *     web/alpine/     wasm32 BusyBox + apk-tools; a user app installed from
 *                     /repo/wasm runs as a wasm instance inside the page's one
 *                     Worker (tools/wasm-linux/linux-host.mjs).
 *     web/x64-alpine/ x64lang-lifted x86_64 BusyBox; every guest process is a
 *                     WebAssembly.Instance inside the page's one Worker
 *                     (web/x64-alpine/web/adapter.mjs).
 *
 * WHAT IT BUILDS
 *   `spin`   — writes one line, then `for(;;) n++` with a volatile counter: no
 *              syscall at all inside the loop.
 *   `spinio` — same, but calls write(2) every 200000 iterations (a syscall-rich
 *              spinner, to show that syscall traffic alone is not a yield).
 *   Both are compiled with the repo's own wasm32-linux sysroot, exactly like
 *   tools/wasm-apk/hello.c.  For web/alpine they are packaged as real apk v2
 *   packages appended to the image's local /repo/wasm repository (control +
 *   data gzip members, PAX APK-TOOLS.checksum.SHA1, APKINDEX with the index
 *   checksums), and the image manifest is updated, so the page installs them
 *   the same way it installs `hello`.  A copy of web/alpine plus that overlay
 *   is served with COOP/COEP from a temp directory; production page code is
 *   not modified.
 *
 * ASSERTED (stable facts only)
 *   web/alpine:
 *     1. the spin app starts (its first write reaches the terminal);
 *     2. the page's main thread is alive (a page setInterval keeps ticking,
 *        __ALPINE.status() answers, local echo still edits a line);
 *     3. the guest does not consume typed bytes while the app spins: after a
 *        submitted line, GUEST_IN_BYTES / READ_CALLS stay frozen and no
 *        prompt returns (measured for --hold-ms);
 *     4. Ctrl+C prints the page's local ^C and sends 0x03, but changes
 *        nothing in the guest (no signal, no prompt); ^\ and ^Z never even
 *        reach the input ring (the line editor drops them);
 *     5. there is no watchdog/restart control on this variant, so the only
 *        recovery is reloading the page — which does recover to a usable
 *        prompt (timed).
 *   web/x64-alpine:
 *     6. a shell loop with no syscall wedges the Worker: the worker heartbeat
 *        stops while the page keeps running;
 *     7. after a byte is typed, the 4 s watchdog notice (#wedge) appears with
 *        the stall text, and Ctrl+C does not clear it or restore a prompt;
 *     8. clicking 重启客机 (worker.terminate + fresh Worker) yields a usable
 *        prompt again (timed), and the wedged loop is gone.
 *
 *   Anything that is a policy choice (how long is "too long", what default
 *   timeout to ship) is reported as a number, not asserted.
 *
 * Requires Chromium (CHROMIUM=/usr/bin/chromium) and clang with the repo's
 * wasm32-linux sysroot (build/wasm-linux/sysroot, built by tools/wasm-linux).
 * Nothing is written outside a temp dir; the tree is only read.
 *
 * Success ends with: PASS: user-app spin containment (N checks)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { startPagesServer } from './serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO, 'web');
const ALPINE_SRC = path.join(WEB, 'alpine');
const X64_DIST = process.env.C6OS_DIST
	? path.resolve(process.env.C6OS_DIST)
	: path.join(WEB, 'dist');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const SYSROOT = findSysroot();

/* The wasm32-linux sysroot is a build product (build/wasm-linux/sysroot, made
 * by tools/wasm-linux).  It is not committed, so a worktree or a clean checkout
 * may only have it in the shared checkout above it; look there too instead of
 * silently skipping on a machine that can really run the measurement. */
function findSysroot() {
	const candidates = [];
	if (process.env.WASM_LINUX_SYSROOT) candidates.push(process.env.WASM_LINUX_SYSROOT);
	let dir = REPO;
	for (let i = 0; i < 4; i += 1) {
		candidates.push(path.join(dir, 'build', 'wasm-linux', 'sysroot'));
		dir = path.dirname(dir);
	}
	for (const candidate of candidates) {
		if (fs.existsSync(path.join(candidate, 'lib', 'crt1.o'))) return candidate;
	}
	return null;
}
const WORK = process.env.SPIN_WORK || path.join(os.tmpdir(), 'app-spin');
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000);
const BUILD_TIME = 1700000000;
const APK_VER = '1.0-r0';

const args = process.argv.slice(2);
let VARIANT = 'both';
let HOLD_MS = 30000;
let NO_BUILD = process.env.C6OS_SKIP_BUILD === '1';
let KEEP = false;
let JSON_OUT = process.env.JSON_OUT || '';
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--variant') VARIANT = String(args[++i] || '').toLowerCase();
	else if (args[i] === '--hold-ms') HOLD_MS = Math.max(5000, Number(args[++i]) || 30000);
	else if (args[i] === '--no-build') NO_BUILD = true;
	else if (args[i] === '--keep') KEEP = true;
	else if (args[i] === '--json') JSON_OUT = String(args[++i] || '');
	else throw new Error('unknown argument: ' + args[i]);
}
if (!['both', 'alpine', 'x64'].includes(VARIANT)) {
	throw new Error('--variant must be both|alpine|x64');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[app-spin]', ...a);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

let checks = 0;
const failures = [];
function ok(cond, label) {
	checks += 1;
	if (!cond) failures.push(label);
	log((cond ? 'ok   ' : 'FAIL ') + label);
	return !!cond;
}

/* ====================================================================== */
/* 1. build the spinning user apps + the web/alpine apk overlay           */
/* ====================================================================== */

function compileApp(name, source) {
	if (!SYSROOT) throw new Error('no wasm32-linux sysroot available');
	const src = path.join(WORK, name + '.c');
	const out = path.join(WORK, name + '.wasm');
	fs.writeFileSync(src, source, 'utf8');
	if (!fs.existsSync(path.join(SYSROOT, 'lib', 'libc.a'))) {
		throw new Error('missing ' + path.join(SYSROOT, 'lib', 'libc.a') +
			'; build tools/wasm-linux first');
	}
	const clang = process.env.CLANG || 'clang';
	const argv = [
		'--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		'--sysroot=' + SYSROOT, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib', 'crt1.o'), src,
		path.join(SYSROOT, 'lib', 'libc.a'), '-o', out,
	];
	const r = spawnSync(clang, argv, { encoding: 'utf8' });
	if (r.status !== 0) {
		throw new Error(name + ' compile failed (' + r.status + '):\n' +
			String(r.stderr || r.stdout).slice(-3000));
	}
	const bytes = fs.readFileSync(out);
	if (bytes.length < 8 || bytes.toString('latin1', 0, 4) !== '\0asm') {
		throw new Error(name + '.wasm has no \\0asm magic');
	}
	return { name, src, out, bytes: bytes.length };
}

const SPIN_C = `/* spin.c - pure computation, no syscall in the loop (the uninterruptible shape). */
#include <unistd.h>
int main(void)
{
	static const char msg[] = "spin: entered pure loop (no syscall in loop)\\n";
	write(1, msg, sizeof msg - 1);
	volatile unsigned long n = 0;
	for (;;) n++;
	return 0;
}
`;

const SPINIO_C = `/* spinio.c - the same spin, but write(2) every 200000 iterations. */
#include <unistd.h>
int main(void)
{
	static const char msg[] = "spinio: entered write-loop (write(2) every 200000 iterations)\\n";
	static const char dot[] = ".";
	write(1, msg, sizeof msg - 1);
	volatile unsigned long n = 0;
	for (;;) {
		for (unsigned long i = 0; i < 200000; i++) n++;
		write(2, dot, 1);
	}
	return 0;
}
`;

/* ---- real apk v2 writer (same format tools/wasm-apk/mkrepo.mjs emits) ---- */

function tarHeader(name, size, mode, type = '0') {
	const h = Buffer.alloc(512);
	h.write(name, 0, 100, 'utf8');
	h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
	h.write('0000000\0', 108, 8, 'ascii');
	h.write('0000000\0', 116, 8, 'ascii');
	h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
	h.write(BUILD_TIME.toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
	h.fill(0x20, 148, 156);
	h.write(type, 156, 1, 'ascii');
	h.write('ustar\0', 257, 6, 'ascii');
	h.write('00', 263, 2, 'ascii');
	h.write('root', 265, 32, 'ascii');
	h.write('root', 297, 32, 'ascii');
	h.write('0000000\0', 329, 8, 'ascii');
	h.write('0000000\0', 337, 8, 'ascii');
	let sum = 0;
	for (const b of h) sum += b;
	h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
	return h;
}

function tarEntry(name, data, mode, type = '0', checksum = '') {
	const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
	const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
	const parts = [];
	if (checksum) {
		const record = 'APK-TOOLS.checksum.SHA1=' + checksum + '\n';
		let total = Buffer.byteLength(record) + 2;
		let text;
		for (;;) {
			text = total + ' ' + record;
			const actual = Buffer.byteLength(text);
			if (actual === total) break;
			total = actual;
		}
		const pax = Buffer.from(text, 'utf8');
		parts.push(tarHeader('PaxHeaders.0/' + name, pax.length, 0o644, 'x'));
		parts.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512));
	}
	parts.push(tarHeader(name, body.length, mode, type), body, pad);
	return Buffer.concat(parts);
}

function tar(entries, endBlocks = 1024) {
	return Buffer.concat([
		...entries.map(([name, data, mode, type, checksum]) =>
			tarEntry(name, data, mode, type, checksum)),
		Buffer.alloc(endBlocks),
	]);
}

/** Build one wasm-only apk; returns { file, apk, entry } for APKINDEX. */
function buildApk(repoDir, app) {
	const wasm = fs.readFileSync(app.out);
	const readme = Buffer.from(
		'Installed by tools/wasm-browser/check-app-spin.mjs.\n' +
		'This payload is a wasm module (no ELF).\n', 'utf8');
	const installed = wasm.length + readme.length;
	const dataTar = tar([
		['usr/', Buffer.alloc(0), 0o755, '5'],
		['usr/bin/', Buffer.alloc(0), 0o755, '5'],
		['usr/bin/' + app.name, wasm, 0o755, '0', createHash('sha1').update(wasm).digest('hex')],
		['usr/share/', Buffer.alloc(0), 0o755, '5'],
		['usr/share/' + app.name + '/', Buffer.alloc(0), 0o755, '5'],
		['usr/share/' + app.name + '/README', readme, 0o644, '0',
			createHash('sha1').update(readme).digest('hex')],
	]);
	const dataGz = zlib.gzipSync(dataTar, { level: 9 });
	const dataHash = sha256(dataGz);
	const pkginfo = Buffer.from([
		'# Generated by tools/wasm-browser/check-app-spin.mjs',
		'pkgname = ' + app.name,
		'pkgver = ' + APK_VER,
		'arch = wasm32',
		'size = ' + installed,
		'origin = ' + app.name,
		'pkgdesc = wasm32-linux spinning test app (no ELF)',
		'url = https://example.invalid/wasm-spin',
		'commit = wasm-spin-local',
		'maintainer = wasm-spin',
		'builddate = ' + BUILD_TIME,
		'datahash = ' + dataHash,
		'',
	].join('\n'), 'utf8');
	const controlTar = tar([['.PKGINFO', pkginfo, 0o644, '0']], 512);
	const controlGz = zlib.gzipSync(controlTar, { level: 9 });
	const identity = createHash('sha1').update(controlGz).digest('base64');
	const apk = Buffer.concat([controlGz, dataGz]);
	const file = app.name + '-' + APK_VER + '.apk';
	fs.writeFileSync(path.join(repoDir, file), apk);
	const entry = [
		'C:Q1' + identity,
		'P:' + app.name,
		'V:' + APK_VER,
		'A:wasm32',
		'S:' + apk.length,
		'I:' + installed,
		'T:wasm32-linux spinning test app (no ELF)',
		'U:https://example.invalid/wasm-spin',
		'L:MIT',
		'o:' + app.name,
		'm:wasm-spin',
		't:' + BUILD_TIME,
		'',
	].join('\n');
	return { file, apk, entry, name: app.name };
}

/** Read DESCRIPTION + APKINDEX out of an existing APKINDEX.tar.gz. */
function readApkIndex(tarGzPath) {
	const buf = zlib.gunzipSync(fs.readFileSync(tarGzPath));
	let off = 0;
	const out = {};
	while (off + 512 <= buf.length) {
		const h = buf.subarray(off, off + 512);
		if (h.every((b) => b === 0)) break;
		const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
		const size = parseInt(h.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
		out[name] = buf.subarray(off + 512, off + 512 + size);
		off += 512 + Math.ceil(size / 512) * 512;
	}
	return out;
}

function buildAlpineOverlay(apps) {
	const dir = path.join(WORK, 'alpine-overlay');
	fs.rmSync(dir, { recursive: true, force: true });
	fs.cpSync(ALPINE_SRC, dir, { recursive: true });
	/* web/alpine is the page *source* tree: xterm.js and coi-serviceworker.js
	 * live at the Pages root (web/), so a standalone static tree needs them
	 * copied next to index.html (exactly what web/dist/full carries). */
	fs.cpSync(path.join(WEB, 'vendor'), path.join(dir, 'vendor'), { recursive: true });
	fs.copyFileSync(path.join(WEB, 'coi-serviceworker.js'), path.join(dir, 'coi-serviceworker.js'));

	const repoDir = path.join(dir, 'image', 'repo', 'wasm', 'wasm32');
	const index = readApkIndex(path.join(repoDir, 'APKINDEX.tar.gz'));
	const description = index.DESCRIPTION || Buffer.from('wasm32-linux local repo\n');
	/* APKINDEX records are separated by a BLANK line; apk-tools drops records
	 * that run into the previous one (measured: without the separator the
	 * second package parses and the first disappears). */
	const records = [(index.APKINDEX || Buffer.alloc(0)).toString('utf8').trimEnd()];

	const built = [];
	for (const app of apps) {
		const info = buildApk(repoDir, app);
		records.push(info.entry.trimEnd());
		built.push(info);
		log('apk: ' + info.file + ' ' + info.apk.length + ' B (wasm payload ' + app.bytes + ' B)');
	}
	const indexText = records.join('\n\n') + '\n';
	const indexTar = tar([
		['DESCRIPTION', description, 0o644, '0'],
		['APKINDEX', Buffer.from(indexText, 'utf8'), 0o644, '0'],
	]);
	fs.writeFileSync(path.join(repoDir, 'APKINDEX.tar.gz'), zlib.gzipSync(indexTar, { level: 9 }));

	/* The page Worker installs exactly the files listed in image.json (it
	 * fetches image/<path>, checks size and sha256), so the overlay must be
	 * described there too — otherwise /repo/wasm would not contain the new
	 * packages in the guest memfs. */
	const manifestPath = path.join(dir, 'image.json');
	const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	for (const info of built) {
		const guestPath = '/repo/wasm/wasm32/' + info.file;
		const url = 'image/repo/wasm/wasm32/' + info.file;
		const entry = {
			path: guestPath, kind: 'file', mode: '0644',
			bytes: info.apk.length, sha256: sha256(info.apk), url,
		};
		manifest.entries = manifest.entries.filter((e) => e.path !== guestPath);
		manifest.entries.push(entry);
		manifest.repo.packages = manifest.repo.packages.filter((p) => p.path !== guestPath);
		manifest.repo.packages.push({
			name: info.name, version: APK_VER, path: guestPath,
			bytes: info.apk.length, sha256: entry.sha256, payload: 'wasm32',
		});
	}
	const indexGz = fs.readFileSync(path.join(repoDir, 'APKINDEX.tar.gz'));
	const indexGuest = '/repo/wasm/wasm32/APKINDEX.tar.gz';
	const indexEntry = manifest.entries.find((e) => e.path === indexGuest);
	if (indexEntry) {
		indexEntry.bytes = indexGz.length;
		indexEntry.sha256 = sha256(indexGz);
	}
	manifest.repo.index.bytes = indexGz.length;
	manifest.repo.index.sha256 = sha256(indexGz);
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));

	return { dir, manifest, built };
}

/* ---- COOP/COEP static server for the alpine overlay ---------------------- */

function startOverlayServer(root) {
	const MIME = {
		'.html': 'text/html; charset=utf-8',
		'.js': 'text/javascript; charset=utf-8',
		'.mjs': 'text/javascript; charset=utf-8',
		'.css': 'text/css; charset=utf-8',
		'.json': 'application/json; charset=utf-8',
		'.wasm': 'application/wasm',
		'.apk': 'application/octet-stream',
		'.gz': 'application/gzip',
		'.svg': 'image/svg+xml',
		'.woff2': 'font/woff2',
		'.ttf': 'font/ttf',
		'.map': 'application/json',
	};
	const server = http.createServer((req, res) => {
		let pathname;
		try {
			pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
		} catch {
			res.writeHead(400).end('bad request');
			return;
		}
		if (pathname.endsWith('/')) pathname += 'index.html';
		const file = path.join(root, pathname);
		if (!file.startsWith(root + path.sep) && file !== root) {
			res.writeHead(403).end('forbidden');
			return;
		}
		let body;
		try {
			body = fs.readFileSync(file);
		} catch {
			res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
			return;
		}
		res.writeHead(200, {
			'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
			'Content-Length': body.length,
			'Cache-Control': 'no-store',
			'Cross-Origin-Opener-Policy': 'same-origin',
			'Cross-Origin-Embedder-Policy': 'require-corp',
			'Cross-Origin-Resource-Policy': 'same-origin',
		});
		res.end(body);
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const url = 'http://127.0.0.1:' + server.address().port + '/';
			resolve({
				url,
				origin: url,
				close: () => new Promise((r) => server.close(() => r())),
			});
		});
	});
}

/* ====================================================================== */
/* 2. minimal CDP client + Chromium launch                                 */
/* ====================================================================== */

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
				if (closed) return Promise.reject(new Error('CDP closed before ' + method));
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

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: true, userGesture: false,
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
		} catch { /* the page may still be navigating */ }
		await sleep(100);
	}
	throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(last).slice(0, 400));
}

const CLK_TCK = (() => {
	const r = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' });
	const n = parseInt(String(r.stdout || '').trim(), 10);
	return Number.isInteger(n) && n > 0 ? n : 100;
})();

/** utime+stime (clock ticks) for every process under `rootPid`. */
function cpuTicks(rootPid) {
	const all = [];
	let pids = [];
	try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch { return { total: 0, per: [], procs: 0 }; }
	for (const pid of pids) {
		let stat;
		try { stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch { continue; }
		const close = stat.lastIndexOf(')');
		const comm = stat.slice(stat.indexOf('(') + 1, close);
		const tail = stat.slice(close + 2).split(' ');
		/* tail[0] = state (field 3); utime is field 14 -> tail[11], stime -> tail[12],
		 * ppid is field 4 -> tail[1] */
		all.push({
			pid: Number(pid),
			ppid: Number(tail[1]) || 0,
			comm,
			ticks: (Number(tail[11]) || 0) + (Number(tail[12]) || 0),
		});
	}
	/* descendants of the chromium we launched, so an unrelated browser or a
	 * leftover profile cannot pollute the measurement */
	const tree = new Set([rootPid]);
	for (let changed = true; changed;) {
		changed = false;
		for (const p of all) {
			if (!tree.has(p.pid) && tree.has(p.ppid)) { tree.add(p.pid); changed = true; }
		}
	}
	let total = 0;
	const per = [];
	let procs = 0;
	for (const p of all) {
		if (!tree.has(p.pid) || !/chrom/i.test(p.comm)) continue;
		total += p.ticks;
		procs += 1;
		let cmd = '';
		try { cmd = fs.readFileSync('/proc/' + p.pid + '/cmdline', 'utf8').replace(/\0/g, ' '); } catch { /* ignore */ }
		per.push({ pid: p.pid, ticks: p.ticks, type: /--type=(\S+)/.exec(cmd)?.[1] || 'browser' });
	}
	return { total, per, procs };
}

/** CPU% of one core consumed by the browser during `ms`, + the busiest process. */
async function cpuWindow(ms, rootPid) {
	const a = cpuTicks(rootPid);
	const t0 = Date.now();
	await sleep(ms);
	const b = cpuTicks(rootPid);
	const wall = (Date.now() - t0) / 1000;
	const totalPct = ((b.total - a.total) / CLK_TCK) / wall * 100;
	const deltas = b.per.map((p) => {
		const old = a.per.find((q) => q.pid === p.pid);
		return { pid: p.pid, type: p.type, pct: ((p.ticks - (old ? old.ticks : p.ticks)) / CLK_TCK) / wall * 100 };
	}).sort((x, y) => y.pct - x.pct);
	return {
		totalPct: Math.round(totalPct * 10) / 10,
		hot: deltas[0] ? { pid: deltas[0].pid, type: deltas[0].type, pct: Math.round(deltas[0].pct * 10) / 10 } : null,
		processes: b.procs,
		windowMs: Math.round(wall * 1000),
	};
}

async function launchChromium() {
	await fsp.access(CHROMIUM, 0o1).catch(() => {
		throw new Error('chromium not executable: ' + CHROMIUM + ' (set CHROMIUM=...)');
	});
	const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'app-spin-chromium-'));
	const consoleLines = [];
	const pageErrors = [];
	const child = spawn(CHROMIUM, [
		'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
		'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
		'--disable-component-update', '--disable-sync', '--disable-extensions',
		'--mute-audio', '--no-proxy-server', '--remote-allow-origins=*',
		'--disable-background-timer-throttling',
		'--disable-backgrounding-occluded-windows',
		'--window-size=1280,900',
		'--remote-debugging-port=0', '--user-data-dir=' + profileDir,
		'about:blank',
	], { stdio: ['ignore', 'pipe', 'pipe'] });
	child.stderr.on('data', (buf) => {
		const line = String(buf).trim();
		if (line) consoleLines.push('[chromium] ' + line.slice(0, 400));
	});
	const port = await waitDevToolsPort(profileDir, 20000);
	const target = await waitPageTarget(port, 10000);
	const cdp = await connectCdp(target.webSocketDebuggerUrl);
	cdp.on('Runtime.consoleAPICalled', (params) => {
		consoleLines.push('[page:' + (params.type || 'log') + '] ' +
			(params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' '));
	});
	cdp.on('Runtime.exceptionThrown', (params) => {
		const d = params.exceptionDetails || {};
		pageErrors.push('[page:exception] ' + (d.exception?.description || d.text || 'uncaught'));
	});
	await cdp.send('Runtime.enable');
	await cdp.send('Page.enable');
	return {
		child, rootPid: child.pid, cdp, profileDir, port, consoleLines, pageErrors,
		async close() {
			cdp.close();
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
		},
	};
}

const MAIN_TICK_EXPR = `(() => {
	window.__SPIN_TICKS = 0;
	if (window.__SPIN_TICK_TIMER) clearInterval(window.__SPIN_TICK_TIMER);
	window.__SPIN_TICK_TIMER = setInterval(() => { window.__SPIN_TICKS += 1; }, 20);
	return true;
})()`;
const MAIN_TICKS_EXPR = 'window.__SPIN_TICKS || 0';

/* ====================================================================== */
/* 3. web/alpine: wasm32 user app, same Worker as the shell                */
/* ====================================================================== */

const ALPINE_STATUS = 'window.__ALPINE && window.__ALPINE.status ? window.__ALPINE.status() : null';
const ALPINE_SCREEN = 'window.__ALPINE && window.__ALPINE.screenText ? window.__ALPINE.screenText() : ""';
const ALPINE_LOCAL = 'window.__ALPINE && window.__ALPINE.localEchoText ? window.__ALPINE.localEchoText() : ""';
const ALPINE_GUEST = 'window.__ALPINE && window.__ALPINE.termText ? window.__ALPINE.termText() : ""';

async function alpineBoot(cdp, url, navigate = true) {
	if (navigate) await cdp.send('Page.navigate', { url });
	const started = Date.now();
	const status = await waitFor(cdp, ALPINE_STATUS,
		(s) => s && s.guestState === 1 && s.promptSeen === true, BOOT_TIMEOUT_MS, 'alpine shell prompt');
	return { bootMs: Date.now() - started, status };
}

async function alpineType(cdp, text) {
	return evalInPage(cdp, 'window.__ALPINE.type(' + JSON.stringify(text) + ')');
}

/** Wait for a needle in the guest transcript (guest bytes only, no local echo). */
async function alpineWaitGuestText(cdp, needle, timeoutMs) {
	const started = Date.now();
	const deadline = started + timeoutMs;
	let text = '';
	while (Date.now() < deadline) {
		text = String(await evalInPage(cdp, ALPINE_GUEST).catch(() => ''));
		if (text.includes(needle)) return { ok: true, ms: Date.now() - started, text };
		await sleep(100);
	}
	return { ok: false, ms: Date.now() - started, text };
}

function alpineNoticeProbe() {
	return `(() => {
		const ids = ['wedge','wedge-text','wedge-restart','restart','spin-restart','stall'];
		const found = ids.filter((id) => document.getElementById(id));
		const text = (document.body && document.body.innerText) || '';
		const watch = /未读|重启|stalled|no longer reading/i.test(text);
		return { elements: found, noticeText: watch, hasStatusWatchdogField:
			!!(window.__ALPINE && window.__ALPINE.status && 'wedge' in window.__ALPINE.status()) };
	})()`;
}

async function measureAlpine(apps) {
	log('=== web/alpine: wasm32 user app in the shell Worker ===');
	const overlay = buildAlpineOverlay(apps);
	const server = await startOverlayServer(overlay.dir);
	log('serving overlay ' + server.url + ' (web/alpine + spin apks; COOP/COEP headers)');
	const chrome = await launchChromium();
	const out = { variant: 'alpine', url: server.url, samples: [] };
	try {
		const boot = await alpineBoot(chrome.cdp, server.url);
		log('booted in ' + boot.bootMs + ' ms; state=' + boot.status.state +
			' stage=' + boot.status.stage + ' guestState=' + boot.status.guestState);
		out.bootMs = boot.bootMs;
		await evalInPage(chrome.cdp, MAIN_TICK_EXPR);

		/* baseline: a real guest command round trip */
		const t0 = Date.now();
		await alpineType(chrome.cdp, 'echo SPINBASE\r');
		const base = await alpineWaitGuestText(chrome.cdp, 'SPINBASE', 15000);
		out.baselineMs = Date.now() - t0;
		out.baselineGuestSaw = base.ok;
		log('baseline: guest ran echo in ' + out.baselineMs + ' ms (guest-saw=' + out.baselineGuestSaw + ')');

		/* install both apps with the repo's apk mechanism */
		await alpineType(chrome.cdp,
			'apk add --allow-untrusted --repository /repo/wasm ' + apps.map((a) => a.name).join(' ') + '\r');
		const installed = await alpineWaitGuestText(chrome.cdp, 'Installing ' + apps[apps.length - 1].name, 60000);
		out.apkAdd = { ok: installed.ok, ms: installed.ms };
		log('apk add: ' + (installed.ok ? 'installed ' + apps.map((a) => a.name).join(',') : 'FAILED') +
			' in ' + installed.ms + ' ms');
		if (!installed.ok) {
			log('apk add guest output tail: ' + JSON.stringify(installed.text.slice(-1500)));
			log('screen tail: ' + JSON.stringify(String(await evalInPage(chrome.cdp, ALPINE_SCREEN)).slice(-800)));
		}
		ok(installed.ok, 'web/alpine: both spinning apps install from /repo/wasm with apk add');
		await alpineType(chrome.cdp, 'apk info\r');
		await sleep(500);

		/* start the pure spinner */
		const preStatus = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const spinAt = Date.now();
		await alpineType(chrome.cdp, 'spin\r');
		const entered = await alpineWaitGuestText(chrome.cdp, 'spin: entered pure loop', 15000);
		out.spinStartedMs = Date.now() - spinAt;
		if (!entered.ok) log('spin start guest output tail: ' + JSON.stringify(entered.text.slice(-800)));
		ok(entered.ok, 'web/alpine: the spinning app starts (its first write reached the terminal)');
		const afterStart = await evalInPage(chrome.cdp, ALPINE_STATUS);
		out.spinState = afterStart.state;
		log('spin started in ' + out.spinStartedMs + ' ms; state=' + afterStart.state +
			' guestState=' + afterStart.guestState + ' stage=' + afterStart.stage);
		/* Guest bytes stop here: everything the guest already wrote has been
		 * drained by now (the page drains on every OUT-notify). */
		const guestTextAtSpin = String(await evalInPage(chrome.cdp, ALPINE_GUEST));

		/* freeze window: is anything consumed? */
		const holdStart = Date.now();
		const samples = [];
		while (Date.now() - holdStart < HOLD_MS) {
			const at = Math.round((Date.now() - holdStart) / 1000);
			const s = await evalInPage(chrome.cdp, ALPINE_STATUS);
			const ticks = await evalInPage(chrome.cdp, MAIN_TICKS_EXPR);
			const hud = await evalInPage(chrome.cdp,
				'({banner: document.getElementById("banner").textContent, stage: document.getElementById("kv-stage").textContent, bytes: document.getElementById("kv-bytes").textContent})');
			samples.push({
				at, state: s.state, stage: s.stage, guestState: s.guestState,
				guestOutBytes: s.guestOutBytes, guestInBytes: s.guestInBytes,
				readCalls: s.readCalls, waitCalls: s.waitCalls,
				mainTicks: ticks, banner: hud.banner, hudStage: hud.stage, hudBytes: hud.bytes,
			});
			if (at >= 2 && !samples.some((x) => x.localEcho !== undefined)) {
				/* typed bytes that the page echoes locally but the guest never reads */
				await alpineType(chrome.cdp, 'echo NEVERREAD');
				const local = String(await evalInPage(chrome.cdp, ALPINE_LOCAL));
				samples[samples.length - 1].localEcho = local.includes('echo NEVERREAD');
				await alpineType(chrome.cdp, '\r');
				await sleep(300);
				/* ^C, ^\, ^Z through the page's real input path */
				const beforeCtrl = await evalInPage(chrome.cdp, ALPINE_STATUS);
				await alpineType(chrome.cdp, '\x03');
				const afterCtrl = await evalInPage(chrome.cdp, ALPINE_STATUS);
				const localCtrl = String(await evalInPage(chrome.cdp, ALPINE_LOCAL));
				await alpineType(chrome.cdp, '\x1c\x1a');
				const localBs = String(await evalInPage(chrome.cdp, ALPINE_LOCAL));
				const afterBs = await evalInPage(chrome.cdp, ALPINE_STATUS);
				samples[samples.length - 1].ctrl = {
					ctrlCechoed: localCtrl.includes('^C'),
					ctrlCguestInDelta: afterCtrl.guestInBytes - beforeCtrl.guestInBytes,
					ctrlCreadDelta: afterCtrl.readCalls - beforeCtrl.readCalls,
					ctrlBackslashZechoed: localBs.includes('\x1c') || localBs.includes('\x1a'),
					ctrlBackslashZguestInDelta: afterBs.guestInBytes - afterCtrl.guestInBytes,
					state: afterBs.state,
				};
				const notice = await evalInPage(chrome.cdp, alpineNoticeProbe());
				samples[samples.length - 1].notice = notice;
			}
			await sleep(1000);
		}
		out.samples = samples;
		const last = samples[samples.length - 1];
		const first = samples[0];
		out.mainThreadTicks = last.mainTicks - first.mainTicks;
		const guestTextEnd = String(await evalInPage(chrome.cdp, ALPINE_GUEST));
		out.guestTextFrozen = guestTextEnd === guestTextAtSpin;
		log('freeze window ' + Math.round(HOLD_MS / 1000) + ' s: guestInBytes ' +
			first.guestInBytes + ' -> ' + last.guestInBytes + ', readCalls ' +
			first.readCalls + ' -> ' + last.readCalls + ', main-thread ticks +' + out.mainThreadTicks +
			', HUD banner ' + JSON.stringify(last.banner) + ' stage ' + JSON.stringify(last.hudStage) +
			', guest bytes frozen=' + out.guestTextFrozen);
		out.notice = (samples.find((s) => s.notice) || {}).notice || null;
		log('page notice elements: ' + JSON.stringify(out.notice));

		ok(out.mainThreadTicks > 50,
			'web/alpine: the page main thread stays alive while the Worker spins (' +
			out.mainThreadTicks + ' 20 ms ticks in ' + Math.round(HOLD_MS / 1000) + ' s)');
		const typed = samples.find((s) => s.localEcho !== undefined) || {};
		ok(typed.localEcho === true,
			'web/alpine: typed bytes are still echoed by the page line editor (local echo)');
		ok(last.guestInBytes === first.guestInBytes && last.readCalls === first.readCalls,
			'web/alpine: the guest consumes none of the typed bytes (' +
			first.guestInBytes + ' -> ' + last.guestInBytes + ' guestInBytes, readCalls ' +
			first.readCalls + ' -> ' + last.readCalls + ')');
		ok(out.guestTextFrozen === true,
			'web/alpine: no prompt and no command output appear while the app spins');
		const ctrl = typed.ctrl || {};
		ok(ctrl.ctrlCechoed === true && ctrl.ctrlCguestInDelta === 0 && ctrl.ctrlCreadDelta === 0,
			'web/alpine: Ctrl+C is echoed as ^C and written to the input ring, but the guest never reads it (no SIGINT)');
		ok(ctrl.ctrlBackslashZechoed === false && ctrl.ctrlBackslashZguestInDelta === 0,
			'web/alpine: Ctrl+\\ and Ctrl+Z are dropped by the line editor and never reach the input ring');
		ok(out.notice && Array.isArray(out.notice.elements) && out.notice.elements.length === 0 &&
			out.notice.hasStatusWatchdogField === false,
			'web/alpine: the page has no stall notice, restart control or watchdog status field');

		/* CPU of the wedged Worker */
		out.cpuWedged = await cpuWindow(8000, chrome.rootPid);
		log('CPU while wedged: total ' + out.cpuWedged.totalPct + '% of one core, hot ' +
			JSON.stringify(out.cpuWedged.hot) + ', chromium processes ' + out.cpuWedged.processes);

		/* recovery: this variant has no terminate path, so reload the page */
		log('recovery: there is no terminate/restart control; reloading the page');
		const reloadAt = Date.now();
		await chrome.cdp.send('Page.reload', { ignoreCache: true });
		const boot2 = await alpineBoot(chrome.cdp, server.url, false);
		await evalInPage(chrome.cdp, MAIN_TICK_EXPR);
		const t1 = Date.now();
		await alpineType(chrome.cdp, 'echo AFTERRELOAD\r');
		const after = await alpineWaitGuestText(chrome.cdp, 'AFTERRELOAD', 30000);
		out.recovery = {
			kind: 'reload',
			toPromptMs: boot2.bootMs,
			toUsableMs: Date.now() - reloadAt,
			echoMs: Date.now() - t1,
			ok: after.ok,
			guestTextLength: String(await evalInPage(chrome.cdp, ALPINE_GUEST)).length,
		};
		log('reload recovery: prompt in ' + boot2.bootMs + ' ms, usable in ' +
			out.recovery.toUsableMs + ' ms (echo ' + out.recovery.echoMs + ' ms, ok=' + after.ok + ')');
		ok(after.ok, 'web/alpine: reloading the page recovers a usable guest prompt (' +
			out.recovery.toUsableMs + ' ms)');

		/* with the fresh root, the apk packages are gone (memfs): prove the spin
		 * app is not a persistent part of the image */
		await alpineType(chrome.cdp, 'ls /usr/bin/spin\r');
		const gone = await alpineWaitGuestText(chrome.cdp, 'No such file', 15000);
		out.spinGoneAfterReload = gone.ok;
		log('after reload /usr/bin/spin is ' + (gone.ok ? 'gone (memfs reset)' : 'still present'));
		ok(gone.ok, 'web/alpine: the app installed with apk lives in memfs and disappears on reload');

		/* A syscall-rich spinner: write(2) every 200000 iterations.  On wasm32
		 * the syscall traffic is visible on the OUT ring, but the Worker still
		 * never returns to its event loop: input is consumed only by read(2),
		 * and this app never calls read.  Reinstall first (memfs was reset). */
		await alpineType(chrome.cdp, 'apk add --allow-untrusted --repository /repo/wasm spinio\r');
		const reinstalled = await alpineWaitGuestText(chrome.cdp, '(1/1) Installing spinio', 60000);
		const ioStartAt = Date.now();
		await alpineType(chrome.cdp, 'spinio\r');
		const ioEntered = await alpineWaitGuestText(chrome.cdp, 'spinio: entered write-loop', 15000);
		await sleep(1000);
		const ioA = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const ticksA = await evalInPage(chrome.cdp, MAIN_TICKS_EXPR);
		const ioTextA = String(await evalInPage(chrome.cdp, ALPINE_GUEST));
		await sleep(6000);
		const ioB = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const ioTextB = String(await evalInPage(chrome.cdp, ALPINE_GUEST));
		await alpineType(chrome.cdp, 'echo IONEVER\r');
		await sleep(500);
		const ioC = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const ticksB = await evalInPage(chrome.cdp, MAIN_TICKS_EXPR);
		out.spinio = {
			reinstalled: reinstalled.ok,
			started: ioEntered.ok,
			startMs: Date.now() - ioStartAt,
			outBytesDelta: ioB.guestOutBytes - ioA.guestOutBytes,
			inBytesDelta: ioC.guestInBytes - ioA.guestInBytes,
			readCallsDelta: ioC.readCalls - ioA.readCalls,
			mainTicks: ticksB - ticksA,
			// the guest transcript still ends in the spinner's own dots, not a prompt
			promptBack: /# $/.test(ioTextB.slice(-8)),
			textLen: ioTextB.length,
		};
		log('spinio: outBytes +' + out.spinio.outBytesDelta + ', inBytes +' + out.spinio.inBytesDelta +
			', readCalls +' + out.spinio.readCallsDelta + ', main ticks +' + out.spinio.mainTicks +
			', promptBack=' + out.spinio.promptBack);
		ok(out.spinio.started, 'web/alpine: the write-loop spinner starts');
		ok(out.spinio.outBytesDelta > 0,
			'web/alpine: the write-loop spinner keeps producing guest output (' +
			out.spinio.outBytesDelta + ' bytes in 6 s, so the page looks alive)');
		ok(out.spinio.inBytesDelta === 0 && out.spinio.readCallsDelta === 0,
			'web/alpine: syscall traffic does not make the guest consume input (no read(2) in the loop)');
		ok(out.spinio.promptBack === false,
			'web/alpine: no prompt returns while the write-loop spinner runs');
	} finally {
		await chrome.close();
		await server.close();
	}
	return out;
}

/* ====================================================================== */
/* 4. web/x64-alpine: lifted guest in the shell Worker                     */
/* ====================================================================== */

const X64_STATUS = 'window.__C6OS && window.__C6OS.status ? window.__C6OS.status() : null';
const X64_TERM = 'window.__C6OS && window.__C6OS.termText ? window.__C6OS.termText() : ""';
const X64_WEDGE = `(() => {
	const el = document.getElementById('wedge');
	const t = document.getElementById('wedge-text');
	return { hidden: el ? el.hidden : null, text: t ? t.textContent : null,
		restart: !!document.getElementById('wedge-restart') };
})()`;

async function x64Boot(cdp, url) {
	await cdp.send('Page.navigate', { url });
	const started = Date.now();
	const status = await waitFor(cdp, X64_STATUS, (s) => s && s.guestState === 1,
		BOOT_TIMEOUT_MS, 'x64 guest running');
	await waitFor(cdp, X64_TERM, (t) => typeof t === 'string' && t.includes('# '), 60000, 'x64 shell prompt');
	return { bootMs: Date.now() - started, status };
}

async function x64Type(cdp, text) {
	return evalInPage(cdp, 'window.__C6OS.type(' + JSON.stringify(text) + ')');
}

async function x64WaitCount(cdp, needle, count, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let text = '';
	while (Date.now() < deadline) {
		text = String(await evalInPage(cdp, X64_TERM).catch(() => ''));
		if (text.split(needle).length - 1 >= count) return { ok: true, text };
		await sleep(100);
	}
	return { ok: false, text };
}

async function measureX64() {
	log('=== web/x64-alpine: lifted guest loop in the shell Worker ===');
	if (!NO_BUILD && !fs.existsSync(path.join(X64_DIST, 'index.html'))) {
		log('staging ' + X64_DIST);
		const res = spawnSync(process.execPath,
			[path.join(HERE, 'build-x64-alpine.mjs'), '--root', X64_DIST, '--quiet'],
			{ cwd: REPO, encoding: 'utf8' });
		if (res.status !== 0) {
			throw new Error('dist staging failed (' + res.status + '):\n' +
				String(res.stdout || '').slice(-2000) + '\n' + String(res.stderr || '').slice(-2000));
		}
	}
	const server = await startPagesServer({ root: X64_DIST, quiet: true });
	log('serving ' + server.url + ' (x64-alpine dist, GitHub Pages semantics)');
	const chrome = await launchChromium();
	const out = { variant: 'x64', url: server.url, samples: [] };
	try {
		const boot = await x64Boot(chrome.cdp, server.url);
		log('booted in ' + boot.bootMs + ' ms; guestState=' + boot.status.guestState +
			' state=' + boot.status.state + ' stallMs=' + boot.status.stallMs);
		out.bootMs = boot.bootMs;
		out.stallMs = boot.status.stallMs;
		await evalInPage(chrome.cdp, MAIN_TICK_EXPR);

		/* baseline round trip */
		const t0 = Date.now();
		await x64Type(chrome.cdp, 'echo SPINBASE\r');
		const base = await x64WaitCount(chrome.cdp, 'SPINBASE', 2, 20000);
		out.baselineMs = Date.now() - t0;
		out.baselineOk = base.ok;
		log('baseline: echo round trip ' + out.baselineMs + ' ms (ok=' + base.ok + ')');
		const healthyWedge = await evalInPage(chrome.cdp, X64_WEDGE);
		out.wedgeHiddenHealthy = healthyWedge.hidden === true;

		/* the spin: ash runs `echo`, then a builtin-only infinite loop.  There is
		 * no syscall in the loop, so the lifted code never returns to the Worker
		 * event loop and the adapter never reaches a signal/unwind point. */
		const spinAt = Date.now();
		await x64Type(chrome.cdp, 'echo SPIN-STARTED; while :; do :; done\r');
		const started = await x64WaitCount(chrome.cdp, 'SPIN-STARTED', 2, 20000);
		out.spinStartedMs = Date.now() - spinAt;
		out.spinStartedOk = started.ok;
		ok(started.ok, 'web/x64-alpine: the guest shell entered the syscall-free loop');
		await sleep(1500);
		const mid = await evalInPage(chrome.cdp, X64_STATUS);
		out.statusWhileSpinning = {
			guestState: mid.guestState, state: mid.state,
			workerBeat: mid.workerBeat, beatAgeMs: mid.beatAgeMs, wedge: mid.wedge,
			unreadInput: mid.unreadInput,
		};
		out.wedgeHiddenBeforeTyping = (await evalInPage(chrome.cdp, X64_WEDGE)).hidden;
		log('while spinning: workerBeat=' + mid.workerBeat + ' beatAgeMs=' + mid.beatAgeMs +
			' wedge=' + JSON.stringify(mid.wedge) + ' unreadInput=' + mid.unreadInput);
		ok(mid.wedge === null && out.wedgeHiddenBeforeTyping === true,
			'web/x64-alpine: before anything is typed the page reports no stall (watchdog needs unread bytes)');

		/* Ctrl+C is the first thing a user tries.  It cannot reach the guest:
		 * the tty host that would turn 0x03 into SIGINT runs inside the wedged
		 * Worker, and the loop has no syscall boundary to deliver a signal at. */
		const textBeforeCtrlC = String(await evalInPage(chrome.cdp, X64_TERM));
		await x64Type(chrome.cdp, '\x03');
		await sleep(1200);
		const afterCtrlC = await evalInPage(chrome.cdp, X64_STATUS);
		const textAfterCtrlC = String(await evalInPage(chrome.cdp, X64_TERM));
		out.ctrlC = {
			workerBeatBefore: mid.workerBeat,
			workerBeatAfter: afterCtrlC.workerBeat,
			guestStateBefore: mid.guestState,
			guestStateAfter: afterCtrlC.guestState,
			promptBack: /# $/.test(textAfterCtrlC.slice(-8)),
			termGrew: textAfterCtrlC.length !== textBeforeCtrlC.length,
			unreadInput: afterCtrlC.unreadInput,
		};
		ok(out.ctrlC.guestStateAfter === 1 && out.ctrlC.workerBeatAfter === out.ctrlC.workerBeatBefore &&
			out.ctrlC.promptBack === false && out.ctrlC.termGrew === false,
			'web/x64-alpine: Ctrl+C changes nothing (no signal, no output, no prompt, beat still frozen)');

		/* The watchdog needs unread input; ^C above already queued one byte.
		 * Measure how long until the notice appears. */
		const noticeAt = Date.now();
		let wedge = { hidden: null, text: null, restart: false };
		let msToNotice = -1;
		while (Date.now() - noticeAt < 15000) {
			wedge = await evalInPage(chrome.cdp, X64_WEDGE);
			if (wedge.hidden === false) { msToNotice = Date.now() - noticeAt; break; }
			await sleep(100);
		}
		out.notice = { msToNotice, sinceSpinStartMs: Date.now() - spinAt, ...wedge };
		const statusAtNotice = await evalInPage(chrome.cdp, X64_STATUS);
		out.wedgeStatus = statusAtNotice.wedge;
		log('watchdog notice after ' + msToNotice + ' ms: ' + JSON.stringify(wedge));
		ok(wedge.hidden === false, 'web/x64-alpine: the 4 s watchdog shows its stall notice (' +
			JSON.stringify(wedge.text) + ')');
		ok(msToNotice >= 0 && msToNotice <= 12000,
			'web/x64-alpine: notice appeared ' + msToNotice + ' ms after the first unread byte');
		ok(/未读|重启客机/.test(String(wedge.text || '')), 'web/x64-alpine: the notice explains the stall and names 重启客机');

		/* typed commands stay unread */
		const g0 = await evalInPage(chrome.cdp, X64_STATUS);
		await x64Type(chrome.cdp, 'echo NEVERREAD\r');
		await sleep(2000);
		const g1 = await evalInPage(chrome.cdp, X64_STATUS);
		const text2 = String(await evalInPage(chrome.cdp, X64_TERM));
		out.unread = {
			unreadInput: g1.unreadInput,
			beatAgeMs: g1.beatAgeMs,
			guestInBytes: g1.guestInBytes,
			neverReadOutput: text2.includes('NEVERREAD'),
		};
		log('after typing another command: unreadInput=' + g1.unreadInput +
			' beatAgeMs=' + g1.beatAgeMs + ' guestInBytes ' + g0.guestInBytes + ' -> ' + g1.guestInBytes);
		ok(text2.includes('NEVERREAD') === false,
			'web/x64-alpine: typed commands get neither echo nor output');

		out.cpuWedged = await cpuWindow(8000, chrome.rootPid);
		log('CPU while wedged: total ' + out.cpuWedged.totalPct + '% of one core, hot ' +
			JSON.stringify(out.cpuWedged.hot) + ', chromium processes ' + out.cpuWedged.processes);

		/* restart: the only terminate path reachable from the UI */
		const restartAt = Date.now();
		await evalInPage(chrome.cdp, 'document.getElementById("wedge-restart").click()');
		await waitFor(chrome.cdp, X64_STATUS, (s) => s && s.guestState === 1,
			BOOT_TIMEOUT_MS, 'restarted guest');
		const promptAt = Date.now();
		await waitFor(chrome.cdp, X64_TERM, (t) => typeof t === 'string' && /# $/.test(t.slice(-8)),
			60000, 'restarted prompt');
		const t3 = Date.now();
		await x64Type(chrome.cdp, 'echo AFTERRESTART\r');
		const afterRestart = await x64WaitCount(chrome.cdp, 'AFTERRESTART', 2, 20000);
		out.recovery = {
			kind: 'wedge-restart (worker.terminate + fresh Worker)',
			toPromptMs: promptAt - restartAt,
			toUsableMs: Date.now() - restartAt,
			echoMs: Date.now() - t3,
			ok: afterRestart.ok,
		};
		const wedgeAfter = await evalInPage(chrome.cdp, X64_WEDGE);
		out.wedgeHiddenAfterRestart = wedgeAfter.hidden;
		log('restart recovery: prompt in ' + out.recovery.toPromptMs + ' ms, usable in ' +
			out.recovery.toUsableMs + ' ms (echo ' + out.recovery.echoMs + ' ms, ok=' + out.recovery.ok + ')');
		ok(afterRestart.ok, 'web/x64-alpine: 重启客机 gives a usable prompt back (' +
			out.recovery.toUsableMs + ' ms)');
		ok(wedgeAfter.hidden === true, 'web/x64-alpine: the stall notice clears after the restart');
		ok(String(await evalInPage(chrome.cdp, X64_TERM)).includes('NEVERREAD') === false,
			'web/x64-alpine: the wedged loop is gone after the restart');

		/* Measurement only (no assertion): a syscall-rich lifted spinner.  Each
		 * iteration runs ash's echo builtin with a redirection, so it makes
		 * openat/write/close syscalls every time but writes no tty output.  If
		 * the shipped build delivered tty input or a signal at every syscall
		 * boundary, ^C would work here.  (There is no `yes` applet in this
		 * 48-applet guest, so `yes > /dev/null` cannot be used.) */
		const y1 = await evalInPage(chrome.cdp, X64_STATUS);
		const yesAt = Date.now();
		await x64Type(chrome.cdp, 'while :; do echo x > /dev/null; done\r');
		await sleep(1500);
		const y2 = await evalInPage(chrome.cdp, X64_STATUS);
		await x64Type(chrome.cdp, '\x03');
		await sleep(1500);
		const y3 = await evalInPage(chrome.cdp, X64_STATUS);
		const yText = String(await evalInPage(chrome.cdp, X64_TERM));
		out.syscallRich = {
			beatBefore: y2.workerBeat, beatAfter: y3.workerBeat,
			beatAgeBeforeMs: y2.beatAgeMs, beatAgeAfterMs: y3.beatAgeMs,
			promptBack: /# $/.test(yText.slice(-8)),
			wedge: y3.wedge, unreadInput: y3.unreadInput,
			ctrlCMovedBeat: y3.workerBeat !== y2.workerBeat,
			elapsedMs: Date.now() - yesAt,
			textTail: yText.slice(-200),
		};
		log('syscall-rich `while :; do echo x > /dev/null; done`: beat ' +
			y2.workerBeat + ' -> ' + y3.workerBeat +
			', promptBack=' + out.syscallRich.promptBack +
			', unreadInput=' + y3.unreadInput + ', wedge=' + JSON.stringify(y3.wedge) +
			', beatAge=' + y2.beatAgeMs + ' -> ' + y3.beatAgeMs);
	} finally {
		await chrome.close();
		await server.close();
	}
	return out;
}

/* ====================================================================== */

async function main() {
	fs.mkdirSync(WORK, { recursive: true });
	log('work dir ' + WORK);
	const summary = { generatedAt: new Date().toISOString(), work: WORK, sysroot: SYSROOT };

	/* The spinning apps are a real clang+wasm32-linux build product.  A clean
	 * checkout without build/wasm-linux/sysroot cannot make them, so the
	 * alpine half of the measurement is skipped with a printed reason (the
	 * x64 half needs no sysroot and still runs). */
	let apps = null;
	if (!SYSROOT) {
		log('SKIP(web/alpine): no wasm32-linux sysroot found (looked for ' +
			'build/wasm-linux/sysroot next to the repo/worktree). ' +
			'Build tools/wasm-linux first; the x64 half still runs.');
		summary.alpine = { skipped: 'no wasm32-linux sysroot' };
		if (VARIANT === 'alpine') {
			log('SKIP: nothing to measure without the wasm32 sysroot.');
			process.exit(0);
		}
	} else {
		const spin = compileApp('spin', SPIN_C);
		const spinio = compileApp('spinio', SPINIO_C);
		log('sysroot ' + SYSROOT);
		log('compiled spin.wasm ' + spin.bytes + ' B, spinio.wasm ' + spinio.bytes + ' B');
		apps = [spin, spinio];
	}

	if (apps && (VARIANT === 'both' || VARIANT === 'alpine')) {
		summary.alpine = await measureAlpine(apps);
	}
	if (VARIANT === 'both' || VARIANT === 'x64') {
		summary.x64 = await measureX64();
	}
	summary.checks = checks;
	summary.failures = failures;
	if (JSON_OUT) {
		await fsp.writeFile(JSON_OUT, JSON.stringify(summary, null, 1));
		log('wrote ' + JSON_OUT);
	}
	if (!KEEP) {
		/* Keep the overlay only if asked; the measurement itself is in the JSON. */
		fs.rmSync(path.join(WORK, 'alpine-overlay'), { recursive: true, force: true });
	}
	if (failures.length === 0) {
		log('PASS: user-app spin containment (' + checks + ' checks).');
		process.exit(0);
	}
	for (const f of failures) log('  ! ' + f);
	log('FAIL: ' + failures.length + '/' + checks + ' checks failed.');
	process.exit(1);
}

main().catch((err) => {
	console.error('[app-spin] fatal: ' + (err && err.stack ? err.stack : err));
	process.exit(1);
});