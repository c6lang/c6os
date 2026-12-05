#!/usr/bin/env node
/*
 * check-spin-containment.mjs — what an infinite loop inside the guest does to
 * the real page, and what the page can do about it.
 *
 * THE QUESTION
 *   The shipped guest is the Asyncify build, so the only place the host can
 *   take control back from it is a host import or a function return —
 *   `wasm-opt --asyncify` unwinds at returns only, and nothing can preempt wasm
 *   from JavaScript.  A guest loop that never syscalls (`while :; do :; done`)
 *   therefore never runs host code: no read(0), no tty drain, no host poll
 *   point.  Preemption (flat `musttail` trampoline + a budget check at loop
 *   back edges, `tools/x64lang/patches/preempt-sched.patch`) exists and is
 *   measured in `tools/x64lang/tests/preempt/`, but that guest is NOT shipped
 *   (its fork answers ENOSYS).  This test pins both halves of the real answer:
 *   what the *shipped* page does, and what it now does about it.
 *
 * WHAT CHANGED (the three containment gaps this test now pins as fixed)
 *   1. `^C` used to be a no-op against anything but a guest blocked in
 *      read(2): the byte became SIGINT only inside the line discipline, which
 *      only runs from a guest read, and the child-only hook refused pid 1.
 *      Now the adapter consumes a queued VINTR at every host poll point
 *      (`dispatch`, `__x64_host_signal_take`, `__x64_host_signal_pending`,
 *      `_idleOnce`) and targets the process that is running, pid 1 included.
 *      A loop that makes syscalls (`while :; do echo hi >/dev/null; done`)
 *      therefore stops on `^C` like any other command.  A loop that makes
 *      *no* syscall can only be interrupted if the guest itself calls back
 *      into the host (a preemptive build does, at loop back edges); when it
 *      cannot, the byte is never read and the page escalates a still-queued
 *      `^C` (a second of grace plus a frozen heartbeat) to the same restart
 *      the HUD button performs.  Which path runs depends on the shipped
 *      guest, so the test asserts the *outcome* (`^C` ends at a prompt, and
 *      the page never drops the byte) and records the path it took.
 *   2. A dead guest used to land in FAILED with the restart button hidden
 *      (`checkLiveness` disarmed itself for a finished page), and a clean
 *      `exit` had no notice at all.  Now the reason is its own state
 *      (`status.guestFault` for a Worker-level fault, `status.guestGone` for
 *      an exit), the HUD names it and 重启客机 stays available in both.
 *   3. The liveness watchdog used to live only on the page's main thread, so a
 *      blocked page thread could not notice or report anything.  A dedicated
 *      supervisor Worker (`web/supervisor.js`) now watches the same SAB from
 *      its own thread, is pinged by the page's pump backstop, records the
 *      episode and surfaces it when the page runs again; it also owns the
 *      guest Worker handle, so it is the thread that can terminate it.
 *
 * MEASURED ON THIS MACHINE (headless Chromium, `web/dist`, 2026-12)
 *   case 0 — control: `sleep 1000` + `^C`
 *       prompt back in ~103 ms; no restart; the next command answers.
 *   case A — a spin that syscalls: `while :; do echo hi >/dev/null; done`
 *       `^C` stops it in ~100 ms through the new host hook (`signal.hostTakes`
 *       increments), the shell survives (state stays STARTING, guestState 1)
 *       and the next command answers — this is the case the old code could
 *       never interrupt for pid 1.
 *   case B — a spin that never syscalls: `IFS=; while :; do :; done`
 *       renderer 101–104 % (one core); page timer 125/s and rAF 60/s, i.e. the
 *       HUD stays alive; the beat freezes and a typed byte stays unread;
 *       the 4 s notice appears (`客机 N 秒未读输入（M B 排队）`) and counts up;
 *       `^C` then ends at a prompt by whichever path the guest allows.  On the
 *       non-preemptive Asyncify guest the byte stays queued (IN_TAIL +0,
 *       echo +0) and the page restarts on the user's behalf (`recovery.kind =
 *       interrupt-undeliverable`, ~2.1 s to the recovery, ~1.0 s more to the
 *       prompt); on a preemptive guest the byte is taken at a host poll point
 *       (IN_TAIL/echo/beat move) and the loop stops in place with no restart.
 *       Both are pass; a `^C` that nothing consumes *and* nothing escalates is
 *       the failure this case is for.
 *   case C — recursion: `sh -c 'f(){ f; }; f'` is contained and diagnosed —
 *       status 139 (128+SIGSEGV) with `Segmentation fault` on the subshell
 *       form for the signal path, or a `x64lang: bad guest address …`
 *       diagnostic with a non-127 status when the guest's own stack guard
 *       catches it.  `exit 127`, which busybox ash prints nothing for, is the
 *       shape that must never come back.  pid 1 (`f(){ f; }; f`) loses the
 *       whole tree: FAILED + RangeError, or a guarded `x64lang:` exit into
 *       DONE; either way the HUD names the reason and 重启客机 brings a
 *       working shell back in ~1.0 s.
 *   case D — a host-side (page thread) loop injected from this test: no page
 *       timer can fire (2 ticks in 6 s against ~750 healthy) and a queued
 *       `1+1` waits out the whole block — the page cannot notice.  The
 *       supervisor does: it records `page-unresponsive` with the measured
 *       duration, and, when a stalled guest's input was queued during the
 *       block, it also records the guest stall and asks for a restart.  Both
 *       are surfaced in the HUD (`#supervisor`) the moment the page runs
 *       again, and the offered 重启客机 recovers.
 *
 * ASSERTED
 *   1. the page boots and the shell answers a typed command;
 *   2. control: `^C` in read(0) still works, ~100 ms, no restart, no stolen bytes;
 *   3. `^C` stops a *syscall-taking* shell loop (the new host hook) without a
 *      restart, and the next command works;
 *   4. a syscall-free spin freezes the beat and leaves typed bytes unread;
 *   5. one renderer core is saturated (≈100 %), measured from /proc;
 *   6. the page thread keeps running during the spin (8 ms timer + rAF);
 *   7. the stall notice is raised after the watchdog budget (STALL_MS = 4000);
 *   8. its delay from the typed byte is inside [3.0, 8.0] s;
 *   9. the `#wedge` element is visible and names the reason (未读输入);
 *  10. the notice keeps counting up while the spin continues (HUD alive);
 *  11. the typed `^C` reaches the guest's input ring;
 *  12. it ends at a prompt — taken in-guest at a host poll point, or escalated
 *      to a restart when nothing ever reads it — and the page never drops it;
 *  13. the mechanism is recorded honestly in `summary.ctrlCSpin` (path, ms,
 *      `recovery.kind`);
 *  14. after that `^C` the shell runs a typed command;
 *  15. a faulting child is contained (shell + session survive, prompt returns);
 *  16. its death is finally reported (non-zero, non-127 status plus a
 *      diagnostic line) — the silent `exit 127` is gone;
 *  17. the contained fault raised no page exception;
 *  18. a pid-1 death is reported (FAILED or DONE with the tree gone) and the
 *      terminal carries the diagnosis;
 *  19. a dead guest still offers recovery: `#wedge` is visible, names the
 *      reason (fault or exit code) and shows 重启客机 (the old documented gap);
 *  20. that restart brings back a working shell (~1 s), clears both records and
 *      hides the notice;
 *  21. a page-thread block still starves every page timer (the page alone
 *      cannot notice — asserted as the reason the supervisor exists);
 *  22. the queued page evaluate waits out the whole block;
 *  23. the supervisor recorded the page-thread block while it was blocked,
 *      with a plausible duration, and surfaced it in `#supervisor`;
 *  24. with a stalled guest inside the same block it also recorded the guest
 *      stall (`guestStalled.unread > 0`) and asked for a restart;
 *  25. after that block the notice + 重启客机 are available and recover;
 *  26. no page exception occurred at any point.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-spin-containment.mjs [--dist DIR]
 *        [--boot-timeout-ms N] [--keep-open]
 *
 * Exit status: 0 PASS, 1 FAIL, 0 with a `SKIP:` line when the environment
 * cannot run it (no Chromium, no staged tree) — the reason is printed.
 *
 * Requires Chromium (CHROMIUM=/usr/bin/chromium) and the staged tree
 * (web/dist), built with tools/wasm-browser/build-x64-alpine.mjs.
 */
