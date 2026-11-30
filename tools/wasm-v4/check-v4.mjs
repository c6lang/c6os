#!/usr/bin/env node
/*
 * V4 acceptance probe: in-guest `git clone file:///src` -> guest make ->
 * host-side check, with the native host-spawn bridge disabled.
 *
 * Every stage is a real wasm32-linux process under tools/wasm-linux/linux-host.mjs:
 *
 *   0. wasm git rev-parse reads the pinned source repository in the guest VFS;
 *   1. wasm `git clone file:///src /clone` forks a guest shell, execve()s the
 *      same git image as /bin/git-upload-pack (and git pack-objects), and moves
 *      the packfile over real guest pipes (SYS_pipe2 = 59).  No native git,
 *      shell or make is spawned: hostExec is explicitly { enabled: false };
 *   2. the cloned worktree gets a Makefile written by guest ash, and wasm
 *      make forks and execve()s /bin/sh to build a marker inside /clone;
 *   3. the host verifies the cloned HEAD/ref/worktree and the marker in the
 *      exported guest directory.
 *
 * The default (no --accept-partial) FAILS if stage 1 does not succeed.  The
 * legacy shared-clone-equivalent fallback is kept only as an explicit
 * diagnostic behind --accept-partial; it is never reported as V4 success.
 *
 * Exit codes: 0 = full chain passed (or explicit --accept-partial diagnostic),
 * 1 = a required stage failed.  Success ends with a PASS line naming the
 * full chain; a partial run always prints PARTIAL.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const RUNNER = path.join(REPO_ROOT, 'tools/wasm-git/guest-run.mjs');
const GIT_BUILD = path.join(REPO_ROOT, 'build/wasm-git');
const LINUX_BUILD = path.join(REPO_ROOT, 'build/wasm-linux');
const GIT_WASM = path.join(GIT_BUILD, 'git-async.wasm');
const BUSYBOX_WASM = path.join(LINUX_BUILD, 'busybox.wasm');
const SH_LINKED = path.join(GIT_BUILD, 'sh-fork-linked.wasm');
const SH_WASM = path.join(GIT_BUILD, 'sh-async.wasm');
const MAKE_WASM = path.join(LINUX_BUILD, 'make-recipe-async.wasm');
const ASYNCIFY_JS = path.join(REPO_ROOT, 'tools/wasm-linux/asyncify.mjs');
const HOST_JS = path.join(REPO_ROOT, 'tools/wasm-linux/linux-host.mjs');
const FORKSHIM_C = path.join(REPO_ROOT, 'tools/wasm-linux/forkshim.c');
const SYSROOT = path.join(LINUX_BUILD, 'sysroot');
const CLANG = process.env.MUSL_CC || 'clang';
const WASM_OPT = process.env.WASM_OPT || 'wasm-opt';
const ACCEPT_PARTIAL = process.argv.includes('--accept-partial');
const SHA_RE = /^[0-9a-f]{40}$/;
const HOST_EXEC = Object.freeze({ enabled: false }); // explicit: no spawn bridge
const GUEST_ENV = Object.freeze({
	HOME: '/home',
	TMPDIR: '/tmp',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_PAGER: 'cat',
	PAGER: 'cat',
	TZ: 'UTC',
	LANG: 'C',
	LC_ALL: 'C',
	PATH: '/bin:/usr/bin',
});
const GIT_IMPORTS = ['linux.fork', 'linux.get_thread_area', 'linux.syscall'].join(',');
const ASYNC_EXPORTS = [
	'__stack_pointer', 'asyncify_start_unwind', 'asyncify_stop_unwind',
	'asyncify_start_rewind', 'asyncify_stop_rewind', 'asyncify_get_state',
];

function fail(msg) {
	console.error(`FAIL: wasm-v4: ${msg}`);
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || '.';
}

function run(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
	if (res.error) fail(`cannot run ${cmd}: ${res.error.message}`);
	return res;
}

function moduleInfo(file) {
	const m = new WebAssembly.Module(fs.readFileSync(file));
	return {
		imports: WebAssembly.Module.imports(m).map((i) => `${i.module}.${i.name}`).sort(),
		exports: WebAssembly.Module.exports(m).map((e) => `${e.name}:${e.kind}`),
	};
}

function requireAsyncShape(label, file, needImport) {
	const info = moduleInfo(file);
	if (info.imports.join(',') !== GIT_IMPORTS) {
		fail(`${label} imports ${info.imports.join(', ')}; expected ${GIT_IMPORTS}`);
	}
	if (!needImport || !info.imports.includes(needImport)) {
		fail(`${label} is missing the ${needImport} import`);
	}
	for (const name of ASYNC_EXPORTS) {
		if (!info.exports.includes(`${name}:${name === '__stack_pointer' ? 'global' : 'function'}`)) {
			fail(`${label} is missing export ${name}`);
		}
	}
	return info;
}

function resolveCommand(name) {
	if (!name) return '';
	if (name.includes('/')) return fs.existsSync(name) ? name : '';
	return (run('sh', ['-c', 'command -v -- "$1"', 'sh', name]).stdout || '').trim();
}

function resolveWasmLd() {
	const explicit = resolveCommand(process.env.MUSL_LD);
	if (explicit) return explicit;
	const printed = (run(CLANG, ['--target=wasm32', '-print-prog-name=wasm-ld']).stdout || '').trim();
	if (printed && printed !== 'wasm-ld' && fs.existsSync(printed)) return printed;
	return resolveCommand('wasm-ld');
}

function resolveBuiltins() {
	for (const root of [process.env.WASM_LINUX_COMPILER_RT, '/tmp/wasm-alpine/wasi-sdk-29']) {
		if (!root) continue;
		if (fs.existsSync(root) && fs.statSync(root).isFile()) return root;
	}
	const resdir = (run(CLANG, ['--print-resource-dir']).stdout || '').trim();
	const roots = [
		resdir,
		process.env.WASI_SDK_PATH,
		path.join(REPO_ROOT, 'build/wasm-alpine/toolchain/wasi-sdk'),
		'/tmp/wasm-alpine/wasi-sdk-29',
	].filter(Boolean);
	for (const root of roots) {
		const clangDir = path.join(root, 'lib/clang');
		let versions = [];
		try {
			versions = fs.readdirSync(clangDir, { withFileTypes: true })
				.filter((d) => d.isDirectory()).map((d) => d.name);
		} catch { /* optional */ }
		for (const version of versions) {
			const lib = path.join(clangDir, version, 'lib');
			let archs = [];
			try {
				archs = fs.readdirSync(lib, { withFileTypes: true })
					.filter((d) => d.isDirectory() && d.name.startsWith('wasm32-'))
					.map((d) => d.name);
			} catch { /* optional */ }
			for (const arch of archs) {
				const hit = path.join(lib, arch, 'libclang_rt.builtins.a');
				if (fs.existsSync(hit)) return hit;
			}
		}
		for (const arch of ['wasm32-unknown-unknown', 'wasm32-unknown-wasip1']) {
			const hit = path.join(root, 'lib', arch, 'libclang_rt.builtins.a');
			if (fs.existsSync(hit)) return hit;
		}
	}
	fail('wasm32 compiler-rt builtins not found; set WASM_LINUX_COMPILER_RT');
}

