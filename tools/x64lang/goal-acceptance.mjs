#!/usr/bin/env node
/**
 * goal-acceptance.mjs — 目标本身，作为一条命令。
 *
 *   node tools/x64lang/goal-acceptance.mjs --self-test
 *   node tools/x64lang/goal-acceptance.mjs --image alpine:3.22 --dry-run
 *   node tools/x64lang/goal-acceptance.mjs --image alpine:3.22
 *
 * THE GOAL THIS PROVES
 *   Build a rootfs **from** the alpine:3.22 image (the image's own
 *   /bin/busybox and /lib/libc.musl-x86_64.so.1, nothing recompiled), lift
 *   that dynamically linked busybox into one direct multi-module c6os wasm
 *   guest, show the goal's four commands (`echo hello`, `--list`,
 *   `sh -c 'echo hi'`, `df -h`) match Docker, and prove the page can upload
 *   and run that guest — with no browser.
 *
 *   This tool does not re-implement any of that machinery.  It drives the
 *   tools that own each step and reports one row per step:
 *
 *   [1]  rootfs identity      tools/x64-docker-image.mjs builds a
 *                             `c6os-x64-alpine-image/1` container from the
 *                             image, and the container's /bin/busybox bytes are
 *                             compared with the bytes the *image itself*
 *                             reports from inside one of its containers
 *                             (`sha256sum /bin/busybox /lib/libc.musl-…`).
 *                             The hash is measured per run and printed; it is
 *                             never a constant in this file.
 *   [1b] source-built guard   the pair is parsed here (ELF64/x86-64, PT_INTERP
 *                             = the musl loader, DT_NEEDED = libc.musl-*,
 *                             stripped) so a source tree or a locally compiled
 *                             ELF is refused loudly *before* anything is
 *                             lifted.  See REFUSALS below.
 *   [2]  lift                 `x64lang <rootfs>/bin/busybox --lib
 *                             <rootfs>/lib/libc.musl-x86_64.so.1
 *                             --backend=direct --soft-mmu --lift-all --stats`
 *                             plus the same command with `--survey`:
 *                             `refused=`, `unsupported_insns=`, artifact size
 *                             and sha.  `--lift-all` is not an extra: it is
 *                             THE PRODUCT PATH — tools/x64-docker-guest.mjs,
 *                             which turns the image into the page's guest,
 *                             passes `--backend=direct --soft-mmu --lift-all`
 *                             at every lift site, so the artifact a user boots
 *                             from the page is this one.  The row's detail says
 *                             so, so a PASS is never read as a claim about the
 *                             default walk.  That walk (no `--lift-all`) is
 *                             still measured and printed as an informational
 *                             line — its size and `reachable=` — and it is
 *                             never the acceptance artifact: it is a size
 *                             optimization that still cannot name two
 *                             value-only forms in applet dispatch, so
 *                             `sh -c 'echo hi'` traps there.
 *                             A refusal is a FAIL carrying the lifter's own
 *                             line; the input is never patched and no flag is
 *                             added to get past it.
 *   [3]  four commands        tools/x64lang/s5-four-commands.mjs, driven with
 *                             the full image container, the lifted guest and
 *                             exactly the goal's four commands — `echo hello`,
 *                             `--list`, `sh -c 'echo hi'`, `df -h` — in that
 *                             order, as four --argv/--label pairs.  The gate's
 *                             verdict table is printed unchanged and one extra
 *                             sub-row per command (command, verdict, bytes,
 *                             exit, cause) follows it, so the row holding the
 *                             goal back is visible without opening the JSON.
 *                             `df -h` is the one row that gate cannot decide:
 *                             its explicit --argv rows are byte-only by design,
 *                             and native df is 65 rows of the *container's*
 *                             mount namespace + statfs values (6023 B) while the
 *                             guest's / is the firmware's ImageFs (67 B header).
 *                             So that row's verdict comes from the §5.3.2
 *                             channel, tools/x64lang/s5-df-columns.mjs, which
 *                             compares the 67-byte header byte-for-byte and
 *                             excludes the value columns + row set by name with
 *                             the reason printed.  Both facts are printed —
 *                             the raw byte row (byte-only FAIL, both lengths)
 *                             and `PASS via §5.3.2` — with the channel named as
 *                             the decider; the raw FAIL is never swallowed.
 *                             PASS only if the other three PASS byte-for-byte
 *                             AND the df channel PASSes: any BLOCKED (including
 *                             a channel BLOCKED) makes the stage BLOCKED and any
 *                             FAIL (including a channel FAIL) makes it FAIL,
 *                             the summary naming each cause (lift-side trap
 *                             address, -ENOSYS, byte mismatch, channel rule)
 *                             rather than a count.  The plan §5.2 four are still
 *                             available by calling that gate directly
 *                             (CHAIN_DOC §6.1).
 *   [4]  page boot            tools/x64-docker-guest.mjs --firmware writes the
 *                             `c6os-x64-alpine-image/2` container for the same
 *                             program, and the page's own code path boots it
 *                             in Node: vfs.mjs ImageFs + adapter.mjs
 *                             createRuntime({modules}) — the same call worker.js
 *                             makes.  The guest's stdout/exit, or the exact
 *                             wall, is reported.
 *
 *   The verdict block has five rows (rootfs identity, source-built guard,
 *   lift, four commands, page boot), each PASS/FAIL/BLOCKED with one reason,
 *   and the process exits 0 only if all five PASS.
 *
 * BLOCKED vs FAIL (the distinction is the point)
 *   BLOCKED  the stage could not run: no docker, no image, no x64lang, no
 *            c6os kernel wasm, no native reference, the child timed out.  It
 *            says nothing about the guest, and it is never a silent skip.
 *   FAIL     the stage ran and the thing it asserts is not true: different
 *            bytes, refused=, unsupported_insns>0, a stdout/exit mismatch, a
 *            container that is not this image.
 *   A guest that traps mid-run is BLOCKED with the trap-derived wall (nothing
 *   was compared), the same rule s5-four-commands.mjs uses.
 *
 * REFUSALS (stage 1b) — "from the image, not from source"
 *   Every one of these is a FAIL naming the fact, never a rewrite of the input:
 *     - not an ELF / not ELF64 little-endian x86-64
 *     - e_type not ET_EXEC/ET_DYN
 *     - no PT_INTERP (a static busybox is the probe fixture, not the image's)
 *     - PT_INTERP is not the musl loader (e.g. /lib64/ld-linux-x86-64.so.2)
 *     - DT_NEEDED has no libc.musl-* (a glibc `libc.so.6` needs a glibc loader
 *       this runtime does not have)
 *     - DWARF sections: a source build keeps `.debug_info`/`.debug_*`; the
 *       image ships stripped
 *     - `.symtab`: an unstripped full symbol table is a locally linked binary
 *     - the libc DSO's DT_SONAME is not libc.musl-* or it is not ET_DYN
 *     - the top level looks like a source tree (Makefile/CMakeLists.txt/src/
 *       .git/package.json …) and has no /etc/os-release
 *     - the container's bytes differ from the image's own (sha256 mismatch)
 *
 * FLAGS
 *   --image <ref>        image to take the rootfs from (default alpine:3.22).
 *                        Local only: this tool never pulls and has no network.
 *   --x64lang <bin>      lifter (default $X64LANG_BIN, else <repo>/build/x64lang
 *                        — resolved from this file's own location, never from
 *                        the cwd, so it works when invoked from anywhere; that
 *                        is where the chain of docs/x64lang-patch-chain.md §2
 *                        builds it).
 *   --firmware <file>    reuse this container instead of building one; it is
 *                        verified against the image before use (a stale one is
 *                        FAIL, not a silent retarget).
 *   --work <dir>         scratch dir (default /tmp/c6os-goal-acceptance/<image>).
 *                        Kept after the run; every printed command points into
 *                        it, so a failure is reproducible by hand.
 *   --clean              empty the work dir before starting (the dir is still
 *                        kept afterwards, so the printed commands stay valid).
 *   --json <file>        deterministic report document.
 *   --dry-run            print the plan and every command; execute nothing.
 *   --self-test          exercise the stage machinery, the verdict, the ELF
 *                        guard, the container plan and the output parsers with
 *                        synthetic inputs: no docker, no guest, no network.
 *                        The check count is printed, not hard-coded anywhere.
 *   --timeout-ms <n>     per spawned tool (default 900000).
 *   --full-output        print every byte a stage produced (default cap 1200 B).
 *   --verbose            print each child's command and tail.
 *   --help
 *
 * EXIT CODES
 *   0  all five rows PASS (the goal is proven)
 *   1  any FAIL or BLOCKED
 *   2  usage error
 *
 * Pure Node ESM, no dependencies.  Docker is used by stages 1 and 3 only; the
 * page boot in stage 4 is in-process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const TOOL = 'goal-acceptance';
const SCHEMA = 1;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const C6OS_WASM = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_TOOL = path.join(REPO, 'tools', 'x64-docker-image.mjs');
const GUEST_TOOL = path.join(REPO, 'tools', 'x64-docker-guest.mjs');
const S5_TOOL = path.join(HERE, 's5-four-commands.mjs');
/* The §5.3.2 channel: the gate that owns the goal's `df -h` row.  It drives
 * s5-four-commands itself with `df -h` + `cat /proc/mounts` and compares the
 * header byte-for-byte while excluding the statfs value columns and the row set
 * by name (CHAIN_DOC §6.1 row 3; docs/x64lang-s5-tcb-argv-plan.md §5.3.2). */
const DF_COLUMNS_TOOL = path.join(HERE, 's5-df-columns.mjs');
const CHAIN_DOC = 'docs/x64lang-patch-chain.md';
/* The banner says how long the chain is, so it must agree with the chain.
 * §1 lists it, in order, as one whitespace-separated fenced block; count that
 * list instead of keeping a second copy of the number (the banner said "22
 * patches" for a chain that had grown to 44).  The fallback is only for a
 * tree where the doc is absent (a lone copy of this tool). */
const CHAIN_PATCHES_FALLBACK = 44;
let chainPatchCountCache = null;

