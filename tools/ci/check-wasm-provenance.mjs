#!/usr/bin/env node
/*
 * check-wasm-provenance.mjs — the artifact gate behind
 * `make check-wasm-provenance`.
 *
 * The page ships four binaries (x64lang-lifted Alpine BusyBox guest, gzip-only
 * uya-agent TUI module, c6os wasm kernel, Alpine image pair) that cannot be
 * rebuilt in CI.  Their size/sha256 used to be hand-copied into
 * web/x64-alpine/README.md and docs/x64lang-soft-mmu-page.md, and the copies
 * drifted (three generations of the same file were published at once).
 *
 * docs/PROVENANCE.md now owns the pins in one machine-readable JSON block.
 * This script is the contract between that record, the bytes on disk and every
 * published table:
 *
 *   1. artifact pins   — recompute size+sha256 for each record entry and fail
 *                        with `published X, actual Y, file Z` on drift;
 *                        `expands_to` inflates the gzip-only agent and checks
 *                        the expanded bytes/digest the same way;
 *   2. published tables — every `mode: "generated"` block is regenerated from
 *                        the record and compared byte for byte; `--update`
 *                        rewrites it.  `mode: "watch"` files are scanned for
 *                        superseded digests and reported as named warnings;
 *   3. applet manifest — boots the shipped guest through the page adapter and
 *                        compares `busybox --list` with the record exactly,
 *                        and checks every `not_built_in` name is absent;
 *   4. cross-checks   — independent pins elsewhere in the tree (the dist
 *                        builder's GZIP_ASSETS) must agree;
 *   5. named warnings — `known_mismatch` entries (today: the shipped kernel is
 *                        a different source generation) are printed as
 *                        `warn <name>:` and never silently pass; `--strict`
 *                        promotes them to failures.
 *
 * Usage:
 *   node tools/ci/check-wasm-provenance.mjs [--root DIR]
 *   node tools/ci/check-wasm-provenance.mjs --update
 *   node tools/ci/check-wasm-provenance.mjs --strict [--verbose]
 *   node tools/ci/check-wasm-provenance.mjs --no-guest-probe
 *   node tools/ci/check-wasm-provenance.mjs --list
 *
 * Exit codes: 0 verified (named warnings allowed), 1 drift, 2 usage/record
 * error.  Read-only unless --update is given.
 */
import { createHash } from 'node:crypto';
import { existsSync, promises as fsp, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const RECORD_REL = path.join('docs', 'PROVENANCE.md');
const JSON_BEGIN = '<!-- provenance:json:begin -->';
const JSON_END = '<!-- provenance:json:end -->';

const argv = process.argv.slice(2);
let root = REPO;
let update = false;
let strict = false;
let verbose = false;
let guestProbe = true;
let listOnly = false;
for (let i = 0; i < argv.length; i += 1) {
	switch (argv[i]) {
		case '--root': root = path.resolve(argv[++i]); break;
		case '--update': update = true; break;
		case '--strict': strict = true; break;
		case '--verbose': verbose = true; break;
		case '--no-guest-probe': guestProbe = false; break;
		case '--list': listOnly = true; break;
		case '-h':
		case '--help':
			process.stdout.write('usage: node tools/ci/check-wasm-provenance.mjs ' +
				'[--root DIR] [--update] [--strict] [--verbose] ' +
				'[--no-guest-probe] [--list]\n');
			process.exit(0);
			break;
		default:
			process.stderr.write('[provenance] unknown argument: ' + argv[i] + '\n');
			process.exit(2);
	}
}

const errors = [];
const warnings = [];
const notes = [];
const okLines = [];

const rel = (p) => path.relative(root, p).split(path.sep).join('/');
const fmt = (n) => Number(n).toLocaleString('en-US');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }
function note(msg) { notes.push(msg); }
function ok(msg) { okLines.push(msg); if (verbose) process.stdout.write('[provenance] ok ' + msg + '\n'); }
function log(msg) { process.stdout.write('[provenance] ' + msg + '\n'); }

/* ---------------------------------------------------------------- record */
const recordPath = path.join(root, RECORD_REL);
if (!existsSync(recordPath)) {
	process.stderr.write('[provenance] missing record: ' + rel(recordPath) + '\n');
	process.exit(2);
}
const recordText = readFileSync(recordPath, 'utf8');

