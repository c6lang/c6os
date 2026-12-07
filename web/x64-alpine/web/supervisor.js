/*
 * supervisor.js — the liveness watchdog on its own thread.
 *
 * WHY THIS THREAD EXISTS
 *   The page's stall watchdog (page.js checkLiveness) lives on the page's main
 *   thread, and so does everything the user could use to react: the notice, the
 *   restart button, the timers, the message handlers.  A synchronous loop on
 *   that thread therefore stops the observer and the observed at the same time:
 *   measured with `check-spin-containment.mjs`, an injected 6-8 s page-thread
 *   loop ran no timer at all, so nothing in the page could notice or report it.
 *
 *   This Worker is that observer, on a different thread:
 *     - it owns (or is handed) the tty SAB, so it can read WORKER_BEAT, the IN
 *       ring heads and page-visible counters without asking the page;
 *     - the page pings it from its existing 200 ms pump backstop, so "the page
 *       thread has not run for N ms" is measurable from the outside;
 *     - it creates and owns the guest Worker, so it can `terminate()` it;
 *     - it posts one `supervisor-event` per episode, which the page surfaces in
 *       the HUD when it runs again (a message task queued while the page was
 *       blocked is delivered the moment it unblocks).
 *
 * WHAT IT DOES NOT DO
 *   It never restarts the guest on its own.  A stalled guest may be a
 *   long-running command the user is willing to wait for, and the page cannot
 *   ask for consent while its own thread is wedged.  So the supervisor records
 *   the episode, tells the page, and *asks* for a restart
 *   (`supervisor-restart-request`); the page shows the notice and the
 *   重启客机 button (the user's consent) or escalates on a ^C the guest could
 *   not consume.  The only automatic action it takes is the one the page
 *   explicitly asks for (`guest-stop`).
 *
 * PROTOCOL (page -> here)
 *   { type:'watch', sab, ctrlInts, stallMs, pageSilentMs, sampleMs, state,
 *     guestAlive }            start observing; the SAB is shared, not copied
 *   { type:'page-beat' }      the page thread is alive (its pump backstop)
 *   { type:'state', state, guestAlive }   page-side run state changed
 *   { type:'visibility', hidden }        background tab: do not judge silence
 *   { type:'guest-start', message }      create the guest Worker and start it
 *   { type:'guest-post', message }       forward one message to the guest
 *   { type:'guest-stop' }                terminate the guest Worker
 *   { type:'probe' }          answer with {type:'supervisor-state', ...}
 *   { type:'stop' }           stop observing and terminate the guest
 *
 * HERE -> page
 *   { type:'supervisor-ready', sampleMs, stallMs, pageSilentMs }
 *   { type:'guest-message', data, epoch }  one guest -> page message
 *   { type:'guest-error', message, epoch } a guest Worker failed
 *   { type:'guest-stopped', epoch, reason }
 *   { type:'supervisor-event', event }     one measured episode (see note())
 *   { type:'supervisor-restart-request', event }
 *   { type:'supervisor-state', ... }       answer to `probe`
 */
import { TTY_INDEX as I, attachTtyViews } from './tty-layout.mjs';

/* The page starts this Worker with its own build id in the module URL
 * (`new Worker(new URL('./supervisor.js?v=<build>'))`, see BUILD in page.js).
 * The guest Worker created below must be that same build: worker.js has a
 * fixed name and GitHub Pages caches a same-named asset for ~10 minutes, so
 * without the query string a deploy could pair a fresh page with cached guest
 * code -- which is exactly the "deployed but nothing changed" symptom.  A
 * query string is a cache key, not a file name.
 *
 * When this module is loaded without a version (a static serve of the source
 * tree, a test that imports it) the suffix is empty and every URL is exactly
 * what it was before. */
const BUILD_SUFFIX = (() => {
	try {
		const v = new URL(import.meta.url).searchParams.get('v');
		return v ? '?v=' + encodeURIComponent(v) : '';
	} catch (_) {
		return '';
	}
})();

