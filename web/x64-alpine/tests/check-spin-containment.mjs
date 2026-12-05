#!/usr/bin/env node
/*
 * check-spin-containment.mjs — what an infinite loop inside the guest does to
 * the real page.
 *
 * THE QUESTION
 *   The shipped guest is the Asyncify build, so the only place the kernel can
 *   take control back from it is a syscall boundary or a function return —
 *   `wasm-opt --asyncify` unwinds at returns only.  A guest loop that never
 *   syscalls (`while :; do :; done`) therefore never gives the page a chance to
 *   do anything on its behalf: no read(0), no tty drain, no echo, no ^C.
 *   Preemption (flat `musttail` trampoline + a 5-instruction budget check at
 *   loop back edges, `tools/x64lang/patches/preempt-sched.patch`) is built and
 *   measured in `tools/x64lang/tests/preempt/`, but that guest is NOT shipped
 *   (its fork answers ENOSYS).  This test pins what the *shipped* page really
 *   does, so a future change cannot quietly claim the problem is solved.
 *
 * MEASURED ON THIS MACHINE (headless Chromium, `web/dist`, 2026-12)
 *   case 1 — user-space spin, no syscall
 *     `IFS=; while :; do :; done` typed at the ash prompt:
 *       renderer process 101–104 % of one core, sustained;
 *       page thread healthy: the page's own 8 ms timer fired 1500× in 12 s
 *       (≈125/s) and rAF 722× (≈60/s), i.e. the HUD and DOM never froze;
 *       the guest stopped bumping WORKER_BEAT (nothing reads the tty) and a
 *       typed byte stayed in the SAB IN ring: echo 0 B, IN_TAIL unchanged;
 *       the stall notice appeared 3.55 s after that byte (wedge.seconds = 4,
 *       STALL_MS = 4000 plus the 200 ms backstop), text
 *       `客机 N 秒未读输入（M B 排队）`, and its age kept counting up;
 *       `^C` was queued and never read: IN_HEAD +1, IN_TAIL +0, echo +0,
 *       beat +0, guest output +0, and a probe command never ran (5 s);
 *       重启客机 (the HUD button next to the notice) brought the shell back
 *       in 1030 ms, and the next command answered in 83 ms.
 *   case 3 — unbounded recursion
 *     `sh -c 'f(){ f; }; f'` (child): the prompt came back 243 ms after the
 *       echo, with NO message at all — the child died with a V8
 *       `RangeError: Maximum call stack size exceeded` that the adapter turns
 *       into exit 127, so ash prints nothing.  The shell stayed alive and the
 *       next command answered in 82 ms; no page error, no #err text.
 *     `f(){ f; }; f` (pid 1, the shell itself): the page went to FAILED in
 *       154–204 ms, #err showed the RangeError stack, and the guest was gone.
 *       The stall notice was NOT offered, for two reasons: a FAILED page
 *       disarms checkLiveness() by design, and the worker still drains typed
 *       bytes into its tty host so the tty never looks unread either — the
 *       HUD's restart button stays hidden and the only user recovery is
 *       reloading the page.  Asserted as a documented gap, not as desirable
 *       behaviour.
 *   case 4 — a host-side (page thread) loop, injected from this test:
 *       a healthy 8 s window gives 1000 timer ticks and 960 rAF callbacks;
 *       with an 8 s `while (Date.now() - T < 8000) {}` on the page thread the
 *       same window gave 2 ticks and 6 rAF, and a trivial `1+1` queued behind
 *       it returned after 7603 ms.  A blocked page thread runs no timers and no
 *       message handlers, so the watchdog cannot fire, the notice cannot
 *       appear and 重启客机 cannot be clicked: nothing in the page can
 *       interrupt it.  That is a design gap and this test asserts it as one.
 *
 * ASSERTED (22 checks)
 *   1. the page boots and the shell answers a typed command;
 *   2. control: `^C` DOES work when the guest is inside read(0) (sleep 1000);
 *   3. the spin stops the guest from reading (beat age, unread bytes);
 *   4. one renderer core is saturated (≈100 %), measured from /proc;
 *   5. the page thread keeps running during the spin (8 ms timer + rAF);
 *   6. the stall notice is raised after the watchdog budget (wedge.seconds=4);
 *   7. its delay from the typed byte is inside [3.0, 8.0] s;
 *   8. the `#wedge` element is visible and names the reason (未读输入);
 *   9. the notice keeps counting up while the spin continues (HUD alive);
 *  10. `^C` is queued but never read (IN_TAIL/echo/beat/output all unchanged);
 *  11. a command typed after `^C` does not run within 4 s;
 *  12. 重启客机 brings the guest back (prompt < 15 s);
 *  13. after that restart the shell runs a typed command;
 *  14. a faulting child (`sh -c 'f(){ f; }; f'`) is contained: the shell and
 *      the guest session survive and the next command answers;
 *  15. that child's death is silent (no message on the terminal) — the honest
 *      current behaviour of the shipped (non-fault-signals) guest;
 *  16. the contained fault raised no page exception;
 *  17. pid-1 recursion is reported (FAILED + RangeError in #err), not silent;
 *  18. (documented gap) after that pid-1 death the HUD does NOT offer the
 *      restart button — a FAILED page disarms the watchdog and the worker still
 *      drains input — so recovery is a reload;
 *  19. after a reload the page is a working shell again;
 *  20. (documented limitation) a page-thread loop starves every page timer:
 *      ≤ 5 ticks in a 6 s block vs ~750 healthy, i.e. the watchdog cannot fire;
 *  21. the queued page evaluate waits out the whole block (≥ 0.8 × block);
 *  22. no page exception occurred at any point.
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
	await evalInPage(cdp, INSTALL_TIMERS);
	return { ms: Date.now() - started, st };
}

const wedgeState = `(() => {
	const el = document.getElementById('wedge');
	const txt = document.getElementById('wedge-text');
	const err = document.getElementById('err');
	return {
		hidden: el ? el.hidden : null,
		text: txt ? txt.textContent : '',
		err: err ? err.textContent : '',
		errDisplay: err ? getComputedStyle(err).display : '',
		title: document.title,
	};
})()`;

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
		log('booted in ' + boot.ms + ' ms (guestState=' + boot.st.guestState + ', pump=' + boot.st.pumpMode + ')');
		const base = await probe(cdp, 'visible-baseline');
		ok(base.ok, 'boot: the guest runs a typed command (' + base.ms + ' ms)');

		/* ---- control: ^C does work when the guest is inside read(0) ------ */
		await type(cdp, 'sleep 1000' + CR);
		await sleep(700);
		const tC = Date.now();
		await type(cdp, CTRL_C);
		let controlMs = null;
		try {
			await waitFor(cdp, TERM_EXPR,
				(t) => typeof t === 'string' && /# $/.test(String(t).slice(-20)), 8000, 'prompt after control ^C');
			controlMs = Date.now() - tC;
		} catch { controlMs = -1; }
		ok(controlMs > 0, 'control: ^C DOES interrupt a guest blocked in read(0) (prompt in ' + controlMs + ' ms)');

		/* =================== CASE 1: a user-space spin, no syscall ======== */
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
		let beatFrozenAt = null;
		const samples = [];
		while (Date.now() - byteAt < 9000) {
			const s = await status(cdp);
			if (s) {
				if (beatLast === null) beatLast = s.workerBeat;
				else if (s.workerBeat !== beatLast) { beatLast = s.workerBeat; beatFrozenAt = Date.now(); }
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

		/* ---- ^C into the spinning guest -------------------------------- */
		const beforeC = await status(cdp);
		await type(cdp, CTRL_C);
		await sleep(1500);
		const afterC = await status(cdp);
		const dIn = afterC.inHead - beforeC.inHead;
		const dTail = afterC.inTail - beforeC.inTail;
		const dEcho = afterC.ttyEchoBytes - beforeC.ttyEchoBytes;
		const dBeat = afterC.workerBeat - beforeC.workerBeat;
		const dOut = afterC.guestOutBytes - beforeC.guestOutBytes;
		log('^C: inHead+' + dIn + ' inTail+' + dTail + ' echo+' + dEcho + ' beat+' + dBeat + ' out+' + dOut);
		ok(dIn >= 1 && dTail === 0 && dEcho === 0 && dBeat === 0 && dOut === 0,
			'^C is queued but never read (inHead +' + dIn + ', inTail +' + dTail + ', echo +' + dEcho +
			', beat +' + dBeat + ', guest out +' + dOut + ')');
		const afterCtrlC = await probe(cdp, 'after-ctrl-c', PROBE_TIMEOUT_MS);
		ok(!afterCtrlC.ok, 'a command typed after ^C does not run (no reply in ' + PROBE_TIMEOUT_MS + ' ms)');

		/* ---- recovery: 重启客机 ------------------------------------------ */
		const restartAt = Date.now();
		await evalInPage(cdp, 'document.getElementById("wedge-restart").click()');
		let restartOk = false;
		try {
			await waitFor(cdp, STATUS_EXPR, (s) => s && s.guestState === 1 && s.worker === true, 60000, 'restarted guest');
			await waitFor(cdp, TERM_EXPR, (t) => typeof t === 'string' && t.includes('# '), 60000, 'restarted prompt');
			restartOk = true;
		} catch (err) { log('restart failed: ' + (err.message || err)); }
		const restartMs = Date.now() - restartAt;
		await evalInPage(cdp, INSTALL_TIMERS);
		const afterRestart = restartOk ? await probe(cdp, 'after-restart', 9000) : { ok: false, ms: -1 };
		log('restart: prompt in ' + restartMs + ' ms, probe=' + afterRestart.ok + '/' + afterRestart.ms + ' ms');
		ok(restartOk && restartMs < 15000, '重启客机 brings the guest back (' + restartMs + ' ms < 15000 ms)');
		ok(afterRestart.ok, 'after the restart the shell runs a typed command (' + afterRestart.ms + ' ms)');

		/* =================== CASE 3: unbounded recursion ================== */
		await bootPage(cdp, server.url, 'recursion');
		const baseText = String(await termText(cdp));
		const childLine = "sh -c 'f(){ f; }; f'";
		await type(cdp, childLine + CR);
		const recAt = Date.now();
		let recText = '';
		let promptBackMs = null;
		while (Date.now() - recAt < 20000) {
			recText = String(await termText(cdp));
			const after = recText.slice(Math.max(0, recText.lastIndexOf(childLine)));
			if (recText.split(childLine).length - 1 >= 1 && /# $/.test(after.slice(-20))) {
				promptBackMs = Date.now() - recAt;
				break;
			}
			await sleep(120);
		}
		const recDelta = recText.slice(baseText.length - 20);
		const shellProbe = await probe(cdp, 'after-recursion', 9000);
		const recStatus = await status(cdp);
		log('recursion (child): prompt back in ' + promptBackMs + ' ms, delta=' + JSON.stringify(recDelta.slice(-120)) +
			', shell probe=' + shellProbe.ok + '/' + shellProbe.ms + ', state=' + (recStatus && recStatus.state));
		ok(promptBackMs !== null && shellProbe.ok,
			'a faulting child recursion is contained: the shell survives and answers (' +
			promptBackMs + ' ms to prompt, probe ' + shellProbe.ms + ' ms)');
		ok(!/Segmentation fault|Illegal instruction|Bus error|Floating point/.test(recDelta),
			'the child death is silent today: ash prints no signal message (shipped guest has no fault-signals engine)');
		ok(!pageErrors.length, 'the contained fault raised no page exception');

		/* ---- pid 1 (the shell itself) recursing ------------------------- */
		const shellRecAt = Date.now();
		await type(cdp, 'f(){ f; }; f' + CR);
		let died = null;
		while (Date.now() - shellRecAt < 15000) {
			const s = await status(cdp);
			if (s && (s.state === 'FAILED' || s.state === 'DONE')) { died = { state: s.state, ms: Date.now() - shellRecAt }; break; }
			await sleep(150);
		}
		const diedUi = await evalInPage(cdp, wedgeState).catch(() => null);
		log('recursion (pid 1): ' + JSON.stringify(died) + ' err=' + JSON.stringify(String(diedUi && diedUi.err).slice(0, 120)));
		ok(died !== null && died.state === 'FAILED' && /Maximum call stack size exceeded|RangeError/.test(String(diedUi && diedUi.err)),
			'pid-1 recursion is reported instead of swallowed (state ' + (died && died.state) + ' in ' +
			(died && died.ms) + ' ms, #err names the RangeError)');
		/* The gap, two mechanisms deep: (a) the page state is FAILED and
		 * checkLiveness() is disarmed for a finished page by design, and (b) the
		 * worker still drains typed bytes into its tty host, so the tty never
		 * looks "unread" either.  The HUD therefore offers no restart button and
		 * a reload is the only user recovery.  Asserted as the current,
		 * documented limitation, not as desirable behaviour. */
		await type(cdp, 'echo GAP' + CR);
		await sleep(5200);
		const gapUi = await evalInPage(cdp, wedgeState).catch(() => null);
		const gapStatus = await status(cdp);
		log('after pid-1 death: wedge=' + JSON.stringify(gapUi && { hidden: gapUi.hidden, text: gapUi.text }) +
			' unread=' + (gapStatus && gapStatus.unreadInput));
		ok(gapUi && gapUi.hidden === true,
			'(documented gap) after a pid-1 guest death the HUD offers no restart button ' +
			'(#wedge hidden: a FAILED page disarms the watchdog, and the worker still drains input) — a reload is the only recovery');
		const reloaded = await bootPage(cdp, server.url, 'reload');
		const reloadProbe = await probe(cdp, 'after-reload', 9000);
		ok(reloadProbe.ok, 'a reload recovers: a fresh shell runs a typed command (' + reloadProbe.ms + ' ms, boot ' + reloaded.ms + ' ms)');

		/* =================== CASE 4: a host (page thread) loop ============ */
		await evalInPage(cdp, STOP_TIMERS);
		await evalInPage(cdp, INSTALL_TIMERS);
		const healthy0 = await evalInPage(cdp, TIMERS_EXPR);
		await sleep(2000);
		const healthy1 = await evalInPage(cdp, TIMERS_EXPR);
		const healthyTicks = healthy1.ticks - healthy0.ticks;
		log('case4: healthy 2 s window -> ' + healthyTicks + ' ticks, rAF ' + (healthy1.raf - healthy0.raf));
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
		await loopDone.catch(() => { /* reported through the counters */ });
		const afterLoop = await evalInPage(cdp, TIMERS_EXPR);
		const blockTicks = afterLoop.ticks - beforeLoop.ticks;
		log('case4: page-thread block ' + HOST_LOOP_MS + ' ms -> ' + blockTicks + ' timer ticks, queued 1+1 = ' + queuedMs + ' ms');
		ok(queuedValue === 2 && queuedMs >= HOST_LOOP_MS * 0.8,
			'a page-thread loop blocks everything else on that thread (a queued 1+1 took ' + queuedMs +
			' ms of the ' + HOST_LOOP_MS + ' ms block)');
		ok(blockTicks <= 5,
			'(documented limitation) no page timer can fire while that thread loops (' + blockTicks +
			' ticks during the block vs ~' + Math.round(healthyTicks * (HOST_LOOP_MS / 2000)) + ' healthy), so the stall watchdog cannot fire either');

		ok(pageErrors.length === 0, 'no page exception occurred' + (pageErrors.length ? ': ' + pageErrors[0].slice(0, 300) : ''));

		const summary = {
			dist: DIST,
			bootMs: boot.ms,
			idleCpu,
			spinCpu,
			spinTimerTicks: timers && timers.ticks,
			spinSeconds: +(spinElapsed / 1000).toFixed(1),
			noticeDelayMs: wedgeAt && wedgeAt.atMs,
			noticeSeconds: wedgeAt && wedgeAt.secs,
			ctrlC: { dInHead: dIn, dInTail: dTail, dEcho: dEcho, dBeat: dBeat, dOut },
			restartMs,
			childRecursionPromptMs: promptBackMs,
			pid1Recursion: died,
			hostLoop: { injectedMs: HOST_LOOP_MS, blockTicks, queuedEvalMs: queuedMs },
			pageErrors: pageErrors.length,
		};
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