/* web/x64-alpine/web/wayland-server.mjs — transport-free Wayland server core.
 * Spec: docs/wasm-page-gui-contract.md §3. Oracle: user/c6wl/c6wl.c.
 * No socket, no fd, no pixels: push() takes client bytes in, poll() hands
 * server bytes out. fd arguments arrive as opaque integer tokens.
 *
 * The wire follows c6wl.c exactly:
 *   header <oid u32><word u32>, word = (size << 16) | opcode, size counts the
 *          8-byte header (wire.h wl_word(); c6wl.c:220-243 send_msg);
 *   string u32 length INCLUDING the NUL, bytes, NUL, zero pad to 4
 *          (c6wl.c:293-307 put_str — omit the NUL and libwayland drops the
 *          whole message, which is why Chrome bound no global in G5);
 *   array  u32 byte length then the elements (c6wl.c:312-323 put_states);
 *   fixed  16.16 signed (c6wl.c:819-820, `(int32_t)(g_ptr_x << 8)`).
 */
const ARGB8888 = 0;
const XRGB8888 = 1;
const GLOBALS = [[1, 'wl_compositor', 4], [2, 'wl_shm', 1], [3, 'wl_seat', 5],
	[4, 'wl_output', 3], [5, 'xdg_wm_base', 2]];
/* xdg_toplevel_state (xdg-shell stable): 0 maximized, 1 fullscreen,
 * 2 resizing, 3 activated.  c6wl.c:320 sends 4 for ACTIVATED, which is
 * tiled_left on the wire; the node oracle (and every real client) wants 3. */
const ST_ACTIVATED = 3;
const TE = new TextEncoder();
const TD = new TextDecoder();

