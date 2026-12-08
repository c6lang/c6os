#!/usr/bin/env node
/*
 * check-fork-replay-nest-node.mjs — a direct-module fork is refused with an
 * errno instead of taking the host down.
 *
 * `_directFork` runs the child's replay *inside* the parent's fork syscall, so
 * a chain of nested forks costs one host stack frame per generation where real
 * fork(2) costs none.  Two things were measured on the shipped guest
 * (`run-guest.mjs --argv uya-agent,--selftest`, `UYA_SELFTEST_ASYNC_ONLY=1`):
 *
 *   1. the chain reached 94 generations, V8 threw `RangeError: Maximum call
 *      stack size exceeded` at step depth 91, and from that moment on EVERY
 *      kernel export trapped `memory access out of bounds` — the single shared
 *      c6os instance's stack was gone.  That is the reported symptom: the
 *      stack said `kernel trapped in close`, 339–407 trap records, no exit
 *      status;
 *   2. the chain had no natural end, because each generation was a replay
 *      child that diverged from its recorded history (`diverged at 281/284`)
 *      and then forked again, so one more generation appeared per fork.
 *
 * This suite pins the two answers the adapter now gives — `directForkRefusal`,
 * the pure predicate `_directFork` calls before it creates a process:
 *
 *   1. a process whose replay diverged has an unfaithful syscall history, so a
 *      child cannot be rebuilt from it: -ENOSYS, never a faked pid;
 *   2. a fork nested past `DIRECT_FORK_STEP_MAX` is -EAGAIN, the errno real
 *      fork(2) returns when it cannot get the resources; the bound is pinned
 *      to stay well under the measured 91-generation crash depth;
 *   3. both errnos are negative (the import's contract is -errno), and
 *      `replay-lost` wins over `nesting` because it is the permanent reason.
 *
 * It also pins the replay-fidelity fix that removed the regress' driver: the
 * socket calls that mutate host state (`bind`/`listen`/`getsockname`/
 * `getpeername`/`set|getsockopt`) are answered from the record like
 * `socket`/`accept` already were.  Re-executing `bind(2)` in a child asked the
 * host's port allocator for a second binding of the port the clone already
 * held and answered -EINVAL, which is what the child branched on.
 *
 * Last stdout line on success: "PASS: direct fork refusal and replay".
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');                    // web/x64-alpine

let checks = 0;
const failures = [];
function check(label, ok, detail) {
	checks += 1;
	if (ok) {
		console.log('ok   - ' + label + (detail ? '  (' + detail + ')' : ''));
		return true;
	}
	failures.push(label + (detail ? ': ' + detail : ''));
	console.log('FAIL - ' + label + (detail ? ': ' + detail : ''));
	return false;
}

const ADAPTER = path.join(PAGE, 'web', 'adapter.mjs');
const adapter = await import(pathToFileURL(ADAPTER).href);
const {
	directForkRefusal, DIRECT_FORK_STEP_MAX, DIRECT_REPLAY_ANSWERED,
} = adapter;

const ENOSYS = -38;
const EAGAIN = -11;

/* ---- 1. a healthy process may fork ------------------------------------- */
check('a fresh process may fork at depth 0', directForkRefusal({}, 0) === null);
check('a fresh process may fork at the last allowed depth',
	directForkRefusal({}, DIRECT_FORK_STEP_MAX - 1) === null);

/* ---- 2. an unfaithful history cannot build a child --------------------- */
const lost = directForkRefusal({ replayLost: 281 }, 0);
check('a diverged replay refuses the fork', lost !== null);
check('the refusal is -ENOSYS, not a fabricated pid',
	lost !== null && lost.errno === ENOSYS, lost ? 'errno=' + lost.errno : 'null');
check('the refusal says why', lost !== null && lost.why === 'replay-lost');
check('the reported index travels with the process, not the refusal',
	directForkRefusal({ replayLost: 0 }, 0) !== null,
	'a divergence at index 0 is still a divergence');
check('an index is a number, not a truthiness test',
	directForkRefusal({ replayLost: undefined }, 0) === null);

/* ---- 3. the nesting bound --------------------------------------------- */
const deep = directForkRefusal({}, DIRECT_FORK_STEP_MAX);
check('a fork at the bound is refused', deep !== null);
check('the nesting refusal is -EAGAIN, not a crash',
	deep !== null && deep.errno === EAGAIN, deep ? 'errno=' + deep.errno : 'null');
check('the nesting refusal says why', deep !== null && deep.why === 'nesting');
check('one step past the bound is still refused',
	directForkRefusal({}, DIRECT_FORK_STEP_MAX + 1) !== null);
check('the bound is a positive integer others can rely on',
	Number.isInteger(DIRECT_FORK_STEP_MAX) && DIRECT_FORK_STEP_MAX > 0,
	'MAX=' + DIRECT_FORK_STEP_MAX);
check('the bound leaves room for real fork chains',
	DIRECT_FORK_STEP_MAX >= 16, 'MAX=' + DIRECT_FORK_STEP_MAX);
/* The measurement is the whole point of the number: ~10 KB of host stack per
 * generation against Node's ~1 MB blew up at generation 91. */
check('the bound is well under the measured 91-generation crash depth',
	DIRECT_FORK_STEP_MAX <= 64, 'MAX=' + DIRECT_FORK_STEP_MAX);

/* ---- 4. the reasons are ordered, and their errnos are negative -------- */
const both = directForkRefusal({ replayLost: 12 }, DIRECT_FORK_STEP_MAX);
check('replay-lost wins over nesting (it is the permanent reason)',
	both !== null && both.why === 'replay-lost');
check('a refused fork never answers a positive number',
	[ENOSYS, EAGAIN].every((e) => e < 0) &&
	directForkRefusal({ replayLost: 1 }, 0).errno < 0 &&
	directForkRefusal({}, DIRECT_FORK_STEP_MAX).errno < 0);

/* ---- 5. the replay answers the calls that mutate host state ----------- */
/* descriptor allocation and data consumption, answered because the child's
 * row is the parent's clone (the comment above DIRECT_REPLAY_ANSWERED). */
const CLONED = [0, 1, 2, 17, 22, 32, 33, 41, 43, 53, 78, 85, 213, 254, 257,
	288, 292, 293];
for (const nr of CLONED) {
	check('nr ' + nr + ' is answered from the record',
		DIRECT_REPLAY_ANSWERED.has(nr));
}
/* The socket calls whose *second* execution is not the parent's: the clone
 * already holds the binding, so bind(2) again is the -EINVAL that made a
 * replaying child close the descriptor and diverge. */
for (const nr of [49, 50, 51, 52, 54, 55]) {
	check('socket nr ' + nr + ' is answered from the record',
		DIRECT_REPLAY_ANSWERED.has(nr));
}
/* A fork is answered too: an earlier fork must never create a second child. */
for (const nr of [56, 57, 58]) {
	check('fork family nr ' + nr + ' is answered from the record',
		DIRECT_REPLAY_ANSWERED.has(nr));
}

console.log('');
if (failures.length) {
	console.log('FAIL: ' + failures.length + ' of ' + checks + ' check(s):');
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}
console.log('PASS: direct fork refusal and replay');