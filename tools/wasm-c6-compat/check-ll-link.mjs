#!/usr/bin/env node
/*
 * Acceptance for docs/archive/wasm-guest-linker-feasibility.md section 5:
 * a restricted LLVM IR -> wasm32 writer that runs as a wasm32-linux guest.
 *
 * Build phase (native clang/wasm-ld cross-compilation is unavoidable here,
 * exactly as in check-hello.mjs / build-c6.sh): compile wasm-ll-link.c
 * against the same musl wasm32 sysroot used by every other wasm check.
 *
 * Acceptance phase (the part that counts): PATH is restricted to shims that
 * fail if any native clang/wasm-ld/llvm-* is spawned.  Then:
 *   1. guest c6 --emit-llvm writes /minimal.ll from `int main(void){...}`;
 *   2. guest wasm-ll-link.wasm reads that .ll from the guest VFS and writes
 *      /minimal.wasm -- hostExec is explicitly null (disabled);
 *   3. the host only VALIDATES the artifact: magic, WebAssembly.validate(),
 *      imports subset, exports memory + main, instantiate with linux.* stubs
 *      and call main() expecting the integer returned by the guest IR;
 *   4. negative cases: IR containing `phi`, `ptrtoint` of a data global or a
 *      `switch` must make the guest linker exit nonzero, name the offending
 *      instruction in its diagnostic, and produce no output wasm;
 *   5. function pointers: c6 emits `ptrtoint ptr @add to i64`, an i64 stack
 *      slot, `inttoptr` and `call i32 (i32, i32) %fp(...)`.  The guest linker
 *      must emit a table + element section and a call_indirect with the
 *      signature's type index; conditional `br i1` with icmp'd pointers must
 *      select the right callee;
 *   6. `@llvm.global_ctors` from `__attribute__((constructor))` must be
 *      invoked before main (verified through a global side effect).
 *
 * Success ends with exactly: PASS: guest LLVM IR -> wasm linker inside wasm-linux
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6'
);
const C6_WASM = path.join(BUILD_ROOT, 'c6.wasm');
const LINK_C = path.join(TOOLS_DIR, 'wasm-ll-link.c');
const LINK_WASM = path.join(BUILD_ROOT, 'wasm-ll-link.wasm');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const BUILD_C6 = path.join(TOOLS_DIR, 'build-c6.sh');
const SYSROOT = path.join(
	path.resolve(process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')),
	'sysroot'
);
const CLANG = process.env.MUSL_CC || 'clang';
const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'wasm-ld',
	'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy'];

function fail(msg) {
	console.error(`FAIL: guest LLVM IR -> wasm linker inside wasm-linux: ${msg}`);
	process.exit(1);
}

function show(label, r) {
	console.error(
		`check-ll-link: ${label} -> rc=${r.status ?? 'signal'}` +
			`, stdout=${JSON.stringify(r.stdout || '')}` +
			`, stderr=${JSON.stringify((r.stderr || '').split('\n').filter(Boolean).slice(-5).join('\n'))}`
	);
}

/* Section ids prove the artifact really carries a table + element segment,
 * not just a hard-coded return value. */
function sectionIds(bytes) {
	const ids = [];
	let p = 8; /* skip magic + version */
	function leb() {
		let v = 0, shift = 0, b;
		do {
			b = bytes[p++];
			if (b === undefined) fail('truncated wasm section length');
			v += (b & 0x7f) * 2 ** shift;
			shift += 7;
		} while (b & 0x80);
		return v;
	}
	while (p < bytes.length) {
		const id = bytes[p++];
		const len = leb();
		ids.push(id);
		p += len;
		if (p > bytes.length) fail('wasm section overflows the module');
	}
	return ids;
}

function resolveWasmLd() {
	if (process.env.MUSL_LD) return process.env.MUSL_LD;
	const r = spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'], {
		encoding: 'utf8',
	});
	const printed = (r.stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return 'wasm-ld';
}

function findBuiltins() {
	if (process.env.WASM_LINUX_COMPILER_RT) return process.env.WASM_LINUX_COMPILER_RT;
	const roots = [
		'/tmp/wasm-alpine/wasi-sdk-29/lib/clang',
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk/lib/clang'),
	];
	for (const root of roots) {
		if (!fs.existsSync(root)) continue;
		for (const v of fs.readdirSync(root).sort()) {
			const lib = path.join(root, v, 'lib');
			if (!fs.existsSync(lib)) continue;
			for (const t of fs.readdirSync(lib).sort()) {
				const f = path.join(lib, t, 'libclang_rt.builtins.a');
				if (fs.existsSync(f)) return f;
			}
		}
	}
	fail('wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT');
}

