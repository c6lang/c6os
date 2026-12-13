#!/usr/bin/env node
/*
 * build-wl-demo.mjs — promote `tests/linux/wl_demo.c` to the wasm module the
 * page's Wayland route (docs/wasm-page-gui-wayland.md) is meant to run, and
 * write one machine-readable manifest beside the artifact.
 *
 * WHY THIS FILE EXISTS — and why it is NOT `make`'s G4 recipe
 *   The G4 rule (Makefile ~L1698) builds the client as
 *
 *     gcc -static -Os -s -o $(X86)/wl_demo.elf tests/linux/wl_demo.c
 *
 *   and the `-s` is load-bearing for the ISO but fatal for the lifter.  It
 *   deletes the `.symtab` the direct backend reads to bound a function, so
 *   `x64lang <stripped elf> --backend=direct --soft-mmu --lift-all` is a HARD
 *   REFUSAL, verbatim from x64lang 0.4.0-m3:
 *
 *     x64lang: <elf>: wl_demo.elf: synthesized seed sub_0000000000409380 at
 *     0x0000000000409380 in .text: direct branch target 0x000000000040938f is
 *     not an instruction boundary; the module asserts no extent for it: no
 *     .symtab row above it, no FDE covering it in its PT_GNU_EH_FRAME index,
 *     so 8192 bytes of LF_SEED_CAP_BYTES is the only bound
 *
 *   0x409380 is not a function at all: with symbols it reads
 *   `_int_malloc+0x170`, the target of a backward `je` at 0x4093c0.  The ELF
 *   also has no FDE that covers it (musl is built without unwind tables for
 *   its allocator), so the only bound left is the 8 KiB seed cap and the
 *   linear decode drifts.  Measured: the refusal is BYTE-IDENTICAL with and
 *   without `--lift-all`, so it is a discovery problem, not a lift-set size
 *   problem — narrowing the set cannot dodge it.
 *
 *   Drop `-s` and the same source, same -Os, same gcc, lifts clean:
 *   838 functions, `unsupported_insns=0`, and two consecutive lifts of the
 *   same ELF are the same sha256 (see the manifest's `lift.deterministic`).
 *   That is why this script compiles WITHOUT `-s` and pins both shas: the
 *   stripped ELF is a fact about the tree, the liftable one is a fact about
 *   this artifact.
 *
 * THE 4 MiB FIXTURE GATE
 *   The spike agreed that a lifted module joins the repo (as a test fixture)
 *   only if it fits in 4 MiB.  This one does not: 9,189,639 B raw
 *   (`--soft-mmu` carries the whole static musl image), 887,431 B at
 *   `gzip -6`.  So the default `--out` is under /tmp and the script REFUSES
 *   to copy an over-gate artifact into the repo (--out inside the tree is an
 *   error, `EFIXTURE`), rather than silently shrinking the promise.
 *
 *   ONE EXCEPTION, and it is why `make wl-demo` can exist: `<repo>/build/` is
 *   git-ignored, so an artifact written there is a build product, never a
 *   repository file.  The gate is about tracked locations (a `tests/fixtures/`
 *   blob that a reader would have to download); `build/wl-demo.wasm` is what
 *   the stager and the page tests read, exactly like `build/x64lang`.  The
 *   manifest beside it is the pinned fact (both shas + byte counts).
 *
 * USAGE
 *   node web/x64-alpine/image/build-wl-demo.mjs
 *   node web/x64-alpine/image/build-wl-demo.mjs --stripped --json
 *   node web/x64-alpine/image/build-wl-demo.mjs \
 *     --out /tmp/wl-demo/wl-demo.wasm --width 64 --height 64
 *   make wl-demo            # the shipped route: build/wl-demo.{elf,wasm,gz}
 *   make wl-input-demo      # same three files for tests/linux/wl_input_demo.c
 *
 * OPTIONS
 *   --src <file>       the client source
 *                      (default tests/linux/wl_demo.c; never modified)
 *   --name <name>      the program name baked as argv[0] (default: `wl-demo`
 *                      for the default source, else the source's basename with
 *                      `.c` dropped and `_` -> `-`, e.g. wl-input-demo)
 *   --out <file>       module to write
 *                      (default /tmp/c6os-wl-demo-lift/wl-demo.wasm)
 *   --manifest <file>  JSON manifest (default <out>.json)
 *   --elf <file>       lift THIS elf: skip the compile (its sha is still
 *                      recorded, and an over-gate one is still refused)
 *   --x64lang <bin>    the lifter (default $X64LANG_BIN, then
 *                      <repo>/build/x64lang, then `x64lang` on PATH)
 *   --socket <path>    --socket= argv value (default /run/user/0/wayland-0)
 *   --width <n>        --width= argv value (default 64; 1280 on the page)
 *   --height <n>       --height= argv value (default 64; 800 on the page)
 *   --argv a,b,c       the whole baked argv, verbatim (wins over the three
 *                      flags above)
 *   --stripped         also build+lift the `-s` recipe and record the
 *                      refusal text in the manifest (never a failure)
 *   --keep-stage       keep the staging dir (prints the path)
 *   --json             one machine-readable summary line on stdout
 *   --help             this text
 *
 * It touches nothing else: no adapter, no image container, no test registry.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');		// web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');	// repo root

const { x64langDirectArgs } = await import(
	pathToFileURL(path.join(REPO, 'tools', 'x64-docker-guest.mjs')).href);

const DEFAULT_SRC = path.join(REPO, 'tests', 'linux', 'wl_demo.c');
const STAGE_ROOT = '/tmp/c6os-wl-demo-lift';
const MAX_FIXTURE_BYTES = 4 * 1024 * 1024;
/* The refusal this script exists to avoid, as a signature not a copy: a
 * wording change in the lifter has to show up as a check failure. */
