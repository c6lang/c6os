#!/usr/bin/env node
/*
 * check-ping-node.mjs — Node acceptance for the two live-page symptoms
 * reported on the x64-alpine guest shell (https://c6lang.github.io/c6os/):
 *
 *   1. `ping qq.com` never returned: no prompt, no error, the page looked
 *      frozen and Ctrl-C did nothing;
 *   2. `ping -c 1 qq.com` behaved the same way, i.e. not even a bounded
 *      failure.
 *
 * What actually happened (measured here, see web/x64-alpine/web/adapter.mjs
 * "progress watchdog"): musl's resolver (res_msend.c) sends the DNS query
 * through the relay, the relay really does answer -- and then musl reads the
 * answer with recvmsg(2), which this guest can never do: the wasm-linux ABI
 * entry rejects 46/47 outright and the lifted guest's libc fails it before any
 * linux.syscall import happens (syscall 47 never reaches the adapter at all).
 * So the loop was
 *
 *     poll(socket, 2500) -> POLLIN -> recvmsg() -> -ENOSYS
 *         -> break -> t2 = clock_gettime(MONOTONIC) -> poll(...) -> ...
 *
 * The socket is truthfully readable (the reply sits in the relay's queue), poll
 * keeps answering POLLIN, and CLOCK_MONOTONIC -- the kernel tick, advanced only
 * when the guest asks the kernel to wait -- never moved, so `t2-t0 < timeout`
 * stayed true forever: ~120k polls/s inside the worker thread.  The page stops
 * reacting and the Ctrl-C byte is never read, because the ^C path only runs
 * when the guest touches fd 0 and a socket-only wait set never does.
 *
 * Nothing here is faked to "fix" that.  The guest cannot resolve a hostname in
 * this sandbox (no ICMP raw socket, no readable DNS answer), so the only honest
 * outcomes are a bounded error and a working prompt.  This test proves:
 *
 *   - `ping -c 1 qq.com` finishes in <= 10 s with exit status 0/1/2 and prints
 *     its own diagnostic (never a hang), with a relay that answers DNS, with a
 *     relay that stays silent, and with one whose poll really waits like
 *     net-worker.mjs's waitFor();
 *   - `ping qq.com` (no -c) prints its diagnostic within <= 3 s -- the "PING
 *     ..." header when the name resolves, an honest "bad address" otherwise (a
 *     header cannot be invented) -- and after Ctrl-C a working prompt answers
 *     one more command within 10 s;
 *   - `ping -c 1 127.0.0.1` still runs the real diagnostic path: the PING
 *     header, then BusyBox's own "can't create raw socket" and exit 1, never a
 *     fabricated reply;
 *   - `sleep 100` + Ctrl-C and a plain `echo` still work (controls), and the
 *     shell is never left spinning: the adapter's poll(2) count stays small.
 *
 * The guest runs through the same tty path the page uses: tty-host.mjs SabTty
 * over a real SharedArrayBuffer ring, with a synthetic "page" pushing keys on a
 * wall-clock schedule and draining the OUT ring, so the canonical-mode Ctrl-C
 * handling exercised here is the deployed one.  Every case runs in a child
 * process with a hard timeout, so a regression is a failure instead of a
 * wedged suite.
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

	/* ---- the relay the net worker would be ----------------------------- */
	/*
	 * The shapes are net-bridge.mjs's: socket/bind/connect/send/recv/sendto/
	 * recvfrom/close/getsockopt/poll.  DNS answers are built from the guest's
	 * own query bytes (same ID, same question, an A record 1.2.3.4), so nothing
	 * about the guest's request is invented:
	 *
	 *   'none'     no relay at all (Node has no net worker)
	 *   'answer'   UDP/53 is answered -- exactly what net-worker.mjs's
	 *              answerDns() does -- so the guest is told the truth and simply
	 *              cannot read it (recvmsg(2) is not in this ABI)
	 *   'servfail' rcode 2, as net-worker.mjs answers when every DNS transport
	 *              failed
	 *   'dead'     the socket is accepted and never answered
	 *   'slow'     like 'dead', but poll() waits the requested time first (the
	 *              real net-worker waitFor() path)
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
		constructor(relayMode) {
			this.mode = relayMode;
			this.calls = [];
			this.queues = new Map();
		}
		socket(fd, domain, type, protocol) {
			this.calls.push({ op: 'socket', fd, domain, type, protocol });
			this.queues.set(fd | 0, []);
			return fd;
		}
		bind(fd, host, port) {
			this.calls.push({ op: 'bind', fd, host, port });
			return 0;
		}
		connect(fd, host, port) {
			this.calls.push({ op: 'connect', fd, host, port });
			return -110;                        /* no TCP tunnel in this test */
		}
		shutdown() { return 0; }
		send() { return -110; }
		recv() { return { n: -110 }; }
		sendto(fd, data, host, port) {
			this.calls.push({ op: 'sendto', fd, port });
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
		recvfrom(fd) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) return { n: -11 };
			const first = queue.shift();
			return {
				n: first.bytes.length, bytes: first.bytes,
				host: first.host, port: first.port,
			};
		}
		close(fd) { this.calls.push({ op: 'close', fd }); return 0; }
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
		write(bytes) { const n = super.write(bytes); this.drainOut(); return n; }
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
	 * running (not from the tty echo of the typed line). */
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
				{ at: 4000, text: "echo 'AF''TER-OK'\r" },
			],
		},
		/* Numeric host: no DNS, so the real ICMP path is attempted. */
		pingLoopback: {
			mode: 'answer', marker: /PRC=\d/,
			steps: [{ at: CMD_AT, text: 'ping -c 1 127.0.0.1; echo "PRC=$?"\r' }],
		},
		/* Control: a long sleep plus Ctrl-C must not wedge the shell. */
		sleepCtrlC: {
			mode: 'none', marker: /AFTER-OK|SLEEP=\d/,
			steps: [
				{ at: CMD_AT, text: 'sleep 100; echo "SLEEP=$?"\r' },
				{ at: 1500, text: '\x03' },
				{ at: 3000, text: "echo 'AF''TER-OK'\r" },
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
	const relay = new FakeRelay(spec.mode);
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
	process.stdout.write('@@CASE@@' + JSON.stringify({
		rc, trap,
		out: tty.text(),
		events: tty.events,
		traps: stats.traps,
		syscalls: stats.syscalls,
		relayCalls: relay.calls.slice(0, 200),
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
	return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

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

/* Honest diagnostics BusyBox ping can print in this guest.  A fabricated
 * success ("is alive!", a reply line, 0% packet loss) is a failure. */
const HONEST = /bad address|can't create raw socket|Operation timed out|No route to host|Network is unreachable|permission denied|Permission denied/i;
const DIAGNOSTIC = /bad address|can't create raw socket|PING /i;
const FABRICATED = /bytes from |is alive!|packets received|round-trip min\/avg\/max/i;

function assertNoFakeReply(r, label) {
	const text = (r.out || '').replace(ANSI, '');
	check(!FABRICATED.test(text), `${label}: a reply/statistics line was invented: ` +
		JSON.stringify(text.slice(-400)));
	check(!(r.traps || []).length, `${label}: adapter trap ${JSON.stringify(r.traps)}`);
	const polls = Number((r.syscalls || {}).poll || 0);
	check(polls <= POLL_BUDGET, `${label}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
}

function assertExitStatus(r, text, label) {
	const prc = /PRC=(\d+)/.exec(text);
	if (check(!!prc, `${label}: the shell never printed PRC=$? (command did not return)`)) {
		const code = Number(prc[1]);
		check([0, 1, 2].includes(code), `${label}: exit status ${code}, want 0/1/2`);
	}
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
	assertNoFakeReply(r, label);
	const diag = firstMatch(r, DIAGNOSTIC, CMD_AT);
	if (check(!!diag, `${label}: no diagnostic was printed: ` +
		JSON.stringify((r.out || '').slice(-300)))) {
		check(diag.at - CMD_AT <= 10000,
			`${label}: diagnostic after ${diag.at - CMD_AT} ms (> 10000)`);
	}
	assertExitStatus(r, (r.out || '').replace(ANSI, ''), label);
	check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
}

/* ---- `ping` without -c: diagnostic in 3 s, prompt after Ctrl-C in 10 s -- */
{
	const label = 'ping qq.com (no -c) + Ctrl-C';
	const r = runCase('pingNoCount');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoFakeReply(r, label);
		const diag = firstMatch(r, DIAGNOSTIC, CMD_AT);
		if (check(!!diag, `${label}: no header/error within the case: ` +
			JSON.stringify((r.out || '').slice(-300)))) {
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

/* ---- numeric host: the real ICMP path still reports honestly ----------- */
{
	const label = 'ping -c 1 127.0.0.1';
	const r = runCase('pingLoopback');
	notes.push(`${label}: ${r.timedOut ? 'TIMED OUT' : ('child ' + r.elapsed + 'ms')}`);
	if (check(!r.timedOut && !r.error, `${label}: ${r.error || 'timed out'}`)) {
		assertNoFakeReply(r, label);
		const text = (r.out || '').replace(ANSI, '');
		check(/PING 127\.0\.0\.1/.test(text),
			`${label}: no PING header: ` + JSON.stringify(text.slice(-300)));
		check(!!firstMatch(r, HONEST, CMD_AT),
			`${label}: raw-socket attempt printed no honest error: ` +
			JSON.stringify(text.slice(-300)));
		assertExitStatus(r, text, label);
		check(r.rc === 0, `${label}: shell did not exit cleanly (rc=${r.rc} trap=${r.trap})`);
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
		check(/CONTROL-OK/.test((r.out || '').replace(ANSI, '')),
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
console.log('PASS: x64-alpine ping is bounded and honest (no DNS answer is faked)');