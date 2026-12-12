#!/usr/bin/env node
/*
 * check-wayland-server-node.mjs — the transport-free Wayland server core.
 *
 * `web/x64-alpine/web/wayland-server.mjs` is the JS half of the c6wl split: the
 * C compositor (`user/c6wl/c6wl.c`) keeps the socket, the mmap and the fb; the
 * protocol state machine lives here so the page can drive it from a Worker and
 * the Node suites can drive it with a scripted byte stream.  The module owns
 * NO socket, NO fd and NO pixels: `push()` takes client bytes in, `poll()`
 * hands server bytes out.
 *
 * The stream below is the wl_demo stream (`tests/linux/wl_demo.c`, grepped, not
 * copied): get_registry -> 5 globals -> bind compositor/shm/seat/output/
 * xdg_wm_base -> get_pointer/get_keyboard -> create_surface -> get_xdg_surface
 * -> get_toplevel -> configure pair -> ack -> create_pool(fd) -> create_buffer
 * -> attach/damage/frame/commit -> frame done -> sync -> done.
 *
 * WHAT IS GATED (no adapter boot, no browser, no guest):
 *
 *   1. wire encoding: header is `u32 oid, u32 (size<<16)|opcode`, size counts
 *      the 8-byte header, strings carry their NUL in the length and pad to 4 —
 *      the bug class that made Chrome bind nothing in G5 (see c6wl.c put_str);
 *   2. registry: exactly the five globals of wire.h names 1..5, in order, with
 *      c6wl's interface versions, and bind() creating the bound object under
 *      the id the CLIENT chose (3,4,5,6,7 — libwayland's allocator, which is
 *      what "allocate ids from 3 ascending" means on the wire);
 *   3. xdg-shell ordering: toplevel.configure (w,h,states) BEFORE
 *      xdg_surface.configure (serial) — the pair order xdg-shell requires and
 *      c6wl.c ev_configure() implements; the serial must change per configure
 *      and ack_configure must be accepted;
 *   4. commit: initial configure only on the first commit, frame callback ->
 *      callback.done + display.delete_id, and the attached buffer released on
 *      the NEXT commit (never on the commit that handed it over);
 *   5. input: enter on the first mapped surface, then postMotion/postButton/
 *      postKey reach that surface's client with 16.16 fixed coordinates and a
 *      pointer.frame; postResize re-configures every toplevel;
 *   6. two clients are two id namespaces and two queues: nothing leaks.
 *
 * Run: node web/x64-alpine/tests/check-wayland-server-node.mjs
 */
import { createWaylandServer } from '../web/wayland-server.mjs';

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

/* ---- a tiny Wayland writer (client -> server) ------------------------ */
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
function fixed(v) {
	return i32(Math.round(v * 65536));
}
/* Wayland string: u32 length INCLUDING the trailing NUL, the bytes, the NUL,
 * then zero padding to a 4-byte boundary (c6wl.c put_str, G5's bug). */
function str(s) {
	const bytes = TE.encode(s);
	const n = bytes.length + 1;
	const pad = (4 - (n & 3)) & 3;
	const out = new Uint8Array(4 + n + pad);
	new DataView(out.buffer).setUint32(0, n, true);
	out.set(bytes, 4);
	return out;
}
function cat(parts) {
	let n = 0;
	for (const p of parts) n += p.length;
	const out = new Uint8Array(n);
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out;
}
function msg(oid, opcode, ...parts) {
	const body = cat(parts);
	const total = 8 + body.length;
	const out = new Uint8Array(total);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, oid >>> 0, true);
	dv.setUint32(4, (((total & 0xffff) << 16) | (opcode & 0xffff)) >>> 0, true);
	out.set(body, 8);
	return out;
}

