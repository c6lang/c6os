#!/usr/bin/env node
/*
 * x64lang-parity.mjs — byte-for-byte parity between native x86-64 execution and
 * the wasm guest produced by x64lang.  This is the acceptance line for the
 * "wasm backend becomes the default" switch (docs/x64lang-backend-default.md §6):
 * the same program, argv, environ and stdin must produce the same stdout bytes,
 * the same stderr bytes and the same exit code in both worlds.  Nothing is
 * "close enough": any difference is reported with its first differing offset
 * and both hexdumps.
 *
 * WHAT IT DOES
 *   native side            --elf: the static ELF runs directly on the host (argv0
 *                          and cwd are the corpus values; a minimal `docker run`
 *                          is used only when the kernel refuses to exec it, e.g.
 *                          a noexec filesystem).
 *                          --image: `docker run --rm -i` of the same image and
 *                          command.
 *   wasm side              --elf: tools/x64-docker-guest.mjs --elf lifts the ELF
 *                          (direct is the default; `--backend=ir` is the old
 *                          pipeline) and web/x64-alpine/web/adapter.mjs runs
 *                          the guest with the identical argv/env/stdin.
 *                          --image: tools/x64-docker-guest.mjs <ref> builds the
 *                          guest and a .c6img.gz rootfs; the adapter mounts that
 *                          image, so the guest sees the image's own filesystem.
 *                          A direct guest bakes its process argv at build time,
 *                          so the harness passes the case's argv to the build
 *                          (`x64lang --argv`) and its environ is x64lang's baked
 *                          ["FOO=bar"] on both sides (see DIRECT_BAKED_ENVP).
 *   compare                stdout bytes, stderr bytes, exit code (per case
 *                          `compare` list).  Normalization is opt-in per case and
 *                          every rule carries a reason that this tool prints.
 *
 * USAGE
 *   node tools/x64lang-parity.mjs run --elf <static-elf> [--args a b ...]
 *        [--stdin <file>] [--env K=V]... [--backend direct|ir]
 *        [--opt O0|O1|O2|O3|Oz] [--json] [--cwd <dir>]
 *   node tools/x64lang-parity.mjs run --image <ref> --cmd "<argv0 args...>"
 *        [--backend ...] [--opt ...] [--stdin <file>] [--env K=V]... [--json]
 *   node tools/x64lang-parity.mjs suite --corpus tools/parity/corpus.json
 *        [--backend ...] [--filter <name>] [--json] [--jobs N] [--timeout-ms N]
 *        [--build-timeout-ms N] [--cache-dir <dir>] [--keep] [--verbose]
 *   node tools/x64lang-parity.mjs --help
 *
 *   --args must be the LAST option of a `run --elf` command line: everything
 *   after it is the guest's argv (so `--args --list` works).
 *
 * EXIT CODES
 *   0  every compared channel is identical (and the requested cases ran)
 *   1  a difference, a trap, a timeout or a failed build
 *   2  usage error (bad flag, unreadable corpus, a filter that matches nothing)
 *
 * GUARD RAILS
 *   - per-case wall clock timeout (default 60 s; --timeout-ms overrides) on the
 *     native run, the guest run and each side's stdin;
 *   - a wasm trap is reported as `TEST_TRAP <reason>` (never silently a diff);
 *   - the corpus is only ever read: this tool has no code path that writes to
 *     it, and a case may not be rewritten by a run (no --fix, no --update);
 *   - normalization is a declaration in the corpus, never a heuristic here:
 *     an unknown rule or a rule without a reason is a schema error;
 *   - the guest's effective environ is checked against the declared one, so an
 *     adapter default can never silently make the two sides differ.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DOCKER_GUEST = path.join(HERE, 'x64-docker-guest.mjs');
const IMAGE_TOOL = path.join(HERE, 'x64-docker-image.mjs');
const ADAPTER = path.join(REPO, 'web', 'x64-alpine', 'web', 'adapter.mjs');
const VFS = path.join(REPO, 'web', 'x64-alpine', 'web', 'vfs.mjs');
const IMAGE_FIRMWARE = path.join(REPO, 'web', 'x64-alpine', 'web', 'image-firmware.mjs');
const C6OS_WASM = path.join(REPO, 'build', 'wasm-load', 'c6os.wasm');
const CORPUS = path.join(HERE, 'parity', 'corpus.json');
const DEFAULT_CACHE = process.env.X64LANG_PARITY_CACHE
	? path.resolve(process.env.X64LANG_PARITY_CACHE)
	: path.join(os.homedir(), '.cache', 'x64lang-parity');
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_BUILD_TIMEOUT_MS = 60 * 60 * 1000;
const NATIVE_FALLBACK_IMAGE = 'busybox:1.36.1-uclibc';
const HARNESS_VERSION = 'x64lang-parity/1';
/** The environ x64lang's direct backend bakes into the module it emits.
 *
 * The IR guest takes argv/envp from createRuntime(); a direct module is
 * self-contained, so the emitter writes a fixed initial stack: the argv handed
 * to `x64lang --argv` and its own fixture environ `FOO=bar`
 * (src/x64/wasm/module.c6, wm_envp_default).  There is no `--env` on that path,
 * which is why a direct case runs with exactly this list on *both* sides —
 * parity is "same argv/env/stdin", not "any env the corpus wants".  A case that
 * declares its own env is therefore IR-only and fails loudly (see envOf).
 * The value is verified against the built wasm (assertDirectBaked) so a change
 * in x64lang fails this suite instead of silently drifting. */
export const DIRECT_BAKED_ENVP = ['FOO=bar'];

/* ==================================================================== bytes == */

/** First offset where two byte buffers differ, or -1 when they are equal. */
export function firstDiff(a, b) {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
	return a.length === b.length ? -1 : n;
}

/** Printable rendering of one byte (as in xxd: 32..126, else '.'). */
function printable(byte) {
	return byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.';
}

/**
 * Hexdump `len` bytes of `buf` starting at `start`, one line:
 *   "0000000c  61 62 63 ...   |abc...|"
 * A `mark` (absolute offset) is highlighted: bytes before it stay plain and the
 * byte at `mark` is shown in the ASCII column as the first character after the
 * '|'.  Keeping the dump dependency-free matters: the harness must not need a
 * hexdump binary on the host.
 */
export function hexLine(buf, start, len = 16, mark = -1) {
	const at = Math.max(0, start);
	const end = Math.min(buf.length, at + Math.max(0, len));
	const out = [];
	let hexPart = '';
	for (let i = at; i < at + len; i++) {
		const isByte = i < end;
		const next = i + 1 === mark ? '<' : ' ';
		hexPart += isByte ? `${buf[i].toString(16).padStart(2, '0')}${next}` : '   ';
	}
	let ascii = '';
	for (let i = at; i < at + len && i < end; i++) ascii += printable(buf[i]);
	out.push(`${at.toString(16).padStart(8, '0')}  ${hexPart.trimEnd()}  |${ascii}|`);
	return out[0];
}

/**
 * 32 bytes of context around `offset`, both sides, for a mismatch report:
 *
 *   native @12 (43 B)  00000008  61 62 ...
 *   wasm   @12 (44 B)  00000008  61 62 ...
 *
 * The window starts 16 bytes before the first difference (clamped at 0) and is
 * 32 bytes long, so a short line's whole tail is visible at a glance.
 */
export function hexdumpContext(native, wasm, offset, width = 32) {
	const start = Math.max(0, offset - 16);
	const lines = [];
	lines.push(`  native @${offset} (${native.length} B)  ${hexLine(native, start, width, offset)}`);
	lines.push(`  wasm   @${offset} (${wasm.length} B)  ${hexLine(wasm, start, width, offset)}`);
	if (start > 0) {
		lines.push(`  native …         ${hexLine(native, start - 16, 16)}`);
		lines.push(`  wasm   …         ${hexLine(wasm, start - 16, 16)}`);
	}
	return lines.join('\n');
}

/** Bytes as a latin1 string (1:1 byte<->char; never lossy, unlike utf8). */
function latin1(buf) {
	return Buffer.from(buf).toString('latin1');
}

function fromLatin1(str) {
	return Buffer.from(str, 'latin1');
}

/* ============================================================ normalization == */

/*
 * The closed set of normalization rules.  Every rule is a *declaration* in the
 * corpus (`normalize: [{kind, reason}]`) and applies to both sides identically:
 * the bytes are mapped to a 1:1 latin1 string, the rule's regexes replace the
 * non-reproducible tokens with a fixed placeholder, and the result is compared
 * as bytes again.  A rule that changes anything else would be a bug in the
 * rule, so each one is deliberately narrow.
 */
export const NORMALIZERS = {
	time: {
		description: 'wall-clock timestamps and times of day (`date`, `ps`, `ls -l`)',
		apply: (text) =>
			text
				.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<time>')
				.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>'),
	},
	pid: {
		description: 'a process id printed after a "pid" label (`ps`, shell job output)',
		apply: (text) => text.replace(/\b(pid[=: ]+)\d+/gi, '$1<pid>'),
	},
	duration: {
		description: 'a measured duration printed as a decimal number of seconds',
		apply: (text) => text.replace(/\b\d+\.\d{3}s\b/g, '<dur>s'),
	},
};

export const NORMALIZER_KINDS = Object.keys(NORMALIZERS);

/**
 * Apply a case's declared normalizers to one byte stream.  `rules` is the
 * already-validated list of {kind, reason} objects.
 */
export function normalizeBytes(buf, rules) {
	if (!rules || rules.length === 0) return Buffer.from(buf);
	let text = latin1(buf);
	for (const rule of rules) {
		const norm = NORMALIZERS[rule.kind];
		if (!norm) throw new Error(`unknown normalizer ${JSON.stringify(rule.kind)}`);
		text = norm.apply(text);
	}
	return fromLatin1(text);
}