/** Number of patches in CHAIN_DOC §1, read from §1 itself. */
function chainPatchCount() {
	if (chainPatchCountCache !== null) return chainPatchCountCache;
	let text = '';
	try {
		text = fs.readFileSync(path.join(REPO, CHAIN_DOC), 'utf8');
	} catch {
		text = '';
	}
	/* §1 runs from its heading to the next `## <n>` heading; the chain list is
	 * the one fenced block in it (the prose around it opens no fence). */
	const at = text.search(/^## 1[. ]/m);
	const rest = at < 0 ? '' : text.slice(at + 1);
	const next = rest.search(/^## \d/m);
	const section = next < 0 ? rest : rest.slice(0, next);
	const fence = section.match(/^```[^\n]*\n([\s\S]*?)^```/m);
	const names = fence
		? fence[1].split(/\s+/).filter((s) => /^[a-z0-9][a-z0-9._-]*$/.test(s))
		: [];
	chainPatchCountCache = names.length || CHAIN_PATCHES_FALLBACK;
	return chainPatchCountCache;
}

const DEFAULT_IMAGE = 'alpine:3.22';
/* Repo-relative on purpose: the chain of CHAIN_DOC §2 builds the lifter into
 * <repo>/build/x64lang.  Resolved from HERE (this file's location), so the
 * default does not depend on the cwd the tool was invoked from and is not a
 * scratch path from a past session. */
const DEFAULT_X64LANG = path.join(REPO, 'build', 'x64lang');
const DEFAULT_WORK_ROOT = path.join(os.tmpdir(), 'c6os-goal-acceptance');
/* s5's per-case timeout: a docker run and a guest boot are milliseconds today;
 * a hang is a defect, not a slow machine. */
const S5_CASE_TIMEOUT_MS = 60000;
/* The adapter's DEFAULT_ENVP length, the same two entries s5 uses; stage 4
 * passes s5's own ENVP so the two legs cannot drift. */
const ENVP_LENGTH = 2;

/* ------------------------------------------------------------------------ *
 * The product path: why stage 2 lifts with `--lift-all`.
 *
 * tools/x64-docker-guest.mjs is the tool that turns the image into the page's
 * guest, and it passes `--backend=direct --soft-mmu --lift-all` at every lift
 * site (grep -n "lift-all" tools/x64-docker-guest.mjs).  That artifact is what
 * a user actually boots from the page, so it — not the smaller reachability
 * walk — is what this acceptance harness must grade.  The default walk stays
 * visible as an informational line under stage 2: it is a size optimization
 * that still cannot name two value-only forms (non-argument registers) in
 * applet dispatch, so `sh -c 'echo hi'` traps there.  See
 * docs/x64lang-direct-d3-plan.md and docs/x64lang-s5-tcb-argv-plan.md for the
 * lifter-side work; this file only records the fact.
 * ------------------------------------------------------------------------ */
export const LIFT_ALL_FLAG = '--lift-all';
export const PRODUCT_LIFT_TOOL = 'tools/x64-docker-guest.mjs';

/** The lifter argv stage 2 uses — one builder for both walks, so the product
 * flag cannot drift between the lift, the survey and --dry-run. */
export function liftArgsFor({ busyboxPath, libcPath, mode = 'lift', outPath = null, liftAll = true }) {
	const args = [busyboxPath, '--lib', libcPath, '--backend=direct', '--soft-mmu'];
	if (liftAll) args.push(LIFT_ALL_FLAG);
	if (mode === 'survey') args.push('--survey', '--stats');
	else {
		args.push('--stats');
		if (outPath) args.push('-o', outPath);
	}
	return args;
}

/** Stage 2's row detail: says out loud that this is the product artifact. */
export function liftRowReason({ refused, unsupported, bytes, sha256 }) {
	return `refused=${refused} unsupported_insns=${unsupported}; artifact ${bytes} B sha256 ` +
		`${String(sha256).slice(0, 16)}… — product path (${LIFT_ALL_FLAG}, the artifact ` +
		`${PRODUCT_LIFT_TOOL} emits for the page)`;
}

/**
 * The default walk's informational line: size, `reachable=`, and the two facts
 * that keep it from being mistaken for the acceptance artifact — it is not it,
 * and it still traps on `sh -c` because its reachability walk cannot name two
 * value-only forms.  Never a verdict, never silent.
 */
export function defaultWalkNote({ bytes = null, reachable = null, error = null } = {}) {
	const size = typeof bytes === 'number' ? `${bytes} B` : 'size unknown';
	const reach = typeof reachable === 'number' ? `reachable=${reachable}` : 'reachable=?';
	const head = `default walk (no ${LIFT_ALL_FLAG}): ${size} ${reach}`;
	const tail = "still cannot name two value-only forms in applet dispatch, so `sh -c 'echo hi'` " +
		'traps there (lifter-side work: docs/x64lang-direct-d3-plan.md, ' +
		'docs/x64lang-s5-tcb-argv-plan.md)';
	if (error) {
		return `${head} — informational only, NOT the acceptance artifact: the walk did not finish ` +
			`here (${error}); ${tail}`;
	}
	return `${head} — informational only, NOT the acceptance artifact: it is a size optimization that ` +
		tail;
}

/**
 * Stage 3 accepts only the product artifact.  A guest lifted without
 * `--lift-all` is the default reachability walk, and a verdict on it would not
 * be about what the page boots — so the stage refuses before comparing, naming
 * the flag and the tool.  Pure: the self-test drives it with synthetic guests.
 */
export function productArtifactProblem(guest) {
	if (!guest || typeof guest !== 'object') {
		return 'stage 2 produced no lift artifact, so there is nothing to compare';
	}
	if (guest.liftAll !== true) {
		return `the artifact at ${guest.path || 'an unknown path'} was lifted without ${LIFT_ALL_FLAG}: ` +
			'that is the default reachability walk, not the product artifact ' +
			`${PRODUCT_LIFT_TOOL} emits for the page — a stage-3 PASS on it would not be about what a ` +
			'user boots';
	}
	return null;
}

/* THE GOAL'S FOUR, in the goal's order.  Each entry is one --argv/--label pair
 * for tools/x64lang/s5-four-commands.mjs (§5.1 of CHAIN_DOC), which runs the
 * same vector in the container (`/bin/busybox <argv...>`) and in the guest
 * (`['/bin/busybox', ...argv]`).  `argv` starts with `busybox` because that is
 * the vector execve sees; the gate's own `--argv` split keeps every segment
 * verbatim, so `echo hi` survives as one element.
 *
 * This list is the acceptance criterion, not a default: stage 3 passes all
 * four pairs on every run.  The plan §5.2 four (ls /, cat /etc/os-release,
 * uname -a, busybox --list) stay the gate's own default and are still one
 * direct call to that tool away (CHAIN_DOC §6.1). */
export const GOAL_CASES = [
	{ argv: ['busybox', 'echo', 'hello'], label: 'echo hello' },
	{ argv: ['busybox', '--list'], label: '--list' },
	{ argv: ['busybox', 'sh', '-c', 'echo hi'], label: "sh -c 'echo hi'" },
	{ argv: ['busybox', 'df', '-h'], label: 'df -h' },
];

/** The four `--argv`/`--label` pairs, in the goal's order, as argv for the gate. */
export function goalCaseFlags() {
	const out = [];
	for (const c of GOAL_CASES) out.push('--argv', c.argv.join(','), '--label', c.label);
	return out;
}

/* ------------------------------------------------------------------------ *
 * The §5.3.2 channel for the one goal row a byte comparison cannot decide.
 *
 * `df -h`'s native leg is the *container's* mount namespace (65 rows, 6023 B:
 * the docker overlay, the host's tmpfs, the daemon's bind mounts, statfs(2)
 * values of the host's disks) while the guest's / is the firmware's ImageFs and
 * its /proc/mounts honestly declares one `rootfs /` entry busybox skips (67 B
 * header).  The gate's explicit --argv rows are byte-only by design, so they
 * report FAIL forever; the row's verdict belongs to tools/x64lang/s5-df-columns.mjs
 * (§5.3.2: header byte-for-byte, value columns + row set excluded by name, the
 * reason printed).  These helpers keep both facts — the raw byte row and the
 * channel's §5.3.2 verdict — so a PASS can never be read as "byte-identical".
 * ------------------------------------------------------------------------ */
export const DF_CASE_LABEL = 'df -h';
export const DF_ROW_ARGV = ['busybox', 'df', '-h'];
export const DF_CHANNEL = 's5-df-columns';
export const DF_CHANNEL_TOOL = 'tools/x64lang/s5-df-columns.mjs';

/** Is this gate row the goal's `df -h` row?  Matched by argv, not by label, so
 * a renamed row cannot silently move the channel. */
export function isDfRow(row) {
	return !!(row && Array.isArray(row.argv) &&
		row.argv.join('\u0000') === DF_ROW_ARGV.join('\u0000'));
}

/**
 * The raw numbers for the df row, from the byte row stage 3 captured (falling
 * back to the channel's own capture when the raw row never ran).  Printed in
 * every outcome: the raw comparison is evidence, never hidden.
 */
export function dfChannelFacts(raw, channel = null) {
	const num = (v) => (typeof v === 'number' ? v : null);
	const rawNative = raw && raw.native ? num(raw.native.bytes) : null;
	const rawWasm = raw && raw.wasm ? num(raw.wasm.bytes) : null;
	const native = rawNative !== null ? rawNative : (channel ? num(channel.nativeBytes) : null);
	const wasm = rawWasm !== null ? rawWasm : (channel ? num(channel.wasmBytes) : null);
	const rawVerdict = raw && raw.verdict ? String(raw.verdict) : 'not run';
	const b = (v) => (v === null ? 'unknown' : `${v} B`);
	const identical = native !== null && wasm !== null && native === wasm;
	return {
		rawVerdict,
		nativeBytes: native,
		wasmBytes: wasm,
		rawText: `byte-only ${rawVerdict}: wasm ${b(wasm)} vs native ${b(native)}` +
			(identical ? ' (same length — the bytes themselves were compared)' : ''),
	};
}

/**
 * Classify one s5-df-columns run into the channel's own verdict record.  Pure:
 * the self-test drives it with synthetic rc/stdout/doc, and stage 3 feeds it the
 * real child's.  BLOCKED is "the channel could not decide", never a byte FAIL.
 * `doc` is the channel's --json record (absent exactly when it could not run).
 */
export function dfChannelOutcome({ rc = null, spawnError = null, timedOut = false, out = '', doc = null } = {}) {
	const text = Buffer.isBuffer(out) ? out.toString('utf8') : String(out || '');
	const empty = {
		tool: DF_CHANNEL, section: '§5.3.2', status: BLOCKED, note: null,
		rawBytesOk: null, viaExclusion: false, nativeBytes: null, wasmBytes: null, json: null,
	};
	const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
	const blockedLine = lines.find((s) => /^s5-df-columns:\s*BLOCKED\s*[—-]/.test(s)) || null;
	const lastLine = lines[lines.length - 1] || '';
	if (spawnError) return { ...empty, status: BLOCKED, note: `cannot spawn node: ${spawnError}` };
	if (timedOut) return { ...empty, status: BLOCKED, note: `the §5.3.2 channel timed out: ${lastLine || 'killed'}` };
	if (doc && (doc.verdict === PASS || doc.verdict === FAIL)) {
		const failing = (Array.isArray(doc.checks) ? doc.checks : []).filter((c) => c && !c.ok);
		return {
			...empty,
			status: doc.verdict,
			note: doc.note || (failing.length
				? failing.map((c) => `${c.rule}: ${c.detail}`).join('; ')
				: (doc.verdict === PASS ? 'PASS via §5.3.2' : 'the channel found a difference')),
			rawBytesOk: typeof doc.rawBytesIdentical === 'boolean' ? doc.rawBytesIdentical : null,
			viaExclusion: doc.viaExclusion === true,
			nativeBytes: doc.native && typeof doc.native.bytes === 'number' ? doc.native.bytes : null,
			wasmBytes: doc.wasm && typeof doc.wasm.bytes === 'number' ? doc.wasm.bytes : null,
			json: doc,
		};
	}
	if (blockedLine) {
		return {
			...empty, status: BLOCKED,
			note: blockedLine.replace(/^s5-df-columns:\s*BLOCKED\s*[—-]\s*/, ''),
		};
	}
	if (rc === 2) {
		return {
			...empty, status: BLOCKED,
			note: `s5-df-columns refused to run (exit 2 — environment/usage): ${lastLine || 'no message'}`,
		};
	}
	return {
		...empty, status: BLOCKED,
		note: `s5-df-columns exited ${rc === null ? 'without an exit code' : rc} without a verdict record: ` +
			(lastLine || 'no output'),
	};
}

/** One sentence for the df row: which channel decided it, and what the raw
 * comparison said.  Used by the stage summary and the both-facts block. */
export function dfChannelCause(channel, facts = null) {
	const raw = facts || dfChannelFacts(null, channel);
	if (!channel) return `no §5.3.2 channel result — ${raw.rawText}`;
	if (channel.status === PASS) {
		if (channel.rawBytesOk === true) {
			return `byte-for-byte PASS (raw bytes identical), confirmed by ${DF_CHANNEL}; ${raw.rawText}`;
		}
		return `PASS via §5.3.2 — decided by ${DF_CHANNEL} (header identical; ${raw.rawText}; ` +
			`value columns + row set excluded by §5.3.2)`;
	}
	if (channel.status === BLOCKED) {
		return `BLOCKED by ${DF_CHANNEL} (§5.3.2): ${channel.note || 'the channel could not decide'}; ${raw.rawText}`;
	}
	return `FAIL by ${DF_CHANNEL} (§5.3.2): ${channel.note || 'a compared fact differs'}; ${raw.rawText}`;
}

/**
 * The goal's one-line cause for a sub-row: the gate's own note when it has one
 * (it already derives the trap address / -ENOSYS sentence), else the failing
 * check read structurally.  A byte-length difference is named as such — `67 B
 * vs 6023 B` is the fact, "FAIL" is only its label.  Never a bare count.
 */
export function goalRowCause(row) {
	if (!row) return 'no row from s5-four-commands';
	if (row.verdict === BLOCKED) {
		return String(row.note || 'the guest did not run, so nothing was compared');
	}
	const failing = (Array.isArray(row.checks) ? row.checks : []).find((k) => k && !k.ok) || null;
	if (failing && failing.rule === 'merged-write-order') {
		const native = row.native && typeof row.native.bytes === 'number' ? `${row.native.bytes} B` : 'unknown';
		const wasm = row.wasm && typeof row.wasm.bytes === 'number' ? `${row.wasm.bytes} B` : 'no output';
		return `byte mismatch: wasm ${wasm} vs native ${native}`;
	}
	if (failing && failing.detail) return String(failing.detail);
	if (row.note) return String(row.note);
	return 'the comparison did not pass';
}

/**
 * Stage 3's verdict from the gate's case rows, without trusting the gate's
 * summary counts: PASS only when every deciding row PASSes; BLOCKED when a row
 * is BLOCKED (nothing was compared there) and FAIL when a row ran and did not
 * match.  A BLOCKED row is never PASS-by-omission, and the reason always names
 * the row and its cause, never just `N/M`.
 *
 * `channel` is the §5.3.2 result for the `df -h` row.  When it is supplied, it —
 * not the gate's raw byte row — decides that row: a raw FAIL + channel PASS is
 * a PASS marked via-exclusion, a channel FAIL is a FAIL and a channel BLOCKED is
 * a BLOCKED, each naming the channel as the decider and keeping the raw byte
 * numbers.  Without it the raw rows decide as before (the gate called directly
 * keeps its byte-only contract).
 */
export function goalStageVerdict(cases, image = DEFAULT_IMAGE, channel = null) {
	const rows = Array.isArray(cases) ? cases : [];
	if (!rows.length) {
		return { status: BLOCKED, rows: [], reason: 's5-four-commands returned no case rows: nothing was compared' };
	}
	const decisions = rows.map((c) => {
		if (channel && isDfRow(c)) {
			const facts = dfChannelFacts(c, channel);
			return {
				row: c, df: true, status: channel.status,
				cause: dfChannelCause(channel, facts), rawVerdict: c.verdict, facts,
				viaExclusion: channel.viaExclusion === true,
			};
		}
		return {
			row: c, df: false, status: c ? c.verdict : BLOCKED, cause: goalRowCause(c),
			rawVerdict: c ? c.verdict : null, facts: null, viaExclusion: false,
		};
	});
	/* The channel is the df row's decider even if the gate returned no df row
	 * (a wiring defect goalCaseMismatch already refuses; this keeps the stage
	 * from silently downgrading to a byte verdict). */
	if (channel && !rows.some(isDfRow)) {
		const facts = dfChannelFacts(null, channel);
		decisions.push({
			row: { command: DF_CASE_LABEL, argv: DF_ROW_ARGV.slice() }, df: true,
			status: channel.status, cause: dfChannelCause(channel, facts), rawVerdict: null,
			facts, viaExclusion: channel.viaExclusion === true,
		});
	}
	const passed = decisions.filter((d) => d.status === PASS);
	const blocked = decisions.filter((d) => d.status === BLOCKED);
	const failed = decisions.filter((d) => d.status !== PASS && d.status !== BLOCKED);
	const name = (d) => `${d.row.command || d.row.id || '?'} (${d.cause})`;
	/* Even when a *different* row is the wall, the summary says which channel
	 * decided df — its PASS must not be read as a byte comparison. */
	const dfNote = channel && decisions.some((d) => d.df && d.status === PASS)
		? `; ${DF_CASE_LABEL}: PASS via §5.3.2 (decided by ${DF_CHANNEL}; the raw byte row is printed, not counted)`
		: '';
	if (blocked.length) {
		return {
			status: BLOCKED, rows: decisions,
			reason: `${passed.length}/${decisions.length} PASS, ${blocked.length} BLOCKED` +
				(failed.length ? `, ${failed.length} FAIL` : '') + ': ' +
				blocked.map(name).join('; ') +
				(failed.length ? `; also FAIL ${failed.map(name).join('; ')}` : '') + dfNote +
				' — a BLOCKED row means the comparison never happened, which is a wall, not a byte mismatch',
		};
	}
	if (failed.length) {
		return {
			status: FAIL, rows: decisions,
			reason: `${passed.length}/${decisions.length} PASS, ${failed.length} FAIL: ` +
				`${failed.map(name).join('; ')}${dfNote}`,
		};
	}
	if (channel) {
		const plain = decisions.filter((d) => !d.df).map((d) => d.row.command || d.row.id);
		const df = decisions.find((d) => d.df) || null;
		const parts = [];
		if (plain.length) {
			parts.push(`${plain.length}/${rows.length} PASS byte-for-byte vs ${image} (${plain.join(', ')})`);
		}
		if (df) parts.push(`${DF_CASE_LABEL} ${df.cause}`);
		return { status: PASS, rows: decisions, reason: parts.join('; ') };
	}
	return {
		status: PASS, rows: decisions,
		reason: `${rows.length}/${rows.length} PASS byte-for-byte vs ${image} ` +
			`(${rows.map((c) => c.command || c.id).join(', ')})`,
	};
}

/**
 * Stage 4's native reference: stage 3's row for the argv stage 4 boots
 * (`/bin/busybox --list`), matched by vector rather than by id.  The goal's four
 * are explicit `--argv` rows (ids argv-1..argv-n), so the plan's `busybox-list`
 * id is not present any more; matching the vector keeps the page boot compared
 * against Docker bytes instead of quietly losing its reference.
 */
export function listReferenceCase(cases) {
	const want = ['busybox', '--list'].join('\u0000');
	return (Array.isArray(cases) ? cases : []).find((c) => c && c.native &&
		Array.isArray(c.argv) && c.argv.join('\u0000') === want) || null;
}

/**
 * null when the gate really ran the goal's four, else the sentence naming which
 * row diverged.  A green verdict on a different case set is exactly the gap this
 * stage closes, so the wiring is checked, not assumed.
 */
export function goalCaseMismatch(cases) {
	const rows = Array.isArray(cases) ? cases : [];
	if (rows.length !== GOAL_CASES.length) {
		return `expected the goal's ${GOAL_CASES.length} --argv rows, the gate returned ${rows.length}`;
	}
	for (let i = 0; i < GOAL_CASES.length; i += 1) {
		const got = rows[i] || {};
		const want = GOAL_CASES[i];
		const argv = Array.isArray(got.argv) ? got.argv : null;
		if (!argv || argv.length !== want.argv.length ||
			argv.some((a, k) => a !== want.argv[k])) {
			return `row ${i + 1} ran ${JSON.stringify(got.argv)}${got.command ? ` (${got.command})` : ''} ` +
				`instead of ${JSON.stringify(want.argv)} (${want.label})`;
		}
	}
	return null;
}


const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

/* The five verdict rows, in order.  Keep the ids stable: --json and the
 * self-test both key off them. */
export const ROWS = [
	{ id: '1', name: 'rootfs identity', proves: 'the container\'s /bin/busybox and libc are the image\'s own bytes' },
	{ id: '1b', name: 'source-built guard', proves: 'the pair is the image\'s stripped dynamic ELF, not a source build' },
	{ id: '2', name: 'lift', proves: 'x64lang lifts the real pair with --lift-all (the product path tools/x64-docker-guest.mjs uses) and refused=0 / unsupported_insns=0' },
	{ id: '3', name: 'four commands', proves: 'the goal\'s four commands (echo hello / --list / sh -c \'echo hi\' / df -h) match Docker byte for byte' },
	{ id: '4', name: 'page boot', proves: 'the /2 container boots through ImageFs + createRuntime and runs' },
];

const PASS = 'PASS';
const FAIL = 'FAIL';
const BLOCKED = 'BLOCKED';

const USAGE =
	`usage: node tools/x64lang/goal-acceptance.mjs [--image <ref>] [--x64lang <bin>]\n` +
	`         [--firmware <container>] [--work <dir>] [--clean] [--json <file>]\n` +
	`         [--dry-run | --self-test] [--timeout-ms <n>] [--full-output] [--verbose]\n`;

/** A usage/environment error that ends the run (exit 2). */
class Fail extends Error {
	constructor(message, code = EXIT_USAGE) {
		super(message);
		this.code = code;
	}
}

/** A stage that could not run: BLOCKED, never a silent skip. */
class Blocked extends Error {
	constructor(message) {
		super(message);
		this.name = 'Blocked';
	}
}

/** A stage that ran and whose assertion is false: FAIL. */
class StageFailure extends Error {}

/* ------------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------------ */
export function parseArgs(argv) {
	const opts = {
		image: DEFAULT_IMAGE,
		x64lang: null,
		firmware: null,
		work: null,
		clean: false,
		json: null,
		dryRun: false,
		selfTest: false,
		timeoutMs: 900000,
		fullOutput: false,
		verbose: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const need = () => {
			if (i + 1 >= argv.length) throw new Fail(`${a} needs a value\n${USAGE}`);
			i += 1;
			return argv[i];
		};
		switch (a) {
			case '--image': opts.image = need(); break;
			case '--x64lang': opts.x64lang = path.resolve(need()); break;
			case '--firmware': opts.firmware = path.resolve(need()); break;
			case '--work': opts.work = path.resolve(need()); break;
			case '--clean': opts.clean = true; break;
			case '--json': opts.json = path.resolve(need()); break;
			case '--dry-run': opts.dryRun = true; break;
			case '--self-test': opts.selfTest = true; break;
			case '--timeout-ms': {
				const n = Number(need());
				if (!Number.isFinite(n) || n <= 0) throw new Fail(`--timeout-ms needs a positive number\n${USAGE}`);
				opts.timeoutMs = Math.floor(n);
				break;
			}
			case '--full-output': opts.fullOutput = true; break;
			case '--verbose': opts.verbose = true; break;
			case '-h': case '--help': opts.help = true; break;
			default: throw new Fail(`unknown argument ${a}\n${USAGE}`);
		}
	}
	if (opts.selfTest && opts.dryRun) throw new Fail(`--self-test and --dry-run are exclusive\n${USAGE}`);
	if (!/^[A-Za-z0-9_.:/@-]+$/.test(opts.image)) {
		throw new Fail(`--image ${JSON.stringify(opts.image)} is not an image reference\n${USAGE}`);
	}
	return opts;
}

/** The lifter: --x64lang > $X64LANG_BIN > <repo>/build/x64lang (repo-relative). */
export function resolveX64lang(opts, env = process.env) {
	return opts.x64lang || (env.X64LANG_BIN ? path.resolve(env.X64LANG_BIN) : DEFAULT_X64LANG);
}

/* Why a resolved lifter cannot be used: one sentence naming the exact path that
 * was tried and every way to supply a good one.  Stages 2 and 4 and --dry-run
 * all go through these, so the BLOCKED row reads the same wherever it is hit. */
export function lifterMissingReason(bin) {
	return `x64lang is not at ${bin} — pass --x64lang <bin>, set X64LANG_BIN, or build the ` +
		`chain of ${CHAIN_DOC} §2 (it lands at ${DEFAULT_X64LANG})`;
}

export function lifterNotExecutableReason(bin) {
	return `x64lang at ${bin} is not executable — \`chmod +x ${bin}\`, pass --x64lang <bin>, ` +
		'or set X64LANG_BIN';
}

/**
 * null when `bin` is a usable lifter, else the BLOCKED reason.  The two probes
 * are injectable so --self-test can pin both branches with no artifact on disk.
 */
export function lifterProblem(bin, probes = {}) {
	const exists = probes.exists || ((p) => fs.existsSync(p));
	const executable = probes.executable ||
		((p) => fs.accessSync(p, fs.constants.X_OK));
	if (!exists(bin)) return lifterMissingReason(bin);
	try {
		executable(bin);
	} catch {
		return lifterNotExecutableReason(bin);
	}
	return null;
}

/** Throws the BLOCKED (not a bare Error) a stage records for an unusable lifter. */
export function assertLifter(bin) {
	const why = lifterProblem(bin);
	if (why) throw new Blocked(why);
}

/** `alpine:3.22` -> `alpine_3.22`, so the work dir is stable across runs. */
export function workDirFor(opts) {
	if (opts.work) return opts.work;
	return path.join(DEFAULT_WORK_ROOT, String(opts.image).replace(/[^A-Za-z0-9_.-]+/g, '_'));
}

/* ------------------------------------------------------------------------ *
 * Stage machinery: the five rows, recorded even when a later stage dies.
 * ------------------------------------------------------------------------ */
export function makeRows() {
	return ROWS.map((r) => ({ id: r.id, name: r.name, status: null, reason: null }));
}

/** Record one stage's outcome. Always returns the row it wrote. */
export function recordOutcome(rows, id, status, reason) {
	const row = rows.find((r) => r.id === id);
	if (!row) throw new Fail(`internal: no verdict row ${JSON.stringify(id)}`);
	if (![PASS, FAIL, BLOCKED].includes(status)) throw new Fail(`internal: bad status ${JSON.stringify(status)}`);
	row.status = status;
	row.reason = oneLine(reason);
	return row;
}

/** A row that no stage recorded did not run: BLOCKED, with the reason. */
export function finaliseRows(rows, reason = 'the stage did not run') {
	for (const row of rows) {
		if (row.status === null) recordOutcome(rows, row.id, BLOCKED, reason);
	}
	return rows;
}

/** 0 only if every row PASSed; a missing row is never PASS. */
export function exitCodeFor(rows) {
	if (!rows.length) return EXIT_FAIL;
	return rows.every((r) => r.status === PASS) ? EXIT_OK : EXIT_FAIL;
}

export function tallyRows(rows) {
	const out = { pass: 0, fail: 0, blocked: 0, total: rows.length };
	for (const r of rows) {
		if (r.status === PASS) out.pass += 1;
		else if (r.status === BLOCKED) out.blocked += 1;
		else out.fail += 1;
	}
	return out;
}

/** The verdict block: one line per row, then the exit-code sentence. */
export function renderVerdict(rows) {
	const lines = ['', `${TOOL}: verdict — five rows, exit 0 only if all PASS`];
	const width = Math.max(...rows.map((r) => r.id.length));
	const nameWidth = Math.max(...rows.map((r) => r.name.length));
	for (const r of rows) {
		lines.push(`  ${r.id.padEnd(width)}  ${r.name.padEnd(nameWidth)}  ` +
			`${String(r.status || BLOCKED).padEnd(7)}  ${r.reason || 'the stage did not run'}`);
	}
	const t = tallyRows(rows);
	const code = exitCodeFor(rows);
	lines.push(code === EXIT_OK
		? `${TOOL}: exit 0 — ${t.total}/${t.total} PASS: the goal is proven`
		: `${TOOL}: exit 1 — ${t.pass}/${t.total} PASS, ${t.fail} FAIL, ${t.blocked} BLOCKED: the goal is not proven`);
	return lines.join('\n');
}

function oneLine(s) {
	return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------------ *
 * Shell quoting / child processes
 * ------------------------------------------------------------------------ */
export function shellQuote(s) {
	return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function commandText(cmd, args) {
	return [cmd, ...args].map(shellQuote).join(' ');
}

/** Run a child, capture both pipes, never leave one running. */
export function spawnCapture(cmd, args, { timeoutMs = 900000, cwd = REPO, env = process.env, input } = {}) {
	return new Promise((resolve) => {
		const started = Date.now();
		let child;
		try {
			child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
		} catch (err) {
			resolve({ spawnError: String((err && err.message) || err), out: Buffer.alloc(0), err: Buffer.alloc(0), rc: null, timedOut: false, ms: 0 });
			return;
		}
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
			resolve({ spawnError: String((e && e.message) || e), out: Buffer.concat(out), err: Buffer.concat(err), rc: null, timedOut, ms: Date.now() - started });
		});
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			resolve({ rc: code, signal, timedOut, out: Buffer.concat(out), err: Buffer.concat(err), ms: Date.now() - started });
		});
		if (input !== undefined) child.stdin.end(input);
		else child.stdin.end();
	});
}

