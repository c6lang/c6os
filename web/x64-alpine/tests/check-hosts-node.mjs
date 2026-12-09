#!/usr/bin/env node
/*
 * check-hosts-node.mjs — the /etc/hosts record the page installs, gated.
 *
 * THE DEFECT.  `docker export` writes docker's run-time bind mounts out as
 * ZERO-BYTE files, so `alpine:3.22-uya`'s single-file container carries a 0 B
 * /etc/hosts (and a 0 B /etc/hostname).  Booted, the guest answered
 *
 *     getent hosts localhost     ->  (no output), rc 2   (getent: key not found)
 *     ping -c 1 localhost        ->  ping: bad address 'localhost'
 *     getent hosts 127.0.0.1     ->  127.0.0.1  127.0.0.1  127.0.0.1
 *
 * and `getent` is one of the four promoted programs (kind:"program" rows in
 * image/build-uya-image.mjs), so it is a name a user types at the prompt
 * first.  In docker the same commands work, because `docker run` bind-mounts a
 * generated /etc/hosts over the image file:
 *
 *     docker run --rm alpine:3.22-uya sh -c 'cat /etc/hosts'          -> 7 lines
 *     docker run --rm alpine:3.22-uya sh -c 'getent hosts localhost'
 *                       -> "::1               localhost  localhost", rc 0
 *     docker run --rm alpine:3.22-uya sh -c 'getent hosts 127.0.0.1'
 *                       -> "127.0.0.1         localhost  localhost", rc 0
 *
 * THE FIX.  `installHosts()` in web/image-extra.mjs puts the loopback record
 * into the ImageFs table when — and only when — the image's own copy is a
 * placeholder (empty or missing).  It names `localhost` at 127.0.0.1 only:
 * docker's run-time file also names it at ::1, musl then prefers that record
 * (see the measurement above), and every loopback service this page installs
 * is the v4 one (the UDP/53 DNS proxy in RESOLV_CONF).  Since the hostname
 * fix, a second line names the host itself at 127.0.1.1 — /etc/hostname is
 * synthesized FIRST (installHostname, from the kernel nodename), and this
 * record names the hostname that step installed, so
 * `getent hosts $(hostname)` resolves too (check-hostname-node.mjs).
 *
 * WHAT IS GATED (all on the committed bytes, no docker, no browser):
 *
 *   1. the container's own /etc/hosts and /etc/hostname ROWS are still the
 *      zero-byte files docker exported — the page adds a table row, it never
 *      rewrites the container;
 *   2. the installed record is the two lines
 *      `127.0.0.1\tlocalhost\n127.0.1.1\tc6os\n` byte for byte (35 B), and
 *      the guest reads 35 bytes out of it;
 *   3. `getent hosts localhost` answers `127.0.0.1 localhost localhost` with
 *      rc 0 and `ping localhost` resolves (the two failures above are gone);
 *   4. NOT OVERWRITTEN: the minirootfs container (image/image.c6img.gz) carries
 *      a real 79-byte /etc/hosts, and booting that one must keep those bytes,
 *      the image's mode, and no page-installed row;
 *   5. the `127.0.1.1 <name>` line names the image's /etc/hostname when it
 *      has one, and the kernel nodename `c6os` when the image's copy is
 *      nameless (the shipped 0-byte export): never no line at all, so
 *      `getent hosts $(hostname)` resolves in both branches.
 *
 * Run:
 *   node web/x64-alpine/tests/check-hosts-node.mjs
 *   node tools/ci/run-node-suites.mjs --only hosts
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const load = (file) => import(pathToFileURL(file).href);

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));
const imageExtra = await load(path.join(PAGE, 'web', 'image-extra.mjs'));

let failures = 0;
function check(label, ok, detail) {
	if (ok) {
		console.log('ok   - ' + label);
		return true;
	}
	failures += 1;
	console.log('FAIL - ' + label + (detail ? '  [' + detail + ']' : ''));
	return false;
}
function eq(label, got, want) {
	return check(label, got === want, 'got ' + JSON.stringify(got) + ', want '
		+ JSON.stringify(want));
}

/* ---- 0. the two containers on disk ------------------------------------- */
const UYA_REL = 'image/image-uya.c6img.gz';
const BASE_REL = 'image/image.c6img.gz';

const uyaRaw = gunzipSync(fs.readFileSync(path.join(PAGE, UYA_REL)));
const uya = firmware.parseFirmwareContainerAny(uyaRaw);
const uyaManifest = uya.manifest;
const uyaGuest = firmware.firmwareGuestModule(uya);

const baseManifest = JSON.parse(fs.readFileSync(
	path.join(PAGE, 'image', 'manifest.json'), 'utf8'));
