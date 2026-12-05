#!/usr/bin/env node
/*
 * check-idle-hidden.mjs — headless Chromium acceptance for "a page left alone
 * keeps its shell" (the idle freeze).
 *
 * THE BUG THIS PINS
 *   The page's terminal used to advance only from `setInterval(drain, 8)` in
 *   page.js.  Chromium throttles a hidden tab's timers (1/s, then 1/min) and
 *   stops them entirely once the tab is frozen, so a page left in the
 *   background -- another window in front, a locked screen, a background tab --
 *   stopped draining the tty OUT ring: guest output and keystroke echo both sat
 *   in shared memory, typed bytes piled up in the IN ring, and the shell looked
 *   dead until the tab was looked at again.  Measured on the unpatched page
 *   (90 s hidden): a probe that takes 0.2 s visible needed 24.5 s, and after a
 *   few minutes it never came back at all.  Nothing errored: no exception, no
 *   worker `error`, the HUD still said "running".
 *
 * WHAT THIS TEST DOES
 *   It boots the real page from the assembled tree, then *hides the tab the
 *   way a user does* -- a second target is activated, so the page becomes
 *   hidden exactly like a background tab -- and keeps driving the terminal
 *   through `window.__C6OS` (the same entry point the other browser acceptance
 *   tests use) for 120 s.  Unlike every other browser test in this tree it
 *   deliberately does NOT pass --disable-background-timer-throttling,
 *   --disable-backgrounding-occluded-windows or --disable-renderer-backgrounding:
 *   those flags mask the bug.  It also measures the page's own 8 ms timer while
 *   hidden, so the test can prove that throttling really happened (a browser
 *   that does not throttle would make this test vacuous) and that the terminal
 *   still answered in well under a second per command.
 *
 * ASSERTED
 *   1. visible baseline: `echo MARK` round trip and the prompt are back;
 *   2. 120 s hidden: every probe (every 20 s) completes and the whole round
 *      trip stays under HIDDEN_BUDGET_MS; the tty rings are empty after each
 *      probe (page kept up: OUT_HEAD == OUT_TAIL, IN_HEAD == IN_TAIL) and the
 *      guest really ran each command (the marker appears as output, twice);
 *   3. while hidden the page's own 8 ms interval fired far less often than it
 *      would visible (it is throttled; reported as `pageTicks`), i.e. the tty
 *      does not depend on page timers any more;
 *   4. after the tab is shown again the very next probe is instant, the HUD
 *      liveness notice is hidden, and no page error or guest error occurred;
 *   5. every interval the page owns is then cleared on purpose (ids 1..N):
 *      the deterministic version of "the browser stopped the timers".  The
 *      guest must still answer at once and six seconds later -- a page that
 *      pumps from a timer goes completely dead here, in any browser;
 *   6. the page reports the pump contract it implements: status().pumpMode ===
 *      'worker-tty-out' and status().stallMs is a positive number, so a future
 *      page cannot silently go back to a timer-only drain.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-idle-hidden.mjs [--dist DIR] [--no-build]
 *        [--hidden-seconds 120] [--keep-open]
 *
 * Requires Chromium (CHROMIUM=/usr/bin/chromium) and the staged tree
 * (web/dist by default, built with tools/wasm-browser/build-x64-alpine.mjs).
 *
 * Success ends with: PASS: x64-alpine hidden-tab idle pump (N checks).
 */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const args = process.argv.slice(2);
let DIST = process.env.C6OS_DIST ? path.resolve(process.env.C6OS_DIST) : path.join(REPO, 'web', 'dist');
let NO_BUILD = process.env.C6OS_SKIP_BUILD === '1';
let HIDDEN_MS = 120000;
let KEEP_OPEN = false;
for (let i = 0; i < args.length; i += 1) {
	if (args[i] === '--dist') DIST = path.resolve(args[++i]);
	else if (args[i] === '--no-build') NO_BUILD = true;
	else if (args[i] === '--hidden-seconds') HIDDEN_MS = Math.max(5, Number(args[++i]) || 120) * 1000;
	else if (args[i] === '--keep-open') KEEP_OPEN = true;
	else throw new Error('unknown argument: ' + args[i]);
}
const BUILD_SCRIPT = path.join(REPO, 'tools', 'wasm-browser', 'build-x64-alpine.mjs');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_PAGE_TIMEOUT_MS || 180000);
/* A command typed into a healthy shell comes back in ~0.2 s (visible) and must
 * stay in the same order of magnitude while the tab is hidden.  The unpatched
 * page needed 4.8 s after 65 s hidden and never answered after ~145 s. */
