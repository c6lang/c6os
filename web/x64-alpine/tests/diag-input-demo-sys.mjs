#!/usr/bin/env node
/*
 * diag-input-demo-sys.mjs — DIAGNOSTIC ONLY, not registered in any runner.
 *
 * The wire replay (diag-input-demo-wire.mjs) says the Wayland server answers
 * wl_input_demo.c correctly.  So the question moves to the client's I/O: the
 * client's event loop is built on three syscalls —
 *
 *   pump_once()  recv(fd, buf, n, MSG_DONTWAIT)   wl_input_demo.c:336-351
 *   wait_batch() poll(&pfd, 1, 120)               wl_input_demo.c:375-387
 *   wait_pump()  recv(fd, buf, n, 0)              wl_input_demo.c:389-407
 *
 * — and it relies on the first one being NON-BLOCKING ("没数据是 EAGAIN 而不是
 * 卡住").  This script boots the real adapter (`createRuntime`, the same way
 * check-wayland-sys-node.mjs does), connects a guest fd to the Wayland path
 * exactly like the client does, and then asks the adapter each question
 * directly, with no browser and no guest program:
 *
 *   1. what does the guest end of the Wayland pair look like (nonblock flag)?
 *   2. recv(MSG_DONTWAIT) on an EMPTY queue: does it call the blocking wait?
 *   3. the same call with the real wait and an idle hook that answers LATE:
 *      if a "non-blocking" recv returns that late data, the flag was ignored;
 *   4. poll(POLLIN, 0 / 120) on the pair: honest readiness?
 *   5. recv() with bytes already queued: the normal path.
 *
 * Run: node web/x64-alpine/tests/diag-input-demo-sys.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const WAYLAND_PATH = '/run/user/0/wayland-0';
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const MSG_DONTWAIT = 0x40;
const POLLIN = 0x1;
const EAGAIN = -11;

const { createRuntime } = await import(
	pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(
	pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);

class SilentTty {
	read() { return new Uint8Array(0); }
	readInto() { return 0; }
	poll() { return 0; }
	pollWait() { return 0; }
	write(bytes) { return bytes.length; }
	setTermios() {}
	windowSize() { return { cols: 100, rows: 30 }; }
}

const manifest = JSON.parse(fs.readFileSync(
	path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

const rt = await createRuntime({
	c6osWasm: fs.readFileSync(C6OS),
	guestWasm: fs.readFileSync(GUEST),
	tty: new SilentTty(),
	fs: new ImageFs(manifest, blob),
	argv: ['busybox', 'sh'],
	envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
	net: null,
	log: () => {},
});
rt.currentProc = rt._initialProcess;

const size = rt.guestMemory.buffer.byteLength;
const TOP = size - 2048;
const L = {
	SA: TOP, NAME: TOP + 200, DATA: TOP + 448, LENP: TOP + 1024,
	PFD: TOP + 1100,
};
const bytes = () => new Uint8Array(rt.guestMemory.buffer);
const view = () => new DataView(rt.guestMemory.buffer);
const call = (nr, ...args) => Number(rt._guestDispatch(
	BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
const put = (at, s) => {
	const b = new TextEncoder().encode(s);
	bytes().set(b, at);
	return b.length;
};
const get = (at, n) => Buffer.from(bytes().subarray(at, at + n)).toString('utf8');

const out = [];
const say = (s) => { out.push(s); console.log(s); };
function verdict(label, ok, detail) {
	say((ok ? 'ok   - ' : 'FAIL - ') + label + (detail ? '  [' + detail + ']' : ''));
	return ok;
}

/* ---- connect a guest fd to the Wayland path, exactly like the client --- */
bytes().fill(0, L.SA, L.SA + 110);
view().setUint16(L.SA, AF_UNIX, true);
bytes().set(new TextEncoder().encode(WAYLAND_PATH), L.SA + 2);
const fd = call(41, AF_UNIX, SOCK_STREAM, 0);
const conn = call(42, fd, L.SA, 110);
const ep = (rt.waylandEndpoints || [])[0];
say('=== the client\'s three syscalls against the real adapter ===');
say('socket()=' + fd + ' connect()=' + conn + ' endpoint=' + (ep ? ep.path : 'none'));

/* ---- 1. the guest end's non-blocking flag ----------------------------- */
const row = rt.currentProc.pairFds.get(fd) || {};
say('\n-- 1. the pair end the guest got for /run/user/0/wayland-0');
say('   proc.pairFds.get(' + fd + ') = { end: ' + row.end + ', nonblock: '
	+ row.nonblock + ' }   (adapter.mjs:7802 installs it with nonblock=false)');
