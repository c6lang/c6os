#!/usr/bin/env node
/*
 * check-ping-container-guest-node.mjs — the browser's /2 container route with
 * the signal-capable fallback guest substituted for the direct container guest.
 *
 * THE BUG: the container's kind:"image" /bin/busybox is a direct module — it
 * imports only linux.syscall plus diagnostics, never env.__x64_host_signal_take.
 * BusyBox ping sends probes 2..N from its SIGALRM handler; a direct guest has
 * no handler delivery, so the adapter dropped SIGALRM expiries and recvfrom
 * leaked -EAGAIN (live symptom: seq=0, then `ping: recvfrom: Resource
 * temporarily unavailable` every ~5 s, no seq=1). The page worker now detects
 * this and substitutes the signal-capable standalone guest for BOTH the boot
 * guest and the execve module-store row. This gate pins that substitution at
 * the adapter level: real container parse, real spliced store, real relay.
 *
 * MODES:
 *   (default) boot standalone guest + modules map spliced over fwGuest.path
 *             -> ping -c 3 127.0.0.1 must print seq=0,1,2, handlerDelivery true.
 *   CHECK_PING_CONTAINER_GUEST_NO_SPLICE=1
 *             boot standalone but ORIGINAL container map in the store
 *             -> execve('/bin/busybox') resolves the direct row, so
 *                `busybox ping -c 3` (explicit, below) must FAIL/time out.
 *                This is the red negative control; the suite never runs it.
 *
 * The explicit `busybox ping` case exists because ash's `ping` applet is a
 * symlink exec that falls back to the boot guest when the store misses; only
 * the explicit multi-call-binary path resolves through the store row.
 *
 * Run: node web/x64-alpine/tests/check-ping-container-guest-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parseFirmwareContainerAny, firmwareGuestModule } from '../web/image-firmware.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const STANDALONE = path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const NO_SPLICE = process.env.CHECK_PING_CONTAINER_GUEST_NO_SPLICE === '1';
async function guestImports(bytes) {
	try {
		const m = await WebAssembly.compile(bytes);
		return WebAssembly.Module.imports(m).map((i) => i.module + '.' + i.name);
	} catch { return []; }
}
function hasSignalEngine(imports) {
	return imports.includes('env.__x64_host_signal_take');
}
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 30000);
const POLL_BUDGET = Number(process.env.POLL_BUDGET || 20000);
/* net-worker.mjs CMD.RECVFROM on an empty ICMP queue waits
 * ICMP_RAW_RECV_WAIT_MS (5 s) before it answers -EAGAIN.  Same stand-in rule
 * check-ping-node.mjs uses: the wait is real, only shorter so the suite stays
 * quick.  It only runs if a loopback probe wrongly reaches the relay. */
const ICMP_RECV_WAIT_MS = Number(process.env.ICMP_RECV_WAIT_MS || 500);
/* The relay's measured reply source.  A remote probe measured on the relay
 * host really comes back from that host's own loopback, which is what BusyBox
 * prints; only the *probe target* must never be 127/8. */
const ICMP_SRC = '127.0.0.1';
const ICMP_TTL = 64;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const REPLY_LINE =
	/([1-9][0-9]*) bytes from ([0-9.]+)\b[^\n]*\bseq=(\d+)\b[^\n]*\bttl=(\d+)\b[^\n]*\btime=([0-9.]+)/g;
const RECVFROM_ERROR = /ping: recvfrom:/;
const STATS_BLOCK = /--- [0-9.]+ ping statistics ---/;

