/*
 * Page driver for the wasm-alpine browser TTY.
 *
 *   xterm.js  <->  page line editor  ->  SAB input ring  ->  alpine-worker
 *
 * The guest's std fd is a fake tty: TCSETS returns ENOTTY, so ash does NOT
 * echo what it reads and the page owns line editing.  The Worker's TTY layer
 * still implements the one line-discipline action that must not become data:
 * VINTR (0x03) is consumed and delivered as a real SIGINT to the foreground
 * guest process.  Keyboard input is handled by a page-side line buffer first
 * (local echo, erase, history, Enter), and only complete lines are pushed
 * into the input ring where the Worker's guest fd 0 blocks in Atomics.wait.
 * Guest fd 1/2 bytes are drained from the output ring into xterm, and the page
 * acknowledges the tail so a fast guest can never overrun the ring.  Resize
 * writes columns/rows into the SAB control block, where the Worker's
 * process.stdout.columns getter and the TIOCGWINSZ ioctl read them.
 *
 * Local echo is terminal UI, not fabricated guest output:
 *   termText()/guestText() -> only bytes actually received from the guest
 *   screenText()           -> what the terminal displays (local echo + guest)
 *   localEchoText()        -> raw local writes, for diagnostics
 *
 * Liveness watchdog
 *   Wasm has no preemption: a guest loop with no import call returns to this
 *   thread never, so the Worker can wedge while the page stays healthy.  The
 *   page does not guess from CPU; it reads the SAB.  Typed bytes that are
 *   still queued while WORKER_BEAT has been frozen for STALL_MS mean nothing
 *   is reading this terminal (a long silent computation and a wedged Worker
 *   look the same by design).  It then says so in the HUD with the queued
 *   byte count and a live age, and offers 重启客机 (worker.terminate() + a
 *   fresh Worker).  It never kills on its own: the notice is the user's
 *   decision to make.  The same notice carries a FAILED guest, because a dead
 *   process tree is exactly when the restart control has to be reachable.
 *
 * With an instrumented image (entry-worker rewrites every loop back edge to
 * call env.__budget) the page can also kill the ONE process that is spinning:
 * wedge-kill / ^C-while-wedged sets KILL_REQ in the SAB, the guest's own
 * budget check throws, that process dies with SIGKILL/137 and the shell that
 * started it keeps running.  Without instrumentation nothing consumes that
 * word, so the page says so and falls back to 重启客机.
 *
 * window.__ALPINE is the headless acceptance surface:
 *   termText()  -> everything actually received from the guest
 *   screenText()-> rendered terminal text, including the page's local echo
 *   type(text)  -> feed text through the same line editor (CR enters a line)
 *   status()    -> plain-object snapshot (worker stages, image, counters, errors,
 *                  watchdog: workerBeat/beatAgeMs/unreadInput/stallMs/wedge,
 *                  budget: budgetPath/budgetLoops/budgetSpent/killRequests)
 *   kill()      -> the HUD's 杀掉卡住的进程 action (KILL_REQ, kills one process)
 *   restart()   -> the same terminate + restart the HUD button performs
 *   resize(), focus(), close()
 */
import {
	TTY_LAYOUT,
	TTY_INDEX as I,
	attachTtyViews,
	createTtySab,
} from './tty-layout.mjs?v=15';

