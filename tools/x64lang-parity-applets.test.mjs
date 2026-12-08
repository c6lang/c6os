#!/usr/bin/env node
/*
 * x64lang-parity-applets.test.mjs — deterministic checks for the all-applet
 * parity corpus and its runner (no docker, no wasm, no network).
 *
 * What is asserted:
 *   1. tools/parity/applets.json has exactly 405 entries, one per applet from
 *      tools/parity/applets.list (404 `busybox --list` entries + the multicall
 *      `busybox` applet), with no duplicates and a fixed schema;
 *   2. every entry is an invocation that was accepted natively: a curated
 *      functional argv, or `<applet> --help` for an applet whose probe says
 *      help is accepted; every *exclusion* carries `reason: "excluded: ..."`;
 *   3. every normalizer use is declared with a reason and a known rule;
 *   4. tools/parity/tree.json is materialized into a scratch tree (copied
 *      bytes, then symlinks, hardlink groups and modes from the manifest) and
 *      that tree is validated -- sha256, size, mode, symlink target, hardlink
 *      inode/nlink -- so the check does not depend on how git materialized
 *      the checkout; gen-applets.mjs reproduces applets.json byte-identically
 *      (`--check`);
 *   5. the runner's `--dry-run --filter` and `--list` modes work.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const PARITY = path.join(REPO, 'tools', 'parity');
const CORPUS = path.join(PARITY, 'applets.json');
const LIST = path.join(PARITY, 'applets.list');
const PROBE = path.join(PARITY, 'probe.json');
const TREE = path.join(PARITY, 'tree.json');
const GEN = path.join(PARITY, 'gen-applets.mjs');
const RUNNER = path.join(PARITY, 'all-applets.mjs');

const EXPECTED_APPLETS = 405;
const SCHEMA_KEYS = new Set(['applet', 'argv', 'stdinFile', 'files', 'env', 'normalize', 'reason']);
const NORMALIZERS = new Set(['total-line', 'df-table', 'free-table', 'du-size']);

const corpus = JSON.parse(fs.readFileSync(CORPUS, 'utf8'));
const list = fs.readFileSync(LIST, 'utf8').trim().split('\n');
const probe = JSON.parse(fs.readFileSync(PROBE, 'utf8'));
const tree = JSON.parse(fs.readFileSync(TREE, 'utf8'));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function runNode(args, options = {}) {
	return spawnSync(process.execPath, args, { cwd: REPO, encoding: 'utf8', timeout: 120000, ...options });
}

test('applets.list is 405 applets: 404 listed + the multicall busybox applet', () => {
	assert.equal(list.length, EXPECTED_APPLETS);
	assert.equal(new Set(list).size, EXPECTED_APPLETS);
	assert.ok(list.includes('busybox'));
	assert.ok(list.includes('[') && list.includes('[[') && list.includes('sh'));
});

test('applets.json is 405 unique entries with the documented schema', () => {
	assert.equal(corpus.length, EXPECTED_APPLETS);
	const names = new Set();
	for (const e of corpus) {
		for (const key of Object.keys(e)) assert.ok(SCHEMA_KEYS.has(key), 'unexpected key ' + key + ' on ' + e.applet);
		assert.equal(typeof e.applet, 'string');
		assert.ok(e.applet.length > 0);
		assert.ok(!names.has(e.applet), 'duplicate applet ' + e.applet);
		names.add(e.applet);
		assert.ok(Array.isArray(e.argv) && e.argv.length >= 1, e.applet + ': argv must contain the applet');
		assert.equal(typeof e.argv[0], 'string');
		assert.ok(e.argv[0] === e.applet || e.argv[0] === 'sh', e.applet + ': argv[0] must be the applet or sh');
		if (e.reason !== undefined) assert.equal(typeof e.reason, 'string');
		for (const dest of Object.keys(e.files || {})) assert.ok(dest.startsWith('/'), e.applet + ': files keys are absolute guest paths');
		if (e.normalize) assert.ok(e.normalize.every((n) => NORMALIZERS.has(n)), e.applet + ': unknown normalizer');
	}
	for (const name of list) assert.ok(names.has(name), 'applets.json is missing ' + name);
	assert.deepEqual([...names].sort(), [...list].sort());
});

test('every case is an acceptance-tested invocation or carries an exclusion reason', () => {
	let excluded = 0;
	let helpOnly = 0;
	let curated = 0;
	for (const e of corpus) {
		if (e.reason && e.reason.startsWith('excluded:')) {
			excluded += 1;
			assert.ok(e.reason.replace(/^excluded:\s*/, '').trim().length > 0, e.applet + ': empty exclusion reason');
			continue;
		}
		if (e.argv[1] === '--help') {
			helpOnly += 1;
			const p = probe[e.applet];
			assert.ok(p && p.help === true, e.applet + ': --help was not accepted natively (probe.json)');
		} else {
			curated += 1;
			/* A no-arg applet (true/false/pwd/whoami/sync) is real work too. */
			assert.ok(e.argv.length >= 1, e.applet + ': empty argv');
		}
	}
	assert.equal(helpOnly + curated + excluded, EXPECTED_APPLETS);
	assert.ok(curated >= 90, 'expected the curated functional set, got ' + curated);
	assert.ok(excluded > 0 && excluded < EXPECTED_APPLETS);
	/* The curated list from the policy is present. */
	const required = ['echo', 'printf', 'test', '[', 'true', 'false', 'expr', 'seq', 'yes', 'cat',
		'wc', 'head', 'tail', 'sort', 'uniq', 'tr', 'cut', 'sed', 'grep', 'egrep', 'fgrep',
		'awk', 'find', 'ls', 'md5sum', 'sha256sum', 'base64', 'xxd', 'hexdump', 'gunzip',
		'gzip', 'tar', 'date', 'cal', 'id', 'whoami', 'uname', 'env', 'printenv',
		'dirname', 'basename', 'readlink', 'realpath', 'stat', 'du', 'cmp', 'diff', 'od',
		'strings', 'sh', 'df', 'free'];
	for (const name of required) {
		const e = corpus.find((x) => x.applet === name);
		assert.ok(e, 'missing required applet ' + name);
		assert.notEqual(e.argv[1], '--help', name + ' must have a functional case');
	}
});

