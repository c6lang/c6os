#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
/*
 * c6os-arch-node.mjs — the Node end of the c6os arch layer (contract v1).
 *
 * This module is the reference *Node* boot of c6os: it instantiates the
 * committed wasm kernel (`web/x64-alpine/c6os/build/wasm-load/c6os.wasm`) and
 * the Alpine BusyBox guest lifted by x64lang
 * (`web/x64-alpine/build/busybox-sh-uya.wasm`) through the *same*
 * `web/x64-alpine/web/adapter.mjs` the page Worker uses, runs a real command
 * and returns the evidence the c6os-linux-abi (`linux.syscall`) path produced.
 *
 * What lives here and what does not:
 *
 *   host bindings  MemoryTty (scripted tty) + loadImage (VFS image) — moved
 *                  here from tests/x4d/node-host.mjs so there is one source;
 *                  the x4d tests re-export from this file.
 *   boot           adapter.createRuntime() + rt.run(); nothing is faked.
 *   isolation      a boot runs in a *worker thread* by default.  rt.run() is
 *                  synchronous wasm, so a guest spinning in wasm cannot be
 *                  interrupted on the caller's thread: a timer could never
 *                  fire.  The worker boundary is what makes `timeoutMs` real
 *                  (worker.terminate() stops the boot even mid-loop).  Pass
 *                  `{ inProcess: true }` (or `timeoutMs: 0`) for the old
 *                  inline behaviour — then nobody can bound a hung guest.
 *   network        Node has no Worker/relay bridge here, so createNet()
 *                  returns null and every socket import stays an honest
 *                  -ENOSYS in adapter.mjs.  capabilities.net is false; this
 *                  is a boundary, not a TODO with a hidden switch.
 *
 * CLI (the module is also its own entry point):
 *
 *   node tools/c6os-arch/c6os-arch-node.mjs --describe
 *   node tools/c6os-arch/c6os-arch-node.mjs --plan
 *   node tools/c6os-arch/c6os-arch-node.mjs --run [--json] [--guest=…]
 *        [--kernel=…] [--image-dir=…] [--argv='["busybox","sh","-c",…]']
 *        [--input=…] [--timeout-ms=…] [--marker=…] [--save-log=…]
 *        [--quiet] [--in-process]
 *
 * Evidence shape: docs/c6os-arch.md §3.4.  `ran:true` requires a marker the
 * guest really printed (a boot with no guest output is `ran:false`, never a
 * polite success); `reason` is present whenever `ran`/`ok` is false.
 *
 * Two honest notes about that evidence:
 *
 *   the marker  the wasm-load kernel prints no banner of its own (it has no
 *               console init; port/wasm only forwards c6_wasm_write), so the
 *               §3.4 marker here is the guest's own output — and the guest
 *               cannot reach the host except through c6os's write path.  The
 *               `kernel-write` check records the c6_wasm_write calls/bytes the
 *               marker arrived on, so "c6os carried these bytes" is a check,
 *               not a claim.  docs/c6os-arch.md §4.2 says exactly this for the
 *               Node end: "boot.markers 含客机命令输出".
 *   timeoutMs   rt.run() is synchronous wasm, so the §3.3 timeout is
 *               implemented as a race between the isolated boot thread and a
 *               timer, not as a Promise.race around an inline call that could
 *               never yield to that timer.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { ImageFs } from '../../web/x64-alpine/web/vfs.mjs';
import { MountedFs } from '../../web/x64-alpine/web/hostdir-mount.mjs';

export const id = 'c6os-arch-node';
export const contract = 1;
/* Module-level `kind` is part of the contract surface (c6os-arch-contract.mjs
 * EKIND checks it before it ever calls describe()), so it is exported next to
 * the id rather than only living inside the descriptor. */
export const kind = 'wasm-host';

/* The repository root, derived from this file's own location:
 * tools/c6os-arch/c6os-arch-node.mjs -> ../../ = <repo>/. */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const ADAPTER_URL = new URL('../../web/x64-alpine/web/adapter.mjs', import.meta.url);

const DEFAULT_IMAGE_DIR = 'web/x64-alpine/image';
const DEFAULT_GUEST = 'web/x64-alpine/build/busybox-sh-uya.wasm';
const DEFAULT_KERNEL = 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm';
const DEFAULT_ARGV = ['busybox', 'sh', '-c', 'echo c6os-arch-node; ls /; exit'];
const DEFAULT_ENVP = ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'];
/* The default argv echoes this token; its presence in the guest output is the
 * proof that the guest's write(2) really came back through the kernel. */