(() => {
	'use strict';

	/*
	 * Bump this with any page/Worker behaviour change.  GitHub Pages caches
	 * same-named assets for 10 minutes, so a new page must never reuse an
	 * older Worker URL: the query string is a cache key, not decoration.
	 * index.html must load alpine-page.js?v=<this value>, the page imports
	 * tty-layout.mjs, starts the TTY Worker and the nested net Worker with
	 * the same version.
	 */
	const ASSET_VERSION = '15';

	const enc = new TextEncoder();
	const decoder = new TextDecoder('utf-8');
	const MAX_TRANSCRIPT = 1024 * 1024;
	const MAX_LOCAL_ECHO = 64 * 1024;
	const MAX_HISTORY = 200;
	const SCREEN_LINES = 600;
	/*
	 * How long a typed, unconsumed byte may wait before the page says the tty
	 * is not being read.  Same budget as web/x64-alpine/web/page.js (measured
	 * there): long enough that a command's own output never trips it, short
	 * enough that a user who typed something finds out in one breath.
	 */
	const STALL_MS = 4000;
	/* The pump is event-driven (the Worker's `tty-out` message).  This timer
	 * is only a backstop for a lost wake, a queued-input flush and the
	 * watchdog age; it is the same 200 ms web/x64-alpine uses, and unlike the
	 * old 8 ms drain it is not the thing that keeps the terminal alive. */
	const PUMP_MS = 200;

	/*
	 * The guest owns PS1.  The Worker sets PS1='${PWD} # ' and ash re-expands
	 * it with ASH_EXPAND_PRMT, so the prompt follows the real guest cwd:
	 * "/home/user #", "/home #", "/ #".  Accept "~" too so a future HOME
	 * abbreviation keeps working; never require the old hardcoded "/ #".
	 */
	const PROMPT_LINE_RE = /^(?:\/|~)[^\n]* #\s*$/;
	const PROMPT_ANY_RE = /^(?:\/|~)[^\n]* #\s*$/m;

	/* The 48 BusyBox applets shipped in the wasm image (build.mjs APPLETS). */
	const APPLETS = [
		'ash', 'awk', 'cat', 'clear', 'cut', 'date', 'df', 'dmesg', 'du', 'echo',
		'env', 'false', 'find', 'free', 'grep', 'gzip', 'head', 'ifconfig', 'kill',
		'less', 'ls', 'mkdir', 'mount', 'nc', 'nslookup', 'ping', 'printf', 'ps',
		'pwd', 'rm', 'sed', 'sh', 'sleep', 'sort', 'stat', 'tail', 'tar', 'top',
		'touch', 'tr', 'true', 'uname', 'uptime', 'vi', 'wc', 'wget', 'which',
		'xargs',
	];

	/*
	 * Commands that are not BusyBox applets but really exist in this image or
	 * are provided by the page itself.  apk/curl are real guest executables;
	 * busybox is the dispatcher; help/clear are page-local UI (they never
	 * reach the guest), so completing them never fabricates guest output.
	 */
	const EXTRA_COMMANDS = ['apk', 'busybox', 'curl', 'help', 'clear'];

	/*
	 * Static fallback for Tab completion when ./image.json cannot be fetched.
	 * It mirrors the directories/files generated by build-image.sh plus the
	 * known applet symlinks, so completion still works from a static host.
	 */
	const FALLBACK_DIRS = [
		'/', '/bin', '/dev', '/etc', '/etc/apk', '/home', '/home/user',
		'/lib', '/lib/apk', '/lib/apk/db', '/proc', '/repo', '/repo/wasm',
		'/repo/wasm/wasm32', '/root', '/sbin', '/tmp', '/usr', '/usr/bin',
		'/var', '/var/cache', '/var/cache/apk', '/var/tmp',
	];
	const FALLBACK_FILES = [
		'/bin/busybox', '/bin/make', '/usr/bin/apk', '/usr/bin/curl',
		'/etc/profile', '/etc/passwd', '/etc/hostname', '/etc/hosts',
		'/etc/resolv.conf', '/etc/apk/arch', '/etc/apk/world',
		'/etc/apk/repositories', '/lib/apk/db/installed',
		'/lib/apk/db/triggers', '/lib/apk/db/lock',
		'/lib/apk/db/scripts.tar', '/dev/null', '/dev/random',
		'/dev/urandom', '/repo/wasm/wasm32/APKINDEX.tar.gz',
		'/repo/wasm/wasm32/hello-1.0-r0.apk',
	];
	for (const applet of APPLETS) FALLBACK_FILES.push('/bin/' + applet);

	/* Guest cwd for relative Tab completion, learned from real prompt lines. */
	let guestCwd = '/home/user';
	let promptTail = '';
	const completionPaths = new Set(FALLBACK_FILES);
	const completionDirs = new Set(FALLBACK_DIRS);
	let completionReady = false;
	let completionSource = 'static-fallback';
	let completionError = '';

	const banner = document.getElementById('banner');
	const errBox = document.getElementById('err');
	const kvCols = document.getElementById('kv-cols');
	const kvRows = document.getElementById('kv-rows');
	const kvBytes = document.getElementById('kv-bytes');
	const kvStage = document.getElementById('kv-stage');
	const termEl = document.getElementById('term');
	const relayInput = document.getElementById('relay-input');
	const relaySave = document.getElementById('relay-save');
	const netState = document.getElementById('net-state');
	/* Liveness notice: the only control the page offers when the tty is not
	 * being consumed (see checkLiveness) or the guest is already gone. */
	const wedgeEl = document.getElementById('wedge');
	const wedgeTextEl = document.getElementById('wedge-text');
	const wedgeRestartBtn = document.getElementById('wedge-restart');
	const wedgeKillBtn = document.getElementById('wedge-kill');

	/*
	 * Network configuration comes from the URL query, from localStorage (the
	 * settings field above the terminal) and from the build-time page
	 * defaults in config.js.  Nothing secret is embedded here: the relay is a
	 * plain URL, and an empty value means "no external TCP".  DNS-over-HTTPS
	 * still works without a relay, so nslookup is answered by the Worker
	 * rather than faked in the guest.  ?doh= (comma separated) selects
	 * endpoints; an empty ?doh= disables DoH; an absent parameter keeps the
	 * Cloudflare default.
	 */
	const RELAY_STORAGE_KEY = 'wasm-alpine-relay';
	const query = new URLSearchParams(location.search);
	function storedRelay() {
		try {
			return localStorage.getItem(RELAY_STORAGE_KEY) || '';
		} catch {
			return ''; // private mode: the query parameter still works
		}
	}
	/* Build-time default (the site's generated config.js).  It is only a
	 * fallback: the deployed site may preset the public relay, but the
	 * user's ?relay= and saved setting always win, and no relay URL is
	 * committed with the page. */
	function defaultRelay() {
		return String(window.__B3_DEFAULTS__?.relayUrl || '');
	}
	/* A relay may be configured as http(s):// (a plain reverse proxy); the
	 * Worker needs the WebSocket scheme.  ws:/wss: pass through, and any
	 * other value is left alone so a typo becomes a clean invalid-URL error
	 * from the net worker instead of a silently rewritten URL. */
	function normalizeRelayUrl(value) {
		const url = String(value === undefined || value === null ? '' : value).trim();
		if (/^https:\/\//i.test(url)) return 'wss://' + url.slice('https://'.length);
		if (/^http:\/\//i.test(url)) return 'ws://' + url.slice('http://'.length);
		return url;
	}
	/* Precedence: an explicit ?relay= wins (an explicitly empty one disables
	 * networking for this load), then the saved relay, then config.js.  Do
	 * not use `get('relay') || ...`: that would resurrect a saved or preset
	 * relay after the user deliberately cleared the query parameter. */
	function pageRelayUrl() {
		const param = query.get('relay');
		if (param !== null) return normalizeRelayUrl(param);
		const saved = storedRelay();
		if (saved) return normalizeRelayUrl(saved);
		return normalizeRelayUrl(defaultRelay());
	}
	function netConfigFromPage() {
		const dohParam = query.get('doh');
		return {
			relayUrl: pageRelayUrl(),
			dohEndpoints: dohParam === null ? undefined
				: String(dohParam).split(',').map((item) => item.trim()).filter(Boolean),
		};
	}
	const netConfig = netConfigFromPage();

	const status = {
		state: 'BOOT',
		worker: false,
		assetVersion: ASSET_VERSION,
		workerUrl: 'alpine-worker.bundle.js?v=' + ASSET_VERSION,
		pageUrl: location.href,
		userAgent: navigator.userAgent,
		crossOriginIsolated: window.crossOriginIsolated === true,
		sabAvailable: typeof SharedArrayBuffer === 'function',
		cols: 100,
		rows: 30,
		termBytes: 0,
		promptSeen: false,
		stage: 'boot',
		cwd: guestCwd,
		completion: {
			ready: completionReady,
			source: completionSource,
			paths: completionPaths.size,
			error: completionError || null,
		},
		workerLog: [],
		error: null,
		localEchoBytes: 0,
		submittedLines: 0,
		helpCount: 0,
		/* Liveness/watchdog snapshot.  `wedge` is non-null only while typed
		 * bytes are queued and the Worker beat is frozen; `guestFault` records
		 * why the guest process tree is gone (so FAILED still offers 重启). */
		wedge: null,
		guestFault: null,
		/* H1 loop-back-edge budget.  budgetPath is what the Worker actually
		 * did: 'instrumented' (every wasm binary rewritten, a kill request is
		 * honoured), 'fallback' (the rewriter refused a module: only the tty
		 * watchdog covers this session) or null while booting. */
		budgetPath: null,
		budgetLoops: 0,
		budgetModules: [],
		budgetFailures: [],
		budgetWarning: null,
		budgetInstallMs: 0,
		/* Live SAB word + page-side count of kill requests.  budgetSpent is
		 * read in status() straight from the shared buffer, so it is honest
		 * even while no Worker message can arrive. */
		budgetSpent: 0,
		killRequests: 0,
		stallMs: STALL_MS,
		netConfig,
		netBridge: null,
		net: null,
	};

	// Settings UI: save the relay, then reload so the Worker starts with it.
	if (relayInput) relayInput.value = netConfig.relayUrl;
	if (netState) {
		netState.textContent = netConfig.relayUrl
			? 'network: relay ' + netConfig.relayUrl
			: 'network: no relay yet (external TCP will report an error)';
	}
	if (relaySave && relayInput) {
		relaySave.addEventListener('click', () => {
			const value = String(relayInput.value || '').trim();
			try {
				if (value) localStorage.setItem(RELAY_STORAGE_KEY, value);
				else localStorage.removeItem(RELAY_STORAGE_KEY);
			} catch {
				// Storage can be unavailable; ?relay= still works per load.
			}
			const url = new URL(location.href);
			if (value) url.searchParams.set('relay', value);
			else url.searchParams.delete('relay');
			location.href = url.href;
		});
	}

	let ctrl = null;
	let inRing = null;
	let outRing = null;
	let worker = null;
	let workerSab = null;
	let drainTimer = null;
	let transcript = '';
	let pendingInput = [];
	let finished = false;
	let inputClosed = false;
	/* Worker generation: messages from a terminated Worker must never touch
	 * the state of the one that replaced it. */
	let workerEpoch = 0;

	// ---- liveness watchdog state --------------------------------------------
	let lastBeat = -1;
	let lastBeatAt = Date.now();
	/* Budget words are read by the page straight from the SAB; these two keep
	 * "did it move since the last pump" cheap to answer. */
	let lastBudgetEdges = 0;
	let lastBudgetAt = Date.now();
	let lastOutAt = Date.now();
	let stallNoticeShown = false;

	// ---- page-side line editor state ----------------------------------------
	let lineText = '';
	let localEcho = '';
	const history = [];
	let historyIndex = 0;
	let historyDraft = '';

	/*
	 * Full-screen guest programs (top/vi/less/more) read single key bytes from
	 * stdin.  While one is running the page must not keep those keys in the
	 * line buffer; they are forwarded verbatim to the SAB until the guest
	 * prints its shell prompt again.
	 */
	const FULLSCREEN_COMMANDS = new Set(['top', 'vi', 'less', 'more']);
	let interactive = false;
	let interactiveCommand = '';
	let interactiveTail = '';

	// ---- terminal ------------------------------------------------------------
	const term = new Terminal({
		cols: status.cols,
		rows: status.rows,
		scrollback: 3000,
		cursorBlink: true,
		// Guest fd 1/2 are a terminal: the kernel's ONLCR turns "\n" into
		// "\r\n".  There is no line discipline behind this fake tty, so xterm
		// provides the same visible behaviour.
		convertEol: true,
		fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
		fontSize: 15,
		lineHeight: 1.0,
		theme: {
			background: '#0b0e13',
			foreground: '#d7dce5',
			cursor: '#9ecbff',
			selectionBackground: '#264f78',
			black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
			blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
			brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b',
			brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6',
			brightCyan: '#29b8db', brightWhite: '#e5e5e5',
		},
	});
	term.open(termEl);
	term.focus();
	termEl.addEventListener('mousedown', () => term.focus());

	term.onData((data) => {
		handleInput(data);
	});
	term.onResize(({ cols, rows }) => {
		status.cols = cols;
		status.rows = rows;
		kvCols.textContent = String(cols);
		kvRows.textContent = String(rows);
		if (ctrl) {
			Atomics.store(ctrl, I.COLS, cols);
			Atomics.store(ctrl, I.ROWS, rows);
			Atomics.add(ctrl, I.RESIZE_SEQ, 1);
			Atomics.notify(ctrl, I.RESIZE_SEQ);
		}
	});

	// ---- acceptance API ------------------------------------------------------
	window.__ALPINE = {
		termText() {
			return transcript;
		},
		guestText() {
			return transcript;
		},
		screenText() {
			return screenText();
		},
		localEchoText() {
			return localEcho;
		},
		pendingLine() {
			return lineText;
		},
		history() {
			return history.slice();
		},
		type(text) {
			return handleInput(String(text == null ? '' : text));
		},
		status() {
			if (ctrl) {
				// Live counters straight from the shared ring, not a stale
				// Worker message: this is the evidence the checker prints.
				status.sabAttached = true;
				status.guestOutBytes = Atomics.load(ctrl, I.GUEST_OUT_BYTES);
				status.guestInBytes = Atomics.load(ctrl, I.GUEST_IN_BYTES);
				status.readCalls = Atomics.load(ctrl, I.READ_CALLS);
				status.waitCalls = Atomics.load(ctrl, I.WAIT_CALLS);
				status.outAckBytes = Atomics.load(ctrl, I.OUT_ACK_BYTES);
				status.guestState = Atomics.load(ctrl, I.GUEST_STATE);
				// Watchdog evidence: the same numbers the notice is built from.
				status.workerBeat = Atomics.load(ctrl, I.WORKER_BEAT);
				status.beatAgeMs = Math.max(0, Date.now() - lastBeatAt);
				status.unreadInput = Math.max(0,
					Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
				status.pendingOutput = Math.max(0,
					Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
				status.outQuietMs = Math.max(0, Date.now() - lastOutAt);
				status.budgetSpent = Atomics.load(ctrl, I.BUDGET_EDGES) >>> 0;
				status.killPending = Atomics.load(ctrl, I.KILL_REQ) === 1;
			}
			status.stallMs = STALL_MS;
			status.pumpMs = PUMP_MS;
			status.layout = status.layout || {
				ctrlInts: TTY_LAYOUT.ctrlInts,
				ctrlBytes: TTY_LAYOUT.ctrlBytes,
				sabBytes: TTY_LAYOUT.sabBytes,
			};
			status.wedge = status.wedge ? JSON.parse(JSON.stringify(status.wedge)) : null;
			status.guestFault = status.guestFault
				? JSON.parse(JSON.stringify(status.guestFault)) : null;
			status.lineLength = lineText.length;
			status.historyEntries = history.length;
			status.interactive = interactive;
			status.interactiveCommand = interactiveCommand;
			status.cwd = guestCwd;
			status.completion = status.completion || {
				ready: completionReady,
				source: completionSource,
				paths: completionPaths.size,
				error: completionError || null,
			};
			return JSON.parse(JSON.stringify(status));
		},
		/* Kill the one process that is spinning (H1).  Returns false when the
		 * image was not instrumented: nothing would consume KILL_REQ. */
		kill(reason) {
			return requestKill(reason || 'acceptance API');
		},
		/* The same terminate + fresh Worker the HUD's 重启客机 button runs. */
		restart(reason) {
			return restartGuest(reason || 'acceptance API');
		},
		resize(cols, rows) {
			return applySize(Number(cols) || status.cols, Number(rows) || status.rows, true);
		},
		focus() {
			try {
				term.focus();
				return true;
			} catch {
				return false;
			}
		},
		close() {
			return closeInput();
		},
		layout: TTY_LAYOUT,
	};

	// ---- status / diagnostics ------------------------------------------------
	function note(message) {
		const line = String(message);
		status.workerLog.push(line);
		if (status.workerLog.length > 80) status.workerLog.shift();
		console.log('[alpine] ' + line);
	}

	function render() {
		banner.textContent = status.state;
		banner.className = status.state.toLowerCase().replace(/[^a-z0-9-]/g, '');
		kvStage.textContent = status.stage;
		kvCols.textContent = String(status.cols);
		kvRows.textContent = String(status.rows);
		kvBytes.textContent = String(status.termBytes);
		document.title = status.state;
		renderLiveness();
	}

	/*
	 * "Nothing happens when I type" gets a visible reason instead of a frozen
	 * HUD.  Two cases share the one element the user is looking at:
	 *   - a stall: typed bytes queued, Worker beat frozen for STALL_MS;
	 *   - a failed guest: the process tree is gone, so the restart control
	 *     must stay reachable (a FAILED page that hides it is a dead end).
	 * The text is the honest one -- the tty is not being read, which is also
	 * what a legitimately long silent computation looks like.
	 */
	function renderLiveness() {
		if (!wedgeEl) return;
		const w = status.wedge;
		const fault = status.guestFault;
		wedgeEl.hidden = !w && !fault;
		if (fault) {
			if (wedgeTextEl) {
				wedgeTextEl.textContent = '客机已退出：' + (fault.short || 'guest fault');
			}
		} else if (w && wedgeTextEl) {
			wedgeTextEl.textContent = '客机 ' + w.seconds + ' 秒未读输入' +
				(w.queued ? '（' + w.queued + ' B 排队）' : '') +
				(w.interrupt ? '（含 ^C，送不进去）' : '') +
				(w.instrumented
					? (w.budgetMoving ? '（已跑 ' + w.budgetEdges + ' 条回边）' : '（Worker 无响应）')
					: '（未插桩）');
		}
		/* The kill action only exists where a guest will really consume it. */
		if (wedgeKillBtn) {
			wedgeKillBtn.hidden = !(w && w.instrumented && !fault);
			wedgeKillBtn.disabled = !!(fault);
		}
	}

	function errorShort() {
		return String(status.error || 'guest fault').split(/\r?\n/)[0].slice(0, 160) ||
			'guest fault';
	}

	function setState(next, extra) {
		status.state = next;
		if (extra) Object.assign(status, extra);
		render();
	}

	function fail(message) {
		if (finished) return;
		finished = true;
		status.error = String(message);
		/* A guest that existed and died is recoverable in place: the image,
		 * the SAB and the settings survive a Worker restart, so the notice
		 * keeps the 重启客机 button.  A page-level failure (no SAB, no COI,
		 * nothing to restart) is shown in #err only. */
		if (status.worker) {
			status.guestFault = {
				reason: status.error,
				short: errorShort(),
				at: Date.now(),
			};
			status.wedge = null;
		}
		setState('FAILED');
		if (errBox) {
			errBox.hidden = false;
			errBox.textContent = status.error;
		}
		console.error('[alpine] FAILED: ' + status.error);
	}

	/* Record why the guest process tree ended without a page-level failure
	 * (runWasm() returned an error, or the Worker reported one). */
	function markGuestFault(message) {
		const text = String(message || 'guest fault');
		status.error = text;
		status.guestFault = {
			reason: text,
			short: errorShort(),
			at: Date.now(),
		};
		status.wedge = null;
	}

	function showExitError(message) {
		if (!errBox) return;
		errBox.hidden = false;
		errBox.textContent = String(message);
	}

	// ---- geometry ------------------------------------------------------------
	function cellSize() {
		try {
			const core = term._core;
			const dims = core && core._renderService && core._renderService.dimensions;
			const cell = dims && dims.css && dims.css.cell;
			if (cell && cell.width > 0 && cell.height > 0) {
				return { w: cell.width, h: cell.height };
			}
		} catch {
			// fall through to a conservative default
		}
		return { w: 9, h: 18 };
	}

	const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));

	function applySize(cols, rows, explicit) {
		const cell = cellSize();
		if (!explicit || !(cols >= 20) || !(rows >= 5)) {
			const availW = Math.max(480, (window.innerWidth || 1280) - 64);
			const availH = Math.max(240, (window.innerHeight || 900) - 190);
			cols = Math.floor(availW / cell.w);
			rows = Math.floor(availH / cell.h);
		}
		cols = clamp(cols, 20, 300);
		rows = clamp(rows, 5, 120);
		term.resize(cols, rows);
		status.cols = cols;
		status.rows = rows;
		termEl.style.width = Math.ceil(cols * cell.w) + 'px';
		termEl.style.height = Math.ceil(rows * cell.h) + 'px';
		render();
		return { cols, rows };
	}

	window.addEventListener('resize', () => applySize(0, 0, false));

	// ---- page-side line editing / local echo ---------------------------------
	//
	// The guest cannot echo for us (no PTY line discipline, TCSETS -> ENOTTY),
	// so the page owns the visible line.  Nothing written here is reported by
	// termText()/guestText(); only screenText() sees it.  Enter submits the
	// whole buffered line through the SAB, exactly once.
	function localWrite(text) {
		const value = String(text);
		localEcho += value;
		if (localEcho.length > MAX_LOCAL_ECHO) {
			localEcho = localEcho.slice(-Math.floor(MAX_LOCAL_ECHO * 0.75));
		}
		status.localEchoBytes = (status.localEchoBytes || 0) + value.length;
		term.write(value);
	}

	// ---- page-side Tab completion -------------------------------------------
	//
	// The guest is not a kernel PTY and the page owns every key: Tab is
	// consumed here and NEVER sent to the guest.  Completion only edits the
	// local line buffer (screen UI); it does not print guest output, and
	// Enter still sends exactly the line the user sees.
	const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

	function rememberCompletionPath(path, isDir) {
		const value = String(path == null ? '' : path);
		if (!value.startsWith('/') || value.includes('\u0000')) return;
		let normalized = value.length > 1 ? value.replace(/\/+$/, '') : '/';
		if (!normalized) normalized = '/';
		completionPaths.add(normalized);
		if (isDir) completionDirs.add(normalized);
		// Every ancestor of an image entry is a directory.
		let parent = normalized;
		while (parent !== '/') {
			const slash = parent.lastIndexOf('/');
			parent = slash <= 0 ? '/' : parent.slice(0, slash);
			completionDirs.add(parent);
			completionPaths.add(parent);
		}
	}

	function initCompletionPaths() {
		for (const dir of FALLBACK_DIRS) rememberCompletionPath(dir, true);
		for (const file of FALLBACK_FILES) rememberCompletionPath(file, false);
		status.completion = {
			ready: completionReady,
			source: completionSource,
			paths: completionPaths.size,
			error: completionError || null,
		};
	}

	/*
	 * Fetch the same-site image manifest once and add every directory/file it
	 * records.  A missing/unparseable manifest is not fatal: the static map
	 * above is the fallback, so completion keeps working on a plain host.
	 */
	function loadCompletionPaths() {
		let url;
		try {
			url = new URL('image.json', location.href);
		} catch (error) {
			completionReady = true;
			completionError = String(error);
			status.completion = {
				ready: true,
				source: 'static-fallback',
				paths: completionPaths.size,
				error: completionError,
			};
			return Promise.resolve(false);
		}
		return fetch(url, { cache: 'no-store' })
			.then((response) => {
				if (!response.ok) throw new Error('HTTP ' + response.status);
				return response.json();
			})
			.then((manifest) => {
				const entries = manifest && Array.isArray(manifest.entries)
					? manifest.entries : [];
				if (!entries.length) throw new Error('manifest has no entries');
				let added = 0;
				for (const entry of entries) {
					if (!entry || typeof entry.path !== 'string') continue;
					rememberCompletionPath(entry.path, entry.kind === 'dir');
					added += 1;
				}
				completionReady = true;
				completionSource = 'image.json';
				status.completion = {
					ready: true,
					source: completionSource,
					paths: completionPaths.size,
					entries: added,
					error: null,
				};
				note('completion: ' + completionPaths.size +
					' paths from ' + url.pathname);
				return true;
			})
			.catch((error) => {
				completionReady = true;
				completionError = (error && error.message) || String(error);
				status.completion = {
					ready: true,
					source: 'static-fallback',
					paths: completionPaths.size,
					error: completionError,
				};
				note('completion: image.json unavailable (' + completionError +
					'); using the static image map');
				return false;
			});
	}

	/* Normalize an absolute guest path without touching the real VFS. */
	function normalizeGuestPath(path) {
		const parts = [];
		for (const part of String(path == null ? '' : path).split('/')) {
			if (!part || part === '.') continue;
			if (part === '..') {
				if (parts.length) parts.pop();
				continue;
			}
			parts.push(part);
		}
		return '/' + parts.join('/');
	}

	/* Direct children of one guest directory, with directory flags. */
	function completionChildren(dir) {
		const base = dir === '/' ? '/' : dir + '/';
		const names = new Map();
		for (const path of completionPaths) {
			if (!path.startsWith(base)) continue;
			const rest = path.slice(base.length);
			if (!rest || rest.includes('/')) continue;
			names.set(rest, completionDirs.has(path));
		}
		return names;
	}

	function longestCommonPrefix(values) {
		if (!values.length) return '';
		let prefix = values[0];
		for (let i = 1; i < values.length; i++) {
			const value = values[i];
			while (prefix && !value.startsWith(prefix)) {
				prefix = prefix.slice(0, -1);
			}
			if (!prefix) return '';
		}
		return prefix;
	}

	/*
	 * Command position means the token starts a new command: beginning of the
	 * line, after a shell separator, or after an opening bracket.  Everything
	 * else is an argument, where a token containing '/' (or a bare word) is a
	 * path relative to the guest cwd learned from the real prompt.
	 */
	function isCommandPosition(before) {
		const trimmed = String(before).replace(/[ \t]+$/, '');
		if (!trimmed) return true;
		return /[;&|({]$/.test(trimmed);
	}

	function commandCompletions(token) {
		const names = new Set(APPLETS);
		for (const extra of EXTRA_COMMANDS) names.add(extra);
		return [...names]
			.filter((name) => name.startsWith(token))
			.sort()
			.map((name) => ({ text: name, dir: false }));
	}

	function pathCompletions(token) {
		const slash = token.lastIndexOf('/');
		let dirPart = '';
		let prefix = token;
		if (slash >= 0) {
			dirPart = token.slice(0, slash + 1);
			prefix = token.slice(slash + 1);
		}
		const base = slash >= 0
			? normalizeGuestPath(dirPart.startsWith('/')
				? dirPart
				: guestCwd + '/' + dirPart)
			: normalizeGuestPath(guestCwd);
		const names = completionChildren(base);
		const matches = [];
		for (const [name, isDir] of names) {
			if (!name.startsWith(prefix)) continue;
			matches.push({ text: dirPart + name, dir: isDir });
		}
		return matches;
	}

	function completeLine() {
		const text = lineText;
		const match = /(\S*)$/.exec(text);
		const token = match ? match[1] : '';
		const before = text.slice(0, text.length - token.length);
		const candidates = isCommandPosition(before)
			? commandCompletions(token)
			: pathCompletions(token);
		if (!candidates.length) return false;
		candidates.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
		let insertion;
		if (candidates.length === 1) {
			insertion = candidates[0].text + (candidates[0].dir ? '/' : '');
		} else {
			insertion = longestCommonPrefix(candidates.map((entry) => entry.text));
		}
		if (!insertion || insertion === token) return false;
		redrawLine(before + insertion);
		return true;
	}

	function trackPromptCwd(text) {
		promptTail = (promptTail + String(text == null ? '' : text)).slice(-4096);
		const plain = promptTail
			.replace(ANSI_CSI_RE, '')
			.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
			.replace(/\r/g, '');
		// The guest shell does not echo the typed line (the page owns local
		// echo), so a command's output and its new prompt follow the previous
		// prompt without a newline: "/home/user # /home #".  Scan every prompt
		// occurrence in the tail and keep the LAST one; anchoring on a line
		// start would capture the previous prompt text too.
		const prompts = [...plain.matchAll(/(\/[^\n#]*?) #/g)];
		const last = prompts.length ? prompts[prompts.length - 1] : null;
		if (!last || !last[1].trim()) return;
		const next = normalizeGuestPath(last[1]);
		if (next !== guestCwd) {
			guestCwd = next;
			status.cwd = guestCwd;
			note('guest cwd for Tab completion: ' + guestCwd);
		}
	}

	function handleInput(data) {
		const text = String(data == null ? '' : data);
		if (interactive) {
			// top/vi/less/more own the terminal: q, ESC sequences, Ctrl+C and
			// Enter are single key events, not a line to edit locally.
			return sendRawToGuest(text);
		}
		let queued = 0;
		for (let i = 0; i < text.length;) {
			const code = text.codePointAt(i);
			const ch = String.fromCodePoint(code);
			i += ch.length;
			if (ch === '\x1b') {
				const escape = readEscape(text, i - 1);
				i = escape.end;
				handleEscape(escape.sequence);
				continue;
			}
			if (ch === '\r' || ch === '\n') {
				queued += submitLine();
				continue;
			}
			if (ch === '\x7f' || ch === '\b') {
				eraseLastGrapheme();
				continue;
			}
			if (ch === '\x03') {
				interruptLine();
				continue;
			}
			if (ch === '\x04') {
				queued += eofByte();
				continue;
			}
			if (ch === '\t') {
				// Tab is page-side completion: it edits the local line only
				// and is never written to the guest input ring.
				completeLine();
				continue;
			}
			if (code < 0x20) {
				// The other C0 controls have no local editor meaning and are
				// not data for the guest, so they are not put in the ring.
				// ^\ (FS, SIGQUIT) and ^Z (SUB, SIGTSTP) are the two a user
				// may actually press: this page has no VQUIT/VSUSP in its tty
				// line discipline and no job control to resume a stopped
				// guest, so neither can become a signal.  Saying so once is
				// better than a key that does nothing for no visible reason.
				if (ch === '\x1c' || ch === '\x1a') {
					localWrite(ch === '\x1c' ? '^\\\r\n' : '^Z\r\n');
					noteUnsupportedControl(ch);
				}
				continue;
			}
			appendChar(ch);
		}
		return queued;
	}

	/* Read one ANSI escape sequence starting at text[start] (an ESC). */
	function readEscape(text, start) {
		const limit = Math.min(text.length, start + 32);
		let i = start + 1;
		if (i >= limit) return { sequence: text.slice(start, i), end: i };
		const next = text.codePointAt(i);
		if (next === 0x5b) { // CSI: ESC [ params/finals
			i += 1;
			while (i < limit) {
				const code = text.codePointAt(i);
				if (code >= 0x40 && code <= 0x7e) {
					i += 1;
					break;
				}
				if (code < 0x20 || code > 0x7e) break;
				i += 1;
			}
			return { sequence: text.slice(start, i), end: i };
		}
		if (next === 0x4f) { // SS3: ESC O <final>
			i += 2;
			if (i > text.length) i = text.length;
			return { sequence: text.slice(start, i), end: i };
		}
		i += 1;
		return { sequence: text.slice(start, i), end: i };
	}

	function handleEscape(sequence) {
		// Arrow keys are consumed here, never treated as printable text.
		if (sequence === '\x1b[A' || sequence === '\x1bOA') {
			historyPrevious();
			return;
		}
		if (sequence === '\x1b[B' || sequence === '\x1bOB') {
			historyNext();
			return;
		}
		// Left/right, delete, home/end, bracketed-paste markers and anything
		// else are deliberately ignored: the simple line buffer has no cursor.
	}

	// ---- display width / graphemes ------------------------------------------
	// The terminal cursor moves by display cells, not UTF-16 code units.  A
	// CJK ideograph, fullwidth form, Hangul syllable, kana or emoji occupies
	// two cells; combining marks and ZWJ join their base and occupy zero
	// additional cells.  Intl.Segmenter groups those sequences into graphemes
	// (including emoji ZWJ families) so one Backspace removes one visible
	// character, not one code point.
	const ZERO_WIDTH_RE =
		/^[\p{Mn}\p{Me}\u200B-\u200F\u2060\uFE00-\uFE0F\uFE20-\uFE2F\u{E0020}-\u{E007F}\u{1F3FB}-\u{1F3FF}]$/u;
	const WIDE_RE =
		/^(?:[\u1100-\u115F\u2329\u232A\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]|[\u{1F000}-\u{1FAFF}]|[\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation})$/u;
	const EMOJI_PRESENTATION_RE = /^\p{Emoji_Presentation}$/u;

	function codePointWidth(codePoint) {
		if (!Number.isFinite(codePoint) || codePoint <= 0) return 0;
		if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) return 0;
		const ch = String.fromCodePoint(codePoint);
		if (ZERO_WIDTH_RE.test(ch)) return 0;
		if (WIDE_RE.test(ch)) return 2;
		return 1;
	}

	let graphemeSegmenter;
	function graphemesOf(text) {
		const value = String(text == null ? '' : text);
		if (graphemeSegmenter === undefined) {
			graphemeSegmenter = null;
			try {
				if (typeof Intl !== 'undefined' &&
					typeof Intl.Segmenter === 'function') {
					graphemeSegmenter = new Intl.Segmenter(undefined, {
						granularity: 'grapheme',
					});
				}
			} catch {
				graphemeSegmenter = null;
			}
		}
		if (graphemeSegmenter) {
			return Array.from(graphemeSegmenter.segment(value),
				(part) => part.segment);
		}
		return Array.from(value);
	}

	function graphemeWidth(grapheme) {
		const codePoints = [];
		for (const ch of String(grapheme)) codePoints.push(ch.codePointAt(0));
		if (!codePoints.length) return 0;
		const hasZwj = codePoints.includes(0x200d);
		const hasEmojiPresentation = codePoints.includes(0xfe0f) ||
			codePoints.some((codePoint) =>
				EMOJI_PRESENTATION_RE.test(String.fromCodePoint(codePoint)));
		// A ZWJ emoji sequence is one two-cell glyph.  A ZWJ sequence made only
		// from ordinary letters (Indic shaping) keeps the ordinary width.
		if (hasZwj && codePoints.some((codePoint) =>
			codePointWidth(codePoint) === 2)) return 2;
		if (hasEmojiPresentation) return 2;
		let width = 0;
		for (const codePoint of codePoints) {
			width = Math.max(width, codePointWidth(codePoint));
		}
		return width;
	}

	function displayWidth(text) {
		let width = 0;
		for (const grapheme of graphemesOf(text)) {
			width += graphemeWidth(grapheme);
		}
		return width;
	}

	function appendChar(ch) {
		lineText += ch;
		historyIndex = history.length;
		historyDraft = '';
		localWrite(ch);
	}

	function eraseCells(width) {
		const cells = Math.max(0, Math.floor(Number(width) || 0));
		if (!cells) return;
		const back = '\b'.repeat(cells);
		localWrite(back + ' '.repeat(cells) + back);
	}

	function eraseLastGrapheme() {
		if (!lineText) return;
		const graphemes = graphemesOf(lineText);
		const removed = graphemes.pop();
		lineText = graphemes.join('');
		historyIndex = history.length;
		historyDraft = '';
		if (removed) eraseCells(graphemeWidth(removed));
	}

	function redrawLine(next) {
		eraseCells(displayWidth(lineText));
		lineText = String(next == null ? '' : next);
		if (lineText) localWrite(lineText);
	}

	function historyPrevious() {
		if (!history.length) return;
		if (historyIndex === history.length) historyDraft = lineText;
		if (historyIndex > 0) historyIndex -= 1;
		redrawLine(history[historyIndex] || '');
	}

	function historyNext() {
		if (historyIndex >= history.length) return;
		historyIndex += 1;
		redrawLine(historyIndex === history.length
			? historyDraft
			: (history[historyIndex] || ''));
	}

	function submitLine() {
		const submitted = lineText;
		lineText = '';
		historyIndex = history.length;
		historyDraft = '';
		localWrite('\r\n');
		status.submittedLines = (status.submittedLines || 0) + 1;
		if (submitted) {
			if (history[history.length - 1] !== submitted) history.push(submitted);
			if (history.length > MAX_HISTORY) history.shift();
		}
		historyIndex = history.length;

		if (submitted === 'help' || submitted === '?') {
			showHelp();
			// The guest never saw "help": send a bare newline so the real ash
			// runs an empty line and prints its real prompt again.
			return sendToGuest('\n');
		}
		if (submitted === 'clear') {
			term.clear();
			return sendToGuest('\n');
		}
		const fullscreenCommand = detectInteractiveCommand(submitted);
		if (fullscreenCommand) enterInteractive(fullscreenCommand);
		return sendToGuest(submitted + '\n');
	}

	/*
	 * Find the full-screen command a submitted line will run.  `top -b` is a
	 * batch dump, not a full-screen program, so it stays on the normal line
	 * editor; the same is true for `top --batch`.
	 */
	function detectInteractiveCommand(line) {
		const words = String(line || '').trim().split(/\s+/).filter(Boolean);
		let index = 0;
		while (index < words.length &&
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) {
			index += 1;
		}
		let name = (words[index] || '').replace(/^.*\//, '');
		let args = words.slice(index + 1);
		if (name === 'busybox' && args.length) {
			name = args[0].replace(/^.*\//, '');
			args = args.slice(1);
		}
		if (!FULLSCREEN_COMMANDS.has(name)) return '';
		if (name === 'top' && args.some((arg) =>
			arg === '-b' || arg === '--batch' || arg.startsWith('--batch='))) {
			return '';
		}
		return name;
	}

	function enterInteractive(command) {
		interactive = true;
		interactiveCommand = command;
		interactiveTail = '';
		note('interactive mode: raw keys -> ' + command);
	}

	function leaveInteractive() {
		if (!interactive) return;
		interactive = false;
		interactiveCommand = '';
		interactiveTail = '';
		lineText = '';
		historyIndex = history.length;
		historyDraft = '';
		note('interactive mode ended: guest shell prompt restored');
	}

	function promptRestored(text) {
		const plain = String(text || '')
			.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
			.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
			.replace(/\r\n?/g, '\n');
		const rows = plain.split('\n').filter((row) => row.trim());
		const last = rows.length ? rows[rows.length - 1].trim() : '';
		return PROMPT_LINE_RE.test(last);
	}

	function showHelp() {
		status.helpCount = (status.helpCount || 0) + 1;
		localWrite([
			'[help] local page help for this wasm Alpine TTY.',
			'  BusyBox applets in this image (' + APPLETS.length + '):',
			'    ash awk cat clear cut date df dmesg du echo env false find free',
			'    grep gzip head ifconfig kill less ls mkdir mount nc nslookup ping',
			'    printf ps pwd rm sed sh sleep sort stat tail tar top touch tr true',
			'    uname uptime vi wc wget which xargs',
			'  apk (separate static wasm binary): /usr/bin/apk, apk-tools 2.14.13.',
			'    apk --version',
			'    apk add --root / --allow-untrusted --repository /repo/wasm hello',
			'    hello; apk info; apk del hello',
			'  curl: wget-compatible subset over the real /bin/wget, not libcurl.',
			'    curl -sS https://host/path (body to stdout); -o FILE; -O; -L;',
			'    -k; --version; --help. HTTPS uses BusyBox TLS WITHOUT certificate',
			'    verification. -X/-d/-H/-I/-u/--json are rejected with status 2.',
			'  ifconfig: shows the guest virtual lo only (127.0.0.1/8, UP,',
			'    LOOPBACK); no physical NIC or host interface is invented.',
			'  ping: real ICMP through the relay /icmp endpoint when configured;',
			'    without it you get a clean unavailable error, never a fake RTT.',
			'  ls is colored with real ANSI SGR from LS_COLORS + TERM + guest tty.',
			'  Local wasm package repo: /repo/wasm (hello-1.0-r0.apk, wasm payload).',
			'  Network: nslookup uses DNS-over-HTTPS in the Worker and answers on',
			'    the guest virtual 127.0.0.1:53. External TCP (nc, wget) needs a',
			'    WebSocket relay; without one it reports a clean connect error and',
			'    never hangs. Configure it in the URL or the relay field above:',
			'    ?relay=wss://relay.example/connect&doh=https://dns.example/query',
			'    (the relay can also be saved in the field above the terminal).',
			'    HTTP is plaintext end-to-end to the relay; HTTPS uses BusyBox',
			'    internal TLS WITHOUT certificate verification (not a secure',
			'    client). /dev/urandom is real host randomness.',
			'  Official Alpine x86_64 packages are NOT usable here: x86 ELF',
			'    cannot run in this wasm guest; use the wasm repo above.',
			'  Ask the guest itself: busybox --list   (or: ls /bin; ls /usr/bin)',
			'  Not in this wasm image: git',
			'  uya-agent TUI: open ./agent.html (also linked in the page footer).',
			'  Keys: Enter submits; Backspace edits; Up/Down history; Tab completes',
			'        command names and paths in the page (never in the guest);',
			'        Ctrl+C interrupts the foreground guest; Ctrl+D sends EOF.',
			'        Ctrl+C is read by the Worker tty layer at read(2) or at the next',
			'        syscall boundary; while the guest is wedged it becomes the',
			'        explicit kill below instead of a queued byte.',
			'        Ctrl+\\ and Ctrl+Z are not delivered: this page has no SIGQUIT',
			'        handling and no job control to resume a stopped guest.',
			'  Budget: this image is instrumented -- every wasm loop back edge',
			'        calls env.__budget once -- so a wasm loop that makes no',
			'        syscall at all can still be stopped: 杀掉卡住的进程 (or Ctrl+C',
			'        while the watchdog notice is up) sets KILL_REQ, the guest',
			'        throws SIGKILL, that one process dies with status 137 and the',
			'        shell that started it keeps running (wait reports 137). The',
			'        page never does that on its own, and a long computation is not',
			'        touched: the check watches for explicit requests, not CPU',
			'        time. If the Worker reports path=fallback (the rewriter',
			'        refused a module), only 重启客机 can recover a spin.',
			'  Watchdog: if typed bytes stay unread while the Worker heartbeat is',
			'        frozen for 4 s, the page shows "客机 N 秒未读输入" plus a',
			'        "重启客机" button (terminate the Worker and boot the image',
			'        again). It is a tty-read policy, not a CPU limit: a long',
			'        silent computation shows the same notice. Nothing is killed',
			'        automatically; a call-free spin is only recoverable this way,',
			'        and the restart loses everything installed into the memfs.',
			'  Full-screen keys go straight to the guest (top: q/Ctrl+C;',
			'        vi: :q; less/more: q) and the shell prompt returns.',
			'  clear clears this screen locally; help or ? shows this text.',
			'',
		].join('\r\n'));
	}

	function interruptLine() {
		lineText = '';
		historyIndex = history.length;
		historyDraft = '';
		localWrite('^C\r\n');
		/*
		 * Two delivery paths, and the page picks the honest one:
		 *
		 *  - normal: the Worker's tty layer owns VINTR.  It consumes 0x03 in
		 *    the guest's read(2) or at the next syscall boundary (linux-host
		 *    polls takePendingInterruptSync at every syscall) and turns it
		 *    into a real SIGINT for the foreground process.
		 *  - wedged (the watchdog notice is up, i.e. typed bytes have been
		 *    unread for STALL_MS): the guest is not reaching any poll point, so
		 *    the byte would sit in the ring forever and then interrupt
		 *    whatever runs next.  ^C is the user's explicit decision here, so
		 *    it becomes the kill request: the instrumented module's
		 *    env.__budget consumes it and that one process dies with 137.
		 *
		 * A kill request is only ever sent when the Worker said the image is
		 * instrumented; otherwise nothing would consume it, and pushing a byte
		 * that can never be read is not an option either -- the notice already
		 * offers 重启客机.
		 */
		if (status.wedge) {
			if (requestKill('Ctrl+C during the wedge notice')) return;
			localWrite('[tty] 客机没有插桩（path=' + (status.budgetPath || 'unknown') +
				'），^C 送不进去；请用“重启客机”。\r\n');
			return;
		}
		sendToGuest('\x03');
	}

	/*
	 * Explicit kill of the process that is spinning (H1).  Sets the SAB word
	 * the instrumented guest consumes in env.__budget; linux-host turns the
	 * throw into SIGKILL for that one process, so wait4 sees WIFSIGNALED and
	 * the shell prints status 137 and keeps running.  Returns false when this
	 * session has no instrumentation (or no live tty), because then nothing
	 * would ever read the word -- the caller must fall back to 重启客机.
	 */
	function requestKill(reason) {
		if (!ctrl || !worker) return false;
		if (status.budgetPath === 'fallback' || status.budgetPath === null) {
			note('kill request refused: budget path=' + status.budgetPath);
			return false;
		}
		status.killRequests += 1;
		Atomics.store(ctrl, I.KILL_REQ, 1);
		Atomics.notify(ctrl, I.KILL_REQ);
		note('kill request #' + status.killRequests + ' (' + String(reason || 'user') +
			'): KILL_REQ set, the guest kills that process on its next budget poll');
		localWrite('\r\n[kill] 已请求杀掉正在跑的那个客机进程（SIGKILL）；' +
			'shell 会收到状态 137 并继续。\r\n');
		/* The guest only reads the word at a poll, so nothing may look changed
		 * for a few ms; give it a moment before the watchdog speaks again. */
		lastBeatAt = Date.now();
		return true;
	}

	/* Kill deadline: a request that no poll ever consumes means the Worker is
	 * gone (not spinning) -- say so instead of leaving a "killing..." line that
	 * never resolves. */
	function checkKillOutcome() {
		if (!status.killRequests || !ctrl) return;
		if (Atomics.load(ctrl, I.KILL_REQ) !== 1) return;
		if (Date.now() - lastBeatAt < STALL_MS) return;
		if (killNoticeShown) return;
		killNoticeShown = true;
		localWrite('\r\n[kill] 客机没有响应杀掉请求（线程可能已经不在了）；' +
			'请用“重启客机”。\r\n');
		note('kill request not consumed in ' + STALL_MS + ' ms');
	}

	let killNoticeShown = false;

	/* ^\ and ^Z cannot be delivered on this page (no VQUIT/VSUSP handling in
	 * the tty line discipline, no job control to resume).  Explain it once per
	 * key instead of silently swallowing the keystroke. */
	const unsupportedControls = new Set();
	function noteUnsupportedControl(ch) {
		if (unsupportedControls.has(ch)) return;
		unsupportedControls.add(ch);
		const name = ch === '\x1c' ? '^\\' : '^Z';
		const why = ch === '\x1c'
			? '这台页面只有一个 Worker，tty 行规程不处理 SIGQUIT，字节送进去只会被当成数据。'
			: '这台页面没有作业控制：挂起的客机没有可恢复的 shell，只会永久卡住。';
		note(name + ' is not delivered: ' + why);
		localWrite('[tty] ' + name + ' 送不进客机：' + why +
			'中断进程请用 ^C（不做系统调用的循环只能重启客机）。\r\n');
	}

	function eofByte() {
		// Ctrl+D on an empty line sends the EOF byte to the guest; it does not
		// close the SAB input ring (__ALPINE.close() remains the explicit EOF).
		if (lineText) return 0;
		return sendToGuest('\x04');
	}

	// ---- input ring ----------------------------------------------------------
	/**
	 * Feed bytes to the guest.  Line editing has already happened; this only
	 * normalizes Enter's CR to LF (the fake tty has no ICRNL) and handles
	 * backpressure without splitting a UTF-8 sequence.
	 */
	function sendToGuest(text) {
		if (inputClosed) return 0;
		const normalized = String(text).replace(/\r\n?/g, '\n');
		if (!ctrl) {
			pendingInput.push(normalized);
			return 0;
		}
		const bytes = enc.encode(normalized);
		return pushBytes(bytes);
	}

	/*
	 * Raw path for full-screen programs: preserve CR/ESC/control bytes exactly
	 * (no CR->LF normalization and no local echo).  The guest's terminal app
	 * consumes them as keys.
	 */
	function sendRawToGuest(text) {
		if (inputClosed) return 0;
		const bytes = enc.encode(String(text));
		if (!ctrl) {
			pendingInput.push(bytes);
			return 0;
		}
		return pushBytes(bytes);
	}

	function pushBytes(bytes) {
		if (!ctrl || !inRing) return 0;
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) {
				// Keep the exact remaining bytes; a UTF-8 sequence must never be
				// decoded/re-encoded just because the ring is momentarily full.
				pendingInput.push(bytes.slice(off));
				return off;
			}
			const n = Math.min(free, bytes.length - off, 4096);
			for (let i = 0; i < n; i++) inRing[(head + i) & TTY_LAYOUT.inputMask] = bytes[off + i];
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		return off;
	}

	function flushPendingInput() {
		if (!ctrl || !pendingInput.length) return;
		const queued = pendingInput;
		pendingInput = [];
		for (const chunk of queued) {
			if (typeof chunk === 'string') sendToGuest(chunk);
			else pushBytes(chunk);
		}
	}

	function closeInput() {
		if (!ctrl || inputClosed) return false;
		inputClosed = true;
		Atomics.store(ctrl, I.IN_CLOSED, 1);
		Atomics.notify(ctrl, I.IN_HEAD);
		note('page closed the guest input (EOF)');
		return true;
	}

	// ---- output ring ---------------------------------------------------------
	/* One drain pass.  Returns true when bytes were consumed.
	 *
	 * OUT_NOTIFY is cleared *before* OUT_HEAD/OUT_TAIL are read: the Worker
	 * only posts its `tty-out` message on a 0 -> 1 transition, so a write that
	 * lands between "clear" and "read" is either seen here or re-posts, and a
	 * write during the drain re-posts too.  No lost wakeup, no polling. */
	function drain() {
		if (!ctrl || !outRing) return false;
		Atomics.store(ctrl, I.OUT_NOTIFY, 0);
		flushPendingInput();

		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		let drained = false;
		if (head !== tail) {
			drained = true;
			const len = Math.min(head - tail, TTY_LAYOUT.outputCap);
			const bytes = new Uint8Array(len);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(len, TTY_LAYOUT.outputCap - start);
			bytes.set(outRing.subarray(start, start + first), 0);
			if (len > first) bytes.set(outRing.subarray(0, len - first), first);
			const nextTail = tail + len;
			Atomics.store(ctrl, I.OUT_TAIL, nextTail);
			Atomics.notify(ctrl, I.OUT_TAIL);
			Atomics.store(ctrl, I.OUT_ACK_BYTES, nextTail);

			const text = decoder.decode(bytes, { stream: true });
			if (text) {
				transcript += text;
				if (transcript.length > MAX_TRANSCRIPT) {
					transcript = transcript.slice(-Math.floor(MAX_TRANSCRIPT * 0.75));
				}
				// Learn the guest cwd from the real ash prompt (PS1 is
				// '${PWD} # '), never from the locally echoed command line.
				trackPromptCwd(text);
				term.write(text);
				status.termBytes += bytes.length;
				if (interactive) {
					interactiveTail = (interactiveTail + text).slice(-4096);
					if (promptRestored(interactiveTail)) leaveInteractive();
				}
				if (!status.promptSeen && PROMPT_ANY_RE.test(transcript)) {
					status.promptSeen = true;
					note('shell prompt seen');
					if (status.state === 'STARTING') setState('RUNNING');
				}
				render();
			}
		}

		// Live counters written by the Worker through the stats messages.
		if (status.stats) {
			kvBytes.textContent = String(status.stats.guestOutBytes);
		}
		return drained;
	}

	/* the pump ------------------------------------------------------------- */
	/* Called from the Worker's `tty-out` message (output is ready), from a
	 * visibility/resume transition, and from the PUMP_MS backstop.  A message
	 * task is not a timer, so terminal output keeps arriving in a hidden tab
	 * even when the backstop is throttled to 1/min. */
	function pumpNow(reason) {
		if (!ctrl) return;
		const drained = drain() === true;
		checkLiveness(drained, reason);
		checkKillOutcome();
	}

	/* ---- liveness watchdog (idle-freeze fix) -----------------------------
	 * Ported from web/x64-alpine/web/page.js.  The page is allowed to be slow;
	 * it is not allowed to lie.  Wasm cannot be preempted, so a guest loop
	 * with no import call wedges the Worker with no event at all: no
	 * `worker.onerror`, no timer, nothing.  The honest signal is the SAB:
	 * typed bytes that are still unconsumed (IN_HEAD != IN_TAIL) while
	 * WORKER_BEAT has not moved for STALL_MS mean no thread is reading this
	 * terminal.  Either the guest is spinning in a command that never reaches
	 * the tty, or nothing is running any more; both are worth saying out loud,
	 * and the second is only recoverable by restarting the guest.  This is a
	 * tty-read policy, not a CPU budget: a legitimate long silent computation
	 * trips the same notice on purpose.
	 */

	/* Is an unconsumed VINTR (0x03) still sitting in the IN ring?  Read-only:
	 * the line discipline lives in the Worker and the page only needs to know
	 * whether the byte is still queued.  Two Atomics.loads in the common
	 * (empty-ring) case, a short scan otherwise. */
	function queuedInterrupt() {
		if (!ctrl || !inRing) return false;
		const head = Atomics.load(ctrl, I.IN_HEAD);
		const tail = Atomics.load(ctrl, I.IN_TAIL);
		let avail = Math.max(0, head - tail);
		if (avail <= 0) return false;
		avail = Math.min(avail, TTY_LAYOUT.inputCap);
		let at = tail & TTY_LAYOUT.inputMask;
		for (let i = 0; i < avail; i += 1) {
			if (inRing[at] === 0x03) return true;
			at = (at + 1) & TTY_LAYOUT.inputMask;
		}
		return false;
	}

	function checkLiveness(drained) {
		if (!ctrl || !worker) return;
		const now = Date.now();
		const beat = Atomics.load(ctrl, I.WORKER_BEAT);
		if (beat !== lastBeat) {
			lastBeat = beat;
			lastBeatAt = now;
		}
		if (drained) lastOutAt = now;
		const queued = Math.max(0, Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
		const pendingOut = Math.max(0, Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
		const quietMs = now - lastBeatAt;
		const guestRunning = Atomics.load(ctrl, I.GUEST_STATE) === 1;
		/* The guest is only "readable" from GUEST_STATE=1 on: before that the
		 * Worker is still installing the image (a user typing during boot must
		 * not be told the guest is wedged), and afterwards there is no guest
		 * left to read anything. */
		/*
		 * H1 evidence: the instrumented guest publishes its back-edge total
		 * from inside env.__budget's poll.  While the Worker is wedged that
		 * word is the ONLY thing that can still change, so it answers the
		 * question the tty cannot: is this a live thread spinning, or a dead
		 * one?  Read-only and cheap (two Atomics.loads).
		 */
		const budgetSpent = Atomics.load(ctrl, I.BUDGET_EDGES) >>> 0;
		const budgetMoving = budgetSpent !== lastBudgetEdges;
		if (budgetMoving) {
			lastBudgetEdges = budgetSpent;
			lastBudgetAt = now;
		}
		/* A wedge is "the tty has not been serviced for STALL_MS".  Typed bytes
		 * prove it (nothing consumed them); a moving budget counter proves the
		 * other half -- the guest really is running loop iterations and is
		 * simply not coming back to the tty, so the notice is not a guess. */
		const stuck = !finished && guestRunning && quietMs >= STALL_MS &&
			(queued > 0 || budgetMoving);
		if (stuck) {
			const seconds = Math.round(quietMs / 1000);
			const interrupt = queuedInterrupt();
			status.wedge = {
				seconds,
				queued,
				pendingOut,
				outQuietSeconds: Math.round((now - lastOutAt) / 1000),
				beat: beat | 0,
				interrupt,
				/* Which recovery this session really has: 'instrumented' means
				 * the guest will consume KILL_REQ; anything else means the
				 * restart button is the only way out. */
				budgetPath: status.budgetPath,
				instrumented: status.budgetPath === 'instrumented',
				budgetEdges: budgetSpent,
				budgetMoving,
			};
			if (!stallNoticeShown) {
				stallNoticeShown = true;
				note('stall: ' + queued + ' typed byte(s) unread for ' + seconds +
					' s; worker beat stopped at ' + (beat | 0) +
					'; budget=' + (status.budgetPath || '?') +
					' edges=' + budgetSpent + (budgetMoving ? ' (moving)' : ' (frozen)') +
					(interrupt ? ' (^C still queued)' : ''));
				/* One host line explains the notice once, and names what this
				 * session can actually do about it.  It is page UI, not
				 * fabricated guest output (termText() does not see it). */
				const cause = status.budgetPath === 'instrumented'
					? (budgetMoving
						? '它确实在跑（已执行 ' + budgetSpent + ' 条循环回边，插桩的预算检查还活着）。'
						: '插桩的预算检查也停了：线程可能已经不在了。')
					: '这个镜像没有插桩（path=' + (status.budgetPath || 'unknown') + '）。';
				const action = status.budgetPath === 'instrumented'
					? '^C 或“杀掉卡住的进程”只会杀掉正在跑的那一个进程（SIGKILL，shell 看到 137 并继续）；' +
						'“重启客机”会终止整个 Worker（memfs 里装的东西全丢）。'
					: '没有插桩就没有进程能读到杀掉请求，只能“重启客机”（会终止整个 Worker）。';
				localWrite('\r\n[watchdog] 客机 ' + seconds + ' 秒没有读取终端输入（tty 心跳停止）。' +
					'这不是 CPU 超限：一条不读终端的长计算也会触发同样的提示，算完会自己恢复。' +
					cause + action + '\r\n');
			}
			renderLiveness();
		} else if (status.wedge && (quietMs < STALL_MS || !guestRunning)) {
			if (stallNoticeShown) note('stall cleared');
			status.wedge = null;
			stallNoticeShown = false;
			killNoticeShown = false;
			renderLiveness();
		}
	}

	function screenText() {
		try {
			const buffer = term.buffer.active;
			const total = buffer.length;
			const start = Math.max(0, total - SCREEN_LINES);
			const lines = [];
			for (let i = start; i < total; i++) {
				const row = buffer.getLine(i);
				lines.push(row ? row.translateToString(true) : '');
			}
			return lines.join('\n');
		} catch {
			return '';
		}
	}

	// ---- worker --------------------------------------------------------------
	function handleMessage(message) {
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'stage': {
				status.stage = message.stage;
				if (message.env) {
					status.workerEnv = message.env;
					note('worker scope=' + message.env.scope +
						' coi=' + message.env.crossOriginIsolated +
						' sab=' + message.env.sharedArrayBuffer);
				}
				if (message.stage === 'tty-attached') {
					/* Loud layout handshake.  CTRL_BYTES grew from 64 to 72 when
					 * OUT_NOTIFY/WORKER_BEAT were appended; a page and a Worker
					 * from different builds must never quietly share a SAB (the
					 * Worker checks the byte length too). */
					const gotBytes = Number(message.sabBytes) || 0;
					const gotInts = Number(message.ctrlInts) || 0;
					if (gotBytes !== TTY_LAYOUT.sabBytes ||
						gotInts !== TTY_LAYOUT.ctrlInts) {
						fail('TTY layout mismatch: this page expects ' +
							TTY_LAYOUT.ctrlInts + ' control ints / ' +
							TTY_LAYOUT.sabBytes + ' B, but the Worker reported ' +
							gotInts + ' ints / ' + gotBytes + ' B. Reload the page: ' +
							'a cached alpine-worker.bundle.js?v=' + ASSET_VERSION +
							' does not match this alpine-page.js.');
						return;
					}
					status.layout = {
						ctrlInts: gotInts,
						ctrlBytes: Number(message.ctrlBytes) || gotInts * 4,
						sabBytes: gotBytes,
						ok: true,
					};
				}
				if (message.stage === 'budget') {
					status.budgetPath = message.budget.path;
					status.budgetLoops = message.budget.loops | 0;
					status.budgetModules = message.budget.modules || [];
					status.budgetFailures = message.budget.failures || [];
					status.budgetInstallMs = message.budget.elapsedMs | 0;
					status.budgetShell = message.budget.shell;
					note('budget: path=' + message.budget.path +
						' shell=' + (message.budget.shell || '?') +
						' loops=' + (message.budget.loops | 0) +
						' modules=' + status.budgetModules.length +
						' failures=' + status.budgetFailures.length +
						' in ' + status.budgetInstallMs + ' ms');
				}
				if (message.stage === 'budget-fallback') {
					status.budgetWarning = message.warning || 'no loop instrumentation';
					status.budgetPath = 'fallback';
					status.budgetFailures = (message.budget && message.budget.failures) || [];
					note('budget fallback: ' + status.budgetWarning);
				}
				if (message.options) status.options = message.options;
				if (message.image) status.imageMeta = message.image;
				if (message.stage === 'net-bridge') {
					status.netBridge = {
						ready: message.ready === true,
						error: message.error || '',
						workerUrl: message.workerUrl,
						relay: message.relay || '',
						doh: message.doh,
					};
					if (netState) {
						netState.textContent = status.netBridge.ready
							? (status.netBridge.relay
								? 'network: relay ' + status.netBridge.relay
								: 'network: no relay yet (external TCP will report an error)')
							: 'network: bridge unavailable — ' + status.netBridge.error;
					}
					note('net bridge ready=' + status.netBridge.ready +
						' relay=' + (status.netBridge.relay || '(none)') +
						(status.netBridge.error ? ' error=' + status.netBridge.error : ''));
				}
				note('stage ' + message.stage +
					(message.image ? ' (' + JSON.stringify(message.image) + ')' : ''));
				render();
				return;
			}
			case 'meta': {
				status.image = message.image;
				note('image installed: ' + JSON.stringify({
					entries: message.image.entries,
					files: message.image.files,
					links: message.image.links,
					bytes: message.image.copiedBytes,
				}));
				return;
			}
			case 'tty-out': {
				// The Worker wrote guest bytes into the OUT ring (event-driven
				// pump; see OUT_NOTIFY in tty-layout.mjs).
				pumpNow('tty-out');
				return;
			}
			case 'stats': {
				status.stats = message;
				status.guestOutBytes = message.guestOutBytes;
				status.guestInBytes = message.guestInBytes;
				status.readCalls = message.readCalls;
				status.waitCalls = message.waitCalls;
				// Worker-side network counters (relay/DoH activity, last error)
				// are evidence for the page and the headless checker.
				if (message.net) status.net = message.net;
				return;
			}
			case 'error': {
				status.workerError = message;
				note('worker error at ' + message.stage + ': ' + message.error);
				fail(message.error + (message.stack ? '\n' + message.stack : ''));
				return;
			}
			case 'exit': {
				status.exit = message;
				status.rc = message.rc;
				status.elapsedMs = message.elapsedMs;
				if (message.stats) status.stats = message.stats;
				if (message.net) status.net = message.net;
				if (message.budget) status.budgetExit = message.budget;
				note('guest exited rc=' + message.rc +
					(message.error ? ' error=' + message.error : ''));
				finished = true;
				if (message.error) {
					showExitError(message.error);
					markGuestFault(message.error);
					setState('FAILED');
				} else {
					setState('DONE');
				}
				renderLiveness();
				return;
			}
			default:
				note('worker message ' + JSON.stringify(message).slice(0, 300));
		}
	}

	function startWorker() {
		workerSab = createTtySab();
		const views = attachTtyViews(workerSab);
		ctrl = views.ctrl;
		inRing = views.input;
		outRing = views.output;
		Atomics.store(ctrl, I.COLS, status.cols);
		Atomics.store(ctrl, I.ROWS, status.rows);
		/* A fresh Worker is a fresh heartbeat: never carry the old one's stall
		 * age into the new boot. */
		lastBeat = -1;
		lastBeatAt = Date.now();
		lastBudgetEdges = 0;
		lastBudgetAt = Date.now();
		status.budgetSpent = 0;
		status.killPending = false;
		lastOutAt = Date.now();
		stallNoticeShown = false;
		status.wedge = null;
		status.guestFault = null;

		try {
			worker = new Worker(status.workerUrl, {
				type: 'module',
				name: 'wasm-alpine-tty',
			});
		} catch (error) {
			fail('cannot create ' + status.workerUrl + ': ' + error);
			return;
		}
		status.worker = true;
		const epoch = ++workerEpoch;

		worker.onmessage = (event) => {
			// A terminated Worker's queued messages must not touch the state of
			// the one that replaced it.
			if (epoch !== workerEpoch) return;
			handleMessage(event.data);
		};
		worker.onerror = (event) => {
			if (epoch !== workerEpoch) return;
			const message = 'Worker error: ' + (event.message || 'unknown') +
				(event.filename ? ' at ' + event.filename + ':' + event.lineno : '');
			if (typeof event.preventDefault === 'function') event.preventDefault();
			fail(message);
		};
		worker.onmessageerror = () => {
			if (epoch !== workerEpoch) return;
			fail('Worker message could not be deserialized');
		};

		worker.postMessage({
			type: 'start',
			sab: workerSab,
			cols: status.cols,
			rows: status.rows,
			// The TTY Worker starts the nested net Worker with the same cache
			// key, so a deploy never pairs a fresh page with a stale worker.
			assetVersion: ASSET_VERSION,
			net: status.netConfig,
		});
		note('worker started; SAB ' + TTY_LAYOUT.sabBytes + ' bytes (' +
			TTY_LAYOUT.ctrlInts + ' control ints, incl. WORKER_BEAT/OUT_NOTIFY); ' +
			status.cols + 'x' + status.rows + '; hostExec disabled; relay=' +
			(status.netConfig.relayUrl || '(none)'));
		setState('STARTING');
		/* Backstop only; the terminal itself is driven by the Worker's
		 * `tty-out` message (see pumpNow).  Same 200 ms budget as
		 * web/x64-alpine: ~0.05 % of a core, and a hidden tab may throttle it
		 * to 1/min without stalling output. */
		drainTimer = setInterval(() => pumpNow('backstop'), PUMP_MS);
	}

	/* Tear the current Worker down and reset every page-side tty view.  This
	 * is the only terminate path the page has: the guest cannot kill its own
	 * Worker, and a call-free loop never returns to a point where any guest
	 * code could run. */
	function stopWorker() {
		if (drainTimer) {
			clearInterval(drainTimer);
			drainTimer = null;
		}
		if (ctrl) {
			try {
				Atomics.store(ctrl, I.PAGE_CLOSED, 1);
				Atomics.notify(ctrl, I.OUT_TAIL);
				Atomics.notify(ctrl, I.IN_HEAD);
			} catch { /* the old SAB is irrelevant now */ }
		}
		if (worker) {
			try { worker.terminate(); } catch { /* already gone */ }
			worker = null;
		}
		workerEpoch += 1;
		status.worker = false;
		ctrl = null;
		inRing = null;
		outRing = null;
		workerSab = null;
		pendingInput = [];
		transcript = '';
		localEcho = '';
		lineText = '';
		historyIndex = history.length;
		historyDraft = '';
		interactive = false;
		interactiveCommand = '';
		interactiveTail = '';
		status.termBytes = 0;
		status.stats = null;
		status.exit = null;
		status.error = null;
		status.promptSeen = false;
		status.wedge = null;
		status.guestFault = null;
		/* A fresh Worker re-instruments the image from scratch: never carry the
		 * old session's budget report into the new one. */
		status.budgetPath = null;
		status.budgetLoops = 0;
		status.budgetModules = [];
		status.budgetFailures = [];
		status.budgetWarning = null;
		status.budgetInstallMs = 0;
		status.killRequests = 0;
		status.killPending = false;
		lastBudgetEdges = 0;
		lastBudgetAt = Date.now();
		killNoticeShown = false;
		finished = false;
		inputClosed = false;
		lastBeat = -1;
		lastBeatAt = Date.now();
		lastOutAt = Date.now();
		stallNoticeShown = false;
		if (errBox) {
			errBox.hidden = true;
			errBox.textContent = '';
		}
		/* The new guest gets a clean screen: the old transcript would mix two
		 * different root filesystems (the memfs reset loses apk-installed
		 * packages), and the wedged command's output is no longer real. */
		try {
			if (typeof term.reset === 'function') term.reset();
			else term.clear();
		} catch { /* renderer-only */ }
		render();
	}

	/* Restart = terminate + fresh Worker with the same image.  This is what the
	 * HUD's 重启客机 button does, and the only recovery a wedged guest has. */
	function restartGuest(reason) {
		if (!status.sabAvailable) {
			note('restart requested but SharedArrayBuffer is unavailable');
			return false;
		}
		note('restart requested: ' + String(reason || 'HUD liveness notice'));
		stopWorker();
		startWorker();
		return true;
	}

	window.addEventListener('beforeunload', () => {
		if (!ctrl) return;
		Atomics.store(ctrl, I.PAGE_CLOSED, 1);
		Atomics.notify(ctrl, I.OUT_TAIL);
		Atomics.notify(ctrl, I.IN_HEAD);
	});

	// ---- boot ----------------------------------------------------------------
	render();
	applySize(100, 30, true);
	setTimeout(() => applySize(0, 0, false), 250);
	setTimeout(() => applySize(status.cols, status.rows, true), 1000);

	if (location.protocol !== 'http:' && location.protocol !== 'https:') {
		fail('page must be served over http(s): SAB/Workers need a real origin');
		return;
	}
	if (!status.crossOriginIsolated) {
		// coi-serviceworker.js reloads the page once with COOP/COEP.  If that
		// cannot happen, the SAB below will throw and the page says so.
		status.stage = 'waiting-cross-origin-isolation';
		render();
		setTimeout(() => {
			if (!window.crossOriginIsolated && !finished) {
				fail(
					'crossOriginIsolated is false: serve COOP same-origin + ' +
					'COEP require-corp, or let coi-serviceworker.js take over'
				);
			}
		}, 12000);
		return;
	}
	// Build the page-side Tab completion map.  It is fetched in parallel with
	// the worker and falls back to the static image map if image.json is not
	// served; either way Tab never writes bytes into the guest ring.
	initCompletionPaths();
	loadCompletionPaths();
	/* Liveness: the HUD notice + "restart the guest" are the only actions this
	 * page offers when the tty is not being consumed (see checkLiveness) or
	 * the guest process tree is gone.  Never automatic. */
	if (wedgeRestartBtn) {
		wedgeRestartBtn.addEventListener('click', () => {
			restartGuest('HUD 重启客机 button');
		});
	}
	if (wedgeKillBtn) {
		wedgeKillBtn.addEventListener('click', () => {
			if (!requestKill('HUD 杀掉卡住的进程 button')) {
				note('kill button: no instrumentation, offering 重启客机 instead');
			}
		});
	}
	/* A message task is not a timer: when the tab comes back, drain before the
	 * next 200 ms backstop tick instead of waiting for it. */
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) pumpNow('visibility');
	});
	startWorker();
})();
