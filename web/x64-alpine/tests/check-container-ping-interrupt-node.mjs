#!/usr/bin/env node
/*
 * check-container-ping-interrupt-node.mjs — `ping qq.com` + `^C` on the
 * PAGE'S DEFAULT ROUTE: the /2 container (image/image-uya.c6img.gz), whose
 * guest is a *direct* x64lang module.
 *
 * THE BUG THIS PINS
 *   On the deployed page `ping qq.com` printed its header and one reply, then
 *   never printed a second probe, and `^C` could not end it: the terminal
 *   looked dead.
 *
 *   Root cause, settled by the diagnostic session and re-measured here: the
 *   container's guest imports only `linux.syscall` plus
 *   `env.__x64_bad_addr`/`env.__x64_trap`.  It does NOT import
 *   `env.__x64_host_signal_take`, so nothing in the guest ever consumes a
 *   queued signal: `rt_sigaction`/`rt_sigprocmask` are successful no-ops and
 *   `wasm_proc_sig_*` only maintains a state table (`stats().signal.takes`
 *   stayed 0 forever).
 *
 *     - ITIMER_REAL expiry queued a pending SIGALRM no handler could
 *       receive, so the runtime answered -EINTR at the blocking `recvfrom` on
 *       *every* pass and BusyBox ping's `if (errno == EINTR) continue` became
 *       a pure spin: the SIGALRM handler never re-armed, so probe #2 was
 *       never sent (one reply, ever);
 *     - `^C` was recognised (hostTakes grew, a bit was queued) but never
 *       delivered, so it could not end the process either -- and because the
 *       spin never yielded, `_beat()` never ran and the page's watchdog had
 *       nothing to escalate.
 *
 * WHAT THIS GATE IS
 *   The page's route, its two threads and the real bytes: the guest runs in a
 *   Worker (`container-session-thread.mjs`: real `createRuntime()`, the real
 *   container guest, real `ImageFs`, real `SabTty` ring, and the adapter's
 *   real console pty) while the main thread plays the page: it types into the
 *   SAB input ring and drains the output ring, exactly as `page.js` does.
 *   DNS and ICMP come from a *fake zone* (`container-session-thread.mjs`), so
 *   no network is needed and no reply is invented.
 *
 * CASES
 *   1 pingContinuous  `ping qq.com`, then `^C` ~2.8 s later ->
 *                     the prompt is back in <= 300 ms, `$?` is 130, the same
 *                     shell answers the next command, `stats().signal.takes`
 *                     >= 1, and `stats().timers.interrupted` stays bounded
 *                     (< 20): a pending bit nobody consumes may not pin the
 *                     wait forever.
 *   2 idlePrompt      `^C` at an IDLE prompt, then `kill -INT 1` -> the shell
 *                     survives both (pid 1 is guarded: a bit queued for the
 *                     session shell is taken and discarded, never a session
 *                     kill), the next command runs, and the bit was really
 *                     consumed (`adoptedDropped` >= 1, `takes` >= 1).
 *                     `kill -INT 1` is the deterministic half: it queues the
 *                     bit inside the kernel, so the guard is exercised even
 *                     though a typed ^C at this prompt is consumed by the
 *                     console pair's own line discipline first.
 *   3 pingNoCtrlC     `ping qq.com`, 8 s, no `^C` -> the live counter samples
 *                     (taken at the same host poll points the guest blocks
 *                     on) show NO EINTR storm: `timers.interrupted` < 20,
 *                     `recvfrom` calls bounded, the waits really blocked
 *                     (`poll` > 0).  `signalCapability().handlerDelivery` is
 *                     asserted FALSE here, which is what marks "probe >= 2
 *                     needs the second stage (a recompiled guest that
 *                     imports the signal engine)" as out of this ticket's
 *                     scope instead of silently expected.
 *
 * Run: node web/x64-alpine/tests/check-container-ping-interrupt-node.mjs
 *      VERBOSE=1 ... prints every transcript.
 * Success ends with: PASS: x64-alpine /2 container ping ^C (N cases).
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const SELF = fileURLToPath(import.meta.url);
const THREAD = path.join(HERE, 'container-session-thread.mjs');

/* The page's numbers (page.js INTERRUPT_GRACE_MS is 1000; a prompt round trip
 * on this route is tens of ms, so 300 ms is a real budget without being a
 * hair-trigger).  This is the ticket's bar, not an invented one. */
const PROMPT_BUDGET_MS = 300;
/* The no-`^C` window (the ticket's 8 s) and the "no storm" bound: one
 * interrupted wait per probe interval is ~8 in 8 s, so 20 leaves room for a
 * slow box while still failing a spin (HEAD measured hundreds). */