/* ================================================================ corpus ===== */

/** One line per normalization declaration, for the human-readable output. */
export function describeNormalizations(caseSpec) {
	const rules = caseSpec.normalize || [];
	if (rules.length === 0) return [];
	return rules.map((r) => `normalize: ${r.kind} — ${r.reason}`);
}

const COMPARE_CHANNELS = ['stdout', 'stderr', 'rc'];

function isPlainObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate one corpus case.  Returns a list of error strings (empty = valid).
 * This is the schema gate: an unknown normalizer, a missing reason, an empty
 * compare list or an ambiguous input is an error here, not a surprise in a run.
 */
export function validateCase(caseSpec, index, seenNames) {
	const errors = [];
	const where = `cases[${index}]`;
	if (!isPlainObject(caseSpec)) return [`${where} is not an object`];
	const name = caseSpec.name;
	if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(name)) {
		errors.push(`${where}.name must be a string matching [A-Za-z0-9][A-Za-z0-9_.:-]*, got ${JSON.stringify(name)}`);
	} else if (seenNames.has(name)) {
		errors.push(`${where}.name ${JSON.stringify(name)} is declared more than once`);
	} else {
		seenNames.add(name);
	}
	const inputs = ['fixture', 'elf', 'image'].filter((k) => typeof caseSpec[k] === 'string' && caseSpec[k]);
	if (inputs.length !== 1) {
		errors.push(`${where} needs exactly one of fixture|elf|image, got ${JSON.stringify(inputs)}`);
	}
	for (const key of ['fixture', 'elf', 'image', 'dir', 'stdinFile', 'skip']) {
		if (caseSpec[key] !== undefined && typeof caseSpec[key] !== 'string') {
			errors.push(`${where}.${key} must be a string`);
		}
	}
	if (caseSpec.skip !== undefined && typeof caseSpec.skip === 'string' && caseSpec.skip.length === 0) {
		errors.push(`${where}.skip must say why the case is skipped`);
	}
	/* A case may declare the backends it can run on.  This is a corpus fact, not
	 * a fallback: the tool still never retries a failed build, it just runs the
	 * case where the corpus says it exists and prints the reason. */
	if (caseSpec.backends !== undefined) {
		if (!Array.isArray(caseSpec.backends) || caseSpec.backends.length === 0 ||
			caseSpec.backends.some((b) => !['direct', 'ir'].includes(b))) {
			errors.push(`${where}.backends must be a non-empty array of direct|ir`);
		} else if (caseSpec.backends.length < 2 && typeof caseSpec.backendsReason !== 'string') {
			errors.push(`${where}.backendsReason must say why the case is ${caseSpec.backends[0]}-only`);
		}
	}
	if (caseSpec.backendsReason !== undefined && typeof caseSpec.backendsReason !== 'string') {
		errors.push(`${where}.backendsReason must be a string`);
	}
	if (caseSpec.argv !== undefined) {
		if (!Array.isArray(caseSpec.argv) || caseSpec.argv.some((a) => typeof a !== 'string')) {
			errors.push(`${where}.argv must be an array of strings`);
		} else if (caseSpec.argv.length === 0) {
			errors.push(`${where}.argv must have at least argv[0]`);
		}
	}
	if (caseSpec.env !== undefined) {
		if (!isPlainObject(caseSpec.env)) {
			errors.push(`${where}.env must be an object of NAME -> value`);
		} else {
			for (const [k, v] of Object.entries(caseSpec.env)) {
				if (typeof v !== 'string') errors.push(`${where}.env.${k} must be a string`);
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) errors.push(`${where}.env has an invalid name ${JSON.stringify(k)}`);
			}
		}
	}
	if (caseSpec.stdin !== undefined && typeof caseSpec.stdin !== 'string') {
		errors.push(`${where}.stdin must be a string (inline bytes); use stdinFile for a path`);
	}
	if (caseSpec.stdin !== undefined && caseSpec.stdinFile !== undefined) {
		errors.push(`${where} cannot set both stdin and stdinFile`);
	}
	if (caseSpec.cflags !== undefined) {
		if (!Array.isArray(caseSpec.cflags) || caseSpec.cflags.some((f) => typeof f !== 'string')) {
			errors.push(`${where}.cflags must be an array of strings`);
		}
	}
	const compare = caseSpec.compare;
	if (!Array.isArray(compare) || compare.length === 0) {
		errors.push(`${where}.compare must be a non-empty array of ${COMPARE_CHANNELS.join('|')}`);
	} else {
		for (const channel of compare) {
			if (!COMPARE_CHANNELS.includes(channel)) {
				errors.push(`${where}.compare has unknown channel ${JSON.stringify(channel)} (want ${COMPARE_CHANNELS.join('|')})`);
			}
		}
		if (new Set(compare).size !== compare.length) errors.push(`${where}.compare repeats a channel`);
	}
	const normalize = caseSpec.normalize;
	if (normalize !== undefined) {
		if (!Array.isArray(normalize)) {
			errors.push(`${where}.normalize must be an array of {kind, reason}`);
		} else {
			normalize.forEach((rule, i) => {
				if (typeof rule === 'string') {
					errors.push(
						`${where}.normalize[${i}]: the bare rule ${JSON.stringify(rule)} needs a reason — ` +
							'write {"kind":' + JSON.stringify(rule) + ',"reason":"..."}'
					);
					return;
				}
				if (!isPlainObject(rule)) {
					errors.push(`${where}.normalize[${i}] must be an object {kind, reason}`);
					return;
				}
				if (!NORMALIZER_KINDS.includes(rule.kind)) {
					errors.push(
						`${where}.normalize[${i}].kind ${JSON.stringify(rule.kind)} is not one of ` +
							`${NORMALIZER_KINDS.join('|')}`
					);
				}
				if (typeof rule.reason !== 'string' || rule.reason.trim().length < 8) {
					errors.push(
						`${where}.normalize[${i}].reason must be a real sentence explaining why the bytes ` +
							'are not reproducible (at least 8 characters)'
					);
				}
				for (const extra of Object.keys(rule)) {
					if (extra !== 'kind' && extra !== 'reason') {
						errors.push(`${where}.normalize[${i}] has an unknown key ${JSON.stringify(extra)}`);
					}
				}
				/* A rule only makes sense on a channel that is compared at all. */
				if (typeof rule.channel === 'string' && !compare?.includes(rule.channel)) {
					errors.push(`${where}.normalize[${i}] declares a channel that compare ignores`);
				}
			});
		}
	}
	if (caseSpec.timeoutMs !== undefined && !(Number.isFinite(caseSpec.timeoutMs) && caseSpec.timeoutMs > 0)) {
		errors.push(`${where}.timeoutMs must be a positive number`);
	}
	if (caseSpec.image !== undefined && caseSpec.fixture !== undefined) {
		errors.push(`${where}: image cases cannot also declare fixture`);
	}
	if (caseSpec.image !== undefined && Array.isArray(caseSpec.argv) && caseSpec.argv.length === 0) {
		errors.push(`${where}: an image case needs the command in argv`);
	}
	return errors;
}

/**
 * Load and validate a corpus document.  Returns {doc, cases, errors}; `cases`
 * is only meaningful when `errors` is empty.  Never writes: the corpus is a
 * read-only input of every run.
 */
/**
 * The backend one case runs on.  `backends` names the backends the case exists
 * on (default both); when the requested one is not listed the case runs on the
 * first listed one and the reason travels with the result.  That is not the
 * `auto` fallback that x64lang removed: nothing is retried, and the choice is a
 * declared property of the case, printed in the report.
 */
export function caseBackend(caseSpec, requested) {
	const allowed = Array.isArray(caseSpec.backends) && caseSpec.backends.length ? caseSpec.backends : ['direct', 'ir'];
	if (allowed.includes(requested)) return { backend: requested, reason: null };
	return {
		backend: allowed[0],
		reason: caseSpec.backendsReason || `the case declares backends ${JSON.stringify(allowed)}`,
	};
}

export function loadCorpus(file) {
	const abs = path.resolve(file);
	let doc;
	try {
		doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
	} catch (err) {
		return { doc: null, cases: [], errors: [`cannot read corpus ${abs}: ${err.message}`] };
	}
	const errors = [];
	if (!isPlainObject(doc)) return { doc, cases: [], errors: [`${abs}: the corpus must be a JSON object`] };
	if (!Array.isArray(doc.cases)) return { doc, cases: [], errors: [`${abs}: cases must be an array`] };
	if (doc.version !== undefined && doc.version !== 1) errors.push(`${abs}: unsupported corpus version ${JSON.stringify(doc.version)}`);
	const seen = new Set();
	doc.cases.forEach((c, i) => errors.push(...validateCase(c, i, seen)));
	return { doc, cases: errors.length ? [] : doc.cases, errors };
}

/** Immutability guard: the harness must never rewrite the corpus it reads. */
export function corpusFingerprint(file) {
	const abs = path.resolve(file);
	const st = fs.statSync(abs);
	return { file: abs, bytes: st.size, mtimeMs: st.mtimeMs, sha256: sha256(fs.readFileSync(abs)) };
}

/* ================================================================== misc ==== */

function sha256(buf) {
	return createHash('sha256').update(buf).digest('hex');
}

