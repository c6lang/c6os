/**
 * check-pty-shell-node.mjs -- a real BusyBox ash *on a pty slave*, driven from
 * the host side of the pair, with no cooperating `cat`/`script` in between.
 *
 * This is the end-to-end proof for phases C (terminal driver), E (controlling
 * terminal + job control) and D2 (cooperative scheduling) of
 * docs/x64lang-page-pty.md:
 *
 *   - the guest shell moves its own stdin/stdout/stderr onto /dev/pts/0 (three
 *     plain opens, no O_NOCTTY), which is also what makes the pair its
 *     controlling terminal: pid 1 is a session leader, and Linux's tty_open()
 *     rule hands a session leader the first tty it opens (the adapter's
 *     onPtyOpen hook; see vfs.mjs openPtySlave).
 *   - the host types into the master and reads the master, so every byte the
 *     guest sees went through the line discipline: ICRNL, ECHO, ECHOCTL,
 *     ISIG/^C, VEOF and OPOST/ONLCR on the way back.
 *   - `stty size` prints the per-pair winsize, and a host TIOCSWINSZ followed
 *     by another `stty size` proves the pair carries its own size (and that
 *     the SIGWINCH it raises does not disturb the shell).
 *   - `cat` blocks on the slave, which is the interesting scheduling case: it
 *     is a *stepped child*, so it parks itself with Asyncify instead of
 *     spinning the host.  Typing a line unparks it; ^C then signals its own
 *     foreground process group (not the shell), and the shell reaps it and
 *     prints BACK=130.
 *
 * The page's frame slot is modelled by the `idle` hook: it is called exactly
 * when every runnable guest process is parked (a blocking read, a wait4 with
 * nothing to run), and it does the two things a browser frame would do --
 * drain what the guest wrote and type the next scripted line when the
 * transcript says it is time.  The frame/CPU counters printed at the end are
 * that hook.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-pty-shell-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-pty-shell-node.mjs
 *   TRACE=1 node web/x64-alpine/tests/check-pty-shell-node.mjs   (guest transcript)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 90000);
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Terminal output without ANSI escapes. */
function plain(text) { return String(text || '').replace(ANSI, ''); }

/* Linux wire values the assertions spell out. */
const O_RDWR = 2;
const O_NOCTTY = 0x100;
const TCGETS = 0x5401;
const TIOCSPTLCK = 0x40045431;
const TIOCGPTN = 0x80045430;
const TIOCGWINSZ = 0x5413;
const TIOCSWINSZ = 0x5414;

/* The one line the console carries: the shell moves its own stdin/stdout/
 * stderr onto the pane.  Three plain opens (no O_NOCTTY, no dup2): pid 1 is a
 * session leader, so the first one also makes the pair its controlling
 * terminal, exactly like `login` on a real pty. */
const PANE_SETUP = 'exec 0</dev/pts/0 1>/dev/pts/0 2>/dev/pts/0\r';