/* The user-visible contract this pins: a lifted applet must accept the same
 * flags as the binary in the image.  `df -h` printing usage text instead of a
 * human-readable table is what a build without CONFIG_FEATURE_HUMAN_READABLE
 * does, so the corpus has to run the flag, not just `--help`.  Every entry
 * below is compared byte for byte after the listed normalizer; applets whose
 * flag output is *entirely* host state (ps/top/uptime) keep their documented
 * exclusion instead of a fake case. */
const FLAG_CASES = {
	'df': ['df', '-h'],
	'free': ['free', '-m'],
	'du': ['du', '-h', '/fixture/a.txt'],
	'ls': ['ls', '-lh', '/fixture'],
	'id': ['id', '-u'],
	'uname': ['uname', '-s'],
	'wc': ['wc', '-l', '/fixture/nums.txt'],
	'stat': ['stat', '-c', '%n %s %a %Y', '/fixture/a.txt'],
	'find': ['find', '/fixture', '-maxdepth', '1', '-name', 'a.txt'],
};

test('the flag-bearing invocations are the ones the corpus runs', () => {
	for (const [applet, argv] of Object.entries(FLAG_CASES)) {
		const e = corpus.find((x) => x.applet === applet);
		assert.ok(e, 'missing applet ' + applet);
		assert.deepEqual(e.argv, argv, applet + ': flag-bearing argv drifted');
		assert.ok(!(e.reason || '').startsWith('excluded:'), applet + ' must not be a functional exclusion');
	}
	/* These flags are the reported failure mode; they must be real runs. */
	for (const applet of ['df', 'du', 'ls', 'free']) {
		const e = corpus.find((x) => x.applet === applet);
		assert.ok(e.argv.slice(1).some((a) => a.startsWith('-') && a !== '--help'),
			applet + ': expected a flag-bearing invocation, got ' + JSON.stringify(e.argv));
	}
	/* Applets whose output is the host's process/uptime state stay excluded. */
	for (const applet of ['ps', 'top', 'uptime']) {
		const e = corpus.find((x) => x.applet === applet);
		if (!e) continue;
		assert.ok((e.reason || '').startsWith('excluded:'), applet + ': must keep its exclusion reason');
	}
});

