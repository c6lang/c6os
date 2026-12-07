#!/usr/bin/env node
/*
 * check-default-image-node.mjs — the published page's DEFAULT image, without a
 * browser.
 *
 * The page used to boot a /1 pair (`image/manifest.json` + `image/image.bin`)
 * and a separate prebuilt guest (`build/busybox-sh-uya.wasm`).  It now boots
 * ONE `c6os-x64-alpine-image/2` container, `image/image.c6img.gz`, built from
 * the `alpine:3.22` docker image's own rootfs by
 * `tools/x64-docker-guest.mjs --firmware`: the container carries the image's
 * own `/bin/busybox` (with `libc.musl-x86_64.so.1` linked into the same wasm
 * module) as its module row, so no guest wasm is downloaded separately.
 *
 * What this suite pins, all from the committed tree (no docker, no network):
 *
 *   1. the container's own facts — format, the docker image reference it was
 *      built from (a REFERENCE, never a /tmp path), the entry count, and the
 *      single module row (`/bin/busybox`, needed libc, module bytes, module
 *      sha256, and the sha256 of the native ELF it was lifted from);
 *   2. that the default boot really works: the exact call worker.js makes —
 *      `ImageFs` + `createRuntime({guestWasm: module, modules, fs, tty})` with
 *      NO upload and NO /1 pair — runs `busybox --list` byte-identically to
 *      the docker image's own busybox, and `busybox echo hello` prints hello
 *      and exits 0;
 *   3. that a bad container is refused with a typed `FirmwareError` code
 *      before anything boots (corrupt magic, truncated payload, empty start
 *      message), and that a `/1` container carries no guest module (the
 *      explicit fallback path);
 *   4. the boot-source priority the page implements via `chooseBootSource()`:
 *      `?firmware=` > a firmware uploaded/cached in this tab > the bundled
 *      container; and for the guest `?guest=` > an uploaded guest > the
 *      container's own module;
 *   5. the deploy wiring: `index.html` names the container, `worker.js` takes
 *      the guest from it (`firmwareGuestModule` / `guestFromFirmware`), and
 *      `tools/wasm-browser/build-x64-alpine.mjs` + `.github/workflows/pages.yml`
 *      require `image/image.c6img.gz` and no longer require `image/image.bin`.
 *
 * Last stdout line on success: "PASS: page default image (/2 container)".
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');            // web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');      // repo root

const load = (abs) => import(pathToFileURL(abs).href);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

let checks = 0;
const failures = [];
function check(label, ok, detail) {
	checks += 1;
	if (ok) {
		console.log('ok   - ' + label + (detail ? '  (' + detail + ')' : ''));
		return true;
	}
	failures.push(label + (detail ? ': ' + detail : ''));
	console.log('FAIL - ' + label + (detail ? ': ' + detail : ''));
	return false;
}
function eq(label, actual, expected) {
	return check(label, JSON.stringify(actual) === JSON.stringify(expected),
		'got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
}

/* ---- 0. the artifact the page config points at ------------------------- */
const CONFIG_PROBE = /firmwareUrl\s*:\s*'([^']+)'/.exec(
	fs.readFileSync(path.join(PAGE, 'index.html'), 'utf8'));
