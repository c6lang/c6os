#!/usr/bin/env node
/*
 * check-sockopt-node.mjs — setsockopt(2) on the SOL_SOCKET options every
 * guest listener sets first, measured on the shipped adapter + kernel.
 *
 * THE BUG THIS PINS
 *   A guest that wants to listen starts with the call every server makes:
 *
 *       setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one)
 *
 *   and got -92 (ENOPROTOOPT) back.  Two layers met here:
 *
 *     - web/x64-alpine/web/adapter.mjs forwarded the call unchanged into the
 *       kernel (kernelCall(54, ...)), as it does for every socket option;
 *     - the kernel's own validation (abi/wasm-linux/wasm_linux_abi.c6,
 *       lx_setsockopt) knows only the four options the relay can really apply
 *       -- SOL_SOCKET/SO_KEEPALIVE, IPPROTO_TCP/TCP_NODELAY,
 *       SOL_SOCKET/SO_RCVTIMEO, SO_SNDTIMEO -- and answers everything else
 *       -ENOPROTOOPT.
 *
 *   So the very first socket option of a "start a server" path failed, and the
 *   guest reported it as `Protocol not available` / `起服务端失败` before
 *   bind(2) was ever reached.  Real Linux accepts this whole option list on a
 *   plain unconnected socket; this suite measures that in the image the
 *   firmware is built from (alpine:3.22-uya) and requires the guest to answer
 *   the same.
 *
 * WHAT THE ADAPTER NOW OWNS (adapter.mjs, sysSetsockopt)
 *   Five SOL_SOCKET options are answered host-side with Linux's own return
 *   value and Linux's own argument checks (optlen < sizeof(int) -> -EINVAL,
 *   bad optval -> -EFAULT), because "accepted" is the true statement about
 *   this host: SO_REUSEADDR(2), SO_REUSEPORT(15), SO_SNDBUF(7), SO_RCVBUF(8),
 *   SO_BROADCAST(6).  See the comment block above sysSetsockopt for the reason
 *   per option.  Everything the host does NOT own keeps the kernel's answer:
 *   unknown optnames and SO_LINGER / SO_RCVLOWAT / SO_SNDLOWAT / SO_OOBINLINE
 *   / SO_DONTROUTE stay -ENOPROTOOPT rather than being swallowed, and
 *   SO_KEEPALIVE / TCP_NODELAY / the two timeouts still go down the kernel
 *   path to the bridge.
 *
 * WHAT THIS SUITE DRIVES
 *   `dispatchRelay` / `dispatchNoRelay` call the adapter's exported
 *   `linux.syscall` import -- the exact entry the guest runtime calls -- with
 *   the real c6os kernel and the real adapter, plus a FakeRelay of the shape
 *   createNetBridge() returns.  The guest wasm is loaded (the adapter will not
 *   boot without it) but the guest program is not run: the shipped busybox has
 *   no listener applet (its `nc` build has no -l, and httpd/telnetd are not
 *   compiled in), so there is no guest command that would reach the option
 *   anyway.  The dispatch is the layer that answered -92 and it is what the
 *   fix changes.
 *
 * THE BOUNDARY THIS SUITE ALSO PINS (so a green run is not over-read)
 *   listen(50)/accept(43) stay -ENOSYS for a socket fd: the relay protocol is
 *   client-only (web/x64-alpine/web/net-bridge.mjs has no listen command), so
 *   there is no server side to fake, and the guest runtime's own syscall
 *   allowlist does not forward them yet (tools/x64lang/x4f-socket-names.patch).
 *   Docker answers 0 for the same calls; that divergence is reported by the
 *   docker stage below as a NOTE, not hidden.  bind(49) + getsockname(51) do
 *   work and are asserted here.
 *
 * DOCKER PARITY
 *   When `gcc` and the image `alpine:3.22-uya` are both available, the same
 *   option list is compiled into a static probe and run *inside the image*, and
 *   every value must equal both Linux's documented answer and what the guest
 *   dispatch returned.  Without gcc/docker/image the stage prints a skip note;
 *   the guest assertions do not depend on it.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-sockopt-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node ...
 *   SOCKOPT_IMAGE=alpine:3.22-uya   image used for the parity stage
 *   SKIP_DOCKER=1                   skip the parity stage explicitly
 *
 * Success ends with exactly:
 * PASS: setsockopt(SO_REUSEADDR/...) answered 0 on the guest, unknown options
 *       still -ENOPROTOOPT, docker parity
 */
