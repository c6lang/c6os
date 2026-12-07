#!/usr/bin/env node
/*
 * check-image-upload-node.mjs — Node acceptance for the page's manual firmware
 * upload path (`.c6img.gz` -> page -> Worker -> c6os VFS -> guest).
 *
 * What it proves, with no browser and no docker:
 *   1. `tools/x64-docker-image.mjs --rootfs <tiny>` really produces the
 *      container the HUD accepts: gzip around `C6XIMG1\n` + manifest + blob.
 *   2. The Worker-side upload path (gzip sniff -> DecompressionStream ->
 *      parseFirmwareContainer -> ImageFs) boots the SAME lifted Alpine guest
 *      from that image, and the guest shell sees the uploaded `/UPLOADED`
 *      marker (`ls /` lists it, `cat /UPLOADED` prints its content).  The
 *      harness reports `image.source === 'upload'`, exactly what worker.js
 *      puts in its `meta` message.
 *   3. A truncated or garbage firmware is rejected with a clear FirmwareError
 *      (stable `code`), and a corrupt gzip stream fails to inflate, so the page
 *      can refuse the file while the old guest keeps running.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-image-upload-node.mjs [--dist DIR]
 * Env:
 *   C6OS_UPLOAD_LOG_DIR  log directory (default build/x64-alpine-tests)
 *
 * Success ends with exactly:
 * PASS: node firmware upload boots the guest from /UPLOADED
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
	buildTinyFirmware,
	buildTinyFirmwareV2,
	FIXTURE_MODULE_BYTES,
	FIXTURE_MODULE_PATH,
	FIXTURE_MODULE_SONAME,
	UPLOAD_MARKER,
} from './image-upload-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let BASE = path.join(REPO, 'web', 'x64-alpine');
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') BASE = path.resolve(args[++i]);
	else throw new Error('unknown argument: ' + args[i]);
}
/* web/worker.js imports the modules from its own directory; the tests load the
 * source tree by default and the staged dist/web tree with --dist. */
const MODULES = path.join(BASE, 'web');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const GUEST = path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const LOG_DIR = process.env.C6OS_UPLOAD_LOG_DIR ||
	path.join(REPO, 'build', 'x64-alpine-tests');
const TIMEOUT_MS = Number(process.env.C6OS_UPLOAD_TIMEOUT_MS || 120000);

for (const [name, file] of Object.entries({ modules: MODULES, c6os: C6OS, guest: GUEST })) {
	if (!fs.existsSync(file)) throw new Error('missing asset (' + name + '): ' + file);
}

const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
	await import(pathToFileURL(path.join(MODULES, 'tty-layout.mjs')).href);
const { FirmwareError } = await import(
	pathToFileURL(path.join(MODULES, 'image-firmware.mjs')).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];
function check(condition, message) {
	if (!condition) failures.push(message);
	return !!condition;
}

