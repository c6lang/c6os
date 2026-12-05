/*
 * net-sync-worker.mjs -- the worker half of the synchronous TCP relay that
 * check-wget-tls-node.mjs feeds to the page adapter as `options.net`.
 *
 * Why this exists
 * ---------------
 * The adapter's network imports are synchronous by contract (SocketHost calls
 * net.send()/net.recv() from inside a guest syscall, and the guest is inside
 * wasm), so the only way to give a Node test *real* TCP is to keep the event
 * loop that owns the sockets on another thread and block the test thread on a
 * SharedArrayBuffer.  The browser page does exactly this through
 * web/x64-alpine/web/net-bridge.mjs + net-worker.bundle.js (a WebSocket
 * relay); node:net has no browser Worker global, so this is the Node-side
 * equivalent for tests: real node:net sockets in a worker_threads worker, one
 * request/response slot in shared memory.
 *
 * The protocol is deliberately tiny and self-describing:
 *
 *   Int32 header (indices below), then a request area and a response area:
 *     DATA          [0 .. A0)      metadata JSON (fd/host/port/lengths)
 *                   [A0 .. A0+A1)  request payload (send bytes)
 *     RES           [0 .. RESLEN)  response payload (received bytes)
 *
 *   main thread: build header + payload, Atomics.store(SEQ, seq), notify,
 *                then block in Atomics.wait(ACK, seq) until the worker answers.
 *   worker:      block in Atomics.wait(SEQ, last) while idle, handle exactly one
 *                command (awaiting real socket I/O when it must), write RET /
 *                RESLEN / FLAGS, Atomics.store(ACK, seq), notify.
 *
 * Nothing here fabricates a result: a command that cannot complete returns the
 * errno of the real socket operation (`RET < 0`), and a read that times out
 * reports 0 with the timeout flag set.
 */
import net from 'node:net';
import { workerData } from 'node:worker_threads';

const { sab } = workerData;
const I = new Int32Array(sab);
const B = new Uint8Array(sab);

export const IDX = Object.freeze({
	SEQ: 0, ACK: 1, KIND: 2, RET: 3, RESLEN: 4, A0: 5, A1: 6, A2: 7, A3: 8,
	FLAGS: 9,
});
const DATA = 128;
const REQ_CAP = 64 * 1024;
const RES_CAP = 256 * 1024;
const RES = DATA + REQ_CAP;

export const CMD = Object.freeze({
	OPEN: 1, CONNECT: 2, SEND: 3, RECV: 4, CLOSE: 5, POLL: 6, GETSOCKOPT: 7,
	STATS: 8, SHUTDOWN: 9,
});
export const FLAG = Object.freeze({ EOF: 1, TIMEOUT: 2 });

/* Linux errno values the socket layer reports (negative, as the adapter uses). */
const E = { EBADF: -9, EAGAIN: -11, ENOMEM: -12, EFAULT: -14, ETIMEDOUT: -110,
	ECONNREFUSED: -111, EAFNOSUPPORT: -97, ENOTCONN: -107, EIO: -5 };

const socks = new Map();   /* fd -> peer record */
let lastSeq = 0;

const meta = () => {
	const n = I[IDX.A0] | 0;
	if (n <= 0 || n > REQ_CAP) return {};
	try {
		return JSON.parse(Buffer.from(B.subarray(DATA, DATA + n)).toString('utf8'));
	} catch {
		return {};
	}
};
const payload = () => {
	const off = DATA + (I[IDX.A0] | 0);
	const n = I[IDX.A1] | 0;
	if (n <= 0) return Buffer.alloc(0);
	return Buffer.from(B.subarray(off, off + Math.min(n, REQ_CAP - (I[IDX.A0] | 0))));
};
const putRes = (buf) => {
	const n = Math.min(buf.length, RES_CAP);
	B.set(buf.subarray(0, n), RES);
	I[IDX.RESLEN] = n;
};

function peerOf(fd) {
	const p = socks.get(fd | 0);
	if (!p) throw Object.assign(new Error('bad fd'), { errno: E.EBADF });
	return p;
}

/* A fresh record: the socket is created here (not on OPEN) so a connect() the
 * guest never makes costs nothing, and every record carries its own receive
 * queue, EOF and error state. */
function ensurePeer(fd) {
	let p = socks.get(fd | 0);
	if (!p) {
		p = { fd: fd | 0, sock: null, chunks: [], buffered: 0, eof: false,
			error: 0, connected: false, stats: { sent: 0, received: 0 } };
		socks.set(fd | 0, p);
	}
	return p;
}

function attach(p) {
	if (p.sock) return p.sock;
	const s = new net.Socket();
	s.setNoDelay(true);
	s.on('data', (buf) => {
		p.chunks.push(buf);
		p.buffered += buf.length;
		p.stats.received += buf.length;
		p.wake?.();
	});
	s.on('end', () => { p.eof = true; p.wake?.(); });
	s.on('close', () => { p.eof = true; p.wake?.(); });
	s.on('error', (err) => {
		p.error = -(err && typeof err.errno === 'number' ? Math.abs(err.errno) : 5);
		if (!p.error) p.error = E.EIO;
		p.eof = true;
		p.wake?.();
	});
	p.sock = s;
	return s;
}

/* One-shot waker: resolves on the next socket event or after `ms`. */
function newWaker() {
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	return { promise, resolve };
}

