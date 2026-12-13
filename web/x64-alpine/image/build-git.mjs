#!/usr/bin/env node
/*
 * build-git.mjs — the firmware's /usr/bin/git module, reproduced or extracted.
 *
 * WHY THIS SCRIPT IS NOT build-wl-demo.mjs
 *   wl-demo is 118 lines of our own C in tests/linux/: `gcc -static -Os` and a
 *   lift, all of it offline.  `/usr/bin/git` is an UPSTREAM source build
 *   (git-2.49.1 from kernel.org, built inside a docker alpine with apk packages
 *   and network), so `make git` cannot compile it here.  What it CAN do is
 *   state the row exactly, in a form the CI runs:
 *
 *     --elf present   lift it TWICE with the same argv/closure and require the
 *                     two modules to be byte-identical, then require the
 *                     firmware pin (sha256 + bytes) — a real re-lift.
 *     --elf missing   extract the module OUT of the committed container and
 *                     require the same pin, and print the recipe that produced
 *                     the ELF.  The artifact is then "the container's own row",
 *                     which is what `make git` asserts either way.
 *
 *   Both paths end in the SAME assertion: build/git.wasm is the byte string the
 *   published firmware carries at /usr/bin/git (module row 10 of
 *   image/image-uya.c6img.gz).  A row that no longer matches the pin fails.
 *
 * THE ROW, measured (docs/PROVENANCE.md, §image-uya.c6img.gz)
 *   ELF  4,097,368 B  sha256 55b83504…e12b  (git 2.49.1, stripped)
 *   wasm 110,870,549 B sha256 de1c9a2c…89f8 (re-lifted from the same ELF)
 *   argv ["git"], closure ld-musl-x86_64.so.1 + libz.so.1, libs folded in.
 *
 * RECIPE for the ELF (docker + network; web/x64-alpine/image/git/build.sh)
 *   apk add --no-cache build-base linux-headers zlib-dev perl
 *   wget https://www.kernel.org/pub/software/scm/git/git-2.49.1.tar.xz
 *   make -j N NO_CURL=1 NO_OPENSSL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_TCLTK=1
 *        NO_PERL=1 NO_PYTHON=1 NO_INSTALL_HARDLINKS=1 NO_REGEX=1
 *        CFLAGS="-Os -fno-strict-aliasing" prefix=/usr
 *   make … prefix=/usr install DESTDIR=… ; strip --strip-all …/usr/bin/git
 *
 *   `strip --strip-all` is REQUIRED and is the opposite of the wl-demo rule:
 *   the unstripped ELF's `_start` is NOTYPE/size 0 and the direct backend
 *   refuses it ("entry point is not the start of a sized function"), while a
 *   stripped PIE still has its .dynsym/.rela, which is what the loader needs.
 *
 *   NO_CURL/NO_OPENSSL mean NO HTTPS: `git clone https://…` cannot work in the
 *   guest.  The row exists for local repositories.
 *
 * Usage
 *   node web/x64-alpine/image/build-git.mjs [--elf build/git.elf]
 *         [--lib <rootfs>/lib/ld-musl-x86_64.so.1 …] [--out build/git.wasm]
 *         [--x64lang <bin>] [--container <image-uya.c6img.gz>] [--keep-retry]
 * Exit 0 with the line `git: reproduces the firmware row byte for byte`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');			// web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');	// repo root

const { x64langDirectArgs } = await import(
	pathToFileURL(path.join(REPO, 'tools', 'x64-docker-guest.mjs')).href);
const firmware = await import(pathToFileURL(path.join(PAGE, 'web',
	'image-firmware.mjs')).href);

const ROW_PATH = '/usr/bin/git';
const PIN = {
	elfBytes: 4097368,
	elfSha256: '55b835046cbb3b0762bb9287a036bcab4166e5cbd66c3c97baaf239e5fd4e12b',
	moduleBytes: 110870549,
	moduleSha256: 'de1c9a2c46bf5ecea3d701d1aa7dbb0d69b84c4b3d61f1dc'
		+ '5c200937a49889f8',
	argv: ['git'],
};
/* The row's gzip form is recorded in docs/PROVENANCE.md as 8,772,610 B, but no
 * pin compares a .gz sha: a gzip byte string depends on the host zlib, so the
 * only reproducible artifact here is the module itself. */

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const fail = (code, msg, hints) => {
	const err = new Error(code + ': ' + msg);
	err.code = code;
	if (hints && hints.length) err.hints = hints;
	console.error(code + ': ' + msg);
	for (const h of hints || []) console.error('  ' + h);
	process.exit(1);
};

