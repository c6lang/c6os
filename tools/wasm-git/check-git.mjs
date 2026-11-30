#!/usr/bin/env node
/*
 * Acceptance for the wasm32-linux git build (V1 prerequisite, NO_CURL slice):
 *
 *   1. make sure build/wasm-git/git.wasm exists (run build-git.sh if not;
 *      WASM_GIT_SKIP_BUILD=1 fails instead);
 *   2. assert the module imports only the Linux ABI (`linux.syscall`,
 *      `linux.get_thread_area`) -- no `wasi_snapshot_preview1.*`, no `env.*` --
 *      and exports `_start` + `__heap_base`;
 *   3. run `git --version` through tools/wasm-linux/linux-host.mjs;
 *   4. in one throwaway host root: `git init`, add a small file, `git add`,
 *      `git -c user.name=x -c user.email=x@x commit -m init`, then
 *      `git rev-parse HEAD`; assert the ref/object really landed in the host
 *      directory (not just in guest memory).
 *
 * maintenance.auto is disabled through the guest HOME's .gitconfig because
 * wasm has no subprocess yet: without it `git commit` would attempt
 * `git maintenance run --auto` and the fork() stub would report ENOSYS.  That
 * is an optional post-commit child, not part of the commit itself; the check
 * still runs the exact `git -c ... commit -m init` command.
 *
 * Success prints `PASS: wasm-git version` once and ends with exactly:
 *   PASS: wasm-git init/add/commit
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_GIT_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-git')
);
const WASM = path.resolve(
	process.env.WASM_GIT || path.join(BUILD_ROOT, 'git.wasm')
);
const BUILD_SH = path.join(TOOLS_DIR, 'build-git.sh');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');

const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);
const VERSION_RE = /^git version \d+\.\d+/;
const SHA1_RE = /^[0-9a-f]{40}$/;

function fail(message) {
	console.error(`FAIL: wasm-git: ${message}`);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || p;
}

/* ---- ensure the artifact ---------------------------------------------- */

if (!fs.existsSync(WASM)) {
	if (process.env.WASM_GIT_SKIP_BUILD === '1') {
		fail(`${rel(WASM)} is missing; run bash ${rel(BUILD_SH)} first`);
	}
	console.error(`check-git: ${rel(WASM)} missing; running build-git.sh`);
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.error) fail(`could not run build-git.sh: ${build.error.message}`);
	if (build.status !== 0) fail(`build-git.sh exited with status ${build.status}`);
	if (!fs.existsSync(WASM)) fail('build-git.sh succeeded but git.wasm is missing');
}

/* ---- module shape ------------------------------------------------------ */

let module;
try {
	module = new WebAssembly.Module(fs.readFileSync(WASM));
} catch (err) {
	fail(`cannot decode ${rel(WASM)} as a wasm module: ${err.message}`);
}

const imports = WebAssembly.Module.imports(module);
const exports = WebAssembly.Module.exports(module);
const importIds = imports.map((i) => `${i.module}.${i.name}`);

for (const imp of imports) {
	const id = `${imp.module}.${imp.name}`;
	if (imp.kind !== 'function') fail(`unsupported import kind '${imp.kind}' for ${id}`);
	if (!ALLOWED_IMPORTS.has(id)) {
		fail(
			`unexpected import '${id}' -- wasm-git may only import ` +
				`${[...ALLOWED_IMPORTS].join(', ')}`
		);
	}
}
if (!imports.some((i) => i.module === 'linux' && i.name === 'syscall')) {
	fail("git.wasm does not import 'linux.syscall'; it is not a wasm32-linux build");
}

const exportNames = new Set(exports.map((e) => e.name));
for (const name of ['_start', '__heap_base']) {
	if (!exportNames.has(name)) fail(`module does not export '${name}'`);
}
if (!exports.some((e) => e.kind === 'memory')) fail('module exports no memory');

/* ---- run the guest through linux-host.mjs ------------------------------ */

const RUNNER = `
import { runWasm } from ${JSON.stringify(pathToFileURL(HOST_JS).href)};
const code = runWasm(process.env.WASM_GIT_RUN_WASM, {
	argv: JSON.parse(process.env.WASM_GIT_RUN_ARGV),
	env: JSON.parse(process.env.WASM_GIT_RUN_ENV || '{}'),
	root: process.env.WASM_GIT_RUN_ROOT || undefined,
	cwd: process.env.WASM_GIT_RUN_CWD || undefined,
	verbose: false,
});
process.exitCode = code;
`;

function runGuest(argv, { root, cwd, env: guestEnv = {}, timeout = 120_000 } = {}) {
	const env = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WASM_GIT_RUN_WASM: WASM,
		WASM_GIT_RUN_ARGV: JSON.stringify(argv),
		WASM_GIT_RUN_ENV: JSON.stringify(guestEnv),
	};
	// Determinism: the caller may have debug logging enabled for other checks.
	delete env.WASM_LINUX_DEBUG;
	delete env.WASM_LINUX_HOST_QUIET;
	delete env.WASM_LINUX_ROOT;
	delete env.WASM_LINUX_CWD;
	delete env.WASM_GIT_RUN_ROOT;
	delete env.WASM_GIT_RUN_CWD;
	if (root) env.WASM_GIT_RUN_ROOT = root;
	if (cwd) env.WASM_GIT_RUN_CWD = cwd;

	const result = spawnSync(
		process.execPath,
		['--input-type=module', '-e', RUNNER],
		{
			cwd: REPO_ROOT,
			encoding: 'utf8',
			timeout,
			maxBuffer: 16 * 1024 * 1024,
			env,
		}
	);
	if (result.error) fail(`could not run linux-host.mjs: ${result.error.message}`);
	return result;
}