/* The episode list is bounded: this runs for the life of the page and only the
 * recent history is interesting to the HUD/tests. */
const MAX_EVENTS = 32;
const DEFAULTS = Object.freeze({
	sampleMs: 250,
	/* The page's own budget (page.js STALL_MS); the supervisor uses the same
	 * number so both observers agree on what "stalled" means. */
	stallMs: 4000,
	/* The page pings every 200 ms from its existing pump backstop.  Three
	 * missed pings mean the thread has not run for 1.5 s: it is blocked, not
	 * slow. */
	pageSilentMs: 1500,
});

let cfg = { ...DEFAULTS };
let ctrl = null;
let timer = 0;
let running = false;

/* Page liveness, measured here. */
let pageBeatAt = 0;
let pageBeats = 0;
let pageHidden = false;
let pageStall = null;      /* { since, detectedAt } while the page is silent */

/* Guest liveness, read straight out of the SAB. */
let guestState = 'BOOT';   /* page-reported: STARTING / RUNNING / DONE / FAILED */
let guestAlive = false;    /* the page has a guest Worker for this epoch */
let lastBeat = -1;
let lastBeatAt = 0;
let guestStall = null;     /* { since, detectedAt, unread, whilePageBlocked } */

let events = [];
let device = null;         /* the guest Worker this supervisor owns */
let epoch = 0;
let startMessage = null;   /* kept only for the probe/restart diagnostic */

const post = (message) => self.postMessage(message);
const nowMs = () => Date.now();

function emit(event) {
	events.push(event);
	if (events.length > MAX_EVENTS) events.shift();
	post({ type: 'supervisor-event', event });
}

/* ---- guest Worker ownership -------------------------------------------- */
/* Transfer list for one message: the only transferable the page ever sends is
 * the uploaded firmware bytes (worker.js takes ownership of them). */
function transfersOf(message) {
	const list = [];
	if (message && message.imageFirmwareBytes) list.push(message.imageFirmwareBytes);
	return list;
}

function ensureGuest() {
	if (device) return device;
	epoch += 1;
	const mine = epoch;
	device = new Worker(new URL('./worker.js' + BUILD_SUFFIX, import.meta.url), {
		type: 'module',
		name: 'c6os-guest',
	});
	device.onmessage = (event) => {
		if (mine !== epoch) return;
		post({ type: 'guest-message', data: event.data, epoch: mine });
	};
	device.onerror = (event) => {
		if (typeof event.preventDefault === 'function') event.preventDefault();
		if (mine !== epoch) return;
		post({
			type: 'guest-error',
			message: String((event && event.message) || 'worker error'),
			filename: event && event.filename ? event.filename : '',
			lineno: event && event.lineno ? event.lineno : 0,
			epoch: mine,
		});
	};
	device.onmessageerror = () => {
		if (mine !== epoch) return;
		post({ type: 'guest-error', message: 'worker message could not be deserialized', epoch: mine });
	};
	return device;
}

function stopGuest(reason) {
	if (!device) return;
	const mine = epoch;
	try { device.postMessage({ type: 'close' }); } catch { /* already gone */ }
	try { device.terminate(); } catch { /* already gone */ }
	device = null;
	epoch += 1;
	guestAlive = false;
	post({ type: 'guest-stopped', epoch: mine, reason: String(reason || 'stop') });
}

/* ---- sampling ----------------------------------------------------------- */
/* One pass over the SAB plus the page heartbeat.  Cheap by construction: five
 * Atomics.loads and two compares when everything is healthy. */
