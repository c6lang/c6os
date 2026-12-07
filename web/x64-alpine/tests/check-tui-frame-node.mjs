#!/usr/bin/env node
/*
 * check-tui-frame-node.mjs — measure the uya-agent TUI *frame* in the wasm
 * browser guest, at an explicitly chosen terminal geometry, and separate the
 * two candidate causes of the 2026-12-07 "popup borders do not line up" report:
 *
 *   1. WRONG GEOMETRY   the guest's TIOCGWINSZ answer differs from the width the
 *                       page actually renders (hardcoded 24x80 before the
 *                       winsize fix in abi/wasm-linux/wasm_syscall.c6).  The TUI
 *                       then lays its box out for a width the renderer does not
 *                       have: rows overflow the grid, the right border is
 *                       clamped to the last column or pushed off, and the
 *                       "bottom rule" (`--- 统计 (...) ---`) appears without a
 *                       right border.
 *   2. WIDTH MATH       the TUI sizes cells differently from the terminal for
 *                       wide / ambiguous / zero-width characters (CJK labels,
 *                       `…`, `·`, `▏`, combining marks).  Even with the right
 *                       geometry every row containing wide text shifts by one
 *                       cell per character, so the right border is ragged
 *                       *within* one frame.
 *
 * HOW IT MEASURES (no screenshots, no browser)
 *   * Boots the exact staged page assets (`web/dist`: c6os.wasm + busybox +
 *     the real gz uya-agent TUI) through the same Node harness the shipped
 *     smoke test uses (`web/x64-alpine/tests/smoke-worker.mjs`), with the SAB
 *     COLS/ROWS words set to a requested geometry before boot.
 *   * Captures the raw byte stream the guest writes (OUT ring), not a rendered
 *     image, and feeds it to a small terminal model (SGR ignored, CUP/ED/EL,
 *     CR/LF/BS/TAB, DECAWM on/off — the TUI turns autowrap OFF with ESC[?7l, so
 *     overflow clamps at the last column instead of wrapping).
 *   * Replays the same stream through TWO width models:
 *       - EAW: East-Asian-Width, wide = 2 columns, combining/zero-width = 0
 *              (what a real terminal / xterm.js does);
 *       - NAIVE: one JS code point = one cell.
 *     The model that makes the frame rectangular is the one the TUI used.
 *   * For `/help` and `/status` reports every box row's actual right-border
 *     column, the spread, missing-border rows and every DECAWM clamp event,
 *     then repeats at a second geometry (80x40 and 120x40).
 *
 * WHAT FAILS
 *   * frame ragged under the EAW model (cause 2), or
 *   * the box does not move/adapt when the requested width changes, i.e. the
 *     left/right border columns are identical at 80 and 120 (cause 1).
 *     This second assertion is a hard regression pin: it *is* the winsize fix
 *     in the kernel.  On a pre-fix build it fails by design; set
 *     TUI_FRAME_ALLOW_FIXED_GEOMETRY=1 only when measuring such an old artifact
 *     (it downgrades that one check to a warning and never touches the frame
 *     math checks).
 *
 * Usage:
 *   node web/x64-alpine/tests/check-tui-frame-node.mjs
 *   node ... --dist web/dist --cols 80,120 --rows 40
 *   TUI_FRAME_DUMP=1 node ...            # dump the parsed popup grid
 *
 * Success ends with exactly:
 *   PASS: TUI frames are rectangular and follow the page geometry
 */
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const argv = process.argv.slice(2);
let DIST = path.join(REPO, 'web', 'dist');
let wantCols = [80, 120];
let wantRows = 40;
for (let i = 0; i < argv.length; i += 1) {
	if (argv[i] === '--dist') DIST = path.resolve(argv[++i]);
	else if (argv[i] === '--cols') wantCols = argv[++i].split(',').map((x) => Number(x));
	else if (argv[i] === '--rows') wantRows = Number(argv[++i]);
	else throw new Error('unknown argument: ' + argv[i]);
}
const LOG_DIR = process.env.C6OS_LOG_DIR || path.join(REPO, 'build', 'x64-alpine-tests');
const DUMP = process.env.TUI_FRAME_DUMP === '1';
const ALLOW_FIXED_GEOMETRY = process.env.TUI_FRAME_ALLOW_FIXED_GEOMETRY === '1';

