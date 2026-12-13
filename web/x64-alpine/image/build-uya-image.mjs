#!/usr/bin/env node
/*
 * build-uya-image.mjs — build the SINGLE-FILE firmware the page ships, and
 * pack it as one `c6os-x64-alpine-image/2` container.
 *
 * WHAT IT IS
 *   web/x64-alpine/image/image-uya.c6img.gz — ONE file, the whole page
 *   firmware: the `alpine:3.22-uya` rootfs (528 entries) plus one module row
 *   per promoted executable:
 *
 *     /bin/busybox             kind "image"    the guest entry row, reused
 *                                              BYTE-IDENTICAL from the base
 *                                              container (image/image.c6img.gz)
 *     /usr/local/bin/uya-agent kind "program"  the lifted agent; the shell's
 *                                              execve() swaps it in
 *     every PROGRAMS[] entry   kind "program"  one lifted module each.  An
 *                                              entry with `fromHost: true` is
 *                                              not in the docker image: it is
 *                                              a host build, copied in by
 *                                              --program-elf (step 3b).
 *
 *   Because the `kind:"image"` row IS the guest, a boot downloads no separate
 *   guest wasm (web/worker.js firmwareGuestModule()), and because the program
 *   rows are in the same container, a name typed at the prompt resolves to the
 *   image's own file: `uya-agent`, `getent`, `iconv`, `getconf`, `scanelf`,
 *   `apk`, `wl-demo`, `wl-input-demo`.
 *   A module-row path therefore ships its ELF ONCE, inside that row: the
 *   rootfs table keeps the path as a `kind:"file"` row with `size:0` and an
 *   empty window (step 6), because execve() resolves the name to the module
 *   and never reads the bytes (`_installedProgramFor()` in web/adapter.mjs,
 *   `/proc/self/exe` mapped back to the exec'd path).  `ls`, `stat` and the
 *   exec-permission bit still resolve; only the duplicated ELF is gone.
 *   A rootfs file with no row is a file the guest cannot RUN — execve() has no
 *   module to swap in — so promoting every executable is what makes the image
 *   behave like the docker image it was exported from.  PROGRAMS is the whole
 *   list; adding an entry is the entire change for the next program.  The base
 *   container (image/image.c6img.gz) stays in the tree as the busybox source
 *   and the rootfs-only build input; it is no longer booted by the page.
 *
 * WHAT IT DOES (each step visible in the log)
 *   1. `docker image inspect` the tag (default alpine:3.22-uya) for its Id and
 *      Created — unless --rootfs reuses an already-extracted tree.
 *   2. `docker create` + `docker export` + tar -x -> a rootfs tree.
 *   3. refuses unless the tree's /bin/busybox and /lib/libc.musl-x86_64.so.1
 *      are the ELFs the base container's row already describes (the reuse in
 *      step 5 is only honest if they match), and unless
 *      /usr/local/bin/uya-agent is there.
 *   3b. copies every --program-elf into the tree at its PROGRAMS path (mode
 *       0755, mtime = manifest.generatedAt, so a repack of the same inputs
 *       stays byte-identical) after proving it is a static, unstripped
 *       x86-64 EXEC — the shape the direct backend needs.  This is how
 *       /usr/bin/wl-demo and /usr/bin/wl-input-demo, which alpine:3.22-uya
 *       does not ship, join the image: one gcc build each, one flag each, and
 *       a `kind:"program"` row.
 *   4. lifts the agent with the direct backend, exactly:
 *        x64lang <rootfs>/usr/local/bin/uya-agent --backend=direct --soft-mmu \
 *                --lift-all --argv uya-agent,--version -o agent.wasm --stats
 *      The `--argv` is part of the artifact: it is baked into the module and
 *      recorded in the row.  Drop it and the same ELF lifts to a DIFFERENT
 *      size (98,920,570 B without, 98,920,563 B for an absolute --argv, and
 *      98,920,566 B for this one), so it is reproduced here verbatim.
 *      --agent-wasm reuses an already-lifted module (skips the lifter).
 *   5. packs the rootfs (`packRootfs`) plus the two rows and writes the
 *      container, gzip level 6 — the level the committed file uses.
 *   6. zeroes the rootfs bytes of every module-row path (`stripPromotedBytes`)
 *      before packing: the file row keeps path/mode/mtime and loses `size`,
 *      offsets are re-cut and `manifest.blobBytes` follows.  Measured saving
 *      on the alpine:3.22-uya tree: 9,138,784 of 16,504,781 blob bytes.
 *   7. with --verify, re-reads the committed container and fails unless this
 *      build is byte-identical to it (size + sha256).
 *
 *   Step 6 is why `--verify` needs the SAME extracted tree: the strip is a
 *   pure function of the entries packRootfs produced, so it adds no input of
 *   its own.
 *
 * REPRODUCIBLE BY CONSTRUCTION
 *   `manifest.generatedAt` comes from the docker image's own Created (or
 *   --generated-at), never the wall clock, and every input is either the image
 *   or the base container, so the same image id repacks to the same bytes:
 *
 *     docker image inspect --format '{{.Created}}' alpine:3.22-uya
 *     2026-12-08T12:06:58.329666033+08:00
 *
 *   which is manifest.generatedAt 2026-12-08T04:06:58.329Z in the committed
 *   container (milliseconds kept, offset normalised to UTC).
 *
 *   ONE measured exception, so nobody chases it: every rootfs entry carries
 *   `mtimeMs`, and `docker export` re-stamps the eleven paths docker creates
 *   at container start (/, /dev, /dev/console, /dev/pts, /dev/shm,
 *   /.dockerenv, /etc, /etc/hostname, /etc/hosts, /etc/mtab,
 *   /etc/resolv.conf) with the wall clock of that create.  A repack from a
 *   FRESH export therefore differs from an earlier one only in those eleven
 *   mtimes (the blob, every real file's mtime and the busybox row are
 *   byte-identical) — and `--verify` calls that a hard failure rather than
 *   silently re-cutting the shipped file.  Keep the extracted tree, not the
 *   tar, to reproduce bytes.
 *
 *   The SECOND measured exception is step 3b's own: `--program-elf` sets the
 *   installed FILE's mtime to manifest.generatedAt (deterministic), but the
 *   first build that puts a NEW name into a directory also re-stamps that
 *   directory's mtime with the wall clock of the install (`/usr/bin`'s
 *   mtimeMs is the one such entry in the committed container).  Later builds
 *   only overwrite the existing name, so they do not touch it again — which is
 *   why the pin is recorded from the build that added the row.
 *
 * USAGE
 *   node web/x64-alpine/image/build-uya-image.mjs \
 *     --agent ~/.local/bin/uya-agent \
 *     --program-elf /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.elf \
 *     --program-elf /usr/bin/wl-input-demo=/tmp/c6os-fw/wl-input-demo.elf
 *   node web/x64-alpine/image/build-uya-image.mjs \
 *     --rootfs /tmp/rootfs --agent-wasm /tmp/uya-agent.wasm \
 *     --program-elf /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.elf \
 *     --program-elf /usr/bin/wl-input-demo=/tmp/c6os-fw/wl-input-demo.elf \
 *     --program-wasm /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.wasm \
 *     --program-wasm /usr/bin/wl-input-demo=/tmp/c6os-fw/wl-input-demo.wasm \
 *     --generated-at 2026-12-08T12:06:58.329666033+08:00 --verify
 *
 * OPTIONS
 *   --agent <file>        host-local uya-agent ELF to cross-check against the
 *                         rootfs's /usr/local/bin/uya-agent (default
 *                         ~/.local/bin/uya-agent; skipped when absent)
 *   --agent-wasm <file>   reuse an already-lifted agent module (no lifter, no
 *                         --agent)
 *   --program-wasm <p=f>  reuse an already-lifted module for a PROGRAMS
 *                         path (repeatable; that entry skips the lifter)
 *   --program-elf <p=f>  install a HOST-built static ELF into the rootfs tree
 *                         at the PROGRAMS path <p> before packing
 *                         (repeatable; required for every PROGRAMS entry
 *                         marked `fromHost`, which the docker image lacks)
 *   --x64lang <bin>       the lifter (default $X64LANG_BIN, then build/x64lang,
 *                         then `x64lang` on PATH)
 *   --tag <ref>           docker tag to export (default alpine:3.22-uya)
 *   --rootfs <dir>        reuse an already-extracted rootfs (no docker)
 *   --out <file>          container to write
 *                         (default web/x64-alpine/image/image-uya.c6img.gz)
 *   --busybox-from <file> the container whose /bin/busybox row is reused
 *                         (default web/x64-alpine/image/image.c6img.gz)
 *   --agent-argv <a,b,c>  argv baked into the agent module
 *                         (default uya-agent,--version)
 *   --generated-at <iso>  manifest.generatedAt (default: the image's Created;
 *                         required with --rootfs)
 *   --source-sha256 <hex> manifest.sourceSha256 (default: the image id;
 *                         required with --rootfs, which has no docker inspect)
 *   --verify              compare the written file with the committed
 *                         container and fail unless it is byte-identical
 *   --keep                keep the temp rootfs/work dir (prints the path)
 *   --json                print one machine-readable JSON summary
 *   --help                this text
 *
 * The agent binary is never read from the repo and never written into it: the
 * docker build context lives under /tmp.  The page's own gates pin the result
 * (tools/wasm-browser/build-x64-alpine.mjs GZIP_ASSETS, and
 * web/x64-alpine/tests/check-single-file-boot-node.mjs).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');            // web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');      // repo root

const load = (abs) => import(pathToFileURL(abs).href);
const { extractRootfsTar, packRootfs } =
	await load(path.join(REPO, 'tools', 'x64-docker-image.mjs'));
const { x64langDirectArgs, moduleTableBase } =
	await load(path.join(REPO, 'tools', 'x64-docker-guest.mjs'));
const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));

const DEFAULT_TAG = 'alpine:3.22-uya';
const DEFAULT_OUT = path.join(HERE, 'image-uya.c6img.gz');
const DEFAULT_BUSYBOX_FROM = path.join(HERE, 'image.c6img.gz');
const DEFAULT_AGENT_ARGV = ['uya-agent', '--version'];
const GZIP_LEVEL = 6;
const WORK_ROOT = '/tmp/c6os-uya-image';
const BUSYBOX = '/bin/busybox';
const PROGRAM = '/usr/local/bin/uya-agent';
const LIBC = '/lib/libc.musl-x86_64.so.1';
/* THE list of rootfs executables promoted to `kind:"program"` rows besides
 * the agent.  One entry per program and nothing per-program anywhere else in
 * this file: that is the whole cost of promoting the next executable.
 *
 *   libs:'auto'  resolve the closure from the ELF itself — PT_INTERP, then
 *                DT_NEEDED in declaration order — and collapse every name
 *                that is the same file on disk.  `ld-musl-x86_64.so.1` and
 *                `libc.musl-x86_64.so.1` are ONE inode in this rootfs (the
 *                second is a symlink to the first), so they must be lifted
 *                once, not twice.
 *   argv         the fallback argv baked into the module; a shell's execve()
 *                replaces it, exactly as it does for PROGRAM above.
 *   fromHost     the docker image does not ship this path: --program-elf
 *                must install it (step 3b) before the row can exist.
 *
 * `/usr/bin/wl-demo` is the page's Wayland demo client, `tests/linux/
 * wl_demo.c` compiled `gcc -static -Os` WITHOUT `-s` and lifted by
 * web/x64-alpine/image/build-wl-demo.mjs (docs/wasm-gui-w4-lift-findings.md
 * §2: the stripped G4 recipe is a hard refusal).  It is a static ELF, so it
 * has no PT_INTERP and no DT_NEEDED: `libs:'auto'` resolves to the EMPTY
 * closure and the program is its own artifact — measured, not assumed.
 *
 * `/usr/bin/ssl_client` (libssl.so.3, libcrypto.so.3) is the one
 * executable this rootfs still cannot promote: the direct lifter refuses
 * libcrypto.so.3 (`unsupported opcode [e2]` — AVX-512 vpternlogd/q —
 * plus `9c/9d` pushf/popf and `0f c4` pinsrw).  It is a table entry
 * once the lifter covers those opcodes; no code change is needed
 * here.  `/sbin/apk` joined PROGRAMS once the lifter grew the EVEX/VEX
 * fixed-length decode and the loader constructor pass it needs. */
