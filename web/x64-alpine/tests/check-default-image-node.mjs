#!/usr/bin/env node
/*
 * check-default-image-node.mjs — the published page's DEFAULT image, without a
 * browser.
 *
 * The page used to boot a /1 pair (`image/manifest.json` + `image/image.bin`)
 * and a separate prebuilt guest (`build/busybox-sh-uya.wasm`).  It now boots
 * ONE `c6os-x64-alpine-image/2` container, `image/image-uya.c6img.gz`: the
 * `alpine:3.22` docker image's own rootfs (plus one COPYed file), carrying the
 * image's own `/bin/busybox` (with `libc.musl-x86_64.so.1` linked into the same
 * wasm module) as its `kind:"image"` row, so no guest wasm is downloaded
 * separately, and the prebuilt `uya-agent` as its `kind:"program"` row at
 * /usr/local/bin/uya-agent, which is what the shell's `execve()` swaps in.
 * The rootfs-only `image/image.c6img.gz` is the build input this container
 * reuses its busybox row from; it is no longer what the page boots.
 *
 * What this suite pins, all from the committed tree (no docker, no network):
 *
 *   1. the container's own facts — format, the docker image reference it was
 *      built from (a REFERENCE, never a /tmp path), the entry count, and the
 *      single module row (`/bin/busybox`, needed libc, module bytes, module
 *      sha256, and the sha256 of the native ELF it was lifted from);
 *   1b. that the firmware carries the Wayland clients INSTEAD of asking for
 *      them at runtime: a `kind:"program"` row for `/usr/bin/wl-demo` (the
 *      direct lift of the static `gcc -static -Os` build of
 *      tests/linux/wl_demo.c, module 9,189,719 B, empty DSO closure) and one
 *      for `/usr/bin/wl-input-demo` (tests/linux/wl_input_demo.c, module
 *      9,198,069 B, empty DSO closure), each over a 0-byte 0755 rootfs file
 *      row.  The page's `?wlDemo=` / `?wlInputDemo=` installs stay overrides;
 *      the DEFAULT — no parameter at all — is these bytes;  and a row for
 *      `/usr/bin/git` (module 115,207,267 B), so a guest shell can init a repo,
 *      commit and read the log with nothing downloaded at runtime;
 *   2. that the default boot really works: the exact call worker.js makes —
 *      `ImageFs` + `createRuntime({guestWasm: module, modules, fs, tty})` with
 *      NO upload and NO /1 pair — runs `busybox --list` byte-identically to
 *      the docker image's own busybox, and `busybox echo hello` prints hello
 *      and exits 0;
 *   2b. that the default boot's *interactive* shell has a terminal: booted the
 *      way worker.js boots it (no argv, `consolePty: true`, the page's SAB
 *      tty), the first command prints no `sh: can't access tty; job control
 *      turned off`, `echo JC=$-` reports monitor mode (`JC=smi`; the pristine
 *      boot answered `JC=si`), `ps` lists the shell and itself, and pid 1's
 *      0/1/2 really are the slave of a pty pair that is the shell's
 *      controlling terminal (the pair's own state, not a log line).  What
 *      `ps` still cannot show — TIME is 0:00 because /proc has no CPU
 *      accounting — is pinned as a named exclusion;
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
 *      stage `image/image-uya.c6img.gz` (one container) and ban
 *      `image/image.bin`, `image/image.c6img.gz` and
 *      `image/image-agent.c6img.gz`.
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
eq('index.html PAGE.firmwareUrl', CONFIG_PROBE && CONFIG_PROBE[1],
	'./image/image-uya.c6img.gz');
const containerRel = CONFIG_PROBE
	? CONFIG_PROBE[1].replace(/^\.\//, '') : 'image/image-uya.c6img.gz';
const containerPath = path.join(PAGE, containerRel);
check('the default container is in the page tree', fs.existsSync(containerPath), containerRel);
const gz = fs.readFileSync(containerPath);
check('the single container is a gzip stream',
	gz.length > 2 && gz[0] === 0x1f && gz[1] === 0x8b);

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
let raw = null;
try {
	raw = zlib.gunzipSync(gz);
} catch (err) {
	check('the single container inflates', false,
		String((err && err.message) || err));
}
check('the single container inflates', !!raw,
	raw ? raw.length + ' B' : 'no bytes');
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
check('container source names the alpine:3.22-uya image',
	manifest.source.startsWith('alpine:3.22-uya'),
	JSON.stringify(manifest.source));
eq('container rootfs entry count (736 rows: the docker tree, the installed'
	+ ' /usr/bin/wl-demo and /usr/bin/wl-input-demo, and the git tree — 208 more'
	+ ' rows for /usr/bin/git, /usr/libexec/git-core and /usr/share/git-core)',
	manifest.entries.length, 736);
check('the blob is exactly manifest.blobBytes', parsed.blob.length === manifest.blobBytes,
	parsed.blob.length + ' B');
eq('container is /2 with one image row + one row per promoted executable',
	Array.isArray(manifest.modules) && manifest.modules.length, 10);
const row = (manifest.modules || [])[0] || {};
const agentRow = (manifest.modules || [])[1] || {};
const AGENT_WASM_SHA256 =
	'67d1e9b558fd61c1263da35616c44e7d8a0493f4b5f246c05ce1824fa92464a6';
const AGENT_ELF_SHA256 =
	'bbff24cf1211ec702e4fbe3a4a326cdf85dc8d0c03483fbe08d0f16e85fe8f4e';
eq('module row path', row.path, '/bin/busybox');
eq('module row kind', row.kind, 'image');
eq('module row needed', row.needed, ['libc.musl-x86_64.so.1']);
eq('module row bytes', row.bytes, 33377673);
check('module row elfSha256 is the docker image\'s own busybox',
	row.elfSha256 === '6dcd5f0190e8f4b055c2823b3d97660704b97d70c60cd3d3cf9805922fde1302',
	row.elfSha256);

/* The `kind:"program"` row: the agent the shell can execve.  Its bytes are the
 * lifted wasm and its elfSha256 is the native file the docker image carries at
 * /usr/local/bin/uya-agent (web/x64-alpine/README.md §"Build the single-file
 * container"), so a re-lift that changed either shows up here. */