/* ---- a tiny Wayland reader (server -> client) ------------------------ */
class Rx {
	constructor(bytes) {
		this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.n = bytes.byteLength;
		this.off = 0;
	}
	u32() {
		const v = this.dv.getUint32(this.off, true);
		this.off += 4;
		return v;
	}
	i32() {
		const v = this.dv.getInt32(this.off, true);
		this.off += 4;
		return v;
	}
	fixed() {
		return this.i32() / 65536;
	}
	str() {
		const n = this.u32();
		const start = this.off;
		this.off += (n + 3) & ~3;
		let end = start + n;
		if (n > 0 && this.dv.getUint8(end - 1) === 0) end -= 1;
		const out = new Uint8Array(this.dv.buffer, this.dv.byteOffset + start, end - start);
		return new TextDecoder().decode(out);
	}
	array() {
		const bytes = this.u32();
		const out = [];
		for (let i = 0; i < bytes; i += 4) out.push(this.u32());
		return out;
	}
	get left() {
		return this.n - this.off;
	}
}
function decode(entry) {
	const rx = new Rx(entry.bytes);
	const oid = rx.u32();
	const word = rx.u32();
	const size = word >>> 16;
	const opcode = word & 0xffff;
	if (size !== entry.bytes.byteLength) {
		throw new Error('message size ' + size + ' != ' + entry.bytes.byteLength +
			' bytes on the wire');
	}
	if (size < 8 || (size & 3) !== 0) throw new Error('bad message size ' + size);
	return { oid, opcode, size, body: rx, bytes: entry.bytes };
}
function drain(client) {
	return client.poll().map(decode);
}
function show(ev) {
	return ev.map((e) => e.oid + '.' + e.opcode).join(' ');
}
/* The one shape we assert over and over: "these exact (oid, opcode) pairs". */
function eqWire(label, ev, want) {
	const got = ev.map((e) => e.oid + '.' + e.opcode);
	return check(label, got.join(' ') === want.join(' '),
		'got [' + got.join(' ') + '], want [' + want.join(' ') + ']');
}

const GLOBALS = [
	[1, 'wl_compositor', 4],
	[2, 'wl_shm', 1],
	[3, 'wl_seat', 5],
	[4, 'wl_output', 3],
	[5, 'xdg_wm_base', 2],
];
function bindMsg(name, iface, version, newId) {
	return msg(2, 0, u32(name), str(iface), u32(version), u32(newId));
}

/* ---- 0. the module is standalone: no adapter, no worker, no DOM ------ */
const server = createWaylandServer({ width: 800, height: 600 });
check('0: createWaylandServer() returns the transport-free API', !!server &&
	typeof server.attachClient === 'function' &&
	typeof server.postMotion === 'function' &&
	typeof server.postKey === 'function' &&
	typeof server.postResize === 'function');

const c1 = server.attachClient();
check('0: attachClient() gives an id and push/poll', !!c1 &&
	typeof c1.id === 'number' && typeof c1.push === 'function' &&
	typeof c1.poll === 'function');
eq('0: the first client id is 1', c1.id, 1);
eq('0: a fresh client has nothing to say yet', drain(c1).length, 0);

/* ---- 1. registry: five globals, wire.h names 1..5 ------------------- */
c1.push(msg(1, 1, u32(2)));			/* wl_display.get_registry(new_id=2) */
let ev = drain(c1);
eq('1: get_registry replies with exactly 5 globals', ev.length, GLOBALS.length);
eqWire('1: all five arrive on the registry object as registry.global(0)',
	ev, GLOBALS.map(() => '2.0'));
{
	let allOk = true;
	const seen = [];
	for (let i = 0; i < ev.length; i++) {
		const name = ev[i].body.u32();
		const iface = ev[i].body.str();
		const version = ev[i].body.u32();
		seen.push(name + ':' + iface + ':' + version);
		if (name !== GLOBALS[i][0] || iface !== GLOBALS[i][1] ||
			version !== GLOBALS[i][2]) allOk = false;
		if (ev[i].body.left !== 0) allOk = false;
	}
	check('1: names 1..5 with c6wl\'s interface versions, no trailing bytes',
		allOk, seen.join(' '));
	/* "wl_shm" is 6 chars: length 7 (NUL included), 1 byte of padding, so the
	 * global is 8 header + 4 name + (4 + 8) string + 4 version = 28 bytes.  A
	 * length that omitted the NUL would be 4 bytes short (c6wl.c put_str). */
	const dv = new DataView(ev[1].bytes.buffer, ev[1].bytes.byteOffset,
		ev[1].bytes.byteLength);
	eq('1: the string length includes the NUL (G5 bug)', dv.getUint32(12, true), 7);
	eq('1: ... and the padded global is 28 bytes', ev[1].size, 28);
}

/* ---- 2. bind: client-chosen ids, c6wl's bind-time events ------------ */
c1.push(bindMsg(1, 'wl_compositor', 4, 3));
eq('2: binding wl_compositor replies nothing', drain(c1).length, 0);

c1.push(bindMsg(2, 'wl_shm', 1, 4));
ev = drain(c1);
eqWire('2: wl_shm advertises ARGB8888 then XRGB8888', ev, ['4.0', '4.0']);
eq('2: ... ARGB8888 is format 0', ev[0].body.u32(), 0);
eq('2: ... XRGB8888 is format 1', ev[1].body.u32(), 1);

