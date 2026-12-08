/*
 * container-session-thread.mjs — the /2 container's guest in a Node thread.
 *
 * `check-single-file-boot-node.mjs` §5 drives the page's own Worker
 * (`boot-shell-thread.mjs` -> `web/worker.js`) at a real prompt, and that is
 * the right shape for everything the page's wiring decides.  It cannot cover
 * this ticket's defect, for one reason: `web/worker.js` builds its `net` from
 * the deployed net bridge, which needs a browser (`Worker`, a relay URL).  A
 * Node run gets `net: null`, so `ping` fails at `socket(2)` instead of
 * reaching the raw-ICMP path where the bug lives.
 *
 * This module is the same session without that limitation: the real
 * `createRuntime()`, the real `/2` container guest (`image/image-uya.c6img.gz`
 * -> the `kind:"image"` row is the guest), the real `ImageFs`, the real
 * `SabTty` ring and the adapter's real console pty (`consolePty: true`, the
 * same option `web/worker.js` passes) -- plus a *fake zone* injected as the
 * adapter's `net`, so DNS and ICMP are answered without a network:
 *
 *   socket/connect/send/recv/sendto/recvfrom/poll/close/getsockopt/
 *   getsockname/getpeername/icmpEcho   (the shapes net-host.mjs calls)
 *
 * A UDP/53 query is answered with the A record `workerData.answer` (1.2.3.4
 * by default); a probe on a raw ICMP descriptor is answered with a synthetic
 * IP+ICMP echo reply built from the guest's own request (the method
 * check-ping-node.mjs's relay uses, `ipv4Packet()` provenance included), or
 * dropped when `workerData.icmp === 'silent'`.  Nothing is invented: a reply
 * exists only for a probe that was really sent.
 *
 * The parent is the page: it types into the SAB input ring and drains the
 * output ring (see `check-container-ping-interrupt-node.mjs`).  Messages:
 *
 *   { ch:'ready', bootMs }            the guest instance is up, run() starting
 *   { ch:'exit', rc, stats, zone }    run() returned (stats = rt.stats())
 *   { ch:'boot-error', error }        createRuntime() refused the image
 *   { ch:'tick', tick }               with workerData.ticks: a live sample of
 *                                     the adapter's own counters, taken at the
 *                                     same poll points the guest blocks on, so
 *                                     a *hanging* guest still reports what the
 *                                     host is doing (the no-`^C` case needs
 *                                     this: there is no exit message to read)
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const load = (file) => import(pathToFileURL(file).href);

const CONTAINER_REL = 'image/image-uya.c6img.gz';
/* The page's Worker envp: /usr/local/bin is where the container installs
 * `uya-agent`, and the guest's own PATH has to carry it. */
const PAGE_ENVP = ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
	'HOME=/root', 'TERM=dumb'];
const ICMP_TTL = 64;
const ICMP_SRC = '127.0.0.1';
/* net-worker.mjs bounds an empty raw-ICMP read at ICMP_RAW_RECV_WAIT_MS
 * (5 s).  Deliberately longer than ping's 1 s interval: the adapter spends it
 * in 100 ms poll slices, which is where a queued ^C is meant to be taken. */
const ICMP_RAW_RECV_WAIT_MS = 5000;
/* How often a live tick is sampled (workerData.ticks only). */
const TICK_MS = 250;

const post = (message) => {
	try { parentPort.postMessage(message); } catch { /* the page is gone */ }
};

function sleepSync(ms) {
	const cell = new Int32Array(new SharedArrayBuffer(4));
	const until = Date.now() + Math.max(0, ms | 0);
	for (;;) {
		const left = until - Date.now();
		if (left <= 0) return;
		Atomics.wait(cell, 0, 0, left);
	}
}

