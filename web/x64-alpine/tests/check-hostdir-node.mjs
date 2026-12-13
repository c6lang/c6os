#!/usr/bin/env node
/*
 * check-hostdir-node.mjs — Node acceptance for the host-directory mount.
 *
 * The page can ask the user for one local directory (File System Access API,
 * `showDirectoryPicker`) and mount it at `/host` inside the wasm guest with
 * real reads/writes/mkdir/unlink/rename/stat.  This test proves the whole
 * mechanism without a browser, at the same module boundaries the page uses:
 *
 *   guest shell (main thread)                     "page" (worker thread)
 *   ─────────────────────────                     ──────────────────────
 *   hostdir-mount.mjs MountedFs                   hostdir-executor.mjs
 *   hostdir-fs.mjs HostFsBridge   ── SAB ──►      HostDirBackend
 *        Atomics.wait              ◄── SAB ──     over a mock handle
 *
 * The mock (tests/hostdir-mock-handle.mjs) is a `FileSystemDirectoryHandle`
 * shaped object backed by a real directory under /tmp, and its
 * `createWritable()` has the browser's *swap file* semantics: writes stay
 * invisible to `getFile()` until `close()`.  That is the behaviour the
 * executor's base-file + overlay logic exists for, so the test would catch a
 * regression to "just write through".
 *
 * Three layers are asserted:
 *   1. guest-visible: an interactive busybox ash over a scripted tty with the
 *      applets this 47-applet build actually has (ls cat printf mkdir rm sed
 *      wc head tail stat df find touch exec tar).
 *   2. VFS-level syscall semantics, called in-process exactly as the adapter
 *      calls them: position writes, O_EXCL/O_TRUNC/O_APPEND, two readers on
 *      one file, a reader seeing an uncommitted write, stat size/mtime/mode,
 *      getdents64 d_type, unlink + AT_REMOVEDIR, and the honest errnos
 *      (symlink/chmod/utimensat → EOPNOTSUPP, cross-mount rename → EXDEV).
 *   3. host-side: every byte the guest wrote really landed in the /tmp
 *      directory and nothing was created outside it.
 *
 * A second case runs rename with a mock that has no `FileSystemHandle.move()`
 * (older browsers), proving the streaming copy+delete fallback.
 *
 * The third case is the *mount point*: mounted at /mnt/usb (not /host), visible
 * to the guest there and nowhere else, a line in /proc/mounts, df on the
 * mount's own statfs, remounted to /data without re-picking anything, and
 * every invalid point refused with its own stable reason code.
 *
 * The fourth case is the performance contract, measured, not estimated:
 *   (a) single small-file open+read(4 KiB)+close            budget <= 2 ms
 *   (b) 10 000 sequential 4 KiB reads, one open file        budget >= 50 MB/s
 *   (c) `ls -lR` of a 2000-file tree in the guest           budget <= 100 ms of
 *       bridge time (the mount's share), with the call count proving it is
 *       not one round trip per entry
 *   (d) 64 MiB write + read back, byte-exact sha256, MB/s
 *   (e) bridge traffic while mounted but unused              budget == 0
 *   (f) lstat/open/getdents64 p50/p95 mounted vs the in-memory image (n=200)
 *
 * Usage:
 *   node web/x64-alpine/tests/check-hostdir-node.mjs
 * Env:
 *   GUEST          guest wasm (default web/x64-alpine/build/busybox-sh-uya.wasm)
 *   CASE_TIMEOUT_MS per-case hard timeout (default 120000)
 *
 * Success ends with exactly:
 * PASS: node host-directory mount (File System Access bridge)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (text) => String(text || '').replace(ANSI, '');
const BIG_BYTES = 1024 * 1024;
const LINE_COUNT = 20000;
const SEED_SEC = 1700000123;
const SEED_BODY = 'seed-content\n';
const LONG_LINE_NO = 19999;

/* x86-64 struct stat field offsets (little endian). */
const ST = { mode: 24, size: 48, mtime: 88 };

