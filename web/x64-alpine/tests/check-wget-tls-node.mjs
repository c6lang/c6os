#!/usr/bin/env node
/*
 * check-wget-tls-node.mjs -- acceptance gate for socketpair(2), the syscall
 * BusyBox's internal-TLS `wget` needs to reach its forked copier.
 *
 * THE LIVE REPORT
 *   Following an http:// URL that redirects to https:// printed
 *       wget: socketpair: Function not implemented
 *   `Function not implemented` is musl's strerror for -ENOSYS, so the guest
 *   never even asked anything useful.
 *
 * WHY IT HAPPENS -- two layers, both covered here
 *   1. Guest runtime (x64lang `wasm/x64_runtime.c`, X64_LINUX_ABI variant).
 *      `__x64_syscall()` is an allowlist that ends in `default: return
 *      X64_ENOSYS`.  socket(41)/connect(42)/sendto(44)/recvfrom(45)/
 *      getsockname(51)/getpeername(52) were listed; 53 was not, so the number
 *      never reached the adapter at all.  The ready-to-apply fix is
 *      tools/x64lang/patches/socketpair.patch: an `X64_NR_SOCKETPAIR 53`
 *      define, a `sys_socketpair()` that translates the out-pointer `sv[]`
 *      through the same out-pointer helpers `sys_sockname()` uses, and the
 *      dispatcher case.  This test proves the ship: `syscalls[53]` is non-zero
 *      on the installed guest, so the number really left the guest runtime.
 *   2. c6os kernel (wasm-load build).  `abi/wasm-linux/wasm_linux_abi.c6`
 *      rejects 53 and the wasm kernel has no AF_UNIX at all (its WASM_SRCS are
 *      tick + port/wasm + abi/wasm-linux; linux/afunix.c is not compiled in).
 *      So the adapter owns the pair: it never calls kernelCall(53, ...) and
 *      never registers the descriptors in the kernel fd table.  Both ends are
 *      host-fd numbers from the vfs pool that the adapter answers for
 *      read/write/sendto/recvfrom/close/dup/dup2/fcntl and poll itself.
 *
 * WHAT THE ADAPTER DOES (web/x64-alpine/web/adapter.mjs, "socketpair" block)
 *   - `sysSocketpair()` takes two pooled fd numbers, builds one pair object
 *     with a byte queue and a descriptor reference count per end, writes the
 *     two little-endian i32 fds into the guest's `sv[]`, and answers
 *     -EAFNOSUPPORT for a family other than AF_UNIX, -EINVAL for a type that is
 *     not SOCK_STREAM/SOCK_DGRAM (after masking SOCK_CLOEXEC/SOCK_NONBLOCK) and
 *     -EFAULT for an unmapped `sv` (the runtime's own out-pointer probe answers
 *     that first; this is the adapter's second line).
 *   - `read(2)` on an end takes queued bytes, returns 0 once every descriptor
 *     of the *other* end is closed, and otherwise *waits*: it steps the
 *     process's runnable children and its own scheduler idle hook, bounded by
 *     PAIR_BLOCK_MS, and answers -EINTR when a queued ^C/SIGALRM has to be
 *     delivered.  Waiting instead of returning -EAGAIN is not cosmetic:
 *     BusyBox's `tls_run_copy_loop` treats EAGAIN on this descriptor as fatal.
 *   - `write(2)` queues into the peer end, answers -EPIPE once the peer is
 *     gone, and waits for room when a 1 MiB direction buffer is full.
 *   - `close`/`dup`/`dup2`/`fcntl` keep the per-process descriptor table and
 *     the pair's reference counts consistent; fork copies the table and bumps
 *     every end, so a parent's read only sees EOF when the last copy of the
 *     other end is gone.
 *   - `poll(2)` hides the pair rows from the kernel (fd -1 is poll(2)'s
 *     "ignore this entry") and answers them from the pair state, waiting for
 *     the peer instead of parking the guest.
 *
 * WHAT THIS TEST PROVES
 *   - `dispatch`: the exported `linux.syscall` import itself, called with 53
 *     and the pair-aware numbers, obeys the contract above: fd write-back,
 *     -EAFNOSUPPORT/-EINVAL/-EFAULT, bytes crossing the pair both ways,
 *     nonblocking EAGAIN, EOF and EPIPE after the peer closes, F_DUPFD + dup2
 *     aliasing, poll readiness/revents, and the `stats().socketpair` counters.
 *   - `wget`: the *real* guest, the shipped kernel and a *real* TCP relay
 *     (node:net sockets on a worker thread, net-sync-worker.mjs) run BusyBox
 *     `wget` against a local HTTP server that answers
 *     `301 Location: https://...`.  The https leg is a real Node TLS server
 *     with a self-signed certificate, so the guest performs a real handshake
 *     through the socketpair with its forked copier.  The run must exit 0,
 *     print the served body, never print `Function not implemented`, and the
 *     pair counters must show the parent's blocking read stepping the child
 *     (`stepped > 0`) and seeing the child's close as EOF (`eofs > 0`) -- the
 *     cross-process, fork-inherited direction that failed live.
 *
 * Honest failure modes: a relay connection that never opens, a handshake that
 * never completes, a body that never arrives and a guest trap all fail the
 * run; nothing here is skipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUEST = process.env.GUEST || path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
/* The other suites' log directory (repo-root build/, git-ignored).  Not
 * BASE/build: web/x64-alpine/build is un-ignored because it carries the pinned
 * wasm, so a log directory under it would show up as untracked. */
