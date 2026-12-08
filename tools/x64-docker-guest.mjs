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
 *   3. validates the ELF with `readelf -h` / `-l` / `-S` / `-s`: ELF64 and
 *      x86-64.  A fully stripped ELF (no .symtab and no .dynsym) is accepted:
 *      an x64lang built with tools/x64lang/patches/stripped-entry.patch
 *      synthesises the entry, init/fini, IFUNC and direct-call seeds from the
 *      code itself.  A PT_INTERP / DT_NEEDED entry is the *normal* case now
 *      (see "DYNAMIC IMAGES" below) and is resolved, never refused.
 *   4. restores a zero-sized entry symbol with tools/x64lang/fix-start-sym.py
 *      (skipped for a stripped ELF, which has no symbol table to repair: the
 *      ELF is staged as-is), then emits the guest.  A static entry uses the
 *      direct wasm encoder by default — `x64lang --backend=direct --soft-mmu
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
 *      profile by default and agent profile only for `uya-agent*`.  A dynamic
 *      entry takes the module path (5.): the direct backend emits ONE
 *      self-contained program image (`--lib` per DSO), the IR backend emits
 *      one `.c6wasm` per module.
 *      A failed x64lang run is classified (stripped-entry/IFUNC synthesis,
 *      unsupported instruction, dynamic ELF) and only gets the matching hint.
 *   5. writes `<out>` (default ./guest.wasm), `<out>.gz` with --gzip, and/or
 *      `<firmware>.c6img.gz` (packer container format from
 *      web/x64-alpine/web/image-firmware.mjs, the page's upload format).
 *
 * DYNAMIC IMAGES (the default, not an error)
 *   When the entry carries PT_INTERP (or any module has DT_NEEDED) the plan is
 *   resolved *inside the already-extracted rootfs* by
 *   tools/x64-docker-dynamic.mjs (stage D2): the interpreter, every DT_NEEDED
 *   depth-first, deduplicated by real guest path (alpine's
 *   /lib/ld-musl-x86_64.so.1 -> libc.musl-x86_64.so.1 is ONE module with
 *   roles ['interp','needed']).  Limits are the loader's own: 64 modules, 256
 *   MiB per module and 1 GiB of module bytes in total, and no glibc loader.
 *   `describePlan()`'s table is printed before anything is lifted.
 *
 *   A refused plan (missing NEEDED, over a limit, glibc) prints that table,
 *   exits 1 and spawns no compiler: plans are refused-not-partial, so this
 *   tool never lifts half a closure.  `--lib <file>` / `--lib-path <dir>` are
 *   explicit overrides (an extra module, and a search dir the resolver checks
 *   first).
 *
 *   An accepted plan is lifted by the backend asked for:
 *
 *   `--backend=direct` (D3 S1–S3: the direct program model) writes ONE
 *   self-contained wasm32 image for the whole program — the entry plus one
 *   `--lib <staged DSO>` per plan row, in plan order, with `--soft-mmu` (the
 *   window table) and `--argv`:
 *     x64lang <entry.elf> --lib <dso1.elf> … --backend=direct --soft-mmu
 *             --lift-all --argv a,b --stats -o guest.direct.wasm
 *   That image already holds every module at the assigned base and applies the
 *   loader's load-time tables before the entry (stats line
 *   `modules=… relocs=… copies=… plts=…`), so a lift refusal is the lifter's
 *   own line (e.g. `0x… [d9 fc] x87 unsupported by the direct backend`).
 *   The direct backend cannot emit a DSO as its own artifact ("the direct
 *   backend lowers ET_EXEC images only"), and `--module`/`--rtld`/
 *   `--table-base` stay IR loader metadata.
 *
 *   `--backend=ir` (the old module-by-module pipeline) lifts each module:
 *     main program  x64lang <elf> --backend=ir -o <i>.ll --program-module
 *                   --table-base <n>
 *     each DSO      x64lang <elf> --backend=ir -o <i>.ll --module --rtld
 *                   --table-base <n>
 *   and links with clang+wasm-ld against the runtime loader
 *   (x64_runtime.c + x64_rtld.c), one imported 1 GiB Memory and one imported
 *   funcref Table shared by the whole guest, one 4096-slot window per module
 *   (the first at 4096; the table is sized for all 64 modules).  That is the
 *   module contract
 *   tools/x64lang-install.mjs builds against, so the two tools' guests are
 *   interchangeable.
 *
 *   Either way `<out>` is the main program's module — the entry the page
 *   loads — and `--firmware` writes a `c6os-x64-alpine-image/2` container whose
 *   `modules[]` table the adapter's createModuleStore() /
 *   resolveInstalledModule() resolves by SONAME or path
 *   (`/lib/c6os/<soname>.c6wasm` for a DSO, the guest path for the entry).
 *   A row is backed by real bytes: IR rows are each module's own `.c6wasm`;
 *   a direct program image is ONE artifact that already contains the whole
 *   program after load-time relocation, so its container has ONE row (the
 *   entry) and that row's `carries` lists the plan modules inside it.  There is
 *   no separate direct DSO blob to row up, and inventing one would hand the
 *   adapter the program image as a shard.
 *
 *   Still NOT proven by this tool: booting the result.  The lift and the
 *   firmware layout are gated here; the runtime stops inside musl at the
 *   __stack_chk_guard GOT slot / missing TCB (%fs:0), which is being fixed in
 *   the runtime, not in this pipeline (docs/x64lang-docker-guest.md §8).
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
 *     (`__w_win_table`, D5) instead of mapping them 1:1.  On a dynamic image
 *     an explicit `--backend=direct` emits the D3 program image (one wasm,
 *     `--lib` per DSO, module rows aliased to it); without the flag the dynamic
 *     path keeps the IR module rows, and `--backend=ir` always runs the old
 *     lift + LLVM/wasm-ld pipeline.  A failed x64lang run is
 *     classified and only gets the matching hint (`stripped-entry.patch`,
 *     dynamic loader, ...).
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
import { gzipSync } from 'node:zlib';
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
import {
	FIRMWARE_FORMAT,
	FIRMWARE_FORMAT_V2,
	FIRMWARE_HEADER_BYTES,
	serializeFirmwareContainerV2,
} from '../web/x64-alpine/web/image-firmware.mjs';
import {
	MODULE_LIMIT,
	readElfInfo as readElfBuffer,
	resolveDynamicModules,
	describePlan,
} from './x64-docker-dynamic.mjs';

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

/* ---- dynamic (module) build contract -------------------------------------
 * A dynamic image is no longer refused: its PT_INTERP + DT_NEEDED closure is
 * resolved inside the rootfs (tools/x64-docker-dynamic.mjs), and every module
 * (the main program and each DSO) is lifted + linked as its own `.c6wasm`.
 * The constants below are the loader contract tools/x64lang-install.mjs also
 * implements (docs/x64-installer.md, docs/x64lang-runtime-loader.md §2–§3):
 * one imported Memory and one imported funcref Table per guest, and one
 * 4096-slot table window per module, the first one at 4096 (slots 0..4095 are
 * the process main window).
 *
 * S6b made the geometry FOLLOW THE COUNT instead of pinning 4 module windows:
 * the table is TABLE_BASE_STRIDE * (MODULE_LIMIT + 1) slots — one window per
 * module the resolver can plan plus the process window — so a planned closure
 * of 64 modules cannot run out of table.  Memory follows the same budget as the
 * resolver's closure limit: 1 GiB, enough for the practical closures that also
 * fit the engine; a closure whose module bytes exceed it is refused here with
 * its numbers (see the EDYNAMICPLAN check), never instantiated half-way.
 * Keep both in sync with x64lang-install.mjs's SHARED_MEMORY_BYTES /
 * SHARED_TABLE_SLOTS / TABLE_BASE_STRIDE — a module built with another pair
 * cannot be instantiated by the adapter that builds the guest. */
export const TABLE_BASE_STRIDE = 4096;
export const SHARED_TABLE_SLOTS = TABLE_BASE_STRIDE * (MODULE_LIMIT + 1);
export const SHARED_MEMORY_BYTES = 1024 * 1024 * 1024;

/** Exports a module link asks wasm-ld for (`--export-if-defined`): the same
 * list tools/x64lang-install.mjs links with.  Kept local instead of imported
 * so this tool never drags the installer's CLI in; a change there has to be
 * mirrored here, which the hermetic argv test pins. */
export const MODULE_LINK_EXPORTS = [
	'_start', '__x64_call', 'x64_runtime_abi', 'x64_last_trap', 'x64_last_trap_module',
	'x64_last_trap_offset', 'x64_program_abi', 'x64_mod_names', 'x64_dispatch_addr',
	'x64_dispatch_fn', 'x64_dispatch_kind', 'x64_rtld_slot_addr', 'x64_rtld_slot_slot',
	'x64_rtld_slot_count', 'x64_module_base', 'x64_module_size', 'x64_module_table_base',
	'x64_module_table_count', 'x64_module_table_addrs', 'x64_module_table_slots',
	'x64_module_table_kinds', 'x64_rtld_register_module', 'x64_rtld_register_export',
	'x64_rtld_finish_module', 'x64_rtld_stat', 'x64_rtld_at_base', 'x64_slot_lookup',
	'__x64_rtld_import', '_initialize',
];

/** Candidate entry ELFs tried when the image config does not name one. */
const EXE_CANDIDATES = ['/bin/busybox', '/bin/sh', '/usr/bin/env', '/bin/bash', '/bin/dash', '/usr/bin/busybox'];
/** Directories searched for a bare `--exe busybox` / Entrypoint/Cmd name. */
const PATH_DIRS = ['/bin', '/usr/bin', '/sbin', '/usr/sbin', '/'];

const USAGE = `usage: node tools/x64-docker-guest.mjs <ref|url> [options]
       node tools/x64-docker-guest.mjs <local-image[:tag]|image-id> [options]
       node tools/x64-docker-guest.mjs --rootfs <dir> [options]
       node tools/x64-docker-guest.mjs --image-tar <rootfs.tar> [options]
       node tools/x64-docker-guest.mjs --elf <elf> [options]

