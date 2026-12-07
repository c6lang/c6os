#!/usr/bin/env node
/*
 * x64-docker-guest.mjs — turn ANY x86_64 Docker image (or an already exported
 * rootfs) into a c6os wasm guest: resolve the image, pick its entry ELF, lift
 * it with x64lang and link the lifted IR with the soft-MMU runtime.  The same
 * rootfs can be packed into a `.c6img.gz` firmware so the page can boot the
 * image and run the guest from its upload box.
 *
 * WHAT IT DOES
 *   1. resolves `<ref|url>` — a plain ref is probed against the *local*
 *      docker daemon first (`docker image inspect`), and a hit is used
 *      verbatim with no registry round trip and no `docker pull`; only a miss
 *      falls back to tools/x64-docker-image.mjs's registry normalization
 *      (docker.io / ghcr / docker:// / https://<registry>/v2/... manifest
 *      URL) plus `docker pull --platform linux/amd64`.  The rootfs is then
 *      exported with `docker create`, `docker export` and system tar;
 *      `--rootfs` / `--image-tar` skip docker entirely.
 *   2. chooses the ELF to lift: `--exe`, else the image config's
 *      Entrypoint/Cmd argv[0], else /bin/busybox, /bin/sh, /usr/bin/env.
 *      Symlinks are resolved *inside the image rootfs* (never on the host).
 *   3. validates the ELF with `readelf -h` / `-l` / `-S` / `-s`: ELF64,
 *      x86-64, and static (no PT_INTERP).  A dynamic ELF is refused because
 *      x64lang lifts static/self-contained ELFs — there is no dynamic loader
 *      in the wasm runtime.  A fully stripped static ELF (no .symtab and no
 *      .dynsym) is accepted: an x64lang built with
 *      tools/x64lang/patches/stripped-entry.patch synthesises the entry,
 *      init/fini, IFUNC and direct-call seeds from the code itself.
 *   4. restores a zero-sized entry symbol with tools/x64lang/fix-start-sym.py
 *      (skipped for a stripped ELF, which has no symbol table to repair: the
 *      ELF is staged as-is), then emits the guest with x64lang.  The default
 *      is the direct wasm encoder — `x64lang --backend=direct --soft-mmu
 *      --lift-all --argv ...` writes the wasm in one command (no IR, no
 *      wasm-ld; it imports only linux.syscall plus the runtime's two
 *      diagnostics and carries its own runtime), which is also x64lang's own
 *      default since docs/x64lang-backend-default.md.  `--soft-mmu` is passed
 *      on both paths: the direct emitter writes the window table
 *      (`__w_win_table`, x64lang's D5) instead of mapping guest addresses 1:1.
 *      The direct module is self-contained, so the process argv is baked at
 *      build time: `--argv` (default: the image's Entrypoint+Cmd) is handed to
 *      `x64lang --argv`.  `--backend=ir` is the old pipeline:
 *      `x64lang --backend=ir --lift-all --soft-mmu`, then
 *      tools/x64lang/build-guest-fast.sh (wasm-ld + object cache), shell
 *      profile by default and agent profile only for `uya-agent*`.  A failed
 *      x64lang run is classified (stripped-entry/IFUNC synthesis, unsupported
 *      instruction, dynamic ELF) and only gets the matching hint.
 *   5. writes `<out>` (default ./guest.wasm), `<out>.gz` with --gzip, and/or
 *      `<firmware>.c6img.gz` (packer container format from
 *      web/x64-alpine/web/image-firmware.mjs, the page's upload format).
 *
 * WHY STATIC ONLY
 *   The wasm runtime exposes `linux.syscall`/`env.__x64_host_*`, not an ELF
 *   loader: a PT_INTERP binary would start at ld.so, which the lift cannot
 *   find.  Most official images ship dynamically linked binaries (busybox
 *   >= 1.36 is glibc dynamic; alpine's /bin/busybox is musl dynamic), and
 *   those are still refused.  A static image whose binary is stripped
 *   (busybox:1.36.1-musl/-uclibc) does lift: the entries are synthesised from
 *   the code by an x64lang carrying
 *   tools/x64lang/patches/stripped-entry.patch, so the static image no longer
 *   has to be unstripped.  Multi-DSO lifting is the open follow-up for
 *   dynamic images, and it is measured — not assumed — that the loader is not
 *   the first obstacle: with the reviewed patch set (dt-relr, stripped-entry,
 *   tls, ...) the stock alpine pair lifts past PT_INTERP/DT_RELR/stripped
 *   entry and stops on an unmodelled SSE2 conversion inside musl's libc.so
 *   (`f2 48 0f 2d`, cvtsd2si in `llrint`), with the DSO's .dynsym unable to
 *   bound its own functions (memcpy/memset are st_size=0).  Transcripts, the
 *   six candidate blockers classified by measurement, and the next step with
 *   its size: docs/x64lang-dynamic-linking.md §3–§5.
 *
 * USAGE
 *   node tools/x64-docker-guest.mjs <ref|url|local-image> [options]
 *   node tools/x64-docker-guest.mjs --rootfs <dir> [options]
 *   node tools/x64-docker-guest.mjs --image-tar <rootfs.tar> [options]
 *
 *   <ref|url>             alpine:3.22 | docker.io/library/busybox:1.36.1-musl |
 *                         ghcr.io/org/img:tag | docker://<ref> |
 *                         https://<registry>/v2/<repo>/manifests/<tag|digest>
 *   <local-image>         my-local-image:1.0 | 9bf0751cbb6f | sha256:<64 hex>
 *                         (a plain ref is looked up on the local daemon first;
 *                         a hit is used verbatim and never pulled)
 *   --exe <path>          guest path of the ELF to lift
 *   --out <file.wasm>     wasm output (default ./guest.wasm)
 *   --x64lang <bin>       x64lang compiler (default $X64LANG_BIN, PATH, or the
 *                         /tmp/x64lang-final tree)
 *   --runtime-dir <dir>   dir with x64_runtime.c/x64_mmu.c (default: the
 *                         x64lang tree's wasm/)
 *   --fork                keep the fork-enabled shell profile (the default)
 *   --asyncify            run wasm-opt --asyncify over the linked wasm
 *   --gzip                also write <out>.gz
 *   --firmware <file>     also pack the rootfs as <file> (.c6img.gz)
 *   --rootfs <dir>        pack/lift an existing rootfs, no docker
 *   --image-tar <file>    extract a rootfs tarball, no docker
 *   --no-pull             never pull; fail if the image is not local
 *   --pull                always pull first (refresh a local tag)
 *   --dry-run             resolve + export the rootfs, print the summary, do
 *                         not lift or link (no toolchain needed)
 *   --keep                keep the temp rootfs and work dir
 *   --json                print one machine-readable JSON summary
 *   --opt <O0|O1|O2|Oz>   wasm link optimisation (default Oz)
 *   --argv <a,b,c>        process argv baked by the direct backend (default:
 *                         the image's Entrypoint+Cmd, else argv[0]'s basename)
 *   --split <N|auto>      build-guest-fast IR split
 *   --jobs <N>            build-guest-fast parallel part compiles
 *   --allow-dynamic       lift a PT_INTERP ELF anyway (it still stops at the
 *                         measured first blocker in musl libc.so, and the
 *                         runtime has no loader)
 *   --lib <path>          extra x64lang --lib module (repeatable, guest path)
 *   --lib-path <dir>      x64lang --lib-path dir (repeatable, guest path)
 *   --max-bytes <n|K|M|G> refuse a rootfs/tar larger than this
 *   --docker <path>, --tar <path>, --help
 *
 * NOTES
 *   - Local-first: `node tools/x64-docker-guest.mjs my-local-image:1.0` just
 *     works off the local daemon (image IDs and local-only names included);
 *     `--pull` restores the old always-pull behaviour, `--no-pull` never
 *     pulls.  A local miss falls back to the registry unless --no-pull.
 *   - Backend: x64lang's default is the direct wasm encoder and this tool
 *     follows it (`--backend=direct`).  Both backends get `--soft-mmu`; the
 *     direct one translates guest addresses through the emitted window table
 *     (`__w_win_table`, D5) instead of mapping them 1:1.  `--backend=ir` runs
 *     the old lift + LLVM/wasm-ld pipeline.  A failed x64lang run is
 *     classified and only gets the matching hint (`stripped-entry.patch`,
 *     `--backend=ir`, dynamic loader, ...).
 *   - The direct module bakes its process argv (and envp) at build time; pass
 *     `--argv a,b,c` for the process it should start.  The IR guest takes both
 *     from createRuntime().
 *   - Big links run one at a time: build-guest-fast.sh takes the per-cache
 *     build lock and this tool passes --wait, so concurrent runs queue
 *     instead of thrashing memory.
 *   - Nothing is installed until every stage has succeeded: outputs are built
 *     in a temp dir, copied beside their destination and renamed, so a failed
 *     run leaves no partial `<out>`.  Temp state is /tmp/c6os-x64-docker-guest
 *     and is removed unless --keep.
 *   - Firmware packing assembles the blob in RAM (same as
 *     tools/x64-docker-image.mjs); --max-bytes refuses oversized images up
 *     front.
 *   - The lifted IR is ~30x the ELF size (a BusyBox guest: ~100 MB), so the
 *     work dir defaults to $C6X_GUEST_WORK, $TMPDIR or /tmp; free space is
 *     checked before the lift and a full filesystem is reported as ENOSPC.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	exportDockerRootfs,
	extractRootfsTar,
	normalizeImageRef,
	packRootfs,
	parseBytes,
	parseLocalImageSpec,
	probeLocalImage,
	writeFirmware,
} from './x64-docker-image.mjs';
import { FIRMWARE_FORMAT } from '../web/x64-alpine/web/image-firmware.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const X64LANG_DIR = path.join(HERE, 'x64lang');
const BUILD_FAST = path.join(X64LANG_DIR, 'build-guest-fast.sh');
const FIX_START = path.join(X64LANG_DIR, 'fix-start-sym.py');
/* Scratch root: the lifted IR is ~100 MB for a small guest, so /tmp can be
 * too small (a tmpfs on many hosts).  $C6X_GUEST_WORK or $TMPDIR moves it. */
const WORK_ROOT = process.env.C6X_GUEST_WORK
	? path.resolve(process.env.C6X_GUEST_WORK)
	: path.join(os.tmpdir(), 'c6os-x64-docker-guest');
const DEFAULT_OUT = 'guest.wasm';
const FIRMWARE_GZIP_LEVEL = 6;

/** Candidate entry ELFs tried when the image config does not name one. */
const EXE_CANDIDATES = ['/bin/busybox', '/bin/sh', '/usr/bin/env', '/bin/bash', '/bin/dash', '/usr/bin/busybox'];
/** Directories searched for a bare `--exe busybox` / Entrypoint/Cmd name. */
const PATH_DIRS = ['/bin', '/usr/bin', '/sbin', '/usr/sbin', '/'];