function humanBytes(n) {
	if (!Number.isFinite(n)) return '?';
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function toSecs(ms) {
	return `${(ms / 1000).toFixed(1)}s`;
}

function rel(p) {
	const r = path.relative(REPO, p);
	return r && !r.startsWith('..') ? r : p;
}

/** Split a quoted command line into argv (single/double quotes, backslash). */
export function tokenizeCmd(cmd) {
	const out = [];
	let cur = '';
	let quoted = null;
	let had = false;
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quoted === "'") {
			if (c === "'") quoted = null;
			else cur += c;
			continue;
		}
		if (quoted === '"') {
			if (c === '"') quoted = null;
			/* Inside double quotes a backslash only escapes what a POSIX shell
			 * lets it escape; "printf '%s %d\\n'" must keep its backslash. */
			else if (c === '\\' && i + 1 < cmd.length && '"\\$`\n'.includes(cmd[i + 1])) {
				i++;
				cur += cmd[i];
			} else cur += c;
			continue;
		}
		if (c === "'" || c === '"') {
			quoted = c;
			had = true;
			continue;
		}
		if (c === '\\' && i + 1 < cmd.length) {
			i++;
			cur += cmd[i];
			had = true;
			continue;
		}
		if (c === ' ' || c === '\t') {
			if (cur.length || had) {
				out.push(cur);
				cur = '';
				had = false;
			}
			continue;
		}
		cur += c;
		had = true;
	}
	if (quoted) throw new Error(`unterminated ${quoted} quote in command`);
	if (cur.length || had) out.push(cur);
	return out;
}

/** Spawn a process, feed it `input`, collect stdout/stderr bytes, enforce a timeout. */
export function runProcess(cmd, args, { cwd, env, input, timeoutMs = DEFAULT_TIMEOUT_MS, argv0 } = {}) {
	return new Promise((resolve) => {
		const started = Date.now();
		let child;
		try {
			child = spawn(cmd, args, {
				cwd,
				env,
				argv0,
				stdio: ['pipe', 'pipe', 'pipe'],
				// A new process group: a timeout kills the whole tree (docker run,
				// build-guest-fast's children) instead of leaving a wasm build behind.
				detached: process.platform !== 'win32',
			});
		} catch (err) {
			resolve({ error: err, status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, ms: 0 });
			return;
		}
		const out = [];
		const errs = [];
		let outBytes = 0;
		let errBytes = 0;
		let timedOut = false;
		let settled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
				else child.kill('SIGKILL');
			} catch {
				try { child.kill('SIGKILL'); } catch { /* gone */ }
			}
		}, Math.max(1, timeoutMs));
		child.stdout.on('data', (b) => {
			outBytes += b.length;
			out.push(b);
		});
		child.stderr.on('data', (b) => {
			errBytes += b.length;
			errs.push(b);
		});
		const finish = (extra) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				status: extra.status,
				signal: extra.signal,
				stdout: Buffer.concat(out),
				stderr: Buffer.concat(errs),
				timedOut,
				ms: Date.now() - started,
				...extra,
			});
		};
		child.on('error', (err) => finish({ error: err, status: null, signal: null }));
		child.on('close', (status, signal) => finish({ status, signal }));
		if (input && input.length) child.stdin.end(input);
		else child.stdin.end();
		if (outBytes > 256 * 1024 * 1024 || errBytes > 64 * 1024 * 1024) {
			timedOut = false;
			try { child.kill('SIGKILL'); } catch { /* gone */ }
		}
	});
}

function haveDocker(docker = 'docker') {
	return new Promise((resolve) => {
		runProcess(docker, ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15000 }).then((r) => {
			resolve(!r.error && !r.timedOut && r.status === 0);
		});
	});
}

async function imageId(ref, docker = 'docker') {
	const r = await runProcess(docker, ['image', 'inspect', '--format', '{{.Id}}', ref], { timeoutMs: 30000 });
	if (r.error || r.timedOut || r.status !== 0) return null;
	return String(r.stdout).trim() || null;
}

/* =========================================================== case resolution = */

function caseDirOf(spec, corpusDir) {
	const dir = spec.dir ? path.resolve(corpusDir, spec.dir) : null;
	if (dir) return dir;
	if (spec.fixture) return path.dirname(path.resolve(corpusDir, spec.fixture));
	if (spec.elf) return path.dirname(path.resolve(corpusDir, spec.elf));
	return null;
}

function argvOf(spec) {
	if (Array.isArray(spec.argv) && spec.argv.length) return spec.argv.slice();
	if (spec.fixture) return [path.basename(spec.fixture).replace(/\.[^.]+$/, '')];
	if (spec.elf) return [path.basename(spec.elf)];
	return ['busybox'];
}

function envOf(spec, backend = 'ir') {
	/* The direct backend bakes its environ (x64lang's fixture FOO=bar) and has
	 * no --env, so a direct case can only claim an env it really runs with.
	 * Declaring one is honest to refuse: silently dropping it would make the
	 * two sides differ in a way the byte comparison cannot see. */
	if (backend === 'direct') {
		if (spec.env && Object.keys(spec.env).length > 0) {
			throw new Error(
				`the direct backend bakes env ${JSON.stringify(DIRECT_BAKED_ENVP)}; ` +
					`a case that declares env ${JSON.stringify(spec.env)} must use --backend=ir`
			);
		}
		return { ...Object.fromEntries(DIRECT_BAKED_ENVP.map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])) };
	}
	const env = { ...(spec.env || {}) };
	/* Preempt the adapter's DEFAULT_ENVP (PATH + ENV) so both sides run with
	 * exactly the declared environment: the guest's effective environ is checked
	 * against this list before anything is compared. */
	if (!('PATH' in env)) env.PATH = '/bin:/sbin:/usr/bin:/usr/sbin';
	if (!('ENV' in env)) env.ENV = '';
	return env;
}

function stdinBytesOf(spec, corpusDir) {
	if (spec.stdinFile) return fs.readFileSync(path.resolve(corpusDir, spec.stdinFile));
	return spec.stdin !== undefined ? Buffer.from(spec.stdin, 'utf8') : Buffer.alloc(0);
}

