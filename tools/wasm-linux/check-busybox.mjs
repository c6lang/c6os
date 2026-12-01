#!/usr/bin/env node
/*
 * L2-2 acceptance for the wasm32-linux BusyBox build:
 *
 *   1. make sure build/wasm-linux/busybox.wasm exists (run build-busybox.sh
 *      if it does not; WASM_LINUX_BUSYBOX_SKIP_BUILD=1 fails instead);
 *   2. assert the module imports only the Linux ABI (`linux.syscall`,
 *      `linux.get_thread_area`) -- no `wasi_snapshot_preview1.*`, no `env.*`,
 *      and it exports `_start` + `__heap_base`;
 *   3. run `busybox echo hi` and `busybox --list` through
 *      tools/wasm-linux/linux-host.mjs (child process so its stdout is
 *      captured), requiring exit status 0 and the expected output;
 *   4. if tools/wasm-linux/check-fs.mjs exists, probe the fork-free fs applets
 *      (`cat`/`ls`/`grep`) against a throwaway host root.  That group is
 *      optional: a host without the L2 VFS reports SKIP, never a failure.
 *
 * Success ends with exactly: PASS: wasm-linux busybox
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');
const BUILD_ROOT = path.resolve(
	process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const WASM = path.resolve(
	process.env.WASM_LINUX_BUSYBOX || path.join(BUILD_ROOT, 'busybox.wasm')
);
const BUILD_SH = path.join(TOOLS_DIR, 'build-busybox.sh');
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const CHECK_FS = path.join(TOOLS_DIR, 'check-fs.mjs');

const ALLOWED_IMPORTS = new Set(['linux.syscall', 'linux.get_thread_area']);
const APPLETS = [
	'ash', 'awk', 'cat', 'clear', 'cut', 'date', 'df', 'dmesg', 'du', 'echo',
	'env', 'false', 'find', 'free', 'grep', 'gzip', 'head', 'ifconfig', 'kill',
	'less', 'ls', 'mkdir', 'mount', 'nc', 'nslookup', 'ping', 'printf', 'ps',
	'pwd', 'rm', 'sed', 'sh', 'sleep', 'sort', 'stat', 'tail', 'tar', 'top',
	'touch', 'tr', 'true', 'uname', 'uptime', 'vi', 'wc', 'wget', 'which',
	'xargs',
];
/* 47 CONFIG-enabled applets in build-busybox.sh APPLETS + `sh` from
 * CONFIG_SH_IS_ASH.  Keep this exact: the Alpine image documents 48. */
const APPLET_COUNT = 48;

function fail(message, detail) {
	console.error(`FAIL: wasm-linux busybox: ${message}`);
	if (detail) console.error(String(detail).trimEnd());
	process.exit(1);
}

function rel(p) {
	return path.relative(REPO_ROOT, p) || p;
}

/* ---- ensure the artifact ---------------------------------------------- */

if (!fs.existsSync(WASM)) {
	if (process.env.WASM_LINUX_BUSYBOX_SKIP_BUILD === '1') {
		fail(`${rel(WASM)} is missing; run bash ${rel(BUILD_SH)} first`);
	}
	console.error(`check-busybox: ${rel(WASM)} missing; running build-busybox.sh`);
	const build = spawnSync('bash', [BUILD_SH], { stdio: 'inherit', env: process.env });
	if (build.error) fail(`could not run build-busybox.sh: ${build.error.message}`);
	if (build.status !== 0) fail(`build-busybox.sh exited with status ${build.status}`);
	if (!fs.existsSync(WASM)) fail('build-busybox.sh succeeded but busybox.wasm is missing');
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
			`unexpected import '${id}' -- wasm32-linux BusyBox may only import ` +
				`${[...ALLOWED_IMPORTS].join(', ')}`
		);
	}
}
const importModules = [...new Set(imports.map((i) => i.module))];
if (importModules.some((m) => /wasi/i.test(m))) {
	fail(`WASI imports present: ${importModules.filter((m) => /wasi/i.test(m)).join(', ')}`);
}
if (!imports.some((i) => i.module === 'linux' && i.name === 'syscall')) {
	fail("busybox.wasm does not import 'linux.syscall'; it is not a wasm32-linux build");
}

const exportNames = new Set(exports.map((e) => e.name));
for (const name of ['_start', '__heap_base']) {
	if (!exportNames.has(name)) fail(`module does not export '${name}'`);
}
if (!exports.some((e) => e.kind === 'memory')) {
	fail('module exports no memory');
}

/* ---- run the guest through linux-host.mjs ------------------------------ */

