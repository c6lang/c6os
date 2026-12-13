#!/usr/bin/env node
/*
 * check-tty-nested-node.mjs — a *nested* pseudo-terminal, the way `/tty` wants
 * one, proven headlessly on the page's real stack (c6os.wasm + web/vfs.mjs +
 * web/adapter.mjs).
 *
 * THE BUG THIS PINS
 *   `/tty` inside the uya-agent TUI on the deployed page did not open a tab
 *   inside the agent: the report is "直接退到 tty 了，不是在 uya-agent 里创建一
 *   个新的 tty".  A tab is a second terminal *inside* the agent, which means:
 *   the agent keeps the master end of a fresh pair, a **forked** child gets the
 *   slave as its controlling terminal and runs `$SHELL`, and the agent's own
 *   terminal (fd 0/1/2 on the console) is never handed away.
 *
 * TWO CASES, BOTH THROUGH THE DEPLOYED CODE PATHS
 *
 *   nested — the whole shape without the agent binary: the host allocates the
 *            pair from the guest's own syscall path (open /dev/ptmx, unlockpt,
 *            TIOCGPTN, open /dev/pts/N with O_NOCTTY, TIOCSWINSZ) exactly like
 *            the agent's parent half; then the **real BusyBox ash** on the
 *            console forks a child (`sh -c ...`) that opens the slave, writes
 *            to it, blocks reading a line from it, and exits.  The host plays
 *            the agent's other half: it reads and writes the *master*.  What
 *            this proves, end to end:
 *              - the pair's two directions carry data through the line
 *                discipline (master -> canonical line -> slave `read`, and
 *                slave -> OPOST -> master), with the child a forked+exec'd
 *                guest process (so wasm_proc_clone really shares the pty
 *                object instead of copying it);
 *              - the child exiting closes the slave end, and the *master* read
 *                answers -EIO instead of hanging or pretending EOF;
 *              - poll(master) reports POLLIN|POLLHUP for the hung-up pair and
 *                stays at 0 on an idle pair;
 *              - the console (fd 0/1/2) still works after all of it, i.e. the
 *                nested terminal did not take the outer shell's terminal.
 *
 *   agent  — the shipped `uya-agent` TUI, driven through the real SabTty
 *            ring, booted the way the deployed page boots it: the
 *            **single-file container** (`image/image-uya.c6img.gz`, parsed
 *            with web/image-firmware.mjs exactly like web/worker.js)
 *            supplies both the guest (/bin/busybox, kind:"image") and the
 *            agent (the installed kind:"program" row
 *            /usr/local/bin/uya-agent, reached by execve through PATH),
 *            with `consolePty: true` and worker.js's envp.  `/tty` must stay
 *            inside the agent.  After Enter on the palette entry the TUI
 *            frame must still be on screen, the guest shell must NOT get its
 *            prompt back, and the agent process must still be running.  The
 *            case also records what the agent's parent half did (the pty
 *            pair it allocated) so a regression in the pty API is reported
 *            at the call that broke, not as "the TUI vanished".
 *
 * WHY THE BOOT CHANGED
 *   This case used to boot two loose assets (build/busybox-sh-uya.wasm plus
 *   build/uya-agent-tui.wasm.gz through the adapter's runModule path).  That
 *   prebuilt agent imports only `linux.syscall`, `env.__x64_host_arge{nc,c}`,
 *   `env.__x64_host_env` and `env.__x64_host_arg` -- no fork/execve/wait4
 *   bridge -- so `/tty` could only answer `fork 失败`
 *   （进程/内存不够） and no pane could ever exist on that route.  The
 *   container route runs the same agent through the kernel's own fork/execve
 *   path, which opens a pane.
 *
 *   The two pane assertions after `/tty` are the ones that separate a real pane
 *   from a frame that merely mentions one: the pane's own ash prompt (`/ #`)
 *   appears, and a line typed at the pane (`echo PANETN1`) both echoes and
 *   executes (>= 2 marker hits).  The marker check is anchored on the prompt,
 *   because this transcript also carries the TUI's chat box, which echoes
 *   typed text and would otherwise fake the hit count on its own.
 *
 * WHAT THE EXIT/ENDPOINT ASSERTIONS READ ON THIS ROUTE
 *   The two-asset route answered the last two assertions from the adapter's
 *   *module* record: `stats.moduleRuns[0].returned` (false = the agent left
 *   through `exit(2)` rather than returning from main) and `stats.agent.offline`
 *   (the launch policy's `UYA_AGENT_OFFLINE=1` opt-in, see
 *   planAgentModuleArgv).  Neither exists here.  The agent is an installed
 *   `kind:"program"` started through `execve`, so there is no module run at all,
 *   and `_agentModuleArgv` -- the only writer of `stats.agent` -- is never
 *   called; `stats.agent` stays null.  The two assertions at the end of the
 *   case read the evidence this route really has:
 *     - `stats.processes` rows (`stats()`).  execve keeps the pid, so the row
 *       whose argv names uya-agent is the agent's own record, carrying `state`
 *       ('done' once its image stopped) and `exitCode` (the status the adapter
 *       recorded, `proc.exitCode = rc & 0xff`).  A signal death shows
 *       128+sig, so requiring 0 excludes that too;
 *     - the execve request's `envp`, captured by wrapping `_runExec` in the
 *       worker (`_runExec(proc, req)` takes `req.envp` from the syscall arm).
 *       `stats()` publishes no envp, so on this route that capture is the only
 *       way to read the environment the agent started with.  The case exports
 *       the dead endpoint in the *shell*, and the agent inherits it through
 *       that execve -- the container route configures the endpoint by envp, not
 *       by the `UYA_AGENT_OFFLINE` opt-in (planAgentModuleArgv is not on this
 *       path; check-single-file-boot-node.mjs documents the same limit).
 *   The honest limit: no per-process field separates "left through exit(2)"
 *   from "returned from main()" -- both converge on the same
 *   `proc.exitCode = rc & 0xff; proc.state = 'done'` -- so these assertions pin
 *   the stop, the exit status and the endpoint source, and additionally assert
 *   that NO module-return record exists.  They do not reproduce the old
 *   `returned === false` bit, which this route cannot express.
 *
 * OWNERSHIP NOTE
 *   The agent binary is a prebuilt artifact.  This case asserts the
 *   *user-visible* contract ("/tty opens a real pane inside the agent, and the
 *   console keeps its own terminal") and pins the pty half the kernel/VFS must
 *   provide for the tab, so a regression in either half is reported at the call
 *   that broke instead of as "the TUI vanished".
 *
 * Usage:
 *   node web/x64-alpine/tests/check-tty-nested-node.mjs            # both cases
 *   node web/x64-alpine/tests/check-tty-nested-node.mjs --case nested
 *   node web/x64-alpine/tests/check-tty-nested-node.mjs --case agent
 *   TRACE=1 node ... --case nested      # console/pane transcripts
 *
 * Assets come from this checkout (web/x64-alpine/{build,image,c6os}): the
 * `nested` case uses GUEST (build/busybox-sh-uya.wasm) + image/manifest.json,
 * the `agent` case uses CONTAINER (image/image-uya.c6img.gz).  Both are
 * overridable through the same-named environment variables.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
/* The deployed page's single-file boot: one container carries the guest
 * image *and* the installed wasm modules, the agent among them (see
 * web/worker.js). */