function objectFiles(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'scripts') continue; // host kconfig objects
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...objectFiles(full));
		else if (entry.name.endsWith('.o')) out.push(full);
	}
	return out.sort();
}

/**
 * Build an Asyncify-instrumented /bin/sh from the pinned BusyBox objects.
 * BusyBox ash uses vfork() to run the external command from `sh -c`, so the
 * published single-process busybox.wasm cannot host `git-upload-pack`.
 * build-busybox.sh and busybox-compat/* are only read, never edited.
 */
function ensureAsyncSh() {
	const stampFile = path.join(GIT_BUILD, 'sh-async.stamp');
	const compatObj = path.join(LINUX_BUILD, 'busybox-build/wasm-compat.o');
	const busySrc = path.join(LINUX_BUILD, 'busybox-src');
	const shimObj = path.join(GIT_BUILD, 'sh-forkshim.o');
	const objects = objectFiles(busySrc);
	const hash = crypto.createHash('sha256');
	for (const file of [BUSYBOX_WASM, compatObj, FORKSHIM_C, ASYNCIFY_JS,
		fileURLToPath(import.meta.url), ...objects]) {
		hash.update(path.basename(file));
		hash.update(fs.statSync(file).mtimeMs.toString());
		hash.update(fs.readFileSync(file));
	}
	const stamp = hash.digest('hex');
	if (fs.existsSync(SH_WASM) && fs.existsSync(stampFile)
		&& fs.readFileSync(stampFile, 'utf8').trim() === stamp) {
		return moduleInfo(SH_WASM);
	}
	console.error(`check-v4: relinking async ash from ${rel(busySrc)} (${objects.length} objects)`);
	const commons = ['--target=wasm32', '-matomics', '-mbulk-memory', `--sysroot=${SYSROOT}`, '-O2'];
	let res = run(CLANG, [...commons, '-c', FORKSHIM_C, '-o', shimObj]);
	if (res.status !== 0) fail(`forkshim compile failed: ${res.stderr?.trim()}`);
	const ld = resolveWasmLd();
	const rtlib = resolveBuiltins();
	const args = [
		...commons, `-fuse-ld=${ld}`, '-nostdlib', '-static',
		'-Wl,--no-entry', '-Wl,--export=_start', '-Wl,--export=__heap_base',
		'-Wl,--export=__stack_pointer', '-Wl,--stack-first', '-Wl,-z,stack-size=1048576',
		path.join(SYSROOT, 'lib/crt1.o'), compatObj, shimObj, ...objects,
		path.join(busySrc, 'libbb/lib.a'), rtlib, '-lc', '-o', SH_LINKED,
	];
	res = run(CLANG, args);
	if (res.status !== 0) fail(`async ash relink failed: ${res.stderr?.trim()}`);
	res = run(WASM_OPT, [SH_LINKED, '--asyncify',
		'--pass-arg=asyncify-imports@linux.fork,linux.syscall',
		'-o', `${SH_WASM}.tmp`], { stdio: 'inherit' });
	if (res.status !== 0) fail('asyncify failed for async ash');
	fs.renameSync(`${SH_WASM}.tmp`, SH_WASM);
	fs.writeFileSync(stampFile, `${stamp}\n`);
	return moduleInfo(SH_WASM);
}