/** Run a child whose stdout/stderr belong to the user (s5's verdict table). */
function spawnInherit(cmd, args, { timeoutMs = 900000, cwd = REPO, env = process.env } = {}) {
	return new Promise((resolve) => {
		const started = Date.now();
		let child;
		try {
			child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
		} catch (err) {
			resolve({ spawnError: String((err && err.message) || err), rc: null, timedOut: false, ms: 0 });
			return;
		}
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
		child.on('error', (e) => {
			clearTimeout(timer);
			resolve({ spawnError: String((e && e.message) || e), rc: null, timedOut, ms: Date.now() - started });
		});
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			resolve({ rc: code, signal, timedOut, ms: Date.now() - started });
		});
	});
}

function firstLine(buf) {
	return String(buf || '').split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
}

export function sha256(buf) {
	return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(file) {
	const hash = createHash('sha256');
	const fd = fs.openSync(file, 'r');
	try {
		const buf = Buffer.allocUnsafe(1 << 20);
		let n;
		while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest('hex');
}

/* ------------------------------------------------------------------------ *
 * ELF facts — the parser the source-built guard stands on.
 *
 * Section names answer "was this built in a source tree?" (DWARF, .symtab,
 * .comment); the dynamic segment answers "linked against which libc?"
 * (DT_NEEDED/DT_SONAME, read through DT_STRTAB so a file with no section
 * headers still classifies).  Everything is bounds-checked: a truncated or
 * hand-made file is a refusal, never a throw.
 * ------------------------------------------------------------------------ */
const ELF_TYPE = { 1: 'ET_REL', 2: 'ET_EXEC', 3: 'ET_DYN', 4: 'ET_CORE' };
const ELF_MACHINE = { 3: 'i386', 62: 'x86-64', 183: 'aarch64', 243: 'riscv64' };
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const PT_NOTE = 4;
const SHT_NOTE = 7;
const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
const DT_SONAME = 14;
const NT_GNU_BUILD_ID = 3;

function cstr(buf, off, cap = 4096) {
	if (off < 0 || off >= buf.length) return '';
	let end = off;
	const limit = Math.min(buf.length, off + cap);
	while (end < limit && buf[end] !== 0) end += 1;
	return Buffer.from(buf.subarray(off, end)).toString('latin1');
}

function hexBytes(buf, off, n) {
	return [...buf.subarray(off, Math.min(buf.length, off + n))]
		.map((x) => x.toString(16).padStart(2, '0')).join(' ');
}

/**
 * Parse the facts the guard and the report need out of an ELF64 LE image.
 * Returns `{ ok:true, … }` or `{ ok:false, why }` — never throws.
 */
export function readElfFacts(bytes) {
	const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const bad = (why) => ({ ok: false, why, bytes: b.length });
	try {
		if (b.length < 64) return bad(`not an ELF: ${b.length} B is shorter than the 64-byte ELF64 header`);
		if (!(b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46)) {
			return bad(`not an ELF: magic ${hexBytes(b, 0, 4)} (expected 7f 45 4c 46)`);
		}
		if (b[4] !== 2) return bad(`ELF class ${b[4]} (expected 2 = ELF64)`);
		if (b[5] !== 1) return bad(`ELF data encoding ${b[5]} (expected 1 = little endian)`);
		const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
		const u16 = (o) => dv.getUint16(o, true);
		const u32 = (o) => dv.getUint32(o, true);
		const u64 = (o) => Number(dv.getBigUint64(o, true));
		const type = u16(16);
		const machine = u16(18);
		const phoff = u64(32);
		const shoff = u64(40);
		const phentsize = u16(54);
		const phnum = u16(56);
		const shentsize = u16(58);
		const shnum = u16(60);
		const shstrndx = u16(62);

		const phdrs = [];
		for (let i = 0; i < phnum; i += 1) {
			const o = phoff + i * phentsize;
			if (o + 56 > b.length) return bad(`program header ${i} runs past the end of the file`);
			phdrs.push({
				type: u32(o),
				offset: u64(o + 8),
				vaddr: u64(o + 16),
				filesz: u64(o + 32),
				memsz: u64(o + 40),
			});
		}

		/* vaddr -> file offset through PT_LOAD (the dynamic string table is
		 * addressed by vaddr, not by section offset). */
		const vaddrToOffset = (vaddr, size) => {
			for (const p of phdrs) {
				if (p.type !== PT_LOAD) continue;
				if (vaddr >= p.vaddr && vaddr + size <= p.vaddr + p.filesz) {
					return p.offset + (vaddr - p.vaddr);
				}
			}
			return -1;
		};

		let interp = null;
		const dynamic = [];
		for (const p of phdrs) {
			if (p.type === PT_INTERP) {
				if (p.offset + p.filesz > b.length) return bad('PT_INTERP runs past the end of the file');
				interp = cstr(b, p.offset, p.filesz).trim();
			}
			if (p.type === PT_DYNAMIC) {
				if (p.offset + p.filesz > b.length) return bad('PT_DYNAMIC runs past the end of the file');
				for (let o = p.offset; o + 16 <= p.offset + p.filesz; o += 16) {
					const tag = Number(dv.getBigInt64(o, true));
					const val = u64(o + 8);
					if (tag === DT_NULL) break;
					dynamic.push({ tag, val });
				}
			}
		}

		let strtab = -1;
		let strsz = 0;
		for (const d of dynamic) {
			if (d.tag === DT_STRTAB) strtab = vaddrToOffset(d.val, 1);
			else if (d.tag === DT_STRSZ) strsz = d.val;
		}
		const needed = [];
		let soname = null;
		let runpath = null;
		if (strtab >= 0) {
			for (const d of dynamic) {
				if (d.tag === DT_NEEDED) needed.push(cstr(b, strtab + d.val));
				else if (d.tag === DT_SONAME) soname = cstr(b, strtab + d.val);
				else if (d.tag === 29 /* DT_RUNPATH */ || d.tag === 15 /* DT_RPATH */) runpath = cstr(b, strtab + d.val);
			}
		}

		/* Section names: the source-build signature.  A file with no section
		 * headers (e_shoff 0) still classifies; it simply carries no evidence
		 * either way, which the guard treats as "nothing to refuse". */
		const sections = [];
		let shstr = null;
		if (shoff > 0 && shnum > 0 && shstrndx < shnum && shstrndx !== 0xffff) {
			const so = shoff + shstrndx * shentsize;
			if (so + 64 <= b.length) {
				const off = u64(so + 24);
				const size = u64(so + 32);
				if (off + size <= b.length) shstr = { off, size };
			}
		}
		if (shstr) {
			for (let i = 0; i < shnum; i += 1) {
				const o = shoff + i * shentsize;
				if (o + 64 > b.length) break;
				sections.push({
					name: cstr(b, shstr.off + u32(o), shstr.size),
					type: u32(o + 4),
					offset: u64(o + 24),
					size: u64(o + 32),
				});
			}
		}
		const sectionNames = sections.map((s) => s.name).filter(Boolean);
		const debugSections = sectionNames.filter((n) => n.startsWith('.debug_'));
		const hasSymtab = sectionNames.includes('.symtab');
		const debuglink = sectionNames.includes('.gnu_debuglink');

		/* .comment: a compiler string, when the linker kept one. */
		let comment = null;
		const commentSec = sections.find((s) => s.name === '.comment');
		if (commentSec && commentSec.offset + commentSec.size <= b.length) {
			const text = Buffer.from(b.subarray(commentSec.offset, commentSec.offset + commentSec.size))
				.toString('latin1').split('\0').map((s) => s.trim()).filter(Boolean);
			if (text.length) comment = text.slice(0, 3).join(' / ');
		}

		/* Build id: NT_GNU_BUILD_ID in any SHT_NOTE (or PT_NOTE) chunk. */
		let buildId = null;
		const noteRegions = [];
		for (const s of sections) if (s.type === SHT_NOTE) noteRegions.push([s.offset, s.size]);
		if (!noteRegions.length) for (const p of phdrs) if (p.type === PT_NOTE) noteRegions.push([p.offset, p.filesz]);
		for (const [off, size] of noteRegions) {
			let o = off;
			const end = Math.min(b.length, off + size);
			while (o + 12 <= end) {
				const namesz = u32(o);
				const descsz = u32(o + 4);
				const ntype = u32(o + 8);
				const nameAt = o + 12;
				const descAt = nameAt + ((namesz + 3) & ~3);
				if (descAt + descsz > end) break;
				const name = Buffer.from(b.subarray(nameAt, nameAt + Math.max(0, namesz - 1))).toString('latin1');
				if (name === 'GNU' && ntype === NT_GNU_BUILD_ID && descsz > 0) {
					buildId = Buffer.from(b.subarray(descAt, descAt + descsz)).toString('hex');
				}
				o = descAt + ((descsz + 3) & ~3);
			}
		}

		return {
			ok: true,
			bytes: b.length,
			classBits: 64,
			endian: 'little',
			type,
			typeName: ELF_TYPE[type] || `type ${type}`,
			machine,
			machineName: ELF_MACHINE[machine] || `machine ${machine}`,
			interp,
			needed,
			soname,
			runpath,
			sections: sectionNames,
			shnum: sectionNames.length,
			debugSections,
			hasSymtab,
			debuglink,
			comment,
			buildId,
			phnum: phdrs.length,
		};
	} catch (err) {
		return bad(`cannot parse the ELF (${String((err && err.message) || err).split('\n')[0]})`);
	}
}

/** `libc.musl-x86_64.so.1`, `libc.musl-aarch64.so.1`, … */
export function isMuslLibcName(name) {
	return /^libc\.musl-[A-Za-z0-9_]+\.so(\.\d+)*$/.test(String(name || ''));
}

/** The musl program interpreter the image's busybox names. */
export function isMuslInterp(interp) {
	return /^(\/usr)?\/lib\/ld-musl-[A-Za-z0-9_]+\.so\.1$/.test(String(interp || ''));
}

/* The markers that make a directory a build tree instead of a rootfs. */
export const SOURCE_TREE_MARKERS = [
	'Makefile', 'makefile', 'GNUmakefile', 'Kbuild', 'CMakeLists.txt', 'meson.build',
	'configure', 'configure.ac', 'package.json', 'Cargo.toml', 'go.mod',
	'setup.py', 'pyproject.toml', '.git', 'src', 'include',
];

/**
 * Is this top level a source tree rather than a rootfs?  One marker plus no
 * /etc/os-release is a source tree; two markers are a source tree whatever
 * else is there.  A rootfs has /bin /etc /lib and never a Makefile at /.
 */
export function looksLikeSourceTree(names, { hasOsRelease = false } = {}) {
	const set = new Set((names || []).map((n) => String(n).replace(/^\/+/, '').split('/')[0]));
	const hits = SOURCE_TREE_MARKERS.filter((m) => set.has(m));
	const sourceTree = hits.length >= 2 || (hits.length >= 1 && !hasOsRelease);
	return { sourceTree, hits, hasOsRelease };
}

/**
 * The guard itself: every reason the goal's "from the image, not from source"
 * can be violated, in one place.  `expected` (optional) carries the sha256 the
 * image reported for each file, so a byte difference is named with both hashes.
 *
 * Returns `{ ok, problems, notes }`; `problems` non-empty is a FAIL.
 */
export function guardPair(busyboxBytes, libcBytes, expected = {}) {
	const problems = [];
	const notes = [];
	const bb = readElfFacts(busyboxBytes);
	const lib = readElfFacts(libcBytes);

	if (!bb.ok) problems.push(`/bin/busybox: ${bb.why}`);
	else {
		if (bb.machine !== 62) problems.push(`/bin/busybox: ${bb.machineName}, not x86-64`);
		if (bb.type !== 2 && bb.type !== 3) problems.push(`/bin/busybox: ${bb.typeName}, not an executable`);
		if (!bb.interp) {
			problems.push('/bin/busybox: no PT_INTERP — a static ELF is the probe fixture, not the ' +
				`image's dynamically linked busybox (this goal lifts ${'/bin/busybox'} + libc)`);
		} else if (!isMuslInterp(bb.interp)) {
			problems.push(`/bin/busybox: interpreter ${bb.interp} is not the image's musl loader ` +
				`(a glibc interpreter is a different libc: the runtime has none)`);
		}
		if (!bb.needed.some((n) => isMuslLibcName(n))) {
			problems.push(`/bin/busybox: DT_NEEDED ${JSON.stringify(bb.needed)} has no libc.musl-* ` +
				`(glibc libc.so.6 needs a glibc loader) — not the image's binary`);
		}
		if (bb.debugSections.length) {
			problems.push(`/bin/busybox: carries DWARF (${bb.debugSections.slice(0, 3).join(', ')}` +
				`${bb.debugSections.length > 3 ? ', …' : ''}) — the image ships stripped; this is a ` +
				'source build');
		}
		if (bb.hasSymtab) problems.push('/bin/busybox: full .symtab present — the image ships stripped; ' +
			'this is a locally linked binary');
		if (bb.buildId) notes.push(`build-id ${bb.buildId}`);
		if (bb.comment) notes.push(`.comment ${JSON.stringify(bb.comment)}`);
	}

	if (!lib.ok) problems.push(`/lib/libc.musl-x86_64.so.1: ${lib.why}`);
	else {
		if (lib.machine !== 62) problems.push(`/lib/libc.musl-x86_64.so.1: ${lib.machineName}, not x86-64`);
		if (lib.type !== 3) problems.push(`/lib/libc.musl-x86_64.so.1: ${lib.typeName}, not a shared object`);
		if (!isMuslLibcName(lib.soname)) {
			problems.push(`/lib/libc.musl-x86_64.so.1: DT_SONAME ${JSON.stringify(lib.soname)} is not ` +
				'libc.musl-* — a different libc was installed under this name');
		}
		if (lib.debugSections.length) problems.push('/lib/libc.musl-x86_64.so.1: carries DWARF — ' +
			'not the image\'s stripped libc');
		if (lib.hasSymtab) problems.push('/lib/libc.musl-x86_64.so.1: full .symtab present — ' +
			'not the image\'s stripped libc');
		if (lib.soname) notes.push(`libc SONAME ${lib.soname}`);
		if (lib.debuglink) notes.push('.gnu_debuglink (a packaged binary, debug split out)');
	}

	if (expected.busyboxSha256 && bb.ok && expected.busyboxSha256 !== expected.actualBusyboxSha256) {
		problems.push(`/bin/busybox sha256 ${expected.actualBusyboxSha256.slice(0, 16)}… does not equal ` +
			`the image's own ${expected.busyboxSha256.slice(0, 16)}…`);
	}

	return { ok: problems.length === 0, problems, notes, busybox: bb, libc: lib };
}

/** One line describing an ELF's facts, for the log. */
export function formatFacts(facts, label = 'elf') {
	if (!facts || !facts.ok) return `${label}: NOT AN ELF (${facts ? facts.why : 'not read'})`;
	const bits = [
		`ELF${facts.classBits} ${facts.machineName}`,
		facts.typeName,
		facts.interp ? `interp ${facts.interp}` : (facts.soname ? 'DSO (no PT_INTERP)' : 'static (no PT_INTERP)'),
		`NEEDED [${facts.needed.join(' ') || 'none'}]`,
		facts.soname ? `SONAME ${facts.soname}` : null,
		facts.buildId ? `build-id ${facts.buildId.slice(0, 8)}…` : 'no build-id',
		facts.hasSymtab ? '.symtab' : 'stripped',
		`${facts.shnum} sections`,
		facts.debugSections.length ? `${facts.debugSections.length} .debug_*` : 'no .debug_*',
	].filter(Boolean);
	return `${label}: ${bits.join(', ')}`;
}

/* ------------------------------------------------------------------------ *
 * Container helpers: reuse the page's own parser, never a second one.
 * ------------------------------------------------------------------------ */
async function importEsm(file, what) {
	try {
		return await import(pathToFileURL(file).href);
	} catch (err) {
		throw new Blocked(`${what || path.relative(REPO, file)} is not loadable: ` +
			String((err && err.message) || err).split('\n')[0]);
	}
}

/** Read a `.c6img.gz` (or an already inflated container) and parse it. */
export async function parseContainerFile(file) {
	const firmware = await importEsm(path.join(BASE, 'web', 'image-firmware.mjs'), 'web/x64-alpine/web/image-firmware.mjs');
	const raw = fs.readFileSync(file);
	const bytes = raw.length > 1 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
	const parsed = firmware.parseFirmwareContainerAny(bytes);
	return {
		bytes: raw.length,
		containerBytes: bytes.length,
		manifest: parsed.manifest,
		blob: parsed.blob,
		modules: parsed.modules || null,
		modulesBlob: parsed.modulesBlob || null,
		format: parsed.manifest.format,
		firmware,
	};
}

/** Container entries as a path -> entry map (the page's own table). */
export function entryMap(manifest) {
	const map = new Map();
	for (const e of (manifest && manifest.entries) || []) map.set(String(e.path), e);
	return map;
}

/** Follow symlinks inside the container's own table (never on the host). */
export function containerReadFile(parsed, guestPath, depth = 0) {
	const map = entryMap(parsed.manifest);
	const walk = (p, d) => {
		const e = map.get(p);
		if (!e || d > 8) return null;
		if (e.kind === 'file') {
			if (e.hardlink) return walk(e.hardlink, d + 1);
			const off = Number(e.offset || 0);
			return Buffer.from(parsed.blob.subarray(off, off + Number(e.bytes || 0)));
		}
		if (e.kind === 'symlink' && e.target) {
			const abs = e.target.startsWith('/')
				? path.posix.normalize(e.target)
				: path.posix.normalize(path.posix.join(path.posix.dirname(p), e.target));
			return walk(abs, d + 1);
		}
		return null;
	};
	return walk(guestPath, depth);
}

/**
 * Does the container carry the pair the goal lifts?  (Pure; self-tested.)
 *
 * Path, not kind: alpine's /lib/libc.musl-x86_64.so.1 is a *symlink* to
 * /lib/ld-musl-x86_64.so.1 (musl's libc IS its loader), so requiring
 * `kind === 'file'` would refuse the real image.  What matters is that the
 * path resolves to bytes inside the container's own table.
 */
export function checkContainerPair(parsed) {
	const map = entryMap(parsed.manifest);
	const problems = [];
	const entry = (p) => map.get(p) || null;
	const resolves = (p) => {
		const b = containerReadFile(parsed, p);
		return !!b && b.length > 0;
	};
	const bb = entry('/bin/busybox');
	if (!bb) problems.push('/bin/busybox is absent from the container');
	else if (!resolves('/bin/busybox')) problems.push('/bin/busybox resolves to no bytes');
	const lib = entry('/lib/libc.musl-x86_64.so.1');
	if (!lib) problems.push('/lib/libc.musl-x86_64.so.1 is absent from the container');
	else if (!resolves('/lib/libc.musl-x86_64.so.1')) problems.push('/lib/libc.musl-x86_64.so.1 resolves to no bytes');
	const ld = entry('/lib/ld-musl-x86_64.so.1');
	return {
		ok: problems.length === 0,
		problems,
		busybox: bb,
		libc: lib,
		interp: ld ? { kind: ld.kind, target: ld.target || null } : null,
		entries: (parsed.manifest.entries || []).length,
		blobBytes: parsed.blob ? parsed.blob.length : 0,
	};
}

/**
 * Write the container's rootfs to `dest` so `x64lang <dest>/bin/busybox` is a
 * real path a human can re-run by hand.  Bytes come out of the container blob
 * (already proven equal to the image's); nothing is rewritten or stripped.
 */
export function materialiseRootfs(parsed, dest) {
	fs.rmSync(dest, { recursive: true, force: true });
	fs.mkdirSync(dest, { recursive: true });
	const hardlinks = [];
	for (const e of parsed.manifest.entries || []) {
		const target = e.path === '/' ? dest : path.join(dest, String(e.path).replace(/^\/+/, ''));
		if (e.kind === 'dir') {
			fs.mkdirSync(target, { recursive: true });
		} else if (e.kind === 'symlink') {
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.rmSync(target, { force: true });
			fs.symlinkSync(e.target, target);
		} else if (e.kind === 'file') {
			fs.mkdirSync(path.dirname(target), { recursive: true });
			if (e.hardlink) {
				hardlinks.push([path.join(dest, String(e.hardlink).replace(/^\/+/, '')), target]);
				continue;
			}
			const off = Number(e.offset || 0);
			const len = Number(e.bytes || 0);
			fs.writeFileSync(target, parsed.blob.subarray(off, off + len));
			fs.chmodSync(target, Number(e.mode || 0o644) & 0o7777);
		}
	}
	for (const [from, to] of hardlinks) {
		try {
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.linkSync(from, to);
		} catch {
			fs.copyFileSync(from, to);
		}
	}
	return dest;
}

/* ------------------------------------------------------------------------ *
 * x64lang output parsers — the numbers the report quotes come from the
 * lifter's own lines, never from a constant here.
 * ------------------------------------------------------------------------ */
const STATS_RE = /^x64lang: stats .*?unsupported_insns=(\d+)/;
const STATS_BYTES_RE = /^x64lang: stats .*?\bbytes=(\d+)/;
const STATS_REACHABLE_RE = /^x64lang: stats .*?\breachable=(\d+)/;
const SURVEY_RE = /^x64lang: survey .*?\brefused=(\d+)/;
const SURVEY_REFUSAL_RE = /first_refusal=(0x[0-9a-fA-F]+)/;

/** `unsupported_insns=`, `bytes=` and `reachable=` out of the stats line
 * (null when absent). */
export function parseStatsLine(text) {
	const out = { unsupported_insns: null, bytes: null, reachable: null, line: null };
	for (const line of String(text || '').split('\n')) {
		const m = STATS_RE.exec(line);
		if (!m) continue;
		out.unsupported_insns = Number(m[1]);
		out.line = line.trim();
		const bm = STATS_BYTES_RE.exec(line);
		if (bm) out.bytes = Number(bm[1]);
		const rm = STATS_REACHABLE_RE.exec(line);
		if (rm) out.reachable = Number(rm[1]);
	}
	return out;
}

/** `refused=` and `first_refusal=` out of the survey line (null when absent). */
export function parseSurveyLine(text) {
	const out = { refused: null, first_refusal: null, line: null };
	for (const line of String(text || '').split('\n')) {
		const m = SURVEY_RE.exec(line);
		if (!m) continue;
		out.refused = Number(m[1]);
		out.line = line.trim();
		const r = SURVEY_REFUSAL_RE.exec(line);
		if (r) out.first_refusal = r[1];
	}
	return out;
}

/* ------------------------------------------------------------------------ *
 * The stages
 * ------------------------------------------------------------------------ */
function say(line = '') {
	console.log(line);
}

/** Repo-relative spelling, so a printed command can be pasted from the root. */
function relArg(a) {
	if (typeof a !== 'string') return a;
	if (a === process.execPath) return 'node';
	if (a.startsWith(REPO + path.sep)) return path.relative(REPO, a);
	return a;
}

function printCommand(cmd, args) {
	say('  $ ' + commandText(relArg(cmd), args.map(relArg)));
}

function printable(buf, cap) {
	const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
	if (text.length <= cap) return text;
	return text.slice(0, cap) + `\n... ${text.length - cap} B not shown (--full-output)\n`;
}

/* [1] rootfs from the image, not from source. */
async function stageRootfs(ctx) {
	const { opts } = ctx;
	say(`${TOOL}: [1] rootfs from the image — ${opts.image}`);
	const docker = await spawnCapture('docker', ['--version'], { timeoutMs: 30000 });
	if (docker.spawnError && /ENOENT/.test(docker.spawnError)) {
		throw new Blocked('docker is not on PATH; the image\'s own bytes cannot be verified ' +
			'(the rootfs must come from the image, so this stage cannot be faked)');
	}
	if (docker.spawnError) throw new Blocked('cannot spawn docker: ' + docker.spawnError);
	if (docker.rc !== 0) throw new Blocked('docker --version failed: ' + (firstLine(docker.err) || `exit ${docker.rc}`));
	ctx.dockerVersion = firstLine(docker.out);

	const inspectArgs = ['image', 'inspect', '--format', '{{.Id}}', opts.image];
	const inspect = await spawnCapture('docker', inspectArgs, { timeoutMs: 60000 });
	if (inspect.rc !== 0) {
		throw new Blocked(`docker image inspect ${opts.image} failed (${firstLine(inspect.err) || `exit ${inspect.rc}`}): ` +
			`the image is not present locally and this tool never pulls (no network). ` +
			`Run: docker pull ${opts.image}`);
	}
	ctx.image = { ref: opts.image, id: firstLine(inspect.out) };
	say(`  image      ${ctx.image.ref}  ${shortId(ctx.image.id)}  (local only, no pull)`);

	/* Build the container, or reuse the one the user handed us. */
	let containerPath = opts.firmware;
	if (containerPath) {
		if (!fs.existsSync(containerPath)) {
			throw new Blocked(`--firmware ${containerPath} does not exist`);
		}
		say(`  container  reused: ${containerPath} (verified against the image below)`);
	} else {
		const out = path.join(ctx.work, 'image.c6img.gz');
		const args = [IMAGE_TOOL, opts.image, '--no-pull', '--out', out, '--json'];
		printCommand(process.execPath, args);
		const r = await spawnCapture(process.execPath, args, { timeoutMs: opts.timeoutMs });
		if (r.rc !== 0) {
			throw new StageFailure(`tools/x64-docker-image.mjs failed: ` +
				`${firstLine(r.err) || `exit ${r.rc}`}`);
		}
		let summary = null;
		try {
			summary = JSON.parse(r.out.toString('utf8'));
		} catch (err) {
			throw new StageFailure(`tools/x64-docker-image.mjs printed no JSON summary (${String((err && err.message) || err).split('\n')[0]})`);
		}
		containerPath = summary.out;
		say(`  container  ${summary.out}  ${summary.format}  ${summary.entries} entries, ` +
			`blob ${summary.blobBytes} B, ${summary.compressedBytes} B gzip, sha256 ${String(summary.sha256).slice(0, 16)}…`);
	}
	ctx.containerPath = containerPath;

	const parsed = await parseContainerFile(containerPath);
	ctx.imageContainer = {
		path: containerPath,
		bytes: parsed.bytes,
		containerBytes: parsed.containerBytes,
		format: parsed.format,
		entries: (parsed.manifest.entries || []).length,
		blobBytes: parsed.blob.length,
		source: parsed.manifest.source || null,
		sourceSha256: parsed.manifest.sourceSha256 || null,
	};
	const pair = checkContainerPair(parsed);
	if (!pair.ok) throw new StageFailure(pair.problems.join('; '));
	say(`  parsed     ${parsed.format}  ${pair.entries} entries  blob ${pair.blobBytes} B  ` +
		`source ${parsed.manifest.source || '?'}`);
	say(`             /lib/libc.musl-x86_64.so.1 ${pair.libc.kind}` +
		(pair.libc.target ? ` -> ${pair.libc.target}` : '') +
		`   /lib/ld-musl-x86_64.so.1 ${pair.interp ? pair.interp.kind +
			(pair.interp.target ? ` -> ${pair.interp.target}` : '') : 'ABSENT'}`);

	/* The image's own bytes, measured from inside one of its containers. */
	const probeArgs = ['run', '--rm', '--network', 'none', opts.image, '/bin/busybox',
		'sha256sum', '/bin/busybox', '/lib/libc.musl-x86_64.so.1'];
	printCommand('docker', probeArgs);
	const probe = await spawnCapture('docker', probeArgs, { timeoutMs: opts.timeoutMs });
	if (probe.rc !== 0) {
		throw new Blocked(`the image probe failed (${firstLine(probe.err) || `exit ${probe.rc}`}): ` +
			'the image\'s own bytes could not be measured');
	}
	const own = new Map();
	for (const line of probe.out.toString('utf8').split('\n')) {
		const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line.trim());
		if (m) own.set(m[2], m[1]);
	}
	const ownBusybox = own.get('/bin/busybox') || null;
	const ownLibc = own.get('/lib/libc.musl-x86_64.so.1') || null;
	if (!ownBusybox || !ownLibc) {
		throw new Blocked('the image probe did not print both sha256 hashes: ' +
			JSON.stringify(probe.out.toString('utf8').slice(0, 160)));
	}

	const busyboxBytes = containerReadFile(parsed, '/bin/busybox');
	const libcBytes = containerReadFile(parsed, '/lib/libc.musl-x86_64.so.1');
	if (!busyboxBytes || !libcBytes) throw new StageFailure('the container carries no readable /bin/busybox or libc');
	const actualBusybox = sha256(busyboxBytes);
	const actualLibc = sha256(libcBytes);

	ctx.busybox = { sha256: actualBusybox, bytes: busyboxBytes.length, ownBusybox, match: actualBusybox === ownBusybox };
	ctx.libc = { sha256: actualLibc, bytes: libcBytes.length, ownLibc, match: actualLibc === ownLibc };
	say(`  /bin/busybox             ${actualBusybox}  ${busyboxBytes.length} B  ` +
		(actualBusybox === ownBusybox ? '== the image\'s own bytes' : `!= the image's ${ownBusybox}`));
	say(`  /lib/libc.musl-x86_64.so.1 ${actualLibc}  ${libcBytes.length} B  ` +
		(actualLibc === ownLibc ? '== the image\'s own bytes' : `!= the image's ${ownLibc}`));

	/* Materialise, so the lift command is a real path a human can re-run. */
	const rootfsDir = path.join(ctx.work, 'rootfs');
	materialiseRootfs(parsed, rootfsDir);
	ctx.rootfsDir = rootfsDir;
	ctx.busyboxPath = path.join(rootfsDir, 'bin', 'busybox');
	ctx.libcPath = path.join(rootfsDir, 'lib', 'libc.musl-x86_64.so.1');
	const onDisk = sha256File(ctx.busyboxPath);
	const onDiskLibc = sha256File(ctx.libcPath);
	say(`  rootfs     materialised to ${rootfsDir} (${pair.entries} entries, ${pair.blobBytes} B blob)`);
	if (onDisk !== actualBusybox || onDiskLibc !== actualLibc) {
		throw new StageFailure('the materialised rootfs does not match the container blob ' +
			`(${onDisk.slice(0, 16)}… vs ${actualBusybox.slice(0, 16)}…): the lift input would not be the image's bytes`);
	}

	const problems = [];
	if (!ctx.busybox.match) {
		problems.push(`/bin/busybox sha256 ${actualBusybox.slice(0, 16)}… is not the image's own ` +
			`${ownBusybox.slice(0, 16)}… — this container/rootfs is not ${opts.image}`);
	}
	if (!ctx.libc.match) {
		problems.push(`/lib/libc.musl-x86_64.so.1 sha256 ${actualLibc.slice(0, 16)}… is not the image's own ` +
			`${ownLibc.slice(0, 16)}…`);
	}
	if (problems.length) throw new StageFailure(problems.join('; '));
	return {
		reason: `${opts.image} ${shortId(ctx.image.id)}: /bin/busybox ${actualBusybox.slice(0, 16)}… ` +
			`(${busyboxBytes.length} B) and libc ${actualLibc.slice(0, 16)}… are the image's own bytes`,
	};
}

/* [1b] the source-built guard: the pair is the image's stripped dynamic ELF. */
async function stageGuard(ctx) {
	say(`\n${TOOL}: [1b] source-built guard — the image's stripped dynamic pair, not a source tree`);
	if (!ctx.busyboxPath || !ctx.libcPath) {
		throw new Blocked('stage 1 produced no rootfs, so there is no pair to guard');
	}
	const busyboxBytes = fs.readFileSync(ctx.busyboxPath);
	const libcBytes = fs.readFileSync(ctx.libcPath);
	const top = (ctx.imageContainer && fs.readdirSync(ctx.rootfsDir)) || [];
	const tree = looksLikeSourceTree(top, { hasOsRelease: fs.existsSync(path.join(ctx.rootfsDir, 'etc', 'os-release')) });
	/* No subprocess to reproduce here: the evidence is these two files, read by
	 * the tool itself.  Print them so the same facts can be re-derived with any
	 * ELF reader (readelf -h -d -n -S, file, objdump -p). */
	say(`  parses     ${ctx.busyboxPath}  +  ${ctx.libcPath}  (in-process; no docker, no lifter)`);
	say(`  top level  ${top.join(' ')}`);
	const guard = guardPair(busyboxBytes, libcBytes);
	say('  ' + formatFacts(guard.busybox, '/bin/busybox'));
	say('  ' + formatFacts(guard.libc, '/lib/libc.musl-x86_64.so.1'));
	if (guard.notes.length) say(`  provenance ${guard.notes.join(', ')}`);
	ctx.guard = guard;
	const problems = [...guard.problems];
	if (tree.sourceTree) {
		problems.push(`the rootfs top level is a source tree (${tree.hits.join(', ')}) — this goal takes ` +
			'the rootfs from the image, never from a build directory');
	}
	if (problems.length) throw new StageFailure(problems.join('; '));
	return {
		reason: `${formatFacts(guard.busybox).replace(/^elf: /, 'busybox ')}; not a source tree`,
	};
}

/* [2] the lift, untampered. */
async function stageLift(ctx) {
	const { opts } = ctx;
	const bin = ctx.x64lang;
	say(`\n${TOOL}: [2] lift the real pair — ${bin}`);
	if (!ctx.busyboxPath || !ctx.libcPath) {
		throw new Blocked('stage 1 produced no rootfs, so there is nothing to lift');
	}
	const guardRow = (ctx.rows || []).find((r) => r.id === '1b');
	if (!guardRow || guardRow.status !== PASS) {
		throw new Blocked(`row 1b ${guardRow ? guardRow.status : 'did not run'} — this is not the image's ` +
			'pair, so lifting it would not prove the goal');
	}
	/* A missing or non-executable lifter is BLOCKED with its path and the two
	 * overrides, never a spawn error from this stage. */
	assertLifter(bin);
	/* Which lifter produced this artifact: the report says so, so a green row
	 * cannot be re-attributed to a different build after the fact. */
	const versionRun = await spawnCapture(bin, ['--version'], { timeoutMs: 30000 });
	ctx.x64langInfo = {
		path: bin,
		size: fs.statSync(bin).size,
		sha256: sha256File(bin),
		version: versionRun.rc === 0 ? firstLine(versionRun.out) : null,
	};
	say(`  lifter     ${ctx.x64langInfo.version || 'version unknown'}  ${ctx.x64langInfo.size} B  ` +
		`sha256 ${ctx.x64langInfo.sha256.slice(0, 16)}…`);
	const guestPath = path.join(ctx.work, 'guest.wasm');
	const pair = { busyboxPath: ctx.busyboxPath, libcPath: ctx.libcPath };
	/* The product path: `--lift-all`, exactly the flags tools/x64-docker-guest.mjs
	 * uses to write the page's guest.  The row reason says so. */
	const liftArgs = liftArgsFor({ ...pair, mode: 'lift', outPath: guestPath });
	printCommand(bin, liftArgs);
	const lift = await spawnCapture(bin, liftArgs, { cwd: ctx.work, timeoutMs: opts.timeoutMs });
	const stats = parseStatsLine(lift.err.toString('utf8'));
	if (lift.spawnError) throw new StageFailure(`cannot spawn ${bin}: ${lift.spawnError}`);
	if (lift.timedOut) throw new Blocked(`the lift timed out after ${opts.timeoutMs} ms`);
	if (lift.rc !== 0) {
		const line = lifterRefusal(lift);
		throw new StageFailure(`x64lang refused the image's own pair (exit ${lift.rc}): ${line}`);
	}
	if (!fs.existsSync(guestPath)) throw new StageFailure('x64lang exited 0 but wrote no artifact');
	const bytes = fs.statSync(guestPath).size;
	const digest = sha256File(guestPath);
	say(`  product    ${LIFT_ALL_FLAG}  (product path — ${PRODUCT_LIFT_TOOL}'s flags, the artifact the page boots)`);
	say(`  ${stats.line || 'x64lang: stats <no stats line>'}`);
	say(`  artifact   ${guestPath}  ${bytes} B  sha256 ${digest}`);

	const surveyArgs = liftArgsFor({ ...pair, mode: 'survey' });
	printCommand(bin, surveyArgs);
	const survey = await spawnCapture(bin, surveyArgs, { cwd: ctx.work, timeoutMs: opts.timeoutMs });
	const surveyOut = parseSurveyLine(survey.err.toString('utf8') + survey.out.toString('utf8'));
	const surveyStats = parseStatsLine(survey.err.toString('utf8') + survey.out.toString('utf8'));
	say(`  ${surveyOut.line || 'x64lang: survey <no survey line>'}`);
	if (survey.timedOut) throw new Blocked(`the survey timed out after ${opts.timeoutMs} ms`);
	if (survey.rc !== 0) {
		throw new StageFailure(`the survey refused the image's own pair (exit ${survey.rc}): ${lifterRefusal(survey)}`);
	}
	if (surveyOut.refused === null) {
		throw new StageFailure('the survey printed no `refused=` line: the refusal count is unknown, ' +
			'which is not a PASS');
	}
	ctx.guest = {
		path: guestPath,
		bytes,
		sha256: digest,
		liftAll: true,
		liftArgs,
		refused: surveyOut.refused,
		firstRefusal: surveyOut.first_refusal,
		unsupported: stats.unsupported_insns,
		statsLine: stats.line,
		surveyLine: surveyOut.line,
	};
	say(`  refused=${surveyOut.refused}  unsupported_insns=${stats.unsupported_insns === null ? '?' : stats.unsupported_insns}` +
		`  artifact ${bytes} B sha256 ${digest.slice(0, 16)}…  (${LIFT_ALL_FLAG}, the product artifact)`);

	/* The default reachability walk: measured and printed, never counted.  It
	 * cannot decide this row (stage 3 refuses a non-product artifact), but it
	 * must not silently disappear either — its size and `reachable=` are the
	 * honest record of what the smaller walk still cannot do. */
	const walkPath = path.join(ctx.work, 'guest.default.wasm');
	const walkArgs = liftArgsFor({ ...pair, mode: 'lift', outPath: walkPath, liftAll: false });
	printCommand(bin, walkArgs);
	const walk = await spawnCapture(bin, walkArgs, { cwd: ctx.work, timeoutMs: opts.timeoutMs });
	const walkStats = parseStatsLine(walk.err.toString('utf8') + walk.out.toString('utf8'));
	const walkExists = fs.existsSync(walkPath);
	let walkError = null;
	if (walk.spawnError) walkError = `cannot spawn ${path.basename(bin)}: ${walk.spawnError}`;
	else if (walk.timedOut) walkError = `timed out after ${opts.timeoutMs} ms`;
	else if (walk.rc !== 0) walkError = `exit ${walk.rc}: ${lifterRefusal(walk)}`;
	const walkBytes = walkExists ? fs.statSync(walkPath).size
		: (typeof walkStats.bytes === 'number' ? walkStats.bytes : null);
	ctx.defaultWalk = {
		path: walkPath,
		bytes: walkBytes,
		reachable: walkStats.reachable,
		ok: walkError === null && walkExists,
		note: defaultWalkNote({ bytes: walkBytes, reachable: walkStats.reachable, error: walkError }),
	};
	say(`  ${ctx.defaultWalk.note}`);

	if (surveyOut.refused !== 0) {
		throw new StageFailure(`the survey refused ${surveyOut.refused} function(s)` +
			`${surveyOut.first_refusal ? ` (first at ${surveyOut.first_refusal})` : ''}: ` +
			`${surveyOut.line || 'no survey line'}`);
	}
	if (stats.unsupported_insns !== 0) {
		throw new StageFailure(`unsupported_insns=${stats.unsupported_insns === null ? 'unknown' : stats.unsupported_insns}: ` +
			`${stats.line || 'no stats line'}`);
	}
	const surveyUnsupported = surveyStats.unsupported_insns;
	if (surveyUnsupported !== null && surveyUnsupported !== 0) {
		throw new StageFailure(`the survey reported unsupported_insns=${surveyUnsupported}`);
	}
	return {
		reason: liftRowReason({
			refused: surveyOut.refused, unsupported: stats.unsupported_insns,
			bytes, sha256: digest,
		}),
	};
}

/** The lifter's own line, not a paraphrase; a stack trace is never the answer. */
function lifterRefusal(res) {
	const text = (res.err.toString('utf8') + '\n' + res.out.toString('utf8'))
		.split('\n').map((s) => s.trim()).filter(Boolean)
		.filter((s) => !/^Running as unit:/.test(s));
	const line = text.find((s) => /^x64lang:/.test(s)) || text[0] || `exit ${res.rc}`;
	return line.slice(0, 300);
}

/* [3] the four commands, through the gate that owns them. */
/** One sub-row per goal command, so the row holding the goal back is visible
 * without opening the JSON.  The `df -h` row is marked as a raw byte row: its
 * verdict is printed by the §5.3.2 channel right after this table. */
function printGoalCases(cases) {
	say(`\n  the goal's four, in the goal's order ` +
		`(bytes = wasm-side merged stdout+stderr, exit = wasm exit code)`);
	say('  #  command              verdict  bytes   exit  cause');
	for (let i = 0; i < cases.length; i += 1) {
		const c = cases[i] || {};
		const wasmBytes = c.wasm && typeof c.wasm.bytes === 'number' ? String(c.wasm.bytes) : '-';
		const wasmExit = c.wasm && typeof c.wasm.exitCode === 'number' ? String(c.wasm.exitCode) : '-';
		let cause = c.verdict === PASS ? '' : `  ${goalRowCause(c)}`;
		if (isDfRow(c)) cause += '  [raw byte row only — the §5.3.2 channel below decides this row]';
		say(`  ${String(i + 1).padEnd(2)} ${String(c.command || c.id || '?').padEnd(20)} ` +
			`${String(c.verdict || '?').padEnd(7)} ${wasmBytes.padStart(6)} ${wasmExit.padStart(5)}${cause}`);
	}
}

/** The df row has two facts and one verdict: the raw byte comparison the gate
 * ran (byte-only by design), and the §5.3.2 channel that owns the row.  Both are
 * printed and the channel is named as the decider, so nobody reads the stage
 * PASS as "df matched the container byte-for-byte" — and the raw FAIL is never
 * swallowed. */
function printDfBothFacts(raw, channel) {
	const facts = dfChannelFacts(raw, channel);
	const channelVerdict = !channel
		? 'no result'
		: channel.status === PASS
			? (channel.rawBytesOk === true
				? 'PASS (raw bytes identical — no exclusion needed)'
				: 'PASS via §5.3.2 (header byte-identical; value columns + row set excluded by name)')
			: `${channel.status}: ${channel.note || 'no detail'}`;
	say('  df -h — both facts (one row, one verdict; the channel decides, the raw row is not swallowed):');
	say(`    raw       ${facts.rawText}   [s5-four-commands --argv ${DF_ROW_ARGV.join(',')}]`);
	say(`    channel   ${channelVerdict}   [${DF_CHANNEL_TOOL}]`);
	say(`    decider   ${channel ? `${channel.status} by ${DF_CHANNEL} (§5.3.2)` : 'no channel result'}` +
		` — the raw ${facts.rawVerdict} above is printed, never counted as this row's verdict`);
}

/** [3b] the §5.3.2 channel owns the df row.  It drives s5-four-commands itself
 * (`df -h` + `cat /proc/mounts`) and applies §5.3.2 to the captured bytes, so
 * this stage neither re-interprets them nor decides df with a byte comparison
 * it knows cannot hold.  A channel that cannot run is BLOCKED with its cause, a
 * channel that finds a difference is FAIL — never silently dropped. */
async function stageDfChannel(ctx) {
	const { opts } = ctx;
	say(`\n  df -h's verdict is the §5.3.2 channel, not the gate's byte row: ${DF_CHANNEL_TOOL}`);
	say('  (§5.3.2: the 67-byte header byte-for-byte; value columns + row set excluded by name, reason printed)');
	const jsonPath = path.join(ctx.work, 's5-df-columns.json');
	fs.rmSync(jsonPath, { force: true });
	const args = [DF_COLUMNS_TOOL, '--firmware', ctx.containerPath, '--guest', ctx.guest.path,
		'--image', opts.image, '--json', jsonPath, '--timeout-ms', String(S5_CASE_TIMEOUT_MS)];
	printCommand(process.execPath, args);
	const r = await spawnCapture(process.execPath, args, { timeoutMs: opts.timeoutMs });
	if (r.out.length) say(printable(r.out, opts.fullOutput ? 1 << 20 : 8000));
	if (r.err.length) say(printable(r.err, opts.fullOutput ? 1 << 20 : 2000));
	let doc = null;
	if (fs.existsSync(jsonPath)) {
		try { doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { doc = null; }
	}
	const channel = dfChannelOutcome({
		rc: r.rc, spawnError: r.spawnError, timedOut: r.timedOut,
		out: r.out.toString('utf8'), doc,
	});
	ctx.dfChannel = {
		section: channel.section, tool: channel.tool, status: channel.status, note: channel.note,
		rawBytesIdentical: channel.rawBytesOk, viaExclusion: channel.viaExclusion,
		native: channel.nativeBytes === null ? null : { bytes: channel.nativeBytes },
		wasm: channel.wasmBytes === null ? null : { bytes: channel.wasmBytes },
	};
	say(`  channel verdict: ${channel.status}${channel.note ? ` — ${channel.note}` : ''}`);
	return channel;
}

async function stageFourCommands(ctx) {
	const { opts } = ctx;
	say(`\n${TOOL}: [3] the four commands against Docker — tools/x64lang/s5-four-commands.mjs`);
	if (!ctx.containerPath) throw new Blocked('stage 1 produced no image container, so there is no reference rootfs');
	if (!ctx.guest) throw new Blocked('stage 2 produced no guest artifact, so there is nothing to compare');
	/* Stage 3 grades the product artifact or nothing: the default reachability
	 * walk is a size optimization that still traps on applet dispatch, so a
	 * PASS on it would be a claim about an artifact no user boots. */
	const notProduct = productArtifactProblem(ctx.guest);
	if (notProduct) throw new Blocked(notProduct);
	const jsonPath = path.join(ctx.work, 's5-four-commands.json');
	/* The goal's four as four --argv/--label pairs, in the goal's order.  The
	 * gate's default is the plan §5.2 four; passing these makes the acceptance
	 * criterion itself the thing that runs, not a case set that merely goes
	 * green. */
	const args = [S5_TOOL, '--firmware', ctx.containerPath, '--guest', ctx.guest.path,
		'--image', opts.image, ...goalCaseFlags(),
		'--json', jsonPath, '--timeout-ms', String(S5_CASE_TIMEOUT_MS)];
	say(`  runs the goal's four (${GOAL_CASES.map((c) => c.label).join(', ')}) as --argv/--label pairs`);
	say('  (its verdict table follows unchanged; the JSON beside it is read below)');
	printCommand(process.execPath, args);
	const r = await spawnInherit(process.execPath, args, { timeoutMs: opts.timeoutMs });
	if (r.spawnError) throw new StageFailure(`cannot spawn node: ${r.spawnError}`);
	if (r.timedOut) throw new Blocked(`s5-four-commands timed out after ${opts.timeoutMs} ms`);
	if (!fs.existsSync(jsonPath)) {
		throw new Blocked(`s5-four-commands exited ${r.rc} without writing ${jsonPath}: ` +
			'its verdict is unknown (see its message above)');
	}
	const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
	const cases = Array.isArray(doc.cases) ? doc.cases : [];
	ctx.s5Cases = cases;
	const tally = (doc.summary && doc.summary.wasm) || { pass: 0, fail: 0, blocked: 0, total: cases.length };
	const native = (doc.summary && doc.summary.native) || { pass: 0, fail: 0, total: cases.length };
	say(`\n  native leg ${native.pass}/${native.total || cases.length} PASS, ` +
		`wasm leg ${tally.pass}/${tally.total || cases.length} PASS, ${tally.fail} FAIL, ${tally.blocked} BLOCKED`);
	printGoalCases(cases);
	if (doc.rootfs && doc.rootfs.native && doc.rootfs.native.checked && !doc.rootfs.native.ok) {
		throw new StageFailure('the native image is not the filesystem the committed rootfs came from: ' +
			(doc.rootfs.native.problems || []).join('; '));
	}
	if (r.rc === 2) {
		throw new Blocked(`s5-four-commands reported an environment error (exit 2); its message is above`);
	}
	if (cases.length) {
		const wrongCases = goalCaseMismatch(cases);
		if (wrongCases) {
			throw new StageFailure(`the gate did not run the goal's four: ${wrongCases} — a verdict on ` +
				'another case set is not this acceptance criterion');
		}
	}
	if (native.fail > 0) {
		throw new StageFailure(`the native leg failed ${native.fail}/${native.total}: the comparison has no ` +
			'reference, so the wasm verdict does not certify parity');
	}
	/* The df row's verdict is not the byte row above: it belongs to the §5.3.2
	 * channel, which re-runs `df -h` (+ `cat /proc/mounts`) and compares the
	 * header byte-for-byte while excluding the statfs value columns and the row
	 * set with the reason printed.  The raw row is kept and printed as evidence;
	 * it never decides this row, and it is never hidden either. */
	const dfRaw = cases.find(isDfRow) || null;
	const channel = await stageDfChannel(ctx);
	printDfBothFacts(dfRaw, channel);
	/* The stage verdict is derived from the deciding rows, never from the gate's
	 * summary alone: the other three PASS byte-for-byte AND the df channel
	 * PASSes; any BLOCKED (including a channel BLOCKED) makes the stage BLOCKED
	 * and any FAIL (including a channel FAIL) makes it FAIL, with the cause
	 * named. */
	const goal = goalStageVerdict(cases, opts.image, channel);
	if (goal.status === BLOCKED) throw new Blocked(goal.reason);
	if (goal.status === FAIL) throw new StageFailure(goal.reason);
	return { reason: goal.reason };
}

/* [4] the page path: the /2 container through ImageFs + createRuntime. */
async function stagePageBoot(ctx) {
	const { opts } = ctx;
	say(`\n${TOOL}: [4] the page path — /2 container through ImageFs + createRuntime`);
	if (!ctx.rootfsDir) throw new Blocked('stage 1 produced no rootfs, so the /2 container cannot be built');
	/* Same BLOCKED sentence stage 2 uses: the /2 container needs its own lift. */
	assertLifter(ctx.x64lang);
	if (!fs.existsSync(GUEST_TOOL)) throw new Blocked(`tools/x64-docker-guest.mjs is missing from this tree`);
	const out = path.join(ctx.work, 'page.wasm');
	const firmware = path.join(ctx.work, 'page.c6img.gz');
	const args = [GUEST_TOOL, '--rootfs', ctx.rootfsDir, '--backend=direct', '--x64lang', ctx.x64lang,
		'--out', out, '--firmware', firmware, '--json'];
	printCommand(process.execPath, args);
	const r = await spawnCapture(process.execPath, args, { timeoutMs: opts.timeoutMs });
	if (r.timedOut) throw new Blocked(`x64-docker-guest timed out after ${opts.timeoutMs} ms`);
	if (r.rc !== 0) {
		throw new StageFailure(`x64-docker-guest could not build the /2 container: ` +
			`${firstLine(r.err) || `exit ${r.rc}`}`);
	}
	let summary = null;
	try {
		summary = JSON.parse(r.out.toString('utf8'));
	} catch (err) {
		throw new StageFailure('x64-docker-guest printed no JSON summary: ' +
			String((err && err.message) || err).split('\n')[0]);
	}
	const fw = summary.firmware || {};
	say(`  container  ${fw.out}  ${fw.format}  ${fw.entries} entries  ${fw.modules} module row(s)  ` +
		`${fw.modulesBytes} B of .c6wasm  sha256 ${String(fw.sha256).slice(0, 16)}…`);
	const parsed = await parseContainerFile(firmware);
	if (parsed.format !== 'c6os-x64-alpine-image/2') {
		throw new StageFailure(`the page container is ${parsed.format}, not c6os-x64-alpine-image/2: ` +
			'no module table would reach the adapter');
	}
	const rows = Array.isArray(parsed.manifest.modules) ? parsed.manifest.modules : [];
	if (!rows.length || !parsed.modules || parsed.modules.size === 0) {
		throw new StageFailure('the /2 container has no modules[] row / no module bytes');
	}
	const row = rows.find((m) => m.kind === 'image') || rows[0];
	const guestBytes = parsed.modules.get(row.path) || parsed.modules.get(row.module);
	if (!guestBytes) throw new StageFailure(`the /2 row ${row.path} has no bytes in the module map`);
	const rowSha = sha256(Buffer.from(guestBytes));
	if (row.sha256 && rowSha !== row.sha256) {
		throw new StageFailure(`the /2 row ${row.path} carries bytes that do not match its own sha256 ` +
			`(${rowSha.slice(0, 16)}… vs ${String(row.sha256).slice(0, 16)}…)`);
	}
	say(`  module     ${row.path}  ${guestBytes.length} B  sha256 ${rowSha.slice(0, 16)}…  ` +
		`carries ${JSON.stringify(row.carries || [])}`);

	if (!fs.existsSync(C6OS_WASM)) {
		throw new Blocked(`the c6os kernel wasm is missing (${path.relative(REPO, C6OS_WASM)}): ` +
			'the page cannot instantiate without it');
	}
	const vfs = await importEsm(path.join(BASE, 'web', 'vfs.mjs'), 'web/x64-alpine/web/vfs.mjs');
	const adapter = await importEsm(path.join(BASE, 'web', 'adapter.mjs'), 'web/x64-alpine/web/adapter.mjs');
	const s5 = await importEsm(S5_TOOL, 'tools/x64lang/s5-four-commands.mjs');
	const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	/* Exactly worker.js's call: the modules map the /2 container carries, handed
	 * to the adapter, which builds the store (adapter.mjs:1317). */
	let rt = null;
	let trap = null;
	const argv = ['/bin/busybox', '--list'];
	say(`  page path  worker.js -> createRuntime({guestWasm, image, modules, fs, tty}) -> rt.run()`);
	say(`  argv       ${JSON.stringify(argv)}  envp ${s5.ENVP.length} entries`);
	try {
		rt = await adapter.createRuntime({
			c6osWasm: fs.readFileSync(C6OS_WASM),
			guestWasm: Buffer.from(guestBytes),
			image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
			modules: { manifest: parsed.manifest, modules: parsed.modules },
			fs: fsObj,
			tty,
			argv,
			envp: s5.ENVP.slice(),
			log: () => {},
		});
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	let rc = null;
	if (rt) {
		try {
			rc = rt.run().exitCode;
		} catch (err) {
			trap = String((err && err.message) || err);
		}
	}
	let stats = null;
	try { stats = rt && typeof rt.stats === 'function' ? rt.stats() : null; } catch { stats = null; }
	const traps = Array.isArray(stats && stats.traps) ? stats.traps.slice(-4) : [];
	const lastTrap = traps.length ? String(traps[traps.length - 1].message || '') : '';
	if (!trap && lastTrap && /x64lang: (bad guest address|guest trap)/i.test(lastTrap)) trap = lastTrap;
	const stdout = tty.output();
	ctx.pageBoot = {
		container: firmware,
		containerBytes: parsed.containerBytes,
		rowPath: row.path,
		rowBytes: guestBytes.length,
		rowSha256: rowSha,
		argv,
		stdout: { bytes: stdout.length, sha256: sha256(stdout) },
		exitCode: rc,
		trap,
	};
	if (trap) {
		const why = typeof s5.classifyBlocker === 'function'
			? s5.classifyBlocker({ trap, rc })
			: 'guest trap: ' + oneLine(trap).slice(0, 180);
		say(`  BLOCKED    ${why}`);
		throw new Blocked(`the page's own path cannot run this guest: ${why}`);
	}
	say(`  guest      exit ${rc}  ${stdout.length} B stdout  sha256 ${sha256(stdout).slice(0, 16)}…`);
	if (opts.fullOutput || stdout.length <= 400) say(indent(printable(stdout, opts.fullOutput ? Number.MAX_SAFE_INTEGER : 1200)));
	else say(indent(printable(stdout, 1200)));
	if (rc !== 0) {
		throw new StageFailure(`the page-booted guest exited ${rc} (expected 0)`);
	}
	if (!stdout.length) throw new StageFailure('the page-booted guest wrote nothing to stdout');

	/* The reference: the native leg of stage 3 captured the `--list` row
	 * byte-for-byte (matched by argv, since the goal's four are explicit rows).
	 * Absent (stage 3 never reached its native leg) the boot still proves the
	 * page can run the guest; the reason says which it was.
	 *
	 * NOTE the artifact: x64-docker-guest lifts with `--lift-all`, the same
	 * product path stage 2 uses, so this row boots the tool's own program
	 * image and not a smaller reachable-only one.  The bytes still come from
	 * the tool's lift, not from stage 2's artifact file, so the two sha256
	 * values may differ even though both are `--lift-all`. */
	const base = `/2 container + ImageFs + createRuntime (${row.path} ${guestBytes.length} B, ` +
		'x64-docker-guest\'s --lift-all program image)';
	const reference = listReferenceCase(ctx.s5Cases);
	if (reference) {
		const want = Buffer.from(reference.native.mergedB64 || '', 'base64');
		if (want.length && Buffer.compare(want, stdout) !== 0) {
			const at = firstDiff(want, stdout);
			throw new StageFailure(`the page boot's stdout is not the native bytes: first difference at ` +
				`${at < 0 ? 'length' : `byte ${at}`} (${want.length} B native vs ${stdout.length} B guest)`);
		}
		if (want.length && reference.native.exitCode !== rc) {
			throw new StageFailure(`the page boot exited ${rc}, native exit ${reference.native.exitCode}`);
		}
		return {
			reason: `${base}: \`busybox --list\` ${stdout.length} B exit ${rc}, byte-identical to Docker`,
		};
	}
	return {
		reason: `${base}: \`busybox --list\` ${stdout.length} B exit ${rc} ` +
			'(no native reference: stage 3 did not reach its native leg)',
	};
}

function firstDiff(a, b) {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
	return a.length === b.length ? -1 : n;
}

function indent(text) {
	return text.replace(/\n$/, '').split('\n').map((l) => '    ' + l).join('\n');
}

/** The gate/page tty: fd 1 and 2 are one terminal, 80x24, no input. */
class ScriptedTty {
	constructor() { this.chunks = []; }
	read() { return new Uint8Array(0); }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	poll() { return 0x1 | 0x10; }
	pollWait() { return 0; }
	setTermios() {}
	windowSize() { return { cols: 80, rows: 24 }; }
	output() { return Buffer.concat(this.chunks); }
}

function shortId(id) {
	const s = String(id || '');
	const bar = s.indexOf(':');
	return bar >= 0 ? s.slice(0, bar + 1) + s.slice(bar + 1, bar + 13) : s.slice(0, 12);
}

/* ------------------------------------------------------------------------ *
 * Stage runner: every stage is reported, in order, even after a failure.
 * ------------------------------------------------------------------------ */
const STAGES = [
	{ id: '1', fn: stageRootfs },
	{ id: '1b', fn: stageGuard },
	{ id: '2', fn: stageLift },
	{ id: '3', fn: stageFourCommands },
	{ id: '4', fn: stagePageBoot },
];

export async function runStages(rows, ctx, stages = STAGES) {
	/* Stages read earlier rows for their own prerequisites (stage 2 refuses to
	 * lift a pair row 1b would not accept), so hand them the same list. */
	ctx.rows = rows;
	for (const stage of stages) {
		let outcome;
		try {
			outcome = await stage.fn(ctx);
			recordOutcome(rows, stage.id, PASS, outcome.reason);
		} catch (err) {
			if (err instanceof Blocked) recordOutcome(rows, stage.id, BLOCKED, err.message);
			else if (err instanceof StageFailure) recordOutcome(rows, stage.id, FAIL, err.message);
			else recordOutcome(rows, stage.id, FAIL, String((err && err.message) || err).split('\n')[0]);
		}
		const row = rows.find((r) => r.id === stage.id);
		say(`  -> ${row.status}: ${row.reason}`);
		/* A later stage that needs an earlier stage's output records BLOCKED by
		 * itself (its own guard), so the loop always continues: the report is
		 * the deliverable, not the first exception. */
	}
	return finaliseRows(rows);
}

/* ------------------------------------------------------------------------ *
 * --dry-run: the full plan, every command, nothing executed.
 * ------------------------------------------------------------------------ */
export function dryRunPlan(opts) {
	const work = workDirFor(opts);
	const x64lang = resolveX64lang(opts);
	const container = opts.firmware || path.join(work, 'image.c6img.gz');
	const guest = path.join(work, 'guest.wasm');
	const defaultWalk = path.join(work, 'guest.default.wasm');
	const pageFw = path.join(work, 'page.c6img.gz');
	const pair = { busyboxPath: path.join(work, 'rootfs', 'bin', 'busybox'),
		libcPath: path.join(work, 'rootfs', 'lib', 'libc.musl-x86_64.so.1') };
	return {
		image: opts.image,
		work,
		x64lang,
		x64langPresent: lifterProblem(x64lang) === null,
		container,
		rootfs: path.join(work, 'rootfs'),
		busybox: pair.busyboxPath,
		libc: pair.libcPath,
		guest,
		defaultWalk,
		pageFw,
		commands: [
			['1 rootfs identity', [
				[process.execPath, [IMAGE_TOOL, opts.image, '--no-pull', '--out', container, '--json']],
				['docker', ['run', '--rm', '--network', 'none', opts.image, '/bin/busybox', 'sha256sum',
					'/bin/busybox', '/lib/libc.musl-x86_64.so.1']],
			]],
			['1b source-built guard', []],
			['2 lift (product path: --lift-all)', [
				[x64lang, ['--version']],
				[x64lang, liftArgsFor({ ...pair, mode: 'lift', outPath: guest })],
				[x64lang, liftArgsFor({ ...pair, mode: 'survey' })],
				[x64lang, liftArgsFor({ ...pair, mode: 'lift', outPath: defaultWalk, liftAll: false })],
			]],
			['3 four commands', [
				[process.execPath, [S5_TOOL, '--firmware', container, '--guest', guest, '--image', opts.image,
					...goalCaseFlags(),
					'--json', path.join(work, 's5-four-commands.json'), '--timeout-ms', String(S5_CASE_TIMEOUT_MS)]],
				[process.execPath, [DF_COLUMNS_TOOL, '--firmware', container, '--guest', guest, '--image', opts.image,
					'--json', path.join(work, 's5-df-columns.json'), '--timeout-ms', String(S5_CASE_TIMEOUT_MS)]],
			]],
			['4 page boot', [
				[process.execPath, [GUEST_TOOL, '--rootfs', path.join(work, 'rootfs'), '--backend=direct',
					'--x64lang', x64lang, '--out', path.join(work, 'page.wasm'), '--firmware', pageFw, '--json']],
			]],
		],
	};
}

export function printDryRun(opts, plan) {
	say(`${TOOL}: dry run — nothing is executed (no docker, no lift, no boot)`);
	say(`  image      ${opts.image}  (local only: --no-pull, no network)`);
	say(`  x64lang    ${plan.x64lang}  ${plan.x64langPresent ? '[present]' : '[MISSING: stage 2 will be BLOCKED]'}`);
	say(`  work       ${plan.work}${opts.firmware ? '  (container reused)' : ''}`);
	say(`  chain      ${CHAIN_DOC} §1 (${chainPatchCount()} patches), §5 (dynamic image), §6 (this gate)`);
	say(`  rows       ${ROWS.map((r) => `${r.id} ${r.name}`).join(' | ')}`);
	say(`  lift       product path: ${LIFT_ALL_FLAG} (${PRODUCT_LIFT_TOOL}'s flags — the artifact the page boots);`);
	say(`             the default walk (${plan.defaultWalk}) is measured and printed as an informational ` +
		'line, never the acceptance artifact');
	say('');
	for (const [title, cmds] of plan.commands) {
		say(`[${title}]`);
		if (!cmds.length) {
			say('  (pure parsing: ELF64/x86-64, PT_INTERP=musl loader, DT_NEEDED=libc.musl-*, stripped, ' +
				'no DWARF/.symtab; refuses a source tree or a locally compiled ELF)');
			continue;
		}
		for (const [cmd, args] of cmds) printCommand(cmd, args);
	}
	say('[4 page boot, in-process]');
	say('  vfs.mjs ImageFs(manifest, blob) + adapter.mjs createRuntime({guestWasm, image, modules, fs, tty})');
	say(`  -> rt.run() with argv ["/bin/busybox","--list"], envp ${ENVP_LENGTH} entries; stdout compared with the`);
	say('     native bytes stage 3 captured for `busybox --list`');
	say('');
	say(`${TOOL}: exit 0 only if all five rows PASS; a stage that cannot run is BLOCKED, never skipped`);
}

/* ------------------------------------------------------------------------ *
 * --self-test: synthetic inputs only.  No docker, no guest, no network, no
 * artifact on disk.  Each check names the rule it pins; the count is printed.
 * ------------------------------------------------------------------------ */

/**
 * A synthetic ELF64 LE built to the shape the guard reads: header, program
 * headers (PT_LOAD/PT_INTERP/PT_DYNAMIC/PT_NOTE), section payloads and section
 * headers.  `vaddr == file offset` for every section, so DT_STRTAB resolves.
 * It is not runnable — it only has to be parseable, which is exactly what the
 * guard consumes.
 */
export function synthElf(spec = {}) {
	const s = {
		type: 2, machine: 62, interp: '/lib/ld-musl-x86_64.so.1',
		needed: ['libc.musl-x86_64.so.1'], soname: null,
		buildId: '00112233445566778899aabbccddeeff00112233',
		comment: null, debug: false, symtab: false, debuglink: false,
		...spec,
	};
	const phnum = 2 + (s.interp ? 1 : 0) + (s.needed.length || s.soname ? 1 : 0) + (s.buildId ? 1 : 0);
	const ehdrSize = 64;
	const phSize = 56;
	const phoff = ehdrSize;
	let cursor = phoff + phnum * phSize;
	const layout = {};

	const dynstr = [];
	let dynstrLen = 0;
	const addStr = (str) => {
		const off = dynstrLen;
		const buf = Buffer.from(str + '\0', 'latin1');
		dynstr.push(buf);
		dynstrLen += buf.length;
		return off;
	};
	const neededOffsets = s.needed.map(addStr);
	const sonameOffset = s.soname ? addStr(s.soname) : null;
	const dynstrBytes = Buffer.concat(dynstr);

	/* Payload order here must match the section order below, because the
	 * program headers point at these offsets and DT_STRTAB carries the
	 * .dynstr offset as a vaddr (vaddr == file offset in this fixture). */
	const dynamicEntries = [];
	if (s.soname) dynamicEntries.push([14, sonameOffset]);
	for (const off of neededOffsets) dynamicEntries.push([1, off]);
	if (s.buildId) {
		const desc = Buffer.from(s.buildId, 'hex');
		const name = Buffer.from('GNU\0', 'latin1');
		const note = Buffer.alloc(12 + 4 + desc.length + ((desc.length % 4) ? 4 - (desc.length % 4) : 0));
		note.writeUInt32LE(4, 0);
		note.writeUInt32LE(desc.length, 4);
		note.writeUInt32LE(3, 8);
		name.copy(note, 12);
		desc.copy(note, 16);
		layout.note = { offset: cursor, size: note.length, bytes: note };
		cursor += note.length;
	}
	if (s.interp) {
		const ib = Buffer.from(s.interp + '\0', 'latin1');
		layout.interp = { offset: cursor, size: ib.length, bytes: ib };
		cursor += ib.length;
	}
	if (dynstrBytes.length) {
		layout.dynstr = { offset: cursor, size: dynstrBytes.length };
		cursor += dynstrBytes.length;
	}
	layout.dynstrAddr = layout.dynstr ? layout.dynstr.offset : 0;
	if (dynstrBytes.length) {
		dynamicEntries.push([5, layout.dynstrAddr]);
		dynamicEntries.push([10, dynstrBytes.length]);
	}
	const dynamicBytes = Buffer.alloc((dynamicEntries.length + 1) * 16);
	dynamicEntries.forEach(([tag, val], i) => {
		dynamicBytes.writeBigInt64LE(BigInt(tag), i * 16);
		dynamicBytes.writeBigUInt64LE(BigInt(val), i * 16 + 8);
	});
	if (dynamicEntries.length) {
		layout.dynamic = { offset: cursor, size: dynamicBytes.length, bytes: dynamicBytes };
		cursor += dynamicBytes.length;
	}
	if (s.comment) {
		const cb = Buffer.from(s.comment + '\0', 'latin1');
		layout.comment = { offset: cursor, size: cb.length, bytes: cb };
		cursor += cb.length;
	}
	if (s.debug) {
		const db = Buffer.from('\0\u0002\u000bDW_AT_comp_dir /home/dev/busybox-1.37.0\0', 'latin1');
		layout.debug = { offset: cursor, size: db.length, bytes: db };
		cursor += db.length;
	}
	if (s.symtab) {
		const sb = Buffer.alloc(24 * 2);
		layout.symtab = { offset: cursor, size: sb.length, bytes: sb };
		cursor += sb.length;
	}

	const sections = [];
	const shstr = [];
	let shstrLen = 1;
	const addName = (n) => { const off = shstrLen; shstrLen += Buffer.byteLength(n) + 1; shstr.push(n); return off; };
	const add = (name, type, data, link = 0) => {
		sections.push({ nameOff: name ? addName(name) : 0, name, type, data, link });
	};

	add('', 0, Buffer.alloc(0));
	if (layout.note) add('.note.gnu.build-id', 7, layout.note.bytes);
	if (s.interp) add('.interp', 1, layout.interp.bytes);
	if (layout.dynstr) {
		add('.dynstr', 3, dynstrBytes);
	}
	if (layout.dynamic) add('.dynamic', 6, dynamicBytes, 0);
	if (layout.comment) add('.comment', 1, layout.comment.bytes);
	if (s.debug) add('.debug_info', 1, layout.debug.bytes);
	if (s.symtab) add('.symtab', 2, layout.symtab.bytes);
	if (s.debuglink) add('.gnu_debuglink', 1, Buffer.from('busybox.debug\0\0\0\0', 'latin1'));
	const shstrtabNameOff = addName('.shstrtab');
	const shstrtabData = Buffer.from('\0' + shstr.map((n) => n + '\0').join(''), 'latin1');
	cursor += shstrtabData.length;

	/* Lay the section payloads out in file order (the same order the first
	 * pass used), then the section headers. */
	let off = phoff + phnum * phSize;
	const placed = [];
	for (const sec of sections) {
		if (!sec.data || !sec.data.length) { placed.push({ ...sec, offset: 0, size: 0 }); continue; }
		placed.push({ ...sec, offset: off, size: sec.data.length });
		off += sec.data.length;
	}
	placed.push({ name: '.shstrtab', type: 3, data: shstrtabData, offset: off, size: shstrtabData.length, nameOff: shstrtabNameOff });
	off += shstrtabData.length;
	const shoff = off;
	off += placed.length * 64;
	const total = off;

	const file = Buffer.alloc(total);
	/* e_ident + header */
	file[0] = 0x7f; file[1] = 0x45; file[2] = 0x4c; file[3] = 0x46;
	file[4] = 2; file[5] = 1; file[6] = 1; file[7] = 0;
	file.writeUInt16LE(s.type, 16);
	file.writeUInt16LE(s.machine, 18);
	file.writeUInt32LE(1, 20);
	file.writeBigUInt64LE(BigInt(0x1000), 24);
	file.writeBigUInt64LE(BigInt(phoff), 32);
	file.writeBigUInt64LE(BigInt(shoff), 40);
	file.writeUInt16LE(64, 52);
	file.writeUInt16LE(phSize, 54);
	file.writeUInt16LE(phnum, 56);
	file.writeUInt16LE(64, 58);
	file.writeUInt16LE(placed.length, 60);
	file.writeUInt16LE(placed.length - 1, 62);

	/* program headers */
	let p = phoff;
	const ph = (type, offset, filesz) => {
		file.writeUInt32LE(type, p);
		file.writeUInt32LE(5, p + 4);
		file.writeBigUInt64LE(BigInt(offset), p + 8);
		file.writeBigUInt64LE(BigInt(offset), p + 16);
		file.writeBigUInt64LE(BigInt(offset), p + 24);
		file.writeBigUInt64LE(BigInt(filesz), p + 32);
		file.writeBigUInt64LE(BigInt(filesz), p + 40);
		file.writeBigUInt64LE(BigInt(0x1000), p + 48);
		p += phSize;
	};
	ph(6 /* PT_PHDR */, phoff, phnum * phSize);
	ph(1 /* PT_LOAD */, 0, total);
	if (layout.interp) ph(3, layout.interp.offset, layout.interp.size);
	if (layout.dynamic) ph(2, layout.dynamic.offset, layout.dynamic.size);
	if (layout.note) ph(4, layout.note.offset, layout.note.size);

	/* payloads */
	for (const sec of placed) if (sec.data && sec.data.length) sec.data.copy(file, sec.offset);

	/* section headers */
	placed.forEach((sec, i) => {
		const o = shoff + i * 64;
		file.writeUInt32LE(sec.nameOff || 0, o);
		file.writeUInt32LE(sec.type || 0, o + 4);
		file.writeBigUInt64LE(BigInt(2), o + 8);
		file.writeBigUInt64LE(BigInt(sec.offset || 0), o + 16);
		file.writeBigUInt64LE(BigInt(sec.offset || 0), o + 24);
		file.writeBigUInt64LE(BigInt(sec.size || 0), o + 32);
		file.writeUInt32LE(0, o + 40);
		file.writeUInt32LE(0, o + 44);
		file.writeBigUInt64LE(BigInt(1), o + 48);
		file.writeBigUInt64LE(BigInt(0), o + 56);
	});
	return file;
}

/** A synthetic /1 container: entries + blob, no docker, no guest. */
export function synthContainer({ withPair = true, extra = [], osRelease = true } = {}) {
	const files = [];
	const add = (p, data, mode = 0o644) => files.push([p, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'), mode]);
	if (osRelease) add('/usr/lib/os-release', 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.8\n');
	if (withPair) {
		add('/bin/busybox', synthElf());
		add('/lib/libc.musl-x86_64.so.1', synthElf({ type: 3, interp: null, needed: [], soname: 'libc.musl-x86_64.so.1', buildId: 'ffeeddccbbaa99887766554433221100ffeeddcc' }));
	}
	const entries = [{ path: '/', kind: 'dir' }, { path: '/bin', kind: 'dir' }, { path: '/lib', kind: 'dir' }, { path: '/etc', kind: 'dir' }];
	const chunks = [];
	let off = 0;
	for (const [p, data, mode] of [...files, ...extra]) {
		entries.push({ path: p, kind: 'file', mode, offset: off, bytes: data.length, size: data.length });
		chunks.push(data);
		off += data.length;
	}
	entries.push({ path: '/etc/os-release', kind: 'symlink', target: '../usr/lib/os-release' });
	entries.push({ path: '/lib/ld-musl-x86_64.so.1', kind: 'symlink', target: 'libc.musl-x86_64.so.1' });
	const blob = Buffer.concat(chunks);
	return { manifest: { format: 'c6os-x64-alpine-image/1', source: 'self-test', blob: 'image.bin', blobBytes: blob.length, writable: ['/tmp'], entries }, blob };
}

export function selfTest() {
	const checks = [];
	const say = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });

	/* ---- the stage machinery and the verdict ------------------------- */
	const rows = makeRows();
	say('fresh rows are the five documented rows, in order',
		rows.length === 5 && rows.map((r) => r.id).join(',') === '1,1b,2,3,4' &&
		rows.every((r) => r.status === null), rows.map((r) => r.id).join(','));
	recordOutcome(rows, '1', PASS, 'rootfs is the image\'s own');
	recordOutcome(rows, '1b', PASS, 'stripped musl pair');
	say('a recorded PASS carries its reason verbatim',
		rows[0].status === PASS && rows[0].reason === 'rootfs is the image\'s own', rows[0].reason);
	recordOutcome(rows, '2', FAIL, 'unsupported_insns=3 at 0x401000');
	say('a FAIL reason survives newline flattening', rows[2].status === FAIL &&
		rows[2].reason === 'unsupported_insns=3 at 0x401000', rows[2].reason);
	recordOutcome(rows, '3', BLOCKED, 'guest trap at 0x11041453 reason 4');
	say('a BLOCKED row is distinct from a FAIL', rows[3].status === BLOCKED && rows[2].status === FAIL,
		`${rows[2].status} vs ${rows[3].status}`);
	finaliseRows(rows, 'the stage did not run');
	say('a row no stage recorded is BLOCKED, never a silent PASS', rows[4].status === BLOCKED,
		`${rows[4].id} -> ${rows[4].status}`);
	const verdict = renderVerdict(rows);
	const verdictRows = verdict.split('\n').filter((l) => /^\s+\S+\s{2,}\S/.test(l) &&
		/\s(PASS|FAIL|BLOCKED)\s/.test(l));
	say('the verdict block prints one line per row plus the exit sentence',
		verdictRows.length === rows.length && /exit 1/.test(verdict),
		`${verdictRows.length} row lines, ${verdict.split('\n').length} lines total`);
	say('one FAIL or BLOCKED means exit 1 (never 0)', exitCodeFor(rows) === 1, `exit ${exitCodeFor(rows)}`);
	const green = makeRows();
	for (const r of green) recordOutcome(green, r.id, PASS, 'ok');
	say('all five PASS means exit 0', exitCodeFor(green) === 0, `exit ${exitCodeFor(green)}`);
	say('an empty row list is exit 1, not a vacuous 0', exitCodeFor([]) === 1, `exit ${exitCodeFor([])}`);
	const t = tallyRows(rows);
	say('the tally counts every row', t.total === 5 && t.pass + t.fail + t.blocked === 5,
		`pass=${t.pass} fail=${t.fail} blocked=${t.blocked} total=${t.total}`);
	say('--json row ids are stable', JSON.stringify(ROWS.map((r) => r.id)) === '["1","1b","2","3","4"]',
		ROWS.map((r) => r.id).join(','));

	/* ---- CLI ---------------------------------------------------------- */
	const parsed = parseArgs(['--image', 'alpine:3.22', '--x64lang', '/x/y', '--timeout-ms', '1000']);
	say('CLI: --image/--x64lang/--timeout-ms parse', parsed.image === 'alpine:3.22' &&
		parsed.x64lang === path.resolve('/x/y') && parsed.timeoutMs === 1000,
		`${parsed.image} ${parsed.x64lang} ${parsed.timeoutMs}`);
	say('CLI: X64LANG_BIN is honoured, --x64lang wins over it',
		resolveX64lang({ x64lang: null }, { X64LANG_BIN: '/env/bin' }) === path.resolve('/env/bin') &&
		resolveX64lang({ x64lang: '/flag/bin' }, { X64LANG_BIN: '/env/bin' }) === path.resolve('/flag/bin'),
		'flag > env > default');
	say('CLI: the default work dir is derived from the image', workDirFor({ image: 'alpine:3.22' })
		.endsWith(path.join('c6os-goal-acceptance', 'alpine_3.22')), workDirFor({ image: 'alpine:3.22' }));

	/* ---- where the lifter comes from, and what a missing one says ----- */
	const noLifter = path.join(os.tmpdir(), 'c6os-goal-acceptance-no-such-lifter', 'x64lang');
	say('CLI: the default lifter is <repo>/build/x64lang, resolved from the tool not the cwd',
		DEFAULT_X64LANG === path.join(REPO, 'build', 'x64lang') && path.isAbsolute(DEFAULT_X64LANG) &&
		!DEFAULT_X64LANG.split(path.sep).includes('tmp') &&
		resolveX64lang({ x64lang: null }, {}) === DEFAULT_X64LANG,
		DEFAULT_X64LANG);
	const missingWhy = lifterMissingReason(noLifter);
	say('CLI: a missing lifter names the path it tried and both overrides',
		missingWhy.includes(noLifter) && missingWhy.includes('--x64lang') &&
		missingWhy.includes('X64LANG_BIN') && missingWhy.includes(`${CHAIN_DOC} §2`) &&
		missingWhy.includes(DEFAULT_X64LANG), missingWhy);
	const notExecWhy = lifterProblem('/x/bin/x64lang',
		{ exists: () => true, executable: () => { throw new Error('EACCES'); } });
	say('CLI: a non-executable lifter is the same BLOCKED shape and the same two ways out',
		/not executable/.test(notExecWhy) && notExecWhy.includes('/x/bin/x64lang') &&
		notExecWhy.includes('--x64lang') && notExecWhy.includes('X64LANG_BIN'), notExecWhy);
	let missingThrown = null;
	try { assertLifter(noLifter); } catch (err) { missingThrown = err; }
	say('CLI: an unusable lifter throws BLOCKED (a report row), never an unhandled spawn error',
		missingThrown && missingThrown.name === 'Blocked' &&
		missingThrown.message.includes(noLifter) && lifterProblem(process.execPath) === null,
		missingThrown ? `${missingThrown.name}: ${missingThrown.message}` : 'no throw');
	let usage = null;
	try { parseArgs(['--nope']); } catch (err) { usage = err; }
	say('CLI: an unknown flag is a usage error (exit 2)', usage && usage.code === 2, usage && usage.message.split('\n')[0]);

	/* ---- the container plan and the parser ---------------------------- */
	const c1 = synthContainer();
	const view = { manifest: c1.manifest, blob: c1.blob };
	const pair = checkContainerPair(view);
	say('container plan: the image pair is found in a /1 container', pair.ok &&
		pair.busybox.kind === 'file' && pair.libc.kind === 'file', pair.problems.join('; ') || 'ok');
	say('container plan: the musl loader symlink is reported', !!pair.interp &&
		pair.interp.kind === 'symlink' && pair.interp.target === 'libc.musl-x86_64.so.1',
		pair.interp ? `${pair.interp.kind} -> ${pair.interp.target}` : 'absent');
	const c2 = synthContainer({ withPair: false });
	const missingPair = checkContainerPair({ manifest: c2.manifest, blob: c2.blob });
	say('container plan: a container without the pair is refused by name', !missingPair.ok &&
		missingPair.problems.some((p) => /\/bin\/busybox is absent/.test(p)) &&
		missingPair.problems.some((p) => /libc\.musl-x86_64\.so\.1 is absent/.test(p)),
		missingPair.problems.join('; '));
	const bbEntry = c1.manifest.entries.find((e) => e.path === '/bin/busybox');
	const read = containerReadFile(view, '/bin/busybox');
	say('container read: /bin/busybox comes back byte-identical to the blob',
		read && read.length === bbEntry.bytes &&
		Buffer.compare(read, c1.blob.subarray(bbEntry.offset, bbEntry.offset + bbEntry.bytes)) === 0,
		read ? `${read.length} B` : 'null');
	say('container read: a symlinked path resolves through the container table',
		Buffer.compare(containerReadFile(view, '/etc/os-release'), Buffer.from('NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.8\n')) === 0,
		'..//usr/lib/os-release');
	say('container read: a missing path is null, not a throw', containerReadFile(view, '/nope') === null, 'null');

	/* ---- the ELF facts and the source-built guard --------------------- */
	const goodBb = synthElf();
	const goodLib = synthElf({ type: 3, interp: null, needed: [], soname: 'libc.musl-x86_64.so.1' });
	const goodFacts = readElfFacts(goodBb);
	say('ELF facts: a musl dynamic executable parses (interp, NEEDED, build-id)',
		goodFacts.ok && goodFacts.interp === '/lib/ld-musl-x86_64.so.1' &&
		goodFacts.needed.includes('libc.musl-x86_64.so.1') && !!goodFacts.buildId,
		goodFacts.ok ? formatFacts(goodFacts) : goodFacts.why);
	const good = guardPair(goodBb, goodLib);
	say('guard: the image-shaped musl pair is accepted', good.ok,
		good.problems.join('; ') || 'no problems');
	say('guard: formatFacts names the interp and NEEDED on one line',
		/interp \/lib\/ld-musl-x86_64\.so\.1/.test(formatFacts(goodFacts)) &&
		/NEEDED \[libc\.musl-x86_64\.so\.1\]/.test(formatFacts(goodFacts)), formatFacts(goodFacts));

	const glibcBb = synthElf({ interp: '/lib64/ld-linux-x86-64.so.2', needed: ['libc.so.6'] });
	const glibc = guardPair(glibcBb, goodLib);
	say('guard: a glibc interpreter is refused and named', !glibc.ok &&
		glibc.problems.some((p) => /interpreter \/lib64\/ld-linux/.test(p)),
		glibc.problems.join('; '));
	say('guard: a glibc NEEDED (libc.so.6) is refused', !glibc.ok &&
		glibc.problems.some((p) => /DT_NEEDED \[\]|no libc\.musl-\*/.test(p)), glibc.problems.join('; '));

	const staticBb = synthElf({ interp: null, needed: [], buildId: null });
	const staticGuard = guardPair(staticBb, goodLib);
	say('guard: a static ELF (no PT_INTERP) is refused as the probe fixture', !staticGuard.ok &&
		staticGuard.problems.some((p) => /no PT_INTERP/.test(p)), staticGuard.problems.join('; '));

	const armBb = synthElf({ machine: 183 });
	const arm = guardPair(armBb, goodLib);
	say('guard: a non-x86-64 machine is refused', !arm.ok &&
		arm.problems.some((p) => /aarch64, not x86-64/.test(p)), arm.problems.join('; '));

	const elf32 = Buffer.from(synthElf());
	elf32[4] = 1;
	const e32 = readElfFacts(elf32);
	say('ELF facts: ELF32 is refused with its class named', !e32.ok && /ELF class 1/.test(e32.why), e32.why);

	const text = readElfFacts(Buffer.from('this is a shell script, not an ELF file, and it is long enough ' +
		'to get past the header-length check on purpose\n', 'utf8'));
	say('ELF facts: a non-ELF is refused with its magic', !text.ok && /not an ELF: magic/.test(text.why), text.why);
	const short = readElfFacts(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]));
	say('ELF facts: a truncated file is refused, never a throw', !short.ok && /shorter than/.test(short.why), short.why);

	const debugBb = synthElf({ debug: true, comment: 'GCC: (GNU) 14.2.0' });
	const debugGuard = guardPair(debugBb, goodLib);
	say('guard: a source build with DWARF is refused and the sections are named', !debugGuard.ok &&
		debugGuard.problems.some((p) => /carries DWARF \(\.debug_info\)/.test(p)),
		debugGuard.problems.join('; '));
	const symBb = synthElf({ symtab: true });
	const symGuard = guardPair(symBb, goodLib);
	say('guard: an unstripped .symtab is refused as a locally linked binary', !symGuard.ok &&
		symGuard.problems.some((p) => /full \.symtab present/.test(p)), symGuard.problems.join('; '));

	const wrongLib = synthElf({ type: 3, interp: null, needed: [], soname: 'libc.so.6' });
	const wrongLibGuard = guardPair(goodBb, wrongLib);
	say('guard: a libc DSO whose SONAME is glibc\'s is refused', !wrongLibGuard.ok &&
		wrongLibGuard.problems.some((p) => /DT_SONAME "libc\.so\.6"/.test(p)), wrongLibGuard.problems.join('; '));
	const execLib = synthElf({ type: 2, interp: null, needed: [], soname: 'libc.musl-x86_64.so.1' });
	const execLibGuard = guardPair(goodBb, execLib);
	say('guard: a non-DYN libc is refused', !execLibGuard.ok &&
		execLibGuard.problems.some((p) => /ET_EXEC, not a shared object/.test(p)), execLibGuard.problems.join('; '));

	say('guard: a byte difference names both hashes', (() => {
		const r = guardPair(goodBb, goodLib, { busyboxSha256: 'a'.repeat(64), actualBusyboxSha256: 'b'.repeat(64) });
		return !r.ok && r.problems.some((p) => /does not equal the image's own/.test(p));
	})(), 'identity is a separate rule from the structure');

	const tree = looksLikeSourceTree(['Makefile', 'src', 'include', '.git', 'busybox.c'], { hasOsRelease: false });
	say('source tree: a build tree is recognised by its own markers', tree.sourceTree &&
		tree.hits.includes('Makefile') && tree.hits.includes('src'), tree.hits.join(','));
	const rootfsLike = looksLikeSourceTree(['bin', 'dev', 'etc', 'lib', 'usr', 'var'], { hasOsRelease: true });
	say('source tree: an alpine rootfs is not a source tree', !rootfsLike.sourceTree, rootfsLike.hits.join(',') || 'no markers');
	say('source tree: one marker plus /etc/os-release is not enough to refuse',
		!looksLikeSourceTree(['Makefile', 'bin', 'etc'], { hasOsRelease: true }).sourceTree, 'one marker + os-release');

	/* ---- the output parsers ------------------------------------------- */
	const statsLine = 'x64lang: stats backend=direct funcs=3865 blocks=54774 instructions=211370 ' +
		'syscalls=454 bytes=30467808 structured=2899 dispatcher=961 reachable=3860 plan=4192 ' +
		'direct_functions=3860 direct_insns=211370 unsupported_insns=0';
	const stats = parseStatsLine(statsLine);
	say('parser: unsupported_insns is read from the stats line', stats.unsupported_insns === 0,
		String(stats.unsupported_insns));
	say('parser: bytes is read from the stats line', stats.bytes === 30467808, String(stats.bytes));
	const surveyLine = 'x64lang: survey backend=direct plan=4192 reached=3860 emitted=4192 ' +
		'functions=4197 blocks=59369 refused=2 instructions=231740 first_refusal=0x000000001105428a';
	const survey = parseSurveyLine(surveyLine);
	say('parser: refused and first_refusal are read from the survey line',
		survey.refused === 2 && survey.first_refusal === '0x000000001105428a',
		`refused=${survey.refused} first=${survey.first_refusal}`);
	say('parser: a line without refused= yields null, never an invented 0',
		parseSurveyLine('x64lang: survey backend=direct plan=1').refused === null, 'null');
	say('parser: a line without unsupported_insns= yields null',
		parseStatsLine('x64lang: stats backend=direct funcs=1').unsupported_insns === null, 'null');
	say('parser: the last stats line wins (the survey re-prints one)',
		parseStatsLine('x64lang: stats bytes=0 unsupported_insns=9\nx64lang: stats bytes=7 unsupported_insns=0')
			.unsupported_insns === 0 && parseStatsLine('x64lang: stats bytes=0 unsupported_insns=9\n' +
			'x64lang: stats bytes=7 unsupported_insns=0').bytes === 7, 'last line');

	/* ---- the verdict of the real goal shape --------------------------- */
	const goalRows = makeRows();
	recordOutcome(goalRows, '1', PASS, 'busybox 6dcd5f01… is the image\'s own');
	recordOutcome(goalRows, '1b', PASS, 'stripped musl pair');
	recordOutcome(goalRows, '2', PASS, 'refused=0 unsupported_insns=0');
	recordOutcome(goalRows, '3', BLOCKED, 'guest trap at 0x11041453 reason 4');
	recordOutcome(goalRows, '4', PASS, 'byte-identical');
	say('a wall in stage 3 keeps stages 1/1b/2/4 reportable and exits 1',
		exitCodeFor(goalRows) === 1 && renderVerdict(goalRows).includes('guest trap at 0x11041453 reason 4'),
		`exit ${exitCodeFor(goalRows)}`);

	/* ---- stage 3's wiring: the goal's four, in order, and its verdict --- */
	const goalFlags = goalCaseFlags();
	say('stage 3 drives exactly the goal\'s four --argv/--label pairs, in the goal\'s order',
		JSON.stringify(goalFlags) === JSON.stringify([
			'--argv', 'busybox,echo,hello', '--label', 'echo hello',
			'--argv', 'busybox,--list', '--label', '--list',
			'--argv', 'busybox,sh,-c,echo hi', '--label', "sh -c 'echo hi'",
			'--argv', 'busybox,df,-h', '--label', 'df -h',
		]), goalFlags.join(' '));

	const goalRow = (i, verdict, extra = {}) => ({
		id: `argv-${i + 1}`,
		command: GOAL_CASES[i].label,
		argv: GOAL_CASES[i].argv.slice(),
		compare: 'bytes',
		native: { exitCode: 0, bytes: [6, 2031, 2, 6023][i] },
		wasm: verdict === BLOCKED ? null : { exitCode: 0, bytes: [6, 2031, 0, 67][i] },
		verdict,
		checks: [],
		note: null,
		...extra,
	});
	const allPass = GOAL_CASES.map((_, i) => goalRow(i, PASS));
	say('stage 3: all four rows PASS is PASS, and the case-wiring check accepts the goal\'s four',
		goalCaseMismatch(allPass) === null && goalStageVerdict(allPass, 'alpine:3.22').status === PASS,
		goalStageVerdict(allPass, 'alpine:3.22').reason);
	say('stage 4 still finds its Docker reference: the goal\'s --list row, matched by argv not by the plan id',
		listReferenceCase(allPass) === allPass[1] && allPass[1].id === 'argv-2' &&
		listReferenceCase([]) === null,
		`${listReferenceCase(allPass) && listReferenceCase(allPass).id} ` +
			JSON.stringify(listReferenceCase(allPass) && listReferenceCase(allPass).argv));
	const blockedRows = GOAL_CASES.map((_, i) => goalRow(i, i === 2 ? BLOCKED : PASS,
		i === 2 ? { note: 'lift-side trap: guest trap at 0x10047ed9 reason 4' } : {}));
	const blockedVerdict = goalStageVerdict(blockedRows);
	say('stage 3: a BLOCKED sub-row makes the stage BLOCKED with the trap address in the summary',
		blockedVerdict.status === BLOCKED && /sh -c 'echo hi'/.test(blockedVerdict.reason) &&
		/0x10047ed9/.test(blockedVerdict.reason) && /reason 4/.test(blockedVerdict.reason),
		blockedVerdict.reason);
	const enosysRows = GOAL_CASES.map((_, i) => goalRow(i, i === 2 ? BLOCKED : PASS,
		i === 2 ? { note: 'host is missing a syscall the guest needs (-ENOSYS)' } : {}));
	const enosysVerdict = goalStageVerdict(enosysRows);
	say('stage 3: an unimplemented syscall is named in the BLOCKED summary, not reduced to a count',
		enosysVerdict.status === BLOCKED && /-ENOSYS/.test(enosysVerdict.reason), enosysVerdict.reason);
	const failRows = GOAL_CASES.map((_, i) => goalRow(i, i === 3 ? FAIL : PASS,
		i === 3 ? { checks: [{ rule: 'merged-write-order', ok: false, detail: 'lengths differ' }] } : {}));
	const failVerdict = goalStageVerdict(failRows);
	say('stage 3: a FAIL sub-row makes the stage FAIL and names the byte mismatch (both lengths)',
		failVerdict.status === FAIL && /df -h/.test(failVerdict.reason) &&
		/byte mismatch/.test(failVerdict.reason) && /67 B/.test(failVerdict.reason) &&
		/6023 B/.test(failVerdict.reason), failVerdict.reason);
	const mixedRows = GOAL_CASES.map((_, i) => goalRow(i, i === 2 ? BLOCKED : (i === 3 ? FAIL : PASS),
		i === 2 ? { note: 'lift-side trap: guest trap at 0x10047ed9 reason 4' }
			: (i === 3 ? { checks: [{ rule: 'merged-write-order', ok: false, detail: 'lengths differ' }] } : {})));
	const mixedVerdict = goalStageVerdict(mixedRows);
	say('stage 3: a BLOCKED row wins over a FAIL row and the summary names both causes',
		mixedVerdict.status === BLOCKED && /0x10047ed9/.test(mixedVerdict.reason) &&
		/byte mismatch/.test(mixedVerdict.reason), mixedVerdict.reason);
	const planRows = GOAL_CASES.map((_, i) => goalRow(i, PASS));
	planRows[0] = { ...planRows[0], id: 'ls-root', command: 'ls /', argv: ['ls', '/'] };
	const planMismatch = goalCaseMismatch(planRows);
	say('stage 3: a green verdict on the plan §5 four instead of the goal\'s four is refused, naming the row',
		!!planMismatch && /row 1/.test(planMismatch) && /ls \//.test(planMismatch), planMismatch);
	say('stage 3: no case rows is BLOCKED, never a vacuous PASS',
		goalStageVerdict([]).status === BLOCKED && goalStageVerdict([]).reason.length > 0,
		goalStageVerdict([]).reason);

	/* ---- the product artifact: stage 2 lifts with --lift-all, and the
	 * default walk stays printed without ever deciding anything ---------- *
	 * The harness used to lift the reachable-only artifact while the product
	 * path (tools/x64-docker-guest.mjs) lifts with `--lift-all`.  These checks
	 * pin the correction offline: no docker, no guest, no artifact on disk. */
	const productArgs = liftArgsFor({
		busyboxPath: '/r/bin/busybox', libcPath: '/r/lib/libc.musl-x86_64.so.1',
		mode: 'lift', outPath: '/w/guest.wasm',
	});
	const walkArgs = liftArgsFor({
		busyboxPath: '/r/bin/busybox', libcPath: '/r/lib/libc.musl-x86_64.so.1',
		mode: 'lift', outPath: '/w/guest.default.wasm', liftAll: false,
	});
	const surveyArgs = liftArgsFor({
		busyboxPath: '/r/bin/busybox', libcPath: '/r/lib/libc.musl-x86_64.so.1', mode: 'survey',
	});
	say('stage 2 lifts with --lift-all (the product path) for both the lift and the survey',
		productArgs.includes(LIFT_ALL_FLAG) && surveyArgs.includes(LIFT_ALL_FLAG) &&
		productArgs.join(' ').indexOf('--backend=direct --soft-mmu --lift-all') >= 0,
		productArgs.join(' '));
	say('the default walk is exactly the same command with --lift-all removed (one flag apart)',
		JSON.stringify(walkArgs) === JSON.stringify(productArgs.filter((a) => a !== LIFT_ALL_FLAG)
			.map((a) => (a === '/w/guest.wasm' ? '/w/guest.default.wasm' : a))),
		walkArgs.join(' '));
	const liftReason = liftRowReason({ refused: 0, unsupported: 0, bytes: 33021601, sha256: 'a'.repeat(64) });
	say('the stage-2 row detail names the product path and the tool that emits it',
		liftReason.includes(LIFT_ALL_FLAG) && liftReason.includes(PRODUCT_LIFT_TOOL) &&
		/product/i.test(liftReason) && /refused=0/.test(liftReason) && /33021601 B/.test(liftReason),
		liftReason);
	const walkNote = defaultWalkNote({ bytes: 32739607, reachable: 3860 });
	say('the default-walk informational line keeps its size and reachable= and says it is not the artifact',
		walkNote.includes('32739607 B') && walkNote.includes('reachable=3860') &&
		/NOT the acceptance artifact/.test(walkNote) && walkNote.includes(LIFT_ALL_FLAG),
		walkNote);
	say('the default-walk line names the two value-only forms and the sh -c trap, pointing at the plan docs',
		/two value-only forms/.test(walkNote) && /sh -c 'echo hi'/.test(walkNote) &&
		/docs\/x64lang-direct-d3-plan\.md/.test(walkNote) &&
		/docs\/x64lang-s5-tcb-argv-plan\.md/.test(walkNote), walkNote);
	const walkErrorNote = defaultWalkNote({ bytes: null, reachable: null, error: 'exit 1: refused' });
	say('the default-walk line is still produced when the walk itself errors (it never disappears)',
		/did not finish/.test(walkErrorNote) && /NOT the acceptance artifact/.test(walkErrorNote) &&
		/size unknown/.test(walkErrorNote) && walkErrorNote.includes(LIFT_ALL_FLAG), walkErrorNote);
	say('stage 3 cannot PASS a guest lifted without --lift-all: the guard names the flag and the tool',
		!!productArtifactProblem({ path: '/w/guest.default.wasm', liftAll: false }) &&
		productArtifactProblem({ path: '/w/guest.default.wasm', liftAll: false }).includes(LIFT_ALL_FLAG) &&
		productArtifactProblem({ path: '/w/guest.default.wasm', liftAll: false }).includes(PRODUCT_LIFT_TOOL) &&
		productArtifactProblem({ path: '/w/guest.wasm', liftAll: true }) === null &&
		productArtifactProblem(null) !== null,
		productArtifactProblem({ path: '/w/guest.default.wasm', liftAll: false }));
	say('the parser reads reachable= for the default-walk line, and null when the line has none',
		parseStatsLine(statsLine).reachable === 3860 &&
		parseStatsLine('x64lang: stats bytes=1').reachable === null,
		String(parseStatsLine(statsLine).reachable));
	/* The wiring, not just the builders: stage 2 must construct the product
	 * lift, construct the walk with liftAll:false, and print the note.  Read
	 * from this file's own source — no run, no artifact. */
	const ownSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
	const stageLiftText = ownSource.slice(ownSource.indexOf('async function stageLift'),
		ownSource.indexOf("The lifter's own line"));
	say('stage 2 wires it: liftArgsFor for the product lift, liftAll:false for the walk, and prints the note',
		(stageLiftText.match(/liftArgsFor\(/g) || []).length >= 3 &&
		/liftAll: false/.test(stageLiftText) && /defaultWalkNote\(/.test(stageLiftText) &&
		/ctx\.defaultWalk\.note/.test(stageLiftText) && /ctx\.defaultWalk\s*=/.test(stageLiftText),
		'stageLift source');

	/* ---- the df row's §5.3.2 channel ------------------------------------ *
	 * The gate's explicit --argv rows are byte-only by design, so `df -h` is
	 * FAIL there forever (67 B header vs 6023 B container table).  The row is
	 * decided by s5-df-columns instead; these checks pin that wiring offline,
	 * with synthetic rows — no docker, no guest, no network. */
	const dfRawFail = goalRow(3, FAIL, {
		checks: [{ rule: 'merged-write-order', ok: false, detail: 'lengths differ' }],
	});
	const channelPass = {
		tool: 's5-df-columns', section: '§5.3.2', status: PASS,
		note: 'PASS via §5.3.2: the header is identical and every difference is in the excluded columns',
		rawBytesOk: false, viaExclusion: true, nativeBytes: 6023, wasmBytes: 67,
	};
	say('stage 3: the §5.3.2 channel owns the df -h row (matched by argv) and no other row',
		isDfRow(GOAL_CASES[3]) && !isDfRow(GOAL_CASES[0]) &&
		!isDfRow({ argv: ['busybox', 'df', '-h', '/'] }) && isDfRow({ argv: ['busybox', 'df', '-h'] }),
		JSON.stringify(GOAL_CASES.map(isDfRow)));
	const chanRows = [goalRow(0, PASS), goalRow(1, PASS), goalRow(2, PASS), dfRawFail];
	const chanVerdict = goalStageVerdict(chanRows, 'alpine:3.22', channelPass);
	const dfDec = chanVerdict.rows.find((d) => d.df) || {};
	say('stage 3: raw df FAIL + channel PASS is stage PASS, and the df row is marked via-exclusion',
		chanVerdict.status === PASS && dfDec.status === PASS && dfDec.viaExclusion === true &&
		dfDec.rawVerdict === FAIL, `${chanVerdict.status} via=${dfDec.viaExclusion} raw=${dfDec.rawVerdict}`);
	say('stage 3: that PASS names the channel as the decider and keeps the raw byte numbers',
		/s5-df-columns/.test(chanVerdict.reason) && /PASS via §5\.3\.2/.test(chanVerdict.reason) &&
		/byte-only FAIL/.test(chanVerdict.reason) && /67 B/.test(chanVerdict.reason) &&
		/6023 B/.test(chanVerdict.reason), chanVerdict.reason);
	const chanFail = {
		...channelPass, status: FAIL, viaExclusion: false,
		note: 'header-labels: native ["Filesystem", …] vs wasm ["Filesystem", …]',
	};
	const chanFailVerdict = goalStageVerdict(chanRows, 'alpine:3.22', chanFail);
	say('stage 3: a channel FAIL makes the stage FAIL and names the channel and the rule',
		chanFailVerdict.status === FAIL && /df -h/.test(chanFailVerdict.reason) &&
		/s5-df-columns/.test(chanFailVerdict.reason) && /header-labels/.test(chanFailVerdict.reason) &&
		/67 B/.test(chanFailVerdict.reason) && /6023 B/.test(chanFailVerdict.reason),
		chanFailVerdict.reason);
	const chanBlockedCause = 'df -h: the guest did not run (guest trap at 0x10046d9d reason 4)';
	const chanBlocked = { ...channelPass, status: BLOCKED, viaExclusion: false, note: chanBlockedCause, rawBytesOk: null };
	const chanBlockedVerdict = goalStageVerdict(chanRows, 'alpine:3.22', chanBlocked);
	say('stage 3: a channel BLOCKED makes the stage BLOCKED with the channel\'s cause named',
		chanBlockedVerdict.status === BLOCKED && chanBlockedVerdict.reason.includes(chanBlockedCause) &&
		/s5-df-columns/.test(chanBlockedVerdict.reason), chanBlockedVerdict.reason);
	const blockedShRows = [goalRow(0, PASS), goalRow(1, PASS),
		goalRow(2, BLOCKED, { note: 'lift-side trap: guest trap at 0x10047ed9 reason 4' }), dfRawFail];
	const blockedShVerdict = goalStageVerdict(blockedShRows, 'alpine:3.22', channelPass);
	say('stage 3: a BLOCKED stage still says the df row was decided by the §5.3.2 channel',
		blockedShVerdict.status === BLOCKED && /0x10047ed9/.test(blockedShVerdict.reason) &&
		/s5-df-columns/.test(blockedShVerdict.reason) && /PASS via §5\.3\.2/.test(blockedShVerdict.reason),
		blockedShVerdict.reason);
	const rawBlockedRows = [goalRow(0, PASS), goalRow(1, PASS), goalRow(2, PASS),
		goalRow(3, BLOCKED, { note: 'the guest did not run for df -h' })];
	const rawBlockedVerdict = goalStageVerdict(rawBlockedRows, 'alpine:3.22', channelPass);
	const rawBlockedDf = rawBlockedVerdict.rows.find((d) => d.df) || {};
	say('stage 3: the channel still decides df when the raw row is BLOCKED, and the raw row is reported',
		rawBlockedVerdict.status === PASS && rawBlockedDf.status === PASS &&
		rawBlockedDf.rawVerdict === BLOCKED && /byte-only BLOCKED/.test(rawBlockedDf.cause || ''),
		rawBlockedDf.cause);
	say('stage 3: the raw df numbers are printed in the PASS, FAIL and BLOCKED channel outcomes',
		[channelPass, chanFail, chanBlocked].every((c) => {
			const t = dfChannelFacts(dfRawFail, c).rawText;
			return /67 B/.test(t) && /6023 B/.test(t) && /byte-only FAIL/.test(t);
		}), dfChannelFacts(dfRawFail, channelPass).rawText);
	say('stage 3: the channel classifier keeps BLOCKED apart from a byte FAIL and keeps a FAIL\'s rule',
		(() => {
			const blocked = dfChannelOutcome({ rc: 1, out: 's5-df-columns: BLOCKED — df -h: guest trap at 0x1\n' });
			const failed = dfChannelOutcome({ rc: 1, out: '', doc: {
				verdict: FAIL, rawBytesIdentical: false, viaExclusion: false,
				native: { bytes: 6023 }, wasm: { bytes: 67 },
				checks: [{ rule: 'header', ok: false, detail: 'native "a" vs wasm "b"' }],
			} });
			const env = dfChannelOutcome({ rc: 2, out: 'unknown argument --x\n' });
			return blocked.status === BLOCKED && /guest trap at 0x1/.test(blocked.note || '') &&
				failed.status === FAIL && failed.nativeBytes === 6023 && failed.wasmBytes === 67 &&
				/header/.test(failed.note || '') && env.status === BLOCKED;
		})(), 'BLOCKED != FAIL');
	say('stage 3: the channel classifier records via-exclusion, never a bare PASS',
		dfChannelOutcome({ rc: 0, doc: {
			verdict: PASS, note: 'PASS via §5.3.2: header identical', rawBytesIdentical: false,
			viaExclusion: true, native: { bytes: 6023 }, wasm: { bytes: 67 }, checks: [],
		} }).viaExclusion === true, 'viaExclusion');

	return checks;
}

export function runSelfTest(log = console.log) {
	const checks = selfTest();
	let passed = 0;
	for (const c of checks) {
		if (c.ok) passed += 1;
		log(`${c.ok ? 'ok   ' : 'FAIL '} ${c.label}`);
		if (!c.ok && c.detail) log('       ' + c.detail);
	}
	log('');
	log(`self-test: ${passed}/${checks.length} checks behaved as specified` +
		(passed === checks.length ? ' — PASS' : ` — FAIL (${checks.length - passed} failed)`));
	log('self-test: no docker, no guest, no network, no artifact on disk');
	return { passed, total: checks.length, failed: checks.length - passed };
}

/* ------------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------------ */
async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`${TOOL}: ${err.message}`);
		return err.code || EXIT_USAGE;
	}
	if (opts.help) {
		console.log(USAGE.trimEnd());
		return EXIT_OK;
	}
	if (opts.selfTest) {
		const r = runSelfTest((s) => console.log(s));
		return r.failed ? EXIT_FAIL : EXIT_OK;
	}
	const work = workDirFor(opts);
	const x64lang = resolveX64lang(opts);
	if (opts.dryRun) {
		const plan = dryRunPlan(opts);
		printDryRun(opts, plan);
		return EXIT_OK;
	}

	if (!fs.existsSync(IMAGE_TOOL)) {
		console.error(`${TOOL}: tools/x64-docker-image.mjs is missing from this tree; nothing can run`);
		return EXIT_FAIL;
	}
	if (opts.clean) fs.rmSync(work, { recursive: true, force: true });
	fs.mkdirSync(work, { recursive: true });

	console.log(`${TOOL}: the goal as one command`);
	console.log(`  image      ${opts.image}`);
	console.log(`  x64lang    ${x64lang}${lifterProblem(x64lang) ? '  (UNUSABLE: row 2 will be BLOCKED and says why)' : ''}`);
	console.log(`  work       ${work}`);
	console.log(`  chain      ${CHAIN_DOC} §1 (${chainPatchCount()} patches) / §5 (the dynamic image) / §6 (this gate)`);
	console.log(`  rows       ${ROWS.map((r) => `${r.id} ${r.name}`).join(' | ')}`);
	console.log('');

	const rows = makeRows();
	const ctx = { opts, work, x64lang };
	const doc = {
		tool: TOOL,
		schema: SCHEMA,
		image: opts.image,
		x64lang,
		work,
		rowPlan: ROWS.map((r) => ({ id: r.id, name: r.name, proves: r.proves })),
	};
	try {
		await runStages(rows, ctx);
	} finally {
		console.log(renderVerdict(rows));
		doc.verdict = {
			rows: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, reason: r.reason })),
			tally: tallyRows(rows),
			exit: exitCodeFor(rows),
			text: renderVerdict(rows),
		};
		if (ctx.image) doc.imageResolved = ctx.image;
		if (ctx.x64langInfo) doc.x64lang = ctx.x64langInfo;
		if (ctx.imageContainer) doc.imageContainer = ctx.imageContainer;
		if (ctx.busybox) doc.busybox = ctx.busybox;
		if (ctx.libc) doc.libc = ctx.libc;
		if (ctx.guard) doc.guard = { ok: ctx.guard.ok, problems: ctx.guard.problems, notes: ctx.guard.notes };
		if (ctx.guest) doc.lift = ctx.guest;
		/* The default walk keeps its own informational record: its size and
		 * `reachable=` sit beside the product artifact, never as a verdict. */
		if (ctx.defaultWalk) doc.defaultWalk = ctx.defaultWalk;
		if (ctx.s5Cases) {
			doc.cases = ctx.s5Cases.map((c) => ({
				id: c.id, command: c.command, verdict: c.verdict,
				native: c.native ? { exitCode: c.native.exitCode, bytes: c.native.bytes, sha256: c.native.mergedSha256 } : null,
				wasm: c.wasm ? { exitCode: c.wasm.exitCode, bytes: c.wasm.bytes, sha256: c.wasm.mergedSha256 } : null,
				note: c.note,
			}));
		}
		/* The df row's decider, kept beside the byte rows so a PASS cannot be
		 * re-read as "df matched the container byte-for-byte". */
		if (ctx.dfChannel) doc.dfChannel = ctx.dfChannel;
		if (ctx.pageBoot) doc.pageBoot = ctx.pageBoot;
		if (opts.json) {
			fs.mkdirSync(path.dirname(opts.json), { recursive: true });
			fs.writeFileSync(opts.json, JSON.stringify(doc, null, 2) + '\n');
			console.log(`\n${TOOL}: wrote ${opts.json}`);
		}
		console.log(`${TOOL}: work dir kept: ${work} — the printed commands re-run from here ` +
			`(empty it before the next run with --clean)`);
	}
	return exitCodeFor(rows);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main().then((code) => {
		process.exitCode = code;
	}, (err) => {
		console.error(`${TOOL}: ${String((err && err.message) || err).split('\n')[0]}`);
		process.exitCode = EXIT_FAIL;
	});
}