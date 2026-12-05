#!/usr/bin/env node
/*
 * check-signal-node.mjs — Node acceptance for the x64 guest signal adapter
 * (docs/x64lang-signal-engine-design.md, layers 2+3).
 *
 * What the page promises here:
 *   - a canonical-mode Ctrl-C (ISIG set) is not swallowed: it clears the
 *     edited line, echoes ^C, and asks the adapter for SIGINT;
 *   - the adapter turns that into a real kernel signal
 *     (`wasm_proc_sig_group_send` to the foreground pgrp, else
 *     `wasm_proc_sig_send` to the child slot);
 *   - a raw-mode ^C (ISIG clear, what the agent TUI sets) is forwarded to the
 *     guest byte for byte and raises no signal;
 *   - a child that runs synchronously inside the parent's wait4() is
 *     interruptible from the SAB ring: the adapter peeks the ring at the
 *     child's syscall boundary and consumes only the ^C;
 *   - no kernel export / no runtime import degrades to the old behaviour: no
 *     invented signal, no process killed by hand, the page stays usable.
 *
 * The page's two threads are modelled honestly: the guest runs in a Node
 * worker thread (adapter + SabTty, exactly what web/worker.js loads) while the
 * main thread is the "page" (xterm onData -> SAB IN ring, OUT ring drained).
 * A single-threaded harness cannot do this: while the worker is inside wasm the
 * main thread is the only one that can push the ^C byte, which is the whole
 * point of the exercise.  Every guest case has a hard timeout, so a wedged
 * guest is reported, never waited on.
 *
 * Delivery is reported, not faked.  The adapter queues SIGINT as soon as the
 * kernel exports it, but the guest can only *act* on it (handler / -EINTR /
 * SIG_DFL terminate) once the x64 runtime imports `env.__x64_host_signal_take`
 * and calls it at its return points (external tree, staged per guest build).
 * Until then this test prints BLOCKED for the "returns to the prompt" half and
 * still verifies the queued-signal half; when the rebuilt guest is staged the
 * same file asserts the full acceptance instead.  Same for a staged kernel
 * without the exports: the no-op path is verified and marked BLOCKED.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-signal-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm C6OS=/path/to/c6os.wasm \
 *     node web/x64-alpine/tests/check-signal-node.mjs
 *
 * Success ends with:
 *   PASS: x64-alpine signal adapter (queued signals + honest no-op)
 * plus zero or more `BLOCKED:` lines naming the missing half.
 */
import fs from 'node:fs';
import path from 'node:path';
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

