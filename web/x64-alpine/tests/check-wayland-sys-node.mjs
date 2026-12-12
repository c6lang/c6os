#!/usr/bin/env node
/*
 * check-wayland-sys-node.mjs — the adapter's Wayland *client* syscall layer
 * (docs/wasm-page-gui-wayland.md §2, milestone W0/W1).
 *
 * THE CLIENT
 *   tests/linux/wl_demo.c is a self-contained Wayland client (no libwayland)
 *   lifted with `x64lang --backend=direct --soft-mmu`, so it reaches
 *   `linux.syscall` directly.  Its whole prologue is:
 *
 *       g_fd = socket(AF_UNIX, SOCK_STREAM, 0);          wl_demo.c ~L191
 *       connect(g_fd, &sun{"/run/user/0/wayland-0"}, ...)  ~L199 (sched_yield
 *                                                          on every retry)
 *       mfd  = memfd_create("wl", MFD_CLOEXEC);           ~L272
 *       ftruncate(mfd, w * h * 4);                        ~L274
 *       pix  = mmap(NULL, w*h*4, PROT_RW, MAP_SHARED, mfd, 0);  ~L275
 *       sendmsg(g_fd, &mh{cmsg SOL_SOCKET/SCM_RIGHTS, fd}, 0)   ~L95
 *       recv(...) / recvmsg(...) in pump()                ~L125
 *
 *   Every one of those numbers was -ENOSYS or -EOPNOTSUPP in this page's
 *   kernel: abi/wasm-linux/wasm_syscall.c6 is a closed list, so 319
 *   (memfd_create), 77 (ftruncate), 24 (sched_yield) and AF_UNIX socket(2)
 *   came straight back -38, and 46/47 (sendmsg/recvmsg) answered
 *   -EOPNOTSUPP the moment a control buffer was present.  A lifted GUI client
 *   therefore died on its first line.  This suite pins the adapter answers.
 *
 * WHAT THE ADAPTER NOW OWNS (web/x64-alpine/web/adapter.mjs)
 *   socket(41)   AF_UNIX + SOCK_STREAM is an adapter-owned descriptor (the
 *                same recycled host-fd pool as a socketpair end); no
 *                kernelCall.  rec.family = AF_UNIX is stamped so bind/
 *                getsockname keep working on it.
 *   connect(42)  an AF_UNIX sun_path equal to the Wayland socket path
 *                (`options.waylandPath`, default /run/user/0/wayland-0) builds
 *                a socketpair and hands the *other* end to the JS Wayland
 *                server as an endpoint object (`rt.waylandEndpoints`, also on
 *                the process).  Any other unix path is -ECONNREFUSED: there is
 *                no bind/listen/accept in this page, so a path nobody could
 *                have bound is honestly refused.
 *   memfd_create(319)  adapter-owned fd record { name, size } — no backing
 *                store, the pixels live in the guest's own mmap window.
 *   ftruncate(77)  sets that record's size.  (x86-64 77 is ftruncate; 76 is
 *                path-based truncate and 285 is fallocate, which this page
 *                still does not answer.)
 *   mmap(9)/munmap(11)  MAP_SHARED + a memfd fd registers { fd, va, len, off }
 *                in proc.shmMaps, which is how the server learns where an
 *                app's pixels are; munmap drops every overlapping entry.
 *   sendmsg(46)/recvmsg(47)  SCM_RIGHTS on a pair end queues { fd, pid, va,
 *                len } on the *receiving* end's ancillary queue and recvmsg
 *                writes one cmsghdr back into the guest's control buffer.
 *                The blanket -EOPNOTSUPP is gone; a non-rights cmsg is
 *                ignored, and fd passing on a descriptor that is not a pair
 *                (the relay socket, which has no fd channel) is still
 *                -EOPNOTSUPP because nothing there could deliver it.
 *   sched_yield(24)  0 — wl_demo calls it between connect retries.
 *
 * WHAT THIS SUITE PROVES
 *   `dispatch`: the exported `linux.syscall` dispatch (the import the guest
 *   calls) answers the whole wl_demo prologue: socket/connect/pair endpoint
 *   wiring, -ECONNREFUSED for a foreign path, memfd+ftruncate, both directions
 *   of the endpoint byte stream, SCM_RIGHTS through a guest socketpair
 *   (sendmsg queues, recvmsg pops and writes the fd back into the guest's
 *   control buffer), the same in the server→client direction, and
 *   sched_yield → 0.
 *   `shm`: the MAP_SHARED registration.  The busybox guest is an IR-runtime
 *   image (no `__w_win_table`), so `mmap(2)` there is answered in-guest and
 *   never reaches the adapter; the registration half is therefore driven with
 *   a synthetic window table (the same shape `_readWindowTable` builds, see
 *   check-direct-window-node.mjs) so the shmMaps bookkeeping is pinned for the
 *   direct module that really runs wl_demo.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-wayland-sys-node.mjs
 *   GUEST=/path/to/busybox-sh-uya.wasm node web/x64-alpine/tests/check-wayland-sys-node.mjs
 *
 * Every guest run happens in a child process with a hard timeout, so a hang is
 * a test failure instead of a wedged suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 60000);

/* Error numbers as the guest sees them (negative). */
const ERR = {
	EBADF: -9, EFAULT: -14, EINVAL: -22, ENOSYS: -38,
	EOPNOTSUPP: -95, EAFNOSUPPORT: -97, ECONNREFUSED: -111, EPIPE: -32,
};
const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOL_SOCKET = 1;
const SCM_RIGHTS = 1;
const MAP_SHARED = 0x01;
const MAP_PRIVATE = 0x02;
const PROT_RW = 0x3;
const WAYLAND_PATH = '/run/user/0/wayland-0';

