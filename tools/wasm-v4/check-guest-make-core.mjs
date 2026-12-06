#!/usr/bin/env node
/*
 * R7 acceptance: the REAL guest `make check-wasm-core` inside wasm-linux.
 *
 * R6 proved the chain by calling guest c6 / wasm-ll-link / wasm-merge /
 * wasm-validate directly from the harness.  R7 must prove the same chain is
 * driven by a guest GNU make whose recipes are executed by a guest shell, all
 * with the native host-spawn bridge explicitly disabled.
 *
 * Every guest phase runs as a wasm32-linux process under linux-host.mjs with
 * `hostExec: { enabled: false }`; only the native BUILD phase below (which
 * produces the wasm images the guest then executes) uses host clang/wasm-ld/
 * wasm-opt.  That build phase is not part of the proof.
 *
 * Guest process tree driven by this file:
 *
 *   /bin/make.wasm  check-wasm-core                 (GNU make 4.4.1, Asyncify)
 *     -> make execs /bin/c6.wasm directly per TU (fast path, no shell)
 *     -> /bin/sh  -c 'for f in ...; /bin/wasm-ll-link.wasm ...'
 *     -> /bin/wasm-merge.wasm  <5 .ll.wasm> -o build/wasm-core/c6os.wasm
 *     -> /bin/wasm-validate.wasm  build/wasm-core/c6os.wasm
 *                                  -> exact stdout `PASS: wasm-validate: c6os`
 *
 * The Makefile is the repository Makefile copied into the guest root:
 * WASM_GUEST=1 selects the guest recipes.  In that mode the .ll rule calls
 * WASM_C6=/bin/c6.wasm without the native `$@.log` redirection (under
 * linux-host.mjs that redirect silences every later recipe, including the
 * validator's PASS line), the per-TU ll-link loop and the merger use the guest
 * images, and check-wasm-core ends with the guest validator.  No
 * clang/wasm-ld/node appears in any guest recipe.
 *
 * After make returns, the host oracle ONLY instantiates the artifact the guest
 * produced and confirms its exported behavior; it never builds or repairs it.
 *
 * Exit codes: 0 = every stage passed (exact PASS line below),
 *             1 = an available stage actually failed (FAIL at stage <name>),
 *             3 = BLOCKED at stage build-guest-tools (missing native build
 *                 prerequisites; nothing is skipped or faked).
 *
 * Success ends with exactly:
 *   PASS: guest make check-wasm-core inside wasm-linux
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const C6_TOOLS = path.join(REPO_ROOT, 'tools/wasm-c6-compat');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const ASYNCIFY_JS = path.join(REPO_ROOT, 'tools/wasm-linux/asyncify.mjs');
const FORKSHIM_C = path.join(REPO_ROOT, 'tools/wasm-linux/forkshim.c');
const BUILD_C6_SH = path.join(C6_TOOLS, 'build-c6.sh');
const BUILD_BUSYBOX_SH = path.join(REPO_ROOT, 'tools/wasm-linux/build-busybox.sh');
const MAKE_RECIPE_CHECK = path.join(REPO_ROOT, 'tools/wasm-linux/check-make-recipe.mjs');
const MAKE_FILE = path.join(REPO_ROOT, 'Makefile');

const C6_BUILD = path.resolve(process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6');
const LINUX_BUILD = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const SYSROOT = path.join(LINUX_BUILD, 'sysroot');

const C6_WASM = path.join(C6_BUILD, 'c6.wasm');
const LINK_C = path.join(C6_TOOLS, 'wasm-ll-link.c');
const LINK_WASM = path.join(C6_BUILD, 'wasm-ll-link.wasm');
const MERGE_C = path.join(C6_TOOLS, 'wasm-merge.c');
const MERGE_WASM = path.join(C6_BUILD, 'wasm-merge.wasm');
const VALIDATE_C = path.join(C6_TOOLS, 'wasm-validate.c');
const VALIDATE_WASM = path.join(C6_BUILD, 'wasm-validate.wasm');

const MAKE_WASM = path.join(LINUX_BUILD, 'make-recipe-async.wasm');
const BUSYBOX_WASM = path.join(LINUX_BUILD, 'busybox.wasm');
const BUSYBOX_SRC = path.join(LINUX_BUILD, 'busybox-src');
const BUSYBOX_COMPAT_O = path.join(LINUX_BUILD, 'busybox-build/wasm-compat.o');
const SH_WASM = path.join(LINUX_BUILD, 'sh-async.wasm');
const SH_LINKED = path.join(LINUX_BUILD, 'sh-fork-linked.wasm');

const CLANG = process.env.MUSL_CC || 'clang';
const GUEST_ENV = Object.freeze({
	HOME: '/home', TMPDIR: '/tmp', TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
	PATH: '/bin',
	/* Select the guest recipes in the repository Makefile; every tool is a
	 * guest executable inside the exported wasm-linux root. */
	WASM_GUEST: '1',
	WASM_C6: '/bin/c6.wasm',
	WASM_LL_LINK: '/bin/wasm-ll-link.wasm',
	WASM_MERGE: '/bin/wasm-merge.wasm',
	WASM_VALIDATE: '/bin/wasm-validate.wasm',
});
const HOST_TOOL_IMPORTS = ['linux.syscall', 'linux.get_thread_area'];
const ASYNC_IMPORTS = ['linux.syscall', 'linux.fork', 'linux.get_thread_area'];
const ASYNC_EXPORTS = [
	'__stack_pointer:global', 'asyncify_get_state:function',
	'asyncify_start_unwind:function', 'asyncify_stop_unwind:function',
	'asyncify_start_rewind:function', 'asyncify_stop_rewind:function',
];
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'g++',
	'wasm-ld', 'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy', 'wasm-opt',
	'make', 'gmake', 'c6', 'node', 'nodejs', 'bash'];
