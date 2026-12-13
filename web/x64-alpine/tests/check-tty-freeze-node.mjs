#!/usr/bin/env node
/*
 * check-tty-freeze-node.mjs — `/tty` pane input freeze regression gate.
 *
 * Boots the production single-file container exactly like
 * web/worker.js: web/x64-alpine/image/image-uya.c6img.gz parsed by
 * web/image-firmware.mjs, firmwareGuestModule(parsed) as the guest
 * (/bin/busybox, kind:"image"), modules:{manifest,modules} so the
 * agent is the container's kind:"program" row /usr/local/bin/uya-agent
 * reached by execve through PATH (manifest row 1, argv
 * ["uya-agent","--tui","--no-worktree"] -- the page's own launch shape,
 * see the note at the launch line), consolePty:true, argv ['/bin/sh'] and
 * worker.js's envp order with TERM=xterm-256color.  The dead offline
 * endpoint triple is exported in the shell first, the same way
 * check-single-file-boot-node.mjs §5 does it, so the TUI starts
 * without a network or key.  This replaces the old two-asset boot
 * (build/busybox-sh-uya.wasm + build/uya-agent-tui.wasm.gz through
 * runModule), under which /tty answered "fork 失败" and the case
 * never exercised a pane at all.
 *
 * Ctrl-P is the command palette: keys.uya decodes byte 0x10 to
 * TUI_K_CTRL_P and hook.uya's TUI_K_CTRL_P branch calls
 * tui_open_palette().  While a USER pane is active the tmux prefix
 * Ctrl+B x (panein.uya PANEIN_KEY_X -> atabs_close_active()) closes
 * the pane back to main first, so Ctrl-P is sent on main.
 *
 * Counting: createRuntime builds guestImports once
 * (guestImport.linux = { syscall: dispatch }, adapter.mjs) and hands
 * that object to every WebAssembly.Instance it creates, so the guest
 * captures the dispatch *function* at link time.  Reassigning
 * rt._guestDispatch after createRuntime therefore counts nothing
 * (the busybox guest never calls through the property again).
 * This harness instead intercepts WebAssembly.Instance *before*
 * createRuntime and wraps imports.linux.syscall in the imports
 * object handed to each new instance — the one seam every guest
 * image (boot shell, pane shell, agent module) funnels through.
 * It counts ioctl(TIOCGPGRP), kill(*, SIGTTIN=21) and all syscalls
 * into a shared SAB with the issuing pid, and the worker also
 * reports rt.stats().syscalls totals at exit as an independent
 * cross-check.  A zero filtered count is only believed when the
 * all-syscalls counter proves the hook was alive.
 *
 * Assertions:
 *   - the main TUI echoes typed text before /tty (baseline);
 *   - /tty answers inside the agent with the success receipt
 *     "已开 tty-" (a fork failure or an honest notice is a FAIL);
 *   - after /tty, typed text reaches the pane shell (echo + output);
 *   - Ctrl-B x closes the pane back to main, then Ctrl-P produces
 *     TUI frame growth (the palette) there;
 *   - kill(0,SIGTTIN) and TIOCGPGRP stay far below spin scale;
 *   - afterwards the console shell still does job control: a
 *     background job + `fg %1`, `read x < /dev/tty` fed from the
 *     keyboard, and `[ -t 0 ]` false on a redirected stdin.
 *
 * Success ends with: PASS: tty pane input reaches the TUI (no SIGTTIN spin).
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
	Worker, isMainThread, parentPort, workerData,
} from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const C6OS = path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const CONTAINER = path.join(PAGE, 'image', 'image-uya.c6img.gz');
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const plainOf = (t) => String(t || '').replace(ANSI, '');
/* Counter slots in the shared word (writer: the guest worker). */
const C_TIOCGPGRP = 0;
const C_SIGTTIN = 1;
const C_SIGTTIN0 = 2;
const C_LAST_TIO_PID = 3;
const C_LAST_KILL_PID = 4;
const C_GETPGID = 5;
const C_ANY = 6;
const C_IOCTL = 7;
const C_KILL = 8;
const TIOCGPGRP = 0x540f;
const SIGTTIN = 21;
const SPIN_LIMIT = 1000;

