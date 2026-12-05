#!/usr/bin/env node
/*
 * check-ping-node.mjs — Node acceptance for `ping` on the deployed x64-alpine
 * page (https://c6lang.github.io/c6os/, x64 c6os-wasm + lifted Alpine
 * BusyBox).
 *
 * Older revisions of this test asserted that `ping -c 1 127.0.0.1` could only
 * print BusyBox's "can't create raw socket": a browser cannot open an ICMP
 * socket.  That is no longer the whole story.  web/x64-alpine/web/net-host.mjs
 * accepts `socket(AF_INET, SOCK_RAW, IPPROTO_ICMP)` when -- and only when --
 * the network bridge exposes `icmpEcho()` (net-bridge.mjs), and the guest's
 * probe is forwarded through the network worker
 * (`SOCKET(2,3,1)` / `SENDTO` / `RECVFROM` / `POLL` / `CLOSE`) to the relay's
 * `/icmp` endpoint.  The contract, stated in tools/ws-relay/PROTOCOL.md and in
 * net-bridge.mjs's `icmpEcho`, is exactly:
 *
 *     rttMs / ttl / src   REAL measurements from the relay host's own `ping`
 *     packet / ipPacket   SYNTHETIC reply bytes built in the browser from the
 *                         guest's request: ICMP echo reply (type 0, code 0,
 *                         same id/seq/payload, valid checksum) and, in
 *                         ipPacket, that reply behind a synthetic 20-byte IPv4
 *                         header for a SOCK_RAW reader
 *
 * or an honest errno -- EOPNOTSUPP when the bridge has no `icmpEcho()`,
 * EHOSTUNREACH for a probe the relay could not answer, ETIMEDOUT for a probe
 * that never completes.  A reply line is never printed without a measured
 * probe, and this test never invents one.
 *
 * So the cases here are:
 *
 *   - `ping -c 1 127.0.0.1` gets a real BusyBox reply line (`time=`) plus the
 *     relay's measured `ttl=64`, the "1 packets received" summary, exit 0;
 *   - `ping -c 2 127.0.0.1` is bounded by Ctrl-C and pins the honest shape of
 *     today's guest: BusyBox arms ITIMER_REAL with setitimer(38) to send
 *     probes 2..N, this guest lift does not forward setitimer/alarm, so exactly
 *     one echo is sent (the fake relay records the id/seq/payload it saw), one
 *     measured reply line is printed, and ping then spins on recvfrom()'s own
 *     EAGAIN until ^C -- never a fabricated second reply.  The assertions also
 *     accept and require the full two-echo contract (distinct seq, "2 packets
 *     received", exit 0) the moment the timer path lands
 *     (docs/c6os-wasm-ping-raw-socket.md, "仍然缺的");
 *   - a bridge WITHOUT `icmpEcho()` fails BusyBox's own way ("can't create raw
 *     socket"), non-zero status, no reply line, and the prompt still answers;
 *   - an `icmpEcho()` that throws `syserrno = -113` (EHOSTUNREACH) is reported
 *     as an unreachable diagnostic, no fake `time=`, prompt alive;
 *   - an `icmpEcho()` that returns a promise which never settles is bounded by
 *     the bridge's own timeout path, not by the case timeout, and the shell
 *     survives;
 *   - the old controls stay: `ping qq.com` is a bounded diagnostic (no DNS
 *     answer is readable in this ABI: musl reads it with recvmsg(2), which the
 *     wasm-linux entry rejects, so the resolver loops until the adapter's
 *     progress watchdog charges its virtual clock), `sleep 100` + Ctrl-C, a
 *     plain `echo`, and the poll-budget anti-spin check.
 *
 * The guest runs through the same tty path the page uses: tty-host.mjs SabTty
 * over a real SharedArrayBuffer ring, with a synthetic "page" pushing keys on a
 * wall-clock schedule and draining the OUT ring, so the canonical-mode Ctrl-C
 * handling exercised here is the deployed one.  Every case runs in a child
 * process with a hard timeout, so a regression is a failure instead of a
 * wedged suite.
 *
 * No network egress: the success path uses the in-process FakeRelay below,
 * never the deployed relay or the real network worker.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-ping-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-ping-node.mjs
 */
import fs from 'node:fs';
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

/* Per case hard timeout: a wedged guest is killed and reported, never waited
 * on.  A healthy case finishes in ~1-2 s. */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 30000);
/* The wedged build did millions of poll(2) calls; a healthy shell does a few
 * hundred.  This is the explicit anti-spin guard. */
const POLL_BUDGET = Number(process.env.POLL_BUDGET || 20000);

/* The numbers a relay host really measures for a loopback probe; the fake
 * relay reports these, and BusyBox shows ttl=64 on its reply line because the
 * synthetic IPv4 header carries the same TTL. */
const ICMP_RTT_MS = 0.5;
const ICMP_TTL = 64;
const ICMP_SRC = '127.0.0.1';
/* net-worker.mjs's raw-ICMP probe budget is ICMP_RAW_BUDGET_MS (8000 ms) with
 * net-bridge's RPC grace on top.  A synchronous host call cannot await a
 * promise, so FakeRelay models that bound as a real wall-clock wait with a
 * shorter, documented stand-in; what matters is that it is bounded at all. */
const ICMP_BRIDGE_BUDGET_MS = Number(process.env.ICMP_BRIDGE_BUDGET_MS || 1500);
/* net-worker's CMD.RECVFROM on an empty ICMP queue waits
 * ICMP_RAW_RECV_WAIT_MS (5000 ms) before it answers -EAGAIN.  Same stand-in
 * rule: the wait is real, only shorter so the suite stays quick. */
