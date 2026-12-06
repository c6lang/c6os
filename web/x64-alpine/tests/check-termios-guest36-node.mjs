#!/usr/bin/env node
/*
 * check-termios-guest36-node.mjs — the guest-side `struct termios` of
 * ioctl(TCGETS/TCSETS) is the 36-byte kernel uapi shape, never glibc's 60.
 *
 * THE BUG THIS PINS
 *   sysIoctl answered TCGETS by copying the fs-side 60-byte termios image to
 *   the guest pointer, and read 60 bytes back for TCSETS.  Every libc's
 *   tcgetattr()/tcsetattr() passes the kernel uapi `struct termios`, which is
 *   36 bytes on x86-64 (4 tcflag_t + cc_t c_line + cc_t c_cc[19]); the 60-byte
 *   image exists only in the libc's *own* struct termios, on the libc side of
 *   the ioctl(2) boundary.  The extra 24 bytes ran past the caller's 36-byte
 *   stack slot and zeroed saved registers -- on the official
 *   busybox:1.36.1-uclibc guest that destroyed the TLS self-pointer
 *   (saved %rbx == -8) and the image died at startup with
 *   `x64lang: bad guest address 0xfffffffffffffff8 width 4`.  The lift was
 *   correct; only this adapter was wrong.
 *
 * WHAT IS ASSERTED (all through the exported linux.syscall dispatch, the exact
 * closure the guest imports as `linux.syscall`; pointers live in the guest's
 * own linear memory, the guest itself is not run)
 *
 *   A. pty fd path — the guest object is placed as the first 36 bytes of a
 *      60-byte mapped window whose remaining 24 bytes hold a 0xAA sentinel.
 *      TCGETS and TCSETS must return 0, fill exactly 36 bytes, and leave the
 *      sentinel at 0xAA: the old code's 60-byte copy wrote over it.
 *   B. S_AUX (kernel) path — the same 36-byte object + 24-byte sentinel on the
 *      console tty behind fd 0/1/2 (the requests the c6os kernel answers, not
 *      the VFS-backed /dev/tty).  The kernel side keeps its 60-byte image; the
 *      guest copy is 36 bytes, so the sentinel is untouched.  This is the
 *      `size = 60; gsize = 36` hunk.
 *   C. the range check is 36 bytes — an object whose last byte is the last
 *      guest byte is accepted (the 60-byte check answered -EFAULT).
 *   D. TCSETS round-trip — clearing ECHO in the 36-byte image clears it in the
 *      kernel's image (a subsequent TCGETS reports it cleared).
 *
 * Usage:
 *   node web/x64-alpine/tests/check-termios-guest36-node.mjs
 *   GUEST=/path/to/busybox-guest.wasm node web/x64-alpine/tests/check-termios-guest36-node.mjs
 *
 * GUEST defaults to this checkout's build/busybox-sh-uya.wasm and is only
 * *instantiated* (the guest is not run), so any x64lang guest image works; the
 * official 43 MB busybox:1.36.1-uclibc image is the one the bug was found on:
 *   GUEST=/home/winger/c6x-guests/final/guest.wasm node ...
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

/* Linux wire values (spelled out, they are the ABI). */
const O_RDWR = 2;
const O_NOCTTY = 0x100;
const TCGETS = 0x5401;
const TCSETS = 0x5402;
const TIOCSPTLCK = 0x40045431;
const TIOCGPTN = 0x80045430;
const ISIG = 0x1;
const ICANON = 0x2;
const ECHO = 0x8;
const ECHOCTL = 0x200;
const ICRNL = 0x100;
const IXON = 0x400;
const OPOST = 0x1;
const ONLCR = 0x4;

/* x86-64 kernel uapi struct termios (asm-generic/termbits.h):
 *   tcflag_t c_iflag  +0   tcflag_t c_oflag  +4   tcflag_t c_cflag  +8
 *   tcflag_t c_lflag +12   cc_t c_line       +16  cc_t c_cc[19]   +17
 * = 36 bytes.  c_cc: VINTR=0, VQUIT=1, VERASE=2, VKILL=3, VEOF=4, VTIME=5,
 * VMIN=6. */
const TERMIOS_GUEST_SIZE = 36;
const C_IFLAG = 0;
const C_OFLAG = 4;
const C_CFLAG = 8;
const C_LFLAG = 12;
const C_CC = 17;
const VINTR = 0;
const VERASE = 2;
const VEOF = 4;
const SENTINEL = 0xaa;