import fs from 'node:fs';
import os from 'node:os';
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
const DOCKER_IMAGE = process.env.SOCKOPT_IMAGE || 'alpine:3.22-uya';
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);

/* Negative errno values as the guest sees them. */
const ERR = {
	EBADF: -9, EFAULT: -14, EINVAL: -22, ENOSYS: -38,
	ENOPROTOOPT: -92,
};
const AF_INET = 2;
const SOL_SOCKET = 1;
const IPPROTO_TCP = 6;
const EPHEMERAL_BASE = 40000;
const EPHEMERAL_SPAN = 20000;

/* The measured contract, in one place: [label, level, optname, optlen, want].
 * `want` is what Linux answers on a fresh unconnected socket (measured in
 * alpine:3.22-uya by the docker stage) and what the guest dispatch must now
 * answer too.  sockoptProbeSource() below is the C mirror of this table. */
const OPTIONS = [
	['SO_REUSEADDR', SOL_SOCKET, 2, 4, 0],
	['SO_REUSEPORT', SOL_SOCKET, 15, 4, 0],
	['SO_SNDBUF', SOL_SOCKET, 7, 4, 0],
	['SO_RCVBUF', SOL_SOCKET, 8, 4, 0],
	['SO_BROADCAST', SOL_SOCKET, 6, 4, 0],
	/* Already on the kernel's own allowlist: these must keep working. */
	['SO_KEEPALIVE', SOL_SOCKET, 9, 4, 0],
	['TCP_NODELAY', IPPROTO_TCP, 1, 4, 0],
	/* Controls: the fix must not become "always 0". */
	['SO_BOGUS', SOL_SOCKET, 12345, 4, ERR.ENOPROTOOPT],
	['REUSEADDR_LEN0', SOL_SOCKET, 2, 0, ERR.EINVAL],
	['REUSEADDR_LEN2', SOL_SOCKET, 2, 2, ERR.EINVAL],
];

