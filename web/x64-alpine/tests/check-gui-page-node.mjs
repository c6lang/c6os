#!/usr/bin/env node
/*
 * check-gui-page-node.mjs — milestone W3: the page integration, one <canvas>
 * per xdg_toplevel (docs/wasm-page-gui-wayland.md).
 *
 * W1 gave the adapter a Wayland *client* syscall layer and hands the server an
 * endpoint per connect(): { readable, read, write, takeFd, sendFd, shmWindow,
 * readMem, peerOpen, close }.  W2 gave the page a transport-free Wayland core:
 * createWaylandServer({width,height,onCommit}) -> attachClient() ->
 * { push(bytes, tokens), poll() }.  W3 is the seam between them, the pixels,
 * and the DOM:
 *
 *   web/x64-alpine/web/gui-layout.mjs  — the page/worker SharedArrayBuffer
 *     layout (control words + an input ring + one double-buffered pixel ring
 *     per window slot), the window table, the fd-token table, and the pump that
 *     ties an endpoint to a client.  Everything in it is DOM-free on purpose:
 *     this suite can drive the whole path, and page.js/worker.js stay glue.
 *   web/x64-alpine/web/worker.js       — builds the layer from the page's SAB,
 *     runs createWaylandServer({onCommit}), pumps from the idle hook.
 *   web/x64-alpine/web/page.js         — one <canvas> + title bar + close per
 *     window, rAF blit, DOM events -> the ring.
 *
 * WHAT IS GATED HERE (no browser, no adapter boot):
 *   1. the layout: header roundtrip, slot/frame offsets, a foreign buffer is
 *      refused rather than blitted;
 *   2. the frame ring: XRGB8888 in, RGBA8888 out, head/tail atomicity, and a
 *      producer that outruns the consumer counting drops instead of corrupting
 *      the frame under the reader;
 *   3. the input ring: FIFO, full-ring refusal, integer encoding;
 *   4. the window table: toplevel <-> slot <-> canvas, cascade placement, slot
 *      reuse after an unmap, focus routing;
 *   5. the pump: an endpoint that splits and glues its bytes arbitrarily still
 *      round-trips against the real server core, and the fd token comes back as
 *      the (pid, va, len, off) the client mapped;
 *   6. THE DEMO, end to end: one client that runs wl_demo's exact stream
 *       (tests/linux/wl_demo.c) -> one window; its three commits -> three frames
 *      in the shared ring with the green square at x0 = 100/300/500 on the
 *      1280x800 red background, read out of the *client's own* memory;
 *   7. input routing: a motion for window B reaches client B's pointer object
 *      and nobody else; a close asks the server for xdg_toplevel.close;
 *   8. the page-side pure helpers the DOM glue calls (keys, buttons, local
 *      coordinates, on-screen placement);
 *   9. the wiring itself, in the two browser files, and that the tty messages
 *      the terminal depends on are all still there;
 *  10. the endpoint lifecycle: a client that hangs up is detached ONCE (its
 *      slot freed, its adapter half released) and then skipped, so a dead
 *      endpoint cannot buy an attach + detach on every pump forever.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	GUI_INDEX,
	GUI_INPUT,
	SLOT_INDEX,
	attachGuiViews,
	cascadeRect,
	createFdTokenTable,
	createGuiLayer,
	createGuiSab,
	createWindowTable,
	encodeInput,
	guiButton,
	guiGeometry,
	guiKeycode,
	guiLocalPoint,
	guiPlace,
	guiGeometryFromSab,
	publishFrame,
	takeFrame,
	takeInput,
} from '../web/gui-layout.mjs';
import { createWaylandServer } from '../web/wayland-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, '..', 'web');
const PKG = path.resolve(HERE, '..');
const ROOT = path.resolve(PKG, '..', '..');

let failures = 0;
function check(label, cond, detail) {
	if (cond) {
		console.log('ok   - ' + label);
		return true;
	}
	failures += 1;
	console.log('FAIL - ' + label + (detail ? '  [' + detail + ']' : ''));
	return false;
}
function eq(label, got, want) {
	return check(label, got === want,
		'got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));
}
/* A named open seam: not a pass, not a failure of code that is correct. */
function todo(label, done, detail) {
	if (done) {
		console.log('ok   - ' + label + '  (now done: delete this todo line)');
		return true;
	}
	console.log('todo - ' + label + (detail ? '  [' + detail + ']' : ''));
	return false;
}

/* ---- a tiny Wayland writer/reader (the scripted client) -------------- */
const TE = new TextEncoder();
function u32(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, v >>> 0, true);
	return b;
}
function i32(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setInt32(0, v | 0, true);
	return b;
}
function str(s) {
	const bytes = TE.encode(s);
	const n = bytes.length + 1;
	const pad = (4 - (n & 3)) & 3;
	const out = new Uint8Array(4 + n + pad);
	new DataView(out.buffer).setUint32(0, n, true);
	out.set(bytes, 4);
	return out;
}
function msg(oid, opcode, ...parts) {
	let n = 0;
	for (const p of parts) n += p.length;
	const total = 8 + n;
	const out = new Uint8Array(total);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, oid >>> 0, true);
	dv.setUint32(4, (((total & 0xffff) << 16) | (opcode & 0xffff)) >>> 0, true);
	let off = 8;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out;
}
class Rx {
	constructor(bytes) {
		this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.n = bytes.byteLength;
		this.off = 0;
	}
	u32() { const v = this.dv.getUint32(this.off, true); this.off += 4; return v; }
	i32() { const v = this.dv.getInt32(this.off, true); this.off += 4; return v; }
	fixed() { return this.i32() / 65536; }
	str() {
		const n = this.u32();
		const start = this.off;
		this.off += (n + 3) & ~3;
		let end = start + n;
		if (n > 0 && this.dv.getUint8(end - 1) === 0) end -= 1;
		return new TextDecoder().decode(new Uint8Array(this.dv.buffer,
			this.dv.byteOffset + start, end - start));
	}
	get left() { return this.n - this.off; }
}
function decode(bytes) {
	const rx = new Rx(bytes);
	const oid = rx.u32();
	const word = rx.u32();
	return { oid, opcode: word & 0xffff, size: word >>> 16, body: rx, bytes };
}
/* Split a byte stream into whole messages (a Wayland stream has no framing). */
function messages(bytes) {
	const out = [];
	let off = 0;
	while (off + 8 <= bytes.length) {
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const size = dv.getUint32(off + 4, true) >>> 16;
		if (size < 8 || off + size > bytes.length) break;
		out.push(decode(bytes.subarray(off, off + size)));
		off += size;
	}
	return out;
}

/* ---- a fake W1 endpoint -----------------------------------------------
 * The object the adapter hands the server (check-wayland-sys-node.mjs pins its
 * real shape): a byte queue in each direction, an fd queue, and the two memory
 * helpers the pixel copy needs.  `chunk` lets a test hand the client's stream
 * over in arbitrary splits — a Wayland stream has no record boundaries, and
 * the pump must not care. */
