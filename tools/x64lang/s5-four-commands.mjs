#!/usr/bin/env node
/**
 * s5-four-commands.mjs — §5 of docs/x64lang-s5-tcb-argv-plan.md as a runnable
 * gate: the image's own *dynamically linked* busybox through the direct backend
 * against the same image under Docker, command by command.
 *
 *   node tools/x64lang/s5-four-commands.mjs --native-only
 *   node tools/x64lang/s5-four-commands.mjs --self-test
 *   node tools/x64lang/s5-four-commands.mjs --guest build/parity/guest.wasm
 *   node tools/x64lang/s5-four-commands.mjs --dry-run [--json /tmp/fc.json]
 *
 * WHAT "BYTE-IDENTICAL" MEANS (§5.1)
 *   Same argv, same envp, same stdin, same rootfs: the bytes of stdout and
 *   stderr *merged in write order* are identical, and the exit code's low 8
 *   bits are identical.  No normalization, except the three fields §5.3
 *   excludes with a reason (see EXCLUSIONS below).  `/` is compared as a
 *   filesystem, so the native image must be the one the committed rootfs came
 *   from — that is checked, and a mismatch is loud (never a silent retarget).
 *
 *   THE ROOTFS PRECONDITION (§5.3.3) compares / top level + /etc/os-release +
 *   the /bin/busybox ELF (case 4's object) against
 *   web/x64-alpine/image/{manifest.json,image.bin}, on both legs.  A firmware
 *   built from the real image carries the entries the *container runtime*
 *   injects — `.dockerenv` and the three /etc bind mounts — and those are the
 *   only paths waived (INJECTED_ENTRIES, one measured reason each).  `.dockerenv`
 *   is the one that used to make such a firmware look "different": `ls -1 /`
 *   cannot show it (no -a), so the native probe never saw it while a firmware
 *   manifest lists every entry.  Every waived path is printed once per run and
 *   recorded in the JSON; everything else stays strict, so a different busybox,
 *   a different os-release or a different top level refuses (FAIL, not skip).
 *   `--firmware <path>` alone is enough to run that check (no --guest, no boot).
 *
 * THE FOUR CASES (§5.2)
 *   ls /   cat /etc/os-release   uname -a (field-wise)   busybox --list
 *
 * NATIVE LEG (green today, no guest, no toolchain)
 *   docker run --rm --network none --hostname alpine -t \
 *     -e PATH=/bin:/sbin:/usr/bin:/usr/sbin -e ENV=/etc/profile.d/c6os-curl.sh \
 *     <image> sh -c 'stty -F /dev/tty -opost rows 24 cols 80 || exit 98; exec "$@" 2>&1' \
 *       sh /bin/busybox <argv...>
 *
 *   `sh -c 'exec "$@" 2>&1'` is the repo's merge-in-container idiom
 *   (tools/parity/all-applets.mjs runNative): fd 2 is dup'd onto fd 1 *inside*
 *   the container, so the stream carries the program's own write order.
 *   Merging two host pipes instead would not preserve it.
 *
 *   WHY `-t` AND `stty`: the wasm channel's console IS a terminal -- the
 *   adapter installs the tty on fd 1/2 and the c6os kernel answers TCGETS for
 *   it, so isatty(1) is true and busybox ls prints colour and uses the 80x24
 *   window (measured: alpine's `ls /` over a pty emits ESC[1;34m…, over a pipe
 *   it does not).  Comparing a tty guest against a pipe container would compare
 *   two different environments -- a §5.3 *precondition* failure, not a lift
 *   failure -- so both sides are pinned to the same fd kinds: a pty, 80x24, and
 *   OPOST off (the container's pty defaults to ONLCR and would turn every `\n`
 *   into `\r\n`, which the guest console does not do).  `-t` alone gives fd
 *   0/1/2 = /dev/pts/0, matching the guest console; `|| exit 98` makes a pty
 *   that cannot be pinned an environment error instead of a silent byte diff.
 *   When the adapter grows a "stdout is a pipe" option (the fd-0 `stdin` pipe
 *   already exists), this pinning can be dropped and §5.1's literal pipe line
 *   used instead; today it is the only way `ls /` is comparable at all.
 *
 *   The docker CLI adds HOSTNAME and HOME beyond the two `-e` entries; none of
 *   the four commands reads either (nodename comes from uname(2), not
 *   $HOSTNAME).  --hostname alpine is what makes `-n` deterministic.
 *
 * WASM LEG
 *   It boots the artifact through the existing machinery — the same
 *   createRuntime + ImageFs + parseFirmwareContainerAny the page and
 *   tools/parity/all-applets.mjs use — per case, with the spec's argv/envp
 *   rewritten by the adapter's directProcessImage (§4.6), so all four commands
 *   share *one* artifact once a liftable one exists.
 *
 *   `--firmware` accepts either container version.  A `/1` file is exactly the
 *   rootfs it always was.  A `/2` file (what tools/x64-docker-guest.mjs writes
 *   for a dynamic image) is parsed with parseFirmwareContainerAny(), whose
 *   `entries` are the guest rootfs and whose `modules[]` rows — plus the Map of
 *   `.c6wasm` bytes parseFirmwareContainerV2() returns — become the adapter's
 *   module store through the page's own createModuleStore(input), passed to
 *   createRuntime({moduleStore}).  That is the Worker's only module path
 *   (worker.js -> createModuleStore -> __x64_host_load_module); there is no
 *   second loader here.  A `/1` image, or the committed rootfs, has no rows
 *   and boots with moduleStore null, exactly as before.
 *
 *   It does NOT go through `all-applets.mjs --wasm-case`: that channel adds
 *   `/work` and `/fixture` to the firmware manifest unconditionally, so `ls /`
 *   would compare two different filesystems — precisely what §5.3.3 forbids.
 *   The channel's own spec fields are still the model (`tree: []` here, no
 *   fixture tree, cwd `/`).
 *
 *   The artifact is `--guest <wasm>` and nothing is rebuilt: no x64lang, no
 *   wasm-ld, no network, no docker.  A guest that traps is reported as one
 *   BLOCKED line that names the lift-side cause, **derived from the trap text
 *   itself**: the refusal line already carries the address and the bytes
 *   (`0x… [d9 fd] x87 unsupported by the direct backend`), and the mnemonic is
 *   derived from those bytes (the `d9 f0..ff` group), so the line never pins an
 *   address/bytes/insn triple — the x87 wall moves as slices land (fpatan ->
 *   frndint -> fscale today, plan §0), and a pinned triple would have rotted
 *   twice already.  A *rootfs* precondition failure is different: §5.3.3 makes
 *   it FAILED, so the cases are FAIL with that one reason (never a skip, never
 *   a byte diff).
 *
 * EXCLUSIONS (§5.3, each with its reason)
 *   uname-a: nodename/release/version.  A container runtime injects the host's
 *   hostname/kernel release/version, and c6os's utsname is not that source;
 *   setting the wasm side to the host values would build the comparison on the
 *   host (and is why the existing corpus only uses `uname -s`).  Compared
 *   instead: sysname and the tail machine/os fields, byte-for-byte, plus the
 *   one-line shape.  `version` is the only busybox `-a` field that contains
 *   spaces, so the excluded region is anchored structurally, not by token
 *   index: [sysname] [nodename] [release] [version...] [machine] [os]
 *   (alpine:3.22 prints `Linux alpine <release> <version...> x86_64 Linux`; the
 *   native leg prints the real line every run, so a format change is visible).
 *
 * ARBITRARY COMMANDS (--argv, --label)
 *   The four §5.2 cases are the default, not the only thing the gate can run:
 *   each `--argv <a,b,c>` adds one case, in the order given, and that case's
 *   argv vector is exactly what both legs run — the container gets it after
 *   /bin/busybox (dockerArgv) and the guest gets ['/bin/busybox', ...argv]
 *   (runWasmCase), so there is no second mapping that could diverge.  This is
 *   how the *goal's* four commands (echo hello / --list / sh -c 'echo hi' /
 *   df -h) become expressible with the same instrument:
 *
 *     node tools/x64lang/s5-four-commands.mjs --guest G --firmware F \
 *       --image alpine:3.22 --argv busybox,echo,hello --label 'echo hello'
 *
 *   QUOTING: the value is split on `,` and every segment is used verbatim —
 *   spaces included, no trimming, no unescaping.  An argument that itself
 *   contains a space therefore survives by quoting the *whole value* for the
 *   shell: `--argv 'busybox,sh,-c,echo hi'` is the four-element vector
 *   ['busybox', 'sh', '-c', 'echo hi'] — `sh` and `-c` are separate elements
 *   and `echo hi` is *one* element, which is what execve sees on both legs.
 *   A `,` always separates, so an argument that itself contains a comma cannot
 *   be spelled this way (neither §5.2's four nor the goal's four needs one).
 *   An empty segment (`--argv a,,b`, a trailing comma, an empty value) is
 *   refused by name with its index instead of being dropped: an empty vector
 *   element would change the argv both legs receive, and silently skipping it
 *   would compare something other than what was asked for.
 *
 *   --label names the row (default: the argv joined with single spaces, which
 *   is ambiguous for `sh -c,echo hi`, so a label is worth giving).  It attaches
 *   to the --argv immediately before it; a --label with no --argv, a second
 *   --label for the same --argv, or an empty --label is a usage error.  Ids are
 *   argv-1..argv-n and --label never changes the id, so a row stays addressable
 *   the same way in the table and in --json.
 *
 *   With no --argv the run is *exactly* the four §5.2 cases — same vectors,
 *   same ids, same commands, same table — so the default is not a mode, it is
 *   the unchanged default.  An explicit case is compared on raw merged bytes
 *   (compare=bytes): the §5.3.1 field exclusion stays tied to the plan's
 *   `uname -a` row, so `--argv uname,-a` is the literal comparison and will
 *   FAIL on the fields the container runtime injects.  That is the exclusion's
 *   whole point, and it is not re-attached by matching on command text.
 *
 *   An explicit case that cannot be run natively — docker's own refusal (125/
 *   126/127 *with* a diagnostic on docker's stderr) or a timeout — makes that
 *   row BLOCKED with the reason, never a skip and never a PASS.  A program that
 *   exits 125/126/127 itself (docker's stderr empty: busybox "applet not
 *   found" is the common one) is a real result and is compared normally, so the
 *   two are told apart by where the diagnostic came from, not by the code.  The
 *   default four keep today's environment-error path for docker's refusals,
 *   because for them a refusal can only be the comparison environment itself.
 *
 * FLAGS
 *   --self-test       prove the comparison and the rootfs guard without any
 *                     guest: 22 synthetic (native, wasm) pairs + structural
 *                     checks (the identity rules, the `/2` module store, the
 *                     blocker classifier and the --argv parsing/ordering
 *                     rules), each naming its rule.  The count is printed, not
 *                     hard-coded here.
 *   --native-only     run the docker leg only (the four §5.2 commands, or the
 *                     --argv set), with no guest.
 *   --guest <wasm>    the direct artifact for the wasm leg.
 *   --firmware <c>    optional packed rootfs; `/1` or `/2`, either container
 *                     version (default is the committed rootfs
 *                     web/x64-alpine/image/).  Given alone it runs the
 *                     rootfs-identity check and nothing else (no boot), which
 *                     is how a firmware is validated before an artifact exists.
 *                     Build a `/1` with
 *                     `node tools/x64-docker-image.mjs alpine:3.22 --no-pull`,
 *                     a `/2` (rootfs + modules[]) with
 *                     `node tools/x64-docker-guest.mjs --firmware <out>`.
 *   --image <ref>     override the native image (default: the committed one).
 *   --json <file>     deterministic document (no timestamps, no temp paths).
 *   --dry-run         print the plan; touches no docker and no guest.
 *   --timeout-ms <n>  per case, both legs (default 60000).
 *   --full-output     print every case's merged bytes (default cap 1200 B).
 *   --verbose         print each docker / guest step.
 *   --argv <a,b,c>    add one case: the argv after /bin/busybox, comma
 *                     separated and verbatim (repeatable, accumulates in
 *                     order; see ARBITRARY COMMANDS above).  With no --argv
 *                     the four §5.2 cases run unchanged.
 *   --label <name>    how the preceding --argv case appears in the table
 *                     (default: the argv joined with spaces).
 *
 * EXIT CODES
 *   0 every case PASS; 1 any FAIL or BLOCKED;
 *   2 usage or environment error (no docker, no such image, no kernel wasm).
 *   A missing docker is an environment error, never a FAIL of the guest.
 *
 * Pure Node ESM, no dependencies.  Docker is required by the native leg only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const TOOL = 's5-four-commands';
const SCHEMA = 1;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const BASE = path.join(REPO, 'web', 'x64-alpine');
const IMAGE_DIR = path.join(BASE, 'image');
const C6OS_WASM = path.join(BASE, 'c6os', 'build', 'wasm-load', 'c6os.wasm');
const DEFINITION_DOC = 'docs/x64lang-s5-tcb-argv-plan.md';

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

/* §5.1: exactly the two envp entries the adapter's DEFAULT_ENVP carries
 * (web/x64-alpine/web/adapter.mjs:171).  One more or one less can change the
 * output, so the native leg copies them and nothing else is added. */
export const ENVP = [
	'PATH=/bin:/sbin:/usr/bin:/usr/sbin',
	'ENV=/etc/profile.d/c6os-curl.sh',
];

/* §5.2, in order.  `compare: 'uname-fields'` is the only case with excluded
 * fields; every other case is the raw merged byte stream. */
export const CASES = [
	{ id: 'ls-root', command: 'ls /', argv: ['ls', '/'], compare: 'bytes' },
	{ id: 'cat-os-release', command: 'cat /etc/os-release', argv: ['cat', '/etc/os-release'], compare: 'bytes' },
	{ id: 'uname-a', command: 'uname -a', argv: ['uname', '-a'], compare: 'uname-fields' },
	{ id: 'busybox-list', command: 'busybox --list', argv: ['busybox', '--list'], compare: 'bytes' },
];

/* ------------------------------------------------------------------------ *
 * --argv: one case per flag, parsed here so the rule lives in one place and
 * --self-test can exercise it without a docker daemon or a guest.
 *
 *   value       segments (verbatim, `,` separates, no trimming/escaping)
 *   ls,/        ['ls', '/']
 *   busybox,sh,-c,echo hi            ['busybox', 'sh', '-c', 'echo hi']
 *
 * The split is deliberately the whole contract: the shell is what groups the
 * spaced argument (quote the value: --argv 'busybox,sh,-c,echo hi'), so a
 * second, hidden rule here (trimming, backslash escapes) would make what the
 * container and the guest receive differ from what was written.  An empty
 * segment is refused by name and index: dropping it would silently change the
 * argv on both legs, and keeping it (an empty string element) is not what
 * `a,,b` means to a reader, so neither is guessed.
 * ------------------------------------------------------------------------ */
