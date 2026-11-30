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
 *      from cwd /bin, requiring rc 0, stdout lines ALPINE-WASM-OK / 42 / /bin /
 *      c6os-wasm and no RuntimeError on stderr;
 *   5. run external applets bin/ls and bin/head -n 3 independently (rc 0);
 *   6. run ps/top -b -n 1/free and read /proc/self/stat + /proc/meminfo,
 *      requiring live rows/values (the old static /proc/self/exe link is gone);
 *   7. check bin/busybox --list matches the pinned 41-applet set.
 *
 * Note on `$((6*7))`: the pinned BusyBox is configured with
 * CONFIG_FEATURE_SH_MATH unset, so ash rejects arithmetic expansion with
 * "support for $((arith)) is disabled".  The check therefore computes 42 with
 * a real awk child (`echo $(awk 'BEGIN { print 6 * 7 }')`) instead of
 * hard-coding it.  Everything else follows the requested command verbatim.
 *
 * Success ends with exactly: PASS: wasm-linux Alpine image
 * Failure exits 1 and prints the real stderr of the failed guest run.
 */
import fs from 'node:fs';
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
const APPLETS = [
	'ash', 'awk', 'cat', 'clear', 'cut', 'date', 'df', 'du', 'echo', 'env',
	'false', 'find', 'free', 'grep', 'gzip', 'head', 'kill', 'less', 'ls',
	'mkdir', 'mount', 'printf', 'ps', 'pwd', 'rm', 'sed', 'sh', 'sleep',
	'sort', 'stat', 'tail', 'tar', 'top', 'touch', 'tr', 'true', 'uname',
	'vi', 'wc', 'which', 'xargs',
];

function fail(message, detail) {
	console.error(`FAIL: wasm-linux Alpine image: ${message}`);
	if (detail) console.error(detail.trimEnd ? detail.trimEnd() : detail);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO, p) || p;
}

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
	const sha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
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
for (const required of ['bin/busybox', 'etc/profile', 'etc/passwd', 'etc/hostname',
	'etc/resolv.conf', 'dev/null']) {
	if (!manifest.files.some((f) => f.path === required)) fail(`missing file: ${required}`);
}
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
if (![...wasmModules.values()].includes('bin/busybox')) {
	fail('bin/busybox is not a wasm module');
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

function runGuest(wasm, argv, { cwd = '/', env = {}, label = path.basename(wasm) } = {}) {
	const childEnv = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WAI_WASM: wasm,
		WAI_ARGV: JSON.stringify(argv),
		WAI_ENV: JSON.stringify(env),
		WAI_ROOT: IMAGE,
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

/* ---- summary ----------------------------------------------------------- */

console.error(
	`check-image: ${manifest.files.length} files, ${manifest.symlinks.length} symlinks, ` +
		`${wasmModules.size} wasm modules, ${actual.length} applets`
);
console.error(
	`check-image: build/wasm-alpine-image/image ` +
		`(${fs.statSync(path.join(IMAGE, 'bin/busybox')).size} bytes busybox, make=` +
		`${fs.existsSync(path.join(IMAGE, 'bin/make')) ? 'yes' : 'no'})`
);
console.log('PASS: wasm-linux Alpine image');
