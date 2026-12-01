#!/usr/bin/env node
/*
 * Acceptance for tools/wasm-alpine-image/build-image.sh.
 *
 *   1. (re)build build/wasm-alpine-image/image/ unless WASM_ALPINE_SKIP_BUILD=1;
 *   2. verify image.json against the tree it describes: every file exists with
 *      the recorded mode/size/sha256, every symlink is relative, stays inside
 *      the image and resolves to an existing path, and every non-directory is
 *      declared exactly once;
 *   3. verify every wasm module in the image imports only `linux.*` (no
 *      `env.*`, no `wasi_*`) and exports memory + `_start`;
 *   4. run through tools/wasm-linux/linux-host.mjs:
 *        bin/sh -c 'echo ALPINE-WASM-OK; echo $(awk ...6*7...); pwd;
 *                   ls /bin; cat /etc/hostname; echo IMAGE-DONE'
 *      from cwd /bin, requiring rc 0 and the real output lines;
 *   5. run external applets bin/ls and bin/head -n 3 independently (rc 0);
 *   6. run ps/top -b -n 1/free, date/uptime, dmesg and read
 *      /proc/self/stat + /proc/meminfo, requiring live rows/values/kernel
 *      log lines (the old static /proc/self/exe link is gone);
 *   7. check bin/busybox --list matches the pinned 48-applet set (including
 *      ifconfig and ping) and that /usr/bin/curl is an executable POSIX-sh
 *      front end for the real /bin/wget, invoked as the guest path
 *      /usr/bin/curl through /bin/sh (never the host image path; the image
 *      BusyBox has no '['/'test' applet, so any "[: not found" is a
 *      failure): exact --version, usage/exit 2 paths and the /etc/profile
 *      curl() fallback;
 *   8. on a scratch copy of the image (never mutating the build artifact),
 *      run the real integrated apk-tools lifecycle:
 *        apk --version
 *        apk add --root / --allow-untrusted --repository /repo/wasm hello
 *        hello (the installed wasm payload, through PATH)
 *        apk info / apk info -L hello
 *        apk del hello, then apk info no longer lists it
 *      Every command is a separate real wasm guest process; no JS mock and no
 *      static text is used.
 *
 * Note on `$((6*7))`: the pinned BusyBox is configured with
 * CONFIG_FEATURE_SH_MATH unset, so ash rejects arithmetic expansion with
 * "support for $((arith) is disabled".  The check therefore computes 42 with
 * a real awk child (`echo $(awk 'BEGIN { print 6 * 7 }')`) instead of
 * hard-coding it.
 *
 * Success ends with exactly: PASS: wasm-linux Alpine image
 * Failure exits 1 and prints the real stderr of the failed guest run.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const BUILD_DIR = path.resolve(
	process.env.WASM_ALPINE_BUILD_DIR || path.join(REPO, 'build/wasm-alpine-image')
);
const IMAGE = path.join(BUILD_DIR, 'image');
const MANIFEST = path.join(IMAGE, 'image.json');
const BUILD_SH = path.join(HERE, 'build-image.sh');
const HOST_JS = path.join(REPO, 'tools/wasm-linux/linux-host.mjs');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO, 'build/wasm-linux')
);
const MAKE_WASM = path.resolve(
	process.env.WASM_LINUX_MAKE || path.join(BUILD_ROOT, 'make-recipe-async.wasm')
);

const HOSTNAME = 'c6os-wasm';
const APK_VERSION = 'apk-tools 2.14.13-r0, compiled for wasm32.';
const HELLO_LINE = 'hello from wasm apk';
const HELLO_PACKAGE = 'hello-1.0-r0';
const APPLETS = [
	'ash', 'awk', 'cat', 'clear', 'cut', 'date', 'df', 'dmesg', 'du', 'echo',
	'env', 'false', 'find', 'free', 'grep', 'gzip', 'head', 'ifconfig', 'kill',
	'less', 'ls', 'mkdir', 'mount', 'nc', 'nslookup', 'ping', 'printf', 'ps',
	'pwd', 'rm', 'sed', 'sh', 'sleep', 'sort', 'stat', 'tail', 'tar', 'top',
	'touch', 'tr', 'true', 'uname', 'uptime', 'vi', 'wc', 'wget', 'which',
	'xargs',
];

function fail(message, detail) {
	console.error(`FAIL: wasm-linux Alpine image: ${message}`);
	if (detail) console.error(detail.trimEnd ? detail.trimEnd() : detail);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO, p) || p;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/* ---- scratch copy (apk add/del must not mutate the built image) --------- */

