/*
 * hostdir-fs.mjs — the synchronous/async bridge for a *host directory* mount.
 *
 * Why a bridge at all
 * -------------------
 * The adapter's syscall path is synchronous: `c6_wasm_fs_*` is an `env` import
 * that must return an i64 on the spot.  The File System Access API is
 * asynchronous (`getFileHandle`, `getFile`, `createWritable`, ...).  The guest
 * therefore runs in its own Worker, and that Worker is allowed to block: it
 * posts one request message and parks in `Atomics.wait` on a SharedArrayBuffer
 * while the page's main thread awaits the real handle call and writes the
 * answer back into the same SAB (then `Atomics.notify`).
 *
 * One SAB holds a small control block plus one payload area:
 *
 *   Int32 ctrl[0]  STATE        0 = request pending, 1 = reply ready
 *   Int32 ctrl[1]  RESULT       >= 0 success, < 0 = -errno
 *   Int32 ctrl[2]  PAYLOAD_LEN  bytes of payload used by the reply
 *   Int32 ctrl[3]  SEQ          request sequence number (diagnostics)
 *   ...            ctrl[4..15]  reserved
 *   Uint8 payload  HOSTFS.PAYLOAD_BYTES of reply data (read() bytes, or JSON)
 *
 * Requests travel as structured-clone messages (paths, offsets, small write
 * buffers), replies travel through the SAB because the guest thread cannot
 * service a message while it is parked.  Exactly one request is in flight at a
 * time: the guest has one thread, and the mount layer only calls this from a
 * syscall.  A timeout means the executor is gone (page closed, Worker torn
 * down); the bridge then marks itself dead so later syscalls fail fast with
 * EOPNOTSUPP instead of each burning another timeout.
 *
 * This module is dependency-free (no DOM, no Node API) so the same code runs
 * in the guest Worker, in the page's main thread and in a `worker_threads`
 * Worker under Node (the acceptance test).
 */

/* Linux x86-64 errno values the mount needs (negative = returned to the guest
 * exactly like the kernel's own errno).  These match vfs.mjs's table; the host
 * mount adds the ones a real file system can produce but a tmpfs cannot. */
export const E = Object.freeze({
	EPERM: -1, ENOENT: -2, EIO: -5, ENXIO: -6, EBADF: -9, EAGAIN: -11,
	EACCES: -13, EFAULT: -14, EBUSY: -16, EEXIST: -17, EXDEV: -18, ENODEV: -19,
	ENOTDIR: -20, EISDIR: -21, EINVAL: -22, EMFILE: -24, ENOTTY: -25,
	ENOSPC: -28, ESPIPE: -29, EROFS: -30, ERANGE: -34, ENAMETOOLONG: -36,
	ENOSYS: -38, ENOTEMPTY: -39, ELOOP: -40, EOVERFLOW: -75,
	EOPNOTSUPP: -95, ETIMEDOUT: -110,
});

/* SAB layout and message names.  The page creates the SAB (only a
 * cross-origin-isolated document may), sends it to the guest Worker, and keeps
 * the same views in the executor. */
export const HOSTFS = Object.freeze({
	CTRL_INTS: 16,
	IDX_STATE: 0,
	IDX_RESULT: 1,
	IDX_PAYLOAD_LEN: 2,
	IDX_SEQ: 3,
	/* Mount/unmount control channel.  A Worker running a wasm guest never
	 * returns to its event loop while the guest waits for input, so it cannot
	 * receive `postMessage` once the shell is up: the page therefore submits
	 * mount/unmount as *commands through the SAB*, and the Worker services them
	 * from its tty idle hook (see worker.js).  The page writes the command JSON
	 * into the payload, bumps IDX_CMD_SEQ, sets IDX_CMD=1; the Worker answers
	 * with IDX_CMD_ACK=seq. */
	IDX_CMD: 4,
	IDX_CMD_SEQ: 5,
	IDX_CMD_ACK: 6,
	CMD_IDLE: 0,
	CMD_PENDING: 1,
	PAYLOAD_BYTES: 1 << 20,
	DEFAULT_TIMEOUT_MS: 20000,
	/* Largest single write request payload (structured clone).  The mount layer
	 * splits bigger writes into this many bytes per round trip. */
	MAX_WRITE_CHUNK: 256 * 1024,
	/* Read-ahead granularity.  A sequential reader (cat, wc, tar, a smb/ssh
	 * transfer) asks for 4 KiB at a time; answering each of those with one SAB
	 * round trip would make the mount latency-bound instead of bandwidth-bound.
	 * The mount layer therefore asks the host for READAHEAD_BYTES at the
	 * current offset (clamped to the payload area) and serves the following
	 * reads from that buffer: one round trip per READAHEAD_BYTES.  Invalidated
	 * on write/truncate/flush of the same file and on unmount. */
	READAHEAD_BYTES: 256 * 1024,
	MSG_REQUEST: 'hostfs-request',
	MSG_MOUNT: 'hostdir-mount',
	MSG_UNMOUNT: 'hostdir-unmount',
	MSG_MOUNTED: 'hostdir-mounted',
});

