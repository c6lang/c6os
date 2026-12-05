#!/usr/bin/env node
/*
 * check-clean-tree-build.mjs — the build proof behind
 * `make check-clean-tree-build`.
 *
 * The bug this answers: a build input that exists in a dirty work tree but is
 * not in the tracked set makes `make` succeed locally and fail on every fresh
 * checkout.  Locally fixing the tree proves nothing; the proof is to build in
 * a directory that contains ONLY tracked files and compare the bytes with the
 * artifact the page ships.
 *
 * Two extraction modes:
 *
 *   default            `git archive HEAD | tar -x -C <tmp>` — exactly the
 *                      committed tree.  This is the strict proof and the one
 *                      that catches an untracked input before it is committed.
 *   --include-dirty    copy the working-tree version of every path in
 *                      `git ls-files` into <tmp>.  Needed while the fix is
 *                      still uncommitted (the acceptance path: wasm_mem.ll is
 *                      in the working tree but HEAD may predate it).  On a
 *                      clean checkout this is identical to the archive mode.
 *
 * Then it runs
 *   make build/wasm-load/c6os.wasm WASM_C6=<c6>
 * in <tmp>, hashes the result and compares it byte-for-byte with
 * web/x64-alpine/c6os/build/wasm-load/c6os.wasm.  Equal bytes prove the
 * tracked input set really is what produces the shipped kernel.
 *
 * The c6 compiler is not part of the repository.  When it is absent (e.g. a
 * plain ubuntu-latest CI runner) the script prints an explicit
 * `SKIP: no c6 compiler` line and exits 0, matching the tree's `SKIP: no
 * egress (...)` convention for unavoidable environment gaps.  Pass
 * --require-toolchain to turn that skip into a failure.
 *
 * Usage:
 *   node tools/ci/check-clean-tree-build.mjs [--root DIR] [--include-dirty]
 *        [--c6 PATH] [--expected PATH] [--target PATH] [--make PATH]
 *        [--timeout-ms N] [--keep] [--require-toolchain] [--verbose]
 *
 *   make check-clean-tree-build WASM_C6=/path/to/c6
 *
 * Exit codes: 0 identical (or toolchain skip), 1 mismatch/build failure,
 * 2 usage error.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
	readFileSync, readlinkSync, rmSync, symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SHIPPED_REL = 'web/x64-alpine/c6os/build/wasm-load/c6os.wasm';
const TARGET_REL = 'build/wasm-load/c6os.wasm';

const argv = process.argv.slice(2);
let root = REPO;
let includeDirty = false;
let c6 = process.env.WASM_C6 || '';
let expectedRel = SHIPPED_REL;
let targetRel = TARGET_REL;
let makeCmd = process.env.MAKE || 'make';
let timeoutMs = 600000;
let keep = false;
let requireToolchain = false;
let verbose = false;
for (let i = 0; i < argv.length; i += 1) {
	switch (argv[i]) {
		case '--root': root = path.resolve(argv[++i]); break;
		case '--include-dirty': includeDirty = true; break;
		case '--c6': c6 = argv[++i] || ''; break;
		case '--expected': expectedRel = argv[++i]; break;
		case '--target': targetRel = argv[++i]; break;
		case '--make': makeCmd = argv[++i]; break;
		case '--timeout-ms': timeoutMs = Number(argv[++i]); break;
		case '--keep': keep = true; break;
		case '--require-toolchain': requireToolchain = true; break;
		case '--verbose': verbose = true; break;
		case '-h':
		case '--help':
			process.stdout.write('usage: node tools/ci/check-clean-tree-build.mjs ' +
				'[--root DIR] [--include-dirty] [--c6 PATH] [--expected PATH] ' +
				'[--target PATH] [--make PATH] [--timeout-ms N] [--keep] ' +
				'[--require-toolchain] [--verbose]\n');
			process.exit(0);
			break;
		default:
			process.stderr.write('[clean-tree] unknown argument: ' + argv[i] + '\n');
			process.exit(2);
	}
}
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
	process.stderr.write('[clean-tree] bad --timeout-ms\n');
	process.exit(2);
}

const log = (msg) => process.stdout.write('[clean-tree] ' + msg + '\n');
const fail = (msg) => { log('FAIL: ' + msg); process.exitCode = 1; };
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const fmt = (n) => Number(n).toLocaleString('en-US');

function git(args) {
	const r = spawnSync('git', ['-C', root, ...args], {
		encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) throw r.error;
	if (r.status !== 0) {
		throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || '').trim());
	}
	return r;
}

/* Resolve a compiler given either a path or a bare command name. */
function resolveExecutable(cmd) {
	if (!cmd) return null;
	if (cmd.includes('/')) {
		return existsSync(cmd) ? cmd : null;
	}
	for (const dir of (process.env.PATH || '').split(path.delimiter)) {
		if (!dir) continue;
		const abs = path.join(dir, cmd);
		if (existsSync(abs)) return abs;
	}
	return null;
}

/* Copy one tracked path (regular file or symlink), preserving its mode. */
function copyTracked(srcRel, tmp) {
	const src = path.join(root, srcRel);
	const dst = path.join(tmp, srcRel);
	if (!existsSync(src) && !isSymlink(src)) {
		throw new Error('tracked file is missing from the working tree: ' + srcRel +
			' (restore it or drop it from the index first)');
	}
	mkdirSync(path.dirname(dst), { recursive: true });
	const st = lstatSync(src);
	if (st.isSymbolicLink()) {
		symlinkSync(readlinkSync(src), dst);
		return;
	}
	copyFileSync(src, dst);
	chmodSync(dst, st.mode & 0o777);
}

