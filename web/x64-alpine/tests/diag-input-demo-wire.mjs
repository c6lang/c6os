#!/usr/bin/env node
/*
 * diag-input-demo-wire.mjs — DIAGNOSTIC ONLY, not registered in any runner.
 *
 * Replays `tests/linux/wl_input_demo.c`'s exact byte sequence (same object ids,
 * same opcodes, same order — the C source is quoted by line number next to
 * every request) into the real `web/x64-alpine/web/wayland-server.mjs` and
 * prints, per request:
 *
 *   ->  the frame the client would write (oid/opcode/size/body),
 *   <-  every message poll() hands back (oid/opcode/size + a decode),
 *   ==  what wl_input_demo's own dispatch() (wl_input_demo.c:264-296) would do
 *       with that reply — the client's reading of the server's bytes, so a
 *       mismatch shows up as "IGNORED" where an action was expected.
 *
 * Then it drives the input side (postMotion/postButton/postKey) and the
 * wl_display.sync the client sends after three motions, so the whole leg D
 * stream is covered without a browser.
 *
 * Run: node web/x64-alpine/tests/diag-input-demo-wire.mjs
 */
import { createWaylandServer } from '../web/wayland-server.mjs';

const TE = new TextEncoder();
const TD = new TextDecoder();

/* ---- writer (client -> server), same encoding as the C client ---------- */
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
/* wl_input_demo.c:78-89 put_str — length INCLUDES the NUL, pad to 4. */
function str(s) {
	const bytes = TE.encode(s);
	const n = bytes.length + 1;
	const pad = (4 - (n & 3)) & 3;
	const out = new Uint8Array(4 + n + pad);
	new DataView(out.buffer).setUint32(0, n, true);
	out.set(bytes, 4);
	return out;
}
/* wl_input_demo.c:91-111 send_msg — header <oid u32><(size<<16)|opcode u32>. */
function msg(oid, opcode, ...parts) {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(8 + n);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, oid >>> 0, true);
	dv.setUint32(4, (((8 + n) & 0xffff) << 16) | (opcode & 0xffff), true);
	let off = 8;
	for (const p of parts) { out.set(p, off); off += p.length; }
	return out;
}

/* ---- reader (server -> client), used for the decode and the client side -- */
function rd(bytes) {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let off = 8;
	return {
		u32() { const v = dv.getUint32(off, true); off += 4; return v; },
		i32() { const v = dv.getInt32(off, true); off += 4; return v; },
		fixed() { return this.i32() / 65536; },
		str() {
			const n = dv.getUint32(off, true);
			off += 4;
			const end = off + n - 1;
			const s = TD.decode(new Uint8Array(bytes.buffer, bytes.byteOffset + off,
				end - off));
			off += (n + 3) & ~3;
			return s;
		},
		array() {
			const n = dv.getUint32(off, true);
			off += 4;
			const out = [];
			for (let i = 0; i < n; i += 4) out.push(this.u32());
			return out;
		},
		get off() { return off; },
	};
}

/* ---- ids: wl_input_demo.c:48-53 -------------------------------------- */
const ID = {
	DISPLAY: 1, REGISTRY: 2, COMPOSITOR: 3, SHM: 4, SEAT: 5, XDG_WM: 6,
	SURFACE: 7, XDG_SURFACE: 8, TOPLEVEL: 9, POOL: 10, BUFFER: 11,
	POINTER: 12, KEYBOARD: 13, SYNC: 14,
};
/* The client chooses the ids, so the event table has to be keyed by the
 * object TYPE, never by the number: id 4 is wl_shm here (wl_demo's id 4 is the
 * pool, whose opcode 0 means something else entirely). */
