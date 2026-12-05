#!/usr/bin/env node
/*
 * check-tracked-inputs.mjs — the build-input gate behind
 * `make check-tracked-inputs`.
 *
 * The class of bug this exists for: abi/wasm-linux/wasm_mem.ll is hand-written
 * IR that the kernel build reads, but `.gitignore` line 7 (`*.ll`) matched it.
 * Everything built locally; the file was simply never committed, so a fresh
 * checkout could not produce c6os.wasm and no gate noticed.
 *
 * A build input is "tracked-able" when no ignore rule matches it:
 * `git add -A` (what the integrator runs) will then carry it into the commit,
 * and a fresh checkout will contain it.  An input that matches an ignore rule
 * is the dangerous case — it is invisible to `git add`, so it silently
 * disappears from the next checkout even when it exists in a dirty work tree.
 *
 * This script therefore:
 *   1. asks make itself for the WASM_* source/IR/header lists and the CI
 *      script variables, so the list cannot drift from the Makefile;
 *   2. adds the literal source prerequisites on wasm build rules
 *      (e.g. `$(FAKE_AGENT_WASM): tests/wasm/fake_agent.c`) and every header
 *      the wasm flags' -I directories expose (WASM_HDRS wildcards only one
 *      level, so include/<sub>/*.h would otherwise be missed);
 *   3. reads the guest build script(s) under tools/x64lang;
 *   4. reads the page asset lists out of the two dist builders
 *      (tools/wasm-browser/build-x64-alpine.mjs, used by pages.yml, and
 *      tools/wasm-browser/build-pages.mjs, used by `make wasm-pages`) plus the
 *      image/license directories those builders copy wholesale;
 *   5. reads the x64lang patch series (patches/ and the loose top-level
 *      *.patch files the README applies by hand);
 *   6. checks every one of those paths against `git ls-files` and
 *      `git check-ignore --no-index` (the latter so a tracked file that a
 *      rule still matches is caught too).
 *
 * Classification:
 *   tracked                    pass
 *   ignored (tracked or not)   FAIL — an ignore rule would drop it
 *   untracked, no ignore rule  pending-add — reported; `git add -A` includes it
 *                              (in a clean checkout this case cannot exist, so
 *                              CI and local agree).  --strict fails on it too.
 *   missing                    FAIL — a rule reads a file that is not there
 *
 * Usage:
 *   node tools/ci/check-tracked-inputs.mjs [--root DIR] [--strict]
 *                                          [--verbose] [--list]
 *
 * Exit codes: 0 every input is tracked or pending-add, 1 offenders found,
 * 2 usage/extraction error.  Read-only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

const argv = process.argv.slice(2);
let root = REPO;
let strict = false;
let verbose = false;
let listOnly = false;
for (let i = 0; i < argv.length; i += 1) {
	switch (argv[i]) {
		case '--root': root = path.resolve(argv[++i]); break;
		case '--strict': strict = true; break;
		case '--verbose': verbose = true; break;
		case '--list': listOnly = true; break;
		case '-h':
		case '--help':
			process.stdout.write('usage: node tools/ci/check-tracked-inputs.mjs ' +
				'[--root DIR] [--strict] [--verbose] [--list]\n');
			process.exit(0);
			break;
		default:
			process.stderr.write('[tracked-inputs] unknown argument: ' + argv[i] + '\n');
			process.exit(2);
	}
}

/* path -> Set(source labels).  One input can be read by several rules. */
const inputs = new Map();
const notes = [];

function norm(p) {
	const out = [];
	for (const seg of p.replace(/\\/g, '/').split('/')) {
		if (!seg || seg === '.') continue;
		out.push(seg);
	}
	return out.join('/');
}

function addInput(rel, label) {
	if (!rel) return;
	const p = norm(rel);
	if (!p) return;
	if (!inputs.has(p)) inputs.set(p, new Set());
	inputs.get(p).add(label);
}

/* ---------------------------------------------------------------- git */
function git(args, opts = {}) {
	const r = spawnSync('git', ['-C', root, ...args], {
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		...opts,
	});
	if (r.error) throw r.error;
	if (r.status !== 0 && !opts.allowAnyStatus) {
		throw new Error('git ' + args.join(' ') + ' failed (exit ' + r.status + '): ' +
			(r.stderr || '').trim());
	}
	return r;
}

