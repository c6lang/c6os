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
	['gep-multi-index', /^%[\w.$@]+ = getelementptr[^,\n]+(?:,[ \t]*[^,\n]+){3,}/m],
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
	/* Inline constant GEP operands are a supported IR form in c6 fixtures:
	 * report their exact count separately from rejected constructs. */
	const inlineGep = (ir.match(/getelementptr inbounds \(/g) || []).length;
	console.error(`check-c6os-ir: inline constant GEP operands folded: ${inlineGep}`);
	return counts;
}

/* --------------------------------------------------------------------- */
/* IR-derived oracles for modules whose exports are real c6os functions.  */
/* These evaluate the textual IR independently of the guest translator:   */
/* no expected value is hard-coded, everything comes from the fixture.    */
/* --------------------------------------------------------------------- */

function irFunction(ir, name) {
	const chunk = ir.split(/^define /m).slice(1)
		.find((s) => new RegExp(`@${name}\\s*\\(`).test(s.slice(0, 160)));
	if (!chunk) fail(`no IR define for @${name}`);
	const ls = chunk.split('\n');
	const header = ls.shift();
	const open = header.indexOf('('), close = header.lastIndexOf(')');
	if (open < 0 || close < open) fail(`malformed IR define for @${name}`);
	const params = [];
	for (const p of header.slice(open + 1, close).split(',')) {
		const t = p.trim();
		if (!t || t === '...') continue;
		const m = /^(i8|i16|i32|i64|ptr)\s+(%[\w.$@]+)$/.exec(t);
		if (!m) fail(`cannot parse IR parameter '${t}' of @${name}`);
		params.push({ type: m[1], name: m[2] });
	}
	const lines = [];
	for (const l of ls) { if (l.trim() === '}') break; lines.push(l.trim()); }
	return { lines, params };
}

function irGlobals(ir) {
	const out = new Map();
	let addr = 0x8000;
	for (const l of ir.split('\n')) {
		const m = /^@([\w.$]+) = [^=]*\bglobal \[(\d+) x i8\] (.*)$/.exec(l);
		if (!m) continue;
		const n = Number(m[2]);
		const bytes = new Uint8Array(n);
		const init = m[3].replace(/, align \d+$/, '');
		if (init.startsWith('c"')) bytes.set(decodeCString(init));
		else if (init !== 'zeroinitializer') fail(`cannot read IR global @${m[1]}`);
		out.set(m[1], { addr, bytes });
		addr = (addr + n + 15) & ~15;
	}
	if (!out.size) fail('no IR globals to derive oracle from');
	return out;
}

const IR_BITS = { i1: 1, i8: 8, i16: 16, i32: 32, i64: 64, ptr: 32 };
const asU = (v, bits) => BigInt.asUintN(bits, v);
const asS = (v, bits) => BigInt.asIntN(bits, v);

/* Evaluate a straight-line-ish IR function with the same memory layout the
 * guest linker uses.  Imported calls are supplied by `stubs`; internal
 * function calls are evaluated recursively from the IR. */