const DEFAULT_MARKER = 'c6os-arch-node';
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_OUTPUT_BYTES = 8192;
const MAX_LOG_LINES = 20000;
/* Sanity floors, not expectations: a real wasm kernel/guest is far above
 * 64 KiB (the shipped kernel is 556,732 B, the guest 11,346,777 B) and the
 * image blob is 8,297,278 B.  plan() uses them to report a truncated artifact
 * instead of quietly booting garbage. */
const MIN_WASM_BYTES = 65536;
const MIN_BLOB_BYTES = 65536;
const MIN_MANIFEST_BYTES = 2;

/* The worker protocol tag: a worker of this very module with this tag in its
 * workerData performs one boot and posts the evidence back.  The tag is a
 * string so a __proto__-style key can never be mistaken for it. */
const WORKER_TAG = 'c6os-arch-node.boot';

/* The `kernel/*.c6` sources really compiled into the shipped wasm kernel.
 *
 * docs/c6os-arch.md §5 says the wasm ends list "kernel/*.c6 与 port/wasm/abi
 * 源"; the truthful list is the Makefile rule that builds
 * `$(WASM_LOAD_BUILD)/c6os.wasm` (WASM_LOAD_SRCS = WASM_SRCS minus the P2
 * app hook plus the P3 load hook), and docs/PROVENANCE.md records exactly
 * "this repository: kernel/, port/wasm/, abi/wasm-linux/,
 * tests/wasm/wasm_load_main.c6" for artifact id `kernel-c6os-wasm`
 * (556,732 B, sha256 a6f943da…).
 *
 * The artifact is a *committed product*: docs/c6os-arch.md §5 explicitly does
 * not promise re-building the page kernel on this host (the c6c version line
 * differs), so this list states what the artifact was built from and the
 * evidence carries the artifact's own sha256 next to it.  Do not add files
 * here that the shipped module does not contain. */
const KERNEL_SOURCES = Object.freeze([
	'kernel/tick.c6',
	'port/wasm/port_wasm.c6',
	'port/wasm/c6os_wasm.c6',
	'abi/wasm-linux/wasm_syscall.c6',
	'abi/wasm-linux/wasm_linux_abi.c6',
	'tests/wasm/wasm_load_main.c6',
]);

/* ------------------------------------------------------------------------- *
 * Host bindings: image loading + the scripted TTY.
 *
 * Moved verbatim from tests/x4d/node-host.mjs (whose header stays useful);
 * that file now re-exports from here, so this is the single source.
 * ------------------------------------------------------------------------- */

export function loadImage(dir) {
	const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(dir, manifest.blob || 'image.bin'));
	return { manifest, blob, fs: new ImageFs(manifest, blob) };
}

/**
 * Scripted TTY for the Node smoke.
 *
 * `input` is a byte sequence the "user typed"; reads return it in order and
 * then EOF.  Echo is done the way a canonical tty would: echoed bytes are
 * recorded in `echoBytes` and appended to `chunks` (the page shows them), but
 * they are NOT guest output — they never pass through c6os.
 *
 * `guestOutput()` filters `chunks` against `echoChunks` by *identity*, and
 * both arrays hold separate Buffer copies, so in practice it returns the same
 * bytes as `output()`.  That is the historical behaviour the x4d tests were
 * written against; it is kept byte-for-byte, quirk included.
 */
export class MemoryTty {
	constructor(options = {}) {
		this.chunks = [];
		this.echoChunks = [];
		this.echoBytes = 0;
		this.readBytes = 0;
		this.closed = false;
		this.input = options.input
			? (typeof options.input === 'string' ? Buffer.from(options.input, 'utf8') : Buffer.from(options.input))
			: Buffer.alloc(0);
		this.pos = 0;
		this.echo = options.echo !== false;
		this.termios = null;
	}

	read(max) {
		if (this.pos >= this.input.length) return new Uint8Array(0);
		const n = Math.min(max, this.input.length - this.pos);
		const out = this.input.subarray(this.pos, this.pos + n);
		this.pos += n;
		if (this.echo) {
			const echoed = Buffer.from(out);
			this.echoChunks.push(echoed);
			this.echoBytes += echoed.length;
			this.chunks.push(Buffer.from(echoed));
		}
		return new Uint8Array(out);
	}