eq('program row path', agentRow.path, '/usr/local/bin/uya-agent');
eq('program row kind', agentRow.kind, 'program');
eq('program row bytes', agentRow.bytes, 100203406);
eq('program row argv (lifted with --argv uya-agent,--version)', agentRow.argv,
	['uya-agent', '--version']);
/* The two 64-hex digests below cannot be wrapped; they are content pins. */
check('program row sha256 is the lifted wasm digest',
	agentRow.sha256 === AGENT_WASM_SHA256, agentRow.sha256);
check('program row elfSha256 is the image\'s own uya-agent',
	agentRow.elfSha256 === AGENT_ELF_SHA256, agentRow.elfSha256);
const agentBytes = parsed.modules.get(agentRow.path);
check('the program row bytes are in the container',
	!!agentBytes && agentBytes.length === agentRow.bytes &&
	sha256(agentBytes) === agentRow.sha256,
	agentBytes ? agentBytes.length + ' B' : 'missing');

/* THE WAYLAND DEMO CLIENT, IN THE FIRMWARE.  This is the guard for "the page
 * needs no ?wlDemo= to open a window": web/x64-alpine/image/build-uya-image.mjs
 * puts /usr/bin/wl-demo in PROGRAMS and installs the static build of
 * tests/linux/wl_demo.c with --program-elf, so the container itself carries
 * the row a shell's execve() swaps in.  A rebuild that drops the flag, drops
 * the PROGRAMS entry, or ships the ELF as a rootfs file with no row (present
 * but NOT runnable) fails HERE, in the suite the CI already runs.  The numbers
 * are measured, from `node web/x64-alpine/image/build-uya-image.mjs --help`'s
 * own recipe: gcc -static -Os (no -s!) -> 745,704 B ELF -> x64lang direct
 * lift -> 9,189,719 B module. */
const WL_PATH = '/usr/bin/wl-demo';
const WL_MODULE_SHA256 =
	'd748398b3b17b04664a8dc57e955396e493d8d4a892a717b645daca87ea0dfd2';
const WL_ELF_SHA256 =
	'bf80bce0c9c1488d2d185034b4caf7176cb4928ef6f8f7a570e344d62f96003f';
const wlRow = (manifest.modules || []).find((m) => m.path === WL_PATH);
check('the firmware carries a ' + WL_PATH + ' module row', !!wlRow,
	wlRow ? wlRow.kind : 'none of ' + manifest.modules.length + ' rows');
eq('wl-demo row kind is "program" (execve swaps it in)', wlRow && wlRow.kind,
	'program');
eq('wl-demo row table index is 7 (PROGRAMS order, after the agent)', manifest.modules
	.findIndex((m) => m.path === WL_PATH), 7);
eq('wl-demo row bytes are the lifted module', wlRow && wlRow.bytes, 9189719);
check('wl-demo row sha256 is the lifted module digest',
	wlRow && wlRow.sha256 === WL_MODULE_SHA256, wlRow && wlRow.sha256);
