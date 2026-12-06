#!/usr/bin/env node
/*
 * check-term-lineheight-node.mjs — the xterm cell must be tall enough to draw
 * DejaVu Sans Mono's underscore.
 *
 * THE BUG THIS PINS (2026-12-07, "`_` renders as a blank")
 *   In the wasm guest's terminal every `_` showed up as a space while
 *   letters, box drawing, em dashes and ANSI colour were fine.  The guest is
 *   innocent: `printf 'a_b\n'` on the pty master carries 0x61 0x5f 0x62, and
 *   page.js hands those bytes to xterm through a bare TextDecoder
 *   (drain(): decode -> term.write(text), no filtering).  The bug is
 *   geometry.  With `lineHeight: 1.0` the underscore is drawn one device
 *   pixel *below* the cell and the DOM renderer's row clips it away.
 *
 * THE ARITHMETIC (all of it measured, nothing assumed)
 *   DejaVu Sans Mono (the only family in the page's stack that exists on
 *   Linux, so its metrics are the ones that matter):
 *     unitsPerEm 2048, hhea ascender 1901, hhea descender -483
 *     U+005F '_' glyph bbox: yMin -483, yMax -403 (i.e. 2.755 .. 3.302 px
 *     below the baseline at 14 px; the bar is 0.55 px thick and its bottom
 *     edge sits exactly on the hhea descent line)
 *   Blink reports the font's "normal" line box as 16 px at 14 px and puts
 *   the baseline of a 16 px cell at 13 px; `measureText('_')` reports its
 *   painted pixel row as [3, 4) px below the baseline.
 *   xterm sizes a cell as `floor(charHeight * lineHeight)` and the DOM
 *   renderer writes every row as
 *     `height: <cell>px; line-height: <cell>px; overflow: hidden`
 *   so, with lineHeight 1.0: cell 16 px, baseline 13 px, underscore ink
 *   rows [16, 17) -> *entirely* outside a [0, 16) row -> invisible.
 *   Measured cell/baseline pairs (Chromium, DejaVu Sans Mono 14 px):
 *     lineHeight 1.0    -> cell 16, baseline 13, ink [16,17), room -1 px
 *     lineHeight 1.0625 -> cell 17, baseline 13, ink [16,17), room  0 px
 *     lineHeight 1.125  -> cell 18, baseline 14, ink [17,18), room  0 px
 *     lineHeight 1.1875 -> cell 19, baseline 14, ink [17,18), room  1 px
 *     lineHeight 1.2    -> cell 19, baseline 14, ink [17,18), room  1 px
 *   So 1.1875 is the smallest lineHeight with a whole pixel to spare and the
 *   page ships 1.2 (a bare 1.15 gives cell 18 and *zero* margin - it is
 *   visible but one font-metric rounding away from disappearing again).
 *
 * WHAT IS ASSERTED
 *   - page.js's `new Terminal({...})` options are parsed out of the source
 *     text (fontFamily / fontSize / lineHeight), so the test tracks the file
 *     that actually decides the rendering;
 *   - the cell height, baseline and underscore ink rows are derived from the
 *     font tables above for whatever fontSize/lineHeight the page uses;
 *   - the underscore's ink row must end inside the cell with at least 1 px of
 *     room (>= 1.1875 at fontSize 14), which is exactly what `_` needs in
 *     order not to be clipped by `overflow: hidden`;
 *   - the font stack must still name DejaVu Sans Mono as its Linux fallback,
 *     because every constant here belongs to that font.  If the stack changes,
 *     this test must be re-measured, not silently "fixed" by loosening it;
 *   - when the glyph outlines are readable (Linux/CI with the dejavu package)
 *     the font tables are re-read from the .ttf and must match the constants,
 *     so a font that moves in an upgrade fails here instead of in a browser.
 *
 * No browser, no guest wasm, no network: it reads page.js and (optionally) one
 * .ttf off the filesystem.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-term-lineheight-node.mjs
 *   PAGE_JS=/tmp/other/page.js node web/x64-alpine/tests/check-term-lineheight-node.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');              /* web/x64-alpine */