/** Read the current worktree's pinned HEAD and its object store location. */
function pinnedSource() {
	const dotgit = path.join(REPO_ROOT, '.git');
	const st = fs.statSync(dotgit);
	let gitDir;
	let commonDir;
	if (st.isDirectory()) {
		gitDir = dotgit;
		commonDir = dotgit;
	} else {
		const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, 'utf8'));
		if (!match) fail(`cannot parse ${rel(dotgit)}`);
		gitDir = path.resolve(REPO_ROOT, match[1]);
		const cd = path.join(gitDir, 'commondir');
		commonDir = fs.existsSync(cd)
			? path.resolve(gitDir, fs.readFileSync(cd, 'utf8').trim())
			: gitDir;
	}
	const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
	let sha = head;
	if (head.startsWith('ref: ')) {
		const ref = head.slice('ref: '.length);
		sha = '';
		for (const base of [gitDir, commonDir]) {
			const file = path.join(base, ref);
			if (fs.existsSync(file)) {
				sha = fs.readFileSync(file, 'utf8').trim();
				break;
			}
		}
		if (!sha) {
			const packed = path.join(commonDir, 'packed-refs');
			if (fs.existsSync(packed)) {
				for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
					const m = /^([0-9a-f]{40})\s+(.+)$/.exec(line);
					if (m && m[2] === ref) {
						sha = m[1];
						break;
					}
				}
			}
		}
	}
	if (!SHA_RE.test(sha)) fail(`cannot resolve pinned HEAD from ${rel(dotgit)}`);
	return { sha, objects: path.join(commonDir, 'objects') };
}

/** Spawn only a Node linux-host.mjs runner; the guest module does the work. */
function guest(module, argv, root, cwd = '/', timeout = 300000) {
	const res = spawnSync(
		process.execPath,
		[RUNNER, module, JSON.stringify({
			root,
			cwd,
			argv,
			env: GUEST_ENV,
			verbose: false,
			hostExec: HOST_EXEC, // never the V1-V3 native spawn bridge
		})],
		{ encoding: 'utf8', timeout, maxBuffer: 512 * 1024 * 1024 }
	);
	if (res.error) fail(`cannot launch linux-host.mjs runner: ${res.error.message}`);
	return {
		rc: res.status ?? 1,
		out: res.stdout ?? '',
		err: res.stderr ?? '',
	};
}

function describe(label, r) {
	console.error(
		`check-v4: ${label} -> rc=${r.rc}\n` +
			`  stdout=${JSON.stringify(r.out.slice(0, 500000))}\n` +
			`  stderr=${JSON.stringify(r.err.slice(0, 5000000))}`
	);
}

