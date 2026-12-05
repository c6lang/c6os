#!/usr/bin/env node
/*
 * check-app-install.mjs — `apk add foo`, reload, `foo` still runs, zero rewrites.
 *
 *   node tools/wasm-browser/check-app-install.mjs
 *   node tools/wasm-browser/check-app-install.mjs --no-build --keep
 *   JSON_OUT=/tmp/install.json node tools/wasm-browser/check-app-install.mjs
 *
 * THE QUESTION
 *   Instrumenting the image on every boot made "installed" a lie: the guest root
 *   is memfs, so a reload erased `apk add` (measured before this gate: prompt
 *   back in 326 ms with the app gone) and every restart paid the rewriter again.
 *   docs/wasm-app-interrupt-options.md §9/§9.1 turns that into a real
 *   installation: content-keyed bytes in OPFS, verified and overlaid at boot.
 *   This gate is the acceptance test for that claim, in a real Chromium:
 *
 *     install once  →  run  →  RELOAD  →  app still there, still runs,
 *     and the second launch performs ZERO rewrites.
 *
 * WHAT IT BUILDS
 *   `appinst` — a wasm32-linux app that prints one line and exits 0. Packaged
 *               as a real apk v2 (control + data gzip members, PAX
 *               APK-TOOLS.checksum.SHA1, APKINDEX) appended to the image's
 *               /repo/wasm repository and described in image.json, exactly the
 *               way the page installs `hello`.
 *   `uninstr` — a wasm module with legacy exception handling (try/catch_all).
 *               The loop rewriter must refuse it (it would catch the budget
 *               kill), so it is the "unsupported is sticky" fixture: it runs on
 *               its original bytes and is never rewritten a second time.
 *
 * ASSERTED (with the numbers printed)
 *   1. cold install: `apk add appinst` instruments the module at UNPACK time
 *      (the fs-shim write hook), not at first execve, and the store entry is
 *      keyed by sha256(raw) — the sha the gate computes itself from the bytes
 *      it built, not one the page reported;
 *   2. the app runs (its line reaches the terminal) from the installed copy;
 *   3. RELOAD: the app is still installed and still runs, with `apk add` never
 *      re-run — the store overlaid it before the shell started;
 *   4. the reload performs zero rewrites, zero scans and zero store writes:
 *      `rewrites = 0`, `scans = 0`, `puts = 0`, and index.json's `updatedAt`
 *      and per-entry `ms` are byte-for-byte the values the install left;
 *   5. a rev bump (`?storeRev=2`) invalidates every cached entry and rewrites
 *      each exactly once; the very next launch with the same rev rewrites
 *      nothing again (invalidation is an event, not a permanent tax);
 *   6. an `unsupported` module is refused once, recorded on disk, and served
 *      from that record afterwards: `refusals = 0`, `sticky = 1`, `rewrites = 0`
 *      on the second launch — a refusal is never retried per launch;
 *   7. integrity: a tampered instr.wasm is REJECTED (reason reported), the
 *      corrupt bytes are never executed, the app falls back to its raw module
 *      and the watchdog, and the next boot heals it with exactly one rewrite;
 *   8. quota degradation: under a forced store ceiling the instrumented copies
 *      are dropped (LRU) and raw.wasm is kept, so the app still runs; the next
 *      normal launch pays exactly one rewrite per dropped entry instead of
 *      uninstalling anything;
 *   9. idle: with a healthy prompt the page's main-thread script time stays
 *      under 0.5 % of wall time — the store does no work outside boot and
 *      store-put, so persistence costs nothing while the guest is idle.
 *
 * The tree is only read; everything is written under a temp dir.
 * Success ends with: PASS: app install store (N checks)
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO, 'web');
const SITE = path.join(REPO, 'build', 'wasm-alpine-pages', 'browser', 'site');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const SYSROOT = findSysroot();
const WORK = process.env.INSTALL_WORK || path.join(os.tmpdir(), 'app-install');
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000);
const BUILD_TIME = 1700000000;
const APK_VER = '1.0-r0';
const APP = 'appinst';
const EH_APP = 'uninstr';

const args = process.argv.slice(2);
let NO_BUILD = process.env.C6OS_SKIP_BUILD === '1';
let KEEP = false;
let JSON_OUT = process.env.JSON_OUT || '';
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--no-build') NO_BUILD = true;
	else if (args[i] === '--keep') KEEP = true;
	else if (args[i] === '--json') JSON_OUT = String(++i < args.length ? args[i] : '');
	else throw new Error('unknown argument: ' + args[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[app-install]', ...a);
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
/* 1. build the wasm32 app + a real apk for it                             */
/* ====================================================================== */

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

/*
 * The app under test.  One line on stdout, exit 0: enough to prove the shell
 * really execve()d the installed bytes, small enough that the apk writer below
 * stays readable, and it contains a loop so the rewriter has something to do.
 */
const APP_C = `/* appinst.c - the app this gate installs with apk, then runs after a reload. */
#include <unistd.h>
int main(void)
{
	static const char msg[] = "appinst: installed and running\\n";
	write(1, msg, sizeof msg - 1);
	volatile unsigned long n = 0;
	for (unsigned long i = 0; i < 1000; i++) n++;
	return 0;
}
`;

/*
 * A module the loop rewriter must refuse: legacy wasm exception handling would
 * CATCH the budget kill and keep looping, so instrumenting it would be worse
 * than useless.  It still has to run (original bytes, watchdog only), and its
 * refusal has to be remembered so a launch never retries the rewrite.
 */
const EH_WAT = `(module
  (import "linux" "syscall" (func $sc (param i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "uninstr: ran on the original bytes\\n")
  (func (export "_start")
    (try (do (nop)) (catch_all (nop)))
    (drop (call $sc (i32.const 64) (i32.const 1) (i32.const 0) (i32.const 36)
                    (i32.const 0) (i32.const 0) (i32.const 0)))
    (drop (call $sc (i32.const 93) (i32.const 0) (i32.const 0) (i32.const 0)
                    (i32.const 0) (i32.const 0) (i32.const 0))))
)`;