const PROGRAMS = [
	{ path: '/usr/bin/getent', argv: ['getent'], libs: 'auto' },
	{ path: '/usr/bin/iconv', argv: ['iconv'], libs: 'auto' },
	{ path: '/usr/bin/getconf', argv: ['getconf'], libs: 'auto' },
	{ path: '/usr/bin/scanelf', argv: ['scanelf'], libs: 'auto' },
	{ path: '/sbin/apk', argv: ['apk'], libs: 'auto' },
	/* The Wayland demo client, in the firmware from now on: the page boots
	 * this container with NO query parameter and `wl-demo` still runs,
	 * because execve() finds this row.  The `--program-wasm` module built by
	 * web/x64-alpine/image/build-wl-demo.mjs carries the demo argv it was
	 * lifted with (--socket/--width/--height) INSIDE the artifact; this row
	 * records the fallback name, which is what a shell replaces and what
	 * page.js's `?wlDemo=` install names — so the two agree on the only part
	 * execve() reads. */
	{
		path: '/usr/bin/wl-demo', argv: ['wl-demo'], libs: 'auto',
		fromHost: true,
	},
	/* The interactive Wayland client (tests/linux/wl_input_demo.c), same
	 * treatment as wl-demo: a host build, a static ELF with no PT_INTERP and
	 * no DT_NEEDED (measured: readelf shows no PT_INTERP and no .dynamic), so
	 * `libs:'auto'` resolves to the empty closure.  It binds wl_seat and calls
	 * get_pointer/get_keyboard, repaints its 160x160 buffer at every
	 * wl_pointer.motion and exits 0 after three motions + a wl_display.sync —
	 * which is what the default-path browser leg grades.  In the firmware so a
	 * page with NO query parameter can run it: `wl-input-demo
	 * --socket=/run/user/0/wayland-0 --width=160 --height=160`. */
	{
		path: '/usr/bin/wl-input-demo', argv: ['wl-input-demo'], libs: 'auto',
		fromHost: true,
	},
	/* git, from a source build with every optional dependency switched off
	 * (`NO_CURL=1 NO_OPENSSL=1 NO_EXPAT=1 NO_REGEX=1 NO_GETTEXT=1 NO_TCLTK=1
	 * NO_PERL=1 NO_PYTHON=1`, `CFLAGS=-Os`), so its dynamic closure is exactly
	 * two DSOs — musl (the PT_INTERP) and `/usr/lib/libz.so.1` — and neither
	 * holds an instruction the direct backend cannot lift.
	 *
	 * Alpine's own `/usr/bin/git` (3,041,880 B) is NOT liftable today: the
	 * refusal is
	 * `unsupported two-byte opcode 0x0f c5 … in pcre2_compile_8` — PCRE2's
	 * SSE2 path, `pextrw`, which the backend does not decode.  That is the
	 * whole reason this row is a source build.  The consequence is honest and
	 * has to be said out loud: this git speaks **no HTTPS** (and no
	 * libcurl/libpcre2 regex), so `git clone https://…` cannot work; local
	 * repositories — `git init`/`add`/`commit`/`log`/`diff`/`status`/`branch`/
	 * `blame` — do, which is what `git --version` through `git log --oneline`
	 * proves in web/x64-alpine/tests/check-firmware-git-chromium.mjs.
	 *
	 * The ELF is `strip --strip-all`ed on purpose, which is the OPPOSITE of the
	 * `fromHost` rule above (`assertLiftableStaticElf` wants an unstripped
	 * static EXEC — that rule is for host-built `-static` clients like
	 * wl-demo).  For git the lifter needs the strip: unstripped, its `_start`
	 * is a NOTYPE symbol of size 0 and the promotion refuses the entry point
	 * (`entry point is not the start of a sized function`); stripped it lifts
	 * with `unsupported_insns=0`.  `fromHost` is deliberately NOT set: the tree
	 * this build packs already carries the path (the recipe in
	 * docs/PROVENANCE.md copies the install tree in before step 3b), and git is
	 * a dynamic PIE, so the static-ELF proof does not apply to it.
	 *
	 * Module 110,870,549 B from ELF 4,097,368 B (re-lifted with the cold
	 * jump-table + direct-backend multi-module fixes; was 115,207,267 B). */
	{ path: '/usr/bin/git', argv: ['git'], libs: 'auto' },
];
/* Where a DT_NEEDED soname is looked for inside the rootfs, musl's order. */
const LIB_DIRS = ['/lib', '/usr/lib', '/lib64', '/usr/lib64'];
/* The ELFs this build's row reuse is only valid against.  Measured on
 * alpine:3.22-uya (see web/x64-alpine/README.md, "the single-file container"):
 * the base container's /bin/busybox row is this file's lift. */
