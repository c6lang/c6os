#!/usr/bin/env node
/*
 * Acceptance for the in-process fork/execve/wait4 path of linux-host.mjs.
 *
 *   1. compile fork-test.c + forkshim.c against the musl wasm32 sysroot;
 *   2. apply the Asyncify pass (tools/wasm-linux/asyncify.mjs);
 *   3. compile exec-test.c as the execve target copied into a throwaway
 *      guest root as /prog.wasm;
 *   4. run the REAL tools/wasm-linux/linux-host.mjs with --root <tmp> and
 *      require the parent's wait4 to observe the target's exit status 7.
 *
 * No host process is spawned by the guest: only clang/wasm-opt/node are
 * build/run drivers on the host side.
 *
 * Success ends with exactly: PASS: wasm-linux fork/execve/wait4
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
const FORK_C = path.join(TOOLS_DIR, 'fork-test.c');
const SHIM_C = path.join(TOOLS_DIR, 'forkshim.c');
const EXEC_C = path.join(TOOLS_DIR, 'exec-test.c');

function fail(msg) {
	console.error(`FAIL: wasm-linux fork/execve/wait4: ${msg}`);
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

function linkWasm(sources, output) {
	const wasmLd = resolveWasmLd();
	const args = [
		'--target=wasm32',
		...(wasmLd ? [`-fuse-ld=${wasmLd}`] : []),
		'-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`,
		'-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--export=__stack_pointer',
		path.join(SYSROOT, 'lib/crt1.o'),
		...sources,
		`-L${SYSROOT}/lib`, '-lc', '-o', output,
	];
	console.error(`check-fork: link: ${CLANG} ${args.join(' ')}`);
	const res = spawnSync(CLANG, args, { stdio: 'inherit' });
	if (res.error || res.status !== 0) fail(`compile/link of ${path.basename(output)} failed`);
}

if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a'))) {
	fail(`sysroot missing at ${SYSROOT}; run bash tools/wasm-linux/build-musl.sh first`);
}
fs.mkdirSync(BUILD_ROOT, { recursive: true });

const forkWasm = path.join(BUILD_ROOT, 'fork-test.wasm');
const asyncWasm = path.join(BUILD_ROOT, 'fork-test.async.wasm');
const execWasm = path.join(BUILD_ROOT, 'exec-test.wasm');
linkWasm([FORK_C, SHIM_C], forkWasm);
linkWasm([EXEC_C], execWasm);

const asyncify = spawnSync(process.execPath, [ASYNCIFY_JS, forkWasm, asyncWasm], { stdio: 'inherit' });
if (asyncify.status !== 0) fail('wasm-opt --asyncify failed');

const module = new WebAssembly.Module(fs.readFileSync(asyncWasm));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
const exports = WebAssembly.Module.exports(module).map((e) => `${e.name}:${e.kind}`);
console.error(`check-fork: imports: ${imports.join(', ')}`);
console.error(`check-fork: exports: ${exports.join(', ')}`);
if (!imports.includes('linux.fork')) fail("async guest does not import 'linux.fork'");
if (!exports.includes('__stack_pointer:global')) fail('guest does not export __stack_pointer');
for (const name of ['asyncify_start_unwind', 'asyncify_stop_unwind', 'asyncify_start_rewind', 'asyncify_stop_rewind', 'asyncify_get_state']) {
	if (!exports.includes(`${name}:function`)) fail(`missing export ${name}`);
}
{
	const execModule = new WebAssembly.Module(fs.readFileSync(execWasm));
	const execImports = WebAssembly.Module.imports(execModule).map((i) => `${i.module}.${i.name}`);
	if (execImports.includes('linux.fork')) fail('exec target unexpectedly forks');
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-fork-'));
try {
	fs.copyFileSync(execWasm, path.join(root, 'prog.wasm'));
	const run = spawnSync(process.execPath, [HOST_JS, '--root', root, asyncWasm], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	});
	if (run.stderr) process.stderr.write(run.stderr);
	if (run.error) fail(`could not run linux-host.mjs: ${run.error.message}`);
	const stdout = run.stdout ?? '';
	for (const line of stdout.split('\n')) {
		if (line.startsWith('[fork-test]')) console.log(`check-fork: ${line}`);
	}
	if (run.status !== 0) fail(`host exited ${run.status ?? 'signal'}`);
	const need = [
		'[fork-test] parent before fork',
		'[fork-test] child: fork returned 0, execve',
		'[fork-test] exec: argv[1]=world',
		'[fork-test] parent: fork returned 2',
		'[fork-test] parent: wait4 pid=2 status=1792 exit=7',
		'PASS: wasm-linux fork/execve/wait4',
	];
	for (const line of need) if (!stdout.includes(line)) fail(`missing output line: ${line}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-linux fork/execve/wait4');
