#!/usr/bin/env node
/*
 * check-bind-node.mjs — adapter-level acceptance for bind(49),
 * getsockname(51) and getpeername(52) on the x64-alpine guest.
 *
 * THE LIVE REPORT
 *   `nslookup example.com` on the page printed
 *       nslookup: bind: Function not implemented
 *   while `nc 1.1.1.1 80` and the relay TCP tunnel worked, and the guest
 *   resolver (which the net worker answers itself over UDP/53 -> DoH/DNS-TCP)
 *   never got a chance to run.  `Function not implemented` is musl's strerror
 *   for -ENOSYS.
 *
 * WHY IT HAPPENS — two independent layers, both verified here
 *   1. Guest runtime (x64lang x64_runtime.c, X64_LINUX_ABI variant).  Its
 *      `__x64_syscall()` is an explicit allowlist that stops at `default:
 *      return X64_ENOSYS`.  socket(41)/connect(42)/sendto(44)/recvfrom(45)/
 *      setsockopt(54)/getsockopt(55) are listed; bind(49), getsockname(51),
 *      getpeername(52), listen(50) and accept(43) are NOT.  So the bridged
 *      syscall never even reaches the adapter for the shipped guest: this test
 *      proves it from the adapter side (`stats().syscalls.bind` stays absent
 *      for the nslookup case while `socket` is 1).  Fixing that layer needs a
 *      guest rebuild; the ready-to-apply patch is
 *      tools/x64lang/x4f-socket-names.patch and the case annotation below
 *      tells the reader exactly which layer answered.
 *   2. c6os kernel (wasm-load build).  `abi/wasm-linux/wasm_syscall.c6` is a
 *      closed list that also ends in -ENOSYS and has no 49/51/52 entry, and
 *      linux/socket.c's real INET name functions (SalBind/SalGetSockName/
 *      SalGetPeerName) are compiled out under `C6OS_NET=0`.  So even when the
 *      guest runtime does forward the numbers, the kernel cannot answer: the
 *      adapter has to own the names.  That is what this patch implements.
 *
 * WHAT THE ADAPTER NOW DOES (web/x64-alpine/web/adapter.mjs)
 *   Every socket fd of this page is one of two kinds: a relay socket
 *   (SocketHost fd, registered with the kernel as OBJ_SOCKET) or a no-relay
 *   control socket (adapter-only, see _openControlSocket).  The adapter keeps
 *   a per-fd name record for both:
 *
 *     bind(49)          validate the guest sockaddr (AF_INET/AF_INET6/AF_UNIX,
 *                       family must match the socket's domain), accept only an
 *                       address this sandbox can own (wildcard or loopback,
 *                       else -EADDRNOTAVAIL), reject a rebind (-EINVAL), assign
 *                       a deterministic ephemeral port (40000 + fd) for port 0,
 *                       and for a relay socket hand the port to the bridge's
 *                       documented no-op net.bind().
 *     getsockname(51)   write back the recorded local name and its length; an
 *                       unnamed socket answers 0.0.0.0:0 (Linux), a connected
 *                       one answers the loopback identity of the relay hop.
 *     getpeername(52)   the peer recorded by a successful connect(), else
 *                       -ENOTCONN.
 *     listen(50)/accept(43) stay -ENOSYS for a socket fd: the relay protocol is
 *                       client-only, so there is no server side to fake.
 *
 *   Pointer discipline is the file's usual one: the guest sockaddr is decoded
 *   from the guest's own linear memory after a range check, and results are
 *   written back through a checked guest range.  No guest pointer is ever
 *   passed to the kernel or to the bridge.
 *
 * WHAT THIS TEST PROVES
 *   - `dispatchNoRelay`: the exported `linux.syscall` dispatch itself (the very
 *     import the guest calls) answers 49/51/52 correctly for a no-relay control
 *     socket: bind 0 -> ephemeral port, getsockname byte-exact writeback and
 *     length update, -ENOTCONN before connect, -EINVAL on rebind / short
 *     sockaddr / wrong family, -EADDRNOTAVAIL for a remote address,
 *     -EAFNOSUPPORT for an unknown family, -EFAULT for a null or out-of-range
 *     pointer, -EBADF for a non-socket fd, -ENOSYS for listen/accept, and the
 *     name record is dropped by close().
 *   - `dispatchRelay`: the relay branch, driven through a FakeRelay that is the
 *     same shape as the object createNetBridge() returns: bind() reaches the
 *     bridge (net-bridge.mjs's no-op), connect() records the peer, so
 *     getpeername() returns 1.1.1.1:80 and getsockname() returns the loopback
 *     implicit bind.
 *   - `nslookup`: the real guest.  The adapter must not trap and must not be
 *     the source of an ENOSYS it can answer; the case prints which layer
 *     rejected bind so a green run is not mistaken for "nslookup works".
 *   - `nc80`: the control path from the live report still fails cleanly (no
 *     relay in Node) and never traps.
 *   - the two neighbouring suites (check-top-ifconfig-node.mjs,
 *     smoke-pipe2-node.mjs) still pass, run as child processes.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-bind-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-bind-node.mjs
 *   SKIP_REGRESSIONS=1 node ... (only this suite)
 *
 * Every guest run happens in a child process with a hard timeout, so a hang is
 * a test failure instead of a wedged suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 60000);

/* Error numbers as the guest sees them (negative). */
const ERR = {
	EBADF: -9, EFAULT: -14, EINVAL: -22, ENOSYS: -38,
	EAFNOSUPPORT: -97, EADDRNOTAVAIL: -99, ENOTCONN: -107,
};
const AF_INET = 2;
const AF_INET6 = 10;
const AF_NETLINK = 16;
const EPHEMERAL_BASE = 40000;
const EPHEMERAL_SPAN = 20000;