input
  <ref|url>             alpine:3.22 | docker.io/library/busybox:1.36.1-musl |
                        ghcr.io/org/img:tag | docker://<ref> |
                        https://<registry>/v2/<repo>/manifests/<tag-or-digest>
  <local-image>         my-local-image:1.0 | 9bf0751cbb6f | sha256:<64 hex>
                        a plain ref is looked up on the local docker daemon
                        first; a hit is used verbatim and never pulled
  --rootfs <dir>        use an already-extracted rootfs (no docker)
  --image-tar <file>    extract this rootfs tarball (no docker)
  --elf <file>          lift one x86-64 ELF from the host (no docker):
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
  --allow-dynamic       accepted and ignored: a PT_INTERP / DT_NEEDED entry is
                        built as one .c6wasm per module by default (it is no
                        longer refused).  Kept so old invocations still run
  --lib <path>          extra module to lift even though no DT_NEEDED reaches
                        it (repeatable, guest path; appended as roles ['lib'])
  --lib-path <dir>      library search dir the resolver checks FIRST, before
                        /lib,/usr/lib,/lib64,/usr/lib64 (repeatable, guest path)

dynamic images
  A dynamic entry (PT_INTERP and/or DT_NEEDED) is resolved inside the extracted
  rootfs: the interpreter plus every DT_NEEDED, deduplicated by real guest path
  (alpine's /lib/ld-musl-x86_64.so.1 -> libc.musl-x86_64.so.1 is ONE module
  with roles interp+needed).  describePlan()'s table is printed before anything
  is lifted.  Limits: 64 modules, 256 MiB per module, 1 GiB of module bytes in
  total, no glibc loader.  A refused plan (missing NEEDED / too many modules /
  a module over 256 MiB / a closure over 1 GiB / glibc) exits 1 with that table
  and spawns NO compiler: plans are refused-not-partial, so half a closure is
  never lifted.

  two ways to lift it, chosen by --backend:
    direct (D3 S1-S3; explicit --backend=direct) writes ONE self-contained
                wasm32 image for the whole program, the entry plus one --lib
                per DSO in plan order, with --soft-mmu and --argv:
      program x64lang <entry.elf> --lib <dso1.elf> [--lib <dso2.elf> ...] \
                --backend=direct --soft-mmu --lift-all --argv <a,b,c> \
                --stats -o guest.direct.wasm
                That image already holds every module at the address the
                linker assigned and applies the load-time relocations before
                the entry (the second stats line: modules= relocs= copies=
                plts=).  A refusal is the lifter's own line, e.g.
                "0x... [d9 fc] x87 unsupported by the direct backend".
                The direct backend still cannot emit a DSO as its own
                artifact ("lowers ET_EXEC images only"), and --module/--rtld/
                --table-base remain IR loader metadata; the firmware therefore
                has ONE row for the direct program image (the entry), whose
                "carries" field lists the plan modules the image already holds.
    ir          (default when --backend is not given explicitly) lifts each
                module and links it:
      main program  x64lang <fixed.elf> --backend=ir -o module-0.ll \
                      --program-module --table-base 4096
      each DSO      x64lang <fixed.elf> --backend=ir -o module-N.ll \
                      --module --rtld --table-base <4096*(N+1)>
      link          clang --target=wasm32 -Oz ... --import-memory --import-table
                      --initial-memory=1073741824 --max-memory=1073741824
                      --global-base=1048576 --table-base=<n> --allow-undefined
                      -DX64_RTLD=1 -DX64_LINUX_ABI=1 module-N.ll \
                      x64_runtime.c x64_rtld.c -o module-N.c6wasm
  one imported 1 GiB Memory and one imported Table (4096 slots per module the
  loader can plan, plus the process window) are shared by the guest; each
  module owns a 4096-slot window (the first at 4096).  This is the same
  contract tools/x64lang-install.mjs builds, so both tools' modules load in the
  same adapter.
  --out is the main program's module (the entry the page loads).  --firmware
  writes a c6os-x64-alpine-image/2 container whose modules[] rows the adapter's
  createModuleStore()/resolveInstalledModule() resolves by SONAME or path:
  the entry at its guest path (kind image), each DSO at
  /lib/c6os/<soname>.c6wasm (kind dso), with tableBase/offset/bytes/sha256.
  NOT proven here: booting the result (the runtime stops inside musl at the
  __stack_chk_guard GOT slot / missing TCB, being fixed in the runtime).