const HIDDEN_BUDGET_MS = 3000;
const VISIBLE_BUDGET_MS = 1500;
const PROBE_EVERY_MS = 20000;
const PROBE_TIMEOUT_MS = 12000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[idle-hidden]', ...a);

let checks = 0;
const failures = [];
function ok(cond, label) {
	checks += 1;
	if (!cond) failures.push(label);
	log((cond ? 'ok   ' : 'FAIL ') + label);
}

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
					const timer = setTimeout(() => {
						pending.delete(id);
						rej(new Error('CDP timeout: ' + method));
					}, 30000);
					pending.set(id, {
						resolve: (v) => { clearTimeout(timer); res(v); },
						reject: (e) => { clearTimeout(timer); rej(e); },
					});
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() {
				try { ws.close(); } catch { /* ignore */ }
			},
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
			const text = await fsp.readFile(file, 'utf8');
			const port = parseInt(text.split(/\r?\n/)[0], 10);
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
				const list = await res.json();
				const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* retry */ }
		await sleep(100);
	}
	throw new Error('no page target');
}

async function evalInPage(cdp, expression) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: true, userGesture: false,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: ' +
			(result.exceptionDetails.exception?.description || result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

/* Poll an expression until it satisfies a predicate in the *page* (the page
 * must be allowed to be busy; the test's own clock is the honest measure). */
async function waitFor(cdp, expression, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch { /* the page may be reloading (coi-serviceworker) */ }
		await sleep(100);
	}
	throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(last).slice(0, 400));
}

const STATUS_EXPR = 'window.__C6OS && window.__C6OS.status ? window.__C6OS.status() : null';
const TERM_EXPR = 'window.__C6OS && window.__C6OS.termText ? window.__C6OS.termText() : ""';

let markerSeq = 0;
function nextMarker() {
	markerSeq += 1;
	return 'IDLEMARK' + String(Date.now() % 1000000) + '_' + markerSeq;
}

/* Type one command through the page's own input path and time how long the
 * guest takes to run it.  The marker has to appear twice (the tty echo of the
 * typed line and the command's own output), so a command that was never read
 * by the guest cannot pass. */
async function probe(cdp, tag, timeoutMs = PROBE_TIMEOUT_MS) {
	const marker = nextMarker();
	const started = Date.now();
	const before = await evalInPage(cdp, STATUS_EXPR).catch(() => null);
	const typed = await evalInPage(cdp, 'window.__C6OS.type("echo ' + marker + '\\r")').catch(() => -1);
	let okProbe = false;
	let text = '';
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		text = String(await evalInPage(cdp, TERM_EXPR).catch(() => ''));
		if (text.split(marker).length - 1 >= 2) { okProbe = true; break; }
		await sleep(100);
	}
	const ms = Date.now() - started;
	const after = await evalInPage(cdp, STATUS_EXPR).catch(() => null);
	return {
		tag,
		ok: okProbe,
		ms,
		marker,
		typed,
		before: before && { out: before.guestOutBytes, inB: before.guestInBytes, wait: before.waitCalls,
			head: before.outHead, tail: before.outTail, inHead: before.inHead, inTail: before.inTail,
			vis: before.visibility, beat: before.workerBeat, pump: before.pumpMode },
		after: after && { out: after.guestOutBytes, inB: after.guestInBytes, wait: after.waitCalls,
			head: after.outHead, tail: after.outTail, inHead: after.inHead, inTail: after.inTail,
			vis: after.visibility, beat: after.workerBeat, wedge: after.wedge, state: after.state },
	};
}

function stageDist() {
	if (NO_BUILD) return;
	log('staging ' + DIST + ' with ' + path.basename(BUILD_SCRIPT));
	const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--root', DIST, '--quiet'], {
		cwd: REPO,
		encoding: 'utf8',
	});
	if (res.status !== 0) {
		throw new Error('dist staging failed (' + res.status + '):\n' +
			String(res.stdout || '').slice(-2000) + '\n' + String(res.stderr || '').slice(-2000));
	}
}

