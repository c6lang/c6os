#!/usr/bin/env node
/*
 * check-sleep-node.mjs — `sleep N` really takes N seconds of wall time on the
 * wasm page port, and `^C` during it still returns the prompt at once.
 *
 * THE BUG THIS PINS
 *   On the rendered page (and in `node tools/c6os-arch/cli.mjs run
 *   c6os-arch-browser`) `sleep 10` returned immediately: the guest's clock
 *   jumped ten seconds forward and no wall time passed.  The guest runs
 *   synchronously inside its `linux.syscall` import (the cooperative model has
 *   no native stack switching), so the kernel's own nanosleep(35) spent the
 *   request by advancing the virtual tick counter and returning 0
 *   (abi/wasm-linux/wasm_syscall.c6: "协作模型没有原生栈切换").  The native
 *   port's busy-wait (`port_delay_ms`) is a no-op here too
 *   (port/wasm/port_wasm.c6), so nothing in the kernel could spend real time.
 *
 * THE FIX (host side only, web/adapter.mjs "sleeping on this port")
 *   The adapter now spends the requested time *before* the kernel call, in
 *   interruptible ~25 ms slices.  Every slice takes the host poll points a
 *   blocking recvfrom takes -- `_checkInterrupt` (a queued ^C becomes SIGINT,
 *   due ITIMER_REAL expiries fire, a resize raises SIGWINCH) and `_beat`
 *   (WORKER_BEAT) -- and then really blocks the Worker thread.  The kernel
 *   still owns the clock and advances it exactly once: the whole-sleep path
 *   makes the normal nanosleep(35) call afterwards with the full request, and
 *   an interrupted sleep charges only the time that really elapsed and answers
 *   -EINTR (with `rem` = what is left) instead of jumping forward.
 *
 * WHAT IS GATED (real committed guest + kernel + SabTty over a SAB)
 *   1 sleepOne          `sleep 1; echo "D1=$?"` -> prompt back in
 *                       [0.9 s, 2.5 s], `$?`=0, no page restart.  A plain
 *                       `echo` round trip is measured first as the control, so
 *                       the number is the sleep and not shell latency.
 *   2 sleepInterrupt    `X=alive` then `sleep 5` + `^C` 400 ms in ->
 *                       prompt back in < 1.5 s, `$?`=130, and the SAME shell
 *                       answers (`R=alive/130`; a restarted guest would have
 *                       lost X).  The page's own liveness rule (the real
 *                       `decideInterrupt()` from load-progress.mjs, 1 s grace,
 *                       inline WORKER_BEAT/GUEST_STATE) is evaluated on every
 *                       tick and must never restart: the beat moves every
 *                       slice of the sleep.
 *   3 monotonic         CLOCK_MONOTONIC (read from the kernel itself) before
 *                       and after a real `sh -c 'sleep 1'` moved by >= the
 *                       requested second and not more than the wall time; and
 *                       a 300 ms nanosleep request moved it by >= 300 ms.
 *                       The sub-second request is issued through the adapter's
 *                       own `linux.syscall` entry (`rt._guestDispatch(35n,...)`)
 *                       with a real `struct timespec` in guest memory, because
 *                       the shipped BusyBox has no FEATURE_FLOAT_SLEEP:
 *                       `sleep 0.3` answers "sleep: invalid number '0.3'"
 *                       (measured below as case `fractionRejected`), so the
 *                       guest cannot express a fractional sleep from the
 *                       shell.  The syscall path is the real one; only the
 *                       caller of that one call is the host.
 *
 * Run: node web/x64-alpine/tests/check-sleep-node.mjs
 *      VERBOSE=1 ... prints the guest transcript of every case.
 * Success ends with: PASS: x64-alpine sleep takes wall time and stays
 * interruptible (N checks).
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

/* The page's own numbers (page.js INTERRUPT_GRACE_MS) and the ping gate's
 * prompt budget: a prompt round trip is ~30 ms, 1.5 s leaves room for a cold
 * worker while still failing the 1 s-grace restart shape. */