const PAGE = process.env.PAGE_JS
	? path.resolve(process.env.PAGE_JS)
	: path.join(BASE, 'web', 'page.js');

/* ---- the font DejaVu Sans Mono Book, in font units ---------------------- */
const UPEM = 2048;
const HHEA_ASCENDER = 1901;         /* -> 12.995 px at 14 px */
const HHEA_DESCENDER = -483;        /* ->  3.302 px at 14 px */
const UNDERSCORE_YMIN = -483;       /* '_' bottom == the hhea descent line */
const UNDERSCORE_YMAX = -403;
/* Blink/Skia: the painted row of a glyph whose ink ends `d` px below the
 * baseline is `ceil(d)` px below it (measureText().actualBoundingBoxDescent). */
const inkRowBelowBaseline = (pxBelowBaseline) => Math.ceil(pxBelowBaseline);

const TTF_CANDIDATES = [
	'/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
	'/usr/share/fonts/dejavu/DejaVuSansMono.ttf',
	'/usr/share/fonts/TTF/DejaVuSansMono.ttf',
	'/Library/Fonts/DejaVuSansMono.ttf',
];

const fails = [];
const notes = [];
function want(label, ok, detail) {
	if (ok) { notes.push('ok   ' + label + (detail ? ' (' + detail + ')' : '')); return true; }
	fails.push(label + (detail ? ' (' + detail + ')' : ''));
	console.log('FAIL ' + label + (detail ? ' (' + detail + ')' : ''));
	return false;
}

/* ---- the options the page really uses ---------------------------------- */
const source = fs.readFileSync(PAGE, 'utf8');
const termBlock = (() => {
	const at = source.indexOf('new Terminal({');
	if (at < 0) return '';
	let depth = 0;
	for (let i = at + 'new Terminal({'.length - 1; i < source.length; i += 1) {
		if (source[i] === '{') depth += 1;
		else if (source[i] === '}') { depth -= 1; if (depth === 0) return source.slice(at, i + 1); }
	}
	return source.slice(at);
})();

function option(name) {
	const re = new RegExp('\\b' + name + ':\\s*(\'([^\']*)\'|"([^"]*)"|([-\\d.]+))');
	const m = re.exec(termBlock);
	if (!m) return null;
	if (m[4] !== undefined) return Number(m[4]);
	return m[2] !== undefined ? m[2] : m[3];
}

const fontFamily = option('fontFamily');
const fontSize = option('fontSize');
const lineHeight = option('lineHeight');

console.log('[term-lineheight] page=' + path.relative(path.resolve(BASE, '..', '..'), PAGE));
if (!want('page.js constructs a Terminal with parsed options',
	!!termBlock && fontFamily !== null && Number.isFinite(fontSize) && Number.isFinite(lineHeight),
	`fontFamily=${JSON.stringify(fontFamily)} fontSize=${fontSize} lineHeight=${lineHeight}`)) {
	console.log('\nFAILED: could not read the Terminal options out of page.js');
	process.exit(1);
}

/* ---- the geometry, from those options --------------------------------- */
const ascentPx = HHEA_ASCENDER / UPEM * fontSize;
const descentPx = -HHEA_DESCENDER / UPEM * fontSize;
/* The font's normal line box, rounded to device pixels - that is what xterm
 * measures into `dimensions.css.char.height` (16 px at fontSize 14). */
const charHeightPx = Math.round(ascentPx + descentPx);
/* Blink rounds the baseline down inside the leading. */
const cellPx = Math.floor(charHeightPx * lineHeight);
const baselinePx = Math.floor(Math.round(ascentPx) + (cellPx - charHeightPx) / 2);
/* '_' hangs entirely below the baseline; Skia paints it in the row that ends
 * ceil(bottom) px below it.  Its top is ceil(yMin) as well, but only the
 * bottom matters for clipping. */
