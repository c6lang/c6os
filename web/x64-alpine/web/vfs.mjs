/*
 * vfs.mjs — the c6os host-side VFS for the x86_64 Alpine image.
 *
 * Backing store: the static image produced by build-image.mjs (one manifest +
 * one contiguous blob) plus an in-memory tmpfs for the manifest's writable
 * directories.  The guest never sees a host path: every c6_wasm_fs_* call
 * resolves inside this table, and writes outside the tmpfs are refused with
 * -EROFS instead of silently reaching the machine running the page.
 *
 * The class implements the *host-side* half of the c6os fs channel
 * (c6_wasm_fs_open/read/write/close/fstat/lseek/getcwd/stat/access/mkdir/
 * getdents64/readlinkat).  It takes kernel-linear-memory offsets, exactly the
 * ABI documented in include/c6os-linux-abi/c6os_linux_abi.h.
 */

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;

const O_ACCMODE = 3;
const O_CREAT = 0x40;
const O_EXCL = 0x80;
const O_TRUNC = 0x200;
const O_APPEND = 0x400;
const O_DIRECTORY = 0x10000;
const AT_FDCWD = -100;

const E = {
	EPERM: -1, ENOENT: -2, EBADF: -9, EACCES: -13, EFAULT: -14, EEXIST: -17,
	ENOTDIR: -20, EISDIR: -21, EINVAL: -22, EMFILE: -24, ENOSPC: -28,
	EROFS: -30, ERANGE: -34, ENAMETOOLONG: -36, ENOSYS: -38, ELOOP: -40,
};

function norm(p) {
	const out = [];
	for (const part of String(p).split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') { out.pop(); continue; }
		out.push(part);
	}
	return '/' + out.join('/');
}

function dirname(p) {
	const i = p.lastIndexOf('/');
	return i <= 0 ? '/' : p.slice(0, i);
}

/** Write an x86-64 `struct stat` (144 bytes) at kernel offset `ptr`. */
export function writeStat(mem, ptr, ent) {
	const dv = new DataView(mem.buffer, ptr, 144);
	const isDir = ent.kind === 'dir';
	const isLink = ent.kind === 'symlink';
	dv.setBigUint64(0, 1n, true);                       // st_dev
	dv.setBigUint64(8, BigInt(ent.ino || 0), true);     // st_ino
	dv.setBigUint64(16, isDir ? 2n : 1n, true);         // st_nlink
	dv.setUint32(24, isDir ? S_IFDIR | (ent.mode & 0o7777) : isLink ? S_IFLNK | 0o777 : S_IFREG | (ent.mode & 0o7777), true);
	dv.setUint32(28, 0, true);                          // st_uid (root)
	dv.setUint32(32, 0, true);                          // st_gid (root)
	dv.setUint32(36, 0, true);                          // __pad0
	dv.setBigUint64(40, 0n, true);                      // st_rdev
	dv.setBigInt64(48, BigInt(isDir ? 4096 : (ent.data ? ent.data.length : 0)), true); // st_size
	dv.setBigInt64(56, 4096n, true);                    // st_blksize
	dv.setBigInt64(64, BigInt(isDir ? 8 : Math.ceil((ent.data ? ent.data.length : 0) / 512)), true); // st_blocks
	const sec = BigInt(Math.floor((ent.mtimeMs || 1700000000000) / 1000));
	const nsec = BigInt(Math.floor(((ent.mtimeMs || 1700000000000) % 1000) * 1e6));
	for (const off of [72, 88, 104]) {
		dv.setBigInt64(off, sec, true);
		dv.setBigInt64(off + 8, nsec, true);
	}
	for (const off of [120, 128, 136]) dv.setBigInt64(off, 0n, true);
}

export class ImageFs {
	constructor(manifest, blob) {
		if (!manifest || manifest.format !== 'c6os-x64-alpine-image/1') {
			throw new Error('vfs: unsupported image manifest');
		}
		this.manifest = manifest;
		this.blob = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
		this.nodes = new Map();
		this.writable = manifest.writable.map(norm);
		this.nextFd = 3;
		this.nextIno = 100;
		this.fds = new Map();
		this.tmpfiles = new Map(); // path -> Uint8Array (tmpfs regular files)
		this.tmpdirs = new Set();  // extra tmpfs directories
		let ino = 1;
		for (const e of manifest.entries) {
			const node = {
				path: norm(e.path),
				kind: e.kind,
				mode: e.mode || 0o755,
				target: e.target,
				mtimeMs: e.mtimeMs,
				ino: ino++,
				data: null,
			};
			if (e.kind === 'file') {
				const off = Number(e.offset || 0);
				const len = Number(e.bytes || 0);
				node.data = this.blob.subarray(off, off + len);
			}
			this.nodes.set(node.path, node);
		}
	}

	/* ---- helpers -------------------------------------------------------- */
	parentOf(p) { return dirname(p); }

	isWritablePath(p) {
		p = norm(p);
		for (const w of this.writable) {
			if (p === w || p.startsWith(w + '/')) return true;
		}
		return false;
	}