let scratchRoot = null;
function cleanupScratch() {
	if (!scratchRoot) return;
	try {
		fs.rmSync(scratchRoot, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
	scratchRoot = null;
}
process.on('exit', cleanupScratch);

/* ---- 1. build ---------------------------------------------------------- */

if (process.env.WASM_ALPINE_SKIP_BUILD === '1' && fs.existsSync(MANIFEST)) {
	console.error(`check-image: SKIP build (WASM_ALPINE_SKIP_BUILD=1), using ${rel(IMAGE)}`);
} else {
	console.error(`check-image: running ${rel(BUILD_SH)}`);
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.error) fail(`could not run build-image.sh: ${build.error.message}`);
	if (build.status !== 0) fail(`build-image.sh exited with status ${build.status}`);
}
if (!fs.existsSync(MANIFEST)) fail(`${rel(MANIFEST)} is missing after the build`);

/* ---- 2. manifest vs tree ----------------------------------------------- */

let manifest;
try {
	manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
} catch (err) {
	fail(`cannot parse ${rel(MANIFEST)}: ${err.message}`);
}
if (typeof manifest.version !== 'number') fail('image.json has no numeric "version"');
if (!Array.isArray(manifest.builtFrom) || manifest.builtFrom.length === 0) {
	fail('image.json has an empty "builtFrom" list');
}
if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
	fail('image.json has no "files" list');
}
if (!Array.isArray(manifest.symlinks)) fail('image.json has no "symlinks" list');
if (!manifest.builtFrom.some((entry) => /apk\.wasm$/.test(entry))) {
	fail('image.json builtFrom does not name apk.wasm');
}

let realRoot;
try {
	realRoot = fs.realpathSync(IMAGE);
} catch (err) {
	fail(`${rel(IMAGE)} is not usable: ${err.message}`);
}

function insideImage(abs) {
	let real;
	try {
		real = fs.realpathSync(abs);
	} catch (err) {
		return false;
	}
	const r = path.relative(realRoot, real);
	return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

const declared = new Set();
for (const entry of manifest.files) {
	if (typeof entry.path !== 'string' || entry.path === '') fail('file entry without "path"');
	if (declared.has(entry.path)) fail(`duplicate manifest path: ${entry.path}`);
	declared.add(entry.path);
	const abs = path.resolve(IMAGE, entry.path);
	if (!insideImage(abs)) fail(`file escapes the image root: ${entry.path}`);
	if (!fs.existsSync(abs)) fail(`manifest file is missing: ${entry.path}`);
	const st = fs.lstatSync(abs);
	if (!st.isFile()) fail(`manifest file is not a regular file: ${entry.path}`);
	if (st.size !== entry.size) {
		fail(`${entry.path}: size ${st.size}, manifest says ${entry.size}`);
	}
	const mode = typeof entry.mode === 'number' ? entry.mode : parseInt(String(entry.mode), 8);
	if (!Number.isInteger(mode) || (st.mode & 0o777) !== mode) {
		fail(`${entry.path}: mode ${(st.mode & 0o777).toString(8)}, manifest says ${entry.mode}`);
	}
	const sha = sha256(fs.readFileSync(abs));
	if (sha !== entry.sha256) fail(`${entry.path}: sha256 mismatch`);
}

for (const entry of manifest.symlinks) {
	if (typeof entry.path !== 'string' || typeof entry.target !== 'string') {
		fail('symlink entry without "path"/"target"');
	}
	if (declared.has(entry.path)) fail(`duplicate manifest path: ${entry.path}`);
	declared.add(entry.path);
	const abs = path.resolve(IMAGE, entry.path);
	if (!insideImage(abs)) fail(`symlink escapes the image root: ${entry.path}`);
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st || !st.isSymbolicLink()) fail(`manifest symlink is missing or not a symlink: ${entry.path}`);
	const target = fs.readlinkSync(abs);
	if (target !== entry.target) fail(`${entry.path}: target ${target}, manifest says ${entry.target}`);
	if (path.isAbsolute(target)) fail(`symlink is absolute, expected relative: ${entry.path}`);
	const resolved = path.resolve(path.dirname(abs), target);
	if (!fs.existsSync(resolved)) fail(`${entry.path} -> ${target}: resolved target does not exist`);
	if (!insideImage(resolved)) fail(`${entry.path} -> ${target}: target escapes the image root`);
}

/* completeness: every non-directory in the image must be declared */
function walk(dir, base, out) {
	for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
		const abs = path.join(dir, ent.name);
		if (ent.isDirectory()) walk(abs, base, out);
		else if (abs !== MANIFEST) out.push(path.relative(base, abs).split(path.sep).join('/'));
	}
	return out;
}
for (const p of walk(IMAGE, IMAGE, [])) {
	if (!declared.has(p)) fail(`file in image is not declared in image.json: ${p}`);
}

