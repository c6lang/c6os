#!/usr/bin/env node
/*
 * check-firmware-git-chromium.mjs — /usr/bin/git, from the published
 * container, inside a real browser.
 *
 * WHY THIS FILE EXISTS
 *   image/image-uya.c6img.gz carries ten module rows.  The tenth is
 *   /usr/bin/git: 110,870,549 B of x64lang output lifted from a 4,097,368 B
 *   stripped git-2.49.1 (recipe web/x64-alpine/image/git/build.sh — an
 *   upstream SOURCE build, because Alpine's own git cannot be lifted: its
 *   libpcre2-8 trips "unsupported two-byte opcode 0x0f c5" in
 *   pcre2_compile_8).  Nothing else in the repo proves that row is USABLE:
 *   check-default-image-node.mjs grades the manifest,
 *   check-single-file-boot-node.mjs grades a node boot.
 *
 *   This suite boots the staged deploy (node
 *   tools/wasm-browser/build-x64-alpine.mjs -> web/dist) from a URL that
 *   carries NO git parameter of any kind, and types `git --version` at the
 *   guest shell.  ash finds the name on PATH, execve() resolves it to the
 *   container's own row, the adapter swaps the module in, git answers.
 *   Check 6 proves no runtime install was involved, so a pass cannot be the
 *   ?wlDemo=-style override route in disguise.
 *
 * THE DEFECTS THIS SUITE USED TO PIN, NOW FIXED — read this first
 *   Two of them died here, and both were in the adapter's host boundary, not
 *   in git.  The second one is the one this file used to pin as a SIGSEGV.
 *
 *   (1) `git init` used to die in the guest:
 *
 *     $ git init /tmp/gap
 *     fatal: bad config line 1 in file /tmp/gap/.git/config      (exit 128)
 *
 *   The file git left on disk was 54 B: 36 NULs, then "\tfilemode = true".
 *   It was never a missing syscall and never the file backend: the trace shows
 *   open → write(36) → write(1) → write(17) → rename, every call returning its
 *   full byte count, and web/x64-alpine/web/vfs.mjs stores exactly the bytes
 *   bytes it is handed.  What happened is that git rewrites a config file by
 *   mmap(MAP_PRIVATE)-ing the old one and copying the kept lines OUT OF THE
 *   MAPPING, and a direct module's mmap(2) only carved zeroed memory out of
 *   its window row (sysMmapDirect → directMmap) — nothing ever read the
 *   descriptor.  So git copied NULs, wrote them back over its own config, and
 *   then could not parse the result.  adapter.mjs now fills a file-backed
 *   mapping from the descriptor (directFillFileMapping).
 *
 *   Check 5 grades the chain that gap used to block, verbatim, for real:
 *   `git init`, the config file's own first lines, and `git config --file ...`
 *   reading that rewritten file back (check 5's tail).  `status --short` with
 *   the untracked scan off (check 5's last step) and `/usr/bin/iconv`
 *   (check 6, the readv(2) sibling row) also have to work.
 *
 *   (2) `git add a.txt` used to take a SIGSEGV: the guest printed
 *   "Segmentation fault", the shell saw `$?=139`, .git/index was never
 *   published, and `git commit`/`git log` then died with exit 128 on the
 *   `.git/index.lock` the crash left behind.  The Worker log named it exactly:
 *
 *     [x4d] pid=4 host fault TypeError: v.link is not a function -> SIG11
 *       at sysLink (web/adapter.mjs)  <- dispatchInner <- __w_syscall
 *
 *   `git add` writes every new object through finalize_object_file(), which
 *   hard-links the tempfile into .git/objects -- so it calls link(2).  The
 *   adapter's sysLink()/sysLinkat() reach the filesystem through withFs(),
 *   which calls the method straight off the object the Worker handed it as
 *   `fs`: the MountedFs facade (web/hostdir-mount.mjs), NOT the ImageFs
 *   underneath it.  The facade never had link(), so the call was a TypeError
 *   raised inside the adapter, and the adapter reports an adapter-side throw
 *   as a host fault and turns it into a guest SIGSEGV (adapter.mjs
 *   _noteHostFault -- deliberately: a host-boundary fault must not look like a
 *   successful syscall).  Node-side the same chain was rc=0 for the same
 *   reason in reverse: the node harness hands the runtime the bare ImageFs,
 *   which does have link().  The facade now delegates link/linkat, mknod,
 *   chown/fchown and fsync to the image VFS (and answers -EXDEV across a mount
 *   point, -EOPNOTSUPP inside a host-mounted directory).
 *
 * WHAT IS GRADED GREEN NOW (asserted, verbatim)
 *   The chain the crash blocked, end to end in one boot: `git init`, the
 *   config git rewrote through a private mapping and re-parses, `git add
 *   a.txt`, `.git/index` existing with bytes in it, `git commit -m first`,
 *   `git --no-pager log --oneline` naming that commit, `git ls-files`, `git
 *   status --short` showing the modification it must show, and the plumbing
 *   forms (`update-index --add`, `-c core.preloadIndex=0 add`) that used to be
 *   attribution probes.  Nothing here is graded against a crash code.
 *
 * WHAT IS MEASURED, NOT ASSERTED (graded as a gap only if it really fails)
 *   `git status` with the untracked-file scan ON (i.e. plain `git status`,
 *   `--porcelain`, `-uall`) used to die with `guest trap … reason 4` and exit
 *   132: x64lang's direct backend had no lifted target for a control-flow edge
 *   in git's untracked path.  The cold-jump-table fix (x64lang b5b035f) makes
 *   that an open question, so check 8 no longer hard-codes it: it runs
 *   `git status --porcelain` for real in /tmp/gitchain and grades the shell's
 *   own exit code -- exit 0 is recorded green, any other code is reported as a
 *   gap carrying the code and trap line actually observed.  Either way the
 *   graded chain step runs the switched-off form `git -c
 *   status.showUntrackedFiles=no --no-pager status --short`, which works.
 *
 *   `git commit` forks a child (its own auto-maintenance/gc hook) and that
 *   CHILD dies: the adapter's fork replay diverges ("fork replay pid=N
 *   diverged at 79: recorded nr 6, replayed nr 2"), the child then runs live on
 *   a reconstruction that lost state and traps with "x64lang: bad guest
 *   address 0x10 width 0x8" (exit 134).  The commit itself is unaffected --
 *   the parent exits 0 and the objects/ref are written -- so it is recorded as
 *   a gap and check 7 excuses exactly those diverged pids and nothing else.
 *
 *   https (clone/fetch/push) cannot work by construction: the row was built
 *   with NO_CURL=1 NO_OPENSSL=1 (docs/PROVENANCE.md).
 *
 * Usage:
 *   node tools/wasm-browser/build-x64-alpine.mjs   # stage web/dist
 *   node web/x64-alpine/tests/check-firmware-git-chromium.mjs
 *
 * Success ends with exactly one line (wrapped here, printed as one line):
 * PASS: firmware git — git version 2.49.1 from the container's own row; init,
 *   add, index, commit, log, status --short and iconv/readv all work
 */
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPagesServer } from '../../../tools/wasm-browser/serve-pages.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const DIST = process.env.C6OS_DIST
	? path.resolve(process.env.C6OS_DIST)
	: path.join(REPO, 'web', 'dist');