	lookup(p, depth = 0) {
		if (depth > 40) return { err: E.ELOOP };
		p = norm(p);
		if (p === '/') return { node: this.nodes.get('/') };
		const parts = p.split('/').filter(Boolean);
		let cur = '/';
		for (let i = 0; i < parts.length; i++) {
			const next = cur === '/' ? '/' + parts[i] : cur + '/' + parts[i];
			const node = this.nodes.get(next);
			if (!node) {
				if (this.tmpdirs.has(next)) {
					cur = next;
					continue;
				}
				return { err: E.ENOENT };
			}
			if (node.kind === 'symlink') {
				const target = node.target.startsWith('/') ? node.target : norm(dirname(next) + '/' + node.target);
				const rest = parts.slice(i + 1).join('/');
				return this.lookup(target + (rest ? '/' + rest : ''), depth + 1);
			}
			if (i < parts.length - 1 && node.kind !== 'dir') return { err: E.ENOTDIR };
			cur = next;
		}
		const node = this.nodes.get(cur) || { path: cur, kind: 'dir', mode: 0o755, ino: ++this.nextIno, mtimeMs: Date.now() };
		return { node };
	}

	entryFor(p) {
		const r = this.lookup(p);
		if (r.err) return r;
		return { node: r.node };
	}

	readCString(mem, ptr, max = 4096) {
		ptr = ptr >>> 0;
		const bytes = new Uint8Array(mem.buffer);
		if (ptr >= bytes.length) return null;
		const end = Math.min(bytes.length, ptr + max);
		let i = ptr;
		while (i < end && bytes[i] !== 0) i++;
		if (i >= end) return null;
		try {
			return new TextDecoder().decode(bytes.subarray(ptr, i));
		} catch {
			return null;
		}
	}

	allocFd(entry) {
		const fd = this.nextFd++;
		this.fds.set(fd, entry);
		return fd;
	}