function isSymlink(p) {
	try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function extractTracked(tmp) {
	if (includeDirty) {
		const files = git(['ls-files', '-z']).stdout.split('\0').filter(Boolean);
		for (const f of files) copyTracked(f, tmp);
		return { mode: 'include-dirty (git ls-files; working-tree contents)', files: files.length };
	}
	const r = spawnSync('bash', [
		'-o', 'pipefail', '-c',
		'git -C "$1" archive --format=tar HEAD | tar -x -C "$2"',
		'bash', root, tmp,
	], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	if (r.error) throw r.error;
	if (r.status !== 0) {
		throw new Error('git archive HEAD | tar -x failed: ' + (r.stderr || '').trim() +
			' (use --include-dirty for an uncommitted tree)');
	}
	const files = git(['ls-tree', '-r', '--name-only', '-z', 'HEAD']).stdout
		.split('\0').filter(Boolean).length;
	return { mode: 'archive (git archive HEAD)', files };
}

function main() {
	if (!existsSync(path.join(root, 'Makefile'))) {
		process.stderr.write('[clean-tree] no Makefile under ' + root + '\n');
		process.exit(2);
	}

	let tmp;
	try {
		tmp = mkdtempSync(path.join(os.tmpdir(), 'c6os-clean-build-'));
	} catch (err) {
		process.stderr.write('[clean-tree] cannot create temp dir: ' + ((err && err.message) || err) + '\n');
		process.exit(2);
	}

	const cleanup = () => {
		if (keep) log('kept: ' + tmp);
		else rmSync(tmp, { recursive: true, force: true });
	};

	log('root: ' + root);
	try {
		const extraction = extractTracked(tmp);
		log('mode: ' + extraction.mode + ' — ' + fmt(extraction.files) + ' tracked files');
	} catch (err) {
		cleanup();
		fail(((err && err.message) || String(err)));
		return;
	}
	log('work: ' + tmp);

	/* The specific file that motivated this gate: give a targeted failure
	 * instead of a cryptic make error when the extracted set lost it. */
	const memIr = path.join(tmp, 'abi/wasm-linux/wasm_mem.ll');
	if (!existsSync(memIr)) {
		fail('the extracted tracked set has no abi/wasm-linux/wasm_mem.ll, so the ' +
			'kernel cannot provide memory.size/memory.grow — commit it (with the ' +
			'`!abi/wasm-linux/wasm_mem.ll` line in .gitignore) or run with --include-dirty');
		cleanup();
		return;
	}

	const compiler = resolveExecutable(c6);
	if (!compiler) {
		cleanup();
		const msg = 'no c6 compiler' + (c6 ? ' at ' + c6 : ' (pass --c6 PATH or WASM_C6=...)');
		if (requireToolchain) {
			fail(msg);
			return;
		}
		log('SKIP: ' + msg + ' — the clean-tree build proof was NOT run ' +
			'(same convention as the network-dependent checks; pass --require-toolchain to fail)');
		return;
	}
	log('compiler: ' + compiler);

	const started = Date.now();
	const r = spawnSync(makeCmd, ['-C', tmp, targetRel, 'WASM_C6=' + compiler, 'WASM_GUEST=0'], {
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		timeout: timeoutMs,
		env: (() => {
			const env = { ...process.env };
			delete env.MAKEFLAGS;
			delete env.MFLAGS;
			delete env.MAKEOVERRIDES;
			env.MAKELEVEL = '0';
			return env;
		})(),
	});
	const elapsed = ((Date.now() - started) / 1000).toFixed(2);
	const out = ((r.stdout || '') + (r.stderr || '')).trim();
	if (r.error) {
		cleanup();
		fail('could not run `' + makeCmd + '` (' + r.error.message + ')');
		return;
	}
	if (r.status !== 0) {
		const tail = out.split('\n').slice(-25).join('\n');
		cleanup();
		fail('the clean-tree build failed (exit ' + r.status + ', ' + elapsed + ' s); tail:\n' + tail);
		return;
	}
	if (verbose) log('build output:\n' + out.split('\n').slice(-8).join('\n'));

	const builtPath = path.join(tmp, targetRel);
	const shippedPath = path.join(root, expectedRel);
	if (!existsSync(builtPath)) {
		cleanup();
		fail('the build reported success but ' + targetRel + ' does not exist in the temp tree');
		return;
	}
	if (!existsSync(shippedPath)) {
		cleanup();
		fail('shipped artifact is missing: ' + expectedRel);
		return;
	}
	const built = readFileSync(builtPath);
	const shipped = readFileSync(shippedPath);
	const builtSha = sha256(built);
	const shippedSha = sha256(shipped);

	log('build: `make ' + targetRel + ' WASM_C6=' + compiler + '` (' + elapsed + ' s)');
	log('built:   ' + fmt(built.length) + ' B  sha256 ' + builtSha);
	log('shipped: ' + fmt(shipped.length) + ' B  sha256 ' + shippedSha);
	cleanup();

	if (builtSha !== shippedSha) {
		fail('kernel sha256 mismatch: built ' + builtSha + ', shipped ' + shippedSha +
			' — the tracked input set does not reproduce the shipped artifact ' +
			'(re-run with --keep to inspect the temp tree)');
		return;
	}
	log('PASS: clean-tree kernel is byte-identical to the shipped artifact');
}

main();