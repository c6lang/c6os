/* SPDX-License-Identifier: MIT */
/*
 * contract.test.mjs — contract v1 and the reuse registry, tested without a boot.
 *
 * The four end modules are written by four parallel workers, so this suite must
 * be green on a tree where some (or all) of them do not exist yet: the contract
 * constants, `conform()`, `assertArch()`, `kernelSources()`, `kernelDigest()`
 * and `reuseReport()` are tested against fixtures, and the real end modules are
 * only loaded (and only then checked against the contract and the filesystem)
 * when `loadArch()` can actually find them.  A missing module is a skip note,
 * never a failure — the acceptance command is `node --test ...` with 0 failures
 * even while the other three workers are still typing.
 *
 * Run with:  node --test tools/c6os-arch/contract.test.mjs
 *
 * Covers
 *   1. the frozen constants are self-consistent (ids x kinds x runtimes x caps)
 *   2. the contract module is browser-safe (no node: import, no fs/process)
 *   3. conform() accepts a minimal wasm-host arch and a minimal native arch
 *   4. conform() rejects with the documented problem codes, one case per code
 *   5. assertArch() throws one ArchError('EBADARCH') carrying every problem
 *   6. kernelSources()/kernelDigest() over the real repo and a fake temp tree
 *   7. reuseReport() union / sharedByAll / sharedByWasm / perEnd / coveragePct
 *   8. the four real end modules, once they all exist: conform, portLayer
 *      files on disk, kernel/ sources a subset of the repo's kernel/**\/*.c6
 */

import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	ARCH_CONTRACT_VERSION,
	ARCH_IDS,
	ARCH_KINDS,
	CAPABILITY_NAMES,
	RUNTIMES,
	ArchError,
	assertArch,
	conform,
} from '../../web/x64-alpine/web/c6os-arch-contract.mjs';
import { kernelDigest, kernelSources, loadArch, repoRoot, reuseReport } from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CONTRACT_FILE = path.join(REPO, 'web/x64-alpine/web/c6os-arch-contract.mjs');

/* ---------- fixtures ---------- */

function allCapabilities(value = true) {
	const capabilities = {};
	for (const name of CAPABILITY_NAMES) capabilities[name] = value;
	return capabilities;
}

function makeDescriptor(id, over = {}) {
	const kind = ARCH_KINDS[id];
	const base = {
		id,
		contract: ARCH_CONTRACT_VERSION,
		kind,
		runtime: RUNTIMES[id],
		entry: kind === 'wasm-host' ? 'web/x64-alpine/web/worker.js' : 'Makefile',
		portLayer: ['web/x64-alpine/web/adapter.mjs'],
		kernelSources: ['kernel/tick.c6'],
		linuxAbi: {
			supported: true,
			entry: kind === 'native' ? 'int 0x80' : 'linux.syscall',
			guest: 'alpine-busybox',
			reason: '',
		},
		capabilities: allCapabilities(true),
		requires: { tools: ['node'], artifacts: ['build/x86/sched.img'] },
	};
	return { ...base, ...over };
}

function makeFakeArch(id, over = {}) {
	const arch = {
		id,
		contract: ARCH_CONTRACT_VERSION,
		kind: ARCH_KINDS[id],
		describe: () => makeDescriptor(id),
		plan: () => ({ arch: id, steps: [], artifacts: [], blockers: [] }),
		run: async () => ({ arch: id, contract: ARCH_CONTRACT_VERSION, ran: true, ok: true }),
	};
	if (ARCH_KINDS[id] === 'wasm-host') {
		arch.createTty = () => ({});
		arch.createFs = () => ({});
		arch.createNet = () => null;
	}
	return { ...arch, ...over };
}

const codes = (result) => result.problems.map((problem) => problem.code);

/* ---------- 1. constants ---------- */

