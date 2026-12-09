#!/usr/bin/env node
/*
 * check-pipe-not-pty-node.mjs — "a pipe fd is not a terminal", from inside the
 * page's own boot.
 *
 * The defect: `isPtyFd()` / `_ptyAt()` answered "is descriptor N one end of a
 * pty pair?" from the host VFS fd table, which is keyed by descriptor *number*
 * for the whole guest.  open(2) creates the row there, but the guest kernel's
 * own bookkeeping -- pipe2(2), dup2(2), close(2) -- moves the *kernel's*
 * per-process row and never touches the host one.  `_installConsolePty` puts
 * the console pty slave on host numbers 0/1/2, so every child that dup2()s a
 * pipe (or a file) onto 0/1/2 still found a terminal at that host number: a
 * `stty` that asked the winsize/termios of a redirected stdin got the console
 * pty's 24x80 answer, and a blocking read of a pipe was handed to the
 * terminal's policy and came back -EAGAIN instead of blocking.
 *
 * The fix (web/adapter.mjs): ask the running process's own row.  The kernel
 * names the host descriptor a number stands for -- fstat(2) answers a pipe
 * with S_IFIFO itself and dispatches a real file object to c6_wasm_fs_fstat
 * *with its host fd* (`g_obj_hostfd` in abi/wasm-linux/wasm_syscall.c6),
 * which the import hands back through `_fstatHostFd` -- and only that host
 * descriptor is looked up in the VFS.  The console pair keeps answering as a
 * terminal (the ctty is untouched), and a pty of the guest's own still
 * resolves through its own host fd.
 *
 * The report's table, `docker run --rm -i alpine:3.22-uya sh -c '<cmd>'`
 * (captured on the /2 container, `image-uya.c6img.gz`, the image this suite
 * boots; `\r\n` from the pty is normalized to `\n` here, `stty`'s own
 * message included):
 *
 *   stty size                 -> 24 80           (the page's console pty)
 *   stty size < /etc/passwd   -> stty: standard input: Not a tty
 *   cat /etc/passwd | stty size -> stty: standard input: Not a tty
 *   stty -a < /etc/passwd     -> stty: standard input: Not a tty
 *   stty size < /dev/null     -> stty: standard input: Not a tty
 *   wc -c < /etc/passwd       -> 702
 *   cat /etc/passwd | wc -c   -> 702   (the pipe really carries the bytes)
 *   tty < /etc/passwd         -> not a tty
 *
 * Before the fix every redirected/piped line answered from the console pair:
 * `24 80` and a full `stty -a` dump where the container prints one line.
 *
 * NOT asserted here: `[ -t 0 ]` / `[ -t 1 ]` / `test -t N` and `ls`'s column
 * layout.  An earlier revision of this comment claimed those answered true for
 * *any* descriptor "without issuing TCGETS at all -- a lift-time constant";
 * that was wrong, and only because it looked for the wrong request: musl's
 * isatty(3) is `ioctl(fd, TIOCGWINSZ, &ws) == 0` (isatty+0x6a1db:
 * `be 13 54 00 00 mov $0x5413,%esi`), so the probe really is issued and the
 * *host* lied (adapter winsize fallback + kernel TIOCGWINSZ for every object).
 * Fixed 2026-12-09 and pinned by check-isatty-node.mjs (docs/parity.md §9.3).
 * Also not asserted: pipelines that move more than the kernel's 4096-byte
 * pipe buffer, which deadlock in the scheduler (the writer holds the host
 * frame while its reader waits), a pre-existing limit of this runtime and
 * independent of this suite.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-pipe-not-pty-node.mjs
 *   VERBOSE=1 ... prints every step's transcript slice
 *
 * Success ends with: PASS: x64-alpine pipe fd is not a pty (N steps).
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
/* The page's default boot: ONE /2 container, its own /bin/busybox row is the
 * guest (see check-default-image-node.mjs).  GUEST is deliberately ignored:
 * this suite is about the container image's terminal answers. */