/* -------------------------------------------------------------------------
 * Child mode: boot the adapter and print one JSON result.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);

	class ScriptedTty {
		constructor(input = '') {
			this.input = Buffer.from(input, 'utf8');
			this.pos = 0;
			this.chunks = [];
		}
		read(max) {
			if (this.pos >= this.input.length) return new Uint8Array(0);
			const n = Math.min(max, this.input.length - this.pos);
			const out = this.input.subarray(this.pos, this.pos + n);
			this.pos += n;
			return new Uint8Array(out);
		}
		readInto(dst, off, len) {
			const bytes = this.read(len);
			dst.set(bytes, off);
			return bytes.length;
		}
		poll() { return this.pos < this.input.length ? 0x1 : 0; }
		pollWait() { return 0; }
		write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
		setTermios() {}
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
	}

	/* The exact shape createNetBridge() returns for `net` (net-bridge.mjs).
	 * Nothing here touches the network: it records calls so the test can prove
	 * the adapter forwards bind() to the bridge instead of swallowing it. */
	class FakeRelay {
		constructor() {
			this.calls = [];
			this.peers = new Map();
		}
		socket(fd, domain, type, protocol) {
			this.calls.push({ op: 'socket', fd, domain, type, protocol });
			return fd;
		}
		bind(fd, host, port) {
			this.calls.push({ op: 'bind', fd, host, port });
			return 0; // net-bridge.mjs: "the worker has no local bind state"
		}
		connect(fd, host, port) {
			this.calls.push({ op: 'connect', fd, host, port });
			this.peers.set(fd | 0, { host, port });
			return 0;
		}
		send() { return 0; }
		recv() { return { n: 0, eof: true }; }
		sendto() { return 0; }
		recvfrom() { return { n: 0 }; }
		close(fd) { this.calls.push({ op: 'close', fd }); return 0; }
		getsockopt() { return 0; }
		getsockname() { return null; }
		getpeername() { return null; }
		poll() { return 0; }
	}

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const tty = new ScriptedTty();
	const relay = new FakeRelay();

	const boot = async (net, argv) => createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: argv || ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		net,
		log: () => {},
	});

	/* --- direct calls into the exported linux.syscall dispatch ---------- */
	/* Memory layout for the synthetic sockaddr work: the last few hundred
	 * bytes of the guest's own linear memory.  The guest is never run in these
	 * cases, so nothing else uses them; the adapter sees ordinary checked
	 * guest offsets, exactly as the guest runtime would pass them. */
	async function dispatchChecks(net) {
		const rt = await boot(net);
		const mem = rt.guestMemory.buffer;
		const size = mem.byteLength;
		const SA = size - 512;
		const LENP = size - 384;
		const view = () => new DataView(rt.guestMemory.buffer);
		const bytes = () => new Uint8Array(rt.guestMemory.buffer);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		const putSockaddr = (family, port, addr, at = SA) => {
			view().setUint16(at, family, true);
			view().setUint16(at + 2, port, false);
			bytes().set(addr || [], at + 4);
		};
		const getLen = () => view().getUint32(LENP, true);
		const setLen = (v) => view().setUint32(LENP, v, true);
		const readback = () => {
			const v = view();
			const b = bytes();
			const family = v.getUint16(SA, true);
			const port = v.getUint16(SA + 2, false);
			const addr = [...b.subarray(SA + 4, SA + (family === AF_INET6 ? 24 : 8))];
			return { family, port, addr, raw: [...b.subarray(SA, SA + 16)] };
		};
		const getname = (fd, peer) => {
			setLen(128);
			return call(peer ? 52 : 51, fd, SA, LENP);
		};
		const results = {};
		const expect = (key, got, want) => { results[key] = { got, want, ok: got === want }; };

		/* ---- no-relay control socket (net === null) ------------------- */
		const fd = call(41, AF_INET, 2, 0);
		results.socket = { got: fd, want: '>=3', ok: fd >= 3 };
		results.controlFd = { got: rt._isControlSocket(fd), want: true, ok: rt._isControlSocket(fd) };

		putSockaddr(AF_INET, 0, [0, 0, 0, 0]);
		expect('bindAny', call(49, fd, SA, 16), 0);
		setLen(128);
		expect('getsocknameSelf', call(51, fd, SA, LENP), 0);
		{
			const n = readback();
			const wantPort = EPHEMERAL_BASE + (fd % EPHEMERAL_SPAN);
			results.ephemeralPort = { got: n.port, want: wantPort, ok: n.port === wantPort };
			results.getsocknameLen = { got: getLen(), want: 16, ok: getLen() === 16 };
			results.getsocknameFamily = { got: n.family, want: AF_INET, ok: n.family === AF_INET };
			results.getsocknameAddr = {
				got: n.addr.join('.'), want: '0.0.0.0',
				ok: n.addr.length === 4 && n.addr.every((x) => x === 0),
			};
			results.getsocknameRaw = {
				got: n.raw.map((x) => x.toString(16).padStart(2, '0')).join(' '),
				want: '02 00 <port-be> 00 00 00 00 + 8 zero bytes',
				ok: n.raw[0] === 2 && n.raw[1] === 0 && n.raw.length === 16
					&& n.raw.slice(8).every((x) => x === 0),
			};
		}
		expect('getpeernameUnconnected', getname(fd, true), ERR.ENOTCONN);
		putSockaddr(AF_INET, 1234, [127, 0, 0, 1]);
		expect('rebind', call(49, fd, SA, 16), ERR.EINVAL);

		/* ---- an explicit loopback port is recorded verbatim ----------- */
		const fdLoop = call(41, AF_INET, 2, 0);
		putSockaddr(AF_INET, 5353, [127, 0, 0, 1]);
		expect('bindLoopback', call(49, fdLoop, SA, 16), 0);
		setLen(128);
		expect('getsocknameLoopback', call(51, fdLoop, SA, LENP), 0);
		{
			const n = readback();
			results.loopbackPort = { got: n.port, want: 5353, ok: n.port === 5353 };
			results.loopbackAddr = {
				got: n.addr.join('.'), want: '127.0.0.1',
				ok: n.addr.join('.') === '127.0.0.1',
			};
		}

		/* ---- refusals ------------------------------------------------- */
		const fdRemote = call(41, AF_INET, 2, 0);
		putSockaddr(AF_INET, 0, [8, 8, 8, 8]);
		expect('bindRemote', call(49, fdRemote, SA, 16), ERR.EADDRNOTAVAIL);
		expect('bindRemoteLeavesUnbound', getname(fdRemote, false), 0);
		{
			const n = readback();
			results.remoteUnboundPort = { got: n.port, want: 0, ok: n.port === 0 };
		}
		const fdFam = call(41, AF_INET, 2, 0);
		view().setUint16(SA, AF_INET6, true);
		view().setUint16(SA + 2, 0, false);
		bytes().fill(0, SA + 4, SA + 28);
		bytes()[SA + 23] = 1; /* ::1 */
		expect('bindWrongFamily', call(49, fdFam, SA, 28), ERR.EINVAL);
		putSockaddr(AF_INET, 0, [0, 0, 0, 0]);
		expect('bindShortLen', call(49, fdFam, SA, 12), ERR.EINVAL);
		view().setUint16(SA, AF_NETLINK, true);
		expect('bindBadFamily', call(49, fdFam, SA, 16), ERR.EAFNOSUPPORT);
		expect('bindNullPtr', call(49, fdFam, 0, 16), ERR.EFAULT);
		expect('bindOutOfRange', call(49, fdFam, size + 64, 16), ERR.EFAULT);
		expect('bindNonSocket', call(49, 1, SA, 16), ERR.EBADF);
		expect('getsocknameNonSocket', getname(1, false), ERR.EBADF);
		expect('getpeernameNonSocket', getname(1, true), ERR.EBADF);
		expect('listenSocket', call(50, fd, 4), ERR.ENOSYS);
		expect('acceptSocket', call(43, fd, SA, LENP), ERR.ENOSYS);
		expect('getsocknameNullLenp', call(51, fd, SA, 0), ERR.EFAULT);
		setLen(8);
		expect('getsocknameSmallCap', call(51, fd, SA, LENP), ERR.EINVAL);
		setLen(128);

		/* ---- close() drops the record -------------------------------- */
		expect('close', call(3, fd), 0);
		results.nameDropped = {
			got: rt.sockNames.has(fd), want: false, ok: !rt.sockNames.has(fd),
		};
		expect('getsocknameClosed', getname(fd, false), ERR.EBADF);
		expect('bindClosed', call(49, fd, SA, 16), ERR.EBADF);

		const stats = rt.stats();
		results.counters = {
			got: { bind: stats.syscalls.bind || 0, getsockname: stats.syscalls.getsockname || 0 },
			want: 'bind >= 1, getsockname >= 1 (adapter-answered, not kernel)',
			ok: (stats.syscalls.bind || 0) >= 1 && (stats.syscalls.getsockname || 0) >= 1,
		};
		results.traps = {
			got: stats.traps.length, want: 0, ok: stats.traps.length === 0,
		};
		return { results, relayCalls: [] };
	}

	/* ---- the relay branch (SocketHost + net bridge) ------------------- */
	async function relayChecks() {
		const rt = await boot(relay);
		const mem = rt.guestMemory.buffer;
		const view = () => new DataView(rt.guestMemory.buffer);
		const bytes = () => new Uint8Array(rt.guestMemory.buffer);
		const SA = mem.byteLength - 512;
		const LENP = mem.byteLength - 384;
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		const putSockaddr = (family, port, addr) => {
			view().setUint16(SA, family, true);
			view().setUint16(SA + 2, port, false);
			bytes().set(addr, SA + 4);
		};
		const results = {};
		const expect = (key, got, want) => { results[key] = { got, want, ok: got === want }; };

		const fd = call(41, AF_INET, 1, 0); /* SOCK_STREAM through the kernel */
		results.relaySocket = { got: fd, want: '>=3', ok: fd >= 3 };
		results.relayNotControl = {
			got: rt._isControlSocket(fd), want: false,
			ok: !rt._isControlSocket(fd) && !!rt.socketHost && rt.socketHost.has(fd),
		};
		view().setUint32(LENP, 128, true);
		expect('relayGetpeernameUnconnected', call(52, fd, SA, LENP), ERR.ENOTCONN);

		putSockaddr(AF_INET, 0, [0, 0, 0, 0]);
		expect('relayBindAny', call(49, fd, SA, 16), 0);
		results.relayBindForwarded = {
			got: relay.calls.filter((c) => c.op === 'bind').length, want: '>=1',
			ok: relay.calls.some((c) => c.op === 'bind' && c.fd === fd),
		};
		putSockaddr(AF_INET, 80, [1, 1, 1, 1]);
		expect('relayConnect', call(42, fd, SA, 16), 0);
		results.relayConnectForwarded = {
			got: JSON.stringify(relay.calls.filter((c) => c.op === 'connect')),
			want: 'one connect() to 1.1.1.1:80',
			ok: relay.calls.some((c) => c.op === 'connect' && c.host === '1.1.1.1' && c.port === 80),
		};
		view().setUint32(LENP, 128, true);
		expect('relayGetpeername', call(52, fd, SA, LENP), 0);
		{
			const family = view().getUint16(SA, true);
			const port = view().getUint16(SA + 2, false);
			const addr = [...bytes().subarray(SA + 4, SA + 8)].join('.');
			results.relayPeer = {
				got: `${family}/${addr}:${port}`, want: '2/1.1.1.1:80',
				ok: family === AF_INET && addr === '1.1.1.1' && port === 80,
			};
			results.relayPeerLen = {
				got: view().getUint32(LENP, true), want: 16,
				ok: view().getUint32(LENP, true) === 16,
			};
		}
		view().setUint32(LENP, 128, true);
		expect('relayGetsockname', call(51, fd, SA, LENP), 0);
		{
			const port = view().getUint16(SA + 2, false);
			const addr = [...bytes().subarray(SA + 4, SA + 8)].join('.');
			/* Implicit bind on connect: the loopback identity of the relay hop
			 * (the guest bound the wildcard, which this sandbox cannot name). */
			results.relayLocal = {
				got: `${addr}:${port}`,
				want: `127.0.0.1:${EPHEMERAL_BASE + (fd % EPHEMERAL_SPAN)}`,
				ok: addr === '127.0.0.1' && port === EPHEMERAL_BASE + (fd % EPHEMERAL_SPAN),
			};
		}
		/* A stream socket that never bound nor connected is still 0.0.0.0:0. */
		const fd2 = call(41, AF_INET, 1, 0);
		view().setUint32(LENP, 128, true);
		expect('relayFreshGetsockname', call(51, fd2, SA, LENP), 0);
		{
			const port = view().getUint16(SA + 2, false);
			const addr = [...bytes().subarray(SA + 4, SA + 8)].join('.');
			results.relayFreshLocal = {
				got: `${addr}:${port}`, want: '0.0.0.0:0',
				ok: addr === '0.0.0.0' && port === 0,
			};
		}
		const stats = rt.stats();
		results.traps = { got: stats.traps.length, want: 0, ok: stats.traps.length === 0 };
		return { results, relayCalls: relay.calls };
	}

	/* ---- the real guest runs ----------------------------------------- */
	const cases = {
		dispatchNoRelay: () => dispatchChecks(null),
		dispatchRelay: () => relayChecks(),
		nslookup: async () => {
			const rt = await boot(null, ['busybox', 'nslookup', 'example.com']);
			let rc = null;
			let trap = null;
			try { rc = rt.run().exitCode; } catch (err) { trap = String((err && err.message) || err); }
			return { rc, trap, out: tty.output().toString('utf8'), stats: rt.stats() };
		},
		nc80: async () => {
			const rt = await boot(null, ['busybox', 'nc', '1.1.1.1', '80']);
			let rc = null;
			let trap = null;
			try { rc = rt.run().exitCode; } catch (err) { trap = String((err && err.message) || err); }
			return { rc, trap, out: tty.output().toString('utf8'), stats: rt.stats() };
		},
	};
	const run = cases[name];
	if (!run) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}
	let payload;
	try {
		payload = await run();
	} catch (err) {
		payload = { error: String((err && err.stack) || err) };
	}
	process.stdout.write('@@CASE@@' + JSON.stringify(payload) + '\n');
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode: run each case in a child with a hard timeout and assert.
 * ---------------------------------------------------------------------- */
