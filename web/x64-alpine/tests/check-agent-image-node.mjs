#!/usr/bin/env node
/*
 * check-agent-image-node.mjs — the OPT-IN agent image, booted the page's way.
 *
 * The page's default image (`image/image.c6img.gz`) is unchanged and stays
 * small; this suite is about the SECOND container,
 * `image/image-agent.c6img.gz`, built by `web/x64-alpine/image/build-agent-image.mjs`
 * from `web/x64-alpine/image/Dockerfile.agent` (FROM alpine:3.22 +
 * `apk add --no-cache nodejs` + the host-local uya-agent ELF installed at
 * /usr/local/bin/uya-agent).  It is booted with
 * `?firmware=./image/image-agent.c6img.gz`.
 *
 * What this suite pins, all from the committed tree (no docker, no network):
 *
 *   1. the artifact's facts — /2 format, two module rows, and that the
 *      `kind: "image"` entry row is BYTE-IDENTICAL to the default container's
 *      /bin/busybox row (same bytes, same module sha256, same lifted ELF);
 *   2. the agent row: `kind: "program"` at /usr/local/bin/uya-agent, its
 *      bytes/sha256, the ELF sha256 it was lifted from (the file the guest can
 *      exec, which is also in the rootfs), and the argv the direct backend
 *      baked in;
 *   3. node's status, recorded rather than hidden: the rootfs the Dockerfile
 *      produced HAS /usr/bin/node, the shipped container WITHHELD its files
 *      (manifest.withheld.paths names them) and manifest.notLifted carries the
 *      lifter's own refusal line — no node row exists;
 *   4. the boot, exactly as worker.js does it: `ImageFs` +
 *      `createRuntime({guestWasm, modules, fs, tty})` runs `busybox --list`
 *      byte-identically to the default image (2,031 B, same sha256), so the
 *      entry row really is unchanged;
 *   5. typing the agent in the guest RUNS it: an interactive shell on the
 *      page's SAB tty execs `/usr/local/bin/uya-agent --version` (full path)
 *      AND `uya-agent --version` (bare name, resolved through the guest's PATH
 *      and the /usr/bin/uya-agent symlink); both print exactly
 *      `uya-agent 1.1.0`, both report exit status 0 to the shell (`RC=$?`), and
 *      the adapter's own log records the execve landing on the INSTALLED
 *      module (`-> installed image /usr/local/bin/uya-agent`), not on the
 *      built-in guest;
 *   6. the default page is untouched: index.html still names
 *      ./image/image.c6img.gz, that container still has exactly one module row,
 *      and it does not carry the agent;
 *   7. the deploy pipeline publishes it — build-x64-alpine.mjs copies it
 *      (`FILES`) and requires it (`REQUIRED`), its shipped gz and inflated
 *      size + sha256 are pinned in `GZIP_ASSETS` (the pin is compared with the
 *      artifact here), pages.yml requires it in both gates — while the default
 *      boot stays agent-free (index.html/page.js/worker.js never name it).
 *
 * Last stdout line on success: "PASS: page agent image (/2 container)".
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');            // web/x64-alpine
const REPO = path.resolve(PAGE, '..', '..');      // repo root

const load = (abs) => import(pathToFileURL(abs).href);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

let checks = 0;
const failures = [];
function check(label, ok, detail) {
	checks += 1;
	if (ok) {
		console.log('ok   - ' + label + (detail ? '  (' + detail + ')' : ''));
		return true;
	}
	failures.push(label + (detail ? ': ' + detail : ''));
	console.log('FAIL - ' + label + (detail ? ': ' + detail : ''));
	return false;
}
function eq(label, actual, expected) {
	return check(label, JSON.stringify(actual) === JSON.stringify(expected),
		'got ' + JSON.stringify(actual) + ', expected ' + JSON.stringify(expected));
}

const firmware = await load(path.join(PAGE, 'web', 'image-firmware.mjs'));

/* ---- 0. the two artifacts ---------------------------------------------- */
const AGENT_REL = 'image/image-agent.c6img.gz';
const agentPath = path.join(PAGE, AGENT_REL);
check('the agent container is in the page tree', fs.existsSync(agentPath), AGENT_REL);
if (!fs.existsSync(agentPath)) {
	console.log('\nFAIL: page agent image (/2 container)');
	console.log('  - build it with: node web/x64-alpine/image/build-agent-image.mjs --agent <uya-agent>');
	process.exit(1);
}
const agentGz = fs.readFileSync(agentPath);
check('image/image-agent.c6img.gz is a gzip stream',
	agentGz.length > 2 && agentGz[0] === 0x1f && agentGz[1] === 0x8b, agentGz.length + ' B gz');
