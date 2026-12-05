#!/usr/bin/env node
/*
 * check-vfs-fd-node.mjs — host descriptor-space acceptance for the x64 page.
 *
 * The c6os kernel indexes its per-process fd row with the *host* fd number and
 * rejects anything >= WASM_FD_MAX (abi/wasm-linux/wasm_abi.h: 256), so a VFS
 * that hands out monotonically increasing numbers eventually gives every open
 * a descriptor the kernel cannot represent: read()/close() answer -EBADF and a
 * long-running BusyBox app (top refreshes /proc on every screen) reports
 * "top: no process info in /proc".  This check pins the recycled pool:
 *
 *   U*  pure-Node unit tests against ImageFs (no guest, no browser)
 *   E*  end-to-end runs of the real Alpine BusyBox guest through the real
 *       adapter: an fd-churn shell loop (fails on the old monotonic allocator
 *       with "dup2(256,0): Bad file descriptor"), dup/dup2 offset sharing,
 *       /proc readability, and `sort`/`grep` over /bin/busybox.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-vfs-fd-node.mjs [--guest FILE] [--unit-only]
 *
 * --guest defaults to $C6OS_FD_GUEST, then to this checkout's
 * build/busybox-sh-uya.wasm; the E2E half is skipped (with a loud note) when
 * that file does not exist, so the unit tests always run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const WEB = path.join(BASE, 'web');
const IMAGE = path.join(BASE, 'image');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');

const { ImageFs } = await import(pathToFileURL(path.join(WEB, 'vfs.mjs')).href);

/* ---- small assertion harness ------------------------------------------- */
const failures = [];
const notes = [];
function check(name, ok, detail) {
	if (ok) {
		console.log('ok   ' + name);
		return true;
	}
	failures.push(name + (detail ? ' (' + detail + ')' : ''));
	console.log('FAIL ' + name + (detail ? ' (' + detail + ')' : ''));
	return false;
}
function eq(name, got, want) {
	return check(name, got === want, 'got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want));
}
const EBADF = -9;
const EMFILE = -24;

/* ---- ImageFs fixture --------------------------------------------------- */
const PASSWD = 'root:x:0:0:root:/root:/bin/sh\n';
/* The manifest/blob shape build-image.mjs emits, trimmed to what the fd tests
 * need: one read-only image file, one extra-table file, and a writable /tmp. */
const manifest = {
	format: 'c6os-x64-alpine-image/1',
	writable: ['/tmp'],
	entries: [
		{ path: '/', kind: 'dir', mode: 0o755 },
		{ path: '/etc', kind: 'dir', mode: 0o755 },
		{ path: '/etc/passwd', kind: 'file', mode: 0o644, offset: 0, bytes: PASSWD.length },
		{ path: '/etc/profile', kind: 'file', mode: 0o644, offset: 0, bytes: 0 },
		{ path: '/tmp', kind: 'dir', mode: 0o1777 },
	],
};
const blob = new TextEncoder().encode(PASSWD);

const AT_FDCWD = -100;
const O_RDONLY = 0;
const O_WRONLY = 1;
const O_CREAT = 0x40;

/** A GuestFs-shaped probe: path strings + buffers live in a fake guest memory. */
class Probe {
	constructor() {
		this.fs = new ImageFs(manifest, blob);
		this.mem = new Uint8Array(1 << 16);
		this.next = 0x100;
		this.text = new TextEncoder();
		this.decoder = new TextDecoder();
	}
	cstr(s) {
		const bytes = this.text.encode(String(s) + '\0');
		if (this.next + bytes.length + 8 > 0x4000) this.next = 0x100;  /* wrap the scratch area */
		const at = this.next;
		this.next += bytes.length + 8;
		this.mem.set(bytes, at);
		return at;
	}
	open(p, flags = O_RDONLY, mode = 0o644) {
		return this.fs.open(this.mem, AT_FDCWD, this.cstr(p), String(p).length, flags, mode);
	}
	readAll(fd, len = 4096) {
		const at = 0x8000;
		const n = this.fs.read(this.mem, fd, at, len);
		if (n < 0) return n;
		return this.decoder.decode(this.mem.subarray(at, at + n));
	}
	close(fd) {
		return this.fs.close(fd);
	}
	counts() {
		return this.fs.fdCounts();
	}
}

/* ======================================================================= */
/* U1: 1000 open/read/close cycles keep one recycled number                */
/* ======================================================================= */
{
	const p = new Probe();
	let maxFd = -1;
	let distinct = new Set();
	let bad = null;
	for (let i = 0; i < 1000; i += 1) {
		const fd = p.open('/etc/passwd');
		if (fd < 0) { bad = 'open #' + i + ' -> ' + fd; break; }
		if (p.readAll(fd) !== PASSWD) { bad = 'read #' + i + ' mismatch'; break; }
		if (p.close(fd) !== 0) { bad = 'close #' + i + ' failed'; break; }
		maxFd = Math.max(maxFd, fd);
		distinct.add(fd);
	}
	check('U1 1000 open/read/close cycles all succeed', bad === null, bad);
	eq('U1 every cycle reuses the same lowest fd (3)', maxFd, 3);
	eq('U1 only one distinct fd was ever handed out', distinct.size, 1);
	const c = p.counts();
	eq('U1 high-water mark never advanced past 4', c.highWater, 4);
	eq('U1 no descriptor is left open', c.open, 0);
	eq('U1 exactly one number sits in the free list', c.free, 1);
	eq('U1 free list contains the released number', p.fs.freeFds.join(','), '3');
}

/* ======================================================================= */
/* U2: close(2) twice -> -EBADF, and no double free                        */
/* ======================================================================= */
{
	const p = new Probe();
	const fd = p.open('/etc/passwd');
	eq('U2 first close returns 0', p.close(fd), 0);
	eq('U2 second close returns -EBADF', p.close(fd), EBADF);
	eq('U2 double close did not duplicate the free-list entry', p.fs.freeFds.join(','), '3');
	const a = p.open('/etc/passwd');
	const b = p.open('/etc/passwd');
	eq('U2 the released number is handed out once', a, 3);
	check('U2 the next open gets a different number', b !== a, 'both ' + a);
	check('U2 both fds are readable', p.readAll(a) === PASSWD && p.readAll(b) === PASSWD);
	p.close(a);
	p.close(b);
}

/* ======================================================================= */
/* U3: a live fd slot is never handed out twice                            */
/* ======================================================================= */
{
	const p = new Probe();
	const open = [];
	for (let i = 0; i < 200; i += 1) open.push(p.open('/etc/passwd'));
	const unique = new Set(open);
	eq('U3 200 concurrent opens all distinct', unique.size, 200);
	check('U3 no open fd reaches the kernel limit', open.every((fd) => fd >= 3 && fd < 256),
		'max=' + Math.max(...open));
	const c = p.counts();
	eq('U3 accounting: 200 open, nothing free', c.open + '/' + c.free, '200/0');
	eq('U3 high-water mark follows the count', c.highWater, 203);
	/* Release the odd-numbered slots; the pool must reuse them lowest-first. */
	const released = open.filter((fd) => fd % 2 === 1).sort((x, y) => x - y);
	for (const fd of released) p.close(fd);
	const again = released.map(() => p.open('/etc/passwd'));
	eq('U3 reopened numbers are the released ones, ascending',
		again.join(','), released.join(','));
	const overlap = again.filter((fd) => open.includes(fd) && fd % 2 === 0);
	eq('U3 no reopened number collides with a still-open one', overlap.length, 0);
	for (const fd of open) p.fs.close(fd);
	for (const fd of again) p.fs.close(fd);
	eq('U3 the pool is fully recycled afterwards', p.counts().open, 0);
}

/* ======================================================================= */
/* U4: the pool stops at the kernel's fd limit with -EMFILE                */
/* ======================================================================= */
{
	const p = new Probe();
	const open = [];
	let emfile = 0;
	for (let i = 0; i < 400; i += 1) {
		const fd = p.open('/etc/passwd');
		if (fd < 0) { emfile = fd; break; }
		open.push(fd);
	}
	eq('U4 the pool holds 253 descriptors (3..255)', open.length, 253);
	eq('U4 the highest number handed out is 255', Math.max(...open), 255);
	check('U4 no descriptor is >= WASM_FD_MAX (256)', open.every((fd) => fd < 256));
	eq('U4 an over-full pool answers -EMFILE', emfile, EMFILE);
	eq('U4 fdCounts().limit reports the kernel limit', p.counts().limit, 256);
	eq('U4 a reservation on a full pool also answers -EMFILE', p.fs.reserveFd(), EMFILE);
	/* Freeing one number must make exactly that number available again. */
	eq('U4 closing a full-pool fd works', p.close(255), 0);
	eq('U4 the freed number is reused first', p.open('/etc/passwd'), 255);
	for (const fd of open) p.fs.close(fd);
	eq('U4 the pool drains completely', p.counts().open, 0);
	eq('U4 every one of the 253 numbers is free again', p.counts().free, 253);
}

/* ======================================================================= */
/* U5: reserved (socket) numbers share the pool and are released           */
/* ======================================================================= */
{
	const p = new Probe();
	const sock = p.fs.reserveFd();
	eq('U5 a reservation takes the lowest free number', sock, 3);
	const file = p.open('/etc/passwd');
	check('U5 an open file cannot take the reserved number', file !== sock, 'file=' + file);
	eq('U5 accounting separates open files and reservations',
		p.counts().open + '/' + p.counts().reserved, '1/1');
	eq('U5 close(2) on a reserved number is -EBADF (not a file fd)', p.close(sock), EBADF);
	eq('U5 the rejected close kept the reservation', p.counts().reserved, 1);
	eq('U5 releaseFd returns the reservation', p.fs.releaseFd(sock), true);
	eq('U5 releasing twice returns false', p.fs.releaseFd(sock), false);
	eq('U5 the released socket number is reused', p.open('/etc/passwd'), sock);
	/* Stale release of a live file fd must not corrupt the pool. */
	eq('U5 releaseFd on a live file fd returns false', p.fs.releaseFd(sock), false);
	check('U5 the live file fd still reads after the bogus release', p.readAll(sock) === PASSWD);
	p.close(sock);
	p.close(file);
	eq('U5 free list has no duplicates', new Set(p.fs.freeFds).size, p.fs.freeFds.length);
}

/* ======================================================================= */
/* U6: std fds belong to the kernel, not to this pool                      */
/* ======================================================================= */
{
	const p = new Probe();
	const before = p.fs.freeFds.join(',');
	let bad = null;
	for (const fd of [0, 1, 2]) {
		const ret = p.close(fd);
		if (ret !== EBADF) bad = 'close(' + fd + ') -> ' + ret;
	}
	check('U6 close(0/1/2) answers -EBADF', bad === null, bad);
	eq('U6 std fds never enter the free list', p.fs.freeFds.join(','), before);
	eq('U6 the pool still starts at 3', p.open('/etc/passwd'), 3);
}

/* ======================================================================= */
/* U7: mixed churn never escapes the limit or double-frees                 */
/* ======================================================================= */
{
	const p = new Probe();
	/* A creat()/write/close cycle plus socket-style reservations, 2000 rounds. */
	let bad = null;
	for (let round = 0; round < 2000 && bad === null; round += 1) {
		const fd = p.open('/tmp/fdtest', O_WRONLY | O_CREAT, 0o644);
		if (!(fd >= 3 && fd < 256)) { bad = 'creat fd=' + fd + ' at round ' + round; break; }
		if (p.close(fd) !== 0) { bad = 'close failed at round ' + round; break; }
		const sock = p.fs.reserveFd();
		if (!(sock >= 3 && sock < 256)) { bad = 'socket fd=' + sock + ' at round ' + round; break; }
		const d = p.open('/etc/passwd');
		if (!(d >= 3 && d < 256)) { bad = 'open fd=' + d + ' at round ' + round; break; }
		p.close(d);
		if (!p.fs.releaseFd(sock)) { bad = 'release failed at round ' + round; break; }
		if (round % 97 === 0) {
			const c = p.counts();
			const dup = new Set(p.fs.freeFds).size !== p.fs.freeFds.length;
			const live = p.fs.freeFds.some((x) => p.fs.fds.has(x) || p.fs.reservedFds.has(x));
			if (dup || live) { bad = 'pool corruption at round ' + round; break; }
			if (c.open !== 0 || c.reserved !== 0) { bad = 'leaked entries at round ' + round; break; }
		}
	}
	check('U7 2000 creat/open/reserve/release rounds stay inside the limit', bad === null, bad);
	const c = p.counts();
	check('U7 no descriptors leaked', c.open === 0 && c.reserved === 0, JSON.stringify(c));
	check('U7 high-water mark stayed at the two-number working set', c.highWater <= 5,
		JSON.stringify(c));
}

/* ======================================================================= */
/* End-to-end: the real guest through the real adapter                     */
/* ======================================================================= */
function arg(name) {
	const i = process.argv.indexOf('--' + name);
	if (i < 0) return null;
	const v = process.argv[i + 1];
	return v === undefined || v.startsWith('--') ? true : v;
}
const UNIT_ONLY = arg('unit-only') === true;
const guestArg = arg('guest');
const GUEST = typeof guestArg === 'string'
	? path.resolve(guestArg)
	: (process.env.C6OS_FD_GUEST || path.join(BASE, 'build', 'busybox-sh-uya.wasm'));

/** A batch tty: it keeps everything the guest writes and never feeds input. */
class BatchTty {
	constructor() {
		this.chunks = [];
	}
	write(bytes) {
		this.chunks.push(Buffer.from(bytes));
		return bytes.length;
	}
	writeGuest(bytes) {
		return this.write(bytes);
	}
	read() {
		return new Uint8Array(0);
	}
	readInto() {
		return 0;
	}
	poll() {
		return 0;
	}
	pollWait() {
		return 0;
	}
	windowSize() {
		return { cols: 100, rows: 40 };
	}
	setTermios() {}
	output() {
		return Buffer.concat(this.chunks).toString('utf8')
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
	}
}

async function runGuest(argv) {
	const { createRuntime } = await import(pathToFileURL(path.join(WEB, 'adapter.mjs')).href);
	const manifestJson = JSON.parse(fs.readFileSync(path.join(IMAGE, 'manifest.json'), 'utf8'));
	const imageBlob = fs.readFileSync(path.join(IMAGE, manifestJson.blob || 'image.bin'));
	const tty = new BatchTty();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifestJson, imageBlob),
		argv,
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	return { rc, trap, out: tty.output(), fs: rt.fs };
}

