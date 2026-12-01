#!/usr/bin/env node
/*
 * Acceptance for real AF_UNIX socketpair fds in tools/wasm-linux/linux-host.mjs.
 *
 *   1. link socket-test.c + forkshim.c against the musl wasm32 sysroot;
 *   2. apply the Asyncify pass so the guest can fork a real wasm child;
 *   3. run the REAL linux-host.mjs with --root <tmp> and require exact stdout
 *      plus rc=0.  The guest drives raw syscall 199 (__NR_socketpair on
 *      wasm32/asm-generic) and only uses read/write/close on the returned fds.
 *
 * No host process is spawned by the guest, and no socket/TCP/DNS syscall is
 * faked: this checks byte-for-byte bidirectional transfer, EOF on close,
 * EPIPE after peer close, and fd inheritance across an Asyncify fork.
 *
 * Success ends with exactly: PASS: wasm-linux AF_UNIX socketpair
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
const ASYNCIFY_JS = path.join(TOOLS_DIR, 'asyncify.mjs');
const CLANG = process.env.MUSL_CC || 'clang';
const TEST_C = path.join(TOOLS_DIR, 'socket-test.c');
const SHIM_C = path.join(TOOLS_DIR, 'forkshim.c');

const EXPECTED_STDOUT = [
	'[socket-test] forward transfer ok',
	'[socket-test] reverse transfer ok',
	'[socket-test] EOF on close ok',
	'[socket-test] EPIPE after peer close ok',
	'[socket-test] before fork',
	'[socket-test] child wrote',
	'[socket-test] parent read child ok',
	'[socket-test] parent EOF after child exit ok',
	'[socket-test] child exit=0',
	'PASS: wasm-linux AF_UNIX socketpair',
	'',
].join('\n');

function fail(msg) {
	console.error(`FAIL: wasm-linux socketpair: ${msg}`);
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

const testWasm = path.join(BUILD_ROOT, 'socket-test.wasm');
const asyncWasm = path.join(BUILD_ROOT, 'socket-test.async.wasm');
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
	TEST_C, SHIM_C,
	`-L${SYSROOT}/lib`, '-lc', '-o', testWasm,
];
console.error(`check-socket: link: ${CLANG} ${linkArgs.join(' ')}`);
const linked = spawnSync(CLANG, linkArgs, { stdio: 'inherit' });
if (linked.error || linked.status !== 0) fail('compile/link of socket-test.c failed');

const asyncify = spawnSync(process.execPath, [ASYNCIFY_JS, testWasm, asyncWasm], { stdio: 'inherit' });
if (asyncify.status !== 0) fail('wasm-opt --asyncify failed');

const module = new WebAssembly.Module(fs.readFileSync(asyncWasm));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
const exports = WebAssembly.Module.exports(module).map((e) => `${e.name}:${e.kind}`);
if (!imports.includes('linux.fork')) fail("async guest does not import 'linux.fork'");
if (!exports.includes('__stack_pointer:global')) fail('guest does not export __stack_pointer');
for (const name of ['asyncify_start_unwind', 'asyncify_stop_unwind', 'asyncify_start_rewind', 'asyncify_stop_rewind', 'asyncify_get_state']) {
	if (!exports.includes(`${name}:function`)) fail(`missing export ${name}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-socket-'));
try {
	const run = spawnSync(process.execPath, [HOST_JS, '--root', root, asyncWasm], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
	if (run.stderr) process.stderr.write(run.stderr);
	if (run.error) fail(`could not run linux-host.mjs: ${run.error.message}`);
	const stdout = run.stdout ?? '';
	for (const line of stdout.split('\n')) {
		if (line.startsWith('[socket-test]') || line.startsWith('PASS:')) {
			console.log(`check-socket: ${line}`);
		}
	}
	if (run.status !== 0) fail(`host exited ${run.status ?? 'signal'}`);
	if (stdout !== EXPECTED_STDOUT) {
		console.error('check-socket: expected stdout:');
		console.error(JSON.stringify(EXPECTED_STDOUT));
		console.error('check-socket: actual stdout:');
		console.error(JSON.stringify(stdout));
		fail('stdout mismatch');
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-linux AF_UNIX socketpair');