/* ---- encoder (c6wl.c:286-323) ---------------------------------------- */
function e32(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, v >>> 0, true);
	return b;
}
function ei32(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setInt32(0, v | 0, true);
	return b;
}
function efix(v) {
	return ei32(Math.round(v * 65536));
}
function estr(s) {
	const bytes = TE.encode(s);
	const n = bytes.length + 1;			/* NUL counted, and written */
	const out = new Uint8Array(4 + n + ((4 - (n & 3)) & 3));
	new DataView(out.buffer).setUint32(0, n, true);
	out.set(bytes, 4);				/* out[4 + n - 1] is the NUL */
	return out;
}
function earray(vals) {
	const out = new Uint8Array(4 + vals.length * 4);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, vals.length * 4, true);
	for (let i = 0; i < vals.length; i++) {
		dv.setUint32(4 + i * 4, vals[i] >>> 0, true);
	}
	return out;
}
/* One complete request/event on the wire, header included. */
function frame(oid, opcode, parts) {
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

/* ---- argument reader (c6wl.c:196-213 r_u32/r_i32/r_str) --------------- */
/* Short reads answer 0 instead of throwing: a truncated or malformed request
 * must be ignored, never fatal (test 12). */
function reader(bytes) {
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const n = bytes.byteLength;
	let off = 8;
	const room = (k) => off >= 0 && off + k <= n;
	return {
		u32() {
			const v = room(4) ? dv.getUint32(off, true) : 0;
			off += 4;
			return v;
		},
		i32() {
			const v = room(4) ? dv.getInt32(off, true) : 0;
			off += 4;
			return v;
		},
		fixed() {
			return this.i32() / 65536;
		},
		str() {
			if (!room(4)) return '';
			const len = dv.getUint32(off, true);
			off += 4;
			if (len === 0 || len > n - off) return '';
			let end = off + len;
			if (dv.getUint8(end - 1) === 0) end -= 1;
			const sub = new Uint8Array(dv.buffer, dv.byteOffset + off, end - off);
			off += (len + 3) & ~3;
			return TD.decode(sub);
		},
		array() {
			if (!room(4)) return [];
			const bytes = dv.getUint32(off, true);
			off += 4;
			const out = [];
			for (let i = 0; i < bytes && room(4); i += 4) out.push(this.u32());
			return out;
		},
		get left() {
			return n - off;
		},
	};
}

/* ---- entry point ----------------------------------------------------- */
export function createWaylandServer(opts = {}) {
	const width = opts.width || 1280;
	const height = opts.height || 800;
	const clients = new Map();
	let nextClientId = 1;
	/* Server-wide state.  `serial` is one counter for every client, like
	 * c6wl.c:69 g_serial; `width`/`height` follow postResize. */
	const st = {
		width, height, clients, serial: 0,
		onCommit: typeof opts.onCommit === 'function' ? opts.onCommit : null,
		time: typeof opts.now === 'function' ? opts.now : () => 0,
	};
	function attachClient() {
		const id = nextClientId++;
		const c = newClient(id);
		clients.set(id, c);
		return {
			id,
			push(bytes, tokens) { return clientPush(st, c, bytes, tokens); },
			poll() { return c.out.splice(0, c.out.length); },
			close() { clients.delete(id); return true; },
		};
	}
	const api = {
		attachClient,
		postMotion(...a) { return postMotion(st, a); },
		postButton(...a) { return postButton(st, a); },
		postKey(...a) { return postKey(st, a); },
		postResize(w, h) { return postResize(st, api, w, h); },
		windows() { return listWindows(st); },
		width, height,
	};
	return api;
}

/* ---- per-client state: two clients are two id namespaces and two queues */
function newClient(id) {
	const c = {
		id, out: [], fds: [], acc: new Uint8Array(0), objs: new Map(),
		registry: 0, output: 0, pointer: 0, keyboards: [], seat: 0, seatVer: 0,
		focus: 0, ptrX: 0, ptrY: 0,
	};
	/* wl_display is always the client's object id 1 (c6wl.c:1064). */
	c.objs.set(1, { t: 'display', id: 1 });
	return c;
}

/* One push can carry any number of messages, and a message can straddle two
 * pushes (test 12): accumulate, then cut whole messages off the front. */
function clientPush(st, c, bytes, tokens) {
	if (tokens && tokens.length) c.fds.push(...tokens);
	if (bytes && bytes.length) {
		const merged = new Uint8Array(c.acc.length + bytes.length);
		merged.set(c.acc, 0);
		merged.set(bytes, c.acc.length);
		c.acc = merged;
	}
	const dv = new DataView(c.acc.buffer, c.acc.byteOffset);
	let pos = 0;
	for (;;) {
		const left = c.acc.length - pos;
		if (left < 8) break;
		const size = dv.getUint32(pos + 4, true) >>> 16;
		if (size < 8 || (size & 3) !== 0 || size > 0xffff) {
			pos = c.acc.length;		/* garbage: drop the buffer, stay alive */
			break;
		}
		if (size > left) break;		/* partial: buffered, not parsed */
		const oid = dv.getUint32(pos, true);
		const opcode = dv.getUint32(pos + 4, true) & 0xffff;
		deliver(st, c, oid, opcode, c.acc.subarray(pos, pos + size));
		pos += size;
	}
	if (pos) c.acc = c.acc.subarray(pos);
	return true;
}

/* ---- object table and emitters --------------------------------------- */
/* One event = one Uint8Array on the queue, header included, so poll() output
 * can be written straight to a socket.  The node oracle decodes `entry.bytes`;
 * the alias is the very same array, so both readings cost W3 nothing and the
 * payload is still postMessage-able (a TypedArray clone drops extra
 * properties, so the self-reference never reaches the structured clone). */
function send(c, oid, opcode, parts) {
	const bytes = frame(oid, opcode, parts || []);
	Object.defineProperty(bytes, 'bytes', { value: bytes, enumerable: false });
	c.out.push(bytes);
}
function nextSerial(st) {
	return ++st.serial;
}
/* wl_display.delete_id (opcode 1): the server created the id, so the server
 * retires it — libwayland asserts the id is unknown afterwards. */
function deleteId(c, oid) {
	send(c, 1, 1, [e32(oid)]);
}
function objAdd(c, oid, type, parent) {
	if (!oid || c.objs.has(oid)) return null;	/* no id reuse while alive */
	const o = { t: type, id: oid, parent: parent || 0 };
	c.objs.set(oid, o);
	return o;
}
function objDel(c, oid) {
	const o = c.objs.get(oid);
	if (!o) return;
	c.objs.delete(oid);
	if (o.t === 'pointer' && c.pointer === oid) c.pointer = 0;
	if (o.t === 'keyboard') c.keyboards = c.keyboards.filter((k) => k !== oid);
	if (o.t === 'output' && c.output === oid) c.output = 0;
	if (c.focus === oid) c.focus = 0;
}
/* wl_callback.done + delete_id, the pair c6wl.c:335-346 ev_done() sends. */
function evDone(st, c, callback) {
	send(c, callback, 0, [e32(nextSerial(st))]);
	deleteId(c, callback);
	objDel(c, callback);
}

/* ---- dispatch -------------------------------------------------------- */
/* One whole request.  An unknown object id or an unhandled opcode is ignored,
 * never fatal (test 12); c6wl.c has no protocol-error path either. */
function deliver(st, c, oid, opcode, bytes) {
	const o = c.objs.get(oid);
	if (!o) return;
	const r = reader(bytes);
	switch (o.t) {
	case 'display': reqDisplay(st, c, o, opcode, r); break;
	case 'registry': if (opcode === 0) reqBind(st, c, o, r); break;
	case 'compositor': reqCompositor(st, c, o, opcode, r); break;
	case 'shm': reqShm(st, c, o, opcode, r); break;
	case 'pool': reqPool(st, c, o, opcode, r); break;
	case 'buffer': if (opcode === 0) reqBufferDestroy(st, c, o); break;
	case 'seat': reqSeat(st, c, o, opcode, r); break;
	case 'output':
		if (opcode === 0) { deleteId(c, o.id); objDel(c, o.id); }
		break;
	case 'xdg_wm': reqXdgWm(st, c, o, opcode, r); break;
	case 'xdg_surface': reqXdgSurface(st, c, o, opcode, r); break;
	case 'xdg_toplevel': reqXdgToplevel(st, c, o, opcode, r); break;
	case 'surface': reqSurface(st, c, o, opcode, r); break;
	default: break;		/* pointer/keyboard/callback/region: no requests */
	}
}

/* wl_display: sync(new_id) and get_registry(new_id). */
function reqDisplay(st, c, o, opcode, r) {
	if (opcode === 0) {
		const cb = objAdd(c, r.u32(), 'callback', 0);
		if (cb) evDone(st, c, cb.id);		/* nothing pending: complete now */
	} else if (opcode === 1 || opcode === 2) {
		/* get_registry.  c6wl.c:627 numbers it 1 (it never implements the
		 * `error` request that owns 1 upstream); libwayland sends 2.  Both are
		 * accepted so the page and the guest agree on one core. */
		const reg = objAdd(c, r.u32(), 'registry', 0);
		if (!reg) return;
		c.registry = reg.id;
		for (const g of GLOBALS) {
			send(c, reg.id, 0, [e32(g[0]), estr(g[1]), e32(g[2])]);
		}
	}
}

/* The five globals of wire.h:7-11 map onto interface names; anything else the
 * client asks to bind is unknown and gets no object. */
const IFACE = {
	wl_compositor: 'compositor',
	wl_shm: 'shm',
	wl_seat: 'seat',
	wl_output: 'output',
	xdg_wm_base: 'xdg_wm',
	wl_subcompositor: 'subcompositor',
	zwp_primary_selection_device_manager_v1: 'dummy',
	xdg_activation_v1: 'dummy',
};

/* wl_registry.bind(name, interface, version, new_id): the client picks the id
 * (libwayland's allocator hands out 3,4,5,...), we only ever use it. */
function reqBind(st, c, o, r) {
	const name = r.u32();
	const iface = r.str();
	const version = r.u32();
	const t = IFACE[iface];
	const bnd = objAdd(c, r.u32(), t || 'unknown', 0);
	if (!bnd) return;
	bnd.name = name;
	bnd.version = version;
	if (t === 'shm') {
		/* wl_shm.format: ARGB8888 first, then XRGB8888 (c6wl.c:585-591). */
		send(c, bnd.id, 0, [e32(ARGB8888)]);
		send(c, bnd.id, 0, [e32(XRGB8888)]);
	} else if (t === 'seat') {
		c.seat = bnd.id;
		c.seatVer = version;
		send(c, bnd.id, 0, [e32(3)]);		/* capabilities: pointer|keyboard */
		send(c, bnd.id, 1, [estr('seat0')]);	/* name (c6wl.c:377-386) */
	} else if (t === 'output') {
		c.output = bnd.id;
		evOutput(st, c, bnd);
	}
}

/* wl_output.geometry + mode(CURRENT) + done, mirroring c6wl.c:388-404 with the
 * two wire bugs there fixed: transform NORMAL is 0 (c6wl.c:397 sends 1 = 90
 * degrees, which tells the client to rotate) and done carries no argument
 * (c6wl.c:404 sends a stray u32). */
function evOutput(st, c, o) {
	send(c, o.id, 0, [ei32(0), ei32(0), ei32(st.width), ei32(st.height),
		ei32(0), estr('c6wl'), estr('c6wl'), ei32(0)]);
	send(c, o.id, 1, [e32(1), ei32(st.width), ei32(st.height), e32(60000)]);
	send(c, o.id, 2, []);
}

/* ---- wl_compositor / wl_surface lifecycle ---------------------------- */
function reqCompositor(st, c, o, opcode, r) {
	if (opcode === 0) {				/* create_surface(new_id) */
		const o = objAdd(c, r.u32(), 'surface', 0);
		if (!o) return;
		o.xdg = 0;
		o.pending = 0;			/* buffer attached, not committed yet */
		o.current = 0;			/* buffer on screen, released next commit */
		o.callbacks = [];
		o.commits = 0;
		/* Every surface is on the only output (c6wl.c:415-422 ev_surface_enter
		 * with first_output()); wl_surface.enter is event opcode 0. */
		if (c.output) send(c, o.id, 0, [e32(c.output)]);
	} else if (opcode === 1) {			/* create_region(new_id) */
		objAdd(c, r.u32(), 'region', 0);
	}
}

/* xdg_wm_base: destroy(0) create_positioner(1) get_xdg_surface(2) pong(3). */
function reqXdgWm(st, c, o, opcode, r) {
	if (opcode === 0) {				/* destroy */
		deleteId(c, o.id);
		objDel(c, o.id);
	} else if (opcode === 1) {
		objAdd(c, r.u32(), 'positioner', 0);
	} else if (opcode === 2) {			/* get_xdg_surface(id, surface) */
		const id = r.u32();
		const surf = c.objs.get(r.u32());
		if (!surf || surf.t !== 'surface') return;
		const xs = objAdd(c, id, 'xdg_surface', surf.id);
		if (!xs) return;
		xs.surface = surf.id;
		xs.toplevel = 0;
		xs.serial = 0;
		surf.xdg = xs.id;
	} else if (opcode === 3) {
		r.u32();				/* pong(serial): nothing to reply */
	}
}

/* The pair, in the order xdg-shell demands and c6wl.c:348-375 ev_configure()
 * sends it: xdg_toplevel.configure(width, height, states[]) FIRST, then
 * xdg_surface.configure(serial) last, so a client that acts on the serial
 * cannot miss the size. */
function configurePair(st, c, xs, tl) {
	if (tl) {
		const states = [];
		if (tl.maximized) states.push(0);
		if (tl.fullscreen) states.push(1);
		states.push(ST_ACTIVATED);		/* 3: c6wl.c:320 sends 4 by mistake */
		send(c, tl.id, 0, [ei32(st.width), ei32(st.height), earray(states)]);
		tl.cfgWidth = st.width;
		tl.cfgHeight = st.height;
	}
	if (!xs) return;
	xs.serial = nextSerial(st);
	send(c, xs.id, 0, [e32(xs.serial)]);
}

/* xdg_surface: destroy(0) get_toplevel(1) get_popup(2) set_window_geometry(3)
 * ack_configure(4). */
function reqXdgSurface(st, c, o, opcode, r) {
	if (opcode === 0) {				/* destroy: takes the toplevel too */
		const surf = c.objs.get(o.surface);
		if (surf) surf.xdg = 0;
		if (o.toplevel) objDel(c, o.toplevel);
		deleteId(c, o.id);
		objDel(c, o.id);
	} else if (opcode === 1) {			/* get_toplevel(new_id) */
		const tl = objAdd(c, r.u32(), 'xdg_toplevel', o.id);
		if (!tl) return;
		o.toplevel = tl.id;
		tl.title = '';
		tl.appId = '';
		/* Configure immediately, before the client's first commit: Chrome's
		 * Ozone/Wayland waits for it before allocating its first buffer, so a
		 * server that only answers the first commit deadlocks the window
		 * (c6wl.c:719-733).  The commit path sends a second, legal one. */
		configurePair(st, c, o, tl);
	} else if (opcode === 2) {			/* get_popup(id, surface, ...) */
		const id = r.u32();
		r.u32();
		r.u32();
		objAdd(c, id, 'xdg_popup', o.id);
	} else if (opcode === 3) {			/* set_window_geometry(x,y,w,h) */
		o.gx = r.i32();
		o.gy = r.i32();
		o.gw = r.i32();
		o.gh = r.i32();
	} else if (opcode === 4) {
		o.acked = r.u32();			/* ack_configure(serial): accepted */
	}
}

/* xdg_toplevel: only the requests that change the configuration matter without
 * a window manager (c6wl.c:738-759). */
function reqXdgToplevel(st, c, o, opcode, r) {
	if (opcode === 0) {				/* destroy */
		const xs = c.objs.get(o.parent);
		if (xs && xs.toplevel === o.id) xs.toplevel = 0;
		deleteId(c, o.id);
		objDel(c, o.id);
	} else if (opcode === 2) {
		o.title = r.str();
	} else if (opcode === 3) {
		o.appId = r.str();
	} else if (opcode === 9 || opcode === 10) {	/* (un)set_maximized */
		const want = opcode === 9;
		if (o.maximized !== want) {
			o.maximized = want;
			configurePair(st, c, c.objs.get(o.parent), o);
		}
	} else if (opcode === 11 || opcode === 12) {	/* (un)set_fullscreen */
		const want = opcode === 11;
		if (o.fullscreen !== want) {
			o.fullscreen = want;
			configurePair(st, c, c.objs.get(o.parent), o);
		}
	}
}

/* ---- wl_shm / wl_shm_pool / wl_buffer -------------------------------- */
/* wl_shm.create_pool(new_id, fd, size): the fd is NOT on the stream.  push()
 * was handed an opaque integer token with these bytes (test 5 pushes 0x5eed),
 * this core consumes one token and never touches memory — W3 maps the token
 * back to the guest shm segment through the adapter's proc.shmMaps. */
function reqShm(st, c, o, opcode, r) {
	if (opcode === 0) {
		const id = r.u32();
		r.i32();				/* fd placeholder on the wire */
		const size = r.i32();
		const token = c.fds.length ? c.fds.shift() : 0;
		const pool = objAdd(c, id, 'pool', o.id);
		if (!pool) return;
		pool.fdToken = token;
		pool.size = size;
	} else if (opcode === 1) {			/* release (wl_shm v2) */
		deleteId(c, o.id);
		objDel(c, o.id);
	}
}

function reqPool(st, c, o, opcode, r) {
	if (opcode === 0) {
		/* create_buffer(new_id, offset, width, height, stride, format) */
		const b = objAdd(c, r.u32(), 'buffer', o.id);
		if (!b) return;
		b.offset = r.i32();
		b.width = r.i32();
		b.height = r.i32();
		b.stride = r.i32();
		b.format = r.u32();
		b.fdToken = o.fdToken;
		b.released = true;			/* never attached: nothing to hand back */
	} else if (opcode === 1) {			/* destroy */
		deleteId(c, o.id);
		objDel(c, o.id);
	}
}

/* wl_buffer.destroy: forget it on every surface first, so a later commit cannot
 * try to release a dead id (c6wl.c:862-867 surface_forget_buffer). */
function reqBufferDestroy(st, c, o) {
	for (const x of c.objs.values()) {
		if (x.t !== 'surface') continue;
		if (x.pending === o.id) { x.pending = 0; x.attached = false; }
		if (x.current === o.id) x.current = 0;
	}
	if (c.focus === o.id) c.focus = 0;
	deleteId(c, o.id);
	objDel(c, o.id);
}

/* ---- wl_seat: pointer + keyboard proxies ----------------------------- */
function reqSeat(st, c, o, opcode, r) {
	if (opcode === 0) {				/* get_pointer(new_id) */
		const p = objAdd(c, r.u32(), 'pointer', o.id);
		if (!p) return;
		c.pointer = p.id;
		/* A client that binds the seat after the window is on screen still has
		 * to be told where the pointer is (c6wl.c:809-822). */
		if (c.focus) pointerEnter(st, c, c.focus);
	} else if (opcode === 1) {			/* get_keyboard(new_id) */
		const id = r.u32();
		const k = objAdd(c, id, 'keyboard', o.id);
		if (!k) return;
		c.keyboards.push(id);
		/* No wl_keyboard.keymap here: it needs an fd, and this core owns none.
		 * W3 ships the keymap from the guest side (see the report). */
		if (c.focus) keyboardEnter(st, c, c.focus);
	} else if (opcode === 2) {			/* get_touch(new_id) */
		objAdd(c, r.u32(), 'touch', o.id);
	} else if (opcode === 3) {			/* release */
		deleteId(c, o.id);
		objDel(c, o.id);
	}
}

/* wl_pointer.enter: serial, surface, surface_x/surface_y as 16.16 fixed
 * (c6wl.c:815-821).  c6wl.c:819 shifts the coordinate by 8, not 16, so a real
 * pointer lands at 1/256 of its position; the fixed() helper is the oracle the
 * node test checks. */
function pointerEnter(st, c, surface) {
	if (!c.pointer) return;
	send(c, c.pointer, 0, [e32(nextSerial(st)), e32(surface),
		efix(c.ptrX), efix(c.ptrY)]);
	pointerFrame(c);
}
/* wl_seat v5 groups pointer events; without the trailing wl_pointer.frame
 * (opcode 5, no arguments) Chromium's WaylandPointer buffers everything and
 * drops it (c6wl.c:215-250 ptr_frame). */
function pointerFrame(c) {
	if (c.pointer && c.seatVer >= 5) send(c, c.pointer, 5, []);
}
/* wl_keyboard.enter (opcode 1): serial, surface, keys[]; wl_keyboard.modifiers
 * (opcode 4) follows with depressed/latched/locked/group all zero, exactly as
 * c6wl.c:1163-1180 does it for EVERY bound keyboard: Chrome binds two and
 * only forwards keys to the one that got an enter. */
function keyboardEnter(st, c, surface) {
	for (const k of c.keyboards) {
		send(c, k, 1, [e32(nextSerial(st)), e32(surface), earray([])]);
		send(c, k, 4, [e32(0), e32(0), e32(0), e32(0)]);
	}
}
function pointerLeave(st, c, surface) {
	if (!c.pointer) return;
	send(c, c.pointer, 1, [e32(nextSerial(st)), e32(surface)]);
	pointerFrame(c);
}
function keyboardLeave(st, c, surface) {
	for (const k of c.keyboards) {
		send(c, k, 2, [e32(nextSerial(st)), e32(surface)]);
	}
}
/* wl_buffer.release, once per buffer until it is attached again (c6wl.c:407-413
 * ev_buffer_release guards with the same flag). */
function releaseBuffer(c, bid) {
	const b = c.objs.get(bid);
	if (!b || b.t !== 'buffer' || b.released) return;
	b.released = true;
	send(c, bid, 0, []);
}

/* ---- wl_surface: attach / damage / frame / commit -------------------- */
function reqSurface(st, c, o, opcode, r) {
	if (opcode === 0) {				/* destroy */
		const surf = o.id;
		/* wl_surface.leave(output) first, as c6wl.c:769 ev_surface_leave does. */
		if (c.output) send(c, surf, 1, [e32(c.output)]);
		if (c.focus === surf) {
			pointerLeave(st, c, surf);
			keyboardLeave(st, c, surf);
			c.focus = 0;
		}
		if (o.current) { releaseBuffer(c, o.current); o.current = 0; }
		if (o.xdg) {
			const xs = c.objs.get(o.xdg);
			if (xs) {
				if (xs.toplevel) objDel(c, xs.toplevel);
				deleteId(c, xs.id);
				objDel(c, xs.id);
				o.xdg = 0;
			}
		}
		const cbs = o.callbacks || [];
		o.callbacks = [];
		for (const id of cbs) evDone(st, c, id);
		deleteId(c, surf);
		objDel(c, surf);
	} else if (opcode === 1) {			/* attach(buffer, x, y) */
		const bid = r.u32();
		o.ax = r.i32();
		o.ay = r.i32();
		o.attached = true;
		o.pending = bid;
		const b = c.objs.get(bid);
		if (b && b.t === 'buffer') b.released = false;	/* in use again */
	} else if (opcode === 2 || opcode === 9) {	/* damage / damage_buffer */
		o.damage = [r.i32(), r.i32(), r.i32(), r.i32()];
	} else if (opcode === 3) {			/* frame(new_id) */
		const cb = objAdd(c, r.u32(), 'callback', o.id);
		if (!cb) return;
		if ((o.callbacks || []).length >= 8) evDone(st, c, cb.id);
		else (o.callbacks || (o.callbacks = [])).push(cb.id);
	} else if (opcode === 7 || opcode === 8) {	/* buffer transform / scale */
		o[opcode === 7 ? 'transform' : 'scale'] = r.i32();
	} else if (opcode === 6) {
		commitSurface(st, c, o);
	}
}

/* One commit.  Ordering is what the oracle checks:
 *   initial configure pair (first commit only) -> pointer/keyboard enter ->
 *   wl_buffer.release of the buffer from the PREVIOUS commit -> callback.done
 *   + display.delete_id for every frame callback queued since that commit.
 * The release is deliberately deferred: handing a buffer over on commit N and
 * releasing it on commit N would let the client overwrite a buffer that is
 * still on screen (c6wl.c:784-786 releases at attach time instead). */
function commitSurface(st, c, o) {
	const xs = o.xdg ? c.objs.get(o.xdg) : null;
	const tl = xs && xs.toplevel ? c.objs.get(xs.toplevel) : null;
	if (xs && o.commits === 0) configurePair(st, c, xs, tl);
	o.commits += 1;
	if (o.attached) {
		const incoming = o.pending;
		o.attached = false;
		o.pending = 0;
		if (o.current) releaseBuffer(c, o.current);
		o.current = incoming || 0;
		if (o.current) {
			/* A buffer on screen is a mapped window: it takes the focus, and
			 * with it the pointer and keyboard enter (c6wl.c:809-829). */
			if (c.focus !== o.id) {
				c.focus = o.id;
				pointerEnter(st, c, o.id);
				keyboardEnter(st, c, o.id);
			}
			if (st.onCommit) {
				const b = c.objs.get(o.current);
				st.onCommit({ clientId: c.id, surfaceId: o.id,
					toplevelId: tl ? tl.id : 0, bufferId: o.current,
					bufferToken: b ? b.fdToken : 0, offset: b ? b.offset : 0,
					stride: b ? b.stride : 0, format: b ? b.format : ARGB8888,
					width: b ? b.width : 0, height: b ? b.height : 0,
					x: o.ax || 0, y: o.ay || 0, scale: o.scale || 1,
					damage: o.damage || null });
			}
		} else if (c.focus === o.id) {		/* attach(NULL) unmaps */
			c.focus = 0;
			pointerLeave(st, c, o.id);
			keyboardLeave(st, c, o.id);
		}
	}
	const cbs = o.callbacks || [];
	if (cbs.length) {
		o.callbacks = [];
		for (const id of cbs) evDone(st, c, id);
	}
	o.damage = null;
}

/* ---- input posting --------------------------------------------------- */
/* The page owns the real device: DOM events come in here and go out on the
 * focused surface's seat proxies.  Coordinates are 16.16 fixed on the wire,
 * plain numbers in here.  Every pointer event group ends with
 * wl_pointer.frame (c6wl.c:215-250). */
function eachFocus(st, clientId, fn) {
	let any = false;
	for (const c of st.clients.values()) {
		if (clientId && c.id !== clientId) continue;
		if (!c.focus) continue;
		if (fn(c)) any = true;
	}
	return any;
}
/* `(x, y)` posts to every client with a mapped surface;
 * `(clientId, x, y)` names one of them. */
function splitTarget(a, count) {
	return a.length > count ? [a[0], a[1], a[2]] : [0, a[0], a[1]];
}
function postMotion(st, a) {
	const [clientId, x, y] = splitTarget(a, 2);
	return eachFocus(st, clientId, (c) => {
		if (!c.pointer) return false;
		c.ptrX = x;
		c.ptrY = y;
		/* c6wl.c:1202-1207: serial, time, then the two fixed coordinates. */
		send(c, c.pointer, 2, [e32(nextSerial(st)), e32(st.time()),
			efix(x), efix(y)]);
		pointerFrame(c);
		return true;
	});
}
function postButton(st, a) {
	const [clientId, button, state] = splitTarget(a, 2);
	return eachFocus(st, clientId, (c) => {
		if (!c.pointer) return false;
		send(c, c.pointer, 3, [e32(nextSerial(st)), e32(st.time()),
			e32(button), e32(state ? 1 : 0)]);
		pointerFrame(c);
		return true;
	});
}
function postKey(st, a) {
	const [clientId, key, state] = splitTarget(a, 2);
	return eachFocus(st, clientId, (c) => {
		if (!c.keyboards.length) return false;
		/* wl_keyboard.key: serial, time, evdev keycode, WL_KEY_STATE. */
		for (const k of c.keyboards) {
			send(c, k, 3, [e32(nextSerial(st)), e32(st.time()), e32(key),
				e32(state ? 1 : 0)]);
		}
		return true;
	});
}
/* New size: re-configure EVERY toplevel of every client (xdg-shell pairs the
 * size with the serial-carrying xdg_surface.configure, and a client that never
 * acks it is stuck with the old geometry). */
function postResize(st, api, w, h) {
	if (!(w > 0) || !(h > 0)) return false;
	st.width = Math.round(w);
	st.height = Math.round(h);
	api.width = st.width;
	api.height = st.height;
	let any = false;
	for (const c of st.clients.values()) {
		for (const o of c.objs.values()) {
			if (o.t !== 'xdg_surface' || !o.toplevel) continue;
			const tl = c.objs.get(o.toplevel);
			if (!tl) continue;
			configurePair(st, c, o, tl);
			any = true;
		}
	}
	return any;
}
/* The page is the window manager: it needs the toplevel list, not the wire. */
function listWindows(st) {
	const out = [];
	for (const c of st.clients.values()) {
		for (const o of c.objs.values()) {
			if (o.t !== 'xdg_toplevel') continue;
			const xs = c.objs.get(o.parent);
			const surf = xs ? c.objs.get(xs.surface) : null;
			const id = surf ? surf.id : 0;
			out.push({
				clientId: c.id, surfaceId: id, toplevelId: o.id,
				xdgSurfaceId: xs ? xs.id : 0,
				title: o.title || '', appId: o.appId || '',
				width: o.cfgWidth || st.width, height: o.cfgHeight || st.height,
				mapped: !!(surf && surf.current),
				focused: c.focus === id,
				close() { send(c, o.id, 1, []); return true; },
			});
		}
	}
	return out;
}
