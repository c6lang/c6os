#!/usr/bin/env node
/*
 * Minimal host for the lifted wasm modules produced by this spike.
 *
 * It implements only the Linux x86-64 syscalls used by the two guests:
 *   write(1/2, buf, len), exit(code), exit_group(code), brk(addr).
 * Anything else returns -ENOSYS (unless --strict-syscalls is set).
 *
 * The module has one exported linear memory.  For modules from the bounded
 * lifter, guest addresses are mapped through the exported guest_base()
 * function and manifest.guest_base.  For RetDec's backend IR the pointers
 * already are wasm addresses, so manifest.guest_base is null.
 */
import fs from 'node:fs';
import process from 'node:process';

function parseArgs(argv) {
	const out = {
		wasm: null,
		manifest: null,
		bench: false,
		iterations: 1,
		strict: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--wasm') out.wasm = argv[++i];
		else if (a === '--manifest') out.manifest = argv[++i];
		else if (a === '--bench') out.bench = true;
		else if (a === '--iterations') out.iterations = Number(argv[++i]);
		else if (a === '--strict-syscalls') out.strict = true;
		else throw new Error(`unknown argument: ${a}`);
	}
	if (!out.wasm || !out.manifest) throw new Error('--wasm and --manifest are required');
	if (!Number.isInteger(out.iterations) || out.iterations < 1) throw new Error('bad --iterations');
	return out;
}

const args = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
const module = new WebAssembly.Module(fs.readFileSync(args.wasm));

class GuestExit extends Error {
	constructor(code) {
		super(`guest exited with ${code}`);
		this.code = code;
	}
}

function runOnce() {
	let stdout = '';
	let stderr = '';
	const state = { instance: null, exitCode: null, unhandled: new Set() };

	const memoryBytes = () => new Uint8Array(state.instance.exports.memory.buffer);
	const guestOffset = (ptr) => {
		const p = Number(ptr);
		if (manifest.guest_base === null || manifest.guest_base === undefined)
			return p;
		const base = state.instance.exports.guest_base
			? Number(state.instance.exports.guest_base())
			: 0;
		return base + (p - Number(manifest.guest_base));
	};
	const readGuest = (ptr, len) => {
		const off = guestOffset(ptr);
		const mem = memoryBytes();
		if (off < 0 || len < 0 || off + len > mem.length)
			throw new RangeError(`guest read out of range: ptr=${ptr} len=${len} (off=${off}, mem=${mem.length})`);
		return Buffer.from(mem.subarray(off, off + len));
	};

	const imports = {
		env: {
			syscall(nr, a1, a2, a3) {
				nr = BigInt(nr);
				a1 = BigInt(a1);
				a2 = BigInt(a2);
				a3 = BigInt(a3);
				if (nr === 1n) {
					const fd = Number(a1);
					const len = Number(a3);
					const buf = readGuest(a2, len);
					if (fd === 1) stdout += buf.toString('utf8');
					else if (fd === 2) stderr += buf.toString('utf8');
					else return -9n; /* EBADF */
					return BigInt(len);
				}
				if (nr === 60n || nr === 231n) {
					state.exitCode = Number(a1 & 0xffn);
					throw new GuestExit(state.exitCode);
				}
				if (nr === 12n) return 0x20000000n; /* brk: fixed, unused */
				if (nr === 16n) return 0n; /* ioctl: unused by these guests */
				if (args.strict)
					throw new Error(`unhandled syscall ${nr}`);
				state.unhandled.add(Number(nr));
				return -38n; /* ENOSYS */
			},
		},
	};

	const instance = new WebAssembly.Instance(module, imports);
	state.instance = instance;
	const entry = manifest.entry || '_start';
	let ret;
	try {
		ret = instance.exports[entry]();
	} catch (e) {
		if (!(e instanceof GuestExit)) throw e;
	}
	const code = state.exitCode !== null ? state.exitCode : Number(ret || 0) & 0xff;
	return { stdout, stderr, code, unhandled: [...state.unhandled] };
}

if (args.bench) {
	runOnce(); /* warm-up */
	const t0 = process.hrtime.bigint();
	const codes = [];
	let last;
	for (let i = 0; i < args.iterations; i++) {
		last = runOnce();
		codes.push(last.code);
	}
	const t1 = process.hrtime.bigint();
	const totalMs = Number(t1 - t0) / 1e6;
	console.log(JSON.stringify({
		iterations: args.iterations,
		total_ms: totalMs,
		per_iter_ms: totalMs / args.iterations,
		exit_codes: codes,
		last_stdout: last.stdout,
		unhandled_syscalls: last.unhandled,
	}));
} else {
	const r = runOnce();
	process.stdout.write(r.stdout);
	process.stderr.write(r.stderr);
	if (r.unhandled.length)
		console.error(`[wasm-shim] unhandled syscalls: ${r.unhandled.join(', ')}`);
	process.exit(r.code);
}