const raw = zlib.gunzipSync(agentGz);
const parsed = firmware.parseFirmwareContainerAny(raw);
const manifest = parsed.manifest;

/* The default container: the thing this suite must NOT have changed. */
const defaultGz = fs.readFileSync(path.join(PAGE, 'image', 'image.c6img.gz'));
const defaultParsed = firmware.parseFirmwareContainerAny(zlib.gunzipSync(defaultGz));

/* ---- 1. the container's own facts -------------------------------------- */
eq('container format', manifest.format, 'c6os-x64-alpine-image/2');
check('container records the Dockerfile it was built from',
	typeof manifest.source === 'string' && /Dockerfile\.agent/.test(manifest.source) &&
	!/^\/|^file:/.test(manifest.source), JSON.stringify(manifest.source));
check('container has a real rootfs table', manifest.entries.length > 400,
	manifest.entries.length + ' entries');
check('the blob is exactly manifest.blobBytes', parsed.blob.length === manifest.blobBytes,
	parsed.blob.length + ' B');
eq('container is /2 with two module rows', manifest.modules.length, 2);

const [entryRow, agentRow] = manifest.modules;
const defaultRow = defaultParsed.manifest.modules[0];

/* ---- 1a. the entry row is the default container's row, unchanged ------- */
eq('entry row path', entryRow.path, '/bin/busybox');
eq('entry row kind', entryRow.kind, 'image');
eq('entry row bytes (the default image\'s own busybox module)', entryRow.bytes, 33377152);
eq('entry row sha256 is the default container\'s row sha256', entryRow.sha256, defaultRow.sha256);
eq('entry row elfSha256 is the default container\'s row elfSha256', entryRow.elfSha256, defaultRow.elfSha256);
eq('entry row needed is the default container\'s row needed', entryRow.needed, defaultRow.needed);
eq('entry row sits at offset 0', entryRow.offset, 0);

/* ---- 1b. the agent row ------------------------------------------------- */
eq('agent row path', agentRow.path, '/usr/local/bin/uya-agent');
eq('agent row kind', agentRow.kind, 'program');
eq('agent row needed (a static ELF needs no DSO)', agentRow.needed, []);
check('agent row carries bytes', Number.isInteger(agentRow.bytes) && agentRow.bytes > 0,
	agentRow.bytes + ' B');
eq('agent row starts after the entry row', agentRow.offset, entryRow.bytes);
eq('the modules blob is exactly both rows', parsed.modulesBlob.length, entryRow.bytes + agentRow.bytes);
const agentBytes = parsed.modules.get(agentRow.path);
check('the container carries the agent module bytes', !!agentBytes, agentBytes ? agentBytes.length + ' B' : 'none');
if (agentBytes) {
	check('agent row sha256 matches its bytes', sha256(agentBytes) === agentRow.sha256,
		agentRow.sha256.slice(0, 16) + '…');
	check('agent module is a wasm binary',
		agentBytes.subarray(0, 4).toString('hex') === '0061736d',
		agentBytes.subarray(0, 4).toString('hex'));
}
/* The argv the direct backend bakes in (informational row field): the program
 * module has no host argv, so this is what it always runs as. */
eq('agent row records the baked argv', agentRow.argv, ['uya-agent', '--version']);

/* The rootfs file the row was lifted from: same size and same sha256, so the
 * guest can exec exactly the ELF this module came from. */
const agentFile = manifest.entries.find((e) => e.path === '/usr/local/bin/uya-agent');
check('the rootfs carries /usr/local/bin/uya-agent', !!agentFile && agentFile.kind === 'file',
	agentFile ? agentFile.size + ' B' : 'missing');
