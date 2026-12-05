/*
 * hostdir-executor.mjs — the *async* half of the host-directory mount.
 *
 * This object lives on the page's main thread (or in a `worker_threads`
 * Worker in the Node acceptance test).  It owns the real
 * `FileSystemDirectoryHandle` the user granted and answers one request at a
 * time from the guest Worker, which is parked in `Atomics.wait` meanwhile
 * (see hostdir-fs.mjs for the SAB protocol).  Nothing here blocks: every step
 * is a normal `await` on the File System Access API, so the page stays
 * responsive while the guest's `read(2)` is in flight.
 *
 * Write semantics (the interesting part)
 * ---------------------------------------
 * `createWritable()` gives a *swap file*: writes are invisible to
 * `getFile()/stat()` until `close()` commits them.  A POSIX mount has to let a
 * reader see what a writer just wrote, so every open writer keeps
 *
 *   session.size    the authoritative file length for that path
 *   session.overlay the bytes written since the stream was opened
 *
 * and `read()` merges base file + overlay (clamped to session.size, zero-filling
 * a truncate-to-larger gap).  The stream is committed (`close()` +
 * re-open with keepExistingData) when the overlay grows past OVERLAY_CAP, or
 * when the guest closes the last fd on the file (`flush`).  That bounds page
 * memory without ever loading a whole file: reads are `File.slice()` reads at
 * the requested offset and writes go through
 * `writable.write({type:'write', position, data})`.
 *
 * Caching (why `ls -lR` is not 2000 round trips)
 * ----------------------------------------------
 * Every bridge call is a postMessage + Atomics round trip (~0.1-0.3 ms), and a
 * File System Access call is two more async hops, so the naive implementation
 * (resolve the handle, `getFile()`, `stat()` per entry) costs ~3 async steps
 * *per entry*.  Three caches fix that; all of them are keyed by a generation
 * counter and none of them can serve bytes the mount itself invalidated:
 *
 *   listCache  rel -> {gen, entries[{name,kind,size,mtimeMs}]}   (one call per
 *              directory *open*, not per entry: `ls -l` lstat()s each entry and
 *              each of those is answered from the parent's listing, which came
 *              from a single `values()` walk).
 *   statCache  rel -> {gen, info}          (repeat stat/lstat; also filled from
 *              the parent listing on a hit)
 *   fileCache  rel -> {gen, file}          (a `File` snapshot: `read()` then
 *              does one `slice().arrayBuffer()` with no handle walk)
 *   dirCache   rel -> {treeGen, handle}    (path -> directory handle, so a read
 *              at depth 4 does not re-walk four `getDirectoryHandle()` calls)
 *
 * Invalidation policy (the accepted stale window):
 *   metaGen++ on every call that can change metadata or bytes — write,
 *   truncate, flush (last writer closed), creat, mkdir, remove, rename,
 *   refresh — which drops listCache/statCache/fileCache at once.
 *   treeGen++ on structural changes (creat, mkdir, remove, rename, refresh),
 *   which drops dirCache (its handles can name a moved/removed directory).
 *   A path the host answers ENOENT for is dropped explicitly (`_forget`) and
 *   the caller sees the errno; nothing is ever answered from cache negatively,
 *   so a miss always re-asks the host.
 *   Window: changes made by *other* applications to the same directory are not
 *   observed until the guest itself mutates something, remounts, or calls
 *   `refresh` (the page does that on every mount/unmount).  Inside the guest,
 *   everything the mount did itself is visible immediately.
 *
 * `rename` uses `FileSystemHandle.move()` when the browser has it and falls
 * back to a streaming copy + `removeEntry` for regular files when it does not;
 * directory renames without `move()` report EOPNOTSUPP rather than silently
 * half-copying a tree.
 */

import {
	E, HOSTFS, domErrorToErrno, replyHostFs, attachHostFs,
} from './hostdir-fs.mjs';

/* Page memory bound for uncommitted writes on one open file. */
const OVERLAY_CAP = 8 * 1024 * 1024;

const EMPTY = new Uint8Array(0);