/* Per-case hard timeout.  A healthy case finishes in ~1-7 s. */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 25000);
/* Anti-spin guard, same number check-ping-node uses. */
const POLL_BUDGET = Number(process.env.POLL_BUDGET || 20000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SIGINT_BIT = 2;      /* 1 << (SIGINT - 1) */

/* ==========================================================================
 * Worker mode: the real worker thread (what web/worker.js runs).
 * ======================================================================= */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { attachTtyViews, TTY_INDEX: I } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const t0 = Date.now();
	const sab = workerData.sab;
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const post = (m) => { try { parentPort.postMessage(m); } catch { /* page gone */ } };
	const snapshot = () => ({
		c6WriteCalls: Atomics.load(ctrl, I.C6_WRITE_CALLS),
		c6WriteBytes: Atomics.load(ctrl, I.C6_WRITE_BYTES),
		ttyEchoBytes: Atomics.load(ctrl, I.TTY_ECHO_BYTES),
		guestInBytes: Atomics.load(ctrl, I.GUEST_IN_BYTES),
		readCalls: Atomics.load(ctrl, I.READ_CALLS),
		waitCalls: Atomics.load(ctrl, I.WAIT_CALLS),
	});

	/* The relay the browser net worker would provide.  `answer` replies to DNS
	 * with an A record built from the guest's own query (nothing invented),
	 * and `slow` makes a poll really wait, so `ping qq.com` stays alive long
	 * enough for the ^C to land while the child is inside wasm. */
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
		rr.set([1, 2, 3, 4], 12);
		return Buffer.concat([out, question, rr]);
	}
	class FakeRelay {
		constructor(mode) { this.mode = mode; this.queues = new Map(); this.calls = []; }
		socket(fd) { this.queues.set(fd | 0, []); return fd; }
		bind() { return 0; }
		connect() { return -110; }
		shutdown() { return 0; }
		send() { return -110; }
		recv() { return { n: -110 }; }
		sendto(fd, data) {
			if (this.mode === 'answer') {
				const q = data instanceof Uint8Array ? data : new Uint8Array(0);
				this.queues.get(fd | 0).push({
					bytes: Uint8Array.from(dnsReply(q)), host: '127.0.0.1', port: 53,
				});
				return q.length;
			}
			return -110;
		}
		recvfrom(fd) {
			const queue = this.queues.get(fd | 0) || [];
			if (!queue.length) return { n: -11 };
			const first = queue.shift();
			return { n: first.bytes.length, bytes: first.bytes, host: first.host, port: first.port };
		}
		close() { return 0; }
		getsockopt() { return -92; }
		getsockname() { return null; }
		getpeername() { return null; }
		poll(fd, events, timeoutMs) {
			this.calls.push({ fd, timeoutMs });
			const queue = this.queues.get(fd | 0) || [];
			if (queue.length) return 0x1;
			if (this.mode === 'slow' && timeoutMs > 0) {
				const until = Date.now() + Math.min(timeoutMs, 400);
				while (Date.now() < until) { /* real wait, like the relay */ }
			}
			return 0;
		}
	}

	const tty = new SabTty(sab, { log: () => {} });
	let rt = null;
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			tty,
			fs: new ImageFs(manifest, blob),
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			net: workerData.relay && workerData.relay !== 'none'
				? new FakeRelay(workerData.relay) : null,
			log: () => {},
		});
	} catch (err) {
		post({ type: 'boot-error', error: String((err && err.stack) || err), at: Date.now() - t0 });
		parentPort.close();
	}
	if (rt) {
		const guestImports = WebAssembly.Module.imports(rt.guestModule)
			.map((imp) => imp.module + '.' + imp.name);
		const kernel = rt.signalCapability();
		/* The adapter installed tty.onSignal in its constructor; wrap it so the
		 * page gets immediate, timestamped evidence of every attempt. */
		const inner = tty.onSignal;
		tty.onSignal = (sig) => {
			const result = typeof inner === 'function' ? inner(sig) : null;
			post({
				type: 'signal', sig, result, at: Date.now() - t0, sab: snapshot(),
			});
			return result;
		};
		post({
			type: 'boot',
			kernel,
			guestImports,
			runtimeSignals: guestImports.includes('env.__x64_host_signal_take'),
			at: Date.now() - t0,
		});
		let rc = null;
		let error = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			error = String((err && err.message) || err);
		}
		const rows = [...rt.processes.values()].map((p) => {
			let pending = null;
			let blocked = null;
			try {
				const fn = rt.kernel.exports.wasm_proc_sig_pending;
				if (typeof fn === 'function') pending = Number(BigInt.asUintN(64, BigInt(fn(p.kernelSlot))));
			} catch { /* older kernel */ }
			try {
				const fn = rt.kernel.exports.wasm_proc_sig_blocked;
				if (typeof fn === 'function') blocked = Number(BigInt.asUintN(64, BigInt(fn(p.kernelSlot))));
			} catch { /* older kernel */ }
			return {
				pid: p.pid, ppid: p.ppid, slot: p.kernelSlot, pgrp: p.pgrp,
				forePgrp: p.forePgrp, argv: p.argv, state: p.state,
				reaped: p.reaped, pending, blocked,
			};
		});
		post({
			type: 'exit', rc, error, at: Date.now() - t0,
			stats: rt.stats(), rows, tty: {
				signalRaises: tty.signalRaises, lastSignal: tty.lastSignal,
				lflag: tty.lflag,
				shouldInterrupt: typeof tty.shouldInterrupt === 'function',
				runtimeSignals: rt.signalCapability().runtimeImports === true,
			},
		});
		parentPort.close();
	}
}

/* ==========================================================================
 * Main thread ("the page")
 * ======================================================================= */
