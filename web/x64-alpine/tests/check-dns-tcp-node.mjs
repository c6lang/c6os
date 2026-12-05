#!/usr/bin/env node
/*
 * check-dns-tcp-node.mjs — DNS-over-TCP through the relay TCP tunnel, tested
 * against the real network Worker with fake WebSocket/fetch transports.
 *
 * The deployed page cannot use browser DoH: the net worker's `fetch()` to
 * https://cloudflare-dns.com/dns-query and https://1.1.1.1/dns-query aborts
 * after ~6-8 s inside the nested Worker, so the guest resolver got SERVFAIL
 * and `wget` printed "bad address".  The guest's own TCP connections through
 * the relay work, so the net worker now asks the same relay for DNS over TCP
 * (RFC 1035 4.2.2: u16be(len) + message) and hands the resolver's reply back
 * to the guest verbatim.
 *
 * This check loads tools/wasm-alpine-pages/browser/net-worker.js AND the
 * shipped web/x64-alpine/web/net-worker.bundle.js into a worker_threads
 * thread (the command loop blocks in Atomics.wait(), so it needs its own
 * thread) and drives the real command SAB that net-bridge.mjs uses:
 *
 *   SOCKET(AF_INET, SOCK_DGRAM) -> CONNECT(127.0.0.1, 53) -> SEND(query)
 *   -> RECVFROM -> STATS -> CLOSE
 *
 * with a fake `WebSocket` implementing the relay's byte tunnel and a fake
 * `fetch` implementing a dns-json endpoint.  Proven per scenario:
 *
 *   1. default order: one relay frame carries u16be+query to the DNS server,
 *      the guest receives the resolver's bytes untouched (same ID, same
 *      question, same answers), dnsTcpOk/dnsTcpVia increment, DoH is never
 *      called, and the socket is closed again (no leak);
 *   2. TCP failure -> DoH fallback: the guest gets the DoH answer re-encoded
 *      as DNS wire (a different byte image), dnsTcpFailed + dohOk increment;
 *   3. both transports fail -> SERVFAIL (rcode 2), never a fabricated answer;
 *   4. `dnsTcpServers: []` disables TCP (DoH only, no WebSocket at all);
 *   5. an explicitly configured `dohEndpoints` keeps DoH first ('auto'): the
 *      local DoH checker in tools/wasm-alpine-pages keeps testing that path;
 *   6. a per-server timeout (400 ms here) fails over to DoH and closes the
 *      socket;
 *   7. a reply whose message ID does not match the query is rejected, not
 *      passed to the guest;
 *   8. `dnsOrder: 'doh'` pins DoH first even with the default endpoint list;
 *   9. no relay URL -> DNS-over-TCP is not attempted at all;
 *  10. 'host:port' entries are honoured (control port for a local resolver);
 *  11. a non-A/AAAA query is still answered locally (no transport used).
 *
 * Success ends with exactly:
 * PASS: x64-alpine net worker DNS over TCP
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import {
	NET_LAYOUT, NET_SAB_SIZE, NET_CMD,
} from '../../../tools/wasm-alpine-pages/browser/net-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SOURCE = path.join(REPO, 'tools', 'wasm-alpine-pages', 'browser', 'net-worker.js');
const X64_BUNDLE = path.join(HERE, '..', 'web', 'net-worker.bundle.js');
const ALPINE_BUNDLE = path.join(REPO, 'web', 'alpine', 'net-worker.bundle.js');
const RELAY = 'wss://relay.test';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-dns-tcp]', ...a);

let assertions = 0;
function assert(condition, message) {
	if (!condition) throw new Error(message);
	assertions++;
}

/* ---- DNS wire helpers (the same shapes the guest sends) ------------------ */

function encodeName(name) {
	const out = [];
	for (const label of String(name).split('.')) {
		const bytes = new TextEncoder().encode(label);
		out.push(bytes.length, ...bytes);
	}
	out.push(0);
	return out;
}