function assembleWat(name, wat, extraArgs) {
	const src = path.join(WORK, name + '.wat');
	const out = path.join(WORK, name + '.wasm');
	fs.writeFileSync(src, wat, 'utf8');
	const r = spawnSync(process.env.WASM_AS || 'wasm-as', [...extraArgs, src, '-o', out],
		{ encoding: 'utf8' });
	if (r.status !== 0) return null;
	try { return fs.readFileSync(out); } catch { return null; }
}

/* ====================================================================== */
/* 2. the build site: what the page actually runs                          */
/* ====================================================================== */

/*
 * Serve the BUILT site (build/wasm-alpine-pages/browser/site), not the
 * published copy: this gate has to fail when the sources are wrong, and
 * publishing is a separate, reviewed step.  build.mjs rewrites the Worker
 * bundle, the page, image.json and the image copy in one place.
 */
function buildSite() {
	if (NO_BUILD) {
		if (!fs.existsSync(path.join(SITE, 'index.html'))) {
			throw new Error('--no-build but ' + SITE + '/index.html is missing');
		}
		log('reusing build site ' + SITE);
		return;
	}
	const r = spawnSync(process.execPath,
		[path.join(REPO, 'tools', 'wasm-alpine-pages', 'browser', 'build.mjs')],
		{ encoding: 'utf8', cwd: REPO });
	if (r.status !== 0) {
		throw new Error('build.mjs failed (' + r.status + '):\n' +
			String(r.stderr || r.stdout).slice(-4000));
	}
	const line = String(r.stdout).split('\n')
		.filter((l) => /bundle:|site:/.test(l)).join(' | ');
	log('built ' + (line || 'site'));
}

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
		'Installed by tools/wasm-browser/check-app-install.mjs.\n' +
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
		'# Generated by tools/wasm-browser/check-app-install.mjs',
		'pkgname = ' + app.name,
		'pkgver = ' + APK_VER,
		'arch = wasm32',
		'size = ' + installed,
		'origin = ' + app.name,
		'pkgdesc = wasm32-linux installed test app (no ELF)',
		'url = https://example.invalid/wasm-install',
		'commit = wasm-install-local',
		'maintainer = wasm-install',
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
		'T:wasm32-linux installed test app (no ELF)',
		'U:https://example.invalid/wasm-install',
		'L:MIT',
		'o:' + app.name,
		'm:wasm-install',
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
	fs.cpSync(SITE, dir, { recursive: true });
	/* The built site already carries vendor/ and coi-serviceworker.js (the
	 * Pages root owns them); copy them only when a partial tree lacks them. */
	if (!fs.existsSync(path.join(dir, 'vendor'))) {
		fs.cpSync(path.join(WEB, 'vendor'), path.join(dir, 'vendor'), { recursive: true });
	}
	if (!fs.existsSync(path.join(dir, 'coi-serviceworker.js'))) {
		fs.copyFileSync(path.join(WEB, 'coi-serviceworker.js'),
			path.join(dir, 'coi-serviceworker.js'));
	}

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
/* 2b. minimal CDP client + Chromium launch                                 */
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

async function launchChromium(profileDirArg) {
	await fsp.access(CHROMIUM, 0o1).catch(() => {
		throw new Error('chromium not executable: ' + CHROMIUM + ' (set CHROMIUM=...)');
	});
	/* The profile is created ONCE and reused: OPFS lives in it, so a profile
	 * that is recreated would make the reload look like a clean install and
	 * the whole zero-rewrite claim meaningless. */
	const profileDir = profileDirArg ||
		await fsp.mkdtemp(path.join(os.tmpdir(), 'app-install-chromium-'));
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
		dumpDiagnostics(why) {
			log('--- ' + why + ' ---');
			log('console tail:\n' + consoleLines.slice(-25).join('\n'));
			if (pageErrors.length) log('page errors:\n' + pageErrors.slice(-8).join('\n'));
		},
		async close() {
			cdp.close();
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			if (!KEEP) {
				await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
			}
		},
	};
}

/* ====================================================================== */
/* 3. web/alpine: the store as the page really has it                      */
/* ====================================================================== */

const ALPINE_STATUS = 'window.__ALPINE && window.__ALPINE.status ? window.__ALPINE.status() : null';
const ALPINE_GUEST = 'window.__ALPINE && window.__ALPINE.termText ? window.__ALPINE.termText() : ""';
const ALPINE_STORE = 'window.__ALPINE && window.__ALPINE.store ? window.__ALPINE.store() : null';
const ALPINE_STORE_TEXT = 'window.__ALPINE && window.__ALPINE.storeText ? window.__ALPINE.storeText() : ""';
/* The live store view the page keeps in status() (counters, boot report).  The
 * `store()` API reads OPFS instead; boot facts only exist in this one. */
const ALPINE_STORE_STATUS =
	'window.__ALPINE && window.__ALPINE.status ? (window.__ALPINE.status().store || null) : null';

async function alpineBoot(cdp, url, navigate = true) {
	if (navigate) await cdp.send('Page.navigate', { url });
	const started = Date.now();
	const status = await waitFor(cdp, ALPINE_STATUS,
		(s) => s && s.guestState === 1 && s.promptSeen === true, BOOT_TIMEOUT_MS, 'alpine shell prompt');
	return { bootMs: Date.now() - started, status };
}

/* The installer's boot report, which is frozen at boot: this is where the
 * "how much work did this launch do" numbers come from. */
async function bootStore(cdp, timeoutMs = 30000) {
	return waitFor(cdp, ALPINE_STORE_STATUS,
		(s) => s && s.boot && typeof s.boot.rev === 'number' && s.boot.bootMs !== undefined,
		timeoutMs, 'installer boot report');
}

async function storeSnapshot(cdp, timeoutMs = 30000) {
	return waitFor(cdp, ALPINE_STORE, (s) => !!s, timeoutMs, 'store snapshot');
}

/* Every page-side store write is asynchronous; inspecting (or tampering with)
 * OPFS mid-queue would measure a torn store no user can see. */
async function storeIdle(cdp) {
	return evalInPage(cdp, 'window.__ALPINE.storeIdle()');
}

function entryOf(snapshot, guestPath) {
	return ((snapshot && snapshot.entries) || []).find((e) => e.path === guestPath) || null;
}