function parseRecord(text) {
	const a = text.indexOf(JSON_BEGIN);
	const b = text.indexOf(JSON_END);
	if (a < 0 || b < 0 || b < a) {
		throw new Error('record is missing the ' + JSON_BEGIN + ' / ' + JSON_END + ' markers');
	}
	const body = text.slice(a + JSON_BEGIN.length, b).trim();
	const m = /^```json[^\n]*\n([\s\S]*?)\n```$/.exec(body);
	if (!m) throw new Error('record has no fenced ```json block between the markers');
	return JSON.parse(m[1]);
}

function renderRecordText(text, rec) {
	const a = text.indexOf(JSON_BEGIN);
	const b = text.indexOf(JSON_END);
	const before = text.slice(0, a + JSON_BEGIN.length);
	const after = text.slice(b);
	return before + '\n```json\n' + JSON.stringify(rec, null, 2) + '\n```\n' + after;
}

let rec;
try {
	rec = parseRecord(recordText);
} catch (err) {
	process.stderr.write('[provenance] cannot read ' + RECORD_REL + ': ' +
		((err && err.message) || err) + '\n');
	process.exit(2);
}
if (!Array.isArray(rec.artifacts) || !rec.artifacts.length) {
	process.stderr.write('[provenance] ' + RECORD_REL + ': artifacts[] is empty\n');
	process.exit(2);
}
if (rec.schema !== 'c6os-wasm-provenance/1') {
	warn('schema: record says "' + rec.schema + '", this checker expects c6os-wasm-provenance/1');
}

if (listOnly) {
	for (const a of rec.artifacts) {
		process.stdout.write(a.id + '\t' + a.path + '\t' + fmt(a.bytes) + ' B\t' + a.sha256 + '\n');
	}
	const am = rec.applet_manifest;
	if (am) process.stdout.write('applets\t' + am.probe_argv.join(' ') + '\t' + am.count + '\n');
	process.exit(0);
}

/* ------------------------------------------------------- published tables */
function renderArtifactTable(r) {
	const lines = ['| artifact | bytes | sha256 |', '| --- | ---: | --- |'];
	for (const a of r.artifacts) {
		lines.push('| `' + a.path + '` | ' + fmt(a.bytes) + ' | `' + a.sha256 + '` |');
		if (a.expands_to) {
			lines.push('| `' + a.expands_to.path + '` (inflated from the shipped `.gz`; not committed) | ' +
				fmt(a.expands_to.bytes) + ' | `' + a.expands_to.sha256 + '` |');
		}
	}
	return lines.join('\n');
}

function renderAppletBlock(r) {
	const am = r.applet_manifest;
	const quoted = (list) => list.map((x) => '`' + x + '`');
	const lines = [];
	lines.push('Shipped guest `' + am.probe_argv.join(' ') + '` — ' + am.count +
		' applets, checked by booting the emitted artifact:');
	lines.push('');
	for (let i = 0; i < am.applets.length; i += 8) {
		lines.push(quoted(am.applets.slice(i, i + 8)).join(' '));
	}
	lines.push('');
	lines.push('Not built in (the same probe checks each name is absent): ' +
		quoted(am.not_built_in).join(' '));
	lines.push('');
	lines.push('`curl` is the `/usr/bin/curl` POSIX-sh wrapper plus the `$ENV`-injected ' +
		'`curl()` function, not a BusyBox applet; `nproc` is absent, so `/proc/cpuinfo` ' +
		"is probed with `grep -c '^processor'`.");
	return lines.join('\n');
}

function renderBlock(kind, r) {
	if (kind === 'artifacts') return renderArtifactTable(r);
	if (kind === 'applets') return renderAppletBlock(r);
	throw new Error('unknown generated block kind "' + kind + '"');
}

function findMarkers(text, begin, end) {
	const a = text.indexOf(begin);
	const b = text.indexOf(end);
	if (a < 0 || b < 0 || b < a) return null;
	return { inner: text.slice(a + begin.length, b), before: text.slice(0, a + begin.length), after: text.slice(b) };
}

