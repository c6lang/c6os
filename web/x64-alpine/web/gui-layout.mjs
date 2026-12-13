/*
 * gui-layout.mjs — the W3 page-GUI layer shared by worker.js and page.js
 * (docs/wasm-page-gui-wayland.md, milestone W3: one <canvas> per xdg_toplevel).
 *
 * The worker owns c6os, the adapter's Wayland endpoints (W1) and the transport
 * free Wayland server (W2); the page owns the DOM.  They meet in ONE
 * SharedArrayBuffer laid out like web/tty-layout.mjs: control words, an input
 * ring (page -> worker, like the tty IN ring) and one double-buffered pixel
 * ring per window slot (worker -> page).  Rings are power-of-two sized where a
 * mask is used, and every counter crosses threads through Atomics only.
 *
 * Why a ring and not postMessage for input: a Worker running the guest is
 * synchronous inside rt.run(); while an app blocks in recvfrom the Worker's
 * message queue is never drained (that is exactly why hostdir mounts are SAB
 * commands, not postMessage).  The adapter's idle hook (options.idle, and
 * tty.onIdle) is the only frame slot a blocked guest gives us, so the worker
 * drains the input ring there.  Worker -> page messages are free: the page's
 * main thread always drains its queue.
 *
 * Byte layout (one SharedArrayBuffer):
 *
 *   0                        GLOBAL_INTS*4  Int32 header + input-ring counters
 *   GLOBAL_OFF               +INPUT_CAP     encoded gui-input events (Int32 ring)
 *   SLOT0_OFF  .. SLOTn_OFF                 one window slot each:
 *     +0   SLOT_CTRL_INTS*4  Int32 control (head/tail/geometry/lifecycle)
 *     +CTRL  TITLE_BYTES     window title, UTF-8
 *     +TITLE FRAMES*FRAME_BYTES             double-buffered RGBA8888 frames
 *
 * Frame pixels are stored RGBA8888 (what putImageData wants) — the worker
 * converts the client's XRGB8888/ARGB8888 shm window on commit, so the page
 * does one memcpy per blit, not a per-pixel loop.
 */

/* ---- geometry --------------------------------------------------------- */

export const GUI_MAGIC = 0x47554931;	/* 'GUI1' */
export const GUI_VERSION = 3;

/* Global control words (Int32, all Atomics-accessed). */
export const GUI_INDEX = Object.freeze({
	MAGIC: 0,		/* GUI_MAGIC: a view over a wrong SAB refuses */
	VERSION: 1,		/* GUI_VERSION */
	SLOTS: 2,		/* window slot count */
	SLOT_CTRL: 3,		/* Int32s per slot control block */
	FRAMES: 4,		/* frames per slot ring (power of two, >= 2) */
	FRAME_BYTES: 5,		/* bytes per frame (maxWidth*maxHeight*4) */
	TITLE_BYTES: 6,		/* bytes of title per slot */
	MAX_W: 7,		/* maximum window width */
	MAX_H: 8,		/* maximum window height */
	SLOT_BYTES: 9,		/* bytes of one whole slot */
	GLOBAL_INTS: 10,	/* header size in Int32s */
	INPUT_INTS: 11,		/* Int32s per encoded input event */
	INPUT_CAP: 12,		/* events the input ring holds */
	/* page -> worker input ring, same discipline as the tty IN ring */
	IN_HEAD: 13,		/* producer (page) counter, events pushed */
	IN_TAIL: 14,		/* consumer (worker) counter, events taken */
	IN_CLOSED: 15,		/* page gone: worker may stop draining */
	/* server size the worker configured (postResize follows it) */
	SERVER_W: 16,
	SERVER_H: 17,
	/* worker-side honest counters, written by the side that owns the event */
	FRAME_SEQ: 18,		/* commits published (any slot) */
	FRAME_DROPPED: 19,	/* frames the ring overwrote before a blit */
	PUMPS: 20,		/* pump() turns (idle hook calls) */
	BYTES_IN: 21,		/* endpoint bytes fed to the server */
	BYTES_OUT: 22,		/* server bytes queued to the endpoints */
	COMMITS: 23,		/* onCommit calls that read real pixels */
	PIXEL_BYTES: 24,	/* bytes copied guest -> SAB (after conversion) */
	INPUT_EVENTS: 25,	/* input events delivered to the server */
	ENDPOINTS: 26,		/* endpoints currently attached */
	WINDOWS: 27,		/* windows currently in the table */
	GENERATION: 28,		/* bumped on attach/detach; page diagnostics */
	RESERVED: 29,
});

/* Per-slot control words.  HEAD/TAIL are the frame ring counters: HEAD is
 * published by the worker (producer), TAIL by the page (consumer); both
 * monotonic, so (HEAD - TAIL) is the frames waiting and the frame to blit is
 * always the newest published one, never an intermediate. */
export const SLOT_INDEX = Object.freeze({
	HEAD: 0,		/* frames published (producer counter) */
	TAIL: 1,		/* frames taken (consumer counter) */
	WIDTH: 2,		/* published frame width */
	HEIGHT: 3,		/* published frame height */
	STRIDE: 4,		/* destination row stride in bytes (= width*4) */
	FORMAT: 5,		/* 1 = RGBA8888 (the only published format) */
	CLOSED: 6,		/* window gone; slot may be reused */
	FOCUS: 7,		/* 1 while this window has keyboard focus */
	DROPPED: 8,		/* frames overwritten before the page took them */
	WRITES: 9,		/* frames written into this slot (ever) */
	CLIENT_ID: 10,		/* owning Wayland client id */
	SURFACE_ID: 11,		/* owning wl_surface id (the server's key) */
	TOPLEVEL_ID: 12,	/* owning xdg_toplevel id */
	SLOT_ID: 13,		/* this slot's index (page-side sanity) */
	TITLE_LEN: 14,		/* title bytes in use */
	FLAGS: 15,		/* reserved */
});

/* Per-slot control ints (SLOT_INDEX covers 0..15). */
export const SLOT_CTRL_INTS = 16;
/* Encoded input event: one Int32 per word. */
export const INPUT_INTS = 6;

/* gui-input kinds: the DOM event the page encoded.  Coordinates are window
 * local pixels (the client's own surface space); button/key are evdev codes
 * (BTN_LEFT = 272) and state 1 = pressed; w/h resize the server. */
export const GUI_INPUT = Object.freeze({
	MOTION: 1,	/* win, x, y */
	DOWN: 2,	/* win, button, x, y */
	UP: 3,		/* win, button, x, y */
	KEY: 4,		/* win, key, state */
	FOCUS: 5,	/* win */
	CLOSE: 6,	/* win */
	RESIZE: 7,	/* win, w, h */
});

const clampInt = (v, lo, hi) => {
	const n = Math.round(Number(v) || 0);
	return Math.min(hi, Math.max(lo, n));
};

/* The computed layout.  Everything downstream (views, offsets, the header the
 * worker validates) reads these numbers; the page may size the buffer to its
 * budget (fewer/smaller slots) and the worker learns the numbers from the
 * header, never from a second copy of them. */