/* Worker: boot exactly like web/worker.js's production container
 * boot, with the counting interception installed before
 * createRuntime. */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	globalThis.__aggEfs = fs;
	const load = (name) =>
		import(pathToFileURL(path.join(PAGE, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');

	const firmware = await load('image-firmware.mjs');
	const post = (m) => {
		try { parentPort.postMessage(m); } catch { /* page gone */ }
	};
	const counts = new Int32Array(workerData.countSab);
	let rtRef = null;
	const asI32 = (v) => {
		try { return Number(BigInt.asIntN(32, BigInt(v ?? 0))); }
		catch { return 0; }
	};
	const countCall = (args) => {
		Atomics.add(counts, C_ANY, 1);
		const nr = asI32(args[0]);
		const pid = rtRef && rtRef.currentProc
			? rtRef.currentProc.pid : -1;
		if (nr === 16) {
			Atomics.add(counts, C_IOCTL, 1);
			if (asI32(args[2]) === TIOCGPGRP) {
				Atomics.add(counts, C_TIOCGPGRP, 1);
				Atomics.store(counts, C_LAST_TIO_PID, pid | 0);
			}
		} else if (nr === 62) {
			Atomics.add(counts, C_KILL, 1);
			if (asI32(args[2]) === SIGTTIN) {
				Atomics.add(counts, C_SIGTTIN, 1);
				Atomics.store(counts, C_LAST_KILL_PID, pid | 0);
				if (asI32(args[1]) === 0) {
					Atomics.add(counts, C_SIGTTIN0, 1);
				}
			}
		} else if (nr === 121 || nr === 111) {
			Atomics.add(counts, C_GETPGID, 1);
		}
	};
	/* Wrap linux.syscall in the imports of every instance created
	 * from now on.  The adapter's own guestImports object is not
	 * mutated (a clone is handed over), so repeated instantiation
	 * never stacks wrappers. */
	const OrigInstance = WebAssembly.Instance;
	WebAssembly.Instance = class extends OrigInstance {
		constructor(module, imports) {
			let wrapped = imports;
			if (imports && imports.linux &&
				typeof imports.linux.syscall === 'function') {
				const origSyscall = imports.linux.syscall;
				wrapped = {
					...imports,
					linux: {
						...imports.linux,
						syscall: (...args) => {
							countCall(args);
							return origSyscall(...args);
						},
					},
				};
			}
			super(module, wrapped);
		}
	};
	try {
		const gz = fs.readFileSync(CONTAINER);
		const parsed = firmware.parseFirmwareContainerAny(
			gunzipSync(gz));
		const guest = firmware.firmwareGuestModule(parsed);
		if (!guest) throw new Error('container carries no guest module');
		const imageFs = new ImageFs(parsed.manifest, parsed.blob);
		imageFs.cwd = '/';
		const tty = new SabTty(workerData.sab, { log: () => {} });
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: Buffer.from(guest.bytes),
			image: { manifest: parsed.manifest, blob: parsed.blob,
				fs: imageFs },
			modules: parsed.modules.size
				? { manifest: parsed.manifest,
					modules: parsed.modules } : undefined,
			fs: imageFs,
			tty,
			/* exactly what web/worker.js passes: without it the
			 * console pty is never installed and the whole
			 * question — shell job control on fd 0/1/2 — is moot */
			consolePty: true,
			argv: ['/bin/sh'],
			envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
				'HOME=/root',
				'SHELL=/bin/sh',
				'TERM=xterm-256color',
				'COLORTERM=truecolor'],
			log: (line) => {
				const s = String(line);
				if (s.includes('[x4d]') ||
					s.includes('[tf]') ||
					s.includes('[sched] diagY') ||
					s.includes('[sched] splitCtx') ||
					s.includes('fork') ||
					s.includes('refused')) {
					console.error('RTLOG ' + s);
				}
			},
		});
		rtRef = rt;
		post({ type: 'ready' });
		const result = rt.run();
		let finalSyscalls = null;
		try { finalSyscalls = rt.stats().syscalls; } catch { /* */ }
		post({ type: 'exit', rc: result.exitCode,
			syscalls: finalSyscalls });
	} catch (err) {
		post({ type: 'boot-error',
			error: String((err && err.stack) || err) });
	}
	parentPort.close();
}

