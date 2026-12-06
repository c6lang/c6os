#!/usr/bin/env node
/*
 * Honest full-chain acceptance for `make check-wasm-core` equivalence inside
 * wasm-linux, with hostExec EXPLICITLY disabled ({ enabled: false }) for every
 * guest step.  This file is a HARNESS only: it does not implement the IR
 * translator, the wasm merger, the validator or a core runner.  It drives the
 * guest binaries built from tools/wasm-c6-compat/*.c and reports exactly which
 * stage is unavailable or failing.
 *
 * Stages (all guest phases run as wasm32-linux processes under linux-host.mjs):
 *   1. preflight        - guest c6, guest linker/validator sources, all 5 TU sources
 *   2. build-guest-tools - native build phase only (same recipe as the existing
 *                          check-wasm-validate.mjs); never part of the proof
 *   3. fixtures/<tu>    - reuse a genuine checked-in .ll, else generate it with
 *                          guest c6 --emit-llvm (never a native compiler)
 *   4. translate/<tu>   - guest wasm-ll-link.wasm turns each .ll into .wasm
 *   5. merge            - guest wasm merger combines the 5 translations into
 *                          /c6os.wasm
 *   6. validate         - guest wasm-validate.wasm accepts /c6os.wasm with the
 *                          exact stdout `PASS: wasm-validate: c6os`
 *   7. core             - guest core runner if available (stdout must contain
 *                          `PASS: wasm core`), otherwise the host oracle ONLY
 *                          instantiates the artifact to confirm exported
 *                          behavior (never to produce the artifact)
 *
 * Merger / runner contract for follow-up work (no assumptions are baked in):
 *   - source: tools/wasm-c6-compat/wasm-merge.c / wasm-core-run.c
 *   - artifact: $WASM_C6_BUILD_DIR/wasm-merge.wasm / wasm-core-run.wasm
 *   - merger argv: <5 input .wasm in Makefile WASM_SRCS order> -o /c6os.wasm
 *   - runner argv: /c6os.wasm ; prints `PASS: wasm core`
 *   - overrides: GUEST_WASM_MERGE, GUEST_WASM_MERGE_SRC,
 *                GUEST_CORE_RUN, GUEST_CORE_RUN_SRC
 *
 * Exit codes: 0 = full chain passed (exact PASS stdout line),
 *             1 = an available stage actually failed,
 *             3 = BLOCKED at stage <name>: <reason> (missing capability; no
 *                 stage is skipped and no success is claimed).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const TOOLS_DIR = path.join(REPO_ROOT, 'tools/wasm-c6-compat');
const FIXTURES = path.join(TOOLS_DIR, 'fixtures');
const BUILD_ROOT = path.resolve(process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6');
const C6_WASM = path.join(BUILD_ROOT, 'c6.wasm');
const LINK_C = path.join(TOOLS_DIR, 'wasm-ll-link.c');
const LINK_WASM = path.join(BUILD_ROOT, 'wasm-ll-link.wasm');
const VALIDATE_C = path.join(TOOLS_DIR, 'wasm-validate.c');
const VALIDATE_WASM = path.join(BUILD_ROOT, 'wasm-validate.wasm');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const SYSROOT = path.join(
	path.resolve(process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')),
	'sysroot'
);
const CLANG = process.env.MUSL_CC || 'clang';
const HOST_EXEC = Object.freeze({ enabled: false }); // never the native spawn bridge
const IR_FLAGS = ['--target=wasm32-unknown-unknown', '-nostdlib',
	'-Iinclude', '-Iabi/wasm-linux', '-Iport/wasm', '--emit-llvm'];
const GUEST_ENV = Object.freeze({
	HOME: '/home', TMPDIR: '/tmp', TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
	PATH: '/bin:/usr/bin',
});
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'wasm-ld',
	'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy'];
const WASM_MAGIC = '0061736d01000000';
const TUS = [
	{ src: 'kernel/tick.c6', fixture: 'tick.ll', slug: 'tick' },
	{ src: 'port/wasm/port_wasm.c6', fixture: 'port_wasm.ll', slug: 'port_wasm' },
	{ src: 'port/wasm/c6os_wasm.c6', fixture: 'c6os_wasm.ll', slug: 'c6os_wasm' },
	{ src: 'abi/wasm-linux/wasm_syscall.c6', fixture: 'wasm_syscall.ll', slug: 'wasm_syscall' },
	{ src: 'tests/wasm/wasm_core_main.c6', fixture: 'wasm_core_main.ll', slug: 'wasm_core_main' },
];
const MERGE_SRC_NAMES = ['wasm-merge.c', 'wasm-merger.c', 'wasm-ll-merge.c', 'wasm-core-link.c'];
const MERGE_WASM_NAMES = MERGE_SRC_NAMES.map((n) => n.replace(/\.c$/, '.wasm'));
const RUN_SRC_NAMES = ['wasm-core-run.c', 'wasm-core-runner.c', 'run-wasm-core.c', 'c6os-core-run.c'];
const RUN_WASM_NAMES = RUN_SRC_NAMES.map((n) => n.replace(/\.c$/, '.wasm'));
const REQUIRED_EXPORTS = [
	['memory', 'memory'], ['c6os_init', 'function'], ['c6os_tick', 'function'],
	['c6os_run', 'function'], ['c6os_tick_count', 'function'],
	['c6os_yield_count', 'function'],
];

let tempRoot = '';
const blockers = [];

function cleanup() {
	if (tempRoot) {
		fs.rmSync(tempRoot, { recursive: true, force: true });
		tempRoot = '';
	}
}

function printBlockers() {
	for (const b of blockers)
		console.error(`BLOCKED at stage ${b.stage}: ${b.reason}`);
}

function fail(stage, msg) {
	console.error(`FAIL at stage ${stage}: ${msg}`);
	printBlockers();
	cleanup();
	process.exit(1);
}

function blocked(stage, reason) {
	blockers.push({ stage, reason });
}

function finishBlocked() {
	if (!blockers.length) return;
	console.error(`check-guest-wasm-core: ${blockers.length} blocked stage(s); no PASS claimed`);
	printBlockers();
	cleanup();
	process.exit(3);
}

function note(msg) {
	console.error(`check-guest-wasm-core: ${msg}`);
}

function show(label, r) {
	const err = (r.stderr || '').split('\n').filter(Boolean).slice(-4).join(' | ');
	note(`${label} -> rc=${r.status ?? 'signal'}, stdout=${JSON.stringify((r.stdout || '').slice(0, 300))}` +
		`, stderr=${JSON.stringify(err.slice(0, 600))}`);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || '.';
}

/* Every guest step goes through linux-host.mjs with hostExec disabled. */
function guestRun(wasm, root, args, env) {
	const script = `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(wasm)}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: ${JSON.stringify([path.basename(wasm), ...args])},
  env: { ...${JSON.stringify(GUEST_ENV)}, PATH: ${JSON.stringify(env.PATH || GUEST_ENV.PATH)} },
  hostExec: { enabled: false },
  verbose: false,
});
process.exit(code);
`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: REPO_ROOT, encoding: 'utf8', env, timeout: 600000,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) fail('harness', `cannot launch linux-host.mjs: ${r.error.message}`);
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/* Shims make any native compiler/linker spawn during guest phases fail loudly. */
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