/* ---- ICMP wire helpers (check-ping-node.mjs's, verbatim) --------------- */
function icmpMessageOf(bytes) {
	const buf = Buffer.from(bytes);
	if (buf.length >= 20 && (buf[0] >> 4) === 4 && buf[9] === 1) {
		const ihl = (buf[0] & 0x0f) * 4;
		if (ihl >= 20 && ihl <= buf.length) return buf.subarray(ihl);
	}
	return buf;
}
function checksum16(bytes) {
	let sum = 0;
	for (let i = 0; i + 1 < bytes.length; i += 2) {
		sum += (bytes[i] << 8) | bytes[i + 1];
	}
	if (bytes.length & 1) sum += bytes[bytes.length - 1] << 8;
	while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
	return (~sum) & 0xffff;
}
function ipv4Packet(src, dst, ttl, payload) {
	const out = Buffer.alloc(20 + payload.length);
	out[0] = 0x45;
	out.writeUInt16BE(out.length, 2);
	out[8] = ttl & 0xff;
	out[9] = 1;
	out.set(src, 12);
	out.set(dst, 16);
	out.writeUInt16BE(checksum16(out.subarray(0, 20)), 10);
	out.set(payload, 20);
	return out;
}
function dnsReply(query, answer) {
	const q = Buffer.from(query);
	const out = Buffer.from(q.subarray(0, 12));
	let at = 12;
	while (at < q.length && q[at] !== 0) at += 1 + q[at];
	const questionEnd = Math.min(q.length, at + 5);
	const question = q.subarray(12, questionEnd);
	const qtype = q.length >= questionEnd ? q.readUInt16BE(questionEnd - 4) : 1;
	out.writeUInt16BE(0x8180, 2);          /* QR|RD|RA, rcode 0 */
	if (qtype !== 1) {                     /* AAAA: NOERROR, no records */
		out.writeUInt16BE(0, 6);
		return Buffer.concat([out, question]);
	}
	out.writeUInt16BE(1, 6);
	const rr = Buffer.alloc(16);
	rr.writeUInt16BE(0xc00c, 0);           /* name: pointer to offset 12 */
	rr.writeUInt16BE(1, 2);                /* type A */
	rr.writeUInt16BE(1, 4);                /* class IN */
	rr.writeUInt32BE(60, 6);               /* ttl */
	rr.writeUInt16BE(4, 10);
	rr.set(answer.split('.').map(Number), 12);
	return Buffer.concat([out, question, rr]);
}

/* ---- the fake zone ---------------------------------------------------- *
 * Same method shapes as net-host.mjs's SocketHost; `poll` honours its
 * timeout, which is what makes the adapter's slices real blocking waits
 * instead of a spin (the deployed worker's waitFor does the same). */
class FakeZone {
	constructor(mode, answer, onPoll) {
		this.mode = mode;                 /* 'ok' | 'silent' */
		this.answer = answer;
		this.onPoll = onPoll;
		this.queues = new Map();
		this.raw = new Set();
		this.icmp = { attempts: 0, replies: 0, seqs: [] };
		this.polls = 0;
		this.pollMs = 0;
		this.dns = { queries: 0, answered: 0 };
	}
	socket(fd, domain, type) {
		this.queues.set(fd | 0, []);
		if (domain === 2 && (type & 0xff) === 3) this.raw.add(fd | 0);
		return fd;
	}
	bind() { return 0; }
	/* A raw ICMP descriptor only records its peer (a real one sends
	 * nothing here either). */
	connect(fd) { return this.raw.has(fd | 0) ? 0 : -110; }
	shutdown() { return 0; }
	send() { return -110; }
	recv(fd, max) {
		const queue = this.queues.get(fd | 0) || [];
		if (!queue.length) {
			if (this.raw.has(fd | 0)) sleepSync(ICMP_RAW_RECV_WAIT_MS);
			return { n: -11 };
		}
		const first = queue.shift();
		return { n: Math.min(first.bytes.length, max | 0), bytes: first.bytes };
	}
	sendto(fd, data, host, port) {
		const bytes = data instanceof Uint8Array ? data
			: data instanceof ArrayBuffer ? new Uint8Array(data)
				: new Uint8Array(0);
		if (this.raw.has(fd | 0)) return this.rawSendto(fd, bytes, host, port);
		if ((port | 0) !== 53) return -110;
		this.dns.queries += 1;
		this.dns.answered += 1;
		this.queues.get(fd | 0).push({
			bytes: Uint8Array.from(dnsReply(bytes, this.answer)),
			host: '127.0.0.1',
			port: 53,
		});
		return bytes.length;
	}
	rawSendto(fd, bytes, host, port) {
		this.icmp.attempts += 1;
		const request = Buffer.from(bytes);
		const message = icmpMessageOf(request);
		if (message.length >= 8) this.icmp.seqs.push(message.readUInt16BE(6));
		if (this.mode === 'silent') return request.length;
		const reply = Buffer.from(message);
		if (reply.length >= 8) {
			reply[0] = 0;                 /* echo reply */
			reply[1] = 0;
			reply.writeUInt16BE(0, 2);
			reply.writeUInt16BE(checksum16(reply), 2);
		}
		const src = Buffer.from(ICMP_SRC.split('.').map(Number));
		const ipPacket = ipv4Packet(src, src, ICMP_TTL, reply);
		this.icmp.replies += 1;
		this.queues.get(fd | 0).push({
			bytes: Uint8Array.from(ipPacket),
			host: ICMP_SRC,
			port: port | 0,
		});
		return request.length;
	}
	recvfrom(fd, max) {
		const queue = this.queues.get(fd | 0) || [];
		if (!queue.length) {
			if (this.raw.has(fd | 0)) sleepSync(ICMP_RAW_RECV_WAIT_MS);
			return { n: -11 };
		}
		const first = queue.shift();
		const n = Math.min(first.bytes.length, max | 0);
		return { n, bytes: first.bytes.subarray(0, n),
			host: first.host, port: first.port };
	}
	/* net-host.openRaw() requires this to exist (it refuses the raw socket
	 * with EOPNOTSUPP otherwise, which is a different test's subject). */
	icmpEcho() { return null; }
	close(fd) {
		this.raw.delete(fd | 0);
		this.queues.delete(fd | 0);
		return 0;
	}
	getsockopt() { return -92; }             /* ENOPROTOOPT, like the worker */
	getsockname() { return null; }
	getpeername() { return null; }
	poll(fd, events, timeoutMs) {
		this.polls += 1;
		if (this.onPoll) this.onPoll();
		const queue = this.queues.get(fd | 0) || [];
		if (queue.length) return 0x1;        /* POLLIN, like readiness() */
		const wait = Math.max(0, Math.min(timeoutMs | 0, ICMP_RAW_RECV_WAIT_MS));
		if (wait > 0) {
			this.pollMs += wait;
			sleepSync(wait);             /* the deployed waitFor() */
		}
		return (this.queues.get(fd | 0) || []).length ? 0x1 : 0;
	}
}

