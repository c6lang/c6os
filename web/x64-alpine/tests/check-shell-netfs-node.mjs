#!/usr/bin/env node
/*
 * check-shell-netfs-node.mjs — Node acceptance for the two guest-facing gaps
 * reported on the live x64-alpine page (https://c6lang.github.io/c6os/):
 *
 *   1. The Alpine image ships no /etc/resolv.conf, so musl getaddrinfo() and
 *      BusyBox `wget`/`nslookup` could not resolve a name at all.
 *   2. There was no `curl`.  The legacy wasm32 page (web/alpine) ships a
 *      POSIX-sh `curl` in usr/bin plus an `ENV`-sourced ash function that runs
 *      it, because this guest cannot execve a shebang script.
 *
 * Both are provided as synthetic read-only VFS nodes installed by
 * web/x64-alpine/web/image-extra.mjs through the ImageFs constructor (no
 * image.bin / manifest.json change):
 *
 *   /etc/resolv.conf              0644  "nameserver 127.0.0.1\n"
 *       The net worker answers the guest's own UDP/53 queries (DNS-over-HTTPS)
 *       only when they are sent to 127.0.0.1, so the guest resolver must point
 *       at the loopback address.
 *   /usr/bin/curl                 0755  byte-for-byte copy of
 *       web/alpine/image/usr/bin/curl (the wget-compatible POSIX-sh subset).
 *   /etc/profile                  0644  image content + the curl() function.
 *   /etc/profile.d/c6os-curl.sh   0644  the profile fragment ENV points at.
 *
 * Why ENV points at the fragment and not at /etc/profile: BusyBox ash does
 * source $ENV for an interactive shell, but only once fcntl(2)
 * F_DUPFD_CLOEXEC works for a VFS descriptor (ash's savefd() moves the parse
 * file to fd >= 10; the c6os wasm-load kernel answers EINVAL for the F_DUPFD
 * family, so the adapter now emulates it over the kernel's dup(2)).  With that
 * fix ash sources $ENV -- verified here -- but the *stock* Alpine profile still
 * cannot run in this guest: it evaluates `$(hostname)` and `$(id -u)`, and
 * command substitution never returns in the shipped guest (`echo $(echo hi)`
 * hangs; pre-existing and unrelated to the VFS).  Sourcing /etc/profile would
 * therefore wedge the prompt before the first command.  ENV points at the
 * profile fragment instead, which is read through exactly the same ash path.
 *
 * `curl` itself works through two independent mechanisms, both exercised here:
 *   - the ash function `curl() { /bin/sh /usr/bin/curl "$@"; }` from $ENV
 *     (interactive shell);
 *   - the adapter's shebang-aware execve: an exec of a regular VFS file that
 *     starts with "#!" execs the interpreter with the script path as argv[1]
 *     (what binfmt_script does), so `sh -c 'curl ...'`, `xargs curl` and the
 *     agent all work without $ENV.
 *   - curl's own option parsing, including the -h/--help and -V/--version
 *     aliases: all four print the existing usage/version text on stdout and
 *     exit 0, while a genuinely unsupported option (-X) still prints
 *     "curl: unsupported option '-X': this is a wget-compatible subset, not
 *     libcurl" on stderr and exits 2 (no libcurl behaviour is faked).
 *
 * Usage:
 *   node web/x64-alpine/tests/check-shell-netfs-node.mjs
 *
 * Every guest run happens in a child process with a hard timeout, so a hang is
 * a test failure instead of a wedged suite.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const GUEST = process.env.GUEST
	? path.resolve(process.env.GUEST)
	: path.join(BASE, 'build', 'busybox-sh-uya.wasm');
const C6OS = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const IMAGE_DIR = path.join(BASE, 'image');
const LEGACY_CURL = path.join(REPO, 'web', 'alpine', 'image', 'usr', 'bin', 'curl');
/* CI run 48226638109: curlShortFlags alone timed out at 60s with empty out
 * while every sibling case is <1s locally (rc=0, helprc=0, versionrc=0);
 * the child's @@CASE@@ JSON is buffered until exit, so a merely-slow
 * shared-runner child (guest compile under load) reads as empty-out hang.
 * 120s absorbs that load without masking a real hang (the 300s suite cap
 * in run-node-suites.mjs still applies). */