/* A hidden tab must be *created* the way the browser does it when the user
 * switches away: another target becomes the active one, so this page's
 * document goes to visibilityState 'hidden' and Chromium's background timer
 * throttling applies.  (Activating a second target is what the manual soak
 * used; Page.setWebLifecycleState 'frozen' is a *different*, harsher state.) */
async function hidePage(cdp, port) {
	const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
	const targetId = created.targetId;
	await cdp.send('Target.activateTarget', { targetId });
	const vis = await waitFor(cdp, 'document.visibilityState', (v) => v === 'hidden', 10000, 'hidden');
	return { targetId, vis };
}

async function showPage(cdp, blankTargetId) {
	const list = await cdp.send('Target.getTargets');
	const pageTarget = (list.targetInfos || []).find((t) => t.type === 'page' && /^https?:/.test(t.url || ''));
	if (pageTarget) await cdp.send('Target.activateTarget', { targetId: pageTarget.targetId });
	if (blankTargetId) await cdp.send('Target.closeTarget', { targetId: blankTargetId }).catch(() => {});
	await waitFor(cdp, 'document.visibilityState', (v) => v === 'visible', 10000, 'visible');
	return pageTarget && pageTarget.url;
}

/* The page's own 8 ms interval: the thing the old pump depended on.  Counting
 * it in the page proves whether the browser really throttled this tab. */
const TICK_EXPR = `(() => {
	window.__IDLE_TICKS = 0;
	if (window.__IDLE_TICK_TIMER) clearInterval(window.__IDLE_TICK_TIMER);
	window.__IDLE_TICK_TIMER = setInterval(() => { window.__IDLE_TICKS += 1; }, 8);
	return window.__IDLE_TICK_TIMER !== 0;
})()`;
const TICKS_EXPR = 'window.__IDLE_TICKS || 0';