/* expected layout */
for (const applet of APPLETS) {
	const link = `bin/${applet}`;
	const entry = manifest.symlinks.find((s) => s.path === link);
	if (!entry) fail(`missing applet symlink: ${link}`);
	if (entry.target !== 'busybox') fail(`${link} -> ${entry.target}, expected busybox`);
}
const REQUIRED_FILES = [
	'bin/busybox',
	'usr/bin/apk',
	'usr/bin/curl',
	'etc/profile',
	'etc/passwd',
	'etc/hostname',
	'etc/resolv.conf',
	'etc/apk/arch',
	'etc/apk/world',
	'etc/apk/repositories',
	'lib/apk/db/installed',
	'lib/apk/db/scripts.tar',
	'lib/apk/db/triggers',
	'lib/apk/db/lock',
	'repo/wasm/wasm32/APKINDEX.tar.gz',
	'repo/wasm/wasm32/hello-1.0-r0.apk',
	'dev/null',
];
for (const required of REQUIRED_FILES) {
	if (!manifest.files.some((f) => f.path === required)) fail(`missing file: ${required}`);
}

/* /usr/bin/curl is a generated shell front end for the real /bin/wget.  It
 * must stay executable, POSIX-sh clean, and both the applet tools and the
 * color environment must be present in the image. */
const curlEntry = manifest.files.find((f) => f.path === 'usr/bin/curl');
const curlMode = typeof curlEntry.mode === 'number'
	? curlEntry.mode
	: parseInt(String(curlEntry.mode), 8);
if (curlMode !== 0o755) {
	fail(`usr/bin/curl mode ${(curlMode || 0).toString(8)}, expected 755`);
}
const profileText = fs.readFileSync(path.join(IMAGE, 'etc/profile'), 'utf8');
for (const needle of ['LS_COLORS=', 'TERM=', 'PS1=', '/usr/bin/curl']) {
	if (!profileText.includes(needle)) {
		fail(`etc/profile does not export/use ${needle}`);
	}
}
for (const dir of ['bin', 'dev', 'etc', 'etc/apk', 'home', 'home/user', 'lib',
	'lib/apk', 'lib/apk/db', 'proc', 'repo', 'repo/wasm', 'repo/wasm/wasm32',
	'root', 'sbin', 'tmp', 'usr', 'usr/bin', 'var', 'var/cache', 'var/cache/apk',
	'var/tmp']) {
	const st = fs.statSync(path.join(IMAGE, dir), { throwIfNoEntry: false });
	if (!st || !st.isDirectory()) fail(`missing image directory: /${dir}`);
}
const arch = fs.readFileSync(path.join(IMAGE, 'etc/apk/arch'), 'utf8').trim();
if (arch !== 'wasm32') fail(`etc/apk/arch is ${JSON.stringify(arch)}, expected wasm32`);
if (fs.readFileSync(path.join(IMAGE, 'etc/apk/world'), 'utf8').trim() !== '') {
	fail('etc/apk/world must start empty');
}
const repositories = fs.readFileSync(path.join(IMAGE, 'etc/apk/repositories'), 'utf8')
	.split('\n').map((line) => line.trim()).filter(Boolean);
if (!repositories.includes('/repo/wasm')) {
	fail('etc/apk/repositories does not name /repo/wasm');
}
const apkFile = path.join(IMAGE, 'usr/bin/apk');
if (fs.statSync(apkFile).size < 100000) {
	fail(`usr/bin/apk is only ${fs.statSync(apkFile).size} bytes`);
}
const helloPkg = path.join(IMAGE, 'repo/wasm/wasm32/hello-1.0-r0.apk');
if (fs.readFileSync(helloPkg)[0] !== 0x1f) fail('hello package is not gzip-compressed');
const repoIndex = path.join(IMAGE, 'repo/wasm/wasm32/APKINDEX.tar.gz');
if (fs.statSync(repoIndex).size <= 0) fail('APKINDEX.tar.gz is empty');
// /proc is a live virtual mount now; a baked-in /proc/self/exe would shadow
// the real process view and lie about the executable.
if (manifest.symlinks.some((s) => s.path === 'proc/self/exe')) {
	fail('image still contains the static proc/self/exe symlink');
}
if (manifest.symlinks.some((s) => s.path.startsWith('proc/'))) {
	fail('image must not bake proc/ entries (linux-host provides /proc)');
}

/* ---- 3. wasm module shape ---------------------------------------------- */

function hasWasmMagic(abs) {
	const fd = fs.openSync(abs, 'r');
	try {
		const buf = Buffer.alloc(4);
		if (fs.readSync(fd, buf, 0, 4, 0) !== 4) return false;
		return buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d;
	} finally {
		fs.closeSync(fd);
	}
}

