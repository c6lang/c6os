#!/usr/bin/env node
/*
 * check-isatty-node.mjs — "isatty(3) is an ioctl, and only a terminal answers
 * it".
 *
 * THE BUG THIS PINS (user report, 2026-12-09)
 *   In the /2 container `sh -c 'test -t 1; echo C=$?' > /tmp/t1` printed C=0
 *   and `[ -t 1 ]` was true everywhere -- a regular file, a pipe, /dev/null and
 *   a closed descriptor included -- while `docker run --rm alpine:3.22-uya`
 *   prints 1.  `ls / > file` laid its names out in terminal-width columns for
 *   the same reason.  A previous report guessed the guest never issued the
 *   probe ("a lift-time constant of the /2 guest's BusyBox"); the ioctl log
 *   disproved that: the probe arrives with request 0x5413 and the *host*
 *   answered it for every descriptor.
 *
 * WHY 0x5413 AND NOT TCGETS
 *   musl's isatty is 40 bytes and does not call tcgetattr:
 *
 *     isatty (ld-musl-x86_64.so.1, +0x6a1cf):
 *       6a1cf: 48 83 ec 18        sub    $0x18,%rsp
 *       6a1d3: 48 63 ff           movslq %edi,%rdi
 *       6a1d6: b8 10 00 00 00     mov    $0x10,%eax        ; SYS_ioctl
 *       6a1db: be 13 54 00 00     mov    $0x5413,%esi      ; TIOCGWINSZ
 *       6a1e0: 48 8d 54 24 08     lea    0x8(%rsp),%rdx    ; struct winsize
 *       6a1e5: 0f 05              syscall
 *       6a1e7: 48 89 c7           mov    %rax,%rdi
 *       6a1ea: e8 ab 80 fd ff     call   __syscall_ret
 *       6a1f3: 83 c0 01           add    $0x1,%eax         ; !rc
 *       6a1f6: c3                 ret
 *
 *   So a search for a TCGETS ioctl finds nothing even when isatty is asking:
 *   the request to watch is TIOCGWINSZ.
 *
 * THE FIX (two layers, both asserted here)
 *   web/adapter.mjs — the winsize fallback answered a synthesised geometry
 *   before asking the fd table; it now asks the kernel with TCGETS first and
 *   propagates its -ENOTTY/-EBADF.
 *   abi/wasm-linux/wasm_syscall.c6 — the kernel answered TIOCGWINSZ (and
 *   accepted TIOCSWINSZ) for file/pipe/socket objects too, "because early
 *   BusyBox isatty probing relies on it".  The probe is real, so the kernel now
 *   answers -ENOTTY for a non-terminal object, like Linux.
 *
 * WHAT IS ASSERTED
 *   A. the transcript of a shell script that runs the report's cases is
 *      byte-for-byte `docker run -t alpine:3.22-uya sh -c '<same>'` (the page
 *      console is a terminal, so -t is the honest reference; CR is normalised
 *      because a plain transcript has no ONLCR);
 *   B. the descriptor-level answer, through the same `linux.syscall` closure
 *      the container's lifted BusyBox uses: isatty == (ioctl(fd, TIOCGWINSZ,
 *      &ws) == 0) is true for the console's 0/1/2 and false with -ENOTTY for a
 *      regular file, /dev/null and a pipe end, -EBADF for a closed one;
 *   C. the kernel ABI agrees when called directly (`linux_syscall`), the same
 *      rows the direct backend links a guest to.
 *
 * Usage:
 *   node web/x64-alpine/tests/check-isatty-node.mjs
 *   CONTAINER=/path/image.c6img.gz C6OS=/path/c6os.wasm node ...
 *
 * Success ends with exactly:
 * PASS: /c6os/ isatty is the TIOCGWINSZ ioctl (only a terminal answers it)
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const CONTAINER = process.env.CONTAINER
	? path.resolve(process.env.CONTAINER)
	: path.join(PAGE, 'image', 'image-uya.c6img.gz');
const C6OS = process.env.C6OS
	? path.resolve(process.env.C6OS)
	: path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');

const TIOCGWINSZ = 0x5413;
const ENOTTY = -25;
const EBADF = -9;
const O_RDONLY = 0;
/* Syscall numbers are the x86-64 wire values the lifted guest passes. */
const SYS_open = 2;
const SYS_close = 3;
const SYS_ioctl = 16;

/* The report's script, plus the descriptor variants it did not name.  `-t 2`
 * keeps the console's third descriptor honest, `-t 7` is a closed one, and the
 * last two lines are the `ls` layout the same lie produced. */
const SCRIPT = [
	'[ -t 0 ]; echo A=$?',
	'[ -t 1 ]; echo B=$?',
	'[ -t 2 ]; echo C=$?',
	'test -t 1 > /tmp/o; echo D=$?',
	'test -t 0 < /etc/passwd; echo E=$?',
	'test -t 7; echo F=$?',
	'cat /etc/passwd | { test -t 0; echo G=$?; }',
	'ls / > /tmp/o2; cat /tmp/o2 | head -3',
].join('\n');