check('wl-demo row elfSha256 is the static build of tests/linux/wl_demo.c',
	wlRow && wlRow.elfSha256 === WL_ELF_SHA256, wlRow && wlRow.elfSha256);
eq('wl-demo row argv is the fallback name the shell replaces',
	wlRow && JSON.stringify(wlRow.argv), JSON.stringify(['wl-demo']));
/* A static ELF has no PT_INTERP and no DT_NEEDED: the closure is EMPTY, so
 * the program is its own artifact (build-uya-image.mjs logs `libs [none]`). */
eq('wl-demo row declares no soname', wlRow && wlRow.soname, null);
eq('wl-demo row declares no DSOs (a static ELF)',
	wlRow && Array.isArray(wlRow.needed) && wlRow.needed.length, 0);
const wlBytes = wlRow ? parsed.modules.get(WL_PATH) : null;
check('the wl-demo module bytes are in the container and match the row',
	!!wlBytes && wlBytes.length === wlRow.bytes
	&& sha256(wlBytes) === wlRow.sha256,
	wlBytes ? wlBytes.length + ' B' : 'missing');
check('the wl-demo module is a wasm module',
	!!wlBytes && wlBytes.subarray(0, 4).toString('hex') === '0061736d',
	wlBytes ? wlBytes.subarray(0, 4).toString('hex') : 'no bytes');
/* The ELF ships ONCE: the rootfs keeps a 0-byte, executable file row so
 * `ls`/`stat`/access(2) resolve the path, and only the module can run it. */
const wlEntry = manifest.entries.find((e) => e.path === WL_PATH);
check('the rootfs has a ' + WL_PATH + ' file row (the path must resolve)',
	!!wlEntry && wlEntry.kind === 'file',
	wlEntry ? wlEntry.kind : 'no entry');
eq('wl-demo rootfs row is 0 bytes (no second copy of the ELF)',
	wlEntry && wlEntry.size, 0);
check('wl-demo rootfs row keeps the exec bit (mode 0755)',
	!!wlEntry && (wlEntry.mode & 0o7777) === 0o755,
	wlEntry ? '0' + (wlEntry.mode & 0o7777).toString(8) : 'no entry');

/* THE INTERACTIVE CLIENT, IN THE FIRMWARE, for the same reason: the page must
 * run `wl-input-demo --socket=/run/user/0/wayland-0 --width=160 --height=160`
 * with NO query parameter.  Same shape as the wl-demo guard above — a
 * kind:"program" row with an empty closure over a 0-byte 0755 rootfs file row —
 * and the same measured numbers: gcc -static -Os (no -s!) -> 746,104 B ELF ->
 * x64lang direct lift -> 9,198,069 B module.  A rebuild that drops the PROGRAMS
 * entry, drops `--program-elf /usr/bin/wl-input-demo=...`, or ships the ELF as a
 * rootfs file with no row (present but NOT runnable) fails HERE. */
const WLI_PATH = '/usr/bin/wl-input-demo';
const WLI_MODULE_SHA256 =
	'786fffaf09791d7b2e0a59183aa6d4bc275874b2dfe7863f93dccc72f3b86f36';
const WLI_ELF_SHA256 =
	'4a9e2bcb63f2a1bd0f1427bdba0a89f912cf9a168b47ba4be94964186b6e0023';
const wliRow = (manifest.modules || []).find((m) => m.path === WLI_PATH);
check('the firmware carries a ' + WLI_PATH + ' module row', !!wliRow,
	wliRow ? wliRow.kind : 'none of ' + manifest.modules.length + ' rows');
eq('wl-input-demo row kind is "program" (execve swaps it in)',
	wliRow && wliRow.kind, 'program');
eq('wl-input-demo row table index is 8 (the last row)', manifest.modules
	.findIndex((m) => m.path === WLI_PATH), 8);
eq('wl-input-demo row bytes are the lifted module', wliRow && wliRow.bytes,
	9198069);
check('wl-input-demo row sha256 is the lifted module digest',
	wliRow && wliRow.sha256 === WLI_MODULE_SHA256, wliRow && wliRow.sha256);
check('wl-input-demo row elfSha256 is the static build of'
	+ ' tests/linux/wl_input_demo.c', wliRow && wliRow.elfSha256 === WLI_ELF_SHA256,
	wliRow && wliRow.elfSha256);
eq('wl-input-demo row argv is the fallback name the shell replaces',
	wliRow && JSON.stringify(wliRow.argv), JSON.stringify(['wl-input-demo']));
