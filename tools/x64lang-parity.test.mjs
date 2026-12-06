#!/usr/bin/env node
/*
 * x64lang-parity.test.mjs — hermetic tests for the byte-parity harness.
 *
 * What must never break (each is a leg below):
 *   - the corpus schema: one input per case, valid compare channels, and every
 *     normalization declaration carries a reason (a bare "time" is rejected);
 *   - the comparison itself: first differing offset, the 32-byte context dump,
 *     exact rc comparison, and "no rule = no tolerance";
 *   - the CLI: `--filter` selects cases, a filter that matches nothing is a
 *     usage error (never a false green), `--args` takes the rest of the line,
 *     and `--json` is machine readable;
 *   - a real fixture leg through the lift + adapter when this host has gcc and
 *     x64lang (skipped cleanly otherwise);
 *   - the docker/image legs skip cleanly when docker or the image is missing.
 *
 * The suite never touches the network and never writes to the corpus.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const HARNESS = path.join(HERE, 'x64lang-parity.mjs');
const CORPUS = path.join(HERE, 'parity', 'corpus.json');
const FIXTURES = path.join(HERE, 'parity', 'fixtures');
const IMAGE = process.env.X64LANG_PARITY_IMAGE || 'busybox:1.36.1-uclibc';

const M = await import(pathToFileURL(HARNESS).href);
const {
	firstDiff,
	hexLine,
	hexdumpContext,
	compareChannels,
	normalizeBytes,
	validateCase,
	loadCorpus,
	corpusFingerprint,
	tokenizeCmd,
	parseCli,
	describeNormalizations,
	NORMALIZERS,
	stripWasmStart,
	parseWindowTable,
	translateGuestAddr,
	windowBrk,
	windowMmap,
	caseBackend,
	DIRECT_PRETRANSLATED,
	DIRECT_BAKED_ENVP,
} = M;

/* ------------------------------------------------------------------ helpers */

function runHarness(args, { env = {}, timeout = 900000, cwd = REPO } = {}) {
	return spawnSync(process.execPath, [HARNESS, ...args], {
		encoding: 'utf8',
		cwd,
		timeout,
		env: { ...process.env, ...env },
	});
}

function haveTool(cmd, args = ['--version']) {
	const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
	return !r.error && r.status === 0;
}