const BUSYBOX_ELF_SHA256 =
	'6dcd5f0190e8f4b055c2823b3d97660704b97d70c60cd3d3cf9805922fde1302';
const LIBC_SHA256 =
	'6600020aec4ea506e4310a4f48ce8a998e85885d90863bade0e7344dcb067552';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const mb = (n) => (n / 1048576).toFixed(1) + ' MiB';

function log(line = '') {
	process.stdout.write(line + '\n');
}

function fail(code, message, hints = []) {
	const err = new Error(message);
	err.code = code;
	err.hints = hints;
	throw err;
}

/* ------------------------------------------------------------------ args -- */

function usage() {
	const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
	const start = text.indexOf('/*') + 2;
	const end = text.indexOf('*/');
	return text.slice(start, end).replace(/^ \* ?/gm, '');
}

function parseArgs(argv) {
	const opts = {
		agent: path.join(os.homedir(), '.local', 'bin', 'uya-agent'),
		agentWasm: null,
		programWasm: new Map(),
		programElf: new Map(),
		x64lang: process.env.X64LANG_BIN || null,
		tag: DEFAULT_TAG,
		rootfs: null,
		out: DEFAULT_OUT,
		busyboxFrom: DEFAULT_BUSYBOX_FROM,
		agentArgv: DEFAULT_AGENT_ARGV.slice(),
		generatedAt: null,
		sourceSha256: null,
		verify: false,
		keep: false,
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
			case '--agent': opts.agent = need(i, arg); i++; break;
			case '--agent-wasm': opts.agentWasm = path.resolve(need(i, arg)); i++; break;
			case '--program-wasm': case '--program-elf': {
				const spec = need(i, arg);
				const cut = spec.indexOf('=');
				if (cut <= 0) {
					throw fail('EUSAGE', arg + ' needs <path>=<file>');
				}
				const map = arg === '--program-wasm'
					? opts.programWasm : opts.programElf;
				map.set(spec.slice(0, cut), path.resolve(spec.slice(cut + 1)));
				i++;
				break;
			}
			case '--x64lang': opts.x64lang = need(i, arg); i++; break;
			case '--tag': opts.tag = need(i, arg); i++; break;
			case '--rootfs': opts.rootfs = path.resolve(need(i, arg)); i++; break;
			case '--out': opts.out = path.resolve(need(i, arg)); i++; break;
			case '--busybox-from':
				opts.busyboxFrom = path.resolve(need(i, arg)); i++; break;
			case '--agent-argv':
				opts.agentArgv = need(i, arg).split(',')
					.map((s) => s.trim()).filter((s) => s.length > 0);
				if (opts.agentArgv.length === 0) {
					throw fail('EUSAGE', '--agent-argv is empty');
				}
				i++;
				break;
			case '--generated-at': opts.generatedAt = need(i, arg); i++; break;
			case '--source-sha256':
				opts.sourceSha256 = need(i, arg); i++; break;
			case '--verify': opts.verify = true; break;
			case '--keep': opts.keep = true; break;
			case '--json': opts.json = true; break;
			case '--help': case '-h': opts.help = true; break;
			default: throw fail('EUSAGE',
				'unknown argument ' + JSON.stringify(arg));
		}
	}
	return opts;
}

