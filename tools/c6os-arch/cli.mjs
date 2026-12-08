#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
/*
 * cli.mjs — the four c6os ends, as commands.
 *
 *   node tools/c6os-arch/cli.mjs list [--json]
 *   node tools/c6os-arch/cli.mjs describe <id...> | --all [--json]
 *   node tools/c6os-arch/cli.mjs plan <id...> | --all [--json]
 *   node tools/c6os-arch/cli.mjs run <id...> | --all [--quiet] [--require-linux-abi]
 *                                               [--json] [-- <end options>]
 *
 * WHY THIS FILE EXISTS
 *   docs/c6os-arch.md §3.5 makes one command the way to ask "what are the four
 *   ends, what does each plan to do, and did each one really boot the same
 *   `kernel/*.c6` tree".  The answer must be pipe-able (`--json` writes exactly
 *   one JSON object and nothing else on stdout) and must never pretend an end
 *   that did not run had run: a module that cannot be loaded, `ran:false` and
 *   `ok:false` all exit 1, and the reuse table is printed either way so a red
 *   end still tells you what it would have compiled.
 *
 *   The four end modules are reached lazily through `loadArch()` — this file
 *   imports none of them at top level, so `list` keeps working on a tree where
 *   three of the four modules do not exist yet (the parallel-worker case).
 *
 * EXIT CODES
 *   0  everything asked for holds
 *   1  an end did not conform, had plan blockers, did not run, ran and failed,
 *      or (with --require-linux-abi) reports linuxAbi.supported=false
 *   2  usage error: unknown command, unknown id, unknown option
 */

import {
	ARCH_CONTRACT_VERSION,
	ARCH_IDS,
	ARCH_KINDS,
	CAPABILITY_NAMES,
	RUNTIMES,
	ArchError,
	conform,
} from '../../web/x64-alpine/web/c6os-arch-contract.mjs';
import { loadArch, repoRoot, reuseReport } from './index.mjs';

const COMMANDS = Object.freeze(['list', 'describe', 'plan', 'run']);
const KNOWN_FLAGS = Object.freeze([
	'--all',
	'--json',
	'--quiet',
	'--require-linux-abi',
	'--help',
	'-h',
]);

const USAGE = [
	'usage: node tools/c6os-arch/cli.mjs list [--json]',
	'       node tools/c6os-arch/cli.mjs describe <id...> | --all [--json]',
	'       node tools/c6os-arch/cli.mjs plan <id...> | --all [--json]',
	'       node tools/c6os-arch/cli.mjs run <id...> | --all [--quiet] [--require-linux-abi] ' +
		'[--json] [-- <end options>]',
	`       ids: ${ARCH_IDS.join(' ')}`,
].join('\n');

const LABEL_WIDTH = 13;
const LINE_WIDTH = 100;

/* ---------- output helpers ---------- */