/* -------------------------------------------------------------------------
 * Child mode: boot the adapter once and print one JSON result.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);

	class IdleTty {
		read() { return new Uint8Array(0); }
		readInto() { return 0; }
		poll() { return 0; }
		pollWait() { return 0; }
		write(bytes) { return bytes.length; }
		setTermios() {}
		windowSize() { return { cols: 100, rows: 30 }; }
	}

	/* The exact shape createNetBridge() returns for `net` (net-bridge.mjs),
	 * recorded so the test can tell the two socket kinds apart. */
	class FakeRelay {
		constructor() { this.calls = []; }
		socket(fd) { this.calls.push({ op: 'socket', fd }); return fd; }
		bind(fd, host, port) {
			this.calls.push({ op: 'bind', fd, host, port });
			return 0;
		}
		connect(fd, host, port) {
			this.calls.push({ op: 'connect', fd, host, port });
			return 0;
		}
		send() { return 0; }
		recv() { return { n: 0, eof: true }; }
		sendto() { return 0; }
		recvfrom() { return { n: 0 }; }
		close(fd) { this.calls.push({ op: 'close', fd }); return 0; }
		getsockopt() { return 0; }
		poll() { return 0; }
	}

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blobName = manifest.blob || 'image.bin';
	const blob = fs.readFileSync(path.join(IMAGE_DIR, blobName));
	const relay = new FakeRelay();

	const boot = (net) => createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty: new IdleTty(),
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		net,
		log: () => {},
	});

	/* Options on a relay socket: the case the -92 blocked. */
	async function dispatchRelay() {
		const rt = await boot(relay);
		const mem = rt.guestMemory.buffer;
		const size = mem.byteLength;
		const VAL = size - 512;
		const SA = size - 384;
		const LENP = size - 256;
		const view = () => new DataView(rt.guestMemory.buffer);
		const bytes = () => new Uint8Array(rt.guestMemory.buffer);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr),
			...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		view().setInt32(VAL, 1, true);          /* &one = 1 */

		const results = {};
		const expect = (key, got, want) => {
			results[key] = { got, want, ok: got === want };
		};

		const fd = call(41, AF_INET, 2, 0);     /* SOCK_STREAM through the kernel */
		results.socket = { got: fd, want: '>=3', ok: fd >= 3 };
		results.relaySocket = {
			got: rt._isControlSocket(fd), want: false,
			ok: !rt._isControlSocket(fd) && !!rt.socketHost && rt.socketHost.has(fd),
		};

		for (const [label, level, opt, len, want] of OPTIONS) {
			expect(label, call(54, fd, level, opt, VAL, len), want);
		}
		/* Linux's own argument checks, not a blanket success. */
		expect('reuseaddrNullOptval', call(54, fd, SOL_SOCKET, 2, 0, 4), ERR.EFAULT);
		expect('reuseaddrOutOfRange',
			call(54, fd, SOL_SOCKET, 2, size + 64, 4), ERR.EFAULT);
		expect('reuseaddrNonSocket', call(54, 1, SOL_SOCKET, 2, VAL, 4), ERR.EBADF);
		/* Documented boundary: the options the relay cannot honour keep the
		 * kernel's answer instead of a fabricated 0. */
		expect('so_linger', call(54, fd, SOL_SOCKET, 13, VAL, 4), ERR.ENOPROTOOPT);
		expect('so_rcvlowat', call(54, fd, SOL_SOCKET, 18, VAL, 4), ERR.ENOPROTOOPT);

		/* bind + getsockname still work, and the named port is real. */
		view().setUint16(SA, AF_INET, true);
		view().setUint16(SA + 2, 0, false);
		bytes().set([127, 0, 0, 1], SA + 4);
		expect('bind', call(49, fd, SA, 16), 0);
		view().setUint32(LENP, 128, true);
		expect('getsockname', call(51, fd, SA, LENP), 0);
		{
			const port = view().getUint16(SA + 2, false);
			const addr = [...bytes().subarray(SA + 4, SA + 8)].join('.');
			results.boundName = {
				got: `${addr}:${port}`,
				want: `127.0.0.1:${EPHEMERAL_BASE + (fd % EPHEMERAL_SPAN)}`,
				ok: addr === '127.0.0.1'
					&& port === EPHEMERAL_BASE + (fd % EPHEMERAL_SPAN),
			};
		}
		/* listen/accept: client-only relay, so -ENOSYS is the honest answer. */
		expect('listen', call(50, fd, 4), ERR.ENOSYS);
		expect('accept', call(43, fd, SA, LENP), ERR.ENOSYS);

		const stats = rt.stats();
		results.traps = {
			got: stats.traps.length, want: 0, ok: stats.traps.length === 0,
		};
		return { results, relayCalls: relay.calls };
	}

	/* The same options with no relay: the adapter's control socket keeps its
	 * documented -ENOSYS (there is no socket behind it to configure). */
	async function dispatchNoRelay() {
		const rt = await boot(null);
		const mem = rt.guestMemory.buffer;
		const VAL = mem.byteLength - 512;
		const view = () => new DataView(rt.guestMemory.buffer);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr),
			...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		view().setInt32(VAL, 1, true);

		const results = {};
		const expect = (key, got, want) => {
			results[key] = { got, want, ok: got === want };
		};
		const fd = call(41, AF_INET, 2, 0);
		results.controlFd = { got: rt._isControlSocket(fd), want: true,
			ok: rt._isControlSocket(fd) === true };
		expect('controlReuseaddr', call(54, fd, SOL_SOCKET, 2, VAL, 4), ERR.ENOSYS);
		expect('nonSocketReuseaddr', call(54, 1, SOL_SOCKET, 2, VAL, 4), ERR.EBADF);
		const stats = rt.stats();
		results.traps = {
			got: stats.traps.length, want: 0, ok: stats.traps.length === 0,
		};
		return { results, relayCalls: [] };
	}

	const cases = { dispatchRelay, dispatchNoRelay };
	const run = cases[name];
	if (!run) {
		process.stdout.write('@@CASE@@' +
			JSON.stringify({ error: 'unknown case ' + name }) + '\n');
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
 * Parent mode.
 * ---------------------------------------------------------------------- */
const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath,
		[fileURLToPath(import.meta.url), '--case', name], {
			timeout: CASE_TIMEOUT_MS,
			encoding: 'utf8',
			env: { ...process.env, GUEST },
			maxBuffer: 16 * 1024 * 1024,
		});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return {
			name, elapsed, timedOut: true,
			error: 'timed out after ' + CASE_TIMEOUT_MS + 'ms',
		};
	}
	if (!line) {
		return {
			name, elapsed,
			error: 'no case result (rc=' + res.status + '): ' + text.slice(-2000),
		};
	}
	return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

