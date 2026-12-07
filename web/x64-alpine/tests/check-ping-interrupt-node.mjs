#!/usr/bin/env node
/*
 * check-ping-interrupt-node.mjs — `ping` + `^C` against the *page's own*
 * liveness rule, with the real guest, the real adapter and a real tty SAB.
 *
 * THE BUG THIS PINS
 *   On the x64-alpine page, `ping qq.com` (or `ping -c 50 qq.com`) followed by
 *   `^C` restarted the guest instead of printing the statistics:
 *
 *       ^C 送不进客机…已按 ^C 重启客机，屏幕上的命令会丢失。
 *
 *   Cause (a): the net worker answers RECVFROM on an empty raw-ICMP queue only
 *   after ICMP_RAW_RECV_WAIT_MS (5 s) inside one host import.  While that call
 *   runs, no host code runs in the guest Worker: the tty ring is not polled, a
 *   queued VINTR cannot become SIGINT and WORKER_BEAT freezes.  Ping spends
 *   most of every probe interval in exactly that call, so the page's
 *   `decideInterrupt()` saw a queued `^C` plus a frozen beat for longer than
 *   INTERRUPT_GRACE_MS (1 s) and did what it promises to do -- restarted the
 *   guest (reason `interrupt-undeliverable`), losing the typed state.
 *
 *   The adapter now spends the same budget in blocking poll slices
 *   (`_waitSocketReadable`), asking the *kernel* for readiness on the guest's
 *   own descriptor (the kernel owns the guest-fd -> host-fd mapping; a fork
 *   child's raw socket carries a kernel number, 0 in this guest, while the
 *   bridge knows it as host fd 3).  Every slice takes the normal host poll
 *   points: `_checkInterrupt` (VINTR -> SIGINT, due timers) and `_idleOnce`
 *   (which also bumps WORKER_BEAT).
 *
 * WHAT THIS GATE IS
 *   The page's shape, not a mock of it: the guest runs in a Worker (adapter +
 *   SabTty + ImageFs, booted from the shipped image) and the page logic runs
 *   on the main thread of a child process -- the same two threads the
 *   deployed page has.  The page side is the real decision function
 *   `decideInterrupt()` from web/load-progress.mjs, fed the same probe
 *   page.js builds (queued VINTR from the IN ring, GUEST_STATE, WORKER_BEAT
 *   age, INTERRUPT_GRACE_MS), and it records exactly the recovery object
 *   `escalateInterrupt()` would write (`{kind:'interrupt-undeliverable', ...}`).
 *   The relay is check-ping-node.mjs's FakeRelay shape (DNS answer + synthetic
 *   ICMP reply + a real 5 s blocking wait on an empty ICMP queue), copied here
 *   because it has to run inside the guest Worker; see that file's header for
 *   the provenance rules it implements.
 *
 * CASES (all through the shipped guest, no stubs of the tty or the adapter)
 *   1 pingContinuous  `ping qq.com` + ^C
 *                     -> statistics block, prompt back in < 1.5 s, no restart,
 *                        no recovery record, relay measured >= 2 probes.
 *   2 pingCount       `ping -c 50 qq.com` + ^C
 *                     -> the same, and `echo $?` in the same shell prints the
 *                        guest's own status (BusyBox ping exits 0 after ^C
 *                        when any reply arrived -- see its
 *                        print_stats_and_exit(); this gate proves the number
 *                        came from that command and not from a restarted
 *                        session, because a restart is an assertion failure).
 *   3 pingNoReply     `ping -c 50 qq.com` + ^C over a relay that answers DNS
 *                     and drops ICMP -> `0 packets received, 100% packet
 *                     loss` and `$?=1` in the same shell.  This is the
 *                     honest-status control: `$?` tracks the guest's own
 *                     exit, it is not a constant.
 *   4 sleepControl    `sleep 100` + ^C -> prompt back fast, no restart, `$?`
 *                     is 130 (a normal child killed by SIGINT), i.e. the two
 *                     statuses are different and both come from the guest.
 *   5 spinCtrlC       `IFS=; while :; do :; done` + ^C -> prompt back in
 *                     ~25 ms, no restart.  The shipped guest takes the
 *                     runtime's signal probe (`__x64_host_signal_pending`) at
 *                     loop back-edges, so a syscall-free spin does *not* need
 *                     the escalation; a frozen beat alone must never restart a
 *                     guest that is still taking signals.
 *   6 frozenEscalates a guest thread that runs no host code at all (the Worker
 *                     is terminated: WORKER_BEAT stops, GUEST_STATE stays 1,
 *                     the `^C` stays in the ring) -> *exactly one*
 *                     `interrupt-undeliverable` record.  This is the escalation
 *                     the ping fix must not remove: it is the same SAB
 *                     predicate as a spin that never reaches a host poll point.
 *
 * CPU COST
 *   The wait is one blocking poll per 100 ms (the relay's poll() really waits,
 *   like net-worker's waitFor()), not a spin.  Every case reports the child's
 *   CPU time (`cpuMs`) and the relay's poll count/wait (`polls`, `pollMs`) so
 *   the gate itself measures what the wait costs (see
 *   docs/ping-ctrl-c-hang-design.md, "A blocking host-side wait is not a
 *   stalled guest").
 *
 * Run: node web/x64-alpine/tests/check-ping-interrupt-node.mjs
 *      VERBOSE=1 ... prints every transcript.
 * Success ends with: PASS: x64-alpine ping ^C stays inside the page's liveness rule (N cases).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = process.env.C6OS
	? path.resolve(process.env.C6OS)
	: path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const SELF = fileURLToPath(import.meta.url);

/* The deployed net worker's bound for an empty raw-ICMP read
 * (net-worker.bundle.js ICMP_RAW_RECV_WAIT_MS).  It is deliberately longer
 * than ping's 1 s probe interval and longer than the page's 1 s interrupt
 * grace: that is what made one host call a page restart. */
