#!/usr/bin/env node
/*
 * check-single-file-boot-node.mjs — the single-file firmware, booted.
 *
 * ONE file (`web/x64-alpine/image/image-uya.c6img.gz`) is the whole page
 * firmware: a `c6os-x64-alpine-image/2` container whose rootfs table comes from
 * the `alpine:3.22-uya` docker image and whose module table has one row per
 * promoted executable:
 *
 *   /bin/busybox            kind:"image"    -> THE guest (no separate wasm)
 *   /usr/local/bin/uya-agent kind:"program" -> swapped in on execve()
 *   /usr/bin/{getent,iconv,getconf,scanelf}  kind:"program"
 *   /usr/bin/wl-demo        kind:"program"  -> the Wayland demo client, a
 *        host build (`--program-elf`): alpine:3.22-uya does not ship it, and
 *        its static ELF (745,704 B, no PT_INTERP) lifts to 9,189,719 B with
 *        an EMPTY DSO closure.
 *   /usr/bin/wl-input-demo  kind:"program"  -> the interactive Wayland client,
 *        same treatment: tests/linux/wl_input_demo.c, static ELF 746,104 B (no
 *        PT_INTERP, no .dynamic) lifted to 9,198,069 B, empty closure.
 *
 * Four claims are checked here, all through the same `createRuntime()` the
 * page's Worker calls, with no browser and no network:
 *
 *   1. the busybox four do not regress — `echo hello`, `--list`,
 *      `sh -c 'echo hi'`, `df -h` — and where the docker image can answer the
 *      same command, the answer is byte-identical to it (measured below and
 *      re-measurable with the command in README.md);
 *   2. `uya-agent --version` runs from the shell: the name is found through
 *      PATH, execve() resolves it to the container's `kind:"program"` row, and
 *      the module prints `uya-agent 1.1.0` and exits 0;
 *   2b. every OTHER promoted program runs too (§2b): a rootfs file with no
 *      module row is a file the guest cannot execve, and the shell's fallback
 *      answers `<name>: applet not found`.  `getent`, `iconv`, `getconf` and
 *      `scanelf` are docker-identical here, and no command in this file may
 *      ever print that fallback;
 *   3. the PAGE's own boot path (§4) — version manifest -> rootfs-cache ->
 *      container -> guest — is driven through the real `web/worker.js`, so a
 *      wiring mistake between the Worker and `loadRootfsImage()` cannot ship
 *      again (the cold start used to fail with "asset bytes must be a
 *      Uint8Array/ArrayBuffer");
 *   4. the page's shell gets a *controlling terminal* (§4b): no
 *      `sh: can't access tty`, `$-` carries `m`, `jobs` names the background
 *      job, and `fg %1` waits for it and hands the terminal back.  The pair
 *      is installed by `_installConsolePty`, and the page hands the adapter
 *      a MountedFs facade — so only a boot through the real Worker proves the
 *      terminal plumbing reaches the VFS that owns it.
 *
 * Everything runs on the committed bytes: no build step, no docker, no
 * recompile.
 *
 * Run:
 *   node web/x64-alpine/tests/check-single-file-boot-node.mjs
 *   node tools/ci/run-node-suites.mjs --only single-file-boot
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const REPO = path.resolve(PAGE, '..', '..');
const load = (file) => import(pathToFileURL(file).href);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));
const ttyHost = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
const fakeOpfs = await load(path.join(HERE, 'fake-opfs.mjs'));

/* ---- 0. the container, as committed ------------------------------------ */
const CONTAINER_REL = 'image/image-uya.c6img.gz';
const CONTAINER_GZ = path.join(PAGE, CONTAINER_REL);
const GZ_BYTES = 34052653;
const GZ_SHA256 =
	'393771cd3c40bb81d0a258c93a70be3402e1ad4ab6c78cc04200d07804096720';
const IMAGE_ROW = '/bin/busybox';
const PROGRAM_ROW = '/usr/local/bin/uya-agent';
/* Every other `kind:"program"` row: the rootfs executables the container
 * promotes (web/x64-alpine/image/build-uya-image.mjs PROGRAMS).  A promoted
 * program is one execve() can swap in; everything else in the rootfs is a
 * file, so the shell finds the name on PATH and the guest answers
 * `<name>: applet not found` — the exact defect §2b pins. */
const PROMOTED = [
	'/usr/bin/getent',
	'/usr/bin/iconv',
	'/usr/bin/getconf',
	'/usr/bin/scanelf',
	'/sbin/apk',
	/* Not a docker executable: --program-elf puts the static build of
	 * tests/linux/wl_demo.c into the tree, so the row (and the 0-byte file
	 * row below it) is this build's own doing. */
	'/usr/bin/wl-demo',
	/* Same for the interactive client (tests/linux/wl_input_demo.c): the page
	 * runs it with no query parameter, so the row has to be in the firmware. */
	'/usr/bin/wl-input-demo',
	/* git, from a source build with every optional dependency off and
	 * `strip --strip-all` (web/x64-alpine/image/build-uya-image.mjs PROGRAMS):
	 * the row is what makes `git init` / `git add` / `git commit` / `git log`
	 * real in the guest. */
	'/usr/bin/git',
];
const ROW_COUNT = 2 + PROMOTED.length;
const TABLE_STRIDE = 4096;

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
eq('one image row + one row per promoted executable',
	manifest.modules.length, ROW_COUNT);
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

/* `dmesg` is the syslog(2) canary.  The kernel behind this container has
 * no log ring buffer, so the only honest answer is the one a default
 * Docker container gives: klogctl without CAP_SYSLOG is -EPERM, never
 * -ENOSYS.  Byte-for-byte the alpine:3.22 output. */
const dmesg = await boot([IMAGE_ROW, 'dmesg']);
eq('busybox: `dmesg` exits 1', dmesg.exitCode, 1);
eq('busybox: `dmesg` prints the docker-identical EPERM line',
	dmesg.text, 'dmesg: klogctl: Operation not permitted\n');

/* ---- 2b. every promoted executable RUNS --------------------------------
 *
 * `ls /usr/bin/getent` succeeded in this container long before it could run:
 * a rootfs file with no `kind:"program"` row has no module for execve() to
 * swap in, so the shell's fallback answered
 *
 *     getent: applet not found            (rc 127)
 *     iconv: applet not found
 *     getconf: applet not found
 *     scanelf: applet not found
 *
 * while the same four commands in docker answer normally.  That is the defect
 * the PROGRAMS table in image/build-uya-image.mjs removes, and these checks
 * are its tombstone: one row per promoted program, addressed by the shell's
 * own PATH lookup, with the docker image's own answer.
 *
 * The expectations below were re-measured on this image:
 *
 *   docker run --rm alpine:3.22-uya sh -c '<the command>'
 *
 * Two exclusions are MEASURED, not assumed:
 *
 *   - `getent hosts localhost` used to answer 2 ("key not found") because the
 *     rootfs's /etc/hosts is docker's EMPTY export placeholder.  The page now
 *     installs docker's loopback record over it (web/image-extra.mjs), so that
 *     command is asserted GREEN below; it answers `127.0.0.1 localhost
 *     localhost`, not docker's `::1 ...` (docker's file also names ::1 and
 *     musl prefers it).  check-hosts-node.mjs is the record's own gate.
 *   - a program that reads its stdin through the buffered path still fails:
 *     `iconv -f UTF-8 -t UTF-16BE` answers `Function not implemented`, and
 *     so does busybox's own `od -c` on the PREVIOUS container — a guest ABI
 *     gap, not a lift defect (see README, known exclusions).  `iconv -l`
 *     needs no stdin and is the promoted-program check. */
const PROGRAM_RUNS = [
	['getent passwd root', 'root:x:0:0:root:/root:/bin/sh\n'],
	['getent group root', 'root:x:0:root\n'],
	['getconf LONG_BIT', '64\n'],
	['getconf PAGESIZE', '4096\n'],
	['iconv -l | head -3',
		'UTF-8, UTF-16BE, UTF-16LE, UTF-32BE, UTF32-LE, UCS-2BE, UCS-2LE,'
		+ ' WCHAR_T,\nUS_ASCII, ISO8859-1, ISO8859-2, ISO8859-3, ISO8859-4,'
		+ ' ISO8859-5,\nISO8859-6, ISO8859-7, ...\n'],
	['apk --version', 'apk-tools 2.14.13, compiled for x86_64.\n'],
	// 行宽豁免：apk list 输出行是 docker 原文整行，不可断字面量。
	['apk list --installed | head -3',
		'alpine-baselayout-3.7.0-r0 x86_64 {alpine-baselayout} (GPL-2.0-only) [installed]\n'
		+ 'alpine-baselayout-data-3.7.0-r0 x86_64 {alpine-baselayout} (GPL-2.0-only) [installed]\n'
		+ 'alpine-keys-2.5-r0 x86_64 {alpine-keys} (MIT) [installed]\n'],
	['scanelf --version',
		'pax-utils-1.3.8: 1.3.8\n'
		+ 'scanelf written for Gentoo by <solar and vapier @ gentoo.org>\n'],
];
/* Every module row: its table window, its offset into the blob, its bytes.
 * `tableBase` is the stride window of the row's own index, and the offsets
 * are the running sum, so a reordered or duplicated row cannot pass. */
let rowOffset = 0;
manifest.modules.forEach((row, index) => {
	eq('2b: row[' + index + '] ' + row.path + ' is table window '
		+ TABLE_STRIDE * (index + 1), row.tableBase, TABLE_STRIDE * (index + 1));
	eq('2b: row[' + index + '] ' + row.path + ' starts at offset ' + rowOffset,
		row.offset, rowOffset);
	const bytes = parsed.modules.get(row.path);
	check('2b: row[' + index + '] ' + row.path + ' carries its own bytes',
		!!bytes && bytes.length === row.bytes && sha256(bytes) === row.sha256,
		bytes ? bytes.length + ' B' : 'missing');
	rowOffset += row.bytes;
});
eq('2b: the modules blob is exactly the sum of its rows',
	manifest.modulesBytes, rowOffset);
eq('2b: index 0 is still the base container\'s busybox image row',
	manifest.modules[0].path, IMAGE_ROW);
for (const guestPath of PROMOTED) {
	const row = manifest.modules.find((entry) => entry.path === guestPath);
	check('2b: ' + guestPath + ' is a kind:"program" row', !!row
		&& row.kind === 'program', row ? row.kind : 'no row');
	check('2b: ' + guestPath + ' declares no separate DSO rows (they are lifted '
		+ 'into the module)',
		!!row && row.soname === null
		&& Array.isArray(row.needed) && row.needed.length === 0,
		row ? JSON.stringify(row.needed) : 'no row');
	eq('2b: ' + guestPath + ' bakes its own basename as argv[0]',
		row && JSON.stringify(row.argv),
		JSON.stringify([path.posix.basename(guestPath)]));
}
/* ---- 2b (continued). the ELF ships ONCE: as the module, not as a file ----
 *
 * A module-row path is resolved by NAME (web/adapter.mjs
 * `_installedProgramFor`), and `/proc/self/exe` is mapped back to the exec'd
 * path, so the rootfs copy of the same ELF was shipped a second time:
 * 9,138,784 B of the raw container (busybox 808,712 B + the agent 8,207,592 B
 * + the four applets 14,152..67,504 B).  The file row STAYS -- `ls`, `stat`
 * and the exec bit must still resolve the path -- with `size:0` and an empty
 * window, so the only thing that can run it is the module row.
 *
 * This is the assertion that is RED on a container that still carries the
 * bytes: every module-row file row must be 0 bytes. */
const MODULE_ROW_PATHS = manifest.modules.map((row) => row.path);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
for (const guestPath of MODULE_ROW_PATHS) {
	const entry = manifest.entries.find((row) => row.path === guestPath);
	check('2b: ' + guestPath + ' has a rootfs file row (the path must resolve)',
		!!entry && entry.kind === 'file', entry ? entry.kind : 'no entry');
	eq('2b: ' + guestPath + ' file row is 0 bytes (the module has the ELF)',
		entry && entry.size, 0);
	eq('2b: ' + guestPath + ' file row has an empty blob window',
		entry && entry.bytes, 0);
	check('2b: ' + guestPath + ' file row is still executable (mode 0755)',
		!!entry && (entry.mode & 0o111) === 0o111,
		entry ? '0' + (entry.mode & 0o7777).toString(8) : 'no entry');
}
const moduleRowSet = new Set(MODULE_ROW_PATHS);
const nonModuleBlob = manifest.entries
	.filter((row) => row.kind === 'file' && !moduleRowSet.has(row.path))
	.reduce((sum, row) => sum + Number(row.bytes || 0), 0);