const USAGE = `usage: node tools/x64-docker-guest.mjs <ref|url> [options]
       node tools/x64-docker-guest.mjs <local-image[:tag]|image-id> [options]
       node tools/x64-docker-guest.mjs --rootfs <dir> [options]
       node tools/x64-docker-guest.mjs --image-tar <rootfs.tar> [options]
       node tools/x64-docker-guest.mjs --elf <static-elf> [options]

input
  <ref|url>             alpine:3.22 | docker.io/library/busybox:1.36.1-musl |
                        ghcr.io/org/img:tag | docker://<ref> |
                        https://<registry>/v2/<repo>/manifests/<tag-or-digest>
  <local-image>         my-local-image:1.0 | 9bf0751cbb6f | sha256:<64 hex>
                        a plain ref is looked up on the local docker daemon
                        first; a hit is used verbatim and never pulled
  --rootfs <dir>        use an already-extracted rootfs (no docker)
  --image-tar <file>    extract this rootfs tarball (no docker)
  --elf <file>          lift one static x86-64 ELF from the host (no docker):
                        it is staged at /bin/<basename> in a throwaway rootfs,
                        so --exe defaults to it and --firmware/--rootfs behaviour
                        is unchanged.  This is the byte-parity harness input
                        (tools/x64lang-parity.mjs --elf)
  --no-pull             never pull; fail if the image is not available locally
  --pull                always pull before use (refresh an already-local tag)

guest selection
  --exe <path>          guest path of the ELF to lift (default: the image
                        Entrypoint/Cmd argv[0], then /bin/busybox, /bin/sh,
                        /usr/bin/env).  A static ELF with no symbol table at
                        all is liftable by synthesis (an x64lang built with
                        tools/x64lang/patches/stripped-entry.patch)
  --allow-dynamic       lift a PT_INTERP dynamic ELF anyway.  It still does not
                        produce a guest today: the runtime has no dynamic
                        loader and the multi-DSO lift stops on an unmodelled
                        musl libc.so instruction ('f2 48 0f 2d', cvtsd2si in
                        llrint) before any DSO function boundary is settled;
                        see docs/x64lang-dynamic-linking.md §3
  --lib <path>          extra x64lang --lib module (repeatable, guest path)
  --lib-path <dir>      x64lang --lib-path dir (repeatable, guest path)

output
  --backend <direct|ir> code generator (default direct).  direct is x64lang's
                        wasm32 encoder: one \`x64lang --backend=direct
                        --soft-mmu --lift-all\` command writes the guest, no
                        LLVM IR and no wasm-ld, and the module imports only
                        linux.syscall plus the runtime's two diagnostics (it
                        carries its own runtime and its own soft-MMU window
                        table).  ir is the old pipeline:
                        \`--backend=ir --lift-all --soft-mmu\` + wasm-ld via
                        build-guest-fast.sh.  There is no auto and no silent
                        fallback: an instruction the direct backend cannot
                        lower is a hard error with the address, the opcode
                        bytes and the mnemonic.  Precedence: --backend flag >
                        $X64LANG_BACKEND > default; the environment variable
                        accepts only direct|ir (as x64lang does).
  --out <file>          wasm guest (default ./guest.wasm)
  --gzip                also write <out>.gz (gzip -9 -n)
  --firmware <file>     also pack the image rootfs as <file> (.c6img.gz, the
                        page's firmware upload format)
  --opt <O0|O1|O2|Oz>   wasm link optimisation (default Oz)
  --argv <a,b,c>        the process argv the direct module bakes into its
                        initial stack (comma-separated; default: the image's
                        Entrypoint+Cmd, else the entry ELF's basename).  A
                        direct guest has no host argv: build the artifact for
                        the argv it will run with.  The ir guest takes argv
                        from createRuntime(), so this is a warning there.
  --split <N|auto>      build-guest-fast IR split (default: its own default)
  --jobs <N>            build-guest-fast parallel part compiles (default 8)
  --dry-run             resolve + export the rootfs and print the summary, but
                        do not lift or link (no x64lang/wasm toolchain needed)
  --keep                keep the temp rootfs and work dir
  --json                print one machine-readable JSON summary object

profile
  --fork                keep the fork-enabled shell profile (the default; it
                        also forces the shell profile for a uya-agent* ELF)
  --asyncify            run wasm-opt --asyncify over the linked wasm (guest
                        fork() needs it; the page's shell guest uses it)

toolchain
  --x64lang <bin>       x64lang compiler (default $X64LANG_BIN, PATH, or
                        /tmp/x64lang-final/x64lang/build/x64lang)
  --runtime-dir <dir>   dir with x64_runtime.c/x64_mmu.c (default: the x64lang
                        tree's wasm/)
  --docker <path>       docker executable (default $DOCKER or "docker")
  --tar <path>          tar executable (default $TAR or "tar")
  --max-bytes <n|K|M|G> refuse a rootfs/exported tar larger than this
  --help                this text

profiles (build-guest-fast.sh)
  shell (default)  -DX64_LINUX_ABI=1 -DX64_SOFT_MMU=1 -DX64_ENABLE_FORK=1
  agent            only when the lifted ELF is \`uya-agent*\`: -DX64_HOST_ARGV=1,
                   no asyncify.  The shipped TUI also needs its compile-time
                   argv header, which this tool does not add.

local-first: a plain image ref is probed against the local docker daemon with
\`docker image inspect\` before any registry normalization or pull, so
\`my-local-image:1.0\`, a bare image id or \`sha256:<64 hex>\` is used exactly as
typed.  A local miss falls back to normalizeImageRef() + \`docker pull\` unless
--no-pull; --pull always pulls.

note: the entry ELF must be static (no PT_INTERP); dynamic images are refused
because the runtime has no dynamic loader AND the multi-DSO lift is not usable
yet.  Measured 2026-12-07 on the stock alpine pair (/bin/busybox +
libc.musl-x86_64.so.1, docs/x64lang-dynamic-linking.md §3): the lift stops at
'f2 48 0f 2d' (cvtsd2si) in musl libc 'llrint' (libc+0x549a1) — the loader
prelude is never reached — and behind it musl's .dynsym cannot bound its own
functions (memcpy/memset are st_size=0), so a dynamic image still produces no
guest.  A static ELF with NO symbol table
at all (fully stripped: no .symtab and no .dynsym) is accepted — x64lang
synthesises its entry/init/fini/IFUNC/direct-call seeds from the code, which
requires a compiler carrying tools/x64lang/patches/stripped-entry.patch (an
older x64lang fails the lift with a hint).  A symbol table that exists but has
no FUNC entries is still refused.  See docs/x64lang-docker-guest.md.
`;

/* ------------------------------------------------------------------ errors -- */

class BuildError extends Error {
	constructor(message, code = 'EBUILD', hints = []) {
		super(message);
		this.name = 'BuildError';
		this.code = code;
		this.hints = hints;
	}
}

function fail(code, message, hints = []) {
	return new BuildError(message, code, hints);
}

/* ------------------------------------------- backend selection and hints -- */

/** Delivered code generators.  `direct` is x64lang's own default; `ir` is the
 * old lift + LLVM/wasm-ld pipeline.  Both take `--soft-mmu`; x64lang has no
 * `auto` any more (a bare `--backend=auto` is a usage error there too). */
export const BACKEND_MODES = ['direct', 'ir'];
export const BACKEND_DEFAULT = 'direct';
/** Lines of x64lang stderr kept in an error message / classification result. */
const STDERR_TAIL_LINES = 6;

/**
 * Effective backend, with the documented precedence:
 *   `--backend` flag  >  `$X64LANG_BACKEND`  >  BACKEND_DEFAULT (`direct`).
 * `env` is a parameter (defaulting to process.env) so callers and tests never
 * have to mutate the real environment.  Both the flag and the environment
 * variable accept `direct|ir` only: `auto` was removed from x64lang
 * (docs/x64lang-backend-default.md) and is a usage error here as well.
 * Returns `{backend, source}` with source 'flag' | 'env' | 'default'.
 */
export function resolveBackend(flag, env = process.env) {
	const envValue = env && typeof env.X64LANG_BACKEND === 'string' ? env.X64LANG_BACKEND.trim() : '';
	if (flag !== null && flag !== undefined) {
		const value = String(flag).trim().toLowerCase();
		if (!BACKEND_MODES.includes(value)) {
			throw fail('EUSAGE', `--backend must be direct or ir, got ${JSON.stringify(String(flag))}`);
		}
		return { backend: value, source: 'flag' };
	}
	if (envValue !== '') {
		const value = envValue.toLowerCase();
		if (!BACKEND_MODES.includes(value)) {
			throw fail('EUSAGE', `X64LANG_BACKEND must be direct or ir, got ${JSON.stringify(envValue)}`);
		}
		return { backend: value, source: 'env' };
	}
	return { backend: BACKEND_DEFAULT, source: 'default' };
}

/**
 * `x64lang` argv for the direct encoder (the default).  One command writes the
 * guest: no IR output, no wasm-ld.  `--soft-mmu` is passed like the IR path
 * does (D5): the direct emitter then translates every guest address through
 * the emitted window table (`__w_win_table`) instead of mapping it 1:1, which
 * is what makes a real guest's stack, brk and mmap fit in one wasm32 memory.
 * `--argv` is the process argv the module bakes into its initial stack; the
 * direct artifact has no host to inherit one from.
 */
export function x64langDirectArgs({ elf, out, argv = [], stats = true }) {
	const args = [elf, '--backend=direct', '--soft-mmu', '--lift-all'];
	if (argv.length) args.push('--argv', argv.join(','));
	args.push('-o', out);
	if (stats) args.push('--stats');
	return args;
}

/**
 * `x64lang` argv for the IR pipeline.  It gets `--soft-mmu` too (the lift
 * assumes it) and is the only one that can lift multi-DSO guests
 * (`--lib` / `--lib-path`).  Its argv comes from createRuntime(), not from
 * the artifact, so no `--argv` here.
 */
export function x64langIrArgs({ elf, out, libs = [], libPaths = [], stats = true }) {
	const args = [elf, '--backend=ir', '--lift-all', '--soft-mmu'];
	for (const lib of libs) args.push('--lib', lib);
	for (const dir of libPaths) args.push('--lib-path', dir);
	args.push('-o', out);
	if (stats) args.push('--stats');
	return args;
}

/** Failure classes the hint selector recognises. */
export const HINT_CLASSES = {
	STRIPPED: 'stripped-entry',
	UNSUPPORTED_INSN: 'unsupported-instruction',
	DYNAMIC: 'dynamic-elf',
	STALE: 'stale-x64lang',
	UNKNOWN: 'unknown',
};

const STRIPPED_HINT =
	'the lift needs stripped-entry/IFUNC synthesis for this ELF: apply ' +
	'tools/x64lang/patches/stripped-entry.patch and rebuild the compiler (see tools/x64lang/README.md)';
const UNSUPPORTED_INSN_HINT = 'use --backend=ir to fall back until the instruction is covered';
const DYNAMIC_HINT_STATIC =
	'the wasm runtime has no dynamic loader (AT_BASE=0): only static, self-contained ELFs lift';