const underscoreBottomPx = -UNDERSCORE_YMIN / UPEM * fontSize;
const underscoreTopPx = -UNDERSCORE_YMAX / UPEM * fontSize;
const inkTopPx = baselinePx + Math.ceil(underscoreTopPx);
const inkBottomPx = baselinePx + inkRowBelowBaseline(underscoreBottomPx);
const roomPx = cellPx - inkBottomPx;

console.log('[term-lineheight] DejaVu Sans Mono ascent=' + ascentPx.toFixed(3) + 'px ' +
	'descent=' + descentPx.toFixed(3) + 'px -> normal line box ' + charHeightPx + 'px @ ' + fontSize + 'px');
console.log('[term-lineheight] cell=' + cellPx + 'px baseline=' + baselinePx + 'px ' +
	'underscore ink rows [' + inkTopPx + ',' + inkBottomPx + ') room=' + roomPx + 'px');
console.log('[term-lineheight] underscore bar is ' + (underscoreBottomPx - underscoreTopPx).toFixed(3) +
	'px thick, bottom exactly on the hhea descent line');

want('the font stack keeps DejaVu Sans Mono (the metrics above belong to it)',
	typeof fontFamily === 'string' && /DejaVu Sans Mono/i.test(fontFamily), String(fontFamily));
want('a monospace cell still reports a sane height',
	charHeightPx > 0 && cellPx > 0, `char=${charHeightPx} cell=${cellPx}`);

/* THE ASSERTION: the underscore's painted row has to end inside the cell and
 * keep a whole pixel of room, because each xterm row is
 * `height: <cell>px; overflow: hidden`.  Reaching exactly the cell edge is
 * not enough: it leaves the bar on the last row with no margin, and the very
 * next font-metric rounding removes it again. */
want('the underscore is not clipped by the cell (>= 1px of room below it)',
	roomPx >= 1,
	`lineHeight=${lineHeight} -> cell ${cellPx}px, underscore ends at ${inkBottomPx}px, ` +
	`room ${roomPx}px; need lineHeight >= ` +
	`${(nextLineHeightWithRoom(charHeightPx, fontSize) || 'n/a')}`);
want('lineHeight is at least the measured 1.1875 floor at this fontSize',
	lineHeight >= 1.1875 - 1e-9,
	`lineHeight=${lineHeight} (1.0 = cell 16px = the bug)`);

/* Smallest lineHeight that would satisfy the >= 1px rule at this fontSize,
 * used only for the failure message. */
function nextLineHeightWithRoom(charH, size) {
	for (let sixteenths = 16; sixteenths <= 32; sixteenths += 1) {
		const lh = sixteenths / 16;
		const cell = Math.floor(charH * lh);
		const base = Math.floor(Math.round(HHEA_ASCENDER / UPEM * size) + (cell - charH) / 2);
		const bottom = base + Math.ceil(-UNDERSCORE_YMIN / UPEM * size);
		if (cell - bottom >= 1) return lh.toFixed(4).replace(/0+$/, '');
	}
	return null;
}

/* ---- optional: re-read the real font and check the constants ---------- */
const ttf = TTF_CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (ttf) {
	const measured = readDejaVuUnderscore(ttf);
	if (!measured) {
		notes.push('note the .ttf at ' + ttf + ' could not be parsed; constants not re-checked');
	} else {
		want('unitsPerEm/ascender/descender match ' + path.basename(ttf),
			measured.unitsPerEm === UPEM && measured.ascender === HHEA_ASCENDER &&
			measured.descender === HHEA_DESCENDER,
			`upem=${measured.unitsPerEm} asc=${measured.ascender} desc=${measured.descender}`);
		want('the "_" outline still ends on the descent line',
			measured.underscoreYMin === UNDERSCORE_YMIN && measured.underscoreYMax === UNDERSCORE_YMAX,
			`yMin=${measured.underscoreYMin} yMax=${measured.underscoreYMax}`);
	}
} else {
	notes.push('note no DejaVu Sans Mono .ttf on this host; constants were measured on ' +
		'a Linux Chromium and are not re-checked here');
}

