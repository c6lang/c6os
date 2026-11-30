#!/usr/bin/env node
/*
 * R7 acceptance: the guest's own GNU make drives the full c6os wasm-core
 * chain inside wasm-linux, with the native host-spawn bridge disabled.
 *
 *   guest make -f /Makefile.guest check-wasm-core-guest
 *     -> guest /bin/c6            five real c6os TUs -> genuine wasm32 LLVM IR
 *     -> guest /bin/wasm-ll-link  each .ll -> .wasm
 *     -> guest /bin/wasm-merge    five modules -> build/wasm-core/c6os.wasm
 *     -> guest /bin/wasm-validate structural validation of that exact artifact
 *
 * The host does two things only:
 *   1. build phase: cross-compile the guest tool images (c6 via build-c6.sh if
 *      absent, plus wasm-ll-link / wasm-merge / wasm-validate) with the native
 *      wasm32 sysroot — the same recipe as the existing check-wasm-validate /
 *      check-wasm-merge scripts;
 *   2. final oracle: instantiate the guest-produced c6os.wasm to CONFIRM its
 *      exported behavior.  It never generates or repairs the artifact.
 *
 * Every guest phase runs through tools/wasm-linux/linux-host.mjs with
 * hostExec: { enabled: false }.  During that child process the host PATH holds
 * only shims that log and fail, so any native clang / wasm-ld / make / c6
 * spawn on the guest path is caught and reported.
 *
 * Stages in diagnostics:
 *   preflight, build-guest-tools, make-recipe, c6, ll-link, merge, validate,
 *   oracle, harness
 *
 * Exit codes: 0 = PASS (exact last stdout line
 *                  `PASS: guest make check-wasm-core inside wasm-linux`),
 *             1 = FAIL at stage <stage> (an available stage actually failed),
 *             3 = BLOCKED at stage <stage> (missing capability / artifact).
 * No stage is skipped and no partial run is reported as PASS.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const TOOLS_DIR = path.join(REPO_ROOT, 'tools/wasm-c6-compat');
const BUILD_ROOT = path.resolve(process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6');
const C6_WASM = path.join(BUILD_ROOT, 'c6.wasm');
const LINK_C = path.join(TOOLS_DIR, 'wasm-ll-link.c');
const LINK_WASM = path.join(BUILD_ROOT, 'wasm-ll-link.wasm');
const MERGE_C = path.join(TOOLS_DIR, 'wasm-merge.c');
const MERGE_WASM = path.join(BUILD_ROOT, 'wasm-merge.wasm');
const VALIDATE_C = path.join(TOOLS_DIR, 'wasm-validate.c');
const VALIDATE_WASM = path.join(BUILD_ROOT, 'wasm-validate.wasm');
const BUILD_C6_SH = path.join(TOOLS_DIR, 'build-c6.sh');
const TEMPLATE = path.join(HERE, 'Makefile.guest');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const LINUX_BUILD = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const BUSYBOX_WASM = path.join(LINUX_BUILD, 'busybox.wasm');
const MAKE_WASM = path.join(LINUX_BUILD, 'make-recipe-async.wasm');
const SYSROOT = path.join(LINUX_BUILD, 'sysroot');
const REPO_MAKEFILE = path.join(REPO_ROOT, 'Makefile');
const CLANG = process.env.MUSL_CC || 'clang';
const HOST_EXEC = Object.freeze({ enabled: false }); // explicit: no spawn bridge
const IR_FLAGS = ['--target=wasm32-unknown-unknown', '-nostdlib',
	'-Iinclude', '-Iabi/wasm-linux', '-Iport/wasm', '--emit-llvm'];
const SOURCE_DIRS = ['include', 'abi/wasm-linux', 'port/wasm', 'tests/wasm', 'kernel'];
const GUEST_ENV = Object.freeze({
	HOME: '/home', TMPDIR: '/tmp', TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
	PATH: '/bin:/usr/bin',
});
const GUEST_TOOL_BINARIES = ['/bin/c6', '/bin/wasm-ll-link', '/bin/wasm-merge',
	'/bin/wasm-validate'];
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'g++',
	'wasm-ld', 'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy', 'wasm-opt',
	'make', 'gmake', 'c6', 'node', 'nodejs', 'sh', 'bash'];
const FORBIDDEN_RECIPE = /\b(clang|clang-[0-9]+|cc|gcc|g\+\+|wasm-ld|ld\.lld|llvm-[a-z0-9-]+|node|nodejs|bash|make|gmake)\b/i;
const WASM_MAGIC = '0061736d01000000';
const TUS = [
	{ src: 'kernel/tick.c6', slug: 'tick' },
	{ src: 'port/wasm/port_wasm.c6', slug: 'port_wasm' },
	{ src: 'port/wasm/c6os_wasm.c6', slug: 'c6os_wasm' },
	{ src: 'abi/wasm-linux/wasm_syscall.c6', slug: 'wasm_syscall' },
	{ src: 'tests/wasm/wasm_core_main.c6', slug: 'wasm_core_main' },
];
const REQUIRED_EXPORTS = [
	['memory', 'memory'], ['c6os_init', 'function'], ['c6os_tick', 'function'],
	['c6os_run', 'function'], ['c6os_tick_count', 'function'],
	['c6os_yield_count', 'function'],
];

let tempRoot = '';

function cleanup() {
	if (tempRoot) {
		fs.rmSync(tempRoot, { recursive: true, force: true });
		tempRoot = '';
	}
}

function note(msg) {
	console.error(`check-guest-make-core: ${msg}`);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || '.';
}

function blocked(stage, reason) {
	console.error(`BLOCKED at stage ${stage}: ${reason}`);
	cleanup();
	process.exit(3);
}

function fail(stage, msg) {
	console.error(`FAIL at stage ${stage}: ${msg}`);
	cleanup();
	process.exit(1);
}

function show(label, r) {
	const err = (r.stderr || '').split('\n').filter(Boolean).slice(-6).join(' | ');
	note(`${label} -> rc=${r.status ?? 'signal'}, ` +
		`stdout=${JSON.stringify((r.stdout || '').slice(0, 300))}, ` +
		`stderr=${JSON.stringify(err.slice(0, 900))}`);
}

/* ---- native build phase: guest tool images only ------------------------ */