function buildQuery(id, name, type = 1) {
	return Uint8Array.from([
		(id >> 8) & 0xff, id & 0xff, 0x01, 0x00,   // id, RD
		0, 1, 0, 0, 0, 0, 0, 0,                    // QDCOUNT=1
		...encodeName(name),
		(type >> 8) & 0xff, type & 0xff, 0, 1,     // QTYPE, QCLASS=IN
	]);
}

/* End offset of the QNAME + 4 bytes of QTYPE/QCLASS in a query. */
function questionEnd(bytes) {
	let off = 12;
	while (off < bytes.length) {
		const len = bytes[off];
		if (len === 0) { off += 1; break; }
		off += 1 + len;
	}
	return off + 4;
}

/* Full DNS response to `query`: echoed question, uncompressed A records. */
function buildResponse(query, { id, ips = ['203.0.113.9'], rcode = 0 }) {
	const end = questionEnd(query);
	const qname = query.subarray(12, end - 4);
	const qtype = (query[end - 4] << 8) | (query[end - 3] & 0xff);
	const parts = [];
	parts.push(Uint8Array.from([
		((id === undefined ? query[0] : id >> 8)) & 0xff,
		(id === undefined ? query[1] : id & 0xff),
		0x81, 0x80 | (rcode & 0x0f),
		0, 1, (ips.length >> 8) & 0xff, ips.length & 0xff, 0, 0, 0, 0,
	]));
	parts.push(query.subarray(12, end));
	for (const ip of ips) {
		const rdata = Uint8Array.from(String(ip).split('.').map(Number));
		const rr = new Uint8Array(qname.length + 10 + rdata.length);
		rr.set(qname, 0);
		rr[qname.length] = (qtype >> 8) & 0xff;
		rr[qname.length + 1] = qtype & 0xff;
		rr[qname.length + 3] = 1;                 // CLASS IN
		rr[qname.length + 7] = 60;                // TTL 60
		rr[qname.length + 8] = 0;
		rr[qname.length + 9] = rdata.length;
		rr.set(rdata, qname.length + 10);
		parts.push(rr);
	}
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const part of parts) { out.set(part, off); off += part.length; }
	return out;
}

/* A record rdata of the first answer, or null.
 * Answer RRs start right after the question and repeat the QNAME uncompressed
 * (DNS header 12 B + QNAME + QTYPE/QCLASS 4 B): RDLENGTH follows NAME, TYPE,
 * CLASS and TTL (8 B), and RDATA follows RDLENGTH (2 B). */
function firstAnswerIpv4(bytes) {
	const end = questionEnd(bytes);
	const qnameLength = end - 16;
	const rdlengthAt = end + qnameLength + 8;
	if (rdlengthAt + 6 > bytes.length) return null;
	if (((bytes[6] << 8) | bytes[7]) === 0) return null;
	const rdlength = (bytes[rdlengthAt] << 8) | bytes[rdlengthAt + 1];
	if (rdlength !== 4) return null;
	return Array.from(bytes.subarray(rdlengthAt + 2, rdlengthAt + 6)).join('.');
}

/* ---- fake transports, inside the worker thread --------------------------- */

/*
 * net-worker.js is a classic worker that parks its thread in Atomics.wait(),
 * so it runs in a worker_threads thread exactly like tools/ws-relay/check-icmp
 * does.  `WebSocket` and `fetch` are injected as function parameters so the
 * worker source itself is unmodified.
 */
const HARNESS = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const scenario = workerData.scenario;
const self = {
  onmessage: null,
  postMessage(message) { parentPort.postMessage(message); },
};

const state = { created: [], live: 0, fetches: [], sent: [] };

/* Push the transport state to the checker on every change: the worker thread
 * parks in Atomics.wait() when idle, so it cannot answer a request posted
 * after the last command. */
function publish() {
  parentPort.postMessage({
    type: 'harness-state',
    created: state.created.slice(),
    live: state.live,
    fetches: state.fetches.slice(),
  });
}