export function guiGeometry(opts = {}) {
	const maxWidth = clampInt(opts.maxWidth || 1280, 64, 8192);
	const maxHeight = clampInt(opts.maxHeight || 800, 64, 8192);
	const slots = clampInt(opts.slots || 4, 1, 32);
	/* Frames per ring: a power of two >= 2 (HEAD & mask addresses them). */
	let frames = clampInt(opts.frames || 2, 2, 8);
	if ((frames & (frames - 1)) !== 0) {
		let p = 2;
		while (p < frames && p < 8) p <<= 1;
		frames = p;
	}
	/* Padded to Int32 so every frame area below stays 4-byte aligned
	 * (putImageData and Uint32Array views both need that). */
	const titleBytes = (clampInt(opts.titleBytes || 128, 32, 4096) + 3) & ~3;
	const inputSlots = clampInt(opts.inputSlots || 128, 8, 4096);
	const frameBytes = maxWidth * maxHeight * 4;
	const slotBytes = SLOT_CTRL_INTS * 4 + titleBytes + frames * frameBytes;
	const globalInts = 32;
	const inputCap = inputSlots * INPUT_INTS;
	const inputBytes = inputCap * 4;
	const globalBytes = globalInts * 4;
	const sabBytes = globalBytes + inputBytes + slots * slotBytes;
	return Object.freeze({
		maxWidth, maxHeight, slots, frames, titleBytes, inputSlots,
		frameBytes, slotBytes, globalInts, globalBytes,
		inputCap, inputBytes, inputInts: INPUT_INTS,
		inputOff: globalBytes,
		slotsOff: globalBytes + inputBytes,
		sabBytes,
		frameMask: frames - 1,
		index: GUI_INDEX,
		slotIndex: SLOT_INDEX,
	});
}

/* ---- the shared buffer and its views --------------------------------- */

/* Allocate the page/worker GUI transport and stamp the header the other side
 * validates.  Like createTtySab it needs a cross-origin-isolated page; a
 * fallback to a plain ArrayBuffer is allowed on purpose (node suites, and a
 * non-isolated page that then degrades to postMessage pixels), because unlike
 * the tty rings the GUI never blocks a thread on it. */
export function createGuiSab(geom = guiGeometry(), kind = SharedArrayBuffer) {
	const store = kind || SharedArrayBuffer;
	if (typeof store !== 'function') {
		throw new Error('SharedArrayBuffer is unavailable: the page must be ' +
			'cross-origin isolated (serve COOP: same-origin + COEP: require-corp)');
	}
	const sab = new store(geom.sabBytes);
	const view = new Int32Array(sab, 0, geom.globalInts);
	writeHeader(view, geom);
	return sab;
}

/* Publish the layout into the control words.  Called by whoever allocates the
 * buffer, before handing it over. */
export function writeHeader(ctrl, geom) {
	const G = GUI_INDEX;
	Atomics.store(ctrl, G.MAGIC, 0);
	Atomics.store(ctrl, G.VERSION, geom.version || GUI_VERSION);
	Atomics.store(ctrl, G.SLOTS, geom.slots);
	Atomics.store(ctrl, G.SLOT_CTRL, SLOT_CTRL_INTS);
	Atomics.store(ctrl, G.FRAMES, geom.frames);
	Atomics.store(ctrl, G.FRAME_BYTES, geom.frameBytes);
	Atomics.store(ctrl, G.TITLE_BYTES, geom.titleBytes);
	Atomics.store(ctrl, G.MAX_W, geom.maxWidth);
	Atomics.store(ctrl, G.MAX_H, geom.maxHeight);
	Atomics.store(ctrl, G.SLOT_BYTES, geom.slotBytes);
	Atomics.store(ctrl, G.GLOBAL_INTS, geom.globalInts);
	Atomics.store(ctrl, G.INPUT_INTS, geom.inputInts);
	Atomics.store(ctrl, G.INPUT_CAP, geom.inputCap);
	Atomics.store(ctrl, G.SERVER_W, geom.width || 0);
	Atomics.store(ctrl, G.SERVER_H, geom.height || 0);
	Atomics.store(ctrl, G.MAGIC, GUI_MAGIC);
}

/* Read the layout back out of an allocated buffer.  A buffer whose header
 * disagrees with `geom` (or is too small) is refused instead of silently
 * blitting someone else's bytes. */
export function readHeader(ctrl, geom) {
	const G = GUI_INDEX;
	if (Atomics.load(ctrl, G.MAGIC) !== GUI_MAGIC) return null;
	const out = {
		version: Atomics.load(ctrl, G.VERSION),
		slots: Atomics.load(ctrl, G.SLOTS),
		slotCtrlInts: Atomics.load(ctrl, G.SLOT_CTRL),
		frames: Atomics.load(ctrl, G.FRAMES),
		frameBytes: Atomics.load(ctrl, G.FRAME_BYTES),
		titleBytes: Atomics.load(ctrl, G.TITLE_BYTES),
		maxWidth: Atomics.load(ctrl, G.MAX_W),
		maxHeight: Atomics.load(ctrl, G.MAX_H),
		slotBytes: Atomics.load(ctrl, G.SLOT_BYTES),
		globalInts: Atomics.load(ctrl, G.GLOBAL_INTS),
		inputInts: Atomics.load(ctrl, G.INPUT_INTS),
		inputCap: Atomics.load(ctrl, G.INPUT_CAP),
	};
	if (geom && (out.slots !== geom.slots || out.frames !== geom.frames ||
		out.frameBytes !== geom.frameBytes || out.slotBytes !== geom.slotBytes ||
		out.globalInts !== geom.globalInts || out.inputCap !== geom.inputCap)) {
		return null;
	}
	if (!(out.frames >= 2) || (out.frames & (out.frames - 1)) !== 0) return null;
	return Object.freeze(out);
}

/* Rebuild the geometry from an allocated buffer's own header: the Worker gets
 * the SAB the page allocated and must not assume the page's numbers, so the
 * header IS the contract.  Returns null for a buffer that does not describe a
 * GUI layout. */
export function guiGeometryFromSab(sab) {
	if (!sab || !(sab instanceof ArrayBuffer ||
		(typeof SharedArrayBuffer === 'function' && sab instanceof SharedArrayBuffer))) {
		return null;
	}
	if (sab.byteLength < GUI_INDEX.RESERVED * 4 + 4) return null;
	const head = new Int32Array(sab, 0, GUI_INDEX.RESERVED + 1);
	if (Atomics.load(head, GUI_INDEX.MAGIC) !== GUI_MAGIC) return null;
	const g = GUI_INDEX;
	const slots = Atomics.load(head, g.SLOTS);
	const frames = Atomics.load(head, g.FRAMES);
	const frameBytes = Atomics.load(head, g.FRAME_BYTES);
	const titleBytes = Atomics.load(head, g.TITLE_BYTES);
	const globalInts = Atomics.load(head, g.GLOBAL_INTS);
	const inputCap = Atomics.load(head, g.INPUT_CAP);
	const maxWidth = Atomics.load(head, g.MAX_W);
	const maxHeight = Atomics.load(head, g.MAX_H);
	const slotBytes = Atomics.load(head, g.SLOT_BYTES);
	if (!(slots >= 1) || !(frames >= 2) || (frames & (frames - 1)) !== 0) return null;
	if (!(frameBytes >= 64) || !(titleBytes >= 4) || !(globalInts >= 32)) return null;
	if (!(inputCap >= 6) || inputCap % INPUT_INTS !== 0) return null;
	const inputOff = globalInts * 4;
	const slotsOff = inputOff + inputCap * 4;
	if (slotsOff + slots * slotBytes !== sab.byteLength) return null;
	return Object.freeze({
		maxWidth, maxHeight, slots, frames, titleBytes,
		inputSlots: inputCap / INPUT_INTS,
		frameBytes, slotBytes, globalInts, globalBytes: globalInts * 4,
		inputCap, inputBytes: inputCap * 4, inputInts: INPUT_INTS,
		inputOff, slotsOff, sabBytes: sab.byteLength,
		frameMask: frames - 1,
		version: Atomics.load(head, g.VERSION),
		index: GUI_INDEX, slotIndex: SLOT_INDEX,
	});
}