output
  --backend <direct|ir> code generator (default direct).  direct is x64lang's
                        wasm32 encoder: one \`x64lang --backend=direct
                        --soft-mmu --lift-all\` command writes the guest, no
                        LLVM IR and no wasm-ld, and the module imports only
                        linux.syscall plus the runtime's two diagnostics (it
                        carries its own runtime and its own soft-MMU window
                        table).  On a dynamic image an explicit
                        --backend=direct emits the program's D3 image: one
                        self-contained wasm with --lib per DSO, so the firmware
                        has ONE module row (the entry) whose "carries" lists
                        the plan modules the image holds; without the flag a
                        dynamic image keeps the IR
                        module rows.  ir is the old pipeline:
                        \`--backend=ir --lift-all --soft-mmu\` + wasm-ld via
                        build-guest-fast.sh, one .c6wasm per module.  There is
                        no auto and no silent fallback: an instruction the
                        direct backend cannot lower is a hard error with the
                        address, the opcode bytes and the mnemonic.
                        Precedence: --backend flag > $X64LANG_BACKEND > default;
                        the environment variable accepts only direct|ir (as
                        x64lang does).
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
  --dry-run             resolve + export the rootfs, print the module plan and
                        the exact x64lang/clang argv per module, but do not lift
                        or link (no x64lang/wasm toolchain needed)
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
  --runtime-dir <dir>   dir with x64_runtime.c/x64_mmu.c/x64_rtld.c (default:
                        the x64lang tree's wasm/)
  --clang <bin>         clang used to link each module (default $CLANG, PATH);
                        only needed for a dynamic entry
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

note: a dynamic entry (PT_INTERP / DT_NEEDED) is supported: it is built from
the image's own interpreter and libraries (one .c6wasm per module on the IR
path, or one direct program image with --lib per DSO when --backend=direct is
passed explicitly), including a firmware container the page's adapter can
resolve the modules from.  What is NOT proven yet is the boot: the runtime
stops inside musl at the __stack_chk_guard GOT slot (libc+0xa1f88) and a
missing TCB (%fs:0), which is being fixed in the runtime, not in this pipeline
(docs/x64lang-docker-guest.md §8).  A static ELF with NO symbol table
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
 *
 * `libs` is the dynamic-program model D3 S1/S2 gave this backend: each entry is
 * one `--lib <staged ELF>` in plan order (the interpreter/DSOs of the program),
 * and the emitter writes ONE self-contained wasm32 image that already holds
 * every module's code and data at the base `link_assign_bases` assigned.  A
 * static lift passes none, so its argv stays byte-identical to the pre-D3 one.
 */
export function x64langDirectArgs({ elf, out, argv = [], libs = [], stats = true }) {
	const args = [elf];
	for (const lib of libs) args.push('--lib', lib);
	args.push('--backend=direct', '--soft-mmu', '--lift-all');
	if (argv.length) args.push('--argv', argv.join(','));
	args.push('-o', out);
	if (stats) args.push('--stats');
	return args;
}

/**
 * The process argv a direct artifact bakes into its initial stack: `--argv`
 * when the caller gave one, else the image's own Entrypoint+Cmd (docker's
 * process), else the entry's basename.  Shared by the real build and
 * `--dry-run` so the printed command line is the one that runs.
 */
export function directArgvFor({ opts, imageConfig, guestPath }) {
	if (opts && opts.argv !== null && opts.argv !== undefined) return opts.argv.map(String);
	const configArgv = [...(imageConfig?.entrypoint ?? []), ...(imageConfig?.cmd ?? [])].filter(
		(v) => typeof v === 'string'
	);
	if (configArgv.length) return configArgv;
	return [path.posix.basename(guestPath)];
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

/**
 * Pick the `stats backend=direct` line that describes the artifact's program
 * model.
 *
 * x64lang prints that prefix on **two** lines for one direct build: the
 * instruction/function counters first (`funcs=… instructions=…
 * unsupported_insns=…`) and the program-plan counters second
 * (`modules=… relocs=… copies=… plts=…`, added by D3 S1/S3).  A
 * `String.match` keeps the first match, so the summary used to record the
 * counters line and silently drop the module/relocation facts.  The plan line
 * is the one a dynamic or multi-module build is read for, so it wins; against
 * a toolchain that prints only the counters line, that line is still returned.
 */
export function directStatsLine(stderr) {
	const lines = String(stderr || '').match(/^x64lang: stats backend=direct.*$/gm) || [];
	return lines.find((line) => /\bmodules=/.test(line)) || lines[0] || null;
}

/** One module's window in the shared funcref table: 4096 slots per module,
 * the first module at 4096 (0..4095 is the process main window).  The same
 * decimal number goes to `x64lang --table-base` and `wasm-ld --table-base`. */
export function moduleTableBase(index) {
	return TABLE_BASE_STRIDE * (index + 1);
}

/**
 * `x64lang` argv for ONE dynamic module (the IR pipeline; module rows are
 * IR-only, see docs/x64lang-backend-default.md and the gap register B2/B6).
 *
 * The main program is a runtime-loadable *program* module: `--program-module`
 * keeps its e_entry/@_start and emits the loader metadata block (the shape
 * tools/x64lang-install.mjs uses when the compiler has the flag).  A DSO is
 * `--module --rtld`: no entry is required or emitted, and undefined symbols
 * plus missing DT_NEEDED become explicit import rows for the runtime loader.
 * Both carry the module's window in the shared table via `--table-base`.
 */
export function x64langModuleArgs({ elf, out, tableBase, kind = 'dso' }) {
	const args = [elf, '--backend=ir', '-o', out];
	if (kind === 'exe' || kind === 'program') args.push('--program-module');
	else args.push('--module', '--rtld');
	args.push('--table-base', String(tableBase));
	return args;
}

/**
 * clang/wasm-ld argv that links one lifted module `.ll` with the runtime
 * loader (`x64_runtime.c` + `x64_rtld.c`) into a `.c6wasm` the adapter can
 * instantiate against the shared Memory + Table.  Mirrors
 * tools/x64lang-install.mjs's module link exactly: imported memory and table,
 * one 1 GiB memory, the module's table window, the rtld export set and the
 * `-DX64_RTLD=1 -DX64_LINUX_ABI=1` defines.
 */
export function clangModuleLinkArgs({ ll, out, tableBase, runtimeDir }) {
	return [
		'--target=wasm32', '-Oz', '-Wno-override-module', '-nostdlib',
		'-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--import-table',
		`-Wl,--initial-memory=${SHARED_MEMORY_BYTES}`, `-Wl,--max-memory=${SHARED_MEMORY_BYTES}`,
		'-Wl,--global-base=1048576', `-Wl,--table-base=${tableBase}`,
		'-Wl,--allow-undefined',
		...MODULE_LINK_EXPORTS.map((name) => `-Wl,--export-if-defined=${name}`),
		'-DX64_RTLD=1', '-DX64_LINUX_ABI=1',
		ll, path.join(runtimeDir, 'x64_runtime.c'), path.join(runtimeDir, 'x64_rtld.c'),
		'-o', out,
	];
}

/**
 * Where a module lives in the firmware's `modules[]` table (the path
 * `__x64_host_load_module` resolves).  A DSO is addressed under
 * `/lib/c6os/<soname>.c6wasm` (docs/x64lang-runtime-loader.md §3 P4), with the
 * SONAME kept as a separate field so the adapter's SONAME-first lookup also
 * matches a `DT_NEEDED`-style request.  The main program keeps its guest path:
 * that is the entry the page loads and the path libc `execve`s.
 */
export function moduleFirmwarePath(module) {
	if (module.kind === 'exe' || module.kind === 'program') return module.guestPath;
	const soname = module.soname || path.posix.basename(module.guestPath);
	return `/lib/c6os/${soname}.c6wasm`;
}

/** Failure classes the hint selector recognises. */
export const HINT_CLASSES = {
	STRIPPED: 'stripped-entry',
	UNSUPPORTED_INSN: 'unsupported-instruction',
	DYNAMIC: 'dynamic-elf',
	D3: 'd3',
	STALE: 'stale-x64lang',
	UNKNOWN: 'unknown',
};

const STRIPPED_HINT =
	'the lift needs stripped-entry/IFUNC synthesis for this ELF: apply ' +
	'tools/x64lang/patches/stripped-entry.patch and rebuild the compiler (see tools/x64lang/README.md)';
const UNSUPPORTED_INSN_HINT = 'use --backend=ir to fall back until the instruction is covered';
const DYNAMIC_HINT_STATIC =
	'the wasm runtime has no dynamic loader: a dynamic ELF is lifted as one module of a multi-module ' +
	'plan (PT_INTERP + DT_NEEDED resolved inside the rootfs), never as a self-contained guest';
const DYNAMIC_HINT_MULTI =
	'a dynamic image is lifted as one program image (direct, --lib per DSO) or one .c6wasm per ' +
	'module (ir: --module/--rtld for DSOs, --program-module for the main program); a lift failure ' +
	'here is an instruction/module-mode gap, not a static-only restriction — see ' +
	'docs/x64lang-docker-guest.md and docs/x64lang-dynamic-linking.md';
/* Not a suggestion to switch backends: both backends take --soft-mmu today, so
 * this line means the *toolchain* is older than the tool. */
const STALE_HINT =
	'this x64lang predates --soft-mmu on the direct backend (D5 closed): rebuild x64lang, ' +
	'see docs/x64lang-backend-default.md';
/* The emitter tags its own program-model refusals with this prefix: S1 emitted
 * `d3: multi-module emission/survey not implemented`, S2 `d3: the remaining gap
 * is the .plt alias` and `d3: a multi-module program needs --soft-mmu`, S3
 * retired the emission ones.  Every one of them is the compiler saying "this
 * stage cannot emit this program yet", so the hint must stop suggesting the
 * ELF or the guest is broken -- the guest is fine, the direct program model is
 * what is unfinished (docs/x64lang-direct-d3-plan.md).  S1/S2 closed the
 * multi-module emission itself; what is left is a concrete shape (e.g. the
 * 1:1 backend without --soft-mmu) or a later opcode family. */
const D3_HINT =
	'the direct backend refused this program model; this is D3, not a guest defect ' +
	'(the ELF and its DSOs are fine -- check the named shape, e.g. --soft-mmu for a ' +
	'multi-module program; --backend=ir remains the module-by-module fallback)';

/**
 * Classify a failed `x64lang` run from its stderr.  The returned `diagnostic`
 * is the (untouched) tail of that stderr; `hints` is empty for anything we do
 * not recognise, because a wrong suggestion is worse than none.  Order: the
 * emitter's own `d3:` program-model tag, unsupported instruction, dynamic ELF,
 * stripped synthesis, stale toolchain, then unknown.  There is no "no soft-MMU
 * model yet (D5)" class: both backends take `--soft-mmu` now (D5 closed), so
 * the old "--soft-mmu is IR-only" diagnostic can only come from an x64lang
 * built before that.
 */
export function classifyX64langFailure(stderr, { backend = 'direct' } = {}) {
	const text = String(stderr || '');
	const diagnostic = text.trim().split('\n').slice(-STDERR_TAIL_LINES).join('\n');
	const result = (level, hints) => ({ class: level, backend, diagnostic, hints });
	/* First, because the prefix is the emitter's explicit stage tag: whatever
	 * the rest of the line says, this refusal is about the program model, and
	 * naming that is more useful than matching an instruction or ELF shape. */
	if (/^x64lang: d3: /m.test(text)) {
		return result(HINT_CLASSES.D3, [D3_HINT]);
	}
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
		/* null = not given: resolveClang() applies $CLANG / PATH. */
		clang: null,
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
			case '--clang':
				opts.clang = need('--clang');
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
	/* A PT_INTERP / DT_NEEDED entry is the normal case now: the caller resolves
	 * the module plan and lifts every module separately (buildDynamicModules).
	 * Only the *symbol* shape is validated here; the dynamic closure is the
	 * resolver's job (tools/x64-docker-dynamic.mjs), which refuses a plan
	 * before any x64lang run. */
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

/* ------------------------------------------------------- lift input staging -- */

/** The stable, content-keyed path one module's fixed ELF is staged at (see
 * stageStableLiftInput).  Exported so --dry-run can name the exact argv
 * without writing anything. */
export function stableLiftInputPath(elfSha256) {
	return path.join(WORK_ROOT, 'elf', sha256File(FIX_START).slice(0, 8), String(elfSha256 || '').slice(0, 16), 'guest.fixed.elf');
}

/**
 * Stage one ELF at the stable, content-keyed lift-input path and return it.
 *
 * x64lang embeds the *input path string* in the lifted IR, so the IR (and
 * therefore build-guest-fast.sh's content-keyed object cache) only repeats
 * when the lift input path repeats.  Keeping every module's fixed ELF under
 * `/tmp/.../elf/<fixer-sha>/<elf-sha16>/guest.fixed.elf` makes the second
 * build of the same image hit the cache instead of recompiling -Oz.
 *
 * A stripped ELF has no `.symtab` and no `.dynsym`, so fix-start-sym.py exits
 * 3 on it and there is no entry symbol to repair: stage the ELF itself.  A DSO
 * (e_entry = 0, no `_start`) is a no-op for the fixer too, which prints so and
 * copies the file unchanged.
 */
function stageStableLiftInput({ hostPath, sha256, stripped, guestPath }) {
	const fixedElf = stableLiftInputPath(sha256);
	ensureDir(path.dirname(fixedElf));
	if (fs.existsSync(fixedElf) && fs.statSync(fixedElf).size > 0) return fixedElf;
	const python = process.env.PYTHON || 'python3';

	const stageCopy = (reason) => {
		const copyTmp = `${fixedElf}.tmp-${process.pid}`;
		try {
			fs.copyFileSync(hostPath, copyTmp);
			fs.renameSync(copyTmp, fixedElf);
		} catch (err) {
			try {
				fs.rmSync(copyTmp, { force: true });
			} catch {
				/* ignore */
			}
			throw fail('EFIX', `cannot stage the lift input ${fixedElf}: ${err.message}`);
		}
		if (reason) log(`fix     ${reason}`);
	};

	if (stripped) {
		stageCopy(`${guestPath}: no symbol table, the entry symbol cannot be restored — lifting it as-is`);
	} else {
		const fixTmp = `${fixedElf}.tmp-${process.pid}`;
		const fix = spawnSync(python, [FIX_START, hostPath, fixTmp], { encoding: 'utf8' });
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
				stageCopy(`fix-start-sym.py cannot restore the entry symbol (exit 3) — lifting ${guestPath} as-is`);
			} else {
				throw fail('EFIX', `fix-start-sym.py failed${detail ? `: ${detail}` : ` (exit ${fix.status})`}`, [
					'x64lang needs function symbols from a readable symbol table; check that the lift input is a supported static ELF64 (see docs/x64lang-docker-guest.md)',
				]);
			}
		} else if (!fs.existsSync(fixTmp) || fs.statSync(fixTmp).size === 0) {
			throw fail('EFIX', `fix-start-sym.py produced no output for ${guestPath}`);
		} else {
			fs.renameSync(fixTmp, fixedElf);
			if (String(fix.stdout || '').trim()) log(`fix     ${String(fix.stdout).trim()}`);
		}
	}
	log(`fix     stable lift input ${fixedElf}`);
	return fixedElf;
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

/* ------------------------------------------------- dynamic module pipeline -- */

/**
 * A guest-rooted, read-only filesystem view over an extracted rootfs.  Every
 * path is *image*-relative: symlinks resolve with the guest's own rules (an
 * absolute target restarts at the rootfs root, `..` never escapes it), so a
 * `/bin/sh -> /bin/busybox` or `/lib/ld-musl-x86_64.so.1 -> libc.musl...`
 * link can never reach a host file.  This is the `fsLike` interface
 * tools/x64-docker-dynamic.mjs documents (readFile / listDir / exists /
 * readlink / realpath).
 */
export function rootfsFs(rootDir) {
	const hostOf = (guestPath) => path.join(rootDir, String(guestPath).replace(/^\/+/, ''));
	const resolve = (guestPath) => resolveGuestPath(rootDir, guestPath);
	return {
		readFile(guestPath) {
			const found = resolve(guestPath);
			if (found.err || !found.stat.isFile()) return null;
			try {
				return fs.readFileSync(found.hostPath);
			} catch {
				return null;
			}
		},
		listDir(guestPath) {
			const found = resolve(guestPath);
			if (found.err || !found.stat.isDirectory()) return null;
			try {
				return fs.readdirSync(found.hostPath);
			} catch {
				return null;
			}
		},
		exists(guestPath) {
			return !resolve(guestPath).err;
		},
		readlink(guestPath) {
			/* lstat the *link itself*: resolveGuestPath() follows the chain, so
			 * it would answer with the target node's stat instead. */
			const host = path.join(rootDir, path.posix.normalize(`/${String(guestPath).replace(/^\/+/, '')}`).replace(/^\//, ''));
			try {
				if (!fs.lstatSync(host).isSymbolicLink()) return null;
				return fs.readlinkSync(host);
			} catch {
				return null;
			}
		},
		realpath(guestPath) {
			const found = resolve(guestPath);
			if (found.err) throw new Error(`${found.err}: ${guestPath}`);
			return found.guestPath;
		},
		/* exposed for the module builder (it needs the host file to lift) */
		hostPathOf(guestPath) {
			const found = resolve(guestPath);
			return found.err ? null : found.hostPath;
		},
		rootDir,
		hostOf,
	};
}

/** Is the selected entry a dynamic one (PT_INTERP or any DT_NEEDED)? */
export function isDynamicEntry(elf) {
	return Boolean(elf?.interpreter) || (Array.isArray(elf?.needed) && elf.needed.length > 0);
}

/**
 * Resolve the module plan for `choice` inside `rootfs`, applying the explicit
 * `--lib-path` / `--lib` overrides:
 *   - `--lib-path <dir>` is searched before the standard library dirs (the
 *     LD_LIBRARY_PATH slot the resolver documents);
 *   - `--lib <file>` names a DSO the caller wants lifted even if no DT_NEEDED
 *     reached it; it is appended as a `roles: ['lib']` module, deduplicated by
 *     real path so naming an already-planned module is a no-op.
 * Returns `{ plan, fsLike }`; the plan is refused-not-partial (plan.modules is
 * empty when plan.ok is false), so a caller must check `plan.ok` before
 * lifting anything.
 */
export function resolveModulePlan({ rootfs, entryGuestPath, libPaths = [], libs = [], warnings = [] }) {
	const fsLike = rootfsFs(rootfs);
	const extraLibDirs = [];
	for (const dir of libPaths) {
		if (typeof dir !== 'string' || !dir.startsWith('/')) {
			warnings.push(`--lib-path ${JSON.stringify(dir)} is not an absolute guest path; ignored for the dynamic plan (pass /lib/... as it appears inside the image)`);
			continue;
		}
		extraLibDirs.push(dir);
	}
	const plan = resolveDynamicModules(fsLike, entryGuestPath, { extraLibDirs, allowGlibc: false });
	if (plan.ok && libs.length > 0) {
		const seen = new Set(plan.modules.map((m) => m.guestPath));
		for (const lib of libs) {
			const found = resolveGuestPath(rootfs, lib);
			if (found.err || !found.stat.isFile()) {
				throw fail('ELIB', `--lib ${lib} not found in the image rootfs (${found.err ?? 'not a file'})`);
			}
			const realPath = fsLike.realpath(found.guestPath);
			if (seen.has(realPath)) continue;
			const buf = fs.readFileSync(found.hostPath);
			let info;
			try {
				info = readElfBuffer(buf);
			} catch (err) {
				throw fail('ELIB', `--lib ${lib} is not a liftable ELF64 x86-64 image: ${err.message}`);
			}
			seen.add(realPath);
			plan.modules.push({
				role: 'lib',
				roles: ['lib'],
				guestPath: realPath,
				paths: found.guestPath === realPath ? [realPath] : [realPath, found.guestPath],
				soname: info.soname ?? null,
				needed: [...info.needed],
				sizeBytes: buf.length,
			});
			plan.notes.push(`--lib ${lib} added as module ${plan.modules.length - 1} (${realPath})`);
		}
	}
	return { plan, fsLike };
}

/** `describePlan()`'s lines for a plan, with the explicit-lib addenda. */
export function formatPlanLines(plan) {
	return describePlan(plan);
}

/** The module list a plan is lifted from, one row per .c6wasm:
 * `{index, kind: 'exe'|'dso', guestPath, soname, needed, sizeBytes, paths,
 *   roles, tableBase, firmwarePath, elfSha256}`.  `fsLike` (rootfsFs) is
 * optional; with it the row also carries the ELF's sha256, which the firmware
 * manifest records (`elfSha256`) and the stable lift-input path is keyed by. */
export function planModules(plan, fsLike = null) {
	return plan.modules.map((m, index) => {
		const module = {
			index,
			kind: index === 0 ? 'exe' : 'dso',
			guestPath: m.guestPath,
			soname: m.soname ?? null,
			needed: [...(m.needed ?? [])],
			sizeBytes: m.sizeBytes,
			paths: [...(m.paths ?? [m.guestPath])],
			roles: [...(m.roles ?? [m.role])],
			tableBase: moduleTableBase(index),
			elfSha256: null,
		};
		if (fsLike && typeof fsLike.readFile === 'function') {
			const buf = fsLike.readFile(m.guestPath);
			if (buf) module.elfSha256 = createHash('sha256').update(buf).digest('hex');
		}
		module.firmwarePath = moduleFirmwarePath(module);
		return module;
	});
}

/**
 * The per-module argv a dynamic build runs, computed without spawning
 * anything (so --dry-run can print the exact command lines):
 *   lift  x64lang <fixed elf> --backend=ir -o <work>/module-<i>.ll
 *                   (--program-module | --module --rtld) --table-base <n>
 *   link  clang <clangModuleLinkArgs(...)>  -> <work>/module-<i>.c6wasm
 * The fixed ELF path is the same stable, content-keyed path the static path
 * uses, so a rebuild of the same image reuses it.
 */
export function moduleArgv({ modules, fixedElfPath, workDir, x64langName, clangName, runtimeDir }) {
	return modules.map((module) => {
		const ll = path.join(workDir, `module-${module.index}.ll`);
		const c6wasm = path.join(workDir, `module-${module.index}.c6wasm`);
		return {
			module: module.firmwarePath,
			guestPath: module.guestPath,
			kind: module.kind,
			tableBase: module.tableBase,
			elf: fixedElfPath(module),
			x64lang: x64langModuleArgs({
				elf: fixedElfPath(module),
				out: ll,
				tableBase: module.tableBase,
				kind: module.kind,
			}),
			x64langBin: x64langName,
			clang: clangModuleLinkArgs({ ll, out: c6wasm, tableBase: module.tableBase, runtimeDir }),
			clangBin: clangName,
			artifact: c6wasm,
		};
	});
}

export function resolveClang(explicit) {
	if (explicit) {
		const abs = findExecutable([explicit], 'clang');
		if (!abs) throw fail('ECLANG', `--clang ${explicit} is not an executable file`);
		return abs;
	}
	const env = process.env.CLANG;
	const which = spawnSync('sh', ['-c', 'command -v clang'], { encoding: 'utf8' });
	const fromPath = which.status === 0 ? which.stdout.trim() : '';
	const found = findExecutable([env, fromPath, '/usr/bin/clang'], 'clang');
	if (!found) {
		throw fail('ECLANG', 'clang not found', [
			'pass --clang <path> or set $CLANG',
			'a dynamic image links every module with clang+wasm-ld and the runtime loader (x64_rtld.c)',
		]);
	}
	return found;
}

/** One argv line for the human log.  The module link repeats
 * `-Wl,--export-if-defined=` 29 times, which turns a dry-run into a wall of
 * text, so those are collapsed here — the exact argv stays in the JSON
 * summary (`argv[]`) and in the plan/module rows. */
export function shortArgv(bin, args) {
	const flags = (args || []).filter((a) => String(a).startsWith('-Wl,--export-if-defined='));
	if (flags.length <= 3) return `${bin} ${(args || []).join(' ')}`;
	const rest = (args || []).filter((a) => !String(a).startsWith('-Wl,--export-if-defined='));
	return `${bin} ${rest.join(' ')} --export-if-defined=<${flags.length} runtime symbols>`;
}

/** Gzip one file deterministically (`mtime=0`, no name) with the firmware
 * level, matching `gzip -n` and build-guest-fast.sh's output contract. */
export function gzipToFile(srcFile, destFile) {
	const bytes = gzipSync(fs.readFileSync(srcFile), { level: FIRMWARE_GZIP_LEVEL });
	fs.writeFileSync(destFile, bytes);
	return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * The plan block every summary/report carries (ok or refused): one row per
 * module with role/paths/size, the resolver's limits and notes, and the
 * rendered `describePlan()` table verbatim.
 */
export function planSummary(plan, modules) {
	return {
		ok: plan.ok,
		dynamic: true,
		entry: plan.exePath,
		interp: plan.interp ?? null,
		interpGuestPath: plan.interpGuestPath ?? null,
		moduleCount: modules.length,
		totalBytes: modules.reduce((sum, m) => sum + (m.moduleBytes ?? m.sizeBytes ?? 0), 0),
		limits: plan.limits ?? null,
		searchedDirs: [...(plan.searchedDirs ?? [])],
		notes: [...(plan.notes ?? [])],
		errors: plan.ok ? [] : [...(plan.errors ?? [])],
		description: describePlan(plan),
		modules: modules.map((m) => ({
			index: m.index,
			kind: m.kind,
			roles: [...m.roles],
			guestPath: m.guestPath,
			soname: m.soname,
			needed: [...m.needed],
			paths: [...m.paths],
			elfBytes: m.sizeBytes,
			elfSha256: m.elfSha256,
			tableBase: m.tableBase,
			firmwarePath: m.firmwarePath,
			moduleBytes: m.moduleBytes ?? null,
			moduleSha256: m.moduleSha256 ?? null,
			/* A direct program image is ONE artifact that internally carries every
			 * module, so only the entry row has bytes; a DSO row names the row
			 * that carries it instead of pretending to have a blob of its own. */
			carriedBy: m.moduleCarriedBy ?? null,
			liftArgv: m.liftArgv ?? null,
			linkArgv: m.linkArgv ?? null,
		})),
	};
}

/**
 * Lift + link every module of a resolved plan, one `.c6wasm` each.
 *
 * Both spawns are done here (never in the resolver) so a refused plan can
 * never reach a compiler: callers only get here with `plan.ok === true`.
 * A failure is attributed to the module that hit it — its guest path, SONAME,
 * role and table base — instead of being reported against the entry ELF.
 */
export function buildDynamicModules({ modules, fsLike, workDir, x64lang, clang, runtimeDir }) {
	const bytes = new Map();
	let liftMs = 0;
	let linkMs = 0;
	for (const module of modules) {
		const elfBytes = fsLike.readFile(module.guestPath);
		if (!elfBytes || elfBytes.length === 0) {
			throw fail('ELIFT', `module ${module.guestPath} is not readable from the rootfs`);
		}
		module.elfSha256 = createHash('sha256').update(elfBytes).digest('hex');
		let info = null;
		try {
			info = readElfBuffer(elfBytes);
		} catch (err) {
			throw fail('ELIFT', `module ${module.guestPath} is not a liftable ELF64 x86-64 image: ${err.message}`);
		}
		const hostPath = fsLike.hostPathOf(module.guestPath);
		if (!hostPath) throw fail('ELIFT', `module ${module.guestPath} has no host file in the rootfs`);
		const fixedElf = stageStableLiftInput({
			hostPath,
			sha256: module.elfSha256,
			stripped: info.isStripped ?? info.stripped ?? false,
			guestPath: module.guestPath,
		});
		const ll = path.join(workDir, `module-${module.index}.ll`);
		const c6wasm = path.join(workDir, `module-${module.index}.c6wasm`);
		const liftArgs = x64langModuleArgs({ elf: fixedElf, out: ll, tableBase: module.tableBase, kind: module.kind });
		const linkArgs = clangModuleLinkArgs({ ll, out: c6wasm, tableBase: module.tableBase, runtimeDir });
		module.liftArgv = [x64lang, ...liftArgs];
		module.linkArgv = [clang, ...linkArgs];

		log(
			`module  [${module.index + 1}/${modules.length}] ${module.kind} ${module.guestPath}` +
				`${module.soname ? ` (${module.soname})` : ''} -> ${module.firmwarePath}  table ${module.tableBase}`
		);
		log(`lift    ${x64lang} ${liftArgs.join(' ')}`);
		let t = now();
		const lift = spawnSync(x64lang, liftArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: process.env });
		if (lift.error) throw fail('EX64LANG', `cannot run ${x64lang} (${lift.error.message})`);
		const liftErr = String(lift.stderr || '');
		if (liftErr.trim()) process.stderr.write(liftErr);
		if (lift.status !== 0 || !fs.existsSync(ll) || fs.statSync(ll).size === 0) {
			const verdict = classifyX64langFailure(liftErr, { backend: 'ir' });
			try { fs.rmSync(ll, { force: true }); } catch { /* ignore */ }
			throw fail(
				'ELIFTMODULE',
				`module ${module.index} (${module.guestPath}${module.soname ? `, SONAME ${module.soname}` : ''}) failed to lift ` +
					`(exit ${lift.status})${verdict.diagnostic ? `:\n${verdict.diagnostic}` : ''}`,
				[
					`this module is ${module.kind === 'exe' ? 'the main program' : `a dependency (roles: ${module.roles.join(', ')})`} of ${modules[0].guestPath}`,
					...verdict.hints,
				]
			);
		}
		liftMs += now() - t;
		log(`link    ${shortArgv(clang, linkArgs)}`);
		t = now();
		const link = spawnSync(clang, linkArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: process.env });
		if (link.error) throw fail('ECLANG', `cannot run ${clang} (${link.error.message})`);
		const linkErr = String(link.stderr || '');
		if (linkErr.trim()) process.stderr.write(linkErr);
		if (link.status !== 0 || !fs.existsSync(c6wasm) || fs.statSync(c6wasm).size === 0) {
			const detail = linkErr.trim().split('\n').slice(-8).join('\n');
			throw fail('ELINKMODULE', `module ${module.index} (${module.guestPath}) failed to link (exit ${link.status})${detail ? `:\n${detail}` : ''}`, [
				'the module link needs clang with a wasm32 target (wasm-ld) and the x64 runtime sources next to x64lang (wasm/x64_runtime.c, wasm/x64_rtld.c)',
			]);
		}
		linkMs += now() - t;
		const built = fs.readFileSync(c6wasm);
		bytes.set(module.index, built);
		module.moduleBytes = built.length;
		module.moduleSha256 = createHash('sha256').update(built).digest('hex');
	}
	return { bytes, liftMs, linkMs };
}

/**
 * Lift a dynamic program with the DIRECT backend: one `x64lang --backend=direct`
 * run whose `--lib` list is the plan's DSOs in plan order.
 *
 * D3 S1/S2/S3 already do the loader's work inside that image: bases are
 * assigned by `link_assign_bases`, every module has its own window row in
 * `__w_win_table`, and the load-time tables (relocs/copies/PLTs) are applied
 * before the entry runs — the stats line carries them as
 * `modules=… relocs=… copies=… plts=…`.  The emitter therefore produces ONE
 * self-contained wasm32 image per program, not one artifact per module: the
 * direct backend refuses a DSO as module 0 ("lowers ET_EXEC images only"), and
 * `--module`/`--rtld`/`--table-base` stay IR loader metadata.  So the plan's
 * rows after the entry are *inside* the one artifact (reported as carried by
 * it, never as separate rows — buildFirmwareV2 gets only the entry), and
 * `<out>` stays the main program's module: it is the image the page
 * instantiates.
 *
 * A refusal is a *lift* diagnosis, never a tool-argument error: the lifter's
 * own stderr is written verbatim and its last lines ride in the error, with
 * the module list the command covered.  No partial artifact is left behind.
 */
export function buildDynamicDirectModules({ modules, fsLike, workDir, x64lang, argv }) {
	if (!Array.isArray(modules) || modules.length === 0) throw fail('ELIFT', 'the module plan is empty');
	/* Stage every module's ELF at the same content-keyed path the IR path uses,
	 * so a rebuild of the same image addresses the same lift inputs regardless
	 * of backend (`--lib` embeds the path string in the artifact). */
	const staged = [];
	for (const module of modules) {
		const elfBytes = fsLike.readFile(module.guestPath);
		if (!elfBytes || elfBytes.length === 0) {
			throw fail('ELIFT', `module ${module.guestPath} is not readable from the rootfs`);
		}
		module.elfSha256 = createHash('sha256').update(elfBytes).digest('hex');
		let info = null;
		try {
			info = readElfBuffer(elfBytes);
		} catch (err) {
			throw fail('ELIFT', `module ${module.guestPath} is not a liftable ELF64 x86-64 image: ${err.message}`);
		}
		const hostPath = fsLike.hostPathOf(module.guestPath);
		if (!hostPath) throw fail('ELIFT', `module ${module.guestPath} has no host file in the rootfs`);
		staged.push(
			stageStableLiftInput({
				hostPath,
				sha256: module.elfSha256,
				stripped: info.isStripped ?? info.stripped ?? false,
				guestPath: module.guestPath,
			})
		);
	}
	const entry = modules[0];
	const out = path.join(workDir, 'guest.direct.wasm');
	const args = x64langDirectArgs({ elf: staged[0], out, argv, libs: staged.slice(1) });
	entry.liftArgv = [x64lang, ...args];
	entry.linkArgv = null;
	log(
		`program ${modules.length} module(s) in ONE direct image:` +
			modules.map((m) => ` [${m.index}] ${m.kind} ${m.guestPath}`).join('') 
	);
	log(`direct  ${x64lang} ${args.join(' ')}`);
	const t = now();
	const run = spawnSync(x64lang, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: process.env });
	if (run.error) throw fail('EX64LANG', `cannot run ${x64lang} (${run.error.message})`);
	const runErr = String(run.stderr || '');
	/* x64lang's diagnostics go out verbatim; the hint is chosen from them, never
	 * guessed. */
	if (runErr.trim()) process.stderr.write(runErr);
	if (run.status !== 0 || !fs.existsSync(out) || fs.statSync(out).size === 0) {
		const verdict = classifyX64langFailure(runErr, { backend: 'direct' });
		try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
		throw fail(
			'ELIFTMODULE',
			`the direct program image for ${entry.guestPath} failed to lift (exit ${run.status})` +
				`${verdict.diagnostic ? `:\n${verdict.diagnostic}` : ''}`,
			[
				`this one lift covers every module of the program: ${modules.map((m) => m.guestPath).join(', ')}`,
				...verdict.hints,
			]
		);
	}
	const liftMs = now() - t;
	const built = fs.readFileSync(out);
	const sha256 = createHash('sha256').update(built).digest('hex');
	/* ONE artifact, and therefore ONE module row.  The emitter applies the
	 * program's load-time tables itself, so this wasm already holds every
	 * module's code/data at the base link_assign_bases gave it: there is no
	 * second blob, and a second `modules[]` row would hand the adapter the whole
	 * program as a DSO (`__x64_host_load_module` instantiates a `dso` row against
	 * the *caller's* memory/table, which this image does not import).  So only
	 * the entry gets bytes; every other plan row is reported as carried by it
	 * and is named in the `/2` row's `carries` list. */
	entry.moduleBytes = built.length;
	entry.moduleSha256 = sha256;
	entry.moduleCarriedBy = null;
	const carriedModules = modules.map((m) => m.firmwarePath);
	for (const module of modules) {
		if (module.index === entry.index) continue;
		module.moduleBytes = null;
		module.moduleSha256 = null;
		module.moduleCarriedBy = entry.firmwarePath;
	}
	log(
		`direct  ONE module row: ${entry.firmwarePath} carries ` +
			`${carriedModules.length - 1} plan module(s) internally (${carriedModules.slice(1).join(', ') || 'none'})`
	);
	return {
		bytes: new Map([[entry.index, built]]),
		carriedModules,
		liftMs,
		linkMs: 0,
		directStats: directStatsLine(runErr),
		argvUsed: argv,
		out,
		shared: true,
	};
}

/**
 * Assemble a `c6os-x64-alpine-image/2` container: the same `/1` rootfs
 * manifest + blob plus a `modules[]` table and the concatenated `.c6wasm`
 * bytes.  The rows are the adapter's installed-module shape (adapter.mjs
 * createModuleStore()/resolveInstalledModule()):
 *   path (absolute, what __x64_host_load_module resolves), kind ('image' for
 *   the entry, 'dso' for a library), soname, needed, module, sha256,
 *   elfSha256, tableBase, offset, bytes.
 *
 * Only modules that own bytes get a row.  The IR path has one `.c6wasm` per
 * module, so it passes every module and the offsets are the previous ones.  A
 * direct program image is one artifact that carries the whole program, so the
 * caller passes only the entry row; `carries` records the plan paths the image
 * already contains (an informational field the adapter ignores — the bytes are
 * the truth).
 * Returns `{ container, rows, modulesBlob, modulesBlobBytes, manifest }`.
 */
export function buildFirmwareV2({ packed, modules, moduleBytes, carries = null }) {
	const rows = [];
	const chunks = [];
	/** Buffer identity -> offset in the modules blob. */
	const offsets = new Map();
	let offset = 0;
	for (const module of modules) {
		const bytes = moduleBytes.get(module.index);
		if (!bytes || bytes.length === 0) throw fail('EFIRMWARE', `module ${module.firmwarePath} has no bytes`);
		let at = offsets.get(bytes);
		if (at === undefined) {
			at = offset;
			offsets.set(bytes, at);
			chunks.push(bytes);
			offset += bytes.length;
		}
		const row = {
			path: module.firmwarePath,
			kind: module.kind === 'exe' ? 'image' : 'dso',
			soname: module.soname ?? null,
			needed: [...module.needed],
			module: module.firmwarePath,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			elfSha256: module.elfSha256,
			tableBase: module.tableBase,
			offset: at,
			bytes: bytes.length,
		};
		/* One direct image backs one row; name the plan modules it already holds
		 * so a reader does not mistake the program for a single-object guest. */
		if (carries && Array.isArray(carries) && carries.length > 1 && row.kind === 'image') {
			row.carries = [...carries];
		}
		rows.push(row);
	}
	const modulesBlob = Buffer.concat(chunks);
	const manifest = {
		...packed.manifest,
		format: FIRMWARE_FORMAT_V2,
		modules: rows,
		modulesBytes: modulesBlob.length,
	};
	const container = serializeFirmwareContainerV2(manifest, packed.blob, modulesBlob);
	return { container, rows, modulesBlob, modulesBlobBytes: modulesBlob.length, manifest };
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
		/* null = not given: resolveClang() applies $CLANG / PATH. */
		clang: null,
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
	let firmwareModules = [];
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

		/* ---- 3b. --dry-run is answered after the plan (see 4b) ----------- */

		/* ---- 4. choose + validate the ELF -------------------------------- */
		t = now();
		let choice = null;
		let choiceError = null;
		try {
			choice = selectExecutable(rootfs, opts, imageConfig);
		} catch (err) {
			/* --dry-run reports the resolved plan without a toolchain, so an
			 * image that carries no liftable ELF still exits 0 there; a real
			 * build keeps the error. */
			if (!opts.dryRun) throw err;
			choiceError = err;
		}
		timings.selectMs = now() - t;
		if (choice) {
			if (opts.allowDynamic && isDynamicEntry(choice.elf)) {
				warnings.push('--allow-dynamic is the default behaviour now (a dynamic entry builds one .c6wasm per module); the flag is accepted and ignored');
				log(`warn    ${choice.guestPath} is dynamic; --allow-dynamic is implied (dynamic is the default)`);
			}
			log(
				`exe     ${choice.guestPath}  ${humanBytes(choice.size)}  ` +
					`${choice.elf.static ? 'static' : 'dynamic'}${choice.elf.stripped ? ' stripped' : ''} ${choice.elf.class} ${choice.elf.machine}` +
					`  (${choice.selection}${choice.hops.length ? `, ${choice.hops.length} symlink hop(s)` : ''})`
			);
		}

		/* ---- 4a. dynamic entry: resolve the module plan ------------------ */
		/* A PT_INTERP / DT_NEEDED entry is no longer an error: the image's own
		 * interpreter and libraries are the plan, and every module is lifted as
		 * its own .c6wasm.  A refused plan is a diagnosis, never a partial
		 * lift — it is reported and the build stops BEFORE any x64lang run. */
		const dynamic = Boolean(choice) && isDynamicEntry(choice.elf);
		let dynamicPlan = null;
		let dynamicModules = [];
		let dynamicFs = null;
		if (dynamic) {
			const resolvedPlan = resolveModulePlan({
				rootfs,
				entryGuestPath: choice.guestPath,
				libPaths: opts.libPaths,
				libs: opts.libs,
				warnings,
			});
			dynamicPlan = resolvedPlan.plan;
			dynamicFs = resolvedPlan.fsLike;
			const lines = describePlan(dynamicPlan);
			for (const line of lines) log(`plan    ${line}`);
			if (!dynamicPlan.ok) {
				const refused = fail(
					'EDYNAMICPLAN',
					`the dynamic module plan for ${choice.guestPath} was refused, so no module is lifted:`,
					[
						'every DT_NEEDED must have a provider inside the image rootfs (matched by SONAME)',
						`the shared loader holds ${MODULE_LIMIT} modules and ${SHARED_MEMORY_BYTES / (1024 * 1024)} MiB of image bytes; a bigger closure cannot be loaded`,
						'a glibc interpreter/libc is refused: the wasm runtime has no glibc loader',
					]
				);
				refused.plan = planSummary(dynamicPlan, []);
				throw refused;
			}
			/* The one bound the resolver cannot see: every module of the closure
			 * is imported into ONE Memory, so the sum has to fit it.  The direct
			 * backend carries its own geometry inside the artifact; the IR path
			 * compiles against SHARED_MEMORY_BYTES, so a closure over it is refused
			 * with the numbers instead of failing later inside wasm-ld. */
			const closureBytes = dynamicPlan.closureBytes ?? dynamicPlan.modules.reduce((n, m) => n + m.sizeBytes, 0);
			if (closureBytes > SHARED_MEMORY_BYTES) {
				const refused = fail(
					'EDYNAMICPLAN',
					`the dynamic module closure for ${choice.guestPath} holds ${dynamicPlan.modules.length} modules / ${closureBytes} bytes, which cannot share the guest's ${SHARED_MEMORY_BYTES}-byte Memory:`,
					[
						`modules: ${dynamicPlan.modules.length} (the loader holds ${MODULE_LIMIT})`,
						`module bytes: ${closureBytes} (the shared Memory is ${SHARED_MEMORY_BYTES})`,
						'a smaller closure or a larger SHARED_MEMORY_BYTES is required; half a closure is never lifted',
					]
				);
				refused.plan = planSummary(dynamicPlan, []);
				throw refused;
			}
			dynamicModules = planModules(dynamicPlan, dynamicFs);
		}

		/* ---- 4b. --dry-run: the plan + exact argv, nothing is run -------- */
		if (opts.dryRun) {
			timings.totalMs = now() - started;
			/* --dry-run must not need the toolchain: these are the names the
			 * build would use, resolved from the same flags/env it reads. */
			const x64langName = opts.x64lang || process.env.X64LANG_BIN || 'x64lang';
			const runtimeDirName = opts.runtimeDir || process.env.X64LANG_RUNTIME_DIR || '<x64lang>/wasm';
			const clangName = opts.clang || process.env.CLANG || 'clang';
			let argv = [];
			if (dynamic && dynamicPlan?.ok) {
				const dryBackend = resolveBackend(opts.backend ?? null);
				if (dryBackend.backend === 'direct' && dryBackend.source === 'flag') {
					/* One direct program image: the entry ELF plus one `--lib` per DSO
					 * in plan order.  It is the same command line the real build runs,
					 * so --dry-run is the authority on it. */
					const stagedElf = (module) => stableLiftInputPath(module.elfSha256);
					const directOut = path.join(workDir, 'guest.direct.wasm');
					argv = [
						{
							module: dynamicModules[0].firmwarePath,
							guestPath: dynamicModules[0].guestPath,
							kind: 'exe',
							tableBase: null,
							elf: stagedElf(dynamicModules[0]),
							x64lang: x64langDirectArgs({
								elf: stagedElf(dynamicModules[0]),
								out: directOut,
								argv: directArgvFor({ opts, imageConfig, guestPath: dynamicModules[0].guestPath }),
								libs: dynamicModules.slice(1).map(stagedElf),
							}),
							x64langBin: x64langName,
							clang: null,
							clangBin: null,
							artifact: directOut,
							/* every plan row this one image covers, in plan order */
							covers: dynamicModules.map((m) => m.firmwarePath),
						},
					];
				} else {
					argv = moduleArgv({
						modules: dynamicModules,
						fixedElfPath: (module) => stableLiftInputPath(module.elfSha256),
						workDir,
						x64langName,
						clangName,
						runtimeDir: runtimeDirName,
					});
				}
			} else if (choice) {
				const argvLine = [path.posix.basename(choice.guestPath)];
				argv = [
					{
						module: choice.guestPath,
						guestPath: choice.guestPath,
						kind: 'exe',
						tableBase: null,
						elf: stableLiftInputPath(choice.sha256),
						x64lang: x64langDirectArgs({ elf: stableLiftInputPath(choice.sha256), out: path.join(workDir, 'guest.direct.wasm'), argv: argvLine }),
						x64langBin: x64langName,
						clang: null,
						clangBin: null,
						artifact: path.join(workDir, 'guest.direct.wasm'),
					},
				];
			}
			for (const entry of argv) {
				log(
					`would lift ${entry.guestPath}${entry.kind === 'dso' ? ' (module)' : ''} with ${entry.x64langBin} ${entry.x64lang.join(' ')}` +
						(entry.covers ? `  (one direct program image covering ${entry.covers.length} module(s))` : '')
				);
				if (entry.clang) log(`would link  ${shortArgv(entry.clangBin, entry.clang)}  -> ${entry.artifact}`);
			}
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
				exe: choice
					? {
							guestPath: choice.guestPath,
							size: choice.size,
							sha256: choice.sha256,
							static: choice.elf.static,
							interpreter: choice.elf.interpreter ?? null,
							needed: [...choice.elf.needed],
							stripped: choice.elf.stripped,
							selection: choice.selection,
						}
					: null,
				exeError: choiceError ? { code: choiceError.code ?? null, message: choiceError.message } : null,
				dynamic,
				plan: dynamicPlan ? planSummary(dynamicPlan, dynamicModules) : null,
				argv,
				build: null,
				ir: null,
				wasm: null,
				firmware: null,
				warnings,
				timings: {
					resolveMs: timings.resolveMs,
					exportMs: timings.exportMs,
					selectMs: timings.selectMs ?? null,
					totalMs: timings.totalMs,
				},
				kept: opts.keep ? { workDir, rootfs, rootfsTempDir } : null,
			};
		}
		if (!choice) throw choiceError;

		/* the lifted IR lands in the work dir: fail early with a clear message
		 * instead of x64lang's "short write" when the filesystem is full */
		ensureFreeSpace(WORK_ROOT, estimateWorkBytes(choice.size), 'work dir');

		/* ---- 5. fix-start-sym: stage the stable lift input ---------------- */
		/* x64lang embeds the *input path string* in the lifted IR, so the IR
		 * (and therefore build-guest-fast.sh's content-keyed object cache)
		 * only repeats when the lift input path repeats.  stageStableLiftInput
		 * keeps one fixed ELF per content hash, so the same image means the
		 * same IR — a cache hit instead of a ~4 minute -Oz recompile — and a
		 * module rebuild is deterministic too. */
		const fixedElf = stageStableLiftInput({
			hostPath: choice.hostPath,
			sha256: choice.sha256,
			stripped: choice.elf.stripped,
			guestPath: choice.guestPath,
		});

		const x64lang = resolveX64lang(opts.x64lang);
		const runtimeDir = resolveRuntimeDir(opts.runtimeDir, x64lang);
		/* clang+wasm-ld links the IR modules; nothing on the direct path (static,
		 * or a dynamic program image) uses it, so it is resolved only when the
		 * IR module path actually runs — a direct build must not require clang
		 * to be installed. */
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
		/* A dynamic image takes the IR module path unless --backend=direct is
		 * explicit; that is the only case that needs the wasm linker. */
		const dynamicDirect = dynamic && requestedBackend === 'direct' && backendSource === 'flag';
		const clang = dynamic && !dynamicDirect ? resolveClang(opts.clang) : null;
		const agent = isAgentElf(choice.guestPath) && !opts.fork;
		if (opts.fork && isAgentElf(choice.guestPath)) {
			warnings.push('--fork forced the shell profile for a uya-agent ELF; the shipped TUI expects the agent profile');
		}
		/* The direct module bakes its process argv: --argv when given, else the
		 * image's Entrypoint+Cmd (docker's own process), else argv[0]'s
		 * basename.  The IR guest takes argv from createRuntime() instead. */
		const directArgv = directArgvFor({ opts, imageConfig, guestPath: choice.guestPath });
		if (requestedBackend === 'ir' && opts.argv !== null && opts.argv !== undefined) {
			warnings.push('--argv is baked by the direct backend only; the ir guest takes argv from createRuntime() (ignored)');
		}
		if (requestedBackend === 'direct' && !dynamic && (opts.libs.length || opts.libPaths.length)) {
			warnings.push('--lib/--lib-path apply to the ir lift only; ignored for --backend=direct');
		}
		let usedBackend = requestedBackend;
		let directStats = null;
		let directArgvUsed = null;
		const wasmTmp = path.join(workDir, 'guest.wasm');
		/* Set by the dynamic path: the lifted modules, their per-module argv and
		 * bytes.  The firmware turns this into a `/2` container (§7). */
		let moduleBuild = null;
		let moduleSummary = dynamicPlan ? planSummary(dynamicPlan, dynamicModules) : null;

		if (dynamic) {
			/* ---- 5b. dynamic: one direct image, or one .c6wasm per module --- */
			/* D3 S1–S3 gave the direct backend its program model: `--lib` per
			 * DSO plus `--soft-mmu` emits ONE self-contained wasm32 image that
			 * already holds every module at the base the linker assigned, with
			 * the load-time tables (relocs/copies/PLTs) applied.  It cannot emit
			 * one artifact per module yet (a DSO as module 0 is refused: "the
			 * direct backend lowers ET_EXEC images only"), so the plan's rows
			 * are backed by that one image (aliased in the firmware, §buildFirmwareV2).
			 * An *explicit* `--backend=direct` takes that path.  A defaulted/env
			 * `direct` keeps the IR module rows, because that is the shape that
			 * predates D3 and the tool's default must not change silently; the
			 * warning says how to ask for the direct one. */
			const directProgram = dynamicDirect;
			if (requestedBackend === 'direct' && !directProgram) {
				warnings.push(
					`--backend=direct came from ${backendSource === 'env' ? '$X64LANG_BACKEND' : 'the default'}, so a dynamic image keeps the IR module rows; ` +
						'pass --backend=direct explicitly to emit the one direct program image (D3)'
				);
			}
			ensureFreeSpace(
				WORK_ROOT,
				dynamicModules.reduce((sum, m) => sum + estimateWorkBytes(m.sizeBytes), 0),
				'work dir'
			);
			if (directProgram) {
				usedBackend = 'direct-modules';
				log(
					`modules ${dynamicModules.length} (interp ${dynamicPlan.interpGuestPath ?? 'none'}): ` +
						'lifting as ONE direct program image (--lib per DSO, --soft-mmu, --argv)'
				);
				moduleBuild = buildDynamicDirectModules({
					modules: dynamicModules,
					fsLike: dynamicFs,
					workDir,
					x64lang,
					argv: directArgv,
				});
				directArgvUsed = moduleBuild.argvUsed;
				directStats = moduleBuild.directStats;
			} else {
				usedBackend = 'modules';
				log(`modules ${dynamicModules.length} (interp ${dynamicPlan.interpGuestPath ?? 'none'}): lifting each with --backend=ir`);
				moduleBuild = buildDynamicModules({
					modules: dynamicModules,
					fsLike: dynamicFs,
					workDir,
					x64lang,
					clang,
					runtimeDir,
				});
			}
			timings.liftMs = moduleBuild.liftMs;
			timings.linkMs = moduleBuild.linkMs;
			const entryBytes = moduleBuild.bytes.get(0);
			if (!entryBytes || entryBytes.length === 0) throw fail('ELINK', 'the entry module produced no wasm');
			fs.writeFileSync(wasmTmp, entryBytes);
			moduleSummary = planSummary(dynamicPlan, dynamicModules);
			log(
				directProgram
					? `modules lifted ${toSecs(moduleBuild.liftMs)} (one direct image) ` +
						`-> 1 module row (the image carries ${dynamicModules.length} module(s)), ` +
						`image ${humanBytes(entryBytes.length)}`
					: `modules lifted ${toSecs(moduleBuild.liftMs)} / linked ${toSecs(moduleBuild.linkMs)} ` +
						`-> ${dynamicModules.length} .c6wasm, entry ${humanBytes(entryBytes.length)}`
			);
		} else if (requestedBackend === 'direct') {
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
				directStats = directStatsLine(directErr);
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
		} else if (!moduleBuild) {
			timings.linkMs = 0;
			if (opts.asyncify) warnings.push('--asyncify is only produced by the ir link; ignored for --backend=direct');
			if (opts.split || opts.jobs) warnings.push('--split/--jobs only apply to the ir link; ignored for --backend=direct');
		}
		const wasmBytes = fs.statSync(wasmTmp).size;
		const wasmSha = sha256File(wasmTmp);
		log(`link    ${toSecs(timings.linkMs)} -> ${humanBytes(wasmBytes)} wasm  sha256 ${wasmSha.slice(0, 16)}…`);

		let gzipInfo = null;
		if (opts.gzip) {
			const gzPath = `${wasmTmp}.gz`;
			if (usedBackend === 'ir') {
				/* the IR link wrote it: `build-guest-fast.sh --gzip` */
				if (!fs.existsSync(gzPath)) throw fail('ELINK', `--gzip requested but build-guest-fast.sh wrote no ${gzPath}`);
				gzipInfo = { bytes: fs.statSync(gzPath).size, sha256: sha256File(gzPath) };
			} else {
				/* direct / direct-modules: there is no link script to pass --gzip
				 * to, the artifact is one file, so gzip it here — deterministic
				 * `gzip -n` equivalent (mtime 0, no name) */
				gzipInfo = gzipToFile(wasmTmp, gzPath);
			}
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
			let written;
			if (moduleBuild) {
				/* `/2`: the `/1` rootfs container plus a modules[] table and the
				 * concatenated .c6wasm bytes.  Only modules that own bytes get a
				 * row: the IR path has one .c6wasm per module; a direct program
				 * image is one artifact that carries the whole program (its row
				 * records the plan paths in `carries`). */
				const containerModules = dynamicModules.filter((module) => moduleBuild.bytes.has(module.index));
				const built = buildFirmwareV2({
					packed,
					modules: containerModules,
					moduleBytes: moduleBuild.bytes,
					carries: moduleBuild.carriedModules ?? null,
				});
				const container = gzipSync(built.container, { level: FIRMWARE_GZIP_LEVEL });
				fs.writeFileSync(fwTmp, container);
				written = {
					bytes: container.length,
					sha256: createHash('sha256').update(container).digest('hex'),
					containerBytes: built.container.length,
					manifestBytes: built.container.length - FIRMWARE_HEADER_BYTES - packed.blob.length - built.modulesBlob.length,
					modulesBlobBytes: built.modulesBlobBytes,
				};
				firmwareModules = built.rows;
			} else {
				written = await writeFirmware(fwTmp, packed.manifest, packed.blob, FIRMWARE_GZIP_LEVEL);
			}
			timings.firmwareMs = now() - t;
			firmware = {
				out: path.resolve(opts.firmware),
				bytes: written.bytes,
				sha256: written.sha256,
				containerBytes: written.containerBytes,
				manifestBytes: written.manifestBytes,
				format: moduleBuild ? FIRMWARE_FORMAT_V2 : packed.manifest.format,
				source,
				sourceSha256: packed.manifest.sourceSha256,
				blobBytes: packed.blob.length,
				entries: packed.counts.entries,
				dirs: packed.counts.dirs,
				files: packed.counts.files,
				symlinks: packed.counts.symlinks,
			};
			if (moduleBuild) {
				firmware.modules = firmwareModules.length;
				/* The blob length equals the bytes actually stored; a direct
				 * program image is one row and one blob. */
				firmware.modulesBytes = written.modulesBlobBytes;
				/* Plan modules the entry image already contains (direct path only):
				 * these are rows of the plan, not rows of the container. */
				firmware.carried = dynamicModules.length - firmwareModules.length;
				firmware.moduleTable = firmwareModules.map((row) => ({
					path: row.path,
					kind: row.kind,
					soname: row.soname,
					tableBase: row.tableBase,
					offset: row.offset,
					bytes: row.bytes,
					sha256: row.sha256,
					carries: Array.isArray(row.carries) ? [...row.carries] : null,
				}));
			}
			log(
				`firmware ${toSecs(timings.firmwareMs)} -> ${humanBytes(written.bytes)} ` +
					`(${packed.counts.entries} entries, ${humanBytes(packed.blob.length)} blob` +
					`${moduleBuild ? `, ${firmwareModules.length} module(s), ${humanBytes(firmware.modulesBytes)} modules blob` : ''})`
			);
			if (!moduleBuild && packed.manifest.format !== FIRMWARE_FORMAT) {
				throw fail('EFIRMWARE', `internal: packed format ${packed.manifest.format} != ${FIRMWARE_FORMAT}`);
			}
		}

		/* ---- 8. install outputs (rollback on failure) -------------------- */
		const outAbs = path.resolve(opts.out);
		const installs = [{ src: wasmTmp, dest: outAbs }];
		if (opts.gzip && fs.existsSync(`${wasmTmp}.gz`)) installs.push({ src: `${wasmTmp}.gz`, dest: `${outAbs}.gz` });
		if (firmware) installs.push({ src: path.join(workDir, 'guest.c6img.gz'), dest: firmware.out });
		/* The provenance stamp travels with the wasm (see x64langIdentity):
		 * the corpus compares this file's x64lang with the one in use and
		 * rebuilds instead of silently running a stale lift. */
		const stampFile = path.join(workDir, 'guest.stamp.json');
		fs.writeFileSync(stampFile, `${JSON.stringify({
			tool: 'x64-docker-guest',
			x64lang: x64langIdentity(opts.x64lang),
			backend: {
				used: usedBackend,
				argv: directArgvUsed,
				/* per-module rows so a corpus run can tell which .c6wasm belongs
				 * to which guest path/SONAME without parsing the firmware */
				modules: moduleSummary
					? moduleSummary.modules.map((m) => ({
							path: m.firmwarePath,
							kind: m.kind,
							soname: m.soname,
							tableBase: m.tableBase,
							sha256: m.moduleSha256,
						}))
					: null,
			},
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
			dynamic,
			/** the resolved module plan (dynamic entries only; refused plans
			 * never reach this point — they throw with `.plan` attached) */
			plan: moduleSummary,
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
		if (summary.exeError) lines.push(`  exe:     (none) ${summary.exeError.message}`);
		else if (summary.exe) {
			lines.push(
				`  exe:     ${summary.exe.guestPath}  ${summary.exe.size} B  ` +
					`${summary.exe.static ? 'static' : 'dynamic'}` +
					`${summary.exe.interpreter ? ` (PT_INTERP ${summary.exe.interpreter})` : ''}  (${summary.exe.selection})`
			);
		}
		for (const line of summary.plan?.description ?? []) lines.push(`  ${line}`);
		for (const entry of summary.argv ?? []) {
			lines.push(`  would lift ${entry.guestPath} with ${entry.x64langBin} ${entry.x64lang.join(' ')}`);
			if (entry.clang) lines.push(`  would link ${entry.artifact} with ${shortArgv(entry.clangBin, entry.clang)}`);
		}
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
	if (summary.plan) {
		for (const line of summary.plan.description ?? []) lines.push(`  ${line}`);
		for (const module of summary.plan.modules) {
			lines.push(
				`  module ${module.index}: ${module.kind} ${module.firmwarePath}  ` +
					`${module.moduleBytes ? `${module.moduleBytes} B` : 'no separate blob'}` +
					`${module.soname ? `  (SONAME ${module.soname})` : ''}` +
					`${module.moduleBytes ? `  tableBase ${module.tableBase}` : ''}` +
					`${module.carriedBy ? `  (carried by ${module.carriedBy})` : ''}`
			);
		}
	}
	lines.push(
		`  wasm:    ${summary.wasm.bytes} B  sha256 ${summary.wasm.sha256}` +
			`${summary.wasm.imports ? `\n  imports: ${summary.wasm.imports.join(', ') || '(none)'}` : ''}`
	);
	if (summary.wasm.gzip) lines.push(`  gzip:    ${summary.wasm.gzip.bytes} B  sha256 ${summary.wasm.gzip.sha256}`);
	if (summary.firmware) {
		lines.push(
			`  firmware: ${summary.firmware.out}  ${summary.firmware.bytes} B  ` +
				`${summary.firmware.entries} entries (${summary.firmware.files} files, ` +
				`${summary.firmware.symlinks} symlinks)` +
				`${summary.firmware.modules ? `  format ${summary.firmware.format}, ${summary.firmware.modules} module(s), ${summary.firmware.modulesBytes} B` : ''}`
		);
		for (const row of summary.firmware.moduleTable ?? []) {
			lines.push(
				`  module   ${row.path}  ${row.kind}${row.soname ? `  soname ${row.soname}` : ''}  ` +
					`${row.bytes} B  tableBase ${row.tableBase}` +
					`${row.carries ? `  (carries ${row.carries.length} plan module(s))` : ''}`
			);
		}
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
		const payload = { ok: false, tool: 'x64-docker-guest', error: err.message, code: err.code ?? null, hints };
		if (err.plan) payload.plan = err.plan;
		process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
		return;
	}
	process.stderr.write(`x64-docker-guest: ${err.message}\n`);
	if (err.plan?.description && err.code === 'EDYNAMICPLAN') {
		/* the resolver's table is already inside err.message; this keeps the
		 * line-per-line form readable in a terminal */
		for (const line of err.plan.description) process.stderr.write(`  ${line}\n`);
	}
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