eq('wl-input-demo row declares no soname', wliRow && wliRow.soname, null);
eq('wl-input-demo row declares no DSOs (a static ELF)',
	wliRow && Array.isArray(wliRow.needed) && wliRow.needed.length, 0);
const wliBytes = wliRow ? parsed.modules.get(WLI_PATH) : null;
check('the wl-input-demo module bytes are in the container and match the row',
	!!wliBytes && wliBytes.length === wliRow.bytes
	&& sha256(wliBytes) === wliRow.sha256,
	wliBytes ? wliBytes.length + ' B' : 'missing');
check('the wl-input-demo module is a wasm module',
	!!wliBytes && wliBytes.subarray(0, 4).toString('hex') === '0061736d',
	wliBytes ? wliBytes.subarray(0, 4).toString('hex') : 'no bytes');
const wliEntry = manifest.entries.find((e) => e.path === WLI_PATH);
check('the rootfs has a ' + WLI_PATH + ' file row (the path must resolve)',
	!!wliEntry && wliEntry.kind === 'file',
	wliEntry ? wliEntry.kind : 'no entry');
eq('wl-input-demo rootfs row is 0 bytes (no second copy of the ELF)',
	wliEntry && wliEntry.size, 0);
check('wl-input-demo rootfs row keeps the exec bit (mode 0755)',
	!!wliEntry && (wliEntry.mode & 0o7777) === 0o755,
	wliEntry ? '0' + (wliEntry.mode & 0o7777).toString(8) : 'no entry');
/* GIT, IN THE FIRMWARE.  A shell in the guest has to be able to run `git` with
 * nothing downloaded at runtime, so build-uya-image.mjs carries /usr/bin/git in
 * PROGRAMS (argv ["git"], libs 'auto') and installs a SOURCE build of git
 * 2.49.1 (NO_CURL/NO_OPENSSL/NO_EXPAT/NO_GETTEXT/NO_TCLTK/NO_PERL/NO_PYTHON/
 * NO_REGEX, `strip --strip-all` because the lifter refuses an unsized `_start`)
 * with --program-elf: 4,097,368 B ELF -> x64lang direct lift with the musl +
 * libz closure folded in -> 115,207,267 B module, the largest row here.  This
 * ELF is a DYNAMIC PIE, unlike the two static Wayland demos: the closure is
 * linked INTO the module, so the row still needs no separate DSO.  A rebuild
 * that drops the PROGRAMS entry, drops `--program-elf /usr/bin/git=...`, or
 * ships the binary as a plain rootfs file with no row (present but NOT
 * runnable) fails HERE. */
const GIT_PATH = '/usr/bin/git';
const GIT_MODULE_SHA256 =
	'32b3dacbb71caee3a479235ca8fb8ea2209d5d6147eb1bfff6fa74a5daf62124';
const GIT_ELF_SHA256 =
	'55b835046cbb3b0762bb9287a036bcab4166e5cbd66c3c97baaf239e5fd4e12b';
const gitRow = (manifest.modules || []).find((m) => m.path === GIT_PATH);
check('the firmware carries a ' + GIT_PATH + ' module row', !!gitRow,
	gitRow ? gitRow.kind : 'none of ' + manifest.modules.length + ' rows');
eq('git row kind is "program" (execve swaps it in)', gitRow && gitRow.kind,
	'program');
eq('git row table index is 9 (the last PROGRAMS row)', manifest.modules
	.findIndex((m) => m.path === GIT_PATH), 9);
eq('git row tableBase is 40960 = 4096 * (9 + 1)', gitRow && gitRow.tableBase,
	40960);
eq('git row bytes are the lifted module', gitRow && gitRow.bytes, 115207267);
check('git row sha256 is the lifted module digest',
	gitRow && gitRow.sha256 === GIT_MODULE_SHA256, gitRow && gitRow.sha256);
check('git row elfSha256 is the stripped git 2.49.1 source build',
	gitRow && gitRow.elfSha256 === GIT_ELF_SHA256, gitRow && gitRow.elfSha256);
eq('git row argv is the fallback name the shell replaces',
	gitRow && JSON.stringify(gitRow.argv), JSON.stringify(['git']));
eq('git row declares no soname', gitRow && gitRow.soname, null);
eq('git row needs no separate DSO (musl + libz are inside the module)',
	gitRow && Array.isArray(gitRow.needed) && gitRow.needed.length, 0);