/** A local "errno" error: thrown by the backend, mapped to an errno by serve(). */
class FsErr extends Error {
	constructor(errno, message = '') {
		super(message || `errno ${errno}`);
		this.name = 'FsErr';
		this.errno = errno;
	}
}

/**
 * Split a mount-relative path into components and refuse anything that could
 * escape the granted directory.  The mount layer already normalizes guest
 * paths (vfs.norm collapses `..`), so this is the second, independent check:
 * `.` and `..` are rejected outright rather than resolved.
 */
function splitRel(rel) {
	const raw = String(rel == null ? '' : rel);
	if (raw.startsWith('/')) throw new FsErr(E.EINVAL, 'absolute path inside mount');
	const parts = raw.split('/').filter((p) => p !== '');
	for (const part of parts) {
		if (part === '.' || part === '..') throw new FsErr(E.EPERM, 'relative path component');
		if (part.length > 255) throw new FsErr(E.ENAMETOOLONG, 'name too long');
		if (part.indexOf('\0') >= 0) throw new FsErr(E.EINVAL, 'NUL in name');
	}
	return parts;
}

const isNotFound = (err) => err && err.name === 'NotFoundError';
const isTypeMismatch = (err) => err && err.name === 'TypeMismatchError';

/**
 * The async store over one granted directory.  Public methods return plain
 * values (or throw `FsErr`/DOMException); `HostFsExecutor` maps them onto the
 * wire protocol.
 */
export class HostDirBackend {
	constructor(handle, { log } = {}) {
		if (!handle || typeof handle.getDirectoryHandle !== 'function') {
			throw new Error('hostdir: backend needs a FileSystemDirectoryHandle');
		}
		this.root = handle;
		this.name = String(handle.name || '');
		this.log = typeof log === 'function' ? log : () => {};
		/* rel path -> { fh, stream, size, overlay, overlayBytes } */
		this.sessions = new Map();
		/* Metadata caches; see the header. */
		this.metaGen = 1;
		this.treeGen = 1;
		this.listCache = new Map();
		this.statCache = new Map();
		this.fileCache = new Map();
		this.dirCache = new Map();
		this.stats = {
			stat: 0, list: 0, read: 0, write: 0, truncate: 0, size: 0,
			creat: 0, mkdir: 0, remove: 0, rename: 0, flush: 0, commit: 0,
			refresh: 0, cacheStat: 0, cacheList: 0, cacheFile: 0,
			bytesRead: 0, bytesWritten: 0, renameFallback: 0,
		};
	}

	/* ---- cache plumbing -------------------------------------------------- */

	/** Drop metadata (sizes, mtimes, listings, File snapshots). */
	_invalidateMeta() {
		this.metaGen += 1;
		this.listCache.clear();
		this.statCache.clear();
		this.fileCache.clear();
	}

	/** Drop metadata *and* the path->handle map (a directory moved/vanished). */
	_invalidateTree() {
		this._invalidateMeta();
		this.treeGen += 1;
		this.dirCache.clear();
	}

	/** Everything: the guest asked for a refresh, or the mount changed. */
	refresh() {
		this.stats.refresh += 1;
		this._invalidateTree();
		return { gen: this.metaGen };
	}

	/** Forget one path (the host said ENOENT for it). */
	_forget(rel) {
		if (rel === '') return;
		this.statCache.delete(rel);
		this.fileCache.delete(rel);
		this.dirCache.delete(rel);
		for (const key of [...this.dirCache.keys()]) {
			if (key.startsWith(rel + '/')) this.dirCache.delete(key);
		}
		const idx = rel.lastIndexOf('/');
		this.listCache.delete(idx < 0 ? '' : rel.slice(0, idx));
	}

	/* ---- handle walk ---------------------------------------------------- */

