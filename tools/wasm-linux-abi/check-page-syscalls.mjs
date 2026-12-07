#!/usr/bin/env node
/*
 * check-page-syscalls.mjs — the P0-2 gate: freeze what the real page workload
 * reaches, so coverage cannot silently shrink.
 *
 * `docs/wasm-linux-abi-coverage-design.md` §2.5 measured the shipped page stack
 * (adapter + ImageFs + tty-host + c6os.wasm + the 48-applet BusyBox guest) on
 * 50 real shell commands: 27 distinct x86-64 syscall numbers, 26/78 handled
 * numbers covered, 1 number served *above* `linux_syscall` (49:bind), and 52
 * handled numbers never touched. That measurement is the baseline here.
 *
 * The corpus itself is not copied into this file's probe machinery: the gate
 * calls `runPageCorpus()` from `coverage-matrix.mjs`, so there is exactly one
 * command list (`PAGE_CORPUS`) and one measurement path. What is frozen here:
 *
 *   1. the 50 commands (`BASELINE_COMMANDS`) — if `PAGE_CORPUS` changes, the
 *      snapshot is stale and this fails; re-baseline is a reviewed edit, not a
 *      silent re-freeze. Without this, deleting a command would quietly drop
 *      its syscall numbers from the baseline;
 *   2. the 27 reached numbers (`BASELINE_NUMBERS`, nr + adapter name) — losing
 *      one is a FAIL, because it means a real workload stopped exercising an
 *      ABI surface (an applet broke, a VFS path regressed, a syscall stopped
 *      being dispatched);
 *   3. the 52 handled-but-unreached numbers (`PENDING`) — an explicit,
 *      commented pending list. They are the P1 corpus work (guest applet face,
 *      C probe guests, quota/EINTR gates), so they are *not* failures; but a
 *      pending number that becomes reachable is reported as progress and the
 *      entry must be removed deliberately;
 *   4. any *new* number reached (not in the baseline) is reported as progress
 *      and does not fail — the gate only fails on shrinkage.
 *
 * Offline and deterministic by construction: it reads the committed page tree
 * (web/x64-alpine/{web,c6os/build/wasm-load,image,build}) and boots the same
 * runtime the page ships. No docker, no network, no browser, no kernel build.
 * Wall time is ~2 s for the 50 commands (§6.1).
 *
 * Usage:
 *   node tools/wasm-linux-abi/check-page-syscalls.mjs [--dist web/x64-alpine]
 *                                                     [--json] [--verbose]
 *
 * Env:
 *   C6OS_ABI_GATE_SELFTEST_EXTRA_NUMBER=nr
 *       Test-only hook: pretend the corpus also reached `nr`, so the
 *       "new number reported as progress" path can be demonstrated without
 *       editing this file. Never set it in CI.
 *
 * Last stdout line on success is exactly
 *   PASS: wasm-linux-abi page syscall baseline
 * with the baseline line before it
 *   page-baseline: commands=50 numbers=27 handled-covered=26/78 pending=52 new=0 lost=0
 * On failure every violation prints `FAIL …`, the exit code is 1 and the last
 * line is `FAIL: wasm-linux-abi page syscall baseline`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
	REPO,
	PAGE_CORPUS,
	buildInventory,
	loadX86Table,
	runPageCorpus,
} from './coverage-matrix.mjs';

const PASS_LINE = 'PASS: wasm-linux-abi page syscall baseline';
const FAIL_LINE = 'FAIL: wasm-linux-abi page syscall baseline';

/* ---------------------------------------------------------------------------
 * The frozen snapshot (design §2.5, measured 2026-12 at 1,980 ms / 50 cmds).
 * Re-baselining is a reviewed edit: change one of these and the gate's PASS
 * line moves, which is the point.
 * ------------------------------------------------------------------------ */