const gitBytes = gitRow ? parsed.modules.get(GIT_PATH) : null;
check('the git module bytes are in the container and match the row',
	!!gitBytes && gitBytes.length === gitRow.bytes
	&& sha256(gitBytes) === gitRow.sha256,
	gitBytes ? gitBytes.length + ' B' : 'missing');
check('the git module is a wasm module',
	!!gitBytes && gitBytes.subarray(0, 4).toString('hex') === '0061736d',
	gitBytes ? gitBytes.subarray(0, 4).toString('hex') : 'no bytes');
/* The ELF ships ONCE: a 0-byte 0755 file row so `which git` and access(2)
 * resolve the path, and only the module row can run it. */
const gitEntry = manifest.entries.find((e) => e.path === GIT_PATH);
check('the rootfs has a ' + GIT_PATH + ' file row (the path must resolve)',
	!!gitEntry && gitEntry.kind === 'file',
	gitEntry ? gitEntry.kind : 'no entry');
eq('git rootfs row is 0 bytes (no second copy of the ELF)',
	gitEntry && gitEntry.size, 0);
eq('git rootfs row carries 0 blob bytes', gitEntry && gitEntry.bytes, 0);
check('git rootfs row keeps the exec bit (mode 0755)',
	!!gitEntry && (gitEntry.mode & 0o7777) === 0o755,
	gitEntry ? '0' + (gitEntry.mode & 0o7777).toString(8) : 'no entry');
/* git is not one binary: it execs /usr/libexec/git-core/git-<cmd> (argv[0]
 * dispatch) and copies /usr/share/git-core/templates on `git init`.  The
 * plumbing and templates are rootfs FILES here; the seven big standalone ELFs
 * (scalar, git-daemon, git-http-backend, git-shell, ...) are deliberately not
 * shipped at all — without a module row they could not run, and 87 MB of
 * unrunnable bytes is not a fair trade for the container. */
const gitPlumbing = manifest.entries.filter((e) =>
	e.path.startsWith('/usr/libexec/git-core/'));
check('the rootfs carries the git-core plumbing', gitPlumbing.length > 100,
	gitPlumbing.length + ' rows');
check('git-add is a symlink into the promoted binary', (gitPlumbing
	.find((e) => e.path === '/usr/libexec/git-core/git-add') || {}).kind,
	'symlink');
check('the rootfs carries the git init templates with their bytes',
	manifest.entries.some((e) =>
		e.path === '/usr/share/git-core/templates/description'
		&& e.kind === 'file' && e.size === 73), 'no such row');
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

/* ---- 2b. the terminal the default boot hands the shell -----------------
 * The published regression: after the first command every line re-printed
 * `sh: can't access tty; job control turned off` and `ps` printed no table.
 * Both are the *guest's own* judgement about its terminal, so this section
 * boots the image the way worker.js does -- no argv (the adapter's own
 * `busybox sh`), `consolePty: true`, the page's SAB tty -- and reads the
 * shell's answers back:
 *
 *   - `echo JC=$-` carries `m` only after ash's setjobctl(1) succeeded, i.e.
 *     only when the shell really has a controlling terminal and a foreground
 *     process group (the pristine boot answered `JC=si`);
 *   - `ps` lists the shell, because /proc is real (web/procfs.mjs);
 *   - neither answer is preceded by the warning.
 *
 * What `ps` still cannot show is pinned as a named exclusion below, not
 * papered over: /proc/<pid>/stat carries no CPU accounting, so TIME is 0:00
 * on every row (docs/x64lang-page-pty.md). */
const { SabTty } = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const plainText = (s) => String(s || '').replace(ANSI, '');
const INTERACTIVE_MS = 60000;

/* Type one line into the SAB's input ring, exactly as the page's keyboard
 * does (IN_HEAD + notify; the worker's takeRawInput drains it). */
function typeInto(tty, line) {
	const bytes = Buffer.from(line + '\r', 'utf8');
	const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
	const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_TAIL);
	if (ttyLayout.TTY_LAYOUT.inputCap - (head - tail) < bytes.length) return false;
	const at = head & ttyLayout.TTY_LAYOUT.inputMask;
	const first = Math.min(bytes.length, ttyLayout.TTY_LAYOUT.inputCap - at);
	tty.inRing.set(bytes.subarray(0, first), at);
	if (bytes.length > first) tty.inRing.set(bytes.subarray(first), 0);
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD, head + bytes.length);
	Atomics.notify(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
	return true;
}

/* Boot the image with no argv and type `lines` at the prompts.  The idle hook
 * is the page's frame slot (see _consolePtyWait), so this is where a keyboard
 * would be: it fires every 200 ms while the shell waits for input. */