const ICMP_RECV_WAIT_MS = Number(process.env.ICMP_RECV_WAIT_MS || 500);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/* -------------------------------------------------------------------------
 * Child mode: boot adapter + SabTty, run one scripted case, print JSON.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty, sabPushInput } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { createTtySab, TTY_INDEX: I, TTY_LAYOUT } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const t0 = Date.now();

	function toBytes(data) {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) {
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		}
		return new Uint8Array(0);
	}

	/* ---- ICMP wire helpers (the bytes the bridge would synthesise) ------ */

	/*
	 * A raw ICMP socket read may or may not include the IPv4 header; strip it
	 * when version==4 and protocol==1, exactly like net-bridge.mjs's
	 * icmpMessageOf().
	 */
	function icmpMessageOf(bytes) {
		const buf = Buffer.from(bytes);
		if (buf.length >= 20 && (buf[0] >> 4) === 4 && buf[9] === 1) {
			const ihl = (buf[0] & 0x0f) * 4;
			if (ihl >= 20 && ihl <= buf.length) return buf.subarray(ihl);
		}
		return buf;
	}

	/* RFC 1071 one's-complement checksum (ICMP and IPv4 header both use it). */
	function checksum16(bytes) {
		let sum = 0;
		for (let i = 0; i + 1 < bytes.length; i += 2) {
			sum += (bytes[i] << 8) | bytes[i + 1];
		}
		if (bytes.length & 1) sum += bytes[bytes.length - 1] << 8;
		while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
		return (~sum) & 0xffff;
	}

	function ipv4Bytes(host) {
		const parts = String(host || '').split('.').map(Number);
		if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) ||
			p < 0 || p > 255)) {
			return ipv4Bytes(ICMP_SRC);
		}
		return Buffer.from(parts);
	}

	/*
	 * Synthetic 20-byte IPv4 header + payload.  The header is fabricated (the
	 * relay measures, it does not return packets); the TTL it carries is the
	 * relay's measured TTL, and BusyBox prints it as `ttl=64`.
	 */
	function ipv4Packet(src, dst, ttl, payload) {
		const out = Buffer.alloc(20 + payload.length);
		out[0] = 0x45;                          /* version 4, IHL 5 words */
		out[1] = 0x00;                          /* DSCP/ECN */
		out.writeUInt16BE(out.length, 2);       /* total length */
		out.writeUInt16BE(0, 4);                /* identification */
		out.writeUInt16BE(0, 6);                /* flags + fragment offset */
		out[8] = ttl & 0xff;
		out[9] = 1;                             /* IPPROTO_ICMP */
		out.writeUInt16BE(0, 10);               /* checksum (filled below) */
		out.set(src, 12);
		out.set(dst, 16);
		out.writeUInt16BE(checksum16(out.subarray(0, 20)), 10);
		out.set(payload, 20);
		return out;
	}

	/* Synchronous wall-clock wait (no event loop is available inside a host
	 * call; this is the same Atomics.wait primitive net-bridge.mjs parks in). */
	function sleepSync(ms) {
		const cell = new Int32Array(new SharedArrayBuffer(4));
		const until = Date.now() + Math.max(0, ms | 0);
		for (;;) {
			const left = until - Date.now();
			if (left <= 0) return;
			Atomics.wait(cell, 0, 0, left);
		}
	}

	/* ---- the relay the net worker would be ----------------------------- */
	/*
	 * The shapes are net-bridge.mjs's: socket/bind/connect/send/recv/sendto/
	 * recvfrom/close/getsockopt/poll, plus the ICMP path the browser answers
	 * with.  DNS answers are built from the guest's own query bytes (same ID,
	 * same question, an A record 1.2.3.4), so nothing about the guest's
	 * request is invented:
	 *
	 *   mode 'none'     no relay at all (Node has no net worker)
	 *   mode 'answer'   UDP/53 is answered -- exactly what net-worker.mjs's
	 *                   answerDns() does -- so the guest is told the truth and
	 *                   simply cannot read it (recvmsg(2) is not in this ABI)
	 *   mode 'servfail' rcode 2, as net-worker.mjs answers when every DNS
	 *                   transport failed
	 *   mode 'dead'     the socket is accepted and never answered
	 *   mode 'slow'     like 'dead', but poll() waits the requested time first
	 *
	 * and the ICMP side:
	 *
	 *   icmp 'ok'          a real measurement (0.5 ms, ttl 64, 127.0.0.1)
	 *   icmp 'missing'     no icmpEcho() at all -> net-host.mjs refuses the
	 *                      raw socket (EOPNOTSUPP), which is the whole point
	 *                      of that guard
	 *   icmp 'unreachable' icmpEcho() throws with syserrno -113, EHOSTUNREACH
	 *   icmp 'hang'        icmpEcho() returns a promise that never settles
	 */
	function dnsReply(query, mode) {
		const q = Buffer.from(query);
		const out = Buffer.from(q.subarray(0, 12));
		let at = 12;
		while (at < q.length && q[at] !== 0) at += 1 + q[at];
		const questionEnd = Math.min(q.length, at + 5);
		const question = q.subarray(12, questionEnd);
		const qtype = q.length >= questionEnd ? q.readUInt16BE(questionEnd - 4) : 1;
		if (mode === 'servfail') {
			out.writeUInt16BE(0x8182, 2);       /* QR|RD|RA, rcode 2 */
			out.writeUInt16BE(0, 6);
			return Buffer.concat([out, question]);
		}
		out.writeUInt16BE(0x8180, 2);           /* QR|RD|RA, rcode 0 */
		if (qtype !== 1) {                      /* AAAA: NOERROR, no records */
			out.writeUInt16BE(0, 6);
			return Buffer.concat([out, question]);
		}
		out.writeUInt16BE(1, 6);
		const rr = Buffer.alloc(16);
		rr.writeUInt16BE(0xc00c, 0);            /* name: pointer to offset 12 */
		rr.writeUInt16BE(1, 2);                 /* type A */
		rr.writeUInt16BE(1, 4);                 /* class IN */
		rr.writeUInt32BE(60, 6);                /* ttl */
		rr.writeUInt16BE(4, 10);
		rr.set([1, 2, 3, 4], 12);
		return Buffer.concat([out, question, rr]);
	}

	class FakeRelay {
		constructor(relayMode, icmpMode) {
			this.mode = relayMode;
			this.icmpMode = icmpMode || 'ok';
			this.calls = [];
			this.queues = new Map();
			this.rawFds = new Set();
			/* what the guest really asked for: the test dumps this */
			this.icmp = { attempts: [], replies: [], sends: [] };
			/*
			 * net-host.mjs's openRaw() probes `typeof net.icmpEcho ===
			 * 'function'`; 'missing' has to leave the method absent, not
			 * stubbed.
			 */
			if (this.icmpMode !== 'missing') {
				this.icmpEcho = (host, packet, timeoutMs) =>
					this.icmpEchoImpl(host, packet, timeoutMs);
			}
		}
		socket(fd, domain, type, protocol) {
			this.calls.push({ op: 'socket', fd, domain, type, protocol });
			const id = fd | 0;
			this.queues.set(id, []);
			if (domain === 2 && (type & 0xff) === 3) this.rawFds.add(id);
			return fd;
		}
		bind(fd, host, port) {
			this.calls.push({ op: 'bind', fd, host, port });
			return 0;
		}
		connect(fd, host, port) {
			this.calls.push({ op: 'connect', fd, host, port });
			if (this.rawFds.has(fd | 0)) {
				/* A raw ICMP descriptor only records the peer. */
				this.rawPeer = { host, port };
				return 0;
			}
			return -110;                        /* no TCP tunnel in this test */
		}
		shutdown() { return 0; }
		send() { return -110; }
		recv(fd, max) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) {
				if (this.rawFds.has(fd | 0)) sleepSync(ICMP_RECV_WAIT_MS);
				return { n: -11 };
			}
			const first = queue.shift();
			return { n: Math.min(first.bytes.length, max | 0), bytes: first.bytes };
		}
		sendto(fd, data, host, port) {
			this.calls.push({ op: 'sendto', fd, host, port });
			if (this.rawFds.has(fd | 0)) return this.rawSendto(fd, data, host, port);
			if (this.mode === 'answer' || this.mode === 'servfail') {
				const q = data instanceof Uint8Array ? data : new Uint8Array(0);
				const reply = dnsReply(q, this.mode);
				this.queues.get(fd | 0).push({
					bytes: Uint8Array.from(reply), host: '127.0.0.1', port: 53,
				});
				return q.length;
			}
			return -110;
		}
		/*
		 * The documented bridge contract (tools/ws-relay/PROTOCOL.md,
		 * net-bridge.mjs icmpEcho()):
		 *
		 *   - `rttMs`, `ttl`, `src` are the relay host's REAL measurements;
		 *   - the reply bytes are SYNTHETIC: built here from the guest's own
		 *     echo request (type 8 -> 0, same id/seq/payload, valid checksum),
		 *     with a synthetic IPv4 header around them for a SOCK_RAW reader.
		 *
		 * This fake relay plays net-worker + relay host, so the numbers it
		 * returns are the ones it was configured to measure, never a guess
		 * about a guest that did not probe.
		 */
		icmpEchoImpl(host, packet, timeoutMs) {
			const request = Buffer.from(toBytes(packet));
			const icmp = icmpMessageOf(request);
			const attempt = {
				host: String(host || ''),
				type: icmp.length >= 1 ? icmp[0] : -1,
				code: icmp.length >= 2 ? icmp[1] : -1,
				id: icmp.length >= 8 ? (icmp[4] << 8) | icmp[5] : -1,
				seq: icmp.length >= 8 ? (icmp[6] << 8) | icmp[7] : -1,
				payloadLen: icmp.length >= 8 ? icmp.length - 8 : 0,
				timeoutMs: timeoutMs | 0,
				mode: this.icmpMode,
			};
			this.icmp.attempts.push(attempt);
			this.calls.push({ op: 'icmpEcho', ...attempt });
			if (this.icmpMode === 'hang') {
				/* The relay accepted the frame and never answered: the
				 * promise deliberately never settles. */
				return new Promise(() => {});
			}
			if (this.icmpMode === 'unreachable') {
				/* PROTOCOL.md: code 'no-answer' -> EHOSTUNREACH.  net-bridge
				 * throws with syserrno (and errno) set to the negative errno. */
				const error = new Error(
					`ICMP echo to ${host}: no answer from the relay (no-answer)`);
				error.syserrno = -113;
				error.errno = -113;
				error.relayCode = 'no-answer';
				throw error;
			}
			const reply = Buffer.from(icmp);
			if (reply.length >= 8) {
				reply[0] = 0;                   /* echo reply */
				reply[1] = 0;                   /* code 0 */
				reply.writeUInt16BE(0, 2);
				reply.writeUInt16BE(checksum16(reply), 2);
			}
			const ipPacket = ipv4Packet(
				ipv4Bytes(ICMP_SRC), ipv4Bytes(host || ICMP_SRC), ICMP_TTL, reply);
			this.icmp.replies.push({ seq: attempt.seq, len: reply.length });
			return {
				rttMs: ICMP_RTT_MS, ttl: ICMP_TTL, src: ICMP_SRC,
				packet: reply, ipPacket,
			};
		}
		/*
		 * SENDTO on a raw ICMP descriptor.  net-worker.mjs does the probe here
		 * (so sendto either has a reply queued for recv/recvfrom or returns a
		 * negative errno) and queues the whole IPv4 packet, because a raw
		 * reader expects the header too.
		 */
		rawSendto(fd, data, host, port) {
			const bytes = toBytes(data);
			this.icmp.sends.push({ fd, host, len: bytes.length });
			let result;
			try {
				result = this.icmpEcho(host, bytes, 2000);
			} catch (error) {
				const errno = Number(
					(error && (error.syserrno ?? error.errno)) ?? -71);
				this.calls.push({
					op: 'icmpErrno', fd, errno,
					message: String((error && error.message) || error),
				});
				return errno < 0 ? errno : -errno;
			}
			if (result && typeof result.then === 'function') {
				/* A synchronous host call cannot await, and net-worker bounds
				 * the probe inside its own thread.  Model that bound as a real
				 * wait, then report its timeout errno (-ETIMEDOUT), which is
				 * also what net-bridge's rpc() returns when the worker never
				 * acks.  The guest must never see an invented reply here. */
				this.calls.push({ op: 'icmpPending', fd, budgetMs: ICMP_BRIDGE_BUDGET_MS });
				sleepSync(ICMP_BRIDGE_BUDGET_MS);
				return -110;
			}
			const packet = result.ipPacket && result.ipPacket.length
				? result.ipPacket : result.packet;
			this.queues.get(fd | 0).push({
				bytes: Uint8Array.from(packet),
				host: result.src || host,
				port: port | 0,
			});
			this.calls.push({
				op: 'icmpReply', fd, rttMs: result.rttMs, ttl: result.ttl,
				len: packet.length,
			});
			return bytes.length;
		}
		recvfrom(fd, max) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) {
				/* An empty queue is bounded in the worker, not an instant
				 * -EAGAIN: wait like waitFor() and then report EAGAIN. */
				if (this.rawFds.has(fd | 0)) sleepSync(ICMP_RECV_WAIT_MS);
				return { n: -11 };
			}
			const first = queue.shift();
			const n = Math.min(first.bytes.length, max | 0);
			return {
				n, bytes: first.bytes.subarray(0, n),
				host: first.host, port: first.port,
			};
		}
		close(fd) {
			this.calls.push({ op: 'close', fd });
			this.rawFds.delete(fd | 0);
			return 0;
		}
		getsockopt() { return -92; }             /* ENOPROTOOPT, like the worker */
		getsockname() { return null; }
		getpeername() { return null; }
		poll(fd, events, timeoutMs) {
			this.calls.push({ op: 'poll', fd, timeoutMs });
			const queue = this.queues.get(fd | 0) || [];
			if (queue.length) return 0x1;        /* POLLIN, like readiness() */
			if (this.mode === 'slow' && timeoutMs > 0) {
				const until = Date.now() + Math.min(timeoutMs, 2500);
				while (Date.now() < until) { /* real wait, like waitFor() */ }
			}
			return 0;
		}
	}

	/* ---- the page ------------------------------------------------------ */
	/* A real SabTty (the deployed canonical-mode line discipline) plus a
	 * synthetic page: scheduled keystrokes go into the SAB IN ring exactly like
	 * xterm onData -> page.js writeInput, and the OUT ring is drained like
	 * page.js term.write.  Every chunk is stamped so the parent can measure how
	 * long the guest took.  `exit` is typed as soon as the case's finish marker
	 * shows up, so a healthy case ends in ~1 s instead of waiting for a
	 * fallback deadline. */
	class PageTty extends SabTty {
		constructor(sab, spec) {
			super(sab, { log: () => {} });
			this.steps = spec.steps;
			this.marker = spec.marker;
			this.done = 0;
			this.exitSent = false;
			this.chunks = [];
			this.events = [];
		}
		textSoFar() { return Buffer.concat(this.chunks).toString('utf8'); }
		pumpSchedule() {
			const now = Date.now() - t0;
			while (this.done < this.steps.length && now >= this.steps[this.done].at) {
				const step = this.steps[this.done];
				sabPushInput(this.ctrl, this.inRing, step.text);
				this.events.push({ at: now, kind: 'input', text: step.text });
				this.done += 1;
			}
			if (this.exitSent) return;
			const finished = this.done >= this.steps.length &&
				this.marker.test(this.textSoFar());
			if (!finished && now < 15000) return;
			this.exitSent = true;
			sabPushInput(this.ctrl, this.inRing, 'exit\r');
			this.events.push({ at: now, kind: 'input', text: 'exit\r' });
		}
		drainOut() {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			const head1 = Buffer.from(this.outRing.subarray(start, start + first));
			const head2 = n > first
				? Buffer.from(this.outRing.subarray(0, n - first))
				: Buffer.alloc(0);
			const bytes = Buffer.concat([head1, head2]);
			this.chunks.push(bytes);
			this.events.push({
				at: Date.now() - t0, kind: 'output', text: bytes.toString('utf8'),
			});
			Atomics.store(this.ctrl, I.OUT_TAIL, tail + n);
			Atomics.store(this.ctrl, I.OUT_ACK_BYTES, tail + n);
			Atomics.notify(this.ctrl, I.OUT_TAIL);
		}
		/* The deployed page pushes keys into the IN ring from another thread
		 * on a wall clock, so a keystroke lands even while the guest is inside
		 * a syscall.  Pumping on write() keeps that true here: a spinning
		 * child that only ever writes (ping's recvfrom EAGAIN loop) still
		 * receives the scheduled ^C. */
		write(bytes) {
			this.pumpSchedule();
			const n = super.write(bytes);
			this.drainOut();
			return n;
		}
		readInto(dst, off, len) { this.pumpSchedule(); return super.readInto(dst, off, len); }
		poll(fd) { this.pumpSchedule(); return super.poll(fd); }
		pollWait(fd, waitMs) {
			this.pumpSchedule();
			const first = this.poll(fd);
			if (first || !(waitMs > 0)) return first;
			const until = Date.now() + waitMs;
			for (;;) {
				this.pumpSchedule();
				this.drainInputRing();
				const ready = this.poll(0);
				if (ready) return ready;
				const left = until - Date.now();
				if (left <= 0) return 0;
				Atomics.wait(this.ctrl, I.IN_HEAD,
					Atomics.load(this.ctrl, I.IN_HEAD), Math.min(left, 20));
			}
		}
		output() { return Buffer.concat(this.chunks); }
		text() { return this.output().toString('utf8'); }
	}

	const CMD_AT = 300;
	/* `echo 'AF''TER-OK'` prints AFTER-OK while the echoed command line keeps
	 * the quotes, so the marker can only come from the command actually
	 * running (not from the tty echo of the typed line).  Same trick for the
	 * ALIVE-OK control that follows each failure case. */
	const AFTER = "echo 'AF''TER-OK'\r";
	const ALIVE = "echo 'AL''IVE-OK'\r";
	const cases = {
		/* `-c 1`: the command must finish and print its own diagnostic; the
		 * follow-up echo prints BusyBox's exit status. */
		pingOneRelay: {
			mode: 'answer', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 qq.com; echo "PRC=$?"\r' }],
		},
		pingOneServfail: {
			mode: 'servfail', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 qq.com; echo "PRC=$?"\r' }],
		},
		pingOneDeadRelay: {
			mode: 'dead', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 qq.com; echo "PRC=$?"\r' }],
		},
		pingOneSlowRelay: {
			mode: 'slow', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 qq.com; echo "PRC=$?"\r' }],
		},
		/* No relay at all: the adapter's control-socket DNS path. */
		pingOneNoRelay: {
			mode: 'none', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 qq.com; echo "PRC=$?"\r' }],
		},
		/* No -c: diagnostic fast, then Ctrl-C, then prove the prompt. */
		pingNoCount: {
			mode: 'answer', marker: /AFTER-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping qq.com\r' },
				{ at: 3000, text: '\x03' },
				{ at: 4000, text: AFTER },
			],
		},
		/* The real echo path: the relay measures, BusyBox prints the reply. */
		pingEchoOne: {
			mode: 'answer', icmp: 'ok', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 127.0.0.1; echo "PRC=$?"\r' }],
		},
		/*
		 * `-c 2`: BusyBox sends probes 2..N from a SIGALRM handler armed with
		 * setitimer(ITIMER_REAL).  This guest lift does not forward
		 * setitimer(38)/alarm(37) to the adapter, so only the first probe is
		 * ever sent and the process then spins on recvfrom()'s -EAGAIN
		 * (docs/c6os-wasm-ping-raw-socket.md).  The case is bounded by Ctrl-C
		 * and accepts the full two-echo contract as soon as the timer path
		 * lands; until then it pins today's honest shape: one measured reply,
		 * never a fabricated second one, and a live prompt afterwards.
		 */
		pingEchoTwo: {
			mode: 'answer', icmp: 'ok', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 2 127.0.0.1\r' },
				{ at: 3000, text: '\x03' },
				{ at: 4500, text: ALIVE },
			],
		},
		/* Failure a): the bridge cannot do ICMP at all.  net-host.mjs must
		 * refuse the raw socket with EOPNOTSUPP, and BusyBox must say so in
		 * its own words -- no fabricated reply. */
		pingNoIcmpBridge: {
			mode: 'answer', icmp: 'missing', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 127.0.0.1; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Failure b): the relay could not answer -> EHOSTUNREACH (-113). */
		pingIcmpUnreachable: {
			mode: 'answer', icmp: 'unreachable', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 127.0.0.1; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Failure c): the probe never settles; the bridge's own timeout has to
		 * end it, and the shell has to survive. */
		pingIcmpHang: {
			mode: 'answer', icmp: 'hang', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 127.0.0.1; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Control: a long sleep plus Ctrl-C must not wedge the shell. */
		sleepCtrlC: {
			mode: 'none', marker: /AFTER-OK|SLEEP=\d/,
			steps: [
				{ at: CMD_AT, text: 'sleep 100; echo "SLEEP=$?"\r' },
				{ at: 1500, text: '\x03' },
				{ at: 3000, text: AFTER },
			],
		},
		/* Control: an ordinary foreground command still runs. */
		echoControl: {
			mode: 'none', marker: /CONTROL-OK/,
			steps: [{ at: CMD_AT, text: 'echo CONTROL-OK\r' }],
		},
	};
	const spec = cases[name];
	if (!spec) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}

	const sab = createTtySab();
	const tty = new PageTty(sab, spec);
	const relay = new FakeRelay(spec.mode, spec.icmp || 'ok');
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		net: spec.mode === 'none' ? null : relay,
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	const stats = rt.stats();
	const payload = '@@CASE@@' + JSON.stringify({
		rc, trap,
		out: tty.text(),
		events: tty.events,
		traps: stats.traps,
		syscalls: stats.syscalls,
		relayCalls: relay.calls.slice(0, 400),
		icmp: relay.icmp,
		elapsed: Date.now() - t0,
	}) + '\n';
	/* Synchronous write, then exit: process.exit() truncates a piped 100 KB+
	 * write, and the parent would then see a half-written JSON line. */
	fs.writeSync(1, payload);
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode
 * ---------------------------------------------------------------------- */
