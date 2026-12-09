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
 *   - `ping -c 1 1.2.3.4` (a remote literal) gets a real BusyBox reply line
 *     (`time=`) plus the relay's measured `ttl=64`, the "1 packets received"
 *     summary, exit 0.  The probe *target* is never 127/8 here: the adapter
 *     answers a loopback destination itself and must never ask the relay to
 *     ping it (LocalIcmpHost; check-ping-loopback-bridge-node.mjs pins that
 *     with a relay that counts what it was asked).  The reply *source* is
 *     127.0.0.1 because that is the source the relay really measured;
 *   - `ping -c N host` really sends N probes.  BusyBox sends probe 1 inline
 *     and arms ITIMER_REAL with setitimer(38) so probes 2..N come out of its
 *     SIGALRM handler; the adapter now runs that timer per process and raises
 *     SIGALRM through the same signal engine ^C uses (no second delivery
 *     path).  `ping -c 2 1.2.3.4` and `ping -c 3 qq.com` must therefore show
 *     N distinct seqs on the wire, N measured reply lines, "N packets
 *     transmitted, N packets received, 0% packet loss" and exit 0 -- with no
 *     `recvfrom: Resource temporarily unavailable` diagnostic anywhere.  The
 *     pre-timer shape (one echo, then recvfrom EAGAIN until ^C) is a FAILURE;
 *   - a direct-dispatch case pins the timer ABI and semantics themselves:
 *     it_value arms, it_interval repeats, it_value = 0 disarms, a one-shot
 *     fires exactly once, missed expirations coalesce into one pending
 *     SIGALRM(14), `old_value` reports the previous setting, alarm(2) is
 *     setitimer with interval 0 and returns the previous seconds,
 *     ITIMER_VIRTUAL/ITIMER_PROF are refused with -ENOSYS (no guest CPU
 *     clock), a bad `which` is -EINVAL, bad pointers are -EFAULT, and
 *     execve(2) leaves the new image disarmed;
 *   - a bridge WITHOUT `icmpEcho()` fails BusyBox's own way ("can't create raw
 *     socket"), non-zero status, no reply line, and the prompt still answers;
 *   - an `icmpEcho()` that throws `syserrno = -113` (EHOSTUNREACH) is reported
 *     as an unreachable diagnostic, no fake `time=`, prompt alive;
 *   - an `icmpEcho()` that returns a promise which never settles is bounded by
 *     the bridge's own timeout path, not by the case timeout, and the shell
 *     survives;
 *   - hostname resolution now really happens (docs/x64lang-sendmsg-recvmsg-dns.md):
 *     musl's resolver sends its query with sendmsg(2) and reads the answer with
 *     recvmsg(2); the guest runtime marshals msghdr/iovec through the soft MMU
 *     and re-enters them as the already-working sendto(44)/recvfrom(45), so the
 *     adapter and the wasm-linux ABI are unchanged on purpose (46/47 stay
 *     rejected there).  A relay that answers UDP/53 with its configured A
 *     record therefore makes `ping -c 1 qq.com` print
 *     `PING qq.com (<that A>)`, one real measured reply line, `1 packets
 *     transmitted, 1 packets received` and exit 0.  What stays asserted is
 *     provenance: the printed address is the byte-for-byte A the fake relay's
 *     zone served (never a made-up name resolution), and the reply line exists
 *     only for a probe the relay really measured and answered;
 *   - a relay that answers SERVFAIL, one that never answers, and no relay at
 *     all still end in BusyBox's own `bad address` (EAI_AGAIN) with a live
 *     prompt -- an unanswerable name is reported, never invented.  Each of
 *     those must also finish well inside its own deadline (musl's RES_TIMEOUT,
 *     5 s): the poll(2) wait that borrows that deadline must not outlive it;
 *   - the *deployed page's* ICMP timing: the net worker bounds an empty raw
 *     read at 5 s, longer than ping's one-second probe interval, so the
 *     SIGALRM that schedules probe N+1 is already due when recvfrom returns.
 *     That instant must produce -EINTR (the timer really fired), never the
 *     worker's -EAGAIN -- the live-page bug was one
 *     `recvfrom: Resource temporarily unavailable` between every two real
 *     replies, plus replies lost to the worker's bound (see
 *     docs/c6os-wasm-ping-raw-socket.md).  The case asserts no such line,
 *     `timers.interrupted >= 1`, one probe per second and
 *     transmitted == received;
 *   - a relay that accepts the probe and answers nothing: the guest's own
 *     `-W` (a one-shot ITIMER_REAL) must interrupt the blocking recvfrom and
 *     reach BusyBox's `0 packets received, 100% packet loss` summary with a
 *     non-zero exit -- the timeout belongs to the guest, not to the harness;
 *   - `ping qq.com` without `-c` keeps probing once a second until ^C: the
 *     relay measures several distinct probes, no `recvfrom` EAGAIN diagnostic
 *     appears, and ^C reaches BusyBox's `print_stats_and_exit`, which prints
 *     the real statistics block (transmitted == received, 0% loss) and exits
 *     0.  The pre-fix shape (the same handler entered with the wrong %rsp
 *     parity, trapping inside vfprintf at 0x104cd38 with reason 6) is a
 *     FAILURE, not an accepted alternative: it means the guest was built
 *     without `tools/x64lang/patches/sigframe-rsp-parity.patch`;
 *   - the old controls stay: `sleep 100` + Ctrl-C, a plain `echo`, and the
 *     poll-budget anti-spin check.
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
 * synthetic IPv4 header carries the same TTL.  ICMP_SRC is the relay host's
 * measured echo *source*, which is what BusyBox prints on the reply line --
 * for `ping qq.com` it is therefore 127.0.0.1 even though the probe went to the
 * resolved address: the relay measured a loopback echo, and the lie would be to
 * print 1.2.3.4 as the responder. */
const ICMP_RTT_MS = 0.5;
const ICMP_TTL = 64;
const ICMP_SRC = '127.0.0.1';
/* The A record the fake relay's DNS zone serves for any A query.  The guest may
 * only ever print this address in `PING qq.com (<addr>)`, and it may only come
 * from a query this process really answered (FakeRelay.dns records both). */
