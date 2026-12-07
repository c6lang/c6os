#!/usr/bin/env node
/*
 * all-applets.mjs — the exhaustive native-vs-wasm parity suite for every
 * BusyBox applet in busybox:1.36.1-uclibc (405 cases, one per applet).
 *
 * This is the all-applet arm of tools/x64lang-parity.mjs: the harness patches
 * that file with a `suite --all-applets [--backend ...]` dispatch that calls
 * `runAllApplets()` exported from here (see tools/parity/HARNESS.md).  It can
 * also run standalone:
 *
 *   node tools/parity/all-applets.mjs --backend ir \
 *     --guest build/parity/guest.wasm --firmware build/parity/guest.c6img.gz
 *
 * WHAT IS COMPARED
 *   The same program, argv, stdin, env and fixture tree, on
 *     native: `docker run --rm --network none <image> busybox <argv...>`
 *             inside the same fixture tree, and
 *     wasm:   the x64lang guest booted through web/x64-alpine/web/adapter.mjs.
 *   Both sides collect stdout+stderr in write order (the guest console has a
 *   single write channel, so the merged stream is the strictest comparable
 *   object) and the exit code.  A case is byte-identical only when both match
 *   after the declared normalizers; nothing else is normalized.
 *
 *   --jobs N        parallel cases (default 4)
 *   --timeout-ms N  per-case timeout (default 20000); a timeout is
 *                   FAILED-TIMEOUT, a failure, never a skip
 *   --filter RE     only applets whose name matches RE
 *   --list          print `applet<TAB>argv-json` for every entry
 *   --dry-run       validate corpus + fixtures and print the plan; no docker
 *   --json FILE     write the machine-readable per-case result document
 *   --native-only / --wasm-only   diagnose one side only
 *   --backend B     recorded provenance (ir|auto|direct); the guest artifact
 *                   itself is built by tools/x64-docker-guest.mjs
 *
 * EXIT CODES
 *   0 every case byte-identical (and every exclusion carries a reason)
 *   1 any mismatch, FAILED-TIMEOUT, or unexplained exclusion
 *   2 usage or environment error (missing guest/docker, bad corpus)
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { guestStampPath, guestStampProblem, readGuestStamp, resolveX64lang, x64langIdentity } from '../x64-docker-guest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const CORPUS = path.join(HERE, 'applets.json');
const TREE_DIR = path.join(HERE, 'tree');
const TREE_MANIFEST = path.join(HERE, 'tree.json');
export const EXPECTED_APPLETS = 405;

const DEFAULT_ENV = {
	PATH: '/bin:/usr/bin:/sbin:/usr/sbin',
	TERM: 'dumb',
	TZ: 'UTC',
	COLUMNS: '80',
};

/* Declared normalizers: only inherently non-reproducible bytes may be
 * normalized, and every case that uses one must carry a `reason`.
 *
 * The flag-bearing cases added for `df -h`, `du -h`, `ls -lh` and `free -m`
 * are about *whether the binary accepts the flag and which format it then
 * chose*, not about the capacity/memory of the machine they run on.  The
 * numbers those applets print come from statvfs(2)/stat(2) block accounting
 * and /proc/meminfo, so they differ between the docker host, the guest ImageFs
 * and any other machine -- `df` even sees a different mount table (hundreds
 * of rows on the docker host, one `rootfs /` row or none in the guest).
 * Each rule keeps the bytes that encode the program's decision (the header,
 * the labels, the paths) and replaces only the host measurements.  A guest
 * that refuses the flag prints usage text instead of a table and fails these
 * cases, which is the regression they exist for. */
export const NORMALIZERS = {
	/* `ls -l`: the `total N` line is allocated-block accounting (bytes on
	 * the docker host vs ImageFs); with -h it is also unit-suffixed
	 * (`total 56K`), so the whole line is normalized. */
	'total-line': (text) => text.replace(/^total .*$/gm, 'total <N>'),
	/* `df -h`: keep only the header line, i.e. the format the applet chose
	 * for -h ("Filesystem ... Size ... Used ... Available ... Use% ...
	 * Mounted on").  The body is not comparable at all: the docker host
	 * reports hundreds of mount-table rows, the guest's rootfs reports one
	 * `rootfs /` row or none, and every number is statvfs(2) capacity of that
	 * machine.  A guest that rejects -h prints usage text, whose *first*
	 * line ("df: unrecognized option: h") is not the header, so it fails. */
	'df-table': (text) => (text.split('\n')[0] || '') + '\n',
	/* `free -m`: keep the header labels and the "Mem:"/"Swap:" rows, replace
	 * every measurement with <N> and collapse the column padding (the
	 * padding is a function of the digit count, which is the host's memory
	 * size).  Label set, column count and line count still have to match. */
	'free-table': (text) => text.replace(/\d+/g, '<N>')
		.replace(/[ \t]+/g, ' ').replace(/^ | $/gm, ''),
	/* `du -h`: keep the path; `<size>` is allocated-block accounting
	 * (ImageFs vs overlayfs) and the human unit is exactly what -h chose,
	 * which the applet-format check below still verifies is not usage text.
	 * Only the size column of a real `du` row is touched (`<size>\t<path>`),
	 * so a guest that rejected -h keeps its usage text and fails. */
	'du-size': (text) => text.replace(/^\S+(?=\t)/gm, '<size>'),
};

/* ------------------------------------------------------------------------ *
 * Corpus loading / validation (shared with the test suite).
 * ------------------------------------------------------------------------ */
export function loadCorpus() {
	const entries = JSON.parse(fs.readFileSync(CORPUS, 'utf8'));
	if (!Array.isArray(entries)) throw new Error('applets.json must be an array');
	return entries;
}

