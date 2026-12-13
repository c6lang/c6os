#!/usr/bin/env node
/*
 * check-agent-continue-loop-node.mjs — the uya-agent *turn loop* keeps working
 * past a truncated answer: after three `response.incomplete` /
 * `incomplete_details.reason = "max_output_tokens"` replies over HTTPS the
 * fourth request really reaches the endpoint and its answer reaches the TUI.
 *
 * WHY THIS EXISTS
 *   A live report said the agent hangs after two or three API calls ("调用
 *   2-3 次 API 就卡死") on a long generation whose answer the endpoint clamps
 *   at max_output_tokens: the agent keeps the partial text, appends 继续 and
 *   asks again -- and after the third such turn it asked nothing at all.  The
 *   guest was not blocked, it was spinning: `stats()` showed ~20 000 guest
 *   syscalls in 70 s, no relay call, and the adapter's own
 *   `[x4d] ... syscall history reached 20000 entries` line.
 *
 *   The runtime cause was the direct-module heap, not the network.  A lifted
 *   module has no page tables, so mmap(2) is a bump allocation out of the
 *   module's 16 MiB mmap row, and munmap(2) was accepted as a *no-op* ("the
 *   bump allocator never reuses a run").  musl's mallocng and Rust's allocator
 *   both hand their per-request buffers back with munmap(2), so a session spent
 *   the whole window and then every mmap(2) answered -ENOMEM: 14.7 MiB ever
 *   mapped, 12.4 MiB of it already unmapped, `used = 16 770 224` of
 *   16 777 216.  The agent retries a failed allocation instead of aborting
 *   (open/fstat/mmap/close plus the TUI's own clock+poll loop), so the turn
 *   never reached connect(2).  TLS is what makes a turn big, which is why the
 *   plain-HTTP path lasted longer -- the defect itself is mode-independent.
 *
 * WHAT IS MEASURED
 *   - the mock HTTPS endpoint answered the first three turn requests with
 *     response.incomplete and at least one later request with
 *     response.completed (i.e. the fourth POST arrived at all);
 *   - that fourth request carries the earlier partial text and the agent's own
 *     继续 marker, so it is really the continuation and not a fresh turn;
 *   - the final text (CONT-OK) is on the guest's TUI screen;
 *   - the whole case finishes inside a bound (90 s), enforced from a worker
 *     thread because the red state parks the main thread inside wasm and no
 *     timer in it can ever fire again;
 *   - no guest trap, no module load error, no TLS error, and the epoll rows
 *     the TUI needs are still answered by the adapter.
 *
 * RED/GREEN: the gate is also the red instrument.  With ADAPTER=<a pre-fix
 * adapter.mjs> the fourth POST never arrives: requests 1-3 are answered with
 * response.incomplete, then no further request is seen, `mmap(2)` keeps
 * answering -ENOMEM, and the run dies at the bounded-time watchdog (or the
 * harness timeout) instead of printing PASS.  With the fix
 * (`directWindowRelease`/`directWindowFit`/`directWindowTakeFree`: munmap(2)
 * puts the range back on the window's released list and the next mmap(2) takes
 * it) the same command sends all four requests and finishes in ~20 s.
 *
 * NO PRIVATE KEY OR SECRET IS EMBEDDED: a throwaway CA + leaf are generated
 * under os.tmpdir() at run time and removed; the guest gets `sk-dummy`.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-agent-continue-loop-node.mjs
 * Env:
 *   CONTAINER_GZ / ADAPTER / C6OS   staged-asset overrides, as in the other
 *                                   gates (ADAPTER points at the pre-fix copy
 *                                   for the red run)
 *   TRUNC_REQUESTS=3                how many leading turn requests the mock
 *                                   answers with response.incomplete
 *   SSE_DELAY_MS=1500               endpoint latency before the terminal
 *                                   event of a truncated turn (the reply must
 *                                   not be waiting in the socket before the
 *                                   agent waits for it)
 *   SSE_HOLD_MS=2500                the same gap for the completing turn: the
 *                                   window in which the rendered answer is on
 *                                   screen while the turn is still open
 *   GATE_MS=60000                   the turn's own budget before the driver
 *                                   gives up and leaves the TUI
 *   WATCHDOG_MS=120000              the hard bound on the whole run
 *   LOG=1                           echo the adapter log
 *
 * Success ends with exactly:
 * PASS: uya-agent continued past 3 truncated HTTPS answers (the 4th POST
 *       reached the endpoint and CONT-OK is on the screen)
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
	/* The agent speaks the OpenAI *Responses* wire protocol by default
	 * (`--api` unset: /v1/responses first, chat/completions only as a
	 * fallback for 404/405/501).  With streaming on -- the default, and the
	 * whole point of this gate -- the reply arrives as SSE frames whose
	 * `data:` payloads are the event objects the agent's own parser reads
	 * (src/net/llm.uya): `response.output_text.delta` carries the text and
	 * `response.completed` / `response.incomplete` ends the turn.  The fixture
	 * shape is the one its own selftest uses (src/selftest/st_responses.uya),
	 * so this server cannot pass by being more lenient than the real endpoint.
	 *
	 * This endpoint reproduces the shape the user's gateway produces and the
	 * agent's turn-retry reacts to: the first TRUNC_REQUESTS (default 3) turn
	 * answers end with `response.incomplete` /
	 * `incomplete_details.reason = "max_output_tokens"`, so the agent keeps
	 * the partial text, appends 继续 and asks again.  Every turn answer after
	 * that is a normal `response.completed` carrying FINAL -- which is the
	 * request the runtime used to never send.
	 */
	const FINAL = 'CONT-OK';
	const PARTIAL = (i) => 'PARTIAL-' + i + ': the answer was cut off by the ' +
		'endpoint token limit, so it is continued below.\n';
	const TRUNC = Number(process.env.TRUNC_REQUESTS === undefined
		? 3 : process.env.TRUNC_REQUESTS);
	const frame = (event) => 'data: ' + JSON.stringify(event) + '\n\n';
	/* The full frame sequence a real streamed answer has, in the order the
	 * agent's own parser expects (the same shape the responses selftest and
	 * the agent-net/agent-tui gates use).  `response.output_item.done` carries
	 * the finished text, so the message is rendered *before* the terminal
	 * event ends the turn -- which is what lets the driver see the final
	 * answer while the agent is still waiting on the socket. */
	const textFrames = (text) => [
		frame({
			type: 'response.created',
			response: { id: 'resp_c6os_continue', status: 'in_progress' },
		}),
		frame({
			type: 'response.in_progress',
			response: { id: 'resp_c6os_continue', status: 'in_progress' },
		}),
		frame({
			type: 'response.output_item.added', output_index: 0,
			item: { type: 'message', id: 'msg_c6os_continue', role: 'assistant', content: [] },
		}),
		frame({
			type: 'response.output_text.delta', output_index: 0, delta: text,
		}),
		frame({
			type: 'response.output_item.done', output_index: 0,
			item: {
				type: 'message', id: 'msg_c6os_continue', status: 'completed',
				content: [{ type: 'output_text', text, annotations: [] }],
			},
		}),
	];
	const usage = () => ({
		input_tokens: 12, output_tokens: 1, total_tokens: 13,
		input_tokens_details: { cached_tokens: 0 },
		output_tokens_details: { reasoning_tokens: 0 },
	});
	const completed = (text) => frame({
		type: 'response.completed',
		response: {
			id: 'resp_c6os_continue', status: 'completed', model: 'c6os-test-model',
			output: [{
				type: 'message', id: 'msg_c6os_continue', role: 'assistant',
				status: 'completed',
				content: [{ type: 'output_text', text, annotations: [] }],
			}],
			usage: usage(),
		},
	});
	const incomplete = (text) => frame({
		type: 'response.incomplete',
		response: {
			id: 'resp_c6os_continue', status: 'incomplete', model: 'c6os-test-model',
			incomplete_details: { reason: 'max_output_tokens' },
			output: [{
				type: 'message', id: 'msg_c6os_continue', role: 'assistant',
				status: 'incomplete',
				content: [{ type: 'output_text', text, annotations: [] }],
			}],
			usage: usage(),
		},
	});
	/* The chat/completions fallback, in case the agent ever switches. */
	const completions = JSON.stringify({
		id: 'c6os-continue-chat', object: 'chat.completion', model: 'c6os-test-model',
		choices: [{ index: 0, message: { role: 'assistant', content: FINAL },
			finish_reason: 'stop' }],
		usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
	});
	const state = {
		port: 0, requests: [], errors: [], mainCount: 0,
		incompleteSent: 0, completedSent: 0, trunc: TRUNC, startedAt: Date.now(),
	};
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
		const chunks = [];
		req.on('data', (c) => { n += c.length; chunks.push(c); });
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			const accept = String(req.headers.accept || '');
			/* Streaming is what the agent asks for unless --no-stream is
			 * given: it announces `Accept: text/event-stream` and puts
			 * "stream":true in the body. */
			const stream = /event-stream/.test(accept) || /"stream"\s*:\s*true/.test(body);
			/* The session-title side request is not part of the turn loop, so
			 * it must not consume one of the truncation slots (a title request
			 * after three truncations was one of the two shapes that showed
			 * the defect). */
			const title = /Create a concise title for an AI coding-assistant session/
				.test(body);
			const mainIndex = title ? 0 : state.mainCount + 1;
			if (!title) state.mainCount = mainIndex;
			state.requests.push({
				i: state.requests.length + 1,
				method: req.method, url: req.url, bodyBytes: n,
				stream, accept, title, mainIndex,
				at: Date.now() - state.startedAt,
				authorization: req.headers.authorization ? 'present' : 'absent',
				/* The continuation's own evidence: the agent appends 继续 and
				 * resends the history, so the fourth body carries the partial
				 * text of the truncated answers. */
				hasPartial: /PARTIAL-\d/.test(body),
				continueMarker: /继续/.test(body),
			});
			write();
			if (/\/chat\/completions$/.test(String(req.url))) {
				res.writeHead(200, {
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(completions),
				});
				res.end(completions);
				return;
			}
			if (!stream) {
				const one = JSON.stringify({
					id: 'resp_c6os_continue', object: 'response', status: 'completed',
					model: 'c6os-test-model',
					output: [{
						type: 'message', role: 'assistant',
						content: [{ type: 'output_text', text: FINAL }],
					}],
					usage: { input_tokens: 12, output_tokens: 1, total_tokens: 13 },
				});
				res.writeHead(200, {
					'content-type': 'application/json',
					'content-length': Buffer.byteLength(one),
				});
				res.end(one);
				return;
			}
			res.writeHead(200, {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
				connection: 'keep-alive',
			});
			/* A real endpoint has latency, and the agent's event loop only
			 * *waits* when the reply is not already waiting in the socket: the
			 * delay is what makes it register the socket (epoll_ctl) and block
			 * in epoll_wait instead of finding every byte ready.  Without it
			 * the whole turn completes inside the first scheduler pass and the
			 * gate could not observe the wait at all. */
			/* A real endpoint has latency, and the gap before the terminal
			 * event is load bearing twice over: it is what makes the agent
			 * *wait* on the socket (instead of finding every byte ready inside
			 * one scheduler pass), and it is the window in which the rendered
			 * answer can be seen by the driver -- this guest's tty idle hook
			 * only runs from a host-side wait, so the marker has to be on
			 * screen while the turn is still open. */
			const delay = Number(process.env.SSE_DELAY_MS || 1500);
			const truncate = !title && mainIndex <= TRUNC;
			const text = truncate ? PARTIAL(mainIndex) : FINAL;
			for (const f of textFrames(text)) res.write(f);
			setTimeout(() => {
				/* The turn's terminal event, in the shape the agent's own parser
				 * reads: incomplete + a reason is what makes it auto-continue
				 * (TR_CONTINUE in ag_turn_retry.uya). */
				res.write(truncate ? incomplete(text) : completed(text));
				if (truncate) state.incompleteSent += 1;
				else state.completedSent += 1;
				write();
				res.end();
			}, truncate ? delay : Number(process.env.SSE_HOLD_MS || 2500));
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
/* A hard bound on the run, from another thread.
 *
 * The failure this gate exists for parks the *worker thread* inside wasm: the
 * guest retries an allocation that keeps answering -ENOMEM and never enters a
 * blocking wait, so the tty idle hook -- where the driver's own deadline is
 * checked -- is never reached again, and every timer in this thread is dead.
 * The bound therefore lives in a worker: it sleeps on a shared word and kills
 * the process if the run has not finished by WATCHDOG_MS.  stderr is written
 * synchronously because SIGKILL does not flush a piped stream.
 */