	noteReadBytes(n) {
		this.readBytes += n;
	}

	write(bytes) {
		this.chunks.push(Buffer.from(bytes));
		return bytes.length;
	}

	setTermios(buf) {
		this.termios = Buffer.from(buf);
	}

	windowSize() {
		return { cols: 80, rows: 24 };
	}

	output() {
		return Buffer.concat(this.chunks);
	}

	guestOutput() {
		return Buffer.concat(this.chunks.filter((c) => !this.echoChunks.includes(c)));
	}
}

/**
 * The descriptor (docs/c6os-arch.md §3.2).  Pure: no disk I/O, no process.
 *
 * `options` is accepted so every arch module has the same call shape; nothing
 * in this descriptor depends on it today (the registry passes `{ root }`).
 */
export function describe(options = {}) {
	return {
		id,
		contract,
		kind,
		runtime: 'wasm32-unknown-unknown',
		entry: 'tools/c6os-arch/c6os-arch-node.mjs',
		portLayer: [
			'tools/c6os-arch/c6os-arch-node.mjs',
			'web/x64-alpine/web/adapter.mjs',
			'web/x64-alpine/web/vfs.mjs',
			'web/x64-alpine/web/hostdir-mount.mjs',
		],
		kernelSources: KERNEL_SOURCES.slice(),
		linuxAbi: {
			supported: true,
			entry: 'linux.syscall',
			guest: 'alpine-busybox',
			reason: '',
		},
		capabilities: {
			tty: true,
			fs: true,
			net: false,
			cache: false,
			clock: true,
			process: true,
			build: false,
		},
		requires: {
			tools: ['node'],
			artifacts: [
				DEFAULT_KERNEL,
				DEFAULT_GUEST,
				DEFAULT_IMAGE_DIR + '/manifest.json',
				DEFAULT_IMAGE_DIR + '/image.bin',
			],
		},
		notes: [
			'Boots the committed wasm kernel + the x64lang-lifted Alpine BusyBox ' +
				'guest through web/x64-alpine/web/adapter.mjs (the page Worker path).',
			'Node has no Worker/relay socket bridge: createNet() returns null and ' +
				'every socket import stays -ENOSYS in the adapter (net=false).',
			'cache/build are false: this end loads committed artifacts and does not ' +
				'rebuild the wasm kernel (docs/c6os-arch.md §5).',
			'run() boots in a worker thread by default so timeoutMs is enforceable ' +
				'(rt.run() is synchronous wasm); { inProcess: true } opts out.',
		],
	};
}

/* ------------------------------------------------------------------------- *
 * plan(): the boot as commands + the artifacts it needs.
 * ------------------------------------------------------------------------- */

export function plan(options = {}) {
	const opts = normalizeRunOptions(options);
	const manifestPath = joins(opts.imageDir, 'manifest.json');
	let blobName = 'image.bin';
	try {
		const manifest = JSON.parse(fs.readFileSync(artifactPath(opts.root, manifestPath), 'utf8'));
		blobName = String(manifest.blob || blobName);
	} catch { /* missing manifest: keep the build-image.mjs convention */ }
	const artifacts = [
		{ path: opts.kernel, minBytes: MIN_WASM_BYTES, optional: false },
		{ path: opts.guest, minBytes: MIN_WASM_BYTES, optional: false },
		{ path: manifestPath, minBytes: MIN_MANIFEST_BYTES, optional: false },
		{ path: joins(opts.imageDir, blobName), minBytes: MIN_BLOB_BYTES, optional: false },
	];
	const blockers = [];
	for (const artifact of artifacts) {
		let bytes = null;
		try {
			bytes = fs.statSync(artifactPath(opts.root, artifact.path)).size;
		} catch { /* reported below */ }
		if (bytes === null) {
			blockers.push({ code: 'ENOENT', reason: 'missing artifact: ' + artifact.path });
		} else if (bytes < artifact.minBytes) {
			blockers.push({
				code: 'ETRUNCATED',
				reason: artifact.path + ': ' + bytes + ' B < ' + artifact.minBytes + ' B',
			});
		}
	}
	return {
		arch: id,
		contract,
		steps: [
			{
				name: 'describe',
				cmd: 'node',
				args: ['tools/c6os-arch/c6os-arch-node.mjs', '--describe'],
				cwd: opts.root,
				writes: [],
			},
			{
				name: 'boot',
				cmd: 'node',
				args: cliArgs(opts),
				cwd: opts.root,
				writes: opts.saveLog ? [opts.saveLog] : [],
			},
		],
		artifacts,
		blockers,
	};
}