/* ------------------------------------------------------------------------- */
/* 1. Pack the fixture with the real CLI, then verify the container shape.    */
/* ------------------------------------------------------------------------- */
const fixture = await buildTinyFirmware();
try {
	const container = gunzipSync(fixture.bytes);
	const magic = String.fromCharCode(...container.subarray(0, 8));
	console.log('firmware=' + fixture.path);
	console.log('fileBytes=' + fixture.bytes.length + ' containerBytes=' + container.length);
	console.log('summary=' + JSON.stringify(fixture.summary && {
		entries: fixture.summary.entries,
		blobBytes: fixture.summary.blobBytes,
		format: fixture.summary.format,
	}));
	check(fixture.bytes[0] === 0x1f && fixture.bytes[1] === 0x8b,
		'packed file does not start with the gzip magic');
	check(magic === 'C6XIMG1\n', 'inflated file does not carry the C6XIMG1\\n magic: ' +
		JSON.stringify(magic));
	check(fixture.summary && fixture.summary.entries >= 4,
		'packer summary does not report the tiny rootfs entries: ' +
		JSON.stringify(fixture.summary));

	/* --------------------------------------------------------------------- */
	/* 2. Boot the adapter/worker harness from the uploaded file.            */
	/* --------------------------------------------------------------------- */
	const { parseFirmwareContainer } = await import(
		pathToFileURL(path.join(MODULES, 'image-firmware.mjs')).href);
	const parsed = parseFirmwareContainer(container);
	const paths = parsed.manifest.entries.map((e) => e.path);
	console.log('manifest.entries=' + JSON.stringify(paths));
	check(paths.includes('/UPLOADED'), 'parsed manifest lacks /UPLOADED');
	check(paths.includes('/tmp'), 'parsed manifest lacks /tmp');

	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const decoder = new TextDecoder('utf-8');
	let transcript = '';
	let draining = true;
	function drainOutput() {
		if (!draining) return;
		for (;;) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			const avail = head - tail;
			if (avail <= 0) return;
			const n = Math.min(avail, TTY_LAYOUT.outputCap);
			const bytes = new Uint8Array(n);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			bytes.set(views.output.subarray(start, start + first), 0);
			if (n > first) bytes.set(views.output.subarray(0, n - first), first);
			Atomics.store(ctrl, I.OUT_TAIL, tail + n);
			Atomics.notify(ctrl, I.OUT_TAIL);
			transcript += decoder.decode(bytes, { stream: true });
		}
	}
	function push(text) {
		const bytes = new TextEncoder().encode(text);
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) { drainOutput(); continue; }
			const n = Math.min(free, bytes.length - off);
			views.input.set(bytes.subarray(off, off + n), head & TTY_LAYOUT.inputMask);
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		return bytes.length;
	}
	async function waitForText(marker, timeoutMs, label, from = 0) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			drainOutput();
			if (transcript.indexOf(marker, from) >= 0) return true;
			await sleep(25);
		}
		throw new Error('timeout waiting for ' + (label || marker) +
			' (tail=' + JSON.stringify(transcript.slice(-800)) + ')');
	}

	const worker = new Worker(new URL('./smoke-image-upload-worker.mjs', import.meta.url), {
		workerData: {
			sab,
			firmwarePath: fixture.path,
			c6osPath: C6OS,
			guestPath: GUEST,
			modulesDir: MODULES,
		},
	});
	let reply = null;
	let ready = null;
	worker.on('message', (m) => {
		if (m.type === 'ready') ready = m;
		reply = m;
	});
	worker.on('error', (err) => {
		reply = { type: 'error', error: String((err && err.stack) || err) };
	});
	worker.on('exit', (code) => {
		if (!reply) reply = { type: 'error', error: 'worker exited ' + code };
	});

	const timer = setInterval(drainOutput, 5);
	try {
		const deadline = Date.now() + TIMEOUT_MS;
		while (!ready && Date.now() < deadline) { drainOutput(); await sleep(25); }
		if (!ready) throw new Error('worker never became ready: ' + JSON.stringify(reply));
		console.log('ready=' + JSON.stringify(ready));
		check(ready.encoding === 'gzip', 'worker did not inflate gzip: ' + ready.encoding);
		check(ready.image && ready.image.source === 'upload',
			'worker reported image.source=' + JSON.stringify(ready.image && ready.image.source) +
				" (expected 'upload')");
		check(ready.image && ready.image.entries >= 4,
			'worker reported entries=' + (ready.image && ready.image.entries));
		check(ready.image && ready.image.blobBytes > 0,
			'worker reported blobBytes=' + (ready.image && ready.image.blobBytes));

		await waitForText('# ', 60000, 'uploaded guest shell prompt');
		console.log('uploaded guest shell prompt visible');
		const lsStart = transcript.length;
		push('ls /\r');
		await waitForText('UPLOADED', 15000, 'ls / UPLOADED', lsStart);
		console.log('ls / -> UPLOADED');
		check(/tmp/.test(transcript.slice(lsStart)), 'ls / did not list the uploaded /tmp');
		const catStart = transcript.length;
		push('cat /UPLOADED\r');
		await waitForText(UPLOAD_MARKER.trim(), 15000, 'cat /UPLOADED marker', catStart);
		console.log('cat /UPLOADED -> ' + JSON.stringify(UPLOAD_MARKER.trim()));
		check(!transcript.slice(catStart).includes('No such file'),
			'cat /UPLOADED reported a missing file');

		push('exit\r');
		const exitDeadline = Date.now() + 30000;
		while (Date.now() < exitDeadline) {
			drainOutput();
			if (reply && (reply.type === 'exit' || reply.type === 'error')) break;
			await sleep(50);
		}
		if (reply && reply.type === 'exit') {
			console.log('exit rc=' + reply.rc);
			check(reply.rc === 0, 'worker rc=' + reply.rc);
		} else {
			failures.push('no exit result: ' + JSON.stringify(reply));
		}
		const stats = reply && reply.type === 'exit' ? reply.stats : null;
		if (stats) {
			console.log('stats=' + JSON.stringify({
				guestCalls: stats.guestCalls,
				kernelCalls: stats.kernelCalls,
				traps: stats.traps,
			}));
			check(!(stats.traps && stats.traps.length),
				'adapter traps: ' + (stats.traps || []).join(' | '));
		}
	} finally {
		clearInterval(timer);
		draining = false;
		try { await worker.terminate(); } catch { /* ignore */ }
	}

	/* --------------------------------------------------------------------- */
	/* 2b. The same upload packed as `c6os-x64-alpine-image/2`: the rootfs   */
	/*     view must be identical and the `modules[]` table must reach the   */
	/*     adapter's module store (by path and by SONAME, plus the typed     */
	/*     error a miss returns).  This is the container a dynamic image     */
	/*     (modules installed) ships as.                                     */
	/* --------------------------------------------------------------------- */
	const fixtureV2 = await buildTinyFirmwareV2({ modulesDir: MODULES });
	try {
		const v2Container = new Uint8Array(gunzipSync(fixtureV2.bytes));
		console.log('v2 firmware=' + fixtureV2.path +
			' fileBytes=' + fixtureV2.bytes.length +
			' containerBytes=' + v2Container.length);
		const { parseFirmwareContainerV2 } = await import(
			pathToFileURL(path.join(MODULES, 'image-firmware.mjs')).href);
		const v2 = parseFirmwareContainerV2(v2Container);
		/* The `/1` half of the same filesystem: the fixture's own `/1` pack,
		 * not the independently packed fixture above (two packer runs differ
		 * in mtime), so "identical entries" compares like with like. */
		const v1Of = parseFirmwareContainer(fixtureV2.v1Container);
		console.log('v2 format=' + v2.manifest.format +
			' entries=' + v2.manifest.entries.length +
			' modules=' + v2.manifest.modules.length +
			' modulesBytes=' + v2.meta.modulesBytes);
		check(v2.manifest.format === 'c6os-x64-alpine-image/2',
			'/2 fixture has format ' + JSON.stringify(v2.manifest.format));
		/* Byte-for-byte the /1 view: same entries document, same payload. */
		check(JSON.stringify(v2.manifest.entries) === JSON.stringify(v1Of.manifest.entries),
			'the /2 entries differ from the /1 entries');
		check(v2.blob.byteLength === v1Of.blob.byteLength &&
			Buffer.compare(Buffer.from(v2.blob), Buffer.from(v1Of.blob)) === 0,
			'the /2 rootfs blob differs from the /1 blob');
		check(v2.manifest.entries.length === fixture.summary.entries,
			'/2 view lost entries: ' + v2.manifest.entries.length);

		/* Boot the same worker mirror against the /2 file.  The tiny rootfs is
		 * unchanged, so the guest shell must come up exactly as it did for /1. */
		draining = true;
		const worker2 = new Worker(new URL('./smoke-image-upload-worker.mjs', import.meta.url), {
			workerData: {
				sab,
				firmwarePath: fixtureV2.path,
				c6osPath: C6OS,
				guestPath: GUEST,
				modulesDir: MODULES,
			},
		});
		let reply2 = null;
		let ready2 = null;
		worker2.on('message', (m) => {
			if (m.type === 'ready') ready2 = m;
			reply2 = m;
		});
		worker2.on('error', (err) => {
			reply2 = { type: 'error', error: String((err && err.stack) || err) };
		});
		const readyDeadline = Date.now() + TIMEOUT_MS;
		while (!ready2 && Date.now() < readyDeadline) { drainOutput(); await sleep(25); }
		check(!!ready2, 'the /2 worker never became ready: ' + JSON.stringify(reply2));
		if (ready2) {
			console.log('v2 ready=' + JSON.stringify({
				format: ready2.image && ready2.image.format,
				entries: ready2.image && ready2.image.entries,
				blobBytes: ready2.image && ready2.image.blobBytes,
				moduleStoreEntries: ready2.moduleStoreEntries,
				modules: ready2.modules,
			}));
			check(ready2.image && ready2.image.format === 'c6os-x64-alpine-image/2',
				'/2 worker reported format ' + JSON.stringify(ready2.image && ready2.image.format));
			check(ready2.image && ready2.image.entries === parsed.manifest.entries.length,
				'/2 worker reported ' + (ready2.image && ready2.image.entries) +
					' entries, /1 had ' + parsed.manifest.entries.length);
			check(ready2.image && ready2.image.blobBytes === parsed.blob.byteLength,
				'/2 worker reported blobBytes=' + (ready2.image && ready2.image.blobBytes));
			check(ready2.moduleStoreEntries === v2.manifest.modules.length,
				'adapter module store has ' + ready2.moduleStoreEntries + ' rows, firmware has ' +
					v2.manifest.modules.length);
			const rows = Array.isArray(ready2.modules) ? ready2.modules : [];
			const byPath = rows.find((r) => r.key === FIXTURE_MODULE_PATH);
			const bySoname = rows.find((r) => r.key === FIXTURE_MODULE_SONAME);
			const missing = rows.find((r) => r.key === '/lib/not-installed.so.9');
			console.log('v2 module lookup by path=' + JSON.stringify(byPath));
			console.log('v2 module lookup by soname=' + JSON.stringify(bySoname));
			console.log('v2 module lookup miss=' + JSON.stringify(missing));
			check(byPath && byPath.bytes === FIXTURE_MODULE_BYTES.length &&
				byPath.path === FIXTURE_MODULE_PATH,
				'the /2 module did not resolve by path: ' + JSON.stringify(byPath));
			check(bySoname && bySoname.bytes === FIXTURE_MODULE_BYTES.length &&
				bySoname.path === FIXTURE_MODULE_PATH,
				'the /2 module did not resolve by SONAME: ' + JSON.stringify(bySoname));
			check(missing && missing.error === 'ENOTFOUND' && missing.name === 'ModuleStoreError',
				'a missing /2 module did not produce the typed error: ' + JSON.stringify(missing));
			/* The uploaded guest shell sees the same tree as the /1 upload. */
			await waitForText('# ', 60000, '/2 uploaded guest shell prompt', transcript.length);
			push('exit\r');
		}
		const exitDeadline2 = Date.now() + 30000;
		while (Date.now() < exitDeadline2) {
			drainOutput();
			if (reply2 && (reply2.type === 'exit' || reply2.type === 'error')) break;
			await sleep(50);
		}
		check(reply2 && reply2.type === 'exit' && reply2.rc === 0,
			'the /2 guest did not exit 0: ' + JSON.stringify(reply2));
		check(!(reply2 && reply2.type === 'error'), 'the /2 worker failed: ' +
			JSON.stringify(reply2 && reply2.error));
		await worker2.terminate().catch(() => {});
	} finally {
		await fixtureV2.cleanup();
	}

	/* --------------------------------------------------------------------- */
	/* 3. Truncated / garbage firmware is rejected with a clear error.       */
	/* --------------------------------------------------------------------- */
	const rejections = [];
	function expectFirmwareError(label, fn, wantCodes) {
		try {
			fn();
			rejections.push({ label, ok: false, error: 'no error thrown' });
		} catch (err) {
			const isFirmware = err instanceof FirmwareError || err.name === 'FirmwareError';
			rejections.push({
				label,
				ok: isFirmware && typeof err.code === 'string' &&
					String(err.message).startsWith('firmware:') &&
					(!wantCodes || wantCodes.includes(err.code)),
				code: err.code,
				name: err.name,
				message: String(err.message).slice(0, 200),
			});
		}
	}
	expectFirmwareError('garbage bytes', () =>
		parseFirmwareContainer(new TextEncoder().encode('plain text, not a firmware image')),
	['EBADMAGIC']);
	expectFirmwareError('truncated container', () =>
		parseFirmwareContainer(container.subarray(0, container.length - 8)),
	['ETRUNCATED', 'EBADBLOBLEN', 'ELENGTH']);
	expectFirmwareError('empty file', () => parseFirmwareContainer(new Uint8Array(0)),
		['ETRUNCATED']);
	/* The gzip layer is what the Worker inflates first: a gzip magic followed
	 * by garbage must fail to inflate instead of yielding a half container. */
	let gzipRejected = false;
	try {
		const bad = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
			0x00, 0x03, 0xde, 0xad, 0xbe, 0xef]);
		const stream = new Blob([bad]).stream().pipeThrough(new DecompressionStream('gzip'));
		await new Response(stream).arrayBuffer();
	} catch {
		gzipRejected = true;
	}
	for (const r of rejections) {
		console.log('reject ' + r.label + ' -> ' + JSON.stringify({
			ok: r.ok, code: r.code, message: r.message, error: r.error,
		}));
		check(r.ok, 'rejection of ' + r.label + ' was not a clear FirmwareError: ' +
			JSON.stringify(r));
	}
	console.log('corrupt gzip inflation rejected=' + gzipRejected);
	check(gzipRejected, 'corrupt gzip bytes were not rejected by DecompressionStream');

	await fs.promises.mkdir(LOG_DIR, { recursive: true });
	const plain = transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
	await fs.promises.writeFile(path.join(LOG_DIR, 'check-image-upload-node.log'), [
		'firmware=' + fixture.path,
		'fileBytes=' + fixture.bytes.length,
		'containerBytes=' + container.length,
		'manifest.entries=' + JSON.stringify(paths),
		'ready=' + JSON.stringify(ready),
		'rejections=' + JSON.stringify(rejections, null, 2),
		'corruptGzipRejected=' + gzipRejected,
		'--- stripped transcript ---',
		plain.slice(-8000),
		failures.length ? 'FAIL: ' + failures.join('; ')
			: 'PASS: node firmware upload boots the guest from /UPLOADED',
	].join('\n') + '\n');
	if (failures.length) throw new Error(failures.join('; '));
	console.log('PASS: node firmware upload boots the guest from /UPLOADED');
} catch (err) {
	console.error('FAIL: ' + ((err && err.stack) || err));
	process.exitCode = 1;
} finally {
	await fixture.cleanup();
}