export function splitArgvFlag(value) {
	const text = String(value);
	const parts = text.split(',');
	const empty = parts.indexOf('');
	if (empty >= 0) {
		throw new Fail(`--argv ${JSON.stringify(text)} has an empty segment at index ` +
			`${empty} (${parts.length} segment(s), split on ','): every segment becomes one ` +
			`argv element verbatim, and an empty element would change the argv both legs run; ` +
			`nothing was run\n${USAGE}`);
	}
	return parts;
}

/** The case set this run uses: the plan's four, byte for byte, when no
 * `--argv` was given; otherwise exactly the explicit cases in the order the
 * flags appeared.  Explicit rows are `compare: 'bytes'` — the §5.3.1 uname
 * exclusion belongs to the plan's own row, not to a command name that happens
 * to look like it. */
export function resolveCases(opts) {
	const flags = (opts && opts.argvFlags) || [];
	if (flags.length === 0) return CASES.slice();
	return flags.map((f, i) => ({
		id: `argv-${i + 1}`,
		command: f.label === null || f.label === undefined ? f.argv.join(' ') : String(f.label),
		argv: f.argv.slice(),
		compare: 'bytes',
		explicit: true,
	}));
}

/* §5.3.1, with the reason that makes the exclusion legitimate. */
export const EXCLUSIONS = [{
	case: 'uname-a',
	fields: ['nodename', 'release', 'version'],
	reason: 'the container runtime injects the host hostname/kernel release/version ' +
		'and c6os\'s utsname is not that source; comparing those would build the ' +
		'comparison on the host (§5.3.1)',
}];

/* The image the committed rootfs came from is a *fact in the repo*, not a tag
 * we trust: web/x64-alpine/image/manifest.json says which minirootfs it is, and
 * the native leg verifies the chosen image against that manifest's own bytes
 * (top-level `/` and /etc/os-release).  alpine:3.22 is that image.  The bundle
 * image is listed second so a machine that has only that one gets a *loud*
 * refusal with the reason instead of a silent retarget. */
export const IMAGE_CANDIDATES = ['alpine:3.22', 'c6os-wasm-tty:alpine3.22-20261203'];

/* Named for the "no artifact yet" line: there is no trap text to read, so this
 * line names the *place* (libc's x87 long-double bodies, plan §0) and who owns
 * it, and deliberately no address/bytes/insn.  Whenever a real artifact exists
 * the blocker comes from classifyBlocker() instead, derived from the lifter's
 * own line — a pinned triple rots as slices land, and it already has. */
const NO_ARTIFACT_LINE =
	`this artifact cannot run yet: the lifter still refuses the image's dynamic ` +
	`busybox inside libc's x87 long-double bodies (${DEFINITION_DOC} §0), and the ` +
	`next x87 slice owns it (S5a–S5e, §4.1–§4.5); pass --guest <wasm> once a ` +
	`liftable artifact exists`;

/* §0 x87 `d9` group (D9 /2, modrm byte 0xf0..0xff): the mnemonic belongs to the
 * *bytes*, which is an ISA fact, not to a site in this image.  The lifter's
 * refusal line is `0x… [d9 fd] x87 unsupported by the direct backend`, so the
 * address and the bytes are already there; this table only turns them into a
 * name.  Never add a pinned address here. */
const X87_D9_NAMES = {
	0xf0: 'f2xm1', 0xf1: 'fyl2x', 0xf2: 'fptan', 0xf3: 'fpatan',
	0xf4: 'fxtract', 0xf5: 'fprem1', 0xf6: 'fdecstp', 0xf7: 'fincstp',
	0xf8: 'fprem', 0xf9: 'fyl2xp1', 0xfa: 'fsqrt', 0xfb: 'fsincos',
	0xfc: 'frndint', 0xfd: 'fscale', 0xfe: 'fsin', 0xff: 'fcos',
};

/* Names the lifter may spell out itself; used only when the bytes do not name a
 * `d9` group member (e.g. a register-form opcode). */
const X87_MNEMONICS = ['f2xm1', 'fyl2xp1', 'fyl2x', 'fpatan', 'fptan', 'fsincos',
	'fsqrt', 'fscale', 'frndint', 'fprem1', 'fprem', 'fxtract', 'fdecstp',
	'fincstp', 'fsin', 'fcos'];

const USAGE =
	`usage: node tools/x64lang/s5-four-commands.mjs [--self-test | --native-only] [--guest <wasm>]\n` +
	`         [--firmware <container>] [--image <ref>] [--json <file>] [--dry-run]\n` +
	`         [--timeout-ms <n>] [--full-output] [--verbose]\n` +
	`         [--argv <a,b,c> [--label <name>]]...  (default: the §5.2 four)\n`;

/** A failure that ends the run with a one-line diagnostic (exit 2). */
class Fail extends Error {
	constructor(message, code = EXIT_USAGE) {
		super(message);
		this.code = code;
	}
}

/* ------------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------------ */
export function parseArgs(argv) {
	const opts = {
		selfTest: false,
		nativeOnly: false,
		guest: null,
		firmware: null,
		image: null,
		json: null,
		dryRun: false,
		timeoutMs: 60000,
		fullOutput: false,
		verbose: false,
		/* Each --argv appends one case: { argv, label }.  Empty means "the
		 * plan's four", i.e. resolveCases() returns CASES unchanged. */
		argvFlags: [],
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const need = () => {
			if (i + 1 >= argv.length) throw new Fail(`${a} needs a value\n${USAGE}`);
			i += 1;
			return argv[i];
		};
		switch (a) {
			case '--self-test': opts.selfTest = true; break;
			case '--native-only': opts.nativeOnly = true; break;
			case '--guest': opts.guest = path.resolve(need()); break;
			case '--firmware': opts.firmware = path.resolve(need()); break;
			case '--image': opts.image = need(); break;
			case '--json': opts.json = path.resolve(need()); break;
			case '--dry-run': opts.dryRun = true; break;
			case '--timeout-ms': {
				const n = Number(need());
				if (!Number.isFinite(n) || n <= 0) throw new Fail(`--timeout-ms needs a positive number\n${USAGE}`);
				opts.timeoutMs = Math.floor(n);
				break;
			}
			case '--full-output': opts.fullOutput = true; break;
			case '--verbose': opts.verbose = true; break;
			case '--argv': {
				/* Split now, so a malformed vector fails at the flag that
				 * carried it (with its index), not after docker has run. */
				opts.argvFlags.push({ argv: splitArgvFlag(need()), label: null });
				break;
			}
			case '--label': {
				const name = need();
				const last = opts.argvFlags[opts.argvFlags.length - 1];
				if (!last) {
					throw new Fail(`--label ${JSON.stringify(name)} must follow the --argv it ` +
						`names (there is no --argv yet; the default §5.2 rows need no label)\n${USAGE}`);
				}
				if (last.label !== null) {
					throw new Fail(`--label ${JSON.stringify(name)}: the preceding --argv already ` +
						`has the label ${JSON.stringify(last.label)}; one label per --argv\n${USAGE}`);
				}
				if (name === '') throw new Fail(`--label needs a non-empty name\n${USAGE}`);
				last.label = name;
				break;
			}
			case '-h': case '--help': opts.help = true; break;
			default: throw new Fail(`unknown argument ${a}\n${USAGE}`);
		}
	}
	if (opts.selfTest && opts.nativeOnly) throw new Fail(`--self-test and --native-only are exclusive\n${USAGE}`);
	return opts;
}

/* ------------------------------------------------------------------------ *
 * The capture model: write-ordered chunks, tagged with the fd that produced
 * them.  Both real legs hand over one 'merged' chunk (docker merges inside the
 * container, the guest console is a single byte channel), and the comparison
 * is over the concatenation in write order -- never per-fd concatenation.  The
 * tag exists so --self-test can pin exactly that: a pair whose per-fd bytes are
 * identical but whose writes interleave differently must FAIL.
 * ------------------------------------------------------------------------ */
export function capture(events, rc) {
	return {
		events: events.map((e) => ({ fd: e.fd, b64: Buffer.from(e.bytes).toString('base64') })),
		rc: rc === undefined || rc === null ? null : rc,
	};
}

/** One write-ordered chunk, as the real legs produce it. */
export function captureOf(bytes, rc) {
	return capture([{ fd: 'merged', bytes }], rc);
}

export function mergedOf(cap) {
	const parts = (cap && cap.events) || [];
	return Buffer.concat(parts.map((e) => Buffer.from(e.b64, 'base64')));
}

/** Per-fd concatenation.  Not the comparison object; --self-test uses it to
 * *prove* that a write-order swap changes nothing per fd yet changes the
 * verdict. */
export function perFdOf(cap) {
	const out = [];
	const err = [];
	for (const e of (cap && cap.events) || []) {
		const bytes = Buffer.from(e.b64, 'base64');
		if (e.fd === 2) err.push(bytes);
		else out.push(bytes);
	}
	return { out: Buffer.concat(out), err: Buffer.concat(err) };
}

export function normRc(rc) {
	if (rc === null || rc === undefined) return null;
	const n = Number(rc);
	return Number.isFinite(n) ? n & 0xff : null;
}

function firstDiff(a, b) {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
	return n === a.length && n === b.length ? -1 : n;
}

function hexWindow(buf, offset, radius = 12) {
	const start = Math.max(0, offset - radius);
	const end = Math.min(buf.length, offset + radius);
	return [...buf.subarray(start, end)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
}

export function sha256(buf) {
	return createHash('sha256').update(buf).digest('hex');
}

/* ------------------------------------------------------------------------ *
 * §5.3.1: uname -a, field-wise with three excluded fields.
 *
 * busybox `uname -a` prints one line:  sysname nodename release version...
 * machine os.  `version` is the only field that contains spaces (alpine:3.22:
 * `#25.01.01.11 SMP PREEMPT_DYNAMIC Wed Jan 14 15:36:12 CST 2026`), so the
 * excluded region cannot be identified by a fixed token index -- it is the
 * span between the release and the tail.  The anchors compared byte-for-byte
 * are therefore sysname (first field) and machine/os (last two), plus the
 * one-line shape; nodename/release/version are recorded but never compared.
 * ------------------------------------------------------------------------ */
const UNAME_MIN_FIELDS = 6;   /* sysname nodename release version machine os */

export function splitUnameFields(buf) {
	const text = buf.toString('utf8');
	if (!text.endsWith('\n')) return { ok: false, why: 'not newline-terminated' };
	const body = text.slice(0, -1);
	if (body.includes('\n')) return { ok: false, why: `${body.split('\n').length} lines, uname prints one` };
	const fields = body.split(/[ \t]+/).filter(Boolean);
	if (fields.length < UNAME_MIN_FIELDS) {
		return { ok: false, why: `${fields.length} fields, expected at least ${UNAME_MIN_FIELDS}` };
	}
	return { ok: true, fields };
}

export function compareUnameFields(nativeBuf, wasmBuf) {
	const a = splitUnameFields(nativeBuf);
	if (!a.ok) return { ok: false, detail: 'native uname shape: ' + a.why, mismatches: [] };
	const b = splitUnameFields(wasmBuf);
	if (!b.ok) return { ok: false, detail: 'wasm uname shape: ' + b.why, mismatches: [] };
	const mismatches = [];
	const cmp = (field, x, y) => { if (x !== y) mismatches.push({ field, native: x, wasm: y }); };
	cmp('sysname', a.fields[0], b.fields[0]);
	cmp('machine', a.fields[a.fields.length - 2], b.fields[b.fields.length - 2]);
	cmp('os', a.fields[a.fields.length - 1], b.fields[b.fields.length - 1]);
	const excluded = {
		nodename: [a.fields[1], b.fields[1]],
		release: [a.fields[2], b.fields[2]],
		version: [a.fields.slice(3, -2).join(' '), b.fields.slice(3, -2).join(' ')],
	};
	if (mismatches.length) {
		return {
			ok: false,
			detail: mismatches.map((m) => `${m.field} ${JSON.stringify(m.native)} vs ${JSON.stringify(m.wasm)}`).join('; '),
			mismatches,
			excluded,
		};
	}
	return {
		ok: true,
		detail: `sysname ${JSON.stringify(a.fields[0])}, machine ${JSON.stringify(a.fields[a.fields.length - 2])}, ` +
			`os ${JSON.stringify(a.fields[a.fields.length - 1])} identical; ` +
			`excluded nodename ${JSON.stringify(excluded.nodename[0])}/${JSON.stringify(excluded.nodename[1])}, ` +
			`release+version differ (${excluded.version[0].split(' ').length}/` +
			`${excluded.version[1].split(' ').length} version tokens)`,
		mismatches: [],
		excluded,
	};
}

/* A FAIL that is *artifact identity* rather than lift behaviour gets one
 * factual line, so a red gate is diagnosable without reading two hex dumps.
 * This is a diagnosis, never a normalization: the verdict stays FAIL. */
export function diagnoseArtifact(caseDef, judged, nativeBytes, wasmBytes) {
	if (judged.verdict === 'PASS') return null;
	if (caseDef.id === 'busybox-list') {
		const a = lineCount(nativeBytes);
		const b = lineCount(wasmBytes);
		if (a !== b) {
			return `applet table: ${b} entries (wasm) vs ${a} (native) — this artifact is not the ` +
				`image's own busybox ELF, and §5.2 case 4 accepts only that ELF`;
		}
	}
	if (caseDef.id === 'uname-a') {
		const fields = judged.checks.find((c) => c.rule === 'uname-fields');
		const u = fields ? compareUnameFields(nativeBytes, wasmBytes) : null;
		if (u && u.mismatches.length === 1 && u.mismatches[0].field === 'os') {
			return `the os field is busybox's -o build-time constant (the uClibc build prints ` +
				`"GNU/Linux", Alpine's musl build prints "Linux"), not a utsname field — this ` +
				`artifact is a different busybox build`;
		}
		const sysname = u && u.mismatches.find((m) => m.field === 'sysname');
		if (sysname) {
			return `sysname differs: ${JSON.stringify(sysname.native)} vs ` +
				`${JSON.stringify(sysname.wasm)} — a different uname(2) source`;
		}
	}
	return null;
}

/* ------------------------------------------------------------------------ *
 * The judge: the one comparison both legs and --self-test go through.
 * ------------------------------------------------------------------------ */
export function judge(caseDef, native, wasm) {
	const nativeBytes = mergedOf(native);
	const wasmBytes = mergedOf(wasm);
	const nativeRc = normRc(native.rc);
	const wasmRc = normRc(wasm.rc);

	const exitOk = nativeRc !== null && wasmRc !== null && nativeRc === wasmRc;
	const byteOk = nativeBytes.length === wasmBytes.length &&
		Buffer.compare(nativeBytes, wasmBytes) === 0;
	const checks = [
		{
			rule: 'exit-code',
			ok: exitOk,
			detail: exitOk ? `both exit ${nativeRc}` : `native exit ${nativeRc} vs wasm exit ${wasmRc}`,
		},
		{
			rule: 'merged-write-order',
			ok: byteOk,
			detail: byteOk
				? `${nativeBytes.length} B identical`
				: `${describeByteDiff(nativeBytes, wasmBytes)}`,
		},
	];

	let uname = null;
	if (caseDef.compare === 'uname-fields') {
		uname = compareUnameFields(nativeBytes, wasmBytes);
		checks.push({ rule: 'uname-fields', ok: uname.ok, detail: uname.detail });
	}

	const excludedRescue = !byteOk && !!(uname && uname.ok);
	const ok = exitOk && (byteOk || excludedRescue);
	return {
		verdict: ok ? 'PASS' : 'FAIL',
		checks,
		viaExclusion: excludedRescue,
		note: excludedRescue
			? 'PASS via §5.3.1: the merged bytes differ only in the excluded fields'
			: null,
	};
}

function describeByteDiff(a, b) {
	const at = firstDiff(a, b);
	if (at < 0) return `${a.length} B identical`;
	const where = `first difference at byte ${at}`;
	const window = `native @${at}: ${hexWindow(a, at)} | wasm @${at}: ${hexWindow(b, at)}`;
	return a.length !== b.length ? `${where}; lengths ${a.length} B (native) vs ${b.length} B (wasm); ${window}` : `${where}; ${window}`;
}

/* ------------------------------------------------------------------------ *
 * --self-test: the comparison logic, with no guest and no docker.
 *
 * 4 commands x {identical, stdout-byte, stderr-byte, write-order-swap,
 * exit-code} + 2 uname-only cases (excluded fields differ -> PASS, a
 * non-excluded field differs -> FAIL) = 22 synthetic pairs.  Each pair is also
 * *constructed* to exercise exactly one rule: a one-byte stdout case really
 * differs by one byte on fd 1, and the order-swap pair really has identical
 * per-fd bytes with only the interleaving changed.
 * ------------------------------------------------------------------------ */
const LS_ROOT_TEXT = 'bin\ndev\netc\nhome\nlib\nmedia\nmnt\nopt\nproc\nroot\nrun\nsbin\nsrv\nsys\ntmp\nusr\nvar\n';
const OS_RELEASE_TEXT = 'NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.22.8\n' +
	'PRETTY_NAME="Alpine Linux v3.22"\nHOME_URL="https://alpinelinux.org/"\n' +
	'BUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"\n';
const UNAME_NATIVE_TEXT = 'Linux alpine 6.12.0-alpine #1-Alpine SMP PREEMPT_DYNAMIC ' +
	'Wed Jan 14 15:36:12 CST 2026 x86_64 Linux\n';
const UNAME_WASM_TEXT = 'Linux c6os 0.6.0-c6os #1 c6os SMP PREEMPT_DYNAMIC ' +
	'Wed Jan 14 15:36:12 UTC 2026 x86_64 Linux\n';
const APPLET_LIST_TEXT = '[\n[[\nacpid\naddgroup\nadduser\nash\nawk\nbase64\nbasename\nbbconfig\nbeep\nblkdiscard\n';

const SELF_BASELINE = {
	'ls-root': LS_ROOT_TEXT,
	'cat-os-release': OS_RELEASE_TEXT,
	'uname-a': UNAME_NATIVE_TEXT,
	'busybox-list': APPLET_LIST_TEXT,
};

function flip(buf, index) {
	const out = Buffer.from(buf);
	out[index] ^= 0x20;   /* case-fold one byte: always exactly one byte */
	return out;
}

function indexOfByte(buf, text, from = 0) {
	const at = buf.indexOf(Buffer.from(text), from);
	if (at < 0) throw new Fail(`self-test: ${JSON.stringify(text)} not found in the synthetic base`);
	return at;
}

function expectOneByteDiff(label, a, b) {
	const n = Math.min(a.length, b.length);
	let diffs = 0;
	for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) diffs += 1;
	if (a.length !== b.length) diffs += Math.abs(a.length - b.length);
	if (diffs !== 1) throw new Fail(`self-test: ${label} must differ by exactly one byte (differs by ${diffs})`);
}

