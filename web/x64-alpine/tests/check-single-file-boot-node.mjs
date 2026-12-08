#!/usr/bin/env node
/*
 * check-single-file-boot-node.mjs — the single-file firmware, booted.
 *
 * ONE file (`web/x64-alpine/image/image-uya.c6img.gz`) is the whole page
 * firmware: a `c6os-x64-alpine-image/2` container whose rootfs table comes from
 * the `alpine:3.22-uya` docker image and whose module table has exactly two
 * rows:
 *
 *   /bin/busybox            kind:"image"    -> THE guest (no separate wasm)
 *   /usr/local/bin/uya-agent kind:"program" -> swapped in on execve()
 *
 * Two claims are checked here, both through the same `createRuntime()` the
 * page's Worker calls, with no browser and no network:
 *
 *   1. the busybox four do not regress — `echo hello`, `--list`,
 *      `sh -c 'echo hi'`, `df -h` — and where the docker image can answer the
 *      same command, the answer is byte-identical to it (measured below and
 *      re-measurable with the command in README.md);
 *   2. `uya-agent --version` runs from the shell: the name is found through
 *      PATH, execve() resolves it to the container's `kind:"program"` row, and
 *      the module prints `uya-agent 1.1.0` and exits 0.
 *
 * Everything runs on the committed bytes: no build step, no docker, no
 * recompile.
 *
 * Run:
 *   node web/x64-alpine/tests/check-single-file-boot-node.mjs
 *   node tools/ci/run-node-suites.mjs --only single-file-boot
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const REPO = path.resolve(PAGE, '..', '..');
const load = (file) => import(pathToFileURL(file).href);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));

/* ---- 0. the container, as committed ------------------------------------ */
const CONTAINER_REL = 'image/image-uya.c6img.gz';
const CONTAINER_GZ = path.join(PAGE, CONTAINER_REL);
const GZ_BYTES = 15086722;
const GZ_SHA256 =
	'4aa8dfa02b0082d3a1b0b0771761aa98aa59eaad7f9682c45dd4278c0a7c0f80';
const IMAGE_ROW = '/bin/busybox';
const PROGRAM_ROW = '/usr/local/bin/uya-agent';

let failures = 0;
function check(label, ok, detail) {
	if (ok) {
		console.log('ok   - ' + label);
		return true;
	}
	failures += 1;
	console.log('FAIL - ' + label + (detail ? '  [' + detail + ']' : ''));
	return false;
}
function eq(label, got, want) {
	return check(label, got === want, 'got ' + JSON.stringify(got) + ', want '
		+ JSON.stringify(want));
}

const gz = fs.readFileSync(CONTAINER_GZ);
eq('the container is staged at ' + CONTAINER_REL, gz.length, GZ_BYTES);
eq('and is the byte-identical file the manifest names', sha256(gz), GZ_SHA256);

const raw = gunzipSync(gz);
const parsed = firmware.parseFirmwareContainerAny(raw);
const manifest = parsed.manifest;
const guest = firmware.firmwareGuestModule(parsed);

eq('container format', manifest.format, 'c6os-x64-alpine-image/2');
eq('two module rows, no more', manifest.modules.length, 2);
eq('the guest row is the image row', guest && guest.path, IMAGE_ROW);
eq('the guest row is kind:"image" (so nothing is downloaded for it)',
	manifest.modules[0].kind, 'image');
const programRow = manifest.modules.find((row) => row.kind === 'program');
eq('the program row path', programRow && programRow.path, PROGRAM_ROW);
const programBytes = parsed.modules.get(PROGRAM_ROW);
check('the program bytes are in the container',
	!!programBytes && programBytes.length === programRow.bytes
	&& sha256(programBytes) === programRow.sha256,
	programBytes ? programBytes.length + ' B' : 'missing');
eq('the rootfs table carries /usr/local/bin/uya-agent',
	manifest.entries.some((entry) => entry.path === PROGRAM_ROW), true);

/* ---- 1. boot it, exactly as the Worker does ---------------------------- */

/* The page's Worker hands the guest this PATH (web/worker.js): the agent lives
 * in /usr/local/bin and the user types its bare name. */
const PAGE_ENVP = ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
	'HOME=/root', 'TERM=dumb'];