const WASM_MAGIC = '0061736d01000000';
const GUEST_BUILD = 'build/wasm-core';
/* The five real c6os translation units, in Makefile WASM_SRCS order. */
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

/* ---- reporting --------------------------------------------------------- */

function note(msg) {
	console.error(`check-guest-make-core: ${msg}`);
}

function cleanup() {
	if (tempRoot) {
		if (process.env.WASM_GUEST_KEEP === '1') {
			console.error(`check-guest-make-core: kept guest root ${tempRoot} ` +
				'(WASM_GUEST_KEEP=1)');
			tempRoot = '';
			return;
		}
		fs.rmSync(tempRoot, { recursive: true, force: true });
		tempRoot = '';
	}
}

function fail(stage, msg) {
	console.error(`FAIL at stage ${stage}: ${msg}`);
	cleanup();
	process.exit(1);
}

function blocked(stage, reason) {
	console.error(`BLOCKED at stage ${stage}: ${reason}`);
	cleanup();
	process.exit(3);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || '.';
}

function show(label, r) {
	const err = (r.stderr || '').split('\n').filter(Boolean).slice(-6).join(' | ');
	note(`${label} -> rc=${r.status ?? 'signal'}, ` +
		`stdout=${JSON.stringify((r.stdout || '').slice(0, 500))}` +
		`, stderr=${JSON.stringify(err.slice(0, 800))}`);
}

/* ---- guest artifact naming -------------------------------------------- */

function llRel(tu) {
	return `${GUEST_BUILD}/${tu.src.replace(/\.c6$/, '.ll')}`;
}

function llWasmRel(tu) {
	return `${llRel(tu)}.wasm`;
}

/* Guest-relative path -> host path inside the exported guest root. */
function hostPathOf(root, guestRel) {
	return path.join(root, ...guestRel.replace(/^\/+/, '').split('/'));
}

function moduleInfo(file) {
	const m = new WebAssembly.Module(fs.readFileSync(file));
	return {
		imports: WebAssembly.Module.imports(m).map((i) => `${i.module}.${i.name}`),
		exports: WebAssembly.Module.exports(m).map((e) => `${e.name}:${e.kind}`),
	};
}

function isWasmModule(file) {
	if (!fs.existsSync(file)) return false;
	const bytes = fs.readFileSync(file);
	return bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === WASM_MAGIC;
}