/** The 22 synthetic pairs, each with the rule it exercises and its expected
 * verdict.  Building the pairs is also a check: a mis-constructed case throws
 * instead of quietly testing something else. */
/* The rootfs precondition, proven offline: synthetic views only, no docker and
 * no guest.  These are the checks that pin the `.dockerenv` fix -- a firmware
 * derived from the real image differs exactly in the runtime-injected entries,
 * and must pass, while a genuinely different filesystem must still fail. */
const IDENTITY_TOP = ['bin', 'dev', 'etc', 'home', 'lib', 'media', 'mnt', 'opt',
	'proc', 'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var'];
const IDENTITY_BB = Buffer.from('synthetic busybox ELF payload for the identity self-test\n', 'utf8');

function syntheticRootfs(spec) {
	const entries = [];
	const chunks = [];
	let off = 0;
	for (const name of spec.top || []) entries.push({ path: '/' + name, kind: 'dir' });
	for (const [p, data] of Object.entries(spec.files || {})) {
		const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
		entries.push({ path: p, kind: 'file', offset: off, bytes: bytes.length });
		chunks.push(bytes);
		off += bytes.length;
	}
	for (const [p, target] of Object.entries(spec.symlinks || {})) {
		entries.push({ path: p, kind: 'symlink', target });
	}
	return rootfsView({ format: 'c6os-x64-alpine-image/1', entries }, Buffer.concat(chunks));
}

function identityBase() {
	return syntheticRootfs({
		top: IDENTITY_TOP.slice(),
		files: {
			'/usr/lib/os-release': OS_RELEASE_TEXT,
			'/bin/busybox': IDENTITY_BB,
			'/etc/hostname': 'c6os-linux\n',
			'/etc/hosts': '127.0.0.1\tlocalhost\n',
		},
		symlinks: { '/etc/os-release': '../usr/lib/os-release' },
	});
}

export function selfTestIdentity() {
	const checks = [];
	const say = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });
	const committedView = viewFromRootfs(identityBase());
	const judgeIdentity = (image, label) => checkRootfsIdentity(committedView, viewFromRootfs(image), label);

	/* 1. the same rootfs is OK, and the ignored list is the documented one. */
	const same = judgeIdentity(identityBase(), 'same');
	say('same rootfs -> OK (and the ignored list is the documented set)',
		same.ok && same.problems.length === 0 && same.ignored.length === INJECTED_ENTRIES.length,
		`ok=${same.ok} problems=${JSON.stringify(same.problems)} ignored=${same.ignored.length}`);

	/* 2. only the runtime-injected entries differ (this is a firmware built by
	 * tools/x64-docker-image.mjs from the real image): still OK, and every
	 * difference is recorded so it is visible, not silent. */
	const injectedOnly = syntheticRootfs({
		top: IDENTITY_TOP.slice(),
		files: {
			'/usr/lib/os-release': OS_RELEASE_TEXT,
			'/bin/busybox': IDENTITY_BB,
			'/.dockerenv': '',
			'/etc/hostname': '',
			'/etc/hosts': '',
			'/etc/resolv.conf': '',
		},
		symlinks: { '/etc/os-release': '../usr/lib/os-release' },
	});
	const injected = judgeIdentity(injectedOnly, 'injected-only');
	say('runtime-injected entries only (.dockerenv + 3 /etc mounts) -> OK, all four recorded as waived',
		injected.ok && injected.problems.length === 0 &&
		injected.ignored.filter((e) => e.differs).length === INJECTED_ENTRIES.length,
		`ok=${injected.ok} waived=${injected.ignored.filter((e) => e.differs)
			.map((e) => e.path).join(',') || 'none'}`);

	/* 3. a genuinely different top level (the busybox fixture rootfs) -> FAIL. */
	const noLib = syntheticRootfs({
		top: IDENTITY_TOP.filter((n) => n !== 'lib' && n !== 'media'),
		files: {
			'/usr/lib/os-release': OS_RELEASE_TEXT,
			'/bin/busybox': IDENTITY_BB,
		},
		symlinks: { '/etc/os-release': '../usr/lib/os-release' },
	});
	const missing = judgeIdentity(noLib, 'missing-top');
	say('a different top level (missing lib/media) -> refused, named',
		!missing.ok && /missing .*lib/.test(missing.problems.join(' ')),
		missing.problems.join('; ') || 'no problem reported');

	/* 4. a different /etc/os-release -> FAIL. */
	const otherOs = syntheticRootfs({
		top: IDENTITY_TOP.slice(),
		files: {
			'/usr/lib/os-release': 'NAME="not alpine"\n',
			'/bin/busybox': IDENTITY_BB,
		},
		symlinks: { '/etc/os-release': '../usr/lib/os-release' },
	});
	const osDiff = judgeIdentity(otherOs, 'other-os-release');
	say('a different /etc/os-release -> refused',
		!osDiff.ok && /\/etc\/os-release differs/.test(osDiff.problems.join(' ')),
		osDiff.problems.join('; ') || 'no problem reported');

	/* 5. a different busybox ELF -> FAIL (case 4 must run the image's own). */
	const otherBb = syntheticRootfs({
		top: IDENTITY_TOP.slice(),
		files: {
			'/usr/lib/os-release': OS_RELEASE_TEXT,
			'/bin/busybox': Buffer.from('a different busybox build\n', 'utf8'),
		},
		symlinks: { '/etc/os-release': '../usr/lib/os-release' },
	});
	const bbDiff = judgeIdentity(otherBb, 'other-busybox');
	say('a different /bin/busybox -> refused (case 4 accepts only the image\'s ELF)',
		!bbDiff.ok && /\/bin\/busybox differs/.test(bbDiff.problems.join(' ')),
		bbDiff.problems.join('; ') || 'no problem reported');

	/* 6. every waived path is documented, with a reason, once. */
	say('every ignored path is documented with its reason',
		INJECTED_ENTRIES.length >= 4 &&
		INJECTED_ENTRIES.every((e) => e.path && typeof e.reason === 'string' && e.reason.length > 60 &&
			typeof e.short === 'string' && e.short.length > 20),
		INJECTED_ENTRIES.map((e) => e.path).join(', '));

	return checks;
}