const CONTAINER = process.env.CONTAINER
	? path.resolve(process.env.CONTAINER)
	: path.join(BASE, 'image', 'image-uya.c6img.gz');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const WEB = path.join(BASE, 'web');
/* The `agent` case's own waits add up to more than two minutes when `/tty`
 * opens a pane that never answers (the pane assertions each spend their
 * 30 s window), so the per-case budget has to exceed that or a real
 * regression is reported as an opaque SIGTERM instead of named failures.
 * The CI runner's own per-suite budget is 300 s, which this matches. */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 300000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function plain(text) { return String(text || '').replace(ANSI, ''); }

/* Linux wire values the assertions spell out. */
const O_RDWR = 2;
const O_NOCTTY = 0x100;
const TIOCSPTLCK = 0x40045431;
const TIOCGPTN = 0x80045430;
const TIOCGWINSZ = 0x5413;
const TIOCSWINSZ = 0x5414;
const EIO = -5;
const POLLIN = 0x1;
const POLLOUT = 0x4;
const POLLHUP = 0x10;

/* =========================================================================
 * Worker mode: boot the page stack with the real agent and just run it.  The
 * driver (the parent process) owns the console SAB; this side only reports the
 * final result, exactly like tests/smoke-worker.mjs.
 * ====================================================================== */
if (!isMainThread && workerData && workerData.mode === 'agent-run') {
	const load = (name) => import(pathToFileURL(path.join(WEB, name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');
	const firmware = await load('image-firmware.mjs');
	const tty = new SabTty(workerData.sab, { log: () => {} });
	/* The production boot: parse the container, take its guest module and the
	 * installed-modules table, and hand both to the runtime.  Nothing here
	 * stages a loose agent asset -- `uya-agent` at the prompt resolves through
	 * the container's kind:"program" row and the kernel's execve path. */
	const parsed = firmware.parseFirmwareContainerAny(
		gunzipSync(fs.readFileSync(CONTAINER)));
	const guest = firmware.firmwareGuestModule(parsed);
	if (!guest) throw new Error('container carries no guest module');
	const manifest = parsed.manifest;
	const blob = parsed.blob;
	const fsys = new ImageFs(manifest, blob);
	fsys.cwd = '/';
	/* Count what the agent's parent half asks the pty for.  The test owns this
	 * object, so wrapping it observes the deployed VFS rather than replacing
	 * it -- every call still lands in vfs.mjs.  The same counts go into a
	 * shared word so the driver can take them *before* `/tty` and measure the
	 * pane's own allocation, instead of reading one total at exit (the console
	 * pty allocates a master at boot, so a bare total would be satisfied
	 * without any pane at all). */
	const ptyCalls = { masters: 0, slaves: 0, ioctls: {}, frames: 0 };
	const ptyCounts = new Int32Array(workerData.ptySab);
	const wrap = (name, slot) => {
		const orig = Object.getPrototypeOf(fsys)[name];
		Object.getPrototypeOf(fsys)[name] = function (...a) {
			ptyCalls[name] += 1;
			Atomics.add(ptyCounts, slot, 1);
			return orig.apply(this, a);
		};
	};
	ptyCalls.openPtyMaster = 0;
	ptyCalls.openPtySlave = 0;
	wrap('openPtyMaster', 0);
	wrap('openPtySlave', 1);
	/* The adapter's own [x4d] lines name the image an execve swapped in; that
	 * is the only place the container route says which program ran.  Keep the
	 * last few so the driver can report the agent's launch instead of
	 * guessing. */
	const x4dLogs = [];
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest, blob, fs: fsys },
		modules: parsed.modules.size
			? { manifest, modules: parsed.modules } : undefined,
		fs: fsys,
		tty,
		/* worker.js's own boot shape: the console becomes a real pty slave so
		 * the shell has job control, and the agent is launched through the
		 * same PATH the deployed page uses (see web/worker.js). */
		consolePty: true,
		argv: ['/bin/sh'],
		/* Exactly worker.js's envp order.  The TUI reads TERM for its colour
		 * depth and SHELL for the `/tty` pane's command. */
		envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
			'HOME=/root',
			'SHELL=/bin/sh',
			'TERM=xterm-256color',
			'COLORTERM=truecolor',
		],
		log: (line) => {
			const s = String(line);
			if (s.includes('[x4d]') && (s.includes('exec') ||
				s.includes('fork') || s.includes('runModule'))) {
				x4dLogs.push(s);
				if (x4dLogs.length > 40) x4dLogs.shift();
			}
		},
	});
	/* The execve requests this boot handed to the adapter's image swap, in
	 * order.  `stats()` publishes no envp, so on the container route this
	 * capture is the only readable record of the environment the agent
	 * started with -- which is what tells the endpoint apart from the
	 * `UYA_AGENT_OFFLINE` opt-in (that one lives in planAgentModuleArgv, and
	 * this route never calls it).  `_runExec(proc, req)` is the single image
	 * swap for both the syscall arm and the Asyncify `__x64_host_execve`
	 * bridge, and every call site reaches it through `this.`, so wrapping the
	 * prototype observes the deployed code path without replacing it. */
	const execReqs = [];
	const rtProto = Object.getPrototypeOf(rt);
	const origRunExec = rtProto._runExec;
	rtProto._runExec = function (proc, req) {
		try {
			execReqs.push({
				pid: proc ? proc.pid : null,
				path: req && req.path,
				argv: (req && Array.isArray(req.argv)) ? req.argv.slice() : [],
				envp: (req && Array.isArray(req.envp)) ? req.envp.slice() : [],
			});
		} catch { /* never let bookkeeping break the swap */ }
		return origRunExec.call(this, proc, req);
	};
	parentPort.postMessage({ type: 'ready' });
	let out;
	try {
		const result = rt.run();
		out = {
			type: 'exit', rc: result.exitCode, returned: !!result.returned,
			stats: rt.stats(), ptyCalls, fdCounts: fsys.fdCounts(),
			x4dLogs, execReqs,
		};
	} catch (err) {
		out = {
			type: 'error', error: String((err && err.stack) || err),
			stats: rt.stats(), ptyCalls, fdCounts: fsys.fdCounts(),
			x4dLogs, execReqs,
		};
	}
	parentPort.postMessage(out);
	process.exit(0);
}