const DYNAMIC_HINT_MULTI =
	'dynamic images need the multi-DSO lift (--lib/--lib-path), which is not usable yet: the measured ' +
	'first blocker is an unmodelled musl libc.so instruction (`f2 48 0f 2d` cvtsd2si in llrint) and ' +
	'open DSO function boundaries — see docs/x64lang-dynamic-linking.md §3';
/* Not a suggestion to switch backends: both backends take --soft-mmu today, so
 * this line means the *toolchain* is older than the tool. */
const STALE_HINT =
	'this x64lang predates --soft-mmu on the direct backend (D5 closed): rebuild x64lang, ' +
	'see docs/x64lang-backend-default.md';

/**
 * Classify a failed `x64lang` run from its stderr.  The returned `diagnostic`
 * is the (untouched) tail of that stderr; `hints` is empty for anything we do
 * not recognise, because a wrong suggestion is worse than none.  Order:
 * unsupported instruction, dynamic ELF, stripped synthesis, stale toolchain,
 * then unknown.  There is no "no soft-MMU model yet (D5)" class: both backends
 * take `--soft-mmu` now (D5 closed), so the old "--soft-mmu is IR-only"
 * diagnostic can only come from an x64lang built before that.
 */
export function classifyX64langFailure(stderr, { backend = 'direct' } = {}) {
	const text = String(stderr || '');
	const diagnostic = text.trim().split('\n').slice(-STDERR_TAIL_LINES).join('\n');
	const result = (level, hints) => ({ class: level, backend, diagnostic, hints });
	if (/unsupported by the direct backend|unsupported instruction|direct backend[^\n]*(?:cannot|does not|doesn't) (?:encode|cover|support)/i.test(text)) {
		return result(HINT_CLASSES.UNSUPPORTED_INSN, [UNSUPPORTED_INSN_HINT]);
	}
	if (/PT_INTERP|dynamic loader|interpreter|DT_NEEDED|DT_RELR|\bld-musl|\bld\.so/i.test(text)) {
		return result(HINT_CLASSES.DYNAMIC, [DYNAMIC_HINT_STATIC, DYNAMIC_HINT_MULTI]);
	}
	if (/entry point is not the start of a sized function|no \.symtab|no symbol table|stripped[- ]entry|IFUNC|needs function symbols/i.test(text)) {
		return result(HINT_CLASSES.STRIPPED, [STRIPPED_HINT]);
	}
	if (/--soft-mmu only exists on the IR path|direct backend maps guest addresses 1\s*:\s*1/i.test(text)) {
		return result(HINT_CLASSES.STALE, [STALE_HINT]);
	}
	return result(HINT_CLASSES.UNKNOWN, []);
}

/* ------------------------------------------------------------------- utils -- */

function now() {
	return Date.now();
}

/* Every timing is optional: a phase that never ran has no number.  Print
 * `n/a` for an unknown one rather than `NaNs`. */
export function toSecs(ms) {
	return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : 'n/a';
}

function humanBytes(n) {
	if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)}GB`;
	if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)}MB`;
	if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
	return `${n}B`;
}