export function selfTestCases() {
	const structural = [];
	const cases = [];
	const say = (ok, label) => structural.push({ ok: !!ok, label });

	/* Structure of the definition itself. */
	say(CASES.length === 4, 'four cases in §5.2 order');
	say(JSON.stringify(CASES.map((c) => c.argv)) ===
		JSON.stringify([['ls', '/'], ['cat', '/etc/os-release'], ['uname', '-a'], ['busybox', '--list']]),
		'the four argv vectors are §5.2\'s');
	say(ENVP.length === 2 && ENVP[0] === 'PATH=/bin:/sbin:/usr/bin:/usr/sbin' &&
		ENVP[1] === 'ENV=/etc/profile.d/c6os-curl.sh',
		'envp is exactly adapter DEFAULT_ENVP (2 entries)');
	say(EXCLUSIONS.length === 1 && EXCLUSIONS[0].case === 'uname-a' &&
		JSON.stringify(EXCLUSIONS[0].fields) === JSON.stringify(['nodename', 'release', 'version']) &&
		typeof EXCLUSIONS[0].reason === 'string' && EXCLUSIONS[0].reason.length > 40,
		'the three exclusions are named and carry a reason');

	/* --argv, offline: the case set is the plan's four *unchanged* when nothing
	 * is passed, and exactly the explicit rows (in flag order) otherwise.  This
	 * is the property the default relies on, so it is asserted rather than
	 * assumed. */
	say(JSON.stringify(resolveCases({ argvFlags: [] })) === JSON.stringify(CASES) &&
		resolveCases({}).length === 4,
		'no --argv -> exactly the §5.2 four, byte for byte (ids, commands, vectors, compare)');

	/* Quoting: the comma splits, spaces inside a segment survive verbatim --
	 * `busybox,sh,-c,echo hi` is four elements, `echo hi` being the fourth. */
	const spaced = splitArgvFlag('busybox,sh,-c,echo hi');
	say(JSON.stringify(spaced) === JSON.stringify(['busybox', 'sh', '-c', 'echo hi']) &&
		spaced.length === 4,
		'the comma split keeps a segment with a space verbatim (echo hi is one argv element)');

	const oneCase = resolveCases({ argvFlags: [{ argv: ['busybox', 'echo', 'hello'], label: 'echo hello' }] });
	say(oneCase.length === 1 && oneCase[0].id === 'argv-1' &&
		oneCase[0].command === 'echo hello' && oneCase[0].explicit === true &&
		oneCase[0].compare === 'bytes' &&
		JSON.stringify(oneCase[0].argv) === JSON.stringify(['busybox', 'echo', 'hello']),
		'one --argv appears as its own row (id argv-1, --label is the command)');

	const manyCases = resolveCases({
		argvFlags: [
			{ argv: ['busybox', 'echo', 'hello'], label: 'echo hello' },
			{ argv: ['busybox', '--list'], label: null },
			{ argv: ['busybox', 'df', '-h'], label: 'df -h' },
		],
	});
	say(manyCases.length === 3 &&
		JSON.stringify(manyCases.map((c) => c.id)) === JSON.stringify(['argv-1', 'argv-2', 'argv-3']) &&
		JSON.stringify(manyCases.map((c) => c.argv)) === JSON.stringify([
			['busybox', 'echo', 'hello'], ['busybox', '--list'], ['busybox', 'df', '-h'],
		]) && manyCases[1].command === 'busybox --list' && manyCases[2].command === 'df -h',
		'multiple --argv flags accumulate in flag order (no label -> the joined argv)');

	/* No divergence: the container's command tail and the guest's argv are the
	 * same vector -- guestArgv() builds it for the guest, dockerArgv() appends
	 * it verbatim after the image -- so an --argv case cannot run one thing in
	 * docker and another in the wasm leg. */
	const explicitCase = resolveCases({
		argvFlags: [{ argv: ['busybox', 'sh', '-c', 'echo hi'], label: 'sh -c echo hi' }],
	})[0];
	const sameVector = (c) => {
		const g = guestArgv(c);
		const d = dockerArgv(c, 'image');
		return JSON.stringify(g) === JSON.stringify(['/bin/busybox', ...c.argv]) &&
			JSON.stringify(d.slice(d.length - g.length)) === JSON.stringify(g);
	};
	say([...CASES, explicitCase].every(sameVector),
		'both legs run the same argv vector (docker tail == guest argv, explicit rows included)');

	/* A malformed --argv is refused *by name and index*, never dropped: a
	 * silently skipped segment would compare an argv neither leg was asked for. */
	const malformed = (value) => {
		try { splitArgvFlag(value); return null; } catch (err) { return err; }
	};
	const mid = malformed('busybox,,--list');
	const empty = malformed('');
	const trailing = malformed('busybox,');
	say(!!mid && mid instanceof Fail && /--argv/.test(mid.message) &&
		/empty segment at index 1/.test(mid.message) &&
		!!empty && /empty segment at index 0/.test(empty.message) &&
		!!trailing && /empty segment at index 1/.test(trailing.message),
		'an empty --argv segment is rejected by name with its index (mid/trailing/whole value)');

	/* --label is attached to the preceding --argv, and every misuse is a named
	 * usage error rather than a silently ignored flag. */
	const labelRejection = (args) => {
		try { parseArgs(args); return null; } catch (err) { return err; }
	};
	let labelled = null;
	try { labelled = parseArgs(['--argv', 'busybox,echo,hello', '--label', 'echo hello']); } catch { labelled = null; }
	const orphanLabel = labelRejection(['--label', 'echo hello']);
	const twiceLabel = labelRejection(['--argv', 'a', '--label', 'x', '--label', 'y']);
	const emptyLabel = labelRejection(['--argv', 'a', '--label', '']);
	say(!!labelled && labelled.argvFlags.length === 1 &&
		labelled.argvFlags[0].label === 'echo hello' &&
		!!orphanLabel && /--label/.test(orphanLabel.message) && /preceding --argv|follow the --argv/.test(orphanLabel.message) &&
		!!twiceLabel && /one label per --argv/.test(twiceLabel.message) &&
		!!emptyLabel && /non-empty name/.test(emptyLabel.message),
		'--label attaches to the preceding --argv; orphan/repeated/empty labels are named errors');

	/* The rootfs precondition (§5.3.3), offline. */
	for (const c of selfTestIdentity()) structural.push({ ok: c.ok, label: c.label, detail: c.detail });

	/* The blocker classifier, offline: the x87 wall has already moved three
	 * times (fpatan -> frndint -> fscale), so the line is assembled from the
	 * trap text -- address, bytes, and the mnemonic those bytes name -- and
	 * never from a pinned triple.  Every trap string below is the lifter's real
	 * format: `0x… [d9 fd] x87 unsupported by the direct backend`. */
	const REFUSAL_TRAPS = [
		{ addr: '0x00000000110541e7', bytes: 'd9 f3', insn: 'fpatan' },
		{ addr: '0x0000000011054280', bytes: 'd9 fc', insn: 'frndint' },
		{ addr: '0x000000001105428a', bytes: 'd9 fd', insn: 'fscale' },
	];
	for (const t of REFUSAL_TRAPS) {
		const trap = `x64lang: /tmp/dyn/busybox: ${t.addr} [${t.bytes}] x87 unsupported by the direct backend`;
		const parsed = parseRefusal(trap);
		const line = classifyBlocker({ trap, rc: null });
		say(parsed.addr === t.addr && parsed.bytes === t.bytes && parsed.insn === t.insn &&
			line === refusalLine(parsed) &&
			line.includes(t.addr) && line.includes(`[${t.bytes}]`) && line.includes(t.insn),
			`blocker line derives ${t.insn} [${t.bytes}] from the trap text, not from a constant`);
	}
	/* The derived line for the *current* wall must not echo the old pinned one:
	 * fscale is not fpatan, and the triple that named fpatan rotted. */
	const fscaleLine = classifyBlocker({ rc: null,
		trap: 'x64lang: busybox: 0x000000001105428a [d9 fd] x87 unsupported by the direct backend' });
	say(!/110541e7|fpatan/.test(fscaleLine) && /fscale/.test(fscaleLine),
		'the fscale blocker carries no trace of the rotted fpatan triple');
	/* A line with no window is still classified, and no address is invented. */
	const windowless = parseRefusal('x64lang: x87 unsupported by the direct backend');
	say(windowless.addr === null && windowless.insn === null &&
		/no address window/.test(classifyBlocker({ trap: 'x64lang: x87 unsupported by the direct backend', rc: null })),
		'an x87 line without an address window refuses without inventing one');

	for (const def of CASES) {
		const base = Buffer.from(SELF_BASELINE[def.id], 'utf8');
		const stderrLine = Buffer.from('busybox: note: synthetic stderr line\n', 'utf8');
		const other = def.id === 'uname-a' ? Buffer.from(UNAME_WASM_TEXT, 'utf8') : base;

		/* 1. identical capture -> PASS */
		cases.push({
			cmd: def.id, command: def.command, rule: 'identical', expect: 'PASS',
			native: capture([{ fd: 1, bytes: base }, { fd: 2, bytes: Buffer.alloc(0) }], 0),
			wasm: capture([{ fd: 1, bytes: base }, { fd: 2, bytes: Buffer.alloc(0) }], 0),
			note: 'same bytes, same exit code',
		});

		/* 2. one byte of stdout -> FAIL.  For uname-a the byte is in a
		 * *non-excluded* field (the os name), because a byte inside
		 * release/version is the excluded case below. */
		const outIndex = def.id === 'uname-a'
			? indexOfByte(base, 'Linux', 40)
			: Math.min(1, base.length - 1);
		const mutatedOut = flip(base, outIndex);
		expectOneByteDiff(`${def.id} stdout-byte`, base, mutatedOut);
		cases.push({
			cmd: def.id, command: def.command, rule: 'stdout-byte', expect: 'FAIL',
			native: capture([{ fd: 1, bytes: base }, { fd: 2, bytes: Buffer.alloc(0) }], 0),
			wasm: capture([{ fd: 1, bytes: mutatedOut }, { fd: 2, bytes: Buffer.alloc(0) }], 0),
			note: `one byte of fd 1 (offset ${outIndex}` +
				(def.id === 'uname-a' ? ', in the os field' : '') + ')',
		});

		/* 3. one byte of stderr -> FAIL (both sides carry the same stderr line
		 * so the only difference is the mutated byte). */
		const mutatedErr = flip(stderrLine, 12);
		expectOneByteDiff(`${def.id} stderr-byte`, stderrLine, mutatedErr);
		cases.push({
			cmd: def.id, command: def.command, rule: 'stderr-byte', expect: 'FAIL',
			native: capture([{ fd: 1, bytes: base }, { fd: 2, bytes: stderrLine }], 0),
			wasm: capture([{ fd: 1, bytes: base }, { fd: 2, bytes: mutatedErr }], 0),
			note: `one byte of fd 2 (offset 12 of the shared stderr line)`,
		});

		/* 4. write-order swap -> FAIL even though every fd carries identical
		 * bytes: only the interleaving changed. */
		const nativeSwap = capture([{ fd: 1, bytes: base }, { fd: 2, bytes: stderrLine }], 0);
		const wasmSwap = capture([{ fd: 2, bytes: stderrLine }, { fd: 1, bytes: base }], 0);
		const a = perFdOf(nativeSwap);
		const b = perFdOf(wasmSwap);
		say(a.out.equals(b.out) && a.err.equals(b.err) &&
			!mergedOf(nativeSwap).equals(mergedOf(wasmSwap)),
			`${def.id} write-order-swap: per-fd bytes identical, merged order different`);
		cases.push({
			cmd: def.id, command: def.command, rule: 'write-order-swap', expect: 'FAIL',
			native: nativeSwap, wasm: wasmSwap,
			note: 'fd 1 and fd 2 swapped in write order; per-fd concatenation identical',
		});

		/* 5. exit code low 8 bits -> FAIL */
		cases.push({
			cmd: def.id, command: def.command, rule: 'exit-code', expect: 'FAIL',
			native: capture([{ fd: 1, bytes: base }], 0),
			wasm: capture([{ fd: 1, bytes: base }], 1),
			note: 'merged bytes identical, exit 0 vs 1',
		});

		/* uname-a only: the §5.3.1 exception. */
		if (def.id === 'uname-a') {
			cases.push({
				cmd: def.id, command: def.command, rule: 'uname-excluded', expect: 'PASS',
				native: capture([{ fd: 1, bytes: base }], 0),
				wasm: capture([{ fd: 1, bytes: other }], 0),
				note: 'nodename/release/version differ, sysname/machine/os identical',
			});
			const machineAt = indexOfByte(other, 'x86_64');
			const bumped = flip(other, machineAt);
			expectOneByteDiff('uname-a uname-nonexcluded', other, bumped);
			cases.push({
				cmd: def.id, command: def.command, rule: 'uname-nonexcluded', expect: 'FAIL',
				native: capture([{ fd: 1, bytes: base }], 0),
				wasm: capture([{ fd: 1, bytes: bumped }], 0),
				note: 'the machine field (not excluded) differs by one byte',
			});
		}
	}
	return { cases, structural };
}

/* ------------------------------------------------------------------------ *
 * --self-test, the `/2` half: a synthetic container proves the plumbing the
 * page uses -- parseFirmwareContainerAny -> entries + `modules[]` Map ->
 * adapter createModuleStore -> bytes -- with no guest, no toolchain and no
 * committed image.  A row that is not in the store must be a *typed* error
 * (ModuleStoreError), never a silent undefined that surfaces later as a crash.
 * ------------------------------------------------------------------------ */
export async function selfTestFirmwareV2() {
	const checks = [];
	const say = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });
	const firmware = await importEsm(path.join(BASE, 'web', 'image-firmware.mjs'));
	const adapter = await importEsm(path.join(BASE, 'web', 'adapter.mjs'));

	const bb = Buffer.from('synthetic /bin/busybox ELF payload for the /2 self-test\n', 'utf8');
	const mod = Buffer.from('synthetic libc.musl .c6wasm payload for the /2 self-test\n', 'utf8');
	const hex = (b) => sha256(Buffer.from(b));
	const ROOT = { path: '/', kind: 'dir', mode: 0o755 };
	const ENTRIES = [
		ROOT,
		{ path: '/bin', kind: 'dir', mode: 0o755 },
		{ path: '/bin/busybox', kind: 'file', offset: 0, bytes: bb.length, mode: 0o755 },
	];
	const MODULE_PATH = '/lib/c6os/libc.musl-x86_64.so.1.c6wasm';
	const rows = [{
		path: MODULE_PATH, kind: 'dso', soname: 'libc.musl-x86_64.so.1', needed: [],
		module: MODULE_PATH, sha256: hex(mod), elfSha256: hex(bb), offset: 0, bytes: mod.length,
	}];
	const v2 = {
		format: firmware.FIRMWARE_FORMAT_V2, blob: 'image.bin', source: 'self-test /2',
		modulesBytes: mod.length, writable: [], entries: ENTRIES, modules: rows,
	};
	const v2Bytes = firmware.serializeFirmwareContainerV2(v2, bb, mod);
	const parsed = parseRootfs({ bytes: v2Bytes, source: 'self-test' }, { firmware });
	const v2Manifest = parsed.manifest || {};

	/* 1. the `/2` container parses with the page's dispatch: same entries, plus
	 * one module row whose bytes came out of the modules blob. */
	say('/2 firmware: format, entries and one modules[] row parse via parseFirmwareContainerAny',
		parsed.format === firmware.FIRMWARE_FORMAT_V2 &&
		Array.isArray(v2Manifest.entries) && v2Manifest.entries.length === ENTRIES.length &&
		v2Manifest.modules.length === 1 && parsed.modules instanceof Map && parsed.modules.size === 1 &&
		Buffer.compare(Buffer.from(parsed.modules.get(MODULE_PATH)), mod) === 0 &&
		parsed.blob.length === bb.length,
		`format=${parsed.format} entries=${(v2Manifest.entries || []).length} ` +
		`rows=${(v2Manifest.modules || []).length} modules=${parsed.modules && parsed.modules.size}`);

	/* 2. those rows become the adapter's store, and the store returns exactly
	 * the bytes the container carried -- by path and by SONAME. */
	const store = buildModuleStore(adapter, parsed);
	const served = store ? adapter.resolveInstalledModule(store, 'libc.musl-x86_64.so.1') : null;
	say('the modules[] rows populate the adapter store (bytes served by SONAME and by path)',
		!!store && store.entries.length === 1 && store.entries[0].path === MODULE_PATH &&
		!!served && Buffer.compare(Buffer.from(served.bytes), mod) === 0 &&
		Buffer.compare(Buffer.from(adapter.resolveInstalledModule(store, MODULE_PATH).bytes), mod) === 0,
		store ? `store entries=${store.entries.length} served=${served ? served.entry.path : 'none'}` : 'store is null');

	/* 3. a path with no row is a typed error naming what IS installed. */
	let missing = null;
	try {
		adapter.resolveInstalledModule(store, '/lib/libmissing-never-installed.so');
	} catch (err) { missing = err; }
	say('a missing module row is a typed ModuleStoreError (ENOTFOUND), not undefined',
		!!missing && missing.name === 'ModuleStoreError' && missing.code === 'ENOTFOUND' &&
		/libmissing-never-installed/.test(missing.message),
		missing ? `${missing.name} ${missing.code}` : 'no error was thrown');

	/* 4. a `/1` container (or the committed rootfs) has no rows: no store, and
	 * therefore a boot identical to the one before `/2` existed. */
	const v1Bytes = firmware.serializeFirmwareContainer({
		format: firmware.FIRMWARE_FORMAT, blob: 'image.bin', source: 'self-test /1',
		writable: [], entries: ENTRIES,
	}, bb);
	const v1 = parseRootfs({ bytes: v1Bytes, source: 'self-test' }, { firmware });
	say('/1 firmware still parses and builds no store (the pre-/2 boot is unchanged)',
		v1.format === firmware.FIRMWARE_FORMAT && v1.modules === null &&
		buildModuleStore(adapter, v1) === null &&
		(v1.manifest.entries || []).length === ENTRIES.length,
		`format=${v1.format} modules=${v1.modules === null ? 'null' : 'present'} ` +
		`store=${buildModuleStore(adapter, v1) === null ? 'null' : 'present'}`);

	return checks;
}

