#!/usr/bin/env node
/*
 * check-agent-net-node.mjs — the shipped uya-agent's *whole* network chain,
 * measured from inside the shipped x64 guest: guest DNS -> guest TCP -> guest
 * TLS (TOFU) -> HTTP 200, with nothing but local mock servers.
 *
 * WHY THIS EXISTS
 *   A live report ("请求失败（网络或 TLS 校验）" on the x64 page) was read as a
 *   missing network stack.  The diagnosis proved the opposite: with a working
 *   relay the agent's chain runs end to end, and the real failures were two
 *   adapter-side configuration bugs (schemeless --base-url rejected as
 *   HcBadUrl before any socket, and a baked dead loopback endpoint).  This
 *   gate pins the working chain so a future change cannot quietly regress it:
 *
 *     open("/etc/resolv.conf")            guest file read
 *     socket(41)  AF_INET SOCK_DGRAM      the resolver's UDP socket
 *     connect(42) 127.0.0.1:53            page DNS contract (UDP)
 *     sendto(44)/recvfrom(45)             DNS A -> 127.0.0.1 (answered here)
 *     socket(41)  AF_INET SOCK_STREAM     the endpoint's TCP socket
 *     connect(42) agent-net-probe.test:P  relayed to the mock HTTPS server
 *     setsockopt(54)                      the agent's TLS layer
 *     in-guest TLS handshake              TOFU pins the mock leaf
 *     send/recv                           POST /v1/responses -> HTTP 200
 *
 *   The syscall chain is read from the adapter's own `stats().syscalls`
 *   (counters keyed by number 41/42/44/45/54 -> name), and every relay/TLS/HTTP
 *   fact is measured: the relay records the real UDP-DNS and TCP connects, the
 *   HTTPS server records the request, and the agent prints the observed leaf
 *   SHA-256 and the HTTP status from inside the guest.
 *
 * CONTRACT FIDELITY
 *   The relay worker speaks the page test's synchronous SAB protocol
 *   (web/x64-alpine/tests/net-sync-worker.mjs layout) and the *page worker's*
 *   semantics for the same commands (web/x64-alpine/web/net-worker.bundle.js
 *   + net-bridge.mjs): a UDP socket only accepts port 53, `SENDTO` carries
 *   `[port BE][host NUL][payload]`, and `RECVFROM` returns
 *   `[port BE][host NUL][body]`.  DNS answers are built from the guest's own
 *   query bytes (same id/question) with an A record of 127.0.0.1, so no
 *   external resolver or network is contacted.  Nothing is fabricated: the
 *   TCP leg is a real socket to the real mock HTTPS server, and the TLS
 *   handshake is performed by the agent's own code, not by the host.
 *
 * NO PRIVATE KEY OR SECRET IS EMBEDDED: a throwaway CA + leaf are generated
 * under os.tmpdir() at run time and removed; the guest gets `sk-dummy`.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-agent-net-node.mjs
 * Env:
 *   REPO / DIST / GUEST / AGENT_GZ / C6OS   overrides, as in check-agent-argv
 *   LOG=1                                   echo the adapter log
 *
 * Success ends with exactly:
 * PASS: uya-agent net chain DNS -> TLS(TOFU leaf pinned) -> HTTP 200
 *       (socket 41 / connect 42 / sendto 44 / recvfrom 45 / setsockopt 54)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import net from 'node:net';
import { createHash, X509Certificate } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

/* ------------------------------------------------------------------------- */
/* Server half: this same file re-executed with --serve (a child process: the
 * parent thread parks inside wasm).  argv: --serve <state> <cert> <key> */