const staged = {
	c6os: path.join(DIST, 'c6os', 'build', 'wasm-load', 'c6os.wasm'),
	guest: path.join(DIST, 'build', 'busybox-sh-uya.wasm'),
	agentGz: path.join(DIST, 'build', 'uya-agent-tui.wasm.gz'),
	imageDir: path.join(DIST, 'image'),
	modulesDir: path.join(DIST, 'web'),
};
for (const [name, file] of Object.entries(staged)) {
	if (!fs.existsSync(file)) throw new Error('staged asset missing (' + name + '): ' + file);
}
const { createTtySab, attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } =
	await import(pathToFileURL(path.join(staged.modulesDir, 'tty-layout.mjs')).href);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==========================================================================
 * Display width
 * ========================================================================== */
/* East-Asian-Width (what xterm.js / a real terminal uses): wide = 2,
 * combining / zero-width = 0, everything else = 1.  Deliberately a table, not
 * `Intl.Segmenter`, so the rule the test asserts on is readable. */
function isWideCp(cp) {
	return (cp >= 0x1100 && cp <= 0x115f) ||      /* Hangul Jamo */
		cp === 0x2329 || cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||          /* CJK radicals / punctuation */
		(cp >= 0x3041 && cp <= 0x33ff) ||          /* kana / bopomofo / compat */
		(cp >= 0x3400 && cp <= 0x4dbf) ||          /* CJK ext A */
		(cp >= 0x4e00 && cp <= 0x9fff) ||          /* CJK unified */
		(cp >= 0xa000 && cp <= 0xa4cf) ||          /* Yi */
		(cp >= 0xa960 && cp <= 0xa97f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||          /* Hangul syllables */
		(cp >= 0xf900 && cp <= 0xfaff) ||          /* CJK compat ideographs */
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||          /* fullwidth forms */
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f5ff) ||        /* emoji */
		(cp >= 0x1f600 && cp <= 0x1f64f) ||
		(cp >= 0x1f680 && cp <= 0x1f6ff) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd);          /* CJK ext B+ */
}
function isZeroWidthCp(cp) {
	return (cp >= 0x0300 && cp <= 0x036f) ||      /* combining diacritics */
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||          /* combining for symbols */
		(cp >= 0xfe00 && cp <= 0xfe0f) ||          /* variation selectors */
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff;
}
function eawWidth(ch) {
	const cp = ch.codePointAt(0);
	if (cp === 0) return 0;
	if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (isZeroWidthCp(cp)) return 0;
	return isWideCp(cp) ? 2 : 1;
}
const naiveWidth = () => 1;

/* ==========================================================================
 * Tiny terminal model: SGR is ignored; CUP/ED/EL/CHA/VPA + CR LF BS TAB are
 * honoured.  The TUI writes with ESC[r (scroll-region reset) and absolute
 * ESC[<r>;<c>H, and turns autowrap off (ESC[?7l), so overflow must clamp at
 * the last column rather than wrap — that difference is exactly what the user
 * sees as "the border is missing".
 * ========================================================================== */