async function waitFor(p, ms) {
	const w = newWaker();
	p.wake = w.resolve;
	let timer = null;
	if (ms >= 0) timer = setTimeout(w.resolve, ms);
	try {
		await w.promise;
	} finally {
		if (timer) clearTimeout(timer);
		p.wake = null;
	}
}

function drain(p, max) {
	if (p.buffered === 0) return Buffer.alloc(0);
	const out = Buffer.allocUnsafe(Math.min(max, p.buffered));
	let off = 0;
	while (off < out.length && p.chunks.length > 0) {
		const head = p.chunks[0];
		const n = Math.min(head.length, out.length - off);
		head.copy(out, off, 0, n);
		off += n;
		if (n === head.length) p.chunks.shift();
		else p.chunks[0] = head.subarray(n);
	}
	p.buffered -= off;
	return out.subarray(0, off);
}

async function handle(kind) {
	const m = meta();
	switch (kind) {
		case CMD.OPEN:
			/* AF_INET/AF_INET6 stream only: this relay is a real TCP client. */
			if (!(m.domain === 2 || m.domain === 10) || (m.type & 0xff) !== 1) {
				return E.EAFNOSUPPORT;
			}
			ensurePeer(m.fd);
			return m.fd | 0;
		case CMD.CONNECT: {
			const p = ensurePeer(m.fd);
			const s = attach(p);
			const ok = await new Promise((resolve) => {
				const onErr = (err) => {
					p.error = -(err && typeof err.errno === 'number'
						? Math.abs(err.errno) : 111);
					p.eof = true;
					resolve(false);
				};
				s.once('error', onErr);
				s.connect({ host: m.host, port: m.port | 0 }, () => {
					s.removeListener('error', onErr);
					p.connected = true;
					resolve(true);
				});
			});
			return ok ? 0 : (p.error || E.ECONNREFUSED);
		}
		case CMD.SEND: {
			const p = peerOf(m.fd);
			const data = payload();
			if (!p.sock || p.sock.destroyed) return E.ENOTCONN;
			p.sock.write(data);
			p.stats.sent += data.length;
			return data.length;
		}
		case CMD.RECV: {
			const p = peerOf(m.fd);
			const max = Math.max(1, m.max | 0);
			const timeoutMs = m.timeoutMs === undefined ? 30000 : (m.timeoutMs | 0);
			if (p.buffered === 0 && !p.eof && p.error === 0) {
				await waitFor(p, timeoutMs);
			}
			const chunk = drain(p, max);
			putRes(chunk);
			if (chunk.length === 0) {
				if (p.error !== 0) return p.error;
				if (p.eof) { I[IDX.FLAGS] = FLAG.EOF; return 0; }
				I[IDX.FLAGS] = FLAG.TIMEOUT;
				return 0;
			}
			return chunk.length;
		}
		case CMD.CLOSE: {
			const p = socks.get(m.fd | 0);
			if (!p) return 0;
			socks.delete(m.fd | 0);
			if (p.sock) {
				try { p.sock.destroy(); } catch { /* already gone */ }
			}
			return 0;
		}
		case CMD.POLL: {
			const p = peerOf(m.fd);
			const events = m.events | 0;
			const timeoutMs = m.timeoutMs === undefined ? -1 : (m.timeoutMs | 0);
			const budget = timeoutMs < 0 ? 15000 : timeoutMs;
			if (p.buffered === 0 && !p.eof && p.error === 0 && budget > 0) {
				await waitFor(p, budget);
			}
			let rev = 0;
			if (p.buffered > 0) rev |= 0x1;             /* POLLIN */
			else if (p.eof) rev |= 0x1 | 0x10;          /* POLLIN|POLLHUP */
			if (p.error !== 0) rev |= 0x8;              /* POLLERR */
			if (events & 0x4) rev |= 0x4;               /* POLLOUT, always */
			return rev;
		}
		case CMD.GETSOCKOPT: {
			const p = peerOf(m.fd);
			/* SO_ERROR is the only one the kernel forwards; the worker owns it. */
			return p.error === 0 ? 0 : p.error;
		}
		case CMD.STATS: {
			const out = {};
			for (const [fd, p] of socks) {
				out[fd] = { connected: p.connected, eof: p.eof, error: p.error,
					buffered: p.buffered, ...p.stats };
			}
			const json = Buffer.from(JSON.stringify(out));
			putRes(json);
			return json.length;
		}
		default:
			return E.EIO;
	}
}

/* The worker blocks only while idle; a command may await real socket I/O. */
for (;;) {
	const seq = Atomics.load(I, IDX.SEQ);
	if (seq === lastSeq) {
		Atomics.wait(I, IDX.SEQ, lastSeq, 1000);
		continue;
	}
	lastSeq = seq;
	const kind = I[IDX.KIND] | 0;
	I[IDX.RET] = 0;
	I[IDX.RESLEN] = 0;
	I[IDX.FLAGS] = 0;
	let ret;
	try {
		ret = await handle(kind);
	} catch (err) {
		ret = err && typeof err.errno === 'number' ? -Math.abs(err.errno) : E.EIO;
	}
	Atomics.store(I, IDX.RET, ret | 0);
	Atomics.store(I, IDX.ACK, seq);
	Atomics.notify(I, IDX.ACK);
	if (kind === CMD.SHUTDOWN) break;
}

for (const [, p] of socks) {
	try { p.sock?.destroy(); } catch { /* already gone */ }
}