/* The CLI argv a `plan()` boot step would run (only non-default overrides are
 * spelled out, so the step stays readable). */
function cliArgs(opts) {
	const args = ['tools/c6os-arch/c6os-arch-node.mjs', '--run', '--json'];
	if (opts.guest !== DEFAULT_GUEST) args.push('--guest=' + opts.guest);
	if (opts.kernel !== DEFAULT_KERNEL) args.push('--kernel=' + opts.kernel);
	if (opts.imageDir !== DEFAULT_IMAGE_DIR) args.push('--image-dir=' + opts.imageDir);
	if (opts.argv.length !== DEFAULT_ARGV.length || opts.argv.some((v, i) => v !== DEFAULT_ARGV[i])) {
		args.push('--argv=' + JSON.stringify(opts.argv));
	}
	if (opts.timeoutMs !== DEFAULT_TIMEOUT_MS) args.push('--timeout-ms=' + opts.timeoutMs);
	if (opts.marker) args.push('--marker=' + opts.marker);
	if (opts.quiet) args.push('--quiet');
	return args;
}

/* ------------------------------------------------------------------------- *
 * createNodeArch(): the object form docs §4.2 asks for.
 * ------------------------------------------------------------------------- */

export function createNodeArch(options = {}) {
	const self = {
		id,
		imageDir: String(options.imageDir || DEFAULT_IMAGE_DIR),
		input: options.input != null ? options.input : '',
		echo: options.echo !== false,
		log: typeof options.log === 'function' ? options.log : null,
		describe: (describeOptions) => describe(describeOptions),
		createTty: ({ input = self.input, echo = self.echo } = {}) => new MemoryTty({ input, echo }),
		createFs: ({ imageDir = self.imageDir, mount = false } = {}) => {
			const image = loadImage(artifactPath(REPO_ROOT, imageDir));
			if (!mount) return image.fs;
			return new MountedFs(image.fs, { log: self.log || undefined });
		},
		/* Node has no synchronous net bridge to reach: the browser Worker is
		 * the only end with one.  null is the honest answer (see describe()). */
		createNet: () => null,
	};
	return self;
}

/* Module-level host factories, so a consumer that only has the module (the
 * contract's `wasm-host` check looks for createTty/createFs/createNet) can use
 * the same single source without constructing a full instance first. */
export function createTty(options = {}) {
	return new MemoryTty(options);
}

export function createFs(options = {}) {
	const imageDir = String(options.imageDir || DEFAULT_IMAGE_DIR);
	const image = loadImage(artifactPath(REPO_ROOT, imageDir));
	if (options.mount) return new MountedFs(image.fs, { log: options.log });
	return image.fs;
}

export function createNet() {
	return null;
}

/* ------------------------------------------------------------------------- *
 * run(): really boot c6os + the guest, and return evidence.
 * ------------------------------------------------------------------------- */

export async function run(options = {}) {
	const opts = normalizeRunOptions(options);
	const startedAt = Date.now();
	if (!isMainThread || opts.inProcess || opts.timeoutMs <= 0) {
		const booted = await bootOnce(opts);
		emitLog(opts, booted.logLines);
		saveLog(opts, booted.logLines);
		return booted.evidence;
	}
	const isolated = await runIsolated(opts, startedAt);
	emitLog(opts, isolated.logLines);
	saveLog(opts, isolated.logLines);
	return isolated.evidence;
}

/* One synchronous-but-awaited boot on the current thread.  Returns
 * `{ evidence, logLines }`; the log lines are kept out of the evidence
 * because they are host noise, not c6os output. */