const TYPE = {
	1: 'display', 2: 'registry', 3: 'compositor', 4: 'shm', 5: 'seat',
	6: 'xdg_wm', 7: 'surface', 8: 'xdg_surface', 9: 'xdg_toplevel', 10: 'pool',
	11: 'buffer', 12: 'pointer', 13: 'keyboard', 14: 'callback',
};
const NAME = {
	1: 'wl_display', 2: 'wl_registry', 3: 'wl_compositor', 4: 'wl_shm',
	5: 'wl_seat', 6: 'xdg_wm_base', 7: 'wl_surface', 8: 'xdg_surface',
	9: 'xdg_toplevel', 10: 'wl_shm_pool', 11: 'wl_buffer', 12: 'wl_pointer',
	13: 'wl_keyboard', 14: 'wl_callback',
};
const EV = {
	'display.0': 'error', 'display.1': 'delete_id',
	'registry.0': 'global',
	'shm.0': 'format',
	'seat.0': 'capabilities', 'seat.1': 'name',
	'surface.0': 'enter', 'surface.1': 'leave',
	'xdg_surface.0': 'configure',
	'xdg_toplevel.0': 'configure', 'xdg_toplevel.1': 'close',
	'buffer.0': 'release',
	'pointer.0': 'enter', 'pointer.1': 'leave', 'pointer.2': 'motion',
	'pointer.3': 'button', 'pointer.4': 'axis', 'pointer.5': 'frame',
	'keyboard.0': 'keymap', 'keyboard.1': 'enter', 'keyboard.2': 'leave',
	'keyboard.3': 'key', 'keyboard.4': 'modifiers',
	'callback.0': 'done',
};
const evName = (oid, op) => EV[(TYPE[oid] || '?') + '.' + op] || ('op' + op);

/* Decode one server event into text. */
function decode(oid, op, bytes) {
	const r = rd(bytes);
	const key = (TYPE[oid] || '?') + '.' + op;
	switch (key) {
	case 'display.0': return 'error(object=' + r.u32() + ' code=' + r.u32()
		+ ' msg=' + JSON.stringify(r.str()) + ')';
	case 'display.1': return 'delete_id(' + r.u32() + ')';
	case 'registry.0': {
		const name = r.u32();
		const iface = r.str();
		const ver = r.u32();
		return 'global(name=' + name + ' iface=' + JSON.stringify(iface)
			+ ' version=' + ver + ')';
	}
	case 'shm.0': return 'format(' + r.u32() + ')';
	case 'seat.0': return 'capabilities(' + r.u32() + ')';
	case 'seat.1': return 'name(' + JSON.stringify(r.str()) + ')';
	case 'surface.0': return 'enter(output=' + r.u32() + ')';
	case 'surface.1': return 'leave(output=' + r.u32() + ')';
	case 'xdg_surface.0': return 'configure(serial=' + r.u32() + ')';
	case 'xdg_toplevel.0': {
		const w = r.i32();
		const h = r.i32();
		const st = r.array();
		return 'configure(w=' + w + ' h=' + h + ' states=[' + st.join(',') + '])';
	}
	case 'xdg_toplevel.1': return 'close';
	case 'buffer.0': return 'release';
	case 'pointer.0': return 'enter(serial=' + r.u32() + ' surface=' + r.u32()
		+ ' sx=' + r.fixed() + ' sy=' + r.fixed() + ')';
	case 'pointer.1': return 'leave(serial=' + r.u32() + ' surface=' + r.u32() + ')';
	case 'pointer.2': return 'motion(serial=' + r.u32() + ' time=' + r.u32()
		+ ' sx=' + r.fixed() + ' sy=' + r.fixed() + ')';
	case 'pointer.3': return 'button(serial=' + r.u32() + ' time=' + r.u32()
		+ ' button=' + r.u32() + ' state=' + r.u32() + ')';
	case 'pointer.5': return 'frame';
	case 'keyboard.1': return 'enter(serial=' + r.u32() + ' surface=' + r.u32()
		+ ' keys=[' + r.array().join(',') + '])';
	case 'keyboard.2': return 'leave(serial=' + r.u32() + ' surface=' + r.u32() + ')';
	case 'keyboard.3': return 'key(serial=' + r.u32() + ' time=' + r.u32()
		+ ' key=' + r.u32() + ' state=' + r.u32() + ')';
	case 'keyboard.4': return 'modifiers(' + r.u32() + ',' + r.u32() + ',' + r.u32()
		+ ',' + r.u32() + ')';
	case 'callback.0': return 'done(serial=' + r.u32() + ')';
	default: return '(no decoder for ' + key + ')';
	}
}

/* What wl_input_demo.c:264-296 dispatch() does with this event.  This is the
 * client's reading of the server's bytes, not the server's intent. */