function occurrences(text, needle) {
	let n = 0;
	for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) n += 1;
	return n;
}

/*
 * Run a command in the guest and wait until its output appears one more time
 * than before.  Counting, not "contains", is what makes the assertions work
 * across runs: the transcript keeps every line, so `includes()` would pass on
 * the previous run's output and prove nothing about this one.
 */
async function runGuest(cdp, command, needle, timeoutMs = 20000) {
	const before = occurrences(String(await evalInPage(cdp, ALPINE_GUEST)), needle);
	await evalInPage(cdp, 'window.__ALPINE.type(' + JSON.stringify(command + '\r') + ')');
	const started = Date.now();
	let text = '';
	while (Date.now() - started < timeoutMs) {
		text = String(await evalInPage(cdp, ALPINE_GUEST).catch(() => ''));
		if (occurrences(text, needle) > before) {
			return { ok: true, ms: Date.now() - started, count: occurrences(text, needle), text };
		}
		await sleep(100);
	}
	return { ok: false, ms: Date.now() - started, count: occurrences(text, needle), text };
}

/* Page main-thread script time over a window, from the renderer's own metrics:
 * the number that says whether persistence costs anything while idle. */
async function scriptTimeWindow(cdp, ms) {
	await cdp.send('Performance.enable');
	const read = async () => {
		const r = await cdp.send('Performance.getMetrics');
		return Object.fromEntries((r.metrics || []).map((m) => [m.name, m.value]));
	};
	const a = await read();
	await sleep(ms);
	const b = await read();
	const script = (b.ScriptDuration || 0) - (a.ScriptDuration || 0);
	const wall = (b.Timestamp || 0) - (a.Timestamp || 0);
	return {
		scriptMs: Math.round(script * 1000 * 10) / 10,
		wallMs: Math.round(wall * 1000),
		pct: wall > 0 ? Math.round((script / wall) * 100 * 1000) / 1000 : null,
	};
}

/* ====================================================================== */
/* 4. OPFS tampering: the gate must be able to break the store on purpose   */
/* ====================================================================== */

/*
 * Corrupt `instr.wasm` for one guest path from inside the page.  This runs
 * through OPFS directly (not through a page API) so the gate exercises the same
 * bytes any other origin code could write, and production keeps no write
 * back door for tests.
 */
const TAMPER_EXPR = (guestPath, junk) => `(async () => {
	const root = await navigator.storage.getDirectory();
	const c6os = await root.getDirectoryHandle('c6os');
	const dir = await c6os.getDirectoryHandle('installed');
	const indexFile = await dir.getFileHandle('index.json');
	const index = JSON.parse(await (await indexFile.getFile()).text());
	const entry = Object.values(index.entries).find((e) => e.path === ${JSON.stringify(guestPath)});
	if (!entry) return { ok: false, reason: 'no entry in index.json for ' + ${JSON.stringify(guestPath)} };
	const sub = await dir.getDirectoryHandle(entry.rawSha);
	const handle = await sub.getFileHandle('instr.wasm');
	const writable = await handle.createWritable();
	await writable.write(new Uint8Array([${junk.join(',')}]));
	await writable.close();
	return { ok: true, rawSha: entry.rawSha, instrSha: entry.instrSha };
})()`;

/* Does the entry's directory really hold the file?  Reads OPFS, not the index. */
const FILES_EXPR = (guestPath) => `(async () => {
	const root = await navigator.storage.getDirectory();
	const c6os = await root.getDirectoryHandle('c6os');
	const dir = await c6os.getDirectoryHandle('installed');
	const indexFile = await dir.getFileHandle('index.json');
	const index = JSON.parse(await (await indexFile.getFile()).text());
	const entry = Object.values(index.entries).find((e) => e.path === ${JSON.stringify(guestPath)});
	if (!entry) return { entry: null };
	const sub = await dir.getDirectoryHandle(entry.rawSha);
	const names = [];
	for await (const name of sub.keys()) names.push(name);
	return { entry, names: names.sort() };
})()`;

/* ====================================================================== */
/* 5. the phases                                                           */
/* ====================================================================== */