function opts(argv) {
	const o = {
		elf: path.join(REPO, 'build', 'git.elf'),
		out: path.join(REPO, 'build', 'git.wasm'),
		container: path.join(PAGE, 'image', 'image-uya.c6img.gz'),
		libs: [],
		x64lang: process.env.X64LANG_BIN || null,
		keepRetry: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const need = (j, name) => {
			if (j + 1 >= argv.length) fail('EARG', name + ' needs a value');
			return argv[j + 1];
		};
		switch (argv[i]) {
			case '--elf': o.elf = need(i, '--elf'); i++; break;
			case '--lib': o.libs.push(need(i, '--lib')); i++; break;
			case '--out': o.out = need(i, '--out'); i++; break;
			case '--container': o.container = need(i, '--container'); i++; break;
			case '--x64lang': o.x64lang = need(i, '--x64lang'); i++; break;
			case '--keep-retry': o.keepRetry = true; break;
			case '--help': case '-h':
				console.log(fs.readFileSync(new URL(import.meta.url), 'utf8')
					.split('\n').slice(0, 60)
					.map((l) => l.replace(/^ ?\*/, '')).join('\n'));
				process.exit(0);
				break;
			default: fail('EARG', 'unknown argument ' + argv[i]);
		}
	}
	return o;
}

/* ---------------------------------------------------------- tooling ---- */

function resolveX64lang(explicit) {
	const candidates = [explicit, process.env.X64LANG_BIN,
		path.join(REPO, 'build', 'x64lang')].filter((v) => typeof v === 'string'
		&& v.length > 0);
	for (const c of candidates) {
		if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
		const found = execFileSync('sh',
			['-c', 'command -v ' + JSON.stringify(c) + ' 2>/dev/null || true'],
			{ encoding: 'utf8' }).trim();
		if (found) return found;
	}
	return null;
}

/** One lift of `elf` with `libs` folded in.  Direct backend, soft MMU,
 * --lift-all, and `--argv git` baked into the initial stack: the argv string is
 * part of the artifact, so a different one is a different module. */
function lift(x64lang, elf, out, libs, argv) {
	const args = x64langDirectArgs({ elf, out, argv, libs, stats: true });
	const run = spawnSync(x64lang, args, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 256 * 1024 * 1024,
	});
	const text = String(run.stderr || '') + String(run.stdout || '');
	if (run.error || run.status !== 0 || !fs.existsSync(out)) {
		fail('ELIFT', 'x64lang refused the lift: ' + (text.trim()
			|| String((run.error && run.error.message)
				|| ('x64lang exited ' + run.status))).split('\n')[0],
			['command: ' + [x64lang, ...args].join(' ')]);
	}
	const stats = text.trim().split('\n').map((l) => l.trim())
		.filter((l) => /unsupported_insns=|stats /.test(l));
	return { wasm: fs.readFileSync(out), command: [x64lang, ...args].join(' '),
		stats };
}

/* ------------------------------------------------------ the two ways --- */

/** Lift the ELF twice: the second run must land on the same bytes, or the row
 * is not reproducible and `make git` would be a coin flip. */
