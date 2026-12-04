#!/usr/bin/env node
/*
 * tests/x4d/test-path-syscalls.mjs -- synthetic proof for the X4e forwarding
 * cases in wasm/x64_runtime.c.
 *
 * The fixture (tests/x4d/fixtures/path-syscalls.c) is a static x86-64 program
 * lifted by x64lang and linked against the same wasm/x64_runtime.c the BusyBox
 * guest uses.  This host supplies the single `linux.syscall` import and asserts
 * per number:
 *
 *   - the number the runtime dispatches on is the guest's x86-64 number;
 *   - every path argument is a wasm linear-memory offset whose NUL-terminated
 *     bytes are exactly the path the fixture passed (a raw x64 address would
 *     point outside linear memory / hold other bytes);
 *   - the pread64/statfs/statx output buffers are written through the
 *     translated pointer and the fixture reads the harness's bytes back.
 *
 * Usage:
 *   FIXTURE=/tmp/c6os-x4d/build/path-syscalls.wasm \
 *     node tests/x4d/test-path-syscalls.mjs
 *
 * The default path is $X4D_BUILD/path-syscalls.wasm with X4D_BUILD defaulting
 * to /tmp/c6os-x4d/build (the X4d working copy; this fixture never runs
 * against the c6os kernel, only the runtime).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE =
	process.env.FIXTURE ||
	path.resolve(process.env.X4D_BUILD || '/tmp/c6os-x4d/build', 'path-syscalls.wasm');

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
const calls = [];
const outChunks = [];
const seen = new Map();

function u8() {
	return new Uint8Array(memory.buffer);
}

function readCString(off) {
	const bytes = u8();
	const start = Number(off);
	let end = start;
	while (end < bytes.length && bytes[end] !== 0) end += 1;
	if (end >= bytes.length) fail(`unterminated string at linear offset ${start}`);
	return Buffer.from(bytes.subarray(start, end)).toString('utf8');
}

function expectPathArg(call, index, want) {
	const got = readCString(call.args[index]);
	if (got !== want) {
		fail(`syscall ${call.nr} arg${index + 1}: path ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
	}
}

function expectEq(call, index, want, what) {
	const got = call.args[index];
	if (got !== BigInt(want)) {
		fail(`syscall ${call.nr} ${what || `arg${index + 1}`}: ${got} != ${BigInt(want)}`);
	}
}

function expectPattern(call, index, byte, length) {
	const bytes = u8();
	const start = Number(call.args[index]);
	for (let i = 0; i < length; i += 1) {
		if (bytes[start + i] !== byte) {
			fail(`syscall ${call.nr} arg${index + 1}: byte ${i} is 0x${bytes[start + i].toString(16)}, expected 0x${byte.toString(16)}`);
		}
	}
}

function writeByte(off, byte) {
	u8()[Number(off)] = byte;
}

const importsObject = {
	linux: {
		syscall(nr, a1, a2, a3, a4, a5, a6) {
			const n = Number(nr);
			const call = { nr: n, args: [a1, a2, a3, a4, a5, a6] };
			calls.push(call);
			seen.set(n, (seen.get(n) || 0) + 1);
			switch (n) {
				case 1: {
					const off = Number(a2);
					const len = Number(a3);
					outChunks.push(Buffer.from(new Uint8Array(memory.buffer, off, len)));
					return BigInt(len);
				}
				case 17: // pread64(fd, buf, count, pos)
					expectEq(call, 0, 3, 'fd');
					expectEq(call, 2, 64, 'count');
					expectEq(call, 3, 4096, 'pos');
					expectPattern(call, 1, 0xa5, 64);
					new Uint8Array(memory.buffer, Number(a2), 4).set([0x44, 0x41, 0x54, 0x41]); // DATA
					return 4n;
				case 80: // chdir(path)
					expectPathArg(call, 0, '/tmp/x4d-path');
					return 0n;
				case 81: // fchdir(fd)
					expectEq(call, 0, 4, 'fd');
					return 0n;
				case 82: // rename(old, new)
					expectPathArg(call, 0, '/tmp/x4d-a');
					expectPathArg(call, 1, '/tmp/x4d-b');
					return 0n;
				case 87: // unlink(path)
					expectPathArg(call, 0, '/tmp/x4d-path');
					return 0n;
				case 88: // symlink(target, link)
					expectPathArg(call, 0, '/tmp/x4d-target');
					expectPathArg(call, 1, '/tmp/x4d-link');
					return 0n;
				case 90: // chmod(path, mode)
					expectPathArg(call, 0, '/tmp/x4d-path');
					expectEq(call, 1, 0o644, 'mode');
					return 0n;
				case 91: // fchmod(fd, mode)
					expectEq(call, 0, 5, 'fd');
					expectEq(call, 1, 0o600, 'mode');
					return 0n;
				case 95: // umask(mask)
					expectEq(call, 0, 0o022, 'mask');
					return 0o022n;
				case 137: // statfs(path, buf)
					expectPathArg(call, 0, '/');
					writeByte(call.args[1], 0x51);
					return 0n;
				case 138: // fstatfs(fd, buf)
					expectEq(call, 0, 6, 'fd');
					writeByte(call.args[1], 0x51);
					return 0n;
				case 263: // unlinkat(dirfd, path, flags)
					expectEq(call, 0, -100, 'dirfd');
					expectPathArg(call, 1, '/tmp/x4d-path');
					expectEq(call, 2, 0, 'flags');
					return 0n;
				case 264: // renameat(olddirfd, oldpath, newdirfd, newpath)
					expectEq(call, 0, -100, 'olddirfd');
					expectPathArg(call, 1, '/tmp/x4d-a');
					expectEq(call, 2, -100, 'newdirfd');
					expectPathArg(call, 3, '/tmp/x4d-b');
					return 0n;
				case 266: // symlinkat(target, newdirfd, linkpath)
					expectPathArg(call, 0, '/tmp/x4d-target');
					expectEq(call, 1, -100, 'newdirfd');
					expectPathArg(call, 2, '/tmp/x4d-link');
					return 0n;
				case 268: // fchmodat(dirfd, path, mode, flags)
					expectEq(call, 0, -100, 'dirfd');
					expectPathArg(call, 1, '/tmp/x4d-path');
					expectEq(call, 2, 0o644, 'mode');
					return 0n;
				case 316: // renameat2(olddirfd, oldpath, newdirfd, newpath, flags)
					expectEq(call, 0, -100, 'olddirfd');
					expectPathArg(call, 1, '/tmp/x4d-a');
					expectEq(call, 2, -100, 'newdirfd');
					expectPathArg(call, 3, '/tmp/x4d-b');
					expectEq(call, 4, 0, 'flags');
					return 0n;
				case 332: // statx(dirfd, path, flags, mask, buf)
					expectEq(call, 0, -100, 'dirfd');
					expectPathArg(call, 1, '/');
					expectEq(call, 2, 0, 'flags');
					expectEq(call, 3, 0x7ff, 'mask');
					writeByte(call.args[4], 0x42);
					return 0n;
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

const wanted = [1, 17, 80, 81, 82, 87, 88, 90, 91, 95, 137, 138, 263, 264, 266, 268, 316, 332];
for (const nr of wanted) {
	if (!seen.has(nr)) fail(`syscall ${nr} was never forwarded`);
}
for (const [nr, count] of seen) {
	if (nr !== 1 && nr !== 60 && nr !== 231 && count !== 1) {
		fail(`syscall ${nr} forwarded ${count} times, expected once`);
	}
}

const output = Buffer.concat(outChunks).toString('utf8');
if (output !== 'PATH-FIXTURE-OK\n') fail(`stdout ${JSON.stringify(output)} != "PATH-FIXTURE-OK\\n"`);
if (exitCode !== 0) fail(`guest exit ${exitCode}, expected 0`);

console.log(`imports=1 linux.syscall syscalls=${calls.length}`);
console.log(`forwarded=${wanted.join(',')}`);
console.log(`stdout=${JSON.stringify(output.trim())} exit=${exitCode}`);
console.log('PASS: x4e path syscalls forwarded with translated pointers');