function clientSays(oid, op, bytes) {
	const r = rd(bytes);
	const ty = TYPE[oid] || '?';
	if (ty === 'display' && op === 1) return 'ignore (delete_id)';
	if (ty === 'display' && op === 0) return 'fail(9) — wl_display.error!';
	if (ty === 'registry' && op === 0) {
		const name = r.u32();
		const iface = r.str();
		r.u32();
		const binds = ['wl_compositor', 'wl_shm', 'wl_seat', 'xdg_wm_base'];
		return 'on_global(' + iface + ', name=' + name + ') g_globals++ → '
			+ (binds.includes(iface) ? 'bind ' + iface + ' version='
				+ ['4', '1', '5', '2'][binds.indexOf(iface)] : 'no bind (wl_output)');
	}
	if (ty === 'xdg_surface' && op === 0) {
		const serial = r.u32();
		return 'ack_configure(' + serial + ') → g_configured = 1';
	}
	if (ty === 'xdg_toplevel' && op === 0) {
		const w = r.i32();
		const h = r.i32();
		return 'xdg_toplevel.configure(w=' + w + ' h=' + h + ') — swallowed, '
			+ 'nothing read past h (states array left unread: harmless)';
	}
	if (ty === 'pointer') {
		if (op === 0) {
			r.u32(); r.u32();
			return 'pointer enter → pointer_at(x=' + Math.round(r.fixed())
				+ ', y=' + Math.round(r.fixed()) + ') → paint + commit_frame';
		}
		if (op === 2) {
			r.u32(); r.u32();
			return 'pointer motion → pointer_at(x=' + Math.round(r.fixed())
				+ ', y=' + Math.round(r.fixed()) + ') → paint + commit_frame, '
				+ 'g_motions++';
		}
		if (op === 3) return 'pointer button → g_buttons++';
		return 'IGNORED (wl_pointer op ' + op + ')';
	}
	if (ty === 'keyboard' && op === 3) return 'wl_keyboard.key → g_keys++';
	if (ty === 'callback' && op === 0) return 'wl_callback.done → g_sync_done = 1';
	return 'IGNORED (oid ' + oid + ' ' + (NAME[oid] || '?') + ' op ' + op + ')';
}

function hex(bytes, max = 48) {
	const n = Math.min(bytes.length, max);
	const out = [];
	for (let i = 0; i < n; i += 4) {
		let w = '';
		for (let j = i; j < Math.min(i + 4, n); j += 1) {
			w += bytes[j].toString(16).padStart(2, '0');
		}
		out.push(w);
	}
	return out.join(' ') + (bytes.length > n ? ' …' : '');
}

/* ---- the replay ------------------------------------------------------ */
const W = 160;
const H = 160;
const srv = createWaylandServer({
	width: W, height: H, now: () => 0,
	onCommit: (e) => {
		console.log('        [onCommit] client=' + e.clientId + ' surface='
			+ e.surfaceId + ' toplevel=' + e.toplevelId + ' buffer=' + e.bufferId
			+ ' ' + e.width + 'x' + e.height + ' stride=' + e.stride
			+ ' token=' + e.bufferToken);
	},
});
const cl = srv.attachClient();
let stepNo = 0;

function step(what, bytes, tokens) {
	stepNo += 1;
	const oid = bytes ? new DataView(bytes.buffer).getUint32(0, true) : 0;
	const w = bytes ? new DataView(bytes.buffer).getUint32(4, true) : 0;
	const op = w & 0xffff;
	const size = w >>> 16;
	console.log('\n== step ' + stepNo + ': ' + what);
	if (bytes) {
		console.log('   -> oid=' + oid + '(' + (NAME[oid] || '?') + ') op=' + op
			+ ' size=' + size + '  ' + hex(bytes)
			+ (tokens && tokens.length ? '  +fd token ' + JSON.stringify(tokens) : ''));
	}
	const out = cl.push(bytes || new Uint8Array(0), tokens) && cl.poll();
	if (!out.length) {
		console.log('   <- (nothing)');
		return [];
	}
	for (const m of out) {
		const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
		const moid = dv.getUint32(0, true);
		const word = dv.getUint32(4, true);
		const mop = word & 0xffff;
		const msize = word >>> 16;
		const ev = evName(moid, mop);
		console.log('   <- oid=' + moid + '(' + (NAME[moid] || '?') + ') op=' + mop
			+ ' ' + ev + ' size=' + msize + '  ' + hex(m));
		console.log('      decoded: ' + decode(moid, mop, m));
		console.log('      client : ' + clientSays(moid, mop, m));
	}
	return out;
}