function evalIR(ir, name, args, stubs, globals, depth = 0, extraMem = null, sharedMem = null) {
	if (depth > 8) fail('oracle call depth exceeded');
	const { lines, params } = irFunction(ir, name);
	const mem = sharedMem || new Uint8Array(65536);
	if (!sharedMem) {
		for (const g of globals.values()) mem.set(g.bytes, g.addr);
		for (const [addr, bytes] of extraMem || []) mem.set(bytes, addr);
	}
	const regs = new Map(), ptrs = new Map();
	/* A callee must not reuse the caller's stack addresses: every nesting level
	 * gets its own 3072-byte slot.  The largest evaluated frame is 752 bytes and
	 * depth is capped at 8, so the deepest slot ends below the 0x8000 base of the
	 * IR globals (1024 + 8*3072 + 752 < 0x8000).  A single fixed 1024 base made
	 * callee prologues/memsets overwrite live caller slots (fd_alloc_desc's
	 * descriptor table was clobbered by its callee and wrongly expected 127). */
	let next = 1024 + depth * 3072;
	for (let i = 0; i < params.length; i++) {
		const p = params[i], v = args[i];
		if (v === undefined) fail(`missing oracle argument ${i} of @${name}`);
		if (p.type === 'ptr') ptrs.set(p.name, Number(v));
		else regs.set(p.name, BigInt(v));
	}
	const read = (addr, n, signed) => {
		let v = 0n;
		for (let i = 0; i < n; i++) v |= BigInt(mem[addr + i]) << BigInt(8 * i);
		return signed ? asS(v, n * 8) : v;
	};
	const write = (addr, n, v) => {
		/* Extract each byte in BigInt space: converting a full 64-bit value to a
		 * JS Number first loses precision above 2^53, which turned `store i64 -9`
		 * into 00 00 FF FF FF FF FF FF instead of F7 FF ... FF. */
		const u = asU(v, n * 8);
		for (let i = 0; i < n; i++) mem[addr + i] = Number((u >> BigInt(8 * i)) & 0xffn);
	};
	const val = (tok) => {
		if (tok === 'true') return 1n;
		if (tok === 'false' || tok === 'null' || tok === 'zeroinitializer') return 0n;
		if (tok[0] === '%') {
			if (regs.has(tok)) return regs.get(tok);
			if (ptrs.has(tok)) return BigInt(ptrs.get(tok));
			fail(`oracle: undefined value ${tok} in @${name}`);
		}
		if (tok[0] === '@') {
			const g = globals.get(tok.slice(1));
			if (g) return BigInt(g.addr);
			fail(`oracle: undefined global ${tok} in @${name}`);
		}
		if (/^-?\d+$/.test(tok)) return BigInt(tok);
		fail(`oracle: unsupported operand '${tok}' in @${name}`);
	};
	const ptr = (tok) => {
		const ge = /getelementptr inbounds \(i8, ptr @([\w.$]+), i64 (-?\d+)\)/.exec(tok);
		if (ge) {
			const g = globals.get(ge[1]);
			if (!g) fail(`oracle: undefined global @${ge[1]}`);
			return g.addr + Number(ge[2]);
		}
		if (tok[0] === '%') {
			if (ptrs.has(tok)) return ptrs.get(tok);
			if (regs.has(tok)) return Number(regs.get(tok));
		}
		if (tok[0] === '@') return globals.get(tok.slice(1)).addr;
		fail(`oracle: unsupported pointer '${tok}' in @${name}`);
	};
	const labels = new Map();
	lines.forEach((l, i) => { if (/^[\w.$]+:$/.test(l)) labels.set(l.slice(0, -1), i); });
	let pc = 0, steps = 0;
	while (pc < lines.length) {
		if (++steps > 200000) fail(`oracle: step limit in @${name}`);
		const l = lines[pc++];
		if (!l || /^[\w.$]+:$/.test(l)) continue;
		let m;
		if ((m = /^%([\w.$@]+) = (.+)$/.exec(l))) {
			const dst = `%${m[1]}`, rest = m[2];
			if ((m = /^alloca \[(\d+) x i8\]/.exec(rest)) ||
			    (m = /^alloca i8, i64 (\d+)/.exec(rest))) {
				const addr = (next + 15) & ~15;
				ptrs.set(dst, addr);
				next = addr + Number(m[1]);
				continue;
			}
			if ((m = /^getelementptr i8, ptr (\S+), i64 (-?\d+)$/.exec(rest))) {
				ptrs.set(dst, ptr(m[1]) + Number(m[2]));
				continue;
			}
			if ((m = /^load (i8|i16|i32|i64|ptr), ptr (.+)$/.exec(rest))) {
				const bits = IR_BITS[m[1]];
				regs.set(dst, read(ptr(m[2].replace(/, align \d+$/, '')), bits / 8, false));
				continue;
			}
			if ((m = /^(trunc|zext|sext|inttoptr|ptrtoint) (.+) to (i8|i16|i32|i64|ptr)$/.exec(rest))) {
				const op = m[1], src = m[2], bits = IR_BITS[m[3]];
				let v;
				if (op === 'ptrtoint') v = BigInt(ptr(src));
				else v = val(src.split(/\s+/).pop());
				if (op === 'sext') v = asS(v, 32);
				if (op === 'inttoptr') ptrs.set(dst, Number(asU(v, 32)));
				else regs.set(dst, asU(v, bits));
				continue;
			}
			if ((m = /^(add|sub|mul|sdiv|udiv|srem|urem|and|or|xor|shl|lshr|ashr) (i1|i8|i16|i32|i64) (\S+), (\S+)$/.exec(rest))) {
				const op = m[1], bits = IR_BITS[m[2]];
				const a = val(m[3]), b = val(m[4]);
				const sa = asS(a, bits), sb = asS(b, bits);
				let v;
				if (op === 'add') v = a + b;
				else if (op === 'sub') v = a - b;
				else if (op === 'mul') v = a * b;
				else if (op === 'sdiv') v = sa / sb;
				else if (op === 'udiv') v = asU(a, bits) / asU(b, bits);
				else if (op === 'srem') v = sa % sb;
				else if (op === 'urem') v = asU(a, bits) % asU(b, bits);
				else if (op === 'and') v = a & b;
				else if (op === 'or') v = a | b;
				else if (op === 'xor') v = a ^ b;
				else if (op === 'shl') v = a << BigInt(Number(b) % bits);
				else if (op === 'lshr') v = asU(a, bits) >> BigInt(Number(b) % bits);
				else v = sa >> BigInt(Number(b) % bits);
				regs.set(dst, asU(v, bits));
				continue;
			}
			if ((m = /^icmp (eq|ne|slt|ult|sgt|ugt|sle|ule|sge|uge) (i8|i16|i32|i64) (\S+), (\S+)$/.exec(rest))) {
				const bits = IR_BITS[m[2]], a = val(m[3]), b = val(m[4]);
				const sa = asS(a, bits), sb = asS(b, bits), ua = asU(a, bits), ub = asU(b, bits);
				const c = m[1];
				const r = c === 'eq' ? a === b : c === 'ne' ? a !== b :
					c === 'slt' ? sa < sb : c === 'ult' ? ua < ub :
					c === 'sgt' ? sa > sb : c === 'ugt' ? ua > ub :
					c === 'sle' ? sa <= sb : c === 'ule' ? ua <= ub :
					c === 'sge' ? sa >= sb : ua >= ub;
				regs.set(dst, r ? 1n : 0n);
				continue;
			}
			if ((m = /^call\s+\S+\s+(?:.*?\s+)?@([\w.$]+)\(([^)]*)\)/.exec(rest))) {
				const callArgs = m[2].split(',').filter(Boolean).map((a) => val(a.trim().split(/\s+/).pop()));
				if (stubs[m[1]]) regs.set(dst, BigInt(stubs[m[1]](callArgs) ?? 0));
				else if (irFunctionOrNull(ir, m[1]))
					regs.set(dst, BigInt(evalIR(ir, m[1], callArgs, stubs, globals, depth + 1, null, mem) ?? 0));
				else fail(`oracle: undefined call @${m[1]} in @${name}`);
				continue;
			}
			fail(`oracle: unsupported assignment '${l}' in @${name}`);
		}
		if ((m = /^store (.+?), ptr (.+?), align \d+$/.exec(l))) {
			const vt = m[1].trim(), p = ptr(m[2].trim());
			let vm = /^<(\d+) x (i8|i16|i32|i64)> zeroinitializer$/.exec(vt);
			if (vm) {
				write(p, Number(vm[1]) * IR_BITS[vm[2]] / 8, 0n);
				continue;
			}
			const parts = vt.split(/\s+/);
			const bits = IR_BITS[parts[0]];
			if (!bits) fail(`oracle: unsupported store type '${vt}' in @${name}`);
			write(p, bits / 8, val(parts[1] || parts[0]));
			continue;
		}
		if ((m = /^br i1 (\S+), label %(\S+), label %(\S+)$/.exec(l))) {
			pc = labels.get(val(m[1]) ? m[2] : m[3]);
			if (pc === undefined) fail(`oracle: bad branch label in @${name}`);
			continue;
		}
		if ((m = /^br label %(\S+)$/.exec(l))) {
			pc = labels.get(m[1]);
			if (pc === undefined) fail(`oracle: bad branch label in @${name}`);
			continue;
		}
		if ((m = /^ret (.+)$/.exec(l))) {
			const parts = m[1].trim().split(/\s+/);
			return parts[0] === 'void' ? undefined : val(parts[parts.length - 1]);
		}
		if ((m = /^call\s+\S+\s+(?:.*?\s+)?@([\w.$]+)\(([^)]*)\)/.exec(l))) {
			const callArgs = m[2].split(',').filter(Boolean).map((a) => val(a.trim().split(/\s+/).pop()));
			if (stubs[m[1]]) stubs[m[1]](callArgs);
			else if (irFunctionOrNull(ir, m[1]))
				evalIR(ir, m[1], callArgs, stubs, globals, depth + 1, null, mem);
			else fail(`oracle: undefined call @${m[1]} in @${name}`);
			continue;
		}
		fail(`oracle: unsupported IR line '${l}' in @${name}`);
	}
	fail(`oracle: @${name} fell off the end`);
}