eq('index.html PAGE.firmwareUrl', CONFIG_PROBE && CONFIG_PROBE[1], './image/image.c6img.gz');
const containerRel = CONFIG_PROBE ? CONFIG_PROBE[1].replace(/^\.\//, '') : 'image/image.c6img.gz';
const containerPath = path.join(PAGE, containerRel);
check('the default container is in the page tree', fs.existsSync(containerPath), containerRel);
const gz = fs.readFileSync(containerPath);
check('image/image.c6img.gz is a gzip stream', gz.length > 2 && gz[0] === 0x1f && gz[1] === 0x8b);

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
let raw = null;
try {
	raw = zlib.gunzipSync(gz);
} catch (err) {
	check('image/image.c6img.gz inflates', false, String((err && err.message) || err));
}
check('image/image.c6img.gz inflates', !!raw, raw ? raw.length + ' B' : 'no bytes');
if (!raw) {
	console.log('\nFAIL: page default image (/2 container)');
	process.exit(1);
}

/* ---- 1. container facts ------------------------------------------------ */
const parsed = firmware.parseFirmwareContainerAny(raw);
const manifest = parsed.manifest;
eq('container format', manifest.format, 'c6os-x64-alpine-image/2');
check('container records the docker image reference as its source',
	typeof manifest.source === 'string' && manifest.source.length > 0 &&
	!manifest.source.startsWith('/') && !manifest.source.startsWith('file:'),
	JSON.stringify(manifest.source));
eq('container source is alpine:3.22', manifest.source, 'alpine:3.22');
check('container has a real rootfs table', manifest.entries.length > 400,
	manifest.entries.length + ' entries');
check('the blob is exactly manifest.blobBytes', parsed.blob.length === manifest.blobBytes,
	parsed.blob.length + ' B');
eq('container is /2 (it carries a module table)', Array.isArray(manifest.modules) && manifest.modules.length, 1);
const row = (manifest.modules || [])[0] || {};
eq('module row path', row.path, '/bin/busybox');
eq('module row kind', row.kind, 'image');
eq('module row needed', row.needed, ['libc.musl-x86_64.so.1']);
eq('module row bytes', row.bytes, 33377152);
check('module row elfSha256 is the docker image\'s own busybox',
	row.elfSha256 === '6dcd5f0190e8f4b055c2823b3d97660704b97d70c60cd3d3cf9805922fde1302',
	row.elfSha256);
const guest = firmware.firmwareGuestModule(parsed);
check('firmwareGuestModule() finds the container guest', !!guest, guest ? guest.path : 'none');
if (!guest) {
	console.log('\nFAIL: page default image (/2 container)');
	process.exit(1);
}
eq('container guest bytes', guest.bytes.length, row.bytes);
check('container guest module sha256 matches its row', sha256(guest.bytes) === row.sha256,
	row.sha256);
check('container guest is a wasm module',
	guest.bytes.subarray(0, 4).toString('hex') === '0061736d',
	guest.bytes.subarray(0, 4).toString('hex'));

/* ---- 2. the default boot, exactly as worker.js does it ----------------- */
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));
const s5 = await load(path.join(REPO, 'tools', 'x64lang', 's5-four-commands.mjs'));

class ScriptedTty {
	constructor() { this.chunks = []; this.cols = 100; this.rows = 30; }
	write(bytes) { if (bytes && bytes.length) this.chunks.push(Buffer.from(bytes)); return bytes.length || 0; }
	output() { return Buffer.concat(this.chunks); }
}

async function runDefault(argv) {
	const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
		/* The module store the container carries: this is what execve/dlopen
		 * resolve through, and what makes the image's own busybox the guest. */
		modules: { manifest: parsed.manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		argv,
		envp: s5.ENVP.slice(),
		log: () => {},
	});
	const exitCode = rt.run().exitCode;
	return { exitCode, out: tty.output() };
}

/* `busybox --list` is the reference row: 2,031 B of applet names, byte-for-byte
 * what the docker image's own /bin/busybox prints.  The sha256 below is that
 * reference output (captured with
 * `docker run --rm --entrypoint /bin/busybox alpine:3.22 --list`), so this
 * asserts the guest really is the image's own busybox, not a lookalike. */
const listRun = await runDefault(['/bin/busybox', '--list']);
eq('default boot: busybox --list exit code', listRun.exitCode, 0);
eq('default boot: busybox --list size', listRun.out.length, 2031);
check('default boot: busybox --list is the docker image\'s own output',
	sha256(listRun.out) === '7a85e4b781db3f0f64fedd6f9f2734db856312220d1a5a33f77d560aad7d7073',
	sha256(listRun.out));

const echoRun = await runDefault(['/bin/busybox', 'echo', 'hello']);
eq('default boot: busybox echo hello exit code', echoRun.exitCode, 0);
eq('default boot: busybox echo hello stdout', echoRun.out.toString('utf8'), 'hello\n');

/* ---- 3. a bad container is refused before anything boots --------------- */
function codeOf(fn) {
	try {
		fn();
		return null;
	} catch (err) {
		return (err && err.code) || 'no-code';
	}
}
const badMagic = Uint8Array.from(raw);
badMagic[0] = 0x58; // 'X'
const badMagicCode = codeOf(() => firmware.parseFirmwareContainerAny(badMagic));
check('a container with a corrupt magic is refused with a typed code',
	badMagicCode === 'EBADMAGIC', String(badMagicCode));

