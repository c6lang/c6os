#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
/*
 * browser.test.mjs — hermetic tests for the browser arch end
 * (web/x64-alpine/web/c6os-arch-browser.mjs, docs/c6os-arch.md §4.1).
 *
 *   node --test tools/c6os-arch/browser.test.mjs
 *
 * No Chromium, no network, no boot: the real end-to-end run is
 * `node web/x64-alpine/web/c6os-arch-browser.mjs --run --json`.  What is
 * pinned here is the part a reviewer can check in a second:
 *
 *   1. describe() conforms to contract v1 (`conform()` from the shared contract
 *      module) and is a pure, JSON-serialisable document either way;
 *   2. every portLayer path really exists in this tree (a descriptor that
 *      names files the page does not stage is a lie, not a list);
 *   3. archCapabilities() never throws: an empty env is all-false except
 *      clock/process, a browser-shaped env turns the tty/fs/net/cache flags on,
 *      and a descriptor built with `env: { Worker: undefined }` says so;
 *   4. the module stays browser-safe: no top-level `node:` import and no
 *      top-level `process.` statement.  This is deliberately a TEXTUAL check
 *      (a source-text assertion, not a sandboxed evaluation): it cannot prove
 *      there is no other browser-hostile code, only that the two things the
 *      file header promises are visibly true;
 *   5. createBrowserArch() exposes the three factories and createFs() really
 *      builds the MountedFs(ImageFs) facade from a minimal /1 manifest.
 *
 * The contract module is owned by a different unit and may not exist yet in
 * this tree: the conform case then SKIPS with the reason, everything else
 * still runs.  When it is present, the descriptor is asserted through the real
 * `conform()`, so the two units cannot drift.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as browserArch from '../../web/x64-alpine/web/c6os-arch-browser.mjs';
import { archCapabilities, createBrowserArch, describe } from '../../web/x64-alpine/web/c6os-arch-browser.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SOURCE = path.join(REPO, 'web', 'x64-alpine', 'web', 'c6os-arch-browser.mjs');
const CONTRACT = path.join(REPO, 'web', 'x64-alpine', 'web', 'c6os-arch-contract.mjs');

/* ---- 1. contract conformance -------------------------------------------- */
test('describe() conforms to the arch contract (skips until the contract module exists)', async (t) => {
	if (!existsSync(CONTRACT)) {
		t.skip('web/x64-alpine/web/c6os-arch-contract.mjs is not in this tree yet ' +
			'(owned by the contract unit); the descriptor shape is asserted below');
		return;
	}
	let conform;
	try {
		({ conform } = await import(pathToFileURL(CONTRACT).href));
	} catch (err) {
		t.skip('cannot import the contract module: ' + (err && err.message));
		return;
	}
	if (typeof conform !== 'function') {
		t.skip('the contract module exports no conform()');
		return;
	}
	const result = conform(browserArch);
	assert.equal(result.ok, true,
		'conform() problems: ' + JSON.stringify(result.problems || []));
	assert.equal(result.id, browserArch.id);
});

/* The same descriptor, asserted field by field (docs §3.2).  This runs whether
 * or not the contract module is present, so the suite is not empty in a tree
 * that has only this unit. */
test('describe() returns the documented wasm-host descriptor', () => {
	const desc = describe();
	assert.equal(desc.id, 'c6os-arch-browser');
	assert.equal(desc.contract, 1);
	assert.equal(desc.kind, 'wasm-host');
	assert.equal(browserArch.kind, 'wasm-host', 'contract v1 requires a module-level kind');
	assert.equal(browserArch.contract, 1);
	/* contract v1 requires the three host factories on the MODULE (conform's
	 * EFACTORY check), not only on the object createBrowserArch() returns. */
	for (const name of ['createTty', 'createFs', 'createNet']) {
		assert.equal(typeof browserArch[name], 'function', 'module must export ' + name + '()');
	}
	assert.equal(desc.runtime, 'wasm32-unknown-unknown');
	assert.equal(desc.entry, 'web/x64-alpine/web/worker.js');
	assert.ok(Array.isArray(desc.portLayer) && desc.portLayer.length > 0);
	for (const rel of desc.portLayer) {
		assert.equal(typeof rel, 'string');
		assert.ok(rel.length > 0, 'empty portLayer entry');
	}
	assert.ok(Array.isArray(desc.kernelSources) && desc.kernelSources.length > 0);
	assert.ok(desc.kernelSources.includes('kernel/tick.c6'));
	for (const rel of desc.kernelSources) {
		assert.equal(typeof rel, 'string');
		assert.ok(rel.length > 0, 'empty kernelSources entry');
	}
	assert.deepEqual(desc.linuxAbi, {
		supported: true, entry: 'linux.syscall', guest: 'alpine-busybox', reason: '',
	});
	assert.deepEqual(desc.capabilities, {
		tty: true, fs: true, net: true, cache: true, clock: true, process: true, build: false,
	});
	assert.deepEqual(desc.requires.tools, ['node', 'chromium']);
	assert.ok(Array.isArray(desc.requires.artifacts) && desc.requires.artifacts.length >= 3);
	for (const [name, value] of Object.entries(desc.capabilities)) {
		assert.equal(typeof value, 'boolean', 'capabilities.' + name + ' is not a boolean');
	}
	assert.equal(typeof desc.notes, 'object');
	/* A descriptor must survive postMessage/JSON (the Worker posts it). */
	assert.deepEqual(JSON.parse(JSON.stringify(desc)), desc);
});

