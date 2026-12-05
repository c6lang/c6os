#!/usr/bin/env node
/*
 * check-idle-node.mjs — Node acceptance for "the terminal works without the
 * page's timers" (the idle freeze).
 *
 * THE BUG THIS PINS
 *   The only consumer of the tty OUT ring was the page's `setInterval(drain, 8)`
 *   and the only thing that told the page there was output was that same timer.
 *   Chromium throttles a hidden tab's timers to 1/s and then to 1/min, and
 *   freezes them entirely once the tab is frozen; a page left alone for a while
 *   (another window in front, a locked screen, a backgrounded tab) therefore
 *   stopped draining.  Measured on the unpatched page: echo round-trip 0.2 s
 *   visible -> 4.8 s hidden -> no answer at all after a few minutes, with the
 *   guest's prompt text sitting in the OUT ring and typed bytes piling up in the
 *   IN ring.  Nothing errored; the shell simply looked dead.
 *
 * THE CONTRACT ASSERTED HERE (all through the deployed tty code, no browser)
 *   1. A write into the OUT ring posts exactly one `onOutput` wakeup, and the
 *      page-side handshake (clear OUT_NOTIFY, then read OUT_HEAD/OUT_TAIL)
 *      re-arms it: no lost wakeup, no message per write, no polling needed.
 *   2. The handshake is race-free in both orders: a write that lands between
 *      "clear the flag" and "read the indices" is still delivered (and posts
 *      again), and the page reads every byte exactly once, in order, across the
 *      ring wrap.
 *   3. A burst of many writes while the page does not drain (a hidden tab) is
 *      coalesced into one pending wakeup; one drain collects all of it.
 *   4. SabTty.read()/pollWait() bump WORKER_BEAT, so the page can tell "the
 *      guest is busy" from "nothing is reading this tty"; input queued with no
 *      reader leaves the beat frozen, which is exactly the page's stall signal.
 *   5. Idle wakeups are the guest's own poll timeout: pollWait(fd=0, 100ms) does
 *      not clamp to 50 ms any more, so a 100 ms poll wakeup is one Atomics.wait,
 *      not two (the idle cost measured on the real page: 20 -> ~4 wakeups/s).
 *
 * Usage:
 *   node web/x64-alpine/tests/check-idle-node.mjs
 *
 * Success ends with: PASS: x64-alpine idle tty pump (N checks).
 */
import { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX as I } from '../web/tty-layout.mjs';
import { SabTty } from '../web/tty-host.mjs';

let checks = 0;
const failures = [];
function ok(cond, label) {
	checks += 1;
	if (!cond) failures.push(label);
	console.log((cond ? '  ok   ' : '  FAIL ') + label);
}
function eq(actual, expected, label) {
	ok(actual === expected, label + ' (got ' + actual + ', want ' + expected + ')');
}
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/* The page side of the contract, byte for byte what page.js drain() does:
 * clear OUT_NOTIFY *before* reading the indices, then take the bytes and
 * advance OUT_TAIL.  Kept as an explicit copy so a change to page.js that
 * breaks the order also breaks this test (the test must not import the thing
 * it is checking). */
function pageDrain(state) {
	const { ctrl, outRing } = state;
	Atomics.store(ctrl, I.OUT_NOTIFY, 0);
	const head = Atomics.load(ctrl, I.OUT_HEAD);
	const tail = Atomics.load(ctrl, I.OUT_TAIL);
	if (head === tail) return new Uint8Array(0);
	const len = Math.min(head - tail, TTY_LAYOUT.outputCap);
	const start = tail & TTY_LAYOUT.outputMask;
	const first = Math.min(len, TTY_LAYOUT.outputCap - start);
	const out = new Uint8Array(len);
	out.set(outRing.subarray(start, start + first), 0);
	if (len > first) out.set(outRing.subarray(0, len - first), first);
	Atomics.store(ctrl, I.OUT_TAIL, tail + len);
	Atomics.notify(ctrl, I.OUT_TAIL);
	return out;
}

