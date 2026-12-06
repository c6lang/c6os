#!/usr/bin/env node
/*
 * check-load-interrupt-node.mjs — `^C` on the LOADING screen must not restart
 * the boot (report 2026-12-07: "ctrl+c 就重启了").
 *
 * THE BUG THIS PINS
 *   page.js escalates a still-queued `^C` to a guest restart when the Worker
 *   heartbeat has not moved for INTERRUPT_GRACE_MS — the only way to honour a
 *   keystroke aimed at a guest that spins without ever making a syscall (so no
 *   host code runs and the byte is never read).  That rule was applied to the
 *   loading screen too.  There the frozen beat is not a wedge: the Worker is
 *   fetching, inflating or instantiating, its message loop is legitimately
 *   busy, the guest is not at a prompt, and the byte cannot have been read by
 *   anyone.  So a `^C` pressed while the download/decompress progress list was
 *   on screen restarted the whole boot and threw away exactly the work the
 *   user was watching.
 *
 * WHAT CHANGED
 *   The decision is one pure function, `decideInterrupt()` in
 *   web/load-progress.mjs (the only page module that imports without a DOM —
 *   the same pattern check-tty-fit.mjs uses for tty-layout.mjs).  While
 *   loading it returns `swallow`: the IN ring is cleared (so the byte cannot
 *   become a surprise SIGINT once the shell starts reading), one notice says
 *   so, and no restart happens.  After the prompt the old rule is untouched.
 *
 * ASSERTED
 *   a) loading + queued `^C` + frozen beat  => action 'swallow', clear the
 *      ring, one notice, and never a restart — including the exact shape the
 *      old code restarted (guest running, beat frozen far beyond the grace);
 *      a second press in the same boot says nothing new;
 *   b) post-prompt + queued `^C` + beat frozen beyond the grace => 'restart'
 *      (regression guard for the wedge/^C escalation);
 *   c) post-prompt + moving beat (waited < grace) => 'none' (the byte is about
 *      to be read; no notice, no restart);
 *   d) no queued `^C` while loading => 'none' (nothing was pressed, nothing is
 *      said — the loader is not noisy about its own work);
 *   e) scope guard: `clearInput` is only ever requested on the loading path.
 *
 * PRE-FIX EVIDENCE
 *   `C6OS_LOAD_INTERRUPT_LEGACY=1 node web/x64-alpine/tests/check-load-interrupt-node.mjs`
 *   swaps in `legacyDecide()`, the old page.js rule transcribed verbatim; case
 *   (a) then fails with the restart it caused, which is what makes this test a
 *   real guard rather than a restatement of the new code.
 *
 * Usage: node web/x64-alpine/tests/check-load-interrupt-node.mjs
 * Success ends with: PASS: x64-alpine loading-screen ^C (N checks).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	INTERRUPT_ACTION,
	INTERRUPT_NOTICE,
	LOAD_INTERRUPT_NOTICE,
	decideInterrupt,
} from '../web/load-progress.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY = process.env.C6OS_LOAD_INTERRUPT_LEGACY === '1';

/* page.js INTERRUPT_GRACE_MS: the real value, so case (b) is not tuned to a
 * number that only exists in this test. */
const GRACE_MS = 1000;