function sha256File(file) {
	const hash = createHash('sha256');
	const fd = fs.openSync(file, 'r');
	try {
		const buf = Buffer.allocUnsafe(1 << 20);
		let n;
		while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest('hex');
}

function log(message) {
	process.stderr.write(`x64-docker-guest: ${message}\n`);
}

function ensureDir(dir) {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** Best-effort free-space guard before the (large) lifted IR is written. */
function ensureFreeSpace(dir, needBytes, label) {
	if (!Number.isFinite(needBytes) || needBytes <= 0) return;
	let st;
	try {
		st = fs.statfsSync(dir);
	} catch {
		return; /* statfs unavailable: let the write report the real error */
	}
	const free = st.bavail * st.bsize;
	if (free < needBytes) {
		throw fail('ENOSPC', `${label}: only ${humanBytes(free)} free on ${dir}, need about ${humanBytes(needBytes)}`, [
			'free space, or point C6X_GUEST_WORK (or TMPDIR) at a bigger filesystem',
		]);
	}
}

/** Rough lifted-IR size from the ELF size (measured ~30x for small guests,
 * ~10x for the 100 MB+ agent; capped at 4 GB). */
function estimateWorkBytes(elfBytes) {
	return Math.min(4 * 1024 ** 3, Math.max(96 * 1024 ** 2, elfBytes * 35)) + 32 * 1024 ** 2;
}

function dockerBin(explicit) {
	return explicit || process.env.DOCKER || 'docker';
}

function findExecutable(candidates, label) {
	for (const candidate of candidates) {
		if (!candidate) continue;
		const abs = path.resolve(candidate);
		try {
			fs.accessSync(abs, fs.constants.X_OK);
			if (fs.statSync(abs).isFile()) return abs;
		} catch {
			/* keep looking */
		}
	}
	return null;
}

/* --------------------------------------------------------------- arguments -- */

/** CLI parser (exported so the hermetic argv tests can assert defaults). */
export function parseArgs(argv) {
	const opts = {
		ref: null,
		exe: null,
		out: DEFAULT_OUT,
		x64lang: null,
		runtimeDir: null,
		fork: false,
		asyncify: false,
		gzip: false,
		firmware: null,
		rootfs: null,
		imageTar: null,
		elf: null,
		/* null = not given: resolveBackend() then applies $X64LANG_BACKEND or
		 * the direct default (never bake the default in here, or env could not
		 * win). */
		backend: null,
		noPull: false,
		pull: false,
		dryRun: false,
		keep: false,
		json: false,
		opt: 'Oz',
		/* null = not given: buildGuest() then bakes the image's
		 * Entrypoint+Cmd (or the entry ELF's basename) for the direct module. */
		argv: null,
		split: null,
		jobs: null,
		allowDynamic: false,
		docker: null,
		tar: null,
		maxBytes: 0,
		libs: [],
		libPaths: [],
		help: false,
	};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const need = (name) => {
			const v = argv[i + 1];
			if (v === undefined || (v.startsWith('--') && v.length > 2)) throw fail('EUSAGE', `${name} needs a value`);
			i++;
			return v;
		};
		switch (arg) {
			case '--exe':
				opts.exe = need('--exe');
				break;
			case '--elf':
				opts.elf = need('--elf');
				break;
			case '--backend':
				opts.backend = need('--backend');
				break;
			case '--out':
			case '-o':
				opts.out = need('--out');
				break;
			case '--x64lang':
				opts.x64lang = need('--x64lang');
				break;
			case '--runtime-dir':
				opts.runtimeDir = need('--runtime-dir');
				break;
			case '--fork':
				opts.fork = true;
				break;
			case '--asyncify':
				opts.asyncify = true;
				break;
			case '--gzip':
				opts.gzip = true;
				break;
			case '--firmware':
				opts.firmware = need('--firmware');
				break;
			case '--rootfs':
				opts.rootfs = need('--rootfs');
				break;
			case '--image-tar':
				opts.imageTar = need('--image-tar');
				break;
			case '--no-pull':
				opts.noPull = true;
				break;
			case '--pull':
				opts.pull = true;
				break;
			case '--dry-run':
				opts.dryRun = true;
				break;
			case '--keep':
				opts.keep = true;
				break;
			case '--json':
				opts.json = true;
				break;
			case '--allow-dynamic':
				opts.allowDynamic = true;
				break;
			case '--opt': {
				const value = need('--opt');
				if (!/^(O0|O1|O2|O3|Oz)$/.test(value)) {
					throw fail('EUSAGE', `--opt must be one of O0|O1|O2|O3|Oz, got ${JSON.stringify(value)}`);
				}
				opts.opt = value;
				break;
			}
			case '--argv': {
				/* x64lang's own spelling: one comma-separated list.  An argument
				 * that itself contains a comma cannot be expressed — the same
				 * limit x64lang's --argv has. */
				const value = need('--argv');
				opts.argv = value === '' ? [] : value.split(',');
				break;
			}
			case '--split': {
				const value = need('--split');
				if (value !== 'auto' && !/^[1-9][0-9]*$/.test(value)) {
					throw fail('EUSAGE', `--split must be a positive integer or auto, got ${JSON.stringify(value)}`);
				}
				opts.split = value;
				break;
			}
			case '--jobs': {
				const value = need('--jobs');
				if (!/^[1-9][0-9]*$/.test(value)) throw fail('EUSAGE', `--jobs must be a positive integer, got ${JSON.stringify(value)}`);
				opts.jobs = value;
				break;
			}
			case '--lib':
				opts.libs.push(need('--lib'));
				break;
			case '--lib-path':
				opts.libPaths.push(need('--lib-path'));
				break;
			case '--max-bytes':
				opts.maxBytes = parseBytes(need('--max-bytes'), '--max-bytes');
				break;
			case '--docker':
				opts.docker = need('--docker');
				break;
			case '--tar':
				opts.tar = need('--tar');
				break;
			case '--ref':
				opts.ref = need('--ref');
				break;
			case '--help':
			case '-h':
				opts.help = true;
				break;
			default:
				/* x64lang spells it --backend=direct; accept both forms here so a
				 * caller can pass the compiler's own flag through unchanged. */
				if (arg.startsWith('--backend=')) {
					opts.backend = arg.slice('--backend='.length);
					break;
				}
				if (arg.startsWith('-') && arg !== '-') throw fail('EUSAGE', `unknown option ${arg} (try --help)`);
				positional.push(arg);
		}
	}
	if (!opts.ref && positional.length === 1) opts.ref = positional[0];
	else if (positional.length > 1) throw fail('EUSAGE', `too many positional arguments: ${positional.join(' ')}`);
	if (opts.pull && opts.noPull) throw fail('EUSAGE', '--pull and --no-pull are mutually exclusive');
	const inputs = [opts.ref, opts.rootfs, opts.imageTar, opts.elf].filter(Boolean);
	if (inputs.length > 1) throw fail('EUSAGE', 'pass exactly one input: an image ref/URL, --rootfs, --image-tar, or --elf');
	if (inputs.length === 0 && !opts.help) throw fail('EUSAGE', 'no input: pass an image ref/URL, --rootfs <dir>, --image-tar <file>, or --elf <static-elf>');
	if (opts.firmware === '') throw fail('EUSAGE', '--firmware needs a file name');
	/* Validate the flag here so a typo fails before any docker/x64lang work;
	 * when it is absent the env/default is resolved in buildGuest(). */
	if (opts.backend !== null) opts.backend = resolveBackend(opts.backend, {}).backend;
	return opts;
}

/* ------------------------------------------------------- rootfs resolution -- */

/**
 * Resolve a guest path to the real node *inside* `rootDir`, following symlinks
 * with the guest's own rules (absolute targets restart at the rootfs root,
 * `..` never escapes it).  Returns `{guestPath, hostPath, stat}` or `{err}`;
 * the caller decides whether a file or a directory is acceptable.
 */
function resolveGuestPath(rootDir, guestPath, maxHops = 40) {
	let guest = path.posix.normalize(`/${String(guestPath).replace(/^\/+/, '')}`);
	const hops = [];
	for (let n = 0; n <= maxHops; n++) {
		const host = path.join(rootDir, guest.replace(/^\//, ''));
		let stat;
		try {
			stat = fs.lstatSync(host);
		} catch {
			return { err: 'ENOENT', guestPath: guest, hops };
		}
		if (stat.isSymbolicLink()) {
			let target;
			try {
				target = fs.readlinkSync(host);
			} catch {
				return { err: 'EIO', guestPath: guest, hops };
			}
			guest = path.posix.isAbsolute(target)
				? path.posix.normalize(target)
				: path.posix.normalize(path.posix.join(path.posix.dirname(guest), target));
			hops.push({ guestPath: guest, target });
			continue;
		}
		return { guestPath: guest, hostPath: host, stat, hops };
	}
	return { err: 'ELOOP', guestPath: guest, hops };
}

/** Guest paths a config argv[0] or a bare `--exe` name can mean. */
function guestCandidates(name) {
	if (name.startsWith('/')) return [name];
	return PATH_DIRS.map((dir) => (dir === '/' ? `/${name}` : `${dir}/${name}`));
}

/* ------------------------------------------------------------ ELF reading -- */

function readelf(args, file) {
	const res = spawnSync('readelf', [...args, file], {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
	});
	if (res.error) {
		throw fail('EREADELF', `cannot run readelf (${res.error.message})`, [
			'install binutils (readelf) and put it on PATH',
		]);
	}
	if (res.status !== 0) {
		throw fail('EREADELF', `readelf ${args.join(' ')} ${file} failed: ${String(res.stderr || '').trim()}`);
	}
	return res.stdout;
}

/**
 * ELF facts that decide whether the lift can succeed: class/machine from
 * `readelf -h`, PT_INTERP/DT_NEEDED from `readelf -l`/`-d`, and the number of
 * FUNC symbols from `readelf -s`/`--dyn-syms`.  readelf runs with LC_ALL=C so
 * the patterns are locale-independent.
 */
export function readElfInfo(file) {
	const header = readelf(['-h'], file);
	const program = readelf(['-l'], file);
	const dynamic = readelf(['-d'], file);
	const sections = readelf(['-SW'], file);

	const classMatch = /Class:\s+(\S+)/.exec(header);
	const machineMatch = /Machine:\s+(.+)$/m.exec(header);
	const typeMatch = /Type:\s+(\S+)/.exec(header);
	const entryMatch = /Entry point address:\s+(0x[0-9a-fA-F]+)/.exec(header);
	const interpMatch = /Requesting program interpreter:\s*([^\]\n]+)/.exec(program);
	const interpreter = interpMatch ? interpMatch[1].trim() : (/(^|\n)\s*INTERP\s/.test(program) ? '(unnamed interpreter)' : null);
	const needed = [...dynamic.matchAll(/\(NEEDED\)\s+Shared library:\s*\[([^\]]+)\]/g)].map((m) => m[1]);

	let funcSymbols = 0;
	for (const args of [['-sW'], ['--dyn-syms', '-W']]) {
		let out = '';
		try {
			out = readelf(args, file);
		} catch {
			continue; /* no such table */
		}
		for (const line of out.split('\n')) {
			if (/^\s*\d+:\s+[0-9a-fA-F]+\s+\d+\s+FUNC\s/.test(line)) funcSymbols++;
		}
	}
	const hasSymtab = /\.symtab\b/.test(sections);
	const hasDynsym = /\.dynsym\b/.test(sections);
	return {
		class: classMatch ? classMatch[1] : null,
		machine: machineMatch ? machineMatch[1].trim() : null,
		type: typeMatch ? typeMatch[1] : null,
		entry: entryMatch ? entryMatch[1] : null,
		interpreter,
		needed,
		hasSymtab,
		hasDynsym,
		/* no .symtab and no .dynsym: a fully stripped ELF, which a patched
		 * x64lang lifts by synthesising the entries from the code */
		stripped: !hasSymtab && !hasDynsym,
		funcSymbols,
		static: !interpreter,
	};
}

/**
 * Validate one candidate ELF for the lift.  Throws a BuildError describing the
 * first blocker so the caller can report it (explicit --exe) or keep looking
 * (auto selection).  A static ELF with no symbol table at all is accepted: the
 * entries are synthesised from the code by an x64lang carrying
 * tools/x64lang/patches/stripped-entry.patch.  Only a symbol table that exists
 * but carries no FUNC entry is still refused.
 */
function validateExecutable(hostFile, guestPath, opts) {
	const stat = fs.statSync(hostFile);
	if (stat.size === 0) throw fail('EBADELF', `${guestPath}: empty file`);
	const elf = readElfInfo(hostFile);
	if (elf.class !== 'ELF64') {
		throw fail('EBADELF', `${guestPath}: ${elf.class || 'unknown ELF class'}, x64lang needs a 64-bit (ELF64) x86-64 executable`);
	}
	if (!/X86-64/.test(elf.machine || '')) {
		throw fail('EBADELF', `${guestPath}: machine ${JSON.stringify(elf.machine)}, expected x86-64 (EM_X86_64)`);
	}
	if (elf.interpreter || !elf.static) {
		const needed = elf.needed.length ? `, DT_NEEDED ${elf.needed.join(', ')}` : '';
		/* Measured, not assumed (docs/x64lang-dynamic-linking.md §3): for the
		 * stock alpine pair the lift dies long before AT_BASE matters, on an
		 * unmodelled SSE2 conversion inside musl's libc.so, and the DSO's
		 * .dynsym cannot bound its own functions (memset is st_size=0).  The
		 * message names that, so a reader is not sent hunting for a loader. */
		const message =
			`${guestPath}: dynamic ELF (PT_INTERP ${elf.interpreter || '(unnamed)'}${needed}); ` +
			'x64lang lifts static/self-contained ELFs only — the wasm runtime has no dynamic loader, ' +
			'and the multi-DSO lift is not usable yet: measured 2026-12-07 the lift of the stock ' +
			'alpine pair stops at `f2 48 0f 2d` (cvtsd2si) in musl libc `llrint` (libc+0x549a1), ' +
			'and behind it the DSO function-boundary problem is open, so no guest is produced';
		if (!opts.allowDynamic) {
			throw fail('EDYNAMIC', message, [
				'use an image whose entry binary is static (a `-musl`/`-uclibc` static build, a Go static binary, ...), ' +
					'or pass --exe with a static program from the same rootfs',
				'--allow-dynamic lifts it anyway for inspection, but the lift still stops at the same ' +
					'unmodelled-instruction/dynsym-boundary point (no wasm is written)',
				'multi-DSO lifting (x64lang --lib / --lib-path) is the open follow-up, with the measured ' +
					'first blocker and its size in docs/x64lang-dynamic-linking.md §3–§5',
			]);
		}
	}
	if (elf.funcSymbols === 0 && !elf.stripped) {
		/* a table exists but names no function: still not liftable (a symbol-less
		 * static ELF, i.e. no table at all, is accepted above) */
		throw fail('ESTRIPPED', `${guestPath}: the symbol table has no FUNC entries; x64lang needs function symbols to find code`, [
			'use an unstripped build of the same program (a static busybox built with symbols works)',
			'common official images strip their binaries, so busybox/most distro binaries cannot be lifted',
		]);
	}
	return { elf, stat };
}

/* --------------------------------------------------------- x64lang helpers -- */

export function resolveX64lang(explicit) {
	if (explicit) {
		const abs = findExecutable([explicit], 'x64lang');
		if (!abs) throw fail('EX64LANG', `--x64lang ${explicit} is not an executable file`);
		return abs;
	}
	const env = process.env.X64LANG_BIN;
	const which = spawnSync('sh', ['-c', 'command -v x64lang'], { encoding: 'utf8' });
	const fromPath = which.status === 0 ? which.stdout.trim() : '';
	const found = findExecutable(
		[
			env,
			fromPath,
			'/tmp/x64lang-final/x64lang/build/x64lang',
			path.join(HERE, '..', '..', 'x64lang', 'build', 'x64lang'),
		],
		'x64lang'
	);
	if (!found) {
		throw fail('EX64LANG', 'x64lang compiler not found', [
			'pass --x64lang <path> or set X64LANG_BIN',
			'build the compiler first (x64lang ./build.sh)',
		]);
	}
	return found;
}

/**
 * The guest artifact records which x64lang lifted it.
 *
 * A direct guest *is* the compiler's output: two x64lang builds that lower the
 * same ELF differently produce two different programs. That is not theory --
 * x64lang 54747b8 changed how a guest indirect jump is dispatched
 * (`wasm direct: dispatch an indirect jump through the funcref table`), and a
 * ~40 MB parity guest lifted before it faults inside uclibc's `memmove` (the
 * jump table in `bb_show_usage`) with `bad guest address 0x7fffff00fff8
 * width 0x8` for **303 of 405** applets -- while the very same ELF, same
 * `--argv`, same adapter and same native side is byte-identical once it is
 * lifted again. A stale `build/parity/guest.wasm` therefore reads as a corpus
 * full of emitter bugs, so the artifact carries its provenance and the corpus
 * refuses (or rebuilds) one that does not match the x64lang in use.
 */
export function guestStampPath(outFile) {
	return `${path.resolve(outFile)}.stamp.json`;
}

export function x64langIdentity(explicit) {
	const bin = resolveX64lang(explicit);
	let version = '';
	try {
		const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
		if (r.status === 0) version = String(r.stdout).trim().split('\n')[0];
	} catch {
		/* the hash below is the identity; the version is for humans */
	}
	return { path: bin, size: fs.statSync(bin).size, sha256: sha256File(bin), version };
}

export function readGuestStamp(outFile) {
	try {
		return JSON.parse(fs.readFileSync(guestStampPath(outFile), 'utf8'));
	} catch {
		return null;
	}
}

/**
 * Why `stamp` cannot vouch for the guest at `outFile` under `identity`, or ''
 * when it can.  An unknown `identity` (no x64lang on this host) only checks
 * that the wasm on disk is the one the stamp was written for.
 */
export function guestStampProblem(stamp, identity, outFile) {
	if (!stamp || typeof stamp !== 'object') return 'no stamp: built by an unknown x64lang';
	const x = stamp.x64lang;
	if (!x || typeof x.sha256 !== 'string') return 'the stamp names no x64lang';
	if (identity && identity.sha256 && x.sha256 !== identity.sha256) {
		return `lifted by a different x64lang (stamp ${x.version || x.sha256.slice(0, 12)}, ` +
			`in use ${identity.version || identity.sha256.slice(0, 12)})`;
	}
	if (outFile && fs.existsSync(outFile)) {
		const g = stamp.guest;
		if (!g || g.sha256 !== sha256File(outFile)) return 'the wasm does not match the stamp (edited by hand?)';
	}
	return '';
}

function resolveRuntimeDir(explicit, x64langBin) {
	const candidates = [];
	if (explicit) candidates.push(path.resolve(explicit));
	if (process.env.X64LANG_RUNTIME_DIR) candidates.push(path.resolve(process.env.X64LANG_RUNTIME_DIR));
	candidates.push(path.resolve(path.dirname(x64langBin), '..', 'wasm'));
	candidates.push('/tmp/x64lang-final/x64lang/wasm');
	for (const dir of candidates) {
		try {
			if (fs.statSync(path.join(dir, 'x64_runtime.c')).isFile() && fs.statSync(path.join(dir, 'x64_mmu.c')).isFile()) {
				return dir;
			}
		} catch {
			/* next */
		}
	}
	throw fail(
		'ERUNTIME',
		`x64_runtime.c / x64_mmu.c not found${explicit ? ` in --runtime-dir ${explicit}` : ''}`,
		['pass --runtime-dir <x64lang tree>/wasm or set X64LANG_RUNTIME_DIR']
	);
}

function dockerImageConfig(ref, docker) {
	const res = spawnSync(dockerBin(docker), ['image', 'inspect', '--format', '{{json .Config}}', ref], {
		encoding: 'utf8',
		maxBuffer: 16 << 20,
	});
	if (res.error) throw fail('EDOCKER', `cannot run docker (${res.error.message})`);
	if (res.status !== 0) throw fail('EDOCKER', `docker image inspect ${ref} failed: ${String(res.stderr || '').trim()}`);
	let cfg;
	try {
		cfg = JSON.parse(String(res.stdout || '{}').trim() || '{}');
	} catch (err) {
		throw fail('EDOCKER', `cannot parse docker image config for ${ref}: ${err.message}`);
	}
	return {
		entrypoint: Array.isArray(cfg.Entrypoint) ? cfg.Entrypoint : [],
		cmd: Array.isArray(cfg.Cmd) ? cfg.Cmd : [],
		env: Array.isArray(cfg.Env) ? cfg.Env : [],
		workingDir: typeof cfg.WorkingDir === 'string' ? cfg.WorkingDir : null,
	};
}

function isAgentElf(guestPath) {
	return /^uya-agent(?:[-._].*)?$/i.test(path.posix.basename(guestPath));
}

/* ---------------------------------------------------------- exec selection -- */

/**
 * Pick the ELF to lift and validate it.  With `--exe` the path must resolve
 * (a miss or a dynamic/unliftable ELF is fatal).  Otherwise the image config's
 * Entrypoint/Cmd argv[0] is tried first, then a small candidate list; the
 * first *liftable* (static; stripped static counts, it is synthesised)
 * candidate wins and the first failure is reported when none does.
 */
function selectExecutable(rootfs, opts, config) {
	const tried = [];
	const failures = [];

	function consider(rawName, source) {
		for (const candidate of guestCandidates(rawName)) {
			const resolved = resolveGuestPath(rootfs, candidate);
			if (resolved.err) {
				tried.push(`${candidate} (${resolved.err})`);
				continue;
			}
			if (!resolved.stat.isFile()) {
				tried.push(`${candidate} (not a file)`);
				continue;
			}
			try {
				const validated = validateExecutable(resolved.hostPath, resolved.guestPath, opts);
				return {
					guestPath: resolved.guestPath,
					hostPath: resolved.hostPath,
					size: validated.stat.size,
					sha256: sha256File(resolved.hostPath),
					auto: source !== 'exe',
					selection: source,
					elf: validated.elf,
					hops: resolved.hops,
				};
			} catch (err) {
				if (!(err instanceof BuildError)) throw err;
				const reason = err.code === 'EDYNAMIC' ? 'dynamic' : err.code === 'ESTRIPPED' ? 'stripped' : 'not liftable';
				if (!failures.some((f) => f.candidate === resolved.guestPath)) {
					failures.push({ candidate: resolved.guestPath, error: err });
					log(`${resolved.guestPath}: ${reason}`);
				}
				return null;
			}
		}
		return null;
	}

	if (opts.exe) {
		const chosen = consider(opts.exe, 'exe');
		if (chosen) return chosen;
		const first = failures[0];
		if (first) throw first.error;
		throw fail('ENOEXE', `--exe ${opts.exe} is not a file inside the image rootfs`, [
			`tried: ${tried.join(', ') || '(no candidates)'}`,
		]);
	}

	const configNames = [];
	for (const argv of [config?.entrypoint, config?.cmd]) {
		if (Array.isArray(argv) && argv.length > 0 && typeof argv[0] === 'string') configNames.push(argv[0]);
	}
	const names = [];
	for (const name of [...configNames, ...EXE_CANDIDATES]) {
		if (!names.includes(name)) names.push(name);
	}
	for (const name of names) {
		const chosen = consider(name, configNames.includes(name) ? 'config' : 'candidate');
		if (chosen) return chosen;
	}
	if (failures.length > 0) throw failures[0].error;
	throw fail('ENOEXE', 'no executable ELF found in the image rootfs', [
		`tried: ${tried.join(', ') || '(nothing)'}`,
		'pass --exe <guest path> to name the binary',
	]);
}

function resolveLibs(rootfs, opts) {
	const libs = [];
	for (const lib of opts.libs) {
		const inside = resolveGuestPath(rootfs, lib);
		if (!inside.err && inside.stat.isFile()) {
			libs.push(inside.hostPath);
			continue;
		}
		if (fs.existsSync(lib) && fs.statSync(lib).isFile()) {
			libs.push(path.resolve(lib));
			continue;
		}
		throw fail('ELIB', `--lib ${lib} not found in the image rootfs (${inside.err ?? 'not a file'})`);
	}
	const libPaths = opts.libPaths.map((dir) => {
		const inside = resolveGuestPath(rootfs, dir);
		if (!inside.err && inside.stat.isDirectory()) return inside.hostPath;
		if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return path.resolve(dir);
		throw fail('ELIB', `--lib-path ${dir} not found in the image rootfs (${inside.err ?? 'not a directory'})`);
	});
	return { libs, libPaths };
}

/* ------------------------------------------------------------------ output -- */

function installFile(src, dest) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const part = `${dest}.part-${process.pid}`;
	try {
		fs.copyFileSync(src, part);
		fs.renameSync(part, dest);
	} catch (err) {
		try {
			fs.rmSync(part, { force: true });
		} catch {
			/* ignore */
		}
		throw fail('EINSTALL', `cannot write ${dest}: ${err.message}`);
	}
}