/* Native BUILD phase, identical recipe to check-wasm-validate.mjs.  It is not
 * part of the guest proof; it only produces the wasm images the guest runs. */
function buildGuestTool(src, out, label, stage = 'build-guest-tools', blockOnFailure = true) {
	const unavailable = (reason) => {
		if (blockOnFailure) blocked(stage, reason);
		else note(`${label} unavailable, falling back: ${reason}`);
		return false;
	};
	if (fs.existsSync(out)) return true;
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))) {
		return unavailable(`${label} missing and no musl wasm32 sysroot at ${rel(SYSROOT)}`);
	}
	const builtins = findBuiltins();
	if (!builtins) {
		return unavailable(`${label} missing and no wasm32 compiler-rt ` +
			'(set WASM_LINUX_COMPILER_RT)');
	}
	const args = ['--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`, `-fuse-ld=${resolveWasmLd()}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), src, builtins,
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', out];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	note(`cross-compile ${label} -> rc=${r.status ?? 'signal'}`);
	if (r.status !== 0 || r.error) {
		return unavailable(`${label} cross-compile failed: ` +
			(r.stderr || r.error?.message || '').slice(-300).replace(/\n/g, ' | '));
	}
	return true;
}

function requireGuestModule(file, label) {
	if (!fs.existsSync(file)) {
		blocked(label, `missing guest module ${rel(file)}`);
		return false;
	}
	const bytes = fs.readFileSync(file);
	if (!WebAssembly.validate(bytes)) {
		fail(label, `${rel(file)} is not a valid wasm module`);
	}
	const mod = new WebAssembly.Module(bytes);
	for (const imp of WebAssembly.Module.imports(mod)) {
		if (!['linux.syscall', 'linux.get_thread_area'].includes(`${imp.module}.${imp.name}`)) {
			fail(label, `unexpected import ${imp.module}.${imp.name} in ${rel(file)}`);
		}
	}
	return true;
}

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

