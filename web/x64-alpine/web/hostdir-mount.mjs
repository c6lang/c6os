/*
 * hostdir-mount.mjs — the mount table that puts a user-granted host directory
 * into the guest's file system.
 *
 * The image VFS (`vfs.mjs`, class ImageFs) stays the single source of truth for
 * the Alpine rootfs and its tmpfs; this class wraps it as a *facade* with the
 * exact same method contracts (`open/read/write/close/fstat/lseek/stat/access/
 * mkdir/getdents64/readlinkat/unlink/rename/symlink/link/mknod/chmod/chown/
 * fchown/fsync/chdir/umask/pread64/statfs/statx/utimensat/...`) and adds:
 *
 *   - a mount table with longest-prefix match.  Every path is resolved against
 *     the VFS cwd/dirfd by the image layer (`inner.resolvePath`), then, if it
 *     falls under a mount point, handed to that mount's backend instead of the
 *     image table.  Everything else is delegated, unchanged.
 *   - one new backend: `HostDirFs`, a bridge to the page's
 *     FileSystemDirectoryHandle (see hostdir-fs.mjs / hostdir-executor.mjs).
 *     It is synchronous from the guest's point of view: the call parks in
 *     Atomics.wait while the page awaits the real handle call.
 *   - the mount point itself, injected into the image's node table as an
 *     ordinary directory, so `ls /` lists `host` and `stat /host` works
 *     without any change to vfs.mjs.  Unmounting removes that node again, so
 *     the directory disappears cleanly (fds on it then report -ENOENT).
 *
 * Why a facade instead of editing ImageFs: the image layer is edited by other
 * work in progress, and the mount contract is "the image is the default
 * backend".  A wrapper keeps the image code untouched and makes the host
 * backend a drop-in: `new MountedFs(new ImageFs(manifest, blob))`.
 *
 * Semantics that are deliberately *not* POSIX, and the honest errno for them:
 *
 *   chmod/fchmod/chown  -EPERM   the browser has no permission bits
 *   symlink/link/mknod  -EOPNOTSUPP  no symlinks/hardlinks in the API
 *   utimensat/futimens  -EOPNOTSUPP  no utimes in the API (mtime is the file's
 *                                    last write time from File.lastModified)
 *   rename old->new across an image path and a host path: -EXDEV (different
 *   file systems), never a silent copy.
 *
 * Host files report mode 0644 and directories 0755 (documented default: the
 * API exposes no permissions, so the guest gets the conventional read-write
 * file / traversable directory bits; the page's grant, not st_mode, is what
 * actually gates access).
 */

import { writeStat, writeStatx, writeStatfs } from './vfs.mjs';
import { E, HOSTFS, normMountPoint, validateMountPoint } from './hostdir-fs.mjs';

const O_ACCMODE = 3;
const O_CREAT = 0x40;
const O_EXCL = 0x80;
const O_TRUNC = 0x200;
const O_APPEND = 0x400;
const O_DIRECTORY = 0x10000;
const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_EMPTY_PATH = 0x1000;
const RENAME_NOREPLACE = 1;

const DIR_DEFAULT_MODE = 0o755;
const FILE_DEFAULT_MODE = 0o644;

const EMPTY = new Uint8Array(0);

/* Monotonic clock for the perf counters.  High resolution where the platform
 * has it (Node, Worker); Date.now() is only a fallback so this module stays
 * dependency-free. */
const nowMs = (typeof performance === 'object' && performance && typeof performance.now === 'function')
	? () => performance.now()
	: () => Date.now();

/* Same normalization as vfs.mjs's module-local norm() (not exported there). */
function normGuest(p) {
	const out = [];
	for (const part of String(p).split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') { out.pop(); continue; }
		out.push(part);
	}
	return '/' + out.join('/');
}

function dirnameOf(p) {
	const i = p.lastIndexOf('/');
	return i <= 0 ? '/' : p.slice(0, i);
}

/**
 * One mounted host directory.
 *
 * `bridge` is a `HostFsBridge` (hostdir-fs.mjs); the backend never holds the
 * FileSystemDirectoryHandle itself — that stays in the executor on the page
 * side, so the guest Worker cannot leak or forge a host path.
 */
export class HostDirFs {
	constructor({ point, bridge, name = '' } = {}) {
		if (!bridge || typeof bridge.call !== 'function') {
			throw new Error('hostdir: mount needs a HostFsBridge');
		}
		this.point = normMountPoint(point || '/host');
		this.bridge = bridge;
		this.name = String(name || '');
		this.payloadBytes = bridge.payloadBytes || HOSTFS.PAYLOAD_BYTES;
		this.inoByRel = new Map();
		/* Bumped by every mutation that can change file bytes (write, truncate,
		 * flush, rename).  Each fd's read-ahead buffer remembers the epoch it
		 * was filled in; a mismatch drops it, so a reader never serves bytes
		 * from before another fd's write. */
		this.writeEpoch = 0;
		/* Bridge round trips and the time spent parked in them (the mount's
		 * share of a syscall's latency; see perf()). */
		this.calls = 0;
		this.busyMicros = 0;
		this.timeouts = 0;
	}

	get live() { return this.bridge.live !== false; }

	call(op, args) { return this.bridge.call(op, args); }
}