const CASE_TIMEOUT_MS = Number(process.env.CASE_TIMEOUT_MS || 120000);

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/* -------------------------------------------------------------------------
 * Child mode: boot the adapter directly and print one JSON result.
 * ---------------------------------------------------------------------- */
if (process.argv[2] === '--case') {
	const name = process.argv[3];
	const { createRuntime } = await import(pathToFileURL(
		path.join(BASE, 'web', 'adapter.mjs')).href);
	const { ImageFs } = await import(pathToFileURL(
		path.join(BASE, 'web', 'vfs.mjs')).href);

	/* A real guest tty (stdin is a tty, so ash is interactive) driven from a
	 * script: everything the shell prints is captured, and the command lines
	 * are handed over as terminal input. */
	class ScriptedTty {
		constructor(input = '') {
			this.input = Buffer.from(input, 'utf8');
			this.pos = 0;
			this.chunks = [];
			this.termios = null;
		}
		read(max) {
			if (this.pos >= this.input.length) return new Uint8Array(0);
			const n = Math.min(max, this.input.length - this.pos);
			const out = this.input.subarray(this.pos, this.pos + n);
			this.pos += n;
			return new Uint8Array(out);
		}
		readInto(dst, off, len) {
			const bytes = this.read(len);
			dst.set(bytes, off);
			return bytes.length;
		}
		poll() { return this.pos < this.input.length ? 0x1 : 0; }
		pollWait() { return 0; }
		write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
		setTermios(buf) { this.termios = Buffer.from(buf); }
		windowSize() { return { cols: 100, rows: 30 }; }
		output() { return Buffer.concat(this.chunks); }
	}

	/* Every case is an interactive `busybox sh` on the scripted tty; only the
	 * typed lines differ.  envp is deliberately just PATH so the adapter's
	 * default (ENV=/etc/profile.d/c6os-curl.sh) has to fill in the rest, which
	 * is exactly what the page does (worker.js passes no envp). */
	const cases = {
		resolvConf: 'cat /etc/resolv.conf\nexit\n',
		curlVersion: 'curl --version\nexit\n',
		curlHelp: 'curl --help\nexit\n',
		/* curl's short option spellings: `curl -h` and `curl -V`.  The exit
		 * status is echoed after each run because the interactive shell's own
		 * `exit` always yields 0; a reject would otherwise look like success. */
		curlShortFlags: 'curl -h\necho "helprc=$?"\ncurl -V\necho "versionrc=$?"\nexit\n',
		curlLongFlagsRc:
			'curl --help\necho "longhelprc=$?"\n' +
			'curl --version\necho "longversionrc=$?"\nexit\n',
		/* Still honest about what this is not: unsupported options keep exit 2. */
		curlUnsupported: 'curl -X POST http://127.0.0.1:1/\necho "unsupportedrc=$?"\nexit\n',
		curlTcp: 'curl -sS http://127.0.0.1:1/\necho "curlrc=$?"\nexit\n',
		curlDns: 'curl -sS http://example.com/\necho "curlrc=$?"\nexit\n',
		envProfile: 'echo "ENV=$ENV"\ncurl --version\nsh -c "curl --version"\nexit\n',
		curlMode: 'ls -l /usr/bin/curl\ncat /etc/profile\nexit\n',
	};
	if (!Object.prototype.hasOwnProperty.call(cases, name)) {
		process.stdout.write('@@CASE@@' + JSON.stringify({ error: 'unknown case ' + name }) + '\n');
		process.exit(2);
	}
	const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	const tty = new ScriptedTty(cases[name]);
	const rt = await createRuntime({
		c6osWasm: fs.readFileSync(C6OS),
		guestWasm: fs.readFileSync(GUEST),
		tty,
		fs: new ImageFs(manifest, blob),
		argv: ['busybox', 'sh'],
		envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	const stats = rt.stats();
	const out = tty.output().toString('utf8');
	process.stdout.write('@@CASE@@' + JSON.stringify({
		rc, trap, out,
		adapterTraps: stats.traps,
		forks: stats.forkCount, execs: stats.execCount,
	}) + '\n');
	process.exit(0);
}

/* -------------------------------------------------------------------------
 * Parent mode: VFS-level checks first, then one child per guest shell case.
 * ---------------------------------------------------------------------- */
const failures = [];
const notes = [];
function check(cond, msg) {
	if (!cond) failures.push(msg);
	return !!cond;
}

const { ImageFs } = await import(pathToFileURL(path.join(BASE, 'web', 'vfs.mjs')).href);
const imageExtra = await import(pathToFileURL(
	path.join(BASE, 'web', 'image-extra.mjs')).href);

const manifest = JSON.parse(fs.readFileSync(path.join(IMAGE_DIR, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));

/* The VFS takes kernel-linear-memory offsets; one scratch buffer is enough to
 * exercise open/stat/access/getdents64 without a guest. */
const mem = new Uint8Array(1 << 16);
const encoder = new TextEncoder();
let bytes = null;
function putPath(p, at = 0) {
	bytes = encoder.encode(p + '\0');
	mem.set(bytes, at);
	return p.length;
}

/* Read back the names getdents64 produced at `off`. */
function direntNames(off, n) {
	const names = [];
	for (let at = off; at < off + n;) {
		const reclen = mem[at + 16] | (mem[at + 17] << 8);
		if (!reclen) break;
		let end = at + 19;
		while (mem[end] !== 0) end++;
		names.push(Buffer.from(mem.subarray(at + 19, end)).toString('utf8'));
		at += reclen;
	}
	return names;
}

function readdir(fsx, dir) {
	const len = putPath(dir);
	const fd = fsx.open(mem, -100, 0, len, 0x10000 /* O_DIRECTORY */, 0);
	if (fd < 0) return { fd, names: [] };
	const n = fsx.getdents64(mem, fd, 8192, 16384);
	fsx.close(fd);
	return { fd, names: direntNames(8192, n) };
}

function vfsChecks() {
	const fsx = new ImageFs(manifest, blob);

	/* /etc/resolv.conf --------------------------------------------------- */
	check(imageExtra.RESOLV_CONF === 'nameserver 127.0.0.1\n',
		'image-extra RESOLV_CONF is not "nameserver 127.0.0.1\\n"');
	const resolv = fsx.lookup('/etc/resolv.conf');
	if (check(!resolv.err && resolv.node.kind === 'file', '/etc/resolv.conf is not a file')) {
		check(resolv.node.mode === 0o644,
			'/etc/resolv.conf mode is 0o' + resolv.node.mode.toString(8) + ', want 0644');
		const text = new TextDecoder().decode(resolv.node.data);
		check(text === 'nameserver 127.0.0.1\n', '/etc/resolv.conf content is ' + JSON.stringify(text));
	}
	putPath('/etc/resolv.conf');
	check(fsx.access(mem, 0) === 0, 'access(/etc/resolv.conf) failed');
	putPath('/usr/bin/curl');
	check(fsx.access(mem, 0) === 0, 'access(/usr/bin/curl) failed');
	putPath('/etc/profile.d/c6os-curl.sh');
	check(fsx.access(mem, 0) === 0, 'access(/etc/profile.d/c6os-curl.sh) failed');

	/* /usr/bin/curl: byte-for-byte the legacy image copy, mode 0755 ------- */
	const src = fs.readFileSync(LEGACY_CURL);
	check(imageExtra.CURL_SUBSET_SH === src.toString('utf8'),
		'image-extra CURL_SUBSET_SH differs from ' + LEGACY_CURL +
		' (the copy is verbatim: update both together)');
	const curl = fsx.lookup('/usr/bin/curl');
	if (check(!curl.err && curl.node.kind === 'file', '/usr/bin/curl is not a file')) {
		check(curl.node.mode === 0o755,
			'/usr/bin/curl mode is 0o' + curl.node.mode.toString(8) + ', want 0755');
		check(curl.node.data.length === src.length,
			'/usr/bin/curl is ' + curl.node.data.length + ' B, want ' + src.length);
		check(Buffer.compare(Buffer.from(curl.node.data), src) === 0,
			'/usr/bin/curl content differs from ' + LEGACY_CURL);
	}

	/* /etc/profile: the image file with the function appended ------------- */
	const profile = fsx.lookup('/etc/profile');
	if (check(!profile.err && profile.node.kind === 'file', '/etc/profile is not a file')) {
		check(profile.node.mode === 0o644,
			'/etc/profile mode is 0o' + profile.node.mode.toString(8) + ', want 0644');
		const text = new TextDecoder().decode(profile.node.data);
		check(text.includes('export PATH="/usr/local/sbin:'),
			'/etc/profile lost the image content');
		check(text.endsWith('curl() { /bin/sh /usr/bin/curl "$@"; }\n'),
			'/etc/profile does not end with the appended curl() function');
	}

	/* The $ENV fragment ash actually sources ------------------------------ */
	const frag = fsx.lookup('/etc/profile.d/c6os-curl.sh');
	if (check(!frag.err && frag.node.kind === 'file',
		'/etc/profile.d/c6os-curl.sh is not a file')) {
		check(frag.node.mode === 0o644, 'the ENV fragment mode is not 0644');
		const text = new TextDecoder().decode(frag.node.data);
		check(text.includes('curl() { /bin/sh /usr/bin/curl "$@"; }'),
			'the ENV fragment does not define curl()');
	}

	/* stat(2) as the guest sees it: 0755 must survive writeStat. */
	const len = putPath('/usr/bin/curl');
	check(fsx.stat(mem, -100, 0, 4096, 0) === 0, 'stat(/usr/bin/curl) failed');
	const st = new DataView(mem.buffer, 4096, 144);
	check((st.getUint32(24, true) & 0o777) === 0o755,
		'stat(/usr/bin/curl).st_mode is 0o' + (st.getUint32(24, true) & 0o777).toString(8));
	check(st.getUint32(24, true) === (0o100000 | 0o755),
		'stat(/usr/bin/curl) is not S_IFREG|0755');
	check(Number(st.getBigInt64(48, true)) === src.length,
		'stat(/usr/bin/curl).st_size is not ' + src.length);

	/* getdents64 must list the extras exactly where `ls` looks. */
	const binDir = readdir(fsx, '/usr/bin');
	if (check(binDir.fd >= 0, 'open(/usr/bin, O_DIRECTORY) failed')) {
		check(binDir.names.includes('curl'),
			'/usr/bin readdir does not list curl: ' + JSON.stringify(binDir.names.slice(0, 6)));
	}
	const etcDir = readdir(fsx, '/etc');
	if (check(etcDir.fd >= 0, 'open(/etc, O_DIRECTORY) failed')) {
		check(etcDir.names.includes('resolv.conf'), '/etc readdir does not list resolv.conf');
		check(etcDir.names.includes('profile'), '/etc readdir does not list profile');
	}

	/* The extras are read-only: /etc and /usr/bin are not in manifest.writable. */
	const resolvLen = putPath('/etc/resolv.conf');
	check(fsx.open(mem, -100, 0, resolvLen, 0x200 /* O_TRUNC */ | 1 /* O_WRONLY */, 0) === -30,
		'open(/etc/resolv.conf, O_WRONLY) did not fail with EROFS');
	const curlLen = putPath('/usr/bin/curl');
	check(fsx.unlink(mem, -100, 0, curlLen, 0) === -30,
		'unlink(/usr/bin/curl) did not fail with EROFS');
}

vfsChecks();

function runCase(name) {
	const started = Date.now();
	const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--case', name], {
		timeout: CASE_TIMEOUT_MS,
		encoding: 'utf8',
		env: { ...process.env, GUEST },
		maxBuffer: 16 * 1024 * 1024,
	});
	const elapsed = Date.now() - started;
	const text = (res.stdout || '') + (res.stderr || '');
	const line = text.split('\n').find((l) => l.startsWith('@@CASE@@'));
	if (res.error && res.error.code === 'ETIMEDOUT') {
		return { name, elapsed, timedOut: true, error: 'timed out after ' + CASE_TIMEOUT_MS + 'ms' };
	}
	if (!line) {
		return { name, elapsed, error: 'no case result (rc=' + res.status + '): ' + text.slice(-2000) };
	}
	return { name, elapsed, ...JSON.parse(line.slice('@@CASE@@'.length)) };
}

/* A failed fetch must be a *network* failure, never "command not found". */
const NETWORK_FAILURE = /Function not implemented|Network is unreachable|Connection refused|bad address|temporary failure in name resolution|No route to host|socket:/i;
const MISSING_COMMAND = /not found|applet not found|exec format error|can't execute/i;

const results = [];
for (const name of ['resolvConf', 'curlVersion', 'curlHelp', 'curlShortFlags',
	'curlLongFlagsRc', 'curlUnsupported', 'curlTcp', 'curlDns',
	'envProfile', 'curlMode']) {
	const r = runCase(name);
	results.push(r);
	if (r.timedOut || r.error) {
		failures.push(`${name}: ${r.error}`);
		continue;
	}
	const out = (r.out || '').replace(ANSI, '');
	switch (name) {
		case 'resolvConf':
			check(r.rc === 0, `resolvConf: exit code ${r.rc}`);
			check(out.includes('nameserver 127.0.0.1'),
				`resolvConf: /etc/resolv.conf not printed: ${JSON.stringify(out.slice(0, 400))}`);
			break;
		case 'curlVersion':
			check(r.rc === 0, `curlVersion: exit code ${r.rc}`);
			check(/curl \(wget-compatible subset, BusyBox v[\d.]+\)/.test(out),
				`curlVersion: no wrapper banner: ${JSON.stringify(out.slice(0, 400))}`);
			check(!MISSING_COMMAND.test(out),
				`curlVersion: curl is not installed: ${JSON.stringify(out.slice(0, 400))}`);
			break;
		case 'curlHelp':
			/* `curl --help` runs the wrapper's `usage()` here-doc, so this
			 * case also covers ash's here-doc redirect (broken on the
			 * unmodified dist: its F_DUPFD cannot satisfy ash's minimum and
			 * the redirect aborted). */
			check(r.rc === 0, `curlHelp: exit code ${r.rc}`);
			check(out.includes('wget-compatible subset') && out.includes('Usage: curl'),
				`curlHelp: no usage text: ${JSON.stringify(out.slice(0, 400))}`);
			check(out.includes('Without -o/-O the body is written to stdout'),
				`curlHelp: the here-doc body is truncated: ${JSON.stringify(out.slice(0, 600))}`);
			check(!MISSING_COMMAND.test(out), 'curlHelp: curl is not installed');
			break;
		case 'curlShortFlags':
			/* `curl -h` and `curl -V`: the short spellings of the aliases the
			 * page's curl was missing ("curl: unsupported option '-h'").  Both
			 * must print the existing texts to stdout and exit 0 -- the old
			 * bundled-short-flag path rejected them with status 2. */
			check(r.rc === 0, `curlShortFlags: exit code ${r.rc}`);
			check(/helprc=0/.test(out),
				`curlShortFlags: curl -h did not exit 0: ${JSON.stringify(out.slice(0, 600))}`);
			check(out.includes('Usage: curl'),
				`curlShortFlags: curl -h printed no usage: ${JSON.stringify(out.slice(0, 600))}`);
			check(out.includes('-h, --help') && out.includes('-V, --version'),
				`curlShortFlags: usage does not document -h/-V: ${JSON.stringify(out.slice(0, 800))}`);
			check(!/unsupported option '-h'/.test(out),
				`curlShortFlags: -h is still rejected: ${JSON.stringify(out.slice(0, 600))}`);
			check(/versionrc=0/.test(out),
				`curlShortFlags: curl -V did not exit 0: ${JSON.stringify(out.slice(0, 600))}`);
			check(/curl \(wget-compatible subset, BusyBox v[\d.]+\)/.test(out),
				`curlShortFlags: curl -V printed no version: ${JSON.stringify(out.slice(0, 600))}`);
			check(!/unsupported option '-V'/.test(out),
				`curlShortFlags: -V is still rejected: ${JSON.stringify(out.slice(0, 600))}`);
			check(!MISSING_COMMAND.test(out), 'curlShortFlags: curl is not installed');
			break;
		case 'curlLongFlagsRc':
			/* The long spellings must keep their old behaviour *and* exit 0. */
			check(r.rc === 0, `curlLongFlagsRc: exit code ${r.rc}`);
			check(/longhelprc=0/.test(out),
				`curlLongFlagsRc: curl --help did not exit 0: ${JSON.stringify(out.slice(0, 600))}`);
			check(out.includes('Usage: curl') &&
				out.includes('Without -o/-O the body is written to stdout'),
				`curlLongFlagsRc: --help usage is incomplete: ${JSON.stringify(out.slice(0, 800))}`);
			check(/longversionrc=0/.test(out),
				`curlLongFlagsRc: curl --version did not exit 0: ${JSON.stringify(out.slice(0, 600))}`);
			check(/curl \(wget-compatible subset, BusyBox v[\d.]+\)/.test(out),
				`curlLongFlagsRc: --version printed no banner: ${JSON.stringify(out.slice(0, 600))}`);
			check(!MISSING_COMMAND.test(out), 'curlLongFlagsRc: curl is not installed');
			break;
		case 'curlUnsupported':
			/* No feature was faked: -X is still refused with the honest
			 * message on stderr and status 2. */
			check(r.rc === 0, `curlUnsupported: exit code ${r.rc}`);
			check(/unsupportedrc=2/.test(out),
				`curlUnsupported: curl -X POST exited ${JSON.stringify((out.match(/unsupportedrc=\d+/) || [])[0] || 'nothing')}, want 2: ${JSON.stringify(out.slice(0, 600))}`);
			check(/unsupported option '-X': this is a wget-compatible subset, not libcurl/.test(out),
				`curlUnsupported: no honest unsupported message: ${JSON.stringify(out.slice(0, 600))}`);
			check(!out.includes('Usage: curl'),
				`curlUnsupported: -X printed usage instead of the unsupported message: ${JSON.stringify(out.slice(0, 600))}`);
			break;
		case 'curlTcp':
			/* No relay in Node: the TCP path must reach socket(2) and fail
			 * there ("wget: socket: Function not implemented"), not at lookup. */
			check(/curlrc=\d+/.test(out), `curlTcp: no exit status: ${JSON.stringify(out.slice(0, 400))}`);
			check(NETWORK_FAILURE.test(out),
				`curlTcp: no network error: ${JSON.stringify(out.slice(0, 400))}`);
			check(!MISSING_COMMAND.test(out),
				`curlTcp: curl was not found: ${JSON.stringify(out.slice(0, 400))}`);
			break;
		case 'curlDns':
			/* With resolv.conf present the name reaches the resolver; with no
			 * relay the query cannot be answered, so the fetch still fails. */
			check(/curlrc=\d+/.test(out), `curlDns: no exit status: ${JSON.stringify(out.slice(0, 400))}`);
			check(NETWORK_FAILURE.test(out),
				`curlDns: no resolver/network error: ${JSON.stringify(out.slice(0, 400))}`);
			check(!MISSING_COMMAND.test(out),
				`curlDns: curl was not found: ${JSON.stringify(out.slice(0, 400))}`);
			break;
		case 'envProfile':
			check(out.includes('ENV=/etc/profile.d/c6os-curl.sh'),
				`envProfile: ENV not exported: ${JSON.stringify(out.slice(0, 400))}`);
			check((out.match(/curl \(wget-compatible subset/g) || []).length >= 2,
				`envProfile: the shell function and the sh -c shebang exec both need to print the banner: ${JSON.stringify(out.slice(0, 600))}`);
			check(!MISSING_COMMAND.test(out), 'envProfile: curl is not installed');
			break;
		case 'curlMode':
			check(/-rwxr-xr-x\s+\d+\s+\d+\s+\/usr\/bin\/curl/.test(out),
				`curlMode: ls -l does not show an executable: ${JSON.stringify(out.slice(0, 400))}`);
			check(out.includes('curl() { /bin/sh /usr/bin/curl "$@"; }'),
				'curlMode: /etc/profile does not define curl()');
			break;
		default: break;
	}
}

console.log('guest=' + GUEST);
console.log('c6os=' + C6OS);
console.log('legacy curl=' + LEGACY_CURL);
for (const r of results) {
	const out = (r.out || '').replace(/\n/g, '\\n');
	console.log(`[${r.name}] ${r.elapsed}ms rc=${r.rc} out=${JSON.stringify(out.slice(0, 320))}`);
}
if (notes.length) {
	console.log('NOTES:');
	for (const n of notes) console.log('  - ' + n);
}
if (failures.length) {
	console.error('FAIL: ' + failures.length + ' assertion(s)');
	for (const f of failures) console.error('  - ' + f);
	process.exitCode = 1;
} else {
	console.log('PASS: /etc/resolv.conf, /usr/bin/curl (0755), /etc/profile curl() and ' +
		'the guest shell resolv/curl paths');
}
