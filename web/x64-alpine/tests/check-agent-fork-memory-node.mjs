#!/usr/bin/env node
/*
 * check-agent-fork-memory-node.mjs — one agent tool round must not leave a
 * whole x64 guest image behind: once a fork+exec+wait child is reaped, the
 * page's live snapshot bytes and its RSS have to come back down.
 *
 * WHY THIS EXISTS
 *   A live report said the page froze after two or three API/tool rounds.
 *   A plain-HTTP probe measured ~+108.8 MB of *new* snapshot bytes per fork
 *   and ~+108 MB of parent RSS per round -- one child at a time, every child
 *   reaped -- ending at 1.3 GB and a stalled host.
 *
 *   Root cause: _createGuestProcess() captures `proc._initialSnap`, a full
 *   copy of the guest linear memory, for the yield re-entry path (a direct
 *   module can only be re-entered from _start).  The capture is right for a
 *   live process, but _retireProcessMemory() cleared .instance/.memory/
 *   .snapshot yet not `_initialSnap`, and the reaped child record stays
 *   reachable through its parent's children[] -- so every fork pinned one
 *   more ~30.6 MB image until the host stalled.  An exec-replaced record and
 *   an already-exited process kept the same copy for the same reason.
 *
 * WHAT IS MEASURED
 *   The shipped /2 container (image/image-uya.c6img.gz) is booted the page's
 *   way; one `uya-agent --chat --no-tui` turn runs against a local plain HTTP
 *   mock that scripts ROUNDS (default 5) `bash` function calls, and the
 *   adapter is sampled at every relay boundary (the only JS that runs while
 *   the guest is parked inside rt.run()):
 *     - the mock saw 1 + ROUNDS POST /v1/responses, each next request
 *       carrying one more function_call_output, the last one all ROUNDn
 *       markers;
 *     - the guest transcript shows all ROUNDS tool results and LOOP-OK, rc=0;
 *     - stats().snapshotRetainedBytes (the copies a process record still
 *       holds) does not grow by one image per fork: first-fork sample to peak
 *       delta < 48 MiB (one transient live child is legitimate, two or more
 *       accumulated copies are the leak), and it is below one image after
 *       the turn;
 *     - stats().snapshotBytes is still > (ROUNDS+1) * 24 MiB: the fork images
 *       are still *taken* (replay needs them), only released;
 *     - parent RSS from the 2nd fork sample to the end grows < 64 MiB, where
 *       the pre-fix control grew by ~one image per round;
 *     - childInstances.live == 0, refused == 0, forks/execs >= ROUNDS+1, no
 *       trap and no module-load error.
 *
 * RED/GREEN
 *   With ADAPTER= pointing at a copy of adapter.mjs whose
 *   _dropInitialSnapshot() is a no-op, snapshotRetainedBytes climbs
 *   69.7 -> 100.3 -> 130.8 -> 161.4 -> 191.9 -> 222.5 MiB (one image per
 *   fork) and the RSS check fails too; with this tree's adapter both are flat.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-agent-fork-memory-node.mjs
 * Env:
 *   ADAPTER / CONTAINER_GZ / C6OS   overrides (ADAPTER is the red knob)
 *   ROUNDS=5                        shell-tool rounds
 *
 * Success ends with exactly:
 * PASS: uya-agent tool loop releases each fork's image (5 rounds, snapshots
 *       and RSS flat)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

/* ------------------------------------------------------------------------- */
/* Server half: this same file re-executed with --serve.  A child process for
 * the same reason tls-server-host.mjs is one: the guest holds the parent
 * thread inside rt.run(), so only another process can accept/read/answer a
 * request while it is parked.  Plain HTTP to 127.0.0.1 keeps DNS/TLS out of a
 * gate whose subject is memory. */