function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 16 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: 'timed out after ' + CASE_TIMEOUT_MS + 'ms' };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-2000) };
	}
	return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

const results = [];

/* 1/2. the dispatch-level contract, both socket kinds */
for (const name of ['dispatchNoRelay', 'dispatchRelay']) {
	const r = runCase(name);
	results.push({ name, elapsed: r.elapsed, rc: r.error ? null : 0, out: '' });
	if (r.timedOut || r.error) {
		failures.push(`${name}: ${r.error}`);
		continue;
	}
	for (const [key, got] of Object.entries(r.results || {})) {
		if (!got || got.ok !== true) {
			failures.push(`${name}.${key}: got ${JSON.stringify(got && got.got)}` +
				`, want ${JSON.stringify(got && got.want)}`);
		}
	}
	console.log(`[${name}] ${r.elapsed}ms ${Object.keys(r.results || {}).length} checks` +
		(name === 'dispatchRelay' ? ' relayCalls=' + JSON.stringify(r.relayCalls) : ''));
}

/* 3. nslookup: the adapter must never be the layer that says ENOSYS */
{
	const r = runCase('nslookup');
	results.push({ name: 'nslookup', elapsed: r.elapsed, rc: r.rc, out: r.out });
	if (r.timedOut || r.error) {
		failures.push('nslookup: ' + r.error);
	} else {
		const out = r.out || '';
		const stats = r.stats || {};
		const answered = (stats.syscalls && stats.syscalls.bind) || 0;
		const socketCalls = (stats.syscalls && stats.syscalls.socket) || 0;
		check(!r.trap, 'nslookup: adapter/guest trapped: ' + r.trap);
		check((stats.traps || []).length === 0,
			'nslookup: adapter recorded traps ' + JSON.stringify(stats.traps));
		/* nslookup must at least have opened its UDP socket through us. */
		check(socketCalls >= 1, 'nslookup: never reached socket(2) in the adapter');
		if (answered > 0) {
			/* The guest runtime forwarded bind(49): the adapter owns the answer. */
			check(!/nslookup: bind: Function not implemented/.test(out),
				'nslookup: bind still reports -ENOSYS although the adapter answered it');
			/* bind is past: what is left is the resolver's own I/O.  In Node
			 * there is no relay, so the next honest answer is the control
			 * socket's -ENOSYS (connect/sendto/recvfrom) or a DNS error; in
			 * the browser the net worker answers UDP/53 and the name resolves.
			 * The shipped resolver gets as far as connect() on its UDP socket
			 * and reports musl's
			 *     nslookup: can't connect to remote host (127.0.0.1): Function not implemented
			 * which is the honest post-bind failure -- the adapter answered
			 * bind, and nothing in Node can carry the query. */
			check(/bad address|SERVFAIL|server can't find|network|timed out|No route|sendto|recvfrom|poll|Connection refused|can't connect to remote host|Function not implemented/i.test(out),
				'nslookup: expected a DNS/network error after bind, got: ' +
				JSON.stringify(out.trim().slice(0, 200)));
			notes.push('nslookup: the guest runtime forwarded bind(49) and the adapter answered ' +
				`it (${answered} call(s)); the remaining failure is the DNS/relay path ` +
				'(no relay in Node: the control socket keeps connect/sendto/recvfrom at -ENOSYS).');
		} else {
			/* The shipped guest runtime's allowlist has no BIND case, so the
			 * call dies inside the guest wasm before linux.syscall.  This is a
			 * guest-side gap, not an adapter failure: prove it and say so. */
			check(/bind: Function not implemented/.test(out),
				'nslookup: expected either an adapter-answered bind or the guest ' +
				'runtime\'s ENOSYS; output was: ' + JSON.stringify(out.trim().slice(0, 200)));
			check(!r.trap, 'nslookup: trapped instead of failing in bind');
			notes.push('nslookup: bind(49) never reached the adapter (stats.syscalls.bind=0, ' +
				'socket=' + socketCalls + ') - the shipped guest runtime (x64lang ' +
				'__x64_syscall) has no X64_NR_BIND case and returns -ENOSYS itself. ' +
				'The adapter side is implemented and proven by the dispatch cases; ' +
				'apply tools/x64lang/x4f-socket-names.patch and rebuild the guest to ' +
				'see nslookup get past bind.');
		}
		console.log(`[nslookup] ${r.elapsed}ms rc=${r.rc} adapterBind=${answered} ` +
			'socket=' + socketCalls + ' out=' + JSON.stringify((out || '').trim().slice(0, 160)));
	}
}