class Term {
	constructor(cols, rows, widthOf, name) {
		this.cols = cols;
		this.rows = rows;
		this.widthOf = widthOf;
		this.name = name;
		this.grid = Array.from({ length: rows }, () => new Array(cols).fill(null));
		this.r = 0;
		this.c = 0;
		this.autowrap = true;
		/* evidence of the TUI writing past the renderer's width */
		this.clamps = 0;
		this.clampRows = new Map();          /* row -> how many overflows */
		this.unknownCsi = new Set();
		this.state = 'text';
		this.csi = '';
		this.oscEsc = false;
	}
	clear() {
		for (const row of this.grid) row.fill(null);
	}
	scroll() {
		this.grid.shift();
		this.grid.push(new Array(this.cols).fill(null));
	}
	put(ch) {
		const w = this.widthOf(ch);
		if (w <= 0) {
			/* combining mark: attach to the previous cell, occupying no column */
			const c = Math.max(0, this.c - 1);
			const cell = this.grid[this.r][c];
			if (typeof cell === 'string' && cell.length) this.grid[this.r][c] = cell + ch;
			return;
		}
		if (this.c + w > this.cols) {
			if (this.autowrap) {
				this.c = 0;
				this.r += 1;
				if (this.r >= this.rows) { this.r = this.rows - 1; this.scroll(); }
			} else {
				this.clamps += 1;
				this.clampRows.set(this.r, (this.clampRows.get(this.r) || 0) + 1);
				this.c = Math.max(0, this.cols - w);
			}
		}
		if (this.c + w > this.cols) return;              /* wider than the grid */
		this.grid[this.r][this.c] = ch;
		if (w === 2) this.grid[this.r][this.c + 1] = '';
		if (this.c + w >= this.cols) this.c = this.autowrap ? this.cols : this.cols - 1;
		else this.c += w;
	}
	nl() {
		this.r += 1;
		if (this.r >= this.rows) { this.r = this.rows - 1; this.scroll(); }
	}
	feed(s) {
		for (const ch of s) this.step(ch);
	}
	step(ch) {
		if (this.state === 'osc') {
			if (ch === '\x07') { this.state = 'text'; return; }
			if (this.oscEsc) {
				this.oscEsc = false;
				if (ch === '\\') { this.state = 'text'; return; }
			}
			if (ch === '\x1b') this.oscEsc = true;
			return;
		}
		if (this.state === 'esc') {
			if (ch === '[') { this.state = 'csi'; this.csi = ''; return; }
			if (ch === ']') { this.state = 'osc'; this.oscEsc = false; return; }
			this.state = 'text';
			return;                                   /* ESC 7/8/(/)/=/> : ignore */
		}
		if (this.state === 'csi') {
			const code = ch.codePointAt(0);
			if (code >= 0x40 && code <= 0x7e) { this.applyCsi(this.csi, ch); this.state = 'text'; }
			else this.csi += ch;
			return;
		}
		switch (ch) {
		case '\x1b': this.state = 'esc'; return;
		case '\r': this.c = 0; return;
		case '\n': this.nl(); return;
		case '\b': this.c = Math.max(0, this.c - 1); return;
		case '\t': this.c = Math.min(this.cols - 1, (this.c + 8) & ~7); return;
		default: break;
		}
		const cp = ch.codePointAt(0);
		if (cp < 0x20 || cp === 0x7f) return;
		this.put(ch);
	}
	applyCsi(raw, final) {
		const priv = /^[?<>]/.test(raw);
		const body = priv ? raw.slice(1) : raw;
		const params = body === '' ? [] : body.split(';').map((x) => (x === '' ? 0 : Number(x)));
		const p = (i, d) => (Number.isFinite(params[i]) ? params[i] : d);
		switch (final) {
		case 'H': case 'f':
			this.r = Math.min(this.rows - 1, Math.max(0, p(0, 1) - 1));
			this.c = Math.min(this.cols - 1, Math.max(0, p(1, 1) - 1));
			return;
		case 'A': this.r = Math.max(0, this.r - Math.max(1, p(0, 1))); return;
		case 'B': this.r = Math.min(this.rows - 1, this.r + Math.max(1, p(0, 1))); return;
		case 'C': this.c = Math.min(this.cols - 1, this.c + Math.max(1, p(0, 1))); return;
		case 'D': this.c = Math.max(0, this.c - Math.max(1, p(0, 1))); return;
		case 'E': this.r = Math.min(this.rows - 1, this.r + Math.max(1, p(0, 1))); this.c = 0; return;
		case 'F': this.r = Math.max(0, this.r - Math.max(1, p(0, 1))); this.c = 0; return;
		case 'G': this.c = Math.min(this.cols - 1, Math.max(0, p(0, 1) - 1)); return;
		case 'd': this.r = Math.min(this.rows - 1, Math.max(0, p(0, 1) - 1)); return;
		case 'J': {
			const m = p(0, 0);
			if (m === 2 || m === 3) { this.clear(); return; }
			const from = m === 1 ? 0 : this.r;
			const to = m === 1 ? this.r : this.rows - 1;
			for (let r = from; r <= to; r += 1) {
				const a = r === this.r && m !== 1 ? this.c : 0;
				const b = r === this.r && m !== 2 ? this.cols - 1 : this.cols - 1;
				for (let c = a; c <= b; c += 1) this.grid[r][c] = null;
			}
			return;
		}
		case 'K': {
			const m = p(0, 0);
			const a = m === 1 ? 0 : this.c;
			const b = m === 1 ? this.c : this.cols - 1;
			for (let c = a; c <= b; c += 1) this.grid[this.r][c] = null;
			return;
		}
		case 'X': {
			const n = Math.max(1, p(0, 1));
			for (let c = this.c; c < Math.min(this.cols, this.c + n); c += 1) this.grid[this.r][c] = null;
			return;
		}
		case 'S': for (let n = 0; n < Math.max(1, p(0, 1)); n += 1) this.scroll(); return;
		case 'T': {
			for (let n = 0; n < Math.max(1, p(0, 1)); n += 1) {
				this.grid.pop();
				this.grid.unshift(new Array(this.cols).fill(null));
			}
			return;
		}
		case 'h': case 'l':
			if (!priv) return;
			for (const m of params) {
				if (m === 7) this.autowrap = final === 'h';
				else if (m === 1049 || m === 1047 || m === 1048 || m === 47) {
					if (final === 'h') { this.clear(); this.r = 0; this.c = 0; }
				}
			}
			return;
		case 'm': return;                             /* SGR: no cell effect */
		case 'r': case 'n': case 'c': case 't': case '@': case 'P': case 'L': case 'M':
			return;                                   /* scroll region / reports / insert */
		default:
			this.unknownCsi.add(final);
			return;
		}
	}
	rowText(r) {
		let out = '';
		for (let c = 0; c < this.cols; c += 1) {
			const cell = this.grid[r][c];
			out += cell === null ? ' ' : cell;
		}
		return out.replace(/ +$/, '');
	}
}