function describe(argv, result) {
	return (
		`'${argv.join(' ')}' exited with status ${result.status ?? 'signal'}` +
		`\n  stdout: ${JSON.stringify(result.stdout ?? '')}` +
		`\n  stderr: ${JSON.stringify(result.stderr ?? '')}`
	);
}

function mustRun(argv, options) {
	const result = runGuest(argv, options);
	if (result.status !== 0) fail(describe(argv, result));
	return result;
}

/* ---- version + init / add / commit in one throwaway root --------------- */

let root = '';
try {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-git-'));
	// git's sanitize_stdfds() opens /dev/null at startup (setup.c).  The host
	// VFS maps guest "/" to this directory, so provide an empty file there:
	// reads see EOF and writes are harmless because std fds 0/1/2 are supplied
	// by the host itself.
	fs.mkdirSync(path.join(root, 'dev'), { recursive: true });
	fs.writeFileSync(path.join(root, 'dev/null'), '');

	// Use the exported root itself as the repository.  The current host VFS
	// resolves opendir(".") to "/" even when the guest cwd is deeper, so a
	// repo at /work/repo would be invisible to git's directory walk.  Keeping
	// the repo at "/" makes those relative reads land on the same tree.
	const repo = root;
	const home = path.join(root, 'home');
	const tmp = path.join(root, 'tmp');
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(tmp, { recursive: true });

	// No subprocess support yet: keep the optional post-commit
	// `git maintenance run --auto` child out of the acceptance.  The host VFS
	// reports host uid/gid for files while the guest euid comes from the host
	// shim, so mark the throwaway repo tree as a safe directory.
	fs.writeFileSync(
		path.join(home, '.gitconfig'),
		'[maintenance]\n\tauto = false\n[safe]\n\tdirectory = *\n'
	);

	const env = {
		HOME: '/home',
		TMPDIR: '/tmp',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_PAGER: 'cat',
		PAGER: 'cat',
		TZ: 'UTC',
		LANG: 'C',
		LC_ALL: 'C',
		PATH: '/bin:/usr/bin',
	};

	const version = mustRun(['git', '--version'], { root, cwd: '/', env });
	const versionOut = (version.stdout || '').trim();
	if (!VERSION_RE.test(versionOut)) {
		fail(`'git --version' printed ${JSON.stringify(versionOut)}, expected "git version ..."`);
	}
	console.error(`check-git: version: ${versionOut}`);
	console.log('PASS: wasm-git version');

	const runOpts = { root, cwd: '/', env };

	mustRun(['git', 'init'], runOpts);
	if (!fs.existsSync(path.join(repo, '.git/HEAD'))) {
		fail(`'git init' left no .git/HEAD under ${repo}`);
	}

	fs.writeFileSync(path.join(repo, 'a.txt'), 'hello wasm git\n');

	mustRun(['git', 'add', 'a.txt'], runOpts);
	if (!fs.existsSync(path.join(repo, '.git/index'))) {
		fail(`'git add' left no .git/index under ${repo}`);
	}

	mustRun(
		['git', '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-m', 'init'],
		runOpts
	);

	const rev = mustRun(['git', 'rev-parse', 'HEAD'], runOpts);
	const sha = (rev.stdout || '').trim();
	if (!SHA1_RE.test(sha)) {
		fail(`'git rev-parse HEAD' printed ${JSON.stringify(rev.stdout ?? '')}, expected a 40-hex SHA-1`);
	}

	const objectPath = path.join(repo, '.git/objects', sha.slice(0, 2), sha.slice(2));
	if (!fs.existsSync(objectPath)) {
		fail(`rev-parse HEAD=${sha} but ${rel(objectPath)} does not exist`);
	}
	const head = fs.readFileSync(path.join(repo, '.git/HEAD'), 'utf8').trim();
	if (head.startsWith('ref: ')) {
		const refPath = path.join(repo, '.git', head.slice('ref: '.length));
		if (!fs.existsSync(refPath)) fail(`HEAD points at ${head} but ${rel(refPath)} is missing`);
		const ref = fs.readFileSync(refPath, 'utf8').trim();
		if (ref !== sha) fail(`HEAD ref contains ${ref}, rev-parse printed ${sha}`);
	} else if (head !== sha) {
		fail(`detached HEAD contains ${head}, rev-parse printed ${sha}`);
	}

	console.error(
		`check-git: init/add/commit ok; HEAD=${sha} ` +
			`(${fs.statSync(objectPath).size} byte commit object)`
	);
} finally {
	if (root) fs.rmSync(root, { recursive: true, force: true });
}

console.error(
	`check-git: ${rel(WASM)} ${fs.statSync(WASM).size} bytes, ` +
		`imports: ${importIds.join(', ')}`
);
console.log('PASS: wasm-git init/add/commit');