export class MountedFs {
	/**
	 * @param {ImageFs} inner the image + tmpfs VFS (the default backend)
	 * @param {{log?: (line: string) => void}} [options]
	 */
	constructor(inner, { log } = {}) {
		if (!inner || typeof inner.open !== 'function') {
			throw new Error('hostdir: MountedFs needs an ImageFs');
		}
		this.inner = inner;
		this.log = typeof log === 'function' ? log : () => {};
		/* Active mounts, longest point first (longest-prefix match). */
		this.mounts = [];
		/* Every point ever mounted: a path under a removed mount answers
		 * -ENOENT instead of falling through to the image table. */
		this.mountPoints = new Set();
		this._nextIno = 500000;
		this.hostOps = 0;
		this.busyMicros = 0;
		/* Bridge calls by op (perf report: proves the granularity). */
		this.opCounts = {};
		/* Directory listing cache: rel -> {epoch, byName: Map(name -> entry)}.
		 * `ls -l` lstat()s every entry it just read; answering those from the
		 * listing the directory read already fetched is what keeps a 2000-entry
		 * `ls -lR` at one round trip *per directory* instead of one per entry
		 * (see perf() and the perf case of tests/check-hostdir-node.mjs). */
		this.dirents = new Map();
		/* One generation for the whole mount: every mutation below (and every
		 * mount/unmount) bumps it and drops the listings, so a cached entry is
		 * never older than the guest's own last change.  Changes made by other
		 * applications on the host are not observed until then (documented
		 * stale window; the page calls the executor's `refresh` on remount). */
		this.metaEpoch = 1;
		/* Cache hit/miss counters (perf report only). */
		this.statHits = 0;
		this.statMisses = 0;
		this.lists = 0;
		/* A host mount is a *different* file system (that is why a rename
		 * across it is EXDEV), so it must report its own st_dev: busybox
		 * `df <path>`, `find -xdev`, `stat -c %d` and any mount-boundary walk
		 * compare st_dev.  Without it `df /mnt/usb` answers with the image's
		 * rootfs line. */
		this._nextDev = 0x1001;
		this._injected = new Map();  // point -> [paths this wrapper added to inner.nodes]
	}

	/* ---- mount table ---------------------------------------------------- */

	/**
	 * Attach a host directory at `point`.  Re-mounting the same point replaces
	 * the previous backend (the old bridge is closed by the caller).
	 */
	mount({ point = '/host', bridge, name = '' } = {}) {
		const host = new HostDirFs({ point, bridge, name });
		/* Stable for the lifetime of this Worker: two mounts never share it. */
		host.dev = this._nextDev;
		this._nextDev = this._nextDev >= 0x1ffff ? 0x1001 : this._nextDev + 1;
		this.mounts = this.mounts.filter((m) => m.point !== host.point);
		this.mounts.push(host);
		this.mounts.sort((a, b) => b.point.length - a.point.length);
		this.mountPoints.add(host.point);
		this._injectMountPoint(host.point);
		const node = this.inner.nodes.get(host.point);
		if (node) host.inoByRel.set('', node.ino);
		this._bumpMeta();
		this.invalidateDirents();
		return host;
	}

	/** Detach the mount at `point` (or the given mount object).  Idempotent. */
	unmount(point) {
		let p;
		try {
			p = normMountPoint(point || '/host');
		} catch {
			return null;
		}
		const host = this.mounts.find((m) => m.point === p) || null;
		if (!host) return null;
		this.mounts = this.mounts.filter((m) => m !== host);
		/* The point stays in mountPoints: stale fds/paths under it must answer
		 * ENOENT rather than resolve into a read-only image path. */
		this._removeInjected(host.point);
		this._bumpMeta();
		this.invalidateDirents();
		return host;
	}

	/** Detach every mount that uses `bridge` (remount: the same handle, a new
	 * point).  Returns how many were removed. */
	unmountByBridge(bridge) {
		let n = 0;
		for (const m of [...this.mounts]) {
			if (m.bridge !== bridge) continue;
			if (this.unmount(m.point)) n += 1;
		}
		return n;
	}

	/** True when `path` is under an active mount (its point included). */
	mountFor(path) {
		const p = String(path == null ? '' : path);
		for (const m of this.mounts) {
			if (p === m.point || p.startsWith(m.point + '/')) return m;
		}
		return null;
	}

	isFormerMountPath(path) {
		const p = String(path == null ? '' : path);
		for (const point of this.mountPoints) {
			if (p === point || p.startsWith(point + '/')) return true;
		}
		return false;
	}

	/** Mount-relative path ('' for the mount point itself). */
	relOf(m, path) {
		if (path === m.point) return '';
		return path.slice(m.point.length + 1);
	}

	_ino(m, rel) {
		let ino = m.inoByRel.get(rel);
		if (ino === undefined) {
			ino = this._nextIno++;
			m.inoByRel.set(rel, ino);
		}
		return ino;
	}

	/* Add the mount point (and any missing ancestor) to the image node table as
	 * a plain directory: that is what makes `ls /` and `stat /host` see it. */
	_injectMountPoint(point) {
		if (this._injected.has(point)) return;
		const added = [];
		const parts = point.split('/').filter(Boolean);
		let cur = '';
		for (let i = 0; i < parts.length; i += 1) {
			cur += '/' + parts[i];
			if (this.inner.nodes.has(cur)) continue;
			this.inner.nodes.set(cur, {
				path: cur,
				kind: 'dir',
				mode: DIR_DEFAULT_MODE,
				ino: this._nextIno++,
				mtimeMs: Date.now(),
				data: null,
			});
			added.push(cur);
		}
		this._injected.set(point, added);
	}

	_removeInjected(point) {
		const added = this._injected.get(point);
		if (!added) return;
		for (const p of added) {
			const node = this.inner.nodes.get(p);
			if (node && node.kind === 'dir') this.inner.nodes.delete(p);
		}
		this._injected.delete(point);
	}

	/** Every host dirent cache is stale after a mutation. */
	invalidateDirents() {
		if (typeof this.inner.invalidateDirents === 'function') this.inner.invalidateDirents();
		for (const e of this.inner.fds.values()) {
			if (!e.hostMount) continue;
			delete e.dirents;
			delete e.direntPos;
		}
	}

	/* ---- mount-point selection ------------------------------------------ */

