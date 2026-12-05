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
 * getdents64/readlinkat plus the X4d follow-up unlink/rename/symlink/chmod/
 * chdir/umask/pread64/statfs/statx).  It takes kernel-linear-memory offsets,
 * exactly the ABI documented in include/c6os-linux-abi/c6os_linux_abi.h.
 *
 * The VFS keeps a per-instance cwd and umask: relative paths resolve against
 * the cwd (or an open directory fd), and mkdir/open(O_CREAT) get their mode
 * masked by umask, exactly like Linux.
 *
 * Descriptor numbers are a *recycled* space, not a monotonic counter.  The
 * c6os kernel stores every guest descriptor in a WASM_FD_MAX-entry row
 * (abi/wasm-linux/wasm_abi.h: 256 entries, valid indices 0..255) and answers
 * fd_obj()/fd_mark() outside that range with -EBADF, so a host fd >= 256 is a
 * number the kernel refuses: read(256)/close(256) fail, and the guest sees
 * files it just opened as "Bad file descriptor".  A long-running BusyBox app
 * (top refreshes /proc on every screen, ls/sort/grep open their inputs) used
 * to walk past that limit after ~250 opens.  close(2) therefore returns the
 * number to a free list and the next open/reserve takes the lowest free one --
 * Linux's rule, deterministic, and it keeps the numbers far below the kernel's
 * own top-down dup() range.  The pool hands out -EMFILE once all 256 slots are
 * taken instead of producing numbers the kernel cannot represent.
 *
 * After the manifest entries are loaded, `image-extra.mjs` installs the extra
 * read-only nodes the page needs on top of the stock Alpine rootfs
 * (/etc/resolv.conf, /usr/bin/curl, the curl() append to /etc/profile) plus the
 * synthetic devfs (/dev/null, /dev/zero, /dev/tty, /dev/ptmx, /dev/pts).  They
 * live in this same table, so every path lookup below sees them.
 *
 * Char devices and the pty pair
 * -----------------------------
 * A char-device node (`kind: 'chr'`) has no data buffer: `read`/`write` are
 * answered by the device, `writeStat` emits S_IFCHR plus the real `st_rdev`,
 * and getdents64 reports DT_CHR, so `ls -l /dev` prints `crw-rw-rw-`.
 *
 * `/dev/ptmx` allocates a Unix98 pty pair and hands out a *master* descriptor;
 * `/dev/pts/N` opens the slave of live pair N.  Both ends are ordinary entries
 * in the fd pool below, so the kernel keeps marking them OBJ_FILE and forwards
 * read/write/close/fstat/poll by host fd (see docs/x64lang-page-pty.md).  The
 * pair owns two byte rings: master->slave is fed through the *same* line
 * discipline the console uses (`tty-host.mjs` SabTty: ICANON buffering, erase,
 * CR->NL under ICRNL, ECHO, ^D/VEOF, ISIG ^C), and slave->master is the slave's
 * output with OPOST|ONLCR applied.  A read with nothing to deliver answers
 * -EAGAIN, never 0: the agent's pane reader treats `<=0` as "nothing this
 * frame" and would take 0 for EOF, and a blocking host read would wedge the
 * only guest thread (there is no second scheduler until Phase D).
 */

import { installImageExtras } from './image-extra.mjs';
import { SabTty } from './tty-host.mjs';
import { createTtySab } from './tty-layout.mjs';

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFCHR = 0o020000;

/* Linux UNIX98 pty device numbers: the master is the shared /dev/ptmx (5,2),
 * slave N is (136+N/256, N%256) on devpts. */
const PTMX_MAJOR = 5;
const PTMX_MINOR = 2;
const PTS_MAJOR = 136;

/* poll(2) event bits (a pty answers its own readiness; see ptyPoll). */
const POLLIN = 0x0001;
const POLLOUT = 0x0004;
const POLLHUP = 0x0010;

/* One direction of a pair is capped so a guest that never reads cannot grow
 * host memory without bound (an unbounded ring is a page-level OOM, not a
 * backpressure signal; Phase C/D own a blocking write). */
const PTY_RING_CAP = 0x40000;

/* A termios image the kernel also understands: 4 x u32 + c_line + c_cc[32] +
 * pad + 2 x u32 = 60 bytes (x86-64 glibc, abi/wasm-linux/wasm_abi.h:253). */
const TERMIOS_SIZE = 60;
const TERMIOS_OFLAG = 0x00000001;      /* OPOST */
const TERMIOS_ONLCR = 0x00000004;      /* ONLCR */
const TERMIOS_CFLAG = 0x00bf;          /* CS8|CREAD|B38400 */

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

/* Host descriptor space.  0/1/2 belong to the kernel's std fds, and the kernel
 * indexes its per-process fd row with the host number, so nothing >= FD_MAX
 * (WASM_FD_MAX in abi/wasm-linux/wasm_abi.h) may ever be handed to the guest. */
const FD_FIRST = 3;
const FD_MAX = 256;