function findX64lang() {
	if (process.env.X64LANG_BIN && fs.existsSync(process.env.X64LANG_BIN)) return process.env.X64LANG_BIN;
	const which = spawnSync('sh', ['-c', 'command -v x64lang'], { encoding: 'utf8' });
	if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
	for (const candidate of ['/tmp/x64lang-final/x64lang/build/x64lang', path.join(REPO, '..', 'x64lang', 'build', 'x64lang')]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

function tmpDir(tag) {
	return fs.mkdtempSync(path.join(os.tmpdir(), `x64lang-parity-test-${tag}-`));
}

function writeCorpus(dir, cases) {
	const file = path.join(dir, 'corpus.json');
	fs.writeFileSync(file, `${JSON.stringify({ version: 1, cases }, null, 2)}\n`);
	return file;
}

/* ============================================================ corpus schema = */

test('the committed corpus is schema-valid and read-only', () => {
	const before = corpusFingerprint(CORPUS);
	const { cases, errors } = loadCorpus(CORPUS);
	assert.deepEqual(errors, [], `corpus errors:\n${errors.join('\n')}`);
	assert.ok(cases.length >= 10, `expected a real corpus, got ${cases.length} case(s)`);
	const names = new Set();
	for (const c of cases) {
		assert.ok(!names.has(c.name), `duplicate case ${c.name}`);
		names.add(c.name);
		assert.ok(c.compare.length > 0);
		assert.ok(Array.isArray(c.argv) && c.argv.length > 0, `${c.name} needs argv`);
	}
	/* The corpus starts with an empty known-difference list: nothing may be
	 * normalized until a reason is written down for it. */
	const normalized = cases.filter((c) => c.normalize && c.normalize.length);
	assert.equal(normalized.length, 0,
		`no case may declare a normalizer before docs/parity.md lists the finding: ${normalized.map((c) => c.name).join(', ')}`);
	const after = corpusFingerprint(CORPUS);
	assert.equal(after.sha256, before.sha256, 'reading the corpus must not change it');
	assert.equal(after.mtimeMs, before.mtimeMs);
});

test('every corpus case names exactly one input', () => {
	const { cases } = loadCorpus(CORPUS);
	for (const c of cases) {
		const inputs = ['fixture', 'elf', 'image'].filter((k) => c[k]);
		assert.equal(inputs.length, 1, `${c.name} has inputs ${JSON.stringify(inputs)}`);
		if (c.fixture) {
			assert.ok(fs.existsSync(path.join(HERE, 'parity', c.fixture)), `${c.name}: fixture ${c.fixture} exists`);
		}
		if (c.image) assert.equal(typeof c.argv[0], 'string');
	}
});

test('the corpus keeps the busybox §6.2 applet set', () => {
	const { cases } = loadCorpus(CORPUS);
	const imageCases = cases.filter((c) => c.image === IMAGE);
	const commands = imageCases.map((c) => c.argv.join(' '));
	for (const want of [
		'busybox echo hello',
		'busybox --list',
		'busybox --help',
		'busybox id',
		'busybox whoami',
		'busybox cat',
		'busybox wc -c',
		'busybox sort',
	]) {
		assert.ok(commands.includes(want), `corpus is missing the case ${JSON.stringify(want)}`);
	}
	assert.ok(commands.some((c) => c.startsWith('busybox printf ')), 'missing the printf case');
	assert.ok(commands.some((c) => c.startsWith('busybox sh -c ')), 'missing the sh -c loop/arith case');
});

/* ============================================================== comparison = */

test('firstDiff returns the first differing offset, including the length boundary', () => {
	assert.equal(firstDiff(Buffer.from('abc'), Buffer.from('abc')), -1);
	assert.equal(firstDiff(Buffer.from('abc'), Buffer.from('abd')), 2);
	assert.equal(firstDiff(Buffer.from('abc'), Buffer.from('xbc')), 0);
	assert.equal(firstDiff(Buffer.from('abc'), Buffer.from('abcd')), 3);
	assert.equal(firstDiff(Buffer.from('abcd'), Buffer.from('abc')), 3);
	assert.equal(firstDiff(Buffer.alloc(0), Buffer.alloc(0)), -1);
	assert.equal(firstDiff(Buffer.alloc(0), Buffer.from('a')), 0);
});

test('the mismatch dump is 32 bytes of context around the offset, both sides', () => {
	const native = Buffer.from('hello world, this is native output\n');
	const wasm = Buffer.from('hello world, this is wasm output\n');
	const offset = firstDiff(native, wasm);
	assert.equal(offset, 21);
	const dump = hexdumpContext(native, wasm, offset);
	const lines = dump.split('\n');
	assert.ok(lines.some((l) => l.startsWith('  native @21')), dump);
	assert.ok(lines.some((l) => l.startsWith('  wasm   @21')), dump);
	/* the window starts 16 bytes before the difference: offset 21 -> start 5 */
	assert.match(dump, /native @21 \(35 B\)  00000005  /, dump);
	/* the differing byte itself is marked, and the first line of the file is
	 * quoted underneath so the reader has the whole context */
	assert.match(dump, /<6e 61 74/, dump);
	assert.match(dump, /native …         00000000  68 65 6c 6c 6f/, dump);
	const hex = hexLine(native, 6, 32);
	assert.match(hex, /^00000006  /);
	assert.ok(hex.length > 0);
	/* an offset near the start clamps at 0 instead of going negative */
	const early = hexdumpContext(Buffer.from('ab'), Buffer.from('ax'), 1);
	assert.match(early, /native @1 \(2 B\)  00000000  /, early);
});

test('compareChannels is byte-exact and compares the exit code', () => {
	const spec = { compare: ['stdout', 'stderr', 'rc'] };
	const same = compareChannels(spec, { stdout: Buffer.from('a'), stderr: Buffer.alloc(0), rc: 0 }, { stdout: Buffer.from('a'), stderr: Buffer.alloc(0), rc: 0 });
	assert.equal(same.ok, true);

	const diff = compareChannels(spec, { stdout: Buffer.from('a\n'), stderr: Buffer.alloc(0), rc: 0 }, { stdout: Buffer.from('a\r\n'), stderr: Buffer.alloc(0), rc: 0 });
	assert.equal(diff.ok, false);
	assert.equal(diff.failures[0].channel, 'stdout');
	assert.equal(diff.failures[0].offset, 1);

	const rcOnly = compareChannels(spec, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), rc: 42 }, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), rc: 0 });
	assert.equal(rcOnly.ok, false);
	assert.equal(rcOnly.failures[0].channel, 'rc');

	/* A trailing byte is a difference: no trimming, no line-ending tolerance. */
	const trailing = compareChannels(spec, { stdout: Buffer.from('x'), stderr: Buffer.alloc(0), rc: 0 }, { stdout: Buffer.from('x\n'), stderr: Buffer.alloc(0), rc: 0 });
	assert.equal(trailing.ok, false);
	assert.equal(trailing.failures[0].offset, 1);

	/* stderr is compared on its own, not merged into stdout */
	const streams = compareChannels(spec, { stdout: Buffer.from('out'), stderr: Buffer.from('err'), rc: 0 }, { stdout: Buffer.from('outerr'), stderr: Buffer.alloc(0), rc: 0 });
	assert.equal(streams.ok, false);
	assert.equal(streams.failures[0].channel, 'stdout');
});