export function loadTree() {
	return JSON.parse(fs.readFileSync(TREE_MANIFEST, 'utf8'));
}

export function validateCorpus(entries, tree) {
	const problems = [];
	if (entries.length !== EXPECTED_APPLETS) {
		problems.push('corpus has ' + entries.length + ' entries, expected ' + EXPECTED_APPLETS);
	}
	const names = new Set();
	const treeByPath = new Map(tree.entries.map((e) => [e.path, e]));
	for (const e of entries) {
		const where = 'applet ' + JSON.stringify(e.applet);
		if (typeof e.applet !== 'string' || !e.applet) problems.push(where + ': missing applet');
		if (names.has(e.applet)) problems.push(where + ': duplicate');
		names.add(e.applet);
		if (!Array.isArray(e.argv) || !e.argv.length || typeof e.argv[0] !== 'string' || !e.argv[0]) {
			problems.push(where + ': argv must be a non-empty string array');
		} else if (e.argv[0] !== e.applet && e.argv[0] !== 'sh') {
			/* A handful of applets are exercised through `sh -c` because the
			 * real work is a short sequence (cp && stat, yes | head, ...). */
			problems.push(where + ': argv[0] must be the applet or sh (got ' + e.argv[0] + ')');
		}
		if (e.reason !== undefined && typeof e.reason !== 'string') {
			problems.push(where + ': reason must be a string');
		}
		for (const [dest, src] of Object.entries(e.files || {})) {
			if (!dest.startsWith('/')) problems.push(where + ': files key must be absolute: ' + dest);
			const rel = path.relative(TREE_DIR, path.resolve(REPO, src));
			if (!treeByPath.has(rel)) problems.push(where + ': files source not in tree.json: ' + src);
			if (!fs.existsSync(path.resolve(REPO, src))) problems.push(where + ': files source missing: ' + src);
		}
		if (e.stdinFile !== undefined) {
			if (typeof e.stdinFile !== 'string' || !fs.existsSync(path.resolve(REPO, e.stdinFile))) {
				problems.push(where + ': stdinFile missing: ' + e.stdinFile);
			}
		}
		if (e.normalize !== undefined) {
			if (!Array.isArray(e.normalize) || !e.normalize.length) {
				problems.push(where + ': normalize must be a non-empty array');
			}
			for (const rule of e.normalize || []) {
				if (!NORMALIZERS[rule]) problems.push(where + ': unknown normalizer ' + rule);
			}
			if (!e.reason) problems.push(where + ': normalize without a reason');
		}
	}
	return problems;
}

/* ------------------------------------------------------------------------ *
 * Fixture archive for the native image.  Built from tree.json so mode, mtime
 * and ownership are the same on both sides (docker cp alone would copy the
 * host uid/mode and silently skew `ls -l`/`stat`).
 * ------------------------------------------------------------------------ */
function octal(value, width) {
	return value.toString(8).padStart(width - 1, '0') + '\0';
}

function tarHeader({ name, mode, size = 0, mtime, type = '0', linkname = '' }) {
	const h = Buffer.alloc(512, 0);
	h.write(name, 0, 100, 'utf8');
	h.write(octal(mode, 8), 100, 8, 'ascii');
	h.write(octal(0, 8), 108, 8, 'ascii');
	h.write(octal(0, 8), 116, 8, 'ascii');
	h.write(octal(size, 12), 124, 12, 'ascii');
	h.write(octal(mtime, 12), 136, 12, 'ascii');
	h.write('        ', 148, 8, 'ascii');
	h.write(type, 156, 1, 'ascii');
	h.write(linkname, 157, 100, 'utf8');
	h.write('ustar\0', 257, 6, 'ascii');
	h.write('00', 263, 2, 'ascii');
	h.write('root', 265, 32, 'ascii');
	h.write('root', 297, 32, 'ascii');
	h.write(octal(0, 8), 329, 8, 'ascii');
	h.write(octal(0, 8), 337, 8, 'ascii');
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += h[i];
	h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
	return h;
}