if (agentFile) {
	const fileBytes = parsed.blob.subarray(agentFile.offset, agentFile.offset + agentFile.bytes);
	check('the agent row was lifted from the rootfs file (sha256)',
		sha256(fileBytes) === agentRow.elfSha256, agentRow.elfSha256.slice(0, 16) + '…');
	check('the rootfs agent file is executable', (agentFile.mode & 0o111) === 0o111,
		'0o' + agentFile.mode.toString(8));
}
const symlink = manifest.entries.find((e) => e.path === '/usr/bin/uya-agent');
check('the guest PATH can find the agent by its bare name (/usr/bin/uya-agent)',
	!!symlink && symlink.kind === 'symlink' && symlink.target === '/usr/local/bin/uya-agent',
	symlink ? symlink.kind + ' -> ' + symlink.target : 'missing');

/* ---- 3. node: present in the image, refused by the chain, not shipped -- */
eq('the chain still refuses node (no node row)', manifest.modules.filter((m) => /node/.test(m.path)).length, 0);
check('the container records the node refusal (manifest.notLifted)',
	Array.isArray(manifest.notLifted) && manifest.notLifted.length === 1 &&
	manifest.notLifted[0].path === '/usr/bin/node' && manifest.notLifted[0].ok === false,
	JSON.stringify((manifest.notLifted || []).map((n) => n.path)));
const nodeRecord = (manifest.notLifted || [])[0] || {};
check('the recorded refusal is the lifter\'s own line (per-function MAX_INSNS)',
	/a function needs more bytes than MAX_INSNS at 0x[0-9a-f]+/.test(String(nodeRecord.refusal || '')),
	String(nodeRecord.refusal || ''));
check('the recorded plan numbers are there (modules / total)',
	/^\d+\/\d+$/.test(String(nodeRecord.plan && nodeRecord.plan.modules)) &&
	/^\d+\.\d+ MiB in \d+ module/.test(String(nodeRecord.plan && nodeRecord.plan.total)),
	JSON.stringify(nodeRecord.plan || {}));
check('the node ELF the image built is recorded (size + sha256)',
	nodeRecord.elfBytes === 55702976 && /^[0-9a-f]{64}$/.test(String(nodeRecord.elfSha256)),
	nodeRecord.elfBytes + ' B, ' + String(nodeRecord.elfSha256 || '').slice(0, 16) + '…');
const withheld = manifest.withheld || {};
check('the shipped container withholds node\'s files, and says which',
	Array.isArray(withheld.paths) && withheld.paths.includes('/usr/bin/node') &&
	withheld.paths.includes('/usr/lib/libicuuc.so.76.1') && withheld.bytes > 0,
	withheld.files + ' file(s) + ' + withheld.symlinks + ' symlink(s), ' + withheld.bytes + ' B');
check('a withheld file is really absent from the rootfs',
	!manifest.entries.some((e) => e.path === '/usr/bin/node'), '');
check('the reason is recorded with the withheld list',
	/apk add nodejs/.test(String(withheld.reason || '')) && /--with-node-payload/.test(String(withheld.reason || '')),
	String(withheld.reason || ''));

/* ---- 2. boot the container exactly as worker.js does ------------------- */
const vfs = await load(path.join(PAGE, 'web', 'vfs.mjs'));
const adapter = await load(path.join(PAGE, 'web', 'adapter.mjs'));
const s5 = await load(path.join(REPO, 'tools', 'x64lang', 's5-four-commands.mjs'));
const guest = firmware.firmwareGuestModule(parsed);
check('firmwareGuestModule() finds the entry row', !!guest && guest.path === '/bin/busybox',
	guest ? guest.path : 'none');
if (!guest) {
	console.log('\nFAIL: page agent image (/2 container)');
	process.exit(1);
}

class ScriptedTty {
	constructor() { this.chunks = []; this.cols = 100; this.rows = 30; }
	write(bytes) { if (bytes && bytes.length) this.chunks.push(Buffer.from(bytes)); return bytes.length || 0; }
	output() { return Buffer.concat(this.chunks); }
}