/* ------------------------------------------------------------- Makefile */
/* Ask make for the real expanded values: $(wildcard ...), $(filter-out ...)
 * and friends are resolved exactly as the build resolves them, so this cannot
 * drift from the Makefile the way a hand-maintained copy would.  The values
 * are printed from a recipe (not $(info)) so they are expanded after the
 * whole Makefile has been read. */
const MAKE_VARS = [
	['WASM_SRCS', 'Makefile WASM_SRCS'],
	['WASM_MEM_LL', 'Makefile WASM_MEM_LL'],
	['WASM_HDRS', 'Makefile WASM_HDRS'],
	['WASM_LOAD_SRCS', 'Makefile WASM_LOAD_SRCS'],
	['PROVENANCE_CHECK', 'Makefile PROVENANCE_CHECK'],
	['NODE_SUITES', 'Makefile NODE_SUITES'],
];

function dumpMakeVariables() {
	const recipe = MAKE_VARS
		.map(([name]) => "'__dsh_input_" + name + "=$(" + name + ")'")
		.join(' ');
	const evalStr = '__dsh_inputs_dump: ; @printf \'%s\\n\' ' + recipe;
	const env = { ...process.env };
	delete env.MAKEFLAGS;
	delete env.MFLAGS;
	delete env.MAKEOVERRIDES;
	env.MAKELEVEL = '0';
	const r = spawnSync('make', [
		'-s', '--no-print-directory', '-f', 'Makefile',
		'--eval', evalStr, '__dsh_inputs_dump',
	], { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	if (r.error) throw new Error('cannot run make: ' + r.error.message);
	if (r.status !== 0) {
		throw new Error('make could not report the build variables (exit ' + r.status + '): ' +
			(r.stderr || '').trim());
	}
	const out = new Map();
	for (const line of (r.stdout || '').split('\n')) {
		const m = /^__dsh_input_([A-Za-z0-9_]+)=(.*)$/.exec(line);
		if (!m) continue;
		out.set(m[1], m[2].trim().split(/\s+/).filter(Boolean));
	}
	return out;
}

function makeLiteralPrereqs() {
	const text = readFileSync(path.join(root, 'Makefile'), 'utf8')
		.replace(/\\\r?\n/g, ' ');
	const found = [];
	for (const line of text.split('\n')) {
		if (!line.trim() || line.startsWith('\t') || line.startsWith('#')) continue;
		const m = /^([^\s:#]+)\s*:(?!=)\s*(.*)$/.exec(line);
		if (!m) continue;
		/* Only wasm/c6os rules: the native kernel has its own trees and is not
		 * what this gate was asked to audit. */
		if (!/(WASM|wasm|c6os)/.test(m[1])) continue;
		for (const tok of m[2].split(/\s+/)) {
			if (!tok || tok.includes('$') || tok.includes('%') || tok.includes('=')) continue;
			if (/\.[A-Za-z0-9]+$/.test(tok)) found.push(tok);
		}
	}
	return found;
}

function walkFiles(absDir, ext, label, base) {
	if (!existsSync(absDir)) return;
	for (const ent of readdirSync(absDir, { withFileTypes: true })) {
		const abs = path.join(absDir, ent.name);
		const rel = base ? base + '/' + ent.name : ent.name;
		if (ent.isDirectory()) walkFiles(abs, ext, label, rel);
		else if (ent.isFile() && (!ext || ext.test(ent.name))) addInput(rel, label);
	}
}

/* ------------------------------------------------- guest build script(s) */
function collectGuestInputs() {
	const script = 'tools/x64lang/build-guest-fast.sh';
	if (existsSync(path.join(root, script))) {
		addInput(script, 'guest build script ' + script + ' (executed)');
	}
	/* The M1/SMP harness drives that script with a patched runtime; both the
	 * harness and the patch it applies must travel with the tree. */
	const smp = 'tools/x64lang/tests/smp/run.sh';
	if (existsSync(path.join(root, smp))) {
		addInput(smp, 'guest SMP build harness ' + smp);
	}
	notes.push('guest runtime sources x64_runtime.c / x64_mmu.c are compiled ' +
		'from --runtime-dir (an external x64lang checkout, not this repository)');
}

/* --------------------------------------------------------- page assets */
/* Both dist builders are read: pages.yml runs build-x64-alpine.mjs and
 * `make wasm-pages` runs build-pages.mjs, and either one can silently ship a
 * page whose module graph references a file that was never committed. */
const PAGE_SCRIPTS = [
	['tools/wasm-browser/build-x64-alpine.mjs', [
		['FILES', 'web/x64-alpine'],
		['FULL_FILES', 'web/alpine'],
		['FULL_SHARED_FILES', 'web/x64-alpine'],
		['FULL_LICENSE_FILES', 'web/alpine/licenses'],
	]],
	['tools/wasm-browser/build-pages.mjs', [
		['FILES', 'web'],
		['ALPINE_FILES', 'web/alpine'],
		['LICENSE_FILES', 'web/alpine/licenses'],
	]],
];

function parseArray(text, name) {
	const re = new RegExp('const\\s+' + name + '\\s*=\\s*\\[([\\s\\S]*?)\\n\\];');
	const m = re.exec(text);
	if (!m) return null;
	const out = [];
	for (const rawLine of m[1].split('\n')) {
		const line = rawLine.replace(/\/\*[\s\S]*?\*\//g, '').trim();
		if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;
		const pair = /^\[\s*'([^']+)'\s*,\s*'[^']*'\s*\]\s*,?$/.exec(line);
		if (pair) { out.push(pair[1]); continue; }
		const single = /^'([^']+)'\s*,?\s*$/.exec(line);
		if (single) out.push(single[1]);
	}
	return out;
}

function collectPageInputs() {
	for (const [script, arrays] of PAGE_SCRIPTS) {
		const abs = path.join(root, script);
		if (!existsSync(abs)) {
			notes.push('page builder not present, skipped: ' + script);
			continue;
		}
		const text = readFileSync(abs, 'utf8');
		for (const [name, base] of arrays) {
			const entries = parseArray(text, name);
			if (!entries) {
				notes.push(script + ': no `const ' + name + ' = [...]` asset list found');
				continue;
			}
			for (const entry of entries) addInput(base + '/' + entry, 'page assets ' + script + ' ' + name);
		}
	}
	/* These directories are copied wholesale by both builders, so their whole
	 * contents are build inputs even when no explicit list mentions a file. */
	for (const dir of ['web/x64-alpine/image', 'web/alpine/image', 'web/alpine/licenses']) {
		walkFiles(path.join(root, dir), null, 'page assets copied directory ' + dir, dir);
	}
}

/* ----------------------------------------------------- patch series */
function collectPatchInputs() {
	const patchesDir = path.join(root, 'tools/x64lang/patches');
	if (existsSync(patchesDir)) {
		for (const ent of readdirSync(patchesDir, { withFileTypes: true })) {
			if (ent.isFile() && ent.name.endsWith('.patch')) {
				addInput('tools/x64lang/patches/' + ent.name, 'x64lang patch series tools/x64lang/patches/');
			}
		}
	}
	/* Loose top-level patches (linux-abi-variant, soft-mmu-perf, x4d-*) are
	 * applied by hand per tools/x64lang/README.md. */
	const loose = path.join(root, 'tools/x64lang');
	if (existsSync(loose)) {
		for (const ent of readdirSync(loose, { withFileTypes: true })) {
			if (ent.isFile() && ent.name.endsWith('.patch')) {
				addInput('tools/x64lang/' + ent.name, 'x64lang patch series tools/x64lang/');
			}
		}
	}
}

/* ---------------------------------------------------------- classify */
function ignoredPaths(paths) {
	if (!paths.length) return new Map();
	const r = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '--stdin'], {
		input: paths.join('\n') + '\n',
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
	});
	if (r.error) throw r.error;
	/* exit 0 = at least one path matched an ignore rule, 1 = none. */
	if (r.status !== 0 && r.status !== 1) {
		throw new Error('git check-ignore failed (exit ' + r.status + '): ' +
			(r.stderr || '').trim());
	}
	const map = new Map();
	for (const line of (r.stdout || '').split('\n')) if (line) map.set(norm(line), null);
	return map;
}