const REFUSAL_MARK = 'is not an instruction boundary';
const GZIP_LEVEL = 6;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function log(line = '') {
	process.stdout.write(line + '\n');
}

function fail(code, message, hints = []) {
	const err = new Error(message);
	err.code = code;
	err.hints = hints;
	throw err;
}

function usage() {
	const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
	const start = text.indexOf('/*') + 2;
	const end = text.indexOf('*/');
	return text.slice(start, end).replace(/^ \* ?/gm, '');
}

function parseArgs(argv) {
	const opts = {
		src: DEFAULT_SRC,
		out: path.join(STAGE_ROOT, 'wl-demo.wasm'),
		manifest: null,
		elf: null,
		name: null,
		x64lang: process.env.X64LANG_BIN || null,
		socket: '/run/user/0/wayland-0',
		width: 64,
		height: 64,
		argv: null,
		stripped: false,
		keepStage: false,
		json: false,
		help: false,
	};
	const need = (i, flag) => {
		if (i + 1 >= argv.length) throw fail('EUSAGE', flag + ' needs a value');
		return argv[i + 1];
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case '--src': opts.src = path.resolve(need(i, arg)); opts.srcExplicit = true; i++; break;
			case '--out': opts.out = path.resolve(need(i, arg)); i++; break;
			case '--manifest': opts.manifest = path.resolve(need(i, arg)); i++; break;
			case '--elf': opts.elf = path.resolve(need(i, arg)); i++; break;
			case '--name': opts.name = need(i, arg); i++; break;
			case '--x64lang': opts.x64lang = need(i, arg); i++; break;
			case '--socket': opts.socket = need(i, arg); i++; break;
			case '--width': opts.width = Number(need(i, arg)); i++; break;
			case '--height': opts.height = Number(need(i, arg)); i++; break;
			case '--argv': opts.argv = need(i, arg).split(','); i++; break;
			case '--stripped': opts.stripped = true; break;
			case '--keep-stage': opts.keepStage = true; break;
			case '--json': opts.json = true; break;
			case '--help': opts.help = true; break;
			default:
				throw fail('EUSAGE', 'unknown argument ' + arg,
					['node ' + path.relative(REPO, fileURLToPath(import.meta.url))
						+ ' --help']);
		}
	}
	if (!Number.isInteger(opts.width) || opts.width <= 0) {
		throw fail('EUSAGE', '--width must be a positive integer');
	}
	if (!Number.isInteger(opts.height) || opts.height <= 0) {
		throw fail('EUSAGE', '--height must be a positive integer');
	}
	/* The program name: argv[0] is baked into the artifact (see below), and it
	 * is what the guest sees in `ps`.  Derived from the source so a second
	 * client (tests/linux/wl_input_demo.c -> wl-input-demo) needs no new flag,
	 * while the default source keeps the historical `wl-demo`. */
	if (!opts.name) {
		opts.name = opts.src === DEFAULT_SRC
			? 'wl-demo'
			: path.basename(opts.src).replace(/\.c$/, '').replace(/_/g, '-');
	}
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.name)) {
		throw fail('EUSAGE', '--name must be a plain program name, got '
			+ JSON.stringify(opts.name));
	}
	/* The argv is part of the artifact: the same ELF with a different baked
	 * argv lifts to a different size, so it is recorded verbatim.  `opts.name`
	 * is the name the guest sees as argv[0]. */
	if (!opts.argv) {
		opts.argv = [opts.name, '--socket=' + opts.socket,
			'--width=' + opts.width, '--height=' + opts.height];
	}
	if (!opts.manifest) opts.manifest = opts.out + '.json';
	/* `--elf` lifts bytes that are already compiled; without an explicit
	 * `--src` there is no source to claim, and the manifest says so instead of
	 * recording the default client's file against a different program. */
	if (opts.elf && !opts.srcExplicit) opts.src = null;
	return opts;
}