function newTty() {
	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const state = { sab, ctrl: views.ctrl, outRing: views.output, notify: 0 };
	const tty = new SabTty(sab, { waitMaxMs: 250 });
	tty.onOutput = () => { state.notify += 1; };
	return { tty, state };
}

/* ---- 1. one wakeup per undrained burst, re-armed by the drain ------------- */
{
	const { tty, state } = newTty();
	eq(state.notify, 0, 'fresh tty posts no wakeup');
	tty.write(new TextEncoder().encode('hello\n'));
	eq(state.notify, 1, 'a write into an undrained ring posts exactly one wakeup');
	tty.write(new TextEncoder().encode('again\n'));
	eq(state.notify, 1, 'a second write while the page has not drained posts nothing (one in flight)');

	const got = new TextDecoder().decode(pageDrain(state));
	eq(got, 'hello\nagain\n', 'the drain collects both writes in order');
	eq(Atomics.load(state.ctrl, I.OUT_NOTIFY), 0, 'the drain cleared the in-flight flag');

	tty.write(new TextEncoder().encode('third\n'));
	eq(state.notify, 2, 'the next write after a drain posts again (no lost wakeup)');
	eq(new TextDecoder().decode(pageDrain(state)), 'third\n', 'and its bytes are there');
}

/* ---- 2. write racing the drain: no lost byte, no lost wakeup -------------- */
{
	const { tty, state } = newTty();
	const expected = [];
	for (let round = 0; round < 64; round += 1) {
		const payload = new TextEncoder().encode('r' + round + ';');
		expected.push(new TextDecoder().decode(payload));
		/* The page clears the flag first ... */
		Atomics.store(state.ctrl, I.OUT_NOTIFY, 0);
		/* ... the Worker writes *after* that clear but before the page reads
		 * OUT_HEAD (the real race window) ... */
		tty.write(payload);
		/* ... so the write must have re-posted, otherwise this round would sit
		 * in the ring until the next drain. */
		if (Atomics.load(state.ctrl, I.OUT_NOTIFY) !== 1) {
			ok(false, 'write after clear re-posts (round ' + round + ')');
		}
		const got = new TextDecoder().decode(pageDrain(state));
		if (got !== expected[expected.length - 1]) {
			ok(false, 'racing write is delivered intact (round ' + round + '): ' + JSON.stringify(got));
		}
	}
	ok(true, '64 clear/write/read races: every byte delivered, every write re-posted');
	ok(state.notify >= 64, 'each racing write incremented the wakeup counter (' + state.notify + ')');
}

/* ---- 3. burst coalescing (a hidden tab that stops draining) --------------- */
{
	const { tty, state } = newTty();
	const chunk = new Uint8Array(64);
	for (let i = 0; i < 1000; i += 1) {
		chunk.fill(65 + (i % 26));
		chunk[63] = 10;
		tty.write(chunk);
	}
	eq(state.notify, 1, '1000 writes with no drain produce exactly one wakeup');
	eq(Atomics.load(state.ctrl, I.OUT_HEAD) - Atomics.load(state.ctrl, I.OUT_TAIL), 64000,
		'all 64 KiB are queued for the page');
	/* One drain takes what fits in the ring; remaining bytes (if any) must be
	 * picked up by the next drain, and a write afterwards must re-post. */
	let total = 0;
	for (let guard = 0; guard < 8; guard += 1) {
		const got = pageDrain(state);
		if (!got.length) break;
		total += got.length;
	}
	eq(total, 64000, 'one drain loop collects the whole burst');
	tty.write(new TextEncoder().encode('after\n'));
	eq(state.notify, 2, 'the ring still posts after a burst drain');
	eq(new TextDecoder().decode(pageDrain(state)), 'after\n', 'and the post-burst write is intact');
}