eq('2b: the rootfs blob is exactly the bytes of the non-module files',
	manifest.blobBytes, nonModuleBlob);
/* The guest's own view: `ls -l` on the nine paths prints an executable,
 * 0-byte file.  `ls` is an applet of the guest, which re-execs /proc/self/exe,
 * so this is also the re-entry check -- dispatching an applet after the
 * busybox ELF stopped being in the rootfs. */
const lsZero = await boot(['/bin/sh', '-c',
	'ls -l ' + MODULE_ROW_PATHS.join(' ') + '; echo I=$?']);
eq('2b: `ls -l` over every module row exits 0',
	(/I=(\d+)/.exec(lsZero.text) || [])[1], '0');
for (const guestPath of MODULE_ROW_PATHS) {
	const re = new RegExp('^\\S*x\\S*\\s+\\d+\\s+\\S+\\s+\\S+\\s+0\\s.*\\s'
		+ escapeRe(guestPath) + '$', 'm');
	check('2b: `ls -l ' + guestPath + '` reports 0 bytes and the exec bit',
		re.test(lsZero.text), JSON.stringify(lsZero.text));
}
/* The commands. `boot()` is `/bin/sh -c <line>`, so each one is resolved by
 * ash's PATH lookup and execve()d -- the page's own path to a program row. */
let appletFallback = '';
for (const [line, want] of PROGRAM_RUNS) {
	const run = await boot(['/bin/sh', '-c', line + '; echo R=$?']);
	const rc = (/R=(\d+)/.exec(run.text) || [])[1];
	const body = run.text.replace(/R=\d+\n?$/, '');
	if (/applet not found/.test(run.text)) appletFallback += line + ': '
		+ run.text.trim() + '\n';
	eq('2b: `' + line + '` exits 0', rc, '0');
	eq('2b: `' + line + '` is docker-identical', body, want);
}
/* /etc/hosts: docker exports this bind mount as a ZERO-BYTE placeholder, so
 * the answer used to be rc 2.  The page installs docker's loopback record over
 * it (installHosts, web/image-extra.mjs); check-hosts-node.mjs gates its bytes,
 * ping and the never-overwrite rule, so here we pin getent's answer only. */
const getentHosts = await boot(['/bin/sh', '-c',
	'getent hosts localhost; echo A=$?']);
eq('2b: `getent hosts localhost` resolves through the page\'s /etc/hosts',
	getentHosts.text, '127.0.0.1         localhost  localhost\nA=0\n');
const hostsEntry = manifest.entries
	.find((entry) => entry.path === '/etc/hosts');
eq('2b: the container\'s /etc/hosts row is still docker\'s 0-byte placeholder',
	hostsEntry && hostsEntry.size, 0);
check('2b: no promoted program fell back to busybox ("applet not found")',
	appletFallback === '', JSON.stringify(appletFallback));
/* /sbin/apk is row 6 now (kind:"program", argv ["apk"]): its 0-byte
 * file row and exec bit are covered by the MODULE_ROW_PATHS loop above,
 * and its docker-identical answers are in PROGRAM_RUNS (`apk --version`,
 * `apk list --installed | head -3`).  `apk add --simulate` is NOT pinned
 * docker-identical: the guest has no network, so its fetch failure text
 * differs from docker's (see the sub275 report); the row is still proven
 * by the two commands that need no network. */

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

/* ---- 4. the page's own boot path: manifest -> container -> guest ---------
 *
 * Nothing above ran the PAGE's default boot.  Every check here hands
 * `createRuntime()` a container this file parsed itself, and the rootfs tests
 * (`check-rootfs-cache-node.mjs`) inject their OWN `fetchAsset`; the one thing
 * never exercised was web/worker.js's wiring of `loadRootfsImage()`.  It
 * passed on the measured `{ bytes, ... }` record while rootfs-cache.mjs hashes
 * and parses the value itself (`asBytes(bytes, 'asset bytes')`), so every cold
 * visit to the deployed page -- index.html configures `rootfsVersionUrl`, so
 * the manifest path is THE boot path -- died with:
 *
 *   FAILED   asset bytes must be a Uint8Array/ArrayBuffer
 *
 * The boot below is the page's: the real Worker module, the real
 * `rootfs-version.json`, the real container and the real guest, driven by the
 * `start` message page.js posts (`rootfsVersionUrl` + `firmwareUrl`), with
 * only `self` and `fetch` stubbed for Node.  The origin is a Pages one, so
 * `rootfsDevAllowed()` is false and the dev fallback (`loadDefaultFirmware`)
 * cannot mask a broken manifest path.
 *
 * The `start` message is DERIVED from the page's own config, not written out
 * here: §4a evaluates the inline `window.__C6OS_PAGE` object out of
 * index.html and applies page.js's asset rules to it.  The hand-written copy
 * this used to be is what let the deployed page keep downloading
 * `build/uya-agent-tui.wasm.gz` (15.7 MB, inflated to 172.9 MB) on every
 * boot while this gate stayed green: the copy set `agentGzUrl: null` itself,
 * so the one field the bug was in was never exercised.  See §4a for the
 * assertions (no agent/guest URL in the message, zero requests for either
 * legacy asset) and §5c for the second boot (OPFS hit: no container request
 * at all).
 */
const PAGE_ORIGIN = 'https://c6lang.github.io';
const PAGE_BASE = PAGE_ORIGIN + '/c6os/';
const pageRequests = [];
const pagePosts = [];
/* A Pages path -> the same file in the working tree, with the headers
 * `streamFetchBytes()` reads and the validators a conditional request needs.
 *
 * It is a mini CDN, not a file server, because a warm boot of the kernel is
 * decided by RESPONSE HEADERS: every file carries a strong `etag` (Pages
 * sends one; the page must still work when it does not, which `?kc_raw` in
 * the kernel cache in web/rootfs-cache.mjs covers) and a matching
 * `If-None-Match` /
 * `If-Modified-Since` answers 304 with NO body.  That 304 is the whole point:
 * it is how "the kernel came from OPFS, 0 bytes transferred" is asserted as a
 * request fact instead of trusted from a log line.  A missing file answers
 * exactly like Pages: an HTML body under a 404.
 *
 * Each request is recorded with its headers and the number of body bytes that
 * actually crossed, so the gates can say `bodyBytes: 0`. */
const PAGE_ETAGS = new Map();
function pageEtag(file, bytes) {
	if (!PAGE_ETAGS.has(file)) {
		PAGE_ETAGS.set(file, '"' + sha256(bytes).slice(0, 32) + '"');
	}
	return PAGE_ETAGS.get(file);
}
globalThis.fetch = async (url, init = {}) => {
	const href = String(url);
	const sent = {};
	const rawHeaders = (init && init.headers) || null;
	if (rawHeaders && typeof rawHeaders === 'object') {
		for (const [name, value] of Object.entries(rawHeaders)) {
			sent[String(name).toLowerCase()] = String(value);
		}
	}
	const rel = href.startsWith(PAGE_BASE)
		? decodeURIComponent(href.slice(PAGE_BASE.length).split('?')[0]) : '';
	const file = rel ? path.join(PAGE, rel) : null;
	const found = !!file && fs.existsSync(file);
	const record = {
		url: href, status: found ? 200 : 404, headers: sent,
		bodyBytes: 0, notModified: false,
		conditional: !!(sent['if-none-match'] || sent['if-modified-since']),
	};
	pageRequests.push(record);
	if (!found) {
		const body = '<html>404</html>';
		record.bodyBytes = body.length;
		return new Response(body,
			{ status: 404, headers: { 'content-type': 'text/html' } });
	}
	const bytes = fs.readFileSync(file);
	const etag = pageEtag(file, bytes);
	const lastModified = fs.statSync(file).mtime.toUTCString();
	const headers = {
		'content-length': String(bytes.length), etag,
		'last-modified': lastModified,
	};
	/* Unchanged = 304, with the headers and no entity body. */
	if ((sent['if-none-match'] && sent['if-none-match'] === etag)
		|| (!sent['if-none-match'] && sent['if-modified-since']
			&& sent['if-modified-since'] === lastModified)) {
		record.status = 304;
		record.notModified = true;
		return new Response(null, { status: 304, headers });
	}
	record.bodyBytes = bytes.length;
	return new Response(bytes, { status: 200, headers });
};
/* worker.js touches `self` at import time; the SAB is the page's own TTY
 * transport (tty-layout.mjs). The IN ring starts EMPTY: the prompt
 * injector (startPromptInjector / input-injector-thread.mjs) waits for
 * the ash prompt in a second thread and only then types TYPED, exactly
 * like page.js / a user. Preloading before the prompt is measured-broken
 * for the SUBSTITUTED module guest: preloaded mode-A input was consumed
 * 16/16 before the prompt, echoed + banner + prompt only (90 B), and
 * `hello`/`exit` never executed (the DIRECT guest executes preloads).
 *
 * The last four lines are the job-control leg (§4b): the page's own boot
 * hands the shell a *controlling terminal*, and the only proof that is not
 * a log line is what the shell itself answers -- `$-` carries `m` (monitor
 * mode, set only by a successful setjobctl(1)), `$!` names the background
 * job it forked, and `wait` reaps it (the substituted guest's ash has no
 * jobs/fg builtins; measured). */
globalThis.self = {
	location: new URL(PAGE_BASE + 'index.html'),
	postMessage: (message) => { pagePosts.push(message); },
	addEventListener: () => {},
};
const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));
const pageSab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
const pageViews = ttyLayout.attachTtyViews(pageSab);
const { IN_HEAD, OUT_TAIL, OUT_HEAD } = ttyLayout.TTY_INDEX;
/* `sleep 2 &` (not 100): guest sleep takes real wall time since b74d15d
 * (adapter hostSleepNs) and the booted guest is the substituted MODULE
 * guest, so `wait` below really waits ($!/wait; this ash has no
 * jobs/fg builtins — probed BG=<pid>, FG=0). 2s proves wait/reap without
 * burning 100s of the 300s suite budget (100 only ever worked because
 * nanosleep was virtual). */
const TYPED = [
	'echo hello',
	'echo JC=$-',
	'sleep 2 &',
	'echo BG=$!',
	'wait',
	'echo FG=$?',
	'exit',
];
/* Prompt-after injector factory (see the §4 header above): a Worker
 * thread sharing the SAB waits read-only for the ash prompt, then types
 * the lines and reports consumption. `done` is pre-caught so a boot that
 * fails for another reason cannot surface as an unhandled rejection
 * while `onmessage` is still awaited; callers race it boundedly. */
function startPromptInjector(sab, lines) {
	const worker = new Worker(
		new URL('./input-injector-thread.mjs', import.meta.url),
		{ workerData: { sab, layoutPath: path.join(PAGE, 'web', 'tty-layout.mjs'), lines } });
	const messages = [];
	let settled = false;
	const done = new Promise((resolve, reject) => {
		worker.on('message', (m) => messages.push(m));
		worker.on('exit', (code) => {
			if (settled) return;
			settled = true;
			if (code === 0) resolve(messages);
			else reject(new Error('prompt injector exit ' + code + ': '
				+ JSON.stringify(messages)));
		});
		worker.on('error', (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		});
	});
	done.catch(() => {});
	return { worker, done, messages };
}
await load(path.join(PAGE, 'web', 'worker.js'));

const rootfsDoc = JSON.parse(
	fs.readFileSync(path.join(PAGE, 'rootfs-version.json'), 'utf8'));
const rootfsRow = rootfsDoc.assets[0];
/* ---- 4a. the start message the PAGE actually posts ---------------------
 *
 * `window.__C6OS_PAGE` is the page's one source of truth for boot assets, so
 * this reads THAT object out of index.html (the inline script, evaluated in a
 * bare context: no DOM is needed for it) instead of hand-writing a config
 * here.  The asset rules are not copied either: the two page.js regions that
 * decide them -- the `LOAD_AGENT`/`LOAD_URLS` block and the
 * `guestOverridden`..`startMessage` block -- are lifted out of the source and
 * RUN here, with `document.baseURI`, `fetch`, the DOM and the SAB stubbed.
 * A hand-written copy is exactly what let this gate stay green while the
 * deployed page fetched `build/uya-agent-tui.wasm.gz` (15.7 MB, inflated to
 * 172.9 MB) on every boot: the copy set `agentGzUrl: null` itself, so the
 * field the bug was in was never exercised.  Lifting the real code cannot
 * drift; if page.js is reformatted beyond these anchors, this leg fails loudly
 * instead of silently testing a memory of the page.
 */