/* ==========================================================================
 * Frame analysis
 * ========================================================================== */
const BORDER_RIGHT = new Set(['╮', '│', '╯', '┤']);
const BORDER_LEFT = new Set(['╭', '╰', '│', '├']);

function analyzeBox(gridTerm, cols) {
	const { grid, rows } = gridTerm;
	let top = -1;
	for (let r = 0; r < rows; r += 1) {
		if (grid[r].includes('╭')) top = r;         /* last box opened = the popup */
	}
	if (top < 0) return { found: false };
	let bottom = -1;
	for (let r = top + 1; r < rows; r += 1) {
		if (grid[r].includes('╰')) { bottom = r; break; }
	}
	if (bottom < 0) return { found: false, top };
	/* Left border = the *first* border glyph on the row, right border = the
	 * *last* one (a body row has both, so the scan direction matters). */
	const firstOf = (r, set) => {
		for (let i = 0; i < cols; i += 1) if (set.has(grid[r][i])) return i;
		return -1;
	};
	const lastOf = (r, set) => {
		for (let i = cols - 1; i >= 0; i -= 1) if (set.has(grid[r][i])) return i;
		return -1;
	};
	const leftCols = [];
	const rightCols = [];
	const lines = [];
	const missing = [];
	for (let r = top; r <= bottom; r += 1) {
		const L = firstOf(r, BORDER_LEFT);
		const last = lastOf(r, BORDER_RIGHT);
		/* A genuine right border is strictly right of the left border.  A row
		 * whose only '│' is the left one has no right border: that is the
		 * "border missing" shape (when the guest draws for a wider terminal,
		 * its padding overwrites the clamped border with spaces). */
		const R = last > L ? last : -1;
		leftCols.push(L);
		rightCols.push(R);
		if (R < 0) missing.push(r - top);
		lines.push({
			off: r - top,
			gridRow: r,
			left: L,
			right: R,
			clamped: gridTerm.clampRows.has(r) ? gridTerm.clampRows.get(r) : 0,
			text: gridTerm.rowText(r),
		});
	}
	const rights = rightCols.filter((c) => c >= 0);
	const lefts = leftCols.filter((c) => c >= 0);
	return {
		found: true,
		top,
		bottom,
		lines,
		missing,
		left: Math.min(...lefts),
		right: Math.max(...rights),
		rightSet: [...new Set(rights)].sort((a, b) => a - b),
		leftSet: [...new Set(lefts)].sort((a, b) => a - b),
		spread: rights.length ? Math.max(...rights) - Math.min(...rights) : -1,
		totalClamps: gridTerm.clamps,
	};
}

