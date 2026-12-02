#!/usr/bin/env node
/*
 * M0 acceptance for c6os-linux-abi (docs/c6os-linux-abi.md).
 *
 *   1. make sure build/wasm-linux/sysroot exists (run build-musl.sh if not);
 *   2. compile tools/c6os-linux-abi/probe.c native for x86_64 Linux;
 *   3. compile the same probe.c for wasm32 against the musl sysroot, using
 *      the same -nostdlib / explicit crt1.o + libc.a link as check-hello.mjs;
 *   4. assert the wasm module imports only linux.syscall and
 *      linux.get_thread_area (and does import linux.syscall), and that one of
 *      those imports really has the canonical c6os-linux-abi signature
 *      `(i64×7)->i64` (musl's libc still carries the legacy `(i32×7)->i32`
 *      import under the same name, so a name-only check cannot tell them
 *      apart; tools/wasm-linux/linux-host.mjs keys its canonical adapter on
 *      exactly that shape);
 *   5. run both and require the same canonical probe lines, a final
 *      PROBE-OK, and exit status 0.
 *
 * All build artifacts live under build/c6os-linux-abi/ (override with
 * C6OS_LINUX_ABI_BUILD_DIR).  Prints exactly
 * `PASS: c6os-linux-abi probe` as the last stdout line on success.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.C6OS_LINUX_ABI_BUILD_DIR || path.join(REPO_ROOT, 'build/c6os-linux-abi')
);
const WASM_LINUX_BUILD = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const SYSROOT = path.join(WASM_LINUX_BUILD, 'sysroot');
const INCLUDE_DIR = path.join(REPO_ROOT, 'include');
const PROBE_C = path.join(TOOLS_DIR, 'probe.c');
const NATIVE_BIN = path.join(BUILD_ROOT, 'probe-native');
const WASM_BIN = path.join(BUILD_ROOT, 'probe.wasm');
const GUEST_ROOT = path.join(BUILD_ROOT, 'root');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const BUILD_SH = path.join(REPO_ROOT, 'tools/wasm-linux/build-musl.sh');
const CLANG = process.env.MUSL_CC || 'clang';
const CC = process.env.CC || 'cc';
const PASS_LINE = 'PASS: c6os-linux-abi probe';
const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);

/*
 * Canonical lines every build must produce, in this order.  Values that the
 * header owns (version, byte count) are pattern-matched rather than repeated
 * here, and native/wasm must agree byte for byte.
 */
const REQUIRED = [
	/^PROBE abi=c6os-linux-abi\/\d+\.\d+$/,
	/^PROBE pid>0$/,
	/^PROBE write-check$/,
	/^PROBE write=\d+$/,
	/^PROBE clock=ok$/,
	/^PROBE clock-wall=ok$/,
	/^PROBE file=ok$/,
	/^PROBE socketpair=ok$/,
	/^PROBE-OK$/,
];

/* Profile-specific diagnostics: present on both, values intentionally differ. */
const INFORMATIONAL = [/^PROBE profile=\S+$/, /^PROBE imports=\S+$/];