	/**
	 * Resolve a directory.  `dirCache` keeps the intermediate handles, so a
	 * read in `a/b/c/d` costs zero `getDirectoryHandle()` calls while the tree
	 * generation is unchanged.
	 */
	async _dir(parts) {
		let handle = this.root;
		let rel = '';
		for (const part of parts) {
			rel = rel ? rel + '/' + part : part;
			const cached = this.dirCache.get(rel);
			if (cached && cached.treeGen === this.treeGen) {
				handle = cached.handle;
				continue;
			}
			try {
				handle = await handle.getDirectoryHandle(part);
			} catch (err) {
				if (isNotFound(err)) throw new FsErr(E.ENOENT, part);
				if (isTypeMismatch(err)) throw new FsErr(E.ENOTDIR, part);
				throw err;
			}
			this.dirCache.set(rel, { treeGen: this.treeGen, handle });
		}
		return handle;
	}

	/* Resolve one path to { kind, name, parent, handle }.  The root resolves to
	 * itself with a null parent (it can be listed/statted but not removed). */
	async _entry(parts) {
		if (parts.length === 0) return { kind: 'dir', name: '', parent: null, handle: this.root };
		const parent = await this._dir(parts.slice(0, -1));
		const name = parts[parts.length - 1];
		try {
			const handle = await parent.getFileHandle(name);
			return { kind: 'file', name, parent, handle };
		} catch (err) {
			if (!isNotFound(err) && !isTypeMismatch(err)) throw err;
		}
		try {
			const handle = await parent.getDirectoryHandle(name);
			return { kind: 'dir', name, parent, handle };
		} catch (err) {
			if (isNotFound(err)) throw new FsErr(E.ENOENT, name);
			if (isTypeMismatch(err)) throw new FsErr(E.ENOTDIR, name);
			throw err;
		}
	}

	/* ---- metadata ------------------------------------------------------- */

	/** `File` snapshot for a regular file, cached for this metadata generation. */
	async _file(parts) {
		const key = parts.join('/');
		const hit = this.fileCache.get(key);
		if (hit && hit.gen === this.metaGen) {
			this.stats.cacheFile += 1;
			return hit.file;
		}
		const ent = await this._entry(parts);
		if (ent.kind !== 'file') throw new FsErr(E.EISDIR, ent.name);
		const file = await ent.handle.getFile();
		this.fileCache.set(key, { gen: this.metaGen, file });
		return file;
	}

	async _fileHandle(parts) {
		const ent = await this._entry(parts);
		if (ent.kind !== 'file') throw new FsErr(E.EISDIR, ent.name);
		return ent;
	}

	/** The entry for `rel` from its parent's cached listing, or null. */
	_cachedFromListing(parts) {
		if (parts.length === 0) return null;
		const name = parts[parts.length - 1];
		const parentRel = parts.slice(0, -1).join('/');
		const listing = this.listCache.get(parentRel);
		if (!listing || listing.gen !== this.metaGen) return null;
		for (const ent of listing.entries) {
			if (ent.name !== name) continue;
			this.stats.cacheStat += 1;
			return ent;
		}
		return null;
	}

	async stat(rel) {
		this.stats.stat += 1;
		const parts = splitRel(rel);
		const key = parts.join('/');
		if (parts.length === 0) return { kind: 'dir', size: 4096, mtimeMs: 0, name: '' };
		const cached = this.statCache.get(key);
		if (cached && cached.gen === this.metaGen) {
			this.stats.cacheStat += 1;
			return this._applySession(cached.info, key);
		}
		const fromList = this._cachedFromListing(parts);
		if (fromList) {
			this.statCache.set(key, { gen: this.metaGen, info: fromList });
			return this._applySession(fromList, key);
		}
		const ent = await this._entry(parts);
		let info;
		if (ent.kind === 'dir') {
			info = { kind: 'dir', size: 4096, mtimeMs: 0, name: ent.name };
		} else {
			const file = await this._file(parts);
			info = { kind: 'file', size: file.size, mtimeMs: file.lastModified || 0, name: ent.name };
		}
		this.statCache.set(key, { gen: this.metaGen, info });
		return this._applySession(info, key);
	}

	/* An open writer is the authority on its own file's length. */
	_applySession(info, key) {
		const session = this.sessions.get(key);
		if (!session || info.kind !== 'file') return info;
		return { ...info, size: session.size };
	}