const truncated = raw.subarray(0, raw.length - 4096);
const truncatedCode = codeOf(() => firmware.parseFirmwareContainerAny(truncated));
check('a truncated container is refused with a typed code',
	typeof truncatedCode === 'string' && /^E[A-Z]+$/.test(truncatedCode), String(truncatedCode));
check('a truncated container never reaches the module table',
	codeOf(() => firmware.firmwareGuestModule(firmware.parseFirmwareContainerAny(truncated))) !== null);

const emptyStart = codeOf(() => firmware.firmwareStartBytes({}));
eq('an empty start message is refused', emptyStart, 'EBADTYPE');
const gzStart = firmware.firmwareStartBytes({ imageFirmwareBytes: gz });
eq('a .c6img.gz is detected as gzip (must inflate)', gzStart.encoding, 'gzip');
eq('a decompressed container is detected as raw (must not inflate)',
	firmware.firmwareStartBytes({ imageFirmwareBytes: raw, imageFirmwareIsContainer: true }).encoding,
	'raw');

/* A `/1` container: same rootfs, no module table.  The default must be `/2`
 * (a `/1` build would silently fall back to the bundled guest wasm), and the
 * fallback path still parses. */
const v1 = firmware.serializeFirmwareContainer(
	{ ...manifest, format: 'c6os-x64-alpine-image/1', modules: undefined, modulesBytes: undefined },
	parsed.blob);
const v1Parsed = firmware.parseFirmwareContainerAny(v1);
eq('a /1 container still parses', v1Parsed.manifest.format, 'c6os-x64-alpine-image/1');
eq('firmwareGuestModule() returns null for a /1 container (explicit guest fallback)',
	firmware.firmwareGuestModule(v1Parsed), null);

/* ---- 4. boot-source priority ------------------------------------------ */
const lp = await load(path.join(PAGE, 'web', 'load-progress.mjs'));
const DEFAULT_FIRMWARE = {
	url: './image/image.c6img.gz',
	label: 'bundled image/image.c6img.gz (/2 container)',
};
/* The exact call page.js makes for the image (prepareFirmwareOverride +
 * DEFAULT_FIRMWARE): an explicit ?firmware= wins, then the tab's own upload /
 * cached upload, then the bundled container. */
const planQuery = lp.chooseBootSource({
	query: { ok: true, url: './my.c6img.gz' },
	upload: { url: 'blob:tab-upload', label: 'uploaded.c6img.gz' },
	fallback: DEFAULT_FIRMWARE,
	what: 'firmware',
});
eq('?firmware= beats an upload and the default', [planQuery.kind, planQuery.url],
	['query', './my.c6img.gz']);
const planUpload = lp.chooseBootSource({
	query: null,
	upload: { url: 'blob:tab-upload', label: 'uploaded.c6img.gz' },
	fallback: DEFAULT_FIRMWARE,
	what: 'firmware',
});
eq('an upload beats the bundled default', [planUpload.kind, planUpload.url],
	['upload', 'blob:tab-upload']);
const planDefault = lp.chooseBootSource({
	query: null, upload: null, fallback: DEFAULT_FIRMWARE, what: 'firmware',
});
eq('with no override the bundled /2 container is the default',
	[planDefault.kind, planDefault.url, planDefault.label],
	['default', './image/image.c6img.gz', DEFAULT_FIRMWARE.label]);
/* The guest table is the same function: ?guest= > uploaded guest > the
 * container's own module (page.js passes guestFromFirmware for that last case). */
eq('?guest= beats an uploaded guest',
	lp.chooseBootSource({
		query: { ok: true, url: './own.wasm' },
		upload: { url: 'blob:guest', label: 'own.wasm' },
		fallback: { url: './build/busybox-sh-uya.wasm', label: 'bundled' },
		what: 'guest',
	}).kind, 'query');
eq('a rejected ?guest= falls through to the uploaded guest',
	lp.chooseBootSource({
		query: { ok: false, code: 'EBADSCHEME', message: 'nope' },
		upload: { url: 'blob:guest', label: 'own.wasm' },
		fallback: { url: './build/busybox-sh-uya.wasm', label: 'bundled' },
		what: 'guest',
	}).kind, 'upload');