function resolveWasmLd() {
	if (process.env.MUSL_LD) return process.env.MUSL_LD;
	const r = spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'],
		{ encoding: 'utf8' });
	const printed = (r.stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return 'wasm-ld';
}

function findBuiltins() {
	if (process.env.WASM_LINUX_COMPILER_RT) return process.env.WASM_LINUX_COMPILER_RT;
	const roots = [];
	const resdir = spawnSync(CLANG, ['--print-resource-dir'], { encoding: 'utf8' });
	if ((resdir.stdout || '').trim()) roots.push((resdir.stdout || '').trim());
	roots.push(process.env.WASI_SDK_PATH,
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk'),
		'/tmp/wasm-alpine/wasi-sdk-29', '/usr/lib/llvm-19');
	const dirs = [];
	for (const root of roots.filter(Boolean)) {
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
	return '';
}

function buildGuestTool(src, out, label) {
	if (fs.existsSync(out)) return;
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))) {
		blocked('build-guest-tools',
			`${label} missing and no musl wasm32 sysroot at ${rel(SYSROOT)}`);
	}
	const builtins = findBuiltins();
	if (!builtins) {
		blocked('build-guest-tools',
			`${label} missing and no wasm32 compiler-rt (set WASM_LINUX_COMPILER_RT)`);
	}
	const args = ['--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`, `-fuse-ld=${resolveWasmLd()}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), src, builtins,
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', out];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	note(`cross-compile ${label} -> rc=${r.status ?? 'signal'}`);
	if (r.status !== 0 || r.error || !fs.existsSync(out)) {
		blocked('build-guest-tools', `${label} cross-compile failed: ` +
			(r.stderr || r.error?.message || '').slice(-400).replace(/\n/g, ' | '));
	}
}

