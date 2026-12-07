#!/usr/bin/env node
/*
 * check-kill-semantics-node.mjs — Node acceptance for kill(2) existence
 * semantics in the c6os wasm shell (host adapter, syscall 62).
 *
 * The bug this guards against: `kill -9 <pid>` on a process that was already
 * gone answered *success* (rc=0) and queued SIGKILL onto a freed kernel row.
 * The poison then killed the next process to reuse that slot with exit 137
 * before it ran a single instruction.  Root cause was host-side, in
 * `_runProcess`'s `finally { _activateProcess(saved.currentProc) }`: after an
 * execve the saved predecessor record is `state='replaced'`, and after the
 * replacement exited and released its kernel row the re-activation blindly
 * re-registered the dead pid in the kernel's pid->slot map (a stale entry).
 * The mirror bug was the non-exec exit path: the pid unregistered at *exit*
 * instead of *reap*, so a zombie that `ps` still listed answered -ESRCH
 * (Linux answers 0: the pid resolves until wait(2) reaps it).
 *
 * The fix (all in web/adapter.mjs, kernel untouched):
 *   - `_activateProcess` / `_registerProcessIds` never publish a kernel row
 *     for a `done`/`replaced` record (host fields are still restored);
 *   - syscall 62 is answered from the host process table for pid > 0:
 *       gone (never existed, or reaped)  -> -ESRCH;
 *       zombie (exited, not reaped)     -> 0, never reaching the kernel;
 *       alive                           -> the kernel (validation + delivery).
 *
 * What one session asserts, in order (state carries across steps: `$!`):
 *   1. an exec'd child that exited and was reaped is *gone*: `kill -9` and
 *      `kill -0` both report "No such process" with rc=1 (pre-fix: rc=0);
 *   2. a pid that never existed answers the same way;
 *   3. the shell itself (`kill -0 1`) is alive: rc=0;
 *   4. a live background job dies for real: `kill -9 $!` -> rc=0, and the
 *      slot it frees is reused safely by the following `ps` (no inherited
 *      SIGKILL, no 137);
 *   5. the killed-then-reaped pid is gone again: `kill -0` -> rc=1;
 *   6. the whole transcript carries no `\b137\b` (the poison signature) and
 *      no host diagnostic (`x64lang:`), and `echo alive` still works.
 *
 * NOT covered here, on purpose (documented, code-review covered instead):
 * the zombie branch (`state='done'`, not yet reaped -> kill answers 0).  It
 * cannot be produced deterministically in this harness: `sleep` never
 * completes in the Node worker (no frame source outside the page's idle
 * hook), and ash sweeps `waitpid(-1, WNOHANG)` before running any foreground
 * command, so every child is reaped before the next line can probe it.  The
 * branch is three lines in `sysKill` (`done`/`replaced` -> 0) plus the
 * `rowLive` gate; the reaped/alive/never-exited sides of the same table are
 * what the steps below pin down.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-kill-semantics-node.mjs
 *   VERBOSE=1 ... prints every step's transcript slice
 *
 * Success ends with: PASS: x64-alpine kill(2) semantics (N steps).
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

const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 25000);
const BOOT_TIMEOUT_MS = Number(process.env.BOOT_TIMEOUT_MS || 60000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const PROMPT = '# ';

/* ==========================================================================
 * Worker mode: one guest session, driven from the main thread by SAB bytes.
 * This is the page's own shape (adapter + SabTty + image fs), not a mock.
 * ======================================================================= */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	const load = (name) => import(pathToFileURL(path.join(BASE, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');

	const post = (m) => { try { parentPort.postMessage(m); } catch { /* page gone */ } };
	const safeStats = (rt) => {
		try {
			return rt.stats();
		} catch (err) {
			return { statsError: String((err && err.message) || err) };
		}
	};
	const slim = (s) => (s && !s.statsError ? {
		exitCode: s.exitCode,
		exitNr: s.exitNr,
		traps: s.traps,
		forkCount: s.forkCount,
		execCount: s.execCount,
		signal: s.signal,
		processes: s.processes,
		kernelSlots: s.kernelSlots,
	} : s);

	const t0 = Date.now();
	const tty = new SabTty(workerData.sab, { log: () => {} });
	let rt = null;
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			agentWasm: null,
			image: { manifest, blob, fs: new ImageFs(manifest, blob) },
			fs: new ImageFs(manifest, blob),
			tty,
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			log: () => {},
		});
	} catch (err) {
		post({ type: 'boot-error', error: String((err && err.stack) || err) });
		parentPort.close();
	}
	if (rt) {
		post({
			type: 'ready',
			tReady: Date.now() - t0,
			kernelMemory: rt.kernelMemory ? rt.kernelMemory.buffer.byteLength : null,
			guestMemory: rt.guestMemory ? rt.guestMemory.buffer.byteLength : null,
			signal: rt.signalCapability ? rt.signalCapability() : null,
		});
		try {
			const result = rt.run();
			post({
				type: 'exit',
				rc: result.exitCode,
				exitNr: result.exitNr,
				returned: result.returned,
				stats: slim(safeStats(rt)),
				tDone: Date.now() - t0,
			});
		} catch (err) {
			post({
				type: 'error',
				error: String((err && err.stack) || err),
				stats: slim(safeStats(rt)),
				tDone: Date.now() - t0,
			});
		}
	}
	parentPort.close();
}