const QUIET_WINDOW_MS = 8000;
const INTERRUPT_BOUND = 20;
const RECVFROM_BOUND = 60;
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 90000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const TAG = '[check-container-ping-interrupt] ';

/* `at` is ms after the session's first prompt; `ctrl: true` types a bare ^C
 * and records when.  `afterCtrlMs` is ms after that ^C, so the follow-up
 * commands are ordered by the user's own timeline, not by a prompt the bug
 * might never return. */
const CASES = {
	pingContinuous: {
		icmp: 'ok',
		steps: [
			{ at: 200, text: 'ping qq.com\r' },
			{ at: 3000, ctrl: true, text: '\x03' },
			{ afterCtrlMs: 400, text: 'echo "PRC=$?"\r' },
			{ afterCtrlMs: 1400, text: 'exit\r' },
		],
	},
	idlePrompt: {
		icmp: 'ok',
		steps: [
			{ at: 1200, ctrl: true, text: '\x03' },
			{ afterCtrlMs: 800, text: 'echo "ALIVE=$?"\r' },
			{ afterCtrlMs: 1400, text: 'kill -INT 1\r' },
			{ afterCtrlMs: 2200, text: 'echo "ALIVE2=$?"\r' },
			{ afterCtrlMs: 3000, text: 'exit\r' },
		],
	},
	pingNoCtrlC: {
		icmp: 'ok',
		ticks: true,
		windowMs: QUIET_WINDOW_MS,
		steps: [{ at: 200, text: 'ping qq.com\r' }],
	},
};

/* ==========================================================================
 * Case process: the page (main thread) + the guest (Worker), the page's own
 * two threads.  One case per process so a hang is a timeout, not a wedge.
 * ======================================================================= */
async function runCase(name) {
	const spec = CASES[name];
	const ttyLayout = await import(
		pathToFileURL(path.join(PAGE, 'web', 'tty-layout.mjs')).href);
	const ttyHost = await import(
		pathToFileURL(path.join(PAGE, 'web', 'tty-host.mjs')).href);
	const I = ttyLayout.TTY_INDEX;

	const sab = new SharedArrayBuffer(ttyLayout.TTY_LAYOUT.sabBytes);
	const views = ttyLayout.attachTtyViews(sab);
	const guest = new Worker(pathToFileURL(THREAD), {
		workerData: { sab, icmp: spec.icmp || 'ok', ticks: spec.ticks === true },
	});
	const rec = {
		case: name,
		text: '',
		promptAt: 0,
		ctrlAt: 0,
		promptMs: null,
		ticks: [],
		exit: null,
		bootError: null,
		elapsedMs: 0,
	};
	const startedAt = Date.now();
	const decoder = new TextDecoder();
	const steps = spec.steps.map((s) => ({ ...s, done: false }));
	const deadline = startedAt + CASE_TIMEOUT_MS - 10000;

	const drain = () => {
		const head = Atomics.load(views.ctrl, I.OUT_HEAD);
		const tail = Atomics.load(views.ctrl, I.OUT_TAIL);
		if (head === tail) return;
		const cap = ttyLayout.TTY_LAYOUT.outputCap;
		const len = Math.min(head - tail, cap);
		const start = tail & ttyLayout.TTY_LAYOUT.outputMask;
		const bytes = Buffer.alloc(len);
		const first = Math.min(len, cap - start);
		bytes.set(views.output.subarray(start, start + first), 0);
		if (len > first) bytes.set(views.output.subarray(0, len - first), first);
		Atomics.store(views.ctrl, I.OUT_TAIL, tail + len);
		Atomics.notify(views.ctrl, I.OUT_TAIL);
		rec.text += decoder.decode(bytes, { stream: true });
	};
	const plain = () => rec.text.replace(ANSI, '');
	/* BusyBox ash on this container prints `/ # `.  A fresh prompt is exactly
	 * the tail of the transcript (the pty's ONLCR has already run). */
	const atPrompt = () => /\/ # $/.test(plain().slice(-5));
	const type = (text) => ttyHost.sabPushInput(views.ctrl, views.input, text);

	guest.on('message', (message) => {
		if (!message || typeof message !== 'object') return;
		if (message.ch === 'boot-error') rec.bootError = message.error;
		else if (message.ch === 'tick') rec.ticks.push(message.tick);
		else if (message.ch === 'exit') rec.exit = message;
	});
	guest.on('error', (err) => {
		rec.bootError = String((err && err.stack) || err);
	});

	const finished = () => {
		if (rec.bootError) return true;
		if (rec.exit) return true;
		if (spec.windowMs && rec.promptAt &&
			Date.now() - rec.promptAt >= spec.windowMs) return true;
		return Date.now() >= deadline;
	};
	const stepDue = (step, now) => (typeof step.afterCtrlMs === 'number'
		? rec.ctrlAt > 0 && now - rec.ctrlAt >= step.afterCtrlMs
		: rec.promptAt > 0 && now - rec.promptAt >= step.at);

	await new Promise((resolve) => {
		const tick = setInterval(() => {
			const now = Date.now();
			drain();
			/* The first prompt is the session's baseline: every step is
			 * measured from it, never from process start (a cold container
			 * boot is seconds long and would otherwise eat the delays). */
			if (!rec.promptAt && atPrompt()) rec.promptAt = now;
			if (rec.ctrlAt && rec.promptMs === null && atPrompt()) {
				rec.promptMs = now - rec.ctrlAt;
			}
			if (!rec.promptAt) {
				if (finished()) { clearInterval(tick); resolve(); }
				return;
			}
			for (const step of steps) {
				if (step.done || !stepDue(step, now)) continue;
				step.done = true;
				if (step.ctrl) rec.ctrlAt = now;
				if (step.text) type(step.text);
			}
			if (finished()) { clearInterval(tick); resolve(); }
		}, 20);
	});
	await guest.terminate().catch(() => {});
	rec.text = plain();
	rec.elapsedMs = Date.now() - startedAt;
	return rec;
}