	/**
	 * What the image (and its tmpfs) already has at `point`.  This is the
	 * read-only side of a mount-point decision: null when the path is free,
	 * otherwise the kind and the entry names the mount would cover.
	 */
	imageAt(point) {
		const p = normGuest(point);
		const node = this.inner.nodes.get(p);
		const isTmpDir = this.inner.tmpdirs ? this.inner.tmpdirs.has(p) : false;
		if (!node && !isTmpDir) return null;
		if (node && node.kind !== 'dir') return { kind: node.kind, entries: [] };
		return { kind: 'dir', entries: this._childrenOf(p) };
	}

	/** Direct children of an image/tmpfs directory, sorted. */
	_childrenOf(base) {
		const seen = new Set();
		const push = (p) => {
			const dir = dirnameOf(p);
			if (dir !== base) return;
			const name = p.slice(p.lastIndexOf('/') + 1);
			if (!name || seen.has(name)) return;
			seen.add(name);
		};
		for (const p of this.inner.nodes.keys()) push(p);
		if (this.inner.tmpdirs) for (const p of this.inner.tmpdirs) push(p);
		if (this.inner.tmpfiles) for (const p of this.inner.tmpfiles.keys()) push(p);
		return [...seen].sort();
	}

	/**
	 * Validate a user-typed mount point against the live mount table and the
	 * read-only image.  `/host` is always reserved, so a nested mount such as
	 * `/host/sub` is refused even before anything is mounted there (the default
	 * point must behave the same whether or not it is currently in use).
	 */
	validateMountPoint(point) {
		const reserved = ['/host', ...this.mounts.map((m) => m.point)];
		let exists = null;
		try {
			exists = this.imageAt(normMountPoint(point));
		} catch {
			exists = null;   // a syntactically bad point is rejected below
		}
		return validateMountPoint(point, { reserved, exists });
	}

	/**
	 * `/proc/mounts` lines for the active mounts, in mount order.  The device
	 * name is the fstype (`hostdir`), never the host path or the directory
	 * name: the guest must not learn anything about where the bytes live.
	 */
	procMounts() {
		return this.mounts
			.slice()
			.sort((a, b) => (a.point < b.point ? -1 : a.point > b.point ? 1 : 0))
			.map((m) => `hostdir ${m.point} hostdir rw,nosuid,nodev,relatime 0 0`);
	}

	/** Bridge traffic and time for the perf report: one snapshot object. */
	perf() {
		return {
			calls: this.hostOps,
			micros: Math.round(this.busyMicros),
			mounts: this.mounts.length,
			readahead: HOSTFS.READAHEAD_BYTES,
			ops: { ...this.opCounts },
			statHits: this.statHits,
			statMisses: this.statMisses,
			lists: this.lists,
			epoch: this.metaEpoch,
			cachedDirs: this.dirents.size,
		};
	}

	/* statx carries dev as major/minor at the end of the struct. */
	_applyStatxDev(mem, ptr, m) {
		const dv = new DataView(mem.buffer, ptr >>> 0, 256);
		const dev = (m.dev || 1) >>> 0;
		dv.setUint32(136, (dev >>> 8) & 0xfffff, true);   // stx_dev_major
		dv.setUint32(140, dev & 0xff, true);              // stx_dev_minor
		/* The mount id changes when the point changes, like a real remount. */
		dv.setBigUint64(144, BigInt(1000 + (dev & 0xfff)), true);   // stx_mnt_id
	}

	/* Give a host-path stat/statx the mount's own st_dev (see `_nextDev`). */
	_applyDev(mem, ptr, m) {
		new DataView(mem.buffer, ptr >>> 0, 8).setBigUint64(0, BigInt(m.dev || 1), true);
	}

	/* ---- metadata cache (round trips saved, see `dirents` above) --------- */

	/** Any change to the mount's own tree/bytes invalidates every listing. */
	_bumpMeta() {
		this.metaEpoch += 1;
		if (this.dirents.size) this.dirents.clear();
	}

	/** The entry for `rel` from its parent's cached listing, or null. */
	_cachedEntry(m, rel) {
		if (rel === '') return { kind: 'dir', size: 4096, mtimeMs: 0, name: '' };
		const idx = rel.lastIndexOf('/');
		const parentRel = idx < 0 ? '' : rel.slice(0, idx);
		const name = rel.slice(idx + 1);
		const listing = this.dirents.get(parentRel);
		if (!listing || listing.epoch !== this.metaEpoch) return null;
		const ent = listing.byName.get(name);
		return ent ? { kind: ent.kind, size: ent.size, mtimeMs: ent.mtimeMs, name } : null;
	}

	/** Remember one directory read, so the following lstat()s are local. */
	_storeListing(rel, entries) {
		const byName = new Map();
		for (const ent of entries) {
			if (ent.name === '.' || ent.name === '..') continue;
			byName.set(ent.name, ent);
		}
		this.dirents.set(rel, { epoch: this.metaEpoch, byName });
	}

	/**
	 * `stat` with the listing cache in front of the bridge.  A miss always
	 * asks the host (nothing is answered negatively from cache, so a file that
	 * appeared outside the guest is not hidden behind a stale "not found").
	 */
	_stat(m, rel) {
		const hit = this._cachedEntry(m, rel);
		if (hit) { this.statHits += 1; return { json: hit }; }
		this.statMisses += 1;
		return this._call(m, 'stat', { path: rel });
	}

	/* ---- shared helpers ------------------------------------------------- */

	_resolve(mem, dirfd, pathPtr) {
		const p = this.inner.readCString(mem, pathPtr);
		if (p === null) return { err: E.EFAULT };
		const r = this.inner.resolvePath(p, dirfd);
		if (r.err) return { err: r.err };
		return { path: r.path };
	}

