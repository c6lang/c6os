#!/usr/bin/env node
// Local acceptance for the relay's /icmp endpoint and the browser ICMP path.
//
// Everything is local: the relay binds a random loopback port, the probe target
// is 127.0.0.1, and the host's real `ping` binary does the measuring.  No public
// relay and no external egress are involved.
//
//   1. a raw WebSocket to /icmp?host=127.0.0.1 with one valid echo frame gets
//      ok:true plus numeric rttMs/ttl and the echoed payload;
//   2. two sockets probe concurrently and both succeed;
//   3. a target ping cannot reach yields ok:false — no fabricated reply;
//   4. RELAY_PING_BIN pointing at a non-existent binary yields ok:false
//      (code ping-missing), never a success;
//   5. a substituted ping binary's real stdout (ttl=243 time=12.5) is what the
//      reply reports, and a second pipelined frame is answered ok:false busy;
//   6. a ping that exits 0 without an RTT line yields ok:false (no invention);
//   7. missing/invalid host and unknown paths are rejected with HTTP 400/404
//      before the upgrade;
//   8. a protocol violation answers ok:false and closes with 1002;
//   9. the browser net worker (tools/wasm-alpine-pages/browser/net-worker.js),
//      driven through the real command SAB, returns the measurement and builds
//      a well-formed synthetic ICMP echo reply; with an unusable relay it
//      returns -EOPNOTSUPP instead of a packet;
//  10. an AF_INET/SOCK_RAW/IPPROTO_ICMP socket, opened through that same worker
//      SAB, really sends and receives: SOCKET -> SENDTO (a real ICMP echo
//      request) -> POLL -> RECVFROM (IPv4 + echo reply carrying the request
//      id/seq/payload with a valid checksum), the whole-IPv4-packet send form,
//      an empty queue answering -EAGAIN, CLOSE making the fd dead (-ENOTSOCK),
//      and the honest failure modes (no usable ping -> -EOPNOTSUPP, unreachable
//      target -> negative errno) that never queue a fabricated packet.
//
// Success ends with exactly: PASS: ws-relay icmp echo
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { startRelayServer } from './relay-server.mjs';
import {
  NET_LAYOUT, NET_SAB_SIZE, NET_CMD,
} from '../wasm-alpine-pages/browser/net-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NET_WORKER = path.resolve(HERE, '..', 'wasm-alpine-pages', 'browser', 'net-worker.js');

/* Linux errno values the net worker must answer with (asm-generic, negative). */
const EAGAIN = -11;
const EINVAL = -22;
const ENOTSOCK = -88;
const EPROTONOSUPPORT = -93;
const EOPNOTSUPP = -95;

/* poll(2) event bits, same numbers the worker and net-bridge.mjs use. */
const POLLIN = 0x0001;
const POLLOUT = 0x0004;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[check-icmp]', ...args);

let assertions = 0;
function assert(condition, message) {
	if (!condition) throw new Error(message);
	assertions++;
}

function decode(buffer) {
	return new TextDecoder('utf-8').decode(buffer);
}

/* ---- relay instances ----------------------------------------------------- */

async function withRelay(options, fn) {
	const relay = await startRelayServer({ host: '127.0.0.1', port: 0, ...options });
	try {
		return await fn(relay);
	} finally {
		try { await relay.close(); } catch { /* ignore */ }
	}
}

/* ---- raw WebSocket helpers ---------------------------------------------- */

function openSocket(url, timeoutMs = 8000) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		const timer = setTimeout(() => {
			try { ws.close(); } catch { /* ignore */ }
			reject(new Error('WebSocket open timeout: ' + url));
		}, timeoutMs);
		ws.onopen = () => {
			clearTimeout(timer);
			resolve(ws);
		};
		ws.onerror = () => { /* a close event always follows */ };
		ws.onclose = (event) => {
			clearTimeout(timer);
			reject(new Error('WebSocket closed before open (code ' + event.code + '): ' + url));
		};
	});
}