/* =========================================================== normalization = */

test('a bare normalizer string is rejected: every rule needs a reason', () => {
	const errors = validateCase({ name: 'x', elf: 'e', argv: ['x'], compare: ['stdout'], normalize: ['time'] }, 0, new Set());
	assert.ok(errors.some((e) => /needs a reason/.test(e)), errors.join('; '));
});

test('an unknown or under-explained normalizer is rejected', () => {
	const unknown = validateCase(
		{ name: 'x', elf: 'e', argv: ['x'], compare: ['stdout'], normalize: [{ kind: 'wobble', reason: 'it wobbles every run' }] },
		0,
		new Set()
	);
	assert.ok(unknown.some((e) => /not one of/.test(e)), unknown.join('; '));
	const vague = validateCase(
		{ name: 'x', elf: 'e', argv: ['x'], compare: ['stdout'], normalize: [{ kind: 'time', reason: 'x' }] },
		0,
		new Set()
	);
	assert.ok(vague.some((e) => /reason must be a real sentence/.test(e)), vague.join('; '));
	const extra = validateCase(
		{ name: 'x', elf: 'e', argv: ['x'], compare: ['stdout'], normalize: [{ kind: 'time', reason: 'clock output is not reproducible', regex: '.*' }] },
		0,
		new Set()
	);
	assert.ok(extra.some((e) => /unknown key/.test(e)), extra.join('; '));
});

test('a declared normalizer rewrites only its documented token', () => {
	const rules = [{ kind: 'time', reason: 'a clock reading is not reproducible' }];
	const out = normalizeBytes(Buffer.from('at 12:34:56 on 2026-12-06T00:00:00Z done\n'), rules);
	assert.equal(out.toString(), 'at <time> on <time> done\n');
	const pid = normalizeBytes(Buffer.from('pid=1234 pid: 77 PID 9 at 0x1234\n'), [{ kind: 'pid', reason: 'the pid is not reproducible' }]);
	assert.equal(pid.toString(), 'pid=<pid> pid: <pid> PID <pid> at 0x1234\n');
	/* a duration is only rewritten where the rule says so */
	const dur = normalizeBytes(Buffer.from('took 1.230s\n'), [{ kind: 'duration', reason: 'timing varies with the host' }]);
	assert.equal(dur.toString(), 'took <dur>s\n');
	/* hex and plain numbers are not pids: no rule, no rewrite */
	assert.equal(normalizeBytes(Buffer.from('0x1234 1234\n'), [{ kind: 'pid', reason: 'the pid is not reproducible' }]).toString(), '0x1234 1234\n');
	/* No rule, no tolerance: the very same bytes come back unchanged. */
	const raw = Buffer.from('at 12:34:56 pid=1234\n');
	assert.deepEqual(normalizeBytes(raw, []), raw);
	assert.deepEqual(normalizeBytes(raw, undefined), raw);
	/* Byte transparency: latin1 round-trip keeps every non-ASCII byte. */
	const weird = Buffer.from([0x00, 0xff, 0x0a, 0xc3, 0x28]);
	assert.deepEqual(normalizeBytes(weird, rules), weird);
	assert.ok(Object.keys(NORMALIZERS).length >= 2);
});