function fromElf(o) {
	const x64lang = resolveX64lang(o.x64lang);
	if (!x64lang) {
		fail('EX64LANG', 'no x64lang binary (build/x64lang, $X64LANG_BIN or'
			+ ' --x64lang)', ['without a lifter the only route left is'
			+ ' --container extraction; delete ' + o.elf + ' to take it']);
	}
	const elf = fs.readFileSync(o.elf);
	const elfSha = sha256(elf);
	if (elf.length !== PIN.elfBytes || elfSha !== PIN.elfSha256) {
		fail('EELF', o.elf + ' is not the ELF the row was lifted from',
			['want ' + PIN.elfBytes + ' B sha256 ' + PIN.elfSha256,
				'got  ' + elf.length + ' B sha256 ' + elfSha,
				'rebuild it with web/x64-alpine/image/git/build.sh']);
	}
	const libs = o.libs.length ? o.libs : DEFAULT_LIBS;
	for (const lib of libs) {
		if (!fs.existsSync(lib)) {
			fail('ELIB', 'closure library not found: ' + lib,
				['pass --lib <rootfs>/usr/lib/libz.so.1 … for every DSO,'
					+ ' or remove ' + o.elf + ' to extract instead']);
		}
	}
	const first = lift(x64lang, o.elf, o.out, libs, PIN.argv);
	const retryPath = o.out + '.retry';
	const second = lift(x64lang, o.elf, retryPath, libs, PIN.argv);
	const same = sha256(first.wasm) === sha256(second.wasm)
		&& first.wasm.length === second.wasm.length;
	if (!o.keepRetry) {
		try { fs.rmSync(retryPath); } catch { /* gone */ }
	}
	if (!same) {
		fail('ENONDET', 'the same ELF lifted twice gave two modules',
			['a ' + sha256(first.wasm) + ' (' + first.wasm.length + ' B)',
				'b ' + sha256(second.wasm) + ' (' + second.wasm.length + ' B)',
				'kept for comparison: ' + (o.keepRetry ? retryPath : 'deleted')]);
	}
	return {
		wasm: first.wasm, mode: 'lifted from ' + o.elf, command: first.command,
		stats: first.stats, note: 'two independent lifts, byte-identical',
	};
}

/** No ELF: take the module out of the published container itself. */
function fromContainer(o) {
	if (!fs.existsSync(o.container)) {
		fail('ECONT', 'no container at ' + o.container);
	}
	const parsed = firmware.parseFirmwareContainerAny(
		zlib.gunzipSync(fs.readFileSync(o.container)));
	const row = (parsed.manifest.modules || [])
		.find((m) => m.path === ROW_PATH);
	if (!row) {
		fail('EROW', 'the container has no ' + ROW_PATH + ' module row',
			[(parsed.manifest.modules || []).length + ' rows: '
				+ (parsed.manifest.modules || []).map((m) => m.path).join(' ')]);
	}
	const wasm = parsed.modules.get(ROW_PATH);
	if (!wasm) fail('EROW', 'the row names no module bytes in the blob');
	if (row.kind !== 'program'
		|| JSON.stringify(row.argv) !== JSON.stringify(PIN.argv)) {
		fail('EROW', 'the row is not the promoted program this script pins',
			['kind ' + row.kind + ' argv ' + JSON.stringify(row.argv)]);
	}
	return {
		wasm: Buffer.from(wasm), mode: 'extracted from ' + o.container,
		command: null, stats: [],
		note: 'row elfSha256 ' + row.elfSha256 + ', tableBase ' + row.tableBase,
	};
}

/* ------------------------------------------------------------- main ------ */

const DEFAULT_LIBS = [
	'/lib/ld-musl-x86_64.so.1', '/usr/lib/libz.so.1',
];

const o = opts(process.argv.slice(2));
/* x64lang writes the module through a sibling .tmp file, so the output
 * directory has to exist BEFORE the lift, not after it. */
fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
const built = fs.existsSync(o.elf) ? fromElf(o) : fromContainer(o);
fs.writeFileSync(o.out, built.wasm);

const got = built.wasm.length;
const gotSha = sha256(built.wasm);
if (got !== PIN.moduleBytes || gotSha !== PIN.moduleSha256) {
	fail('EPIN', o.out + ' does not reproduce the firmware row',
		['want ' + PIN.moduleBytes + ' B  sha256 ' + PIN.moduleSha256,
			'got  ' + got + ' B  sha256 ' + gotSha,
			'mode: ' + built.mode,
			'the row is row 10 of web/x64-alpine/image/image-uya.c6img.gz']);
}
console.log('mode:   ' + built.mode + ' (' + built.note + ')');
if (built.command) console.log('lift:   ' + built.command);
for (const line of built.stats) console.log('        ' + line);
for (const f of [o.out]) {
	console.log('  ' + path.relative(REPO, f).padEnd(26)
		+ String(fs.statSync(f).size).padStart(11) + ' B  sha256 '
		+ sha256(fs.readFileSync(f)).slice(0, 16) + '…');
}
console.log('git: reproduces the firmware row byte for byte (' + got
	+ ' B, sha256 ' + gotSha + ')');
