#!/usr/bin/env node
/*
 * Acceptance for the wasm32 BusyBox network and interactive applets the
 * Alpine image promises:
 *
 *   1. `sh -c 'cd /definitely-not-here; ...'` must report the error, keep the
 *      shell alive and continue with status 2 (the old ash raised an exception,
 *      longjmp() trapped because the Asyncify build has no SjLj landing pads).
 *      Run against sh-async.wasm (the artifact the image installs) when it
 *      exists, and against busybox.wasm too.
 *   2. `ifconfig` must describe the host's one real interface, loopback, from
 *      real ioctls: 127.0.0.1 / Mask:255.0.0.0 / MTU:65536 / Metric:1.  No
 *      eth0, no invented external address.  /proc/net/dev must agree.
 *   3. `ls --color=always` must emit ANSI colors (FEATURE_LS_COLOR compiled in)
 *      and `--color=never` must not.
 *   4. `ping` must run over the raw ICMP path.  With a bridge whose icmpEcho()
 *      really waits (60 ms) and returns the guest's echo request as a reply,
 *      ping must report that real RTT.  With no bridge, with a bridge that
 *      cannot probe, or with a reply whose id/seq does not match, ping must
 *      fail -- the host never invents a reply.
 *   5. ifconfig must work when a network bridge owns AF_INET sockets (the
 *      browser case): interface ioctls are answered on the ninet fd.
 *
 * The guest must NOT carry libbb line editing (CONFIG_FEATURE_EDITING /
 * CONFIG_FEATURE_TAB_COMPLETION): this host is not a real kernel PTY, so
 * lineedit_read_key() gets EAGAIN and ash reads the -1 as NODE_EOF, printing
 * its prompt and exiting.  Line editing and Tab completion are page-side
 * (tools/wasm-alpine-pages/browser/alpine-page.js) and are exercised by
 * check-browser-tty.mjs, not here.
 *
 * Success ends with exactly: PASS: wasm-linux busybox net tools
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
const HOST_JS = path.join(TOOLS_DIR, 'linux-host.mjs');
const WASM = path.resolve(
	process.env.WASM_LINUX_BUSYBOX || path.join(BUILD_ROOT, 'busybox.wasm')
);
const SH_ASYNC = path.join(BUILD_ROOT, 'sh-async.wasm');
const CONFIG = path.join(BUILD_ROOT, 'busybox-src/.config');
const PASS_LINE = 'PASS: wasm-linux busybox net tools';

function fail(message, detail) {
	console.error(`FAIL: wasm-linux busybox net tools: ${message}`);
	if (detail) console.error(String(detail).trimEnd());
	process.exit(1);
}

if (!fs.existsSync(WASM)) {
	fail(`${WASM} is missing; run bash tools/wasm-linux/build-busybox.sh first`);
}

/*
 * The guest runs in a child so its stdout is captured.  A bridge has to live
 * in the same process as runWasm(), hence the env-driven runner below.
 */