/* -------------------------------------------------------------------------
 * Child mode: one guest run with a real bridge and a worker-thread executor.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3] || 'basic';
	const { createRuntime } = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
	const { MountedFs } = await import(pathToFileURL(path.join(BASE, 'web', 'hostdir-mount.mjs')).href);
	const { HostFsBridge, createHostFsSab } = await import(pathToFileURL(path.join(BASE, 'web', 'hostdir-fs.mjs')).href);
	const { splitRel } = await import(pathToFileURL(path.join(BASE, 'web', 'hostdir-executor.mjs')).href);
	const { deterministicBytes } = await import(pathToFileURL(path.join(HERE, 'hostdir-mock-handle.mjs')).href);

	/* A real tty (stdin is a tty, so ash is interactive) driven from a script:
	 * everything the shell prints is captured and the command lines are handed
	 * over as terminal input.  Same shape as check-shell-netfs-node.mjs. */
	class ScriptedTty {
		constructor(input = '') {
			this.input = Buffer.from(input, 'utf8');
			this.pos = 0;
			this.chunks = [];
			this.times = [];
			this.markers = ['LS-START', 'LS-END', 'FIND-START', 'FIND-END'];
			this.onMarker = null;
			this.termios = null;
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
		write(bytes) {
			const buf = Buffer.from(bytes);
			this.chunks.push(buf);
			/* Wall-clock stamp of every guest write: the perf case measures a
			 * segment of the guest script between two markers. */
			this.times.push(performance.now());
			if (this.onMarker) {
				/* The echoed command line contains the split marker
				 * (`LS-ST''ART`), the real output does not, so only the marker
				 * the guest printed fires the hook. */
				for (const m of this.markers) if (buf.includes(m)) this.onMarker(m);
			}
			return bytes.length;
		}
		setTermios(buf) { this.termios = Buffer.from(buf); }
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
		text() { return this.output().toString('utf8'); }
	}

	/* Fixtures are created from Node (the "user's" existing files); the guest
	 * only ever sees them through the mount. */
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-hostdir-'));
	const big = deterministicBytes(BIG_BYTES);
	fs.writeFileSync(path.join(root, 'big.bin'), big);
	/* Numbered lines: a read at a deep offset must return the line that is
	 * actually there, which a duplicated/short read would not. */
	const lines = [];
	for (let i = 1; i <= LINE_COUNT; i += 1) lines.push('line-' + String(i).padStart(5, '0') + '-payload');
	const linesText = lines.join('\n') + '\n';
	fs.writeFileSync(path.join(root, 'lines.txt'), linesText);
	fs.writeFileSync(path.join(root, 'seed.txt'), SEED_BODY);
	fs.utimesSync(path.join(root, 'seed.txt'), SEED_SEC, SEED_SEC);
	/* The mount-point case needs a file it can point at from a non-/host path. */
	fs.writeFileSync(path.join(root, 'inside.txt'), 'INSIDE-FILE\n');
	const seedSize = Buffer.byteLength(SEED_BODY);
	const linesBytes = Buffer.byteLength(linesText);

	/* The perf case needs a directory tree with 2000 files (20 x 100) and one
	 * 64 MiB file: `ls -lR` then lstat()s 2000 entries, which is exactly the
	 * shape a per-entry bridge round trip cannot survive. */
	const PERF_DIRS = 20;
	const PERF_FILES = 100;
	const PERF_ENTRIES = PERF_DIRS * PERF_FILES;
	const SIXTY4 = 64 * 1024 * 1024;
	if (name === 'perf') {
		const perfRoot = path.join(root, 'perf');
		fs.mkdirSync(perfRoot);
		for (let d = 0; d < PERF_DIRS; d += 1) {
			const dir = path.join(perfRoot, 'd' + String(d).padStart(2, '0'));
			fs.mkdirSync(dir);
			for (let f = 0; f < PERF_FILES; f += 1) {
				fs.writeFileSync(path.join(dir, 'f' + String(f).padStart(3, '0') + '.dat'),
					'entry-' + d + '-' + f + '\n');
			}
		}
	}

	const scripts = {
		/* The command echo of `echo R-xx''yy=$?` never contains the assembled
		 * marker, so an assertion on "R-xxyy=0" can only match real output. */
		basic: [
			'cd /',
			"printf 'MARK''ER-A\\n' > /host/a.txt",
			'cat /host/a.txt',
			"printf 'ONE' > /host/ap.txt",
			"printf 'TWO' >> /host/ap.txt",
			'cat /host/ap.txt; echo',
			'mkdir /host/d',
			'echo R-mk\'\'dir=$?',
			"printf 'D\\n' > /host/d/b.txt",
			"sed -i 's/D/E/' /host/d/b.txt",
			'echo R-se\'\'di=$?',
			'cat /host/d/b.txt',
			'rm /host/d/b.txt',
			'echo R-r\'\'m=$?',
			'mkdir -p /host/x/y',
			'ls -d /host/x/y',
			'echo R-mk\'\'dirp=$?',
			'wc -c /host/big.bin',
			'wc -c /host/lines.txt',
			'wc -l /host/lines.txt',
			"sed -n '" + LONG_LINE_NO + "p' /host/lines.txt",
			'tail -n 1 /host/lines.txt',
			'stat -t /host/seed.txt',
			'echo R-st\'\'at=$?',
			'cat /proc/mounts',
			'echo R-mo\'\'unts=$?',
			'df /host',
			'echo R-d\'\'f=$?',
			'find /host -name big.bin',
			'echo R-fi\'\'nd=$?',
			'touch /host/t.txt',
			'echo R-to\'\'uch=$?',
			'cat /host/missing.txt',
			'echo R-ca\'\'tm=$?',
			'exec 3>/host/c1.txt',
			'echo A >&3',
			'cat /host/c1.txt; echo',
			'exec 3>&-',
			'echo R-op\'\'enfd=$?',
			'tar -cf /host/t.tar /host/a.txt',
			'echo R-ta\'\'r=$?',
			'tar -tf /host/t.tar',
			'ls -l /host/big.bin',
			'echo R-do\'\'ne=$?',
			'echo "T-DONE"',
			'exit',
			'',
		].join('\n'),
		/* No FileSystemHandle.move(): rename must still work through the
		 * executor's streaming copy + removeEntry fallback (busybox sed -i
		 * renames its temp file over the target). */
		/* Mounted at /mnt/usb (never /host): the point is the user's choice. */
		mountpoint: [
			'cd /',
			'ls /mnt/usb',
			'cat /mnt/usb/inside.txt',
			'cat /proc/mounts',
			'echo R-mo\'\'unts=$?',
			'df /mnt/usb',
			'echo R-df=$?',
			'ls /host; echo R-hos\'\'t=$?',
			'mkdir /mnt/usb/sub',
			'echo R-mk\'\'dir=$?',
			"printf 'W\n' > /mnt/usb/written.txt",
			'cat /mnt/usb/written.txt',
			'echo "T-DONE"',
			'exit',
			'',
		].join('\n'),
		/* `ls -lR` over a 2000-entry tree, with the timing markers around it so
		 * the harness can measure the guest's wall time for that segment. */
		perf: [
			'cd /',
			"echo LS-ST''ART",
			'ls -l /mnt/usb/perf/d00 > /dev/null',
			"echo LS-E''ND",
			"echo FIND-ST''ART",
			'find /mnt/usb/perf > /dev/null',
			"echo FIND-E''ND",
			'echo "T-DONE"',
			'exit',
			'',
		].join('\n'),
		nomove: [
			"printf 'NO''MOVE\\n' > /host/n1.txt",
			"sed -i 's/NO/NU/' /host/n1.txt",
			'echo R-se\'\'di=$?',
			'cat /host/n1.txt',
			'echo "T-DONE"',
			'exit',
			'',
		].join('\n'),
	};
	if (!scripts[name]) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}
	/* The mount point is a user choice, so the cases use different ones. */
	const POINTS = { basic: '/host', nomove: '/host', mountpoint: '/mnt/usb', perf: '/mnt/usb' };
	const POINT = POINTS[name] || '/host';
	/* Which point is mounted when the case reaches the unmount step (the
	 * mount-point case remounts to /data first). */
	let finalPoint = POINT;

	/* One SAB + one bridge: the guest thread blocks in Atomics.wait inside
	 * every File System Access call while the worker thread awaits the mock. */
	const { sab, payloadBytes } = createHostFsSab(256 * 1024);
	const mockWorker = new Worker(new URL('./hostdir-mock-worker.mjs', import.meta.url), {
		workerData: { dir: root, sab, payloadBytes, withMove: name !== 'nomove' },
	});
	const workerLogs = [];
	let statsSeq = 0;
	const statsWaiters = new Map();
	mockWorker.on('message', (message) => {
		if (!message) return;
		if (message.type === 'log') { workerLogs.push(String(message.line)); return; }
		if (message.type === 'stats') {
			const resolve = statsWaiters.get(message.id);
			if (resolve) { statsWaiters.delete(message.id); resolve(message.stats); }
		}
	});
	/* Live executor stats (perf (e): idle traffic must not move them). */
	const askStats = () => new Promise((resolve) => {
		const id = ++statsSeq;
		statsWaiters.set(id, resolve);
		mockWorker.postMessage({ type: 'stats', id });
	});
	await once(mockWorker, 'message');   // { type: 'ready' }

	const bridge = new HostFsBridge({
		sab,
		payloadBytes,
		post: (message) => mockWorker.postMessage(message),
		timeoutMs: 30000,
	});

	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const inner = new ImageFs(manifest, blob);
	const mountedFs = new MountedFs(inner);
	const mountCheck = mountedFs.validateMountPoint(POINT);
	if (!mountCheck.ok) throw new Error('case ' + name + ': ' + mountCheck.message);
	mountedFs.mount({ point: mountCheck.point, bridge, name: path.basename(root) });

	/* ---- raw syscall helpers on a scratch buffer -------------------------- */
	const encoder = new TextEncoder();
	const DEC = new TextDecoder();
	const mem = new Uint8Array(1 << 17);
	const putBytes = (bytes, at) => { mem.set(bytes, at); return bytes.length; };
	const putPath = (p, at = 0) => putBytes(encoder.encode(p + '\0'), at);
	const statAt = (at) => ({
		size: Number(new DataView(mem.buffer).getBigInt64(at + ST.size, true)),
		mode: new DataView(mem.buffer).getUint32(at + ST.mode, true),
		mtimeSec: Number(new DataView(mem.buffer).getBigInt64(at + ST.mtime, true)),
	});
	const FS = {
		open: (p, flags, mode = 0) => mountedFs.open(mem, -100, 0, putPath(p), flags, mode),
		write: (fd, off, text) => {
			const bytes = encoder.encode(text);
			putBytes(bytes, off);
			return mountedFs.write(mem, fd, off, bytes.length);
		},
		read: (fd, off, count) => { const n = mountedFs.read(mem, fd, off, count); return n < 0 ? { err: n } : { err: 0, text: DEC.decode(mem.subarray(off, off + n)) }; },
		close: (fd) => mountedFs.close(fd),
		lseek: (fd, off, whence) => mountedFs.lseek(fd, off, whence),
		stat: (p, at = 8192) => mountedFs.stat(mem, -100, (putPath(p), 0), at, 0),
		mkdir: (p, mode = 0o755) => mountedFs.mkdir(mem, -100, 0, putPath(p), mode),
		unlink: (p, flags = 0) => mountedFs.unlink(mem, -100, 0, putPath(p), flags),
		rename: (from, to, flags = 0) => {
			const a = 0;
			const fromLen = putPath(from, a);
			const b = 4096;
			const toLen = putBytes(encoder.encode(to + '\0'), b);
			return mountedFs.rename(mem, -100, a, fromLen, -100, b, toLen, flags);
		},
		symlink: (target, p) => {
			const t = putBytes(encoder.encode(target + '\0'), 0);
			const l = putBytes(encoder.encode(p + '\0'), 4096);
			return mountedFs.symlink(mem, 0, t, -100, 4096, l);
		},
		chmod: (p, mode) => mountedFs.chmod(mem, -100, 0, putPath(p), mode),
		utimensat: (p) => mountedFs.utimensat(mem, -100, 0, putPath(p), 8192, 0),
		fsyncDummy: () => 0,
		/* The four methods the facade used to be missing (see the
		 * "facade contract" checks below): called exactly the way
		 * web/adapter.mjs sysLink/sysMknod/sysChown/sysFsync call them. */
		link: (from, to, flags = 0) => {
			const fromLen = putPath(from, 0);
			const toLen = putBytes(encoder.encode(to + '\0'), 4096);
			return mountedFs.link(mem, -100, 0, fromLen, -100, 4096, toLen, flags);
		},
		mknod: (p, mode) => mountedFs.mknod(mem, -100, 0, putPath(p), mode, 0),
		chown: (p, uid, gid) => mountedFs.chown(mem, -100, 0, putPath(p), uid, gid, 0),
		fchown: (fd, uid, gid) => mountedFs.fchown(fd, uid, gid),
		fsync: (fd) => mountedFs.fsync(fd),
	};
	const listDir = (p) => {
		const fd = FS.open(p, 0x10000);
		if (fd < 0) return { err: fd, names: [] };
		const n = mountedFs.getdents64(mem, fd, 4096, 1 << 16);
		mountedFs.close(fd);
		if (n < 0) return { err: n, names: [] };
		const names = [];
		for (let off = 4096; off < 4096 + n;) {
			const dv = new DataView(mem.buffer, off);
			const reclen = dv.getUint16(16, true);
			const type = mem[off + 18];
			let end = off + 19;
			while (mem[end] !== 0) end += 1;
			names.push({ name: DEC.decode(mem.subarray(off + 19, end)), type });
			off += reclen;
		}
		return { err: 0, names };
	};
	const nameList = (r) => (r.names || []).map((e) => e.name);
	/* The guest's /proc/mounts, read through the same VFS the guest uses (the
	 * procfs provider asks the mount layer for its table). */
	const decodeProc = (node) => {
		if (!node) return '';
		const data = node.data;
		if (typeof data === 'string') return data;
		if (data && typeof data.length === 'number') return new TextDecoder().decode(data);
		return '';
	};
	const mountsTextOf = (fsx) => {
		const r = fsx.lookup('/proc/mounts');
		return r && r.node ? decodeProc(r.node) : '';
	};
	/* Wall time the guest spent between two output markers (perf (c)). */
	const guestSegmentMs = (ttyObj, startMarker, endMarker) => {
		let t0 = 0;
		for (let i = 0; i < ttyObj.chunks.length; i += 1) {
			const text = ttyObj.chunks[i].toString('utf8');
			if (!t0) {
				if (text.includes(startMarker)) t0 = ttyObj.times[i] || 1;
				continue;
			}
			if (text.includes(endMarker)) return +(((ttyObj.times[i] || t0) - t0)).toFixed(1);
		}
		return -1;
	};

	/* ---- 1. the mount is visible to the guest ---------------------------- */
	const vfs = {};
	vfs.rootBefore = listDir('/');
	vfs.hostBefore = listDir('/host');
	vfs.statHost = FS.stat('/host');
	const hostStatOk = vfs.statHost === 0;
	if (hostStatOk) Object.assign(vfs, { hostMode: statAt(8192).mode });

	/* ---- 2. the guest runs ------------------------------------------------ */
	const tty = new ScriptedTty(scripts[name]);
	/* Counter snapshots at the guest's own markers: that is how the perf case
	 * attributes bridge calls/time to one segment of the script. */
	const marks = {};
	tty.onMarker = (marker) => {
		marks[marker] = {
			t: performance.now(),
			calls: mountedFs.hostOps,
			micros: mountedFs.busyMicros,
			lists: mountedFs.lists,
			statHits: mountedFs.statHits,
			statMisses: mountedFs.statMisses,
		};
	};
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: mountedFs,
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.stack) || err);
	}
	const stats = rt.stats();
	/* The guest-run snapshot for the perf case: captured before any in-process
	 * measurement touches the mount, so `ls -lR` gets the credit/blame. */
	const guestPerf = mountedFs.perf();
	const guestExec = await askStats();

	/* ---- 3. syscall semantics, exercised in-process ----------------------- */
	/* Position writes: create, write at 0, seek to 10, write, close.  The file
	 * must be 'AAA' + 7 zero bytes + 'BBB' (13 bytes). */
	{
		const fd = FS.open('/host/pos.bin', 0x40 | 0x1 | 0x200, 0o644);   // O_CREAT|O_WRONLY|O_TRUNC
		vfs.posFd = fd;
		if (fd >= 0) {
			vfs.posW1 = FS.write(fd, 0, 'AAA');
			vfs.posSeek = FS.lseek(fd, 10, 0);                            // SEEK_SET
			vfs.posW2 = FS.write(fd, 10, 'BBB');
			vfs.posClose = FS.close(fd);
		}
	}
	/* O_EXCL on an existing file → EEXIST. */
	vfs.excl = FS.open('/host/a.txt', 0x40 | 0x80 | 0x1, 0o644);
	/* O_TRUNC empties an existing file. */
	{
		fs.writeFileSync(path.join(root, 'trunc.bin'), 'abcdefgh');
		const fd = FS.open('/host/trunc.bin', 0x1 | 0x200, 0);
		vfs.truncClose = fd >= 0 ? FS.close(fd) : fd;
	}
	/* O_APPEND ignores the offset: two writes at position 0 land at the end. */
	{
		const fd = FS.open('/host/app.bin', 0x40 | 0x1 | 0x400, 0o644);
		vfs.appendFd = fd;
		if (fd >= 0) {
			vfs.appendW1 = FS.write(fd, 0, 'X');
			FS.lseek(fd, 0, 0);
			vfs.appendW2 = FS.write(fd, 0, 'Y');
			vfs.appendClose = FS.close(fd);
		}
	}
	/* Two readers on one file see the same bytes from their own offsets. */
	{
		const w = FS.open('/host/rd.bin', 0x40 | 0x1 | 0x200, 0o644);
		if (w >= 0) { FS.write(w, 0, 'ABCDEF'); FS.close(w); }
		const a = FS.open('/host/rd.bin', 0);
		const b = FS.open('/host/rd.bin', 0);
		vfs.rdA = a >= 0 ? FS.read(a, 0, 3) : { err: a };
		vfs.rdB = b >= 0 ? FS.read(b, 0, 3) : { err: b };
		if (a >= 0) FS.close(a);
		if (b >= 0) FS.close(b);
	}
	/* A reader must see an uncommitted write (the overlay), not the base file. */
	{
		fs.writeFileSync(path.join(root, 'ov.bin'), 'hello');
		const w = FS.open('/host/ov.bin', 0x1, 0);
		vfs.ovFd = w;
		if (w >= 0) {
			vfs.ovWrite = FS.write(w, 0, 'HELLO');
			const r = FS.open('/host/ov.bin', 0);
			vfs.ovRead = r >= 0 ? FS.read(r, 0, 5) : { err: r };
			if (r >= 0) FS.close(r);
			vfs.ovClose = FS.close(w);
		}
	}
	/* stat: size, mtime and the documented default mode. */
	vfs.statSeed = FS.stat('/host/seed.txt');
	vfs.seedStat = vfs.statSeed === 0 ? statAt(8192) : null;
	/* getdents64 d_type: DT_REG=8, DT_DIR=4. */
	vfs.hostTypes = (listDir('/host').names || []).filter((e) => e.name === 'big.bin' || e.name === 'x');
	/* unlink + AT_REMOVEDIR. */
	vfs.unlinkRd = FS.unlink('/host/rd.bin');
	vfs.mkdirVd = FS.mkdir('/host/vd');
	vfs.rmdirVd = FS.unlink('/host/vd', 0x200);                          // AT_REMOVEDIR
	/* Honest errnos: no permission bits / timestamps / symlinks on host files. */
	vfs.symlink = FS.symlink('/etc/passwd', '/host/sl');
	vfs.chmod = FS.chmod('/host/a.txt', 0o700);
	vfs.utimensat = FS.utimensat('/host/seed.txt');
	/* The facade contract, method by method: every call the adapter makes
	 * through withFs() has to exist on MountedFs.  A method the image VFS has
	 * and the facade lacks is NOT an errno -- it is a TypeError raised inside
	 * the adapter, which reports an adapter-side throw as a guest SIGSEGV
	 * (adapter.mjs _noteHostFault).  `git add` died exactly that way: it
	 * hard-links each object into .git/objects (finalize_object_file), and
	 * `v.link` did not exist here, so the browser saw "Segmentation fault"
	 * while node (handed the bare ImageFs) was rc=0. */
	vfs.linkImage = FS.link('/etc/hostname', '/tmp/hl');          // image: real
	vfs.linkAgain = FS.link('/etc/hostname', '/tmp/hl');          // EEXIST
	vfs.linkHost = FS.link('/host/a.txt', '/host/hl');            // host: EOPNOTSUPP
	vfs.linkXdev = FS.link('/host/a.txt', '/tmp/xl');             // across: EXDEV
	vfs.linkXdev2 = FS.link('/etc/hostname', '/host/xl');         // across: EXDEV
	vfs.mknodHost = FS.mknod('/host/fifo', 0o010644);             // EOPNOTSUPP
	vfs.chownHost = FS.chown('/host/a.txt', 0, 0);                // EOPNOTSUPP
	vfs.chownImage = FS.chown('/tmp/hl', 0, 0);                   // delegated
	vfs.fsyncHost = (() => {
		const fd = FS.open('/host/a.txt', 0);
		if (fd < 0) return fd;
		vfs.fchownHost = FS.fchown(fd, 0, 0);
		vfs.fsyncHostFd = FS.fsync(fd);
		FS.close(fd);
		return vfs.fsyncHostFd;
	})();
	vfs.fsyncImage = (() => {
		const fd = FS.open('/etc/hostname', 0);
		if (fd < 0) return fd;
		vfs.fsyncImageFd = FS.fsync(fd);
		FS.close(fd);
		return vfs.fsyncImageFd;
	})();
	/* Cross-mount rename is EXDEV in both directions. */
	vfs.xdevImageToHost = FS.rename('/bin/sh', '/host/sh');
	vfs.xdevHostToImage = FS.rename('/host/a.txt', '/bin/zz');
	/* A guest path that tries to leave the granted directory: the VFS
	 * normalises /host/../escape.txt to /escape.txt (image, read-only), and the
	 * executor's own splitRel() rejects '..' as defence in depth. */
	vfs.escapeOpen = FS.open('/host/../escape.txt', 0x40 | 0x1 | 0x200, 0o644);
	vfs.escapeDeep = FS.open('/host/a/../../escape.txt', 0x40 | 0x1, 0o644);
	vfs.splitRel = {};
	for (const p of ['../x', '/..', 'a/../../b', 'a/b', '']) {
		try { splitRel(p); vfs.splitRel[p] = 'ok'; } catch (err) { vfs.splitRel[p] = 'rejected'; }
	}

	/* ---- 3b. the mount point is the user's choice ----------------------- */
	/* Refusals first: every invalid point has a stable code *and* a message
	 * that says what to do instead.  The Worker runs this same function, so
	 * these are the exact rejections the HUD shows. */
	const pointCase = {};
	if (name === 'mountpoint') {
		pointCase.mountedAt = POINT;
		pointCase.procMountsWhileMounted = mountsTextOf(mountedFs);
		pointCase.mountLines = mountedFs.procMounts();
		pointCase.rootNames = nameList(listDir('/'));
		pointCase.usbNames = nameList(listDir('/mnt/usb'));
		pointCase.insideRead = (() => {
			const fd = FS.open('/mnt/usb/inside.txt', 0);
			if (fd < 0) return { err: fd };
			const r = FS.read(fd, 8192, 64);
			FS.close(fd);
			return r;
		})();
		pointCase.hostPathErr = (() => {
			const fd = FS.open('/host/inside.txt', 0);
			if (fd < 0) return fd;
			FS.close(fd);
			return 0;
		})();
		pointCase.df = (() => {
			const r = mountedFs.statfs(mem, (putPath('/mnt/usb'), 0), 0, 8192);
			if (r !== 0) return { err: r };
			/* struct statfs: f_blocks at +16, f_bfree at +24, f_bsize at +8. */
			const dv = new DataView(mem.buffer, 8192, 120);
			return {
				blocks: Number(dv.getBigInt64(16, true)),
				free: Number(dv.getBigInt64(24, true)),
				bsize: Number(dv.getBigInt64(8, true)),
			};
		})();
		pointCase.refusals = {};
		for (const bad of ['/', '/a/../b', '/a//b', '/host/sub', '/etc', '/etc/hostname', 'host', '/mnt/usb/', '/mnt/usb/sub2']) {
			const r = mountedFs.validateMountPoint(bad);
			pointCase.refusals[bad] = { ok: r.ok, code: r.code, message: r.message };
		}
		/* A point that contains the live mount is refused too (the inner mount
		 * would be hidden). */
		const parentOfLive = mountedFs.validateMountPoint('/mnt');
		pointCase.containsLive = { ok: parentOfLive.ok, code: parentOfLive.code };
		/* Remount the *same* bridge (no re-pick, no new permission) to /data. */
		const dropped = mountedFs.unmountByBridge(bridge);
		const next = mountedFs.validateMountPoint('/data');
		mountedFs.mount({ point: next.point, bridge, name: path.basename(root) });
		finalPoint = next.point;
		pointCase.remount = {
			dropped,
			ok: next.ok,
			point: next.point,
			dataNames: nameList(listDir('/data')),
			oldStat: FS.stat('/mnt/usb'),
			oldChild: FS.stat('/mnt/usb/inside.txt'),
			rootNames: nameList(listDir('/')),
			mntNames: nameList(listDir('/mnt')).filter((n) => n !== '.' && n !== '..'),
			mountLines: mountedFs.procMounts(),
			procMounts: mountsTextOf(mountedFs),
			dataMode: FS.stat('/data') === 0 ? statAt(8192).mode : 0,
		};
	}

	/* ---- 3c. performance, measured -------------------------------------- */
	const PERF = {};
	if (name === 'perf') {
		const nowMs = () => performance.now();
		const pct = (arr, q) => {
			if (!arr.length) return 0;
			const a = arr.slice().sort((x, y) => x - y);
			const i = Math.min(a.length - 1, Math.max(0, Math.ceil((q / 100) * a.length) - 1));
			return a[i];
		};
		const summarize = (arr) => ({
			n: arr.length,
			p50: +pct(arr, 50).toFixed(3),
			p95: +pct(arr, 95).toFixed(3),
			mean: +(arr.reduce((x, y) => x + y, 0) / Math.max(1, arr.length)).toFixed(3),
		});
		const timeUs = (fn) => { const t = nowMs(); fn(); return (nowMs() - t) * 1000; };
		const dropCaches = () => { bridge.call('refresh'); };

		/* (a) one small file, cold: open + read(4 KiB) + close. */
		const coldSmall = [];
		const warmSmall = [];
		for (let i = 0; i < 200; i += 1) {
			dropCaches();
			coldSmall.push(timeUs(() => {
				const fd = FS.open('/mnt/usb/inside.txt', 0);
				if (fd < 0) throw new Error('open inside.txt -> ' + fd);
				FS.read(fd, 8192, 4096);
				FS.close(fd);
			}));
		}
		for (let i = 0; i < 200; i += 1) {
			warmSmall.push(timeUs(() => {
				const fd = FS.open('/mnt/usb/inside.txt', 0);
				FS.read(fd, 8192, 4096);
				FS.close(fd);
			}));
		}
		PERF.smallCold = summarize(coldSmall);
		PERF.smallWarm = summarize(warmSmall);

		/* (d) 64 MiB write first, so (b) and the read-back have data. */
		const src = new Uint8Array(SIXTY4);
		for (let blk = 0, off = 0; off < SIXTY4; off += 4096, blk += 1) {
			const v = (Math.imul(0x9e3779b1, blk + 1)) >>> 0;
			src[off] = v & 0xff;
			src[off + 1] = (v >>> 8) & 0xff;
			src[off + 2] = (v >>> 16) & 0xff;
			src[off + 3] = (v >>> 24) & 0xff;
		}
		const expectHash = crypto.createHash('sha256').update(src).digest('hex');
		const bigMem = new Uint8Array(1 << 20);
		const wfd = FS.open('/mnt/usb/perf64.bin', 0x40 | 0x1 | 0x200, 0o644);
		const writeCalls0 = mountedFs.hostOps;
		const writeT0 = nowMs();
		for (let off = 0; off < SIXTY4; off += bigMem.length) {
			const n = Math.min(bigMem.length, SIXTY4 - off);
			bigMem.set(src.subarray(off, off + n));
			const w = mountedFs.write(bigMem, wfd, 0, n);
			if (w !== n) throw new Error('short write at ' + off + ': ' + w);
		}
		FS.close(wfd);
		const writeMs = nowMs() - writeT0;
		PERF.bigWrite = {
			bytes: SIXTY4,
			ms: +writeMs.toFixed(1),
			mbps: +(SIXTY4 / 1048576 / (writeMs / 1000)).toFixed(1),
			bridgeCalls: mountedFs.hostOps - writeCalls0,
		};

		/* (b) 10 000 sequential 4 KiB reads from one open file. */
		const bfd = FS.open('/mnt/usb/perf64.bin', 0);
		if (bfd < 0) throw new Error('open perf64.bin -> ' + bfd);
		const SEQ_READS = 10000;
		const SEQ_BYTES = SEQ_READS * 4096;
		const readCalls0 = mountedFs.hostOps;
		const readT0 = nowMs();
		let seqOk = 0;
		for (let i = 0; i < SEQ_READS; i += 1) {
			const n = mountedFs.read(bigMem, bfd, 0, 4096);
			if (n !== 4096) throw new Error('sequential read ' + i + ' returned ' + n);
			seqOk += n;
		}
		const seqMs = nowMs() - readT0;
		FS.close(bfd);
		PERF.seqRead = {
			reads: SEQ_READS,
			bytes: SEQ_BYTES,
			ms: +seqMs.toFixed(1),
			mbps: +(SEQ_BYTES / 1048576 / (seqMs / 1000)).toFixed(1),
			bridgeCalls: mountedFs.hostOps - readCalls0,
			bytesPerCall: Math.round(SEQ_BYTES / Math.max(1, mountedFs.hostOps - readCalls0)),
			readahead: mountedFs.perf().readahead,
		};

		/* (d) read the 64 MiB back and compare hashes (and the bytes on disk). */
		const hash = crypto.createHash('sha256');
		const rfd = FS.open('/mnt/usb/perf64.bin', 0);
		const rbT0 = nowMs();
		let gotBytes = 0;
		for (;;) {
			const n = mountedFs.read(bigMem, rfd, 0, bigMem.length);
			if (n < 0) throw new Error('read-back -> ' + n);
			if (n === 0) break;
			hash.update(bigMem.subarray(0, n));
			gotBytes += n;
		}
		const rbMs = nowMs() - rbT0;
		FS.close(rfd);
		const gotHash = hash.digest('hex');
		const onDisk = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'perf64.bin'))).digest('hex');
		PERF.bigRead = {
			bytes: gotBytes,
			ms: +rbMs.toFixed(1),
			mbps: +(gotBytes / 1048576 / (rbMs / 1000)).toFixed(1),
			hash: gotHash,
			expected: expectHash,
			onDiskHash: onDisk,
			same: gotHash === expectHash && onDisk === expectHash,
		};

		/* (e) mounted but unused: the bridge must be completely quiet. */
		const idleBefore = await askStats();
		const idleCallsBefore = bridge.stats.calls;
		await new Promise((resolve) => setTimeout(resolve, 400));
		const idleAfter = await askStats();
		PERF.idle = {
			ms: 400,
			requests: idleAfter.requests - idleBefore.requests,
			calls: bridge.stats.calls - idleCallsBefore,
		};

		/* (f) per-syscall latency, mounted vs the in-memory image (n=200). */
		const LAT = 200;
		const lat = {
			hostLstat: [], hostOpen: [], hostGetdents: [],
			imageLstat: [], imageOpen: [], imageGetdents: [],
			/* Warm lstat: the entry comes from the directory listing the
			 * preceding `ls` already fetched, so it never reaches the bridge.
			 * The mount's listing cache is only invalidated by the guest's own
			 * mutations, not by `dropCaches()` (executor refresh). */
			hostLstatWarm: [], imageLstatWarm: [],
		};
		listDir('/mnt/usb/perf/d00');
		for (let i = 0; i < LAT; i += 1) {
			dropCaches();
			lat.hostLstat.push(timeUs(() => FS.stat('/mnt/usb/inside.txt')));
			dropCaches();
			lat.hostOpen.push(timeUs(() => {
				const fd = FS.open('/mnt/usb/inside.txt', 0);
				FS.close(fd);
			}));
			lat.hostGetdents.push(timeUs(() => listDir('/mnt/usb/perf')));
			lat.imageLstat.push(timeUs(() => FS.stat('/bin/busybox')));
			lat.imageOpen.push(timeUs(() => {
				const fd = FS.open('/bin/busybox', 0);
				FS.close(fd);
			}));
			lat.imageGetdents.push(timeUs(() => listDir('/etc')));
			lat.hostLstatWarm.push(timeUs(() => FS.stat('/mnt/usb/perf/d00/f050.dat')));
			lat.imageLstatWarm.push(timeUs(() => FS.stat('/etc/hostname')));
		}
		PERF.latency = {};
		for (const k of Object.keys(lat)) PERF.latency[k] = summarize(lat[k]);

		PERF.guestStats = guestExec;

		/* (c) the guest walking the tree it just got: `ls -l` of one 100-entry
		 * directory, and a full 2000-entry walk (this busybox `ls` is built
		 * without -R, so `find` is the equivalent opendir+lstat-per-entry
		 * shape).  Both are attributed by the marker snapshots above. */
		const seg = (from, to) => {
			const a = marks[from];
			const b = marks[to];
			if (!a || !b) return null;
			return {
				wallMs: +(b.t - a.t).toFixed(1),
				bridgeCalls: b.calls - a.calls,
				bridgeMs: +((b.micros - a.micros) / 1000).toFixed(1),
				lists: b.lists - a.lists,
				statHits: b.statHits - a.statHits,
				statMisses: b.statMisses - a.statMisses,
			};
		};
		const lsOne = seg('LS-START', 'LS-END');
		const walk = seg('FIND-START', 'FIND-END');
		PERF.lsR = {
			entries: PERF_ENTRIES,
			dirs: PERF_DIRS,
			wholeGuest: {
				wallMs: guestSegmentMs(tty, 'LS-START', 'FIND-END'),
				bridgeCalls: guestPerf.calls,
				bridgeMs: +(guestPerf.micros / 1000).toFixed(1),
			},
			lsOneDir: lsOne,
			treeWalk: walk,
			callsPerEntry: walk ? +(walk.bridgeCalls / PERF_ENTRIES).toFixed(3) : null,
			exitOk: true,
		};
	}

	/* ---- 4. commit + unmount --------------------------------------------- */
	const closed = once(mockWorker, 'message').then(([m]) => m);
	mockWorker.postMessage({ type: 'close' });
	let execStats = null;
	try {
		const message = await Promise.race([closed, new Promise((r) => setTimeout(r, 30000))]);
		if (message && message.type === 'closed') execStats = message.stats;
	} catch { /* reported by the parent as a missing execStats */ }
	await mockWorker.terminate().catch(() => {});

	vfs.unmountPoint = finalPoint;
	vfs.unmounted = !!mountedFs.unmount(finalPoint);
	vfs.statAfter = FS.stat(finalPoint);
	vfs.childAfter = FS.stat(finalPoint + '/a.txt');
	vfs.rootAfter = listDir('/');
	vfs.lookupAfterErr = mountedFs.lookup(finalPoint).err || 0;
	vfs.procMountsAfter = mountsTextOf(mountedFs);
	vfs.posFile = (() => { try { return fs.readFileSync(path.join(root, 'pos.bin')).toString('latin1'); } catch { return null; } })();
	vfs.appendFile = (() => { try { return fs.readFileSync(path.join(root, 'app.bin')).toString('latin1'); } catch { return null; } })();
	vfs.truncFile = (() => { try { return fs.readFileSync(path.join(root, 'trunc.bin')).toString('latin1'); } catch { return null; } })();
	vfs.ovFile = (() => { try { return fs.readFileSync(path.join(root, 'ov.bin')).toString('latin1'); } catch { return null; } })();

	const payload = '@@CASE@@' + JSON.stringify({
		rc, trap,
		out: tty.text(),
		traps: stats.traps,
		syscalls: stats.syscalls,
		tmpRoot: root,
		seedSize, seedSec: SEED_SEC, bigBytes: BIG_BYTES, linesBytes, lineCount: LINE_COUNT, longLine: lines[LONG_LINE_NO - 1],
		vfs,
		mountPoint: pointCase,
		perf: PERF,
		execStats,
		bridgeStats: bridge.stats,
		mountPerf: mountedFs.perf(),
		workerLogs,
	}) + '\n';
	fs.writeSync(1, payload);
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode
 * ---------------------------------------------------------------------- */