function frame(message) {
  const out = Buffer.alloc(2 + message.length);
  out.writeUInt16BE(message.length, 0);
  Buffer.from(message).copy(out, 2);
  return out;
}

class FakeWebSocket {
  constructor(url) {
    this.url = String(url);
    this.readyState = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this.done = false;
    state.created.push(this.url);
    state.live++;
    publish();
    setTimeout(() => {
      if (this.done) return;
      if (scenario.ws === 'refuse') {
        this.fail();
        return;
      }
      this.readyState = 1;
      if (this.onopen) this.onopen({});
    }, 1);
  }
  deliver(payload) {
    if (this.done) return;
    const copy = new Uint8Array(payload.length);
    copy.set(payload);
    if (this.onmessage) this.onmessage({ data: copy.buffer });
  }
  send(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.sent.push(bytes);
    state.sent.push(bytes);
    if (scenario.ws === 'hang' || this.done) return;
    if (bytes.length < 2) return;
    const length = (bytes[0] << 8) | bytes[1];
    if (bytes.length !== 2 + length) return;   // not one framed query
    // The relay tunnels bytes: answer with u16be(len) + the fake resolver reply.
    const response = new Uint8Array(scenario.response.length);
    response.set(scenario.response);
    if (scenario.ws === 'badid') { response[0] = 0x7f; response[1] = 0x7e; }
    setTimeout(() => this.deliver(frame(response)), 2);
  }
  close() {
    if (this.done) return;
    this.done = true;
    this.readyState = 3;
    state.live--;
    publish();
    setTimeout(() => { if (this.onclose) this.onclose({ code: 1000 }); }, 0);
  }
  fail() {
    if (this.done) return;
    this.done = true;
    this.readyState = 3;
    state.live--;
    publish();
    if (this.onerror) this.onerror({});
    if (this.onclose) this.onclose({ code: 1006 });
  }
}

async function fetchImpl(url) {
  state.fetches.push(String(url));
  publish();
  if (scenario.fetch === 'fail') throw new Error('simulated DoH transport failure');
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'doh.test' },
    json: async () => scenario.dohJson,
  };
}