function emit(text) {
	process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function emitJson(value) {
	const replacer = (_key, item) => (typeof item === 'bigint' ? item.toString() : item);
	emit(JSON.stringify(value, replacer, 2));
}

/* In `--json` mode the promise is "exactly one JSON object on stdout", so any
 * progress line an end module prints while it runs is forwarded to stderr for
 * the duration of the module calls.  Evidence is untouched: `quiet` semantics
 * belong to the ends, this only keeps the pipe parseable. */
async function withDivertedStdout(enabled, fn) {
	if (!enabled) return fn();
	const original = process.stdout.write;
	process.stdout.write = function diverted(chunk, encoding, callback) {
		return process.stderr.write(chunk, encoding, callback);
	};
	try {
		return await fn();
	} finally {
		process.stdout.write = original;
	}
}

function wrap(prefix, text, width = LINE_WIDTH) {
	const indent = ' '.repeat(prefix.length);
	const words = String(text).split(/\s+/).filter(Boolean);
	const lines = [];
	let line = prefix;
	let started = false;
	for (const word of words) {
		if (started && line.length + 1 + word.length > width) {
			lines.push(line);
			line = indent + word;
		} else {
			line += `${started ? ' ' : ''}${word}`;
		}
		started = true;
	}
	if (started) lines.push(line);
	return lines;
}

function field(label, text) {
	return wrap(`  ${String(label).padEnd(LABEL_WIDTH)} `, text);
}

function joinOrDash(values) {
	return Array.isArray(values) && values.length > 0 ? values.join(', ') : '-';
}

/* A descriptor's linuxAbi.guest is a string ('alpine-busybox') or null; an
 * evidence object carries a guest record ({ kind, artifact, sha256 }) instead.
 * Both must render on one line, and neither may become "[object Object]". */
function formatGuest(guest) {
	if (guest === null || guest === undefined) return '-';
	if (typeof guest !== 'object') return String(guest);
	const kindText = typeof guest.kind === 'string' ? guest.kind : '';
	const artifactText = typeof guest.artifact === 'string' ? guest.artifact : '';
	const kind = kindText === '' ? null : kindText;
	const artifact = artifactText === '' ? null : artifactText;
	if (kind !== null && artifact !== null) return `${kind} ${artifact}`;
	return kind !== null ? kind : artifact !== null ? artifact : '-';
}

function describeAbi(abi) {
	const entry = abi.entry === null || abi.entry === undefined ? '-' : String(abi.entry);
	const reason = abi.supported === false ? ` reason=${abi.reason}` : '';
	const guest = formatGuest(abi.guest);
	return `supported=${abi.supported === true} entry=${entry} guest=${guest}${reason}`;
}

/* ---------- argument handling ---------- */

function usageError(message) {
	process.stderr.write(`c6os-arch: ${message}\n${USAGE}\n`);
	return 2;
}

function parseEndOptions(args) {
	const options = {};
	for (const arg of args) {
		if (typeof arg !== 'string' || !arg.startsWith('--')) continue;
		const eq = arg.indexOf('=');
		if (eq === -1) options[arg.slice(2)] = 'true';
		else options[arg.slice(2, eq)] = arg.slice(eq + 1);
	}
	return options;
}

function pickIds(args) {
	const ids = [];
	let all = false;
	for (const arg of args) {
		if (arg.startsWith('-')) {
			if (arg === '--all') all = true;
			continue;
		}
		if (!ARCH_IDS.includes(arg)) return { error: `unknown arch id ${JSON.stringify(arg)}` };
		ids.push(arg);
	}
	if (all) return { ids: ARCH_IDS.slice() };
	if (ids.length === 0) return { error: 'no arch id given (or --all)' };
	return { ids: [...new Set(ids)] };
}

/* ---------- one end ---------- */

async function inspect(id, options) {
	try {
		const module = await loadArch(id);
		const result = conform(module);
		let descriptor = null;
		if (typeof module.describe === 'function') {
			try {
				descriptor = module.describe(options);
			} catch {
				descriptor = null;
			}
		}
		return { id, ok: result.ok, problems: result.problems, descriptor };
	} catch (err) {
		const code = err && err.code ? err.code : 'EARCH';
		const message = err && err.message ? err.message : String(err);
		return { id, ok: false, problems: [{ code, message }], descriptor: null };
	}
}

/* ---------- formatting ---------- */

function formatDescribe(row) {
	const lines = [`=== ${row.id} ===`];
	lines.push(...field('conform', row.ok ? 'ok' : 'FAILED'));
	for (const problem of row.problems) {
		lines.push(...field('problem', `${problem.code}: ${problem.message}`));
	}
	const d = row.descriptor;
	if (d === null || typeof d !== 'object') {
		lines.push(...field('descriptor', '<none>'));
		return lines.join('\n');
	}
	lines.push(...field('runtime', String(d.runtime)));
	lines.push(...field('entry', String(d.entry)));
	const abi = d.linuxAbi !== null && typeof d.linuxAbi === 'object' ? d.linuxAbi : {};
	lines.push(...field('linuxAbi', describeAbi(abi)));
	const caps = d.capabilities !== null && typeof d.capabilities === 'object' ? d.capabilities : {};
	lines.push(...field(
		'capabilities',
		CAPABILITY_NAMES.map((name) => `${name}=${caps[name] === true}`).join(' '),
	));
	const requires = d.requires !== null && typeof d.requires === 'object' ? d.requires : {};
	lines.push(...field('tools', joinOrDash(requires.tools)));
	lines.push(...field('artifacts', joinOrDash(requires.artifacts)));
	const portLayer = Array.isArray(d.portLayer) ? d.portLayer : [];
	const kernelSources = Array.isArray(d.kernelSources) ? d.kernelSources : [];
	lines.push(...field('portLayer', `${portLayer.length} file(s): ${joinOrDash(portLayer)}`));
	lines.push(...field(
		'kernelSources',
		`${kernelSources.length} file(s): ${joinOrDash(kernelSources)}`,
	));
	return lines.join('\n');
}

function formatPlan(row) {
	const lines = [`=== ${row.id} ===`];
	lines.push(...field('steps', String(row.steps.length)));
	row.steps.forEach((step, index) => {
		const value = step !== null && typeof step === 'object' ? step : {};
		const name = value.name === undefined ? `step-${index + 1}` : String(value.name);
		const cmd = value.cmd === undefined ? '?' : String(value.cmd);
		const args = Array.isArray(value.args) ? value.args.map(String) : [];
		const writes = Array.isArray(value.writes) ? value.writes.map(String) : [];
		const invocation = `${name}: ${cmd}${args.length > 0 ? ` ${args.join(' ')}` : ''}`;
		lines.push(...wrap(`    [${index + 1}] `, invocation));
		const cwd = value.cwd === undefined ? '.' : String(value.cwd);
		const writesText = writes.length > 0 ? ` writes=${writes.join(' ')}` : '';
		lines.push(...wrap('        ', `cwd=${cwd}${writesText}`));
	});
	lines.push(...field('artifacts', String(row.artifacts.length)));
	for (const artifact of row.artifacts) {
		if (artifact === null || typeof artifact !== 'object') continue;
		const minBytes = artifact.minBytes === undefined ? '?' : String(artifact.minBytes);
		lines.push(...wrap(
			'        ',
			`${artifact.path} minBytes=${minBytes} optional=${artifact.optional === true}`,
		));
	}
	lines.push(...field('blockers', String(row.blockers.length)));
	for (const blocker of row.blockers) {
		const value = blocker !== null && typeof blocker === 'object' ? blocker : {};
		const code = value.code === undefined ? 'EBLOCKED' : String(value.code);
		lines.push(...wrap('        ', `${code}: ${value.reason === undefined ? '' : value.reason}`));
	}
	return lines.join('\n');
}

function formatEvidence(evidence) {
	const lines = [`=== ${evidence.arch} ===`];
	lines.push(...field('ran', String(evidence.ran === true)));
	lines.push(...field('ok', String(evidence.ok === true)));
	const hasKernel = evidence.kernel !== null && typeof evidence.kernel === 'object';
	const kernel = hasKernel ? evidence.kernel : {};
	if (typeof kernel.artifact === 'string' && kernel.artifact !== '') {
		const sha = typeof kernel.sha256 === 'string' ? kernel.sha256.slice(0, 16) : '<none>';
		const bytes = Number.isFinite(kernel.bytes) ? ` bytes=${kernel.bytes}` : '';
		const source = kernel.source === undefined ? '?' : String(kernel.source);
		lines.push(...field('kernel', `${source} ${kernel.artifact} sha256=${sha}${bytes}`));
	} else {
		lines.push(...field('kernel', '<none>'));
	}
	const abi = evidence.linuxAbi !== null && typeof evidence.linuxAbi === 'object'
		? evidence.linuxAbi
		: {};
	lines.push(...field('linuxAbi', describeAbi(abi)));
	const markers = evidence.boot !== null && typeof evidence.boot === 'object' &&
		Array.isArray(evidence.boot.markers) ? evidence.boot.markers : [];
	lines.push(...field('markers', markers.length > 0 ? markers.join(' | ') : '<none>'));
	const rawReason = evidence.reason;
	const reason = rawReason === undefined || rawReason === '' ? '-' : String(rawReason);
	lines.push(...field('reason', reason));
	return lines.join('\n');
}

function formatReuse(report) {
	const ids = Object.keys(report.perEnd);
	const width = Math.max(18, ...ids.map((id) => id.length));
	const lines = [
		`kernel reuse: ${ids.length} end(s) with kernelSources, union ${report.union.length}, ` +
			`shared by all ${report.sharedByAll.length} (${report.coveragePct}%), ` +
			`shared by wasm ${report.sharedByWasm.length}`,
	];
	if (ids.length === 0) return lines.join('\n');
	lines.push(`  ${'arch'.padEnd(width)}  sources  union-gap`);
	for (const id of ids) {
		const row = report.perEnd[id];
		const gap = report.union.length - row.count;
		lines.push(
			`  ${id.padEnd(width)}  ${String(row.count).padStart(7)}  ${String(gap).padStart(9)}`,
		);
		if (row.missingFromUnion.length > 0) {
			lines.push(...wrap(
				'  ! ',
				`${id}: ${row.missingFromUnion.length} source(s) not in union: ` +
					row.missingFromUnion.join(', '),
			));
		}
	}
	return lines.join('\n');
}

/* ---------- commands ---------- */

function cmdList(options) {
	const rows = ARCH_IDS.map((id) => ({ id, kind: ARCH_KINDS[id], runtime: RUNTIMES[id] }));
	if (options.json) {
		emitJson({ contract: ARCH_CONTRACT_VERSION, archs: rows });
		return 0;
	}
	const width = Math.max(...rows.map((row) => row.id.length));
	const table = rows.map(
		(row) => `${row.id.padEnd(width)}  ${row.kind.padEnd(9)}  ${row.runtime}`,
	);
	emit(table.join('\n'));
	return 0;
}

async function cmdDescribe(ids, options) {
	const describeOptions = { root: repoRoot(), quiet: options.quiet };
	const rows = await withDivertedStdout(options.json, async () => {
		const collected = [];
		for (const id of ids) collected.push(await inspect(id, describeOptions));
		return collected;
	});
	let failures = 0;
	for (const row of rows) {
		if (!row.ok) failures += 1;
	}
	if (options.json) {
		emitJson({
			contract: ARCH_CONTRACT_VERSION,
			archs: rows.map((row) => ({
				id: row.id,
				ok: row.ok,
				problems: row.problems,
				descriptor: row.descriptor,
			})),
		});
	} else {
		emit(rows.map(formatDescribe).join('\n\n'));
	}
	return failures > 0 ? 1 : 0;
}

async function cmdPlan(ids, options, endOptions) {
	const planOptions = { root: repoRoot(), quiet: options.quiet, ...endOptions };
	const rows = await withDivertedStdout(options.json, async () => {
		const collected = [];
		for (const id of ids) {
			const row = { id, steps: [], artifacts: [], blockers: [] };
			try {
				const module = await loadArch(id);
				if (typeof module.plan !== 'function') {
					throw new ArchError('ERUN', `${id}: plan() is not a function`);
				}
				const planned = module.plan(planOptions) || {};
				if (Array.isArray(planned.steps)) row.steps = planned.steps;
				if (Array.isArray(planned.artifacts)) row.artifacts = planned.artifacts;
				if (Array.isArray(planned.blockers)) row.blockers = planned.blockers;
			} catch (err) {
				const code = err && err.code ? err.code : 'EARCH';
				const reason = err && err.message ? err.message : String(err);
				row.blockers = [{ code, reason }];
			}
			collected.push(row);
		}
		return collected;
	});
	const blockers = rows.reduce((total, row) => total + row.blockers.length, 0);
	if (options.json) {
		emitJson({ contract: ARCH_CONTRACT_VERSION, archs: rows });
	} else {
		emit(rows.map(formatPlan).join('\n\n'));
	}
	return blockers > 0 ? 1 : 0;
}

async function cmdRun(ids, options, endOptions) {
	const runOptions = { ...endOptions };
	if (options.quiet) runOptions.quiet = true;
	const collected = await withDivertedStdout(options.json, async () => {
		const ends = [];
		const descriptors = [];
		for (const id of ids) {
			let evidence = null;
			try {
				const module = await loadArch(id);
				if (typeof module.describe === 'function') {
					try {
						descriptors.push(module.describe({ root: repoRoot(), quiet: options.quiet }));
					} catch {
						/* a descriptor that throws is reported by `describe`, not here */
					}
				}
				if (typeof module.run !== 'function') {
					throw new ArchError('ERUN', `${id}: run() is not a function`);
				}
				evidence = await module.run(runOptions);
			} catch (err) {
				const code = err && err.code ? err.code : 'EARCH';
				const message = err && err.message ? err.message : String(err);
				evidence = {
					arch: id,
					contract: ARCH_CONTRACT_VERSION,
					ran: false,
					ok: false,
					reason: `${code}: ${message}`,
				};
			}
			if (evidence === null || typeof evidence !== 'object') {
				evidence = {
					arch: id,
					contract: ARCH_CONTRACT_VERSION,
					ran: false,
					ok: false,
					reason: 'ERUN: run() did not resolve to an evidence object',
				};
			}
			ends.push({ arch: id, ...evidence });
		}
		return { ends, descriptors };
	});

	const { ends, descriptors } = collected;
	let failed = 0;
	let abiFailed = 0;
	for (const evidence of ends) {
		if (evidence.ran !== true || evidence.ok !== true) failed += 1;
		if (evidence.linuxAbi !== null && typeof evidence.linuxAbi === 'object' &&
			evidence.linuxAbi.supported === false) {
			abiFailed += 1;
		}
	}

	const reuse = reuseReport(descriptors);
	if (options.json) {
		emitJson({ contract: ARCH_CONTRACT_VERSION, ends, reuse });
	} else {
		const blocks = ends.map(formatEvidence);
		blocks.push(formatReuse(reuse));
		if (options.requireLinuxAbi) {
			blocks.push(
				abiFailed > 0
					? `linux ABI gate: ${abiFailed} end(s) without linux ABI (exit 1)`
					: 'linux ABI gate: every end reports linuxAbi.supported=true',
			);
		}
		emit(blocks.join('\n\n'));
	}
	return failed > 0 || (options.requireLinuxAbi && abiFailed > 0) ? 1 : 0;
}

/* ---------- entry ---------- */

async function main(argv) {
	const [command, ...rest] = argv;
	if (command === undefined) return usageError('missing command');
	if (command === 'help' || command === '--help' || command === '-h') {
		emit(USAGE);
		return 0;
	}
	if (!COMMANDS.includes(command)) return usageError(`unknown command ${JSON.stringify(command)}`);

	const sep = rest.indexOf('--');
	const own = sep === -1 ? rest : rest.slice(0, sep);
	const endOptions = sep === -1 ? {} : parseEndOptions(rest.slice(sep + 1));
	for (const arg of own) {
		if (arg.startsWith('-') && !KNOWN_FLAGS.includes(arg)) return usageError(`unknown option ${arg}`);
	}
	const options = {
		json: own.includes('--json'),
		quiet: own.includes('--quiet'),
		requireLinuxAbi: own.includes('--require-linux-abi'),
	};

	if (command === 'list') {
		if (own.some((arg) => !arg.startsWith('-'))) return usageError('list takes no arch ids');
		return cmdList(options);
	}

	const picked = pickIds(own);
	if (picked.error !== undefined) return usageError(picked.error);
	if (command === 'describe') return cmdDescribe(picked.ids, options);
	if (command === 'plan') return cmdPlan(picked.ids, options, endOptions);
	return cmdRun(picked.ids, options, endOptions);
}

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(err) => {
		process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
		process.exitCode = 1;
	},
);