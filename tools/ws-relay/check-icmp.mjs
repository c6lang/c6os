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
//      returns -EOPNOTSUPP instead of a packet.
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
const EOPNOTSUPP = -95;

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

async function runNetWorkerIcmp(relayUrl) {
	const source = fs.readFileSync(NET_WORKER, 'utf8');
	const worker = new Worker(NET_WORKER_HARNESS, { eval: true, workerData: { source } });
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
		try { worker.terminate(); } catch { /* ignore */ }
	}
}

function onesComplementSum(buffer) {
	let sum = 0;
	for (let i = 0; i + 1 < buffer.length; i += 2) sum += buffer.readUInt16BE(i);
	if (buffer.length & 1) sum += buffer[buffer.length - 1] << 8;
	while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
	return sum;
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