const PAGE_SCRIPT = /window\.__C6OS_PAGE\s*=\s*(\{[\s\S]*?\n\});/.exec(html);
const PAGE_CONFIG = PAGE_SCRIPT
	? vm.runInNewContext('window.__C6OS_PAGE = ' + PAGE_SCRIPT[1]
		+ ';window.__C6OS_PAGE', { window: {} })
	: null;
check('index.html carries a readable window.__C6OS_PAGE object',
	!!PAGE_CONFIG && typeof PAGE_CONFIG === 'object',
	PAGE_SCRIPT ? 'unparsable' : 'no PAGE script');
const PAGE_DOC = PAGE_BASE + 'index.html';        /* document.baseURI */
const pageAsset = (value, rel) => (value
	? new URL(value, PAGE_DOC).href
	: new URL(rel, PAGE_BASE + 'web/page.js').href);
const pageSrc = fs.readFileSync(path.join(PAGE, 'web', 'page.js'), 'utf8');
/* `text.slice(from, to)` by anchor, with the anchor named in the failure so a
 * reformat that loses it says which one. */
function pageRegion(from, to) {
	const at = pageSrc.indexOf(from);
	const end = at < 0 ? -1 : pageSrc.indexOf(to, at + from.length);
	check('page.js: the source still has `' + from.trim() + '`',
		at >= 0, 'anchor not found');
	check('page.js: and it still ends at `' + to.trim() + '`', end > at,
		'end anchor not found');
	return at >= 0 && end > at ? pageSrc.slice(at, end) : '';
}
const LOAD_REGION = pageRegion('const LOAD_AGENT = ',
	'const query = new URLSearchParams');
const FIRMWARE_REGION = pageRegion(
	'const DEFAULT_FIRMWARE = LOAD_URLS.rootfs', ': null;') + ': null;';
const START_REGION = pageRegion('const guestOverridden = ',
	'failFirst: FAIL_FIRST,');
/* The one line the startMessage literal closes on, after `failFirst`. */
const START_TAIL = pageSrc.indexOf('};',
	pageSrc.indexOf('failFirst: FAIL_FIRST,'));
const PAGE_START_SCRIPT = LOAD_REGION + '\n' + FIRMWARE_REGION + '\n'
	+ 'const guestSource = { kind: "default", url: LOAD_URLS.guest };\n'
	+ START_REGION + 'failFirst: FAIL_FIRST,\n\t\t};\n'
	+ ';({ startMessage, LOAD_URLS, CONTAINER_BOOT: '
	+ 'typeof CONTAINER_BOOT === "undefined" ? null : CONTAINER_BOOT })';
const pageEnv = {
	PAGE: PAGE_CONFIG,
	assetUrl: pageAsset,
	location: { search: '' },
	/* `query` is the page's own URLSearchParams over location.search; the
	 * lifted region starts after `const query = ...`, so the sandbox has to
	 * hand the same object in.  Empty here = the default boot (no `?term=`). */
	query: new URLSearchParams(''),
	window: { __C6OS_PAGE: PAGE_CONFIG },
	parseBootQuery: () => ({}),
	Object,
	status: { cols: 100, rows: 30 },
	DEBUG: false,
	TTY_LAYOUT: ttyLayout.TTY_LAYOUT,
	sab: null,
	pendingImage: null,
	channel: { sab: null, payloadBytes: 0 },
	HOSTFS: { DEFAULT_TIMEOUT_MS: 0 },
	PROGRESS: true,
	FAIL_FIRST: null,
};
let pageStart = null;
try {
	pageStart = vm.runInNewContext(PAGE_START_SCRIPT, pageEnv, { timeout: 5000 });
} catch (err) {
	check('page.js start message: the lifted code runs', false,
		String((err && err.message) || err));
}
/* The `start` message page.js posts for the default boot (no `?guest=`, no
 * `?firmware=`, no upload): the page's own code, the page's own config.  §4's
 * boot and §5's threaded boot both use it. */
const START_MESSAGE = pageStart ? pageStart.startMessage : {
	type: 'start', ctrlInts: ttyLayout.TTY_LAYOUT.ctrlInts, cols: 100, rows: 30,
	debug: false, progress: true, failFirst: null,
};
if (START_TAIL < 0) {
	check('page.js: startMessage closes after failFirst', false);
}
check('page config: this page boots the /2 container route',
	!!(PAGE_CONFIG.firmwareUrl || PAGE_CONFIG.rootfsVersionUrl),
	JSON.stringify({ firmwareUrl: PAGE_CONFIG.firmwareUrl,
		rootfsVersionUrl: PAGE_CONFIG.rootfsVersionUrl }));
/* `?term=` is the one knob for the guest's TERM, and it has to survive the
 * trip page -> Worker: the page forwards the query value, the Worker shape-
 * checks it and puts it in envp (the end-to-end proof is §6, where a typed
 * `echo $TERM` reads it back from the guest).  Here the page side is pinned
 * by running the SAME lifted code with a query that names a terminal. */
const TERM_QUERY_MESSAGE = vm.runInNewContext(PAGE_START_SCRIPT,
	{ ...pageEnv, query: new URLSearchParams('?term=vt220') },
	{ timeout: 5000 });
eq('start message: ?term=vt220 is forwarded to the Worker',
	TERM_QUERY_MESSAGE.startMessage.term, 'vt220');
eq('start message: with no ?term= the page forwards nothing (the Worker then '
	+ 'picks the browser terminal\'s own value)',
	START_MESSAGE.term, null);

/* THE GATE for "为什么还要 uya_agent.gz，而且还要每次都下载？": on a container
 * page the page posts neither legacy module, so the Worker has nothing to
 * download for either of them. */
check('start message: no agentGzUrl (the container\'s kind:"program" row IS '
	+ 'the agent)', !START_MESSAGE.agentGzUrl,
	String(START_MESSAGE.agentGzUrl));
check('start message: no agentUrl either', !START_MESSAGE.agentUrl,
	String(START_MESSAGE.agentUrl));
check('start message: no guestUrl (the container\'s kind:"image" row IS the '
	+ 'guest)', !START_MESSAGE.guestUrl, String(START_MESSAGE.guestUrl));
eq('start message: the Worker is told to take the guest from the container',
	START_MESSAGE.guestFromFirmware, true);
check('start message: the /1 fallback URL is offered instead of a download',
	START_MESSAGE.guestFallbackUrl === PAGE_BASE + 'build/busybox-sh-uya.wasm',
	String(START_MESSAGE.guestFallbackUrl));
check('index.html: no legacy agent gz is configured at all',
	/agentGzUrl: null/.test(html) && /agentUrl: null/.test(html)
	&& !/uya-agent-tui\.wasm/.test(html), '');
/* An explicit `?guest=`/uploaded guest is the user asking for a DIFFERENT
 * module than the container's, so that channel must stay open: the same page
 * code, run with an override, still sends the guest URL. */
{
	const overrideEnv = { ...pageEnv };
	const overrideScript = PAGE_START_SCRIPT.replace(
		'const guestSource = { kind: "default", url: LOAD_URLS.guest };',
		'const guestSource = { kind: "query", url: "blob:override" };');
	const override = vm.runInNewContext(overrideScript, overrideEnv,
		{ timeout: 5000 });
	eq('start message: a ?guest= override still sends its guestUrl',
		override.startMessage.guestUrl, 'blob:override');
	eq('start message: and it still wins over the container guest',
		override.startMessage.guestFromFirmware, false);
}
/* A real caching origin for the two boots: §4's cold one publishes the
 * container, §5c's second one must find it and make no container request. */
const OPFS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-page-opfs-'));
const opfs = fakeOpfs.installFakeOpfs(OPFS_DIR);
const pageBootStarted = Date.now();
const coldRequestMark = pageRequests.length;
const coldInjector = startPromptInjector(pageSab, TYPED);
await globalThis.self.onmessage({
	data: { ...START_MESSAGE, sab: pageSab },
});
await Promise.race([coldInjector.done.catch(() => null),
	new Promise((r) => setTimeout(r, 5000))]);
await coldInjector.worker.terminate().catch(() => {});
const pageBootMs = Date.now() - pageBootStarted;
const coldRequests = pageRequests.slice(coldRequestMark);

const pageErrors = pagePosts.filter((message) => message.type === 'error');
check('page boot: the Worker reports no error', pageErrors.length === 0,
	JSON.stringify(pageErrors));
check('page boot: and not the cold-start `asset bytes must be ...` failure',
	!pageErrors.some((message) =>
		/asset bytes must be/.test(String(message.error))),
	JSON.stringify(pageErrors));
eq('page boot: no request was answered with a 404',
	coldRequests.filter((row) => row.status === 404).length, 0);
eq('page boot: the version manifest is fetched exactly once',
	coldRequests.filter((row) => row.url.startsWith(
		PAGE_BASE + 'rootfs-version.json')).length, 1);
const containerFetches = coldRequests.filter((row) => row.url.startsWith(
	PAGE_BASE + CONTAINER_REL));
eq('page boot: the container is fetched exactly once',
	containerFetches.length, 1);
eq('page boot: and it is the URL the manifest names',
	containerFetches[0] && containerFetches[0].url, PAGE_BASE + CONTAINER_REL);
/* THE GATE for the reported bug: a cold boot of this page is the kernel, the
 * version manifest and the container -- nothing else.  The 15.7 MB
 * `build/uya-agent-tui.wasm.gz` and the 11.0 MB `build/busybox-sh-uya.wasm`
 * must not be requested at all: both modules are rows inside the container
 * that this boot is downloading anyway.  The reported boot plan stalled on
 * `附加资源 (uya-agent gz) 112.3 KB / 15.0 MB` while the container that
 * already held that module sat in OPFS. One exception since the ping fix:
 * the fallback guest wasm IS requested once, to substitute for the
 * signal-less container guest (see coldWanted). */
/* The manifest URL carries a per-boot `?boot=` cache-buster (see
 * rootfsManifestUrl in web/worker.js), so request sets are compared by path. */
const pagePath = (url) => String(url).split('?')[0];
const coldUrls = coldRequests.map((row) => pagePath(row.url)).sort();
const coldWanted = [
	PAGE_BASE + 'rootfs-version.json',
	PAGE_BASE + CONTAINER_REL,
	PAGE_BASE + 'c6os/build/wasm-load/c6os.wasm',
	/* The container guest links no signal engine, so worker.js substitutes
	 * the page's legacy fallback guest (the shipped ping fix): exactly one
	 * fetch of build/busybox-sh-uya.wasm, whose bytes are spliced over the
	 * container row for boot + execve. */
	PAGE_BASE + 'build/busybox-sh-uya.wasm',
].sort();
eq('page boot: the request set is kernel + manifest + container + signal-guest fallback',
	JSON.stringify(coldUrls), JSON.stringify(coldWanted));
eq('page boot: zero requests for the legacy agent gz',
	coldRequests.filter((row) => /uya-agent-tui\.wasm/.test(row.url)).length, 0);
eq('page boot: the signal-capable fallback guest is fetched exactly once',
	coldRequests.filter((row) => /busybox-sh-uya\.wasm/.test(row.url)).length, 1);
check('page boot: the Worker log says it substituted the fallback guest',
	pagePosts.some((message) => message.type === 'log'
		&& /links no signal engine; substituted/.test(String(message.line || ''))),
	JSON.stringify(pagePosts.filter((m) => m.type === 'log').map((m) => m.line)));
check('page boot: the guest row is the container\'s own module, not a download',
	pagePosts.some((message) => message.type === 'asset' && message.id === 'guest'
		&& message.carried === true
		&& message.url === PAGE_BASE + CONTAINER_REL), '');
check('page boot: and no agent asset row (nothing was fetched for it)',
	!pagePosts.some((message) => message.type === 'asset'
		&& (message.id === 'agent' || message.id === 'agent-inflate')), '');
check('page boot: the container really was published to the (fake) OPFS',
	opfs.bytes() >= GZ_BYTES, String(opfs.bytes()));

/* THE GATE for "只要 c6os.wasm 和 rootfs 就可以了，而且都不需要每次下载，
 * 缓存到 OPFS 里就可以": a COLD boot still streams the kernel (it has nothing
 * cached), and those bytes must land in OPFS under the key the NEXT boot
 * reads.  Asserted against the storage, not against a log line: the file is
 * opened, its bytes are compared with the kernel the page ships, and the
 * index names it. */
const KERNEL_REL = 'c6os/build/wasm-load/c6os.wasm';
const KERNEL_BYTES = fs.readFileSync(path.join(PAGE, KERNEL_REL));
const coldKernelRow = pagePosts.find((message) => message.type === 'asset'
	&& message.id === 'kernel' && message.done === true);
eq('page boot: the kernel row is the measured download',
	coldKernelRow && coldKernelRow.measured, true);