/** The 50 commands, verbatim from PAGE_CORPUS when the baseline was taken. */
const BASELINE_COMMANDS = [
	['sh', '-c', 'echo hi | cat'],
	['cat', '/etc/passwd'],
	['cat', '/proc/cpuinfo'],
	['cat', '/proc/meminfo'],
	['ls', '-la', '/'],
	['ls', '-l', '/etc'],
	['grep', '-c', 'root', '/etc/passwd'],
	['grep', '-q', 'sshd', '/etc/services'],
	['sed', '-n', '1p', '/etc/passwd'],
	['awk', '-F:', '{print $1}', '/etc/passwd'],
	['cut', '-d:', '-f1,3', '/etc/passwd'],
	['sort', '/etc/passwd'],
	['uniq', '-c', '/etc/passwd'],
	['sh', '-c', 'echo abc | tr a-z A-Z'],
	['head', '-n', '2', '/etc/group'],
	['tail', '-n', '1', '/etc/hosts'],
	['wc', '-l', '/etc/services'],
	['stat', '/etc/passwd'],
	['readlink', '/proc/self/exe'],
	['readlink', '-f', '/bin/sh'],
	['uname', '-a'],
	['id'],
	['date'],
	['df', '-h'],
	['free'],
	['ps'],
	['mount'],
	['sh', '-c', 'mkdir /tmp/x && cd /tmp/x && echo abc > f && cat f && ls -l && rm -rf /tmp/x'],
	['sh', '-c', 'cp /etc/passwd /tmp/p && cmp /etc/passwd /tmp/p && mv /tmp/p /tmp/q && rm /tmp/q'],
	['sh', '-c', 'ln -s /etc/passwd /tmp/l && readlink /tmp/l && rm /tmp/l'],
	['sh', '-c', 'touch /tmp/t; chmod 640 /tmp/t; ls -l /tmp/t; rm /tmp/t'],
	['sh', '-c', 'for f in /etc/hostname /etc/shells /etc/securetty; do [ -f "$f" ] && wc -l "$f"; done'],
	['sh', '-c', 'find /etc -name "pass*"'],
	['sh', '-c', 'printf "b\na\nc\n" | sort -r | head -n 2'],
	['sh', '-c', 'seq 1 5 | while read n; do echo "n=$n"; done'],
	['sh', '-c', 'echo $((1+2)) > /tmp/arith; cat /tmp/arith; rm /tmp/arith'],
	['sh', '-c', 'du -s /etc'],
	['sh', '-c', 'sleep 0.02'],
	['gzip', '-c', '/etc/hosts'],
	['tar', '-cf', '/dev/null', '/etc/hosts'],
	['pwd'],
	['env'],
	['which', 'sh'],
	['dmesg'],
	['uptime'],
	['kill', '-l'],
	['ifconfig'],
	['nslookup', 'localhost'],
	['nc', '-z', '127.0.0.1', '1'],
	['top', '-b', '-n', '1'],
];

/** The 27 numbers the corpus reached (nr, adapter name), sorted by number. */
const BASELINE_NUMBERS = [
	[0, 'read'],
	[1, 'write'],
	[2, 'open'],
	[3, 'close'],
	[4, 'stat'],
	[5, 'fstat'],
	[7, 'poll'],
	[8, 'lseek'],
	[13, 'rt_sigaction'],
	[14, 'rt_sigprocmask'],
	[21, 'access'],
	[32, 'dup'],
	[33, 'dup2'],
	[35, 'nanosleep'],
	[41, 'socket'],
	[49, 'bind'], // served by the page adapter above linux_syscall (§1.5)
	[63, 'uname'],
	[72, 'fcntl'],
	[79, 'getcwd'],
	[80, 'chdir'],
	[83, 'mkdir'],
	[87, 'unlink'],
	[217, 'getdents64'],
	[228, 'clock_gettime'],
	[231, 'exit_group'],
	[262, 'newfstatat'],
	[293, 'pipe2'],
];

