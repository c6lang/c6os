/* SPDX-License-Identifier: MIT */
/*
 * node.test.mjs — unit + acceptance tests for c6os-arch-node (contract v1).
 *
 *   node --test tools/c6os-arch/node.test.mjs
 *
 * Hermetic parts (descriptor, host bindings, image loading, plan, the
 * single-source re-export) run everywhere.  The boot tests are skipped with a
 * clear message when the committed artifacts are absent; when they are present
 * they really boot c6os + the Alpine BusyBox guest (no fakes) — including one
 * guest that never returns, to prove `timeoutMs` is enforced rather than
 * merely accepted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as arch from './c6os-arch-node.mjs';
import * as nodeHost from '../../tests/x4d/node-host.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CONTRACT_URL = new URL('../../web/x64-alpine/web/c6os-arch-contract.mjs', import.meta.url);
const IMAGE_DIR = path.join(ROOT, 'web/x64-alpine/image');
const KERNEL = path.join(ROOT, 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm');
const GUEST = path.join(ROOT, 'web/x64-alpine/build/busybox-sh-uya.wasm');
const MANIFEST = path.join(IMAGE_DIR, 'manifest.json');

/* Every real boot needs all four committed artifacts; a missing one is a skip
 * with the exact path, never a silent pass. */
function bootArtifacts() {
	const missing = [];
	for (const file of [KERNEL, GUEST, MANIFEST]) {
		if (!fs.existsSync(file)) missing.push(path.relative(ROOT, file));
	}
	let blob = 'image.bin';
	try {
		blob = String(JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).blob || blob);
	} catch { /* reported below */ }
	if (!fs.existsSync(path.join(IMAGE_DIR, blob))) {
		missing.push(path.relative(ROOT, path.join(IMAGE_DIR, blob)));
	}
	return missing;
}

function skipUnlessBootable(t) {
	const missing = bootArtifacts();
	if (!missing.length) return true;
	t.skip('committed boot artifacts missing: ' + missing.join(', '));
	return false;
}

test('describe() is contract v1 and a wasm-host descriptor', () => {
	const desc = arch.describe();
	assert.equal(desc.id, 'c6os-arch-node');
	assert.equal(desc.contract, 1);
	assert.equal(desc.kind, 'wasm-host');
	assert.equal(desc.runtime, 'wasm32-unknown-unknown');
	assert.equal(desc.entry, 'tools/c6os-arch/c6os-arch-node.mjs');
	assert.deepEqual(desc.linuxAbi, {
		supported: true,
		entry: 'linux.syscall',
		guest: 'alpine-busybox',
		reason: '',
	});
	assert.deepEqual(Object.keys(desc.capabilities).sort(), [
		'build', 'cache', 'clock', 'fs', 'net', 'process', 'tty',
	]);
	assert.equal(desc.capabilities.tty, true);
	assert.equal(desc.capabilities.fs, true);
	assert.equal(desc.capabilities.clock, true);
	assert.equal(desc.capabilities.process, true);
	/* The honest boundary: Node has no Worker/relay bridge, so no sockets. */
	assert.equal(desc.capabilities.net, false);
	assert.equal(desc.capabilities.cache, false);
	assert.equal(desc.capabilities.build, false);
	assert.deepEqual(desc.requires.tools, ['node']);
	assert.deepEqual(desc.requires.artifacts, [
		'web/x64-alpine/c6os/build/wasm-load/c6os.wasm',
		'web/x64-alpine/build/busybox-sh-uya.wasm',
		'web/x64-alpine/image/manifest.json',
		'web/x64-alpine/image/image.bin',
	]);
	assert.ok(desc.kernelSources.includes('kernel/tick.c6'));
	/* The wasm kernel is a committed product; the source list is the Makefile
	 * WASM_LOAD_SRCS the artifact was built from (docs/PROVENANCE.md). */
	assert.deepEqual(desc.kernelSources, [
		'kernel/tick.c6',
		'port/wasm/port_wasm.c6',
		'port/wasm/c6os_wasm.c6',
		'abi/wasm-linux/wasm_syscall.c6',
		'abi/wasm-linux/wasm_linux_abi.c6',
		'tests/wasm/wasm_load_main.c6',
	]);
	assert.ok(Array.isArray(desc.notes) && desc.notes.length > 0);
});