function serveMain(statePath) {
	const ROUNDS = Number(process.env.ROUNDS || 5);
	const GAP = Number(process.env.SSE_DELAY_MS || 10);
	const T0 = Date.now();
	const state = { port: 0, requests: [], errors: [] };
	const write = () => {
		try {
			const tmp = statePath + '.tmp';
			fs.writeFileSync(tmp, JSON.stringify(state));
			fs.renameSync(tmp, statePath);
		} catch { /* the parent may already have removed the dir */ }
	};
	const usage = () => ({
		input_tokens: 120, output_tokens: 40, total_tokens: 160,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens_details: { reasoning_tokens: 0 },
	});
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';

	const textFrames = (text, tag) => {
		const frames = [
			frame({ type: 'response.created', response: { id: 'resp_' + tag, status: 'in_progress' } }),
			frame({ type: 'response.in_progress', response: { id: 'resp_' + tag, status: 'in_progress' } }),
			frame({
				type: 'response.output_item.added', output_index: 0,
				item: { type: 'message', id: 'msg_' + tag, role: 'assistant', content: [] },
			}),
			frame({ type: 'response.output_text.delta', output_index: 0, delta: text }),
			frame({
				type: 'response.output_item.done', output_index: 0,
				item: {
					type: 'message', id: 'msg_' + tag, status: 'completed',
					content: [{ type: 'output_text', text, annotations: [] }],
				},
			}),
		];
		return frames;
	};
	const completedFrame = (text, tag) => ({
		type: 'response.completed',
		response: {
			id: 'resp_' + tag, status: 'completed', model: 'c6os-fork-memory-model',
			output: [{
				type: 'message', id: 'msg_' + tag, role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text, annotations: [] }],
			}],
			usage: usage(),
		},
	});
	/* The event shapes src/net/llm.uya really reads (same as
	 * probe-responses.mjs / mock-server.mjs); each round names the agent's own
	 * `bash` tool with `echo ROUNDn`, so the tool run is a real fork+exec+wait
	 * of the guest shell under the still-live agent process. */
	const toolFrames = (round, callId) => {
		const args = JSON.stringify({
			command: 'echo ROUND' + round,
			description: 'probe round ' + round + ' echo',
		});
		const half = Math.ceil(args.length / 2);
		const item = {
			type: 'function_call', id: 'fc_' + round, call_id: callId,
			name: 'bash', arguments: args,
		};
		return [
			frame({ type: 'response.created', response: { id: 'resp_fc' + round, status: 'in_progress' } }),
			frame({
				type: 'response.output_item.added', output_index: 0,
				item: { type: 'function_call', id: 'fc_' + round, call_id: callId, name: 'bash', arguments: '' },
			}),
			frame({
				type: 'response.function_call_arguments.delta', output_index: 0,
				item_id: 'fc_' + round, delta: args.slice(0, half),
			}),
			frame({
				type: 'response.function_call_arguments.delta', output_index: 0,
				item_id: 'fc_' + round, delta: args.slice(half),
			}),
			frame({ type: 'response.function_call_arguments.done', output_index: 0,
				item_id: 'fc_' + round, arguments: args }),
			frame({ type: 'response.output_item.done', output_index: 0, item }),
			frame({
				type: 'response.completed',
				response: {
					id: 'resp_fc' + round, status: 'completed',
					model: 'c6os-fork-memory-model',
					output: [item], usage: usage(),
				},
			}),
		];
	};

	const onRequest = (req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			const rc = {
				i: state.requests.length + 1,
				t: Date.now() - T0,
				method: req.method,
				url: req.url,
				bodyBytes: Buffer.byteLength(body),
				toolOutputs: (body.match(/"type":"function_call_output"/g) || []).length,
				roundMarkers: Array.from({ length: ROUNDS }, (_, k) => k + 1)
					.filter((n) => body.includes('ROUND' + n)),
			};
			state.requests.push(rc);
			write();
			const tag = 'r' + rc.i;
			res.writeHead(200, {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
				connection: 'keep-alive',
			});
			let closed = false;
			res.on('close', () => { closed = true; });
			res.on('error', () => { closed = true; });
			const serve = async () => {
				let frames;
				if (rc.i <= ROUNDS) frames = toolFrames(rc.i, 'call_r' + tag);
				else frames = textFrames(rc.i === ROUNDS + 1 ? 'LOOP-OK' : 'LOOP-EXTRA', tag);
				if (rc.i > ROUNDS) frames.push(frame(completedFrame(
					rc.i === ROUNDS + 1 ? 'LOOP-OK' : 'LOOP-EXTRA', tag)));
				try {
					for (const f of frames) {
						if (closed) break;
						res.write(f);
						if (GAP) await sleep(GAP);
					}
					if (!closed && rc.i > ROUNDS) res.end();
					else if (!closed) res.end();
				} catch (e) {
					state.errors.push({ i: rc.i, error: String((e && e.message) || e) });
					write();
				}
			};
			serve();
		});
	};
	const srv = http.createServer(onRequest);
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
		if (this.onCall) { try { this.onCall(kind); } catch { }
		}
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
/* Parent half: boot the shipped /2 container, run one agent turn (the mock
 * scripts ROUNDS shell tool calls), and assert nothing outlives its child. */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (b) => (Number(b) / 1048576).toFixed(1);