function watchdogMain(sab, ms) {
	const flag = new Int32Array(sab);
	if (Atomics.wait(flag, 0, 0, ms) !== 'timed-out') return;
	if (Atomics.load(flag, 0) !== 0) return;
	try {
		fs.writeSync(2, '\nFAIL: bounded time exceeded (' + ms + ' ms): the run never ' +
			'finished -- the guest did not return to the host (a spinning allocation ' +
			'retry looks exactly like this; see ADAPTER= for the pre-fix red run)\n');
	} catch { /* gone */ }
	process.kill(process.pid, 'SIGKILL');
}

async function main() {
	const HERE = path.dirname(fileURLToPath(import.meta.url));
	const PAGE = path.resolve(HERE, '..');
	const CONTAINER_GZ = process.env.CONTAINER_GZ || path.join(PAGE, 'image', 'image-uya.c6img.gz');
	const ADAPTER = process.env.ADAPTER || path.join(PAGE, 'web', 'adapter.mjs');
	const C6OS = path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');

	for (const [name, file] of Object.entries({
		c6os: C6OS, container: CONTAINER_GZ, adapter: ADAPTER,
	})) {
		if (!fs.existsSync(file)) {
			throw new Error('staged asset missing (' + name + '): ' + file);
		}
	}

	const HOST = 'agent-continue-loop.test';
	const failures = [];
	const lines = [];
	const ok = (name, detail) => lines.push('ok   ' + name + (detail ? ' -- ' + detail : ''));
	const fail = (name, detail) => {
		failures.push(name + (detail ? ': ' + detail : ''));
		lines.push('FAIL ' + name + ' -- ' + detail);
	};
	const checkThat = (name, cond, detail) => (cond ? ok(name, detail) : fail(name, detail));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-agent-tui-'));
	const pki = makePki(dir, HOST);
	const server = await startServer(pki, dir);
	/* The bound on the whole run: see watchdogMain. */
	const WATCHDOG_MS = Number(process.env.WATCHDOG_MS || 120000);
	const watchdogSab = new SharedArrayBuffer(4);
	const watchdogFlag = new Int32Array(watchdogSab);
	const watchdog = new Worker(new URL(import.meta.url), {
		workerData: { watchdogSab, watchdogMs: WATCHDOG_MS },
	});
	watchdog.unref();
	let relay = null;
	let rt = null;
	let trap = null;

	try {
		const load = (abs) => import(pathToFileURL(abs).href);
		const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
		const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
		const { createRuntime } = await load(ADAPTER);
		const { SabTty } = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
		const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));

		const parsed = firmware.parseFirmwareContainerAny(gunzipSync(fs.readFileSync(CONTAINER_GZ)));
		const guest = firmware.firmwareGuestModule(parsed);
		if (!guest) throw new Error('the container has no entry image row');
		const agentRow = (parsed.manifest.modules || [])
			.find((r) => r && r.path === '/usr/local/bin/uya-agent');
		if (!agentRow) throw new Error('the container has no agent program row');

		const BASE_URL = 'https://' + HOST + ':' + server.port + '/v1';
		/* The full path: the single-file container installs the agent row at
		 * /usr/local/bin/uya-agent and carries no /usr/bin symlink for it.
		 *
		 * --no-worktree: without it the agent probes git worktrees at startup
		 * (`git -C / worktree list --porcelain`, forked into
		 * `[x4d] direct execve pid=3 path="/usr/bin/git"`).  That probe was
		 * free while the container had no git; since the firmware grew its
		 * 10th row, /usr/bin/git as an installed 115,207,267 B module, the
		 * probe loads that module and the TUI never gets going -- this case
		 * then fails on a reply that never arrives.  With --no-worktree there
		 * is no /usr/bin/git execve and the case passes (measured: PASS in
		 * 23.9 s).  The page passes --no-worktree too (adapter.mjs
		 * AGENT_LAUNCH_ARGS), so this is the production argv, not a test-only
		 * switch. */
		const command = '/usr/local/bin/uya-agent --no-worktree ' +
			'--no-save --api-key sk-dummy ' +
			'--tls-verify=tofu --timeout-ms 20000 --base-url ' + BASE_URL;

		const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
		fsObj.cwd = '/';
		const tty = new SabTty(ttyLayout.createTtySab(), { log: () => {} });
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.COLS, 100);
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.ROWS, 30);

		/* The script.  The first command is typed *before* rt.run(): the
		 * guest's first blocking read must already have a byte to consume, or
		 * the host parks inside wasm waiting for a tty nobody feeds (the same
		 * reason check-agent-image-node.mjs pre-types its first line).  After
		 * that the driver reacts to what the screen shows: quit the TUI once
		 * the reply is rendered, then leave the shell. */
		const cmd = makeDriver(tty, ttyLayout);
		const plainText = (t) => String(t || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
		/* The TUI owns the screen from the moment it switches to the
		 * alternate screen buffer (ESC[?1049h), so that is the cue to type the
		 * task into its input line -- not the shell prompt, which the agent
		 * has already consumed as its command line. */
		/* The script.  The task is typed into the TUI's input line as soon as
		 * the TUI owns the screen; then the gate waits for the final answer.
		 * The endpoint answers the first three turn requests with
		 * response.incomplete, so between the task and CONT-OK the agent runs
		 * its own continue loop -- which is the loop this gate measures. */
		const steps = [
			{ send: () => cmd.line('continue until the answer is complete'),
				when: (t) => /\x1b\[\?1049h/.test(t) },
			{ send: () => cmd.key(0x03), when: (t) => /CONT-OK/.test(plainText(t)) },
			{ send: () => cmd.line('exit'), when: (t) => /[#$] $/.test(plainText(t)) },
		];
		/* The TUI's first ^C ends the *turn*, the next one at its input line
		 * ends the session: the gate asks for the same thing a user would,
		 * every couple of seconds, until the shell prompt is back. */
		let escapeAt = 0;
		let escapes = 0;
		/* Nobody is going to answer forever: give the turn a bounded budget
		 * and then start leaving, so a red run fails on its assertions instead
		 * of parking the host inside wasm until the harness timeout.  A guest
		 * that is spinning in a failed-allocation retry never reaches this
		 * hook at all, which is what the watchdog worker below is for. */
		let timedOut = false;
		let step = 0;
		const progress = (what) => {
			if (process.env.PROGRESS) console.error('[gate] ' + what);
		};
		cmd.line(command);
		progress('typed the agent command line');
		const INTERACTIVE_MS = Number(process.env.GATE_MS || 60000);
		const startedAt = Date.now();
		const deadline = startedAt + INTERACTIVE_MS;
		/* A status line every 15 s, so a hung run says where it stopped
		 * instead of dying silently at the outer timeout. */
		const status = setInterval(() => {
			progress('t=' + Math.round((Date.now() - startedAt) / 1000) + 's step=' + step +
				' screen tail: ' + JSON.stringify(plainText(cmd.text()).slice(-160)));
		}, 15000);
		if (status.unref) status.unref();
		tty.onIdle = () => {
			cmd.drain();
			const now = Date.now();
			/* The turn's own budget ran out: leave the TUI the way a user
			 * would, so the run can end and report.  Only ^C -- a *line* typed
			 * at the TUI's input is a new task, and the earlier fallback (^C
			 * then "exit") turned a red run into a second, wedged turn that
			 * only the watchdog could end.  The step-2 repeat below keeps
			 * sending ^C every couple of seconds; two of them end the session
			 * and the shell prompt then lets step 2 type its own "exit". */
			if (now > deadline && !timedOut) {
				timedOut = true;
				progress('GATE_MS elapsed (' + INTERACTIVE_MS + ' ms): giving up on the turn');
				step = 2;
				escapeAt = now;
				escapes = 0;
				cmd.key(0x03);
				return;
			}
			if (step === 2 && escapeAt && now - escapeAt > 2000 * (escapes + 1)) {
				escapes += 1;
				/* ^C only: typing a line here would hand the TUI another
				 * task, and a session that is asked to run "exit" as a
				 * prompt is not the measurement this gate claims. */
				cmd.key(0x03);
				progress('escape ' + escapes + ' (^C) at +' +
					Math.round((now - startedAt) / 1000) + 's');
				return;
			}
			if (step >= steps.length) return;
			try {
				if (!steps[step].when(cmd.text())) return;
			} catch { return; }
			steps[step].send();
			if (step === 1) escapeAt = now;
			if (step === 2) escapes = 0;
			progress('step ' + step + ' fired at +' +
				Math.round((now - startedAt) / 1000) + 's, screen tail: ' +
				JSON.stringify(plainText(cmd.text()).slice(-120)));
			step += 1;
		};

		relay = new SyncRelay();
		const logLines = [];
		rt = await createRuntime({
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
				/* The TUI polls its own tty thousands of times a second, so
				 * the trace is filtered to the lines this gate asserts on --
				 * an unfiltered trace is 2.7 M lines and slows the run to a
				 * crawl. */
				const line = String(m);
				if (!/\[x4d\]|\[epoll\]|\[c6os\]|\[modules\]/.test(line)) return;
				logLines.push(line);
				if (process.env.LOG) console.error(line);
			},
		});
		let rc = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.stack) || err);
		}
		cmd.drain();
		const finishedAt = Date.now();
		const out = plainText(cmd.text());
		const stats = rt.stats();
		const runs = stats.moduleRuns || [];
		const workerStats = relay.stats();
		const srv = server.seen();
		const syscalls = stats.syscalls || {};

		console.log('transcript (tail):\n' + out.trimEnd().split('\n').slice(-24).join('\n'));
		console.log('agentRow=' + JSON.stringify({
			path: agentRow.path, bytes: agentRow.bytes, argv: agentRow.argv,
			sha256: String(agentRow.sha256 || '').slice(0, 16),
		}));
		console.log('adapterLog=' + JSON.stringify(logLines.slice(-12)));
		console.log('moduleLoadErrors=' + JSON.stringify(stats.moduleLoadErrors || []));
		console.log('syscalls=' + JSON.stringify(Object.fromEntries(
			Object.entries(syscalls).filter(([k]) =>
				/epoll|socket|connect|send|recv|setsockopt|poll|execve/.test(k)))));
		console.log('relayCalls=' + JSON.stringify(relay.calls.slice(0, 24)));
		console.log('workerStats=' + JSON.stringify(workerStats));
		console.log('httpsRequests=' + JSON.stringify(srv.requests));
		console.log('httpsErrors=' + JSON.stringify(srv.errors));
		console.log('timedOut=' + timedOut + ' elapsedMs=' + (finishedAt - startedAt) +
			' executorTrap=' + (trap || 'none'));

		/* ---- the turn loop: 3 truncated answers, then a 4th request -----
		 * The failure this gate exists for was that the fourth request never
		 * left the guest: no relay call at all after the third reply, ~20 000
		 * guest syscalls of failed-allocation retries, and the turn parked
		 * before connect(2).  So the load-bearing check is the request count
		 * and its content -- the screen marker alone could be satisfied by an
		 * earlier turn's text. */
		const TRUNC = Number(srv.trunc === undefined ? 3 : srv.trunc);
		const turnReqs = srv.requests.filter((r) => !r.title);
		const elapsedMs = finishedAt - startedAt;
		checkThat('the endpoint answered ' + TRUNC + ' turn(s) with response.incomplete',
			Number(srv.incompleteSent || 0) === TRUNC,
			'incomplete=' + srv.incompleteSent);
		checkThat('the 4th turn request arrived (the POST that never came before)',
			turnReqs.length > TRUNC,
			'turn requests=' + turnReqs.length + ' of ' + srv.requests.length +
			' total; per request: ' + JSON.stringify(srv.requests.map((r) => ({
				i: r.i, main: r.mainIndex, title: r.title, bytes: r.bodyBytes,
			}))));
		checkThat('and it was answered with response.completed',
			Number(srv.completedSent || 0) >= 1,
			'completed=' + srv.completedSent);
		const continuation = turnReqs[TRUNC];
		checkThat('the 4th request is the agent\'s continuation (partial text + 继续)',
			!!continuation && continuation.hasPartial === true &&
				continuation.continueMarker === true,
			JSON.stringify(continuation || null));
		checkThat('the final answer is on the guest screen', /CONT-OK/.test(out),
			'last lines: ' + out.trimEnd().split('\n').slice(-4).join(' | '));
		checkThat('the case finished inside its bound (<= 90 s)',
			elapsedMs <= 90000, elapsedMs + ' ms');
		checkThat('the driver never had to give up on the turn', !timedOut,
			'timedOut=' + timedOut);

		/* ---- the event loop the TUI's runtime needs -------------------- */
		const EPOLL = [['epoll_create1', 291], ['epoll_ctl', 233], ['epoll_wait', 232]];
		/* The load-bearing fact: all three numbers are answered by an adapter
		 * row.  Before the epoll rows existed, 291 fell through to the kernel
		 * and the guest saw -ENOSYS -- which is the whole incident the
		 * agent-tui-epoll gate records. */
		for (const [, nr] of EPOLL) {
			checkThat('syscall ' + nr + ' is answered by the adapter (no fallthrough)',
				!('syscall_' + nr in syscalls),
				'syscall_' + nr + '=' + String(syscalls['syscall_' + nr]));
		}
		checkThat('epoll_create1(291) >= 1 (the loop was really built)',
			Number(syscalls.epoll_create1 || 0) >= 1,
			String(syscalls.epoll_create1 || 0) + ' call(s)');
		/* Measured, not assumed (see the agent-tui-epoll gate): this guest
		 * never suspends its loop, so a zero here is a fact about the guest,
		 * not a defect this suite can fix.  Kept as a visible note. */
		lines.push('note epoll_ctl(233) = ' + String(syscalls.epoll_ctl || 0) +
			', epoll_wait(232) = ' + String(syscalls.epoll_wait || 0) +
			' (this guest does not suspend its loop between turns)');

		/* ---- the TLS path the turns ride on ---------------------------- */
		checkThat('the shell exec\'d the container\'s agent row',
			(logLines.join('\n').match(/\[x4d\] exec pid=\d+ -> installed image \/usr\/local\/bin\/uya-agent/g) || []).length >= 1,
			'no exec record');
		checkThat('socket(41) >= 1', Number(syscalls.socket || 0) >= 1, String(syscalls.socket || 0));
		checkThat('connect(42) >= 1', Number(syscalls.connect || 0) >= 1, String(syscalls.connect || 0));
		const connectsToMock = relay.calls.filter((c) => c[0] === 'connect' &&
			c[2] === '127.0.0.1' && c[3] === server.port && c[4] === 0);
		checkThat('TCP connected to the resolved endpoint 127.0.0.1:' + server.port,
			connectsToMock.length >= 1, JSON.stringify(relay.calls.filter((c) => c[0] === 'connect')));
		lines.push('note ' + connectsToMock.length + ' connect(s) to the endpoint for ' +
			turnReqs.length + ' turn request(s) (each turn opens its own TLS connection)');
		checkThat('TLS ciphertext flowed both ways',
			Number(workerStats.tcpSent || 0) > 0 && Number(workerStats.tcpReceived || 0) > 0,
			JSON.stringify({ tcpSent: workerStats.tcpSent, tcpReceived: workerStats.tcpReceived }));
		checkThat('server saw no TLS error', srv.errors.length === 0,
			JSON.stringify(srv.errors));
		checkThat('the agent module loaded (no module load error)',
			(stats.moduleLoadErrors || []).length === 0,
			JSON.stringify(stats.moduleLoadErrors || []));
		checkThat('no guest trap', !runs.some((r) => r.trap), trap || 'none');
	} finally {
		/* Tell the watchdog the run ended, then stop it. */
		Atomics.store(watchdogFlag, 0, 1);
		Atomics.notify(watchdogFlag, 0);
		await watchdog.terminate().catch(() => {});
		if (relay) await relay.stop().catch(() => {});
		await server.close().catch(() => {});
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
	}

	if (failures.length) {
		console.error(lines.join('\n'));
		console.error('FAIL: ' + failures.join('; '));
		process.exit(1);
	}
	console.log('PASS: uya-agent continued past 3 truncated HTTPS answers (the 4th ' +
		'POST reached the endpoint and CONT-OK is on the screen)');
}

/* ------------------------------------------------------------------------- */
/* Dispatch last, after every declaration above is initialized. */
if (!isMainThread && workerData && workerData.relaySab) {
	await relayMain(workerData.relaySab);
} else if (!isMainThread && workerData && workerData.watchdogSab) {
	watchdogMain(workerData.watchdogSab, workerData.watchdogMs);
} else if (process.argv[2] === '--serve') {
	serveMain(process.argv[3], process.argv[4], process.argv[5]);
} else {
	await main();
}