c1.push(bindMsg(3, 'wl_seat', 5, 5));
ev = drain(c1);
eqWire('2: wl_seat sends capabilities + name', ev, ['5.0', '5.1']);
eq('2: ... capabilities = pointer|keyboard', ev[0].body.u32(), 3);
eq('2: ... seat name is seat0', ev[1].body.str(), 'seat0');

c1.push(bindMsg(4, 'wl_output', 3, 6));
ev = drain(c1);
eqWire('2: wl_output sends geometry, mode, done', ev, ['6.0', '6.1', '6.2']);
{
	const rx = ev[0].body;
	const geom = [rx.i32(), rx.i32(), rx.i32(), rx.i32(), rx.i32(),
		rx.str(), rx.str(), rx.i32()];
	check('2: ... geometry carries the server size', geom[2] === 800 && geom[3] === 600,
		geom.join(','));
	eq('2: ... mode is CURRENT with the same size', ev[1].body.u32(), 1);
}

c1.push(bindMsg(5, 'xdg_wm_base', 2, 7));
eq('2: binding xdg_wm_base replies nothing', drain(c1).length, 0);

/* ---- 3. seat: pointer + keyboard objects ---------------------------- */
c1.push(msg(5, 0, u32(14)));			/* wl_seat.get_pointer(new_id=14) */
eq('3: get_pointer before any surface maps sends no enter', drain(c1).length, 0);
c1.push(msg(5, 1, u32(15)));			/* wl_seat.get_keyboard(new_id=15) */
eq('3: get_keyboard before any surface maps sends no enter', drain(c1).length, 0);

/* ---- 4. surface / xdg_surface / toplevel --------------------------- */
c1.push(msg(3, 0, u32(8)));			/* wl_compositor.create_surface(new_id=8) */
ev = drain(c1);
eqWire('4: create_surface enters the bound output', ev, ['8.0']);
eq('4: ... wl_surface.enter names output 6', ev[0].body.u32(), 6);

c1.push(msg(7, 2, u32(9), u32(8)));		/* xdg_wm_base.get_xdg_surface(9, 8) */
eq('4: get_xdg_surface replies nothing', drain(c1).length, 0);

c1.push(msg(9, 1, u32(10)));			/* xdg_surface.get_toplevel(new_id=10) */
ev = drain(c1);
eqWire('4: get_toplevel configures toplevel FIRST, then the surface',
	ev, ['10.0', '9.0']);
{
	const tl = ev[0].body;
	const w = tl.i32();
	const h = tl.i32();
	const states = tl.array();
	check('4: toplevel.configure carries the server size', w === 800 && h === 600,
		w + 'x' + h);
	check('4: toplevel.configure carries an ACTIVATED state',
		states.includes(3), JSON.stringify(states));
	eq('4: toplevel.configure has no trailing bytes', tl.left, 0);
}
const firstSerial = ev[1].body.u32();
check('4: xdg_surface.configure carries a non-zero serial', firstSerial > 0,
	'serial ' + firstSerial);

c1.push(msg(9, 4, u32(firstSerial)));		/* ack_configure(serial) */
eq('4: ack_configure replies nothing', drain(c1).length, 0);

/* The initial configure xdg-shell allows after the first commit. */
c1.push(msg(8, 6));				/* wl_surface.commit (buffer-less) */
ev = drain(c1);
eqWire('4: the first commit re-configures (toplevel, then surface)',
	ev, ['10.0', '9.0']);
const secondSerial = ev[1].body.u32();
check('4: the second configure serial moved on', secondSerial > firstSerial,
	firstSerial + ' -> ' + secondSerial);
c1.push(msg(9, 4, u32(secondSerial)));
eq('4: the second ack_configure replies nothing', drain(c1).length, 0);

/* ---- 5. shm pool + buffer, with the fd arriving out of band -------- */
c1.push(msg(4, 0, u32(11), u32(0), u32(800 * 600 * 4)), [0x5eed]);
eq('5: create_pool consumes the pushed fd and replies nothing',
	drain(c1).length, 0);
c1.push(msg(11, 0, u32(12), u32(0), u32(800), u32(600), u32(3200), u32(1)));
eq('5: create_buffer replies nothing', drain(c1).length, 0);