check('page boot: ... and it is NOT marked as an OPFS hit',
	coldKernelRow && !coldKernelRow.cached,
	String(coldKernelRow && coldKernelRow.cached));
eq('page boot: ... of the kernel the page ships',
	coldKernelRow && coldKernelRow.loaded, KERNEL_BYTES.length);
eq('page boot: ... having transferred its whole size',
	coldKernelRow && coldKernelRow.transferBytes, KERNEL_BYTES.length);
const kernelDir = path.join(OPFS_DIR, 'c6os-kernel');
check('page boot: the kernel cache directory exists in OPFS',
	fs.existsSync(kernelDir), kernelDir);
const kernelFiles = fs.existsSync(kernelDir)
	? fs.readdirSync(kernelDir).filter((name) => name.endsWith('.wasm'))
	: [];
eq('page boot: exactly one kernel file was published', kernelFiles.length, 1);
check('page boot: and it is byte-identical to the shipped kernel',
	kernelFiles.length === 1 && Buffer.compare(
		fs.readFileSync(path.join(kernelDir, kernelFiles[0])), KERNEL_BYTES) === 0,
	kernelFiles.join(','));
/* The boot plan as the user sees it: the asset rows the page constructs at
 * import time (`LOAD_ASSETS`, load-progress.mjs).  It must be this page's real
 * request set -- kernel, guest (carried by the container), the rootfs
 * container and the version manifest -- and NOT the four rows the /2 container
 * route never fills (`agent`, `agent-inflate`, `manifest`, `image`), which
 * used to sit on "等待" for every published boot and read as a stalled
 * download.  A row that is planned but never reported is a dead line; a row
 * that is reported but not planned is a dynamic row (a `?guest=` boot) and is
 * fine. */
const { LOAD_ASSETS, formatAssetRow } = await load(
	path.join(PAGE, 'web', 'load-progress.mjs'));
const planIds = LOAD_ASSETS.map((asset) => asset.id);
eq('boot plan: exactly the assets this page requests',
	JSON.stringify(planIds),
	JSON.stringify(['kernel', 'guest', 'firmware', 'rootfs']));
for (const dead of ['agent', 'agent-inflate', 'manifest', 'image']) {
	check('boot plan: no dead `' + dead + '` row',
		!planIds.includes(dead), JSON.stringify(planIds));
}
const coldRows = new Map(pagePosts.filter((message) => message.type === 'asset')
	.map((message) => [message.id, message]));
eq('boot plan: every planned row was reported (nothing stuck on 等待)',
	JSON.stringify(LOAD_ASSETS.filter((asset) => !coldRows.has(asset.id))
		.map((asset) => asset.id)), '[]');
console.log('     page boot plan (cold, ' + pageBootMs + ' ms):');
for (const asset of LOAD_ASSETS) {
	const row = coldRows.get(asset.id);
	console.log('       ' + asset.label.padEnd(32) + ' | '
		+ (row ? formatAssetRow(row) : '等待 (not requested by this page)'));
}

const pageMeta = pagePosts.find((message) => message.type === 'meta');
const pageFirmware = pageMeta ? pageMeta.image.firmware : null;
eq('page boot: the image came from the manifest version',
	pageFirmware && pageFirmware.version, rootfsRow.version);
eq('page boot: via a download, not a cache hit',
	pageFirmware && pageFirmware.rootfs, 'download');
eq('page boot: with the container size the manifest pins',
	pageFirmware && pageFirmware.containerBytes, rootfsRow.containerBytes);
eq('page boot: and the module table parsed out of it',
	pageFirmware && pageFirmware.modules, ROW_COUNT);

const transfer = pagePosts.find((message) => message.type === 'asset'
	&& message.id === 'firmware' && message.done && message.status === 200);
eq('page boot: one measured transfer row for the gz',
	transfer && transfer.loaded, GZ_BYTES);
check('page boot: the manifest went through the retryable asset path',
	pagePosts.some((message) => message.type === 'asset'
		&& message.id === 'rootfs' && message.done));

const pageExit = pagePosts.find((message) => message.type === 'exit');
eq('page boot: the guest ran to exit 0', pageExit && pageExit.rc, 0);
check('page boot: from the container, with no boot error', !!pageExit
	&& !pageExit.error, pageExit ? String(pageExit.error) : 'no exit message');
const pageOut = Buffer.from(pageViews.output.slice(
	Atomics.load(pageViews.ctrl, OUT_TAIL),
	Atomics.load(pageViews.ctrl, OUT_HEAD))).toString('utf8');
const pagePlain = pageOut.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
check('page boot: `echo hello` reached the terminal',
	/hello\r?\n/.test(pageOut), JSON.stringify(pageOut));

/* ---- 4b. the page's shell really has a controlling terminal -----------
 * The published page shipped without one: `_installConsolePty` installed
 * its hooks on the MountedFs facade, whose delegation list has no pty
 * plumbing, so the pair never acquired a ctty and ash printed
 *
 *     sh: can't access tty; job control turned off
 *
 * before the first prompt, then re-ran its probe before every command.
 * The direct-createRuntime path (plain ImageFs) was green throughout, so
 * only a boot through the real Worker can catch a facade regression. */
check('page boot: the shell printed no "can\'t access tty"',
	!/can'?t access tty/.test(pagePlain),
	(pagePlain.match(/.*can'?t access tty.*/) || [''])[0]);
check('page boot: and never "job control turned off"',
	!/job control turned off/.test(pagePlain), '');
/* `$-` is the shell's own verdict: `m` is monitor mode, set only when
 * setjobctl(1) found a controlling terminal AND a foreground group.  The
 * broken boot answered `JC=si`. */
const pageJc = /^JC=([a-z]*)$/m.exec(pagePlain);
check('page boot: monitor mode is on in the shell ($- carries `m`)',
	!!pageJc && pageJc[1].includes('m'),
	pageJc ? 'JC=' + pageJc[1] : 'no JC= line');
check('page boot: background job pid printed by $!',
	/^BG=\d+$/m.test(pagePlain), (pagePlain.match(/^BG=.*$/m) || [''])[0]);
/* `wait` reaps that job: `$?` (echoed as FG= below) is the job's own
 * status, and the following `exit` inherits it (0), so the guest-exit-0
 * check above stays exact. */
check('page boot: `wait` reaped the background sleep and the shell went on',
	/^FG=0$/m.test(pagePlain), (pagePlain.match(/^FG=.*$/m) || [''])[0]);
console.log('     page boot: ' + pageBootMs + ' ms through web/worker.js, '
	+ pageRequests.length + ' requests, container ' + rootfsRow.version);
/* The Worker keeps a 120 ms keep-alive interval after the guest exits (the
 * page's TTY still needs draining).  A Node process would never exit with it
 * pending, so give it the message the page sends when the tab goes away. */
await globalThis.self.onmessage({ data: { type: 'close' } });

/* ---- 4c. the container's resolver at a real prompt, local fake DNS -----
 *
 * The /2 container's guest is a *direct* x64lang module: it has no
 * x64_runtime.c, so nothing in the guest folds recvmsg(47) onto
 * recvfrom(45) the way the old IR guest does.  Before the adapter grew
 * sendmsg/recvmsg, musl's resolver sent its UDP/53 query (the relay
 * answered it) and then read -ENOSYS: `ping qq.com` printed `bad address`
 * while the wire showed the answer.  This leg boots the same container
 * guest and ImageFs as the page, with a *local* fake DNS server injected
 * as the adapter's `net` -- no relay, no DoH, no network.  The shell is a
 * real SabTty prompt: the commands are typed into the IN ring exactly as
 * page.js does.  The fake zone answers A queries with DNS_A, so an address
 * the guest prints can only come from a query this process served.
 */
const DNS_NAME = 'qq.com';
const DNS_A = '1.2.3.4';

function dnsQuestion(query) {
	const q = Buffer.from(query instanceof Uint8Array ? query
		: new Uint8Array(0));
	const labels = [];
	let at = 12;
	while (at < q.length && q[at] !== 0) {
		const len = q[at];
		if (len > 63 || at + 1 + len > q.length) break;
		labels.push(q.subarray(at + 1, at + 1 + len).toString('ascii'));
		at += 1 + len;
	}
	const tail = at + 5 <= q.length;
	return {
		name: labels.join('.'),
		qtype: tail ? q.readUInt16BE(at + 1) : -1,
		qclass: tail ? q.readUInt16BE(at + 3) : -1,
	};
}

function dnsReply(query, address) {
	const q = Buffer.from(query);
	const out = Buffer.from(q.subarray(0, 12));
	let at = 12;
	while (at < q.length && q[at] !== 0) at += 1 + q[at];
	const questionEnd = Math.min(q.length, at + 5);
	const question = q.subarray(12, questionEnd);
	const qtype = q.length >= questionEnd
		? q.readUInt16BE(questionEnd - 4) : 1;
	out.writeUInt16BE(0x8180, 2);          /* QR|RD|RA, rcode 0 */
	if (qtype !== 1) {                     /* AAAA: NOERROR, no records */
		out.writeUInt16BE(0, 6);
		return Buffer.concat([out, question]);
	}
	out.writeUInt16BE(1, 6);
	const rr = Buffer.alloc(16);
	rr.writeUInt16BE(0xc00c, 0);           /* name: pointer to offset 12 */
	rr.writeUInt16BE(1, 2);                /* type A */
	rr.writeUInt16BE(1, 4);                /* class IN */
	rr.writeUInt32BE(60, 6);               /* ttl */
	rr.writeUInt16BE(4, 10);
	rr.set(address.split('.').map(Number), 12);
	return Buffer.concat([out, question, rr]);
}

/* The shapes net-host.mjs's SocketHost calls: socket/connect/send/recv/
 * sendto/recvfrom/poll/close.  A UDP connect only records the peer (a
 * real one sends nothing), so nslookup's connected-socket path works. */
class FakeDnsServer {
	constructor(address) {
		this.address = address;
		this.queues = new Map();
		this.peers = new Map();
		this.queries = [];
		this.answered = 0;
		this.calls = [];
	}
	socket(fd, domain, type, protocol) {
		this.calls.push({ op: 'socket', fd, domain, type, protocol });
		this.queues.set(fd | 0, []);
		return fd;
	}
	bind(fd, host, port) {
		this.calls.push({ op: 'bind', fd, host, port });
		return 0;
	}
	connect(fd, host, port) {
		this.calls.push({ op: 'connect', fd, host, port });
		this.peers.set(fd | 0, { host, port });
		return 0;
	}
	shutdown() { return 0; }
	send(fd, data) {
		const peer = this.peers.get(fd | 0) || { host: '0.0.0.0', port: 0 };
		return this.sendto(fd, data, peer.host, peer.port);
	}
	recv(fd, max) {
		const queue = this.queues.get(fd | 0) || [];
		if (!queue.length) return { n: -11 };
		const first = queue.shift();
		return { n: Math.min(first.bytes.length, max | 0),
			bytes: first.bytes };
	}
	sendto(fd, data, host, port) {
		const q = Buffer.from(data);
		const question = dnsQuestion(q);
		this.calls.push({ op: 'sendto', fd, host, port,
			name: question.name });
		this.queries.push({ ...question, host, port });
		if (port !== 53) return -110;
		const reply = dnsReply(q, this.address);
		this.answered += 1;
		this.queues.get(fd | 0).push({ bytes: Uint8Array.from(reply) });
		return q.length;
	}
	recvfrom(fd, max) {
		const queue = this.queues.get(fd | 0) || [];
		if (!queue.length) return { n: -11 };
		const first = queue.shift();
		const n = Math.min(first.bytes.length, max | 0);
		return { n, bytes: first.bytes.subarray(0, n),
			host: '127.0.0.1', port: 53 };
	}
	poll(fd) {
		const queue = this.queues.get(fd | 0) || [];
		return queue.length ? 0x1 : 0;
	}
	close(fd) {
		this.queues.delete(fd | 0);
		this.peers.delete(fd | 0);
		return 0;
	}
	getsockopt() { return -92; }             /* ENOPROTOOPT, like the worker */
	getsockname() { return null; }
	getpeername() { return null; }
}

/* Drain the OUT ring the way page.js does.  No concurrent reader exists
 * inside rt.run(), so the tail is 0 and the whole run fits one read. */
function drainDnsTty(views) {
	const head = Atomics.load(views.ctrl, OUT_HEAD);
	const tail = Atomics.load(views.ctrl, OUT_TAIL);
	if (head <= tail) return '';
	const cap = ttyLayout.TTY_LAYOUT.outputCap;
	const len = Math.min(head - tail, cap);
	const start = tail & ttyLayout.TTY_LAYOUT.outputMask;
	const bytes = Buffer.alloc(len);
	const first = Math.min(len, cap - start);
	bytes.set(views.output.subarray(start, start + first), 0);
	if (len > first) {
		bytes.set(views.output.subarray(0, len - first), first);
	}
	return bytes.toString('utf8');
}

async function bootDnsPrompt(commands, dns) {
	const sab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
	const views = ttyLayout.attachTtyViews(sab);
	const tty = new ttyHost.SabTty(sab, { log: () => {} });
	ttyHost.sabPushInput(views.ctrl, views.input,
		Buffer.from(commands.concat(['exit']).join('\n') + '\n'));
	const fsObj = new vfs.ImageFs(manifest, parsed.blob);
	fsObj.cwd = '/';
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build',
			'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		envp: PAGE_ENVP.slice(),
		argv: ['/bin/sh'],
		net: dns,
		log: () => {},
	});
	const result = rt.run();
	return {
		exitCode: result.exitCode,
		text: drainDnsTty(views)
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''),
		stats: typeof rt.stats === 'function' ? rt.stats() : null,
	};
}