/* Typed-array views over an allocated GUI transport. */
export function attachGuiViews(sab, geom) {
	if (!sab || !(sab instanceof ArrayBuffer ||
		(typeof SharedArrayBuffer === 'function' && sab instanceof SharedArrayBuffer))) {
		throw new Error('attachGuiViews needs an (Shared)ArrayBuffer');
	}
	/* No geometry given: read the layout out of the buffer's own header, which
	 * is what the allocating side wrote. */
	if (!geom) {
		geom = guiGeometryFromSab(sab);
		if (!geom) throw new Error('attachGuiViews: no GUI header in this buffer');
	}
	if (sab.byteLength !== geom.sabBytes) {
		throw new Error('GUI SAB size ' + sab.byteLength + ' != expected ' + geom.sabBytes);
	}
	const ctrl = new Int32Array(sab, 0, geom.globalInts);
	const head = readHeader(ctrl, geom);
	if (!head) {
		throw new Error('GUI SAB header does not describe this layout ' +
			'(magic ' + ctrl[GUI_INDEX.MAGIC].toString(16) + ')');
	}
	const input = new Int32Array(sab, geom.inputOff, geom.inputCap);
	const slots = [];
	for (let i = 0; i < geom.slots; i += 1) {
		const at = geom.slotsOff + i * geom.slotBytes;
		const sc = new Int32Array(sab, at, SLOT_CTRL_INTS);
		const title = new Uint8Array(sab, at + SLOT_CTRL_INTS * 4, geom.titleBytes);
		const frames = new Uint8Array(sab, at + SLOT_CTRL_INTS * 4 + geom.titleBytes,
			geom.frames * geom.frameBytes);
		slots.push(prepareSlot({
			slot: i, ctrl: sc, title, frames,
			frame(i2) {
				const at2 = (i2 & geom.frameMask) * geom.frameBytes;
				return frames.subarray(at2, at2 + geom.frameBytes);
			},
		}, geom));
	}
	return { geom, sab, ctrl, input, slots, index: GUI_INDEX, slotIndex: SLOT_INDEX };
}

/* One slot's views, or null for a slot the buffer does not have. */
export function slotViews(views, slot) {
	if (!views || !Number.isInteger(slot) || slot < 0 || slot >= views.geom.slots) {
		return null;
	}
	return views.slots[slot];
}

/* ---- frames: the worker publishes, the page blits ---------------------
 * Format codes as the wl_shm protocol numbers them (the server hands the
 * onCommit callback `format`). */
export const WL_FORMAT_ARGB8888 = 0;
export const WL_FORMAT_XRGB8888 = 1;
export const GUI_FRAME_RGBA = 1;	/* the only format a frame is published in */

/* Convert `count` XRGB/ARGB8888 pixels (little-endian u32 in guest memory:
 * byte order B,G,R,X) into RGBA8888.  `alpha` picks whether the source's
 * alpha byte is honoured (ARGB8888) or forced opaque (XRGB8888). */
export function convertPixels(dst, dstOff, src, srcOff, count, alphaByte) {
	const a = alphaByte ? 1 : 0;
	for (let i = 0; i < count; i += 1) {
		const at = srcOff + i * 4;
		dst[dstOff + i * 4] = src[at + 2];	/* R */
		dst[dstOff + i * 4 + 1] = src[at + 1];	/* G */
		dst[dstOff + i * 4 + 2] = src[at];	/* B */
		dst[dstOff + i * 4 + 3] = a ? src[at + 3] : 255;
	}
}

/* Publish one frame into a slot's ring.  `src` is the client's live shm
 * window (stride bytes per row, `format` as wl_shm numbers it); the frame
 * area stores packed RGBA rows (width*4).  Returns the published sequence
 * number, or 0 when the frame could not be stored (no slot, or the buffer is
 * bigger than this layout's frame area).  The sequence is what HEAD counts:
 * the page blits the newest published frame and catches up by re-reading. */
export function publishFrame(sv, { width, height, stride, format }, src) {
	if (!sv) return 0;
	const S = SLOT_INDEX;
	if (!(width > 0) || !(height > 0)) return 0;
	const geom = sv._geom;		/* stamped by prepareSlot */
	if (!geom) return 0;
	const rowBytes = width * 4;
	const need = rowBytes * height;
	if (need > geom.frameBytes) return 0;
	const alpha = format === WL_FORMAT_ARGB8888;
	/* If the consumer fell behind by more than the ring holds, the oldest
	 * unread frame would be the one this write lands on: force its tail
	 * forward (and say so) instead of corrupting a frame under the reader. */
	const head = Atomics.load(sv.ctrl, S.HEAD);
	const tail = Atomics.load(sv.ctrl, S.TAIL);
	if (head - tail >= geom.frames) {
		Atomics.store(sv.ctrl, S.TAIL, head - geom.frames + 1);
		Atomics.add(sv.ctrl, S.DROPPED, 1);
	}
	const index = head & geom.frameMask;
	const at = index * geom.frameBytes;
	const dst = sv.frames;
	if (stride === rowBytes && width === geom.maxWidth) {
		/* The common case: the client's buffer is this slot's full size, so
		 * the conversion walks one contiguous run of width*height pixels. */
		convertPixels(dst, at, src, 0, width * height, alpha);
	} else {
		for (let y = 0; y < height; y += 1) {
			convertPixels(dst, at + y * rowBytes, src, y * stride, width, alpha);
		}
	}
	Atomics.store(sv.ctrl, S.WIDTH, width);
	Atomics.store(sv.ctrl, S.HEIGHT, height);
	Atomics.store(sv.ctrl, S.STRIDE, rowBytes);
	Atomics.store(sv.ctrl, S.FORMAT, GUI_FRAME_RGBA);
	Atomics.add(sv.ctrl, S.WRITES, 1);
	Atomics.store(sv.ctrl, S.HEAD, head + 1);
	return head + 1;
}

/* Stamp the geometry a publishFrame needs onto one slot view (done by
 * attachGuiViews; exported for tests that build slots by hand). */
export function prepareSlot(sv, geom) {
	sv._geom = geom;
	return sv;
}