	/* Resolve a path argument and say which backend owns it. */
	_target(mem, dirfd, pathPtr) {
		const r = this._resolve(mem, dirfd, pathPtr);
		if (r.err) return { err: r.err };
		const host = this.mountFor(r.path);
		if (host) return { path: r.path, host, rel: this.relOf(host, r.path) };
		return { path: r.path, host: null };
	}

	_hostEntry(fd) {
		const e = this.inner.fds.get(fd | 0);
		return e && e.hostMount ? e : null;
	}

	_liveMount(e) {
		const m = e && e.hostMount;
		return m && m.live && this.mounts.indexOf(m) >= 0 ? m : null;
	}

	_call(m, op, args) {
		this.hostOps += 1;
		this.opCounts[op] = (this.opCounts[op] || 0) + 1;
		m.calls += 1;
		const t0 = nowMs();
		const r = m.call(op, args);
		const dt = (nowMs() - t0) * 1000;
		m.busyMicros += dt;
		this.busyMicros += dt;
		if (r && r.errno === E.ETIMEDOUT) m.timeouts += 1;
		return r;
	}

	/* A VFS node for a host entry.  writeStat()/writeStatx() take st_size from
	 * node.data.length, so a host file carries a length-only shim; no code
	 * outside this module reads `data` of a host node (every file syscall for a
	 * host path is answered here, never by ImageFs). */
	_hostNode(m, rel, st) {
		const isDir = !st || st.kind === 'dir';
		const size = isDir ? 4096 : Math.max(0, Number(st.size) || 0) | 0;
		return {
			path: rel ? m.point + '/' + rel : m.point,
			kind: isDir ? 'dir' : 'file',
			mode: isDir ? DIR_DEFAULT_MODE : FILE_DEFAULT_MODE,
			ino: this._ino(m, rel),
			mtimeMs: Number((st && st.mtimeMs) || 0),
			data: { length: size },
			hostMount: m,
			hostRel: rel,
		};
	}

	_readPack(mem, fd, e, bufPtr, count) {
		let written = 0;
		while (e.direntPos < e.dirents.length) {
			const ent = e.dirents[e.direntPos];
			const name = new TextEncoder().encode(ent.name);
			const reclen = (19 + name.length + 1 + 7) & ~7;
			if (written + reclen > count) break;
			const off = (bufPtr >>> 0) + written;
			new Uint8Array(mem.buffer).fill(0, off, off + reclen);
			const dv = new DataView(mem.buffer, off, reclen);
			dv.setBigUint64(0, BigInt(ent.ino || 0), true);
			dv.setBigInt64(8, BigInt(e.direntPos + 1), true);
			dv.setUint16(16, reclen, true);
			dv.setUint8(18, ent.type & 0xff);
			new Uint8Array(mem.buffer).set(name, off + 19);
			written += reclen;
			e.direntPos += 1;
		}
		return written;
	}

	/* ---- filesystem calls the adapter imports --------------------------- */

