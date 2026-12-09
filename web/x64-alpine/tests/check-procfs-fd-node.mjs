#!/usr/bin/env node
/*
 * check-procfs-fd-node.mjs — acceptance for `/proc/self/fd/<n>` (readlink).
 *
 * THE DEFECT THIS PINS
 *   The guest has no `/proc/self/fd` directory:
 *   `ls /proc/self/fd` answers "No such file or directory" and
 *   `readlink("/proc/self/fd/0")` fails.  BusyBox `tty` (musl
 *   `ttyname(0)` reads `/proc/self/fd/0`) therefore prints
 *   "not a tty" with rc 1 even when fd 0 IS a real pty slave, while docker
 *   `-t` prints `/dev/pts/0` with rc 0.  `[ -t 0 ]` is already right (it
 *   asks the descriptor's object kind); `tty` is the one applet that
 *   resolves the *name* through procfs.
 *
 * WHAT IS ASSERTED (real stack: /2 container + console pty, typed at the
 * shell exactly like check-pipe-not-pty-node.mjs does).  The expected pts
 * number is probed from the guest itself (`ls /dev/pts`) before the steps
 * run — never assumed to be 0 and never a constant in the code under test:
 *
 *   tty                          -> `/dev/pts/<n>` (the pair's actual number)
 *   tty; echo rc=$?              -> `<pts>` then `rc=0`
 *   readlink /proc/self/fd/0     -> the same `/dev/pts/<n>`
 *   readlink /proc/self/fd/1     -> the same (tty is not special to fd 0)
 *   readlink /proc/self/fd/9     -> rc 1, "No such file or directory"
 *   readlink /proc/self/fd/0 < /etc/passwd  -> `/etc/passwd` (regular file)
 *   cat /etc/passwd | readlink … -> `pipe:[<id>]` for the pipe's read end
 *   ls /proc/self/fd             -> lists 0 1 2 (plus ls's own dir fd)
 *   ls -l /proc/self/fd          -> link rows attached to the real targets
 *
 * THE DOCKER CONTRAST
 *   `docker run -t --rm alpine:3.22-uya sh -c 'tty; echo rc=$?; …'`
 *   prints `/dev/pts/0`, `rc=0`, `0 -> /dev/pts/0`.  This suite aligns with
 *   the `-t` mode — the console pty IS a terminal here, so `tty` must name
 *   it.  Without `-t` (`docker run -i`, stdin is /dev/null) docker prints
 *   `not a tty` / rc=1 and `readlink /proc/self/fd/0` → `/dev/null`: that is
 *   a *different stdin object*, not a divergence — the guest answers from
 *   the descriptor row either way, which is the invariant pinned here.
 *
 * The fd target string must come from the process's own descriptor row
 * (kernel fstat by slot), so a pipe or file on fd 0 can never be reported
 * as a pts — the assertions below check exactly that.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-procfs-fd-node.mjs
 *   VERBOSE=1 ... prints every step's transcript slice
 *
 * Boot timeout, a missing output region, or fewer than STEPS.length
 * completed steps is a FAIL (exit 1), never a vacuous PASS.
 *
 * Success ends with: PASS: x64-alpine /proc/self/fd (N steps).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
	Worker, isMainThread, parentPort, workerData,
} from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
/* The page's default boot: ONE /2 container (the same image
 * check-pipe-not-pty-node.mjs boots).  GUEST is deliberately ignored. */