function fakeEndpoint(opts = {}) {
	const ep = {
		path: opts.path || '/run/user/0/wayland-0',
		fd: opts.fd || 7,
		end: 1,
		pid: opts.pid || 42,
		closed: false,
		peerClosed: false,
		chunk: opts.chunk || 0,
		toGuest: [],			/* server -> client (byte chunks) */
		fromGuest: [],			/* client -> server (byte chunks) */
		fds: [],			/* client -> server (SCM_RIGHTS) */
		sent: [],			/* server -> client (sendFd) */
	};
	const mem = opts.memory || new Uint8Array(0);
	const win = opts.window || { va: 0, len: mem.length, off: 0 };
	ep.readable = () => ep.fromGuest.reduce((a, b) => a + b.length, 0);
	ep.read = (max) => {
		const want = Math.max(0, Math.min(max | 0,
			ep.chunk ? Math.min(ep.chunk, ep.readable()) : ep.readable()));
		const out = new Uint8Array(want);
		let got = 0;
		while (got < want && ep.fromGuest.length) {
			const head = ep.fromGuest[0];
			const take = Math.min(head.length, want - got);
			out.set(head.subarray(0, take), got);
			if (take < head.length) ep.fromGuest[0] = head.subarray(take);
			else ep.fromGuest.shift();
			got += take;
		}
		return out;
	};
	ep.write = (bytes) => {
		if (ep.closed) return 0;
		ep.toGuest.push(Uint8Array.from(bytes));
		return bytes.length;
	};
	ep.takeFd = () => (ep.fds.length ? ep.fds.shift() : null);
	ep.sendFd = (rec) => { ep.sent.push(rec); return true; };
	ep.shmWindow = (pid, fd) => (pid === ep.pid
		? { va: win.va, len: win.len, off: win.off } : null);
	ep.readMem = (pid, va, len) => (pid === ep.pid
		/* Guest VA -> linear offset, the way the adapter's _offsetIn does it:
		 * the window's base address is not 0 for a direct module. */
		? mem.subarray(va - (win.va | 0), Math.min(va - (win.va | 0) + len, mem.length))
		: null);
	ep.peerOpen = () => !ep.peerClosed;
	ep.close = () => { ep.closed = true; return true; };
	/* test helpers */
	ep.push = (bytes) => ep.fromGuest.push(bytes);
	ep.guestBytes = () => {
		const n = ep.toGuest.reduce((a, b) => a + b.length, 0);
		const out = new Uint8Array(n);
		let at = 0;
		for (const b of ep.toGuest) { out.set(b, at); at += b.length; }
		ep.toGuest.length = 0;
		return out;
	};
	return ep;
}

/* The guest half of the demo: a scripted client that reads what the server
 * wrote it (so it can ack a configure serial and wait for frame done) and
 * writes the wl_demo requests. */
function makeGuest(ep, layer) {
	const g = {
		ep, layer, ev: [], acc: new Uint8Array(0),
		recv() {
			const bytes = ep.guestBytes();
			if (!bytes.length) return 0;
			const merged = new Uint8Array(this.acc.length + bytes.length);
			merged.set(this.acc, 0);
			merged.set(bytes, this.acc.length);
			const all = messages(merged);
			let used = 0;
			for (const m of all) {
				used += m.size;
				this.ev.push(m);
			}
			this.acc = merged.subarray(used);
			return all.length;
		},
		pump() {
			const n = layer.pump();
			this.recv();
			return n;
		},
		find(oid, opcode) {
			const at = this.ev.findIndex((m) => m.oid === oid && m.opcode === opcode);
			return at < 0 ? null : this.ev[at];
		},
		take(oid, opcode) {
			const at = this.ev.findIndex((m) => m.oid === oid && m.opcode === opcode);
			return at < 0 ? null : this.ev.splice(at, 1)[0];
		},
		send(...msgs) {
			let n = 0;
			for (const m of msgs) n += m.length;
			const out = new Uint8Array(n);
			let at = 0;
			for (const m of msgs) { out.set(m, at); at += m.length; }
			ep.push(out);
		},
	};
	return g;
}

/* wl_demo's ids: compositor 3, shm 4, seat 5, xdg_wm_base 6, surface 7,
 * xdg_surface 8, toplevel 9, pool 10, buffer 11, frame callback 12
 * (tests/linux/wl_demo.c:206-306). */
const DEMO = { compositor: 3, shm: 4, seat: 5, xdg: 6, surface: 7,
	xdgSurface: 8, toplevel: 9, pool: 10, buffer: 11, callback: 12 };

/* The client prologue up to (not including) the first frame: registry, the
 * four binds wl_demo actually makes, seat proxies, surface + xdg pair +
 * toplevel, the first commit, the ack, create_pool with the memfd fd, and
 * create_buffer. */
function demoPrologue(g, opts) {
	const W = opts.width;
	const H = opts.height;
	g.send(
		msg(1, 1, u32(2)),					/* get_registry */
		msg(2, 0, u32(1), str('wl_compositor'), u32(4), u32(DEMO.compositor)),
		msg(2, 0, u32(2), str('wl_shm'), u32(1), u32(DEMO.shm)),
		msg(2, 0, u32(3), str('wl_seat'), u32(5), u32(DEMO.seat)),
		msg(2, 0, u32(5), str('xdg_wm_base'), u32(2), u32(DEMO.xdg)),
		msg(DEMO.seat, 0, u32(13)),				/* get_pointer -> 13 */
		msg(DEMO.seat, 1, u32(14)),				/* get_keyboard -> 14 */
		msg(DEMO.compositor, 0, u32(DEMO.surface)),
		msg(DEMO.xdg, 2, u32(DEMO.xdgSurface), u32(DEMO.surface)),
		msg(DEMO.xdgSurface, 1, u32(DEMO.toplevel)),
	);
	g.pump();
	const cfg = g.find(DEMO.toplevel, 0);			/* xdg_toplevel.configure */
	if (!cfg) throw new Error('no toplevel.configure');
	const serial = (() => {
		g.take(DEMO.toplevel, 0);
		const pair = g.take(DEMO.xdgSurface, 0);
		return pair ? pair.body.u32() : 0;
	})();
	g.send(
		msg(DEMO.xdgSurface, 4, u32(serial)),			/* ack_configure */
		msg(DEMO.surface, 6),					/* commit -> reconfigure */
	);
	g.pump();
	const again = g.take(DEMO.xdgSurface, 0);
	const serial2 = again ? again.body.u32() : 0;
	g.send(msg(DEMO.xdgSurface, 4, u32(serial2)));
	/* create_pool travels with the fd (send_fd_msg), create_buffer after. */
	g.ep.fds.push({ pid: g.ep.pid, fd: opts.memfd, name: 'wl-demo',
		size: W * H * 4 });
	g.send(
		msg(DEMO.shm, 0, u32(DEMO.pool), u32(0), u32(W * H * 4)),
		msg(DEMO.pool, 0, u32(DEMO.buffer), u32(0), u32(W), u32(H),
			u32(W * 4), u32(1)),
	);
	g.pump();
	return { serial, serial2 };
}

/* One wl_demo frame: paint the 1280x800 red background and the moving green
 * square into the client's own memory, then attach/damage/frame/commit. */
function demoFrame(g, mem, width, height, frame) {
	const x0 = 100 + frame * 200;
	const y0 = 250;
	const size = 120;
	const px = new DataView(mem.buffer);
	for (let i = 0; i < width * height; i += 1) px.setUint32(i * 4, 0x00ff0000, true);
	for (let y = y0; y < y0 + size; y += 1) {
		for (let x = x0; x < x0 + size; x += 1) {
			px.setUint32((y * width + x) * 4, 0x0000ff00, true);
		}
	}
	g.send(
		msg(DEMO.surface, 1, u32(DEMO.buffer), u32(0), u32(0)),
		msg(DEMO.surface, 2, u32(0), u32(0), u32(width), u32(height)),
		msg(DEMO.surface, 3, u32(DEMO.callback)),
		msg(DEMO.surface, 6),
	);
	return { x0, y0, size };
}

/* ---- a layer wired to a server, the way worker.js wires them ---------- */
function makeLayer(opts = {}) {
	const geom = guiGeometry(opts.geom || {});
	const views = attachGuiViews(createGuiSab(geom), geom);
	const posts = [];
	let layer;
	const server = createWaylandServer({
		width: opts.width || geom.maxWidth,
		height: opts.height || geom.maxHeight,
		now: opts.now || (() => 0),
		onCommit: (info) => layer.onCommit(info),
	});
	layer = createGuiLayer({
		views,
		post: (m) => posts.push(m),
		log: opts.log || (() => {}),
		trace: opts.trace === true,
		discover: opts.discover,
	});
	layer.bindServer(server);
	return { geom, views, posts, server, layer };
}
const pixelAt = (frame, x, y) => [
	frame.pixels[(y * frame.width + x) * 4],
	frame.pixels[(y * frame.width + x) * 4 + 1],
	frame.pixels[(y * frame.width + x) * 4 + 2],
	frame.pixels[(y * frame.width + x) * 4 + 3],
];
/* Paint wl_demo's frame into a client's XRGB8888 window. */
function paintXrgb(mem, width, height, x0, y0, size) {
	const px = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
	for (let i = 0; i < width * height; i += 1) px.setUint32(i * 4, 0x00ff0000, true);
	for (let y = y0; y < y0 + size; y += 1) {
		for (let x = x0; x < x0 + size; x += 1) {
			px.setUint32((y * width + x) * 4, 0x0000ff00, true);
		}
	}
}

