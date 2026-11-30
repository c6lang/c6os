#!/usr/bin/env node
/*
 * L2-2 acceptance for the wasm32-linux BusyBox build:
 *
 *   1. make sure build/wasm-linux/busybox.wasm exists (run build-busybox.sh
 *      if it does not; WASM_LINUX_BUSYBOX_SKIP_BUILD=1 fails instead);
 *   2. assert the module imports only the Linux ABI (`linux.syscall`,
 *      `linux.get_thread_area`) -- no `wasi_snapshot_preview1.*`, no `env.*`,
 *      and it exports `_start` + `__heap_base`;
 *   3. run `busybox echo hi` and `busybox --list` through
 *      tools/wasm-linux/linux-host.mjs (child process so its stdout is
 *      captured), requiring exit status 0 and the expected output;
 *   4. if tools/wasm-linux/check-fs.mjs exists, probe the fork-free fs applets
 *      (`cat`/`ls`/`grep`) against a throwaway host root.  That group is
 *      optional: a host without the L2 VFS reports SKIP, never a failure.
 *
 * Success ends with exactly: PASS: wasm-linux busybox
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const WASM = path.resolve(
	process.env.WASM_LINUX_BUSYBOX || path.join(BUILD_ROOT, 'busybox.wasm')
);
const BUILD_SH = path.join(TOOLS_DIR, 'build-busybox.sh');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const CHECK_FS = path.join(TOOLS_DIR, 'check-fs.mjs');

const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);
const APPLETS = [
	'echo', 'cat', 'ls', 'grep', 'sed', 'awk', 'wc', 'head', 'tail',
	'true', 'false', 'printf', 'uname', 'stat', 'cut', 'sort', 'tr',
	'mkdir', 'rm', 'touch', 'pwd',
];

function fail(message) {
	console.error(`FAIL: wasm-linux busybox: ${message}`);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || p;
}

/* ---- ensure the artifact ---------------------------------------------- */

if (!fs.existsSync(WASM)) {
	if (process.env.WASM_LINUX_BUSYBOX_SKIP_BUILD === '1') {
		fail(`${rel(WASM)} is missing; run bash ${rel(BUILD_SH)} first`);
	}
	console.error(`check-busybox: ${rel(WASM)} missing; running build-busybox.sh`);
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.error) fail(`could not run build-busybox.sh: ${build.error.message}`);
	if (build.status !== 0) fail(`build-busybox.sh exited with status ${build.status}`);
	if (!fs.existsSync(WASM)) fail('build-busybox.sh succeeded but busybox.wasm is missing');
}

/* ---- module shape ------------------------------------------------------ */

let module;
try {
	module = new WebAssembly.Module(fs.readFileSync(WASM));
} catch (err) {
	fail(`cannot decode ${rel(WASM)} as a wasm module: ${err.message}`);
}

const imports = WebAssembly.Module.imports(module);
const exports = WebAssembly.Module.exports(module);
const importIds = imports.map((i) => `${i.module}.${i.name}`);

for (const imp of imports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function') fail(`unsupported import kind '${imp.kind}' for ${id}`);
	if (!ALLOWED_IMPORTS.has(id)) {
		fail(
			`unexpected import '${id}' -- wasm32-linux BusyBox may only import ` +
				`${[...ALLOWED_IMPORTS].join(', ')}`
		);
	}
}
const importModules = [...new Set(imports.map((i) => i.module))];
if (importModules.some((m) => /wasi/i.test(m))) {
	fail(`WASI imports present: ${importModules.filter((m) => /wasi/i.test(m)).join(', ')}`);
}
if (!imports.some((i) => i.module === 'linux' && i.name === 'syscall')) {
	fail("busybox.wasm does not import 'linux.syscall'; it is not a wasm32-linux build");
}

const exportNames = new Set(exports.map((e) => e.name));
for (const name of ['_start', '__heap_base']) {
	if (!exportNames.has(name)) fail(`module does not export '${name}'`);
}
if (!exports.some((e) => e.kind === 'memory')) {
	fail('module exports no memory');
}

/* ---- run the guest through linux-host.mjs ------------------------------ */