const build = new Function('self', 'WebSocket', 'fetch', workerData.source + '\nreturn self;');
const scope = build(self, FakeWebSocket, fetchImpl);
parentPort.on('message', (message) => {
  if (message && message.type === 'harness-state') { publish(); return; }
  if (scope.onmessage) scope.onmessage({ data: message });
});
parentPort.postMessage({ type: 'harness-ready' });
`;

/* ---- one scenario -------------------------------------------------------- */

async function runScenario(source, scenario) {
	const worker = new Worker(HARNESS, {
		eval: true,
		workerData: { source, scenario: { ...scenario.transport } },
	});
	/* The harness pushes its transport state on every change (created sockets,
	 * live sockets, DoH fetches); keep the latest snapshot. */
	let harness = { created: [], live: 0, fetches: [] };
	worker.on('message', (message) => {
		if (message && message.type === 'harness-state') harness = message;
	});
	try {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('harness did not load')), 10000);
			worker.once('message', () => { clearTimeout(timer); resolve(); });
			worker.once('error', (error) => { clearTimeout(timer); reject(error); });
		});
		const sab = new SharedArrayBuffer(NET_SAB_SIZE);
		const ctrl = new Int32Array(sab, 0, 32);
		const reqArea = new Uint8Array(sab, NET_LAYOUT.REQ_OFF, NET_LAYOUT.REQ_CAP);
		const resArea = new Uint8Array(
			sab, NET_LAYOUT.REQ_OFF + NET_LAYOUT.REQ_CAP, NET_LAYOUT.RES_CAP
		);
		const ready = new Promise((resolve) => {
			worker.on('message', (message) => {
				if (message && message.type === 'b2-net-ready') resolve();
			});
		});
		worker.postMessage({
			type: 'b2-net-config',
			sab,
			config: scenario.config,
		});
		if (await Promise.race([ready.then(() => 'ready'), sleep(8000)]) !== 'ready') {
			throw new Error('net worker never reported ready');
		}

		let seq = 0;
		async function rpc(kind, args, request, timeoutMs = 8000) {
			const bytes = request && request.length ? request : new Uint8Array(0);
			if (bytes.length) reqArea.set(bytes, 0);
			Atomics.store(ctrl, NET_LAYOUT.KIND, kind | 0);
			Atomics.store(ctrl, NET_LAYOUT.REQ_LEN, bytes.length);
			for (let i = 0; i < 8; i++) {
				Atomics.store(ctrl, NET_LAYOUT.ARG0 + i, Number((args && args[i]) || 0) | 0);
			}
			seq = (seq + 1) | 0;
			Atomics.store(ctrl, NET_LAYOUT.SEQ, seq);
			Atomics.notify(ctrl, NET_LAYOUT.SEQ);
			const deadline = Date.now() + timeoutMs;
			while (Atomics.load(ctrl, NET_LAYOUT.ACK) !== seq) {
				if (Date.now() > deadline) throw new Error('command ' + kind + ' timed out');
				await sleep(2);
			}
			const length = Math.max(0, Math.min(
				Atomics.load(ctrl, NET_LAYOUT.RES_LEN), NET_LAYOUT.RES_CAP
			));
			return {
				ret: Atomics.load(ctrl, NET_LAYOUT.RET) | 0,
				buf: length ? resArea.slice(0, length) : new Uint8Array(0),
			};
		}

		const fd = 3;
		const open = await rpc(NET_CMD.SOCKET, [fd, 2, 2]);
		if (open.ret !== fd) throw new Error('SOCKET failed: ' + open.ret);
		const connected = await rpc(NET_CMD.CONNECT, [fd, 53],
			new TextEncoder().encode('127.0.0.1\0'));
		if (connected.ret !== 0) throw new Error('CONNECT failed: ' + connected.ret);

		/* The guest resolver path: SEND + RECVFROM, `dnsQueries` times. */
		const replies = [];
		const started = Date.now();
		for (const query of scenario.queries) {
			const sent = await rpc(NET_CMD.SEND, [fd], query);
			if (sent.ret !== query.length) {
				throw new Error('SEND failed: ret ' + sent.ret + ' for ' + query.length + ' bytes');
			}
			const recv = await rpc(NET_CMD.RECVFROM, [fd, 512], null, scenario.recvTimeoutMs || 9000);
			if (recv.ret <= 0) throw new Error('RECVFROM failed: ' + recv.ret);
			const buf = Buffer.from(recv.buf);
			const nul = buf.indexOf(0, 4);
			replies.push({
				port: buf.readUInt32BE(0),
				host: buf.subarray(4, nul).toString('utf8'),
				payload: new Uint8Array(buf.subarray(nul + 1, nul + 1 + recv.ret)),
			});
		}
		const elapsed = Date.now() - started;
		const stats = JSON.parse(
			new TextDecoder().decode((await rpc(NET_CMD.STATS, [])).buf)
		);
		await rpc(NET_CMD.CLOSE, [fd]);
		/* Let the pushed snapshots from the last RPC arrive. */
		await sleep(50);
		return { replies, stats, elapsed, harness };
	} finally {
		try { worker.terminate(); } catch { /* ignore */ }
	}
}

/* ---- scenarios ----------------------------------------------------------- */

function dnsConfig(extra = {}) {
	return { relayUrl: RELAY, ...extra };
}

function buildScenarios() {
	const queryA = buildQuery(0x1234, 'example.com', 1);
	const tcpResponse = buildResponse(queryA, { ips: ['203.0.113.9'] });
	/* The DoH answer is deliberately a different address, so a reply byte
	 * comparison proves which transport produced the answer. */
	const dohJson = {
		Status: 0,
		Answer: [{ name: 'example.com.', type: 1, TTL: 60, data: '203.0.113.10' }],
	};
	const dohIp = '203.0.113.10';
	return {
		queryA,
		tcpResponse,
		dohJson,
		dohIp,
		list: [
			{
				name: 'default order: relayed DNS-over-TCP answers the guest verbatim',
				config: dnsConfig({ dnsTcpServers: ['1.1.1.1'] }),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA, queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					assert(replies.length === 2, 'expected two DNS replies');
					for (const reply of replies) {
						assert(reply.port === 53 && reply.host === '127.0.0.1',
							'reply peer must be the virtual resolver, got ' + reply.host + ':' + reply.port);
						assert(Buffer.from(reply.payload).equals(Buffer.from(tcpResponse)),
							'the guest must receive the resolver bytes untouched');
					}
					assert(stats.dnsQueries === 2, 'dnsQueries must be 2, got ' + stats.dnsQueries);
					assert(stats.dnsAnswers === 2, 'dnsAnswers must be 2, got ' + stats.dnsAnswers);
					assert(stats.dnsTcpAttempts === 2, 'dnsTcpAttempts must be 2, got ' +
						stats.dnsTcpAttempts);
					assert(stats.dnsTcpOk === 2, 'dnsTcpOk must be 2, got ' + stats.dnsTcpOk);
					assert(stats.dnsTcpFailed === 0, 'dnsTcpFailed must be 0, got ' +
						stats.dnsTcpFailed);
					assert(stats.dnsTcpVia === '1.1.1.1:53', 'dnsTcpVia must be 1.1.1.1:53, got ' +
						stats.dnsTcpVia);
					assert(stats.dohAttempts === 0, 'DoH must not be tried, got ' +
						stats.dohAttempts + ' attempts');
					assert(stats.lastError === '', 'lastError must stay empty, got ' + stats.lastError);
					assert(harness.fetches.length === 0, 'fetch must not be called, got ' +
						JSON.stringify(harness.fetches));
					assert(harness.created.length === 2 &&
						harness.created.every((url) =>
							url === RELAY + '/connect?host=1.1.1.1&port=53'),
					'unexpected relay URLs: ' + JSON.stringify(harness.created));
					assert(harness.live === 0, 'every DNS socket must be closed, live=' + harness.live);
				},
			},
			{
				name: 'TCP failure falls back to DoH (re-encoded DNS wire)',
				config: dnsConfig({
					dnsOrder: 'tcp',
					dohEndpoints: ['https://doh.test/dns-query'],
					dnsTcpServers: ['1.1.1.1'],
				}),
				transport: { ws: 'refuse', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					const payload = replies[0].payload;
					assert(!Buffer.from(payload).equals(Buffer.from(tcpResponse)),
						'the DoH fallback must build its own reply, not reuse TCP bytes');
					assert((payload[3] & 0x0f) === 0, 'DoH fallback rcode must be 0');
					assert(firstAnswerIpv4(payload) === dohIp,
						'DoH fallback must carry the DoH address, got ' + firstAnswerIpv4(payload));
					assert(stats.dnsTcpAttempts === 1 && stats.dnsTcpOk === 0,
						'one failed TCP attempt expected, got ' + JSON.stringify(stats.dnsTcpAttempts) +
						'/' + stats.dnsTcpOk);
					assert(stats.dnsTcpFailed === 1, 'dnsTcpFailed must be 1, got ' +
						stats.dnsTcpFailed);
					assert(stats.dohOk === 1 && stats.dohAttempts === 1,
						'DoH must have answered once, got ok=' + stats.dohOk +
						' attempts=' + stats.dohAttempts);
					assert(stats.dnsAnswers === 1, 'dnsAnswers must be 1, got ' + stats.dnsAnswers);
					assert(/^dns-tcp /.test(stats.lastError) || /relay websocket error/.test(stats.lastError),
						'the TCP failure must be reported, lastError=' + JSON.stringify(stats.lastError));
					assert(harness.live === 0, 'failed TCP socket must be closed, live=' + harness.live);
				},
			},
			{
				name: 'both transports fail: SERVFAIL, never a fabricated answer',
				config: dnsConfig({
					dnsOrder: 'tcp',
					dohEndpoints: ['https://doh.test/dns-query'],
					dnsTcpServers: ['1.1.1.1'],
				}),
				transport: { ws: 'refuse', response: tcpResponse, fetch: 'fail', dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					const payload = replies[0].payload;
					assert((payload[3] & 0x0f) === 2, 'both transports down must be SERVFAIL (2), got ' +
						(payload[3] & 0x0f));
					assert((payload[6] << 8 | payload[7]) === 0, 'SERVFAIL must carry no answer');
					assert(payload[0] === 0x12 && payload[1] === 0x34,
						'the reply must keep the query ID');
					assert(stats.dnsTcpFailed === 1 && stats.dohFailed === 1,
						'both failures must be counted, got tcp=' + stats.dnsTcpFailed +
						' doh=' + stats.dohFailed);
					assert(stats.dnsAnswers === 0, 'no answer may be counted');
					assert(/failed on every transport/.test(stats.lastError),
						'the final failure must be reported, lastError=' +
						JSON.stringify(stats.lastError));
					assert(harness.live === 0, 'failed sockets must be closed, live=' + harness.live);
				},
			},
			{
				name: 'dnsTcpServers: [] disables DNS-over-TCP (DoH only)',
				config: dnsConfig({
					dnsTcpServers: [],
					dohEndpoints: ['https://doh.test/dns-query'],
				}),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'an explicitly empty dnsTcpServers must use DoH');
					assert(stats.dnsTcpAttempts === 0 && harness.created.length === 0,
						'no relay socket may be opened, attempts=' + stats.dnsTcpAttempts +
						' sockets=' + harness.created.length);
					assert(stats.dohOk === 1, 'DoH must answer, got ' + stats.dohOk);
				},
			},
			{
				name: "an explicit dohEndpoints keeps DoH first ('auto')",
				config: dnsConfig({
					dohEndpoints: ['https://doh.test/dns-query'],
					dnsTcpServers: ['1.1.1.1'],
				}),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'a pinned DoH endpoint must answer first');
					assert(harness.created.length === 0 && stats.dnsTcpAttempts === 0,
						'the relay must not be contacted when DoH answers, sockets=' +
						harness.created.length);
					assert(stats.dohOk === 1, 'DoH must answer, got ' + stats.dohOk);
				},
			},
			{
				name: 'per-server timeout fails over to DoH and closes the socket',
				config: dnsConfig({
					dnsOrder: 'tcp',
					dohEndpoints: ['https://doh.test/dns-query'],
					dnsTcpServers: ['1.1.1.1'],
					dnsTcpTimeoutMs: 400,
				}),
				transport: { ws: 'hang', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness, elapsed } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'a hung DNS server must not stop the answer');
					assert(stats.dnsTcpFailed === 1, 'the timeout must be a failure, got ' +
						stats.dnsTcpFailed);
					assert(/no DNS reply within 400 ms/.test(stats.lastError || ''),
						'the timeout must be reported, lastError=' +
						JSON.stringify(stats.lastError));
					assert(elapsed < 4000, 'failover must not wait for a 6 s default, took ' +
						elapsed + ' ms');
					assert(harness.live === 0, 'the timed-out socket must be closed, live=' +
						harness.live);
				},
			},
			{
				name: 'a reply with a mismatched message ID is rejected',
				config: dnsConfig({
					dnsOrder: 'tcp',
					dohEndpoints: ['https://doh.test/dns-query'],
					dnsTcpServers: ['1.1.1.1'],
				}),
				transport: { ws: 'badid', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'a mismatched ID must not reach the guest');
					assert(stats.dnsTcpOk === 0 && stats.dnsTcpFailed === 1,
						'the bad reply must be a failure, ok=' + stats.dnsTcpOk +
						' failed=' + stats.dnsTcpFailed);
					assert(/id mismatch/.test(stats.lastError || ''),
						'the ID mismatch must be reported, lastError=' +
						JSON.stringify(stats.lastError));
				},
			},
			{
				name: "dnsOrder: 'doh' pins DoH first with the default endpoint list",
				config: dnsConfig({ dnsOrder: 'doh', dnsTcpServers: ['1.1.1.1'] }),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'a pinned DoH order must use DoH');
					assert(harness.created.length === 0, 'no relay socket expected');
					assert(stats.dohAttempts === 1, 'one DoH attempt expected, got ' +
						stats.dohAttempts);
				},
			},
			{
				name: 'no relay URL: DNS-over-TCP is not attempted',
				config: { relayUrl: '', dnsTcpServers: ['1.1.1.1'] },
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { replies, stats, harness } = result;
					assert(firstAnswerIpv4(replies[0].payload) === dohIp,
						'without a relay the default DoH path must still answer');
					assert(stats.dnsTcpAttempts === 0 && harness.created.length === 0,
						'no TCP attempt may be counted without a relay');
					assert(stats.dohOk === 1, 'DoH must answer, got ' + stats.dohOk);
				},
			},
			{
				name: "'host:port' DNS servers are honoured",
				config: dnsConfig({ dnsTcpServers: ['127.0.0.1:5353'] }),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [queryA],
				async check(result) {
					const { stats, harness } = result;
					assert(stats.dnsTcpVia === '127.0.0.1:5353', 'dnsTcpVia must be host:port, got ' +
						stats.dnsTcpVia);
					assert(harness.created[0] === RELAY + '/connect?host=127.0.0.1&port=5353',
						'unexpected relay URL: ' + harness.created[0]);
				},
			},
			{
				name: 'non-A/AAAA queries are still answered locally (no transport)',
				config: dnsConfig({ dnsTcpServers: ['1.1.1.1'] }),
				transport: { ws: 'answer', response: tcpResponse, dohJson },
				queries: [buildQuery(0x4567, 'example.com', 16)],
				async check(result) {
					const { replies, stats, harness } = result;
					const payload = replies[0].payload;
					assert((payload[3] & 0x0f) === 0 && (payload[6] << 8 | payload[7]) === 0,
						'a TXT query must be NOERROR with no records');
					assert(stats.dnsTcpAttempts === 0 && harness.created.length === 0,
						'no transport may be used for an unsupported qtype');
				},
			},
		],
	};
}

/* ---- main ---------------------------------------------------------------- */

async function runSuite(label, file) {
	const source = fs.readFileSync(file, 'utf8');
	const { list } = buildScenarios();
	log(label + ': ' + path.relative(REPO, file));
	for (const scenario of list) {
		const result = await runScenario(source, scenario);
		try {
			await scenario.check(result);
		} catch (error) {
			throw new Error(label + ' / ' + scenario.name + ': ' + error.message);
		}
		log('  ok: ' + scenario.name);
	}
}

async function main() {
	const started = Date.now();
	/* The two committed copies must be the same generated file. */
	const x64 = fs.readFileSync(X64_BUNDLE);
	const alpine = fs.readFileSync(ALPINE_BUNDLE);
	assert(x64.equals(alpine),
		'web/alpine/net-worker.bundle.js and web/x64-alpine/web/net-worker.bundle.js differ');
	assert(x64.includes('dnsTcpAttempts'),
		'the shipped bundle does not carry the DNS-over-TCP path (rebuild it)');
	await runSuite('source', SOURCE);
	await runSuite('bundle', X64_BUNDLE);
	const elapsed = ((Date.now() - started) / 1000).toFixed(1);
	log('checks: ' + assertions + ' assertions in ' + elapsed + 's');
	console.log('PASS: x64-alpine net worker DNS over TCP');
}

main().catch((error) => {
	console.error('FAIL: x64-alpine net worker DNS over TCP: ' +
		(error && (error.stack || error.message || error)));
	process.exit(1);
});