/* 4. nc 1.1.1.1 80: the control from the live report, no relay in Node */
{
	const r = runCase('nc80');
	results.push({ name: 'nc80', elapsed: r.elapsed, rc: r.rc, out: r.out });
	if (r.timedOut || r.error) {
		failures.push('nc80: ' + r.error);
	} else {
		const out = r.out || '';
		const stats = r.stats || {};
		check(!r.trap, 'nc80: trapped: ' + r.trap);
		check((stats.traps || []).length === 0,
			'nc80: adapter recorded traps ' + JSON.stringify(stats.traps));
		/* There is no relay in Node: the socket() must fail honestly, and the
		 * guest must not print anything that suggests the adapter invented a
		 * connection. */
		check(!/connected|1\.1\.1\.1:80 is open|HTTP\//i.test(out),
			'nc80: reported a connection that cannot exist without a relay: ' +
			JSON.stringify(out.trim().slice(0, 200)));
		console.log(`[nc80] ${r.elapsed}ms rc=${r.rc} out=` +
			JSON.stringify((out || '').trim().slice(0, 160)));
	}
}

/* 5. neighbouring suites, as regressions */
if (process.env.SKIP_REGRESSIONS === '1') {
	notes.push('regressions skipped (SKIP_REGRESSIONS=1)');
} else {
	for (const suite of ['check-top-ifconfig-node.mjs', 'smoke-pipe2-node.mjs']) {
		const started = Date.now();
		const res = spawnSync(process.execPath,
			[path.join(HERE, suite)], {
				timeout: Math.max(CASE_TIMEOUT_MS, 180000),
				encoding: 'utf8',
				env: { ...process.env, GUEST },
				maxBuffer: 32 * 1024 * 1024,
			});
		const elapsed = Date.now() - started;
		const text = (res.stdout || '') + (res.stderr || '');
		check(res.status === 0 && !(res.error && res.error.code === 'ETIMEDOUT'),
			`regression ${suite} failed (status=${res.status}): ` + text.slice(-800));
		console.log(`[regression ${suite}] ${elapsed}ms status=${res.status}`);
	}
}

console.log('guest=' + GUEST);
console.log('c6os=' + C6OS);
for (const r of results) {
	const out = (r.out || '').replace(/\n/g, '\\n');
	console.log(`[${r.name}] ${r.elapsed}ms rc=${r.rc} out=${JSON.stringify(out.slice(0, 240))}`);
}
if (notes.length) {
	console.log('NOTES (layer-by-layer, so a green run is not mistaken for "nslookup works"):');
	for (const n of notes) console.log('  - ' + n);
}
if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: adapter bind/getsockname/getpeername, nslookup layer diagnosis, ' +
		'nc control and the neighbouring suites');
}