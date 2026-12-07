#!/usr/bin/env node
/*
 * check-pty-node.mjs — acceptance for the page's devfs and its first pty pair
 * (phases A+B of docs/x64lang-page-pty.md).
 *
 * THE BUG THIS PINS
 *   `/tty` on the deployed page said `打不开 /dev/ptmx（pty 用完了？）`.  The
 *   report in /tmp/ptyfix/REPORT.md showed the message was the agent's wording
 *   for ENOENT: the image's manifest has exactly one `/dev` row (an empty
 *   directory), so there was no /dev/ptmx, no /dev/null and no pty table at
 *   all.  Worse, `echo hi >/dev/null` answered -EROFS (ash passes O_CREAT and
 *   an unknown write-path is read-only) and then trapped the whole guest with
 *   `bad guest address 0x1`.
 *
 * WHAT IS ASSERTED HERE (all of it through the deployed code paths)
 *
 *   A. devfs: /dev/null, /dev/zero, /dev/tty, /dev/ptmx and /dev/pts exist and
 *      stat as S_IFCHR with a real st_rdev, getdents64 reports DT_CHR (so
 *      `ls -l /dev` prints `crw-rw-rw-`), /dev/null reads EOF and swallows
 *      writes, and a real BusyBox ash runs `ls -l /dev`, `cat /dev/null`,
 *      `echo hi >/dev/null` and `echo hi 2>/dev/null` to rc 0 -- with no
 *      guest trap.
 *
 *   B. pty: open("/dev/ptmx", O_RDWR|O_NOCTTY) allocates pair 0 and a master
 *      fd from the same recycled 256-slot pool; TIOCSPTLCK unlocks it (the
 *      agent unlocks BEFORE it reads the number); TIOCGPTN writes N=0 through
 *      the guest pointer; /dev/pts/0 then opens a slave fd; TIOCSCTTY answers
 *      0 for the slave; an empty master read is -EAGAIN (never 0: the agent's
 *      pane reader treats `<=0` as "nothing this frame" and would take 0 for
 *      EOF); master writes reach the slave through the console line
 *      discipline (CR->NL, erase, ^D/EOF) with ECHO arriving back on the
 *      master; slave writes reach the master with OPOST|ONLCR; TCGETS/TCSETS
 *      and TIOCSWINSZ/TIOCGWINSZ are per-pair; poll(2) on the master is only
 *      POLLIN when the slave side really produced bytes; and close tears the
 *      pair down (the orphaned end reads -EIO, then /dev/pts/0 is gone).
 *
 * The syscalls in case `pty` are issued through the adapter's own guest
 * dispatch (`rt._guestDispatch`, the exact closure wired as the guest's
 * `linux.syscall` import) with pointers into the guest's linear memory, the
 * same way tests/check-bind-node.mjs and tests/test-kernel-socket.mjs drive
 * the deployed serializers.  The guest is not run in that case, so nothing else
 * uses the scratch area.  Case `devfs` runs the real BusyBox ash over the real
 * SabTty ring, exactly like the page.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-pty-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-pty-node.mjs
 *
 * GUEST defaults to this checkout's build/busybox-sh-uya.wasm; the devfs case
 * is skipped with a note when it does not exist (the pty case needs the module
 * too, because createRuntime instantiates the guest image -- it just never runs
 * it).
 *
 * A WEDGE IS A FAIL, NOT A KILL
 *   Both cases are synchronous: the only place they can stop answering is
 *   inside a syscall (`rt._guestDispatch`) or inside `rt.run()`.  Killing the
 *   child at a wall-clock limit and printing "TIMED OUT" hides which assertion
 *   broke, which is how a genuine regression in the read(2) path stayed red
 *   here for several integrations.  So the child streams one `@@PROGRESS@@`
 *   line per completed assertion and announces the syscall it is about to
 *   enter; on a wedged case the parent names the pending call and the
 *   assertion that preceded it, plus what a non-returning call means in this
 *   harness (see WEDGE_HINTS).  The limits below are only a backstop: case
 *   `pty` is pure dispatch and measures ~130 ms, `devfs` boots a real BusyBox
 *   ash and measures ~440 ms.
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
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 45000);
/* Per-case backstop.  `pty` drives the exported dispatch only (no guest is
 * run): its measured cost is ~130 ms, so 15 s is still two orders of
 * magnitude of headroom while a wedge gets reported in seconds instead of at
 * an unexplained 45 s kill.  `devfs` runs a real BusyBox ash (and the host
 * boot can be slow on a loaded machine), so it keeps CASE_TIMEOUT_MS. */
const CASE_BUDGET_MS = { pty: Number(process.env.PTY_CASE_TIMEOUT_MS || 15000) };
const budgetOf = (name) => CASE_BUDGET_MS[name] || CASE_TIMEOUT_MS;
/* What a non-returning call means here.  Keyed by the pending call the child
 * announced: in this harness there is no `idle`/frame hook, so nothing can
 * ever make a terminal readable and every read(2) that blocks is a defect. */