if (process.argv[2] === '--case') {
	const rec = await runCase(process.argv[3]);
	process.stdout.write('CASE ' + JSON.stringify(rec) + '\n');
	process.exit(0);
}

/* ==========================================================================
 * Parent: one child process per case, hard timeout, assertions.
 * ======================================================================= */
let failures = 0;
const check = (ok, message) => {
	if (!ok) { failures += 1; console.error('FAIL: ' + message); }
	return ok;
};
const brief = (s) => JSON.stringify(String(s || '').slice(-400));
const results = [];

function runCaseInChild(name) {
	const r = spawnSync(process.execPath, [SELF, '--case', name], {
		encoding: 'utf8',
		timeout: CASE_TIMEOUT_MS,
		env: process.env,
		maxBuffer: 32 * 1024 * 1024,
	});
	const lines = String(r.stdout || '').split('\n');
	const line = lines.reverse().find((l) => l.startsWith('CASE '));
	let rec = null;
	try { rec = line ? JSON.parse(line.slice(5)) : null; } catch { rec = null; }
	results.push({ name, rec });
	return {
		rec,
		stderr: String(r.stderr || ''),
		timedOut: r.signal === 'SIGTERM' ||
			(r.error && r.error.code === 'ETIMEDOUT'),
	};
}

/* 1. The user's exact flow: `ping qq.com` + `^C`. */
{
	const before = failures;
	const { rec, stderr, timedOut } = runCaseInChild('pingContinuous');
	const label = 'ping qq.com + Ctrl-C';
	if (check(!timedOut && !!rec,
		`${label}: the case did not report (${timedOut
			? 'timed out -- a ^C that cannot end ping looks exactly like this'
			: brief(stderr)})`)) {
		if (process.env.VERBOSE) console.error(rec.text);
		const st = (rec.exit && rec.exit.stats) || {};
		const sig = st.signal || {};
		const timers = st.timers || {};
		check(rec.exit !== null,
			`${label}: the session never ended (no exit): ${brief(rec.text)}`);
		check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
			`${label}: the prompt came back in ${rec.promptMs} ms ` +
			`(> ${PROMPT_BUDGET_MS}): ${brief(rec.text)}`);
		check(/^PRC=130$/m.test(rec.text),
			`${label}: the shell printed $? != 130 (a SIGINT-terminated child): ` +
			brief(rec.text));
		check((sig.takes | 0) > 0,
			`${label}: stats().signal.takes = ${sig.takes}, want > 0 ` +
			'(the queued bit was never taken)');
		check((timers.interrupted | 0) < INTERRUPT_BOUND,
			`${label}: ${timers.interrupted} blocking waits returned -EINTR ` +
			`(bound ${INTERRUPT_BOUND}): an unconsumed pending bit pinned them`);
		check(sig.handlerDelivery === false && sig.runtimeImports === false,
			`${label}: the container guest reported a handler delivery point ` +
			`(${JSON.stringify(sig)}); this image links none`);
		check(!!(rec.exit && rec.exit.zone) && rec.exit.zone.probes >= 1,
			`${label}: the fake zone saw ${rec.exit && rec.exit.zone &&
				rec.exit.zone.probes} ICMP probe(s), want >= 1`);
		if (failures === before) console.log(TAG + `${label}: prompt back in ` +
			`${rec.promptMs} ms, $?=130, takes=${sig.takes}, ` +
			`timers.interrupted=${timers.interrupted}, probes=` +
			`${rec.exit && rec.exit.zone && rec.exit.zone.probes} ` +
			'(probe>=2 needs the recompiled guest: handlerDelivery=false)');
	}
}