	async list(rel) {
		this.stats.list += 1;
		const parts = splitRel(rel);
		const key = parts.join('/');
		const cached = this.listCache.get(key);
		if (cached && cached.gen === this.metaGen) {
			this.stats.cacheList += 1;
			return cached.entries;
		}
		const handle = await this._dir(parts);
		const out = [];
		for await (const child of handle.values()) {
			const name = String(child.name || '');
			if (!name) continue;
			if (child.kind === 'directory') {
				out.push({ name, kind: 'dir', size: 4096, mtimeMs: 0 });
				continue;
			}
			try {
				const file = await child.getFile();
				const session = this.sessions.get(parts.concat(name).join('/'));
				out.push({
					name, kind: 'file',
					size: session ? session.size : file.size,
					mtimeMs: file.lastModified || 0,
				});
			} catch (err) {
				/* The entry vanished between values() and getFile(): a real
				 * directory read does not fail the whole listing for that. */
				if (isNotFound(err)) continue;
				throw err;
			}
		}
		out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		this.listCache.set(key, { gen: this.metaGen, entries: out });
		return out;
	}

	/* ---- read / write --------------------------------------------------- */

	async read(rel, offset, len) {
		this.stats.read += 1;
		const parts = splitRel(rel);
		const reqLen = Math.max(0, len | 0);
		if (reqLen === 0) return EMPTY;
		const file = await this._file(parts);
		const session = this.sessions.get(parts.join('/'));
		const total = session ? session.size : file.size;
		const off = Math.max(0, offset | 0);
		if (off >= total) return EMPTY;
		const n = Math.min(reqLen, total - off);
		const out = new Uint8Array(n);
		const baseEnd = Math.min(off + n, file.size);
		if (off < baseEnd) {
			const buf = await file.slice(off, baseEnd).arrayBuffer();
			out.set(new Uint8Array(buf).subarray(0, baseEnd - off));
		}
		if (session && session.overlay.length) {
			const end = off + n;
			for (const chunk of session.overlay) {
				const cs = Math.max(off, chunk.pos);
				const ce = Math.min(end, chunk.pos + chunk.data.length);
				if (ce <= cs) continue;
				out.set(chunk.data.subarray(cs - chunk.pos, ce - chunk.pos), cs - off);
			}
		}
		this.stats.bytesRead += n;
		return out;
	}

	/* Open (or reuse) the write session for a path.  The stream is created with
	 * keepExistingData so the file keeps its old bytes; the overlay records the
	 * writes that the swap file has not committed yet. */
	async _session(parts) {
		const key = parts.join('/');
		const existing = this.sessions.get(key);
		if (existing) return existing;
		const ent = await this._fileHandle(parts);
		const file = await ent.handle.getFile();
		const session = {
			key,
			fh: ent.handle,
			stream: await ent.handle.createWritable({ keepExistingData: true }),
			size: file.size,
			overlay: [],
			overlayBytes: 0,
		};
		this.sessions.set(key, session);
		return session;
	}

	async write(rel, offset, data, append) {
		this.stats.write += 1;
		const parts = splitRel(rel);
		if (!data || data.length === 0) {
			const session = this.sessions.get(parts.join('/'));
			const size = session ? session.size : (await this.size(rel)).size;
			return { n: 0, size };
		}
		const session = await this._session(parts);
		const position = append ? session.size : Math.max(0, offset | 0);
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		await session.stream.write({ type: 'write', position, data: bytes });
		session.overlay.push({ pos: position, data: bytes.slice() });
		session.overlayBytes += bytes.length;
		session.size = Math.max(session.size, position + bytes.length);
		this.stats.bytesWritten += bytes.length;
		/* The guest just changed this file: every cached size/mtime/File snapshot
		 * for the whole mount is now older than the truth. */
		this._invalidateMeta();
		if (session.overlayBytes > OVERLAY_CAP) await this._commitAndReopen(session);
		return { n: bytes.length, size: session.size };
	}