function requireGuestTool(file, label, { async = false } = {}) {
	if (!fs.existsSync(file)) {
		blocked('build-guest-tools', `${label} missing at ${rel(file)}`);
	}
	if (!WebAssembly.validate(fs.readFileSync(file))) {
		fail('build-guest-tools', `${rel(file)} is not a valid wasm module`);
	}
	const info = moduleInfo(file);
	const allowed = async ? ASYNC_IMPORTS : HOST_TOOL_IMPORTS;
	for (const imp of info.imports) {
		if (!allowed.includes(imp)) {
			fail('build-guest-tools', `${label} has unexpected import ${imp}`);
		}
	}
	if (!info.exports.includes('_start:function')) {
		fail('build-guest-tools', `${label} does not export _start (${rel(file)})`);
	}
	if (async) {
		if (!info.imports.includes('linux.fork')) {
			fail('build-guest-tools', `${label} is not fork-capable (no linux.fork import)`);
		}
		for (const ex of ASYNC_EXPORTS) {
			if (!info.exports.includes(ex)) {
				fail('build-guest-tools', `${label} lacks Asyncify export ${ex}`);
			}
		}
	}
	return info;
}

/* ---- native build phase (never part of the guest proof) ---------------- */

function runNative(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: REPO_ROOT, ...opts });
	if (r.error) blocked('build-guest-tools', `cannot run ${cmd}: ${r.error.message}`);
	return r;
}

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
	const roots = ['/tmp/wasm-alpine/wasi-sdk-29/lib/clang',
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk/lib/clang')];
	for (const root of roots) {
		if (!fs.existsSync(root)) continue;
		for (const v of fs.readdirSync(root).sort()) {
			const lib = path.join(root, v, 'lib');
			if (!fs.existsSync(lib)) continue;
			for (const t of fs.readdirSync(lib).sort()) {
				const hit = path.join(lib, t, 'libclang_rt.builtins.a');
				if (fs.existsSync(hit)) return hit;
			}
		}
	}
	return '';
}

function requireSysroot() {
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))) {
		blocked('build-guest-tools',
			`no musl wasm32 sysroot at ${rel(SYSROOT)}; run build-musl.sh first`);
	}
}

/* Same cross-compile recipe as check-wasm-validate.mjs / check-guest-wasm-core.mjs. */
function buildGuestTool(src, out, label) {
	if (fs.existsSync(out)) {
		note(`reusing ${rel(out)} (${fs.statSync(out).size} bytes)`);
		return;
	}
	requireSysroot();
	const builtins = findBuiltins();
	if (!builtins) {
		blocked('build-guest-tools', 'no wasm32 compiler-rt builtins ' +
			'(set WASM_LINUX_COMPILER_RT)');
	}
	const args = ['--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`, `-fuse-ld=${resolveWasmLd()}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), src, builtins,
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', out];
	const r = runNative(CLANG, args);
	note(`cross-compile ${label} -> rc=${r.status ?? 'signal'}`);
	if (r.status !== 0 || r.error || !fs.existsSync(out)) {
		blocked('build-guest-tools', `${label} cross-compile failed: ` +
			(r.stderr || r.error?.message || '').slice(-400).replace(/\n/g, ' | '));
	}
}

function ensureC6() {
	if (fs.existsSync(C6_WASM)) {
		note(`reusing ${rel(C6_WASM)} (${fs.statSync(C6_WASM).size} bytes)`);
		return;
	}
	note(`building guest c6 via ${rel(BUILD_C6_SH)} (native build phase)`);
	const r = runNative('bash', [BUILD_C6_SH], {
		stdio: 'inherit', timeout: 600000, maxBuffer: 64 * 1024 * 1024,
	});
	if (r.status !== 0 || !fs.existsSync(C6_WASM)) {
		blocked('build-guest-tools', `build-c6.sh exited ${r.status ?? 'signal'}`);
	}
}

function ensureMake() {
	if (fs.existsSync(MAKE_WASM)) {
		note(`reusing ${rel(MAKE_WASM)} (${fs.statSync(MAKE_WASM).size} bytes)`);
		return;
	}
	note('building Asyncify make via tools/wasm-linux/check-make-recipe.mjs ' +
		'(native build phase)');
	const r = runNative(process.execPath, [MAKE_RECIPE_CHECK], {
		stdio: 'inherit', timeout: 600000, maxBuffer: 64 * 1024 * 1024,
	});
	if (r.status !== 0 || !fs.existsSync(MAKE_WASM)) {
		blocked('build-guest-tools', `cannot build ${rel(MAKE_WASM)} ` +
			`(check-make-recipe.mjs exited ${r.status ?? 'signal'})`);
	}
}

function objectFiles(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'scripts') continue; // host kconfig objects
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...objectFiles(full));
		else if (entry.name.endsWith('.o')) out.push(full);
	}
	return out.sort();
}

