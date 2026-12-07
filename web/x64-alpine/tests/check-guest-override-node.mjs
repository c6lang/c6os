#!/usr/bin/env node
/*
 * check-guest-override-node.mjs — Node acceptance for D6: let the x64 page
 * boot a guest wasm (and a firmware) that the *user* supplies, instead of only
 * the bundled build/busybox-sh-uya.wasm.  No browser, no network.
 *
 * The page work is in web/page.js (`?guest=` / `?firmware=`, the HUD boxes,
 * drag-drop), and its decision table + validation are the pure functions in
 * web/load-progress.mjs — the one page module that imports without a DOM
 * (`chooseBootSource`, `validateGuestWasm`, `parseBootQuery`,
 * `sanitizeBootUrl`, the name warnings).  This file proves, in order:
 *
 *   1. the decision table: `?guest=` beats an upload, an upload beats the
 *      bundled default, and a *rejected* `?guest=` (bad scheme, empty value)
 *      falls through to the default with a readable reason instead of
 *      blocking the boot;
 *   2. the validation gate: the bundled guest passes (magic + version +
 *      WebAssembly.validate), and an HTML/gzip/short/version-2/corrupt-body
 *      file is refused with a stable code — the "fall back with a clear
 *      message" half of the requirement;
 *   3. THE OVERRIDE REALLY BOOTS: a copy of the bundled guest under another
 *      path, byte-different (a wasm custom section is appended, so the bytes
 *      carry the marker `c6os.override` and a different sha256), is selected
 *      through the same relative-URL resolution the page does
 *      (`new URL(value, document.baseURI)`), fetched as that file, validated,
 *      and booted through the real adapter + the real image: `busybox --list`
 *      exits 0.  Since the booted bytes hash to the override's sha256 and not
 *      the bundled one's, "the override won" is a fact, not a path string;
 *   4. after that refusal the *bundled* guest still boots — a bad file leaves
 *      the default usable;
 *   5. the firmware override handoff: a `.c6img.gz` fetched through
 *      `?firmware=` is inflated and parsed exactly like the page does, and a
 *      `/2` container's `/lib/c6os/*.c6wasm` rows resolve through the existing
 *      module store (`parseFirmwareContainerAny` -> `createModuleStore` ->
 *      `resolveInstalledModule`) — the same store worker.js builds from
 *      `createRuntime({ modules })`.  No second loader is introduced.
 *
 * What this cannot prove from Node (stated, not faked):
 *   - the page's DOM wiring (the HUD file inputs, drag-drop, the `#guest-source`
 *     line) — that needs a real browser (web/x64-alpine/tests/check-*.mjs);
 *   - that a browser Worker can `fetch()` the `blob:` URL the page creates for
 *     the validated bytes.  blob: URLs are same-origin by construction, and
 *     the Worker's fetch path is the unchanged `fetch(guestUrl)` one, but only
 *     a browser can execute it (see README "Boot your own guest").
 *
 * Usage:
 *   node web/x64-alpine/tests/check-guest-override-node.mjs [--dist DIR]
 * Env:
 *   C6OS_LOG_DIR  log directory (default build/x64-alpine-tests)
 *
 * Success ends with exactly:
 * PASS: ?guest= override booted (not the bundled guest) and an invalid wasm fell back to the default
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let BASE = path.join(REPO, 'web', 'x64-alpine');
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') BASE = path.resolve(args[++i]);
	else throw new Error('unknown argument: ' + args[i]);
}
const MODULES = path.join(BASE, 'web');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const GUEST = path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const IMAGE_MANIFEST = path.join(BASE, 'image', 'manifest.json');
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');

for (const [name, file] of Object.entries({
	modules: MODULES, c6os: C6OS, guest: GUEST, imageManifest: IMAGE_MANIFEST,
})) {
	if (!fs.existsSync(file)) {
		throw new Error('missing asset (' + name + '): ' + file +
			'\nrun: node tools/wasm-browser/build-x64-alpine.mjs --quiet');
	}
}

const bootSource = await import(pathToFileURL(path.join(MODULES, 'load-progress.mjs')).href);
const {
	BOOT_SOURCE_KIND,
	chooseBootSource,
	firmwareNameWarning,
	guestWasmNameWarning,
	parseBootQuery,
	sanitizeBootUrl,
	validateGuestWasm,
} = bootSource;
const { createRuntime, createModuleStore, resolveInstalledModule } =
	await import(pathToFileURL(path.join(MODULES, 'adapter.mjs')).href);
const { ImageFs } = await import(pathToFileURL(path.join(MODULES, 'vfs.mjs')).href);
const { SabTty } = await import(pathToFileURL(path.join(MODULES, 'tty-host.mjs')).href);
const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
	await import(pathToFileURL(path.join(MODULES, 'tty-layout.mjs')).href);
const { parseFirmwareContainerAny, serializeFirmwareContainerV2, FIRMWARE_FORMAT_V2 } =
	await import(pathToFileURL(path.join(MODULES, 'image-firmware.mjs')).href);

/* ------------------------------------------------------------------------- */
/* Tiny assertion helpers: collect every failure, then fail once at the end.  */
const failures = [];
const logLines = [];
function check(label, ok, detail) {
	logLines.push((ok ? 'ok   ' : 'FAIL ') + label + (detail ? ' — ' + detail : ''));
	if (!ok) failures.push(label + (detail ? ': ' + detail : ''));
}
function eq(label, got, want) {
	const a = JSON.stringify(got);
	const b = JSON.stringify(want);
	check(label, a === b, a === b ? '' : 'got ' + a + ' want ' + b);
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const readImage = () => {
	const manifest = JSON.parse(fs.readFileSync(IMAGE_MANIFEST, 'utf8'));
	const blob = fs.readFileSync(path.join(BASE, 'image', manifest.blob || 'image.bin'));
	return { manifest, blob };
};

/* Boot one guest through the exact adapter/ImageFs/SabTty stack the Worker
 * uses, and return its output. */
const c6osWasm = fs.readFileSync(C6OS);
const image = readImage();
async function bootGuest(guestBytes, argv) {
	/* Fresh ImageFs per run: fd table and tmpfs are per-process state. */
	const fsImage = new ImageFs(image.manifest, image.blob);
	const sab = createTtySab();
	const tty = new SabTty(sab, { log: () => {} });
	const rt = await createRuntime({
		c6osWasm,
		guestWasm: guestBytes,
		image: { manifest: image.manifest, blob: image.blob, fs: fsImage },
		fs: fsImage,
		tty,
		argv,
		log: () => {},
	});
	const result = rt.run();
	return { rc: result.exitCode, out: drainOutput(sab), traps: rt.stats().traps || [] };
}

function drainOutput(sab) {
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const head = Atomics.load(ctrl, I.OUT_HEAD);
	const tail = Atomics.load(ctrl, I.OUT_TAIL);
	let pos = tail;
	let remaining = head - tail;
	let out = '';
	while (remaining > 0) {
		const chunk = Math.min(remaining, TTY_LAYOUT.outputCap);
		const start = pos & TTY_LAYOUT.outputMask;
		const first = Math.min(chunk, TTY_LAYOUT.outputCap - start);
		const bytes = Buffer.concat([
			Buffer.from(views.output.subarray(start, start + first)),
			chunk > first ? Buffer.from(views.output.subarray(start, start + chunk - first)) : Buffer.alloc(0),
		]);
		out += new TextDecoder('utf-8').decode(bytes);
		pos += chunk;
		remaining -= chunk;
	}
	Atomics.store(ctrl, I.OUT_TAIL, head);
	return out.replace(/\r\n/g, '\n');
}

/* ------------------------------------------------------------------------- */
/* wasm fixture helpers: append a custom section, which every wasm toolchain
 * is required to ignore, so the module still runs while its bytes (and its
 * sha256) differ from the bundled file. */
function uleb(value) {
	const out = [];
	let n = value >>> 0;
	for (;;) {
		const byte = n & 0x7f;
		n >>>= 7;
		if (n === 0) { out.push(byte); return Buffer.from(out); }
		out.push(byte | 0x80);
	}
}

function customSection(name, payload) {
	const nameBytes = Buffer.from(name, 'utf8');
	const body = Buffer.concat([uleb(nameBytes.length), nameBytes, Buffer.from(payload)]);
	return Buffer.concat([Buffer.from([0x00]), uleb(body.length), body]);
}

function wasmWithMarker(marker) {
	return customSection('c6os.override', Buffer.from(marker, 'utf8'));
}

/* A minimal but *valid* wasm module (empty type/function tables) plus a custom
 * section, used as the `/lib/c6os/*.c6wasm` payload of the /2 firmware. */
function tinyModuleWithMarker(marker) {
	const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	return Buffer.concat([header, customSection('c6os.module', Buffer.from(marker, 'utf8'))]);
}

/* ======================================================================== */
/* 1. The decision table and the validation gate (pure, microseconds).       */
/* ======================================================================== */

/* sanitizeBootUrl: what a URL parameter may be. */
eq('relative path accepted', sanitizeBootUrl('./build/busybox-sh-uya.wasm'),
	{ ok: true, url: './build/busybox-sh-uya.wasm' });
eq('absolute https accepted', sanitizeBootUrl('https://example.test/g.wasm'),
	{ ok: true, url: 'https://example.test/g.wasm' });
eq('protocol-relative accepted', sanitizeBootUrl('//example.test/g.wasm'),
	{ ok: true, url: '//example.test/g.wasm' });
for (const [value, code] of [
	['javascript:alert(1)', 'EBADSCHEME'],
	['data:application/wasm;base64,AGFzbQ==', 'EBADSCHEME'],
	['file:///tmp/g.wasm', 'EBADSCHEME'],
	['', 'EBADURL'],
	['   ', 'EBADURL'],
	['./a b.wasm', 'EBADURL'],
]) {
	const got = sanitizeBootUrl(value);
	check('rejected ' + JSON.stringify(value) + ' with ' + code,
		got.ok === false && got.code === code, JSON.stringify(got));
}
check('null rejected', sanitizeBootUrl(null).code === 'EEMPTYURL');

/* parseBootQuery: only the two documented parameters, absent means null. */
const parsedOk = parseBootQuery('?guest=./dyn.wasm&firmware=fw.c6img.gz&debug=1');
eq('?guest= parsed', parsedOk.guest.url, './dyn.wasm');
eq('?firmware= parsed', parsedOk.firmware.url, 'fw.c6img.gz');
eq('unrelated parameters ignored', parseBootQuery('?debug=1&noprogress=1'),
	{ guest: null, firmware: null });
const parsedBad = parseBootQuery('?guest=javascript:1');
eq('?guest= scheme rejected', parsedBad.guest.code, 'EBADSCHEME');
eq('?firmware= absent stays null', parsedBad.firmware, null);
check('URLSearchParams input accepted',
	parseBootQuery(new URLSearchParams('guest=g.wasm')).guest.url === 'g.wasm');

/* chooseBootSource: the priority order, including "reject, then fall back". */
const DEFAULT_URL = pathToFileURL(GUEST).href;
const fallback = { url: DEFAULT_URL, label: 'bundled busybox-sh-uya.wasm' };
eq('?guest= wins over an upload',
	chooseBootSource({ query: parsedOk.guest, upload: { url: 'blob:x', label: 'u.wasm' }, fallback }).kind,
	BOOT_SOURCE_KIND.QUERY);
eq('upload wins over the default',
	chooseBootSource({ query: null, upload: { url: 'blob:x', label: 'u.wasm' }, fallback }).kind,
	BOOT_SOURCE_KIND.UPLOAD);
eq('nothing -> bundled default',
	chooseBootSource({ query: null, upload: null, fallback }).kind,
	BOOT_SOURCE_KIND.DEFAULT);
const rejectedQuery = chooseBootSource({ query: parsedBad.guest, upload: null, fallback });
eq('rejected ?guest= falls through to the default', rejectedQuery.kind, BOOT_SOURCE_KIND.DEFAULT);
eq('the default is still the bundled guest', rejectedQuery.url, DEFAULT_URL);
eq('the rejection code survives for the HUD', rejectedQuery.error.code, 'EBADSCHEME');
check('the rejection message is human readable',
	/only http\(s\) or a relative URL/.test(rejectedQuery.error.message),
	rejectedQuery.error.message);
eq('a rejected ?guest= still lets an upload run',
	chooseBootSource({ query: parsedBad.guest, upload: { url: 'blob:x', label: 'u.wasm' }, fallback }).kind,
	BOOT_SOURCE_KIND.UPLOAD);

/* validateGuestWasm: the gate the page runs before it touches the guest. */
const bundledGuest = fs.readFileSync(GUEST);
const bundledSha = sha256(bundledGuest);
const bundledCheck = validateGuestWasm(bundledGuest);
check('the bundled guest validates (magic + version + WebAssembly.validate)',
	bundledCheck.ok === true && bundledCheck.validated === true, JSON.stringify(bundledCheck));
for (const [label, bytes, code] of [
	['empty', Buffer.alloc(0), 'EEMPTY'],
	['two bytes', Buffer.from([0x00, 0x61]), 'ETOOSHORT'],
	['an HTML 404 page', Buffer.from('<!DOCTYPE html><h1>404</h1>', 'utf8'), 'EBADMAGIC'],
	['a gzip file', gzipSync(Buffer.from('not wasm', 'utf8')).subarray(0, 64), 'EBADMAGIC'],
	['a wasm version 2 module', Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]), 'EBADVERSION'],
	['the header plus a corrupt body',
		Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
			Buffer.from([0xff, 0xff, 0xff, 0xff, 0x01, 0x02])]), 'EINVALID'],
]) {
	const got = validateGuestWasm(bytes);
	check('refused ' + label + ' with ' + code, got.ok === false && got.code === code, JSON.stringify(got));
}
check('a magic failure names what was expected',
	/bad magic|not a wasm module/.test(validateGuestWasm(Buffer.from('not-a-wasm-module', 'utf8')).message),
	validateGuestWasm(Buffer.from('not-a-wasm-module', 'utf8')).message);