test('describe() conforms to the shared contract module', async (t) => {
	let contractModule;
	try {
		contractModule = await import(CONTRACT_URL.href);
	} catch (err) {
		t.skip('web/x64-alpine/web/c6os-arch-contract.mjs is not present: ' +
			((err && err.message) || err));
		return;
	}
	assert.equal(typeof contractModule.conform, 'function');
	const result = contractModule.conform(arch);
	assert.equal(result.ok, true, JSON.stringify(result.problems));
});

test('portLayer and entry paths exist in the repository', () => {
	const desc = arch.describe();
	for (const rel of desc.portLayer) {
		assert.ok(fs.existsSync(path.join(ROOT, rel)), 'missing portLayer path: ' + rel);
	}
	assert.ok(fs.existsSync(path.join(ROOT, desc.entry)), 'missing entry: ' + desc.entry);
});

test('MemoryTty keeps the documented x4d semantics (quirk included)', () => {
	const tty = new arch.MemoryTty({ input: 'ab\n', echo: true });
	/* A scripted read returns the typed bytes and echoes them the way a
	 * canonical tty does: echoed bytes land in chunks (the page shows them)
	 * and are counted in echoBytes. */
	const first = tty.read(2);
	assert.ok(first instanceof Uint8Array);
	assert.equal(Buffer.from(first).toString('utf8'), 'ab');
	assert.deepEqual(Buffer.from(tty.read(2)).toString('utf8'), '\n');
	assert.equal(tty.echoBytes, 3);
	assert.equal(tty.output().toString('utf8'), 'ab\n');
	/* guestOutput() filters by identity, and chunks/echoChunks hold separate
	 * copies, so it returns the same bytes as output() — the historical
	 * behaviour the x4d tests were written against. */
	assert.equal(tty.guestOutput().toString('utf8'), 'ab\n');
	/* Past the scripted input a read is EOF, not a block. */
	assert.equal(tty.read(16).length, 0);
	assert.equal(tty.readBytes, 0);
	tty.noteReadBytes(7);
	assert.equal(tty.readBytes, 7);
	/* Guest writes are captured by write() and never counted as echo. */
	assert.equal(tty.write(Buffer.from('xyz')), 3);
	assert.equal(tty.output().toString('utf8'), 'ab\nxyz');
	assert.equal(tty.echoBytes, 3);
	assert.deepEqual(tty.windowSize(), { cols: 80, rows: 24 });
	tty.setTermios(Buffer.from([1, 2, 3, 0]));
	assert.deepEqual([...tty.termios], [1, 2, 3, 0]);

	/* echo defaults to true; echo:false consumes input without recording it. */
	const defaults = new arch.MemoryTty({ input: 'q' });
	assert.equal(defaults.echo, true);
	const quiet = new arch.MemoryTty({ input: 'q', echo: false });
	assert.equal(quiet.echo, false);
	assert.equal(quiet.read(1).length, 1);
	assert.equal(quiet.output().length, 0);
	assert.equal(quiet.echoBytes, 0);
	/* Buffer input is accepted exactly like a string. */
	const fromBytes = new arch.MemoryTty({ input: Buffer.from([0x41]), echo: false });
	assert.equal(Buffer.from(fromBytes.read(4)).toString('utf8'), 'A');
});

test('loadImage() opens the shipped image manifest + blob', (t) => {
	if (!fs.existsSync(MANIFEST)) {
		t.skip('web/x64-alpine/image/manifest.json is not present');
		return;
	}
	const image = arch.loadImage(IMAGE_DIR);
	assert.equal(image.manifest.format, 'c6os-x64-alpine-image/1');
	assert.equal(image.manifest.blob, 'image.bin');
	assert.equal(image.manifest.blobBytes, image.blob.length);
	assert.ok(image.manifest.entries.length > 0);
	assert.ok(image.manifest.writable.includes('/tmp'));
	assert.equal(typeof image.fs.open, 'function');
	assert.equal(typeof image.fs.read, 'function');
	assert.equal(typeof image.fs.stat, 'function');
	assert.equal(image.fs.constructor.name, 'ImageFs');
});