/* =========================================================================
 * Child mode: one case, one guest boot, one JSON line on stdout.
 * ====================================================================== */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(
		pathToFileURL(path.join(WEB, 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(path.join(WEB, 'vfs.mjs')).href);
	const { SabTty } = await import(
		pathToFileURL(path.join(WEB, 'tty-host.mjs')).href);
	const firmware = await import(
		pathToFileURL(path.join(WEB, 'image-firmware.mjs')).href);
	const { createTtySab, attachTtyViews, TTY_INDEX: I, TTY_LAYOUT } = await import(
		pathToFileURL(path.join(WEB, 'tty-layout.mjs')).href);

	const t0 = Date.now();
	const checks = [];
	const fail = [];
	const notes = [];
	function want(label, got, expected) {
		const ok = got === expected;
		checks.push({ label, ok, got: JSON.stringify(got), expected: JSON.stringify(expected) });
		if (!ok) fail.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
		return ok;
	}
	function wantTrue(label, cond, detail) {
		const ok = !!cond;
		checks.push({ label, ok, detail: detail === undefined ? '' : String(detail) });
		if (!ok) fail.push(`${label}${detail ? ' (' + detail + ')' : ''}`);
		return ok;
	}
	function wantMatch(label, text, re) {
		const m = re.exec(String(text || ''));
		const ok = !!m;
		checks.push({ label, ok, detail: ok ? m[0] : 'no match in: ' + JSON.stringify(String(text || '').slice(-400)) });
		if (!ok) fail.push(`${label}: no ${re} in ${JSON.stringify(String(text || '').slice(-400))}`);
		return m;
	}
	const finish = (extra) => {
		const body = {
			case: name,
			ms: Date.now() - t0,
			checks,
			fail,
			notes,
			...extra,
		};
		process.stdout.write(JSON.stringify(body) + '\n');
		process.exit(fail.length ? 1 : 0);
	};

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* ---- the console ring, with a scripted typist ----------------------- */
	class PageTty extends SabTty {
		constructor(sab) {
			super(sab, { log: () => {} });
			this.chunks = [];
			this.events = [];
			this.pending = [];
		}
		drainOut() {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			const part = [Buffer.from(this.outRing.subarray(start, start + first))];
			if (n > first) part.push(Buffer.from(this.outRing.subarray(0, n - first)));
			const bytes = Buffer.concat(part);
			this.chunks.push(bytes);
			this.events.push({ at: Date.now() - t0, text: bytes.toString('utf8') });
			Atomics.store(this.ctrl, I.OUT_TAIL, tail + n);
			Atomics.store(this.ctrl, I.OUT_ACK_BYTES, tail + n);
			Atomics.notify(this.ctrl, I.OUT_TAIL);
		}
		write(bytes) {
			const n = super.write(bytes);
			this.drainOut();
			return n;
		}
		readInto(dst, off, len) {
			this.pump();
			return super.readInto(dst, off, len);
		}
		/* Type the queued lines as the guest asks for input.  This is the
		 * page's keyboard: nothing is written until a read is actually
		 * waiting, so the shell sees a real terminal and not a pre-filled
		 * buffer. */
		pump() {
			while (this.pending.length) {
				const bytes = new TextEncoder().encode(this.pending[0]);
				let off = 0;
				for (;;) {
					const head = Atomics.load(this.ctrl, I.IN_HEAD);
					const tail = Atomics.load(this.ctrl, I.IN_TAIL);
					const free = TTY_LAYOUT.inputCap - (head - tail);
					if (free <= 0) return;
					const n = Math.min(free, bytes.length - off);
					const start = head & TTY_LAYOUT.inputMask;
					const first = Math.min(n, TTY_LAYOUT.inputCap - start);
					this.inRing.set(bytes.subarray(off, off + first), start);
					if (n > first) this.inRing.set(bytes.subarray(off + first, off + n), 0);
					Atomics.store(this.ctrl, I.IN_HEAD, head + n);
					Atomics.notify(this.ctrl, I.IN_HEAD);
					off += n;
					if (off >= bytes.length) break;
				}
				this.pending.shift();
			}
		}
		type(line) { this.pending.push(line); this.pump(); }
		text() { return Buffer.concat(this.chunks).toString('utf8'); }
	}

	/* =====================================================================
	 * Case `nested`
	 * ================================================================== */
	if (name === 'nested') {
		const sab = createTtySab();
		const tty = new PageTty(sab);
		let rt = null;
		const mem = () => (rt.currentProc ? rt.currentProc.memory : rt.guestMemory);
		const scratch = () => mem().buffer.byteLength - 8192;
		const call = (nr, ...a) => Number(rt._guestDispatch(
			BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
		const cstr = (p) => {
			const at = scratch() + 4096;
			new Uint8Array(mem().buffer).set(new TextEncoder().encode(p + '\0'), at);
			return at;
		};
		const view = () => new DataView(mem().buffer);
		const trace = (m) => { if (process.env.TRACE) fs.writeSync(2, '[nested] ' + m + '\n'); };
		let G_INT = 0;
		let mfd = -1;
		let sfd = -1;

		/* ---- the page's view of the pane -----------------------------------
		 * The frame runs inside the guest's own blocking poll(), so it must
		 * not issue guest syscalls of its own: the adapter forwards each
		 * pollfd set through one kernel scratch area (S_DATA), and a nested
		 * boot there would clobber the set the adapter is re-probing.  The
		 * page's pane code therefore talks to the deployed VFS directly --
		 * the same vfs.mjs entry points the kernel calls through
		 * c6_wasm_fs_read/c6_wasm_fs_write/c6_wasm_poll_get. */
		const PEN = { buffer: new ArrayBuffer(8192) };
		const pane = { text: '', cursor: 0 };
		const paneEvents = [];
		const state = {
			childPid: 0, sawChild: false, sawGot: false, sawEio: false,
			eioRead: null, pollIdle: null, pollHup: null,
			frames: 0, scriptStep: 0, sentProbe: false, sentExit: false,
			lastStepAt: Date.now(),
		};
		const pollPane = () => (mfd >= 0 ? fsys.ptyPoll(mfd) : 0);
		function readPane(len = 4096) {
			const e = fsys.ptyFor(mfd);
			if (!e) return -9;
			const n = fsys.ptyRead(e, PEN, 0, len);
			if (n > 0) {
				const text = Buffer.from(
					new Uint8Array(PEN.buffer).subarray(0, n)).toString('latin1');
				pane.text += text;
				paneEvents.push({ at: Date.now() - t0, dir: 'out', text });
			}
			return n;
		}
		function writePane(text) {
			const bytes = new TextEncoder().encode(text);
			new Uint8Array(PEN.buffer).set(bytes, 0);
			paneEvents.push({ at: Date.now() - t0, dir: 'in', text });
			return fsys.ptyWrite(fsys.ptyFor(mfd), PEN, 0, bytes.length);
		}

		/* What the person at the pane does next, matched against what the pane
		 * has shown so far. */
		const SCRIPT = [
			{
				name: 'the forked child announces itself on the pane',
				expect: /CHILD=(\d+)/,
				run: (m) => {
					state.sawChild = true;
					state.childPid = Number(m[1]);
					/* Nothing has been typed into the pane yet and we just
					 * drained it: an idle pair must not claim readability. */
					state.pollIdle = pollPane();
					writePane('hello\n');
				},
			},
			{
				name: 'the child read the line the master wrote',
				expect: /GOT=hello/,
				run: () => {
					state.sawGot = true;
					/* The child exits right after this; ask the console shell
					 * for the status it reaps.  The console is a different
					 * terminal, so the pane never sees this. */
					tty.type('echo OUTER=$?\r');
				},
			},
		];

		/* The page's frame slot.  Everything here is host-side: drain the
		 * console, then hand the pane whatever the master has. */
		function frame() {
			state.frames += 1;
			if (process.env.TRACE && (state.frames % 500 === 1 || state.frames < 4)) {
				trace('frame=' + state.frames + ' step=' + state.scriptStep +
					' pid=' + (rt.currentProc && rt.currentProc.pid) +
					' sched=' + JSON.stringify(rt.schedStats) +
					' procs=' + JSON.stringify([...rt.processes.keys()]) +
					' console=' + JSON.stringify(plain(tty.text()).slice(-70)) +
					' pane=' + JSON.stringify(pane.text.slice(-40)));
			}
			tty.drainOut();
			for (;;) {
				const rev = pollPane();
				if ((rev & (POLLIN | POLLHUP)) === 0) break;
				const n = readPane();
				if (n > 0) {
					const seen = pane.text.slice(pane.cursor);
					while (state.scriptStep < SCRIPT.length) {
						const st = SCRIPT[state.scriptStep];
						const m = st.expect.exec(seen);
						if (!m) break;
						pane.cursor += m.index + m[0].length;
						state.scriptStep += 1;
						state.lastStepAt = Date.now();
						trace('step ' + state.scriptStep + ' ' + st.name +
							' matched ' + JSON.stringify(m[0]));
						st.run(m);
					}
					continue;
				}
				if (n === EIO) {
					/* The last slave descriptor is gone: Linux answers EIO
					 * (never 0, never a hang) and poll reports the hangup. */
					state.sawEio = true;
					state.eioRead = n;
					state.pollHup = pollPane();
					break;
				}
				break;
			}
			/* The console shell has reaped the child and printed its status.
			 * The pane is now a master with no slave.  fd 3 is that master,
			 * inherited by every child the console shell forks, so a guest can
			 * be asked what read(2) answers on it: EIO fails `read` at once
			 * (status 1) -- a hang would never print, and a POSIX 0 would look
			 * like a clean EOF.  The poll inside the shell's read builtin has
			 * to report the hangup for this to return at all. */
			const console = plain(tty.text());
			if (!state.sentProbe && /OUTER=7/.test(console)) {
				state.sentProbe = true;
				state.lastStepAt = Date.now();
				trace('console saw OUTER=7; probing the hung-up master');
				tty.type('sh -c \'read y <&3; echo E3=$? >&2\'\r');
			} else if (!state.sentExit && /E3=1/.test(console)) {
				state.sentExit = true;
				state.lastStepAt = Date.now();
				trace('console saw E3=1; leaving the shell');
				tty.type('exit 0\r');
			}
			if (Date.now() - state.lastStepAt > 25000) {
				throw new Error('nested case stalled on "' +
					(state.scriptStep < SCRIPT.length
						? SCRIPT[state.scriptStep].name : 'the console shell') +
					'"; pane=' + JSON.stringify(plain(pane.text).slice(-300)));
			}
		}

		const fsys = new ImageFs(manifest, blob);
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			image: { manifest, blob, fs: fsys },
			fs: fsys,
			tty,
			argv: ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			log: process.env.TRACE_LOG ? (m) => fs.writeSync(2, m + '\n') : () => {},
			trace: !!process.env.TRACE_LOG,
			idle: frame,
		});

		/* ---- the pair, through the guest syscall path ----------------------
		 * This is the sequence the agent's /tty half performs (and what any
		 * terminal emulator on this kernel must be able to do): open
		 * /dev/ptmx, unlockpt(), ptmxname(), then open the slave by name. */
		G_INT = scratch() + 1024;
		mfd = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
		wantTrue('/dev/ptmx opens (the pane half)', mfd >= 3, 'fd=' + mfd);
		view().setInt32(G_INT, 0, true);
		want('unlockpt() (TIOCSPTLCK 0)', call(16, mfd, TIOCSPTLCK, G_INT), 0);
		view().setInt32(G_INT, -1, true);
		const getptn = call(16, mfd, TIOCGPTN, G_INT);
		const pairN = getptn === 0 ? view().getInt32(G_INT, true) : getptn;
		want('TIOCGPTN gives the slave number', pairN, 0);
		const slavePath = '/dev/pts/' + pairN;
		/* O_NOCTTY: the *console* shell must not steal this pair as its own
		 * controlling terminal; the child on the pane is the one that uses it. */
		sfd = call(2, cstr(slavePath), O_RDWR | O_NOCTTY, 0);
		wantTrue(slavePath + ' opens (the slave end)', sfd >= 3, 'fd=' + sfd);
		const woff = scratch() + 2048;
		view().setUint16(woff, 30, true);
		view().setUint16(woff + 2, 100, true);
		want('TIOCSWINSZ on the master', call(16, mfd, TIOCSWINSZ, woff), 0);
		view().setUint16(woff, 0, true);
		view().setUint16(woff + 2, 0, true);
		want('TIOCGWINSZ reads it back', (() => {
			const rc = call(16, mfd, TIOCGWINSZ, woff);
			return rc === 0 ? view().getUint16(woff, true) + 'x' +
				view().getUint16(woff + 2, true) : rc;
		})(), '30x100');
		wantTrue('the master end is the master of the pair',
			(fsys.ptyFor(mfd) || {}).role === 'master', 'fd=' + mfd);
		wantTrue('the slave end is the slave of the same pair',
			(fsys.ptyFor(sfd) || {}).role === 'slave' &&
			fsys.ptyFor(sfd).pair === fsys.ptyFor(mfd).pair, 'fd=' + sfd);
		/* The host keeps the master; the slave descriptor belongs to the child
		 * the console shell is about to fork. */
		want('close(slave) leaves the pair alive for the child',
			call(3, sfd), 0);
		wantTrue('the pair is still one open master after close(slave)',
			(fsys.ptyFor(mfd) || {}).role === 'master', 'fd=' + mfd);
		state.pollIdle = pollPane();
		trace('pair ' + pairN + ' mfd=' + mfd + ' sfd=' + sfd +
			' pollIdle=0x' + (state.pollIdle >>> 0).toString(16));

		/* ---- the guest half: a real ash forks a child onto the pane -------- */
		tty.type('sh -c \'echo CHILD=$$ > /dev/pts/' + pairN +
			'; read x < /dev/pts/' + pairN +
			'; echo GOT=$x > /dev/pts/' + pairN + '; exit 7\'\r');

		let rc = null;
		let trap = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.message) || err);
		}
		tty.drainOut();
		/* Everything the pane produced (the child's last write, if any), then
		 * the guest's own answer for a read on the hung-up master. */
		try { readPane(); } catch { /* the guest is gone; ignore */ }

		const stats = rt.stats();
		const console = plain(tty.text());
		const paneText = plain(pane.text);

		if (process.env.TRACE) {
			console.log('---- console ----');
			console.log(console);
			console.log('---- pane ----');
			console.log(paneText);
			console.log('---- pane events ----');
			for (const e of paneEvents) {
				console.log(`${e.at}ms ${e.dir}: ${JSON.stringify(e.text)}`);
			}
			console.log('---- end ----');
		}

		wantTrue('no guest trap', !trap, trap || '');
		wantTrue('the console shell exited 0', rc === 0, 'rc=' + rc);
		wantTrue('the child ran on the pane', state.sawChild,
			'pane=' + JSON.stringify(paneText.slice(0, 200)));
		wantMatch('the child wrote through the slave', paneText, /CHILD=\d+/);
		wantTrue('the child was a forked guest process (not pid 1)',
			state.childPid > 1, 'pid=' + state.childPid);
		wantTrue('the console shell reaped the child',
			(rt.schedStats.reaps || 0) >= 1, JSON.stringify(rt.schedStats));
		wantMatch('the master-to-slave line reached the child',
			paneText, /GOT=hello/);
		wantTrue('the master read answers -EIO once the child is gone',
			state.sawEio && state.eioRead === EIO,
			'eio=' + state.eioRead + ' seen=' + state.sawEio);
		wantTrue('an idle pair is not readable', (state.pollIdle & POLLIN) === 0,
			'mask=0x' + (state.pollIdle >>> 0).toString(16));
		wantTrue('an idle pair is writable', (state.pollIdle & POLLOUT) !== 0,
			'mask=0x' + (state.pollIdle >>> 0).toString(16));
		wantTrue('a hung-up pair reports POLLIN|POLLHUP',
			(state.pollHup & (POLLIN | POLLHUP)) === (POLLIN | POLLHUP),
			'mask=0x' + (state.pollHup >>> 0).toString(16));
		wantMatch('a guest read(2) on the hung-up master fails at once ' +
			'(EIO, not EOF and not a hang)', console, /E3=1/);
		wantMatch('the console shell survived and read $? on its own terminal',
			console, /OUTER=7/);
		wantTrue('every blocking wait handed the page a frame slot',
			state.frames >= 1 && state.frames === rt.schedStats.idles,
			'frames=' + state.frames + ' idles=' + rt.schedStats.idles);

		finish({
			pane: paneText,
			consoleTail: console.slice(-600),
			sched: rt.schedStats,
			stats: { syscalls: stats.syscalls, traps: stats.traps },
		});
	}

	/* =====================================================================
	 * Case `agent`
	 * ================================================================== */
	if (name === 'agent') {
		const sab = createTtySab();
		const views = attachTtyViews(sab);
		const ctrl = views.ctrl;
		const decoder = new TextDecoder('utf-8');
		let transcript = '';
		let draining = true;
		function drainOutput() {
			while (draining) {
				const head = Atomics.load(ctrl, I.OUT_HEAD);
				const tail = Atomics.load(ctrl, I.OUT_TAIL);
				const avail = head - tail;
				if (avail <= 0) return;
				const n = Math.min(avail, TTY_LAYOUT.outputCap);
				const bytes = new Uint8Array(n);
				const start = tail & TTY_LAYOUT.outputMask;
				const first = Math.min(n, TTY_LAYOUT.outputCap - start);
				bytes.set(views.output.subarray(start, start + first), 0);
				if (n > first) bytes.set(views.output.subarray(0, n - first), first);
				Atomics.store(ctrl, I.OUT_TAIL, tail + n);
				Atomics.notify(ctrl, I.OUT_TAIL);
				transcript += decoder.decode(bytes, { stream: true });
			}
		}
		function push(text) {
			const bytes = new TextEncoder().encode(text);
			let off = 0;
			while (off < bytes.length) {
				const head = Atomics.load(ctrl, I.IN_HEAD);
				const tail = Atomics.load(ctrl, I.IN_TAIL);
				const free = TTY_LAYOUT.inputCap - (head - tail);
				if (free <= 0) { drainOutput(); continue; }
				const n = Math.min(free, bytes.length - off);
				views.input.set(bytes.subarray(off, off + n), head & TTY_LAYOUT.inputMask);
				Atomics.store(ctrl, I.IN_HEAD, head + n);
				Atomics.notify(ctrl, I.IN_HEAD);
				off += n;
			}
		}
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		async function waitForText(marker, timeoutMs, from = 0) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				drainOutput();
				if (transcript.indexOf(marker, from) >= 0) return true;
				await sleep(25);
			}
			return false;
		}
		async function waitForIf(pred, timeoutMs) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				drainOutput();
				if (pred()) return true;
				await sleep(25);
			}
			drainOutput();
			return !!pred();
		}
		/* Plain text from a *raw* transcript offset.  ANSI is stripped inside
		 * the slice only: the stripped text is shorter than the raw one, so
		 * plain(transcript).slice(rawStart) would start past the window the
		 * caller asked about and read ''. */
		const plainFrom = (rawStart) => plain(transcript.slice(rawStart));
		const ptyCounts = new Int32Array(new SharedArrayBuffer(16));
		const ptySnap = () => ({
			masters: Atomics.load(ptyCounts, 0),
			slaves: Atomics.load(ptyCounts, 1),
		});

		const worker = new Worker(new URL(import.meta.url), {
			workerData: { mode: 'agent-run', sab, ptySab: ptyCounts.buffer },
		});
		let reply = null;
		worker.on('message', (m) => {
			if (m.type === 'ready') { reply = reply || 'ready'; return; }
			reply = m;
		});
		worker.on('error', (err) => { reply = { type: 'error', error: String((err && err.stack) || err) }; });
		worker.on('exit', (code) => { if (reply === 'ready' || !reply) reply = { type: 'error', error: 'worker exited ' + code }; });
		const timer = setInterval(drainOutput, 5);
		let ptyCalls = null;
		let stats = null;
		let paneCheck = '';
		let paneEvidence = null;
		try {
			const readyDeadline = Date.now() + 180000;
			while (reply === null && Date.now() < readyDeadline) { drainOutput(); await sleep(25); }
			if (reply !== 'ready') throw new Error('agent worker never ready: ' + JSON.stringify(reply));
			wantTrue('the shell prompt is up', await waitForText('# ', 60000),
				'transcript=' + JSON.stringify(plain(transcript).slice(-200)));
			/* The TUI needs *some* configured endpoint to start: the page no
			 * longer injects the dead loopback triple, so a bare launch runs
			 * on the agent's own https://api.deepseek.com/v1 with no API key
			 * and the agent prints `error: no API key…` instead of the TUI
			 * this case drives.  This case checks the /tty plumbing, not the
			 * network, so it opts into the documented dead endpoint the way
			 * check-single-file-boot-node.mjs does -- exported in the shell,
			 * because the container route starts the agent by execve and
			 * never goes through planAgentModuleArgv(). */
			for (const line of [
				'export UYA_AGENT_BASE_URL=http://127.0.0.1:9/v1',
				'export UYA_AGENT_API_KEY=sk-c6os-x4b-offline',
				'export UYA_AGENT_MODEL=deepseek-chat',
			]) {
				const s = transcript.length;
				push(line + '\r');
				await waitForIf(() => plainFrom(s).includes('# '), 30000);
			}
			const tuiStart = transcript.length;
			/* WHY THIS IS NOT A BARE `uya-agent` -------------------------
			 * The page never starts the agent with a bare name: it passes
			 * adapter.mjs's AGENT_LAUNCH_ARGS ('--tui', '--no-save',
			 * '--no-dsh-config', '--no-mcp', '--no-sandbox',
			 * '--no-worktree', '--agent-home', '/root/.uya-agent',
			 * '--tls-verify=tofu', ...; see AGENT_LAUNCH_ARGS in
			 * web/adapter.mjs, just above planAgentModuleArgv).  One of those
			 * switches is load bearing here, and typing the bare name instead
			 * is what broke this case when the firmware grew its 10th row,
			 * `/usr/bin/git` (110,870,549 B module):
			 *
			 *   a bare `uya-agent` probes git worktrees at startup --
			 *     [x4d] direct execve pid=3 path="/usr/bin/git"
			 *           argv=["git","-C","/","worktree","list","--porcelain"]
			 *     [x4d] exec pid=3 -> installed image /usr/bin/git
			 *           (110870549 B module, sha256 de1c9a2c...)
			 *   -- while the container had no git that probe failed
			 *   immediately; now the probe forks a child whose image is that
			 *   115 MB module, the runtime spins on it, and /tty never
			 *   answers (measured with this exact boot: no in-TUI answer for
			 *   65 s, transcript tail "", 1,363 image setups against 20 on a
			 *   launch that skips the probe).
			 *
			 * `--no-worktree` is the agent's own documented off switch --
			 * its --help says "worktree mode is off (turned off with
			 * --no-worktree or /worktree off)" -- and it is the only
			 * AGENT_LAUNCH_ARGS member that removes the probe (measured one
			 * flag at a time: --no-save, --no-dsh-config, --no-mcp,
			 * --no-sandbox, --agent-home, --tls-verify=tofu,
			 * --api-retry-max, --turn-retry-max, --color, --no-title all
			 * still exec /usr/bin/git; --no-worktree does not, and the pane
			 * then answers in ~280 ms).
			 *
			 * `--tui` is the other switch worth carrying: it is what the
			 * page passes and it makes "start the TUI" explicit rather than
			 * inferred from the terminal.  The rest of AGENT_LAUNCH_ARGS is
			 * deliberately left out: typed as one console line they trip a
			 * pre-existing container-route trap unrelated to this case
			 * (`[x4d] pid=2 x64lang: bad guest address 0x0 width 0x8 ->
			 * exit 134`, reproducible with --no-worktree, i.e. with no git
			 * probe at all), and none of them touches /tty or the pty API
			 * this case pins. */
			push('uya-agent --tui --no-worktree\r');
			wantTrue('the real TUI reached its first screen',
				await waitForText('Ask anything', 180000, tuiStart),
				'after=' + JSON.stringify(plain(transcript).slice(-300)));
			wantTrue('the status bar is up', await waitForText('Monitor', 30000, tuiStart));

			/* ---- /tty ------------------------------------------------------ */
			const ttyStart = transcript.length;
			const paneT0 = Date.now();
			/* What the agent's own half asked the VFS for, from here on: the
			 * console pty was allocated at boot, so a pane must add to this. */
			const beforeTty = ptySnap();
			push('/tty\r');
			/* One of these is the *inside-the-agent* answer: the pane's tab
			 * bar ("[tty-"), the success receipt ("已开 tty-N"), or an in-TUI
			 * notice explaining why not.  Anything else (the shell prompt
			 * coming back, the TUI ending) is the bug.
			 *
			 * The tab-bar entry is in this set because on the container route
			 * it is the evidence that exists *while the pane is live*: the
			 * agent only frames the success receipt once the pane is closed
			 * again (measured: "已开 tty-" never appears in the 30 s after
			 * /tty, "[tty-" appears ~330 ms in, and the receipt lands with
			 * "已关 tty-" on the closing frame).  Requiring the receipt here
			 * would fail a pane that really opened.  The honest notices keep
			 * their meaning -- they are still an answer from inside the agent
			 * -- and the two pane assertions below are what require the pane
			 * to be alive, not merely mentioned. */
			const accepted = ['[tty-', '已开 tty-', 'fork 失败',
				'打不开 /dev/ptmx', '取不到 PTY', '/tty 打不开终端',
				'找不到可执行的 $SHELL', '标签条满了', '画布太矮'];
			const deadline = Date.now() + 30000;
			let hit = '';
			while (Date.now() < deadline && !hit) {
				drainOutput();
				for (const m of accepted) {
					if (transcript.indexOf(m, ttyStart) >= 0) { hit = m; break; }
				}
				await sleep(25);
			}
			wantTrue('/tty answered inside the agent', !!hit,
				'no in-TUI notice after /tty; tail=' +
				JSON.stringify(plain(transcript.slice(ttyStart)).slice(-400)));
			/* The frame must still be the TUI's, and the guest shell must not
			 * have got its prompt (and therefore its input) back. */
			const after = plain(transcript.slice(ttyStart));
			wantTrue('/tty did not hand the terminal to a shell',
				!/^\s*#\s*$/m.test(after) && !/# $/.test(after.slice(-200)),
				'tail=' + JSON.stringify(after.slice(-300)));
			/* The frame must still be the agent's.  While a pane is live the
			 * TUI draws no parent block at all -- the pane replaces the main
			 * frame -- so on the container route the agent's chrome in this
			 * window is either the main frame or the pane's own tab bar.
			 * Both are drawn only by the TUI, so this still says "the
			 * terminal is the agent's frame, not a shell's"; the assertion
			 * above covers the "no shell prompt came back" half.  (Measured
			 * on the fixed container route: "[tty-" appears ~330 ms after
			 * /tty and "Ask anything" is absent from the window while the
			 * pane is up.) */
			wantTrue('the TUI frame is still on screen after /tty',
				after.includes('Ask anything') || after.includes('Monitor') ||
				after.includes('[tty-'),
				'tail=' + JSON.stringify(after.slice(-300)));
			notes.push('after /tty: ' + JSON.stringify(after.slice(-200)));

			/* ---- the pane's own shell must really run and answer -----------
			 * Everything above is satisfied by the TUI *talking about* /tty
			 * (a tab-bar glyph, an honest notice).  These two assertions are
			 * what separate a live pane from a frame that merely mentions
			 * one: the shell on the pane's slave prints its prompt, and a
			 * line typed at the pane echoes *and* is executed.
			 *
			 * The echo count is anchored on `promptSeen`, and that is not
			 * cosmetic: this same transcript carries the TUI's chat box,
			 * which echoes every typed byte, so a bare marker count reaches
			 * its threshold off the chat box alone.  Two hits *off the pane*
			 * is not the round trip this asserts. */
			const paneStart = transcript.length;
			const promptSeen = await waitForIf(
				() => plainFrom(paneStart).includes('/ #'), 30000);
			wantTrue('the pane shell is up (ash prompt inside the pane)',
				promptSeen,
				'no "/ #" in the pane window; pane=' + JSON.stringify(
					plainFrom(paneStart).slice(-400)) +
				' tty=' + JSON.stringify(
					plainFrom(ttyStart).slice(-200)));
			const echoStart = transcript.length;
			push('echo PANETN1\r');
			const paneHits = () =>
				plainFrom(echoStart).split('PANETN1').length - 1;
			const echoSeen = await waitForIf(
				() => promptSeen && paneHits() > 2, promptSeen ? 30000 : 0);
			paneCheck = (promptSeen ? '/ #' : 'no-pane-prompt') +
				' + PANETN1x' + paneHits();
			wantTrue('the pane shell ran the typed line (echo + output)',
				echoSeen,
				'PANETN1 not seen twice in the pane (' + paneCheck + '); tail=' +
				JSON.stringify(plainFrom(echoStart).slice(-400)));
			const afterPane = ptySnap();
			paneEvidence = {
				prompt: promptSeen,
				hits: paneHits(),
				windowMs: Date.now() - paneT0,
				masters: afterPane.masters - beforeTty.masters,
				slaves: afterPane.slaves - beforeTty.slaves,
			};
			notes.push('pane: ' + JSON.stringify(paneEvidence));

			/* Close the pane before the Ctrl-C back-out below: with a pane
			 * active, byte 0x03 belongs to the pane's line discipline, not to
			 * the agent's exit path.  tmux prefix Ctrl-B x is the documented
			 * close key (the same one check-tty-freeze-node.mjs uses).  The
			 * close itself is only required when a pane opened: a build whose
			 * /tty never reached one has nothing to close, and that failure is
			 * already reported above. */
			if (promptSeen) {
				const closeStart = transcript.length;
				push('\x02x');
				const closed = await waitForIf(
					() => plainFrom(closeStart).includes('已关 tty-'), 30000);
				wantTrue('the pane closes back to the TUI (Ctrl-B x)',
					closed,
					'no 已关 tty- after the close key; tail=' +
					JSON.stringify(plainFrom(closeStart).slice(-400)));
			}

			/* ---- back out of the TUI, the console must still work ---------- */
			const backStart = transcript.length;
			push('\x03');
			await sleep(600);
			push('\x03');
			wantTrue('Ctrl-C twice returns to the shell prompt',
				await waitForText('# ', 60000, backStart),
				'tail=' + JSON.stringify(plain(transcript.slice(backStart)).slice(-300)));
			push('echo AFTER=$?\r');
			wantTrue('the console shell still runs commands',
				await waitForText('AFTER=', 30000, backStart), 'no AFTER=');
			push('exit\r');
			const exitDeadline = Date.now() + 60000;
			while ((reply === 'ready') && Date.now() < exitDeadline) { drainOutput(); await sleep(50); }
			const fin = reply && reply !== 'ready' ? reply : null;
			stats = fin && fin.stats;
			ptyCalls = fin && fin.ptyCalls;
			wantTrue('the guest exited cleanly (no trap, rc 0)',
				fin && fin.type === 'exit' && fin.rc === 0 && !fin.returned,
				JSON.stringify(fin && { type: fin.type, rc: fin.rc,
					returned: fin.returned, error: fin.error }));
			/* The container route does not fake a module record (the agent is
			 * an installed kind:"program" reached by execve), so the evidence
			 * that the agent really ran is the adapter's own [x4d] exec line
			 * for its path.  That line also proves the shell did not simply
			 * become the agent: the exec happened in a child, and the console
			 * shell was still there to run `echo AFTER=$?` afterwards (checked
			 * just above). */
			const x4d = (fin && fin.x4dLogs) || [];
			const execLine = x4d.filter((s) =>
				s.includes('/usr/local/bin/uya-agent') ||
				s.includes('installed image')).pop() || '';
			wantTrue('the agent was the program that ran (execve of the ' +
				'installed /usr/local/bin/uya-agent)',
				execLine.includes('/usr/local/bin/uya-agent'),
				'x4d exec lines=' + JSON.stringify(x4d.slice(-6)));
			wantTrue('the agent ran in a forked child, not the shell image',
				!!fin && (fin.stats.forkCount || 0) >= 1 &&
				(fin.stats.execCount || 0) >= 1,
				JSON.stringify(fin && { forkCount: fin.stats.forkCount,
					execCount: fin.stats.execCount }));
			/* The pane is a second pty pair the agent's own half allocated;
			 * the console pty was allocated at boot, before `beforeTty`. */
			wantTrue('/tty asked the VFS for a master (and a slave for the pane)',
				afterPane.masters - beforeTty.masters >= 1 &&
				afterPane.slaves - beforeTty.slaves >= 1,
				JSON.stringify({ beforeTty, afterPane }));
			/* ---- how the agent stopped (replaces the two-asset route's -----
			 * `moduleRuns[0].returned` check, which this route cannot feed:
			 * the agent is an installed program reached by execve, so it
			 * leaves no module record at all).
			 *
			 * The evidence is its own process row.  execve keeps the pid, so
			 * the row whose argv names uya-agent is the agent's record, and
			 * `stats()` publishes its `state` and `exitCode` (`proc.exitCode`,
			 * written as `rc & 0xff` on a normal stop, `128 + sig` on a signal
			 * death).  A row that never stopped stays 'runnable'/'running' and
			 * has `exitCode === null`, and a signal death (^C reaching the
			 * agent, harness SIGKILL) lands on 130/137 -- none of which is 0.
			 * So `state === 'done' && exitCode === 0` is the honest statement
			 * of "the agent finished through its own exit path", and it is
			 * falsifiable: make the agent die from a signal, or leave it
			 * running, and this goes red.
			 *
			 * NOTE ON THE OLD LABEL: it read "exited through exit(2), not by
			 * returning", but the `2` there named the *module-exit* mechanism
			 * (the C6OS_NR_MODULE_RUN family), and the assertion itself only
			 * compared `!run.returned && !run.trap` -- it never compared a
			 * status of 2.  On this route the installed agent stops with
			 * status 0 (measured on the same container boot in
			 * check-agent-tui-epoll-node.mjs: `[x4d] exit pid=2 rc=0
			 * mode=normal`, `wait4 ... status=0 exit=0`), so asserting a "2"
			 * here would be wrong.  What the pair below preserves is the
			 * substance: the agent ran as the installed program, stopped
			 * through its own exit path, and did NOT go through a module
			 * return. */
			/* Identify the agent's launch by the *basename* of the path it was
			 * exec'd with (or of argv[0]), not by a substring: the agent
			 * re-execs busybox as `cat /root/.uya-agent/tls_pins`, whose argv
			 * carries "uya-agent" inside the argument, and a `includes()`
			 * filter would happily pick that row instead of the agent.  The
			 * route resolves the bare `uya-agent` typed at the prompt through
			 * PATH, so the execve names the absolute path (see
			 * check-agent-tui-epoll-node.mjs: `installed image
			 * /usr/local/bin/uya-agent`). */
			const baseName = (p) =>
				(p === undefined || p === null ? '' : String(p)).split('/').pop();
			const isAgentRequest = (r) => r &&
				(baseName(r.path) === 'uya-agent' ||
					baseName((Array.isArray(r.argv) ? r.argv : [])[0]) ===
						'uya-agent');
			const execReqs = (fin && fin.execReqs) || [];
			const agentReq = execReqs.filter(isAgentRequest).pop() || null;
			const reqEnv = (agentReq && Array.isArray(agentReq.envp))
				? agentReq.envp : [];
			/* ---- how the agent stopped -------------------------------------
			 * The row is the agent's own: execve keeps the pid, so the pid
			 * captured with the launch above names the live process *and* the
			 * record it leaves behind.  Linking them (rather than scanning
			 * argv) is what keeps the `cat /root/.uya-agent/tls_pins` rows out
			 * of this assertion. */
			const procRows = (fin && fin.stats && fin.stats.processes) || [];
			const agentPid = agentReq ? agentReq.pid : null;
			const agentRow = agentPid === null ? null :
				(procRows.filter((r) => r.pid === agentPid).pop() || null);
			const moduleRuns = (fin && fin.stats && fin.stats.moduleRuns) || [];
			wantTrue('the agent stopped through its own exit path ' +
				'(process row done, status 0, no module-return record)',
				!!agentRow && agentRow.state === 'done' &&
				agentRow.exitCode === 0 && !agentRow.trap &&
				moduleRuns.length === 0,
				'pid=' + JSON.stringify(agentPid) +
				' agentRow=' + JSON.stringify(agentRow) +
				' moduleRuns=' + JSON.stringify(moduleRuns.length) +
				' (a still-running agent shows state runnable/running with a ' +
				'null status; a ^C or harness signal death shows 130/137; a ' +
				'module-return route would leave a moduleRuns record)');
			/* ---- the endpoint the agent was launched with ------------------
			 * The container route configures uya-agent through the envp of the
			 * execve that starts it: `planAgentModuleArgv` -- the only writer
			 * of `stats.agent`, and with it the `UYA_AGENT_OFFLINE` opt-in --
			 * runs on the module path, which this boot never takes.  So the
			 * case exports the dead endpoint in the shell (above) and reaches
			 * for the request the adapter actually performed: the captured
			 * execve `envp`.  If the launch stopped inheriting the
			 * environment, or these exports stopped reaching it, the strings
			 * are absent and this fails; a worker that captured no request at
			 * all fails it too. */
			const MISSING = ['UYA_AGENT_BASE_URL=http://127.0.0.1:9/v1',
				'UYA_AGENT_API_KEY=sk-c6os-x4b-offline',
				'UYA_AGENT_MODEL=deepseek-chat'].filter(
				(k) => !reqEnv.includes(k));
			wantTrue('the TUI launch carried the endpoint this case configured ' +
				'(agent execve envp)',
				!!agentReq && MISSING.length === 0,
				(agentReq ? '' : 'no captured execve for uya-agent; ') +
				'execReqs=' + JSON.stringify(execReqs.map((r) => r && r.path)) +
				' envp=' + JSON.stringify(reqEnv) +
				' missing=' + JSON.stringify(MISSING));
		} catch (err) {
			fail.push('agent case threw: ' + String((err && err.stack) || err));
		} finally {
			clearInterval(timer);
			draining = false;
			try { await worker.terminate(); } catch { /* ignore */ }
		}
		finish({
			ptyCalls,
			pane: paneCheck,
			paneEvidence,
			x4dLogs: (reply && reply.x4dLogs) || [],
			/* The execve requests the worker captured, so the driver's
			 * endpoint assertion keeps its raw evidence in the JSON report
			 * (paths only: a full envp per request would bloat every run). */
			execReqs: ((reply && reply.execReqs) || []).map((r) => ({
				pid: r && r.pid, path: r && r.path,
				envc: (r && Array.isArray(r.envp)) ? r.envp.length : 0,
			})),
			notes,
			stats: stats ? { syscalls: stats.syscalls, traps: stats.traps } : null,
			transcriptTail: plain(transcript).slice(-1200),
		});
	}

	finish({ error: 'unknown case ' + name });
}