export async function runSelfTest(log) {
	const defs = new Map(CASES.map((c) => [c.id, c]));
	const { cases, structural } = selfTestCases();
	structural.push(...await selfTestFirmwareV2());
	let pairFail = 0;
	let pairPass = 0;
	let structFail = 0;
	let structPass = 0;

	for (const s of structural) {
		if (s.ok) structPass += 1;
		else structFail += 1;
		log((s.ok ? 'ok   ' : 'FAIL ') + 'structure: ' + s.label);
		if ((!s.ok || (log && log.verbose)) && s.detail) log('       ' + s.detail);
	}
	for (const c of cases) {
		const def = defs.get(c.cmd);
		const r = judge(def, c.native, c.wasm);
		const ok = r.verdict === c.expect;
		if (ok) pairPass += 1;
		else pairFail += 1;
		const why = r.checks.map((k) => `${k.rule}: ${k.ok ? 'ok' : 'differ'} (${k.detail})`).join(' | ');
		log(`${ok ? 'ok   ' : 'FAIL '} ${c.command.padEnd(20)} ${c.rule.padEnd(18)} ` +
			`-> ${r.verdict} (expected ${c.expect})  ${c.note}`);
		if (!ok || (log && log.verbose)) log(`       ${why}`);
	}
	return {
		pairs: { passed: pairPass, total: cases.length },
		structural: { passed: structPass, total: structural.length },
		failures: pairFail + structFail,
	};
}

/* ------------------------------------------------------------------------ *
 * The committed rootfs: what "the same filesystem" means (§5.3.3).
 *
 * Everything the acceptance depends on is compared: the `/` top level,
 * /etc/os-release and the busybox ELF that case 4 walks (`busybox --list` asks
 * the *image's own* binary).  The only paths waved through are the ones the
 * container runtime injects, each with its measured reason, and every one of
 * them is printed once per run.  Nothing else is relaxed: a different busybox,
 * a different os-release or a different top level is a problem, i.e. the run
 * refuses instead of comparing two filesystems.
 * ------------------------------------------------------------------------ */

/* Container-runtime state, not image content.  Measured on this repo's
 * alpine:3.22 (id sha256:0d7a267c3bfe) against web/x64-alpine/image/:
 *
 *   path              committed     running container   docker export
 *   /etc/hostname     10 B          13 B (--hostname)   0 B
 *   /etc/hosts        79 B          148 B               0 B
 *   /etc/resolv.conf  absent        218 B               0 B
 *   .dockerenv        absent        present             present
 *
 * A container never shows the image's own copies of the three /etc files: the
 * daemon bind-mounts its own over them at start.  `.dockerenv` is the marker
 * docker creates at the container root; `ls -1 /` cannot see it (no -a) and a
 * docker export materializes it -- which is exactly the entry that made a
 * firmware derived from the real image look "different".  None of the four
 * §5.2 commands reads any of them: `ls /` lists the top level, `cat` reads
 * /etc/os-release, `uname` reads uname(2), `busybox --list` reads the applet
 * table. */
export const INJECTED_ENTRIES = [
	{
		path: '.dockerenv',
		kind: 'marker',
		short: 'docker\'s container marker at /, not minirootfs content',
		reason: 'docker creates this empty marker at the container root when the container ' +
			'starts; it is not in the alpine minirootfs the committed image.bin came from ' +
			'(and `ls -1 /` cannot show it, which is why only the firmware manifest exposed it)',
	},
	{
		path: '/etc/hostname',
		kind: 'mount',
		short: 'docker bind-mounts its own file at start (13 B here, 0 B in an export)',
		reason: 'docker bind-mounts its own file over the image\'s at container start ' +
			'(content = `--hostname alpine`, 13 B here vs the committed 10 B); a docker ' +
			'export writes the shadowed path as 0 B',
	},
	{
		path: '/etc/hosts',
		kind: 'mount',
		short: 'docker bind-mounts it at start (148 B here, 0 B in an export)',
		reason: 'the same bind-mount mechanism as /etc/hostname (daemon-generated 148 B here ' +
			'vs the committed 79 B; 0 B in a docker export)',
	},
	{
		path: '/etc/resolv.conf',
		kind: 'mount',
		short: 'docker bind-mounts it at start (absent in the committed rootfs)',
		reason: 'the same bind-mount mechanism (absent from the committed rootfs; ' +
			'daemon-generated 218 B here; 0 B in a docker export)',
	},
];

const INJECTED_TOP = new Set(INJECTED_ENTRIES
	.filter((e) => !e.path.includes('/'))
	.map((e) => e.path));

/** One rootfs as a readable view: the committed image or a firmware container. */
export function rootfsView(manifest, blob) {
	const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
	const byPath = new Map(entries.map((e) => [String(e.path), e]));
	const topLevel = [...new Set(entries
		.map((e) => String(e.path).split('/').filter(Boolean))
		.filter((s) => s.length === 1)
		.map((s) => s[0]))].sort();
	const readFile = (p, depth = 0) => {
		const e = byPath.get(p);
		if (!e || depth > 8) return null;
		if (e.kind === 'file') {
			const off = Number(e.offset || 0);
			return blob.subarray(off, off + Number(e.bytes || 0));
		}
		if (e.kind === 'symlink' && e.target) {
			const abs = e.target.startsWith('/')
				? path.posix.normalize(e.target)
				: path.posix.normalize(path.posix.join(path.posix.dirname(p), e.target));
			return readFile(abs, depth + 1);
		}
		return null;
	};
	return {
		manifest,
		blob,
		topLevel,
		byPath,
		readFile,
		kindOf: (p) => (byPath.get(p) || {}).kind || null,
	};
}

export function loadCommittedRootfs() {
	const manifestPath = path.join(IMAGE_DIR, 'manifest.json');
	if (!fs.existsSync(manifestPath)) return null;
	const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	const blob = fs.readFileSync(path.join(IMAGE_DIR, manifest.blob || 'image.bin'));
	return {
		...rootfsView(manifest, blob),
		source: manifest.source || null,
		sourceSha256: manifest.sourceSha256 || null,
		manifestPath: 'web/x64-alpine/image/manifest.json',
	};
}

/** The compared shape of one side.  Built from a rootfs view (committed image,
 * firmware container) or from the docker probe, so both legs go through the
 * same comparison instead of two hand-written ones. */
export function viewFromRootfs(view) {
	const os = view.readFile('/etc/os-release');
	const bb = view.readFile('/bin/busybox');
	const injected = new Map();
	for (const e of INJECTED_ENTRIES) {
		if (e.kind === 'marker') {
			injected.set(e.path, view.topLevel.includes(e.path) ? 'present' : 'absent');
		} else {
			const bytes = view.readFile(e.path);
			injected.set(e.path, bytes ? `${bytes.length} B` : 'absent');
		}
	}
	return {
		topLevel: view.topLevel.slice(),
		osRelease: os ? Buffer.from(os) : null,
		busyboxSha256: bb ? sha256(Buffer.from(bb)) : null,
		busyboxBytes: bb ? bb.length : null,
		/* Provenance of the rootfs itself, when the producer recorded it (the
		 * committed manifest names the minirootfs tarball it came from). */
		source: (view.manifest && view.manifest.source) || null,
		sourceSha256: (view.manifest && view.manifest.sourceSha256) || null,
		injected,
	};
}

/** The docker image, as observed from inside a container.  The three /etc
 * paths are bind mounts there: what the container sees is the daemon's file, so
 * they are reported as shadowed instead of being compared. */
export function viewFromDockerProbe(probe) {
	const injected = new Map();
	for (const e of INJECTED_ENTRIES) {
		if (e.kind === 'marker') {
			injected.set(e.path, (probe.topLevel || []).includes(e.path) ? 'present' : 'absent');
		} else {
			injected.set(e.path, 'shadowed by a docker bind mount');
		}
	}
	return {
		topLevel: (probe.topLevel || []).slice(),
		osRelease: probe.osRelease || null,
		busyboxSha256: probe.busyboxSha256 || null,
		busyboxBytes: probe.busyboxBytes === undefined ? null : probe.busyboxBytes,
		injected,
	};
}

/** Compare one image side against the committed rootfs. */
export function checkRootfsIdentity(committed, image, label) {
	if (!committed) return { checked: false, label, reason: 'no committed rootfs under web/x64-alpine/image/' };
	const problems = [];
	const wantTop = committed.topLevel.filter((n) => !INJECTED_TOP.has(n));
	const haveTop = (image.topLevel || []).filter((n) => !INJECTED_TOP.has(n));
	const missing = wantTop.filter((n) => !haveTop.includes(n));
	const extra = haveTop.filter((n) => !wantTop.includes(n));
	if (missing.length || extra.length) {
		problems.push(`/ top-level differs (ignoring ${JSON.stringify([...INJECTED_TOP])}): ` +
			`missing ${JSON.stringify(missing)} extra ${JSON.stringify(extra)}`);
	}

	const ignored = INJECTED_ENTRIES.map((e) => {
		const c = e.kind === 'marker'
			? (committed.topLevel.includes(e.path) ? 'present' : 'absent')
			: (committed.injected.get(e.path) || 'absent');
		const i = image.injected.get(e.path) || 'absent';
		return { path: e.path, committed: c, image: i, differs: c !== i, short: e.short, reason: e.reason };
	});

	const osMatch = !!committed.osRelease && !!image.osRelease &&
		committed.osRelease.length === image.osRelease.length &&
		Buffer.compare(committed.osRelease, image.osRelease) === 0;
	if (!osMatch) {
		problems.push(`/etc/os-release ${image.osRelease ? 'differs from' : 'is absent from'} ` +
			`the committed rootfs (${committed.osRelease ? `${committed.osRelease.length} B sha256 ` +
				`${sha256(committed.osRelease).slice(0, 16)}…` : 'absent'})`);
	}

	const busyboxMatch = !!committed.busyboxSha256 && !!image.busyboxSha256 &&
		committed.busyboxSha256 === image.busyboxSha256;
	if (!busyboxMatch) {
		problems.push(`/bin/busybox ${image.busyboxSha256 ? 'differs from' : 'is absent from'} ` +
			`the committed rootfs (${committed.busyboxBytes || 0} B sha256 ` +
			`${String(committed.busyboxSha256 || '').slice(0, 16)}…); case 4 must run that ELF`);
	}

	return {
		checked: true,
		label,
		ok: problems.length === 0,
		problems,
		ignored,
		topLevel: wantTop,
		osReleaseMatch: osMatch,
		busyboxElf: {
			committed: committed.busyboxSha256,
			image: image.busyboxSha256,
			match: busyboxMatch,
			bytes: committed.busyboxBytes,
		},
		source: committed.source || null,
		sourceSha256: committed.sourceSha256 || null,
	};
}

/* ------------------------------------------------------------------------ *
 * Native leg
 * ------------------------------------------------------------------------ */
const DOCKER_BASE = ['run', '--rm', '--network', 'none', '--hostname', 'alpine', '-t'];
/* Merge inside the container so the stream carries the program's write order,
 * and pin the pty to the guest console's own shape (see the header): 80x24 and
 * OPOST off.  A pty that cannot be pinned exits 98 -- an environment error, not
 * a silent byte difference.  $0 is a throwaway; $@ starts at /bin/busybox. */
const PTY_PIN = 'stty -F /dev/tty -opost rows 24 cols 80 || exit 98';
export const PTY_PIN_EXIT = 98;
const SHELL_MERGE = ['sh', '-c', `${PTY_PIN}; exec "$@" 2>&1`, 'sh'];

export function dockerArgv(caseDef, image) {
	const args = [...DOCKER_BASE];
	for (const e of ENVP) args.push('-e', e);
	args.push(image, ...SHELL_MERGE, '/bin/busybox', ...caseDef.argv);
	return args;
}

/** The guest's argv for one case.  The only place the guest vector is built, so
 * "both legs run the same argv" is one definition, not two that could drift:
 * dockerArgv() appends exactly this after the image, and --self-test compares
 * the two tails. */
export function guestArgv(caseDef) {
	return ['/bin/busybox', ...caseDef.argv];
}

export function shellQuote(s) {
	return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function dockerText(args) {
	return 'docker ' + args.map(shellQuote).join(' ');
}

function spawnAsync(cmd, args, { stdin, timeoutMs, cwd, env }) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
		} catch (err) {
			resolve({ spawnError: String(err && err.message ? err.message : err), out: Buffer.alloc(0), err: Buffer.alloc(0), rc: null, timedOut: false });
			return;
		}
		const out = [];
		const err = [];
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, timeoutMs);
		child.stdout.on('data', (d) => out.push(d));
		child.stderr.on('data', (d) => err.push(d));
		child.on('error', (e) => {
			clearTimeout(timer);
			resolve({ spawnError: String(e && e.message ? e.message : e), out: Buffer.concat(out), err: Buffer.concat(err), rc: null, timedOut });
		});
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			resolve({ rc: code, signal, timedOut, out: Buffer.concat(out), err: Buffer.concat(err) });
		});
		if (stdin) child.stdin.end(stdin);
		else child.stdin.end();
	});
}

/** Docker must be absent-proof: a missing daemon/CLI is an *environment* error
 * (exit 2), never a guest FAIL. */
function assertDocker() {
	const probe = spawnSync('docker', ['--version'], { encoding: 'utf8', timeout: 30000 });
	if (probe.error && probe.error.code === 'ENOENT') {
		throw new Fail('docker is not on PATH; the native leg needs it (the wasm leg and --self-test do not)');
	}
	if (probe.status !== 0) {
		throw new Fail('docker --version failed: ' + String((probe.stderr || '').trim().split('\n')[0] || probe.status));
	}
}

/** Resolve the native image: present, and with no Entrypoint that would replace
 * §5.1's argv.  Prints a verdict per candidate -- the choice is never silent. */