function ensureGuestTools() {
	if (fs.existsSync(C6_WASM)) {
		note(`guest c6 image: ${rel(C6_WASM)} (${fs.statSync(C6_WASM).size} bytes)`);
	} else {
		note(`guest c6 image missing; running tools/wasm-c6-compat/build-c6.sh ` +
			'(native guest-tool build phase)');
		const r = spawnSync('bash', [BUILD_C6_SH], {
			cwd: REPO_ROOT, encoding: 'utf8', env: process.env, timeout: 600000,
			maxBuffer: 64 * 1024 * 1024,
		});
		show('build-c6.sh', { status: r.status, stdout: r.stdout, stderr: r.stderr });
		if (r.error || r.status !== 0 || !fs.existsSync(C6_WASM)) {
			blocked('build-guest-tools', `cannot build guest c6 image: ` +
				(r.error?.message || r.stderr || '').slice(-400).replace(/\n/g, ' | '));
		}
	}
	buildGuestTool(LINK_C, LINK_WASM, 'wasm-ll-link.wasm');
	buildGuestTool(MERGE_C, MERGE_WASM, 'wasm-merge.wasm');
	buildGuestTool(VALIDATE_C, VALIDATE_WASM, 'wasm-validate.wasm');
}

function requireGuestModule(file, label, stage = 'build-guest-tools') {
	if (!fs.existsSync(file)) {
		blocked(stage, `missing guest module ${rel(file)} (${label})`);
	}
	const bytes = fs.readFileSync(file);
	if (!WebAssembly.validate(bytes)) {
		fail(stage, `${rel(file)} (${label}) is not a valid wasm module`);
	}
	const mod = new WebAssembly.Module(bytes);
	for (const imp of WebAssembly.Module.imports(mod)) {
		if (!['linux.syscall', 'linux.get_thread_area'].includes(`${imp.module}.${imp.name}`)) {
			fail(stage,
				`unexpected import ${imp.module}.${imp.name} in ${rel(file)} (${label})`);
		}
	}
}

function requireGuestMake(file) {
	if (!fs.existsSync(file)) {
		blocked('make-recipe',
			`guest make image missing at ${rel(file)} (run tools/wasm-linux/check-make-recipe.mjs)`);
	}
	let mod;
	try {
		mod = new WebAssembly.Module(fs.readFileSync(file));
	} catch (err) {
		blocked('make-recipe', `${rel(file)} is not a valid wasm module: ${err.message}`);
	}
	const imports = WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`);
	for (const want of ['linux.fork', 'linux.syscall', 'linux.get_thread_area']) {
		if (!imports.includes(want)) blocked('make-recipe', `${rel(file)} lacks import ${want}`);
	}
	const exports = WebAssembly.Module.exports(mod).map((e) => `${e.name}:${e.kind}`);
	for (const want of ['__stack_pointer:global', 'asyncify_get_state:function']) {
		if (!exports.includes(want)) blocked('make-recipe', `${rel(file)} lacks export ${want}`);
	}
}

function requireGuestSh(file) {
	if (!fs.existsSync(file)) {
		blocked('preflight',
			`guest /bin/sh image missing at ${rel(file)} (run tools/wasm-linux/build-busybox.sh)`);
	}
	const bytes = fs.readFileSync(file);
	if (!WebAssembly.validate(bytes)) {
		blocked('preflight', `${rel(file)} is not a valid wasm module`);
	}
	requireGuestModule(file, 'guest /bin/sh', 'preflight');
}

/* ---- guest Makefile template guards ----------------------------------- */

function checkGuestTemplate(text) {
	if (!/^check-wasm-core-guest:/m.test(text)) {
		blocked('preflight', 'Makefile.guest has no check-wasm-core-guest target');
	}
	if (!/^WASM_BUILD\s*:=\s*build\/wasm-core\s*$/m.test(text)) {
		blocked('preflight', 'Makefile.guest does not build into build/wasm-core');
	}
	if (!/c6os\.wasm/.test(text)) {
		blocked('preflight', 'Makefile.guest never names c6os.wasm');
	}
	const recipes = text.split('\n').filter((line) => line.startsWith('\t'));
	const seen = new Set();
	for (const line of recipes) {
		const cmd = line.replace(/^\t+/, '').replace(/^@/, '').trim();
		if (!cmd || cmd.startsWith('#')) continue;
		const first = cmd.split(/\s+/)[0];
		if (!GUEST_TOOL_BINARIES.includes(first)) {
			blocked('preflight',
				`Makefile.guest recipe invokes "${first}", not one of ` +
				GUEST_TOOL_BINARIES.join(', '));
		}
		const bad = FORBIDDEN_RECIPE.exec(cmd);
		if (bad) {
			blocked('preflight',
				`Makefile.guest recipe mentions native tool "${bad[0]}": ${cmd}`);
		}
		seen.add(first);
	}
	for (const tool of GUEST_TOOL_BINARIES) {
		if (!seen.has(tool)) {
			blocked('preflight', `Makefile.guest never executes guest ${tool}`);
		}
	}
}

/* ---- throwaway guest root --------------------------------------------- */

function makeRestrictedEnv(root) {
	const bin = path.join(root, 'no-native-tools');
	fs.mkdirSync(bin, { recursive: true });
	const log = path.join(root, 'native-tool.log');
	for (const name of NATIVE_TOOLS) {
		fs.writeFileSync(path.join(bin, name),
			`#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\nexit 97\n`,
			{ mode: 0o755 });
	}
	return { env: { ...process.env, PATH: bin }, log };
}

