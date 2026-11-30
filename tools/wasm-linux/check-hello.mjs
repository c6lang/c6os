#!/usr/bin/env node
/*
 * L0 acceptance for tools/wasm-linux:
 *
 *   1. make sure build/wasm-linux/sysroot exists (run build-musl.sh if not);
 *   2. compile tools/wasm-linux/hello.c for wasm32 against it;
 *   3. run the module under linux-host.mjs and require exactly
 *      "hello wasm32-linux" on stdout and exit status 0.
 *
 * Prints `PASS: wasm-linux hello` as the last line on success.  Any failure
 * exits non-zero.
 *
 * Note the `-nostdlib` link: the host LLVM does not ship
 * libclang_rt.builtins-wasm32.a, so we must pass musl's crt1.o + libc.a
 * explicitly instead of letting the clang driver add its default runtime.
 * That is also what makes the result a static, WASI-free musl binary.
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
const SYSROOT = path.join(BUILD_ROOT, 'sysroot');
const HELLO_C = path.join(TOOLS_DIR, 'hello.c');
const HELLO_WASM = path.join(BUILD_ROOT, 'hello.wasm');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const BUILD_SH = path.join(TOOLS_DIR, 'build-musl.sh');
const CLANG = process.env.MUSL_CC || 'clang';
const EXPECTED = 'hello wasm32-linux';
const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);

function fail(msg) {
	console.error(`FAIL: wasm-linux hello: ${msg}`);
	process.exit(1);
}

function commandPath(cmd) {
	const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
	return r.status === 0;
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	const r = spawnSync('sh', ['-c', 'command -v -- "$1"', 'sh', name], {
		encoding: 'utf8',
	});
	return (r.stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;

	const r = spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'], {
		encoding: 'utf8',
	});
	const printed = (r.stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;

	return resolveCommand('wasm-ld');
}

if (!commandPath(CLANG)) {
	fail(`C compiler '${CLANG}' is not usable`);
}

if (
	!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	!fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))
) {
	console.error('check-hello: sysroot missing; running tools/wasm-linux/build-musl.sh');
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.status !== 0) {
		fail(`sysroot build failed (exit ${build.status ?? 'signal'})`);
	}
}

fs.mkdirSync(BUILD_ROOT, { recursive: true });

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
	HELLO_C,
	`-L${SYSROOT}/lib`,
	'-lc',
	'-o',
	HELLO_WASM,
];

console.error(`check-hello: link: ${CLANG} ${compileArgs.join(' ')}`);
const compile = spawnSync(CLANG, compileArgs, { stdio: 'inherit', env: process.env });
if (compile.error) {
	fail(`could not run '${CLANG}': ${compile.error.message}`);
}
if (compile.status !== 0) {
	fail(`compile/link failed (exit ${compile.status ?? 'signal'})`);
}
if (!fs.existsSync(HELLO_WASM)) {
	fail(`linker produced no ${HELLO_WASM}`);
}

const size = fs.statSync(HELLO_WASM).size;
const module = new WebAssembly.Module(fs.readFileSync(HELLO_WASM));
const imports = WebAssembly.Module.imports(module);
const importIds = imports.map((i) => `${i.module}.${i.name}`);
console.error(`check-hello: hello.wasm ${size} bytes`);
console.error(`check-hello: imports: ${importIds.join(', ') || '(none)'}`);

for (const imp of imports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function') {
		fail(`unsupported import kind '${imp.kind}' for ${id}`);
	}
	if (!ALLOWED_IMPORTS.has(id)) {
		fail(`unexpected import '${id}' (host supports ${[...ALLOWED_IMPORTS].join(', ')})`);
	}
}
if (!importIds.includes('linux.syscall')) {
	fail("hello.wasm does not import 'linux.syscall'");
}

const run = spawnSync(process.execPath, [HOST_JS, HELLO_WASM], {
	encoding: 'utf8',
	env: process.env,
});
if (run.stderr) process.stderr.write(run.stderr);
if (run.error) {
	fail(`could not run linux-host.mjs: ${run.error.message}`);
}
if (run.status !== 0) {
	fail(`host exited with status ${run.status ?? 'signal'}`);
}

const stdout = run.stdout ?? '';
if (stdout.trim() !== EXPECTED) {
	fail(`stdout was not exactly '${EXPECTED}': ${JSON.stringify(stdout)}`);
}

console.log(`check-hello: ${JSON.stringify(EXPECTED)}`);
console.log('PASS: wasm-linux hello');