/* What the adapter defaults to when the Worker passes no envp.  Kept here to
 * prove the Worker's envp is load-bearing, not decoration. */
const ADAPTER_ENVP = ['PATH=/bin:/sbin:/usr/bin:/usr/sbin',
	'HOME=/root', 'TERM=dumb'];

class ScriptedTty {
	constructor() { this.chunks = []; this.cols = 100; this.rows = 30; }
	write(bytes) {
		if (bytes && bytes.length) this.chunks.push(Buffer.from(bytes));
		return bytes ? bytes.length : 0;
	}
	output() { return Buffer.concat(this.chunks); }
}

async function boot(argv, envp = PAGE_ENVP) {
	const fsObj = new vfs.ImageFs(manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load',
			'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		envp: envp.slice(),
		argv,
		log: () => {},
	});
	const result = rt.run();
	return {
		exitCode: result.exitCode,
		out: tty.output(),
		text: tty.output().toString('utf8'),
		stats: typeof rt.stats === 'function' ? rt.stats() : null,
	};
}

/* `uya-agent --version` runs in the shell: ash looks the name up on PATH,
 * execve()s /usr/local/bin/uya-agent, and the adapter swaps in the container's
 * program row.  This is the page's own path -- no absolute path, no wrapper. */
const version = await boot(['/bin/sh', '-c', 'uya-agent --version']);
eq('shell: `uya-agent --version` exits 0', version.exitCode, 0);
check('shell: it prints `uya-agent 1.1.0`',
	/^uya-agent 1\.1\.0$/m.test(version.text), JSON.stringify(version.text));
check('shell: the agent was execve()d as a module from the container',
	!!version.stats && version.stats.execCount >= 1,
	version.stats ? JSON.stringify(version.stats) : 'no stats');

/* The same binary by absolute path, still through execve: proves the row is
 * reachable without PATH, i.e. that the check above passes because of the row
 * and not because of a stray fallback.  (Boot-time argv cannot name a program
 * row directly: the container's image row is what starts, exactly as on the
 * page, where the shell is the first thing that runs.) */
const direct = await boot(['/bin/sh', '-c', PROGRAM_ROW + ' --version']);
eq('execve of ' + PROGRAM_ROW + ' by absolute path exits 0',
	direct.exitCode, 0);
check('it prints the version too',
	/^uya-agent 1\.1\.0$/m.test(direct.text), JSON.stringify(direct.text));

/* Counter-proof, so the two checks above cannot pass by accident: give the
 * guest the adapter's default PATH and the bare name must NOT be found. */
const noPath = await boot(['/bin/sh', '-c', 'uya-agent --version'],
	ADAPTER_ENVP);
check('with the adapter\'s default PATH the bare name is not found',
	noPath.exitCode !== 0 && /not found/i.test(noPath.text),
	'exit ' + noPath.exitCode + ' / ' + JSON.stringify(noPath.text.slice(0, 120)));
const missing = await boot(['/bin/sh', '-c', 'no-such-program-here']);
check('an unknown name still exits non-zero (127) with "not found"',
	missing.exitCode === 127 && /not found/i.test(missing.text),
	'exit ' + missing.exitCode + ' / '
	+ JSON.stringify(missing.text.slice(0, 120)));

/* ---- 2. the busybox four do not regress -------------------------------- */

/* Measured on the image these bytes came from (docker 27.x, 2026-12-08):
 *
 *   docker run --rm --entrypoint /bin/busybox alpine:3.22-uya echo hello
 *   docker run --rm --entrypoint /bin/busybox alpine:3.22-uya --list \
 *       | sha256sum
 *   docker run --rm --entrypoint /bin/busybox alpine:3.22-uya sh -c 'echo hi'
 *   docker run --rm --entrypoint /bin/busybox alpine:3.22-uya df -h
 *   docker run --rm alpine:3.22-uya /usr/local/bin/uya-agent --version
 *
 * The first three are byte-identical below.  `df -h` is identical only in its
 * header line: the guest's /proc has no mount table, so it prints the header
 * and no row (README §5.3.2, the documented exclusion) -- the header itself is
 * the same 67 bytes the docker image prints. */
const dfHeader = 'Filesystem                Size      Used Available Use% '
	+ 'Mounted on\n';
const DF_HEADER_SHA256 =
	'06576d702873952080fec1835fcf4bde2b29e5182d471c6b3377608a6a303c77';