function compareBlock(file, kind, begin, end, rendered) {
	const text = readFileSync(path.join(root, file), 'utf8');
	const found = findMarkers(text, begin, end);
	if (!found) {
		fail('published table: ' + file + ' has no "' + begin + '" / "' + end +
			'" markers for the ' + kind + ' block (add them, then run --update)');
		return;
	}
	const published = found.inner.replace(/^\n+/, '').replace(/\n+$/, '');
	if (published === rendered) {
		ok('table ' + file + ' (' + kind + ') matches ' + RECORD_REL);
		return;
	}
	const pub = published.split('\n');
	const act = rendered.split('\n');
	let at = 0;
	while (at < pub.length && at < act.length && pub[at] === act[at]) at += 1;
	fail('drift: published table in ' + file + ' (' + kind + ') does not match ' + RECORD_REL +
		'; first difference at line ' + (at + 1) + ': published ' +
		JSON.stringify(pub[at] === undefined ? '(end)' : pub[at]) + ', actual ' +
		JSON.stringify(act[at] === undefined ? '(end)' : act[at]) +
		'; run `make check-wasm-provenance-update`');
}

/* ------------------------------------------------------------- artifacts */
function actualFor(artifact) {
	const file = path.join(root, artifact.path);
	if (!existsSync(file)) return { missing: true, file };
	const st = statSync(file);
	if (!st.isFile()) return { missing: true, file };
	const bytes = readFileSync(file);
	return { missing: false, file, size: st.size, bytes, sha: sha256(bytes) };
}

const toUpdate = [];

/* While abi/wasm-linux/* is in flight another worker keeps replacing the
 * shipped kernel.  An artifact marked `repin_pending` reports a pin mismatch as
 * a named warning instead of a hard failure, so the gate states the truth (the
 * published pin is stale) without chasing a file that is being rewritten.  The
 * integrator removes the flag (and known_mismatch) with the final --update. */
function reportPinDrift(a, msg) {
	if (a.repin_pending) {
		warn('kernel-generation (repin pending): ' + msg +
			' — the artifact is being replaced while abi/wasm-linux/* lands; run ' +
			'`make check-wasm-provenance-update` after it settles');
	} else {
		fail(msg);
	}
}

function verifyArtifact(a) {
	const got = actualFor(a);
	if (got.missing) {
		fail('drift: published ' + fmt(a.bytes) + ' B / sha256 ' + a.sha256 +
			', actual (file missing), file ' + a.path);
		return;
	}
	let dirty = false;
	if (got.size !== a.bytes) {
		reportPinDrift(a, 'drift: published ' + fmt(a.bytes) + ' B, actual ' +
			fmt(got.size) + ' B, file ' + a.path);
		dirty = true;
	}
	if (got.sha !== a.sha256) {
		reportPinDrift(a, 'drift: published sha256 ' + a.sha256 + ', actual sha256 ' +
			got.sha + ', file ' + a.path);
		dirty = true;
	}
	if (a.expands_to) {
		let expanded;
		try {
			expanded = zlib.gunzipSync(got.bytes);
		} catch (err) {
			fail('drift: published expanded ' + fmt(a.expands_to.bytes) + ' B / sha256 ' +
				a.expands_to.sha256 + ', actual (does not gunzip: ' +
				((err && err.message) || err) + '), file ' + a.path);
			return;
		}
		const ex = { size: expanded.length, sha: sha256(expanded) };
		if (ex.size !== a.expands_to.bytes) {
			reportPinDrift(a, 'drift: published ' + fmt(a.expands_to.bytes) +
				' B, actual ' + fmt(ex.size) + ' B, file ' + a.path +
				' (inflated from the shipped .gz)');
			dirty = true;
		}
		if (ex.sha !== a.expands_to.sha256) {
			reportPinDrift(a, 'drift: published sha256 ' + a.expands_to.sha256 +
				', actual sha256 ' + ex.sha + ', file ' + a.path +
				' (inflated from the shipped .gz)');
			dirty = true;
		}
	}
	if (update && dirty) toUpdate.push({ artifact: a, got });
	if (!dirty && !update) {
		ok('artifact ' + a.id + ' ' + fmt(got.size) + ' B ' + got.sha.slice(0, 12) +
			'… ' + a.path);
	}
}

