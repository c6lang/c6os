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
import { parseFirmwareContainer } from './image-firmware.mjs';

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
		/* Last accepted manual firmware upload: { name, bytes, encoding,
		 * entries, blobBytes, source:'upload' }.  Bytes is the file size as
		 * read from disk; encoding is 'gzip' for .c6img.gz, 'raw' for a bare
		 * container.  `uploadError` is the last rejected upload reason. */
		upload: null,
		uploadError: null,
		uploadMaxBytes: MAX_UPLOAD_BYTES,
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
		/* The new guest gets a clean screen; the old transcript would otherwise
		 * mix two different root filesystems in termText(). */
		try {
			if (typeof term.reset === 'function') term.reset();
			else term.clear();
		} catch { /* renderer-only */ }
	}

	function startWorker() {
		const sab = createTtySab();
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
			c6osUrl: assetUrl(PAGE.c6osUrl, '../c6os/build/wasm-load/c6os.wasm'),
			guestUrl: assetUrl(PAGE.guestUrl, '../build/busybox-sh-uya.wasm'),
			agentUrl: PAGE.agentUrl === null ? null : assetUrl(PAGE.agentUrl, '../build/uya-agent-tui.wasm'),
			agentGzUrl: PAGE.agentGzUrl === null ? null : assetUrl(PAGE.agentGzUrl, '../build/uya-agent-tui.wasm.gz'),
			imageManifestUrl: assetUrl(PAGE.imageManifestUrl, '../image/manifest.json'),
			imageBlobUrl: assetUrl(PAGE.imageBlobUrl, '../image/image.bin'),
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
		drainTimer = setInterval(drain, 8);
		flushTimer = setInterval(flushHost, 200);
		note(`worker started; SAB ${TTY_LAYOUT.sabBytes} B; ${status.cols}x${status.rows}` +
			(pendingImage ? '; firmware ' + pendingImage.name : ''));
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
			}
			return out;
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
	pageReady = true;
	startWorker();
})();