export function resolveImage(opts, log) {
	const candidates = opts.image ? [opts.image] : IMAGE_CANDIDATES;
	const rows = [];
	let selected = null;
	for (const ref of candidates) {
		const probe = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}|{{json .Config.Entrypoint}}', ref], { encoding: 'utf8', timeout: 60000 });
		if (probe.error && probe.error.code === 'ENOENT') {
			throw new Fail('docker is not on PATH; the native leg needs it (the wasm leg and --self-test do not)');
		}
		if (probe.status !== 0) {
			const why = /no such image|No such image/i.test(String(probe.stderr || ''))
				? 'not present locally'
				: 'docker image inspect failed: ' + String((probe.stderr || '').trim().split('\n')[0] || probe.status);
			rows.push({ ref, present: false, why });
			log(`image: ${ref} -> ${why}`);
			continue;
		}
		const text = String(probe.stdout || '').trim();
		const bar = text.indexOf('|');
		const id = bar < 0 ? text : text.slice(0, bar);
		const rawEntry = bar < 0 ? 'null' : text.slice(bar + 1);
		let entrypoint = [];
		try {
			const parsed = JSON.parse(rawEntry);
			if (Array.isArray(parsed)) entrypoint = parsed.map(String);
		} catch { entrypoint = ['<unparseable>']; }
		const usable = entrypoint.length === 0;
		rows.push({ ref, present: true, id, entrypoint, usable });
		log(`image: ${ref} -> present ${shortId(id)}, entrypoint ${entrypoint.length ? JSON.stringify(entrypoint) : 'none'}` +
			(usable ? ' -> selected' : ' -> rejected'));
		if (usable && !selected) {
			selected = { ref, id, entrypoint };
		} else if (!usable) {
			log(`       rejected: §5.1 runs /bin/busybox as the command, and this image's ` +
				`Entrypoint would run instead; it is a derived bundle, not the plain rootfs ` +
				`the committed image was extracted from`);
		}
	}
	if (!selected) {
		throw new Fail('no usable native image: ' +
			rows.map((r) => `${r.ref} (${r.present ? 'present but entrypoint-hijacked' : r.why})`).join(', ') +
			`; pull the committed rootfs (docker pull ${IMAGE_CANDIDATES[0]}) or pass --image`);
	}
	return { selected, rows };
}

function shortId(id) {
	const s = String(id || '');
	const bar = s.indexOf(':');
	return bar >= 0 ? s.slice(0, bar + 1) + s.slice(bar + 1, bar + 13) : s.slice(0, 12);
}

/* The rootfs precondition (§5.3.3), probed on its own and *not* parsed out of
 * the comparison cases: with the pty pin `ls /` prints a columnized, colourised
 * listing, which is the program's real output but a poor manifest.  A plain
 * pipe is the unambiguous question "which filesystem is this?":
 *
 *   ls -1a /                 the top level *including* dotfiles, so
 *                            .dockerenv is seen and can be reported as
 *                            runtime-injected instead of staying invisible
 *                            (`ls -1 /` hid it and made the guard inconsistent
 *                            with a firmware manifest, which lists every entry)
 *   cat /etc/os-release      compared with the committed image.bin bytes
 *   sha256sum /bin/busybox   the ELF case 4 walks: same hash = same binary
 *
 * Three probes, no guest. */
async function probeRootfs(image, opts) {
	const probe = async (argv, what) => {
		const args = ['run', '--rm', '--network', 'none', image, '/bin/busybox', ...argv];
		if (opts.verbose) console.log('  $ ' + dockerText(args));
		const r = await spawnAsync('docker', args, { timeoutMs: opts.timeoutMs });
		if (r.spawnError) throw new Fail('cannot spawn docker: ' + r.spawnError);
		if (r.timedOut) throw new Fail(`the rootfs probe (${what}) timed out after ${opts.timeoutMs} ms`);
		if (normRc(r.rc) !== 0) {
			throw new Fail(`the rootfs probe (${what}) exited ${normRc(r.rc)}: ` +
				String(r.err.toString('utf8').trim().split('\n')[0] || 'no diagnostic'));
		}
		return r.out;
	};
	const top = await probe(['ls', '-1a', '/'], 'ls -1a /');
	const osRelease = await probe(['cat', '/etc/os-release'], 'cat /etc/os-release');
	const busybox = await probe(['sha256sum', '/bin/busybox'], 'sha256sum /bin/busybox');
	const fields = busybox.toString('utf8').trim().split(/\s+/);
	const sha = /^[0-9a-f]{64}$/.test(fields[0] || '') ? fields[0] : null;
	if (!sha) throw new Fail('the rootfs probe (sha256sum /bin/busybox) did not print a sha256: ' +
		JSON.stringify(busybox.toString('utf8').slice(0, 120)));
	/* The committed side carries the byte count (its manifest says it); the
	 * docker side only needs to prove the hash, so no `wc -c` run. */
	return {
		topLevel: top.toString('utf8').split('\n').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..'),
		osRelease,
		busyboxSha256: sha,
		busyboxBytes: null,
	};
}

async function runNativeCase(caseDef, tool, opts) {
	const args = dockerArgv(caseDef, tool.image);
	if (opts.verbose) console.log('  $ ' + dockerText(args));
	const r = await spawnAsync('docker', args, { timeoutMs: opts.timeoutMs });
	if (r.spawnError) throw new Fail('cannot spawn docker: ' + r.spawnError);
	if (r.timedOut) {
		return { capture: capture([], null), timedOut: true, stderr: r.err.toString('utf8') };
	}
	/* The pty pin exiting 98 means `stty -F /dev/tty` could not run: the
	 * comparison environment itself is wrong, so this is an environment error,
	 * never a guest FAIL. */
	if (r.rc === PTY_PIN_EXIT) {
		throw new Fail(`the pty pin could not be applied inside the container ` +
			`(${PTY_PIN}); the comparison environment is not pinned, so no case is comparable`);
	}
	/* docker's own CLI diagnostics (image pull errors, daemon errors) are not
	 * the program's stderr: with `--rm` and a local image there are none, and
	 * a nonzero rc *with* a CLI diagnostic on docker's own stderr means the run
	 * did not happen.  The stderr is what tells the two 127s apart: busybox
	 * prints "applet not found" and exits 127 itself (merged into the pty, so
	 * it is not in docker's stderr), which is a real result to compare, while
	 * docker's 125/126/127 carries its own diagnostic.  An explicit --argv row
	 * reports a run that did not happen as BLOCKED with the reason; the plan's
	 * four keep the environment-error path, because a refusal there can only
	 * be the comparison environment itself. */
	const dockerSaid = r.err.toString('utf8').trim();
	if ((r.rc === 125 || r.rc === 126 || r.rc === 127) && dockerSaid) {
		const why = `docker refused to run ${caseDef.command}: ${dockerSaid.split('\n')[0]}`;
		if (caseDef.explicit) return { capture: capture([], null), blocked: why, stderr: dockerSaid };
		throw new Fail(why);
	}
	return {
		capture: captureOf(r.out, r.rc),
		stderr: r.err.toString('utf8'),
	};
}

/* ------------------------------------------------------------------------ *
 * Wasm leg — the existing machinery, in process (see the header for why not
 * `all-applets.mjs --wasm-case`).
 * ------------------------------------------------------------------------ */
class ScriptedTty {
	constructor() { this.chunks = []; }
	read() { return new Uint8Array(0); }
	write(bytes) { this.chunks.push(Buffer.from(bytes)); return bytes.length; }
	poll() { return 0x1 | 0x10; }
	pollWait() { return 0; }
	setTermios() {}
	windowSize() { return { cols: 80, rows: 24 }; }
	output() { return Buffer.concat(this.chunks); }
}

async function importEsm(file) {
	try {
		return await import(pathToFileURL(file).href);
	} catch (err) {
		throw new Fail(`the wasm harness is not available (${path.relative(REPO, file)}): ` +
			String((err && err.message) || err).split('\n')[0]);
	}
}

async function loadHarness() {
	if (!fs.existsSync(C6OS_WASM)) {
		throw new Fail(`the c6os kernel wasm is missing (${path.relative(REPO, C6OS_WASM)}); ` +
			`the wasm leg needs it (the native leg and --self-test do not)`);
	}
	const adapter = await importEsm(path.join(BASE, 'web', 'adapter.mjs'));
	const vfs = await importEsm(path.join(BASE, 'web', 'vfs.mjs'));
	const firmware = await importEsm(path.join(BASE, 'web', 'image-firmware.mjs'));
	return { adapter, vfs, firmware, c6osWasm: fs.readFileSync(C6OS_WASM) };
}

/** The guest's rootfs: the committed image by default (§5.3.3: the same
 * alpine rootfs the native image is), or the `--firmware` container. */
export function wasmRootfs(opts) {
	if (!opts.firmware) {
		const committed = loadCommittedRootfs();
		if (!committed) throw new Fail('no firmware and no committed rootfs under web/x64-alpine/image/');
		return { manifest: committed.manifest, blob: committed.blob, modules: null, source: 'web/x64-alpine/image/' };
	}
	const raw = fs.readFileSync(opts.firmware);
	const bytes = raw.length > 1 && raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
	return { bytes, source: 'firmware' };
}

/** Either container version, through the page's own dispatch: a `/1` is the
 * rootfs it always was, a `/2` is the same rootfs plus a `modules[]` table and
 * the `.c6wasm` bytes behind it (both parseFirmwareContainerAny() and
 * parseFirmwareContainerV2() live in web/x64-alpine/web/image-firmware.mjs). */
function parseRootfs(rootfs, harness) {
	if (rootfs.manifest) {
		return { ...rootfs, modules: null, modulesBlob: null, format: rootfs.manifest.format || null };
	}
	const container = harness.firmware.parseFirmwareContainerAny(rootfs.bytes);
	return {
		manifest: container.manifest,
		blob: container.blob,
		modules: container.modules || null,
		modulesBlob: container.modulesBlob || null,
		format: container.manifest.format || null,
		source: rootfs.source,
	};
}

/** The adapter's module store for a parsed firmware — the same
 * createModuleStore() the page's Worker calls, over a `/2` manifest's
 * `modules[]` rows plus the Map parseFirmwareContainerV2() produced.  A `/1`
 * container (or the committed rootfs) has no rows, so this is null and the
 * guest boots exactly as it did before `/2` existed. */
export function buildModuleStore(adapterMod, rootfs) {
	const manifest = rootfs && rootfs.manifest;
	if (!manifest || !Array.isArray(manifest.modules) || manifest.modules.length === 0) return null;
	return adapterMod.createModuleStore({
		manifest,
		modules: rootfs.modules || null,
		modulesBlob: rootfs.modulesBlob || null,
	});
}

/** One guest boot per case; the artifact is never rebuilt. */
async function runWasmCase(caseDef, cfg, harness) {
	const fsObj = new harness.vfs.ImageFs(cfg.rootfs.manifest, cfg.rootfs.blob);
	fsObj.cwd = '/';
	const tty = new ScriptedTty();
	/* No `stdin`: with `-t` the container's fd 0/1/2 are one pty, so the guest's
	 * fd 0 stays the console (OBJ_STDIN) and the fd kinds match on both sides.
	 * An injected pipe on fd 0 (the adapter's `stdin` option) would make
	 * isatty(0) false in the guest only -- the inverse of the fd-1 problem the
	 * pty pin solves.  None of the four commands reads stdin. */
	const rt = await harness.adapter.createRuntime({
		c6osWasm: cfg.c6osWasm,
		guestWasm: cfg.guestBytes,
		image: { manifest: cfg.rootfs.manifest, blob: cfg.rootfs.blob, fs: fsObj },
		fs: fsObj,
		/* A `/2` firmware's modules[] rows, already resolved by the page's
		 * createModuleStore() into a store the adapter's execve/dlopen path
		 * resolves through; null for a `/1` image, which keeps the pre-`/2`
		 * boot byte-for-byte identical. */
		moduleStore: cfg.moduleStore || null,
		tty,
		argv: guestArgv(caseDef),
		envp: ENVP.slice(),
		log: () => {},
	});
	let rc = null;
	let trap = null;
	try {
		rc = rt.run().exitCode;
	} catch (err) {
		trap = String((err && err.message) || err);
	}
	let stats = null;
	try {
		stats = typeof rt.stats === 'function' ? rt.stats() : null;
	} catch { stats = null; }
	const traps = Array.isArray(stats && stats.traps) ? stats.traps.slice(-4) : [];
	const lastTrap = traps.length ? String(traps[traps.length - 1].message || '') : '';
	if (!trap && lastTrap && /x64lang: (bad guest address|guest trap)/i.test(lastTrap)) trap = lastTrap;
	return { capture: captureOf(tty.output(), rc), trap, stats };
}

/** The mnemonic of an x87 `d9` group instruction, from its own bytes; null when
 * the bytes are not that group.  An ISA fact, so it cannot rot the way a site
 * address does. */
export function x87Mnemonic(bytes) {
	const parts = String(bytes || '').toLowerCase().split(/\s+/).filter(Boolean);
	if (parts[0] !== 'd9' || parts.length < 2) return null;
	const modrm = parseInt(parts[1], 16);
	if (!Number.isInteger(modrm)) return null;
	return X87_D9_NAMES[modrm] || null;
}

/**
 * Read the lifter's refusal line: address, bytes, mnemonic — all three out of
 * the text, none out of a constant.  The lifter prints
 * `0x000000001105428a [d9 fd] x87 unsupported by the direct backend`; a line
 * that names the instruction itself is honoured when the bytes cannot.
 * Returns `{ addr, bytes, insn, tail }` with nulls when the line has no window.
 */
export function parseRefusal(trap) {
	const text = String(trap || '');
	const window = /(0x[0-9a-f]{4,})\s*\[([0-9a-f]{2}(?:\s+[0-9a-f]{2})*)\]\s*([^\n]*)/i.exec(text);
	if (!window) {
		return { addr: null, bytes: null, insn: null, tail: text.trim().split('\n')[0].slice(0, 160) };
	}
	const bytes = window[2].toLowerCase();
	const tail = window[3].trim();
	const fromBytes = x87Mnemonic(bytes);
	let named = null;
	for (const m of X87_MNEMONICS) {
		if (new RegExp(`\\b${m}\\b`, 'i').test(tail)) { named = m; break; }
	}
	return { addr: window[1].toLowerCase(), bytes, insn: fromBytes || named, tail };
}

/** One line from a parsed refusal: the derived triple, then who owns the fix. */
export function refusalLine(refusal) {
	if (!refusal || !refusal.addr) {
		return `lift-side x87 refusal, but the lifter's line names no address window: ` +
			`${JSON.stringify(refusal ? refusal.tail : '')} (${DEFINITION_DOC} §0)`;
	}
	const insn = refusal.insn ? ` ${refusal.insn}` : '';
	return `lift-side x87 refusal at ${refusal.addr} [${refusal.bytes}]${insn} — ` +
		`this artifact cannot run yet; the next x87 slice owns it (${DEFINITION_DOC} §0, S5a–S5e)`;
}