/* Take the newest published frame of a slot.  Returns
 * { seq, dropped, width, height, stride, pixels } or null when the page is
 * up to date.  `pixels` is a view into the SAB — copy it out (putImageData
 * does) before the next publish overwrites this ring entry. */
export function takeFrame(sv) {
	if (!sv) return null;
	const S = SLOT_INDEX;
	const head = Atomics.load(sv.ctrl, S.HEAD);
	const tail = Atomics.load(sv.ctrl, S.TAIL);
	if (head <= tail) return null;
	const geom = sv._geom;
	if (!geom) return null;
	const index = (head - 1) & geom.frameMask;
	const dropped = head - tail - 1;
	const out = {
		seq: head,
		dropped,
		width: Atomics.load(sv.ctrl, S.WIDTH),
		height: Atomics.load(sv.ctrl, S.HEIGHT),
		stride: Atomics.load(sv.ctrl, S.STRIDE),
		format: Atomics.load(sv.ctrl, S.FORMAT),
		pixels: sv.frames.subarray(index * geom.frameBytes,
			index * geom.frameBytes + geom.frameBytes),
	};
	Atomics.store(sv.ctrl, S.TAIL, head);
	return out;
}

/* The page's whole blit decision, without DOM: which slot has a frame the
 * page has not taken yet.  Returns the slot index or -1. */
export function dirtySlot(views) {
	if (!views) return -1;
	for (let i = 0; i < views.geom.slots; i += 1) {
		const sv = views.slots[i];
		if (Atomics.load(sv.ctrl, SLOT_INDEX.HEAD) > Atomics.load(sv.ctrl, SLOT_INDEX.TAIL)) {
			return i;
		}
	}
	return -1;
}

/* Write a window title into a slot's title area. */
export function setTitle(sv, text) {
	if (!sv) return 0;
	const bytes = new TextEncoder().encode(String(text || ''));
	const n = Math.min(bytes.length, sv.title.length);
	sv.title.set(bytes.subarray(0, n), 0);
	Atomics.store(sv.ctrl, SLOT_INDEX.TITLE_LEN, n);
	return n;
}

export function getTitle(sv) {
	if (!sv) return '';
	const n = Atomics.load(sv.ctrl, SLOT_INDEX.TITLE_LEN);
	if (!(n > 0) || n > sv.title.length) return '';
	return new TextDecoder('utf8').decode(sv.title.subarray(0, n));
}

/* ---- the input ring: page -> worker -----------------------------------
 * Same discipline as the tty IN ring: the producer (page) bumps IN_HEAD, the
 * consumer (worker) IN_TAIL, both monotonic event counts, the ring size a
 * power of two so `& mask` addresses it.  An event is INPUT_INTS Int32s:
 * [kind, win, a, b, c, d] (see GUI_INPUT for what each kind means).  The page
 * posts a `gui-input` message only to wake the worker; the bytes themselves
 * always come out of the ring, so an event is never lost or doubled. */
export function encodeInput(views, ev) {
	const G = GUI_INDEX;
	const cap = views.geom.inputSlots;
	const head = Atomics.load(views.ctrl, G.IN_HEAD);
	const tail = Atomics.load(views.ctrl, G.IN_TAIL);
	if (head - tail >= cap) return null;	/* ring full: the page must retry */
	const at = (head % cap) * views.geom.inputInts;
	const out = views.input;
	out[at] = ev.kind | 0;
	out[at + 1] = ev.win | 0;
	out[at + 2] = Math.round(ev.a || 0);
	out[at + 3] = Math.round(ev.b || 0);
	out[at + 4] = Math.round(ev.c || 0);
	out[at + 5] = Math.round(ev.d || 0);
	Atomics.store(views.ctrl, G.IN_HEAD, head + 1);
	return head + 1;
}

/* One queued event, or null. */
export function takeInput(views) {
	const G = GUI_INDEX;
	const cap = views.geom.inputSlots;
	const head = Atomics.load(views.ctrl, G.IN_HEAD);
	const tail = Atomics.load(views.ctrl, G.IN_TAIL);
	if (tail >= head) return null;
	const at = (tail % cap) * views.geom.inputInts;
	const src = views.input;
	const ev = {
		kind: src[at],
		win: src[at + 1],
		a: src[at + 2],
		b: src[at + 3],
		c: src[at + 4],
		d: src[at + 5],
	};
	Atomics.store(views.ctrl, G.IN_TAIL, tail + 1);
	return ev;
}

export function pendingInput(views) {
	const G = GUI_INDEX;
	return Atomics.load(views.ctrl, G.IN_HEAD) - Atomics.load(views.ctrl, G.IN_TAIL);
}

/* ---- the window table: toplevel <-> slot <-> canvas ------------------
 * Pure bookkeeping, so node can drive it without a DOM.  A window owns exactly
 * one SAB slot (one canvas on the page) and is keyed by the server's own
 * (clientId, surfaceId) pair, which is what an onCommit callback names. */
export const GUI_CASCADE_STEP = 32;
export const GUI_CASCADE_MARGIN = 24;

export function cascadeRect(index, w, h, screenW, screenH) {
	const step = GUI_CASCADE_STEP;
	const spanX = Math.max(1, (screenW || w) - Math.min(w, screenW || w));
	const spanY = Math.max(1, (screenH || h) - Math.min(h, screenH || h));
	return {
		x: GUI_CASCADE_MARGIN + (index * step) % spanX,
		y: GUI_CASCADE_MARGIN + (index * step) % spanY,
		w, h,
	};
}

