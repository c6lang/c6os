#!/usr/bin/env node
/*
 * R8 acceptance: V1 -> V2 -> V3 in ONE guest root, scripted.
 *
 * R7 proved a guest GNU make can compile in a hand-copied source tree, and V1
 * proved the guest git can ask the opt-in host spawn bridge for a real
 * `git clone`.  R8 joins both in a single guest-root session without copying
 * trees or switching roots, and without pretending an agent drove it.
 *
 * One guest root, three stages:
 *
 *   V1  /bin/git.wasm  --(syscall 1000, hostExec {enabled:true, allow:['git']})-->
 *         native `git clone <source> /work/c6os`  (default file:// of this repo,
 *         `--https` uses https://github.com/c6lang/c6os.git)
 *       then guest /bin/git.wasm `rev-parse HEAD` with hostExec DISABLED; the
 *       SHA is also resolved from the on-disk clone (.git/HEAD -> ref ->
 *       loose ref / packed-refs) and both must agree (never a hardcoded SHA).
 *
 *   V2  install guest /bin/sh, /bin/make.wasm, /bin/c6.wasm,
 *       /bin/wasm-ll-link.wasm, /bin/wasm-merge.wasm,
 *       /bin/wasm-validate.wasm into the SAME root; run
 *         guest make check-wasm-core   (cwd /work/c6os, the cloned tree,
 *                                       WASM_GUEST=1, WASM_C6=/bin/c6.wasm ...)
 *       with hostExec {enabled:false} and a PATH of "fail loudly and log"
 *       native tool shims, so a native clang/wasm-ld/node/make/c6/git spawn
 *       would be recorded.  The artifact must be NEWLY produced by the guest
 *       make in the clone: build/wasm-core/c6os.wasm did not exist before.
 *
 *   V3  same root, still hostExec disabled: re-run the guest validator on the
 *       guest-produced artifact (exact stdout `PASS: wasm-validate: c6os`),
 *       re-check the clone HEAD with guest git (proves the root still holds the
 *       clone after the build), then let the HOST oracle instantiate the guest
 *       artifact only to CONFIRM exported behavior.  The oracle never builds,
 *       patches or repairs the artifact.
 *
 * Honest scope:
 *   - V1 alone may spawn a native process (git), and only through the explicit
 *     guest -> host bridge.  This is the V1-V3 tier of design.md §5, NOT V4.
 *   - V2/V3 never spawn native tools; the log below must be empty.
 *   - The guest tool images (c6/ll-link/merge/validate/make/sh/busybox/git) are
 *     built or reused by the native phase before the session starts.  That
 *     native phase is not part of the guest proof.
 *   - This is a SCRIPTED single session.  uya-agent does not drive these steps
 *     itself yet, so the report always says `agent-driven V3: not yet`.
 *
 * Exit codes: 0 = every stage passed (exact PASS line below),
 *             1 = an available stage actually failed (FAIL at stage <name>),
 *             3 = BLOCKED at stage <name> (missing prerequisites, a `--https`
 *                 clone that cannot reach GitHub, or a cloned HEAD that
 *                 predates the R7 WASM_GUEST Makefile -- observed against the
 *                 unpushed origin; the clone result itself is still recorded,
 *                 and nothing is faked).
 *
 * Success ends with exactly:
 *   PASS: V1-V3 scripted single-session clone+build inside wasm-linux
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
const GIT_WASM = path.join(REPO_ROOT, 'build/wasm-git/git.wasm');
const EXEC_WASM = path.join(REPO_ROOT, 'build/wasm-git/guest/host-exec.wasm');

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

/* ---- session source ---------------------------------------------------- */

const USE_HTTPS = process.argv.includes('--https');
/* Optional local source override, parity with check-bootstrap.mjs.  Relative
 * paths resolve from the cwd; the default is this repository (the only
 * supported clone path that does not need the network). */
let sourceArg = REPO_ROOT;
for (let i = 2; i < process.argv.length; i++) {
	const arg = process.argv[i];
	if (arg === '--source') {
		const next = process.argv[++i];
		/* Argument parsing runs before the guest root exists, so fail()'s
		 * cleanup (which touches the root bookkeeping) must not be used here. */
		if (!next || next.startsWith('--')) {
			console.error('FAIL at stage harness: --source requires a path');
			process.exit(1);
		}
		sourceArg = next;
	} else if (arg.startsWith('--source=')) {
		sourceArg = arg.slice('--source='.length);
	}
}
const SOURCE_PATH = path.resolve(sourceArg);
const CLONE_URL = USE_HTTPS
	? 'https://github.com/c6lang/c6os.git'
	: `file://${SOURCE_PATH}`;

