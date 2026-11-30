#!/usr/bin/env node
/*
 * Acceptance: translate REAL c6os LLVM IR with the guest-side IR -> wasm
 * linker, inside wasm-linux with hostExec disabled.
 *
 * The .ll fixtures are genuine output of `c6 --target=wasm32-unknown-unknown
 * -nostdlib -Iinclude -Iabi/wasm-linux -Iport/wasm --emit-llvm` (the exact
 * WASM_C6FLAGS used by Makefile's check-wasm-core).  They are checked in under
 * fixtures/; if one is missing this script regenerates it with the wasm32
 * c6.wasm guest (never with a native C compiler).
 *
 * The only host-side work here is:
 *   - build wasm-ll-link.wasm with the usual musl wasm32 sysroot (build phase,
 *     same as check-ll-link.mjs);
 *   - validate the emitted bytes with WebAssembly.validate / instantiate them
 *     with stubs for the c6os declares;
 *   - compare observable results with an oracle derived from the .ll text.
 * During the guest phases PATH contains only shims that fail if clang, cc,
 * wasm-ld or any llvm-* tool is spawned, and hostExec is explicitly null.
 *
 * Success ends with: PASS: real c6os LLVM IR translated inside wasm-linux
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const FIXTURES = path.join(TOOLS_DIR, 'fixtures');
const BUILD_ROOT = path.resolve(
	process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6'
);
const C6_WASM = path.join(BUILD_ROOT, 'c6.wasm');
const LINK_C = path.join(TOOLS_DIR, 'wasm-ll-link.c');
const LINK_WASM = path.join(BUILD_ROOT, 'wasm-ll-link.wasm');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const SYSROOT = path.join(
	path.resolve(process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')),
	'sysroot'
);
const CLANG = process.env.MUSL_CC || 'clang';
const NATIVE_TOOLS = ['clang', 'clang-19', 'clang-21', 'cc', 'gcc', 'wasm-ld',
	'ld.lld', 'llvm-nm', 'llvm-as', 'llvm-objcopy'];
const IR_FLAGS = ['--target=wasm32-unknown-unknown', '-nostdlib',
	'-Iinclude', '-Iabi/wasm-linux', '-Iport/wasm', '--emit-llvm'];

function fail(msg) {
	console.error(`FAIL: real c6os LLVM IR translated inside wasm-linux: ${msg}`);
	process.exit(1);
}

function show(label, r) {
	console.error(`check-c6os-ir: ${label} -> rc=${r.status ?? 'signal'}` +
		`, stdout=${JSON.stringify(r.stdout || '')}` +
		`, stderr=${JSON.stringify((r.stderr || '').split('\n').filter(Boolean).slice(-3).join('\n'))}`);
}

function guestRun(wasm, root, args, env) {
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
				const f = path.join(lib, t, 'libclang_rt.builtins.a');
				if (fs.existsSync(f)) return f;
			}
		}
	}
	fail('wasm32 compiler-rt builtins not found');
}

function buildLinker() {
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o')))
		fail(`incomplete musl wasm32 sysroot at ${SYSROOT}`);
	const ld = resolveWasmLd();
	const args = ['--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`, `-fuse-ld=${ld}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), LINK_C, findBuiltins(),
		`-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', LINK_WASM];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	console.error(`check-c6os-ir: build linker -> rc=${r.status ?? 'signal'}`);
	if (r.status !== 0 || r.error) {
		console.error((r.stderr || r.error?.message || '').slice(-1500));
		fail('cross-compile of wasm-ll-link.c failed');
	}
	const bytes = fs.readFileSync(LINK_WASM);
	if (!WebAssembly.validate(bytes)) fail('wasm-ll-link.wasm is not valid');
	for (const imp of WebAssembly.Module.imports(new WebAssembly.Module(bytes)))
		if (!['linux.syscall', 'linux.get_thread_area'].includes(`${imp.module}.${imp.name}`))
			fail(`unexpected linker import ${imp.module}.${imp.name}`);
	console.error(`check-c6os-ir: linker ${bytes.length} bytes`);
}

function sectionIds(bytes) {
	const ids = [];
	let p = 8;
	function leb() {
		let v = 0, shift = 0, b;
		do {
			b = bytes[p++];
			if (b === undefined) fail('truncated wasm section');
			v += (b & 0x7f) * 2 ** shift;
			shift += 7;
		} while (b & 0x80);
		return v;
	}
	while (p < bytes.length) {
		ids.push(bytes[p++]);
		const len = leb(); /* NB: `p += leb()` would lose the section-id byte */
		p += len;
	}
	return ids;
}

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