let checks = 0;
const failures = [];
function ok(cond, what, detail) {
	checks += 1;
	if (cond) {
		console.log('  ok ' + checks + ' - ' + what);
		return true;
	}
	failures.push(what + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
	console.log('  FAIL ' + checks + ' - ' + what + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
	return false;
}

/* The pre-fix rule, transcribed from page.js checkLiveness() at 5e1bcac:
 *
 *   if (interruptQueuedNow && guestRunning &&
 *       now - Math.max(lastBeatAt, interruptSeenAt) >= INTERRUPT_GRACE_MS) {
 *       if (escalateInterrupt(queued, quietMs)) return;
 *   }
 *
 * Nothing in it knows about the loading phase, which is the whole bug. */
function legacyDecide(probe = {}) {
	const { interruptQueued, guestRunning, waitedMs, graceMs } = probe || {};
	if (!interruptQueued) return { action: INTERRUPT_ACTION.NONE, reason: 'no-interrupt', clearInput: false, notice: null };
	if (guestRunning && Number(waitedMs) >= Number(graceMs)) {
		return { action: INTERRUPT_ACTION.RESTART, reason: 'interrupt-undeliverable', clearInput: false, notice: 'interrupt-restart' };
	}
	return { action: INTERRUPT_ACTION.NONE, reason: 'grace-not-elapsed', clearInput: false, notice: null };
}

const decide = LEGACY ? legacyDecide : decideInterrupt;

/* One simulation of checkLiveness()'s interrupt branch: the decision plus what
 * the page does with it, so the test asserts the user-visible outcome (a
 * restart, or a dropped byte and a notice) rather than only a string. */
function run(probe) {
	const decision = decide({ graceMs: GRACE_MS, noticed: false, ...probe });
	const outcome = {
		restarted: decision.action === INTERRUPT_ACTION.RESTART,
		clearedInput: decision.action === INTERRUPT_ACTION.SWALLOW && decision.clearInput === true,
		notices: decision.notice ? [decision.notice] : [],
		action: decision.action,
		reason: decision.reason,
	};
	return { decision, outcome };
}

console.log('check-load-interrupt: ' + (LEGACY ? 'PRE-FIX rule (legacy)' : 'page decision (decideInterrupt)'));

/* ---- (a) the report: loading screen, `^C` queued, beat frozen ----------- */
/* The worst shape of it — the guest has started running (GUEST_STATE 1) but
 * no prompt byte has been produced yet, so `bootDone` is false and the beat
 * has been frozen for four seconds while the worker inflates/instantiates.
 * This is exactly the input the old code escalated to a restart. */
{
	console.log('(a) loading + queued ^C + frozen beat');
	const { decision, outcome } = run({
		loading: true,
		ready: true,
		interruptQueued: true,
		queued: 1,
		guestRunning: true,
		waitedMs: 4000,          // 4x the grace, the beat has not moved at all
	});
	ok(outcome.restarted === false, 'no restart while loading', decision);
	ok(outcome.clearedInput === true, 'the queued byte is dropped (ring cleared)', decision);
	ok(outcome.notices.length === 1 && outcome.notices[0] === INTERRUPT_NOTICE.LOAD_DROPPED,
		'exactly one notice, the loading one', outcome.notices);
	ok(typeof LOAD_INTERRUPT_NOTICE === 'string' && LOAD_INTERRUPT_NOTICE.length > 0,
		'the notice text the overlay/terminal shows exists');

	/* The same keystroke pressed again in the same boot: nothing new to say. */
	const again = decide({ loading: true, ready: true, interruptQueued: true, queued: 1, guestRunning: true, waitedMs: 9000, graceMs: GRACE_MS, noticed: true });
	ok(again.action === INTERRUPT_ACTION.SWALLOW, 'a second press is still swallowed', again);
	ok(again.notice === null, 'a second press says nothing new (one notice per boot)', again);
	ok(again.clearInput === true, 'a second press still clears the ring', again);
}

/* ---- (b) post-prompt wedge: the escalation must still happen ----------- */
{
	console.log('(b) post-prompt + queued ^C + frozen beat beyond the grace');
	const { decision, outcome } = run({
		loading: false,
		ready: true,
		interruptQueued: true,
		queued: 1,
		guestRunning: true,
		waitedMs: GRACE_MS,      // exactly at the boundary: >= is the rule
	});
	ok(outcome.restarted === true, 'the wedge still restarts the guest', decision);
	ok(decision.reason === 'interrupt-undeliverable', 'reason is the wedge one', decision.reason);
	ok(outcome.clearedInput === false, 'the restart path does not clear the ring', decision);
}

/* ---- (c) post-prompt, beat moving -------------------------------------- */
{
	console.log('(c) post-prompt + queued ^C + moving beat');
	const { decision, outcome } = run({
		loading: false,
		ready: true,
		interruptQueued: true,
		queued: 1,
		guestRunning: true,
		waitedMs: 40,            // the beat moved 40 ms ago: a host poll is due
	});
	ok(outcome.restarted === false, 'a moving beat is never escalated', decision);
	ok(decision.action === INTERRUPT_ACTION.NONE, 'action is none', decision.action);
	ok(outcome.notices.length === 0, 'no notice for a byte that is about to be read', outcome.notices);
	ok(outcome.clearedInput === false, 'the byte is left for the guest', decision);
}

/* ---- (d) loading with nothing queued ----------------------------------- */
{
	console.log('(d) loading + nothing queued');
	const { decision, outcome } = run({ loading: true, ready: true, interruptQueued: false, queued: 0, guestRunning: false, waitedMs: 5000 });
	ok(decision.action === INTERRUPT_ACTION.NONE, 'silent: nothing was pressed', decision);
	ok(outcome.notices.length === 0, 'the loader does not narrate its own work', outcome.notices);
	ok(outcome.clearedInput === false, 'nothing to clear', decision);
}

/* ---- (e) scope guards -------------------------------------------------- */
{
	console.log('(e) scope guards');
	/* Not ready (no Worker yet): nothing to restart and nothing to clear. */
	const notReady = decide({ loading: true, ready: false, interruptQueued: true, queued: 3, guestRunning: false, waitedMs: 9000, graceMs: GRACE_MS, noticed: false });
	ok(notReady.action === INTERRUPT_ACTION.SWALLOW, 'a byte queued before the Worker starts is still swallowed', notReady);
	/* A guest that is not running in the SAB is never restarted by a byte. */
	const booting = decide({ loading: false, ready: true, interruptQueued: true, queued: 1, guestRunning: false, waitedMs: 9000, graceMs: GRACE_MS, noticed: false });
	ok(booting.action === INTERRUPT_ACTION.NONE, 'a booting/exited guest is not restarted', booting);
	/* Boundary: one millisecond short of the grace is not enough. */
	const early = decide({ loading: false, ready: true, interruptQueued: true, queued: 1, guestRunning: true, waitedMs: GRACE_MS - 1, graceMs: GRACE_MS, noticed: false });
	ok(early.action === INTERRUPT_ACTION.NONE, 'grace is a hard boundary (grace - 1 ms does not restart)', early);
	/* No probe at all must not throw and must not invent a restart. */
	const empty = decide();
	ok(empty.action === INTERRUPT_ACTION.NONE, 'an empty probe is a no-op', empty);
	/* The page's own gate (`reportLoadInterrupt`) is keyed off this constant. */
	ok(INTERRUPT_NOTICE.UNDELIVERABLE === 'interrupt-undeliverable',
		'the post-prompt recovery kind is unchanged (status.recovery.kind)', INTERRUPT_NOTICE.UNDELIVERABLE);
}

if (failures.length) {
	console.error('FAIL: x64-alpine loading-screen ^C (' + failures.length + ' of ' + checks + ' checks)');
	for (const line of failures) console.error('  - ' + line);
	console.error('  test file: ' + path.relative(process.cwd(), fileURLToPath(import.meta.url)) + ' (cwd ' + HERE + ')');
	process.exitCode = 1;
} else {
	console.log('PASS: x64-alpine loading-screen ^C (' + checks + ' checks)');
}