/* ==========================================================================
 * The guest thread.
 * ======================================================================= */
let lastTick = 0;
const zone = new FakeZone(workerData.icmp || 'ok',
	workerData.answer || '1.2.3.4', () => {
		if (!workerData.ticks) return;
		const now = Date.now();
		if (now - lastTick < TICK_MS) return;
		lastTick = now;
		post({ ch: 'tick', tick: sample() });
	});
let rt = null;
const t0 = Date.now();

/* One live sample of the adapter's own counters (see the header). */
function sample() {
	let stats = null;
	try { stats = rt ? rt.stats() : null; } catch { stats = null; }
	const signal = (stats && stats.signal) || {};
	const timers = (stats && stats.timers) || {};
	const syscalls = (stats && stats.syscalls) || {};
	return {
		at: Date.now() - t0,
		takes: signal.takes | 0,
		adopted: signal.adopted | 0,
		adoptedDropped: signal.adoptedDropped | 0,
		hostTakes: signal.hostTakes | 0,
		handlerDelivery: signal.handlerDelivery === true,
		runtimeImports: signal.runtimeImports === true,
		interrupted: timers.interrupted | 0,
		fired: timers.fired | 0,
		timerDropped: timers.dropped | 0,
		recvfrom: syscalls.recvfrom | 0,
		poll: syscalls.poll | 0,
		guestCalls: (stats && stats.guestCalls) || 0,
		probes: zone.icmp.attempts,
	};
}

const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const ttyHost = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));
const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));

const tty = new ttyHost.SabTty(workerData.sab, { log: () => {} });
try {
	const gz = fs.readFileSync(path.join(PAGE, CONTAINER_REL));
	const parsed = firmware.parseFirmwareContainerAny(gunzipSync(gz));
	const manifest = parsed.manifest;
	const guestModule = firmware.firmwareGuestModule(parsed);
	const fsObj = new vfs.ImageFs(manifest, parsed.blob);
	fsObj.cwd = '/';
	rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build',
			'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guestModule.bytes),
		image: { manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest, modules: parsed.modules },
		fs: fsObj,
		net: zone,
		tty,
		/* The page's own option (web/worker.js): the image's shell runs on a
		 * pty slave whose master is this ring, so the typed bytes, the echo
		 * and the line discipline are the deployed ones. */
		consolePty: true,
		argv: ['/bin/sh'],
		envp: PAGE_ENVP.slice(),
		log: () => {},
	});
} catch (err) {
	post({ ch: 'boot-error', error: String((err && err.stack) || err) });
	parentPort.close();
}

if (rt) {
	post({ ch: 'ready', bootMs: Date.now() - t0 });
	Atomics.store(new Int32Array(workerData.sab),
		ttyLayout.TTY_INDEX.GUEST_STATE, 1);
	let result = null;
	let error = null;
	try {
		result = rt.run();
	} catch (err) {
		error = String((err && err.stack) || err);
	}
	Atomics.store(new Int32Array(workerData.sab),
		ttyLayout.TTY_INDEX.GUEST_STATE, 0);
	let stats = null;
	try { stats = rt.stats(); } catch { stats = null; }
	post({
		ch: 'exit',
		rc: result ? result.exitCode : null,
		error,
		stats,
		sample: sample(),
		zone: {
			probes: zone.icmp.attempts,
			replies: zone.icmp.replies,
			seqs: zone.icmp.seqs.slice(),
			polls: zone.polls,
			pollMs: zone.pollMs,
			dnsQueries: zone.dns.queries,
		},
		runMs: Date.now() - t0,
	});
}
parentPort.close();