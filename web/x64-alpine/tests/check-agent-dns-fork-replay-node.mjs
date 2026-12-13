#!/usr/bin/env node
/*
 * check-agent-dns-fork-replay-node.mjs -- the fork replay carries a receive
 * payload: an agent tool round that follows a DNS lookup completes, the tool
 * child reaches its fork, and the page does not freeze.
 *
 * WHY THIS EXISTS
 *   A hostname endpoint makes the guest resolve a name before it can open the
 *   connection.  musl's resolver opens a UDP socket, sends the query, reads the
 *   answer with recvfrom(45), and closes the socket -- all *before* the agent
 *   forks the shell that runs the tool.  A direct-module fork child rebuilds
 *   the parent by replaying its syscall history from _start
 *   (DIRECT_REPLAY_ANSWERED in web/x64-alpine/web/adapter.mjs), so it reaches
 *   that recvfrom on a descriptor the clone does not carry.  The adapter
 *   answered it from the record (the "ghost" path, `replayClosedFds`) with the
 *   recorded result alone: `recvfrom -> 54` and *no bytes*.  The resolver then
 *   parsed an empty reply, gave up, and the agent's error path called
 *   munmap(11) where the record had socket(41) -- the replay diverged, the
 *   child never reached execve, and the parent spun at ~100% CPU in wait4 with
 *   the page frozen:
 *
 *       [x4d] direct fork parent=2 child=3 replay=862 call(s), snapshot=41025536B
 *       [x4d] fork replay pid=3 diverged at 377: recorded nr 41, replayed nr 11
 *
 *   The payload was missing for the same reason read(2)'s bytes were already in
 *   the record: the resolver builds its query in the buffer it then reads the
 *   answer into, so the replayed child overwrites the parent's answer before
 *   the answered call.  The fix records the receive payload (recvfrom and
 *   recvmsg, including the source sockaddr when the guest passed one) and
 *   reproduces it on the ghost path only -- a socket that is still open at fork
 *   stays shared with the parent and is read live.
 *
 * WHAT IS MEASURED (two scenarios, one boot each, in child processes)
 *   hostname-tls  'agent-dns-fork.test' over TLS, resolved through the relay's
 *                 page-contract UDP-53 answer.  Asserts: the mock served two
 *                 main /v1/responses requests, the second carried the
 *                 function_call_output, the tool child (pid 3) replayed to its
 *                 fork and exec'd, the reply marker rendered, the adapter log
 *                 has no `fork replay ... diverged`, and the run finished
 *                 inside the gate.
 *   ip-plain      the same tool round over plain HTTP to 127.0.0.1: no DNS
 *                 exchange at all.  The control: it must also be green, and it
 *                 proves the gate is not merely re-testing "the tool round
 *                 works" -- the hostname scenario is the one that needs the
 *                 payload in the record.
 *
 * RED/GREEN
 *   This suite was written against a red run: with the pre-fix adapter the
 *   hostname scenario hit its hard limit (rc=124), the adapter log said
 *   `fork replay pid=3 diverged at 377: recorded nr 41, replayed nr 11`, and
 *   the mock had served one request; the ip-plain control stayed green in the
 *   same conditions, which is what made the resolver's receive the cause and
 *   not TLS.  `ADAPTER=<a pre-fix adapter.mjs>` reruns the red mode without
 *   touching the tree.
 *
 * NO PRIVATE KEY OR SECRET IS EMBEDDED: a throwaway CA + leaf are generated
 * under os.tmpdir() at run time and removed; the guest gets `sk-dummy`.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-agent-dns-fork-replay-node.mjs
 * Env:
 *   REPO / GUEST / ADAPTER / CONTAINER_GZ   overrides, as in the other gates
 *   GATE_MS=45000        the interactive turn's own budget, per scenario
 *   SCENARIO_MS=90000    the hard limit a scenario process may take
 *   LOG=1                echo the adapter log
 *   PROGRESS=1           progress lines on stderr
 *
 * Success ends with exactly:
 * PASS: the fork replay carries a receive payload (hostname+DNS and plain-IP
 *       control: two requests, the tool round completed, the reply rendered,
 *       and no replay divergence)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createHash, X509Certificate } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

/* ------------------------------------------------------------------------- */
/* The two scenarios.  Each runs in its own child process (one container boot
 * each): the wasm instance of a boot is not reclaimable in practice, so two
 * boots in one process would double the peak RSS for no gain. */