	/* ---- host channel: c6_wasm_fs_* ------------------------------------- */
	open(mem, dirfd, pathPtr, pathLen, flags, mode) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		let full = norm(p);
		if (dirfd !== AT_FDCWD && dirfd !== undefined && dirfd !== -100 && !p.startsWith('/')) {
			const dir = this.fds.get(dirfd);
			if (!dir || dir.kind !== 'dir') return E.EBADF;
			full = norm(dir.path + '/' + p);
		}
		const acc = flags & O_ACCMODE;
		const wantDir = (flags & O_DIRECTORY) !== 0;
		let r = this.lookup(full);
		if (r.err === E.ENOENT) {
			if (!(flags & O_CREAT)) return E.ENOENT;
			if (!this.isWritablePath(full)) return E.ROFS;
			if (r.err === E.ENOENT) {
				this.tmpfiles.set(full, new Uint8Array(0));
				this.nodes.set(full, {
					path: full, kind: 'file', mode: (mode || 0o666) & 0o7777,
					ino: this.nextIno++, mtimeMs: Date.now(), data: null,
				});
				r = this.lookup(full);
			}
		}
		if (r.err) return r.err;
		const node = r.node;
		if (wantDir && node.kind !== 'dir') return E.ENOTDIR;
		if (acc !== 0 && node.kind === 'dir') return EISDIR;
		if (acc !== 0 && !this.isWritablePath(full)) return E.ROFS;
		if ((flags & O_TRUNC) && node.kind === 'file') {
			if (!this.isWritablePath(full)) return E.ROFS;
			if (this.tmpfiles.has(full)) this.tmpfiles.set(full, new Uint8Array(0));
			this.nodes.get(full).data = new Uint8Array(0);
		}
		if (node.kind === 'dir') {
			return this.allocFd({ kind: 'dir', path: full, pos: 0, node });
		}
		const data = this.tmpfiles.get(full) || node.data || new Uint8Array(0);
		return this.allocFd({
			kind: 'file', path: full, pos: 0, node,
			data,
			writable: acc === 1 || acc === 2,
			append: (flags & O_APPEND) !== 0,
		});
	}

	read(mem, fd, bufPtr, len) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'file') return E.EISDIR;
		const avail = e.data.length - e.pos;
		const n = Math.max(0, Math.min(len, avail));
		if (n > 0) new Uint8Array(mem.buffer).set(e.data.subarray(e.pos, e.pos + n), bufPtr >>> 0);
		e.pos += n;
		return n;
	}

	write(mem, fd, bufPtr, len) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'file') return E.EISDIR;
		if (!e.writable) return E.EBADF;
		const src = new Uint8Array(mem.buffer).slice(bufPtr >>> 0, (bufPtr >>> 0) + len);
		if (e.append) {
			const cur = this.tmpfiles.get(e.path) || e.data || new Uint8Array(0);
			const out = new Uint8Array(cur.length + src.length);
			out.set(cur); out.set(src, cur.length);
			this.tmpfiles.set(e.path, out);
			e.data = out; e.pos = out.length;
			return len;
		}
		const cur = this.tmpfiles.get(e.path) || e.data || new Uint8Array(0);
		const end = e.pos + len;
		let out = cur;
		if (end > cur.length) {
			out = new Uint8Array(end);
			out.set(cur);
		}
		out.set(src, e.pos);
		this.tmpfiles.set(e.path, out);
		e.data = out;
		e.pos = end;
		this.nodes.get(e.path).data = out;
		return len;
	}

	close(fd) {
		if (!this.fds.has(fd)) return E.EBADF;
		this.fds.delete(fd);
		return 0;
	}

	fstat(mem, fd, stPtr) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		const node = e.kind === 'dir'
			? (this.nodes.get(e.path) || { kind: 'dir', mode: 0o755, ino: 1, mtimeMs: Date.now() })
			: { ...e.node, data: this.tmpfiles.get(e.path) || e.data };
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		return 0;
	}

	lseek(fd, off, whence) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'file') return E.EISDIR;
		const size = (e.data || new Uint8Array(0)).length;
		let next;
		if (whence === 0) next = Number(off);
		else if (whence === 1) next = e.pos + Number(off);
		else if (whence === 2) next = size + Number(off);
		else return E.EINVAL;
		if (next < 0) return E.EINVAL;
		e.pos = next;
		return next;
	}

	stat(mem, dirfd, pathPtr, stPtr, flags) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		let full = norm(p);
		if (dirfd !== AT_FDCWD && dirfd !== -100 && !p.startsWith('/')) {
			const d = this.fds.get(dirfd);
			if (!d) return E.EBADF;
			full = norm(d.path + '/' + p);
		}
		let r = this.lookup(full);
		if (r.err === E.ENOENT && (flags & 0x100) === 0) {
			// AT_SYMLINK_NOFOLLOW: report the link itself
		}
		if (r.err) return r.err;
		let node = r.node;
		if ((flags & 0x100) && node.kind !== 'symlink') {
			// lstat of a normal entry is the same node
		}
		if (this.tmpfiles.has(full)) node = { ...node, data: this.tmpfiles.get(full) };
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		return 0;
	}

	access(mem, pathPtr) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const r = this.lookup(p);
		return r.err || 0;
	}

	mkdir(mem, dirfd, pathPtr, pathLen, mode) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const full = norm(p);
		if (this.lookup(full).node) return E.EEXIST;
		if (!this.isWritablePath(full)) return E.ROFS;
		this.tmpdirs.add(full);
		this.nodes.set(full, { path: full, kind: 'dir', mode: (mode || 0o755) & 0o7777, ino: this.nextIno++, mtimeMs: Date.now() });
		return 0;
	}

	readlinkat(mem, dirfd, pathPtr, pathLen, bufPtr, bufsiz) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const r = this.lookup(p);
		if (r.err) return r.err;
		if (r.node.kind !== 'symlink') return E.EINVAL;
		const target = new TextEncoder().encode(r.node.target);
		const n = Math.min(target.length, bufsiz);
		new Uint8Array(mem.buffer).set(target.subarray(0, n), bufPtr >>> 0);
		return n;
	}

	getdents64(mem, fd, bufPtr, count) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'dir') return E.ENOTDIR;
		if (!e.dirents) {
			const entries = [];
			const base = e.path === '/' ? '/' : e.path;
			entries.push({ name: '.', type: 4, ino: e.node ? e.node.ino : 1 });
			entries.push({ name: '..', type: 4, ino: 1 });
			const seen = new Set();
			for (const [p, node] of this.nodes) {
				if (p === '/' || p === base) continue;
				if (dirname(p) !== base) continue;
				const name = p.slice(p.lastIndexOf('/') + 1);
				if (seen.has(name)) continue;
				seen.add(name);
				const type = node.kind === 'dir' ? 4 : node.kind === 'symlink' ? 10 : 8;
				entries.push({ name, type, ino: node.ino || 0 });
			}
			for (const p of this.tmpdirs) {
				if (dirname(p) !== base) continue;
				const name = p.slice(p.lastIndexOf('/') + 1);
				if (seen.has(name)) continue;
				seen.add(name);
				entries.push({ name, type: 4, ino: 1 });
			}
			e.dirents = entries;
			e.direntPos = 0;
		}
		let written = 0;
		while (e.direntPos < e.dirents.length) {
			const ent = e.dirents[e.direntPos];
			const name = new TextEncoder().encode(ent.name);
			const reclen = (19 + name.length + 1 + 7) & ~7;
			if (written + reclen > count) break;
			const off = (bufPtr >>> 0) + written;
			/* The guest may reuse this buffer after a module run; clear the
			 * whole record so the d_name terminator and padding are not
			 * stale bytes (readCString below relies on the NUL). */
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

	getcwd(mem, bufPtr, len) {
		const cwd = new TextEncoder().encode('/\0');
		if (len < cwd.length) return E.ERANGE;
		new Uint8Array(mem.buffer).set(cwd, bufPtr >>> 0);
		return 1;
	}
}