/* ---- 4. wrap-around: the ring index arithmetic still holds --------------- */
{
	const { tty, state } = newTty();
	/* Push more than OUTPUT_CAP through in page-sized drain steps so the write
	 * and read cursors both wrap several times. */
	const payload = new Uint8Array(4096);
	for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
	let seen = 0;
	let bad = 0;
	for (let round = 0; round < 300; round += 1) {
		tty.write(payload);
		const got = pageDrain(state);
		seen += got.length;
		for (let i = 0; i < got.length; i += 1) {
			if (got[i] !== payload[(seen - got.length + i) % payload.length]) bad += 1;
		}
	}
	eq(bad, 0, '1.2 MB through the ring wraps correctly (' + seen + ' bytes)');
	eq(Atomics.load(state.ctrl, I.OUT_HEAD) - Atomics.load(state.ctrl, I.OUT_TAIL), 0,
		'the ring is empty after the wraps');
}

/* ---- 5. WORKER_BEAT: the page's honest liveness signal -------------------- */
{
	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const tty = new SabTty(sab, { waitMaxMs: 20 });
	const ctrl = views.ctrl;
	const beat0 = Atomics.load(ctrl, I.WORKER_BEAT);
	eq(beat0, 0, 'the beat starts at 0');

	/* A reader with nothing to deliver wakes up and beats: this is the idle
	 * shell, which must look alive even though it produces no output. */
	const mem = new Uint8Array(64);
	const reader = (async () => {
		for (let i = 0; i < 3; i += 1) tty.pollWait(0, 20);
		return true;
	})();
	await reader;
	const beatIdle = Atomics.load(ctrl, I.WORKER_BEAT);
	ok(beatIdle >= 3, 'idle read/poll wakes bump the beat (' + beatIdle + ')');

	/* The stall signal: input queued, nobody reading, beat frozen.  This is
	 * exactly the predicate checkLiveness() uses in page.js. */
	const typed = new TextEncoder().encode('typed but unread\n');
	views.input.set(typed, Atomics.load(ctrl, I.IN_HEAD) & TTY_LAYOUT.inputMask);
	Atomics.store(ctrl, I.IN_HEAD, Atomics.load(ctrl, I.IN_HEAD) + typed.length);
	await sleep(150);
	const beatStalled = Atomics.load(ctrl, I.WORKER_BEAT);
	const queued = Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL);
	eq(beatStalled, beatIdle, 'no reader -> the beat does not move');
	ok(queued > 0, 'the unread input is visible to the page (' + queued + ' B)');
	ok(queued > 0 && beatStalled === beatIdle,
		'the page stall predicate (input queued && beat frozen) holds while nothing reads');

	/* Once a reader exists it consumes the bytes and beats again: the watchdog
	 * must clear itself.  ptr=16 on purpose: SabTty.read() treats ptr 0 as "no
	 * buffer" (`!ptr`), and the real adapter never passes 0. */
	const n = tty.read(mem, 16, mem.length - 16);
	ok(n > 0, 'the queued input is delivered after the reader starts (' + n + ' B)');
	eq(new TextDecoder().decode(mem.subarray(16, 16 + n)), 'typed but unread\n',
		'the delivered bytes are the typed line');
	ok(Atomics.load(ctrl, I.WORKER_BEAT) > beatStalled, 'the beat moves again after a real read');
	eq(Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL), 0, 'nothing is left queued');
}

/* ---- 6. idle wakeup budget ---------------------------------------------- */
{
	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const tty = new SabTty(sab, { waitMaxMs: 250 });
	const ctrl = views.ctrl;
	const before = Atomics.load(ctrl, I.WAIT_CALLS);
	/* The guest's own poll timeout is 100 ms (busybox ash); one poll must cost
	 * one Atomics.wait, not two.  10 polls = 1 s of real time. */
	for (let i = 0; i < 10; i += 1) tty.pollWait(0, 100);
	const waits = Atomics.load(ctrl, I.WAIT_CALLS) - before;
	ok(waits <= 11, 'ten 100 ms idle polls cost at most 11 Atomics.wait calls (' + waits + ')');
	ok(waits >= 10, 'and each poll really slept (' + waits + ')');
}

/* ---- report ------------------------------------------------------------- */
const failed = failures.length;
console.log('');
for (const f of failures) console.log('  ! ' + f);
if (failed === 0) {
	console.log('PASS: x64-alpine idle tty pump (' + checks + ' checks).');
	process.exit(0);
}
console.log('FAIL: ' + failed + '/' + checks + ' idle tty pump checks failed.');
process.exit(1);