function firstExisting(dir, names) {
	for (const name of names) {
		const p = path.join(dir, name);
		if (fs.existsSync(p)) return p;
	}
	return '';
}

/* Discover an optional guest tool by artifact or source; env vars win. */
function discover(kind) {
	const isMerge = kind === 'merge';
	const envWasm = isMerge ? process.env.GUEST_WASM_MERGE : process.env.GUEST_CORE_RUN;
	const envSrc = isMerge ? process.env.GUEST_WASM_MERGE_SRC : process.env.GUEST_CORE_RUN_SRC;
	const srcNames = isMerge ? MERGE_SRC_NAMES : RUN_SRC_NAMES;
	const wasmNames = isMerge ? MERGE_WASM_NAMES : RUN_WASM_NAMES;
	const looked = [];
	let src = '';
	let wasm = '';
	if (envSrc) {
		if (fs.existsSync(envSrc)) src = envSrc;
		else looked.push(envSrc);
	}
	if (envWasm) {
		if (fs.existsSync(envWasm)) wasm = envWasm;
		else looked.push(envWasm);
	}
	if (!src) src = firstExisting(TOOLS_DIR, srcNames);
	if (!wasm) wasm = firstExisting(BUILD_ROOT, wasmNames);
	if (!wasm && src) wasm = path.join(BUILD_ROOT, path.basename(src).replace(/\.c$/, '.wasm'));
	for (const n of srcNames) looked.push(path.join(TOOLS_DIR, n));
	for (const n of wasmNames) looked.push(path.join(BUILD_ROOT, n));
	return { src, wasm, looked };
}

/* Host oracle: instantiate only to CONFIRM the exported behavior of the
 * artifact produced by the guest; it never generates or fixes the artifact. */
function hostOracle(bytes) {
	const mod = new WebAssembly.Module(bytes);
	const exported = WebAssembly.Module.exports(mod);
	for (const [name, kind] of REQUIRED_EXPORTS) {
		if (!exported.some((e) => e.name === name && e.kind === kind))
			fail('core', `merged artifact lacks ${kind} export ${name}`);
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
			fail('core', `merged artifact has unresolved import ${imp.module}.${imp.name}`);
	}
	instance = new WebAssembly.Instance(mod, imports);
	instance.exports.c6os_init();
	const ticksBefore = Number(instance.exports.c6os_tick_count());
	if (ticksBefore !== 0) fail('core', `tick count ${ticksBefore} after c6os_init`);
	for (let i = 0; i < 3; i++) instance.exports.c6os_tick();
	const ticksAfterHost = Number(instance.exports.c6os_tick_count());
	if (ticksAfterHost !== 3) fail('core', `3 host ticks advanced ${ticksAfterHost}`);
	const runCode = instance.exports.c6os_run();
	const finalTicks = Number(instance.exports.c6os_tick_count());
	const yields = Number(instance.exports.c6os_yield_count());
	/* The catalogued runner (tools/wasm-run/run-wasm-core.js) takes the process
	 * exit status from c6os_run()'s return value (wasm_syscall_exit_code()).
	 * c6os wasm core only calls c6_wasm_exit() on the failure path, so fall
	 * back to the returned status when the exit import was never invoked. */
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
		if (!re.test(text)) fail('core', `missing ${name} in guest writes: ${JSON.stringify(text)}`);
	const m = /c6os wasm core: tick_after_sleep=(\d+)\n/.exec(text);
	if (!m || Number(m[1]) <= ticksAfterHost)
		fail('core', `nanosleep did not advance ticks: ${JSON.stringify(text)}`);
	if (nowCalls < 1) fail('core', 'c6_wasm_now() import was never called');
	if (exitCode !== 0) fail('core', `nonzero exit code ${exitCode}`);
	return { ticksAfterHost, tickAfterSleep: Number(m[1]), finalTicks, yields,
		nowCalls, exitCode, hostWrites: text.length };
}