/* -------------------------------------------------------------------------
 * Child mode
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

	function checksum16(bytes) {
		let sum = 0;
		for (let i = 0; i + 1 < bytes.length; i += 2) {
			sum += (bytes[i] << 8) | bytes[i + 1];
		}
		if (bytes.length & 1) sum += bytes[bytes.length - 1] << 8;
		while (sum >>> 16) sum = (sum & 0xffff) + (sum >>> 16);
		return (~sum) & 0xffff;
	}

	/* The ICMP message inside whatever a raw socket sent (net-bridge.mjs's
	 * icmpMessageOf accepts both shapes). */
	function icmpMessageOf(bytes) {
		const buf = Buffer.from(bytes);
		if (buf.length >= 20 && (buf[0] >> 4) === 4 && buf[9] === 1) {
			const ihl = (buf[0] & 0x0f) * 4;
			if (ihl >= 20 && ihl <= buf.length) return buf.subarray(ihl);
		}
		return buf;
	}

	function ipv4Packet(src, dst, ttl, payload) {
		const out = Buffer.alloc(20 + payload.length);
		out[0] = 0x45;
		out.writeUInt16BE(out.length, 2);
		out[8] = ttl & 0xff;
		out[9] = 1;                             /* IPPROTO_ICMP */
		out.set(String(src).split('.').map(Number), 12);
		out.set(String(dst).split('.').map(Number), 16);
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

	/* ---- the relay bridge the deployed page would have ------------------
	 * The shape net-host.mjs calls: socket/bind/connect/send/recv/sendto/
	 * recvfrom/close/getsockopt/setsockopt/poll + icmpEcho.  It counts every
	 * echo request by host, and it is *hostile* to 127/8: such a probe is
	 * counted, no reply is queued and sendto answers -EAGAIN.  With the
	 * loopback layer doing its job the counter stays at zero; if it ever
	 * moves, the guest's transcript gets the deployed EAGAIN line and this
	 * gate fails on both counts. */
	class StubRelay {
		constructor() {
			this.calls = [];
			this.queues = new Map();
			this.rawFds = new Set();
			this.icmp = { attempts: [], replies: [], loopbackAttempts: 0 };
			this.polls = 0;
			this.icmpEcho = (host, packet, timeoutMs) =>
				this.echo(host, packet, timeoutMs);
		}
		echo(host, packet) {
			const icmp = icmpMessageOf(toBytes(packet));
			const attempt = {
				host: String(host || ''),
				type: icmp.length >= 1 ? icmp[0] : -1,
				code: icmp.length >= 2 ? icmp[1] : -1,
				id: icmp.length >= 8 ? (icmp[4] << 8) | icmp[5] : -1,
				seq: icmp.length >= 8 ? (icmp[6] << 8) | icmp[7] : -1,
			};
			this.icmp.attempts.push(attempt);
			if (/^127\./.test(attempt.host)) this.icmp.loopbackAttempts += 1;
			const reply = Buffer.from(icmp);
			if (reply.length >= 8) {
				reply[0] = 0;
				reply[1] = 0;
				reply.writeUInt16BE(0, 2);
				reply.writeUInt16BE(checksum16(reply), 2);
			}
			this.icmp.replies.push({ seq: attempt.seq, host: attempt.host });
			return {
				rttMs: 0.5, ttl: ICMP_TTL, src: ICMP_SRC,
				packet: reply,
				ipPacket: ipv4Packet(ICMP_SRC, attempt.host, ICMP_TTL, reply),
			};
		}
		socket(fd, domain, type, protocol) {
			this.calls.push({ op: 'socket', fd, domain, type, protocol });
			this.queues.set(fd | 0, []);
			if (domain === 2 && (type & 0xff) === 3) this.rawFds.add(fd | 0);
			return fd;
		}
		bind(fd, host, port) {
			this.calls.push({ op: 'bind', fd, host, port });
			return 0;
		}
		connect(fd, host, port) {
			this.calls.push({ op: 'connect', fd, host, port });
			if (this.rawFds.has(fd | 0)) return 0;
			return -110;
		}
		shutdown() { return 0; }
		send() { return -110; }
		recv(fd, max) { return this.recvfrom(fd, max); }
		sendto(fd, data, host, port) {
			const bytes = toBytes(data);
			this.calls.push({ op: 'sendto', fd, host, port });
			if (this.rawFds.has(fd | 0)) {
				if (/^127\./.test(String(host || ''))) {
					/* Hostile on purpose: the deployed shape. */
					this.icmp.loopbackAttempts += 1;
					this.calls.push({ op: 'loopbackRejected', fd, host });
					return -11;
				}
				const result = this.echo(host, bytes);
				this.queues.get(fd | 0).push({
					bytes: Uint8Array.from(result.ipPacket),
					host: result.src, port: port | 0,
				});
				this.calls.push({ op: 'icmpReply', fd, len: result.ipPacket.length });
				return bytes.length;
			}
			return -110;
		}
		recvfrom(fd, max) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) {
				if (this.rawFds.has(fd | 0)) sleepSync(ICMP_RECV_WAIT_MS);
				this.calls.push({ op: 'recvfromEmpty', fd });
				return { n: -11 };
			}
			const first = queue.shift();
			const n = Math.min(first.bytes.length, max | 0);
			this.calls.push({ op: 'recvfromData', fd, len: n });
			return {
				n, bytes: first.bytes.subarray(0, n),
				host: first.host, port: first.port,
			};
		}
		close(fd) {
			this.calls.push({ op: 'close', fd });
			this.rawFds.delete(fd | 0);
			this.queues.delete(fd | 0);
			return 0;
		}
		getsockopt() { return -92; }
		getsockname() { return null; }
		getpeername() { return null; }
		setsockopt() { return 0; }
		poll(fd, events, timeoutMs) {
			const maskOf = () => {
				const queue = this.queues.get(fd | 0) || [];
				return ((queue.length ? 0x1 : 0x4) &
					((events | 0) | 0x8 | 0x10 | 0x20)) >>> 0;
			};
			let mask = maskOf();
			if (!mask && timeoutMs > 0) sleepSync(timeoutMs);
			mask = maskOf();
			/* Polls are counted, not logged: the shell polls constantly and
			 * would bury the interesting calls (open/close/sendto). */
			this.polls = (this.polls || 0) + 1;
			return mask;
		}
	}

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
			const a = Buffer.from(this.outRing.subarray(start, start + first));
			const b = n > first
				? Buffer.from(this.outRing.subarray(0, n - first))
				: Buffer.alloc(0);
			const bytes = Buffer.concat([a, b]);
			this.chunks.push(bytes);
			this.events.push({
				at: Date.now() - t0, kind: 'output', text: bytes.toString('utf8'),
			});
			Atomics.store(this.ctrl, I.OUT_TAIL, tail + n);
			Atomics.store(this.ctrl, I.OUT_ACK_BYTES, tail + n);
			Atomics.notify(this.ctrl, I.OUT_TAIL);
		}
		write(bytes) {
			this.pumpSchedule();
			const n = super.write(bytes);
			this.drainOut();
			return n;
		}
		readInto(dst, off, len) { this.pumpSchedule(); return super.readInto(dst, off, len); }
		poll(fd) { this.pumpSchedule(); return super.poll(fd); }
		output() { return Buffer.concat(this.chunks); }
		text() { return this.output().toString('utf8'); }
	}

	const ALIVE = "echo 'BRID''GE-OK'\r";
	const PRC = '; echo "PRC=$?"\r';

	const cases = {
		/* The bug: three loopback probes on a page whose raw socket belongs
		 * to the relay bridge.  Every reply must come from the adapter's
		 * reflection -- the relay gets nothing. */
		loopThreeBridge: {
			marker: /bridge-ok|BRIDGE-OK/,
			steps: [
				{ at: 300, text: 'ping -c 3 127.0.0.1' + PRC },
				{ at: 4000, text: ALIVE },
			],
		},
		explicitBusybox: {
			marker: /bridge-ok|BRIDGE-OK/,
			steps: [
				{ at: 300, text: 'busybox ping -c 3 127.0.0.1' + PRC },
				{ at: 4000, text: ALIVE },
			],
		},
		/* Another address in 127/8: the whole /8 is this host. */
		loopOther: {
			marker: /bridge-ok|BRIDGE-OK/,
			steps: [
				{ at: 300, text: 'ping -c 1 127.0.0.53' + PRC },
				{ at: 3000, text: ALIVE },
			],
		},
		/* Control: the same page really has a working relay bridge.  A
		 * non-loopback probe is measured by it (two probes, two replies), and
		 * the loopback layer reflects nothing. */
		remote: {
			marker: /bridge-ok|BRIDGE-OK/,
			steps: [
				{ at: 300, text: 'ping -c 2 1.2.3.4' + PRC },
				{ at: 4000, text: ALIVE },
			],
		},
	};
	const spec = cases[name];
	if (!spec) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}

	const sab = createTtySab();
	const tty = new PageTty(sab, spec);
	const relay = new StubRelay();
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const standaloneBytes = fs.readFileSync(STANDALONE);
	const parsed = parseFirmwareContainerAny(gunzipSync(
		fs.readFileSync(path.join(BASE, 'image', 'image-uya.c6img.gz'))));
	const fwGuest = firmwareGuestModule(parsed);
	const fwImports = fwGuest ? await guestImports(fwGuest.bytes) : [];
	const saImports = await guestImports(standaloneBytes);
	const modulesForRuntime = !fwGuest || NO_SPLICE
		? parsed.modules
		: (() => {
			const copy = parsed.modules instanceof Map
				? new Map(parsed.modules) : { ...parsed.modules };
			if (copy instanceof Map) copy.set(fwGuest.path, standaloneBytes);
			else copy[fwGuest.path] = standaloneBytes;
			return copy;
		})();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: standaloneBytes,
		modules: { manifest: parsed.manifest, modules: modulesForRuntime },
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		/* The whole point: a relay bridge IS configured. */
		net: relay,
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
	fs.writeSync(1, '@@CASE@@' + JSON.stringify({
		rc, trap,
		out: tty.text(),
		events: tty.events,
		traps: stats.traps,
		syscalls: stats.syscalls,
		timers: stats.timers,
		handlerDelivery: !!(rt.signalCapability && rt.signalCapability().handlerDelivery),
		fwImports, saImports,
		fwPath: fwGuest ? fwGuest.path : null,
		noSplice: NO_SPLICE,
		loopback: stats.loopback,
		socketBridge: {
			enabled: !!(rt.socketHost && rt.socketHost.enabled),
			openFds: rt.socketHost ? [...rt.socketHost.fds] : [],
		},
		relayCalls: relay.calls,
		relayPolls: relay.polls,
		icmp: relay.icmp,
		elapsed: Date.now() - t0,
	}) + '\n');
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
		env: { ...process.env },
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
			name, elapsed,
			error: `unreadable case result (${err && err.message}): ` + text.slice(-400),
		};
	}
}

