/*
 * page.js — xterm.js is the c6os TTY.
 *
 * The page is transport only:
 *   - every xterm `onData` string is UTF-8 encoded and pushed raw into the SAB
 *     input ring (no line buffer, no history, no command parsing);
 *   - every byte in the SAB output ring is written to xterm in order;
 *   - the Worker owns c6os, the image VFS and the lifted Alpine BusyBox.
 *
 * There is deliberately no page-side command execution path: the guest wasm
 * contains the program (interactive Alpine BusyBox ash, built by x64lang),
 * and the page cannot add, edit or run anything.  The guest shell's
 * `uya-agent` builtin asks c6os to load the prebuilt uya-agent TUI module;
 * the page only moves keystrokes and terminal bytes.
 *
 * `window.__C6OS` is the acceptance surface used by check-page.mjs:
 *   termText()   -> every byte received from the Worker (guest output + echo)
 *   screenText() -> rendered xterm buffer
 *   type(text)   -> same bytes path as a keyboard onData event
 *   status()     -> SAB counters, worker stage, exit stats
 *   upload(input, name) -> boot from a local .c6img(.gz) firmware file
 */
import {
	TTY_LAYOUT,
	TTY_INDEX as I,
	attachTtyViews,
	createTtySab,
} from './tty-layout.mjs';
import { LOAD_ASSETS, LoadProgressUi, streamFetchBytes } from './load-progress.mjs';
import { parseFirmwareContainer } from './image-firmware.mjs';
import {
	HOSTFS,
	createHostFsSab,
	fileSystemAccessSupported,
	forgetHostDir,
	hostDirPermission,
	loadHostDir,
	persistHostDir,
	sendHostCommand,
	validateMountPoint,
} from './hostdir-fs.mjs';
import { HostFsExecutor } from './hostdir-executor.mjs';