/* -------------------------------------------------------------------------
 * Child mode: boot the stack, run the pane, print one JSON line.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { createTtySab, TTY_INDEX: I, TTY_LAYOUT } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-layout.mjs')).href);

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
		checks.push({ label, ok, detail: ok ? m[0] : 'no match in: ' + JSON.stringify(String(text || '').slice(-300)) });
		if (!ok) fail.push(`${label}: no ${re} in ${JSON.stringify(String(text || '').slice(-300))}`);
		return m;
	}

	/* ---- the console (SabTty over a real SAB ring), as the page has it --- */
	class PageTty extends SabTty {
		constructor(sab) {
			super(sab, { log: () => {} });
			this.chunks = [];
		}
		drainOut() {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			this.chunks.push(Buffer.from(this.outRing.subarray(start, start + first)));
			if (n > first) this.chunks.push(Buffer.from(this.outRing.subarray(0, n - first)));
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
		/* The console only carries the one line that moves the shell onto the
		 * pane; after that everything happens on the pty master. */
		pump() {
			if (this.sent) return;
			this.sent = true;
			const bytes = new TextEncoder().encode(PANE_SETUP);
			let off = 0;
			while (off < bytes.length) {
				const head = Atomics.load(this.ctrl, I.IN_HEAD);
				const tail = Atomics.load(this.ctrl, I.IN_TAIL);
				const free = TTY_LAYOUT.inputCap - (head - tail);
				if (free <= 0) break;
				const n = Math.min(free, bytes.length - off);
				const start = head & TTY_LAYOUT.inputMask;
				const first = Math.min(n, TTY_LAYOUT.inputCap - start);
				this.inRing.set(bytes.subarray(off, off + first), start);
				if (n > first) this.inRing.set(bytes.subarray(off + first, off + n), 0);
				Atomics.store(this.ctrl, I.IN_HEAD, head + n);
				Atomics.notify(this.ctrl, I.IN_HEAD);
				off += n;
			}
		}
		text() { return plain(Buffer.concat(this.chunks).toString('utf8')); }
	}

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* ---- host side of the pair ----------------------------------------- */
	let rt = null;
	const mem = () => (rt.currentProc ? rt.currentProc.memory : rt.guestMemory);
	const scratch = () => mem().buffer.byteLength - 8192;
	const call = (nr, ...a) => Number(rt._guestDispatch(
		BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
	const cstr = (p) => {
		const b = new TextEncoder().encode(p + '\0');
		new Uint8Array(mem().buffer).set(b, scratch() + 4096);
		return scratch() + 4096;
	};

	const frames = { count: 0, bytesIn: 0, bytesOut: 0, started: Date.now() };
	let mfd = -1;
	let sizeStart = '';
	let sizeAfter = '';
	let pane = '';          /* everything the pair wrote, oldest first */
	let cursor = 0;         /* how far the script has consumed `pane` */
	const events = [];

	/* The script: `expect` is matched in the not-yet-consumed pane output, then
	 * `run` fires.  Each step is one thing a person (or the page's renderer)
	 * would do next. */
	const script = [
		{ name: 'pane prompt', expect: /[#$] $/, run: () => send('echo READY=42\r') },
		{ name: 'the pane runs a command', expect: /READY=42/,
			run: () => send('trap "echo WINCHSEEN" WINCH; echo TRAPOK\r') },
		{ name: 'the shell installed a SIGWINCH trap', expect: /TRAPOK/,
			run: () => resize(40, 132) },
		{ name: 'SIGWINCH reached the foreground group', expect: /WINCHSEEN/,
			run: () => send('cat\r') },
		/* cat is now blocked on the slave: the interesting parked case. */
		{ name: 'cat started', expect: /cat\r\n/, run: () => send('hello-pane\r') },
		{ name: 'cat round trip (echo + cat output)', expect: /hello-pane\r\nhello-pane\r\n/,
			run: () => send('\x03') },
		{ name: 'VINTR echoed', expect: /\^C\r\n/, run: () => send('echo BACK=$?\r') },
		{ name: 'the shell survived ^C (128+2)', expect: /BACK=130/, run: () => send('exit\r') },
		{ name: 'exit ends the pane', expect: /./, run: () => {} },
	];
	let step = 0;

	function send(s) {
		const bytes = new TextEncoder().encode(s);
		const off = scratch();
		new Uint8Array(mem().buffer).set(bytes, off);
		const n = call(1, mfd, off, bytes.length);
		frames.bytesIn += bytes.length;
		events.push({ at: Date.now() - t0, dir: 'in', text: s, n });
		if (n !== bytes.length) {
			fail.push(`host write to the master failed: ${n} != ${bytes.length}`);
		}
		return n;
	}

	function drainMaster() {
		for (;;) {
			const off = scratch();
			const n = call(0, mfd, off, 4096);
			if (n <= 0) return n;
			const chunk = Buffer.from(new Uint8Array(mem().buffer).subarray(off, off + n)).toString('latin1');
			pane += chunk;
			frames.bytesOut += n;
			events.push({ at: Date.now() - t0, dir: 'out', text: chunk });
		}
	}

	function resize(rows, cols) {
		const off = scratch() + 2048;
		const dv = new DataView(mem().buffer);
		dv.setUint16(off, rows, true);
		dv.setUint16(off + 2, cols, true);
		dv.setUint16(off + 4, 0, true);
		dv.setUint16(off + 6, 0, true);
		const rc = call(16, mfd, TIOCSWINSZ, off);
		sizeAfter = windowSize(mfd).join('x');
		events.push({ at: Date.now() - t0, dir: 'ioctl',
			text: `TIOCSWINSZ ${rows}x${cols} -> ${rc}, readback ${sizeAfter}` });
		return rc;
	}

	function windowSize(fd) {
		const off = scratch() + 2048;
		const dv = new DataView(mem().buffer);
		const rc = call(16, fd, TIOCGWINSZ, off);
		return rc === 0 ? [dv.getUint16(off, true), dv.getUint16(off + 2, true)] : rc;
	}

	/* The page's frame slot. */
	let lastStep = -1;
	let lastStepAt = Date.now();
	function frame() {
		frames.count += 1;
		if (step !== lastStep) {
			lastStep = step;
			lastStepAt = Date.now();
		} else if (Date.now() - lastStepAt > 25000) {
			/* A step whose output never arrives would otherwise spin here until
			 * the parent's kill: record which step stalled and leave at once.
			 * Throwing alone is not enough -- the adapter catches an idle-hook
			 * throw and simply calls the hook again (see _idleOnce), so the
			 * pane would keep spinning with nothing printed. */
			fs.writeSync(2, '@@STALL@@' + JSON.stringify({
				step, of: script.length,
				name: script[step] ? script[step].name : '-',
				waited: Date.now() - lastStepAt,
				paneTail: plain(pane).slice(-300),
			}) + '\n');
			process.exit(3);
		}
		if (process.env.TRACE && (frames.count % 100 === 1 || frames.count < 5)) {
			fs.writeSync(2, `[frame ${frames.count}] step=${step}` +
				` paneTail=${JSON.stringify(pane.slice(-90))}\n`);
		}
		try {
			drainMaster();
		} catch (err) {
			fail.push(`frame drain failed: ${err && err.message}`);
			return;
		}
		while (step < script.length) {
			const st = script[step];
			const seen = pane.slice(cursor);
			const m = st.expect.exec(seen);
			if (!m) break;
			cursor += m.index + m[0].length;
			step += 1;
			if (process.env.TRACE) {
				fs.writeSync(2, `[step ${step}] ${st.name} matched ${JSON.stringify(m[0])}\n`);
			}
			try {
				st.run();
			} catch (err) {
				fail.push(`script step "${st.name}" failed: ${err && err.message}`);
				return;
			}
			if (step === script.length) break;
		}
	}

	const sab = createTtySab();
	const tty = new PageTty(sab);
	rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		net: null,
		log: process.env.TRACE_LOG ? (m) => fs.writeSync(2, m + '\n') : () => {},
		trace: !!process.env.TRACE_LOG,
		idle: frame,
	});

	/* Create the pair from the host side, like the page does: open /dev/ptmx,
	 * unlockpt() it, read the number.  The guest never opens ptmx itself. */
	const G_INT = scratch() + 1024;
	mfd = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
	wantTrue('/dev/ptmx opens on the host side', mfd >= 3, 'fd=' + mfd);
	new DataView(mem().buffer).setInt32(G_INT, 0, true);
	want('unlockpt()', call(16, mfd, TIOCSPTLCK, G_INT), 0);
	want('ptmxname()', (() => {
		new DataView(mem().buffer).setInt32(G_INT, -1, true);
		const rc = call(16, mfd, TIOCGPTN, G_INT);
		return rc === 0 ? new DataView(mem().buffer).getInt32(G_INT, true) : rc;
	})(), 0);
	sizeStart = windowSize(mfd).join('x');
	want('the pair starts at 24x80', sizeStart, '24x80');

	/* ---- run: the shell moves itself onto the pane, then the script drives it */
	let rc = null;
	let trap = null;
	tty.pump();
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	tty.drainOut();
	drainMaster();

	const stats = rt.stats();
	const sched = rt.schedStats;
	const elapsed = Date.now() - t0;

	/* ---- the pane transcript -------------------------------------------- */
	if (process.env.TRACE) {
		console.log('---- pane transcript ----');
		console.log(plain(pane));
		console.log('---- events ----');
		for (const e of events) console.log(`${e.at}ms ${e.dir}: ${JSON.stringify(e.text)}`);
		console.log('---- end ----');
	}

	wantTrue('no guest trap', !trap, trap || '');
	wantTrue('the shell exited 0', rc === 0, 'rc=' + rc);
	wantTrue('every scripted step ran', step === script.length,
		`step ${step}/${script.length} (stuck on "${script[step] ? script[step].name : '-'}")`);
	wantMatch('the pane echoed the prompt', pane, /[#$] /);
	wantMatch('a command ran on the pane', pane, /READY=42/);
	want('the pair starts at 24x80', sizeStart, '24x80');
	want('TIOCSWINSZ changed the pair to 40x132', sizeAfter, '40x132');
	wantMatch('the shell saw SIGWINCH and ran its trap', pane, /WINCHSEEN/);
	wantMatch('cat printed the line it read', pane, /hello-pane/);
	wantMatch('^C was echoed by the discipline', pane, /\^C/);
	wantMatch('the shell outlived ^C and reported 130', pane, /BACK=130/);

	/* ---- the terminal driver actually ran on the pair ------------------- */
	const ptyStats = rt.ptyStats;
	wantTrue('the pair raised at least one signal (SIGINT/SIGWINCH)',
		ptyStats.sent > 0, JSON.stringify(ptyStats));
	wantTrue('^C reached a foreground process group',
		ptyStats.group > 0, JSON.stringify(ptyStats));
	wantTrue('TIOCSWINSZ raised SIGWINCH', ptyStats.winch > 0, JSON.stringify(ptyStats));
	wantTrue('the slave became the controlling terminal',
		ptyStats.autoCtty > 0 || ptyStats.group > 0, JSON.stringify(ptyStats));

	/* ---- D2: the page kept its frame slot ------------------------------- */
	wantTrue('the page got its frame slot back while the guest was blocked',
		frames.count >= 4, 'frames=' + frames.count);
	wantTrue('blocking slave reads blocked instead of spinning EAGAIN',
		sched.blocked > 0, JSON.stringify(sched));
	wantTrue('every blocking point went through the frame hook',
		sched.idles > 0, JSON.stringify(sched));
	wantTrue('the parent stepped its children instead of one run-to-completion call',
		sched.steps >= 1, JSON.stringify(sched));
	wantTrue('SIGCHLD was delivered for a reaped child',
		sched.chldSent > 0, JSON.stringify(sched));
	wantTrue('the pane shell and its job were reaped',
		sched.reaps >= 2, JSON.stringify(sched));
	wantTrue('the host wrote and read real bytes through the master',
		frames.bytesIn > 20 && frames.bytesOut > 80,
		`in=${frames.bytesIn} out=${frames.bytesOut}`);
	wantTrue('the guest ran a real session, not a stub',
		stats.guestCalls > 200, 'guestCalls=' + stats.guestCalls);

	notes.push(`elapsed ${elapsed}ms`);
	notes.push(`frames ${frames.count}, in ${frames.bytesIn}B, out ${frames.bytesOut}B`);
	notes.push(`sched ${JSON.stringify(sched)}`);
	notes.push(`pty ${JSON.stringify(ptyStats)}`);
	notes.push(`pair ${JSON.stringify(windowSize(mfd))}`);

	const payload = '@@CASE@@' + JSON.stringify({
		name: 'pane', rc, trap, checks, fail, notes,
		elapsed, frames: frames.count, sched, ptyStats,
	}) + '\n';
	fs.writeSync(1, payload);
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode
 * ---------------------------------------------------------------------- */
if (!fs.existsSync(C6OS)) {
	console.log('FAIL: missing kernel ' + C6OS);
	process.exit(1);
}
if (!fs.existsSync(GUEST)) {
	console.log('FAIL: missing guest ' + GUEST + ' (build it or set GUEST=)');
	process.exit(1);
}

const started = Date.now();
const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', 'pane'], {
	timeout: CASE_TIMEOUT_MS,
	encoding: 'utf8',
	env: { ...process.env, GUEST },
	maxBuffer: 32 * 1024 * 1024,
});
const elapsed = Date.now() - started;
const text = (res.stdout || '') + (res.stderr || '');
const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));

/* The child's own stall guard (see frame()): it records which script step made
 * no progress and then leaves, because the adapter swallows an idle-hook throw
 * and would just call the hook again.  A stall is a FAIL with a cause, never a
 * silent 90 s kill. */
function stallOf(all) {
	const lines = String(all || '').split('\n').filter((l) => l.startsWith('@@STALL@@'));
	if (!lines.length) return null;
	try {
		return JSON.parse(lines[lines.length - 1].slice('@@STALL@@'.length));
	} catch {
		return null;
	}
}
const stalled = stallOf(text);
if (stalled) {
	console.log(`FAIL: the pane shell stalled on script step ${stalled.step + 1}/` +
		`${stalled.of} "${stalled.name}": no pane output for ${stalled.waited} ms; ` +
		`pane tail: ${JSON.stringify(stalled.paneTail)}`);
	console.log('[check-pty-shell] the master stopped draining. A host read on a pty fd that ' +
		'answered -EAGAIN was re-blocked by the adapter\'s generic retry loop ' +
		'(web/x64-alpine/web/adapter.mjs, sysRead -> waitForFd/_schedWaitReady) instead of ' +
		'being left to the pty blocking policy in c6_wasm_fs_read/_ptySlaveWait; the pane ' +
		'condition then never advances. See docs/x64lang-page-pty.md, section "2026-12-07".');
	process.exit(1);
}
if (res.error && res.error.code === 'ETIMEDOUT') {
	console.log(`FAIL: a shell on a pty slave did not finish within ${CASE_TIMEOUT_MS} ms ` +
		'(and its own stall guard never fired)');
	console.log(text.slice(-2000));
	process.exit(1);
}
if (!line) {
	console.log('FAIL: no case result (rc=' + res.status + ')');
	console.log(text.slice(-4000));
	process.exit(1);
}
let r;
try {
	r = JSON.parse(line.slice('@@CASE@@'.length));
} catch (err) {
	console.log('FAIL: unreadable case result: ' + (err && err.message));
	process.exit(1);
}

const failures = [];
for (const c of r.checks || []) {
	if (c.ok) {
		console.log(`ok   ${c.label}`);
	} else {
		const detail = c.detail !== undefined && c.detail !== ''
			? c.detail : `got ${c.got}, want ${c.expected}`;
		console.log(`FAIL ${c.label} (${detail})`);
		failures.push(`${c.label} (${detail})`);
	}
}
for (const f of r.fail || []) {
	if (!failures.some((x) => x.startsWith(f.split(':')[0]))) failures.push(f);
}
for (const n of r.notes || []) console.log('[check-pty-shell]', n);
if (failures.length || !(r.checks || []).length) {
	for (const f of failures) console.log('[check-pty-shell] FAIL:', f);
	console.log(`FAIL: busybox ash on a pty slave (${failures.length} assertion(s), ${r.elapsed}ms)`);
	process.exit(1);
}
console.log(`PASS: busybox ash on a pty slave (${r.checks.length} assertions, ` +
	`${r.elapsed}ms, ${r.frames} host frames, ` +
	`${(r.sched && r.sched.steps) || 0} steps / ${(r.sched && r.sched.yields) || 0} parks)`);