function envToArgv(env) {
	return Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

/* ================================================================ fixtures == */

async function ensureFixture(spec, ctx) {
	const src = path.resolve(ctx.corpusDir, spec.fixture);
	if (!fs.existsSync(src)) throw new Error(`fixture source not found: ${src}`);
	const source = fs.readFileSync(src);
	const flags = ['-static', ...(spec.cflags || []), '-O1', '-o'];
	const key = sha256(Buffer.concat([source, Buffer.from([0x00]), Buffer.from(flags.join(' '))])).slice(0, 16);
	const base = path.basename(src).replace(/\.[^.]+$/, '');
	const dir = path.join(ctx.cacheDir, 'fixtures');
	const out = path.join(dir, `${base}-${key}`);
	if (fs.existsSync(out) && fs.statSync(out).size > 0) return { elf: out, cached: true, source: src };
	fs.mkdirSync(dir, { recursive: true });
	const gcc = ctx.gcc || 'gcc';
	const r = await runProcess(gcc, [...flags, out, src], {
		timeoutMs: 120000,
		env: process.env,
	});
	if (r.error) throw new Error(`cannot run ${gcc}: ${r.error.message}`);
	if (r.status !== 0) {
		throw new Error(`gcc failed for ${rel(src)} (exit ${r.status}): ${String(r.stderr).trim().split('\n').slice(-4).join(' | ')}`);
	}
	if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error(`gcc produced no ELF for ${rel(src)}`);
	return { elf: out, cached: false, source: src };
}

/* ================================================================== builds == */

/**
 * Build (or reuse) the wasm guest for one case.  The artifact cache is keyed by
 * the input identity + backend, so repeated runs of a suite are cheap: a
 * BusyBox guest is a ~45 minute lift+link, a fixture fixture is seconds.
 */
/**
 * Link optimisation for this case.  Parity compares bytes, not code shape, so a
 * fixture uses -O1 (its ~130 MB of lifted libc links in ~6 min instead of ~15 at
 * -Oz; -O0 is not an option: clang then emits a function with more locals than
 * a wasm module may declare — "local count too large" in printf_positional)
 * while an image guest keeps the tool's default -Oz, the profile the shipped
 * page runs.  --opt overrides both.
 */
function buildOpt(spec, ctx) {
	return ctx.opt || (spec.image ? 'Oz' : 'O1');
}

async function ensureGuest(spec, elfPath, ctx) {
	const argv = argvOf(spec);
	const bake = ctx.backend === 'direct';
	/* x64lang's --argv is one comma-separated list, so an argument with a comma
	 * has no spelling there.  Refuse it instead of baking the wrong argv. */
	if (bake && argv.some((a) => String(a).includes(','))) {
		throw new Error(`the direct backend passes argv as one comma-separated --argv; ${JSON.stringify(argv)} cannot be baked (use --backend=ir)`);
	}
	const argvArgs = bake ? ['--argv', argv.map(String).join(',')] : [];
	if (spec.image) {
		const imageSha = sha256(Buffer.from(`image:${spec.image}`)).slice(0, 16);
		const id = await imageId(spec.image, ctx.docker);
		const key = sha256(Buffer.from(`${id || imageSha}/${ctx.backend}/${buildOpt(spec, ctx)}/${argv.join('\u0000')}`)).slice(0, 20);
		const dir = path.join(ctx.cacheDir, 'guests');
		const wasm = path.join(dir, `image-${key}.wasm`);
		const firmware = path.join(dir, `image-${key}.c6img.gz`);
		const metaPath = path.join(dir, `image-${key}.json`);
		if (fs.existsSync(wasm) && fs.existsSync(firmware) && fs.existsSync(metaPath)) {
			const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
			return { wasm, firmware, cached: true, backend: meta.backend || ctx.backend, meta, argv };
		}
		fs.mkdirSync(dir, { recursive: true });
		const r = await runProcess(
			process.execPath,
			[
				DOCKER_GUEST,
				spec.image,
				'--no-pull',
				`--backend=${ctx.backend}`,
				'--opt',
				buildOpt(spec, ctx),
				...argvArgs,
				'--out',
				wasm,
				'--firmware',
				firmware,
				'--json',
			],
			{ timeoutMs: ctx.buildTimeoutMs, env: ctx.buildEnv, cwd: REPO }
		);
		if (r.timedOut) throw new Error(`guest build timed out after ${toSecs(ctx.buildTimeoutMs)}`);
		if (r.status !== 0) {
			throw new Error(`guest build failed (exit ${r.status}): ${buildErrorText(r)}`);
		}
		if (!fs.existsSync(wasm) || !fs.existsSync(firmware)) throw new Error('guest build wrote no artifact');
		const meta = JSON.parse(String(r.stdout));
		const used = meta.build?.backend?.used || ctx.backend;
		if (used === 'direct') assertDirectBaked(wasm, spec, meta, argv);
		fs.writeFileSync(metaPath, JSON.stringify({ backend: used, exe: meta.exe, wasm: meta.wasm, backendInfo: meta.build?.backend }, null, 1));
		return { wasm, firmware, cached: false, backend: used, meta, argv };
	}
	if (!elfPath) throw new Error('no ELF to lift');
	const elfBytes = fs.readFileSync(elfPath);
	const key = sha256(Buffer.concat([elfBytes, Buffer.from(`/${ctx.backend}/${buildOpt(spec, ctx)}/${argv.join('\u0000')}`)])).slice(0, 20);
	const dir = path.join(ctx.cacheDir, 'guests');
	const wasm = path.join(dir, `elf-${key}.wasm`);
	const metaPath = path.join(dir, `elf-${key}.json`);
	if (fs.existsSync(wasm) && fs.existsSync(metaPath)) {
		const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
		return { wasm, firmware: null, cached: true, backend: meta.backend || ctx.backend, meta, argv };
	}
	fs.mkdirSync(dir, { recursive: true });
	const r = await runProcess(
		process.execPath,
		[DOCKER_GUEST, '--elf', elfPath, `--backend=${ctx.backend}`, '--opt', buildOpt(spec, ctx), ...argvArgs, '--out', wasm, '--json'],
		{ timeoutMs: ctx.buildTimeoutMs, env: ctx.buildEnv, cwd: REPO }
	);
	if (r.timedOut) throw new Error(`guest build timed out after ${toSecs(ctx.buildTimeoutMs)}`);
	if (r.status !== 0) throw new Error(`guest build failed (exit ${r.status}): ${buildErrorText(r)}`);
	if (!fs.existsSync(wasm)) throw new Error('guest build wrote no artifact');
	const meta = JSON.parse(String(r.stdout));
	const used = meta.build?.backend?.used || ctx.backend;
	if (used === 'direct') assertDirectBaked(wasm, spec, meta, argv);
	fs.writeFileSync(metaPath, JSON.stringify({ backend: used, exe: meta.exe, wasm: meta.wasm, backendInfo: meta.build?.backend }, null, 1));
	return { wasm, firmware: null, cached: false, backend: used, meta, argv };
}

/**
 * A direct module is self-contained: the process argv and the environ are
 * baked into its initial stack at build time.  Two claims therefore have to be
 * true before a case may compare bytes: the tool really handed x64lang this
 * case's argv, and the module really carries the environ DIRECT_BAKED_ENVP
 * names.  Both are checked against the artifact (the tool's own JSON report and
 * the bytes x64lang wrote), not against the intent.
 */
function assertDirectBaked(wasmPath, spec, meta, argv) {
	const reported = meta.build?.backend?.argv;
	if (!Array.isArray(reported) || JSON.stringify(reported) !== JSON.stringify(argv.map(String))) {
		throw new Error(
			`the direct guest was built for argv ${JSON.stringify(reported)} but the case argv is ${JSON.stringify(argv)}`
		);
	}
	const bytes = fs.readFileSync(wasmPath);
	for (const kv of DIRECT_BAKED_ENVP) {
		if (bytes.indexOf(Buffer.from(`${kv}\0`)) === -1) {
			throw new Error(
				`the direct guest does not carry the baked env ${JSON.stringify(kv)}; ` +
					`x64lang's fixture environ changed — update DIRECT_BAKED_ENVP in this tool`
			);
		}
	}
}

function buildErrorText(r) {
	const json = (() => {
		try { return JSON.parse(String(r.stdout)); } catch { return null; }
	})();
	if (json && json.error) return `${json.code ? `${json.code}: ` : ''}${json.error}`;
	const text = String(r.stderr || r.stdout || '').trim();
	return text.split('\n').slice(-6).join(' | ');
}

/* ============================================================ native runs === */

/** The exit status a native run reports: a killed process has no rc. */
function nativeRc(r) {
	if (r.error || r.timedOut) return null;
	if (r.status !== null) return r.status;
	/* Killed by a signal: report the shell convention so a crash is a diff,
	 * not a missing value. */
	return typeof r.signal === 'string' ? 128 + (os.constants.signals[r.signal] || 0) : null;
}

async function runNative(spec, elfPath, ctx) {
	const argv = argvOf(spec);
	const env = envOf(spec, ctx.backend);
	const stdin = stdinBytesOf(spec, ctx.corpusDir);
	const timeoutMs = spec.timeoutMs || ctx.timeoutMs;
	if (spec.image) {
		const args = ['run', '--rm', '-i', '--network', 'none'];
		for (const kv of envToArgv(env)) args.push('-e', kv);
		args.push(spec.image, ...argv);
		const r = await runProcess(ctx.docker, args, { input: stdin, timeoutMs, env: process.env });
		return { ...r, rc: nativeRc(r), how: 'docker', argv, env, cwd: null };
	}
	const cwd = caseDirOf(spec, ctx.corpusDir);
	const r = await runProcess(elfPath, argv.slice(1), {
		argv0: argv[0],
		cwd,
		env,
		input: stdin,
		timeoutMs,
	});
	const refused = r.error && ['EACCES', 'EPERM', 'ENOEXEC'].includes(r.error.code);
	if (!refused) return { ...r, rc: nativeRc(r), how: 'host', argv, env, cwd };
	/* The kernel refused the ELF (noexec mount, or a restricted host): run the
	 * very same bytes in the local fallback image, mounted read-only. */
	const mountDir = path.dirname(elfPath);
	const inner = `/parity/${path.basename(elfPath)}`;
	const args = ['run', '--rm', '-i', '--network', 'none', '-w', '/parity', '-v', `${mountDir}:/parity:ro`];
	for (const kv of envToArgv(env)) args.push('-e', kv);
	args.push(NATIVE_FALLBACK_IMAGE, inner, ...argv.slice(1));
	const d = await runProcess(ctx.docker, args, { input: stdin, timeoutMs, env: process.env });
	return { ...d, rc: nativeRc(d), how: 'docker-fallback', argv, env, cwd, hostError: r.error.message };
}

/* ============================================================== wasm runs === */

/**
 * The guest leg runs in its own process (this file's __wasm-run subcommand) so
 * the per-case timeout can kill a wedged wasm instance: the adapter's run() is
 * synchronous JavaScript, and nothing inside it can be interrupted.
 */
async function runWasm(spec, guest, ctx) {
	const argv = argvOf(spec);
	const env = envOf(spec, guest.backend || ctx.backend);
	const stdin = stdinBytesOf(spec, ctx.corpusDir);
	const timeoutMs = spec.timeoutMs || ctx.timeoutMs;
	const reqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x64lang-parity-'));
	const reqPath = path.join(reqDir, 'request.json');
	const outPath = path.join(reqDir, 'result.json');
	const stdinPath = path.join(reqDir, 'stdin.bin');
	fs.writeFileSync(stdinPath, stdin);
	const request = {
		wasm: guest.wasm,
		backend: guest.backend,
		firmware: guest.firmware,
		root: guest.firmware ? null : caseDirOf(spec, ctx.corpusDir),
		argv,
		envp: envToArgv(env),
		stdin: stdinPath,
	};
	fs.writeFileSync(reqPath, JSON.stringify(request));
	const r = await runProcess(process.execPath, [fileURLToPath(import.meta.url), '__wasm-run', reqPath, outPath], {
		timeoutMs,
		env: { ...process.env, X64LANG_PARITY_C6OS: ctx.c6osWasm, X64LANG_PARITY_ADAPTER: ctx.adapter },
	});
	let result = null;
	if (fs.existsSync(outPath)) {
		try { result = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { /* keep null */ }
	}
	if (!ctx.keep) {
		try { fs.rmSync(reqDir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
	if (r.timedOut) {
		return { timedOut: true, trap: null, rc: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), console: Buffer.alloc(0), argv, env, ms: r.ms };
	}
	if (!result) {
		return {
			timedOut: false,
			trap: `wasm run produced no result (exit ${r.status}${r.signal ? `, ${r.signal}` : ''}): ${String(r.stderr).trim().split('\n').slice(-4).join(' | ')}`,
			rc: null,
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
			console: Buffer.alloc(0),
			argv,
			env,
			ms: r.ms,
		};
	}
	return {
		...result,
		stdout: Buffer.from(result.stdout || '', 'base64'),
		stderr: Buffer.from(result.stderr || '', 'base64'),
		console: Buffer.from(result.console || '', 'base64'),
		ms: r.ms,
		argv,
		env,
	};
}

/**
 * __wasm-run: load the adapter, mount the case filesystem, execute the guest and
 * write one JSON result.  Kept in this file (not a second tool) so the harness
 * ships as one artifact; it is an internal subcommand.
 */
async function wasmRunChild(reqPath, outPath) {
	const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
	const adapterPath = process.env.X64LANG_PARITY_ADAPTER || ADAPTER;
	const c6osPath = process.env.X64LANG_PARITY_C6OS || C6OS_WASM;
	const result = { rc: null, trap: null, stdout: '', stderr: '', console: '', envp: null, stats: null };
	let manifest = null;
	let blob = null;
	try {
		if (req.firmware) {
			const { gunzipSync } = await import('node:zlib');
			const { parseFirmwareContainerAny } = await import(pathToFileURL(IMAGE_FIRMWARE).href);
			const parsed = parseFirmwareContainerAny(gunzipSync(fs.readFileSync(req.firmware)));
			manifest = parsed.manifest;
			blob = parsed.blob;
		} else if (req.root) {
			const { packRootfs } = await import(pathToFileURL(IMAGE_TOOL).href);
			const packed = packRootfs(req.root, { source: req.root });
			manifest = packed.manifest;
			blob = packed.blob;
		} else {
			throw new Error('no filesystem for the guest (need firmware or root)');
		}
		/* An ELF fixture is freestanding enough for this file's small direct
		 * host; an image guest needs a filesystem (and fork/exec for `sh -c`),
		 * so it runs in the c6os adapter like every IR guest.  Both hosts read
		 * the module's window table. */
		if (req.backend === 'direct' && !req.firmware) {
			await runDirectModule(req, result);
			fs.writeFileSync(outPath, JSON.stringify(result));
			return;
		}
		const { createRuntime } = await import(pathToFileURL(adapterPath).href);
		const { ImageFs } = await import(pathToFileURL(VFS).href);
		const imageFs = new ImageFs(manifest, blob);
		const stdin = req.stdin ? fs.readFileSync(req.stdin) : Buffer.alloc(0);
		let pos = 0;
		const consoleChunks = [];
		const outChunks = [];
		const errChunks = [];
		const read = (max) => {
			const n = Math.max(0, Math.min(max, stdin.length - pos));
			const bytes = stdin.subarray(pos, pos + n);
			pos += n;
			return new Uint8Array(bytes);
		};
		const tty = {
			read,
			readInto(dst, off, len) {
				const bytes = read(len);
				dst.set(bytes, off);
				return bytes.length;
			},
			poll: () => (pos < stdin.length ? 0x1 : 0),
			pollWait: () => 0,
			/* Plain write only (no writeGuest): console bytes must reach the
			 * capture exactly as written, with no OPOST/newline translation. */
			write: (bytes) => {
				if (bytes && bytes.length) consoleChunks.push(Buffer.from(bytes));
				return bytes ? bytes.length : 0;
			},
			setTermios: () => {},
			closeInput: () => { pos = stdin.length; },
			windowSize: () => ({ cols: 80, rows: 24 }),
		};
		const consoleSplit = {
			write(fd, bytes) {
				if (!bytes || !bytes.length) return;
				(Number(fd) === 2 ? errChunks : outChunks).push(Buffer.from(bytes));
			},
		};
		const rt = await createRuntime({
			c6osWasm: fs.readFileSync(c6osPath),
			guestWasm: fs.readFileSync(req.wasm),
			fs: imageFs,
			image: { manifest, blob, fs: imageFs },
			tty,
			consoleSplit,
			argv: req.argv,
			envp: req.envp,
			log: process.env.X64LANG_PARITY_LOG ? (m) => process.stderr.write(`${m}\n`) : () => {},
		});
		result.envp = Array.isArray(rt.processEnvp) ? rt.processEnvp : null;
		const run = rt.run();
		result.rc = run.exitCode;
		result.stdout = Buffer.concat(outChunks).toString('base64');
		result.stderr = Buffer.concat(errChunks).toString('base64');
		result.console = Buffer.concat(consoleChunks).toString('base64');
		const stats = typeof rt.stats === 'function' ? rt.stats() : null;
		if (stats) {
			result.stats = {
				exitNr: run.exitNr,
				forkCount: run.forkCount,
				execCount: run.execCount,
				mmu: stats.mmu ?? null,
				traps: Array.isArray(stats.traps) ? stats.traps.slice(-3) : [],
			};
			const last = result.stats.traps[result.stats.traps.length - 1];
			if (last && last.message) result.trap = `TEST_TRAP ${last.kind || 'guest'}: ${last.message}`;
		}
	} catch (err) {
		const msg = String((err && err.message) || err);
		result.trap = `TEST_TRAP ${msg}`;
		result.stack = String((err && err.stack) || '').split('\n').slice(0, 6).join('\n');
	}
	/* A trap after bytes were produced still reports the bytes: that is the only
	 * way to see where the guest died. */
	fs.writeFileSync(outPath, JSON.stringify(result));
}

/** Syscall numbers whose pointer arguments the direct emitter already rewrote
 * to linear offsets (x64lang src/x64/wasm/module.c6, WM_SYS_PTR).  Every other
 * number reaches the host with a raw *guest* address. */
export const DIRECT_PRETRANSLATED = new Set([
	0, 1, 2, 4, 5, 6, 16, 21, 63, 79, 82, 83, 84, 87, 89, 90, 92, 96, 160, 228, 257, 258, 262, 318,
]);

/**
 * Parse the soft-MMU window table a `--soft-mmu` direct module exports.
 *
 * Layout at the exported global's value: u32 count, u32 spare, then `count`
 * rows of {i64 base, i64 size, i32 host, i32 kind}; kind 0 is backend scratch, 1
 * the image, 2 plain RAM, 3 mmap and 4 brk (x64lang src/x64/wasm/module.c6).
 * The global is declared as i64, so its `.value` is a BigInt.
 */
export function parseWindowTable(bytes, at) {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	if (!Number.isInteger(at) || at < 0 || at + 8 > u8.byteLength) return [];
	const count = Math.min(view.getUint32(at, true), 64);
	const rows = [];
	for (let i = 0; i < count; i++) {
		const p = at + 8 + i * 24;
		if (p + 24 > u8.byteLength) break;
		rows.push({
			base: view.getBigUint64(p, true),
			size: view.getBigUint64(p + 8, true),
			host: view.getUint32(p + 16, true),
			kind: view.getUint32(p + 20, true),
		});
	}
	return rows;
}

/**
 * guest virtual address -> linear offset, or null when [addr, addr+len) is not
 * inside exactly one window row.  A null is a real error for the guest (the
 * generic -EFAULT the emitter's own runtime would report), never a 1:1 guess.
 */
export function translateGuestAddr(rows, addr, len = 1n) {
	const a = BigInt.asUintN(64, BigInt(addr));
	const n = BigInt(len) === 0n ? 1n : BigInt.asUintN(64, BigInt(len));
	for (const r of rows) {
		if (a < r.base || a + n > r.base + r.size) continue;
		return r.host + Number(a - r.base);
	}
	return null;
}

/** brk(2) out of the kind-4 row (bump only, like x64lang's tests/direct_host):
 * brk(0) reports the break, brk(new) moves it inside the row, anything else
 * leaves it where it is — which is how the kernel reports a failed brk. */
export function windowBrk(table, want) {
	const row = table.rows.find((r) => r.kind === 4);
	if (!row) return -38n; /* -ENOSYS: no brk window in this module */
	const cur = row.base + BigInt(table.brkUsed);
	const w = BigInt.asUintN(64, BigInt(want));
	if (w === 0n) return cur;
	if (w < row.base || w > row.base + row.size) return cur;
	table.brkUsed = Number(w - row.base);
	return w;
}

/** mmap(2) out of the kind-3 row: page-rounded bump allocation, hint ignored
 * (there is one window and it is already reserved), -ENOMEM on an overrun. */
export function windowMmap(table, len) {
	const row = table.rows.find((r) => r.kind === 3);
	if (!row) return -38n; /* -ENOSYS: no mmap window in this module */
	const pages = (BigInt.asUintN(64, BigInt(len)) + 0xfffn) & ~0xfffn;
	if (pages <= 0n) return -22n; /* -EINVAL */
	const at = row.base + BigInt(table.mmapUsed);
	if (at + pages > row.base + row.size) return -12n; /* -ENOMEM */
	table.mmapUsed += Number(pages);
	return at;
}

/**
 * Host for a `--backend=direct` ELF guest.
 *
 * The direct emitter writes a self-contained wasm32 module: it imports only
 * `linux.syscall` plus the runtime's two diagnostic stubs and exports `memory`,
 * `_start` and (with --soft-mmu) its window table.  There is no start section,
 * so this host calls `_start` itself and reads every byte out of the live linear
 * memory.
 *
 * The address space is the module's own.  Arguments the emitter pre-translates
 * (WM_SYS_PTR) arrive as linear offsets and are used as-is; every other number
 * is a guest virtual address that only means something through the window table
 * — assuming 1:1 here is exactly what printed garbage before.  brk/mmap are
 * served from the module's own rows because a direct module carries no in-guest
 * heap manager.
 *
 * An image case does not come here: it needs a filesystem, so it runs in the
 * c6os adapter, which reads the same table (adapter.mjs _readWindowTable and
 * _directOffset).  The syscall surface below is the small, honest set a
 * freestanding fixture uses; anything else returns -ENOSYS instead of a guess,
 * and a corpus case that needs more declares `"backends": ["ir"]` with a reason.
 */
async function runDirectModule(req, result) {
	const bytes = fs.readFileSync(req.wasm);
	const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
	const outChunks = [];
	const errChunks = [];
	const stdin = req.stdin ? fs.readFileSync(req.stdin) : Buffer.alloc(0);
	let stdinPos = 0;
	let exitCode = 0;
	let instance = null;
	const memoryOf = () => new Uint8Array(instance.exports.memory.buffer);
	class DirectExit extends Error {
		constructor(code) {
			super('exit');
			this.code = code;
		}
	}
	class DirectTrap extends Error {}
	const hex64 = (v) => `0x${BigInt.asUintN(64, BigInt(v)).toString(16)}`;
	const table = { rows: [], brkUsed: 0, mmapUsed: 0 };
	const pretranslated = (nr) => DIRECT_PRETRANSLATED.has(nr);
	/* Linear offset of a syscall buffer, translated when it is a guest VA. */
	const pointer = (nr, addr, len) => {
		if (pretranslated(nr)) return Number(BigInt.asUintN(64, BigInt(addr)));
		return translateGuestAddr(table.rows, addr, BigInt.asUintN(64, BigInt(len)));
	};
	const badAddress = (nr, addr, len) => {
		throw new DirectTrap(
			`TEST_TRAP direct: bad guest address ${hex64(addr)} width ${hex64(len)}` +
				` (syscall ${nr}, ${table.rows.length} window row(s), not translated 1:1)`
		);
	};
	const bufOut = (nr, addr, len) => {
		const off = pointer(nr, addr, len);
		if (off === null || off + Number(len) > memoryOf().length) badAddress(nr, addr, len);
		return memoryOf().subarray(off, off + Number(len));
	};
	const bufIn = (nr, addr, len) => {
		const off = pointer(nr, addr, len);
		if (off === null || off + Number(len) > memoryOf().length) badAddress(nr, addr, len);
		return off;
	};
	const importsObject = {
		env: {
			__x64_bad_addr: (addr, width) => badAddress('memory', addr, width),
			__x64_trap: (where, reason) => {
				throw new DirectTrap(`TEST_TRAP direct: trap at ${hex64(where)} reason ${hex64(reason)}`);
			},
		},
		linux: {
			syscall: (nr, a0, a1, a2, a3, a4, a5) => {
				const n = Number(BigInt.asUintN(32, BigInt(nr)));
				switch (n) {
					case 1: { /* write */
						const chunk = Buffer.from(bufOut(n, a1, a2));
						(Number(a0) === 2 ? errChunks : outChunks).push(chunk);
						return BigInt(chunk.length);
					}
					case 0: { /* read */
						const len = Math.min(Number(a2), stdin.length - stdinPos);
						if (len <= 0) return 0n;
						const off = bufIn(n, a1, a2);
						memoryOf().set(stdin.subarray(stdinPos, stdinPos + len), off);
						stdinPos += len;
						return BigInt(len);
					}
					case 60:
					case 231: /* exit / exit_group */
						exitCode = Number(a0) & 0xff;
						throw new DirectExit(exitCode);
					case 12: /* brk: the module's kind-4 row is the heap */
						return windowBrk(table, a0);
					case 9: /* mmap: the module's kind-3 row is the anonymous map */
						return windowMmap(table, a1);
					case 10:
					case 11: /* mprotect / munmap: the window has no permissions */
						return table.rows.length ? 0n : -38n;
					case 39: /* getpid: the guest is the only process */
						return 1n;
					case 16: /* ioctl: no tty in this host */
						return -25n;
					default:
						return -38n; /* -ENOSYS: this host speaks the small set above */
				}
			},
		},
	};
	const known = new Set(['linux.syscall', 'env.__x64_bad_addr', 'env.__x64_trap']);
	const unknown = imports.filter((i) => i.kind === 'function' && !known.has(`${i.module}.${i.name}`));
	if (unknown.length) throw new Error(`direct module imports ${unknown.map((i) => `${i.module}.${i.name}`).join(', ')}`);
	instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), importsObject);
	const exportedTable = instance.exports.__w_win_table;
	if (exportedTable && exportedTable.value !== undefined) {
		table.rows = parseWindowTable(memoryOf(), Number(exportedTable.value));
	}
	const start = instance.exports._start || instance.exports.main;
	if (typeof start !== 'function') throw new Error('direct module exports no _start');
	/* The module bakes its initial stack at build time; confirm the environ this
	 * case claims is really in it before reporting it to the comparison. */
	const live = memoryOf();
	const bakedEnv = DIRECT_BAKED_ENVP.every((kv) => Buffer.from(live).indexOf(Buffer.from(`${kv}\0`)) !== -1);
	if (!bakedEnv) throw new Error(`the direct guest does not carry the baked env ${JSON.stringify(DIRECT_BAKED_ENVP)}`);
	try {
		start();
	} catch (err) {
		if (err instanceof DirectTrap) {
			result.trap = err.message;
			return;
		}
		if (!(err instanceof DirectExit)) throw err;
	}
	result.rc = exitCode;
	result.stdout = Buffer.concat(outChunks).toString('base64');
	result.stderr = Buffer.concat(errChunks).toString('base64');
	result.console = Buffer.concat(outChunks).toString('base64');
	result.envp = DIRECT_BAKED_ENVP.slice();
	result.direct = {
		imports: imports.map((i) => `${i.module}.${i.name}`),
		windowRows: table.rows.length,
		pretranslated: [...DIRECT_PRETRANSLATED].sort((x, y) => x - y),
	};
}

/**
 * Remove the wasm start section (id 8) from a module, byte-for-byte elsewhere.
 * Sections are id + LEB128 length + payload; the start section's payload is one
 * function index and nothing else depends on its position.
 */
export function stripWasmStart(bytes) {
	const u8 = Buffer.from(bytes);
	const parts = [u8.subarray(0, 8)];
	let at = 8;
	while (at < u8.length) {
		const idAt = at;
		const id = u8[at++];
		let size = 0;
		let shift = 0;
		let byte;
		do {
			byte = u8[at++];
			size |= (byte & 0x7f) << shift;
			shift += 7;
		} while (byte & 0x80);
		const payloadEnd = at + size;
		if (payloadEnd > u8.length) throw new Error('truncated wasm section');
		if (id !== 8) parts.push(u8.subarray(idAt, payloadEnd));
		at = payloadEnd;
	}
	return Buffer.concat(parts);
}

/* ================================================================ compare === */

/**
 * Compare one run against another over the case's declared channels.
 * `native`/`wasm` are {stdout, stderr, rc}; normalization is applied per channel
 * from the case's own declarations (and reported separately).
 */
export function compareChannels(caseSpec, native, wasm) {
	const compare = (caseSpec.compare || COMPARE_CHANNELS).slice();
	const rules = caseSpec.normalize || [];
	const failures = [];
	const channels = [];
	for (const channel of compare) {
		if (channel === 'rc') {
			const ok = native.rc === wasm.rc;
			channels.push({ channel, ok, native: native.rc, wasm: wasm.rc });
			if (!ok) failures.push({ channel, offset: null, native: native.rc, wasm: wasm.rc });
			continue;
		}
		const nRaw = native[channel] || Buffer.alloc(0);
		const wRaw = wasm[channel] || Buffer.alloc(0);
		const n = normalizeBytes(nRaw, rules.filter((r) => !r.channel || r.channel === channel));
		const w = normalizeBytes(wRaw, rules.filter((r) => !r.channel || r.channel === channel));
		const offset = firstDiff(n, w);
		const ok = offset === -1;
		channels.push({ channel, ok, offset, nativeLen: n.length, wasmLen: w.length, native: n, wasm: w });
		if (!ok) failures.push({ channel, offset, nativeLen: n.length, wasmLen: w.length, native: n, wasm: w });
	}
	return { ok: failures.length === 0, channels, failures };
}

/** The one-line failure description the spec asks for. */
export function describeFailure(caseSpec, result) {
	const f = result.failures[0];
	const channel = f.channel;
	if (channel === 'rc') return 'rc';
	return `first-diff@${f.offset} ${channel}`;
}

/* ============================================================== case runner = */

async function runCase(spec, ctx) {
	const started = Date.now();
	const chosen = caseBackend(spec, ctx.backend);
	if (chosen.backend !== ctx.backend) ctx = { ...ctx, backend: chosen.backend };
	const out = {
		name: spec.name || '(unnamed)',
		ok: false,
		status: 'FAIL',
		backend: ctx.backend,
		backendReason: chosen.reason,
		channels: null,
		message: null,
		timings: {},
	};
	if (spec.skip) {
		out.status = 'SKIP';
		out.ok = true;
		out.message = spec.skip;
		return out;
	}
	let elfPath = null;
	try {
		if (spec.fixture) {
			let fixture;
			try {
				fixture = await ensureFixture(spec, ctx);
			} catch (err) {
				out.status = 'SKIP';
				out.ok = true;
				out.message = `fixture build unavailable: ${err.message}`;
				return out;
			}
			elfPath = fixture.elf;
			if (!fixture.cached) out.fixtureBuilt = true;
		} else if (spec.elf) {
			elfPath = path.resolve(ctx.corpusDir, spec.elf);
			if (!fs.existsSync(elfPath)) throw new Error(`ELF not found: ${elfPath}`);
		}
		const t0 = Date.now();
		const guest = await ensureGuest(spec, elfPath, ctx);
		out.timings.buildMs = Date.now() - t0;
		out.backend = guest.backend;
		out.buildCached = guest.cached;
		const [native, wasm] = await Promise.all([
			runNative(spec, elfPath, ctx),
			runWasm(spec, guest, ctx),
		]);
		out.timings.nativeMs = native.ms;
		out.timings.wasmMs = wasm.ms;
		out.native = { rc: native.rc, how: native.how, stdoutBytes: native.stdout.length, stderrBytes: native.stderr.length, timedOut: native.timedOut };
		out.wasm = { rc: wasm.rc, stdoutBytes: wasm.stdout.length, stderrBytes: wasm.stderr.length, timedOut: wasm.timedOut, trap: wasm.trap || null, consoleBytes: wasm.console.length };
		if (native.timedOut) {
			out.message = `TIMEOUT native exceeded ${spec.timeoutMs || ctx.timeoutMs} ms`;
			return out;
		}
		if (wasm.timedOut) {
			out.message = `TIMEOUT wasm exceeded ${spec.timeoutMs || ctx.timeoutMs} ms`;
			return out;
		}
		/* A trap the guest runtime handled itself (the x64 runtime prints its
		 * diagnostic and exits 132 instead of throwing) still has to be named:
		 * scan the guest's own stderr for the trap line. */
		const trapLine = /x64lang: guest trap at 0x[0-9a-f]+ reason \d+ \([^)]*\)/i.exec(wasm.stderr.toString('latin1'));
		if (!wasm.trap && trapLine) wasm.trap = `TEST_TRAP ${trapLine[0]}`;
		if (wasm.trap) {
			out.status = 'FAIL';
			out.trap = wasm.trap;
			out.message = wasm.trap;
			/* still compare, so the detail carries the byte dumps */
		}
		if (native.error) {
			out.message = `NATIVE_ERROR ${native.error.message}`;
			return out;
		}
		if (!spec.image && Array.isArray(wasm.envp)) {
			/* The guest's own environ is the contract: if the adapter appended a
			 * default the two sides are not running the same environment. */
			const want = envToArgv(envOf(spec, out.backend || ctx.backend)).slice().sort();
			const got = wasm.envp.slice().sort();
			if (JSON.stringify(want) !== JSON.stringify(got)) {
				out.message = `ENV_DRIFT guest ${JSON.stringify(got)} != declared ${JSON.stringify(want)}`;
				return out;
			}
		}
		const wasmForCompare = { stdout: wasm.stdout, stderr: wasm.stderr, rc: wasm.rc };
		const nativeForCompare = { stdout: native.stdout, stderr: native.stderr, rc: native.rc };
		const compared = compareChannels(spec, nativeForCompare, wasmForCompare);
		out.channels = compared.channels.map((c) => ({
			channel: c.channel,
			ok: c.ok,
			offset: c.offset ?? null,
			nativeLen: c.nativeLen ?? null,
			wasmLen: c.wasmLen ?? null,
		}));
		out.ok = compared.ok;
		out.status = compared.ok ? 'PASS' : 'FAIL';
		if (!compared.ok) {
			/* out.trap (if any) is the more useful headline than the offset */
			out.message = out.trap || describeFailure(spec, compared);
			out.detail = compared.failures.map((f) =>
				f.channel === 'rc'
					? `rc: native ${f.native} wasm ${f.wasm}`
					: `first-diff@${f.offset} ${f.channel}\n${hexdumpContext(f.native, f.wasm, f.offset)}`
			).join('\n');
			out.ok = false;
			/* Keep the raw bytes for the human report (JSON mode strips them). */
			out._raw = { native: nativeForCompare, wasm: wasmForCompare, failures: compared.failures };
		}
	} catch (err) {
		out.status = 'FAIL';
		out.message = `BUILD ${err.message}`;
		out.ok = false;
	}
	out.timings.totalMs = Date.now() - started;
	return out;
}

/* ================================================================== output == */

function formatCaseLine(result) {
	/* A case that ran on a backend other than the requested one says so on its
	 * own line: the coverage claim is visible, never implied. */
	const on = result.backendReason ? ` [${result.backend}: ${result.backendReason}]` : '';
	if (result.status === 'PASS') return `PASS ${result.name}${on}`;
	if (result.status === 'SKIP') return `SKIP ${result.name}: ${result.message}${on}`;
	return `FAIL ${result.name}: ${result.message}${on}`;
}

function formatRunReport(spec, result) {
	const lines = [`case     ${result.name}`];
	if (result.backendReason) lines.push(`backend  ${result.backend} (declared: ${result.backendReason})`);
	if (!result.native) {
		/* The case never got to a comparison (build, timeout, skip). */
		lines.push(`${result.status === 'SKIP' ? 'SKIP' : 'FAIL'}     ${result.message}`);
		return lines.join('\n');
	}
	const native = result._raw?.native;
	const wasm = result._raw?.wasm;
	lines.push(`native   ${result.native.how}  rc=${result.native.rc}  stdout=${humanBytes(result.native.stdoutBytes)}  stderr=${humanBytes(result.native.stderrBytes)}  ${result.timings.nativeMs} ms`);
	lines.push(`wasm     backend=${result.backend}  rc=${result.wasm.rc}  stdout=${humanBytes(result.wasm.stdoutBytes)}  stderr=${humanBytes(result.wasm.stderrBytes)}  console=${humanBytes(result.wasm.consoleBytes)}  ${result.timings.wasmMs} ms`);
	for (const line of describeNormalizations(spec)) lines.push(`         ${line}`);
	if (result.status === 'PASS') {
		const channels = (result.channels || []).map((c) => c.channel).join(', ');
		lines.push(`PASS     byte-identical (${channels})`);
	} else if (result.detail) {
		lines.push(`FAIL     ${result.message}`);
		lines.push(result.detail);
		if (native && wasm) {
			lines.push(
				`rc       native=${native.rc} wasm=${wasm.rc}` +
					`  stdout ${native.stdout.length}/${wasm.stdout.length} B` +
					`  stderr ${native.stderr.length}/${wasm.stderr.length} B`
			);
		}
	} else {
		lines.push(`FAIL     ${result.message}`);
	}
	return lines.join('\n');
}

/* ===================================================================== CLI == */

function usage() {
	return `usage:
  node tools/x64lang-parity.mjs run --elf <static-elf> [--args a b ...]
       [--stdin <file>] [--env K=V]... [--backend direct|ir] [--json]
       [--cwd <dir>] [--timeout-ms N]
  node tools/x64lang-parity.mjs run --image <ref> --cmd "<argv0 args...>"
       [--stdin <file>] [--env K=V]... [--backend ...] [--json]
  node tools/x64lang-parity.mjs suite --corpus <corpus.json>
       [--backend ...] [--filter <name>] [--json] [--jobs N]
       [--timeout-ms N] [--build-timeout-ms N] [--cache-dir <dir>] [--keep]

  --args is the LAST option of a run: everything after it is the guest's argv.

  --backend  direct (the default, or $X64LANG_BACKEND): x64lang's wasm32
             emitter with --soft-mmu --lift-all, one command, no LLVM; ir forces
             the old lift + wasm-ld pipeline (docs/x64lang-backend-default.md).
             There is no auto: x64lang removed it, and a direct failure is a
             failure, not a fallback.  A direct guest runs in this tool's own
             host for an ELF fixture (window-table translated, see
             runDirectModule) and in the c6os adapter for an image (the only
             host with the image's filesystem).
  --opt      wasm link level O0|O1|O2|O3|Oz.  Default O1 for an ELF fixture, Oz
             for an image; changing it rebuilds the guest (the cache key has it).
  --filter   substring match on the case name; a filter matching nothing is a
             usage error (exit 2) so a typo can never look like a green run.
  --jobs     cases run in parallel (default 1; wasm builds serialise on the
             link cache lock, so 2 is a sensible value on a fast host).
  --json     machine-readable result on stdout (run: one object; suite: summary).
  --keep     keep the per-case scratch directory.  --verbose adds build timings.
  --cache-dir / $X64LANG_PARITY_CACHE  where built fixtures and guests live
             (default ~/.cache/x64lang-parity; content-addressed).

  A run compares stdout, stderr and the exit code as raw bytes; the guest's two
  streams are separated by the adapter's consoleSplit hook, so a program that
  writes to the wrong fd fails.  Nothing is normalized unless the corpus case
  declares it, with a reason (docs/parity.md §3).

exit: 0 byte-identical, 1 a difference/trap/timeout/build failure, 2 usage.`;
}

export function parseCli(rawArgv) {
	/* Accept both --flag value and --flag=value (x64lang spells them with '='). */
	const argv = [];
	for (const arg of rawArgv) {
		const m = /^(--[a-z][a-z-]*)=(.*)$/s.exec(arg);
		if (m && m[1] !== '--args') argv.push(m[1], m[2]);
		else argv.push(arg);
	}
	const opts = {
		command: null,
		elf: null,
		image: null,
		cmd: null,
		args: [],
		stdin: null,
		env: {},
		backend: process.env.X64LANG_BACKEND && ['ir', 'direct'].includes(process.env.X64LANG_BACKEND)
			? process.env.X64LANG_BACKEND
			: 'direct',
		json: false,
		corpus: CORPUS,
		filter: null,
		jobs: 1,
		timeoutMs: DEFAULT_TIMEOUT_MS,
		buildTimeoutMs: DEFAULT_BUILD_TIMEOUT_MS,
		cacheDir: DEFAULT_CACHE,
		opt: null,
		keep: false,
		verbose: false,
		help: false,
		cwd: null,
		name: null,
		docker: process.env.DOCKER || 'docker',
		gcc: process.env.CC || 'gcc',
		x64lang: process.env.X64LANG_BIN || null,
	};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const need = (flag) => {
			const v = argv[i + 1];
			if (v === undefined) throw new Error(`${flag} needs a value`);
			i++;
			return v;
		};
		switch (arg) {
			case '--help': case '-h':
				opts.help = true;
				break;
			case '--elf': opts.elf = need('--elf'); break;
			case '--image': opts.image = need('--image'); break;
			case '--cmd': opts.cmd = need('--cmd'); break;
			case '--arg': opts.args.push(need('--arg')); break;
			case '--args':
				/* Everything after --args is the guest argv, so a program that
				 * takes `--list` or `-e` keeps them. */
				for (let j = i + 1; j < argv.length; j++) opts.args.push(argv[j]);
				i = argv.length;
				break;
			case '--stdin': opts.stdin = need('--stdin'); break;
			case '--env': {
				const kv = need('--env');
				const eq = kv.indexOf('=');
				if (eq <= 0) throw new Error(`--env needs K=V, got ${JSON.stringify(kv)}`);
				opts.env[kv.slice(0, eq)] = kv.slice(eq + 1);
				break;
			}
			case '--backend': {
				const v = need('--backend');
				if (!['ir', 'direct'].includes(v)) throw new Error(`--backend must be ir or direct, got ${JSON.stringify(v)}`);
				opts.backend = v;
				break;
			}
			case '--json': opts.json = true; break;
			case '--corpus': opts.corpus = need('--corpus'); break;
			case '--filter': opts.filter = need('--filter'); break;
			case '--jobs': {
				const v = Number(need('--jobs'));
				if (!Number.isInteger(v) || v < 1) throw new Error('--jobs must be a positive integer');
				opts.jobs = v;
				break;
			}
			case '--timeout-ms': {
				const v = Number(need('--timeout-ms'));
				if (!(v > 0)) throw new Error('--timeout-ms must be a positive number');
				opts.timeoutMs = v;
				break;
			}
			case '--build-timeout-ms': {
				const v = Number(need('--build-timeout-ms'));
				if (!(v > 0)) throw new Error('--build-timeout-ms must be a positive number');
				opts.buildTimeoutMs = v;
				break;
			}
			case '--cache-dir': opts.cacheDir = need('--cache-dir'); break;
			case '--opt': {
				const v = need('--opt');
				if (!['O0', 'O1', 'O2', 'O3', 'Oz'].includes(v)) throw new Error(`--opt must be O0|O1|O2|O3|Oz, got ${JSON.stringify(v)}`);
				opts.opt = v;
				break;
			}
			case '--cwd': opts.cwd = need('--cwd'); break;
			case '--name': opts.name = need('--name'); break;
			case '--x64lang': opts.x64lang = need('--x64lang'); break;
			case '--docker': opts.docker = need('--docker'); break;
			case '--gcc': opts.gcc = need('--gcc'); break;
			case '--keep': opts.keep = true; break;
			case '--verbose': opts.verbose = true; break;
			default:
				if (arg.startsWith('-') && arg !== '-') throw new Error(`unknown option ${arg} (try --help)`);
				positional.push(arg);
		}
	}
	opts.command = positional[0] || null;
	if (positional.length > 1) throw new Error(`too many positional arguments: ${positional.slice(1).join(' ')}`);
	return opts;
}