function sample() {
	if (!running || !ctrl) return;
	const now = nowMs();

	const beat = Atomics.load(ctrl, I.WORKER_BEAT);
	if (beat !== lastBeat) {
		lastBeat = beat;
		lastBeatAt = now;
	}
	const inHead = Atomics.load(ctrl, I.IN_HEAD);
	const inTail = Atomics.load(ctrl, I.IN_TAIL);
	const unread = Math.max(0, inHead - inTail);
	const beatAgeMs = lastBeatAt ? now - lastBeatAt : 0;
	const pageSilentMs = pageBeatAt ? now - pageBeatAt : 0;
	/* The SAB's own run state, not the page's label: page.js keeps its HUD
	 * state at STARTING until the guest exits, while GUEST_STATE is 1 exactly
	 * while the guest program is running.  "Stalled" only means something for
	 * a guest that is supposed to be running. */
	const guestRunning = Atomics.load(ctrl, I.GUEST_STATE) === 1;

	/* (1) The page thread has not run for longer than three pump intervals.
	 * This is what the page itself cannot report: it is the blocked thread. */
	if (!pageHidden && pageBeatAt > 0 && pageSilentMs >= cfg.pageSilentMs) {
		if (!pageStall) {
			pageStall = { since: pageBeatAt, detectedAt: now };
			/* Ask the page to consider recovery *after* it can run again; the
			 * page owns the restart because it owns the boot arguments. */
		}
	}

	/* (2) A guest that stopped reading while the page was silent: the page's
	 * own watchdog cannot have run, so this observation exists only here. */
	const guestStalled = guestAlive && guestRunning &&
		unread > 0 && beatAgeMs >= cfg.stallMs;
	if (guestStalled) {
		if (!guestStall) {
			guestStall = {
				since: lastBeatAt,
				detectedAt: now,
				unread,
				beatAgeMs,
				whilePageBlocked: pageStall !== null,
			};
		} else {
			guestStall.unread = unread;
			guestStall.beatAgeMs = beatAgeMs;
			if (pageStall) guestStall.whilePageBlocked = true;
		}
	} else if (guestStall) {
		emit({
			kind: 'guest-stall',
			since: guestStall.since,
			detectedAt: guestStall.detectedAt,
			endedAt: now,
			seconds: Math.round((now - guestStall.since) / 1000),
			unread: guestStall.unread,
			whilePageBlocked: guestStall.whilePageBlocked,
		});
		guestStall = null;
	}
}

function closePageStall(now) {
	if (!pageStall) return;
	const blockedMs = Math.max(0, now - pageStall.since);
	const event = {
		kind: 'page-unresponsive',
		since: pageStall.since,
		detectedAt: pageStall.detectedAt,
		endedAt: now,
		blockedMs,
		seconds: Math.round(blockedMs / 100) / 10,
		/* Was the guest also stuck (unread input, frozen beat) while the page
		 * could not watch?  Then the page's own notice was produced late, and
		 * this record is the only honest statement about the window. */
		guestStalled: guestStall
			? { unread: guestStall.unread, beatAgeMs: guestStall.beatAgeMs }
			: null,
	};
	pageStall = null;
	emit(event);
	if (event.guestStalled) {
		post({ type: 'supervisor-restart-request', event });
	}
}