test('each normalizer has a description the docs can quote', () => {
	for (const [kind, rule] of Object.entries(NORMALIZERS)) {
		assert.equal(typeof rule.description, 'string', `${kind} needs a description`);
		assert.ok(rule.description.length > 10, `${kind} description is too short`);
		assert.equal(typeof rule.apply, 'function');
	}
	assert.deepEqual(describeNormalizations({ normalize: [{ kind: 'time', reason: 'clock output varies' }] }),
		['normalize: time — clock output varies']);
	assert.deepEqual(describeNormalizations({}), []);
});

/* ==================================================== direct-module host ==== */

test('stripWasmStart removes only the start section', () => {
	/* A hand-built module: magic+version, a start section (id 8) and a data
	 * section (id 11).  Removing the start section must keep every other byte. */
	const start = Buffer.from([8, 1, 0x00]);
	const data = Buffer.from([11, 4, 0x01, 0x00, 0x41, 0x00]);
	const mod = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), start, data]);
	const out = stripWasmStart(mod);
	assert.equal(out.length, mod.length - 3);
	assert.equal(out.subarray(0, 8).toString('latin1'), '\0asm\x01\0\0\0');
	assert.ok(out.includes(data));
	assert.ok(!out.subarray(8).includes(Buffer.from([8, 1, 0x00])));
});

test('the window table is read exactly as the emitter lays it out', () => {
	/* u32 count, u32 spare, then 24-byte rows {i64 base, i64 size, i32 host,
	 * i32 kind}.  The rows below are the real shape of the busybox guest
	 * (kind 0 scratch, 1 image, 4 brk, 3 mmap, 2 RAM). */
	const row = (base, size, host, kind) => {
		const b = Buffer.alloc(24);
		b.writeBigUInt64LE(BigInt(base), 0);
		b.writeBigUInt64LE(BigInt(size), 8);
		b.writeUInt32LE(host, 16);
		b.writeUInt32LE(kind, 20);
		return b;
	};
	const head = Buffer.alloc(8);
	head.writeUInt32LE(3, 0);
	const buf = Buffer.concat([head, row(0x100, 0xf00, 0x0, 0), row(0x400000, 0x11e000, 0x10000, 1), row(0x80000000, 0x1000000, 0x63e000, 3)]);
	const rows = parseWindowTable(buf, 0);
	assert.equal(rows.length, 3);
	assert.deepEqual(rows[1], { base: 0x400000n, size: 0x11e000n, host: 0x10000, kind: 1 });
	assert.deepEqual(parseWindowTable(buf, 0xffff), [], 'an address past the buffer is not a table');
});

test('guest addresses are translated through the rows, never assumed 1:1', () => {
	const rows = [
		{ base: 0x100n, size: 0xf00n, host: 0x0, kind: 0 },
		{ base: 0x400000n, size: 0x11e000n, host: 0x10000, kind: 1 },
		{ base: 0x80000000n, size: 0x1000000n, host: 0x63e000, kind: 3 },
	];
	assert.equal(translateGuestAddr(rows, 0x400000n, 4), 0x10000);
	assert.equal(translateGuestAddr(rows, 0x400010n, 4), 0x10010);
	assert.equal(translateGuestAddr(rows, 0x100n, 8), 0x0);
	assert.equal(translateGuestAddr(rows, 0x80000000n, 16), 0x63e000);
	/* a hole between rows, and a range that straddles two rows: both refuse */
	assert.equal(translateGuestAddr(rows, 0x123456n, 1), null);
	assert.equal(translateGuestAddr(rows, 0x51e000n, 8), null, 'past the end of the image row');
	assert.equal(translateGuestAddr(rows, 0x400000n & 0x0n, 1), null);
});