/* Captured from `docker run --rm -t alpine:3.22-uya sh -c "<SCRIPT>"`, CRLF
 * folded to LF (the reference run's pty applies ONLCR, a bare transcript does
 * not).  The no-`-t` reference differs only in A/B/C/G, which is the point:
 * there the container's stdin/stdout are pipes, here they are the console. */
const EXPECTED = [
	'A=0', 'B=0', 'C=0', 'D=1', 'E=1', 'F=1', 'G=1',
	'bin', 'dev', 'etc',
].join('\n') + '\n';

const checks = [];
const fail = [];
function want(label, got, expected) {
	const ok = Object.is(got, expected);
	checks.push({ label, ok });
	if (!ok) fail.push(`${label}: got ${JSON.stringify(got)}, ` +
		`want ${JSON.stringify(expected)}`);
	return ok;
}
function wantTrue(label, cond, detail) {
	const ok = !!cond;
	checks.push({ label, ok });
	if (!ok) fail.push(`${label}${detail ? ' (' + detail + ')' : ''}`);
	return ok;
}

const firmware = await import(
	pathToFileURL(path.join(PAGE, 'web', 'image-firmware.mjs')).href);
const { createRuntime } = await import(
	pathToFileURL(path.join(PAGE, 'web', 'adapter.mjs')).href);
const { ImageFs } = await import(
	pathToFileURL(path.join(PAGE, 'web', 'vfs.mjs')).href);

const parsed = firmware.parseFirmwareContainerAny(
	zlib.gunzipSync(fs.readFileSync(CONTAINER)));
const guest = firmware.firmwareGuestModule(parsed);
if (!guest || !guest.bytes) {
	console.error(`FAIL: ${CONTAINER} has no kind:"image" guest row`);
	process.exit(1);
}

/* A transcript sink, not a SabTty: this suite reads the guest's bytes, not the
 * page's grid, and a plain sink keeps the transcript free of CR translation. */
class ScriptedTty {
	constructor() { this.chunks = []; this.cols = 80; this.rows = 24; }
	write(bytes) {
		if (bytes && bytes.length) this.chunks.push(Buffer.from(bytes));
		return bytes ? bytes.length : 0;
	}
	output() { return Buffer.concat(this.chunks); }
}

async function boot(argv) {
	const fsObj = new ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
		modules: parsed.modules.size
			? { manifest: parsed.manifest, modules: parsed.modules } : undefined,
		fs: fsObj,
		tty,
		argv,
		envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
			'HOME=/root', 'TERM=dumb'],
		log: () => {},
	});
	return { rt, tty };
}

/* ---- A. the report's transcript, byte for byte ------------------------- */
{
	const { rt, tty } = await boot(['/bin/sh', '-c', SCRIPT]);
	const result = rt.run();
	const got = tty.output().toString('utf8').replace(/\r\n/g, '\n');
	console.log(`[isatty] guest exit=${result.exitCode}, transcript:\n` +
		got.replace(/^/gm, '  | '));
	want('the shell exits 0', result.exitCode, 0);
	want('the transcript is the docker -t one', got, EXPECTED);
}