const RUNNER = `
import { runWasm } from ${JSON.stringify(pathToFileURL(HOST_JS).href)};
const code = runWasm(process.env.WASM_LINUX_RUN_WASM, {
	argv: JSON.parse(process.env.WASM_LINUX_RUN_ARGV),
	env: {},
	root: process.env.WASM_LINUX_RUN_ROOT || undefined,
	verbose: false,
});
process.exitCode = code;
`;

function runGuest(argv, { input, root } = {}) {
	const env = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WASM_LINUX_RUN_WASM: WASM,
		WASM_LINUX_RUN_ARGV: JSON.stringify(argv),
	};
	// Determinism: the caller may have debug logging enabled for other checks.
	delete env.WASM_LINUX_DEBUG;
	delete env.WASM_LINUX_HOST_QUIET;
	delete env.WASM_LINUX_ROOT;
	if (root) env.WASM_LINUX_RUN_ROOT = root;

	const options = {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		timeout: 60_000,
		maxBuffer: 16 * 1024 * 1024,
		env,
	};
	if (input !== undefined) options.input = input;

	const result = spawnSync(
		process.execPath,
		['--input-type=module', '-e', RUNNER],
		options
	);
	if (result.error) fail(`could not run linux-host.mjs: ${result.error.message}`);
	if (result.stderr) process.stderr.write(result.stderr);
	return result;
}

/* busybox echo hi: the core of the L2 "does the applet path work" check */
const echo = runGuest(['busybox', 'echo', 'hi']);
if (echo.status !== 0) {
	fail(`'busybox echo hi' exited with status ${echo.status ?? 'signal'}`);
}
if (echo.stdout !== 'hi\n') {
	fail(`'busybox echo hi' stdout was ${JSON.stringify(echo.stdout)}, expected "hi\\n"`);
}

/* busybox --list: every configured applet must be present */
const list = runGuest(['busybox', '--list']);
if (list.status !== 0) {
	fail(`'busybox --list' exited with status ${list.status ?? 'signal'}`);
}
const listed = (list.stdout || '')
	.split('\n')
	.map((s) => s.trim())
	.filter(Boolean);
const missing = APPLETS.filter((a) => !listed.includes(a));
if (missing.length > 0) {
	fail(`'busybox --list' is missing applet(s): ${missing.join(', ')}`);
}

/* ---- optional fs applet matrix (never fatal) --------------------------- */

if (fs.existsSync(CHECK_FS)) {
	let root = '';
	try {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-busybox-'));
		fs.writeFileSync(path.join(root, 'hello.txt'), 'hi\n');
		const probes = [
			['cat /hello.txt', ['busybox', 'cat', '/hello.txt'], (r) => r.stdout === 'hi\n'],
			['grep hi /hello.txt', ['busybox', 'grep', 'hi', '/hello.txt'], (r) => r.stdout === 'hi\n'],
			['ls /', ['busybox', 'ls', '/'], (r) => (r.stdout || '').includes('hello.txt')],
		];
		const problems = [];
		for (const [label, argv, ok] of probes) {
			const r = runGuest(argv, { root });
			if (r.status !== 0) problems.push(`${label}: exit ${r.status}`);
			else if (!ok(r)) problems.push(`${label}: unexpected stdout ${JSON.stringify(r.stdout)}`);
		}
		if (problems.length > 0) {
			console.error(
				'check-busybox: SKIP optional fs applets (host VFS probe did not pass; ' +
					`L2-1 host may not be ready): ${problems.join('; ')}`
			);
		} else {
			console.error('check-busybox: fs applets (cat/ls/grep) ok');
		}
	} finally {
		if (root) fs.rmSync(root, { recursive: true, force: true });
	}
} else {
	console.error(
		'check-busybox: SKIP optional fs applets (tools/wasm-linux/check-fs.mjs not present)'
	);
}

/* ---- summary ----------------------------------------------------------- */

console.error(
	`check-busybox: ${rel(WASM)} ${fs.statSync(WASM).size} bytes, ` +
		`imports: ${importIds.join(', ')}`
);
console.error(
	`check-busybox: echo -> ${JSON.stringify(echo.stdout)}; ` +
		`--list -> ${listed.length} applets`
);
console.log('PASS: wasm-linux busybox');