/* Guest-relative location of everything in the session. */
const CLONE_GUEST_DIR = 'work/c6os';
const CLONE_GUEST_GIT = `${CLONE_GUEST_DIR}/.git`;
const GUEST_BUILD = `${CLONE_GUEST_DIR}/build/wasm-core`;
const SHA_RE = /^[0-9a-f]{40}$/;
const WASM_MAGIC = '0061736d01000000';
const KEEP_ROOT = process.env.WASM_GUEST_KEEP === '1';

/* V1: the clone request runs `git` natively, via the opt-in bridge, and the
 * bridge's allow list contains exactly one program. */
const CLONE_HOST_EXEC = Object.freeze({ enabled: true, allow: Object.freeze(['git']) });
/* V2/V3: always explicit, never inherited from a caller. */
const HOST_EXEC_DISABLED = Object.freeze({ enabled: false });

const CLONE_HOST_ENV = Object.freeze({
	HOME: '/work/home',
	TMPDIR: '/work/tmp',
	/* Native git needs the HOST search path; guest-absolute values are
	 * translated by the bridge into the exported root. */
	PATH: process.env.PATH ?? '/usr/bin:/bin',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_TERMINAL_PROMPT: '0',
	TZ: 'UTC',
	LANG: 'C',
	LC_ALL: 'C',
});

const GUEST_GIT_ENV = Object.freeze({
	HOME: '/work/home', TMPDIR: '/work/tmp', TZ: 'UTC',
	LANG: 'C', LC_ALL: 'C', PATH: '/bin',
});