async function bootOnce(opts) {
	const startedAt = Date.now();
	const logLines = [];
	const pushLog = (line) => {
		if (logLines.length < MAX_LOG_LINES) logLines.push(String(line));
	};
	const kernelPath = artifactPath(opts.root, opts.kernel);
	const guestPath = artifactPath(opts.root, opts.guest);
	const imagePath = artifactPath(opts.root, opts.imageDir);
	let kernelBytes;
	let guestBytes;
	let image;
	try {
		kernelBytes = fs.readFileSync(kernelPath);
		guestBytes = fs.readFileSync(guestPath);
		image = loadImage(imagePath);
	} catch (err) {
		/* A missing artifact is never a success: name the file, repo-relative,
		 * exactly as it appears in describe().requires.artifacts. */
		const reason = err && err.code === 'ENOENT'
			? 'ENOENT: ' + relativeTo(opts.root, err.path || '')
			: 'EARTIFACT: ' + ((err && err.message) || err);
		return { evidence: failureEvidence(opts, reason, startedAt), logLines };
	}
	const kernelSha = sha256Hex(kernelBytes);
	const guestSha = sha256Hex(guestBytes);
	const tty = new MemoryTty({ input: opts.input, echo: opts.echo });
	let runtime = null;
	let runResult = null;
	let stats = null;
	let failure = '';
	try {
		const adapter = await import(ADAPTER_URL.href);
		runtime = await adapter.createRuntime({
			c6osWasm: kernelBytes,
			guestWasm: guestBytes,
			tty,
			fs: image.fs,
			argv: opts.argv,
			envp: opts.envp,
			log: pushLog,
		});
		runResult = runtime.run();
	} catch (err) {
		failure = 'ERUNTIME: ' + ((err && (err.message || err)) || 'the boot threw');
	}
	if (runtime) {
		try {
			stats = runtime.stats();
		} catch { /* a torn-down runtime keeps the last counters */ }
	}
	const output = tty.output();
	const text = output.toString('utf8');
	const guestText = tty.guestOutput().toString('utf8');
	const exitCode = runResult && Number.isInteger(runResult.exitCode)
		? runResult.exitCode
		: (stats && Number.isInteger(stats.exitCode) ? stats.exitCode : null);
	const counters = {
		guestCalls: stats ? numberOr(stats.guestCalls, 0) : 0,
		kernelCalls: stats ? numberOr(stats.kernelCalls, 0) : 0,
		c6WriteCalls: stats ? numberOr(stats.c6WriteCalls, 0) : 0,
		c6WriteBytes: stats ? numberOr(stats.c6WriteBytes, 0) : 0,
		c6ReadCalls: stats ? numberOr(stats.c6ReadCalls, 0) : 0,
		c6ReadBytes: stats ? numberOr(stats.c6ReadBytes, 0) : 0,
		forkCount: stats ? numberOr(stats.forkCount, 0) : 0,
		execCount: stats ? numberOr(stats.execCount, 0) : 0,
		exitNr: stats && Number.isInteger(stats.exitNr) ? stats.exitNr : null,
		syscalls: stats && stats.syscalls ? stats.syscalls : {},
		traps: stats && Array.isArray(stats.traps) ? stats.traps.length : 0,
	};
	const plain = stripAnsi(guestText);
	const expected = opts.marker || (isDefaultArgv(opts.argv) ? DEFAULT_MARKER : '');
	const markers = [];
	let markerDetail;
	if (expected) {
		if (text.includes(expected)) markers.push(expected);
		markerDetail = 'expected ' + JSON.stringify(expected) + ': ' +
			(text.includes(expected) ? 'found' : 'not found');
	} else {
		const first = firstNonEmptyLine(plain);
		if (first) markers.push(first);
		markerDetail = first ? 'first output line ' + JSON.stringify(first) : 'guest output was empty';
	}
	for (const line of plain.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (/^\[c6os\]/.test(trimmed) && !markers.includes(trimmed)) markers.push(trimmed);
	}
	const lsLine = plain.split(/\r?\n/).find((line) => /\bbin\b/.test(line) && /\betc\b/.test(line)) || '';
	const linuxAbiUsed = counters.guestCalls > 0 && counters.kernelCalls > 0;
	const checks = [
		{
			name: 'kernel-sha256',
			ok: /^[0-9a-f]{64}$/.test(kernelSha),
			detail: kernelSha + ' (' + kernelBytes.length + ' B)',
		},
		{
			name: 'guest-sha256',
			ok: /^[0-9a-f]{64}$/.test(guestSha),
			detail: guestSha + ' (' + guestBytes.length + ' B)',
		},
		{ name: 'marker', ok: markers.length > 0, detail: markerDetail },
		{ name: 'exit-code', ok: exitCode === 0, detail: String(exitCode) },
		{
			name: 'linux.syscall',
			ok: linuxAbiUsed,
			detail: counters.guestCalls + ' guest calls / ' + counters.kernelCalls + ' kernel calls',
		},
		/* The kernel's own write path: bytes that reached the tty through
		 * c6_wasm_write(2), i.e. c6os printed them, not a static string here. */
		{
			name: 'kernel-write',
			ok: counters.c6WriteBytes > 0,
			detail: counters.c6WriteCalls + ' writes / ' + counters.c6WriteBytes + ' B',
		},
	];
	if (isDefaultArgv(opts.argv)) {
		checks.push({
			name: 'ls-root',
			ok: lsLine.length > 0,
			detail: lsLine || 'no `ls /` listing in the guest output',
		});
	}
	const ran = markers.length > 0 && !failure;
	const ok = ran && checks.every((check) => check.ok);
	let reason;
	if (failure) {
		reason = failure;
	} else if (!ran) {
		reason = expected
			? 'ENOMARKER: the guest did not print ' + JSON.stringify(expected) + '; ' + markerDetail
			: 'ENOMARKER: the guest produced no command output; ' + markerDetail;
	} else if (!ok) {
		const failed = checks.filter((check) => !check.ok);
		reason = 'ECHECK: ' + failed.map((check) => check.name + ' (' + check.detail + ')').join('; ');
	}
	const evidence = {
		arch: id,
		contract,
		ran,
		ok,
		kernel: {
			source: 'wasm',
			artifact: opts.kernel,
			sha256: kernelSha,
			bytes: kernelBytes.length,
			sources: KERNEL_SOURCES.slice(),
		},
		linuxAbi: {
			supported: true,
			used: linuxAbiUsed,
			entry: 'linux.syscall',
			guest: { artifact: opts.guest, sha256: guestSha, kind: 'alpine-busybox' },
			marker: markers.length ? markers[0] : '',
		},
		boot: {
			markers,
			output: truncateUtf8(text, MAX_OUTPUT_BYTES),
			ms: Date.now() - startedAt,
		},
		checks,
		exitCode,
		commands: [
			{
				cmd: 'adapter.createRuntime',
				args: [opts.kernel, opts.guest, opts.imageDir, '--', ...opts.argv],
				exitCode: runtime ? 0 : null,
			},
			{ cmd: 'adapter.Runtime.run', args: opts.argv.slice(), exitCode },
		],
		/* Extra, additive detail (not part of §3.4): the counters the checks
		 * above are derived from, so a reader can re-do the arithmetic. */
		runtime: counters,
		ms: Date.now() - startedAt,
	};
	if (reason) evidence.reason = reason;
	return { evidence, logLines };
}

