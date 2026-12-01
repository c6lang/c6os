#!/usr/bin/env node
/*
 * Acceptance for running GNU make *recipes* inside wasm-linux, with no host
 * process spawn:
 *
 *   1. ensure build/wasm-linux/busybox.wasm has the ash/sh applet (rebuild via
 *      build-busybox.sh if it does not);
 *   2. install that module as /bin/sh in a throwaway guest root and run
 *      `sh -c 'echo hello > /marker'` directly through linux-host.mjs;
 *   3. relink the pinned GNU make 4.4.1 objects with forkshim.c (a strong
 *      fork/vfork that imports the async `linux.fork`) instead of the ENOSYS
 *      fork from tools/wasm-alpine-v4/compat/wasm-make-compat.c, export
 *      __stack_pointer, and run tools/wasm-linux/asyncify.mjs;
 *   4. install the same /bin/sh plus a one-rule Makefile in a fresh guest
 *      root and run `make -f /Makefile all` for a real recipe.  Require exit
 *      0 and `<root>/ran` containing "built".  Optionally require a `false`
 *      recipe to be reported as a failure (no faked success).
 *
 * linux-host.mjs is only *run*, never edited.  All guest work is wasm:
 * fork uses linux.fork, recipe commands use execve(221) from the guest VFS,
 * and the parent reaps them with wait4(260).  Host clang/wasm-opt/node are
 * build drivers only.
 *
 * Success ends with exactly: PASS: wasm-linux make recipe via sh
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
const MAKE_BUILD = path.resolve(
	process.env.WASM_ALPINE_MAKE_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-alpine-v4')
);
const SYSROOT = path.join(BUILD_ROOT, 'sysroot');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const ASYNCIFY_JS = path.join(TOOLS_DIR, 'asyncify.mjs');
const FORKSHIM_C = path.join(TOOLS_DIR, 'forkshim.c');
const BUSYBOX_WASM = path.join(BUILD_ROOT, 'busybox.wasm');
const MAKE_COMPAT_DIR = path.join(REPO_ROOT, 'tools/wasm-alpine-v4/compat');
const MAKE_COMPAT_C = path.join(MAKE_COMPAT_DIR, 'wasm-make-compat.c');
const MAKE_COMPAT_H = path.join(MAKE_COMPAT_DIR, 'wasm-make-compat.h');
const MAKE_SRC = path.join(MAKE_BUILD, 'make-src');
const LINKED_WASM = path.join(BUILD_ROOT, 'make-recipe-linked.wasm');
const MAKE_WASM = path.join(BUILD_ROOT, 'make-recipe-async.wasm');
const CLANG = process.env.MUSL_CC || 'clang';
const WASM_OPT = process.env.WASM_OPT || 'wasm-opt';

function fail(msg) {
	console.error(`FAIL: wasm-linux make recipe via sh: ${msg}`);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || p;
}

function run(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
	if (res.error) fail(`cannot run ${cmd}: ${res.error.message}`);
	return res;
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	return (run('sh', ['-c', 'command -v -- "$1"', 'sh', name]).stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;
	const printed = (run(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld']).stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return resolveCommand('wasm-ld');
}

function resolveBuiltins() {
	if (process.env.WASM_LINUX_COMPILER_RT) {
		if (!fs.existsSync(process.env.WASM_LINUX_COMPILER_RT)) {
			fail(`WASM_LINUX_COMPILER_RT missing: ${process.env.WASM_LINUX_COMPILER_RT}`);
		}
		return process.env.WASM_LINUX_COMPILER_RT;
	}
	const resdir = (run(CLANG, ['--print-resource-dir']).stdout || '').trim();
	const roots = [
		resdir,
		process.env.WASI_SDK_PATH,
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk'),
		'/usr/lib/llvm-19',
	].filter(Boolean);
	const dirs = [];
	for (const root of roots) {
		dirs.push(path.join(root, 'lib/wasm32-unknown-unknown'));
		dirs.push(path.join(root, 'lib/wasm32-unknown-wasip1'));
		try {
			for (const d of fs.readdirSync(path.join(root, 'lib/clang'), { withFileTypes: true })) {
				if (!d.isDirectory()) continue;
				dirs.push(path.join(root, 'lib/clang', d.name, 'lib/wasm32-unknown-wasip1'));
				dirs.push(path.join(root, 'lib/clang', d.name, 'lib/wasm32-unknown-unknown'));
			}
		} catch { /* optional */ }
	}
	for (const dir of dirs) {
		if (!fs.existsSync(dir)) continue;
		const hit = fs.readdirSync(dir).find((f) => /^libclang_rt\.builtins.*\.a$/.test(f));
		if (hit) return path.join(dir, hit);
	}
	fail('wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT');
}

