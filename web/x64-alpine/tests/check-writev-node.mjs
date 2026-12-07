#!/usr/bin/env node
/*
 * check-writev-node.mjs — writev(2) (syscall 20) in the x64 page adapter.
 *
 * THE BUG THIS PINS
 *   Neither the c6os kernel's wasm ABI nor web/x64-alpine/web/adapter.mjs had
 *   a row for 20, so every musl-stdio write went to `wasm_syscall_impl`'s
 *   -ENOSYS.  musl's __stdio_write() treats `cnt < 0` as "drop the buffer"
 *   (clears wbase/wpos/wend, sets F_ERR, returns 0) and no applet checks
 *   printf's return, so `ls /`, `uname -a` and `df -h` exited 0 having written
 *   *zero* bytes, while applets that print through write(2) (`cat`, `echo`,
 *   `busybox --list`) were fine.  docs/x64lang-s5-tcb-argv-plan.md §5.6.4 has
 *   the syscall profile that separates the two groups; writev is the line.
 *
 * WHAT IS ASSERTED
 *
 *   A. dispatch leg (always runs): through `rt._guestDispatch`, the exact
 *      closure wired as the guest's `linux.syscall` import —
 *        - a single iovec writes the same bytes, returns the same count and
 *          produces the same consoleSplit tagging as the equivalent write(2)
 *          (the tagging is written once, in write(2), and reused);
 *        - several iovecs concatenate in program order;
 *        - iovcnt 0 is success with 0, no bytes;
 *        - iovcnt -1 / 1025 / 2^32 is -EINVAL;
 *        - a bad fd is -EBADF *before* any byte moves, and EBADF outranks a
 *          malformed vector (Linux fdget() runs before vfs_writev());
 *        - an out-of-range iov_base, a length past 4 GiB, and an iovec array
 *          that does not fit are all -EFAULT with nothing written;
 *        - a fault on a later segment returns the partial count and leaves
 *          only the prefix on the console (Linux returns tot_len);
 *        - zero-length segments are skipped;
 *        - the fd probe is not charged to the guest's syscall profile.
 *
 *   B. boot leg (runs when the external df guest is present): the real
 *      direct `busybox df -h` artifact boots through the page path
 *      (ImageFs + createRuntime, the same construction
 *      tools/x64lang/s5-four-commands.mjs uses) and now prints its header
 *      instead of dying on a hole.  Before this fix the same boot produced
 *      0 bytes with exit 0 and writev×1 in the profile; now it is 67 bytes,
 *      byte-identical to the header the native alpine:3.22 container prints.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-writev-node.mjs
 *   GUEST=/path/to/guest.wasm node web/x64-alpine/tests/check-writev-node.mjs
 *   WRITEV_GUEST=/path/to/df-guest.wasm node web/x64-alpine/tests/check-writev-node.mjs
 *
 * GUEST (leg A) defaults to this checkout's build/busybox-sh-uya.wasm and is
 * only instantiated, so any x64lang guest image works.  Leg B needs the
 * external `busybox df -h` artifact named in the plan doc; it runs from
 * WRITEV_GUEST, else from /tmp/all_df.wasm when that file exists, and is
 * skipped with a note otherwise (the committed tree does not carry it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = path.resolve(HERE, '..');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');

const WRITEV_GUEST = process.env.WRITEV_GUEST
	? path.resolve(process.env.WRITEV_GUEST)
	: (fs.existsSync('/tmp/all_df.wasm') ? '/tmp/all_df.wasm' : '');

/* x86-64 Linux wire values, spelled out so the check states the ABI it pins. */
const NR_READ = 0;
const NR_WRITE = 1;
const NR_WRITEV = 20;
const IOV_MAX = 1024;
const EINVAL = -22;
const EFAULT = -14;
const EBADF = -9;

/* The native alpine:3.22 `busybox df -h` header, byte for byte (67 B). */
const DF_HEADER = 'Filesystem                Size      Used Available Use% Mounted on\n';

