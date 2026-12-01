#!/usr/bin/env node
/*
 * Acceptance for the honest guest-side wasm module merger.
 *
 * BUILD phase (not part of guest acceptance): cross-compile wasm-merge.c and
 * wasm-ll-link.c with the pinned musl wasm32 sysroot, the same recipe used by
 * check-ll-link.mjs / check-wasm-validate.mjs.
 *
 * ACCEPTANCE phase: PATH contains only shims that fail on any native
 * compiler/linker spawn and runWasm() is called with hostExec { enabled:false }
 * for EVERY guest process.  Then:
 *   1. the guest linker turns the checked-in real c6os IR fixtures into
 *      core.wasm and tick.wasm, and guest c6 + guest linker produce a third
 *      module (extra.wasm) and a fourth one (fp.wasm, containing a real
 *      call_indirect) -- no host translator anywhere;
 *   2. guest wasm-merge.wasm reads all four from the guest VFS and writes
 *      merged.wasm with exact stdout `PASS: wasm-merge: 4 modules -> merged.wasm`;
 *   3. the host uses WebAssembly.validate ONLY as an oracle, checks that the
 *      core -> tick import was really resolved (no env.os_tick_get import),
 *      that both modules' data survived at disjoint addresses, and calls
 *      os_tick_hz() (100), stateful tick functions, c6os_app_init() and the
 *      third module's extra_add()/main(), plus the fourth module's
 *      fp_call_through() which must reach its function pointer after the
 *      merger relocated the pointer at its materialisation point (the
 *      `i64.const <table slot>` recorded in the linker's c6.fptr section),
 *      and must not add the base a second time at call_indirect;
 *   4. every module the linker emits carries the c6.fptr marker (even when
 *      it has no function pointers), so the merger never has to guess;
 *   5. malformed inputs are rejected by the guest with named diagnostics;
 *   6. the native-tool spawn log stays empty.
 *
 * Success ends with exactly: PASS: guest wasm module merger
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
const MERGE_C = path.join(TOOLS_DIR, 'wasm-merge.c');
const MERGE_WASM = path.join(BUILD_ROOT, 'wasm-merge.wasm');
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
const IR_FLAGS = ['--target=wasm32-unknown-unknown', '--emit-llvm'];
const THIRD_SOURCE =
	'int extra_add(int a, int b) { return a + b; }\n' +
	'int main(void) { return extra_add(20, 22); }\n';
/* c6 lowers a local function pointer to an 8-byte stack slot at frmp-12,
 * which overlaps the second i32 argument at frmp-8 (the store is align 1).
 * Written naively, `int (*fp)(int,int) = fp_add_two; return fp(a,b);`
 * silently zeroes `b` before the indirect call, so the module is already
 * semantically broken before the merger sees it: even the unmerged fp.wasm
 * returns `a` (20), not `a+b` (42).  Three unused locals move the pointer
 * slot to frmp-24, leaving both arguments intact.  The fixture still emits
 * a real call_indirect through a genuine function pointer, so it still
 * exercises the merger's table-index relocation. */
const FOURTH_SOURCE =
	'int fp_add_two(int a, int b) { return a + b; }\n' +
	'int fp_call_through(int a, int b) {\n' +
	'  int d0 = 0, d1 = 0, d2 = 0;\n' +
	'  int (*fp)(int, int) = fp_add_two;\n' +
	'  return fp(a, b);\n' +
	'}\n';

function fail(msg) {
	console.error(`FAIL: guest wasm module merger: ${msg}`);
	process.exit(1);
}

function show(label, r) {
	console.error(
		`check-wasm-merge: ${label} -> rc=${r.status ?? 'signal'}` +
			`, stdout=${JSON.stringify(r.stdout || '')}` +
			`, stderr=${JSON.stringify((r.stderr || '').split('\n').filter(Boolean).slice(-4).join('\n'))}`
	);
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
	fail('wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT');
}

