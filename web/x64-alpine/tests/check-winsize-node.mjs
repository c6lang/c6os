#!/usr/bin/env node
/*
 * check-winsize-node.mjs — acceptance for "the wasm guest sees the page's real
 * terminal size, and a resize reaches it".
 *
 * THE BUG THIS PINS (user report, 2026-12-07)
 *   Inside the browser/wasm guest the uya-agent TUI's dialog box came out
 *   ragged: the right border was missing and columns did not line up, while the
 *   same TUI was fine natively.  A TUI lays its box out for `ws_col` cells, so
 *   any disagreement between what TIOCGWINSZ answers and the renderer's grid
 *   shows up as exactly that.  abi/wasm-linux/wasm_syscall.c6 answered
 *   TIOCGWINSZ with a compiled-in 24x80 and TIOCSWINSZ discarded its argument:
 *   every guest in the wasm build saw one fixed geometry no matter how wide the
 *   page was.
 *
 * WHAT IS ASSERTED
 *   A. the numbers the guest reads are the page's, not 80x24:
 *      with the SAB at 120x40 the guest's own linux.syscall entry answers
 *      ioctl(0/1, TIOCGWINSZ) = rows 40 / cols 120 -- read back out of the
 *      guest's linear memory, exactly where the TUI's struct winsize lives;
 *   B. the *kernel* ABI (the direct backend, where the guest links
 *      linux_syscall straight to c6os.wasm and no adapter synthesises the
 *      answer) agrees: 40/120, not the old hardcoded 24/80;
 *   C. TIOCSWINSZ is remembered per terminal object: a guest that sets 25x81
 *      reads 25x81 back, and a later host resize wins again (the page is newer
 *      than the guest's stale value);
 *   D. a resize reaches the guest both ways: the geometry changes on the next
 *      read (90x30, then 100x45), and the ABI raises SIGWINCH -- once per
 *      resize -- both from the kernel's syscall-entry sequence check and from
 *      the adapter's host poll point (rt.signalStats.winch).
 *
 * The guest-side probe goes through `rt._guestDispatch`, which IS the closure
 * wired as the guest module's `linux.syscall` import (adapter.mjs), and through
 * the kernel export the direct backend binds to (`linux_syscall`).  The
 * pointers are offsets in the guest's own linear memory, so the struct winsize
 * is read back from where the guest really wrote it -- no synthetic values.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-winsize-node.mjs
 *   C6OS=/path/c6os.wasm GUEST=/path/busybox-sh-uya.wasm node ...
 *
 * Success ends with exactly:
 * PASS: /c6os/ guest terminal geometry follows the page (120x40 -> 90x30)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const C6OS = process.env.C6OS
	? path.resolve(process.env.C6OS)
	: path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const { createRuntime } = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
const { SabTty } = await import(pathToFileURL(path.join(BASE, 'web', 'tty-host.mjs')).href);
const { createTtySab, TTY_INDEX: I } =
	await import(pathToFileURL(path.join(BASE, 'web', 'tty-layout.mjs')).href);

const checks = [];
const fail = [];
function want(label, got, expected) {
	const ok = got === expected;
	checks.push({ label, ok });
	if (!ok) fail.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
	return ok;
}
function wantTrue(label, cond, detail) {
	const ok = !!cond;
	checks.push({ label, ok });
	if (!ok) fail.push(`${label}${detail ? ' (' + detail + ')' : ''}`);
	return ok;
}

const TIOCGWINSZ = 0x5413;
const TIOCSWINSZ = 0x5414;
const SIGWINCH = 28;

const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

/* The page's side of the contract: page.js writes COLS/ROWS and bumps
 * RESIZE_SEQ in term.onResize.  The harness does the same two stores. */
const sab = createTtySab();
const tty = new SabTty(sab, { log: () => {} });
const ctrl = tty.ctrl;
function pageResize(cols, rows) {
	Atomics.store(ctrl, I.COLS, cols);
	Atomics.store(ctrl, I.ROWS, rows);
	Atomics.add(ctrl, I.RESIZE_SEQ, 1);
	Atomics.notify(ctrl, I.RESIZE_SEQ);
}
pageResize(120, 40);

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
/* The initial guest process (pid 1, kernel slot 0) owns the console: select it
 * so the kernel's signal rows are the ones the running shell would use. */
