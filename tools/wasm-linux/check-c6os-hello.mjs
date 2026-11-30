#!/usr/bin/env node
/*
 * L1 acceptance for tools/wasm-linux:
 *
 *   1. make sure the L0 `hello.wasm` exists (invoke check-hello.mjs, which also
 *      builds the musl sysroot when missing);
 *   2. verify the module surface actually used by run-c6os-hello.mjs:
 *        hello imports only linux.syscall + linux.get_thread_area;
 *        c6os exports c6os_init, lx_syscall_wasm and linear memory;
 *   3. run the SAME hello.wasm on c6os.wasm via run-c6os-hello.mjs and require
 *      stdout to be exactly "hello wasm32-linux" plus c6os-side evidence
 *      (c6os_init=ok, forwarded syscall count > 0, c6_wasm_write calls > 0).
 *
 * The success line is exactly `PASS: wasm-linux c6os hello`; any failure exits
 * non-zero and prints `FAIL: wasm-linux c6os hello: ...`.
 *
 * Paths default to the repository build tree and can be overridden with
 * WASM_LINUX_BUILD_DIR / WASM_LINUX_HELLO / WASM_LINUX_C6OS.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const HELLO_WASM = path.resolve(
	process.env.WASM_LINUX_HELLO || path.join(BUILD_ROOT, 'hello.wasm')
);
const C6OS_WASM = path.resolve(
	process.env.WASM_LINUX_C6OS || path.join(REPO_ROOT, 'build/wasm-load/c6os.wasm')
);
const CHECK_L0 = path.join(TOOLS_DIR, 'check-hello.mjs');
const RUN_JS = path.join(TOOLS_DIR, 'run-c6os-hello.mjs');
const EXPECTED = 'hello wasm32-linux';
const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);

function fail(msg) {
	console.error(`FAIL: wasm-linux c6os hello: ${msg}`);
	process.exit(1);
}

/* ---- 1. the L0 artifact ------------------------------------------------ */

if (!fs.existsSync(HELLO_WASM)) {
	console.error(`check-c6os-hello: ${HELLO_WASM} missing; running ${path.basename(CHECK_L0)}`);
	const build = spawnSync(process.execPath, [CHECK_L0], {
		cwd: REPO_ROOT,
		stdio: 'inherit',
		env: process.env,
	});
	if (build.error) {
		fail(`could not run check-hello.mjs: ${build.error.message}`);
	}
	if (build.status !== 0) {
		fail(`L0 hello build failed (exit ${build.status ?? 'signal'})`);
	}
}
if (!fs.existsSync(HELLO_WASM)) {
	fail(`hello.wasm still missing after L0 check: ${HELLO_WASM}`);
}
if (!fs.existsSync(C6OS_WASM)) {
	fail(`c6os.wasm not found: ${C6OS_WASM} (build the wasm kernel first)`);
}

/* ---- 2. import/export surface ----------------------------------------- */

const helloBytes = fs.readFileSync(HELLO_WASM);
const helloModule = new WebAssembly.Module(helloBytes);
const helloImports = WebAssembly.Module.imports(helloModule);
const helloImportIds = helloImports.map((imp) => `${imp.module}.${imp.name}`);
for (const imp of helloImports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function' || !ALLOWED_IMPORTS.has(id)) {
		fail(`hello.wasm imports unsupported '${id}' (${imp.kind})`);
	}
}
if (!helloImportIds.includes('linux.syscall')) {
	fail("hello.wasm does not import 'linux.syscall'");
}

const c6osBytes = fs.readFileSync(C6OS_WASM);
const c6osModule = new WebAssembly.Module(c6osBytes);
const c6osExports = WebAssembly.Module.exports(c6osModule);
const exportNames = new Set(c6osExports.map((exp) => exp.name));
for (const name of ['c6os_init', 'lx_syscall_wasm', 'memory']) {
	if (!exportNames.has(name)) {
		fail(`c6os.wasm does not export '${name}'`);
	}
}
const c6osEnvImports = WebAssembly.Module.imports(c6osModule).filter((imp) => imp.module === 'env');
const envImportIds = c6osEnvImports.map((imp) => imp.name);
if (!envImportIds.length) {
	fail('c6os.wasm declares no env.c6_wasm_* imports (unexpected build)');
}
for (const imp of c6osEnvImports) {
	if (imp.kind !== 'function' || !imp.name.startsWith('c6_wasm_')) {
		fail(`unexpected c6os env import '${imp.name}' (${imp.kind})`);
	}
}

console.log(`check-c6os-hello: hello=${HELLO_WASM} bytes=${helloBytes.length}`);
console.log(`check-c6os-hello: hello imports: ${helloImportIds.join(', ')}`);
console.log(`check-c6os-hello: c6os=${C6OS_WASM} bytes=${c6osBytes.length}`);
console.log(
	`check-c6os-hello: c6os exports: ` +
		`c6os_init,lx_syscall_wasm,memory (env imports=${c6osEnvImports.length})`
);

/* ---- 3. run on c6os ---------------------------------------------------- */

const run = spawnSync(process.execPath, [RUN_JS, HELLO_WASM, C6OS_WASM], {
	cwd: REPO_ROOT,
	encoding: 'utf8',
	env: process.env,
});
if (run.error) {
	fail(`could not run run-c6os-hello.mjs: ${run.error.message}`);
}
if (run.status !== 0) {
	if (run.stderr) process.stderr.write(run.stderr);
	fail(`run-c6os-hello.mjs exited with status ${run.status ?? 'signal'}`);
}

const stdout = run.stdout ?? '';
const stderr = run.stderr ?? '';
if (stdout.trim() !== EXPECTED) {
	if (stderr) process.stderr.write(stderr);
	fail(`stdout was not exactly '${EXPECTED}': ${JSON.stringify(stdout)}`);
}

const forwarded = /forwarded syscall count=(\d+)/.exec(stderr);
if (!forwarded || Number(forwarded[1]) <= 0) {
	if (stderr) process.stderr.write(stderr);
	fail('guest output did not go through c6os (no forwarded syscalls)');
}
const consoleCalls = /c6_wasm_write calls=(\d+)/.exec(stderr);
if (!consoleCalls || Number(consoleCalls[1]) <= 0) {
	if (stderr) process.stderr.write(stderr);
	fail('c6os console import c6_wasm_write was never called');
}
const consoleBytes = /c6_wasm_write calls=\d+ bytes=(\d+)/.exec(stderr);
if (!/c6os_init=ok/.test(stderr)) {
	if (stderr) process.stderr.write(stderr);
	fail('c6os_init was not reached');
}
if (!/\[c6os-hello\]/.test(stderr)) {
	if (stderr) process.stderr.write(stderr);
	fail('runner log is missing the c6os evidence marker [c6os-hello]');
}

for (const line of stderr.split('\n')) {
	if (/c6os_init=ok|syscall |forwarded syscall count|forwarded via c6os|c6_wasm_write calls|guest exit code/.test(line)) {
		console.log(`check-c6os-hello: ${line.trim()}`);
	}
}
console.log(`check-c6os-hello: forwarded syscall count=${forwarded[1]}`);
console.log(
	`check-c6os-hello: c6_wasm_write calls=${consoleCalls[1]}` +
		(consoleBytes ? ` bytes=${consoleBytes[1]}` : '')
);
console.log(`check-c6os-hello: guest stdout: ${JSON.stringify(stdout)}`);
console.log('PASS: wasm-linux c6os hello');