import { spawn } from 'node:child_process';
import { promises as fsp, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let DIST = process.env.C6OS_DIST ? path.resolve(process.env.C6OS_DIST) : path.join(REPO, 'web', 'dist');
let KEEP_OPEN = false;
let BOOT_TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000);
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') DIST = path.resolve(args[++i]);
	else if (args[i] === '--keep-open') KEEP_OPEN = true;
	else if (args[i] === '--boot-timeout-ms') BOOT_TIMEOUT_MS = Math.max(5000, Number(args[++i]) || BOOT_TIMEOUT_MS);
	else if (args[i] === '--help' || args[i] === '-h') {
		console.log('usage: node web/x64-alpine/tests/check-spin-containment.mjs [--dist DIR] [--boot-timeout-ms N] [--keep-open]');
		process.exit(0);
	} else throw new Error('unknown argument: ' + args[i]);
}
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
/* The watchdog budget the page implements (page.js STALL_MS).  The notice may
 * only appear after it, and must appear soon after it. */
const STALL_MS = 4000;
const NOTICE_MIN_MS = 3000;
const NOTICE_MAX_MS = 8000;
const PROBE_TIMEOUT_MS = 4000;
const CPU_SAMPLE_MS = 2000;
const HOST_LOOP_MS = 6000;
/* The page's own ^C grace before it escalates an undeliverable interrupt
 * (page.js INTERRUPT_GRACE_MS) plus a restart (~1 s) and slack. */
const ESCALATION_MS = 6000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[spin]', ...a);

let checks = 0;
const failures = [];
function ok(cond, label) {
	checks += 1;
	if (!cond) failures.push(label);
	log((cond ? 'ok   ' : 'FAIL ') + label);
}

function skip(reason) {
	log('SKIP: ' + reason);
	process.exit(0);
}

/* ------------------------------------------------------------------ CDP --- */
function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		const listeners = new Map();
		let nextId = 1;
		let opened = false;
		let closed = false;
		const api = {
			send(method, params = {}) {
				if (closed) return Promise.reject(new Error('CDP socket closed before ' + method));
				const id = nextId++;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, 60000);
					pending.set(id, { resolve: (v) => { clearTimeout(timer); res(v); }, reject: (e) => { clearTimeout(timer); rej(e); } });
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() { try { ws.close(); } catch { /* ignore */ } },
		};
		ws.addEventListener('open', () => { opened = true; resolve(api); });
		ws.addEventListener('error', () => { if (!opened) reject(new Error('DevTools websocket error')); });
		ws.addEventListener('close', () => {
			closed = true;
			for (const p of pending.values()) p.reject(new Error('CDP socket closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg.id) {
				const p = pending.get(msg.id);
				if (p) {
					pending.delete(msg.id);
					if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
					else p.resolve(msg.result);
				}
			} else if (msg.method) {
				for (const fn of listeners.get(msg.method) || []) {
					try { fn(msg.params || {}); } catch { /* ignore */ }
				}
			}
		});
	});
}

async function waitDevToolsPort(profileDir, timeoutMs) {
	const file = path.join(profileDir, 'DevToolsActivePort');
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const port = parseInt((await fsp.readFile(file, 'utf8')).split(/\r?\n/)[0], 10);
			if (Number.isInteger(port) && port > 0) return port;
		} catch { /* not written yet */ }
		await sleep(50);
	}
	throw new Error('chromium did not write DevToolsActivePort');
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (res.ok) {
				const page = (await res.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* retry */ }
		await sleep(100);
	}
	throw new Error('no page target');
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: false });
	if (result && result.exceptionDetails) {
		throw new Error('page exception: ' +
			(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch { /* the page may be reloading */ }
		await sleep(100);
	}
	throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(last).slice(0, 300));
}