/* ==========================================================================
 * Main thread: the page.  One session for the whole scenario -- the steps
 * share shell state (`$!`), so they cannot each get their own shell.
 * ======================================================================= */
if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
		await import(pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const strip = (s) => String(s || '').replace(ANSI, '');

	/* The scenario.  `want` matches the step's transcript slice (the echoed
	 * command line is part of it, so the patterns target the *output*: the
	 * echo's own text is `rc=$?`, never `rc=0`/`rc=1`). */
	const STEPS = [
		{ cmd: "sh -c 'exit 0' &", want: null,
			docs: 'background child: it execs and exits on its own' },
		{ cmd: 'wait', want: null,
			docs: 'reap it: the record is `reaped` from here on' },
		{ cmd: 'kill -9 $!; echo rc=$?',
			want: /can't kill pid \d+: No such process[\s\S]*rc=1/,
			docs: 'a reaped pid resolves to nothing: ESRCH, rc=1 (pre-fix: rc=0 + a poisoned row)' },
		{ cmd: 'kill -0 $!; echo rc=$?',
			want: /can't kill pid \d+: No such process[\s\S]*rc=1/,
			docs: 'the existence probe agrees with the kill' },
		{ cmd: 'kill -9 9999; echo rc=$?',
			want: /can't kill pid 9999: No such process[\s\S]*rc=1/,
			docs: 'a pid that never existed' },
		{ cmd: 'kill -0 1; echo rc=$?', want: /rc=0/,
			docs: 'the shell itself is alive: rc=0' },
		{ cmd: 'sleep 300 &', want: null,
			docs: 'a live background job (its slot will be freed by the kill)' },
		{ cmd: 'kill -9 $!; echo rc=$?', want: /rc=0/,
			docs: 'killing a live pid succeeds and delivers (wait4 sees status 137 in the guest log)' },
		{ cmd: 'ps', want: /busybox sh/,
			docs: 'the freed slot is reused safely: no inherited SIGKILL, ps runs' },
		{ cmd: 'kill -0 $!; echo rc=$?',
			want: /can't kill pid \d+: No such process[\s\S]*rc=1/,
			docs: 'the killed-then-reaped pid is gone again' },
		{ cmd: 'echo alive', want: /alive/,
			docs: 'the session is still usable' },
	];

	/* ---------------------------------------------------------------- runner */
	function boot() {
		const sab = createTtySab();
		const views = attachTtyViews(sab);
		const ctrl = views.ctrl;
		const dec = new TextDecoder('utf-8');
		const s = {
			sab, views, ctrl, dec,
			transcript: '',
			reply: null,
			ready: false,
			readyMs: null,
			t0: Date.now(),
			bootError: null,
		};
		s.drain = () => {
			for (;;) {
				const h = Atomics.load(ctrl, I.OUT_HEAD);
				const t = Atomics.load(ctrl, I.OUT_TAIL);
				const avail = h - t;
				if (avail <= 0) return;
				const n = Math.min(avail, TTY_LAYOUT.outputCap);
				const b = new Uint8Array(n);
				const start = t & TTY_LAYOUT.outputMask;
				const first = Math.min(n, TTY_LAYOUT.outputCap - start);
				b.set(views.output.subarray(start, start + first), 0);
				if (n > first) b.set(views.output.subarray(0, n - first), first);
				Atomics.store(ctrl, I.OUT_TAIL, t + n);
				Atomics.notify(ctrl, I.OUT_TAIL);
				s.transcript += dec.decode(b, { stream: true });
			}
		};
		s.push = (text) => {
			const bytes = new TextEncoder().encode(text);
			let off = 0;
			let spins = 0;
			while (off < bytes.length) {
				const h = Atomics.load(ctrl, I.IN_HEAD);
				const t = Atomics.load(ctrl, I.IN_TAIL);
				const free = TTY_LAYOUT.inputCap - (h - t);
				if (free <= 0) {
					s.drain();
					if (spins++ > 1e6) throw new Error('input ring full');
					continue;
				}
				const n = Math.min(free, bytes.length - off);
				views.input.set(bytes.subarray(off, off + n), h & TTY_LAYOUT.inputMask);
				Atomics.store(ctrl, I.IN_HEAD, h + n);
				Atomics.notify(ctrl, I.IN_HEAD);
				off += n;
			}
		};
		s.worker = new Worker(new URL(import.meta.url), {
			workerData: { mode: 'guest', sab },
		});
		s.worker.on('message', (m) => {
			if (m.type === 'ready') {
				s.ready = true;
				s.readyMs = m.tReady;
				s.bootInfo = m;
			} else if (m.type === 'boot-error') {
				s.bootError = m.error;
			} else {
				s.reply = m;
			}
		});
		s.worker.on('error', (err) => {
			s.reply = { type: 'error', error: String((err && err.stack) || err) };
		});
		s.worker.on('exit', (code) => {
			if (!s.reply) s.reply = { type: 'error', error: `worker exited ${code}` };
		});
		const timer = setInterval(s.drain, 1);
		s.stop = () => {
			clearInterval(timer);
			try { s.worker.terminate(); } catch { /* gone */ }
		};
		return s;
	}

	/* Wait until the transcript, from `from` on, ends with a prompt.  A reply
	 * from the worker means the session ended, which is reported, never waited
	 * on. */
	async function waitPrompt(s, timeoutMs, from) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			s.drain();
			if (s.transcript.slice(from).endsWith(PROMPT)) return true;
			if (s.reply) { s.drain(); return s.transcript.slice(from).endsWith(PROMPT); }
			await sleep(2);
		}
		return false;
	}

	const results = [];

	async function runStep(s, st) {
		const r = { cmd: st.cmd, docs: st.docs, ok: false, failures: [] };
		const from = s.transcript.length;
		const t0 = process.hrtime.bigint();
		s.push(st.cmd + '\r');
		const cameBack = await waitPrompt(s, CASE_TIMEOUT_MS, from);
		r.ms = Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10;
		r.slice = strip(s.transcript.slice(from));
		if (!cameBack) r.failures.push('prompt did not return (session died)');
		if (st.want && !st.want.test(r.slice)) {
			r.failures.push(`missing ${st.want} in ${JSON.stringify(r.slice.slice(-300))}`);
		}
		r.ok = r.failures.length === 0;
		return r;
	}

	const s = boot();
	let exitCode = 1;
	try {
		const bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
		while (!s.ready && !s.bootError && !s.reply && Date.now() < bootDeadline) {
			s.drain();
			await sleep(5);
		}
		let up = false;
		if (!s.ready) {
			console.log('FAIL: boot failed: ' +
				(s.bootError || (s.reply && s.reply.error) || 'timeout'));
		} else {
			const firstDeadline = Date.now() + CASE_TIMEOUT_MS;
			while (!up && Date.now() < firstDeadline) up = await waitPrompt(s, 500, 0);
			if (!up) console.log('FAIL: no first prompt');
		}

		if (s.ready && up) {
			let ranAll = true;
			for (const st of STEPS) {
				let r;
				try {
					r = await runStep(s, st);
				} catch (err) {
					r = { cmd: st.cmd, ok: false, failures: ['harness: ' + String((err && err.stack) || err)] };
				}
				results.push(r);
				console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${st.cmd}${r.ms !== undefined ? `  (${r.ms} ms)` : ''}`);
				if (process.env.VERBOSE || !r.ok) {
					if (r.slice !== undefined) {
						console.log('     slice: ' + JSON.stringify(String(r.slice).slice(-600)));
					}
					for (const f of r.failures) console.log('     ! ' + f);
				}
				/* A failed or prompt-less step ends the scenario: the remaining
				 * steps depend on the state the failed one was supposed to set. */
				if (!r.ok || !r.slice) { ranAll = false; break; }
			}
			const stepsOk = ranAll && results.length === STEPS.length;
			/* Whole-transcript assertions: the poison signature and any host
			 * diagnostic would show up in *some* step's output, but a global pass
			 * catches them even when the step that produced them looked fine. */
			const full = strip(s.transcript);
			const globals = [];
			if (/\b137\b/.test(full)) {
				globals.push('transcript contains 137 (a process died from an inherited SIGKILL)');
			}
			if (/x64lang:/.test(full)) {
				globals.push('transcript contains a host diagnostic (x64lang:)');
			}
			for (const g of globals) console.log('FAIL global: ' + g);

			/* End the session cleanly and read the structured report. */
			let exitOk = true;
			s.push('exit\r');
			const dl = Date.now() + CASE_TIMEOUT_MS;
			while (!s.reply && Date.now() < dl) { s.drain(); await sleep(10); }
			s.drain();
			if (!s.reply) { exitOk = false; console.log('FAIL: no reply to exit'); }
			else if (s.reply.type === 'error') {
				exitOk = false;
				console.log('FAIL: exit reported an error: ' +
					String(s.reply.error).slice(0, 400));
			}

			if (stepsOk && !globals.length && exitOk) {
				console.log(`PASS: x64-alpine kill(2) semantics (${results.length} steps + globals).`);
				exitCode = 0;
			} else {
				const bad = results.filter((r) => !r.ok).length + globals.length + (exitOk ? 0 : 1);
				console.log(`FAIL: ${bad} failing check(s) ` +
					`(steps ${results.length}/${STEPS.length} run, guest=${GUEST})`);
			}
		}
	} finally {
		s.stop();
	}
	process.exit(exitCode);
}