/* ---------------------------------------------------------------- inputs */
function verifyInputs(a) {
	const record = a.record || {};
	for (const inp of record.inputs || []) {
		const isRepo = inp.location === 'repo';
		const file = isRepo ? path.join(root, inp.path) : path.resolve(inp.path);
		if (!existsSync(file)) {
			if (isRepo) {
				fail('input missing: ' + inp.path + ' (recorded for ' + a.id +
					'; repo inputs must exist)');
			} else {
				note('external input not present on this host: ' + inp.path +
					' (' + a.id + ')');
			}
			continue;
		}
		const buf = readFileSync(file);
		const sha = sha256(buf);
		if (sha !== inp.sha256) {
			const msg = 'input drift: published sha256 ' + inp.sha256 + ', actual sha256 ' +
				sha + ', file ' + inp.path + ' (' + a.id + ')';
			if (isRepo) fail(msg);
			else warn(msg);
		} else if (inp.bytes > 0 && buf.length !== inp.bytes) {
			const msg = 'input drift: published ' + fmt(inp.bytes) + ' B, actual ' +
				fmt(buf.length) + ' B, file ' + inp.path + ' (' + a.id + ')';
			if (isRepo) fail(msg);
			else warn(msg);
		} else {
			ok('input ' + inp.path + ' ' + sha.slice(0, 12) + '…');
		}
	}
}

/* ------------------------------------------------------------ applet probe */
function drainOutput(sab, layout) {
	const { attachTtyViews, TTY_LAYOUT, TTY_INDEX: I } = layout;
	const views = attachTtyViews(sab);
	const ctrl = views.ctrl;
	const head = Atomics.load(ctrl, I.OUT_HEAD);
	const tail = Atomics.load(ctrl, I.OUT_TAIL);
	let pos = tail;
	let remaining = head - tail;
	let out = '';
	while (remaining > 0) {
		const chunk = Math.min(remaining, TTY_LAYOUT.outputCap);
		const start = pos & TTY_LAYOUT.outputMask;
		const first = Math.min(chunk, TTY_LAYOUT.outputCap - start);
		const bytes = Buffer.concat([
			Buffer.from(views.output.subarray(start, start + first)),
			chunk > first ? Buffer.from(views.output.subarray(0, chunk - first)) : Buffer.alloc(0),
		]);
		out += new TextDecoder('utf-8').decode(bytes);
		pos += chunk;
		remaining -= chunk;
	}
	Atomics.store(ctrl, I.OUT_TAIL, head);
	return out;
}

async function probeApplets() {
	const am = rec.applet_manifest;
	if (!am || !am.artifact) return;
	const base = path.join(root, 'web', 'x64-alpine');
	const load = (p) => import(pathToFileURL(path.join(base, p)).href);
	const { createRuntime } = await load('web/adapter.mjs');
	const { ImageFs } = await load('web/vfs.mjs');
	const { SabTty } = await load('web/tty-host.mjs');
	const layout = await load('web/tty-layout.mjs');
	const c6osWasm = readFileSync(path.join(base, 'c6os', 'build', 'wasm-load', 'c6os.wasm'));
	const guestWasm = readFileSync(path.join(base, 'build', 'busybox-sh-uya.wasm'));
	const manifest = JSON.parse(readFileSync(path.join(base, 'image', 'manifest.json'), 'utf8'));
	const blob = readFileSync(path.join(base, 'image', manifest.blob || 'image.bin'));
	const image = { manifest, blob, fs: new ImageFs(manifest, blob) };
	const sab = layout.createTtySab();
	const tty = new SabTty(sab, { log: () => {} });
	const rt = await createRuntime({
		c6osWasm, guestWasm, image, fs: image.fs, tty,
		argv: am.probe_argv, log: () => {},
	});
	const result = rt.run();
	const traps = (rt.stats && rt.stats().traps) || [];
	const out = drainOutput(sab, layout);
	return { result, traps, applets: out.replace(/\r\n/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean) };
}