function buildTool(src, out, label) {
	if (!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	    !fs.existsSync(path.join(SYSROOT, 'lib/crt1.o')))
		fail(`incomplete musl wasm32 sysroot at ${SYSROOT}`);
	const args = ['--target=wasm32', '-matomics', '-mbulk-memory', '-O2',
		`--sysroot=${SYSROOT}`, `-fuse-ld=${resolveWasmLd()}`, '-nostdlib',
		'-static', '-Wl,--no-entry', '-Wl,--export=_start',
		'-Wl,--export=__heap_base', '-Wl,--stack-first',
		'-Wl,-z,stack-size=1048576', path.join(SYSROOT, 'lib/crt1.o'), src,
		findBuiltins(), `-L${path.join(SYSROOT, 'lib')}`, '-lc', '-o', out];
	const r = spawnSync(CLANG, args, { encoding: 'utf8', cwd: REPO_ROOT });
	console.error(`check-wasm-merge: build ${label} -> rc=${r.status ?? 'signal'}`);
	if (r.status !== 0 || r.error) {
		console.error((r.stderr || r.error?.message || '').slice(-2000));
		fail(`cross-compile of ${path.basename(src)} failed`);
	}
	const bytes = fs.readFileSync(out);
	if (!WebAssembly.validate(bytes)) fail(`${path.basename(out)} is not valid wasm`);
	for (const imp of WebAssembly.Module.imports(new WebAssembly.Module(bytes)))
		if (imp.kind !== 'function' || !ALLOWED_IMPORTS.has(`${imp.module}.${imp.name}`))
			fail(`unexpected ${path.basename(out)} import ${imp.module}.${imp.name}:${imp.kind}`);
	console.error(`check-wasm-merge: ${path.basename(out)}: ${bytes.length} bytes`);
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

function guestRun(wasm, root, args, env) {
	// hostExec { enabled:false } means no process bridge at all.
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

/* Signed LEB128, used to search for a re-encoded i64.const immediate. */
function sleb(v) {
	const out = [];
	for (;;) {
		let b = v & 0x7f;
		v >>= 7;
		const more = !((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40)));
		if (more) b |= 0x80;
		out.push(b);
		if (!more) break;
	}
	return Buffer.from(out);
}

/* Read the guest linker's c6.fptr custom section: function-pointer constants
 * recorded as (absolute code-section offset, local table slot).  A module
 * emitted by the current linker always has this section, even when empty;
 * null means a legacy module without relocation metadata. */
function fptrMeta(bytes) {
	for (const s of sections(bytes)) {
		if (s.id !== 0) continue;
		let p = s.payload;
		let n;
		[n, p] = readUleb(bytes, p);
		const name = bytes.subarray(p, p + n).toString('latin1');
		p += n;
		if (name !== 'c6.fptr') continue;
		const version = bytes[p++];
		if (version !== 1) throw new Error(`unsupported c6.fptr version ${version}`);
		let count;
		[count, p] = readUleb(bytes, p);
		const entries = [];
		for (let i = 0; i < count; i++) {
			let off, slot;
			[off, p] = readUleb(bytes, p);
			[slot, p] = readUleb(bytes, p);
			entries.push({ off, slot });
		}
		if (p !== s.end) throw new Error('trailing bytes in c6.fptr');
		return { entries };
	}
	return null;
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
		if (s.id === id) parts.push(uleb(payload.length), Buffer.from(payload));
		else parts.push(Buffer.from(bytes.subarray(s.start + 1, s.payload)),
			Buffer.from(bytes.subarray(s.payload, s.end)));
	}
	return Buffer.concat(parts);
}

function dataSegments(bytes) {
	const out = [];
	let p = 8;
	function leb(signed = false) {
		let v = 0, shift = 0, b;
		do {
			b = bytes[p++];
			if (b === undefined) throw new Error('truncated data section');
			v += (b & 0x7f) * 2 ** shift;
			shift += 7;
		} while (b & 0x80);
		if (signed && (b & 0x40)) v -= 2 ** shift;
		return v;
	}
	for (const s of sections(bytes)) {
		if (s.id !== 11) continue;
		p = s.payload;
		const n = leb();
		for (let i = 0; i < n; i++) {
			leb(); /* memidx */
			if (bytes[p++] !== 0x41) throw new Error('unexpected data offset expr');
			const addr = leb(true);
			if (bytes[p++] !== 0x0b) throw new Error('unterminated data offset expr');
			const size = leb();
			out.push({ addr, bytes: bytes.subarray(p, p + size) });
			p += size;
		}
	}
	return out;
}

/* Decode just enough of the code section to prove a module really emits
 * call_indirect, and to read a table's minimum size (the base the merger
 * must add to that module's computed indexes). */