rt.currentProc = rt._initialProcess;
if (rt.kernel && rt.kernel.exports.wasm_proc_select) rt.kernel.exports.wasm_proc_select(0);

/* ---- probe helpers ----------------------------------------------------- */
const GBYTES = () => new Uint8Array(rt.guestMemory.buffer);
const GVIEW = () => new DataView(rt.guestMemory.buffer);
/* The struct winsize lives in the guest's own stack area in the real TUI; any
 * writable slot in its linear memory is equivalent for the read-back. */
const G_WS = rt.guestMemory.buffer.byteLength - 4096;
const gbytes = (p, n) => Buffer.from(GBYTES().subarray(p, p + n));
const call = (nr, ...a) => Number(rt._guestDispatch(
	BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
const kern = (nr, ...a) => Number(BigInt.asIntN(64, BigInt(
	rt.kernel.exports.linux_syscall(BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))))));
/* The kernel validates pointers against its own linear-memory guest window,
 * exactly like it does for a direct-backend guest. */
const K_WS = 0x1ffff8;                  /* high end of [0x180000, 0x200000) */
const kview = () => new DataView(rt.kernelMemory.buffer);
function kernWinsize() {
	kview().setUint16(K_WS, 0, true);
	kview().setUint16(K_WS + 2, 0, true);
	kview().setUint16(K_WS + 4, 0xffff, true);
	kview().setUint16(K_WS + 6, 0xffff, true);
	const rc = kern(16, 0, TIOCGWINSZ, K_WS);
	return {
		rc,
		rows: kview().getUint16(K_WS, true),
		cols: kview().getUint16(K_WS + 2, true),
		x: kview().getUint16(K_WS + 4, true),
		y: kview().getUint16(K_WS + 6, true),
	};
}
function guestWinsize(fd) {
	GBYTES().fill(0, G_WS, G_WS + 8);
	const rc = call(16, fd, TIOCGWINSZ, G_WS);
	return {
		rc,
		rows: GVIEW().getUint16(G_WS, true),
		cols: GVIEW().getUint16(G_WS + 2, true),
	};
}
const pendingMask = () => Number(BigInt.asUintN(64, BigInt(
	rt.kernel.exports.linux_sig_pending())));
const hasWinch = () => ((pendingMask() >>> (SIGWINCH - 1)) & 1) === 1;
const takeSig = () => Number(BigInt.asIntN(64, BigInt(
	rt.kernel.exports.wasm_proc_sig_take(0))));
const drainSig = () => { while (takeSig() > 0) { /* drop */ } };

/* ---- A. the guest's own syscall entry sees 120x40 ---------------------- */
{
	const ws0 = guestWinsize(0);
	const ws1 = guestWinsize(1);
	console.log(`[winsize] guest ioctl(0, TIOCGWINSZ) = ${ws0.rows} ${ws0.cols}` +
		`  (stty size would print "${ws0.rows} ${ws0.cols}")`);
	want('guest ioctl(0, TIOCGWINSZ) succeeds', ws0.rc, 0);
	want('guest sees rows = 40 (the SAB, not the old 24)', ws0.rows, 40);
	want('guest sees cols = 120 (the SAB, not the old 80)', ws0.cols, 120);
	want('guest ioctl(1, TIOCGWINSZ) agrees', `${ws1.rows} ${ws1.cols}`, '40 120');
	/* The bytes really came out of the guest's own memory. */
	want('winsize struct in guest memory is <rows:40, cols:120>',
		gbytes(G_WS, 4).toString('hex'), '2800' + '7800');
}

