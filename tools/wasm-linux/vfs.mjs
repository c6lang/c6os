/*
 * Host-side VFS for the wasm32-linux Node host (L2).
 *
 * The guest sees a real Linux filesystem rooted at `options.root` (default:
 * the host process cwd).  Everything is chroot-like: "/" is the root
 * directory, ".." stops at "/", and a resolved path whose *host* realpath
 * lands outside the root is rejected with EACCES (this also covers symlinks
 * that point out of the tree).
 *
 * Deliberate limits:
 *   - no inode model: fds remember host paths, so fstat/fchdir work but a
 *     rename of an already-open directory may leave a stale guest path;
 *   - no mount points, no permissions beyond what the host kernel enforces;
 *   - regular files are host fds with an explicit position (dup shares the
 *     description, so it also shares the position, like POSIX);
 *   - directories are host paths enumerated with readdirSync; getdents64
 *     snapshots the directory when the offset is 0;
 *   - absolute symlink targets are re-rooted under `root` on creation and
 *     translated back on readlinkat, so `ln -s /foo` inside the guest keeps
 *     working inside the guest root.
 *
 * All methods throw `VfsError` carrying a Linux errno; the syscall layer in
 * linux-host.mjs turns that into `-errno`.
 *
 * Struct layouts used by the caller (musl wasm32, asm-generic):
 *   struct kstat      104 B (see kstatFromStats)
 *   linux_dirent64    d_ino@0 u64, d_off@8 i64, d_reclen@16 u16, d_type@18
 *   iovec 8 B, pollfd 8 B, utsname 390 B, timespec64 16 B, termios 60 B
 */
import fs from 'node:fs';
import path from 'node:path';

/* ---- errno (Linux asm-generic values) ---------------------------------- */

export const errno = Object.freeze({
	EPERM: 1,
	ENOENT: 2,
	ESRCH: 3,
	EINTR: 4,
	EIO: 5,
	ENXIO: 6,
	E2BIG: 7,
	ENOEXEC: 8,
	EBADF: 9,
	ECHILD: 10,
	EAGAIN: 11,
	ENOMEM: 12,
	EACCES: 13,
	EFAULT: 14,
	ENOTBLK: 15,
	EBUSY: 16,
	EEXIST: 17,
	EXDEV: 18,
	ENODEV: 19,
	ENOTDIR: 20,
	EISDIR: 21,
	EINVAL: 22,
	ENFILE: 23,
	EMFILE: 24,
	ENOTTY: 25,
	ETXTBSY: 26,
	EFBIG: 27,
	ENOSPC: 28,
	ESPIPE: 29,
	EROFS: 30,
	EMLINK: 31,
	EPIPE: 32,
	ERANGE: 34,
	ENAMETOOLONG: 36,
	ENOSYS: 38,
	ENOTEMPTY: 39,
	ELOOP: 40,
	EOVERFLOW: 75,
	ENOTSUP: 95,
});

/** errno -> VfsError; host filesystem errors are translated by code. */
export class VfsError extends Error {
	constructor(code, detail) {
		super(detail ? `errno ${code}: ${detail}` : `errno ${code}`);
		this.name = 'VfsError';
		this.errno = code;
	}
}

const HOST_ERRNO = {
	EPERM: errno.EPERM,
	ENOENT: errno.ENOENT,
	ESRCH: errno.ESRCH,
	EINTR: errno.EINTR,
	EIO: errno.EIO,
	ENXIO: errno.ENXIO,
	EBADF: errno.EBADF,
	EAGAIN: errno.EAGAIN,
	ENOMEM: errno.ENOMEM,
	EACCES: errno.EACCES,
	EFAULT: errno.EFAULT,
	EBUSY: errno.EBUSY,
	EEXIST: errno.EEXIST,
	EXDEV: errno.EXDEV,
	ENODEV: errno.ENODEV,
	ENOTDIR: errno.ENOTDIR,
	EISDIR: errno.EISDIR,
	EINVAL: errno.EINVAL,
	ENFILE: errno.ENFILE,
	EMFILE: errno.EMFILE,
	ENOTTY: errno.ENOTTY,
	EFBIG: errno.EFBIG,
	ENOSPC: errno.ENOSPC,
	ESPIPE: errno.ESPIPE,
	EROFS: errno.EROFS,
	EMLINK: errno.EMLINK,
	EPIPE: errno.EPIPE,
	ERANGE: errno.ERANGE,
	ENAMETOOLONG: errno.ENAMETOOLONG,
	ENOSYS: errno.ENOSYS,
	ENOTEMPTY: errno.ENOTEMPTY,
	ELOOP: errno.ELOOP,
	EOVERFLOW: errno.EOVERFLOW,
	ENOTSUP: errno.ENOTSUP,
};