function preview(text, max = 74) {
	let out = '';
	let w = 0;
	for (const ch of text) {
		const cw = eawWidth(ch);
		if (w + cw > max) return out + '…';
		out += ch;
		w += cw;
	}
	return out;
}

/* ==========================================================================
 * Boot one geometry and capture the raw guest byte stream
 * ========================================================================== */
async function runGeometry(cols, rows, tag) {
	const sab = createTtySab();
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	/* The page's side of the contract: COLS/ROWS + one RESIZE_SEQ bump. */
	Atomics.store(ctrl, I.COLS, cols);
	Atomics.store(ctrl, I.ROWS, rows);
	Atomics.add(ctrl, I.RESIZE_SEQ, 1);
	Atomics.notify(ctrl, I.RESIZE_SEQ);

	const decoder = new TextDecoder('utf-8');
	let transcript = '';
	let draining = true;

	function drainOutput() {
		while (draining) {
			const head = Atomics.load(ctrl, I.OUT_HEAD);
			const tail = Atomics.load(ctrl, I.OUT_TAIL);
			const avail = head - tail;
			if (avail <= 0) return;
			const n = Math.min(avail, TTY_LAYOUT.outputCap);
			const bytes = new Uint8Array(n);
			const start = tail & TTY_LAYOUT.outputMask;
			const first = Math.min(n, TTY_LAYOUT.outputCap - start);
			bytes.set(views.output.subarray(start, start + first), 0);
			if (n > first) bytes.set(views.output.subarray(0, n - first), first);
			Atomics.store(ctrl, I.OUT_TAIL, tail + n);
			Atomics.notify(ctrl, I.OUT_TAIL);
			transcript += decoder.decode(bytes, { stream: true });
		}
	}
	function push(text) {
		const bytes = new TextEncoder().encode(text);
		let off = 0;
		while (off < bytes.length) {
			const head = Atomics.load(ctrl, I.IN_HEAD);
			const tail = Atomics.load(ctrl, I.IN_TAIL);
			const free = TTY_LAYOUT.inputCap - (head - tail);
			if (free <= 0) { drainOutput(); continue; }
			const n = Math.min(free, bytes.length - off);
			views.input.set(bytes.subarray(off, off + n), head & TTY_LAYOUT.inputMask);
			Atomics.store(ctrl, I.IN_HEAD, head + n);
			Atomics.notify(ctrl, I.IN_HEAD);
			off += n;
		}
		return bytes.length;
	}
	async function waitForText(marker, timeoutMs, label, from = 0) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			drainOutput();
			if (transcript.indexOf(marker, from) >= 0) return;
			await sleep(25);
		}
		throw new Error('timeout waiting for ' + (label || marker) +
			' (tail=' + JSON.stringify(transcript.slice(-500)) + ')');
	}
	async function quiet(ms = 500) {
		let last = -1;
		let stable = 0;
		/* The selected overlay row is a marquee and redraws forever, so this is
		 * "settle the frame enough to read", not "wait for all output to stop". */
		const deadline = Date.now() + 4000;
		while (Date.now() < deadline) {
			drainOutput();
			if (transcript.length === last) {
				stable += 50;
				if (stable >= ms) return;
			} else {
				last = transcript.length;
				stable = 0;
			}
			await sleep(50);
		}
	}

	const worker = new Worker(new URL('./smoke-worker.mjs', import.meta.url), {
		workerData: {
			sab,
			c6osPath: staged.c6os,
			guestPath: staged.guest,
			agentPath: null,
			agentGzPath: staged.agentGz,
			imageDir: staged.imageDir,
			modulesDir: staged.modulesDir,
		},
	});
	let reply = null;
	worker.on('message', (m) => { reply = m; });
	worker.on('error', (err) => { reply = { type: 'error', error: String((err && err.stack) || err) }; });
	worker.on('exit', (code) => { if (!reply) reply = { type: 'error', error: 'worker exited ' + code }; });

	const timer = setInterval(drainOutput, 5);
	try {
		const deadline = Date.now() + 180000;
		while ((!reply || reply.type !== 'ready') && Date.now() < deadline) {
			drainOutput();
			if (reply && reply.type === 'error') throw new Error('worker error: ' + reply.error);
			await sleep(25);
		}
		if (!reply || reply.type !== 'ready') throw new Error('worker never ready: ' + JSON.stringify(reply));

		await waitForText('# ', 60000, 'shell prompt');
		/* The TUI needs *some* configured endpoint to start.  The page no longer
		 * injects the dead loopback triple: a bare `uya-agent` runs on the
		 * agent's own https://api.deepseek.com/v1 with no API key, so the
		 * committed agent prints `error: no API key…` instead of a first
		 * screen.  This suite measures the frame geometry, not the network, so
		 * it opts into the documented offline default the way a page user can:
		 * UYA_AGENT_OFFLINE=1 makes the launch line inject the dead
		 * http://127.0.0.1:9/v1 + sk-c6os-x4b-offline triple. */
		const optInAt = transcript.length;
		push('export UYA_AGENT_OFFLINE=1\r');
		await waitForText('# ', 20000, 'shell prompt after offline opt-in', optInAt);
		/* No `clear`/`reset`: the TUI enters the alternate screen itself
		 * (ESC[?1049h + ESC[2J), which is where the terminal model starts. */
		push('uya-agent\r');
		const tuiAt = transcript.length;
		await waitForText('Ask anything', 180000, 'TUI first screen', tuiAt);
		await quiet(800);
		const modelStart = transcript.lastIndexOf('\x1b[?1049h');
		if (modelStart < 0) throw new Error('TUI never entered the alternate screen');

		const snapshots = {};
		async function capture(name, command, marker) {
			const from = transcript.length;
			push(command);
			await waitForText(marker, 60000, name + ' popup (' + marker + ')', from);
			await quiet(700);
			const tail = transcript.slice(modelStart);
			const eaw = new Term(cols, rows, eawWidth, 'eaw');
			const naive = new Term(cols, rows, naiveWidth, 'naive');
			eaw.feed(tail);
			naive.feed(tail);
			snapshots[name] = {
				eaw: analyzeBox(eaw, cols),
				naive: analyzeBox(naive, cols),
				eawClamps: eaw.clamps,
				naiveClamps: naive.clamps,
				unknownCsi: [...eaw.unknownCsi],
				/* raw popup bytes, kept for the counterfactual replay below */
				stream: tail,
			};
			if (DUMP) {
				for (const [model, term] of [['eaw', eaw], ['naive', naive]]) {
					const box = snapshots[name][model];
					console.log(`--- dump ${name} ${model} @${cols}x${rows} ---`);
					for (let r = Math.max(0, (box.top ?? 0) - 1); r <= Math.min(rows - 1, (box.bottom ?? 0) + 1); r += 1) {
						console.log(String(r).padStart(3) + '|' + term.rowText(r));
					}
				}
			}
		}

		await capture('help', '/help\r', '撤回最后一条待发');
		push('\x1b');                                  /* esc closes the help overlay */
		await quiet(400);
		await capture('status', '/status\r', '状态（esc 关闭）');
		push('\x1b');
		await quiet(200);
		push('\x03');
		await sleep(400);
		push('\x03');                                  /* leave the TUI */
		await quiet(300);

		const clean = transcript
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
			.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
		fs.mkdirSync(LOG_DIR, { recursive: true });
		fs.writeFileSync(path.join(LOG_DIR, 'check-tui-frame-node-' + tag + '.log'),
			'cols=' + cols + ' rows=' + rows + '\n' +
			'--- stripped transcript (tail) ---\n' + clean.slice(-20000) + '\n');
		return { cols, rows, snapshots };
	} finally {
		clearInterval(timer);
		draining = false;
		try { await worker.terminate(); } catch { /* ignore */ }
	}
}