/* Name checks are advisory: the bytes decide, the name only warns. */
eq('.wasm name accepted', guestWasmNameWarning('https://h/g.wasm?v=1'), null);
check('.bin guest name warns', /not \*\.wasm/.test(String(guestWasmNameWarning('/tmp/g.bin'))),
	String(guestWasmNameWarning('/tmp/g.bin')));
eq('.c6img.gz name accepted', firmwareNameWarning('busybox-dyn.c6img.gz'), null);
eq('a bare .c6img name accepted', firmwareNameWarning('dyn.c6img'), null);
check('a .bin firmware name warns', /does not end in \.c6img/.test(String(firmwareNameWarning('fw.bin'))),
	String(firmwareNameWarning('fw.bin')));

/* ======================================================================== */
/* 2. The override wins: a different file, selected by the page's own rule,   */
/*    resolved by the page's own URL resolution, and really booted.          */
/* ======================================================================== */
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-guest-override-'));
try {
	/* The page base: a directory with an index.html, so `document.baseURI`
	 * semantics (relative values resolve against the page) are the real ones. */
	await fsp.writeFile(path.join(tmp, 'index.html'), '<!DOCTYPE html><title>fixture</title>');
	const pageUrl = pathToFileURL(path.join(tmp, 'index.html'));
	const overrideDir = path.join(tmp, 'guest-override');
	await fsp.mkdir(overrideDir, { recursive: true });
	const OVERRIDE_MARKER = 'c6os.override:this-file-is-not-the-bundled-guest';
	const overrideBytes = Buffer.concat([bundledGuest, wasmWithMarker(OVERRIDE_MARKER)]);
	const overrideSha = sha256(overrideBytes);
	check('the override fixture really differs from the bundled guest',
		overrideSha !== bundledSha, overrideSha + ' vs ' + bundledSha);
	const overrideName = 'my-guest.wasm';
	const overridePath = path.join(overrideDir, overrideName);
	await fsp.writeFile(overridePath, overrideBytes);

	/* The page: parse the query, choose the source, resolve the URL against
	 * document.baseURI -- these three lines are web/page.js'
	 * prepareGuestSource() with the fetch replaced by a file read. */
	const query = parseBootQuery('?guest=' + encodeURIComponent('./guest-override/' + overrideName));
	const plan = chooseBootSource({ query: query.guest, upload: null, fallback, what: 'guest' });
	eq('the page selects the ?guest= override', plan.kind, BOOT_SOURCE_KIND.QUERY);
	eq('the selected value is what the URL parameter said', plan.url, './guest-override/' + overrideName);
	check('the plan is not the bundled default URL', plan.url !== DEFAULT_URL, plan.url);
	const resolved = new URL(plan.url, pageUrl);
	eq('resolved against the page base, the override is the file on disk',
		path.normalize(fileURLToPath(resolved)), path.normalize(overridePath));

	/* The Worker's half: `fetchAsset('guest', guestUrl)` reads exactly that
	 * URL.  Reading the resolved file here is the same bytes a fetch returns. */
	const fetched = await fsp.readFile(fileURLToPath(resolved));
	eq('the fetched bytes are the override fixture', sha256(fetched), overrideSha);
	check('the fetched bytes are NOT the bundled guest', sha256(fetched) !== bundledSha);
	const validateOverride = validateGuestWasm(fetched);
	check('the override passes the same validation the page runs',
		validateOverride.ok === true, JSON.stringify(validateOverride));

	const list = await bootGuest(fetched, ['busybox', '--list']);
	const applets = list.out.split('\n').map((line) => line.trim()).filter(Boolean);
	check('the override guest boots and `busybox --list` exits 0', list.rc === 0, 'rc=' + list.rc);
	check('the override guest still has the full applet surface', applets.length >= 40,
		applets.length + ' applets');
	for (const name of ['ps', 'top', 'wget', 'ifconfig', 'ping']) {
		check('the booted override lists ' + name, applets.includes(name));
	}
	check('the booted override traps nothing', list.traps.length === 0, list.traps.join('|'));
	/* The proof that these are the override's bytes and not the bundled file:
	 * the custom section marker is in the module the runtime compiled. */
	check('the booted module carries the override-only custom section',
		Buffer.from(fetched).includes(Buffer.from('c6os.override', 'utf8')));
	check('the bundled guest does not carry it',
		!bundledGuest.includes(Buffer.from('c6os.override', 'utf8')));

	/* ==================================================================== */
	/* 3. An invalid override falls back with a clear message, and the       */
	/*    bundled guest is still usable afterwards.                          */
	/* ==================================================================== */
	const badPath = path.join(overrideDir, 'broken.wasm');
	const badBytes = Buffer.from('this is not a wasm module, it is a text file', 'utf8');
	await fsp.writeFile(badPath, badBytes);
	const badQuery = parseBootQuery('?guest=./guest-override/broken.wasm');
	const badPlan = chooseBootSource({ query: badQuery.guest, upload: null, fallback });
	eq('a well-formed URL with bad bytes still selects the override path',
		badPlan.kind, BOOT_SOURCE_KIND.QUERY);
	const badResolved = fileURLToPath(new URL(badPlan.url, pageUrl));
	const badFetched = await fsp.readFile(badResolved);
	const badCheck = validateGuestWasm(badFetched);
	check('the invalid override is refused before anything boots',
		badCheck.ok === false && badCheck.code === 'EBADMAGIC', JSON.stringify(badCheck));
	check('the refusal message says why', /not a wasm module/.test(badCheck.message), badCheck.message);
	/* page.js prepareGuestSource()/useDefault(): the active source stays the
	 * bundled one, the rejection is kept for the HUD. */
	const active = badCheck.ok
		? badPlan
		: chooseBootSource({ query: null, upload: null, fallback });
	eq('after the refusal the page boots the bundled default', active.kind, BOOT_SOURCE_KIND.DEFAULT);
	eq('... at the bundled URL', active.url, DEFAULT_URL);
	const fallbackBoot = await bootGuest(fs.readFileSync(GUEST), ['busybox', '--list']);
	check('the bundled guest is still usable after a rejected override',
		fallbackBoot.rc === 0 && fallbackBoot.out.split('\n').length > 40, 'rc=' + fallbackBoot.rc);

	/* ==================================================================== */
	/* 4. The firmware override: `?firmware=<name>.c6img.gz` -> inflate ->   */
	/*    parse -> the existing module store resolves /lib/c6os/*.c6wasm.    */
	/* ==================================================================== */
	const MODULE_PATH = '/lib/c6os/libc.c6wasm';
	const moduleBytes = tinyModuleWithMarker('c6os.module:libc');
	const v2Manifest = {
		...JSON.parse(fs.readFileSync(IMAGE_MANIFEST, 'utf8')),
		format: FIRMWARE_FORMAT_V2,
		modules: [{
			path: MODULE_PATH,
			kind: 'dso',
			soname: 'libc.c6wasm',
			needed: [],
			module: MODULE_PATH,
			sha256: sha256(moduleBytes),
			elfSha256: sha256(moduleBytes),
			offset: 0,
			bytes: moduleBytes.byteLength,
			exports: [],
		}],
		modulesBytes: moduleBytes.byteLength,
	};
	const container = serializeFirmwareContainerV2(v2Manifest, image.blob, moduleBytes);
	const fwName = 'busybox-dyn.c6img.gz';
	const fwPath = path.join(overrideDir, fwName);
	await fsp.writeFile(fwPath, gzipSync(container));

	/* The page: `?firmware=` -> fetch -> inflate (`DecompressionStream`, the
	 * same API the page uses; zlib is the fallback when Node lacks it). */
	eq('a .c6img.gz firmware name is accepted', firmwareNameWarning(fwName), null);
	const fwQuery = parseBootQuery('?firmware=./guest-override/' + fwName);
	const fwPlan = chooseBootSource({ query: fwQuery.firmware, upload: null, what: 'firmware',
		fallback: { url: pathToFileURL(IMAGE_MANIFEST).href, label: 'image/manifest.json' } });
	eq('the page selects the ?firmware= override', fwPlan.kind, BOOT_SOURCE_KIND.QUERY);
	const fwBytes = await fsp.readFile(fileURLToPath(new URL(fwPlan.url, pageUrl)));
	const gzMagic = fwBytes[0] === 0x1f && fwBytes[1] === 0x8b;
	check('the firmware is a gzip file (what .c6img.gz means)', gzMagic);
	let inflated;
	if (typeof DecompressionStream === 'function') {
		inflated = Buffer.from(await new Response(
			new Blob([fwBytes]).stream().pipeThrough(new DecompressionStream('gzip')),
		).arrayBuffer());
	} else {
		inflated = gunzipSync(fwBytes);
	}
	check('the inflated container is byte-identical to what was gzipped',
		inflated.equals(container));
	/* The Worker parses the container the page hands it (loadUploadedFirmware),
	 * then builds the store from `firmware.modules` (createRuntime -> moduleStore). */
	const parsedFw = parseFirmwareContainerAny(inflated);
	eq('the /2 container parses', parsedFw.manifest.format, FIRMWARE_FORMAT_V2);
	eq('the module table survives the page -> Worker handoff',
		[...parsedFw.modules.keys()], [MODULE_PATH]);
	const store = createModuleStore({ manifest: parsedFw.manifest, modules: parsedFw.modules });
	const hit = resolveInstalledModule(store, MODULE_PATH);
	check('resolveInstalledModule reaches /lib/c6os/*.c6wasm through the existing store',
		hit && hit.bytes && Buffer.from(hit.bytes).equals(moduleBytes),
		hit && hit.entry ? JSON.stringify(hit.entry.path) : 'no entry');
	const bySoname = resolveInstalledModule(store, 'libc.c6wasm');
	check('a soname lookup resolves to the same module', bySoname.entry.path === MODULE_PATH);
	const missing = (() => {
		try { resolveInstalledModule(store, '/lib/c6os/nope.c6wasm'); return null; } catch (err) { return err; }
	})();
	check('a missing module is a typed, readable error (never a silent ENOENT)',
		!!missing && missing.name === 'ModuleStoreError' && /installed module:/.test(missing.message),
		missing ? missing.message : 'no error thrown');
} finally {
	await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}

/* ------------------------------------------------------------------------- */
if (failures.length) {
	fs.mkdirSync(LOG_DIR, { recursive: true });
	fs.writeFileSync(path.join(LOG_DIR, 'check-guest-override-node.log'),
		logLines.join('\n') + '\nFAIL: ' + failures.join('; ') + '\n');
	throw new Error(failures.join('; '));
}
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.writeFileSync(path.join(LOG_DIR, 'check-guest-override-node.log'),
	logLines.join('\n') + '\n' +
	'PASS: ?guest= override booted (not the bundled guest) and an invalid wasm fell back to the default\n');
for (const line of logLines) console.log(line);
console.log('PASS: ?guest= override booted (not the bundled guest) and an invalid wasm fell back to the default');