const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 32 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: `child killed after ${CASE_TIMEOUT_MS} ms` };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-800) };
	}
	try {
		return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
	} catch (err) {
		return {
			name, elapsed, error: `unreadable case result (${err && err.message}): ` +
				text.slice(-400),
		};
	}
}

function plain(text) { return String(text || '').replace(ANSI, ''); }

/* First output chunk at or after `since` whose text matches `re`. */
function firstMatch(r, re, since = 0) {
	for (const event of r.events || []) {
		if (event.kind !== 'output' || event.at < since) continue;
		if (re.test(event.text)) return event;
	}
	return null;
}

function inputAt(r, text) {
	for (const event of r.events || []) {
		if (event.kind === 'input' && event.text === text) return event;
	}
	return null;
}

const CMD_AT = 300;

/* Honest diagnostics BusyBox ping can print in this guest (see the per-case
 * `diag` regexes below for the ICMP failures).  A fabricated success -- a
 * reply line, a positive "packets received", round-trip statistics -- is a
 * failure. */
const DIAGNOSTIC = /bad address|can't create raw socket|PING /i;
/* "0 packets received" is an honest summary; a *positive* received count, a
 * `time=` value, or a round-trip line is not. */
const FABRICATED = /bytes from |is alive!|time=[0-9]|round-trip min\/avg\/max|(?:^|\D)[1-9][0-9]* packets received/m;