export function buildFixtureTar(tree) {
	const epoch = Math.floor(tree.epochMs / 1000);
	const add = (parts, header, data) => {
		parts.push(tarHeader({ ...header, size: data ? data.length : 0 }));
		if (data && data.length) {
			parts.push(data);
			const pad = (512 - (data.length % 512)) % 512;
			if (pad) parts.push(Buffer.alloc(pad));
		}
	};
	const parts = [];
	add(parts, { name: 'fixture', mode: 0o755, mtime: epoch, type: '5' });
	add(parts, { name: 'work', mode: 0o755, mtime: epoch, type: '5' });
	for (const row of tree.entries) {
		const file = path.join(TREE_DIR, row.path);
		if (row.type === 'symlink') {
			add(parts, { name: 'fixture/' + row.path, mode: 0o777, mtime: epoch, type: '2', linkname: row.target });
		} else if (row.hardlink) {
			add(parts, { name: 'fixture/' + row.path, mode: row.mode, mtime: epoch, type: '1', linkname: 'fixture/' + row.hardlink });
		} else {
			add(parts, { name: 'fixture/' + row.path, mode: row.mode, mtime: epoch, type: '0' }, fs.readFileSync(file));
		}
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

/* ------------------------------------------------------------------------ *
 * Child mode: boot one guest case (isolated process so a trap/hang cannot
 * wedge the suite) and print one JSON line.
 * ------------------------------------------------------------------------ */
/* The guest console: fd 1/2, and whatever the guest opens on /dev/tty.  The
 * case's stdin is *not* scripted into it -- it is a real kernel pipe installed
 * by the adapter from `createRuntime({ stdin })`, because that is what the
 * native side has (`docker run -i` with a piped script).  A console fd 0 made
 * isatty(0) true and busybox bc/dc printed their banner and echoed the script:
 * a guest-only difference the comparison must not see. */
class ScriptedTty {
	constructor(input = Buffer.alloc(0)) {
		this.input = Buffer.from(input);
		this.pos = 0;
		this.chunks = [];
	}
	read(max) {
		const n = Math.min(max, this.input.length - this.pos);
		const out = this.input.subarray(this.pos, this.pos + n);
		this.pos += n;
		return new Uint8Array(out);
	}
	readInto(dst, off, len) {
		const b = this.read(len);
		dst.set(b, off);
		return b.length;
	}
	/* An unscripted console answers "end of file", not "nothing yet": a read
	 * returns 0 and poll(2) reports POLLIN|POLLHUP.  Returning 0 forever made a
	 * guest that probes the console before reading it -- busybox bc/dc wait for
	 * a line that way -- spin on poll(0) until the case timed out, while the
	 * same program on a real empty stdin sees EOF and exits. */
	poll() { return this.pos < this.input.length ? 0x1 : 0x1 | 0x10; }
	pollWait() { return 0; }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	setTermios() {}
	windowSize() { return { cols: 80, rows: 24 }; }
	output() { return Buffer.concat(this.chunks); }
}

async function wasmCase(specFile) {
	const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
	let result;
	try {
		const { createRuntime } = await import(pathToFileURL(path.join(BASE, 'web', 'adapter.mjs')).href);
		const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
		const { parseFirmwareContainer } = await import(pathToFileURL(path.join(BASE, 'web', 'image-firmware.mjs')).href);

		const raw = fs.readFileSync(spec.firmware);
		const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
		const container = parseFirmwareContainer(bytes);
		const manifest = JSON.parse(JSON.stringify(container.manifest));
		let blob = Buffer.from(container.blob);
		const have = new Set(manifest.entries.map((e) => e.path));
		const addDir = (p) => {
			if (have.has(p)) return;
			manifest.entries.push({ path: p, kind: 'dir', mode: 0o755, mtimeMs: spec.epochMs });
			have.add(p);
		};
		addDir('/work');
		addDir('/fixture');
		/* The wasm side always carries the *whole* committed tree, exactly like
		 * the native image; entry.files records which fixtures a case reads but
		 * must not be used to build a smaller overlay (a glob or `ls` would then
		 * see a different directory than the native side). */
		for (const row of spec.tree) {
			const dest = '/fixture/' + row.path;
			if (row.type === 'symlink') {
				manifest.entries.push({ path: dest, kind: 'symlink', target: row.target,
					mode: 0o777, mtimeMs: spec.epochMs });
			} else if (row.hardlink) {
				manifest.entries.push({ path: dest, kind: 'file', mode: row.mode,
					offset: 0, bytes: 0, hardlink: '/fixture/' + row.hardlink,
					mtimeMs: spec.epochMs });
			} else {
				const data = fs.readFileSync(path.join(TREE_DIR, row.path));
				const off = blob.length;
				blob = Buffer.concat([blob, data]);
				manifest.entries.push({ path: dest, kind: 'file', mode: row.mode,
					offset: off, bytes: data.length, mtimeMs: spec.epochMs });
			}
		}
		const fsObj = new ImageFs(manifest, blob);
		fsObj.cwd = '/work';
		/* The console: fd 1/2, and whatever the guest opens on /dev/tty.  The
		 * case's stdin is *not* scripted into it -- see the class comment. */
		const tty = new ScriptedTty();
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm')),
			guestWasm: fs.readFileSync(spec.guest),
			tty,
			/* The native side runs `docker run -i`, i.e. a pipe on fd 0 with
			 * exactly these bytes and then EOF.  The adapter installs the same
			 * thing (a kernel pipe on fd 0), so isatty(0) is false and
			 * fstat(0) says S_IFIFO on both sides. */
			stdin: Buffer.from(spec.stdin || '', 'base64'),
			fs: fsObj,
			argv: ['/bin/busybox', ...spec.argv],
			envp: spec.envp,
			log: () => {},
		});
		let rc = null;
		let trap = null;
		let stats = null;
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String(err && err.message ? err.message : err);
		}
		/* A direct module reports a bad guest address / structural trap through
		 * env.__x64_bad_addr / env.__x64_trap, and the adapter turns that into
		 * a GuestExit plus a record in stats().traps -- the exit code alone
		 * (134/132) cannot say *where* the emitter stopped, and the trap is
		 * exactly what the baseline has to name per case. */
		try {
			stats = typeof rt.stats === 'function' ? rt.stats() : null;
		} catch (statsErr) {
			stats = { traps: [], statsError: String(statsErr && statsErr.message || statsErr) };
		}
		const traps = Array.isArray(stats && stats.traps) ? stats.traps.slice(-4) : [];
		const lastTrap = traps.length ? String(traps[traps.length - 1].message || '') : '';
		if (!trap && lastTrap && /x64lang: (bad guest address|guest trap)/i.test(lastTrap)) trap = lastTrap;
		result = { rc, trap, out: tty.output().toString('base64'), traps,
			mmu: stats ? stats.mmu ?? null : null,
			statsError: stats && stats.statsError ? stats.statsError : null };
	} catch (err) {
		result = { rc: null, trap: String(err && err.stack ? err.stack : err), out: '' };
	}
	process.stdout.write('@@PARITY@@' + JSON.stringify(result) + '\n');
}