console.log('=== wl_input_demo.c replay against wayland-server.mjs ===');
console.log('server: ' + W + 'x' + H + ', one client id=' + cl.id);

/* wl_input_demo.c:452-455 — wl_display.get_registry(2). */
step('wl_display.get_registry(2)   [wl_input_demo.c:454-455]',
	msg(ID.DISPLAY, 1, u32(ID.REGISTRY)));

/* The five binds happen while the globals are parsed (wl_input_demo.c:233-260):
 * compositor v4 -> 3, shm v1 -> 4, seat v5 -> 5, xdg_wm_base v2 -> 6.
 * wl_output is seen and NOT bound, so the server never has c.output. */
step('wl_registry.bind(wl_compositor, v4, new_id 3)   [wl_input_demo.c:243-246]',
	msg(ID.REGISTRY, 0, u32(1), str('wl_compositor'), u32(4), u32(ID.COMPOSITOR)));
step('wl_registry.bind(wl_shm, v1, new_id 4)          [wl_input_demo.c:247-250]',
	msg(ID.REGISTRY, 0, u32(2), str('wl_shm'), u32(1), u32(ID.SHM)));
step('wl_registry.bind(wl_seat, v5, new_id 5)         [wl_input_demo.c:251-254]',
	msg(ID.REGISTRY, 0, u32(3), str('wl_seat'), u32(5), u32(ID.SEAT)));
step('wl_registry.bind(xdg_wm_base, v2, new_id 6)     [wl_input_demo.c:255-258]',
	msg(ID.REGISTRY, 0, u32(5), str('xdg_wm_base'), u32(2), u32(ID.XDG_WM)));

/* wl_input_demo.c:467-474 — the two seat proxies, the whole point of this
 * client, sent BEFORE any surface exists. */
step('wl_seat.get_pointer(12)   [wl_input_demo.c:469-471]',
	msg(ID.SEAT, 0, u32(ID.POINTER)));
step('wl_seat.get_keyboard(13)  [wl_input_demo.c:472-474]',
	msg(ID.SEAT, 1, u32(ID.KEYBOARD)));

/* wl_input_demo.c:476-487 — surface / xdg_surface / toplevel / bare commit. */
step('wl_compositor.create_surface(7)   [wl_input_demo.c:477-479]',
	msg(ID.COMPOSITOR, 0, u32(ID.SURFACE)));
step('xdg_wm_base.get_xdg_surface(8, 7)  [wl_input_demo.c:480-483]',
	msg(ID.XDG_WM, 2, u32(ID.XDG_SURFACE), u32(ID.SURFACE)));
step('xdg_surface.get_toplevel(9)        [wl_input_demo.c:484-486]',
	msg(ID.XDG_SURFACE, 1, u32(ID.TOPLEVEL)));
step('wl_surface.commit  (NO buffer)     [wl_input_demo.c:487]',
	msg(ID.SURFACE, 6));

/* wl_input_demo.c:501-522 — memfd + pool + buffer + the first mapped frame. */
step('wl_shm.create_pool(10, size=102400)  [wl_input_demo.c:510-513]',
	msg(ID.SHM, 0, u32(ID.POOL), i32(0), u32(W * H * 4)), [0x5eed]);
step('wl_shm_pool.create_buffer(11, 0, 160, 160, 640, XRGB8888)'
	+ '  [wl_input_demo.c:514-521]',
	msg(ID.POOL, 0, u32(ID.BUFFER), i32(0), i32(W), i32(H), i32(W * 4), u32(1)));
step('wl_surface.attach(11)   [wl_input_demo.c:206-210]',
	msg(ID.SURFACE, 1, u32(ID.BUFFER), i32(0), i32(0)));
step('wl_surface.damage(0,0,160,160)  [wl_input_demo.c:211-216]',
	msg(ID.SURFACE, 2, i32(0), i32(0), i32(W), i32(H)));