/** One line naming the lift-side cause; never a stack trace. */
export function classifyBlocker(res) {
	const trap = String((res && res.trap) || '');
	if (!trap) {
		if (res && res.rc !== null && res.rc !== undefined) {
			return `the guest exited ${res.rc} without output or a recorded trap`;
		}
		return 'the guest produced no result';
	}
	const bad = /bad guest address (0x[0-9a-f]+) width (0x[0-9a-f]+)/i.exec(trap);
	if (bad) {
		return `lift-side trap: bad guest address ${bad[1]} width ${bad[2]} ` +
			`(TCB not published, plan §3.3)`;
	}
	const guest = /guest trap at (0x[0-9a-f]+) reason (\d+)/i.exec(trap);
	if (guest) return `lift-side trap: guest trap at ${guest[1]} reason ${guest[2]}`;
	if (/x87|unsupported instruction|refus/i.test(trap) || parseRefusal(trap).insn) {
		return refusalLine(parseRefusal(trap));
	}
	if (/Function not implemented|not implemented|-ENOSYS/i.test(trap)) {
		return 'host is missing a syscall the guest needs (-ENOSYS)';
	}
	return 'guest failed: ' + trap.split('\n')[0].slice(0, 180);
}

/* ------------------------------------------------------------------------ *
 * Reporting
 * ------------------------------------------------------------------------ */
function lineCount(buf) {
	if (!buf.length) return 0;
	let n = 0;
	for (const b of buf) if (b === 0x0a) n += 1;
	return buf[buf.length - 1] === 0x0a ? n : n + 1;
}

function printable(buf, cap) {
	if (buf.length <= cap) return buf.toString('utf8');
	const head = buf.subarray(0, cap).toString('utf8');
	return head + `\n... ${buf.length - cap} B not shown (--full-output)\n`;
}

function sideDoc(cap) {
	if (!cap) return null;
	const bytes = mergedOf(cap);
	return {
		exitCode: normRc(cap.rc),
		bytes: bytes.length,
		lines: lineCount(bytes),
		mergedSha256: sha256(bytes),
		/* The bytes themselves, so a recorded document is evidence and a byte
		 * difference is diagnosable without re-running either side.  Stable
		 * across runs (the four commands are deterministic given the pinned
		 * environment), which is what --json's determinism check relies on. */
		mergedB64: bytes.toString('base64'),
	};
}

/* ------------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------------ */
async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`${TOOL}: ${err.message}`);
		return err.code || EXIT_USAGE;
	}
	if (opts.help) {
		console.log(USAGE.trimEnd());
		return EXIT_OK;
	}
	const verbose = opts.verbose;
	const logVerbose = (s) => { if (verbose) console.log(s); };
	/* The run's case set: the plan's four (§5.2) untouched when no --argv was
	 * given, otherwise exactly the explicit rows in flag order. */
	const cases = resolveCases(opts);
	const doc = {
		tool: TOOL,
		schema: SCHEMA,
		definition: `${DEFINITION_DOC} §5.1: merged stdout+stderr in write order, ` +
			'exit code low 8 bits, no normalization except §5.3',
		mode: opts.selfTest ? 'self-test' : opts.dryRun ? 'dry-run' : opts.nativeOnly ? 'native-only' : 'full',
		caseSource: opts.argvFlags.length
			? `explicit --argv (${opts.argvFlags.length} case(s), in flag order)`
			: `plan ${DEFINITION_DOC} §5.2 (the default four)`,
		envp: ENVP.slice(),
		exclusions: EXCLUSIONS.map((e) => ({ case: e.case, fields: e.fields.slice(), reason: e.reason })),
	};

	try {
		/* ---- --self-test: no docker, no guest -------------------------- */
		if (opts.selfTest) {
			console.log(`${TOOL} --self-test: the comparison logic, no guest, no docker`);
			const log = (s) => console.log(s);
			log.verbose = verbose;
			const r = await runSelfTest(log);
			console.log(`\nself-test: ${r.pairs.passed}/${r.pairs.total} synthetic pairs + ` +
				`${r.structural.passed}/${r.structural.total} structural checks = ` +
				`${r.pairs.passed + r.structural.passed}/${r.pairs.total + r.structural.total} behaved as specified` +
				(r.failures ? `, ${r.failures} failed` : ''));
			doc.selfTest = {
				syntheticPairs: r.pairs, structural: r.structural, failed: r.failures,
			};
			doc.summary = { verdict: r.failures ? 'RED' : 'GREEN' };
			writeJson(opts.json, doc);
			return r.failures ? EXIT_FAIL : EXIT_OK;
		}

		/* ---- --dry-run: print the plan, touch nothing ------------------- */
		if (opts.dryRun) {
			doc.image = describeImagePlan(opts);
			doc.cases = cases.map((c) => ({
				id: c.id, command: c.command, argv: c.argv.slice(), compare: c.compare,
				source: c.explicit ? 'argv' : 'plan',
				nativeCommand: dockerText(dockerArgv(c, opts.image || '<image>')),
				verdict: 'PLANNED',
			}));
			doc.wasm = {
				guest: opts.guest ? path.basename(opts.guest) : null,
				firmware: {
					file: opts.firmware ? path.basename(opts.firmware) : null,
					source: opts.firmware ? null : 'web/x64-alpine/image/ (committed rootfs)',
					note: 'checked against the committed rootfs when read (even without --guest)',
				},
				rebuilds: false,
				blockerToday: opts.guest ? null : NO_ARTIFACT_LINE,
			};
			doc.rootfsIdentityPlan = {
				compared: ['/ top level', '/etc/os-release', '/bin/busybox'],
				ignored: INJECTED_ENTRIES.map((e) => ({ path: e.path, reason: e.reason })),
			};
			doc.summary = { verdict: 'PLANNED' };
			printDryRun(opts, doc);
			writeJson(opts.json, doc);
			return EXIT_OK;
		}

		/* ---- native leg (both --native-only and the full run) ----------- */
		assertDocker();
		console.log(`${TOOL}: native leg — ${cases.length} docker runs, image resolution:`);
		const image = resolveImage(opts, (s) => console.log('  ' + s));
		const committed = loadCommittedRootfs();
		if (committed) {
			console.log(`  committed rootfs: web/x64-alpine/image/manifest.json ` +
				`(source ${committed.source || '?'} sha256 ${String(committed.sourceSha256 || '').slice(0, 12)}…)`);
		}
		console.log(`  envp (exactly ${ENVP.length}): ${ENVP.join(' ')}`);

		/* The precondition before any comparison case: same filesystem. */
		const probe = await probeRootfs(image.selected.ref, opts);

		/* The precondition before any comparison case: same filesystem, same ELF.
		 * A firmware derived from the real image carries the runtime-injected
		 * entries (`.dockerenv`, the three /etc bind mounts); those are named,
		 * printed and ignored, and everything else stays strict. */
		const committedView = committed ? viewFromRootfs(committed) : null;
		const rootfsNative = checkRootfsIdentity(committedView, viewFromDockerProbe(probe),
			'native image ' + image.selected.ref);
		doc.image = {
			selected: image.selected.ref,
			id: image.selected.id,
			candidates: image.rows,
			committedSource: committed ? committed.source : null,
			committedSourceSha256: committed ? committed.sourceSha256 : null,
		};
		doc.rootfs = {
			committed: committedView ? describeCommitted(committedView) : null,
			native: identityDoc(rootfsNative),
		};
		console.log('');
		printIdentity(rootfsNative);
		if (rootfsNative.checked && !rootfsNative.ok) {
			doc.cases = [];
			doc.summary = { verdict: 'ENVIRONMENT' };
			writeJson(opts.json, doc);
			throw new Fail(`the native image ${image.selected.ref} is not the filesystem the ` +
				`committed rootfs came from (${rootfsNative.problems.join('; ')}). ` +
				`§5.3.3 makes the same rootfs a precondition, not a normalization; ` +
				`no case is comparable and none was run.`);
		}

		const native = [];
		for (const caseDef of cases) {
			console.log(`\n  $ ${dockerText(dockerArgv(caseDef, image.selected.ref))}`);
			const r = await runNativeCase(caseDef, { image: image.selected.ref }, opts);
			/* A case the native side could not run is that row's BLOCKED with
			 * the reason -- never a skip and never a PASS.  For the plan's own
			 * four runNativeCase still throws (a docker refusal there can only
			 * be the comparison environment), so the default run is unchanged. */
			if (r.blocked) {
				native.push({ caseDef, capture: null, verdict: 'BLOCKED', detail: r.blocked });
				console.log(`    BLOCKED: ${r.blocked}`);
				continue;
			}
			if (r.timedOut) {
				const detail = `timeout after ${opts.timeoutMs} ms`;
				native.push({
					caseDef, capture: null,
					verdict: caseDef.explicit ? 'BLOCKED' : 'FAIL', detail,
				});
				if (caseDef.explicit) console.log(`    BLOCKED: the native run ${detail}`);
				continue;
			}
			const bytes = mergedOf(r.capture);
			native.push({ caseDef, capture: r.capture, verdict: normRc(r.capture.rc) === 0 ? 'PASS' : 'FAIL' });
			console.log(`    exit ${normRc(r.capture.rc)}  ${bytes.length} B  ${lineCount(bytes)} lines  ` +
				`sha256 ${sha256(bytes).slice(0, 16)}`);
			if (r.stderr.trim()) console.log(`    docker stderr: ${r.stderr.trim().split('\n')[0]}`);
			const cap = opts.fullOutput ? Number.MAX_SAFE_INTEGER : 1200;
			console.log(indent(printable(bytes, cap)));
		}

		printNativeTable(native, image.selected);
		const nativeFailed = native.filter((n) => n.verdict !== 'PASS').length;

		/* ---- wasm leg -------------------------------------------------- */
		const wasm = [];
		/* `wasmFatal` is the short reason a case is BLOCKED (the artifact is
		 * missing or traps: nothing was compared); `wasmBlocker` is the one long
		 * line naming the lift-side cause.  A *rootfs* precondition failure is
		 * neither: §5.3.3 makes it FAILED, so `rootfsFail` turns the cases FAIL
		 * with the reason instead of skipping them. */
		let wasmFatal = null;
		let wasmBlocker = null;
		let rootfsFail = null;
		let rootfsFailDetail = null;
		if (opts.nativeOnly) {
			wasmFatal = 'skipped (--native-only)';
		} else if (!opts.guest && !opts.firmware) {
			wasmFatal = 'no --guest artifact';
			wasmBlocker = NO_ARTIFACT_LINE;
		} else {
			if (opts.guest && !fs.existsSync(opts.guest)) {
				throw new Fail(`--guest ${opts.guest} does not exist`);
			}
			if (opts.firmware && !fs.existsSync(opts.firmware)) {
				throw new Fail(`--firmware ${opts.firmware} does not exist`);
			}
			/* The guest rootfs is checked even without --guest: a firmware that
			 * is not the image is a finding on its own, and it must be reported
			 * as such before any artifact question. */
			const firmwareMod = await importEsm(path.join(BASE, 'web', 'image-firmware.mjs'));
			const parsed = parseRootfs(wasmRootfs(opts), { firmware: firmwareMod });
			const guestView = rootfsView(parsed.manifest, parsed.blob);
			const identity = checkRootfsIdentity(committedView, viewFromRootfs(guestView),
				'guest rootfs (' + (opts.firmware ? path.basename(opts.firmware) : 'committed image') + ')');
			doc.rootfs.guest = identityDoc(identity);
			/* A `/2` container's modules[] rows are the adapter store's rows;
			 * build the store once, here, so the count is reported before any
			 * boot and the same store feeds all four cases.  A `/1` file has no
			 * rows, so the adapter is not even imported for it. */
			let moduleStore = null;
			if (Array.isArray(parsed.manifest.modules) && parsed.manifest.modules.length) {
				const adapterMod = await importEsm(path.join(BASE, 'web', 'adapter.mjs'));
				moduleStore = buildModuleStore(adapterMod, parsed);
			}
			doc.wasm = {
				guest: opts.guest ? path.basename(opts.guest) : null,
				firmware: identityDoc(identity) ? {
					file: opts.firmware ? path.basename(opts.firmware) : null,
					source: opts.firmware ? null : 'web/x64-alpine/image/ (committed rootfs)',
					format: parsed.manifest.format || null,
					entries: Array.isArray(parsed.manifest.entries) ? parsed.manifest.entries.length : null,
					blobBytes: parsed.blob ? parsed.blob.length : null,
					/* `/2` only: the rows, the bytes behind them and what the
					 * adapter's store made of them (null for `/1`). */
					modules: Array.isArray(parsed.manifest.modules) ? {
						rows: parsed.manifest.modules.length,
						bytes: parsed.manifest.modulesBytes === undefined ? null : parsed.manifest.modulesBytes,
						storeEntries: moduleStore ? moduleStore.entries.length : 0,
						paths: parsed.manifest.modules.map((m) => m.path),
					} : null,
					busyboxElf: identityDoc(identity) ? identityDoc(identity).busyboxElf : null,
				} : null,
				rebuilds: false,
				blockerToday: opts.guest ? null : NO_ARTIFACT_LINE,
			};
			console.log(`\n${TOOL}: guest rootfs — ${opts.firmware ? path.basename(opts.firmware) : 'web/x64-alpine/image/ (committed rootfs)'}` +
				`  ${parsed.manifest.format || '?'}  ${Array.isArray(parsed.manifest.entries) ? parsed.manifest.entries.length : '?'} entries  ` +
				`blob ${parsed.blob ? parsed.blob.length : '?'} B`);
			if (Array.isArray(parsed.manifest.modules)) {
				console.log(`  modules     ${parsed.manifest.modules.length} row(s) -> adapter module store ` +
					`${moduleStore ? moduleStore.entries.length : 0} entry(ies), ` +
					`${Number(parsed.manifest.modulesBytes || 0)} B of .c6wasm ` +
					`[${parsed.manifest.modules.map((m) => m.path).join(', ')}]`);
			}
			console.log(`  side by side — native image ${image.selected.ref} ${shortId(image.selected.id)}  ` +
				`/bin/busybox ${String((rootfsNative.busyboxElf || {}).image || '').slice(0, 16)}…`);
			console.log(`                 guest rootfs                          ` +
				`/bin/busybox ${String((identity.busyboxElf || {}).image || '').slice(0, 16)}…  ` +
				`${identity.busyboxElf && identity.busyboxElf.match ? 'same ELF' : 'DIFFERENT ELF'}`);
			printIdentity(identity);
			if (identity.checked && !identity.ok) {
				rootfsFail = 'rootfs precondition unmet (§5.3.3)';
				rootfsFailDetail = identity.problems.join('; ');
			} else if (!opts.guest) {
				wasmFatal = 'no --guest artifact';
				wasmBlocker = NO_ARTIFACT_LINE;
			} else {
				const harness = await loadHarness();
				const cfg = {
					c6osWasm: harness.c6osWasm,
					guestBytes: fs.readFileSync(opts.guest),
					rootfs: parsed,
					moduleStore,
				};
				console.log(`\n${TOOL}: wasm leg — ${path.basename(opts.guest)} (${cfg.guestBytes.length} B) ` +
					`through the adapter, one boot per case, no rebuild` +
					(moduleStore ? `, module store ${moduleStore.entries.length} row(s)` : ''));
				for (const caseDef of cases) {
					try {
						const r = await runWasmCase(caseDef, cfg, harness);
						const blocked = !!(r.trap);
						wasm.push({
							caseDef,
							capture: r.capture,
							blocked,
							blocker: blocked ? classifyBlocker(r) : null,
						});
					} catch (err) {
						wasm.push({
							caseDef,
							capture: null,
							blocked: true,
							blocker: 'the guest could not be instantiated: ' +
								String((err && err.message) || err).split('\n')[0].slice(0, 180),
						});
					}
				}
			}
		}

		/* ---- verdicts -------------------------------------------------- */
		doc.cases = cases.map((caseDef) => {
			const n = native.find((x) => x.caseDef.id === caseDef.id);
			const w = wasm.find((x) => x.caseDef.id === caseDef.id);
			let verdict = 'FAIL';
			let checks = [];
			let note = null;
			if (opts.nativeOnly) {
				/* --native-only certifies the native leg only; the wasm side is
				 * omitted, not BLOCKED.  A native row that could not run is
				 * BLOCKED, not FAIL: nothing was compared either way. */
				if (n && n.verdict === 'PASS') {
					verdict = 'PASS';
					note = 'native leg only (--native-only)';
				} else if (n && n.verdict === 'BLOCKED') {
					verdict = 'BLOCKED';
					note = n.detail;
				} else {
					verdict = 'FAIL';
					note = 'the native leg did not exit 0';
				}
			} else if (rootfsFail) {
				/* §5.3.3: an unmet rootfs precondition is FAILED, not skipped. */
				verdict = 'FAIL';
				note = rootfsFail;
			} else if (n && n.verdict === 'BLOCKED') {
				/* The native side never ran this case: nothing was compared, so
				 * the row is BLOCKED with the native reason (checkpoint order:
				 * a rootfs precondition failure is still FAIL above). */
				verdict = 'BLOCKED';
				note = n.detail || 'the native leg could not run this case';
			} else if (w && w.blocked) {
				verdict = 'BLOCKED';
				note = w.blocker;
			} else if (!w) {
				verdict = 'BLOCKED';
				note = wasmFatal || 'the wasm leg did not run';
			} else if (n && n.capture) {
				const judged = judge(caseDef, n.capture, w.capture);
				verdict = judged.verdict;
				checks = judged.checks;
				note = judged.note || diagnoseArtifact(caseDef, judged,
					mergedOf(n.capture), mergedOf(w.capture));
			}
			if (!opts.nativeOnly && verdict !== 'BLOCKED' && n && n.verdict !== 'PASS') {
				verdict = 'FAIL';
				note = note || 'the native leg did not exit 0';
			}
			return {
				id: caseDef.id,
				command: caseDef.command,
				argv: caseDef.argv.slice(),
				compare: caseDef.compare,
				source: caseDef.explicit ? 'argv' : 'plan',
				native: n && n.capture ? sideDoc(n.capture) : null,
				wasm: w && w.capture && !w.blocked ? sideDoc(w.capture) : null,
				verdict,
				checks,
				note,
			};
		});

		printWasmTable(doc.cases, wasmFatal, wasmBlocker);

		const tally = tallyVerdicts(doc.cases);
		doc.summary = {
			native: { pass: cases.length - nativeFailed, fail: nativeFailed, total: cases.length },
			wasm: opts.nativeOnly
				? { pass: 0, fail: 0, blocked: 0, skipped: cases.length, total: cases.length }
				: tally,
		};
		const red = opts.nativeOnly
			? nativeFailed > 0 || (rootfsNative.checked && !rootfsNative.ok)
			: tally.fail + tally.blocked > 0 ||
				nativeFailed > 0 || !!rootfsFail || (rootfsNative.checked && !rootfsNative.ok);

		console.log('');
		if (rootfsNative.checked && !rootfsNative.ok) {
			console.error(`${TOOL}: ENVIRONMENT — the native image ${image.selected.ref} is not the ` +
				`filesystem the committed rootfs came from (${rootfsNative.problems.join('; ')}). ` +
				`§5.3.3 makes that a precondition, not a normalization; nothing above certifies parity.`);
		}
		if (opts.nativeOnly) {
			console.log(`${TOOL}: native leg ${cases.length - nativeFailed}/${cases.length} PASS ` +
				`(green today: the image's own busybox, real bytes, real exit codes); ` +
				`wasm leg omitted (--native-only)`);
		} else {
			console.log(`${TOOL}: ${cases.length} cases — native ${cases.length - nativeFailed}/${cases.length} PASS; ` +
				`wasm ${tally.pass}/${cases.length} PASS, ${tally.fail} FAIL, ${tally.blocked} BLOCKED`);
			if (rootfsFail) {
				console.log(`${TOOL}: the guest rootfs precondition failed (§5.3.3) — ${rootfsFailDetail}`);
			} else if (tally.blocked) {
				/* The reason is the first blocked case's own derived line (a TCB
				 * trap, an x87 refusal, a missing artifact): never a canned
				 * sentence that could name the wrong wall. */
				const firstBlocked = doc.cases.find((c) => c.verdict === 'BLOCKED');
				console.log(`${TOOL}: the wasm leg is BLOCKED, not a byte mismatch — ` +
					(wasmBlocker || wasmFatal || (firstBlocked && firstBlocked.note) ||
						'the guest traps before the first comparison') +
					`; the ${cases.length === 4 ? 'four commands' : `${cases.length} commands`} turn green ` +
					`when the slices named above land (${DEFINITION_DOC} §5.2)`);
			}
		}
		writeJson(opts.json, doc);
		return red ? EXIT_FAIL : EXIT_OK;
	} catch (err) {
		if (err instanceof Fail) {
			console.error(`${TOOL}: ENVIRONMENT — ${err.message}`);
			return err.code;
		}
		console.error(`${TOOL}: ${String((err && err.message) || err).split('\n')[0]}`);
		if (verbose && err && err.stack) console.error(err.stack);
		return EXIT_FAIL;
	}
}