const wasmModules = new Map(); // realpath -> label
function addWasm(abs, label) {
	if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
	if (!hasWasmMagic(abs)) return;
	const real = fs.realpathSync(abs);
	if (!wasmModules.has(real)) wasmModules.set(real, label);
}
for (const entry of manifest.files) addWasm(path.resolve(IMAGE, entry.path), entry.path);
for (const entry of manifest.symlinks) addWasm(path.resolve(IMAGE, entry.path), entry.path);
if (wasmModules.size === 0) fail('no wasm module found in the image');
if (![...wasmModules.values()].includes('usr/bin/apk')) fail('usr/bin/apk is not a wasm module');
if (![...wasmModules.values()].includes('bin/busybox')) fail('bin/busybox is not a wasm module');

for (const [real, label] of wasmModules) {
	let module;
	try {
		module = new WebAssembly.Module(fs.readFileSync(real));
	} catch (err) {
		fail(`${label}: cannot decode as wasm: ${err.message}`);
	}
	const imports = WebAssembly.Module.imports(module);
	for (const imp of imports) {
		if (!imp.module.startsWith('linux')) {
			fail(`${label}: non-linux import '${imp.module}.${imp.name}'`);
		}
		if (imp.kind !== 'function') fail(`${label}: unsupported import kind '${imp.kind}'`);
	}
	if (!imports.some((i) => i.module === 'linux' && i.name === 'syscall')) {
		fail(`${label}: does not import 'linux.syscall'`);
	}
	const exports = WebAssembly.Module.exports(module);
	const names = new Set(exports.map((e) => e.name));
	if (!names.has('_start')) fail(`${label}: does not export '_start'`);
	if (!exports.some((e) => e.kind === 'memory')) fail(`${label}: exports no memory`);
}

/* ---- 4/5. run guests through linux-host.mjs ---------------------------- */

const RUNNER = `
import { runWasm } from ${JSON.stringify(pathToFileURL(HOST_JS).href)};
const code = runWasm(process.env.WAI_WASM, {
	argv: JSON.parse(process.env.WAI_ARGV),
	env: JSON.parse(process.env.WAI_ENV),
	root: process.env.WAI_ROOT,
	cwd: process.env.WAI_CWD || '/',
	verbose: false,
});
process.exitCode = code;
`;

function runGuest(wasm, argv, { cwd = '/', env = {}, root = IMAGE,
	label = path.basename(wasm) } = {}) {
	const childEnv = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WAI_WASM: wasm,
		WAI_ARGV: JSON.stringify(argv),
		WAI_ENV: JSON.stringify(env),
		WAI_ROOT: root,
		WAI_CWD: cwd,
	};
	delete childEnv.WASM_LINUX_DEBUG;
	delete childEnv.WASM_LINUX_HOST_QUIET;
	delete childEnv.WASM_LINUX_ROOT;
	delete childEnv.WASM_LINUX_CWD;
	const res = spawnSync(
		process.execPath,
		['--input-type=module', '-e', RUNNER],
		{
			cwd: REPO,
			encoding: 'utf8',
			timeout: 180_000,
			maxBuffer: 32 * 1024 * 1024,
			env: childEnv,
		}
	);
	if (res.error) fail(`${label}: could not run linux-host.mjs: ${res.error.message}`);
	return res;
}

const guestEnv = { PATH: '/bin:/usr/bin', HOME: '/home/user', TERM: 'dumb' };

const mainScript = [
	'echo ALPINE-WASM-OK',
	"echo $(awk 'BEGIN { print 6 * 7 }')",
	'pwd',
	'ls /bin',
	'ls /usr/bin',
	'cat /etc/hostname',
	// A trailing builtin avoids ash's EV_EXIT path for the last command, which
	// traps in the Asyncify'd artifact for NOFORK/re-exec applets.
	'echo IMAGE-DONE',
].join('\n');

const main = runGuest(path.join(IMAGE, 'bin/sh'), ['sh', '-c', mainScript], {
	cwd: '/bin',
	env: guestEnv,
	label: 'sh -c',
});
if (main.status !== 0) {
	fail(
		`sh -c exited with status ${main.status ?? 'signal'}`,
		`--- stdout ---\n${main.stdout || ''}--- stderr ---\n${main.stderr || ''}`
	);
}
if (main.stderr.includes('RuntimeError')) {
	fail('sh -c stderr contains RuntimeError', main.stderr);
}
if (main.stderr.includes('VfsError')) {
	fail('sh -c stderr contains VfsError', main.stderr);
}
const mainLines = (main.stdout || '').split('\n').map((s) => s.trim());
for (const expected of ['ALPINE-WASM-OK', '42', '/bin', HOSTNAME]) {
	if (!mainLines.includes(expected)) {
		fail(
			`sh -c stdout is missing line ${JSON.stringify(expected)}`,
			`--- stdout ---\n${main.stdout || ''}--- stderr ---\n${main.stderr || ''}`
		);
	}
}
for (const applet of ['busybox', 'sh', 'ls', 'cat']) {
	if (!mainLines.includes(applet)) {
		fail(`'ls /bin' did not list ${applet}`, main.stdout);
	}
}
if (!mainLines.includes('apk')) {
	fail(`'ls /usr/bin' did not list apk`, main.stdout);
}