/* Run the boot on its own thread, race it against timeoutMs, and terminate the
 * thread on either outcome.  This is the only way a `timeoutMs` can bound a
 * synchronous guest loop: on the caller's thread the timer would never fire. */
function runIsolated(opts, startedAt) {
	const timeoutMs = opts.timeoutMs;
	return new Promise((resolve) => {
		let settled = false;
		let timer = null;
		let worker = null;
		const finish = (payload) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (worker) {
				/* terminate() returns a promise; a worker that already exited
				 * rejects it, which is not an error here. */
				Promise.resolve(worker.terminate()).catch(() => {});
			}
			resolve(payload);
		};
		try {
			worker = new Worker(new URL(import.meta.url), {
				workerData: { tag: WORKER_TAG, options: workerOptions(opts) },
			});
		} catch (err) {
			finish({
				evidence: failureEvidence(opts, 'EWORKER: ' + ((err && err.message) || err), startedAt),
				logLines: [],
			});
			return;
		}
		worker.on('message', (message) => {
			if (!message || message.tag !== WORKER_TAG) return;
			finish({
				evidence: message.evidence,
				logLines: Array.isArray(message.logLines) ? message.logLines : [],
			});
		});
		worker.on('error', (err) => {
			finish({
				evidence: failureEvidence(opts,
					'EWORKER: ' + ((err && (err.message || err)) || 'the boot thread threw'), startedAt),
				logLines: [],
			});
		});
		worker.on('exit', (code) => {
			finish({
				evidence: failureEvidence(opts,
					'EWORKER: the boot thread exited with code ' + code +
					' before reporting evidence', startedAt),
				logLines: [],
			});
		});
		timer = setTimeout(() => {
			finish({
				evidence: timeoutEvidence(opts, startedAt, timeoutMs),
				logLines: [],
			});
		}, timeoutMs);
	});
}

/* The part of the options a worker can receive: everything except functions
 * and the main-thread-only saveLog. */
function workerOptions(opts) {
	return {
		root: opts.root,
		guest: opts.guest,
		kernel: opts.kernel,
		imageDir: opts.imageDir,
		argv: opts.argv,
		envp: opts.envp,
		input: opts.input,
		echo: opts.echo,
		quiet: opts.quiet,
		timeoutMs: opts.timeoutMs,
		marker: opts.marker,
	};
}