/* 2. A `^C` (and a bit queued straight for pid 1) with nothing running: the
 *    session must survive -- the pid 1 guard. */
{
	const before = failures;
	const { rec, stderr, timedOut } = runCaseInChild('idlePrompt');
	const label = 'Ctrl-C at an idle prompt';
	if (check(!timedOut && !!rec,
		`${label}: the case did not report (${timedOut ? 'timed out'
			: brief(stderr)})`)) {
		if (process.env.VERBOSE) console.error(rec.text);
		const st = (rec.exit && rec.exit.stats) || {};
		const sig = st.signal || {};
		check(/^ALIVE=\d+$/m.test(rec.text),
			`${label}: the shell did not answer the next command after ^C: ` +
			brief(rec.text));
		check(/^ALIVE2=0$/m.test(rec.text),
			`${label}: the shell did not answer after \`kill -INT 1\` ` +
			`(ALIVE2 != 0): ${brief(rec.text)}`);
		check(rec.exit !== null && rec.exit.rc === 0,
			`${label}: the session did not end with \`exit\` (rc=` +
			`${rec.exit && rec.exit.rc}): ${brief(rec.text)}`);
		check((sig.takes | 0) >= 1 && (sig.adoptedDropped | 0) >= 1,
			`${label}: the bit queued for pid 1 was not taken and dropped ` +
			`(takes=${sig.takes}, adoptedDropped=${sig.adoptedDropped}): ` +
			JSON.stringify(sig));
		check(((st.traps) || []).length === 0,
			`${label}: the adapter recorded a trap: ${JSON.stringify(st.traps)}`);
		if (failures === before) console.log(TAG + `${label}: the prompt ` +
			`survived ^C and \`kill -INT 1\` (takes=${sig.takes}, ` +
			`adoptedDropped=${sig.adoptedDropped}), both follow-up commands ` +
			'ran, `exit` gave rc 0');
	}
}

/* 3. No `^C` at all: the honest "no delivery point" shape. */
{
	const before = failures;
	const { rec, stderr, timedOut } = runCaseInChild('pingNoCtrlC');
	const label = 'ping qq.com (8 s, no Ctrl-C)';
	if (check(!timedOut && !!rec,
		`${label}: the case did not report (${timedOut ? 'timed out'
			: brief(stderr)})`)) {
		const last = rec.ticks.length ? rec.ticks[rec.ticks.length - 1] : null;
		if (check(!!last && last.at >= QUIET_WINDOW_MS - 2000,
			`${label}: no live counter sample reached ${QUIET_WINDOW_MS} ms ` +
			`(last=${last && last.at} ms, ${rec.ticks.length} samples)`)) {
			check(last.interrupted < INTERRUPT_BOUND,
				`${label}: ${last.interrupted} blocking waits returned -EINTR ` +
				`inside ${last.at} ms (bound ${INTERRUPT_BOUND}): that is the ` +
				'EINTR storm this fix removes');
			check(last.recvfrom < RECVFROM_BOUND,
				`${label}: ${last.recvfrom} recvfrom(2) calls in ${last.at} ms ` +
				`(bound ${RECVFROM_BOUND}): the guest is spinning`);
			check(last.poll > 0,
				`${label}: the guest never reached a blocking poll ` +
				`(poll=${last.poll})`);
			check(last.handlerDelivery === false,
				`${label}: handlerDelivery=${last.handlerDelivery}; the ` +
				'container guest links no signal engine');
			check(last.probes === 1,
				`${label}: ${last.probes} ICMP probe(s) in the window, want ` +
				'exactly 1 -- probe >= 2 needs the second stage (a recompiled ' +
				'guest that imports env.__x64_host_signal_take), which this ' +
				'ticket does not do');
			check(!rec.exit, `${label}: the guest exited on its own`);
			if (failures === before) console.log(TAG + `${label}: ` +
				`interrupted=${last.interrupted}, recvfrom=${last.recvfrom}, ` +
				`poll=${last.poll}, probes=${last.probes}, ` +
				`handlerDelivery=${last.handlerDelivery} -- no EINTR storm, and ` +
				'probe >= 2 is the documented second stage');
		}
	}
}

if (failures) {
	console.error(`FAIL: x64-alpine /2 container ping ^C ` +
		`(${failures} assertion(s) failed).`);
	process.exit(1);
}
console.log(`PASS: x64-alpine /2 container ping ^C (${results.length} cases).`);
process.exit(0);