/* ==========================================================================
 * main
 * ========================================================================== */
const failures = [];
const warnings = [];
const results = [];

function report(name, geom, model, box) {
	if (!box.found) {
		console.log(`[${name} @ ${geom.cols}x${geom.rows}] ${model}: NO BOX FOUND`);
		return false;
	}
	console.log(`[${name} @ ${geom.cols}x${geom.rows}] ${model} model:` +
		` box rows ${box.top}..${box.bottom}, left=${box.left}, right=${box.right},` +
		` left-columns=${JSON.stringify(box.leftSet)}, right-columns=${JSON.stringify(box.rightSet)},` +
		` spread=${box.spread}, rectangular=${box.spread === 0 && box.missing.length === 0 ? 'YES' : 'NO'}`);
	for (const line of box.lines) {
		const r = line.right < 0 ? 'MISSING' : String(line.right);
		console.log(`    row ${String(box.top + line.off).padStart(3)}  right=${r.padStart(7)}` +
			`  clamp=${line.clamped}` + `  ${JSON.stringify(preview(line.text))}`);
	}
	if (box.missing.length) {
		console.log(`    rows without a right border: ${box.missing.join(',')}`);
	}
	if (box.totalClamps) {
		console.log(`    DECAWM clamp events in this model: ${box.totalClamps}`);
	}
	return box.spread === 0 && box.missing.length === 0 && box.leftSet.length === 1;
}