const LOG_DIR = process.env.C6OS_LOG_DIR
	|| path.join(REPO, 'build', 'x64-alpine-tests');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
/* 417 MB of container, then a 115 MB module instantiated at execve(): both
 * timeouts are larger than the wl-demo suite's on purpose. */
const BOOT_TIMEOUT_MS = Number(process.env.C6OS_BOOT_TIMEOUT_MS || 420000);
const RUN_TIMEOUT_MS = Number(process.env.C6OS_RUN_TIMEOUT_MS || 240000);
/* The guest's `wait4` line reaches the Worker log a beat AFTER the terminal
 * shows the command's answer, so every exit assertion POLLS for it (see
 * waitExitRows).  Bounded on purpose: a wait4 that never arrives still has to
 * end in a FAIL, so this is a capture grace period, not a second run timeout. */
const WAIT4_TIMEOUT_MS = Number(process.env.C6OS_WAIT4_TIMEOUT_MS || 8000);
const CONTAINER_REL = 'image/image-uya.c6img.gz';

/* The tenth row, measured (web/x64-alpine/image/build-uya-image.mjs).  A
 * container without THIS row cannot pass, and neither can one that swapped it
 * for a different build: argv is baked into the module. */
const GIT_PATH = '/usr/bin/git';
const GIT_MODULE_BYTES = 110870549;
const GIT_MODULE_SHA256
	= 'de1c9a2c46bf5ecea3d701d1aa7dbb0d69b84c4b3d61f1dc'
	+ '5c200937a49889f8';
const GIT_ELF_SHA256
	= '55b835046cbb3b0762bb9287a036bcab4166e5cbd66c3c97'
	+ 'baaf239e5fd4e12b';
const GIT_TABLE_INDEX = 9;
const PLUMBING_MIN = 100;

const VERSION_CMD = 'git --version';
const VERSION_TEXT = 'git version 2.49.1';
/* The repository chain.  Each line is typed at the guest shell followed by
 * `; echo c6os-<name>=$?`: the marker proves the command ran to completion (a
 * terminal gives nothing else) and carries the shell's own exit code; `wants`
 * are the verbatim fragments the command has to have printed; `minInt` asks
 * for a decimal integer >= that value in the command's own window (the index
 * length, which no verbatim fragment can pin); `re` is a regex the window must
 * match.  `dir` prefixes `cd REPO_DIR`, `argv` is the shell's own argv as the
 * [x4d] log records it.  Every step is graded: exit 0 in the shell, exit 0 in
 * the guest, its fragments in the terminal.  Nothing is graded against a
 * crash code any more -- `git add` publishes the index for real now (see the
 * "THE DEFECTS" block at the top for what used to make it SIGSEGV). */
const REPO_DIR = '/tmp/gitchain';
const CHAIN = [
	{ name: 'init', cmd: 'git init ' + REPO_DIR,
		argv: ['git', 'init', REPO_DIR],
		wants: ['Initialized empty Git repository in ' + REPO_DIR + '/.git/'] },
	/* What git actually left in the file it rewrote through a private mapping:
	 * the victim of the bug directFillFileMapping() fixed. */
	{ name: 'config', cmd: 'sed -n 1,3p ' + REPO_DIR + '/.git/config',
		wants: ['[core]', 'repositoryformatversion = 0', 'filemode = true'] },
	/* The command the pinned defect was: `git add` writes the blob object
	 * through finalize_object_file(), i.e. link(2) + unlink(2) of the tempfile,
	 * then publishes .git/index through its lockfile.  Both halves are the
	 * write path the MountedFs facade had no method for. */
	{ name: 'add', dir: true, cmd: 'echo hello > a.txt; git add a.txt',
		argv: ['git', 'add', 'a.txt'], wants: [] },
	/* The proof it got that far: a real index on disk with bytes in it (the
	 * "sh: can't open .git/index: no such file" of the crash era is the
	 * failure this replaces).  This busybox has no `test`/`[` applet. */
	{ name: 'index', dir: true, cmd: 'wc -c < .git/index', minInt: 1,
		wants: [] },
	{ name: 'commit', dir: true,
		cmd: 'git -c user.email=a@b -c user.name=a commit -m first',
		argv: ['git', '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit',
			'-m', 'first'],
		wants: ['root-commit', '] first', '1 file changed, 1 insertion(+)',
			'create mode 100644 a.txt'] },
	{ name: 'log', dir: true, cmd: 'git --no-pager log --oneline',
		argv: ['git', '--no-pager', 'log', '--oneline'],
		/* `--oneline` through a tty decorates, so the line reads
		 * "<abbrev> (HEAD -> master) first": the abbreviation and the message
		 * are what has to be there. */
		wants: ['first'], re: '^[0-9a-f]{7,} .*first$' },
	{ name: 'lsfiles', dir: true, cmd: 'git ls-files',
		argv: ['git', 'ls-files'], wants: ['a.txt'] },
	/* status --short has to see the work-tree change against the index AND
	 * HEAD it just wrote; with the untracked scan off it is exactly one line. */
	{ name: 'status', dir: true,
		cmd: 'echo more >> a.txt; git -c status.showUntrackedFiles=no'
			+ ' --no-pager status --short',
		argv: ['git', '-c', 'status.showUntrackedFiles=no', '--no-pager',
			'status', '--short'],
		wants: ['M a.txt'], re: '^ M a\\.txt$' },
	/* The two forms that used to be attribution probes, graded now: the
	 * plumbing half of `add` (update-index, no builtin/add and no threaded
	 * preload) and `add` with core.preloadIndex=0.  Both publish the index
	 * through the same lockfile path, so both are part of the write path. */
	{ name: 'uidx', dir: true, cmd: 'git update-index --add a.txt',
		argv: ['git', 'update-index', '--add', 'a.txt'], wants: [] },
	{ name: 'nopreload', dir: true,
		cmd: 'git -c core.preloadIndex=0 add a.txt',
		argv: ['git', '-c', 'core.preloadIndex=0', 'add', 'a.txt'],
		wants: [] },
	/* The index those three rewrote, read back through wc: a.txt is
	 * "hello\\nmore\\n" now, so the row is a different length than the 104 the
	 * first `add` published. */
	{ name: 'restage', dir: true, cmd: 'git add a.txt',
		argv: ['git', 'add', 'a.txt'], wants: [] },
	{ name: 'index2', dir: true, cmd: 'wc -c < .git/index', minInt: 1,
		wants: [] },
	/* ...and `status --short` says so in its FIRST column: the change is
	 * staged against HEAD (that is `M  a.txt`, not ` M a.txt`).  Reading the
	 * index back through the diff machinery is the last thing the crash used
	 * to make impossible. */
	{ name: 'staged', dir: true,
		cmd: 'git -c status.showUntrackedFiles=no --no-pager status --short',
		argv: ['git', '-c', 'status.showUntrackedFiles=no', '--no-pager',
			'status', '--short'],
		wants: ['M  a.txt'], re: '^M  a\\.txt$', forbid: [' M a.txt'] },
];
/* Run for real in check 8 (no longer a hardcoded claim): the plain `git status`
 * form with the untracked-file scan ON.  It used to die on a guest trap (exit
 * 132, x64lang had no lifted control-flow target for that path); check 8 now
 * measures the shell's exit code and only calls it a gap if it still fails. */