test('describe() is a pure function (two calls, equal documents)', () => {
	assert.deepEqual(describe(), describe());
});

/* ---- 2. the listed files are real --------------------------------------- */
test('every portLayer path exists under the repository root', () => {
	const desc = describe();
	const missing = desc.portLayer.filter((rel) => !existsSync(path.join(REPO, rel)));
	assert.deepEqual(missing, [], 'portLayer paths missing from the tree: ' + missing.join(', '));
});

test('every required artifact path exists under the repository root', () => {
	const desc = describe();
	const missing = desc.requires.artifacts.filter((rel) => !existsSync(path.join(REPO, rel)));
	assert.deepEqual(missing, [], 'required artifacts missing from the tree: ' + missing.join(', '));
});

test('the declared kernel sources are real files, with a kernel/*.c6 subset', () => {
	const sources = describe().kernelSources;
	assert.ok(sources.length > 0, 'kernelSources is empty');
	for (const rel of sources) {
		assert.ok(existsSync(path.join(REPO, rel)), rel + ' does not exist');
	}
	const kernelEntries = sources.filter((rel) => rel.startsWith('kernel/'));
	assert.ok(kernelEntries.length > 0, 'no kernel/*.c6 source listed');
	for (const rel of kernelEntries) assert.match(rel, /^kernel\/[^/]+\.c6$/);
	/* Both wasm ends boot the same committed artifact (docs §5), so their
	 * source lists have to name the same build rule. */
	assert.ok(sources.includes('kernel/tick.c6'), 'kernel/tick.c6 is the wasm kernel entry point');
});

/* ---- 3. capability detection -------------------------------------------- */
test('archCapabilities({}) is all-false except clock/process and never throws', () => {
	const caps = archCapabilities({});
	assert.deepEqual(caps, {
		tty: false, fs: false, net: false, cache: false, clock: true, process: true,
	});
});

test('archCapabilities(browser-shaped env) turns tty/fs/net/cache on', () => {
	const caps = archCapabilities({
		Worker: function Worker() {},
		SharedArrayBuffer: function SharedArrayBuffer() {},
		navigator: { storage: { getDirectory() {} } },
		crossOriginIsolated: true,
		WebSocket: function WebSocket() {},
	});
	assert.deepEqual(caps, {
		tty: true, fs: true, net: true, cache: true, clock: true, process: true,
	});
});

test('archCapabilities() with no argument does not throw in Node', () => {
	const caps = archCapabilities();
	assert.equal(typeof caps.tty, 'boolean');
	assert.equal(typeof caps.process, 'boolean');
	/* Node has no Worker: the SAB console tty cannot exist here. */
	assert.equal(caps.tty, false);
});

test('describe({ env: { Worker: undefined } }) stays valid and reports net:false', () => {
	const desc = describe({ env: { Worker: undefined } });
	assert.equal(desc.kind, 'wasm-host');
	assert.equal(desc.contract, 1);
	assert.equal(desc.notes.Worker, false);
	assert.equal(desc.notes.net, false);
	assert.equal(desc.notes.tty, false);
	assert.equal(desc.notes.clock, true);
	assert.equal(desc.notes.process, true);
	/* The architectural capabilities do not depend on the host probe. */
	assert.equal(desc.capabilities.net, true);
	assert.deepEqual(JSON.parse(JSON.stringify(desc)), desc);
});

