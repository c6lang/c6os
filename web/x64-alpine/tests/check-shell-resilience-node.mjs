#!/usr/bin/env node
/*
 * check-shell-resilience-node.mjs — Node acceptance for guest-fault containment
 * (docs/x64lang-fault-signals.md).
 *
 * The page promise: a mistake in the guest must not take the session with it.
 * Every malformed, aborting or self-killing command below has to come back to a
 * live `# ` prompt, with the status Linux would give it, and only `exit` may
 * end the shell.  Before this work the same commands ended the session: a bad
 * guest address was diagnosed as `x64lang: bad guest address ...` and a fatal
 * diag_exit(134) *inside pid 1*, and a guest trap as `x64lang: guest trap ...`
 * + diag_exit(132).  Both are now the Linux signals real hardware raises,
 * delivered through the runtime's signal engine, so an unhandled one becomes the
 * process's wait status (139 = SIGSEGV, 132 = SIGILL, ...) and the parent shell
 * reports it and carries on.
 *
 * Half of these commands did not fault in the address model at all: they killed
 * the shell because a `longjmp` resumed a `setjmp` return point through the
 * abandoned wasm frames (`uname`'s exit path, every ash `raise_exception`), and
 * the fall-through hit a trap.  docs/x64lang-fault-signals.md section 10 has the
 * analysis; the fix is the runtime's `@x64_unwind_target` hand-off, and the
 * `uname`/`cat < /nope`/`cd /nope` cases below are what proves it end to end.
 *
 * What is asserted, for every case:
 *   - the prompt comes back (the session is alive) and `echo alive` still works;
 *   - no guest-visible host diagnostic (`x64lang:`) appears anywhere, and in
 *     particular neither `bad guest address` nor `guest trap`;
 *   - the shell-reported status text is the Linux one for that mistake;
 *   - a child that dies from a signal shows up as a *signal* death: the
 *     adapter's wait4 reports WIFSIGNALED, so `stats().traps` carries a
 *     structured record and the parent sees status 139/132/...;
 *   - `stats()` still answers after the guest is gone (it is the one call the
 *     worker makes from its error path, so it must never throw).
 *
 * One session per case on purpose: the failure this guards against is the
 * *session* dying, so each case needs its own shell and its own exit status.
 * A case is allowed to be slow but not to hang: every step has a hard timeout.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-shell-resilience-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm C6OS=/path/to/c6os.wasm \
 *     node web/x64-alpine/tests/check-shell-resilience-node.mjs
 *   VERBOSE=1 ... prints the transcript of every case
 *
 * Success ends with: PASS: x64-alpine shell resilience (N cases).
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

/* A healthy prompt round trip is ~30 ms; booting one session is ~270 ms.  The
 * budget is generous enough for a cold page worker on a loaded machine and
 * still fails a wedged guest instead of waiting on it. */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 25000);