const DNS_A = '1.2.3.4';
const DNS_A_BYTES = DNS_A.split('.').map(Number);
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
	 * same question, an A record DNS_A), so nothing about the guest's
	 * request is invented -- and every query this fake relay served is
	 * recorded in `dns` so the parent can prove the guest used *its* answer:
	 *
	 *   mode 'none'     no relay at all (Node has no net worker)
	 *   mode 'answer'   UDP/53 is answered from this fake zone -- exactly
	 *                   what net-worker.mjs's answerDns() does -- with
	 *                   A DNS_A; the guest's resolver reads it through the
	 *                   runtime's recvmsg->recvfrom folding, so `ping qq.com`
	 *                   really resolves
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
	 *   icmp 'silent'      the probe is accepted and never answered: not one
	 *                      reply packet is queued, so the only thing that can
	 *                      end the guest's recvfrom is its own -W deadline
	 *                      (a one-shot ITIMER_REAL -> SIGALRM).  This is the
	 *                      "no answer on the wire" shape, as opposed to
	 *                      'hang' (no answer from the bridge).
	 */
	/* The question the guest's resolver really sent: its name, qtype and
	 * qclass, parsed from the query datagram (never from a guess about what
	 * `ping qq.com` "should" ask for). */
	function dnsQuestion(query) {
		const q = Buffer.from(query instanceof Uint8Array ? query : new Uint8Array(0));
		const labels = [];
		let at = 12;
		while (at < q.length && q[at] !== 0) {
			const len = q[at];
			if (len > 63 || at + 1 + len > q.length) break;
			labels.push(q.subarray(at + 1, at + 1 + len).toString('ascii'));
			at += 1 + len;
		}
		const tail = at + 5 <= q.length;
		return {
			name: labels.join('.'),
			qtype: tail ? q.readUInt16BE(at + 1) : -1,
			qclass: tail ? q.readUInt16BE(at + 3) : -1,
		};
	}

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
		rr.set(DNS_A_BYTES, 12);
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
			/* ... and what this fake zone really served: qname/qtype per
			 * query, the A records handed out, the rcodes used. */
			this.dns = { queries: [], addresses: [], rcodes: [], answered: 0 };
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
			/* Everything else that leaves this fake relay is the stub
			 * resolver's UDP/53 query.  Record the question as asked, then
			 * answer out of `mode` -- a query that was not answered leaves
			 * `addresses` empty, so the parent can prove the guest printed
			 * no address this relay did not serve. */
			const q = data instanceof Uint8Array ? data : new Uint8Array(0);
			const question = dnsQuestion(q);
			this.dns.queries.push({ ...question, host, port });
			if (this.mode === 'answer' || this.mode === 'servfail') {
				const reply = dnsReply(q, this.mode);
				this.dns.answered += 1;
				this.dns.rcodes.push(this.mode === 'servfail' ? 2 : 0);
				if (this.mode === 'answer' && question.qtype === 1) {
					this.dns.addresses.push(DNS_A);
				}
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
			if (this.icmpMode === 'silent') {
				/* The probe left the guest and the relay measured nothing: no
				 * reply packet exists, so none is queued and none is recorded
				 * in `replies`.  The attempt *is* recorded -- a real echo
				 * request went out -- so the parent can prove the guest
				 * probed and got nothing back. */
				return {
					rttMs: 0, ttl: 0, src: '', packet: new Uint8Array(0),
					ipPacket: null, silent: true,
				};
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
			if (result.silent) {
				/* Accepted, never answered: the probe is on the wire and the
				 * queue stays empty, exactly like a host that drops the echo
				 * request.  Nothing is invented to fill the gap. */
				this.calls.push({ op: 'icmpSilent', fd, host });
				return bytes.length;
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

	/* ---- direct-dispatch timer semantics ------------------------------- *
	 * The guest is booted but never run: every number below comes from the
	 * adapter's own linux.syscall dispatch (setitimer 38, getitimer 36,
	 * alarm 37), so what this case reports is the ABI and the host's policy,
	 * not a guess about them.  `struct itimerval` is x86-64 LP64: 32 bytes,
	 * it_interval{tv_sec@+0, tv_usec@+8} then it_value{+16, +24}.
	 */
	async function runTimerSemantics(rt) {
		rt._activateProcess(rt._initialProcess);
		const proc = rt._initialProcess;
		const size = rt.guestMemory.buffer.byteLength;
		const NEW = size - 512;   /* struct itimerval: the new setting */
		const OLD = size - 448;   /* old_value / cur_value output */
		const view = () => new DataView(rt.guestMemory.buffer);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr),
			...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		const putTv = (at, ms) => {
			const total = Math.max(0, Math.round(ms));
			view().setBigInt64(at, BigInt(Math.floor(total / 1000)), true);
			view().setBigInt64(at + 8, BigInt((total % 1000) * 1000), true);
		};
		const getTv = (at) => Number(view().getBigInt64(at, true)) * 1000 +
			Number(view().getBigInt64(at + 8, true)) / 1000;
		const setitimer = (which, valueMs, intervalMs, oldPtr = 0) => {
			putTv(NEW, intervalMs);
			putTv(NEW + 16, valueMs);
			return call(38, which, NEW, oldPtr);
		};
		const getitimer = (which = 0) => {
			for (const at of [OLD, OLD + 8, OLD + 16, OLD + 24]) {
				view().setBigInt64(at, 0n, true);
			}
			const rc = call(36, which, OLD);
			return { rc, intervalMs: getTv(OLD), remainingMs: getTv(OLD + 16) };
		};
		const results = {};
		const expect = (key, got, want) => {
			results[key] = { got, want, ok: got === want };
		};
		const within = (key, got, lo, hi, want) => {
			results[key] = { got, want, ok: got >= lo && got <= hi };
		};

		/* 1. nothing is armed on a fresh process */
		{
			const cur = getitimer(0);
			expect('getitimerRc', cur.rc, 0);
			expect('getitimerDisarmed', cur.intervalMs === 0 && cur.remainingMs === 0, true);
		}
		/* 2. only ITIMER_REAL exists here; the refusals say which and why */
		expect('setitimerVirtual', setitimer(1, 1000, 1000), -38);   /* -ENOSYS */
		expect('setitimerProf', setitimer(2, 1000, 1000), -38);
		expect('setitimerBadWhich', setitimer(7, 1000, 1000), -22);  /* -EINVAL */
		expect('getitimerVirtual', getitimer(1).rc, -38);
		expect('getitimerBadWhich', getitimer(9).rc, -22);
		expect('refusalsLeftNoTimer', getitimer(0).remainingMs, 0);
		/* 3. bad pointers are -EFAULT, never a silent success */
		expect('setitimerNullNew', call(38, 0, 0, 0), -14);
		expect('setitimerBadNew', call(38, 0, size - 8, 0), -14);
		expect('setitimerBadOld', call(38, 0, NEW, size - 8), -14);
		expect('getitimerBadCur', call(36, 0, size - 8), -14);
		/* 4. one-shot: it_value arms, it_interval = 0 fires exactly once */
		expect('oneShotArm', setitimer(0, 200, 0), 0);
		{
			const cur = getitimer(0);
			within('oneShotRemaining', cur.remainingMs, 120, 210, '~200');
			expect('oneShotInterval', cur.intervalMs, 0);
		}
		expect('oneShotNotYetDue', rt._fireDueTimers('timer-case'), 0);
		sleepSync(260);
		expect('oneShotFires', rt._fireDueTimers('timer-case'), 1);
		expect('oneShotPendingAlarm', Number((rt._signalPending(proc) >> 13n) & 1n), 1);
		expect('oneShotDisarmed', rt._timerRemainingMs(proc), 0);
		expect('oneShotDoesNotRepeat', rt._fireDueTimers('timer-case'), 0);
		expect('oneShotTakeSig', rt._signalTake(proc), 14);
		expect('oneShotPendingCleared', Number(rt._signalPending(proc) & (1n << 13n)), 0);
		/* 5. repeating: it_interval re-arms from the expiry and keeps firing */
		expect('repeatArm', setitimer(0, 100, 300), 0);
		sleepSync(140);
		expect('repeatFirstFire', rt._fireDueTimers('timer-case'), 1);
		expect('repeatTakeSig', rt._signalTake(proc), 14);
		{
			const cur = getitimer(0);
			expect('repeatIntervalKept', cur.intervalMs, 300);
			within('repeatRemaining', cur.remainingMs, 100, 320, '<= it_interval');
		}
		sleepSync(320);
		expect('repeatSecondFire', rt._fireDueTimers('timer-case'), 1);
		expect('repeatTakeSig2', rt._signalTake(proc), 14);
		/* 6. it_value = 0 disarms; old_value reports the previous setting */
		{
			const rc = setitimer(0, 0, 0, OLD);
			expect('disarmRc', rc, 0);
			within('oldValueRemaining', getTv(OLD + 16), 100, 320, 'previous remaining');
			expect('oldValueInterval', getTv(OLD), 300);
		}
		{
			const cur = getitimer(0);
			expect('disarmedReports', cur.remainingMs === 0 && cur.intervalMs === 0, true);
		}
		sleepSync(350);
		expect('disarmedDoesNotFire', rt._fireDueTimers('timer-case'), 0);
		/* 7. alarm(2) is setitimer(ITIMER_REAL) with it_interval = 0 */
		expect('alarmArms', call(37, 2), 0);
		{
			const cur = getitimer(0);
			within('alarmRemaining', cur.remainingMs, 1000, 2100, '~2000');
			expect('alarmOneShot', cur.intervalMs, 0);
		}
		expect('alarmReplaces', call(37, 1), 2);   /* previous seconds, rounded up */
		expect('alarmCancelReturns', call(37, 0), 1);
		expect('alarmCancelled', getitimer(0).remainingMs, 0);
		sleepSync(1100);
		expect('cancelledAlarmDoesNotFire', rt._fireDueTimers('timer-case'), 0);
		/* 8. execve(2) replaces the image with no timer at all (POSIX) */
		expect('execArm', setitimer(0, 5000, 0), 0);
		expect('execArmedBefore', rt._timerRemainingMs(proc) > 0, true);
		{
			const next = rt._runExec(proc, {
				path: '/bin/busybox', argv: ['busybox', 'true'], envp: [],
			});
			expect('execReplaced', !!(next && next !== proc), true);
			expect('execDisarmed', rt._timerRemainingMs(next), 0);
			expect('execNoFire', rt._fireDueTimers('timer-case'), 0);
		}
		results.timers = { ...rt.stats().timers };
		return results;
	}

	const CMD_AT = 300;
	/* `echo 'AF''TER-OK'` prints AFTER-OK while the echoed command line keeps
	 * the quotes, so the marker can only come from the command actually
	 * running (not from the tty echo of the typed line).  Same trick for the
	 * ALIVE-OK control that follows each failure case. */
	const AFTER = "echo 'AF''TER-OK'\r";
	const ALIVE = "echo 'AL''IVE-OK'\r";
	/* Same trick for the ^C case, which also reports the interrupted child's
	 * status: the typed line keeps `'AF''TER-OK'`, so only the command's own
	 * output can satisfy the AFTER-OK marker. */
	const PRC_ALIVE = "echo \"PRC=$?\"; echo 'AF''TER-OK'\r";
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
		/* No -c: resolves through the relay's zone and keeps probing once a
		 * second (each probe scheduled by the SIGALRM of an ITIMER_REAL
		 * expiry) until ^C.  The follow-up prints the ping child's status
		 * *and* proves the prompt, so the case records what ^C really did. */
		pingNoCount: {
			mode: 'answer', marker: /AFTER-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping qq.com\r' },
				{ at: 4500, text: '\x03' },
				{ at: 5600, text: PRC_ALIVE },
			],
		},
		/* The *deployed page's* timing: the net worker's ICMP recv wait
		 * (ICMP_RAW_RECV_WAIT_MS, 5 s) is longer than ping's 1 s probe
		 * interval, so the SIGALRM that schedules the next probe expires
		 * while the host is still inside its bounded wait.  The kernel must
		 * still answer -EINTR -- an -EAGAIN here is the reported
		 * `ping: recvfrom: Resource temporarily unavailable` between two real
		 * replies.  ICMP_RECV_WAIT_MS models that bound (see runCase's env). */
		pingNoCountSlowRecv: {
			mode: 'answer', marker: /AFTER-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping qq.com\r' },
				{ at: 4500, text: '\x03' },
				{ at: 5600, text: PRC_ALIVE },
			],
		},
		/* The real echo path: the relay measures, BusyBox prints the reply.
		 * The probed address is a *remote* literal on purpose: 127/8 never
		 * reaches the relay any more (the adapter reflects it locally, see
		 * LocalIcmpHost and check-ping-loopback-bridge-node.mjs), so a
		 * loopback probe here would leave the relay with nothing to measure
		 * and this case with nothing to prove. */
		pingEchoOne: {
			mode: 'answer', icmp: 'ok', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 1.2.3.4; echo "PRC=$?"\r' }],
		},
		/*
		 * `-c 2` on a remote literal (same reason): BusyBox sends probe 1
		 * inline and arms ITIMER_REAL (setitimer 38) with it_interval = 0 to
		 * send probe 2 from its SIGALRM handler, which is exactly the timer
		 * path this case is here to pin.  The command terminates on its own,
		 * so the case never needs ^C.
		 */
		pingEchoTwo: {
			mode: 'answer', icmp: 'ok', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 2 1.2.3.4; echo "PRC=$?"\r' }],
		},
		/* `-c 3` on a name: resolution through the relay's zone first, then
		 * three real probes, three measured replies and a clean exit. */
		pingEchoThreeQQ: {
			mode: 'answer', icmp: 'ok', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 3 qq.com; echo "PRC=$?"\r' }],
		},
		/* Direct dispatch, guest never run: the timer ABI/semantics table. */
		timerSemantics: {
			mode: 'none', marker: /./, steps: [],
		},
		/* Failure a): the bridge cannot do ICMP at all.  net-host.mjs must
		 * refuse the raw socket with EOPNOTSUPP, and BusyBox must say so in
		 * its own words -- no fabricated reply. */
		pingNoIcmpBridge: {
			mode: 'answer', icmp: 'missing', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 1.2.3.4; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Failure b): the relay could not answer -> EHOSTUNREACH (-113). */
		pingIcmpUnreachable: {
			mode: 'answer', icmp: 'unreachable', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 1.2.3.4; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Failure c): the probe never settles; the bridge's own timeout has to
		 * end it, and the shell has to survive. */
		pingIcmpHang: {
			mode: 'answer', icmp: 'hang', marker: /ALIVE-OK/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 1.2.3.4; echo "PRC=$?"\r' },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Failure d): the relay accepts the probe and answers nothing at all.
		 * No reply is ever queued, so the *only* thing that can end the
		 * blocking recvfrom is the guest's own deadline: BusyBox arms a
		 * one-shot ITIMER_REAL (`alarm(-W)`) waiting for the last probe, and
		 * its expiry is the signal that must interrupt the wait with -EINTR
		 * (never -EAGAIN, which BusyBox would print as an error line) so the
		 * SIGALRM handler can print the real statistics and exit non-zero.
		 * -W 2 keeps the case short; the default would be 10 s. */
		pingIcmpSilent: {
			mode: 'answer', icmp: 'silent', marker: /PRC=\d/,
			steps: [
				{ at: CMD_AT, text: 'ping -c 1 -W 2 1.2.3.4; echo "PRC=$?"\r' },
				{ at: 4000, text: ALIVE },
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
	if (name === 'timerSemantics') {
		let timer = null;
		let timerTrap = null;
		try {
			timer = await runTimerSemantics(rt);
		} catch (err) {
			timerTrap = String((err && err.stack) || err);
		}
		const timerStats = rt.stats();
		fs.writeSync(1, '@@CASE@@' + JSON.stringify({
			rc: 0, trap: timerTrap, timer,
			syscalls: timerStats.syscalls, timers: timerStats.timers,
			elapsed: Date.now() - t0,
		}) + '\n');
		process.exit(0);
	}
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
		timers: stats.timers,
		processes: (stats.processes || []).map((p) => ({
			pid: p.pid, state: p.state, argv: p.argv, itimerReal: p.itimerReal,
		})),
		relayCalls: relay.calls.slice(0, 400),
		icmp: relay.icmp,
		dns: relay.dns,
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

function runCase(name, env) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST, ...(env || {}) },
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
/* The ^C case's follow-up types the interrupted child's status *and* the
 * prompt proof on one line; this must stay byte-identical to the child mode's
 * step text so inputAt() can find the keystroke. */
const PRC_ALIVE = "echo \"PRC=$?\"; echo 'AF''TER-OK'\r";

/* Honest diagnostics BusyBox ping can print in this guest.  `bad address` is
 * what libbb's xhost_and_af2sockaddr prints for any failed lookup (EAI_AGAIN),
 * "can't create raw socket" is the refused raw socket, and `PING ` is the
 * header the reply path prints once the relay really answered.  Every case
 * below names the exact shape it expects instead of this union. */
/* For the cases where NO probe may succeed (a name nothing answers, an ICMP
 * bridge that refuses or fails): a reply line, a positive "packets received",
 * a `time=` value or a round-trip statistics line there would be invented
 * data.  "0 packets received" would be honest; a positive count is not.
 * This is *not* applied to a case whose probe the relay really measured. */
const FABRICATED = /bytes from |is alive!|time=[0-9]|round-trip min\/avg\/max|(?:^|\D)[1-9][0-9]* packets received/m;

/* BusyBox's reply line, e.g.
 *   64 bytes from 127.0.0.1: seq=0 ttl=64 time=0.53 ms
 * The address is the relay's *measured* echo source (ICMP_SRC).  For a
 * hostname probe it is deliberately not the resolved address: the relay
 * measured a loopback echo and reported that source, and BusyBox prints what
 * it was given instead of pretending the far end answered. */
const REPLY_LINE = /[1-9][0-9]* bytes from 127\.0\.0\.1\b[^\n]*\btime=[0-9.]+/;
const REPLY_LINE_ALL = /[1-9][0-9]* bytes from 127\.0\.0\.1\b[^\n]*\btime=[0-9.]+/g;

/* The pre-fix SIGINT path (docs/c6os-wasm-ping-raw-socket.md, "仍然缺的", and
 * docs/x64lang-soft-mmu-page.md): the rt_sigframe was built on a 16-byte
 * boundary, while x86-64 handler entry wants %rsp == 8 (mod 16), so BusyBox
 * ping's SIGINT handler (`print_stats_and_exit`) reached vfprintf 8 bytes off
 * and trapped on its first SSE spill.  `tools/x64lang/patches/sigframe-rsp-parity.patch`
 * fixed that and the shipped guest is rebuilt from it, so this pattern now
 * describes a *regression*, not a shape to accept.  Matched exactly -- reason,
 * address and wording -- so that any *other* trap, or a trap in another case,
 * is reported as itself. */
const SIGINT_FRAME_TRAP =
	/x64lang: guest trap at 0x0*104cd38 reason 6 \(misaligned SSE memory operand\)/g;

function replyLines(text) { return text.match(REPLY_LINE_ALL) || []; }

/* `PING qq.com (<the relay's A>)`: the address in this header can only come
 * from getaddrinfo, i.e. from the answer the fake relay served. */
const PING_HEADER_QQ =
	new RegExp('PING qq\\.com \\(' + DNS_A.replace(/\./g, '\\.') + '\\)');

function assertNoTrapNoSpin(r, label) {
	check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
	const polls = Number((r.syscalls || {}).poll || 0);
	check(polls <= POLL_BUDGET, `${label}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
}

/* Only for the cases where success is impossible: the transcript must not show
 * a reply, a positive received count or round-trip statistics. */
function assertNoFabricated(r, label) {
	assertNoTrapNoSpin(r, label);
	const text = plain(r.out);
	check(!FABRICATED.test(text), `${label}: a reply/statistics line was invented: ` +
		JSON.stringify(text.slice(-400)));
}

/* Reply lines may only exist for probes the relay really measured *and*
 * answered: `r.icmp` is written by FakeRelay itself, so this cross-checks the
 * guest's own transcript against the wire instead of against an expectation.
 * Applied to the success cases as well -- that is the honesty guarantee that
 * survives the DNS fix, not the "no reply at all" rule it replaces. */
function assertReplyProvenance(r, label) {
	const text = plain(r.out);
	const lines = replyLines(text);
	const attempts = (r.icmp && r.icmp.attempts) || [];
	const replies = (r.icmp && r.icmp.replies) || [];
	check(lines.length === attempts.length,
		`${label}: ${lines.length} reply line(s) for ${attempts.length} measured ` +
		`probe(s): ` + JSON.stringify(text.slice(-400)));
	check(replies.length === attempts.length,
		`${label}: the relay queued ${replies.length} reply packet(s) for ` +
		`${attempts.length} measured probe(s)`);
	return { lines, attempts, replies };
}

/* The fake relay's DNS zone is the only place an address can come from: if it
 * served no A record, the transcript may not contain one either. */
function assertDnsProvenance(r, label) {
	const dns = r.dns || { queries: [], addresses: [], answered: 0 };
	const text = plain(r.out);
	if (text.includes(DNS_A)) {
		check(dns.addresses.includes(DNS_A),
			`${label}: the guest printed ${DNS_A}, but this relay served ` +
			`${JSON.stringify(dns.addresses)}: a DNS answer was invented`);
	}
	return dns;
}

/* What a ^C really did to the ping child.  There is one honest shape now that
 * the rt_sigframe %rsp parity is fixed (tools/x64lang/patches/
 * sigframe-rsp-parity.patch): the handler runs and prints its statistics.  The
 * pre-fix trap is a failure here -- it means the guest lost that patch -- and
 * any other trap, another address, or another reason fails as itself. */
function checkSigintShape(r, label, text) {
	const traps = text.match(/x64lang: guest trap[^\n]*/g) || [];
	const pinned = text.match(SIGINT_FRAME_TRAP) || [];
	const stats = /--- [^\n]* ping statistics ---/.test(text);
	check(pinned.length === traps.length,
		`${label}: an unexpected guest trap: ` + JSON.stringify(traps));
	check(!pinned.length,
		`${label}: the guest trapped in its SIGINT handler (reason 6 at ` +
		`0x104cd38, misaligned SSE): this guest was built without ` +
		`tools/x64lang/patches/sigframe-rsp-parity.patch ` +
		`(docs/c6os-wasm-ping-raw-socket.md#仍然缺的): ` +
		JSON.stringify(text.slice(-400)));
	check(!(pinned.length && stats),
		`${label}: statistics were printed *and* the frame trap fired: ` +
		JSON.stringify(text.slice(-500)));
	return { traps, pinned, stats };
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

/* ---- `ping -c N`: N real probes, N measured replies, exit 0 --------------
 * The timer contract, asserted on the wire (FakeRelay's own attempt/reply
 * log), in the guest's transcript and in the adapter's own timer counters.
 * Nothing here is inferred from an expected count: every reply line must
 * correspond to a probe the relay really measured. */
function assertRepeatContract(r, label, { count, host }) {
	const text = plain(r.out);
	assertNoTrapNoSpin(r, label);
	const attempts = (r.icmp && r.icmp.attempts) || [];
	const replies = (r.icmp && r.icmp.replies) || [];
	const { lines } = assertReplyProvenance(r, label);
	check(!/recvfrom: Resource temporarily unavailable/.test(text),
		`${label}: the guest still reports the pre-timer recvfrom EAGAIN: ` +
		JSON.stringify(text.slice(-500)));
	if (check(attempts.length === count,
		`${label}: the relay measured ${attempts.length} probe(s), want ${count}: ` +
		JSON.stringify(attempts.map((a) => a.seq)))) {
		const seqs = attempts.map((a) => a.seq);
		check(new Set(seqs).size === count,
			`${label}: seq numbers are not distinct: ${JSON.stringify(seqs)}`);
		check(attempts.every((a) => a.type === 8 && a.code === 0),
			`${label}: not an ICMP echo request: ${JSON.stringify(attempts)}`);
		check(attempts.every((a) => a.host === host),
			`${label}: wrong probe host: ${JSON.stringify(attempts.map((a) => a.host))}`);
		check(new Set(attempts.map((a) => a.id)).size <= 1,
			`${label}: the ICMP id changed between probes: ${JSON.stringify(attempts)}`);
	}
	check(lines.length === count,
		`${label}: ${lines.length} reply line(s) for ${count} probes: ` +
		JSON.stringify(text.slice(-500)));
	check(replies.length === count,
		`${label}: ${replies.length} reply packet(s) queued, want ${count}`);
	for (const line of lines) {
		check(/ttl=64\b/.test(line),
			`${label}: reply line lacks the relay's ttl=64: ${JSON.stringify(line)}`);
		check(new RegExp('bytes from ' + ICMP_SRC + '\\b').test(line),
			`${label}: reply line source is not the relay's measured ${ICMP_SRC}: ` +
			JSON.stringify(line));
	}
	check(new RegExp(`\\b${count} packets transmitted\\b`).test(text),
		`${label}: no "${count} packets transmitted" summary: ` +
		JSON.stringify(text.slice(-500)));
	check(new RegExp(`\\b${count} packets received\\b`).test(text),
		`${label}: no "${count} packets received" summary: ` +
		JSON.stringify(text.slice(-500)));
	check(/0% packet loss/.test(text),
		`${label}: no "0% packet loss" summary: ` + JSON.stringify(text.slice(-500)));
	assertPrc(r, label, [0]);
	check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
	/* The adapter's own bookkeeping: probes 2..N are scheduled by a timer
	 * expiry that became a pending SIGALRM and interrupted the empty
	 * recvfrom wait.  A guest that printed the right text without this would
	 * have invented its probes. */
	const timers = r.timers || {};
	check(Number(timers.armed || 0) >= count - 1,
		`${label}: the adapter armed ${timers.armed} ITIMER_REAL timer(s), want >= ` +
		`${count - 1}: ` + JSON.stringify(timers));
	check(Number(timers.fired || 0) >= count - 1,
		`${label}: ${timers.fired} expir(y/ies) became SIGALRM, want >= ${count - 1}: ` +
		JSON.stringify(timers));
	check(Number(timers.interrupted || 0) >= count - 1,
		`${label}: ${timers.interrupted} recvfrom wait(s) reported -EINTR, want >= ` +
		`${count - 1}: ` + JSON.stringify(timers));
	check(Number(timers.refused || 0) === 0,
		`${label}: an honest timer request was refused: ` + JSON.stringify(timers));
	return { attempts, lines, replies };
}

/* ---- `-c 1 qq.com` with an answer: the relay's own zone resolves ---------
 * The resolver's queries are answered by FakeRelay (A DNS_A).  Once
 * sendmsg(46)/recvmsg(47) are folded onto 44/45 inside the guest runtime,
 * musl reads that answer, BusyBox prints `PING qq.com (DNS_A)`, probes the
 * resolved address and prints one real reply line.  Everything asserted here is
 * what the guest printed *and* what this process really put on the wire: one
 * query for qq.com/A, one A record served, one probe to that address, one
 * measured reply -- no invented answer, no invented reply bytes, no reply
 * without a measurement. */
{
	const label = `ping -c 1 qq.com (relay answers DNS with A ${DNS_A})`;
	const r = runCase('pingOneRelay');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		assertNoTrapNoSpin(r, label);
		const headerEvent = firstMatch(r, PING_HEADER_QQ, CMD_AT);
		if (check(!!headerEvent, `${label}: no \`PING qq.com (${DNS_A})\` header: ` +
			JSON.stringify(text.slice(-400)))) {
			check(headerEvent.at - CMD_AT <= 10000,
				`${label}: the header appeared ${headerEvent.at - CMD_AT} ms after the ` +
				`command was typed (> 10000)`);
		}
		/* The lookup must not have failed: `bad address` here would mean the
		 * resolver still cannot read its answer. */
		check(!/bad address/.test(text),
			`${label}: the guest failed the lookup anyway: ` + JSON.stringify(text.slice(-400)));
		/* The answer really came from this relay's zone: at least one A query
		 * for exactly this name, answered with exactly this A. */
		const dns = assertDnsProvenance(r, label);
		check(dns.queries.length >= 1,
			`${label}: the relay saw no DNS query at all, so the printed address ` +
			`came from nowhere: ` + JSON.stringify(dns));
		check(dns.queries.every((q) => q.name === 'qq.com' && q.qclass === 1),
			`${label}: unexpected DNS question(s): ` + JSON.stringify(dns.queries));
		check(dns.queries.some((q) => q.qtype === 1),
			`${label}: no A query for qq.com: ` + JSON.stringify(dns.queries));
		check(dns.addresses.length >= 1 && dns.answered >= 1,
			`${label}: this relay answered no A record: ` + JSON.stringify(dns));
		/* One probe, to the address the relay served -- not to a name-shaped
		 * guess -- and one reply for it. */
		const { lines, attempts, replies } = assertReplyProvenance(r, label);
		if (check(attempts.length === 1,
			`${label}: the relay measured ${attempts.length} probe(s), want 1`)) {
			check(attempts[0].host === DNS_A,
				`${label}: the probe went to ${attempts[0].host}, not the resolved ` +
				`${DNS_A}: ` + JSON.stringify(attempts[0]));
			check(attempts[0].type === 8 && attempts[0].code === 0,
				`${label}: not an ICMP echo request: ` + JSON.stringify(attempts[0]));
			check(attempts[0].seq === 0 && attempts[0].payloadLen > 0,
				`${label}: the echo request carried no payload/seq: ` +
				JSON.stringify(attempts[0]));
		}
		if (check(lines.length === 1, `${label}: ${lines.length} reply line(s), want 1: ` +
			JSON.stringify(text.slice(-400)))) {
			/* ttl=64 is the relay's *measured* TTL, carried in the synthetic
			 * IPv4 header; the source is its measured echo source. */
			check(/ttl=64\b/.test(lines[0]),
				`${label}: reply line lacks the relay's ttl=64: ${JSON.stringify(lines[0])}`);
			check(new RegExp('bytes from ' + ICMP_SRC + '\\b').test(lines[0]),
				`${label}: reply line source is not the relay's measured ` +
				`${ICMP_SRC}: ${JSON.stringify(lines[0])}`);
		}
		check(replies.length === 1, `${label}: ${replies.length} reply packet(s) queued, want 1`);
		check(/\b1 packets transmitted\b/.test(text),
			`${label}: no "1 packets transmitted" summary: ` + JSON.stringify(text.slice(-400)));
		check(/\b1 packets received\b/.test(text),
			`${label}: no "1 packets received" summary: ` + JSON.stringify(text.slice(-400)));
		check(/0% packet loss/.test(text),
			`${label}: no "0% packet loss" summary: ` + JSON.stringify(text.slice(-400)));
		assertPrc(r, label, [0]);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
		notes.push(`${label}: relay answered ${JSON.stringify(dns.queries)} with A ` +
			`${dns.addresses.join(',')}; guest probed ${attempts.length} address(es) ` +
			`${JSON.stringify(attempts.map((a) => a.host))} -> PRC=${prcOf(r)}`);
	}
}

/* ---- `-c 1 qq.com` without an answer: honest `bad address`, bounded -----
 * SERVFAIL, a silent relay, a poll that never returns and no relay at all must
 * still end in BusyBox's own EAI_AGAIN diagnostic quickly, with the shell
 * alive.  `bad address` is the guest's report of a failed lookup -- it is
 * never replaced by an invented address, and none of these cases may show a
 * reply, because the ICMP bridge was never reached. */
for (const spec of [
	{
		name: 'pingOneServfail',
		label: 'ping -c 1 qq.com (relay SERVFAIL)',
		/* The relay answered, but with rcode 2 and no records. */
		served: (dns) => dns.answered >= 1 && dns.addresses.length === 0 &&
			dns.rcodes.every((rc) => rc === 2),
	},
	{
		name: 'pingOneDeadRelay',
		label: 'ping -c 1 qq.com (relay silent)',
		/* Queries went out and were never answered at all. */
		served: (dns) => dns.queries.length >= 1 && dns.answered === 0 &&
			dns.addresses.length === 0,
	},
	{
		name: 'pingOneSlowRelay',
		label: 'ping -c 1 qq.com (relay poll waits)',
		/* Same as 'dead', but each poll() really waits out the timeout it was
		 * given, so the resolver's own clock-based deadline is what ends it. */
		served: (dns) => dns.answered === 0 && dns.addresses.length === 0,
	},
	{
		name: 'pingOneNoRelay',
		label: 'ping -c 1 qq.com (no relay)',
		/* net: null in the adapter -- no relay object was ever called. */
		served: (dns) => dns.queries.length === 0 && dns.addresses.length === 0,
	},
]) {
	const r = runCase(spec.name);
	notes.push(`${spec.label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (!check(!r.timedOut && !r.error, `${spec.label}: ${r.error || 'timed out'}`)) continue;
	assertNoFabricated(r, spec.label);
	const text = plain(r.out);
	const dns = assertDnsProvenance(r, spec.label);
	/* The resolver's own deadline (musl's RES_TIMEOUT, 5 s) is what ends this,
	 * and the poll wait that borrows it must not outlive it: a wait that
	 * ignores the caller's timeout keeps CLOCK_MONOTONIC at the value the
	 * deadline is measured against, so the guest never gives up.  Measured
	 * ~3 s; the bound is stated per case so a regression is a failure, not a
	 * 30 s kill. */
	check(r.elapsed < 12000,
		`${spec.label}: the case took ${r.elapsed} ms -- the resolver's own ` +
		`deadline was never reached (see _schedWaitReady's maxWaitMs)`);
	check(spec.served(dns),
		`${spec.label}: the relay did not behave as claimed: ` + JSON.stringify(dns));
	check(!/PING qq\.com \(/.test(text),
		`${spec.label}: a resolved header was printed without an answer: ` +
		JSON.stringify(text.slice(-400)));
	const diag = firstMatch(r, /bad address/i, CMD_AT);
	if (check(!!diag, `${spec.label}: no "bad address" diagnostic: ` +
		JSON.stringify(text.slice(-400)))) {
		check(diag.at - CMD_AT <= 10000,
			`${spec.label}: diagnostic after ${diag.at - CMD_AT} ms (> 10000)`);
	}
	/* EAI_AGAIN maps to BusyBox's "exit 1"; a lookup that never returned would
	 * leave PRC unprinted, which assertPrc fails. */
	assertPrc(r, spec.label, [1]);
	/* The ICMP path must never be reached: ping cannot probe a name it could
	 * not resolve. */
	check(((r.icmp && r.icmp.attempts) || []).length === 0,
		`${spec.label}: the relay saw an ICMP probe for an unresolved name`);
	check(r.rc === 0, `${spec.label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
}

/* ---- `ping qq.com` without -c: one probe a second until ^C ---------------
 * The name resolves from the relay's zone, probe 1 goes out inline and every
 * later probe is scheduled by an ITIMER_REAL expiry (SIGALRM), so the relay
 * measures several distinct probes before ^C.  ^C then reaches BusyBox's
 * `print_stats_and_exit`, which prints the real statistics block and exits 0.
 * The pre-timer shape -- one echo, then `recvfrom: Resource temporarily
 * unavailable` until ^C -- is a FAILURE here. */
{
	const label = 'ping qq.com (no -c) + Ctrl-C';
	const r = runCase('pingNoCount');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		assertNoTrapNoSpin(r, label);
		/* 1. the relay's answer was used, not invented. */
		const headerEvent = firstMatch(r, PING_HEADER_QQ, CMD_AT);
		if (check(!!headerEvent, `${label}: no \`PING qq.com (${DNS_A})\` header: ` +
			JSON.stringify(text.slice(-400)))) {
			check(headerEvent.at - CMD_AT <= 3000,
				`${label}: the header appeared ${headerEvent.at - CMD_AT} ms after the ` +
				`command was typed (> 3000)`);
		}
		check(!/bad address/.test(text),
			`${label}: the guest failed the lookup: ` + JSON.stringify(text.slice(-400)));
		const dns = assertDnsProvenance(r, label);
		check(dns.addresses.length >= 1 && dns.answered >= 1,
			`${label}: this relay answered no A record: ` + JSON.stringify(dns));
		/* 2. more than one probe really went out, and it kept its interval. */
		const attempts = (r.icmp && r.icmp.attempts) || [];
		const replies = (r.icmp && r.icmp.replies) || [];
		const seqs = attempts.map((a) => a.seq);
		check(attempts.length >= 2,
			`${label}: the relay measured ${attempts.length} probe(s), want >= 2: ` +
			JSON.stringify(attempts));
		check(new Set(seqs).size === seqs.length,
			`${label}: seq numbers repeat: ${JSON.stringify(seqs)}`);
		check(attempts.every((a) => a.host === DNS_A),
			`${label}: a probe went somewhere other than the resolved ${DNS_A}: ` +
			JSON.stringify(attempts.map((a) => a.host)));
		check(replies.length === attempts.length,
			`${label}: the relay queued ${replies.length} reply packet(s) for ` +
			`${attempts.length} measured probe(s)`);
		/* 3. reply-line provenance by seq, not by count: ^C can land inside the
		 * reply print, which reprints that one line -- but no reply line may
		 * exist for a probe the relay never measured, and every measured probe
		 * must have one. */
		const lineSeqs = [...text.matchAll(/bytes from [^:\n]*: seq=(\d+)/g)]
			.map((m) => Number(m[1]));
		for (const seq of seqs) {
			check(lineSeqs.includes(seq),
				`${label}: no reply line for the measured probe seq=${seq}: ` +
				JSON.stringify(text.slice(-500)));
		}
		for (const seq of lineSeqs) {
			check(seqs.includes(seq),
				`${label}: a reply line for seq=${seq}, which the relay never measured: ` +
				JSON.stringify(text.slice(-500)));
		}
		/* 4. the timer path replaced the EAGAIN spin. */
		check(!/recvfrom: Resource temporarily unavailable/.test(text),
			`${label}: the guest still printed the pre-timer recvfrom EAGAIN: ` +
			JSON.stringify(text.slice(-500)));
		/* 5. what ^C did: the real statistics block, no frame trap. */
		const { stats, pinned } = checkSigintShape(r, label, text);
		if (check(stats, `${label}: no statistics block after ^C: ` +
			JSON.stringify(text.slice(-500)))) {
			const m = /(\d+) packets transmitted, (\d+) packets received/.exec(text);
			if (check(!!m, `${label}: no "N packets transmitted, N packets received" ` +
				`line: ` + JSON.stringify(text.slice(-500)))) {
				const transmitted = Number(m[1]);
				const received = Number(m[2]);
				check(transmitted >= 2,
					`${label}: the summary claims ${transmitted} probe(s), want >= 2`);
				check(received === transmitted,
					`${label}: ${transmitted} transmitted but ${received} received: ` +
					JSON.stringify(text.slice(-500)));
				check(transmitted <= attempts.length,
					`${label}: ${transmitted} probe(s) claimed but only ${attempts.length} ` +
					`reached the relay: ` + JSON.stringify(text.slice(-500)));
			}
			check(/0% packet loss/.test(text),
				`${label}: no "0% packet loss": ` + JSON.stringify(text.slice(-500)));
		}
		assertPrc(r, label, [0]);
		if (!pinned.length) {
			notes.push(`${label}: relay saw seq=[${seqs.join(',')}] -> statistics ` +
				`printed after ^C, ping exited PRC=${prcOf(r)}, no guest trap`);
		}
		/* 6. the shell survived and answers its tty. */
		const after = inputAt(r, PRC_ALIVE);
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

/* ---- the deployed page's timing: a signal that expires *inside* the host
 * recvfrom wait must come back as -EINTR, never -EAGAIN --------------------
 * The net worker bounds an empty ICMP read at ICMP_RAW_RECV_WAIT_MS (5 s on
 * the page), which is longer than ping's one-second probe interval, so the
 * SIGALRM that schedules probe N+1 is already *due* by the time recvfrom
 * returns.  That was the live-page symptom: one
 * `ping: recvfrom: Resource temporarily unavailable` between every two real
 * replies, because "due but not yet raised" read as "nothing armed" and the
 * worker's -EAGAIN was passed straight through (the pre-fix transcript is in
 * docs/c6os-wasm-ping-raw-socket.md).  This case pins the errno contract at
 * exactly that instant: a real Linux socket returns -EINTR there.
 *
 * ICMP_RECV_WAIT_MS=1500 is the same documented stand-in the other cases use
 * (a shorter, real wall-clock wait for the worker's 5 s bound); what matters
 * is only that it is *longer* than ping's 1 s interval, which is what the
 * page looks like. */
{
	const label = 'ping qq.com (worker recv wait longer than the probe ' +
		'interval) + Ctrl-C';
	const r = runCase('pingNoCountSlowRecv', { ICMP_RECV_WAIT_MS: '1500' });
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		assertNoTrapNoSpin(r, label);
		/* 1. the visitor's exact complaint. */
		check(!/recvfrom: Resource temporarily unavailable/.test(text),
			`${label}: the interrupted recvfrom leaked out as EAGAIN (the ` +
			`pre-fix live-page symptom): ` + JSON.stringify(text.slice(-500)));
		check(!/ping: recvfrom/.test(text),
			`${label}: an error line was printed for the interrupted ` +
			`recvfrom: ` + JSON.stringify(text.slice(-500)));
		/* 2. it was a signal that ended those waits -- the adapter's own
		 * counter, not an inference from the transcript. */
		const timers = r.timers || {};
		check(Number(timers.interrupted || 0) >= 1,
			`${label}: no blocking recvfrom reported -EINTR (${JSON.stringify(timers)}): ` +
			`the wait was not interrupted by the timers it was waiting for`);
		check(Number(timers.fired || 0) >= 1,
			`${label}: no ITIMER_REAL expiry became SIGALRM: ${JSON.stringify(timers)}`);
		/* 3. every probe the relay measured still produced its reply line. */
		const attempts = (r.icmp && r.icmp.attempts) || [];
		const seqs = attempts.map((a) => a.seq);
		check(attempts.length >= 3,
			`${label}: the relay measured ${attempts.length} probe(s) in 4.5 s, ` +
			`want >= 3 (one a second, scheduled by SIGALRM): ${JSON.stringify(seqs)}`);
		check(new Set(seqs).size === seqs.length,
			`${label}: seq numbers repeat: ${JSON.stringify(seqs)}`);
		const lineSeqs = [...text.matchAll(/bytes from [^:\n]*: seq=(\d+)/g)]
			.map((m) => Number(m[1]));
		for (const seq of seqs) {
			check(lineSeqs.includes(seq),
				`${label}: no reply line for the measured probe seq=${seq}: ` +
				JSON.stringify(text.slice(-500)));
		}
		/* 4. ^C still ends it the normal way. */
		const { stats } = checkSigintShape(r, label, text);
		if (check(stats, `${label}: no statistics block after Ctrl-C: ` +
			JSON.stringify(text.slice(-500)))) {
			const m = /(\d+) packets transmitted, (\d+) packets received/.exec(text);
			if (check(!!m, `${label}: no "N packets transmitted, N packets received": ` +
				JSON.stringify(text.slice(-500)))) {
				check(m[1] === m[2],
					`${label}: ${m[1]} transmitted but ${m[2]} received -- a reply was ` +
					`lost to the EAGAIN path: ` + JSON.stringify(text.slice(-500)));
			}
		}
		assertPrc(r, label, [0]);
		const after = inputAt(r, PRC_ALIVE);
		if (check(!!after, `${label}: the follow-up echo was never typed`)) {
			const echoed = firstMatch(r, /AFTER-OK/, after.at);
			check(!!echoed, `${label}: no working prompt after Ctrl-C`);
		}
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
		notes.push(`${label}: relay saw seq=[${seqs.join(',')}], ` +
			`timers=${JSON.stringify(timers)} -> no recvfrom error line`);
	}
}

/* ---- the timer ABI and its semantics, through the adapter's dispatch ----
 * Every assertion in this case is a direct linux.syscall call on a booted but
 * unrun guest, so the table it builds is the host's real answer (rc,
 * getitimer readback, pending-signal state) rather than a transcript read. */
{
	const label = 'setitimer/getitimer/alarm semantics (direct dispatch)';
	const r = runCase('timerSemantics');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		check(!r.trap, `${label}: the case itself trapped: ${JSON.stringify(r.trap)}`);
		const results = r.timer || {};
		const keys = Object.keys(results).filter((k) => k !== 'timers');
		check(keys.length >= 25,
			`${label}: only ${keys.length} assertion(s) ran, want >= 25`);
		for (const key of keys) {
			const item = results[key] || {};
			check(item.ok, `${label}: ${key}: got ${JSON.stringify(item.got)}, ` +
				`want ${JSON.stringify(item.want)}`);
		}
		const timers = results.timers || {};
		check(Number(timers.fired || 0) === 3,
			`${label}: ${timers.fired} expiries became SIGALRM, want exactly 3 ` +
			`(one one-shot + two from the repeating timer): ` + JSON.stringify(timers));
		check(Number(timers.refused || 0) === 3,
			`${label}: ${timers.refused} refusal(s), want 3 (ITIMER_VIRTUAL, ` +
			`ITIMER_PROF, ITIMER_VIRTUAL/cur_value): ` + JSON.stringify(timers));
		notes.push(`${label}: ${keys.length} assertion(s); timer stats ` +
			JSON.stringify(timers));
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
	['pingEchoOne', 'ping -c 1 1.2.3.4 (relay measures, reply synthetic)', 1],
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
		check(attempts.every((a) => a.host === '1.2.3.4'),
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

/* ---- `-c 2` / `-c 3`: the timer really schedules probes 2..N ----------- */
{
	const label = 'ping -c 2 1.2.3.4 (probe 2 scheduled by SIGALRM)';
	const r = runCase('pingEchoTwo');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const { attempts } = assertRepeatContract(r, label, {
			count: 2, host: '1.2.3.4',
		});
		/* The shell and the ping child are different processes: the timer must
		 * live on the child that armed it, and the shell must not inherit one
		 * (fork/execve start disarmed). */
		const procs = r.processes || [];
		const shell = procs.find((p) => p.pid === 1);
		const child = procs.find((p) => p.pid !== 1 && /ping/.test(
			JSON.stringify(p.argv || [])));
		check(!!child, `${label}: no ping process in the process table: ` +
			JSON.stringify(procs.map((p) => ({ pid: p.pid, argv: p.argv }))));
		if (check(!!shell, `${label}: no pid 1 in the process table`)) {
			check(shell.itimerReal === null,
				`${label}: the shell carried a timer it never armed: ` +
				JSON.stringify(shell.itimerReal));
		}
		if (child) {
			check(!!child.itimerReal && Number(child.itimerReal.expiries) >= 1,
				`${label}: the ping child's own ITIMER_REAL never expired: ` +
				JSON.stringify(child.itimerReal));
		}
		check(r.elapsed < 20000, `${label}: case took ${r.elapsed} ms`);
		notes.push(`${label}: relay saw seq=[${attempts.map((a) => a.seq).join(',')}] ` +
			`-> 2 measured replies, PRC=${prcOf(r)}`);
	}
}
{
	const label = `ping -c 3 qq.com (name resolved from the relay zone, 3 probes)`;
	const r = runCase('pingEchoThreeQQ');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		/* The address in the header can only come from the relay's own A. */
		const headerEvent = firstMatch(r, PING_HEADER_QQ, CMD_AT);
		if (check(!!headerEvent, `${label}: no \`PING qq.com (${DNS_A})\` header: ` +
			JSON.stringify(text.slice(-400)))) {
			check(headerEvent.at - CMD_AT <= 10000,
				`${label}: the header appeared ${headerEvent.at - CMD_AT} ms after the ` +
				`command was typed (> 10000)`);
		}
		const dns = assertDnsProvenance(r, label);
		check(dns.addresses.length >= 1 && dns.answered >= 1,
			`${label}: this relay answered no A record: ` + JSON.stringify(dns));
		check(!/bad address/.test(text),
			`${label}: the guest failed the lookup: ` + JSON.stringify(text.slice(-400)));
		const { attempts } = assertRepeatContract(r, label, {
			count: 3, host: DNS_A,
		});
		notes.push(`${label}: relay saw seq=[${attempts.map((a) => a.seq).join(',')}] ` +
			`to ${DNS_A} -> 3 measured replies, PRC=${prcOf(r)}`);
	}
}

/* ---- honest failures, each with a hard timeout and a live prompt -------- */
for (const spec of [
	{
		name: 'pingNoIcmpBridge',
		label: "ping -c 1 1.2.3.4 (bridge has no icmpEcho -> EOPNOTSUPP)",
		diag: /can't create raw socket|Not supported/i,
		echoes: 0,
	},
	{
		name: 'pingIcmpUnreachable',
		label: 'ping -c 1 1.2.3.4 (icmpEcho throws syserrno -113)',
		diag: /No route to host|Network is unreachable|sendto|unreachable/i,
		echoes: 1,
	},
	{
		name: 'pingIcmpHang',
		label: 'ping -c 1 1.2.3.4 (icmpEcho never settles)',
		diag: /timed out|Connection timed out|sendto/i,
		echoes: 1,
	},
	{
		/* The probe reaches the relay and nothing comes back.  BusyBox's own
		 * -W deadline (a one-shot ITIMER_REAL) is the only thing that can end
		 * the blocking recvfrom, so this is the case that proves the guest
		 * still reaches its *own* timeout instead of hanging: the standard
		 * summary, 0 received, exit non-zero, and a live prompt. */
		name: 'pingIcmpSilent',
		label: 'ping -c 1 -W 2 1.2.3.4 (relay accepts the probe, answers nothing)',
		diag: /\b0 packets received\b/,
		echoes: 1,
		summary: /\b1 packets transmitted, 0 packets received, 100% packet loss\b/,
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
	if (spec.summary) {
		/* The guest's own deadline: -W 2 is a one-shot alarm, so the wait must
		 * be interrupted by *that* signal (the same -EINTR lower),
		 * and the summary BusyBox prints for it must be the real one. */
		check(spec.summary.test(text),
			`${spec.label}: no BusyBox statistics for the timed-out probe: ` +
			JSON.stringify(text.slice(-600)));
		const timers = r.timers || {};
		check(Number(timers.interrupted || 0) >= 1,
			`${spec.label}: the blocking recvfrom was never interrupted by the ` +
			`guest's own -W alarm (${JSON.stringify(timers)})`);
		check(r.elapsed < 15000,
			`${spec.label}: case took ${r.elapsed} ms (the guest's -W deadline ` +
			`must end it, not the harness)`);
		notes.push(`${spec.label}: timers=${JSON.stringify(timers)} -> ` +
			`0 packets received, exit ${prcOf(r)}`);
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
console.log('PASS: x64-alpine ping sends every probe it promises (`-c N` and ' +
	'continuous ping run on the adapter\'s ITIMER_REAL/SIGALRM path), measures a ' +
	'real relay RTT, resolves names from the relay\'s own DNS answer and every ' +
	'failure stays honest (reply bytes are synthetic, no DNS answer and no reply ' +
	'line is ever invented)');