/*
 * Relink BusyBox with the strong fork/vfork from forkshim.c (imports the async
 * `linux.fork`) and run the Asyncify pass, exactly like check-v4.mjs's
 * ensureAsyncSh().  The plain busybox.wasm has honest ENOSYS stubs instead and
 * therefore cannot run external recipe commands from ash.
 */
function ensureAsyncSh() {
	if (fs.existsSync(SH_WASM)) {
		const info = moduleInfo(SH_WASM);
		if (info.imports.includes('linux.fork') &&
		    info.exports.includes('asyncify_get_state:function') &&
		    info.exports.includes('_start:function')) {
			note(`reusing ${rel(SH_WASM)} (${fs.statSync(SH_WASM).size} bytes)`);
			return;
		}
		note(`${rel(SH_WASM)} is not an Asyncify fork-capable sh; rebuilding`);
	}
	requireSysroot();
	if (!fs.existsSync(BUSYBOX_WASM) || !fs.existsSync(BUSYBOX_SRC) ||
	    !fs.existsSync(BUSYBOX_COMPAT_O)) {
		note('BusyBox build tree missing; running build-busybox.sh (native build phase)');
		const r = runNative('bash', [BUILD_BUSYBOX_SH], {
			stdio: 'inherit', timeout: 900000, maxBuffer: 64 * 1024 * 1024,
			env: { ...process.env, WASM_LINUX_BUSYBOX_FORCE: '1' },
		});
		if (r.status !== 0 || !fs.existsSync(BUSYBOX_WASM)) {
			blocked('build-guest-tools',
				`build-busybox.sh exited ${r.status ?? 'signal'}`);
		}
	}
	const objects = objectFiles(BUSYBOX_SRC);
	if (!objects.length) {
		blocked('build-guest-tools', `no BusyBox objects under ${rel(BUSYBOX_SRC)}`);
	}
	const builtins = findBuiltins();
	if (!builtins) {
		blocked('build-guest-tools', 'no wasm32 compiler-rt builtins ' +
			'(set WASM_LINUX_COMPILER_RT)');
	}
	const commons = ['--target=wasm32', '-matomics', '-mbulk-memory',
		`--sysroot=${SYSROOT}`, '-O2'];
	const shimO = path.join(LINUX_BUILD, 'sh-forkshim.o');
	let r = runNative(CLANG, [...commons, '-c', FORKSHIM_C, '-o', shimO]);
	if (r.status !== 0) {
		blocked('build-guest-tools',
			`forkshim compile failed: ${(r.stderr || '').slice(-400)}`);
	}
	r = runNative(CLANG, [...commons, `-fuse-ld=${resolveWasmLd()}`, '-nostdlib',
		'-static', '-Wl,--no-entry', '-Wl,--export=_start',
		'-Wl,--export=__heap_base', '-Wl,--export=__stack_pointer',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), BUSYBOX_COMPAT_O, shimO, ...objects,
		path.join(BUSYBOX_SRC, 'libbb/lib.a'), builtins,
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', SH_LINKED]);
	if (r.status !== 0) {
		blocked('build-guest-tools',
			`async ash relink failed: ${(r.stderr || '').slice(-400)}`);
	}
	r = runNative(process.execPath, [ASYNCIFY_JS, SH_LINKED, SH_WASM,
		'--pass-arg=asyncify-imports@linux.fork,linux.syscall'], { stdio: 'inherit' });
	if (r.status !== 0 || !fs.existsSync(SH_WASM)) {
		blocked('build-guest-tools', `asyncify of ash exited ${r.status ?? 'signal'}`);
	}
	note(`built ${rel(SH_WASM)} (${fs.statSync(SH_WASM).size} bytes)`);
}

/* ---- guest execution ---------------------------------------------------- */

/* Shims make any native compiler/linker/make spawn fail loudly, and the
 * spawned linux-host.mjs process gets this restricted PATH as process env, so
 * a buggy host-side spawn is caught instead of silently succeeding. */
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

function guestRun(wasm, root, args, hostEnv) {
	const script = `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(wasm)}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: ${JSON.stringify(args)},
  env: ${JSON.stringify(GUEST_ENV)},
  hostExec: { enabled: false },
  verbose: false,
});
process.exit(code);
`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: REPO_ROOT, encoding: 'utf8', env: hostEnv,
		timeout: 600000, maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) fail('guest-make', `cannot launch linux-host.mjs: ${r.error.message}`);
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/* ---- checks ------------------------------------------------------------- */

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

/* Classify a guest-make failure by the artifacts that were actually produced. */
function classifyFailure(root, out) {
	const lls = TUS.map((tu) => hostPathOf(root, llRel(tu)));
	const logs = TUS.map((tu) => `${hostPathOf(root, llRel(tu))}.log`);
	const lws = TUS.map((tu) => hostPathOf(root, llWasmRel(tu)));
	const merged = hostPathOf(root, `${GUEST_BUILD}/c6os.wasm`);
	const anyStarted = [...lls, ...logs, ...lws, merged].some((f) => fs.existsSync(f));
	if (!anyStarted) {
		return ['guest-make',
			`make check-wasm-core exited ${out.status} before running any recipe; ` +
			`stdout=${JSON.stringify(out.stdout.slice(-600))} ` +
			`stderr=${JSON.stringify(out.stderr.slice(-800))}`];
	}
	const badLl = TUS.filter((_, i) => !fs.existsSync(lls[i]) ||
		!genuineIR(fs.readFileSync(lls[i], 'utf8')));
	if (badLl.length) {
		const detail = badLl.map((tu) => {
			const log = fs.existsSync(`${hostPathOf(root, llRel(tu))}.log`)
				? fs.readFileSync(`${hostPathOf(root, llRel(tu))}.log`, 'utf8').slice(-400)
				: '(no c6 log)';
			return `${tu.src}: ${log.replace(/\n/g, ' | ')}`;
		}).join('; ');
		return ['c6', `guest c6 did not produce genuine wasm32 IR for ` +
			`${badLl.map((tu) => tu.src).join(', ')}; ${detail}`];
	}
	const badLw = TUS.filter((_, i) => !isWasmModule(lws[i]));
	if (badLw.length) {
		return ['ll-link', `guest wasm-ll-link.wasm did not produce ` +
			`${badLw.map((tu) => llWasmRel(tu)).join(', ')}`];
	}
	if (!isWasmModule(merged)) {
		return ['merge', `guest wasm-merge.wasm did not produce ${GUEST_BUILD}/c6os.wasm`];
	}
	return ['validate', `make exited ${out.status} after ${GUEST_BUILD}/c6os.wasm ` +
		`was produced; stdout=${JSON.stringify(out.stdout.slice(-800))} ` +
		`stderr=${JSON.stringify(out.stderr.slice(-800))}`];
}

/* Host oracle: instantiate the guest-produced artifact only to CONFIRM its
 * exported behavior; never used to build or repair it. */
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
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
		 * and the kernel then uses its documented 80x24 default instead of a
		 * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
		c6_wasm_winsize_rows: () => 0,
		c6_wasm_winsize_cols: () => 0,
		c6_wasm_winsize_seq: () => 0,
		c6_wasm_poll_get: () => 0,
		c6_wasm_getsockopt: () => -38,
		c6_wasm_setsockopt: () => -38,
		c6_wasm_fs_open: () => -38,
		c6_wasm_fs_read: () => -38,
		c6_wasm_fs_write: () => -38,
		c6_wasm_fs_close: () => -38,
		c6_wasm_fs_fstat: () => -38,
		c6_wasm_fs_lseek: () => -38n,
		c6_wasm_fs_getcwd: () => -38,
		c6_wasm_fs_readlinkat: () => -38,
		c6_wasm_fs_mkdir: () => -38,
		c6_wasm_fs_stat: () => -38,
		c6_wasm_fs_access: () => -38,
		c6_wasm_fs_getdents64: () => -38,
		c6_wasm_fs_unlinkat: () => -38,
		c6_wasm_fs_renameat: () => -38,
		c6_wasm_fs_symlinkat: () => -38,
		c6_wasm_fs_chmod: () => -38,
		c6_wasm_fs_fchmod: () => -38,
		c6_wasm_fs_chdir: () => -38,
		c6_wasm_fs_fchdir: () => -38,
		c6_wasm_fs_umask: () => -38,
		c6_wasm_fs_pread64: () => -38,
		c6_wasm_fs_statfs: () => -38,
		c6_wasm_fs_fstatfs: () => -38,
		c6_wasm_fs_statx: () => -38,

/* UNIT-TEST-ONLY deterministic xorshift32 stub: fills the requested
		 * range so callers see real-shaped entropy.  Production hosts use
		 * crypto.randomFillSync / crypto.getRandomValues. */
		c6_wasm_getrandom: (() => {
			let randState = 0x12345678;
			return (buf, len) => {
				const p = buf >>> 0;
				const n = len >>> 0;
				const m = mem();
				if (p > m.length || n > m.length - p) return -14;
				for (let i = 0; i < n; i++) {
					randState ^= randState << 13;
					randState >>>= 0;
					randState ^= randState >>> 17;
					randState ^= randState << 5;
					randState >>>= 0;
					m[p + i] = randState & 0xff;
				}
				return n;
			};
		})(),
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

/* ---- main --------------------------------------------------------------- */

function main() {
	/* ---- stage 1: preflight ------------------------------------------- */
	const missing = [];
	for (const f of [HOST_JS, ASYNCIFY_JS, FORKSHIM_C, MAKE_FILE, LINK_C,
		MERGE_C, VALIDATE_C, BUILD_C6_SH]) {
		if (!fs.existsSync(f)) missing.push(rel(f));
	}
	for (const tu of TUS) {
		if (!fs.existsSync(path.join(REPO_ROOT, tu.src))) missing.push(tu.src);
	}
	for (const d of ['include', 'abi/wasm-linux', 'port/wasm', 'tests/wasm', 'kernel']) {
		if (!fs.existsSync(path.join(REPO_ROOT, d))) missing.push(`${d}/`);
	}
	if (missing.length) {
		fail('preflight', `missing prerequisites: ${missing.join(', ')}`);
	}
	/* The guest build uses the repository Makefile itself.  Fail loudly if the
	 * WASM_GUEST branch is absent instead of silently running the native one. */
	const makefileText = fs.readFileSync(MAKE_FILE, 'utf8');
	const guestMarkers = [
		/^WASM_GUEST\s*\?=\s*0\s*$/m,
		/^ifeq \(\$\(WASM_GUEST\),1\)$/m,
		/^\t\$\(WASM_VALIDATE\) \$</m,
		/\$\(WASM_LL_LINK\)/,
		/\$\(WASM_MERGE\)/,
	];
	for (const marker of guestMarkers) {
		if (!marker.test(makefileText)) {
			fail('preflight', `${rel(MAKE_FILE)} lacks the WASM_GUEST=1 guest ` +
				`chain (missing ${marker}); restore the Makefile changes before running`);
		}
	}
	note(`hostExec=disabled; ${TUS.length} real c6os TUs; guest make from ${rel(MAKE_FILE)}`);

	/* ---- stage 2: native build phase for the guest images ------------- */
	ensureC6();
	buildGuestTool(LINK_C, LINK_WASM, 'wasm-ll-link.wasm');
	buildGuestTool(MERGE_C, MERGE_WASM, 'wasm-merge.wasm');
	buildGuestTool(VALIDATE_C, VALIDATE_WASM, 'wasm-validate.wasm');
	ensureMake();
	ensureAsyncSh();
	const c6Info = requireGuestTool(C6_WASM, 'c6.wasm');
	const linkInfo = requireGuestTool(LINK_WASM, 'wasm-ll-link.wasm');
	const mergeInfo = requireGuestTool(MERGE_WASM, 'wasm-merge.wasm');
	const validateInfo = requireGuestTool(VALIDATE_WASM, 'wasm-validate.wasm');
	const makeInfo = requireGuestTool(MAKE_WASM, 'make-recipe-async.wasm', { async: true });
	const shInfo = requireGuestTool(SH_WASM, 'sh-async.wasm', { async: true });
	const bbInfo = requireGuestTool(BUSYBOX_WASM, 'busybox.wasm');
	note(`c6[${c6Info.imports.join(',')}] ll-link[${linkInfo.imports.join(',')}] ` +
		`merge[${mergeInfo.imports.join(',')}] validate[${validateInfo.imports.join(',')}]`);
	note(`make[${makeInfo.imports.join(',')}] sh[${shInfo.imports.join(',')}] ` +
		`busybox[mkdir,cat]=${bbInfo.imports.join(',')}`);

	/* ---- stage 3: fresh guest root ------------------------------------ */
	tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-make-core-'));
	const root = tempRoot;
	for (const d of ['include', 'abi/wasm-linux', 'port/wasm', 'tests/wasm', 'kernel']) {
		fs.cpSync(path.join(REPO_ROOT, d), path.join(root, d), { recursive: true });
	}
	fs.copyFileSync(MAKE_FILE, path.join(root, 'Makefile'));
	for (const d of ['bin', 'tmp', 'home', 'dev',
		`${GUEST_BUILD}/kernel`, `${GUEST_BUILD}/port/wasm`,
		`${GUEST_BUILD}/abi/wasm-linux`, `${GUEST_BUILD}/tests/wasm`]) {
		fs.mkdirSync(hostPathOf(root, d), { recursive: true });
	}
	fs.writeFileSync(path.join(root, 'dev/null'), '');

	const install = [
		[C6_WASM, 'bin/c6.wasm'],
		[LINK_WASM, 'bin/wasm-ll-link.wasm'],
		[MERGE_WASM, 'bin/wasm-merge.wasm'],
		[VALIDATE_WASM, 'bin/wasm-validate.wasm'],
		[MAKE_WASM, 'bin/make.wasm'],
		[SH_WASM, 'bin/sh'],
		[BUSYBOX_WASM, 'bin/mkdir'],
		[BUSYBOX_WASM, 'bin/cat'],
	];
	for (const [src, guestRel] of install) {
		const dest = hostPathOf(root, guestRel);
		fs.copyFileSync(src, dest);
		fs.chmodSync(dest, 0o755); // guest PATH lookup checks X_OK
	}
	const { env: restrictedEnv, log: nativeLog } = makeRestrictedEnv(root);
	note(`guest root ${rel(root)}; PATH=/bin; no-native-tools shims armed`);

	/* ---- stage 4: the real guest make --------------------------------- */
	const makeOut = guestRun(hostPathOf(root, 'bin/make.wasm'), root,
		['make', 'check-wasm-core'], restrictedEnv);
	show('guest make check-wasm-core', makeOut);
	note('guest make stdout tail:\n' + (makeOut.stdout || '').split('\n')
		.filter(Boolean).slice(-16).join('\n'));
	/* make's recipe echo shows the loop line once; the per-TU linker lines are
	 * the evidence that every translation actually ran.  Keep them (and the
	 * merger/validator PASS lines) in the log instead of hiding them in the
	 * truncated stderr tail. */
	const guestLog = `${makeOut.stdout || ''}\n${makeOut.stderr || ''}`;
	let linkEvidence = 0;
	for (const line of guestLog.split('\n')) {
		if (/recorded in c6\.fptr|wasm-ll-link: .* -> .* \(.* bytes/.test(line)) {
			linkEvidence++;
			note(`guest log: ${line.trim()}`);
		} else if (/^PASS: wasm-merge:|^PASS: wasm-validate: c6os$/.test(line) ||
		           /wasm-merge: 5 modules ->/.test(line)) {
			note(`guest log: ${line.trim()}`);
		}
	}
	if (makeOut.status !== 0) {
		const [stage, msg] = classifyFailure(root, makeOut);
		fail(stage, msg);
	}
	if (linkEvidence < TUS.length) {
		fail('ll-link', `guest linker log has only ${linkEvidence} per-TU result(s), ` +
			`expected ${TUS.length}: ${JSON.stringify(guestLog.slice(-1200))}`);
	}

	/* ---- stage 5: prove every recipe stage really ran ------------------ */
	const echo = makeOut.stdout || '';
	for (const [label, needle] of [
		['guest c6 recipe', '/bin/c6.wasm'],
		['guest ll-link recipe', '/bin/wasm-ll-link.wasm'],
		['guest merge recipe', '/bin/wasm-merge.wasm'],
		['guest validate recipe', '/bin/wasm-validate.wasm'],
	]) {
		if (!echo.includes(needle)) {
			fail('guest-make', `make stdout lacks the ${label} (${needle}): ` +
				JSON.stringify(echo.slice(-1200)));
		}
	}
	for (const tu of TUS) {
		const ll = hostPathOf(root, llRel(tu));
		if (!fs.existsSync(ll)) fail('c6', `guest c6 did not write ${llRel(tu)}`);
		if (!genuineIR(fs.readFileSync(ll, 'utf8'))) {
			fail('c6', `${llRel(tu)} is not genuine wasm32 LLVM IR`);
		}
		note(`${llRel(tu)}: ${fs.statSync(ll).size} bytes (guest c6)`);
	}
	for (const tu of TUS) {
		const lw = hostPathOf(root, llWasmRel(tu));
		if (!isWasmModule(lw)) {
			fail('ll-link', `guest wasm-ll-link.wasm wrote no wasm for ${llRel(tu)}`);
		}
		note(`${llWasmRel(tu)}: ${fs.statSync(lw).size} bytes (guest linker)`);
	}
	const mergedPath = hostPathOf(root, `${GUEST_BUILD}/c6os.wasm`);
	if (!isWasmModule(mergedPath)) {
		fail('merge', `guest wasm-merge.wasm wrote no wasm at ${GUEST_BUILD}/c6os.wasm`);
	}
	note(`${GUEST_BUILD}/c6os.wasm: ${fs.statSync(mergedPath).size} bytes (guest merger)`);

	/* The validator ran as the make recipe; its exact stdout is the proof. */
	if (!/^PASS: wasm-validate: c6os$/m.test(echo)) {
		fail('validate', 'guest validator did not print ' +
			`"PASS: wasm-validate: c6os"; make stdout=${JSON.stringify(echo.slice(-1200))}`);
	}
	note('guest validator printed exact line: PASS: wasm-validate: c6os');

	/* ---- stage 6: no native tool touched the guest path ---------------- */
	const native = fs.existsSync(nativeLog) ? fs.readFileSync(nativeLog, 'utf8') : '';
	note(`native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) {
		fail('guest-make', `native tool invoked on the guest path: ${native.trim()}`);
	}

	/* ---- stage 7: host oracle only instantiates the guest artifact ----- */
	const bytes = fs.readFileSync(mergedPath);
	const oracle = hostOracle(bytes);
	const mod = new WebAssembly.Module(bytes);
	const exports = WebAssembly.Module.exports(mod)
		.map((e) => `${e.name}:${e.kind}`).join(', ');
	note(`artifact=${GUEST_BUILD}/c6os.wasm size=${bytes.length} bytes`);
	note(`exports=${exports}`);
	note(`oracle: init=ok ticks_after_host=${oracle.ticksAfterHost} ` +
		`tick_after_sleep=${oracle.tickAfterSleep} final_ticks=${oracle.finalTicks} ` +
		`yields=${oracle.yields} now_calls=${oracle.nowCalls} exit=${oracle.exitCode} ` +
		`host_writes=${oracle.hostWrites}B`);
	note('hostExec=disabled; no native clang/wasm-ld/node/make/c6 was spawned by the guest');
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