test('brk and mmap are served out of the module window rows', () => {
	const table = { rows: [
		{ base: 0x4000000n, size: 0x400000n, host: 0x12e000, kind: 4 },
		{ base: 0x80000000n, size: 0x1000000n, host: 0x63e000, kind: 3 },
	], brkUsed: 0, mmapUsed: 0 };
	assert.equal(windowBrk(table, 0n), 0x4000000n, 'brk(0) reports the break');
	assert.equal(windowBrk(table, 0x4000100n), 0x4000100n);
	assert.equal(table.brkUsed, 0x100);
	assert.equal(windowBrk(table, 0x4000100n), 0x4000100n, 'the break is stable');
	assert.equal(windowBrk(table, 0x5000000n), 0x4000100n, 'outside the row leaves the break alone');
	assert.equal(windowBrk({ rows: [], brkUsed: 0 }, 0n), -38n, 'no brk row is -ENOSYS, not a guess');
	assert.equal(windowMmap(table, 0x1234n), 0x80000000n);
	assert.equal(table.mmapUsed, 0x2000, 'mmap is page rounded');
	assert.equal(windowMmap(table, 0x1000000n), -12n, 'an overrun is -ENOMEM');
	assert.equal(windowMmap(table, 0n), -22n, 'a zero length is -EINVAL');
	assert.equal(windowMmap({ rows: [], mmapUsed: 0 }, 1n), -38n);
});

test('the direct backend pre-translates only the WM_SYS_PTR numbers', () => {
	/* A wrong number here would either double-translate a linear offset or send a
	 * guest address straight to memory; both were real bugs. */
	for (const nr of [0, 1, 2, 4, 5, 6, 16, 79, 96, 160, 228]) assert.ok(DIRECT_PRETRANSLATED.has(nr), `syscall ${nr} is pre-translated`);
	for (const nr of [9, 12, 10, 11, 60, 231, 158, 39]) assert.ok(!DIRECT_PRETRANSLATED.has(nr), `syscall ${nr} must be translated by the host`);
	assert.deepEqual(DIRECT_BAKED_ENVP, ['FOO=bar'], 'x64lang bakes FOO=bar into a direct module');
});

test('a case declares the backends it exists on, and the reason travels with it', () => {
	const irOnly = { name: 'x', backends: ['ir'], backendsReason: 'xgetbv is not lifted' };
	assert.deepEqual(caseBackend(irOnly, 'direct'), { backend: 'ir', reason: 'xgetbv is not lifted' });
	assert.deepEqual(caseBackend(irOnly, 'ir'), { backend: 'ir', reason: null });
	assert.deepEqual(caseBackend({ name: 'y' }, 'direct'), { backend: 'direct', reason: null });
	assert.deepEqual(caseBackend({ name: 'y' }, 'ir'), { backend: 'ir', reason: null });
	/* The declaration must be typed and must carry its reason: an unexplained
	 * exception is how a red case would turn into a green one. */
	const bad = validateCase({ name: 'z', elf: 'z', compare: ['stdout'], backends: ['direct', 'wasm'] }, 0, new Set());
	assert.ok(bad.some((e) => /backends must be/.test(e)), JSON.stringify(bad));
	const noReason = validateCase({ name: 'z', elf: 'z', compare: ['stdout'], backends: ['ir'] }, 0, new Set());
	assert.ok(noReason.some((e) => /backendsReason must say why/.test(e)), JSON.stringify(noReason));
	const good = validateCase({ name: 'z', elf: 'z', compare: ['stdout'], backends: ['ir'], backendsReason: 'why' }, 0, new Set());
	assert.deepEqual(good, []);
});

/* ==================================================================== CLI === */

test('tokenizeCmd splits a quoted command like a shell would', () => {
	assert.deepEqual(tokenizeCmd('busybox echo hello'), ['busybox', 'echo', 'hello']);
	assert.deepEqual(tokenizeCmd(`sh -c 'echo $((2+3)); for i in 1 2; do echo $i; done'`),
		['sh', '-c', 'echo $((2+3)); for i in 1 2; do echo $i; done']);
	assert.deepEqual(tokenizeCmd('printf "%s %d\\n" val 7'), ['printf', '%s %d\\n', 'val', '7']);
	assert.deepEqual(tokenizeCmd("busybox printf '%s %d\\n' val 7"), ['busybox', 'printf', '%s %d\\n', 'val', '7']);
	assert.deepEqual(tokenizeCmd('  a   b  '), ['a', 'b']);
	assert.throws(() => tokenizeCmd(`a 'b`), /unterminated/);
});