/* ---------------------------------------------------------------- tooling -- */

function toolVersion(argv, bin) {
	try {
		return execFileSync(bin, argv, { encoding: 'utf8' }).trim().split('\n')[0];
	} catch {
		return null;
	}
}

function resolveX64lang(explicit) {
	const candidates = [explicit, process.env.X64LANG_BIN,
		path.join(REPO, 'build', 'x64lang')]
		.filter((v) => typeof v === 'string' && v.length > 0);
	for (const c of candidates) {
		if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
		const found = execFileSync('sh',
			['-c', 'command -v ' + JSON.stringify(c) + ' 2>/dev/null || true'],
			{ encoding: 'utf8' }).trim();
		if (found) return found;
	}
	throw fail('EX64LANG', 'x64lang not found', [
		'pass --x64lang <path>, set $X64LANG_BIN, or build ' + REPO
			+ '/build/x64lang',
	]);
}

/* ---------------------------------------------------------------- compile -- */

/** `readelf`, forced into the C locale: only the section names are parsed, and
 * the prose around them is what gets translated. */
function readelf(argv) {
	return execFileSync('readelf', argv, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
	});
}

/** Whether an ELF still carries the symbol table the direct backend bounds a
 * function with.  This is the whole difference between a liftable wl_demo and
 * a refused one, so the manifest states it instead of implying it. */
function elfHasSymtab(elf) {
	try {
		return readelf(['-SW', elf]).includes('.symtab');
	} catch {
		return null;
	}
}

/** One gcc build of the client.  `strip` is the G4 `-s`, which the lifter
 * cannot survive; it is here only so the refusal stays reproducible. */