/** Which reply shape an op produces; used by both ends so they cannot drift. */
export const HOSTFS_OPS = Object.freeze({
	stat: 'json',
	list: 'json',
	read: 'bytes',
	write: 'json',
	truncate: 'json',
	size: 'json',
	creat: 'json',
	mkdir: 'json',
	remove: 'json',
	rename: 'json',
	flush: 'json',
	statfs: 'json',
	/* Drop the executor's metadata caches (the page calls this on every
	 * mount/remount/unmount: anything another app changed becomes visible). */
	refresh: 'json',
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Allocate the control + payload SAB.  `payloadBytes` must be a multiple of 8
 * and at least 4096; the default 1 MiB keeps a `cat` of a megabyte file down to
 * one round trip.
 */
export function createHostFsSab(payloadBytes = HOSTFS.PAYLOAD_BYTES) {
	const bytes = Math.max(4096, Math.floor(Number(payloadBytes) || 0));
	const size = HOSTFS.CTRL_INTS * 4 + bytes;
	const sab = new SharedArrayBuffer((size + 7) & ~7);
	return { sab, ...attachHostFs(sab, bytes) };
}

/** Typed views over a SAB both ends already share. */
export function attachHostFs(sab, payloadBytes = HOSTFS.PAYLOAD_BYTES) {
	if (!(sab instanceof SharedArrayBuffer)) {
		throw new Error('hostdir: a SharedArrayBuffer is required (page must be cross-origin isolated)');
	}
	const bytes = Math.max(4096, Math.floor(Number(payloadBytes) || 0));
	const ctrl = new Int32Array(sab, 0, HOSTFS.CTRL_INTS);
	const payload = new Uint8Array(sab, HOSTFS.CTRL_INTS * 4, bytes);
	return { ctrl, payload, payloadBytes: payload.length };
}

/**
 * Write one reply into the SAB and wake the parked guest.
 *
 * `result` is `{ errno }` (a negative Linux errno), `{ bytes }` or
 * `{ json }`.  A payload larger than the area is answered with -ERANGE rather
 * than truncated: the reader would otherwise take a short read for EOF.
 */
export function replyHostFs(views, result) {
	const { ctrl, payload } = views;
	let errno = 0;
	let len = 0;
	if (result && result.errno) {
		errno = result.errno | 0;
	} else if (result && result.bytes) {
		if (result.bytes.length > payload.length) {
			errno = E.ERANGE;
		} else {
			payload.set(result.bytes);
			len = result.bytes.length;
		}
	} else if (result && result.json !== undefined) {
		const json = encoder.encode(JSON.stringify(result.json));
		if (json.length > payload.length) {
			errno = E.ERANGE;
		} else {
			payload.set(json);
			len = json.length;
		}
	}
	Atomics.store(ctrl, HOSTFS.IDX_RESULT, errno);
	Atomics.store(ctrl, HOSTFS.IDX_PAYLOAD_LEN, len);
	Atomics.store(ctrl, HOSTFS.IDX_STATE, 1);
	Atomics.notify(ctrl, HOSTFS.IDX_STATE, 1);
}

/**
 * The guest-side half: one synchronous `call(op, args)`.
 *
 * `post(message)` hands the request to the executor (a `Worker` or
 * `parentPort`).  The call returns `{ errno }` on failure, `{ bytes }` for
 * byte-returning ops and `{ json }` for structured ones.  It never throws: a
 * syscall path cannot use an exception, and every failure has to become an
 * errno the guest can print.
 */
export const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Page side of the mount/unmount control channel.
 *
 * `command` is `{ cmd: 'mount', point, name }` or `{ cmd: 'unmount' }`; the
 * reply is whatever the Worker produced, always an object with `ok`.  A Worker
 * running the guest cannot process `postMessage`, so this is the only way to
 * mount after boot; `isBusy()` keeps the command from overwriting a request
 * reply that is still being written into the same payload.  The page may not
 * `Atomics.wait` (a browser main thread throws), so this polls.
 */
export async function sendHostCommand(views, command, options = {}) {
	const { ctrl, payload } = views;
	const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : HOSTFS.DEFAULT_TIMEOUT_MS;
	const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : 15;
	const isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false;
	const deadline = Date.now() + timeoutMs;
	while (isBusy()) {
		if (Date.now() >= deadline) return { ok: false, error: 'timeout waiting for an idle host request' };
		await sleepMs(pollMs);
	}
	const bytes = encoder.encode(JSON.stringify(command || {}));
	if (bytes.length > payload.length) return { ok: false, error: 'command payload too large' };
	payload.set(bytes, 0);
	Atomics.store(ctrl, HOSTFS.IDX_PAYLOAD_LEN, bytes.length);
	const seq = (Atomics.load(ctrl, HOSTFS.IDX_CMD_SEQ) + 1) | 0;
	Atomics.store(ctrl, HOSTFS.IDX_CMD_SEQ, seq);
	Atomics.store(ctrl, HOSTFS.IDX_CMD, HOSTFS.CMD_PENDING);
	while (Date.now() < deadline) {
		await sleepMs(pollMs);
		if (Atomics.load(ctrl, HOSTFS.IDX_CMD_ACK) !== seq) continue;
		const len = Atomics.load(ctrl, HOSTFS.IDX_PAYLOAD_LEN);
		/* TextDecoder refuses a view over a SharedArrayBuffer ("must not be
		 * shared"), so copy the reply out of the SAB first. */
		const raw = decoder.decode(payload.slice(0, len));
		try {
			return JSON.parse(raw || '{}');
		} catch {
			return { ok: false, error: 'bad command reply len=' + len + ' raw=' + JSON.stringify(raw.slice(0, 120)) };
		}
	}
	return { ok: false, error: 'timeout waiting for the guest Worker to service the mount command' };
}

/**
 * Worker side: take a pending command (or null).  Called from the tty idle
 * hook, which is the only place a running guest yields control.
 */
export function takeHostCommand(views) {
	const { ctrl, payload } = views;
	if (Atomics.load(ctrl, HOSTFS.IDX_CMD) === HOSTFS.CMD_IDLE) return null;
	const seq = Atomics.load(ctrl, HOSTFS.IDX_CMD_SEQ);
	const len = Atomics.load(ctrl, HOSTFS.IDX_PAYLOAD_LEN);
	let command = null;
	try {
		command = JSON.parse(decoder.decode(payload.slice(0, len)) || 'null');
	} catch {
		command = null;
	}
	return { seq, command };
}

/** Worker side: publish the command result and clear the pending flag. */
export function replyHostCommand(views, seq, result) {
	const { ctrl, payload } = views;
	const bytes = encoder.encode(JSON.stringify(result || {}));
	const len = Math.min(bytes.length, payload.length);
	payload.set(bytes.subarray(0, len), 0);
	Atomics.store(ctrl, HOSTFS.IDX_PAYLOAD_LEN, len);
	Atomics.store(ctrl, HOSTFS.IDX_CMD_ACK, seq | 0);
	Atomics.store(ctrl, HOSTFS.IDX_CMD, HOSTFS.CMD_IDLE);
}

export class HostFsBridge {
	constructor({ sab, payloadBytes, post, timeoutMs, log } = {}) {
		const views = attachHostFs(sab, payloadBytes);
		this.ctrl = views.ctrl;
		this.payload = views.payload;
		this.payloadBytes = views.payloadBytes;
		if (typeof post !== 'function') throw new Error('hostdir: bridge needs a post() function');
		this.post = post;
		this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : HOSTFS.DEFAULT_TIMEOUT_MS;
		this.log = typeof log === 'function' ? log : () => {};
		this.live = true;
		this.deadReason = '';
		this.seq = 0;
		this.stats = { calls: 0, bytesRead: 0, bytesWritten: 0, timeouts: 0, errors: 0 };
		Atomics.store(this.ctrl, HOSTFS.IDX_STATE, 0);
	}

	/** Fail fast from now on (unmount, Worker teardown, timeout). */
	close(reason = '') {
		this.live = false;
		this.deadReason = String(reason || '');
		/* Wake a reader that is already parked: it sees STATE=1 and RESULT
		 * -EOPNOTSUPP instead of waiting for its own timeout. */
		Atomics.store(this.ctrl, HOSTFS.IDX_RESULT, E.EOPNOTSUPP);
		Atomics.store(this.ctrl, HOSTFS.IDX_PAYLOAD_LEN, 0);
		Atomics.store(this.ctrl, HOSTFS.IDX_STATE, 1);
		Atomics.notify(this.ctrl, HOSTFS.IDX_STATE, 1);
	}

	call(op, args = {}) {
		const shape = HOSTFS_OPS[op];
		if (!shape) return { errno: E.ENOSYS };
		if (!this.live) return { errno: E.EOPNOTSUPP };
		this.stats.calls += 1;
		Atomics.store(this.ctrl, HOSTFS.IDX_STATE, 0);
		const seq = (this.seq = (this.seq + 1) | 0);
		Atomics.store(this.ctrl, HOSTFS.IDX_SEQ, seq);
		try {
			this.post({ type: HOSTFS.MSG_REQUEST, op, seq, args });
		} catch (err) {
			this.close(`post failed: ${err && err.message}`);
			return { errno: E.EIO };
		}
		const waited = Atomics.wait(this.ctrl, HOSTFS.IDX_STATE, 0, this.timeoutMs);
		if (waited === 'timed-out') {
			this.stats.timeouts += 1;
			this.close(`timeout after ${this.timeoutMs} ms on ${op}`);
			this.log(`hostdir: ${op} timed out after ${this.timeoutMs} ms; host mount disabled`);
			return { errno: E.EIO };
		}
		const result = Atomics.load(this.ctrl, HOSTFS.IDX_RESULT) | 0;
		if (result < 0) {
			this.stats.errors += 1;
			return { errno: result };
		}
		const len = Atomics.load(this.ctrl, HOSTFS.IDX_PAYLOAD_LEN) | 0;
		if (shape === 'bytes') {
			const bytes = this.payload.slice(0, Math.max(0, len));
			this.stats.bytesRead += bytes.length;
			return { bytes };
		}
		if (len <= 0) return { json: {} };
		try {
			/* `.slice()`, not `.subarray()`: TextDecoder rejects a view over a
			 * SharedArrayBuffer. */
			return { json: JSON.parse(decoder.decode(this.payload.slice(0, len))) };
		} catch {
			return { errno: E.EIO };
		}
	}

	/* Convenience wrappers: the mount layer asks for one shape explicitly so a
	 * protocol mistake is an errno, not an exception. */
	json(op, args) {
		const r = this.call(op, args);
		if (r.errno) return { errno: r.errno };
		return { json: r.json || {} };
	}

	bytes(op, args) {
		const r = this.call(op, args);
		if (r.errno) return { errno: r.errno };
		return { bytes: r.bytes || new Uint8Array(0) };
	}

	countBytes(n) {
		this.stats.bytesWritten += n | 0;
	}
}

/**
 * Map a DOMException from the File System Access API to a Linux errno.
 *
 * `fallback` covers the context-sensitive cases: `TypeMismatchError` means
 * "directory where a file was expected" (EISDIR) or the reverse (ENOTDIR), so
 * each call site passes the errno that matches what it asked for.
 */
export function domErrorToErrno(err, fallback = E.EIO) {
	const name = err && err.name ? String(err.name) : '';
	switch (name) {
		case 'NotFoundError': return E.ENOENT;
		case 'NotAllowedError': return E.EACCES;
		case 'SecurityError': return E.EACCES;
		case 'NoModificationAllowedError': return E.EACCES;
		case 'QuotaExceededError': return E.ENOSPC;
		case 'InvalidModificationError': return E.EPERM;
		case 'TypeMismatchError': return fallback;
		case 'InvalidStateError': return E.EBADF;
		case 'AbortError': return E.EIO;
		case 'NotReadableError': return E.EIO;
		case 'DataError': return E.EINVAL;
		case 'SyntaxError': return E.EINVAL;
		case 'NotSupportedError': return E.EOPNOTSUPP;
		default: break;
	}
	if (typeof DOMException !== 'function' || !(err instanceof DOMException)) {
		/* A plain Error is a bug in the executor (not the OS): report EIO but
		 * keep the message for the page log. */
		if (err && typeof err.message === 'string') return fallback;
	}
	return fallback;
}

/* ---- persisted directory handle (survives a reload) --------------------- */

const IDB_NAME = 'c6os-hostdir';
const IDB_STORE = 'handles';
const IDB_KEY = 'last';

/** `showDirectoryPicker` exists only in Chromium (and only in a secure
 * context); Firefox/Safari have neither the picker nor the write path. */
export function fileSystemAccessSupported() {
	return typeof globalThis.showDirectoryPicker === 'function' &&
		typeof globalThis.FileSystemDirectoryHandle === 'function';
}

function idbOpen() {
	return new Promise((resolve, reject) => {
		if (typeof indexedDB === 'undefined' || !indexedDB) {
			reject(new Error('IndexedDB is unavailable'));
			return;
		}
		const req = indexedDB.open(IDB_NAME, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
	});
}

function idbTransaction(mode, run) {
	return idbOpen().then((db) => new Promise((resolve, reject) => {
		const tx = db.transaction(IDB_STORE, mode);
		const store = tx.objectStore(IDB_STORE);
		let value;
		try {
			value = run(store);
		} catch (err) {
			reject(err);
			return;
		}
		tx.oncomplete = () => {
			db.close();
			resolve(value && value.result !== undefined ? value.result : value);
		};
		tx.onerror = () => {
			db.close();
			reject(tx.error || new Error('IndexedDB transaction failed'));
		};
		tx.onabort = () => {
			db.close();
			reject(tx.error || new Error('IndexedDB transaction aborted'));
		};
	}));
}

/**
 * Store the granted directory handle *and its mount point* so a reload can
 * offer a one-click re-attach at the same path.  The handle carries no data,
 * only the browser's grant; the record is `{handle, point, savedAt}`.
 */
export async function persistHostDir(handle, point = '/host') {
	if (!handle) return false;
	const record = { handle, point: String(point || '/host'), savedAt: Date.now() };
	try {
		await idbTransaction('readwrite', (store) => store.put(record, IDB_KEY));
		return true;
	} catch {
		return false;
	}
}

/**
 * Read the saved record back.  Returns `{handle, point}` or `null`.
 *
 * A record written by the first version of this feature is a bare handle
 * (`kind === 'directory'`): it is read as `/host`, the old fixed point.
 */
export async function loadHostDir() {
	try {
		const record = await idbTransaction('readonly', (store) => store.get(IDB_KEY));
		if (!record) return null;
		if (record.kind === 'directory' && typeof record.getFileHandle === 'function') {
			return { handle: record, point: '/host' };
		}
		if (record.handle && record.handle.kind === 'directory') {
			return { handle: record.handle, point: normMountPoint(record.point || '/host') };
		}
		return null;
	} catch {
		return null;
	}
}

export async function forgetHostDir() {
	try {
		await idbTransaction('readwrite', (store) => store.delete(IDB_KEY));
		return true;
	} catch {
		return false;
	}
}

/**
 * Permission state for a handle: 'granted' | 'prompt' | 'denied'.
 *
 * `request: true` may only be used from a user gesture (a button click) --
 * `requestPermission()` rejects otherwise.  Reloaded pages start at 'prompt'
 * for a persisted handle, which is why the page offers the button instead of
 * silently re-mounting.
 */
export async function hostDirPermission(handle, mode = 'readwrite', { request = false } = {}) {
	if (!handle) return 'denied';
	/* OPFS handles and test doubles have no permission methods: the page's own
	 * origin scoping is the grant, so there is nothing to ask. */
	if (typeof handle.queryPermission !== 'function') return 'granted';
	try {
		let state = await handle.queryPermission({ mode });
		if (state === 'granted' || !request) return state;
		if (typeof handle.requestPermission === 'function') {
			state = await handle.requestPermission({ mode });
		}
		return state;
	} catch {
		return 'denied';
	}
}

/** Normalize a mount point: always absolute, no trailing slash, '/' refused. */
export function normMountPoint(point = '/host') {
	const raw = String(point || '/host');
	if (!raw.startsWith('/')) throw new Error('hostdir: mount point must be absolute');
	const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
	if (!parts.length) throw new Error('hostdir: refusing to mount over /');
	if (parts.some((p) => p === '..')) throw new Error('hostdir: mount point may not contain ..');
	return '/' + parts.join('/');
}

/**
 * Validate a *user-typed* mount point.  Returns
 *
 *   { ok: true,  point: '/mnt/usb', code: 'ok', message: '' }
 *   { ok: false, point: '', code: 'root', message: 'refusing to mount over /: ...' }
 *
 * The code is stable (tests assert on it) and the message is what the HUD
 * prints, so a rejection never leaves the user guessing.  One implementation is
 * shared by the page (syntax, for instant feedback while typing) and by the
 * guest Worker (authoritative: nesting against live mounts and collision with
 * the read-only image), so the two can never drift.
 *
 * `options.reserved`   mount points that may not be *entered* by another mount
 *                      ('/host' always, plus every live mount).
 * `options.exists`     what the image/tmpfs already has there:
 *                      null | { kind: 'dir'|'file'|'symlink'|'chr', entries: [names] }.
 *                      A non-empty directory is refused: shadowing image content
 *                      is the unsafe default (the guest would silently lose
 *                      /etc/hosts and friends for the whole session).
 */
export function validateMountPoint(point, options = {}) {
	const raw = String(point == null ? '' : point);
	const fail = (code, message) => ({ ok: false, point: '', code, message });
	if (raw === '') {
		return fail('empty', 'mount point is empty: use an absolute path such as /host or /mnt/usb');
	}
	if (!raw.startsWith('/')) {
		return fail('not-absolute', 'mount point must be an absolute path starting with /: got "' + raw + '"');
	}
	if (raw === '/') {
		return fail('root', 'refusing to mount over /: that would hide the whole image; use a directory such as /host or /mnt/usb');
	}
	if (raw.length > 1 && raw.endsWith('/')) {
		return fail('trailing-slash', 'mount point must not end with /: write "' + raw.replace(/\/+$/, '') + '" (no trailing slash)');
	}
	if (raw.includes('//')) {
		return fail('empty-segment', 'mount point must not contain an empty path segment (//): got "' + raw + '"');
	}
	const parts = raw.slice(1).split('/');
	for (const part of parts) {
		if (part === '.') {
			return fail('dot-segment', 'mount point must not contain a . segment: got "' + raw + '"');
		}
		if (part === '..') {
			return fail('dot-segment', 'mount point must not contain a .. segment: got "' + raw + '"');
		}
		if (part.length > 64) {
			return fail('too-long', 'mount point segment "' + part.slice(0, 16) + '..." is longer than 64 characters');
		}
		if (/[\u0000\\]/.test(part)) {
			return fail('bad-char', 'mount point must not contain a backslash or NUL byte');
		}
	}
	const norm = raw;
	const reserved = Array.isArray(options.reserved) ? options.reserved : [];
	for (const r of reserved) {
		if (!r || r === '/') continue;
		if (norm !== r && norm.startsWith(r + '/')) {
			return fail('nested', 'mount point ' + norm + ' is inside the existing mount ' + r +
				'; nested mounts are not supported - unmount ' + r + ' first or pick a point outside it');
		}
		if (norm !== r && r.startsWith(norm + '/')) {
			return fail('nested', 'mount point ' + norm + ' contains the existing mount ' + r +
				'; that mount would be hidden - pick a point outside ' + r);
		}
	}
	const exists = options.exists || null;
	if (exists) {
		if (exists.kind && exists.kind !== 'dir') {
			return fail('image-file', 'mount point ' + norm + ' already exists in the read-only image as a ' +
				exists.kind + ', not a directory; pick an empty directory such as /mnt/usb');
		}
		const entries = Array.isArray(exists.entries) ? exists.entries : [];
		if (entries.length > 0) {
			const head = entries.slice(0, 6).join(', ');
			const more = entries.length > 6 ? ', ... (' + entries.length + ' entries)' : '';
			return fail('image-collision', 'refusing to mount at ' + norm + ': the read-only image already has ' +
				entries.length + ' entr' + (entries.length === 1 ? 'y' : 'ies') + ' there (' + head + more + '), and ' +
				'shadowing image content is not supported (the guest would lose ' + norm + ' for the whole session); ' +
				'pick an empty directory such as /mnt/usb');
		}
	}
	return { ok: true, point: norm, code: 'ok', message: '' };
}