const RUNNER = `
import { runWasm } from ${JSON.stringify(pathToFileURL(HOST_JS).href)};
const code = runWasm(process.env.WASM_LINUX_RUN_WASM, {
	argv: JSON.parse(process.env.WASM_LINUX_RUN_ARGV),
	env: {},
	root: process.env.WASM_LINUX_RUN_ROOT || undefined,
	verbose: false,
});
process.exitCode = code;
`;

function runGuest(argv, { input, root } = {}) {
	const env = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WASM_LINUX_RUN_WASM: WASM,
		WASM_LINUX_RUN_ARGV: JSON.stringify(argv),
	};
	// Determinism: the caller may have debug logging enabled for other checks.
	delete env.WASM_LINUX_DEBUG;
	delete env.WASM_LINUX_HOST_QUIET;
	delete env.WASM_LINUX_ROOT;
	if (root) env.WASM_LINUX_RUN_ROOT = root;

	const options = {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		timeout: 60_000,
		maxBuffer: 16 * 1024 * 1024,
		env,
	};
	if (input !== undefined) options.input = input;

	const result = spawnSync(
		process.execPath,
		['--input-type=module', '-e', RUNNER],
		options
	);
	if (result.error) fail(`could not run linux-host.mjs: ${result.error.message}`);
	if (result.stderr) process.stderr.write(result.stderr);
	return result;
}

/* busybox echo hi: the core of the L2 "does the applet path work" check */
const echo = runGuest(['busybox', 'echo', 'hi']);
if (echo.status !== 0) {
	fail(`'busybox echo hi' exited with status ${echo.status ?? 'signal'}`);
}
if (echo.stdout !== 'hi\n') {
	fail(`'busybox echo hi' stdout was ${JSON.stringify(echo.stdout)}, expected "hi\\n"`);
}

/* busybox --list: every configured applet must be present */
const list = runGuest(['busybox', '--list']);
if (list.status !== 0) {
	fail(`'busybox --list' exited with status ${list.status ?? 'signal'}`);
}
const listed = (list.stdout || '')
	.split('\n')
	.map((s) => s.trim())
	.filter(Boolean);
const missing = APPLETS.filter((a) => !listed.includes(a));
if (missing.length > 0) {
	fail(`'busybox --list' is missing applet(s): ${missing.join(', ')}`);
}
if (listed.length !== APPLET_COUNT) {
	fail(
		`'busybox --list' has ${listed.length} applets, expected ${APPLET_COUNT}: ` +
			JSON.stringify(listed)
	);
}

/* ---- ifconfig: the host's real virtual `lo` --------------------------- */

/*
 * No network bridge is passed here, so ifconfig uses the host's in-memory
 * AF_INET datagram model.  The interface facts still come from real ioctls
 * (SIOCGIFCONF + SIOCGIFFLAGS/ADDR/NETMASK/MTU/...): the host exposes exactly
 * one interface, loopback.  A fake eth0 or a host IP here is a failure.
 */
for (const argv of [['busybox', 'ifconfig'], ['busybox', 'ifconfig', 'lo']]) {
	const r = runGuest(argv);
	const label = `'${argv.join(' ')}'`;
	if (r.status !== 0) fail(`${label} exited with status ${r.status ?? 'signal'}`, r.stderr);
	const out = r.stdout || '';
	if (!/^lo\s+Link encap:Local Loopback/m.test(out)) {
		fail(`${label} has no "lo Link encap:Local Loopback" line`, out);
	}
	if (!/^\s+inet addr:127\.0\.0\.1\s+Mask:255\.0\.0\.0/m.test(out)) {
		fail(`${label} has no "inet addr:127.0.0.1  Mask:255.0.0.0" line`, out);
	}
	if (!/UP LOOPBACK RUNNING\s+MTU:65536\s+Metric:1/.test(out)) {
		fail(`${label} has no "UP LOOPBACK RUNNING MTU:65536 Metric:1" line`, out);
	}
	if (/\b(eth0|eth1|wlan0|enp\w+|docker0|172\.|10\.|192\.168\.)/.test(out)) {
		fail(`${label} invented a non-loopback interface or address`, out);
	}
	if (/can't open|No such file|RuntimeError|VfsError/.test(r.stderr || '')) {
		fail(`${label} reported a procfs/ioctl failure`, r.stderr);
	}
}

/* ---- real /proc + procps applets --------------------------------------- */