function main() {
	/* ---- stage 1: preflight ------------------------------------------- */
	const missing = [];
	for (const f of [HOST_JS, C6_WASM, LINK_C, VALIDATE_C])
		if (!fs.existsSync(f)) missing.push(rel(f));
	for (const tu of TUS)
		if (!fs.existsSync(path.join(REPO_ROOT, tu.src))) missing.push(tu.src);
	if (missing.length) {
		blocked('preflight', `missing prerequisites: ${missing.join(', ')}`);
		finishBlocked();
	}
	note(`hostExec=disabled; ${TUS.length} real c6os TUs; artifacts in ${rel(BUILD_ROOT)}`);

	/* ---- stage 2: native build phase for the guest images ------------- */
	buildGuestTool(LINK_C, LINK_WASM, 'wasm-ll-link.wasm');
	buildGuestTool(VALIDATE_C, VALIDATE_WASM, 'wasm-validate.wasm');
	if (blockers.length) finishBlocked();
	if (!requireGuestModule(LINK_WASM, 'build-guest-tools'))
		finishBlocked();
	if (!requireGuestModule(VALIDATE_WASM, 'build-guest-tools'))
		finishBlocked();
	if (blockers.length) finishBlocked();

	tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-wasm-core-'));
	const root = tempRoot;
	for (const d of ['include', 'abi/wasm-linux', 'port/wasm', 'tests/wasm', 'kernel'])
		fs.cpSync(path.join(REPO_ROOT, d), path.join(root, d), { recursive: true });
	const { env, log } = makeRestrictedEnv(root);

	/* ---- stage 3: 5 genuine .ll fixtures (reuse or guest c6 emit) ----- */
	const irs = new Map();
	for (const tu of TUS) {
		const checked = path.join(FIXTURES, tu.fixture);
		const dest = path.join(root, tu.fixture);
		if (fs.existsSync(checked) && genuineIR(fs.readFileSync(checked, 'utf8'))) {
			fs.copyFileSync(checked, dest);
			irs.set(tu.slug, tu.fixture);
			note(`${tu.fixture}: reused checked-in genuine IR (${fs.statSync(checked).size} bytes)`);
			continue;
		}
		const r = guestRun(C6_WASM, root,
			[...IR_FLAGS, '-o', `/${tu.fixture}`, `/${tu.src}`], env);
		show(`guest c6 --emit-llvm ${tu.src}`, r);
		if (r.status !== 0) {
			blocked(`fixtures/${tu.slug}`,
				`guest c6 exited ${r.status} for ${tu.src}: ${r.stderr.slice(-300).replace(/\n/g, ' | ')}`);
			continue;
		}
		if (!fs.existsSync(dest) || !genuineIR(fs.readFileSync(dest, 'utf8'))) {
			blocked(`fixtures/${tu.slug}`, `guest c6 wrote no genuine wasm32 IR for ${tu.src}`);
			continue;
		}
		irs.set(tu.slug, tu.fixture);
		note(`${tu.fixture}: generated by guest c6 (${fs.statSync(dest).size} bytes)`);
	}

	/* ---- stage 4: guest IR -> wasm translation for each TU ------------ */
	const translated = new Map();
	for (const tu of TUS) {
		if (!irs.has(tu.slug)) continue;
		const out = `/${tu.slug}.wasm`;
		const r = guestRun(LINK_WASM, root, [`/${tu.fixture}`, '-o', out], env);
		show(`guest wasm-ll-link ${tu.fixture}`, r);
		const file = path.join(root, `${tu.slug}.wasm`);
		if (r.status !== 0 || !fs.existsSync(file) ||
		    fs.readFileSync(file).subarray(0, 8).toString('hex') !== WASM_MAGIC) {
			blocked(`translate/${tu.slug}`,
				`guest linker exited ${r.status} on ${tu.fixture}: ` +
				`${r.stderr.slice(-300).replace(/\n/g, ' | ')}`);
			continue;
		}
		translated.set(tu.slug, out);
		note(`${tu.slug}.wasm: guest translation ${fs.statSync(file).size} bytes`);
	}

	/* ---- stage 5: guest merger ---------------------------------------- */
	const merge = discover('merge');
	if (merge.src && !fs.existsSync(merge.wasm))
		buildGuestTool(merge.src, merge.wasm, path.basename(merge.wasm), 'merge');
	const mergeReasons = [];
	const absent = TUS.filter((tu) => !translated.has(tu.slug)).map((tu) => tu.slug);
	if (absent.length) mergeReasons.push(`no translated module for ${absent.join(', ')}`);
	if (!fs.existsSync(merge.wasm)) {
		mergeReasons.push(`no guest wasm merger is available; looked for ` +
			merge.looked.join(', ') + ' (set GUEST_WASM_MERGE / GUEST_WASM_MERGE_SRC)');
	}
	if (mergeReasons.length) {
		if (!blockers.some((b) => b.stage === 'merge'))
			blocked('merge', mergeReasons.join('; '));
	} else if (!requireGuestModule(merge.wasm, 'merge')) {
		// requireGuestModule already named the stage; do not continue.
	} else {
		const inputs = TUS.map((tu) => translated.get(tu.slug));
		const r = guestRun(merge.wasm, root, [...inputs, '-o', '/c6os.wasm'], env);
		show('guest wasm merger -> /c6os.wasm', r);
		const merged = path.join(root, 'c6os.wasm');
		if (r.status !== 0 || !fs.existsSync(merged) ||
		    fs.readFileSync(merged).subarray(0, 8).toString('hex') !== WASM_MAGIC) {
			fail('merge', `guest merger exited ${r.status}: ${r.stderr.slice(-500).replace(/\n/g, ' | ')}`);
		}
		note(`c6os.wasm: guest merge produced ${fs.statSync(merged).size} bytes`);
	}

	const merged = path.join(root, 'c6os.wasm');
	const hasMerged = fs.existsSync(merged);

	/* ---- stage 6: guest structural validator -------------------------- */
	if (!hasMerged) {
		blocked('validate', 'not reached: no guest-merged /c6os.wasm (merge stage blocked)');
	} else {
		const r = guestRun(VALIDATE_WASM, root, ['/c6os.wasm'], env);
		show('guest wasm-validate /c6os.wasm', r);
		if (r.status !== 0)
			fail('validate', `guest validator rejected the merged module: ${r.stderr.slice(-500)}`);
		if (r.stdout !== 'PASS: wasm-validate: c6os\n')
			fail('validate', `unexpected validator stdout ${JSON.stringify(r.stdout)}`);
	}

	/* ---- stage 7: guest core runner, else host oracle only ------------ */
	let coreMode = '';
	let oracle = null;
	if (!hasMerged) {
		blocked('core', 'not reached: no guest-merged /c6os.wasm (merge stage blocked)');
	} else {
		const runner = discover('core');
		if (runner.wasm && runner.src && !fs.existsSync(runner.wasm))
			buildGuestTool(runner.src, runner.wasm, path.basename(runner.wasm), 'core', false);
		if (runner.wasm && requireGuestModule(runner.wasm, 'core')) {
			const r = guestRun(runner.wasm, root, ['/c6os.wasm'], env);
			show(`guest core runner ${path.basename(runner.wasm)}`, r);
			if (r.status !== 0)
				fail('core', `guest core runner exited ${r.status}: ${r.stderr.slice(-500)}`);
			if (!r.stdout.includes('PASS: wasm core'))
				fail('core', `guest core runner stdout lacks "PASS: wasm core": ${JSON.stringify(r.stdout)}`);
			coreMode = `guest runner ${path.basename(runner.wasm)}`;
			oracle = hostOracle(fs.readFileSync(merged)); // confirm exported behavior only
		} else {
			coreMode = 'host oracle only (no guest core runner available)';
			note(coreMode);
			oracle = hostOracle(fs.readFileSync(merged));
		}
	}

	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	note(`native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail('harness', `native tool invoked on guest path: ${native.trim()}`);

	/* ---- final report: only after every stage actually passed --------- */
	if (blockers.length) finishBlocked();
	const bytes = fs.readFileSync(merged);
	const mod = new WebAssembly.Module(bytes);
	const exports = WebAssembly.Module.exports(mod)
		.map((e) => `${e.name}:${e.kind}`).join(', ');
	note(`artifact=${rel(merged)} size=${bytes.length} bytes`);
	note(`exports=${exports}`);
	note(`core-stage=${coreMode}`);
	note(`oracle: init=ok ticks_after_host=${oracle.ticksAfterHost} ` +
		`tick_after_sleep=${oracle.tickAfterSleep} final_ticks=${oracle.finalTicks} ` +
		`yields=${oracle.yields} now_calls=${oracle.nowCalls} exit=${oracle.exitCode} ` +
		`host_writes=${oracle.hostWrites}B`);
	cleanup();
	console.log('PASS: guest full wasm-core chain inside wasm-linux');
}

try {
	main();
} catch (err) {
	console.error(`FAIL at stage harness: ${err?.stack || err}`);
	printBlockers();
	cleanup();
	process.exit(1);
}