export function createWindowTable(opts = {}) {
	const geom = opts.geom || guiGeometry(opts);
	const screen = {
		w: opts.screenWidth || geom.maxWidth,
		h: opts.screenHeight || geom.maxHeight,
	};
	const byWin = new Map();
	const bySurface = new Map();
	const bySlot = new Map();
	let focused = 0;
	let nextWin = 1;
	let cascade = 0;
	const usedSlots = new Set();

	function freeSlot() {
		for (let i = 0; i < geom.slots; i += 1) {
			if (!usedSlots.has(i)) return i;
		}
		return -1;
	}

	function add(info) {
		const clientId = info.clientId | 0;
		const surfaceId = info.surfaceId | 0;
		const key = clientId + ':' + surfaceId;
		const had = bySurface.get(key);
		if (had) return had;
		const slot = freeSlot();
		if (slot < 0) return null;
		const w = Math.max(1, Math.round(info.width || screen.w));
		const h = Math.max(1, Math.round(info.height || screen.h));
		const at = cascadeRect(cascade, Math.min(w, screen.w), Math.min(h, screen.h),
			screen.w, screen.h);
		cascade += 1;
		const win = {
			win: nextWin++,
			slot,
			clientId,
			surfaceId,
			toplevelId: info.toplevelId | 0,
			key,
			title: String(info.title || ''),
			appId: String(info.appId || ''),
			x: at.x,
			y: at.y,
			w, h,
			focused: false,
			mapped: false,
			created: cascade,
		};
		usedSlots.add(slot);
		byWin.set(win.win, win);
		bySurface.set(key, win);
		bySlot.set(slot, win);
		if (opts.onAdd) opts.onAdd(win);
		return win;
	}

	function get(win) { return byWin.get(win | 0) || null; }
	function bySurfaceKey(clientId, surfaceId) {
		return bySurface.get((clientId | 0) + ':' + (surfaceId | 0)) || null;
	}
	function ofSlot(slot) { return bySlot.get(slot | 0) || null; }

	function remove(win) {
		const w = typeof win === 'object' && win ? win : get(win);
		if (!w) return null;
		byWin.delete(w.win);
		bySurface.delete(w.key);
		bySlot.delete(w.slot);
		usedSlots.delete(w.slot);
		if (focused === w.win) focused = 0;
		if (opts.onRemove) opts.onRemove(w);
		return w;
	}

	function focus(win) {
		const w = typeof win === 'object' && win ? win : get(win);
		if (!w) return null;
		const prev = focused;
		if (prev === w.win) return { win: w, prev: 0 };
		focused = w.win;
		for (const other of byWin.values()) other.focused = other.win === w.win;
		return { win: w, prev };
	}
	function focusOf() { return get(focused); }

	return {
		geom, screen, add, get, ofSlot, bySurfaceKey, remove, focus,
		focusOf,
		list: () => [...byWin.values()],
		count: () => byWin.size,
		setScreen(w, h) {
			screen.w = Math.round(w) || screen.w;
			screen.h = Math.round(h) || screen.h;
		},
		/* Move/resize without touching the slot: the page owns the position,
		 * the table only mirrors it so input routing can subtract it. */
		place(win, x, y) {
			const w = get(win) || win;
			if (!w) return null;
			w.x = Math.round(x);
			w.y = Math.round(y);
			return w;
		},
		size(win, width, height) {
			const w = get(win) || win;
			if (!w) return null;
			w.w = Math.max(1, Math.round(width) || w.w);
			w.h = Math.max(1, Math.round(height) || w.h);
			return w;
		},
		title(win, text) {
			const w = get(win) || win;
			if (!w) return null;
			w.title = String(text || '');
			return w;
		},
	};
}

/* ---- fd tokens: opaque integers the server can hold -------------------
 * The server consumes one token per create_pool and hands it back on commit
 * (`bufferToken`); this table is the token -> (pid, fd, va, len, off) mapping,
 * resolved through the endpoint's shmWindow (the adapter's proc.shmMaps) at
 * takeFd time, because the wire record itself carries only the memfd identity
 * ({pid, fd, name, size}). */
export function createFdTokenTable(opts = {}) {
	const map = new Map();
	let next = 1;
	return {
		add(rec, ep) {
			const token = next++;
			const e = {
				token,
				pid: rec.pid | 0,
				fd: rec.fd | 0,
				name: String(rec.name || ''),
				size: Number(rec.size) || 0,
				va: Number(rec.va) || 0,
				len: Number(rec.len) || 0,
				off: Number(rec.off) || 0,
				ep: ep || rec.ep || null,
			};
			/* The record the adapter queues has no va/len: look the mapping up
			 * while the client is still alive, so a commit can read pixels at
			 * va + off + bufferOffset without touching the adapter again. */
			if (!e.va && e.ep && typeof e.ep.shmWindow === 'function') {
				const w = e.ep.shmWindow(e.pid, e.fd);
				if (w) {
					e.va = Number(w.va) || 0;
					e.len = Number(w.len) || 0;
					e.off = Number(w.off) || 0;
				}
			}
			map.set(token, e);
			return token;
		},
		get: (token) => map.get(Number(token) | 0) || null,
		forget: (token) => map.delete(Number(token) | 0),
		size: () => map.size,
	};
}

/* ---- the layer: endpoints + server + slots, in one object -------------
 * worker.js builds it with the real endpoint list and the real server; the
 * node suite builds it with a fake endpoint and the same server core.  The
 * page sees only `post()` messages and the SAB. */