function must(label, module, argv, root, cwd = '/') {
	const r = guest(module, argv, root, cwd);
	describe(label, r);
	if (r.rc !== 0) fail(`${label} exited ${r.rc}`);
	return r;
}

/** Write a guest file through the BusyBox ash printf builtin (guest syscalls). */
function guestWrite(root, sh, guestPath, content) {
	// `content` contains literal backslash escapes; printf's format string
	// interprets them, so we do not need any host-side file writing here.
	must(`write ${guestPath}`, sh, ['sh', '-c', `printf ${JSON.stringify(content)} > ${guestPath}`], root);
}

const source = pinnedSource();
// sh-async.wasm is produced by ensureAsyncSh() below, so it is not in the
// pre-flight artifact list.
for (const artifact of [GIT_WASM, MAKE_WASM, BUSYBOX_WASM]) {
	if (!fs.existsSync(artifact)) fail(`missing ${rel(artifact)}`);
}
const gitInfo = requireAsyncShape('git-async.wasm', GIT_WASM, 'linux.fork');
const makeInfo = requireAsyncShape('make-recipe-async.wasm', MAKE_WASM, 'linux.fork');
const shInfo = ensureAsyncSh();
console.error(
	`check-v4: git[${gitInfo.imports.join(',')}] make[${makeInfo.imports.join(',')}] ` +
		`sh[${shInfo.imports.join(',')}] hostExec=disabled`
);