/* ---------------------------------------------------------------- docker -- */

function docker(args, opts = {}) {
	try {
		return execFileSync(process.env.DOCKER || 'docker', args, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit'],
			maxBuffer: 64 * 1024 * 1024,
			...opts,
		});
	} catch (err) {
		const stderr = String(err.stderr || '').trim();
		throw fail('EDOCKER', 'docker ' + args[0] + ' failed'
			+ (stderr ? ':\n' + stderr : ' (exit ' + err.status + ')'));
	}
}

/** `Id|Created` for the image, both needed: Id is the source pin, Created is
 * the reproducible manifest.generatedAt. */
function imageFacts(tag) {
	const raw = docker(['image', 'inspect', '--format', '{{.Id}}|{{.Created}}',
		tag]).trim();
	const cut = raw.lastIndexOf('|');
	const id = raw.slice(0, cut).replace(/^sha256:/, '');
	const created = raw.slice(cut + 1).trim();
	if (!/^[0-9a-f]{64}$/.test(id)) {
		throw fail('EIMAGE', 'unexpected image id ' + JSON.stringify(id));
	}
	return { id, created };
}

/** `docker create` + `docker export` + tar -x -> rootfs tree. */
function exportRootfs(tag, rootfsDir) {
	fs.mkdirSync(path.dirname(rootfsDir), { recursive: true });
	const tarPath = rootfsDir + '.tar';
	const cid = docker(['create', '--platform', 'linux/amd64', tag]).trim();
	try {
		log('docker export ' + cid.slice(0, 12) + ' -> ' + tarPath);
		docker(['export', '--output', tarPath, cid],
			{ stdio: ['ignore', 'ignore', 'inherit'] });
	} finally {
		try { docker(['rm', '-f', cid], { stdio: 'ignore' }); } catch { /* gone */ }
	}
	log('extract ' + tarPath + ' -> ' + rootfsDir);
	extractRootfsTar(tarPath, rootfsDir);
	fs.rmSync(tarPath, { force: true });
	return rootfsDir;
}

/* ---------------------------------------------------------------- rootfs -- */

/** Every input the row reuse and the lift depend on, checked before either
 * runs: a rootfs whose busybox is a different ELF would ship a row that
 * lies. */
function checkRootfs(rootfs) {
	const file = (guestPath, extra = []) => {
		const abs = path.join(rootfs, guestPath);
		if (!fs.existsSync(abs)) {
			throw fail('EROOTFS', 'the rootfs has no ' + guestPath, [
				'this container ships ' + guestPath + '; a rootfs without it is '
				+ 'the wrong image',
				...extra,
			]);
		}
		const buf = fs.readFileSync(abs);
		return { bytes: buf.length, sha256: sha256(buf) };
	};
	const bb = file(BUSYBOX);
	if (bb.sha256 !== BUSYBOX_ELF_SHA256) {
		throw fail('EROOTFS', '/bin/busybox is not the ELF the base container '
			+ 'describes', ['got ' + bb.sha256, 'want ' + BUSYBOX_ELF_SHA256,
			'the busybox row is reused byte-identically, so this must match']);
	}
	const libc = file(LIBC);
	if (libc.sha256 !== LIBC_SHA256) {
		throw fail('EROOTFS', LIBC + ' is not the expected ELF',
			['got ' + libc.sha256, 'want ' + LIBC_SHA256]);
	}
	const agent = file(PROGRAM);
	log('rootfs  ' + BUSYBOX + ' ' + bb.bytes + ' B sha ' + bb.sha256.slice(0, 16)
		+ '  (matches the reusable row)');
	log('rootfs  ' + LIBC + ' ' + libc.bytes + ' B sha '
		+ libc.sha256.slice(0, 16));
	log('rootfs  ' + PROGRAM + ' ' + agent.bytes + ' B sha '
		+ agent.sha256.slice(0, 16));
	/* Every PROGRAMS entry has to be a file this rootfs actually ships: a row
	 * for a path that is not there would be a module nothing can execve, and
	 * an unlisted executable is exactly the "file present, not runnable"
	 * defect the table exists to remove. */
	const programs = new Map();
	for (const spec of PROGRAMS) {
		const prog = file(spec.path, spec.fromHost
			? ['--program-elf ' + spec.path + '=<file> is what puts it here '
				+ '(step 3b); it is not part of the docker image']
			: []);
		programs.set(spec.path, prog);
		log('rootfs  ' + spec.path + ' ' + prog.bytes + ' B sha '
			+ prog.sha256.slice(0, 16));
	}
	return { agent, programs };
}

/* ------------------------------------------------- host-built programs ---- */

/** Proof, not hope, that a --program-elf can join the image: x64lang lifts
 * 64-bit x86-64 EXECs only, a PT_INTERP would make the module depend on a
 * loader the closure did not lift, and a stripped ELF (no .symtab) is a HARD
 * refusal from the direct backend — the G4 `-s` story that
 * docs/wasm-gui-w4-lift-findings.md §2 records verbatim.  Every one of these
 * is checked on the bytes that will actually be packed. */