/* ---- B. the kernel ABI answers the same (direct backend) --------------- */
{
	const k0 = kernWinsize();
	console.log(`[winsize] kernel linux_syscall(ioctl TIOCGWINSZ) = ${k0.rows} ${k0.cols}`);
	want('kernel TIOCGWINSZ succeeds', k0.rc, 0);
	want('kernel answers rows = 40 (was the hardcoded 24)', k0.rows, 40);
	want('kernel answers cols = 120 (was the hardcoded 80)', k0.cols, 120);
	want('ws_x/ws_y are 0', `${k0.x} ${k0.y}`, '0 0');
}

/* ---- C. TIOCSWINSZ is remembered, and a page resize overrides it ------- */
{
	kview().setUint16(K_WS, 25, true);
	kview().setUint16(K_WS + 2, 81, true);
	const set = kern(16, 0, TIOCSWINSZ, K_WS);
	const back = kernWinsize();
	console.log(`[winsize] after guest TIOCSWINSZ(25x81) the kernel reads ${back.rows} ${back.cols}`);
	want('guest TIOCSWINSZ(0, 25x81) succeeds', set, 0);
	want('TIOCGWINSZ returns the stored rows', back.rows, 25);
	want('TIOCGWINSZ returns the stored cols', back.cols, 81);
	/* 0x0 is a bad argument, not "clear the size" (the page pty path agrees). */
	kview().setUint16(K_WS, 0, true);
	kview().setUint16(K_WS + 2, 0, true);
	want('TIOCSWINSZ(0x0) is -EINVAL', kern(16, 0, TIOCSWINSZ, K_WS), -22);
	/* The page is newer than the guest's stale value. */
	drainSig();
	pageResize(90, 30);
	const after = kernWinsize();
	console.log(`[winsize] after page resize to 90x30 the kernel reads ${after.rows} ${after.cols}`);
	want('a page resize drops the guest-set rows', after.rows, 30);
	want('a page resize drops the guest-set cols', after.cols, 90);
}

/* ---- D. the resize also raises SIGWINCH -------------------------------- */
{
	console.log(`[winsize] linux_sig_pending() after the resize = ` +
		`0x${pendingMask().toString(16)} (SIGWINCH bit ${hasWinch() ? 'set' : 'clear'})`);
	wantTrue('kernel-A-level resize raised SIGWINCH', hasWinch());
	want('wasm_proc_sig_take(0) returns SIGWINCH', takeSig(), SIGWINCH);
	drainSig();
	/* Once per resize: the next host resize raises it again, an idle stretch
	 * without one does not. */
	kern(39);                                     /* getpid: no resize seen */
	wantTrue('no SIGWINCH without a resize', !hasWinch());
	pageResize(100, 45);
	const k2 = kernWinsize();
	want('a second resize reaches TIOCGWINSZ', `${k2.rows} ${k2.cols}`, '45 100');
	wantTrue('a second resize raises SIGWINCH again', hasWinch());
	drainSig();
	/* The adapter's host poll point (guest syscall entry / signal probe) does
	 * the same for the page's own lifted guest. */
	const before = rt.signalStats.winch;
	pageResize(132, 43);
	rt._checkInterrupt('winsize-test');
	console.log(`[winsize] adapter resize hook raised=${rt.signalStats.winch - before}` +
		` pending=0x${pendingMask().toString(16)}`);
	want('adapter host point counts the resize', rt.signalStats.winch - before, 1);
	wantTrue('adapter host point queues SIGWINCH for the running process', hasWinch());
	want('and the guest can take it', takeSig(), SIGWINCH);
	const ws3 = guestWinsize(0);
	console.log(`[winsize] guest ioctl(0, TIOCGWINSZ) now = ${ws3.rows} ${ws3.cols}`);
	want('the guest now reads the newest geometry', `${ws3.rows} ${ws3.cols}`, '43 132');
}

/* ---- report ------------------------------------------------------------ */
const passed = checks.filter((c) => c.ok).length;
if (fail.length) {
	for (const line of fail) console.error('FAIL ' + line);
	console.error(`FAIL: ${passed}/${checks.length} checks passed`);
	process.exit(1);
}
console.log(`[winsize] ${passed}/${checks.length} checks passed`);
console.log('PASS: /c6os/ guest terminal geometry follows the page (120x40 -> 90x30)');