export function createGuiLayer(opts = {}) {
	const views = opts.views;
	if (!views || !views.slots) {
		throw new Error('createGuiLayer needs views from attachGuiViews');
	}
	const geom = views.geom;
	const G = GUI_INDEX;
	const S = SLOT_INDEX;
	const post = typeof opts.post === 'function' ? opts.post : () => {};
	const log = typeof opts.log === 'function' ? opts.log : () => {};
	/* `timeline` lines say who was attached, mapped, resized, unmapped or retired.
	 * They are a diagnostic for a test that needs the ordering, not page chatter:
	 * syncWindows runs on every pump, so an unmapped-forever client or a window
	 * whose size alternates would print one line per frame and push the Worker log
	 * ring full of duplicates.  Off unless createGuiLayer({ trace: true }). */
	const trace = opts.trace === true;
	const tlog = trace ? log : () => {};
	const chunkMax = Math.max(1024, opts.chunkBytes || 65536);
	let server = opts.server || null;	/* bindServer() when the Worker has one */
	const discover = typeof opts.discover === 'function' ? opts.discover : () => [];
	const table = opts.table || createWindowTable({
		geom,
		screenWidth: opts.width || geom.maxWidth,
		screenHeight: opts.height || geom.maxHeight,
	});
	const tokens = createFdTokenTable();
	const links = new Map();			/* endpoint -> link */
	/* Endpoints that already cost their one frame.  Weak on purpose: an
	 * endpoint is the adapter's object, and this layer must not keep a dead
	 * client's pair alive just to remember that it is dead. */
	const retired = new WeakSet();
	const stats = {
		bytesIn: 0, bytesOut: 0, frames: 0, inputs: 0, commits: 0,
		pixelBytes: 0, noToken: 0, shortRead: 0, noSlot: 0,
		attaches: 0, detaches: 0,
	};

	function bindServer(srv) {
		if (!srv || typeof srv.attachClient !== 'function') {
			throw new Error('bindServer needs a createWaylandServer() result');
		}
		return (server = srv);
	}

	function setScreen(w, h) {
		table.setScreen(w, h);
		Atomics.store(views.ctrl, G.SERVER_W, Math.round(w) || 0);
		Atomics.store(views.ctrl, G.SERVER_H, Math.round(h) || 0);
	}

	/* ---- endpoints ----------------------------------------------------- */
	/* An endpoint is dead once the guest's half of the pair is gone
	 * (`peerOpen()` false: every descriptor on end 0 is closed) or the server
	 * half was closed (`closed`).  Both are terminal — refs[0] cannot rise from
	 * 0 again, nothing re-opens a closed endpoint — so "dead" is a decision the
	 * pump may make once and keep. */
	const isDead = (ep) => !!ep.closed ||
		(typeof ep.peerOpen === 'function' && !ep.peerOpen());

	function attachEndpoint(ep) {
		if (!ep || links.has(ep) || retired.has(ep)) return null;
		if (!server) throw new Error('bindServer before attachEndpoint');
		const client = server.attachClient();
		const link = { ep, client, pending: [] };
		links.set(ep, link);
		stats.attaches += 1;
		Atomics.store(views.ctrl, G.ENDPOINTS, links.size);
		Atomics.add(views.ctrl, G.GENERATION, 1);
		tlog(`gui: timeline attach client=${client.id} ep=${ep.path}`
			+ ` pid=${ep.proc && ep.proc.pid !== undefined ? ep.proc.pid : '?'}`
			+ ` refs=${typeof ep.peerOpen === 'function' ? ep.peerOpen() : '?'}`);
		return link;
	}

	/* Retire an endpoint for good: free its windows/slot, drop its server
	 * client, and hang up the adapter's half.  Exactly one call per endpoint
	 * does anything — a peer-gone endpoint STAYS in the adapter's
	 * `rt.waylandEndpoints` until the endpoint's own reference on the pair is
	 * released (adapter.mjs _pairDestroy() is the only thing that calls
	 * _forgetWaylandEndpoint(), and it runs only when BOTH refs reach 0), so
	 * `discover()` hands the corpse back on every frame.  Re-attaching it there
	 * cost one server client, one log line, one unmap pass and two generation
	 * bumps per pump, forever.  `retired` makes every later pump free; the
	 * `ep.close()` below is what lets the endpoint leave the adapter's list and
	 * the pair be freed instead of being skipped forever. */
	function detachEndpoint(ep, why) {
		if (!ep || retired.has(ep)) return false;
		retired.add(ep);
		const link = links.get(ep);
		if (link) {
			links.delete(ep);
			link.client.close();
			for (const w of [...table.list()]) {
				if (w.clientId === link.client.id) {
					freeWindow(w, 'endpoint ' + (why || 'gone'));
				}
			}
			Atomics.store(views.ctrl, G.ENDPOINTS, links.size);
			Atomics.add(views.ctrl, G.GENERATION, 1);
			stats.detaches += 1;
		}
		/* The timeline line is evidence about the decision, so it is written
		 * before the release below flips `ep.closed`.  A never-attached corpse
		 * still gets one (main's "never attached" branch): the pump found it and
		 * retired it without ever opening a client. */
		tlog(link
			? `gui: timeline detach client=${link.client.id} ep=${ep.path}`
				+ ` pid=${ep.proc && ep.proc.pid !== undefined ? ep.proc.pid : '?'}`
				+ ` why=${why || 'gone'} closed=${!!ep.closed}`
				+ ` peerOpen=${typeof ep.peerOpen === 'function' ? ep.peerOpen() : '?'}`
				+ ` links=${links.size}`
			: `gui: timeline never-attached ep=${ep.path} why=${why || 'gone'}`
				+ ` closed=${!!ep.closed} links=${links.size}`);
		/* Release end 1.  For a peer that hung up this changes nothing it could
		 * observe (it is gone); it is the only way the pair, its endpoint
		 * record and the host fd numbers ever come back.  An endpoint the
		 * adapter already closed has released it — never release twice. */
		if (!ep.closed && typeof ep.close === 'function') {
			try {
				ep.close();
			} catch (err) {
				log(`gui: endpoint ${ep.path} close failed: ${(err && err.message) || err}`);
			}
		}
		return !!link;
	}

		/* ---- windows ------------------------------------------------------- */
	function postWindow(op, w, extra) {
		const msg = {
			type: 'gui-window', op,
			win: w.win, slot: w.slot,
			clientId: w.clientId, surfaceId: w.surfaceId, toplevelId: w.toplevelId,
			title: w.title, appId: w.appId,
			x: w.x, y: w.y, width: w.w, height: w.h,
			mapped: !!w.mapped, focused: !!w.focused,
		};
		if (extra) Object.assign(msg, extra);
		post(msg);
		return msg;
	}

	/* Claim a SAB slot for a toplevel and tell the page.  Idempotent: an
	 * already-known (clientId, surfaceId) pair returns its window. */
	function ensureWindow(src) {
		const had = table.bySurfaceKey(src.clientId, src.surfaceId);
		if (had) return had;
		const w = table.add({
			clientId: src.clientId, surfaceId: src.surfaceId,
			toplevelId: src.toplevelId, title: src.title, appId: src.appId,
			width: src.width, height: src.height,
		});
		if (!w) {
			/* No free slot: the table is full.  Say so once per commit rather
			 * than pretending the window exists — the page has no canvas for it
			 * and pixels would overwrite someone else's ring. */
			stats.noSlot += 1;
			log('gui: no free slot for client ' + src.clientId +
				' surface ' + src.surfaceId);
			return null;
		}
		const sv = views.slots[w.slot];
		if (sv) {
			Atomics.store(sv.ctrl, S.CLOSED, 0);
			Atomics.store(sv.ctrl, S.CLIENT_ID, w.clientId);
			Atomics.store(sv.ctrl, S.SURFACE_ID, w.surfaceId);
			Atomics.store(sv.ctrl, S.TOPLEVEL_ID, w.toplevelId);
			Atomics.store(sv.ctrl, S.SLOT_ID, w.slot);
			Atomics.store(sv.ctrl, S.HEAD, 0);
			Atomics.store(sv.ctrl, S.TAIL, 0);
			Atomics.store(sv.ctrl, S.DROPPED, 0);
			Atomics.store(sv.ctrl, S.WRITES, 0);
			setTitle(sv, w.title);
		}
		tlog(`gui: timeline map win=${w.win} slot=${w.slot}`
			+ ` client=${w.clientId} surface=${w.surfaceId}`
			+ ` ${w.w}x${w.h} title=${JSON.stringify(w.title || '')}`);
		/* The page must know the window before it hears about its focus, so
		 * `map` always precedes `focus` for a given win id. */
		postWindow('map', w);
		if (!table.focusOf()) setFocus(w);
		return w;
	}

	function freeWindow(w, why) {
		const sv = views.slots[w.slot];
		tlog(`gui: timeline unmap win=${w.win} slot=${w.slot}`
			+ ` client=${w.clientId} surface=${w.surfaceId} ${w.w}x${w.h}`
			+ ` why=${why || 'destroyed'}`);
		if (sv) Atomics.store(sv.ctrl, S.CLOSED, 1);
		table.remove(w);
		postWindow('unmap', w, { reason: why || 'destroyed' });
	}

	function setFocus(w) {
		const moved = table.focus(w);
		if (!moved) return false;
		for (const other of table.list()) {
			const sv = views.slots[other.slot];
			if (sv) Atomics.store(sv.ctrl, S.FOCUS, other === w ? 1 : 0);
		}
		postWindow('focus', w, { prev: moved.prev || 0 });
		return true;
	}

	/* xdg_toplevel.close, through the server's own window record: the client
	 * gets the event and decides to destroy its surface (which is what later
	 * frees the slot in syncWindows). */
	function closeWindow(w) {
		const rec = typeof w === 'object' && w ? w : table.get(w);
		if (!rec || !server || typeof server.windows !== 'function') return false;
		const live = server.windows().find((x) => x.clientId === rec.clientId &&
			(x.toplevelId === rec.toplevelId || x.surfaceId === rec.surfaceId));
		if (!live || typeof live.close !== 'function' || !live.close()) return false;
		rec.closeRequested = true;
		postWindow('close', rec);
		flushAll();
		return true;
	}

	/* ---- pixels -------------------------------------------------------- */
	/* The commit is the only pixel sampling point (W2): read the client's shm
	 * window out of its own linear memory and copy it, converted, into the
	 * slot's ring.  A read this page cannot describe (a token from a dead
	 * client, a window the client unmapped) costs a counter, never a crash. */
	function onCommit(info) {
		stats.commits += 1;
		Atomics.add(views.ctrl, G.COMMITS, 1);
		if (!info || !(info.bufferToken > 0)) return false;
		const w = ensureWindow({
			clientId: info.clientId | 0, surfaceId: info.surfaceId | 0,
			toplevelId: info.toplevelId | 0,
			width: info.width, height: info.height, title: '', appId: '',
		});
		if (!w) return false;
		const rec = tokens.get(info.bufferToken);
		if (!rec || !rec.ep || typeof rec.ep.readMem !== 'function') {
			stats.noToken += 1;
			return false;
		}
		const stride = info.stride > 0 ? info.stride : info.width * 4;
		const want = stride * info.height;
		const at = (Number(rec.va) || 0) + (rec.off | 0) + (info.offset | 0);
		if (!(want > 0) || !(at >= 0)) { stats.shortRead += 1; return false; }
		const src = rec.ep.readMem(rec.pid, at, want);
		if (!src || src.length < want) { stats.shortRead += 1; return false; }
		const seq = publishFrame(views.slots[w.slot], {
			width: info.width, height: info.height, stride, format: info.format,
		}, src);
		if (!seq) return false;
		/* The published buffer *is* the window geometry from here on: record it so
		 * syncWindows stops dragging the row back to the configured size.  A
		 * client that lets the compositor choose its size (xdg_toplevel.configure
		 * with the screen dimensions, which is what wl-input-demo does with its
		 * 160x160 buffer) otherwise alternates 160x160 <-> 1600x1200 once per
		 * pump, and every one of those resizes clears the page's canvas — the
		 * frame is erased as fast as it is blitted. */
		w.pubW = info.width;
		w.pubH = info.height;
		table.size(w, info.width, info.height);
		w.mapped = true;
		stats.frames += 1;
		stats.pixelBytes += want;
		Atomics.add(views.ctrl, G.FRAME_SEQ, 1);
		Atomics.add(views.ctrl, G.PIXEL_BYTES, want);
		post({ type: 'gui-frame', win: w.win, slot: w.slot, seq,
			width: w.w, height: w.h });
		return true;
	}

	/* ---- the pump ------------------------------------------------------ */
	/* One endpoint: bytes the client sent go to the server (with the fd tokens
	 * it queued alongside them), the server's replies go back on the socket.
	 * A Wayland stream has no record boundaries, so everything currently
	 * readable is handed over in one push and reassembly stays the server's
	 * job (check-wayland-server-node.mjs test 12). */
	function pumpEndpoint(link) {
		const ep = link.ep;
		let moved = 0;
		for (let guard = 0; guard < 64; guard += 1) {
			const avail = typeof ep.readable === 'function' ? ep.readable() : 0;
			const fds = [];
			if (typeof ep.takeFd === 'function') {
				for (let f = ep.takeFd(); f; f = ep.takeFd()) {
					fds.push(tokens.add(f, ep));
					if (fds.length >= 64) break;
				}
			}
			if (!avail && !fds.length) break;
			const bytes = avail > 0 ? ep.read(Math.min(avail, chunkMax)) : new Uint8Array(0);
			link.client.push(bytes, fds);
			moved += bytes.length;
			stats.bytesIn += bytes.length;
			Atomics.add(views.ctrl, G.BYTES_IN, bytes.length);
			if (!avail) break;
		}
		flush(link);
		return moved;
	}

	/* Write the server's queued messages out.  A short write means the client
	 * is not reading: keep the remainder and retry on the next pump instead of
	 * dropping a configure. */
	function flush(link) {
		const ep = link.ep;
		if (!link.queue) link.queue = [];
		const out = link.client.poll();
		if (out.length) link.queue.push(...out);
		while (link.queue.length) {
			const m = link.queue[0];
			const bytes = m && m.bytes ? m.bytes : m;
			const off = m.__off | 0;
			const n = typeof ep.write === 'function' ? ep.write(bytes.subarray(off)) : 0;
			if (!(n > 0)) break;
			stats.bytesOut += n;
			Atomics.add(views.ctrl, G.BYTES_OUT, n);
			if (off + n >= bytes.length) link.queue.shift();
			else m.__off = off + n;
		}
	}

	function flushAll() {
		for (const link of links.values()) flush(link);
	}

	/* One server pass over the toplevel list: new windows get a slot, titles
	 * and sizes follow the wire, and a toplevel the client destroyed (or a
	 * client that hung up) frees its slot and tells the page. */
	function syncWindows() {
		if (!server || typeof server.windows !== 'function') return 0;
		const live = server.windows();
		const seen = new Set();
		let n = 0;
		for (const s of live) {
			if (!(s.clientId > 0) || !(s.surfaceId > 0)) continue;
			seen.add(s.clientId + ':' + s.surfaceId);
			const w = ensureWindow(s);
			if (!w) continue;
			n += 1;
			if (w.title !== String(s.title || '')) {
				table.title(w, s.title || '');
				setTitle(views.slots[w.slot], w.title);
				postWindow('title', w);
			}
			/* Prefer the size of the last published buffer; the server's own
			 * width/height is the configured size, and switching the canvas
			 * between the two on alternate pumps is what erased the frame. */
			const wantW = w.pubW > 0 ? w.pubW : s.width;
			const wantH = w.pubH > 0 ? w.pubH : s.height;
			if (w.w !== wantW || w.h !== wantH) {
				tlog(`gui: timeline resize win=${w.win} slot=${w.slot}`
					+ ` client=${w.clientId} ${w.w}x${w.h} ->`
					+ ` ${wantW}x${wantH} (configured ${s.width}x${s.height})`);
				table.size(w, wantW, wantH);
				postWindow('resize', w);
			}
			if (s.mapped && !w.mapped) postWindow('map', w, { mapped: true });
		}
		for (const w of [...table.list()]) {
			if (!seen.has(w.key)) freeWindow(w, w.closeRequested ? 'close' : 'destroyed');
		}
		Atomics.store(views.ctrl, G.WINDOWS, table.count());
		return n;
	}

	/* One decoded input event -> the server.  Coordinates arrive as window
	 * local integers; the button/key fields are already evdev codes. */
	function input(ev) {
		if (!server || !ev || !ev.kind) return false;
		const kind = ev.kind | 0;
		if (kind === GUI_INPUT.CLOSE) {
			const target = table.get(ev.win) || table.focusOf();
			return target ? closeWindow(target) : false;
		}
		const w = table.get(ev.win) || table.focusOf();
		if (!w) return false;
		let ok = false;
		if (kind === GUI_INPUT.MOTION) ok = server.postMotion(w.clientId, ev.a, ev.b);
		else if (kind === GUI_INPUT.DOWN || kind === GUI_INPUT.UP) {
			ok = server.postButton(w.clientId, ev.a, kind === GUI_INPUT.DOWN ? 1 : 0);
		} else if (kind === GUI_INPUT.KEY) ok = server.postKey(w.clientId, ev.a, ev.b);
		else if (kind === GUI_INPUT.FOCUS) return setFocus(w);
		else if (kind === GUI_INPUT.RESIZE) {
			ok = server.postResize(ev.a, ev.b);
			if (ok) setScreen(ev.a, ev.b);
			return ok;
		} else return false;
		if (ok) {
			stats.inputs += 1;
			Atomics.add(views.ctrl, G.INPUT_EVENTS, 1);
			flushAll();
		}
		return ok;
	}

	function drainInput(max) {
		let n = 0;
		for (let ev = takeInput(views); ev; ev = takeInput(views)) {
			input(ev);
			n += 1;
			if (max && n >= max) break;
		}
		return n;
	}

	/* The Worker's frame slot: called from the adapter's idle hook (a guest
	 * blocked in recvfrom) and from the message handler.  Everything in here
	 * must survive being called at any moment, including while no client is
	 * connected. */
	function pump() {
		Atomics.add(views.ctrl, G.PUMPS, 1);
		if (!server) return { served: 0, inputs: 0, windows: 0 };
		const found = discover() || [];
		for (const ep of found) {
			/* One look per endpoint per pump, and a retired one is not even
			 * looked at: a corpse in the discover list must cost nothing. */
			if (retired.has(ep)) continue;
			if (isDead(ep)) {
				/* Dead before it ever had a client (a guest that connects and
				 * exits between two frames): release it, attach nothing. */
				detachEndpoint(ep, ep.closed ? 'closed' : 'peer gone');
				continue;
			}
			if (!links.has(ep)) attachEndpoint(ep);
		}
		for (const link of [...links.values()]) {
			const ep = link.ep;
			if (isDead(ep)) {
				detachEndpoint(ep, ep.closed ? 'closed' : 'peer gone');
				continue;
			}
			pumpEndpoint(link);
		}
		const inputs = drainInput(128);
		flushAll();
		const windows = syncWindows();
		return { served: links.size, inputs, windows };
	}

	return {
		views, geom, table, tokens, stats,
		get server() { return server; },
		bindServer, attachEndpoint, detachEndpoint, setScreen,
		onCommit, syncWindows, ensureWindow, freeWindow, closeWindow, setFocus,
		input, drainInput, pump, pumpEndpoint, flush,
		windows: () => table.list().map((w) => ({
			win: w.win, slot: w.slot, clientId: w.clientId, surfaceId: w.surfaceId,
			toplevelId: w.toplevelId, title: w.title, appId: w.appId,
			x: w.x, y: w.y, width: w.w, height: w.h,
			focused: !!w.focused, mapped: !!w.mapped,
		})),
		/* Everything the page HUD may want, from the SAB alone. */
		snapshot: () => ({
			endpoints: Atomics.load(views.ctrl, G.ENDPOINTS),
			windows: Atomics.load(views.ctrl, G.WINDOWS),
			pumps: Atomics.load(views.ctrl, G.PUMPS),
			bytesIn: Atomics.load(views.ctrl, G.BYTES_IN),
			bytesOut: Atomics.load(views.ctrl, G.BYTES_OUT),
			commits: Atomics.load(views.ctrl, G.COMMITS),
			frames: Atomics.load(views.ctrl, G.FRAME_SEQ),
			dropped: Atomics.load(views.ctrl, G.FRAME_DROPPED),
			pixelBytes: Atomics.load(views.ctrl, G.PIXEL_BYTES),
			inputEvents: Atomics.load(views.ctrl, G.INPUT_EVENTS),
			pendingInput: pendingInput(views),
			...stats,
		}),
	};
}