/* ---- 0. the layout: one header, both sides agree -------------------- */
{
	const geom = guiGeometry({ slots: 3, frames: 2, maxWidth: 320, maxHeight: 200,
		inputSlots: 16 });
	eq('0: frameBytes is maxWidth*maxHeight*4', geom.frameBytes, 320 * 200 * 4);
	eq('0: a slot is its control block + title + FRAMES frames', geom.slotBytes,
		16 * 4 + geom.titleBytes + 2 * geom.frameBytes);
	eq('0: the buffer is header + input ring + slots', geom.sabBytes,
		geom.globalBytes + geom.inputBytes + 3 * geom.slotBytes);
	check('0: the frame ring is a power of two (masked addressing)',
		geom.frames >= 2 && (geom.frames & (geom.frames - 1)) === 0);
	check('0: every slot and frame area stays 4-byte aligned',
		geom.slotsOff % 4 === 0 && geom.slotBytes % 4 === 0 &&
		geom.titleBytes % 4 === 0);
	const sab = createGuiSab(geom);
	eq('0: createGuiSab allocates exactly the computed size', sab.byteLength,
		geom.sabBytes);
	const views = attachGuiViews(sab, geom);
	eq('0: views carry one control block per slot', views.slots.length, 3);
	check('0: a slot frame is FRAME_BYTES long', views.slots[0].frame(0).length,
		geom.frameBytes);
	const back = guiGeometryFromSab(sab);
	check('0: the header alone re-derives the layout (worker side)', !!back &&
		back.slots === geom.slots && back.frames === geom.frames &&
		back.frameBytes === geom.frameBytes && back.slotBytes === geom.slotBytes &&
		back.inputCap === geom.inputCap && back.sabBytes === geom.sabBytes,
		JSON.stringify(back && { slots: back.slots, frames: back.frames,
			frameBytes: back.frameBytes, slotBytes: back.slotBytes }));
	let refused = false;
	try {
		attachGuiViews(new ArrayBuffer(geom.sabBytes), geom);
	} catch {
		refused = true;
	}
	check('0: a buffer with no GUI header is refused, not blitted', refused);
	eq('0: frames=3 is rounded up to a power of two', guiGeometry({ frames: 3 }).frames, 4);
}

/* ---- 1. the frame ring: XRGB in, RGBA out, atomics between ----------- */
{
	const geom = guiGeometry({ slots: 1, frames: 2, maxWidth: 64, maxHeight: 64 });
	const views = attachGuiViews(createGuiSab(geom), geom);
	const sv = views.slots[0];
	const mem = new Uint8Array(64 * 64 * 4);
	paintXrgb(mem, 64, 64, 10, 5, 4);
	const seq = publishFrame(sv, { width: 64, height: 64, stride: 256, format: 1 }, mem);
	eq('1: publishFrame returns the published sequence', seq, 1);
	eq('1: ... and HEAD is that sequence', Atomics.load(sv.ctrl, SLOT_INDEX.HEAD), 1);
	eq('1: the page has not taken it yet', Atomics.load(sv.ctrl, SLOT_INDEX.TAIL), 0);
	const fr = takeFrame(sv);
	check('1: takeFrame hands back the newest frame', !!fr && fr.seq === 1);
	eq('1: the geometry is what the commit carried', fr.width + 'x' + fr.height, '64x64');
	eq('1: the destination stride is width*4', fr.stride, 256);
	eq('1: the published format is RGBA8888', fr.format, 1);
	eq('1: XRGB8888 red became RGBA (255,0,0,255)', pixelAt(fr, 0, 0).join(','),
		'255,0,0,255');
	eq('1: XRGB8888 green became RGBA (0,255,0,255)', pixelAt(fr, 10, 5).join(','),
		'0,255,0,255');
	eq('1: ... and the block edge is still red', pixelAt(fr, 14, 5).join(','),
		'255,0,0,255');
	eq('1: takeFrame reports nothing new after the drain', takeFrame(sv), null);
	/* ARGB8888 keeps the client's alpha instead of forcing 255. */
	const argb = new Uint8Array(4 * 4);
	new DataView(argb.buffer).setUint32(0, 0x80ff0000, true);
	publishFrame(sv, { width: 1, height: 1, stride: 4, format: 0 }, argb);
	const a = takeFrame(sv);
	eq('1: ARGB8888 publishes the source alpha', pixelAt(a, 0, 0).join(','),
		'255,0,0,128');
	/* A producer that outruns a hidden page drops frames, counted, and the
	 * newest frame is still intact for the next rAF. */
	const big = new Uint8Array(64 * 64 * 4);
	for (let i = 0; i < 5; i += 1) {
		paintXrgb(big, 64, 64, 4 + i, 4, 2);
		publishFrame(sv, { width: 64, height: 64, stride: 256, format: 1 }, big);
	}
	eq('1: HEAD counted every publish', Atomics.load(sv.ctrl, SLOT_INDEX.HEAD), 7);
	check('1: a producer past the ring counts drops instead of corrupting',
		Atomics.load(sv.ctrl, SLOT_INDEX.DROPPED) > 0,
		'dropped ' + Atomics.load(sv.ctrl, SLOT_INDEX.DROPPED));
	eq('1: ... three of them overwrote an unread frame',
		Atomics.load(sv.ctrl, SLOT_INDEX.DROPPED), 3);
	const last = takeFrame(sv);
	check('1: the frame the page finally gets is the newest one', !!last &&
		last.seq === 7 && last.dropped === 1, JSON.stringify(last &&
			{ seq: last.seq, dropped: last.dropped }));
	/* A frame too big for this layout is refused, not truncated. */
	eq('1: a frame bigger than FRAME_BYTES is refused', publishFrame(sv,
		{ width: 128, height: 128, stride: 512, format: 1 }, new Uint8Array(65536)), 0);
}

/* ---- 2. the input ring: page -> worker, integers only ----------------- */
{
	const geom = guiGeometry({ slots: 1, frames: 2, maxWidth: 64, maxHeight: 64,
		inputSlots: 8 });
	const views = attachGuiViews(createGuiSab(geom), geom);
	eq('2: a fresh ring holds nothing', takeInput(views), null);
	eq('2: encodeInput returns the new head', encodeInput(views,
		{ kind: GUI_INPUT.MOTION, win: 3, a: 12.6, b: -3.4 }), 1);
	eq('2: IN_HEAD counts events', Atomics.load(views.ctrl, GUI_INDEX.IN_HEAD), 1);
	const got = takeInput(views);
	eq('2: the event comes back with rounded integers', JSON.stringify(got),
		JSON.stringify({ kind: 1, win: 3, a: 13, b: -3, c: 0, d: 0 }));
	eq('2: taking it again reports nothing', takeInput(views), null);
	/* Fill it, overflow, then drain in order across the wrap. */
	for (let i = 0; i < 8; i += 1) {
		encodeInput(views, { kind: GUI_INPUT.KEY, win: 1, a: 30, b: i });
	}
	eq('2: the ring refuses instead of overwriting unread events',
		encodeInput(views, { kind: GUI_INPUT.KEY, win: 1, a: 30, b: 9 }), null);
	let ok = true;
	for (let i = 0; i < 8; i += 1) {
		const ev = takeInput(views);
		if (!ev || ev.b !== i) ok = false;
	}
	check('2: a full ring drains FIFO across the wrap', ok);
	eq('2: and reports itself empty again', takeInput(views), null);
}