	open(mem, dirfd, pathPtr, pathLen, flags, mode) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.open(mem, dirfd, pathPtr, pathLen, flags, mode);
		}
		const m = t.host;
		const rel = t.rel;
		const acc = flags & O_ACCMODE;
		const wantDir = (flags & O_DIRECTORY) !== 0;
		let st;
		const got = this._stat(m, rel);
		if (got.errno) {
			if (got.errno !== E.ENOENT) return got.errno;
			if (!(flags & O_CREAT)) return E.ENOENT;
			if (rel === '') return E.EEXIST;          /* O_CREAT on the mount point */
			/* The parent must exist and be a directory: no implicit mkdir. */
			const parentRel = rel.indexOf('/') < 0 ? '' : rel.slice(0, rel.lastIndexOf('/'));
			const pst = this._stat(m, parentRel);
			if (pst.errno) return pst.errno;
			if (!pst.json || pst.json.kind !== 'dir') return E.ENOTDIR;
			const created = this._call(m, 'creat', { path: rel });
			if (created.errno) return created.errno;
			st = created.json;
			this._bumpMeta();
			this.invalidateDirents();
		} else {
			st = got.json;
			if ((flags & O_CREAT) && (flags & O_EXCL)) return E.EEXIST;
		}
		if (wantDir && st.kind !== 'dir') return E.ENOTDIR;
		if (acc !== 0 && st.kind === 'dir') return E.EISDIR;
		if ((flags & O_TRUNC) && st.kind === 'file' && acc !== 0) {
			const tr = this._call(m, 'truncate', { path: rel, size: 0 });
			if (tr.errno) return tr.errno;
			m.writeEpoch += 1;
			this._bumpMeta();
			st = { ...st, size: 0 };
		}
		const node = this._hostNode(m, rel, st);
		const entry = st.kind === 'dir'
			? { kind: 'dir', path: t.path, pos: 0, node, hostMount: m, hostRel: rel }
			: {
				kind: 'hostfile', path: t.path, pos: 0, node, hostMount: m, hostRel: rel,
				writable: acc === 1 || acc === 2,
				append: (flags & O_APPEND) !== 0,
			};
		const fd = this.inner.allocFd(entry);
		return fd < 0 ? fd : fd;
	}

	/**
	 * One host read for a parked syscall, with read-ahead.
	 *
	 * The guest asks for N bytes (4 KiB is what cat/wc/tar use).  Asking the
	 * host for exactly those bytes costs one SAB round trip each time, which
	 * makes a sequential reader latency-bound: 4 KiB per ~0.1-0.3 ms.  So the
	 * first read at an offset asks for READAHEAD_BYTES (clamped to the payload
	 * area), returns what the caller asked for, and keeps the rest in `e.ra`;
	 * the following reads are served from that buffer.  A short reply means
	 * EOF, so the buffer is dropped.  Any mutation bumps the mount's
	 * `writeEpoch`, which invalidates every fd's buffer (a reader never serves
	 * bytes from before another fd's write).
	 */
	_hostRead(mem, m, e, bufPtr, want, pos) {
		const ra = e.ra;
		if (ra && e.raEpoch === m.writeEpoch && pos >= ra.start && pos + want <= ra.start + ra.bytes.length) {
			new Uint8Array(mem.buffer).set(ra.bytes.subarray(pos - ra.start, pos - ra.start + want), bufPtr >>> 0);
			return want;
		}
		e.ra = null;
		const chunk = Math.min(Math.max(want, HOSTFS.READAHEAD_BYTES), m.payloadBytes);
		const r = this._call(m, 'read', { path: e.hostRel, offset: pos, len: chunk });
		if (r.errno) return r.errno;
		const bytes = r.bytes || EMPTY;
		if (bytes.length === 0) return 0;
		if (bytes.length > want) {
			e.ra = { start: pos, bytes };
			e.raEpoch = m.writeEpoch;
		}
		const take = Math.min(want, bytes.length);
		new Uint8Array(mem.buffer).set(take === bytes.length ? bytes : bytes.subarray(0, take), bufPtr >>> 0);
		return take;
	}

	read(mem, fd, bufPtr, len) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.read(mem, fd, bufPtr, len);
		if (e.kind !== 'hostfile') return E.EISDIR;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		const want = Math.max(0, Math.min(len | 0, m.payloadBytes));
		if (want === 0) return 0;
		const n = this._hostRead(mem, m, e, bufPtr, want, e.pos);
		if (n > 0) e.pos += n;
		return n;
	}

	pread64(mem, fd, bufPtr, len, offset) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.pread64(mem, fd, bufPtr, len, offset);
		if (e.kind !== 'hostfile') return E.EISDIR;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		const off = Number(offset);
		if (!Number.isFinite(off) || off < 0) return E.EINVAL;
		const want = Math.max(0, Math.min(len | 0, m.payloadBytes));
		if (want === 0) return 0;
		return this._hostRead(mem, m, e, bufPtr, want, off);
	}

	write(mem, fd, bufPtr, len) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.write(mem, fd, bufPtr, len);
		if (e.kind !== 'hostfile') return E.EISDIR;
		if (!e.writable) return E.EBADF;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		if (len === 0) return 0;
		const src = new Uint8Array(mem.buffer).slice(bufPtr >>> 0, (bufPtr >>> 0) + len);
		let pos = e.pos;
		let total = 0;
		let fileSize = e.node && e.node.data ? e.node.data.length : 0;
		while (total < src.length) {
			const chunk = src.subarray(total, Math.min(src.length, total + HOSTFS.MAX_WRITE_CHUNK));
			const useAppend = e.append && total === 0;
			const r = this._call(m, 'write', {
				path: e.hostRel,
				offset: useAppend ? 0 : pos,
				data: chunk,
				append: useAppend,
			});
			if (r.errno) {
				if (total > 0) { e.pos = pos; return total; }
				return r.errno;
			}
			const reported = r.json && typeof r.json.size === 'number' ? r.json.size : 0;
			if (reported > 0) fileSize = reported;
			pos = useAppend && reported > 0 ? reported : pos + chunk.length;
			total += chunk.length;
		}
		e.pos = pos;
		e.ra = null;
		m.writeEpoch += 1;
		this._bumpMeta();
		e.node = this._hostNode(m, e.hostRel, {
			kind: 'file', size: Math.max(fileSize, pos), mtimeMs: Date.now(),
		});
		return total;
	}

	close(fd) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.close(fd);
		this.inner.fds.delete(fd | 0);
		this.inner.pushFreeFd(fd | 0);
		const m = this._liveMount(e);
		if (m && e.kind === 'hostfile' && e.writable) {
			/* Commit the swap file: the next reader (any fd) sees the bytes. */
			const r = this._call(m, 'flush', { path: e.hostRel });
			if (r.errno) this.log(`hostdir: flush ${e.hostRel} -> ${r.errno}`);
			/* Every reader's read-ahead may hold pre-write bytes. */
			m.writeEpoch += 1;
			this._bumpMeta();
		}
		return 0;
	}

	fstat(mem, fd, stPtr) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.fstat(mem, fd, stPtr);
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		const r = this._stat(m, e.hostRel);
		let node;
		if (r.errno === E.ENOENT) {
			/* Deleted but still open: Linux keeps the inode alive and fstat
			 * keeps answering from it.  We answer from the cached metadata. */
			node = e.node;
		} else if (r.errno) {
			return r.errno;
		} else {
			node = this._hostNode(m, e.hostRel, r.json);
			e.node = node;
		}
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		this._applyDev(mem, stPtr, m);
		return 0;
	}

	lseek(fd, off, whence) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.lseek(fd, off, whence);
		if (e.kind !== 'hostfile') return E.EISDIR;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		const size = () => {
			const r = this._call(m, 'size', { path: e.hostRel });
			if (r.errno) return r.errno;
			return Math.max(0, Number(r.json && r.json.size) || 0);
		};
		let next;
		if (whence === 0) next = Number(off);
		else if (whence === 1) next = e.pos + Number(off);
		else if (whence === 2) {
			const s = size();
			if (s < 0) return s;
			next = s + Number(off);
		} else return E.EINVAL;
		if (!Number.isFinite(next) || next < 0) return E.EINVAL;
		e.pos = next;
		return next;
	}

	stat(mem, dirfd, pathPtr, stPtr, flags) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.stat(mem, dirfd, pathPtr, stPtr, flags);
		}
		const r = this._stat(t.host, t.rel);
		if (r.errno) return r.errno;
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0,
			this._hostNode(t.host, t.rel, r.json));
		this._applyDev(mem, stPtr, t.host);
		return 0;
	}

	statx(mem, dirfd, pathPtr, pathLen, flags, mask, stPtr) {
		const p = this.inner.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		if (p === '' && (flags & AT_EMPTY_PATH) !== 0) {
			const e = this._hostEntry(dirfd);
			if (!e) {
				return this.inner.statx(mem, dirfd, pathPtr, pathLen, flags, mask, stPtr);
			}
			writeStatx(new Uint8Array(mem.buffer), stPtr >>> 0,
				e.node || this._hostNode(e.hostMount, e.hostRel, { kind: 'file', size: 0 }));
			this._applyStatxDev(mem, stPtr, e.hostMount);
			return 0;
		}
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.statx(mem, dirfd, pathPtr, pathLen, flags, mask, stPtr);
		}
		const r = this._stat(t.host, t.rel);
		if (r.errno) return r.errno;
		writeStatx(new Uint8Array(mem.buffer), stPtr >>> 0,
			this._hostNode(t.host, t.rel, r.json));
		this._applyStatxDev(mem, stPtr, t.host);
		return 0;
	}

	access(mem, pathPtr) {
		/* The kernel calls this with only the path (see adapter.mjs); the mode
		 * argument is not consulted, like the image VFS. */
		const p = this.inner.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.inner.resolvePath(p, AT_FDCWD);
		if (resolved.err) return resolved.err;
		const host = this.mountFor(resolved.path);
		if (!host) {
			if (this.isFormerMountPath(resolved.path)) return E.ENOENT;
			return this.inner.access(mem, pathPtr);
		}
		const r = this._stat(host, this.relOf(host, resolved.path));
		return r.errno || 0;
	}

	mkdir(mem, dirfd, pathPtr, pathLen, mode) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.mkdir(mem, dirfd, pathPtr, pathLen, mode);
		}
		const r = this._call(t.host, 'mkdir', { path: t.rel });
		if (!r.errno) { this._bumpMeta(); this.invalidateDirents(); }
		return r.errno || 0;
	}

	readlinkat(mem, dirfd, pathPtr, pathLen, bufPtr, bufsiz) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.readlinkat(mem, dirfd, pathPtr, pathLen, bufPtr, bufsiz);
		}
		/* A host entry is never a symlink: the API hands out plain files and
		 * directories, so readlink(2) is EINVAL, not ENOENT. */
		return E.EINVAL;
	}

	getdents64(mem, fd, bufPtr, count) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.getdents64(mem, fd, bufPtr, count);
		if (e.kind !== 'dir') return E.ENOTDIR;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		if (!e.dirents) {
			const r = this._call(m, 'list', { path: e.hostRel });
			if (r.errno) return r.errno;
			this.lists += 1;
			this._storeListing(e.hostRel, (r.json && r.json.entries) || []);
			const entries = [
				{ name: '.', type: 4, ino: e.node ? e.node.ino : 1 },
				{ name: '..', type: 4, ino: 1 },
			];
			for (const it of (r.json && r.json.entries) || []) {
				const childRel = e.hostRel ? e.hostRel + '/' + it.name : it.name;
				entries.push({
					name: it.name,
					type: it.kind === 'dir' ? 4 : 8,
					ino: this._ino(m, childRel),
				});
			}
			e.dirents = entries;
			e.direntPos = 0;
		}
		return this._readPack(mem, fd, e, bufPtr, count);
	}

	getcwd(mem, bufPtr, len) {
		return this.inner.getcwd(mem, bufPtr, len);
	}

	unlink(mem, dirfd, pathPtr, pathLen, flags) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.unlink(mem, dirfd, pathPtr, pathLen, flags);
		}
		if (t.rel === '') return E.EPERM;              /* never unlink the mount itself */
		const st = this._stat(t.host, t.rel);
		if (st.errno) return st.errno;
		const isDir = st.json.kind === 'dir';
		if (isDir && (flags & AT_REMOVEDIR) === 0) return E.EISDIR;
		if (!isDir && (flags & AT_REMOVEDIR) !== 0) return E.ENOTDIR;
		const r = this._call(t.host, 'remove', { path: t.rel, dir: isDir });
		if (!r.errno) { this._bumpMeta(); this.invalidateDirents(); }
		return r.errno || 0;
	}

	rename(mem, olddirfd, oldPathPtr, oldPathLen, newdirfd, newPathPtr, newPathLen, flags) {
		const o = this._resolve(mem, olddirfd, oldPathPtr);
		if (o.err) return o.err;
		const n = this._resolve(mem, newdirfd, newPathPtr);
		if (n.err) return n.err;
		const om = this.mountFor(o.path);
		const nm = this.mountFor(n.path);
		const oFormer = !om && this.isFormerMountPath(o.path);
		const nFormer = !nm && this.isFormerMountPath(n.path);
		if (oFormer || nFormer) return E.ENOENT;
		if (!om && !nm) {
			return this.inner.rename(mem, olddirfd, oldPathPtr, oldPathLen,
				newdirfd, newPathPtr, newPathLen, flags);
		}
		/* Renaming across the image and the host directory is a cross-device
		 * move; a real kernel answers EXDEV and so do we (never a copy). */
		if (!om || !nm || om !== nm) return E.EXDEV;
		const oldRel = this.relOf(om, o.path);
		const newRel = this.relOf(nm, n.path);
		if (oldRel === '' || newRel === '') return E.EPERM;
		if (oldRel === newRel) return 0;
		const st = this._stat(om, oldRel);
		if (st.errno) return st.errno;
		const isDir = st.json.kind === 'dir';
		if (isDir && newRel.startsWith(oldRel + '/')) return E.EINVAL;
		const dstParentRel = newRel.indexOf('/') < 0 ? '' : newRel.slice(0, newRel.lastIndexOf('/'));
		const pst = this._stat(om, dstParentRel);
		if (pst.errno) return pst.errno;
		if (!pst.json || pst.json.kind !== 'dir') return E.ENOTDIR;
		const dst = this._stat(om, newRel);
		if (!dst.errno) {
			if ((flags & RENAME_NOREPLACE) !== 0) return E.EEXIST;
			const dstDir = dst.json.kind === 'dir';
			if (isDir && !dstDir) return E.ENOTDIR;
			if (!isDir && dstDir) return E.EISDIR;
			if (dstDir) {
				const listing = this._call(om, 'list', { path: newRel });
				if (listing.errno) return listing.errno;
				if (listing.json && listing.json.entries && listing.json.entries.length) {
					return E.ENOTEMPTY;
				}
			}
		} else if (dst.errno !== E.ENOENT) {
			return dst.errno;
		}
		const r = this._call(om, 'rename', { path: oldRel, to: newRel });
		if (!r.errno) {
			om.inoByRel.delete(oldRel);
			om.writeEpoch += 1;
			this._bumpMeta();
			this.invalidateDirents();
		}
		return r.errno || 0;
	}

	symlink(mem, targetPtr, targetLen, dirfd, pathPtr, pathLen) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.symlink(mem, targetPtr, targetLen, dirfd, pathPtr, pathLen);
		}
		/* The File System Access API has no symlinks: say so honestly instead of
		 * creating a regular file with the target as text. */
		return E.EOPNOTSUPP;
	}

	/* ---- hard links, nodes, ownership, durability ------------------------
	 * The adapter reaches these through `withFs()` (web/adapter.mjs:
	 * sysLink/sysLinkat/sysMknod/sysChown/sysFchown/sysFsync), which calls the
	 * method straight off the object the Worker handed it as `fs` -- i.e. off
	 * THIS facade, not off the ImageFs underneath it.  A method the image VFS
	 * has but the facade does not is not an errno: `v.link is not a function`
	 * is a TypeError raised inside the adapter, and the adapter reports an
	 * adapter-side throw as a host fault, which it turns into a guest
	 * SIGSEGV (adapter.mjs _noteHostFault).  That is precisely how `git add`
	 * died in the browser: it hard-links every new object into
	 * .git/objects (`finalize_object_file`), so the first object it wrote took
	 * a fake SIGSEGV, exit 139, and .git/index was never published -- while
	 * the same chain was rc=0 under node, whose runtime is handed the bare
	 * ImageFs (which does have link).  So the fix is delegation: the image
	 * side keeps exactly the behaviour it always had, and the host side keeps
	 * the honest errno this file documents for what the File System Access
	 * API cannot do.  fsync is in the list for the same reason -- it is the
	 * next missing method a writer (git's index publish) would have hit.
	 *
	 * The pty ioctls hit this exact wall earlier and the adapter worked around
	 * it by reaching the inner VFS directly (adapter.mjs _ttyFs: "the page's
	 * `fs` is the MountedFs facade, which does not carry ptyCtty/
	 * ptyForeground/... -- a facade call took the whole guest down with a
	 * TypeError").  A path-taking call cannot use that workaround: it has to
	 * resolve its path against the mount table first, so the method belongs
	 * HERE, delegating to the image only once the path is known to be the
	 * image's. */

	link(mem, olddirfd, oldPathPtr, oldPathLen, newdirfd, newPathPtr,
		newPathLen, flags) {
		const o = this._resolve(mem, olddirfd, oldPathPtr);
		if (o.err) return o.err;
		const n = this._resolve(mem, newdirfd, newPathPtr);
		if (n.err) return n.err;
		const om = this.mountFor(o.path);
		const nm = this.mountFor(n.path);
		if (!om && !nm) {
			if (this.isFormerMountPath(o.path) || this.isFormerMountPath(n.path)) {
				return E.ENOENT;
			}
			return this.inner.link(mem, olddirfd, oldPathPtr, oldPathLen,
				newdirfd, newPathPtr, newPathLen, flags);
		}
		/* A hard link cannot cross a mount: the image table and the page's
		 * directory handle are two file systems, so a real kernel answers
		 * EXDEV here (the same answer rename() above gives). */
		if (!om || !nm || om !== nm) return E.EXDEV;
		/* ...and inside one host mount the API still has no hard links: say
		 * so instead of copying bytes into a second name. */
		return E.EOPNOTSUPP;
	}

	mknod(mem, dirfd, pathPtr, pathLen, mode, dev) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.mknod(mem, dirfd, pathPtr, pathLen, mode, dev);
		}
		/* No device nodes or FIFOs in a granted directory (the image VFS
		 * itself answers ENXIO on a FIFO it did create; see vfs.mjs mknod). */
		return E.EOPNOTSUPP;
	}

	chown(mem, dirfd, pathPtr, pathLen, uid, gid, flags) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.chown(mem, dirfd, pathPtr, pathLen, uid, gid, flags);
		}
		/* The browser exposes no owner; same answer as chmod above. */
		return E.EOPNOTSUPP;
	}

	fchown(fd, uid, gid) {
		if (this._hostEntry(fd)) return E.EOPNOTSUPP;
		return this.inner.fchown(fd, uid, gid);
	}

	fsync(fd) {
		/* A host file is written through the bridge call itself -- every
		 * write(2) above has already handed its bytes to the page and waited
		 * for it -- so there is no page cache here to flush; the swap-file
		 * commit that close() performs is a rename of bytes that are on disk
		 * already.  "The data is durable" is therefore the true answer for a
		 * host regular file, exactly as vfs.mjs argues it is for the image
		 * table.  Anything else keeps the image answer (EINVAL for a
		 * pipe/socket/device, EBADF for a dead descriptor). */
		if (this._hostEntry(fd)) return 0;
		return this.inner.fsync(fd);
	}

	chmod(mem, dirfd, pathPtr, pathLen, mode) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.chmod(mem, dirfd, pathPtr, pathLen, mode);
		}
		return E.EOPNOTSUPP;
	}

	fchmod(fd, mode) {
		if (this._hostEntry(fd)) return E.EOPNOTSUPP;
		return this.inner.fchmod(fd, mode);
	}

	chdir(mem, dirfd, pathPtr, pathLen) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.chdir(mem, dirfd, pathPtr, pathLen);
		}
		const r = this._stat(t.host, t.rel);
		if (r.errno) return r.errno;
		if (!r.json || r.json.kind !== 'dir') return E.ENOTDIR;
		this.inner.cwd = t.path;
		return 0;
	}

	fchdir(fd) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.fchdir(fd);
		if (e.kind !== 'dir') return E.ENOTDIR;
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		this.inner.cwd = e.path;
		return 0;
	}

	umask(mask) {
		return this.inner.umask(mask);
	}

	statfs(mem, pathPtr, pathLen, stPtr) {
		const t = this._target(mem, AT_FDCWD, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.statfs(mem, pathPtr, pathLen, stPtr);
		}
		const r = this._call(t.host, 'statfs', {});
		const info = r.errno
			? { blocks: 262144, free: 131072, files: 65536, ffree: 32768 }
			: r.json;
		writeStatfs(new Uint8Array(mem.buffer), stPtr >>> 0, info);
		return 0;
	}

	fstatfs(mem, fd, stPtr) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.fstatfs(mem, fd, stPtr);
		const m = this._liveMount(e);
		if (!m) return E.ENOENT;
		const r = this._call(m, 'statfs', {});
		const info = r.errno
			? { blocks: 262144, free: 131072, files: 65536, ffree: 32768 }
			: r.json;
		writeStatfs(new Uint8Array(mem.buffer), stPtr >>> 0, info);
		return 0;
	}

	/* utimensat/futimens: the File System Access API has no timestamp setter, so
	 * a host path accepts the request and does *not* change anything.  This is
	 * the "silently ignore like a FAT mount" choice rather than EOPNOTSUPP: a
	 * hard error here breaks ordinary operations that restore timestamps and
	 * would fail for no visible reason (`touch`, `tar -x`), while the mtime the
	 * guest reads back is always the host file's real modification time.  A
	 * missing path still answers ENOENT so `touch` can create it. */
	utimensat(mem, dirfd, pathPtr, pathLen, times, flags) {
		const t = this._target(mem, dirfd, pathPtr);
		if (t.err) return t.err;
		if (!t.host) {
			if (this.isFormerMountPath(t.path)) return E.ENOENT;
			return this.inner.utimensat(mem, dirfd, pathPtr, pathLen, times, flags);
		}
		const r = this._stat(t.host, t.rel);
		return r.errno || 0;
	}

	futimens(fd, times) {
		const e = this._hostEntry(fd);
		if (!e) return this.inner.futimens(fd, times);
		const m = this._liveMount(e);
		return m ? 0 : E.ENOENT;
	}

	/* ---- adapter / procfs plumbing (delegated verbatim) ----------------- */

	lookup(p, depth = 0, follow = true) {
		const path = normGuest(p);
		const m = this.mountFor(path);
		if (m) {
			const rel = this.relOf(m, path);
			const r = this._stat(m, rel);
			if (r.errno) return { err: r.errno };
			return { node: this._hostNode(m, rel, r.json) };
		}
		if (this.isFormerMountPath(path)) return { err: E.ENOENT };
		return this.inner.lookup(path, depth, follow);
	}

	resolvePath(p, dirfd) { return this.inner.resolvePath(p, dirfd); }
	readCString(mem, ptr, max) { return this.inner.readCString(mem, ptr, max); }
	reserveFd() { return this.inner.reserveFd(); }
	releaseFd(fd) { return this.inner.releaseFd(fd); }
	fdCounts() { return this.inner.fdCounts(); }
	allocFd(entry) { return this.inner.allocFd(entry); }
	pushFreeFd(fd) { return this.inner.pushFreeFd(fd); }
	ptyFor(fd) { return this.inner.ptyFor(fd); }
	ptyPoll(fd) { return this.inner.ptyPoll(fd); }
	ptySetLocked(pair, unlock) { return this.inner.ptySetLocked(pair, unlock); }
	ptyWinsize(pair) { return this.inner.ptyWinsize(pair); }
	ptySetWinsize(pair, rows, cols) { return this.inner.ptySetWinsize(pair, rows, cols); }
	ptyGetTermios(pair) { return this.inner.ptyGetTermios(pair); }
	ptySetTermios(pair, bytes) { return this.inner.ptySetTermios(pair, bytes); }

	get fds() { return this.inner.fds; }
	get tmpfiles() { return this.inner.tmpfiles; }
	get tmpdirs() { return this.inner.tmpdirs; }
	get nodes() { return this.inner.nodes; }
	get writable() { return this.inner.writable; }
	get nextIno() { return this.inner.nextIno; }
	set nextIno(v) { this.inner.nextIno = v; }
	get nextFd() { return this.inner.nextFd; }
	set nextFd(v) { this.inner.nextFd = v; }
	get cwdByPid() { return this.inner.cwdByPid; }
	get cwd() { return this.inner.cwd; }
	set cwd(v) { this.inner.cwd = v; }
	get procfs() { return this.inner.procfs; }
	set procfs(v) { this.inner.procfs = v; }
	get procPid() { return this.inner.procPid; }
	set procPid(v) { this.inner.procPid = v; }
	get consoleTty() { return this.inner.consoleTty; }
	set consoleTty(v) { this.inner.consoleTty = v; }

	/** Diagnostics for the page HUD and the acceptance tests. */
	mountInfo() {
		return this.mounts.map((m) => ({
			point: m.point,
			name: m.name,
			live: m.live,
			calls: m.calls | 0,
			micros: Math.round(m.busyMicros),
			timeouts: m.timeouts | 0,
			bridge: m.bridge.stats ? m.bridge.stats : null,
		}));
	}
}

export { normGuest, dirnameOf };