/* ---- page-side pure helpers ------------------------------------------
 * These are the DOM-adjacent decisions that can be stated without a DOM, so
 * the node suite pins them and page.js stays thin glue. */

/* DOM KeyboardEvent.code -> the evdev keycode wl_keyboard.key reports
 * (Linux input-event-codes.h; the server forwards the number untouched).
 * Anything unmapped answers 0 (KEY_RESERVED) rather than a guess: a wrong
 * code would press an unrelated key in the app. */
export const EVDEV_KEY = Object.freeze({
	Escape: 1, F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65,
	F8: 66, F9: 67, F10: 68, F11: 87, F12: 88,
	Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6, Digit6: 7,
	Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11, Minus: 12, Equal: 13,
	Backspace: 14, Tab: 15, Enter: 28, ControlLeft: 29,
	KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21, KeyU: 22,
	KeyI: 23, KeyO: 24, KeyP: 25,
	BracketLeft: 26, BracketRight: 27, Backslash: 43, Semicolon: 39,
	Quote: 40, Backquote: 41, Comma: 51, Period: 52, Slash: 53,
	KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34, KeyH: 35, KeyJ: 36,
	KeyK: 37, KeyL: 38,
	KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50,
	Space: 57, CapsLock: 58, ShiftLeft: 42, ShiftRight: 54,
	AltLeft: 56, AltRight: 100, MetaLeft: 125, MetaRight: 126,
	NumpadMultiply: 55, NumpadSubtract: 74, NumpadAdd: 78, NumpadEnter: 96,
	NumpadDivide: 98, NumpadDecimal: 83,
	Numpad7: 71, Numpad8: 72, Numpad9: 73, Numpad4: 75, Numpad5: 76,
	Numpad6: 77, Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82,
	Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106,
	End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
});