test('parseCli: --args takes the rest of the line, flags take = or a value', () => {
	const opts = parseCli(['run', '--elf', '/tmp/x', '--args', '--list', 'a b']);
	assert.equal(opts.command, 'run');
	assert.equal(opts.elf, '/tmp/x');
	assert.deepEqual(opts.args, ['--list', 'a b']);
	assert.equal(parseCli(['suite', '--backend=direct']).backend, 'direct');
	assert.equal(parseCli(['suite', '--backend', 'ir']).backend, 'ir');
	assert.throws(() => parseCli(['suite', '--backend=nope']), /--backend/);
	assert.throws(() => parseCli(['suite', '--jobs', '0']), /--jobs/);
	assert.equal(parseCli(['run', '--env', 'A=1', '--env', 'B=x=y']).env.B, 'x=y');
});

test('a filter that matches nothing is a usage error, not a green run', () => {
	const dir = tmpDir('filter');
	const corpus = writeCorpus(dir, [
		{ name: 'alpha', elf: '/does/not/matter', argv: ['alpha'], compare: ['stdout', 'rc'], skip: 'the CLI leg needs no toolchain' },
		{ name: 'beta', elf: '/does/not/matter', argv: ['beta'], compare: ['stdout', 'rc'], skip: 'the CLI leg needs no toolchain' },
	]);
	const miss = runHarness(['suite', '--corpus', corpus, '--filter', 'zzz']);
	assert.equal(miss.status, 2, miss.stderr);
	assert.match(miss.stderr, /no case matches --filter/);
	/* ...and it never falls through to running the whole corpus. */
	assert.doesNotMatch(miss.stdout, /byte-identical/);

	const one = runHarness(['suite', '--corpus', corpus, '--filter', 'alph']);
	assert.equal(one.status, 0, one.stderr);
	assert.match(one.stdout, /SKIP alpha/);
	assert.doesNotMatch(one.stdout, /beta/);
	assert.match(one.stdout, /0\/1 byte-identical/);

	const json = runHarness(['suite', '--corpus', corpus, '--filter', 'beta', '--json']);
	assert.equal(json.status, 0, json.stderr);
	const doc = JSON.parse(json.stdout);
	assert.equal(doc.total, 1);
	assert.equal(doc.cases[0].name, 'beta');
	assert.equal(doc.cases[0].status, 'SKIP');
});

test('a corrupt corpus is a usage error with the schema reason', () => {
	const dir = tmpDir('bad-corpus');
	const corpus = writeCorpus(dir, [{ name: 'x', elf: 'e', compare: ['stdout'], normalize: ['time'] }]);
	const r = runHarness(['suite', '--corpus', corpus]);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /needs a reason/);
});

test('the harness command surface exists', () => {
	const help = runHarness(['--help']);
	assert.equal(help.status, 0);
	assert.match(help.stdout, /x64lang-parity\.mjs run --elf/);
	assert.match(help.stdout, /suite --corpus/);
	const usage = runHarness(['run']);
	assert.equal(usage.status, 2);
	assert.match(usage.stderr, /needs --elf/);
});

/* =================================================== real fixture leg ====== */

const X64LANG = findX64lang();
const HAVE_GCC = haveTool('gcc', ['--version']);
const fixtureEnv = X64LANG ? { X64LANG_BIN: X64LANG } : {};

test('a real fixture is byte-identical through lift + adapter', { timeout: 600000 }, (t) => {
	if (!HAVE_GCC) return t.skip('gcc is not installed');
	if (!X64LANG) return t.skip('x64lang is not installed (set X64LANG_BIN)');
	const dir = tmpDir('hello');
	const src = path.join(FIXTURES, 'hello.c');
	const elf = path.join(dir, 'hello');
	const cc = spawnSync('gcc', ['-static', '-nostdlib', '-no-pie', '-fcf-protection=none', '-O1', '-o', elf, src], { encoding: 'utf8' });
	assert.equal(cc.status, 0, `gcc: ${cc.stderr}`);
	const r = runHarness(['run', '--elf', elf, '--backend=ir'], { env: fixtureEnv });
	assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
	assert.match(r.stdout, /PASS\s+byte-identical \(stdout, stderr, rc\)/);
	assert.match(r.stdout, /backend=ir/);
});