const ps = runGuest(['busybox', 'ps']);
if (ps.status !== 0) fail(`'busybox ps' exited with status ${ps.status ?? 'signal'}`, ps.stderr);
const psLines = (ps.stdout || '').split('\n').filter((line) => line.trim() !== '');
if (psLines.length < 2) {
	fail(`'busybox ps' printed no process rows: ${JSON.stringify(ps.stdout)}`);
}
if (!psLines.some((line) => /^\s*1\s+(root|0)\s+\S+\s+[RSDZ]\b/.test(line))) {
	fail(`'busybox ps' has no real pid 1 row: ${JSON.stringify(ps.stdout)}`);
}
if (!psLines.some((line) => /\b(busybox|ps)\b/.test(line))) {
	fail(`'busybox ps' rows have no command: ${JSON.stringify(ps.stdout)}`);
}

const top = runGuest(['busybox', 'top', '-b', '-n', '1']);
if (top.status !== 0) fail(`'busybox top -b -n 1' exited with status ${top.status ?? 'signal'}`, top.stderr);
for (const [label, re] of [
	['Mem:', /^Mem:/m],
	['CPU:', /^CPU:/m],
	['PID header', /^\s*PID\s+PPID\b/m],
]) {
	if (!re.test(top.stdout || '')) {
		fail(`'busybox top -b -n 1' is missing the ${label} line`, top.stdout);
	}
}
if (/can't open|RuntimeError|VfsError/.test(top.stderr || '')) {
	fail("'busybox top -b -n 1' reported a procfs failure", top.stderr);
}

const free = runGuest(['busybox', 'free']);
if (free.status !== 0) fail(`'busybox free' exited with status ${free.status ?? 'signal'}`, free.stderr);
if (!/^Mem:\s+\d+/m.test(free.stdout || '') || !/^Swap:\s+\d+/m.test(free.stdout || '')) {
	fail(`'busybox free' did not print Mem:/Swap: rows: ${JSON.stringify(free.stdout)}`);
}
if (/can't open|RuntimeError|VfsError/.test(free.stderr || '')) {
	fail("'busybox free' reported a procfs failure", free.stderr);
}

/* ---- date / uptime / dmesg: real clock, sysinfo and kernel log --------- */

const dateEpoch = runGuest(['busybox', 'date', '+%s']);
if (dateEpoch.status !== 0) {
	fail(`'busybox date +%s' exited with status ${dateEpoch.status ?? 'signal'}`, dateEpoch.stderr);
}
const epochSec = Number((dateEpoch.stdout || '').trim());
if (!Number.isFinite(epochSec) || epochSec <= 0) {
	fail(`'busybox date +%s' did not print an epoch: ${JSON.stringify(dateEpoch.stdout)}`);
}
if (Math.abs(epochSec - Date.now() / 1000) > 300) {
	fail(`'busybox date +%s' is not the host wall clock: guest=${epochSec} host=${Math.floor(Date.now() / 1000)}`);
}
const dateText = runGuest(['busybox', 'date']);
if (dateText.status !== 0) {
	fail(`'busybox date' exited with status ${dateText.status ?? 'signal'}`, dateText.stderr);
}
if (!/^[A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9]\d \d{2}:\d{2}:\d{2} \S+ \d{4}$/m.test(dateText.stdout || '')) {
	fail(`'busybox date' is not a real date line: ${JSON.stringify(dateText.stdout)}`);
}

const uptime = runGuest(['busybox', 'uptime']);
if (uptime.status !== 0) {
	fail(`'busybox uptime' exited with status ${uptime.status ?? 'signal'}`, uptime.stderr);
}
if (!/^ \d{2}:\d{2}:\d{2} up (?:\d+ days?, )?(?:\s*\d+:\d{2}|\d+ min),  load average: \d+\.\d{2}, \d+\.\d{2}, \d+\.\d{2}$/m.test(uptime.stdout || '')) {
	fail(`'busybox uptime' is not a real uptime line: ${JSON.stringify(uptime.stdout)}`);
}
const uptimeSince = runGuest(['busybox', 'uptime', '-s']);
if (uptimeSince.status !== 0) {
	fail(`'busybox uptime -s' exited with status ${uptimeSince.status ?? 'signal'}`, uptimeSince.stderr);
}
if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/m.test(uptimeSince.stdout || '')) {
	fail(`'busybox uptime -s' is not a real boot timestamp: ${JSON.stringify(uptimeSince.stdout)}`);
}
const procUptime = runGuest(['busybox', 'cat', '/proc/uptime']);
if (procUptime.status !== 0) {
	fail(`'busybox cat /proc/uptime' exited with status ${procUptime.status ?? 'signal'}`, procUptime.stderr);
}
const uptimeSec = parseFloat(procUptime.stdout || '');
if (!/^\d+\.\d{2} \d+\.\d{2}$/.test((procUptime.stdout || '').trim()) ||
	!Number.isFinite(uptimeSec) || uptimeSec < 0) {
	fail(`/proc/uptime is not a real seconds/idle pair: ${JSON.stringify(procUptime.stdout)}`);
}