/* ---- 4. browser safety (textual assertion) ------------------------------ */
test('the module has no top-level node: import and no top-level process. statement', () => {
	const source = readFileSync(SOURCE, 'utf8');
	const lines = source.split(/\r?\n/);
	const nodeImports = lines.filter((line) => /^\s*(?:import|export)\b[^;]*'node:/.test(line))
		.filter((line) => line === line.trimStart() || /^import\b/.test(line));
	assert.deepEqual(nodeImports, [], 'top-level node: import: ' + nodeImports.join(' | '));
	assert.ok(!/^import\b[^;]*'node:/m.test(source), 'top-level `import … from \'node:…\'`');
	assert.ok(!/^process\./m.test(source), 'a statement at column 0 starts with `process.`');
	/* Every `process.` use must be indented, i.e. inside a function body (the
	 * CLI guard and run() are the only places that may touch it). */
	const offenders = lines.filter((line) =>
		line.includes('process.') &&
		!/^\s/.test(line) &&
		/* A full-line comment at column 0 is prose, not a reference. */
		!/^\s*(?:\/\/|\/\*|\*)/.test(line));
	assert.deepEqual(offenders, [], 'process. used at top level: ' + offenders.join(' | '));
});

/* ---- 5. the factory ------------------------------------------------------ */
test('createBrowserArch() exposes id + the three host factories', () => {
	const arch = createBrowserArch({ sab: null, log: () => {} });
	assert.equal(arch.id, 'c6os-arch-browser');
	assert.equal(typeof arch.describe, 'function');
	assert.equal(typeof arch.createTty, 'function');
	assert.equal(typeof arch.createNet, 'function');
	assert.equal(typeof arch.createFs, 'function');
	const desc = arch.describe();
	assert.equal(desc.id, browserArch.id);
	assert.equal(desc.kind, 'wasm-host');
});

test('createNet() without a Worker host answers { ready:false } instead of throwing', async () => {
	/* Node has no global Worker: net-bridge.mjs returns the documented
	 * "Worker unavailable" bridge.  This pins the pass-through, not the net. */
	const arch = createBrowserArch({ log: () => {} });
	const bridge = await arch.createNet({ config: { relayUrl: '', dohEndpoints: undefined } });
	assert.equal(bridge.ready, false);
	assert.equal(bridge.net, null);
	assert.match(String(bridge.error), /Worker/);
	assert.equal(typeof bridge.terminate, 'function');
});

test('createFs() builds the MountedFs(ImageFs) facade from a minimal /1 image', () => {
	const passwd = 'root:x:0:0:root:/root:/bin/sh\n';
	const manifest = {
		format: 'c6os-x64-alpine-image/1',
		writable: ['/tmp'],
		entries: [
			{ path: '/', kind: 'dir', mode: 0o755 },
			{ path: '/etc', kind: 'dir', mode: 0o755 },
			{ path: '/etc/passwd', kind: 'file', mode: 0o644, offset: 0, bytes: passwd.length },
			{ path: '/tmp', kind: 'dir', mode: 0o1777 },
		],
	};
	const blob = new TextEncoder().encode(passwd);
	const arch = createBrowserArch({ log: () => {} });
	const fs = arch.createFs(manifest, blob, { log: () => {} });
	assert.equal(typeof fs, 'object');
	assert.equal(typeof fs.open, 'function');
	assert.equal(typeof fs.read, 'function');
	assert.equal(typeof fs.stat, 'function');
	/* It really is the mount facade around the image table: unmounted, a
	 * mounted-path check answers "nothing mounted" rather than throwing. */
	assert.deepEqual(fs.mountInfo(), []);
	assert.equal(fs.inner.manifest.format, 'c6os-x64-alpine-image/1');
	assert.equal(fs.inner.nodes.get('/etc/passwd').data.length, passwd.length);
});

test('createFs() passes the caller log through to the mount facade', () => {
	const lines = [];
	const manifest = {
		format: 'c6os-x64-alpine-image/1',
		writable: [],
		entries: [{ path: '/', kind: 'dir', mode: 0o755 }],
	};
	const arch = createBrowserArch({ log: () => lines.push('arch') });
	const fs = arch.createFs(manifest, new Uint8Array(0), { log: (line) => lines.push(line) });
	fs.log('hello');
	assert.deepEqual(lines, ['hello']);
});

/* ---- 6. plan() / run() surfaces ----------------------------------------- */
test('plan() describes the three steps without touching the filesystem', () => {
	const planned = browserArch.plan({ root: '/repo' });
	assert.equal(planned.arch, 'c6os-arch-browser');
	assert.equal(planned.contract, 1);
	assert.deepEqual(planned.steps.map((step) => step.name), ['stage', 'serve', 'boot']);
	const stage = planned.steps[0];
	assert.equal(stage.cwd, '/repo');
	assert.ok(stage.args.includes('build/arch-dist'));
	assert.ok(Array.isArray(planned.artifacts) && planned.artifacts.length >= 3);
	assert.deepEqual(planned.blockers, []);
});

test('run() is an async function (the boot itself is the acceptance run)', () => {
	assert.equal(typeof browserArch.run, 'function');
	assert.equal(browserArch.run.constructor.name, 'AsyncFunction');
});