function assertLiftableStaticElf(file, guestPath) {
	const head = readelf(['-hW', file]);
	const program = readelf(['-lW', file]);
	const sections = readelf(['-SW', file]);
	const want = (ok, what, fix) => {
		if (!ok) {
			throw fail('EPROGRAMELF', guestPath + ' is not ' + what + ': '
				+ file, Array.isArray(fix) ? fix : [fix]);
		}
	};
	want(/\bClass:\s*ELF64\b/.test(head), 'an ELF64 object',
		'x64lang lifts x86-64 ELF64 only');
	want(/\bMachine:\s*Advanced Micro Devices X86-64\b/.test(head),
		'an x86-64 object', 'rebuild it with gcc for linux/amd64');
	want(/\bType:\s*EXEC\b/.test(head), 'a non-PIE EXEC',
		'`gcc -static` gives this; `-static-pie` does not');
	want(!/Requesting program interpreter/.test(program),
		'a static ELF (it still asks for a PT_INTERP loader)',
		'compile with `gcc -static -Os` so the module carries musl itself');
	want(/\.symtab\b/.test(sections), 'an unstripped ELF (no .symtab)', [
		'the direct backend refuses a stripped ELF: build WITHOUT `gcc -s`',
		'web/x64-alpine/image/build-wl-demo.mjs documents the refusal',
	]);
}

/**
 * Put every --program-elf into the rootfs tree at its PROGRAMS path, before
 * checkRootfs() looks: packRootfs then produces the `kind:"file"` row the
 * image ships the path under, and stripPromotedBytes() later zeroes it
 * because the row's bytes live in the module.  The path must be a PROGRAMS
 * entry — a file row without a module row is exactly the "present but not
 * runnable" defect the table exists to remove — and a `fromHost` entry
 * without --program-elf is a hard failure, because shipping the container
 * WITHOUT the row would silently undo the default-Wayland-demo this build
 * exists for.  `fromHost` installs happen after a `--rootfs` reuse too, so a
 * tree kept from an earlier build is refreshed in place.
 *
 * Mode is 0755 (packRootfs records the mode; the exec bit is what `ls -l`
 * and access(2) report).  The one field that has to be deterministic is the
 * mtime, since every rootfs row carries one: it is stamped to the same
 * instant manifest.generatedAt records (the docker image's own Created), so
 * the same inputs repack to the same bytes.  Directories the install has to
 * create get the same stamp.
 */
function installHostPrograms(opts, rootfs, when) {
	const listed = new Map(PROGRAMS.map((spec) => [spec.path, spec]));
	for (const guestPath of opts.programElf.keys()) {
		if (!listed.has(guestPath)) {
			throw fail('EUSAGE', '--program-elf names ' + guestPath
				+ ', which is not a PROGRAMS path in this file', [
				'add a PROGRAMS entry for it first, then rebuild',
			]);
		}
	}
	const stamp = (target) => fs.utimesSync(target, when, when);
	for (const spec of PROGRAMS) {
		if (!spec.fromHost) continue;
		const file = opts.programElf.get(spec.path);
		if (!file) {
			throw fail('EPROGRAMELF', spec.path + ' is a PROGRAMS entry the '
				+ opts.tag + ' rootfs does not ship, and no --program-elf '
				+ 'names it', [
				'--program-elf ' + spec.path + '=<gcc -static -Os build>',
				'web/x64-alpine/image/build-wl-demo.mjs builds and lifts it',
			]);
		}
		if (!fs.existsSync(file)) {
			throw fail('EPROGRAMELF', 'no host ELF at ' + file);
		}
		assertLiftableStaticElf(file, spec.path);
		const abs = path.join(rootfs, spec.path);
		if (fs.existsSync(abs) &&
				!fs.lstatSync(abs).isFile()) {
			throw fail('EPROGRAMELF', abs + ' exists in the rootfs and is '
				+ 'not a regular file');
		}
		/* Directories the walk would otherwise stamp with the wall clock. */
		const missing = [];
		for (let dir = path.dirname(abs); dir !== rootfs;
				dir = path.dirname(dir)) {
			if (fs.existsSync(dir)) break;
			missing.push(dir);
		}
		if (missing.length > 0) {
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			for (const dir of missing.reverse()) stamp(dir);
		}
		fs.copyFileSync(file, abs);
		fs.chmodSync(abs, 0o755);
		stamp(abs);
		const bytes = fs.readFileSync(abs);
		log('install ' + spec.path + ' <- ' + file + ' ' + bytes.length
			+ ' B sha ' + sha256(bytes).slice(0, 16) + ' (static ELF, 0755)');
	}
}

/* ------------------------------------------------------------------ lift -- */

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
		'pass --x64lang <path>, set $X64LANG_BIN, or build '
		+ REPO + '/build/x64lang',
		'or reuse a lifted module with --agent-wasm <file>',
	]);
}

/** Run one `x64lang` lift and read its module back.  A refusal is rethrown
 * with the lifter's own last lines attached (never swallowed), so a table
 * entry that stops lifting names the instruction, not just "ELIFT". */
function runLifter(x64lang, args, elf, out) {
	const command = x64lang + ' ' + args.join(' ');
	let stderr = '';
	try {
		stderr = execFileSync(x64lang, args, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 256 * 1024 * 1024,
		});
	} catch (err) {
		stderr = String(err.stderr || '') + String(err.stdout || '');
		const tail = stderr.trim().split('\n').slice(-6).join('\n');
		throw fail('ELIFT', 'the lifter refused ' + elf + ':\n' + tail,
			[command]);
	}
	const wasm = fs.readFileSync(out);
	const stats = stderr.split('\n')
		.filter((l) => /backend=direct|unsupported_insns=/.test(l))
		.slice(-1)[0] || '';
	log('lifted  ' + wasm.length + ' B wasm sha ' + sha256(wasm).slice(0, 16));
	if (stats) log('lift    ' + stats.trim());
	return { wasm, command, stats: stats.trim() };
}

/** Lift the agent with the product-path flags. */
function liftAgent(opts, rootfs) {
	const out = path.join(WORK_ROOT, 'uya-agent.wasm');
	fs.mkdirSync(WORK_ROOT, { recursive: true });
	const elf = path.join(rootfs, PROGRAM);
	const x64lang = resolveX64lang(opts.x64lang);
	const args = x64langDirectArgs({
		elf, out, argv: opts.agentArgv, stats: true,
	});
	log('lift    ' + (x64lang + ' ' + args.join(' ')).replace(rootfs, '<rootfs>'));
	return runLifter(x64lang, args, elf, out);
}

/* --------------------------------------------------- the DSO closure ---- */