async function main() {
	fs.rmSync(WORK, { recursive: true, force: true });
	fs.mkdirSync(WORK, { recursive: true });
	if (!SYSROOT) throw new Error('no wasm32-linux sysroot (build tools/wasm-linux first)');

	buildSite();

	/* ---- the two apps, built here so the gate knows their exact bytes ---- */
	const app = compileApp(APP, APP_C);
	log('compiled ' + app.name + '.wasm ' + app.bytes + ' B sha256 ' + sha256(fs.readFileSync(app.out)));
	const ehBytes = assembleWat('install-uninstr', EH_WAT, ['--enable-exception-handling']);
	if (!ehBytes) throw new Error('wasm-as could not assemble the exception-handling fixture');
	const ehApp = {
		name: EH_APP, out: path.join(WORK, 'install-uninstr.wasm'), bytes: ehBytes.length,
	};
	log('assembled ' + EH_APP + '.wasm ' + ehBytes.length + ' B (exception handling: must be refused)');

	const overlay = buildAlpineOverlay([app, ehApp]);
	const server = await startOverlayServer(overlay.dir);
	log('serving ' + server.url + ' (built site + 2 apks; COOP/COEP)');

	const profileDir = path.join(WORK, 'profile');
	fs.mkdirSync(profileDir, { recursive: true });
	const chrome = await launchChromium(profileDir);
	const out = { url: server.url, phases: {}, checks: 0 };
	const appPath = '/usr/bin/' + APP;
	const ehPath = '/usr/bin/' + EH_APP;
	const rawApp = fs.readFileSync(app.out);
	const appSha = sha256(rawApp);
	const rawEh = fs.readFileSync(ehApp.out);
	const ehSha = sha256(rawEh);

	try {
		/* ------------------------------------------------------------------ */
		/* P1: cold install — apk add instruments at unpack and persists       */
		/* ------------------------------------------------------------------ */
		log('=== P1 cold install ===');
		const p1 = await alpineBoot(chrome.cdp, server.url).catch((error) => {
			log('boot 1 failed: ' + error.message);
			log('page console:\n' + chrome.consoleLines.slice(-40).join('\n'));
			log('page errors: ' + chrome.pageErrors.slice(0, 8).join(' | '));
			throw error;
		});
		log('boot 1: prompt in ' + p1.bootMs + ' ms, budget path=' + p1.status.budgetPath +
			', rewrites=' + p1.status.store.rewrites + ', entries=' + p1.status.store.entries);
		ok(p1.status.store.available === true,
			'OPFS is available and the installer booted against a store (available=true)');
		const coldBoot = { rewrites: p1.status.store.rewrites | 0, scans: p1.status.store.scans | 0 };

		/* A stdio-buffered applet writes its output at flush time, not through a
		 * direct write(2) like `apk`/the shell builtins: if that path broke, an
		 * installed app would still "run" and print nothing. */
		const lsProbe = await runGuest(chrome.cdp, 'ls /etc', 'apk');
		ok(lsProbe.ok, 'a stdio-buffered applet (ls) still prints to the terminal (' +
			lsProbe.ms + ' ms)');
		const awkProbe = await runGuest(chrome.cdp, 'awk \'BEGIN{print "AWKPROBE"}\'', 'AWKPROBE');
		ok(awkProbe.ok, 'awk (stdio flush at exit) still prints to the terminal (' +
			awkProbe.ms + ' ms)');
		/* The Worker's counters are per session (a restart zeroes them; the boot's
		 * own rewrite count is reported separately as `coldBoot.rewrites`), so
		 * the install work is measured as a delta INSIDE this session and, more
		 * importantly, per entry: the new entry's status/ms/shas below. */
		const p1pre = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const install = await runGuest(chrome.cdp,
			'apk add --allow-untrusted --repository /repo/wasm ' + APP,
			'OK: ', 90000);
		ok(install.ok, 'apk add ' + APP + ' succeeds (' + install.ms + ' ms)');
		if (!install.ok) log('apk add output tail: ' + JSON.stringify(install.text.slice(-1500)));

		/* The install point is the unpack write, not the first execve: the
		 * entry has to be in the store before the app has ever run. */
		const p1snap = await waitFor(chrome.cdp, ALPINE_STORE, (s) => {
			const e = e2(s, appPath);
			return e && e.status === 'instrumented' && e.instrBytes > 0;
		}, 30000, APP + ' persisted after unpack');
		const e1 = entryOf(p1snap, appPath);
		out.phases.cold = { entry: e1, indexRev: p1snap.rev, indexUpdatedAt: p1snap.updatedAt };
		ok(e1 && e1.rawSha === appSha,
			'the store entry is keyed by the sha256 the GATE computed from the bytes it built (' +
			(e1 && e1.rawSha) + ')');
		ok(e1 && e1.status === 'instrumented' && e1.instrBytes > e1.rawBytes && e1.instrSha !== appSha,
			'unpack-time instrumentation ran: instr ' + (e1 && e1.instrBytes) + ' B > raw ' +
			(e1 && e1.rawBytes) + ' B, different sha, ' + (e1 && e1.loops) + ' loops, ' +
			(e1 && e1.ms) + ' ms');
		ok(e1 && e1.key === appSha + '.' + p1snap.rev + '.' + p1snap.policy,
			'the entry key is <rawSha>.<instrumenter_rev>.<policy> = ' + (e1 && e1.key));
		const p1status = await evalInPage(chrome.cdp, ALPINE_STATUS);
		ok((p1status.store.unpacked | 0) >= 1,
			'the unpack hook counted the install (unpacked=' + p1status.store.unpacked + ')');
		/* Measured here, not at the end of the phase: the next `apk add` is the
		 * deliberately unsupported fixture, which must cost a *refusal* scan. */
		const installRewrites = (p1status.store.rewrites | 0) - (p1pre.store.rewrites | 0);
		const installScans = (p1status.store.scans | 0) - (p1pre.store.scans | 0);
		log('install delta: rewrites +' + installRewrites + ', scans +' + installScans +
			' (session rewrites ' + p1pre.store.rewrites + ' -> ' + p1status.store.rewrites + ')');
		ok(installRewrites === 1 && installScans === 1,
			'installing the app cost exactly one rewrite and one rewriter scan in this ' +
			'session (rewrites +' + installRewrites + ', scans +' + installScans + ')');

		const run1 = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		ok(run1.ok, APP + ' runs from the installed copy (' + run1.ms + ' ms)');
		/* apk writes /lib/apk/db/installed AFTER extracting the payload, so the
		 * owner is picked up on the first use of the app (or the next install)
		 * and posted to the page then. */
		const ownedSnap = await waitFor(chrome.cdp, ALPINE_STORE, (s) => {
			const e = e2(s, appPath);
			return e && e.apk && e.apk.name === APP;
		}, 20000, APP + ' apk owner recorded');
		const ownedEntry = entryOf(ownedSnap, appPath);
		ok(ownedEntry && ownedEntry.apk.name === APP && ownedEntry.apk.version === APK_VER,
			'the entry records its apk owner (' + (ownedEntry && ownedEntry.apk
				? ownedEntry.apk.name + '-' + ownedEntry.apk.version : 'none') + ')');

		/* Insert the unsupported fixture: it must be refused and recorded. */
		const installEh = await runGuest(chrome.cdp,
			'apk add --allow-untrusted --repository /repo/wasm ' + EH_APP, 'OK: ', 90000);
		ok(installEh.ok, 'apk add ' + EH_APP + ' succeeds');
		if (!installEh.ok) {
			log('apk add ' + EH_APP + ' output tail: ' +
				JSON.stringify(installEh.text.slice(-1500)));
		}
		const ehSnap = await waitFor(chrome.cdp, ALPINE_STORE, (s) => {
			const e = e2(s, ehPath);
			return e && e.status === 'unsupported';
		}, 30000, EH_APP + ' recorded as unsupported');
		const ehEntry = entryOf(ehSnap, ehPath);
		ok(ehEntry && ehEntry.rawSha === ehSha && ehEntry.instrBytes === 0,
			'the refused module is stored as raw only (status=unsupported, instrBytes=0, ' +
			'reason=' + JSON.stringify(ehEntry && e2reason(ehEntry)) + ')');
		const eqStatus = await evalInPage(chrome.cdp, ALPINE_STATUS);
		ok((eqStatus.store.refusals | 0) === 1,
			'the rewriter was called exactly once for it (refusals=' + eqStatus.store.refusals + ')');
		const runEh1 = await runGuest(chrome.cdp, EH_APP, 'uninstr: ran on the original bytes');
		ok(runEh1.ok, 'a module the rewriter refuses still runs on its original bytes (' +
			runEh1.ms + ' ms)');

		const hudText = String(await evalInPage(chrome.cdp, ALPINE_STORE_TEXT));
		log('HUD store line: ' + JSON.stringify(hudText));
		ok(/^2 apps/.test(hudText),
			'the HUD counts the two installed apps, not every cached module (' +
			JSON.stringify(hudText) + ')');
		ok(/profile|OPFS|clear site data/i.test(
			await evalInPage(chrome.cdp, '(() => { const el = document.getElementById("kv-store"); ' +
				'return el ? el.title : ""; })()')),
			'the HUD tooltip says the apps live in the browser profile / OPFS and that ' +
			'clearing site data removes them');

		/* Snapshot every stored identity: the reload must not change any of it. */
		await storeIdle(chrome.cdp);
		const before = await storeSnapshot(chrome.cdp);
		const beforeIndex = {
			updatedAt: before.updatedAt,
			rev: before.rev,
			entries: Object.fromEntries((before.entries || []).map((e) => [e.path,
				{ status: e.status, rawSha: e.rawSha, instrSha: e.instrSha, ms: e.ms, rev: e.rev }])),
		};
		const p1end = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('cold session: boot rewrites=' + coldBoot.rewrites +
			' session rewrites=' + p1end.store.rewrites + ' scans=' + p1end.store.scans +
			' unpacked=' + p1end.store.unpacked + ' puts=' + p1end.store.puts +
			' entries=' + (before.entries || []).length);
		out.phases.cold.session = {
			rewrites: p1end.store.rewrites, scans: p1end.store.scans, puts: p1end.store.puts,
			bootRewrites: coldBoot.rewrites, installRewrites, installScans,
		};
		ok((e1 && e1.ms) > 0 && (e1 && e1.status) === 'instrumented',
			'the rewrite cost is recorded on the entry itself (' + (e1 && e1.ms) +
			' ms, status=' + (e1 && e1.status) + '), not just in a session counter');

		/* ------------------------------------------------------------------ */
		/* P2: RELOAD — the app survives and the second launch rewrites NOTHING */
		/* ------------------------------------------------------------------ */
		log('=== P2 reload ===');
		const p2 = await alpineBoot(chrome.cdp, server.url);
		const p2store = await bootStore(chrome.cdp).catch(async (error) => {
			chrome.dumpDiagnostics('boot 2 store report missing');
			try {
				log('status tail: ' + String(await evalInPage(chrome.cdp,
					'JSON.stringify(window.__ALPINE.status()).slice(-1500)')).slice(-1500));
			} catch { /* ignore */ }
			throw error;
		});
		const p2status = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 2: prompt in ' + p2.bootMs + ' ms (store boot ' + p2store.bootMs +
			' ms), entries=' + p2store.entries + ' overlaid=' + p2store.overlaid +
			' rewrites=' + p2store.rewrites + ' scans=' + p2store.scans +
			' passthrough=' + p2store.passthrough + ' hits=' + p2store.hits +
			' puts=' + p2store.puts);
		out.phases.reload = {
			bootMs: p2.bootMs, storeBootMs: p2store.bootMs, overlaid: p2store.overlaid,
			rewrites: p2store.rewrites, scans: p2store.scans, hits: p2store.hits,
			puts: p2store.puts, entries: p2store.entries,
		};
		ok((p2store.overlaid | 0) >= 2, 'boot 2 overlaid ' + p2store.overlaid +
			' verified entries from the store before the shell started');
		ok((p2store.rewrites | 0) === 0,
			'boot 2 performed ZERO rewrites (rewrites=' + p2store.rewrites + ')');
		ok((p2store.scans | 0) === (p2store.passthrough | 0),
			'boot 2 made no rewriter call that emitted bytes: ' + p2store.scans +
			' scan(s), all pass-through (' + p2store.passthrough +
			', the /bin/sh -> busybox alias)');
		ok((p2store.hits | 0) >= 2,
			'boot 2 answered ' + p2store.hits + ' modules from the store (hits)');

		/* The app is installed WITHOUT apk this time. */
		const run2 = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		ok(run2.ok, APP + ' still runs after a reload, with apk add never re-run (' +
			run2.ms + ' ms)');
		const runEh2 = await runGuest(chrome.cdp, EH_APP, 'uninstr: ran on the original bytes');
		ok(runEh2.ok, EH_APP + ' still runs after a reload (' + runEh2.ms + ' ms)');
		/* The overlaid bytes must still be an executable busybox: one applet
		 * exec out of the overlaid memfs file.  Deliberately one, because
		 * executing busybox through a SECOND distinct applet path in the same
		 * host run traps the shell (`RuntimeError: unreachable` in the asyncify
		 * fork/exec path of tools/wasm-linux/linux-host.mjs, reproducible with
		 * the rewriter hook bypassed at exec time and independent of the store;
		 * see docs/wasm-app-interrupt-options.md §11.8).  Checking one applet
		 * proves the overlay wrote runnable bytes without asserting on that
		 * unrelated host bug. */
		const p2ls = await runGuest(chrome.cdp, 'ls /', 'etc');
		ok(p2ls.ok, 'the reloaded image still runs busybox applets: ls / (' +
			p2ls.ms + ' ms)');

		await storeIdle(chrome.cdp);
		const after = await storeSnapshot(chrome.cdp);
		const afterIndex = {
			updatedAt: after.updatedAt,
			entries: Object.fromEntries((after.entries || []).map((e) => [e.path,
				{ status: e.status, rawSha: e.rawSha, instrSha: e.instrSha, ms: e.ms, rev: e.rev }])),
		};
		ok(after.updatedAt === beforeIndex.updatedAt,
			'the reload did not even rewrite index.json (updatedAt unchanged: ' +
			beforeIndex.updatedAt + ')');
		const sameMs = Object.keys(beforeIndex.entries).every((p2path) => {
			const a = beforeIndex.entries[p2path];
			const b = afterIndex.entries[p2path];
			return b && a.ms === b.ms && a.instrSha === b.instrSha && a.rawSha === b.rawSha;
		});
		ok(sameMs, 'every entry kept its recorded sha and rewrite time (ms): the bytes on ' +
			'disk are the ones the install produced, reused as-is');
		const p2end = await evalInPage(chrome.cdp, ALPINE_STATUS);
		out.phases.reload.session = {
			rewrites: p2end.store.rewrites, scans: p2end.store.scans,
			puts: p2end.store.puts, sticky: p2end.store.sticky,
		};
		ok((p2end.store.rewrites | 0) === 0 &&
			(p2end.store.scans | 0) === (p2end.store.passthrough | 0) &&
			(p2end.store.puts | 0) === 0,
			'the whole reloaded session did no rewrite work and no store write ' +
			'(rewrites=' + p2end.store.rewrites + ', scans=' + p2end.store.scans +
			', passthrough=' + p2end.store.passthrough + ', puts=' + p2end.store.puts + ')');

		/* ------------------------------------------------------------------ */
		/* P3: rev bump — invalidate once, then no work again                  */
		/* ------------------------------------------------------------------ */
		log('=== P3 instrumenter rev bump ===');
		const bumpUrl = server.url + '?storeRev=2';
		await alpineBoot(chrome.cdp, bumpUrl);
		const p3store = await bootStore(chrome.cdp);
		const p3status = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 3 (rev 2): invalidated=' + p3store.invalidated.length +
			' rewrites=' + p3store.rewrites + ' scans=' + p3store.scans +
			' overlaid=' + p3store.overlaid);
		out.phases.revBump = {
			invalidated: p3store.invalidated.length, rewrites: p3store.rewrites,
			scans: p3store.scans, overlaid: p3store.overlaid,
		};
		ok(p3store.invalidated.length >= 2,
			'a revision bump invalidated every instrumented entry (' +
			p3store.invalidated.length + ' invalidated, e.g. ' +
			JSON.stringify(p3store.invalidated.slice(0, 2)) + ')');
		ok((p3status.store.unsupported || []).some((u) => u.path === ehPath) ||
			(p3store.unsupported || []).some((u) => u.path === ehPath),
			'the unsupported entry was NOT rewritten by the bump (a refusal is not an ' +
			'invalidation)');
		/* The image modules are rebuilt during boot; the app is not an image
		 * file, so its own invalidated entry is rebuilt on its first execve --
		 * still exactly once, still in this same launch. */
		ok((p3store.rewrites | 0) === p3store.invalidated.length - 1,
			'the ' + (p3store.invalidated.length - 1) + ' invalidated IMAGE modules were each ' +
			'rebuilt once during boot (rewrites=' + p3store.rewrites + ')');
		const runRev = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		ok(runRev.ok, APP + ' runs after the rev bump (' + runRev.ms + ' ms)');
		await storeIdle(chrome.cdp);
		const revAfterRun = await evalInPage(chrome.cdp, ALPINE_STATUS);
		out.phases.revBump.afterRun = {
			rewrites: revAfterRun.store.rewrites, scans: revAfterRun.store.scans,
		};
		ok((revAfterRun.store.rewrites | 0) === p3store.invalidated.length,
			'the invalidated app entry was rebuilt exactly once too, on its first ' +
			'execve (total rewrites=' + revAfterRun.store.rewrites + ' == invalidated=' +
			p3store.invalidated.length + ')');
		const revSnap = await storeSnapshot(chrome.cdp);
		const revEntry = entryOf(revSnap, appPath);
		const revAll = (revSnap.entries || []).filter((e) => e.status === 'instrumented');
		ok(revEntry && revEntry.rev === 2 && revEntry.status === 'instrumented',
			'rebuilt entries carry the new revision (rev=' + (revEntry && revEntry.rev) +
			' in index.json)');
		ok(revAll.length >= 2 && revAll.every((e) => e.rev === 2),
			'every instrumented entry in index.json is at rev 2 (' + revAll.length +
			' entries: ' + revAll.map((e) => e.path).join(', ') + ')');
		await alpineBoot(chrome.cdp, bumpUrl);
		const p3b = await bootStore(chrome.cdp);
		const p3bStatus = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 4 (rev 2 again): rewrites=' + p3b.rewrites + ' scans=' + p3b.scans +
			' overlaid=' + p3b.overlaid);
		out.phases.revBump.repeat = { rewrites: p3b.rewrites, scans: p3b.scans };
		ok((p3b.rewrites | 0) === 0 && (p3b.scans | 0) === (p3b.passthrough | 0),
			'the next launch with the same revision rewrites nothing again (rewrites=' +
			p3b.rewrites + ', scans=' + p3b.scans + ' all pass-through): invalidation is ' +
			'a one-time event');

		/* ------------------------------------------------------------------ */
		/* P4: unsupported is sticky — no rewrite retry per launch             */
		/* ------------------------------------------------------------------ */
		log('=== P4 unsupported is sticky ===');
		const ehBoot = await bootStore(chrome.cdp);
		const ehStatus = await evalInPage(chrome.cdp, ALPINE_STATUS);
		const ehRun = await runGuest(chrome.cdp, EH_APP, 'uninstr: ran on the original bytes');
		/* The refusal is decided inside the synchronous guest run and posted
		 * from there, so give the page a moment to fold the counters in. */
		const ehAfter = await waitFor(chrome.cdp, ALPINE_STATUS,
			(st) => st && st.store && (st.store.sticky | 0) >= 1, 10000,
			'sticky refusal counter');
		log('sticky: refusals=' + ehAfter.store.refusals + ' sticky=' + ehAfter.store.sticky +
			' rewrites=' + ehAfter.store.rewrites);
		out.phases.sticky = {
			refusals: ehAfter.store.refusals, sticky: ehAfter.store.sticky,
			rewrites: ehAfter.store.rewrites, ranMs: ehRun.ms,
		};
		ok((ehBoot.unsupported || []).some((u) => u.path === ehPath),
			'boot reports ' + ehPath + ' as a stored refusal (unsupported)');
		ok(ehRun.ok, 'the refused app still runs after the reload (' + ehRun.ms + ' ms)');
		ok((ehAfter.store.refusals | 0) === 0,
			'the rewriter was NOT retried for it (refusals=' + ehAfter.store.refusals + ')');
		ok((ehAfter.store.sticky | 0) >= 1,
			'the refusal came from the store (sticky=' + ehAfter.store.sticky + ')');
		ok((ehAfter.store.rewrites | 0) === 0,
			'and the sticky refusal cost no rewrite at all (rewrites=' +
			ehAfter.store.rewrites + ')');

		/* ------------------------------------------------------------------ */
		/* P5: integrity — a tampered instr.wasm is rejected, never executed   */
		/* ------------------------------------------------------------------ */
		log('=== P5 tampered instr.wasm ===');
		await storeIdle(chrome.cdp);
		const preTamper = await evalInPage(chrome.cdp, FILES_EXPR(appPath));
		log('before tampering, entry dir holds: ' + JSON.stringify(preTamper.names) +
			' (status=' + (preTamper.entry && preTamper.entry.status) + ', rev=' +
			(preTamper.entry && preTamper.entry.rev) + ')');
		const preTamperSha = preTamper.entry ? preTamper.entry.instrSha : null;
		const tamper = await evalInPage(chrome.cdp, TAMPER_EXPR(appPath, [1, 2, 3, 4, 5, 6, 7, 8]));
		ok(tamper && tamper.ok, 'the gate corrupted ' + appPath + '\'s instr.wasm in OPFS (' +
			JSON.stringify(tamper) + ')');
		await alpineBoot(chrome.cdp, bumpUrl);
		const p5store = await bootStore(chrome.cdp);
		log('boot 5: rejected=' + JSON.stringify(p5store.rejected) +
			' rewrites=' + p5store.rewrites + ' scans=' + p5store.scans);
		out.phases.integrity = { rejected: p5store.rejected, rewrites: p5store.rewrites };
		const rejectedEntry = (p5store.rejected || []).find((r) => r.path === appPath);
		ok(!!rejectedEntry,
			'the tampered entry was rejected at boot (' +
			JSON.stringify(rejectedEntry || p5store.rejected) + ')');
		ok(/instr\.wasm/.test(String(rejectedEntry && rejectedEntry.reason)),
			'with a reason that names the file: ' +
			JSON.stringify(rejectedEntry && rejectedEntry.reason));
		const p5status = await evalInPage(chrome.cdp, ALPINE_STATUS);
		ok((p5store.rewrites | 0) === 0 &&
			(p5store.scans | 0) === (p5store.passthrough | 0),
			'no rewrite was attempted on the corrupt entry in that session (rewrites=' +
			p5store.rewrites + ', scans=' + p5store.scans + ' all pass-through): ' +
			'unverified bytes are never executed and never papered over');
		const run5 = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		ok(run5.ok, 'the app falls back to its raw module and still runs (' + run5.ms + ' ms)');
		const p5after = await evalInPage(chrome.cdp, ALPINE_STATUS);
		ok((p5after.store.sticky | 0) >= 1,
			'the rejected entry was served as a refusal, not re-run through the rewriter ' +
			'(sticky=' + p5after.store.sticky + ')');
		const filesAfterReject = await evalInPage(chrome.cdp, FILES_EXPR(appPath));
		log('after rejection, entry dir holds: ' + JSON.stringify(filesAfterReject.names));
		ok(filesAfterReject.names.includes('raw.wasm') &&
			!filesAfterReject.names.includes('instr.wasm'),
			'the corrupt instr.wasm was dropped and raw.wasm kept (' +
			JSON.stringify(filesAfterReject.names) + ')');
		ok(filesAfterReject.entry && filesAfterReject.entry.status === 'pending',
			'the entry is marked pending so the NEXT launch heals it (status=' +
			(filesAfterReject.entry && filesAfterReject.entry.status) + ')');

		/* The heal: the next launch rewrites it exactly once, on first use. */
		await alpineBoot(chrome.cdp, bumpUrl);
		const p5heal = await bootStore(chrome.cdp);
		const healRun = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		const healed = await waitFor(chrome.cdp, ALPINE_STORE, (snap) => {
			const e = e2(snap, appPath);
			return e && e.status === 'instrumented' && e.instrBytes > 0;
		}, 20000, APP + ' healed in the store');
		const healedEntry = entryOf(healed, appPath);
		const healStatus = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 6 (heal): boot rewrites=' + p5heal.rewrites +
			' after run=' + healStatus.store.rewrites + ' scans=' + healStatus.store.scans +
			' status=' + (healedEntry && healedEntry.status) + ' instrSha=' +
			(healedEntry && healedEntry.instrSha));
		out.phases.integrity.heal = {
			bootRewrites: p5heal.rewrites, rewrites: healStatus.store.rewrites,
			scans: healStatus.store.scans, status: healedEntry && healedEntry.status,
		};
		ok(healRun.ok, 'the app runs after the heal (' + healRun.ms + ' ms)');
		ok((healStatus.store.rewrites | 0) - (p5heal.rewrites | 0) === 1,
			'the heal cost exactly one rewrite (' + p5heal.rewrites + ' -> ' +
			healStatus.store.rewrites + ')');
		ok(healedEntry && healedEntry.status === 'instrumented' &&
			healedEntry.instrSha === preTamperSha,
			'and reproduced the very bytes the tamper replaced (' +
			(healedEntry && healedEntry.instrSha) + ' == ' + preTamperSha +
			') — the rewriter is deterministic, so a heal is not a new identity');

		/* ------------------------------------------------------------------ */
		/* P6: quota degradation — drop instr, keep raw, one rewrite later     */
		/* ------------------------------------------------------------------ */
		log('=== P6 quota degradation ===');
		const pressureUrl = bumpUrl + '&storeMaxBytes=4096';
		await alpineBoot(chrome.cdp, pressureUrl);
		const p6store = await bootStore(chrome.cdp);
		const p6status = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 7 (forced ceiling 4096 B): degraded=' + JSON.stringify(p6store.degraded) +
			' policy=' + JSON.stringify(p6store.quotaPolicy));
		out.phases.quota = {
			degraded: p6store.degraded, quotaPolicy: p6store.quotaPolicy,
			quota: p6store.quota && { usage: p6store.quota.usage, quota: p6store.quota.quota, ratio: p6store.quota.ratio },
		};
		ok(!!p6store.degraded && p6store.degraded.dropped >= 1,
			'under the ceiling the store dropped ' + (p6store.degraded && p6store.degraded.dropped) +
			' instrumented copies (' + JSON.stringify(p6store.degraded && p6store.degraded.reason) + ')');
		ok(p6store.degraded && p6store.degraded.keptRaw === true,
			'raw.wasm was kept for every dropped entry (keptRaw=true): degradation is not ' +
			'an uninstall');
		ok(p6store.quotaPolicy && p6store.quotaPolicy.forced === true &&
			p6store.quotaPolicy.maxBytes === 4096,
			'the quota policy reports the ceiling it measured against (maxBytes=' +
			(p6store.quotaPolicy && p6store.quotaPolicy.maxBytes) + ', forced=' +
			(p6store.quotaPolicy && p6store.quotaPolicy.forced) + ')');
		const p6files = await evalInPage(chrome.cdp, FILES_EXPR(appPath));
		log('after degradation, entry dir holds: ' + JSON.stringify(p6files.names));
		ok(p6files.names.includes('raw.wasm') && !p6files.names.includes('instr.wasm'),
			'the dropped entry really has raw.wasm and no instr.wasm on disk (' +
			JSON.stringify(p6files.names) + ')');
		const run6 = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		ok(run6.ok, 'the app still runs in the degraded session, from the raw bytes (' +
			run6.ms + ' ms)');
		ok(!!p6status.store.degraded, 'the page HUD is told about the degradation ' +
			'(status.store.degraded is set)');

		/* One rewrite next launch, not an uninstall. */
		await alpineBoot(chrome.cdp, bumpUrl);
		const p6heal = await bootStore(chrome.cdp);
		const runHeal = await runGuest(chrome.cdp, APP, 'appinst: installed and running');
		const p6snap = await waitFor(chrome.cdp, ALPINE_STORE, (snap) => {
			const e = e2(snap, appPath);
			return e && e.status === 'instrumented' && e.instrBytes > 0;
		}, 20000, APP + ' back to instrumented after degradation');
		const p6entry = entryOf(p6snap, appPath);
		const p6after = await evalInPage(chrome.cdp, ALPINE_STATUS);
		log('boot 8 (after degradation): boot rewrites=' + p6heal.rewrites +
			' after run=' + p6after.store.rewrites + ' status=' +
			(p6entry && p6entry.status) + ' instr=' + (p6entry && p6entry.instrBytes) + ' B');
		out.phases.quota.heal = {
			bootRewrites: p6heal.rewrites, rewrites: p6after.store.rewrites,
			status: p6entry && p6entry.status,
		};
		ok(runHeal.ok, 'the app runs after the degradation, without an uninstall (' +
			runHeal.ms + ' ms)');
		ok((p6after.store.rewrites | 0) === p6store.degraded.dropped &&
			(p6after.store.scans | 0) === (p6after.store.passthrough | 0) +
				(p6after.store.rewrites | 0),
			'every dropped entry cost exactly one rewrite on the next launch, not an ' +
			'uninstall (' + p6after.store.rewrites + ' rewrites for ' +
			p6store.degraded.dropped + ' dropped entries; boot paid ' +
			p6heal.rewrites + ' of them)');
		ok(p6entry && p6entry.status === 'instrumented' && p6entry.instrBytes > 0,
			'and the app entry is back to a full instrumented copy (' +
			(p6entry && p6entry.status) + ', ' + (p6entry && p6entry.instrBytes) + ' B)');

		/* ------------------------------------------------------------------ */
		/* P7: idle cost — the store does no work outside boot and store-put   */
		/* ------------------------------------------------------------------ */
		log('=== P7 idle cost ===');
		const idle = await scriptTimeWindow(chrome.cdp, 6000);
		log('idle 6 s at a healthy prompt: script ' + idle.scriptMs + ' ms / ' +
			idle.wallMs + ' ms = ' + idle.pct + ' % of the page main thread');
		out.phases.idle = idle;
		ok(idle.pct !== null && idle.pct <= 0.5,
			'at a healthy prompt the page main thread spent ' + idle.pct +
			' % of the wall clock in script (<= 0.5 %): persistence costs nothing while idle');
		await storeIdle(chrome.cdp);
		const idleSnap = await storeSnapshot(chrome.cdp);
		ok(idleSnap.updatedAt === p6snap.updatedAt,
			'and the idle window wrote nothing to the store (index updatedAt unchanged: ' +
			idleSnap.updatedAt + ')');

		if (chrome.pageErrors.length) {
			log('page errors: ' + chrome.pageErrors.slice(0, 5).join(' | '));
		}
		ok(chrome.pageErrors.length === 0,
			'the page logged no uncaught exception (' + chrome.pageErrors.length + ')');
	} finally {
		try { await chrome.close(); } catch { /* ignore */ }
		try { await server.close(); } catch { /* ignore */ }
	}

	out.checks = checks;
	out.failures = failures;
	if (JSON_OUT) {
		fs.writeFileSync(JSON_OUT, JSON.stringify(out, null, 2));
		log('wrote ' + JSON_OUT);
	}
	if (failures.length) {
		log('FAIL: ' + failures.length + ' of ' + checks + ' checks failed');
		for (const f of failures) log('  - ' + f);
		process.exitCode = 1;
		return;
	}
	log('PASS: app install store (' + checks + ' checks)');
}

function e2(snapshot, guestPath) {
	return ((snapshot && snapshot.entries) || []).find((e) => e.path === guestPath) || null;
}

function e2reason(entry) {
	return entry ? (entry.reason || null) : null;
}

main().catch((err) => {
	console.error('[app-install] FATAL: ' + (err && (err.stack || err.message) || err));
	process.exitCode = 1;
});
