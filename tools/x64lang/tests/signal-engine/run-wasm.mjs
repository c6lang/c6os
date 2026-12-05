#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
/* run-wasm.mjs -- the wasm32 side of the signal-engine test.
 *
 * Loads a guest built with the *patched* runtime in the production
 * X64_LINUX_ABI shape (one `linux.syscall` import plus the four
 * env.__x64_host_signal_* services) and supplies a stand-in host: a small
 * in-memory "kernel" that owns the dispositions, the blocked mask and the
 * pending bits, exactly the row the page's wasm kernel keeps. The guest is the
 * same lifted x86-64 program the native test uses, so a pass here means the
 * wasm build behaves like the native differential reference.
 *
 * usage: node run-wasm.mjs <guest.wasm> <scenario>
 *   scenario = engine | eintr-restart
 * Prints the guest output and PASS/FAIL; exit status 0 on success.
 */
import fs from 'node:fs';

const [, , wasmPath, scenario] = process.argv;
if (!wasmPath || !scenario) {
	console.error('usage: node run-wasm.mjs <guest.wasm> <engine|eintr-restart>');
	process.exit(2);
}

const SIGINT = 2;
/* errno, as the runtime expects (-errno) */
const EINTR = -4;
const ENOSYS = -38;

class X64Exit extends Error {
	constructor(code) {
		super('exit ' + code);
		this.code = code;
	}
}

function run(wasmBytes, scenario, opts = {}) {
	const state = {
		/* struct sigaction per signal: handler, flags, restorer, mask */
		act: new Map(),
		blocked: 0n,
		pending: 0n,
		out: '',
		readCalls: 0,
		pauseCalls: 0,
		takes: 0,
	};
	const bit = (sig) => 1n << BigInt(sig - 1);
	const take = () => {
		state.takes++;
		let m = state.pending & ~state.blocked;
		if (m === 0n) return 0;
		let sig = 1;
		while (sig < 64 && (m & bit(sig)) === 0n) sig++;
		state.pending &= ~bit(sig);
		return sig;
	};

	const mod = new WebAssembly.Module(wasmBytes);
	/* The import contract this build must declare: exactly one linux.syscall
	 * plus the four signal queries. Anything else is a build regression. */
	const shape = WebAssembly.Module.imports(mod)
		.map((i) => i.module + '.' + i.name)
		.sort();
	const wantShape = [
		'env.__x64_host_signal_blocked',
		'env.__x64_host_signal_info',
		'env.__x64_host_signal_pending',
		'env.__x64_host_signal_take',
		'linux.syscall',
	];
	if (shape.join(',') !== wantShape.join(',')) {
		throw new Error('import shape is ' + shape.join(',') +
			', want ' + wantShape.join(','));
	}

	let mem;
	const view = () => new DataView(mem.buffer);
	const u64 = (off) => view().getBigUint64(Number(off), true);
	const put64 = (off, v) => view().setBigUint64(Number(off), BigInt(v), true);
	const put32 = (off, v) => view().setUint32(Number(off), Number(v), true);

	const linux = {
		syscall: (nr, a1, a2, a3, a4) => {
			const r = syscallImpl(nr, a1, a2, a3, a4);
			return BigInt(r);
		},
	};
	const syscallImpl = (nr, a1, a2, a3, a4) => {
			switch (Number(nr)) {
			case 1: { /* write */
				const n = Number(a3);
				const bytes = new Uint8Array(mem.buffer, Number(a2), n);
				state.out += new TextDecoder().decode(bytes);
				return n;
			}
			case 0: { /* read: the scripted interruption */
				state.readCalls++;
				/* The page's adapter does both halves of an interrupt:
				 * it queues the signal for the child slot and wakes the
				 * blocking host read with -EINTR. This host does the
				 * same for the first two reads (the interrupted call and
				 * the SA_RESTART retry's call is the third). */
				if (opts.readInterrupt && state.readCalls <= 2) {
					state.pending |= bit(SIGINT);
					return EINTR;
				}
				return 0; /* EOF */
			}
			case 39: return 1000; /* getpid */
			case 13: { /* rt_sigaction(sig, act, oldact, setsize) */
				const sig = Number(a1);
				if (a3) {
					const old = state.act.get(sig) || { handler: 0n, flags: 0n, restorer: 0n, mask: 0n };
					put64(Number(a3), old.handler);
					put64(Number(a3) + 8, old.flags);
					put64(Number(a3) + 16, old.restorer);
					put64(Number(a3) + 24, old.mask);
				}
				if (a2) {
					state.act.set(sig, {
						handler: u64(Number(a2)),
						flags: u64(Number(a2) + 8),
						restorer: u64(Number(a2) + 16),
						mask: u64(Number(a2) + 24),
					});
				}
				return 0;
			}
			case 14: { /* rt_sigprocmask(how, set, oldset, setsize) */
				const how = Number(a1);
				if (a3) put64(Number(a3), state.blocked);
				const word = a2 ? u64(Number(a2)) : 0n;
				if (how === 0) state.blocked |= word;
				else if (how === 1) state.blocked &= ~word;
				else state.blocked = word;
				return 0;
			}
			case 62: { /* kill(pid, sig) */
				const sig = Number(a2);
				if (sig) state.pending |= bit(sig);
				return 0;
			}
			case 34: /* pause */
				state.pauseCalls++;
				if (opts.pauseInterrupt && state.pauseCalls === 1)
					state.pending |= bit(SIGINT);
				return EINTR;
			case 231:
			case 60:
				throw new X64Exit(Number(a1) & 0xff);
			default:
				return ENOSYS;
			}
	};

	/* Every one of these is an i64 import: the wasm/JS boundary converts the
	 * result through ToBigInt, so the values must be BigInt, never Number. */
	const env = {
		__x64_host_signal_take: () => BigInt(take()),
		__x64_host_signal_pending: () => state.pending & ~state.blocked,
		__x64_host_signal_blocked: () => state.blocked,
		__x64_host_signal_info: (sig, kind) => {
			const a = state.act.get(Number(sig));
			if (!a) return 0n;
			switch (Number(kind)) {
			case 0: return a.handler;
			case 1: return a.flags;
			case 2: return a.restorer;
			case 3: return a.mask;
			default: return 0n;
			}
		},
	};

	const inst = new WebAssembly.Instance(mod, { linux, env });
	mem = inst.exports.memory;
	let code = 0;
	try {
		inst.exports._start();
	} catch (e) {
		if (e instanceof X64Exit) code = e.code;
		else throw e;
	}
	return { out: state.out, code, state };
}