const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 64 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: `child killed after ${CASE_TIMEOUT_MS} ms` };
	}
	if (!line) return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-3000) };
	try {
		return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
	} catch (err) {
		return { name, elapsed, error: 'bad case JSON: ' + err.message };
	}
}

const readIf = (p) => { try { return fs.readFileSync(p); } catch { return null; } };
/* Child results carry { names: [{ name, type }] } from getdents64. */
const nameList = (r) => ((r && r.names) || []).map((e) => e.name);

function one(r, label) {
	if (r.error || r.timedOut) {
		failures.push(`${label}: ${r.error || 'timed out'}`);
		return false;
	}
	if (r.trap) { failures.push(`${label}: guest trap: ${String(r.trap).slice(0, 400)}`); return false; }
	if (r.rc !== 0) failures.push(`${label}: guest shell exited ${r.rc}`);
	return true;
}

/* ---- case 1: the full mount contract ---- */
const basic = runCase('basic');
if (basic.execStats) {
	notes.push(`basic: ${basic.elapsed} ms rc=${basic.rc} ` +
		`hostops=${JSON.stringify(basic.execStats)} bridge=${JSON.stringify(basic.bridgeStats)}`);
}
if (one(basic, 'basic')) {
	const out = stripAnsi(basic.out);
	const has = (re, why) => check(re.test(out), 'basic: guest output is missing ' + (why || re));
	const root = basic.tmpRoot;
	const v = basic.vfs || {};

	/* --- 1. guest-visible behaviour (47-applet busybox) --- */
	has(/\bMARKER-A\b/, 'the contents of /host/a.txt (create + write + cat)');
	has(/\bONETWO\b/, 'the append (>>) result');
	has(/R-mkdir=0/);
	has(/R-sedi=0/, 'sed -i over a host file (create temp + rename)');
	has(/\bE\b/, 'the sed -i result');
	has(/R-rm=0/);
	has(/R-mkdirp=0/);
	has(/R-stat=0/);
	has(/R-df=0/, 'df over a mounted host directory (statfs)');
	/* df must name the mount point and report the mount's own capacity, not
	 * the image's rootfs line (that is what the per-mount st_dev buys us). */
	has(/^hostdir\s+\d+\s+\d+\s+\d+\s+\d+% \/host$/m,
		'df /host reporting the host mount and its own size, not rootfs');
	check(!/rootfs[^\n]*\/host/.test(stripAnsi(basic.out)), 'basic: df /host reported the image rootfs');
	has(/R-find=0/, 'find over a mounted host directory');
	has(/R-openfd=0/, 'writing through a shell fd then reading the file');
	has(/R-tar=0/, 'tar -cf into the host directory');
	has(/R-done=0/);
	has(/T-DONE/);
	has(new RegExp('\\b' + BIG_BYTES + '\\b'), 'wc -c of the 1 MiB fixture (byte count)');
	has(new RegExp('\\b' + basic.linesBytes + '\\b'), 'wc -c of lines.txt');
	has(new RegExp('^\\s*' + basic.lineCount + '\\s+/host/lines\\.txt\\s*$', 'm'), 'wc -l of lines.txt (20000 complete lines)');
	has(new RegExp('^' + basic.longLine + '$', 'm'), 'a read at a deep offset (sed -n 19999p)');
	has(new RegExp('\\b' + BIG_BYTES + '\\s+/host/big\\.bin'), 'ls -l size of big.bin');
	/* stat -t (terse) must report the fixture's size and mtime seconds. */
	{
		const line = out.split('\n').find((l) => /^\/host\/seed\.txt /.test(l));
		check(!!line && line.includes(String(basic.seedSize)) && line.includes(String(basic.seedSec)),
			'basic: stat -t /host/seed.txt did not report size ' + basic.seedSize + ' and mtime ' +
			basic.seedSec + ': ' + JSON.stringify(line));
	}
	/* touch succeeds: utimensat is a documented no-op success on host paths, so
	 * busybox creates the file (stat first answers ENOENT, then the second
	 * utimensat is accepted).  A missing file still reports ENOENT. */
	has(/R-touch=0/, 'touch creating a file in the mount');
	has(/R-catm=1/, 'cat of a missing host file (ENOENT)');
	has(/No such file or directory/, 'the ENOENT message for the missing file');
	check(!/applet not found/.test(out), 'basic: the script used an applet this guest does not have: ' +
		(out.match(/\w+: applet not found/g) || []).join(' | '));
	check(!/^ls: /m.test(out), 'basic: ls failed while /host was mounted: ' +
		(out.match(/ls: [^\n]*/g) || []).join(' | '));

	/* --- 2. host side: the bytes really landed in the /tmp directory --- */
	if (root) {
		const expect = (rel, want) => {
			const got = readIf(path.join(root, rel));
			const text = got && got.toString('utf8');
			check(text === want, `basic: /host/${rel} on the host is ${JSON.stringify(text)}, expected ${JSON.stringify(want)}`);
		};
		expect('a.txt', 'MARKER-A\n');
		expect('ap.txt', 'ONETWO');
		expect('c1.txt', 'A\n');
		const bigOnDisk = readIf(path.join(root, 'big.bin'));
		check(!!bigOnDisk && bigOnDisk.length === BIG_BYTES,
			'basic: reading /host/big.bin changed its size on the host: ' + (bigOnDisk ? bigOnDisk.length : 'missing'));
		check(!!bigOnDisk && bigOnDisk.equals(Buffer.from(
			(() => { const out = new Uint8Array(BIG_BYTES); let x = 0x12345678; for (let i = 0; i < BIG_BYTES; i += 1) { x ^= (x << 13) >>> 0; x >>>= 0; x ^= x >>> 17; x ^= (x << 5) >>> 0; x >>>= 0; out[i] = x & 0xff; } return out; })())),
			'basic: reading /host/big.bin modified the host file');
		check(fs.existsSync(path.join(root, 'd')) && fs.readdirSync(path.join(root, 'd')).length === 0,
			'basic: /host/d should be an empty directory after rm of its only file');
		check(!fs.existsSync(path.join(root, 't.tar')) === false, 'basic: tar did not create /host/t.tar on the host');
		check(fs.existsSync(path.join(root, 't.txt')), 'basic: touch did not create /host/t.txt on the host');
		check(fs.existsSync(path.join(root, 'x', 'y')), 'basic: mkdir -p /host/x/y did not create x/y');
		check(!fs.existsSync(path.join(root, '..', 'escape.txt')),
			'basic: /host/../escape.txt escaped the granted directory');
		check(!fs.existsSync(path.join(root, 'sl')), 'basic: a symlink was created on the host');
		check(!fs.existsSync(path.join(root, 'sh')), 'basic: a cross-mount rename created /host/sh');
		check(!fs.existsSync(path.join(root, 'missing.txt')), 'basic: cat of a missing file created it');
		const tar = readIf(path.join(root, 't.tar'));
		check(!!tar && tar.length > 0, 'basic: /host/t.tar is empty');
	}

	/* --- 3. VFS-level mount table + syscall semantics --- */
	check(v.statHost === 0, 'basic: stat /host while mounted returned ' + v.statHost);
	check(nameList(v.rootBefore).includes('host'), 'basic: /host is missing from ls / while mounted: ' +
		JSON.stringify(nameList(v.rootBefore)));
	check(nameList(v.hostBefore).includes('big.bin'), 'basic: ls /host is missing big.bin: ' +
		JSON.stringify(nameList(v.hostBefore)));
	check(v.hostMode === 0o40755, 'basic: the mount point mode is 0o' + (v.hostMode || 0).toString(8) +
		', expected the documented 0o40755 for host directories');
	/* position writes */
	check(v.posFd >= 3, 'basic: O_CREAT of /host/pos.bin returned ' + v.posFd);
	check(v.posW1 === 3 && v.posW2 === 3, 'basic: position writes returned ' + v.posW1 + '/' + v.posW2);
	check(v.posSeek === 10, 'basic: lseek(fd, 10, SEEK_SET) returned ' + v.posSeek);
	check(v.posFile === 'AAA' + '\0'.repeat(7) + 'BBB',
		'basic: a write at offset 10 did not leave a hole: ' + JSON.stringify(v.posFile));
	check(v.excl === -0x11, 'basic: O_CREAT|O_EXCL on an existing host file returned ' + v.excl + ' (expected -17 EEXIST)');
	check(v.truncFile === '', 'basic: O_TRUNC did not empty the host file: ' + JSON.stringify(v.truncFile));
	check(v.appendFile === 'XY', 'basic: O_APPEND writes landed at ' + JSON.stringify(v.appendFile) + ', expected "XY"');
	check(v.rdA && v.rdA.text === 'ABC' && v.rdB && v.rdB.text === 'ABC',
		'basic: two readers of one host file disagreed: ' + JSON.stringify([v.rdA, v.rdB]));
	check(v.ovRead && v.ovRead.text === 'HELLO',
		'basic: a reader did not see an uncommitted write (overlay): ' + JSON.stringify(v.ovRead));
	check(v.ovFile === 'HELLO', 'basic: the overlay write was not committed as HELLO: ' + JSON.stringify(v.ovFile));
	/* stat */
	if (check(!!v.seedStat, 'basic: stat /host/seed.txt failed')) {
		check(v.seedStat.size === basic.seedSize, 'basic: st_size of /host/seed.txt is ' + v.seedStat.size +
			', expected ' + basic.seedSize);
		check(v.seedStat.mtimeSec === basic.seedSec, 'basic: st_mtime of /host/seed.txt is ' + v.seedStat.mtimeSec +
			', expected the host mtime ' + basic.seedSec);
		check(v.seedStat.mode === 0o100644, 'basic: st_mode of a host file is 0o' + v.seedStat.mode.toString(8) +
			', expected the documented 0o100644');
	}
	/* getdents64 d_type */
	{
		const byName = new Map((v.hostTypes || []).map((e) => [e.name, e.type]));
		check(byName.get('big.bin') === 8, 'basic: getdents64 d_type for a host file is ' + byName.get('big.bin') +
			', expected DT_REG(8)');
		check(byName.get('x') === 4, 'basic: getdents64 d_type for a host directory is ' + byName.get('x') +
			', expected DT_DIR(4)');
	}
	/* unlink / rmdir */
	check(v.unlinkRd === 0, 'basic: unlink /host/rd.bin returned ' + v.unlinkRd);
	check(v.mkdirVd === 0, 'basic: mkdir /host/vd returned ' + v.mkdirVd);
	check(v.rmdirVd === 0, 'basic: unlink(AT_REMOVEDIR) /host/vd returned ' + v.rmdirVd);
	/* honest errnos */
	check(v.symlink === -95, 'basic: symlink in the mount returned ' + v.symlink + ' (expected -95 EOPNOTSUPP)');
	check(v.chmod === -95, 'basic: chmod in the mount returned ' + v.chmod + ' (expected -95 EOPNOTSUPP)');
	check(v.utimensat === 0, 'basic: utimensat on a host file returned ' + v.utimensat +
		' (expected 0: timestamps are a documented no-op)');
	/* the facade contract (see the probes above) */
	check(v.linkImage === 0, 'basic: link inside the image returned ' + v.linkImage +
		' (expected 0: the facade must delegate link(2) to ImageFs)');
	check(v.linkAgain === -17, 'basic: linking a second time returned ' + v.linkAgain +
		' (expected -17 EEXIST)');
	check(v.linkHost === -95, 'basic: link inside the mount returned ' + v.linkHost +
		' (expected -95 EOPNOTSUPP)');
	check(v.linkXdev === -18, 'basic: link host→image returned ' + v.linkXdev +
		' (expected -18 EXDEV)');
	check(v.linkXdev2 === -18, 'basic: link image→host returned ' + v.linkXdev2 +
		' (expected -18 EXDEV)');
	check(v.mknodHost === -95, 'basic: mknod in the mount returned ' + v.mknodHost +
		' (expected -95 EOPNOTSUPP)');
	check(v.chownHost === -95, 'basic: chown in the mount returned ' + v.chownHost +
		' (expected -95 EOPNOTSUPP)');
	check(v.fchownHost === -95, 'basic: fchown of a host fd returned ' + v.fchownHost +
		' (expected -95 EOPNOTSUPP)');
	check(v.chownImage === 0, 'basic: chown inside the image returned ' + v.chownImage +
		' (expected 0: delegated to ImageFs)');
	check(v.fsyncHost === 0, 'basic: fsync of a host fd returned ' + v.fsyncHost +
		' (expected 0: the bytes are already in the page\'s file)');
	check(v.fsyncImage === 0, 'basic: fsync of an image fd returned ' + v.fsyncImage +
		' (expected 0: delegated to ImageFs)');
	check(v.xdevImageToHost === -18, 'basic: rename image→host returned ' + v.xdevImageToHost + ' (expected -18 EXDEV)');
	check(v.xdevHostToImage === -18, 'basic: rename host→image returned ' + v.xdevHostToImage + ' (expected -18 EXDEV)');
	/* escape */
	check(v.escapeOpen < 0, 'basic: /host/../escape.txt was openable (' + v.escapeOpen + '); it must not exist');
	check(v.escapeDeep < 0, 'basic: /host/a/../../escape.txt was openable (' + v.escapeDeep + '); it must not exist');
	check(v.splitRel && v.splitRel['../x'] === 'rejected' && v.splitRel['/..'] === 'rejected' &&
		v.splitRel['a/../../b'] === 'rejected', 'basic: splitRel() did not reject ".." segments: ' +
		JSON.stringify(v.splitRel));
	check(v.splitRel && v.splitRel['a/b'] === 'ok', 'basic: splitRel() rejected a legitimate relative path');
	/* unmount removes the path from the namespace */
	check(v.unmounted === true, 'basic: unmount /host did not return the mount');
	check(v.statAfter === -2, 'basic: stat /host after unmount returned ' + v.statAfter + ' (expected -ENOENT)');
	check(v.childAfter === -2, 'basic: stat /host/a.txt after unmount returned ' + v.childAfter);
	check(v.lookupAfterErr === -2, 'basic: lookup /host after unmount returned ' + v.lookupAfterErr);
	check(!nameList(v.rootAfter).includes('host'), 'basic: /host is still listed in / after unmount: ' +
		JSON.stringify(nameList(v.rootAfter)));

	/* --- 4. the bridge/executor really did the work --- */
	if (basic.bridgeStats) {
		check(basic.bridgeStats.timeouts === 0, 'basic: the bridge timed out ' +
			basic.bridgeStats.timeouts + ' time(s)');
		check(basic.bridgeStats.calls > 30, 'basic: only ' + basic.bridgeStats.calls +
			' bridge calls; the mount was not really exercised');
		check(basic.bridgeStats.bytesRead >= BIG_BYTES, 'basic: only ' + basic.bridgeStats.bytesRead +
			' bytes read through the bridge, expected at least ' + BIG_BYTES);
		check(basic.bridgeStats.errors > 0, 'basic: none of the honest-errno syscalls produced an errno');
	}
	if (basic.execStats) {
		check(basic.execStats.flush > 0, 'basic: no write session was flushed/committed: ' +
			JSON.stringify(basic.execStats));
		check(basic.execStats.bytesWritten >= 1024, 'basic: only ' + basic.execStats.bytesWritten +
			' bytes written to the host directory');
		check(basic.execStats.remove >= 3, 'basic: unlink/rmdir never reached the executor: ' +
			JSON.stringify(basic.execStats));
	}
	if (basic.traps) check(basic.traps.length === 0, 'basic: adapter trapped: ' + JSON.stringify(basic.traps).slice(0, 600));
	if (basic.workerLogs && basic.workerLogs.length) {
		check(!basic.workerLogs.some((l) => /fail|error/i.test(l)),
			'basic: executor reported a failure: ' + JSON.stringify(basic.workerLogs));
	}
}