function compareApplets(am, actual) {
	let dirty = false;
	if (actual.length !== am.count) {
		fail('drift: published ' + am.count + ' applets, actual ' + actual.length +
			' applets, file web/x64-alpine/build/busybox-sh-uya.wasm (' +
			am.probe_argv.join(' ') + ')');
		dirty = true;
	}
	const want = am.applets.slice();
	const got = actual.slice();
	const missingFromArtifact = want.filter((x) => !got.includes(x));
	const extraInArtifact = got.filter((x) => !want.includes(x));
	if (missingFromArtifact.length) {
		fail('drift: applet manifest: published [' + missingFromArtifact.join(' ') +
			'], actual (absent from the shipped guest), file web/x64-alpine/build/busybox-sh-uya.wasm');
		dirty = true;
	}
	if (extraInArtifact.length) {
		fail('drift: applet manifest: published (unlisted), actual [' +
			extraInArtifact.join(' ') + '], file web/x64-alpine/build/busybox-sh-uya.wasm');
		dirty = true;
	}
	const resurrected = am.not_built_in.filter((x) => got.includes(x));
	if (resurrected.length) {
		fail('drift: published not-built-in [' + resurrected.join(' ') + '], actual (present in the shipped guest), file web/x64-alpine/build/busybox-sh-uya.wasm');
		dirty = true;
	}
	if (!dirty) ok('applets ' + got.length + '/' + am.count + ' exact, ' +
		am.not_built_in.length + ' not-built-in names absent');
}

/* ------------------------------------------------------------------ main */
function verifyCrossChecks() {
	for (const c of rec.cross_checks || []) {
		const file = path.join(root, c.file);
		if (!existsSync(file)) {
			fail('cross-check: file missing ' + c.file + ' (' + c.why + ')');
			continue;
		}
		const text = readFileSync(file, 'utf8');
		const missing = (c.needles || []).filter((n) => !text.includes(n));
		if (missing.length) {
			fail('cross-check: ' + c.file + ' does not contain ' +
				missing.map((n) => JSON.stringify(n)).join(', ') + ' (' + c.why +
				'); update that file together with the artifact');
		} else {
			ok('cross-check ' + c.file);
		}
	}
}

function verifyKnownMismatches() {
	for (const a of rec.artifacts) {
		const km = a.known_mismatch;
		if (!km) continue;
		if (a.repin_pending) {
			warn('kernel-generation (repin pending): ' + a.path + ' is pinned to the ' +
				'bytes on disk right now, but abi/wasm-linux/* is still landing; a later ' +
				'rebuild warns instead of failing until the temporary flag and this block ' +
				'are removed');
		}
		const prefix = km.committed_tree_sha256_prefix || '(unknown)';
		warn('kernel-generation: shipped ' + a.path + ' is ' + a.sha256.slice(0, 12) +
			'… (' + fmt(a.bytes) + ' B) but a clean build of the committed tree produces ' +
			prefix + '…; the shipped file is a different source generation. ' + km.note);
	}
}

function verifyWatchTables() {
	for (const t of rec.published_tables || []) {
		if (t.mode !== 'watch') continue;
		const file = path.join(root, t.path);
		if (!existsSync(file)) {
			note('watch file missing: ' + t.path);
			continue;
		}
		const text = readFileSync(file, 'utf8');
		for (const a of rec.artifacts) {
			for (const s of a.superseded || []) {
				if (text.includes(s.sha256)) {
					warn('external-table: ' + t.path + ' still publishes the superseded ' +
						a.id + ' pin ' + s.sha256 + ' (' + s.note +
						'); that file is outside this record\'s edit scope, re-pin it separately');
				}
			}
		}
	}
}

async function verifyAll() {
	for (const a of rec.artifacts) verifyArtifact(a);
	for (const a of rec.artifacts) verifyInputs(a);
	for (const t of rec.published_tables || []) {
		if (t.mode === 'generated') compareBlock(t.path, t.kind, t.begin, t.end, renderBlock(t.kind, rec));
	}
	verifyCrossChecks();
	verifyWatchTables();
	verifyKnownMismatches();
	if (guestProbe && rec.applet_manifest) {
		try {
			const probe = await probeApplets();
			if (!probe) {
				note('guest probe skipped');
			} else if (probe.traps.length) {
				fail('applet probe: shipped guest trapped: ' + probe.traps.join('|') +
					' (cannot verify the applet manifest)');
			} else {
				compareApplets(rec.applet_manifest, probe.applets);
			}
		} catch (err) {
			fail('applet probe failed: ' + ((err && err.stack) || err));
		}
	} else if (!guestProbe) {
		note('--no-guest-probe: applet manifest NOT verified against the artifact');
	}
}