const wasmBytes = fs.readFileSync(wasmPath);
let res;
try {
	res = run(wasmBytes, scenario, {
		readInterrupt: scenario === 'eintr-restart',
		pauseInterrupt: scenario === 'eintr-restart',
	});
} catch (e) {
	console.log('ERROR=' + (e && e.stack || e));
	process.exit(1);
}
process.stdout.write('OUTPUT_START\n' + res.out + 'OUTPUT_END\n');
console.log('EXIT=' + res.code);
if (process.env.SIG_VERBOSE === '1')
	console.log('STATE=' + JSON.stringify({
		readCalls: res.state.readCalls,
		pauseCalls: res.state.pauseCalls,
		takes: res.state.takes,
	}));

const want = scenario === 'engine'
	? { code: 130, needles: ['start', 'IGN-OK', 'HAND-OK', 'TRAMP-OK', 'BLOCK-OK',
		'UNBLOCK-OK', 'RET15-OK'] }
	: { code: 0, needles: ['start', 'EINTR-OK', 'RESTART-OK', 'PAUSE-EINTR-OK'] };
let ok = res.code === want.code;
for (const n of want.needles)
	if (!res.out.includes(n)) ok = false;
if (res.out.includes('FAIL')) ok = false;
console.log(ok ? 'PASS: signal engine (wasm, ' + scenario + ')'
	: 'FAIL: signal engine (wasm, ' + scenario + ')');
process.exit(ok ? 0 : 1);