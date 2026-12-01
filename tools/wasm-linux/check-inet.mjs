#!/usr/bin/env node
/*
 * Acceptance for the real AF_INET loopback datagram core in linux-host.mjs.
 *
 *   1. link inet-test.c against the pinned musl wasm32 sysroot (the guest uses
 *      the real libc socket wrappers, not a fake shim);
 *   2. run the REAL linux-host.mjs with --root <tmp> and require exact stdout
 *      plus rc=0.  hostExec stays disabled: no host process is spawned;
 *   3. check that the guest imports only linux.* and no Asyncify/fork.
 *
 * Success ends with exactly: PASS: wasm-linux AF_INET loopback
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
const TEST_C = path.join(TOOLS_DIR, 'inet-test.c');
const TEST_WASM = path.join(BUILD_ROOT, 'inet-test.wasm');

const EXPECTED_STDOUT = [
	'[inet-test] socket+bind ok',
	'[inet-test] getsockname ok',
	'[inet-test] forward transfer ok',
	'[inet-test] getpeername ok',
	'[inet-test] reverse transfer ok',
	'[inet-test] connected read/write ok',
	'[inet-test] duplicate bind ok',
	'[inet-test] nonblock EAGAIN ok',
	'[inet-test] ppoll readiness ok',
	'[inet-test] unsupported flags ok',
	'[inet-test] unbound dest refused ok',
	'[inet-test] shutdown EOF+EPIPE ok',
	'[inet-test] unsupported surfaces ok',
	'PASS: wasm-linux AF_INET loopback',
	'',
].join('\n');
const PASS_LINE = 'PASS: wasm-linux AF_INET loopback';

function fail(msg) {
	console.error(`FAIL: wasm-linux AF_INET loopback: ${msg}`);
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
console.error(`check-inet: link: ${CLANG} ${linkArgs.join(' ')}`);
const linked = spawnSync(CLANG, linkArgs, { stdio: 'inherit' });
if (linked.error || linked.status !== 0) fail('compile/link of inet-test.c failed');

const module = new WebAssembly.Module(fs.readFileSync(TEST_WASM));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
const foreign = imports.filter((name) => !name.startsWith('linux.'));
if (foreign.length) fail(`guest imports non-linux modules: ${foreign.join(', ')}`);
if (imports.some((name) => /fork|asyncify|sigaction/.test(name))) {
	fail(`guest unexpectedly needs process/signal imports: ${imports.join(', ')}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-inet-'));
try {
	const run = spawnSync(process.execPath, [HOST_JS, '--root', root, TEST_WASM], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
	if (run.stderr) process.stderr.write(run.stderr);
	if (run.error) fail(`could not run linux-host.mjs: ${run.error.message}`);
	const stdout = run.stdout ?? '';
	for (const line of stdout.split('\n')) {
		if (line.startsWith('[inet-test]') || line.startsWith('PASS:')) {
			console.log(`check-inet: ${line}`);
		}
	}
	if (run.status !== 0) fail(`host exited ${run.status ?? 'signal'}`);
	if (!stdout.endsWith(`${PASS_LINE}\n`)) fail(`missing exact pass line: ${PASS_LINE}`);
	if (stdout !== EXPECTED_STDOUT) {
		console.error('check-inet: expected stdout:', JSON.stringify(EXPECTED_STDOUT));
		console.error('check-inet: actual stdout:  ', JSON.stringify(stdout));
		fail('stdout mismatch');
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-linux AF_INET check');