function fail(msg) {
	console.error(`FAIL: c6os-linux-abi probe: ${msg}`);
	process.exit(1);
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	const r = spawnSync('sh', ['-c', 'command -v -- "$1"', 'sh', name], {
		encoding: 'utf8',
	});
	return (r.stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;

	const r = spawnSync(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld'], {
		encoding: 'utf8',
	});
	const printed = (r.stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;

	return resolveCommand('wasm-ld');
}

function showOutput(label, run) {
	const stdout = run.stdout ?? '';
	const stderr = run.stderr ?? '';
	console.error(`check-probe: ${label} stdout:`);
	console.error(stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout);
	if (stderr.trim() !== '') {
		console.error(`check-probe: ${label} stderr:`);
		console.error(stderr.endsWith('\n') ? stderr.slice(0, -1) : stderr);
	}
}

/* ---- wasm import signatures -------------------------------------------- */
/* `WebAssembly.Module.imports` reports names and kinds only.  The probe has
 * two `linux.syscall` imports with different wasm types, so read the type and
 * import sections directly to tell the canonical i64 entry from musl's legacy
 * i32 one.  Minimal reader: enough for a wasm32-linux ELF produced by clang. */
const VALTYPE = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64' };

function readUleb(buf, pos) {
	let result = 0;
	let shift = 0;
	for (;;) {
		const byte = buf[pos.value];
		pos.value += 1;
		result |= (byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) return result >>> 0;
		shift += 7;
	}
}

function readName(buf, pos) {
	const len = readUleb(buf, pos);
	const start = pos.value;
	pos.value += len;
	return buf.toString('utf8', start, start + len);
}

function wasmImportShapes(bytes) {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	const pos = { value: 8 }; // magic + version
	const types = [];
	const imports = [];
	while (pos.value < buf.length) {
		const id = buf[pos.value];
		pos.value += 1;
		const size = readUleb(buf, pos);
		const end = pos.value + size;
		if (id === 1) {
			const count = readUleb(buf, pos);
			for (let i = 0; i < count; i += 1) {
				pos.value += 1; // 0x60 func form
				const params = [];
				const nParams = readUleb(buf, pos);
				for (let j = 0; j < nParams; j += 1) {
					params.push(VALTYPE[buf[pos.value++]] ?? '?');
				}
				const results = [];
				const nResults = readUleb(buf, pos);
				for (let j = 0; j < nResults; j += 1) {
					results.push(VALTYPE[buf[pos.value++]] ?? '?');
				}
				types.push(`(${params.join(',')})->(${results.join(',')})`);
			}
		} else if (id === 2) {
			const count = readUleb(buf, pos);
			for (let i = 0; i < count; i += 1) {
				const module = readName(buf, pos);
				const name = readName(buf, pos);
				const kind = buf[pos.value++];
				if (kind !== 0) {
					fail(`unsupported non-function import ${module}.${name} (kind ${kind})`);
				}
				const typeIndex = readUleb(buf, pos);
				imports.push({ module, name, shape: types[typeIndex] });
			}
		}
		pos.value = end;
	}
	return imports;
}

const I64_SYSCALL_SHAPE = '(i64,i64,i64,i64,i64,i64,i64)->(i64)';

/* ---- toolchain --------------------------------------------------------- */

if (!resolveCommand(CC)) fail(`C compiler '${CC}' is not usable`);
if (!resolveCommand(CLANG)) fail(`wasm C compiler '${CLANG}' is not usable`);

if (
	!fs.existsSync(path.join(SYSROOT, 'lib/libc.a')) ||
	!fs.existsSync(path.join(SYSROOT, 'lib/crt1.o'))
) {
	console.error('check-probe: sysroot missing; running tools/wasm-linux/build-musl.sh');
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.status !== 0) {
		fail(`sysroot build failed (exit ${build.status ?? 'signal'})`);
	}
}

fs.mkdirSync(BUILD_ROOT, { recursive: true });

/* ---- native build ------------------------------------------------------ */

const nativeArgs = [
	'-std=c11',
	'-O2',
	'-Wall',
	'-Wextra',
	'-Werror',
	`-I${INCLUDE_DIR}`,
	PROBE_C,
	'-o',
	NATIVE_BIN,
];

console.error(`check-probe: native: ${CC} ${nativeArgs.join(' ')}`);
const nativeBuild = spawnSync(CC, nativeArgs, { stdio: 'inherit', env: process.env });
if (nativeBuild.error) fail(`could not run '${CC}': ${nativeBuild.error.message}`);
if (nativeBuild.status !== 0) {
	fail(`native compile failed (exit ${nativeBuild.status ?? 'signal'})`);
}

/* ---- wasm build -------------------------------------------------------- */

const wasmLd = resolveWasmLd();
const wasmArgs = [
	'--target=wasm32',
	...(wasmLd ? [`-fuse-ld=${wasmLd}`] : []),
	'-matomics',
	'-mbulk-memory',
	'-O2',
	'-std=c11',
	'-Wall',
	'-Wextra',
	'-Werror',
	`-I${INCLUDE_DIR}`,
	`--sysroot=${SYSROOT}`,
	'-nostdlib',
	'-static',
	'-Wl,--no-entry',
	'-Wl,--export=_start',
	'-Wl,--export=__heap_base',
	path.join(SYSROOT, 'lib/crt1.o'),
	PROBE_C,
	`-L${SYSROOT}/lib`,
	'-lc',
	'-o',
	WASM_BIN,
];

console.error(`check-probe: wasm: ${CLANG} ${wasmArgs.join(' ')}`);
const wasmBuild = spawnSync(CLANG, wasmArgs, { stdio: 'inherit', env: process.env });
if (wasmBuild.error) fail(`could not run '${CLANG}': ${wasmBuild.error.message}`);
if (wasmBuild.status !== 0) {
	fail(`wasm compile/link failed (exit ${wasmBuild.status ?? 'signal'})`);
}
if (!fs.existsSync(NATIVE_BIN)) fail(`native compiler produced no ${NATIVE_BIN}`);
if (!fs.existsSync(WASM_BIN)) fail(`linker produced no ${WASM_BIN}`);

/* ---- import surface ---------------------------------------------------- */

const module = new WebAssembly.Module(fs.readFileSync(WASM_BIN));
const imports = WebAssembly.Module.imports(module);
const importIds = imports.map((i) => `${i.module}.${i.name}`);
console.error(`check-probe: probe.wasm ${fs.statSync(WASM_BIN).size} bytes`);
console.error(`check-probe: imports: ${importIds.join(', ') || '(none)'}`);