/** `readelf`, forced into the C locale: the `(NEEDED)` tag and the bracket are
 * what is parsed, and only the prose around them is translated. */
function readelf(argv) {
	try {
		return execFileSync('readelf', argv, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
			env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
		});
	} catch (err) {
		const stderr = String(err.stderr || '').trim();
		throw fail('EREADELF', 'readelf ' + argv.join(' ') + ' failed'
			+ (stderr ? ':\n' + stderr : ' (exit ' + err.status + ')'), [
			'readelf (binutils) resolves a program\'s interpreter and DSOs',
		]);
	}
}

/** PT_INTERP: the guest path of the loader the ELF asks for. */
function elfInterp(elfAbs) {
	const found = /\[Requesting program interpreter: *([^\]]+)\]/
		.exec(readelf(['-lW', elfAbs]));
	return found ? found[1].trim() : null;
}

/** DT_NEEDED, in the order `.dynamic` declares them. */
function elfNeeded(elfAbs) {
	const needs = [];
	for (const line of readelf(['-dW', elfAbs]).split('\n')) {
		if (!line.includes('(NEEDED)')) continue;
		const found = /\[([^\]]+)\]/.exec(line);
		if (found) needs.push(found[1].trim());
	}
	return needs;
}

/**
 * The `--lib` list for one program, as GUEST paths in the order the direct
 * backend wants: `[0]` the program, then the interpreter, then DT_NEEDED in
 * declaration order.  Every name that resolves to the same file on disk is
 * collapsed to the first one seen — these are all folded into ONE artifact,
 * so a repeated name would be lifted twice.
 */
function resolveProgramLibs(rootfs, guestPath) {
	const base = path.resolve(rootfs) + path.sep;
	const inside = (guest) => {
		const abs = path.join(rootfs, guest);
		if (!path.resolve(abs).startsWith(base)) {
			throw fail('ELIB', guestPath + ' names ' + guest
				+ ', which is outside the rootfs');
		}
		return abs;
	};
	const names = [];
	const interp = elfInterp(path.join(rootfs, guestPath));
	if (interp) names.push(interp);
	for (const soname of elfNeeded(path.join(rootfs, guestPath))) {
		if (soname.includes('/')) { names.push(soname); continue; }
		const hit = LIB_DIRS
			.map((dir) => path.posix.join(dir, soname))
			.find((guest) => fs.existsSync(inside(guest)));
		if (!hit) {
			throw fail('ELIB', guestPath + ' needs ' + soname
				+ ', and the rootfs ships it in none of '
				+ LIB_DIRS.join(', '));
		}
		names.push(hit);
	}
	const libs = [];
	const seen = new Set();
	for (const guest of names) {
		/* statSync follows symlinks, so `/lib/libc.musl-x86_64.so.1` and
		 * `/lib/ld-musl-x86_64.so.1` land on the same dev:ino. */
		const st = fs.statSync(inside(guest));
		const key = st.dev + ':' + st.ino;
		if (seen.has(key)) continue;
		seen.add(key);
		libs.push(guest);
	}
	return libs;
}

/** Lift one PROGRAMS entry: the program and its whole closure in a single
 * direct image, which is the shape a `kind:"program"` row describes. */
function liftProgram(opts, rootfs, spec) {
	if (opts.programWasm && opts.programWasm.has(spec.path)) {
		const file = opts.programWasm.get(spec.path);
		if (!fs.existsSync(file)) {
			throw fail('EPROGRAMWASM', 'no lifted module at ' + file);
		}
		const libs = spec.libs === 'auto'
			? resolveProgramLibs(rootfs, spec.path)
			: spec.libs.map(String);
		log('lift    ' + spec.path + '  reusing lifted module ' + file);
		return {
			wasm: fs.readFileSync(file),
			command: '--program-wasm ' + spec.path + '=' + file,
			stats: '',
			libs,
		};
	}
	const out = path.join(WORK_ROOT, 'program',
		path.posix.basename(spec.path) + '.wasm');
	fs.mkdirSync(path.dirname(out), { recursive: true });
	const elf = path.join(rootfs, spec.path);
	const x64lang = resolveX64lang(opts.x64lang);
	const libs = spec.libs === 'auto'
		? resolveProgramLibs(rootfs, spec.path)
		: spec.libs.map(String);
	const args = x64langDirectArgs({
		elf,
		out,
		argv: spec.argv.slice(),
		libs: libs.map((guest) => path.join(rootfs, guest)),
		stats: true,
	});
	log('lift    ' + spec.path + '  libs [' + (libs.join(' ') || 'none') + ']');
	log('lift    ' + (x64lang + ' ' + args.join(' ')).replace(rootfs, '<rootfs>'));
	return { ...runLifter(x64lang, args, elf, out), libs };
}

/* ----------------------------------------------------------------- strip -- */

/** Every guest path that has a module row, in table order: the busybox image
 * row, the agent and one per PROGRAMS entry.  These are the paths whose rootfs
 * bytes are dead weight — execve() resolves them by path to the row's module
 * and never reads the ELF (`_installedProgramFor()` in web/adapter.mjs), and
 * `/proc/self/exe` is mapped back to the exec'd path, so the busybox applet
 * re-exec lands on the same row instead of on the file. */
function moduleRowPaths() {
	return [BUSYBOX, PROGRAM, ...PROGRAMS.map((spec) => spec.path)];
}

/**
 * Drop the bytes of every module-row path from the rootfs blob, in place on
 * the entries `packRootfs` produced.  The row keeps `kind:'file'`, its `mode`
 * (so the exec-permission bit an access(2)/`ls -l` check reads is unchanged)
 * and its `mtimeMs`, and loses only `size` + its window: `ls` prints 0,
 * `stat` reports an empty file, and `_scriptExec()`'s 3-byte `#!` probe
 * answers "not a script" for an empty buffer — so the path is still a file the
 * shell can find, and the ONLY thing that can run it is the module.  Offsets
 * are re-cut in entry order, so the blob stays contiguous and
 * `manifest.blobBytes` describes the bytes that are actually there.
 *
 * A path that is not a regular file row would make the claim above false, so
 * it is a hard failure rather than a silent skip.
 */