const SCENARIOS = {
	'hostname-tls': {
		host: 'agent-dns-fork.test',
		mode: 'tls',
		base: (port) => 'https://agent-dns-fork.test:' + port + '/v1',
		dns: true,
		why: 'the resolver exchange happens before the tool fork',
	},
	'ip-plain': {
		host: '127.0.0.1',
		mode: 'plain',
		base: (port) => 'http://127.0.0.1:' + port + '/v1',
		dns: false,
		why: 'no DNS exchange; the control',
	},
};

/* ------------------------------------------------------------------------- */
/* Mock endpoint child (--serve).  One SSE answer per request, the shapes the
 * agent's own parser reads (src/net/llm.uya): the first request gets a
 * function_call, the request that carries its output gets the text marker, and
 * the agent's session-title side request gets a short message. */
function serveMain(statePath, mode, certPath, keyPath) {
	const MARKER = 'DNS-FORK-REPLAY-OK';
	const GAP = Number(process.env.SSE_DELAY_MS || 120);
	const T0 = Date.now();
	const state = { mode, port: 0, requests: [], errors: [], listening: false };
	const write = () => {
		const tmp = statePath + '.tmp';
		fs.writeFileSync(tmp, JSON.stringify(state));
		fs.renameSync(tmp, statePath);
	};
	const usage = () => ({
		input_tokens: 120, output_tokens: 40, total_tokens: 160,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens_details: { reasoning_tokens: 0 },
	});
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const frame = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';
	const textFrames = (text, tag) => [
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
	const completedFrame = (text, tag) => frame({
		type: 'response.completed',
		response: {
			id: 'resp_' + tag, status: 'completed', model: 'c6os-dns-fork-model',
			output: [{
				type: 'message', id: 'msg_' + tag, role: 'assistant', status: 'completed',
				content: [{ type: 'output_text', text, annotations: [] }],
			}],
			usage: usage(),
		},
	});
	const toolFrames = (callId) => {
		const args = JSON.stringify({
			command: 'echo DNSFORK-1',
			description: 'dns fork replay round 1',
		});
		const half = Math.ceil(args.length / 2);
		const item = {
			type: 'function_call', id: 'fc_dnsfork', call_id: callId, name: 'bash',
			arguments: args,
		};
		return [
			frame({ type: 'response.created', response: { id: 'resp_dnsfork', status: 'in_progress' } }),
			frame({
				type: 'response.output_item.added', output_index: 0,
				item: {
					type: 'function_call', id: 'fc_dnsfork', call_id: callId,
					name: 'bash', arguments: '',
				},
			}),
			frame({
				type: 'response.function_call_arguments.delta', output_index: 0,
				item_id: 'fc_dnsfork', delta: args.slice(0, half),
			}),
			frame({
				type: 'response.function_call_arguments.delta', output_index: 0,
				item_id: 'fc_dnsfork', delta: args.slice(half),
			}),
			frame({
				type: 'response.function_call_arguments.done', output_index: 0,
				item_id: 'fc_dnsfork', arguments: args,
			}),
			frame({ type: 'response.output_item.done', output_index: 0, item }),
			frame({
				type: 'response.completed',
				response: {
					id: 'resp_dnsfork', status: 'completed', model: 'c6os-dns-fork-model',
					output: [item], usage: usage(),
				},
			}),
		];
	};
	const handler = (req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', async () => {
			const body = Buffer.concat(chunks).toString('utf8');
			const title = /Create a concise title/.test(body);
			const toolOutputs = (body.match(/"type":"function_call_output"/g) || []).length;
			state.requests.push({
				i: state.requests.length + 1, t: Date.now() - T0, method: req.method,
				url: req.url, bodyBytes: Buffer.byteLength(body), title, toolOutputs,
				stream: /event-stream/.test(String(req.headers.accept || '')),
			});
			write();
			res.writeHead(200, {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
				connection: 'keep-alive',
			});
			const push = async (s) => {
				if (!res.write(s)) {
					await new Promise((r) => { res.once('drain', r); setTimeout(r, 50); });
				}
			};
			const pushAll = async (frames) => {
				for (const f of frames) {
					await push(f);
					if (GAP) await sleep(GAP);
				}
			};
			try {
				if (title) {
					await pushAll(textFrames('DNSFORK-TITLE', 'title'));
					await push(completedFrame('DNSFORK-TITLE', 'title'));
				} else if (toolOutputs === 0) {
					await pushAll(toolFrames('call_dnsfork_' + state.requests.length));
				} else {
					await pushAll(textFrames(MARKER, 'final'));
					await push(completedFrame(MARKER, 'final'));
				}
			} catch (err) {
				state.errors.push(String((err && err.message) || err));
				write();
			}
			try { res.end(); } catch { /* gone */ }
		});
	};
	const srv = mode === 'plain'
		? http.createServer(handler)
		: https.createServer({
			cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath),
			minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
		}, handler);
	srv.on('tlsClientError', (err) => {
		state.errors.push(String((err && err.message) || err));
		write();
	});
	srv.listen(0, '127.0.0.1', () => {
		state.port = srv.address().port;
		state.listening = true;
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

/* ------------------------------------------------------------------------- */
/* ANSI-stripped screen text: the TUI rewrites the pane with escapes. */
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

/* ------------------------------------------------------------------------- */
/* The interactive driver: the same SAB tty the page uses, so the agent really
 * sees a terminal.  That matters: with stdin piped the agent falls back to its
 * line REPL, which never enters the async runtime at all -- the TUI is the
 * only mode that owns an epoll set. */
function makeDriver(tty, ttyLayout) {
	let text = '';
	const drain = () => {
		const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_HEAD);
		const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL);
		const n = Math.max(0, head - tail);
		if (!n) return;
		const cap = ttyLayout.TTY_LAYOUT.outputCap;
		const at = tail & ttyLayout.TTY_LAYOUT.outputMask;
		const first = Math.min(n, cap - at);
		text += Buffer.from(tty.outRing.subarray(at, at + first)).toString('utf8');
		if (n > first) text += Buffer.from(tty.outRing.subarray(0, n - first)).toString('utf8');
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL, tail + n);
	};
	const raw = tty.write.bind(tty);
	tty.write = (bytes) => { const n = raw(bytes); drain(); return n; };
	const send = (bytes) => {
		const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
		const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_TAIL);
		if (ttyLayout.TTY_LAYOUT.inputCap - (head - tail) < bytes.length) return false;
		const at = head & ttyLayout.TTY_LAYOUT.inputMask;
		const first = Math.min(bytes.length, ttyLayout.TTY_LAYOUT.inputCap - at);
		tty.inRing.set(bytes.subarray(0, first), at);
		if (bytes.length > first) tty.inRing.set(bytes.subarray(first), 0);
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD, head + bytes.length);
		Atomics.notify(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
		return true;
	};
	const line = (s) => send(Buffer.from(s + '\r', 'utf8'));
	const key = (code) => send(Buffer.from([code]));
	return { send, line, key, text: () => text, drain };
}