/* ---- case 2: rename without FileSystemHandle.move() ---- */
const nomove = runCase('nomove');
if (nomove.execStats) notes.push(`nomove: ${nomove.elapsed} ms rc=${nomove.rc} renameFallback=${nomove.execStats.renameFallback}`);
if (one(nomove, 'nomove')) {
	const out = stripAnsi(nomove.out);
	check(/R-sedi=0/.test(out), 'nomove: sed -i (rename) failed without FileSystemHandle.move()');
	check(/\bNUMOVE\b/.test(out), 'nomove: cat /host/n1.txt did not print the sed result NUMOVE');
	if (nomove.tmpRoot) {
		const n1 = readIf(path.join(nomove.tmpRoot, 'n1.txt'));
		check(!!n1 && n1.toString('utf8') === 'NUMOVE\n',
			'nomove: the renamed file content is ' + JSON.stringify(n1 && n1.toString('utf8')));
		const leftovers = fs.readdirSync(nomove.tmpRoot).filter((f) => /^sed/i.test(f)) ;
		check(leftovers.length === 0, 'nomove: the fallback left temp files behind: ' + JSON.stringify(leftovers));
	}
	check(nomove.execStats && nomove.execStats.renameFallback >= 1,
		'nomove: the copy+delete rename fallback never ran: ' + JSON.stringify(nomove.execStats));
	if (nomove.traps) check(nomove.traps.length === 0, 'nomove: adapter trapped: ' + JSON.stringify(nomove.traps).slice(0, 600));
}