/* A tiny sfnt reader: head/hhea/OS2 numbers plus the '_' glyph bbox from the
 * glyf table.  Enough to answer "did the font change under this test?". */
function readDejaVuUnderscore(file) {
	try {
		const d = fs.readFileSync(file);
		const u16 = (o) => d.readUInt16BE(o);
		const s16 = (o) => d.readInt16BE(o);
		const u32 = (o) => d.readUInt32BE(o);
		const tables = {};
		const n = u16(4);
		for (let i = 0; i < n; i += 1) {
			const o = 12 + i * 16;
			tables[d.toString('latin1', o, o + 4)] = { off: u32(o + 8), len: u32(o + 12) };
		}
		if (!tables.head || !tables.hhea || !tables.cmap || !tables.loca || !tables.glyf) return null;
		const head = tables.head.off;
		const unitsPerEm = u16(head + 18);
		const indexToLocFormat = s16(head + 50);
		const hhea = tables.hhea.off;
		const ascender = s16(hhea + 4);
		const descender = s16(hhea + 6);

		/* cmap format 4 (the only subtable DejaVu needs for U+005F) */
		const cm = tables.cmap.off;
		let glyph = 0;
		for (let i = 0; i < u16(cm + 2); i += 1) {
			const rec = cm + 4 + i * 8;
			const pid = u16(rec), eid = u16(rec + 2), off = u32(rec + 4);
			const sub = cm + off;
			if (u16(sub) !== 4 || !((pid === 3 && eid === 1) || pid === 0)) continue;
			const segs = u16(sub + 6) / 2;
			const endO = sub + 14, startO = endO + segs * 2 + 2;
			const deltaO = startO + segs * 2, rangeO = deltaO + segs * 2;
			const cp = 0x5f;
			for (let s = 0; s < segs; s += 1) {
				if (cp > u16(endO + s * 2)) continue;
				const start = u16(startO + s * 2);
				if (cp < start) break;
				const delta = s16(deltaO + s * 2);
				const ro = u16(rangeO + s * 2);
				if (ro === 0) { glyph = (cp + delta) & 0xFFFF; break; }
				const g = u16(rangeO + s * 2 + ro + (cp - start) * 2);
				glyph = g === 0 ? 0 : (g + delta) & 0xFFFF;
				break;
			}
			break;
		}
		if (!glyph) return { unitsPerEm, ascender, descender, underscoreYMin: NaN, underscoreYMax: NaN };
		const loca = tables.loca.off, glyf = tables.glyf.off;
		const a = indexToLocFormat === 0 ? u16(loca + glyph * 2) * 2 : u32(loca + glyph * 4);
		const b = indexToLocFormat === 0 ? u16(loca + glyph * 2 + 2) * 2 : u32(loca + glyph * 4 + 4);
		const g = glyf + a;
		if (a === b) return { unitsPerEm, ascender, descender, underscoreYMin: NaN, underscoreYMax: NaN };
		return { unitsPerEm, ascender, descender, underscoreYMin: s16(g + 4), underscoreYMax: s16(g + 8) };
	} catch {
		return null;
	}
}

console.log('\n[term-lineheight] ' + notes.length + ' checks recorded');
console.log('[term-lineheight] fontStack=' + JSON.stringify(fontFamily));
if (fails.length) {
	console.log('\nFAILED ' + fails.length + ' check(s):');
	for (const f of fails) console.log('  - ' + f);
	console.log('\nUnderscore clipping: the terminal row is `height: <cell>px; ' +
		'overflow: hidden`, so any glyph ink below the cell is deleted. ' +
		'page.js must raise lineHeight (see the comment next to it) - do not ' +
		'"fix" this by shrinking fontSize or by dropping DejaVu Sans Mono.');
	process.exit(1);
}
console.log('\nPASS: the cell leaves the underscore room to be painted');