test('createNodeArch() supplies tty/fs and an honest null net', (t) => {
	const node = arch.createNodeArch({ input: 'typed', echo: true });
	assert.equal(node.id, 'c6os-arch-node');
	assert.equal(typeof node.describe, 'function');
	assert.equal(node.createNet(), null);

	const tty = node.createTty();
	assert.ok(tty instanceof arch.MemoryTty);
	assert.equal(tty.read(5).length, 5);
	const tty2 = node.createTty({ input: 'x', echo: false });
	assert.equal(tty2.echo, false);

	if (!fs.existsSync(MANIFEST)) {
		t.skip('web/x64-alpine/image/manifest.json is not present (fs factory not exercised)');
		return;
	}
	const plainFs = node.createFs();
	assert.equal(plainFs.constructor.name, 'ImageFs');
	const mounted = node.createFs({ mount: true });
	assert.equal(mounted.constructor.name, 'MountedFs');
	assert.equal(typeof mounted.open, 'function');
	assert.equal(typeof mounted.mount, 'function');
	/* Module-level factories are the same single source. */
	assert.ok(arch.createTty({ input: '' }) instanceof arch.MemoryTty);
	assert.equal(arch.createNet(), null);
	assert.equal(arch.createFs().constructor.name, 'ImageFs');
});

test('tests/x4d/node-host.mjs re-exports the single source', () => {
	assert.equal(nodeHost.MemoryTty, arch.MemoryTty);
	assert.equal(nodeHost.loadImage, arch.loadImage);
});

test('plan() names the boot steps and the four artifacts', () => {
	const planned = arch.plan();
	assert.equal(planned.arch, 'c6os-arch-node');
	assert.equal(planned.contract, 1);
	assert.ok(planned.steps.some((step) => step.name === 'boot'));
	const boot = planned.steps.find((step) => step.name === 'boot');
	assert.equal(boot.cmd, 'node');
	assert.equal(boot.args[0], 'tools/c6os-arch/c6os-arch-node.mjs');
	assert.ok(boot.args.includes('--run'));
	assert.equal(path.resolve(boot.cwd), path.resolve(ROOT));
	assert.ok(planned.artifacts.some((a) => a.path.endsWith('c6os.wasm')));
	assert.ok(planned.artifacts.some((a) => a.path.endsWith('busybox-sh-uya.wasm')));
	assert.ok(planned.artifacts.some((a) => a.path.endsWith('manifest.json')));
	assert.ok(planned.artifacts.some((a) => a.path.endsWith('image.bin')));
	for (const artifact of planned.artifacts) {
		assert.equal(typeof artifact.path, 'string');
		assert.ok(artifact.minBytes > 0);
		assert.equal(artifact.optional, false);
	}
	const missing = bootArtifacts();
	if (missing.length) {
		assert.ok(planned.blockers.length > 0, 'missing artifacts must be reported as blockers');
	} else {
		assert.deepEqual(planned.blockers, []);
	}
});

test('run() reports ENOENT instead of faking a boot', async () => {
	const evidence = await arch.run({
		guest: 'tools/c6os-arch/__missing_guest__.wasm',
		quiet: true,
	});
	assert.equal(evidence.ran, false);
	assert.equal(evidence.ok, false);
	assert.equal(evidence.reason, 'ENOENT: tools/c6os-arch/__missing_guest__.wasm');
	assert.equal(evidence.linuxAbi.used, false);
	assert.deepEqual(evidence.boot.markers, []);
});