const failures = [];
let checks = 0;
function want(label, got, expected) {
	checks += 1;
	const ok = got === expected;
	const line = (ok ? 'ok   ' : 'FAIL ') + label +
		(ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(expected)})`);
	console.log(line);
	if (!ok) failures.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
	return ok;
}
function wantTrue(label, cond, detail) {
	checks += 1;
	const ok = !!cond;
	const line = (ok ? 'ok   ' : 'FAIL ') + label + (ok || !detail ? '' : ` (${detail})`);
	console.log(line);
	if (!ok) failures.push(`${label}${detail ? ` (${detail})` : ''}`);
	return ok;
}

const t0 = Date.now();

try {
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);
	const { SabTty } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-host.mjs')).href);
	const { createTtySab } = await import(pathToFileURL(
		path.join(BASE, 'web', 'tty-layout.mjs')).href);

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* The page stack: real SabTty ring, real VFS image, real adapter.  The
	 * guest is instantiated (createRuntime) but never run: every case below is
	 * an ioctl through rt._guestDispatch with pointers into the guest's linear
	 * memory, exactly like tests/check-pty-node.mjs's `pty` case. */
	const fsObj = new ImageFs(manifest, blob);
	const tty = new SabTty(createTtySab(), { log: () => {} });
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		image: { manifest, blob, fs: fsObj },
		fs: fsObj,
		tty,
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});

	const size = rt.guestMemory.buffer.byteLength;
	const G_PATH = size - 4096;        /* path scratch */
	const G_INT = size - 4000;         /* TIOCSPTLCK / TIOCGPTN int */
	/* The 60-byte window the old code believed in: 36 bytes of guest object
	 * followed by a 24-byte sentinel that a 60-byte copy overwrites. */
	const G_WINDOW = size - 3900;
	const G_TERM = G_WINDOW;
	const G_SENTINEL = G_WINDOW + TERMIOS_GUEST_SIZE;
	const G_EDGE = size - TERMIOS_GUEST_SIZE;   /* object ends at guest end */

	const bytes = () => new Uint8Array(rt.guestMemory.buffer);
	const view = () => new DataView(rt.guestMemory.buffer);
	const call = (nr, ...a) => Number(rt._guestDispatch(
		BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
	const cstr = (p) => {
		bytes().set(new TextEncoder().encode(p + '\0'), G_PATH);
		return G_PATH;
	};
	const fillSentinel = () => bytes().fill(SENTINEL, G_SENTINEL, G_WINDOW + 60);
	const armWindow = () => bytes().fill(SENTINEL, G_TERM, G_WINDOW + 60);
	const sentinelIntact = (label) => wantTrue(
		label + ': 24-byte sentinel after the 36-byte object is untouched',
		bytes().subarray(G_SENTINEL, G_WINDOW + 60).every((b) => b === SENTINEL),
		'got ' + Buffer.from(bytes().subarray(G_SENTINEL, G_WINDOW + 60)).toString('hex'));

	/* ---- a real pty pair: /dev/ptmx -> unlock -> /dev/pts/0 ----------- */
	const mfd = call(2, cstr('/dev/ptmx'), O_RDWR | O_NOCTTY, 0);
	wantTrue('/dev/ptmx opens', mfd >= 3, 'fd=' + mfd);
	view().setInt32(G_INT, 0, true);   /* 0 = unlock */
	want('TIOCSPTLCK(0) unlocks the pair', call(16, mfd, TIOCSPTLCK, G_INT), 0);
	want('TIOCGPTN reads the pair number', call(16, mfd, TIOCGPTN, G_INT), 0);
	const ptn = view().getInt32(G_INT, true);
	const sfd = call(2, cstr('/dev/pts/' + ptn), O_RDWR | O_NOCTTY, 0);
	wantTrue('/dev/pts/' + ptn + ' opens (the shell\'s stdin/stdout)', sfd >= 3,
		'fd=' + sfd);

	/* ---- A. pty fd path: TCGETS fills 36 bytes, not 60 ---------------- */
	armWindow();
	want('TCGETS(slave) returns 0', call(16, sfd, TCGETS, G_TERM), 0);
	sentinelIntact('TCGETS(slave)');
	/* The 36 bytes really are the uapi image (a garbage/zero window would
	 * also leave the sentinel alone). */
	const iflag = view().getUint32(G_TERM + C_IFLAG, true);
	const oflag = view().getUint32(G_TERM + C_OFLAG, true);
	const cflag = view().getUint32(G_TERM + C_CFLAG, true);
	const lflag = view().getUint32(G_TERM + C_LFLAG, true);
	wantTrue('TCGETS: iflag has ICRNL|IXON',
		(iflag & (ICRNL | IXON)) === (ICRNL | IXON), '0x' + iflag.toString(16));
	wantTrue('TCGETS: oflag has OPOST|ONLCR',
		(oflag & (OPOST | ONLCR)) === (OPOST | ONLCR), '0x' + oflag.toString(16));
	want('TCGETS: cflag is CS8|CREAD|B38400', cflag, 0xbf);
	wantTrue('TCGETS: lflag has ISIG|ICANON|ECHO',
		(lflag & (ISIG | ICANON | ECHO)) === (ISIG | ICANON | ECHO),
		'0x' + lflag.toString(16));
	want('TCGETS: VINTR is ^C (c_cc[0] at +17)', bytes()[G_TERM + C_CC + VINTR], 3);
	want('TCGETS: VEOF is ^D (c_cc[4])', bytes()[G_TERM + C_CC + VEOF], 4);
	want('TCGETS: VERASE is DEL (c_cc[2])', bytes()[G_TERM + C_CC + VERASE], 0x7f);

	/* ---- D. TCSETS round-trip through the same 36-byte object ---------- */
	view().setUint32(G_TERM + C_LFLAG, lflag & ~ECHO, true);
	fillSentinel();
	want('TCSETS(slave) returns 0', call(16, sfd, TCSETS, G_TERM), 0);
	sentinelIntact('TCSETS(slave)');
	armWindow();   /* re-arm the object too: TCGETS overwrites it */
	want('TCGETS(slave) after TCSETS returns 0', call(16, sfd, TCGETS, G_TERM), 0);
	wantTrue('TCSETS really cleared ECHO in the kernel image',
		(view().getUint32(G_TERM + C_LFLAG, true) & ECHO) === 0,
		'0x' + view().getUint32(G_TERM + C_LFLAG, true).toString(16));
	sentinelIntact('TCGETS(slave) after TCSETS');
	/* Restore ECHO for the rest of the harness (not asserted). */
	view().setUint32(G_TERM + C_LFLAG, view().getUint32(G_TERM + C_LFLAG, true) | ECHO);
	call(16, sfd, TCSETS, G_TERM);

	/* ---- C. the acceptance window is 36 bytes, not 60 ---------------- */
	bytes().fill(0x11, G_EDGE, size);
	want('TCGETS with the object ending at the last guest byte is accepted',
		call(16, sfd, TCGETS, G_EDGE), 0);
	bytes().fill(0x11, G_EDGE, size);
	want('TCSETS with the object ending at the last guest byte is accepted',
		call(16, sfd, TCSETS, G_EDGE), 0);

	/* ---- B. S_AUX/kernel path: the console tty behind fd 0/1/2 -------
	 * A VFS-backed /dev/tty object is not the kernel's tty (it answers
	 * -ENOTTY, which is honest); the kernel console is fd 0/1/2, and that is
	 * the fd path where the kernel really sees the staged 60-byte image. */
	for (const cfd of [0, 1, 2]) {
		armWindow();
		want(`TCGETS(fd ${cfd}) returns 0 (S_AUX/kernel path)`,
			call(16, cfd, TCGETS, G_TERM), 0);
		sentinelIntact(`TCGETS(fd ${cfd})`);
		/* The 36 bytes are the kernel image, not a zeroed or stale window. */
		wantTrue(`TCGETS(fd ${cfd}): iflag has ICRNL|IXON`,
			(view().getUint32(G_TERM + C_IFLAG, true) & (ICRNL | IXON)) ===
			(ICRNL | IXON),
			'0x' + view().getUint32(G_TERM + C_IFLAG, true).toString(16));
		want(`TCGETS(fd ${cfd}): cflag is CS8|CREAD|B38400`,
			view().getUint32(G_TERM + C_CFLAG, true), 0xbf);
		want(`TCGETS(fd ${cfd}): VINTR is ^C`, bytes()[G_TERM + C_CC + VINTR], 3);
		want(`TCGETS(fd ${cfd}): VEOF is ^D`, bytes()[G_TERM + C_CC + VEOF], 4);
		fillSentinel();   /* keep the kernel image that TCGETS just produced */
		want(`TCSETS(fd ${cfd}) returns 0 (S_AUX/kernel path)`,
			call(16, cfd, TCSETS, G_TERM), 0);
		sentinelIntact(`TCSETS(fd ${cfd})`);
	}

	want('close(slave)', call(3, sfd, 0), 0);
	want('close(master)', call(3, mfd, 0), 0);

	if (failures.length) {
		for (const f of failures) console.log('[termios36] FAIL: ' + f);
		console.log(`FAIL: guest struct termios is 36 bytes (${failures.length} of ${checks} assertions)`);
		process.exit(1);
	}
	console.log(`checks: ${checks} assertions in ${((Date.now() - t0) / 1000).toFixed(2)}s`);
	console.log('PASS: ioctl(TCGETS/TCSETS) copies the 36-byte kernel uapi struct termios ' +
		'on the guest side (pty fd path and S_AUX/kernel path), never the 60-byte libc image');
} catch (err) {
	console.error('FAIL: ' + (err && err.stack ? err.stack : err));
	process.exit(1);
}