	/* Commit the swap file and start a new session with the committed contents.
	 * Costs one copy of the file, so it only happens past OVERLAY_CAP. */
	async _commitAndReopen(session) {
		this.stats.commit += 1;
		const size = session.size;
		try {
			await session.stream.close();
		} catch (err) {
			this.sessions.delete(session.key);
			throw err;
		}
		session.stream = await session.fh.createWritable({ keepExistingData: true });
		session.overlay = [];
		session.overlayBytes = 0;
		session.size = size;
	}

	async truncate(rel, size) {
		this.stats.truncate += 1;
		const parts = splitRel(rel);
		const want = Math.max(0, size | 0);
		const session = this.sessions.get(parts.join('/'));
		if (session) {
			await session.stream.truncate(want);
			session.overlay = [];
			session.overlayBytes = 0;
			session.size = want;
			this._invalidateMeta();
			return { size: want };
		}
		const ent = await this._fileHandle(parts);
		const file = await ent.handle.getFile();
		if (file.size === want) return { size: want };
		const stream = await ent.handle.createWritable({ keepExistingData: want > 0 });
		try {
			await stream.truncate(want);
		} finally {
			await stream.close();
		}
		this._invalidateMeta();
		return { size: want };
	}

	async size(rel) {
		this.stats.size += 1;
		const parts = splitRel(rel);
		const session = this.sessions.get(parts.join('/'));
		if (session) return { size: session.size };
		const file = await this._file(parts);
		return { size: file.size };
	}

	async flush(rel) {
		const key = splitRel(rel).join('/');
		const session = this.sessions.get(key);
		if (!session) return {};
		this.stats.flush += 1;
		this.sessions.delete(key);
		try {
			await session.stream.close();
		} catch (err) {
			/* A closed/aborted stream is not a guest-visible failure: the fd is
			 * gone either way.  Report it to the page log only. */
			this.log(`hostdir: flush ${key} failed: ${err && err.message}`);
		}
		/* The committed bytes are now the base file: drop the File snapshot and
		 * every size derived from it (a reader on another fd must see them). */
		this._invalidateMeta();
		return {};
	}

	async flushAll() {
		for (const key of [...this.sessions.keys()]) await this.flush(key);
	}

	/* ---- directory mutations -------------------------------------------- */

	async creat(rel) {
		this.stats.creat += 1;
		const parts = splitRel(rel);
		if (parts.length === 0) throw new FsErr(E.EISDIR, 'root');
		const parent = await this._dir(parts.slice(0, -1));
		const name = parts[parts.length - 1];
		let handle;
		try {
			handle = await parent.getFileHandle(name, { create: true });
		} catch (err) {
			if (isTypeMismatch(err)) throw new FsErr(E.EISDIR, name);
			throw err;
		}
		this._invalidateTree();
		const file = await handle.getFile();
		return { kind: 'file', size: file.size, mtimeMs: file.lastModified || 0, name };
	}

	async mkdir(rel) {
		this.stats.mkdir += 1;
		const parts = splitRel(rel);
		if (parts.length === 0) throw new FsErr(E.EEXIST, 'root');
		const parent = await this._dir(parts.slice(0, -1));
		const name = parts[parts.length - 1];
		/* mkdir(2), not mkdir -p: the parent must exist, so busybox's `mkdir -p`
		 * creates one level per syscall, exactly like on a real file system. */
		try {
			await parent.getDirectoryHandle(name);
			throw new FsErr(E.EEXIST, name);
		} catch (err) {
			if (err instanceof FsErr) throw err;
			if (!isNotFound(err) && !isTypeMismatch(err)) throw err;
			if (isTypeMismatch(err)) throw new FsErr(E.EEXIST, name);
		}
		try {
			await parent.getFileHandle(name);
			throw new FsErr(E.EEXIST, name);
		} catch (err) {
			if (err instanceof FsErr) throw err;
			if (!isNotFound(err) && !isTypeMismatch(err)) throw err;
		}
		await parent.getDirectoryHandle(name, { create: true });
		this._invalidateTree();
		return {};
	}