/* Ordered message/close queue so tests can await frames without races. */
function attachQueue(ws) {
	const queue = [];
	const waiters = [];
	const push = (item) => {
		const waiter = waiters.shift();
		if (waiter) waiter(item);
		else queue.push(item);
	};
	ws.addEventListener('message', (event) => {
		const data = event.data;
		if (typeof data === 'string') push({ text: data });
		else if (data instanceof ArrayBuffer) push({ text: decode(new Uint8Array(data)) });
		else push({ text: '', binary: true });
	});
	ws.addEventListener('close', (event) => {
		push({ closed: true, code: event.code, reason: event.reason || '' });
	});
	return {
		next(timeoutMs = 8000) {
			if (queue.length) return Promise.resolve(queue.shift());
			return new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error('no WebSocket frame within ' + timeoutMs + 'ms')), timeoutMs
				);
				waiters.push((item) => { clearTimeout(timer); resolve(item); });
			});
		},
		json(timeoutMs = 8000) {
			return this.next(timeoutMs).then((item) => {
				if (item.closed) throw new Error('socket closed (code ' + item.code + ') instead of a reply');
				try {
					return JSON.parse(item.text);
				} catch {
					throw new Error('reply is not JSON: ' + item.text.slice(0, 120));
				}
			});
		},
		close() {
			try { ws.close(1000); } catch { /* ignore */ }
		},
	};
}

function echoFrame(id, seq, timeoutMs, payload) {
	return JSON.stringify({ type: 'echo', id, seq, timeoutMs, payload });
}

/* ---- temp ping binaries -------------------------------------------------- */

function makeFakePing(dir, body) {
	const file = path.join(dir, 'ping');
	fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
	return file;
}

/* ---- browser net worker harness ----------------------------------------- */

/*
 * net-worker.js is a classic worker whose command loop blocks in Atomics.wait()
 * on its own thread, so it is loaded into a real worker_threads thread and
 * driven through the same SAB layout net-bridge.mjs uses.  The relay runs on
 * this (main) thread, which is why the RPC wait yields instead of Atomics.wait:
 * blocking here would stop the HTTP server that has to answer the probe.
 */