function guestPath(root, relPath) {
	return path.join(root, relPath);
}

function prepareGuestRoot() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-make-core-'));
	for (const dir of ['bin', 'usr/bin', 'home', 'tmp', 'dev'])
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	fs.writeFileSync(path.join(root, 'dev/null'), '');
	for (const dir of SOURCE_DIRS) {
		fs.cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
	}
	fs.copyFileSync(TEMPLATE, path.join(root, 'Makefile.guest'));
	const installs = [
		['bin/sh', BUSYBOX_WASM],
		['bin/make', MAKE_WASM],
		['bin/c6', C6_WASM],
		['bin/wasm-ll-link', LINK_WASM],
		['bin/wasm-merge', MERGE_WASM],
		['bin/wasm-validate', VALIDATE_WASM],
	];
	for (const [relPath, src] of installs) {
		fs.copyFileSync(src, guestPath(root, relPath));
		fs.chmodSync(guestPath(root, relPath), 0o755); // guest PATH lookup needs X_OK
	}
	/* Directories are harness-provided environment, so the guest Makefile
	 * recipes only ever invoke the four chain tools. */
	for (const tu of TUS) {
		const ll = `build/wasm-core/${tu.src.replace(/\.c6$/, '.ll')}`;
		fs.mkdirSync(path.dirname(guestPath(root, ll)), { recursive: true });
	}
	return root;
}

/* Every guest phase is a real wasm32-linux process with hostExec disabled. */
function runGuestMake(root, env) {
	const args = ['-f', '/Makefile.guest', 'check-wasm-core-guest'];
	const script = `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(guestPath(root, 'bin/make'))}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: ['make', ...${JSON.stringify(args)}],
  env: ${JSON.stringify(GUEST_ENV)},
  hostExec: { enabled: false },
  verbose: false,
});
process.exit(code);
`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 240000,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) {
		fail('make-recipe', `cannot run guest make under linux-host.mjs: ${r.error.message}`);
	}
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/* ---- artifact inspection ---------------------------------------------- */

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

function inspectArtifacts(root) {
	const state = {
		missingLl: [], badLl: [], missingWasm: [], badWasm: [],
		merged: guestPath(root, 'build/wasm-core/c6os.wasm'), mergedBytes: null,
	};
	for (const tu of TUS) {
		const llRel = `build/wasm-core/${tu.src.replace(/\.c6$/, '.ll')}`;
		const wasmRel = `build/wasm-core/${tu.src.replace(/\.c6$/, '.wasm')}`;
		const ll = guestPath(root, llRel);
		const wasm = guestPath(root, wasmRel);
		if (!fs.existsSync(ll)) state.missingLl.push(llRel);
		else if (!genuineIR(fs.readFileSync(ll, 'utf8'))) state.badLl.push(llRel);
		if (!fs.existsSync(wasm)) {
			state.missingWasm.push(wasmRel);
			continue;
		}
		const bytes = fs.readFileSync(wasm);
		const magicOk = bytes.length >= 8 &&
			bytes.subarray(0, 8).toString('hex') === WASM_MAGIC;
		let valid = false;
		try { valid = magicOk && WebAssembly.validate(bytes); } catch { valid = false; }
		if (!valid) state.badWasm.push(wasmRel);
	}
	if (fs.existsSync(state.merged)) state.mergedBytes = fs.readFileSync(state.merged);
	return state;
}

