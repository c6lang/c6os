#!/usr/bin/env node
/*
 * Acceptance for the honest guest-side wasm STRUCTURAL validator
 * (docs/wasm-linux-alpine-v4-design.md: the V4 toolchain must not depend on
 * host WebAssembly.validate for the artifacts its guest linker produces).
 *
 * BUILD phase (unchanged, native clang/wasm-ld recipe from check-ll-link.mjs):
 * cross-compile wasm-validate.c and wasm-ll-link.c against the pinned musl
 * wasm32 sysroot.  This phase is never part of the guest acceptance below.
 *
 * ACCEPTANCE phase (the part that counts): PATH is replaced by shims that
 * fail if any native compiler/linker is spawned, and runWasm() is called with
 * hostExec explicitly { enabled: false }.  Then:
 *   1. guest c6 --emit-llvm writes real LLVM IR from C source;
 *   2. guest wasm-ll-link.wasm turns that IR into genuine wasm artifacts
 *      (single function, two functions, and one with a data segment);
 *   3. guest wasm-validate.wasm accepts each artifact with EXACT stdout
 *      `PASS: wasm-validate: <name>` and rc=0;
 *   4. host WebAssembly.validate is consulted ONLY as an independent oracle
 *      for the accepted artifacts -- it is not called by the guest and does
 *      not decide any guest result;
 *   5. six deliberately malformed artifacts are rejected by the guest with
 *      named structural errors and empty stdout (bad magic, truncated LEB,
 *      function/code count mismatch, trailing garbage, data memory index out
 *      of bounds, bad type form); the host oracle agrees they are invalid;
 *   6. the native-tool spawn log must stay empty.
 *
 * SCOPE: the guest checker proves STRUCTURE, not full WebAssembly spec
 * validation (no operand-stack or opcode type checking, no post-MVP feature
 * coverage).  This script never claims otherwise.
 *
 * Success ends with exactly: PASS: guest-side wasm structural validator inside wasm-linux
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
const VALIDATE_C = path.join(TOOLS_DIR, 'wasm-validate.c');
const VALIDATE_WASM = path.join(BUILD_ROOT, 'wasm-validate.wasm');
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
const HOST_EXEC = Object.freeze({ enabled: false });
const HEADER = Buffer.from('0061736d01000000', 'hex');

function fail(msg) {
	console.error(`FAIL: guest-side wasm structural validator: ${msg}`);
	process.exit(1);
}

function show(label, r) {
	console.error(
		`check-wasm-validate: ${label} -> rc=${r.status ?? 'signal'}` +
			`, stdout=${JSON.stringify(r.stdout || '')}` +
			`, stderr=${JSON.stringify((r.stderr || '').split('\n').filter(Boolean).slice(-4).join('\n'))}`
	);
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

/* Same recipe as check-ll-link.mjs: exports _start/memory, no entry point. */
function buildTool(src, out, label) {
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))) {
		fail(`incomplete musl wasm32 sysroot at ${SYSROOT}`);
	}
	const args = [
		'--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`,
		`-fuse-ld=${resolveWasmLd()}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), src, findBuiltins(),
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', out,
	];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	console.error(`check-wasm-validate: build ${label} -> rc=${r.status ?? 'signal'}: ${CLANG} ${args.length} args`);
	if (r.status !== 0 || r.error) {
		console.error((r.stderr || r.error?.message || '').slice(-2000));
		fail(`cross-compile of ${path.basename(src)} failed`);
	}
	if (!fs.existsSync(out)) fail(`${label} module missing: ${out}`);
	const bytes = fs.readFileSync(out);
	if (!WebAssembly.validate(bytes)) fail(`${path.basename(out)} is not a valid wasm module`);
	const mod = new WebAssembly.Module(bytes);
	const imports = WebAssembly.Module.imports(mod);
	console.error(`check-wasm-validate: ${path.basename(out)} imports: ` +
		(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)'));
	for (const imp of imports)
		if (imp.kind !== 'function' || !ALLOWED_IMPORTS.has(`${imp.module}.${imp.name}`))
			fail(`unexpected import ${imp.module}.${imp.name}:${imp.kind}`);
	const ex = WebAssembly.Module.exports(mod);
	for (const name of ['_start', 'memory'])
		if (!ex.some((e) => e.name === name && e.kind === (name === 'memory' ? 'memory' : 'function')))
			fail(`${path.basename(out)} is missing export ${name}`);
}

/* Shims make any native compiler/linker spawn during acceptance fail loudly. */
function makeRestrictedEnv(root) {
	const bin = path.join(root, 'no-native-tools');
	fs.mkdirSync(bin);
	const log = path.join(root, 'native-tool.log');
	for (const name of NATIVE_TOOLS) {
		const body = `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\nexit 97\n`;
		fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
	}
	return { env: { ...process.env, PATH: bin }, log };
}

function guestRun(wasm, root, args, env) {
	// hostExec: { enabled:false } is explicit: no process bridge at all.
	return spawnSync(process.execPath, ['--input-type=module', '-e', `
import { runWasm } from ${JSON.stringify(HOST_JS)};
const code = runWasm(${JSON.stringify(wasm)}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: [${JSON.stringify(path.basename(wasm))}, ...${JSON.stringify(args)}],
  hostExec: { enabled: false },
  verbose: false,
});
process.exit(code);
`], { cwd: REPO_ROOT, encoding: 'utf8', env });
}

function hostOracle(bytes, label, expected) {
	const got = WebAssembly.validate(bytes);
	console.error(`check-wasm-validate: host oracle ${label}: WebAssembly.validate()=${got}`);
	if (got !== expected) fail(`host oracle disagrees for ${label}: expected ${expected}, got ${got}`);
}

function uleb(v) {
	const out = [];
	do {
		let b = v & 0x7f;
		v = Math.floor(v / 128);
		if (v) b |= 0x80;
		out.push(b);
	} while (v);
	return Buffer.from(out);
}

function readUleb(bytes, at) {
	let v = 0, shift = 0, p = at;
	for (;;) {
		if (p >= bytes.length) throw new Error('truncated section size');
		const b = bytes[p++];
		v += (b & 0x7f) * 2 ** shift;
		if (!(b & 0x80)) return [v, p];
		shift += 7;
		if (shift > 35) throw new Error('section size overflow');
	}
}

function sections(bytes) {
	if (bytes.length < 8 || !bytes.subarray(0, 8).equals(HEADER))
		throw new Error('not a wasm module');
	const out = [];
	let p = 8;
	while (p < bytes.length) {
		const start = p;
		const id = bytes[p++];
		const [size, payload] = readUleb(bytes, p);
		if (payload + size > bytes.length) throw new Error('section size out of bounds');
		out.push({ id, start, payload, end: payload + size });
		p = payload + size;
	}
	return out;
}

function patchSection(bytes, id, payload) {
	const list = sections(bytes);
	if (!list.some((s) => s.id === id)) throw new Error(`no section ${id} to patch`);
	const parts = [Buffer.from(bytes.subarray(0, 8))];
	for (const s of list) {
		parts.push(Buffer.from([s.id]));
		if (s.id === id) {
			parts.push(uleb(payload.length), Buffer.from(payload));
		} else {
			parts.push(
				Buffer.from(bytes.subarray(s.start + 1, s.payload)), /* original size LEB */
				Buffer.from(bytes.subarray(s.payload, s.end))
			);
		}
	}
	return Buffer.concat(parts);
}

function guestCompile(root, name, source, env, expected) {
	fs.writeFileSync(path.join(root, `${name}.c`), source);
	let r = guestRun(C6_WASM, root, ['--target=wasm32-unknown-unknown',
		'--emit-llvm', `/${name}.c`, '-o', `/${name}.ll`], env);
	show(`guest c6 --emit-llvm (${name})`, r);
	if (r.status !== 0 || r.error) fail(`guest c6 exited ${r.status ?? r.error?.message} for ${name}.c`);
	const ir = fs.readFileSync(path.join(root, `${name}.ll`), 'utf8');
	if (!/^define i32 @main\(\)/m.test(ir) || !/\bret i32\b/.test(ir))
		fail(`${name}.ll is not real LLVM IR with an i32 main`);

	r = guestRun(LINK_WASM, root, [`/${name}.ll`, '-o', `/${name}.wasm`], env);
	show(`guest wasm-ll-link (${name})`, r);
	if (r.status !== 0 || r.error) fail(`guest linker exited ${r.status ?? r.error?.message} for ${name}.ll`);
	const bytes = fs.readFileSync(path.join(root, `${name}.wasm`));
	if (bytes.length < 8 || !bytes.subarray(0, 8).equals(HEADER))
		fail(`guest linker wrote no valid wasm header for ${name}`);
	console.error(`check-wasm-validate: ${name}.wasm: ${bytes.length} bytes, ` +
		`${sections(bytes).length} section(s)`);
	hostOracle(bytes, `${name}.wasm`, true);
	if (expected !== undefined) {
		const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes));
		const got = inst.exports.main();
		if (got !== expected) fail(`host oracle main() returned ${got}, expected ${expected}`);
		console.error(`check-wasm-validate: host oracle ${name}.wasm main()=${got}`);
	}
	return bytes;
}

function expectAccepted(root, name, env) {
	const r = guestRun(VALIDATE_WASM, root, [`/${name}.wasm`], env);
	show(`guest wasm-validate (${name})`, r);
	if (r.status !== 0 || r.error)
		fail(`guest validator rejected ${name}.wasm with rc=${r.status ?? r.error?.message}`);
	if (r.stdout !== `PASS: wasm-validate: ${name}\n`)
		fail(`guest validator stdout for ${name}: ${JSON.stringify(r.stdout)}`);
	console.error(`check-wasm-validate: accepted ${name}.wasm with exact stdout ${JSON.stringify(r.stdout)}`);
}

function expectRejected(root, name, bytes, needle, env) {
	fs.writeFileSync(path.join(root, `${name}.wasm`), bytes);
	hostOracle(bytes, `${name}.wasm`, false);
	const r = guestRun(VALIDATE_WASM, root, [`/${name}.wasm`], env);
	show(`guest wasm-validate (${name}, expected rejection)`, r);
	if (r.status === 0) fail(`${name}.wasm was unexpectedly accepted`);
	if ((r.stdout || '') !== '') fail(`${name}.wasm printed a PASS line on rejection`);
	if (!(r.stderr || '').includes(needle))
		fail(`${name}.wasm diagnostic lacks ${JSON.stringify(needle)}: ${JSON.stringify((r.stderr || '').slice(-500))}`);
	console.error(`check-wasm-validate: rejected ${name}.wasm (rc=${r.status}) with ${JSON.stringify(needle)}`);
}

if (!fs.existsSync(C6_WASM)) {
	console.error('check-wasm-validate: c6.wasm missing; running build-c6.sh (build phase)');
	const b = spawnSync('bash', [BUILD_C6], { stdio: 'inherit', cwd: REPO_ROOT });
	if (b.status !== 0) fail(`build-c6.sh exited ${b.status ?? 'signal'}`);
}
for (const f of [VALIDATE_C, LINK_C]) if (!fs.existsSync(f)) fail(`missing ${f}`);
buildTool(VALIDATE_C, VALIDATE_WASM, 'wasm-validate');
buildTool(LINK_C, LINK_WASM, 'wasm-ll-link');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-validate-'));
try {
	const { env, log } = makeRestrictedEnv(root);

	/* ---- genuine guest-produced artifacts ------------------------------ */
	const minimal = guestCompile(root, 'minimal',
		'int main(void) { return 42; }\n', env, 42);
	guestCompile(root, 'two',
		'int add(int a, int b) { return a + b; }\nint main(void) { return add(20, 22); }\n',
		env, 42);
	const counter = guestCompile(root, 'counter',
		'int counter = 7;\nint main(void) { counter = counter + 5; return counter; }\n',
		env, 12);
	for (const name of ['minimal', 'two', 'counter']) expectAccepted(root, name, env);

	/* ---- deliberately malformed artifacts ------------------------------ */
	const badMagic = Buffer.from(minimal);
	badMagic[0] = 0xff;
	expectRejected(root, 'bad-magic', badMagic, 'bad magic', env);

	/* type section: count=1, form=0x60, then an unterminated param-count LEB */
	const truncated = Buffer.concat([
		HEADER, Buffer.from([0x01, 0x03, 0x01, 0x60, 0x80]),
	]);
	expectRejected(root, 'truncated-leb', truncated, 'truncated LEB128', env);

	/* a sixth continuation byte overflows the 5-byte u32 section size */
	const lebOverflow = Buffer.concat([
		HEADER, Buffer.from([0x01, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]),
	]);
	expectRejected(root, 'leb-overflow', lebOverflow, 'LEB128 overflow', env);

	/* function section claims 2 functions, code section still has 1 body */
	const mismatchPayload = [];
	{
		const sec = sections(minimal).find((s) => s.id === 3);
		if (!sec) fail('guest artifact has no function section to patch');
		const orig = Array.from(minimal.subarray(sec.payload, sec.end));
		mismatchPayload.length = 0;
		mismatchPayload.push(orig[0] + 1, ...orig.slice(1), 0);
	}
	expectRejected(root, 'count-mismatch',
		patchSection(minimal, 3, Buffer.from(mismatchPayload)),
		'function/code count mismatch', env);

	const trailing = Buffer.concat([minimal, Buffer.from([0x00])]);
	expectRejected(root, 'trailing-garbage', trailing, 'trailing garbage', env);

	const dataSec = sections(counter).find((s) => s.id === 11);
	if (!dataSec) fail('counter.wasm has no data section to patch');
	const badDataPayload = Array.from(counter.subarray(dataSec.payload, dataSec.end));
	badDataPayload[1] = 2; /* memidx 0 -> out of a one-memory space */
	expectRejected(root, 'bad-memidx',
		patchSection(counter, 11, Buffer.from(badDataPayload)),
		'data section memory index out of bounds', env);

	const badTypePayload = Array.from(minimal.subarray(
		sections(minimal).find((s) => s.id === 1).payload,
		sections(minimal).find((s) => s.id === 1).end));
	badTypePayload[1] = 0x61; /* functype form must be 0x60 */
	expectRejected(root, 'bad-type-form',
		patchSection(minimal, 1, Buffer.from(badTypePayload)),
		'bad type form', env);

	/* ---- proof that no native tool ran on the acceptance path --------- */
	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	console.error(`check-wasm-validate: native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail(`native tool was invoked on acceptance path: ${native.trim()}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: guest-side wasm structural validator inside wasm-linux');