function wasmImports(file) {
	try {
		const module = new WebAssembly.Module(fs.readFileSync(file));
		return WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`);
	} catch (err) {
		log(`warning: cannot read wasm imports from ${file}: ${err.message}`);
		return null;
	}
}

/* ---------------------------------------------------- image input resolving -- */

const URL_REF_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** Hints shown when a local miss has nothing to fall back on. */
function localImageHints(raw) {
	return [
		'pass --pull to fetch it from the registry',
		'offline image tar: docker load < img.tar, then rerun (a loaded image is used locally, never pulled)',
		'or pass --rootfs <dir> / --image-tar <file> to skip docker entirely',
	];
}

/**
 * Local-first image resolution for the docker path.
 *
 * A plain ref (everything that is not a URL) is probed on the local daemon
 * with `docker image inspect --format '{{.Id}}'` *before* any registry
 * normalization or pull, so local-only names, bare image IDs and
 * `sha256:<64 hex>` IDs work as typed.  A hit returns
 * `{source: 'local', ref: <verbatim>, imageId, refInfo: null}` and the caller
 * hands exactly `ref` to `docker create`/`export` with no pull.
 *
 * A miss (or `--pull`, which forces refresh semantics) falls back to
 * `normalizeImageRef()` + `docker pull`.  If the string cannot be parsed as a
 * registry reference the error is a clean `EUSAGE` (exit 2), not a confusing
 * registry parse failure.
 *
 * `opts` : `{docker, pull, noPull}`.
 */
export function resolveDockerInput(raw, opts = {}) {
	if (opts.pull && opts.noPull) throw fail('EUSAGE', '--pull and --no-pull are mutually exclusive');
	if (typeof raw !== 'string') throw fail('EUSAGE', 'the image reference must be a string');
	const urlLike = URL_REF_RE.test(raw);
	/* URLs keep the registry path (and its normalization) only. */
	if (!urlLike) parseLocalImageSpec(raw);

	const probe = !urlLike && !opts.pull ? probeLocalImage(raw, { docker: opts.docker }) : null;
	if (probe && probe.found) {
		return {
			raw,
			/** 'local' = used verbatim off the daemon; 'registry' = normalized */
			source: 'local',
			/** exactly what docker is handed (create/export) */
			ref: raw,
			refInfo: null,
			imageId: probe.shortId ?? shortSha(probe.id),
			probed: true,
		};
	}

	let refInfo;
	try {
		refInfo = normalizeImageRef(raw);
	} catch (err) {
		if (err && err.code === 'EBADREF') {
			throw fail(
				'EUSAGE',
				`image ${JSON.stringify(raw)} is not available locally and is not a valid registry reference: ${err.message}`,
				[
					'pass a local image name/tag as `docker images` shows it, an image id (9bf0751cbb6f), or sha256:<64 hex>',
					...localImageHints(raw).slice(1),
				]
			);
		}
		throw err;
	}
	return { raw, source: 'registry', ref: refInfo.ref, refInfo, imageId: null, probed: !urlLike && !opts.pull };
}

/** A refInfo-shaped object for `exportDockerRootfs` when the ref is local-only. */
function localRefInfo(resolved) {
	const name = String(resolved.raw).replace(/^sha256:/i, '');
	return { ref: resolved.ref, repository: name.split('/').pop() || 'image' };
}

/**
 * Export the resolved image rootfs with tools/x64-docker-image.mjs, translating
 * its errors into this tool's vocabulary: a hard local miss becomes
 * `ENOIMAGE` + hints, a failed registry pull is reported as "not available
 * locally" too, and everything else keeps its code.
 */
function exportResolvedImage(resolved, opts) {
	const noPull = resolved.source === 'local' ? true : opts.noPull;
	try {
		return exportDockerRootfs(resolved.refInfo ?? localRefInfo(resolved), {
			noPull,
			keep: opts.keep,
			maxBytes: opts.maxBytes,
			docker: opts.docker,
			tar: opts.tar,
		});
	} catch (err) {
		if (err instanceof BuildError) throw err;
		const code = err?.code ?? 'EBUILD';
		const message = String(err?.message ?? err);
		const hints = Array.isArray(err?.hints) ? [...err.hints] : [];
		if (code === 'ENOIMAGE') {
			throw fail(
				'ENOIMAGE',
				`image ${JSON.stringify(resolved.raw)} is not available locally${opts.noPull ? ' (--no-pull)' : ''}`,
				localImageHints(resolved.raw)
			);
		}
		if (code === 'EDOCKER' && /^docker pull failed/.test(message)) {
			throw fail(
				'ENOIMAGE',
				`image ${JSON.stringify(resolved.raw)} is not available locally and the registry pull failed\n${message}`,
				localImageHints(resolved.raw)
			);
		}
		throw fail(code, message, hints);
	}
}

/* -------------------------------------------------------------------- main -- */

/**
 * Programmatic entry point.  Returns the summary object; throws BuildError on
 * any failure (nothing is installed in that case).
 */
export async function buildGuest(inputOpts) {
	/* defaults for programmatic callers (the CLI goes through parseArgs) */
	const opts = {
		exe: null,
		out: DEFAULT_OUT,
		x64lang: null,
		runtimeDir: null,
		fork: false,
		asyncify: false,
		gzip: false,
		firmware: null,
		rootfs: null,
		imageTar: null,
		elf: null,
		/* null = not given: resolveBackend() then applies $X64LANG_BACKEND or
		 * the direct default (never bake the default in here, or env could not
		 * win). */
		backend: null,
		noPull: false,
		pull: false,
		dryRun: false,
		keep: false,
		json: false,
		opt: 'Oz',
		/* null = not given: the image's Entrypoint+Cmd (else the entry ELF's
		 * basename) becomes the argv the direct module bakes. */
		argv: null,
		split: null,
		jobs: null,
		allowDynamic: false,
		docker: null,
		tar: null,
		maxBytes: 0,
		libs: [],
		libPaths: [],
		...inputOpts,
	};
	if (!opts.ref && !opts.rootfs && !opts.imageTar && !opts.elf) {
		throw fail('EUSAGE', 'no input: pass ref, rootfs, imageTar or elf');
	}
	const started = now();
	const timings = {};
	const warnings = [];
	let workDir = null;
	try {
		workDir = fs.mkdtempSync(path.join(ensureDir(WORK_ROOT), 'run-'));
	} catch (err) {
		throw fail('EWORK', `cannot create a work dir under ${WORK_ROOT}: ${err.message}`, [
			'set C6X_GUEST_WORK (or TMPDIR) to a filesystem with room for the lifted IR (~100 MB per small guest)',
		]);
	}
	let refInfo = null;
	/** result of resolveDockerInput(); null for --rootfs / --image-tar */
	let resolved = null;
	let rootfs = null;
	let rootfsCleanup = null;
	let rootfsTempDir = null;
	let imageInfo = null;
	let imageConfig = null;
	let tarPath = null;
	let firmware = null;
	const installed = [];

	/** 'local' | 'registry' | 'rootfs' | 'image-tar' | 'elf' */
	const inputSource = () => (resolved ? resolved.source : opts.imageTar ? 'image-tar' : opts.elf ? 'elf' : 'rootfs');
	const inputMode = () => (resolved ? 'docker' : opts.imageTar ? 'image-tar' : opts.elf ? 'elf' : 'rootfs');
	/** short image id when known (local probe or docker inspect) */
	const shortImageId = () => resolved?.imageId ?? (imageInfo?.id ? shortSha(imageInfo.id) : null);
	const imageSummary = () => {
		if (!resolved) return null;
		return {
			input: resolved.raw,
			/* verbatim for a local hit, canonical registry/repo:tag otherwise */
			normalized: resolved.refInfo ? resolved.refInfo.normalized : resolved.raw,
			ref: resolved.ref,
			source: resolved.source,
			registry: resolved.refInfo?.registry ?? null,
			repository: resolved.refInfo?.repository ?? null,
			tag: resolved.refInfo?.tag ?? null,
			digest: resolved.refInfo?.digest ?? null,
			id: imageInfo?.id ?? null,
			repoDigest: imageInfo?.repoDigest ?? null,
			architecture: imageInfo?.architecture ?? null,
			config: imageConfig,
		};
	};

	const cleanup = () => {
		if (opts.keep) return;
		if (rootfsCleanup) {
			try {
				rootfsCleanup();
			} catch {
				/* best effort */
			}
		}
		try {
			fs.rmSync(workDir, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	};

	try {
		/* ---- 1. resolve the input ---------------------------------------- */
		let t = now();
		if (opts.ref) {
			resolved = resolveDockerInput(opts.ref, { pull: opts.pull, noPull: opts.noPull, docker: opts.docker });
			refInfo = resolved.refInfo;
			if (resolved.source === 'local') {
				log(`image   ${resolved.ref} (local ${resolved.imageId})`);
			} else {
				if (resolved.probed) log(`local   ${resolved.raw} not in the local daemon; using the registry`);
				log(`image   ${refInfo.normalized}`);
			}
		} else if (opts.rootfs) {
			rootfs = path.resolve(opts.rootfs);
			log(`rootfs  ${rootfs}`);
		} else if (opts.elf) {
			/* one host ELF, no docker: stage it inside a throwaway rootfs so the
			 * rest of the pipeline (guest-path resolution, fix-start-sym, --exe
			 * defaults, symlink rules) works exactly as it does for an image. */
			const elfSrc = path.resolve(opts.elf);
			if (!fs.existsSync(elfSrc) || !fs.statSync(elfSrc).isFile()) {
				throw fail('ENOENT', `--elf not found: ${elfSrc}`);
			}
			rootfs = path.join(workDir, 'rootfs');
			ensureDir(path.join(rootfs, 'bin'));
			const base = path.basename(elfSrc);
			const staged = path.join(rootfs, 'bin', base);
			try {
				fs.copyFileSync(elfSrc, staged);
				fs.chmodSync(staged, 0o755);
			} catch (err) {
				throw fail('EELF', `cannot stage ${elfSrc}: ${err.message}`);
			}
			if (!opts.exe) opts.exe = `/bin/${base}`;
			log(`elf     ${elfSrc} -> ${opts.exe} (staged rootfs, no docker)`);
		} else {
			tarPath = path.resolve(opts.imageTar);
			if (!fs.existsSync(tarPath)) throw fail('ENOENT', `--image-tar not found: ${tarPath}`);
			log(`tar     ${tarPath}`);
		}
		timings.resolveMs = now() - t;

		/* ---- 2. export the rootfs ---------------------------------------- */
		t = now();
		if (resolved) {
			const exported = exportResolvedImage(resolved, opts);
			rootfs = exported.rootfs;
			rootfsCleanup = exported.cleanup;
			rootfsTempDir = exported.tempDir;
			imageInfo = exported.image;
			tarPath = exported.tarPath;
			log(`arch    linux/${imageInfo.architecture ?? '?'}  id ${shortSha(imageInfo.id)}`);
		} else if (opts.imageTar) {
			const tarBytes = fs.statSync(tarPath).size;
			if (opts.maxBytes > 0 && tarBytes > opts.maxBytes * 1.05 + (16 << 20)) {
				throw fail('EMAXBYTES', `--image-tar is ${tarBytes} bytes, larger than --max-bytes ${opts.maxBytes}`);
			}
			rootfs = path.join(workDir, 'rootfs');
			extractRootfsTar(tarPath, rootfs, { tar: opts.tar });
		}
		timings.exportMs = now() - t;

		/* ---- 3. image config (exe selection only) ------------------------ */
		if (resolved) {
			try {
				imageConfig = dockerImageConfig(resolved.ref, opts.docker);
			} catch (err) {
				log(`config  unavailable (${err.message}); using the candidate list`);
			}
		}

		/* ---- 3b. --dry-run: stop before the toolchain -------------------- */
		/* resolution + export is what callers want to test/see, and
		 * everything after this point needs the x64lang toolchain */
		if (opts.dryRun) {
			timings.totalMs = now() - started;
			log(`dry-run resolved ${inputSource()} input, no lift/link`);
			return {
				ok: true,
				tool: 'x64-docker-guest',
				dryRun: true,
				mode: inputMode(),
				source: inputSource(),
				input: opts.ref ?? opts.imageTar ?? opts.elf ?? opts.rootfs,
				imageRef: resolved?.ref ?? null,
				imageId: shortImageId(),
				image: imageSummary(),
				rootfs: opts.keep ? rootfs : null,
				exe: null,
				build: null,
				ir: null,
				wasm: null,
				firmware: null,
				warnings,
				timings: {
					resolveMs: timings.resolveMs,
					exportMs: timings.exportMs,
					totalMs: timings.totalMs,
				},
				kept: opts.keep ? { workDir, rootfs, rootfsTempDir } : null,
			};
		}

		/* ---- 4. choose + validate the ELF -------------------------------- */
		t = now();
		const choice = selectExecutable(rootfs, opts, imageConfig);
		timings.selectMs = now() - t;
		if (choice.elf.interpreter && opts.allowDynamic) {
			/* Measured 2026-12-07 (docs/x64lang-dynamic-linking.md §3): a dynamic
			 * lift does not reach the loader at all — it stops inside musl's
			 * libc.so — so the warning says that instead of "traps at startup". */
			warnings.push(`dynamic ELF lifted with --allow-dynamic: no loader in the runtime, and the multi-DSO lift currently stops inside musl libc.so (see docs/x64lang-dynamic-linking.md §3)`);
			log(`warn    ${choice.guestPath} is dynamic; --allow-dynamic was given`);
		}
		log(
			`exe     ${choice.guestPath}  ${humanBytes(choice.size)}  ` +
				`${choice.elf.static ? 'static' : 'dynamic'}${choice.elf.stripped ? ' stripped' : ''} ${choice.elf.class} ${choice.elf.machine}` +
				`  (${choice.selection}${choice.hops.length ? `, ${choice.hops.length} symlink hop(s)` : ''})`
		);
		/* the lifted IR lands in the work dir: fail early with a clear message
		 * instead of x64lang's "short write" when the filesystem is full */
		ensureFreeSpace(WORK_ROOT, estimateWorkBytes(choice.size), 'work dir');

		/* ---- 5. fix-start-sym + lift ------------------------------------- */
		/* x64lang embeds the *input path string* in the lifted IR, so the IR
		 * (and therefore build-guest-fast.sh's content-keyed object cache)
		 * only repeats when the lift input path repeats.  Keep the fixed ELF
		 * at a stable per-binary path: same image => same IR => cache hit
		 * instead of a ~4 minute -Oz recompile on every run. */
		const elfCacheDir = path.join(
			WORK_ROOT,
			'elf',
			sha256File(FIX_START).slice(0, 8),
			choice.sha256.slice(0, 16)
		);
		const fixedElf = path.join(elfCacheDir, 'guest.fixed.elf');
		ensureDir(elfCacheDir);
		const python = process.env.PYTHON || 'python3';
		/* A stripped ELF has no .symtab and no .dynsym, so fix-start-sym.py exits
		 * 3 on it and there is no entry symbol to repair.  Stage the ELF itself
		 * at the same stable path (same copy + rename atomicity): the patched
		 * x64lang synthesises the entry/init/fini/call seeds from the code. */
		if (choice.elf.stripped) {
			if (!fs.existsSync(fixedElf) || fs.statSync(fixedElf).size === 0) {
				const copyTmp = `${fixedElf}.tmp-${process.pid}`;
				try {
					fs.copyFileSync(choice.hostPath, copyTmp);
					fs.renameSync(copyTmp, fixedElf);
				} catch (err) {
					try {
						fs.rmSync(copyTmp, { force: true });
					} catch {
						/* ignore */
					}
					throw fail('EFIX', `cannot stage the stripped lift input ${fixedElf}: ${err.message}`);
				}
			}
			log(`fix     ${choice.guestPath}: no symbol table, the entry symbol cannot be restored — lifting it as-is`);
		} else if (!fs.existsSync(fixedElf) || fs.statSync(fixedElf).size === 0) {
			/* unique temp + rename: concurrent runs write identical bytes and
			 * never leave a partial fixed ELF behind */
			const fixTmp = `${fixedElf}.tmp-${process.pid}`;
			const fix = spawnSync(python, [FIX_START, choice.hostPath, fixTmp], { encoding: 'utf8' });
			if (fix.error) {
				try {
					fs.rmSync(fixTmp, { force: true });
				} catch {
					/* ignore */
				}
				throw fail('EFIX', `cannot run ${python} (${fix.error.message})`, [
					'python3 is required for tools/x64lang/fix-start-sym.py',
				]);
			}
			if (fix.status !== 0) {
				const detail = String(fix.stderr || fix.stdout || '').trim();
				try {
					fs.rmSync(fixTmp, { force: true });
				} catch {
					/* ignore */
				}
				if (fix.status === 3) {
					/* defensive: exit 3 is "no symbol table", which the stripped
					 * check above already handles; fall back to the as-is copy
					 * rather than failing before x64lang gets a chance */
					try {
						fs.copyFileSync(choice.hostPath, fixTmp);
						fs.renameSync(fixTmp, fixedElf);
						log(`fix     fix-start-sym.py cannot restore the entry symbol (exit 3) — lifting ${choice.guestPath} as-is`);
					} catch (err) {
						try {
							fs.rmSync(fixTmp, { force: true });
						} catch {
							/* ignore */
						}
						throw fail('EFIX', `cannot stage the lift input ${fixedElf}: ${err.message}`);
					}
				} else {
					throw fail('EFIX', `fix-start-sym.py failed${detail ? `: ${detail}` : ` (exit ${fix.status})`}`, [
						'x64lang needs function symbols from a readable symbol table; check that the lift input is a supported static ELF64 (see docs/x64lang-docker-guest.md)',
					]);
				}
			} else if (!fs.existsSync(fixTmp) || fs.statSync(fixTmp).size === 0) {
				throw fail('EFIX', `fix-start-sym.py produced no output for ${choice.guestPath}`);
			} else {
				fs.renameSync(fixTmp, fixedElf);
				if (String(fix.stdout || '').trim()) log(`fix     ${String(fix.stdout).trim()}`);
			}
		}
		log(`fix     stable lift input ${fixedElf}`);

		const x64lang = resolveX64lang(opts.x64lang);
		const runtimeDir = resolveRuntimeDir(opts.runtimeDir, x64lang);
		const { libs, libPaths } = resolveLibs(rootfs, opts);

		/* ---- 5b. backend: direct (default) | ir -------------------------- */
		/* `direct` is x64lang's own default and this tool's: one command writes
		 * a self-contained wasm32 guest (it imports linux.syscall plus the
		 * runtime's two diagnostics, so a host supplies those instead of the
		 * c6os adapter's env.__x64_host_* set).  `ir` is the old lift -> LLVM ->
		 * wasm-ld chain.  Both paths pass `--soft-mmu`: the direct emitter then
		 * translates every guest address through the window table it emits
		 * (`__w_win_table`, x64lang D5) rather than mapping it 1:1.  There is
		 * no `auto`: an instruction the direct backend cannot lower is a hard
		 * error, exactly as x64lang documents. */
		const { backend: requestedBackend, source: backendSource } = resolveBackend(opts.backend ?? null);
		const agent = isAgentElf(choice.guestPath) && !opts.fork;
		if (opts.fork && isAgentElf(choice.guestPath)) {
			warnings.push('--fork forced the shell profile for a uya-agent ELF; the shipped TUI expects the agent profile');
		}
		/* The direct module bakes its process argv: --argv when given, else the
		 * image's Entrypoint+Cmd (docker's own process), else argv[0]'s
		 * basename.  The IR guest takes argv from createRuntime() instead. */
		const configArgv = [...(imageConfig?.entrypoint ?? []), ...(imageConfig?.cmd ?? [])].filter(
			(v) => typeof v === 'string'
		);
		const directArgv =
			opts.argv !== null && opts.argv !== undefined
				? opts.argv.map(String)
				: configArgv.length
					? configArgv
					: [path.posix.basename(choice.guestPath)];
		if (requestedBackend === 'ir' && opts.argv !== null && opts.argv !== undefined) {
			warnings.push('--argv is baked by the direct backend only; the ir guest takes argv from createRuntime() (ignored)');
		}
		if (requestedBackend === 'direct' && (opts.libs.length || opts.libPaths.length)) {
			warnings.push('--lib/--lib-path apply to the ir lift only; ignored for --backend=direct');
		}
		let usedBackend = requestedBackend;
		let directStats = null;
		let directArgvUsed = null;
		const wasmTmp = path.join(workDir, 'guest.wasm');
		if (requestedBackend === 'direct') {
			const directOut = path.join(workDir, 'guest.direct.wasm');
			const directArgs = x64langDirectArgs({ elf: fixedElf, out: directOut, argv: directArgv });
			log(`direct  ${x64lang} --backend=direct --soft-mmu --lift-all --argv ${directArgv.join(',')}`);
			t = now();
			const direct = spawnSync(x64lang, directArgs, {
				encoding: 'utf8',
				maxBuffer: 64 * 1024 * 1024,
				env: process.env,
			});
			if (direct.error) throw fail('EX64LANG', `cannot run ${x64lang} (${direct.error.message})`);
			const directErr = String(direct.stderr || '');
			/* x64lang's diagnostics go out verbatim; the hint is chosen from
			 * them below, never guessed. */
			if (directErr.trim()) process.stderr.write(directErr);
			if (direct.status === 0 && fs.existsSync(directOut) && fs.statSync(directOut).size > 0) {
				fs.renameSync(directOut, wasmTmp);
				directArgvUsed = directArgv;
				directStats = (directErr.match(/^x64lang: stats backend=direct.*$/m) || [null])[0];
				/* the direct backend is one process: its lift is this spawn */
				timings.liftMs = now() - t;
				log(`direct  emitted the guest without LLVM IR or wasm-ld  ${toSecs(timings.liftMs)}`);
			} else {
				const verdict = classifyX64langFailure(directErr, { backend: 'direct' });
				try { fs.rmSync(directOut, { force: true }); } catch { /* ignore */ }
				throw fail(
					'EDIRECT',
					`--backend=direct could not emit this guest (exit ${direct.status})` +
						`${verdict.diagnostic ? `:\n${verdict.diagnostic}` : ''}`,
					verdict.hints
				);
			}
		}

		let irBytes = 0;
		if (usedBackend === 'ir') {
		t = now();
		const irPath = path.join(workDir, 'guest.ll');
		const liftArgs = x64langIrArgs({ elf: fixedElf, out: irPath, libs, libPaths });
		log(`lift    ${x64lang} --backend=ir --lift-all --soft-mmu${libs.length ? ` (${libs.length} lib(s))` : ''}`);
		const lift = spawnSync(x64lang, liftArgs, {
			encoding: 'utf8',
			maxBuffer: 256 * 1024 * 1024,
			env: process.env,
		});
		if (String(lift.stderr || '').trim()) process.stderr.write(String(lift.stderr));
		if (lift.error) throw fail('EX64LANG', `cannot run ${x64lang} (${lift.error.message})`);
		if (lift.status !== 0) {
			/* stderr was already written verbatim above; only the matching
			 * hint is chosen here. */
			const verdict = classifyX64langFailure(String(lift.stderr || ''), { backend: 'ir' });
			throw fail(
				'ELIFT',
				`x64lang lift failed (exit ${lift.status})${verdict.diagnostic ? `:\n${verdict.diagnostic}` : ''}`,
				verdict.hints
			);
		}
		irBytes = fs.existsSync(irPath) ? fs.statSync(irPath).size : 0;
		if (irBytes === 0) throw fail('ELIFT', `x64lang produced no IR for ${choice.guestPath}`);
		timings.liftMs = now() - t;
		log(`lift    ${toSecs(timings.liftMs)} -> ${humanBytes(irBytes)} IR`);

		/* ---- 6. link the wasm guest -------------------------------------- */
		if (agent) {
			if (opts.asyncify) warnings.push('uya-agent profile disables asyncify; --asyncify was ignored');
			if (libs.length) warnings.push('agent profile links no fork runtime; --lib is only used by the lift');
		}
		t = now();
		const linkArgs = [
			BUILD_FAST,
			'--ir',
			irPath,
			'--out',
			wasmTmp,
			'--runtime-dir',
			runtimeDir,
			'--opt',
			opts.opt,
			'--wait',
		];
		if (agent) linkArgs.push('--agent');
		else if (opts.asyncify) linkArgs.push('--asyncify');
		if (opts.gzip) linkArgs.push('--gzip');
		if (opts.split) linkArgs.push('--split', String(opts.split));
		if (opts.jobs) linkArgs.push('--jobs', String(opts.jobs));
		log(`link    profile ${agent ? 'agent' : 'shell'} opt -${opts.opt}${opts.asyncify && !agent ? ' asyncify' : ''}`);
		const link = spawnSync('sh', linkArgs, {
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			env: process.env,
		});
		if (String(link.stderr || '').trim()) process.stderr.write(String(link.stderr));
		if (link.error) throw fail('ELINK', `cannot run build-guest-fast.sh (${link.error.message})`);
		if (link.status !== 0) {
			const detail = String(link.stderr || '').trim().split('\n').slice(-8).join('\n');
			const hints = [];
			if (link.status === 3) hints.push('another x64lang wasm build holds the cache lock; retry');
			else if (link.status === 4) hints.push('a build tool is missing (clang, wasm-ld, gzip, sha256sum?)');
			throw fail('ELINK', `build-guest-fast.sh failed (exit ${link.status})${detail ? `:\n${detail}` : ''}`, hints);
		}
		if (!fs.existsSync(wasmTmp) || fs.statSync(wasmTmp).size === 0) {
			throw fail('ELINK', `build-guest-fast.sh produced no wasm at ${wasmTmp}`);
		}
		timings.linkMs = now() - t;
		} else {
			timings.linkMs = 0;
			if (opts.gzip) warnings.push('--gzip is only produced by the ir link; ignored for --backend=direct');
			if (opts.asyncify) warnings.push('--asyncify is only produced by the ir link; ignored for --backend=direct');
			if (opts.split || opts.jobs) warnings.push('--split/--jobs only apply to the ir link; ignored for --backend=direct');
		}
		const wasmBytes = fs.statSync(wasmTmp).size;
		const wasmSha = sha256File(wasmTmp);
		log(`link    ${toSecs(timings.linkMs)} -> ${humanBytes(wasmBytes)} wasm  sha256 ${wasmSha.slice(0, 16)}…`);

		let gzipInfo = null;
		if (opts.gzip) {
			const gzPath = `${wasmTmp}.gz`;
			if (!fs.existsSync(gzPath)) throw fail('ELINK', `--gzip requested but build-guest-fast.sh wrote no ${gzPath}`);
			gzipInfo = { bytes: fs.statSync(gzPath).size, sha256: sha256File(gzPath) };
		}

		t = now();
		const imports = wasmImports(wasmTmp);
		timings.inspectMs = now() - t;

		/* ---- 7. firmware (last: it is the only RAM-heavy step) ----------- */
		if (opts.firmware) {
			t = now();
			const source = resolved
				? resolved.refInfo
					? resolved.refInfo.input
					: resolved.raw
				: opts.imageTar
					? path.basename(tarPath)
					: rootfs;
			let sourceSha256 = null;
			if (resolved) sourceSha256 = imageInfo?.sha256 ?? (tarPath && fs.existsSync(tarPath) ? sha256File(tarPath) : null);
			else if (opts.imageTar) sourceSha256 = sha256File(tarPath);
			const packed = packRootfs(rootfs, {
				source,
				sourceSha256,
				maxBytes: opts.maxBytes,
				sourceTar: tarPath,
			});
			const fwTmp = path.join(workDir, 'guest.c6img.gz');
			const written = await writeFirmware(fwTmp, packed.manifest, packed.blob, FIRMWARE_GZIP_LEVEL);
			timings.firmwareMs = now() - t;
			firmware = {
				out: path.resolve(opts.firmware),
				bytes: written.bytes,
				sha256: written.sha256,
				containerBytes: written.containerBytes,
				manifestBytes: written.manifestBytes,
				format: packed.manifest.format,
				source,
				sourceSha256: packed.manifest.sourceSha256,
				blobBytes: packed.blob.length,
				entries: packed.counts.entries,
				dirs: packed.counts.dirs,
				files: packed.counts.files,
				symlinks: packed.counts.symlinks,
			};
			log(
				`firmware ${toSecs(timings.firmwareMs)} -> ${humanBytes(written.bytes)} ` +
					`(${packed.counts.entries} entries, ${humanBytes(packed.blob.length)} blob)`
			);
			if (packed.manifest.format !== FIRMWARE_FORMAT) {
				throw fail('EFIRMWARE', `internal: packed format ${packed.manifest.format} != ${FIRMWARE_FORMAT}`);
			}
		}

		/* ---- 8. install outputs (rollback on failure) -------------------- */
		const outAbs = path.resolve(opts.out);
		const installs = [{ src: wasmTmp, dest: outAbs }];
		if (opts.gzip) installs.push({ src: `${wasmTmp}.gz`, dest: `${outAbs}.gz` });
		if (firmware) installs.push({ src: path.join(workDir, 'guest.c6img.gz'), dest: firmware.out });
		/* The provenance stamp travels with the wasm (see x64langIdentity):
		 * the corpus compares this file's x64lang with the one in use and
		 * rebuilds instead of silently running a stale lift. */
		const stampFile = path.join(workDir, 'guest.stamp.json');
		fs.writeFileSync(stampFile, `${JSON.stringify({
			tool: 'x64-docker-guest',
			x64lang: x64langIdentity(opts.x64lang),
			backend: { used: usedBackend, argv: directArgvUsed },
			guest: { file: path.basename(outAbs), size: fs.statSync(wasmTmp).size, sha256: sha256File(wasmTmp) },
			image: resolved?.ref ?? null,
			builtAt: new Date().toISOString(),
		}, null, 1)}\n`);
		installs.push({ src: stampFile, dest: guestStampPath(outAbs) });
		t = now();
		try {
			for (const item of installs) {
				installFile(item.src, item.dest);
				installed.push(item.dest);
			}
		} catch (err) {
			for (const dest of installed) {
				try {
					fs.rmSync(dest, { force: true });
				} catch {
					/* ignore */
				}
			}
			throw err;
		}
		timings.installMs = now() - t;
		timings.totalMs = now() - started;
		log(`done    ${toSecs(timings.totalMs)}`);

		const summary = {
			ok: true,
			tool: 'x64-docker-guest',
			mode: inputMode(),
			source: inputSource(),
			input: opts.ref ?? opts.imageTar ?? opts.elf ?? opts.rootfs,
			/** the verbatim string handed to docker create/export */
			imageRef: resolved?.ref ?? null,
			/** short id of the local image, when known */
			imageId: shortImageId(),
			image: imageSummary(),
			exe: {
				guestPath: choice.guestPath,
				size: choice.size,
				sha256: choice.sha256,
				mode: choice.selection,
				elf: choice.elf,
			},
			build: {
				backend: { requested: requestedBackend, used: usedBackend, source: backendSource,
					direct: directStats,
					/* the argv baked into a direct module (null on the ir path,
					 * where createRuntime() supplies it) */
					argv: directArgvUsed },
				profile: agent ? 'agent' : 'shell',
				opt: opts.opt,
				asyncify: !agent && opts.asyncify,
				fork: !agent,
				split: opts.split ?? 0,
				jobs: opts.jobs ?? 8,
				x64lang,
				runtimeDir,
				libs,
				libPaths,
			},
			ir: { bytes: irBytes },
			wasm: {
				out: outAbs,
				bytes: wasmBytes,
				sha256: wasmSha,
				imports,
				gzip: gzipInfo ? { out: `${outAbs}.gz`, ...gzipInfo } : null,
			},
			firmware,
			/** the provenance sidecar the parity corpus checks before it runs */
			stamp: guestStampPath(outAbs),
			warnings,
			timings: {
				resolveMs: timings.resolveMs,
				exportMs: timings.exportMs,
				selectMs: timings.selectMs,
				liftMs: timings.liftMs,
				linkMs: timings.linkMs,
				inspectMs: timings.inspectMs,
				firmwareMs: timings.firmwareMs ?? 0,
				installMs: timings.installMs,
				totalMs: timings.totalMs,
			},
			kept: opts.keep ? { workDir, rootfs, rootfsTempDir } : null,
		};
		return summary;
	} finally {
		cleanup();
	}
}

function shortSha(sha) {
	return typeof sha === 'string' ? sha.replace(/^sha256:/, '').slice(0, 12) : '?';
}

export function formatSummary(summary) {
	const lines = [];
	if (summary.dryRun) {
		lines.push('x64-docker-guest: dry run (resolved and exported, nothing lifted)');
		lines.push(`  source:  ${summary.source}`);
		lines.push(`  image:   ${summary.imageRef ?? summary.input}${summary.imageId ? `  (${summary.imageId})` : ''}`);
		if (summary.image?.architecture) lines.push(`  arch:    linux/${summary.image.architecture}`);
		if (summary.rootfs) lines.push(`  rootfs:  ${summary.rootfs}`);
		lines.push(`  timings: resolve ${toSecs(summary.timings.resolveMs)}  export ${toSecs(summary.timings.exportMs)}  total ${toSecs(summary.timings.totalMs)}`);
		for (const warning of summary.warnings) lines.push(`  warning: ${warning}`);
		if (summary.kept) lines.push(`  kept:    ${summary.kept.workDir}`);
		return lines.join('\n');
	}
	lines.push(`x64-docker-guest: wrote ${summary.wasm.out}`);
	if (summary.image) {
		const origin = summary.source === 'local' ? 'local ' : '';
		lines.push(`  image:   ${summary.image.normalized}${summary.imageId ? `  (${origin}${summary.imageId})` : ''}`);
	} else {
		lines.push(`  input:   ${summary.input}`);
	}
	lines.push(
		`  exe:     ${summary.exe.guestPath}  ${summary.exe.size} B  ` +
			`${summary.exe.elf.static ? 'static' : 'dynamic'}${summary.exe.elf.stripped ? ' stripped' : ''} ${summary.exe.elf.class} ${summary.exe.elf.machine}  ` +
			`(${summary.exe.mode})`
	);
	lines.push(
		`  wasm:    ${summary.wasm.bytes} B  sha256 ${summary.wasm.sha256}` +
			`${summary.wasm.imports ? `\n  imports: ${summary.wasm.imports.join(', ') || '(none)'}` : ''}`
	);
	if (summary.wasm.gzip) lines.push(`  gzip:    ${summary.wasm.gzip.bytes} B  sha256 ${summary.wasm.gzip.sha256}`);
	if (summary.firmware) {
		lines.push(
			`  firmware: ${summary.firmware.out}  ${summary.firmware.bytes} B  ` +
				`${summary.firmware.entries} entries (${summary.firmware.files} files, ` +
				`${summary.firmware.symlinks} symlinks)`
		);
		lines.push(`  upload:  upload ${path.basename(summary.firmware.out)} in the page's firmware box`);
	}
	lines.push(
		`  timings: lift ${toSecs(summary.timings.liftMs)}  link ${toSecs(summary.timings.linkMs)}` +
			`${summary.firmware ? `  firmware ${toSecs(summary.timings.firmwareMs)}` : ''}` +
			`  total ${toSecs(summary.timings.totalMs)}`
	);
	for (const warning of summary.warnings) lines.push(`  warning: ${warning}`);
	if (summary.kept) {
		lines.push(`  kept:    ${summary.kept.workDir}`);
		if (summary.kept.rootfs) lines.push(`           ${summary.kept.rootfs}`);
	}
	return lines.join('\n');
}