if (isMainThread) {
	const { attachTtyViews, createTtySab, TTY_INDEX: I, TTY_LAYOUT } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const failures = [];
	const notes = [];
	const blocked = [];
	function check(cond, msg) {
		if (!cond) failures.push(msg);
		return !!cond;
	}
	const plain = (s) => String(s || '').replace(ANSI, '');

	/* ---- the page's input/output mechanics ----------------------------- */
	function pushInput(ctrl, input, text) {
		const bytes = new TextEncoder().encode(text);
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) throw new Error('input ring full');
			const n = Math.min(free, bytes.length - off);
			const start = head & TTY_LAYOUT.inputMask;
			const first = Math.min(n, TTY_LAYOUT.inputCap - start);
			input.set(bytes.subarray(off, off + first), start);
			if (n > first) input.set(bytes.subarray(off + first, off + n), 0);
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		return bytes.length;
	}
	function drainOut(views, onChunk) {
		const ctrl = views.ctrl;
		for (;;) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const take = Math.min(n, TTY_LAYOUT.outputCap);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(take, TTY_LAYOUT.outputCap - start);
			const a = Buffer.from(views.output.subarray(start, start + first));
			const b = take > first ? Buffer.from(views.output.subarray(0, take - first)) : Buffer.alloc(0);
			const bytes = Buffer.concat([a, b]);
			Atomics.store(ctrl, I.OUT_TAIL, tail + take);
			Atomics.store(ctrl, I.OUT_ACK_BYTES, tail + take);
			Atomics.notify(ctrl, I.OUT_TAIL);
			onChunk(bytes);
		}
	}

	/* ---- one guest case in a real worker thread ------------------------ */
	/* spec: { relay, steps: [{at, text, unless?}], marker, deadline }       */
	function runGuestCase(name, spec) {
		return new Promise((resolve) => {
			const sab = createTtySab();
			const views = attachTtyViews(sab);
			const ctrl = views.ctrl;
			const t0 = Date.now();
			const outChunks = [];
			const inputs = [];
			const signals = [];
			const logs = [];
			let boot = null;
			let bootError = null;
			let exit = null;
			let cursor = 0;
			let exitSent = false;
			let finished = false;
			let interruptAt = null;
			let timer = null;

			const worker = new Worker(new URL(import.meta.url), {
				workerData: {
					mode: 'guest', sab, relay: spec.relay || 'none',
				},
			});
			const transcript = () => outChunks.map((c) => c.text).join('');
			const plainTranscript = () => plain(transcript());
			const textSince = (at) => outChunks.filter((c) => c.at >= at).map((c) => c.text).join('');
			const promptSince = (at) => /# $/.test(plain(textSince(at)));

			function finish(reason) {
				if (finished) return;
				finished = true;
				if (timer) clearInterval(timer);
				const out = {
					name, reason, timedOut: reason === 'timeout', boot, bootError, exit,
					signals, inputs, logs, elapsed: Date.now() - t0,
					out: transcript(), events: outChunks.map((c) => ({ at: c.at, text: c.text })),
					interruptAt,
				};
				try { worker.terminate(); } catch { /* already gone */ }
				resolve(out);
			}

			const deadline = spec.deadline || Math.max(4000, (spec.steps.at(-1) || { at: 0 }).at + 3000);
			timer = setInterval(() => {
				drainOut(views, (bytes) => outChunks.push({ at: Date.now() - t0, text: bytes.toString('utf8') }));
				const now = Date.now() - t0;
				while (cursor < spec.steps.length && now >= spec.steps[cursor].at) {
					const step = spec.steps[cursor];
					cursor += 1;
					if (step.unless === 'prompt-since-interrupt' &&
						interruptAt !== null && promptSince(interruptAt)) continue;
					if (step.if === 'prompt-since-interrupt' &&
						!(interruptAt !== null && promptSince(interruptAt))) continue;
					pushInput(ctrl, views.input, step.text);
					inputs.push({ at: now, text: step.text });
					if (step.interrupt) interruptAt = now;
				}
				/* Leave as soon as the case's own marker was produced (the
				 * quoted echo form keeps the marker from matching the typed
				 * line), otherwise at the case deadline. */
				const done = spec.marker && spec.marker.test(plainTranscript());
				if (!exitSent && (done || now >= deadline)) {
					exitSent = true;
					pushInput(ctrl, views.input, 'exit\r');
					inputs.push({ at: now, text: 'exit\r' });
				}
				if (exit) return finish('exit');
				if (now > CASE_TIMEOUT_MS) return finish('timeout');
			}, 10);

			worker.on('message', (msg) => {
				if (!msg || typeof msg !== 'object') return;
				if (msg.type === 'boot') boot = msg;
				else if (msg.type === 'boot-error') bootError = msg.error;
				else if (msg.type === 'signal') signals.push(msg);
				else if (msg.type === 'log') logs.push(msg);
				else if (msg.type === 'exit') exit = msg;
			});
			worker.on('error', (err) => { bootError = String((err && err.stack) || err); finish('error'); });
			worker.on('exit', () => finish(exit ? 'exit' : 'worker-exit'));
		});
	}

	const CMD_AT = 300;
	const SIGOK = "echo 'SIG''OK'\r";
	/* The cases below use the real guest shell.  `unless`/`if` keep the ^D
	 * fallback out of the way when the signal already worked (a stray ^D at
	 * the prompt would EOF the shell). */
	const cases = {
		sleepCtrlC: {
			relay: 'none',
			marker: /SIGOK/,
			steps: [
				{ at: CMD_AT, text: 'sleep 100; echo "SLEEP=$?"\r' },
				{ at: 800, text: '\x03', interrupt: true },
				{ at: 1600, text: SIGOK },
			],
			deadline: 2600,
		},
		catCtrlC: {
			relay: 'none',
			marker: /SIGOK/,
			steps: [
				{ at: CMD_AT, text: 'cat\r' },
				{ at: 900, text: '\x03', interrupt: true },
				/* fallback EOF only when no prompt came back from the signal */
				{ at: 2200, text: '\x04', unless: 'prompt-since-interrupt' },
				{ at: 2800, text: SIGOK },
			],
			deadline: 3800,
		},
		pingCtrlC: {
			relay: 'slow',
			marker: /SIGOK/,
			steps: [
				{ at: CMD_AT, text: 'ping qq.com\r' },
				{ at: 900, text: '\x03', interrupt: true },
				{ at: 6000, text: SIGOK },
			],
			deadline: 7200,
		},
	};

	/* ---- 1. tty-host unit checks (no guest) ---------------------------- */
	function ttyUnitChecks() {
		const { SabTty } = ttyModule;
		const sab = createTtySab();
		const views = attachTtyViews(sab);

		/* canonical + ISIG: exactly one SIGINT, line cleared, byte not read */
		let raised = [];
		const tty = new SabTty(sab, { onSignal: (sig) => raised.push(sig) });
		pushInput(views.ctrl, views.input, 'abc\x03');
		const drained = tty.drainInputRing();
		check(raised.length === 1 && raised[0] === 2,
			`tty canonical ^C: expected one SIGINT, got ${JSON.stringify(raised)}`);
		check(tty.line.length === 0, 'tty canonical ^C: the edited line was not cleared');
		check(drained === 4, `tty canonical ^C: drained ${drained} bytes, expected 4`);
		check(tty.hasDeliverable() === false, 'tty canonical ^C: ^C was delivered to the guest');
		check(tty.signalRaises === 1, `tty canonical ^C: signalRaises=${tty.signalRaises}`);

		/* raw mode (ICANON|ECHO|ISIG cleared): the byte is forwarded, no signal */
		const rawSab = createTtySab();
		const rawViews = attachTtyViews(rawSab);
		let rawRaised = [];
		const raw = new SabTty(rawSab, { onSignal: (sig) => rawRaised.push(sig) });
		const termios = Buffer.alloc(16);
		termios.writeUInt32LE(0, 0);          /* iflag */
		termios.writeUInt32LE(0, 4);          /* oflag */
		termios.writeUInt32LE(0x0c, 12);      /* lflag: no ISIG/ICANON/ECHO */
		raw.setTermios(termios);
		pushInput(rawViews.ctrl, rawViews.input, '\x03');
		raw.drainInputRing();
		check(rawRaised.length === 0,
			`tty raw ^C (agent TUI): raised ${JSON.stringify(rawRaised)}, expected none`);
		check(raw.rawBytes.length === 1 && raw.rawBytes[0] === 3,
			`tty raw ^C: byte not forwarded (rawBytes=${JSON.stringify(raw.rawBytes)})`);

		/* peek/take: only the ^C is consumed, typed bytes stay deliverable */
		const peekSab = createTtySab();
		const peekViews = attachTtyViews(peekSab);
		const peekRaised = [];
		const peek = new SabTty(peekSab, { onSignal: (sig) => peekRaised.push(sig) });
		pushInput(peekViews.ctrl, peekViews.input, 'wor\x03ld\r');
		check(peek.peekInterrupt() === true, 'tty peekInterrupt: queued ^C not reported');
		check(peek.takeInterrupt() === true, 'tty takeInterrupt: refused a queued ^C');
		check(peekRaised.length === 1, `tty takeInterrupt: raised ${JSON.stringify(peekRaised)}`);
		check(peek.peekInterrupt() === false, 'tty takeInterrupt: ^C consumed twice');
		check(peek.inputPending() === 3 && peek.line.length === 0,
			`tty takeInterrupt: left input=${peek.inputPending()} line=${peek.line.length}` +
			' (typed bytes lost or not consumed)');
		const mem = new Uint8Array(32);
		check(peek.read(mem, 8, 16) === 3 && Buffer.from(mem.subarray(8, 11)).toString() === 'ld\n',
			'tty takeInterrupt: the remaining typed bytes are not deliverable');

		/* interruptible wait: a pending signal aborts a blocking read with
		 * EINTR and ends a poll wait, but never eats queued input */
		const intSab = createTtySab();
		const intViews = attachTtyViews(intSab);
		const intTty = new SabTty(intSab, { shouldInterrupt: () => true });
		const intMem = new Uint8Array(32);
		check(intTty.read(intMem, 8, 16) === -4,
			'tty interruptible read: pending signal did not return EINTR (-4)');
		check(intTty.pollWait(0, 50) === 0,
			'tty interruptible poll: pending signal did not end the wait');
		pushInput(intViews.ctrl, intViews.input, 'k\r');
		check(intTty.read(intMem, 8, 16) === 2,
			'tty interruptible read: queued input was dropped in favour of EINTR');
		/* No hook (an old runtime): the same read must not invent EINTR. */
		const blockTty = new SabTty(createTtySab());
		check(blockTty.shouldInterrupt === null,
			'tty old-runtime path: shouldInterrupt was wired without the runtime imports');
	}

	/* ---- 2. defensive no-op path (no kernel signal export) ------------- */
	async function noExportChecks() {
		const { Runtime } = await import(pathToFileURL(
			path.join(BASE, 'web', 'adapter.mjs')).href);
		const { SabTty } = ttyModule;
		const sab = createTtySab();
		const views = attachTtyViews(sab);
		const tty = new SabTty(sab, { log: () => {} });
		const rt = new Runtime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			tty,
		});
		/* Simulate a kernel without wasm_proc_sig_*: this is exactly what the
		 * adapter sees when the staged c6os.wasm predates the signal engine. */
		rt.kernel = { exports: {} };
		const cap = rt.signalCapability();
		check(cap.available === false, `no-export: capability claims available=${cap.available}`);
		check(cap.deliverable === false, `no-export: capability claims deliverable=${cap.deliverable}`);
		check(cap.send === false && cap.groupSend === false, 'no-export: sends advertised');
		const r = rt._ttyRaiseSignal(2);
		check(r.via === 'none', `no-export: tty signal path returned ${JSON.stringify(r)}`);
		check(rt.signalStats.dropped === 1,
			`no-export: dropped=${rt.signalStats.dropped}, expected 1 (honest no-op)`);
		check(rt._signalTake({ kernelSlot: 0 }) === 0, 'no-export: take returned a signal');
		check(rt._signalPending({ kernelSlot: 0 }) === 0n, 'no-export: pending was invented');
		check(rt._signalInfo({ kernelSlot: 0 }, 2, 0) === 0n, 'no-export: action info was invented');
		/* A tty without any hook keeps the old behaviour too. */
		const bare = new SabTty(createTtySab());
		check(bare.raiseSignal(2) === false, 'no-hook tty: raiseSignal claimed success');
	}

	/* ---- 3. kernel-side blocked/ignored evidence ----------------------- */
	async function kernelEvidenceChecks() {
		const { createRuntime } = await import(pathToFileURL(
			path.join(BASE, 'web', 'adapter.mjs')).href);
		const { ImageFs } = await import(pathToFileURL(
			path.join(BASE, 'web', 'vfs.mjs')).href);
		const { SabTty } = ttyModule;
		const sab = createTtySab();
		const tty = new SabTty(sab, { log: () => {} });
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS), guestWasm: fs.readFileSync(GUEST),
			tty, fs: new ImageFs(manifest, blob), argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'], log: () => {},
		});
		const cap = rt.signalCapability();
		if (!(cap.pending && cap.take && cap.send)) {
			blocked.push('kernel signal exports are absent from ' + path.relative(REPO, C6OS) +
				': blocked/ignored SIGINT evidence skipped');
			return { cap, skipped: true };
		}
		const ACT = 0x180000;      /* kernel scratch page (S_AUX) */
		const SET = 0x180100;
		const km = new Uint8Array(rt.kernelMemory.buffer);
		const sys = (nr, ...a) => {
			const args = a.map((v) => BigInt(v));
			while (args.length < 6) args.push(0n);   /* linux_syscall(nr, a0..a5) */
			return Number(BigInt.asIntN(64, BigInt(
				rt.kernel.exports.linux_syscall(BigInt(nr), ...args))));
		};

		/* blocked SIGINT: it must stay pending, and take() must not return it */
		km.fill(0, ACT, ACT + 64);
		km.fill(0, SET, SET + 16);
		km[SET] = SIGINT_BIT;                        /* sigset {SIGINT} */
		check(sys(14, 0, SET, 0, 8) === 0, 'kernel: rt_sigprocmask(SIG_BLOCK) failed');
		check(rt._signalSend(0, 2) === true, 'kernel: wasm_proc_sig_send rejected SIGINT');
		check(rt._signalTake({ kernelSlot: 0 }) === 0,
			'kernel: take() returned a blocked SIGINT');
		check(sys(14, 1, SET, 0, 8) === 0, 'kernel: rt_sigprocmask(SIG_UNBLOCK) failed');
		check(rt._signalTake({ kernelSlot: 0 }) === 2,
			'kernel: SIGINT did not stay pending while blocked');

		/* SIG_IGN: the kernel drops it at the delivery point (no pending) */
		km.fill(0, ACT, ACT + 32);
		new DataView(rt.kernelMemory.buffer).setBigUint64(ACT, 1n, true);  /* SIG_IGN */
		check(sys(13, 2, ACT, 0, 8) === 0, 'kernel: rt_sigaction(SIGINT, SIG_IGN) failed');
		check(rt._signalSend(0, 2) === true, 'kernel: send to SIG_IGN row failed');
		check(rt._signalPending({ kernelSlot: 0 }) === 0n,
			'kernel: an ignored SIGINT became pending');
		return { cap, skipped: false };
	}

	/* ---- run everything ------------------------------------------------ */
	const ttyModule = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);

	for (const [name, file] of Object.entries({ guest: GUEST, c6os: C6OS })) {
		if (!fs.existsSync(file)) {
			console.error(`FAIL: staged asset missing (${name}): ${file}`);
			process.exit(1);
		}
	}

	ttyUnitChecks();
	await noExportChecks();
	const kernelEvidence = await kernelEvidenceChecks();

	const results = {};
	for (const [name, spec] of Object.entries(cases)) {
		const r = await runGuestCase(name, spec);
		results[name] = r;
		notes.push(`${name}: ${r.timedOut ? 'TIMED OUT' : (r.elapsed + 'ms')}` +
			(r.exit ? ` rc=${r.exit.rc}` : ''));
	}

	/* Boot capability is the same for every case; take the first that booted. */
	const boot = Object.values(results).map((r) => r.boot).find(Boolean) || null;
	const runtimeSignals = !!(boot && boot.runtimeSignals);
	const kernelSignals = !!(boot && boot.kernel && boot.kernel.available);
	const deliverable = !!(boot && boot.kernel && boot.kernel.deliverable) && runtimeSignals;

	/* ---- assertions ---------------------------------------------------- */
	for (const [name, r] of Object.entries(results)) {
		check(!r.bootError, `${name}: worker boot failed: ${String(r.bootError).slice(0, 500)}`);
		check(!r.timedOut, `${name}: case timed out after ${CASE_TIMEOUT_MS} ms`);
		if (!r.exit) continue;
		check(!r.exit.error, `${name}: guest error: ${r.exit.error}`);
		check([0, 130].includes(r.exit.rc),
			`${name}: shell did not exit cleanly (rc=${r.exit.rc})`);
		check(!(r.exit.stats.traps || []).length, `${name}: adapter trap ${JSON.stringify(r.exit.stats.traps)}`);
		const polls = Number((r.exit.stats.syscalls || {}).poll || 0);
		check(polls <= POLL_BUDGET, `${name}: ${polls} poll(2) calls (spin budget ${POLL_BUDGET})`);
		check(/SIGOK/.test(plain(r.out)), `${name}: the shell was not usable afterwards: ` +
			JSON.stringify(plain(r.out).slice(-300)));
	}

	/* The interruptible wait is only wired when the guest can take a signal;
	 * an old guest must keep its plain blocking read (no -EINTR spin). */
	for (const [name, r] of Object.entries(results)) {
		if (!r.exit) continue;
		if (runtimeSignals) {
			check(r.exit.tty.shouldInterrupt === true,
				`${name}: runtime signal imports are linked but the tty waits are not interruptible`);
		} else {
			check(r.exit.tty.shouldInterrupt === false,
				`${name}: tty waits became interruptible without a runtime delivery point`);
		}
	}

	/* Ctrl-C was seen by the tty driver for every case with one. */
	const cat = results.catCtrlC;
	const ping = results.pingCtrlC;
	const sleep = results.sleepCtrlC;

	function signalEvidence(r, label) {
		/* tty driver asked for a signal */
		const ttyRaises = r.exit ? r.exit.tty.signalRaises : 0;
		check(ttyRaises >= 1, `${label}: the tty driver never raised a signal`);
		/* the adapter tried, and reported where it went */
		const attempts = r.signals.map((s) => s.result).filter(Boolean);
		const accepted = attempts.filter((x) => x.via && x.via !== 'none');
		const dropped = attempts.filter((x) => x.via === 'none');
		if (kernelSignals) {
			check(accepted.length >= 1,
				`${label}: kernel exports exist but no SIGINT was queued: ` +
				JSON.stringify(attempts));
		} else {
			check(dropped.length >= 1,
				`${label}: no kernel export, expected an honest drop: ` + JSON.stringify(attempts));
		}
		return { accepted, dropped };
	}

	if (cat && cat.exit) {
		const ev = signalEvidence(cat, 'cat + ^C');
		const catRow = cat.exit.rows.find((p) => (p.argv[0] || '').includes('cat'));
		if (deliverable) {
			/* Full acceptance: the child acts on SIGINT by itself.  The ^D
			 * fallback must NOT have been needed, otherwise "the prompt came
			 * back" would only mean EOF closed cat. */
			check(!!catRow, 'cat + ^C: no cat process row');
			check(!cat.inputs.some((i) => i.text === '\x04'),
				'cat + ^C: the case fell back to ^D, so SIGINT did not end cat');
			const promptAt = cat.events.find((e) => e.at >= cat.interruptAt && /# /.test(plain(e.text)));
			check(!!promptAt && promptAt.at - cat.interruptAt <= 2000,
				`cat + ^C: no prompt within 2 s of ^C (deliverable)` +
				` (promptAt=${promptAt && promptAt.at}, interruptAt=${cat.interruptAt})`);
			notes.push(`cat + ^C: prompt ${promptAt ? promptAt.at - cat.interruptAt : 'n/a'} ms after ^C`);
		} else if (kernelSignals) {
			/* Kernel can queue; only the runtime delivery point is missing. */
			check(ev.accepted.length >= 1,
				'cat + ^C: SIGINT was not queued for the foreground child');
			if (catRow && catRow.pending !== null) {
				check((catRow.pending & SIGINT_BIT) === SIGINT_BIT,
					`cat + ^C: cat slot ${catRow.slot} pending=0x${catRow.pending.toString(16)}` +
					`, expected SIGINT (0x2)`);
			}
			blocked.push('cat + ^C → prompt: SIGINT is queued on the child but not delivered ' +
				'(guest runtime does not import env.__x64_host_signal_take)');
		} else {
			/* No kernel export at all: the tty path must be an honest no-op. */
			check(ev.dropped.length >= 1 && ev.accepted.length === 0,
				'cat + ^C: expected a clean no-op without kernel exports: ' +
				JSON.stringify(cat.signals.map((x) => x.result)));
			check(!!catRow && catRow.state === 'done' && (catRow.pending === null || catRow.pending === 0),
				'cat + ^C: a signal was invented without a kernel export');
			blocked.push('cat + ^C → signal: the staged kernel exports no wasm_proc_sig_*; ' +
				'the adapter kept the old echo-only behaviour (honest no-op)');
		}
	}

	if (ping && ping.exit) {
		const ev = signalEvidence(ping, 'ping + ^C');
		const pingRow = ping.exit.rows.find((p) => (p.argv[0] || '').includes('ping'));
		const pingPolls = Number((ping.exit.stats.syscalls || {}).poll || 0);
		check(pingPolls > 0, 'ping + ^C: ping never ran (no poll syscall)');
		if (deliverable) {
			check(!!pingRow, 'ping + ^C: no ping process row');
			const promptAt = ping.events.find((e) => e.at >= ping.interruptAt && /# /.test(plain(e.text)));
			check(!!promptAt && promptAt.at - ping.interruptAt <= 2000,
				`ping + ^C: no prompt within 2 s of ^C (deliverable)` +
				` (promptAt=${promptAt && promptAt.at}, interruptAt=${ping.interruptAt})`);
			notes.push(`ping + ^C: prompt ${promptAt ? promptAt.at - ping.interruptAt : 'n/a'} ms after ^C`);
		} else if (kernelSignals) {
			check(ev.accepted.length >= 1,
				'ping + ^C: the syscall-boundary peek did not queue SIGINT for the child');
			if (pingRow && pingRow.pending !== null) {
				check((pingRow.pending & SIGINT_BIT) === SIGINT_BIT,
					`ping + ^C: ping slot ${pingRow.slot} pending=0x${pingRow.pending.toString(16)}` +
					`, expected SIGINT (0x2)`);
			}
			blocked.push('ping + ^C → prompt: SIGINT is queued on the child but not delivered ' +
				'(guest runtime does not import env.__x64_host_signal_take)');
		} else {
			check(ev.dropped.length >= 1 && ev.accepted.length === 0,
				'ping + ^C: expected a clean no-op without kernel exports: ' +
				JSON.stringify(ping.signals.map((x) => x.result)));
			blocked.push('ping + ^C → signal: the staged kernel exports no wasm_proc_sig_*; ' +
				'the adapter kept the old behaviour (honest no-op)');
		}
	}

	if (sleep && sleep.exit) {
		/* This guest's nanosleep is a bounded virtual-time yield (the wasm port
		 * has no clock to sleep on), so `sleep 100` returns on its own.  What
		 * the case proves is that ^C at that point leaves a usable prompt. */
		check(/SLEEP=\d/.test(plain(sleep.out)) || /\^C/.test(plain(sleep.out)),
			'sleep 100 + ^C: neither $? nor a ^C echo was printed');
	}

	/* Raw-mode agent TUI: covered above by the tty unit check (ISIG clear ->
	 * byte forwarded, no signal).  The real TUI is driven end to end by
	 * check-shell-agent.mjs (Chromium) and smoke-shell-agent-node.mjs. */
	notes.push('raw-mode agent TUI: tty-unit check (byte forwarded, no signal); ' +
		'real TUI is covered by check-shell-agent / smoke-shell-agent-node');

	/* ---- capability report --------------------------------------------- */
	console.log('[check-signal] kernel exports: ' + (kernelSignals
		? `wasm_proc_sig_* present, available=${boot.kernel.available} deliverable=${boot.kernel.deliverable}`
		: 'absent (honest no-op path)'));
	console.log('[check-signal] guest runtime imports env.__x64_host_signal_*: ' +
		(runtimeSignals ? 'yes' : 'no'));
	console.log('[check-signal] signal delivery: ' + (deliverable
		? 'END-TO-END (kernel delivery point + runtime imports)'
		: (kernelSignals ? 'QUEUED ONLY (kernel queues, no runtime delivery point yet)'
			: 'NO-OP (staged kernel has no signal exports)')));
	if (kernelEvidence && kernelEvidence.cap) {
		const k = kernelEvidence.cap;
		console.log('[check-signal] kernel-side SIGINT mask/pending evidence: ' +
			(kernelEvidence.skipped ? 'SKIPPED (no exports)' : 'blocked stays pending, SIG_IGN dropped'));
	}
	if (!deliverable) {
		if (!kernelSignals) blocked.push('kernel exports missing from the staged c6os.wasm');
		if (!runtimeSignals) blocked.push('guest runtime signal imports missing from the staged guest wasm');
	}
	for (const note of notes) console.log('[check-signal]', note);
	if (failures.length) {
		for (const failure of failures) console.log('[check-signal] FAIL:', failure);
		console.log(`FAIL: x64-alpine signal adapter (${failures.length} assertion(s))`);
		process.exit(1);
	}
	for (const line of blocked) console.log('[check-signal] BLOCKED:', line);
	console.log('PASS: x64-alpine signal adapter (queued signals + honest no-op)');
	process.exit(0);
}