export function hostErrno(err) {
	if (err instanceof VfsError) return err.errno;
	if (err && typeof err.errno === 'number' && err.errno > 0) return err.errno;
	const code = err && err.code;
	if (typeof code === 'string' && HOST_ERRNO[code]) return HOST_ERRNO[code];
	return errno.EIO;
}

function asVfsError(err) {
	return err instanceof VfsError ? err : new VfsError(hostErrno(err), err?.message);
}

/* ---- ABI constants ----------------------------------------------------- */

export const AT_FDCWD = -100;
export const AT_SYMLINK_NOFOLLOW = 0x100;
export const AT_REMOVEDIR = 0x200;
export const AT_SYMLINK_FOLLOW = 0x400;
export const AT_EMPTY_PATH = 0x1000;

/** asm-generic open(2) flags (the guest passes these, not host values). */
export const openFlags = Object.freeze({
	ACCMODE: 0o3,
	RDONLY: 0o0,
	WRONLY: 0o1,
	RDWR: 0o2,
	CREAT: 0o100,
	EXCL: 0o200,
	NOCTTY: 0o400,
	TRUNC: 0o1000,
	APPEND: 0o2000,
	NONBLOCK: 0o4000,
	DSYNC: 0o10000,
	DIRECTORY: 0o200000,
	NOFOLLOW: 0o400000,
	LARGEFILE: 0o100000,
	CLOEXEC: 0o2000000,
	PATH: 0o10000000,
	TMPFILE: 0o20200000,
});

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;

const NS_PER_SEC = 1000000000n;
const MAX_POSITION = 9007199254740991; // 2^53-1, safe for fd positions

function modeType(mode) {
	return Number(mode) & S_IFMT;
}

function splitNs(ns) {
	let sec = Number(ns / NS_PER_SEC);
	let nsec = Number(ns % NS_PER_SEC);
	if (nsec < 0) {
		sec -= 1;
		nsec += 1000000000;
	}
	sec = Math.max(-2147483648, Math.min(2147483647, sec));
	return [sec, nsec | 0];
}

function clampBig(value, min, max) {
	if (value < min) return min;
	if (value > max) return max;
	return value;
}

/* ---- Vfs --------------------------------------------------------------- */

export class Vfs {
	/**
	 * @param {object} [options]
	 * @param {string} [options.root] host directory exported as guest "/"
	 * @param {string} [options.cwd] initial guest cwd (default "/")
	 */
	constructor(options = {}) {
		const root = path.resolve(options.root ?? process.cwd());
		try {
			this.root = fs.realpathSync(root);
		} catch (err) {
			throw new Error(`wasm-linux root '${root}' is not usable: ${err.message}`);
		}
		const stat = fs.statSync(this.root);
		if (!stat.isDirectory()) throw new Error(`wasm-linux root '${root}' is not a directory`);

		this.cwd = options.cwd ?? '/';
		if (typeof this.cwd !== 'string' || !this.cwd.startsWith('/')) {
			throw new Error(`wasm-linux cwd must be an absolute guest path, got ${this.cwd}`);
		}
		this.cwd = this._normalizeGuest(this.cwd).guest;

		/** @type {Array<object|null>} fd slot -> file description */
		this.fds = [
			{ kind: 'std', hostFd: 0, guestPath: null, refs: 1, cloexec: false },
			{ kind: 'std', hostFd: 1, guestPath: null, refs: 1, cloexec: false },
			{ kind: 'std', hostFd: 2, guestPath: null, refs: 1, cloexec: false },
		];
	}

	/* ---- fd table ------------------------------------------------------ */

	_get(fd) {
		fd = fd | 0;
		if (fd < 0 || fd >= this.fds.length) throw new VfsError(errno.EBADF);
		const desc = this.fds[fd];
		if (!desc) throw new VfsError(errno.EBADF);
		return desc;
	}

	hasFd(fd) {
		return fd >= 0 && fd < this.fds.length && !!this.fds[fd];
	}

	_alloc(desc) {
		let fd = 0;
		while (fd < this.fds.length && this.fds[fd]) fd++;
		if (fd >= 1024) throw new VfsError(errno.EMFILE);
		if (fd === this.fds.length) this.fds.push(desc);
		else this.fds[fd] = desc;
		return fd;
	}

	_retain(desc) {
		desc.refs = (desc.refs ?? 1) + 1;
	}

	_release(desc) {
		desc.refs = (desc.refs ?? 1) - 1;
		if (desc.refs > 0) return;
		if (desc.kind === 'file') {
			try {
				fs.closeSync(desc.hostFd);
			} catch {
				/* the fd is gone either way */
			}
		}
	}