function stripPromotedBytes(packed) {
	const paths = new Set(moduleRowPaths());
	const blob = packed.blob;
	const chunks = [];
	const stripped = [];
	let offset = 0;
	let saved = 0;
	for (const e of packed.manifest.entries) {
		if (e.kind !== 'file') continue;
		/* A hardlink row names its owner and carries no window of its own. */
		if (e.hardlink) {
			e.offset = 0;
			e.bytes = 0;
			continue;
		}
		const start = Number(e.offset || 0);
		const len = Number(e.bytes || 0);
		if (paths.has(e.path)) {
			stripped.push({ path: e.path, size: e.size, bytes: len });
			e.size = 0;
			e.bytes = 0;
			e.offset = offset;
			saved += len;
			paths.delete(e.path);
			continue;
		}
		e.offset = offset;
		if (len > 0) {
			chunks.push(blob.subarray(start, start + len));
			offset += len;
		}
	}
	if (paths.size > 0) {
		throw fail('ESTRIP', 'these module-row paths are not regular files in '
			+ 'the rootfs, so their bytes cannot be dropped: '
			+ [...paths].join(' '), [
			'a promoted program must be the ELF itself; a symlink to busybox '
			+ 'is an applet, not a program row',
		]);
	}
	const out = Buffer.concat(chunks);
	return {
		packed: {
			...packed,
			manifest: { ...packed.manifest, blobBytes: out.length },
			blob: out,
		},
		stripped,
		saved,
	};
}

/* ------------------------------------------------------------------ pack -- */

/** The base container's /bin/busybox row and bytes: the row is reused verbatim
 * so `busybox --list` cannot drift between the two containers. */
function busyboxRow(opts) {
	const gz = fs.readFileSync(opts.busyboxFrom);
	const parsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(gz));
	const row = (parsed.manifest.modules || [])
		.find((m) => m.path === BUSYBOX && m.kind === 'image');
	if (!row) {
		throw fail('EBUSYBOX', 'no ' + BUSYBOX + ' kind:"image" row in '
			+ opts.busyboxFrom);
	}
	const bytes = parsed.modules.get(row.path);
	if (!bytes || bytes.length !== row.bytes || sha256(bytes) !== row.sha256) {
		throw fail('EBUSYBOX', 'the busybox row in ' + opts.busyboxFrom
			+ ' does not match its own bytes');
	}
	return { row, bytes };
}

function containerOf(packed, rows, modulesBlob) {
	const manifest = {
		...packed.manifest,
		format: firmware.FIRMWARE_FORMAT_V2,
		modules: rows,
		modulesBytes: modulesBlob.length,
	};
	const bytes = firmware.serializeFirmwareContainerV2(manifest, packed.blob,
		modulesBlob);
	const gz = zlib.gzipSync(bytes, { level: GZIP_LEVEL });
	return { manifest, bytes, gz };
}

/**
 * The module rows and their concatenated blob.  Row order IS the table index:
 * the base container's busybox row keeps index 0 (so its tableBase cannot
 * drift), the agent is index 1, and every PROGRAMS entry follows in table
 * order, each serial.  `tableBase` is computed from `rows.length` BEFORE the
 * push, so a row always names the stride window of its own index.
 */
function assembleModules({ base, agentWasm, agentElf, agentArgv, opts, rootfs,
	programs }) {
	const rows = [{ ...base.row, offset: 0 }];
	const chunks = [base.bytes];
	let offset = base.bytes.length;
	rows.push({
		path: PROGRAM,
		kind: 'program',
		soname: null,
		needed: [],
		module: PROGRAM,
		sha256: sha256(agentWasm),
		elfSha256: agentElf.sha256,
		tableBase: moduleTableBase(rows.length),
		offset,
		bytes: agentWasm.length,
		argv: agentArgv.slice(),
	});
	chunks.push(agentWasm);
	offset += agentWasm.length;
	const lifts = [];
	for (const spec of PROGRAMS) {
		const lift = liftProgram(opts, rootfs, spec);
		const elf = programs.get(spec.path);
		rows.push({
			path: spec.path,
			kind: 'program',
			soname: null,
			needed: [],
			module: spec.path,
			sha256: sha256(lift.wasm),
			elfSha256: elf.sha256,
			tableBase: moduleTableBase(rows.length),
			offset,
			bytes: lift.wasm.length,
			argv: spec.argv.slice(),
		});
		chunks.push(lift.wasm);
		offset += lift.wasm.length;
		lifts.push({ spec, lift, elfBytes: elf.bytes });
	}
	return { rows, blob: Buffer.concat(chunks), lifts };
}