function buildLinker() {
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))) {
		fail(`incomplete musl wasm32 sysroot at ${SYSROOT}`);
	}
	const ld = resolveWasmLd();
	const args = [
		'--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`,
		`-fuse-ld=${ld}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), LINK_C, findBuiltins(),
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', LINK_WASM,
	];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	console.error(`check-ll-link: build linker -> rc=${r.status ?? 'signal'}: ${CLANG} ${args.length} args`);
	if (r.status !== 0 || r.error) {
		console.error((r.stderr || r.error?.message || '').slice(-2000));
		fail(`cross-compile of wasm-ll-link.c failed`);
	}
	if (!fs.existsSync(LINK_WASM)) fail(`linker module missing: ${LINK_WASM}`);
	for (const wasm of [LINK_WASM, C6_WASM]) {
		const bytes = fs.readFileSync(wasm);
		if (!WebAssembly.validate(bytes)) fail(`${path.basename(wasm)} is not a valid wasm module`);
		const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
		console.error(`check-ll-link: ${path.basename(wasm)} import(s): ` +
			(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)'));
		for (const imp of imports)
			if (imp.kind !== 'function' || !ALLOWED_IMPORTS.has(`${imp.module}.${imp.name}`))
				fail(`unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
	}
	const ex = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(LINK_WASM)));
	for (const name of ['_start', 'memory'])
		if (!ex.some((e) => e.name === name && e.kind === (name === 'memory' ? 'memory' : 'function')))
			fail(`linker module is missing export ${name}`);
	console.error(`check-ll-link: linker module ${fs.statSync(LINK_WASM).size} bytes`);
}

/* Shims make any native compiler/linker spawn during acceptance fail loudly. */
function makeRestrictedEnv(root) {
	const bin = path.join(root, 'no-native-tools');
	fs.mkdirSync(bin);
	const log = path.join(root, 'native-tool.log');
	for (const name of NATIVE_TOOLS) {
		const body = `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\nexit 97\n`;
		const p = path.join(bin, name);
		fs.writeFileSync(p, body, { mode: 0o755 });
	}
	return { env: { ...process.env, PATH: bin }, log };
}

function guestRun(wasm, root, args, env) {
	// hostExec:null is explicit here: no process bridge, no hostExec at all.
	return spawnSync(process.execPath, ['--input-type=module', '-e', `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(wasm)}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: [${JSON.stringify(path.basename(wasm))}, ...${JSON.stringify(args)}],
  hostExec: null,
  verbose: true,
});
process.exit(code);
`], { cwd: REPO_ROOT, encoding: 'utf8', env });
}