/* ---- case 3: the mount point is the user's choice ---------------------- */
const mp = runCase('mountpoint');
if (mp.mountPoint) {
	const m = mp.mountPoint;
	notes.push(`mountpoint: ${mp.elapsed} ms rc=${mp.rc} caught=${Object.keys(m.refusals || {}).length} remount=${JSON.stringify(m.remount && m.remount.point)}`);
}
if (one(mp, 'mountpoint')) {
	const out = stripAnsi(mp.out);
	const m = mp.mountPoint || {};
	const v = mp.vfs || {};
	const has = (re, why) => check(re.test(out), 'mountpoint: guest output is missing ' + (why || re));
	const root = mp.tmpRoot;

	/* guest-visible: mounted at /mnt/usb, and /host does not exist */
	has(/hostdir \/mnt\/usb hostdir rw/, 'the /proc/mounts line for the mount');
	has(/R-mounts=0/, 'reading /proc/mounts');
	has(/\bINSIDE-FILE\b/, 'cat /mnt/usb/inside.txt');
	has(/R-df=0/, 'df /mnt/usb');
	has(/\/mnt\/usb/, 'df naming the mount point');
	has(/R-mkdir=0/, 'mkdir inside the mount');
	has(/R-host=1/, 'ls /host must fail while the mount lives at /mnt/usb');
	has(/\/host: No such file or directory/, 'the ENOENT message for /host');
	has(/\bW\b/, 'the file written inside the mount');
	has(/T-DONE/);

	/* host side */
	if (root) {
		check(fs.existsSync(path.join(root, 'written.txt')), 'mountpoint: the guest write did not land in the granted directory');
		check(fs.existsSync(path.join(root, 'sub')), 'mountpoint: mkdir /mnt/usb/sub did not create the directory');
		check(!fs.existsSync(path.join(root, 'host')), 'mountpoint: a stray "host" directory was created');
	}

	/* the mount table (in-process) */
	check((m.rootNames || []).includes('mnt'), 'mountpoint: /mnt is missing from ls /: ' + JSON.stringify(m.rootNames));
	check(!(m.rootNames || []).includes('host'), 'mountpoint: /host is listed even though nothing is mounted there: ' + JSON.stringify(m.rootNames));
	check((m.usbNames || []).includes('inside.txt'), 'mountpoint: ls /mnt/usb is missing inside.txt: ' + JSON.stringify(m.usbNames));
	check(m.insideRead && m.insideRead.text === 'INSIDE-FILE\n', 'mountpoint: reading /mnt/usb/inside.txt returned ' + JSON.stringify(m.insideRead));
	check(m.hostPathErr === -2, 'mountpoint: open /host/inside.txt returned ' + m.hostPathErr + ' (expected -2 ENOENT)');
	check(/hostdir \/mnt\/usb hostdir rw/.test(m.procMountsWhileMounted || ''),
		'mountpoint: /proc/mounts does not list the mount: ' + JSON.stringify(m.procMountsWhileMounted));
	check(!/\/host /.test(m.procMountsWhileMounted || ''), 'mountpoint: /proc/mounts names /host: ' + JSON.stringify(m.procMountsWhileMounted));
	check(!!m.df && m.df.blocks > 0 && m.df.free > 0 && m.df.bsize === 4096,
		'mountpoint: statfs on the mount point did not report a capacity: ' + JSON.stringify(m.df));

	/* refusals: each invalid point has its own stable code and a message */
	const want = {
		'/': 'root',
		'/a/../b': 'dot-segment',
		'/a//b': 'empty-segment',
		'/host/sub': 'nested',
		'/etc': 'image-collision',
		'/etc/hostname': 'image-file',
		host: 'not-absolute',
		'/mnt/usb/': 'trailing-slash',
		'/mnt/usb/sub2': 'nested',
	};
	for (const [point, code] of Object.entries(want)) {
		const got = (m.refusals || {})[point] || {};
		check(got.ok === false, `mountpoint: validateMountPoint(${JSON.stringify(point)}) was accepted`);
		check(got.code === code, `mountpoint: validateMountPoint(${JSON.stringify(point)}) said ${JSON.stringify(got.code)}, expected ${JSON.stringify(code)}`);
		check(typeof got.message === 'string' && got.message.length > 10,
			`mountpoint: validateMountPoint(${JSON.stringify(point)}) gave no message`);
	}
	check((m.refusals || {})['/etc'] && /shadowing image content is not supported/.test(m.refusals['/etc'].message),
		'mountpoint: the /etc refusal does not explain what would be hidden: ' + JSON.stringify((m.refusals || {})['/etc']));
	check((m.refusals || {})['/host/sub'] && /nested mounts are not supported/.test(m.refusals['/host/sub'].message),
		'mountpoint: the /host/sub refusal does not explain nesting: ' + JSON.stringify((m.refusals || {})['/host/sub']));
	check(m.containsLive && m.containsLive.ok === false && m.containsLive.code === 'nested',
		'mountpoint: a point containing the live mount was accepted');

	/* remount: same bridge, new point, no re-pick */
	const r = m.remount || {};
	check(r.dropped === 1, 'mountpoint: remount dropped ' + r.dropped + ' mounts (expected exactly the old one)');
	check(r.ok === true, 'mountpoint: /data was refused as a mount point');
	check((r.dataNames || []).includes('inside.txt'), 'mountpoint: ls /data after the remount is missing inside.txt: ' + JSON.stringify(r.dataNames));
	check(r.oldStat === -2, 'mountpoint: /mnt/usb still resolves after the remount (' + r.oldStat + ')');
	check(r.oldChild === -2, 'mountpoint: /mnt/usb/inside.txt still resolves after the remount (' + r.oldChild + ')');
	check((r.rootNames || []).includes('data'), 'mountpoint: /data is not in ls / after the remount: ' + JSON.stringify(r.rootNames));
	/* /mnt itself is real (read-only) image content, so it stays; what must be
	 * gone is the mount that lived under it. */
	check((r.mntNames || []).length === 0, 'mountpoint: /mnt is not empty after the remount: ' + JSON.stringify(r.mntNames));
	check((r.mountLines || []).length === 1 && /\/data/.test(r.mountLines[0]),
		'mountpoint: /proc/mounts after the remount is ' + JSON.stringify(r.mountLines));
	check(/hostdir \/data hostdir rw/.test(r.procMounts || '') && !/\/mnt\/usb/.test(r.procMounts || ''),
		'mountpoint: /proc/mounts still lists the old point: ' + JSON.stringify(r.procMounts));
	check(r.dataMode === 0o40755, 'mountpoint: the new mount point mode is 0o' + (r.dataMode || 0).toString(8) + ', expected 0o40755');

	/* unmount (from step 4, which unmounted the *remounted* point) */
	check(v.unmountPoint === '/data', 'mountpoint: the unmount step ran against ' + v.unmountPoint);
	check(v.unmounted === true, 'mountpoint: unmount /data did not return the mount');
	check(v.statAfter === -2, 'mountpoint: stat /data after unmount returned ' + v.statAfter + ' (expected -ENOENT)');
	check(v.lookupAfterErr === -2, 'mountpoint: lookup /data after unmount returned ' + v.lookupAfterErr);
	check(!(nameList(v.rootAfter) || []).includes('data'), 'mountpoint: /data is still listed in / after unmount');
	check(!/hostdir/.test(v.procMountsAfter || ''), 'mountpoint: /proc/mounts still lists the host mount after unmount: ' + JSON.stringify(v.procMountsAfter));
	if (mp.bridgeStats) {
		check(mp.bridgeStats.timeouts === 0, 'mountpoint: the bridge timed out ' + mp.bridgeStats.timeouts + ' time(s)');
	}
	if (mp.traps) check(mp.traps.length === 0, 'mountpoint: adapter trapped: ' + JSON.stringify(mp.traps).slice(0, 600));
}