const CONTAINER_REL = 'image/image-uya.c6img.gz';
const C6OS = path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const STEP_TIMEOUT_MS = Number(process.env.STEP_TIMEOUT_MS || 30000);
const BOOT_TIMEOUT_MS = Number(process.env.BOOT_TIMEOUT_MS || 90000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const TITLE = 'x64-alpine /proc/self/fd';
/* BusyBox ash on the container prints `/ # `; a fresh prompt is exactly
 * the tail of the transcript (the pty's ONLCR has already run). */
const PROMPT = '\r\n/ # ';

const STEPS = [
	{
		cmd: 'tty',
		// want: the probed PTS (see runStep)
		why: 'fd 0 is the console pty slave; ttyname(0) must resolve to ' +
			'its name',
	},
	{
		cmd: 'tty; echo rc=$?',
		// want: PTS + '\nrc=0'
		why: 'the same, with the exit status: a tty is rc 0',
	},
	{
		cmd: 'readlink /proc/self/fd/0',
		// want: PTS
		why: 'musl ttyname(0) is readlink("/proc/self/fd/0"): the link ' +
			'target is the slave\'s path',
	},
	{
		cmd: 'readlink /proc/self/fd/1',
		// want: PTS
		why: 'stdout is the same slave: the answer is per-descriptor, ' +
			'not per-process and not special to fd 0',
	},
	{
		cmd: 'readlink /proc/self/fd/9; echo rc=$?',
		want: /rc=1\b/,
		why: 'a descriptor this process does not hold is ENOENT (rc 1 ' +
			'with the path in the message), never a fabricated target',
	},
	{
		cmd: 'readlink /proc/self/fd/0 < /etc/passwd',
		want: '/etc/passwd',
		why: 'a regular file reports its real path (Linux\'s convention), ' +
			'so redirected stdin can never be mistaken for a terminal',
	},
	{
		cmd: 'cat /etc/passwd | readlink /proc/self/fd/0',
		want: /^pipe:\[\d+\]$/,
		why: 'a pipe read end reports pipe:[<id>] — the docker -t ' +
			'shape — and never the console slave\'s name',
	},
	{
		cmd: 'ls /proc/self/fd',
		// The c6os kernel allocates guest descriptors from the top of its
		// 256-row table (fd_alloc_desc, abi/wasm-linux/wasm_syscall.c6),
		// so ls's own directory descriptor lands on 255/254 -- Linux's
		// drm opens land on the lowest free number (3) instead.  Both are
		// a process holding its own directory open, so the extra numbers
		// are allowed; the load-bearing part is 0 1 2 first, ascending.
		want: /^0\s+1\s+2(?:\s+\d+)*\s*$/,
		why: 'the directory exists and lists this process\'s descriptors',
	},
	{
		cmd: 'ls -l /proc/self/fd',
		// want: a RegExp matching the fd 0 row -> PTS
		why: 'the listing shows link rows (not "No such file or ' +
			'directory") attached to the real targets',
	},
];

/* ==========================================================================
 * Worker mode: the page's own guest session (adapter + SabTty + container
 * image), driven from the main thread through the SAB rings.  Identical
 * boot to check-pipe-not-pty-node.mjs.
 * ======================================================================= */
if (!isMainThread && workerData && workerData.mode === 'guest') {
	const load = (name) =>
		import(pathToFileURL(path.join(PAGE, 'web', name)).href);
	const { createRuntime } = await load('adapter.mjs');
	const { ImageFs } = await load('vfs.mjs');
	const { SabTty } = await load('tty-host.mjs');
	const firmware = await load('image-firmware.mjs');
	const post = (m) => {
		try { parentPort.postMessage(m); } catch { /* page gone */ }
	};

	let rt = null;
	try {
		const gz = fs.readFileSync(path.join(PAGE, CONTAINER_REL));
		const parsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(gz));
		const guest = firmware.firmwareGuestModule(parsed);
		const imageFs = new ImageFs(parsed.manifest, parsed.blob);
		imageFs.cwd = '/';
		const tty = new SabTty(workerData.sab, { log: () => {} });
		rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: Buffer.from(guest.bytes),
			image: { manifest: parsed.manifest, blob: parsed.blob, fs: imageFs },
			modules: parsed.modules.size
				? { manifest: parsed.manifest, modules: parsed.modules } : undefined,
			fs: imageFs,
			tty,
			/* exactly what web/worker.js passes: without it the console pty
			 * is never installed and the whole question is moot.  Note the
			 * pair is installed inside rt.run(), so its number cannot be
			 * reported before run() starts; the main thread probes it from
			 * the guest (`ls /dev/pts`) instead. */
			consolePty: true,
			argv: ['/bin/sh'],
			envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
				'HOME=/root', 'TERM=dumb'],
			log: () => {},
		});
		post({ type: 'ready' });
		const result = rt.run();
		post({ type: 'exit', rc: result.exitCode });
	} catch (err) {
		post({ type: 'boot-error', error: String((err && err.stack) || err) });
	}
	parentPort.close();
}