const WEDGE_HINTS = [{
	re: /call\(nr=0\b/,
	hint: 'a read(2) never returned. This harness passes no idle/frame hook, so ' +
		'nobody can produce bytes while the read is pending: an empty terminal ' +
		'read must answer -EAGAIN (docs/x64lang-page-pty.md, section "-EAGAIN ' +
		'的独立 harness 语义"). A dispatch-level read(2) that blocks means the ' +
		'adapter re-blocked a pty fd in its generic EAGAIN retry loop ' +
		'(web/x64-alpine/web/adapter.mjs, sysRead -> _schedWaitReady, PAIR_BLOCK_MS ' +
		'budget) even though the pty blocking policy already lives in ' +
		'c6_wasm_fs_read / _ptySlaveWait, which answers -EAGAIN without a frame ' +
		'source (a master read never blocks there at all).',
}];
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Terminal output without ANSI escapes (the ash prompt/TUI colour codes). */
function plain(text) { return String(text || '').replace(ANSI, ''); }

/* Linux constants the assertions spell out (they are the wire values). */
const O_RDWR = 2;
const O_WRONLY = 1;
const O_CREAT = 0x40;
const O_NOCTTY = 0x100;
const O_DIRECTORY = 0x10000;
const TIOCSPTLCK = 0x40045431;
const TIOCGPTN = 0x80045430;
const TIOCSCTTY = 0x540e;
const TIOCGWINSZ = 0x5413;
const TIOCSWINSZ = 0x5414;
const TCGETS = 0x5401;
const TCSETS = 0x5402;
const TCSETSW = 0x5403;
const TCSETSF = 0x5404;
const TCFLSH = 0x540b;
const TIOCGPGRP = 0x540f;
const TIOCSPGRP = 0x5410;
const TIOCNOTTY = 0x5422;
const TIOCINQ = 0x541b;
const EAGAIN = -11;
const EIO = -5;
const ENOENT = -2;
const ENOTTY = -25;
const EINVAL = -22;
const EPERM = -1;
const S_IFMT = 0o170000;
const S_IFCHR = 0o020000;
const DT_CHR = 2;
const DT_DIR = 4;
const ISIG = 0x1;
const ICANON = 0x2;
const ECHO = 0x8;
const ECHOCTL = 0x200;
const NOFLSH = 0x80;
const ECHOE = 0x10;
const ICRNL = 0x100;
const IXON = 0x400;
const OPOST = 0x1;
const ONLCR = 0x4;
const POLLIN = 0x1;
const POLLOUT = 0x4;
const POLLHUP = 0x10;

/* The Phase A probe script: every line is one acceptance case, and each ends by
 * printing a marker that can only come from the command's own output (the
 * echoed command line contains `$?`, not the value). */
const DEVFS_SCRIPT = [
	'ls -l /dev\r',
	'cat /dev/null; echo "NULL=$?"\r',
	'echo hi >/dev/null; echo "W=$?"\r',
	'echo hi 2>/dev/null; echo "E=$?"\r',
	'exec 3</dev/ptmx; echo "PTMX=$?"\r',
	'ls -l /dev/pts\r',
	'exit\r',
].join('');

/* -------------------------------------------------------------------------
 * Child mode: boot the real stack, run one case, print JSON.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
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
	/* A case that stops answering must be attributable without a debugger: the
	 * last completed assertion plus the syscall the child was entering when it
	 * stopped (the parent reads these; see @@PROGRESS@@). */
	let at = '';
	let lastCall = '';
	function progress(pendingCall) {
		const rec = { at, lastCall, done: checks.length, failed: fail.length };
		if (pendingCall !== undefined) rec.pending = pendingCall;
		fs.writeSync(2, '@@PROGRESS@@' + JSON.stringify(rec) + '\n');
	}
	function pendingCall(what) { progress(what); }
	function want(label, got, expected) {
		const ok = got === expected;
		checks.push({ label, ok, got: JSON.stringify(got), expected: JSON.stringify(expected) });
		if (!ok) fail.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
		at = label;
		progress();
		return ok;
	}
	function wantTrue(label, cond, detail) {
		const ok = !!cond;
		checks.push({ label, ok, detail: detail === undefined ? '' : String(detail) });
		if (!ok) fail.push(`${label}${detail ? ' (' + detail + ')' : ''}`);
		at = label;
		progress();
		return ok;
	}
	function eqBytes(label, bytes, text) {
		const got = Buffer.from(bytes).toString('latin1');
		return want(label, got, text);
	}

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* ---- the page: the deployed SabTty over a real SAB ring ------------ */
	/* For the devfs case the whole probe script is pushed into the IN ring
	 * before the guest starts, and the OUT ring is drained after every guest
	 * write, exactly like page.js's term.write() consumer (without a drain the
	 * 256 KiB ring would eventually block the guest). */
	class PageTty extends SabTty {
		constructor(sab, spec) {
			super(sab, { log: () => {} });
			this.spec = spec || {};
			this.chunks = [];
			this.events = [];
		}
		drainOut() {
			const head = Atomics.load(this.ctrl, I.OUT_HEAD);
			const tail = Atomics.load(this.ctrl, I.OUT_TAIL);
			const n = Math.max(0, head - tail);
			if (!n) return;
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			const part1 = Buffer.from(this.outRing.subarray(start, start + first));
			const part2 = n > first
				? Buffer.from(this.outRing.subarray(0, n - first))
				: Buffer.alloc(0);
			const bytes = Buffer.concat([part1, part2]);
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
			/* The page types while the worker is inside wasm; here the script
			 * must already be in the ring before SabTty.read() waits on it. */
			this.pump();
			return super.readInto(dst, off, len);
		}
		pump() {
			if (!this.spec.lines || this.spec.sent) return;
			/* The page types on a wall clock; here the script goes in once, at
			 * the first guest read, which is the same ring the page writes. */
			this.spec.sent = true;
			const bytes = new TextEncoder().encode(this.spec.lines);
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

	const sab = createTtySab();
	const tty = new PageTty(sab, name === 'devfs' ? { lines: DEVFS_SCRIPT } : {});

	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		net: null,
		log: () => {},
	});

	let rc = null;
	let trap = null;

	if (name === 'devfs') {
		/* ---- Phase A through the real BusyBox ash ----------------------- */
		tty.pump();                 /* the probe script is already typed */
		try {
			/* The guest runs synchronously inside run(); announcing it makes a
			 * wedge here report as "rt.run()" rather than as a bare kill. */
			pendingCall('rt.run()');
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.message) || err);
		}
		tty.drainOut();
		const out = tty.text();
		const stats = rt.stats();

		want('guest exits cleanly', rc, 0);
		wantTrue('no guest trap', !trap, trap || '');
		wantTrue('no bad-guest-address trap', !/bad guest address/.test(out),
			out.slice(-200));

		/* `ls -l /dev` must print char-device lines: the leading `c` comes from
		 * S_IFCHR, the major,minor pair from st_rdev.  BusyBox prints the bare
		 * name when it lists a directory (and this guest resolves no user/group
		 * name, so the owner column is empty), hence the name-anchored regex. */
		const listLines = out.split('\n').map((l) => l.trim()).filter(Boolean);
		const devLine = (name, rdev) => {
			const re = new RegExp('^crw\\S*\\s+\\d+\\s+' + rdev[0] + ',\\s+' + rdev[1] +
				'\\s+' + name + '$');
			const hit = listLines.find((l) => re.test(l)) || '';
			return wantTrue(`ls -l /dev: ${name} is a char device ${rdev[0]},${rdev[1]}`,
				!!hit, hit);
		};
		devLine('null', [1, 3]);
		devLine('zero', [1, 5]);
		devLine('tty', [5, 0]);
		devLine('ptmx', [5, 2]);
		const ptsDir = listLines.find((l) => /^d\S*\s+\d+\s+\d+\s+pts$/.test(l)) || '';
		wantTrue('ls -l /dev lists pts as a directory', !!ptsDir, ptsDir || 'not found');

		wantTrue('cat /dev/null exits 0', /NULL=0/.test(out), tailOf(out));
		wantTrue('echo hi >/dev/null exits 0', /W=0/.test(out), tailOf(out));
		wantTrue('echo hi 2>/dev/null exits 0', /E=0/.test(out), tailOf(out));
		wantTrue('exec 3</dev/ptmx opens', /PTMX=0/.test(out), tailOf(out));
		/* A live pair is listed by devpts and stats as (136,0). */
		const ptsLine = listLines.find((l) => /^crw\S*\s+\d+\s+136,\s+0\s+0$/.test(l)) || '';
		wantTrue('ls -l /dev/pts lists the live slave as 136,0', !!ptsLine,
			ptsLine || 'not found');
		wantTrue('no ash redirection diagnostic',
			!/can't create \/dev\/null|Read-only file system/.test(out), tailOf(out));
		wantTrue('pty fds stay inside the 256-slot pool',
			rt.fs.fdCounts().highWater <= 256, JSON.stringify(rt.fs.fdCounts()));
		wantTrue('kernel saw the pty open through openat(2)',
			(stats.syscalls.open || 0) + (stats.syscalls.openat || 0) >= 2,
			JSON.stringify(stats.syscalls));
	} else if (name === 'pty') {
		/* ---- Phase B through the exported linux.syscall dispatch -------- */
		const size = rt.guestMemory.buffer.byteLength;
		const G_DIRBUF = size - 8192;      /* getdents64 output */
		const G_PATH = size - 4096;        /* path scratch */
		const G_STAT = size - 3800;        /* struct stat (144) */
		const G_INT = size - 3640;         /* TIOCGPTN/TIOCSPTLCK int */
		const G_WS = size - 3620;          /* struct winsize (8) */
		const G_BUF = size - 3600;         /* read/write buffer */
		const G_TERM = size - 3300;        /* struct termios (60) */
		const G_PFD = size - 3220;         /* struct pollfd (8) */
		const bytes = () => new Uint8Array(rt.guestMemory.buffer);
		const view = () => new DataView(rt.guestMemory.buffer);
		const call = (nr, ...a) => {
			/* Announce the syscall before entering it: it is the only thing in
			 * this case that can run without returning, and the parent turns a
			 * missing result into "<pending>, after <lastCall> during <at>" (see
			 * WEDGE_HINTS). */
			pendingCall('call(nr=' + nr + ', fd=' + (a[0] ?? '') + ', len=' + (a[2] ?? '') + ')');
			const r = Number(rt._guestDispatch(
				BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
			lastCall = 'call(nr=' + nr + ', fd=' + (a[0] ?? '') + ') -> ' + r;
			progress();
			return r;
		};
		const cstr = (p) => {
			const b = new TextEncoder().encode(p + '\0');
			bytes().set(b, G_PATH);
			return G_PATH;
		};
		const readText = (fd, len) => {
			bytes().fill(0, G_BUF, G_BUF + len + 8);
			const n = call(0, fd, G_BUF, len);
			if (n <= 0) return { n, text: null };
			return { n, text: Buffer.from(bytes().subarray(G_BUF, G_BUF + n)).toString('latin1') };
		};
		/* The controlling-terminal requests (TIOCSCTTY/GPGRP/SPGRP/NOTTY,
		 * setsid) are answered against the calling *process*: which session
		 * it leads and which group is the terminal foreground.  The real page
		 * always has one (the lifted guest's linux.syscall runs inside
		 * _runProcess); this harness drives the exported dispatch directly, so
		 * it stands in for the console shell here.  `kernelSlot` is left unset
		 * on purpose: no kernel signal row is involved in these assertions. */
		const proc = { pid: 1, ppid: 0, pgrp: 1, sid: 1, forePgrp: 1, state: 'running' };
		rt.currentProc = proc;
		const writeText = (fd, s) => {
			const b = new TextEncoder().encode(s);
			bytes().set(b, G_BUF);
			return call(1, fd, G_BUF, b.length);
		};

		/* -- /dev/null and the char-device stat --------------------------- */
		const nfd = call(2, cstr('/dev/null'), O_WRONLY | O_CREAT, 0o666);
		wantTrue('/dev/null opens writable with O_CREAT (ash redirection shape)',
			nfd >= 3, 'fd=' + nfd);
		want('write("/dev/null") swallows 2 bytes', writeText(nfd, 'hi'), 2);
		want('close("/dev/null")', call(3, nfd, 0), 0);
		const cfd = call(2, cstr('/dev/null'), 0, 0);
		want('/dev/null read-only open', cfd >= 3, true);
		want('read("/dev/null") is EOF (0)', call(0, cfd, G_BUF, 16), 0);
		want('close("/dev/null" read fd)', call(3, cfd, 0), 0);
		want('stat("/dev/null")', call(4, cstr('/dev/null'), G_STAT), 0);
		want('/dev/null mode is S_IFCHR|0666',
			view().getUint32(G_STAT + 24, true), S_IFCHR | 0o666);
		want('/dev/null st_rdev is 1,3', Number(view().getBigUint64(G_STAT + 40, true)),
			(1 << 8) | 3);
		const zfd = call(2, cstr('/dev/zero'), 0, 0);
		bytes().fill(0xaa, G_BUF, G_BUF + 32);
		want('read("/dev/zero") returns the requested length',
			call(0, zfd, G_BUF, 16), 16);
		want('/dev/zero really zeroes',
			bytes().subarray(G_BUF, G_BUF + 16).every((b) => b === 0), true);
		want('close("/dev/zero")', call(3, zfd, 0), 0);

		/* -- getdents64 must report DT_CHR for the device nodes ----------- */
		const dfd = call(2, cstr('/dev'), 0 | O_DIRECTORY, 0);
		wantTrue('open("/dev", O_DIRECTORY)', dfd >= 3, 'fd=' + dfd);
		bytes().fill(0, G_DIRBUF, G_DIRBUF + 4096);
		const dn = call(217, dfd, G_DIRBUF, 4096);
		wantTrue('getdents64("/dev") returns entries', dn > 0, 'n=' + dn);
		const dirs = new Map();
		{
			let off = 0;
			while (off + 19 <= dn) {
				const rec = Number(view().getBigUint64(G_DIRBUF + off + 16, true) & 0xffffn);
				const type = bytes()[G_DIRBUF + off + 18];
				let end = G_DIRBUF + off + 19;
				let len = 0;
				while (bytes()[end + len] !== 0) len += 1;
				const nm = Buffer.from(bytes().subarray(end, end + len)).toString();
				dirs.set(nm, type);
				if (!rec) break;
				off += rec;
			}
		}
		want('/dev/null is DT_CHR in getdents64', dirs.get('null'), DT_CHR);
		want('/dev/zero is DT_CHR', dirs.get('zero'), DT_CHR);
		want('/dev/tty is DT_CHR', dirs.get('tty'), DT_CHR);
		want('/dev/ptmx is DT_CHR', dirs.get('ptmx'), DT_CHR);
		want('/dev/pts is DT_DIR', dirs.get('pts'), DT_DIR);
		want('close("/dev")', call(3, dfd, 0), 0);

		/* -- open /dev/ptmx, unlock, read the number ---------------------- */
		const mfd = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
		wantTrue('/dev/ptmx opens with O_RDWR|O_NOCTTY (0x102)',
			mfd >= 3, 'fd=' + mfd);
		/* A fresh pair is LOCKED, like Linux: the slave cannot be opened yet. */
		view().setInt32(G_INT, 1, true);
		want('locked /dev/pts/0 is refused with EIO',
			call(2, cstr('/dev/pts/0'), O_RDWR | O_NOCTTY, 0), EIO);
		view().setInt32(G_INT, 0, true);
		want('TIOCSPTLCK(unlock) answers 0',
			call(16, mfd, TIOCSPTLCK, G_INT), 0);
		view().setInt32(G_INT, -1, true);
		want('TIOCGPTN answers 0', call(16, mfd, TIOCGPTN, G_INT), 0);
		want('TIOCGPTN wrote N=0', view().getInt32(G_INT, true), 0);
		const sfd = call(2, cstr('/dev/pts/0'), O_RDWR | O_NOCTTY, 0);
		wantTrue('/dev/pts/0 opens a second fd', sfd >= 3 && sfd !== mfd,
			'master=' + mfd + ' slave=' + sfd);
		want('TIOCSCTTY on the slave answers 0', call(16, sfd, TIOCSCTTY, 0), 0);
		want('TIOCSCTTY on the master is ENOTTY', call(16, mfd, TIOCSCTTY, 0), ENOTTY);
		want('stat(slave) mode is S_IFCHR|0620',
			call(5, sfd, G_STAT) === 0 ? view().getUint32(G_STAT + 24, true) : -1,
			S_IFCHR | 0o620);
		want('slave st_rdev is 136,0',
			Number(view().getBigUint64(G_STAT + 40, true)), (136 << 8) | 0);

		/* -- read/write across the pair ----------------------------------- */
		want('empty master read is -EAGAIN (not 0, not EOF)',
			readText(mfd, 16).n, EAGAIN);
		want('write(master,"x")', writeText(mfd, 'x'), 1);
		const sx = readText(sfd, 16);
		want('read(slave) delivers "x"', sx.text, 'x');
		const mx = readText(mfd, 16);
		want('ECHO puts "x" back on the master', mx.text, 'x');
		want('master ring is empty again', readText(mfd, 16).n, EAGAIN);
		want('write(slave,"y")', writeText(sfd, 'y'), 1);
		want('read(master) delivers "y"', readText(mfd, 16).text, 'y');
		want('slave output does not echo back to the slave', readText(sfd, 16).n, EAGAIN);

		/* -- the line discipline: CR->NL, erase, ^D, ECHO ------------------ */
		want('write(master,"a\\r")', writeText(mfd, 'a\r'), 2);
		want('ICRNL: slave reads "a\\n"', readText(sfd, 16).text, 'a\n');
		want('ECHO of a completed line is CRLF on the master',
			readText(mfd, 16).text, 'a\r\n');
		want('write(master,"bc\\x7f")', writeText(mfd, 'bc\x7f'), 3);
		want('VERASE removes the "c"', readText(sfd, 16).text, 'b');
		want('ECHOE erases visually (BS SP BS)',
			readText(mfd, 16).text, 'bc\x08 \x08');
		want('write(master,"\\x04") at line start (VEOF)', writeText(mfd, '\x04'), 1);
		want('^D at line start is EOF (0)', readText(sfd, 16).n, 0);

		/* -- termios image + per-pair winsize ----------------------------- */
		want('TCGETS on the slave', call(16, sfd, TCGETS, G_TERM), 0);
		const iflag = view().getUint32(G_TERM + 0, true);
		const oflag = view().getUint32(G_TERM + 4, true);
		const cflag = view().getUint32(G_TERM + 8, true);
		const lflag = view().getUint32(G_TERM + 12, true);
		wantTrue('default iflag has ICRNL|IXON',
			(iflag & (ICRNL | IXON)) === (ICRNL | IXON), '0x' + iflag.toString(16));
		wantTrue('default oflag has OPOST|ONLCR',
			(oflag & (OPOST | ONLCR)) === (OPOST | ONLCR), '0x' + oflag.toString(16));
		want('default cflag is CS8|CREAD|B38400', cflag, 0xbf);
		wantTrue('default lflag has ISIG|ICANON|ECHO',
			(lflag & (ISIG | ICANON | ECHO)) === (ISIG | ICANON | ECHO),
			'0x' + lflag.toString(16));
		want('VINTR is ^C', bytes()[G_TERM + 17 + 0], 3);
		want('VEOF is ^D', bytes()[G_TERM + 17 + 4], 4);
		want('VERASE is DEL', bytes()[G_TERM + 17 + 2], 0x7f);

		/* TCSETS raw mode: ICANON|ECHO off -> bytes pass through un-echoed. */
		view().setUint32(G_TERM + 12, lflag & ~(ICANON | ECHO), true);
		want('TCSETS clears ICANON|ECHO', call(16, sfd, TCSETS, G_TERM), 0);
		want('raw: write(master,"z")', writeText(mfd, 'z'), 1);
		want('raw: slave sees "z" without a newline', readText(sfd, 16).text, 'z');
		want('raw: no ECHO on the master', readText(mfd, 16).n, EAGAIN);
		view().setUint32(G_TERM + 12, lflag, true);
		want('TCSETS restores the defaults', call(16, sfd, TCSETS, G_TERM), 0);

		view().setUint16(G_WS, 40, true);
		view().setUint16(G_WS + 2, 132, true);
		view().setUint16(G_WS + 4, 0, true);
		view().setUint16(G_WS + 6, 0, true);
		want('TIOCSWINSZ on the master', call(16, mfd, TIOCSWINSZ, G_WS), 0);
		view().setUint32(G_WS, 0, true);
		view().setUint32(G_WS + 4, 0, true);
		want('TIOCGWINSZ on the slave', call(16, sfd, TIOCGWINSZ, G_WS), 0);
		want('winsize rows are per-pair (40)', view().getUint16(G_WS, true), 40);
		want('winsize cols are per-pair (132)', view().getUint16(G_WS + 2, true), 132);

		/* -- poll(2) readiness through the kernel ------------------------- */
		const setPoll = (fd) => {
			view().setInt32(G_PFD, fd, true);
			view().setInt16(G_PFD + 4, POLLIN, true);
			view().setInt16(G_PFD + 6, 0, true);
		};
		setPoll(mfd);
		want('poll(master, POLLIN) is not ready on an idle pair',
			call(7, G_PFD, 1, 0), 0);
		want('idle master revents is 0', view().getInt16(G_PFD + 6, true), 0);
		want('write(slave,"q")', writeText(sfd, 'q'), 1);
		want('poll(master, POLLIN) is ready with slave output',
			call(7, G_PFD, 1, 0), 1);
		want('master revents is POLLIN', view().getInt16(G_PFD + 6, true), POLLIN);
		want('read(master) takes the "q"', readText(mfd, 16).text, 'q');

		/* ---- Phase C: the terminal driver (termios, queue, flow) ---------
		 * Every case below is a *real* ioctl/read/write through the exported
		 * dispatch: nothing reaches into the VFS internals, so a regression in
		 * the syscall path is caught here and not in a unit test of the class. */
		const inq = (fd) => {
			view().setInt32(G_INT, -1, true);
			const r = call(16, fd, TIOCINQ, G_INT);
			return r === 0 ? view().getInt32(G_INT, true) : r;
		};

		/* TIOCINQ/FIONREAD: bytes the next read would return.  A partial
		 * canonical line counts: it is waiting only for its terminator. */
		want('write(master,"hi") before TIOCINQ', writeText(mfd, 'hi'), 2);
		want('TIOCINQ on the slave counts the pending line', inq(sfd), 2);
		want('ECHO already put "hi" on the master', readText(mfd, 16).text, 'hi');
		want('read(slave) takes the partial line', readText(sfd, 16).text, 'hi');
		want('the queue is empty again', inq(sfd), 0);

		/* TCFLSH(TCIFLUSH): the queued input is gone, the echo already
		 * delivered to the master is not rewound. */
		want('write(master,"junk") before TCFLSH', writeText(mfd, 'junk'), 4);
		want('TIOCINQ sees the 4 queued bytes', inq(sfd), 4);
		want('TCFLSH(slave, TCIFLUSH) answers 0', call(16, sfd, TCFLSH, 0), 0);
		want('the flushed line is gone (EAGAIN)', readText(sfd, 16).n, EAGAIN);
		want('TCFLSH with an out-of-range queue is EINVAL',
			call(16, sfd, TCFLSH, 7), EINVAL);
		want('the echo of "junk" stayed on the master',
			readText(mfd, 16).text, 'junk');

		/* ECHOCTL: a control byte is echoed as ^X instead of itself. */
		want('write(master,"\\x01")', writeText(mfd, '\x01'), 1);
		want('ECHOCTL renders it as "^A" on the master',
			readText(mfd, 16).text, '^A');
		want('the byte itself still reaches the slave',
			readText(sfd, 16).text, '\x01');

		/* IXON: VSTOP swallows input until VSTART (Linux checks it before
		 * ICANON), and a swallowed byte is never echoed. */
		want('write(master,"\\x13") is VSTOP', writeText(mfd, '\x13'), 1);
		want('write(master,"k") while stopped', writeText(mfd, 'k'), 1);
		want('IXON holds the byte back', inq(sfd), 0);
		want('the stopped byte is not echoed either', readText(mfd, 16).n, EAGAIN);
		want('write(master,"\\x11") is VSTART', writeText(mfd, '\x11'), 1);
		want('write(master,"k") after VSTART', writeText(mfd, 'k'), 1);
		want('IXON released the byte', readText(sfd, 16).text, 'k');
		want('...and it is echoed now', readText(mfd, 16).text, 'k');

		/* TCSETSF: the input queue is dropped before the new termios applies. */
		want('write(master,"zz") before TCSETSF', writeText(mfd, 'zz'), 2);
		readText(mfd, 16);                                  /* drop the echo */
		view().setUint32(G_TERM + 12, lflag & ~(ICANON | ECHO), true);
		want('TCSETSF(raw) answers 0', call(16, sfd, TCSETSF, G_TERM), 0);
		want('TCSETSF flushed the queued input', readText(sfd, 16).n, EAGAIN);
		want('raw: write(master,"z") is immediate', writeText(mfd, 'z'), 1);
		want('raw: the slave reads it without a newline',
			readText(sfd, 16).text, 'z');
		view().setUint32(G_TERM + 12, lflag, true);
		want('TCSETSW restores canonical mode', call(16, sfd, TCSETSW, G_TERM), 0);

		/* ISIG: VINTR becomes a signal request for the pair, is echoed as ^C,
		 * and (NOFLSH clear) drops the pending input. */
		want('write(master,"ab") before ^C', writeText(mfd, 'ab'), 2);
		readText(mfd, 16);                                  /* drop the echo */
		const sentBefore = rt.ptyStats.sent;
		want('write(master,"\\x03") is VINTR', writeText(mfd, '\x03'), 1);
		wantTrue('^C asks the pair for a signal',
			rt.ptyStats.sent > sentBefore, JSON.stringify(rt.ptyStats));
		want('^C is echoed as "^C" + CRLF', readText(mfd, 16).text, '^C\r\n');
		want('^C emptied the input queue', readText(sfd, 16).n, EAGAIN);

		/* NOFLSH: the same ^C keeps the pending line. */
		view().setUint32(G_TERM + 12, lflag | NOFLSH, true);
		want('TCSETS sets NOFLSH', call(16, sfd, TCSETS, G_TERM), 0);
		want('write(master,"cd") with NOFLSH', writeText(mfd, 'cd'), 2);
		readText(mfd, 16);
		want('write(master,"\\x03") with NOFLSH', writeText(mfd, '\x03'), 1);
		readText(mfd, 16);                                  /* drop the ^C echo */
		want('NOFLSH kept the pending line', readText(sfd, 16).text, 'cd');
		view().setUint32(G_TERM + 12, lflag, true);
		want('TCSETS restores the default lflag', call(16, sfd, TCSETS, G_TERM), 0);

		/* VEOF mid-line: the partial line is delivered, and only an empty
		 * line makes the *next* read report EOF. */
		want('write(master,"ef") before ^D', writeText(mfd, 'ef'), 2);
		readText(mfd, 16);
		want('write(master,"\\x04") mid-line', writeText(mfd, '\x04'), 1);
		want('the partial line is delivered first', readText(sfd, 16).text, 'ef');
		want('no EOF was queued by a mid-line ^D', readText(sfd, 16).n, EAGAIN);

		/* -- Phase E: controlling terminal, session, foreground group ------ */
		/* Not a session leader yet: Linux refuses TIOCSCTTY with EPERM. */
		proc.pid = 7;
		proc.ppid = 1;
		proc.pgrp = 1;      /* still in the console shell's group: not a leader */
		proc.sid = 1;
		proc.forePgrp = 1;
		want('TIOCSCTTY from a non-session-leader is EPERM',
			call(16, sfd, TIOCSCTTY, 0), EPERM);
		/* setsid(2): a leader cannot call it again, the others get a new
		 * session whose id is their own pid (and a new process group). */
		want('setsid() makes pid 7 a session leader', call(112), 7);
		want('getpgid(0) follows the new session', call(121, 0), 7);
		want('getsid(0) is the new session id', call(124, 0), 7);
		want('a second setsid() is EPERM', call(112), EPERM);
		/* The pair is still owned by session 1, so taking it needs steal. */
		want('TIOCSCTTY without steal on a foreign pair is EPERM',
			call(16, sfd, TIOCSCTTY, 0), EPERM);
		want('TIOCSCTTY with steal (arg != 0) answers 0',
			call(16, sfd, TIOCSCTTY, 1), 0);
		view().setInt32(G_INT, -1, true);
		want('TIOCGPGRP answers 0', call(16, sfd, TIOCGPGRP, G_INT), 0);
		want('the new foreground group is the session leader',
			view().getInt32(G_INT, true), 7);
		view().setInt32(G_INT, 7, true);
		want('TIOCSPGRP(pgrp 7) answers 0', call(16, sfd, TIOCSPGRP, G_INT), 0);
		view().setInt32(G_INT, -1, true);
		want('TIOCGPGRP reads the group back', (() => {
			const r = call(16, sfd, TIOCGPGRP, G_INT);
			return r === 0 ? view().getInt32(G_INT, true) : r;
		})(), 7);
		const hupBefore = rt.ptyStats.hup;
		want('TIOCNOTTY from the session leader detaches', call(16, sfd, TIOCNOTTY, 0), 0);
		wantTrue('the detach hung the pair up (SIGHUP)',
			rt.ptyStats.hup > hupBefore, JSON.stringify(rt.ptyStats));
		want('after TIOCNOTTY the pair has no controlling terminal',
			call(16, sfd, TIOCGPGRP, G_INT), ENOTTY);
		/* Back to the console shell for the teardown assertions. */
		proc.pid = 1;
		proc.ppid = 0;
		proc.pgrp = 1;
		proc.sid = 1;
		proc.forePgrp = 1;

		/* -- close: hangup on the orphaned end, then the pair disappears --- */
		want('close(slave)', call(3, sfd, 0), 0);
		want('master read after the slave closed reports hangup (EIO)',
			readText(mfd, 16).n, EIO);
		want('close(master)', call(3, mfd, 0), 0);
		want('/dev/pts/0 is gone after teardown',
			call(2, cstr('/dev/pts/0'), O_RDWR | O_NOCTTY, 0), ENOENT);
		want('stat("/dev/pts/0") is ENOENT',
			call(4, cstr('/dev/pts/0'), G_STAT), ENOENT);
		const mfd2 = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
		want('the next /dev/ptmx reuses the lowest number', mfd2, mfd);
		view().setInt32(G_INT, 0, true);
		call(16, mfd2, TIOCSPTLCK, G_INT);
		view().setInt32(G_INT, -1, true);
		call(16, mfd2, TIOCGPTN, G_INT);
		want('the reused pair is N=0 again', view().getInt32(G_INT, true), 0);
		want('close the reused master', call(3, mfd2, 0), 0);

		/* The other direction: a closed master hangs up the slave, whose read
		 * reports EIO and whose poll reports POLLHUP -- a shell in a pane must
		 * not block forever on a terminal that no longer exists. */
		const mfd3 = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
		wantTrue('a third /dev/ptmx opens', mfd3 >= 3, 'fd=' + mfd3);
		view().setInt32(G_INT, 0, true);
		want('unlock the third pair', call(16, mfd3, TIOCSPTLCK, G_INT), 0);
		const sfd3 = call(2, cstr('/dev/pts/0'), O_RDWR | O_NOCTTY, 0);
		wantTrue('its slave opens', sfd3 >= 3, 'fd=' + sfd3);
		want('close(third master)', call(3, mfd3, 0), 0);
		want('the orphaned slave read reports hangup (EIO)',
			readText(sfd3, 16).n, EIO);
		view().setInt32(G_PFD, sfd3, true);
		view().setInt16(G_PFD + 4, POLLIN, true);
		view().setInt16(G_PFD + 6, 0, true);
		want('poll(orphaned slave) reports the hangup', call(7, G_PFD, 1, 0), 1);
		wantTrue('POLLHUP is set on the orphaned slave',
			(view().getInt16(G_PFD + 6, true) & POLLHUP) !== 0,
			'revents=0x' + view().getInt16(G_PFD + 6, true).toString(16));
		want('close(orphaned slave)', call(3, sfd3, 0), 0);
	} else {
		fail.push('unknown case ' + name);
	}

	/* stdin's fd 0 poll on a host without the page's keyboard: untouched. */
	const stats = rt.stats();
	const payload = '@@CASE@@' + JSON.stringify({
		name, rc, trap, checks, fail,
		out: name === 'devfs' ? tty.text().slice(-4000) : '',
		syscalls: stats.syscalls,
		elapsed: Date.now() - t0,
	}) + '\n';
	fs.writeSync(1, payload);
	process.exit(0);
}

function tailOf(text) {
	return String(text || '').split('\n').filter(Boolean).slice(-6).join(' | ');
}

/* -------------------------------------------------------------------------
 * Parent mode
 * ---------------------------------------------------------------------- */
const failures = [];
const notes = [];

/* The child's last @@PROGRESS@@ record: which assertion completed, which
 * syscall returned, and (when it stopped answering) the call it was in. */
function progressOf(stderr) {
	const lines = String(stderr || '').split('\n')
		.filter((l) => l.startsWith('@@PROGRESS@@'));
	if (!lines.length) return null;
	try {
		return JSON.parse(lines[lines.length - 1].slice('@@PROGRESS@@'.length));
	} catch {
		return null;
	}
}

/** One line naming exactly where a case stopped answering. */
function wedgeReport(last) {
	if (!last) return 'the child never reported a single assertion';
	const where = last.pending
		? `stopped inside ${last.pending}`
		: `stopped after "${last.at}"`;
	const after = last.lastCall ? ` (last syscall that returned: ${last.lastCall})` : '';
	const during = last.at && last.pending ? `, which ran for "${last.at}"` : '';
	return `${where}${during}${after}; ${last.done} assertion(s) and ` +
		`${last.failed} failure(s) had been recorded`;
}

function hintFor(last) {
	if (!last) return '';
	const pendingCall = String(last.pending || '');
	const hit = WEDGE_HINTS.find((h) => h.re.test(pendingCall));
	return hit ? hit.hint : '';
}

function runCase(name) {
	const started = Date.now();
	const budget = budgetOf(name);
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: budget,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 32 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		const last = progressOf(res.stderr);
		return { name, elapsed, timedOut: true, last,
			error: `wedged: ${wedgeReport(last)}; killed at the ${budget} ms backstop` };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-1200) };
	}
	try {
		return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
	} catch (err) {
		return { name, elapsed, error: `unreadable case result (${err && err.message})` };
	}
}

