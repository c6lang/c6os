/* SPDX-License-Identifier: MIT */
/*
 * index.mjs — the c6os-arch registry: load one end, measure what it reuses.
 *
 * docs/c6os-arch.md §5 makes "reuse the kernel" a number instead of a slogan:
 * every end's descriptor lists the `kernel/*.c6` files it really compiles,
 * and this file turns those lists into a union, an intersection and a coverage
 * percentage.  §3.5 puts the same file in charge of the one safe way to reach
 * an end module — `loadArch(id)` — so the CLI never imports a module that a
 * parallel worker is still writing, and `list` keeps working on a tree where
 * three of the four modules do not exist yet.
 *
 * Everything here is deterministic and side-effect free on import: sorted
 * paths, sorted lines, sha256 over bytes (never over mtimes or directory
 * order), so two machines that hold the same kernel sources report the same
 * `kernelDigest()`.
 *
 * Paths are repo-relative with forward slashes on every platform: they end up
 * in evidence JSON and in the reuse table that a human compares across ends.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ARCH_IDS, ArchError } from '../../web/x64-alpine/web/c6os-arch-contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* Repo-relative, resolved against this module so `loadArch()` works no matter
 * where the caller's cwd is.  The browser end lives in the page tree because it
 * IS the page's port layer; the other three sit next to this file. */
const END_MODULES = Object.freeze({
	'c6os-arch-browser': '../../web/x64-alpine/web/c6os-arch-browser.mjs',
	'c6os-arch-node': './c6os-arch-node.mjs',
	'c6os-arch-x64': './c6os-arch-x64.mjs',
	'c6os-arch-esp32s3': './c6os-arch-esp32s3.mjs',
});

const KERNEL_DIR = 'kernel';
const KERNEL_SUFFIX = '.c6';

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (value) => value.split(path.sep).join('/');

/* The repository root, computed from this file (tools/c6os-arch/index.mjs). */
export function repoRoot() {
	return path.resolve(HERE, '..', '..');
}

/* Dynamic-import one end module.  A missing/broken module is a typed error,
 * never an import-time crash of the CLI. */
export async function loadArch(id) {
	const relative = END_MODULES[id];
	if (relative === undefined) {
		const known = ARCH_IDS.join(', ');
		throw new ArchError('EARCH', `unknown arch id ${JSON.stringify(id)} (known: ${known})`);
	}
	const file = path.resolve(HERE, relative);
	try {
		return await import(pathToFileURL(file).href);
	} catch (err) {
		const detail = err && err.message ? err.message : String(err);
		const wrapped = new ArchError('EARCH', `${id}: cannot load ${toPosix(relative)}: ${detail}`);
		wrapped.cause = err;
		throw wrapped;
	}
}

/* Recursive, sorted `kernel/**\/*.c6` list, repo-relative and forward-slashed.
 * Hand-rolled on node:fs/promises so the registry has no glob dependency (and
 * no shell, so a kernel file named like a pattern cannot expand into one). */
export async function kernelSources(root = repoRoot()) {
	const base = path.resolve(root);
	const found = [];

	const walk = async (dir, prefix) => {
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch (err) {
			/* A tree without kernel/ has zero kernel sources, not an error. */
			if (err && err.code === 'ENOENT') return;
			throw err;
		}
		entries.sort((a, b) => compare(a.name, b.name));
		for (const entry of entries) {
			const rel = `${prefix}${entry.name}`;
			if (entry.isDirectory()) {
				await walk(path.join(dir, entry.name), `${rel}/`);
			} else if (entry.isFile() && entry.name.endsWith(KERNEL_SUFFIX)) {
				found.push(rel);
			}
		}
	};

	await walk(path.join(base, KERNEL_DIR), `${KERNEL_DIR}/`);
	return found.sort(compare);
}

/* sha256 over the sorted lines `relpath + '\0' + sha256(bytes) + '\n'`.
 * Directory order, timestamps and file modes are deliberately excluded so the
 * digest identifies kernel content, not the checkout. */
export async function kernelDigest(root = repoRoot()) {
	const base = path.resolve(root);
	const lines = [];
	for (const rel of await kernelSources(base)) {
		const bytes = await fs.readFile(path.join(base, rel));
		const sha256 = createHash('sha256').update(bytes).digest('hex');
		lines.push(`${rel}\0${sha256}\n`);
	}
	return createHash('sha256').update(lines.join(''), 'utf8').digest('hex');
}

/* The reuse table: which kernel sources the ends have in common, and how much
 * of the union each end actually compiles.
 *
 * `missingFromUnion` is the literal invariant the docs name: the sources a
 * descriptor lists that the union builder did not pick up.  By construction it
 * is always empty; a non-empty value means a descriptor listed something that
 * was filtered out, which callers should treat as a broken descriptor rather
 * than as a fact about the kernel. */
export function reuseReport(descriptors) {
	const input = Array.isArray(descriptors) ? descriptors : [];
	const ends = input.filter(
		(end) => end !== null && typeof end === 'object' && Array.isArray(end.kernelSources),
	);

	const unionSet = new Set();
	for (const end of ends) {
		for (const source of end.kernelSources) unionSet.add(source);
	}
	const union = [...unionSet].sort(compare);

	const sets = new Map(ends.map((end) => [end, new Set(end.kernelSources)]));
	const shared = (subset) => union.filter((source) => subset.every((set) => set.has(source)));

	const sharedByAll = ends.length > 0 ? shared(ends.map((end) => sets.get(end))) : [];
	const wasmEnds = ends.filter((end) => end.kind === 'wasm-host');
	const sharedByWasm = wasmEnds.length > 0 ? shared(wasmEnds.map((end) => sets.get(end))) : [];

	const ids = [];
	for (const end of ends) {
		const id = typeof end.id === 'string' ? end.id : '<unknown>';
		if (!ids.includes(id)) ids.push(id);
	}
	ids.sort(compare);

	const perEnd = {};
	for (const id of ids) {
		const sources = [...new Set(
			ends.filter((end) => (typeof end.id === 'string' ? end.id : '<unknown>') === id)
				.flatMap((end) => end.kernelSources),
		)].sort(compare);
		perEnd[id] = {
			count: sources.length,
			sources,
			missingFromUnion: sources.filter((source) => !unionSet.has(source)),
		};
	}

	const coveragePct = union.length > 0
		? Math.round((sharedByAll.length / union.length) * 1000) / 10
		: 0;

	return { union, sharedByAll, sharedByWasm, perEnd, coveragePct };
}