function normalizeRunOptions(options = {}) {
	const root = options.root ? path.resolve(String(options.root)) : REPO_ROOT;
	const argv = Array.isArray(options.argv) ? options.argv.map(String) : DEFAULT_ARGV.slice();
	const envp = Array.isArray(options.envp) ? options.envp.map(String) : DEFAULT_ENVP.slice();
	let timeoutMs = DEFAULT_TIMEOUT_MS;
	if (options.timeoutMs !== undefined) {
		const value = Number(options.timeoutMs);
		timeoutMs = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
	}
	return {
		root,
		guest: String(options.guest || DEFAULT_GUEST),
		kernel: String(options.kernel || DEFAULT_KERNEL),
		imageDir: String(options.imageDir || DEFAULT_IMAGE_DIR),
		argv,
		envp,
		input: options.input == null ? '' : options.input,
		echo: options.echo !== false,
		quiet: options.quiet === true,
		timeoutMs,
		marker: options.marker ? String(options.marker) : '',
		saveLog: options.saveLog ? String(options.saveLog) : '',
		inProcess: options.inProcess === true,
		log: typeof options.log === 'function' ? options.log : null,
	};
}

/* ------------------------------------------------------------------------- *
 * Failure evidence: no fabricated success, always a reason.
 * ------------------------------------------------------------------------- */

function failureEvidence(opts, reason, startedAt) {
	return {
		arch: id,
		contract,
		ran: false,
		ok: false,
		kernel: {
			source: 'wasm',
			artifact: opts.kernel,
			sha256: artifactSha(opts.root, opts.kernel),
			bytes: artifactBytes(opts.root, opts.kernel),
			sources: KERNEL_SOURCES.slice(),
		},
		linuxAbi: {
			supported: true,
			used: false,
			entry: 'linux.syscall',
			guest: {
				artifact: opts.guest,
				sha256: artifactSha(opts.root, opts.guest),
				kind: 'alpine-busybox',
			},
			marker: '',
		},
		boot: { markers: [], output: '', ms: Date.now() - startedAt },
		checks: [{ name: 'boot', ok: false, detail: reason }],
		exitCode: null,
		commands: [],
		reason,
		ms: Date.now() - startedAt,
	};
}

function timeoutEvidence(opts, startedAt, timeoutMs) {
	const reason = 'ETIMEDOUT: the guest did not finish within ' + timeoutMs +
		' ms; the isolated boot thread was terminated';
	const evidence = failureEvidence(opts, reason, startedAt);
	evidence.checks = [{ name: 'timeout', ok: false, detail: reason }];
	return evidence;
}

/* ------------------------------------------------------------------------- *
 * Small helpers.
 * ------------------------------------------------------------------------- */

function sha256Hex(bytes) {
	return createHash('sha256').update(bytes).digest('hex');
}

function artifactPath(root, rel) {
	return path.isAbsolute(rel) ? rel : path.join(root, rel);
}

/* Repo-relative form of an absolute artifact path, for ENOENT reasons. */
function relativeTo(root, abs) {
	if (!abs) return '';
	const rel = path.relative(root, abs);
	return rel.startsWith('..') ? abs : rel.split(path.sep).join('/');
}

function artifactSha(root, rel) {
	try {
		return sha256Hex(fs.readFileSync(artifactPath(root, rel)));
	} catch {
		return '';
	}
}

function artifactBytes(root, rel) {
	try {
		return fs.statSync(artifactPath(root, rel)).size;
	} catch {
		return 0;
	}
}

function joins(...parts) {
	return parts.map(String).join('/').replace(/\/+/g, '/');
}

function isDefaultArgv(argv) {
	return argv.length === DEFAULT_ARGV.length && argv.every((value, i) => value === DEFAULT_ARGV[i]);
}

function numberOr(value, fallback) {
	return Number.isFinite(value) ? value : fallback;
}

function stripAnsi(text) {
	/* CSI sequences plus the two-character escapes busybox ls -C emits around
	 * its color spans; enough for marker matching, never for display. */
	return String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function firstNonEmptyLine(text) {
	for (const line of String(text).split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed) return trimmed;
	}
	return '';
}