/* ---- case 4: performance, measured ------------------------------------ */
const pf = runCase('perf');
const P = pf.perf || null;
if (P) {
	notes.push(`perf: ${pf.elapsed} ms rc=${pf.rc} ` + JSON.stringify({
		smallColdUs: P.smallCold, smallWarmUs: P.smallWarm,
		seqRead: P.seqRead, bigWrite: P.bigWrite && { ms: P.bigWrite.ms, mbps: P.bigWrite.mbps, calls: P.bigWrite.bridgeCalls },
		bigRead: P.bigRead && { ms: P.bigRead.ms, mbps: P.bigRead.mbps, same: P.bigRead.same },
		idle: P.idle, lsR: P.lsR,
	}));
}
if (one(pf, 'perf')) {
	const has = (re, why) => check(re.test(stripAnsi(pf.out)), 'perf: guest output is missing ' + (why || re));
	has(/T-DONE/);
	if (check(!!P, 'perf: the case produced no measurements')) {
		/* (a) small file: open + read(4 KiB) + close <= 2 ms */
		check(P.smallCold && P.smallCold.p50 <= 2000,
			'perf: cold open+read(4KiB)+close p50 is ' + (P.smallCold && P.smallCold.p50) + ' us, budget 2000 us');
		check(P.smallCold && P.smallCold.p95 <= 8000,
			'perf: cold open+read(4KiB)+close p95 is ' + (P.smallCold && P.smallCold.p95) + ' us, budget 8000 us');
		/* (b) 10 000 sequential 4 KiB reads >= 50 MB/s, and clearly batched */
		check(P.seqRead && P.seqRead.mbps >= 50,
			'perf: sequential 4 KiB reads ran at ' + (P.seqRead && P.seqRead.mbps) + ' MB/s, budget 50 MB/s');
		check(P.seqRead && P.seqRead.bridgeCalls <= 400,
			'perf: ' + (P.seqRead && P.seqRead.bridgeCalls) + ' bridge calls for 40 MiB of 4 KiB reads: ' +
			'read-ahead is not batching (expected ~160 at ' + (P.seqRead && P.seqRead.readahead) + ' B)');
		check(P.seqRead && P.seqRead.bytesPerCall >= 65536,
			'perf: only ' + (P.seqRead && P.seqRead.bytesPerCall) + ' bytes per bridge call');
		/* (c) a 2000-entry tree walk: <= 100 ms of bridge time, no per-entry call */
		const walk = P.lsR && P.lsR.treeWalk;
		check(!!walk, 'perf: the tree-walk segment was not measured');
		if (walk) {
			check(walk.bridgeMs <= 100, 'perf: walking ' + P.lsR.entries + ' entries spent ' +
				walk.bridgeMs + ' ms in the bridge, budget 100 ms');
			check(walk.bridgeCalls < P.lsR.entries * 0.5, 'perf: ' + walk.bridgeCalls +
				' bridge calls for ' + P.lsR.entries + ' entries (' + P.lsR.callsPerEntry +
				' per entry): the listing/stat cache is not answering per-entry lstat()');
			check(walk.statHits >= P.lsR.entries, 'perf: only ' + walk.statHits +
				' lstat()s were answered from the directory listing, expected >= ' + P.lsR.entries);
			check(walk.wallMs > 0, 'perf: could not measure the guest wall time of the walk');
			check(walk.bridgeCalls <= P.lsR.dirs * 3, 'perf: walking ' + P.lsR.dirs +
				' directories took ' + walk.bridgeCalls + ' calls, expected ~1 listing per directory');
		}
		const one = P.lsR && P.lsR.lsOneDir;
		check(!!one && one.bridgeCalls <= 4, 'perf: `ls -l` of one 100-entry directory took ' +
			(one && one.bridgeCalls) + ' bridge calls, expected <= 4 (open + one listing)');
		/* (d) 64 MiB write + read back, byte-exact */
		check(P.bigWrite && P.bigWrite.bytes === 64 * 1024 * 1024, 'perf: the 64 MiB write was short');
		check(P.bigRead && P.bigRead.bytes === 64 * 1024 * 1024, 'perf: the read-back returned ' +
			(P.bigRead && P.bigRead.bytes) + ' bytes');
		check(P.bigRead && P.bigRead.same === true,
			'perf: 64 MiB round trip is not byte-exact (read ' + (P.bigRead && P.bigRead.hash) +
			', expected ' + (P.bigRead && P.bigRead.expected) + ', disk ' + (P.bigRead && P.bigRead.onDiskHash) + ')');
		/* (e) mounted but unused: zero traffic */
		check(P.idle && P.idle.requests === 0,
			'perf: the executor answered ' + (P.idle && P.idle.requests) + ' requests while idle');
		check(P.idle && P.idle.calls === 0, 'perf: the bridge made ' + (P.idle && P.idle.calls) + ' calls while idle');
		/* (f) latency table present, mount slower than the image but same order */
		for (const key of ['hostLstat', 'hostOpen', 'hostGetdents', 'imageLstat', 'imageOpen', 'imageGetdents']) {
			check(P.latency && P.latency[key] && P.latency[key].n === 200,
				'perf: latency sample ' + key + ' is missing');
		}
		check(P.latency && P.latency.imageLstat.p50 <= P.latency.hostLstat.p50,
			'perf: a mounted lstat is faster than the in-memory image lstat, which cannot be right');
		if (pf.traps) check(pf.traps.length === 0, 'perf: adapter trapped: ' + JSON.stringify(pf.traps).slice(0, 600));
	}
}