	/** Host fd behind a std/file descriptor, or -1 (dirs, O_PATH handles). */
	stdFd(fd) {
		const desc = this._get(fd);
		if (desc.kind === 'std') return desc.hostFd;
		return -1;
	}

	close(fd) {
		const desc = this._get(fd);
		this.fds[fd] = null;
		this._release(desc);
		return 0;
	}

	dup(fd) {
		const desc = this._get(fd);
		this._retain(desc);
		try {
			return this._alloc(desc);
		} catch (err) {
			this._release(desc);
			throw err;
		}
	}

	dupAtLeast(fd, min) {
		const desc = this._get(fd);
		min = Math.max(0, min | 0);
		let slot = min;
		while (slot < this.fds.length && this.fds[slot]) slot++;
		if (slot >= 1024) throw new VfsError(errno.EMFILE);
		this._retain(desc);
		for (let i = this.fds.length; i < slot; i++) this.fds.push(null);
		if (slot === this.fds.length) this.fds.push(desc);
		else this.fds[slot] = desc;
		return slot;
	}

	dup3(oldFd, newFd, flags) {
		if (oldFd === newFd) throw new VfsError(errno.EINVAL);
		const desc = this._get(oldFd);
		newFd = newFd | 0;
		if (newFd < 0 || newFd >= 1024) throw new VfsError(errno.EBADF);
		if (newFd < this.fds.length && this.fds[newFd]) {
			const old = this.fds[newFd];
			this.fds[newFd] = null;
			this._release(old);
		}
		this._retain(desc);
		for (let i = this.fds.length; i < newFd; i++) this.fds.push(null);
		if (newFd === this.fds.length) this.fds.push(desc);
		else this.fds[newFd] = desc;
		if (flags & openFlags.CLOEXEC) desc.cloexec = true;
		return newFd;
	}

	flagsOf(fd) {
		const desc = this._get(fd);
		if (desc.kind === 'file') return desc.flags >>> 0;
		if (desc.kind === 'dir') return openFlags.RDONLY | openFlags.DIRECTORY;
		if (desc.kind === 'opath') return openFlags.RDONLY | openFlags.PATH | (desc.isDir ? openFlags.DIRECTORY : 0);
		return openFlags.RDONLY;
	}

	getFdFlags(fd) {
		return this._get(fd).cloexec ? 1 : 0;
	}

	setFdFlags(fd, value) {
		const desc = this._get(fd);
		/* FD_CLOEXEC is a per-fd flag, but the std descriptions are shared: a
		 * fork clone reuses the same host-stdio description object, and dup()
		 * shares it too.  Mutating that shared object makes one fd's flag
		 * leak into every other fd/process pointing at the same description
		 * (e.g. BusyBox ash saving fd 1 with F_DUPFD_CLOEXEC before a recipe
		 * redirect kills stdout for every later child make spawns).  Copy the
		 * std description before setting the flag; host stdio has no shared
		 * file offset, so this keeps the clone semantics intact. */
		if (desc.kind === 'std') {
			const copy = { ...desc };
			this.fds[fd] = copy;
			copy.cloexec = !!(value & 1);
			return 0;
		}
		desc.cloexec = !!(value & 1);
		return 0;
	}

	setStatusFlags(fd, flags) {
		const desc = this._get(fd);
		if (desc.kind === 'file') {
			desc.append = !!(flags & openFlags.APPEND);
			desc.flags = (desc.flags & openFlags.ACCMODE) | (flags & ~openFlags.ACCMODE);
		}
		return 0;
	}

	/* ---- path resolution ----------------------------------------------- */

	_normalizeGuest(raw) {
		const parts = [];
		for (const seg of raw.split('/')) {
			if (seg === '' || seg === '.') continue;
			if (seg === '..') {
				if (parts.length) parts.pop();
				continue;
			}
			parts.push(seg);
		}
		return { guest: '/' + parts.join('/'), parts };
	}

	_baseFor(dirfd) {
		if (dirfd === AT_FDCWD || dirfd === undefined || dirfd === null) {
			const parts = this.cwd === '/' ? [] : this.cwd.slice(1).split('/');
			return { host: this.root, guest: this.cwd, parts };
		}
		const desc = this._get(dirfd);
		if (desc.kind === 'file' || desc.kind === 'std') throw new VfsError(errno.ENOTDIR);
		if (desc.kind === 'opath' && !desc.isDir) throw new VfsError(errno.ENOTDIR);
		return {
			host: desc.hostPath,
			guest: desc.guestPath,
			parts: desc.guestPath === '/' ? [] : desc.guestPath.slice(1).split('/'),
		};
	}