function diagnoseMakeFailure(state, r) {
	const out = `${r.stdout}\n${r.stderr}`;
	let stage = 'make-recipe';
	if (out.includes('/bin/c6 --target=wasm32-unknown-unknown')) {
		if (state.missingLl.length || state.badLl.length) stage = 'c6';
		else if (state.missingWasm.length || state.badWasm.length) stage = 'll-link';
		else if (!state.mergedBytes) stage = 'merge';
		else stage = 'validate';
	}
	const detail = (r.stderr || '').split('\n').filter(Boolean).slice(-6).join(' | ');
	fail(stage, `guest make -f /Makefile.guest check-wasm-core-guest exited ` +
		`rc=${r.status}; ${detail.slice(0, 1200)}`);
}

function requireSuccessfulArtifacts(state, r) {
	if (state.missingLl.length || state.badLl.length) {
		fail('c6', `guest c6 did not produce genuine wasm32 IR for ` +
			[...state.missingLl, ...state.badLl].join(', '));
	}
	if (state.missingWasm.length || state.badWasm.length) {
		fail('ll-link', `guest wasm-ll-link did not produce a valid module for ` +
			[...state.missingWasm, ...state.badWasm].join(', '));
	}
	if (!state.mergedBytes) {
		fail('merge', 'guest wasm-merge left no build/wasm-core/c6os.wasm');
	}
	if (state.mergedBytes.subarray(0, 8).toString('hex') !== WASM_MAGIC) {
		fail('merge', 'guest c6os.wasm does not start with the wasm magic');
	}
	if (!WebAssembly.validate(state.mergedBytes)) {
		fail('merge', 'guest c6os.wasm is not a structurally valid wasm module');
	}
	if (!/^PASS: wasm-validate: c6os$/m.test(r.stdout)) {
		fail('validate', 'guest wasm-validate stdout lacks ' +
			'"PASS: wasm-validate: c6os": ' + JSON.stringify(r.stdout.slice(-400)));
	}
}

/* ---- final host oracle: instantiate only, never generate -------------- */