const E = {
	EPERM: -1, ENOENT: -2, EIO: -5, ENXIO: -6, EBADF: -9, EAGAIN: -11, EACCES: -13,
	EFAULT: -14, EEXIST: -17, ENOTDIR: -20, EISDIR: -21, EINVAL: -22, EMFILE: -24,
	ENOTTY: -25, ENOSPC: -28, ESPIPE: -29, EROFS: -30, ERANGE: -34,
	ENAMETOOLONG: -36, ENOSYS: -38, ENOTEMPTY: -39, ELOOP: -40,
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

function fileSize(ent) {
	if (!ent) return 0;
	if (ent.kind === 'dir') return 4096;
	if (ent.kind === 'symlink') return new TextEncoder().encode(ent.target || '').length;
	return ent.data ? ent.data.length : 0;
}

/** glibc's x86-64 dev_t encoding for the device numbers a pty needs. */
function devRdev(major, minor) {
	return ((major & 0xfff) << 8) | (minor & 0xff);
}

/**
 * The slave half of a pty pair, built on the console's line discipline.
 *
 * Instead of a second implementation of canonical input/erase/CR->NL/ECHO/^D,
 * this subclasses `tty-host.mjs`'s SabTty and only replaces the two places
 * where the console talks to the page's SAB ring:
 *
 *   write(bytes)   echo (SabTty.echoBytes) and slave output (writeGuest, which
 *                  applies OPOST|ONLCR) both end up here -> the pair's
 *                  slave->master ring instead of the page's OUT ring;
 *   readInto       a slave read takes what the discipline has buffered and
 *                  reports -EAGAIN when there is nothing, instead of waiting on
 *                  Atomics.wait (the adapter's read is synchronous and there is
 *                  no second guest thread to deliver more input).
 *
 * Everything else -- processByte (ICRNL, erase+ECHOE, VEOF at line start, ECHO,
 * ISIG ^C), deliver/hasDeliverable, setTermios/getTermiosFlags and the default
 * termios image -- is the deployed console code, unmodified.
 */
class PtyDiscipline extends SabTty {
	constructor(pair) {
		super(createTtySab(), { log: () => {} });
		this.pair = pair;
	}

	write(bytes) {
		if (!bytes || !bytes.length) return 0;
		const ring = this.pair.toMaster;
		for (let i = 0; i < bytes.length; i += 1) {
			if (ring.length >= PTY_RING_CAP) break;
			ring.push(bytes[i] & 0xff);
		}
		return bytes.length;
	}

	readInto(mem, ptr, len) {
		const n = this.deliver(mem, ptr, len);
		if (n > 0) return n;
		if (this.eofPending && this.line.length === 0) {
			this.eofPending = false;
			return 0;                       /* ^D on an empty line: EOF */
		}
		return this.pair.masterClosed ? E.EIO : E.EAGAIN;
	}
}

/** Buffer an x86-64 `struct stat` (144 bytes) at kernel offset `ptr`. */
export function writeStat(mem, ptr, ent) {
	const dv = new DataView(mem.buffer, ptr, 144);
	const isDir = ent.kind === 'dir';
	const isLink = ent.kind === 'symlink';
	const isChr = ent.kind === 'chr';
	const size = fileSize(ent);
	dv.setBigUint64(0, 1n, true);                       // st_dev
	dv.setBigUint64(8, BigInt(ent.ino || 0), true);     // st_ino
	dv.setBigUint64(16, isDir ? 2n : 1n, true);         // st_nlink
	dv.setUint32(24, isDir ? S_IFDIR | (ent.mode & 0o7777)
		: isLink ? S_IFLNK | 0o777
			: isChr ? S_IFCHR | (ent.mode & 0o7777)
				: S_IFREG | (ent.mode & 0o7777), true);
	dv.setUint32(28, 0, true);                          // st_uid (root)
	dv.setUint32(32, 0, true);                          // st_gid (root)
	dv.setUint32(36, 0, true);                          // __pad0
	dv.setBigUint64(40, BigInt(isChr ? (ent.rdev || 0) : 0), true);  // st_rdev
	dv.setBigInt64(48, BigInt(size), true);             // st_size
	dv.setBigInt64(56, 4096n, true);                    // st_blksize
	dv.setBigInt64(64, BigInt(isDir ? 8 : Math.ceil(size / 512)), true); // st_blocks
	const sec = BigInt(Math.floor((ent.mtimeMs || 1700000000000) / 1000));
	const nsec = BigInt(Math.floor(((ent.mtimeMs || 1700000000000) % 1000) * 1e6));
	for (const off of [72, 88, 104]) {
		dv.setBigInt64(off, sec, true);
		dv.setBigInt64(off + 8, nsec, true);
	}
	for (const off of [120, 128, 136]) dv.setBigInt64(off, 0n, true);
}

/**
 * Write an x86-64 `struct statfs` (120 bytes) at kernel offset `ptr`.
 * The VFS is a tmpfs-like table: f_bsize/f_frsize are real 4096, the block
 * counts are derived from the table contents and never zero.
 */
export function writeStatfs(mem, ptr, info) {
	const dv = new DataView(mem.buffer, ptr, 120);
	dv.setBigInt64(0, 0x01021994n, true);               // f_type = TMPFS_MAGIC
	dv.setBigInt64(8, 4096n, true);                     // f_bsize
	dv.setBigInt64(16, BigInt(info.blocks), true);      // f_blocks
	dv.setBigInt64(24, BigInt(info.free), true);        // f_bfree
	dv.setBigInt64(32, BigInt(info.free), true);        // f_bavail
	dv.setBigInt64(40, BigInt(info.files), true);       // f_files
	dv.setBigInt64(48, BigInt(info.ffree), true);       // f_ffree
	dv.setUint32(56, 0x63, true);                       // f_fsid.val[0]
	dv.setUint32(60, 0x6f73, true);                     // f_fsid.val[1]
	dv.setBigInt64(64, 255n, true);                     // f_namelen
	dv.setBigInt64(72, 4096n, true);                    // f_frsize
	dv.setBigInt64(80, 0n, true);                       // f_flags
	for (let i = 0; i < 4; i += 1) dv.setBigInt64(88 + i * 8, 0n, true); // f_spare
}

/** Write an x86-64 `struct statx` (256 bytes) at kernel offset `ptr`. */
export function writeStatx(mem, ptr, ent) {
	const dv = new DataView(mem.buffer, ptr, 256);
	new Uint8Array(mem.buffer, ptr, 256).fill(0);
	const isDir = ent.kind === 'dir';
	const isLink = ent.kind === 'symlink';
	const isChr = ent.kind === 'chr';
	const size = fileSize(ent);
	const mode = isDir ? S_IFDIR | (ent.mode & 0o7777)
		: isLink ? S_IFLNK | 0o777
			: isChr ? S_IFCHR | (ent.mode & 0o7777)
				: S_IFREG | (ent.mode & 0o7777);
	dv.setUint32(0, 0x7ff, true);                       // stx_mask = STATX_BASIC_STATS
	dv.setUint32(4, 4096, true);                        // stx_blksize
	dv.setBigUint64(8, 0n, true);                       // stx_attributes
	dv.setUint32(16, isDir ? 2 : 1, true);              // stx_nlink
	dv.setUint32(20, 0, true);                          // stx_uid (root)
	dv.setUint32(24, 0, true);                          // stx_gid (root)
	dv.setUint16(28, mode & 0xffff, true);              // stx_mode
	dv.setUint16(30, 0, true);                          // __spare0
	dv.setBigUint64(32, BigInt(ent.ino || 0), true);    // stx_ino
	dv.setBigInt64(40, BigInt(size), true);             // stx_size
	dv.setBigInt64(48, BigInt(isDir ? 8 : Math.ceil(size / 512)), true); // stx_blocks
	dv.setBigUint64(56, 0n, true);                      // stx_attributes_mask
	const ms = ent.mtimeMs || 1700000000000;
	const sec = BigInt(Math.floor(ms / 1000));
	const nsec = Math.floor((ms % 1000) * 1e6);
	/* stx_atime @64, stx_btime @80, stx_ctime @96, stx_mtime @112:
	 * each is { s64 tv_sec; u32 tv_nsec; s32 __reserved }. */
	for (const off of [64, 80, 96, 112]) {
		dv.setBigInt64(off, sec, true);
		dv.setUint32(off + 8, nsec, true);
		dv.setInt32(off + 12, 0, true);
	}
	dv.setUint32(128, isChr ? ((ent.major || 0) & 0xfff) : 0, true);  // stx_rdev_major
	dv.setUint32(132, isChr ? ((ent.minor || 0) & 0xff) : 0, true);   // stx_rdev_minor
	dv.setUint32(136, 0, true);                         // stx_dev_major
	dv.setUint32(140, 1, true);                         // stx_dev_minor
	dv.setBigUint64(144, 1n, true);                     // stx_mnt_id
	dv.setUint32(152, 0, true);                         // stx_dio_mem_align
	dv.setUint32(156, 0, true);                         // stx_dio_offset_align
}

function procToNode(pn, path) {
	if (pn.kind === 'dir') {
		return { path, kind: 'dir', mode: 0o555, ino: pn.ino || 1, mtimeMs: Date.now(), entries: pn.entries || [], proc: true };
	}
	if (pn.kind === 'link') {
		return { path, kind: 'symlink', target: pn.target, mode: 0o777, ino: pn.ino || 1, mtimeMs: Date.now(), proc: true };
	}
	const content = pn.content ?? '';
	const data = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
	return { path, kind: 'file', mode: pn.mode ?? 0o444, ino: pn.ino || 1, mtimeMs: Date.now(), data, proc: true };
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
		/* Host fd pool: `nextFd` is the high-water mark, `freeFds` holds the
		 * numbers released by close(2) in ascending order, and `reservedFds`
		 * marks numbers handed out by reserveFd() (sockets / control sockets)
		 * that have no entry in `fds` but are still taken. */
		this.nextFd = FD_FIRST;
		this.freeFds = [];
		this.reservedFds = new Set();
		this.nextIno = 100;
		this.fds = new Map();
		this.tmpfiles = new Map(); // path -> Uint8Array (tmpfs regular files)
		this.tmpdirs = new Set();  // extra tmpfs directories
		this.procPid = 1;
		this.cwdByPid = new Map();
		this.umaskValue = 0o022;
		this.procfs = null;
		/* pty pairs by /dev/pts number; a freed slot stays null so the next
		 * /dev/ptmx open takes the lowest number, like Linux devpts. */
		this.ptys = [];
		/* The console tty behind fd 0/1/2, installed by the adapter.  /dev/tty
		 * is the same object, so `cat /dev/tty` reads the page's keyboard rather
		 * than inventing a second terminal.  A host with no tty answers -ENXIO
		 * (Linux's "no controlling terminal"). */
		this.consoleTty = null;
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
		/* Synthetic read-only nodes on top of the image (see image-extra.mjs).
		 * They are ordinary table rows, so lookup/stat/open/access/getdents64
		 * resolve them; image.bin and manifest.json stay untouched. */
		installImageExtras(this);
	}

	get cwd() { return this.cwdByPid ? (this.cwdByPid.get(this.procPid) ?? '/') : '/'; }
	set cwd(v) { if (!this.cwdByPid) this.cwdByPid = new Map(); this.cwdByPid.set(this.procPid, v); }

	/* ---- helpers -------------------------------------------------------- */
	parentOf(p) { return dirname(p); }

	isWritablePath(p) {
		p = norm(p);
		for (const w of this.writable) {
			if (p === w || p.startsWith(w + '/')) return true;
		}
		return false;
	}

	/* Resolve a guest path against dirfd (an open directory) or the VFS cwd.
	 * Returns { path } or { err }.  An absolute path ignores dirfd exactly
	 * like Linux; "" is ENOENT (never silently the root). */
	resolvePath(p, dirfd = AT_FDCWD) {
		const raw = String(p);
		if (raw === '') return { err: E.ENOENT };
		if (raw.startsWith('/')) return { path: norm(raw) };
		let base = this.cwd;
		if (dirfd !== undefined && dirfd !== null && dirfd !== AT_FDCWD && dirfd !== -100) {
			const d = this.fds.get(dirfd);
			if (!d) return { err: E.EBADF };
			if (d.kind !== 'dir') return { err: E.ENOTDIR };
			base = d.path;
		}
		return { path: norm(base + '/' + raw) };
	}

	lookup(p, depth = 0, follow = true) {
		if (depth > 40) return { err: E.ELOOP };
		p = norm(p);
		if (this.procfs && (p === '/proc' || p.startsWith('/proc/'))) {
			const pn = this.procfs.lookup(this.procPid, p, { follow });
			if (!pn) return { err: E.ENOENT };
			if (pn.kind === 'redirect') return this.lookup(pn.path, depth + 1, follow);
			return { node: procToNode(pn, p) };
		}
		if (p === '/') return { node: this.nodes.get('/') };
		const pty = this.ptyNodeAt(p);
		if (pty) return { node: pty };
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
				/* The final component is only followed when `follow` is set;
				 * lstat/unlink/readlink operate on the link itself. */
				if (!follow && i === parts.length - 1) return { node };
				const target = node.target.startsWith('/')
					? node.target
					: norm(dirname(next) + '/' + node.target);
				const rest = parts.slice(i + 1).join('/');
				return this.lookup(target + (rest ? '/' + rest : ''), depth + 1, follow);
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

	/* Every mutation invalidates open directory iterators: the next
	 * getdents64 must see the new table, not the stale snapshot. */
	invalidateDirents() {
		for (const e of this.fds.values()) {
			if (e.kind === 'dir') {
				delete e.dirents;
				delete e.direntPos;
			}
		}
	}

	ensureParent(full) {
		const parent = dirname(full);
		const r = this.lookup(parent);
		if (r.err) return r.err;
		if (r.node.kind !== 'dir') return E.ENOTDIR;
		return 0;
	}

	dirNotEmpty(path) {
		for (const p of this.nodes.keys()) {
			if (p !== path && dirname(p) === path) return true;
		}
		for (const p of this.tmpdirs) {
			if (p !== path && dirname(p) === path) return true;
		}
		return false;
	}

	removeNode(path) {
		this.nodes.delete(path);
		this.tmpfiles.delete(path);
		this.tmpdirs.delete(path);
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

	/* ---- host descriptor pool ------------------------------------------- */
	/* Lowest free descriptor, or -1 when the space is full.  The free list is
	 * kept sorted, so a released number is reused before the high-water mark
	 * moves -- Linux's "lowest unused fd" rule. */
	allocFdNum() {
		const free = this.freeFds;
		while (free.length > 0) {
			const fd = free.shift();
			if (this.fds.has(fd) || this.reservedFds.has(fd)) continue;
			return fd;
		}
		if (this.nextFd < FD_MAX) {
			const fd = this.nextFd;
			this.nextFd += 1;
			return fd;
		}
		return -1;
	}

	/* Put a descriptor number back, once, keeping the list ascending. */
	pushFreeFd(fd) {
		fd = fd | 0;
		if (fd < FD_FIRST || fd >= FD_MAX) return;
		const free = this.freeFds;
		let lo = 0;
		let hi = free.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (free[mid] < fd) lo = mid + 1;
			else hi = mid;
		}
		if (free[lo] === fd) return;              /* already free */
		free.splice(lo, 0, fd);
	}

	allocFd(entry) {
		const fd = this.allocFdNum();
		if (fd < 0) return E.EMFILE;
		this.fds.set(fd, entry);
		return fd;
	}

	/* Reserve a guest-visible fd without a backing table entry.  c6os uses the
	 * host fd returned by c6_wasm_socket_open() (and the adapter's no-relay
	 * control sockets) as the guest fd, so those numbers must come from the
	 * same pool as open(2) or a socket would shadow a file.  A full pool is
	 * reported as -EMFILE, which socket(2)/openat(2) pass straight to the
	 * guest. */
	reserveFd() {
		const fd = this.allocFdNum();
		if (fd < 0) return E.EMFILE;
		this.reservedFds.add(fd);
		return fd;
	}

	/* Release a number reserved by reserveFd().  The adapter calls this when a
	 * socket (or a control socket) is closed: the kernel's c6_wasm_socket_close
	 * path never touches this table, so without it every socket would leak a
	 * descriptor for the lifetime of the page.  Returns true when the number
	 * belonged to this pool. */
	releaseFd(fd) {
		fd = fd | 0;
		if (!this.reservedFds.delete(fd)) return false;
		this.pushFreeFd(fd);
		return true;
	}

	/* Number of free descriptors left (before the high-water mark is used up).
	 * Cheap, and used by the acceptance test to assert the pool is recycled. */
	fdCounts() {
		return {
			open: this.fds.size,
			reserved: this.reservedFds.size,
			free: this.freeFds.length,
			highWater: this.nextFd,
			limit: FD_MAX,
		};
	}

	/* ---- devfs: char devices and the pty pairs -------------------------- */

	/* The live slave node for /dev/pts/<n>, or null.  devpts entries are not
	 * table rows: they exist exactly as long as the pair does, so stat/lstat on
	 * /dev/pts/0 has to consult the pair table (that is what makes
	 * `ls -l /dev/pts` print a char-device line). */
	ptyNodeAt(p) {
		if (!p.startsWith('/dev/pts/')) return null;
		const rest = p.slice('/dev/pts/'.length);
		if (!/^\d{1,6}$/.test(rest)) return null;
		const pair = this.ptys[Number(rest)];
		return pair ? pair.node : null;
	}

	/* Lowest free pair number, or -1 when the table cannot grow. */
	ptyAlloc() {
		for (let n = 0; n < this.ptys.length; n += 1) {
			if (!this.ptys[n]) return n;
		}
		this.ptys.push(null);
		return this.ptys.length - 1;
	}

	/* /dev/ptmx or /dev/pts/<n>?  null for every other path, so open() can take
	 * the ordinary table route.  These two are decided before the read-only
	 * rules: /dev is not a writable tmpfs path and a pty fd is created, not
	 * looked up in the table. */
	openPtyPath(full, flags) {
		if (full !== '/dev/ptmx' && !full.startsWith('/dev/pts/')) return null;
		if ((flags & O_DIRECTORY) !== 0) return E.ENOTDIR;
		if (full === '/dev/ptmx') return this.openPtyMaster(flags);
		const rest = full.slice('/dev/pts/'.length);
		if (!/^\d{1,6}$/.test(rest)) return E.ENOENT;
		return this.openPtySlave(Number(rest));
	}

	/* open("/dev/ptmx", O_RDWR|O_NOCTTY): allocate pair N (locked, like Linux --
	 * unlockpt(3) is the separate TIOCSPTLCK call the agent makes next) and
	 * return the master descriptor from the same 256-slot fd pool. */
	openPtyMaster() {
		const n = this.ptyAlloc();
		if (n < 0) return E.EMFILE;
		const pair = {
			n,
			disc: null,
			toMaster: [],           /* slave output + echo, read by the master */
			masterFd: null,
			slaveFds: new Set(),
			masterClosed: false,
			slaveClosed: false,
			locked: true,
			winsize: { rows: 24, cols: 80 },
			node: {
				path: '/dev/pts/' + n,
				kind: 'chr',
				mode: 0o620,
				ino: this.nextIno++,
				mtimeMs: Date.now(),
				dev: 'pts',
				major: PTS_MAJOR + Math.floor(n / 256),
				minor: n % 256,
				rdev: devRdev(PTS_MAJOR + Math.floor(n / 256), n % 256),
			},
		};
		try {
			pair.disc = new PtyDiscipline(pair);
		} catch {
			/* No SharedArrayBuffer (the page must be cross-origin isolated for the
			 * console SAB too): without the console discipline there is no line
			 * discipline to reuse, so the honest answer is "not implemented". */
			return E.ENOSYS;
		}
		const entry = {
			kind: 'pty', role: 'master', pair, path: '/dev/ptmx',
			node: this.nodes.get('/dev/ptmx'),
		};
		const fd = this.allocFd(entry);
		if (fd < 0) return fd;
		entry.fd = fd;
		pair.masterFd = fd;
		this.ptys[n] = pair;
		return fd;
	}

	/* open("/dev/pts/N", O_RDWR): the slave end of live pair N.  A locked pair
	 * answers -EIO (Linux devpts: unlockpt() must come first), a freed number is
	 * ENOENT (the devpts entry ceased to exist). */
	openPtySlave(n) {
		const pair = this.ptys[n];
		if (!pair) return E.ENOENT;
		if (pair.locked) return E.EIO;
		const entry = { kind: 'pty', role: 'slave', pair, path: pair.node.path, node: pair.node };
		const fd = this.allocFd(entry);
		if (fd < 0) return fd;
		entry.fd = fd;
		pair.slaveFds.add(fd);
		pair.slaveClosed = false;
		return fd;
	}

	/* A char-device fd remembers which device it is; read/write/poll dispatch on
	 * `dev` instead of on a data buffer. */
	openChr(full, node) {
		if (node.dev === 'ptmx') return this.openPtyMaster();
		return this.allocFd({ kind: 'chr', dev: node.dev, path: full, node });
	}

	/* The pty fd entry ({ role, pair }), or null for every other fd.  The adapter
	 * asks this before answering a pty ioctl (see sysIoctl). */
	ptyFor(fd) {
		const e = this.fds.get(fd | 0);
		return e && e.kind === 'pty' ? e : null;
	}

	/* Is there buffered slave input?  Deliberately NOT SabTty.hasDeliverable():
	 * that waits for a complete canonical line, while this slice delivers a
	 * partial line (see ptyRead -- a canonical read that withholds bytes would
	 * have to block, and the guest has one thread until Phase D). */
	ptyDeliverable(pair) {
		const d = pair.disc;
		return d.line.length > 0 || d.rawBytes.length > 0 || d.eofPending;
	}

	ptyRead(e, mem, bufPtr, len) {
		const pair = e.pair;
		if (e.role === 'master') {
			const ring = pair.toMaster;
			if (ring.length === 0) {
				/* The slave end is gone: a real master read reports the hangup as
				 * EIO (see docs/x64lang-page-pty.md).  The agent's pane reader
				 * maps every errno it does not know to "nothing this frame", so
				 * this can never be mistaken for data or for its -2 close
				 * sentinel. */
				return pair.slaveClosed ? E.EIO : E.EAGAIN;
			}
			const n = Math.min(len, ring.length);
			new Uint8Array(mem.buffer).set(ring.splice(0, n), bufPtr >>> 0);
			return n;
		}
		const n = pair.disc.deliver(mem, bufPtr >>> 0, len);
		if (n > 0) return n;
		if (pair.disc.eofPending && pair.disc.line.length === 0) {
			pair.disc.eofPending = false;
			return 0;                       /* ^D on an empty line: EOF */
		}
		return pair.masterClosed ? E.EIO : E.EAGAIN;
	}

	ptyWrite(e, mem, bufPtr, len) {
		const pair = e.pair;
		if (len === 0) return 0;
		const src = new Uint8Array(mem.buffer).subarray(bufPtr >>> 0, (bufPtr >>> 0) + len);
		if (e.role === 'slave') {
			if (pair.masterClosed) return E.EIO;
			/* SabTty.writeGuest applies OPOST|ONLCR and then this pair's write()
			 * appends to the slave->master ring. */
			pair.disc.writeGuest(src);
			return len;
		}
		/* master -> slave: the console line discipline, byte by byte, exactly as
		 * the page's keyboard bytes enter SabTty (ICRNL, erase, ECHO, ^D, ^C). */
		for (let i = 0; i < src.length; i += 1) pair.disc.processByte(src[i]);
		return len;
	}

	chrRead(e, mem, bufPtr, len) {
		const out = new Uint8Array(mem.buffer);
		const at = bufPtr >>> 0;
		if (e.dev === 'null') return 0;                    /* always EOF */
		if (e.dev === 'zero') { out.fill(0, at, at + len); return len; }
		if (e.dev === 'tty') {
			const tty = this.consoleTty;
			if (!tty || typeof tty.readInto !== 'function') return E.ENXIO;
			/* The console read blocks on the SAB ring exactly like fd 0 (a
			 * /dev/tty read is the same wait on a real terminal). */
			const got = tty.readInto(out, at, len);
			return got < 0 ? got : (got > 0 ? got : 0);
		}
		return E.ENXIO;
	}

	chrWrite(e, mem, bufPtr, len) {
		const src = new Uint8Array(mem.buffer).subarray(bufPtr >>> 0, (bufPtr >>> 0) + len);
		if (e.dev === 'null' || e.dev === 'zero') return len;   /* swallowed */
		if (e.dev === 'tty') {
			const tty = this.consoleTty;
			if (!tty) return E.ENXIO;
			try {
				const writeFn = typeof tty.writeGuest === 'function'
					? tty.writeGuest.bind(tty) : tty.write.bind(tty);
				writeFn(src.slice());
			} catch {
				return E.EIO;
			}
			return len;
		}
		return E.ENXIO;
	}

	/* Readiness for the kernel's poll (c6_wasm_poll_get -> here), or null when the
	 * fd is not a device this VFS owns. */
	ptyPoll(fd) {
		const e = this.fds.get(fd | 0);
		if (!e) return null;
		if (e.kind === 'pty') {
			const pair = e.pair;
			let mask = POLLOUT;
			if (e.role === 'master') {
				if (pair.toMaster.length > 0) mask |= POLLIN;
				if (pair.slaveClosed) mask |= POLLHUP;
			} else {
				if (this.ptyDeliverable(pair)) mask |= POLLIN;
				if (pair.masterClosed) mask |= POLLHUP;
			}
			return mask;
		}
		if (e.kind !== 'chr') return null;
		if (e.dev === 'tty') {
			const tty = this.consoleTty;
			if (!tty || typeof tty.poll !== 'function') return POLLOUT | POLLHUP;
			const ready = tty.poll(0) & POLLIN;
			return POLLOUT | ready;
		}
		/* /dev/null, /dev/zero: always readable and writable. */
		return POLLIN | POLLOUT;
	}

	/* TIOCSPTLCK: locked until unlockpt() writes 0 through the pointer. */
	ptySetLocked(pair, unlock) {
		pair.locked = !unlock;
		return true;
	}

	ptyWinsize(pair) {
		return { rows: pair.winsize.rows, cols: pair.winsize.cols };
	}

	ptySetWinsize(pair, rows, cols) {
		if (rows > 0 && rows <= 0xffff) pair.winsize.rows = rows;
		if (cols > 0 && cols <= 0xffff) pair.winsize.cols = cols;
		return true;
	}

	/* TCGETS image: the pair's live flags (which start as the console's own
	 * default in SabTty) plus Linux's default control characters, in the
	 * 60-byte x86-64 layout the kernel and this guest both use. */
	ptyGetTermios(pair) {
		const out = new Uint8Array(TERMIOS_SIZE);
		const dv = new DataView(out.buffer);
		const f = pair.disc.getTermiosFlags();
		dv.setUint32(0, f.iflag >>> 0, true);        /* c_iflag: ICRNL|IXON */
		dv.setUint32(4, f.oflag >>> 0, true);        /* c_oflag: OPOST|ONLCR */
		dv.setUint32(8, TERMIOS_CFLAG, true);        /* c_cflag: CS8|CREAD|B38400 */
		dv.setUint32(12, f.lflag >>> 0, true);       /* c_lflag: ISIG|ICANON|ECHO|... */
		out[16] = 0;                                 /* c_line */
		out[17 + 0] = 0x03;                          /* VINTR */
		out[17 + 1] = 0x1c;                          /* VQUIT */
		out[17 + 2] = 0x7f;                          /* VERASE */
		out[17 + 3] = 0x15;                          /* VKILL */
		out[17 + 4] = 0x04;                          /* VEOF */
		out[17 + 5] = 0;                             /* VTIME */
		out[17 + 6] = 1;                             /* VMIN */
		out[17 + 8] = 0x11;                          /* VSTART */
		out[17 + 9] = 0x13;                          /* VSTOP */
		out[17 + 10] = 0x1a;                         /* VSUSP */
		out[17 + 12] = 0x12;                         /* VREPRINT */
		out[17 + 14] = 0x17;                         /* VWERASE */
		out[17 + 15] = 0x16;                         /* VLNEXT */
		dv.setUint32(49, 0x0f, true);                /* c_ispeed = B38400 */
		dv.setUint32(53, 0x0f, true);                /* c_ospeed = B38400 */
		return out;
	}

	ptySetTermios(pair, bytes) {
		if (!bytes || bytes.length < 16) return false;
		pair.disc.setTermios(bytes);   /* c_iflag/c_oflag/c_lflag, as the console */
		return true;
	}

	/* close(2) on a pty end.  A pair dies when both ends are gone: the number is
	 * released so the next /dev/ptmx open reuses it and /dev/pts/N disappears. */
	closePty(entry) {
		const pair = entry.pair;
		if (entry.role === 'master') {
			pair.masterClosed = true;
			pair.masterFd = null;
		} else {
			pair.slaveFds.delete(entry.fd);
			if (pair.slaveFds.size === 0) pair.slaveClosed = true;
		}
		if (pair.masterClosed && pair.slaveClosed) {
			pair.toMaster.length = 0;
			if (this.ptys[pair.n] === pair) this.ptys[pair.n] = null;
		}
	}

	/* ---- host channel: c6_wasm_fs_* ------------------------------------- */
	open(mem, dirfd, pathPtr, pathLen, flags, mode) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		const acc = flags & O_ACCMODE;
		const wantDir = (flags & O_DIRECTORY) !== 0;
		/* Device opens first: /dev is not a writable tmpfs path, /dev/ptmx is not
		 * a table row, and /dev/pts/N exists only while its pair does.  Doing
		 * this before the EROFS/ENOENT rules is what makes
		 * `echo hi >/dev/null` (ash adds O_CREAT) work. */
		const ptyFd = this.openPtyPath(full, flags);
		if (ptyFd !== null) return ptyFd;
		let r = this.lookup(full);
		if (r.err === E.ENOENT) {
			if (!(flags & O_CREAT)) return E.ENOENT;
			if (!this.isWritablePath(full)) return E.EROFS;
			const parentErr = this.ensureParent(full);
			if (parentErr) return parentErr;
			const perm = (mode === undefined ? 0o666 : Number(mode) & 0o7777) & ~this.umaskValue;
			this.tmpfiles.set(full, new Uint8Array(0));
			this.nodes.set(full, {
				path: full, kind: 'file', mode: perm,
				ino: this.nextIno++, mtimeMs: Date.now(), data: null,
			});
			this.invalidateDirents();
			r = this.lookup(full);
		} else if ((flags & O_CREAT) && (flags & O_EXCL) && !r.err) {
			return E.EEXIST;
		}
		if (r.err) return r.err;
		const node = r.node;
		if (wantDir && node.kind !== 'dir') return E.ENOTDIR;
		/* Char devices: the fd is the device, not a data buffer, and the device
		 * decides open() success (a locked /dev/pts/N is EIO, not EROFS). */
		if (node.kind === 'chr') return this.openChr(full, node);
		if (acc !== 0 && node.kind === 'dir') return EISDIR;
		if (acc !== 0 && node.proc) return E.EACCES;
		if (acc !== 0 && !this.isWritablePath(full)) return E.EROFS;
		if ((flags & O_TRUNC) && node.kind === 'file') {
			if (!this.isWritablePath(full)) return E.EROFS;
			if (this.tmpfiles.has(full)) this.tmpfiles.set(full, new Uint8Array(0));
			node.data = new Uint8Array(0);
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
		if (e.kind === 'pty') return this.ptyRead(e, mem, bufPtr, len);
		if (e.kind === 'chr') return this.chrRead(e, mem, bufPtr, len);
		if (e.kind !== 'file') return E.EISDIR;
		const avail = e.data.length - e.pos;
		const n = Math.max(0, Math.min(len, avail));
		if (n > 0) new Uint8Array(mem.buffer).set(e.data.subarray(e.pos, e.pos + n), bufPtr >>> 0);
		e.pos += n;
		return n;
	}

	/* pread64: read at an explicit offset without touching e.pos. */
	pread64(mem, fd, bufPtr, len, offset) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		/* A pty has no seekable offset (Linux: ESPIPE).  /dev/null and /dev/zero
		 * accept a pread and answer like read (0 / zero bytes): the offset is
		 * simply not recorded by the device. */
		if (e.kind === 'pty') return E.ESPIPE;
		if (e.kind === 'chr') return this.chrRead(e, mem, bufPtr, len);
		if (e.kind !== 'file') return E.EISDIR;
		const off = Number(offset);
		if (!Number.isFinite(off) || off < 0) return E.EINVAL;
		if (len === 0) return 0;
		const start = Math.min(off, e.data.length);
		const n = Math.max(0, Math.min(len, e.data.length - start));
		if (n > 0) new Uint8Array(mem.buffer).set(e.data.subarray(start, start + n), bufPtr >>> 0);
		return n;
	}

	write(mem, fd, bufPtr, len) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind === 'pty') return this.ptyWrite(e, mem, bufPtr, len);
		if (e.kind === 'chr') return this.chrWrite(e, mem, bufPtr, len);
		if (e.kind !== 'file') return E.EISDIR;
		if (!e.writable) return E.EBADF;
		const src = new Uint8Array(mem.buffer).slice(bufPtr >>> 0, (bufPtr >>> 0) + len);
		if (e.append) {
			const cur = this.tmpfiles.get(e.path) || e.data || new Uint8Array(0);
			const out = new Uint8Array(cur.length + src.length);
			out.set(cur); out.set(src, cur.length);
			this.tmpfiles.set(e.path, out);
			e.data = out; e.pos = out.length;
			const node = this.nodes.get(e.path);
			if (node) node.data = out;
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
		const node = this.nodes.get(e.path);
		if (node) node.data = out;
		return len;
	}

	/* close(2) on a file/directory fd.  The number goes back to the pool
	 * exactly once: a second close finds no table entry (and no reservation)
	 * and answers -EBADF without touching the free list, so a stale close can
	 * never hand the same number to two opens.  A reserved socket number is
	 * not a file fd here either -- close(2) for it travels the socket path. */
	close(fd) {
		fd = fd | 0;
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		this.fds.delete(fd);
		if (e.kind === 'pty') this.closePty(e);
		this.pushFreeFd(fd);
		return 0;
	}

	fstat(mem, fd, stPtr) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		let node;
		if (e.kind === 'dir') {
			node = e.node || this.nodes.get(e.path) ||
				{ kind: 'dir', mode: 0o755, ino: 1, mtimeMs: Date.now() };
		} else if (e.kind === 'pty' || e.kind === 'chr') {
			/* A device fd stats as its device node, so `ls -l /dev`,
			 * `fstat(0)`-style checks and statx see S_IFCHR + the real rdev. */
			node = e.node || this.nodes.get(e.path) || this.ptyNodeAt(e.path) ||
				{ kind: 'chr', mode: 0o666, ino: 1, mtimeMs: Date.now() };
		} else {
			node = { ...e.node, data: this.tmpfiles.get(e.path) || e.data };
		}
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		return 0;
	}

	lseek(fd, off, whence) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		/* A pty has no seekable offset (Linux: ESPIPE).  /dev/null, /dev/zero and
		 * /dev/tty accept lseek and report position 0. */
		if (e.kind === 'pty') return E.ESPIPE;
		if (e.kind === 'chr') return 0;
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
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		const follow = (flags & AT_SYMLINK_NOFOLLOW) === 0;
		const r = this.lookup(full, 0, follow);
		if (r.err) return r.err;
		let node = r.node;
		if (this.tmpfiles.has(full)) node = { ...node, data: this.tmpfiles.get(full) };
		writeStat(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		return 0;
	}

	access(mem, pathPtr) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, AT_FDCWD);
		if (resolved.err) return resolved.err;
		const r = this.lookup(resolved.path);
		return r.err || 0;
	}

	mkdir(mem, dirfd, pathPtr, pathLen, mode) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		if (!this.lookup(full, 0, false).err) return E.EEXIST;
		if (!this.isWritablePath(full)) return E.EROFS;
		const parentErr = this.ensureParent(full);
		if (parentErr) return parentErr;
		const perm = ((mode === undefined ? 0o755 : Number(mode)) & 0o7777) & ~this.umaskValue;
		this.tmpdirs.add(full);
		this.nodes.set(full, { path: full, kind: 'dir', mode: perm, ino: this.nextIno++, mtimeMs: Date.now() });
		this.invalidateDirents();
		return 0;
	}

	readlinkat(mem, dirfd, pathPtr, pathLen, bufPtr, bufsiz) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const r = this.lookup(resolved.path, 0, false);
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
			if (e.node && Array.isArray(e.node.entries)) {
				for (const ent of e.node.entries) {
					if (seen.has(ent.name)) continue;
					seen.add(ent.name);
					entries.push({ name: ent.name, type: ent.d_type ?? 8, ino: ent.ino || 0 });
				}
			}
			for (const [p, node] of this.nodes) {
				if (p === '/' || p === base) continue;
				if (dirname(p) !== base) continue;
				const name = p.slice(p.lastIndexOf('/') + 1);
				if (seen.has(name)) continue;
				seen.add(name);
				const type = node.kind === 'dir' ? 4
					: node.kind === 'symlink' ? 10
						: node.kind === 'chr' ? 2 /* DT_CHR */
							: 8;
				entries.push({ name, type, ino: node.ino || 0 });
			}
			/* devpts: the live slave nodes are not table rows (they come and go
			 * with the pair), so list them from the pty table.  `ls -l /dev/pts`
			 * then shows `crw--w----` entries for the pairs that exist, which is
			 * what a real /dev/pts mount does. */
			if (base === '/dev/pts') {
				for (const pair of this.ptys) {
					if (!pair) continue;
					const name = String(pair.n);
					if (seen.has(name)) continue;
					seen.add(name);
					entries.push({ name, type: 2, ino: pair.node.ino || 0 });
				}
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
		const bytes = new TextEncoder().encode(this.cwd + '\0');
		if (len < bytes.length) return E.ERANGE;
		new Uint8Array(mem.buffer).set(bytes, bufPtr >>> 0);
		return bytes.length - 1;
	}

	/* ---- X4d follow-up: path mutations / cwd / statfs / statx ----------- */
	unlink(mem, dirfd, pathPtr, pathLen, flags) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		if (full === '/') return E.EPERM;
		const r = this.lookup(full, 0, false);
		if (r.err) return r.err;
		const isDir = r.node.kind === 'dir';
		if (isDir) {
			if ((flags & AT_REMOVEDIR) === 0) return E.EISDIR;
			if (this.dirNotEmpty(full)) return E.ENOTEMPTY;
		} else if ((flags & AT_REMOVEDIR) !== 0) {
			return E.ENOTDIR;
		}
		if (!this.isWritablePath(full)) return E.EROFS;
		this.removeNode(full);
		this.invalidateDirents();
		return 0;
	}

	rename(mem, olddirfd, oldPathPtr, oldPathLen, newdirfd, newPathPtr, newPathLen, flags) {
		const oldRaw = this.readCString(mem, oldPathPtr);
		const newRaw = this.readCString(mem, newPathPtr);
		if (oldRaw === null || newRaw === null) return E.EFAULT;
		const o = this.resolvePath(oldRaw, olddirfd);
		const n = this.resolvePath(newRaw, newdirfd);
		if (o.err) return o.err;
		if (n.err) return n.err;
		const oldEnt = this.lookup(o.path, 0, false);
		if (oldEnt.err) return oldEnt.err;
		if (o.path === n.path) return 0;
		if (oldEnt.node.kind === 'dir' && n.path.startsWith(o.path + '/')) return E.EINVAL;
		if (!this.isWritablePath(o.path) || !this.isWritablePath(n.path)) return E.EROFS;
		const parentErr = this.ensureParent(n.path);
		if (parentErr) return parentErr;
		const newEnt = this.lookup(n.path, 0, false);
		if (!newEnt.err) {
			if ((flags & RENAME_NOREPLACE) !== 0) return E.EEXIST;
			if (oldEnt.node.kind === 'dir' && newEnt.node.kind !== 'dir') return E.ENOTDIR;
			if (oldEnt.node.kind !== 'dir' && newEnt.node.kind === 'dir') return E.EISDIR;
			if (newEnt.node.kind === 'dir' && this.dirNotEmpty(n.path)) return E.ENOTEMPTY;
			this.removeNode(n.path);
		} else if (newEnt.err !== E.ENOENT) {
			return newEnt.err;
		}
		const node = oldEnt.node;
		this.nodes.delete(o.path);
		node.path = n.path;
		this.nodes.set(n.path, node);
		const data = this.tmpfiles.get(o.path);
		this.tmpfiles.delete(o.path);
		if (data) this.tmpfiles.set(n.path, data);
		if (node.kind === 'dir') {
			const prefix = o.path + '/';
			for (const [p, child] of [...this.nodes]) {
				if (!p.startsWith(prefix)) continue;
				this.nodes.delete(p);
				child.path = n.path + p.slice(o.path.length);
				this.nodes.set(child.path, child);
				const childData = this.tmpfiles.get(p);
				if (childData) {
					this.tmpfiles.delete(p);
					this.tmpfiles.set(child.path, childData);
				}
			}
			if (this.tmpdirs.has(o.path)) {
				this.tmpdirs.delete(o.path);
				this.tmpdirs.add(n.path);
			}
		}
		this.invalidateDirents();
		return 0;
	}

	symlink(mem, targetPtr, targetLen, dirfd, pathPtr, pathLen) {
		const target = this.readCString(mem, targetPtr);
		const linkRaw = this.readCString(mem, pathPtr);
		if (target === null || linkRaw === null) return E.EFAULT;
		if (target === '') return E.ENOENT;
		const resolved = this.resolvePath(linkRaw, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		if (!this.lookup(full, 0, false).err) return E.EEXIST;
		if (!this.isWritablePath(full)) return E.EROFS;
		const parentErr = this.ensureParent(full);
		if (parentErr) return parentErr;
		this.nodes.set(full, {
			path: full, kind: 'symlink', target, mode: 0o777,
			ino: this.nextIno++, mtimeMs: Date.now(), data: null,
		});
		this.invalidateDirents();
		return 0;
	}

	chmod(mem, dirfd, pathPtr, pathLen, mode) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const full = resolved.path;
		if (!this.isWritablePath(full)) return E.EROFS;
		const r = this.lookup(full);
		if (r.err) return r.err;
		r.node.mode = Number(mode) & 0o7777;
		return 0;
	}

	fchmod(fd, mode) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (!this.isWritablePath(e.path)) return E.EROFS;
		const node = this.nodes.get(e.path) || e.node;
		if (!node) return E.EBADF;
		node.mode = Number(mode) & 0o7777;
		e.node = node;
		return 0;
	}

	chdir(mem, dirfd, pathPtr, pathLen) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const r = this.lookup(resolved.path);
		if (r.err) return r.err;
		if (r.node.kind !== 'dir') return E.ENOTDIR;
		this.cwd = resolved.path;
		return 0;
	}

	fchdir(fd) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'dir') return E.ENOTDIR;
		this.cwd = e.path;
		return 0;
	}

	umask(mask) {
		const old = this.umaskValue;
		this.umaskValue = Number(mask) & 0o777;
		return old;
	}

	/* utimensat(2)/futimens(3): the VFS tracks one mtime per node, so the
	 * timestamp update is real.  Synthetic procfs nodes are not writable
	 * (EROFS), matching a read-only proc mount.  `times` is
	 * { sec, nsec } for mtime, or null for "now". */
	touchNode(node, times) {
		if (!node) return E.EBADF;
		const ms = times
			? Number(times.sec) * 1000 + Math.floor(Number(times.nsec) / 1e6)
			: Date.now();
		node.mtimeMs = ms;
		return 0;
	}

	utimensat(mem, dirfd, pathPtr, pathLen, times, flags) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, dirfd);
		if (resolved.err) return resolved.err;
		const r = this.lookup(resolved.path);
		if (r.err) return r.err;
		if (r.node.proc) return E.EROFS;
		return this.touchNode(this.nodes.get(resolved.path) || r.node, times);
	}

	futimens(fd, times) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		if (e.kind !== 'file') return E.EINVAL;
		if (e.node && e.node.proc) return E.EROFS;
		return this.touchNode(this.nodes.get(e.path) || e.node, times);
	}

	statfsInfo() {
		let bytes = 0;
		for (const node of this.nodes.values()) {
			bytes += node.kind === 'dir' ? 4096 : fileSize(node);
		}
		const blocks = Math.max(1024, Math.ceil(bytes / 4096) + 1024);
		const free = Math.max(512, Math.floor(blocks / 2));
		return { blocks, free, files: this.nodes.size, ffree: 1024 };
	}

	statfs(mem, pathPtr, pathLen, stPtr) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		const resolved = this.resolvePath(p, AT_FDCWD);
		if (resolved.err) return resolved.err;
		const r = this.lookup(resolved.path);
		if (r.err) return r.err;
		writeStatfs(new Uint8Array(mem.buffer), stPtr >>> 0, this.statfsInfo());
		return 0;
	}

	fstatfs(mem, fd, stPtr) {
		const e = this.fds.get(fd);
		if (!e) return E.EBADF;
		writeStatfs(new Uint8Array(mem.buffer), stPtr >>> 0, this.statfsInfo());
		return 0;
	}

	statx(mem, dirfd, pathPtr, pathLen, flags, mask, stPtr) {
		const p = this.readCString(mem, pathPtr);
		if (p === null) return E.EFAULT;
		let node;
		if (p === '' && (flags & AT_EMPTY_PATH) !== 0) {
			const e = this.fds.get(dirfd);
			if (!e) return E.EBADF;
			node = e.kind === 'dir'
				? (this.nodes.get(e.path) || { kind: 'dir', mode: 0o755, ino: 1, mtimeMs: Date.now() })
				: (e.kind === 'pty' || e.kind === 'chr')
					? (e.node || this.nodes.get(e.path))
					: { ...e.node, data: this.tmpfiles.get(e.path) || e.data };
		} else {
			const resolved = this.resolvePath(p, dirfd);
			if (resolved.err) return resolved.err;
			const follow = (flags & AT_SYMLINK_NOFOLLOW) === 0;
			const r = this.lookup(resolved.path, 0, follow);
			if (r.err) return r.err;
			node = r.node;
			if (this.tmpfiles.has(resolved.path)) {
				node = { ...node, data: this.tmpfiles.get(resolved.path) };
			}
		}
		writeStatx(new Uint8Array(mem.buffer), stPtr >>> 0, node);
		return 0;
	}
}