function irFunctionOrNull(ir, name) {
	return ir.split(/^define /m).slice(1)
		.some((s) => new RegExp(`@${name}\\s*\\(`).test(s.slice(0, 160)));
}

/* Compare wasm results against the IR evaluator; i32 results are JS numbers,
 * i64 results are BigInts. */
function oracleCheck(label, got, expected) {
	/* wasm exports return i32 as a signed Number and i64 as a signed BigInt,
	 * while this oracle carries raw bit patterns as unsigned BigInts.  Compare
	 * in the same signed width, otherwise negative results never match (e.g.
	 * fd_close_desc returning -9). */
	let same;
	if (expected === undefined || got === undefined) same = expected === got;
	else if (typeof got === 'bigint')
		same = BigInt.asIntN(64, BigInt(got)) === BigInt.asIntN(64, BigInt(expected));
	else
		same = BigInt.asIntN(32, BigInt(got)) === BigInt.asIntN(32, BigInt(expected));
	console.error(`check-c6os-ir: ${label}: got=${String(got)} ` +
		`IR-oracle=${String(expected)} match=${same}`);
	if (!same) fail(`${label} differs from the IR-derived oracle`);
}

function irConst(ir, name, re) {
	let last = null;
	for (const l of irFunction(ir, name).lines) {
		const m = re.exec(l);
		if (m) last = m[1];
	}
	if (last === null) fail(`cannot derive constant from IR @${name} with ${re}`);
	return BigInt(last);
}