function tallyVerdicts(cases) {
	const out = { pass: 0, fail: 0, blocked: 0, total: cases.length };
	for (const c of cases) {
		if (c.verdict === 'PASS') out.pass += 1;
		else if (c.verdict === 'BLOCKED') out.blocked += 1;
		else out.fail += 1;
	}
	return out;
}

function indent(text) {
	return text.replace(/\n$/, '').split('\n').map((l) => '    ' + l).join('\n');
}

function describeImagePlan(opts) {
	return {
		selected: opts.image || null,
		candidates: (opts.image ? [opts.image] : IMAGE_CANDIDATES).map((ref) => ({
			ref, present: null, why: 'not probed (--dry-run touches no docker)',
		})),
		policy: 'the committed rootfs\'s own source (web/x64-alpine/image/manifest.json), verified ' +
			'against its / top-level, /etc/os-release and /bin/busybox ELF (runtime-injected paths ' +
			'only are waived, each with a reason); an image with an Entrypoint is refused because ' +
			'it would replace §5.1\'s argv',
		committedSource: 'web/x64-alpine/image/manifest.json (alpine-minirootfs-3.22.8-x86_64.tar.gz)',
	};
}

function printDryRun(opts, doc) {
	console.log(`${TOOL}: dry run — nothing is executed (no docker, no guest)\n`);
	console.log(`definition  ${doc.definition}`);
	console.log(`envp        exactly ${ENVP.length}: ${ENVP.join(' ')}`);
	console.log(`image       ${opts.image || IMAGE_CANDIDATES[0]} (plan; resolution deferred)`);
	console.log(`            policy: ${doc.image.policy}`);
	console.log(`\ncases (${doc.cases.length}${opts.argvFlags.length ? ', explicit --argv' : ''}):`);
	for (const c of doc.cases) {
		const tag = c.source === 'argv' ? '--argv' : '§5.2';
		console.log(`  ${c.id.padEnd(16)} ${tag} ${c.command.padEnd(20)} compare=${c.compare}`);
		console.log(`    $ ${c.nativeCommand}`);
	}
	if (EXCLUSIONS.length) {
		console.log('\nexclusions (§5.3):');
		for (const e of EXCLUSIONS) console.log(`  ${e.case}: ${e.fields.join('/')} — ${e.reason}`);
	}
	if (doc.rootfsIdentityPlan) {
		console.log('\nrootfs identity (precondition, §5.3.3):');
		console.log(`  compared  ${doc.rootfsIdentityPlan.compared.join(' + ')}`);
		console.log(`  ignored   container-runtime injected only:`);
		for (const e of doc.rootfsIdentityPlan.ignored) console.log(`    ${e.path.padEnd(16)} ${e.reason}`);
	}
	console.log('\nwasm leg:');
	console.log(`  guest     ${opts.guest || '<none: pass --guest <wasm> when S5 lands>'}`);
	console.log(`  firmware  ${(doc.wasm.firmware && (doc.wasm.firmware.file || doc.wasm.firmware.source)) || 'none'}` +
		`${doc.wasm.firmware && doc.wasm.firmware.note ? ' — ' + doc.wasm.firmware.note : ''}`);
	console.log(`  rebuilds  no (the artifact is an input; no x64lang, no wasm-ld, no network)`);
	if (doc.wasm.blockerToday) console.log(`  blocker today: ${doc.wasm.blockerToday}`);
	if (opts.json) console.log(`\njson        ${opts.json}`);
}

/* The committed side, as recorded in the JSON: what "same filesystem, same
 * ELF" is measured against. */
function describeCommitted(view) {
	return {
		manifest: 'web/x64-alpine/image/manifest.json',
		source: view.source || null,
		sourceSha256: view.sourceSha256 || null,
		topLevel: view.topLevel,
		osRelease: {
			bytes: view.osRelease ? view.osRelease.length : null,
			sha256: view.osRelease ? sha256(view.osRelease) : null,
		},
		busybox: {
			bytes: view.busyboxBytes,
			sha256: view.busyboxSha256,
		},
	};
}

function identityDoc(idn) {
	if (!idn) return null;
	return {
		checked: !!idn.checked,
		ok: idn.checked ? !!idn.ok : null,
		problems: idn.problems || [],
		topLevel: idn.topLevel || null,
		osReleaseMatch: idn.osReleaseMatch === undefined ? null : idn.osReleaseMatch,
		busyboxElf: idn.busyboxElf || null,
		source: idn.source || null,
		sourceSha256: idn.sourceSha256 || null,
		/* Every ignored path is recorded with both sides' value and the reason,
		 * so the document shows what was waved through, not a silent skip. */
		ignored: (idn.ignored || []).map((e) => ({
			path: e.path, committed: e.committed, image: e.image, differs: !!e.differs, reason: e.reason,
		})),
	};
}

function printIdentity(idn) {
	if (!idn) return;
	if (!idn.checked) {
		console.log(`  rootfs identity (${idn.label || '?'}): not checked (${idn.reason})`);
		return;
	}
	console.log(`  rootfs identity (${idn.label}): ${idn.ok ? 'OK' : 'MISMATCH'} — ` +
		`/ top level, /etc/os-release and /bin/busybox ` +
		`${idn.ok ? 'match' : 'differ from'} the committed rootfs` +
		(idn.ok ? '' : ` (${idn.problems.join('; ')})`));
	for (const e of idn.ignored || []) {
		console.log(`    ignored ${e.path.padEnd(16)} committed ${String(e.committed).padEnd(14)} ` +
			`image ${String(e.image).padEnd(33)} ${e.differs ? 'DIFFERS, waived: ' : ''}${e.short}`);
	}
}

function printNativeTable(native, image) {
	console.log(`\n  native leg — ${image.ref} ${shortId(image.id)}`);
	console.log('  #  command               bytes  lines  exit  sha256            verdict');
	for (let i = 0; i < native.length; i += 1) {
		const n = native[i];
		const bytes = n.capture ? mergedOf(n.capture) : Buffer.alloc(0);
		console.log(`  ${i + 1}  ${n.caseDef.command.padEnd(20)} ` +
			`${String(bytes.length).padStart(6)} ${String(lineCount(bytes)).padStart(6)} ` +
			`${String(n.capture ? normRc(n.capture.rc) : (n.verdict === 'BLOCKED' ? '-' : 'TIMEOUT')).padStart(5)}  ` +
			`${sha256(bytes).slice(0, 16)}  ${n.verdict}`);
	}
}

function printWasmTable(cases, wasmFatal, wasmBlocker) {
	console.log(`\n  §5 verdicts`);
	console.log('  #  command               verdict  wasm bytes  wasm exit  detail');
	let lastWhy = null;
	for (let i = 0; i < cases.length; i += 1) {
		const c = cases[i];
		const detail = c.verdict === 'PASS'
			? (c.note || 'merged write-order bytes + exit code identical')
			: ((c.checks.find((k) => !k.ok) || {}).detail || c.note || '');
		console.log(`  ${i + 1}  ${c.command.padEnd(20)} ${c.verdict.padEnd(7)}  ` +
			`${String(c.wasm ? c.wasm.bytes : '-').padStart(10)}  ` +
			`${String(c.wasm ? c.wasm.exitCode : '-').padStart(9)}  ${detail}`);
		/* One `why` line per distinct reason, never the same sentence four
		 * times (a shared precondition is one fact, not four). */
		const why = c.verdict === 'PASS' ? null : c.note;
		const duplicate = why && (why === detail || why === lastWhy ||
			why === wasmBlocker || why === wasmFatal);
		if (why && !duplicate) {
			console.log(`     └ ${c.verdict === 'BLOCKED' ? 'BLOCKED' : 'why'}: ${why}`);
		}
		lastWhy = why || lastWhy;
	}
	if (wasmBlocker) console.log(`\n  wasm leg: BLOCKED — ${wasmBlocker}`);
	else if (wasmFatal) console.log(`\n  wasm leg: ${wasmFatal}`);
}

function writeJson(file, doc) {
	if (!file) return;
	fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
	if (process.env[`${TOOL.toUpperCase()}_QUIET`]) return;
	console.log(`\n${TOOL}: wrote ${file}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	main().then((code) => {
		process.exitCode = code;
	}, (err) => {
		console.error(`${TOOL}: ${String((err && err.message) || err).split('\n')[0]}`);
		process.exitCode = EXIT_FAIL;
	});
}