/* Reuse the checked-in real-IR fixture; regenerate it with the wasm32 guest
 * compiler only if it is absent (never with a native C compiler). */
function ensureFixture(root, srcRel, name, env) {
	const dest = path.join(FIXTURES, name);
	if (fs.existsSync(dest)) {
		const ir = fs.readFileSync(dest, 'utf8');
		if (!genuineIR(ir)) fail(`${name} is not genuine c6os wasm32 IR`);
		console.error(`check-c6os-ir: reuse fixture ${name}: ${Buffer.byteLength(ir)} bytes`);
		return ir;
	}
	for (const d of ['include', 'abi/wasm-linux', 'port/wasm', 'tests/wasm', 'kernel'])
		fs.cpSync(path.join(REPO_ROOT, d), path.join(root, d), { recursive: true });
	const r = guestRun(C6_WASM, root,
		[...IR_FLAGS, '-o', '/generated.ll', `/${srcRel}`], env);
	show(`guest c6 --emit-llvm (${srcRel})`, r);
	if (r.status !== 0) fail(`guest c6 failed for ${srcRel}`);
	const ir = fs.readFileSync(path.join(root, 'generated.ll'), 'utf8');
	if (!genuineIR(ir)) fail(`guest c6 did not write genuine IR for ${srcRel}`);
	fs.mkdirSync(FIXTURES, { recursive: true });
	fs.writeFileSync(dest, ir);
	console.error(`check-c6os-ir: generated fixture ${name}: ${Buffer.byteLength(ir)} bytes`);
	return ir;
}