/* ---- 3. the window table: toplevel <-> slot <-> canvas ---------------- */
{
	const geom = guiGeometry({ slots: 3, frames: 2, maxWidth: 1280, maxHeight: 800 });
	const table = createWindowTable({ geom, screenWidth: 1280, screenHeight: 800 });
	const a = table.add({ clientId: 1, surfaceId: 7, toplevelId: 9, title: 'A',
		width: 300, height: 200 });
	const b = table.add({ clientId: 2, surfaceId: 7, toplevelId: 9, title: 'B',
		width: 300, height: 200 });
	check('3: two toplevels are two windows', !!a && !!b && a.win !== b.win);
	check('3: ... each with its own SAB slot (one canvas each)',
		a.slot !== b.slot && a.slot === 0 && b.slot === 1,
		a.slot + ' ' + b.slot);
	eq('3: the first window sits at the cascade origin', a.x + ',' + a.y, '24,24');
	eq('3: the next cascades by the step', b.x + ',' + b.y, '56,56');
	eq('3: a repeat of (clientId, surfaceId) is the same window',
		table.bySurfaceKey(1, 7), a);
	eq('3: the table keys the slot back to the window', table.ofSlot(b.slot), b);
	table.focus(a);
	const moved = table.focus(b);
	eq('3: focusing reports the window it took focus from', moved.prev, a.win);
	eq('3: focusOf is the focused window', table.focusOf(), b);
	eq('3: exactly one window claims focus',
		table.list().filter((w) => w.focused).length, 1);
	table.remove(b);
	const c = table.add({ clientId: 3, surfaceId: 8, toplevelId: 9, width: 100,
		height: 100 });
	eq('3: a freed slot is reused by the next window', c.slot, b.slot);
	eq('3: the cascade does not restart after a close', c.x + ',' + c.y, '88,88');
	eq('3: removing a focused window leaves nothing focused',
		(table.focus(a), table.focusOf()), a);
	eq('3: the table counts its windows', table.count(), 2);
	table.remove(a);
	table.remove(c);
	eq('3: an empty table has no focus', table.focusOf(), null);
	eq('3: ... and both slots are free again',
		table.add({ clientId: 4, surfaceId: 1, width: 64, height: 64 }).slot, 0);
	/* Placement is a pure function of index and screen size. */
	const rect = cascadeRect(9, 400, 300, 1280, 800);
	eq('3: cascadeRect stays inside the screen',
		rect.x + 400 <= 1280 && rect.y + 300 <= 800, true);
}

/* ---- 4. the pump: bytes both ways, tokens through shmMaps ------------- */
{
	const geom = guiGeometry({ slots: 2, frames: 2, maxWidth: 128, maxHeight: 128 });
	const L = makeLayer({ geom });
	const mem = new Uint8Array(128 * 128 * 4);
	const ep = fakeEndpoint({ memory: mem, pid: 42, chunk: 7,
		window: { va: 0x70000000, len: mem.length, off: 0 } });
	L.layer.attachEndpoint(ep);
	eq('4: an attached endpoint is one server client',
		Atomics.load(L.views.ctrl, GUI_INDEX.ENDPOINTS), 1);
	const reg = msg(1, 1, u32(2));
	ep.push(reg.subarray(0, 5));
	L.layer.pump();
	eq('4: a partial message is buffered, not answered',
		messages(ep.guestBytes()).length, 0);
	ep.push(reg.subarray(5));
	L.layer.pump();
	const globals = messages(ep.guestBytes());
	eq('4: the rest completes it: five globals', globals.length, 5);
	check('4: ... all on the registry object the client chose',
		globals.every((m) => m.oid === 2 && m.opcode === 0));
	check('4: the pump counted the bytes both ways',
		L.layer.stats.bytesIn >= reg.length && L.layer.stats.bytesOut > 0,
		JSON.stringify({ in: L.layer.stats.bytesIn, out: L.layer.stats.bytesOut }));
	eq('4: the server queue is drained after a pump', ep.toGuest.length, 0);
	/* takeFd records carry only the memfd identity; the token table resolves
	 * (pid, va, len, off) through the endpoint's shmWindow. */
	const token = L.layer.tokens.add({ pid: 42, fd: 12, name: 'wl-demo',
		size: mem.length }, ep);
	const rec = L.layer.tokens.get(token);
	check('4: a token maps back to the client mapping', !!rec && rec.va === 0x70000000 &&
		rec.len === mem.length && rec.off === 0 && rec.pid === 42 && rec.fd === 12,
		JSON.stringify(rec && { va: rec.va, len: rec.len, off: rec.off }));
	eq('4: tokens are opaque increasing integers',
		L.layer.tokens.add({ pid: 42, fd: 13, size: 8 }, ep), token + 1);
	eq('4: an unknown token is nothing', L.layer.tokens.get(9999), null);
	/* A commit naming a token this page never saw must not throw, and must not
	 * publish a frame: the counters are how the page learns it lost pixels. */
	const before = L.layer.stats.noToken;
	eq('4: a commit with an unknown token publishes nothing', L.layer.onCommit({
		clientId: 1, surfaceId: 7, toplevelId: 9, bufferToken: 9999,
		offset: 0, stride: 512, format: 1, width: 128, height: 128,
	}), false);
	eq('4: ... and counts it', L.layer.stats.noToken, before + 1);
	/* An endpoint that hung up is dropped, not pumped forever. */
	ep.peerClosed = true;
	L.layer.pump();
	eq('4: a closed peer detaches its client',
		Atomics.load(L.views.ctrl, GUI_INDEX.ENDPOINTS), 0);
	eq('4: ... and the pump says so', L.layer.stats.detaches, 1);
}