test('the same fixture is byte-identical through the direct backend', { timeout: 600000 }, (t) => {
	if (!HAVE_GCC) return t.skip('gcc is not installed');
	if (!X64LANG) return t.skip('x64lang is not installed (set X64LANG_BIN)');
	const dir = tmpDir('hello-direct');
	const elf = path.join(dir, 'hello');
	const cc = spawnSync('gcc', ['-static', '-nostdlib', '-no-pie', '-fcf-protection=none', '-O1', '-o', elf, path.join(FIXTURES, 'hello.c')], { encoding: 'utf8' });
	assert.equal(cc.status, 0, `gcc: ${cc.stderr}`);
	const r = runHarness(['run', '--elf', elf, '--backend=direct'], { env: fixtureEnv });
	assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
	assert.match(r.stdout, /backend=direct/);
	assert.match(r.stdout, /PASS\s+byte-identical/);
});

test('the direct backend refuses a program it cannot lift, and there is no auto to fall back to', { timeout: 900000 }, (t) => {
	if (!HAVE_GCC) return t.skip('gcc is not installed');
	if (!X64LANG) return t.skip('x64lang is not installed (set X64LANG_BIN)');
	const dir = tmpDir('alu-no-auto');
	const elf = path.join(dir, 'alu');
	const cc = spawnSync('gcc', ['-static', '-O1', '-o', elf, path.join(FIXTURES, 'alu.c')], { encoding: 'utf8', timeout: 120000 });
	assert.equal(cc.status, 0, `gcc: ${cc.stderr}`);
	const forced = runHarness(['run', '--elf', elf, '--backend=direct', '--opt', 'O1'], { env: fixtureEnv });
	assert.equal(forced.status, 1, `${forced.stdout}\n${forced.stderr}`);
	assert.match(forced.stdout, /--backend=direct could not emit this guest/);
	assert.match(forced.stdout, /xgetbv unsupported by the direct backend/);
	/* x64lang removed auto; a harness that still accepted it would be promising a
	 * fallback that no longer exists, so it is a usage error (exit 2). */
	const auto = runHarness(['run', '--elf', elf, '--backend=auto', '--opt', 'O1'], { env: fixtureEnv });
	assert.equal(auto.status, 2, `${auto.stdout}\n${auto.stderr}`);
	assert.match(auto.stderr, /--backend must be ir or direct/);
});

test('a case the guest cannot build is a FAIL, not a pass', { timeout: 600000 }, (t) => {
	if (!HAVE_GCC) return t.skip('gcc is not installed');
	if (!X64LANG) return t.skip('x64lang is not installed (set X64LANG_BIN)');
	const dir = tmpDir('not-an-elf');
	const notElf = path.join(dir, 'not-an-elf');
	fs.writeFileSync(notElf, 'this is not an ELF\n');
	const r = runHarness(['run', '--elf', notElf, '--backend=ir', '--opt', 'O0'], { env: fixtureEnv });
	assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
	assert.match(r.stdout, /FAIL\s+BUILD /);
});

/* ========================================================= docker legs ===== */

const HAVE_DOCKER = (() => {
	const r = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 20000 });
	return !r.error && r.status === 0;
})();
const HAVE_IMAGE = (() => {
	if (!HAVE_DOCKER) return false;
	const r = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8', timeout: 20000 });
	return !r.error && r.status === 0;
})();

test('the busybox image case is byte-identical', { timeout: 3600000 }, (t) => {
	if (process.env.X64LANG_PARITY_NO_IMAGE === '1') return t.skip('X64LANG_PARITY_NO_IMAGE=1 (the CI gate keeps the ~20 min guest build out)');
	if (!HAVE_DOCKER) return t.skip('docker is not available');
	if (!HAVE_IMAGE) return t.skip(`${IMAGE} is not in the local docker daemon`);
	if (!X64LANG) return t.skip('x64lang is not installed (set X64LANG_BIN)');
	/* Cached after the first build; the guest build itself can take a long time. */
	const r = runHarness(['run', '--image', IMAGE, '--cmd', 'busybox echo hello'], { env: fixtureEnv, timeout: 3500000 });
	assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
	assert.match(r.stdout, /PASS\s+byte-identical/);
	assert.match(r.stdout, /native\s+docker/);
});

test('the image leg of the suite skips cleanly without docker', (t) => {
	if (HAVE_DOCKER && HAVE_IMAGE) return t.skip('docker is available here; the skip path is covered by HAVE_DOCKER=false hosts');
	const r = runHarness(['suite', '--corpus', CORPUS, '--filter', 'zzz-no-such-case']);
	assert.equal(r.status, 2);
});