#!/usr/bin/env node
/*
 * x64lang-parity-fork.test.mjs — the direct backend's fork/execve/wait4 bridge.
 *
 * A direct module keeps its execution context in wasm locals, so a fork child
 * cannot be a copied stack: it re-executes its parent's recorded syscall
 * history from `_start` until the fork (see the replay rules in
 * web/x64-alpine/web/adapter.mjs).  These tests run the *real* parity guest
 * (build/parity/guest.wasm + its firmware image, the artifact the corpus
 * scores) through that path and assert the contract fork(2) has to keep:
 *
 *   1. the child resumes with 0 and the parent with the child's pid;
 *   2. execve(2) replaces the image in the forked child and keeps its pid;
 *   3. wait4(2) hands the parent the child's status word;
 *   4. a forked child inherits the parent's descriptors, redirections too;
 *   5. `sh -c 'cp … && cat …'` and `zcat` — the corpus shapes that used to
 *      fail because the shell could not fork — match native byte for byte.
 *
 * Everything is in-process and needs no docker and no network; the tests skip
 * cleanly when the ~40 MB guest or the kernel wasm has not been built.
 */
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.X64LANG_PARITY_GUEST || path.join(REPO, 'build', 'parity', 'guest.wasm');
const FIRMWARE = process.env.X64LANG_PARITY_FIRMWARE ||
	path.join(REPO, 'build', 'parity', 'guest.c6img.gz');
const KERNEL = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const TREE_DIR = path.join(REPO, 'tools', 'parity', 'tree');
const TREE = path.join(REPO, 'tools', 'parity', 'tree.json');
const HAVE = fs.existsSync(GUEST) && fs.existsSync(FIRMWARE) && fs.existsSync(KERNEL);
const SKIP = 'the parity guest is not built (build/parity/guest.wasm + guest.c6img.gz)';

const load = (file) => import(pathToFileURL(path.join(BASE, 'web', file)).href);
const adapter = HAVE ? await load('adapter.mjs') : null;
const vfsMod = HAVE ? await load('vfs.mjs') : null;
const fwMod = HAVE ? await load('image-firmware.mjs') : null;

/* The corpus fixture tree, mounted at /fixture exactly as tools/parity/
 * all-applets.mjs mounts it: /fixture/a.txt is "alpha\nbeta\n". */
function imageFs() {
	const tree = JSON.parse(fs.readFileSync(TREE, 'utf8'));
	const raw = fs.readFileSync(FIRMWARE);
	const container = fwMod.parseFirmwareContainer(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw);
	const manifest = JSON.parse(JSON.stringify(container.manifest));
	let blob = Buffer.from(container.blob);
	const have = new Set(manifest.entries.map((e) => e.path));
	for (const p of ['/work', '/fixture']) {
		if (have.has(p)) continue;
		manifest.entries.push({ path: p, kind: 'dir', mode: 0o755, mtimeMs: tree.epochMs });
		have.add(p);
	}
	for (const row of tree.entries) {
		const dest = '/fixture/' + row.path;
		if (row.type === 'symlink') {
			manifest.entries.push({ path: dest, kind: 'symlink', target: row.target, mode: 0o777, mtimeMs: tree.epochMs });
		} else if (row.hardlink) {
			manifest.entries.push({ path: dest, kind: 'file', mode: row.mode, offset: 0, bytes: 0, hardlink: '/fixture/' + row.hardlink, mtimeMs: tree.epochMs });
		} else {
			const data = fs.readFileSync(path.join(TREE_DIR, row.path));
			const off = blob.length;
			blob = Buffer.concat([blob, data]);
			manifest.entries.push({ path: dest, kind: 'file', mode: row.mode, offset: off, bytes: data.length, mtimeMs: tree.epochMs });
		}
	}
	const vfs = new vfsMod.ImageFs(manifest, blob);
	vfs.cwd = '/work';
	return vfs;
}

/* A tty with no input: reads are EOF, writes are collected. */
class NullTty {
	constructor() { this.chunks = []; }
	read() { return null; }
	readInto() { return 0; }
	/* The scripted stdin of a parity case is an empty pipe: poll(2) says
	 * "readable, end of file" so a guest that probes before reading exits. */
	poll() { return 0x1 | 0x10; }
	pollWait() { return 0; }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	setTermios() {}
	windowSize() { return { cols: 80, rows: 24 }; }
	output() { return Buffer.concat(this.chunks); }
}

/* One boot: run `argv` as busybox's argv[0..] and report what the host saw. */
async function boot(argv) {
	const tty = new NullTty();
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(KERNEL),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: imageFs(),
		argv: ['/bin/busybox', ...argv],
		envp: Object.entries({ PATH: '/bin:/usr/bin:/sbin:/usr/sbin', TERM: 'dumb', TZ: 'UTC', COLUMNS: '80' })
			.map(([k, v]) => k + '=' + v),
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try { rc = rt.run().exitCode; } catch (err) { trap = String((err && err.message) || err); }
	return { rc, trap, out: tty.output().toString(), stats: rt.stats() };
}