if (UNIT_ONLY) {
	notes.push('E2E skipped (--unit-only)');
} else if (!fs.existsSync(GUEST)) {
	notes.push('E2E skipped: guest not found at ' + GUEST +
		' (build it or pass --guest / set C6OS_FD_GUEST)');
} else if (!fs.existsSync(C6OS) || !fs.existsSync(path.join(IMAGE, 'manifest.json'))) {
	notes.push('E2E skipped: staged runtime/image missing under ' + BASE);
} else {
	console.log('guest=' + GUEST);

	/* E1: 300 redirect open/close cycles inside one guest process.  The old
	 * monotonic allocator runs out at ~253 opens and every later redirect dies
	 * with "dup2(256,0): Bad file descriptor". */
	{
		const words = Array.from({ length: 300 }, (_, i) => 'w' + i).join(' ');
		const script = [
			'for i in ' + words + '; do',
			'  if read x </etc/hostname; then :; else echo "READFAIL $i"; fi',
			'done',
			'echo "FDLOOP done x=$x"',
			'',
		].join('\n');
		const r = await runGuest(['busybox', 'sh', '-c', script]);
		eq('E1 fd-churn shell exits 0', r.rc, 0);
		check('E1 the guest finished all 300 redirects', r.out.includes('FDLOOP done x=localhost'),
			JSON.stringify(r.out.slice(-300)));
		check('E1 no redirect failed', !/READFAIL/.test(r.out), JSON.stringify(r.out.slice(-300)));
		check('E1 no "Bad file descriptor" from the kernel',
			!/Bad file descriptor/.test(r.out), JSON.stringify(r.out.slice(-300)));
		if (r.fs && typeof r.fs.fdCounts === 'function') {
			const c = r.fs.fdCounts();
			check('E1 the host pool stayed small over ~600 guest opens',
				c.highWater <= 16, JSON.stringify(c));
			check('E1 the guest leaked no host descriptor',
				c.open === 0 && c.reserved === 0, JSON.stringify(c));
		}
	}

	/* E2: dup(2)/dup2(2)/fcntl(F_DUPFD) are kernel-side descriptor copies that
	 * share one host object, so the offset must be shared (second read -> EOF)
	 * and the pool must not grow.  `exec 3<file` makes ash save its own fd
	 * through F_DUPFD, `exec 4<&3` is dup2.  /proc, sort and grep follow. */
	{
		const script = [
			'exec 3</etc/hostname',
			'read x <&3',
			'exec 4<&3',
			'if read y <&4; then echo "DUP2 shared y=$y"; else echo "DUP2 shared eof"; fi',
			'echo "DUP x=$x"',
			'sort /bin/busybox > /tmp/fd-sort.out',
			'echo SORT_RC=$?',
			'grep -v zzzz /bin/busybox > /tmp/fd-grep.out',
			'echo GREP_RC=$?',
			'ls /proc',
			'',
		].join('\n');
		const r = await runGuest(['busybox', 'sh', '-c', script]);
		eq('E2 dup/dup2/sort/grep shell exits 0', r.rc, 0);
		check('E2 F_DUPFD + dup2 delivered the file content', r.out.includes('DUP x=localhost'),
			JSON.stringify(r.out.slice(-400)));
		check('E2 dup2 shares the file offset (second read is EOF)',
			r.out.includes('DUP2 shared eof') && !r.out.includes('DUP2 shared y='),
			JSON.stringify(r.out.slice(-400)));
		/* A guest built before the x64 mmap-window fix aborts sort/grep with
		 * "out of memory" -- its own allocator, not the fd space (verified
		 * identical on a vfs.mjs without the fd pool).  Keep the strict rc
		 * checks for a fixed guest and say so loudly otherwise. */
		if (/out of memory/.test(r.out)) {
			notes.push('E2 sort/grep: guest said "out of memory" (pre-existing guest x64 ' +
				'mmap/window bug, unrelated to fds; rebuild the guest to run these)');
			check('E2 the OOM path still reports no descriptor error',
				!/Bad file descriptor/.test(r.out), JSON.stringify(r.out.slice(-400)));
		} else {
			check('E2 sort /bin/busybox exits 0', r.out.includes('SORT_RC=0'),
				JSON.stringify(r.out.slice(-400)));
			check('E2 grep -v zzzz /bin/busybox exits 0', r.out.includes('GREP_RC=0'),
				JSON.stringify(r.out.slice(-400)));
		}
		check('E2 /proc still lists pid 1', /\b1\b/.test(r.out), JSON.stringify(r.out.slice(-400)));
		check('E2 no descriptor error in the transcript',
			!/Bad file descriptor|no process info in \/proc/.test(r.out),
			JSON.stringify(r.out.slice(-400)));
	}

	/* E3: sockets take their guest fd from the same pool (reserveFd) and the
	 * adapter must give the number back on close -- without a net relay every
	 * `ifconfig` runs over an adapter-owned AF_INET/SOCK_DGRAM control socket,
	 * so 40 of them must leave the pool where they found it. */
	{
		const words = Array.from({ length: 40 }, (_, i) => 's' + i).join(' ');
		const script = 'for i in ' + words + '; do\n  ifconfig lo\ndone\necho IFC_DONE\n';
		const r = await runGuest(['busybox', 'sh', '-c', script]);
		eq('E3 40 ifconfig runs exit 0', r.rc, 0);
		check('E3 all 40 ifconfigs completed', r.out.includes('IFC_DONE'),
			JSON.stringify(r.out.slice(-300)));
		check('E3 no fd exhaustion in the transcript',
			!/Too many open files|Bad file descriptor/.test(r.out),
			JSON.stringify(r.out.slice(-300)));
		if (r.fs && typeof r.fs.fdCounts === 'function') {
			const c = r.fs.fdCounts();
			check('E3 the pool handed out at most a few socket numbers',
				c.highWater <= 8, JSON.stringify(c));
			check('E3 no socket reservation leaked',
				c.reserved === 0 && c.open === 0, JSON.stringify(c));
		}
	}
}

/* ---- summary ----------------------------------------------------------- */
for (const n of notes) console.log('note: ' + n);
if (failures.length) {
	console.error('FAIL: ' + failures.join('; '));
	process.exitCode = 1;
} else {
	console.log('PASS: recycled host fd pool (limit 256, lowest-free reuse)');
}