function summarize(label) {
	const count = rec.artifacts.length;
	let msg = label + ': ' + count + ' artifact(s), ' +
		(rec.published_tables || []).filter((t) => t.mode === 'generated').length +
		' published table(s)' + (rec.applet_manifest ? ', ' + rec.applet_manifest.count + ' applets' : '');
	if (warnings.length) msg += '; ' + warnings.length + ' named warning(s)';
	process.stdout.write('[provenance] ' + msg + '\n');
}

function report() {
	for (const n of notes) process.stdout.write('[provenance] note: ' + n + '\n');
	for (const w of warnings) process.stdout.write('[provenance] warn: ' + w + '\n');
	for (const e of errors) process.stdout.write('[provenance] FAIL: ' + e + '\n');
}

if (update) {
	log('update mode: re-pinning from the files on disk');
	await verifyAll();
	const changes = [];
	for (const a of rec.artifacts) {
		const got = actualFor(a);
		if (got.missing) {
			process.stdout.write('[provenance] FAIL: cannot re-pin ' + a.path + ' (missing)\n');
			process.exit(1);
		}
		if (got.size !== a.bytes || got.sha !== a.sha256) {
			changes.push(a.id + ' ' + fmt(a.bytes) + ' B ' + a.sha256.slice(0, 12) +
				'… -> ' + fmt(got.size) + ' B ' + got.sha.slice(0, 12) + '…');
			a.bytes = got.size;
			a.sha256 = got.sha;
		}
		if (a.expands_to) {
			const expanded = zlib.gunzipSync(got.bytes);
			const ex = { size: expanded.length, sha: sha256(expanded) };
			if (ex.size !== a.expands_to.bytes || ex.sha !== a.expands_to.sha256) {
				changes.push(a.id + ' expanded ' + fmt(a.expands_to.bytes) + ' B ' +
					a.expands_to.sha256.slice(0, 12) + '… -> ' + fmt(ex.size) + ' B ' +
					ex.sha.slice(0, 12) + '…');
				a.expands_to.bytes = ex.size;
				a.expands_to.sha256 = ex.sha;
			}
		}
	}
	await fsp.writeFile(recordPath, renderRecordText(readFileSync(recordPath, 'utf8'), rec));
	for (const t of rec.published_tables || []) {
		if (t.mode !== 'generated') continue;
		const file = path.join(root, t.path);
		const text = readFileSync(file, 'utf8');
		const found = findMarkers(text, t.begin, t.end);
		if (!found) {
			process.stdout.write('[provenance] FAIL: ' + t.path + ' has no ' + t.begin +
				' / ' + t.end + ' markers; add them once, then re-run --update\n');
			process.exit(1);
		}
		await fsp.writeFile(file, found.before + '\n' + renderBlock(t.kind, rec) + '\n' + found.after);
	}
	for (const c of changes) log('update: ' + c);
	if (!changes.length) log('update: no pin changes');
	// Report what actually happened, then re-verify the written tree.
	errors.length = 0;
	warnings.length = 0;
	notes.length = 0;
	okLines.length = 0;
	await verifyAll();
	report();
	summarize('PASS');
	if (errors.length || (strict && warnings.length)) {
		process.stdout.write('[provenance] FAIL: update did not produce a green record\n');
		process.exit(1);
	}
	process.exit(0);
}

await verifyAll();
report();
if (errors.length || (strict && warnings.length)) {
	process.stdout.write('[provenance] FAIL: ' + errors.length + ' error(s)' +
		(strict && warnings.length ? ', ' + warnings.length + ' warning(s) under --strict' : '') + '\n');
	process.exit(1);
}
summarize('PASS');
process.exit(0);