function declares(ir) {
	const out = new Map();
	for (const line of ir.split('\n')) {
		const m = /^declare\s+(\S+)\s+@([^(\s]+)\(/.exec(line);
		if (m) out.set(m[2], m[1]);
	}
	return out;
}

/* LLVM c"..." byte-string literal -> bytes (host oracle for data globals). */
function decodeCString(text) {
	const start = text.indexOf('c"');
	if (start < 0) fail('missing c"..." initializer');
	const out = [];
	for (let i = start + 2; i < text.length; i++) {
		const c = text[i];
		if (c === '"') break;
		if (c !== '\\') { out.push(c.charCodeAt(0)); continue; }
		const e = text[++i];
		if (/[0-9A-Fa-f]{2}/.test(e + (text[i + 1] || ''))) {
			out.push(parseInt(e + text[++i], 16));
		} else if (e === '0') {
			/* \00 handled by the two-hex-digit branch above */
			out.push(0);
		} else if (e === 'n') out.push(10);
		else if (e === 't') out.push(9);
		else if (e === 'r') out.push(13);
		else if (e === '\\') out.push(92);
		else if (e === '"') out.push(34);
		else fail(`bad byte-string escape \\${e}`);
	}
	return Uint8Array.from(out);
}

function dataSegments(bytes) {
	const segs = [];
	let p = 8;
	function leb(signed = false) {
		let v = 0, shift = 0, b;
		do {
			b = bytes[p++];
			v += (b & 0x7f) * 2 ** shift;
			shift += 7;
		} while (b & 0x80);
		if (signed && (b & 0x40)) v -= 2 ** shift;
		return v;
	}
	while (p < bytes.length) {
		const id = bytes[p++];
		const len = leb();
		if (id === 11) {
			const n = leb();
			for (let i = 0; i < n; i++) {
				leb(); /* memidx */
				if (bytes[p++] !== 0x41) fail('unexpected data offset expr');
				const addr = leb(true);
				if (bytes[p++] !== 0x0b) fail('unterminated data offset expr');
				const size = leb();
				segs.push({ addr, bytes: bytes.subarray(p, p + size) });
				p += size;
			}
		} else p += len;
	}
	return segs;
}

/* Report constructs the guest linker would reject, with exact counts.  Empty
 * counts are printed too, so a silent skip cannot hide behind this check. */
const UNSUPPORTED = [
	['phi', /\bphi\s/],
	['switch', /\bswitch\s/],
	['icmp-ptr', /icmp\s+\S+\s+ptr\s/],
	['vector-load', /=\s+load\s+</],
	['aggregate-load', /=\s+load\s+\{/],
	['aggregate-store', /^\s*store\s+\{/m],
	['gep-multi-index', /getelementptr[^,\n]+(?:,[ \t]*[^,\n]+){3,}/],
	['float-op', /\b(fadd|fsub|fmul|fdiv|fptosi|sitofp|fptoui|uitofp)\s/],
	['extractvalue', /\bextractvalue\s/],
	['insertvalue', /\binsertvalue\s/],
	['atomic', /\b(atomicrmw|cmpxchg|fence)\s/],
	['invoke', /\binvoke\s/],
];

function unsupportedReport(ir) {
	const counts = UNSUPPORTED.map(([name, re]) =>
		[name, (ir.match(new RegExp(re.source, re.flags.includes('m') ? 'gm' : 'g')) || []).length]);
	console.error('check-c6os-ir: unsupported construct counts: ' +
		counts.map(([n, c]) => `${n}=${c}`).join(', '));
	return counts;
}

function validateArtifact(file, ir, mode) {
	const bytes = fs.readFileSync(file);
	const magic = bytes.subarray(0, 8).toString('hex');
	console.error(`check-c6os-ir: ${path.basename(file)}: ${bytes.length} bytes, magic=${magic}`);
	if (magic !== '0061736d01000000') fail('bad wasm magic/version');
	if (!WebAssembly.validate(bytes)) fail('WebAssembly.validate() === false');
	const ids = sectionIds(bytes);
	console.error(`check-c6os-ir: ${path.basename(file)} sections: ${ids.join(',')}`);
	const mod = new WebAssembly.Module(bytes);
	const imports = WebAssembly.Module.imports(mod);
	const decls = declares(ir);
	console.error('check-c6os-ir: artifact imports: ' +
		(imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)'));
	for (const imp of imports) {
		if (imp.kind !== 'function' || imp.module !== 'env' || !decls.has(imp.name))
			fail(`unexpected artifact import ${imp.module}.${imp.name}:${imp.kind}`);
	}
	const exports = WebAssembly.Module.exports(mod);
	console.error('check-c6os-ir: artifact exports: ' +
		(exports.map((e) => `${e.name}:${e.kind}`).join(', ') || '(none)'));
	if (!exports.some((e) => e.name === 'memory' && e.kind === 'memory'))
		fail('no memory export');
	const stubs = {};
	for (const [name, ret] of decls)
		stubs[name] = () => ret === 'i64' ? 0n : 0;
	const inst = new WebAssembly.Instance(mod, { env: stubs });

	if (mode === 'core') {
		if (!exports.some((e) => e.name === 'c6os_app_init' && e.kind === 'function'))
			fail('no c6os_app_init export');
		const got = inst.exports.c6os_app_init();
		console.error(`check-c6os-ir: c6os_app_init() -> ${JSON.stringify(got)}`);
		/* The host oracle is the IR's own @__llvm_d3 byte-string initializer. */
		const line = ir.split('\n').find((l) => l.startsWith('@__llvm_d3 = '));
		if (!line) fail('no string-pool global in fixture');
		const expected = decodeCString(line);
		const seg = dataSegments(bytes).find((s) => s.bytes.length === expected.length);
		if (!seg) fail(`no data segment of ${expected.length} bytes for the string pool`);
		const same = seg.bytes.length === expected.length &&
			seg.bytes.every((b, i) => b === expected[i]);
		console.error(`check-c6os-ir: string-pool oracle: ${expected.length} bytes, ` +
			`segment @0x${seg.addr.toString(16)}, exact-match=${same}`);
		if (!same) fail('translated string pool differs from the IR initializer');
		return;
	}
	if (mode !== 'tick') fail(`unknown oracle mode ${mode}`);
	for (const name of ['os_tick_get', 'os_tick_advance', 'os_tick_hz',
		'os_ms_to_ticks', 'os_ticks_to_ms', 'os_tick_advance1'])
		if (!exports.some((e) => e.name === name && e.kind === 'function'))
			fail(`no ${name} export`);
	/* HZ comes from the IR's os_tick_hz return; all expectations are computed
	 * from that value, never hard-coded. */
	const body = ir.split(/^define /m).find((s) => s.includes('@os_tick_hz(')) || '';
	const stores = [...body.matchAll(/store i64 (\d+), ptr %reg0/g)];
	if (!stores.length) fail('cannot derive tick HZ from IR');
	const hz = BigInt(stores[stores.length - 1][1]);
	const gotHz = inst.exports.os_tick_hz();
	console.error(`check-c6os-ir: os_tick_hz() -> ${gotHz}, IR oracle=${hz}`);
	if (gotHz !== Number(hz)) fail('tick HZ differs from IR');
	const t0 = inst.exports.os_tick_get();
	inst.exports.os_tick_advance(3);
	const t1 = inst.exports.os_tick_get();
	const ms = inst.exports.os_ms_to_ticks(1234n);
	const back = inst.exports.os_ticks_to_ms(300n);
	const adv1 = inst.exports.os_tick_advance1();
	console.error(`check-c6os-ir: tick calls -> t0=${t0}, t1=${t1}, ` +
		`ms_to_ticks(1234)=${ms}, ticks_to_ms(300)=${back}, advance1=${adv1}`);
	if (t0 !== 0n || t1 !== 3n || ms !== (1234n * hz + 999n) / 1000n ||
	    back !== 300n * 1000n / hz || adv1 !== 3)
		fail('translated tick semantics differ from the IR oracle');
}

if (!fs.existsSync(C6_WASM)) fail(`missing ${C6_WASM}; run build-c6.sh first`);
if (!fs.existsSync(LINK_C)) fail(`missing ${LINK_C}`);
buildLinker();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-ir-'));
try {
	const { env, log } = makeRestrictedEnv(root);
	const cases = [
		{ name: 'wasm_core_main.ll', src: 'tests/wasm/wasm_core_main.c6', mode: 'core' },
		{ name: 'tick.ll', src: 'kernel/tick.c6', mode: 'tick' },
	];
	for (const c of cases) {
		const ir = ensureFixture(root, c.src, c.name, env);
		console.error(`check-c6os-ir: ${c.name}: ${Buffer.byteLength(ir)} bytes, ` +
			`${(ir.match(/^define /gm) || []).length} define(s)`);
		unsupportedReport(ir);
		fs.copyFileSync(path.join(FIXTURES, c.name), path.join(root, 'input.ll'));
		const r = guestRun(LINK_WASM, root,
			['/input.ll', '-o', `/${c.mode}.wasm`], env);
		show(`guest wasm-ll-link (${c.name})`, r);
		if (r.status !== 0 || r.error)
			fail(`guest linker exited ${r.status ?? r.error?.message} for ${c.name}`);
		validateArtifact(path.join(root, `${c.mode}.wasm`), ir, c.mode);
	}
	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	console.error(`check-c6os-ir: native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail(`native tool was invoked on acceptance path: ${native.trim()}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: real c6os LLVM IR translated inside wasm-linux');