test('every normalizer use is declared with a reason', () => {
	for (const e of corpus) {
		if (!e.normalize) continue;
		assert.ok(e.reason && e.reason.length > 0, e.applet + ': normalize without a reason');
		for (const rule of e.normalize) assert.ok(NORMALIZERS.has(rule), e.applet + ': unknown rule ' + rule);
	}
});

/* ---------------------------------------------------------- fixture tree *
 * tools/parity/tree.json is the *specification* of the fixture tree; the
 * bytes under tools/parity/tree/ are its content.  Git stores content, the
 * executable bit and symlinks, but not hardlinks, and a checkout applies the
 * local umask.  So on a clean machine `hard1.txt`/`hard2.txt` come out as two
 * independent inodes at mode 0664: asserting `nlink === 2` on the working
 * tree measured the checkout, not the fixture.  It was green wherever
 * gen-applets.mjs had regenerated the tree in place and red on CI.
 *
 * So the manifest is materialized into a scratch directory here -- committed
 * bytes, then symlinks, hardlink groups and modes imposed from tree.json --
 * and *that* tree is validated.  Everything git does record is still read off
 * the checkout and compared to the manifest: bytes, symlink target, and the
 * executable bit (assertCommittedExecBits), so a corrupted fixture still
 * fails, and the negative cases below prove each assertion is live rather
 * than relaxed. */
const TREE_DIR = path.join(PARITY, 'tree');
const byPath = new Map(tree.entries.map((e) => [e.path, e]));

function scratchTree() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'parity-applets-tree-'));
}

/* Group id -> the paths that must share one inode: a member names its
 * canonical path, and the canonical is a group of one unless joined. */
function hardlinkGroups(rows) {
	const groups = new Map();
	for (const row of rows) {
		if (row.type !== 'file') continue;
		const canonical = row.hardlink || row.path;
		if (!groups.has(canonical)) groups.set(canonical, []);
		groups.get(canonical).push(row.path);
	}
	return groups;
}

/* The executable bit is the one mode bit git actually records, and the rw
 * bits are whatever the local umask made them -- so this is the only mode
 * check that has a witness outside tree.json.  It has to read the committed
 * file: materializeTree then imposes row.mode on the copy, so re-reading the
 * copy in verifyTree would only prove that the manifest was applied. */
function assertCommittedExecBits(rows) {
	for (const row of rows) {
		if (row.type !== 'file' && row.type !== 'directory') continue;
		const st = fs.lstatSync(path.join(TREE_DIR, row.path));
		assert.equal(st.mode & 0o111, row.mode & 0o111,
			row.path + ': committed exec bit');
	}
}

function materializeTree(dir, rows) {
	assertCommittedExecBits(rows);
	for (const row of rows) {
		const dest = path.join(dir, row.path);
		if (row.type === 'symlink') {
			/* Symlinks *are* committed content, so read the target back and
			 * then build our own link from the manifest. */
			assert.equal(fs.readlinkSync(path.join(TREE_DIR, row.path)),
				row.target, row.path + ': committed symlink target');
			fs.symlinkSync(row.target, dest);
			continue;
		}
		const buf = fs.readFileSync(path.join(TREE_DIR, row.path));
		assert.equal(buf.length, row.size, row.path + ': committed size');
		assert.equal(sha256(buf), row.sha256, row.path + ': committed sha256');
		fs.writeFileSync(dest, buf);
	}
	/* Topology second: each hardlink member replaces its own copy with a
	 * second name for the canonical file. */
	for (const row of rows) {
		if (!row.hardlink) continue;
		const dest = path.join(dir, row.path);
		fs.rmSync(dest, { force: true });
		fs.linkSync(path.join(dir, row.hardlink), dest);
	}
	for (const row of rows) {
		if (row.type !== 'file') continue;
		const dest = path.join(dir, row.path);
		fs.chmodSync(dest, row.mode);
		fs.utimesSync(dest, row.mtimeMs / 1000, row.mtimeMs / 1000);
	}
	return dir;
}