/* ------------------------------------------------------------------------- */
/* Spawn the mock endpoint as a child process (the guest blocks this process's
 * thread inside wasm, so an in-process server could never answer). */
async function startServer(pki, dir, mode) {
	const statePath = path.join(dir, 'server.json');
	const args = [fileURLToPath(import.meta.url), '--serve', statePath, mode];
	if (pki) args.push(pki.certPath, pki.keyPath);
	const child = spawn(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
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
		await new Promise((r) => setTimeout(r, 25));
		state = read();
	}
	let latest = state;
	return {
		port: state.port,
		seen() { latest = read() || latest; return latest; },
		async close() {
			if (child.exitCode !== null) return;
			child.kill('SIGTERM');
			await new Promise((r) => child.once('exit', r));
		},
	};
}

/* ------------------------------------------------------------------------- */
/* One scenario = one container boot, driven through the real TUI. */
async function scenarioMain(name, statePath) {
	const spec = SCENARIOS[name];
	if (!spec) throw new Error('unknown scenario: ' + name);
	const failures = [];
	const lines = [];
	const ok = (what, detail) => lines.push('ok   [' + name + '] ' + what +
		(detail ? ' -- ' + detail : ''));
	const fail = (what, detail) => {
		failures.push(what + (detail ? ': ' + detail : ''));
		lines.push('FAIL [' + name + '] ' + what + (detail ? ' -- ' + detail : ''));
	};
	const checkThat = (what, cond, detail) => (cond ? ok(what, detail) : fail(what, detail));

	const HERE = path.dirname(fileURLToPath(import.meta.url));
	const PAGE = path.resolve(HERE, '..');
	const CONTAINER_GZ = process.env.CONTAINER_GZ ||
		path.join(PAGE, 'image', 'image-uya.c6img.gz');
	const ADAPTER = process.env.ADAPTER || path.join(PAGE, 'web', 'adapter.mjs');
	const C6OS = path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
	const MARKER = 'DNS-FORK-REPLAY-OK';
	const TASK = process.env.TASK || 'dns fork replay probe: run the tool once';

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-dns-fork-'));
	let server = null;
	let relay = null;
	try {
		for (const [what, file] of Object.entries({
			c6os: C6OS, container: CONTAINER_GZ, adapter: ADAPTER,
		})) {
			if (!fs.existsSync(file)) {
				throw new Error('staged asset missing (' + what + '): ' + file);
			}
		}
		const pki = spec.mode === 'tls' ? makePki(dir, spec.host) : null;
		server = await startServer(pki, dir, spec.mode);
		const base = spec.base(server.port);
		console.log('[suite] ' + name + ': ' + base + ' (' + spec.why + ')');

		const load = (abs) => import(pathToFileURL(abs).href);
		const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
		const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
		const { createRuntime } = await load(ADAPTER);
		const { SabTty } = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
		const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));

		const parsed = firmware.parseFirmwareContainerAny(
			gunzipSync(fs.readFileSync(CONTAINER_GZ)));
		const guest = firmware.firmwareGuestModule(parsed);
		if (!guest) throw new Error('the container has no entry image row');
		const agentRow = (parsed.manifest.modules || [])
			.find((r) => r && r.path === '/usr/local/bin/uya-agent');
		if (!agentRow) throw new Error('the container has no agent program row');

		/* --no-worktree: without it the agent probes git worktrees at startup
		 * (`git -C / worktree list --porcelain`, forked into
		 * `[x4d] direct execve pid=3 path="/usr/bin/git"`).  That probe was
		 * free while the container had no git; since the firmware grew its
		 * 10th row, /usr/bin/git as an installed 110,870,549 B module, the
		 * probe loads that module and the guest never returns from rt.run():
		 * both scenarios below died with "the scenario process produced no
		 * verdict (SIGKILL after 90 s ... the parent spinning in wait4)".
		 * With --no-worktree there is no /usr/bin/git execve and both
		 * scenarios pass.  The page passes --no-worktree too (adapter.mjs
		 * AGENT_LAUNCH_ARGS), so this is the production argv, not a test-only
		 * switch. */
		const command = '/usr/local/bin/uya-agent --no-worktree ' +
			'--no-save --api-key sk-dummy ' +
			'--tls-verify=tofu --timeout-ms 15000 --base-url ' + base;
		const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
		fsObj.cwd = '/';
		const tty = new SabTty(ttyLayout.createTtySab(), { log: () => {} });
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.COLS, 100);
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.ROWS, 30);
		const cmd = makeDriver(tty, ttyLayout);
		const plainText = (t) => stripAnsi(t);
		/* The script, as in check-agent-tui-epoll-node.mjs: the command line is
		 * typed before rt.run() (the guest's first blocking read must already
		 * have a byte), then the task once the TUI owns the alternate screen,
		 * ^C when the reply is rendered, and `exit` at the shell prompt. */
		const steps = [
			{ send: () => cmd.line(TASK), when: (t) => /\x1b\[\?1049h/.test(t) },
			{ send: () => cmd.key(0x03), when: (t) => plainText(t).includes(MARKER) },
			{ send: () => cmd.line('exit'), when: (t) => /[#$] $/.test(plainText(t)) },
		];
		let escapeAt = 0;
		let escapes = 0;
		let askedAt = 0;
		let noReply = false;
		let step = 0;
		let timedOut = false;
		const progress = (what) => {
			if (process.env.PROGRESS) console.error('[gate:' + name + '] ' + what);
		};
		cmd.line(command);
		const INTERACTIVE_MS = Number(process.env.GATE_MS || 45000);
		const startedAt = Date.now();
		const deadline = startedAt + INTERACTIVE_MS;
		const status = setInterval(() => {
			progress('t=' + Math.round((Date.now() - startedAt) / 1000) + 's step=' + step +
				' screen tail: ' + JSON.stringify(plainText(cmd.text()).slice(-160)));
		}, 10000);
		if (status.unref) status.unref();
		tty.onIdle = () => {
			cmd.drain();
			if (Date.now() > deadline && !timedOut) {
				/* The turn did not finish: keep asking to leave, but stop the
				 * script so the run can end on its assertions instead of
				 * parking the host inside wasm until the harness timeout. */
				timedOut = true;
				cmd.key(0x03);
				cmd.line('exit');
				return;
			}
			if (askedAt && !escapeAt && Date.now() - askedAt > 20000) {
				noReply = true;
				escapeAt = Date.now();
				progress('no reply within 20 s: giving up on the turn');
			}
			if (escapeAt && step === 2 && Date.now() - escapeAt > 2000 * (escapes + 1)) {
				escapes += 1;
				/* ^C only: typing a line here would hand the TUI another
				 * task, and this gate asserts on the turn it asked for. */
				cmd.key(0x03);
				progress('escape ' + escapes + ' (^C)');
				return;
			}
			if (step >= steps.length) return;
			try {
				if (!steps[step].when(cmd.text())) return;
			} catch { return; }
			if (step === 0) askedAt = Date.now();
			if (step === 1) { escapeAt = Date.now(); askedAt = 0; }
			steps[step].send();
			if (step === 2) escapes = 0;
			progress('step ' + step + ' fired at +' +
				Math.round((Date.now() - startedAt) / 1000) + 's');
			step += 1;
		};

		relay = new SyncRelay();
		const logLines = [];
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: Buffer.from(guest.bytes),
			image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
			modules: { manifest: parsed.manifest, modules: parsed.modules },
			fs: fsObj,
			tty,
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin', 'TERM=xterm-256color', 'HOME=/root'],
			consolePty: true,
			net: relay,
			trace: true,
			log: (m) => {
				/* The TUI polls its own tty thousands of times a second, so the
				 * trace is filtered to the lines this gate asserts on. */
				const line = String(m);
				if (!/\[x4d\]|\[epoll\]|\[c6os\]|\[modules\]/.test(line)) return;
				logLines.push(line);
				if (process.env.LOG) console.error(line);
			},
		});
		let rc = null;
		let trap = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.stack) || err);
		}
		cmd.drain();
		const out = plainText(cmd.text());
		const stats = rt.stats();
		const runs = stats.moduleRuns || [];
		const workerStats = relay.stats();
		const srv = server.seen();
		const syscalls = stats.syscalls || {};
		const log = logLines.join('\n');
		const requests = srv.requests || [];
		const main = requests.filter((r) => !r.title);

		console.log('transcript (tail) [' + name + ']=' +
			JSON.stringify(out.trimEnd().slice(-1600)));
		console.log('adapterLog[' + name + ']=' + JSON.stringify(logLines.slice(-14)));
		console.log('requests[' + name + ']=' + JSON.stringify(requests.map((r) => ({
			i: r.i, title: !!r.title, toolOutputs: r.toolOutputs, bodyBytes: r.bodyBytes,
		}))));
		console.log('dnsQueries[' + name + ']=' +
			JSON.stringify(workerStats.dnsQueries || []));
		console.log('connects[' + name + ']=' +
			JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		console.log('syscalls[' + name + ']=' + JSON.stringify(Object.fromEntries(
			Object.entries(syscalls).filter(([k]) =>
				/socket|connect|send|recv|poll|epoll|execve/.test(k)))));
		console.log('gate[' + name + ']=' + JSON.stringify({
			rc, trap: trap ? 'yes' : 'none', timedOut, noReply,
			requests: requests.length, marker: out.includes(MARKER),
		}));

		/* ---- the tool round ------------------------------------------- */
		checkThat('the mock served two main /v1/responses requests', main.length >= 2,
			main.length + ' main request(s), ' + requests.length + ' total');
		checkThat('the second request carried the tool result (function_call_output)',
			main.length >= 2 && main[1].toolOutputs >= 1,
			JSON.stringify(main.map((r) => r.toolOutputs)));
		checkThat('the tool child replayed to its fork',
			/direct fork parent=2 child=3/.test(log) &&
			/fork replay pid=3 reached its fork/.test(log),
			(log.match(/\[x4d\] fork replay pid=3 reached its fork[^\n]*/) ||
				['no fork record for pid 3 in the adapter log'])[0]);
		/* The load-bearing negative: a replay that runs out of faithful history
		 * says so here, and the child then never execs. */
		checkThat('no fork replay diverged', !/fork replay pid=\d+ diverged/.test(log),
			(log.match(/fork replay pid=\d+ diverged[^\n]*/) || ['none'])[0]);
		checkThat('the tool child exec\'d from the replay', /\[x4d\] exec pid=3/.test(log),
			(log.match(/\[x4d\] exec pid=3[^\n]*/) || ['no exec record for pid 3'])[0]);
		checkThat('the shell exec\'d the container\'s agent row',
			/installed image \/usr\/local\/bin\/uya-agent/.test(log),
			(log.match(/\[x4d\] exec pid=\d+ -> installed image [^\n]*/) ||
				['no agent exec record'])[0]);
		checkThat('the reply marker is on the guest screen', out.includes(MARKER),
			'screen tail: ' + JSON.stringify(out.slice(-160)));
		checkThat('the turn completed inside the gate', !timedOut && !noReply,
			JSON.stringify({ timedOut, noReply }));
		checkThat('the guest exited 0', rc === 0, String(rc));
		checkThat('the guest saw no module load error',
			(stats.moduleLoadErrors || []).length === 0,
			JSON.stringify(stats.moduleLoadErrors || []));
		checkThat('no guest trap', !runs.some((r) => r.trap), trap || 'none');

		/* ---- DNS causality -------------------------------------------- */
		if (spec.dns) {
			checkThat('the guest resolved ' + spec.host + ' over the UDP-53 relay',
				(workerStats.dnsQueries || []).some((q) => q.name === spec.host && q.qtype === 1),
				JSON.stringify(workerStats.dnsQueries || []));
			checkThat('the connection went to the resolved endpoint 127.0.0.1:' +
				server.port,
				relay.calls.some((c) => c[0] === 'connect' && c[2] === '127.0.0.1' &&
					c[3] === server.port && c[4] === 0),
				JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		} else {
			checkThat('the control made no DNS query',
				(workerStats.dnsQueries || []).length === 0,
				JSON.stringify(workerStats.dnsQueries || []));
			checkThat('the requests went straight to 127.0.0.1:' + server.port,
				relay.calls.filter((c) => c[0] === 'connect' && c[2] === '127.0.0.1' &&
					c[3] === server.port && c[4] === 0).length >= 2,
				JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		}
	} catch (err) {
		fail('the scenario ran to completion', String((err && err.stack) || err));
	} finally {
		if (relay) await relay.stop().catch(() => {});
		if (server) await server.close().catch(() => {});
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
	}

	const verdict = { scenario: name, ok: failures.length === 0, failures, lines };
	try { fs.writeFileSync(statePath, JSON.stringify(verdict)); } catch { /* keep */ }
	console.log(lines.join('\n'));
	if (failures.length) {
		console.error('FAIL [' + name + ']: ' + failures.join('; '));
		process.exitCode = 1;
		return;
	}
	console.log('ok   [' + name + '] fork replay stayed faithful');
}

/* ------------------------------------------------------------------------- */
/* Parent: one child process per scenario, so the second boot starts from a
 * fresh address space and a wedged guest can never take the whole suite with
 * it -- it is killed at SCENARIO_MS and reported as such. */
function runScenario(name, statePath, ms) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath,
			[fileURLToPath(import.meta.url), '--scenario', name, statePath],
			{ stdio: ['ignore', 'inherit', 'inherit'] });
		let killed = false;
		const timer = setTimeout(() => {
			killed = true;
			try { child.kill('SIGKILL'); } catch { /* gone */ }
		}, ms);
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			let verdict = null;
			try { verdict = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* none */ }
			resolve({ code, signal, killed, verdict });
		});
	});
}