function hostOracle(bytes) {
	const mod = new WebAssembly.Module(bytes);
	const exported = WebAssembly.Module.exports(mod);
	for (const [name, kind] of REQUIRED_EXPORTS) {
		if (!exported.some((e) => e.name === name && e.kind === kind))
			fail('oracle', `merged artifact lacks ${kind} export ${name}`);
	}
	let instance = null;
	const written = [];
	let readQueue = Buffer.from('from-host\n', 'utf8');
	let exitCode = null;
	let nowCalls = 0;
	const mem = () => new Uint8Array(instance.exports.memory.buffer);
	const env = {
		memset: (p, c, n) => { mem().fill(c & 0xff, p, p + n); return p; },
		memcpy: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
		memmove: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
		c6_wasm_write: (p, n) => {
			const chunk = Buffer.from(mem().subarray(p, p + n));
			written.push(chunk.toString('utf8'));
			return n;
		},
		c6_wasm_read: (p, n) => {
			const got = Math.min(n, readQueue.length);
			if (got > 0) {
				mem().set(readQueue.subarray(0, got), p);
				readQueue = readQueue.subarray(got);
			}
			return got;
		},
		c6_wasm_now: () => { nowCalls++; return BigInt(Date.now()) * 1000000n; },
		c6_wasm_exit: (code) => { exitCode = Number(code); },
		__c6_th_join_all: () => {},
		c6_wasm_socket_open: () => -38,
		c6_wasm_socket_connect: () => -38,
		c6_wasm_socket_send: () => -38,
		c6_wasm_socket_recv: () => -38,
		c6_wasm_socket_sendto: () => -38,
		c6_wasm_socket_recvfrom: () => -38,
		c6_wasm_socket_close: () => -38,
		c6_wasm_poll_get: () => 0,
		c6_wasm_getsockopt: () => -38,
		c6_wasm_fs_open: () => -38,
		c6_wasm_fs_read: () => -38,
		c6_wasm_fs_write: () => -38,
		c6_wasm_fs_close: () => -38,
		c6_wasm_fs_fstat: () => -38,
		c6_wasm_fs_lseek: () => -38n,
		c6_wasm_fs_getcwd: () => -38,
		c6_wasm_module_load: () => -38,
		c6_wasm_module_start: () => -38,
		c6_wasm_module_step: () => -38,
		c6_wasm_module_exit: () => -38,
	};
	const imports = { env, linux: { syscall: () => 0, get_thread_area: () => 0 } };
	for (const imp of WebAssembly.Module.imports(mod)) {
		const table = imports[imp.module];
		if (!table || !Object.prototype.hasOwnProperty.call(table, imp.name))
			fail('oracle', `merged artifact has unresolved import ${imp.module}.${imp.name}`);
	}
	instance = new WebAssembly.Instance(mod, imports);
	instance.exports.c6os_init();
	const ticksBefore = Number(instance.exports.c6os_tick_count());
	if (ticksBefore !== 0) fail('oracle', `tick count ${ticksBefore} after c6os_init`);
	for (let i = 0; i < 3; i++) instance.exports.c6os_tick();
	const ticksAfterHost = Number(instance.exports.c6os_tick_count());
	if (ticksAfterHost !== 3) fail('oracle', `3 host ticks advanced ${ticksAfterHost}`);
	const runCode = instance.exports.c6os_run();
	const finalTicks = Number(instance.exports.c6os_tick_count());
	const yields = Number(instance.exports.c6os_yield_count());
	/* Same contract as tools/wasm-run/run-wasm-core.js: prefer c6_wasm_exit(),
	 * else c6os_run()'s return value (wasm_syscall_exit_code()). */
	if (exitCode === null) exitCode = Number(runCode);
	const text = written.join('');
	const checks = [
		['hello', /c6os wasm core: hello\n/],
		['ticks', new RegExp(`c6os wasm core: ticks=${ticksAfterHost}\\n`)],
		['clock', /c6os wasm core: clock=ok\n/],
		['sleep', /c6os wasm core: sleep=2\n/],
		['echo', /c6os wasm core: echo=from-host\n/],
		['brk', /c6os wasm core: brk=ok\n/],
		['badfd', /c6os wasm core: badfd=ok\n/],
	];
	for (const [name, re] of checks)
		if (!re.test(text)) fail('oracle', `missing ${name} in guest writes: ${JSON.stringify(text)}`);
	const m = /c6os wasm core: tick_after_sleep=(\d+)\n/.exec(text);
	if (!m || Number(m[1]) <= ticksAfterHost)
		fail('oracle', `nanosleep did not advance ticks: ${JSON.stringify(text)}`);
	if (nowCalls < 1) fail('oracle', 'c6_wasm_now() import was never called');
	if (exitCode !== 0) fail('oracle', `nonzero exit code ${exitCode}`);
	return { ticksAfterHost, tickAfterSleep: Number(m[1]), finalTicks, yields,
		nowCalls, exitCode, hostWrites: text.length };
}

/* ---- main -------------------------------------------------------------- */