const started = Date.now();
for (const cols of wantCols) {
	const tag = cols + 'x' + wantRows;
	console.log(`\n===== requested geometry ${cols}x${wantRows} =====`);
	const run = await runGeometry(cols, wantRows, tag);
	results.push(run);
	for (const name of ['help', 'status']) {
		const snap = run.snapshots[name];
		if (!snap) { failures.push(`${name} @ ${cols}x${wantRows}: not captured`); continue; }
		const eawOk = report(name, run, 'EAW  (wide=2)', snap.eaw);
		const naiveOk = report(name, run, 'naive(char=1)', snap.naive);
		console.log(`    => EAW frame rectangular=${eawOk ? 'yes' : 'NO'},` +
			` naive frame rectangular=${naiveOk ? 'yes' : 'NO'}` +
			`  (the model that is rectangular is the cell rule the TUI actually used)`);
		if (!eawOk) {
			failures.push(`${name} @ ${cols}x${wantRows}: frame not rectangular under the ` +
				`renderer's East-Asian width rules (naive=${naiveOk ? 'rectangular' : 'also ragged'}) ` +
				`right columns ${JSON.stringify(snap.eaw.rightSet)}` +
				(snap.eaw.missing.length ? `, missing right border on rows ${snap.eaw.missing}` : ''));
		}
		if (snap.unknownCsi.length) {
			warnings.push(`${name} @ ${cols}x${wantRows}: unhandled CSI finals ` +
				snap.unknownCsi.join(',') + ' (screen may be misparsed)');
		}
	}
}

/* ---- geometry adaptation: does the box follow the requested width? ------- */
console.log('\n===== geometry adaptation (does the popup follow COLS?) =====');
/* The list overlay's width rule (uya-agent src/term/tui/overlay.uya,
 * tui_ov_box_w): default 60 columns, or cols-6 when the terminal is narrower
 * than 70; horizontally centred when cols > width + 4. */