function plain(text) { return String(text || '').replace(ANSI, ''); }

function replyLines(text) {
	const out = [];
	REPLY_LINE.lastIndex = 0;
	for (;;) {
		const m = REPLY_LINE.exec(text);
		if (!m) break;
		out.push({
			nbytes: Number(m[1]), from: m[2], seq: Number(m[3]),
			ttl: Number(m[4]), time: m[5],
		});
	}
	return out;
}

function loopbackProbes(icmp) {
	return (icmp && icmp.attempts ? icmp.attempts : [])
		.filter((a) => /^127\./.test(String(a.host || '')));
}

function assertNoTrapNoSpin(r, label) {
	check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
	check(!r.trap, `${label}: guest trap ${r.trap}`);
	const polls = Number((r.syscalls || {}).poll || 0);
	check(polls <= POLL_BUDGET,
		`${label}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
}

/* ---- the bug: `ping -c 3 127.0.0.1` on a page WITH a relay ------------- */
{
	const label = 'ping -c 3 127.0.0.1 with a relay configured (loopback reflected by the page)';
	const r = runCase('loopThreeBridge');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoTrapNoSpin(r, label);
		check(r.handlerDelivery === true,
			`${label}: handlerDelivery=${r.handlerDelivery}, want true (signal engine linked)`);
		check(r.fwPath && !hasSignalEngine(r.fwImports || []),
			`${label}: container guest ${r.fwPath} unexpectedly signal-capable: ${JSON.stringify(r.fwImports)}`);
		check(hasSignalEngine(r.saImports || []),
			`${label}: standalone guest lacks env.__x64_host_signal_take`);
		const text = plain(r.out);
		const lines = replyLines(text);

		/* The exact live-page symptom. */
		check(!RECVFROM_ERROR.test(text),
			`${label}: BusyBox printed the recvfrom EAGAIN diagnostic: ` +
			JSON.stringify(text.slice(-500)));

		if (check(lines.length === 3,
			`${label}: ${lines.length} reply line(s), want 3: ` +
			JSON.stringify(text.slice(-500)))) {
			check(lines.map((l) => l.seq).join(',') === '0,1,2',
				`${label}: reply seqs ${JSON.stringify(lines.map((l) => l.seq))}, want [0,1,2]`);
			check(lines.every((l) => l.ttl === 64),
				`${label}: not every reply carries ttl=64: ${JSON.stringify(lines)}`);
			check(lines.every((l) => l.from === '127.0.0.1'),
				`${label}: a reply came from outside the probed loopback: ` +
				JSON.stringify(lines.map((l) => l.from)));
		}
		check(STATS_BLOCK.test(text),
			`${label}: no statistics block: ` + JSON.stringify(text.slice(-500)));
		check(/\b3 packets transmitted\b/.test(text),
			`${label}: no "3 packets transmitted": ` + JSON.stringify(text.slice(-500)));
		check(/\b3 packets received\b/.test(text),
			`${label}: no "3 packets received": ` + JSON.stringify(text.slice(-500)));
		check(/\b0% packet loss\b/.test(text),
			`${label}: no "0% packet loss": ` + JSON.stringify(text.slice(-500)));
		const m = /PRC=(\d+)/.exec(text);
		check(m && Number(m[1]) === 0,
			`${label}: ping exit status ${m ? m[1] : 'never printed'}, want 0`);
		check(/BRIDGE-OK/.test(text),
			`${label}: the shell never answered after ping: ` +
			JSON.stringify(text.slice(-400)));
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc})`);

		/* Zero ICMP traffic for 127/8 reached the relay -- the counter is
		 * this gate's headline number. */
		const lb = r.loopback || {};
		const seen = loopbackProbes(r.icmp);
		check(Number(r.icmp && r.icmp.loopbackAttempts) === 0,
			`${label}: the relay counted ${r.icmp && r.icmp.loopbackAttempts} ` +
			`ICMP request(s) for 127/8, want 0: ${JSON.stringify(seen)}`);
		check(seen.length === 0,
			`${label}: the relay's probe log has 127/8 entries: ${JSON.stringify(seen)}`);
		check(!(r.relayCalls || []).some((c) => c.op === 'loopbackRejected'),
			`${label}: a 127/8 sendto reached the bridge`);
		check(!(r.relayCalls || []).some((c) => c.op === 'recvfromEmpty'),
			`${label}: recvfrom fell through to the bridge's empty ICMP queue`);

		/* The bridge really owned the descriptor (this is not the no-bridge
		 * path), and the loopback layer reflected only the three probes. */
		check(lb.bridge === true,
			`${label}: the loopback layer did not run on a bridged fd (${JSON.stringify(lb)})`);
		check(lb.active === true,
			`${label}: the loopback layer was not active (${JSON.stringify(lb)})`);
		check(lb.probes === 3,
			`${label}: the host reflected ${lb.probes} probe(s), want 3`);
		check(lb.replies === 3,
			`${label}: the host queued ${lb.replies} reply packet(s), want 3`);
		check(lb.queued === 0,
			`${label}: ${lb.queued} reply packet(s) were never read`);
		check(lb.refused === 0,
			`${label}: ${lb.refused} loopback probe(s) were refused`);
		check((r.relayCalls || []).some((c) => c.op === 'socket' &&
			c.domain === 2 && (c.type & 0xff) === 3),
			`${label}: the bridge never opened the raw ICMP descriptor: ` +
			JSON.stringify((r.relayCalls || []).slice(0, 10)));
		check((r.relayCalls || []).some((c) => c.op === 'close'),
			`${label}: the bridged descriptor was never closed`);
		check((r.socketBridge || {}).enabled === true,
			`${label}: SocketHost was not enabled (${JSON.stringify(r.socketBridge)})`);
		check((r.syscalls || {}).sendto === 3,
			`${label}: the guest made ${(r.syscalls || {}).sendto} sendto(2) call(s), want 3`);
		check((r.syscalls || {}).recvfrom === 3,
			`${label}: the guest made ${(r.syscalls || {}).recvfrom} recvfrom(2) call(s), want 3`);
		check(Number((r.timers || {}).fired || 0) >= 2,
			`${label}: only ${(r.timers || {}).fired} probe timer(s) fired, want >= 2`);
		notes.push(`${label}: reply seqs ${JSON.stringify(lines.map((l) => l.seq))}, ` +
			`relay saw ${r.icmp && r.icmp.loopbackAttempts} ICMP request(s) for 127/8 ` +
			`(want 0), host probes/replies=${lb.probes}/${lb.replies}, ` +
			`sendto=${(r.syscalls || {}).sendto} recvfrom=${(r.syscalls || {}).recvfrom}`);
	}
}