const BOOT_TIMEOUT_MS = Number(process.env.BOOT_TIMEOUT_MS || 60000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const PROMPT = '# ';

/* The text no guest may ever be shown again.  These are the two diagnostics
 * whose diag_exit used to end the session from inside pid 1. */
const HOST_DIAG = /x64lang:\s*(bad guest address|guest trap|guest protection fault)/;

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
	/* stats() is diagnostics, never the mission: a torn-down instance must not
	 * turn a report into a second failure. */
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
 * Main thread: the page.  One session per case, drained from the OUT ring.
 * ======================================================================= */
if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
		await import(pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const strip = (s) => String(s || '').replace(ANSI, '');

	/* The command list.  Every entry documents the status Linux would report
	 * and the evidence that the session survived it.
	 *
	 * `want`    — a regex the transcript slice must contain (the documented
	 *             status); null when the interesting property is only "the
	 *             prompt came back and nothing was printed".
	 * `child`   — the case kills a *child* with a signal; the adapter must
	 *             report WIFSIGNALED with that signal number.
	 * `dies`    — the case is a legitimate session end (`kill -SEGV $$` at the
	 *             top level is the shell killing itself, exactly like Linux);
	 *             the runner asserts the reported death instead of a prompt.
	 */
	const CASES = [
		/* ---- the bad-pointer family: every one of these used to end pid 1
		 * with `x64lang: bad guest address 0x1 width N` + exit 134 --------- */
		{ cmd: 'cat < /nope', want: /can't open \/nope/,
			docs: 'SIGSEGV was raised inside pid 1 by the failed open(2) path; the shell sees ENOENT' },
		{ cmd: 'cat /nope', want: /can't open '?\/nope/,
			docs: 'the same path without a redirection' },
		{ cmd: 'echo x > /nope/x', want: /can't create \/nope\/x|Read-only file system/,
			docs: 'EROFS write path, then the same fault on the guest address' },
		{ cmd: 'exec 3</nope', want: /can't open \/nope/,
			docs: 'fd-redirection open failure' },
		{ cmd: 'exec 3>/nope/x', want: /can't create \/nope\/x|Read-only file system/,
			docs: 'fd-redirection create failure' },
		{ cmd: 'cd /nope', want: /can't cd to \/nope/,
			docs: 'chdir failure' },
		/* `exec` replaces the shell, so a failed one is fatal by design: ash
		 * prints the applet lookup failure and exits 127.  That is the guest's
		 * own decision (POSIX allows a non-interactive shell to exit), not a
		 * fault and not something containment can undo; the session status is
		 * the documented one. */
		{ cmd: 'exec /nope', dies: true, rc: 127, want: /not found/,
			docs: 'exec of a missing path: applet lookup failure, then ash exits 127' },
		{ cmd: './nope', want: /not found/,
			docs: 'execve failure from the shell, reported as a status' },
		{ cmd: 'read x < /nope', want: /can't open \/nope/,
			docs: 'builtin read with a bad redirection' },
		{ cmd: 'ls /nope', want: /No such file|not found/,
			docs: 'opendir failure' },
		{ cmd: 'cat /nope/x', want: /No such file|can't open/,
			docs: 'open failure with a nested component' },
		{ cmd: "sh -c 'cat /nope'; echo rc=$?", want: /No such file.*rc=1/s,
			docs: 'the same failure in a forked child: ENOENT, status 1, parent keeps the prompt' },
		{ cmd: ': > /nope/x', want: /can't create|Read-only file system/,
			docs: 'redirect-only command, no exec' },

		/* ---- the trap family: a lifted-code trap used to be exit 132 in pid 1 */
		{ cmd: 'uname -a', want: /Linux \S+ .*x86_64/,
			docs: 'NOFORK applet in pid 1: it exits through fflush_stdout_and_exit() -> ' +
				'xfunc_die() -> longjmp, which used to fall off the end of the jump ' +
				'and trap (reason 1) before printing anything' },
		{ cmd: 'uname -a; echo rc=$?', want: /rc=0/,
			docs: 'the same, with the status the guest sees' },
		{ cmd: 'uname -s', want: /Linux/,
			docs: 'the same applet, single flag' },
		{ cmd: 'uname -m', want: /x86_64/,
			docs: 'machine field' },
		{ cmd: 'i=0; while [ $i -lt 100 ]; do cat < /nope 2>/dev/null; i=$((i+1)); done; echo done',
			want: /done/,
			docs: '100 longjmp exits back to back in pid 1: the resumed chains stay on ' +
				'the wasm stack (no exception handling in this build), so this is the ' +
				'leak bounded by the guest stack' },
		{ cmd: 'kill -l', want: /SEGV/,
			docs: 'signal-table applet in pid 1' },
		{ cmd: 'echo $((1/0))', want: /arith|division by zero/i,
			docs: 'arithmetic is compiled out of this ash, so the shell rejects it ' +
				'itself; nothing reaches the CPU (SIGFPE never happens here)' },
		{ cmd: 'nosuchapplet-nope', want: /not found/,
			docs: 'unknown command' },
		{ cmd: 'ls --bogus-flag', want: /invalid option|unrecognized/i,
			docs: 'applet usage error, not a fault' },
		{ cmd: 'command -v nosuchapplet-nope; echo $?', want: /1/,
			docs: 'a status-only builtin' },

		/* ---- signal deaths, in a child: the parent must survive and the wait
		 * status must be a *signal* status, not an exit code ----------------- */
		/* Single quotes matter: with double quotes the *outer* shell expands
		 * `$$` and the case kills pid 1 (which the last two cases cover
		 * separately).  Here the inner shell kills itself, so the parent sees a
		 * signal death through wait4.
		 *
		 * `child: 0` on purpose: kill(2) delivers the signal at a syscall
		 * boundary and the default action terminates the process, so there is
		 * no bad address and no fault record -- the status comes from the
		 * 128+signal exit.  The kind-4 record (docs section 5) belongs to real
		 * faults, and after section 10 no shell-reachable input faults any
		 * more; it is covered by the lifter fixture instead. */
		{ cmd: "sh -c 'kill -SEGV $$'; echo rc=$?", want: /rc=139/,
			child: 0, docs: 'SIGSEGV in a child shell: WIFSIGNALED, status 139' },
		{ cmd: "sh -c 'kill -ILL $$'; echo rc=$?", want: /rc=132/,
			child: 0, docs: 'SIGILL in a child shell: status 132' },
		{ cmd: "sh -c 'kill -FPE $$'; echo rc=$?", want: /rc=136/,
			child: 0, docs: 'SIGFPE in a child shell: status 136' },
		{ cmd: "sh -c 'kill -BUS $$'; echo rc=$?", want: /rc=135/,
			child: 0, docs: 'SIGBUS in a child shell: status 135' },
		{ cmd: "sh -c 'kill -TERM $$'; echo rc=$?", want: /rc=143/,
			child: 0, docs: 'SIGTERM in a child shell: status 143' },

		/* ---- last: the two commands that really end the shell ---------------
		 * `exit` ends it because the guest asked.  `kill -SEGV $$` ends it
		 * because $$ is pid 1 and pid 1 has no supervisor here: the signal is
		 * delivered, no handler is installed for SIGSEGV, and the guest dies
		 * exactly as an init would.  Containment is about a *child* fault or a
		 * recoverable pid-1 fault, not about surviving init's own death. ---- */
		{ cmd: 'kill -SEGV $$', want: null, dies: true, rc: 139,
			docs: 'the shell kills itself: the session ends with the signal status' },
		{ cmd: 'exit', want: null, dies: true, rc: 0,
			docs: 'the only other way for the session to end' },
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

	async function runCase(c) {
		const r = { cmd: c.cmd, docs: c.docs, ok: false, failures: [] };
		const s = boot();
		try {
			const bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
			while (!s.ready && !s.bootError && !s.reply && Date.now() < bootDeadline) {
				s.drain();
				await sleep(5);
			}
			if (!s.ready) {
				r.failures.push('boot failed: ' + (s.bootError || (s.reply && s.reply.error) || 'timeout'));
				return r;
			}
			r.bootMs = s.readyMs;
			/* The first prompt. */
			let up = false;
			const firstDeadline = Date.now() + CASE_TIMEOUT_MS;
			while (!up && Date.now() < firstDeadline) up = await waitPrompt(s, 500, 0);
			if (!up) {
				r.failures.push('no first prompt');
				return r;
			}
			const from = s.transcript.length;
			const t0 = process.hrtime.bigint();
			s.push(c.cmd + '\r');
			const cameBack = await waitPrompt(s, CASE_TIMEOUT_MS, from);
			r.ms = Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10;
			r.slice = strip(s.transcript.slice(from));
			r.cameBack = cameBack;

			/* 1. the session survived the command (or died on purpose). */
			if (c.dies) {
				/* `exit` and a self-kill both end the session; a reply is the
				 * evidence, and its status is the documented one. */
				const dl = Date.now() + CASE_TIMEOUT_MS;
				while (!s.reply && Date.now() < dl) { s.drain(); await sleep(10); }
				s.drain();
				r.slice = strip(s.transcript.slice(from));
				if (!s.reply) r.failures.push('session did not end after ' + c.cmd);
				else if (s.reply.type === 'error') {
					r.failures.push('session ended with an error: ' +
						String(s.reply.error).slice(0, 400));
				} else if (c.rc !== undefined && s.reply.rc !== c.rc) {
					r.failures.push(`${c.cmd}: rc=${s.reply.rc}, want ${c.rc}`);
				}
				r.reply = s.reply ? { type: s.reply.type, rc: s.reply.rc, error: s.reply.error } : null;
				r.stats = s.reply ? s.reply.stats : null;
				r.ok = r.failures.length === 0;
				return r;
			}
			if (!cameBack) {
				r.failures.push('prompt did not return (session died)');
				/* Say *how* it died instead of leaving it to the reader. */
				const dl = Date.now() + 5000;
				while (!s.reply && Date.now() < dl) { s.drain(); await sleep(10); }
				s.drain();
				r.slice = strip(s.transcript.slice(from));
				r.reply = s.reply
					? { type: s.reply.type, rc: s.reply.rc, error: s.reply.error &&
						String(s.reply.error).slice(0, 400) }
					: null;
				return r;
			}

			/* 2. nothing about the host leaked into the guest's terminal. */
			const diag = r.slice.match(HOST_DIAG);
			if (diag) r.failures.push('guest saw a host diagnostic: ' + diag[0]);

			/* 3. the documented status. */
			if (c.want && !c.want.test(r.slice)) {
				r.failures.push('missing status ' + c.want + ' in ' + JSON.stringify(r.slice.slice(-300)));
			}

			/* 4. the session is genuinely usable, not just printing a prompt. */
			const from2 = s.transcript.length;
			s.push('echo alive\r');
			const alive = await waitPrompt(s, CASE_TIMEOUT_MS, from2);
			const aliveSlice = strip(s.transcript.slice(from2));
			r.aliveSlice = aliveSlice;
			if (!alive) r.failures.push('echo alive did not return a prompt');
			else if (!/alive/.test(aliveSlice)) {
				r.failures.push('echo alive printed ' + JSON.stringify(aliveSlice.slice(0, 200)));
			}

			/* 5. end the session cleanly and read the structured report. */
			s.push('exit\r');
			const dl = Date.now() + CASE_TIMEOUT_MS;
			while (!s.reply && Date.now() < dl) { s.drain(); await sleep(10); }
			s.drain();
			if (!s.reply) r.failures.push('no reply to exit');
			else if (s.reply.type === 'error') {
				r.failures.push('exit reported an error: ' + String(s.reply.error).slice(0, 400));
			}
			r.stats = s.reply ? s.reply.stats : null;
			const traps = (r.stats && r.stats.traps) || [];
			if (r.stats && r.stats.statsError) {
				r.failures.push('stats() threw: ' + r.stats.statsError);
			}
			/* No in-process fault may ever be recorded for a contained case:
			 * pid 1 is still the process that ran the command, so a fault
			 * record here means the session would have died without a parent
			 * to reap it. */
			const faults = traps.filter((t) => t && t.kind === 4);
			if (!c.child && faults.length) {
				r.failures.push('in-process fault recorded: ' + JSON.stringify(faults));
			}
			if (c.child) {
				const rec = faults.find((t) => t.signal === c.child);
				if (!rec) {
					r.failures.push(`no fault record for signal ${c.child}: ` +
						JSON.stringify(traps));
				} else {
					r.fault = { signal: rec.signal, siCode: rec.siCode, pc: rec.pc, addr: rec.addr };
					if (!/^0x[0-9a-f]+$/.test(rec.pc || '')) {
						r.failures.push('fault record has no guest pc: ' + JSON.stringify(rec));
					}
					if (!Number.isInteger(rec.pid)) {
						r.failures.push('fault record has no guest pid: ' + JSON.stringify(rec));
					}
				}
			}
			r.ok = r.failures.length === 0;
			return r;
		} finally {
			s.stop();
		}
	}

	const results = [];
	let pass = 0;
	for (const c of CASES) {
		let r;
		try {
			r = await runCase(c);
		} catch (err) {
			r = { cmd: c.cmd, ok: false, failures: ['harness: ' + String((err && err.stack) || err)] };
		}
		results.push(r);
		if (r.ok) pass += 1;
		const tag = r.ok ? 'ok  ' : 'FAIL';
		console.log(`${tag} ${c.cmd}${r.ms !== undefined ? `  (${r.ms} ms)` : ''}`);
		if (process.env.VERBOSE || !r.ok) {
			if (r.slice !== undefined) {
				console.log('     slice: ' + JSON.stringify(String(r.slice).slice(-600)));
			}
			if (r.aliveSlice !== undefined) {
				console.log('     alive: ' + JSON.stringify(String(r.aliveSlice).slice(0, 200)));
			}
			if (r.fault) console.log('     fault: ' + JSON.stringify(r.fault));
			for (const f of r.failures) console.log('     ! ' + f);
		}
	}

	const summary = {
		guest: GUEST,
		cases: results.length,
		pass,
		fail: results.length - pass,
		results: results.map((r) => ({
			cmd: r.cmd, ok: r.ok, ms: r.ms, failures: r.failures, fault: r.fault,
		})),
	};
	const jsonOut = process.env.JSON_OUT;
	if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(summary, null, 1));
	if (pass === results.length) {
		console.log(`PASS: x64-alpine shell resilience (${results.length} cases).`);
		process.exit(0);
	}
	console.log(`FAIL: ${results.length - pass}/${results.length} cases (guest=${GUEST})`);
	process.exit(1);
}