/* ------------------------------------------------------------------------ *
 * Side runners.
 * ------------------------------------------------------------------------ */
function docker(args, opts = {}) {
	return spawnSync('docker', args, { encoding: 'utf8', timeout: 300000, ...opts });
}

function ensureNativeImage(image, tree, log) {
	const treeHash = createHash('sha256')
		.update(JSON.stringify(tree))
		/* Bump when the extraction recipe below changes: the tag is the cache
		 * key, and an image built by an older recipe must not be reused. */
		.update('|fixture-mtime-v2')
		.digest('hex').slice(0, 16);
	const tag = 'c6os/parity-fixtures:' + treeHash;
	const probe = docker(['image', 'inspect', tag]);
	if (probe.status === 0) return tag;
	const tar = buildFixtureTar(tree);
	const tarPath = path.join(os.tmpdir(), 'parity-fixtures-' + process.pid + '.tar');
	fs.writeFileSync(tarPath, tar);
	const name = 'c6os-parity-fixtures-' + process.pid;
	docker(['rm', '-f', name]);
	const started = docker(['run', '-d', '--name', name, image, 'sleep', '120']);
	if (started.status !== 0) {
		throw new Error('cannot start docker container for the fixture image: ' + started.stderr);
	}
	try {
		const cp = docker(['cp', tarPath, name + ':/tmp/parity-fixtures.tar']);
		if (cp.status !== 0) throw new Error('docker cp failed: ' + cp.stderr);
		/* tar gives every archived entry its recorded mtime -- except a
		 * symlink: applying a time to a link needs lutimes/utimensat with
		 * AT_SYMLINK_NOFOLLOW, which the extractor does not use, so /fixture/link
		 * kept the *extraction* time and `ls -l` printed today's date on the
		 * native side while both sides' manifest says epoch.  tree.json's
		 * mtimeMs is the contract for both sides, so pin the links explicitly. */
		const epochSec = Math.floor(tree.epochMs / 1000);
		const ex = docker(['exec', name, 'sh', '-c',
			'tar xf /tmp/parity-fixtures.tar -C / && rm /tmp/parity-fixtures.tar' +
			` && find /fixture -type l -exec touch -h -d @${epochSec} {} +`]);
		if (ex.status !== 0) throw new Error('fixture extraction failed: ' + ex.stderr);
		const commit = docker(['commit', name, tag]);
		if (commit.status !== 0) throw new Error('docker commit failed: ' + commit.stderr);
	} finally {
		docker(['rm', '-f', name]);
		fs.rmSync(tarPath, { force: true });
	}
	log('native fixture image: ' + tag);
	return tag;
}

function spawnAsync(cmd, args, { stdin, timeoutMs, cwd, env }) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
		const out = [];
		const err = [];
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, timeoutMs);
		child.stdout.on('data', (d) => out.push(d));
		child.stderr.on('data', (d) => err.push(d));
		child.on('error', (e) => {
			clearTimeout(timer);
			resolve({ spawnError: String(e && e.message ? e.message : e), out: Buffer.concat(out), err: Buffer.concat(err), rc: null, timedOut });
		});
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			resolve({ rc: code, signal, timedOut, out: Buffer.concat(out), err: Buffer.concat(err) });
		});
		if (stdin) child.stdin.end(stdin);
		else child.stdin.end();
	});
}

async function runNative(entry, cfg) {
	const args = ['run', '--rm', '--network', 'none', '-i', '-w', '/work'];
	for (const [k, v] of Object.entries(DEFAULT_ENV)) args.push('-e', k + '=' + v);
	for (const [k, v] of Object.entries(entry.env || {})) args.push('-e', k + '=' + v);
	args.push(cfg.image, 'sh', '-c', 'exec "$@" 2>&1', 'sh', 'busybox', ...entry.argv);
	const stdin = entry.stdinFile ? fs.readFileSync(path.resolve(REPO, entry.stdinFile)) : null;
	const r = await spawnAsync('docker', args, { stdin, timeoutMs: cfg.timeoutMs });
	return { rc: r.rc, out: r.out, err: r.err, timedOut: r.timedOut, spawnError: r.spawnError };
}

async function runWasm(entry, cfg, tree) {
	const specFile = path.join(os.tmpdir(), 'parity-case-' + process.pid + '-' +
		createHash('sha1').update(entry.applet).digest('hex') + '.json');
	const spec = {
		guest: cfg.guest,
		firmware: cfg.firmware,
		epochMs: tree.epochMs,
		argv: entry.argv,
		envp: Object.entries({ ...DEFAULT_ENV, ...(entry.env || {}) }).map(([k, v]) => k + '=' + v),
		stdin: entry.stdinFile ? fs.readFileSync(path.resolve(REPO, entry.stdinFile)).toString('base64') : '',
		tree: tree.entries,
	};
	fs.writeFileSync(specFile, JSON.stringify(spec));
	try {
		const r = await spawnAsync(process.execPath, [fileURLToPath(import.meta.url), '--wasm-case', specFile], {
			timeoutMs: cfg.timeoutMs,
			cwd: REPO,
		});
		if (r.timedOut) return { rc: null, out: Buffer.alloc(0), timedOut: true };
		const line = r.out.toString('utf8').split('\n').find((l) => l.startsWith('@@PARITY@@'));
		if (!line) {
			return { rc: null, out: r.out, wasmError: 'no @@PARITY@@ line; stderr=' + r.err.toString('utf8').slice(0, 400) };
		}
		const doc = JSON.parse(line.slice('@@PARITY@@'.length));
		return { rc: doc.rc, out: Buffer.from(doc.out || '', 'base64'), trap: doc.trap,
			traps: Array.isArray(doc.traps) ? doc.traps : [], timedOut: false };
	} finally {
		fs.rmSync(specFile, { force: true });
	}
}