/**
 * The 52 handled numbers the corpus never touches today — the explicit P1
 * backlog (§2.5), grouped by the reason they are unreachable so nobody reads
 * this as "the ABI is broken":
 *
 *   guest has no applet for it (P1-4, channel B):
 *     82:rename 88:symlink 90:chmod 91:fchmod 263:unlinkat 264:renameat
 *     266:symlinkat 267:readlinkat 268:fchmodat 316:renameat2
 *     102:getuid 104:getgid 107:geteuid 108:getegid 110:getppid 111:getpgrp
 *     115:getgroups 118:getresuid 120:getresgid
 *   needs a real TTY/pty (exists: check-winsize / check-pty):
 *     16:ioctl 230:clock_nanosleep (and poll's tty branch)
 *   static-musl BusyBox startup never touches it (needs a C probe guest, P1-1):
 *     218:set_tid_address 273:set_robust_list 334:rseq 302:prlimit64
 *   needs the live net relay (check-socket-echo, §2.4):
 *     42:connect 44:sendto 45:recvfrom 54:setsockopt 55:getsockopt
 *   bypass numbers only a C probe guest can call directly (P1-1):
 *     17:pread64 22:pipe 28:madvise 60:exit 62:kill 81:fchdir 95:umask
 *     96:gettimeofday 137:statfs 138:fstatfs 157:prctl 160:setrlimit
 *     186:gettid 200:tkill 204:sched_getaffinity 234:tgkill 257:openat
 *     292:dup3 318:getrandom 332:statx 439:faccessat2
 *     39:getpid (the shell asks for it through the adapter, not this entry)
 */
const PENDING = [
	16, 17, 22, 28, 39, 42, 44, 45, 54, 55, 60, 62, 81, 82, 88, 90, 91, 95, 96,
	102, 104, 107, 108, 110, 111, 115, 118, 120, 137, 138, 157, 160, 186, 200,
	204, 218, 230, 234, 257, 263, 264, 266, 267, 268, 273, 292, 302, 316, 318,
	332, 334, 439,
];

/* The baseline covered 26 of the 78 handled numbers (27 distinct minus bind 49,
 * which the page adapter answers above `linux_syscall`). */
const BASELINE_HANDLED_COVERED = 26;
const BASELINE_HANDLED_TOTAL = 78;

/* ------------------------------------------------------------------------ */
const failures = [];
let checked = 0;
/* stdout is reserved for the --json envelope; in that mode the human-readable
 * ok/baseline lines go to stderr so the JSON stays parseable. */
let emit = (line) => console.log(line);

function ok(label, value) {
	checked += 1;
	emit(`ok ${label} -> ${value}`);
}

function expect(label, condition, passValue, failDetail) {
	if (condition) ok(label, passValue);
	else failures.push(`${label}: ${failDetail ?? passValue}`);
}

function fmtCommand(argv) {
	return argv.join(' ');
}

/** Compare argv lists; report the first divergence in a reviewable form. */
function corpusDiff(actual, expected) {
	if (actual.length !== expected.length) {
		return `expected ${expected.length} commands, got ${actual.length}`;
	}
	for (let i = 0; i < actual.length; i += 1) {
		if (JSON.stringify(actual[i]) !== JSON.stringify(expected[i])) {
			return `command #${i} changed: expected ${JSON.stringify(expected[i])}, ` +
				`got ${JSON.stringify(actual[i])}`;
		}
	}
	return null;
}