const head = runGuest(path.join(IMAGE, 'bin/head'), ['head', '-n', '3', '/etc/passwd'], {
	cwd: '/',
	env: guestEnv,
	label: 'bin/head',
});
if (head.status !== 0) {
	fail(`bin/head -n 3 /etc/passwd exited with status ${head.status ?? 'signal'}`, head.stderr);
}
if (!(head.stdout || '').split('\n').some((line) => line.startsWith('root:'))) {
	fail('bin/head did not print the root passwd entry', head.stdout);
}

const ls = runGuest(path.join(IMAGE, 'bin/ls'), ['ls', '/bin'], {
	cwd: '/',
	env: guestEnv,
	label: 'bin/ls',
});
if (ls.status !== 0) fail(`bin/ls /bin exited with status ${ls.status ?? 'signal'}`, ls.stderr);
if (!(ls.stdout || '').split('\n').includes('busybox')) {
	fail('bin/ls /bin did not list busybox', ls.stdout);
}

/* ---- 6. procps applets against the live /proc -------------------------- */

const ps = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'ps'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox ps',
});
if (ps.status !== 0) fail(`'busybox ps' exited with status ${ps.status ?? 'signal'}`, ps.stderr);
const psRows = (ps.stdout || '').split('\n').filter((line) => line.trim() !== '');
if (!psRows.some((line) => /^\s*1\s+root\s+\S+\s+[RSDZ]\b/.test(line))) {
	fail(`'busybox ps' has no live pid 1 root row`, ps.stdout);
}
if (!psRows.some((line) => /\b(busybox|ps)\b/.test(line))) {
	fail(`'busybox ps' rows have no command`, ps.stdout);
}

const top = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'top', '-b', '-n', '1'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox top -b -n 1',
});
if (top.status !== 0) fail(`'busybox top -b -n 1' exited with status ${top.status ?? 'signal'}`, top.stderr);
if (!/^Mem:/m.test(top.stdout || '') || !/^CPU:/m.test(top.stdout || '') ||
	!/^\s*PID\s+PPID\b/m.test(top.stdout || '')) {
	fail(`'busybox top -b -n 1' is missing title/system rows`, top.stdout);
}
if (/can't open|RuntimeError|VfsError/.test(top.stderr || '')) {
	fail(`'busybox top -b -n 1' reported a failure`, top.stderr);
}

const free = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'free'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox free',
});
if (free.status !== 0) fail(`'busybox free' exited with status ${free.status ?? 'signal'}`, free.stderr);
if (!/^Mem:\s+\d+/m.test(free.stdout || '') || !/^Swap:\s+\d+/m.test(free.stdout || '')) {
	fail(`'busybox free' did not print Mem:/Swap: rows`, free.stdout);
}

const dateEpoch = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'date', '+%s'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox date +%s',
});
if (dateEpoch.status !== 0) {
	fail(`'busybox date +%s' exited with status ${dateEpoch.status ?? 'signal'}`, dateEpoch.stderr);
}
const imageEpoch = Number((dateEpoch.stdout || '').trim());
if (!Number.isFinite(imageEpoch) ||
	Math.abs(imageEpoch - Date.now() / 1000) > 300) {
	fail(`'busybox date +%s' is not the host wall clock: ${JSON.stringify(dateEpoch.stdout)}`);
}

const uptime = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'uptime'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox uptime',
});
if (uptime.status !== 0) fail(`'busybox uptime' exited with status ${uptime.status ?? 'signal'}`, uptime.stderr);
if (!/up (?:\d+ days?, )?(?:\s*\d+:\d{2}|\d+ min),  load average: \d+\.\d{2}, \d+\.\d{2}, \d+\.\d{2}/.test(uptime.stdout || '')) {
	fail(`'busybox uptime' is not a real uptime line`, uptime.stdout);
}

const dmesg = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', 'dmesg'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox dmesg',
});
if (dmesg.status !== 0) fail(`'busybox dmesg' exited with status ${dmesg.status ?? 'signal'}`, dmesg.stderr);
const dmesgLines = (dmesg.stdout || '').split('\n').filter((line) => line !== '');
if (!dmesgLines.some((line) => /^\[ *\d+\.\d{6}\] Linux version 6\.0\.0-wasm32/.test(line))) {
	fail(`'busybox dmesg' has no real boot version line`, dmesg.stdout);
}
if (!dmesgLines.some((line) => line.includes('Host runtime: Node ' + process.version))) {
	fail(`'busybox dmesg' did not record this host runtime`, dmesg.stdout);
}
if (/RuntimeError|VfsError|applet not found/.test(dmesg.stderr || '')) {
	fail(`'busybox dmesg' reported a failure`, dmesg.stderr);
}