function serveMain(statePath, certPath, keyPath) {
	const body = JSON.stringify({
		id: 'c6os-net-gate', object: 'response', model: 'c6os-test-model',
		choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }],
	});
	const state = { port: 0, requests: [], errors: [] };
	const write = () => {
		const tmp = statePath + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(state));
		fs.renameSync(tmp, statePath);
	};
	const srv = https.createServer({
		cert: fs.readFileSync(certPath),
		key: fs.readFileSync(keyPath),
		minVersion: 'TLSv1.2',
		maxVersion: 'TLSv1.2',
	}, (req, res) => {
		let n = 0;
		req.on('data', (c) => { n += c.length; });
		req.on('end', () => {
			state.requests.push({
				method: req.method, url: req.url, bodyBytes: n,
				authorization: req.headers.authorization ? 'present' : 'absent',
			});
			write();
			res.writeHead(200, {
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(body),
			});
			res.end(body);
		});
	});
	srv.on('tlsClientError', (err) => {
		state.errors.push(String((err && err.message) || err));
		write();
	});
	srv.listen(0, '127.0.0.1', () => {
		state.port = srv.address().port;
		write();
	});
	process.on('SIGTERM', () => {
		try { srv.close(); } catch { /* gone */ }
		process.exit(0);
	});
	setInterval(() => {}, 1 << 30);
}

/* ------------------------------------------------------------------------- */
/* The synchronous relay protocol (same layout as net-sync-worker.mjs). */
const IDX = { SEQ: 0, ACK: 1, KIND: 2, RET: 3, RESLEN: 4, A0: 5, A1: 6, A2: 7, A3: 8, FLAGS: 9 };
const DATA = 128;
const REQ_CAP = 64 * 1024;
const RES_CAP = 256 * 1024;
const RES = DATA + REQ_CAP;
const CMD = { OPEN: 1, CONNECT: 2, SEND: 3, RECV: 4, CLOSE: 5, POLL: 6, GETSOCKOPT: 7, STATS: 8, SHUTDOWN: 9 };
const FLAG = { EOF: 1, TIMEOUT: 2 };
const E = {
	EBADF: -9, EAGAIN: -11, ENOMEM: -12, EFAULT: -14, EINVAL: -22,
	ENOTCONN: -107, ETIMEDOUT: -110, ECONNREFUSED: -111, EAFNOSUPPORT: -97, EIO: -5,
};

const DNS_A = [127, 0, 0, 1];

function dnsQuestionOf(query) {
	if (query.length < 12) return null;
	let at = 12;
	const labels = [];
	while (at < query.length) {
		const len = query[at];
		if (len === 0) { at += 1; break; }
		if ((len & 0xc0) === 0xc0) { at += 2; break; }
		labels.push(query.subarray(at + 1, at + 1 + len).toString('ascii'));
		at += 1 + len;
	}
	if (at + 4 > query.length) return null;
	return {
		name: labels.join('.'),
		qtype: query.readUInt16BE(at),
		qclass: query.readUInt16BE(at + 2),
		questionEnd: at + 4,
	};
}

/* The page bundle's buildDnsReply shape: same id, same question, one A RR.
 * A non-A query is answered with an empty NOERROR (the page does the same);
 * the gate only ever asks for A. */
function dnsReplyOf(query, q) {
	const out = Buffer.from(query.subarray(0, q.questionEnd));
	out.writeUInt16BE(0x8180, 2);          /* QR=1 RD=1 RA=1, rcode 0 */
	const answer = q.qtype === 1;
	out.writeUInt16BE(answer ? 1 : 0, 6);  /* ANCOUNT */
	if (!answer) return out;
	const rr = Buffer.alloc(16);
	rr.writeUInt16BE(0xc00c, 0);           /* name: pointer to the question */
	rr.writeUInt16BE(1, 2);                /* type A */
	rr.writeUInt16BE(1, 4);                /* class IN */
	rr.writeUInt32BE(60, 6);               /* TTL */
	rr.writeUInt16BE(4, 10);               /* RDLENGTH */
	rr.set(DNS_A, 12);
	return Buffer.concat([out, rr]);
}

/* The relay worker: real node:net for TCP, the page's UDP-DNS semantics for
 * port 53.  Runs in a worker_threads worker because the guest blocks the
 * parent's only thread inside wasm. */