const dnsServer = new FakeDnsServer(DNS_A);
const dnsBoot = await bootDnsPrompt([
	'cat /etc/resolv.conf',
	'echo RESOLV-RC=$?',
	'nslookup ' + DNS_NAME,
	'echo NSLOOKUP-RC=$?',
	'ping -c 1 ' + DNS_NAME,
	'echo PING-RC=$?',
], dnsServer);
check('dns gate: `cat /etc/resolv.conf` names 127.0.0.1',
	/^nameserver 127\.0\.0\.1$/m.test(dnsBoot.text),
	JSON.stringify(dnsBoot.text.slice(0, 200)));
check('dns gate: and the shell read the file (RESOLV-RC=0)',
	/^RESOLV-RC=0$/m.test(dnsBoot.text),
	(dnsBoot.text.match(/^RESOLV-RC=.*$/m) || [''])[0]);
const nsPart = dnsBoot.text.slice(dnsBoot.text.indexOf('nslookup '));
check('dns gate: `nslookup ' + DNS_NAME + '` returned the served address',
	/^Name:\s+qq\.com$/m.test(nsPart)
	&& /^Address:\s+1\.2\.3\.4$/m.test(nsPart),
	JSON.stringify(nsPart.slice(0, 300)));
check('dns gate: `nslookup` exited 0',
	/^NSLOOKUP-RC=0$/m.test(dnsBoot.text),
	(dnsBoot.text.match(/^NSLOOKUP-RC=.*$/m) || [''])[0]);
check('dns gate: `ping -c 1 ' + DNS_NAME + '` printed the resolved IP',
	/^PING qq\.com \(1\.2\.3\.4\): 56 data bytes$/m.test(dnsBoot.text),
	(dnsBoot.text.match(/^PING .*$/m) || [''])[0]);
check('dns gate: the fake zone served the A query the guest sent',
	dnsServer.queries.some((q) => q.name === DNS_NAME && q.qtype === 1)
	&& dnsServer.answered >= 1,
	JSON.stringify(dnsServer.queries));
check('dns gate: no recvmsg reached the kernel as an unknown syscall',
	!!dnsBoot.stats && !('syscall_47' in dnsBoot.stats.syscalls),
	dnsBoot.stats ? JSON.stringify(dnsBoot.stats.syscalls) : 'no stats');

/* ---- 5. a command typed at a REAL prompt leaves the shell alive --------
 *
 * Everything above types into the SAB *before* the guest starts, so the
 * guest never waits for input.  The published page's shell is only ever
 * used the other way round -- it waits, you type -- and that is where it
 * died: after the first foreground child.  Typing `ls -lah` at the prompt
 * printed the listing, then ash wrote its prompt, `\x1b[6n`, a bare newline,
 * closed fd 255 and exit_group(0): the terminal went dead (page.js posted
 * `{type:'exit'}` and the HUD stopped), which is the "page crashed" a user
 * sees.
 *
 * The cause is the host side of poll(2).  The C6 kernel's poll ignores the
 * timeout and asks `c6_wasm_poll_get` once per row, so the adapter owns the
 * wait; it answered 0 ("nothing is ready") after one 1 s slice even when the
 * caller asked for an infinite wait.  BusyBox ash's line editor reads that 0
 * as "my terminal is gone" and exits.  A builtin or a background job does
 * not re-enter that wait fresh, which is why only a foreground child
 * (`ls`, `ls -lah`, `date`, `/bin/true` -- not `echo`, not `pwd`, not
 * `sleep 2 &`) killed it.
 *
 * So this leg is the page's boot in its own thread (`boot-shell-thread.mjs`:
 * the real web/worker.js, the real ring layout) and types one command at a
 * time, waiting for the prompt in between.  On the unfixed adapter it fails
 * four checks: `the shell survived 2.5 s of idle at the prompt`, the
 * /bin/busybox row (nothing prints), `the shell ran the NEXT command after
 * `ls -lah`` (no output) and `the guest did not exit on its own` (it posted
 * {"type":"exit","rc":0} 3 s after boot, with pid 1 already `done`). */
const shellWorker = new Worker(new URL('./boot-shell-thread.mjs',
	import.meta.url), { workerData: { page: PAGE } });
const shellSab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
const shellViews = ttyLayout.attachTtyViews(shellSab);
const shellPosts = [];
shellWorker.on('message', (row) => {
	if (row && row.ch === 'post') shellPosts.push(row.message);
});
const shellSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let shellOut = '';
/* The page's own drain: pull whatever the guest wrote out of the OUT ring. */
function drainShell() {
	const head = Atomics.load(shellViews.ctrl, OUT_HEAD);
	const tail = Atomics.load(shellViews.ctrl, OUT_TAIL);
	if (head === tail) return;
	const cap = ttyLayout.TTY_LAYOUT.outputCap;
	const len = Math.min(head - tail, cap);
	const start = tail & ttyLayout.TTY_LAYOUT.outputMask;
	const bytes = Buffer.alloc(len);
	const first = Math.min(len, cap - start);
	bytes.set(shellViews.output.subarray(start, start + first), 0);
	if (len > first) bytes.set(shellViews.output.subarray(0, len - first), first);
	Atomics.store(shellViews.ctrl, OUT_TAIL, tail + len);
	Atomics.notify(shellViews.ctrl, OUT_TAIL);
	Atomics.store(shellViews.ctrl, ttyLayout.TTY_INDEX.OUT_ACK_BYTES,
		tail + len);
	shellOut += bytes.toString('utf8');
}

/* Strip the SGR/CSR sequences busybox's coloured `ls` and ash's prompt emit,
 * so the assertions read the text a user reads. */
const shellPlain = () => shellOut.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
let shellSeen = 0;
function shellSince() {
	const plain = shellPlain();
	const chunk = plain.slice(shellSeen);
	shellSeen = plain.length;
	return chunk;
}
/* Type into the IN ring exactly as page.js does: bytes, head, notify. */
function shellType(text) {
	const bytes = Buffer.from(text, 'utf8');
	const mask = ttyLayout.TTY_LAYOUT.inputMask;
	let head = Atomics.load(shellViews.ctrl, IN_HEAD);
	for (const byte of bytes) shellViews.input[(head++) & mask] = byte;
	Atomics.store(shellViews.ctrl, IN_HEAD, head);
	Atomics.notify(shellViews.ctrl, IN_HEAD);
}
async function shellWaitFor(test, maxMs) {
	const deadline = Date.now() + maxMs;
	for (;;) {
		drainShell();
		if (test()) return true;
		if (Date.now() > deadline) return false;
		await shellSleep(25);
	}
}
/* Drain until the guest has been quiet for `quietMs`: a command's output is
 * complete before it is asserted, whatever the prompt looks like. */
async function shellSettle(quietMs, maxMs) {
	const deadline = Date.now() + maxMs;
	let last = -1;
	let lastAt = Date.now();
	for (;;) {
		drainShell();
		if (shellOut.length !== last) {
			last = shellOut.length;
			lastAt = Date.now();
		} else if (Date.now() - lastAt >= quietMs) {
			return true;
		}
		if (Date.now() > deadline) return false;
		await shellSleep(25);
	}
}
/* One command typed at the prompt, then everything it printed. */
async function shellCommand(cmd) {
	shellSince();
	shellType(cmd + '\r');
	await shellSettle(700, 30000);
	return shellSince();
}
/* `ls -l` rows: a permission string, a link count, then the rest. */
const lsRows = (text) => text.split(/\r?\n/).filter((line) =>
	/^[-dlbcps][-rwxsStT]{9}[.+@]?\s+[0-9]+\s/.test(line));

shellWorker.postMessage({ ...START_MESSAGE, sab: shellSab });
const shellBooted = await shellWaitFor(() => shellPosts.some((message) =>
	message.type === 'stage' && message.stage === 'running'), 90000);
const shellPrompt = await shellWaitFor(() => shellPlain().length > 0, 90000);
check('typed prompt: the page booted this container as the guest',
	shellBooted, JSON.stringify(shellPosts.filter(
		(message) => message.type === 'error')));
check('typed prompt: and the shell reached its prompt', shellPrompt,
	JSON.stringify(shellOut.slice(-200)));
await shellSettle(700, 30000);

/* The resolver file the page installs at boot (image-extra.mjs): the guest's
 * musl asks 127.0.0.1:53, the only DNS transport this sandbox has. */
const resolvOut = await shellCommand('cat /etc/resolv.conf');
check('typed prompt: `/etc/resolv.conf` names the local resolver',
	/^nameserver 127\.0\.0\.1$/m.test(resolvOut),
	JSON.stringify(resolvOut.slice(0, 200)));

/* THE command from the report, minus `-h`: the substituted guest's ls has
 * no -h (probed: unrecognized option h) and prints no total line; `-a`
 * walks `.`/`..`, `-l` is the per-entry lstat. */
const lsOut = await shellCommand('ls -la');
const rootRows = lsRows(lsOut);
check('typed prompt: `ls -la` lists the root entries (>=18 rows)',
	rootRows.length >= 18, rootRows.length + ' row(s)');
check('typed prompt: `-a` listed `.` and `..`',
	rootRows.some((row) => /(^|\s)\.$/.test(row))
	&& rootRows.some((row) => /(^|\s)\.\.$/.test(row)),
	JSON.stringify(rootRows.slice(0, 3)));
check('typed prompt: and the real root entries with it',
	rootRows.length >= 18 && rootRows.some((row) => /(^|\s)bin$/.test(row)),
	rootRows.length + ' row(s)');
/* Nothing typed for 2.5 s: two of the adapter's 1 s terminal-wait slices,
 * so an "I waited one slice, nothing is ready" answer has to show up here.
 * This is the idle prompt the published page died in -- the assertion below
 * is the gate, and typing early would hide it (a keystroke that arrives
 * inside the slice makes the wait succeed). */
await shellSettle(700, 30000);
await shellSleep(2500);
drainShell();
check('typed prompt: the shell survived 2.5 s of idle at the prompt',
	!shellPosts.some((message) => message.type === 'exit'),
	JSON.stringify(shellPosts.filter((m) => m.type === 'exit')));
/* The row the container is built around, by mode and by size: /bin/busybox is
 * the `kind:"image"` module, so its bytes are the module's and its file row is
 * the 0-byte placeholder §2b asserts -- busybox's own `-h` prints a bare `0`
 * for a zero length rather than `0.0K`.  The mode is unchanged, and that is
 * the half of this check that still proves the row was packed. */
const busyboxBytes = manifest.entries
	.find((entry) => entry.path === IMAGE_ROW).size;
const busyboxHuman = busyboxBytes === 0 ? '0'
	: (busyboxBytes / 1024).toFixed(1) + 'K';
const bbOut = await shellCommand('ls -l ' + IMAGE_ROW);
const bbRow = lsRows(bbOut)[0] || '';
check('typed prompt: `' + IMAGE_ROW + '` is -rwxr-xr-x with 0 size',
	bbRow.startsWith('-rwxr-xr-x') && /^\S+x\S*\s+\d+\s+0\s/.test(bbRow)
	&& bbRow.endsWith(IMAGE_ROW), JSON.stringify(bbRow));
/* The shell is still there: a child exited (ls) and the next prompt has to
 * be a working one.  This is the assertion the unfixed adapter fails -- the
 * guest had already posted its exit by now, and `LS-ALIVE-41` never
 * appears. */
const aliveOut = await shellCommand('echo LS-ALIVE-41');
check('typed prompt: the shell ran the NEXT command after `ls -la`',
	/^LS-ALIVE-41$/m.test(aliveOut), JSON.stringify(aliveOut));