/* ---- 6. attach / damage / frame / commit --------------------------- */
c1.push(msg(8, 1, u32(12), u32(0), u32(0)));	/* attach(buffer 12) */
c1.push(msg(8, 2, u32(0), u32(0), u32(800), u32(600)));	/* damage */
c1.push(msg(8, 3, u32(13)));			/* frame(new_id=13) */
eq('6: attach/damage/frame are silent until commit', drain(c1).length, 0);

c1.push(msg(8, 6));				/* commit: the first real frame */
ev = drain(c1);
eqWire('6: the first commit enters pointer+keyboard, then completes the callback',
	ev, ['14.0', '14.5', '15.1', '15.4', '13.0', '1.1']);
{
	const pe = ev[0].body;
	const pserial = pe.u32();
	const psurf = pe.u32();
	const px = pe.fixed();
	const py = pe.fixed();
	check('6: pointer.enter names the mapped surface', psurf === 8, 'surface ' + psurf);
	check('6: pointer.enter carries a serial and 16.16 coordinates',
		pserial > 0 && px === 0 && py === 0, pserial + ' ' + px + ',' + py);
	eq('6: pointer.enter is followed by pointer.frame', ev[1].oid, 14);
	eq('6: pointer.frame has no arguments', ev[1].size, 8);
	const ke = ev[2].body;
	check('6: keyboard.enter names the same surface', ke.u32() > 0 && ke.u32() === 8,
		'oid ' + ev[2].oid);
	eq('6: keyboard.enter carries an empty keys array', ke.array().length, 0);
	eq('6: keyboard.modifiers follows enter', ev[3].oid, 15);
	eq('6: keyboard.modifiers has depressed/latched/locked/group',
		[ev[3].body.u32(), ev[3].body.u32(), ev[3].body.u32(), ev[3].body.u32()]
			.join(','), '0,0,0,0');
	eq('6: callback.done goes to the frame callback object', ev[4].oid, 13);
	check('6: callback.done carries a time', ev[4].body.u32() >= 0, 'done');
	eq('6: ... and the callback id is deleted on the display', ev[5].oid, 1);
	eq('6: ... delete_id names the callback', ev[5].body.u32(), 13);
}
check('6: the buffer is NOT released on the commit that handed it over',
	!ev.some((e) => e.oid === 12), show(ev));

/* ---- 7. the second commit releases the previous buffer ------------- */
c1.push(msg(8, 1, u32(12), u32(0), u32(0)));
c1.push(msg(8, 3, u32(16)));
c1.push(msg(8, 6));
ev = drain(c1);
eqWire('7: the next commit releases the buffer, then completes the new callback',
	ev, ['12.0', '16.0', '1.1']);
eq('7: wl_buffer.release has no arguments', ev[0].size, 8);
eq('7: ... and delete_id names callback 16', ev[2].body.u32(), 16);

/* ---- 8. input posting reaches the focused surface's client --------- */
check('8: postMotion(x, y) reports that it delivered', server.postMotion(40.5, 10.25) === true);
ev = drain(c1);
eqWire('8: postMotion sends pointer.motion + pointer.frame', ev, ['14.2', '14.5']);
{
	const m = ev[0].body;
	const serial = m.u32();
	m.u32();					/* time */
	/* Evidence for touching the oracle (assertion unchanged): the detail
	 * argument used to call m.fixed() a THIRD time.  wl_pointer.motion here is
	 * serial, time, x, y = 24 wire bytes (c6wl.c:1202-1207), so that read ran
	 * past the end of the message and the harness died with a RangeError
	 * instead of reporting a verdict.  The two coordinates are read exactly
	 * once, in the same order, into locals that the detail then prints. */
	const mx = m.fixed();
	const my = m.fixed();
	check('8: pointer.motion encodes x/y as 16.16 fixed',
		serial > 0 && mx === 40.5 && my === 10.25,
		serial + ' ' + mx + ',' + my);
}
check('8: postMotion(clientId, x, y) also delivers',
	server.postMotion(c1.id, 1, 2) === true);
ev = drain(c1);
eqWire('8: ... to the named client too', ev, ['14.2', '14.5']);

check('8: postButton(button, state) delivers', server.postButton(272, 1) === true);
ev = drain(c1);
eqWire('8: postButton sends pointer.button + pointer.frame', ev, ['14.3', '14.5']);
{
	const b = ev[0].body;
	const serial = b.u32();
	b.u32();					/* time */
	const button = b.u32();
	const state = b.u32();
	check('8: pointer.button carries BTN_LEFT and pressed=1',
		serial > 0 && button === 272 && state === 1, button + '/' + state);
}
c1.push(msg(8, 1, u32(12), u32(0), u32(0)));
c1.push(msg(8, 3, u32(17)));
c1.push(msg(8, 6));
drain(c1);					/* flush the buffer release / done */

