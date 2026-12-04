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
 */
import {
	TTY_LAYOUT,
	TTY_INDEX as I,
	attachTtyViews,
	createTtySab,
} from './tty-layout.mjs';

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
	const isolationEl = document.getElementById('isolation');
	const errEl = document.getElementById('err');
	const termEl = document.getElementById('term');

	const status = {
		state: 'BOOT',
		stage: 'initial',
		worker: false,
		crossOriginIsolated: window.crossOriginIsolated === true,
		sabAvailable: typeof SharedArrayBuffer === 'function',
		cols: PAGE.cols || 100,
		rows: PAGE.rows || 30,
		termBytes: 0,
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
		workerLog: [],
	};

	const term = new Terminal({
		cols: status.cols,
		rows: status.rows,
		scrollback: 5000,
		cursorBlink: false,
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
	term.focus();
	termEl.addEventListener('mousedown', () => term.focus());

	let ctrl = null;
	let inRing = null;
	let outRing = null;
	let worker = null;
	let transcript = '';
	let pendingInput = [];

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
		document.title = (PAGE.title || 'c6os') + ' · ' + status.state;
	}

	function setState(next, extra) {
		status.state = next;
		if (extra) Object.assign(status, extra);
		renderHud();
	}

	function fail(message) {
		status.error = String(message);
		setState('FAILED');
		errEl.style.display = 'block';
		errEl.textContent = status.error;
		console.error('[c6os-page] FAILED: ' + status.error);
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
	 * tty host applies canonical mode/ECHO/ICRNL exactly like a tty driver. */
	term.onData((data) => {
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

	/* ---- output ring ----------------------------------------------------- */
	function drain() {
		if (!ctrl || !outRing) return;
		flushPendingInput();
		const head = Atomics.load(ctrl, I.OUT_HEAD);
		const tail = Atomics.load(ctrl, I.OUT_TAIL);
		if (head === tail) return;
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
		}
		flushHost();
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
			case 'stage':
				status.stage = message.stage;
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
			case 'error':
				fail(message.error || 'worker error');
				return;
			default:
				note('worker message ' + JSON.stringify(message).slice(0, 240));
		}
	}

	function startWorker() {
		const sab = createTtySab();
		const views = attachTtyViews(sab);
		ctrl = views.ctrl;
		inRing = views.input;
		outRing = views.output;
		Atomics.store(ctrl, I.COLS, status.cols);
		Atomics.store(ctrl, I.ROWS, status.rows);

		hostLine(`booting c6os wasm kernel + ${PAGE.guestLabel || 'x64lang Alpine BusyBox guest'}…`);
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
		worker.postMessage({
			type: 'start',
			sab,
			ctrlInts: TTY_LAYOUT.ctrlInts,
			cols: status.cols,
			rows: status.rows,
			debug: DEBUG,
			requireSoftMmu: PAGE.requireSoftMmu === true,
			relayUrl: window.__C6OS_PAGE && window.__C6OS_PAGE.relayUrl,
			c6osUrl: assetUrl(PAGE.c6osUrl, '../c6os/build/wasm-load/c6os.wasm'),
			guestUrl: assetUrl(PAGE.guestUrl, '../build/busybox-sh-uya.wasm'),
			agentUrl: PAGE.agentUrl === null ? null : assetUrl(PAGE.agentUrl, '../build/uya-agent-tui.wasm'),
			agentGzUrl: PAGE.agentGzUrl === null ? null : assetUrl(PAGE.agentGzUrl, '../build/uya-agent-tui.wasm.gz'),
			imageManifestUrl: assetUrl(PAGE.imageManifestUrl, '../image/manifest.json'),
			imageBlobUrl: assetUrl(PAGE.imageBlobUrl, '../image/image.bin'),
		});
		setState('STARTING');
		setInterval(drain, 8);
		setInterval(flushHost, 200);
		note(`worker started; SAB ${TTY_LAYOUT.sabBytes} B; ${status.cols}x${status.rows}`);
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
		status() {
			const out = JSON.parse(JSON.stringify(status));
			if (ctrl) {
				out.sabAttached = true;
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
			}
			return out;
		},
		resize(cols, rows) {
			const c = Math.max(20, Math.min(300, Number(cols) || status.cols));
			const r = Math.max(5, Math.min(120, Number(rows) || status.rows));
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
		layout: TTY_LAYOUT,
	};

	window.addEventListener('beforeunload', () => {
		if (!ctrl) return;
		Atomics.store(ctrl, I.PAGE_CLOSED, 1);
		Atomics.notify(ctrl, I.OUT_TAIL);
		Atomics.notify(ctrl, I.IN_HEAD);
		if (worker) worker.postMessage({ type: 'close' });
	});

	/* ---- boot ------------------------------------------------------------- */
	renderHud();
	term.resize(status.cols, status.rows);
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
	startWorker();
})();