async function runInteractive(lines) {
	const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new SabTty(ttyLayout.createTtySab(), { log: () => {} });
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.COLS, 100);
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.ROWS, 30);
	let text = '';
	const drain = () => {
		const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_HEAD);
		const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL);
		const n = Math.max(0, head - tail);
		if (!n) return;
		const cap = ttyLayout.TTY_LAYOUT.outputCap;
		const at = tail & ttyLayout.TTY_LAYOUT.outputMask;
		const first = Math.min(n, cap - at);
		text += Buffer.from(tty.outRing.subarray(at, at + first)).toString('utf8');
		if (n > first) text += Buffer.from(tty.outRing.subarray(0, n - first)).toString('utf8');
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL, tail + n);
	};
	const write = tty.write.bind(tty);
	tty.write = (bytes) => { const n = write(bytes); drain(); return n; };
	let typed = 0;
	let timedOut = false;
	let rt = null;
	/* The shell detaches its controlling terminal on the way out (ash's
	 * setjobctl(0) is TIOCNOTTY, and ptyReleaseCtty() clears pair.ctty), so the
	 * live state has to be snapshotted while the shell is still running. */
	const seen = { ctty: null, locked: null };
	const deadline = Date.now() + INTERACTIVE_MS;
	tty.onIdle = () => {
		drain();
		const pair = rt && rt.consolePty ? rt.consolePty.pair : null;
		if (pair && !seen.ctty && pair.ctty) seen.ctty = { ...pair.ctty };
		if (pair && seen.locked === null) seen.locked = pair.locked;
		if (typed >= lines.length) return;
		if (Date.now() > deadline) {
			/* Never wedge the suite: ask the shell to leave, and let the
			 * assertions below report what did (not) happen. */
			timedOut = true;
			typed = lines.length;
			typeInto(tty, 'exit');
			return;
		}
		if (!/[#$] $/.test(plainText(text))) return;
		typeInto(tty, lines[typed]);
		typed += 1;
	};
	rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest: parsed.manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		envp: s5.ENVP.slice(),
		/* Exactly what web/worker.js passes: the image's own interactive
		 * shell gets the terminal Linux would give it. */
		consolePty: true,
		log: () => {},
	});
	typeInto(tty, lines[typed]);
	typed += 1;
	const exitCode = rt.run().exitCode;
	drain();
	return { exitCode, out: plainText(text), rt, fsObj, tty, timedOut, seen };
}

const shellRun = await runInteractive([
	'ls /',
	'echo JC=$-',
	'ps',
	'exit',
]);
const shellOut = shellRun.out;
check('default boot: the interactive shell finishes', !shellRun.timedOut,
	shellRun.timedOut ? 'the shell never reached a prompt within ' + INTERACTIVE_MS + ' ms' : '');
eq('default boot: the interactive shell exits 0', shellRun.exitCode, 0);

/* The reported line, byte for byte: ash prints it to fd 2 when setjobctl(1)
 * cannot make a controlling terminal.  Neither the line nor its cause may
 * come back. */