const ICMP_RAW_RECV_WAIT_MS = 5000;
/* The page's own numbers (page.js STALL_MS / INTERRUPT_GRACE_MS). */
const INTERRUPT_GRACE_MS = 1000;
/* A prompt round trip is ~30 ms; 1.5 s leaves room for a cold worker while
 * still failing the 1 s-grace restart shape this gate exists for. */
const PROMPT_BUDGET_MS = 1500;
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 45000);
const ICMP_TTL = 64;
const ICMP_SRC = '127.0.0.1';
const DNS_A_BYTES = [1, 2, 3, 4];   /* the A record the relay answers */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/* ==========================================================================
 * Guest Worker: one session per case, exactly the page's guest thread.
 * ======================================================================= */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	const load = (name) => import(pathToFileURL(path.join(BASE, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');
	const { TTY_INDEX: I } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const post = (m) => { try { parentPort.postMessage(m); } catch { /* page gone */ } };
	const toBytes = (data) => {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) {
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		}
		return new Uint8Array(0);
	};
	/* ---- ICMP wire helpers (check-ping-node.mjs's, verbatim) ----------- */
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
	function sleepSync(ms) {
		const cell = new Int32Array(new SharedArrayBuffer(4));
		const until = Date.now() + Math.max(0, ms | 0);
		for (;;) {
			const left = until - Date.now();
			if (left <= 0) return;
			Atomics.wait(cell, 0, 0, left);
		}
	}
	function dnsReply(query) {
		const q = Buffer.from(query);
		const out = Buffer.from(q.subarray(0, 12));
		let at = 12;
		while (at < q.length && q[at] !== 0) at += 1 + q[at];
		const questionEnd = Math.min(q.length, at + 5);
		const question = q.subarray(12, questionEnd);
		const qtype = q.length >= questionEnd ? q.readUInt16BE(questionEnd - 4) : 1;
		out.writeUInt16BE(0x8180, 2);
		if (qtype !== 1) {
			out.writeUInt16BE(0, 6);
			return Buffer.concat([out, question]);
		}
		out.writeUInt16BE(1, 6);
		const rr = Buffer.alloc(16);
		rr.writeUInt16BE(0xc00c, 0);
		rr.writeUInt16BE(1, 2);
		rr.writeUInt16BE(1, 4);
		rr.writeUInt32BE(60, 6);
		rr.writeUInt16BE(4, 10);
		rr.set(DNS_A_BYTES, 12);
		return Buffer.concat([out, question, rr]);
	}

	/* ---- the relay the net worker would be ----------------------------- *
	 * Same method shapes as check-ping-node.mjs's FakeRelay; `icmp` is 'ok'
	 * (a measured loopback echo) or 'silent' (the probe leaves and nothing
	 * comes back).  poll() honours its timeout, which is the deployed worker's
	 * waitFor(): that is what makes the adapter's slices real blocking waits
	 * rather than a spin, and the counters it keeps are this gate's CPU-cost
	 * evidence. */
	class Relay {
		constructor(icmp) {
			this.icmpMode = icmp || 'ok';
			this.queues = new Map();
			this.raw = new Set();
			this.icmp = { attempts: 0, replies: 0 };
			this.polls = 0;
			this.pollMs = 0;
		}
		socket(fd, domain, type) {
			this.queues.set(fd | 0, []);
			if (domain === 2 && (type & 0xff) === 3) this.raw.add(fd | 0);
			return fd;
		}
		bind() { return 0; }
		connect(fd) {
			/* A raw ICMP descriptor only records the peer. */
			return this.raw.has(fd | 0) ? 0 : -110;
		}
		shutdown() { return 0; }
		send() { return -110; }
		recv(fd, max) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) {
				sleepSync(ICMP_RAW_RECV_WAIT_MS);
				return { n: -11 };
			}
			const first = queue.shift();
			const n = Math.min(first.bytes.length, max | 0);
			return { n, bytes: first.bytes.subarray(0, n) };
		}
		sendto(fd, data, host, port) {
			const bytes = toBytes(data);
			if (this.raw.has(fd | 0)) return this.rawSendto(fd, bytes, host, port);
			/* UDP is the resolver's socket: one synthesised A record back. */
			this.queues.get(fd | 0).push({
				bytes: Uint8Array.from(dnsReply(bytes)),
				host: '127.0.0.1',
				port: 53,
			});
			return bytes.length;
		}
		rawSendto(fd, bytes, host, port) {
			this.icmp.attempts += 1;
			if (this.icmpMode === 'silent') return bytes.length;
			const request = Buffer.from(bytes);
			const reply = Buffer.from(icmpMessageOf(request));
			if (reply.length >= 8) {
				reply[0] = 0;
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
			return bytes.length;
		}
		recvfrom(fd, max) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) {
				sleepSync(ICMP_RAW_RECV_WAIT_MS);
				return { n: -11 };
			}
			const first = queue.shift();
			const n = Math.min(first.bytes.length, max | 0);
			return {
				n, bytes: first.bytes.subarray(0, n),
				host: first.host, port: first.port,
			};
		}
		/* net-host.openRaw() requires this to exist. */
		icmpEcho() { return null; }
		close(fd) {
			this.raw.delete(fd | 0);
			return 0;
		}
		getsockopt() { return -92; }             /* ENOPROTOOPT, like the worker */
		getsockname() { return null; }
		getpeername() { return null; }
		poll(fd, events, timeoutMs) {
			this.polls += 1;
			const queue = this.queues.get(fd | 0) || [];
			if (queue.length) return 0x1;        /* POLLIN, like readiness() */
			const wait = Math.max(0, Math.min(timeoutMs | 0, 5000));
			if (wait > 0) {
				this.pollMs += wait;
				sleepSync(wait);             /* the deployed waitFor() */
			}
			return (this.queues.get(fd | 0) || []).length ? 0x1 : 0;
		}
	}

	const t0 = Date.now();
	const tty = new SabTty(workerData.sab, { log: () => {} });
	const relay = new Relay(workerData.icmp);
	let rt = null;
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			tty,
			fs: new ImageFs(manifest, blob),
			net: relay,
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			log: () => {},
		});
	} catch (err) {
		post({ type: 'boot-error', error: String((err && err.stack) || err) });
		parentPort.close();
	}
	if (rt) {
		post({ type: 'ready', tReady: Date.now() - t0 });
		/* The page's worker.js owns this word; this harness is the Worker. */
		Atomics.store(new Int32Array(workerData.sab), I.GUEST_STATE, 1);
		try {
			const result = rt.run();
			Atomics.store(new Int32Array(workerData.sab), I.GUEST_STATE, 0);
			let sched = null;
			try { sched = { ...rt.schedStats }; } catch { sched = null; }
			post({
				type: 'exit',
				rc: result.exitCode,
				relay: { attempts: relay.icmp.attempts, replies: relay.icmp.replies,
					polls: relay.polls, pollMs: relay.pollMs },
				sched,
				tDone: Date.now() - t0,
			});
		} catch (err) {
			post({ type: 'error', error: String((err && err.stack) || err) });
		}
	}
	parentPort.close();
}