function i32At(bytes, addr) {
	let v = 0;
	for (let i = 0; i < 4; i++) v |= bytes[addr + i] << (8 * i);
	return v | 0;
}

function putI32(bytes, addr, v) {
	for (let i = 0; i < 4; i++) bytes[addr + i] = Number(BigInt.asUintN(32, BigInt(v)) >> BigInt(8 * i)) & 0xff;
}

function validatePort(inst, ir) {
	const g = irGlobals(ir);
	for (const name of ['port_core_id', 'port_virtual_tick', 'port_irq_save', 'port_in_isr'])
		oracleCheck(name, inst.exports[name](), evalIR(ir, name, [], {}, g));
	/* Stub inputs come from constants in the IR itself; expectations are
	 * evaluated from the IR, not from knowledge of the C source. */
	const tick = irConst(ir, 'port_cycles', /store i64 (\d+), ptr %reg1/);
	const nanos = irConst(ir, 'port_wallclock_sec', /store i64 (\d+), ptr %reg1/);
	oracleCheck('port_cycles', inst.exports.port_cycles(),
		evalIR(ir, 'port_cycles', [], { os_tick_get: () => tick }, g));
	oracleCheck('port_wallclock_sec', inst.exports.port_wallclock_sec(),
		evalIR(ir, 'port_wallclock_sec', [], { c6_wasm_now: () => nanos * 3n }, g));
	/* CAS exercises conditional branches and a memory write; its pointer is
	 * an IR-derived global address, and the expected result is the IR eval. */
	const pool = g.get('__llvm_d7');
	if (!pool) fail('port fixture has no __llvm_d7 string pool');
	const addr = pool.addr + 8;
	const expect = BigInt(i32At(pool.bytes, 8));
	const want = BigInt(i32At(pool.bytes, 16) || 1);
	oracleCheck('port_atomic_cas', inst.exports.port_atomic_cas(addr, Number(expect), Number(want)),
		evalIR(ir, 'port_atomic_cas', [BigInt(addr), expect, want], {}, g));
	const after = i32At(new Uint8Array(inst.exports.memory.buffer), addr);
	console.error(`check-c6os-ir: port_atomic_cas memory @0x${addr.toString(16)} -> ` +
		`${after}, IR-oracle=${expect === BigInt(i32At(pool.bytes, 8)) ? want : expect}`);
	if (BigInt(after) !== (expect === BigInt(i32At(pool.bytes, 8)) ? want : expect))
		fail('port_atomic_cas memory differs from the IR-derived oracle');
}