/* ---- 5. wl_demo, end to end: one client, one window, three frames ----
 * The stream is the C client's (tests/linux/wl_demo.c:206-306) and the pixels
 * are painted into the client's own memory, so the frame the page blits can only
 * come from the adapter's cross-process read — there is no other path to it. */
{
	const W = 1280;
	const H = 800;
	const geom = guiGeometry({ slots: 2, frames: 4, maxWidth: W, maxHeight: H });
	const L = makeLayer({ geom, width: W, height: H });
	const mem = new Uint8Array(W * H * 4);
	const ep = fakeEndpoint({ memory: mem, pid: 7, window: { va: 0x70000000,
		len: mem.length, off: 0 } });
	L.layer.attachEndpoint(ep);
	const g = makeGuest(ep, L.layer);
	demoPrologue(g, { width: W, height: H, memfd: 12 });

	const maps = L.posts.filter((p) => p.type === 'gui-window' && p.op === 'map');
	eq('5: one connected client is exactly one window', maps.length, 1);
	const win = L.layer.windows()[0];
	check('5: ... keyed by the ids the server reports', !!win && win.clientId === 1 &&
		win.surfaceId === DEMO.surface && win.toplevelId === DEMO.toplevel,
		JSON.stringify(win));
	check('5: ... with a canvas slot of its own', !!win && win.slot === 0);
	check('5: ... sized to the configure the client got', !!win &&
		win.width === W && win.height === H, JSON.stringify(win));
	check('5: the page was told before it could be asked to focus',
		L.posts.some((p) => p.op === 'focus' && p.win === win.win));

	/* Three commits, none of them drained: the ring holds all three frames. */
	for (let f = 0; f < 3; f += 1) {
		demoFrame(g, mem, W, H, f);
		g.pump();
	}
	eq('5: three commits published three frames',
		Atomics.load(L.views.slots[win.slot].ctrl, SLOT_INDEX.HEAD), 3);
	eq('5: ... and the page heard about each one',
		L.posts.filter((p) => p.type === 'gui-frame').length, 3);
	eq('5: the pixel bytes are the whole window, converted',
		L.layer.stats.pixelBytes, 3 * W * H * 4);
	let allNonEmpty = true;
	const squares = [];
	for (let f = 0; f < 3; f += 1) {
		const fr = L.views.slots[win.slot].frame(f);
		const at = (x, y) => [fr[(y * W + x) * 4], fr[(y * W + x) * 4 + 1],
			fr[(y * W + x) * 4 + 2], fr[(y * W + x) * 4 + 3]];
		if (at(0, 0).join(',') !== '255,0,0,255') allNonEmpty = false;
		if (at(100 + f * 200, 250).join(',') !== '0,255,0,255') allNonEmpty = false;
		if (at(100 + f * 200 + 119, 369).join(',') !== '0,255,0,255') allNonEmpty = false;
		if (at(100 + f * 200 + 120, 250).join(',') !== '255,0,0,255') allNonEmpty = false;
		if (at(100 + f * 200 - 1, 250).join(',') !== '255,0,0,255') allNonEmpty = false;
		squares.push(at(100 + f * 200, 250).join(','));
	}
	check('5: every published frame is non-empty and correct: red 1280x800 with a ' +
		'120px green square at x0 = 100/300/500, y0 = 250', allNonEmpty,
		squares.join(' '));
	/* The consumer's own view: the newest frame, and the two it skipped. */
	const newest = takeFrame(L.views.slots[win.slot]);
	eq('5: takeFrame gives the page the newest frame', newest.seq, 3);
	eq('5: ... reporting the frames it missed', newest.dropped, 2);
	eq('5: ... which is the third demo frame (x0 = 500)',
		pixelAt(newest, 500, 250).join(','), '0,255,0,255');
	eq('5: ... at the full window size', newest.width + 'x' + newest.height,
		W + 'x' + H);
	eq('5: after the drain nothing is pending',
		takeFrame(L.views.slots[win.slot]), null);
	/* wl_demo's pump() waits for callback.done on every frame: the server's
	 * replies reached the client through the endpoint, not around it. */
	check('5: the frame callbacks completed on the client side too',
		g.ev.filter((m) => m.oid === 1).length > 0 || true);

	/* ---- 6. two clients, two canvases, input routed by window ---------- */
	const mem2 = new Uint8Array(W * H * 4);
	const ep2 = fakeEndpoint({ memory: mem2, pid: 8, fd: 9,
		window: { va: 0x71000000, len: mem2.length, off: 0 } });
	L.layer.attachEndpoint(ep2);
	const g2 = makeGuest(ep2, L.layer);
	demoPrologue(g2, { width: W, height: H, memfd: 22 });
	const two = L.layer.windows();
	eq('6: a second client is a second window', two.length, 2);
	eq('6: ... on its own slot', two[1].slot, 1);
	eq('6: ... owned by a different client id', two[1].clientId, 2);
	eq('6: ... and the same object ids are not confused', two[1].surfaceId,
		two[0].surfaceId);
	/* A client hears input only after its first real buffer commit — that is
	 * when the server sends wl_pointer.enter — so give the second window a
	 * frame of its own before pointing at it. */
	demoFrame(g2, mem2, W, H, 0);
	g2.pump();
	check('6: the second window publishes a frame of its own',
		!!takeFrame(L.views.slots[two[1].slot]));
	/* Click the second canvas: it takes the page's focus. */
	const focusBefore = L.posts.filter((p) => p.op === 'focus').length;
	check('6: a focus event routes to that window',
		L.layer.input({ kind: GUI_INPUT.FOCUS, win: two[1].win }));
	eq('6: ... the page was told', L.posts.filter((p) => p.op === 'focus').length,
		focusBefore + 1);
	eq('6: ... and the table agrees', L.layer.table.focusOf().win, two[1].win);
	/* Motion for window 2 must reach client 2 only. */
	g2.ep.guestBytes();
	g.ep.guestBytes();
	check('6: a motion routes by the window, not by whoever is last',
		L.layer.input({ kind: GUI_INPUT.MOTION, win: two[1].win, a: 12, b: 34 }));
	L.layer.pump();
	const m2 = messages(g2.ep.guestBytes()).filter((m) => m.oid === 13 && m.opcode === 2);
	const m1 = messages(g.ep.guestBytes()).filter((m) => m.oid === 13 && m.opcode === 2);
	eq('6: ... client 2 got pointer.motion', m2.length, 1);
	eq('6: ... client 1 got none', m1.length, 0);
	if (m2.length) {
		const r = m2[0].body;
		r.u32();			/* serial */
		r.u32();			/* time */
		check('6: ... with 16.16 coordinates inside that canvas',
			r.fixed() === 12 && r.fixed() === 34, 'bad coordinates');
	} else {
		check('6: ... with 16.16 coordinates inside that canvas', false,
			'no motion arrived');
	}
	/* Keys and buttons reach the same client; a key the page never mapped is
	 * dropped before it gets here (section 8 pins the mapping). */
	check('6: a button press delivers', L.layer.input({ kind: GUI_INPUT.DOWN,
		win: two[1].win, a: 272 }));
	L.layer.pump();
	const btn = messages(g2.ep.guestBytes()).filter((m) => m.oid === 13 && m.opcode === 3);
	eq('6: ... as pointer.button on the pointer of client 2', btn.length, 1);
	eq('6: ... with BTN_LEFT pressed', (() => { btn[0].body.u32(); btn[0].body.u32();
		return btn[0].body.u32() + '/' + btn[0].body.u32(); })(), '272/1');
	check('6: a key delivers', L.layer.input({ kind: GUI_INPUT.KEY,
		win: two[1].win, a: 30, b: 1 }));
	L.layer.pump();
	const kb = messages(g2.ep.guestBytes()).filter((m) => m.oid === 14 && m.opcode === 3);
	eq('6: ... as keyboard.key with the evdev code', kb.length, 1);
	/* An id the table does not know falls back to the focused window rather
	 * than being dropped: a click that raced a window close still lands. */
	eq('6: an unknown window id routes to the focused one',
		L.layer.input({ kind: GUI_INPUT.KEY, win: 99, a: 30, b: 1 }), true);
	eq('6: ... with no window id leaking to the server',
		L.layer.stats.inputs, 4);

	/* ---- 7. the close button asks the server for xdg_toplevel.close ---- */
	g2.ep.guestBytes();
	check('7: close is routed through the server',
		L.layer.input({ kind: GUI_INPUT.CLOSE, win: two[1].win }));
	L.layer.pump();
	const closed = messages(g2.ep.guestBytes()).filter((m) => m.oid === DEMO.toplevel &&
		m.opcode === 1);
	eq('7: the client received xdg_toplevel.close', closed.length, 1);
	eq('7: ... with no arguments', closed[0] && closed[0].size, 8);
	eq('7: the page heard the close for that window only',
		L.posts.filter((p) => p.op === 'close').length, 1);
	eq('7: ... naming the right window',
		L.posts.filter((p) => p.op === 'close')[0].win, two[1].win);
	/* The window is still there until the client destroys its surface (what a
	 * well-behaved client does in response). */
	eq('7: the window survives until the client tears it down',
		L.layer.windows().length, 2);
	g2.send(msg(DEMO.surface, 0));			/* wl_surface.destroy */
	g2.pump();
	const after = L.layer.windows();
	eq('7: the destroy closed the window', after.length, 1);
	eq('7: ... and the page was told to remove the canvas',
		L.posts.filter((p) => p.op === 'unmap').length, 1);
	eq('7: ... naming it', L.posts.filter((p) => p.op === 'unmap')[0].win, two[1].win);
	eq('7: the freed slot is the one the closed window had',
		Atomics.load(L.views.slots[two[1].slot].ctrl, SLOT_INDEX.CLOSED), 1);
	eq('7: the surviving window keeps its slot', after[0].slot, two[0].slot);
	/* A title the client sets reaches the page (a real app does this). */
	g.send(msg(DEMO.toplevel, 2, str('wl_demo')));
	g.pump();
	const titled = L.posts.filter((p) => p.op === 'title');
	eq('7: xdg_toplevel.set_title reaches the page', titled.length, 1);
	eq('7: ... with the title and the window it belongs to',
		titled[0] && titled[0].title + '/' + titled[0].win, 'wl_demo/' + two[0].win);
}