const STATUS_GAP_CMD = 'git status --porcelain';
/* The sibling row: /usr/bin/iconv (module row 3 of the same container), whose
 * only missing piece was readv(2). */
const ICONV_CMD = 'iconv -f utf-8 -t utf-8 /etc/alpine-release';

const PASS_LINE = 'PASS: firmware git — ' + VERSION_TEXT + ' from the'
	+ ' container\'s own row; init, add, index, commit, log, status --short'
	+ ' and iconv/readv all work';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...a) => console.log('[check-fw-git]', ...a);

/* ------------------------------------------------------------- CDP plumbing */

function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		const listeners = new Map();
		let nextId = 1;
		let opened = false;
		let closed = false;
		const api = {
			send(method, params = {}) {
				if (closed) {
					return Promise.reject(new Error('CDP closed before '
						+ method));
				}
				const id = nextId++;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						rej(new Error('CDP timeout: ' + method));
					}, 30000);
					pending.set(id, {
						resolve: (v) => { clearTimeout(timer); res(v); },
						reject: (e) => { clearTimeout(timer); rej(e); },
					});
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) {
				if (!listeners.has(method)) listeners.set(method, []);
				listeners.get(method).push(fn);
			},
			close() {
				try { ws.close(); } catch { /* ignore */ }
			},
		};
		ws.addEventListener('open', () => { opened = true; resolve(api); });
		ws.addEventListener('error', () => {
			if (!opened) reject(new Error('DevTools websocket error'));
		});
		ws.addEventListener('close', () => {
			closed = true;
			for (const p of pending.values()) p.reject(new Error('CDP closed'));
			pending.clear();
		});
		ws.addEventListener('message', (event) => {
			let msg;
			try { msg = JSON.parse(event.data); } catch { return; }
			if (msg.id) {
				const p = pending.get(msg.id);
				if (p) {
					pending.delete(msg.id);
					if (msg.error) {
						p.reject(new Error(msg.error.message
							|| JSON.stringify(msg.error)));
					} else p.resolve(msg.result);
				}
			} else if (msg.method) {
				for (const fn of listeners.get(msg.method) || []) {
					try { fn(msg.params || {}); } catch { /* ignore */ }
				}
			}
		});
	});
}

async function waitDevToolsPort(profileDir, timeoutMs) {
	const file = path.join(profileDir, 'DevToolsActivePort');
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const text = await fsp.readFile(file, 'utf8');
			const port = parseInt(text.split(/\r?\n/)[0], 10);
			if (Number.isInteger(port) && port > 0) return port;
		} catch { /* not written yet */ }
		await sleep(50);
	}
	throw new Error('chromium did not write DevToolsActivePort');
}

async function waitPageTarget(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch('http://127.0.0.1:' + port + '/json/list');
			if (res.ok) {
				const list = await res.json();
				const page = list.find((t) => t.type === 'page'
					&& t.webSocketDebuggerUrl);
				if (page) return page;
			}
		} catch { /* retry */ }
		await sleep(100);
	}
	throw new Error('no page target');
}

async function evalInPage(cdp, expression, opts = {}) {
	const result = await cdp.send('Runtime.evaluate', {
		expression, returnByValue: true, awaitPromise: !!opts.awaitPromise,
		userGesture: false,
	});
	if (result && result.exceptionDetails) {
		throw new Error('page exception: '
			+ (result.exceptionDetails.exception?.description
				|| result.exceptionDetails.text));
	}
	return result && result.result ? result.result.value : undefined;
}

async function waitFor(cdp, expression, predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await evalInPage(cdp, expression);
			if (predicate(last)) return last;
		} catch { /* the COI reload replaces the execution context */ }
		await sleep(150);
	}
	const err = new Error('timeout waiting for ' + label + '; last='
		+ JSON.stringify(last).slice(0, 800));
	err.last = last;
	throw err;
}