	/**
	 * Resolve a guest path.  `follow` (default true) decides whether the final
	 * component may be a symlink; the sandbox check always uses host realpath,
	 * so a link escaping the root is EACCES instead of a host escape.
	 *
	 * @returns {{hostPath: string, guestPath: string}}
	 */
	resolve(dirfd, raw, options = {}) {
		if (typeof raw !== 'string') throw new VfsError(errno.EINVAL);
		if (raw.length === 0) throw new VfsError(errno.ENOENT);
		if (raw.length > 4096) throw new VfsError(errno.ENAMETOOLONG);
		if (raw.includes('\0')) throw new VfsError(errno.EINVAL);

		const follow = options.follow !== false;
		let baseHost;
		let guestBase = [];
		if (raw.startsWith('/')) {
			baseHost = this.root;
		} else {
			const base = this._baseFor(dirfd);
			baseHost = base.host;
			guestBase = base.parts.slice();
		}

		// Relative components only; ".." is clamped at the guest root, which
		// is the chroot ("/.." == "/") behaviour.
		const parts = [];
		for (const seg of raw.split('/')) {
			if (seg === '' || seg === '.') continue;
			if (seg === '..') {
				if (parts.length) parts.pop();
				continue;
			}
			parts.push(seg);
		}

		const hostPath = parts.length ? path.join(baseHost, ...parts) : baseHost;
		const guestPath = '/' + guestBase.concat(parts).join('/');
		this._checkSandbox(hostPath, follow);
		return { hostPath, guestPath };
	}

	_insideRoot(realPath) {
		return realPath === this.root || realPath.startsWith(this.root + path.sep);
	}