function validateSched(inst, ir, calls, stubs) {
	const g = irGlobals(ir);
	for (const name of ['wasm_task_self', 'c6os_yield_count', 'wasm_task_count',
		'c6os_module_count'])
		oracleCheck(name, inst.exports[name](), evalIR(ir, name, [], {}, g));
	/* Imported calls: expected names/arguments come from the IR body. */
	const initCalls = irFunction(ir, 'c6os_init').lines
		.map((l) => /^call void @([\w.$]+)\(\)$/.exec(l)).filter(Boolean).map((m) => m[1]);
	const before = new Map([...calls].map(([n, a]) => [n, a.length]));
	inst.exports.c6os_init();
	const delta = new Map([...calls]
		.filter(([n, a]) => a.length > (before.get(n) || 0))
		.map(([n, a]) => [n, a.slice(before.get(n) || 0)]));
	console.error(`check-c6os-ir: c6os_init imports: ${JSON.stringify([...delta])}`);
	if (initCalls.some((n) => !delta.has(n))) fail('c6os_init import calls differ from IR');
	const advance = irConst(ir, 'c6os_tick', /= trunc i64 (\d+) to i32/);
	const beforeTick = (calls.get('os_tick_advance') || []).length;
	inst.exports.c6os_tick();
	const tickCalls = calls.get('os_tick_advance') || [];
	const advanced = BigInt(tickCalls[beforeTick]?.[0] ?? -1);
	console.error(`check-c6os-ir: c6os_tick -> os_tick_advance(${advanced}), IR-oracle=${advance}`);
	if (advanced !== advance) fail('c6os_tick argument differs from IR');
	const tick = BigInt(i32At(g.get('__llvm_d2').bytes, 8) || 1);
	stubs.os_tick_get = () => tick;
	oracleCheck('c6os_tick_count', inst.exports.c6os_tick_count(),
		evalIR(ir, 'c6os_tick_count', [], { os_tick_get: () => tick }, g));
	const limit = irConst(ir, 'mem_range_ok', /store i64 (\d+), ptr %reg1/);
	for (const [ptr, len] of [[0, 0], [0, Number(limit)], [Number(limit), 1]]) {
		const label = `mem_range_ok(${ptr},${len})`;
		oracleCheck(label, inst.exports.mem_range_ok(ptr, len),
			evalIR(ir, 'mem_range_ok', [BigInt(ptr), BigInt(len)], {}, g));
	}
}