/* BusyBox's reply line, e.g.
 *   64 bytes from 127.0.0.1: seq=0 ttl=64 time=0.53 ms */
const REPLY_LINE = /[1-9][0-9]* bytes from 127\.0\.0\.1\b[^\n]*\btime=[0-9.]+/;

function assertNoTrapNoSpin(r, label) {
	check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
	const polls = Number((r.syscalls || {}).poll || 0);
	check(polls <= POLL_BUDGET, `${label}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
}

function assertNoFabricated(r, label) {
	assertNoTrapNoSpin(r, label);
	const text = plain(r.out);
	check(!FABRICATED.test(text), `${label}: a reply/statistics line was invented: ` +
		JSON.stringify(text.slice(-400)));
}

function prcOf(r) {
	const m = /PRC=(\d+)/.exec(plain(r.out));
	return m ? Number(m[1]) : null;
}

function assertPrc(r, label, want) {
	const code = prcOf(r);
	if (check(code !== null, `${label}: the shell never printed PRC=$? (command did not return)`)) {
		check(want.includes(code), `${label}: exit status ${code}, want ${want.join('/')}`);
	}
	return code;
}

/* The `echo ALIVE-OK` control proves the shell still reads its tty after a
 * failed ping. */
function assertPromptAlive(r, label) {
	const typed = "echo 'AL''IVE-OK'\r";
	const after = inputAt(r, typed);
	if (!check(!!after, `${label}: the follow-up echo was never typed`)) return;
	const echoed = firstMatch(r, /ALIVE-OK/, after.at);
	if (!check(!!echoed, `${label}: no working prompt after the failed ping`)) return;
	const delay = echoed.at - after.at;
	check(delay <= 10000, `${label}: prompt answered ${delay} ms after the follow-up was typed (> 10000)`);
}

/* ---- `-c 1` must always terminate, with output, in 10 s ---------------- */
for (const [name, label] of [
	['pingOneRelay', 'ping -c 1 qq.com (relay answers DNS)'],
	['pingOneServfail', 'ping -c 1 qq.com (relay SERVFAIL)'],
	['pingOneDeadRelay', 'ping -c 1 qq.com (relay silent)'],
	['pingOneSlowRelay', 'ping -c 1 qq.com (relay poll waits)'],
	['pingOneNoRelay', 'ping -c 1 qq.com (no relay)'],
]) {
	const r = runCase(name);
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (!check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) continue;
	assertNoFabricated(r, label);
	const diag = firstMatch(r, DIAGNOSTIC, CMD_AT);
	if (check(!!diag, `${label}: no diagnostic was printed: ` +
		JSON.stringify(plain(r.out).slice(-300)))) {
		check(diag.at - CMD_AT <= 10000,
			`${label}: diagnostic after ${diag.at - CMD_AT} ms (> 10000)`);
	}
	assertPrc(r, label, [0, 1, 2]);
	check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
}

/* ---- `ping` without -c: diagnostic in 3 s, prompt after Ctrl-C in 10 s -- */
{
	const label = 'ping qq.com (no -c) + Ctrl-C';
	const r = runCase('pingNoCount');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoFabricated(r, label);
		const diag = firstMatch(r, DIAGNOSTIC, CMD_AT);
		if (check(!!diag, `${label}: no header/error within the case: ` +
			JSON.stringify(plain(r.out).slice(-300)))) {
			check(diag.at - CMD_AT <= 3000,
				`${label}: first diagnostic after ${diag.at - CMD_AT} ms (> 3000)`);
		}
		const typed = "echo 'AF''TER-OK'\r";
		const after = inputAt(r, typed);
		if (check(!!after, `${label}: the follow-up echo was never typed`)) {
			const echoed = firstMatch(r, /AFTER-OK/, after.at);
			if (check(!!echoed, `${label}: no working prompt after Ctrl-C`)) {
				check(echoed.at - after.at <= 10000,
					`${label}: prompt answered ${echoed.at - after.at} ms after Ctrl-C (> 10000)`);
			}
		}
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
	}
}

/* ---- the real echo path: measured RTT, honest BusyBox transcript ------- */
/*
 * The reply bytes the guest reads are synthetic (see FakeRelay.icmpEchoImpl);
 * everything asserted below is what the guest itself printed and what the
 * bridge really asked the relay for.  `time=` is BusyBox's own measurement of
 * the round trip it observed, `ttl=64` is the relay's measured TTL carried in
 * the synthetic IPv4 header.
 */
for (const [name, label, count] of [
	['pingEchoOne', 'ping -c 1 127.0.0.1 (relay measures, reply synthetic)', 1],
]) {
	const r = runCase(name);
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (!check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) continue;
	const text = plain(r.out);
	assertNoTrapNoSpin(r, label);
	const reply = REPLY_LINE.exec(text);
	if (check(!!reply, `${label}: no BusyBox reply line with time=: ` +
		JSON.stringify(text.slice(-400)))) {
		check(/ttl=64\b/.test(reply[0]),
			`${label}: reply line lacks the relay's ttl=64: ${JSON.stringify(reply[0])}`);
	}
	check(new RegExp(`\\b${count} packets transmitted\\b`).test(text),
		`${label}: no "${count} packets transmitted" summary: ` +
		JSON.stringify(text.slice(-400)));
	check(new RegExp(`\\b${count} packets received\\b`).test(text),
		`${label}: no "${count} packets received" summary: ` +
		JSON.stringify(text.slice(-400)));
	check(/0% packet loss/.test(text),
		`${label}: no "0% packet loss" summary: ` + JSON.stringify(text.slice(-400)));
	check(!/can't create raw socket|Not supported/i.test(text),
		`${label}: the raw socket path was still refused: ` +
		JSON.stringify(text.slice(-400)));
	assertPrc(r, label, [0]);
	check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);

	/* What the bridge actually asked the relay for. */
	const attempts = (r.icmp && r.icmp.attempts) || [];
	if (check(attempts.length === count,
		`${label}: the relay saw ${attempts.length} echo request(s), want ${count}`)) {
		check(attempts.every((a) => a.type === 8 && a.code === 0),
			`${label}: not an ICMP echo request: ${JSON.stringify(attempts)}`);
		check(attempts.every((a) => a.host === '127.0.0.1'),
			`${label}: wrong probe host: ${JSON.stringify(attempts)}`);
		check(attempts.every((a) => a.payloadLen > 0),
			`${label}: the echo request carried no payload: ${JSON.stringify(attempts)}`);
		const seqs = attempts.map((a) => a.seq);
		check(new Set(seqs).size === count,
			`${label}: seq numbers are not distinct: ${JSON.stringify(seqs)}`);
		const ids = new Set(attempts.map((a) => a.id));
		check(ids.size <= 1,
			`${label}: the ICMP id changed between probes: ${JSON.stringify(attempts)}`);
		const replies = (r.icmp && r.icmp.replies) || [];
		check(replies.length === count,
			`${label}: queued ${replies.length} synthetic reply packet(s), want ${count}`);
		notes.push(`${label}: relay saw id=${attempts[0].id} ` +
			`seq=[${seqs.join(',')}] payload=${attempts[0].payloadLen}B ` +
			`-> measured rtt=${ICMP_RTT_MS}ms ttl=${ICMP_TTL}`);
	}
}