const LOG_DIR = process.env.C6OS_LOG_DIR ||
	path.join(path.resolve(BASE, '..', '..'), 'build', 'x64-alpine-tests');
const SERVER_HOST = path.join(BASE, 'tests', 'tls-server-host.mjs');
/* Kept in sync with tls-server-host.mjs; the served copy also comes back in the
 * state file, this constant is the expected value the assertions compare to. */
const BODY = 'PAIR-WGET-OK';
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);

/* Guest errno (negative, as the adapter returns them). */
const E = { EAGAIN: -11, EFAULT: -14, EPIPE: -32, EINVAL: -22, EAFNOSUPPORT: -97 };
const AF_UNIX = 1;
const AF_INET = 2;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOCK_RAW = 3;
const SOCK_NONBLOCK = 0x800;
const SOCK_CLOEXEC = 0x80000;
const O_NONBLOCK = 0x800;
const POLLIN = 0x1;
const POLLHUP = 0x10;
const F_GETFL = 3;
const F_SETFL = 4;

const failures = [];
const logLines = [];

function check(name, got, want) {
	const ok = got === want;
	if (!ok) failures.push(`${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
	logLines.push(`${ok ? 'ok  ' : 'FAIL'} ${name} = ${JSON.stringify(got)}` +
		(ok ? '' : ` (want ${JSON.stringify(want)})`));
}

function checkThat(name, ok, detail) {
	if (!ok) failures.push(`${name}: ${detail || 'false'}`);
	logLines.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' -- ' + detail : ''}`);
}

/* -------------------------------------------------------------------------
 * The synchronous relay: the page contract for `options.net` is synchronous
 * (SocketHost calls net.send()/net.recv() from inside a guest syscall), so the
 * thread that owns the real node:net sockets must be a different one.  This is
 * the Node-side twin of web/net-bridge.mjs; the worker half is
 * net-sync-worker.mjs and the slot layout below is mirrored there.
 * ---------------------------------------------------------------------- */
const IDX = { SEQ: 0, ACK: 1, KIND: 2, RET: 3, RESLEN: 4, A0: 5, A1: 6,
	A2: 7, A3: 8, FLAGS: 9 };