(() => {
	'use strict';

	/* Optional per-page configuration, set by a small inline script before
	 * this module loads (see index.html). */
	const PAGE = window.__C6OS_PAGE || {};

	/* Host logging is opt-in: `debug: true` in the page config, or the URL
	 * query `?debug=1` / `?debug` / `?debug=true`.  With logging off the page
	 * prints nothing to xterm or the host console; guest bytes are unaffected
	 * and fatal errors always reach the #err box + console.error. */
	const debugParam = new URLSearchParams(location.search).get('debug');
	const DEBUG = PAGE.debug === true ||
		debugParam === '' || debugParam === '1' || debugParam === 'true';
	const enc = new TextEncoder();
	const decoder = new TextDecoder('utf-8');
	const MAX_TRANSCRIPT = 1024 * 1024;
	/* Upload bound: a firmware file larger than this is rejected before it is
	 * read into memory.  The Alpine image is ~8 MB and a big distro rootfs is
	 * tens of MB, so 256 MiB leaves generous headroom without letting a stray
	 * multi-GB file wedge the tab. */
	const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

	/* Asset URLs are configurable as relative strings (document-relative);
	 * the fallbacks are page-module-relative so the page works at a server
	 * root and under a GitHub project-page prefix such as c6os/.  The
	 * Worker receives absolute URLs: its own relative fetches would resolve
	 * against the web/ directory instead of the document. */
	function assetUrl(value, pageRelativeFallback) {
		return value
			? new URL(value, document.baseURI).href
			: new URL(pageRelativeFallback, import.meta.url).href;
	}

	const stateEl = document.getElementById('state');
	const stageEl = document.getElementById('stage');
	const countersEl = document.getElementById('counters');
	const uploadStatusEl = document.getElementById('upload-status');
	const hostdirOpenBtn = document.getElementById('hostdir-open');
	const hostdirPointInput = document.getElementById('hostdir-point');
	const hostdirRemountBtn = document.getElementById('hostdir-remount');
	const hostdirUnmountBtn = document.getElementById('hostdir-unmount');
	const hostdirStatusEl = document.getElementById('hostdir-status');
	const isolationEl = document.getElementById('isolation');
	const wedgeEl = document.getElementById('wedge');
	const wedgeTextEl = document.getElementById('wedge-text');
	const wedgeRestartBtn = document.getElementById('wedge-restart');
	const errEl = document.getElementById('err');
	const termEl = document.getElementById('term');

	/* ---- loading progress ------------------------------------------------- */
	/* One absolute URL per boot asset: the same values are handed to the
	 * Worker, and the retry button replays exactly one of them, so a single
	 * failed fetch never re-downloads the assets that already arrived. */
	/* The uya-agent module is delivered gz-only (its raw form exceeds the
	 * GitHub 100 MB per-file limit); keep the encoding next to the URL so the
	 * Worker gets the right field and the retry button the right URL. */
	const LOAD_AGENT = PAGE.agentGzUrl === null
		? (PAGE.agentUrl === null
			? null
			: { url: assetUrl(PAGE.agentUrl, '../build/uya-agent-tui.wasm'), gzip: false })
		: { url: assetUrl(PAGE.agentGzUrl, '../build/uya-agent-tui.wasm.gz'), gzip: true };

	const LOAD_URLS = {
		kernel: assetUrl(PAGE.c6osUrl, '../c6os/build/wasm-load/c6os.wasm'),
		guest: assetUrl(PAGE.guestUrl, '../build/busybox-sh-uya.wasm'),
		agent: LOAD_AGENT ? LOAD_AGENT.url : null,
		manifest: assetUrl(PAGE.imageManifestUrl, '../image/manifest.json'),
		image: assetUrl(PAGE.imageBlobUrl, '../image/image.bin'),
	};

	const query = new URLSearchParams(location.search);
	/* `?noprogress=1` is the A/B control for the progress-overhead
	 * measurement: the Worker stages the identical boot but posts no per-chunk
	 * samples, and the overlay does no DOM work at all. */
	const PROGRESS = !query.has('noprogress');
	/* Test-only (honest) failure injection: `?fail=<asset id>` makes the FIRST
	 * attempt for that one asset use a URL that 404s; the retry button then
	 * re-runs it against the real URL.  check-load-progress.mjs uses it to
	 * exercise the error/retry path without a broken deployment. */
	const failAsset = query.get('fail');
	const FAIL_FIRST = failAsset && LOAD_URLS[failAsset]
		? {
			id: failAsset,
			url: new URL('./__load-progress-404__/' + failAsset + '.bin', document.baseURI).href,
		}
		: null;

	/* The overlay is part of index.html (visible at first paint); this object
	 * only fills it in.  It must never be able to stop the boot, so a failure
	 * to construct it is logged and ignored. */
	const loadRoot = document.getElementById('boot-loader');
	let loadUi = null;
	try {
		loadUi = new LoadProgressUi({
			root: PROGRESS ? loadRoot : null,
			assets: LOAD_ASSETS,
			onRetry: (id) => retryAsset(id),
		});
		/* Publish window.__C6OS_load immediately: the tests (and anyone
		 * looking) can see the phase machine before the first byte. */
		loadUi.probe();
		if (!PROGRESS && loadRoot) loadRoot.hidden = true;
	} catch (err) {
		console.error('[c6os-page] load-progress UI failed: ' + ((err && err.message) || err));
	}

	/* Boot is "done" for the page when the first guest byte reaches xterm:
	 * that byte is the ash prompt/banner, so the overlay disappears exactly
	 * when the terminal has something real in it, and keystrokes are refused
	 * until then. */
	let bootDone = false;
	let shellStartedAt = 0;

	function retryAsset(id) {
		if (!worker) return { ok: false, error: 'worker not running' };
		const url = LOAD_URLS[id] || null;
		worker.postMessage({ type: 'retry', id: String(id || ''), url });
		return { ok: true, id, url };
	}

	function finishBoot() {
		if (bootDone) return;
		bootDone = true;
		if (loadUi) {
			if (shellStartedAt) {
				loadUi.finishPhase('shell', performance.now() - shellStartedAt);
			}
			loadUi.finish();
		}
		/* Now the terminal is the thing to look at (and to type into).  The
		 * cursor starts blinking only here: before this point the input gate
		 * is closed (see term.onData), so a blinking cursor would be a lie. */
		try { term.focus(); } catch { /* renderer-only */ }
		armCursorBlink('boot');
		renderHud();
	}

	const status = {
		state: 'BOOT',
		stage: 'initial',
		worker: false,
		crossOriginIsolated: window.crossOriginIsolated === true,
		sabAvailable: typeof SharedArrayBuffer === 'function',
		cols: PAGE.cols || 100,
		rows: PAGE.rows || 30,
		termBytes: 0,
		/* Effective terminal cursor state, owned by armCursorBlink(): true only
		 * while the guest shell exists, the page is visible and the blink
		 * policy is enabled (?noblink=1 turns it off).  xterm draws the
		 * inactive outline by itself while the terminal is not focused. */
		cursorBlink: false,
		cursorInactiveStyle: 'outline',
		error: null,
		meta: null,
		counter: null,
		stats: null,
		exit: null,
		/* Guest software-MMU capability, reported by the Worker after the
		 * guest instance exists: 'soft' | 'none' | null (not yet known).
		 * `mmuApi` lists the exported x64_mmu_* names.  Presence is a
		 * capability claim; it is not proof that every access uses the page
		 * table (see README "Software MMU"). */
		mmu: null,
		mmuApi: [],
		requireSoftMmu: PAGE.requireSoftMmu === true,
		/* Last accepted manual firmware upload: { name, bytes, encoding,
		 * entries, blobBytes, source:'upload' }.  Bytes is the file size as
		 * read from disk; encoding is 'gzip' for .c6img.gz, 'raw' for a bare
		 * container.  `uploadError` is the last rejected upload reason. */
		upload: null,
		uploadError: null,
		uploadMaxBytes: MAX_UPLOAD_BYTES,
		/* Host directory mount ("打开本机目录…"): one local directory the user
		 * grants with showDirectoryPicker(), mounted at /host in the guest.
		 * `supported` is the File System Access API probe; `mounted` flips only
		 * when the Worker confirms it installed the mount; `lastError` is the
		 * honest reason nothing is mounted (unsupported browser, cancelled
		 * picker, denied permission). */
		hostDir: {
			supported: fileSystemAccessSupported(),
			point: '/host',
			mounted: false,
			name: '',
			lastError: null,
			/* Stable reason code of the last refusal (see validateMountPoint):
			 * 'root', 'nested', 'image-collision', ... plus the human message in
			 * lastError; null when the last action succeeded. */
			code: null,
			restorable: false,
			permission: null,
			requests: 0,
			ops: 0,
			reads: 0,
			writes: 0,
			bytesRead: 0,
			bytesWritten: 0,
			workerMounts: [],
		},
		/* Non-null while the tty is not being consumed: { seconds, queued,
		 * pendingOut, outQuietSeconds, beat }.  Set by checkLiveness(); shown
		 * in the HUD so "nothing happens when I type" has a reason on screen
		 * instead of a silent dead terminal. */
		wedge: null,
		workerLog: [],
	};

	/* Cursor policy (the whole story is in the "cursor blink" block below):
	 * `cursorBlink` starts false because the input gate is still closed until
	 * the shell prompt exists, and armCursorBlink() turns it on at finishBoot.
	 * When the terminal is not focused xterm draws `cursorInactiveStyle`
	 * instead - 'outline' is xterm's own default and is written out here so
	 * the unfocused look is a decision, not a default we happened to inherit. */
	const term = new Terminal({
		cols: status.cols,
		rows: status.rows,
		scrollback: 5000,
		cursorBlink: false,
		cursorInactiveStyle: 'outline',
		// Guest bytes already carry the CRLF the tty line discipline's OPOST
		// adds; a real terminal must not rewrite the stream.
		convertEol: false,
		fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
		fontSize: 14,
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
	/* No auto-focus here: the boot overlay covers the terminal and the page
	 * takes focus only once the shell prompt exists (finishBoot).  A click
	 * still focuses it while the overlay is up - harmless, the input gate in
	 * term.onData keeps those bytes out of a guest that is not running yet. */
	termEl.addEventListener('mousedown', () => term.focus());

	/* ---- caret idle suppression (what makes the blinking cursor cheap) ---- */
	/* xterm puts keyboard input in a hidden <textarea>.  While that textarea
	 * is focused AND editable, Chrome blinks its (invisible, off-screen) caret
	 * about twice a second, and every caret tick runs a main-thread lifecycle
	 * that re-styles any active CSS animation - including the cursor blink
	 * below.  That is worth ~2 style recalcs/s for a cursor that changes
	 * twice a second, forever.  While the user is not typing we therefore make
	 * the textarea readOnly: focus and keydown handling are unchanged (xterm
	 * sends each key from keydown, and we have measured the guest still
	 * receives it), but Chrome stops the caret timer, so the composited cursor
	 * animation costs no style recalcs at all.
	 *
	 * Any real input turns the textarea editable again *before* the browser
	 * acts on that event, so IME composition and paste keep their normal
	 * editable path; compositionstart..compositionend are never allowed to idle
	 * out from under an open composition.  The helper textarea is 0x0,
	 * off-screen and opacity:0 - its readOnly state is not user-visible. */
	const CARET_IDLE_MS = 400;
	const helperTextarea = termEl.querySelector('.xterm-helper-textarea');
	let caretIdleTimer = 0;
	let caretComposing = false;

	function caretIdleNow() {
		if (!helperTextarea || caretComposing) return;
		helperTextarea.readOnly = true;
	}

	function caretActive() {
		if (!helperTextarea) return;
		/* disableStdin is xterm's own reason to keep the textarea readOnly. */
		if (term.options.disableStdin !== true) helperTextarea.readOnly = false;
		if (caretIdleTimer) clearTimeout(caretIdleTimer);
		caretIdleTimer = setTimeout(() => {
			caretIdleTimer = 0;
			caretIdleNow();
		}, CARET_IDLE_MS);
	}

	if (helperTextarea) {
		/* Capture phase: we run before xterm's own handlers, so the textarea is
		 * already editable when the event's default action (composition/paste)
		 * is evaluated. */
		for (const name of ['keydown', 'keyup', 'beforeinput', 'input', 'paste',
			'cut', 'copy', 'focus', 'pointerdown']) {
			helperTextarea.addEventListener(name, caretActive, true);
		}
		helperTextarea.addEventListener('compositionstart', () => {
			caretComposing = true;
			caretActive();
		}, true);
		helperTextarea.addEventListener('compositionupdate', caretActive, true);
		helperTextarea.addEventListener('compositionend', () => {
			caretComposing = false;
			caretActive();
		}, true);
		helperTextarea.addEventListener('blur', () => {
			caretComposing = false;
			if (caretIdleTimer) { clearTimeout(caretIdleTimer); caretIdleTimer = 0; }
			helperTextarea.readOnly = true;
		}, true);
		caretIdleNow();
	}

	/* ---- cursor blink ------------------------------------------------------ */
	/* A real terminal blinks its cursor while you are typing into it and shows
	 * a hollow (inactive) cursor when it does not have focus.  xterm already
	 * implements both halves: the blink is a CSS animation on the cursor cell
	 * and it is applied only while the terminal textarea has focus; otherwise
	 * the renderer draws `cursorInactiveStyle` ('outline').  The animation
	 * itself is replaced in index.html: xterm 6 animates the cursor cell's
	 * `background-color`/`color`, which Chrome recalculates style for on every
	 * animation frame (~60 recalcs/s); the page's rule swaps in a compositor-only
	 * `opacity` blink, and the caret idle suppression above keeps the focused
	 * textarea's caret timer from dragging it back onto the main thread.
	 * What is left for the page is a *policy* on top of that, because two of
	 * its states must not blink even when the terminal has focus:
	 *
	 *   - before the guest shell exists the input gate below is still closed,
	 *     so a blinking cursor would claim "type here" while every byte is
	 *     dropped.  `cursorBlink` therefore starts false and is armed by
	 *     finishBoot(), which is also the moment the terminal takes focus;
	 *   - a hidden page (background tab) must not keep the cursor animation
	 *     (and its repaint wakeups) alive: cursorBlink is switched off while
	 *     document.visibilityState is 'hidden' and back on when it is shown.
	 *
	 * Every state change goes through armCursorBlink(), which recomputes the
	 * flag from those three inputs only.  That is what keeps the guest-output,
	 * reboot (term.reset()) and focus-handover paths from leaving it off: none
	 * of them may write cursorBlink directly.
	 *
	 * `?noblink=1` is the honest A/B control for measuring the idle cost: the
	 * identical page and guest, with the blink policy disabled. */
	const CURSOR_BLINK = PAGE.cursorBlink !== false && !query.has('noblink');
	/* The inactive look is a decision: xterm's default outline, kept. */
	const CURSOR_INACTIVE_STYLE = 'outline';
	let cursorBlinkWanted = false;

	function pageVisible() {
		return document.visibilityState !== 'hidden';
	}

	/* Returns the effective cursorBlink value now in force.  Focus is not an
	 * input: xterm itself suppresses the animation while the terminal is not
	 * focused.  `reason` is only used for the ?debug=1 log line. */
	function armCursorBlink(reason) {
		const on = CURSOR_BLINK && bootDone && pageVisible();
		if (on !== cursorBlinkWanted) {
			cursorBlinkWanted = on;
			try {
				term.options.cursorBlink = on;
			} catch { /* renderer-only */ }
			if (DEBUG) {
				console.log('[c6os-page] cursor blink ' + (on ? 'on' : 'off') +
					(reason ? ' (' + reason + ')' : ''));
			}
		}
		status.cursorBlink = on;
		return on;
	}

	document.addEventListener('visibilitychange', () => armCursorBlink('visibility'));

	/* ---- geometry: the terminal follows the page -------------------------- */
	/* The page used to be pinned to 100x30, so only a small block of a normal
	 * viewport was used and the guest was told the same wrong size through
	 * the SAB COLS/ROWS words (the adapter answers TIOCGWINSZ from them).
	 * fitTerminal() sizes xterm to the #term box; it runs once after open()
	 * and *before* the Worker starts, so the guest's very first windowSize()
	 * already matches the page, then again on window resize / font load. */
	const FIT = Object.freeze({
		minCols: 20, maxCols: 300,
		minRows: 5, maxRows: 120,
		fallbackCellW: 9, fallbackCellH: 18,
	});

	/* Cell metrics live in the renderer's dimensions (xterm >= 5).  Before
	 * the first render / before the webfont lands they can be absent, so a
	 * conservative default keeps the fit in a sane range; the fonts.ready
	 * re-fit replaces it with real metrics. */
	function cellSize() {
		try {
			const core = term._core;
			const dims = core && core._renderService && core._renderService.dimensions;
			const cell = dims && dims.css && dims.css.cell;
			if (cell && cell.width > 0 && cell.height > 0) {
				return { w: cell.width, h: cell.height };
			}
		} catch {
			/* xterm internals moved: fall through to the default */
		}
		return { w: FIT.fallbackCellW, h: FIT.fallbackCellH };
	}

	function clampInt(value, lo, hi) {
		const n = Math.floor(Number(value) || 0);
		return Math.max(lo, Math.min(hi, n));
	}

	/* Usable pixels of #term: its client box minus the CSS padding, or the
	 * window minus the HUD when the container has no measurable box. */
	function fitBox() {
		if (termEl) {
			const cs = getComputedStyle(termEl);
			const w = termEl.clientWidth -
				(parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
			const h = termEl.clientHeight -
				(parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
			if (w > 0 && h > 0) return { w, h };
		}
		const hud = document.getElementById('hud');
		const hudH = hud ? hud.getBoundingClientRect().height : 30;
		return {
			w: Math.max(0, window.innerWidth || 1280),
			h: Math.max(0, (window.innerHeight || 900) - hudH),
		};
	}

	function fitTerminal() {
		const cell = cellSize();
		const box = fitBox();
		const cols = clampInt(box.w / cell.w, FIT.minCols, FIT.maxCols);
		const rows = clampInt(box.h / cell.h, FIT.minRows, FIT.maxRows);
		/* #term is a fixed full-viewport box in index.html, so only xterm is
		 * resized to fill it: the element keeps its CSS size and the pixel
		 * size is never written, which would fight the CSS layout. */
		term.resize(cols, rows); /* -> onResize -> SAB COLS/ROWS + RESIZE_SEQ */
		status.cols = cols;
		status.rows = rows;
		renderHud();
		return { cols, rows, cell, box };
	}

	let fitTimer = 0;
	function scheduleFit() {
		if (fitTimer) clearTimeout(fitTimer);
		fitTimer = setTimeout(() => { fitTimer = 0; fitTerminal(); }, 80);
	}
	window.addEventListener('resize', scheduleFit);
	/* The monospace cell changes once the webfont (if any) has loaded; the
	 * first fit may therefore run on fallback metrics. */
	if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
		document.fonts.ready.then(() => scheduleFit()).catch(() => {});
	}
	if (typeof ResizeObserver === 'function' && termEl) {
		/* Only re-fit when the container box really changed, so the observer
		 * cannot loop on the resize it just caused. */
		let observedW = 0;
		let observedH = 0;
		const observer = new ResizeObserver(() => {
			if (termEl.clientWidth === observedW && termEl.clientHeight === observedH) return;
			observedW = termEl.clientWidth;
			observedH = termEl.clientHeight;
			scheduleFit();
		});
		observer.observe(termEl);
	}

	let ctrl = null;
	let inRing = null;
	let outRing = null;
	let worker = null;
	let transcript = '';
	let pendingInput = [];
	let drainTimer = 0;
	let flushTimer = 0;
	/* Last accepted manual firmware: { name, bytes: Uint8Array (the file as
	 * read from disk) }.  startWorker() sends it to the Worker, which inflates
	 * and parses it exactly like the URL path parses image/manifest.json. */
	let pendingImage = null;
	/* One upload at a time; a second change event while inflating is ignored. */
	let uploadBusy = false;
	/* Set only once the page's prerequisites hold (http(s), isolated, SAB) and
	 * the initial Worker has been started: an upload before that is rejected
	 * instead of trying to boot a Worker that cannot run. */
	let pageReady = false;

	/* ---- page log lines (host console, NOT guest output) ----------------- */
	/* Host lines are queued until the guest's OUT ring is empty, so the page
	 * never interleaves a "[c6os] ..." line in the middle of guest output that
	 * is still in flight.  They are also kept out of `transcript`. */
	const hostQueue = [];
	function flushHost() {
		if (ctrl) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			if (head !== tail) return;
		}
		while (hostQueue.length) term.write(hostQueue.shift());
	}
	function hostLine(text) {
		if (!DEBUG) return;
		hostQueue.push('\x1b[2m[c6os] ' + String(text).replace(/\r?\n/g, '\r\n\x1b[2m[c6os] ') + '\x1b[0m\r\n');
		flushHost();
	}

	/* User-action feedback for the host-directory mount.  Unlike hostLine() it
	 * is not gated by ?debug: mounting a directory is something the user just
	 * did, and its confirmation has to be visible.  It is written straight to
	 * the terminal stream (where the user is looking) and kept out of
	 * `transcript`, which stays guest output only. */
	function hostNotice(text) {
		const line = '[c6os] ' + String(text);
		note(line);
		try {
			term.write('\r\n\x1b[2m' + line + '\x1b[0m\r\n');
		} catch { /* renderer-only */ }
	}

	function note(line) {
		const text = String(line);
		status.workerLog.push(text);
		if (status.workerLog.length > 200) status.workerLog.shift();
		if (DEBUG) console.log('[c6os-page] ' + text);
	}

	function renderHud() {
		stateEl.textContent = status.state;
		stateEl.className = status.state === 'DONE' ? 'ok' : status.state === 'FAILED' ? 'bad' : '';
		stageEl.textContent = status.stage ? '/ ' + status.stage : '';
		isolationEl.className = status.crossOriginIsolated && status.sabAvailable ? 'ok' : 'bad';
		let isolationText = status.crossOriginIsolated && status.sabAvailable
			? 'crossOriginIsolated'
			: 'NOT isolated';
		/* Compact MMU capability indicator.  Only shown once the Worker has
		 * reported it; the text is UI, not a host log. */
		if (status.mmu === 'soft' || status.mmu === 'none') {
			isolationText += ' · MMU ' + status.mmu;
		}
		isolationEl.textContent = isolationText;
		if (ctrl) {
			countersEl.textContent =
				`write ${Atomics.load(ctrl, I.C6_WRITE_CALLS)} calls / ${Atomics.load(ctrl, I.C6_WRITE_BYTES)} B` +
				` · echo ${Atomics.load(ctrl, I.TTY_ECHO_BYTES)} B` +
				` · read ${Atomics.load(ctrl, I.READ_CALLS)} calls / ${Atomics.load(ctrl, I.GUEST_IN_BYTES)} B`;
		}
		if (uploadStatusEl) {
			uploadStatusEl.textContent = status.upload
				? '· image ' + status.upload.name + ' (' + status.upload.encoding + ', ' +
					status.upload.entries + ' files, ' + status.upload.blobBytes + ' B)'
				: '';
		}
		/* Host directory: the unmount button only exists while something is
		 * mounted, and the status line stays silent until there is news. */
		if (hostdirStatusEl) {
			const h = status.hostDir;
			hostdirStatusEl.textContent = h.lastError
				? '· host dir: ' + h.lastError
				: (h.mounted ? '· ' + h.point + ' ← ' + (h.name || 'local dir') : '');
			/* A refusal is shown in a warning colour until the next success. */
			hostdirStatusEl.dataset.bad = h.lastError ? '1' : '0';
		}
		if (hostdirUnmountBtn) hostdirUnmountBtn.hidden = status.hostDir.mounted !== true;
		if (hostdirRemountBtn) hostdirRemountBtn.hidden = status.hostDir.mounted !== true;
		/* "Nothing happens when I type" gets a visible reason: the tty has
		 * bytes nothing is reading (see checkLiveness).  Hiding the notice is
		 * automatic as soon as the guest consumes input again. */
		if (wedgeEl) {
			const w = status.wedge;
			wedgeEl.hidden = !w;
			if (w && wedgeTextEl) {
				wedgeTextEl.textContent = '客机 ' + w.seconds + ' 秒未读输入' +
					(w.queued ? '（' + w.queued + ' B 排队）' : '');
			}
		}
		document.title = (PAGE.title || 'c6os') + ' · ' + status.state;
	}

	function setState(next, extra) {
		status.state = next;
		if (extra) Object.assign(status, extra);
		renderHud();
	}

	function showErr(text) {
		errEl.style.display = 'block';
		errEl.textContent = String(text);
	}

	function clearErr() {
		errEl.style.display = 'none';
		errEl.textContent = '';
	}

	function fail(message) {
		status.error = String(message);
		setState('FAILED');
		showErr(status.error);
		/* The overlay must not cover the reason: a page-level failure (no
		 * COOP/COEP, no SharedArrayBuffer, a fatal Worker error) is shown in
		 * #err, which sits under the loader in z-order. */
		if (loadUi) loadUi.dismiss(status.error);
		console.error('[c6os-page] FAILED: ' + status.error);
	}

	/* An upload is rejected *without* touching the running guest: the page
	 * validates the file before it terminates anything, so the old shell keeps
	 * working and only the #err box reports the bad file.  This deliberately
	 * does not move `state` to FAILED (that would claim the live guest died). */
	function failUpload(message) {
		status.uploadError = 'image upload rejected: ' + String(message);
		showErr(status.uploadError);
		/* An ordinary bad file is not a host log line: #err + status carry it.
		 * Only ?debug=1 mirrors it to the console (the page's hygiene rule is
		 * "no host logging by default"). */
		if (DEBUG) console.error('[c6os-page] ' + status.uploadError);
		renderHud();
	}

	/* ---- input ring ------------------------------------------------------ */
	function pushBytes(bytes) {
		if (!ctrl) {
			pendingInput.push(bytes);
			return 0;
		}
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) return off;
			const n = Math.min(free, bytes.length - off, 4096);
			const start = head & TTY_LAYOUT.inputMask;
			const first = Math.min(n, TTY_LAYOUT.inputCap - start);
			inRing.set(bytes.subarray(off, off + first), start);
			if (n > first) inRing.set(bytes.subarray(off + first, off + n), 0);
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		if (worker) worker.postMessage({ type: 'poke' });
		return off;
	}

	function flushPendingInput() {
		if (!ctrl || !pendingInput.length) return;
		const queue = pendingInput;
		pendingInput = [];
		for (const chunk of queue) pushBytes(chunk);
	}

	/* Raw keyboard path: no local echo, no line editing.  The Worker's c6os
	 * tty host applies canonical mode/ECHO/ICRNL exactly like a tty driver.
	 * Until the shell prompt exists the terminal is not usable: the loader
	 * owns the screen and these bytes are dropped instead of queueing up for
	 * a guest that has not started. */
	term.onData((data) => {
		if (!bootDone) return;
		const n = pushBytes(enc.encode(String(data)));
		if (n) status.lastInputBytes = n;
	});

	term.onResize(({ cols, rows }) => {
		status.cols = cols;
		status.rows = rows;
		if (ctrl) {
			Atomics.store(ctrl, I.COLS, cols);
			Atomics.store(ctrl, I.ROWS, rows);
			Atomics.add(ctrl, I.RESIZE_SEQ, 1);
			Atomics.notify(ctrl, I.RESIZE_SEQ);
		}
		renderHud();
	});

	/* ---- liveness watchdog (idle-freeze fix) -----------------------------
	 * The page is allowed to be slow; it is not allowed to lie.  A Worker that
	 * a browser froze, reclaimed or never scheduled again delivers no event at
	 * all, so `worker.onerror` never fires and keystrokes disappear silently.
	 * The honest signal is the SAB: typed bytes that are still unconsumed
	 * (IN_HEAD != IN_TAIL) while the Worker heartbeat (WORKER_BEAT) has not
	 * moved for STALL_MS mean no thread is reading this terminal.  Either the
	 * guest is spinning in a CPU-bound command (it never syscalls) or nothing
	 * is running any more; both are worth saying out loud, and the second is
	 * only recoverable by restarting the guest. */
	const STALL_MS = 4000;
	let lastBeat = -1;
	let lastBeatAt = Date.now();
	let lastOutAt = Date.now();
	function checkLiveness(drained) {
		if (!ctrl || !status.worker) return;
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
		const finished = status.state === 'DONE' || status.state === 'FAILED';
		const stuck = !finished && queued > 0 && quietMs >= STALL_MS;
		if (stuck) {
			const seconds = Math.round(quietMs / 1000);
			const first = !status.wedge;
			status.wedge = {
				seconds,
				queued,
				pendingOut,
				outQuietSeconds: Math.round((now - lastOutAt) / 1000),
				beat: beat | 0,
			};
			if (first) {
				note('stall: ' + queued + ' typed byte(s) unread for ' + seconds + ' s; worker beat stopped at ' + (beat | 0));
				hostNotice('客机 ' + seconds + ' 秒没有读取输入（Worker 心跳停止）：' +
					'可能它正在跑一条不让出 CPU 的命令，也可能浏览器把 Worker 挂起/回收了。' +
					'命令跑完会自己恢复；一直不动就点“重启客机”。');
			}
			renderHud();
		} else if (status.wedge && (queued === 0 || quietMs < STALL_MS)) {
			status.wedge = null;
			renderHud();
		}
	}

	/* ---- output ring ----------------------------------------------------- */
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
		if (head === tail) return false;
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
			term.write(text);
			status.termBytes += bytes.length;
			renderHud();
			/* First guest byte = the shell prompt (or the ash banner): the
			 * boot overlay has done its job and the terminal takes over. */
			finishBoot();
		}
		flushHost();
		return true;
	}

	/* The event-driven pump: called from the Worker's `tty-out` message, from
	 * a visibility/resume transition, and from the 200 ms backstop.  Message
	 * tasks are not timers, so this keeps running in a hidden tab -- the
	 * reason a backgrounded page no longer freezes (see tty-layout.mjs). */
	function pumpNow(reason) {
		if (!ctrl) return;
		flushPendingInput();
		const drained = drain();
		flushHost();
		checkLiveness(drained, reason);
	}

	function screenText() {
		try {
			const buffer = term.buffer.active;
			const lines = [];
			for (let i = 0; i < buffer.length; i += 1) {
				const row = buffer.getLine(i);
				lines.push(row ? row.translateToString(true) : '');
			}
			while (lines.length && lines[lines.length - 1] === '') lines.pop();
			return lines.join('\n');
		} catch {
			return '';
		}
	}

	/* ---- worker messages ------------------------------------------------- */
	function handleMessage(message) {
		if (!message || typeof message !== 'object') return;
		switch (message.type) {
			case 'phase':
				/* Loader phase transitions from the Worker: 'begin' before the
				 * real work, 'done' with the measured elapsed ms. */
				if (loadUi) {
					if (message.state === 'begin') loadUi.begin(message.phase);
					else loadUi.finishPhase(message.phase, message.ms);
				}
				return;
			case 'asset':
				/* One streamed sample (throttled in the Worker): the overlay
				 * coalesces them into one animation-frame DOM update. */
				if (loadUi) loadUi.asset(message);
				return;
			case 'asset-error':
				note('load error: ' + (message.id || '?') + ' ' + (message.url || '') +
					' ' + (message.status ? 'HTTP ' + message.status : '') +
					(message.message ? ' ' + message.message : ''));
				if (loadUi && PROGRESS) {
					loadUi.fail({
						phase: message.phase,
						id: message.id,
						label: message.label,
						url: message.url,
						status: message.status,
						message: message.message,
					});
				} else {
					fail('asset ' + (message.id || '?') + ' failed: ' + (message.url || '') +
						' ' + (message.status ? 'HTTP ' + message.status : message.message));
				}
				return;
			case 'asset-retry':
				note('retrying ' + (message.id || '?') + ' ' + (message.url || ''));
				return;
			case 'stage':
				status.stage = message.stage;
				if (message.stage === 'running') shellStartedAt = performance.now();
				renderHud();
				return;
			case 'meta':
				status.meta = { image: message.image, wasm: message.wasm };
				hostLine(`guest wasm ${message.wasm.guestBytes} B; kernel ${message.wasm.c6osBytes} B` +
					(message.wasm.agentBytes
						? `; agent module ${message.wasm.agentBytes} B via ${message.wasm.agentEncoding || 'raw'}` +
							(message.wasm.agentEncoding === 'gzip'
								? ` (${message.wasm.agentTransferBytes} B fetched, ` +
									`${(100 * message.wasm.agentTransferBytes / message.wasm.agentBytes).toFixed(1)}%)`
								: '')
						: ''));
				hostLine(`VFS ${message.image.entries} entries, image.bin ${message.image.blobBytes} B, ` +
					`writable ${message.image.writable.join(' ')}`);
				return;
			case 'log':
				note(message.line);
				hostLine(message.line);
				return;
			case 'booted':
				status.counter = message.counter;
				if (message.mmu) {
					status.mmu = typeof message.mmu === 'string' ? message.mmu : message.mmu.mode;
					status.mmuApi = Array.isArray(message.mmuApi)
						? message.mmuApi
						: (Array.isArray(message.mmu.api) ? message.mmu.api : []);
				}
				renderHud();
				hostLine(`kernel ready: ${message.counter.envImports} host imports, ` +
					`${message.counter.kernelMemory} B linear memory; guest memory ` +
					`${message.counter.guestMemory} B`);
				hostLine(`guest program (built into the wasm by x64lang): ${PAGE.program || "busybox sh -c 'echo hi; ls /'"}`);
				hostLine('input path: xterm onData -> SAB IN ring -> c6os tty host (echo + canonical line).');
				if (Array.isArray(PAGE.bootNotes)) {
					for (const noteLine of PAGE.bootNotes) hostLine(noteLine);
				} else {
					hostLine('the guest command is non-interactive (sh -c): its stdin is not read;');
					hostLine('typed keys are still processed and echoed by the TTY line discipline.');
				}
				return;
			case 'exit':
				status.exit = message;
				status.stats = message.stats || null;
				if (message.stats && message.stats.mmu) {
					status.mmu = message.stats.mmu;
					if (Array.isArray(message.stats.mmuApi)) status.mmuApi = message.stats.mmuApi;
				}
				if (message.error) {
					fail(message.error);
					return;
				}
				hostLine(`guest exit_group(${message.rc}) after ${message.elapsedMs} ms; ` +
					`c6_wasm_write ${message.stats.c6WriteBytes} B in ${message.stats.c6WriteCalls} calls`);
				hostLine('guest process has exited. This terminal is now the c6os tty host only ' +
					'(keystrokes are echoed and counted; no shell is running).');
				setState('DONE');
				return;
			case 'echo':
				renderHud();
				return;
			case 'tty-out':
				/* The Worker has bytes in the OUT ring: this message *is* the
				 * pump.  A message task is not a timer, so it still runs in a
				 * hidden/backgrounded tab (and unlike setInterval it costs
				 * nothing while the guest is idle).  It is also the reason the
				 * tty is never waiting on the page's timers. */
				pumpNow();
				return;
			case HOSTFS.MSG_REQUEST:
				/* The guest Worker is parked in Atomics.wait on the bridge SAB:
				 * this must always answer, even after an unmount, or the guest's
				 * syscall only ends on the bridge timeout. */
				status.hostDir.requests += 1;
				if (lastHostExecutor) {
					void lastHostExecutor.serve(message);
				}
				return;
			case 'hostdir-status':
				hostDirPatch({ workerMounts: Array.isArray(message.mounts) ? message.mounts : [] });
				return;
			case 'error':
				fail(message.error || 'worker error');
				return;
			default:
				note('worker message ' + JSON.stringify(message).slice(0, 240));
		}
	}

	/* Tear the current Worker down and reset the page-side TTY state.  Only
	 * called once an upload has been fully validated, so a rejected file never
	 * reaches this path and the old guest keeps running. */
	function stopWorker() {
		if (drainTimer) { clearInterval(drainTimer); drainTimer = 0; }
		if (flushTimer) { clearInterval(flushTimer); flushTimer = 0; }
		if (ctrl) {
			try {
				Atomics.store(ctrl, I.PAGE_CLOSED, 1);
				Atomics.notify(ctrl, I.OUT_TAIL);
				Atomics.notify(ctrl, I.IN_HEAD);
			} catch { /* the old SAB is irrelevant now */ }
		}
		if (worker) {
			try { worker.postMessage({ type: 'close' }); } catch { /* already gone */ }
			try { worker.terminate(); } catch { /* already gone */ }
			worker = null;
		}
		status.worker = false;
		ctrl = null;
		inRing = null;
		outRing = null;
		pendingInput = [];
		hostQueue.length = 0;
		transcript = '';
		status.termBytes = 0;
		status.meta = null;
		status.counter = null;
		status.stats = null;
		status.exit = null;
		status.mmu = null;
		status.mmuApi = [];
		status.wedge = null;
		/* A fresh Worker starts with a fresh heartbeat: do not carry the old
		 * one's stall age into the new boot. */
		lastBeat = -1;
		lastBeatAt = Date.now();
		lastOutAt = Date.now();
		/* The new guest gets a clean screen; the old transcript would otherwise
		 * mix two different root filesystems in termText(). */
		try {
			if (typeof term.reset === 'function') term.reset();
			else term.clear();
		} catch { /* renderer-only */ }
		/* term.reset() re-renders the screen; the blink flag survives it (it
		 * lives in the options, not the buffer), but re-asserting it here is
		 * what keeps a reboot from being the one path that leaves it off. */
		armCursorBlink('reset');
	}

	function startWorker() {
		const sab = createTtySab();
		/* The host-directory channel SAB outlives a Worker reboot: the page
		 * keeps granting/holding the directory, only the guest VFS is rebuilt. */
		const channel = ensureHostChannel();
		const views = attachTtyViews(sab);
		ctrl = views.ctrl;
		inRing = views.input;
		outRing = views.output;
		Atomics.store(ctrl, I.COLS, status.cols);
		Atomics.store(ctrl, I.ROWS, status.rows);

		hostLine(`booting c6os wasm kernel + ${PAGE.guestLabel || 'x64lang Alpine BusyBox guest'}…` +
			(pendingImage ? ` from uploaded firmware ${pendingImage.name}` : ''));
		worker = new Worker(new URL('./worker.js', import.meta.url), {
			type: 'module',
			name: PAGE.workerName || 'c6os-x64lang-tty',
		});
		status.worker = true;
		worker.onmessage = (event) => handleMessage(event.data);
		worker.onerror = (event) => {
			if (typeof event.preventDefault === 'function') event.preventDefault();
			fail('Worker error: ' + (event.message || 'unknown') +
				(event.filename ? ' at ' + event.filename + ':' + event.lineno : ''));
		};
		worker.onmessageerror = () => fail('worker message could not be deserialized');
		const startMessage = {
			type: 'start',
			sab,
			ctrlInts: TTY_LAYOUT.ctrlInts,
			cols: status.cols,
			rows: status.rows,
			debug: DEBUG,
			requireSoftMmu: PAGE.requireSoftMmu === true,
			relayUrl: window.__C6OS_PAGE && window.__C6OS_PAGE.relayUrl,
			c6osUrl: LOAD_URLS.kernel,
			guestUrl: LOAD_URLS.guest,
			/* The Worker prefers the gz delivery; LOAD_URLS.agent is whichever
			 * one is configured, which is what the retry button replays. */
			agentUrl: LOAD_AGENT && !LOAD_AGENT.gzip ? LOAD_AGENT.url : null,
			agentGzUrl: LOAD_AGENT && LOAD_AGENT.gzip ? LOAD_AGENT.url : null,
			imageManifestUrl: LOAD_URLS.manifest,
			imageBlobUrl: LOAD_URLS.image,
			hostSab: channel.sab,
			hostPayloadBytes: channel.payloadBytes,
			hostTimeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
			/* Loading progress: `progress:false` (?noprogress=1) keeps the boot
			 * path identical and only silences the per-chunk samples;
			 * `failFirst` is the test-only one-shot 404 injection. */
			progress: PROGRESS,
			failFirst: FAIL_FIRST,
		};
		if (pendingImage) {
			/* The file bytes, not the inflated container: the Worker owns the
			 * gzip step (and transfer keeps the copy out of the page heap).
			 * Slice first so transferring cannot detach a caller's buffer
			 * passed to __C6OS.upload(). */
			const copy = pendingImage.bytes.slice();
			startMessage.imageFirmware = pendingImage.name;
			startMessage.imageFirmwareBytes = copy.buffer;
			worker.postMessage(startMessage, [copy.buffer]);
		} else {
			worker.postMessage(startMessage);
		}
		setState('STARTING');
		/* The pump is the Worker's `tty-out` message (see pumpNow).  This
		 * interval is only a backstop for the cases a message cannot cover:
		 * the very first bytes of a boot that happened before the page
		 * installed onmessage (impossible in practice: the handler exists
		 * before startWorker), a queued-input flush, and the liveness
		 * watchdog.  200 ms polling costs ~0.05 % of a core and, unlike the
		 * old 8 ms drain, it is not the thing that keeps the terminal alive:
		 * a hidden tab may throttle it to 1/min with no user-visible effect. */
		drainTimer = setInterval(() => pumpNow('tick'), 200);
		flushTimer = 0;
		/* Re-attach a page-granted host directory to the fresh Worker: the SAB,
		 * the granted handle and the executor survive a firmware-upload reboot
		 * (and a re-load, see restoreHostDir); the Worker's VFS does not. */
		if (hostMount) {
			void hostMount.executor.backend.flushAll().catch(() => {});
			/* The new Worker mounts it again from the SAB command; the old one
			 * is already gone, so this only re-attaches the guest side. */
			void hostMountAttach();
		}
		note(`worker started; SAB ${TTY_LAYOUT.sabBytes} B; ${status.cols}x${status.rows}` +
			(pendingImage ? '; firmware ' + pendingImage.name : '') +
			(hostMount ? `; host ${hostMount.point} <- ${hostMount.name || '(unnamed)'}` : ''));
	}

	/* ---- manual firmware upload ------------------------------------------ */
	/* The page is a transport: it reads the picked file, inflates/validates it
	 * with the shared container parser (so a bad file is rejected while the old
	 * guest still runs), then restarts the Worker with those bytes.  Nothing is
	 * uploaded to a server and the page gains no command path: the new image is
	 * untrusted content that boots inside the same wasm guest. */

	async function readUploadBytes(input) {
		if (input === null || input === undefined) throw new Error('no file selected');
		if (typeof input.arrayBuffer === 'function') {
			return new Uint8Array(await input.arrayBuffer());
		}
		if (input instanceof ArrayBuffer) return new Uint8Array(input);
		if (ArrayBuffer.isView(input)) {
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		}
		throw new Error('upload expects a File/Blob, ArrayBuffer or Uint8Array');
	}

	async function inflateFirmware(bytes) {
		const gzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
		if (!gzip) return { container: bytes, encoding: 'raw' };
		if (typeof DecompressionStream !== 'function') {
			throw new Error('this browser cannot inflate gzip (no DecompressionStream)');
		}
		const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
		let container;
		try {
			container = new Uint8Array(await new Response(stream).arrayBuffer());
		} catch (err) {
			/* Chrome reports a corrupt stream as a bare "Failed to fetch"; say
			 * what actually failed so the #err box is actionable. */
			throw new Error('gzip inflate failed: ' + String((err && err.message) || err));
		}
		return { container, encoding: 'gzip' };
	}

	async function applyUpload(input, name) {
		if (!pageReady) {
			failUpload('the page has not booted a guest yet');
			return { ok: false, bytes: 0, error: status.uploadError };
		}
		if (uploadBusy) {
			return { ok: false, bytes: 0, error: 'an image upload is already in progress' };
		}
		uploadBusy = true;
		const prevStage = status.stage;
		status.stage = 'upload';
		status.uploadError = null;
		renderHud();
		try {
			const bytes = await readUploadBytes(input);
			const label = String(name || (input && input.name) || 'image.c6img.gz');
			if (bytes.byteLength === 0) throw new Error('the selected file is empty');
			if (bytes.byteLength > MAX_UPLOAD_BYTES) {
				throw new Error('the selected file is ' + bytes.byteLength + ' B; the limit is ' +
					MAX_UPLOAD_BYTES + ' B (256 MiB)');
			}
			if (!pageReady) throw new Error('the page has not booted a guest yet');
			const { container, encoding } = await inflateFirmware(bytes);
			/* Throws FirmwareError (stable `code`) on a truncated/garbage file;
			 * nothing has been terminated at this point. */
			const parsed = parseFirmwareContainer(container);
			pendingImage = { name: label, bytes };
			status.upload = {
				name: label,
				bytes: bytes.byteLength,
				encoding,
				entries: parsed.meta.entries,
				blobBytes: parsed.meta.blobBytes,
				source: 'upload',
			};
			clearErr();
			stopWorker();
			startWorker();
			return {
				ok: true,
				bytes: bytes.byteLength,
				name: label,
				encoding,
				entries: parsed.meta.entries,
				blobBytes: parsed.meta.blobBytes,
			};
		} catch (err) {
			status.stage = prevStage;
			const detail = err && err.code ? err.code + ': ' + err.message : String((err && err.message) || err);
			failUpload(detail);
			return { ok: false, bytes: 0, error: status.uploadError };
		} finally {
			uploadBusy = false;
			renderHud();
		}
	}

	/* ---- host directory mount ("打开本机目录…") ---------------------------- */
	/* The page is the only place that may call showDirectoryPicker() (it needs
	 * a user gesture) and the only place that can `await` a
	 * FileSystemDirectoryHandle.  It keeps the handle and runs the
	 * HostFsExecutor here on the main thread; the guest Worker parks on the
	 * bridge SAB while this side awaits the real File System Access call.  The
	 * guest never sees the handle or a host path: only paths relative to the
	 * granted directory cross the SAB (see hostdir-mount.mjs). */
	let hostMount = null;        // { handle, executor, sab, payloadBytes, point, name, source }
	let lastHostExecutor = null; // kept after unmount so late requests still get an answer

	function hostDirPatch(patch) {
		Object.assign(status.hostDir, patch);
		renderHud();
	}

	/* The page owns the channel SAB for its whole lifetime (it is created
	 * before the Worker starts, so the Worker can attach to it during boot).
	 * Mount/unmount travel through it as commands: a Worker that is running the
	 * guest never sees postMessage, and the reply is written back into the same
	 * SAB by the Worker's tty idle hook. */
	let hostChannel = null;

	function ensureHostChannel() {
		if (!hostChannel) {
			const created = createHostFsSab();
			hostChannel = {
				sab: created.sab,
				ctrl: created.ctrl,
				payload: created.payload,
				payloadBytes: created.payloadBytes,
			};
		}
		return hostChannel;
	}

	/* Ask the guest Worker to mount the granted directory.  Resolves when the
	 * Worker answered through the SAB (or timed out), never earlier: the HUD
	 * only shows "mounted" once the guest really has /host. */
	async function hostMountAttach() {
		if (!hostMount || !worker) return { ok: false, code: 'not-ready', error: 'guest not booted' };
		const channel = ensureHostChannel();
		const mount = hostMount;
		/* The mount table changed: nothing the executor cached about the old
		 * point (or about files another app touched since) may be served. */
		try { mount.executor.backend.refresh(); } catch { /* cache is optional */ }
		const reply = await sendHostCommand(channel,
			{ cmd: 'mount', point: mount.point, name: mount.name },
			{
				timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
				isBusy: () => !!lastHostExecutor && lastHostExecutor.busy === true,
			});
		if (hostMount !== mount) return reply;      // unmounted while we waited
		if (reply && reply.ok) {
			hostDirPatch({
				mounted: true,
				point: reply.point || mount.point,
				name: reply.name || mount.name,
				lastError: null,
				code: null,
				workerMounts: Array.isArray(reply.mounts) ? reply.mounts : [],
			});
			if (hostdirPointInput) hostdirPointInput.value = reply.point || mount.point;
		} else {
			const detail = (reply && reply.error) || 'the guest Worker did not answer';
			hostDirPatch({ mounted: false, lastError: detail, code: (reply && reply.code) || 'error' });
		}
		return reply;
	}

	/* What the Worker says is mounted right now (the honest source after a
	 * failure: a refused remount leaves the old mount in place). */
	async function hostMountQuery() {
		if (!worker) return [];
		const channel = ensureHostChannel();
		const reply = await sendHostCommand(channel, { cmd: 'status' }, {
			timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
			isBusy: () => !!lastHostExecutor && lastHostExecutor.busy === true,
		});
		return Array.isArray(reply && reply.mounts) ? reply.mounts : [];
	}

	/* Syntax/nesting check the page can do without the guest: instant feedback
	 * for a typo before a picker dialog opens.  The Worker re-checks the same
	 * function authoritatively (it also knows the image tree). */
	function hostDirPointCheck(point) {
		const active = (status.hostDir.workerMounts || []).map((m) => m.point);
		const current = hostMount ? [hostMount.point] : [];
		return validateMountPoint(point, { reserved: ['/host', ...current, ...active] });
	}

	async function mountHostDirHandle(handle, { point = '/host', source = 'picker' } = {}) {
		if (!handle || handle.kind !== 'directory') {
			hostDirPatch({ lastError: 'not a directory handle' });
			return { ok: false, code: 'not-directory', error: 'not a directory handle' };
		}
		if (!ctrl || !worker) {
			hostDirPatch({ lastError: 'the guest has not booted yet' });
			hostNotice('host directory: the guest has not booted yet; mount it once the shell appears');
			return { ok: false, code: 'not-ready', error: 'guest not booted' };
		}
		const check = hostDirPointCheck(point);
		if (!check.ok) {
			hostDirPatch({ lastError: check.message, code: check.code });
			hostNotice('host directory: ' + check.message);
			return { ok: false, code: check.code, error: check.message };
		}
		if (hostMount) await unmountHostDir({ silent: true });
		const channel = ensureHostChannel();
		const executor = new HostFsExecutor({
			handle,
			sab: channel.sab,
			payloadBytes: channel.payloadBytes,
			log: (line) => note(line),
		});
		hostMount = {
			handle,
			executor,
			sab: channel.sab,
			payloadBytes: channel.payloadBytes,
			point: check.point,
			name: String(handle.name || ''),
			source,
		};
		lastHostExecutor = executor;
		hostDirPatch({
			name: hostMount.name,
			point: hostMount.point,
			mounted: false,
			lastError: null,
			code: null,
			restorable: true,
		});
		const reply = await hostMountAttach();
		if (reply && reply.ok) {
			await persistHostDir(handle, reply.point || check.point).catch(() => {});
			hostNotice('mounted "' + (hostMount.name || '(unnamed)') + '" at ' + (reply.point || check.point) +
				' - the guest can now read and write it with ls/cat/echo/mkdir');
			return {
				ok: true,
				point: hostMount ? hostMount.point : (reply.point || check.point),
				name: hostMount ? hostMount.name : String(handle.name || ''),
			};
		}
		/* A refused mount leaves the page without a mount (the handle is still
		 * granted, so the user can retry with another point). */
		if (hostMount === null) { /* unmounted while we waited */ }
		return { ok: false, code: (reply && reply.code) || 'error', error: (reply && reply.error) || 'mount failed' };
	}

	/* Move the *already granted* directory to another mount point: no picker
	 * and no permission prompt (the grant is on the handle, not on the path).
	 * The Worker validates against the live mount table and the image, then
	 * unmounts the old point and mounts the new one in a single command, so the
	 * guest never sees both points at once. */
	async function remountHostDir(point) {
		const mount = hostMount;
		if (!mount) {
			const message = 'nothing is mounted yet: open a directory first, then change its mount point';
			hostDirPatch({ lastError: message, code: 'not-mounted' });
			hostNotice('host directory: ' + message);
			return { ok: false, code: 'not-mounted', error: message };
		}
		const check = hostDirPointCheck(point);
		if (!check.ok) {
			hostDirPatch({ lastError: check.message, code: check.code });
			hostNotice('host directory: ' + check.message);
			return { ok: false, code: check.code, error: check.message };
		}
		if (check.point === mount.point) {
			hostDirPatch({ lastError: null, code: null });
			return { ok: true, point: check.point, name: mount.name, unchanged: true };
		}
		const previous = mount.point;
		mount.point = check.point;
		const reply = await hostMountAttach();
		if (reply && reply.ok) {
			await persistHostDir(mount.handle, check.point).catch(() => {});
			hostNotice('host directory "' + (mount.name || '(unnamed)') + '" moved from ' +
				previous + ' to ' + check.point + ' (same directory, no new permission needed)');
			return { ok: true, point: check.point, name: mount.name, from: previous };
		}
		/* The Worker refuses *before* touching the table (validation first), so
		 * the old mount is normally still live: put the page back in sync with
		 * whatever the Worker actually has. */
		mount.point = previous;
		const live = await hostMountQuery().catch(() => null);
		const stillMounted = Array.isArray(live) ? live.length > 0 : true;
		hostDirPatch({
			point: previous,
			mounted: stillMounted,
			workerMounts: Array.isArray(live) ? live : status.hostDir.workerMounts,
			lastError: (reply && reply.error) || 'remount failed',
			code: (reply && reply.code) || 'error',
		});
		return { ok: false, code: (reply && reply.code) || 'error', error: (reply && reply.error) || 'remount failed' };
	}

	async function unmountHostDir({ silent = false } = {}) {
		const mount = hostMount;
		const channel = hostChannel;
		const point = mount ? mount.point : status.hostDir.point;
		hostMount = null;
		if (mount && channel && worker) {
			/* The Worker unmounts from its idle hook, i.e. never while a request
			 * is in flight, so the reply means /host is really gone. */
			await sendHostCommand(channel, { cmd: 'unmount' }, {
				timeoutMs: HOSTFS.DEFAULT_TIMEOUT_MS,
				isBusy: () => !!mount.executor && mount.executor.busy === true,
			}).catch(() => ({ ok: false }));
		}
		if (mount) {
			/* Close replies -EOPNOTSUPP to anything already in flight, and
			 * commits the writers that were still open. */
			try { await mount.executor.close(); } catch { /* ignore */ }
		}
		await forgetHostDir().catch(() => {});
		/* A successful unmount also clears whatever refusal was still on screen
		 * (it described a mount point that no longer exists). */
		hostDirPatch({
			mounted: false, name: '', restorable: false, permission: null,
			workerMounts: [], code: null, lastError: null,
		});
		if (!silent) hostNotice('host directory unmounted; ' + point + ' is gone from the guest');
		return { ok: true };
	}

	async function pickHostDir() {
		if (!fileSystemAccessSupported()) {
			hostDirPatch({ lastError: 'File System Access API unavailable' });
			hostNotice('host directory: this browser has no File System Access API ' +
				'(showDirectoryPicker). Chrome/Edge on desktop can mount a local ' +
				'directory; Firefox and Safari cannot.');
			return { ok: false, error: 'unsupported' };
		}
		if (!ctrl || !worker) {
			hostDirPatch({ lastError: 'the guest has not booted yet' });
			hostNotice('host directory: the guest has not booted yet; try again in a moment');
			return { ok: false, error: 'guest not booted' };
		}
		/* A directory granted earlier can be re-authorized straight from this
		 * click (a user gesture): after a reload the persisted handle reports
		 * 'prompt', and requestPermission() is only allowed here. */
		const wanted = hostdirPointInput ? hostdirPointInput.value : status.hostDir.point;
		const wantedCheck = hostDirPointCheck(wanted);
		if (!wantedCheck.ok) {
			hostDirPatch({ lastError: wantedCheck.message, code: wantedCheck.code });
			hostNotice('host directory: ' + wantedCheck.message);
			return { ok: false, code: wantedCheck.code, error: wantedCheck.message };
		}
		const stored = await loadHostDir();
		if (stored) {
			const state = await hostDirPermission(stored.handle, 'readwrite', { request: true });
			hostDirPatch({ permission: state, name: String(stored.handle.name || ''), point: wantedCheck.point });
			if (state === 'granted') {
				return mountHostDirHandle(stored.handle, { point: wantedCheck.point, source: 'restored' });
			}
		}
		let handle;
		try {
			handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'c6os-host' });
		} catch (err) {
			const errName = (err && err.name) || 'Error';
			if (errName === 'AbortError') {
				hostDirPatch({ lastError: 'cancelled' });
				hostNotice('host directory: cancelled (nothing was mounted)');
				return { ok: false, error: 'cancelled' };
			}
			hostDirPatch({ lastError: errName });
			hostNotice('host directory: could not open the picker (' + errName + ')' +
				(errName === 'SecurityError' ? ' -- the page must be a secure context (https)' : ''));
			return { ok: false, error: errName };
		}
		const permission = await hostDirPermission(handle, 'readwrite', { request: true });
		hostDirPatch({ permission });
		if (permission !== 'granted') {
			hostNotice('host directory: read-write permission was not granted (' + permission + ')');
			return { ok: false, code: 'permission', error: 'permission ' + permission };
		}
		return mountHostDirHandle(handle, { point: wantedCheck.point, source: 'picker' });
	}

	/* After a reload: a persisted handle whose permission is still 'granted'
	 * re-attaches without any gesture; otherwise the button offers the
	 * one-click re-authorization.  Without permission the mount simply does not
	 * appear in the guest. */
	async function restoreHostDir() {
		if (!fileSystemAccessSupported()) return null;
		const saved = await loadHostDir();
		if (!saved) return null;
		const handle = saved.handle;
		const point = saved.point || '/host';
		hostDirPatch({ restorable: true, name: String(handle.name || ''), point });
		if (hostdirPointInput) hostdirPointInput.value = point;
		const state = await hostDirPermission(handle, 'readwrite', { request: false });
		hostDirPatch({ permission: state });
		if (state !== 'granted' || !ctrl || !worker) return { permission: state, name: handle.name, point };
		const result = await mountHostDirHandle(handle, { point, source: 'auto' });
		if (result.ok) {
			hostNotice('re-attached the previously granted directory "' +
				(handle.name || '(unnamed)') + '" at ' + (result.point || point) +
				' (permission remembered by the browser)');
		} else {
			hostNotice('host directory: the saved mount at ' + point + ' could not be re-attached: ' +
				(result.error || 'unknown error'));
		}
		return result;
	}

	function wireHostDirUi() {
		if (hostdirPointInput) {
			hostdirPointInput.value = status.hostDir.point || '/host';
			/* Enter applies: mount when nothing is mounted, otherwise move the
			 * existing mount (the common case while editing the path). */
			hostdirPointInput.addEventListener('keydown', (event) => {
				if (event.key !== 'Enter') return;
				event.preventDefault();
				if (hostMount) void remountHostDir(hostdirPointInput.value);
				else void pickHostDir();
			});
			/* A rejected point explains itself in the status line as soon as it
			 * is typed, without waiting for a button click. */
			hostdirPointInput.addEventListener('input', () => {
				const check = hostDirPointCheck(hostdirPointInput.value);
				hostDirPatch({ lastError: check.ok ? null : check.message, code: check.ok ? null : check.code });
			});
		}
		if (hostdirOpenBtn) {
			hostdirOpenBtn.addEventListener('click', () => { void pickHostDir(); });
		}
		if (hostdirRemountBtn) {
			hostdirRemountBtn.addEventListener('click', () => {
				void remountHostDir(hostdirPointInput ? hostdirPointInput.value : status.hostDir.point);
			});
		}
		if (hostdirUnmountBtn) {
			hostdirUnmountBtn.addEventListener('click', () => { void unmountHostDir(); });
		}
	}

	/* ---- acceptance API --------------------------------------------------- */
	window.__C6OS = {
		termText() {
			return transcript;
		},
		screenText() {
			return screenText();
		},
		type(text) {
			return pushBytes(enc.encode(String(text == null ? '' : text)));
		},
		/* Boot the guest from a local firmware file instead of the fetched
		 * image.  Accepts a File/Blob, ArrayBuffer or Uint8Array; resolves to
		 * { ok, bytes, ... } or { ok:false, bytes:0, error }.  This is the
		 * same path the HUD file picker takes (acceptance tests call it). */
		async upload(input, name) {
			return applyUpload(input, name);
		},
		status() {
			const out = JSON.parse(JSON.stringify(status));
			out.cell = cellSize();
			if (ctrl) {
				out.sabAttached = true;
				/* Geometry the Worker/adapter actually read for TIOCGWINSZ. */
				out.sabCols = Atomics.load(ctrl, I.COLS);
				out.sabRows = Atomics.load(ctrl, I.ROWS);
				out.resizeSeq = Atomics.load(ctrl, I.RESIZE_SEQ);
				out.guestOutBytes = Atomics.load(ctrl, I.GUEST_OUT_BYTES);
				out.guestInBytes = Atomics.load(ctrl, I.GUEST_IN_BYTES);
				out.readCalls = Atomics.load(ctrl, I.READ_CALLS);
				out.waitCalls = Atomics.load(ctrl, I.WAIT_CALLS);
				out.outAckBytes = Atomics.load(ctrl, I.OUT_ACK_BYTES);
				out.guestState = Atomics.load(ctrl, I.GUEST_STATE);
				out.inHead = Atomics.load(ctrl, I.IN_HEAD);
				out.inTail = Atomics.load(ctrl, I.IN_TAIL);
				out.outHead = Atomics.load(ctrl, I.OUT_HEAD);
				out.outTail = Atomics.load(ctrl, I.OUT_TAIL);
				out.c6WriteCalls = Atomics.load(ctrl, I.C6_WRITE_CALLS);
				out.c6WriteBytes = Atomics.load(ctrl, I.C6_WRITE_BYTES);
				out.ttyEchoBytes = Atomics.load(ctrl, I.TTY_ECHO_BYTES);
				/* Liveness: the Worker heartbeat and what the tty still owes
				 * the guest/page.  `beatAgeMs` is the honest "how long has
				 * nothing been running" number the watchdog uses. */
				out.workerBeat = Atomics.load(ctrl, I.WORKER_BEAT);
				out.beatAgeMs = Math.max(0, Date.now() - lastBeatAt);
				out.outNotify = Atomics.load(ctrl, I.OUT_NOTIFY);
				out.unreadInput = Math.max(0, Atomics.load(ctrl, I.IN_HEAD) - Atomics.load(ctrl, I.IN_TAIL));
				out.undrainedOutput = Math.max(0, Atomics.load(ctrl, I.OUT_HEAD) - Atomics.load(ctrl, I.OUT_TAIL));
				out.stallMs = STALL_MS;
				out.visibility = document.visibilityState;
			}
			out.wedge = status.wedge ? JSON.parse(JSON.stringify(status.wedge)) : null;
			out.pumpMode = 'worker-tty-out';
			return out;
		},
		/* Cursor state as the page sees it (check-cursor-blink.mjs uses it).
		 * `animated` is the renderer's own truth: a cursor cell carrying the
		 * blink class, i.e. the animation is really running - `blink` is only
		 * the option, and xterm also needs the terminal to be focused. */
		cursor() {
			const textarea = term.textarea || null;
			let theme = null;
			try { theme = term.options.theme || null; } catch { /* renderer-only */ }
			return {
				blink: term.options.cursorBlink === true,
				blinkAllowed: CURSOR_BLINK,
				inactiveStyle: term.options.cursorInactiveStyle || CURSOR_INACTIVE_STYLE,
				cursorStyle: term.options.cursorStyle || 'block',
				colour: (theme && theme.cursor) || null,
				background: (theme && theme.background) || null,
				focused: !!(textarea && document.activeElement === textarea &&
					document.hasFocus()),
				visible: pageVisible(),
				bootDone,
				animated: !!(termEl && termEl.querySelector('.xterm-cursor-blink')),
			};
		},
		/* Manual geometry override.  It is not immediately undone: the next
		 * window resize / font re-fit may replace it with the page fit. */
		resize(cols, rows) {
			const c = Math.max(FIT.minCols, Math.min(FIT.maxCols, Number(cols) || status.cols));
			const r = Math.max(FIT.minRows, Math.min(FIT.maxRows, Number(rows) || status.rows));
			term.resize(c, r);
			status.cols = c;
			status.rows = r;
			return { cols: c, rows: r };
		},
		focus() {
			try {
				term.focus();
				return true;
			} catch {
				return false;
			}
		},
		/* Host directory mount.  The real path is the HUD "打开本机目录…"
		 * button (showDirectoryPicker needs a user gesture); these methods are
		 * the same path with the handle injected, which is what the headless
		 * acceptance test uses with an OPFS directory handle. */
		hostDir: {
			supported() {
				return fileSystemAccessSupported();
			},
			status() {
				const out = JSON.parse(JSON.stringify(status.hostDir));
				out.executor = lastHostExecutor ? lastHostExecutor.stats() : null;
				out.mountedHandle = hostMount ? { point: hostMount.point, name: hostMount.name, source: hostMount.source } : null;
				return out;
			},
			pick() {
				return pickHostDir();
			},
			mountHandle(handle, options) {
				return mountHostDirHandle(handle, options || {});
			},
			/* Change the mount point of the granted directory without a picker. */
			remount(point) {
				return remountHostDir(point);
			},
			/* Pure validator (no side effect): the HUD and the tests can ask
			 * what a point would be refused for. */
			validate(point) {
				return validateMountPoint(point, { reserved: ['/host'] });
			},
			unmount() {
				return unmountHostDir();
			},
			restore() {
				return restoreHostDir();
			},
		},
		/* Loading progress.  `state()` is the same object as
		 * window.__C6OS_load (phase, per-asset bytes, error).  `retry()` is
		 * what the overlay's 重试 button calls; `fetchProbe` runs the real
		 * streaming fetch against an arbitrary URL and feeds its samples into
		 * the overlay, so the indeterminate (no Content-Length) rule can be
		 * exercised end to end without a fake server. */
		load: {
			state() {
				return loadUi ? loadUi.probe() : (window.__C6OS_load || null);
			},
			retry(id) {
				return retryAsset(id || (loadUi && loadUi.error ? loadUi.error.id : ''));
			},
			phases: LOAD_ASSETS.map((asset) => asset.id),
			async fetchProbe(url) {
				const target = new URL(String(url), document.baseURI).href;
				const result = await streamFetchBytes(target, {
					onProgress: (sample) => {
						if (loadUi) loadUi.asset({ id: 'probe', label: 'chunked probe', url: target, ...sample });
					},
				});
				return {
					loaded: result.bytes.byteLength,
					total: result.total,
					measured: result.measured,
					declared: result.declared,
					ms: Math.round(result.ms),
					url: target,
				};
			},
		},
		layout: TTY_LAYOUT,
	};

	window.addEventListener('beforeunload', () => {
		if (!ctrl) return;
		Atomics.store(ctrl, I.PAGE_CLOSED, 1);
		Atomics.notify(ctrl, I.OUT_TAIL);
		Atomics.notify(ctrl, I.IN_HEAD);
		if (worker) worker.postMessage({ type: 'close' });
	});

	/* ---- page-lifecycle wakeups (idle-freeze fix) -------------------------
	 * Whatever stopped the pump -- a throttled interval, a frozen tab, an
	 * occluded window, a sleeping machine -- the moment the page runs again it
	 * must catch up *now*, not at the next timer.  Nothing here advances guest
	 * time or fakes progress: it only drains bytes the Worker already wrote
	 * (and the worker's own `tty-out` message is the primary path). */
	const wakePump = (why) => {
		try { pumpNow(why); } catch { /* never break a lifecycle event */ }
	};
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) wakePump('visible');
	}, { passive: true });
	/* Page Lifecycle API: `freeze`/`resume` fire when the browser suspends and
	 * resumes a background tab (Chromium freezes a hidden tab after a few
	 * minutes and stops every thread it owns, Worker included). */
	document.addEventListener('resume', () => wakePump('resume'), { passive: true });
	window.addEventListener('pageshow', (event) => {
		if (event.persisted) wakePump('pageshow');
	}, { passive: true });
	window.addEventListener('focus', () => wakePump('focus'), { passive: true });

	/* ---- boot ------------------------------------------------------------- */
	renderHud();
	/* Fit the real viewport first: the SAB COLS/ROWS the Worker receives (and
	 * the first TIOCGWINSZ the guest makes) then describe the page, not the
	 * PAGE.cols/rows fallback. */
	fitTerminal();
	if (location.protocol !== 'http:' && location.protocol !== 'https:') {
		fail('page must be served over http(s) so Workers and SAB have a real origin');
		return;
	}
	if (!status.crossOriginIsolated) {
		fail('crossOriginIsolated is false: serve COOP: same-origin + COEP: require-corp');
		return;
	}
	if (!status.sabAvailable) {
		fail('SharedArrayBuffer is unavailable');
		return;
	}
	/* HUD file picker: a real <input type=file>; the label is the button.  The
	 * value is cleared after each pick so re-selecting the same file fires
	 * `change` again. */
	const uploadInput = document.getElementById('image-upload');
	if (uploadInput) {
		uploadInput.addEventListener('change', () => {
			const file = uploadInput.files && uploadInput.files[0];
			uploadInput.value = '';
			if (!file) return;
			void applyUpload(file, file.name);
		});
	}
	/* Host directory: the button calls showDirectoryPicker from the click (the
	 * API needs a user gesture); the unmount button only appears while mounted. */
	wireHostDirUi();
	/* Liveness: the HUD notice + "restart the guest" are the only actions the
	 * page offers when the tty is not being consumed (see checkLiveness). */
	if (wedgeRestartBtn) {
		wedgeRestartBtn.addEventListener('click', () => {
			if (!pageReady || !worker) return;
			note('restart requested from the HUD liveness notice');
			stopWorker();
			startWorker();
		});
	}
	pageReady = true;
	startWorker();
	/* Offer the directory granted in a previous visit.  Chromium usually keeps
	 * the grant across a reload; when it reports 'prompt' the same button
	 * re-requests it, and until then /host simply does not exist for the guest. */
	void restoreHostDir();
})();