/* ==========================================================================
 * Page side: the real decision function, the real rings, a real clock.
 * ======================================================================= */
if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);
	const { sabPushInput } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { decideInterrupt, INTERRUPT_ACTION } = await import(
		pathToFileURL(path.join(BASE, 'web', 'load-progress.mjs')).href);

	/* The case script.  `at` is ms after boot; `after:'prompt'` runs once the
	 * shell prompt is back after the preceding `^C`; the trailing `echo $?`
	 * is the guest's own status (never assumed here), and `exit` makes the
	 * Worker report its counters instead of being terminated. */
	const CASES = {
		pingContinuous: {
			icmp: 'ok',
			steps: [
				{ at: 400, text: 'ping qq.com\r' },
				{ at: 2600, text: '\x03', ctrl: true },
				{ after: 'prompt', text: 'echo "PRC=$?"\r', prc: true },
				{ after: 'prc', text: 'exit\r' },
			],
		},
		pingCount: {
			icmp: 'ok',
			steps: [
				{ at: 400, text: 'ping -c 50 qq.com\r' },
				{ at: 2600, text: '\x03', ctrl: true },
				{ after: 'prompt', text: 'echo "PRC=$?"\r', prc: true },
				{ after: 'prc', text: 'exit\r' },
			],
		},
		pingNoReply: {
			icmp: 'silent',
			steps: [
				{ at: 400, text: 'ping -c 50 qq.com\r' },
				{ at: 2600, text: '\x03', ctrl: true },
				{ after: 'prompt', text: 'echo "PRC=$?"\r', prc: true },
				{ after: 'prc', text: 'exit\r' },
			],
		},
		sleepControl: {
			icmp: 'ok',
			steps: [
				{ at: 400, text: 'sleep 100\r' },
				{ at: 1600, text: '\x03', ctrl: true },
				{ after: 'prompt', text: 'echo "PRC=$?"\r', prc: true },
				{ after: 'prc', text: 'exit\r' },
			],
		},
		spinCtrlC: {
			icmp: 'ok',
			/* The guest takes the runtime's signal probe at loop back-edges
			 * even with no Linux syscall (see the header of this file), so
			 * `^C` lands here without any escalation.  Pinned because "the
			 * spin is not a false positive" is the other half of the rule. */
			steps: [
				{ at: 400, text: 'IFS=; while :; do :; done\r' },
				{ at: 1600, text: '\x03', ctrl: true },
				{ after: 'prompt', text: 'echo "PRC=$?"\r', prc: true },
				{ after: 'prc', text: 'exit\r' },
			],
		},
		frozenEscalates: {
			icmp: 'ok',
			/* The escalation's reason to exist: a guest thread that runs no
			 * host code at all.  `freeze` terminates the Worker (the browser's
			 * own act), which is the same SAB predicate as a spin that never
			 * reaches a host poll point: WORKER_BEAT stops, the `^C` stays in
			 * the ring, GUEST_STATE is still 1.  The page must then do what it
			 * promises -- restart, reason `interrupt-undeliverable`. */
			steps: [
				{ at: 900, freeze: true },
				{ at: 1300, text: '\x03', ctrl: true },
			],
		},
	};

	const strip = (s) => String(s || '').replace(ANSI, '');
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	/* One page-driven case in this child process.  Returns the report the
	 * parent asserts on; every field is measured here, not assumed. */
	async function runCase(name) {
		const spec = CASES[name];
		const sab = createTtySab();
		const { ctrl, input, output } = attachTtyViews(sab);
		const guest = new Worker(pathToFileURL(SELF), {
			workerData: { mode: 'guest', sab, icmp: spec.icmp },
		});
		const rec = {
			case: name,
			restarts: 0,
			recovery: null,
			choices: [],
			text: '',
			prc: null,
			ctrlAt: 0,
			promptMs: null,
			promptAt: 0,
			workerExit: null,
			workerError: null,
			t0: Date.now(),
			cpuMs: 0,
		};
		let workerReady = false;
		let beat = -1;
		let lastBeatAt = Date.now();
		let interruptSeenAt = 0;
		let promptArmed = false;
		const decoder = new TextDecoder();
		const steps = spec.steps.map((s) => ({ ...s, done: false }));
		const deadline = Date.now() + CASE_TIMEOUT_MS - 5000;

		guest.on('message', (m) => {
			if (!m || typeof m !== 'object') return;
			if (m.type === 'ready') workerReady = true;
			else if (m.type === 'exit') { rec.workerExit = m; }
			else if (m.type === 'error') { rec.workerError = m.error; }
			else if (m.type === 'boot-error') { rec.workerError = m.error; }
		});
		guest.on('error', (err) => { rec.workerError = String((err && err.stack) || err); });

		const drain = () => {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			if (head === tail) return false;
			const len = Math.min(head - tail, TTY_LAYOUT.outputCap);
			const bytes = new Uint8Array(len);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(len, TTY_LAYOUT.outputCap - start);
			bytes.set(output.subarray(start, start + first), 0);
			if (len > first) bytes.set(output.subarray(0, len - first), first);
			Atomics.store(ctrl, I.OUT_TAIL, tail + len);
			Atomics.notify(ctrl, I.OUT_TAIL);
			const text = decoder.decode(bytes, { stream: true });
			if (text) rec.text += strip(text);
			return true;
		};

		/* page.js queuedInterrupt(), unchanged: read-only scan of the IN ring. */
		const queuedInterrupt = () => {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			let avail = Math.max(0, head - tail);
			if (avail <= 0) return false;
			avail = Math.min(avail, TTY_LAYOUT.inputCap);
			let at = tail & TTY_LAYOUT.inputMask;
			for (let i = 0; i < avail; i += 1) {
				if (input[at] === 0x03) return true;
				at = (at + 1) & TTY_LAYOUT.inputMask;
			}
			return false;
		};

		/* page.js checkLiveness(), reduced to the part that decides: the real
		 * decideInterrupt(), the real 1 s grace, the recorded recovery the
		 * page writes in escalateInterrupt(). */
		const checkLiveness = (now) => {
			const b = Atomics.load(ctrl, I.WORKER_BEAT);
			if (b !== beat) { beat = b; lastBeatAt = now; }
			const queued = Math.max(0,
				Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
			const quietMs = now - lastBeatAt;
			const interruptQueuedNow = queued > 0 && queuedInterrupt();
			if (!interruptQueuedNow) interruptSeenAt = 0;
			if (interruptQueuedNow && !interruptSeenAt) interruptSeenAt = now;
			const decision = decideInterrupt({
				loading: false,
				ready: true,
				interruptQueued: interruptQueuedNow,
				guestRunning: Atomics.load(ctrl, I.GUEST_STATE) === 1,
				waitedMs: now - Math.max(lastBeatAt, interruptSeenAt),
				graceMs: INTERRUPT_GRACE_MS,
				noticed: true,
			});
			if (interruptQueuedNow) {
				rec.choices.push({
					at: now - rec.t0, action: decision.action, reason: decision.reason,
					queued, beatAgeMs: Math.round(quietMs),
					waitedMs: Math.round(now - Math.max(lastBeatAt, interruptSeenAt)),
				});
			}
			if (decision.action === INTERRUPT_ACTION.RESTART && !rec.recovery) {
				rec.restarts += 1;
				/* escalateInterrupt()'s record, field for field. */
				rec.recovery = {
					kind: 'interrupt-undeliverable',
					at: now,
					unread: queued,
					beatAgeMs: Math.round(quietMs),
					toPromptMs: null,
				};
			}
		};

		const finished = (now) => {
			if (rec.workerError) return true;
			/* The frozen guest cannot exit: the escalation IS its result. */
			if (name === 'frozenEscalates') return rec.restarts > 0 || now >= deadline;
			if (rec.workerExit) return true;
			return now >= deadline;
		};

		await new Promise((resolve) => {
			const tick = setInterval(() => {
				const now = Date.now();
				drain();
				/* First prompt after the ^C is the user's latency number. */
				if (rec.ctrlAt && !rec.promptAt && /# $/.test(rec.text.slice(-6))) {
					rec.promptAt = now;
					rec.promptMs = now - rec.ctrlAt;
					promptArmed = true;
				}
				if (rec.promptAt && !rec.prc) {
					const m = /PRC=(-?\d+)/.exec(rec.text);
					if (m) rec.prc = Number(m[1]);
				}
				if (!workerReady) { if (finished(now)) { clearInterval(tick); resolve(); } return; }
				for (const s of steps) {
					if (s.done) continue;
					if (s.ctrl && rec.ctrlAt) { s.done = true; continue; }
					const due = s.after === 'prompt' ? promptArmed && rec.prc === null
						: s.after === 'prc' ? rec.prc !== null
							: now - rec.t0 >= s.at;
					if (!due) continue;
					s.done = true;
					if (s.freeze) {
						/* The browser's own act on a worker it can no longer
						 * schedule: the SAB stays as it was (GUEST_STATE 1,
						 * WORKER_BEAT frozen), nothing clears it. */
						rec.frozenAt = now;
						guest.terminate().catch(() => {});
						continue;
					}
					if (s.ctrl) rec.ctrlAt = now;
					sabPushInput(ctrl, input, s.text);
				}
				checkLiveness(now);
				if (finished(now)) { clearInterval(tick); resolve(); }
			}, 25);
		});

		/* The spin case cannot exit; every other case ended its own shell. */
		await guest.terminate().catch(() => {});
		await sleep(10);
		const cpu = process.cpuUsage();
		rec.cpuMs = Math.round((cpu.user + cpu.system) / 1000);
		return rec;
	}

	if (process.argv[2] === '--case') {
		const rec = await runCase(process.argv[3]);
		process.stdout.write('CASE ' + JSON.stringify(rec) + '\n');
		process.exit(0);
	}

	/* ---- parent: one child per case, hard timeout, assertions ---------- */
	let failures = 0;
	const check = (ok, message) => {
		if (!ok) { failures += 1; console.error('FAIL: ' + message); }
		return ok;
	};
	const brief = (s) => JSON.stringify(String(s || '').slice(-400));

	function child(name) {
		const r = spawnSync(process.execPath, [SELF, '--case', name], {
			encoding: 'utf8',
			timeout: CASE_TIMEOUT_MS,
			env: process.env,
			maxBuffer: 16 * 1024 * 1024,
		});
		const lines = String(r.stdout || '').split('\n');
		const line = lines.reverse().find((l) => l.startsWith('CASE '));
		let rec = null;
		try { rec = line ? JSON.parse(line.slice(5)) : null; } catch { rec = null; }
		return { rec, stderr: String(r.stderr || ''), timedOut: r.signal === 'SIGTERM' || r.error && r.error.code === 'ETIMEDOUT' };
	}

	const results = [];
	const run = (name) => {
		const out = child(name);
		results.push({ name, ...out });
		return out;
	};

	/* 1. `ping qq.com` + ^C: the exact user flow. */
	{
		const { rec, stderr, timedOut } = run('pingContinuous');
		const label = 'ping qq.com + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			if (process.env.VERBOSE) console.error(rec.text);
			check(rec.restarts === 0, `${label}: the page restarted the guest ` +
				`(${rec.restarts}x, recovery=${JSON.stringify(rec.recovery)}): ${brief(rec.text)}`);
			check(rec.recovery === null, `${label}: an interrupt-undeliverable record was ` +
				`written: ${JSON.stringify(rec.recovery)}`);
			check(/--- qq\.com ping statistics ---/.test(rec.text),
				`${label}: ping's own statistics block is missing: ${brief(rec.text)}`);
			const m = /(\d+) packets transmitted, (\d+) packets received/.exec(rec.text);
			check(!!m, `${label}: no "N packets transmitted, N packets received": ${brief(rec.text)}`);
			if (m) {
				check(Number(m[1]) >= 2,
					`${label}: the summary claims ${m[1]} probe(s), want >= 2`);
				check(Number(m[1]) === Number(m[2]),
					`${label}: ${m[1]} transmitted but ${m[2]} received`);
			}
			check(!/recvfrom: Resource temporarily unavailable/.test(rec.text),
				`${label}: the guest printed the EAGAIN diagnostic: ${brief(rec.text)}`);
			check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
				`${label}: prompt latency ${rec.promptMs} ms (> ${PROMPT_BUDGET_MS})`);
			check(rec.prc !== null, `${label}: the shell printed no $?: ${brief(rec.text)}`);
			const relay = rec.workerExit && rec.workerExit.relay;
			check(!!relay && relay.attempts >= 2,
				`${label}: the relay measured ${relay && relay.attempts} ICMP probe(s), want >= 2`);
			check(!!relay && relay.polls > 0 && relay.pollMs > 0,
				`${label}: the wait never blocked in poll (polls=${relay && relay.polls}, ` +
				`pollMs=${relay && relay.pollMs})`);
			console.log(`[check-ping-interrupt] ${label}: no restart, statistics printed, ` +
				`prompt in ${rec.promptMs} ms, $?=${rec.prc}, relay probes=${relay && relay.attempts}, ` +
				`polls=${relay && relay.polls} (${relay && relay.pollMs} ms), cpu=${rec.cpuMs} ms`);
		}
	}

	/* 2. `ping -c 50 qq.com` + ^C: the same, and the guest's own $?. */
	{
		const { rec, stderr, timedOut } = run('pingCount');
		const label = 'ping -c 50 qq.com + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			check(rec.restarts === 0 && rec.recovery === null,
				`${label}: the page restarted the guest: ${JSON.stringify(rec.recovery)}`);
			check(/packets transmitted/.test(rec.text),
				`${label}: no statistics: ${brief(rec.text)}`);
			check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
				`${label}: prompt latency ${rec.promptMs} ms (> ${PROMPT_BUDGET_MS})`);
			/* BusyBox ping exits 0 after ^C when any reply arrived
			 * (networking/ping.c print_stats_and_exit(): exit(nrecv == 0 ...)).
			 * The point is that the number came from *that* command in the
			 * same shell -- a restart would have reset it. */
			check(rec.prc === 0, `${label}: the guest printed $?=${rec.prc}, want the ` +
				`interrupted ping's own 0 (BusyBox print_stats_and_exit): ${brief(rec.text)}`);
			console.log(`[check-ping-interrupt] ${label}: no restart, statistics printed, ` +
				`prompt in ${rec.promptMs} ms, $?=${rec.prc}`);
		}
	}

	/* 3. Same command, a relay that drops ICMP: $? must be 1, not 0. */
	{
		const { rec, stderr, timedOut } = run('pingNoReply');
		const label = 'ping -c 50 qq.com (no reply) + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			check(rec.restarts === 0 && rec.recovery === null,
				`${label}: the page restarted the guest: ${JSON.stringify(rec.recovery)}`);
			check(/0 packets received, 100% packet loss/.test(rec.text),
				`${label}: no honest loss summary: ${brief(rec.text)}`);
			check(rec.prc === 1, `${label}: the guest printed $?=${rec.prc}, want 1 ` +
				`(print_stats_and_exit() with nrecv == 0): ${brief(rec.text)}`);
			console.log(`[check-ping-interrupt] ${label}: no restart, 0 received/100% loss, ` +
				`$?=${rec.prc} -- $? tracks the guest, it is not a constant`);
		}
	}

	/* 4. `sleep 100` + ^C: the control path the fix must not disturb. */
	{
		const { rec, stderr, timedOut } = run('sleepControl');
		const label = 'sleep 100 + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			check(rec.restarts === 0 && rec.recovery === null,
				`${label}: the page restarted the guest: ${JSON.stringify(rec.recovery)}`);
			check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
				`${label}: prompt latency ${rec.promptMs} ms (> ${PROMPT_BUDGET_MS})`);
			check(rec.prc === 130, `${label}: the guest printed $?=${rec.prc}, want 130 ` +
				`(a normal child killed by SIGINT): ${brief(rec.text)}`);
			console.log(`[check-ping-interrupt] ${label}: no restart, prompt in ` +
				`${rec.promptMs} ms, $?=${rec.prc}`);
		}
	}

	/* 5. A real syscall-free spin: the guest takes the runtime's signal probe
	 * at loop back-edges, so ^C ends it without a restart.  This is the
	 * "no false positive" half of the page rule -- a frozen beat alone must
	 * never restart a guest that is still reading. */
	{
		const { rec, stderr, timedOut } = run('spinCtrlC');
		const label = 'syscall-free spin + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			check(rec.restarts === 0 && rec.recovery === null,
				`${label}: the page restarted a guest that was still taking ^C: ` +
				`${JSON.stringify(rec.recovery)} ${JSON.stringify(rec.choices.slice(-3))}`);
			check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
				`${label}: prompt latency ${rec.promptMs} ms (> ${PROMPT_BUDGET_MS})`);
			check(rec.prc === 130, `${label}: the guest printed $?=${rec.prc}, want 130`);
			console.log(`[check-ping-interrupt] ${label}: no restart, prompt in ` +
				`${rec.promptMs} ms, $?=${rec.prc} -- the frozen beat alone does not ` +
				`restart a guest that takes the signal probe`);
		}
	}

	/* 6. The escalation itself: a guest thread that runs no host code at all
	 * still gets the documented restart (reason interrupt-undeliverable).  The
	 * page rule is not weakened by the ping fix. */
	{
		const { rec, stderr, timedOut } = run('frozenEscalates');
		const label = 'frozen guest + Ctrl-C';
		if (check(!timedOut && !!rec, `${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
			check(rec.restarts === 1 && !!rec.recovery,
				`${label}: the page no longer escalates a frozen guest ` +
				`(restarts=${rec.restarts}): ${JSON.stringify(rec.choices.slice(-4))}`);
			if (rec.recovery) {
				check(rec.recovery.kind === 'interrupt-undeliverable',
					`${label}: recovery.kind=${rec.recovery.kind}`);
				check(rec.recovery.unread >= 1,
					`${label}: recovery.unread=${rec.recovery.unread}`);
				check(rec.recovery.beatAgeMs >= INTERRUPT_GRACE_MS,
					`${label}: recovery.beatAgeMs=${rec.recovery.beatAgeMs} < ${INTERRUPT_GRACE_MS}`);
			}
			console.log(`[check-ping-interrupt] ${label}: escalated exactly once ` +
				`(${JSON.stringify(rec.recovery)}) -- the rule is intact`);
		}
	}

	if (failures) {
		console.error(`FAIL: x64-alpine ping ^C (${failures} assertion(s) failed).`);
		process.exit(1);
	}
	console.log(`PASS: x64-alpine ping ^C stays inside the page's liveness rule ` +
		`(${results.length} cases).`);
	process.exit(0);
}