if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
		await import(pathToFileURL(
			path.join(PAGE, 'web', 'tty-layout.mjs')).href);
	const ttyHost = await import(
		pathToFileURL(path.join(PAGE, 'web', 'tty-host.mjs')).href);
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const failures = [];
	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	Atomics.store(ctrl, I.COLS, 100);
	Atomics.store(ctrl, I.ROWS, 30);
	const countSab = new SharedArrayBuffer(16 * 4);
	const counts = new Int32Array(countSab);
	const snapCounts = () => ({
		tiocgpgrp: Atomics.load(counts, C_TIOCGPGRP),
		sigttin: Atomics.load(counts, C_SIGTTIN),
		sigttin0: Atomics.load(counts, C_SIGTTIN0),
		lastTiocgpgrpPid: Atomics.load(counts, C_LAST_TIO_PID),
		lastKillPid: Atomics.load(counts, C_LAST_KILL_PID),
		getpgid: Atomics.load(counts, C_GETPGID),
		any: Atomics.load(counts, C_ANY),
		ioctl: Atomics.load(counts, C_IOCTL),
		kill: Atomics.load(counts, C_KILL),
	});
	let transcript = '';
	let reply = null;
	const decoder = new TextDecoder('utf-8');
	function drain() {
		for (;;) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			const avail = head - tail;
			if (avail <= 0) return;
			const len = Math.min(avail, TTY_LAYOUT.outputCap);
			const bytes = new Uint8Array(len);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(len, TTY_LAYOUT.outputCap - start);
			bytes.set(views.output.subarray(start, start + first), 0);
			if (len > first) {
				bytes.set(views.output.subarray(
					start, start + len - first), first);
			}
			Atomics.store(ctrl, I.OUT_TAIL, tail + len);
			Atomics.notify(ctrl, I.OUT_TAIL);
			transcript += decoder.decode(bytes, { stream: true });
		}
	}
	const plain = () => plainOf(transcript);
	/* Plain text from a *raw* transcript offset: strip ANSI only
	 * inside the slice.  (plain().slice(rawOffset) was the old bug:
	 * the stripped text is shorter, so the slice started past the
	 * pane output and every containment check saw ''.) */
	const plainFrom = (rawStart) =>
		plainOf(transcript.slice(rawStart));
	async function push(text) {
		for (let i = 0; i < 200; i += 1) {
			try {
				return ttyHost.sabPushInput(
					ctrl, views.input, text);
			} catch {
				drain();
				await sleep(25);
			}
		}
		throw new Error('input ring full for ' +
			JSON.stringify(text));
	}
	async function waitFor(pred, ms, label) {
		const until = Date.now() + ms;
		for (;;) {
			drain();
			if (pred()) return true;
			if (reply && String(reply).startsWith('boot')) {
				return false;
			}
			if (Date.now() >= until) {
				failures.push('timeout waiting for ' + label);
				return false;
			}
			await sleep(25);
		}
	}
	const trace = {};
	const drainTimer = setInterval(drain, 5);
	const worker = new Worker(
		pathToFileURL(fileURLToPath(import.meta.url)),
		{ workerData: { mode: 'guest', sab, countSab } });
	worker.on('message', (m) => {
		if (m && m.type === 'ready') { reply = 'ready'; return; }
		if (m && m.type === 'boot-error') {
			reply = 'boot: ' + m.error;
		}
		if (m && m.type === 'exit') {
			reply = 'exit rc=' + m.rc;
			trace.finalSyscalls = m.syscalls || null;
		}
	});
	worker.on('error', (err) => {
		reply = 'boot: ' + String(err);
	});

	try {
		const readyDeadline = Date.now() + 180000;
		while (reply === null && Date.now() < readyDeadline) {
			drain();
			await sleep(25);
		}
		trace.ready = reply === 'ready';
		if (!trace.ready) {
			throw new Error('worker never ready: ' + reply);
		}
		const booted = await waitFor(
			() => plain().endsWith('# '),
			90000, 'the shell prompt');
		if (!booted) throw new Error('never reached a shell prompt');
		/* The offline endpoint triple, exported in the shell the
		 * way check-single-file-boot-node.mjs does it before
		 * launching the agent: the /2 execve path does not go
		 * through planAgentModuleArgv, so UYA_AGENT_OFFLINE alone
		 * does not start the TUI. */
		for (const line of [
			'export UYA_AGENT_BASE_URL=http://127.0.0.1:9/v1',
			'export UYA_AGENT_API_KEY=sk-c6os-x4b-offline',
			'export UYA_AGENT_MODEL=deepseek-chat',
		]) {
			const s = transcript.length;
			await push(line + '\r');
			await waitFor(
				() => plainFrom(s).includes('# '),
				30000, 'the prompt after ' + line.split('=')[0]);
		}
		const tuiStart = transcript.length;
		const beforeTui = snapCounts();
		/* Not a bare `uya-agent`: the page passes adapter.mjs's
		 * AGENT_LAUNCH_ARGS, and `--no-worktree` is the switch that keeps the
		 * agent from probing git worktrees at startup.  The probe is
		 * `git -C / worktree list --porcelain` in a forked child
		 * ([x4d] direct execve pid=3 path="/usr/bin/git" argv=["git","-C",
		 * "/","worktree","list","--porcelain"]); it was free while the
		 * container had no git, but once /usr/bin/git became an installed
		 * 110,870,549 B module (firmware row 10) the probe loads that module
		 * and the /tty pane that follows never answers -- the same regression
		 * check-tty-nested-node.mjs documents at its launch line.  With
		 * --no-worktree there is no /usr/bin/git execve at all and /tty opens
		 * its pane in ~280 ms.  `--tui` is carried because the page passes it
		 * and it makes "start the TUI" explicit; the rest of AGENT_LAUNCH_ARGS
		 * is left out because, typed as one console line, it trips a
		 * pre-existing container-route trap unrelated to this gate
		 * (`[x4d] pid=2 x64lang: bad guest address 0x0 width 0x8 -> exit 134`,
		 * reproducible with --no-worktree, i.e. with no git probe at all). */
		await push('uya-agent --tui --no-worktree\r');
		const tuiUp = await waitFor(
			() => transcript.slice(tuiStart)
				.includes('Ask anything'),
			180000, 'the TUI first screen');
		trace.tuiUp = tuiUp;
		trace.beforeTuiCounts = beforeTui;
		if (tuiUp) {
			trace.monitorUp = await waitFor(
				() => transcript.slice(tuiStart)
					.includes('Monitor'),
				30000, 'the TUI status bar');
		}
		if (tuiUp) {
			/* Baseline: typed text must echo in the TUI input.
			 * Bounded wait, then erase the line with DEL x5 so
			 * the /tty command below is the whole input line
			 * (typing /tty after 'hello' would submit the
			 * chat text 'hello/tty' instead). */
			const baseStart = transcript.length;
			await push('hello');
			trace.baselineHelloEchoed = await waitFor(
				() => plainFrom(baseStart).includes('hello'),
				10000, 'baseline hello echo');
			drain();
			trace.baselineTypedBytes =
				transcript.length - baseStart;
			trace.baselineTail =
				plainFrom(baseStart).slice(-300);
			await push('\x7f\x7f\x7f\x7f\x7f');
			await sleep(800);
			drain();
		}
		if (!trace.baselineHelloEchoed) {
			failures.push('baseline: typed text did not echo ' +
				'in the TUI (bytes=' +
				trace.baselineTypedBytes + ', tail=' +
				JSON.stringify(trace.baselineTail || '') + ')');
		}
		/* ---- /tty pane -------------------------------------------------- */
		const ttyStart = transcript.length;
		const beforeTty = snapCounts();
		await push('/tty\r');
		/* Two disjoint sets.  Pane-open evidence is what a live
		 * pane actually puts on screen (title-bar entry, the
		 * pane shell's own prompt).  The receipt "已开 tty-" is
		 * NOT reachable inside this 30 s window: atabs_user_open
		 * only queues it after atabs_push_tui()+switch_to(id),
		 * and tui_build draws no parent block at all while a
		 * pane is active, so the receipt is first framed on the
		 * closing frame.  It is asserted there instead (see the
		 * paneClosed block below).  Honest failure notices are
		 * kept and still fail this gate. */
		const paneOpenEvidence = ['已开 tty-', '[tty-',
			'tty-1', '/ #'];
		const honestFailures = ['fork 失败', '打不开 /dev/ptmx',
			'取不到 PTY', '/tty 打不开终端',
			'找不到可执行的 $SHELL', '标签条满了', '画布太矮'];
		let hit = '';
		let honest = '';
		const ttyDeadline = Date.now() + 30000;
		while (Date.now() < ttyDeadline && !hit && !honest) {
			drain();
			for (const m of paneOpenEvidence) {
				/* The TUI re-renders with ANSI between glyphs, so a
				 * raw-transcript substring can miss a receipt that
				 * plain text (see TAIL) clearly shows.  Search the
				 * stripped window; the bound and the accepted set
				 * are unchanged, and a missing receipt still fails. */
				if (plainFrom(ttyStart).includes(m)) {
					hit = m; break;
				}
			}
			if (!hit) {
				for (const m of honestFailures) {
					if (plainFrom(ttyStart).includes(m)) {
						honest = m; break;
					}
				}
			}
			if (!hit && !honest) await sleep(25);
		}
		trace.ttyAnswer = hit || honest;
		trace.ttyWindow = {
			receipt: plainFrom(ttyStart).includes('已开 tty-'),
			bar: plainFrom(ttyStart).includes('[tty-'),
			bar2: plainFrom(ttyStart).includes('tty-1'),
			prompt: plainFrom(ttyStart).includes('/ #'),
		};
		if (!hit) {
			if (honest) {
				/* An honest notice is still a failure of this
				 * gate: the pane must OPEN.  The old two-asset
				 * stack answered "fork 失败" here and every
				 * later check was measuring the chat box, not
				 * a pane. */
				failures.push('/tty did not open a pane: ' +
					JSON.stringify(honest) + '; tail=' +
					JSON.stringify(
						plainFrom(ttyStart).slice(-400)));
			} else {
				failures.push('/tty produced no in-TUI answer ' +
					'in 30s; tail=' + JSON.stringify(
						plainFrom(ttyStart).slice(-400)));
			}
		}
		await sleep(1500);
		drain();
		/* Type into the pane: a unique marker must echo and
		 * execute (typed line + command output = 2 hits). */
		const paneStart = transcript.length;
		const beforePane = snapCounts();
		await push('echo PANEOK9\r');
		const paneDeadline = Date.now() + 30000;
		let paneOk = false;
		while (Date.now() < paneDeadline) {
			drain();
			if (plainFrom(paneStart)
				.split('PANEOK9').length > 2) {
				paneOk = true;
				break;
			}
			await sleep(25);
		}
		drain();
		const afterPane = snapCounts();
		trace.pane = {
			ok: paneOk,
			typedBytes: 12,
			arrivedBytes: transcript.length - paneStart,
			before: beforePane,
			after: afterPane,
			tiocgpgrpDelta:
				afterPane.tiocgpgrp - beforePane.tiocgpgrp,
			sigttinDelta:
				afterPane.sigttin - beforePane.sigttin,
			sigttin0Delta:
				afterPane.sigttin0 - beforePane.sigttin0,
			anyDelta: afterPane.any - beforePane.any,
			tail: plainFrom(paneStart).slice(-500),
		};
		if (!paneOk) {
			failures.push('pane input froze: echo PANEOK9 ' +
				'never executed (arrivedBytes=' +
				trace.pane.arrivedBytes +
				', TIOCGPGRP delta=' +
				trace.pane.tiocgpgrpDelta +
				', SIGTTIN delta=' +
				trace.pane.sigttinDelta +
				', any delta=' + trace.pane.anyDelta +
				', lastTioPid=' +
				afterPane.lastTiocgpgrpPid +
				', lastKillPid=' + afterPane.lastKillPid +
				', tail=' + JSON.stringify(trace.pane.tail) +
				')');
		}
		/* ---- close the pane, then Ctrl-P on main ----------------------- */
		/* While a USER pane is active every key byte goes to the
		 * pane raw (panein.uya invariant), so Ctrl-P sent now
		 * would land in the pane shell, not the palette.  The
		 * tmux prefix Ctrl+B x closes the active pane back to
		 * main (panein_cmd PANEIN_KEY_X -> atabs_close_active,
		 * receipt "已关 tty-N" from atabs_user_note). */
		const closeStart = transcript.length;
		await push('\x02x');
		trace.paneClosed = await waitFor(
			() => plainFrom(closeStart).includes('已关 tty-') ||
				plainFrom(closeStart).includes('Ask anything'),
			30000, 'the pane closing back to main');
		/* The open receipt is framed on the closing frame: the
		 * close path repaints the parent layer, so "已开 tty-"
		 * and "已关 tty-" land in the same write (spin6al:
		 * fscan hit=kai and hit=guan in one frame).  This is
		 * the only place the open receipt can honestly be
		 * required, so check it here. */
		if (!plainFrom(ttyStart).includes('已开 tty-')) {
			failures.push('receipt 已开 tty- never reached ' +
				'the transcript');
		}
		/* Ctrl-P (0x10) on main: keys.uya decodes it to
		 * TUI_K_CTRL_P, hook.uya opens the command palette.
		 * The palette is a full frame redraw, so the episode
		 * only requires frame growth after the key. */
		const ctrlpStart = transcript.length;
		const beforeCtrlp = snapCounts();
		await push('\x10');
		await sleep(3000);
		drain();
		const afterCtrlp = snapCounts();
		trace.ctrlp = {
			arrivedBytes: transcript.length - ctrlpStart,
			tiocgpgrpDelta:
				afterCtrlp.tiocgpgrp - beforeCtrlp.tiocgpgrp,
			sigttinDelta:
				afterCtrlp.sigttin - beforeCtrlp.sigttin,
			tail: plainFrom(ctrlpStart).slice(-400),
		};
		if (!(trace.ctrlp.arrivedBytes > 0)) {
			failures.push('Ctrl-P produced no frame ' +
				'(0 bytes arrived)');
		}
		/* ---- spin accounting over the whole /tty episode ----------------- */
		const episode = snapCounts();
		trace.episode = {
			tiocgpgrp: episode.tiocgpgrp - beforeTty.tiocgpgrp,
			sigttin: episode.sigttin - beforeTty.sigttin,
			sigttin0: episode.sigttin0 - beforeTty.sigttin0,
			getpgid: episode.getpgid - beforeTty.getpgid,
			any: episode.any - beforeTty.any,
			ioctl: episode.ioctl - beforeTty.ioctl,
			kill: episode.kill - beforeTty.kill,
			hookAliveTotal: episode.any,
			lastTiocgpgrpPid: episode.lastTiocgpgrpPid,
			lastKillPid: episode.lastKillPid,
		};
		if (trace.episode.hookAliveTotal <= 0) {
			failures.push('counting hook never fired ' +
				'(any=0): zero TIOCGPGRP/SIGTTIN counts ' +
				'would prove nothing');
		}
		if (trace.episode.sigttin0 > SPIN_LIMIT ||
			trace.episode.tiocgpgrp > SPIN_LIMIT) {
			failures.push('SIGTTIN/TIOCGPGRP spin: ' +
				'kill(0,SIGTTIN)=' + trace.episode.sigttin0 +
				' TIOCGPGRP=' + trace.episode.tiocgpgrp +
				' lastKillPid=' + trace.episode.lastKillPid +
				' lastTioPid=' +
				trace.episode.lastTiocgpgrpPid);
		}
		console.error('TRACE ' + JSON.stringify(trace));
		/* ---- back to the console shell ----------------------------------- */
		/* Esc closes the palette overlay (tui_ov_key eats
		 * esc/ctrl+c first, hook.uya).  On idle main with an
		 * empty input line, Ctrl-C twice within 2 s quits
		 * (hook.uya: first press arms + notice, second press
		 * inside the window sets g_tui_quit). */
		const backStart = transcript.length;
		await push('\x1b');
		await sleep(800);
		await push('\x03');
		await sleep(400);
		await push('\x03');
		const back = await waitFor(
			() => /\/ # $/.test(plain().slice(-8)) ||
				plainFrom(backStart).trimEnd().endsWith('#'),
			60000, 'the shell prompt after Ctrl-C twice');
		trace.backToShell = back;
		if (back) {
			/* Job control: background + fg, /dev/tty read, -t. */
			let s = transcript.length;
			/* BusyBox ash prints no "[1]" for a plain `&`
			 * launch (the only printf("[%d] ") site is
			 * fg_bgcmd's bg branch); `jobs` does,
			 * docker-verified on alpine:3.22.  Keep the
			 * intent: a background job must exist and be
			 * listed before fg takes it. */
			await push('sleep 3 &\r');
			await sleep(300);
			await push('jobs\r');
			await waitFor(
				() => plainFrom(s).includes('[1]'),
				15000, 'background job listing');
			s = transcript.length;
			await push('fg %1\r');
			const fgOk = await waitFor(
				() => /\/ # $/.test(plain().slice(-8)),
				30000, 'fg %1 returning to the prompt');
			trace.fgOk = fgOk &&
				!plainFrom(s).includes('fg:');
			if (!trace.fgOk) {
				failures.push('job control: fg %1 failed; ' +
					'fgOut=' + JSON.stringify(
						plainFrom(s).slice(-300)));
			}
			s = transcript.length;
			await push('read x < /dev/tty; echo READY=$x\r');
			await sleep(800);
			await push('hello-tty\r');
			const ttyReadOk = await waitFor(
				() => plainFrom(s)
					.includes('READY=hello-tty'),
				30000, 'read from /dev/tty');
			trace.ttyReadOk = ttyReadOk;
			if (!ttyReadOk) {
				failures.push('job control: read < ' +
					'/dev/tty failed; out=' +
					JSON.stringify(plainFrom(s).slice(-300)));
			}
			s = transcript.length;
			/* The echoed command line itself contains
			 * T0YES/T0FYES, so a plain `includes` is always
			 * true.  Require the token to be a complete
			 * output line -- and wait for that *judged*
			 * line: the echo of the command line alone
			 * satisfies the weaker `includes('T0')`, so
			 * sampling right after it reads the token
			 * before the shell has answered (a false
			 * negative on a run whose transcript is
			 * perfectly ordered). */
			const tokenLine = (raw, tok) =>
				new RegExp('(^|\\n)' + tok + '\\r?(\\n|$)')
					.test(raw);
			await push('[ -t 0 ] && echo T0YES || echo T0NO\r');
			await waitFor(
				() => tokenLine(plainFrom(s), 'T0YES') ||
					tokenLine(plainFrom(s), 'T0NO'),
				30000, '[ -t 0 ] on the terminal');
			trace.t0Terminal = tokenLine(plainFrom(s), 'T0YES');
			s = transcript.length;
			await push('[ -t 0 ] < /etc/passwd && echo T0FYES' +
				' || echo T0FNO\r');
			await waitFor(
				() => tokenLine(plainFrom(s), 'T0FYES') ||
					tokenLine(plainFrom(s), 'T0FNO'),
				30000, '[ -t 0 ] on a redirected file');
			trace.t0File = tokenLine(plainFrom(s), 'T0FYES');
			if (!trace.t0Terminal) {
				failures.push('[ -t 0 ] false on the terminal');
			}
			if (trace.t0File) {
				failures.push('[ -t 0 ] true on a ' +
					'redirected regular file');
			}
			await push('exit\r');
			const exitDeadline = Date.now() + 60000;
			while ((reply === 'ready') &&
				Date.now() < exitDeadline) {
				drain();
				await sleep(50);
			}
			trace.finalSyscalls = trace.finalSyscalls || null;
		}
	} catch (err) {
		failures.push(String((err && err.stack) || err));
	} finally {
		if (!trace.episode) {
			try {
				console.error('TRACE ' +
					JSON.stringify(trace));
			} catch { /* ignore */ }
		}
		console.error('COUNTS ' + JSON.stringify(snapCounts()));
		console.error('TAIL ' +
			JSON.stringify(plain().slice(-1200)));
		clearInterval(drainTimer);
		try { await worker.terminate(); } catch { /* ignore */ }
	}
	if (failures.length) {
		console.log('FAIL: ' + failures.join('; '));
		process.exitCode = 1;
	} else {
		console.log('PASS: tty pane input reaches the TUI ' +
			'(no SIGTTIN spin).');
	}
}