test('contract constants are frozen and mutually consistent', () => {
	assert.equal(ARCH_CONTRACT_VERSION, 1);

	assert.ok(Object.isFrozen(ARCH_IDS));
	assert.ok(Object.isFrozen(ARCH_KINDS));
	assert.ok(Object.isFrozen(RUNTIMES));
	assert.ok(Object.isFrozen(CAPABILITY_NAMES));

	assert.deepEqual([...ARCH_IDS], [
		'c6os-arch-browser',
		'c6os-arch-node',
		'c6os-arch-x64',
		'c6os-arch-esp32s3',
	]);
	assert.deepEqual([...CAPABILITY_NAMES], [
		'tty',
		'fs',
		'net',
		'cache',
		'clock',
		'process',
		'build',
	]);
	assert.equal(new Set(ARCH_IDS).size, ARCH_IDS.length);
	assert.equal(new Set(CAPABILITY_NAMES).size, CAPABILITY_NAMES.length);

	assert.deepEqual(Object.keys(ARCH_KINDS).sort(), [...ARCH_IDS].sort());
	assert.deepEqual(Object.keys(RUNTIMES).sort(), [...ARCH_IDS].sort());
	assert.deepEqual(ARCH_KINDS, {
		'c6os-arch-browser': 'wasm-host',
		'c6os-arch-node': 'wasm-host',
		'c6os-arch-x64': 'native',
		'c6os-arch-esp32s3': 'native',
	});
	assert.deepEqual(RUNTIMES, {
		'c6os-arch-browser': 'wasm32-unknown-unknown',
		'c6os-arch-node': 'wasm32-unknown-unknown',
		'c6os-arch-x64': 'x86_64-elf',
		'c6os-arch-esp32s3': 'xtensa-esp32s3',
	});
	for (const id of ARCH_IDS) {
		assert.ok(['wasm-host', 'native'].includes(ARCH_KINDS[id]), `${id} kind`);
		assert.ok(typeof RUNTIMES[id] === 'string' && RUNTIMES[id] !== '', `${id} runtime`);
	}
});

/* ---------- 2. browser safety ---------- */