function normalizeText(entry, buf) {
	let text = Buffer.from(buf).toString('utf8');
	for (const rule of entry.normalize || []) text = NORMALIZERS[rule](text);
	return Buffer.from(text, 'utf8');
}

function firstDiff(a, b) {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
	return n === a.length && n === b.length ? -1 : n;
}

function hexWindow(buf, offset, radius = 40) {
	const start = Math.max(0, offset - radius);
	const end = Math.min(buf.length, offset + radius);
	const hex = [...buf.subarray(start, end)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
	return '@' + start + ': ' + hex;
}

/* Which sides a run needs.  A diagnostic run is one side only; the old code
 * nulled *both* and then dereferenced the missing one (--wasm-only crashed
 * with "Cannot read properties of null (reading 'rc')" instead of running the
 * guest), so the selection is one pure function the tests can pin. */
export function selectSides(cfg) {
	return { native: !cfg.wasmOnly, wasm: !cfg.nativeOnly };
}

/* Classify one non-identical case by *cause*, not by applet: the baseline's
 * job is to order the x64lang work list.  The emitter's own diagnostics are
 * the most specific signal (a direct module reports `bad guest address A
 * width W` from env.__x64_bad_addr and `guest trap at PC reason N` from
 * env.__x64_trap), so they win over the exit code.  Everything else is
 * classified from what the guest actually printed.  Pure function: every rule
 * below is pinned by tools/x64lang-parity-applets.test.mjs. */
export function classifyFailure(result) {
	if (!result) return { cause: 'harness', key: 'no result' };
	if (result.status === 'IDENTICAL' || result.status === 'native-only' || result.status === 'wasm-only') {
		return { cause: 'ok', key: 'ok' };
	}
	if (result.status === 'FAILED-TIMEOUT') return { cause: 'timeout', key: result.side + ' timeout' };
	if (result.status === 'FAILED-SPAWN') return { cause: 'harness', key: 'spawn: ' + String(result.detail || '').slice(0, 80) };
	const trap = String((result.context && result.context.wasmTrap) || result.trap || '');
	const bad = /bad guest address (0x[0-9a-f]+) width (0x[0-9a-f]+)/i.exec(trap);
	if (bad) return { cause: 'emitter-bad-address', key: `bad-address ${bad[1]} w${bad[2]}`, addr: bad[1], width: bad[2] };
	const guest = /guest trap at (0x[0-9a-f]+) reason (\d+)/i.exec(trap);
	if (guest) return { cause: 'emitter-trap', key: `trap ${guest[1]} reason ${guest[2]}`, pc: guest[1], reason: Number(guest[2]) };
	const text = String((result.context && result.context.wasmText) || '');
	if (/Maximum call stack size exceeded|RangeError|Asyncify/i.test(trap)) {
		return { cause: 'emitter-recursion', key: 'host stack exhaustion (runaway lifted recursion)' };
	}
	if (result.wasmRc === null || result.wasmRc === undefined) {
		return { cause: 'harness', key: 'no wasm result: ' + (trap.split('\n')[0] || 'unknown').slice(0, 80) };
	}
	if (/Function not implemented|not implemented/i.test(text)) return { cause: 'host-enosys', key: 'missing syscall (-ENOSYS)' };
	if (result.offset === null || result.offset === undefined) return { cause: 'exit-code', key: `rc ${result.nativeRc} -> ${result.wasmRc}` };
	return { cause: 'behaviour', key: 'same rc, different bytes' };
}

async function runCase(entry, cfg, tree) {
	const sides = selectSides(cfg);
	const [native, wasm] = await Promise.all([
		sides.native ? runNative(entry, cfg) : Promise.resolve(null),
		sides.wasm ? runWasm(entry, cfg, tree) : Promise.resolve(null),
	]);
	const result = {
		applet: entry.applet,
		argv: entry.argv,
		normalize: entry.normalize || [],
		excluded: !!(entry.reason && entry.reason.startsWith('excluded:')),
		reason: entry.reason,
	};
	if (native && native.timedOut) return { ...result, status: 'FAILED-TIMEOUT', side: 'native', detail: 'native timed out after ' + cfg.timeoutMs + ' ms' };
	if (wasm && wasm.timedOut) return { ...result, status: 'FAILED-TIMEOUT', side: 'wasm', detail: 'wasm timed out after ' + cfg.timeoutMs + ' ms' };
	if (native && native.spawnError) return { ...result, status: 'FAILED-SPAWN', side: 'native', detail: native.spawnError };
	if (wasm && wasm.wasmError) return { ...result, status: 'FAILED-SPAWN', side: 'wasm', detail: wasm.wasmError };
	if (cfg.nativeOnly) return { ...result, status: 'native-only', rc: native.rc, out: native.out, native };
	if (cfg.wasmOnly) return { ...result, status: 'wasm-only', rc: wasm.rc, out: wasm.out, wasm };
	const nOut = normalizeText(entry, native.out);
	const wOut = normalizeText(entry, wasm.out);
	const offset = firstDiff(nOut, wOut);
	const rcSame = native.rc === wasm.rc;
	if (offset === -1 && rcSame) {
		return { ...result, status: 'IDENTICAL', bytes: nOut.length, rc: native.rc };
	}
	const m = {
		...result,
		status: 'MISMATCH',
		nativeRc: native.rc,
		wasmRc: wasm.rc,
		offset: offset < 0 ? null : offset,
		lengths: { native: nOut.length, wasm: wOut.length },
		stream: 'stdout+stderr',
		context: {
			native: offset < 0 ? '(identical stream; exit code differs)' : hexWindow(nOut, offset),
			wasm: offset < 0 ? '(identical stream; exit code differs)' : hexWindow(wOut, offset),
			nativeText: JSON.stringify(nOut.subarray(0, 160).toString('utf8')),
			wasmText: JSON.stringify(wOut.subarray(0, 160).toString('utf8')),
			wasmTrap: wasm.trap || null,
			wasmTraps: Array.isArray(wasm.traps) ? wasm.traps : [],
		},
	};
	m.cause = classifyFailure(m);
	return m;
}

/* ------------------------------------------------------------------------ *
 * Guest provenance.
 * ------------------------------------------------------------------------ */

/** The documented one-shot build of the parity guest (`docs/parity.md` §7). */
export function guestBuildCommand({ image, guest, firmware, x64lang }) {
	const argv = ['node', path.join(REPO, 'tools', 'x64-docker-guest.mjs'), image,
		'--out', path.relative(REPO, guest) || guest,
		'--firmware', path.relative(REPO, firmware) || firmware];
	if (x64lang) argv.push('--x64lang', x64lang);
	return argv;
}

/**
 * Make sure the guest the corpus is about to run was lifted by the x64lang in
 * use.
 *
 * A direct guest *is* one compiler's output, so a `build/parity/guest.wasm`
 * left over from an older x64lang is a different program than the corpus
 * means to run.  That is not hypothetical: a guest lifted before x64lang
 * 54747b8 (guest indirect jumps dispatched through the funcref table) faults
 * inside uclibc's `memmove` -- the jump table in `bb_show_usage` -- with
 * `bad guest address 0x7fffff00fff8 width 0x8`, which is 303 of the 405
 * applets, all of them `--help`/usage shapes, reported as emitter bugs that
 * the current x64lang does not have.  So a stamp mismatch rebuilds the
 * artifact instead of scoring it, and `--no-build` is the loud version of the
 * same check for anyone who wants to inspect the stale file itself.
 *
 * `options.explicit` (the caller passed `--guest`) never touches the file: a
 * hand-lifted module is a legitimate bisect tool, it only gets a note.
 */
export function ensureGuestCurrent(cfg, options = {}) {
	const rel = path.relative(REPO, cfg.guest) || cfg.guest;
	const state = () => (fs.existsSync(cfg.guest)
		? guestStampProblem(readGuestStamp(cfg.guest), options.identity, cfg.guest)
		: 'not built yet');
	if (options.explicit) {
		const problem = state();
		if (problem) cfg.log(`[all-applets] note: --guest ${rel}: ${problem}`);
		return { rebuilt: false, problem };
	}
	let problem = state();
	if (!problem) return { rebuilt: false, problem: '' };
	const cmd = guestBuildCommand({
		image: cfg.image, guest: cfg.guest, firmware: cfg.firmware,
		x64lang: options.identity && options.identity.path,
	});
	if (cfg.noBuild) {
		throw new Error(`guest wasm is not current: ${rel}: ${problem}\n` +
			`  rebuild it with: ${cmd.join(' ')}\n` +
			'  (--no-build was given, so the stale artifact stays where it is)');
	}
	cfg.log(`[all-applets] guest ${rel}: ${problem} -- rebuilding with ${cmd.join(' ')}`);
	const built = spawnSync(cmd[0], cmd.slice(1), { cwd: REPO, encoding: 'utf8' });
	if (built.status !== 0) {
		throw new Error(`guest rebuild failed (${problem}): ${cmd.join(' ')}\n` +
			`${(built.stderr || built.stdout || '').trim()}`);
	}
	problem = state();
	if (problem) throw new Error(`guest rebuild left an unusable artifact: ${rel}: ${problem}`);
	cfg.log(`[all-applets] guest ${rel} rebuilt (${Number(fs.statSync(cfg.guest).size)} B)`);
	return { rebuilt: true, problem: '' };
}

/** The x64lang identity the stamp is checked against, or null on a host
 *  without one (the check then only covers the wasm on disk). */
function guestIdentity(cfg) {
	try {
		return x64langIdentity(null);
	} catch (err) {
		cfg.log('[all-applets] note: no x64lang to compare the guest stamp with (' +
			String(err && err.message ? err.message.split('\n')[0] : err).slice(0, 120) +
			'); set X64LANG_BIN to check provenance');
		return null;
	}
}

/* ------------------------------------------------------------------------ *
 * Suite driver.
 * ------------------------------------------------------------------------ */
export async function runAllApplets(options = {}) {
	const cfg = {
		jobs: options.jobs || 4,
		timeoutMs: options.timeoutMs || 20000,
		filter: options.filter || null,
		image: options.image || 'busybox:1.36.1-uclibc',
		guest: options.guest || path.join(REPO, 'build', 'parity', 'guest.wasm'),
		firmware: options.firmware || path.join(REPO, 'build', 'parity', 'guest.c6img.gz'),
		backend: options.backend || 'ir',
		nativeOnly: !!options.nativeOnly,
		wasmOnly: !!options.wasmOnly,
		noBuild: !!options.noBuild,
		dryRun: !!options.dryRun,
		repro: !!options.repro,
		log: options.log || ((s) => process.stdout.write(s + '\n')),
		jsonFile: options.jsonFile || '',
	};
	const entries = loadCorpus();
	const tree = loadTree();
	const problems = validateCorpus(entries, tree);
	if (problems.length) {
		for (const p of problems) cfg.log('[all-applets] corpus: ' + p);
		throw new Error('corpus validation failed (' + problems.length + ' problem(s))');
	}
	let cases = entries;
	if (cfg.filter) {
		const re = new RegExp(cfg.filter);
		cases = entries.filter((e) => re.test(e.applet));
		if (!cases.length) throw new Error('--filter matched no applet');
	}
	const excluded = entries.filter((e) => e.reason && e.reason.startsWith('excluded:'));
	const unexplained = excluded.filter((e) => !e.reason.replace(/^excluded:\s*/, '').trim());
	if (unexplained.length) {
		throw new Error(unexplained.length + ' unexplained exclusion(s)');
	}
	cfg.log('[all-applets] corpus: ' + entries.length + ' applets (' + cases.length +
		' selected), ' + excluded.length + ' functional exclusions, backend=' + cfg.backend);
	if (cfg.dryRun) {
		cfg.log('[all-applets] dry-run: corpus and fixtures valid; would run ' +
			cases.length + ' case(s) with jobs=' + cfg.jobs + ' timeout=' + cfg.timeoutMs + ' ms');
		return { cases: [], entries, excluded, dryRun: true };
	}
	if (cfg.nativeOnly || cfg.wasmOnly) {
		cfg.log('[all-applets] ' + (cfg.nativeOnly ? 'native-only' : 'wasm-only') + ' diagnostic run');
	}
	if (!cfg.nativeOnly) {
		ensureGuestCurrent(cfg, { identity: guestIdentity(cfg), explicit: !!options.guestExplicit });
	}
	if (!cfg.nativeOnly && !cfg.wasmOnly) {
		if (!fs.existsSync(cfg.firmware)) throw new Error('guest firmware missing: ' + cfg.firmware);
		const probe = docker(['version', '--format', '{{.Server.Version}}']);
		if (probe.status !== 0) throw new Error('docker is required for the native side: ' + probe.stderr);
		cfg.image = ensureNativeImage(cfg.image, tree, cfg.log);
	}
	if (cfg.repro) {
		for (const entry of cases) {
			const n = await runNative(entry, cfg);
			const w = await runWasm(entry, cfg, tree);
			cfg.log('===== ' + entry.applet + ' ' + JSON.stringify(entry.argv));
			cfg.log('NATIVE rc=' + n.rc + ' out=' + JSON.stringify(n.out.toString('utf8')));
			cfg.log('WASM   rc=' + w.rc + ' out=' + JSON.stringify(w.out.toString('utf8')) +
				' trap=' + JSON.stringify(w.trap || null));
		}
		return { ok: true, entries, cases: [], excluded, repro: true };
	}
	const results = new Array(cases.length);
	let next = 0;
	const worker = async () => {
		while (true) {
			const i = next;
			next += 1;
			if (i >= cases.length) return;
			results[i] = await runCase(cases[i], cfg, tree);
			const r = results[i];
			/* A one-sided diagnostic run has no comparison to print, so the
			 * per-case line must carry what it did produce: the exit code and,
			 * for the guest, the trap the emitter raised. */
			if (r.status === 'wasm-only' || r.status === 'native-only') {
				const side = r.status === 'wasm-only' ? r.wasm : r.native;
				cfg.log('[all-applets] ' + r.status + ' ' + r.applet + ' rc=' + r.rc +
					(side && side.trap ? ' trap=' + JSON.stringify(side.trap) : ''));
				continue;
			}
			if (!['IDENTICAL', 'native-only', 'wasm-only'].includes(r.status)) {
				cfg.log('[all-applets] ' + r.status + ' ' + r.applet +
					(r.detail ? ' (' + r.detail + ')' : '') +
					(r.offset !== null && r.offset !== undefined ? '; first diff @' + r.offset : ''));
			}
		}
	};
	const started = Date.now();
	await Promise.all(Array.from({ length: Math.min(cfg.jobs, cases.length) }, worker));
	const seconds = (Date.now() - started) / 1000;

	const identical = results.filter((r) => r.status === 'IDENTICAL');
	const mismatched = results.filter((r) => r.status === 'MISMATCH');
	const timeouts = results.filter((r) => r.status === 'FAILED-TIMEOUT');
	const spawnFailures = results.filter((r) => r.status === 'FAILED-SPAWN');
	const byReason = new Map();
	for (const e of excluded) {
		const key = e.reason.replace(/^excluded:\s*/, '').replace(/\s+/g, ' ').trim();
		byReason.set(key, (byReason.get(key) || 0) + 1);
	}
	/* Group the failures by cause: the number of passers is the headline, the
	 * causes are the work list.  Keys stay machine readable (trap address,
	 * trap reason, missing syscall) and applet lists ride along in the JSON. */
	const byCause = new Map();
	const causeApplets = new Map();
	for (const r of results) {
		/* A one-sided diagnostic run compares nothing, so it has no cause. */
		if (r.status === 'IDENTICAL' || r.status === 'wasm-only' || r.status === 'native-only') continue;
		const c = r.cause || classifyFailure(r);
		byCause.set(c.cause, (byCause.get(c.cause) || 0) + 1);
		if (!causeApplets.has(c.cause)) causeApplets.set(c.cause, new Map());
		const keys = causeApplets.get(c.cause);
		keys.set(c.key, (keys.get(c.key) || 0) + 1);
		r.cause = c;
	}
	cfg.log('');
	cfg.log('[all-applets] applets ' + entries.length + ', cases ' + results.length +
		', byte-identical ' + identical.length + ', mismatched ' + mismatched.length +
		(timeouts.length ? ', FAILED-TIMEOUT ' + timeouts.length : '') +
		(spawnFailures.length ? ', FAILED-SPAWN ' + spawnFailures.length : '') +
		', excluded ' + excluded.length + ' (reasons: ' +
		[...byReason.entries()].slice(0, 3).map(([r, n]) => n + '× ' + r).join('; ') +
		(byReason.size > 3 ? '; +' + (byReason.size - 3) + ' distinct reasons (full table: docs/parity.md)' : '') +
		')');
	for (const [cause, n] of [...byCause.entries()].sort((a, b) => b[1] - a[1])) {
		const keys = [...causeApplets.get(cause).entries()].sort((a, b) => b[1] - a[1]);
		cfg.log('[all-applets] cause ' + cause + ': ' + n + ' — ' +
			keys.slice(0, 4).map(([k, c]) => c + '× ' + k).join(', ') +
			(keys.length > 4 ? ', +' + (keys.length - 4) + ' more (full table in --json)' : ''));
	}
	for (const m of mismatched) {
		cfg.log('[all-applets] MISMATCH ' + m.applet + ' argv=' + JSON.stringify(m.argv) +
			' rc ' + JSON.stringify(m.nativeRc) + '->' + JSON.stringify(m.wasmRc) +
			' offset=' + m.offset + ' len=' + m.lengths.native + '/' + m.lengths.wasm);
		cfg.log('    native ' + m.context.nativeText);
		cfg.log('    wasm   ' + m.context.wasmText);
		if (m.context.wasmTrap) cfg.log('    trap   ' + m.context.wasmTrap);
	}
	for (const t of timeouts) cfg.log('[all-applets] FAILED-TIMEOUT ' + t.applet + ' — ' + t.detail);
	cfg.log('[all-applets] ' + seconds.toFixed(1) + ' s, jobs=' + cfg.jobs);
	if (cfg.jsonFile) {
		fs.writeFileSync(cfg.jsonFile, JSON.stringify({
			backend: cfg.backend, image: cfg.image,
			applets: entries.length, cases: results.length,
			identical: identical.length, mismatched: mismatched.length,
			timeouts: timeouts.length, spawnFailures: spawnFailures.length,
			excluded: excluded.length, seconds,
			causes: Object.fromEntries([...byCause.entries()].map(([cause, n]) => [cause, {
				cases: n,
				keys: Object.fromEntries(causeApplets.get(cause)),
			}])),
			results,
		}, null, 2) + '\n');
	}
	const ok = !mismatched.length && !timeouts.length && !spawnFailures.length;
	return {
		ok, entries, cases: results, excluded, identical, mismatched, timeouts,
		spawnFailures, seconds,
	};
}

function usage() {
	process.stdout.write(
		'usage: node tools/parity/all-applets.mjs [options]\n' +
		'  --jobs N            parallel cases (default 4)\n' +
		'  --timeout-ms N      per-case timeout ms (default 20000)\n' +
		'  --filter RE         only applets matching RE\n' +
		'  --list              print applet<TAB>argv json and exit\n' +
		'  --dry-run           validate corpus/fixtures, no docker\n' +
		'  --repro             rerun the filtered applets and print full native/wasm output\n' +
		'  --json FILE         write per-case results\n' +
		'  --image REF         native busybox image (default busybox:1.36.1-uclibc)\n' +
		'  --guest PATH        wasm guest (default build/parity/guest.wasm; rebuilt\n' +
		'                      when its provenance stamp names another x64lang)\n' +
		'  --firmware PATH     guest firmware (default build/parity/guest.c6img.gz)\n' +
		'  --no-build          never rebuild a stale guest; fail with the reason\n' +
		'  --backend B         ir|auto|direct, recorded provenance (default ir)\n' +
		'  --native-only | --wasm-only\n');
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === '--wasm-case') {
		await wasmCase(argv[1]);
		return;
	}
	const options = {};
	for (let i = 0; i < argv.length; i += 1) {
		switch (argv[i]) {
			case '--jobs': options.jobs = Number(argv[++i]); break;
			case '--timeout-ms': options.timeoutMs = Number(argv[++i]); break;
			case '--timeout': options.timeoutMs = Number(argv[++i]) * 1000; break;
			case '--filter': options.filter = argv[++i]; break;
			case '--json': options.jsonFile = argv[++i]; break;
			case '--image': options.image = argv[++i]; break;
			case '--guest': options.guest = argv[++i]; options.guestExplicit = true; break;
			case '--firmware': options.firmware = argv[++i]; break;
			case '--no-build': options.noBuild = true; break;
			case '--backend': options.backend = argv[++i]; break;
			case '--dry-run': options.dryRun = true; break;
			case '--repro': options.repro = true; break;
			case '--native-only': options.nativeOnly = true; break;
			case '--wasm-only': options.wasmOnly = true; break;
			case '--list': {
				for (const e of loadCorpus()) {
					process.stdout.write(e.applet + '\t' + JSON.stringify(e.argv) + '\n');
				}
				return;
			}
			case '-h':
			case '--help': usage(); return;
			default:
				process.stderr.write('[all-applets] unknown argument: ' + argv[i] + '\n');
				process.exit(2);
		}
	}
	if (!(options.jobs > 0)) options.jobs = 4;
	if (!(options.timeoutMs > 0)) options.timeoutMs = 20000;
	const out = await runAllApplets(options);
	if (out.dryRun) return;
	process.exit(out.ok ? 0 : 1);
}

process.stdout.on('error', (err) => {
	if (err && err.code === 'EPIPE') process.exit(0);
	throw err;
});
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		process.stderr.write('[all-applets] ' + (err && err.message ? err.message : err) + '\n');
		process.exit(2);
	});
}