#!/usr/bin/env node
/*
 * check-hostname-node.mjs — the /etc/hostname record the page installs, gated.
 *
 * THE DEFECT.  Same family as /etc/hosts (check-hosts-node.mjs): `docker
 * export` writes docker's run-time bind mounts out as ZERO-BYTE files, so
 * `alpine:3.22-uya`'s single-file container carries a 0 B /etc/hostname.
 * But the guest's `hostname`/`uname -n` never read that file — they print
 * the wasm kernel's uname() nodename, "c6os" (`lx_uts_field(ptr, 1u,
 * "c6os")` in abi/wasm-linux/wasm_linux_abi.c6, lx_uname(), forwarded
 * unchanged by the adapter's uname(63) path apart from the PER_LINUX32
 * machine rewrite).  Booted before the fix, the guest answered
 *
 *     hostname                     -> "c6os", rc 0
 *     cat /etc/hostname | wc -c    -> 0
 *     getent hosts $(hostname)     -> (no output), rc 2  (key not found)
 *     getent hosts localhost       -> "127.0.0.1  localhost  localhost", rc 0
 *
 * In docker the same commands all agree, because `docker run` bind-mounts
 * a generated /etc/hostname holding the random container id and the kernel
 * nodename IS that id (measured in alpine:3.22-uya: hostname printed the
 * 12-hex container id, the file held "<id>\n" (13 B), and
 * `getent hosts $(hostname)` answered "172.17.0.4 <id> <id>", rc 0; and
 * `getent hosts localhost` answered the ::1 record, rc 0).
 *
 * THE ALIGNMENT RULE.  There is no docker hostname injection on this page:
 * the kernel nodename is a fixed property of the guest ("c6os"), so the
 * criterion is file content == `hostname` output ("c6os\n" == "c6os"), NOT
 * equality with docker's per-run random id.  `installHostname()` in
 * web/image-extra.mjs therefore synthesizes /etc/hostname from
 * GUEST_NODENAME — the page-side copy of the kernel string, tripwired
 * against the kernel source in §1 below — when, and only when, the image's
 * copy carries no name.  The synthesized /etc/hosts record names the same
 * host at 127.0.1.1, which is what makes `getent hosts $(hostname)` rc 0.
 *
 * OTHER 0-BYTE PLACEHOLDERS (checked, deliberately untouched): /etc/
 * resolv.conf is already synthesized unconditionally by EXTRA_FILES
 * (`nameserver 127.0.0.1`, §5 gates it); /.dockerenv is a presence-only
 * marker that is 0 B under `docker run` too — no content is read from it;
 * /lib/apk/db/lock is 0 B by lock-file semantics.  None of them has a text
 * consumer that disagrees with a kernel value the way /etc/hostname did.
 *
 * WHAT IS GATED (all on the committed bytes, no docker, no browser):
 *
 *   1. the container's own /etc/hostname ROW is still docker's 0-byte
 *      placeholder, and the kernel source still carries the nodename
 *      literal the page constant mirrors;
 *   2. the installed /etc/hostname is `c6os\n` byte for byte (5 B), marked
 *      as a page-installed row, keeping the image row's mode;
 *   3. in the real guest: `hostname` == `uname -n` == `cat /etc/hostname`
 *      == "c6os", `getent hosts $(hostname)` answers rc 0 naming c6os, and
 *      `getent hosts localhost` still answers rc 0;
 *   4. /etc/hostname stays read-only in the guest;
 *   5. NOT OVERWRITTEN: a real image /etc/hostname keeps its bytes, mode
 *      and image ownership (the minirootfs's `localhost\n`, and a synthetic
 *      named file), while a nameless one — empty, blank, or all-NUL — gets
 *      the synthesized record.
 *
 * Run:
 *   node web/x64-alpine/tests/check-hostname-node.mjs
 *   node tools/ci/run-node-suites.mjs --only hostname
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');
const REPO = path.resolve(PAGE, '..', '..');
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

/* ---- 0. the containers and the kernel source on disk ------------------- */
const uyaRaw = gunzipSync(fs.readFileSync(
	path.join(PAGE, 'image', 'image-uya.c6img.gz')));
const uya = firmware.parseFirmwareContainerAny(uyaRaw);
const uyaManifest = uya.manifest;
const uyaGuest = firmware.firmwareGuestModule(uya);