/* ---- B. the descriptor-level answer through linux.syscall -------------- */
{
	const { rt } = await boot(['/bin/sh', '-c', 'true']);
	rt.currentProc = rt._initialProcess;
	if (rt.kernel && rt.kernel.exports.wasm_proc_select) {
		rt.kernel.exports.wasm_proc_select(0);
	}
	const bytes = () => new Uint8Array(rt.guestMemory.buffer);
	const view = () => new DataView(rt.guestMemory.buffer);
	const call = (nr, ...a) => Number(rt._guestDispatch(
		BigInt(nr), ...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))));
	/* The guest has its own linear memory (the adapter translates pointers
	 * across the soft-MMU window), so these scratch slots live at the top of
	 * the *guest's* memory, where the lifted guest's stack would be. */
	const gsize = rt.guestMemory.buffer.byteLength;
	const G_PATH = gsize - 8192;
	const G_WS = gsize - 4096;
	const cstr = (p) => {
		const b = new TextEncoder().encode(p + '\0');
		bytes().set(b, G_PATH);
		return G_PATH;
	};
	/* isatty(3), exactly as musl spells it: the ioctl result, not the buffer. */
	const isatty = (fd) => call(SYS_ioctl, fd, TIOCGWINSZ, G_WS) === 0;

	for (const fd of [0, 1, 2]) {
		view().setUint32(G_WS, 0, true);
		want(`isatty(${fd}) is true on the console`, isatty(fd), true);
		wantTrue(`console fd ${fd} fills a real winsize`,
			view().getUint16(G_WS + 2, true) > 0,
			'cols=' + view().getUint16(G_WS + 2, true));
	}

	const fileFd = call(SYS_open, cstr('/etc/passwd'), O_RDONLY, 0);
	wantTrue('open("/etc/passwd") returns a descriptor', fileFd >= 3,
		'fd=' + fileFd);
	want('isatty(regular file) is false', isatty(fileFd), false);
	want('ioctl(fd, TIOCGWINSZ) on a regular file is -ENOTTY',
		call(SYS_ioctl, fileFd, TIOCGWINSZ, G_WS), ENOTTY);

	const nullFd = call(SYS_open, cstr('/dev/null'), O_RDONLY, 0);
	wantTrue('open("/dev/null") returns a descriptor', nullFd >= 3,
		'fd=' + nullFd);
	want('isatty(/dev/null) is false', isatty(nullFd), false);
	want('ioctl(fd, TIOCGWINSZ) on /dev/null is -ENOTTY',
		call(SYS_ioctl, nullFd, TIOCGWINSZ, G_WS), ENOTTY);

	/* A pipe end is the report's `cat /etc/passwd | test -t 0`; the
	 * transcript's G line is that case end to end through the lifted BusyBox
	 * (pipe(2)'s own guest pointer is not translated by this harness, so the
	 * descriptor is not opened here).

	/* A closed descriptor answers -EBADF, not a winsize. */
	want('close(file)', call(SYS_close, fileFd), 0);
	want('isatty(closed fd) is false', isatty(fileFd), false);
	want('ioctl(fd, TIOCGWINSZ) on a closed fd is -EBADF',
		call(SYS_ioctl, fileFd, TIOCGWINSZ, G_WS), EBADF);

	/* TIOCSWINSZ must not accept a non-terminal either (Linux: -ENOTTY). */
	const swFd = call(SYS_open, cstr('/etc/passwd'), O_RDONLY, 0);
	view().setUint16(G_WS, 25, true);
	view().setUint16(G_WS + 2, 81, true);
	want('ioctl(TIOCSWINSZ) on a regular file is -ENOTTY',
		call(SYS_ioctl, swFd, 0x5414, G_WS), ENOTTY);
	want('close(sw file)', call(SYS_close, swFd), 0);

	/* The console is still a terminal: TIOCSWINSZ is accepted and TIOCGWINSZ
	 * keeps answering the *page's* geometry (80x24 here) -- the page owns the
	 * console size, and the kernel's own per-guest round-trip is pinned by
	 * check-winsize-node.mjs. */
	want('the console accepts TIOCSWINSZ', call(SYS_ioctl, 0, 0x5414, G_WS), 0);
	view().setUint32(G_WS, 0, true);
	want('the console still answers TIOCGWINSZ',
		call(SYS_ioctl, 0, TIOCGWINSZ, G_WS), 0);
	want('and it is the page geometry, not a file answer',
		`${view().getUint16(G_WS, true)}x${view().getUint16(G_WS + 2, true)}`,
		'24x80');
}

/* ---- C. the kernel ABI, called directly (the direct backend's rows) ---- */
{
	const { rt } = await boot(['/bin/sh', '-c', 'true']);
	rt.currentProc = rt._initialProcess;
	if (rt.kernel && rt.kernel.exports.wasm_proc_select) {
		rt.kernel.exports.wasm_proc_select(0);
	}
	const kern = (nr, ...a) => Number(BigInt.asIntN(64, BigInt(
		rt.kernel.exports.linux_syscall(BigInt(nr),
			...[0, 1, 2, 3, 4, 5].map((i) => BigInt(a[i] ?? 0))))));
	const K_WS = 0x1ffff8;
	const kview = () => new DataView(rt.kernelMemory.buffer);
	kview().setUint32(K_WS, 0, true);
	want('kernel linux_syscall(ioctl, 0, TIOCGWINSZ) succeeds',
		kern(SYS_ioctl, 0, TIOCGWINSZ, K_WS), 0);
	/* The kernel's own fd table for this process: 0/1/2 are the console, so a
	 * descriptor the adapter opened as a host file must be -ENOTTY.  Obtain it
	 * through the same bridge the guest uses, then ask the kernel export. */
	const gsize = rt.guestMemory.buffer.byteLength;
	const K_PATH = gsize - 8192;                  /* guest-side path bytes */
	new Uint8Array(rt.guestMemory.buffer).set(
		new TextEncoder().encode('/etc/passwd\0'), K_PATH);
	const kfd = Number(rt._guestDispatch(BigInt(SYS_open),
		BigInt(K_PATH), ...[0, 1, 2, 3, 4].map(() => BigInt(0))));
	wantTrue('kernel-side open("/etc/passwd") returns a descriptor', kfd >= 3,
		'fd=' + kfd);
	want('kernel TIOCGWINSZ on a regular file is -ENOTTY',
		kern(SYS_ioctl, kfd, TIOCGWINSZ, K_WS), ENOTTY);
	want('kernel TIOCSWINSZ on a regular file is -ENOTTY',
		kern(SYS_ioctl, kfd, 0x5414, K_WS), ENOTTY);
}

/* ---- report ------------------------------------------------------------ */
const passed = checks.filter((c) => c.ok).length;
if (fail.length) {
	for (const line of fail) console.error('FAIL ' + line);
	console.error(`FAIL: ${passed}/${checks.length} checks passed`);
	process.exit(1);
}
console.log(`[isatty] ${passed}/${checks.length} checks passed`);
console.log('PASS: /c6os/ isatty is the TIOCGWINSZ ioctl ' +
	'(only a terminal answers it)');
process.exit(0);