function moduleInfo(file) {
	const m = new WebAssembly.Module(fs.readFileSync(file));
	return {
		imports: WebAssembly.Module.imports(m).map((i) => `${i.module}.${i.name}`),
		exports: WebAssembly.Module.exports(m).map((e) => `${e.name}:${e.kind}`),
	};
}

function guestRun(module, root, args, { debug = false } = {}) {
	const env = {
		...process.env,
		PATH: '/bin:/usr/local/bin:/usr/bin',
		WASM_LINUX_ROOT: root,
		WASM_LINUX_CWD: '/',
	};
	if (debug) env.WASM_LINUX_DEBUG = '1';
	else delete env.WASM_LINUX_DEBUG;
	return run(process.execPath, [HOST_JS, '--root', root, module, ...args], {
		cwd: REPO_ROOT,
		env,
	});
}

/* ---- 1. BusyBox with ash/sh -------------------------------------------- */

if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a'))) {
	fail(`sysroot missing at ${rel(SYSROOT)}; run build-musl.sh first`);
}
if (!fs.existsSync(BUSYBOX_WASM)) {
	console.error('check-make-recipe: busybox.wasm missing; running build-busybox.sh');
	const b = run('bash', [path.join(TOOLS_DIR, 'build-busybox.sh')], {
		stdio: 'inherit',
		env: { ...process.env, WASM_LINUX_BUSYBOX_FORCE: '1' },
	});
	if (b.status !== 0) fail('build-busybox.sh failed');
}
let listResult = guestRun(BUSYBOX_WASM, os.tmpdir(), ['--list']);
const applets = (listResult.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
if (listResult.status !== 0 || !applets.includes('sh') || !applets.includes('ash')) {
	console.error('check-make-recipe: busybox.wasm has no sh/ash; rebuilding with FORCE=1');
	const b = run('bash', [path.join(TOOLS_DIR, 'build-busybox.sh')], {
		stdio: 'inherit',
		env: { ...process.env, WASM_LINUX_BUSYBOX_FORCE: '1' },
	});
	if (b.status !== 0) fail('build-busybox.sh failed');
	listResult = guestRun(BUSYBOX_WASM, os.tmpdir(), ['--list']);
	const now = (listResult.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
	if (listResult.status !== 0 || !now.includes('sh') || !now.includes('ash')) {
		fail('busybox.wasm still has no sh/ash applet');
	}
}
const bbImports = moduleInfo(BUSYBOX_WASM).imports;
for (const id of bbImports) {
	if (!['linux.syscall', 'linux.get_thread_area'].includes(id)) {
		fail(`busybox.wasm unexpected import ${id}`);
	}
}
console.error(`check-make-recipe: /bin/sh = ${rel(BUSYBOX_WASM)} (${applets.length} applets)`);

/* ---- 2. direct sh -c --------------------------------------------------- */

const shRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-sh-'));
try {
	fs.mkdirSync(path.join(shRoot, 'bin'), { recursive: true });
	fs.copyFileSync(BUSYBOX_WASM, path.join(shRoot, 'bin/sh'));
	const sh = guestRun(path.join(shRoot, 'bin/sh'), shRoot, ['-c', 'echo hello > /marker']);
	console.error(
		`check-make-recipe: sh -c 'echo hello > /marker' -> rc=${sh.status ?? 'signal'} ` +
			`stdout=${JSON.stringify(sh.stdout || '')} stderr=${JSON.stringify(sh.stderr || '')}`
	);
	if (sh.status !== 0) fail(`direct sh -c exited ${sh.status ?? 'signal'}`);
	const marker = fs.existsSync(path.join(shRoot, 'marker'))
		? fs.readFileSync(path.join(shRoot, 'marker'), 'utf8') : null;
	if (marker !== 'hello\n') fail(`/marker was ${JSON.stringify(marker)}, expected "hello\\n"`);
} finally {
	fs.rmSync(shRoot, { recursive: true, force: true });
}

/* ---- 3. relink make + asyncify ----------------------------------------- */

fs.mkdirSync(BUILD_ROOT, { recursive: true });
const ld = resolveWasmLd();
const rtlib = resolveBuiltins();
for (const f of ['Makefile', 'src/job.o', 'lib/libgnu.a']) {
	if (!fs.existsSync(path.join(MAKE_SRC, f))) {
		fail(`make build tree incomplete: missing ${rel(path.join(MAKE_SRC, f))}`);
	}
}
const commons = ['--target=wasm32', '-matomics', '-mbulk-memory', `--sysroot=${SYSROOT}`, '-O2'];
const noforkC = path.join(BUILD_ROOT, 'make-compat-nofork.c');
fs.writeFileSync(noforkC,
	'/* Generated by check-make-recipe.mjs: keep make compat, drop its ENOSYS fork. */\n' +
	'#define fork wasm_make_compat_disabled_fork\n' +
	`#include "${MAKE_COMPAT_C}"\n`);
const noforkO = path.join(BUILD_ROOT, 'make-compat-nofork.o');
const shimO = path.join(BUILD_ROOT, 'forkshim.o');
let c = run(CLANG, [...commons, `-I${MAKE_COMPAT_DIR}`, `-include`, MAKE_COMPAT_H,
	'-c', noforkC, '-o', noforkO]);
if (c.status !== 0) fail(`compat recompile failed: ${c.stderr?.trim()}`);
c = run(CLANG, [...commons, '-c', FORKSHIM_C, '-o', shimO]);
if (c.status !== 0) fail(`forkshim compile failed: ${c.stderr?.trim()}`);

// Same object order as tools/wasm-alpine-v4/build-make.sh's final link.
const objs = [
	'ar', 'arscan', 'commands', 'default', 'dir', 'expand', 'file', 'function',
	'getopt', 'getopt1', 'guile', 'hash', 'implicit', 'job', 'load', 'loadapi',
	'main', 'misc', 'output', 'read', 'remake', 'rule', 'shuffle', 'signame',
	'strcache', 'variable', 'version', 'vpath',
].map((n) => path.join(MAKE_SRC, `src/${n}.o`));
objs.push(path.join(MAKE_SRC, 'src/posixos.o'), path.join(MAKE_SRC, 'src/remote-stub.o'),
	path.join(MAKE_SRC, 'lib/libgnu.a'));
c = run(CLANG, [...commons, `-fuse-ld=${ld}`, '-nostdlib', '-static',
	'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
	'-Wl,--export=__stack_pointer', '-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
	path.join(SYSROOT, 'lib/crt1.o'), noforkO, shimO, ...objs, rtlib, '-lc', '-o', LINKED_WASM]);
if (c.status !== 0) fail(`make relink failed: ${c.stderr?.trim()}`);
const a = run(process.execPath, [ASYNCIFY_JS, LINKED_WASM, MAKE_WASM], { stdio: 'inherit' });
if (a.status !== 0) fail('asyncify failed');
const makeMod = moduleInfo(MAKE_WASM);
for (const id of ['linux.syscall', 'linux.fork', 'linux.get_thread_area']) {
	if (!makeMod.imports.includes(id)) fail(`relinked make is missing import ${id}`);
}
for (const id of ['__stack_pointer:global', 'asyncify_get_state:function']) {
	if (!makeMod.exports.includes(id)) fail(`relinked make is missing export ${id}`);
}
console.error(`check-make-recipe: ${rel(MAKE_WASM)} imports: ${makeMod.imports.join(', ')}`);

/* ---- 4. real recipe ---------------------------------------------------- */

const makeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-make-recipe-'));
try {
	fs.mkdirSync(path.join(makeRoot, 'bin'), { recursive: true });
	fs.mkdirSync(path.join(makeRoot, 'usr/local/bin'), { recursive: true });
	fs.copyFileSync(BUSYBOX_WASM, path.join(makeRoot, 'bin/sh'));
	// The negative probe execve()s a real applet that exits 1, so a failed
	// recipe must be reported by make rather than silently succeeding.
	fs.copyFileSync(BUSYBOX_WASM, path.join(makeRoot, 'usr/local/bin/false'));
	fs.writeFileSync(path.join(makeRoot, 'Makefile'),
		'.PHONY: all fail\nall:\n\t@echo built > ran\nfail:\n\t@false\n');
	const mk = guestRun(MAKE_WASM, makeRoot, ['-f', '/Makefile', 'all']);
	console.error(
		`check-make-recipe: make -f /Makefile all -> rc=${mk.status ?? 'signal'} ` +
			`stdout=${JSON.stringify(mk.stdout || '')} stderr=${JSON.stringify(mk.stderr || '')}`
	);
	if (mk.status !== 0) fail(`make recipe exited ${mk.status ?? 'signal'}`);
	const ran = fs.existsSync(path.join(makeRoot, 'ran'))
		? fs.readFileSync(path.join(makeRoot, 'ran'), 'utf8') : null;
	if (ran !== 'built\n') fail(`/ran was ${JSON.stringify(ran)}, expected "built\\n"`);
	if (fs.existsSync(path.join(makeRoot, 'ran'))) fs.rmSync(path.join(makeRoot, 'ran'));

	const bad = guestRun(MAKE_WASM, makeRoot, ['-f', '/Makefile', 'fail']);
	console.error(
		`check-make-recipe: make -f /Makefile fail -> rc=${bad.status ?? 'signal'} ` +
			`stdout=${JSON.stringify(bad.stdout || '')} stderr=${JSON.stringify(bad.stderr || '')}`
	);
	if (bad.status === 0) fail('a failing recipe was reported as success');
	if (fs.existsSync(path.join(makeRoot, 'ran'))) fail('failing recipe created /ran');
} finally {
	fs.rmSync(makeRoot, { recursive: true, force: true });
}

console.log('PASS: wasm-linux make recipe via sh');