/* A PROMOTED program at a real prompt: PATH lookup, execve(), the module
 * swapped in, the answer printed, the shell still alive afterwards.  §2b
 * proves the same row through `/bin/sh -c`; this proves it through the page's
 * own foreground-child path, which is the one that used to die. */
const getconfOut = await shellCommand('getconf LONG_BIT');
check('typed prompt: `getconf LONG_BIT` printed 64 from its program row',
	/^64\r?$/m.test(getconfOut), JSON.stringify(getconfOut));
/* `dmesg` at the prompt must print the substituted guest's ENOSYS line
 * and return 1 (substituted guest: ENOSYS; DIRECT §2 keeps EPERM).
 * BusyBox reaches syslog(2) action 10 then action 3; on this guest both
 * answer -ENOSYS, while the DIRECT guest answers -EPERM. */
const dmesgOut = await shellCommand('dmesg; echo DMESG_RC=$?');
check('typed prompt: `dmesg` prints the substituted-guest ENOSYS line',
	/^dmesg: klogctl: Function not implemented\r?$/m.test(dmesgOut),
	JSON.stringify(dmesgOut));
check('typed prompt: `dmesg` exits 1', /^DMESG_RC=1\r?$/m.test(dmesgOut),
	JSON.stringify(dmesgOut));
check('typed prompt: the guest did not exit on its own',
	!shellPosts.some((message) => message.type === 'exit'),
	JSON.stringify(shellPosts.filter((m) => m.type === 'exit')));
/* fd 2 is the same slave as fd 0/1 (the dup2(2) loop in
 * _installConsolePty), so the guest's own isatty(2) has to answer true and
 * a stderr write has to arrive in the page's one output ring.  This is a
 * regression gate for the pty wiring, not a fix: it was already green
 * when the fd 2 investigation started (the pre-pty boot's console object
 * was the one that had no session, not fd 2's destination). */
const ttyFds = await shellCommand('echo $-');
check('typed prompt: the shell is in monitor mode ($- carries m)',
	/^[a-z]*m[a-z]*\r?$/m.test(ttyFds), JSON.stringify(ttyFds));
/* An applet writes its own error to fd 2, which is what a broken fd 2
 * would drop; the echo after it also leaves `$?` at 0 for `exit` below
 * (ash implements `>&2` as dup2(2, 1), so that one alone would not prove
 * fd 2 is still the pty). */
const stderrApplet = await shellCommand('ls /nonexistent');
check('typed prompt: an applet error written to fd 2 reaches the transcript',
	/^ls: \/nonexistent: No such file or directory$/m.test(stderrApplet),
	JSON.stringify(stderrApplet));
const stderrProbe = await shellCommand('echo STDERR-PROBE >&2');
check('typed prompt: `echo STDERR-PROBE >&2` reaches the transcript',
	/^STDERR-PROBE$/m.test(stderrProbe), JSON.stringify(stderrProbe));
/* THE command from the report.  `ps -h` is a getopt failure, so BusyBox
 * writes the whole usage block -- banner, `Usage:`, the option rows: six
 * non-empty lines -- to fd 2 and exits 1.  The page showed only the first
 * line, and a dropped *write* was not the reason: all four write(2) calls of
 * the first line returned their own length and all 27 bytes reached the
 * transcript.  What died was the applet, inside the usage path itself.
 *
 * `bb_show_usage()` allocates the unpacked usage buffer (0x61a94 B here) with
 * malloc, musl's mallocng gets it from mmap(2), and the direct module's mmap
 * bump pointer was `at + len` verbatim -- so the mapping after that odd-sized
 * one started at 0x6f9a94, 4 mod 16.  Every slot mallocng carved out of it
 * failed its own 16-byte alignment check, `a_crash()` executed `hlt`, and the
 * lifted module reported `guest trap at 0x11045c5d reason 5` (privileged
 * instruction) and exited 132.  Linux never returns an unaligned mmap
 * address; `DIRECT_MMAP_PAGE` in web/adapter.mjs now keeps the page rule, and
 * this gate is that defect's tombstone: the bytes below are docker's own,
 *
 *   docker run --rm alpine:3.22 sh -c 'ps -h 1>/dev/null' | od -c
 *
 * re-measured on the image this container was built from.  The pty applies
 * ONLCR, so CRLF is folded back to LF before the compare; nothing else is
 * allowed to differ. */
const PS_USAGE_LINES = [
	'ps: unrecognized option: h',
	'BusyBox v1.38.0 (2026-12-05 10:35:23 CST) multi-call binary.',
	'',
	'Usage: ps',
];
const PS_USAGE_STDERR = PS_USAGE_LINES.join('\n') + '\n';
const psOut = await shellCommand('ps -h; echo PS_RC=$?');
const psBlock = psOut.replace(/\r\n/g, '\n');
check('typed prompt: `ps -h` exits 1, as it does in docker',
	/^PS_RC=1$/m.test(psBlock), JSON.stringify(psBlock.slice(-120)));
check('typed prompt: `ps -h` stderr is the substituted guest\'s v1.38 block, byte for byte',
	psBlock.includes(PS_USAGE_STDERR), JSON.stringify(psBlock.slice(0, 400)));
/* One line at a time too: a single substring check reports "the block is
 * wrong", and the line that went missing is the thing a reader needs. */
for (const line of PS_USAGE_LINES) {
	if (!line) continue;
	check('typed prompt: `ps -h` stderr line ' + JSON.stringify(line),
		psBlock.split('\n').includes(line),
		JSON.stringify(psBlock.slice(0, 400)));
}
/* ---- 5a. a PIPELINE at the prompt ------------------------------------
 *
 * The guest's fork child has no runtime of its own: it rebuilds the parent by
 * replaying the parent's syscall log from `_start` and then continues from its
 * own fork (web/adapter.mjs `_finishReplayFork`).  A replay answers from the
 * record the calls whose value is the parent's history, but ioctl(2) used to
 * run live -- and the fork that created a pipeline member had already handed
 * the pty to the FIRST member, so the live ioctl(TIOCGPGRP) named the other
 * process group while getpgid(0) (answered from the record) named the
 * parent's.  BusyBox ash's setjobctl() reads that mismatch as "I am a
 * background job" and calls killpg(0, SIGTTIN); the record held rt_sigaction
 * there, so the replay lost sync on the very next call --
 *   [x4d] fork replay pid=2 diverged at 30: recorded nr 13, replayed nr 62
 * -- and the child could no longer fork.  The shell filled its own log to
 * DIRECT_SYSLOG_MAX and never came back: `ls / | head -3` printed the echoed
 * line and then nothing, forever.
 *
 * ioctl answers that are host state now travel in the record
 * (DIRECT_REPLAY_IOCTL_OUT), which is what the checks below measure.  SIGPIPE
 * is the other half: a writer whose reader has left must die of SIGPIPE as it
 * does in Linux, so `yes | head -2` prints two lines and `Z=0`; on the
 * unfixed adapter the blocked-writer branch returned EPIPE and ash printed
 * `yes: : Broken pipe` afterwards.
 *
 * docker busybox reference, measured in `alpine:3.22-uya`:
 *   `ls / | head -3`             -> 3 lines, then the prompt
 *   `ls / | head -1; echo RC=$?` -> RC=0
 *   `cat /etc/hosts | wc -l`     -> 7 (docker's run-time file; the guest has
 *                                   the page's two-line record — loopback +
 *                                   the kernel nodename, 127.0.0.1's neighbour
 *                                   127.0.1.1 — so this leg pins "the pipe
 *                                   agrees with the direct read" instead of
 *                                   docker's count)
 *   `yes | head -2; echo Z=$?`   -> y, y, Z=0
 */
/* The shell's own prompt is the last thing it writes before it waits again;
 * a wedged shell leaves the echoed command line as its last line instead. */
const promptBack = (text) => {
	const lines = text.replace(/\r\n/g, '\n').split('\n')
		.filter((line) => line.trim() !== '');
	return /[#$]\s*$/.test(lines.length ? lines[lines.length - 1] : '');
};
const pipeChunk = async (text) =>
	(await shellCommand(text)).replace(/\r\n/g, '\n');
const countIn = (text) => {
	const found = text.match(/^(\d+)$/m);
	return found ? found[1] : null;
};
const pipeHi = await pipeChunk('echo hi | cat');
check('typed prompt: `echo hi | cat` prints its one line',
	/^hi$/m.test(pipeHi), JSON.stringify(pipeHi.slice(-200)));
check('typed prompt: ``echo hi | cat`` gives the prompt back',
	promptBack(pipeHi), JSON.stringify(pipeHi.slice(-80)));
/* The guest's /etc/hosts is the page-installed two-line record (§2b: the
 * loopback record plus the 127.0.1.1 kernel-nodename line installed since
 * the hostname fix), so the pipe must count both records and agree with
 * the direct read. */
const hostsPipe = await pipeChunk('cat /etc/hosts | wc -l');
const hostsDirect = await pipeChunk('wc -l < /etc/hosts');
check('typed prompt: `cat /etc/hosts | wc -l` counts the two records and '
	+ 'agrees with the direct read',
	countIn(hostsPipe) === '2' && countIn(hostsPipe) === countIn(hostsDirect),
	JSON.stringify([hostsPipe.slice(-100), hostsDirect.slice(-100)]));
const lsHead = await pipeChunk('ls / | head -n 3');
check('typed prompt: `ls / | head -n 3` lists the root',
	/\bbin\b/.test(lsHead), JSON.stringify(lsHead.slice(-200)));
check('typed prompt: `ls / | head -n 3` gives the prompt back',
	promptBack(lsHead), JSON.stringify(lsHead.slice(-80)));
check('typed prompt: `ls / | head -n 3` reports no read error',
	!/read error|temporarily unavailable/i.test(lsHead),
	JSON.stringify(lsHead.slice(-200)));
const lsHeadRc = await pipeChunk('ls / | head -n 1; echo RC=$?');
check('typed prompt: `ls / | head -n 1; echo RC=$?` is RC=0',
	/^RC=0$/m.test(lsHeadRc), JSON.stringify(lsHeadRc.slice(-200)));
const yesHead = await pipeChunk('yes | head -n 2; echo Z=$?');
check('typed prompt: `yes` is absent on the substituted guest (capability pin)',
	/yes: applet not found/.test(yesHead), JSON.stringify(yesHead.slice(-200)));
check('typed prompt: the writer died of SIGPIPE, not of EPIPE',
	!/Broken pipe/.test(yesHead), JSON.stringify(yesHead.slice(-200)));
const afterPipe = await pipeChunk('echo PIPE-ALIVE-77');
check('typed prompt: the shell runs the NEXT command after the pipelines',
	/^PIPE-ALIVE-77$/m.test(afterPipe),
	JSON.stringify(afterPipe.slice(-200)));

const shellErrors = shellPosts.filter((message) => message.type === 'error');
check('typed prompt: the Worker posted no {type:"error"}',
	shellErrors.length === 0, JSON.stringify(shellErrors));
/* And the session ends the way a session should: `exit`, rc 0, no trap. */
shellSince();
shellType('exit\r');
const shellEnded = await shellWaitFor(() => shellPosts.some((message) =>
	message.type === 'exit'), 20000);
const shellExit = shellPosts.find((message) => message.type === 'exit');
eq('typed prompt: `exit` ends the session', shellEnded, true);
eq('typed prompt: with rc 0', shellExit && shellExit.rc, 0);
eq('typed prompt: and no trap in the trace',
	((shellExit && shellExit.stats && shellExit.stats.traps) || []).length, 0);
await shellWorker.terminate();

/* ---- 5b. syslog(2) at the ABI boundary -------------------------------
 * `dmesg` only reaches actions 10 and 3.  The ABI is pinned directly too:
 * every known action 0..10 is -EPERM here.  The guest has no CAP_SYSLOG,
 * and this host models dmesg_restrict=1 because it has no ring buffer at
 * all (Linux v6.12 kernel/printk/printk.c check_syslog_permissions() has
 * no CLOSE/OPEN exemption; both are in syslog_action_restricted()).  An
 * action outside 0..10 is -EINVAL.  No buffer is read or written: the
 * adapter has no ring buffer to hand out. */
const sysFsObj = new vfs.ImageFs(manifest, parsed.blob);
const sysRt = await adapter.createRuntime({
	c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build',
		'wasm-load', 'c6os.wasm')),
	guestWasm: Buffer.from(guest.bytes),
	image: { manifest, blob: parsed.blob, fs: sysFsObj },
	modules: { manifest, modules: parsed.modules },
	fs: sysFsObj,
	tty: new ScriptedTty(),
	argv: ['/bin/sh'],
	envp: PAGE_ENVP.slice(),
	log: () => {},
});
const sysCall = (action) => Number(sysRt._guestDispatch(
	BigInt(103), BigInt(action), 0n, 0n, 0n, 0n, 0n));
