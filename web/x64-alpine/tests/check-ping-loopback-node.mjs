#!/usr/bin/env node
/*
 * check-ping-loopback-node.mjs — Node acceptance for `ping -c 3 127.0.0.1` on
 * the deployed x64-alpine page, with **no network bridge at all**.
 *
 * The wasm kernel this page runs links no IPv4/ICMP stack: `WASM_SRCS` in the
 * Makefile compiles kernel/tick.c6 + port/wasm/* + abi/wasm-linux/* only, and
 * kernel/net/*.c6 is gated behind C6OS_NET=1 for the native x86 image.  Every
 * socket syscall in abi/wasm-linux/wasm_syscall.c6 therefore ends in a
 * c6_wasm_socket_* host import, so the adapter's host side *is* the socket
 * layer for this port.  Consequently `ping 127.0.0.1` — a probe that never
 * leaves the host — used to die at
 *
 *     socket(AF_INET, SOCK_RAW, IPPROTO_ICMP) = -ENOSYS
 *     ping: can't create raw socket: Function not implemented
 *
 * whenever the page had no relay (GitHub Pages offline, relay down, or the
 * Worker's nested net worker never ready), and a raw socket handed out without
 * a reply source can only make BusyBox's blocking recvfrom loop print
 * `ping: recvfrom: Resource temporarily unavailable` — BusyBox 1.38's
 * ping4() treats every errno but EINTR as an error line
 * (networking/ping.c) — instead of waiting for the next probe's reply.
 *
 * This gate pins the loopback contract that replaced that (LocalIcmpHost in
 * web/x64-alpine/web/adapter.mjs):
 *
 *   - `ping -c 3 127.0.0.1` really sends three ICMP echo requests and gets
 *     three echo replies: reply lines with seq=0,1,2, `ttl=64`,
 *     `3 packets transmitted, 3 packets received, 0% packet loss`, exit 0;
 *   - there is not one `recvfrom:` line anywhere in the transcript;
 *   - every reply line is backed by a probe the host really reflected
 *     (`stats().loopback.probes === replies === 3`, and the guest's own
 *     sendto/recvfrom counts are 3/3), so a canned transcript cannot pass;
 *   - a probe outside 127/8 is *not* answered: it gets -ENETUNREACH, no reply
 *     line, and the host's `refused` counter records it.  Without that control
 *     a "loopback" that invents a reply for any address would pass the first
 *     case.
 *
 * The shell is the real committed guest (web/x64-alpine/build/busybox-sh-uya.wasm)
 * on the real committed kernel (web/x64-alpine/c6os/build/wasm-load/c6os.wasm),
 * driven through the deployed tty path (tty-host.mjs SabTty over a real
 * SharedArrayBuffer ring) by the real adapter.  `net: null` is the whole point:
 * no relay, no FakeRelay, no socket host behind the raw descriptor.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-ping-loopback-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-ping-loopback-node.mjs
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
 * on.  The success case needs ping's own 1 s probe interval twice. */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 30000);
/* The same anti-spin ceiling check-ping-node.mjs uses: a wedged build made
 * millions of poll(2) calls, a healthy guest a few hundred. */
const POLL_BUDGET = Number(process.env.POLL_BUDGET || 20000);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/* BusyBox's reply line, e.g.
 *   64 bytes from 127.0.0.1: seq=0 ttl=64 time=0.00 ms
 * Captured per seq so the gate can compare against the probes actually sent. */
const REPLY_LINE =
	/([1-9][0-9]*) bytes from 127\.0\.0\.1\b[^\n]*\bseq=(\d+)\b[^\n]*\bttl=(\d+)\b[^\n]*\btime=([0-9.]+)/g;
/* BusyBox's phrasing for the reported symptom (networking/ping.c's
 * bb_simple_perror_msg("recvfrom")).  Deliberately not /g: .test() is used. */
