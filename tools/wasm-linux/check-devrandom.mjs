#!/usr/bin/env node
/*
 * Acceptance for the VFS-owned device nodes (/dev/urandom, /dev/random,
 * /dev/null) in tools/wasm-linux/vfs.mjs.
 *
 *   1. link devrandom-test.c against the pinned musl wasm32 sysroot, so the
 *      guest exercises the real libc open/read/write/fstat/stat/dup/close
 *      wrappers (no shim fakes);
 *   2. run the real tools/wasm-linux/linux-host.mjs with --root <tmp> and NO
 *      network bridge; the guest must print the device semantics and exit 0;
 *   3. require two 16-byte /dev/urandom reads that are non-zero and different
 *      (the checker never accepts canned bytes), /dev/null EOF+discard
 *      behaviour, S_IFCHR fstat, and a working dup/close refcount.
 *
 * The temp root carries empty placeholder files exactly like
 * tools/wasm-alpine-image/build-image.sh; the VFS special-cases the paths, so
 * the placeholder is never the source of the bytes.
 *
 * Success ends with exactly: PASS: wasm-linux devrandom check
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const SYSROOT = path.join(BUILD_ROOT, 'sysroot');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const CLANG = process.env.MUSL_CC || 'clang';
const TEST_C = path.join(TOOLS_DIR, 'devrandom-test.c');
const TEST_WASM = path.join(BUILD_ROOT, 'devrandom-test.wasm');
const PASS_LINE = 'PASS: wasm-linux devrandom';

/* Every claim the guest must have printed (order is the fixture's order). */
const REQUIRED_LINES = [
	'[devrandom] /dev/urandom fstat S_IFCHR ok',
	'[devrandom] /dev/urandom 16+16 fresh bytes, two reads differ ok',
	'[devrandom] /dev/urandom dup/close refcount ok',
	'[devrandom] /dev/random random alias ok',
	'[devrandom] /dev/null EOF+discard+fstat S_IFCHR ok',
	'[devrandom] /dev/null read-only write EBADF ok',
	PASS_LINE,
];

function fail(msg) {
	console.error(`FAIL: wasm-linux devrandom: ${msg}`);
	process.exit(1);
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	return (spawnSync('sh', ['-c', 'command -v -- "$1"', 'sh', name], { encoding: 'utf8' }).stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;
	const printed = (spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'], { encoding: 'utf8' }).stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return resolveCommand('wasm-ld');
}

if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a'))) {
	fail(`sysroot missing at ${SYSROOT}; run bash tools/wasm-linux/build-musl.sh first`);
}
fs.mkdirSync(BUILD_ROOT, { recursive: true });

const wasmLd = resolveWasmLd();
const linkArgs = [
	'--target=wasm32',
	...(wasmLd ? [`-fuse-ld=${wasmLd}`] : []),
	'-matomics', '-mbulk-memory', '-O2',
	`--sysroot=${SYSROOT}`,
	'-nostdlib', '-static',
	'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
	'-Wl,--export=__stack_pointer',
	path.join(SYSROOT, 'lib/crt1.o'),
	TEST_C,
	`-L${SYSROOT}/lib`, '-lc', '-o', TEST_WASM,
];
console.error(`check-devrandom: link: ${CLANG} ${linkArgs.join(' ')}`);
const linked = spawnSync(CLANG, linkArgs, { stdio: 'inherit' });
if (linked.error || linked.status !== 0) fail('compile/link of devrandom-test.c failed');

const module = new WebAssembly.Module(fs.readFileSync(TEST_WASM));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
const foreign = imports.filter((name) => !name.startsWith('linux.'));
if (foreign.length) fail(`guest imports non-linux modules: ${foreign.join(', ')}`);
if (imports.some((name) => /fork|asyncify/.test(name))) {
	fail(`guest unexpectedly needs process imports: ${imports.join(', ')}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-devrandom-'));
try {
	fs.mkdirSync(path.join(root, 'dev'));
	for (const name of ['urandom', 'random', 'null']) {
		fs.writeFileSync(path.join(root, 'dev', name), '');
	}
	const run = spawnSync(process.execPath, [HOST_JS, '--root', root, TEST_WASM], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
	if (run.stderr) process.stderr.write(run.stderr);
	if (run.error) fail(`could not run linux-host.mjs: ${run.error.message}`);
	const stdout = run.stdout ?? '';
	for (const line of stdout.split('\n')) {
		if (line.startsWith('[devrandom]') || line.startsWith('PASS:')) {
			console.log(`check-devrandom: ${line}`);
		}
	}
	if (run.status !== 0) fail(`host exited ${run.status ?? 'signal'}`);
	if (!stdout.endsWith(`${PASS_LINE}\n`)) fail(`missing exact pass line: ${PASS_LINE}`);
	const missing = REQUIRED_LINES.filter((line) => !stdout.split('\n').includes(line));
	if (missing.length) fail(`guest did not report: ${missing.join('; ')}`);
	if (/FAIL:/.test(stdout)) fail('guest reported a failed device check');
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-linux devrandom check');