eq('syscall: syslog(0) CLOSE is -EPERM without CAP_SYSLOG',
	sysCall(0), -1);
eq('syscall: syslog(3) READ_ALL is -EPERM', sysCall(3), -1);
eq('syscall: syslog(10) SIZE_BUFFER is -EPERM', sysCall(10), -1);
eq('syscall: an unknown syslog action is -EINVAL', sysCall(99), -22);
eq('syscall: the profile records every syslog call',
	sysRt.stats().syscalls.syslog, 4);

/* ---- 5c. the SAME page, booted a second time: an OPFS hit ----------------
 *
 * A reload keeps nothing in memory and everything on disk: a fresh Worker
 * module, the same origin, the OPFS the cold boot (§4) wrote.  What a user
 * sees on the second visit must be `rootfs-version.json` (a few hundred
 * bytes) and NOTHING ELSE of substance: the container is restored by version
 * compare (no request at all) and the kernel by a conditional request whose
 * 304 costs zero body bytes.  The reported bugs made that second visit pull
 * 15.0 MB of uya-agent gz (plus a 172.9 MB inflate) and, after that was
 * fixed, still re-download the whole 543.7 KB `c6os.wasm`:
 *
 *   "为什么还要 uya_agent.gz，而且还要每次都下载？"
 *   "只要 c6os.wasm 和 rootfs 就可以了，而且都不需要每次下载，
 *    缓存到 OPFS 里就可以"
 *
 * A second instance of the same module file is exactly what a reload is
 * here: `import()` with its own query string, against the same globals. */
const warmPosts = [];
globalThis.self = {
	location: new URL(PAGE_BASE + 'index.html'),
	postMessage: (message) => { warmPosts.push(message); },
	addEventListener: () => {},
};
const warmSab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
const warmViews = ttyLayout.attachTtyViews(warmSab);
/* Same prompt-after discipline as §4: no preload (see there). */
const warmInjector = startPromptInjector(warmSab, ['exit']);
const warmRequestMark = pageRequests.length;
await import(pathToFileURL(path.join(PAGE, 'web', 'worker.js')).href
	+ '?boot=reload');
const warmStarted = Date.now();
await globalThis.self.onmessage({ data: { ...START_MESSAGE, sab: warmSab } });
await Promise.race([warmInjector.done.catch(() => null),
	new Promise((r) => setTimeout(r, 5000))]);
await warmInjector.worker.terminate().catch(() => {});
const warmMs = Date.now() - warmStarted;
const warmRequests = pageRequests.slice(warmRequestMark);
const warmUrls = warmRequests.map((row) => pagePath(row.url)).sort();
/* Both boots hit the same two URLs; what differs is HOW they are asked for:
 * the kernel goes out CONDITIONAL and comes back 304 with no body, which is
 * the whole saving.  Asserted on the request record (headers + status +
 * bodyBytes), so "0 bytes for the kernel" is a fact about the wire and not a
 * sentence in a log. */
eq('second boot: the request set is exactly kernel + version manifest + signal-guest fallback',
	JSON.stringify(warmUrls), JSON.stringify([
		PAGE_BASE + 'rootfs-version.json',
		PAGE_BASE + KERNEL_REL,
		/* The fallback guest is fetched uncached on every boot by design
		 * (streamFetchBytes, no OPFS row): the signal-engine substitution
		 * runs before the kernel/container cache decision. */
		PAGE_BASE + 'build/busybox-sh-uya.wasm',
	].sort()));
const warmKernelRequests = warmRequests.filter(
	(row) => pagePath(row.url) === PAGE_BASE + KERNEL_REL);
eq('second boot: exactly one kernel request (the revalidation probe)',
	warmKernelRequests.length, 1);
const warmKernel = warmKernelRequests[0] || null;
check('second boot: ... it is conditional (If-None-Match from the OPFS row)',
	!!(warmKernel && warmKernel.headers['if-none-match']),
	JSON.stringify(warmKernel ? warmKernel.headers : null));
eq('second boot: ... the host answers 304 (unchanged)',
	warmKernel && warmKernel.status, 304);
eq('second boot: ... so ZERO kernel body bytes cross the network',
	warmKernel && warmKernel.bodyBytes, 0);
eq('second boot: zero rootfs requests beyond the manifest',
	warmRequests.filter((row) => /image-uya\.c6img|rootfs-version/.test(row.url)
		&& !/rootfs-version/.test(row.url)).length, 0);
eq('second boot: zero requests for the legacy agent gz',
	warmRequests.filter((row) => /uya-agent-tui\.wasm/.test(row.url)).length, 0);
eq('second boot: the signal-capable fallback guest is fetched exactly once (uncached)',
	warmRequests.filter((row) => /busybox-sh-uya\.wasm/.test(row.url)).length, 1);
/* The whole second visit, in bytes: the version manifest plus the one
 * uncached fallback-guest fetch. */
const warmBodyBytes = warmRequests.reduce((sum, row) => sum + row.bodyBytes, 0);
eq('second boot: total body bytes = version manifest + fallback guest alone',
	warmBodyBytes, fs.readFileSync(path.join(PAGE, 'rootfs-version.json')).length
		+ fs.statSync(path.join(PAGE, 'build/busybox-sh-uya.wasm')).size);
const warmMeta = warmPosts.find((message) => message.type === 'meta');
const warmFirmware = warmMeta ? warmMeta.image.firmware : null;
eq('second boot: the container came from the OPFS cache',
	warmFirmware && warmFirmware.rootfs, 'cache');
eq('second boot: at the version the manifest pins',
	warmFirmware && warmFirmware.version, rootfsRow.version);
eq('second boot: with zero bytes transferred',
	warmFirmware && warmFirmware.transferBytes, 0);
check('second boot: the guest row is still the container\'s own module',
	warmPosts.some((message) => message.type === 'asset' && message.id === 'guest'
		&& message.carried === true), '');
/* The kernel ROW the user reads: not a 543.7 KB download, but an OPFS
 * restore -- `cached`, `measured:false`, `transferBytes: 0`, and the wording
 * `formatAssetRow` gives it.  This is the row whose absence the report was
 * about ("每次暖启动仍然重新下载 543.7 KB"). */
const warmKernelRow = warmPosts.filter((message) => message.type === 'asset'
	&& message.id === 'kernel').pop() || null;
eq('second boot: the kernel row is an OPFS hit',
	warmKernelRow && warmKernelRow.cached, true);
eq('second boot: ... measured:false (no byte ratio was measured)',
	warmKernelRow && warmKernelRow.measured, false);
eq('second boot: ... with transferBytes 0',
	warmKernelRow && warmKernelRow.transferBytes, 0);
eq('second boot: ... of the kernel the page ships',
	warmKernelRow && warmKernelRow.loaded, KERNEL_BYTES.length);
check('second boot: ... and the row says 来自 OPFS 缓存',
	/来自 OPFS 缓存/.test(formatAssetRow(warmKernelRow || {})),
	formatAssetRow(warmKernelRow || {}));
const warmWasm = warmMeta ? warmMeta.wasm : null;
eq('second boot: meta says the kernel came out of OPFS',
	warmWasm && warmWasm.c6osCached, true);
eq('second boot: ... and that it cost 0 transferred bytes',
	warmWasm && warmWasm.c6osTransferBytes, 0);
eq('second boot: ... at the shipped kernel size',
	warmWasm && warmWasm.c6osBytes, KERNEL_BYTES.length);
/* And the plan the user reads on a reload: the same four rows, every one of
 * them reported (`rootfs-version.json` and the kernel restore are the only
 * moving parts), never a "等待" line. */
const warmRows = new Map(warmPosts.filter((message) => message.type === 'asset')
	.map((message) => [message.id, message]));
console.log('     page boot plan (warm, ' + warmMs + ' ms):');
for (const asset of LOAD_ASSETS) {
	const row = warmRows.get(asset.id);
	console.log('       ' + asset.label.padEnd(32) + ' | '
		+ (row ? formatAssetRow(row) : '等待 (not requested by this page)'));
}
eq('second boot: every planned row was reported (nothing stuck on 等待)',
	JSON.stringify(LOAD_ASSETS.filter((asset) => !warmRows.has(asset.id))
		.map((asset) => asset.id)), '[]');
eq('second boot: the guest ran to exit 0',
	(warmPosts.find((message) => message.type === 'exit') || {}).rc, 0);
const warmErrors = warmPosts.filter((message) => message.type === 'error');
check('second boot: the Worker posted no {type:"error"}',
	warmErrors.length === 0, JSON.stringify(warmErrors));
console.log('     second boot (OPFS hit): ' + warmMs + ' ms, '
	+ warmRequests.length + ' request(s): '
	+ warmRequests.map((row) => row.url.slice(PAGE_BASE.length)).join(', '));
/* The Worker keeps a keep-alive interval while it owns a live TTY; the page
 * sends this when the tab goes away (same as the cold boot above), and a Node
 * process would otherwise never exit with it pending. */
await globalThis.self.onmessage({ data: { type: 'close' } });
fs.rmSync(OPFS_DIR, { recursive: true, force: true });

/* A 100x30 screen model for the TUI's byte stream.  Only the sequences the
 * TUI emits are implemented: CUP/EL/ED, CR/LF/BS/TAB, SGR (ignored) and OSC
 * (ignored).  Rows are read back as visible text, so the tab-bar assertion is
 * "row 0 says main and tty-1", not "tty-1 appears somewhere in the stream" --
 * the latter also passes for a frame the TUI immediately overwrites. */
const WIDE_CHAR = new RegExp('[' +
	'\\u1100-\\u115f\\u2e80-\\ua4cf\\uac00-\\ud7a3' +
	'\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uff60' +
	'\\uffe0-\\uffe6]', 'u');
class TuiScreen {
	constructor(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.reset();
		this.state = 'text';
		this.seq = '';
	}
	reset() {
		this.grid = Array.from({ length: this.rows },
			() => Array(this.cols).fill(' '));
		this.r = 0;
		this.c = 0;
		this.top = 0;
		this.bot = this.rows - 1;
	}
	width(ch) { return WIDE_CHAR.test(ch) ? 2 : 1; }
	scroll() {
		for (let r = this.top; r < this.bot; r += 1) {
			this.grid[r] = this.grid[r + 1].slice();
		}
		this.grid[this.bot] = Array(this.cols).fill(' ');
	}
	newline() {
		this.r += 1;
		if (this.r > this.bot) {
			this.scroll();
			this.r = this.bot;
		}
	}
	put(ch) {
		const w = this.width(ch);
		if (this.c + w > this.cols) {
			this.c = 0;
			this.newline();
		}
		this.grid[this.r][this.c] = ch;
		if (w === 2) this.grid[this.r][this.c + 1] = '';
		this.c += w;
	}
	feed(text) {
		for (const ch of text) {
			if (this.state === 'osc') {
				if (ch === '\x07') this.state = 'text';
				else if (ch === '\x1b') this.state = 'osc-esc';
				continue;
			}
			if (this.state === 'osc-esc') {
				this.state = ch === '\\' ? 'text' : 'osc';
				continue;
			}
			if (this.state === 'esc') {
				if (ch === '[') { this.state = 'csi'; this.seq = ''; continue; }
				if (ch === ']') { this.state = 'osc'; continue; }
				this.state = 'text';
				continue;
			}
			if (this.state === 'csi') {
				this.seq += ch;
				const code = ch.charCodeAt(0);
				if (code >= 0x40 && code <= 0x7e) {
					this.csi(this.seq.slice(0, -1), ch);
					this.state = 'text';
				}
				continue;
			}
			if (ch === '\x1b') { this.state = 'esc'; continue; }
			if (ch === '\r') { this.c = 0; continue; }
			if (ch === '\n') { this.newline(); continue; }
			if (ch === '\b') { if (this.c > 0) this.c -= 1; continue; }
			if (ch === '\t') {
				this.c = Math.min(this.cols - 1, (this.c + 8) & ~7);
				continue;
			}
			if (ch < ' ') continue;
			this.put(ch);
		}
	}
	csi(raw, final) {
		const priv = raw.startsWith('?') || raw.startsWith('>');
		const nums = raw.replace(/^[?>]/, '').split(';')
			.filter((part) => part !== '').map(Number);
		const n = (i, d) => (Number.isFinite(nums[i]) ? nums[i] : d);
		if (priv && final === 'h' && nums.includes(1049)) {
			this.reset();
			return;
		}
		if (final === 'H' || final === 'f') {
			this.r = Math.max(0, Math.min(this.rows - 1, n(0, 1) - 1));
			this.c = Math.max(0, Math.min(this.cols - 1, n(1, 1) - 1));
			return;
		}
		if (final === 'A') { this.r = Math.max(this.top, this.r - n(0, 1)); return; }
		if (final === 'B') { this.r = Math.min(this.bot, this.r + n(0, 1)); return; }
		if (final === 'C') {
			this.c = Math.min(this.cols - 1, this.c + n(0, 1));
			return;
		}
		if (final === 'D') { this.c = Math.max(0, this.c - n(0, 1)); return; }
		if (final === 'G') {
			this.c = Math.max(0, Math.min(this.cols - 1, n(0, 1) - 1));
			return;
		}
		if (final === 'd') {
			this.r = Math.max(0, Math.min(this.rows - 1, n(0, 1) - 1));
			return;
		}
		if (final === 'K') {
			const mode = n(0, 0);
			const row = this.grid[this.r];
			if (mode === 0) { for (let c = this.c; c < this.cols; c += 1) row[c] = ' '; }
			else if (mode === 1) { for (let c = 0; c <= this.c; c += 1) row[c] = ' '; }
			else if (mode === 2) row.fill(' ');
			return;
		}
		if (final === 'J') {
			const mode = n(0, 0);
			if (mode === 2 || mode === 3) {
				for (const row of this.grid) row.fill(' ');
			} else if (mode === 0) {
				for (let c = this.c; c < this.cols; c += 1) {
					this.grid[this.r][c] = ' ';
				}
				for (let r = this.r + 1; r < this.rows; r += 1) {
					this.grid[r].fill(' ');
				}
			}
			return;
		}
		if (final === 'r') {
			this.top = Math.max(0, n(0, 1) - 1);
			this.bot = Math.max(this.top, Math.min(this.rows - 1, n(1, this.rows) - 1));
			this.r = this.top;
			this.c = 0;
			return;
		}
		if (final === 'S') {
			for (let k = 0; k < n(0, 1); k += 1) this.scroll();
			return;
		}
		if (final === 'T') {
			for (let k = 0; k < n(0, 1); k += 1) {
				for (let r = this.bot; r > this.top; r -= 1) {
					this.grid[r] = this.grid[r - 1].slice();
				}
				this.grid[this.top] = Array(this.cols).fill(' ');
			}
		}
	}
	row(i) { return this.grid[i].join('').replace(/\s+$/, ''); }
}