const RECVFROM_ERROR = /ping: recvfrom: Resource temporarily unavailable/;
const STATS_BLOCK = /--- 127\.0\.0\.1 ping statistics ---/;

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

	/* ---- the page ------------------------------------------------------ */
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
		/* Pushing keys while the guest is inside a syscall is what the page
		 * does from another thread; pumping on write() keeps that true here. */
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

	/* The follow-up print proves the ash prompt came back after ping. */
	const ALIVE = "echo 'LOOP''-OK'\r";
	const PRC = '; echo "PRC=$?"\r';

	const cases = {
		/* `-c 3` on the literal loopback address: BusyBox sends probe 1 inline
		 * and arms ITIMER_REAL (setitimer 38) so probes 2..3 come out of its
		 * SIGALRM handler; each probe must be reflected by the host exactly
		 * once and each reply must be consumed. */
		loopThree: {
			marker: /LOOP-OK/,
			steps: [
				{ at: 300, text: 'ping -c 3 127.0.0.1' + PRC },
				{ at: 4000, text: ALIVE },
			],
		},
		/* Control: 192.0.2.1 is TEST-NET-1.  With no bridge this host has no
		 * route to it, so the probe must be refused, never answered. */
		noRoute: {
			marker: /LOOP-OK/,
			steps: [
				{ at: 300, text: 'ping -c 1 192.0.2.1' + PRC },
				{ at: 3000, text: ALIVE },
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
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		/* The whole point: no relay, no net bridge, no socket host. */
		net: null,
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
		loopback: stats.loopback,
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
		out.push({ nbytes: Number(m[1]), seq: Number(m[2]), ttl: Number(m[3]), time: m[4] });
	}
	return out;
}

function assertNoTrapNoSpin(r, label) {
	check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
	check(!r.trap, `${label}: guest trap ${r.trap}`);
	const polls = Number((r.syscalls || {}).poll || 0);
	check(polls <= POLL_BUDGET,
		`${label}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
}

/* ---- `ping -c 3 127.0.0.1`: three real probes, three real replies ------ */
{
	const label = 'ping -c 3 127.0.0.1 with no relay (loopback answered by the host)';
	const r = runCase('loopThree');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoTrapNoSpin(r, label);
		const text = plain(r.out);
		const lines = replyLines(text);

		/* The bug's exact shape: a perror per pass instead of waiting for the
		 * next probe's reply. */
		check(!RECVFROM_ERROR.test(text),
			`${label}: BusyBox printed the recvfrom EAGAIN diagnostic: ` +
			JSON.stringify(text.slice(-500)));

		/* Three replies, in probe order, from the probed address. */
		if (check(lines.length === 3,
			`${label}: ${lines.length} reply line(s), want 3: ` +
			JSON.stringify(text.slice(-500)))) {
			check(lines.map((l) => l.seq).join(',') === '0,1,2',
				`${label}: reply seqs ${JSON.stringify(lines.map((l) => l.seq))}, want [0,1,2]`);
			check(lines.every((l) => l.ttl === 64),
				`${label}: not every reply carries the loopback ttl=64: ` +
				JSON.stringify(lines));
			check(lines.every((l) => l.nbytes === 64),
				`${label}: reply sizes ${JSON.stringify(lines.map((l) => l.nbytes))}, ` +
				'want 64 (56 data bytes + 8 ICMP header)');
		}

		/* The statistics must be true, not decorative. */
		check(STATS_BLOCK.test(text),
			`${label}: no statistics block: ` + JSON.stringify(text.slice(-500)));
		check(/\b3 packets transmitted\b/.test(text),
			`${label}: no "3 packets transmitted": ` + JSON.stringify(text.slice(-500)));
		check(/\b3 packets received\b/.test(text),
			`${label}: no "3 packets received": ` + JSON.stringify(text.slice(-500)));
		check(/\b0% packet loss\b/.test(text),
			`${label}: no "0% packet loss": ` + JSON.stringify(text.slice(-500)));
		check(!/can't create raw socket|Function not implemented/i.test(text),
			`${label}: the raw socket was refused: ` + JSON.stringify(text.slice(-500)));
		const m = /PRC=(\d+)/.exec(text);
		check(m && Number(m[1]) === 0,
			`${label}: ping exit status ${m ? m[1] : 'never printed'}, want 0`);

		/* The prompt is back: the follow-up echo really ran. */
		check(/LOOP-OK/.test(text),
			`${label}: the shell never answered after ping: ` +
			JSON.stringify(text.slice(-400)));

		/* Provenance: every reply line is backed by a probe this host really
		 * reflected, and the guest really made three sendto/recvfrom pairs. */
		const lb = r.loopback || {};
		check(lb.active === true,
			`${label}: the loopback layer was not active (${JSON.stringify(lb)}): ` +
			'a no-relay page must answer 127/8 locally');
		check(lb.probes === 3,
			`${label}: the host reflected ${lb.probes} probe(s), want 3`);
		check(lb.replies === 3,
			`${label}: the host queued ${lb.replies} reply packet(s), want 3`);
		check(lb.queued === 0,
			`${label}: ${lb.queued} reply packet(s) were never read`);
		check((r.syscalls || {}).sendto === 3,
			`${label}: the guest made ${(r.syscalls || {}).sendto} sendto(2) call(s), want 3`);
		check((r.syscalls || {}).recvfrom === 3,
			`${label}: the guest made ${(r.syscalls || {}).recvfrom} recvfrom(2) call(s), want 3`);
		/* Probes 2..3 come from the SIGALRM timer, never from a busy loop. */
		const timers = r.timers || {};
		check(timers.fired >= 2,
			`${label}: only ${timers.fired} probe timer(s) fired, want >= 2`);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc})`);
		notes.push(`${label}: reply seqs ${JSON.stringify(lines.map((l) => l.seq))}, ` +
			`host probes/replies=${lb.probes}/${lb.replies}, ` +
			`sendto=${(r.syscalls || {}).sendto} recvfrom=${(r.syscalls || {}).recvfrom}, ` +
			`timer expiries=${timers.fired}`);
	}
}