const GUEST_MAKE_ENV = Object.freeze({
	HOME: '/home', TMPDIR: '/tmp', TZ: 'UTC', LANG: 'C', LC_ALL: 'C',
	PATH: '/bin',
	/* Select the guest recipes in the CLONED repository Makefile; every tool
	 * is a guest executable inside the exported wasm-linux root. */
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
/* Shims make any native compiler/linker/make/c6/node/git spawn fail loudly and
 * leave a record.  They are on the PATH of the node process that hosts the
 * guest, so a buggy host-side spawn is caught instead of silently succeeding. */
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'g++',
	'wasm-ld', 'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy', 'wasm-opt',
	'make', 'gmake', 'c6', 'node', 'nodejs', 'bash', 'git'];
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

/* Exactly one guest root for the whole session; the array exists so a future
 * edit cannot quietly create a second one without tripping the harness check. */
const roots = [];
let root = '';

/* ---- reporting --------------------------------------------------------- */

function note(msg) {
	console.error(`check-vps-session: ${msg}`);
}

function cleanup() {
	for (const dir of roots.splice(0)) {
		if (!dir) continue;
		if (KEEP_ROOT) {
			console.error(`check-vps-session: kept guest root ${dir} (WASM_GUEST_KEEP=1)`);
			continue;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	}
	root = '';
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

/* Guest-relative path -> host path inside the exported guest root. */
function hostPathOf(guestRel) {
	return path.join(root, ...guestRel.replace(/^\/+/, '').split('/'));
}

/* A guest write must land inside this session's root, not through a symlink
 * that escapes it (the cloned HEAD historically tracks `build` as a symlink to
 * another worktree, which would otherwise collect the "guest" artifact). */
function assertInsideRoot(hostFile, label) {
	const realRoot = fs.realpathSync(root);
	const real = fs.realpathSync(hostFile);
	if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
		fail(label, `${hostFile} resolves outside the guest root (${real}); ` +
			'refusing to accept an artifact produced outside this session');
	}
}

function llRel(tu) {
	return `${GUEST_BUILD}/${tu.src.replace(/\.c6$/, '.ll')}`;
}

function llWasmRel(tu) {
	return `${llRel(tu)}.wasm`;
}

/* ---- wasm artifact inspection ----------------------------------------- */

function moduleInfo(file) {
	const mod = new WebAssembly.Module(fs.readFileSync(file));
	return {
		imports: WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`),
		exports: WebAssembly.Module.exports(mod).map((e) => `${e.name}:${e.kind}`),
	};
}

function isWasmModule(file) {
	if (!fs.existsSync(file)) return false;
	const bytes = fs.readFileSync(file);
	return bytes.length >= 8 && bytes.subarray(0, 8).toString('hex') === WASM_MAGIC;
}

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

function requireGuestTool(file, label, opts = {}) {
	const stage = opts.stage ?? 'build-guest-tools';
	if (!fs.existsSync(file)) blocked(stage, `${label} missing at ${rel(file)}`);
	if (!WebAssembly.validate(fs.readFileSync(file))) {
		fail(stage, `${rel(file)} is not a valid wasm module`);
	}
	const info = moduleInfo(file);
	const allowed = opts.async ? ASYNC_IMPORTS : HOST_TOOL_IMPORTS;
	for (const imp of info.imports) {
		if (!allowed.includes(imp)) fail(stage, `${label} has unexpected import ${imp}`);
	}
	if (!info.exports.includes('_start:function')) {
		fail(stage, `${label} does not export _start (${rel(file)})`);
	}
	if (opts.async) {
		if (!info.imports.includes('linux.fork')) {
			fail(stage, `${label} is not fork-capable (no linux.fork import)`);
		}
		for (const ex of ASYNC_EXPORTS) {
			if (!info.exports.includes(ex)) fail(stage, `${label} lacks Asyncify export ${ex}`);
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
	const dirs = ['/tmp/wasm-alpine/wasi-sdk-29/lib/clang',
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk/lib/clang')];
	for (const dir of dirs) {
		if (!fs.existsSync(dir)) continue;
		for (const v of fs.readdirSync(dir).sort()) {
			const lib = path.join(dir, v, 'lib');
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

/* Same cross-compile recipe as check-guest-wasm-core.mjs / check-guest-make-core.mjs. */
function buildGuestTool(src, out, label) {
	if (fs.existsSync(out)) {
		note(`reusing ${rel(out)} (${fs.statSync(out).size} bytes)`);
		return;
	}
	requireSysroot();
	const builtins = findBuiltins();
	if (!builtins) {
		blocked('build-guest-tools',
			'no wasm32 compiler-rt builtins (set WASM_LINUX_COMPILER_RT)');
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
			blocked('build-guest-tools', `build-busybox.sh exited ${r.status ?? 'signal'}`);
		}
	}
	const objects = objectFiles(BUSYBOX_SRC);
	if (!objects.length) {
		blocked('build-guest-tools', `no BusyBox objects under ${rel(BUSYBOX_SRC)}`);
	}
	const builtins = findBuiltins();
	if (!builtins) {
		blocked('build-guest-tools',
			'no wasm32 compiler-rt builtins (set WASM_LINUX_COMPILER_RT)');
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
		blocked('build-guest-tools', `async ash relink failed: ${(r.stderr || '').slice(-400)}`);
	}
	r = runNative(process.execPath, [ASYNCIFY_JS, SH_LINKED, SH_WASM,
		'--pass-arg=asyncify-imports@linux.fork,linux.syscall'], { stdio: 'inherit' });
	if (r.status !== 0 || !fs.existsSync(SH_WASM)) {
		blocked('build-guest-tools', `asyncify of ash exited ${r.status ?? 'signal'}`);
	}
	note(`built ${rel(SH_WASM)} (${fs.statSync(SH_WASM).size} bytes)`);
}

/* ---- guest execution --------------------------------------------------- */

function guestRun(wasm, options) {
	const {
		args, cwd = '/', env = GUEST_GIT_ENV, hostEnv = process.env,
		hostExec = HOST_EXEC_DISABLED, timeout = 600000, stage = 'harness',
		label = path.basename(wasm),
	} = options;
	const script = `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(wasm)}, {
  root: ${JSON.stringify(root)},
  cwd: ${JSON.stringify(cwd)},
  argv: ${JSON.stringify(args)},
  env: ${JSON.stringify(env)},
  hostExec: ${JSON.stringify(hostExec)},
  verbose: false,
});
process.exit(code);
`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: REPO_ROOT, encoding: 'utf8', env: hostEnv,
		timeout, maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) fail(stage, `cannot launch linux-host.mjs for ${label}: ${r.error.message}`);
	return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/*
 * V1 clone request: the guest host-exec trampoline asks the opt-in bridge for
 * one native process.  The allow list is exactly ['git'], and the trampoline
 * itself runs under linux-host.mjs with that same bridge enabled.
 */
function guestHostGit(argv, opts = {}) {
	const {
		cwd = '/', env = CLONE_HOST_ENV, timeoutMs = 15 * 60 * 1000,
	} = opts;
	return guestRun(EXEC_WASM, {
		args: ['host-exec', JSON.stringify({ argv, cwd, env, timeoutMs })],
		cwd: '/',
		env: GUEST_GIT_ENV,
		hostExec: CLONE_HOST_EXEC,
		timeout: timeoutMs + 120000,
		stage: 'clone',
		label: `host-exec ${argv.join(' ')}`,
	});
}

/* PATH with native tool shims; only added after V1 (the clone must reach the
 * real native git through the bridge). */
function makeRestrictedEnv() {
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

/* ---- clone HEAD verification (never a fabricated SHA) ------------------ */

function readPackedRef(gitDir, ref) {
	const packed = path.join(gitDir, 'packed-refs');
	if (!fs.existsSync(packed)) return '';
	for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
		const m = /^([0-9a-f]{40}) (.+)$/.exec(line.trim());
		if (m && m[2] === ref) return m[1];
	}
	return '';
}

/* Resolve the clone's real HEAD from .git alone: HEAD -> symref -> loose ref or
 * packed-refs, so the guest `rev-parse` result is cross-checked against the
 * actual on-disk checkout instead of a value copied from the source repo. */
function resolveOnDiskHead() {
	const gitDir = hostPathOf(CLONE_GUEST_GIT);
	let value = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
	for (let i = 0; i < 8; i++) {
		if (SHA_RE.test(value)) return value;
		const m = /^ref:\s*(\S+)$/.exec(value);
		if (!m) return '';
		const loose = path.join(gitDir, ...m[1].split('/'));
		if (fs.existsSync(loose)) {
			value = fs.readFileSync(loose, 'utf8').trim();
			continue;
		}
		return readPackedRef(gitDir, m[1]);
	}
	return '';
}

/* ---- guest make failure classification --------------------------------- */

function classifyFailure(out, makeStart) {
	const lls = TUS.map((tu) => hostPathOf(llRel(tu)));
	const lws = TUS.map((tu) => hostPathOf(llWasmRel(tu)));
	const merged = hostPathOf(`${GUEST_BUILD}/c6os.wasm`);
	const anyStarted = [...lls, ...lws, merged].some((f) => fs.existsSync(f)) ||
		fs.existsSync(hostPathOf(GUEST_BUILD));
	if (!anyStarted) {
		return ['guest-make',
			`make check-wasm-core exited ${out.status} before running any recipe in ` +
			`the cloned tree; stdout=${JSON.stringify(out.stdout.slice(-600))} ` +
			`stderr=${JSON.stringify(out.stderr.slice(-800))}`];
	}
	const badLl = TUS.filter((_, i) => !fs.existsSync(lls[i]) ||
		!genuineIR(fs.readFileSync(lls[i], 'utf8')));
	if (badLl.length) {
		return ['c6', `guest c6 did not produce genuine wasm32 IR for ` +
			`${badLl.map((tu) => tu.src).join(', ')}; ` +
			`stdout=${JSON.stringify(out.stdout.slice(-800))}`];
	}
	const badLw = TUS.filter((_, i) => !isWasmModule(lws[i]));
	if (badLw.length) {
		return ['ll-link', `guest wasm-ll-link.wasm did not produce ` +
			`${badLw.map((tu) => llWasmRel(tu)).join(', ')}; ` +
			`stderr=${JSON.stringify(out.stderr.slice(-800))}`];
	}
	if (!isWasmModule(merged)) {
		return ['merge', `guest wasm-merge.wasm did not produce ${GUEST_BUILD}/c6os.wasm`];
	}
	const stat = fs.statSync(merged);
	if (stat.mtimeMs < makeStart - 2000) {
		return ['merge', `${GUEST_BUILD}/c6os.wasm predates this make run ` +
			`(mtime=${stat.mtime.toISOString()})`];
	}
	return ['validate', `make exited ${out.status} after ${GUEST_BUILD}/c6os.wasm was ` +
		`produced; stdout=${JSON.stringify(out.stdout.slice(-800))} ` +
		`stderr=${JSON.stringify(out.stderr.slice(-800))}`];
}

/* Host oracle: instantiate the guest-produced artifact only to CONFIRM its
 * exported behavior; it never builds, patches or repairs the artifact. */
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
	/* ---- stage: preflight --------------------------------------------- */
	const missing = [];
	for (const f of [HOST_JS, ASYNCIFY_JS, FORKSHIM_C, MAKE_FILE, LINK_C, MERGE_C,
		VALIDATE_C, BUILD_C6_SH, GIT_WASM, EXEC_WASM]) {
		if (!fs.existsSync(f)) missing.push(rel(f));
	}
	for (const tu of TUS) {
		if (!fs.existsSync(path.join(REPO_ROOT, tu.src))) missing.push(tu.src);
	}
	if (missing.length) fail('preflight', `missing prerequisites: ${missing.join(', ')}`);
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
				`chain (missing ${marker}); the clone would fall back to native recipes`);
		}
	}
	note(`stages V1->V2->V3 in ONE guest root; clone source=${CLONE_URL}` +
		`; clone hostExec={enabled:true,allow:["git"]}; build/validate hostExec={enabled:false}`);

	/* ---- stage: build/reuse the guest tool images (native, not proof) -- */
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
	const gitInfo = requireGuestTool(GIT_WASM, 'git.wasm');
	const bridgeInfo = requireGuestTool(EXEC_WASM, 'host-exec.wasm');
	note(`c6[${c6Info.imports.join(',')}] ll-link[${linkInfo.imports.join(',')}] ` +
		`merge[${mergeInfo.imports.join(',')}] validate[${validateInfo.imports.join(',')}]`);
	note(`make[${makeInfo.imports.join(',')}] sh[${shInfo.imports.join(',')}] ` +
		`busybox[mkdir,cat]=${bbInfo.imports.join(',')}`);
	note(`git[${gitInfo.imports.join(',')}] host-exec[${bridgeInfo.imports.join(',')}]`);

	/* ---- stage: create the ONE guest root ----------------------------- */
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-session-'));
	roots.push(root);
	for (const d of ['dev', 'bin', 'tmp', 'home', 'work/home', 'work/tmp']) {
		fs.mkdirSync(hostPathOf(d), { recursive: true });
	}
	fs.writeFileSync(hostPathOf('dev/null'), '');
	fs.writeFileSync(
		hostPathOf('work/home/.gitconfig'),
		'[maintenance]\n\tauto = false\n[safe]\n\tdirectory = *\n'
	);
	note(`guest root ${root} (single session; no recopy, no second root)`);

	/* ---- V1: guest git clone through the explicit host spawn bridge ---- */
	const cloneOut = guestHostGit(['git', 'clone', CLONE_URL, `/${CLONE_GUEST_DIR}`]);
	show(`V1 git clone ${CLONE_URL}`, cloneOut);
	if (cloneOut.status !== 0) {
		const detail = `git clone ${CLONE_URL} exited ${cloneOut.status}; ` +
			`stderr=${JSON.stringify(cloneOut.stderr.slice(-1500))} ` +
			`stdout=${JSON.stringify(cloneOut.stdout.slice(-500))}`;
		if (USE_HTTPS) {
			blocked('clone', `GitHub HTTPS clone unreachable or rejected (network/auth); ` +
				`the default file:// path is unaffected: ${detail}`);
		}
		fail('clone', detail);
	}
	if (!fs.existsSync(hostPathOf(`${CLONE_GUEST_GIT}/HEAD`))) {
		fail('clone', `clone left no ${CLONE_GUEST_GIT}/HEAD in the guest tree`);
	}
	note(`V1 clone wrote the real checkout into the guest root at /${CLONE_GUEST_DIR}`);

	/* HEAD is resolved by the guest git itself, with the bridge DISABLED, and
	 * cross-checked against the on-disk clone (no fabricated SHA). */
	const rev = guestRun(GIT_WASM, {
		args: ['git', `--git-dir=/${CLONE_GUEST_GIT}`, 'rev-parse', 'HEAD'],
		env: GUEST_GIT_ENV,
		hostExec: HOST_EXEC_DISABLED,
		stage: 'head',
	});
	show('V1 guest git rev-parse HEAD', rev);
	if (rev.status !== 0) {
		fail('head', `guest git rev-parse exited ${rev.status}: ` +
			`stdout=${JSON.stringify(rev.stdout.slice(-500))} ` +
			`stderr=${JSON.stringify(rev.stderr.slice(-800))}`);
	}
	const head = rev.stdout.trim();
	if (!SHA_RE.test(head)) {
		fail('head', `guest rev-parse printed ${JSON.stringify(head)}, expected 40-hex SHA`);
	}
	const onDisk = resolveOnDiskHead();
	note(`V1 clone HEAD=${head} (guest git, hostExec=disabled)`);
	note(`V1 on-disk HEAD=${onDisk || '(unresolved)'} ` +
		'(resolved from the clone .git, not from the source repo)');
	if (onDisk !== head) {
		fail('head', `guest rev-parse ${head} disagrees with the on-disk clone ` +
			`(${onDisk || 'unresolved'}); refusing to record a fabricated HEAD`);
	}
	/* Guest git must also see a real commit object for that ref. */
	const log = guestRun(GIT_WASM, {
		args: ['git', `--git-dir=/${CLONE_GUEST_GIT}`, 'log', '-1', '--format=%H'],
		env: GUEST_GIT_ENV,
		hostExec: HOST_EXEC_DISABLED,
		stage: 'head',
	});
	show('V1 guest git log -1', log);
	if (log.status !== 0 || log.stdout.trim() !== head) {
		fail('head', `guest git log -1 did not confirm HEAD=${head}: ` +
			`rc=${log.status} stdout=${JSON.stringify(log.stdout.slice(0, 200))} ` +
			`stderr=${JSON.stringify(log.stderr.slice(-400))}`);
	}
	console.log(`PASS: V1 guest git clone via host spawn bridge (allow=["git"]), ` +
		`HEAD=${head}`);

	/* ---- V2: guest make check-wasm-core in the cloned tree ------------ */
	/*
	 * The checkout itself must stay inside this root.  HEAD currently tracks
	 * `build` as a symlink to ANOTHER worktree (an accidental commit); were it
	 * followed, the guest make would write outside this session and we would be
	 * accepting a stale artifact.  Drop only that symlink and let the guest
	 * recipes create a real build/wasm-core here; report it explicitly.
	 */
	const buildEntry = hostPathOf(`${CLONE_GUEST_DIR}/build`);
	let buildEntryAction = 'no build entry in HEAD';
	let buildEntryStat = null;
	try {
		buildEntryStat = fs.lstatSync(buildEntry);
	} catch {
		buildEntryStat = null;
	}
	if (buildEntryStat?.isSymbolicLink()) {
		const target = fs.readlinkSync(buildEntry);
		fs.unlinkSync(buildEntry);
		buildEntryAction = `removed tracked out-of-root build symlink -> ${target}`;
	} else if (buildEntryStat?.isDirectory()) {
		if (fs.readdirSync(buildEntry).length) {
			fail('guest-make', `${CLONE_GUEST_DIR}/build in the fresh clone already ` +
				'contains files; refusing to accept stale artifacts');
		}
		buildEntryAction = 'kept empty build/ directory from HEAD';
	} else if (buildEntryStat) {
		fail('guest-make', `${CLONE_GUEST_DIR}/build in the fresh clone is neither a ` +
			'directory nor a symlink');
	}
	note(`V1/V2 boundary: ${buildEntryAction}`);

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
		const dest = hostPathOf(guestRel);
		fs.copyFileSync(src, dest);
		fs.chmodSync(dest, 0o755); // guest PATH lookup checks X_OK
	}

	/* The artifact must be produced by THIS guest make in the clone: nothing
	 * from an earlier tree may be reused. */
	if (fs.existsSync(hostPathOf(GUEST_BUILD))) {
		fail('guest-make', `${GUEST_BUILD} already exists in the fresh clone; ` +
			'refusing to accept a stale artifact');
	}
	const cloneMakefile = hostPathOf(`${CLONE_GUEST_DIR}/Makefile`);
	if (!fs.existsSync(cloneMakefile)) {
		fail('guest-make', `clone has no ${CLONE_GUEST_DIR}/Makefile`);
	}
	const cloneMakefileText = fs.readFileSync(cloneMakefile, 'utf8');
	if (!/^ifeq \(\$\(WASM_GUEST\),1\)$/m.test(cloneMakefileText)) {
		const detail = `cloned HEAD=${head} Makefile (${cloneMakefileText.length} bytes): ` +
			`WASM_GUEST markers=${(cloneMakefileText.match(/WASM_GUEST/g) || []).length}, ` +
			`"wasm" mentions=${(cloneMakefileText.match(/wasm/gi) || []).length}, ` +
			`kernel/tick.c6=${fs.existsSync(hostPathOf(`${CLONE_GUEST_DIR}/kernel/tick.c6`))
				? 'present' : 'absent'}`;
		if (USE_HTTPS) {
			blocked('guest-make', `GitHub HEAD predates the R7 guest Makefile, so the ` +
				'cloned tree cannot run the guest chain at all: ' + detail + '. The clone ' +
				'itself succeeded (real GitHub HEAD recorded above); the default file:// ' +
				'session is unaffected. Push the R7/R8 commits to origin and rerun --https ' +
				'unchanged; no assertion is weakened for this run');
		}
		fail('guest-make', `cloned HEAD Makefile lacks WASM_GUEST=1 recipes: ${detail}`);
	}

	const { env: restrictedEnv, log: nativeLog } = makeRestrictedEnv();
	note(`guest tools installed under /bin of the SAME root; make cwd=/${CLONE_GUEST_DIR}`);
	note('V2 hostExec={enabled:false}; no-native-tools shims armed on the host PATH');
	const makeStart = Date.now();
	const makeOut = guestRun(MAKE_WASM, {
		args: ['make', 'check-wasm-core'],
		cwd: `/${CLONE_GUEST_DIR}`,
		env: GUEST_MAKE_ENV,
		hostEnv: restrictedEnv,
		hostExec: HOST_EXEC_DISABLED,
		timeout: 15 * 60 * 1000,
		stage: 'guest-make',
	});
	show('V2 guest make check-wasm-core', makeOut);
	note('V2 guest make stdout tail:\n' + (makeOut.stdout || '')
		.split('\n').filter(Boolean).slice(-16).join('\n'));
	if (makeOut.status !== 0) {
		const [stage, msg] = classifyFailure(makeOut, makeStart);
		fail(stage, msg);
	}

	/* Every recipe stage really ran, driven by the guest make. */
	const echo = makeOut.stdout || '';
	const c6Runs = (echo.match(/^\/bin\/c6\.wasm /gm) || []).length;
	const mergeRuns = (echo.match(/^\/bin\/wasm-merge\.wasm /gm) || []).length;
	const validateRuns = (echo.match(/^\/bin\/wasm-validate\.wasm /gm) || []).length;
	if (!/^for f in .*do \/bin\/wasm-ll-link\.wasm /m.test(echo)) {
		fail('ll-link', 'make stdout lacks the guest ll-link loop recipe: ' +
			JSON.stringify(echo.slice(-1200)));
	}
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
	if (c6Runs !== TUS.length) {
		fail('c6', `guest make ran /bin/c6.wasm ${c6Runs} times, expected ${TUS.length}`);
	}
	if (mergeRuns !== 1) {
		fail('merge', `guest make ran /bin/wasm-merge.wasm ${mergeRuns} times, expected 1`);
	}
	if (validateRuns !== 1) {
		fail('validate', `guest make ran /bin/wasm-validate.wasm ${validateRuns} times, expected 1`);
	}
	for (const tu of TUS) {
		const ll = hostPathOf(llRel(tu));
		if (!fs.existsSync(ll)) fail('c6', `guest c6 did not write ${llRel(tu)}`);
		assertInsideRoot(ll, 'c6');
		if (!genuineIR(fs.readFileSync(ll, 'utf8'))) {
			fail('c6', `${llRel(tu)} is not genuine wasm32 LLVM IR`);
		}
		note(`${llRel(tu)}: ${fs.statSync(ll).size} bytes (guest c6)`);
	}
	let llLinked = 0;
	for (const tu of TUS) {
		const lw = hostPathOf(llWasmRel(tu));
		if (!isWasmModule(lw)) {
			fail('ll-link', `guest wasm-ll-link.wasm wrote no wasm for ${llRel(tu)}`);
		}
		assertInsideRoot(lw, 'll-link');
		llLinked++;
		note(`${llWasmRel(tu)}: ${fs.statSync(lw).size} bytes (guest linker)`);
	}
	if (llLinked !== TUS.length) {
		fail('ll-link', `guest ll-link loop produced ${llLinked} modules, expected ${TUS.length}`);
	}
	const mergedPath = hostPathOf(`${GUEST_BUILD}/c6os.wasm`);
	if (!isWasmModule(mergedPath)) {
		fail('merge', `guest wasm-merge.wasm wrote no wasm at ${GUEST_BUILD}/c6os.wasm`);
	}
	assertInsideRoot(mergedPath, 'merge');
	const mergedStat = fs.statSync(mergedPath);
	if (mergedStat.mtimeMs < makeStart - 2000) {
		fail('merge', `${GUEST_BUILD}/c6os.wasm was not freshly written by this make run`);
	}
	note(`${GUEST_BUILD}/c6os.wasm: ${mergedStat.size} bytes ` +
		'(guest merger, fresh inside the clone)');
	/* The validator ran as the make recipe; its exact stdout is the proof. */
	if (!/^PASS: wasm-validate: c6os$/m.test(echo)) {
		fail('validate', 'guest validator did not print ' +
			`"PASS: wasm-validate: c6os"; make stdout=${JSON.stringify(echo.slice(-1200))}`);
	}
	note('V2 guest validator (make recipe) printed exact line: PASS: wasm-validate: c6os');
	/* No native tool may have touched the guest path. */
	const native = fs.existsSync(nativeLog) ? fs.readFileSync(nativeLog, 'utf8') : '';
	note(`native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) {
		fail('guest-make', `native tool invoked on the guest path: ${native.trim()}`);
	}
	console.log(`PASS: V2 guest make check-wasm-core in the cloned tree ` +
		`(c6 x${c6Runs}, ll-link x${llLinked}, merge x${mergeRuns}, validate x${validateRuns}), ` +
		`${mergedStat.size} byte c6os.wasm`);

	/* ---- V3: same root, guest validator + host oracle ----------------- */
	const guestArtifact = `/${GUEST_BUILD}/c6os.wasm`;
	const val = guestRun(VALIDATE_WASM, {
		/* argv[0] is the guest program name; argv[1] is the module to check. */
		args: ['wasm-validate.wasm', guestArtifact],
		cwd: `/${CLONE_GUEST_DIR}`,
		env: GUEST_MAKE_ENV,
		hostEnv: restrictedEnv,
		hostExec: HOST_EXEC_DISABLED,
		stage: 'validate',
	});
	show(`V3 guest wasm-validate ${guestArtifact}`, val);
	if (val.status !== 0) {
		fail('validate', 'guest validator rejected the guest-produced artifact: ' +
			JSON.stringify(val.stderr.slice(-800)));
	}
	if (val.stdout !== 'PASS: wasm-validate: c6os\n') {
		fail('validate', `unexpected validator stdout ${JSON.stringify(val.stdout)}`);
	}
	note('V3 guest validator re-run in the same root printed exact line: ' +
		'PASS: wasm-validate: c6os');
	/* The clone must still be the same session root after the build. */
	const rev3 = guestRun(GIT_WASM, {
		args: ['git', `--git-dir=/${CLONE_GUEST_GIT}`, 'rev-parse', 'HEAD'],
		env: GUEST_GIT_ENV,
		hostExec: HOST_EXEC_DISABLED,
		stage: 'validate',
	});
	show('V3 guest git rev-parse HEAD (same root)', rev3);
	if (rev3.status !== 0 || rev3.stdout.trim() !== head) {
		fail('validate', `same-root HEAD no longer resolves to ${head}: ` +
			`rc=${rev3.status} stdout=${JSON.stringify(rev3.stdout.slice(0, 200))}`);
	}
	note(`V3 same-root clone HEAD still ${head} after the guest build`);

	const bytes = fs.readFileSync(mergedPath);
	const oracle = hostOracle(bytes);
	const mod = new WebAssembly.Module(bytes);
	const exports = WebAssembly.Module.exports(mod)
		.map((e) => `${e.name}:${e.kind}`).join(', ');
	note(`artifact=/${GUEST_BUILD}/c6os.wasm size=${bytes.length} bytes`);
	note(`exports=${exports}`);
	note('core-stage=host oracle only (guest produced the artifact; the host just ' +
		'instantiates it)');
	note(`oracle: init=ok ticks_after_host=${oracle.ticksAfterHost} ` +
		`tick_after_sleep=${oracle.tickAfterSleep} final_ticks=${oracle.finalTicks} ` +
		`yields=${oracle.yields} now_calls=${oracle.nowCalls} exit=${oracle.exitCode} ` +
		`host_writes=${oracle.hostWrites}B`);
	const nativeAfter = fs.existsSync(nativeLog) ? fs.readFileSync(nativeLog, 'utf8') : '';
	note(`native tool spawn log: ${JSON.stringify(nativeAfter)} (V2+V3)`);
	if (nativeAfter.trim()) {
		fail('validate', `native tool invoked on the guest path: ${nativeAfter.trim()}`);
	}
	console.log('PASS: V3 guest validator + host oracle in the same guest root');

	/* ---- final report -------------------------------------------------- */
	if (roots.length !== 1) {
		fail('harness', `session created ${roots.length} guest roots, expected exactly 1`);
	}
	note('session: one guest root, clone -> guest make -> guest validate -> host oracle');
	note('agent-driven V3: not yet (this is the scripted single-session V1-V3 tier; ' +
		'no uya-agent tool loop was involved, and V4 is not claimed)');
	cleanup();
	console.log('PASS: V1-V3 scripted single-session clone+build inside wasm-linux');
}

try {
	main();
} catch (err) {
	console.error(`FAIL at stage harness: ${err?.stack || err}`);
	cleanup();
	process.exit(1);
}
