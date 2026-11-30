#!/usr/bin/env node
/*
 * L2 acceptance for tools/wasm-linux: the host VFS.
 *
 *   1. make sure build/wasm-linux/sysroot exists (run build-musl.sh if not);
 *   2. compile tools/wasm-linux/fs-test.c for wasm32 against it (same
 *      -nostdlib / explicit crt1.o + libc.a link as check-hello.mjs);
 *   3. create a throwaway host root, run fs-test.wasm under linux-host.mjs
 *      with `--root <tmp>`, and require the guest's evidence lines plus
 *      `PASS: wasm-linux fs` on stdout;
 *   4. check the host side really changed: <tmp>/work must be empty after the
 *      guest unlinked everything it created.
 *
 * Prints `PASS: wasm-linux fs` as the last line on success.  Any failure exits
 * non-zero and prints `FAIL: wasm-linux fs: ...`.
 *
 * Paths default to the repository build tree and can be overridden with
 * WASM_LINUX_BUILD_DIR.  This script intentionally duplicates check-hello's
 * small toolchain-resolution block instead of refactoring L0/L1.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const SYSROOT = path.join(BUILD_ROOT, 'sysroot');
const FS_C = path.join(TOOLS_DIR, 'fs-test.c');
const FS_WASM = path.join(BUILD_ROOT, 'fs-test.wasm');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const BUILD_SH = path.join(TOOLS_DIR, 'build-musl.sh');
const CLANG = process.env.MUSL_CC || 'clang';
const GUEST_WORKDIR = '/work';
const PASS_LINE = 'PASS: wasm-linux fs';
const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);

function fail(msg) {
	console.error(`FAIL: wasm-linux fs: ${msg}`);
	process.exit(1);
}

function commandPath(cmd) {
	const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
	return r.status === 0;
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	const r = spawnSync('sh', ['-c', 'command -v -- "$1"', 'sh', name], { encoding: 'utf8' });
	return (r.stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;
	const r = spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'], { encoding: 'utf8' });
	const printed = (r.stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return resolveCommand('wasm-ld');
}

/* ---- 1. sysroot ------------------------------------------------------- */

if (!commandPath(CLANG)) {
	fail(`C compiler '${CLANG}' is not usable`);
}

if (
	!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	!fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))
) {
	console.error('check-fs: sysroot missing; running tools/wasm-linux/build-musl.sh');
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.status !== 0) {
		fail(`sysroot build failed (exit ${build.status ?? 'signal'})`);
	}
}

fs.mkdirSync(BUILD_ROOT, { recursive: true });

/* ---- 2. build fs-test.wasm -------------------------------------------- */

const wasmLd = resolveWasmLd();
const compileArgs = [
	'--target=wasm32',
	...(wasmLd ? [`-fuse-ld=${wasmLd}`] : []),
	'-matomics',
	'-mbulk-memory',
	'-O2',
	`--sysroot=${SYSROOT}`,
	'-nostdlib',
	'-static',
	'-Wl,--no-entry',
	'-Wl,--export=_start',
	'-Wl,--export=__heap_base',
	path.join(SYSROOT, 'lib/crt1.o'),
	FS_C,
	`-L${SYSROOT}/lib`,
	'-lc',
	'-o',
	FS_WASM,
];

console.error(`check-fs: link: ${CLANG} ${compileArgs.join(' ')}`);
const compile = spawnSync(CLANG, compileArgs, { stdio: 'inherit', env: process.env });
if (compile.error) {
	fail(`could not run '${CLANG}': ${compile.error.message}`);
}
if (compile.status !== 0) {
	fail(`compile/link failed (exit ${compile.status ?? 'signal'})`);
}
if (!fs.existsSync(FS_WASM)) {
	fail(`linker produced no ${FS_WASM}`);
}

const module = new WebAssembly.Module(fs.readFileSync(FS_WASM));
const imports = WebAssembly.Module.imports(module);
const importIds = imports.map((imp) => `${imp.module}.${imp.name}`);
console.error(`check-fs: fs-test.wasm ${fs.statSync(FS_WASM).size} bytes`);
console.error(`check-fs: imports: ${importIds.join(', ') || '(none)'}`);
for (const imp of imports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function') fail(`unsupported import kind '${imp.kind}' for ${id}`);
	if (!ALLOWED_IMPORTS.has(id)) {
		fail(`unexpected import '${id}' (host supports ${[...ALLOWED_IMPORTS].join(', ')})`);
	}
}
if (!importIds.includes('linux.syscall')) {
	fail("fs-test.wasm does not import 'linux.syscall'");
}

/* ---- 3. run it against a throwaway host root -------------------------- */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-fs-'));
const workHostDir = path.join(root, GUEST_WORKDIR.slice(1));
fs.mkdirSync(workHostDir, { recursive: true });