	async remove(rel, dir) {
		this.stats.remove += 1;
		const parts = splitRel(rel);
		if (parts.length === 0) throw new FsErr(E.EPERM, 'mount root');
		const ent = await this._entry(parts);
		if (dir) {
			if (ent.kind !== 'dir') throw new FsErr(E.ENOTDIR, ent.name);
			/* File System Access reports a non-empty recursive:false remove as
			 * InvalidModificationError; probe the listing so the guest gets
			 * Linux's ENOTEMPTY instead. */
			const entries = await this.list(rel);
			if (entries.length) throw new FsErr(E.ENOTEMPTY, ent.name);
			await ent.parent.removeEntry(ent.name, { recursive: false });
			this._invalidateTree();
			return {};
		}
		if (ent.kind === 'dir') throw new FsErr(E.EISDIR, ent.name);
		await ent.parent.removeEntry(ent.name, { recursive: false });
		this._invalidateTree();
		return {};
	}

	async rename(from, to) {
		this.stats.rename += 1;
		const srcParts = splitRel(from);
		const dstParts = splitRel(to);
		if (srcParts.length === 0 || dstParts.length === 0) throw new FsErr(E.EPERM, 'mount root');
		const src = await this._entry(srcParts);
		const dstKey = dstParts.join('/');
		/* A session holds uncommitted bytes for the old path: commit it first so
		 * the copy (or the move) sees the data the guest just wrote. */
		for (const key of [srcParts.join('/'), dstKey]) {
			const session = this.sessions.get(key);
			if (!session) continue;
			this.sessions.delete(key);
			await session.stream.close();
		}
		const dstParent = await this._dir(dstParts.slice(0, -1));
		const dstName = dstParts[dstParts.length - 1];
		try {
			await dstParent.removeEntry(dstName, { recursive: false });
		} catch (err) {
			if (!isNotFound(err)) {
				if (err && err.name === 'InvalidModificationError') throw new FsErr(E.ENOTEMPTY, dstName);
				throw err;
			}
		}
		if (typeof src.handle.move === 'function') {
			try {
				await src.handle.move(dstParent, dstName);
				this._invalidateTree();
				return {};
			} catch (err) {
				/* An older `move()` overload took a path string; anything else
				 * (NotAllowed, quota, ...) is a real failure. */
				const fallbackable = err instanceof TypeError ||
					(err && err.name === 'TypeError');
				if (!fallbackable) throw err;
			}
		}
		if (src.kind === 'dir') throw new FsErr(E.EOPNOTSUPP, 'directory rename without FileSystemHandle.move');
		this.stats.renameFallback += 1;
		/* Copy in bounded chunks through slice()+write({position}) instead of
		 * piping file.stream() into the writable: the chunked form works with
		 * every `createWritable()` shape (and keeps a big file out of memory). */
		const file = await src.handle.getFile();
		const dstHandle = await dstParent.getFileHandle(dstName, { create: true });
		const writable = await dstHandle.createWritable();
		const total = Math.max(0, Number(file.size) || 0);
		try {
			for (let off = 0; off < total; off += HOSTFS.MAX_WRITE_CHUNK) {
				const end = Math.min(total, off + HOSTFS.MAX_WRITE_CHUNK);
				const buf = await file.slice(off, end).arrayBuffer();
				await writable.write({ type: 'write', position: off, data: new Uint8Array(buf) });
			}
			await writable.close();
		} catch (err) {
			try { await writable.abort(); } catch { /* the original error wins */ }
			throw err;
		}
		await src.parent.removeEntry(src.name, { recursive: false });
		this._invalidateTree();
		return {};
	}