function verifyTree(dir, rows) {
	const byPath = new Map(rows.map((row) => [row.path, row]));
	for (const row of rows) {
		const file = path.join(dir, row.path);
		const st = fs.lstatSync(file);
		assert.equal(st.mode & 0o777, row.mode, row.path + ': mode');
		if (row.type === 'symlink') {
			assert.ok(st.isSymbolicLink(), row.path + ': must be a symlink');
			assert.equal(fs.readlinkSync(file), row.target, row.path + ': target');
			continue;
		}
		assert.ok(st.isFile(), row.path + ': must be a regular file');
		const buf = fs.readFileSync(file);
		assert.equal(buf.length, row.size, row.path + ': size');
		assert.equal(sha256(buf), row.sha256, row.path + ': sha256');
		if (row.hardlink) assert.ok(byPath.has(row.hardlink), row.path + ': group');
	}
	for (const [canonical, members] of hardlinkGroups(rows)) {
		const st = fs.lstatSync(path.join(dir, canonical));
		assert.equal(st.nlink, members.length, canonical + ': tree.json declares ' +
			members.length + ' names, disk has ' + st.nlink);
		for (const member of members) {
			const m = fs.lstatSync(path.join(dir, member));
			assert.equal(m.nlink, members.length, member + ': nlink');
			assert.equal(m.ino, st.ino, member + ': same inode as ' + canonical);
			assert.equal(m.dev, st.dev, member + ': same device as ' + canonical);
		}
	}
}