/* =========================================================================
 * Parent: run every case in its own process, print a real transcript.
 * ====================================================================== */
const wantCase = (() => {
	const i = process.argv.indexOf('--case');
	return i >= 0 ? process.argv[i + 1] : null;
})();
const cases = wantCase ? [wantCase] : ['nested', 'agent'];
for (const [asset, p] of Object.entries({ GUEST, C6OS, IMAGE_DIR, WEB })) {
	if (!fs.existsSync(p)) throw new Error(asset + ' missing: ' + p);
}
if (cases.includes('agent') && !fs.existsSync(CONTAINER)) {
	throw new Error('CONTAINER missing: ' + CONTAINER);
}
let failed = 0;
for (const c of cases) {
	console.log('== case ' + c + ' ==');
	const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', c], {
		encoding: 'utf8',
		timeout: CASE_TIMEOUT_MS,
	});
	const out = String(r.stdout || '').trim().split('\n').filter(Boolean);
	let body = null;
	for (const line of out.reverse()) {
		try { body = JSON.parse(line); break; } catch { /* not the JSON line */ }
	}
	if (!body) {
		failed += 1;
		console.log('  FAIL: no result line (rc=' + r.status + ' signal=' + r.signal + ')');
		console.log('  stderr: ' + String(r.stderr || '').slice(-1200));
		continue;
	}
	for (const ch of body.checks) {
		if (!ch.ok) console.log('  FAIL: ' + ch.label + (ch.detail ? ' [' + ch.detail + ']' : ''));
	}
	if (process.env.TRACE) {
		console.log('  pane: ' + (body.pane || '').slice(-800));
		console.log('  console: ' + (body.consoleTail || ''));
		console.log('  ptyCalls: ' + JSON.stringify(body.ptyCalls));
		console.log('  sched: ' + JSON.stringify(body.sched));
	}
	console.log('  ' + (body.fail.length ? 'FAIL' : 'PASS') + ': ' + c + ' — ' +
		body.checks.length + ' checks, ' + body.ms + ' ms');
	if (body.fail.length) {
		failed += 1;
		for (const f of body.fail) console.log('    - ' + f);
	}
}
if (failed) {
	console.log('FAIL: ' + failed + ' case(s) red');
	process.exit(1);
}
console.log('PASS: nested pty + /tty stays inside the agent');