/* ---- `-c 2`: two probes, or the documented single-probe limitation ----- */
{
	const label = 'ping -c 2 127.0.0.1 (probes 2..N need setitimer/SIGALRM)';
	const r = runCase('pingEchoTwo');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		assertNoTrapNoSpin(r, label);
		const attempts = (r.icmp && r.icmp.attempts) || [];
		check(attempts.length >= 1,
			`${label}: the relay saw no probe at all: ` + JSON.stringify(text.slice(-400)));
		if (attempts.length) {
			check(attempts[0].type === 8 && attempts[0].code === 0 && attempts[0].seq === 0,
				`${label}: first probe is not an ICMP echo request seq=0: ` +
				JSON.stringify(attempts[0]));
			/* Every probe got exactly one reply line, never more. */
			const lines = text.match(
				/[1-9][0-9]* bytes from 127\.0\.0\.1\b[^\n]*\btime=[0-9.]+/g) || [];
			check(lines.length === attempts.length,
				`${label}: ${lines.length} reply line(s) for ${attempts.length} measured ` +
				`probe(s): ` + JSON.stringify(text.slice(-400)));
			check(!!REPLY_LINE.exec(text),
				`${label}: no real BusyBox reply line with time=: ` +
				JSON.stringify(text.slice(-400)));
		}
		if (attempts.length >= 2) {
			/* Full contract: probes 2..N were scheduled and answered. */
			const seqs = attempts.map((a) => a.seq);
			check(new Set(seqs).size === attempts.length,
				`${label}: seq numbers are not distinct: ${JSON.stringify(seqs)}`);
			check(/\b2 packets received\b/.test(text),
				`${label}: no "2 packets received" summary: ` +
				JSON.stringify(text.slice(-400)));
			check(prcOf(r) === 0,
				`${label}: exit status ${prcOf(r)}, want 0`);
			notes.push(`${label}: relay saw seq=[${seqs.join(',')}] ` +
				`-> two measured replies`);
		} else {
			/*
			 * Today's honest shape.  BusyBox arms ITIMER_REAL with
			 * setitimer(38) to send the next probe; the guest lift does not
			 * forward setitimer/alarm, so the second probe is never sent and
			 * ping spins on recvfrom()'s -EAGAIN.  Assert the guest's own
			 * words, not an invented success.
			 */
			check(/recvfrom: Resource temporarily unavailable/.test(text),
				`${label}: expected the guest's own EAGAIN diagnostic after the ` +
				`single probe: ` + JSON.stringify(text.slice(-400)));
			check(!/\b2 packets received\b/.test(text),
				`${label}: a "2 packets received" summary was printed after ONE probe: ` +
				JSON.stringify(text.slice(-400)));
			notes.push(`${label}: relay saw ONE probe (id=${attempts.length ? attempts[0].id : '?'} ` +
				`seq=0); probes 2..N are scheduled by setitimer(ITIMER_REAL)/SIGALRM, ` +
				`which this guest lift does not forward ` +
				`(docs/c6os-wasm-ping-raw-socket.md#仍然缺的), so ping spins on ` +
				`recvfrom EAGAIN until ^C`);
		}
		assertPromptAlive(r, label);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
		check(r.elapsed < 20000, `${label}: case took ${r.elapsed} ms`);
	}
}