if (notes.length) {
	console.log('--- notes ---');
	for (const line of notes) console.log('  ' + line);
}
/* The numbers, printed every run (a regression is visible even when it still
 * fits the budget).  Budgets are the ones this test asserts on. */
if (P) {
	const us = (v) => (v == null ? 'n/a' : v + ' us');
	const row = (label, value, budget) => console.log('  ' + label.padEnd(38) + String(value).padStart(18) + '   ' + budget);
	console.log('--- measurements (node host-directory mount) ---');
	row('a  small open+read(4K)+close p50', us(P.smallCold.p50), 'budget <= 2000 us');
	row('a  small open+read(4K)+close p95', us(P.smallCold.p95), 'budget <= 8000 us');
	row('a  same, warm caches p50', us(P.smallWarm.p50), '');
	row('b  10k x 4 KiB sequential reads', P.seqRead.mbps + ' MB/s', 'budget >= 50 MB/s');
	row('b  bridge calls / bytes per call', P.seqRead.bridgeCalls + ' / ' + P.seqRead.bytesPerCall + ' B',
		'read-ahead ' + P.seqRead.readahead + ' B');
	{
		const w = P.lsR.treeWalk || {};
		const one = P.lsR.lsOneDir || {};
		const all = P.lsR.wholeGuest || {};
		row('c  tree walk 2000 entries, guest wall', w.wallMs + ' ms', 'bridge ' + w.bridgeMs + ' ms, budget <= 100');
		row('c  tree walk bridge calls / entries', w.bridgeCalls + ' / ' + P.lsR.entries,
			P.lsR.callsPerEntry + ' per entry (lstat cache)');
		row('c  tree walk listings / lstat cache hits', w.lists + ' / ' + w.statHits, 'one listing per directory');
		row('c  ls -l of one 100-entry dir', one.wallMs + ' ms, ' + one.bridgeCalls + ' calls', 'budget <= 4 calls');
		row('c  whole guest run', all.wallMs + ' ms, ' + all.bridgeCalls + ' calls, ' + all.bridgeMs + ' ms in bridge', '');
	}
	row('d  64 MiB write', P.bigWrite.ms + ' ms = ' + P.bigWrite.mbps + ' MB/s', P.bigWrite.bridgeCalls + ' calls');
	row('d  64 MiB read back', P.bigRead.ms + ' ms = ' + P.bigRead.mbps + ' MB/s', P.bigRead.same ? 'sha256 matches' : 'MISMATCH');
	row('e  idle bridge traffic (400 ms)', P.idle.calls + ' calls / ' + P.idle.requests + ' requests', 'budget == 0');
	row('f  lstat  mounted p50/p95', P.latency.hostLstat.p50 + ' / ' + P.latency.hostLstat.p95 + ' us',
		'image ' + P.latency.imageLstat.p50 + ' / ' + P.latency.imageLstat.p95 + ' us');
	row('f  open   mounted p50/p95', P.latency.hostOpen.p50 + ' / ' + P.latency.hostOpen.p95 + ' us',
		'image ' + P.latency.imageOpen.p50 + ' / ' + P.latency.imageOpen.p95 + ' us');
	row('f  getdents64 mounted p50/p95', P.latency.hostGetdents.p50 + ' / ' + P.latency.hostGetdents.p95 + ' us',
		'image ' + P.latency.imageGetdents.p50 + ' / ' + P.latency.imageGetdents.p95 + ' us');
	row('f  lstat warm (cached listing) p50', P.latency.hostLstatWarm.p50 + ' us',
		'image ' + P.latency.imageLstatWarm.p50 + ' us, 0 bridge calls');
}
if (failures.length) {
	console.error('FAIL: node host-directory mount (' + failures.length + '):');
	for (const f of failures) console.error('  - ' + f);
	if (basic.out) {
		console.error('--- guest transcript tail ---');
		console.error(stripAnsi(basic.out).split('\n').slice(-60).join('\n'));
	}
	process.exit(1);
}
/* Leave no /tmp litter behind on success. */
for (const r of [basic.tmpRoot, nomove.tmpRoot, mp.tmpRoot, pf.tmpRoot]) {
	if (r) fs.rmSync(r, { recursive: true, force: true });
}
console.log('PASS: node host-directory mount (File System Access bridge)');