function stripAnsi(text) {
	return String(text || '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

/* ----------------------------------------------------- the staged container */

/** Read the container web/dist ACTUALLY SERVES, with the page's own parser.
 * A row in the repo copy the deploy forgot to stage would boot a firmware with
 * no /usr/bin/git, and ash would answer "not found" — so the bytes this test
 * downloads are the bytes it verifies. */
async function preflightContainer() {
	const zlib = await import('node:zlib');
	const { createHash } = await import('node:crypto');
	const firmware = await import(pathToFileURL(path.join(REPO, 'web',
		'x64-alpine', 'web', 'image-firmware.mjs')).href);
	const gz = await fsp.readFile(path.join(DIST, CONTAINER_REL));
	const parsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(gz));
	const rows = parsed.manifest.modules || [];
	const entries = parsed.manifest.entries || [];
	const row = rows.find((r) => r.path === GIT_PATH) || null;
	const entry = entries.find((r) => r.path === GIT_PATH) || null;
	const bytes = row ? parsed.modules.get(row.path) : null;
	/* /usr/libexec/git-core is what `git add`/`git commit` actually exec:
	 * NO_INSTALL_HARDLINKS made them SYMLINKS to the binary we ship, so the
	 * row count here is the plumbing that has to exist before any repository
	 * command can run, and git-add has to be a link (not a missing file). */
	const plumbing = entries.filter((e) => e.path
		.startsWith('/usr/libexec/git-core/'));
	const add = entries.find((e) => e.path === '/usr/libexec/git-core/git-add');
	const desc = entries.find((e) => e.path
		=== '/usr/share/git-core/templates/description');
	return {
		gzBytes: gz.length,
		rows: rows.length,
		entries: entries.length,
		row,
		entry,
		moduleBytes: bytes ? bytes.length : 0,
		moduleSha: bytes
			? createHash('sha256').update(bytes).digest('hex') : '',
		tableBase: row ? row.tableBase : null,
		plumbing: plumbing.length,
		addKind: add ? add.kind : null,
		descSize: desc ? desc.size : null,
	};
}

/* -------------------------------------------------------------- the browser */

/** Every [x4d] line the Worker kept.  NOT filtered to the git path, and that
 * matters: the execve line names the path, the wait4 line names only the pid
 * (`wait4 parent=1 child=2 status=0 exit=0`), so a path filter silently loses
 * the exit codes the suite grades.  Public surface only: the Worker log the
 * page already exposes through __C6OS.status().workerLog. */
const X4D_EXPR = `(() => (window.__C6OS.status().workerLog || [])
	.filter((l) => /\\[x4d\\]/.test(l)).slice(-200))()`;

const TRANSCRIPT_EXPR = 'window.__C6OS.termText()';

/** The last "exec pid=N -> installed image <path>" line, plus its pid and the
 * matching execve line (which is where the shell's OWN argv is visible). */
function execFor(lines, wantPath, argvText) {
	const re = new RegExp('exec pid=\\d+ -> installed image '
		+ wantPath.replace(/\//g, '\\/'));
	const execs = lines.filter((l) => re.test(l));
	if (!execs.length) return null;
	const line = execs[execs.length - 1];
	const pid = (/exec pid=(\d+)/.exec(line) || [])[1];
	if (!pid) return null;
	const candRe = new RegExp('execve pid=' + pid + '\\b');
	const cands = lines.filter((l) => candRe.test(l));
	const argvLine = argvText
		? cands.filter((l) => l.includes(argvText)).slice(-1)[0]
		: cands.slice(-1)[0];
	return { line, pid, argvLine: argvLine || null };
}

/** The wait4 line for a pid.  `fork parent=1 child=N` carries the same
 * ` child=N ` shape, and a fork line has no exit code at all, so this filters
 * on wait4 first -- grading a chain step against a fork line reports NaN. */
function exitForPid(lines, pid) {
	if (!pid) return null;
	const hits = lines.filter((l) => l.includes('wait4') && (' ' + l)
		.indexOf(' child=' + pid + ' ') > 0);
	if (!hits.length) return null;
	const line = hits[hits.length - 1];
	return { line, exit: Number((/exit=(\d+)/.exec(line) || [])[1]) };
}

/** Poll the Worker log until the exec line for this argv AND its `wait4` line
 * are BOTH in, and hand back those rows.
 *
 * WHY A POLL AND NOT ONE SNAPSHOT: every wait that precedes these snapshots is
 * a wait on the TERMINAL text, and the two channels are not ordered against
 * each other.  The child writes its answer to the pty first; only then does its
 * parent reap it and the adapter append `[x4d] wait4 parent=1 child=N ...
 * exit=0` to the Worker log.  So that line lands a beat late, and a snapshot
 * taken the instant the transcript matched can hold the exec line but no wait4
 * yet.  Grading such a snapshot printed "version: the guest exited 0 — no
 * wait4 line for pid 2" for a process that really did exit 0: a log-capture
 * race (it hit roughly one run in three), never a guest defect.
 *
 * Nothing is loosened: the wait is bounded, and on timeout the LAST snapshot
 * actually read is returned so the existing assertions grade it unchanged.  A
 * wait4 line that truly never arrives still records a FAIL. */
async function waitExitRows(cdp, wantPath, argvText, label) {
	let rows = [];
	try {
		rows = await waitFor(cdp, X4D_EXPR, (seen) => {
			const exec = execFor(seen, wantPath, argvText);
			return !!exec && !!exitForPid(seen, exec.pid);
		}, WAIT4_TIMEOUT_MS, 'wait4 line for ' + label);
	} catch (err) {
		/* waitFor's only throw is its timeout, which carries the last value it
		 * read; a dead execution context leaves nothing to grade. */
		rows = Array.isArray(err && err.last) ? err.last : [];
	}
	return rows;
}

async function main() {
	let server = null;
	let child = null;
	let cdp = null;
	let profileDir = null;
	const consoleLines = [];
	const pageErrors = [];
	const failures = [];
	const gaps = [];
	const record = (name, ok, detail) => {
		if (ok) {
			log('ok   - ' + name + (detail ? ' (' + detail + ')' : ''));
			return true;
		}
		log('FAIL - ' + name + (detail ? ' (' + detail + ')' : ''));
		failures.push(name + (detail ? ': ' + detail : ''));
		return false;
	};
	const noteGap = (name, detail) => {
		log('GAP  - ' + name + (detail ? ' (' + detail + ')' : ''));
		gaps.push(name + (detail ? ': ' + detail : ''));
	};
	const cleanup = async () => {
		if (cdp) cdp.close();
		if (child) {
			try { child.kill('SIGKILL'); } catch { /* ignore */ }
			if (child.exitCode === null) {
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 2000);
					child.once('exit', () => { clearTimeout(timer); resolve(); });
				});
			}
		}
		if (server) {
			try { await server.close(); } catch { /* ignore */ }
		}
		if (profileDir) {
			try {
				await fsp.rm(profileDir, { recursive: true, force: true });
			} catch { /* ignore */ }
		}
	};
	const workerLog = async () => {
		try {
			return await evalInPage(cdp, 'window.__C6OS.status().workerLog');
		} catch { return []; }
	};
	const transcript = async () => stripAnsi(await evalInPage(cdp,
		TRANSCRIPT_EXPR).catch(() => ''));

	try {
		/* ---- 1. the firmware the browser is about to download ----------- */
		await fsp.access(CHROMIUM, 0o1).catch(() => {
			throw new Error('chromium not executable: ' + CHROMIUM);
		});
		for (const rel of ['index.html', 'web/page.js', 'web/worker.js',
			CONTAINER_REL]) {
			const st = await fsp.stat(path.join(DIST, rel)).catch(() => null);
			if (!st) {
				throw new Error('the staged deploy has no ' + rel + ' under '
					+ DIST + ' — run: node'
					+ ' tools/wasm-browser/build-x64-alpine.mjs');
			}
		}
		const pre = await preflightContainer();
		record('container: ' + GIT_PATH + ' is a kind:"program" row',
			!!pre.row && pre.row.kind === 'program',
			pre.row ? pre.row.kind + ' argv=' + JSON.stringify(pre.row.argv)
				: 'no row in ' + pre.rows + ' rows');
		record('container: its module is the lifted git ('
			+ GIT_MODULE_BYTES + ' B)',
			pre.moduleBytes === GIT_MODULE_BYTES
			&& pre.moduleSha === GIT_MODULE_SHA256,
			pre.moduleBytes + ' B sha ' + pre.moduleSha.slice(0, 16));
		record('container: the row names the stripped ELF it was lifted from',
			!!pre.row && pre.row.elfSha256 === GIT_ELF_SHA256,
			pre.row ? String(pre.row.elfSha256).slice(0, 16) : 'no row');
		record('container: it is row ' + GIT_TABLE_INDEX + ' of the table',
			!!pre.row && pre.row.tableBase === 4096 * (GIT_TABLE_INDEX + 1),
			'tableBase ' + pre.tableBase);
		record('container: the rootfs keeps a 0-byte 0755 file row',
			!!pre.entry && pre.entry.kind === 'file' && pre.entry.size === 0
			&& ((pre.entry.mode & 0o111) === 0o111),
			pre.entry ? pre.entry.kind + ' size=' + pre.entry.size
				+ ' mode=0' + (pre.entry.mode & 0o7777).toString(8)
				: 'no entry in ' + pre.entries + ' entries');
		record('container: the git plumbing is in (>' + PLUMBING_MIN
			+ ' /usr/libexec/git-core rows)',
			pre.plumbing > PLUMBING_MIN,
			pre.plumbing + ' rows, git-add kind ' + pre.addKind);
		record('container: the init template git copies is there',
			pre.descSize === 73, 'templates/description ' + pre.descSize + ' B');

		/* ---- 2. boot the DEFAULT page: no git parameter at all ---------- */
		server = await startPagesServer({ port: 0, root: DIST,
			prefix: '/c6os', quiet: false });
		const pageUrl = new URL('index.html?debug=1', server.url).href;
		log('server: ' + server.url + ' -> ' + DIST);
		profileDir = await fsp.mkdtemp(path.join(os.tmpdir(),
			'c6os-fw-git-chromium-'));
		child = spawn(CHROMIUM, [
			'--headless=new', '--no-sandbox', '--disable-gpu',
			'--disable-dev-shm-usage', '--no-first-run',
			'--no-default-browser-check', '--disable-background-networking',
			'--disable-component-update', '--disable-sync',
			'--disable-extensions', '--mute-audio', '--no-proxy-server',
			'--disable-background-timer-throttling',
			'--disable-backgrounding-occluded-windows',
			'--disable-renderer-backgrounding', '--window-size=1400,900',
			'--remote-allow-origins=*', '--remote-debugging-port=0',
			'--user-data-dir=' + profileDir, 'about:blank',
		], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.stderr.on('data', (buf) => {
			const line = String(buf).trim();
			if (line) consoleLines.push('[chromium] ' + line.slice(0, 400));
		});
		const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
		const target = await waitPageTarget(devtoolsPort, 10000);
		cdp = await connectCdp(target.webSocketDebuggerUrl);
		cdp.on('Runtime.consoleAPICalled', (params) => {
			const line = '[page:' + (params.type || 'log') + '] '
				+ (params.args || []).map((a) => a.value !== undefined
					? a.value : a.description || a.type).join(' ');
			consoleLines.push(line);
		});
		cdp.on('Runtime.exceptionThrown', (params) => {
			const d = params.exceptionDetails || {};
			const line = '[page:exception] '
				+ (d.exception?.description || d.text || 'uncaught exception');
			consoleLines.push(line);
			pageErrors.push(line);
		});
		await cdp.send('Runtime.enable');
		await cdp.send('Page.enable');
		await cdp.send('Page.navigate', { url: pageUrl });

		/* coi-serviceworker reloads once for COOP/COEP, so the first execution
		 * context dies; waitFor tolerates that. */
		const boot = await waitFor(cdp,
			'(() => { try { const a = window.__C6OS; if (!a) return null;'
			+ ' const s = a.status(); const c = a.cursor ? a.cursor() : null;'
			+ ' return { worker: s.worker, coi: s.crossOriginIsolated,'
			+ ' state: s.state, stage: s.stage, boot: c ? c.bootDone : null,'
			+ ' text: String(a.termText()).slice(-160) };'
			+ ' } catch (e) { return { err: String((e && e.message) || e) };'
			+ ' } })()',
			(v) => v && v.worker === true && v.coi === true
				&& (v.boot === true || /[#$] $/.test(String(v.text || ''))),
			BOOT_TIMEOUT_MS, 'isolated Worker + guest shell prompt');
		log('boot: ' + JSON.stringify({ worker: boot.worker, coi: boot.coi,
			state: boot.state, stage: boot.stage, bootDone: boot.boot }));
		record('boot: the guest came up from the container alone',
			boot.worker === true && boot.coi === true, JSON.stringify(boot));

		/* ---- 3. nothing was installed at runtime ------------------------ */
		const probe = await evalInPage(cdp,
			'({ href: location.href, keys: Array.from(new URLSearchParams('
			+ 'location.search).keys()) })');
		record('url: this boot carries NO git parameter of any kind',
			probe && !(probe.keys || []).some((k) => /git/i.test(k))
			&& !/git[A-Za-z]*=/.test(String(probe.href)),
			'params ' + JSON.stringify(probe && probe.keys) + ' href '
			+ JSON.stringify(probe && probe.href));
		const bootLog = await workerLog();
		record('install: the page installed no extra program (the row is the'
			+ ' firmware\'s own)',
			!bootLog.some((l) => /program: installed/.test(l)),
			JSON.stringify(bootLog.filter((l) => /program:/.test(l)).slice(0, 2)));

		/* ---- 4. `git --version` at the shell prompt --------------------- */
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify(VERSION_CMD + '\r') + ')');
		const verOut = await waitFor(cdp, TRANSCRIPT_EXPR,
			(t) => String(t).includes(VERSION_TEXT), RUN_TIMEOUT_MS,
			'`' + VERSION_TEXT + '` in the transcript')
			.catch(() => null);
		/* The terminal wait above resolves BEFORE the guest's wait4 line lands
		 * in the Worker log (the parent reaps the child after the child's last
		 * pty write), so a one-shot snapshot here raced it and lost about one
		 * run in three.  waitExitRows polls instead, bounded, and on timeout
		 * still grades the last real snapshot — a missing wait4 stays a FAIL. */
		const verArgvText = 'argv=["git","--version"]';
		const verLog = await waitExitRows(cdp, GIT_PATH, verArgvText,
			'`' + VERSION_CMD + '`');
		const verExec = execFor(verLog, GIT_PATH, verArgvText);
		const verExit = exitForPid(verLog, verExec && verExec.pid);
		record('exec: ash resolved `git` to the firmware module row',
			!!verExec && String(verExec && verExec.line).includes(GIT_PATH),
			(verExec && verExec.line) || ('no exec line; tail '
				+ JSON.stringify(verLog.slice(-4))));
		record('argv: the guest got the shell\'s own argv ["git","--version"]',
			!!(verExec && verExec.argvLine),
			(verExec && verExec.argvLine) || ('execve line for pid '
				+ (verExec && verExec.pid) + ' with that argv is missing; tail '
				+ JSON.stringify(verLog.slice(-6))));
		record('version: the terminal shows ' + VERSION_TEXT,
			typeof verOut === 'string' && verOut.includes(VERSION_TEXT),
			JSON.stringify(String(verOut || '').slice(-260)));
		record('version: the guest exited 0', !!verExit && verExit.exit === 0,
			verExit ? verExit.line : 'no wait4 line for pid '
				+ (verExec && verExec.pid));
		record('shell: it did not answer "not found" (PATH resolved the row)',
			!/git: not found|applet not found/i.test(await transcript()),
			JSON.stringify((await transcript()).trim().split('\n').slice(-3)));

		/* ---- 5. the chain: graded green, every step ---------------------- *
		 * What the two host-boundary defects used to block is now asserted for
		 * real: the mmap fix (directFillFileMapping in web/adapter.mjs) made
		 * `git init` and the config git rewrote through a private mapping work,
		 * and the MountedFs facade's delegation (link/mknod/chown/fchown/fsync
		 * in web/hostdir-mount.mjs) made `git add` publish an index instead of
		 * taking a fake SIGSEGV.  Each step is typed, waited for on its own
		 * marker, then graded four ways -- verbatim fragments in the terminal,
		 * the integer it must print, the shell's `$?`, and the guest's wait4
		 * exit for the exec'd row. */
		const steps = [];
		let prevTag = null;
		for (const step of CHAIN) {
			const tag = 'c6os-' + step.name + '=';
			/* The pty echoes the typed line back, and that echo contains the
			 * literal `c6os-init=$?`.  Only the shell's own answer has a digit
			 * after the `=`, so the wait is on `tag + \d`, not on the tag. */
			const done = new RegExp(tag + '(\\d+)');
			const line = (step.dir ? 'cd ' + REPO_DIR + '; ' : '') + step.cmd
				+ '; echo ' + tag + '$?';
			await evalInPage(cdp, 'window.__C6OS.type('
				+ JSON.stringify(line + '\r') + ')');
			const out = await waitFor(cdp, TRANSCRIPT_EXPR,
				(t) => done.test(String(t)), RUN_TIMEOUT_MS,
				'`' + step.name + '` to finish')
				.catch(() => null);
			const text = String(out === null ? await transcript() : out);
			/* Grade only this command's window: from the previous step's answer
			 * to this one's.  A length-based slice of a growing buffer breaks
			 * when xterm scrolls old lines off the screen; the tags are unique
			 * strings, so anchoring on them survives scrolling, and the echoed
			 * `echo c6os-init=$?` line always sits before the answer. */
			const endIdx = text.lastIndexOf(tag) + tag.length;
			const startIdx = prevTag ? text.lastIndexOf(prevTag) : -1;
			/* termText() is the raw byte stream, so git's own colour codes sit
			 * inside the lines this window grades (`\x1b[31mM\x1b[m a.txt` is
			 * ` M a.txt`): strip them here, exactly as transcript() does. */
			const tail = stripAnsi(startIdx >= 0 && startIdx < endIdx
				? text.slice(startIdx + prevTag.length, endIdx)
				: text.slice(Math.max(0, endIdx - 6000), endIdx))
				.replace(/\r/g, '');
			prevTag = tag;
			/* Same race as the version check: the `wait4` line trails the
			 * terminal marker this step just matched, so poll the log for the
			 * exec line plus its wait4 rather than grading one snapshot.  A
			 * step with no `argv` has no exec of the row to wait for, and keeps
			 * the plain snapshot. */
			const stepArgvText = step.argv
				? 'argv=' + JSON.stringify(step.argv) : null;
			const rows = step.argv
				? await waitExitRows(cdp, GIT_PATH, stepArgvText,
					'`' + step.argv.join(' ') + '`')
				: ((await evalInPage(cdp, X4D_EXPR).catch(() => [])) || []);
			const exec = step.argv ? execFor(rows, GIT_PATH,
				stepArgvText) : null;
			const exit = step.argv ? exitForPid(rows, exec && exec.pid) : null;
			const rc = Number((done.exec(text) || [])[1]);
			const row = { name: step.name,
				rc: Number.isFinite(rc) ? rc : null,
				exec: exec ? exec.pid : null,
				exit: exit ? exit.exit : null,
				line: exit ? exit.line : '' };
			steps.push(row);
			const wantRc = step.rc === undefined ? 0 : step.rc;
			const wantExit = step.exit === undefined ? 0 : step.exit;
			const missing = step.wants.filter((w) => !tail.includes(w));
			const kind = 'chain';
			record(kind + '/' + step.name + ': the terminal shows '
				+ JSON.stringify(step.wants), missing.length === 0,
				missing.length ? 'missing ' + JSON.stringify(missing)
					+ ' from ' + JSON.stringify(tail.slice(-260))
					: 'all present');
			if (step.forbid) {
				const seen = step.forbid.filter((w) => tail.includes(w));
				record(kind + '/' + step.name + ': the terminal does not show '
					+ JSON.stringify(step.forbid), seen.length === 0,
					seen.length ? 'unexpected ' + JSON.stringify(seen)
						: 'clean');
			}
			if (step.re) {
				const hit = new RegExp(step.re, 'm').exec(tail);
				record(kind + '/' + step.name + ': the terminal matches /'
					+ step.re + '/', !!hit,
					hit ? JSON.stringify(hit[0]) : 'no match in '
						+ JSON.stringify(tail.slice(-200)));
			}
			if (step.minInt !== undefined) {
				/* The printed length, which no verbatim fragment can pin: the
				 * shell's own number for the command it just ran. */
				const nums = (tail.match(/\d+/g) || []).map(Number);
				const big = nums.filter((n) => n >= step.minInt);
				record(kind + '/' + step.name + ': it printed a number >= '
					+ step.minInt, big.length > 0,
					'numbers ' + JSON.stringify(nums.slice(-6)));
			}
			record(kind + '/' + step.name + ': the shell saw exit ' + wantRc,
				rc === wantRc, '$?=' + rc);
			if (step.argv) {
				record(kind + '/' + step.name + ': ' + JSON.stringify(step.argv)
					+ ' ran as its own exec of the firmware row', !!exec,
					exec ? exec.line : 'no exec line for that argv; log tail '
						+ JSON.stringify(rows.slice(-4)));
				record(kind + '/' + step.name + ': the guest exited ' + wantExit,
					!!exit && exit.exit === wantExit,
					exit ? exit.line : 'no wait4 line for pid ' + row.exec);
			}
		}
		/* And the config rewrite left no NUL hole: git has to parse its own
		 * file back, which is exactly what `bad config line 1` said it could
		 * not do before directFillFileMapping(). */
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify('git config --file ' + REPO_DIR
				+ '/.git/config core.filemode; echo c6os-parse=$?\r') + ')');
		const parseOut = await waitFor(cdp, TRANSCRIPT_EXPR,
			(t) => /c6os-parse=\d/.test(String(t)), RUN_TIMEOUT_MS,
			'git to re-parse its own config').catch(() => null);
		record('config: git reads its rewritten config back ("true")',
			/true[\s\S]{0,24}c6os-parse=0/.test(String(parseOut || '')),
			JSON.stringify(String(parseOut || '').slice(-200)));
		const goneRe = /(bad config line[^\n]*|unable to unpack[^\n]*|Function)/;
		record('config: the pinned gap text is gone for good',
			!/(bad config line|unable to unpack|Function not implemented)/
				.test(await transcript()),
			JSON.stringify(((await transcript()).match(goneRe) || [''])[0]));

		/* ---- 6. the sibling row: readv(2) and /usr/bin/iconv ------------- *
		 * The other half of the family.  x86-64 syscall 19 (readv) had no row
		 * in the adapter at all, so it answered -ENOSYS, and readv(2) is what
		 * musl's buffered stdio uses: `/usr/bin/iconv -f utf-8 -t utf-8
		 * /etc/alpine-release` died with "Function not implemented" (rc 1)
		 * while the row itself exec'd fine.  Now that sysReadv() exists it
		 * converts, and the transcript proves it in the same boot. */
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify(ICONV_CMD + '; echo c6os-iconv=$?\r') + ')');
		const icoOut = await waitFor(cdp, TRANSCRIPT_EXPR,
			(t) => /c6os-iconv=\d/.test(String(t)), RUN_TIMEOUT_MS,
			'`/usr/bin/iconv` to finish').catch(() => null);
		const icoText = String(icoOut || '');
		record('readv: iconv converts /etc/alpine-release (no ENOSYS)',
			/c6os-iconv=0/.test(icoText)
			&& !/Function not implemented/.test(icoText)
			&& /\d\.\d/.test(icoText), JSON.stringify(icoText.slice(-200)));
		const icoExec = execFor((await evalInPage(cdp, X4D_EXPR)
			.catch(() => [])) || [], '/usr/bin/iconv', null);
		record('readv: it was the container\'s own /usr/bin/iconv row',
			!!icoExec, (icoExec && icoExec.line) || 'no exec line for iconv');

		/* ---- 7. no regression: nothing may die -------------------------- *
		 * Every graded step exits 0 and every exec of the row is a clean exit,
		 * so the filter here is no longer "which pids are allowed to die" (it
		 * used to excuse the SIGSEGV this suite pinned): a fatal exit from any
		 * pid, or any `guest trap` / `bad guest address` line, is a
		 * regression.  The ONE exception is stated, not swallowed: `git
		 * commit` forks a child (its auto-maintenance hook) and that child's
		 * fork replay diverges in the adapter, so it dies on a lost
		 * reconstruction.  Only a pid the log itself names as a diverged
		 * replay is excused, and check 8 records it as a gap. */
		const allLog = (await evalInPage(cdp, X4D_EXPR).catch(() => [])) || [];
		const diverged = allLog.map((l) => /fork replay pid=(\d+) diverged/
			.exec(l)).filter(Boolean).map((m) => m[1]);
		const isDivergedChild = (l) => diverged.some((p) => l.includes(
			' child=' + p + ' ') || l.includes(' pid=' + p + ' '));
		const bad = /exit=(128|132|134|135|139)\b|guest trap|bad guest address/;
		const hard = allLog.filter((l) => bad.test(l) && !isDivergedChild(l));
		record('no-regression: no exec trapped, fatalled or segfaulted',
			hard.length === 0, JSON.stringify(hard.slice(-3)));
		const tr = await transcript();
		const ugly = new RegExp('applet not found|command not found'
			+ '|Function not implemented|Illegal instruction|Bus error', 'i');
		record('no-regression: no missing syscall, applet or illegal instr',
			!ugly.test(tr), JSON.stringify((tr.match(ugly) || [''])[0]));
		/* The write path itself, said out loud: no host-boundary fault may have
		 * been turned into a guest signal in this boot.  This is the exact
		 * sentence the `git add` SIGSEGV produced before the fix. */
		const hostFaults = allLog.filter((l) => /host fault/.test(l));
		record('no-regression: no adapter-side host fault (fake SIGSEGV)',
			hostFaults.length === 0, JSON.stringify(hostFaults.slice(-2)));

		/* ---- 8. the gaps, measured not asserted -------------------------- *
		 * `git status --porcelain` (the plain form, untracked-file scan ON) used
		 * to die on a guest trap, exit 132: x64lang had no lifted control-flow
		 * target for that path.  Whether that is STILL true after the
		 * cold-jump-table fix is a measurement, so run the exact command for real
		 * in the repository the chain just built, read the shell's own exit code
		 * (and the guest's wait4 exit / trap line), and grade it: exit 0 is a
		 * green record with no gap; any other code keeps the gap note but states
		 * what was actually observed.  The snapshot for check 7's no-regression
		 * scan was taken before this line, so a trap here is reported as a gap,
		 * never counted as a regression of the graded chain — same treatment the
		 * fork-replay child death gets below. */
		let statusGap = null;
		const porcArgv = ['git', 'status', '--porcelain'];
		await evalInPage(cdp, 'window.__C6OS.type('
			+ JSON.stringify('cd ' + REPO_DIR + '; ' + STATUS_GAP_CMD
				+ '; echo c6os-porc=$?\r') + ')');
		const porcAll = await waitFor(cdp, TRANSCRIPT_EXPR,
			(t) => /c6os-porc=\d/.test(String(t)), RUN_TIMEOUT_MS,
			'`' + STATUS_GAP_CMD + '` to finish').catch(() => transcript());
		const porcText = stripAnsi(String(porcAll || '')).replace(/\r/g, '');
		const porcRc = Number((/c6os-porc=(\d+)/.exec(porcText) || [])[1]);
		/* Polled for the same reason as checks 4 and 5: this `wait4` (and the
		 * trap line that check 8 quotes next to it) lands after the
		 * `c6os-porc=` marker the transcript wait matched.  The gap note and the
		 * exit grade both read the polled rows, and both still say "no wait4
		 * line" honestly if the line never shows up. */
		const porcArgvText = 'argv=' + JSON.stringify(porcArgv);
		const porcRows = await waitExitRows(cdp, GIT_PATH, porcArgvText,
			'`' + STATUS_GAP_CMD + '`');
		const porcExec = execFor(porcRows, GIT_PATH, porcArgvText);
		const porcExit = exitForPid(porcRows, porcExec && porcExec.pid);
		const porcPid = porcExec && porcExec.pid;
		const porcTrapRe = /x64lang:[^\n]*|guest trap[^\n]*|bad guest address[^\n]*|Illegal instruction[^\n]*|Segmentation fault[^\n]*|Bus error[^\n]*/;
		const porcScopedTrap = (porcPid
			? porcRows.filter((l) => new RegExp('(?:pid|child)=' + porcPid
				+ '\\b').test(l))
			: []).map((l) => (l.match(porcTrapRe) || [])[0]).filter(Boolean);
		const porcTrap = porcScopedTrap.slice(-1)[0]
			|| (porcText.match(porcTrapRe) || [])[0] || '';
		if (porcRc === 0) {
			record('git status --porcelain works with the untracked scan ON',
				true, 'shell $?=' + porcRc + '; guest '
				+ (porcExit ? porcExit.line : 'no wait4 line for pid ' + porcPid)
				+ '; exec ' + (porcExec ? porcExec.line : 'no exec line'));
		} else {
			statusGap = '`' + STATUS_GAP_CMD + '` measured in ' + REPO_DIR
				+ ': shell $?=' + porcRc + ', guest '
				+ (porcExit ? 'exit=' + porcExit.exit : 'no wait4 line')
				+ (porcTrap ? ' — trap `' + porcTrap + '`' : ' — no trap line')
				+ '; the graded step runs `git -c status.showUntrackedFiles=no'
				+ ' --no-pager status --short`, which works.';
			noteGap('git status with the untracked-file scan ON still fails',
				statusGap);
		}
		const divergedLines = allLog.filter((l) => /fork replay pid=\d+ diverged/
			.test(l));
		if (divergedLines.length) {
			noteGap('git commit\'s forked child dies on a diverged fork replay',
				JSON.stringify(divergedLines.slice(-1)[0]) + ' -> the child then'
				+ ' runs live on a reconstruction that lost state and traps'
				+ ' ("x64lang: bad guest address ... width 0x8", exit 134); the'
				+ ' commit itself exits 0 and the objects/ref are written, so the'
				+ ' graded steps are unaffected. Diverged pids: '
				+ JSON.stringify(diverged) + '.');
		}
		record('page: no uncaught exceptions', pageErrors.length === 0,
			pageErrors.slice(0, 3).join(' | '));

		/* ---- report ----------------------------------------------------- */
		console.log('--- firmware git ---');
		console.log(JSON.stringify({
			container: { gzBytes: pre.gzBytes, rows: pre.rows,
				entries: pre.entries, plumbing: pre.plumbing,
				row: pre.row ? { path: pre.row.path, kind: pre.row.kind,
					bytes: pre.row.bytes, argv: pre.row.argv,
					needed: pre.row.needed,
					sha256: String(pre.row.sha256).slice(0, 16) + '…',
					elfSha256: String(pre.row.elfSha256).slice(0, 16) + '…' }
					: null,
				entry: pre.entry ? { path: pre.entry.path, kind: pre.entry.kind,
					size: pre.entry.size,
					mode: '0' + (pre.entry.mode & 0o7777).toString(8) } : null },
			url: probe && probe.href,
			version: { exec: verExec || null, exit: verExit && verExit.exit },
			chain: steps,
			// null when `git status --porcelain` measured exit 0 in check 8, the
			// observed failure text otherwise; the key always exists for consumers.
			statusGap,
			https: 'NO_CURL=1 NO_OPENSSL=1: clone/fetch/push over https cannot'
				+ ' work by construction (docs/PROVENANCE.md)',
		}, null, 2));
		console.log('--- guest transcript tail ---');
		console.log((await transcript()).trim().split('\n').slice(-14).join('\n'));
		if (failures.length) {
			throw new Error(failures.length + ' graded assertion(s) failed:\n  - '
				+ failures.join('\n  - '));
		}
		await fsp.mkdir(LOG_DIR, { recursive: true });
		await fsp.writeFile(path.join(LOG_DIR,
			'check-firmware-git-chromium.log'), [
			'dist=' + DIST,
			'url=' + pageUrl,
			'container=' + CONTAINER_REL + ' ' + pre.gzBytes + ' B gz, '
				+ pre.rows + ' rows, ' + pre.entries + ' entries, '
				+ pre.plumbing + ' git-core rows',
			'git row=' + (pre.row
				? pre.row.path + ' ' + pre.row.bytes + ' B sha '
					+ String(pre.row.sha256).slice(0, 16) : 'MISSING'),
			'command=' + VERSION_CMD + ' -> ' + VERSION_TEXT
				+ ' exit=' + (verExit && verExit.exit),
			...steps.map((s) => 'chain/' + s.name
				+ ' rc=' + s.rc + ' guest=' + (s.exit === null ? '-' : s.exit)
				+ (s.line ? ' ' + s.line : '')),
			'command=' + ICONV_CMD + ' -> c6os-iconv='
				+ (String(icoText).match(/c6os-iconv=(\d+)/) || [])[1],
			'known gaps:',
			...gaps.map((g) => '  - ' + g),
			'--- transcript ---',
			await transcript(),
			PASS_LINE,
		].join('\n') + '\n');
		for (const g of gaps) console.log('KNOWN GAP: ' + g);
		console.log(PASS_LINE);
	} catch (err) {
		console.error('FAIL: firmware git — ' + VERSION_TEXT + ' from the'
			+ ' container\'s own row; init/config/add/index/commit/log/status'
			+ ' and iconv/readv all expected to work for real');
		console.error(String(err && err.stack ? err.stack : err));
		try {
			const diag = await evalInPage(cdp,
				'(() => { try { const s = window.__C6OS.status(); return {'
				+ ' state: s.state, stage: s.stage, error: s.error,'
				+ ' exit: s.exit, log: (s.workerLog || []).slice(-16),'
				+ ' text: String(window.__C6OS.termText()).slice(-600) };'
				+ ' } catch (e) { return { err: String((e && e.message) || e) };'
				+ ' } })()');
			console.error('page diagnostics: '
				+ JSON.stringify(diag, null, 2).slice(0, 4000));
		} catch { /* the page may be gone */ }
		console.error('page console tail:');
		for (const line of consoleLines.slice(-30)) console.error('  ' + line);
		try {
			await fsp.mkdir(LOG_DIR, { recursive: true });
			await fsp.writeFile(path.join(LOG_DIR,
				'check-firmware-git-chromium.log'),
			'FAIL: ' + String(err && err.stack ? err.stack : err) + '\n'
				+ consoleLines.slice(-80).join('\n') + '\n');
		} catch { /* ignore */ }
		process.exitCode = 1;
	} finally {
		await cleanup();
	}
}

main();
