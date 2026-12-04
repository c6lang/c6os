#!/usr/bin/env node
/*
 * tests/x4d/test-pipe2-forward.mjs -- synthetic proof for the pipe(22)/
 * pipe2(293) forwarding cases in wasm/x64_runtime.c.
 *
 * The fixture (tests/x4d/fixtures/pipe2.c) is a static x86-64 program lifted
 * by x64lang and linked against the same wasm/x64_runtime.c the BusyBox guest
 * uses.  This host supplies the single `linux.syscall` import and asserts:
 *
 *   - guest pipe(22) and pipe2(293) both arrive at the canonical pipe2(293)
 *     number (the c6os kernel implements 293; 22 is pipe2(fds, 0));
 *   - the fd-pair argument is a wasm linear-memory offset (a raw x64 address
 *     would not point at the fixture's -1-filled static arrays), and the
 *     fixture reads the two little-endian i32 fds this host writes back;
 *   - pipe2 flags cross untouched: O_NONBLOCK arrives as 0x800, an unknown
 *     flag arrives as 0x1 and the host's -EINVAL reaches the guest;
 *   - a NULL fd-pair pointer is -EFAULT locally and never reaches the host.
 *
 * Usage (from the repository root, with an x64lang tree in $X64LANG):
 *
 *   X64LANG=/tmp/c6os-x4d/x64lang-w2c
 *   gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
 *       -fno-stack-protector -fcf-protection=none -fno-pic \
 *       tests/x4d/fixtures/pipe2.c -o /tmp/c6os-x4d/build/pipe2
 *   $X64LANG/build/x64lang --lift-all /tmp/c6os-x4d/build/pipe2 \
 *       -o /tmp/c6os-x4d/build/pipe2.ll
 *   clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
 *       -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
 *       -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
 *       /tmp/c6os-x4d/build/pipe2.ll $X64LANG/wasm/x64_runtime.c \
 *       -o /tmp/c6os-x4d/build/pipe2.wasm
 *   node tests/x4d/test-pipe2-forward.mjs
 *
 * FIXTURE overrides the wasm path; X4D_BUILD defaults to /tmp/c6os-x4d/build.
 * The fixture never touches the c6os kernel or the shipped BusyBox guest; it
 * proves the x64lang runtime decode and host-bridge routing in isolation.
 */
import fs from 'node:fs';
import path from 'node:path';

const FIXTURE =
	process.env.FIXTURE ||
	path.resolve(process.env.X4D_BUILD || '/tmp/c6os-x4d/build', 'pipe2.wasm');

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
if (imports.length !== 1 || imports[0] !== 'linux.syscall') {
	fail(`fixture must import exactly linux.syscall, got ${imports.join(',') || '(none)'}`);
}

let memory = null;
const outChunks = [];
const pipeCalls = [];
const seen = new Map();

function u8() {
	return new Uint8Array(memory.buffer);
}

function pairPointer(raw, what) {
	const p = Number(raw);
	if (!Number.isInteger(p) || p < 0 || p + 8 > memory.buffer.byteLength) {
		fail(`${what}: fd-pair pointer ${raw} is not a wasm linear-memory offset`);
	}
	if (p % 4 !== 0) fail(`${what}: fd-pair pointer ${p} is not i32-aligned`);
	return p;
}

const importsObject = {
	linux: {
		syscall(nr, a1, a2, a3, a4, a5, a6) {
			const n = Number(nr);
			seen.set(n, (seen.get(n) || 0) + 1);
			switch (n) {
				case 1: {
					const off = Number(a2);
					const len = Number(a3);
					outChunks.push(Buffer.from(new Uint8Array(memory.buffer, off, len)));
					return BigInt(len);
				}
				case 293: {
					const call = { flags: Number(a2), ptr: pairPointer(a1, 'pipe2') };
					pipeCalls.push(call);
					const pair = new Int32Array(memory.buffer, call.ptr, 2);
					/* The fixture stores -1 into both slots before the call.  A
					 * raw x64 address would not resolve to those sentinels. */
					if (pair[0] !== -1 || pair[1] !== -1) {
						fail(`pipe2 call ${pipeCalls.length}: fd pair at ${call.ptr} is ` +
							`[${pair[0]},${pair[1]}], expected the fixture's [-1,-1]`);
					}
					if (call.flags === 0) {
						pair[0] = 3;
						pair[1] = 5;
						return 0n;
					}
					if (call.flags === 0x800) {
						pair[0] = 7;
						pair[1] = 9;
						return 0n;
					}
					if (call.flags === 1) return BigInt(-22);
					fail(`pipe2 call ${pipeCalls.length}: unexpected flags 0x${call.flags.toString(16)}`);
				}
				case 60:
				case 231:
					throw new GuestExit(Number(a1 & 0xffn));
				default:
					fail(`unexpected syscall ${n}`);
			}
		},
	},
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
if (output !== 'PIPE2-FIXTURE-OK\n') {
	fail(`stdout ${JSON.stringify(output)} != "PIPE2-FIXTURE-OK\\n"`);
}
if (exitCode !== 0) fail(`guest exit ${exitCode}, expected 0`);
/* write + pipe + pipe2 + pipe2(bad flags); the NULL pipe is rejected locally. */
if (seen.get(1) !== 1) fail(`write forwarded ${seen.get(1) || 0} times, expected 1`);
if (seen.get(293) !== 3) fail(`pipe2(293) forwarded ${seen.get(293) || 0} times, expected 3`);
if (seen.has(22)) fail('guest pipe(22) leaked to linux.syscall; it must map to 293');
for (const nr of seen.keys()) {
	if (nr !== 1 && nr !== 293 && nr !== 60 && nr !== 231) fail(`unexpected forwarded syscall ${nr}`);
}
if (pipeCalls.length !== 3) fail(`pipeCalls ${pipeCalls.length} != 3`);
if (pipeCalls[0].flags !== 0) fail(`pipe(22) flags ${pipeCalls[0].flags} != 0`);
if (pipeCalls[1].flags !== 0x800) fail(`pipe2 O_NONBLOCK flags 0x${pipeCalls[1].flags.toString(16)} != 0x800`);
if (pipeCalls[2].flags !== 1) fail(`pipe2 invalid flags 0x${pipeCalls[2].flags.toString(16)} != 0x1`);
if (pipeCalls[0].ptr === pipeCalls[1].ptr) fail('both fd pairs translated to the same pointer');

console.log(`imports=1 linux.syscall syscalls=${[...seen.values()].reduce((a, b) => a + b, 0)}`);
console.log(`pipe2Calls=${pipeCalls.length} ptrs=${JSON.stringify(pipeCalls.map((c) => c.ptr))} flags=${JSON.stringify(pipeCalls.map((c) => c.flags))}`);
console.log(`stdout=${JSON.stringify(output.trim())} exit=${exitCode}`);
console.log('PASS: pipe(22)/pipe2(293) forward to pipe2(293) with translated fd-pair pointers');