{
	const label = 'busybox ping -c 3 127.0.0.1 (explicit multi-call-binary exec through the store)';
	const r = runCase('explicitBusybox');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		const lines = replyLines(text);
		check(!RECVFROM_ERROR.test(text), `${label}: recvfrom diagnostic present`);
		check(lines.map((l) => l.seq).join(',') === '0,1,2',
			`${label}: seqs ${JSON.stringify(lines.map((l) => l.seq))}, want [0,1,2]`);
		check(/BRIDGE-OK/.test(text), `${label}: shell never answered`);
	}
}

/* ---- the rest of 127/8 is this host too -------------------------------- */
{
	const label = 'ping -c 1 127.0.0.53 with a relay configured (127/8 is local)';
	const r = runCase('loopOther');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		const text = plain(r.out);
		const lines = replyLines(text);
		check(!RECVFROM_ERROR.test(text),
			`${label}: BusyBox printed the recvfrom EAGAIN diagnostic: ` +
			JSON.stringify(text.slice(-400)));
		if (check(lines.length === 1,
			`${label}: ${lines.length} reply line(s), want 1: ` +
			JSON.stringify(text.slice(-400)))) {
			check(lines[0].from === '127.0.0.53',
				`${label}: the reply source is ${lines[0].from}, want the probed 127.0.0.53`);
			check(lines[0].ttl === 64,
				`${label}: the reply does not carry ttl=64: ${JSON.stringify(lines[0])}`);
		}
		check(/\b1 packets received\b/.test(text) && /\b0% packet loss\b/.test(text),
			`${label}: no true 1/1 statistics: ` + JSON.stringify(text.slice(-400)));
		check(!(r.icmp && r.icmp.loopbackAttempts),
			`${label}: the relay was asked to ping 127.0.0.53: ` +
			JSON.stringify(loopbackProbes(r.icmp)));
		const lb = r.loopback || {};
		check(lb.probes === 1 && lb.replies === 1,
			`${label}: host probes/replies ${lb.probes}/${lb.replies}, want 1/1`);
		check(/BRIDGE-OK/.test(text),
			`${label}: the shell never answered after ping`);
		notes.push(`${label}: reply from 127.0.0.53, relay saw ` +
			`${r.icmp && r.icmp.loopbackAttempts} ICMP request(s) for 127/8 (want 0)`);
	}
}