async function main() {
	stageDist();
	const server = await startPagesServer({ root: DIST, quiet: true });
	log('serving ' + server.url + (server.prefix ? ' (prefix ' + server.prefix + ')' : ''));

	let child = null;
	let cdp = null;
	const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-idle-hidden-chromium-'));
	const consoleLines = [];
	const pageErrors = [];
	let okCount = 0;

	try {
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync', '--disable-extensions',
			'--mute-audio', '--no-proxy-server', '--remote-allow-origins=*',
			/* DELIBERATELY absent: --disable-background-timer-throttling,
			 * --disable-backgrounding-occluded-windows,
			 * --disable-renderer-backgrounding.  Those flags are what the other
			 * browser tests use, and they are exactly why none of them ever saw
			 * this bug. */
			'--window-size=1280,800',
			'--remote-debugging-port=0', '--user-data-dir=' + profileDir,
			'about:blank',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stderr.on('data', (buf) => {
			const line = String(buf).trim();
			if (line) consoleLines.push('[chromium] ' + line.slice(0, 400));
		});
		const port = await waitDevToolsPort(profileDir, 20000);
		const target = await waitPageTarget(port, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] ' +
				(params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' ');
			consoleLines.push(line);
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] ' + (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');

		await cdp.send('Page.navigate', { url: server.url });
		/* The page boots the wasm kernel + guest; the coi-serviceworker may
		 * reload once to become cross-origin isolated, so wait for a real
		 * running guest (SAB GUEST_STATE 1) rather than for the load event. */
		const booted = await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1,
			BOOT_TIMEOUT_MS, 'guest running');
		await waitFor(cdp, TERM_EXPR, (t) => typeof t === 'string' && t.includes('# '), 60000, 'shell prompt');
		log('booted: guestState=' + booted.guestState + ' state=' + booted.state +
			' isolated=' + booted.crossOriginIsolated);

		/* ---- visible baseline ------------------------------------------- */
		const visible = await probe(cdp, 'visible');
		log('visible probe ok=' + visible.ok + ' ms=' + visible.ms);
		ok(visible.ok, 'visible: the guest runs the typed command');
		ok(visible.ms <= VISIBLE_BUDGET_MS, 'visible: round trip ' + visible.ms + ' ms <= ' + VISIBLE_BUDGET_MS + ' ms');
		const contract = await evalInPage(cdp, STATUS_EXPR);
		ok(contract && contract.pumpMode === 'worker-tty-out',
			'page reports an event-driven tty pump (pumpMode=' + (contract && contract.pumpMode) + ')');
		ok(contract && Number(contract.stallMs) > 0,
			'page reports a stall watchdog budget (' + (contract && contract.stallMs) + ' ms)');
		const wedgeHidden = await evalInPage(cdp,
			'(() => { const el = document.getElementById("wedge"); return el ? el.hidden : null; })()');
		ok(wedgeHidden === true, 'liveness notice (#wedge) exists and is hidden while healthy');

		/* Start the page-timer counter, then hide the tab. */
		await evalInPage(cdp, TICK_EXPR);
		const hidden = await hidePage(cdp, port);
		ok(hidden.vis === 'hidden', 'the page reports document.visibilityState = hidden');
		const hiddenStart = Date.now();
		log('hidden for ' + Math.round(HIDDEN_MS / 1000) + ' s, probing every ' + Math.round(PROBE_EVERY_MS / 1000) + ' s');

		/* ---- the 120 s hidden window ------------------------------------ */
		const hiddenProbes = [];
		while (Date.now() - hiddenStart < HIDDEN_MS) {
			await sleep(Math.min(PROBE_EVERY_MS, Math.max(0, HIDDEN_MS - (Date.now() - hiddenStart))));
			const at = Math.round((Date.now() - hiddenStart) / 1000);
			const r = await probe(cdp, 'hidden@' + at + 's');
			hiddenProbes.push(r);
			log('hidden@' + at + 's probe ok=' + r.ok + ' ms=' + r.ms +
				' out=' + (r.after && r.after.head) + '/' + (r.after && r.after.tail) +
				' in=' + (r.after && r.after.inHead) + '/' + (r.after && r.after.inTail) +
				' beat=' + (r.after && r.after.beat) + ' wait=' + (r.after && r.after.wait));
			ok(r.ok, 'hidden@' + at + 's: the guest ran the typed command');
			ok(r.ms <= HIDDEN_BUDGET_MS, 'hidden@' + at + 's: round trip ' + r.ms + ' ms <= ' + HIDDEN_BUDGET_MS + ' ms');
			ok(!!r.after && r.after.head === r.after.tail,
				'hidden@' + at + 's: the page drained the OUT ring (head ' + (r.after && r.after.head) + ' == tail ' + (r.after && r.after.tail) + ')');
			ok(!!r.after && r.after.inHead === r.after.inTail,
				'hidden@' + at + 's: the guest consumed the IN ring (head ' + (r.after && r.after.inHead) + ' == tail ' + (r.after && r.after.inTail) + ')');
			ok(!!r.after && !r.after.wedge, 'hidden@' + at + 's: no stall notice while the guest answers');
		}

		/* Was the tab really throttled?  A visible page's 8 ms timer would tick
		 * ~15000 times in 120 s; a throttled one ticks ~120 (1/s) or ~2 (1/min)
		 * or 0 (suspended).  If the browser did not throttle at all, the test
		 * says so instead of claiming a pass it did not earn. */
		const ticks = await evalInPage(cdp, TICKS_EXPR).catch(() => -1);
		const visibleTicks = Math.round(HIDDEN_MS / 8);
		log('page timer ticks while hidden: ' + ticks + ' (visible would be ~' + visibleTicks + ')');
		ok(ticks >= 0 && ticks < visibleTicks / 10,
			'the page timer really was throttled while hidden (' + ticks + ' ticks vs ~' + visibleTicks + ')');

		/* ---- show the tab again ----------------------------------------- */
		await showPage(cdp, hidden.targetId);
		const shown = await probe(cdp, 'shown');
		log('after activate: ok=' + shown.ok + ' ms=' + shown.ms);
		ok(shown.ok, 'after the tab is shown the guest still runs commands');
		ok(shown.ms <= VISIBLE_BUDGET_MS, 'after the tab is shown the round trip is ' + shown.ms + ' ms <= ' + VISIBLE_BUDGET_MS + ' ms');

		/* ---- timers starved on purpose -----------------------------------
		 * The hidden window above is the real-world case, but how often a
		 * browser throttles it (1/s, 1/min, not at all) depends on the
		 * browser, the profile and the phase of the moon; a budget check
		 * alone can therefore pass on a page that still depends on timers.
		 * This phase removes the ambiguity instead of arguing about it: every
		 * interval the page owns is cleared (`setInterval` ids are sequential,
		 * so clearing 1..N clears them all -- the 8 ms drain and the 200 ms
		 * backstop included).  A page whose terminal needs a timer goes
		 * completely dead here; the event-driven pump does not notice.
		 * Chromium really does stop a background tab's timers outright after a
		 * few minutes (measured: pageTicks above), so this is the same state,
		 * deterministically reached. */
		const nuked = await evalInPage(cdp, `(() => {
			const probe = setInterval(() => {}, 4);
			clearInterval(probe);
			for (let id = 1; id <= probe; id += 1) clearInterval(id);
			return probe;
		})()`);
		log('cleared every page interval (ids 1..' + nuked + ')');
		const starved1 = await probe(cdp, 'timers-starved#1');
		log('timers starved: ok=' + starved1.ok + ' ms=' + starved1.ms);
		ok(starved1.ok, 'with every page timer cleared the guest still runs a typed command');
		ok(starved1.ms <= VISIBLE_BUDGET_MS,
			'with every page timer cleared the round trip is ' + starved1.ms + ' ms <= ' + VISIBLE_BUDGET_MS + ' ms');
		ok(!!starved1.after && starved1.after.head === starved1.after.tail,
			'with every page timer cleared the OUT ring still drains (head ' +
			(starved1.after && starved1.after.head) + ' == tail ' + (starved1.after && starved1.after.tail) + ')');
		/* Steady state: repeated commands with no page timer at all. */
		await sleep(6000);
		const starved2 = await probe(cdp, 'timers-starved#2');
		log('timers starved +6 s: ok=' + starved2.ok + ' ms=' + starved2.ms);
		ok(starved2.ok, 'six seconds later, still no page timer, the guest still answers');
		ok(starved2.ms <= VISIBLE_BUDGET_MS,
			'the second timer-starved round trip is ' + starved2.ms + ' ms <= ' + VISIBLE_BUDGET_MS + ' ms');
		ok(!!starved2.after && !starved2.after.wedge,
			'no stall notice is shown while the guest keeps answering without timers');

		/* No command may have been lost: every marker we ever typed is on the
		 * screen (as output) exactly once, and every probe reported ok. */
		const text = String(await evalInPage(cdp, TERM_EXPR));
		const allProbes = [visible, ...hiddenProbes, shown, starved1, starved2];
		const missing = allProbes.filter((p) => text.split(p.marker).length - 1 < 2).map((p) => p.tag);
		ok(missing.length === 0, 'every probed command is on screen' + (missing.length ? ' (missing ' + missing.join(',') + ')' : ''));
		ok(pageErrors.length === 0, 'no page exception occurred' + (pageErrors.length ? ': ' + pageErrors[0].slice(0, 300) : ''));

		const summary = {
			dist: DIST,
			hiddenSeconds: Math.round(HIDDEN_MS / 1000),
			pageTicksWhileHidden: ticks,
			visibleMs: visible.ms,
			hiddenProbeMs: hiddenProbes.map((p) => p.ms),
			shownMs: shown.ms,
			timerStarvedMs: [starved1.ms, starved2.ms],
			probes: allProbes.length,
			probesOk: allProbes.filter((p) => p.ok).length,
			pageErrors: pageErrors.length,
		};
		const jsonOut = process.env.JSON_OUT;
		if (jsonOut) await fsp.writeFile(jsonOut, JSON.stringify(summary, null, 1));
		log('summary ' + JSON.stringify(summary));
		okCount = allProbes.filter((p) => p.ok).length;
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
		log('PASS: x64-alpine hidden-tab idle pump (' + checks + ' checks, ' + okCount + ' probes ok).');
		process.exit(0);
	}
	for (const f of failures) log('  ! ' + f);
	log('FAIL: ' + failures.length + '/' + checks + ' hidden-tab idle checks failed.');
	process.exit(1);
}

main().catch((err) => {
	console.error('[idle-hidden] fatal: ' + (err && err.stack ? err.stack : err));
	process.exit(1);
});