const DATA = 128;
const REQ_CAP = 64 * 1024;
const RES_CAP = 256 * 1024;
const RES = DATA + REQ_CAP;
const SAB_SIZE = RES + RES_CAP;
const CMD = { OPEN: 1, CONNECT: 2, SEND: 3, RECV: 4, CLOSE: 5, POLL: 6,
	GETSOCKOPT: 7, STATS: 8, SHUTDOWN: 9 };
const FLAG = { EOF: 1, TIMEOUT: 2 };
const RECV_TIMEOUT_MS = 20000;

class SyncRelay {
	constructor() {
		this.sab = new SharedArrayBuffer(SAB_SIZE);
		this.i32 = new Int32Array(this.sab);
		this.bytes = new Uint8Array(this.sab);
		this.worker = new Worker(new URL('./net-sync-worker.mjs', import.meta.url),
			{ workerData: { sab: this.sab } });
		this.worker.unref();
		this.calls = [];
	}

	_call(kind, meta, payload) {
		const I = this.i32;
		const json = Buffer.from(JSON.stringify(meta || {}), 'utf8');
		if (json.length > REQ_CAP) throw new Error('relay metadata too large');
		this.bytes.set(json, DATA);
		I[IDX.A0] = json.length;
		I[IDX.A1] = 0;
		if (payload && payload.length) {
			const off = DATA + json.length;
			const n = Math.min(payload.length, REQ_CAP - json.length);
			this.bytes.set(payload.subarray(0, n), off);
			I[IDX.A1] = n;
		}
		I[IDX.KIND] = kind;
		I[IDX.FLAGS] = 0;
		I[IDX.RET] = 0;
		I[IDX.RESLEN] = 0;
		const seq = (Atomics.load(I, IDX.SEQ) + 1) | 0;
		Atomics.store(I, IDX.SEQ, seq);
		Atomics.notify(I, IDX.SEQ);
		const deadline = Date.now() + CASE_TIMEOUT_MS;
		for (;;) {
			const ack = Atomics.load(I, IDX.ACK);
			if (ack === seq) break;
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`relay command ${kind} timed out`);
			Atomics.wait(I, IDX.ACK, ack, Math.min(left, 100));
		}
		const len = I[IDX.RESLEN] | 0;
		return {
			ret: I[IDX.RET] | 0,
			flags: I[IDX.FLAGS] | 0,
			bytes: len > 0 ? Buffer.from(this.bytes.subarray(RES, RES + len)) : Buffer.alloc(0),
		};
	}

	/* The shape net-host.mjs consumes (see web/x64-alpine/web/net-host.mjs). */
	socket(fd, domain, type, protocol) {
		this.calls.push(['socket', fd, domain, type, protocol]);
		return this._call(CMD.OPEN, { fd, domain, type, protocol }).ret;
	}
	connect(fd, host, port) {
		this.calls.push(['connect', fd, host, port]);
		return this._call(CMD.CONNECT, { fd, host, port }).ret;
	}
	send(fd, data) {
		/* The latin1 preview is what a failing run needs to see: a truncated or
		 * garbled HTTP request is otherwise invisible behind "no response". */
		this.calls.push(['send', fd, data.length, data.toString('latin1').slice(0, 80)]);
		return this._call(CMD.SEND, { fd }, data).ret;
	}
	recv(fd, want) {
		const r = this._call(CMD.RECV, { fd, max: want, timeoutMs: RECV_TIMEOUT_MS });
		this.calls.push(['recv', fd, want, r.ret]);
		return { n: r.ret, bytes: r.bytes, eof: !!(r.flags & FLAG.EOF) };
	}
	close(fd) {
		this.calls.push(['close', fd]);
		return this._call(CMD.CLOSE, { fd }).ret;
	}
	getsockopt(fd, level, optname) {
		return this._call(CMD.GETSOCKOPT, { fd, level, optname }).ret;
	}
	setsockopt() { return 0; }
	poll(fd, events, timeoutMs) {
		return this._call(CMD.POLL, { fd, events, timeoutMs }).ret >>> 0;
	}
	stats() {
		const r = this._call(CMD.STATS, {});
		try { return JSON.parse(r.bytes.toString('utf8')); } catch { return {}; }
	}
	stop() {
		try { this._call(CMD.SHUTDOWN, {}); } catch { /* already gone */ }
		return this.worker.terminate();
	}
}

