#!/usr/bin/env node
/*
 * tests/x4d/test-clone3.mjs -- synthetic proof for the fork-like clone3
 * forwarding in wasm/x64_runtime.c.
 *
 * The fixture (tests/x4d/fixtures/clone3.c) is a static x86-64 program lifted
 * by x64lang and linked against the same wasm/x64_runtime.c the BusyBox guest
 * uses, with X64_LINUX_ABI=1 and X64_ENABLE_FORK=1.  This host supplies the
 * single `linux.syscall` import plus the `env.__x64_host_*` process bridge and
 * asserts:
 *
 *   - a fork-like clone3 reaches env.__x64_host_fork and the host bridge's
 *     return value is what the guest receives: the parent's child pid, and
 *     the child-side 0 after the host rewinds;
 *   - CLONE_VM, non-null child stack/stack_size and other thread-like inputs
 *     are rejected with -ENOSYS and never reach the host fork import;
 *   - NULL / out-of-window clone_args pointers return -EFAULT (no fatal
 *     bad-address trap) and a size other than 88 returns -EINVAL.
 *
 * Usage (from the repository root, with an x64lang tree in $X64LANG):
 *
 *   X64LANG=/tmp/c6os-x4d/x64lang-w2c
 *   gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
 *       -fno-stack-protector -fcf-protection=none -fno-pic \
 *       tests/x4d/fixtures/clone3.c -o /tmp/c6os-x4d/build/clone3
 *   $X64LANG/build/x64lang --lift-all /tmp/c6os-x4d/build/clone3 \
 *       -o /tmp/c6os-x4d/build/clone3.ll
 *   clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
 *       -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
 *       -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
 *       -DX64_ENABLE_FORK=1 \
 *       /tmp/c6os-x4d/build/clone3.ll $X64LANG/wasm/x64_runtime.c \
 *       -o /tmp/c6os-x4d/build/clone3.wasm
 *   node tests/x4d/test-clone3.mjs
 *
 * FIXTURE overrides the wasm path; X4D_BUILD defaults to /tmp/c6os-x4d/build.
 * The fixture never touches the c6os kernel or the shipped BusyBox guest.
 */
import fs from 'node:fs';
import path from 'node:path';

const FIXTURE =
	process.env.FIXTURE ||
	path.resolve(process.env.X4D_BUILD || '/tmp/c6os-x4d/build', 'clone3.wasm');

class GuestExit extends Error {
	constructor(code) {
		super(`guest exit(${code})`);
		this.code = code;
	}
}

function fail(message) {
	console.error(`FAIL: ${message}`);
	process.exit(1);
}

if (!fs.existsSync(FIXTURE)) fail(`fixture wasm not found: ${FIXTURE}`);
const module = new WebAssembly.Module(fs.readFileSync(FIXTURE));
const imports = WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);

/* The fork build imports the process bridge plus the one canonical syscall.
 * Every import must belong to one of those two modules; a fixture that
 * accidentally skipped -DX64_ENABLE_FORK would not import __x64_host_fork and
 * would silently test the -ENOSYS default path instead. */
if (!imports.includes('linux.syscall')) fail(`missing linux.syscall, got ${imports.join(',')}`);
if (!imports.includes('env.__x64_host_fork')) {
	fail(`fixture was not linked with -DX64_ENABLE_FORK=1 (imports: ${imports.join(',')})`);
}
for (const imp of imports) {
	if (imp !== 'linux.syscall' && !imp.startsWith('env.__x64_host_')) {
		fail(`unexpected import ${imp}`);
	}
}

let memory = null;
const outChunks = [];
let forkCalls = 0;
const forkReturns = [];

const envImports = {
	__x64_host_fork() {
		forkCalls += 1;
		/* Call 1: parent's child pid.  Call 2: another parent pid.  Call 3:
		 * the child's rewound return value, which must stay 0. */
		const pid = forkCalls === 3 ? 0 : 1234 + forkCalls - 1;
		forkReturns.push(pid);
		return BigInt(pid);
	},
	__x64_host_wait4() {
		fail('wait4 must not be called by the clone3 fixture');
	},
	__x64_host_execve() {
		fail('execve must not be called by the clone3 fixture');
	},
	__x64_host_argc() {
		return 0;
	},
	__x64_host_envc() {
		return 0;
	},
	__x64_host_arg() {
		fail('argv must not be read by the clone3 fixture');
	},
	__x64_host_env() {
		fail('envp must not be read by the clone3 fixture');
	},
};

const importsObject = {
	linux: {
		syscall(nr, a1, a2, a3) {
			const n = Number(nr);
			switch (n) {
				case 1: {
					const off = Number(a2);
					const len = Number(a3);
					outChunks.push(Buffer.from(new Uint8Array(memory.buffer, off, len)));
					return BigInt(len);
				}
				case 60:
				case 231:
					throw new GuestExit(Number(a1 & 0xffn));
				default:
					fail(`unexpected syscall ${n}`);
			}
		},
	},
	env: envImports,
};

const instance = new WebAssembly.Instance(module, importsObject);
memory = instance.exports.memory;
let exitCode = null;
try {
	instance.exports._start();
} catch (error) {
	if (!(error instanceof GuestExit)) throw error;
	exitCode = error.code;
}

const output = Buffer.concat(outChunks).toString('utf8');
if (output !== 'CLONE3-FIXTURE-OK\n') fail(`stdout ${JSON.stringify(output)} != "CLONE3-FIXTURE-OK\\n"`);
if (exitCode !== 0) fail(`guest exit ${exitCode}, expected 0`);
if (forkCalls !== 3) fail(`__x64_host_fork called ${forkCalls} times, expected 3`);
if (forkReturns[0] !== 1234 || forkReturns[1] !== 1235 || forkReturns[2] !== 0) {
	fail(`fork bridge returns ${JSON.stringify(forkReturns)} != [1234,1235,0]`);
}

console.log(`imports=${imports.length} (${imports.join(',')})`);
console.log(`forkCalls=${forkCalls} forkReturns=${JSON.stringify(forkReturns)}`);
console.log(`stdout=${JSON.stringify(output.trim())} exit=${exitCode}`);
console.log('PASS: fork-like clone3 reaches __x64_host_fork; thread-like flags are refused');