const MiB = 1024 * 1024;

/* The mock endpoint child: a separate process, because the guest holds this
 * one inside rt.run() (see serveMain). */
async function startServer(dir, rounds) {
	const statePath = path.join(dir, 'server.json');
	const child = spawn(process.execPath,
		[fileURLToPath(import.meta.url), '--serve', statePath],
		{ stdio: ['ignore', 'inherit', 'inherit'],
			env: { ...process.env, ROUNDS: String(rounds) } });
	const read = () => {
		try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
	};
	const deadline = Date.now() + 20000;
	let state = read();
	while (!state || !state.port) {
		if (Date.now() > deadline) {
			child.kill('SIGKILL');
			throw new Error('mock server child never listened');
		}
		await sleep(25);
		state = read();
	}
	return {
		port: state.port,
		read,
		async close() {
			child.kill('SIGTERM');
			await Promise.race([
				new Promise((r) => child.once('exit', r)),
				sleep(3000),
			]);
		},
	};
}

async function main() {
	const BASE = path.resolve(HERE, '..');
	const ROUNDS = Number(process.env.ROUNDS || 5);
	const ADAPTER = process.env.ADAPTER || path.join(BASE, 'web', 'adapter.mjs');
	const CONTAINER_GZ = process.env.CONTAINER_GZ ||
		path.join(BASE, 'image', 'image-uya.c6img.gz');
	const C6OS = process.env.C6OS ||
		path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
	for (const [name, file] of Object.entries({
		c6os: C6OS, container: CONTAINER_GZ, adapter: ADAPTER,
	})) {
		if (!fs.existsSync(file)) {
			throw new Error('staged asset missing (' + name + '): ' + file);
		}
	}

	const failures = [];
	const lines = [];
	const ok = (name, detail) =>
		lines.push('ok   ' + name + (detail ? ' -- ' + detail : ''));
	const fail = (name, detail) => {
		failures.push(name + (detail ? ': ' + detail : ''));
		lines.push('FAIL ' + name + (detail ? ' -- ' + detail : ''));
	};
	const checkThat = (name, cond, detail) =>
		(cond ? ok(name, detail) : fail(name, detail));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-fork-memory-'));
	const server = await startServer(dir, ROUNDS);
	let relay = null;
	let stats = null;
	let before = null;
	let series = [];
	let rc = null;
	let trap = null;
	let out = '';
	try {
		const firmware = await import(
			pathToFileURL(path.join(BASE, 'web', 'image-firmware.mjs')).href);
		const vfs = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
		const { createRuntime } = await import(pathToFileURL(ADAPTER).href);

		const parsed = firmware.parseFirmwareContainerAny(
			gunzipSync(fs.readFileSync(CONTAINER_GZ)));
		const guest = firmware.firmwareGuestModule(parsed);
		if (!guest) throw new Error('the container has no entry image row');
		const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);

		const baseUrl = 'http://127.0.0.1:' + server.port + '/v1';
		/* --no-worktree: without it the agent probes git worktrees at startup
		 * (`git -C / worktree list --porcelain`, forked into
		 * `[x4d] direct execve ... path="/usr/bin/git"`).  That probe was free
		 * while the container had no git; since the firmware grew its 10th row,
		 * /usr/bin/git as an installed 115,207,267 B module, the probe loads
		 * that module before the first API round ever happens, and this suite
		 * never reaches its 5 sampled fork rounds: measured,
		 * `timeout 900 node web/x64-alpine/tests/check-agent-fork-memory-node.mjs`
		 * died with exit=124 (15 min SIGKILL) and the full-suite runner hung on
		 * it too.  With --no-worktree there is no /usr/bin/git execve and the
		 * case passes.  The page passes --no-worktree too (adapter.mjs
		 * AGENT_LAUNCH_ARGS), so this is the production argv, not a test-only
		 * switch; the --no-tui --chat semantics and every snapshot assertion
		 * below are untouched. */
		const command = '/usr/local/bin/uya-agent --no-worktree ' +
			'--no-tui --no-dsh-config ' +
			'--no-save --chat --api-key sk-dummy --tls-verify=tofu ' +
			'--timeout-ms 20000 --base-url ' + baseUrl +
			' "run the scripted loop until the end"';
		const tty = new ScriptedTty(command + '\nexit\n');
		relay = new SyncRelay();
		const logLines = [];
		const negSock = [];
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: Buffer.from(guest.bytes),
			image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
			modules: { manifest: parsed.manifest, modules: parsed.modules },
			fs: fsObj,
			tty,
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin',
				'TERM=xterm-256color', 'HOME=/root'],
			net: relay,
			trace: true,
			log: (m) => {
				const line = String(m);
				logLines.push(line);
				if (logLines.length > 60) logLines.shift();
				if (/^\[sys\] (socket|connect|send|recv)\(/.test(line) &&
					/ = -\d+$/.test(line)) negSock.push(line);
				if (process.env.LOG) console.error(line);
			},
		});

		before = rt.stats();
		series = [{
			forks: 0,
			rss: process.memoryUsage().rss,
			ret: before.snapshotRetainedBytes,
		}];
		let lastSampleAt = 0;
		/* A relay call is the only JS that runs while the guest is parked
		 * inside rt.run(): a syscall boundary, i.e. mid-round.  Sample there
		 * with a light throttle so a long replay cannot drown the run. */
		relay.onCall = () => {
			const now = Date.now();
			if (now - lastSampleAt < 300) return;
			lastSampleAt = now;
			const s = rt.stats();
			series.push({
				forks: s.forkCount,
				rss: process.memoryUsage().rss,
				ret: s.snapshotRetainedBytes,
			});
		};
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.stack) || err);
		}
		stats = rt.stats();
		out = stripAnsi(tty.output());
		/* One last sample after the run: the gap between the exit path and
		 * the end of rt.run() is exactly where a pinned image would remain. */
		series.push({ forks: stats.forkCount, rss: process.memoryUsage().rss,
			ret: stats.snapshotRetainedBytes });

		const st = server.read() || {};
		const reqs = st.requests || [];
		const last = reqs[reqs.length - 1] || {};
		const ci = stats.childInstances || {};
		const runs = stats.moduleRuns || [];

		console.log('--- transcript (tail 14) ---');
		console.log(out.trimEnd().split('\n').slice(-14).join('\n'));
		console.log('requests=' + JSON.stringify(reqs.map((r) => ({
			i: r.i, url: r.url, body: r.bodyBytes,
			tool: r.toolOutputs, rounds: r.roundMarkers,
		}))));
		console.log('mockErrors=' + JSON.stringify(st.errors || []));
		console.log('adapter: forks=' + stats.forkCount + ' execs=' + stats.execCount +
			' live=' + ci.live + ' refused=' + ci.refused +
			' traps=' + (stats.traps || []).length +
			' moduleRuns=' + JSON.stringify(runs.map((r) => ({ rc: r.exitCode, trap: !!r.trap }))));
		console.log('snapshots: cumulative=' + mb(stats.snapshotBytes) + ' MiB' +
			' retained=' + mb(stats.snapshotRetainedBytes) + ' MiB' +
			' (before-run retained=' + mb(before.snapshotRetainedBytes) + ' MiB)');
		console.log('negative socket syscalls=' + JSON.stringify(negSock));
		console.log('samples [forks, rssMB, retainedMB]=' + JSON.stringify(
			series.map((s) => [s.forks, +mb(s.rss), +mb(s.ret)])));

		/* ---- the tool loop completed -------------------------------- */
		checkThat('shell rc', rc === 0,
			'rc=' + rc + ' trap=' + (trap || 'none'));
		checkThat('no adapter trap', !trap && (stats.traps || []).length === 0,
			'trap=' + (trap || 'none'));
		checkThat('mock request count', reqs.length === ROUNDS + 1,
			'got ' + reqs.length + ' want ' + (ROUNDS + 1));
		checkThat('all requests POST /v1/responses',
			reqs.length > 0 && reqs.every((r) => r.method === 'POST' && r.url === '/v1/responses'),
			JSON.stringify(reqs.map((r) => r.method + ' ' + r.url)));
		checkThat('one tool result added per round',
			reqs.every((r, k) => r.toolOutputs === k),
			JSON.stringify(reqs.map((r) => r.toolOutputs)));
		checkThat('last request carries every round',
			last.toolOutputs === ROUNDS && last.roundMarkers.length === ROUNDS,
			'toolOutputs=' + last.toolOutputs +
			' rounds=' + JSON.stringify(last.roundMarkers));
		const missing = [];
		for (let n = 1; n <= ROUNDS; n += 1) {
			if (!out.includes('probe round ' + n + ' echo')) missing.push(n);
		}
		checkThat('guest transcript has every tool result', missing.length === 0,
			'missing=' + JSON.stringify(missing));
		checkThat('final marker on screen', out.includes('LOOP-OK'),
			'marker=' + out.includes('LOOP-OK'));
		checkThat('fork/exec per round',
			stats.forkCount >= ROUNDS + 1 && stats.execCount >= ROUNDS + 1,
			'forks=' + stats.forkCount + ' execs=' + stats.execCount +
			' want >= ' + (ROUNDS + 1));
		checkThat('every child reaped (no live instance left)', ci.live === 0,
			'live=' + ci.live);
		checkThat('no fork refused for host memory', ci.refused === 0,
			'refused=' + ci.refused);

		/* ---- the leak: copies are still TAKEN, none stays RETIRED ---- */
		checkThat('fork snapshots are still taken',
			stats.snapshotBytes > (ROUNDS + 1) * 24 * MiB,
			'cumulative=' + mb(stats.snapshotBytes) + ' MiB');
		const forkSamples = series.filter((s) => s.forks >= 1);
		checkThat('sampled across forks', forkSamples.length >= 2,
			'samples=' + forkSamples.length);
		if (forkSamples.length) {
			const first = forkSamples[0];
			const peak = forkSamples.reduce((a, b) => (b.ret > a.ret ? b : a), first);
			/* 48 MiB tolerates ONE transient live child (30.6 MiB) caught by
			 * a sample, and still rejects two or more accumulated copies
			 * (2 x 30.6 = 61.2 MiB), i.e. a per-fork leak. */
			checkThat('retained snapshots do not grow per fork',
				peak.ret - first.ret < 48 * MiB,
				first.forks + ' forks: ' + mb(first.ret) + ' MiB -> peak ' +
				mb(peak.ret) + ' MiB');
		}
		checkThat('retained snapshots below one image after the turn',
			(stats.snapshotRetainedBytes || 0) < 32 * MiB,
			mb(stats.snapshotRetainedBytes) + ' MiB');

		/* ---- host RSS: flat over the last rounds --------------------- */
		const rssSamples = series.filter((s) => s.forks >= 2);
		checkThat('RSS sampled across tool rounds', rssSamples.length >= 2,
			'samples=' + rssSamples.length);
		if (rssSamples.length >= 2) {
			const first = rssSamples[0];
			const lastRss = rssSamples[rssSamples.length - 1];
			checkThat('parent RSS does not grow per fork',
				lastRss.rss - first.rss < 64 * MiB,
				mb(first.rss) + ' MiB -> ' + mb(lastRss.rss) + ' MiB');
		}
		checkThat('adapter log has no socket failure', negSock.length === 0,
			JSON.stringify(negSock.slice(-3)));
	} finally {
		if (relay) await relay.stop().catch(() => {});
		await server.close().catch(() => {});
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
	}

	for (const line of lines) console.log(line);
	if (failures.length) {
		console.error('FAIL: agent tool loop retains fork images (' +
			failures.length + ' check(s)): ' + failures.join('; '));
		process.exitCode = 1;
		return;
	}
	console.log('PASS: uya-agent tool loop releases each fork\'s image (' +
		ROUNDS + ' rounds, snapshots and RSS flat)');
}

/* Dispatch last, after every declaration above is initialized. */
if (!isMainThread && workerData && workerData.relaySab) {
	await relayMain(workerData.relaySab);
} else if (process.argv[2] === '--serve') {
	serveMain(process.argv[3]);
} else {
	await main();
}