const RUNNER = `
import { runWasm } from ${JSON.stringify(pathToFileURL(HOST_JS).href)};

const mode = process.env.WNT_BRIDGE || '';
const wasm = process.env.WNT_WASM;
const root = process.env.WNT_ROOT || undefined;
const argv = JSON.parse(process.env.WNT_ARGV || '[]');
const guestEnv = JSON.parse(process.env.WNT_ENV || '{}');

function ipv4Value(text) {
	const parts = String(text).split('.').map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		throw new Error('not an IPv4 literal: ' + text);
	}
	return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv4Checksum(buf) {
	let sum = 0;
	for (let i = 0; i + 1 < buf.length; i += 2) sum += buf.readUInt16BE(i);
	while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
	return (~sum) & 0xffff;
}

/* Echo the guest's *real* request back, as an ICMP echo reply.  The
 * headerless variant exercises the host's IPv4-header wrapping path. */
function echoReply(request, host, { ttl, headerless }) {
	const reply = Buffer.from(request);
	reply[0] = 0; // ICMP_ECHOREPLY
	reply[1] = 0;
	reply.writeUInt16BE(0, 2);
	reply.writeUInt16BE(ipv4Checksum(reply), 2);
	if (headerless) return { rttMs: 0, ttl, src: host, packet: reply };
	const ip = Buffer.alloc(20 + reply.length);
	ip[0] = 0x45;
	ip.writeUInt16BE(ip.length, 2);
	ip[8] = ttl;
	ip[9] = 1; // IPPROTO_ICMP
	ip.writeUInt32BE(ipv4Value(host), 12);
	ip.writeUInt32BE(ipv4Value('127.0.0.1'), 16);
	ip.writeUInt16BE(ipv4Checksum(ip.subarray(0, 20)), 10);
	reply.copy(ip, 20);
	return { rttMs: 0, ttl, src: host, packet: reply, ipPacket: ip };
}

let net;
if (mode === 'socket') {
	// A bridge that owns AF_INET sockets but has no ICMP capability: ifconfig
	// must still answer its ioctls on the ninet fd, and ping must refuse.
	net = { socket: () => 0, close: () => 0 };
} else if (mode) {
	net = {
		icmpEcho(host, packet) {
			if (mode === 'down') {
				const err = new Error('bridge cannot probe');
				err.syserrno = -95; // EOPNOTSUPP
				throw err;
			}
			const t0 = Number(process.hrtime.bigint());
			// Block the caller for a real RTT.  Atomics.wait is a genuine
			// sleep: BusyBox measures the time between its send and read and
			// must observe this delay.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
			const rttMs = (Number(process.hrtime.bigint()) - t0) / 1e6;
			if (mode === 'mismatch') {
				const reply = echoReply(packet, host, { ttl: 64, headerless: true });
				reply.packet.writeUInt16BE((packet.readUInt16BE(6) + 1) & 0xffff, 6);
				reply.packet.writeUInt16BE(0, 2);
				reply.packet.writeUInt16BE(ipv4Checksum(reply.packet), 2);
				return { ...reply, rttMs };
			}
			if (mode === 'wrap') {
				return { ...echoReply(packet, host, { ttl: 63, headerless: true }), rttMs };
			}
			return { ...echoReply(packet, host, { ttl: 64, headerless: false }), rttMs };
		},
	};
}

const code = runWasm(wasm, { root, argv, env: guestEnv, net, verbose: false });
process.exitCode = code;
`;

function runGuest(argv, { wasm = WASM, root, env = {}, bridge = '' } = {}) {
	const childEnv = {
		...process.env,
		NODE_NO_WARNINGS: '1',
		WNT_WASM: wasm,
		WNT_ARGV: JSON.stringify(argv),
		WNT_ENV: JSON.stringify(env),
		WNT_BRIDGE: bridge,
	};
	delete childEnv.WASM_LINUX_DEBUG;
	delete childEnv.WASM_LINUX_HOST_QUIET;
	delete childEnv.WASM_LINUX_ROOT;
	if (root) childEnv.WNT_ROOT = root;
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', RUNNER], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
		env: childEnv,
	});
	if (result.error) fail(`could not run linux-host.mjs: ${result.error.message}`);
	return result;
}