const baseBlob = fs.readFileSync(path.join(PAGE, 'image',
	baseManifest.blob || 'image.bin'));

const uyaEntry = (p) => uyaManifest.entries.find((e) => e.path === p);

/* The premise of the whole fix: the export's copy is empty.  If a future
 * image starts shipping real content, this fails loudly instead of quietly
 * installing a record nobody needs. */
eq('0: the single-file container\'s /etc/hosts row is docker\'s 0-byte '
	+ 'placeholder', uyaEntry('/etc/hosts') && uyaEntry('/etc/hosts').size, 0);
eq('0: and its /etc/hostname row is one too (synthesized below; '
	+ 'check-hostname-node.mjs gates that file)',
	uyaEntry('/etc/hostname') && uyaEntry('/etc/hostname').size, 0);
check('0: the minirootfs container carries a REAL /etc/hosts (the '
	+ 'non-overwrite case)',
	!!baseManifest.entries.find((e) => e.path === '/etc/hosts'
		&& Number(e.bytes) === 79),
	JSON.stringify(baseManifest.entries.find((e) => e.path === '/etc/hosts')));

/* ---- 1. the installed record, on the real VFS ------------------------- */
const HOSTS_LOOPBACK = '127.0.0.1\tlocalhost\n';
const HOSTS_WANT = HOSTS_LOOPBACK + '127.0.1.1\tc6os\n';
const uyaFs = new vfs.ImageFs(uyaManifest, uya.blob);
const hostsNode = uyaFs.nodes.get('/etc/hosts');
if (check('1: /etc/hosts resolved to a file node',
	!!hostsNode && hostsNode.kind === 'file' && !!hostsNode.data)) {
	eq('1: the installed /etc/hosts is the two records, byte for byte',
		Buffer.from(hostsNode.data).toString('latin1'), HOSTS_WANT);
	eq('1: ... 35 bytes', hostsNode.data.length, 35);
	eq('1: it is marked as a page-installed row', hostsNode.extra, true);
	eq('1: and it keeps the image row\'s mode (0755 as docker exported it)',
		hostsNode.mode, 0o755);
}
const hostsContent = typeof imageExtra.hostsFileContent === 'function'
	? imageExtra.hostsFileContent() : null;
eq('1: hostsFileContent() with no name is the loopback line alone',
	hostsContent, HOSTS_LOOPBACK);

/* ---- 2. the guest answers, through the promoted getent ---------------- */
const PAGE_ENVP = ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
	'HOME=/root', 'TERM=dumb'];
class ScriptedTty {
	constructor() { this.chunks = []; this.cols = 100; this.rows = 30; }
	write(bytes) {
		if (bytes && bytes.length) this.chunks.push(Buffer.from(bytes));
		return bytes ? bytes.length : 0;
	}
	output() { return Buffer.concat(this.chunks); }
}
async function bootUya(argv, fsObj = new vfs.ImageFs(uyaManifest, uya.blob)) {
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load',
			'c6os.wasm')),
		guestWasm: Buffer.from(uyaGuest.bytes),
		image: { manifest: uyaManifest, blob: uya.blob, fs: fsObj },
		modules: { manifest: uyaManifest, modules: uya.modules },
		fs: fsObj,
		tty,
		envp: PAGE_ENVP.slice(),
		argv,
		log: () => {},
	});
	const result = rt.run();
	return { exitCode: result.exitCode, text: tty.output().toString('utf8') };
}

const getentHosts = await bootUya(['/bin/sh', '-c',
	'getent hosts localhost; echo A=$?']);
eq('2: `getent hosts localhost` answers 127.0.0.1 and exits 0',
	getentHosts.text, '127.0.0.1         localhost  localhost\nA=0\n');
const getentSelf = await bootUya(['/bin/sh', '-c',
	'getent hosts 127.0.0.1; echo A=$?']);
eq('2: `getent hosts 127.0.0.1` reverse-resolves to localhost, as in docker',
	getentSelf.text, '127.0.0.1         localhost  localhost\nA=0\n');
const getentNodename = await bootUya(['/bin/sh', '-c',
	'getent hosts 127.0.1.1; echo A=$?']);
eq('2: `getent hosts 127.0.1.1` reverse-resolves to the kernel nodename',
	getentNodename.text, '127.0.1.1         c6os  c6os\nA=0\n');
const hostsCat = await bootUya(['/bin/sh', '-c', 'cat /etc/hosts']);
eq('2: `cat /etc/hosts` prints the two records', hostsCat.text, HOSTS_WANT);
const hostsBytes = await bootUya(['/bin/sh', '-c', 'wc -c < /etc/hosts']);
check('2: `wc -c < /etc/hosts` is 35',
	/^35$/m.test(hostsBytes.text), JSON.stringify(hostsBytes.text));