check('8: postKey(key, state) delivers', server.postKey(30, 1) === true);
ev = drain(c1);
eqWire('8: postKey sends keyboard.key', ev, ['15.3']);
{
	const k = ev[0].body;
	const serial = k.u32();
	k.u32();					/* time */
	check('8: keyboard.key carries the evdev keycode and pressed=1',
		serial > 0 && k.u32() === 30 && k.u32() === 1, 'key');
}

/* ---- 9. postResize re-configures every toplevel -------------------- */
check('9: postResize(1024, 768) re-configures', server.postResize(1024, 768) === true);
ev = drain(c1);
eqWire('9: postResize sends the configure pair', ev, ['10.0', '9.0']);
{
	const tl = ev[0].body;
	const w = tl.i32();
	const h = tl.i32();
	check('9: ... with the new size', w === 1024 && h === 768, w + 'x' + h);
	/* Same harness bug as check 8's motion detail: the diagnostic read the
	 * body a second time.  xdg_surface.configure is one u32 — the serial
	 * (c6wl.c:371-374) — so 12 wire bytes; a re-read runs off the end.  The
	 * assertion itself is untouched. */
	const cfgSerial = ev[1].body.u32();
	check('9: ... and a fresh serial', cfgSerial > secondSerial,
		cfgSerial + ' > ' + secondSerial);
}

/* ---- 10. sync, destroy and delete_id ------------------------------- */
c1.push(msg(1, 0, u32(20)));			/* wl_display.sync(new_id=20) */
ev = drain(c1);
eqWire('10: sync completes immediately (done + delete_id)', ev, ['20.0', '1.1']);
eq('10: ... delete_id names the sync callback', ev[1].body.u32(), 20);

c1.push(msg(12, 0));				/* wl_buffer.destroy */
ev = drain(c1);
eqWire('10: buffer.destroy replies delete_id', ev, ['1.1']);
eq('10: ... naming the buffer', ev[0].body.u32(), 12);

/* ---- 11. two clients are two namespaces and two queues ------------ */
const c2 = server.attachClient();
eq('11: the second client gets id 2', c2.id, 2);
c2.push(msg(1, 1, u32(2)));
const ev2 = drain(c2);
eq('11: client 2 gets its own five globals', ev2.length, 5);
eq('11: ... and client 1 hears nothing about it', drain(c1).length, 0);
/* Client 2 reuses id 3 for its own compositor: id spaces are per client. */
c2.push(bindMsg(1, 'wl_compositor', 4, 3));
eq('11: per-client id 3 binds fine for client 2', drain(c2).length, 0);
eq('11: client 1 is still silent', drain(c1).length, 0);

/* ---- 12. garbage is ignored, not fatal ---------------------------- */
const c3 = server.attachClient();
eq('12: the third client gets id 3', c3.id, 3);
{
	const syncMsg = msg(1, 0, u32(30));
	c3.push(syncMsg.subarray(0, 5));
	eq('12: a partial message is buffered, not parsed', drain(c3).length, 0);
	c3.push(syncMsg.subarray(5));
	ev = drain(c3);
	eqWire('12: ... and completes when the rest arrives', ev, ['30.0', '1.1']);
}
c3.push(msg(99, 0, u32(0)));			/* unknown object id */
eq('12: a request on an unknown object is ignored', drain(c3).length, 0);
c3.push(cat([msg(1, 0, u32(31)), msg(1, 0, u32(32))]));
ev = drain(c3);
eqWire('12: two messages in one push are both dispatched', ev,
	['31.0', '1.1', '32.0', '1.1']);

/* ---- verdict ------------------------------------------------------ */
console.log('');
if (failures) {
	console.log('FAIL: wayland-server (' + failures + ' failing check'
		+ (failures === 1 ? '' : 's') + ') — the transport-free Wayland core '
		+ 'does not speak c6wl\'s wire; see the header.');
	process.exit(1);
}
console.log('PASS: wayland-server speaks the c6wl wire — 5 globals, bind ids, '
	+ 'toplevel-configure-before-surface-configure, deferred buffer release, '
	+ 'frame done + delete_id, and posted input reaching the mapped surface.');
