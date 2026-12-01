#!/usr/bin/env node
/*
 * Acceptance: compile a minimal C program **inside** wasm-linux with the
 * wasm32 `c6.wasm` compiler, hostExec disabled (V4 semantics).
 *
 * What this proves (all work happens in WebAssembly, with the real c6
 * front-end and x86_64 code generator):
 *   1. `c6 -c /minimal.c -o /minimal.o` writes a genuine x86-64 ELF64
 *      relocatable object (magic + ELF header fields + symbol table name).
 *   2. `c6 -c -I/include /headers.c -o /headers.o` really preprocesses
 *      <stdio.h> from a guest VFS include tree (no host filesystem).
 *   3. `c6 -ar cr /libminimal.a /minimal.o` writes a genuine `!<arch>\n`
 *      archive with the expected member name (no process spawn).
 *   4. The same commands without -o derive foo.o from foo.c (default
 *      output naming) and do not clobber the input.
 *
 * The host runner is imported directly with `hostExec` left at its default
 * (null => disabled): there is no `--host-exec` bridge, and the guest VFS
 * is the only filesystem the compiler sees.  No c6 output is faked or
 * precomputed; every artifact is written by the guest compiler itself.
 *
 * Honest boundary: `c6 program.c -o program` still fails in-guest.  The
 * real ELF link wants crt1.o/crti.o/libc.a/libgcc.a and then calls the
 * backend's `relocate()`, which is the LLVM-IR linker stub (the wasm build
 * links llvm-link.o so the fork stub is exercised); it cannot emit
 * machine-code relocations.  The `--target=` path calls fork/exec of clang
 * and there is no wasm clang/LLD in the guest.  Preprocessing, -c object
 * compilation and -ar are fork-free and fully functional.
 *
 * Success ends with exactly: PASS: wasm-c6 compiles C inside wasm-linux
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
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const SYSROOT = path.join(
	path.resolve(process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')),
	'sysroot'
);

function fail(msg) {
	console.error(`FAIL: wasm-c6 compiles C inside wasm-linux: ${msg}`);
	process.exit(1);
}

function guestRun(root, args) {
	// runWasm() uses `options.hostExec ?? null` -> no host process bridge.
	return spawnSync(process.execPath, ['--input-type=module', '-e', `
import { runWasm } from ${JSON.stringify(HOST_JS)};
import path from 'node:path';
const code = runWasm(${JSON.stringify(C6_WASM)}, {
  root: ${JSON.stringify(root)},
  cwd: '/',
  argv: [path.basename(${JSON.stringify(C6_WASM)}), ...${JSON.stringify(args)}],
  verbose: true,
});
process.exit(code);
`], { cwd: REPO_ROOT, encoding: 'utf8' });
}

function show(label, r) {
	console.error(
		`check-c6-compile: ${label} -> rc=${r.status ?? 'signal'}\n` +
			`  stdout=${JSON.stringify(r.stdout || '')}\n` +
			`  stderr=${JSON.stringify((r.stderr || '').split('\n').filter(Boolean).slice(-6).join('\n'))}`
	);
}

function assertElf64Reloc(file, symbol) {
	const b = fs.readFileSync(file);
	if (b.length < 64) fail(`${path.basename(file)} too short (${b.length} bytes)`);
	const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
	if (!b.subarray(0, 8).equals(magic)) {
		fail(`${path.basename(file)} is not a little-endian ELF64 object (${b.subarray(0, 8).toString('hex')})`);
	}
	if (b.readUInt16LE(16) !== 1) fail(`${path.basename(file)} is not ET_REL`);
	if (b.readUInt16LE(18) !== 62) fail(`${path.basename(file)} is not EM_X86_64`);
	if (!b.includes(Buffer.from(symbol))) fail(`${path.basename(file)} lacks symbol '${symbol}'`);
	console.error(`check-c6-compile: ${path.basename(file)}: ${b.length} bytes, ` +
		`ELF64 ET_REL x86-64, contains '${symbol}'`);
}

if (!fs.existsSync(C6_WASM)) {
	fail(`missing ${C6_WASM}; run bash tools/wasm-c6-compat/build-c6.sh first`);
}
if (!fs.existsSync(path.join(SYSROOT, 'include/stdio.h'))) {
	fail(`missing guest include tree at ${SYSROOT}`);
}
const mod = new WebAssembly.Module(fs.readFileSync(C6_WASM));
const imports = WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`);
console.error(`check-c6-compile: c6.wasm imports: ${imports.join(', ')}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-c6-compile-'));
try {
	/* ---- 1. real object compilation, no fork, no host exec -------------- */
	fs.writeFileSync(path.join(root, 'minimal.c'),
		'int add(int a, int b) { return a + b; }\n');
	let r = guestRun(root, ['-c', '/minimal.c', '-o', '/minimal.o']);
	show('c6 -c /minimal.c -o /minimal.o', r);
	if (r.status !== 0 || r.error) fail(`-c exited ${r.status ?? r.error?.message}`);
	assertElf64Reloc(path.join(root, 'minimal.o'), 'add');

	/* ---- 2. real preprocessing of a system header in the guest ---------- */
	fs.cpSync(path.join(SYSROOT, 'include'), path.join(root, 'include'), {
		recursive: true,
	});
	fs.writeFileSync(path.join(root, 'headers.c'),
		'#include <stdio.h>\nint probe(void) { return sizeof(int); }\n');
	r = guestRun(root, ['-c', '-I/include', '/headers.c', '-o', '/headers.o']);
	show('c6 -c -I/include /headers.c -o /headers.o', r);
	if (r.status !== 0 || r.error) fail(`header compile exited ${r.status ?? r.error?.message}`);
	assertElf64Reloc(path.join(root, 'headers.o'), 'probe');

	/* ---- 3. real archive creation through the c6 -ar tool ---------------- */
	r = guestRun(root, ['-ar', 'cr', '/libminimal.a', '/minimal.o']);
	show('c6 -ar cr /libminimal.a /minimal.o', r);
	if (r.status !== 0 || r.error) fail(`-ar exited ${r.status ?? r.error?.message}`);
	const ar = fs.readFileSync(path.join(root, 'libminimal.a'));
	if (!ar.subarray(0, 8).equals(Buffer.from('!<arch>\n'))) {
		fail('libminimal.a is not an ar archive');
	}
	if (!ar.includes(Buffer.from('minimal.o'))) fail('libminimal.a lacks minimal.o member');
	console.error(`check-c6-compile: libminimal.a: ${ar.length} bytes, ar magic + minimal.o`);

	/* ---- 4. default -c output naming, no -o ------------------------------ */
	fs.writeFileSync(path.join(root, 'plain.c'), 'int plain(void) { return 1; }\n');
	r = guestRun(root, ['-c', '/plain.c']);
	show('c6 -c /plain.c (default output)', r);
	if (r.status !== 0 || r.error) fail(`default -c exited ${r.status ?? r.error?.message}`);
	assertElf64Reloc(path.join(root, 'plain.o'), 'plain');
	if (fs.readFileSync(path.join(root, 'plain.c'), 'utf8').indexOf('int plain') < 0) {
		fail('the source file was clobbered');
	}

	/* ---- 5. print the exact final-link boundary (no fake pass) ----------- */
	r = guestRun(root, ['/minimal.c', '-o', '/minimal']);
	show('c6 /minimal.c -o /minimal (boundary, expected failure)', r);
	if (r.status === 0) fail('final link unexpectedly succeeded without a guest backend');
	const linkErr = r.stderr || '';
	if (!/unresolved reference|could not run|not found/.test(linkErr)) {
		fail(`unexpected final-link failure text: ${JSON.stringify(linkErr.slice(-200))}`);
	}
	console.error('check-c6-compile: final link NOT claimed: no guest clang/LLD backend');
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: wasm-c6 compiles C inside wasm-linux');