const logs = [];
const logLine = (line) => { logs.push(String(line)); };

async function runDefault(argv) {
	const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	const rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest: parsed.manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		argv,
		envp: s5.ENVP.slice(),
		log: logLine,
	});
	const exitCode = rt.run().exitCode;
	return { exitCode, out: tty.output() };
}

/* `busybox --list` is the reference row: 2,031 B of applet names, byte-for-byte
 * what the default image's own busybox prints.  If the entry row had drifted,
 * this is what would fail. */
const listRun = await runDefault(['/bin/busybox', '--list']);
eq('entry row boot: busybox --list exit code', listRun.exitCode, 0);
eq('entry row boot: busybox --list size', listRun.out.length, 2031);
check('entry row boot: busybox --list is the same output as the default image',
	sha256(listRun.out) === '7a85e4b781db3f0f64fedd6f9f2734db856312220d1a5a33f77d560aad7d7073',
	sha256(listRun.out));

/* ---- 5. type the agent in the guest ------------------------------------ */
const { SabTty } = await load(path.join(PAGE, 'web', 'tty-host.mjs'));
const ttyLayout = await load(path.join(PAGE, 'web', 'tty-layout.mjs'));
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const plainText = (s) => String(s || '').replace(ANSI, '');
const INTERACTIVE_MS = 120000;

function typeInto(tty, line) {
	const bytes = Buffer.from(line + '\r', 'utf8');
	const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
	const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.IN_TAIL);
	if (ttyLayout.TTY_LAYOUT.inputCap - (head - tail) < bytes.length) return false;
	const at = head & ttyLayout.TTY_LAYOUT.inputMask;
	const first = Math.min(bytes.length, ttyLayout.TTY_LAYOUT.inputCap - at);
	tty.inRing.set(bytes.subarray(0, first), at);
	if (bytes.length > first) tty.inRing.set(bytes.subarray(first), 0);
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD, head + bytes.length);
	Atomics.notify(tty.ctrl, ttyLayout.TTY_INDEX.IN_HEAD);
	return true;
}