check('the first shell interaction prints no "can\'t access tty"',
	!/can'?t access tty/.test(shellOut),
	(shellOut.match(/.*can'?t access tty.*/) || [''])[0]);
check('no command re-prints "job control turned off"',
	!/job control turned off/.test(shellOut), '');
check('the shell runs commands (ls / lists the rootfs)',
	/\bbin\b/.test(shellOut) && /\betc\b/.test(shellOut), '');
/* `$-` is the shell's own report: `m` is monitor mode, set only by a
 * successful setjobctl(1) -- the pristine boot answered `JC=si`. */
const jc = /^JC=([a-z]*)$/m.exec(shellOut);
check('job control is ON in the default shell (monitor mode in $-)',
	!!jc && jc[1].includes('m'), jc ? 'JC=' + jc[1] : 'no JC= line');

/* ps: the header busybox prints, a row for pid 1 (the shell) and a row for
 * ps itself.  The table is built from /proc (web/procfs.mjs), not invented. */
check('ps prints busybox\'s own header', /^PID\s+USER\s+TIME\s+COMMAND$/m.test(shellOut), '');
check('ps lists the shell as pid 1',
	/^\s*1\s+root\s+\d+:\d\d\s+busybox sh$/m.test(shellOut), '');
check('ps lists the ps process itself', /^\s*\d+\s+root\s+\d+:\d\d\s+ps$/m.test(shellOut), '');
/* The named exclusion: /proc/<pid>/stat has no utime/stime for this guest, so
 * every row reports 0:00.  Pinned so the day it changes, this suite and the
 * doc are what get updated -- nothing here fabricates a CPU time. */
const psRows = shellOut.split('\n')
	.filter((line) => /^\s*\d+\s+\S+\s+\d+:\d\d\s+\S/.test(line));
check('ps does not invent CPU time (documented exclusion: every row is 0:00)',
	psRows.length > 0 && psRows.every((line) => /\s0:00\s/.test(line)),
	psRows.map((line) => line.trim()).join(' | '));

/* The mechanism behind those three answers: pid 1's 0/1/2 are the slave of a
 * pty pair, that pair is the shell's controlling terminal with a foreground
 * group, and the master is bridged to the page's SAB. */
const cp = shellRun.rt.consolePty;
check('the default boot gave the shell a pty pair', !!cp && !!cp.pair,
	cp ? '/dev/pts/' + cp.pair.n + ' (master fd ' + cp.mfd + ', slave fd ' + cp.sfd + ')' : 'none');
const slaveAt = (fd) => shellRun.fsObj.ptyFor(fd);
check('fd 0/1/2 are the pair\'s slave',
	[0, 1, 2].every((fd) => {
		const e = slaveAt(fd);
		return !!e && e.role === 'slave' && cp && e.pair === cp.pair;
	}), '');
check('the pair is the shell\'s controlling terminal with a foreground group',
	!!shellRun.seen.ctty && shellRun.seen.ctty.sid > 0 &&
	shellRun.seen.ctty.holder === 1 && shellRun.seen.ctty.fgPgrp > 0,
	shellRun.seen.ctty ? JSON.stringify(shellRun.seen.ctty) : 'no ctty');
check('the shell detached the terminal on exit (TIOCNOTTY), as a real session does',
	!!cp && cp.pair.ctty === null, '');
check('the console pair\'s slave is not left locked', shellRun.seen.locked === false,
	String(shellRun.seen.locked));
check('the console\'s VFS side is bridged to the page\'s SAB',
	!!cp && shellRun.fsObj.consoleTty !== shellRun.tty &&
	typeof shellRun.fsObj.consoleTty.readInto === 'function' &&
	typeof shellRun.fsObj.consoleTty.writeGuest === 'function', '');
check('the master is the SAB\'s other end (page bytes in, slave bytes out)',
	!!cp && typeof shellRun.fsObj.onPtySlaveWrite === 'function', '');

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
	url: './image/image-uya.c6img.gz',
	label: 'bundled image/image-uya.c6img.gz (/2 container)',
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
	['default', './image/image-uya.c6img.gz', DEFAULT_FIRMWARE.label]);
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
const q = lp.parseBootQuery('?firmware=./image/image-uya.c6img.gz'
	+ '&guest=javascript:alert(1)');
eq('?firmware= relative URL is accepted', [q.firmware.ok, q.firmware.url],
	[true, './image/image-uya.c6img.gz']);
eq('a javascript: guest URL is refused', [q.guest.ok, q.guest.code], [false, 'EBADSCHEME']);
/* The loading overlay must not bill the guest as its own download: the module
 * arrived inside the container, so its row says so and never "已接收". */
const carried = lp.formatAssetRow({
	id: 'guest', label: '客户机 (镜像内 /bin/busybox)',
	url: './image/image-uya.c6img.gz',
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
check('worker.js asks for the console pty (the terminal the shell runs on)',
	/consolePty:\s*true/.test(workerJs));
check('index.html names the rootfs version manifest as the page default',
	/rootfsVersionUrl:\s*'\/rootfs-version\.json'\//.test(pageHtml)
	|| /rootfsVersionUrl:\s*'\.\/rootfs-version\.json'/.test(pageHtml));
check('index.html names the single container as its own fallback URL',
	/firmwareUrl:\s*'\.\/image\/image-uya\.c6img\.gz'/.test(pageHtml));
check('worker.js resolves the manifest URL absolutely and cache-busts it',
	/function rootfsManifestUrl/.test(workerJs)
	&& /searchParams\.set\('boot'/.test(workerJs)
	&& /\bmanifestUrl,\n/.test(workerJs));
check('worker.js puts /usr/local/bin on the guest PATH (bare `uya-agent`)',
	/envp:\s*\['PATH=\/usr\/local\/bin:/.test(workerJs));
check('the deploy staging list ships the version manifest',
	/\['rootfs-version\.json',\s*'rootfs-version\.json'\]/.test(buildJs));
const STAGED_CONTAINER_RE =
	/\['image\/image-uya\.c6img\.gz',\s*'image\/image-uya\.c6img\.gz'\]/;
check('the deploy staging list ships the single container',
	STAGED_CONTAINER_RE.test(buildJs));
check('the deploy staging list ships NO second container',
	!/\['image\/image\.c6img\.gz',\s*'image\/image\.c6img\.gz'\]/.test(buildJs)
	&& !/\['image\/image-agent\.c6img\.gz'/.test(buildJs));
check('the deploy staging list no longer ships the /1 image pair',
	!/\['image\/image\.bin'/.test(buildJs) && !/\['image\/manifest\.json'/.test(buildJs));
check('the build REQUIRED list requires the single container and the manifest',
	/'image\/image-uya\.c6img\.gz',\n\s*\/\*/.test(buildJs)
	&& /'rootfs-version\.json',\n\]/.test(buildJs));
const GZ_SHA_RE =
	/393771cd3c40bb81d0a258c93a70be3402e1ad4ab6c78cc04200d07804096720/;
check('the build pins the container by gz size + sha256',
	/gzBytes:\s*34052653/.test(buildJs) && GZ_SHA_RE.test(buildJs));
check('pages.yml requires the single container in both gates',
	pagesYml.split('\n')
		.filter((line) => /^\s+image\/image-uya\.c6img\.gz\s*\\?$/.test(line))
		.length === 2);
check('pages.yml requires the manifest in both gates',
	pagesYml.split('\n').filter((line) => /^\s+rootfs-version\.json\s*$/.test(line)).length === 2);
const requiredLines = (re) => pagesYml.split('\n')
	.filter((line) => re.test(line)).length;
check('pages.yml bans the two superseded containers in both gates',
	requiredLines(/^\s+image\/image\.c6img\.gz\s*\\?$/) === 2
	&& requiredLines(/^\s+image\/image-agent\.c6img\.gz\s*\\?$/) === 2);
check('pages.yml no longer requires image/image.bin',
	!/^\s+image\/image\.bin\s*$/m.test(pagesYml));
/* The manifest and the staged container are one fact: a relative same-origin
 * URL, exactly one asset, and numbers that describe THIS file. */
const manifestDoc = JSON.parse(fs.readFileSync(
	path.join(PAGE, 'rootfs-version.json'), 'utf8'));
eq('rootfs-version.json lists exactly one asset', manifestDoc.assets.length, 1);
const asset = manifestDoc.assets[0];
eq('its slot is default', asset.slot, 'default');
eq('its URL is the same-origin path of THIS container', asset.urls,
	['./' + containerRel]);
eq('its byte count is this container\'s', asset.bytes, gz.length);
eq('its sha256 is this container\'s', asset.sha256, sha256(gz));
eq('its container bytes are this container\'s', asset.containerBytes,
	raw.length);

/* ---- report ------------------------------------------------------------ */
if (failures.length) {
	console.log('\nFAIL: page default image (/2 container)');
	for (const line of failures) console.log('  - ' + line);
	process.exit(1);
}
console.log('\ncontainer: ' + containerRel + ' ' + gz.length + ' B gz -> ' +
	raw.length + ' B, ' + manifest.format + ', ' + manifest.entries.length +
	' entries, ' + manifest.modules.length + ' module rows (' + row.path + ' ' +
	row.bytes + ' B + ' + agentRow.path + ' ' + agentRow.bytes + ' B + '
	+ (wlRow ? wlRow.path + ' ' + wlRow.bytes + ' B' : 'NO wl-demo row') + ' + '
	+ (wliRow ? wliRow.path + ' ' + wliRow.bytes + ' B' : 'NO wl-input-demo row')
	+ ' + ' + (gitRow ? gitRow.path + ' ' + gitRow.bytes + ' B' : 'NO git row')
	+ ')');
console.log('guest:     /bin/busybox ' + guest.bytes.length + ' B, module sha256 ' +
	row.sha256.slice(0, 16) + '…, ELF sha256 ' + row.elfSha256.slice(0, 16) +
	'… (image ' + manifest.source + ')');
console.log('boot:      busybox --list ' + listRun.out.length + ' B (the docker image\'s own' +
	' output), busybox echo hello -> ' + JSON.stringify(echoRun.out.toString('utf8')));
console.log('terminal:  /dev/pts/' + cp.pair.n + ' slave on fd 0/1/2, master fd ' + cp.mfd +
	' <-> the page\'s SAB; ' + (jc ? 'JC=' + jc[1] : 'no $- report') + ', ' + psRows.length +
	' ps row(s), no "can\'t access tty"');
console.log(checks + ' checks');
console.log('PASS: page default image (/2 container)');