function reportError(err, json) {
	const hints = Array.isArray(err.hints) ? err.hints : [];
	if (json) {
		process.stdout.write(
			`${JSON.stringify({ ok: false, tool: 'x64-docker-guest', error: err.message, code: err.code ?? null, hints }, null, 2)}\n`
		);
		return;
	}
	process.stderr.write(`x64-docker-guest: ${err.message}\n`);
	for (const hint of hints) process.stderr.write(`  hint: ${hint}\n`);
	if (err.code === 'EBADREF' || err.code === 'EUSAGE') {
		process.stderr.write(
			'\naccepted inputs: alpine:3.22 | docker.io/library/busybox:1.36.1-musl | ghcr.io/org/img:tag | ' +
				'docker://<ref> | https://<registry>/v2/<repo>/manifests/<tag-or-digest> | ' +
				'my-local-image:1.0 | 9bf0751cbb6f | sha256:<64 hex>\n'
		);
	}
	if (err.code === 'EDOCKER') {
		process.stderr.write(
			'  hint: registry pulls happen inside the docker daemon — configure its proxy/mirror, ' +
				'use a local image (used without a pull), or pass --rootfs <dir> / --image-tar <file>\n'
		);
	}
}

export async function main(argv = process.argv.slice(2)) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		process.stderr.write(`x64-docker-guest: ${err.message}\n\n${USAGE}`);
		process.exitCode = 2;
		return null;
	}
	if (opts.help) {
		process.stdout.write(USAGE);
		return null;
	}
	try {
		const summary = await buildGuest(opts);
		process.stdout.write(`${opts.json ? JSON.stringify(summary, null, 2) : formatSummary(summary)}\n`);
		return summary;
	} catch (err) {
		reportError(err, opts.json);
		/* usage problems (bad local spec that is not a registry ref, --pull
		 * with --no-pull, ...) keep docker's conventional exit 2 */
		process.exitCode = err?.code === 'EUSAGE' ? 2 : 1;
		return null;
	}
}

const invokedDirectly =
	typeof process !== 'undefined' &&
	Array.isArray(process.argv) &&
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
	main().catch((err) => {
		process.stderr.write(`x64-docker-guest: ${err?.stack || err}\n`);
		process.exitCode = 1;
	});
}