if (!fs.existsSync(C6OS)) {
	console.log('FAIL: missing kernel ' + C6OS);
	process.exit(1);
}
if (!fs.existsSync(GUEST)) {
	console.log('FAIL: missing guest ' + GUEST + ' (set GUEST=)');
	process.exit(1);
}

for (const name of ['pty', 'devfs']) {
	const r = runCase(name);
	notes.push(`${name}: ${r.timedOut ? 'WEDGED' : (r.elapsed + 'ms')}`);
	if (r.timedOut || r.error) {
		failures.push(`${name}: ${r.error || 'timed out'}`);
		if (r.timedOut) {
			console.log(`FAIL ${name}: ${r.error}`);
			const hint = hintFor(r.last);
			if (hint) console.log(`[check-pty] ${name}: ${hint}`);
		}
		continue;
	}
	for (const c of r.checks || []) {
		if (!c.ok) {
			const detail = c.detail !== undefined
				? c.detail
				: `got ${c.got}, want ${c.expected}`;
			failures.push(`${name}: ${c.label} (${detail})`);
			console.log(`FAIL ${name}: ${c.label} (${detail})`);
		} else {
			console.log(`ok   ${name}: ${c.label}`);
		}
	}
	for (const f of r.fail || []) {
		if (!(r.checks || []).some((c) => !c.ok && f.startsWith(c.label))) {
			failures.push(`${name}: ${f}`);
		}
	}
	if (r.out) {
		console.log(`---- ${name} guest output tail ----`);
		console.log(plain(r.out));
		console.log('---- end ----');
	}
	if (!(r.checks || []).length) failures.push(`${name}: child reported no checks`);
}

if (notes.length) for (const note of notes) console.log('[check-pty]', note);
if (failures.length) {
	for (const failure of failures) console.log('[check-pty] FAIL:', failure);
	console.log(`FAIL: x64-alpine devfs + pty (${failures.length} assertion(s))`);
	process.exit(1);
}
console.log('PASS: x64-alpine devfs (/dev/null, S_IFCHR stat, DT_CHR) and a minimal ' +
	'pty pair (/dev/ptmx + /dev/pts/0, TIOCSPTLCK/TIOCGPTN/TIOCSCTTY, ' +
	'-EAGAIN on an idle read, console line discipline, poll, close teardown)');