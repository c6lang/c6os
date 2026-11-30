#!/usr/bin/env node
/*
 * Acceptance for real synchronous signal delivery in tools/wasm-linux/linux-host.mjs.
 *
 *   1. link signal-test.c against the pinned musl wasm32 sysroot;
 *   2. run the REAL linux-host.mjs with --root <tmp> and require exact stdout
 *      plus rc=0.  The guest installs a SA_SIGINFO handler for SIGUSR1 via raw
 *      rt_sigaction(134), then raise() (tkill 130) and tgkill(131) must really
 *      call the guest handler, which increments a counter and inspects
 *      siginfo/ucontext.  No host process is spawned by the guest and no
 *      handler result is precomputed.
 *   3. run two negative cases with exact rc/stdout:
 *        --bad-flag    : unsupported SA_UNSUPPORTED flag -> -EINVAL/errno EINVAL
 *        --no-handler  : kill(SIGUSR2) with no handler -> honest termination
 *                        (host rc = 128 + SIGUSR2 = 138; no guest PASS line).
 *
 * Success ends with exactly: PASS: wasm-linux signal delivery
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
const TEST_C = path.join(TOOLS_DIR, 'signal-test.c');
const SHIM_C = path.join(TOOLS_DIR, 'signal-shim.c');
const TEST_WASM = path.join(BUILD_ROOT, 'signal-test.wasm');

const EXPECTED_STDOUT = [
	'[signal-test] sigaction rc=0',
	'[signal-test] raise rc=0',
	'[signal-test] handler hits=1 sig=10 si_signo=10 si_code=0',
	'[signal-test] second delivery hits=2',
	'PASS: wasm-linux signal delivery',
	'',
].join('\n');
const BAD_FLAG_STDOUT = '[signal-test] bad flag rc=-1 errno=22\n';
const NO_HANDLER_STDOUT = '[signal-test] before unhandled SIGUSR2\n';

function fail(msg) {
	console.error(`FAIL: wasm-linux signal delivery: ${msg}`);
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
	'-Wl,--export=__stack_pointer', '-Wl,--export-table',
	path.join(SYSROOT, 'lib/crt1.o'),
	TEST_C, SHIM_C,
	`-L${SYSROOT}/lib`, '-lc', '-o', TEST_WASM,
];
console.error(`check-signal: link: ${CLANG} ${linkArgs.join(' ')}`);
const linked = spawnSync(CLANG, linkArgs, { stdio: 'inherit' });
if (linked.error || linked.status !== 0) fail('compile/link of signal-test.c failed');

const module = new WebAssembly.Module(fs.readFileSync(TEST_WASM));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
const exports = WebAssembly.Module.exports(module).map((e) => `${e.name}:${e.kind}`);
for (const needed of ['linux.syscall', 'linux.get_thread_area', 'linux.sigaction']) {
	if (!imports.includes(needed)) fail(`guest is missing import ${needed}`);
}
if (imports.includes('linux.copy_siginfo')) fail('guest unexpectedly imports linux.copy_siginfo');
if (!exports.includes('__indirect_function_table:table')) fail('guest does not export its function table');
if (!exports.includes('__stack_pointer:global')) fail('guest does not export __stack_pointer');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-signal-'));
function run(args) {
	return spawnSync(process.execPath, [HOST_JS, '--root', root, TEST_WASM, ...args], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
}
try {
	const runPos = run([]);
	if (runPos.stderr) process.stderr.write(runPos.stderr);
	if (runPos.error) fail(`could not run linux-host.mjs: ${runPos.error.message}`);
	const stdout = runPos.stdout ?? '';
	for (const line of stdout.split('\n')) {
		if (line.startsWith('[signal-test]') || line.startsWith('PASS:')) {
			console.log(`check-signal: ${line}`);
		}
	}
	if (runPos.status !== 0) fail(`positive host exited ${runPos.status ?? 'signal'}`);
	if (stdout !== EXPECTED_STDOUT) {
		console.error('check-signal: expected stdout:', JSON.stringify(EXPECTED_STDOUT));
		console.error('check-signal: actual stdout:  ', JSON.stringify(stdout));
		fail('positive stdout mismatch');
	}

	const runBad = run(['--bad-flag']);
	if (runBad.stderr) process.stderr.write(runBad.stderr);
	if (runBad.error) fail(`could not run negative bad-flag case: ${runBad.error.message}`);
	if (runBad.status !== 0) fail(`bad-flag host exited ${runBad.status ?? 'signal'}`);
	if ((runBad.stdout ?? '') !== BAD_FLAG_STDOUT) {
		console.error('check-signal: bad-flag stdout:', JSON.stringify(runBad.stdout));
		fail('bad-flag stdout mismatch');
	}

	const runNone = run(['--no-handler']);
	if (runNone.stderr) process.stderr.write(runNone.stderr);
	if (runNone.error) fail(`could not run negative no-handler case: ${runNone.error.message}`);
	// SIGUSR2 = 12; WIFSIGNALED termination reports 128 + 12 = 140. The host
	// maps a GuestExit(signal) through process.exitCode, so 140 is expected.
	if (runNone.status !== 140) {
		fail(`no-handler host exited ${runNone.status ?? 'signal'} (expected 140)`);
	}
	if ((runNone.stdout ?? '') !== NO_HANDLER_STDOUT) {
		console.error('check-signal: no-handler stdout:', JSON.stringify(runNone.stdout));
		fail('no-handler stdout mismatch');
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-linux signal delivery');