function compileElf(src, out, { strip }) {
	if (!fs.existsSync(src)) {
		throw fail('ESRC', 'no client source at ' + src);
	}
	const argv = ['-static', '-Os'];
	if (strip) argv.push('-s');
	argv.push('-o', out, src);
	try {
		execFileSync('gcc', argv, {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch (err) {
		throw fail('EGCC', 'gcc ' + argv.join(' ') + ' failed:\n'
			+ String(err.stderr || err.stdout || err.message).trim());
	}
	const bytes = fs.readFileSync(out);
	return {
		path: out, bytes: bytes.length, sha256: sha256(bytes),
		command: 'gcc ' + argv.join(' '), stripped: !!strip,
		hasSymtab: elfHasSymtab(out),
	};
}

/* ------------------------------------------------------------------- lift -- */

/** Run one lift.  A refusal comes back as `{ refusal }` instead of throwing,
 * because the manifest is supposed to record BOTH outcomes.
 *
 * `spawnSync`, not `execFileSync`: the lifter prints its `--stats` lines on
 * stderr, and `execFileSync` returns stdout — which for x64lang is empty, so
 * the statistics would silently never reach the manifest. */
function lift(x64lang, elf, out, argv) {
	const args = x64langDirectArgs({ elf, out, argv, stats: true });
	const command = [x64lang, ...args].join(' ');
	const run = spawnSync(x64lang, args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 256 * 1024 * 1024,
	});
	const text = String(run.stderr || '') + String(run.stdout || '');
	if (run.error || run.status !== 0 || !fs.existsSync(out)) {
		return {
			refusal: (text.trim() || String((run.error && run.error.message)
				|| ('x64lang exited ' + run.status))).trim(),
			command,
		};
	}
	const wasm = fs.readFileSync(out);
	return {
		wasm, command,
		stats: text.trim().split('\n').map((l) => l.trim()).filter(Boolean),
	};
}

/* ------------------------------------------------------- syscall demand ---- */

/* What the guest actually asks the kernel for, measured (not read off the C
 * source) on 2026-12-12 two independent ways:
 *
 *   - `strace -f -yy` of the native wl_demo against the native c6wl
 *     compositor, a run that PASSES (exit 0, 3 frames into a PPM);
 *   - the instrumented page adapter, which reproduces the same startup
 *     sequence up to the point where socket(AF_UNIX) is refused.
 *
 * nr is the x86-64 number.  `w1` says whether the syscall改动清单 in
 * docs/wasm-page-gui-contract.md §3.2 lists it.  `state` is what the shipped
 * adapter (pre-W1) answers today, from the same run.
 *
 * Two rows are the reason this spike was worth doing, and both are marked:
 * the event pump is recvfrom(45) — already pair-aware in the adapter — and
 * NOT recvmsg(47), which is what §3.2 named. */
const SYSDEMAND = [
	{ nr: 9, name: 'mmap', mode: 'guest', w1: true, count: 1,
		note: 'MAP_SHARED + memfd fd; directMmap ignores flags/fd today' },
	{ nr: 10, name: 'mprotect', mode: 'host', w1: false, count: 1,
		note: 'musl startup; answered 0' },
	{ nr: 12, name: 'brk', mode: 'host', w1: false, count: 5,
		note: 'answered from the direct brk window' },
	{ nr: 24, name: 'sched_yield', mode: 'guest', w1: true, count: 0,
		note: 'ZERO on a first-try connect; only the retry loop hits it' },
	{ nr: 41, name: 'socket', mode: 'guest', w1: true, count: 1,
		note: 'AF_UNIX+SOCK_STREAM; adapter answers -ENOSYS today' },
	{ nr: 42, name: 'connect', mode: 'guest', w1: true, count: 1,
		note: 'sockaddr_un sun_path = the --socket= value' },
	{ nr: 45, name: 'recvfrom', mode: 'guest', w1: 'partial', count: 5,
		note: 'THE EVENT PUMP. §3.2 calls 45 "recvmsg"; on x86-64 45 is '
			+ 'recvfrom (47 is recvmsg) and wl_demo never calls 47. '
			+ 'sysRecvfrom already reads a pair end (adapter ~L7085)' },
	{ nr: 46, name: 'sendmsg', mode: 'guest', w1: true, count: 1,
		note: 'SCM_RIGHTS, exactly one fd, on the create_pool message' },
	{ nr: 47, name: 'recvmsg', mode: 'guest', w1: true, count: 0,
		note: 'NEVER CALLED by this client — §3.2 lists it as the read side' },
	{ nr: 3, name: 'close', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 3 exists; pair-aware' },
	{ nr: 76, name: 'ftruncate', mode: 'guest', w1: true, count: 1,
		note: 'on the memfd, to w*h*4. No 285: x86-64 has one ftruncate' },
	{ nr: 158, name: 'arch_prctl', mode: 'native-only', w1: false, count: 1,
		note: 'ARCH_SET_FS; the lifted module never issues it (TLS is '
			+ 'handled in-guest) — a real native/guest divergence' },
	{ nr: 218, name: 'set_tid_address', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 218' },
	{ nr: 267, name: 'readlinkat', mode: 'host', w1: false, count: 1,
		note: '/proc/self/exe; needs a rootfs/procfs, not a bare fs:null' },
	{ nr: 273, name: 'set_robust_list', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 273' },
	{ nr: 302, name: 'prlimit64', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 302' },
	{ nr: 318, name: 'getrandom', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 318, 8 bytes GRND_NONBLOCK' },
	{ nr: 319, name: 'memfd_create', mode: 'guest', w1: true, count: 1,
		note: 'name "wl-demo", flags 0; NO dispatch case 319 today' },
	{ nr: 1, name: 'write', mode: 'guest', w1: 'implied', count: 25,
		note: '25 of the 26 client->server messages go out as write(2), '
			+ 'not sendmsg; §3.2 does not list 1 (pair write exists today)' },
	{ nr: 231, name: 'exit_group', mode: 'host', w1: false, count: 1,
		note: 'dispatch case 231' },
];

/* ------------------------------------------------------------------ main -- */

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
	log(usage());
	process.exit(0);
}

const x64lang = resolveX64lang(opts.x64lang);
const stage = path.join(STAGE_ROOT, 'stage-' + process.pid);
fs.mkdirSync(stage, { recursive: true });
const outAbs = path.resolve(opts.out);
const intoRepo = outAbs === REPO || outAbs.startsWith(REPO + path.sep);
/* `<repo>/build/` is git-ignored, so an artifact there is a build product and
 * not a repository file: that is the one in-tree location the gate lets
 * through (`make wl-demo`).  Everything else inside the tree is a fixture. */
const inBuildDir = outAbs.startsWith(path.join(REPO, 'build') + path.sep);

let elfInfo;
if (opts.elf) {
	if (!fs.existsSync(opts.elf)) {
		throw fail('EELF', 'no such elf: ' + opts.elf);
	}
	const bytes = fs.readFileSync(opts.elf);
	elfInfo = {
		path: opts.elf, bytes: bytes.length, sha256: sha256(bytes),
		command: '--elf (compile skipped)',
		hasSymtab: elfHasSymtab(opts.elf),
	};
} else {
	elfInfo = compileElf(opts.src, path.join(stage, 'wl-demo.elf'),
		{ strip: false });
}

log('src     ' + (opts.src
	? path.relative(REPO, opts.src) + '  sha '
		+ sha256(fs.readFileSync(opts.src)).slice(0, 16)
	: '(not compiled: --elf without --src)'));
log('elf     ' + elfInfo.bytes + ' B  sha ' + elfInfo.sha256.slice(0, 16));
log('lift    ' + x64lang + ' <elf> --backend=direct --soft-mmu --lift-all '
	+ '--argv ' + opts.argv.join(',') + ' -o <out> --stats');

const staged = path.join(stage, path.basename(outAbs));
const done = lift(x64lang, elfInfo.path, staged, opts.argv);
if (done.refusal) {
	fs.rmSync(stage, { recursive: true, force: true });
	throw fail('ELIFT', 'the lifter refused ' + elfInfo.path + ':\n'
		+ done.refusal.split('\n').slice(-4).join('\n'),
	[done.command,
		'does the elf still carry a .symtab?  `gcc -s` cannot be lifted '
			+ 'here — see the header of this file']);
}
const wasm = done.wasm;
const gz = zlib.gzipSync(wasm, { level: GZIP_LEVEL }).length;

/* The 4 MiB fixture gate, enforced on the artifact rather than promised.
 * `build/` is exempt on purpose: it is git-ignored, and the module the page
 * tests load has to be a reproducible build product, not a tracked blob. */
if (intoRepo && !inBuildDir && wasm.length > MAX_FIXTURE_BYTES) {
	fs.rmSync(stage, { recursive: true, force: true });
	throw fail('EFIXTURE', 'refusing to put a ' + wasm.length
		+ ' B module inside the repo (fixture gate is '
		+ MAX_FIXTURE_BYTES + ' B)', [
		'write it outside the tree: --out /tmp/c6os-wl-demo-lift/'
			+ path.basename(outAbs),
		'gzip -6 of it is ' + gz + ' B, which is the number that matters '
			+ 'for the module store (docs/wasm-gui-w4-lift-findings.md §4)',
	]);
}
fs.mkdirSync(path.dirname(outAbs), { recursive: true });
fs.copyFileSync(staged, outAbs);

/* The stripped recipe, recorded as a refusal so nobody re-derives it by
 * hand.  Optional: it costs a second gcc and a second lifter run. */
let stripped = null;
if (opts.stripped) {
	const sElf = compileElf(opts.src, path.join(stage, 'wl-demo.stripped.elf'),
		{ strip: true });
	const s = lift(x64lang, sElf.path, path.join(stage, 'stripped.wasm'),
		opts.argv);
	stripped = {
		...sElf,
		refusal: s.refusal || null,
		refusalMatchesG4Recipe: s.refusal
			? s.refusal.includes(REFUSAL_MARK) : false,
		lifted: s.refusal ? null : { bytes: s.wasm.length,
			sha256: sha256(s.wasm) },
	};
	log('stripped' + (s.refusal
		? '  REFUSED: ' + s.refusal.replace(/^x64lang: /, '').slice(0, 96)
			+ '…'
		: '  lifted ' + stripped.lifted.bytes + ' B'));
}

/* Determinism: lift the same ELF a second time into the stage and compare.
 * A module whose sha moves cannot be pinned in a manifest. */
const again = lift(x64lang, elfInfo.path, staged + '.again', opts.argv);
const deterministic = !again.refusal
		&& sha256(again.wasm) === sha256(wasm);

const manifest = {
	kind: 'c6os.wl-demo-lift/1',
	/* Which guest program this module is: the name the shell execve()s and the
	 * argv baked into the lift.  `make wl-demo` / `make wl-input-demo` write
	 * one manifest each, and the page tests read the pair (name -> path). */
	program: { name: opts.name, argv: opts.argv },
	toolchain: {
		x64lang: toolVersion(['--version'], x64lang),
		gcc: toolVersion(['--version'], 'gcc'),
	},
	source: opts.src ? {
		path: path.relative(REPO, opts.src),
		bytes: fs.statSync(opts.src).size,
		sha256: sha256(fs.readFileSync(opts.src)),
	} : null,
	elf: elfInfo,
	lift: {
		command: done.command.replace(elfInfo.path, '<elf>')
			.replace(staged, '<out>'),
		argv: opts.argv,
		bytes: wasm.length,
		sha256: sha256(wasm),
		gzipBytes: gz,
		stats: done.stats,
		deterministic,
	},
	stripped,
	fixture: {
		maxBytes: MAX_FIXTURE_BYTES,
		fits: wasm.length <= MAX_FIXTURE_BYTES,
		path: intoRepo ? path.relative(REPO, outAbs) : null,
	},
	syscallDemand: {
		measuredOn: '2026-12-12',
		method: 'strace -f -yy of native wl_demo against native c6wl (passing '
			+ 'run, 64x64, 3 frames) + the same startup reproduced on an '
			+ 'instrumented copy of web/x64-alpine/web/adapter.mjs',
		reference: 'docs/wasm-gui-w4-lift-findings.md',
		calls: SYSDEMAND,
	},
	artifact: path.relative(REPO, outAbs).startsWith('..')
		? outAbs : path.relative(REPO, outAbs),
};
fs.writeFileSync(opts.manifest, JSON.stringify(manifest, null, 2) + '\n');

log('lifted  ' + wasm.length + ' B wasm  sha ' + sha256(wasm).slice(0, 16)
	+ '  gzip-6 ' + gz + ' B');
log('repro   ' + (deterministic ? 'byte-identical on a second lift'
		: 'NOT REPRODUCIBLE (second lift differs)'));
for (const line of done.stats) {
	if (/stats backend=direct/.test(line)) log('stats   ' + line);
}
log('manifest' + ' ' + opts.manifest);
if (!opts.keepStage) {
	fs.rmSync(stage, { recursive: true, force: true });
} else {
	log('stage   ' + stage);
}
if (opts.json) {
	log(JSON.stringify({
		out: outAbs, bytes: wasm.length, sha256: sha256(wasm), gzipBytes: gz,
		manifest: opts.manifest, deterministic,
		strippedRefused: !!(stripped && stripped.refusal),
	}));
}