function codeHasCallIndirect(bytes) {
	const sec = sections(bytes).find((s) => s.id === 10);
	if (!sec) return false;
	let [n, p] = readUleb(bytes, sec.payload);
	for (let i = 0; i < n; i++) {
		let size;
		[size, p] = readUleb(bytes, p);
		const end = p + size;
		let nl;
		[nl, p] = readUleb(bytes, p);
		for (let k = 0; k < nl; k++) {
			[, p] = readUleb(bytes, p); /* local count */
			p++; /* local value type */
		}
		while (p < end) {
			const op = bytes[p++];
			if (op === 0x11) return true;
			if (op === 0x02 || op === 0x03 || op === 0x04) {
				const b = bytes[p];
				if (b === 0x40 || (b >= 0x7c && b <= 0x7f)) p++;
				else while (bytes[p++] & 0x80) { /* signed block type */ }
			} else if (op === 0x0c || op === 0x0d || op === 0x10 ||
				   (op >= 0x20 && op <= 0x24)) {
				[, p] = readUleb(bytes, p);
			} else if (op === 0x0e) {
				let cnt;
				[cnt, p] = readUleb(bytes, p);
				for (let k = 0; k <= cnt; k++) [, p] = readUleb(bytes, p);
			} else if (op === 0x41 || op === 0x42) {
				while (bytes[p++] & 0x80) { /* signed LEB */ }
			} else if (op === 0x43) {
				p += 4;
			} else if (op === 0x44) {
				p += 8;
			} else if (op >= 0x28 && op <= 0x3e) {
				[, p] = readUleb(bytes, p);
				[, p] = readUleb(bytes, p);
			} else if (op === 0x3f || op === 0x40) {
				p++;
			}
		}
		p = end;
	}
	return false;
}

function tableMin(bytes) {
	const sec = sections(bytes).find((s) => s.id === 4);
	if (!sec) throw new Error('no table section');
	let [, p] = readUleb(bytes, sec.payload); /* table count */
	if (bytes[p++] !== 0x70) throw new Error('not a funcref table');
	if (bytes[p++] & 0x01) throw new Error('table has a maximum');
	const [min] = readUleb(bytes, p);
	return min;
}

function genuineIR(ir) {
	return ir.length > 200 &&
		/^; generated by the tcc LLVM back-end/m.test(ir) &&
		/^target triple = "wasm32-unknown-unknown"/m.test(ir) &&
		/^define .+ @/m.test(ir);
}

function guestLink(root, irName, wasmName, env) {
	const r = guestRun(LINK_WASM, root, [`/${irName}`, '-o', `/${wasmName}`], env);
	show(`guest wasm-ll-link (${irName})`, r);
	if (r.status !== 0 || r.error)
		fail(`guest linker exited ${r.status ?? r.error?.message} for ${irName}`);
	const bytes = fs.readFileSync(path.join(root, wasmName));
	if (!WebAssembly.validate(bytes)) fail(`guest linker emitted invalid ${wasmName}`);
	console.error(`check-wasm-merge: ${wasmName}: ${bytes.length} bytes, sections ` +
		sections(bytes).map((s) => s.id).join(','));
	return bytes;
}

function hostOracle(bytes, label, expected = true) {
	const got = WebAssembly.validate(bytes);
	console.error(`check-wasm-merge: host oracle ${label}: WebAssembly.validate()=${got}`);
	if (got !== expected) fail(`${label}: expected WebAssembly.validate()=${expected}, got ${got}`);
}

function expectRejected(root, name, args, needle, env) {
	const r = guestRun(MERGE_WASM, root, args, env);
	show(`guest wasm-merge (${name}, expected rejection)`, r);
	if (r.status === 0) fail(`${name} was unexpectedly accepted`);
	if ((r.stdout || '') !== '') fail(`${name} printed a PASS line on rejection`);
	if (!(r.stderr || '').includes(needle))
		fail(`${name} diagnostic lacks ${JSON.stringify(needle)}: ${JSON.stringify((r.stderr || '').slice(-500))}`);
	console.error(`check-wasm-merge: rejected ${name} (rc=${r.status}) with ${JSON.stringify(needle)}`);
}