function main() {
	const makefileSha = crypto.createHash('sha256')
		.update(fs.readFileSync(REPO_MAKEFILE)).digest('hex');

	/* ---- stage: preflight -------------------------------------------- */
	const missing = [];
	for (const f of [HOST_JS, BUSYBOX_WASM, MAKE_WASM, LINK_C, MERGE_C, VALIDATE_C,
		TEMPLATE, BUILD_C6_SH]) {
		if (!fs.existsSync(f)) missing.push(rel(f));
	}
	for (const dir of SOURCE_DIRS) {
		if (!fs.existsSync(path.join(REPO_ROOT, dir))) missing.push(`${dir}/`);
	}
	for (const tu of TUS) {
		if (!fs.existsSync(path.join(REPO_ROOT, tu.src))) missing.push(tu.src);
	}
	if (missing.length) {
		blocked('preflight', `missing prerequisites: ${[...new Set(missing)].join(', ')}`);
	}
	const template = fs.readFileSync(TEMPLATE, 'utf8');
	checkGuestTemplate(template);
	requireGuestMake(MAKE_WASM);
	requireGuestSh(BUSYBOX_WASM);
	note(`hostExec={enabled:false}; native PATH shims: ${NATIVE_TOOLS.join(', ')}`);

	/* ---- stage: build-guest-tools (native images only) --------------- */
	ensureGuestTools();
	requireGuestModule(LINK_WASM, 'guest wasm-ll-link');
	requireGuestModule(MERGE_WASM, 'guest wasm-merge');
	requireGuestModule(VALIDATE_WASM, 'guest wasm-validate');
	requireGuestModule(C6_WASM, 'guest c6');
	note(`guest tools: c6=${fs.statSync(C6_WASM).size}B ` +
		`ll-link=${fs.statSync(LINK_WASM).size}B merge=${fs.statSync(MERGE_WASM).size}B ` +
		`validate=${fs.statSync(VALIDATE_WASM).size}B make=${fs.statSync(MAKE_WASM).size}B`);

	/* ---- stage: guest make recipe ------------------------------------ */
	tempRoot = prepareGuestRoot();
	const root = tempRoot;
	const { env, log } = makeRestrictedEnv(root);
	const mergedBefore = fs.existsSync(guestPath(root, 'build/wasm-core/c6os.wasm'));
	if (mergedBefore) fail('make-recipe', 'guest artifact exists before make (not a fresh build)');
	note(`guest root ${rel(root)}; target check-wasm-core-guest; ` +
		`guest cwd=/; PATH=${GUEST_ENV.PATH}`);
	const started = Date.now();
	const r = runGuestMake(root, env);
	const elapsed = ((Date.now() - started) / 1000).toFixed(1);
	show(`guest make check-wasm-core-guest (${elapsed}s)`, r);

	const state = inspectArtifacts(root);
	if (r.status !== 0) diagnoseMakeFailure(state, r);
	requireSuccessfulArtifacts(state, r);

	/* Prove the guest make itself drove each chain step. */
	const drove = {
		'/bin/c6': (r.stdout.match(/^\/bin\/c6 --target=wasm32-unknown-unknown/gm) || []).length,
		'/bin/wasm-ll-link': (r.stdout.match(/^\/bin\/wasm-ll-link /gm) || []).length,
		'/bin/wasm-merge': (r.stdout.match(/^\/bin\/wasm-merge /gm) || []).length,
		'/bin/wasm-validate': (r.stdout.match(/^\/bin\/wasm-validate /gm) || []).length,
	};
	if (drove['/bin/c6'] < TUS.length || drove['/bin/wasm-ll-link'] < TUS.length ||
	    drove['/bin/wasm-merge'] < 1 || drove['/bin/wasm-validate'] < 1) {
		fail('make-recipe', 'guest make stdout does not show every expected recipe: ' +
			JSON.stringify(drove));
	}
	for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) {
		if (/c6\.fptr|wasm-merge: .*modules ->|PASS: wasm-validate: c6os/.test(line)) {
			note(`guest log: ${line.trim()}`);
		}
	}
	note(`make recipes executed: c6=${drove['/bin/c6']} ` +
		`ll-link=${drove['/bin/wasm-ll-link']} merge=${drove['/bin/wasm-merge']} ` +
		`validate=${drove['/bin/wasm-validate']}`);

	/* ---- stage: harness spawn audit ---------------------------------- */
	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	note(`native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail('harness', `native tool invoked on guest path: ${native.trim()}`);

	/* ---- stage: oracle (instantiate/check only, never generate) ------ */
	note('host oracle instantiates the guest-produced artifact (no generation)');
	const oracle = hostOracle(state.mergedBytes);
	note(`artifact=build/wasm-core/c6os.wasm size=${state.mergedBytes.length} bytes ` +
		`(host copy ${rel(state.merged)})`);
	note(`oracle: init=ok ticks_after_host=${oracle.ticksAfterHost} ` +
		`tick_after_sleep=${oracle.tickAfterSleep} final_ticks=${oracle.finalTicks} ` +
		`yields=${oracle.yields} now_calls=${oracle.nowCalls} exit=${oracle.exitCode} ` +
		`host_writes=${oracle.hostWrites}B`);

	const makefileAfter = crypto.createHash('sha256')
		.update(fs.readFileSync(REPO_MAKEFILE)).digest('hex');
	if (makefileAfter !== makefileSha)
		fail('harness', 'repository Makefile changed during the guest build');
	note(`repository Makefile untouched (sha256 ${makefileSha.slice(0, 12)}…)`);

	cleanup();
	console.log('PASS: guest make check-wasm-core inside wasm-linux');
}

try {
	main();
} catch (err) {
	console.error(`FAIL at stage harness: ${err?.stack || err}`);
	cleanup();
	process.exit(1);
}