test('fixture tree matches tree.json (sha256, symlink, hardlink, mode)', () => {
	assert.equal(tree.epochMs, 1700000000000);
	assert.ok(byPath.has('link') && byPath.get('link').type === 'symlink');
	assert.ok(byPath.has('hard2.txt') && byPath.get('hard2.txt').hardlink === 'hard1.txt');
	assert.ok(byPath.has('a.txt.gz') && byPath.has('fixture.tar'));
	const dir = scratchTree();
	try {
		materializeTree(dir, tree.entries);
		verifyTree(dir, tree.entries);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

/* The manifest is only worth something if drift is still an error: break the
 * materialized tree the way a real edit would and require a throw. */
test('a tree that disagrees with tree.json is still an error', () => {
	const breakage = [
		['content drift', (dir) => fs.appendFileSync(path.join(dir, 'b.txt'), 'x')],
		['mode drift', (dir) => fs.chmodSync(path.join(dir, 'tiny.sh'), 0o644)],
		['symlink drift', (dir) => {
			fs.rmSync(path.join(dir, 'link'));
			fs.symlinkSync('b.txt', path.join(dir, 'link'));
		}],
		/* The CI failure itself: same bytes, same mode, no longer one inode. */
		['hardlink split', (dir) => {
			const second = path.join(dir, 'hard2.txt');
			const bytes = fs.readFileSync(second);
			fs.rmSync(second);
			fs.writeFileSync(second, bytes);
			fs.chmodSync(second, byPath.get('hard2.txt').mode);
		}],
	];
	for (const [what, breakIt] of breakage) {
		const dir = scratchTree();
		try {
			materializeTree(dir, tree.entries);
			verifyTree(dir, tree.entries); /* the clean tree passes first */
			breakIt(dir);
			assert.throws(() => verifyTree(dir, tree.entries), Error, what + ' went undetected');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

/* Drift on the committed side of the same contract: the exec bit is read off
 * the checked-out file, so losing it there must fail materializeTree.  The
 * fixture is restored in `finally` so the worktree is never left dirty. */
test('a committed fixture that disagrees with tree.json is still an error', () => {
	const victim = path.join(TREE_DIR, 'tiny.sh');
	const committed = fs.lstatSync(victim).mode & 0o777;
	const dir = scratchTree();
	try {
		/* tree.json says 0755; drop just the exec bit, leave rw to umask. */
		fs.chmodSync(victim, 0o644);
		assert.throws(() => materializeTree(dir, tree.entries),
			/committed exec bit/, 'exec bit drift in the committed fixture went undetected');
	} finally {
		fs.chmodSync(victim, committed);
		fs.rmSync(dir, { recursive: true, force: true });
	}
	assert.equal(fs.lstatSync(victim).mode & 0o777, committed, 'fixture restored');
});

test('gen-applets.mjs reproduces applets.json byte-identically', () => {
	const before = fs.readFileSync(CORPUS);
	const beforeTree = fs.readFileSync(TREE);
	const r = runNode([GEN]);
	assert.equal(r.status, 0, r.stderr);
	assert.ok(fs.readFileSync(CORPUS).equals(before), 'applets.json changed on regeneration');
	assert.ok(fs.readFileSync(TREE).equals(beforeTree), 'tree.json changed on regeneration');
	const check = runNode([GEN, '--check']);
	assert.equal(check.status, 0, check.stderr);
});

test('the runner --list enumerates every applet case', () => {
	const r = runNode([RUNNER, '--list']);
	assert.equal(r.status, 0, r.stderr);
	const lines = r.stdout.trim().split('\n');
	assert.equal(lines.length, EXPECTED_APPLETS);
	for (const line of lines) {
		const [name, json] = line.split('\t');
		assert.ok(list.includes(name), 'unknown applet in --list: ' + name);
		const argv = JSON.parse(json);
		assert.ok(Array.isArray(argv) && argv.length >= 1);
	}
});

test('the runner dry-run + --filter selects by applet name', () => {
	const all = runNode([RUNNER, '--dry-run']);
	assert.equal(all.status, 0, all.stderr);
	assert.match(all.stdout, /405 applets \(405 selected\)/);
	assert.match(all.stdout, /184 functional exclusions/);
	const some = runNode([RUNNER, '--dry-run', '--filter', '^(echo|ls)$']);
	assert.equal(some.status, 0, some.stderr);
	assert.match(some.stdout, /405 applets \(2 selected\)/);
	assert.match(some.stdout, /would run 2 case\(s\)/);
	const none = runNode([RUNNER, '--dry-run', '--filter', '^no-such-applet$']);
	assert.notEqual(none.status, 0);
});
/* ------------------------------------------------------------------ causes */
/* The baseline number alone does not order any work; the cause table does.
 * These are the rules the runner uses to turn one failed case into one line of
 * the x64lang work list, so they are pinned here rather than debugged later. */
const runner = await import(pathToFileURL(RUNNER).href);

test('a diagnostic run picks the side it was asked for, not neither', () => {
	/* --wasm-only used to null *both* sides and then read `wasm.rc` off the
	 * null (TypeError); the same bug hid the native diagnostic path. */
	assert.deepEqual(runner.selectSides({}), { native: true, wasm: true });
	assert.deepEqual(runner.selectSides({ wasmOnly: true }), { native: false, wasm: true });
	assert.deepEqual(runner.selectSides({ nativeOnly: true }), { native: true, wasm: false });
});

test('classifyFailure names the emitter diagnostic, not the exit code', () => {
	const f = (context, extra = {}) => runner.classifyFailure({ status: 'MISMATCH', ...extra, context });
	/* The two x64lang diagnostics a direct module can raise. */
	assert.deepEqual(f({ wasmTrap: 'x64lang: bad guest address 0x5c width 0x4' }, { wasmRc: 134 }),
		{ cause: 'emitter-bad-address', key: 'bad-address 0x5c w0x4', addr: '0x5c', width: '0x4' });
	assert.deepEqual(f({ wasmTrap: 'x64lang: guest trap at 0x4035c2 reason 2' }, { wasmRc: 132 }),
		{ cause: 'emitter-trap', key: 'trap 0x4035c2 reason 2', pc: '0x4035c2', reason: 2 });
	/* A runaway lifted recursion exhausts the host stack: not a guest address. */
	assert.equal(f({ wasmTrap: 'Maximum call stack size exceeded' }, { wasmRc: null }).cause, 'emitter-recursion');
	/* No trap and no result is a harness problem, never a pass. */
	assert.equal(f({}, { wasmRc: null }).cause, 'harness');
	assert.equal(runner.classifyFailure({ status: 'FAILED-TIMEOUT', side: 'wasm' }).cause, 'timeout');
	assert.equal(runner.classifyFailure({ status: 'FAILED-SPAWN', detail: 'docker: nope' }).cause, 'harness');
	/* A guest that ran and printed an unimplemented syscall is a host gap... */
	assert.equal(f({ wasmText: '"uname: Function not implemented\\n"' }, { wasmRc: 0 }).cause, 'host-enosys');
	/* ...and a clean run whose bytes or exit code differ is behaviour. */
	assert.equal(f({ wasmText: '"abc\\n"' }, { wasmRc: 0, offset: 1, nativeRc: 0 }).cause, 'behaviour');
	assert.equal(f({ wasmText: '""' }, { wasmRc: 1, nativeRc: 0, offset: null }).cause, 'exit-code');
	assert.equal(runner.classifyFailure({ status: 'IDENTICAL' }).cause, 'ok');
});