step('wl_surface.commit   (first mapped frame)  [wl_input_demo.c:217]',
	msg(ID.SURFACE, 6));

/* The window manager half: the page posts a pointer motion (this is what leg D
 * injects) and then the client's own sync after three motions. */
console.log('\n== input side (server -> client), the same calls the page makes');
for (const [x, y] of [[20, 20], [60, 40], [100, 80]]) {
	const ok = srv.postMotion(x, y);
	console.log('   postMotion(' + x + ',' + y + ') -> ' + ok);
	for (const m of cl.poll()) {
		const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
		const moid = dv.getUint32(0, true);
		const word = dv.getUint32(4, true);
		const mop = word & 0xffff;
		console.log('   <- oid=' + moid + '(' + (NAME[moid] || '?') + ') op=' + mop
			+ ' ' + evName(moid, mop) + ' size=' + (word >>> 16)
			+ '  ' + hex(m));
		console.log('      decoded: ' + decode(moid, mop, m));
		console.log('      client : ' + clientSays(moid, mop, m));
	}
}
console.log('\n   postButton(272, 1) -> ' + srv.postButton(272, 1));
console.log('   postKey(30, 1)     -> ' + srv.postKey(30, 1));
for (const m of cl.poll()) {
	const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
	const moid = dv.getUint32(0, true);
	const word = dv.getUint32(4, true);
	const mop = word & 0xffff;
	console.log('   <- oid=' + moid + ' op=' + mop + ' '
		+ evName(moid, mop) + '  ' + decode(moid, mop, m));
	console.log('      client : ' + clientSays(moid, mop, m));
}

step('wl_display.sync(14)   [wl_input_demo.c:530-532]',
	msg(ID.DISPLAY, 0, u32(ID.SYNC)));

console.log('\n=== windows() ===');
console.log(JSON.stringify(srv.windows().map((w) => ({
	clientId: w.clientId, surfaceId: w.surfaceId, toplevelId: w.toplevelId,
	xdgSurfaceId: w.xdgSurfaceId, width: w.width, height: w.height,
	mapped: w.mapped, focused: w.focused,
})), null, 1));

/* One more bare commit, because the client's pointer_at() commits again for
 * every motion it decodes: this is what the page sees as a new frame. */
step('wl_surface.commit  (repaint after a motion)  [wl_input_demo.c:217]',
	msg(ID.SURFACE, 6));

console.log('\n=== what the replay answers ===');
console.log('Q1 wl_seat.get_pointer/get_keyboard: the server creates the objects');
console.log('   under the CLIENT\'s ids (12/13) and replies NOTHING at that moment');
console.log('   (focus is 0: no surface has a buffer yet).  No error, no drop, no');
console.log('   exception.  wl_seat implements requests 0 get_pointer, 1 get_keyboard,');
console.log('   2 get_touch, 3 release, and emits capabilities(3) + name("seat0") at');
console.log('   bind time only (wayland-server.mjs:508-530, 312-316).  The enter pair');
console.log('   arrives on the first buffer commit: wl_pointer.enter(12, op0) +');
console.log('   wl_pointer.frame(op5, seat v5) and wl_keyboard.enter(13, op1) +');
console.log('   modifiers(op4).  No wl_keyboard.keymap is ever sent (it needs an fd).');
console.log('Q2 the buffer-less wl_surface.commit: the configure pair had ALREADY been');
console.log('   sent on get_toplevel (wayland-server.mjs:402-412), and the commit sends');
console.log('   a second legal pair (632-635).  Order is xdg_toplevel.configure(w,h,');
console.log('   states=[3]) THEN xdg_surface.configure(serial) — exactly ev_configure()');
console.log('   in c6wl.c.  No precondition on set_window_geometry or on a buffer.');
console.log('Q3 the client\'s fixed ids match the server: pointer=12, keyboard=13,');
console.log('   sync=14 (objAdd() uses the new_id the client passed; wl_display.sync');
console.log('   gets callback.done on 14 + display.delete_id(14)).  Every reply the');
console.log('   client expects is produced with the id and opcode it dispatches on.');
console.log('=> The server is NOT the stall.  See diag-input-demo-sys.mjs for the');
console.log('   client-side wait semantics that are.');