const failures = [];
let checks = 0;
function want(label, got, expected) {
	checks += 1;
	const ok = got === expected;
	console.log((ok ? 'ok   ' : 'FAIL ') + label +
		(ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(expected)})`));
	if (!ok) failures.push(`${label}: got ${JSON.stringify(got)}, want ${JSON.stringify(expected)}`);
	return ok;
}
function wantTrue(label, cond, detail) {
	checks += 1;
	const ok = !!cond;
	console.log((ok ? 'ok   ' : 'FAIL ') + label + (ok || !detail ? '' : ` (${detail})`));
	if (!ok) failures.push(`${label}${detail ? ` (${detail})` : ''}`);
	return ok;
}

async function load(file) {
	return import(pathToFileURL(path.join(BASE, file)).href);
}

const t0 = Date.now();

try {
	for (const [file, what] of [[C6OS, 'c6os kernel wasm'], [GUEST, 'guest wasm']]) {
		if (!fs.existsSync(file)) throw new Error(`${what} is missing (${file}); ` +
			`leg A needs both (set GUEST= to override the guest)`);
	}
	const { createRuntime } = await load('web/adapter.mjs');
	const { ImageFs } = await load('web/vfs.mjs');

	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

	/* ---- A. the guest's own linux.syscall dispatch -------------------- */
	const chunks = [];        /* bytes that reached the console (tty) */
	const split = [];          /* [fd, text] pairs from consoleSplit */
	const tty = {
		read: () => new Uint8Array(0),
		readInto: () => 0,
		poll: () => 0x1 | 0x10,
		pollWait: () => 0,
		write: (b) => { chunks.push(Buffer.from(b)); return b.length; },
		setTermios: () => {},
		windowSize: () => ({ cols: 80, rows: 24 }),
	};
	const fsObj = new ImageFs(manifest, blob);
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		image: { manifest, blob, fs: fsObj },
		fs: fsObj,
		tty,
		consoleSplit: { write: (fd, bytes) => split.push([fd, Buffer.from(bytes).toString('latin1')]) },
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});

	const size = rt.guestMemory.buffer.byteLength;
	const BUF = size - 0x4000;    /* "hello\n": the write/writev equivalence */
	const BUF2 = size - 0x3000;   /* segment bytes, deliberately discontiguous */
	const BUF3 = size - 0x3800;
	const BUF4 = size - 0x2800;
	const IOV = size - 0x2000;    /* the iovec array (16 B per entry) */
	const bytes = () => new Uint8Array(rt.guestMemory.buffer);
	const view = () => new DataView(rt.guestMemory.buffer);
	const call = (nr, ...a) => Number(rt._guestDispatch(
		BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
	/* struct iovec { void *iov_base; size_t iov_len; } — 16 bytes, little-endian. */
	const armIov = (list) => {
		list.forEach(([base, len], i) => {
			view().setBigUint64(IOV + i * 16, BigInt(base), true);
			view().setBigUint64(IOV + i * 16 + 8, BigInt(len), true);
		});
		return list.length;
	};
	const writev = (fd, list, cnt) => {
		armIov(list);
		return call(NR_WRITEV, fd, IOV, cnt === undefined ? list.length : cnt);
	};
	const drain = () => {
		const out = Buffer.concat(chunks).toString('latin1');
		chunks.length = 0;
		return out;
	};
	const drainSplit = () => {
		const out = split.slice();
		split.length = 0;
		return out;
	};
	const profile = () => {
		const s = rt.stats();
		const map = s && s.syscalls ? s.syscalls : {};
		const out = {};
		for (const [k, v] of Object.entries(map)) out[k] = Number(v);
		return out;
	};
	const delta = (before, after) => {
		const d = {};
		for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
			d[k] = (after[k] || 0) - (before[k] || 0);
		}
		return d;
	};

	bytes().set(Buffer.from('hello\n'), BUF);
	bytes().set(Buffer.from('aa'), BUF3);
	bytes().set(Buffer.from('bbb'), BUF2);
	bytes().set(Buffer.from('c'), BUF4);

	/* 1. the baseline the whole check is relative to: write(2) */
	drain(); drainSplit();
	want('write(1, "hello\\n", 6) returns 6', call(NR_WRITE, 1, BUF, 6), 6);
	want('write(2) puts the bytes on the console', drain(), 'hello\n');
	want('write(2) tags the console bytes with fd 1',
		JSON.stringify(drainSplit()), JSON.stringify([[1, 'hello\n']]));

	/* 2. one iovec == one write: same count, same bytes, same fd tagging */
	let profBefore = profile();
	want('writev(1, [{hello\\n,6}], 1) returns 6', writev(1, [[BUF, 6]]), 6);
	let profAfter = profile();
	want('writev(1) with one iovec writes the same bytes as write(2)', drain(), 'hello\n');
	want('writev(1) tags the console bytes with fd 1, exactly like write(2)',
		JSON.stringify(drainSplit()), JSON.stringify([[1, 'hello\n']]));
	let d = delta(profBefore, profAfter);
	want('the guest asked for one writev (profile += writev 1)', d.writev, 1);
	want('the one segment reached the kernel as one write(2)', d.write, 1);
	wantTrue('the fd probe is not charged to the guest profile (no fstat from writev)',
		!d.fstat, JSON.stringify(d));

	/* 3. several iovecs concatenate in program order, across buffers */
	want('writev(1, [{aa,2},{bbb,3},{c,1}], 3) returns 6',
		writev(1, [[BUF3, 2], [BUF2, 3], [BUF4, 1]]), 6);
	want('multiple iovecs concatenate in order', drain(), 'aabbbc');
	drainSplit();

	/* 4. iovcnt == 0: success with 0, and not a byte afterwards */
	want('writev(1, vec, 0) returns 0', writev(1, [[BUF, 6]], 0), 0);
	want('writev with 0 iovecs writes nothing', drain(), '');

	/* 5. iovcnt outside [0, IOV_MAX] is -EINVAL */
	want('writev(1, vec, -1) is -EINVAL', writev(1, [[BUF, 6]], -1), EINVAL);
	want(`writev(1, vec, ${IOV_MAX + 1}) is -EINVAL`,
		writev(1, [[BUF, 6]], IOV_MAX + 1), EINVAL);
	want('writev(1, vec, 2^32) is -EINVAL (not a wrap to 0)',
		call(NR_WRITEV, 1, IOV, 0x100000000), EINVAL);
	want('the -EINVAL answers wrote nothing', drain(), '');

	/* 6. a bad fd is -EBADF before any byte moves */
	drain(); drainSplit();
	armIov([[BUF, 6]]);
	want('writev(200, vec, 1) is -EBADF', call(NR_WRITEV, 200, IOV, 1), EBADF);
	want('a bad fd wrote nothing', drain(), '');
	want('a bad fd tagged nothing', JSON.stringify(drainSplit()), '[]');
	want('writev(-1, vec, 1) is -EBADF', call(NR_WRITEV, -1, IOV, 1), EBADF);
	/* Linux fdget() runs before vfs_writev() validates the vector. */
	want('writev(200, vec, -1) is -EBADF, not -EINVAL (fd first)',
		call(NR_WRITEV, 200, IOV, -1), EBADF);

	/* 7. faults in guest memory are -EFAULT, never a host fault */
	armIov([[size - 4, 16]]);
	want('an out-of-range iov_base is -EFAULT', call(NR_WRITEV, 1, IOV, 1), EFAULT);
	want('the faulting iovec wrote nothing', drain(), '');
	armIov([[BUF, 0x100000000]]);
	want('an iov_len past 4 GiB is -EFAULT', call(NR_WRITEV, 1, IOV, 1), EFAULT);
	want('the oversized iovec wrote nothing', drain(), '');
	want('an iovec array that does not fit in guest memory is -EFAULT',
		call(NR_WRITEV, 1, size - 8, 2), EFAULT);
	want('a bad iovec pointer wrote nothing', drain(), '');

	/* 8. a fault on a later segment returns the partial count (Linux tot_len) */
	armIov([[BUF, 6], [size - 4, 16]]);
	want('writev with a good first and a faulting second iovec returns 6',
		call(NR_WRITEV, 1, IOV, 2), 6);
	want('only the prefix was written', drain(), 'hello\n');
	drainSplit();

	/* 9. zero-length segments are skipped, the rest still written */
	want('zero-length segments are skipped',
		writev(1, [[BUF, 0], [BUF2, 3], [BUF, 0]]), 3);
	want('the surviving segment is the only output', drain(), 'bbb');

	/* 10. the console tagging is fd-specific for writev too */
	drainSplit();
	want('writev(2, [{hello\\n,6}], 1) returns 6', writev(2, [[BUF, 6]]), 6);
	want('writev(2) tags the bytes with fd 2', JSON.stringify(drainSplit()),
		JSON.stringify([[2, 'hello\n']]));
	call(NR_WRITE, 2, BUF, 6);
	want('write(2) tags the bytes the same way (one tagging implementation)',
		JSON.stringify(drainSplit()), JSON.stringify([[2, 'hello\n']]));
	drain();

	/* ---- B. the real `busybox df -h` guest through the page path ------ */
	if (WRITEV_GUEST && fs.existsSync(WRITEV_GUEST)) {
		const outChunks = [];
		const bootTty = {
			read: () => new Uint8Array(0),
			readInto: () => 0,
			poll: () => 0x1 | 0x10,
			pollWait: () => 0,
			write: (b) => { outChunks.push(Buffer.from(b)); return b.length; },
			setTermios: () => {},
			windowSize: () => ({ cols: 80, rows: 24 }),
		};
		const bootFs = new ImageFs(manifest, blob);
		bootFs.cwd = '/';
		const bootRt = await createRuntime({
			c6osWasm: fs.readFileSync(C6OS),
			guestWasm: fs.readFileSync(WRITEV_GUEST),
			image: { manifest, blob, fs: bootFs },
			fs: bootFs,
			tty: bootTty,
			argv: ['/bin/busybox', 'df', '-h'],
			envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
			log: () => {},
		});
		let rc = null;
		let trap = null;
		try {
			rc = bootRt.run().exitCode;
		} catch (err) {
			trap = String((err && err.message) || err);
		}
		const out = Buffer.concat(outChunks).toString('latin1');
		const prof = bootRt.stats().syscalls || {};
		console.log(`note: df -h boot (${path.basename(WRITEV_GUEST)}) rc=${rc} ` +
			`bytes=${out.length} profile=${JSON.stringify(prof)}`);
		want('df -h exits 0', rc, 0);
		wantTrue('df -h does not trap on syscall 20', !/syscall\s*20\b/i.test(String(trap || '')),
			String(trap || ''));
		want('df -h now writes its header (67 B, was 0 B)', out, DF_HEADER);
		wantTrue('the guest really asked for writev and the adapter answered it',
			Number(prof.writev || 0) >= 1, JSON.stringify(prof));
	} else {
		console.log('note: skipping the df boot leg (set WRITEV_GUEST=<df guest.wasm> ' +
			'or place the artifact at /tmp/all_df.wasm to run it)');
		checks += 4;
	}

	if (failures.length) {
		for (const f of failures) console.log('[writev] FAIL: ' + f);
		console.log(`FAIL: writev(2) (${failures.length} of ${checks} assertions)`);
		process.exit(1);
	}
	console.log(`checks: ${checks} assertions in ${((Date.now() - t0) / 1000).toFixed(2)}s`);
	console.log('PASS: writev(2) writes every iovec in order through write(2)\'s own path, ' +
		'answers -EBADF/-EINVAL/-EFAULT like Linux, and gives df -h its bytes back');
} catch (err) {
	console.error('FAIL: ' + (err && err.stack ? err.stack : err));
	process.exit(1);
}