/* ==========================================================================
 * Main thread: type each line at the guest's shell and read back exactly
 * the region between the echoed command and the next prompt.
 * ======================================================================= */
if (isMainThread) {
	const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
		await import(pathToFileURL(path.join(PAGE, 'web', 'tty-layout.mjs')).href);
	const ttyHost = await import(
		pathToFileURL(path.join(PAGE, 'web', 'tty-host.mjs')).href);
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const verbose = Boolean(process.env.VERBOSE);
	const failures = [];
	const notes = [];
	const checked = [];
	let transcript = '';
	let reply = null;

	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const decoder = new TextDecoder('utf-8');

	const drain = () => {
		for (;;) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			const avail = head - tail;
			if (avail <= 0) return;
			const len = Math.min(avail, TTY_LAYOUT.outputCap);
			const bytes = Buffer.alloc(len);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(len, TTY_LAYOUT.outputCap - start);
			bytes.set(views.output.subarray(start, start + first), 0);
			if (len > first) {
				bytes.set(views.output.subarray(start, start + len - first), first);
			}
			Atomics.store(ctrl, I.OUT_TAIL, tail + len);
			Atomics.notify(ctrl, I.OUT_TAIL);
			transcript += decoder.decode(bytes, { stream: true });
		}
	};
	const plain = () => transcript.replace(ANSI, '');
	const type = (text) => ttyHost.sabPushInput(ctrl, views.input, text);
	const waitFor = async (pred, ms, label) => {
		const until = Date.now() + ms;
		for (;;) {
			drain();
			if (pred()) return true;
			if (reply || Date.now() >= until) {
				notes.push(`timeout waiting for ${label}`);
				return false;
			}
			await sleep(10);
		}
	};

	const worker = new Worker(pathToFileURL(fileURLToPath(import.meta.url)), {
		workerData: { mode: 'guest', sab },
	});
	worker.on('message', (message) => {
		if (message && message.type === 'boot-error') reply = message.error;
		if (message && message.type === 'exit') {
			reply = `guest exited rc=${message.rc}`;
		}
	});
	worker.on('error', (err) => { reply = String((err && err.stack) || err); });

	/* Type one line and return its output region (between the echoed
	 * command's CRLF and the next prompt), or null when no complete
	 * region arrived within the step timeout. */
	const runLine = async (cmd) => {
		const from = transcript.length;
		type(cmd + '\r');
		const ready = await waitFor(() => {
			const slice = transcript.slice(from);
			/* First occurrence: the echo precedes the output, and the
			 * output may itself contain the command's tail (the redirect
			 * case prints "/etc/passwd", which ends the typed line too). */
			const tail = slice.indexOf(cmd.slice(-4));
			return tail >= 0 && slice.indexOf(PROMPT, tail) > 0;
		}, STEP_TIMEOUT_MS, `the output of \`${cmd}\``);
		const slice = transcript.slice(from);
		const tail = slice.indexOf(cmd.slice(-4));
		const echoEnd = ready && tail >= 0 ? slice.indexOf('\r\n', tail) : -1;
		const at = echoEnd >= 0 ? slice.indexOf(PROMPT, echoEnd) : -1;
		if (at < 0) return null;
		return slice.slice(echoEnd + 2, at)
			.replace(ANSI, '').replace(/\r\n/g, '\n');
	};

	const run = async () => {
		const booted = await waitFor(() => /\/ # $/.test(plain().slice(-5)),
			BOOT_TIMEOUT_MS, 'the shell prompt');
		if (!booted) {
			failures.push(`boot: no shell prompt within ${BOOT_TIMEOUT_MS} ms` +
				(reply ? `; worker replied: ${reply}` : '') +
				`; transcript tail: ${JSON.stringify(plain().slice(-200))}`);
			return;
		}
		/* Probe the console pair's actual number from the guest's own
		 * devpts listing.  (rt.consolePty.pair.n cannot be read here: the
		 * pair is installed inside rt.run(), on the worker thread, which
		 * is then busy stepping the guest.) */
		const probe = await runLine('ls /dev/pts');
		const probeOut = probe === null ? '' : probe.trim();
		if (!/^\d+$/.test(probeOut)) {
			failures.push('probe `ls /dev/pts`: got ' +
				JSON.stringify(probe) + ', want a bare pair number -- ' +
				'without it no pts name can be expected honestly');
			return;
		}
		const PTS = '/dev/pts/' + probeOut;
		const wantOf = (step) => {
			if (step.cmd === 'tty') return PTS;
			if (step.cmd === 'tty; echo rc=$?') return PTS + '\nrc=0';
			if (step.cmd === 'readlink /proc/self/fd/0') return PTS;
			if (step.cmd === 'readlink /proc/self/fd/1') return PTS;
			if (step.cmd === 'ls -l /proc/self/fd') {
				return new RegExp('0[^\\n]*->\\s*' + PTS.replace(/\//g, '\\/'));
			}
			return step.want;
		};
		for (const step of STEPS) {
			const region = await runLine(step.cmd);
			if (region === null) {
				failures.push(`\`${step.cmd}\`: no complete output region -- ` +
					step.why);
				continue;
			}
			const out = region.trim();
			const want = wantOf(step);
			let ok;
			if (want instanceof RegExp) ok = want.test(out);
			else if (typeof want === 'string') ok = out === want;
			else ok = false;
			checked.push({ cmd: step.cmd, out, want: String(want), ok });
			if (verbose) {
				console.log(`ok: ${step.cmd} -> ${JSON.stringify(out)}`);
			}
			if (!ok) {
				failures.push(`${step.cmd}: got ${JSON.stringify(out)}, ` +
					`want ${JSON.stringify(String(want))} -- ${step.why}`);
			}
		}
		/* The session itself must stay healthy: the shell still runs a
		 * command after all of the above. */
		const from = transcript.length;
		type('echo alive\r');
		await waitFor(() => transcript.slice(from).includes('alive'),
			STEP_TIMEOUT_MS, 'the closing `echo alive`');
		if (!transcript.slice(from).includes('alive')) {
			failures.push('the shell stopped answering after the procfs/fd steps');
		}
		if (/x64lang:/.test(plain())) {
			failures.push('host fault (`x64lang:`) in the transcript');
		}
		if (/Resource temporarily unavailable/.test(plain())) {
			failures.push('a blocking read answered EAGAIN (`Resource ' +
				'temporarily unavailable`) instead of waiting');
		}
	};

	run()
		.catch((err) => failures.push(String((err && err.stack) || err)))
		.then(async () => {
			worker.removeAllListeners();
			await worker.terminate();
			for (const note of notes) console.log(`note: ${note}`);
			console.log(`checks: ${checked.length}, failures: ${failures.length}`);
			for (const c of checked) {
				console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.cmd}  ->  ` +
					JSON.stringify(c.out));
			}
			if (checked.length !== STEPS.length) {
				failures.push(`only ${checked.length}/${STEPS.length} steps ` +
					'reached a complete output region');
			}
			if (failures.length) {
				console.log(`FAIL: ${TITLE} (${failures.length} failure(s))`);
				for (const f of failures) console.log('  ' + f);
				process.exitCode = 1;
				return;
			}
			console.log(`PASS: ${TITLE} (${checked.length} steps).`);
		});
}