export function guiKeycode(code) {
	return EVDEV_KEY[String(code || '')] || 0;
}

/* Pointer buttons: DOM `button` (0 left, 1 middle, 2 right) -> BTN_* as
 * wl_pointer.button numbers them (Linux input-event-codes.h). */
export const EVDEV_BUTTON = Object.freeze({ 0: 272, 1: 273, 2: 274, 3: 275, 4: 276 });
export function guiButton(code) {
	const n = Number(code) | 0;
	return EVDEV_BUTTON[n] || (272 + n);
}

/* Window-local coordinates: the client's surface starts at its own (0,0), so
 * the page subtracts the window's on-screen origin and undoes any CSS scaling
 * (a canvas whose element is 0.5x its bitmap must still report bitmap pixels). */
export function guiLocalPoint(clientX, clientY, rect, width, height) {
	const r = rect || { left: 0, top: 0, width: 0, height: 0 };
	const sx = r.width > 0 ? (width || 0) / r.width : 1;
	const sy = r.height > 0 ? (height || 0) / r.height : 1;
	return {
		x: Math.round((Number(clientX) - (r.left || 0)) * sx),
		y: Math.round((Number(clientY) - (r.top || 0)) * sy),
	};
}

/* Keep a window inside the viewport: the cascade position is the server's
 * suggestion, the page is the one that knows the screen. */
export function guiPlace(x, y, w, h, viewW, viewH) {
	const px = Math.round(Number(x) || 0);
	const py = Math.round(Number(y) || 0);
	const maxX = Math.max(0, (Number(viewW) || px + w) - Math.min(w, Number(viewW) || w));
	const maxY = Math.max(0, (Number(viewH) || py + h) - Math.min(h, Number(viewH) || h));
	return { x: Math.min(Math.max(0, px), maxX), y: Math.min(Math.max(0, py), maxY) };
}