const procSelfStat = runGuest(path.join(IMAGE, 'bin/cat'), ['cat', '/proc/self/stat'], {
	cwd: '/',
	env: guestEnv,
	label: 'cat /proc/self/stat',
});
if (procSelfStat.status !== 0) {
	fail(`cat /proc/self/stat exited with status ${procSelfStat.status ?? 'signal'}`, procSelfStat.stderr);
}
if (!/^\d+ \([^)]+\) [RSDZ] /.test(procSelfStat.stdout || '')) {
	fail('/proc/self/stat is not a live stat line', procSelfStat.stdout);
}

const procMeminfo = runGuest(path.join(IMAGE, 'bin/cat'), ['cat', '/proc/meminfo'], {
	cwd: '/',
	env: guestEnv,
	label: 'cat /proc/meminfo',
});
if (procMeminfo.status !== 0) {
	fail(`cat /proc/meminfo exited with status ${procMeminfo.status ?? 'signal'}`, procMeminfo.stderr);
}
const memTotal = /^MemTotal:\s+(\d+) kB/m.exec(procMeminfo.stdout || '');
if (!memTotal || Number(memTotal[1]) <= 0) {
	fail('/proc/meminfo has no positive MemTotal', procMeminfo.stdout);
}

/* ---- 6. applet inventory ----------------------------------------------- */