say('   ep.nonblock (the SERVER half) = ' + (ep ? ep.nonblock : '?'));

/* ---- 2. does recv(MSG_DONTWAIT) on an empty queue enter the wait? ----- */
/* A conforming non-blocking read answers -EAGAIN without ever waiting, so a
 * spy that counts _pairWaitReady() calls is the discriminator. */
const realWait = rt._pairWaitReady;
let waits = 0;
rt._pairWaitReady = function (proc, ready, kind) {
	waits += 1;
	return 'timeout';		/* what the real budget expiry returns */
};
bytes().fill(0, L.DATA, L.DATA + 64);
let t0 = Date.now();
const rEmpty = call(45, fd, L.DATA, 64, MSG_DONTWAIT, 0, 0);
const msEmpty = Date.now() - t0;
say('\n-- 2. recv(fd, buf, 64, MSG_DONTWAIT) on an EMPTY queue');
say('   returned ' + rEmpty + ' after ' + msEmpty + ' ms; _pairWaitReady() calls = '
	+ waits);
verdict('a MSG_DONTWAIT recv on an empty Wayland pair never blocks',
	waits === 0 && rEmpty === EAGAIN,
	'waits=' + waits + ' ret=' + rEmpty
	+ ' — the flag reached pairRead()? ' + (waits === 0 ? 'yes' : 'NO'));
rt._pairWaitReady = realWait;

/* ---- 3. the same call, real wait, data that only exists later --------- */
/* The idle hook is the page's GUI pump.  If a "non-blocking" recv blocks until
 * the hook writes, then the client's pump_once() is a blocking read and its
 * documented "no data is EAGAIN, not a stall" contract is false. */
let ticks = 0;
rt.idleHook = () => {
	ticks += 1;
	if (ticks === 2) ep.write(new TextEncoder().encode('late'));
};
t0 = Date.now();
const rLate = call(45, fd, L.DATA, 64, MSG_DONTWAIT, 0, 0);
const msLate = Date.now() - t0;
const latePayload = rLate > 0 ? get(L.DATA, rLate) : '';
say('\n-- 3. recv(fd, buf, 64, MSG_DONTWAIT) again, queue empty, but the idle');
say('   hook (= the page\'s GUI pump) writes 4 bytes on its 2nd tick');
say('   returned ' + rLate + ' (' + JSON.stringify(latePayload) + ') after ' + msLate
	+ ' ms, idle ticks = ' + ticks);
verdict('a MSG_DONTWAIT recv cannot return bytes that arrive after the call',
	rLate === EAGAIN && ticks === 0,
	'ret=' + rLate + ' ticks=' + ticks
	+ (rLate > 0 ? ' — the recv waited and took the late data' : ''));
rt.idleHook = null;

/* What that costs the client: the real wait's budget. */
say('   the real budget of that wait is PAIR_BLOCK_MS (adapter.mjs:68) = 120000 ms,');
say('   so each empty pump_once() can park 120 s before it answers EAGAIN.');

/* ---- 4. poll(POLLIN) on the pair -------------------------------------- */
/* wait_batch(120) is the client's only *other* way to wait.  It must report
 * readiness honestly or the alternation in wl_input_demo.c:536-540 is noise. */
const putPfd = (fdN, ev) => {
	bytes().fill(0, L.PFD, L.PFD + 8);
	view().setInt32(L.PFD, fdN, true);
	view().setInt16(L.PFD + 4, ev, true);
	view().setInt16(L.PFD + 6, 0, true);
};
say('\n-- 4. poll(&{fd, POLLIN}, 1, timeout) on the pair end');
putPfd(fd, POLLIN);
t0 = Date.now();
const p0 = call(7, L.PFD, 1, 0);
const ms0 = Date.now() - t0;
const rev0 = view().getInt16(L.PFD + 6, true);
say('   empty queue, timeout 0   -> ' + p0 + ' (revents=' + rev0 + ') in ' + ms0 + ' ms');
/* A 0 ms probe never waits; the *blocking* probe must not outlive its own
 * timeout.  Spy the budget the pair-only branch hands the scheduler. */
const realSched = rt._schedWaitReady;
let schedBudget = 'not called';
rt._schedWaitReady = function (proc, ready, kind, maxWaitMs) {
	schedBudget = maxWaitMs;
	return 'timeout';
};
putPfd(fd, POLLIN);
const pSpy = call(7, L.PFD, 1, 120);
say('   empty queue, timeout 120 -> ' + pSpy + ', budget handed to'
	+ ' _schedWaitReady = ' + schedBudget + ' (adapter.mjs:8906-8909 passes none,');