async function runInteractive(lines) {
	const fsObj = new vfs.ImageFs(parsed.manifest, parsed.blob);
	fsObj.cwd = '/';
	const tty = new SabTty(ttyLayout.createTtySab(), { log: () => {} });
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.COLS, 100);
	Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.ROWS, 30);
	let text = '';
	const drain = () => {
		const head = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_HEAD);
		const tail = Atomics.load(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL);
		const n = Math.max(0, head - tail);
		if (!n) return;
		const cap = ttyLayout.TTY_LAYOUT.outputCap;
		const at = tail & ttyLayout.TTY_LAYOUT.outputMask;
		const first = Math.min(n, cap - at);
		text += Buffer.from(tty.outRing.subarray(at, at + first)).toString('utf8');
		if (n > first) text += Buffer.from(tty.outRing.subarray(0, n - first)).toString('utf8');
		Atomics.store(tty.ctrl, ttyLayout.TTY_INDEX.OUT_TAIL, tail + n);
	};
	const write = tty.write.bind(tty);
	tty.write = (bytes) => { const n = write(bytes); drain(); return n; };
	let typed = 0;
	let timedOut = false;
	let rt = null;
	const deadline = Date.now() + INTERACTIVE_MS;
	tty.onIdle = () => {
		drain();
		if (typed >= lines.length) return;
		if (Date.now() > deadline) {
			timedOut = true;
			typed = lines.length;
			typeInto(tty, 'exit');
			return;
		}
		if (!/[#$] $/.test(plainText(text))) return;
		typeInto(tty, lines[typed]);
		typed += 1;
	};
	rt = await adapter.createRuntime({
		c6osWasm: fs.readFileSync(path.join(PAGE, 'c6os', 'build', 'wasm-load', 'c6os.wasm')),
		guestWasm: Buffer.from(guest.bytes),
		image: { manifest: parsed.manifest, blob: parsed.blob, fs: fsObj },
		modules: { manifest: parsed.manifest, modules: parsed.modules },
		fs: fsObj,
		tty,
		envp: s5.ENVP.slice(),
		consolePty: true,
		log: logLine,
	});
	typeInto(tty, lines[typed]);
	typed += 1;
	const exitCode = rt.run().exitCode;
	drain();
	return { exitCode, out: plainText(text), timedOut };
}

const AGENT_LINE = 'uya-agent 1.1.0';
const shellRun = await runInteractive([
	/* full path: exactly what the row's `path` names */
	'/usr/local/bin/uya-agent --version; echo RC=$?',
	/* bare name: the guest's PATH (/bin:/sbin:/usr/bin:/usr/sbin) finds the
	 * /usr/bin/uya-agent symlink, and the store resolves it by basename */
	'uya-agent --version; echo RC=$?',
	'exit',
]);
const shellOut = shellRun.out;
check('the guest shell finishes (the agent exits instead of taking the tty)',
	!shellRun.timedOut, shellRun.timedOut ? 'no prompt within ' + INTERACTIVE_MS + ' ms' : '');
eq('the guest shell exits 0', shellRun.exitCode, 0);
const agentPrints = shellOut.split(AGENT_LINE).length - 1;
eq('both invocations printed the agent version exactly', agentPrints, 2);
check('the printed line is exactly `uya-agent 1.1.0`',
	shellOut.split('\n').filter((l) => l.trim() === AGENT_LINE).length === 2,
	JSON.stringify(shellOut.split('\n').filter((l) => /uya-agent/.test(l)).slice(0, 6)));
eq('both invocations reported exit status 0 to the shell (RC=$?)',
	shellOut.split('\n').filter((l) => l.trim() === 'RC=0').length, 2);
check('no invocation fell back to the built-in guest',
	!/applet not found|not found/.test(shellOut),
	(shellOut.match(/.*(applet )?not found.*/) || [''])[0]);
/* The adapter's own record: execve landed on the INSTALLED module.  The bare
 * name resolves through /usr/bin/uya-agent (the symlink), so the logged target
 * is whichever path the shell exec'd — both must be the installed row. */
const execLines = logs.filter((l) => /-> installed image \/usr\/(?:local\/)?bin\/uya-agent/.test(l));
check('execve resolved to the installed agent module (adapter log)', execLines.length === 2,
	execLines.length + ' exec(s): ' + (execLines[0] || '').slice(0, 120));
check('the exec record names the module size the row carries',
	execLines.length > 0 && execLines.every((l) => l.includes(agentRow.bytes + ' B module')),
	execLines[0] || '');
check('no module load error was recorded',
	!/\[modules\] .*: installed module/.test(logs.join('\n')), '');

/* ---- 6. the default page is untouched ---------------------------------- */
const pageHtml = fs.readFileSync(path.join(PAGE, 'index.html'), 'utf8');
check('index.html still names the small default container',
	/firmwareUrl:\s*'\.\/image\/image\.c6img\.gz'/.test(pageHtml), '');
eq('the default container still has exactly one module row',
	defaultParsed.manifest.modules.length, 1);
eq('the default container is still the published 6.4 MB file',
	defaultGz.length, 6456775);
check('the default container does not carry the agent',
	!defaultParsed.manifest.modules.some((m) => m.path === '/usr/local/bin/uya-agent'), '');
check('the agent container is a SEPARATE asset (not the default file)',
	agentGz.length !== defaultGz.length && sha256(agentGz) !== sha256(defaultGz),
	agentGz.length + ' B vs ' + defaultGz.length + ' B');

/* ---- 7. the deploy pipeline ships it, and it stays opt-in --------------- */
/* A staged-but-unpublished asset is the failure mode this section exists for:
 * serving web/x64-alpine/ directly makes the ?firmware= URL work, but the
 * deployed site only has what build-x64-alpine.mjs copies AND pages.yml
 * requires.  Both places must name this file, and the builder must pin its
 * bytes, or the documented URL 404s (or silently ships a different container).
 * The other half of the claim is that the DEFAULT boot does not change:
 * nothing in index.html/page.js/worker.js may name the agent container. */
const buildJs = fs.readFileSync(path.join(REPO, 'tools', 'wasm-browser', 'build-x64-alpine.mjs'), 'utf8');
const pagesYml = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'pages.yml'), 'utf8');
const requiredBlock = (/\nconst REQUIRED = \[([\s\S]*?)\n\];/.exec(buildJs) || [null, ''])[1];
check('the deploy staging list copies the agent container',
	/\['image\/image-agent\.c6img\.gz',\s*'image\/image-agent\.c6img\.gz'\]/.test(buildJs));