const listed = runGuest(path.join(IMAGE, 'bin/busybox'), ['busybox', '--list'], {
	cwd: '/',
	env: guestEnv,
	label: 'busybox --list',
});
if (listed.status !== 0) fail(`busybox --list exited with status ${listed.status ?? 'signal'}`, listed.stderr);
const actual = (listed.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
const missing = APPLETS.filter((a) => !actual.includes(a));
const extra = actual.filter((a) => !APPLETS.includes(a));
if (missing.length) fail(`busybox --list is missing: ${missing.join(', ')}`);
if (extra.length) fail(`busybox --list has unexpected applets: ${extra.join(', ')}`);

/* ---- 7. curl (wget-compatible subset) ---------------------------------- */

/*
 * /usr/bin/curl is a POSIX-sh front end for the real /bin/wget.  The Node
 * host can only execute wasm images, so run the script through the guest's
 * own /bin/sh here (the same bytes an interactive ash reads); --version and
 * the two error paths need no network and are deterministic.
 *
 * Always name the script by its GUEST path: /usr/bin/curl is the only name a
 * guest process can see, and the host image path must never leak into argv.
 * The image BusyBox is built without the '[' and 'test' applets, so a
 * regression there shows up as "[: not found" and is asserted against below.
 */
const CURL = '/usr/bin/curl';
const CURL_VERSION = 'curl (wget-compatible subset, BusyBox v1.38.0)';
const curlEnv = { PATH: '/bin:/usr/bin', HOME: '/home/user', TERM: 'dumb' };

/* Static guard: no test-bracket command may reappear in the generated script
 * (the help text may still say "[options]"; a command is a bracket that owns
 * whitespace, as in "while [ $# -gt 0 ]"). */
const curlScriptText = fs.readFileSync(path.join(IMAGE, 'usr/bin/curl'), 'utf8');
if (/\[\s/.test(curlScriptText)) {
	fail(`usr/bin/curl calls the '[' builtin, but the image BusyBox has no '[' applet`);
}

function assertNoTestBuiltin(label, res) {
	const text = `${res.stdout || ''}${res.stderr || ''}`;
	for (const needle of ['[: not found', 'test: not found']) {
		if (text.includes(needle)) {
			fail(
				`${label}: BusyBox has no '['/'test' applet but the run printed ` +
					JSON.stringify(needle),
				`--- stdout ---\n${res.stdout || ''}--- stderr ---\n${res.stderr || ''}`
			);
		}
	}
}

const curlVersion = runGuest(path.join(IMAGE, 'bin/sh'),
	['sh', CURL, '--version'], {
		cwd: '/', env: curlEnv, label: `sh ${CURL} --version`,
	});
assertNoTestBuiltin(`sh ${CURL} --version`, curlVersion);
if (curlVersion.status !== 0) {
	fail(`sh ${CURL} --version exited with status ${curlVersion.status ?? 'signal'}`,
		curlVersion.stderr);
}
const curlVersionLine = (curlVersion.stdout || '').trim();
if (curlVersionLine !== CURL_VERSION) {
	fail(`sh ${CURL} --version printed ${JSON.stringify(curlVersionLine)}`,
		`expected exactly ${JSON.stringify(CURL_VERSION)}`);
}
const curlNoUrl = runGuest(path.join(IMAGE, 'bin/sh'), ['sh', CURL], {
	cwd: '/', env: curlEnv, label: `sh ${CURL} (no URL)`,
});
assertNoTestBuiltin(`sh ${CURL} (no URL)`, curlNoUrl);
if (curlNoUrl.status !== 2) {
	fail(`sh ${CURL} without a URL exited ${curlNoUrl.status ?? 'signal'}, expected 2`,
		curlNoUrl.stderr);
}
if (!/Usage: curl/.test(curlNoUrl.stderr || '')) {
	fail(`sh ${CURL} without a URL did not print its usage`, curlNoUrl.stderr);
}
const curlRejected = runGuest(path.join(IMAGE, 'bin/sh'),
	['sh', CURL, '-X', 'POST', 'http://127.0.0.1/'], {
		cwd: '/', env: curlEnv, label: `sh ${CURL} -X`,
	});
assertNoTestBuiltin(`sh ${CURL} -X`, curlRejected);
if (curlRejected.status !== 2) {
	fail(`sh ${CURL} -X exited ${curlRejected.status ?? 'signal'}, expected 2`,
		curlRejected.stderr);
}
if (!/unsupported option '-X'/.test(curlRejected.stderr || '')) {
	fail(`sh ${CURL} -X did not report the unsupported option`, curlRejected.stderr);
}
const curlHelp = runGuest(path.join(IMAGE, 'bin/sh'),
	['sh', CURL, '--help'], {
		cwd: '/', env: curlEnv, label: `sh ${CURL} --help`,
	});
assertNoTestBuiltin(`sh ${CURL} --help`, curlHelp);
if (curlHelp.status !== 0 || !/-o FILE/.test(curlHelp.stdout || '') ||
	!/--remote-name/.test(curlHelp.stdout || '')) {
	fail(`sh ${CURL} --help does not document -o/-O`, curlHelp.stdout + curlHelp.stderr);
}
const profileCurl = runGuest(path.join(IMAGE, 'bin/sh'),
	['sh', '-c', '. /etc/profile; curl --version'], {
		cwd: '/', env: curlEnv, label: 'profile curl()',
	});
assertNoTestBuiltin('profile curl()', profileCurl);
if (profileCurl.status !== 0 ||
	!String(profileCurl.stdout || '').includes(CURL_VERSION)) {
	fail('/etc/profile does not expose a working curl() fallback',
		profileCurl.stdout + profileCurl.stderr);
}
console.error(`check-image: sh ${CURL} --version -> ${curlVersionLine} ` +
	'(guest path, no-URL/-X exit 2, no "[", profile curl() works)');

/* ---- 8. real apk-tools lifecycle on a scratch image --------------------- */

function lineOf(text, regex) {
	return (text || '').split('\n')
		.map((line) => line.trim())
		.find((line) => regex.test(line)) || '';
}

scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-alpine-apk-'));
fs.cpSync(IMAGE, scratchRoot, { recursive: true, dereference: false });
const scratchApk = path.join(scratchRoot, 'usr/bin/apk');
const scratchSh = path.join(scratchRoot, 'bin/sh');
const scratchHello = path.join(scratchRoot, 'usr/bin/hello');
const apkEnv = { PATH: '/bin:/usr/bin', HOME: '/root', TERM: 'dumb' };

const version = runGuest(scratchApk, ['apk', '--version'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk --version',
});
if (version.status !== 0) {
	fail(`apk --version exited with status ${version.status ?? 'signal'}`, version.stderr);
}
if ((version.stdout || '').trim() !== APK_VERSION) {
	fail(`apk --version printed ${JSON.stringify((version.stdout || '').trim())}`,
		`expected ${JSON.stringify(APK_VERSION)}`);
}
console.error(`check-image: apk --version -> ${APK_VERSION}`);

const add = runGuest(scratchApk, ['apk', '--root', '/', '--allow-untrusted',
	'--repository', '/repo/wasm', 'add', 'hello'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk add hello',
});
if (add.status !== 0) {
	fail(`apk add hello exited with status ${add.status ?? 'signal'}`,
		`--- stdout ---\n${add.stdout || ''}--- stderr ---\n${add.stderr || ''}`);
}
const installLine = lineOf(add.stdout, /Installing hello \(1\.0-r0\)/);
if (!installLine) fail('apk add did not print "Installing hello (1.0-r0)"', add.stdout);
if (!/OK:\s+\d+\s+MiB in \d+ packages/.test(add.stdout || '')) {
	fail('apk add did not print the OK summary', add.stdout);
}
console.error(`check-image: apk add -> ${installLine}`);

if (!fs.existsSync(scratchHello)) fail('apk add did not unpack /usr/bin/hello');
const installedHello = fs.readFileSync(scratchHello);
if (installedHello.length < 8 || installedHello.subarray(0, 4).toString('hex') !== '0061736d') {
	fail('/usr/bin/hello is not a wasm module');
}
const directHello = runGuest(scratchHello, ['hello'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: '/usr/bin/hello',
});
if (directHello.status !== 0) {
	fail(`/usr/bin/hello exited with status ${directHello.status ?? 'signal'}`, directHello.stderr);
}
if ((directHello.stdout || '').trim() !== HELLO_LINE) {
	fail(`/usr/bin/hello printed ${JSON.stringify((directHello.stdout || '').trim())}`,
		`expected ${JSON.stringify(HELLO_LINE)}`);
}
console.error(`check-image: hello -> ${HELLO_LINE}`);

const shellHello = runGuest(scratchSh, ['sh', '-c', 'hello; echo HELLO-RC:$?'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'sh -c hello',
});
if (shellHello.status !== 0) {
	fail(`sh -c 'hello' exited with status ${shellHello.status ?? 'signal'}`, shellHello.stderr);
}
if (!(shellHello.stdout || '').includes(HELLO_LINE) ||
	!(shellHello.stdout || '').includes('HELLO-RC:0')) {
	fail('the guest shell could not run hello from PATH', shellHello.stdout);
}
console.error('check-image: guest PATH exec -> hello; echo HELLO-RC:0');

const info = runGuest(scratchApk, ['apk', '--root', '/', 'info'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk info',
});
if (info.status !== 0) fail(`apk info exited with status ${info.status ?? 'signal'}`, info.stderr);
if (!(info.stdout || '').split('\n').map((line) => line.trim()).includes('hello')) {
	fail('apk info does not list hello', info.stdout);
}
const infoL = runGuest(scratchApk, ['apk', '--root', '/', 'info', '-L', 'hello'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk info -L hello',
});
if (infoL.status !== 0) fail(`apk info -L exited with status ${infoL.status ?? 'signal'}`, infoL.stderr);
if (!(infoL.stdout || '').includes('usr/bin/hello')) {
	fail('apk info -L hello does not list usr/bin/hello', infoL.stdout);
}
const installedDb = path.join(scratchRoot, 'lib/apk/db/installed');
if (!fs.readFileSync(installedDb, 'utf8').includes('P:hello')) {
	fail('/lib/apk/db/installed does not record P:hello');
}
console.error('check-image: apk info lists hello; apk info -L lists usr/bin/hello');

const del = runGuest(scratchApk, ['apk', '--root', '/', 'del', 'hello'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk del hello',
});
if (del.status !== 0) fail(`apk del hello exited with status ${del.status ?? 'signal'}`, del.stderr);
const purgeLine = lineOf(del.stdout, /Purging hello \(1\.0-r0\)/);
if (!purgeLine) fail('apk del did not print "Purging hello (1.0-r0)"', del.stdout);
console.error(`check-image: apk del -> ${purgeLine}`);
if (fs.existsSync(scratchHello)) fail('apk del left /usr/bin/hello behind');
if (fs.existsSync(path.join(scratchRoot, 'usr/share/hello/README'))) {
	fail('apk del left /usr/share/hello/README behind');
}
const infoAfter = runGuest(scratchApk, ['apk', '--root', '/', 'info'], {
	cwd: '/', env: apkEnv, root: scratchRoot, label: 'apk info after del',
});
if (infoAfter.status !== 0) {
	fail(`apk info after del exited with status ${infoAfter.status ?? 'signal'}`, infoAfter.stderr);
}
if ((infoAfter.stdout || '').split('\n').map((line) => line.trim()).includes('hello')) {
	fail('apk info still lists hello after apk del', infoAfter.stdout);
}
if (fs.readFileSync(installedDb, 'utf8').includes('P:hello')) {
	fail('/lib/apk/db/installed still records P:hello after apk del');
}
console.error('check-image: apk del removed /usr/bin/hello and the db record');

/* ---- summary ----------------------------------------------------------- */

console.error(
	`check-image: ${manifest.files.length} files, ${manifest.symlinks.length} symlinks, ` +
		`${wasmModules.size} wasm modules, ${actual.length} applets, ` +
		`apk ${fs.statSync(apkFile).size} B, hello.apk ${fs.statSync(helloPkg).size} B`
);
console.error(
	`check-image: build/wasm-alpine-image/image ` +
		`(${fs.statSync(path.join(IMAGE, 'bin/busybox')).size} bytes busybox, make=` +
		`${fs.existsSync(path.join(IMAGE, 'bin/make')) ? 'yes' : 'no'})`
);
console.log('PASS: wasm-linux Alpine image');