say('   so the scheduler uses PAIR_BLOCK_MS = 120000 ms, not the caller\'s 120 ms)');
rt._schedWaitReady = realSched;
verdict('poll(fd, 1, 120) waits 120 ms, not PAIR_BLOCK_MS',
	schedBudget === 120,
	'budget=' + schedBudget + ' -> ' + (schedBudget === undefined
		? 'PAIR_BLOCK_MS (120 s)' : schedBudget + ' ms'));
if (process.argv.includes('--slow')) {
	/* The measurement that matches the browser run's "canvas null after
	 * 120027 ms": the guest asked for 120 ms and the Worker parks 120 s. */
	putPfd(fd, POLLIN);
	t0 = Date.now();
	const p120 = call(7, L.PFD, 1, 120);
	const ms120 = Date.now() - t0;
	say('   empty queue, timeout 120 -> ' + p120 + ' after ' + ms120
		+ ' ms of real wall clock (--slow)');
	verdict('poll(fd, 1, 120) returns in about 120 ms', ms120 < 2000,
		ms120 + ' ms');
} else {
	say('   (the real 120 s measurement is behind --slow)');
}
ep.write(new TextEncoder().encode('xy'));
putPfd(fd, POLLIN);
const pReady = call(7, L.PFD, 1, 0);
const revReady = view().getInt16(L.PFD + 6, true);
say('   one byte queued          -> ' + pReady + ' (revents=' + revReady + ')');
verdict('poll(POLLIN) reports the pair honestly', p0 === 0 && pReady === 1
	&& (revReady & POLLIN) !== 0, 'empty=' + p0 + ' ready=' + pReady
	+ ' revents=' + revReady);

/* ---- 5. the normal path: bytes already queued ------------------------ */
t0 = Date.now();
const rQueued = call(45, fd, L.DATA, 64, MSG_DONTWAIT, 0, 0);
say('\n-- 5. recv(fd, buf, 64, MSG_DONTWAIT) with 2 bytes already queued');
say('   returned ' + rQueued + ' (' + JSON.stringify(rQueued > 0 ? get(L.DATA, rQueued) : '')
	+ ') in ' + (Date.now() - t0) + ' ms');
verdict('queued bytes are delivered', rQueued === 2, 'ret=' + rQueued);

/* ---- 6. blocking recv on an empty queue: the wait is entered --------- */
/* wl_demo (tests/linux/wl_demo.c:129) reads with plain recv() and works, so the
 * blocking branch is the one that has always been exercised. */
let waits2 = 0;
rt._pairWaitReady = function () { waits2 += 1; return 'timeout'; };
call(45, fd, L.DATA, 64, 0, 0, 0);
say('\n-- 6. recv(fd, buf, 64, 0) on an empty queue (the blocking form wl_demo uses)');
say('   _pairWaitReady() calls = ' + waits2);
verdict('the blocking form does wait (control for case 2)', waits2 === 1,
	'waits=' + waits2);
rt._pairWaitReady = realWait;

console.log('\n=== summary ===');
console.log('1. recv/recvfrom drops the caller\'s MSG_DONTWAIT on a Wayland pair end');
console.log('   (adapter.mjs:7368-7374 -> pairRead 5809-5828; the end is installed');
console.log('   nonblock=false at 7802), so wl_input_demo.c\'s pump_once() is a');
console.log('   BLOCKING read with a 120 s budget.  Its WAIT_BUDGET (60000 rounds,');
console.log('   one round per empty read) can never expire: the client hangs instead');
console.log('   of exiting 10.');
console.log('2. poll() on a pair end ignores the caller\'s timeout in the pair-only');
console.log('   branch (adapter.mjs:8905-8910 calls _schedWaitReady without');
console.log('   maxWaitMs) and spends PAIR_BLOCK_MS = 120 s; inside that loop');
console.log('   _idleOnce() -- the only path to the page\'s GUI pump -- is skipped');
console.log('   whenever another guest is runnable (_stepRunnablePeers, 4387-4404),');
console.log('   so wait_batch(120) freezes the GUI for 120 s at a time when two');
console.log('   clients run.  That is the "canvas null after 120027 ms" of the');
console.log('   failing legD run.');
console.log('3. poll() readiness itself is honest, and queued bytes are delivered:');
console.log('   the wire path is fine.  The stall is in the wait plumbing.');