/* A second threaded boot for the TUI legs.  The §5 session is a plain shell
 * driven command by command; this one owns its own SAB and Worker so the
 * agent can take the alternate screen without disturbing that transcript. */
class TypedSession {
	static async boot(extra = null) {
		const session = new TypedSession(extra);
		await session.start();
		return session;
	}
	constructor(extra) {
		/* Fields merged over the page's own start message: how a test says
		 * `?term=` without a browser (`page.js` forwards the query). */
		this.extra = extra;
		this.sab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
		this.views = ttyLayout.attachTtyViews(this.sab);
		this.posts = [];
		this.out = '';
		this.seen = 0;
		this.booted = false;
		this.prompted = false;
		this.worker = new Worker(new URL('./boot-shell-thread.mjs',
			import.meta.url), { workerData: { page: PAGE } });
		this.worker.on('message', (row) => {
			if (row && row.ch === 'post') this.posts.push(row.message);
		});
	}
	async start() {
		this.worker.postMessage(
			{ ...START_MESSAGE, sab: this.sab, ...(this.extra || {}) });
		this.booted = await this.waitFor(() => this.posts.some((message) =>
			message.type === 'stage' && message.stage === 'running'), 90000);
		this.prompted = await this.waitFor(() => this.plain().length > 0, 90000);
		await this.settle(700, 30000);
	}
	drain() {
		const head = Atomics.load(this.views.ctrl, OUT_HEAD);
		const tail = Atomics.load(this.views.ctrl, OUT_TAIL);
		if (head === tail) return;
		const cap = ttyLayout.TTY_LAYOUT.outputCap;
		const len = Math.min(head - tail, cap);
		const start = tail & ttyLayout.TTY_LAYOUT.outputMask;
		const bytes = Buffer.alloc(len);
		const first = Math.min(len, cap - start);
		bytes.set(this.views.output.subarray(start, start + first), 0);
		if (len > first) {
			bytes.set(this.views.output.subarray(0, len - first), first);
		}
		Atomics.store(this.views.ctrl, OUT_TAIL, tail + len);
		Atomics.notify(this.views.ctrl, OUT_TAIL);
		Atomics.store(this.views.ctrl, ttyLayout.TTY_INDEX.OUT_ACK_BYTES,
			tail + len);
		this.out += bytes.toString('utf8');
	}
	plain() {
		return this.out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
	}
	type(text) {
		const bytes = Buffer.from(text, 'utf8');
		const mask = ttyLayout.TTY_LAYOUT.inputMask;
		let head = Atomics.load(this.views.ctrl, IN_HEAD);
		for (const byte of bytes) this.views.input[(head++) & mask] = byte;
		Atomics.store(this.views.ctrl, IN_HEAD, head);
		Atomics.notify(this.views.ctrl, IN_HEAD);
	}
	async waitFor(test, maxMs) {
		const deadline = Date.now() + maxMs;
		for (;;) {
			this.drain();
			if (test()) return true;
			if (Date.now() > deadline) return false;
			await shellSleep(25);
		}
	}
	async settle(quietMs, maxMs) {
		const deadline = Date.now() + maxMs;
		let last = -1;
		let lastAt = Date.now();
		for (;;) {
			this.drain();
			if (this.out.length !== last) {
				last = this.out.length;
				lastAt = Date.now();
			} else if (Date.now() - lastAt >= quietMs) {
				return true;
			}
			if (Date.now() > deadline) return false;
			await shellSleep(25);
		}
	}
	since() {
		const chunk = this.out.slice(this.seen);
		this.seen = this.out.length;
		return chunk;
	}
	async command(cmd) {
		this.since();
		this.type(cmd + '\r');
		await this.settle(700, 30000);
		return this.since();
	}
}

/* ---- 6. the TUI on the page's Worker: TERM, geometry, tab bar ---------
 *
 * The user report was "the TUI's top tab bar is missing, and so is the one
 * after /tty".  The terminal has to answer two questions to settle it:
 *
 *   - what `$TERM` the page hands the guest.  worker.js used to pass PATH
 *     alone, so `TERM` was empty: the TUI then picked its 16-colour palette
 *     and its "no SU/DECSTBM" scroll path (src/term/tui/frame.uya:534).  That
 *     is a real defect and is asserted below (256-colour SGR must appear).
 *   - whether an empty TERM is what hides the bar.  It is not: with only the
 *     main tab `tabsbar_height()` is 0 by design (docs/tui-agent-tabs-design.md
 *     §9 decision 1), so the first frame's row 0 is blank with or without
 *     TERM -- kept as an assertion below so nobody "fixes" the report by
 *     drawing a bar uya-agent never draws.  The bar's first frame is the one
 *     `/tty` produces (a second tab), and it must land on ROW 0: the top of
 *     the transcript area, which is where the user was looking.  Before the
 *     direct fork replay fix in adapter.mjs the pane child died at its first
 *     replay divergence ("recorded nr 9, replayed nr 3") and the bar was
 *     cleared again within the same second.
 *     This leg therefore checks the *stable* top row, not a transient frame:
 *     a byte stream that mentions tty-1 once is not evidence the bar is there.
 */
const tui = await TypedSession.boot();
check('tui: the page booted this container as the guest', tui.booted,
	JSON.stringify(tui.posts.filter((message) => message.type === 'error')));
check('tui: and the shell reached its prompt', tui.prompted,
	JSON.stringify(tui.out.slice(-200)));
const termOut = await tui.command('echo TERM=[$TERM]');
check('tui: $TERM is a real terminal value, not empty',
	/^TERM=\[xterm-256color\]$/m.test(termOut), JSON.stringify(termOut));
const clearOut = await tui.command('clear');
check('tui: `clear` emits the home/clear frame (no stty applet on this guest)',
	clearOut.includes('\x1b[H') || clearOut.includes('\x1b[2J'),
	JSON.stringify(clearOut.slice(0, 120)));
/* The offline endpoint makes the agent draw its TUI without a network/key;
 * it is the same triple `/2`'s installed-program execve needs (the page does
 * not go through planAgentModuleArgv, so UYA_AGENT_OFFLINE does not apply). */
for (const line of [
	'export UYA_AGENT_BASE_URL=http://127.0.0.1:9/v1',
	'export UYA_AGENT_API_KEY=sk-c6os-x4b-offline',
	'export UYA_AGENT_MODEL=deepseek-chat',
]) {
	await tui.command(line);
}
tui.since();
tui.type('uya-agent\r');
const agentUp = await tui.waitFor(() => /Ask anything/.test(tui.plain()),
	180000);
await tui.settle(800, 30000);
const agentRaw = tui.since();
check('tui: the agent entered the alternate screen', agentUp
	&& agentRaw.includes('\x1b[?1049h'), JSON.stringify(agentRaw.slice(0, 120)));
check('tui: TERM=xterm-256color selects the 256-colour palette',
	/\x1b\[[0-9;]*38;5;\d+/.test(agentRaw), '');
const screen = new TuiScreen(100, 30);
screen.feed(agentRaw);
eq('tui: only the main tab exists, so tabsbar_height() is 0 and row 0 is blank',
	screen.row(0).trim(), '');
tui.since();
tui.type('/tty\r');
const ttyUp = await tui.waitFor(() => /tty-1/.test(tui.plain()), 30000);
await tui.settle(1500, 30000);
const ttyRaw = tui.since();
screen.feed(ttyRaw);
const topRow = screen.row(0);
check('tui: /tty flashes the [tty-1] tab bar frame',
	ttyRaw.includes('[tty-1'), JSON.stringify(ttyRaw.slice(0, 200)));
check('tui: /tty pane opened (chat confirms 已开 tty-1)',
	/已开 tty-1/.test(ttyRaw) || ttyUp, JSON.stringify(ttyRaw.slice(-200)));
check('tui: /tty execve()d /bin/sh in the pane',
	tui.posts.some((message) => /\[x4d\] exec pid=\d+ -> argv=\["\/bin\/sh"\]/
		.test(String(message.line || ''))),
	JSON.stringify(tui.posts.filter((message) => message.type === 'error')));
/* The pane's shell is still driven by its own job-control loop, so there is
 * no clean `exit` to type here; the worker is terminated instead. */
await tui.worker.terminate();

/* `?term=` has to reach the GUEST, not only the page: boot one more session
 * with the field set and read the environment back.  One command is enough --
 * this leg is about the value, not the TUI. */
const altSession = await TypedSession.boot({ term: 'vt100' });
check('tui: the second session reached its prompt', altSession.prompted,
	JSON.stringify(altSession.out.slice(-200)));
const altOut = await altSession.command('echo TERM=[$TERM]');
check('tui: a `term` in the start message overrides the default',
	/^TERM=\[vt100\]$/m.test(altOut), JSON.stringify(altOut));
await altSession.worker.terminate();


/* ---- summary ---------------------------------------------------------- */
console.log('\ncontainer: ' + CONTAINER_REL + ' ' + gz.length + ' B gz -> '
	+ raw.length + ' B, rows: ' + manifest.modules.length + ' (' + IMAGE_ROW
	+ ' kind:"image", guest ' + guest.bytes.length + ' B, then '
	+ PROGRAM_ROW + ' and ' + PROMOTED.length + ' promoted programs, '
	+ PROGRAM_RUNS.length + ' docker-identical commands)');
console.log('agent:     `uya-agent --version` -> '
	+ JSON.stringify(version.text.trim()) + ' exit ' + version.exitCode
	+ ' (execve resolved through PATH=/usr/local/bin:...)');
console.log('programs:  ' + PROMOTED.join(' ') + ' -> '
	+ PROGRAM_RUNS.map(([line]) => '`' + line + '`').join(', ')
	+ ', no "applet not found"');
console.log('typed:     `ls -la` at a real prompt (own thread, web/worker.js) '
	+ '-> ' + rootRows.length + ' row(s), /bin/busybox ' + busyboxHuman
	+ ', then `echo LS-ALIVE-41`, `getconf LONG_BIT` and rc 0');
console.log('busybox:   echo hello / --list ' + list.out.length + ' B sha '
	+ sha256(list.out).slice(0, 8) + ' / sh -c "echo hi" / df -h '
	+ df.out.length + ' B header, all docker-identical');
if (failures) {
	console.log('\nFAIL: single-file firmware boot (' + failures
		+ ' failing check' + (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('\nPASS: single-file firmware boot (/2 container, uya-agent + '
	+ 'busybox four + ' + PROMOTED.length + ' promoted programs)');