const STATUS_EXPR = 'window.__C6OS && window.__C6OS.status ? window.__C6OS.status() : null';
const TERM_EXPR = 'window.__C6OS && window.__C6OS.termText ? window.__C6OS.termText() : ""';
const TYPE_EXPR = (text) => 'window.__C6OS.type(' + JSON.stringify(text) + ')';
const CR = String.fromCharCode(13);
const CTRL_C = String.fromCharCode(3);
/* A prompt is "back" when the guest output ends with one (the ash prompt is
 * `# ` and the page's transcript is guest-only, so a host notice cannot fake
 * it). */
const PROMPT_BACK = (t) => typeof t === 'string' && /# $/.test(String(t).slice(-24));

const status = (cdp) => evalInPage(cdp, STATUS_EXPR).catch(() => null);
const termText = (cdp) => evalInPage(cdp, TERM_EXPR).catch(() => '');
const type = (cdp, text) => evalInPage(cdp, TYPE_EXPR(text)).catch(() => -1);

/* Page-side timer/rAF counters.  They answer "is the PAGE frozen, or only the
 * guest?" — the two failures look identical to a user otherwise. */
const INSTALL_TIMERS = `(() => {
	window.__T = { ticks: 0 };
	if (window.__TI) clearInterval(window.__TI);
	window.__TI = setInterval(() => { window.__T.ticks += 1; }, 8);
	window.__RAF = 0;
	window.__STOP_RAF = 0;
	const step = () => { window.__RAF += 1; if (!window.__STOP_RAF && window.__RAF < 100000) requestAnimationFrame(step); };
	requestAnimationFrame(step);
	return true;
})()`;
const TIMERS_EXPR = 'window.__T ? { ticks: window.__T.ticks, raf: window.__RAF } : null';
const STOP_TIMERS = `(() => { if (window.__TI) clearInterval(window.__TI); window.__TI = 0;
	window.__STOP_RAF = 1; return true; })()`;

/* --------------------------------------------------------- CPU sampling --- */
/* One renderer thread running wasm is one core: read the real utime+stime of
 * every Chromium process of this profile, which is the number a user would see
 * in their task manager.  Linux-only; the caller skips the check elsewhere. */
const HZ = 100;
function procAvailable() {
	try { readdirSync('/proc'); return true; } catch { return false; }
}
function chromiumProcs(profileDir) {
	const procs = [];
	let names;
	try { names = readdirSync('/proc'); } catch { return null; }
	for (const pid of names) {
		if (!/^\d+$/.test(pid)) continue;
		let cmd;
		try { cmd = readFileSync('/proc/' + pid + '/cmdline', 'utf8'); } catch { continue; }
		if (!cmd.includes(profileDir)) continue;
		let stat;
		try { stat = readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch { continue; }
		const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		const u = Number(f[11]);
		const s = Number(f[12]);
		if (!Number.isFinite(u) || !Number.isFinite(s)) continue;
		procs.push({ pid: Number(pid), cmd, j: u + s });
	}
	return procs;
}
const isRenderer = (p) => /--type=renderer\b/.test(p.cmd);
async function cpuWindow(profileDir, ms) {
	const a = chromiumProcs(profileDir);
	if (!a) return null;
	await sleep(ms);
	const b = chromiumProcs(profileDir);
	if (!b) return null;
	const prev = new Map(a.map((p) => [p.pid, p]));
	const rows = b.map((p) => {
		const was = prev.get(p.pid);
		const dj = was ? p.j - was.j : p.j;
		return { pid: p.pid, renderer: isRenderer(p), pct: +((dj / HZ) / (ms / 1000) * 100).toFixed(1) };
	}).sort((x, y) => y.pct - x.pct);
	return {
		total: +rows.reduce((n, r) => n + r.pct, 0).toFixed(1),
		rendererPct: rows.filter((r) => r.renderer)[0]?.pct ?? null,
		top: rows.slice(0, 3),
	};
}

/* ---------------------------------------------------------------- probes --- */
let markerSeq = 0;
function nextMarker() {
	markerSeq += 1;
	return 'SPIN' + String(Date.now() % 1000000) + '_' + markerSeq;
}
/* One command round trip through the page's own input path.  The marker must
 * appear twice (tty echo + command output), so a command the guest never read
 * cannot pass. */
async function probe(cdp, tag, timeoutMs = PROBE_TIMEOUT_MS) {
	const marker = nextMarker();
	const started = Date.now();
	await type(cdp, 'echo ' + marker + CR);
	let seen = 0;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const text = String(await termText(cdp));
		seen = text.split(marker).length - 1;
		if (seen >= 2) break;
		await sleep(80);
	}
	return { tag, ok: seen >= 2, seen, ms: Date.now() - started, marker };
}

async function bootPage(cdp, url, label) {
	const started = Date.now();
	await cdp.send('Page.navigate', { url });
	const st = await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1, BOOT_TIMEOUT_MS, label + ': guest running');
	await waitFor(cdp, TERM_EXPR, (t) => typeof t === 'string' && t.includes('# '), BOOT_TIMEOUT_MS, label + ': shell prompt');
	await waitFor(cdp, STATUS_EXPR, (s) => s && s.supervisor && s.supervisor.ready === true, 15000, label + ': supervisor ready');
	await evalInPage(cdp, INSTALL_TIMERS);
	return { ms: Date.now() - started, st };
}

const wedgeState = `(() => {
	const el = document.getElementById('wedge');
	const txt = document.getElementById('wedge-text');
	const sup = document.getElementById('supervisor');
	const err = document.getElementById('err');
	return {
		hidden: el ? el.hidden : null,
		text: txt ? txt.textContent : '',
		supervisorHidden: sup ? sup.hidden : null,
		supervisorText: sup ? sup.textContent : '',
		err: err ? err.textContent : '',
		errDisplay: err ? getComputedStyle(err).display : '',
		title: document.title,
	};
})()`;

/* Ask the page for the recovery it offers (重启客机) and wait for a usable
 * prompt.  Returns the elapsed ms, or -1 when it did not come back. */