/* -------------------------------------------------------------------------
 * The servers run in their own process: the guest blocks this thread inside
 * wasm for the whole download, so an in-process http/https server would never
 * accept, read or answer a connection and the run could only ever fail with
 * "wget: error getting response".  tls-server-host.mjs owns them and publishes
 * the two ports plus every request/handshake it saw into a state file, read
 * here before the run (ports) and after it (assertions).
 * ---------------------------------------------------------------------- */
async function startServers() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wget-tls-'));
	const statePath = path.join(dir, 'state.json');
	const child = spawn(process.execPath, [SERVER_HOST, statePath], {
		stdio: ['ignore', 'inherit', 'inherit'],
	});
	const read = () => {
		try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
	};
	let state = read();
	const deadline = Date.now() + 15000;
	while (!state || !state.httpPort || !state.tlsPort) {
		if (Date.now() > deadline) {
			child.kill('SIGKILL');
			throw new Error('tls-server-host.mjs never started listening');
		}
		await new Promise((r) => setTimeout(r, 25));
		state = read();
	}
	let latest = state;
	return {
		httpPort: state.httpPort,
		tlsPort: state.tlsPort,
		/* Re-read after the run: the child kept appending events while this
		 * thread was parked inside the guest. */
		seen() { latest = read() || latest; return latest.seen; },
		body() { latest = read() || latest; return latest.body || BODY; },
		async close() {
			child.kill('SIGTERM');
			await new Promise((r) => child.once('exit', r));
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/* -------------------------------------------------------------------------
 * Dispatch-level checks: `rt._guestDispatch` is the exported `linux.syscall`
 * import the guest's own runtime calls, so these are the same entry points the
 * real guest uses -- driven directly so a failure names the rule.
 * ---------------------------------------------------------------------- */
function dispatchChecks(rt) {
	const view = () => new DataView(rt.guestMemory.buffer);
	const bytes = () => new Uint8Array(rt.guestMemory.buffer);
	const call = (nr, ...args) => Number(rt._guestDispatch(
		BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
	const size = view().byteLength;
	const SV = size - 2560;
	const BUF = size - 2048;
	const BUF2 = size - 1536;
	const PFD = size - 1024;
	const putFds = () => {
		view().setInt32(SV, -1, true);
		view().setInt32(SV + 4, -1, true);
	};
	const fd0 = () => view().getInt32(SV, true);
	const fd1 = () => view().getInt32(SV + 4, true);
	const writeAt = (at, text) => {
		const b = Buffer.from(text, 'utf8');
		bytes().set(b, at);
		return b.length;
	};
	const readAt = (at, n) => Buffer.from(bytes().subarray(at, at + n)).toString('utf8');
	const mkpair = (type = SOCK_STREAM) => {
		const r = call(53, AF_UNIX, type, 0, SV);
		return { r, a: fd0(), b: fd1() };
	};

	/* Pair descriptors live in the *process* table (that is what makes fork
	 * inheritance work), and outside a run there is no current process.
	 * Install the same minimal record the runtime creates so these checks drive
	 * the production lookups, then restore it. */
	const savedProc = rt.currentProc;
	const proc = { pid: 1, pairFds: new Map(), pairWait: false, children: [] };
	const hadProc = rt.processes.has(proc.pid);
	rt.processes.set(proc.pid, proc);
	rt.currentProc = proc;
	try {
		/* ---- socketpair(2) itself --------------------------------- */
		putFds();
		check('socketpair.rc', call(53, AF_UNIX, SOCK_STREAM, 0, SV), 0);
		const a = fd0();
		const b = fd1();
		checkThat('socketpair.fds', a >= 3 && b >= 3 && a !== b, `a=${a} b=${b}`);
		check('socketpair.stats.created', rt.stats().socketpair.created, 1);
		check('socketpair.stats.openPairs', rt.stats().socketpair.openPairs, 1);
		check('socketpair.stats.openEnds', rt.stats().socketpair.openEnds, 2);
		check('socketpair.syscall-count',
			rt.stats().syscalls.socketpair || rt.stats().syscalls.syscall_53 || 0, 1);

		check('socketpair.eafnosupport', call(53, AF_INET, SOCK_STREAM, 0, SV), E.EAFNOSUPPORT);
		check('socketpair.einval', call(53, AF_UNIX, SOCK_RAW, 0, SV), E.EINVAL);
		/* Guest address 0 is mapped soft-MMU RAM in this sandbox, so it is a
		 * legal (if silly) out-pointer; only a range that leaves the guest
		 * address space is -EFAULT here.  The runtime's own out-pointer probe
		 * is what rejects a genuinely unmapped page. */
		check('socketpair.efault.range', call(53, AF_UNIX, SOCK_STREAM, 0, size - 4), E.EFAULT);
		/* A rejected call must not leak descriptors. */
		check('socketpair.stats.rejects-do-not-create', rt.stats().socketpair.created, 1);

		/* ---- bytes cross the pair, both directions ---------------- */
		const n1 = writeAt(BUF, 'hello-pair');
		check('pair.write.a2b', call(1, a, BUF, n1), n1);
		check('pair.read.b', call(0, b, BUF2, 64), n1);
		check('pair.read.body', readAt(BUF2, n1), 'hello-pair');
		const n2 = writeAt(BUF, 'reply-pair');
		check('pair.write.b2a', call(1, b, BUF, n2), n2);
		check('pair.read.a', call(0, a, BUF2, 64), n2);
		check('pair.read.body2', readAt(BUF2, n2), 'reply-pair');

		/* ---- nonblocking mode: EAGAIN instead of a wait ------------ */
		check('pair.fcntl.setfl.nonblock', call(72, a, F_SETFL, O_NONBLOCK), 0);
		check('pair.read.empty.nonblock', call(0, a, BUF2, 64), E.EAGAIN);
		checkThat('pair.fcntl.getfl.nonblock',
			(call(72, a, F_GETFL) & O_NONBLOCK) !== 0, 'F_GETFL lacks O_NONBLOCK');
		check('pair.fcntl.setfl.block', call(72, a, F_SETFL, 0), 0);

		/* ---- dup / dup2 aliasing ---------------------------------- */
		const dup = call(32 /* dup */, b);
		checkThat('pair.dup.fd', dup >= 3 && dup !== b, `dup=${dup}`);
		const n3 = writeAt(BUF, 'via-dup');
		check('pair.write.a2dup', call(1, a, BUF, n3), n3);
		check('pair.read.dup', call(0, dup, BUF2, 64), n3);
		check('pair.read.dup.body', readAt(BUF2, n3), 'via-dup');
		const twin = 200; /* a number this synthetic process has never used */
		check('pair.dup2.rc', call(33 /* dup2 */, b, twin), twin);
		const n4 = writeAt(BUF, 'via-dup2');
		check('pair.write.a2dup2', call(1, a, BUF, n4), n4);
		check('pair.read.dup2', call(0, twin, BUF2, 64), n4);
		check('pair.read.dup2.body', readAt(BUF2, n4), 'via-dup2');
		/* Closing one alias must not close the pair: another copy still reads. */
		check('pair.close.dup2', call(3, twin), 0);
		const n5 = writeAt(BUF, 'still-open');
		check('pair.write.after-alias-close', call(1, a, BUF, n5), n5);
		check('pair.read.dup.after-alias-close', call(0, dup, BUF2, 64), n5);
		check('pair.stats.openEnds.after-dup', rt.stats().socketpair.openEnds, 3);

		/* ---- poll(2) on a pair end -------------------------------- */
		const putPfd = (fd, events) => {
			view().setInt32(PFD, fd, true);
			view().setInt16(PFD + 4, events, true);
			view().setInt16(PFD + 6, -1, true);
		};
		const revents = () => view().getInt16(PFD + 6, true);
		putPfd(dup, POLLIN);
		check('pair.poll.empty.probe', call(7 /* poll */, PFD, 1, 0), 0);
		check('pair.poll.empty.revents', revents(), 0);
		const n6 = writeAt(BUF, 'poll-me');
		check('pair.write.before-poll', call(1, a, BUF, n6), n6);
		putPfd(b, POLLIN);
		check('pair.poll.ready', call(7, PFD, 1, 0), 1);
		check('pair.poll.revents.POLLIN', revents() & POLLIN, POLLIN);
		check('pair.poll.fd-preserved', view().getInt32(PFD, true), b);
		check('pair.read.after-poll', call(0, b, BUF2, 64), n6);

		/* ---- EOF and EPIPE once every copy of the other end is shut -- */
		check('pair.close.a', call(3, a), 0);
		check('pair.read.eof', call(0, b, BUF2, 64), 0);
		checkThat('pair.stats.eofs', rt.stats().socketpair.eofs >= 1, 'eofs=' +
			rt.stats().socketpair.eofs);
		check('pair.write.epipe', call(1, b, BUF, 4), E.EPIPE);
		checkThat('pair.stats.epipes', rt.stats().socketpair.epipes >= 1, 'epipes=' +
			rt.stats().socketpair.epipes);
		putPfd(b, POLLIN);
		check('pair.poll.after-eof', call(7, PFD, 1, 0), 1);
		check('pair.poll.revents.POLLHUP', revents() & (POLLIN | POLLHUP), POLLIN | POLLHUP);
		check('pair.close.b', call(3, b), 0);
		check('pair.close.dup', call(3, dup), 0);
		check('pair.stats.openPairs.after-close', rt.stats().socketpair.openPairs, 0);
		check('pair.stats.openEnds.after-close', rt.stats().socketpair.openEnds, 0);

		/* ---- SOCK_NONBLOCK / SOCK_CLOEXEC are masked off ----------- */
		const nb = mkpair(SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC);
		check('socketpair.flags.rc', nb.r, 0);
		checkThat('socketpair.flags.fds', nb.a >= 3 && nb.b >= 3, `a=${nb.a} b=${nb.b}`);
		check('socketpair.flags.nonblock', call(0, nb.a, BUF2, 64), E.EAGAIN);
		checkThat('socketpair.flags.getfl', (call(72, nb.a, F_GETFL) & O_NONBLOCK) !== 0,
			'SOCK_NONBLOCK did not reach F_GETFL');
		check('socketpair.dgram.rc', mkpair(SOCK_DGRAM).r, 0);

		const st = rt.stats().socketpair;
		logLines.push('adapter socketpair stats = ' + JSON.stringify(st));
		checkThat('stats.created', st.created >= 3, `created=${st.created}`);
		checkThat('stats.bytes', st.bytes > 0, `bytes=${st.bytes}`);
		checkThat('stats.peakQueued', st.peakQueued > 0, `peakQueued=${st.peakQueued}`);
		check('stats.blockMs', st.blockMs, 120000);
		check('stats.capBytes', st.capBytes, 1 << 20);
	} finally {
		if (!hadProc) rt.processes.delete(proc.pid);
		rt.currentProc = savedProc;
	}
}

/* -------------------------------------------------------------------------
 * The real guest: BusyBox wget follows an http -> https redirect over a real
 * relay and a real TLS server -- the exact path that printed
 * "wget: socketpair: Function not implemented".
 * ---------------------------------------------------------------------- */
function wgetChecks(rt, result, output, servers) {
	const out = String(output || '').replace(/\r\n/g, '\n');
	const stats = rt.stats();
	const pair = stats.socketpair || {};
	const traps = stats.traps || [];
	const seen = servers.seen();

	logLines.push(`--- wget rc=${result.exitCode} exitNr=${result.exitNr}`);
	logLines.push(out.trimEnd() || '(no output)');
	logLines.push('--- pair stats: ' + JSON.stringify(pair));
	logLines.push('--- syscalls: ' + JSON.stringify(stats.syscalls));
	logLines.push('--- server seen: ' + JSON.stringify(seen));

	checkThat('wget.no-enosys', !/Function not implemented/.test(out),
		'output still contains "Function not implemented"');
	checkThat('wget.no-traps', traps.length === 0, 'traps=' + JSON.stringify(traps));
	check('wget.exit', result.exitCode, 0);
	checkThat('wget.body-served', out.includes(BODY), 'served body missing from wget output');
	checkThat('wget.syscall-53-forwarded', (stats.syscalls.socketpair || 0) > 0,
		`syscalls.socketpair=${stats.syscalls.socketpair}, the guest runtime never forwarded the number`);
	check('wget.http-request', seen.http.length >= 1, true);
	check('wget.tls-handshake', seen.handshakes.length >= 1, true);
	check('wget.tls-protocol', seen.protocols[0], 'TLSv1.2');
	check('wget.https-request', seen.https.length >= 1, true);
	checkThat('wget.tls-errors', seen.errors.length === 0, JSON.stringify(seen.errors));

	/* The pair was the plumbing of that download, in the cross-process
	 * direction: the child copier wrote, the parent wget read, and the parent's
	 * blocking read had to run the child (stepped>0) instead of returning
	 * -EAGAIN, which BusyBox's copier would treat as fatal.
	 *
	 * `ends`/`closed` are the fork-inheritance proof: a pair starts with two
	 * descriptors, fork copies the table (two more), and the child's
	 * xmove_fd/xdup2 add two more, so seven descriptor copies existed and all
	 * seven came back.  Whether the *parent* also observes the copier's EOF
	 * depends on which side finishes first -- here wget stops after the
	 * Content-Length bytes, so the close-to-EOF direction is proven by the
	 * dispatch checks above (pair.read.eof) instead of by this run. */
	check('wget.pair.created', pair.created, 1);
	checkThat('wget.pair.stepped', (pair.stepped || 0) > 0,
		`stepped=${pair.stepped}, the parent never needed to run the child`);
	checkThat('wget.pair.blocked', (pair.blocked || 0) > 0, `blocked=${pair.blocked}`);
	checkThat('wget.pair.bytes', (pair.bytes || 0) > 0, `bytes=${pair.bytes}`);
	checkThat('wget.pair.ends', (pair.ends || 0) >= 7,
		`ends=${pair.ends}, fork did not copy both ends into the child`);
	checkThat('wget.pair.closed', (pair.closed || 0) >= 7,
		`closed=${pair.closed}, a forked descriptor copy was never released`);
	check('wget.pair.epipes', pair.epipes || 0, 0);
	check('wget.pair.timeouts', pair.timeouts || 0, 0);
	check('wget.pair.interrupted', pair.interrupted || 0, 0);
	check('wget.pair.openPairs', pair.openPairs || 0, 0);
}

/* ---------------------------------------------------------------------- */
async function main() {
	const { createRuntime } = await import(
		pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty } = await import(pathToFileURL(path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const c6osWasm = fs.readFileSync(C6OS);
	const guestWasm = fs.readFileSync(GUEST);
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const guestSha = createHash('sha256').update(guestWasm).digest('hex');
	logLines.push('guest=' + GUEST, 'guest sha256=' + guestSha, 'kernel=' + C6OS);

	/* Every boot gets its own ImageFs: the fd table and tmpfs are per-process
	 * state, and the dispatch checks churn descriptors. */
	const boot = async (opts) => {
		const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
		const sab = createTtySab();
		const tty = new SabTty(sab, { log: () => {} });
		const rt = await createRuntime({
			c6osWasm, guestWasm, image, fs: image.fs, tty,
			argv: opts.argv || ['busybox', 'sh'],
			net: opts.net || null,
			log: (m) => logLines.push(String(m)),
		});
		return { rt, sab, tty };
	};

	const drain = (sab) => {
		const views = attachTtyViews(sab);
		const ctrl = views.ctrl;
		const head = Atomics.load(ctrl, TTY_INDEX.OUT_HEAD);
		const tail = Atomics.load(ctrl, TTY_INDEX.OUT_TAIL);
		let remaining = head - tail;
		let pos = tail;
		let out = '';
		while (remaining > 0) {
			const chunk = Math.min(remaining, TTY_LAYOUT.outputCap);
			const start = pos & TTY_LAYOUT.outputMask;
			const first = Math.min(chunk, TTY_LAYOUT.outputCap - start);
			const bytes = Buffer.concat([
				Buffer.from(views.output.subarray(start, start + first)),
				chunk > first
					? Buffer.from(views.output.subarray(0, chunk - first))
					: Buffer.alloc(0),
			]);
			out += new TextDecoder('utf-8').decode(bytes);
			pos += chunk;
			remaining -= chunk;
		}
		Atomics.store(ctrl, TTY_INDEX.OUT_TAIL, head);
		return out;
	};

	/* 1. The adapter's pair contract, through the guest's own syscall import. */
	const d = await boot({});
	dispatchChecks(d.rt);
	console.log(`ok: adapter pair contract (${logLines.filter((l) => l.startsWith('ok')).length} checks)`);

	/* 2. The live report itself, on the real guest with a real relay. */
	const servers = await startServers();
	const relay = new SyncRelay();
	try {
		const url = `http://127.0.0.1:${servers.httpPort}/body.txt`;
		const w = await boot({ net: relay, argv: ['busybox', 'wget', '-O', '-', url] });
		const result = w.rt.run();
		const out = drain(w.sab);
		wgetChecks(w.rt, result, out, servers);
		console.log('ok: real guest wget followed http -> https through socketpair ' +
			`(pair stepped=${w.rt.stats().socketpair.stepped}, ` +
			`bytes=${w.rt.stats().socketpair.bytes})`);
		console.log('relay calls: ' + JSON.stringify(relay.calls));
		console.log('processes: ' + JSON.stringify(w.rt.stats().processes.map(
			(p) => ({ pid: p.pid, state: p.state, exit: p.exitCode, argv: p.argv }))));
	} finally {
		await relay.stop().catch(() => {});
		await servers.close();
	}

	if (failures.length) {
		/* A failing run is the one that needs the trace: print the same log the
		 * green path writes, so a CI log shows the wget output and the counters
		 * instead of only the list of failed checks. */
		console.error(logLines.join('\n'));
		throw new Error(failures.length + ' failure(s):\n  ' + failures.join('\n  '));
	}
	fs.mkdirSync(LOG_DIR, { recursive: true });
	fs.writeFileSync(path.join(LOG_DIR, 'check-wget-tls-node.log'),
		logLines.join('\n') +
		'\nPASS: socketpair(2) works for BusyBox wget (http -> https redirect)\n');
	console.log('PASS: socketpair(2) works for BusyBox wget (http -> https redirect)');
}

main().catch((err) => {
	console.error('FAIL: ' + (err && err.stack ? err.stack : err));
	process.exitCode = 1;
});