function ignoreRuleFor(p) {
	const r = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-v', '--', p], {
		encoding: 'utf8',
	});
	if (r.error) throw r.error;
	for (const line of (r.stdout || '').split('\n')) {
		if (!line) continue;
		const tab = line.indexOf('\t');
		/* A negative pattern would make check-ignore's non-quiet exit 1; we
		 * only get here for paths that the batch pass reported as ignored, so
		 * the last matching positive rule is what dropped the file. */
		if (tab < 0 || !line.slice(0, tab).startsWith('!')) return line.slice(0, tab);
	}
	return '(ignore rule not reported)';
}

function main() {
	let makeVars;
	try {
		makeVars = dumpMakeVariables();
	} catch (err) {
		process.stderr.write('[tracked-inputs] cannot extract Makefile inputs: ' +
			((err && err.message) || err) + '\n');
		process.exit(2);
	}
	for (const [name, label] of MAKE_VARS) {
		const values = makeVars.get(name);
		if (!values) {
			notes.push('Makefile variable ' + name + ' was empty or not reported');
			continue;
		}
		for (const v of values) addInput(v, label);
	}
	for (const v of makeLiteralPrereqs()) addInput(v, 'Makefile wasm rule prerequisite');
	/* WASM_C6FLAGS uses -Iinclude and -Iport/wasm; WASM_HDRS only wildcards one
	 * level, so nested headers the compiler actually reads are audited here. */
	for (const dir of ['include', 'port/wasm', 'abi/wasm-linux']) {
		walkFiles(path.join(root, dir), /\.h$/, "Makefile WASM_C6FLAGS -I dir " + dir, dir);
	}
	collectGuestInputs();
	collectPageInputs();
	collectPatchInputs();

	const paths = [...inputs.keys()];
	if (!paths.length) {
		process.stderr.write('[tracked-inputs] extracted zero build inputs — refusing to pass\n');
		process.exit(2);
	}

	const tracked = new Set(git(['ls-files', '-z']).stdout.split('\0').filter(Boolean));
	const ignored = ignoredPaths(paths);

	const errors = [];
	const pending = [];
	let okCount = 0;
	for (const p of paths) {
		const labels = [...(inputs.get(p) || [])].join(', ');
		if (ignored.has(p)) {
			const rule = ignoreRuleFor(p);
			errors.push('ignored build input: ' + p + ' — rule ' + rule +
				' (tracked=' + (tracked.has(p) ? 'yes' : 'no') +
				'; a fresh `git add -A` silently drops it) [' + labels + ']');
			continue;
		}
		if (!existsSync(path.join(root, p))) {
			errors.push('missing build input: ' + p + ' [' + labels + ']');
			continue;
		}
		if (!tracked.has(p)) {
			pending.push(p + ' [' + labels + ']');
			continue;
		}
		okCount += 1;
		if (verbose) process.stdout.write('[tracked-inputs] ok ' + p + ' [' + labels + ']\n');
	}

	if (listOnly) {
		for (const p of paths) {
			const state = ignored.has(p) ? 'ignored' : tracked.has(p) ? 'tracked' : 'pending-add';
			process.stdout.write(p + '\t' + state + '\t' + [...(inputs.get(p) || [])].join(',') + '\n');
		}
		process.exit(errors.length || (strict && pending.length) ? 1 : 0);
	}

	process.stdout.write('[tracked-inputs] root: ' + root + '\n');
	process.stdout.write('[tracked-inputs] inputs: ' + paths.length +
		' (Makefile WASM_* lists and wasm rule prerequisites, c6 -I headers, ' +
		'guest build script(s), page asset lists, x64lang patch series)\n');
	for (const n of notes) process.stdout.write('[tracked-inputs] note: ' + n + '\n');
	for (const p of pending) {
		process.stdout.write('[tracked-inputs] pending-add: ' + p +
			' — untracked, but no ignore rule matches; the integrating `git add -A` will include it\n');
	}
	for (const e of errors) process.stdout.write('[tracked-inputs] FAIL: ' + e + '\n');

	if (errors.length || (strict && pending.length)) {
		process.stdout.write('[tracked-inputs] FAIL: ' + errors.length + ' ignored/missing input(s)' +
			(strict && pending.length ? ', ' + pending.length + ' pending-add under --strict' : '') + '\n');
		process.exit(1);
	}
	process.stdout.write('[tracked-inputs] PASS: ' + okCount + ' tracked build inputs, ' +
		pending.length + ' pending-add, 0 ignored, 0 missing\n');
	process.exit(0);
}

main();