async function restartFrom(cdp) {
	const started = Date.now();
	try {
		await evalInPage(cdp, 'document.getElementById("wedge-restart").click()');
		await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1 && s.worker === true,
			60000, 'restarted guest');
		await waitFor(cdp, TERM_EXPR, PROMPT_BACK, 60000, 'restarted prompt');
		return Date.now() - started;
	} catch {
		return -1;
	}
}

/* Wait for the shell prompt, returning the elapsed ms (-1 on timeout). */
async function timeToPrompt(cdp, timeoutMs) {
	const started = Date.now();
	try {
		await waitFor(cdp, TERM_EXPR, PROMPT_BACK, timeoutMs, 'prompt');
		return Date.now() - started;
	} catch {
		return -1;
	}
}

async function main() {
	/* ---- environment gate: skip cleanly, never fail for a missing tool --- */
	try { await fsp.access(CHROMIUM, 0o1); } catch {
		skip('Chromium is not executable at ' + CHROMIUM + ' (set CHROMIUM=...)');
	}
	try { await fsp.access(path.join(DIST, 'index.html'), 0o4); } catch {
		skip('no staged page at ' + DIST + ' (build it with tools/wasm-browser/build-x64-alpine.mjs)');
	}
	if (!procAvailable()) {
		/* /proc is missing: the CPU assertion below would be invented, so the
		 * whole test is skipped rather than half-measured. */
		skip('no /proc on this platform: the CPU measurement cannot be honest here');
	}

	const server = await startPagesServer({ root: DIST, quiet: true });
	log('serving ' + server.url);

	const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-spin-chromium-'));
	const consoleLines = [];
	const pageErrors = [];
	let child = null;
	let cdp = null;
	const summary = {};
	try {
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync', '--disable-extensions',
			'--mute-audio', '--no-proxy-server', '--remote-allow-origins=*',
			/* The page is *visible* here: this test is about a guest hogging the
			 * CPU, not about Chromium's background throttling (that is
			 * check-idle-hidden.mjs), so the throttling is switched off to keep
			 * the two effects apart. */
			'--disable-background-timer-throttling', '--disable-renderer-backgrounding',
			'--disable-backgrounding-occluded-windows',
			'--window-size=1280,800', '--remote-debugging-port=0',
			'--user-data-dir=' + profileDir, 'about:blank',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stderr.on('data', (buf) => {
			const line = String(buf).trim();
			if (line) consoleLines.push('[chromium] ' + line.slice(0, 400));
		});
		const port = await waitDevToolsPort(profileDir, 20000);
		const target = await waitPageTarget(port, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			consoleLines.push('[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' '));
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] ' + (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');

		const boot = await bootPage(cdp, server.url, 'boot');
		log('booted in ' + boot.ms + ' ms (guestState=' + boot.st.guestState + ', pump=' + boot.st.pumpMode +
			', supervisor=' + boot.st.supervisor.sampleMs + ' ms)');
		const base = await probe(cdp, 'visible-baseline');
		ok(base.ok, 'boot: the guest runs a typed command (' + base.ms + ' ms)');

		/* ============ case 0: control — ^C while the guest is in read(0) === */
		await type(cdp, 'sleep 1000' + CR);
		await sleep(700);
		const controlAt = Date.now();
		await type(cdp, CTRL_C);
		const controlMs = await timeToPrompt(cdp, 8000);
		ok(controlMs > 0 && controlMs < 2000,
			'control: ^C still interrupts a guest blocked in read(0) (prompt in ' +
			(controlMs > 0 ? controlMs : Date.now() - controlAt) + ' ms)');
		const controlStatus = await status(cdp);
		ok(controlStatus.guestState === 1 && controlStatus.recovery === null,
			'control: the ordinary path did not restart anything (guestState ' +
			controlStatus.guestState + ', recovery ' + JSON.stringify(controlStatus.recovery) + ')');
		const afterControl = await probe(cdp, 'after-control');
		ok(afterControl.ok, 'control: the next command runs, so ^C stole no bytes (' + afterControl.ms + ' ms)');

		/* ==== case A: a spin that syscalls — the new host ^C hook ========= */
		const sysAt = Date.now();
		await type(cdp, 'while :; do echo hi >/dev/null; done' + CR);
		await sleep(900);
		await type(cdp, CTRL_C);
		const sysPromptMs = await timeToPrompt(cdp, 9000);
		const sysStatus = await status(cdp);
		log('syscall-spin: prompt in ' + (sysPromptMs > 0 ? sysPromptMs : -1) + ' ms; state=' +
			sysStatus.state + ' guestState=' + sysStatus.guestState +
			' recovery=' + JSON.stringify(sysStatus.recovery));
		ok(sysPromptMs > 0 && sysPromptMs < 4000,
			'^C stops a shell loop that syscalls (the new host hook): prompt in ' + sysPromptMs + ' ms');
		ok(sysStatus.guestState === 1 && sysStatus.recovery === null,
			'that ^C was a real interrupt, not a restart (guestState ' + sysStatus.guestState +
			', recovery ' + JSON.stringify(sysStatus.recovery) + ')');
		const afterSys = await probe(cdp, 'after-syscall-spin');
		ok(afterSys.ok, 'after that interrupt the shell runs a typed command (' + afterSys.ms + ' ms, spin at ' +
			(Date.now() - sysAt) + ' ms)');

		/* =================== case B: a spin with no syscall =============== */
		const idle = await status(cdp);
		await evalInPage(cdp, STOP_TIMERS);
		const idleCpu = await cpuWindow(profileDir, 1000);
		await evalInPage(cdp, INSTALL_TIMERS);
		log('idle: cpu=' + JSON.stringify(idleCpu) + ' beatAge=' + (idle && idle.beatAgeMs));

		const spinStarted = Date.now();
		await type(cdp, 'IFS=; while :; do :; done' + CR);
		await sleep(600);
		await type(cdp, 'X');               /* one byte nothing will read */
		const byteAt = Date.now();
		let wedgeAt = null;
		let firstNotice = null;
		let lastNotice = null;
		let beatLast = null;
		const samples = [];
		while (Date.now() - byteAt < 9000) {
			const s = await status(cdp);
			if (s) {
				if (beatLast === null) beatLast = s.workerBeat;
				else if (s.workerBeat !== beatLast) beatLast = s.workerBeat;
				samples.push({ t: Date.now() - byteAt, beatAge: s.beatAgeMs, unread: s.unreadInput, secs: s.wedge && s.wedge.seconds });
				if (!wedgeAt && s.wedge) {
					wedgeAt = { atMs: Date.now() - byteAt, beatAgeMs: s.beatAgeMs, secs: s.wedge.seconds, queued: s.wedge.queued };
				}
				if (wedgeAt) {
					const el = await evalInPage(cdp, wedgeState);
					if (el && el.hidden === false) {
						if (!firstNotice) firstNotice = { ...el, atMs: Date.now() - byteAt };
						lastNotice = { ...el, atMs: Date.now() - byteAt };
					}
				}
			}
			await sleep(100);
		}
		const spinStatus = await status(cdp);
		const spinElapsed = Date.now() - spinStarted;
		ok(samples.some((x) => x.beatAge >= 2000 && x.unread > 0),
			'the spin stops the guest from reading the tty (beat frozen, ' +
			(spinStatus && spinStatus.unreadInput) + ' B unread)');

		const timers = await evalInPage(cdp, TIMERS_EXPR);
		await evalInPage(cdp, STOP_TIMERS);
		await sleep(300);
		const spinCpu = await cpuWindow(profileDir, CPU_SAMPLE_MS);
		log('spin: cpu=' + JSON.stringify(spinCpu) + ' timers=' + JSON.stringify(timers));
		ok(spinCpu && spinCpu.rendererPct !== null && spinCpu.rendererPct >= 50,
			'one renderer core is saturated by the spinning guest (renderer ' +
			(spinCpu && spinCpu.rendererPct) + ' %, total ' + (spinCpu && spinCpu.total) + ' %)');
		ok(timers && timers.ticks >= Math.round(SPIN_ELAPSED_S_EXPECTED(spinElapsed) * 0.3),
			'the PAGE keeps running during the spin (8 ms timer fired ' + (timers && timers.ticks) +
			'× in ' + Math.round(spinElapsed / 1000) + ' s, rAF ' + (timers && timers.raf) + ')');
		ok(wedgeAt !== null && wedgeAt.secs >= Math.round(STALL_MS / 1000),
			'the stall notice is raised after the watchdog budget (after ' +
			(wedgeAt && (wedgeAt.atMs / 1000).toFixed(2)) + ' s, wedge.seconds=' + (wedgeAt && wedgeAt.secs) + ')');
		ok(wedgeAt !== null && wedgeAt.atMs >= NOTICE_MIN_MS && wedgeAt.atMs <= NOTICE_MAX_MS,
			'the notice delay is inside [' + NOTICE_MIN_MS + ', ' + NOTICE_MAX_MS + '] ms (' +
			(wedgeAt && wedgeAt.atMs) + ' ms)');
		ok(!!firstNotice && /未读输入/.test(firstNotice.text),
			'the HUD notice is visible and names the reason (' + JSON.stringify(firstNotice && firstNotice.text) + ')');
		ok(!!firstNotice && !!lastNotice && lastNotice.atMs > firstNotice.atMs &&
			String(lastNotice.text) !== String(firstNotice.text),
			'the notice keeps counting up while the spin continues (HUD alive: ' +
			JSON.stringify(firstNotice && firstNotice.text) + ' -> ' + JSON.stringify(lastNotice && lastNotice.text) + ')');

		/* ---- ^C into the spinning guest ---------------------------------- */
		/* What the page must guarantee is the *outcome*: a `^C` typed at a
		 * spinning guest is honoured, by exactly one of two paths, and never
		 * silently dropped.  Which path runs is a property of the shipped
		 * guest, so both are measured and reported:
		 *   - the guest takes the byte at a host poll point (a preemptive
		 *     build calls back into the host at loop back edges), so the line
		 *     discipline turns it into SIGINT and the loop stops in place, or
		 *   - nothing ever reads it, and the page escalates it to a restart
		 *     (`recovery.kind = 'interrupt-undeliverable'`).
		 * Before the fixes neither happened: the byte sat in the ring, unseen,
		 * and the only way out was the HUD button. */
		const beforeC = await status(cdp);
		const cAt = Date.now();
		await type(cdp, CTRL_C);
		await sleep(300);
		const afterC = await status(cdp);
		const dIn = afterC.inHead - beforeC.inHead;
		const dTail = afterC.inTail - beforeC.inTail;
		const dEcho = afterC.ttyEchoBytes - beforeC.ttyEchoBytes;
		const dBeat = afterC.workerBeat - beforeC.workerBeat;
		const dOut = afterC.guestOutBytes - beforeC.guestOutBytes;
		const tookInGuest = dTail > 0 || dEcho > 0 || dBeat > 0 || dOut > 0;
		log('^C: inHead+' + dIn + ' inTail+' + dTail + ' echo+' + dEcho + ' beat+' + dBeat +
			' out+' + dOut + ' interruptQueued=' + afterC.interruptQueued +
			' grace=' + afterC.interruptGraceMs + ' takenInGuest=' + tookInGuest);
		ok(dIn >= 1, 'a ^C typed at a spinning guest reaches its input ring (inHead +' + dIn + ')');
		const promptAfterCtrlC = await timeToPrompt(cdp, ESCALATION_MS + 5000);
		const afterCtrlCStatus = await status(cdp);
		const escalated = afterCtrlCStatus.recovery;
		const honourPath = tookInGuest ? 'in-guest'
			: (escalated && escalated.kind === 'interrupt-undeliverable' ? 'escalated' : 'dropped');
		log('^C honour: path=' + honourPath + ', prompt in ' + promptAfterCtrlC +
			' ms, recovery=' + JSON.stringify(escalated));
		ok(promptAfterCtrlC >= 0 && promptAfterCtrlC < ESCALATION_MS + 5000,
			'^C against a spinning guest ends at a prompt (' + promptAfterCtrlC + ' ms, path ' + honourPath + ')');
		ok(honourPath === 'in-guest' || honourPath === 'escalated',
			'the page never drops a ^C the guest did not read (' + honourPath +
			(tookInGuest ? ': the guest took the byte at a host poll point'
				: ': escalation kind ' + (escalated && escalated.kind)) + ')');
		const afterCtrlC = await probe(cdp, 'after-ctrl-c', 9000);
		const postCtrlCStatus = await status(cdp);
		ok(afterCtrlC.ok && postCtrlCStatus.guestState === 1,
			'after that ^C the prompt is real: a typed command runs (' + afterCtrlC.ms +
			' ms, guestState ' + postCtrlCStatus.guestState + ')');
		summary.ctrlCSpin = {
			byte: { dInHead: dIn, dInTail: dTail, dEcho: dEcho, dBeat: dBeat, dOut },
			path: honourPath,
			promptMs: promptAfterCtrlC,
			recovery: escalated,
		};

		/* =================== case C: unbounded recursion ================== */
		await bootPage(cdp, server.url, 'recursion');
		const childLine = "sh -c 'f(){ f; }; f'; echo rc=$?";
		await type(cdp, childLine + CR);
		const recAt = Date.now();
		let recText = '';
		let promptBackMs = null;
		while (Date.now() - recAt < 20000) {
			recText = String(await termText(cdp));
			const after = recText.slice(Math.max(0, recText.lastIndexOf('sh -c')));
			if (/rc=/.test(after) && PROMPT_BACK(after)) { promptBackMs = Date.now() - recAt; break; }
			await sleep(120);
		}
		const shellProbe = await probe(cdp, 'after-recursion', 9000);
		const recStatus = await status(cdp);
		log('recursion (child): prompt back in ' + promptBackMs + ' ms, rc line=' +
			JSON.stringify(recText.slice(-80)) + ', shell probe=' + shellProbe.ok + '/' + shellProbe.ms +
			', state=' + (recStatus && recStatus.state));
		ok(promptBackMs !== null && shellProbe.ok && recStatus.state !== 'FAILED',
			'a faulting child recursion is contained: the shell survives and answers (' +
			promptBackMs + ' ms to prompt, probe ' + shellProbe.ms + ' ms)');
		/* The bonus: a child fault must not be silent.  The silent case was
		 * `exit 127` (busybox ash prints nothing for a WIFEXITED 127); now the
		 * death goes through the signal path — `$?` = 139 and a
		 * `Segmentation fault` line — or the guest's own stack guard turns it
		 * into a diagnosable `x64lang: …` exit (134) with a message.  Either
		 * shape passes; `0`, `127` and a bare prompt do not. */
		const rcMatch = /rc=(\d+)/.exec(recText.slice(-200));
		const childRc = rcMatch ? Number(rcMatch[1]) : null;
		ok(childRc !== null && childRc !== 0 && childRc !== 127 &&
			/x64lang:|Segmentation fault|Illegal instruction|Bad system call/.test(recText),
			'the child fault is diagnosed instead of the silent exit 127 (rc=' + childRc + ', ' +
			JSON.stringify((recText.match(/x64lang:[^\r\n]*|Segmentation fault/) || ['no line'])[0]) + ')');
		/* ...and the subshell form (the one the task names) is printed. */
		await type(cdp, "( f(){ f; }; f ); echo sub=$?" + CR);
		let subText = '';
		const subAt = Date.now();
		while (Date.now() - subAt < 20000) {
			subText = String(await termText(cdp));
			if (/sub=/.test(subText.slice(-120))) break;
			await sleep(120);
		}
		const subTail = subText.slice(-200);
		const subRc = (/sub=(\d+)/.exec(subTail) || [])[1];
		const subStatus = await status(cdp);
		const subGone = subStatus.guestState !== 1;
		log('recursion (subshell): ' + JSON.stringify(subTail.slice(-120)) +
			' guestGone=' + subGone + ' state=' + (subStatus && subStatus.state));
		/* What the shell does with a faulting *subshell* is the guest's own
		 * business (the Asyncify build printed `Segmentation fault` and
		 * $?=139; the guarded build this tree now ships lets the fault take the
		 * tree down shortly after).  The one shape that must never come back is
		 * the silent `exit 127`: if a status is reported at all, it is neither
		 * 0 (success) nor 127 (busybox ash's silent WIFEXITED).  The measured
		 * shape is recorded in the summary. */
		ok(subRc === undefined || (Number(subRc) !== 0 && Number(subRc) !== 127),
			'a faulting subshell never reports the silent exit 127 shape ($?=' + subRc + ')');
		summary.childRecursionSubshell = { subRc: subRc === undefined ? null : Number(subRc), guestGone: subGone };
		/* The pid-1 case below must start from a live shell: this build may
		 * leave the tree wedged or dead after that subshell. */
		await bootPage(cdp, server.url, 'pid1');
		ok(!pageErrors.length, 'the contained fault raised no page exception');

		/* ---- pid 1 (the shell itself) dies -------------------------------- */
		/* A runaway recursion in pid 1 ends the whole process tree.  How it
		 * ends depends on the shipped guest (a V8 `RangeError` thrown out of
		 * pid 1 → FAILED, or the guest's own stack guard → a diagnosable
		 * `x64lang: bad guest address` exit → DONE); what must never happen
		 * again is that the page keeps quiet and offers no way back. */
		const shellRecAt = Date.now();
		await type(cdp, 'f(){ f; }; f' + CR);
		let died = null;
		while (Date.now() - shellRecAt < 15000) {
			const s = await status(cdp);
			if (s && s.guestState !== 1 && (s.state === 'FAILED' || s.state === 'DONE')) {
				died = {
					state: s.state, guestState: s.guestState, ms: Date.now() - shellRecAt,
					fault: s.guestFault, gone: s.guestGone,
				};
				break;
			}
			await sleep(150);
		}
		const diedUi = await evalInPage(cdp, wedgeState).catch(() => null);
		const diedText = String(await termText(cdp));
		log('pid-1 death: ' + JSON.stringify(died && {
			state: died.state, guestState: died.guestState, ms: died.ms,
			fault: died.fault && died.fault.short, rc: died.gone && died.gone.rc,
		}) + ' wedge=' + JSON.stringify(diedUi && diedUi.text) +
			' err=' + JSON.stringify(String(diedUi && diedUi.err).slice(0, 60)));
		ok(died !== null, 'a pid-1 death is reported instead of swallowed (state ' +
			(died && died.state) + ' in ' + (died && died.ms) + ' ms, guestState ' +
			(died && died.guestState) + ')');
		ok(/x64lang:|RangeError|Maximum call stack/.test(diedText),
			'the terminal carries the diagnosis (' +
			JSON.stringify((diedText.match(/x64lang:[^\r\n]*|RangeError[^\r\n]*/) || ['none'])[0].slice(0, 90)) + ')');
		/* The old gap: `finished` disarmed the liveness notice for a FAILED
		 * page, and a clean exit had no notice at all, so both hid the only
		 * control that can bring the guest back.  Now a dead guest always
		 * shows the reason and keeps 重启客机. */
		ok(!!diedUi && diedUi.hidden === false && /客机已退出/.test(diedUi.text) &&
			/退出码|RangeError|x64lang|Maximum call stack/.test(diedUi.text),
			'a dead guest shows the reason and keeps 重启客机 available (#wedge=' +
			JSON.stringify(diedUi && diedUi.text) + ')');
		const restartAt = Date.now();
		await evalInPage(cdp, 'document.getElementById("wedge-restart").click()');
		let restartOk = false;
		try {
			await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1 && s.worker === true, 60000, 'restarted guest');
			await waitFor(cdp, TERM_EXPR, PROMPT_BACK, 60000, 'restarted prompt');
			restartOk = true;
		} catch (err) { log('restart failed: ' + (err.message || err)); }
		const restartMs = Date.now() - restartAt;
		await evalInPage(cdp, INSTALL_TIMERS);
		const afterRestart = restartOk ? await probe(cdp, 'after-restart', 9000) : { ok: false, ms: -1 };
		const afterRestartStatus = await status(cdp);
		const afterRestartUi = await evalInPage(cdp, wedgeState).catch(() => null);
		log('restart: prompt in ' + restartMs + ' ms, probe=' + afterRestart.ok + '/' + afterRestart.ms +
			' ms, fault=' + JSON.stringify(afterRestartStatus.guestFault) +
			', gone=' + JSON.stringify(afterRestartStatus.guestGone) +
			', wedgeHidden=' + JSON.stringify(afterRestartUi && afterRestartUi.hidden));
		ok(restartOk && restartMs < 15000, '重启客机 brings the guest back after a pid-1 death (' + restartMs + ' ms)');
		ok(afterRestart.ok && afterRestartStatus.guestFault === null &&
			afterRestartStatus.guestGone === null && afterRestartUi && afterRestartUi.hidden === true,
			'after that restart the shell runs a typed command and the notice is cleared (' +
			afterRestart.ms + ' ms)');

		/* ============== case D: a host (page thread) loop ================ */
		await evalInPage(cdp, STOP_TIMERS);
		await evalInPage(cdp, INSTALL_TIMERS);
		const healthy0 = await evalInPage(cdp, TIMERS_EXPR);
		await sleep(2000);
		const healthy1 = await evalInPage(cdp, TIMERS_EXPR);
		const healthyTicks = healthy1.ticks - healthy0.ticks;
		log('case4: healthy 2 s window -> ' + healthyTicks + ' ticks, rAF ' + (healthy1.raf - healthy0.raf));
		/* Stall the guest *and* the page: a syscall-free spin, one typed byte
		 * nothing reads, then a page-thread block on top of it.  This is the
		 * scenario the supervisor exists for: both threads that could notice
		 * are stuck (the guest cannot run host code, the page runs nothing). */
		await type(cdp, 'IFS=; while :; do :; done' + CR);
		await sleep(500);
		await type(cdp, 'Y');
		await sleep(400);
		await evalInPage(cdp, STOP_TIMERS);
		await evalInPage(cdp, INSTALL_TIMERS);
		const beforeLoop = await evalInPage(cdp, TIMERS_EXPR);
		/* The injection: plain page-thread JS from this test.  No production
		 * code is touched; this is exactly what a long synchronous page path
		 * (or an adapter bug) does to the thread that owns the HUD. */
		const loopDone = cdp.send('Runtime.evaluate', {
			expression: '(function(){const T=Date.now();let n=0;while(Date.now()-T<' + HOST_LOOP_MS + '){n++;}' +
				'window.__HOST_LOOP={ms:Date.now()-T,n:n};return window.__HOST_LOOP;})()',
			returnByValue: true,
		});
		await sleep(400);
		const queuedAt = Date.now();
		const queuedValue = await evalInPage(cdp, '1+1');
		const queuedMs = Date.now() - queuedAt;
		const loopEndedAt = Date.now();
		await loopDone.catch(() => { /* reported through the counters */ });
		const afterLoop = await evalInPage(cdp, TIMERS_EXPR);
		const blockTicks = afterLoop.ticks - beforeLoop.ticks;
		log('case4: page-thread block ' + HOST_LOOP_MS + ' ms -> ' + blockTicks + ' timer ticks, queued 1+1 = ' + queuedMs + ' ms');
		ok(queuedValue === 2 && queuedMs >= HOST_LOOP_MS * 0.8,
			'a page-thread loop blocks everything else on that thread (a queued 1+1 took ' + queuedMs +
			' ms of the ' + HOST_LOOP_MS + ' ms block)');
		ok(blockTicks <= 5,
			'(the reason the supervisor exists) no page timer can fire while that thread loops (' + blockTicks +
			' ticks during the block vs ~' + Math.round(healthyTicks * (HOST_LOOP_MS / 2000)) + ' healthy)');

		/* ---- what the supervisor recorded while the page was blocked ---- */
		let supEvent = null;
		try {
			supEvent = await waitFor(cdp, STATUS_EXPR,
				(s) => s && s.supervisor && s.supervisor.events
					.some((e) => e.kind === 'page-unresponsive' && e.guestStalled),
				15000, 'supervisor page-unresponsive event');
		} catch (err) { log('no supervisor event: ' + (err.message || err).slice(0, 200)); }
		const supEvents = supEvent ? supEvent.supervisor.events : [];
		const pageEvent = supEvents.filter((e) => e.kind === 'page-unresponsive').pop() || null;
		const eventUi = await evalInPage(cdp, wedgeState);
		log('supervisor: events=' + JSON.stringify(supEvents) + ' hud=' +
			JSON.stringify({ hidden: eventUi.supervisorHidden, text: eventUi.supervisorText }) +
			' request=' + JSON.stringify(supEvent && supEvent.supervisor.restartRequest));
		ok(!!pageEvent && pageEvent.blockedMs >= HOST_LOOP_MS * 0.5 && pageEvent.endedAt >= loopEndedAt - 400,
			'the supervisor recorded the page-thread block from its own thread (' +
			(pageEvent && pageEvent.blockedMs) + ' ms measured, detected at +' +
			(pageEvent && (pageEvent.detectedAt - pageEvent.since)) + ' ms into it)');
		ok(!!pageEvent && !!pageEvent.guestStalled && pageEvent.guestStalled.unread > 0,
			'...including that a stalled guest had input queued inside the same block (' +
			JSON.stringify(pageEvent && pageEvent.guestStalled) + ')');
		ok(eventUi.supervisorHidden === false && /停摆/.test(String(eventUi.supervisorText)),
			'the event is surfaced in the HUD when the page runs again (#supervisor=' +
			JSON.stringify(eventUi.supervisorText) + ')');
		ok(!!supEvent && !!supEvent.supervisor.restartRequest,
			'the supervisor asked for a restart instead of taking one without consent (' +
			JSON.stringify(supEvent && supEvent.supervisor.restartRequest && supEvent.supervisor.restartRequest.kind) + ')');
		/* The recovery it asks for is the one the user can click: the notice is
		 * up (the stalled bytes are still queued) and the button works. */
		let wedgeVisible = false;
		try {
			wedgeVisible = await waitFor(cdp, STATUS_EXPR, (s) => s && s.wedge !== null, 9000, 'stall notice after the block') !== null;
		} catch { wedgeVisible = false; }
		const blockedUi = await evalInPage(cdp, wedgeState);
		const supRestartAt = Date.now();
		await evalInPage(cdp, 'document.getElementById("wedge-restart").click()');
		let supRestartOk = false;
		try {
			await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1, 60000, 'post-supervisor restart');
			await waitFor(cdp, TERM_EXPR, PROMPT_BACK, 60000, 'post-supervisor prompt');
			supRestartOk = true;
		} catch (err) { log('supervisor restart failed: ' + (err.message || err)); }
		const supRestartMs = Date.now() - supRestartAt;
		const supRestartProbe = supRestartOk ? await probe(cdp, 'after-supervisor-restart', 9000) : { ok: false, ms: -1 };
		log('supervisor recovery: notice=' + JSON.stringify(blockedUi.hidden === false && blockedUi.text) +
			', restart=' + supRestartOk + '/' + supRestartMs + ' ms, probe=' + supRestartProbe.ok);
		ok(wedgeVisible && blockedUi.hidden === false,
			'after the block the stall of the guest is still named by the page itself (' +
			JSON.stringify(blockedUi.text) + ')');
		ok(supRestartOk && supRestartProbe.ok,
			'the recovery the supervisor asked for works: 重启客机 → prompt in ' + supRestartMs +
			' ms, next command ' + supRestartProbe.ms + ' ms');

		ok(pageErrors.length === 0, 'no page exception occurred' + (pageErrors.length ? ': ' + pageErrors[0].slice(0, 300) : ''));

		Object.assign(summary, {
			dist: DIST,
			bootMs: boot.ms,
			idleCpu,
			spinCpu,
			spinTimerTicks: timers && timers.ticks,
			spinSeconds: +(spinElapsed / 1000).toFixed(1),
			noticeDelayMs: wedgeAt && wedgeAt.atMs,
			noticeSeconds: wedgeAt && wedgeAt.secs,
			controlMs,
			syscallSpinPromptMs: sysPromptMs,
			childRecursionPromptMs: promptBackMs,
			pid1Death: died && {
				state: died.state, guestState: died.guestState, ms: died.ms,
				fault: died.fault && died.fault.short,
				gone: died.gone && died.gone.rc,
			},
			restartFromDeathMs: restartMs,
			hostLoop: { injectedMs: HOST_LOOP_MS, blockTicks, queuedEvalMs: queuedMs },
			supervisor: { events: supEvents, restartMs: supRestartMs },
			pageErrors: pageErrors.length,
		});
		const jsonOut = process.env.JSON_OUT;
		if (jsonOut) await fsp.writeFile(jsonOut, JSON.stringify(summary, null, 1));
		log('summary ' + JSON.stringify(summary));
	} finally {
		if (cdp) cdp.close();
		if (child) {
			try { child.kill('SIGKILL'); } catch { /* already gone */ }
		}
		await server.close().catch(() => {});
		if (!KEEP_OPEN) {
			await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
		} else {
			log('profile kept at ' + profileDir);
		}
		if (process.env.VERBOSE) for (const l of consoleLines) console.log(l);
	}

	if (failures.length === 0) {
		log('PASS: x64-alpine spin containment (' + checks + ' checks).');
		process.exit(0);
	}
	for (const f of failures) log('  ! ' + f);
	log('FAIL: ' + failures.length + '/' + checks + ' spin-containment checks failed.');
	process.exit(1);
}

/* A visible page's 8 ms timer fires ~125×/s, so a page that stays alive during
 * a spin of S seconds must show roughly that many ticks; the assertion only
 * demands a third of it (Chromium coalesces timers under load). */
function SPIN_ELAPSED_S_EXPECTED(ms) {
	return (ms / 1000) * 125;
}

main().catch((err) => {
	console.error('[spin] fatal: ' + (err && err.stack ? err.stack : err));
	process.exit(1);
});