async function build(opts) {
	if (!fs.existsSync(opts.busyboxFrom)) {
		throw fail('EBUSYBOX', 'the base container is not at ' + opts.busyboxFrom,
			['it is the busybox source and stays committed: image/image.c6img.gz']);
	}
	let facts = null;
	if (!opts.rootfs) {
		facts = imageFacts(opts.tag);
		log('image   ' + opts.tag + ' id ' + facts.id.slice(0, 12)
			+ ' created ' + facts.created);
		opts.rootfs = exportRootfs(opts.tag, path.join(WORK_ROOT, 'rootfs'));
	} else {
		log('rootfs  reusing ' + opts.rootfs);
	}
	if (!opts.generatedAt) {
		if (!facts) {
			throw fail('EGENERATEDAT', '--rootfs needs --generated-at', [
				'use `docker image inspect --format \'{{.Created}}\' '
				+ opts.tag + '` so the repack stays reproducible',
			]);
		}
		opts.generatedAt = new Date(facts.created).toISOString();
	} else {
		/* Normalise exactly as pack2/the reference build did: the docker
		 * Created string carries nanoseconds and an offset, while the manifest
		 * records the same instant in UTC with milliseconds.  Both are the same
		 * moment; only one of them repacks to the committed bytes. */
		const at = new Date(opts.generatedAt);
		if (Number.isNaN(at.getTime())) {
			throw fail('EGENERATEDAT', '--generated-at is not a date: '
				+ opts.generatedAt);
		}
		opts.generatedAt = at.toISOString();
	}
	const rootfs = opts.rootfs;
	/* --program-elf installs BEFORE the rootfs check: a `fromHost` entry is a
	 * promise this build makes, not a file the docker image carries. */
	installHostPrograms(opts, rootfs, new Date(opts.generatedAt));
	const { agent: agentElf, programs } = checkRootfs(rootfs);
	/* --agent is a CROSS-CHECK, not a source: the row must describe the file the
	 * container ships at /usr/local/bin/uya-agent, so a host binary that is not
	 * that exact file (a newer install) is refused instead of being lifted in
	 * its place.  Checked on both paths, with or without the lifter. */
	if (opts.agent && fs.existsSync(opts.agent)) {
		const host = sha256(fs.readFileSync(opts.agent));
		if (host !== agentElf.sha256) {
			throw fail('EAGENT', 'the rootfs agent and --agent are different '
				+ 'files', ['rootfs ' + agentElf.sha256, '--agent ' + host,
				'the image was built from a different uya-agent; rebuild '
				+ 'alpine:3.22-uya first']);
		}
		log('agent   ' + PROGRAM + ' matches --agent (' + host.slice(0, 16)
			+ ')');
	}
	const base = busyboxRow(opts);

	let agentWasm;
	let lift = null;
	if (opts.agentWasm) {
		log('agent   reusing lifted module ' + opts.agentWasm);
		agentWasm = fs.readFileSync(opts.agentWasm);
	} else {
		lift = liftAgent(opts, rootfs);
		agentWasm = lift.wasm;
	}
	log('agent   ' + agentWasm.length + ' B wasm sha '
		+ sha256(agentWasm).slice(0, 16) + '  argv ' + opts.agentArgv.join(' '));

	const sourceSha256 = facts ? facts.id : opts.sourceSha256;
	if (!/^[0-9a-f]{64}$/.test(String(sourceSha256))) {
		throw fail('ESOURCESHA', 'no image id to record', [
			'with --rootfs pass --source-sha256 <docker image id>; it is part '
			+ 'of the container, so a repack without it cannot be identical',
		]);
	}
	const packedRootfs = packRootfs(rootfs, {
		source: opts.tag + ' (COPY-only: ' + 'alpine:3.22 + the prebuilt '
			+ 'static uya-agent)',
		sourceSha256,
		generatedAt: opts.generatedAt,
	});
	/* A promoted executable ships once: as its module row.  The rootfs file
	 * row stays (path, mode, mtime) and stops carrying the ELF. */
	const { packed, stripped, saved } = stripPromotedBytes(packedRootfs);
	const modules = assembleModules({
		base, agentWasm, agentElf, agentArgv: opts.agentArgv, opts, rootfs,
		programs,
	});
	const built = containerOf(packed, modules.rows, modules.blob);
	fs.mkdirSync(path.dirname(opts.out), { recursive: true });
	fs.writeFileSync(opts.out, built.gz);
	return {
		opts, facts, packed, built, lift,
		rows: modules.rows,
		programs: modules.lifts,
		counts: packed.counts,
		agentElf,
		agentBytes: agentWasm.length,
		stripped,
		saved,
	};
}

/* ---------------------------------------------------------------- verify -- */

function verifyBytes(built) {
	const committed = fs.readFileSync(DEFAULT_OUT);
	const got = sha256(built.gz);
	const want = sha256(committed);
	const same = built.gz.length === committed.length && got === want;
	if (!same) {
		throw fail('EVERIFY', 'the rebuilt container is NOT byte-identical to the '
			+ 'committed one', [
			'rebuilt   ' + built.gz.length + ' B sha ' + got,
			'committed ' + committed.length + ' B sha ' + want,
		]);
	}
	log('verify  byte-identical to ' + path.relative(REPO, DEFAULT_OUT)
		+ ': ' + committed.length + ' B sha ' + got);
	return { bytes: committed.length, sha256: got };
}

/* ------------------------------------------------------------------ main -- */

function summary(out) {
	const { opts, built } = out;
	log('');
	log('rootfs  ' + out.counts.entries + ' entries (' + out.counts.files
		+ ' files, ' + out.counts.symlinks + ' symlinks), blob '
		+ out.packed.blob.length + ' B');
	log('rows    ' + out.rows.length);
	for (const row of out.rows) {
		log('  ' + String(row.kind).padEnd(8) + ' ' + String(row.path).padEnd(26)
			+ String(row.bytes).padStart(10) + ' B  offset '
			+ String(row.offset).padStart(10) + '  tableBase ' + row.tableBase);
	}
	log('container ' + opts.out + ' ' + built.bytes.length + ' B raw, '
		+ built.gz.length + ' B gzip (' + mb(built.gz.length) + '), sha '
		+ sha256(built.gz));
	log('strip   ' + out.stripped.length + ' module-row file(s) zeroed, '
		+ out.saved + ' B dropped from the blob (ELFs ship as modules)');
	for (const row of out.stripped) {
		log('  ' + String(row.path).padEnd(26) + 'was '
			+ String(row.bytes).padStart(9) + ' B, now 0');
	}
	log('gzip    level ' + GZIP_LEVEL + ', generatedAt '
		+ built.manifest.generatedAt);
	log('agent   ELF sha ' + out.agentElf.sha256 + ', module '
		+ out.agentBytes + ' B, argv ' + opts.agentArgv.join(' '));
	for (const row of out.programs) {
		log('program ' + row.spec.path + ' ELF ' + row.elfBytes + ' B, module '
			+ row.lift.wasm.length + ' B, libs ['
			+ (row.lift.libs.join(' ') || 'none') + ']');
	}
	if (built.gz.length > 100 * 1024 * 1024) {
		log('WARN    the container is over GitHub\'s 100 MiB per-file limit');
	}
}

async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		process.stderr.write('build-uya-image: ' + err.message + '\n');
		return 2;
	}
	if (opts.help) {
		process.stdout.write(usage());
		return 0;
	}
	try {
		const out = await build(opts);
		const verified = opts.verify ? verifyBytes(out.built) : null;
		if (opts.json) {
			process.stdout.write(JSON.stringify({
				out: opts.out,
				bytes: out.built.gz.length,
				sha256: sha256(out.built.gz),
				containerBytes: out.built.bytes.length,
				entries: out.counts.entries,
				rows: out.rows.map((r) => ({
					path: r.path, kind: r.kind, bytes: r.bytes,
					sha256: r.sha256, elfSha256: r.elfSha256, argv: r.argv,
				})),
				generatedAt: out.built.manifest.generatedAt,
				strippedBytes: out.saved,
				lift: out.lift ? out.lift.command : null,
				verified,
			}) + '\n');
			return 0;
		}
		summary(out);
		return 0;
	} catch (err) {
		process.stderr.write('build-uya-image: ' + (err.code ? err.code + ': ' : '')
			+ err.message + '\n');
		for (const hint of err.hints || []) {
			process.stderr.write('  ' + hint + '\n');
		}
		return 1;
	}
}

process.exitCode = await main();