/* The C mirror of OPTIONS; only the parity rows, in the same order. */
function sockoptProbeSource() {
	return `#include <stdio.h>
#include <errno.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <unistd.h>
static void probe(int fd, const char *label, int level, int opt,
                  const void *val, unsigned len) {
	int r = setsockopt(fd, level, opt, val, len);
	printf("%s=%d\\n", label, r < 0 ? -errno : 0);
}
int main(void) {
	int one = 1;
	int fd = socket(AF_INET, SOCK_STREAM, 0);
	if (fd < 0) { perror("socket"); return 1; }
	probe(fd, "SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR, &one, 4);
	probe(fd, "SO_REUSEPORT", SOL_SOCKET, SO_REUSEPORT, &one, 4);
	probe(fd, "SO_SNDBUF", SOL_SOCKET, SO_SNDBUF, &one, 4);
	probe(fd, "SO_RCVBUF", SOL_SOCKET, SO_RCVBUF, &one, 4);
	probe(fd, "SO_BROADCAST", SOL_SOCKET, SO_BROADCAST, &one, 4);
	probe(fd, "SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE, &one, 4);
	probe(fd, "TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY, &one, 4);
	probe(fd, "SO_BOGUS", SOL_SOCKET, 12345, &one, 4);
	probe(fd, "REUSEADDR_LEN0", SOL_SOCKET, SO_REUSEADDR, &one, 0);
	probe(fd, "REUSEADDR_LEN2", SOL_SOCKET, SO_REUSEADDR, &one, 2);
	/* bind/listen/accept in the same image: what the guest cannot do yet. */
	{
		struct sockaddr_in sa;
		int ls = socket(AF_INET, SOCK_STREAM, 0);
		sa.sin_family = AF_INET;
		sa.sin_port = 0;
		sa.sin_addr.s_addr = 0x0100007f; /* 127.0.0.1 */
		printf("bind=%d\\n", bind(ls, (struct sockaddr *)&sa, sizeof sa));
		printf("listen=%d\\n", listen(ls, 4));
	}
	return 0;
}
`;
}