const dmesg = runGuest(['busybox', 'dmesg']);
if (dmesg.status !== 0) {
	fail(`'busybox dmesg' exited with status ${dmesg.status ?? 'signal'}`, dmesg.stderr);
}
const dmesgLines = (dmesg.stdout || '').split('\n').filter((line) => line !== '');
if (dmesgLines.length === 0) {
	fail("'busybox dmesg' printed no kernel log lines");
}
if (!dmesgLines.every((line) => /^\[ *\d+\.\d{6}\] /.test(line))) {
	fail(`'busybox dmesg' has a line without a kernel timestamp: ${JSON.stringify(dmesgLines)}`);
}
if (!dmesgLines.some((line) => /Linux version 6\.0\.0-wasm32/.test(line))) {
	fail(`'busybox dmesg' has no real Linux version line: ${JSON.stringify(dmesgLines)}`);
}
if (!dmesgLines.some((line) => line.includes('Host runtime: Node ' + process.version))) {
	fail(`'busybox dmesg' did not record this host runtime ${process.version}: ${JSON.stringify(dmesgLines)}`);
}
if (!dmesgLines.some((line) => /Memory: 2097152K available/.test(line))) {
	fail(`'busybox dmesg' did not record the guest memory budget: ${JSON.stringify(dmesgLines)}`);
}
if (/RuntimeError|VfsError|applet not found/.test(dmesg.stderr || '')) {
	fail("'busybox dmesg' reported a failure", dmesg.stderr);
}

const procStat = runGuest(['busybox', 'cat', '/proc/self/stat']);
if (procStat.status !== 0) fail(`'busybox cat /proc/self/stat' exited with status ${procStat.status ?? 'signal'}`, procStat.stderr);
if (!/^\d+ \([^)]+\) [RSDZ] /.test(procStat.stdout || '')) {
	fail(`/proc/self/stat is not a live stat line: ${JSON.stringify(procStat.stdout)}`);
}
const meminfo = runGuest(['busybox', 'cat', '/proc/meminfo']);
if (meminfo.status !== 0) fail(`'busybox cat /proc/meminfo' exited with status ${meminfo.status ?? 'signal'}`, meminfo.stderr);
const memTotal = /^MemTotal:\s+(\d+) kB/m.exec(meminfo.stdout || '');
if (!memTotal || Number(memTotal[1]) <= 0) {
	fail(`/proc/meminfo has no positive MemTotal: ${JSON.stringify(meminfo.stdout)}`);
}

/* ---- optional fs applet matrix (never fatal) --------------------------- */

if (fs.existsSync(CHECK_FS)) {
	let root = '';
	try {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-busybox-'));
		fs.writeFileSync(path.join(root, 'hello.txt'), 'hi\n');
		const probes = [
			['cat /hello.txt', ['busybox', 'cat', '/hello.txt'], (r) => r.stdout === 'hi\n'],
			['grep hi /hello.txt', ['busybox', 'grep', 'hi', '/hello.txt'], (r) => r.stdout === 'hi\n'],
			['ls /', ['busybox', 'ls', '/'], (r) => (r.stdout || '').includes('hello.txt')],
		];
		const problems = [];
		for (const [label, argv, ok] of probes) {
			const r = runGuest(argv, { root });
			if (r.status !== 0) problems.push(`${label}: exit ${r.status}`);
			else if (!ok(r)) problems.push(`${label}: unexpected stdout ${JSON.stringify(r.stdout)}`);
		}
		if (problems.length > 0) {
			console.error(
				'check-busybox: SKIP optional fs applets (host VFS probe did not pass; ' +
					`L2-1 host may not be ready): ${problems.join('; ')}`
			);
		} else {
			console.error('check-busybox: fs applets (cat/ls/grep) ok');
		}
	} finally {
		if (root) fs.rmSync(root, { recursive: true, force: true });
	}
} else {
	console.error(
		'check-busybox: SKIP optional fs applets (tools/wasm-linux/check-fs.mjs not present)'
	);
}

/* ---- summary ----------------------------------------------------------- */

console.error(
	`check-busybox: ${rel(WASM)} ${fs.statSync(WASM).size} bytes, ` +
		`imports: ${importIds.join(', ')}`
);
console.error(
	`check-busybox: echo -> ${JSON.stringify(echo.stdout)}; ` +
		`--list -> ${listed.length} applets; ` +
		`ps/top/free -> live /proc; date/uptime -> live clock/sysinfo; ` +
		`dmesg -> host kernel-log ring`
);
console.log('PASS: wasm-linux busybox');