/* -------------------------------------------------------------------------
 * Child mode: boot the adapter and print one JSON result.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);

	class ScriptedTty {
		constructor(input = '') {
			this.input = Buffer.from(input, 'utf8');
			this.pos = 0;
			this.chunks = [];
		}
		read(max) {
			if (this.pos >= this.input.length) return new Uint8Array(0);
			const n = Math.min(max, this.input.length - this.pos);
			const out = this.input.subarray(this.pos, this.pos + n);
			this.pos += n;
			return new Uint8Array(out);
		}
		readInto(dst, off, len) {
			const bytes = this.read(len);
			dst.set(bytes, off);
			return bytes.length;
		}
		poll() { return this.pos < this.input.length ? 0x1 : 0; }
		pollWait() { return 0; }
		write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
		setTermios() {}
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
	}

	const manifest = JSON.parse(fs.readFileSync(
		path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const tty = new ScriptedTty();

	/* One boot per case: the guest is never *run* in these cases (the
	 * synthetic calls go through the same `linux.syscall` import the guest
	 * would use), so nothing but this case touches the memory slots below. */
	const boot = async (options = {}) => {
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(GUEST),
			tty,
			fs: new ImageFs(manifest, blob),
			argv: options.argv || ['busybox', 'sh'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			net: null,
			log: () => {},
			...(options.waylandPath ? { waylandPath: options.waylandPath } : {}),
		});
		rt.currentProc = rt._initialProcess;
		return rt;
	};

	/* The guest's own linear memory: pointers are ordinary checked offsets.
	 * The slots live at the top of memory, where the lifted guest's stack
	 * would be; nothing else in these cases uses them. */
	const layout = (rt) => {
		const size = rt.guestMemory.buffer.byteLength;
		const TOP = size - 2048;
		return {
			size,
			TOP,
			SA: TOP,             /* struct sockaddr_un (110 B) */
			NAME: TOP + 200,     /* memfd name */
			MSG: TOP + 256,      /* struct msghdr (56 B) */
			IOV: TOP + 320,      /* one struct iovec (16 B) */
			CTRL: TOP + 352,     /* control buffer (64 B) */
			DATA: TOP + 448,     /* payload */
			SV: TOP + 1000,      /* socketpair(2) out-parameter */
			LENP: TOP + 1024,    /* socklen_t */
		};
	};

	const results = {};
	const note = (key, got, want, ok) => {
		results[key] = { got, want, ok: ok === undefined ? got === want : !!ok };
	};

	/* ---- the client prologue, through the exported dispatch ------------- */
	const caseDispatch = async () => {
		const rt = await boot();
		const L = layout(rt);
		const bytes = () => new Uint8Array(rt.guestMemory.buffer);
		const view = () => new DataView(rt.guestMemory.buffer);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		const proc = rt.currentProc;

		const putUnix = (p) => {
			bytes().fill(0, L.SA, L.SA + 110);
			view().setUint16(L.SA, AF_UNIX, true);
			bytes().set(new TextEncoder().encode(p), L.SA + 2);
		};
		const put = (at, str) => {
			const b = new TextEncoder().encode(str);
			bytes().set(b, at);
			return b.length;
		};
		const get = (at, n) => Buffer.from(bytes().subarray(at, at + n)).toString('utf8');
		const writeCmsg = (ctrl, fd) => {
			/* struct cmsghdr { size_t cmsg_len; int level; int type; } then the
			 * payload; CMSG_LEN(4) = 16 + 4 = 20, CMSG_SPACE(4) = 24. */
			bytes().fill(0, ctrl, ctrl + 64);
			view().setBigUint64(ctrl, 20n, true);
			view().setInt32(ctrl + 8, SOL_SOCKET, true);
			view().setInt32(ctrl + 12, SCM_RIGHTS, true);
			view().setInt32(ctrl + 16, fd, true);
		};
		/* struct msghdr: name@0, namelen@8, iov@16, iovlen@24, control@32,
		 * controllen@40, flags@48.  One iovec at L.DATA. */
		const putMsghdr = (dataLen, control, controllen) => {
			bytes().fill(0, L.MSG, L.MSG + 56);
			view().setBigUint64(L.MSG + 16, BigInt(L.IOV), true);
			view().setBigUint64(L.MSG + 24, 1n, true);
			view().setBigUint64(L.MSG + 32, BigInt(control), true);
			view().setBigUint64(L.MSG + 40, BigInt(controllen), true);
			bytes().fill(0, L.IOV, L.IOV + 16);
			view().setBigUint64(L.IOV, BigInt(L.DATA), true);
			view().setBigUint64(L.IOV + 8, BigInt(dataLen), true);
		};
		const readCmsg = () => ({
			controllen: Number(view().getBigUint64(L.MSG + 40, true)),
			cmsgLen: Number(view().getBigUint64(L.CTRL, true)),
			level: view().getInt32(L.CTRL + 8, true),
			type: view().getInt32(L.CTRL + 12, true),
			fd: view().getInt32(L.CTRL + 16, true),
		});

		/* ---- socket(AF_UNIX, SOCK_STREAM) is adapter-owned --------------- */
		const fd = call(41, AF_UNIX, SOCK_STREAM, 0);
		const rec = fd >= 0 ? rt._sockName(fd) : { family: 0, type: 0 };
		note('socketFd', fd, '>= 3', fd >= 3);
		note('socketFamily', rec.family, AF_UNIX);
		note('socketType', rec.type, SOCK_STREAM);
		note('socketIsPair', proc.pairFds.has(fd), false);

		/* ---- connect(/run/user/0/wayland-0) builds the pair -------------- */
		putUnix(WAYLAND_PATH);
		note('connectWayland', call(42, fd, L.SA, 110), 0);
		note('connectInstalledPair', proc.pairFds.has(fd), true);
		const endpoints = Array.isArray(rt.waylandEndpoints) ? rt.waylandEndpoints : [];
		note('endpointCount', endpoints.length, 1);
		const ep = endpoints[0] || {};
		note('endpointPath', ep.path, WAYLAND_PATH);
		note('endpointFd', ep.fd, fd);
		note('endpointEnd', ep.end, 1);
		note('endpointApi', ['read', 'write', 'takeFd', 'sendFd']
			.every((k) => typeof ep[k] === 'function'), true);
		note('endpointOnProcess',
			Array.isArray(proc.waylandEndpoints) && proc.waylandEndpoints[0] === ep, true);

		/* ---- another unix path is honestly refused ----------------------- */
		const fd2 = call(41, AF_UNIX, SOCK_STREAM, 0);
		putUnix('/run/user/0/wayland-1');
		note('connectForeignPath', call(42, fd2, L.SA, 110), ERR.ECONNREFUSED);
		note('connectForeignNoPair', proc.pairFds.has(fd2), false);

		/* ---- memfd_create(319) + ftruncate(77) --------------------------- */
		put(L.NAME, 'wl-shm');
		const mfd = call(319, L.NAME, 1);
		note('memfdFd', mfd, '>= 3', mfd >= 3);
		note('memfdName', (rt.memfds && rt.memfds.get(mfd) || {}).name, 'wl-shm');
		note('memfdSize0', (rt.memfds && rt.memfds.get(mfd) || {}).size, 0);
		note('ftruncate', call(77, mfd, 4096), 0);
		note('memfdSize', (rt.memfds && rt.memfds.get(mfd) || {}).size, 4096);
		note('ftruncateBadFd', call(77, 0x7ff0, 4096), ERR.ENOSYS);

		/* ---- guest -> server: bytes through the pair ---------------------- */
		const hello = put(L.DATA, 'hello-wayland');
		note('writeToPair', call(1, fd, L.DATA, hello), hello);
		note('endpointReadable', ep.readable ? ep.readable() : -1, hello);
		const got = ep.read ? ep.read(hello) : new Uint8Array(0);
		note('endpointRead', Buffer.from(got).toString('utf8'), 'hello-wayland');

		/* ---- server -> guest: the other direction ------------------------ */
		const reply = 'server->client';
		const queued = ep.write ? ep.write(new TextEncoder().encode(reply)) : -1;
		note('endpointWrite', queued, reply.length);
		note('readFromPair', call(0, fd, L.DATA, reply.length), reply.length);
		note('readPayload', get(L.DATA, reply.length), reply);

		/* ---- guest -> server: SCM_RIGHTS on the wayland fd --------------- */
		writeCmsg(L.CTRL, mfd);
		const frame = put(L.DATA, 'attach');
		putMsghdr(frame, L.CTRL, 24);
		note('sendmsgRights', call(46, fd, L.MSG, 0), frame);
		const taken = ep.takeFd ? ep.takeFd() : null;
		note('takeFd', taken && taken.fd, mfd);
		note('takeFdPid', taken && taken.pid, proc.pid);
		note('takeFdEmpty', ep.takeFd ? ep.takeFd() : 'x', null);

		/* ---- server -> guest: an fd queued for the guest's recvmsg -------- */
		const pix = put(L.DATA, 'pixels');
		ep.write(new TextEncoder().encode('pixels'));
		note('sendFd', ep.sendFd
			? ep.sendFd({ fd: 77, pid: proc.pid, va: 0x1000, len: 16 }) : 'x', true);
		bytes().fill(0, L.CTRL, L.CTRL + 64);
		putMsghdr(pix, L.CTRL, 64);
		note('recvmsgOnWayland', call(47, fd, L.MSG, 0), pix);
		note('recvmsgPayload', get(L.DATA, pix), 'pixels');
		{
			const c = readCmsg();
			note('recvmsgCmsgLen', c.cmsgLen, 20);
			note('recvmsgControllen', c.controllen, 20);
			note('recvmsgLevel', c.level, SOL_SOCKET);
			note('recvmsgType', c.type, SCM_RIGHTS);
			note('recvmsgFd', c.fd, 77);
		}

		/* ---- SCM_RIGHTS through a guest socketpair(53) -------------------- */
		bytes().fill(0, L.SV, L.SV + 8);
		note('socketpair', call(53, AF_UNIX, SOCK_STREAM, 0, L.SV), 0);
		const fdA = view().getInt32(L.SV, true);
		const fdB = view().getInt32(L.SV + 4, true);
		note('socketpairFds', fdA >= 3 && fdB >= 3 && fdA !== fdB, true);
		writeCmsg(L.CTRL, mfd);
		const msg = put(L.DATA, 'with-fd');
		putMsghdr(msg, L.CTRL, 24);
		note('pairSendmsg', call(46, fdA, L.MSG, 0), msg);
		bytes().fill(0, L.CTRL, L.CTRL + 64);
		putMsghdr(msg, L.CTRL, 64);
		note('pairRecvmsg', call(47, fdB, L.MSG, 0), msg);
		note('pairRecvmsgPayload', get(L.DATA, msg), 'with-fd');
		{
			const c = readCmsg();
			note('pairCmsgLen', c.cmsgLen, 20);
			note('pairControllen', c.controllen, 20);
			note('pairCmsgFd', c.fd, mfd);
		}

		/* ---- the real data plane is write(2)/recvfrom(45) ---------------
		 * A native strace of wl_demo sends 25 of its 26 messages with
		 * write(2) (only create_pool travels with a cmsg) and reads every
		 * reply with recvfrom(45) -- 5 recvfrom, 0 recvmsg.  A Wayland
		 * stream has no message boundaries either: the compositor glues
		 * several messages into one write and splits one message across
		 * two, so reassembly, not record framing, is what the client
		 * depends on.  Pinned in both directions. */
		/* what the sendmsg above queued is still here: draining it first both
		 * proves the message arrived and puts this section on an empty
		 * stream, which is the state a real client's pump starts from. */
		note('attachBacklog', Buffer.from(ep.read(4096)).toString('utf8'), 'attach');
		const m1 = 'get_reg_';
		const m2 = 'bind_seq';
		const gluedLen = put(L.DATA, m1 + m2);
		note('writeGlued', call(1, fd, L.DATA, gluedLen), gluedLen);
		note('gluedReadable', ep.readable(), gluedLen);
		note('gluedFirstRead', Buffer.from(ep.read(m1.length)).toString('utf8'), m1);
		note('gluedRestReadable', ep.readable(), m2.length);
		note('gluedRestRead', Buffer.from(ep.read(4096)).toString('utf8'), m2);

		const whole = 'configure!';
		const half = 4;
		put(L.DATA, whole.slice(0, half));
		note('splitFirstWrite', call(1, fd, L.DATA, half), half);
		note('splitPartial', Buffer.from(ep.read(4096)).toString('utf8'),
			whole.slice(0, half));
		put(L.DATA, whole.slice(half));
		note('splitSecondWrite', call(1, fd, L.DATA, whole.length - half),
			whole.length - half);
		note('splitTail', Buffer.from(ep.read(4096)).toString('utf8'),
			whole.slice(half));

		const pushed = 'frame_done';
		ep.write(new TextEncoder().encode(pushed.slice(0, 5)));
		ep.write(new TextEncoder().encode(pushed.slice(5)));
		note('recvfromLen', call(45, fd, L.DATA, 64), pushed.length);
		note('recvfromPayload', get(L.DATA, pushed.length), pushed);

		/* ---- a message that carries only a descriptor --------------------
		 * A keymap/buffer fd arrives without a body: recvmsg must report 0
		 * bytes and still deliver the fd, and it must not block waiting for
		 * a body that is never coming.  The mirror case (sendmsg with an
		 * empty iovec) must queue the fd the same way. */
		writeCmsg(L.CTRL, mfd);
		putMsghdr(0, L.CTRL, 24);
		note('sendmsgFdOnly', call(46, fd, L.MSG, 0), 0);
		const only = ep.takeFd ? ep.takeFd() : null;
		note('sendmsgFdOnlyTaken', only && only.fd, mfd);
		note('sendFdOnly',
			ep.sendFd ? ep.sendFd({ fd: 88, pid: proc.pid, va: 0x2000, len: 32 }) : 'x',
			true);
		bytes().fill(0, L.CTRL, L.CTRL + 64);
		putMsghdr(0, L.CTRL, 64);
		note('recvmsgFdOnly', call(47, fd, L.MSG, 0), 0);
		{
			const c = readCmsg();
			note('recvmsgFdOnlyCmsgLen', c.cmsgLen, 20);
			note('recvmsgFdOnlyControllen', c.controllen, 20);
			note('recvmsgFdOnlyFd', c.fd, 88);
		}

		/* ---- the server hanging up is EOF, not a stuck read --------------
		 * ep.close() drops the endpoint's reference on the far end; the
		 * client's next read must see end-of-stream the way a closed unix
		 * socket reads as 0, and its next write must fail. */
		const drained = ep.read ? ep.read(4096) : new Uint8Array(0);
		note('closeDrain', drained.length, 0);
		note('endpointClose', ep.close ? ep.close() : 'x', true);
		note('closeEndpointGone', rt.waylandEndpoints.indexOf(ep), -1);
		note('readAfterServerClose', call(0, fd, L.DATA, 16), 0);
		note('endpointPeerClosed', ep.peerOpen ? ep.peerOpen() : 'x', true);
		const gone = put(L.DATA, 'late');
		note('writeAfterServerClose', call(1, fd, L.DATA, gone), ERR.EPIPE);

		/* ---- sched_yield(24) --------------------------------------------- */
		note('schedYield', call(24), 0);

		/* ---- close gives the numbers back -------------------------------- */
		note('closeMemfd', call(3, mfd), 0);
		note('memfdGone', !!rt.memfds && rt.memfds.has(mfd), false);
		note('closeWayland', call(3, fd), 0);
		note('waylandPairGone', proc.pairFds.has(fd), false);

		return { results };
	};

	/* ---- MAP_SHARED registration (synthetic window table) --------------- */
	const caseShm = async () => {
		const rt = await boot();
		const L = layout(rt);
		const call = (nr, ...args) => Number(rt._guestDispatch(
			BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(args[i] ?? 0))).valueOf());
		const proc = rt.currentProc;
		const maps = () => (Array.isArray(proc.shmMaps) ? proc.shmMaps : []);
		const put = (at, str) => new Uint8Array(rt.guestMemory.buffer)
			.set(new TextEncoder().encode(str), at);

		put(L.NAME, 'wl-pixels');
		const mfd = call(319, L.NAME, 1);
		note('shmMemfd', mfd, '>= 3', mfd >= 3);
		note('shmFtruncate', call(77, mfd, 4096), 0);

		/* A direct module answers mmap(2) out of its own window rows
		 * (`__w_win_table`, read by _readWindowTable).  The busybox guest is
		 * an IR-runtime image with no such table, so the same shape is
		 * synthesized here: one mmap row near the top of guest memory.  The
		 * registration half of case 9 is what is under test, not the
		 * allocator (check-direct-window-node.mjs pins that). */
		const size = rt.guestMemory.buffer.byteLength;
		const host = size - 0x40000;
		const ROW_BASE = 0x70000000n;
		rt.directWindows = {
			rows: [],
			brk: null,
			mmapAt: host,
			mmap: { base: ROW_BASE, host: BigInt(host), size: 0x20000n, kind: 3 },
		};

		const va = call(9, 0, 4096, PROT_RW, MAP_SHARED, mfd, 0);
		note('shmMmapVa', va, Number(ROW_BASE));
		note('shmMapCount', maps().length, 1);
		{
			const m = maps()[0] || {};
			note('shmMapFd', m.fd, mfd);
			note('shmMapVa', Number(m.va), Number(ROW_BASE));
			note('shmMapLen', m.len, 4096);
			note('shmMapOff', m.off, 0);
		}

		/* MAP_PRIVATE is not shared, so nothing to publish to the server.
		 * (The address is the window's next bump slot, not the first one:
		 * only the *registration* is under test here.) */
		const priv = call(9, 0, 4096, PROT_RW, MAP_PRIVATE, mfd, 0);
		note('shmPrivate', priv, '> 0', priv > 0);
		note('shmPrivateCount', maps().length, 1);

		/* A non-memfd descriptor has no shm object behind it. */
		const sock = call(41, AF_UNIX, SOCK_STREAM, 0);
		const sockVa = call(9, 0, 4096, PROT_RW, MAP_SHARED, sock, 0);
		note('shmSockMmap', sockVa, '> 0', sockVa > 0);
		note('shmSockCount', maps().length, 1);

		/* munmap drops every entry that overlaps the range. */
		note('shmMunmap', call(11, va, 4096), 0);
		note('shmMapCountAfter', maps().length, 0);

		/* ... and leaves an unrelated mapping alone. */
		const va2 = call(9, 0, 8192, PROT_RW, MAP_SHARED, mfd, 0);
		note('shmSecond', maps().length, 1);
		note('shmSecondVa', va2, '> 0', va2 > 0);
		note('shmMunmapOther', call(11, Number(ROW_BASE) + 0x10000, 4096), 0);
		note('shmSecondKept', maps().length, 1);

		return { results };
	};

	const cases = { dispatch: caseDispatch, shm: caseShm };
	const run = cases[name];
	if (!run) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}
	let payload;
	try {
		payload = await run();
	} catch (err) {
		payload = { error: String((err && err.stack) || err) };
	}
	process.stdout.write('@@CASE@@' + JSON.stringify(payload) + '\n');
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode: run each case in a child with a hard timeout and assert.
 * ---------------------------------------------------------------------- */
function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 16 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: 'timed out after ' + CASE_TIMEOUT_MS + 'ms' };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-2000) };
	}
	return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

const failures = [];

for (const name of ['dispatch', 'shm']) {
	const r = runCase(name);
	if (r.timedOut || r.error) {
		failures.push(`${name}: ${r.error}`);
		console.log(`[${name}] FAILED: ${r.error}`);
		continue;
	}
	const entries = Object.entries(r.results || {});
	for (const [key, got] of entries) {
		if (!got || got.ok !== true) {
			failures.push(`${name}.${key}: got ${JSON.stringify(got && got.got)}` +
				`, want ${JSON.stringify(got && got.want)}`);
		}
	}
	console.log(`[${name}] ${r.elapsed}ms ${entries.length} checks`);
}

if (failures.length) {
	for (const f of failures) console.log('FAIL - ' + f);
	console.log(`FAIL: wayland client syscall layer (${failures.length} failure(s))`);
	process.exit(1);
}
console.log('PASS: wayland client syscall layer (socket/connect/memfd/ftruncate/mmap/' +
	'munmap/SCM_RIGHTS/sched_yield)');