/* Reverse lookup with BOTH lines installed, measured on the real guest:
 * `getent hosts 127.0.0.1` still answers localhost (the first record, in
 * file order) — the 127.0.1.1 line does not shadow it. `ping` cannot
 * open its raw socket in this guest (a separate, pre-existing
 * gap), so what is gated here is the RESOLUTION: the old answer was
 * "ping: bad address 'localhost'". */
const pingLocalhost = await bootUya(['/bin/sh', '-c', 'ping -c 1 localhost']);
check('2: `ping localhost` resolves to the v4 loopback (no "bad address")',
	/^PING localhost \(127\.0\.0\.1\): 56 data bytes$/m.test(pingLocalhost.text)
	&& !/bad address/.test(pingLocalhost.text),
	JSON.stringify(pingLocalhost.text));

/* ---- 3. the guest still cannot WRITE it (read-only, like the image) --- */
const writeHosts = await bootUya(['/bin/sh', '-c',
	'echo x >> /etc/hosts; echo A=$?']);
check('3: `/etc/hosts` is read-only in the guest',
	!/^A=0$/m.test(writeHosts.text) && /read-only|Read-only/i.test(writeHosts.text),
	JSON.stringify(writeHosts.text));

/* ---- 4. NOT OVERWRITTEN: a real image file keeps its bytes ------------ */
const HOSTS_IMAGE = '127.0.0.1\tlocalhost localhost.localdomain\n'
	+ '::1\t\tlocalhost localhost.localdomain\n';
const baseFs = new vfs.ImageFs(baseManifest, baseBlob);
const baseHosts = baseFs.nodes.get('/etc/hosts');
if (check('4: the minirootfs /etc/hosts resolved to a file node',
	!!baseHosts && baseHosts.kind === 'file' && !!baseHosts.data)) {
	eq('4: its 79 bytes are the image\'s own, untouched',
		Buffer.from(baseHosts.data).toString('latin1'), HOSTS_IMAGE);
	eq('4: it is NOT a page-installed row', baseHosts.extra, undefined);
	eq('4: and its mode is the image\'s (0644, not the page\'s)',
		baseHosts.mode, 0o644);
}
eq('4: the page-installed row count for /etc/hosts is zero on that image',
	baseManifest.entries.filter((e) => e.extra && e.path === '/etc/hosts')
		.length, 0);

/* ---- 5. the `<hostname>` line, both branches -------------------------- */
/* installHostname runs FIRST: a named /etc/hostname is kept and named at
 * 127.0.1.1; a nameless one (the shipped 0-byte export) is synthesized as
 * the kernel nodename `c6os`, and installHosts names that.  The loopback
 * line alone is NOT what the shipped image installs any more (§1). */
const withHostname = (name) => {
	const blob2 = Buffer.concat([Buffer.from(uya.blob), Buffer.from(name)]);
	const entries = uyaManifest.entries.map((entry) => {
		if (entry.path !== '/etc/hosts' && entry.path !== '/etc/hostname') {
			return entry;
		}
		return { ...entry, offset: uya.blob.length, bytes: 0, size: 0 };
	});
	if (name.length) {
		const hn = entries.find((entry) => entry.path === '/etc/hostname');
		hn.bytes = name.length;
		hn.size = name.length;
	}
	return new vfs.ImageFs({ ...uyaManifest, entries }, blob2);
};
const emptyHosts = withHostname('').nodes.get('/etc/hosts');
eq('5: a 0-byte /etc/hostname installs loopback + the kernel nodename line',
	Buffer.from(emptyHosts.data).toString('latin1'), HOSTS_WANT);
const namedHosts = withHostname('c6os-test\n').nodes.get('/etc/hosts');
eq('5: a real /etc/hostname adds `127.0.1.1 <name>`',
	Buffer.from(namedHosts.data).toString('latin1'),
	HOSTS_LOOPBACK + '127.0.1.1\tc6os-test\n');

/* ---- verdict ---------------------------------------------------------- */
console.log('');
if (failures) {
	console.log('FAIL: /etc/hosts record (' + failures + ' failing check'
		+ (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('PASS: /etc/hosts record installed over docker\'s 0-byte '
	+ 'placeholder — `getent hosts localhost` and `ping localhost` resolve, '
	+ '`getent hosts $(hostname)` resolves via the 127.0.1.1 nodename line, a '
	+ 'real image file is never replaced, the container is unmodified');