const run = spawnSync(process.execPath, [HOST_JS, '--root', root, FS_WASM, GUEST_WORKDIR], {
	cwd: REPO_ROOT,
	encoding: 'utf8',
	env: process.env,
});
if (run.error) {
	fs.rmSync(root, { recursive: true, force: true });
	fail(`could not run linux-host.mjs: ${run.error.message}`);
}

const stdout = run.stdout ?? '';
const stderr = run.stderr ?? '';
if (run.status !== 0) {
	if (stdout) process.stderr.write(stdout);
	if (stderr) process.stderr.write(stderr);
	console.error(`check-fs: host root kept for inspection: ${root}`);
	fail(`host exited with status ${run.status ?? 'signal'}`);
}

/* ---- 4. assertions ---------------------------------------------------- */

function dieWithOutput(msg) {
	if (stderr) process.stderr.write(stderr);
	if (stdout) process.stderr.write(stdout);
	console.error(`check-fs: host root kept for inspection: ${root}`);
	fail(msg);
}

function need(re, what) {
	const match = re.exec(stdout);
	if (!match) dieWithOutput(`missing output: ${what} (/${re.source}/)`);
	return match;
}

const created = need(/\[fs-test\] openat\+write d1\/a\.txt bytes=(\d+)/, 'openat+write');
const written = Number(created[1]);
if (!(written > 0)) dieWithOutput(`guest wrote ${written} bytes`);

const fstat = need(/\[fs-test\] fstat size=(\d+) mode=0o([0-7]+)/, 'fstat');
if (Number(fstat[1]) !== written) dieWithOutput(`fstat size ${fstat[1]} != written ${written}`);
if (!fstat[2].endsWith('100644')) {
	dieWithOutput(`fstat mode 0o${fstat[2]} is not a 0644 regular file`);
}

const lseekLine = need(/\[fs-test\] lseek end=(\d+) set=(\d+) cur=(\d+)/, 'lseek');
if (Number(lseekLine[1]) !== written) {
	dieWithOutput(`SEEK_END ${lseekLine[1]} != written ${written}`);
}
if (lseekLine[2] !== '7' || lseekLine[3] !== '15') {
	dieWithOutput(`unexpected SEEK_SET/SEEK_CUR: ${lseekLine[2]}/${lseekLine[3]}`);
}

const readBack = need(/\[fs-test\] read back=(\d+)/, 'lseek+read');
if (Number(readBack[1]) !== written) {
	dieWithOutput(`read back ${readBack[1]} != written ${written}`);
}

const fstatat = need(/\[fs-test\] newfstatat size=(\d+) is_reg=1/, 'newfstatat');
if (Number(fstatat[1]) !== written) {
	dieWithOutput(`newfstatat size ${fstatat[1]} != written ${written}`);
}

need(/\[fs-test\] getcwd=\//, 'initial guest cwd is /');
need(/\[fs-test\] chdir ok -> \/work/, 'chdir(/work)');
need(/\[fs-test\] mkdirat d1 ok/, 'mkdirat');
need(/\[fs-test\] renameat d1\/a\.txt -> d1\/b\.txt ok/, 'renameat');
need(/\[fs-test\] dirent name=b\.txt type=8/, 'getdents64 b.txt (d_type=DT_REG)');
need(/\[fs-test\] getdents64 sees b\.txt type=8 entries=\d+/, 'getdents64 summary');
need(/\[fs-test\] faccessat b\.txt R_OK ok, missing=ENOENT/, 'faccessat');
need(/\[fs-test\] readlinkat d1\/link -> b\.txt/, 'readlinkat');
need(/\[fs-test\] fsync \+ ftruncate ok size=4/, 'fsync/ftruncate');
need(/\[fs-test\] chdir d1 ok cwd=\/work\/d1/, 'chdir relative + getcwd');
need(/\[fs-test\] sandbox \/\.\. stays at root, \.\.\/etc\/passwd=ENOENT/, 'sandbox .. clamp');
need(/\[fs-test\] unlinkat\+rmdir d1 ok/, 'unlinkat/rmdir');

const lines = stdout
	.split('\n')
	.map((line) => line.trim())
	.filter(Boolean);
const lastLine = lines[lines.length - 1];
if (lastLine !== PASS_LINE) {
	dieWithOutput(`stdout did not end with '${PASS_LINE}' (last line: ${JSON.stringify(lastLine)})`);
}

const leftovers = fs.readdirSync(workHostDir);
if (leftovers.length !== 0) {
	dieWithOutput(`host <root>/work still contains ${JSON.stringify(leftovers)} after guest cleanup`);
}

/* ---- 5. evidence ------------------------------------------------------ */

for (const line of lines) {
	if (line.startsWith('[fs-test]')) console.log(`check-fs: ${line}`);
}
console.log('check-fs: host root work/ empty after guest unlinkat/unlinkat(AT_REMOVEDIR)');
console.log(`check-fs: guest wrote ${written} B; fstat/newfstatat agree; dirent b.txt d_type=8`);
fs.rmSync(root, { recursive: true, force: true });
console.log(PASS_LINE);