check('the build REQUIRED list requires the agent container',
	/'image\/image-agent\.c6img\.gz'/.test(requiredBlock));
check('pages.yml requires the agent container in both gates',
	pagesYml.split('\n').filter((line) => /^\s+image\/image-agent\.c6img\.gz\s*\\?\s*$/.test(line)).length === 2);
/* The pin is read out of the builder and compared with the artifact on disk:
 * a regenerated container must be re-baselined deliberately, so a silent swap
 * can never be deployed. */
const pinBlock = (/'image\/image-agent\.c6img\.gz':\s*\{([\s\S]*?)\n  \}/.exec(buildJs) || [null, ''])[1];
const pinNum = (name) => {
	const m = new RegExp(name + ':\\s*(\\d+)').exec(pinBlock);
	return m ? Number(m[1]) : null;
};
const pinSha = (name) => {
	const m = new RegExp(name + ":\\s*'([0-9a-f]{64})'").exec(pinBlock);
	return m ? m[1] : null;
};
eq('the build pins the shipped gz size', pinNum('gzBytes'), agentGz.length);
eq('the build pins the shipped gz sha256', pinSha('gzSha256'), sha256(agentGz));
eq('the build pins the inflated container size', pinNum('expandedBytes'), raw.length);
eq('the build pins the inflated container sha256', pinSha('expandedSha256'), sha256(raw));
const pageJs = fs.readFileSync(path.join(PAGE, 'web', 'page.js'), 'utf8');
const workerJs = fs.readFileSync(path.join(PAGE, 'web', 'worker.js'), 'utf8');
check('index.html never names the opt-in agent container', !/image-agent/.test(pageHtml), '');
check('page.js / worker.js never fetch the opt-in agent container',
	!/image-agent/.test(pageJs) && !/image-agent/.test(workerJs), '');
/* Exactly one firmware container is configured, and it is the default one: the
 * opt-in container is reachable only through the ?firmware= query parameter. */
eq('index.html configures exactly one firmwareUrl',
	pageHtml.split('firmwareUrl:').length - 1, 1);

/* ---- report ------------------------------------------------------------ */
if (failures.length) {
	console.log('\nFAIL: page agent image (/2 container)');
	for (const line of failures) console.log('  - ' + line);
	process.exit(1);
}
console.log('\ncontainer: ' + AGENT_REL + ' ' + agentGz.length + ' B gz -> ' + raw.length +
	' B, ' + manifest.format + ', ' + manifest.entries.length + ' entries, ' +
	manifest.modules.length + ' module rows');
console.log('rows:      ' + manifest.modules.map((m) =>
	m.kind + ' ' + m.path + ' ' + m.bytes + ' B').join('; '));
console.log('agent:     lifted from /usr/local/bin/uya-agent ELF ' + agentRow.elfSha256.slice(0, 16) +
	'…, argv ' + JSON.stringify(agentRow.argv) + ', module sha256 ' + agentRow.sha256.slice(0, 16) + '…');
console.log('boot:      busybox --list ' + listRun.out.length + ' B (the default image\'s own output), ' +
	'then `uya-agent --version` -> ' + JSON.stringify(AGENT_LINE) + ' twice, RC=0');
console.log('node:      not lifted — ' + String(nodeRecord.refusal || '').slice(0, 110));
console.log('withheld:  ' + withheld.files + ' file(s) + ' + withheld.symlinks + ' symlink(s), ' +
	withheld.bytes + ' B (manifest.withheld.paths)');
console.log(checks + ' checks');
console.log('PASS: page agent image (/2 container)');