function expectBox(cols, width = 60) {
	let w = width;
	if (cols > 6 && cols < width + 10) w = cols - 6;
	if (w < 24) w = 24;
	const left = cols > w + 4 ? Math.floor((cols - w) / 2) : 2;
	return { left, right: left + w - 1, width: w };
}
for (const name of ['help', 'status']) {
	const rows = [];
	for (const run of results) {
		const box = run.snapshots[name] && run.snapshots[name].eaw;
		const exp = expectBox(run.cols);
		const got = box && box.found ? { left: box.left, right: box.right } : null;
		console.log(`[${name}] cols=${run.cols}: expected left=${exp.left} right=${exp.right}` +
			` (60-col centred box), measured ` +
			(got ? `left=${got.left} right=${got.right}` : 'none'));
		rows.push({ cols: run.cols, exp, got });
	}
	if (rows.length >= 2 && rows.every((x) => x.got)) {
		const same = rows.every((x) => x.got.left === rows[0].got.left &&
			x.got.right === rows[0].got.right);
		if (same) {
			const msg = `[${name}] right border is at column ${rows[0].got.right} for every ` +
				`requested width (${rows.map((x) => x.cols).join(',')}): the guest ignored ` +
				`TIOCGWINSZ (cause 1)`;
			if (ALLOW_FIXED_GEOMETRY) warnings.push(msg + ' [TUI_FRAME_ALLOW_FIXED_GEOMETRY=1: warning only]');
			else failures.push(msg);
		}
		for (const x of rows) {
			if (x.got.left !== x.exp.left || x.got.right !== x.exp.right) {
				const msg = `[${name}] at cols=${x.cols} the box is at ` +
					`${x.got.left}..${x.got.right}, expected ${x.exp.left}..${x.exp.right}` +
					` (the guest's winsize differs from the page's)`;
				if (ALLOW_FIXED_GEOMETRY) warnings.push(msg + ' [warning only]');
				else failures.push(msg);
			}
		}
	}
}

/* ---- counterfactual: the same bytes on a NARROWER renderer -------------
 * This is the shape of the original report.  The guest laid the box out for
 * the geometry it was told; if the page's grid is narrower, the TUI's right
 * border lands past the last column and the terminal (DECAWM off, ESC[?7l)
 * clamps every one of those writes to the last cell.  Replaying the exact
 * captured bytes on a narrower grid therefore *measures the effect* of a
 * winsize disagreement: clamp events, the right border pinned at cols-1, and
 * the expected-column gap.  It is a detector sensitivity check, not a pass
 * condition on the product -- the product checks are the two sections above. */
if (results.length) {
	const src = results[results.length - 1];
	const narrow = Math.max(24, src.cols - 40);
	console.log(`\n===== counterfactual replay: guest laid out for ${src.cols}, renderer is ${narrow} =====`);
	let sawClamp = false;
	for (const name of ['help', 'status']) {
		const snap = src.snapshots[name];
		if (!snap) continue;
		const t = new Term(narrow, src.rows, eawWidth, 'narrow');
		t.feed(snap.stream);
		const box = analyzeBox(t, narrow);
		const full = snap.eaw;
		if (!box.found) { console.log(`[${name}] no box`); continue; }
		if (box.totalClamps > 0) sawClamp = true;
		const boxRows = box.bottom - box.top + 1;
		console.log(`[${name}] renderer ${src.cols}->${narrow}: box left=${box.left} ` +
			`right-columns=${JSON.stringify(box.rightSet)} (was ${JSON.stringify(full.rightSet)} ` +
			`at ${src.cols}), right border missing on ${box.missing.length}/${boxRows} rows ` +
			`(padding overwrote the clamped border), DECAWM clamp events=${box.totalClamps}`);
		if (DUMP) {
			for (let r = Math.max(0, box.top - 1); r <= Math.min(src.rows - 1, box.bottom + 1); r += 1) {
				console.log('  n' + String(r).padStart(3) + '|' + t.rowText(r));
			}
		}
		const clampedRows = box.lines.filter((l) => l.clamped > 0).map((l) => box.top + l.off);
		if (clampedRows.length) console.log(`    clamped rows: ${clampedRows.join(',')}`);
	}
	console.log(sawClamp
		? '    => a width disagreement shows up as clamp events and a missing right border: the metric is sensitive to cause 1'
		: '    => WARNING: the narrower replay showed no clamps; the cause-1 detector may be blind');
	if (!sawClamp) warnings.push('counterfactual narrow replay produced no clamp events');
}

for (const w of warnings) console.log('WARN ' + w);
const elapsed = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length) {
	for (const f of failures) console.error('FAIL ' + f);
	console.error(`FAIL: ${failures.length} frame check(s) failed (${elapsed}s)`);
	process.exit(1);
}
console.log(`\n${results.length} geometries x 2 popups checked in ${elapsed}s`);
console.log('PASS: TUI frames are rectangular and follow the page geometry');