function validateSyscall(inst, ir) {
	const g = irGlobals(ir);
	oracleCheck('wasm_syscall_exit_code', inst.exports.wasm_syscall_exit_code(),
		evalIR(ir, 'wasm_syscall_exit_code', [], {}, g));
	const limit = irConst(ir, 'range_ok', /store i64 (\d+), ptr %reg1/);
	for (const [ptr, len] of [[0, 0], [0, Number(limit)], [Number(limit) - 1, 2],
		[0x1000, 4], [Number(limit) - 4, 8]]) {
		const label = `range_ok(${ptr},${len})`;
		oracleCheck(label, inst.exports.range_ok(ptr, len),
			evalIR(ir, 'range_ok', [BigInt(ptr), BigInt(len)], {}, g));
	}
	/* cstr_len walks a C string: plant IR-derived bytes in both memories. */
	const pool = g.get('__llvm_d7');
	if (!pool) fail('syscall fixture has no __llvm_d7 string pool');
	const addr = 0x2000;
	new Uint8Array(inst.exports.memory.buffer).set(pool.bytes, addr);
	const max = pool.bytes.length;
	oracleCheck(`cstr_len(0x${addr.toString(16)},${max})`,
		inst.exports.cstr_len(addr, max),
		evalIR(ir, 'cstr_len', [BigInt(addr), BigInt(max)], {}, g, 0, [[addr, pool.bytes]]));
	for (const [name, args] of [['fd_alloc_desc', []], ['obj_alloc', [1, 64]],
		['fd_obj', [3]], ['obj_kind', [3]], ['fd_close_desc', [3]]]) {
		/* Each call sees the wasm memory state left by the previous ones. */
		const snapshot = new Uint8Array(inst.exports.memory.buffer).slice();
		const got = inst.exports[name](...args);
		oracleCheck(name, got,
			evalIR(ir, name, args.map(BigInt), {}, g, 0, [[0, snapshot]]));
	}
}

function validateArtifact(file, ir, mode, tuneStubs) {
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
	const stubs = {}, calls = new Map();
	for (const [name, ret] of decls)
		stubs[name] = (...args) => {
			calls.set(name, [...(calls.get(name) || []), args]);
			return ret === 'i64' ? 0n : 0;
		};
	if (tuneStubs) tuneStubs(stubs, ir);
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
	if (mode === 'port') { validatePort(inst, ir); return; }
	if (mode === 'sched') { validateSched(inst, ir, calls, stubs); return; }
	if (mode === 'syscall') { validateSyscall(inst, ir); return; }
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
		{ name: 'port_wasm.ll', src: 'port/wasm/port_wasm.c6', mode: 'port' },
		{ name: 'c6os_wasm.ll', src: 'port/wasm/c6os_wasm.c6', mode: 'sched' },
		{ name: 'wasm_syscall.ll', src: 'abi/wasm-linux/wasm_syscall.c6', mode: 'syscall' },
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
		validateArtifact(path.join(root, `${c.mode}.wasm`), ir, c.mode,
			c.mode === 'port' ? (stubs) => {
				const tick = irConst(ir, 'port_cycles', /store i64 (\d+), ptr %reg1/);
				const nanos = irConst(ir, 'port_wallclock_sec', /store i64 (\d+), ptr %reg1/);
				stubs.os_tick_get = () => tick;
				stubs.c6_wasm_now = () => nanos * 3n;
			} : c.mode === 'sched' ? (stubs, modIR) => {
				const g = irGlobals(modIR);
				const tick = BigInt(i32At(g.get('__llvm_d2').bytes, 8) || 1);
				stubs.os_tick_get = () => tick;
			} : null);
	}
	const native = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
	console.error(`check-c6os-ir: native tool spawn log: ${JSON.stringify(native)}`);
	if (native.trim()) fail(`native tool was invoked on acceptance path: ${native.trim()}`);
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: real c6os LLVM IR translated inside wasm-linux');