async function relayMain(sab) {
	const I = new Int32Array(sab);
	const B = new Uint8Array(sab);
	const socks = new Map();
	/* Sampled across the whole run, not read off the per-fd records: the
	 * guest closes both sockets before `rt.run()` returns, so a stats call at
	 * the end must still be able to state what really happened. */
	const summary = { dnsQueries: [], connects: [], tcpSent: 0, tcpReceived: 0 };
	let lastSeq = 0;

	const meta = () => {
		const n = I[IDX.A0] | 0;
		if (n <= 0 || n > REQ_CAP) return {};
		try { return JSON.parse(Buffer.from(B.subarray(DATA, DATA + n)).toString('utf8')); } catch { return {}; }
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
	const peerOf = (fd) => {
		const p = socks.get(fd | 0);
		if (!p) throw Object.assign(new Error('bad fd'), { errno: E.EBADF });
		return p;
	};
	const ensurePeer = (fd) => {
		let p = socks.get(fd | 0);
		if (!p) {
			p = {
				fd: fd | 0, sock: null, chunks: [], buffered: 0, eof: false,
				error: 0, connected: false, kind: 'tcp', rx: [], peer: null,
				defaultDest: null, dns: false, dnsQueries: [], sent: 0, received: 0,
			};
			socks.set(fd | 0, p);
		}
		return p;
	};
	const attach = (p) => {
		if (p.sock) return p.sock;
		const s = new net.Socket();
		s.setNoDelay(true);
		s.on('data', (buf) => {
			p.chunks.push(buf);
			p.buffered += buf.length;
			p.received += buf.length;
			summary.tcpReceived += buf.length;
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
	};
	const waitFor = (p, ms) => new Promise((resolve) => {
		let timer = null;
		p.wake = resolve;
		if (ms >= 0) timer = setTimeout(resolve, ms);
		p.pendingWake = () => { if (timer) clearTimeout(timer); resolve(); };
	}).finally(() => { p.wake = null; });
	const drain = (p, max) => {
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
	};

	/* The page's recvfrom framing: [port BE][host NUL][body]. */
	const framePeer = (host, port, body) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(port >>> 0, 0);
		const hostBytes = Buffer.from(String(host) + '\0', 'utf8');
		return Buffer.concat([head, hostBytes, Buffer.from(body)]);
	};

	const answerDns = (p, query) => {
		const q = dnsQuestionOf(query);
		if (!q) return { err: E.EINVAL };
		p.dnsQueries.push({ name: q.name, qtype: q.qtype, qclass: q.qclass });
		summary.dnsQueries.push({ name: q.name, qtype: q.qtype, qclass: q.qclass });
		p.rx.push(dnsReplyOf(query, q));
		return { ret: query.length };
	};

	const closePeer = (fd) => {
		const p = socks.get(fd | 0);
		if (!p) return 0;
		socks.delete(fd | 0);
		if (p.sock) { try { p.sock.destroy(); } catch { /* gone */ } }
		return 0;
	};

	async function handle(kind) {
		const m = meta();
		switch (kind) {
			case CMD.OPEN: {
				const domain = m.domain | 0;
				const type = m.type & 0xff;
				if (!(domain === 2 || domain === 10) || (type !== 1 && type !== 2)) {
					return E.EAFNOSUPPORT;
				}
				const p = ensurePeer(m.fd);
				p.kind = type === 2 ? 'udp' : 'tcp';
				return m.fd | 0;
			}
			case CMD.CONNECT: {
				const p = ensurePeer(m.fd);
				summary.connects.push({
					fd: m.fd | 0, host: String(m.host || ''), port: m.port | 0,
					kind: p.kind,
				});
				if (p.kind === 'udp') {
					p.peer = { host: String(m.host || ''), port: m.port | 0 };
					p.dns = (m.port | 0) === 53;
					p.connected = true;
					return 0;
				}
				const s = attach(p);
				const ok = await new Promise((resolve) => {
					const onErr = (err) => {
						p.error = -(err && typeof err.errno === 'number' ? Math.abs(err.errno) : 111);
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
				if (p.kind === 'udp') {
					if (!(p.dns || (p.peer && p.peer.port === 53) ||
						(p.defaultDest && p.defaultDest.port === 53))) return E.EINVAL;
					return answerDns(p, data).ret;
				}
				if (!p.sock || p.sock.destroyed) return E.ENOTCONN;
				p.sock.write(data);
				p.sent += data.length;
				summary.tcpSent += data.length;
				return data.length;
			}
			case CMD.SENDTO: {
				/* The page contract (net-bridge.mjs): the request payload is
				 * [port BE][host NUL][data], and only port 53 is served. */
				const p = peerOf(m.fd);
				const req = payload();
				if (p.kind !== 'udp') return E.EINVAL;
				if (req.length < 5) return E.EINVAL;
				const port = req.readUInt32BE(0);
				let at = 4;
				while (at < req.length && req[at] !== 0) at += 1;
				const host = req.subarray(4, at).toString('utf8');
				const data = req.subarray(Math.min(at + 1, req.length));
				p.defaultDest = { host, port };
				if (port !== 53) return E.EINVAL;
				p.dns = true;
				return answerDns(p, data).ret;
			}
			case CMD.RECV: {
				const p = peerOf(m.fd);
				const max = Math.max(1, m.max | 0);
				if (p.kind === 'udp') {
					if (!p.rx.length) await waitFor(p, 300);
					if (!p.rx.length) return E.EAGAIN;
					const first = p.rx.shift();
					const n = Math.min(first.length, max);
					if (n < first.length) p.rx.unshift(first.subarray(n));
					const dest = p.peer || p.defaultDest || { host: '127.0.0.1', port: 53 };
					putRes(framePeer(dest.host, dest.port, first.subarray(0, n)));
					return n;
				}
				const timeoutMs = m.timeoutMs === undefined ? 30000 : (m.timeoutMs | 0);
				if (p.buffered === 0 && !p.eof && p.error === 0) await waitFor(p, timeoutMs);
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
			case CMD.CLOSE:
				return closePeer(m.fd);
			case CMD.POLL: {
				const p = peerOf(m.fd);
				const events = m.events | 0;
				const timeoutMs = m.timeoutMs === undefined ? -1 : (m.timeoutMs | 0);
				const budget = timeoutMs < 0 ? 15000 : timeoutMs;
				if (p.kind === 'udp') {
					if (!p.rx.length && budget > 0) await waitFor(p, Math.min(budget, 300));
					let rev = 0;
					if (p.rx.length) rev |= 0x1;
					if (events & 0x4) rev |= 0x4;
					return rev;
				}
				if (p.buffered === 0 && !p.eof && p.error === 0 && budget > 0) {
					await waitFor(p, budget);
				}
				let rev = 0;
				if (p.buffered > 0) rev |= 0x1;
				else if (p.eof) rev |= 0x1 | 0x10;
				if (p.error !== 0) rev |= 0x8;
				if (events & 0x4) rev |= 0x4;
				return rev;
			}
			case CMD.GETSOCKOPT: {
				const p = peerOf(m.fd);
				return p.error === 0 ? 0 : p.error;
			}
			case CMD.STATS: {
				const socketsOut = {};
				for (const [fd, p] of socks) {
					socketsOut[fd] = {
						kind: p.kind, connected: p.connected, eof: p.eof,
						error: p.error, buffered: p.buffered,
						dnsQueries: p.dnsQueries, sent: p.sent, received: p.received,
					};
				}
				const json = Buffer.from(JSON.stringify({
					sockets: socketsOut,
					dnsQueries: summary.dnsQueries,
					connects: summary.connects,
					tcpSent: summary.tcpSent,
					tcpReceived: summary.tcpReceived,
				}));
				putRes(json);
				return json.length;
			}
			default:
				return E.EIO;
		}
	}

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
		try { ret = await handle(kind); } catch (err) {
			ret = err && typeof err.errno === 'number' ? -Math.abs(err.errno) : E.EIO;
		}
		Atomics.store(I, IDX.RET, ret | 0);
		Atomics.store(I, IDX.ACK, seq);
		Atomics.notify(I, IDX.ACK);
		if (kind === CMD.SHUTDOWN) break;
	}
	for (const [, p] of socks) { try { p.sock?.destroy(); } catch { /* gone */ } }
}

/* ------------------------------------------------------------------------- */
/* Main thread: the synchronous client half of the same protocol. */
class SyncRelay {
	constructor() {
		this.sab = new SharedArrayBuffer(RES + RES_CAP);
		this.i32 = new Int32Array(this.sab);
		this.bytes = new Uint8Array(this.sab);
		this.worker = new Worker(new URL(import.meta.url), {
			workerData: { relaySab: this.sab },
		});
		this.worker.unref();
		this.calls = [];
	}
	_call(kind, meta, payloadBuf) {
		const I = this.i32;
		const json = Buffer.from(JSON.stringify(meta || {}), 'utf8');
		this.bytes.set(json, DATA);
		I[IDX.A0] = json.length;
		I[IDX.A1] = 0;
		if (payloadBuf && payloadBuf.length) {
			const off = DATA + json.length;
			const n = Math.min(payloadBuf.length, REQ_CAP - json.length);
			this.bytes.set(payloadBuf.subarray(0, n), off);
			I[IDX.A1] = n;
		}
		I[IDX.KIND] = kind;
		I[IDX.FLAGS] = 0;
		I[IDX.RET] = 0;
		I[IDX.RESLEN] = 0;
		const seq = (Atomics.load(I, IDX.SEQ) + 1) | 0;
		Atomics.store(I, IDX.SEQ, seq);
		Atomics.notify(I, IDX.SEQ);
		const deadline = Date.now() + 180000;
		for (;;) {
			const ack = Atomics.load(I, IDX.ACK);
			if (ack === seq) break;
			const left = deadline - Date.now();
			if (left <= 0) throw new Error('relay command ' + kind + ' timed out');
			Atomics.wait(I, IDX.ACK, ack, Math.min(left, 100));
		}
		const len = I[IDX.RESLEN] | 0;
		return {
			ret: I[IDX.RET] | 0,
			flags: I[IDX.FLAGS] | 0,
			bytes: len > 0 ? Buffer.from(this.bytes.subarray(RES, RES + len)) : Buffer.alloc(0),
		};
	}
	socket(fd, domain, type, protocol) {
		const ret = this._call(CMD.OPEN, { fd, domain, type, protocol }).ret;
		this.calls.push(['socket', fd, domain, type, ret]);
		return ret;
	}
	connect(fd, host, port) {
		const ret = this._call(CMD.CONNECT, { fd, host, port }).ret;
		this.calls.push(['connect', fd, host, port, ret]);
		return ret;
	}
	send(fd, data) {
		const ret = this._call(CMD.SEND, { fd }, data).ret;
		this.calls.push(['send', fd, data.length, ret]);
		return ret;
	}
	sendto(fd, data, host, port) {
		/* net-bridge.mjs request framing. */
		const hostBytes = Buffer.from(String(host || '') + '\0', 'utf8');
		const head = Buffer.alloc(4);
		head.writeUInt32BE(port >>> 0, 0);
		const req = Buffer.concat([head, hostBytes, Buffer.from(data)]);
		const ret = this._call(CMD.SENDTO, { fd }, req).ret;
		this.calls.push(['sendto', fd, host, port, data.length, ret]);
		return ret;
	}
	recv(fd, want) {
		const r = this._call(CMD.RECV, { fd, max: want, timeoutMs: 30000 });
		this.calls.push(['recv', fd, want, r.ret]);
		return { n: r.ret, bytes: r.bytes, eof: !!(r.flags & FLAG.EOF) };
	}
	recvfrom(fd, want) {
		const r = this._call(CMD.RECV, { fd, max: want, timeoutMs: 30000 });
		this.calls.push(['recvfrom', fd, want, r.ret]);
		if (r.ret <= 0) return { n: r.ret };
		/* net-bridge.mjs response framing: [port][host NUL][body]. */
		const port = r.bytes.readUInt32BE(0);
		let at = 4;
		while (at < r.bytes.length && r.bytes[at] !== 0) at += 1;
		return {
			n: r.ret,
			port,
			host: r.bytes.subarray(4, at).toString('utf8'),
			bytes: r.bytes.subarray(Math.min(at + 1, r.bytes.length)),
		};
	}
	close(fd) {
		const ret = this._call(CMD.CLOSE, { fd }).ret;
		this.calls.push(['close', fd, ret]);
		return ret;
	}
	getsockopt(fd, level, optname) {
		const ret = this._call(CMD.GETSOCKOPT, { fd, level, optname }).ret;
		this.calls.push(['getsockopt', fd, level, optname, ret]);
		return ret;
	}
	setsockopt() { return 0; }
	poll(fd, events, timeoutMs) {
		const ret = this._call(CMD.POLL, { fd, events, timeoutMs }).ret >>> 0;
		this.calls.push(['poll', fd, events, ret]);
		return ret;
	}
	stats() {
		const r = this._call(CMD.STATS, {});
		try { return JSON.parse(r.bytes.toString('utf8')); } catch { return {}; }
	}
	stop() {
		try { this._call(CMD.SHUTDOWN, {}); } catch { /* gone */ }
		return this.worker.terminate();
	}
}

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
		const b = this.read(len);
		dst.set(b, off);
		return b.length;
	}
	poll() { return this.pos < this.input.length ? 0x1 : 0; }
	pollWait() { return 0; }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	setTermios(buf) { this.termios = Buffer.from(buf); }
	windowSize() { return { cols: 120, rows: 40 }; }
	output() { return Buffer.concat(this.chunks).toString('utf8'); }
}

const stripAnsi = (s) => String(s || '')
	.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
	.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');

/* ------------------------------------------------------------------------- */
/* Throwaway PKI: one CA and one server leaf for the mock hostname.  A
 * CA-signed leaf is used deliberately -- it is the shape
 * check-agent-tls-policy-node.mjs already proves TOFU can pin from inside the
 * guest, so a self-signed leaf cannot make this gate fail for the wrong
 * reason.  Everything lives under os.tmpdir() and is removed. */
function sh(cmd, args, cwd) {
	return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function makePki(dir, host) {
	sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650',
		'-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=c6os net gate CA/O=c6os-test',
		'-addext', 'basicConstraints=critical,CA:TRUE',
		'-addext', 'keyUsage=critical,keyCertSign,cRLSign',
		'-addext', 'subjectKeyIdentifier=hash'], dir);
	sh('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key',
		'-out', 'leaf.csr', '-subj', '/CN=' + host], dir);
	const ext = path.join(dir, 'leaf.ext');
	fs.writeFileSync(ext, [
		'subjectAltName=DNS:' + host + ',IP:127.0.0.1',
		'basicConstraints=critical,CA:FALSE',
		'keyUsage=critical,digitalSignature,keyEncipherment',
		'extendedKeyUsage=serverAuth',
		'subjectKeyIdentifier=hash',
		'authorityKeyIdentifier=keyid,issuer',
		'',
	].join('\n'));
	sh('openssl', ['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
		'-CAcreateserial', '-days', '825', '-sha256', '-extfile', 'leaf.ext',
		'-out', 'leaf.pem'], dir);
	const leafPem = path.join(dir, 'leaf.pem');
	return {
		certPath: leafPem,
		keyPath: path.join(dir, 'leaf.key'),
		leafSha256: createHash('sha256')
			.update(new X509Certificate(fs.readFileSync(leafPem)).raw)
			.digest('hex'),
	};
}

async function startServer(pki, dir) {
	const statePath = path.join(dir, 'server.json');
	const child = spawn(process.execPath, [
		fileURLToPath(import.meta.url), '--serve', statePath, pki.certPath, pki.keyPath,
	], { stdio: ['ignore', 'inherit', 'inherit'] });
	const read = () => {
		try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
	};
	const deadline = Date.now() + 20000;
	let state = read();
	while (!state || !state.port) {
		if (Date.now() > deadline) {
			child.kill('SIGKILL');
			throw new Error('HTTPS mock server child never listened');
		}
		await new Promise((r) => setTimeout(r, 25));
		state = read();
	}
	let latest = state;
	return {
		port: state.port,
		seen() { latest = read() || latest; return latest; },
		async close() {
			child.kill('SIGTERM');
			await new Promise((r) => child.once('exit', r));
		},
	};
}

/* ------------------------------------------------------------------------- */
async function main() {
	const HERE = path.dirname(fileURLToPath(import.meta.url));
	const BASE = path.resolve(HERE, '..');
	const REPO = path.resolve(BASE, '..', '..');
	const GUEST = process.env.GUEST || path.join(BASE, 'build', 'busybox-sh-uya.wasm');
	const AGENT_GZ = process.env.AGENT_GZ || path.join(BASE, 'build', 'uya-agent-tui.wasm.gz');
	const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
	const IMAGE_DIR = path.join(BASE, 'image');

	for (const [name, file] of Object.entries({
		c6os: C6OS, guest: GUEST, agentGz: AGENT_GZ,
		imageManifest: path.join(IMAGE_DIR, 'manifest.json'),
		imageBlob: path.join(IMAGE_DIR, 'image.bin'),
	})) {
		if (!fs.existsSync(file)) {
			throw new Error('staged asset missing (' + name + '): ' + file +
				'\nrun: node tools/wasm-browser/build-x64-alpine.mjs --quiet');
		}
	}

	const HOST = 'agent-net-probe.test';
	const failures = [];
	const lines = [];
	const ok = (name, detail) => lines.push('ok   ' + name + (detail ? ' -- ' + detail : ''));
	const fail = (name, detail) => {
		failures.push(name + (detail ? ': ' + detail : ''));
		lines.push('FAIL ' + name + (detail ? ' -- ' + detail : ''));
	};
	const checkThat = (name, cond, detail) => (cond ? ok(name, detail) : fail(name, detail));
	const check = (name, got, want) => checkThat(
		name, JSON.stringify(got) === JSON.stringify(want),
		'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-agent-net-'));
	const pki = makePki(dir, HOST);
	const server = await startServer(pki, dir);
	let relay = null;
	let rt = null;
	let trap = null;

	try {
		const { createRuntime } = await import(
			pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
		const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);

		const agentBytes = gunzipSync(fs.readFileSync(AGENT_GZ));
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, 'image.bin'));

		const BASE_URL = 'https://' + HOST + ':' + server.port + '/v1';
		const command = 'uya-agent --probe --no-tui --no-dsh-config --no-save ' +
			'--api-key sk-dummy --tls-verify=tofu --base-url ' + BASE_URL;
		const tty = new ScriptedTty([command, 'true', 'exit', ''].join('\n'));
		relay = new SyncRelay();
		const logLines = [];
		const negatives = [];
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			agentWasm: agentBytes,
			agentWasmEncoding: 'gzip',
			agentWasmTransferBytes: fs.statSync(AGENT_GZ).size,
			tty,
			fs: new ImageFs(manifest, blob),
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin', 'TERM=xterm-256color'],
			net: relay,
			trace: true,
			log: (m) => {
				logLines.push(String(m));
				if (process.env.LOG) console.error(m);
				if (/^\[sys\] (socket|connect|sendto|recvfrom|setsockopt)\(/.test(m) &&
					/ = -\d+$/.test(m)) {
					negatives.push(String(m));
				}
			},
		});
		let rc = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.stack) || err);
		}
		const out = stripAnsi(tty.output());
		const stats = rt.stats();
		const runs = stats.moduleRuns || [];
		const workerStats = relay.stats();
		const srv = server.seen();
		const syscalls = stats.syscalls || {};

		/* ---- the agent's own transcript ---------------------------------- */
		console.log('transcript:\n' + out.trimEnd().split('\n').slice(-14).join('\n'));
		console.log('moduleRuns=' + JSON.stringify(
			runs.map((r) => ({ name: r.name, rc: r.rc, trap: r.trap }))));
		console.log('syscalls=' + JSON.stringify(Object.fromEntries(
			Object.entries(syscalls).filter(([k]) => /socket|connect|send|recv|setsockopt|poll|open/.test(k)))));
		console.log('relayCalls=' + JSON.stringify(relay.calls));
		console.log('workerStats=' + JSON.stringify(workerStats));
		console.log('httpsRequests=' + JSON.stringify(srv.requests));
		console.log('httpsErrors=' + JSON.stringify(srv.errors));
		console.log('negative socket syscalls=' + JSON.stringify(negatives));

		checkThat('shell rc', rc === 0, 'rc=' + rc + ' trap=' + (trap || 'none'));
		checkThat('no guest trap', !trap && !runs.some((r) => r.trap), trap || 'none');
		check('module runs', runs.length, 1);
		checkThat('agent exit code', runs.length === 1 && runs[0].rc === 0,
			JSON.stringify(runs.map((r) => r.rc)));

		/* ---- HTTP 200 from the mock HTTPS server ------------------------- */
		checkThat('probe HTTP status = 200', /probe: HTTP status = 200/.test(out),
			(out.match(/probe: HTTP status = \d+/) || ['(no status line)'])[0]);
		checkThat('probe POSTed /v1/responses',
			srv.requests.length === 1 && srv.requests[0].method === 'POST' &&
				srv.requests[0].url === '/v1/responses' && srv.requests[0].bodyBytes > 0,
			JSON.stringify(srv.requests));
		checkThat('server saw one TLS client', srv.errors.length === 0,
			JSON.stringify(srv.errors));

		/* ---- TLS: TOFU pinned the leaf the server presented --------------- */
		checkThat('TOFU leaf sha256 matches the server certificate',
			out.includes('leaf_sha256 = ' + pki.leafSha256),
			'want ' + pki.leafSha256 + '; got ' +
				((out.match(/leaf_sha256 = ([0-9a-f]+)/) || [null, '(none)'])[1]));

		/* ---- the exact syscall chain ------------------------------------ */
		/* x86_64 numbers: 41 socket, 42 connect, 44 sendto, 45 recvfrom,
		 * 54 setsockopt.  stats().syscalls is keyed by the adapter's own
		 * number->name table, so seeing the *names* proves those numbers were
		 * dispatched (a number it does not know would be `syscall_N`). */
		const CHAIN = [
			['socket', 41, 2], ['connect', 42, 2], ['sendto', 44, 1],
			['recvfrom', 45, 1], ['setsockopt', 54, 1],
		];
		for (const [name, nr, min] of CHAIN) {
			checkThat('syscall ' + name + '(' + nr + ') >= ' + min,
				Number(syscalls[name] || 0) >= min, String(syscalls[name] || 0) + ' call(s)');
			checkThat('no syscall_' + nr + ' fallthrough', !('syscall_' + nr in syscalls),
				'syscall_' + nr + '=' + String(syscalls['syscall_' + nr]));
		}
		checkThat('no -ENOSYS/-EINVAL/-EFAULT on the socket chain', negatives.length === 0,
			negatives.slice(0, 6).join('; ') || 'none');
		checkThat('resolv.conf was opened (open >= 1)', Number(syscalls.open || 0) >= 1,
			String(syscalls.open || 0) + ' open(s)');

		/* ---- the page relay/DNS contract, as really exercised ------------ */
		/* The guest resolver turns HOST into 127.0.0.1 (the A record the DNS
		 * contract hands back), so the TCP connect below is to the literal
		 * address; the *name* only ever appears on the DNS leg. */
		const dnsQueries = (workerStats && workerStats.dnsQueries) || [];
		checkThat('DNS query for the endpoint host was answered',
			dnsQueries.some((q) => q.name === HOST && q.qtype === 1),
			JSON.stringify(dnsQueries));
		checkThat('resolver connected to 127.0.0.1:53 (page UDP contract)',
			relay.calls.some((c) => c[0] === 'connect' && c[2] === '127.0.0.1' && c[3] === 53 && c[4] === 0),
			JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		checkThat('TCP connected to the resolved endpoint 127.0.0.1:' + server.port,
			relay.calls.some((c) => c[0] === 'connect' && c[2] === '127.0.0.1' &&
				c[3] === server.port && c[4] === 0),
			JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		checkThat('TLS bytes really flowed over TCP (ciphertext both ways)',
			Number(workerStats.tcpSent || 0) > 0 && Number(workerStats.tcpReceived || 0) > 0,
			JSON.stringify({
				tcpSent: workerStats.tcpSent, tcpReceived: workerStats.tcpReceived,
				sockets: workerStats.sockets,
			}));
	} finally {
		if (relay) await relay.stop().catch(() => {});
		await server.close().catch(() => {});
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
	}

	if (failures.length) {
		console.error(lines.join('\n'));
		console.error('FAIL: ' + failures.join('; '));
		process.exit(1);
	}
	console.log('PASS: uya-agent net chain DNS -> TLS(TOFU leaf pinned) -> HTTP 200 ' +
		'(socket 41 / connect 42 / sendto 44 / recvfrom 45 / setsockopt 54)');
}

/* ------------------------------------------------------------------------- */
/* Dispatch last, after every declaration above is initialized. */
if (!isMainThread && workerData && workerData.relaySab) {
	await relayMain(workerData.relaySab);
} else if (process.argv[2] === '--serve') {
	serveMain(process.argv[3], process.argv[4], process.argv[5]);
} else {
	await main();
}