/* The URL parameter is sanitized before it can be fetched. */
const q = lp.parseBootQuery('?firmware=./image/image.c6img.gz&guest=javascript:alert(1)');
eq('?firmware= relative URL is accepted', [q.firmware.ok, q.firmware.url],
	[true, './image/image.c6img.gz']);
eq('a javascript: guest URL is refused', [q.guest.ok, q.guest.code], [false, 'EBADSCHEME']);
/* The loading overlay must not bill the guest as its own download: the module
 * arrived inside the container, so its row says so and never "已接收". */
const carried = lp.formatAssetRow({
	id: 'guest', label: '客户机 (镜像内 /bin/busybox)', url: './image/image.c6img.gz',
	loaded: guest.bytes.length, total: guest.bytes.length, measured: false,
	carried: true, done: true, ms: 0, rate: 0, status: 0,
});
check('the container-guest loader row says it was not downloaded',
	/镜像内自带/.test(carried) && !/已接收/.test(carried), carried);
check('the container-guest loader row still shows the module size',
	carried.includes('31.8 MB'), carried);
const plain = lp.formatAssetRow({
	loaded: 1000, total: 1000, measured: false, done: true, ms: 0, rate: 0,
});
check('a plain unmeasured row keeps its old wording',
	/已接收/.test(plain), plain);

/* ---- 5. the wiring that makes this the DEFAULT ------------------------- */
const pageJs = fs.readFileSync(path.join(PAGE, 'web', 'page.js'), 'utf8');
const workerJs = fs.readFileSync(path.join(PAGE, 'web', 'worker.js'), 'utf8');
const pageHtml = fs.readFileSync(path.join(PAGE, 'index.html'), 'utf8');
const buildJs = fs.readFileSync(path.join(REPO, 'tools', 'wasm-browser', 'build-x64-alpine.mjs'), 'utf8');
const pagesYml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'pages.yml'), 'utf8');

check('page.js sends the default container URL to the Worker',
	/firmwareUrl:\s*defaultImage\s*\?\s*defaultImage\.url\s*:\s*null/.test(pageJs));
check('page.js asks the Worker to take the guest from the container',
	/guestFromFirmware:\s*!guestOverridden/.test(pageJs));
check('worker.js imports the container-guest helper',
	/firmwareGuestModule/.test(workerJs) && /guestFromFirmware/.test(workerJs));
check('worker.js wires the container modules into createRuntime',
	/modules:\s*firmware\s*&&\s*firmware\.modules/.test(workerJs));
check('index.html names the /2 container as the page default',
	/firmwareUrl:\s*'\.\/image\/image\.c6img\.gz'/.test(pageHtml));
check('the deploy staging list ships the container',
	/\['image\/image\.c6img\.gz',\s*'image\/image\.c6img\.gz'\]/.test(buildJs));
check('the deploy staging list no longer ships the /1 image pair',
	!/\['image\/image\.bin'/.test(buildJs) && !/\['image\/manifest\.json'/.test(buildJs));
check('the build REQUIRED list requires the container',
	/'image\/image\.c6img\.gz',\n\]/.test(buildJs));
check('pages.yml requires the container in both gates',
	pagesYml.split('\n').filter((line) => /^\s+image\/image\.c6img\.gz\s*$/.test(line)).length === 2);
check('pages.yml no longer requires image/image.bin',
	!/^\s+image\/image\.bin\s*$/m.test(pagesYml));

/* ---- report ------------------------------------------------------------ */
if (failures.length) {
	console.log('\nFAIL: page default image (/2 container)');
	for (const line of failures) console.log('  - ' + line);
	process.exit(1);
}
console.log('\ncontainer: image/image.c6img.gz ' + gz.length + ' B gz -> ' + raw.length +
	' B, ' + manifest.format + ', ' + manifest.entries.length + ' entries, ' +
	manifest.modules.length + ' module row ' + row.path + ' ' + row.bytes + ' B');
console.log('guest:     /bin/busybox ' + guest.bytes.length + ' B, module sha256 ' +
	row.sha256.slice(0, 16) + '…, ELF sha256 ' + row.elfSha256.slice(0, 16) +
	'… (image ' + manifest.source + ')');
console.log('boot:      busybox --list ' + listRun.out.length + ' B (the docker image\'s own' +
	' output), busybox echo hello -> ' + JSON.stringify(echoRun.out.toString('utf8')));
console.log(checks + ' checks');
console.log('PASS: page default image (/2 container)');