function stateSnapshot() {
	let beatAgeMs = 0;
	let unread = 0;
	let outPending = 0;
	if (ctrl) {
		const now = nowMs();
		beatAgeMs = lastBeatAt ? now - lastBeatAt : 0;
		unread = Math.max(0, Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
		outPending = Math.max(0, Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
	}
	return {
		type: 'supervisor-state',
		running,
		sampleMs: cfg.sampleMs,
		stallMs: cfg.stallMs,
		pageSilentMs: cfg.pageSilentMs,
		pageBeats,
		pageBeatAgeMs: pageBeatAt ? nowMs() - pageBeatAt : null,
		pageHidden,
		pageStalled: pageStall !== null,
		guestState,
		guestAlive,
		guestWorker: device !== null,
		epoch,
		beatAgeMs,
		unread,
		outPending,
		guestStalled: guestStall !== null,
		events: events.slice(),
	};
}

function start(options) {
	if (timer) { clearInterval(timer); timer = 0; }
	running = false;
	ctrl = null;
	try {
		const sab = options.sab;
		if (sab) {
			const views = attachTtyViews(sab);
			ctrl = views.ctrl;
		}
	} catch (err) {
		post({ type: 'supervisor-error', message: 'cannot attach the tty SAB: ' + String((err && err.message) || err) });
		return;
	}
	cfg = {
		sampleMs: clampMs(options.sampleMs, 100, 5000, DEFAULTS.sampleMs),
		stallMs: clampMs(options.stallMs, 500, 60000, DEFAULTS.stallMs),
		pageSilentMs: clampMs(options.pageSilentMs, 400, 60000, DEFAULTS.pageSilentMs),
	};
	guestState = typeof options.state === 'string' ? options.state : 'BOOT';
	guestAlive = options.guestAlive === true;
	lastBeat = ctrl ? Atomics.load(ctrl, I.WORKER_BEAT) : -1;
	lastBeatAt = nowMs();
	pageBeatAt = 0;
	pageBeats = 0;
	pageHidden = false;
	pageStall = null;
	guestStall = null;
	events = [];
	running = true;
	timer = setInterval(sample, cfg.sampleMs);
	/* A Worker timer is not throttled while the page is visible; in a hidden
	 * tab it is (see page.js's own rules), which is why the page sends
	 * `visibility` and silence is only judged while visible. */
	post({
		type: 'supervisor-ready',
		sampleMs: cfg.sampleMs,
		stallMs: cfg.stallMs,
		pageSilentMs: cfg.pageSilentMs,
	});
}

function clampMs(value, lo, hi, fallback) {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return fallback;
	return Math.max(lo, Math.min(hi, Math.round(n)));
}

self.onmessage = (event) => {
	const message = event.data;
	if (!message || typeof message !== 'object') return;
	try {
		switch (message.type) {
			case 'watch':
				start(message);
				return;
			case 'page-beat': {
				const now = nowMs();
				pageBeatAt = now;
				pageBeats += 1;
				/* The page is running again: close (and report) the window in
				 * which it could not.  This is the event the page surfaces. */
				closePageStall(now);
				return;
			}
			case 'state':
				guestState = typeof message.state === 'string' ? message.state : guestState;
				if (typeof message.guestAlive === 'boolean') guestAlive = message.guestAlive;
				return;
			case 'visibility':
				pageHidden = message.hidden === true;
				/* A hidden tab is not a blocked thread: whatever the silence
				 * was, it must not be reported as an unresponsive page. */
				if (pageHidden) pageStall = null;
				else pageBeatAt = nowMs();
				return;
			case 'guest-start': {
				const msg = message.message;
				if (!msg || typeof msg !== 'object') return;
				startMessage = { type: msg.type, sab: !!msg.sab, hostSab: !!msg.hostSab };
				const worker = ensureGuest();
				guestAlive = true;
				guestState = 'STARTING';
				worker.postMessage(msg, transfersOf(msg));
				return;
			}
			case 'guest-post': {
				if (!device) return;
				const msg = message.message;
				if (!msg || typeof msg !== 'object') return;
				device.postMessage(msg, transfersOf(msg));
				return;
			}
			case 'guest-stop':
				stopGuest(message.reason || 'page request');
				return;
			case 'probe':
				post(stateSnapshot());
				return;
			case 'snapshot':
				post(stateSnapshot());
				return;
			case 'stop':
				if (timer) { clearInterval(timer); timer = 0; }
				running = false;
				stopGuest('supervisor stop');
				ctrl = null;
				return;
			default:
				return;
		}
	} catch (err) {
		post({ type: 'supervisor-error', message: String((err && err.message) || err) });
	}
};

/* A worker that fails to start at all must be visible, not silent. */
self.onerror = (event) => {
	post({ type: 'supervisor-error', message: String((event && event.message) || 'supervisor error') });
};