if (!fs.existsSync(C6_WASM)) {
	console.error('check-wasm-merge: c6.wasm missing; running build-c6.sh (build phase)');
	const b = spawnSync('bash', [BUILD_C6], { stdio: 'inherit', cwd: REPO_ROOT });
	if (b.status !== 0) fail(`build-c6.sh exited ${b.status ?? 'signal'}`);
}
for (const f of [MERGE_C, LINK_C]) if (!fs.existsSync(f)) fail(`missing ${f}`);
buildTool(MERGE_C, MERGE_WASM, 'wasm-merge');
buildTool(LINK_C, LINK_WASM, 'wasm-ll-link');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-merge-'));
try {
	const { env, log } = makeRestrictedEnv(root);

	/* ---- real guest-produced artifacts ------------------------------- */
	for (const [fixture, irName] of [
		['wasm_core_main.ll', 'core.ll'], ['tick.ll', 'tick.ll']
	]) {
		const src = path.join(FIXTURES, fixture);
		if (!fs.existsSync(src)) fail(`missing IR fixture ${fixture}`);
		const ir = fs.readFileSync(src, 'utf8');
		if (!genuineIR(ir)) fail(`${fixture} is not genuine c6os wasm32 IR`);
		fs.copyFileSync(src, path.join(root, irName));
	}
	const core = guestLink(root, 'core.ll', 'core.wasm', env);
	const tick = guestLink(root, 'tick.ll', 'tick.wasm', env);

	fs.writeFileSync(path.join(root, 'extra.c'), THIRD_SOURCE);
	let r = guestRun(C6_WASM, root,
		[...IR_FLAGS, '/extra.c', '-o', '/extra.ll'], env);
	show('guest c6 --emit-llvm (extra)', r);
	if (r.status !== 0 || r.error) fail(`guest c6 exited ${r.status} for extra.c`);
	if (!genuineIR(fs.readFileSync(path.join(root, 'extra.ll'), 'utf8')))
		fail('guest c6 did not write genuine IR for extra.c');
	const extra = guestLink(root, 'extra.ll', 'extra.wasm', env);

	/* A fourth module whose function-pointer call really is a call_indirect;
	 * placed second at merge time so its table lands at a nonzero base. */
	fs.writeFileSync(path.join(root, 'fp.c'), FOURTH_SOURCE);
	r = guestRun(C6_WASM, root,
		[...IR_FLAGS, '/fp.c', '-o', '/fp.ll'], env);
	show('guest c6 --emit-llvm (fp)', r);
	if (r.status !== 0 || r.error) fail(`guest c6 exited ${r.status} for fp.c`);
	if (!genuineIR(fs.readFileSync(path.join(root, 'fp.ll'), 'utf8')))
		fail('guest c6 did not write genuine IR for fp.c');
	const fp = guestLink(root, 'fp.ll', 'fp.wasm', env);
	if (!codeHasCallIndirect(fp)) fail('fp.wasm has no real call_indirect');
	console.error('check-wasm-merge: fp.wasm really contains call_indirect');

	/* ---- the guest merge itself -------------------------------------- */
	r = guestRun(MERGE_WASM, root, ['/core.wasm', '/fp.wasm', '/tick.wasm',
		'/extra.wasm', '-o', '/merged.wasm'], env);
	show('guest wasm-merge (core+fp+tick+extra)', r);
	if (r.status !== 0 || r.error)
		fail(`guest merger exited ${r.status ?? r.error?.message}`);
	if (r.stdout !== 'PASS: wasm-merge: 4 modules -> merged.wasm\n')
		fail(`guest merger stdout: ${JSON.stringify(r.stdout)}`);
	const merged = fs.readFileSync(path.join(root, 'merged.wasm'));
	hostOracle(merged, 'merged.wasm');
	console.error('check-wasm-merge: merged sections: ' +
		sections(merged).map((s) => s.id).join(','));

	/* ---- imports really resolved across modules ---------------------- */
	const coreImports = WebAssembly.Module.imports(new WebAssembly.Module(core))
		.map((i) => `${i.module}.${i.name}`);
	const mergedImports = WebAssembly.Module.imports(new WebAssembly.Module(merged));
	const mergedImportNames = mergedImports.map((i) => `${i.module}.${i.name}`);
	if (mergedImportNames.includes('env.os_tick_get'))
		fail('cross-module import env.os_tick_get was not resolved');
	const expectedImports = coreImports.filter((n) => n !== 'env.os_tick_get').sort();
	if (JSON.stringify(mergedImportNames.slice().sort()) !== JSON.stringify(expectedImports))
		fail(`merged imports ${mergedImportNames.join(',')} != ${expectedImports.join(',')}`);
	console.error(`check-wasm-merge: merged imports: ${mergedImportNames.join(',') || '(none)'}`);

	/* ---- every exported name from all three modules survives --------- */
	const wanted = new Map();
	for (const [name, bytes] of [['core', core], ['fp', fp], ['tick', tick], ['extra', extra]]) {
		for (const e of WebAssembly.Module.exports(new WebAssembly.Module(bytes))) {
			if (e.name === 'memory' && e.kind === 'memory') continue; /* one shared memory */
			if (wanted.has(e.name) && wanted.get(e.name) !== e.kind)
				fail(`export kind collision for ${e.name} in ${name}`);
			wanted.set(e.name, e.kind);
		}
	}
	const gotExports = new Map(WebAssembly.Module.exports(new WebAssembly.Module(merged))
		.map((e) => [e.name, e.kind]));
	if (gotExports.get('memory') !== 'memory') fail('merged module has no memory export');
	for (const [name, kind] of wanted)
		if (gotExports.get(name) !== kind) fail(`merged module lost export ${name}:${kind}`);
	console.error(`check-wasm-merge: merged exports: ${[...gotExports.keys()].join(',')}`);

	/* ---- data from all modules survived, with real relocation -------- */
	const inSegs = [core, fp, tick, extra].flatMap((b) => dataSegments(b));
	const outSegs = dataSegments(merged);
	if (outSegs.length !== inSegs.length)
		fail(`merged data segment count ${outSegs.length} != ${inSegs.length}`);
	for (const seg of inSegs) {
		if (!outSegs.some((o) => Buffer.compare(Buffer.from(o.bytes), Buffer.from(seg.bytes)) === 0))
			fail(`merged module lost data segment @${seg.addr} (${seg.bytes.length} bytes)`);
	}
	const tickTicks = dataSegments(tick).find((s) => s.bytes.length === 8);
	if (!tickTicks) fail('tick.wasm has no 8-byte tick state segment');
	const relocated = outSegs.find((s) => s.bytes.length === 8 &&
		Buffer.compare(Buffer.from(s.bytes), Buffer.from(tickTicks.bytes)) === 0);
	if (!relocated || relocated.addr === tickTicks.addr)
		fail('tick data was not relocated into a disjoint region');
	const corePool = dataSegments(core).find((s) =>
		Buffer.from(s.bytes).subarray(0, 21).toString() === 'c6os wasm core: hello');
	if (!corePool || !outSegs.some((s) => s.addr === corePool.addr &&
		Buffer.compare(Buffer.from(s.bytes), Buffer.from(corePool.bytes)) === 0))
		fail('core data was not preserved at its original address');
	console.error(`check-wasm-merge: data: ${inSegs.length} segments, tick ` +
		`0x${tickTicks.addr.toString(16)} -> 0x${relocated.addr.toString(16)}, ` +
		`core pool @0x${corePool.addr.toString(16)}`);

	/* ---- host oracle: both modules' behaviour in one instance -------- */
	/* Module.imports() has no signature field, so the i64-returning syscall
	 * stub is named explicitly (a number there would be a TypeError). */
	const stubs = { wasm_syscall: () => 0n, wasm_task_create: () => 0,
		c6_wasm_exit: () => {} };
	for (const imp of mergedImports)
		if (!(imp.name in stubs)) stubs[imp.name] = () => 0;
	const inst = new WebAssembly.Instance(new WebAssembly.Module(merged), { env: stubs });
	const hz = inst.exports.os_tick_hz();
	console.error(`check-wasm-merge: os_tick_hz() -> ${hz}`);
	if (hz !== 100) fail(`os_tick_hz() returned ${hz}, expected 100`);
	inst.exports.os_tick_advance(3);
	const after = inst.exports.os_tick_get();
	console.error(`check-wasm-merge: os_tick_get() after advance(3) -> ${after}`);
	if (after !== 3n) fail(`relocated tick state returned ${after}, expected 3n`);
	inst.exports.c6os_app_init(); /* core calling the resolved tick import */
	const add = inst.exports.extra_add(20, 22);
	const mainRet = inst.exports.main();
	console.error(`check-wasm-merge: extra_add(20,22)=${add}, main()=${mainRet}`);
	if (add !== 42 || mainRet !== 42) fail('third module did not survive the merge');

	/* ---- function pointer relocated at its materialisation point ----- */
	const fpMeta = fptrMeta(fp);
	if (!fpMeta) fail('fp.wasm has no c6.fptr relocation metadata (legacy module)');
	if (fpMeta.entries.length === 0)
		fail('fp.wasm c6.fptr records no function pointer');
	console.error(`check-wasm-merge: fp.wasm c6.fptr: ${fpMeta.entries
		.map((e) => `@${e.off}->slot ${e.slot}`).join(', ')}`);
	/* Modules without function pointers must still carry the (empty) marker,
	 * otherwise the merger has to fall back to guessing. */
	for (const [name, bytes] of [['core', core], ['tick', tick], ['extra', extra]]) {
		if (!fptrMeta(bytes)) fail(`${name}.wasm has no c6.fptr marker`);
	}
	const fpBase = tableMin(core); /* fp is the second module in merge order */
	if (!fpBase) fail('test setup: fp.wasm table base is zero');
	for (const rel of fpMeta.entries) {
		const want = rel.slot + fpBase;
		/* i64.const <slot+base>; local.set (the linker always stores the
		 * materialised pointer into its SSA local). */
		const site = Buffer.from([0x42, ...sleb(want), 0x21]);
		if (!merged.includes(site))
			fail(`merged code lacks relocated i64.const ${want} ` +
				`(fp slot ${rel.slot} + table base ${fpBase})`);
	}
	/* Exactly one base add: at the materialisation point, never at the call. */
	if (merged.includes(Buffer.from([0x41, ...sleb(fpBase), 0x6a, 0x11])))
		fail('merged code still adds the module table base before call_indirect');
	if (!r.stderr.includes('c6.fptr'))
		fail('guest merger never reported c6.fptr relocation: ' +
			JSON.stringify(r.stderr.slice(-300)));
	if (sections(merged).some((s) => s.id === 0))
		fail('merged module kept a custom section');
	console.error(`check-wasm-merge: fp slot ${fpMeta.entries[0].slot} + table base ` +
		`${fpBase} inlined by the merger, no call-site add`);
	const viaFp = inst.exports.fp_call_through(20, 22);
	console.error(`check-wasm-merge: fp_call_through(20,22)=${viaFp}`);
	if (viaFp !== 42) fail(`function-pointer call returned ${viaFp}, expected 42`);

	/* ---- malformed inputs get named guest diagnostics ---------------- */
	const badMagic = Buffer.from(core);
	badMagic[0] = 0xff;
	hostOracle(badMagic, 'bad-magic.wasm (expect invalid)', false);
	fs.writeFileSync(path.join(root, 'bad-magic.wasm'), badMagic);

	const unsupported = Buffer.concat([core, Buffer.from([0x0d, 0x00])]);
	hostOracle(unsupported, 'unsupported-section.wasm (expect invalid)', false);
	fs.writeFileSync(path.join(root, 'unsupported-section.wasm'), unsupported);

	const fnSec = sections(core).find((s) => s.id === 3);
	if (!fnSec) fail('core.wasm has no function section');
	const orig = Array.from(core.subarray(fnSec.payload, fnSec.end));
	fs.writeFileSync(path.join(root, 'count-mismatch.wasm'),
		patchSection(core, 3, Buffer.from([orig[0] + 1, ...orig.slice(1), 0])));
	/* truncate a LEB inside an otherwise complete core.wasm type section */
	fs.writeFileSync(path.join(root, 'truncated-leb.wasm'),
		patchSection(core, 1, Buffer.from([0x01, 0x60, 0x80])));

	expectRejected(root, 'bad magic', ['/bad-magic.wasm', '/tick.wasm', '-o', '/x.wasm'],
		'bad magic', env);
	expectRejected(root, 'unsupported section',
		['/unsupported-section.wasm', '/tick.wasm', '-o', '/x.wasm'],
		'unsupported section ID 13', env);
	expectRejected(root, 'function/code count mismatch',
		['/count-mismatch.wasm', '/tick.wasm', '-o', '/x.wasm'],
		'function/code count mismatch', env);
	expectRejected(root, 'truncated LEB',
		['/truncated-leb.wasm', '/tick.wasm', '-o', '/x.wasm'],
		'truncated section', env);
	expectRejected(root, 'export name collision',
		['/core.wasm', '/core.wasm', '-o', '/x.wasm'],
		'export name collision', env);

	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	console.error(`check-wasm-merge: native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail(`native tool was invoked on acceptance path: ${native.trim()}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: guest wasm module merger');