let root = '';
try {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-v4-'));
	for (const dir of ['dev', 'home', 'tmp', 'bin', 'src/.git/objects', 'src/.git/refs/heads']) {
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	}
	fs.writeFileSync(path.join(root, 'dev/null'), '');
	fs.writeFileSync(
		path.join(root, 'home/.gitconfig'),
		'[maintenance]\n\tauto = false\n[safe]\n\tdirectory = *\n'
	);
	// The wasm images live in the guest VFS: git forks, execve()s /bin/sh,
	// which in turn runs git-upload-pack and git pack-objects from PATH.
	fs.copyFileSync(GIT_WASM, path.join(root, 'bin/git'));
	fs.copyFileSync(SH_WASM, path.join(root, 'bin/sh'));
	fs.copyFileSync(MAKE_WASM, path.join(root, 'bin/make'));
	for (const name of ['git', 'sh', 'make']) {
		fs.chmodSync(path.join(root, 'bin', name), 0o755); // guest PATH lookup checks X_OK
	}
	for (const name of ['git-upload-pack', 'git-pack-objects', 'git-index-pack', 'git-rev-list']) {
		const alias = path.join(root, 'bin', name);
		try { fs.linkSync(path.join(root, 'bin/git'), alias); }
		catch { fs.copyFileSync(GIT_WASM, alias); }
		fs.chmodSync(alias, 0o755);
	}

	// Map the pinned current worktree into the guest.  Hardlinks keep this
	// cheap; a plain copy is the fallback when /tmp and the repo are on
	// different filesystems.
	try {
		fs.cpSync(source.objects, path.join(root, 'src/.git/objects'), {
			recursive: true,
			useHardLinks: true,
		});
	} catch {
		fs.cpSync(source.objects, path.join(root, 'src/.git/objects'), { recursive: true });
	}
	fs.writeFileSync(path.join(root, 'src/.git/HEAD'), 'ref: refs/heads/v4src\n');
	fs.writeFileSync(path.join(root, 'src/.git/refs/heads/v4src'), `${source.sha}\n`);
	fs.writeFileSync(
		path.join(root, 'src/.git/config'),
		'[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfilemode = false\n'
	);
	const git = path.join(root, 'bin/git');
	const sh = path.join(root, 'bin/sh');
	const make = path.join(root, 'bin/make');
	console.error(`check-v4: guest root ${rel(root)}, pinned HEAD=${source.sha}`);

	/* ---- stage 0: pinned source is readable by wasm git ---------------- */
	const srcHead = must('wasm git rev-parse pinned source', git,
		['git', '--git-dir=/src/.git', 'rev-parse', 'HEAD'], root);
	if (srcHead.out.trim() !== source.sha) {
		fail(`source HEAD ${JSON.stringify(srcHead.out.trim())} != pinned ${source.sha}`);
	}

	/* ---- stage 1: the real git clone ----------------------------------- */
	const clone = guest(git, ['git', 'clone', 'file:///src', '/clone'], root);
	describe('wasm git clone file:///src /clone', clone);

	if (clone.rc !== 0) {
		if (!ACCEPT_PARTIAL) {
			fail(`git clone file:///src exited ${clone.rc}: ${clone.err.slice(-4000)}`);
		}
		console.log(
			`PARTIAL: wasm git clone blocked: file:///src -> rc=${clone.rc} ` +
				'(--accept-partial diagnostic; NOT V4 success)'
		);
		fs.rmSync(path.join(root, 'clone'), { recursive: true, force: true });
		/* Diagnostic only: the old guest-only shared-clone equivalent.
		 * The current VFS resolves git's relative work-tree walk at "/", so
		 * the stand-in repository lives at the guest root. */
		must('diagnostic wasm git init (guest /)', git, ['git', 'init'], root);
		guestWrite(root, sh, '/.git/objects/info/alternates', '/src/.git/objects\\n');
		must('diagnostic wasm git update-ref', git, ['git', 'update-ref', 'refs/heads/v4', source.sha], root);
		guestWrite(root, sh, '/.git/HEAD', 'ref: refs/heads/v4\\n');
		const head = must('diagnostic wasm git rev-parse HEAD', git, ['git', 'rev-parse', 'HEAD'], root);
		if (head.out.trim() !== source.sha) fail(`diagnostic HEAD ${JSON.stringify(head.out.trim())}`);
		must('diagnostic wasm git read-tree HEAD', git, ['git', 'read-tree', 'HEAD'], root);
		must('diagnostic wasm git checkout-index -a', git, ['git', 'checkout-index', '-a'], root);
		if (!fs.existsSync(path.join(root, 'Makefile'))) fail('diagnostic checkout left no /Makefile');
		guestWrite(root, sh, '/Makefile', 'all:\\n\\t@echo v4-marker > /marker\\n');
		const mkDiag = guest(make, ['make', '-f', '/Makefile', 'all'], root);
		describe('diagnostic wasm make -f /Makefile all', mkDiag);
		if (mkDiag.rc !== 0) fail(`diagnostic make exited ${mkDiag.rc}`);
		if (fs.readFileSync(path.join(root, 'marker'), 'utf8') !== 'v4-marker\n') {
			fail('diagnostic marker mismatch');
		}
		console.log('PARTIAL: V4 clone->make->check blocked at clone; diagnostic passed');
	} else {
		/* ---- stage 2: build inside the cloned worktree ------------------ */
		if (!fs.existsSync(path.join(root, 'clone/.git/HEAD'))) {
			fail('git clone exited 0 but left no /clone/.git/HEAD');
		}
		if (!fs.existsSync(path.join(root, 'clone/Makefile'))) {
			fail('git clone left no /clone/Makefile in the checked-out worktree');
		}
		guestWrite(root, sh, '/clone/Makefile', 'all:\\n\\t@echo v4-marker > /clone/marker\\n');
		const mk = guest(make, ['make', '-f', '/clone/Makefile', 'all'], root, '/clone');
		describe('wasm make -f /clone/Makefile all (cwd=/clone)', mk);
		if (mk.rc !== 0) fail(`make in cloned worktree exited ${mk.rc}`);

		/* ---- stage 3: host-side verification of guest-written files ----- */
		const markerPath = path.join(root, 'clone/marker');
		const marker = fs.existsSync(markerPath)
			? fs.readFileSync(markerPath, 'utf8')
			: null;
		if (marker !== 'v4-marker\n') fail(`/clone/marker was ${JSON.stringify(marker)}`);
		const headFile = fs.readFileSync(path.join(root, 'clone/.git/HEAD'), 'utf8').trim();
		if (headFile !== 'ref: refs/heads/v4src') {
			fail(`/clone/.git/HEAD was ${JSON.stringify(headFile)}`);
		}
		const refFile = path.join(root, 'clone/.git/refs/heads/v4src');
		if (!fs.existsSync(refFile) || fs.readFileSync(refFile, 'utf8').trim() !== source.sha) {
			fail(`/clone/.git/refs/heads/v4src does not contain the pinned HEAD ${source.sha}`);
		}
		console.log(
			`PASS: V4 wasm git clone -> make in cloned worktree -> host check; ` +
				`HEAD=${source.sha}, marker=${JSON.stringify(marker)}, hostExec=disabled`
		);
	}
} finally {
	if (root) fs.rmSync(root, { recursive: true, force: true });
}