	async statfs() {
		let quota = 0;
		let usage = 0;
		try {
			const storage = globalThis.navigator && globalThis.navigator.storage;
			if (storage && typeof storage.estimate === 'function') {
				const est = await storage.estimate();
				quota = Number(est && est.quota) || 0;
				usage = Number(est && est.usage) || 0;
			}
		} catch {
			/* estimate() is optional and may reject without a permission. */
		}
		const bsize = 4096;
		const blocks = quota > 0 ? Math.max(1024, Math.floor(quota / bsize)) : 262144;
		const used = Math.min(blocks - 1, Math.floor(usage / bsize));
		return {
			blocks,
			free: Math.max(512, blocks - used),
			files: 65536,
			ffree: 32768,
		};
	}
}

/**
 * Wire-protocol front end: `serve(message)` dispatches one request, maps every
 * failure to an errno, and always answers (the guest is parked until it does).
 */
export class HostFsExecutor {
	constructor({ handle, sab, payloadBytes, log } = {}) {
		const views = attachHostFs(sab, payloadBytes);
		this.ctrl = views.ctrl;
		this.payload = views.payload;
		this.payloadBytes = views.payloadBytes;
		this.views = views;
		this.backend = new HostDirBackend(handle, { log });
		this.log = typeof log === 'function' ? log : () => {};
		this.closed = false;
		this.requests = 0;
		this.errors = 0;
		this.lastError = null;
		this.busy = false;
	}

	/** Stats for the page HUD / acceptance test. */
	stats() {
		return {
			requests: this.requests,
			errors: this.errors,
			lastError: this.lastError,
			name: this.backend.name,
			gen: this.backend.metaGen,
			...this.backend.stats,
		};
	}

	async serve(message) {
		if (!message || message.type !== HOSTFS.MSG_REQUEST) return;
		if (this.closed) {
			replyHostFs(this.views, { errno: E.EOPNOTSUPP });
			return;
		}
		this.requests += 1;
		const op = String(message.op || '');
		/* While busy the shared payload holds this request/reply, so the page
		 * must not write a mount command into it (see hostdir-fs.mjs). */
		this.busy = true;
		try {
			const result = await this._dispatch(op, message.args || {});
			replyHostFs(this.views, result);
		} catch (err) {
			const errno = err instanceof FsErr
				? err.errno
				: domErrorToErrno(err, this._fallback(op));
			this.errors += 1;
			this.lastError = {
				op,
				errno,
				name: (err && err.name) || '',
				message: (err && err.message) || String(err),
			};
			const path = String((message.args && message.args.path) || '');
			if (errno === E.ENOENT && path) this.backend._forget(path);
			replyHostFs(this.views, { errno });
		} finally {
			this.busy = false;
		}
	}

	/* Context-sensitive TypeMismatchError defaults (see hostdir-fs.mjs). */
	_fallback(op) {
		if (op === 'read' || op === 'write' || op === 'truncate' || op === 'size' || op === 'creat') {
			return E.EISDIR;
		}
		return E.ENOTDIR;
	}

	async _dispatch(op, args) {
		const b = this.backend;
		const path = String(args.path == null ? '' : args.path);
		switch (op) {
			case 'stat': return { json: await b.stat(path) };
			case 'list': return { json: { entries: await b.list(path) } };
			case 'read': return { bytes: await b.read(path, args.offset, args.len) };
			case 'write': return { json: await b.write(path, args.offset, args.data, args.append === true) };
			case 'truncate': return { json: await b.truncate(path, args.size) };
			case 'size': return { json: await b.size(path) };
			case 'creat': return { json: await b.creat(path) };
			case 'mkdir': return { json: await b.mkdir(path) };
			case 'remove': return { json: await b.remove(path, args.dir === true) };
			case 'rename': return { json: await b.rename(path, String(args.to == null ? '' : args.to)) };
			case 'flush': return { json: await b.flush(path) };
			case 'statfs': return { json: await b.statfs() };
			case 'refresh': return { json: b.refresh() };
			default: throw new FsErr(E.ENOSYS, op);
		}
	}

	/** Commit every open writer and stop answering (unmount / Worker restart). */
	async close() {
		this.closed = true;
		try {
			await this.backend.flushAll();
		} catch (err) {
			this.log(`hostdir: flushAll failed: ${err && err.message}`);
		}
	}
}

export { FsErr, splitRel, OVERLAY_CAP };