for (const imp of imports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function') {
		fail(`unsupported import kind '${imp.kind}' for ${id}`);
	}
	if (!ALLOWED_IMPORTS.has(id)) {
		fail(`unexpected import '${id}' (host supports ${[...ALLOWED_IMPORTS].join(', ')})`);
	}
}
if (!importIds.includes('linux.syscall')) {
	fail("probe.wasm does not import 'linux.syscall'");
}

/*
 * Name-only checks cannot see the signature: this module carries BOTH the
 * canonical (i64×7)->i64 import (probe.c via c6os_linux_abi_call.h) and musl's
 * legacy (i32×7)->i32 one (libc/crt1).  Require the canonical shape, because
 * that is what linux-host.mjs's BigInt-keyed adapter answers.
 */
const importShapes = wasmImportShapes(fs.readFileSync(WASM_BIN));
const syscallShapes = importShapes
	.filter((imp) => imp.module === 'linux' && imp.name === 'syscall')
	.map((imp) => imp.shape);
console.error(`check-probe: linux.syscall import shapes: ${syscallShapes.join(', ')}`);
if (!syscallShapes.includes(I64_SYSCALL_SHAPE)) {
	fail(
		`probe.wasm has no '${I64_SYSCALL_SHAPE}' linux.syscall import ` +
			`(got ${syscallShapes.join(', ') || '(none)'}): ` +
			'the probe was not compiled against the c6os-linux-abi i64 entry'
	);
}

/* ---- run both ---------------------------------------------------------- */

fs.rmSync(GUEST_ROOT, { recursive: true, force: true });
fs.mkdirSync(path.join(GUEST_ROOT, 'tmp'), { recursive: true });

const nativeRun = spawnSync(NATIVE_BIN, [], {
	encoding: 'utf8',
	env: process.env,
	timeout: 60000,
});
showOutput('native', nativeRun);
if (nativeRun.error) fail(`could not run native probe: ${nativeRun.error.message}`);
if (nativeRun.status !== 0) {
	fail(`native probe exited with status ${nativeRun.status ?? 'signal'}`);
}

const wasmRun = spawnSync(process.execPath, [HOST_JS, '--root', GUEST_ROOT, WASM_BIN], {
	encoding: 'utf8',
	env: { ...process.env, WASM_LINUX_HOST_QUIET: '1' },
	timeout: 120000,
});
if (wasmRun.error) fail(`could not run linux-host.mjs: ${wasmRun.error.message}`);
showOutput('wasm', wasmRun);
if (wasmRun.status !== 0) {
	fail(`wasm probe exited with status ${wasmRun.status ?? 'signal'}`);
}

/* ---- canonical output comparison --------------------------------------- */

function toLines(text) {
	return (text ?? '').split(/\r?\n/).filter((line) => line !== '');
}

function canonicalLines(lines) {
	return lines.filter((line) => REQUIRED.some((re) => re.test(line)));
}

function lastLine(lines) {
	return lines.length === 0 ? '' : lines[lines.length - 1];
}

const nativeLines = toLines(nativeRun.stdout);
const wasmLines = toLines(wasmRun.stdout);
const nativeCanonical = canonicalLines(nativeLines);
const wasmCanonical = canonicalLines(wasmLines);

for (const re of INFORMATIONAL) {
	const n = nativeLines.filter((line) => re.test(line));
	const w = wasmLines.filter((line) => re.test(line));
	if (n.length !== 1) fail(`native output has ${n.length} lines matching ${re}`);
	if (w.length !== 1) fail(`wasm output has ${w.length} lines matching ${re}`);
}

for (const re of REQUIRED) {
	const n = nativeCanonical.filter((line) => re.test(line));
	const w = wasmCanonical.filter((line) => re.test(line));
	if (n.length !== 1) {
		fail(`native output has ${n.length} lines matching ${re}`);
	}
	if (w.length !== 1) {
		fail(`wasm output has ${w.length} lines matching ${re}`);
	}
}

if (JSON.stringify(nativeCanonical) !== JSON.stringify(wasmCanonical)) {
	fail(
		`canonical lines differ:\n  native: ${JSON.stringify(nativeCanonical)}\n  wasm:   ${JSON.stringify(wasmCanonical)}`
	);
}

if (lastLine(nativeLines) !== 'PROBE-OK') {
	fail(`native last line is not PROBE-OK: ${JSON.stringify(lastLine(nativeLines))}`);
}
if (lastLine(wasmLines) !== 'PROBE-OK') {
	fail(`wasm last line is not PROBE-OK: ${JSON.stringify(lastLine(wasmLines))}`);
}

console.error(`check-probe: canonical lines: ${nativeCanonical.join(' | ')}`);
console.log(PASS_LINE);