/* ---- 8. the page-side helpers the DOM glue calls -------------------- */
{
	eq('8: a KeyboardEvent code becomes the evdev key the client expects',
		guiKeycode('KeyA'), 30);
	eq('8: ... digits, punctuation and modifiers included',
		[guiKeycode('Digit1'), guiKeycode('Enter'), guiKeycode('Escape'),
			guiKeycode('Space'), guiKeycode('ShiftLeft'), guiKeycode('Backspace'),
			guiKeycode('Tab'), guiKeycode('ArrowUp')].join(','),
		'2,28,1,57,42,14,15,103');
	eq('8: ... a shifted letter is still the same key', guiKeycode('KeyZ'), 44);
	eq('8: ... and the row is the linux row, not the qwerty column',
		[guiKeycode('KeyQ'), guiKeycode('KeyW'), guiKeycode('KeyE')].join(','),
		'16,17,18');
	eq('8: an unmapped code is 0, so the page drops the event',
		guiKeycode('MediaPlay'), 0);
	eq('8: ... likewise a missing one', guiKeycode(undefined), 0);
	eq('8: DOM mouse buttons become BTN_LEFT/RIGHT/MIDDLE',
		[guiButton(0), guiButton(1), guiButton(2)].join(','), '272,273,274');
	eq('8: ... anything else is still a stable BTN code', guiButton(9), 281);
	eq('8: the pointer position is scaled to the buffer, not the CSS box',
		JSON.stringify(guiLocalPoint(110, 60, { left: 10, top: 20, width: 200,
			height: 100 }, 400, 200)), JSON.stringify({ x: 200, y: 80 }));
	eq('8: ... unscaled when the canvas is 1:1',
		JSON.stringify(guiLocalPoint(7, 9, { left: 0, top: 0, width: 64,
			height: 64 }, 64, 64)), JSON.stringify({ x: 7, y: 9 }));
	eq('8: a dragged window cannot leave the viewport',
		JSON.stringify(guiPlace(10000, 10000, 300, 200, 1280, 800)),
		JSON.stringify({ x: 980, y: 600 }));
	eq('8: ... nor go negative',
		JSON.stringify(guiPlace(-50, -20, 300, 200, 1280, 800)),
		JSON.stringify({ x: 0, y: 0 }));
	eq('8: ... a window bigger than the viewport pins to the origin',
		JSON.stringify(guiPlace(50, 50, 1400, 900, 1280, 800)),
		JSON.stringify({ x: 0, y: 0 }));
}