const NET_WORKER_HARNESS = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const self = {
  onmessage: null,
  postMessage(message) { parentPort.postMessage(message); },
};
const build = new Function('self', workerData.source + '\nreturn self;');
const scope = build(self);
parentPort.on('message', (message) => {
  if (scope.onmessage) scope.onmessage({ data: message });
});
parentPort.postMessage({ type: 'harness-ready' });
`;

/*
 * Boot one net worker against `relayUrl` and return its rpc(kind, args,
 * request, timeoutMs): every command goes through the very SAB slot the page
 * uses, so these tests exercise the shipped protocol, not a re-implementation.
 * The caller must call terminate().
 */
async function startNetWorker(relayUrl) {
	const source = fs.readFileSync(NET_WORKER, 'utf8');
	const worker = new Worker(NET_WORKER_HARNESS, { eval: true, workerData: { source } });
	const terminate = () => {
		try { worker.terminate(); } catch { /* ignore */ }
	};
	try {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('net worker harness did not load')), 10000);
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
			config: { relayUrl, dohEndpoints: [] },
		});
		const readyResult = await Promise.race([ready.then(() => 'ready'), sleep(8000)]);
		if (readyResult !== 'ready') throw new Error('net worker never reported ready');

		let seq = 0;
		async function rpc(kind, args, request, timeoutMs) {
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
				if (Date.now() > deadline) {
					throw new Error('net worker command ' + kind + ' timed out');
				}
				await sleep(2);
			}
			const ret = Atomics.load(ctrl, NET_LAYOUT.RET) | 0;
			const length = Math.max(0, Math.min(Atomics.load(ctrl, NET_LAYOUT.RES_LEN),
				NET_LAYOUT.RES_CAP));
			return { ret, buf: length ? resArea.slice(0, length) : new Uint8Array(0) };
		}
		return { rpc, terminate };
	} catch (error) {
		terminate();
		throw error;
	}
}

/* Run `fn` with a live net worker for this relay; always terminates it. */
async function withNetWorker(relayUrl, fn) {
	const net = await startNetWorker(relayUrl);
	try {
		return await fn(net);
	} finally {
		net.terminate();
	}
}

async function runNetWorkerIcmp(relayUrl) {
	const { rpc, terminate } = await startNetWorker(relayUrl);
	try {
		const payload = Buffer.from('c6os-icmp-check');
		const request = new Uint8Array(8 + payload.length);
		request[0] = 8;                              // echo request
		request[4] = 0x12;
		request[5] = 0x34;                           // id 0x1234
		request[7] = 42;                             // seq 42
		request.set(payload, 8);

		// Same JSON the bridge sends for that request packet.
		const out = await rpc(NET_CMD.ICMP, [], new TextEncoder().encode(JSON.stringify({
			host: '127.0.0.1',
			id: 0x1234,
			seq: 42,
			timeoutMs: 2500,
			payload: payload.toString('base64'),
		})), 12000);
		let detail = null;
		if (out.buf.length) {
			try {
				detail = JSON.parse(decode(out.buf));
			} catch {
				detail = null;
			}
		}
		return { ret: out.ret, detail, payload };
	} finally {
		terminate();
	}
}

function onesComplementSum(buffer) {
	let sum = 0;
	for (let i = 0; i + 1 < buffer.length; i += 2) sum += buffer.readUInt16BE(i);
	if (buffer.length & 1) sum += buffer[buffer.length - 1] << 8;
	while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
	return sum;
}

/* ---- raw ICMP socket helpers (AF_INET/SOCK_RAW/IPPROTO_ICMP) ------------ */

/* SENDTO request as net-bridge.mjs builds it: BE port + NUL host + body. */
function sendtoFrame(host, port, body) {
	const hostBytes = Buffer.from(String(host) + '\0');
	const frame = Buffer.alloc(4 + hostBytes.length + body.length);
	frame.writeUInt32BE(port >>> 0, 0);
	hostBytes.copy(frame, 4);
	Buffer.from(body).copy(frame, 4 + hostBytes.length);
	return frame;
}

/* Splits the recvfrom(2) framing exactly like net-bridge.mjs's readPeer(). */
function readPeerFrame(buffer) {
	if (buffer.length < 5) return { host: '', port: 0, data: buffer };
	const port = ((buffer[0] << 24) | (buffer[1] << 16) | (buffer[2] << 8) | buffer[3]) >>> 0;
	let end = 4;
	while (end < buffer.length && buffer[end] !== 0) end++;
	return {
		host: Buffer.from(buffer.subarray(4, end)).toString('utf8'),
		port,
		data: buffer.subarray(Math.min(buffer.length, end + 1)),
	};
}

/* The echo request a guest ping(1) writes: 8-byte header + payload, checksum. */
function icmpEchoRequest(id, seq, text) {
	const payload = Buffer.from(text);
	const packet = Buffer.alloc(8 + payload.length);
	packet[0] = 8;                                   // echo request
	packet[1] = 0;                                   // code
	packet.writeUInt16BE(id & 0xffff, 4);
	packet.writeUInt16BE(seq & 0xffff, 6);
	payload.copy(packet, 8);
	packet.writeUInt16BE((~onesComplementSum(packet)) & 0xffff, 2);
	return packet;
}

/* Some SOCK_RAW callers hand a whole IPv4 packet to sendto(2) instead. */
function ipv4Packet(src, dst, icmp) {
	const packet = Buffer.alloc(20 + icmp.length);
	packet[0] = 0x45;                                // version 4, IHL 5
	packet.writeUInt16BE(packet.length, 2);
	packet[8] = 64;                                  // ttl
	packet[9] = 1;                                   // IPPROTO_ICMP
	for (const [offset, address] of [[12, src], [16, dst]]) {
		String(address).split('.').forEach((part, i) => {
			packet[offset + i] = Number(part);
		});
	}
	packet.writeUInt16BE((~onesComplementSum(packet.subarray(0, 20))) & 0xffff, 10);
	icmp.copy(packet, 20);
	return packet;
}

/* The worker's STATS command: the counters the page shows, incl. the last rtt. */
async function rawStats(rpc) {
	const out = await rpc(NET_CMD.STATS, [], null, 5000);
	return JSON.parse(decode(out.buf));
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
	const started = Date.now();
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-icmp-'));

	try {
		await withRelay({}, async (relay) => {
			log('relay: ' + relay.url + ' (/icmp, real ping on this host)');

			/* 1. one real probe -------------------------------------------- */
			const ws = await openSocket(relay.url + '/icmp?host=127.0.0.1');
			const queue = attachQueue(ws);
			const payloadText = Buffer.from('c6os-relay-icmp').toString('base64');
			ws.send(echoFrame(0x1234, 7, 1500, payloadText));
			const reply = await queue.json();
			assert(reply.type === 'reply', 'reply.type must be "reply", got ' + reply.type);
			assert(reply.ok === true, 'a loopback echo must succeed, got ' + JSON.stringify(reply));
			assert(reply.id === 0x1234 && reply.seq === 7, 'reply must echo id/seq');
			assert(typeof reply.rttMs === 'number' && Number.isFinite(reply.rttMs) &&
				reply.rttMs >= 0, 'rttMs must be a real number, got ' + reply.rttMs);
			assert(Number.isInteger(reply.ttl) && reply.ttl >= 1 && reply.ttl <= 255,
				'ttl must be a real 1..255 integer, got ' + reply.ttl);
			assert(reply.src === '127.0.0.1', 'src must be the responder, got ' + reply.src);
			assert(reply.payload === payloadText, 'the relay must echo the payload back');
			log('echo: /icmp?host=127.0.0.1 -> rttMs=' + reply.rttMs +
				' ttl=' + reply.ttl + ' src=' + reply.src);

			/* 8. protocol violation --------------------------------------- */
			ws.send(JSON.stringify({ type: 'not-an-echo' }));
			const bad = await queue.json();
			assert(bad.ok === false, 'an unknown message type must not succeed');
			assert(bad.code === 'protocol', 'unknown message type must report code=protocol');
			const closed = await queue.next();
			assert(closed.closed === true && closed.code === 1002,
				'a protocol violation must close with 1002, got ' + JSON.stringify(closed));
			queue.close();
			log('protocol: unknown message type -> ok:false + close 1002');

			/* 2. two concurrent sockets ----------------------------------- */
			const concurrent = await Promise.all(['127.0.0.1', 'localhost'].map(async (host) => {
				const socket = await openSocket(relay.url + '/icmp?host=' + host);
				const q = attachQueue(socket);
				try {
					socket.send(echoFrame(1, 1, 2000, ''));
					const value = await q.json();
					return { host, value };
				} finally {
					q.close();
				}
			}));
			for (const { host, value } of concurrent) {
				assert(value.ok === true, 'concurrent echo for ' + host + ' failed: ' +
					JSON.stringify(value));
				assert(Number.isFinite(value.rttMs) && Number.isInteger(value.ttl),
					'concurrent echo for ' + host + ' lacks rtt/ttl');
			}
			log('echo: 2 concurrent sockets ok (' + concurrent.map((item) =>
				item.host + ' ' + item.value.rttMs + 'ms').join(', ') + ')');

			/* 3. a target ping cannot reach ------------------------------- */
			const deadSocket = await openSocket(relay.url + '/icmp?host=192.0.2.1');
			const deadQueue = attachQueue(deadSocket);
			deadSocket.send(echoFrame(2, 2, 1500, ''));
			const dead = await deadQueue.json(12000);
			assert(dead.type === 'reply' && dead.ok === false,
				'unreachable host must be ok:false, got ' + JSON.stringify(dead));
			assert(typeof dead.error === 'string' && dead.error.length > 0,
				'an ok:false reply must carry an error string');
			deadQueue.close();
			log('echo: 192.0.2.1 -> ok:false (' + dead.code + ': ' + dead.error.slice(0, 80) + ')');
		});

		/* 4. missing ping binary ------------------------------------------ */
		await withRelay({ pingBin: '/nonexistent/c6os-ping-missing' }, async (relay) => {
			const ws = await openSocket(relay.url + '/icmp?host=127.0.0.1');
			const queue = attachQueue(ws);
			ws.send(echoFrame(3, 3, 1000, ''));
			const reply = await queue.json(12000);
			assert(reply.ok === false, 'a missing ping binary must not produce a success');
			assert(reply.code === 'ping-missing',
				'a missing ping binary must report code=ping-missing, got ' + reply.code);
			queue.close();
			log('echo: RELAY_PING_BIN=/nonexistent -> ok:false (code=' + reply.code + ')');
		});

		/* 5. substituted ping: real stdout, then a pipelined frame -------- */
		const fakePing = makeFakePing(tmpRoot,
			"sleep 0.4; printf '64 bytes from 127.0.0.1: icmp_seq=1 ttl=243 time=12.5 ms\\n'");
		await withRelay({ pingBin: fakePing }, async (relay) => {
			const ws = await openSocket(relay.url + '/icmp?host=127.0.0.1');
			const queue = attachQueue(ws);
			ws.send(echoFrame(10, 10, 3000, ''));
			ws.send(echoFrame(11, 11, 3000, ''));
			const busy = await queue.json(8000);
			assert(busy.ok === false && busy.code === 'busy',
				'a second in-flight echo must be rejected as busy, got ' + JSON.stringify(busy));
			const first = await queue.json(8000);
			assert(first.ok === true, 'the first echo must still succeed: ' + JSON.stringify(first));
			assert(first.rttMs === 12.5, 'rttMs must come from ping stdout, got ' + first.rttMs);
			assert(first.ttl === 243, 'ttl must come from ping stdout, got ' + first.ttl);
			queue.close();
			log('echo: fake ping stdout -> rttMs=12.5 ttl=243; pipelined frame -> ok:false busy');
		});

		/* 6. ping exits 0 with no RTT ------------------------------------ */
		await withRelay({ pingBin: '/bin/true' }, async (relay) => {
			const ws = await openSocket(relay.url + '/icmp?host=127.0.0.1');
			const queue = attachQueue(ws);
			ws.send(echoFrame(4, 4, 1000, ''));
			const reply = await queue.json(12000);
			assert(reply.ok === false, 'ping output without a time= must not become a success');
			assert(reply.code === 'no-answer',
				'ping output without a time= must report no-answer, got ' + reply.code);
			queue.close();
			log('echo: ping with no RTT line -> ok:false (code=' + reply.code + ')');
		});

		/* 7. upgrade rejected before the handshake ----------------------- */
		for (const [label, suffix] of [
			['missing host', '/icmp'],
			['invalid host', '/icmp?host=' + encodeURIComponent('-c 127.0.0.1')],
			['invalid host', '/icmp?host=bad..name'],
			['unknown path', '/icmpx?host=127.0.0.1'],
		]) {
			const status = await withRelay({}, async (relay) => {
				try {
					const ws = await openSocket(relay.url + suffix);
					try { ws.close(); } catch { /* ignore */ }
					return 101;
				} catch {
					// A browser cannot read the HTTP status; ask over plain HTTP,
					// where the relay answers 400/404 before any upgrade.
					const response = await fetch(relay.url.replace(/^ws/, 'http') + suffix);
					return response.status;
				}
			});
			assert(status === 400 || status === 404,
				label + ' must be rejected with 400/404, got ' + status);
			log('reject: ' + label + ' -> HTTP ' + status + ' before upgrade');
		}

		/* 9. browser net worker through the real SAB --------------------- */
		await withRelay({}, async (relay) => {
			const ok = await runNetWorkerIcmp(relay.url);
			assert(ok.ret === 0, 'net worker CMD.ICMP must return 0, got ' + ok.ret +
				' (' + JSON.stringify(ok.detail) + ')');
			assert(ok.detail && ok.detail.ok === true, 'net worker must report ok:true');
			assert(Number.isFinite(ok.detail.rttMs) && ok.detail.rttMs >= 0,
				'net worker rttMs must be numeric');
			assert(Number.isInteger(ok.detail.ttl), 'net worker ttl must be an integer');
			assert(ok.detail.src === '127.0.0.1', 'net worker src must be the responder');
			const packet = Buffer.from(ok.detail.packet, 'base64');
			assert(packet.length === 8 + ok.payload.length,
				'ICMP echo reply length must be 8 + payload, got ' + packet.length);
			assert(packet[0] === 0 && packet[1] === 0, 'echo reply must be type 0 code 0');
			assert(packet.readUInt16BE(4) === 0x1234 && packet.readUInt16BE(6) === 42,
				'echo reply must carry the request id/seq');
			assert(packet.subarray(8).equals(ok.payload), 'echo reply must carry the payload');
			assert(onesComplementSum(packet) === 0xffff,
				'echo reply checksum must verify');
			const ip = Buffer.from(ok.detail.ipPacket, 'base64');
			assert(ip.length === 20 + packet.length && (ip[0] >> 4) === 4 && ip[9] === 1,
				'the IPv4 wrapper must be a version-4 ICMP packet');
			log('worker: CMD.ICMP -> rttMs=' + ok.detail.rttMs + ' ttl=' + ok.detail.ttl +
				' echo-reply=' + packet.length + 'B checksum ok');
		});

		/* 9b. worker path with an unusable relay -------------------------- */
		await withRelay({ pingBin: '/nonexistent/c6os-ping-missing' }, async (relay) => {
			const failed = await runNetWorkerIcmp(relay.url);
			assert(failed.ret === EOPNOTSUPP,
				'an unusable ICMP path must return -EOPNOTSUPP, got ' + failed.ret);
			assert(failed.detail && failed.detail.ok === false,
				'the failure must be reported as ok:false');
			assert(!failed.detail.packet, 'a failure must not carry a reply packet');
			log('worker: unusable probe -> ret=' + failed.ret +
				' (' + failed.detail.code + ')');
		});

		/* 10. raw ICMP socket: AF_INET/SOCK_RAW/IPPROTO_ICMP -------------- */
		await withRelay({}, async (relay) => {
			await withNetWorker(relay.url, async ({ rpc }) => {
				/* 10.1 open: only ICMP raw sockets exist ------------------- */
				const fd = 7;
				let out = await rpc(NET_CMD.SOCKET, [fd, 2, 3, 1], null, 5000);
				assert(out.ret === fd,
					'SOCKET(AF_INET, SOCK_RAW, IPPROTO_ICMP) must return the fd, got ' + out.ret);
				const notIcmp = await rpc(NET_CMD.SOCKET, [9, 2, 3, 17], null, 5000);
				assert(notIcmp.ret === EPROTONOSUPPORT,
					'SOCK_RAW with IPPROTO_UDP must be refused with -EPROTONOSUPPORT, got ' +
					notIcmp.ret);

				const id = 0x4242;
				const seq = 7;
				const text = 'c6os-raw-ping';
				const request = icmpEchoRequest(id, seq, text);

				const idle = await rpc(NET_CMD.POLL, [fd, POLLIN | POLLOUT, 0], null, 5000);
				assert((idle.ret & POLLOUT) !== 0 && (idle.ret & POLLIN) === 0,
					'a fresh raw socket must be writable and not readable, got 0x' +
					idle.ret.toString(16));

				/* 10.2 a non-echo ICMP message is refused, not sent -------- */
				const bogus = icmpEchoRequest(id, 1, 'x');
				bogus[0] = 3;                          // destination unreachable
				bogus.writeUInt16BE((~onesComplementSum(bogus)) & 0xffff, 2);
				out = await rpc(NET_CMD.SENDTO, [fd], sendtoFrame('127.0.0.1', 0, bogus), 12000);
				assert(out.ret === EINVAL,
					'SENDTO of a non-echo ICMP message must return -EINVAL, got ' + out.ret);

				/* 10.3 a real round trip through the relay's real ping ----- */
				out = await rpc(NET_CMD.SENDTO, [fd],
					sendtoFrame('127.0.0.1', 0, request), 20000);
				assert(out.ret === request.length,
					'SENDTO must report the bytes the caller sent, got ' + out.ret +
					' for ' + request.length);

				const readable = await rpc(NET_CMD.POLL, [fd, POLLIN | POLLOUT, 0], null, 5000);
				assert((readable.ret & POLLIN) !== 0,
					'POLL after a real probe must report POLLIN, got 0x' +
					readable.ret.toString(16));

				out = await rpc(NET_CMD.RECVFROM, [fd, 1500], null, 12000);
				assert(out.ret === 20 + 8 + text.length,
					'RECVFROM must return the IPv4 packet (20 + 8 + payload), got ' + out.ret);
				const peer = readPeerFrame(out.buf);
				assert(peer.host === '127.0.0.1',
					'the recvfrom peer must be the responder, got ' + peer.host);
				const ip = Buffer.from(peer.data);
				assert(ip.length === out.ret,
					'the recvfrom framing must leave exactly the packet, got ' + ip.length);
				assert(ip[0] === 0x45,
					'the reply must start with an IPv4 header (0x45), got 0x' +
					ip[0].toString(16));
				assert(ip[9] === 1,
					'the reply IP protocol must be IPPROTO_ICMP, got ' + ip[9]);
				assert(ip.subarray(12, 16).equals(Buffer.from([127, 0, 0, 1])),
					'the reply IP source must be 127.0.0.1, got ' +
					[...ip.subarray(12, 16)].join('.'));
				const icmp = ip.subarray((ip[0] & 0x0f) * 4);
				assert(icmp[0] === 0 && icmp[1] === 0,
					'the reply must be an ICMP echo reply (type 0 code 0), got ' +
					icmp[0] + '/' + icmp[1]);
				assert(icmp.readUInt16BE(4) === id && icmp.readUInt16BE(6) === seq,
					'the reply must carry the request id/seq');
				assert(icmp.subarray(8).equals(Buffer.from(text)),
					'the reply payload must be the request payload');
				assert(onesComplementSum(icmp) === 0xffff,
					'the reply ICMP checksum must verify');

				const stats = await rawStats(rpc);
				assert(Number.isFinite(stats.icmpLastRtt) && stats.icmpLastRtt >= 0,
					'the worker must report the relay-measured rtt, got ' + stats.icmpLastRtt);
				assert(Number.isInteger(stats.icmpLastTtl) &&
					stats.icmpLastTtl >= 1 && stats.icmpLastTtl <= 255,
					'the worker must report the relay-measured ttl, got ' + stats.icmpLastTtl);
				log('raw: SOCKET(7, AF_INET, SOCK_RAW, IPPROTO_ICMP) -> 7; SENDTO -> ' +
					'RECVFROM ' + ip.length + 'B (IPv4+ICMP), rttMs=' + stats.icmpLastRtt +
					' ttl=' + stats.icmpLastTtl + ' checksum ok');

				/* 10.4 a whole IPv4 packet is accepted by sendto(2) -------- */
				const request2 = icmpEchoRequest(id, seq + 1, 'ip-header-form');
				const wrapped = ipv4Packet('127.0.0.1', '127.0.0.1', request2);
				out = await rpc(NET_CMD.SENDTO, [fd],
					sendtoFrame('127.0.0.1', 0, wrapped), 20000);
				assert(out.ret === wrapped.length,
					'SENDTO of a whole IPv4 packet must report the bytes sent, got ' + out.ret);
				out = await rpc(NET_CMD.RECV, [fd, 200], null, 12000);
				assert(out.ret === 20 + 8 + 'ip-header-form'.length,
					'RECV must return just the reply packet, got ' + out.ret);
				const body = Buffer.from(out.buf);
				assert(body[0] === 0x45 && body[9] === 1,
					'RECV must return the raw IPv4 ICMP packet (0x' +
					body[0].toString(16) + ')');
				assert(body.readUInt16BE(26) === seq + 1,
					'the second reply must carry the second request seq');
				log('raw: whole IPv4 packet send accepted, RECV -> ' + body.length + 'B');

				/* 10.5 an empty queue is a plain -EAGAIN, never a packet --- */
				out = await rpc(NET_CMD.RECV, [fd, 1500], null, 12000);
				assert(out.ret === EAGAIN,
					'RECV with nothing queued must return -EAGAIN, got ' + out.ret);
				out = await rpc(NET_CMD.RECVFROM, [fd, 1500], null, 12000);
				assert(out.ret === EAGAIN,
					'RECVFROM with nothing queued must return -EAGAIN, got ' + out.ret);

				/* 10.6 close: the fd must be dead, the host socket freed --- */
				const before = await rawStats(rpc);
				out = await rpc(NET_CMD.CLOSE, [fd], null, 5000);
				assert(out.ret === 0, 'CLOSE on a raw socket must return 0, got ' + out.ret);
				out = await rpc(NET_CMD.CLOSE, [fd], null, 5000);
				assert(out.ret === ENOTSOCK,
					'CLOSE again must return -ENOTSOCK, got ' + out.ret);
				out = await rpc(NET_CMD.RECV, [fd, 64], null, 8000);
				assert(out.ret === ENOTSOCK,
					'RECV on a closed fd must return -ENOTSOCK, got ' + out.ret);
				out = await rpc(NET_CMD.SENDTO, [fd],
					sendtoFrame('127.0.0.1', 0, request), 8000);
				assert(out.ret === ENOTSOCK,
					'SENDTO on a closed fd must return -ENOTSOCK, got ' + out.ret);

				out = await rpc(NET_CMD.SOCKET, [8, 2, 3, 1], null, 5000);
				assert(out.ret === 8, 'a second raw socket must open on fd 8, got ' + out.ret);
				out = await rpc(NET_CMD.SENDTO, [8],
					sendtoFrame('127.0.0.1', 0, icmpEchoRequest(id, seq + 2, 'after-close')),
					20000);
				assert(out.ret > 0, 'the new raw socket must be able to probe, got ' + out.ret);
				const after = await rawStats(rpc);
				assert(after.icmpOpened > before.icmpOpened,
					'closing must release the host /icmp socket, opened ' +
					before.icmpOpened + ' -> ' + after.icmpOpened);
				out = await rpc(NET_CMD.RECVFROM, [8, 1500], null, 12000);
				assert(out.ret === 20 + 8 + 'after-close'.length,
					'the new socket must receive its own reply, got ' + out.ret);
				out = await rpc(NET_CMD.CLOSE, [8], null, 5000);
				assert(out.ret === 0, 'CLOSE(8) must return 0, got ' + out.ret);
				log('raw: CLOSE freed the socket (later fd use -> -ENOTSOCK, /icmp reopened ' +
					before.icmpOpened + ' -> ' + after.icmpOpened + ')');
			});
		});

		/* 10b. raw socket with no usable ping ---------------------------- */
		await withRelay({ pingBin: '/nonexistent/c6os-ping-missing' }, async (relay) => {
			await withNetWorker(relay.url, async ({ rpc }) => {
				const fd = 5;
				let out = await rpc(NET_CMD.SOCKET, [fd, 2, 3, 1], null, 5000);
				assert(out.ret === fd, 'SOCKET on the ping-less relay must return the fd, got '
					+ out.ret);
				out = await rpc(NET_CMD.SENDTO, [fd],
					sendtoFrame('127.0.0.1', 0, icmpEchoRequest(1, 1, 'no-ping')), 20000);
				assert(out.ret === EOPNOTSUPP,
					'SENDTO with no usable ping must return -EOPNOTSUPP, got ' + out.ret);
				const poll = await rpc(NET_CMD.POLL, [fd, POLLIN | POLLOUT, 0], null, 5000);
				assert((poll.ret & POLLIN) === 0,
					'a failed probe must not queue a packet (POLL 0x' +
					poll.ret.toString(16) + ')');
				out = await rpc(NET_CMD.RECVFROM, [fd, 1500], null, 12000);
				assert(out.ret === EAGAIN,
					'no reply may be fabricated after a failed probe, got ' + out.ret);
				out = await rpc(NET_CMD.CLOSE, [fd], null, 5000);
				assert(out.ret === 0, 'CLOSE after a failed probe must return 0, got ' + out.ret);
				log('raw: no usable ping -> SENDTO=' + EOPNOTSUPP +
					', POLL has no POLLIN, RECVFROM=' + EAGAIN);
			});
		});

		/* 10c. raw socket to an unreachable target ----------------------- */
		await withRelay({}, async (relay) => {
			await withNetWorker(relay.url, async ({ rpc }) => {
				const fd = 6;
				const opened = await rpc(NET_CMD.SOCKET, [fd, 2, 3, 1], null, 5000);
				assert(opened.ret === fd, 'SOCKET must return the fd, got ' + opened.ret);
				const probeStart = Date.now();
				const out = await rpc(NET_CMD.SENDTO, [fd],
					sendtoFrame('192.0.2.1', 0, icmpEchoRequest(2, 2, 'nowhere')), 20000);
				// Measured here, not after the empty-queue RECVFROM below: that
				// one legitimately waits ~5 s for a datagram that must never come.
				const probeElapsed = Date.now() - probeStart;
				assert(out.ret < 0,
					'SENDTO to an unreachable target must return a negative errno, got ' +
					out.ret);
				const poll = await rpc(NET_CMD.POLL, [fd, POLLIN | POLLOUT, 0], null, 5000);
				assert((poll.ret & POLLIN) === 0,
					'an unanswered probe must not make the socket readable (POLL 0x' +
					poll.ret.toString(16) + ')');
				const recv = await rpc(NET_CMD.RECVFROM, [fd, 1500], null, 12000);
				assert(recv.ret === EAGAIN,
					'an unanswered probe must never yield a fabricated reply, got ' + recv.ret);
				const closed = await rpc(NET_CMD.CLOSE, [fd], null, 5000);
				assert(closed.ret === 0, 'CLOSE must return 0, got ' + closed.ret);
				log('raw: 192.0.2.1 -> SENDTO=' + out.ret + ' in ' + probeElapsed +
					'ms, POLL 0x' + poll.ret.toString(16) + ', RECVFROM=' + recv.ret);
			});
		});

		const elapsed = ((Date.now() - started) / 1000).toFixed(1);
		log('checks: ' + assertions + ' assertions in ' + elapsed + 's');
		console.log('PASS: ws-relay icmp echo');
	} finally {
		try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
	}
}

main().catch((error) => {
	console.error('FAIL: ' + (error && (error.stack || error.message || error)));
	process.exit(1);
});