const LIST_BYTES = 2031;
const LIST_SHA256 =
	'7a85e4b781db3f0f64fedd6f9f2734db856312220d1a5a33f77d560aad7d7073';

const echoHello = await boot([IMAGE_ROW, 'echo', 'hello']);
eq('busybox: `echo hello` exits 0', echoHello.exitCode, 0);
eq('busybox: `echo hello` prints "hello\\n" (docker-identical)',
	echoHello.text, 'hello\n');

const list = await boot([IMAGE_ROW, '--list']);
eq('busybox: `--list` exits 0', list.exitCode, 0);
eq('busybox: `--list` is ' + LIST_BYTES + ' B (docker-identical)',
	list.out.length, LIST_BYTES);
eq('busybox: `--list` sha256 (docker-identical)', sha256(list.out),
	LIST_SHA256);

const subShell = await boot([IMAGE_ROW, 'sh', '-c', 'echo hi']);
eq('busybox: `sh -c "echo hi"` exits 0', subShell.exitCode, 0);
eq('busybox: `sh -c "echo hi"` prints "hi\\n" (docker-identical)',
	subShell.text, 'hi\n');

const df = await boot([IMAGE_ROW, 'df', '-h']);
eq('busybox: `df -h` exits 0', df.exitCode, 0);
eq('busybox: `df -h` prints the 67-byte header alone (no mount table)',
	df.out.length, 67);
eq('busybox: `df -h` header sha256 (docker-identical header)',
	sha256(df.out), DF_HEADER_SHA256);
eq('busybox: `df -h` header text', df.text, dfHeader);

/* ---- 3. the wiring that makes those bytes the page's default ----------- */
const [html, buildJs, pagesYml] = [
	fs.readFileSync(path.join(PAGE, 'index.html'), 'utf8'),
	fs.readFileSync(path.join(REPO, 'tools', 'wasm-browser',
		'build-x64-alpine.mjs'), 'utf8'),
	fs.readFileSync(path.join(REPO, '.github', 'workflows', 'pages.yml'),
		'utf8'),
];
check('index.html boots this container by the same relative path',
	html.includes("firmwareUrl: './" + CONTAINER_REL + "'"));
check('the build stages exactly this container',
	buildJs.includes("['" + CONTAINER_REL + "', '" + CONTAINER_REL + "']"));
check('the build pins its gz size + sha256 (a silent re-cut fails the gate)',
	buildJs.includes('gzBytes: ' + GZ_BYTES) && buildJs.includes(GZ_SHA256));
check('pages.yml requires it in both gates',
	pagesYml.split('\n')
		.filter((line) => /^\s+image\/image-uya\.c6img\.gz\s*\\?$/.test(line))
		.length === 2);
const manifestDoc = JSON.parse(
	fs.readFileSync(path.join(PAGE, 'rootfs-version.json'), 'utf8'));
eq('the manifest names it by the same-origin relative URL',
	JSON.stringify(manifestDoc.assets[0].urls),
	JSON.stringify(['./' + CONTAINER_REL]));
eq('the manifest pins the same gz sha256', manifestDoc.assets[0].sha256,
	GZ_SHA256);

/* ---- summary ---------------------------------------------------------- */
console.log('\ncontainer: ' + CONTAINER_REL + ' ' + gz.length + ' B gz -> '
	+ raw.length + ' B, rows: ' + IMAGE_ROW + ' (kind:"image", guest, '
	+ guest.bytes.length + ' B) + ' + PROGRAM_ROW + ' (kind:"program", '
	+ programRow.bytes + ' B)');
console.log('agent:     `uya-agent --version` -> '
	+ JSON.stringify(version.text.trim()) + ' exit ' + version.exitCode
	+ ' (execve resolved through PATH=/usr/local/bin:...)');
console.log('busybox:   echo hello / --list ' + list.out.length + ' B sha '
	+ sha256(list.out).slice(0, 8) + ' / sh -c "echo hi" / df -h '
	+ df.out.length + ' B header, all docker-identical');
if (failures) {
	console.log('\nFAIL: single-file firmware boot (' + failures
		+ ' failing check' + (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('\nPASS: single-file firmware boot (/2 container, uya-agent + '
	+ 'busybox four)');