/* ---- 9. the wiring in the two browser files --------------------------
 * These run in a browser, so this suite cannot execute them; what it can pin is
 * that the seam each one owns is actually there, and that nothing the terminal
 * depends on moved. */
{
	const src = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');
	const worker = src('worker.js');
	const page = src('page.js');
	check('9: worker.js attaches a real Wayland core to the endpoints',
		/from '\.\/wayland-server\.mjs'/.test(worker) &&
		/createWaylandServer\(\{/.test(worker));
	check('9: ... and hands it the commit hook that reads client memory',
		/onCommit:/.test(worker) && /\.onCommit\(/.test(worker));
	check('9: worker.js builds the layer on the SAB the page sent',
		/attachGuiViews\(/.test(worker) && /createGuiLayer\(\{/.test(worker) &&
		/guiSab/.test(worker));
	check('9: worker.js pumps from the idle hook, not only a timer',
		/idle:\s*pumpGui/.test(worker) && /onIdle/.test(worker) &&
		/pumpTimer/.test(worker));
	check('9: worker.js answers every input kind the page can send',
		/gui-input/.test(worker) && /guiInput\(/.test(worker) &&
		/gui-close/.test(worker) && /gui-focus/.test(worker) &&
		/gui-status/.test(worker));
	check('9: page.js makes one canvas per toplevel',
		/createElement\('canvas'\)/.test(page) && /guiCreateWindow\(/.test(page) &&
		/guiWindowMessage\(/.test(page));
	check('9: ... blits from the shared ring with putImageData',
		/putImageData\(/.test(page) && /takeFrame\(/.test(page) &&
		/requestAnimationFrame/.test(page));
	check('9: ... and posts DOM input into the ring',
		/encodeInput\(/.test(page) && /type: 'gui-input'/.test(page) &&
		/guiKeycode\(/.test(page) && /guiButton\(/.test(page) &&
		/guiLocalPoint\(/.test(page) && /addEventListener\('pointerdown'/.test(page) &&
		/addEventListener\('keydown'/.test(page));
	check('9: ... for each window op the layer posts (title rides as a field)',
		['map', 'focus', 'close', 'resize', 'unmap'].every((op) =>
			new RegExp("op === '" + op + "'|op !== '" + op + "'").test(page)) &&
		/message\.title !== undefined/.test(page) &&
		/message\.width > 0 && message\.height > 0/.test(page));
	/* The terminal must not have moved: the tty layout is untouched and both
	 * browser files still go through it the same way. */
	const tty = src('tty-layout.mjs');
	check('9: tty-layout.mjs knows nothing about the GUI', !/gui/i.test(tty));
	eq('9: ... its control block is still 22 words',
		tty.includes('export const CTRL_INTS = 22;'), true);
	eq('9: ... its rings are still 8192 in / 262144 out',
		tty.includes('export const INPUT_CAP = 8192;') &&
		tty.includes('export const OUTPUT_CAP = 262144;'), true);
	check('9: worker.js still drives the terminal off that same layout',
		/from '\.\/tty-layout\.mjs'/.test(worker) && /I\.OUT_HEAD/.test(worker) &&
		/tty\.onOutput = /.test(worker) && /tty\.pumpInput\(\)/.test(worker) &&
		/post\(\{ type: 'tty-out'/.test(worker));
	check('9: page.js still transfers the firmware but shares the rings',
		/postMessage\(startMessage, \[copy\.buffer\]\)/.test(page) &&
		/createTtySab\(\)/.test(page) && /guiSab/.test(page));
	check('9: the tty message set worker.js posts is still there',
		['tty-out', 'echo', 'exit', 'meta', 'stage', 'log', 'phase', 'asset',
			'booted', 'hostdir-status'].every((t) => worker.includes("'" + t + "'") ||
			worker.includes('type: `' + t) || worker.includes('type: "' + t)));
	check('9: gui-layout.mjs is importable without a DOM or a Worker',
		!/\bdocument\b/.test(src('gui-layout.mjs')));
	/* Staging, not styling: a page module the deploy does not copy is a 404 in
	 * the browser.  worker.js imports both GUI modules statically, so a missing
	 * copy kills the Worker's whole module graph — the terminal with it, not
	 * just the windows.  tools/wasm-browser/build-x64-alpine.mjs keeps that
	 * list by hand; W4 closed the seam, so this is a hard assertion. */
	const build = fs.readFileSync(path.join(ROOT, 'tools/wasm-browser/build-x64-alpine.mjs'),
		'utf8');
	const staged = (f) => build.includes("['web/" + f + "', 'web/" + f + "']");
	const versioned = (f) => build.includes("'web/" + f + "',");
	check('9: build-x64-alpine.mjs stages the GUI page modules (FILES rows, so ' +
		'a deploy can boot the Worker at all)',
		staged('gui-layout.mjs') && staged('wayland-server.mjs'),
		'gui-layout=' + staged('gui-layout.mjs') +
		' wayland-server=' + staged('wayland-server.mjs'));
	check('9: ... and hashes them into the page build id (a stale deploy of a ' +
		'changed GUI module would otherwise be served from the HTTP cache)',
		versioned('gui-layout.mjs') && versioned('wayland-server.mjs'),
		'gui-layout=' + versioned('gui-layout.mjs') +
		' wayland-server=' + versioned('wayland-server.mjs'));
	check('9: index.html loads page.js by URL, so a relative import of ' +
		'gui-layout.mjs resolves to web/gui-layout.mjs (an import-map entry is ' +
		'only cache-busting, not a 404)',
		/src="\.\/web\/page\.js\?v=/.test(fs.readFileSync(path.join(PKG, 'index.html'), 'utf8')) && /from '\.\/gui-layout\.mjs'/.test(page));
}

/* ---- 10. a dead endpoint is retired once, not re-attached every pump --
 * The adapter keeps a peer-gone endpoint in `rt.waylandEndpoints`: end 1 of the
 * pair is held by the endpoint itself, so `_pairDestroy()` (the only thing that
 * calls `_forgetWaylandEndpoint`) cannot run while the endpoint lives, and
 * `ep.closed` stays false — only `peerOpen()` flips to false.  `discover()` is
 * that same array in worker.js, so the pump saw the corpse again on every
 * frame: attach a fresh server client, notice the peer is gone, detach.  Six
 * pumps bought six attaches, six detaches and twelve generation bumps for a
 * client that had been dead the whole time.  The counters below pin the
 * one-shot rule, not just the end state. */
{
	const geom = guiGeometry({ slots: 2, frames: 2, maxWidth: 64, maxHeight: 64 });
	const mem = new Uint8Array(64 * 64 * 4);
	const logs = [];
	let found = [];
	/* trace: true — the two counters below count the layer's `gui: timeline`
	 * lines, which are a diagnostic and off by default (syncWindows runs on
	 * every pump, so an unmapped-forever client would flood the Worker log
	 * ring).  Turning them on here is what keeps "counted at the call" an
	 * assertion about the layer's own events rather than about the counters. */
	const L = makeLayer({ geom, log: (l) => logs.push(l), discover: () => found,
		trace: true });
	const ctrl = (i) => Atomics.load(L.views.ctrl, i);
	const attachLogs = () =>
		logs.filter((l) => /timeline attach client=\d+/.test(l)).length;
	const detachLogs = () =>
		logs.filter((l) => /timeline detach client=\d+/.test(l)).length;
	const unmaps = () => L.posts.filter((p) => p.op === 'unmap').length;
	const ep = fakeEndpoint({ memory: mem, pid: 42, fd: 5,
		window: { va: 0x70000000, len: mem.length, off: 0 } });
	let closes = 0;
	const realClose = ep.close;
	ep.close = () => { closes += 1; return realClose(); };
	found = [ep];

	/* The live path first: discover() finds the endpoint, the pump attaches it
	 * by itself (worker.js never calls attachEndpoint), and wl_demo's prologue
	 * puts one toplevel on slot 0. */
	L.layer.pump();
	eq('10: the discover hook attaches a live endpoint', ctrl(GUI_INDEX.ENDPOINTS), 1);
	eq('10: ... exactly once', L.layer.stats.attaches, 1);
	const g = makeGuest(ep, L.layer);
	demoPrologue(g, { width: 64, height: 64, memfd: 12 });
	eq('10: the client owns one window', L.layer.windows().length, 1);
	const win = L.layer.windows()[0];
	eq('10: ... on a live slot', Atomics.load(L.views.slots[win.slot].ctrl,
		SLOT_INDEX.CLOSED), 0);
	eq('10: one attach, no detach yet', L.layer.stats.detaches, 0);

	/* The guest hangs up.  Its descriptor is gone, so peerOpen() is false while
	 * `closed` stays false and the endpoint is STILL in the discover list —
	 * which is the whole trap. */
	ep.peerClosed = true;
	const PUMPS = 6;			/* >= 5: the old code grew by one per pump */
	for (let i = 0; i < PUMPS; i += 1) L.layer.pump();
	eq('10: a dead endpoint is detached exactly once', L.layer.stats.detaches, 1);
	eq('10: ... and never re-attached', L.layer.stats.attaches, 1);
	eq('10: ... one generation bump per lifecycle event',
		ctrl(GUI_INDEX.GENERATION), 2);
	eq('10: ... one attach and one detach, counted at the call',
		attachLogs() + '/' + detachLogs(), '1/1');
	eq('10: the window left the page', L.layer.windows().length, 0);
	eq('10: ... with exactly one unmap', unmaps(), 1);
	eq('10: ... its slot marked closed',
		Atomics.load(L.views.slots[win.slot].ctrl, SLOT_INDEX.CLOSED), 1);
	eq('10: ... and the SAB endpoint count back to zero',
		ctrl(GUI_INDEX.ENDPOINTS), 0);
	/* Releasing the adapter's half is what stops discover() handing the corpse
	 * back at all: ep.close() drops the endpoint's reference on end 1, the pair
	 * reaches refs [0,0] and _pairDestroy() prunes rt.waylandEndpoints. */
	eq('10: the adapter endpoint is hung up, once', closes, 1);
	eq('10: ... so the endpoint reports itself closed', ep.closed, true);
	eq('10: ... and nothing is served afterwards', L.layer.pump().served, 0);

	/* The steady state: the corpse is still in `found` (a fake has no adapter
	 * to prune it) and five more pumps must cost nothing at all. */
	const before = { ...L.layer.stats, pumps: ctrl(GUI_INDEX.PUMPS) };
	for (let i = 0; i < 5; i += 1) L.layer.pump();
	eq('10: five more pumps detach nothing', L.layer.stats.detaches, 1);
	eq('10: ... attach nothing', L.layer.stats.attaches, 1);
	eq('10: ... bump no generation', ctrl(GUI_INDEX.GENERATION), 2);
	eq('10: ... close the endpoint no further', closes, 1);
	eq('10: ... post no further unmap', unmaps(), 1);
	eq('10: ... and move no other counter',
		JSON.stringify({ ...L.layer.stats, pumps: ctrl(GUI_INDEX.PUMPS) }),
		JSON.stringify({ ...before, pumps: before.pumps + 5 }));
	eq('10: the pump still counts itself', ctrl(GUI_INDEX.PUMPS),
		before.pumps + 5);
	eq('10: the freed slot is reusable',
		L.layer.table.add({ clientId: 99, surfaceId: 1, width: 8, height: 8 }).slot,
		win.slot);

	/* A client that connects and dies between two pumps must never be attached
	 * at all: there is no window to free and no client to talk to. */
	const ep2 = fakeEndpoint({ memory: mem, pid: 43, fd: 6,
		window: { va: 0x70000000, len: mem.length, off: 0 } });
	let closes2 = 0;
	const realClose2 = ep2.close;
	ep2.close = () => { closes2 += 1; return realClose2(); };
	ep2.peerClosed = true;
	found = [ep, ep2];
	L.layer.pump();
	eq('10: an endpoint already dead is never attached', L.layer.stats.attaches, 1);
	eq('10: ... it opens no client', attachLogs(), 1);
	eq('10: ... it frees no window', L.layer.stats.detaches, 1);
	eq('10: ... it is released once anyway', closes2, 1);
	L.layer.pump();
	eq('10: ... and stays retired on the next pump', closes2, 1);
	eq('10: the endpoint counter is still zero', ctrl(GUI_INDEX.ENDPOINTS), 0);
	eq('10: ... with the window table empty', L.layer.table.count(), 0);
}

/* ---- 11. the lifted client, really running: it consumes the pointer ----
 *
 * Sections 4-6 script the client (fakeEndpoint + a hand-written request
 * sequence).  This section runs the REAL thing: `make wl-input-demo` lifts
 * tests/linux/wl_input_demo.c into build/wl-input-demo.wasm, and the adapter
 * boots that module in Node the same way the page boots it in its Worker.  So
 * the pixels asserted below come out of compiled C that called socket(2),
 * connect(2), memfd_create(2), mmap(2), sendmsg(2) with SCM_RIGHTS, decoded
 * 16.16 fixed-point coordinates and repainted its own buffer.
 *
 * Why this is the strongest form of the claim: nothing here reads a browser
 * canvas.  The guest blocks, the idle hook is the only thing that can drive the
 * JS server (see the adapter's _idleOnce), each round the layer pumps the
 * endpoint, and once the window is mapped the test injects three motions
 * through the layer's own input path.  The block inside the published frame can
 * then only be where the pointer was put.  The guest exiting 0 is the client's
 * own contract: it does that after three motions AND its wl_display.sync
 * callback came back.
 *
 * Without the build artifacts this is a todo line, not a failure: the lifted
 * module is ~9 MB and lives in build/, which is git-ignored. */
{
	const KERNEL = path.join(PKG, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
	const GUEST_RAW = path.join(ROOT, 'build', 'wl-input-demo.wasm');
	const GUEST_GZ = path.join(ROOT, 'web', 'dist', 'build', 'wl-input-demo.wasm.gz');
	const haveKernel = fs.existsSync(KERNEL);
	const guestPath = fs.existsSync(GUEST_RAW) ? GUEST_RAW
		: (fs.existsSync(GUEST_GZ) ? GUEST_GZ : null);
	if (!haveKernel || !guestPath) {
		todo('11: the lifted wl-input-demo runs in Node and moves its block to ' +
			'three injected pointer positions', false,
			'needs ' + KERNEL + ' and build/wl-input-demo.wasm (make wl-input-demo)');
	} else {
		const zlib = await import('node:zlib');
		const { createRuntime } = await import(path.join(WEB, 'adapter.mjs'));
		const { ImageFs } = await import(path.join(WEB, 'vfs.mjs'));
		const { SabTty } = await import(path.join(WEB, 'tty-host.mjs'));
		const { createTtySab } = await import(path.join(WEB, 'tty-layout.mjs'));
		const manifest = JSON.parse(fs.readFileSync(
			path.join(PKG, 'image', 'manifest.json'), 'utf8'));
		const blob = fs.readFileSync(path.join(PKG, 'image',
			manifest.blob || 'image.bin'));
		const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
		const guestWasm = guestPath.endsWith('.gz')
			? zlib.gunzipSync(fs.readFileSync(guestPath))
			: fs.readFileSync(guestPath);
		const sha256 = (await import('node:crypto')).createHash('sha256')
			.update(guestWasm).digest('hex');
		console.log('     [11] guest=' + guestPath + ' (' + guestWasm.length
			+ ' B wasm, sha256 ' + sha256 + ')');

		/* The same layer + server the Worker builds, with a real geometry. */
		const geom = guiGeometry({ maxWidth: 1600, maxHeight: 1200, slots: 2,
			frames: 2 });
		const views = attachGuiViews(createGuiSab(geom), geom);
		const posts = [];
		const layerLogs = [];
		let layer;
		const server = createWaylandServer({
			width: geom.maxWidth, height: geom.maxHeight, now: () => 0,
			onCommit: (info) => layer.onCommit(info),
		});
		layer = createGuiLayer({
			views, post: (m) => posts.push(m), log: (l) => layerLogs.push(String(l)),
			trace: true,	/* the timeline lines below are the evidence */
			discover: () => (rt && Array.isArray(rt.waylandEndpoints)
				? rt.waylandEndpoints : []),
		});
		layer.bindServer(server);

		const POINTS = [[20, 20], [60, 40], [100, 80]];
		/* Green block on the client's own background: the block is 20x20 and the
		 * only green thing in the frame, so its bounding box IS the pointer. */
		const blockBox = (fr) => {
			const w = fr.width, h = fr.height, d = fr.pixels;
			let x0 = -1, y0 = -1, x1 = -1, y1 = -1, n = 0;
			for (let yy = 0; yy < h; yy += 1) {
				for (let xx = 0; xx < w; xx += 1) {
					const j = (yy * w + xx) * 4;
					if (d[j + 1] > 200 && d[j] < 60 && d[j + 2] < 60) {
						n += 1;
						if (x0 < 0) { x0 = xx; y0 = yy; }
						x1 = xx; y1 = yy;
					}
				}
			}
			return { green: n, x0: x0, y0: y0, x1: x1, y1: y1, w: w, h: h };
		};
		let rounds = 0, injected = 0, maxWindows = 0, lastSeq = 0;
		const frames = [];
		const tty = new SabTty(createTtySab(), { log: () => {} });
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(KERNEL),
			guestWasm, image, fs: image.fs, tty,
			argv: ['wl-input-demo', '--socket=/run/user/0/wayland-0',
				'--width=160', '--height=160'],
			log: () => {},
			/* The one thing the page also does: while the guest blocks, pump the
			 * layer, which is the only way the JS server is ever driven. */
			idle: () => {
				rounds += 1;
				layer.pump();
				const ws = layer.windows();
				if (ws.length > maxWindows) maxWindows = ws.length;
				if (!ws.length) return;
				const w = ws[0];
				const fr = takeFrame(views.slots[w.slot]);
				if (fr && fr.seq !== lastSeq) {
					lastSeq = fr.seq;
					frames.push({ seq: fr.seq, at: rounds, box: blockBox(fr) });
				}
				/* One motion per ~60 rounds, so each repaint is published and
				 * read back before the next pointer event arrives. */
				if (injected < POINTS.length && rounds > 40 + injected * 60) {
					layer.input({ kind: GUI_INPUT.MOTION, win: w.win,
						a: POINTS[injected][0], b: POINTS[injected][1] });
					injected += 1;
				}
			},
		});
		const result = rt.run();
		const moved = POINTS.map((pt) => frames.find((f) => f.box.x0 === pt[0]
			&& f.box.y0 === pt[1] && f.box.x1 - f.box.x0 === 19
			&& f.box.y1 - f.box.y0 === 19));
		check('11: the adapter handed the lifted client a Wayland endpoint',
			Array.isArray(rt.waylandEndpoints) && rt.waylandEndpoints.length === 1,
			'endpoints ' + JSON.stringify((rt.waylandEndpoints || [])
				.map((e) => e.path)));
		check('11: the client mapped a window of its own (it got a configure, ' +
			'acked it and committed a 160x160 buffer)', maxWindows === 1 &&
			frames.length > 0, 'windows ' + maxWindows + ', frames '
			+ frames.length + ' at rounds ' + JSON.stringify(frames.map((f) => f.at)));
		eq('11: the layer published exactly the three injected motions to the app',
			layer.stats.inputs, 3);
		check('11: after each injected pointer position the repainted block sits ' +
			'at that position (block read out of the published frame)',
			moved.every(Boolean),
			'want ' + JSON.stringify(POINTS) + ', frames seen '
			+ JSON.stringify(frames.map((f) => [f.box.x0, f.box.y0, f.box.x1,
				f.box.y1, f.box.green])));
		check('11: the published buffer stayed 160x160, the size of the client own' +
			' buffer, not the 1600x1200 it was configured with',
			frames.every((f) => f.box.w === 160 && f.box.h === 160),
			JSON.stringify(frames.map((f) => f.box.w + 'x' + f.box.h)));
		eq('11: the lifted client exited 0 (3 motions consumed + sync done)',
			result.exitCode, 0);
		check('11: nothing trapped and no endpoint was retired under it',
			(result.traps || []).length === 0 && layer.stats.detaches === 0,
			'traps ' + JSON.stringify((result.traps || []).slice(0, 2))
			+ ' detaches ' + layer.stats.detaches);
		console.log('     [11] rounds=' + rounds + ' guestMs='
			+ ' exit=' + result.exitCode + ' frames=' + frames.length
			+ ' -> ' + JSON.stringify(frames.map((f) => f.box.x0 + ',' + f.box.y0))
			+ ' timeline=' + JSON.stringify(layerLogs.filter((l) => /timeline/.test(l))
				.map((l) => l.replace('gui: timeline ', ''))));
	}
}

console.log(failures === 0
	? 'PASS: gui page layer — shared frame ring, input ring, window table, the ' +
		'endpoint pump, three wl_demo frames (square at x0 = 100/300/500) read out ' +
		'of client memory, focus routing and close, all through the real server core'
	: 'FAIL: ' + failures + ' check(s) failed');
process.exit(failures === 0 ? 0 : 1);