test('run() really boots c6os + the Alpine BusyBox guest', { timeout: 120000 }, async (t) => {
	if (!skipUnlessBootable(t)) return;
	const evidence = await arch.run({
		argv: ['busybox', 'sh', '-c', 'echo arch-node-ok; exit 0'],
		quiet: true,
	});
	assert.equal(evidence.ran, true, evidence.reason);
	assert.equal(evidence.ok, true, evidence.reason);
	assert.ok(evidence.boot.markers.includes('arch-node-ok'),
		'markers: ' + JSON.stringify(evidence.boot.markers));
	/* linux.syscall really was the guest's entry into c6os. */
	assert.equal(evidence.linuxAbi.supported, true);
	assert.equal(evidence.linuxAbi.used, true);
	assert.equal(evidence.linuxAbi.entry, 'linux.syscall');
	assert.equal(evidence.linuxAbi.guest.kind, 'alpine-busybox');
	assert.equal(evidence.linuxAbi.marker, 'arch-node-ok');
	/* Artifact identity: the kernel is the committed wasm product. */
	assert.equal(evidence.kernel.source, 'wasm');
	assert.equal(evidence.kernel.artifact, 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm');
	assert.match(evidence.kernel.sha256, /^[0-9a-f]{64}$/);
	assert.ok(evidence.kernel.bytes > 0);
	assert.ok(evidence.kernel.sources.includes('kernel/tick.c6'));
	assert.match(evidence.linuxAbi.guest.sha256, /^[0-9a-f]{64}$/);
	assert.equal(evidence.exitCode, 0);
	assert.ok(evidence.boot.output.length > 0);
	assert.ok(Buffer.byteLength(evidence.boot.output, 'utf8') <= 8192);
	assert.ok(evidence.checks.every((check) => check.ok),
		'failed checks: ' + JSON.stringify(evidence.checks.filter((check) => !check.ok)));
	assert.equal(evidence.reason, undefined);
	/* The counters the checks are derived from: both halves of the ABI ran. */
	assert.ok(evidence.runtime.guestCalls > 0);
	assert.ok(evidence.runtime.kernelCalls > 0);
	assert.ok(evidence.runtime.c6WriteBytes > 0);
});

test('run() default argv prints the marker and lists /', { timeout: 120000 }, async (t) => {
	if (!skipUnlessBootable(t)) return;
	const evidence = await arch.run({ quiet: true });
	assert.equal(evidence.ran, true, evidence.reason);
	assert.equal(evidence.ok, true, evidence.reason);
	assert.ok(evidence.boot.markers.includes('c6os-arch-node'),
		'markers: ' + JSON.stringify(evidence.boot.markers));
	const lsRoot = evidence.checks.find((check) => check.name === 'ls-root');
	assert.ok(lsRoot && lsRoot.ok, '`ls /` produced no listing: ' +
		JSON.stringify(lsRoot && lsRoot.detail));
	assert.ok(evidence.boot.output.includes('c6os-arch-node'));
});

test('run() with a guest that prints nothing returns ran:false, never hangs',
	{ timeout: 30000 }, async (t) => {
		if (!skipUnlessBootable(t)) return;
		const started = Date.now();
		const evidence = await arch.run({
			argv: ['busybox', 'sh', '-c', 'cat'],
			input: '',
			timeoutMs: 1500,
			quiet: true,
		});
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 10000, 'returned after ' + elapsed + ' ms');
		assert.equal(evidence.ran, false);
		assert.equal(evidence.ok, false);
		assert.equal(typeof evidence.reason, 'string');
		assert.match(evidence.reason, /^(ENOMARKER|ETIMEDOUT):/);
	});

test('timeoutMs really interrupts a guest that never returns', { timeout: 30000 }, async (t) => {
	if (!skipUnlessBootable(t)) return;
	const started = Date.now();
	const evidence = await arch.run({
		argv: ['busybox', 'sh', '-c', 'while :; do :; done'],
		timeoutMs: 1200,
		quiet: true,
	});
	const elapsed = Date.now() - started;
	/* The guest loop is synchronous wasm: only the isolated boot thread makes
	 * this return at all. */
	assert.ok(elapsed < 10000, 'returned after ' + elapsed + ' ms');
	assert.equal(evidence.ran, false);
	assert.equal(evidence.ok, false);
	assert.match(evidence.reason, /^ETIMEDOUT: /);
	assert.deepEqual(evidence.boot.markers, []);
	assert.equal(evidence.exitCode, null);
});