const INTERRUPT_GRACE_MS = 1000;
const PROMPT_BUDGET_MS = 1500;
const BOOT_TIMEOUT_MS = 25000;
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 60000);
/* The measured windows this gate exists for. */
const SLEEP1_MIN_MS = 900;
const SLEEP1_MAX_MS = 2500;
const SLEEP300_MIN_MS = 250;
const SLEEP300_MAX_MS = 1200;
/* A monotonic reading may not run ahead of the wall clock by more than this:
 * the kernel rounds a request up to its 10 ms tick, and a reading is taken on
 * either side of the whole call. */
const MONO_SLACK_MS = 150;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
/* The kernel's own clock/nanosleep ABI (x86-64 LP64 struct timespec: sec,
 * nsec; CLOCK_MONOTONIC is 1, abi/wasm-linux/wasm_abi.h). */
const CLOCK_MONOTONIC = 1n;
const NR_CLOCK_GETTIME = 228n;
const NR_NANOSLEEP = 35n;

/* ==========================================================================
 * Guest Worker: one interactive session per case, exactly the page's shape.
 * ======================================================================= */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	const load = (name) => import(pathToFileURL(path.join(BASE, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');
	const { TTY_INDEX: I } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const post = (m) => { try { parentPort.postMessage(m); } catch { /* page gone */ } };
	const t0 = Date.now();
	const tty = new SabTty(workerData.sab, { log: () => {} });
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
			post({ type: 'exit', rc: result.exitCode, tDone: Date.now() - t0 });
		} catch (err) {
			post({ type: 'error', error: String((err && err.stack) || err) });
		}
	}
	parentPort.close();
}

/* ==========================================================================
 * Page side: the real rings, the real decision function, a real clock.
 * ======================================================================= */