const CONTAINER_REL = 'image/image-uya.c6img.gz';
const C6OS = path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const STEP_TIMEOUT_MS = Number(process.env.STEP_TIMEOUT_MS || 30000);
const BOOT_TIMEOUT_MS = Number(process.env.BOOT_TIMEOUT_MS || 90000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
/* BusyBox ash on the container prints `/ # `, and a fresh prompt is exactly
 * the tail of the transcript (the pty's ONLCR has already run). */
const PROMPT = '\r\n/ # ';
const NOT_A_TTY = 'stty: standard input: Not a tty';
const TITLE = 'x64-alpine pipe fd is not a pty';

/* Every line is compared byte-for-byte against the container's own answer.
 * `why` is what a failure means, in the report's words. */
const STEPS = [
	{
		cmd: 'stty size',
		want: '24 80',
		why: 'the page\'s console pty is still a terminal (the ctty is untouched ' +
			'by the fix); 24x80 is the winsize _installConsolePty sets',
	},
	{
		cmd: 'stty size < /etc/passwd',
		want: NOT_A_TTY,
		why: 'fd 0 is a regular file: TCGETS/TIOCGWINSZ must be -ENOTTY, not the ' +
			'console pty\'s answer (pre-fix: "24 80")',
	},
	{
		cmd: 'cat /etc/passwd | stty size',
		want: NOT_A_TTY,
		why: 'fd 0 is the read end of a kernel pipe -- the report\'s case: the ' +
			'console pair sits on host fd 0, so the number-keyed table answered ' +
			'"24 80" for the pipe (pre-fix)',
	},
	{
		cmd: 'stty -a < /etc/passwd',
		want: NOT_A_TTY,
		why: 'every termios field: pre-fix the whole console dump (speed 38400 ' +
			'baud, rows 24, opost/onlcr/icanon/echo) was printed for a file',
	},
	{
		cmd: 'stty size < /dev/null',
		want: NOT_A_TTY,
		why: '/dev/null is a char device the VFS owns, not the console pair: ' +
			'a device kind alone must not resolve to a terminal',
	},
	{
		cmd: 'wc -c < /etc/passwd',
		want: '702',
		why: 'the file\'s size, as the baseline for the pipe read below',
	},
	{
		cmd: 'cat /etc/passwd | wc -c',
		want: '702',
		why: 'a pipe fd delivers its bytes; pre-fix this read could be answered ' +
			'from the terminal side instead of the pipe',
	},
	{
		cmd: 'tty < /etc/passwd',
		want: 'not a tty',
		why: 'the guest\'s own isatty verdict for a redirected stdin (green ' +
			'before the fix too: kept as the regression anchor)',
	},
];

/* ==========================================================================
 * Worker mode: the page's own guest session (adapter + SabTty + container
 * image), driven from the main thread through the SAB rings.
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
			/* exactly what web/worker.js passes: without it the console pty is
			 * never installed and the whole question is moot */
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

	const run = async () => {
		const booted = await waitFor(() => /\/ # $/.test(plain().slice(-5)),
			BOOT_TIMEOUT_MS, 'the shell prompt');
		if (!booted) return;
		for (const step of STEPS) {
			const from = transcript.length;
			type(step.cmd + '\r');
			/* The echo of the typed line ends at the first CRLF after the
			 * command text; the prompt that follows the output is PROMPT. */
			const ready = await waitFor(() => {
				const slice = transcript.slice(from);
				const tail = slice.lastIndexOf(step.cmd.slice(-4));
				return tail >= 0 && slice.indexOf(PROMPT, tail) > 0;
			}, STEP_TIMEOUT_MS, `the output of \`${step.cmd}\``);
			const slice = transcript.slice(from);
			const tail = slice.lastIndexOf(step.cmd.slice(-4));
			const echoEnd = ready && tail >= 0 ? slice.indexOf('\r\n', tail) : -1;
			const at = echoEnd >= 0 ? slice.indexOf(PROMPT, echoEnd) : -1;
			if (at < 0) {
				failures.push(`\`${step.cmd}\`: no complete output region`);
				continue;
			}
			const region = slice.slice(echoEnd + 2, at)
				.replace(ANSI, '').replace(/\r\n/g, '\n');
			checked.push(step.cmd);
			if (region !== step.want) {
				failures.push(`\`${step.cmd}\`: want ${JSON.stringify(step.want)}` +
					`, got ${JSON.stringify(region)} -- ${step.why}`);
			} else if (verbose) {
				console.log(`ok: ${step.cmd} -> ${JSON.stringify(region)}`);
			}
		}
		/* The session itself must stay healthy: no host fault, no pipe EAGAIN
		 * text, and the shell still runs a command after all of the above. */
		const from = transcript.length;
		type('echo alive\r');
		await waitFor(() => transcript.slice(from).includes('alive'),
			STEP_TIMEOUT_MS, 'the closing `echo alive`');
		if (!transcript.slice(from).includes('alive')) {
			failures.push('the shell stopped answering after the pty steps');
		}
		if (/x64lang:/.test(plain())) {
			failures.push('host fault (`x64lang:`) in the transcript');
		}
		if (/Resource temporarily unavailable/.test(plain())) {
			failures.push('a blocking read answered EAGAIN (`Resource temporarily ' +
				'unavailable`) instead of waiting');
		}
	};

	run()
		.catch((err) => failures.push(String((err && err.stack) || err)))
		.then(async () => {
			worker.removeAllListeners();
			await worker.terminate();
			for (const note of notes) console.log(`note: ${note}`);
			if (failures.length) {
				console.log(`FAIL: ${failures.join('; ')}`);
				process.exitCode = 1;
				return;
			}
			console.log(`PASS: ${TITLE} (${checked.length} steps).`);
		});
}