const baseManifest = JSON.parse(fs.readFileSync(
	path.join(PAGE, 'image', 'manifest.json'), 'utf8'));
const baseBlob = fs.readFileSync(path.join(PAGE, 'image',
	baseManifest.blob || 'image.bin'));

const uyaEntry = (p) => uyaManifest.entries.find((e) => e.path === p);

/* The premise: the export's copy is empty.  A future image shipping real
 * content must fail here loudly instead of being silently kept. */
eq('0: the single-file container\'s /etc/hostname row is docker\'s 0-byte '
	+ 'placeholder', uyaEntry('/etc/hostname')
	&& uyaEntry('/etc/hostname').size, 0);
check('0: the minirootfs container carries a REAL /etc/hostname (the '
	+ 'non-overwrite case)',
	!!baseManifest.entries.find((e) => e.path === '/etc/hostname'
		&& Number(e.bytes) === 10),
	JSON.stringify(baseManifest.entries.find((e) => e.path === '/etc/hostname')));

/* The nodename source of truth, pinned on both sides: the kernel literal
 * and the page constant must name the same host, or §3's guest boot fails
 * against whichever one moved. */
const kernelSrc = fs.readFileSync(
	path.join(REPO, 'abi', 'wasm-linux', 'wasm_linux_abi.c6'), 'utf8');
check('0: the kernel uname nodename literal is `lx_uts_field(ptr, 1u, '
	+ '"c6os")` (abi/wasm-linux/wasm_linux_abi.c6)',
	kernelSrc.includes('lx_uts_field(ptr, 1u, "c6os")'));
eq('0: GUEST_NODENAME mirrors it', imageExtra.GUEST_NODENAME, 'c6os');
eq('0: HOSTNAME_FILE_CONTENT is "<nodename>\\n"',
	imageExtra.HOSTNAME_FILE_CONTENT, 'c6os\n');

/* ---- 1. the installed record, on the real VFS -------------------------- */
const HOSTNAME_WANT = 'c6os\n';
const uyaFs = new vfs.ImageFs(uyaManifest, uya.blob);
const hostnameNode = uyaFs.nodes.get('/etc/hostname');
if (check('1: /etc/hostname resolved to a file node',
	!!hostnameNode && hostnameNode.kind === 'file' && !!hostnameNode.data)) {
	eq('1: the installed /etc/hostname is `c6os\\n`, byte for byte',
		Buffer.from(hostnameNode.data).toString('latin1'), HOSTNAME_WANT);
	eq('1: ... 5 bytes', hostnameNode.data.length, 5);
	eq('1: it is marked as a page-installed row', hostnameNode.extra, true);
	eq('1: and it keeps the image row\'s mode (0755 as docker exported it)',
		hostnameNode.mode, 0o755);
}

/* ---- 2. the guest answers, through the promoted applets ---------------- */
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

const hostnameOut = await bootUya(['/bin/sh', '-c', 'hostname']);
eq('2: guest `hostname` prints the kernel nodename',
	hostnameOut.text, 'c6os\n');
const unameOut = await bootUya(['/bin/sh', '-c', 'uname -n']);
eq('2: guest `uname -n` prints the same name', unameOut.text, 'c6os\n');
const catOut = await bootUya(['/bin/sh', '-c', 'cat /etc/hostname']);
eq('2: guest `cat /etc/hostname` prints the installed record',
	catOut.text, HOSTNAME_WANT);
eq('2: the file content equals the `hostname` output (the alignment rule)',
	catOut.text, hostnameOut.text);
const wcOut = await bootUya(['/bin/sh', '-c', 'wc -c < /etc/hostname']);
check('2: `wc -c < /etc/hostname` is 5', /^5$/m.test(wcOut.text),
	JSON.stringify(wcOut.text));
const getentSelf = await bootUya(['/bin/sh', '-c',
	'getent hosts $(hostname); echo A=$?']);
check('2: `getent hosts $(hostname)` answers rc 0 and names the host',
	/^127\.0\.1\.1\s+c6os\s+c6os$/m.test(getentSelf.text)
	&& /^A=0$/m.test(getentSelf.text),
	JSON.stringify(getentSelf.text));