/* ---- Control: a probe this host cannot reach is refused, not answered -- */
{
	const label = 'ping -c 1 192.0.2.1 with no relay (no route: refused, never answered)';
	const r = runCase('noRoute');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoTrapNoSpin(r, label);
		const text = plain(r.out);
		/* Nothing may be invented for an address this host cannot reach. */
		check(replyLines(text).length === 0,
			`${label}: a reply was fabricated: ` + JSON.stringify(text.slice(-400)));
		check(!/\b[1-9][0-9]* packets received\b/.test(text),
			`${label}: a positive "packets received" count was invented: ` +
			JSON.stringify(text.slice(-400)));
		const lb = r.loopback || {};
		check(lb.probes === 0,
			`${label}: the host reflected ${lb.probes} probe(s) for a non-loopback ` +
			`address, want 0`);
		check(lb.refused === 1,
			`${label}: the host refused ${lb.refused} probe(s), want 1 (-ENETUNREACH)`);
		/* BusyBox's own words for a failed xsendto(): "sendto: <errno>". */
		check(/sendto: Network unreachable|write error/i.test(text),
			`${label}: BusyBox never reported the refused send: ` +
			JSON.stringify(text.slice(-400)));
		check(/LOOP-OK/.test(text),
			`${label}: the shell did not survive the refused probe: ` +
			JSON.stringify(text.slice(-400)));
		notes.push(`${label}: no reply line, host refused=${lb.refused}, ` +
			'prompt alive');
	}
}

/* -------------------------------------------------------------------------
 * Summary
 * ---------------------------------------------------------------------- */
for (const note of notes) console.log(`[check-ping-loopback] ${note}`);
if (failures.length) {
	console.error('FAIL: x64-alpine loopback ping');
	for (const f of failures) console.error('  - ' + f);
	process.exit(1);
}
console.log('PASS: x64-alpine loopback ping (no relay): `ping -c 3 127.0.0.1` ' +
	'sends three probes, prints three replies and a true statistics block with ' +
	'no recvfrom diagnostic, every reply is backed by a probe this host really ' +
	'reflected, and a probe outside 127/8 is refused instead of answered');