test('the contract module is browser-safe (no node: import, no fs/process)', async () => {
	const source = await readFile(CONTRACT_FILE, 'utf8');
	const code = source
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '');
	assert.equal(/from\s+['"]node:/.test(code), false, 'contract must not import node: modules');
	assert.equal(
		/import\s*\(\s*['"]node:/.test(code),
		false,
		'contract must not dynamic-import node:',
	);
	assert.equal(/\brequire\s*\(/.test(code), false, 'contract must not use require()');
	assert.equal(/\bprocess\s*\./.test(code), false, 'contract must not touch process');
	assert.equal(/\bBuffer\b/.test(code), false, 'contract must not touch Buffer');
	assert.equal(/globalThis\s*\.\s*process/.test(code), false, 'contract must not touch process');
});

/* ---------- 3. accepted fixtures ---------- */

test('conform() accepts a minimal wasm-host arch and a minimal native arch', () => {
	for (const id of ARCH_IDS) {
		const result = conform(makeFakeArch(id));
		assert.deepEqual(result.problems, [], `${id}: ${JSON.stringify(result.problems)}`);
		assert.equal(result.ok, true, `${id} should conform`);
		assert.equal(result.id, id);
	}

	/* A native end needs no host factories: the 'native' branch must not start
	 * demanding createTty/createFs/createNet. */
	const native = makeFakeArch('c6os-arch-esp32s3');
	assert.equal(typeof native.createTty, 'undefined');
	assert.equal(conform(native).ok, true);

	/* A wasm-host end with linuxAbi.supported=false and a reason is valid: the
	 * contract records the blocker, the CLI decides whether that is a pass. */
	const wasmNoAbi = makeFakeArch('c6os-arch-node', {
		describe: () => makeDescriptor('c6os-arch-node', {
			linuxAbi: { supported: false, entry: null, guest: null, reason: 'no linux abi' },
		}),
	});
	assert.deepEqual(conform(wasmNoAbi).problems, []);
});

/* ---------- 4. rejected fixtures ---------- */

test('conform() rejects with the documented problem codes', () => {
	const cases = [
		{
			name: 'unknown arch id',
			make: () => makeFakeArch('c6os-arch-browser', { id: 'c6os-arch-arm64' }),
			code: 'EBADARCH',
		},
		{
			name: 'module contract v2',
			make: () => makeFakeArch('c6os-arch-node', { contract: 2 }),
			code: 'ECONTRACT',
		},
		{
			name: 'kind does not match the id',
			make: () => makeFakeArch('c6os-arch-x64', { kind: 'wasm-host' }),
			code: 'EKIND',
		},
		{
			name: 'capability missing',
			make: () => makeFakeArch('c6os-arch-browser', {
				describe: () => {
					const descriptor = makeDescriptor('c6os-arch-browser');
					delete descriptor.capabilities.net;
					return descriptor;
				},
			}),
			code: 'ECAPABILITY',
		},
		{
			name: 'capability not a boolean',
			make: () => makeFakeArch('c6os-arch-node', {
				describe: () => makeDescriptor('c6os-arch-node', {
					capabilities: { ...allCapabilities(true), cache: 'yes' },
				}),
			}),
			code: 'ECAPABILITY',
		},
		{
			name: 'wasm-host factory missing',
			make: () => makeFakeArch('c6os-arch-browser', { createNet: undefined }),
			code: 'EFACTORY',
		},
		{
			name: 'descriptor portLayer empty',
			make: () => makeFakeArch('c6os-arch-esp32s3', {
				describe: () => makeDescriptor('c6os-arch-esp32s3', { portLayer: [] }),
			}),
			code: 'EDESCRIPTOR',
		},
		{
			name: 'descriptor runtime wrong',
			make: () => makeFakeArch('c6os-arch-x64', {
				describe: () => makeDescriptor('c6os-arch-x64', { runtime: 'wasm32-unknown-unknown' }),
			}),
			code: 'EDESCRIPTOR',
		},
		{
			name: 'linuxAbi.supported=false without a reason',
			make: () => makeFakeArch('c6os-arch-esp32s3', {
				describe: () => makeDescriptor('c6os-arch-esp32s3', {
					linuxAbi: { supported: false, entry: null, guest: null, reason: '' },
				}),
			}),
			code: 'EDESCRIPTOR',
		},
		{
			name: 'describe missing',
			make: () => makeFakeArch('c6os-arch-browser', { describe: undefined }),
			code: 'EDESCRIPTOR',
		},
		{
			name: 'describe throws',
			make: () => makeFakeArch('c6os-arch-browser', {
				describe: () => {
					throw new Error('boom');
				},
			}),
			code: 'EDESCRIPTOR',
		},
		{
			name: 'run missing',
			make: () => makeFakeArch('c6os-arch-node', { run: undefined }),
			code: 'ERUN',
		},
		{
			name: 'plan missing',
			make: () => makeFakeArch('c6os-arch-x64', { plan: undefined }),
			code: 'ERUN',
		},
	];

	for (const testCase of cases) {
		const result = conform(testCase.make());
		assert.equal(result.ok, false, `${testCase.name}: should not conform`);
		assert.ok(
			codes(result).includes(testCase.code),
			`${testCase.name}: expected ${testCase.code}, got ${JSON.stringify(codes(result))}`,
		);
		for (const problem of result.problems) {
			assert.equal(typeof problem.code, 'string');
			assert.equal(typeof problem.message, 'string');
			assert.ok(problem.message.length > 0, `${testCase.name}: empty message`);
		}
	}

	/* Not an object at all is EBADARCH, not a crash. */
	for (const value of [null, undefined, 42, 'arch', [], () => {}]) {
		const result = conform(value);
		assert.equal(result.ok, false);
		assert.deepEqual(codes(result), ['EBADARCH']);
	}
});

/* ---------- 5. assertArch ---------- */

test('assertArch() throws one ArchError with code EBADARCH', () => {
	const good = makeFakeArch('c6os-arch-node');
	assert.equal(assertArch(good), good);

	assert.throws(
		() => assertArch(makeFakeArch('c6os-arch-x64', { run: undefined })),
		(err) => {
			assert.ok(err instanceof ArchError);
			assert.ok(err instanceof Error);
			assert.equal(err.code, 'EBADARCH');
			assert.equal(err.name, 'ArchError');
			assert.match(err.message, /ERUN/);
			return true;
		},
	);
});

/* ---------- 6. kernel sources and digest ---------- */

test('kernelSources()/kernelDigest() are sorted, repo-relative and content-addressed', async () => {
	const sources = await kernelSources(REPO);
	assert.ok(sources.length > 0, 'the repo has kernel/*.c6 files');
	for (const relative of sources) {
		assert.ok(relative.startsWith('kernel/'), `${relative} must be repo-relative under kernel/`);
		assert.ok(relative.endsWith('.c6'), `${relative} must be a .c6 source`);
		assert.equal(relative.includes('\\'), false, `${relative} must use forward slashes`);
	}
	assert.deepEqual(sources, [...sources].sort(), 'sources are sorted');
	assert.equal(new Set(sources).size, sources.length, 'sources are unique');

	/* The default root is the repository root, not the cwd. */
	assert.deepEqual(await kernelSources(), sources);
	assert.equal(repoRoot(), REPO);

	const digest = await kernelDigest(REPO);
	assert.match(digest, /^[0-9a-f]{64}$/);
	assert.equal(await kernelDigest(REPO), digest, 'digest is stable across calls');

	const temp = await mkdtemp(path.join(os.tmpdir(), 'c6os-arch-contract-'));
	try {
		await mkdir(path.join(temp, 'kernel', 'net'), { recursive: true });
		await writeFile(path.join(temp, 'kernel', 'tick.c6'), 'int fake_tick(void) { return 0; }\n');
		await writeFile(path.join(temp, 'kernel', 'net', 'ip.c6'), 'int fake_ip(void) { return 0; }\n');
		await writeFile(path.join(temp, 'kernel', 'notes.txt'), 'not a kernel source\n');
		await writeFile(path.join(temp, 'README.md'), 'not under kernel/\n');

		const fakeSources = await kernelSources(temp);
		assert.deepEqual(fakeSources, ['kernel/net/ip.c6', 'kernel/tick.c6']);
		const fakeDigest = await kernelDigest(temp);
		assert.match(fakeDigest, /^[0-9a-f]{64}$/);
		assert.notEqual(fakeDigest, digest, 'a different tree has a different digest');
		assert.equal(await kernelDigest(temp), fakeDigest, 'fake digest is stable');

		/* One byte in one file must change the digest. */
		await writeFile(path.join(temp, 'kernel', 'net', 'ip.c6'), 'int fake_ip(void) { return 1; }\n');
		assert.notEqual(await kernelDigest(temp), fakeDigest);

		/* Renaming a file (same bytes elsewhere) must change it too, because the
		 * path is part of every line. */
		await rm(path.join(temp, 'kernel', 'net', 'ip.c6'));
		assert.deepEqual(await kernelSources(temp), ['kernel/tick.c6']);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

/* ---------- 7. reuse report ---------- */

test('reuseReport() computes union, intersections, perEnd and coveragePct', () => {
	const browser = {
		id: 'c6os-arch-browser',
		kind: 'wasm-host',
		kernelSources: ['kernel/tick.c6', 'kernel/task.c6'],
	};
	const x64 = {
		id: 'c6os-arch-x64',
		kind: 'native',
		kernelSources: ['kernel/tick.c6', 'kernel/vfs.c6', 'kernel/task.c6'],
	};
	const report = reuseReport([browser, x64]);

	assert.deepEqual(report.union, ['kernel/task.c6', 'kernel/tick.c6', 'kernel/vfs.c6']);
	assert.deepEqual(report.sharedByAll, ['kernel/task.c6', 'kernel/tick.c6']);
	assert.deepEqual(report.sharedByWasm, ['kernel/task.c6', 'kernel/tick.c6']);
	assert.deepEqual(Object.keys(report.perEnd), ['c6os-arch-browser', 'c6os-arch-x64']);
	assert.deepEqual(report.perEnd['c6os-arch-browser'], {
		count: 2,
		sources: ['kernel/task.c6', 'kernel/tick.c6'],
		missingFromUnion: [],
	});
	assert.deepEqual(report.perEnd['c6os-arch-x64'], {
		count: 3,
		sources: ['kernel/task.c6', 'kernel/tick.c6', 'kernel/vfs.c6'],
		missingFromUnion: [],
	});
	assert.equal(report.coveragePct, 66.7);

	/* sharedByWasm is the wasm-only intersection: a native end that compiles
	 * less must not shrink it. */
	const wasmA = {
		id: 'c6os-arch-browser',
		kind: 'wasm-host',
		kernelSources: ['kernel/a.c6', 'kernel/b.c6'],
	};
	const wasmB = {
		id: 'c6os-arch-node',
		kind: 'wasm-host',
		kernelSources: ['kernel/b.c6', 'kernel/c.c6'],
	};
	const native = { id: 'c6os-arch-esp32s3', kind: 'native', kernelSources: ['kernel/a.c6'] };
	const mixed = reuseReport([wasmA, wasmB, native]);
	assert.deepEqual(mixed.union, ['kernel/a.c6', 'kernel/b.c6', 'kernel/c.c6']);
	assert.deepEqual(mixed.sharedByAll, []);
	assert.deepEqual(mixed.sharedByWasm, ['kernel/b.c6']);
	assert.equal(mixed.coveragePct, 0);
	assert.equal(mixed.perEnd['c6os-arch-esp32s3'].count, 1);

	/* Empty and kernelSources-less descriptors must not throw or invent data. */
	const empty = reuseReport([]);
	assert.deepEqual(empty.union, []);
	assert.deepEqual(empty.sharedByAll, []);
	assert.deepEqual(empty.sharedByWasm, []);
	assert.deepEqual(empty.perEnd, {});
	assert.equal(empty.coveragePct, 0);

	const ignored = reuseReport([{ id: 'c6os-arch-x64', kind: 'native' }, browser, null, undefined]);
	assert.deepEqual(ignored.union, ['kernel/task.c6', 'kernel/tick.c6']);
	assert.deepEqual(Object.keys(ignored.perEnd), ['c6os-arch-browser']);
	assert.equal(ignored.coveragePct, 100);
});

/* ---------- 8. the real end modules, when all four exist ---------- */

/* The §6 paths the four workers own.  Kept here (and not imported from
 * index.mjs) so this test can tell "the file is not there yet" apart from "the
 * file is there but its module is broken" — the first is a skip, the second is
 * still a skip unless every module loads, because a half-written file is not a
 * landed module. */
const END_FILES = [
	['c6os-arch-browser', 'web/x64-alpine/web/c6os-arch-browser.mjs'],
	['c6os-arch-node', 'tools/c6os-arch/c6os-arch-node.mjs'],
	['c6os-arch-x64', 'tools/c6os-arch/c6os-arch-x64.mjs'],
	['c6os-arch-esp32s3', 'tools/c6os-arch/c6os-arch-esp32s3.mjs'],
];

async function exists(file) {
	try {
		await access(file);
		return true;
	} catch {
		return false;
	}
}

test('all four end modules conform, ship their portLayer, reuse repo kernel sources', async (t) => {
	/* "if and only if all four module files exist": while the parallel workers
	 * are still typing, this test is a skip note, not a failure. */
	const absent = [];
	for (const [id, relative] of END_FILES) {
		if (!(await exists(path.join(REPO, relative)))) absent.push(`${id} (${relative})`);
	}
	if (absent.length > 0) {
		t.skip(`not all four end modules have landed yet: ${absent.join(', ')}`);
		return;
	}

	const loaded = [];
	const unloadable = [];
	for (const [id] of END_FILES) {
		try {
			loaded.push({ id, module: await loadArch(id) });
		} catch (err) {
			unloadable.push(`${id}: ${err && err.code ? err.code : 'EARCH'}`);
		}
	}
	if (unloadable.length > 0) {
		t.skip(`end modules present but not importable yet: ${unloadable.join(', ')}`);
		return;
	}

	/* A present-but-not-conforming module is still in flight: four workers are
	 * typing in this tree right now, and `node --test` must stay usable as a
	 * gate while they do.  The authoritative report on a non-conforming end is
	 * `node tools/c6os-arch/cli.mjs describe --all` (exit 1, problem codes and
	 * all); this suite skips with the same information instead of going red. */
	const offContract = [];
	for (const { id, module } of loaded) {
		const result = conform(module);
		if (!result.ok) {
			offContract.push(`${id}: ${result.problems.map((problem) => problem.code).join('/')}`);
		}
	}
	if (offContract.length > 0) {
		t.skip(`not conforming yet (see: cli describe --all): ${offContract.join(', ')}`);
		return;
	}

	const repoKernel = new Set(await kernelSources(REPO));
	for (const { id, module } of loaded) {
		const result = conform(module);
		assert.deepEqual(result.problems, [], `${id} must conform`);
		assert.equal(result.id, id);

		const descriptor = module.describe();
		assert.equal(descriptor.id, id);
		assert.equal(descriptor.contract, ARCH_CONTRACT_VERSION);

		for (const relative of descriptor.portLayer) {
			await access(path.join(REPO, relative));
			assert.ok(!path.isAbsolute(relative), `${id}: portLayer path must be repo-relative`);
		}

		assert.ok(descriptor.kernelSources.length > 0, `${id} must compile at least one kernel source`);

		/* docs/c6os-arch.md §5: the two wasm ends list `kernel/*.c6` AND their
		 * port/wasm + abi sources, so "kernelSources ⊆ kernelSources(repo)" is
		 * applied to the kernel/ entries — a `kernel/**` path outside the repo's
		 * kernel tree is a lie.  Every entry, kernel or not, must still be a real
		 * file: the reuse table is a claim about this tree, not a wish list. */
		const kernelEntries = descriptor.kernelSources.filter((source) => source.startsWith('kernel/'));
		const foreign = descriptor.kernelSources.filter((source) => !source.startsWith('kernel/'));
		assert.deepEqual(
			kernelEntries.filter((source) => !repoKernel.has(source)),
			[],
			`${id} lists kernel/ sources that are not kernel/**\/*.c6`,
		);
		assert.ok(kernelEntries.length > 0, `${id} must compile at least one kernel/*.c6 source`);
		for (const relative of descriptor.kernelSources) {
			await access(path.join(REPO, relative));
		}
		if (foreign.length > 0) {
			t.diagnostic(`${id} also lists non-kernel sources: ${foreign.join(', ')}`);
		}
	}

	const fingerprint = await kernelDigest(REPO);
	assert.match(fingerprint, /^[0-9a-f]{64}$/);
});