const getentLocal = await bootUya(['/bin/sh', '-c',
	'getent hosts localhost; echo A=$?']);
eq('2: `getent hosts localhost` still answers the v4 loopback, rc 0',
	getentLocal.text, '127.0.0.1         localhost  localhost\nA=0\n');

/* ---- 3. the guest still cannot WRITE it (read-only, like the image) --- */
const writeHostname = await bootUya(['/bin/sh', '-c',
	'echo x >> /etc/hostname; echo A=$?']);
check('3: `/etc/hostname` is read-only in the guest',
	!/^A=0$/m.test(writeHostname.text)
	&& /read-only|Read-only/i.test(writeHostname.text),
	JSON.stringify(writeHostname.text));

/* ---- 4. NOT OVERWRITTEN: a real image file keeps its bytes ------------ */
const baseFs = new vfs.ImageFs(baseManifest, baseBlob);
const baseHostname = baseFs.nodes.get('/etc/hostname');
if (check('4: the minirootfs /etc/hostname resolved to a file node',
	!!baseHostname && baseHostname.kind === 'file' && !!baseHostname.data)) {
	eq('4: its 10 bytes are the image\'s own (`localhost\\n`), untouched',
		Buffer.from(baseHostname.data).toString('latin1'), 'localhost\n');
	eq('4: it is NOT a page-installed row', baseHostname.extra, undefined);
	eq('4: and its mode is the image\'s (0644, not the page\'s)',
		baseHostname.mode, 0o644);
}
/* The synthetic branch, on the uya manifest: a named file is kept verbatim
 * with no page row; a nameless one gets the synthesized record. */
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
const namedNode = withHostname('c6os-test\n').nodes.get('/etc/hostname');
eq('4: a real /etc/hostname (`c6os-test\\n`) is never overwritten',
	Buffer.from(namedNode.data).toString('latin1'), 'c6os-test\n');
eq('4: ... and carries no page-installed row', namedNode.extra, undefined);
const emptyNode = withHostname('').nodes.get('/etc/hostname');
eq('4: a 0-byte /etc/hostname gets the synthesized kernel-nodename record',
	Buffer.from(emptyNode.data).toString('latin1'), HOSTNAME_WANT);
eq('4: ... marked as a page-installed row', emptyNode.extra, true);
/* Nameless is broader than empty: a blank/newline-only or all-NUL file
 * carries no name either (imageHostname trims both away), so it must be
 * synthesized too — measured on the real VFS: '', '\n', NUL NUL and
 * '  \n' all install `c6os\n` with a page row. */
for (const blank of ['\n', '\0\0', '  \n']) {
	const blankNode = withHostname(blank).nodes.get('/etc/hostname');
	eq('4: a nameless /etc/hostname (' + JSON.stringify(blank)
		+ ') is synthesized', Buffer.from(blankNode.data).toString('latin1'),
		HOSTNAME_WANT);
	eq('4: ... marked as a page-installed row', blankNode.extra, true);
}

/* ---- 5. the neighbouring placeholders: gated as-is, not "fixed" ------- */
const resolvNode = uyaFs.nodes.get('/etc/resolv.conf');
eq('5: /etc/resolv.conf is the page resolver record (already synthesized)',
	resolvNode && Buffer.from(resolvNode.data).toString('latin1'),
	'nameserver 127.0.0.1\n');
const dockerenvNode = uyaFs.nodes.get('/.dockerenv');
check('5: /.dockerenv stays the untouched 0-byte presence marker',
	!!dockerenvNode && dockerenvNode.kind === 'file'
	&& dockerenvNode.data.length === 0 && dockerenvNode.extra === undefined,
	dockerenvNode && ('extra=' + dockerenvNode.extra
		+ ' len=' + dockerenvNode.data.length));

/* ---- verdict ---------------------------------------------------------- */
console.log('');
if (failures) {
	console.log('FAIL: /etc/hostname record (' + failures + ' failing check'
		+ (failures === 1 ? '' : 's') + ')');
	process.exit(1);
}
console.log('PASS: /etc/hostname synthesized over docker\'s 0-byte '
	+ 'placeholder from the kernel nodename — file == `hostname` output, '
	+ '`getent hosts $(hostname)` rc 0, a real image file is never replaced, '
	+ 'the container is unmodified');