async function main() {
	const names = Object.keys(SCENARIOS);
	const SCENARIO_MS = Number(process.env.SCENARIO_MS || 90000);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-dns-fork-parent-'));
	const results = [];
	try {
		for (const name of names) {
			const statePath = path.join(dir, name + '.json');
			console.log('[suite] scenario ' + name + ' (one boot, limit ' +
				Math.round(SCENARIO_MS / 1000) + ' s)');
			results.push({ name, ...(await runScenario(name, statePath, SCENARIO_MS)) });
		}
	} finally {
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
	}

	let bad = 0;
	for (const r of results) {
		if (!r.verdict) {
			bad += 1;
			console.error('FAIL ' + r.name + ': the scenario process produced no verdict ' +
				(r.killed
					? '(SIGKILL after ' + Math.round(SCENARIO_MS / 1000) + ' s: the guest ' +
						'never returned from rt.run() -- a replay that cannot reach its fork ' +
						'leaves the parent spinning in wait4)'
					: '(exit ' + r.code + ', signal ' + r.signal + ')'));
			continue;
		}
		if (!r.verdict.ok || r.code !== 0) {
			bad += 1;
			console.error('FAIL ' + r.name + ': ' + r.verdict.failures.join('; '));
		}
	}
	if (bad) {
		console.error('FAIL: ' + bad + ' of ' + results.length + ' scenarios failed ' +
			'(see the per-scenario output above)');
		process.exit(1);
	}
	console.log('PASS: the fork replay carries a receive payload (hostname+DNS and ' +
		'plain-IP control: two requests, the tool round completed, the reply rendered, ' +
		'and no replay divergence)');
}

/* ------------------------------------------------------------------------- */
/* Dispatch last, after every declaration above is initialized. */
if (!isMainThread && workerData && workerData.relaySab) {
	await relayMain(workerData.relaySab);
} else if (process.argv[2] === '--serve') {
	serveMain(process.argv[3], process.argv[4], process.argv[5], process.argv[6]);
} else if (process.argv[2] === '--scenario') {
	await scenarioMain(process.argv[3], process.argv[4]);
} else {
	await main();
}