function truncateUtf8(text, maxBytes) {
	const bytes = Buffer.from(String(text), 'utf8');
	if (bytes.length <= maxBytes) return bytes.toString('utf8');
	return bytes.subarray(0, maxBytes).toString('utf8');
}

function emitLog(opts, lines) {
	if (!lines.length) return;
	if (opts.log) {
		for (const line of lines) opts.log(line);
		return;
	}
	if (opts.quiet) return;
	for (const line of lines) process.stderr.write(line + '\n');
}

function saveLog(opts, lines) {
	if (!opts.saveLog) return;
	const target = path.resolve(opts.saveLog);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, lines.length ? lines.join('\n') + '\n' : '');
}

/* ------------------------------------------------------------------------- *
 * CLI.
 * ------------------------------------------------------------------------- */

export function parseArgv(argv = []) {
	const out = {
		describe: false, plan: false, run: false, json: false, quiet: false,
		inProcess: false, guest: '', kernel: '', imageDir: '', argv: null,
		input: '', timeoutMs: undefined, marker: '', saveLog: '',
	};
	for (const raw of argv) {
		const arg = String(raw);
		if (arg === '--describe') out.describe = true;
		else if (arg === '--plan') out.plan = true;
		else if (arg === '--run') out.run = true;
		else if (arg === '--json') out.json = true;
		else if (arg === '--quiet') out.quiet = true;
		else if (arg === '--in-process') out.inProcess = true;
		else if (arg.startsWith('--guest=')) out.guest = arg.slice('--guest='.length);
		else if (arg.startsWith('--kernel=')) out.kernel = arg.slice('--kernel='.length);
		else if (arg.startsWith('--image-dir=')) out.imageDir = arg.slice('--image-dir='.length);
		else if (arg.startsWith('--input=')) out.input = arg.slice('--input='.length);
		else if (arg.startsWith('--marker=')) out.marker = arg.slice('--marker='.length);
		else if (arg.startsWith('--save-log=')) out.saveLog = arg.slice('--save-log='.length);
		else if (arg.startsWith('--timeout-ms=')) out.timeoutMs = Number(arg.slice('--timeout-ms='.length));
		else if (arg.startsWith('--argv=')) {
			try {
				const value = JSON.parse(arg.slice('--argv='.length));
				if (!Array.isArray(value)) throw new Error('not an array');
				out.argv = value.map(String);
			} catch (err) {
				throw new Error('--argv must be a JSON array of strings: ' + ((err && err.message) || err));
			}
		} else if (arg.startsWith('--')) {
			throw new Error('unknown flag: ' + arg);
		}
	}
	return out;
}

function runOptionsFromCli(flags, base = {}) {
	const out = { ...base };
	if (flags.guest) out.guest = flags.guest;
	if (flags.kernel) out.kernel = flags.kernel;
	if (flags.imageDir) out.imageDir = flags.imageDir;
	if (flags.argv) out.argv = flags.argv;
	if (flags.marker) out.marker = flags.marker;
	if (flags.saveLog) out.saveLog = flags.saveLog;
	if (flags.input) out.input = flags.input;
	if (flags.timeoutMs !== undefined) out.timeoutMs = flags.timeoutMs;
	if (flags.quiet) out.quiet = true;
	if (flags.inProcess) out.inProcess = true;
	return out;
}

async function main(argv = process.argv.slice(2)) {
	const flags = parseArgv(argv);
	if (flags.run) {
		const evidence = await run(runOptionsFromCli(flags));
		process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
		if (!evidence.ran || !evidence.ok) process.exitCode = 1;
		return;
	}
	if (flags.plan) {
		process.stdout.write(JSON.stringify(plan(runOptionsFromCli(flags)), null, 2) + '\n');
		return;
	}
	/* --describe is the default action: a bare invocation must not boot. */
	process.stdout.write(JSON.stringify(describe({ root: REPO_ROOT }), null, 2) + '\n');
}

if (isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		process.stderr.write('[c6os-arch-node] ' + ((err && (err.stack || err.message)) || err) + '\n');
		process.exitCode = 1;
	});
}

/* The worker half of run(): this very module, spawned with the boot tag,
 * performs one boot and posts the evidence back.  It is deliberately at the
 * end of the file so every function above is defined before it runs. */
if (!isMainThread && workerData && workerData.tag === WORKER_TAG) {
	const booted = await bootOnce(normalizeRunOptions(workerData.options || {}));
	parentPort.postMessage({ tag: WORKER_TAG, evidence: booted.evidence, logLines: booted.logLines });
}