	_checkSandbox(hostPath, follow) {
		if (follow) {
			let real;
			try {
				real = fs.realpathSync(hostPath);
			} catch (err) {
				if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
					this._checkParent(hostPath);
					return;
				}
				throw asVfsError(err);
			}
			if (!this._insideRoot(real)) {
				throw new VfsError(errno.EACCES, `path escapes wasm-linux root: ${hostPath}`);
			}
			return;
		}
		this._checkParent(hostPath);
	}

	_checkParent(hostPath) {
		if (hostPath === this.root) return;
		let real;
		try {
			real = fs.realpathSync(path.dirname(hostPath));
		} catch (err) {
			throw asVfsError(err);
		}
		if (!this._insideRoot(real)) {
			throw new VfsError(errno.EACCES, `path escapes wasm-linux root: ${hostPath}`);
		}
	}

	/* ---- stat / kstat -------------------------------------------------- */

	/**
	 * Fill the guest ABI's 104-byte struct kstat description.  `stats` is a
	 * bigint fs.Stats (or a synthetic object with the same field names).
	 */
	kstatFromStats(stats) {
		const [atimeSec, atimeNsec] = splitNs(stats.atimeNs);
		const [mtimeSec, mtimeNsec] = splitNs(stats.mtimeNs);
		const [ctimeSec, ctimeNsec] = splitNs(stats.ctimeNs);
		return {
			dev: BigInt(stats.dev),
			ino: BigInt(stats.ino),
			mode: Number(stats.mode) >>> 0,
			nlink: Number(stats.nlink) >>> 0,
			uid: Number(stats.uid) >>> 0,
			gid: Number(stats.gid) >>> 0,
			rdev: BigInt(stats.rdev),
			size: BigInt(stats.size),
			blksize: Number(stats.blksize),
			blocks: BigInt(stats.blocks),
			atimeSec,
			atimeNsec,
			mtimeSec,
			mtimeNsec,
			ctimeSec,
			ctimeNsec,
		};
	}

	_syntheticStdKstat() {
		return {
			dev: 0n,
			ino: 0n,
			mode: S_IFCHR | 0o666,
			nlink: 1,
			uid: 0,
			gid: 0,
			rdev: 0n,
			size: 0n,
			blksize: 4096,
			blocks: 0n,
			atimeSec: 0,
			atimeNsec: 0,
			mtimeSec: 0,
			mtimeNsec: 0,
			ctimeSec: 0,
			ctimeNsec: 0,
		};
	}

	_statOrThrow(hostPath, follow = true) {
		try {
			return follow
				? fs.statSync(hostPath, { bigint: true })
				: fs.lstatSync(hostPath, { bigint: true });
		} catch (err) {
			throw asVfsError(err);
		}
	}

	_statOrNull(hostPath, follow = true) {
		try {
			return follow
				? fs.statSync(hostPath, { bigint: true, throwIfNoEntry: false })
				: fs.lstatSync(hostPath, { bigint: true, throwIfNoEntry: false });
		} catch (err) {
			if (err?.code === 'ENOENT') return undefined;
			throw asVfsError(err);
		}
	}

	fstat(fd) {
		const desc = this._get(fd);
		if (desc.kind === 'std') return this._syntheticStdKstat();
		if (desc.kind === 'file') {
			try {
				return this.kstatFromStats(fs.fstatSync(desc.hostFd, { bigint: true }));
			} catch (err) {
				throw asVfsError(err);
			}
		}
		return this.kstatFromStats(this._statOrThrow(desc.hostPath, true));
	}

	statAt(dirfd, raw, flags) {
		if (raw === '') {
			if ((flags & AT_EMPTY_PATH) && dirfd !== AT_FDCWD && dirfd !== undefined) {
				return this.fstat(dirfd);
			}
			throw new VfsError(errno.ENOENT);
		}
		const follow = !(flags & AT_SYMLINK_NOFOLLOW);
		const target = this.resolve(dirfd, raw, { follow });
		return this.kstatFromStats(this._statOrThrow(target.hostPath, follow));
	}

	/* ---- open / read / write ------------------------------------------- */

	/**
	 * @param {number} dirfd AT_FDCWD or a directory fd
	 * @param {string} raw guest path
	 * @param {number} flags asm-generic open flags
	 * @param {number} mode creation mode (only used with O_CREAT)
	 * @returns {number} guest fd
	 */
	openat(dirfd, raw, flags, mode = 0o666) {
		const acc = flags & openFlags.ACCMODE;
		const wantDir = !!(flags & openFlags.DIRECTORY);
		const wantPath = !!(flags & openFlags.PATH);
		const nofollow = !!(flags & openFlags.NOFOLLOW);

		const target = this.resolve(dirfd, raw, { follow: !nofollow });
		let stats = this._statOrNull(target.hostPath, !nofollow);
		if (nofollow && stats && modeType(stats.mode) === S_IFLNK) {
			throw new VfsError(errno.ELOOP);
		}

		if (!stats) {
			if (!(flags & openFlags.CREAT)) throw new VfsError(errno.ENOENT);
			if (wantDir) throw new VfsError(errno.EINVAL);
			// A dangling symlink would make the host kernel create the file
			// at the link target, which realpathSynced only checks when the
			// target exists.  Refuse that rather than risk an escape.
			const linkStats = this._statOrNull(target.hostPath, false);
			if (linkStats && modeType(linkStats.mode) === S_IFLNK) {
				throw new VfsError(errno.EACCES, `O_CREAT through dangling symlink: ${target.hostPath}`);
			}
		} else {
			if ((flags & openFlags.CREAT) && (flags & openFlags.EXCL)) {
				throw new VfsError(errno.EEXIST);
			}
			if (modeType(stats.mode) === S_IFDIR) {
				if (acc !== openFlags.RDONLY || (flags & openFlags.TRUNC)) {
					throw new VfsError(errno.EISDIR);
				}
				if (wantPath) {
					return this._alloc({
						kind: 'opath',
						hostPath: target.hostPath,
						guestPath: target.guestPath,
						isDir: true,
						refs: 1,
						cloexec: !!(flags & openFlags.CLOEXEC),
					});
				}
				return this._alloc({
					kind: 'dir',
					hostPath: target.hostPath,
					guestPath: target.guestPath,
					offset: 0,
					entries: null,
					refs: 1,
					cloexec: !!(flags & openFlags.CLOEXEC),
				});
			}
			if (wantDir) throw new VfsError(errno.ENOTDIR);
			if (wantPath) {
				return this._alloc({
					kind: 'opath',
					hostPath: target.hostPath,
					guestPath: target.guestPath,
					isDir: false,
					refs: 1,
					cloexec: !!(flags & openFlags.CLOEXEC),
				});
			}
		}

		const c = fs.constants;
		let hostFlags =
			acc === openFlags.RDWR
				? c.O_RDWR
				: acc === openFlags.WRONLY
					? c.O_WRONLY
					: c.O_RDONLY;
		if (flags & openFlags.CREAT) hostFlags |= c.O_CREAT;
		if (flags & openFlags.EXCL) hostFlags |= c.O_EXCL;
		if (flags & openFlags.TRUNC) hostFlags |= c.O_TRUNC;
		if (flags & openFlags.APPEND) hostFlags |= c.O_APPEND;
		if (nofollow) hostFlags |= c.O_NOFOLLOW;

		let hostFd;
		try {
			hostFd = fs.openSync(target.hostPath, hostFlags, mode & 0o7777);
		} catch (err) {
			throw asVfsError(err);
		}

		const desc = {
			kind: 'file',
			hostFd,
			hostPath: target.hostPath,
			guestPath: target.guestPath,
			flags,
			append: !!(flags & openFlags.APPEND),
			position: 0,
			refs: 1,
			cloexec: !!(flags & openFlags.CLOEXEC),
		};
		if (desc.append) {
			try {
				desc.position = Number(fs.fstatSync(hostFd, { bigint: true }).size);
			} catch {
				desc.position = 0;
			}
		}
		return this._alloc(desc);
	}

	read(fd, buffer) {
		const desc = this._get(fd);
		const len = buffer.length;
		if (len === 0) return 0;
		if (desc.kind === 'std') {
			if (desc.hostFd !== 0) throw new VfsError(errno.EBADF);
			try {
				return fs.readSync(0, buffer, 0, len, null);
			} catch (err) {
				throw asVfsError(err);
			}
		}
		if (desc.kind === 'dir') throw new VfsError(errno.EISDIR);
		if (desc.kind !== 'file') throw new VfsError(errno.EBADF);
		if ((desc.flags & openFlags.ACCMODE) === openFlags.WRONLY) throw new VfsError(errno.EBADF);
		if (desc.position > MAX_POSITION) throw new VfsError(errno.EOVERFLOW);
		try {
			const n = fs.readSync(desc.hostFd, buffer, 0, len, desc.position);
			desc.position += n;
			return n;
		} catch (err) {
			throw asVfsError(err);
		}
	}

	write(fd, buffer) {
		const desc = this._get(fd);
		const len = buffer.length;
		if (len === 0) return 0;
		if (desc.kind === 'std') {
			if (desc.hostFd === 0) throw new VfsError(errno.EBADF);
			// Node leaves inherited stdio non-blocking in some setups; retry
			// EAGAIN so a guest write() never loses bytes.
			let off = 0;
			while (off < len) {
				try {
					off += fs.writeSync(desc.hostFd, buffer, off);
				} catch (err) {
					if (err?.code === 'EAGAIN') continue;
					throw asVfsError(err);
				}
			}
			return len;
		}
		if (desc.kind === 'dir') throw new VfsError(errno.EISDIR);
		if (desc.kind !== 'file') throw new VfsError(errno.EBADF);
		if ((desc.flags & openFlags.ACCMODE) === openFlags.RDONLY) throw new VfsError(errno.EBADF);
		try {
			if (desc.append) {
				const n = fs.writeSync(desc.hostFd, buffer, 0, len, null);
				desc.position = Number(fs.fstatSync(desc.hostFd, { bigint: true }).size);
				return n;
			}
			if (desc.position > MAX_POSITION) throw new VfsError(errno.EOVERFLOW);
			const n = fs.writeSync(desc.hostFd, buffer, 0, len, desc.position);
			desc.position += n;
			return n;
		} catch (err) {
			throw asVfsError(err);
		}
	}

	/* ---- lseek (_llseek ABI) ------------------------------------------- */

	/**
	 * musl wasm32 has SYS__llseek, so the guest sends
	 * (fd, offset_high, offset_low, off_t *result, whence).
	 *
	 * @returns {bigint} the new offset (written back by the host)
	 */
	llseek(fd, offset, whence) {
		const desc = this._get(fd);
		if (desc.kind === 'std' || desc.kind === 'opath') throw new VfsError(errno.ESPIPE);

		if (desc.kind === 'dir') {
			if (whence === 0 /* SEEK_SET */) {
				if (offset < 0n) throw new VfsError(errno.EINVAL);
				desc.offset = Number(clampBig(offset, 0n, BigInt(MAX_POSITION)));
				if (desc.offset === 0) desc.entries = null; // rewinddir -> live view
				return BigInt(desc.offset);
			}
			if (whence === 1 /* SEEK_CUR */) {
				const next = BigInt(desc.offset) + offset;
				if (next < 0n) throw new VfsError(errno.EINVAL);
				desc.offset = Number(clampBig(next, 0n, BigInt(MAX_POSITION)));
				return BigInt(desc.offset);
			}
			if (whence === 2 /* SEEK_END */) {
				// A directory's "end" is its entry count.
				const total = this._dirEntries(desc).length;
				const next = BigInt(total) + offset;
				if (next < 0n) throw new VfsError(errno.EINVAL);
				desc.offset = Number(clampBig(next, 0n, BigInt(MAX_POSITION)));
				return BigInt(desc.offset);
			}
			throw new VfsError(errno.EINVAL);
		}

		let next;
		if (whence === 0) next = offset;
		else if (whence === 1) next = BigInt(desc.position) + offset;
		else if (whence === 2) {
			let size;
			try {
				size = fs.fstatSync(desc.hostFd, { bigint: true }).size;
			} catch (err) {
				throw asVfsError(err);
			}
			next = size + offset;
		} else throw new VfsError(errno.EINVAL);
		if (next < 0n) throw new VfsError(errno.EINVAL);
		if (next > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
		desc.position = Number(next);
		return next;
	}

	/* ---- directories --------------------------------------------------- */

	_dirEntries(desc) {
		if (desc.entries) return desc.entries;
		let dirStats;
		let parentStats;
		let names;
		try {
			dirStats = fs.statSync(desc.hostPath, { bigint: true });
			parentStats = fs.statSync(path.join(desc.hostPath, '..'), { bigint: true });
			names = fs.readdirSync(desc.hostPath, { withFileTypes: true });
		} catch (err) {
			throw asVfsError(err);
		}
		const entries = [
			{ name: '.', d_type: 4, ino: dirStats.ino },
			{ name: '..', d_type: 4, ino: parentStats.ino },
		];
		for (const dirent of names) {
			let ino = 0n;
			try {
				ino = fs.lstatSync(path.join(desc.hostPath, dirent.name), { bigint: true }).ino;
			} catch {
				ino = 0n;
			}
			let dType = 0;
			if (dirent.isFile()) dType = 8;
			else if (dirent.isDirectory()) dType = 4;
			else if (dirent.isSymbolicLink()) dType = 10;
			else if (dirent.isFIFO()) dType = 1;
			else if (dirent.isCharacterDevice()) dType = 2;
			else if (dirent.isBlockDevice()) dType = 6;
			else if (dirent.isSocket()) dType = 12;
			entries.push({ name: dirent.name, d_type: dType, ino });
		}
		desc.entries = entries;
		return entries;
	}

	/**
	 * Produce getdents64 records for one syscall.
	 *
	 * @param {number} fd directory fd
	 * @param {number} maxBytes guest buffer size
	 * @param {(entry: {name: string, d_type: number, ino: bigint, d_off: bigint}) => Buffer} encode
	 * @returns {{data: Buffer, count: number, eof: boolean}}
	 */
	getdents(fd, maxBytes, encode) {
		const desc = this._get(fd);
		if (desc.kind !== 'dir') throw new VfsError(desc.kind === 'file' ? errno.ENOTDIR : errno.EBADF);
		if (desc.offset === 0) desc.entries = null; // fresh snapshot per rewind/reopen
		const entries = this._dirEntries(desc);
		const chunks = [];
		let bytes = 0;
		let index = desc.offset;
		while (index < entries.length) {
			const entry = entries[index];
			const record = encode({ ...entry, d_off: BigInt(index + 1) });
			if (bytes + record.length > maxBytes) break;
			chunks.push(record);
			bytes += record.length;
			index++;
		}
		desc.offset = index;
		return {
			data: Buffer.concat(chunks, bytes),
			count: chunks.length,
			eof: index >= entries.length,
		};
	}

	/* ---- mutation ------------------------------------------------------ */

	mkdirat(dirfd, raw, mode) {
		const target = this.resolve(dirfd, raw, { follow: false });
		try {
			fs.mkdirSync(target.hostPath, { mode: mode & 0o7777 });
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	unlinkat(dirfd, raw, flags) {
		const target = this.resolve(dirfd, raw, { follow: false });
		try {
			if (flags & AT_REMOVEDIR) fs.rmdirSync(target.hostPath);
			else fs.unlinkSync(target.hostPath);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	renameat(olddirfd, oldRaw, newdirfd, newRaw) {
		const oldTarget = this.resolve(olddirfd, oldRaw, { follow: false });
		const newTarget = this.resolve(newdirfd, newRaw, { follow: false });
		try {
			fs.renameSync(oldTarget.hostPath, newTarget.hostPath);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	symlinkat(targetRaw, newdirfd, linkRaw) {
		if (typeof targetRaw !== 'string' || targetRaw.length === 0) throw new VfsError(errno.ENOENT);
		const link = this.resolve(newdirfd, linkRaw, { follow: false });
		// Absolute guest targets are re-rooted so that following them stays
		// inside the exported tree (readlinkat translates them back).
		const storedTarget = targetRaw.startsWith('/') ? path.join(this.root, targetRaw) : targetRaw;
		try {
			fs.symlinkSync(storedTarget, link.hostPath);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	readlinkat(dirfd, raw) {
		const target = this.resolve(dirfd, raw, { follow: false });
		let value;
		try {
			value = fs.readlinkSync(target.hostPath);
		} catch (err) {
			throw asVfsError(err);
		}
		const prefix = this.root + path.sep;
		if (value === this.root) return Buffer.from('/');
		if (value.startsWith(prefix)) return Buffer.from('/' + value.slice(prefix.length));
		return Buffer.from(value);
	}

	faccessat(dirfd, raw, amode, flags) {
		if (amode & ~0o7) throw new VfsError(errno.EINVAL);
		const follow = !(flags & AT_SYMLINK_NOFOLLOW);
		const target = this.resolve(dirfd, raw, { follow });
		if (amode === 0) {
			if (!this._statOrNull(target.hostPath, follow)) throw new VfsError(errno.ENOENT);
			return 0;
		}
		if (!follow) {
			const stats = this._statOrNull(target.hostPath, false);
			if (!stats) throw new VfsError(errno.ENOENT);
			const perms = Number(stats.mode) & 0o777;
			if ((amode & 0o4 && !(perms & 0o444)) || (amode & 0o2 && !(perms & 0o222)) || (amode & 0o1 && !(perms & 0o111))) {
				throw new VfsError(errno.EACCES);
			}
			return 0;
		}
		try {
			fs.accessSync(target.hostPath, amode);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	/* ---- cwd ----------------------------------------------------------- */

	getcwd() {
		return this.cwd;
	}

	chdir(raw) {
		const target = this.resolve(AT_FDCWD, raw, { follow: true });
		const stats = this._statOrThrow(target.hostPath, true);
		if (modeType(stats.mode) !== S_IFDIR) throw new VfsError(errno.ENOTDIR);
		this.cwd = target.guestPath;
		return 0;
	}

	fchdir(fd) {
		const desc = this._get(fd);
		if (desc.kind === 'file' || desc.kind === 'std') throw new VfsError(errno.ENOTDIR);
		if (desc.kind === 'opath' && !desc.isDir) throw new VfsError(errno.ENOTDIR);
		const stats = this._statOrThrow(desc.hostPath, true);
		if (modeType(stats.mode) !== S_IFDIR) throw new VfsError(errno.ENOTDIR);
		this.cwd = desc.guestPath;
		return 0;
	}

	/* ---- misc fs ops --------------------------------------------------- */

	fsync(fd) {
		const desc = this._get(fd);
		if (desc.kind === 'dir' || desc.kind === 'opath') return 0;
		if (desc.kind !== 'file') throw new VfsError(errno.EINVAL);
		try {
			fs.fsyncSync(desc.hostFd);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	ftruncate(fd, length) {
		const desc = this._get(fd);
		if (desc.kind === 'dir') throw new VfsError(errno.EISDIR);
		if (desc.kind !== 'file') throw new VfsError(errno.EINVAL);
		if ((desc.flags & openFlags.ACCMODE) === openFlags.RDONLY) throw new VfsError(errno.EINVAL);
		if (length < 0n) throw new VfsError(errno.EINVAL);
		if (length > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
		try {
			fs.ftruncateSync(desc.hostFd, Number(length));
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	truncate(raw, length) {
		if (length < 0n) throw new VfsError(errno.EINVAL);
		if (length > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
		const target = this.resolve(AT_FDCWD, raw, { follow: true });
		const stats = this._statOrThrow(target.hostPath, true);
		if (modeType(stats.mode) === S_IFDIR) throw new VfsError(errno.EISDIR);
		try {
			fs.truncateSync(target.hostPath, Number(length));
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	/**
	 * utimensat / futimens.
	 *
	 * @param {number} dirfd
	 * @param {string|null} raw guest path, or null for futimens(fd)
	 * @param {Array<[number, number]>|null} times [atime, mtime] sec/nsec,
	 *        null means UTIME_NOW for both; nsec may be UTIME_NOW/UTIME_OMIT
	 * @param {number} flags
	 */
	utimensat(dirfd, raw, times, flags) {
		const UTIME_NOW = 0x3fffffff;
		const UTIME_OMIT = 0x3ffffffe;
		let hostPath;
		let follow = true;
		if (raw === null || raw === '') {
			const desc = this._get(dirfd);
			if (desc.kind === 'std') return 0;
			hostPath = desc.hostPath;
			follow = false;
		} else {
			follow = !(flags & AT_SYMLINK_NOFOLLOW);
			hostPath = this.resolve(dirfd, raw, { follow }).hostPath;
		}

		const now = Date.now() / 1000;
		let current;
		try {
			current = follow ? fs.statSync(hostPath) : fs.lstatSync(hostPath);
		} catch (err) {
			throw asVfsError(err);
		}
		const pick = (spec, currentDate) => {
			if (!spec) return now;
			const [sec, nsec] = spec;
			if (nsec === UTIME_NOW) return now;
			if (nsec === UTIME_OMIT) return currentDate.getTime() / 1000;
			return sec + nsec / 1e9;
		};
		const atime = pick(times && times[0], current.atime);
		const mtime = pick(times && times[1], current.mtime);
		try {
			if (!follow && typeof fs.lutimesSync === 'function') fs.lutimesSync(hostPath, atime, mtime);
			else fs.utimesSync(hostPath, atime, mtime);
		} catch (err) {
			throw asVfsError(err);
		}
		return 0;
	}

	/* ---- misc helpers for the syscall layer ---------------------------- */

	/** Guest path of an fd (used by the host for diagnostics). */
	pathOf(fd) {
		const desc = this._get(fd);
		return desc.guestPath ?? null;
	}
}