if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);
	const { sabPushInput } = await import(
		pathToFileURL(path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { decideInterrupt, INTERRUPT_ACTION, INTERRUPT_NOTICE } = await import(
		pathToFileURL(path.join(BASE, 'web', 'load-progress.mjs')).href);

	const strip = (s) => String(s || '').replace(ANSI, '');
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

	/* ---- 3. monotonic + sub-second, on the runtime's own kernel ---------- *
	 * A guest that is not interactive is the simplest way to hold the kernel
	 * still: boot, read CLOCK_MONOTONIC through the kernel's exported entry
	 * (the very call the guest's clock_gettime lands in), run, read again. */
	async function runMonotonic() {
		const adapter = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
		const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
		class SinkTty {
			constructor() { this.chunks = []; }
			write(b) { if (b && b.length) this.chunks.push(Buffer.from(b)); return b ? b.length : 0; }
			read() { return new Uint8Array(0); }
			readInto() { return 0; }
			poll() { return 0; }
			pollWait() { return 0; }
			setTermios() {}
			windowSize() { return { cols: 100, rows: 30 }; }
			output() { return Buffer.concat(this.chunks); }
		}
		const boot = async (command) => {
			const fsObj = new ImageFs(manifest, blob);
			fsObj.cwd = '/';
			const tty = new SinkTty();
			const rt = await adapter.createRuntime({
				c6osWasm: fs.readFileSync(C6OS),
				guestWasm: fs.readFileSync(GUEST),
				fs: fsObj,
				tty,
				argv: ['/bin/sh', '-c', command],
				envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin', 'TERM=dumb'],
				log: () => {},
			});
			return { rt, tty };
		};
		/* CLOCK_MONOTONIC in nanoseconds, read out of the live kernel: the
		 * timespec goes into the same kernel scratch slot clock_gettime(228)
		 * writes, and nothing in the guest runs while this is called. */
		const SCRATCH_TS = 0x180000 + 0x2400;
		const monoNs = (rt) => {
			const dv = new DataView(rt.kernelMemory.buffer);
			dv.setBigInt64(SCRATCH_TS, 0n, true);
			dv.setBigInt64(SCRATCH_TS + 8, 0n, true);
			const rc = rt.kernel.exports.linux_syscall(
				NR_CLOCK_GETTIME, CLOCK_MONOTONIC,
				BigInt(SCRATCH_TS), 0n, 0n, 0n, 0n);
			if (Number(rc) !== 0) throw new Error(`clock_gettime = ${rc}`);
			return dv.getBigInt64(SCRATCH_TS, true) * 1000000000n +
				dv.getBigInt64(SCRATCH_TS + 8, true);
		};
		const out = {};
		/* ---- 3a. `sleep 1` inside the real guest -------------------------- */
		{
			const { rt } = await boot('sleep 1');
			const m0 = monoNs(rt);
			const w0 = Date.now();
			const r = rt.run();
			out.sleep1 = {
				exit: r.exitCode,
				wallMs: Date.now() - w0,
				monoMs: Number(monoNs(rt) - m0) / 1e6,
			};
		}
		/* ---- 3b. what the guest's own shell does with a fraction ---------- */
		{
			const { rt, tty } = await boot('sleep 0.3; echo "S=$?"');
			const r = rt.run();
			out.fractionRejected = {
				exit: r.exitCode,
				text: strip(tty.output().toString('utf8')).trim().slice(0, 120),
			};
		}
		/* ---- 3c. a 300 ms nanosleep through the adapter's entry ----------- */
		{
			const { rt } = await boot(':');
			const size = rt.guestMemory.buffer.byteLength;
			const ptr = (size - 64) & ~7;
			const dv = new DataView(rt.guestMemory.buffer);
			dv.setBigInt64(ptr, 0n, true);                 /* tv_sec  = 0 */
			dv.setBigInt64(ptr + 8, 300000000n, true);     /* tv_nsec = 300 ms */
			const m0 = monoNs(rt);
			const w0 = Date.now();
			const rc = rt._guestDispatch(NR_NANOSLEEP, BigInt(ptr), 0n, 0n, 0n, 0n, 0n);
			out.sleep300 = {
				rc: String(rc),
				wallMs: Date.now() - w0,
				monoMs: Number(monoNs(rt) - m0) / 1e6,
			};
			const r = rt.run();
			out.sleep300.sessionExit = r.exitCode;
		}
		process.stdout.write('MONO ' + JSON.stringify(out) + '\n');
		process.exit(0);
	}

	/* ---- one interactive case, driven like the page drives the Worker ---- */
	async function runCase(name) {
		const sab = createTtySab();
		const { ctrl, input, output } = attachTtyViews(sab);
		const guest = new Worker(pathToFileURL(SELF), {
			workerData: { mode: 'guest', sab },
		});
		const rec = {
			case: name,
			restarts: 0,
			recovery: null,
			choices: [],
			text: '',
			workerExit: null,
			workerError: null,
			t0: Date.now(),
			cpuMs: 0,
			beat: -1,
			lastBeatAt: Date.now(),
			interruptSeenAt: 0,
			maxBeatAgeMs: 0,        /* every tick after ready */
			maxQueuedBeatAgeMs: 0,  /* only while a ^C is queued (the page rule) */
		};
		let workerReady = false;
		const decoder = new TextDecoder();

		guest.on('message', (m) => {
			if (!m || typeof m !== 'object') return;
			if (m.type === 'ready') workerReady = true;
			else if (m.type === 'exit') rec.workerExit = m;
			else if (m.type === 'error') rec.workerError = m.error;
			else if (m.type === 'boot-error') rec.workerError = m.error;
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

		/* page.js queuedInterrupt(), unchanged: a read-only scan of the IN
		 * ring. */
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
			if (b !== rec.beat) { rec.beat = b; rec.lastBeatAt = now; }
			if (!workerReady) return;
			const quietMs = now - rec.lastBeatAt;
			if (quietMs > rec.maxBeatAgeMs) rec.maxBeatAgeMs = quietMs;
			const queued = Math.max(0,
				Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
			const interruptQueuedNow = queued > 0 && queuedInterrupt();
			if (!interruptQueuedNow) rec.interruptSeenAt = 0;
			if (interruptQueuedNow && !rec.interruptSeenAt) rec.interruptSeenAt = now;
			if (!interruptQueuedNow) return;
			const waitedMs = now - Math.max(rec.lastBeatAt, rec.interruptSeenAt);
			if (waitedMs > rec.maxQueuedBeatAgeMs) rec.maxQueuedBeatAgeMs = waitedMs;
			const decision = decideInterrupt({
				loading: false,
				ready: true,
				interruptQueued: true,
				guestRunning: Atomics.load(ctrl, I.GUEST_STATE) === 1,
				waitedMs,
				graceMs: INTERRUPT_GRACE_MS,
				noticed: true,
			});
			rec.choices.push({
				at: now - rec.t0, action: decision.action, reason: decision.reason,
				queued, beatAgeMs: Math.round(quietMs), waitedMs: Math.round(waitedMs),
			});
			if (decision.action === INTERRUPT_ACTION.RESTART && !rec.recovery) {
				rec.restarts += 1;
				rec.recovery = {
					kind: INTERRUPT_NOTICE.UNDELIVERABLE,
					at: now,
					unread: queued,
					beatAgeMs: Math.round(quietMs),
					toPromptMs: null,
				};
			}
		};

		/* Drain + poll points + the liveness rule, until `until()` or the
		 * budget runs out. */
		const poll = async (until, timeoutMs) => {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const now = Date.now();
				drain();
				checkLiveness(now);
				if (until()) return true;
				if (now >= deadline) return false;
				await sleep(20);
			}
		};
		const promptCount = () => (rec.text.match(/# /g) || []).length;
		const waitText = (re, ms) => poll(() => re.test(rec.text), ms);
		const waitPrompt = (min, ms) => poll(() => promptCount() >= min, ms);
		const push = (text) => sabPushInput(ctrl, input, text);

		const cases = {
			/* 1. `sleep 1` takes about a second, and the same shell carries on. */
			sleepOne: async () => {
				if (!await waitPrompt(1, BOOT_TIMEOUT_MS)) return;
				/* Control: one prompt round trip, so the sleep's number is not
				 * just "how fast is this shell". */
				const tEcho = Date.now();
				push('echo "C0=$?"\r');
				if (!await waitText(/C0=0/, 5000)) return;
				rec.controlMs = Date.now() - tEcho;
				const t0 = Date.now();
				push('sleep 1; echo "D1=$?"\r');
				rec.reached = await waitText(/D1=\d/, 8000);
				rec.sleepMs = Date.now() - t0;
				const m = /D1=(\d+)/.exec(rec.text);
				rec.d1 = m ? Number(m[1]) : null;
				push('exit\r');
			},
			/* 2. `sleep 5` + ^C: the prompt comes back at once, the shell is
			 * the same session, and the page's restart rule never fires. */
			sleepInterrupt: async () => {
				if (!await waitPrompt(1, BOOT_TIMEOUT_MS)) return;
				push('X=alive\r');
				if (!await waitPrompt(2, 5000)) return;
				push('sleep 5\r');
				rec.sleepSentAt = Date.now();
				/* Let the guest really be *inside* the sleep (past the shell's
				 * fork/exec) before ^C, so this measures interrupting a
				 * sleeping process, not interrupting a prompt. */
				await poll(() => false, 400);
				push('\x03');
				rec.ctrlAt = Date.now();
				rec.interruptOk = await waitPrompt(3, 5000);
				rec.promptMs = rec.interruptOk ? Date.now() - rec.ctrlAt : null;
				/* The same shell answers: X survives only if the guest was not
				 * restarted, and $? is the interrupted child's own 130. */
				push('echo "R=$X/$?"\r');
				rec.reached = await waitText(/R=[^/\r\n]*\/\d+/, 5000);
				const m = /R=([^/\r\n]*)\/(\d+)/.exec(rec.text);
				rec.rVar = m ? m[1] : null;
				rec.rStatus = m ? Number(m[2]) : null;
				push('exit\r');
			},
		};

		try {
			await cases[name]();
		} catch (err) {
			rec.workerError = String((err && err.stack) || err);
		}
		await guest.terminate().catch(() => {});
		await sleep(10);
		const cpu = process.cpuUsage();
		rec.cpuMs = Math.round((cpu.user + cpu.system) / 1000);
		if (process.env.VERBOSE) process.stderr.write(rec.text);
		process.stdout.write('CASE ' + JSON.stringify(rec) + '\n');
		process.exit(0);
	}

	/* ---- parent: one child per case, hard timeout, assertions ----------- */
	async function parent() {
		let checks = 0;
		let failures = 0;
		const check = (ok, message) => {
			checks += 1;
			if (!ok) { failures += 1; console.error('FAIL: ' + message); }
			return ok;
		};
		const brief = (s) => JSON.stringify(String(s || '').slice(-400));

		function child(args) {
			const r = spawnSync(process.execPath, [SELF, ...args], {
				encoding: 'utf8',
				timeout: CASE_TIMEOUT_MS,
				env: process.env,
				maxBuffer: 16 * 1024 * 1024,
			});
			return {
				stdout: String(r.stdout || ''),
				stderr: String(r.stderr || ''),
				timedOut: r.signal === 'SIGTERM' ||
					(r.error && r.error.code === 'ETIMEDOUT'),
			};
		}
		const caseChild = (name) => {
			const r = child(['--case', name]);
			const line = r.stdout.split('\n').reverse().find((l) => l.startsWith('CASE '));
			let rec = null;
			try { rec = line ? JSON.parse(line.slice(5)) : null; } catch { rec = null; }
			return { rec, stderr: r.stderr, timedOut: r.timedOut };
		};

		/* 1. `sleep 1` -> about a second of wall time, `$?`=0. */
		{
			const { rec, stderr, timedOut } = caseChild('sleepOne');
			const label = 'sleep 1';
			if (check(!timedOut && !!rec,
				`${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
				check(rec.reached === true, `${label}: the shell never printed D1: ` +
					brief(rec.text));
				check(rec.restarts === 0 && rec.recovery === null,
					`${label}: the page restarted the guest: ` +
					JSON.stringify(rec.recovery) + ' ' + JSON.stringify(rec.choices.slice(-3)));
				check(rec.d1 === 0, `${label}: the guest printed $?=${rec.d1}, want 0: ` +
					brief(rec.text));
				check(rec.sleepMs >= SLEEP1_MIN_MS && rec.sleepMs <= SLEEP1_MAX_MS,
					`${label}: the command took ${rec.sleepMs} ms of wall time, want ` +
					`[${SLEEP1_MIN_MS}, ${SLEEP1_MAX_MS}] -- sleep did not take real time`);
				check(rec.sleepMs >= rec.controlMs + 800,
					`${label}: ${rec.sleepMs} ms is not 800 ms more than the plain ` +
					`echo round trip (${rec.controlMs} ms): the time is not the sleep's`);
				check(rec.maxBeatAgeMs < INTERRUPT_GRACE_MS,
					`${label}: WORKER_BEAT was frozen for ${rec.maxBeatAgeMs} ms ` +
					`(>= the page's ${INTERRUPT_GRACE_MS} ms grace): ${brief(rec.text)}`);
				console.log(`[check-sleep] ${label}: echo round trip ${rec.controlMs} ms, ` +
					`sleep 1 took ${rec.sleepMs} ms, $?=${rec.d1}, ` +
					`max beat age ${rec.maxBeatAgeMs} ms, cpu ${rec.cpuMs} ms`);
			}
		}

		/* 2. `sleep 5` + ^C -> prompt at once, 130, same shell, no restart. */
		{
			const { rec, stderr, timedOut } = caseChild('sleepInterrupt');
			const label = 'sleep 5 + Ctrl-C';
			if (check(!timedOut && !!rec,
				`${label}: the case did not report (${timedOut ? 'timed out' : brief(stderr)})`)) {
				check(rec.interruptOk === true,
					`${label}: the prompt never came back after ^C: ${brief(rec.text)}`);
				check(rec.restarts === 0 && rec.recovery === null,
					`${label}: the page restarted the guest (${rec.restarts}x): ` +
					JSON.stringify(rec.recovery) + ' ' + JSON.stringify(rec.choices.slice(-3)));
				check(rec.promptMs !== null && rec.promptMs <= PROMPT_BUDGET_MS,
					`${label}: prompt latency ${rec.promptMs} ms (> ${PROMPT_BUDGET_MS})`);
				check(rec.rVar === 'alive',
					`${label}: the shell lost X (R=${rec.rVar}) -- a restarted guest, ` +
					`not an interrupted sleep: ${brief(rec.text)}`);
				check(rec.rStatus === 130,
					`${label}: the guest printed $?=${rec.rStatus}, want 130 ` +
					`(a normal child killed by SIGINT): ${brief(rec.text)}`);
				check(rec.maxQueuedBeatAgeMs < INTERRUPT_GRACE_MS,
					`${label}: with ^C queued the beat was ${rec.maxQueuedBeatAgeMs} ms old ` +
					`(>= ${INTERRUPT_GRACE_MS}): the page rule would restart ` +
					`${brief(rec.text)}`);
				console.log(`[check-sleep] ${label}: prompt back in ${rec.promptMs} ms, ` +
					`R=${rec.rVar}/${rec.rStatus}, restarts ${rec.restarts}, ` +
					`beat age while queued ${rec.maxQueuedBeatAgeMs} ms`);
			}
		}

		/* 3. CLOCK_MONOTONIC moved by the requested amount, and the guest's
		 * own shell really cannot express a fraction (the reason 3c goes
		 * through the adapter entry). */
		{
			const r = child(['--monotonic']);
			const line = r.stdout.split('\n').reverse().find((l) => l.startsWith('MONO '));
			let out = null;
			try { out = line ? JSON.parse(line.slice(5)) : null; } catch { out = null; }
			const label = 'CLOCK_MONOTONIC';
			if (check(!r.timedOut && !!out,
				`${label}: the case did not report (${r.timedOut ? 'timed out' : brief(r.stderr)})`)) {
				const s1 = out.sleep1 || {};
				check(s1.exit === 0, `${label}: \`sleep 1\` exited ${s1.exit}`);
				check(s1.wallMs >= SLEEP1_MIN_MS && s1.wallMs <= SLEEP1_MAX_MS,
					`${label}: \`sleep 1\` took ${s1.wallMs} ms of wall time, want ` +
					`[${SLEEP1_MIN_MS}, ${SLEEP1_MAX_MS}]`);
				check(s1.monoMs >= 1000,
					`${label}: \`sleep 1\` moved the clock by ${s1.monoMs} ms, want >= 1000`);
				check(s1.monoMs <= s1.wallMs + MONO_SLACK_MS,
					`${label}: \`sleep 1\` moved the clock by ${s1.monoMs} ms but only ` +
					`${s1.wallMs} ms passed -- the clock jumped ahead of the wall clock`);
				const f = out.fractionRejected || {};
				check(/invalid number/.test(String(f.text || '')),
					`${label}: the guest's BusyBox accepted \`sleep 0.3\` ` +
					`(${JSON.stringify(f.text)}); if a rebuilt guest supports it, this ` +
					`gate's sub-second case should use the shell instead of 3c`);
				const s3 = out.sleep300 || {};
				check(s3.rc === '0', `${label}: nanosleep(300 ms) = ${s3.rc}, want 0`);
				check(s3.wallMs >= SLEEP300_MIN_MS && s3.wallMs <= SLEEP300_MAX_MS,
					`${label}: a 300 ms nanosleep took ${s3.wallMs} ms of wall time, ` +
					`want [${SLEEP300_MIN_MS}, ${SLEEP300_MAX_MS}]`);
				check(s3.monoMs >= 300,
					`${label}: a 300 ms nanosleep moved the clock by ${s3.monoMs} ms, ` +
					`want >= 300`);
				check(s3.monoMs <= s3.wallMs + MONO_SLACK_MS,
					`${label}: a 300 ms nanosleep moved the clock by ${s3.monoMs} ms but ` +
					`only ${s3.wallMs} ms passed`);
				console.log(`[check-sleep] ${label}: \`sleep 1\` ${s1.wallMs} ms wall / ` +
					`${s1.monoMs} ms monotonic; 300 ms request ${s3.wallMs} ms wall / ` +
					`${s3.monoMs} ms monotonic; the guest's own \`sleep 0.3\` is ` +
					`rejected (${JSON.stringify(String(f.text || '').slice(0, 40))})`);
			}
		}

		if (failures) {
			console.error(`FAIL: x64-alpine sleep (${failures} assertion(s) failed).`);
			process.exit(1);
		}
		console.log(`PASS: x64-alpine sleep takes wall time and stays interruptible ` +
			`(${checks} checks).`);
		process.exit(0);
	}

	if (process.argv[2] === '--monotonic') await runMonotonic();
	else if (process.argv[2] === '--case') await runCase(process.argv[3]);
	else await parent();
}