function mustRun(argv, options, label) {
	const r = runGuest(argv, options);
	if (r.status !== 0) {
		fail(`${label} exited with status ${r.status ?? 'signal'}`, r.stderr || r.stdout);
	}
	return r;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-linux-net-tools-'));
try {
	fs.mkdirSync(path.join(root, 'sub'));

	/* ---- 1. cd failure keeps the shell alive ---------------------------- */

	const cdArgv = ['busybox', 'sh', '-c',
		'cd /definitely-not-here; echo status=$?; echo alive'];
	const cdRuns = [];
	for (const [label, wasm] of [
		['busybox.wasm', WASM],
		['sh-async.wasm', SH_ASYNC],
	]) {
		if (label === 'sh-async.wasm' && !fs.existsSync(SH_ASYNC)) {
			console.error('check-net-tools: SKIP sh-async.wasm (not built)');
			continue;
		}
		cdRuns.push([label, wasm, runGuest(cdArgv, { wasm, root })]);
	}
	for (const [label, wasm, r] of cdRuns) {
		if (r.status !== 0) {
			fail(`${label}: 'cd /definitely-not-here' killed the shell (status ${r.status ?? 'signal'})`,
				r.stderr);
		}
		if (r.stdout !== 'status=2\nalive\n') {
			fail(`${label}: cd failure stdout was ${JSON.stringify(r.stdout)}, expected ` +
				'"status=2\\nalive\\n"', r.stderr);
		}
		const err = r.stderr || '';
		if (!/can't cd to \/definitely-not-here/.test(err) ||
			!/No such file or directory/.test(err)) {
			fail(`${label}: cd failure did not print the real errno`, err);
		}
		if (/RuntimeError|unreachable|wasm-function|VfsError/.test(err + r.stdout)) {
			fail(`${label}: cd failure still trapped`, err + r.stdout);
		}
		// A successful cd must still change directory: the patch only replaced
		// the error branch, and chdir() is still a real syscall.
		const ok = mustRun(['busybox', 'sh', '-c', 'cd /sub; pwd'], { wasm, root },
			`${label}: 'cd /sub; pwd'`);
		if (ok.stdout !== '/sub\n') {
			fail(`${label}: successful cd printed ${JSON.stringify(ok.stdout)}, expected "/sub\\n"`);
		}
	}

	/* ---- 2. ifconfig from real ioctls + /proc/net/dev ------------------- */

	const ifconfig = mustRun(['busybox', 'ifconfig'], { root }, "'busybox ifconfig'");
	const ifOut = ifconfig.stdout || '';
	if (!/^lo\s+Link encap:Local Loopback/m.test(ifOut)) {
		fail('ifconfig has no "lo Link encap:Local Loopback" line', ifOut);
	}
	if (!/^\s+inet addr:127\.0\.0\.1\s+Mask:255\.0\.0\.0/m.test(ifOut)) {
		fail('ifconfig has no "inet addr:127.0.0.1  Mask:255.0.0.0" line', ifOut);
	}
	if (!/UP LOOPBACK RUNNING\s+MTU:65536\s+Metric:1/.test(ifOut)) {
		fail('ifconfig has no "UP LOOPBACK RUNNING MTU:65536 Metric:1" line', ifOut);
	}
	if (/\b(eth0|eth1|wlan0|enp\w+|docker0)\b|172\.|192\.168\./.test(ifOut)) {
		fail('ifconfig invented a non-loopback interface or address', ifOut);
	}

	const dev = mustRun(['busybox', 'cat', '/proc/net/dev'], { root },
		"'busybox cat /proc/net/dev'");
	const devLines = (dev.stdout || '').split('\n').filter((l) => l.includes(':'));
	if (devLines.length !== 1 || !/^\s*lo:/.test(devLines[0])) {
		fail('/proc/net/dev must describe exactly `lo`', dev.stdout);
	}
	const counters = devLines[0].split(':')[1].trim().split(/\s+/);
	if (counters.length !== 16 || counters.some((n) => n !== '0')) {
		fail('/proc/net/dev lo counters must be 16 real zeros', devLines[0]);
	}

	/* ---- 3. ls colors --------------------------------------------------- */

	const lsEnv = { LS_COLORS: 'di=01;34:fi=0:ex=01;32', TERM: 'xterm-256color' };
	const colored = mustRun(['busybox', 'ls', '--color=always', '/'], { root, env: lsEnv },
		"'busybox ls --color=always'");
	// BusyBox's FEATURE_LS_COLOR is a hardcoded SGR table (`printf(ESC"[%u;%um",
	// bold(mode), fgcolor(mode))` in coreutils/ls.c): it never parses
	// LS_COLORS, so a directory is always bold+blue and is spelled "1;34",
	// not GNU ls' echo of the env value ("01;34"). x86-64 BusyBox prints the
	// very same "1;34" bytes. Assert the real color, without requiring GNU's
	// zero-padded spelling.
	if (!/\x1b\[0?1;34m/.test(colored.stdout || '')) {
		fail('ls --color=always did not color a directory (FEATURE_LS_COLOR missing?)',
			JSON.stringify(colored.stdout));
	}
	const plain = mustRun(['busybox', 'ls', '--color=never', '/'], { root, env: lsEnv },
		"'busybox ls --color=never'");
	if (/\x1b\[/.test(plain.stdout || '')) {
		fail('ls --color=never emitted ANSI escapes', JSON.stringify(plain.stdout));
	}
	const autoNoTty = mustRun(['busybox', 'ls', '--color=auto', '/'], { root, env: lsEnv },
		"'busybox ls --color=auto' (no tty)");
	if (/\x1b\[/.test(autoNoTty.stdout || '')) {
		fail('ls --color=auto colored a pipe (isatty check broken?)', JSON.stringify(autoNoTty.stdout));
	}

	/* ---- 4. raw ICMP ping through a real bridge probe ------------------- */

	const pingArgv = ['busybox', 'ping', '-c', '1', '-W', '2', '127.0.0.1'];
	const pingRun = (bridge) => runGuest(pingArgv, { root, bridge });

	for (const mode of ['ip', 'wrap']) {
		const r = pingRun(mode);
		const out = r.stdout || '';
		const err = r.stderr || '';
		if (r.status !== 0) fail(`ping (${mode}) exited with status ${r.status ?? 'signal'}`, err);
		const line = out.match(/64 bytes from 127\.0\.0\.1: seq=0 ttl=(\d+) time=(\d+)\.(\d{3}) ms/);
		if (!line) fail(`ping (${mode}) printed no reply line`, out);
		if (mode === 'ip' && line[1] !== '64') fail(`ping (${mode}) ttl=${line[1]}, expected 64`, out);
		if (mode === 'wrap' && line[1] !== '63') fail(`ping (${mode}) ttl=${line[1]}, expected 63`, out);
		const rttMs = Number(line[2]) + Number(line[3]) / 1000;
		if (!(rttMs >= 40)) {
			fail(`ping (${mode}) reported ${rttMs} ms; the bridge waited 60 ms, so the ` +
				'host is not waiting for the real probe', out);
		}
		if (!/1 packets transmitted, 1 packets received, 0% packet loss/.test(out)) {
			fail(`ping (${mode}) summary is wrong`, out);
		}
	}

	const mismatch = pingRun('mismatch');
	if (mismatch.status === 0) fail('ping accepted a reply with the wrong seq', mismatch.stdout);
	if (/bytes from|packets received, 1 packets/.test(mismatch.stdout || '')) {
		fail('ping reported a reply despite an id/seq mismatch', mismatch.stdout);
	}
	if (!/Input\/output error|sendto/.test(mismatch.stderr || '')) {
		fail('seq-mismatch failure did not surface as EIO/sendto', mismatch.stderr);
	}

	const down = pingRun('down');
	if (down.status === 0) fail('ping succeeded although the bridge cannot probe', down.stdout);
	if (/bytes from/.test(down.stdout || '')) {
		fail('host fabricated a reply for a bridge without ICMP support', down.stdout);
	}

	const noBridge = pingRun('');
	if (noBridge.status === 0) fail('ping succeeded without a network bridge', noBridge.stdout);
	if (/bytes from/.test(noBridge.stdout || '')) {
		fail('host fabricated a reply without a bridge', noBridge.stdout);
	}
	if (!/can't create raw socket|Operation not supported|Protocol not supported/.test(
		noBridge.stderr || '')) {
		fail('raw ICMP without a bridge did not fail with EOPNOTSUPP/EPROTONOSUPPORT',
			noBridge.stderr);
	}

	/* ---- 5. ifconfig when a bridge owns AF_INET sockets ----------------- */

	const bridgedIf = mustRun(['busybox', 'ifconfig'], { root, bridge: 'socket' },
		"'busybox ifconfig' with a bridge");
	if (!/^lo\s+Link encap:Local Loopback/m.test(bridgedIf.stdout || '')) {
		fail('ifconfig on an ninet fd did not describe lo', bridgedIf.stdout);
	}
	if (!/inet addr:127\.0\.0\.1\s+Mask:255\.0\.0\.0/.test(bridgedIf.stdout || '')) {
		fail('ifconfig on an ninet fd has no loopback inet addr', bridgedIf.stdout);
	}
	const bridgedPing = runGuest(pingArgv, { root, bridge: 'socket' });
	if (bridgedPing.status === 0 || /bytes from/.test(bridgedPing.stdout || '')) {
		fail('ping succeeded with a bridge that has no icmpEcho (must be EOPNOTSUPP)',
			bridgedPing.stdout);
	}

	/* ---- 6. build-time feature symbols --------------------------------- */

	if (fs.existsSync(CONFIG)) {
		const config = fs.readFileSync(CONFIG, 'utf8');
		for (const sym of [
			'CONFIG_FEATURE_LS_COLOR',
			'CONFIG_FEATURE_LS_COLOR_IS_DEFAULT',
			'CONFIG_FEATURE_IFCONFIG_STATUS',
			'CONFIG_FEATURE_FANCY_PING',
		]) {
			if (!new RegExp(`^${sym}=y$`, 'm').test(config)) {
				fail(`${sym} is not enabled in ${path.relative(REPO_ROOT, CONFIG)}`);
			}
		}
		for (const sym of [
			'CONFIG_PING6',
			'CONFIG_SSL_CLIENT',
			// Keep the guest free of libbb lineedit: it misreads this host's
			// EAGAIN as EOF and the interactive shell exits on its prompt.
			'CONFIG_FEATURE_EDITING',
			'CONFIG_FEATURE_TAB_COMPLETION',
		]) {
			if (new RegExp(`^${sym}=y$`, 'm').test(config)) {
				fail(`${sym} must stay disabled`);
			}
		}
	} else {
		console.error(`check-net-tools: SKIP config assertions (${CONFIG} missing)`);
	}
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}

console.log(PASS_LINE);