/* Run the option list inside DOCKER_IMAGE and return {label: value} or null. */
function dockerProbe() {
	if (process.env.SKIP_DOCKER === '1') {
		notes.push('docker parity skipped (SKIP_DOCKER=1)');
		return null;
	}
	const image = spawnSync('docker',
		['image', 'inspect', '--format', '{{.Id}}', DOCKER_IMAGE],
		{ encoding: 'utf8', timeout: 20000 });
	if (image.error || image.status !== 0) {
		const why = String((image.stderr || image.error || '').trim()
			.split('\n')[0] || 'no docker');
		notes.push(`docker parity skipped: image ${DOCKER_IMAGE} ` +
			`not available (${why})`);
		return null;
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-sockopt-'));
	const src = path.join(tmp, 'probe.c');
	const bin = path.join(tmp, 'probe');
	fs.writeFileSync(src, sockoptProbeSource());
	const build = spawnSync('gcc', ['-static', '-O1', '-o', bin, src],
		{ encoding: 'utf8', timeout: 60000 });
	if (build.error || build.status !== 0) {
		const why = String((build.stderr || build.error || '').trim()
			.split('\n')[0] || 'no gcc');
		notes.push(`docker parity skipped: gcc cannot build the static ` +
			`probe (${why})`);
		return null;
	}
	const run = spawnSync('docker',
		['run', '--rm', '-v', `${tmp}:/probe:ro`, DOCKER_IMAGE, '/probe/probe'],
		{ encoding: 'utf8', timeout: 60000 });
	const text = (run.stdout || '') + (run.stderr || '');
	if (run.error || run.status !== 0) {
		notes.push(`docker parity skipped: probe run failed ` +
			`(status=${run.status}): ` + text.trim().slice(-200));
		return null;
	}
	const values = {};
	for (const line of text.split('\n')) {
		const at = line.indexOf('=');
		if (at <= 0) continue;
		const value = Number(line.slice(at + 1));
		if (Number.isFinite(value)) values[line.slice(0, at)] = value;
	}
	notes.push(`docker parity measured in ${DOCKER_IMAGE} ` +
		`(${Object.keys(values).length} probes): ` +
		OPTIONS.map(([label]) => `${label}=${values[label]}`).join(' '));
	notes.push('docker answers bind=0 listen=0 for the same image; the guest ' +
		'answers listen -ENOSYS because the relay protocol is client-only ' +
		'(see the header), so only the option rows are compared.');
	return values;
}

/* ---- parent: the two dispatch cases ------------------------------------ */
const guestValues = {};
for (const name of ['dispatchRelay', 'dispatchNoRelay']) {
	const r = runCase(name);
	if (r.timedOut || r.error) {
		failures.push(`${name}: ${r.error}`);
		console.log(`[${name}] FAIL ${r.error}`);
		continue;
	}
	let passed = 0;
	for (const [key, got] of Object.entries(r.results || {})) {
		if (!got || got.ok !== true) {
			failures.push(`${name}.${key}: got ${JSON.stringify(got && got.got)}` +
				`, want ${JSON.stringify(got && got.want)}`);
		} else {
			passed += 1;
		}
		if (name === 'dispatchRelay' && got && typeof got.got === 'number') {
			guestValues[key] = got.got;
		}
	}
	const total = Object.keys(r.results || {}).length;
	console.log(`[${name}] ${r.elapsed}ms ${passed}/${total}` +
		' checks ok' + (r.relayCalls && r.relayCalls.length
			? ` relay=${JSON.stringify(r.relayCalls)}` : ''));
}
const reuse = guestValues.SO_REUSEADDR;
if (reuse !== undefined) {
	console.log(`[reuseaddr] setsockopt(SOL_SOCKET, SO_REUSEADDR) -> ${reuse}` +
		(reuse === 0 ? ' (accepted)'
			: ` (${reuse === -92 ? 'ENOPROTOOPT' : 'refused'})`));
}

/* ---- parent: docker parity -------------------------------------------- */
const dockerValues = dockerProbe();
if (dockerValues) {
	for (const [label, , , , want] of OPTIONS) {
		const got = dockerValues[label];
		check(got === want,
			`docker.${label}: ${DOCKER_IMAGE} answered ${got}, Linux row says ${want}`);
		check(guestValues[label] === got,
			`docker.${label}: guest answered ${JSON.stringify(guestValues[label])}` +
			` but ${DOCKER_IMAGE} answered ${got}`);
	}
}

if (notes.length) {
	console.log('NOTES:');
	for (const n of notes) console.log('  - ' + n);
}
if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: setsockopt(SO_REUSEADDR/...) answered 0 on the guest, ' +
		'unknown options still -ENOPROTOOPT' +
		(dockerValues ? ', docker parity' : ' (docker parity skipped)'));
}