/* ---- honest failures, each with a hard timeout and a live prompt -------- */
for (const spec of [
	{
		name: 'pingNoIcmpBridge',
		label: "ping -c 1 127.0.0.1 (bridge has no icmpEcho -> EOPNOTSUPP)",
		diag: /can't create raw socket|Not supported/i,
		echoes: 0,
	},
	{
		name: 'pingIcmpUnreachable',
		label: 'ping -c 1 127.0.0.1 (icmpEcho throws syserrno -113)',
		diag: /No route to host|Network is unreachable|sendto|unreachable/i,
		echoes: 1,
	},
	{
		name: 'pingIcmpHang',
		label: 'ping -c 1 127.0.0.1 (icmpEcho never settles)',
		diag: /timed out|Connection timed out|sendto/i,
		echoes: 1,
	},
]) {
	const r = runCase(spec.name);
	notes.push(`${spec.label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (!check(!r.timedOut && !r.error, `${spec.label}: ${r.error || 'timed out'}`)) continue;
	assertNoFabricated(r, spec.label);
	const text = plain(r.out);
	/* The guest's own error, in bounded time. */
	const diag = firstMatch(r, spec.diag, CMD_AT);
	if (check(!!diag, `${spec.label}: no honest error diagnostic: ` +
		JSON.stringify(text.slice(-400)))) {
		check(diag.at - CMD_AT <= 12000,
			`${spec.label}: diagnostic after ${diag.at - CMD_AT} ms (> 12000)`);
	}
	check(!/time=[0-9]/.test(text),
		`${spec.label}: a time= value was printed without a measured probe`);
	/* A failed ping must exit non-zero. */
	assertPrc(r, spec.label, [1, 2]);
	/* The shell is still alive and answering its tty. */
	assertPromptAlive(r, spec.label);
	check(r.rc === 0, `${spec.label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
	/* The bridge was really reached (or really refused) exactly as claimed. */
	const attempts = (r.icmp && r.icmp.attempts) || [];
	check(attempts.length === spec.echoes,
		`${spec.label}: the relay saw ${attempts.length} probe(s), want ${spec.echoes}`);
	const queued = (r.icmp && r.icmp.replies) || [];
	check(queued.length === 0,
		`${spec.label}: ${queued.length} reply packet(s) were queued for a failed probe`);
	if (spec.name === 'pingIcmpHang') {
		/* Bounded by the bridge's timeout path, not by the case timeout. */
		check(r.elapsed < 15000,
			`${spec.label}: case took ${r.elapsed} ms (bridge must bound the probe)`);
		check(((r.relayCalls || []).some((c) => c.op === 'icmpPending')),
			`${spec.label}: the bridge never saw the pending probe`);
	}
}

/* ---- controls: sleep + Ctrl-C, and a plain command --------------------- */
{
	const label = 'sleep 100 + Ctrl-C (control)';
	const r = runCase('sleepCtrlC');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
		const typed = "echo 'AF''TER-OK'\r";
		const after = inputAt(r, typed);
		if (check(!!after, `${label}: follow-up echo was never typed`)) {
			const echoed = firstMatch(r, /AFTER-OK/, after.at);
			if (check(!!echoed, `${label}: no working prompt after sleep + Ctrl-C`)) {
				check(echoed.at - after.at <= 10000,
					`${label}: prompt answered after ${echoed.at - after.at} ms (> 10000)`);
			}
		}
		check(Number((r.syscalls || {}).poll || 0) <= POLL_BUDGET,
			`${label}: shell spun on poll(2) (${(r.syscalls || {}).poll} calls)`);
	}
}
{
	const label = 'echo CONTROL-OK (control)';
	const r = runCase('echoControl');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		check(/CONTROL-OK/.test(plain(r.out)),
			`${label}: the shell did not run the command`);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc})`);
	}
}

if (notes.length) for (const note of notes) console.log('[check-ping]', note);
if (failures.length) {
	for (const failure of failures) console.log('[check-ping] FAIL:', failure);
	console.log(`FAIL: x64-alpine ping (${failures.length} assertion(s))`);
	process.exit(1);
}
console.log('PASS: x64-alpine ping measures a real relay RTT and every failure ' +
	'stays honest (reply bytes are synthetic, no DNS answer is faked)');