test('fork: the child resumes with 0, the parent with the child\'s pid', { timeout: 120000 }, async (t) => {
	if (!HAVE) return t.skip(SKIP);
	/* A subshell body only runs in the child.  If the child had been handed a
	 * pid instead of 0 it would have taken the parent's branch and the body
	 * would never run.  The last command is external, so the shell exits by
	 * exec'ing it and this test does not depend on the emitter's own exit path
	 * (the child's exit still hits the known setjmp gap at 0x4582e0, which is
	 * recorded in stats().traps but is not this test's subject). */
	const sub = await boot(['sh', '-c', '( echo sub ); cat /fixture/a.txt']);
	assert.equal(sub.trap, null, 'no throw: ' + sub.trap);
	assert.equal(sub.out, 'sub\nalpha\nbeta\n');
	assert.equal(sub.rc, 0);
	assert.equal(sub.stats.forkCount, 1, 'one fork for the subshell');
	/* `$!` is the pid the *parent's* fork returned.  pid 1 is the shell, so the
	 * first child of a fresh boot is always 2. */
	const bg = await boot(['sh', '-c', 'cat /fixture/a.txt > /dev/null & echo bg=$!; cat /fixture/a.txt']);
	assert.equal(bg.trap, null, 'no throw: ' + bg.trap);
	assert.equal(bg.out, 'bg=2\nalpha\nbeta\n');
	assert.equal(bg.rc, 0);
	assert.equal(bg.stats.forkCount, 1);
});

test('execve: a forked child replaces its image and keeps the pid', { timeout: 120000 }, async (t) => {
	if (!HAVE) return t.skip(SKIP);
	const r = await boot(['sh', '-c', 'cat /fixture/a.txt > /tmp/o && cat /tmp/o']);
	assert.equal(r.trap, null, 'no trap: ' + r.trap);
	assert.equal(r.out, 'alpha\nbeta\n');
	assert.equal(r.rc, 0);
	/* The first cat forks and execs; the second one is the shell's last command,
	 * so ash execs it in place (EV_EXIT) instead of forking again. */
	assert.equal(r.stats.forkCount, 1);
	assert.equal(r.stats.execCount, 2, 'the forked child and the shell both exec\'d');
});

test('wait4: the parent sees the child\'s exit status', { timeout: 120000 }, async (t) => {
	if (!HAVE) return t.skip(SKIP);
	/* `cat` on a missing file exits 1; the shell's `$?` is the status word the
	 * parent's wait4(2) was handed.  The last command is external, so the shell
	 * exits by exec'ing it -- that keeps this test independent of the emitter's
	 * own exit path. */
	const r = await boot(['sh', '-c',
		'cat /fixture/missing 2>/dev/null; echo status=$? > /tmp/st; cat /tmp/st']);
	assert.equal(r.trap, null, 'no trap: ' + r.trap);
	assert.equal(r.out, 'status=1\n');
	assert.equal(r.rc, 0);
	assert.equal(r.stats.forkCount, 1);
});

test('fork inherits the parent\'s descriptors, redirections included', { timeout: 120000 }, async (t) => {
	if (!HAVE) return t.skip(SKIP);
	/* The shell opens /tmp/fdt and points fd 1 at it *before* forking, so the
	 * child's cat writes through an inherited descriptor.  A child with a fresh
	 * descriptor row would write to the tty instead (or fail with -EBADF). */
	const r = await boot(['sh', '-c', 'cat /fixture/a.txt > /tmp/fdt && cat /tmp/fdt']);
	assert.equal(r.trap, null, 'no trap: ' + r.trap);
	assert.equal(r.out, 'alpha\nbeta\n');
	assert.equal(r.stats.execCount, 2, 'the forked child and the shell both exec\'d');
	/* A descriptor the *shell* opened and then gave to a child by dup2 has to
	 * reach that child: the write end of the pipe in `cat | cat` is opened by
	 * the shell and only the forked children ever touch it. */
	const pipe = await boot(['sh', '-c', 'cat /fixture/a.txt | cat']);
	assert.equal(pipe.trap, null, 'no trap: ' + pipe.trap);
	assert.equal(pipe.out, 'alpha\nbeta\n');
	assert.equal(pipe.stats.forkCount, 2, 'one fork per pipeline element');
});

test('the corpus shapes: sh -c \'cp … && cat …\' and zcat match native', { timeout: 120000 }, async (t) => {
	if (!HAVE) return t.skip(SKIP);
	const r = await boot(['sh', '-c', 'cp /fixture/a.txt /tmp/c && cat /tmp/c']);
	assert.equal(r.trap, null, 'no trap: ' + r.trap);
	assert.equal(r.out, 'alpha\nbeta\n');
	assert.equal(r.rc, 0);
	assert.equal(r.stats.forkCount, 1);
	assert.equal(r.stats.execCount, 2);
	/* zcat forks too (the inflate child reads the pipe the parent fills), so the
	 * child's descriptor numbers must be the parent's, not the next free ones:
	 * a replayed open(2) would hand it 4 while the parent's file sits on 3. */
	const z = await boot(['zcat', '/fixture/a.txt.gz']);
	assert.equal(z.trap, null, 'no trap: ' + z.trap);
	assert.equal(z.out, 'alpha\nbeta\n');
	assert.equal(z.rc, 0);
	assert.ok(z.stats.forkCount >= 1, 'zcat forks a decompression child');
});