function validateArtifact(file, expected, opts = {}) {
	const bytes = fs.readFileSync(file);
	const magic = bytes.subarray(0, 8).toString('hex');
	console.error(`check-ll-link: ${path.basename(file)}: ${bytes.length} bytes, magic=${magic}`);
	if (magic !== '0061736d01000000') fail(`bad wasm magic/version: ${magic}`);
	if (!WebAssembly.validate(bytes)) fail('WebAssembly.validate() === false');
	const ids = sectionIds(bytes);
	console.error(`check-ll-link: ${path.basename(file)} sections: ${ids.join(',')}`);
	if (opts.expectSections)
		for (const id of opts.expectSections)
			if (!ids.includes(id)) fail(`${path.basename(file)} lacks wasm section ${id}`);
	const mod = new WebAssembly.Module(bytes);
	const imports = WebAssembly.Module.imports(mod);
	console.error('check-ll-link: artifact imports: ' +
		(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)'));
	for (const imp of imports)
		if (imp.kind !== 'function' || !ALLOWED_IMPORTS.has(`${imp.module}.${imp.name}`))
			fail(`artifact has unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
	const ex = WebAssembly.Module.exports(mod);
	console.error('check-ll-link: artifact exports: ' +
		(ex.map((e) => `${e.name}:${e.kind}`).join(', ') || '(none)'));
	if (!ex.some((e) => e.name === 'memory' && e.kind === 'memory')) fail('no memory export');
	if (!ex.some((e) => e.name === 'main' && e.kind === 'function')) fail('no main export');
	// linux.* is allowed but this narrow writer emits no imports at all.
	const linuxStub = { syscall: () => 0, get_thread_area: () => 0 };
	const instance = new WebAssembly.Instance(mod, { linux: linuxStub });
	const got = instance.exports.main();
	console.error(`check-ll-link: artifact main() -> ${got}`);
	if (got !== expected) fail(`main() returned ${got}, expected ${expected}`);
}

/* Full guest path for a new C source: c6 --emit-llvm -> guest linker ->
 * host-side validation and exact main() result.  `expectIR` pins down the
 * constructs the source must really produce (no hard-coded return value). */
function guestCompile(root, name, source, env, expected, expectIR, opts = {}) {
	fs.writeFileSync(path.join(root, `${name}.c`), source);
	let r = guestRun(C6_WASM, root, ['--target=wasm32-unknown-unknown',
		'--emit-llvm', `/${name}.c`, '-o', `/${name}.ll`], env);
	show(`guest c6 --emit-llvm (${name})`, r);
	if (r.status !== 0 || r.error)
		fail(`guest c6 exited ${r.status ?? r.error?.message} for ${name}.c`);
	const ir = fs.readFileSync(path.join(root, `${name}.ll`), 'utf8');
	for (const needle of expectIR)
		if (!ir.includes(needle)) fail(`${name}.ll lacks expected IR token ${JSON.stringify(needle)}`);
	console.error(`check-ll-link: ${name}.ll: ${ir.length} bytes, ${expectIR.length} expected token(s)`);

	r = guestRun(LINK_WASM, root, [`/${name}.ll`, '-o', `/${name}.wasm`], env);
	show(`guest wasm-ll-link (${name})`, r);
	if (r.status !== 0 || r.error)
		fail(`guest linker exited ${r.status ?? r.error?.message} for ${name}.ll`);
	validateArtifact(path.join(root, `${name}.wasm`), expected, opts);
}

if (!fs.existsSync(C6_WASM)) {
	console.error('check-ll-link: c6.wasm missing; running build-c6.sh (build phase)');
	const b = spawnSync('bash', [BUILD_C6], { stdio: 'inherit', cwd: REPO_ROOT });
	if (b.status !== 0) fail(`build-c6.sh exited ${b.status ?? 'signal'}`);
}
if (!fs.existsSync(LINK_C)) fail(`missing ${LINK_C}`);
buildLinker();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-ll-link-'));
try {
	const { env, log } = makeRestrictedEnv(root);

	/* ---- 1. produce the input IR in the guest -------------------------- */
	fs.writeFileSync(path.join(root, 'minimal.c'), 'int main(void) { return 42; }\n');
	let r = guestRun(C6_WASM, root,
		['--emit-llvm', '/minimal.c', '-o', '/minimal.ll'], env);
	show('guest c6 --emit-llvm', r);
	if (r.status !== 0 || r.error) fail(`guest c6 exited ${r.status ?? r.error?.message}`);
	const ir = fs.readFileSync(path.join(root, 'minimal.ll'), 'utf8');
	if (!/^define i32 @main\(\)/m.test(ir)) fail('guest IR has no main definition');
	if (!/\bret i32\b/.test(ir)) fail('guest IR has no i32 return');
	console.error(`check-ll-link: guest IR: ${ir.length} bytes, ` +
		`${(ir.match(/^  /gm) || []).length} body lines`);

	/* ---- 2. link that IR into wasm entirely inside the guest ----------- */
	r = guestRun(LINK_WASM, root, ['/minimal.ll', '-o', '/minimal.wasm'], env);
	show('guest wasm-ll-link', r);
	if (r.status !== 0 || r.error) fail(`guest linker exited ${r.status ?? r.error?.message}`);
	if (!fs.existsSync(path.join(root, 'minimal.wasm'))) fail('guest linker wrote no .wasm');

	/* ---- 3. host validation only -------------------------------------- */
	validateArtifact(path.join(root, 'minimal.wasm'), 42);

	/* ---- 4. unsupported instruction must be a real failure ------------- */
	fs.writeFileSync(path.join(root, 'bad.ll'), [
		'; deliberately unsupported IR',
		'target datalayout = "e-m:e-p:32:32"',
		'target triple = "wasm32-unknown-unknown"',
		'',
		'define i32 @main() {',
		'entry:',
		'  %x = phi i32 [ 42, %entry ]',
		'  ret i32 %x',
		'}',
		'',
	].join('\n'));
	r = guestRun(LINK_WASM, root, ['/bad.ll', '-o', '/bad.wasm'], env);
	show('guest wasm-ll-link (phi, expected failure)', r);
	if (r.status === 0) fail('unsupported `phi` IR unexpectedly linked');
	if (!/unsupported instruction 'phi'/.test(r.stderr || ''))
		fail(`diagnostic does not name 'phi': ${JSON.stringify((r.stderr || '').slice(-400))}`);
	if (fs.existsSync(path.join(root, 'bad.wasm'))) fail('failed link still produced a .wasm');
	console.error(`check-ll-link: phi rejected with rc=${r.status}, no artifact written`);

	/* ---- 5. file-scope global with initializer: @counter alias into a
	 *        data segment; load/store through @counter must use that
	 *        address, so a wrong segment offset changes main()'s result --- */
	guestCompile(root, 'counter',
		'int counter = 7;\nint main(void) { counter = counter + 5; return counter; }\n',
		env, 12,
		['@counter = alias', 'load i32, ptr @counter', 'store i32 %', 'add i32']);

	/* ---- 6. 64-bit constant and i64 arithmetic / truncation ------------ */
	guestCompile(root, 'wide',
		'int main(void) { long long x = 4294967297LL; return (int)(x + 3LL); }\n',
		env, 4,
		['4294967297', 'add i64', 'trunc i64']);

	/* ---- 7. a different unsupported instruction still fails by name ---- */
	fs.writeFileSync(path.join(root, 'ptrtoint.ll'), [
		'; deliberately unsupported IR',
		'@g = global i32 7, align 4',
		'',
		'define i32 @main() {',
		'entry:',
		'  %x = ptrtoint ptr @g to i64',
		'  ret i32 0',
		'}',
		'',
	].join('\n'));
	r = guestRun(LINK_WASM, root, ['/ptrtoint.ll', '-o', '/ptrtoint.wasm'], env);
	show('guest wasm-ll-link (ptrtoint, expected failure)', r);
	if (r.status === 0) fail('unsupported `ptrtoint` IR unexpectedly linked');
	if (!/unsupported instruction 'ptrtoint'/.test(r.stderr || ''))
		fail(`diagnostic does not name 'ptrtoint': ${JSON.stringify((r.stderr || '').slice(-400))}`);
	if (fs.existsSync(path.join(root, 'ptrtoint.wasm'))) fail('failed link still produced a .wasm');
	console.error(`check-ll-link: ptrtoint rejected with rc=${r.status}, no artifact written`);

	/* ---- 8. function pointer call through an alloca'd slot -------------
	 *        Real c6 IR: ptrtoint @add -> i64 stack slot -> inttoptr ->
	 *        `call i32 (i32, i32) %reg(...)`.  A wrong table index or type
	 *        index would trap or return the wrong integer. ------------- */
	const TABLE_SECTIONS = [1, 3, 4, 5, 7, 9, 10, 11];
	guestCompile(root, 'fp',
		'int add(int a, int b) { return a + b; }\n' +
		'int main(void) { int (*f)(int,int) = add; return f(20,22); }\n',
		env, 42,
		['ptrtoint ptr @add to i64', 'inttoptr i64',
			'call i32 (i32, i32) %'],
		{ expectSections: TABLE_SECTIONS });

	/* ---- 9. function-pointer comparison + conditional branch ----------
	 *        f=sub, so `f == add` is false and f(30,22) must be 8.  The
	 *        wrong branch would return 99; a wrong call_indirect index
	 *        would call add and return 52. ------------------------------ */
	guestCompile(root, 'fpbranch',
		'int add(int a, int b) { return a + b; }\n' +
		'int sub(int a, int b) { return a - b; }\n' +
		'int main(void) {\n' +
		'  int (*f)(int,int) = sub;\n' +
		'  if (f == add) return 99;\n' +
		'  return f(30,22);\n' +
		'}\n',
		env, 8,
		['ptrtoint ptr @sub to i64', 'icmp eq i32', 'br i1',
			'inttoptr i64', 'call i32 (i32, i32) %'],
		{ expectSections: TABLE_SECTIONS });

	/* ---- 10. llvm.global_ctors is real c6 IR for constructor attrs ---- */
	guestCompile(root, 'ctor',
		'int g;\n' +
		'__attribute__((constructor)) static void init(void) { g = 41; }\n' +
		'int main(void) { return g + 1; }\n',
		env, 42,
		['@llvm.global_ctors = appending global', 'ptr @init', 'store i32 %', '@g'],
		{ expectSections: TABLE_SECTIONS });

	/* ---- 11. one more unsupported construct, named in the diagnostic --- */
	fs.writeFileSync(path.join(root, 'switch.ll'), [
		'; deliberately unsupported IR',
		'define i32 @main() {',
		'entry:',
		'  %x = add i32 1, 2',
		'  switch i32 %x, label %a [ i32 1, label %b ]',
		'a:',
		'  ret i32 1',
		'b:',
		'  ret i32 2',
		'}',
		'',
	].join('\n'));
	r = guestRun(LINK_WASM, root, ['/switch.ll', '-o', '/switch.wasm'], env);
	show('guest wasm-ll-link (switch, expected failure)', r);
	if (r.status === 0) fail('unsupported `switch` IR unexpectedly linked');
	if (!/unsupported instruction 'switch'/.test(r.stderr || ''))
		fail(`diagnostic does not name 'switch': ${JSON.stringify((r.stderr || '').slice(-400))}`);
	if (fs.existsSync(path.join(root, 'switch.wasm'))) fail('failed link still produced a .wasm');
	console.error(`check-ll-link: switch rejected with rc=${r.status}, no artifact written`);

	/* ---- 12. prove no native compiler/linker ran during acceptance ------ */
	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	console.error(`check-ll-link: native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail(`native tool was invoked on acceptance path: ${native.trim()}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: guest LLVM IR -> wasm linker inside wasm-linux');