async function main(argv) {
	const started = process.hrtime.bigint();
	const jsonOut = argv.includes('--json');
	const verbose = argv.includes('--verbose');
	const di = argv.indexOf('--dist');
	const dist = di >= 0 ? path.resolve(argv[di + 1]) : path.join(REPO, 'web/x64-alpine');
	if (jsonOut) emit = (line) => console.error(line);

	/* Cheap pre-flight: the frozen corpus must be the live corpus. This is the
	 * difference between a baseline and a mirror. */
	const diff = corpusDiff(PAGE_CORPUS, BASELINE_COMMANDS);
	if (diff) {
		console.log(`FAIL PAGE_CORPUS no longer matches the frozen baseline: ${diff}`);
		console.log(`      Re-baseline deliberately: update BASELINE_COMMANDS, ` +
			`BASELINE_NUMBERS and PENDING in this file after reviewing the diff.`);
		console.log(`checks=0 failures=1 wall=0.00s`);
		console.log(FAIL_LINE);
		process.exit(1);
	}

	const result = await runPageCorpus({ dist, corpus: PAGE_CORPUS });

	/* Test-only: pretend one more number was reached, to exercise the
	 * "new number is progress, not a failure" path. */
	const selftest = process.env.C6OS_ABI_GATE_SELFTEST_EXTRA_NUMBER;
	if (selftest) {
		const nr = Number(selftest);
		const name = loadX86Table().get(nr) || `syscall_${nr}`;
		result.rows = result.rows
			.filter(([n]) => n !== nr)
			.concat([[nr, { name, count: 1, cmds: new Set(['<selftest>']) }]])
			.sort((a, b) => a[0] - b[0]);
		emit(`selftest: pretended the corpus also reached ${nr}:${name} ` +
			'[C6OS_ABI_GATE_SELFTEST_EXTRA_NUMBER]');
		emit('selftest: this run is NOT a gate result');
	}

	const inv = buildInventory();
	const handled = inv.rows.filter((r) => r.bucket === 'handled').map((r) => r.nr);
	const handledSet = new Set(handled);
	const live = new Map(result.rows.map(([nr, row]) => [nr, row]));
	const baseline = new Map(BASELINE_NUMBERS);
	const pendingSet = new Set(PENDING);

	if (jsonOut) {
		console.log(JSON.stringify({
			dist: path.relative(REPO, dist),
			commands: PAGE_CORPUS.length,
			reached: result.rows.map(([nr, r]) => ({ nr, name: r.name, count: r.count })),
			handledCovered: result.handledCovered,
			handledTotal: result.handledTotal,
			notHit: result.notHit,
			outsideAbi: result.outsideAbi,
			baseline: BASELINE_NUMBERS.map(([nr, name]) => ({ nr, name })),
			pending: PENDING,
		}, null, 2));
	}

	emit('# page-corpus syscall baseline gate (P0-2)');
	emit(`dist: ${path.relative(REPO, dist)}  commands=${PAGE_CORPUS.length} ` +
		'(boots the shipped page stack; offline, no docker, no kernel build)');
	emit('');

	/* ---- 1. the frozen corpus identity (already checked above) --------- */
	expect('corpus frozen', true, `${BASELINE_COMMANDS.length} commands match PAGE_CORPUS`);

	/* ---- 2. every baseline number must still be reached ---------------- */
	const lost = [];
	const renamed = [];
	for (const [nr, name] of BASELINE_NUMBERS) {
		const row = live.get(nr);
		if (!row) {
			lost.push(`${nr}:${name}`);
			continue;
		}
		if (row.name !== name) renamed.push(`${nr}: baseline ${name}, live ${row.name}`);
	}
	expect('baseline numbers reached', lost.length === 0,
		`${BASELINE_NUMBERS.length}/${BASELINE_NUMBERS.length}`,
		`number(s) the frozen corpus used to reach are gone: ${lost.join(' ')} ` +
		'— a real workload stopped exercising that ABI surface');
	expect('baseline number names', renamed.length === 0, 'adapter names unchanged',
		`adapter renamed the syscall (update BASELINE_NUMBERS if intentional): ` +
		renamed.join('; '));

	/* ---- 3. the pending list is still honest --------------------------- */
	const notHandled = PENDING.filter((nr) => !handledSet.has(nr));
	expect('pending numbers still handled', notHandled.length === 0,
		`${PENDING.length} pending entries still in the handled inventory`,
		`pending number(s) left the handled inventory (ABI regression, see the ` +
		`error-path gate): ${notHandled.join(' ')}`);
	const pendingReached = PENDING.filter((nr) => live.has(nr));
	const newNumbers = [...live.keys()].filter((nr) => !baseline.has(nr));

	/* ---- 4. handled coverage + the reached-but-not-in-ABI layer -------- */
	const liveHandledCovered = [...live.keys()].filter((nr) => handledSet.has(nr)).length;
	expect('handled-covered >= baseline',
		liveHandledCovered >= BASELINE_HANDLED_COVERED,
		`${liveHandledCovered}/${handled.length}`,
		`expected >= ${BASELINE_HANDLED_COVERED}/${BASELINE_HANDLED_TOTAL}, got ` +
		`${liveHandledCovered}/${handled.length}`);
	expect('handled inventory size', handled.length === BASELINE_HANDLED_TOTAL,
		`${handled.length}/${BASELINE_HANDLED_TOTAL}`,
		`the ABI is no longer the pinned inventory (${handled.length} handled, ` +
		`baseline ${BASELINE_HANDLED_TOTAL}); fix the ABI or re-baseline both gates`);
	const outside = result.outsideAbi;
	expect('reached-but-not-in-ABI', outside.length >= 1 &&
		outside.some((r) => r.nr === 49),
		`${outside.length} (${outside.map((r) => `${r.nr}:${r.name}`).join(' ')})`,
		`49:bind is no longer served above linux_syscall: this ABI/report layer ` +
		'relationship was documented in design §1.5');

	/* ---- 5. progress is reported, never a failure ---------------------- */
	const pendingNames = new Map(inv.rows.map((r) => [r.nr, r.name]));
	const pendingProgress = [...new Set([...pendingReached, ...newNumbers])];
	for (const nr of pendingProgress) {
		const name = live.get(nr)?.name || pendingNames.get(nr) || `syscall_${nr}`;
		const wasPending = pendingSet.has(nr);
		emit(`PROGRESS: ${wasPending ? 'pending number now reached' : 'new number reached'} ` +
			`${nr}:${name}${wasPending ? ' — remove it from PENDING' : ''}`);
	}
	/* A handled number that is neither baseline nor pending can only appear if
	 * the ABI grew; note it instead of guessing (gate 1 pins the inventory). */
	const unclassified = result.notHit.filter((nr) => !pendingSet.has(nr));
	if (unclassified.length) {
		emit(`NOTE: handled number(s) unreached and not on the pending list: ` +
			`${unclassified.map((nr) => `${nr}:${pendingNames.get(nr)}`).join(' ')} ` +
			'(add them to PENDING or extend the corpus)');
	}
	emit('');

	/* ---- informational: applet availability is not what this freezes ---- */
	const nonZero = result.perCmd.filter((c) => c.rc !== 0).length;
	emit(`command-exits: ok=${result.perCmd.length - nonZero} non-zero=${nonZero} ` +
		'(not asserted: the corpus is frozen on syscall numbers, not on which applets ' +
		'the current guest happens to ship)');
	if (verbose) {
		for (const c of result.perCmd) emit(`  rc=${String(c.rc).padEnd(5)} ${c.cmd}`);
	}
	emit('');

	const seconds = Number(process.hrtime.bigint() - started) / 1e9;
	const baselineLine = `commands=${PAGE_CORPUS.length} numbers=${BASELINE_NUMBERS.length - lost.length} ` +
		`handled-covered=${liveHandledCovered}/${handled.length} pending=${PENDING.length} ` +
		`new=${newNumbers.length} lost=${lost.length}`;
	emit(`page-baseline: ${baselineLine}`);
	emit(`checks=${checked} failures=${failures.length} wall=${seconds.toFixed(2)}s`);
	if (failures.length) {
		for (const f of failures) emit(`FAIL ${f}`);
		emit(FAIL_LINE);
		process.exit(1);
	}
	emit(PASS_LINE);
}

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
	console.log('usage: node tools/wasm-linux-abi/check-page-syscalls.mjs ' +
		'[--dist web/x64-alpine] [--json] [--verbose]');
	process.exit(0);
}
if (!fs.existsSync(path.join(REPO, 'web/x64-alpine/web/adapter.mjs'))) {
	console.log('FAIL the page tree is not in this checkout: web/x64-alpine/web/adapter.mjs');
	console.log(FAIL_LINE);
	process.exit(2);
}
try {
	await main(argv);
} catch (err) {
	console.log(`FAIL ${err.message}`);
	console.log(FAIL_LINE);
	process.exit(err.code === 'PAGE_TREE_MISSING' ? 2 : 1);
}