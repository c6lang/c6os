/*
 * Page driver for the wasm-alpine browser TTY.
 *
 *   xterm.js  <->  SharedArrayBuffer rings  <->  alpine-worker.bundle.js
 *
 * Keyboard bytes (term.onData) are pushed into the input ring; the Worker's
 * guest fd 0 blocks in Atomics.wait for them.  Guest fd 1/2 bytes are drained
 * from the output ring into xterm, and the page acknowledges the tail so a
 * fast guest can never overrun the ring.  Resize writes columns/rows into the
 * SAB control block, where the Worker's process.stdout.columns getter and the
 * TIOCGWINSZ ioctl read them.
 *
 * window.__ALPINE is the headless acceptance surface:
 *   termText()  -> everything actually received from the guest
 *   type(text)  -> feed text as if typed (CR is normalised to LF, like ICRNL)
 *   status()    -> plain-object snapshot (worker stages, image, counters, errors)
 *   resize(), focus(), close()
 */
import {
	TTY_LAYOUT,
	TTY_INDEX as I,
	attachTtyViews,
	createTtySab,
} from './tty-layout.mjs';

(() => {
	'use strict';

	const enc = new TextEncoder();
	const decoder = new TextDecoder('utf-8');
	const MAX_TRANSCRIPT = 1024 * 1024;

	const banner = document.getElementById('banner');
	const errBox = document.getElementById('err');
	const kvCols = document.getElementById('kv-cols');
	const kvRows = document.getElementById('kv-rows');
	const kvBytes = document.getElementById('kv-bytes');
	const kvStage = document.getElementById('kv-stage');
	const termEl = document.getElementById('term');

	const status = {
		state: 'BOOT',
		worker: false,
		workerUrl: 'alpine-worker.bundle.js',
		pageUrl: location.href,
		userAgent: navigator.userAgent,
		crossOriginIsolated: window.crossOriginIsolated === true,
		sabAvailable: typeof SharedArrayBuffer === 'function',
		cols: 100,
		rows: 30,
		termBytes: 0,
		promptSeen: false,
		stage: 'boot',
		workerLog: [],
		error: null,
	};

	window.__ALPINE = {
		termText,
		type(text) {
			return pushInput(String(text == null ? '' : text));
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
			}
			return JSON.parse(JSON.stringify(status));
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

	let ctrl = null;
	let inRing = null;
	let outRing = null;
	let worker = null;
	let workerSab = null;
	let drainTimer = null;
	let transcript = '';
	let pendingInput = [];
	let decoderPending = false;
	let finished = false;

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
		pushInput(data);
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
		setState('FAILED');
		if (errBox) {
			errBox.hidden = false;
			errBox.textContent = status.error;
		}
		console.error('[alpine] FAILED: ' + status.error);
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

	// ---- input ring ----------------------------------------------------------
	/**
	 * Feed bytes to the guest.  xterm reports Enter as CR; the guest's fake
	 * tty has no ICRNL translation, so map CR/CRLF to LF (exactly what the
	 * terminal driver would have delivered).  Nothing is echoed here: the
	 * guest ash line editor echoes what it reads.
	 */
	function pushInput(text) {
		const normalized = String(text).replace(/\r\n?/g, '\n');
		if (!ctrl) {
			pendingInput.push(normalized);
			return 0;
		}
		const bytes = enc.encode(normalized);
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
			if (typeof chunk === 'string') pushInput(chunk);
			else pushBytes(chunk);
		}
	}

	function closeInput() {
		if (!ctrl) return false;
		Atomics.store(ctrl, I.IN_CLOSED, 1);
		Atomics.notify(ctrl, I.IN_HEAD);
		note('page closed the guest input (EOF)');
		return true;
	}

	// ---- output ring ---------------------------------------------------------
	function drain() {
		if (!ctrl || !outRing) return;
		flushPendingInput();

		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		if (head !== tail) {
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
				if (!status.promptSeen && /\/ #/.test(transcript)) {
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
	}

	function termText() {
		return transcript;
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
				if (message.options) status.options = message.options;
				if (message.image) status.imageMeta = message.image;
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
			case 'stats': {
				status.stats = message;
				status.guestOutBytes = message.guestOutBytes;
				status.guestInBytes = message.guestInBytes;
				status.readCalls = message.readCalls;
				status.waitCalls = message.waitCalls;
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
				note('guest exited rc=' + message.rc +
					(message.error ? ' error=' + message.error : ''));
				if (message.error) {
					showExitError(message.error);
					setState('FAILED');
				} else {
					setState('DONE');
				}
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

		worker.onmessage = (event) => handleMessage(event.data);
		worker.onerror = (event) => {
			const message = 'Worker error: ' + (event.message || 'unknown') +
				(event.filename ? ' at ' + event.filename + ':' + event.lineno : '');
			if (typeof event.preventDefault === 'function') event.preventDefault();
			fail(message);
		};
		worker.onmessageerror = () => fail('Worker message could not be deserialized');

		worker.postMessage({
			type: 'start',
			sab: workerSab,
			cols: status.cols,
			rows: status.rows,
		});
		note('worker started; SAB ' + TTY_LAYOUT.sabBytes + ' bytes ' +
			status.cols + 'x' + status.rows + '; hostExec disabled');
		setState('STARTING');
		drainTimer = setInterval(drain, 8);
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
	startWorker();
})();