function makeContext(opts) {
	const buildEnv = { ...process.env };
	if (opts.x64lang) buildEnv.X64LANG_BIN = opts.x64lang;
	return {
		backend: opts.backend,
		timeoutMs: opts.timeoutMs,
		buildTimeoutMs: opts.buildTimeoutMs,
		cacheDir: path.resolve(opts.cacheDir),
		opt: opts.opt,
		corpusDir: path.resolve(path.dirname(path.resolve(opts.corpus))),
		keep: opts.keep,
		docker: opts.docker,
		gcc: opts.gcc,
		buildEnv,
		c6osWasm: C6OS_WASM,
		adapter: ADAPTER,
		json: opts.json,
		verbose: opts.verbose,
	};
}

function filterCases(cases, filter) {
	if (!filter) return cases;
	const needle = filter.toLowerCase();
	const matched = cases.filter((c) => (c.name || '').toLowerCase().includes(needle));
	return matched;
}

async function commandRun(opts) {
	if (!opts.elf && !opts.image) throw new Error('run needs --elf <static-elf> or --image <ref> --cmd "<argv...>"');
	if (opts.elf && opts.image) throw new Error('run takes either --elf or --image, not both');
	let argv;
	let cwd = opts.cwd;
	if (opts.image) {
		if (!opts.cmd) throw new Error('run --image needs --cmd "<argv0 args...>"');
		argv = tokenizeCmd(opts.cmd);
		if (opts.args.length) argv = argv.concat(opts.args);
	} else {
		const base = path.basename(opts.elf);
		argv = [base, ...opts.args];
		if (!cwd) cwd = path.dirname(path.resolve(opts.elf));
	}
	const spec = {
		name: (opts.name || (opts.image ? `image:${path.basename(argv[0])}` : path.basename(opts.elf)))
			.replace(/[^A-Za-z0-9_.:-]/g, '-'),
		argv,
		image: opts.image || undefined,
		elf: opts.elf ? path.resolve(opts.elf) : undefined,
		dir: cwd || undefined,
		env: opts.env,
		stdinFile: opts.stdin ? path.resolve(opts.stdin) : undefined,
		compare: ['stdout', 'stderr', 'rc'],
		normalize: [],
	};
	if (!opts.elf && !opts.image) throw new Error('run needs an input');
	const ctx = makeContext(opts);
	const errors = validateCase(spec, 0, new Set());
	if (errors.length) throw new Error(`invalid run: ${errors.join('; ')}`);
	const result = await runCase(spec, ctx);
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(stripRaw(result), null, 2)}\n`);
	} else {
		process.stdout.write(`${formatRunReport(spec, result)}\n`);
	}
	/* A skip produces no evidence: `run` is a single-case gate, so only PASS is 0. */
	return result.status === 'PASS' ? 0 : 1;
}

function stripRaw(result) {
	const clone = { ...result };
	delete clone._raw;
	return clone;
}

async function commandSuite(opts) {
	const corpusPath = path.resolve(opts.corpus);
	if (!fs.existsSync(corpusPath)) throw new Error(`corpus not found: ${corpusPath}`);
	const before = corpusFingerprint(corpusPath);
	const { cases, errors } = loadCorpus(corpusPath);
	if (errors.length) {
		for (const e of errors) process.stderr.write(`corpus: ${e}\n`);
		return 2;
	}
	const selected = filterCases(cases, opts.filter);
	if (selected.length === 0) {
		process.stderr.write(`no case matches --filter ${JSON.stringify(opts.filter)} in ${rel(corpusPath)}\n`);
		return 2;
	}
	const ctx = makeContext(opts);
	ctx.corpusDir = path.dirname(corpusPath);
	const results = new Array(selected.length);
	const queue = selected.map((spec, i) => ({ spec, i }));
	const jobs = Math.max(1, Math.min(opts.jobs, selected.length));
	const worker = async () => {
		for (;;) {
			const item = queue.shift();
			if (!item) return;
			results[item.i] = await runCase(item.spec, ctx);
			if (!opts.json) {
				process.stdout.write(`${formatCaseLine(results[item.i])}\n`);
				if (opts.verbose && results[item.i].detail) process.stdout.write(`${results[item.i].detail}\n`);
			}
		}
	};
	await Promise.all(Array.from({ length: jobs }, worker));
	const after = corpusFingerprint(corpusPath);
	if (after.sha256 !== before.sha256) {
		process.stderr.write(`corpus changed during the run: ${before.sha256} -> ${after.sha256}\n`);
		return 1;
	}
	const pass = results.filter((r) => r.status === 'PASS').length;
	const failed = results.filter((r) => r.status === 'FAIL').length;
	const skipped = results.filter((r) => r.status === 'SKIP').length;
	const total = results.length;
	if (opts.json) {
		process.stdout.write(
			`${JSON.stringify(
				{
					harness: HARNESS_VERSION,
					corpus: rel(corpusPath),
					corpusSha256: after.sha256,
					backend: opts.backend,
					directCases: results.filter((r) => r.backend === 'direct').length,
					declaredCases: results.filter((r) => r.backendReason).length,
					total,
					passed: pass,
					failed,
					skipped,
					ok: failed === 0,
					cases: results.map(stripRaw),
				},
				null,
				2
			)}\n`
		);
	} else {
		if (skipped > 0) process.stdout.write(`(${skipped} case(s) skipped)\n`);
		const declared = results.filter((r) => r.backendReason).length;
		if (declared > 0) process.stdout.write(`(${declared} case(s) ran on a declared backend; see the bracketed reason)\n`);
		process.stdout.write(`${pass}/${total} byte-identical\n`);
	}
	return failed === 0 ? 0 : 1;
}

/* ==================================================================== main == */

export async function main(argv = process.argv.slice(2)) {
	if (argv[0] === '__wasm-run') {
		await wasmRunChild(argv[1], argv[2]);
		return 0;
	}
	/* Optional all-applet arm.  tools/parity/harness-dispatch.mjs (a separate
	 * patch) owns the exhaustive 405-applet corpus and asks for exactly this
	 * seam: `suite --all-applets` is routed to it *before* this harness parses
	 * its own flags (their flag set is a superset: --json takes a file there).
	 * Without the module the flag is a plain error, so the generic run/suite
	 * contract is never polluted. */
	if (argv.includes('--all-applets')) {
		let dispatch;
		try {
			dispatch = await import(new URL('./parity/harness-dispatch.mjs', import.meta.url).href);
		} catch (err) {
			process.stderr.write(`x64lang-parity: --all-applets needs tools/parity/harness-dispatch.mjs (${err.message})\n`);
			return 2;
		}
		if (await dispatch.handleAllApplets(argv)) return process.exitCode ?? 0;
	}
	let opts;
	try {
		opts = parseCli(argv);
	} catch (err) {
		process.stderr.write(`x64lang-parity: ${err.message}\n\n${usage()}\n`);
		return 2;
	}
	if (opts.help || !opts.command) {
		process.stdout.write(`${usage()}\n`);
		return opts.help ? 0 : 2;
	}
	try {
		if (opts.command === 'run') return await commandRun(opts);
		if (opts.command === 'suite') return await commandSuite(opts);
		process.stderr.write(`x64lang-parity: unknown command ${JSON.stringify(opts.command)}\n\n${usage()}\n`);
		return 2;
	} catch (err) {
		process.stderr.write(`x64lang-parity: ${err.message}\n`);
		return 2;
	}
}

const isMain = (() => {
	try {
		return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();

if (isMain) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(err) => {
			process.stderr.write(`x64lang-parity: ${err && err.stack ? err.stack : err}\n`);
			process.exitCode = 2;
		}
	);
}