/* ---- control: a non-loopback destination is unchanged ------------------ */
{
	const label = 'ping -c 2 1.2.3.4 with the same relay (relay-backed ping unchanged)';
	const r = runCase('remote');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoTrapNoSpin(r, label);
		const text = plain(r.out);
		const lines = replyLines(text);
		const attempts = (r.icmp && r.icmp.attempts) || [];
		if (check(attempts.length === 2,
			`${label}: the relay measured ${attempts.length} probe(s), want 2: ` +
			JSON.stringify(attempts))) {
			check(attempts.every((a) => a.host === '1.2.3.4'),
				`${label}: wrong probe host: ${JSON.stringify(attempts.map((a) => a.host))}`);
			check(attempts.map((a) => a.seq).join(',') === '0,1',
				`${label}: relay probe seqs ${JSON.stringify(attempts.map((a) => a.seq))}`);
			check(attempts.every((a) => a.type === 8),
				`${label}: not an ICMP echo request: ${JSON.stringify(attempts)}`);
		}
		if (check(lines.length === 2,
			`${label}: ${lines.length} reply line(s), want 2: ` +
			JSON.stringify(text.slice(-400)))) {
			check(lines.every((l) => l.from === ICMP_SRC),
				`${label}: reply source is not the relay's measured ${ICMP_SRC}: ` +
				JSON.stringify(lines.map((l) => l.from)));
		}
		check(/\b2 packets received\b/.test(text) && /\b0% packet loss\b/.test(text),
			`${label}: no true 2/2 statistics: ` + JSON.stringify(text.slice(-400)));
		check(!RECVFROM_ERROR.test(text),
			`${label}: BusyBox printed the recvfrom EAGAIN diagnostic: ` +
			JSON.stringify(text.slice(-400)));
		const lb = r.loopback || {};
		check(lb.probes === 0,
			`${label}: the loopback layer reflected ${lb.probes} non-loopback probe(s)`);
		check(/BRIDGE-OK/.test(text),
			`${label}: the shell never answered after ping`);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc})`);
		notes.push(`${label}: relay saw seq=[${attempts.map((a) => a.seq).join(',')}] ` +
			`to 1.2.3.4, 2 measured replies, 0 loopback probes`);
	}
}

/* -------------------------------------------------------------------------
 * Summary
 * ---------------------------------------------------------------------- */
for (const note of notes) console.log(`[check-ping-container-guest] ${note}`);
if (failures.length) {
	console.error('FAIL: x64-alpine container-guest ping (substituted guest)');
	for (const f of failures) console.error('  - ' + f);
	process.exit(1);
}
console.log('PASS: x64-alpine container-guest ping (substituted guest, seq=0,1,2)');