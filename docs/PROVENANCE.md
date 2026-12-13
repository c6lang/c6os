# Wasm artifact provenance

Four binaries are published with the GitHub Pages site and cannot be rebuilt in
CI: the x64lang-lifted Alpine BusyBox guest, the gzip-only uya-agent TUI
module, the c6os wasm kernel, and the Alpine image pair (`manifest.json` +
`image.bin`).  Their byte counts and sha256 digests used to be copied by hand
into `web/x64-alpine/README.md` and `docs/x64lang-soft-mmu-page.md`; that is
how the tree ended up publishing three different generations of the same file
(`docs/PROVENANCE.md` is the fix).

**This file is the single machine-readable source of truth.**  The JSON block
under “Machine-readable record” owns the pins; the tables in the README and in
`docs/x64lang-soft-mmu-page.md` are generated from it, and
`make check-wasm-provenance` fails when any of the three disagree with the
bytes on disk:

```sh
make check-wasm-provenance          # verify: files vs record vs published tables
make check-wasm-provenance-update   # re-pin from the files on disk + regenerate tables
```

Do not hand-edit a published hash anywhere: rebuild/install the artifact, run
`make check-wasm-provenance-update`, and commit the record with the binary.

## Checker contract

`tools/ci/check-wasm-provenance.mjs` (run by `make check-wasm-provenance`)
does exactly this, in order:

1. **Artifact pins.** For every entry in `artifacts` it stats the file and
   recomputes its sha256, then compares both against the record.  A mismatch is
   a hard failure with the shape
   `published <recorded>, actual <computed>, file <path>`.  When an artifact has
   an `expands_to` block (the agent is gzip-only) the file is inflated with
   zlib and the expanded bytes and digest are checked the same way.
2. **Published tables.** Every `published_tables` entry with
   `"mode": "generated"` is a fenced block between the named markers; the
   checker regenerates that block from the record and compares it byte for
   byte.  `--update` rewrites it.  Entries with `"mode": "watch"` are files
   outside this record’s edit scope that are known to carry a *superseded*
   pin: the checker reports each stale digest it finds there as a named
   warning so the stale copy cannot be mistaken for the current one.
3. **Applet manifest.** It boots the shipped guest through the page’s own
   adapter (`web/x64-alpine/web/adapter.mjs`) and runs the probe argv from
   `applet_manifest` (`busybox --list`).  The emitted list must equal
   `applet_manifest.applets` exactly, and every name in
   `applet_manifest.not_built_in` must be absent.  This is why the README can
   publish an applet count: the count is checked against the artifact, not
   against a build log.
4. **Cross-checks.** `cross_checks` asserts that an independent pin elsewhere
   in the tree (today: `GZIP_ASSETS` in
   `tools/wasm-browser/build-x64-alpine.mjs`) still carries the same
   expanded-agent size and digest.  The checker cannot update that file; if it
   drifts, the failure names the file and the missing needle.
5. **Generation warnings.** A `known_mismatch` block on an artifact is a
   *named warning*, not a pass and not (yet) a failure: it records that the
   shipped file is not what the committed source builds.  It is printed on
   every run and summarised as `PASS (N named warning(s))`; `--strict` turns
   named warnings into failures.  An artifact marked `"repin_pending": true`
   additionally reports a stale size/digest as a named
   `kernel-generation (repin pending)` warning instead of a hard failure,
   because `abi/wasm-linux/*` is still landing and the file is being replaced
   while this record is in review.  The integrator removes both fields and runs
   `--update` once the kernel settles; until then the warning is the visible
   truth, not a silent pass.

Exit codes: `0` verified (named warnings allowed), `1` drift, `2` usage or
unreadable record.  `--update` re-derives `bytes`/`sha256` (and the expanded
size/digest) from the files on disk, regenerates the generated tables, then
runs the full verification again; it never invents a pin for a missing file and
it never edits a `watch` file.

## Machine-readable record

The JSON between the markers is parsed by the checker; the rest of this file is
the human record for the same data.

<!-- provenance:json:begin -->
```json
{
  "schema": "c6os-wasm-provenance/1",
  "updated_by": "node tools/ci/check-wasm-provenance.mjs --update",
  "artifacts": [
    {
      "id": "guest-x64-alpine-busybox",
      "path": "web/x64-alpine/build/busybox-sh-uya.wasm",
      "bytes": 11346777,
      "sha256": "e2edd99ddf121b1d343114ab8bfc84fd28ff36c954cc4167f7a3cbae6d6a9f54",
      "what": "x64lang-lifted Alpine BusyBox 1.38.0 ash + applets (x86_64 -> wasm32), soft MMU, X4d fork/execve/wait4, signal engine, sendmsg/recvmsg DNS path, flat call/ret stack + preemption points, setjmp/longjmp return-stack reconciliation (`@x64_ljsave`), `uname(2)`, `socketpair(2)` (the AF_UNIX pair itself is owned by the page adapter, not by the wasm kernel -- see web/x64-alpine/README.md); **no asyncify instrumentation** (retired 2026-12-05, see docs/x64lang-asyncify-retirement.md)",
      "record": {
        "source_tree": "/tmp/sig-verify/base/x64lang (content-pinned snapshot, not a git checkout; the canonical ~/x64lang tree cannot build this guest) + the patch series in tools/x64lang/patches applied in the documented order (softmmu-ceiling-windows, flat-call-stack, preempt-sched, msg-sendmsg-recvmsg, sigframe-rsp-parity, socketpair; signal-engine is already in the snapshot) After those patches `wasm/x64_runtime.c` is `7e0859b3…` (232,377 B), and with `socketpair.patch` on top it is `528d323f…` (234,086 B)",
        "source_commit": "snapshot identified by content: wasm/x64_runtime.c dd4a2f31…, wasm/x64_mmu.c c99fa0ce…, src/x64/lift.c6 1360b5e2…, build/x64lang 710f6581…; canonical x64lang main is 0e7770b760855a3700b4a21e37e368e04a0411ee (no wasm/x64_mmu.c, 0 X64_SOFT_MMU)",
        "toolchain": "clang/wasm-ld 19.1.4 (Deepin, /usr/lib/llvm-19/bin), node v24.13.1",
        "build_command": "<patched tree>/build/x64lang /tmp/guest-tty/busybox-tty-lift.elf -o busybox-p.ll --lift-all --soft-mmu --preempt --preempt-block 256 --preempt-retstack 65536 --no-cache && sh tools/x64lang/build-guest-fast.sh --ir busybox-p.ll --out web/x64-alpine/build/busybox-sh-uya.wasm --opt O1 --split 0 --jobs 8 --runtime-dir <patched tree>/wasm --preempt",
        "measured": "182.9 s for the IR compile stage (one clang -O1 pass over 113 MB of IR) and 4.5 s for the wasm-opt -O1 post pass on a cold object cache (188.5 s total); a runtime-only change relinks in 5.8 s off the same IR object. No wasm-opt --asyncify stage (that pass alone was ~260 s). --split 0 is mandatory: llvm-split rejects `musttail call void @__x64_call(i64, ptr)` with mismatched parameter counts",
        "inputs": [
          {
            "path": "/tmp/guest-tty/busybox-tty-lift.elf",
            "bytes": 3401048,
            "sha256": "0b4c9cb9d74885623aebc25fe0a0ded47d9eced7f2760242cd6a9d817b15628b",
            "location": "external",
            "note": "BusyBox 1.38.0 x86_64-musl ELF fed to the patched lifter (--lift-all --soft-mmu --preempt)"
          },
          {
            "path": "/tmp/fold/busybox-p.ll",
            "bytes": 113531711,
            "sha256": "bea018efeb6e28f1646415cfd789d9382d202398ce72d4960cc9d8fc7b506012",
            "location": "external",
            "note": "113,531,711 B of LLVM IR with preemption points, the @x64_ljsave records and the flat longjmp dispatcher rows baked in; deterministic for the same lifter and inputs"
          },
          {
            "path": "/tmp/sig-verify/base/x64lang/wasm/x64_runtime.c",
            "bytes": 198216,
            "sha256": "dd4a2f31ffb41b5072ee0e71fe8a52722ffa8b1dbfdc6e372edb920fa7268600",
            "location": "external",
            "note": "runtime baseline; the patch series in tools/x64lang/patches applies on top"
          },
          {
            "path": "/tmp/sig-verify/base/x64lang/wasm/x64_mmu.c",
            "bytes": 168906,
            "sha256": "c99fa0ce2b9bef231453336cdca8cf9ade1d4be41d5fe838ccf8612e2945f01a",
            "location": "external",
            "note": "soft MMU; absent from the canonical tree"
          },
          {
            "path": "/tmp/sig-verify/base/x64lang/src/x64/lift.c6",
            "bytes": 0,
            "sha256": "1360b5e24bf4186d21e39a0769ead9530acad18ceec1ac629e3864f6fbe207c6",
            "location": "external",
            "note": "lifter source (bytes not recorded)"
          },
          {
            "path": "/tmp/ljfix/tree/build/x64lang",
            "bytes": 15211168,
            "sha256": "6577fbf3ae590479f7c1633502ae5b6612564982829a61a6f03068ee3c31efd2",
            "location": "external",
            "note": "patched lifter binary that produced the IR (base snapshot + the five patches, including the setjmp/longjmp return-stack reconciliation)"
          },
          {
            "path": "tools/x64lang/patches/flat-call-stack.patch",
            "bytes": 18900,
            "sha256": "6c872857bc4ebbec1453f042085ead5a300f280d8fd42a6ec41360e224000dad",
            "location": "repo",
            "note": "musttail call/ret stack so the lifter can emit preemption points; required by preempt-sched"
          },
          {
            "path": "tools/x64lang/patches/preempt-sched.patch",
            "bytes": 94915,
            "sha256": "9d3033dcbd557f1bc89c0ea69e3b69d1afe3724e66377e149743a55916efa0a5",
            "location": "repo",
            "note": "applies after flat-call-stack; periodic scheduler, SIGALRM wall timer, per-task return stacks, setjmp/longjmp return-stack reconciliation (@x64_ljsave; a longjmp resumes a frame whose abandoned call chain never popped the return stack), the uname(63) syscall, and the fork fix (syscall result published after the flat-unwind check)"
          },
          {
            "path": "tools/x64lang/patches/msg-sendmsg-recvmsg.patch",
            "bytes": 15424,
            "sha256": "04d33f9cd425489e03166e503402f93219817a63b2d0e7ad545543380fafc47f",
            "location": "repo",
            "note": "applies after the baseline; implements sendmsg(46)/recvmsg(47)"
          },
          {
            "path": "tools/x64lang/patches/sigframe-rsp-parity.patch",
            "bytes": 4843,
            "sha256": "5f116d8a7704eece618380643b5c3654ff3c7ec49d7aa61b88d4dd7935317d61",
            "location": "repo",
            "note": "applies after msg-sendmsg-recvmsg; rt_sigframe %rsp parity"
          },
          {
            "path": "tools/x64lang/patches/socketpair.patch",
            "bytes": 6403,
            "sha256": "225929d56dc8f2cf826432dec0a777100ae698bdf9fd0550ba91653817571653",
            "location": "repo",
            "note": "applies last; adds X64_NR_SOCKETPAIR (53) to the runtime dispatcher and forwards it to the guest linux.syscall with the same out-pointer translation as getsockname, so the adapter builds the pair host-side"
          },
          {
            "path": "tools/x64lang/patches/signal-engine.patch",
            "bytes": 33149,
            "sha256": "33d215d60f524f8a8b595307d249aaca174e3696a41154d929a68ed4491a3565",
            "location": "repo",
            "note": "already applied in the baseline snapshot"
          },
          {
            "path": "tools/x64lang/build-guest-fast.sh",
            "bytes": 18589,
            "sha256": "7bc8855716f616f34fd915120915702a204502b711ec45df55889ad69def85f6",
            "location": "repo",
            "note": "incremental builder; --preempt maps to -DX64_PREEMPT=1 -DX64_FLAT_CALL=1 and adds -mtail-call when the IR has musttail; --split 0 is part of this recipe (llvm-split rejects the flat musttail shape)"
          }
        ]
      },
      "superseded": [
        {
          "bytes": 11346722,
          "sha256": "a71cb6bd958f0964e3c14b804b40b99d6a22aef3d09fc731335e8443edad5a73",
          "note": "socketpair-less live guest: `wget http://... -> https://...` aborted with `wget: socketpair: Function not implemented` because runtime syscall 53 still fell through to X64_ENOSYS"
        },
        {
          "bytes": 11060056,
          "sha256": "3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb",
          "note": "asyncify-era guest (shipped until 2026-12-05): same source and patches, lifted without --preempt and instrumented by wasm-opt --asyncify; kept for comparison, cannot fork under the flat scheduler"
        },
        {
          "bytes": 11058873,
          "sha256": "d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08",
          "note": "pre-sendmsg/sigframe signal-engine build"
        },
        {
          "bytes": 11060056,
          "sha256": "5abdf9fc207da1f0bf7e508fd3708d5d6d564184ec2b32dde39c09daf82fa189",
          "note": "sendmsg/recvmsg only, before sigframe parity"
        },
        {
          "bytes": 10586959,
          "sha256": "9dcaf0927640a8cc58c29f7e6bf5cd6b0bad401bfdd5e5b67e4c8c33e87bbe53",
          "note": "soft-MMU final-tree rebuild, pre-DNS"
        },
        {
          "bytes": 9308932,
          "sha256": "3b2cb3eb55b5aa2886323199fba09545dbd370ff623f4b112a83a994ba0934c8",
          "note": "first soft-MMU guest with the stack-pad fix"
        }
      ]
    },
    {
      "id": "guest-x64-alpine-agent-gz",
      "path": "web/x64-alpine/build/uya-agent-tui.wasm.gz",
      "bytes": 15769072,
      "sha256": "413d1823fc3de6738f7a95992808e0e5c6a8fdb826c8765a4438997125e38762",
      "what": "uya-agent TUI module, gzip -9 -n of the 172,940,902 B lifted wasm (agent profile: argv/env imports, soft MMU, no fork)",
      "expands_to": {
        "path": "build/uya-agent-tui.wasm",
        "bytes": 172940902,
        "sha256": "5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067",
        "note": "inflated from the shipped .gz; the raw module is not committed (above GitHub's 100 MiB per-file limit)"
      },
      "record": {
        "source_tree": "/tmp/x64lang-jump = canonical x64lang tree + tools/x64lang/patches/callseed.patch + tools/x64lang/patches/jump-table.patch",
        "source_commit": "canonical x64lang main 0e7770b760855a3700b4a21e37e368e04a0411ee plus the two patches; runtime/argv-env variant under /tmp/argv-env/x64lang/wasm",
        "toolchain": "clang/wasm-ld 19.1.4 (Deepin, /usr/lib/llvm-19/bin), node v24.13.1",
        "build_command": "sh tools/x64lang/build-guest-fast.sh --ir /tmp/x64lang-jump/agent.ll --out uya-agent-tui.wasm --agent --opt O1 --split 16 --jobs 8 --gzip --cache-dir /tmp/jump-relift/cache --runtime-dir /tmp/argv-env/x64lang/wasm --wait",
        "measured": "link 1175 s (wasm 172,940,902 B, gz 15,769,072 B); lift --lift-all --soft-mmu 275 s",
        "inputs": [
          {
            "path": "/tmp/x64lang-jump/agent.ll",
            "bytes": 1647181963,
            "sha256": "7e4bd4cb002bcec37cb5cd83cf248436e6ca3c31adf92df841781bfedc870b97",
            "location": "external",
            "note": "lifted agent IR (--lift-all --soft-mmu)"
          },
          {
            "path": "/tmp/x64lang-jump/build/x64lang",
            "bytes": 0,
            "sha256": "f880d556eda2b68833b32c67c19bbeb1a282c1bf3da3860aa25520f36213c1c1",
            "location": "external",
            "note": "lifter binary for the jump-table build"
          },
          {
            "path": "/tmp/argv-env/x64lang/wasm/x64_runtime.c",
            "bytes": 148456,
            "sha256": "aaf1c57914e107ccbac27d7aca5fc30461f648a7e8b84e997788b2a7e968dae8",
            "location": "external",
            "note": "agent-profile runtime (X64_HOST_ARGV argv/env variant)"
          },
          {
            "path": "/tmp/argv-env/x64lang/wasm/x64_mmu.c",
            "bytes": 168906,
            "sha256": "c99fa0ce2b9bef231453336cdca8cf9ade1d4be41d5fe838ccf8612e2945f01a",
            "location": "external",
            "note": "same soft MMU source as the guest"
          },
          {
            "path": "tools/x64lang/patches/callseed.patch",
            "bytes": 43064,
            "sha256": "bc004ffea1901af6f664b259285464c525a74d84ec1cb44f77a1cbd7ce43d7bc",
            "location": "repo",
            "note": "call-target seeding (first half of the agent lift fixes)"
          },
          {
            "path": "tools/x64lang/patches/jump-table.patch",
            "bytes": 31929,
            "sha256": "02eb82c3c29b49fda2e55539f50d678397e2569d0c32b48595000a6e0d0ddafc",
            "location": "repo",
            "note": "relative-32 jump-table seeding (fixes the reason-4 trap at 0x8837c0)"
          },
          {
            "path": "tools/x64lang/patches/argv-env.patch",
            "bytes": 4536,
            "sha256": "e845ff373ca9df2d5553b25c91b6fbdb2d23390b9c3291e43ac4977ab7a61ae6",
            "location": "repo",
            "note": "host argv/env imports used by the agent module"
          },
          {
            "path": "tools/x64lang/build-guest-fast.sh",
            "bytes": 18589,
            "sha256": "7bc8855716f616f34fd915120915702a204502b711ec45df55889ad69def85f6",
            "location": "repo",
            "note": "same builder as the guest; the builder’s later edits only add the --preempt and --split-0 handling, and the agent module is built with neither, so this artifact is unaffected by the revision bump (the .gz is not rebuilt here)"
          }
        ]
      },
      "superseded": [
        {
          "bytes": 11267624,
          "sha256": "1f63000199096873dfea1bf0211a69b24b009b169f10df3824d121391c783f43",
          "note": "pre-jump-table soft-MMU agent (expanded 115,719,512 B, sha 6bae96fa…)"
        },
        {
          "bytes": 10074581,
          "sha256": "71d6e3a587aa962dfff89f6d287ea4a4e8add9e4db6b5208893dc41a44a1cc6f",
          "note": "first live-ELF soft-MMU agent"
        }
      ]
    },
    {
      "id": "kernel-c6os-wasm",
      "path": "web/x64-alpine/c6os/build/wasm-load/c6os.wasm",
      "bytes": 557467,
      "sha256": "521e99a042bfa0815ac8bd9ef93aa229880466b8de65795ceafbd28a8d253c6a",
      "what": "c6os wasm kernel used by the page (wasm-load flavor: kernel + port/wasm + abi/wasm-linux syscall layer)",
      "record": {
        "source_tree": "this repository: kernel/, port/wasm/, abi/wasm-linux/, tests/wasm/wasm_load_main.c6 (built by the Makefile rule for $(WASM_LOAD_BUILD)/c6os.wasm)",
        "source_commit": "6665fac (last commit touching the kernel inputs: the guest sees the page real terminal geometry, /dev/ptmx gives a working pty; builds on 58aa947 dynamic per-process/object tables)",
        "toolchain": "c6 0.6.7 (sha256 73cd1078b1527d1290a940c945466970d450cc8f387edc503da4f13f36823199) at ~/.local/bin/c6, wasm-ld/clang 19.1.4 (/usr/lib/llvm-19/bin). The saved older compiler on this host is ~/.c6os/bin/c6.bak, c6 0.6.3 (TinyCC 0.9.28rc, sha256 e07e5a87315f4f8fa5eacfc3305e0b124dea16358eafac3fac9151f581e8f0df).",
        "build_command": "make build/wasm-load/c6os.wasm WASM_C6=/home/winger/.c6os/bin/c6.bak",
        "measured": "reproducible from the committed tree: `make check-clean-tree-build` extracts exactly the tracked files and rebuilds to the byte-identical 557,467 B / 521e99a0… artifact (earlier builds: 556,732 B / a6f943da…) (see tools/ci/check-clean-tree-build.mjs). The kernel reads the hand-written IR abi/wasm-linux/wasm_mem.ll (memory.size/memory.grow); it is a tracked source, and `make check-tracked-inputs` fails if any build input is untracked or ignored.",
        "inputs": [
          {
            "path": "abi/wasm-linux/wasm_mem.ll",
            "sha256": "cad4de92ff9c02defe477faf93e770d58949705269a5626e933012fd69abfdb0"
          }
        ]
      },
      "superseded": [
        {
          "bytes": 556732,
          "sha256": "a6f943da3b0f07bcf1138cd545b8957fc1510b230029d483758cd3dbc487bb53",
          "note": "kernel before the TIOCGWINSZ/TIOCSWINSZ -ENOTTY fix (abi/wasm-linux/wasm_syscall.c6): answered geometry for file/pipe/socket objects, so musl isatty(3) was true everywhere"
        },
        {
          "bytes": 540161,
          "sha256": "f89e9a747562b760b20c3a49989e3d35bd48c3e23a094be2e40c6bc5ff14f998",
          "note": "kernel built from source_commit 58aa947, before the terminal-geometry / ptmx change in 6665fac"
        }
      ]
    },
    {
      "id": "image-manifest",
      "path": "web/x64-alpine/image/manifest.json",
      "bytes": 71879,
      "sha256": "c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e",
      "what": "c6os-x64-alpine-image/1 manifest (520 entries) for the Alpine 3.22.8 minirootfs used by the page VFS",
      "record": {
        "source_tree": "official alpine-minirootfs-3.22.8-x86_64 tar.gz",
        "source_commit": "sourceSha256 2d7f46af9b7e86ad64ebeba3fe9b75b62dd5b259e708afb2ab21268f627696e5 (recorded in the manifest itself)",
        "toolchain": "node v24.13.1 image packer; container/document shape owned by web/x64-alpine/web/image-firmware.mjs",
        "build_command": "the packer writes manifest.json (format c6os-x64-alpine-image/1, entries sorted depth-first) plus image.bin = every regular file's bytes concatenated in entry order; manifest.generatedAt = 2026-12-03T17:40:05.465Z",
        "measured": "manifest.blobBytes (8,297,278) equals the image.bin size on disk; verified by the page's own image loader and by the checker",
        "inputs": [
          {
            "path": "web/x64-alpine/image/manifest.json",
            "bytes": 71879,
            "sha256": "c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e",
            "location": "repo",
            "note": "self-pin: the manifest is both an artifact and the image's index"
          }
        ]
      },
      "superseded": []
    },
    {
      "id": "image-blob",
      "path": "web/x64-alpine/image/image.bin",
      "bytes": 8297278,
      "sha256": "64327505bcfc30c828e68a3f1015f269ff50645747dd6803887eb0fcd521e7b1",
      "what": "Alpine minirootfs image blob addressed by image/manifest.json (entry offsets)",
      "record": {
        "source_tree": "same alpine-minirootfs-3.22.8-x86_64 tar.gz as image-manifest",
        "source_commit": "sourceSha256 2d7f46af9b7e86ad64ebeba3fe9b75b62dd5b259e708afb2ab21268f627696e5",
        "toolchain": "node v24.13.1 image packer",
        "build_command": "concatenate every regular file in manifest entry order (offsets/bytes in the manifest), no compression",
        "measured": "8,297,278 B = manifest.blobBytes",
        "inputs": []
      },
      "superseded": []
    }
  ],
  "applet_manifest": {
    "artifact": "guest-x64-alpine-busybox",
    "probe_argv": [
      "busybox",
      "--list"
    ],
    "count": 48,
    "applets": [
      "ash",
      "busybox",
      "cat",
      "clear",
      "cut",
      "date",
      "df",
      "dmesg",
      "du",
      "echo",
      "env",
      "false",
      "find",
      "free",
      "grep",
      "gzip",
      "head",
      "ifconfig",
      "kill",
      "less",
      "ls",
      "mkdir",
      "mount",
      "nc",
      "nslookup",
      "ping",
      "printf",
      "ps",
      "pwd",
      "rm",
      "sed",
      "sh",
      "sleep",
      "sort",
      "stat",
      "tail",
      "tar",
      "top",
      "touch",
      "tr",
      "true",
      "uname",
      "uptime",
      "vi",
      "wc",
      "wget",
      "which",
      "xargs"
    ],
    "not_built_in": [
      "awk",
      "base64",
      "bzip2",
      "chmod",
      "chown",
      "cp",
      "curl",
      "dd",
      "diff",
      "hostname",
      "id",
      "ln",
      "mktemp",
      "mv",
      "netstat",
      "nproc",
      "route",
      "sha256sum",
      "telnet",
      "tftp",
      "udhcpc",
      "unzip",
      "xz"
    ],
    "note": "`curl` is provided as the /usr/bin/curl POSIX-sh wrapper plus the $ENV-injected curl() function, not as a BusyBox applet; `nproc` is absent, so /proc/cpuinfo is probed with `grep -c '^processor'`."
  },
  "published_tables": [
    {
      "path": "web/x64-alpine/README.md",
      "mode": "generated",
      "kind": "artifacts",
      "begin": "<!-- provenance:table:begin -->",
      "end": "<!-- provenance:table:end -->"
    },
    {
      "path": "web/x64-alpine/README.md",
      "mode": "generated",
      "kind": "applets",
      "begin": "<!-- provenance:applets:begin -->",
      "end": "<!-- provenance:applets:end -->"
    },
    {
      "path": "docs/x64lang-soft-mmu-page.md",
      "mode": "generated",
      "kind": "artifacts",
      "begin": "<!-- provenance:table:begin -->",
      "end": "<!-- provenance:table:end -->"
    },
    {
      "path": "docs/c6os-x4d-real-process.md",
      "mode": "watch"
    }
  ],
  "cross_checks": [
    {
      "file": "tools/wasm-browser/build-x64-alpine.mjs",
      "needles": [
        "expandedBytes: 172940902",
        "expandedSha256: '5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067'"
      ],
      "why": "the dist builder independently pins the agent gz expansion; the two copies must agree"
    }
  ]
}
```
<!-- provenance:json:end -->

## Artifact records

Each record above answers the four questions the audit requires — which source
tree, which toolchain, which exact command, which inputs — for the artifact it
describes.  Two facts are worth repeating here because they are load-bearing:

- **The shipped guest and agent are not reproducible from the canonical
  x64lang tree.**  `~/x64lang` on this host is `main` at
  `0e7770b760855a3700b4a21e37e368e04a0411ee`; it has no `wasm/x64_mmu.c` and
  `grep -c X64_SOFT_MMU wasm/x64_runtime.c` is `0`.  The builds above used
  content-pinned snapshots (`/tmp/sig-verify/base/x64lang`, `/tmp/x64lang-jump`,
  `/tmp/argv-env/x64lang`) whose files are pinned by sha256 in the records.
  The guest recipe below is the one that actually reproduces the shipped
  `busybox-sh-uya.wasm` today.
- **The shipped kernel is from a different source generation.**  The
  `known_mismatch` block is a named warning, not a silent pass: a clean build
  of the committed tree yields `1e6da699…`, the shipped file is
  `77d27fc9…`.  The integrator re-pins after the in-flight
  `abi/wasm-linux/*` work lands.

### Guest rebuild recipe (reproduces the shipped bytes)

```sh
# 1. baseline: /tmp/sig-verify/base/x64lang (wasm/x64_runtime.c dd4a2f31…,
#    wasm/x64_mmu.c c99fa0ce…, built lifter build/x64lang 710f6581…)
# 2. patch series on that snapshot, in this order:
patch -p1 < tools/x64lang/patches/softmmu-ceiling-windows.patch
patch -p1 < tools/x64lang/patches/flat-call-stack.patch
patch -p1 < tools/x64lang/patches/preempt-sched.patch          # 9d3033dc…
patch -p1 < tools/x64lang/patches/msg-sendmsg-recvmsg.patch     # 04d33f9c…
patch -p1 < tools/x64lang/patches/sigframe-rsp-parity.patch     # 5f116d8a…
#    (signal-engine.patch, 33d215d6…, is already applied in the snapshot;
#     ctxswitch-setcontext.patch is a separate wasm-EH series, not part of this
#     chain — see docs/x64lang-context-switch.md)
# 3. lift and link from the patched tree (no asyncify stage any more):
<patched tree>/build/x64lang /tmp/guest-tty/busybox-tty-lift.elf \
    -o /tmp/fold/busybox-p.ll --lift-all --soft-mmu --preempt \
    --preempt-block 256 --preempt-retstack 65536 --no-cache
sh tools/x64lang/build-guest-fast.sh \
  --ir /tmp/fold/busybox-p.ll \
  --out web/x64-alpine/build/busybox-sh-uya.wasm \
  --opt O1 --split 0 --jobs 8 \
  --runtime-dir <patched tree>/wasm --preempt
```

`--split 0` is mandatory: `llvm-split` rejects `musttail call void
@__x64_call(i64, ptr)` on the flat call stack, and the builder salts its
object-cache keys with the raw `--split` argument, so any other value produces
a functionally equivalent but byte-different module.  The whole chain was rerun
from the snapshot above while landing the `@x64_ljsave` fix: the five patches
apply cleanly in that order, the rebuilt lifter is 15,211,168 B /
`6577fbf3…`, the runtime is `7e0859b3…`, the relift is 113,531,711 B /
`bea018ef…`, and a relink off the cached IR object reproduces the
then-shipped 11,346,722 B / `a71cb6bd…` byte for byte in 5.0 s.

Landing `socketpair(2)` rebuilt the same chain with `socketpair.patch` on top:
the runtime becomes `528d323f…` (234,086 B), the IR object cache key is
unchanged (the patch only touches `wasm/x64_runtime.c`), and the guest becomes
11,346,777 B / `e2edd99d…`.  The runtime stage is byte-reproducible here, but
the post-link `wasm-opt -O1` stage is not reproducible on this host (wasm-opt
120 with clang 19.1.4 turns the same `7e0859b3…` runtime into a
11,345,319 B / `fcd15354…` module), so this pin records the artifact that was
actually built and verified instead of claiming a byte-for-byte match with the
previous one.

### Agent rebuild recipe

```sh
# lift the native uya-agent with the jump-table-patched lifter
/tmp/x64lang-jump/build/x64lang <uya-agent ELF> --lift-all --soft-mmu \
  -o /tmp/x64lang-jump/agent.ll --stats
sh tools/x64lang/build-guest-fast.sh \
  --ir /tmp/x64lang-jump/agent.ll \
  --out uya-agent-tui.wasm \
  --agent --opt O1 --split 16 --jobs 8 --gzip \
  --cache-dir /tmp/jump-relift/cache \
  --runtime-dir /tmp/argv-env/x64lang/wasm --wait
```

The lift takes 275 s and the link 1175 s (1.65 GB IR); `--gzip` writes the
`gzip -9 -n` delivery copy the page fetches.  The raw module is never
committed.

### 单文件 `/2` 容器（`image/image-uya.c6img.gz`，当前发布的固件）

页面现在发布的是**一个文件**：`web/x64-alpine/image/image-uya.c6img.gz`。
格式为 `c6os-x64-alpine-image/2` —— 在 `/1` 的 manifest + rootfs blob 之后
追加 `modules[]` 表和拼接起来的 `.c6wasm` 字节；`/1` 的布局一个字节没动，
所以只会读 `/1` 的读者看到的是格式错误，而不是一个坏镜像。构建脚本：
`web/x64-alpine/image/build-uya-image.mjs`，打包走
`tools/x64-docker-image.mjs` 的 `packRootfs`，抬 agent 走
`tools/x64-docker-guest.mjs` 的 `x64langDirectArgs`。

| 项 | 值 |
|---|---:|
| `image-uya.c6img.gz` | 33,822,260 B，sha256 `eb6c3a2f…3ebb`（全值见下） |
| 容器（gunzip 后） | 412,699,199 B，sha256 `ce9a560b…821f9` |
| `entries` | 736 行（107 dir + 155 file + 474 symlink），rootfs blob 7,435,424 B |
| `modules` | 10 行，合计 405,179,025 B |
| `/bin/busybox`（`kind:"image"`） | 33,377,673 B，sha256 `1927207c…`；`carries` = `/bin/busybox` + `/lib/c6os/libc.musl-x86_64.so.1.c6wasm` |
| `/usr/local/bin/uya-agent`（`kind:"program"`） | 100,203,406 B，sha256 `67d1e9b5…`，`argv` = `["uya-agent","--version"]` |
| `/sbin/apk`（`kind:"program"`） | 105,085,157 B，sha256 `9b10aa34…`，ELF `ada6a5f4…`（69,648 B），`argv` = `["apk"]`，闭包 `libcrypto.so.3`/`libz.so.1`/`libapk.so.2.14.10`+musl，已 lift 入模块 (unsupported_insns=0) |
| `/usr/bin/wl-demo`（`kind:"program"`） | 9,189,719 B，sha256 `d748398b…`，ELF `bf80bce0…`（745,704 B，`gcc -static -Os`，**无 `-s`**、无 PT_INTERP），`argv` = `["wl-demo"]`，闭包为空（静态）；`tests/linux/wl_demo.c` 的产物，由 `--program-elf` 装进 rootfs 树，所以页面无需 `?wlDemo=` 就能开窗口 |
| `/usr/bin/wl-input-demo`（`kind:"program"`） | 9,198,069 B，sha256 `786fffaf…`，ELF `4a9e2bcb…`（746,104 B，`gcc -static -Os`，无 `-s`、无 PT_INTERP、无 `.dynamic`），`argv` = `["wl-input-demo"]`，闭包为空（静态）；`tests/linux/wl_input_demo.c` 的产物，同样由 `--program-elf` 装进 rootfs 树，所以页面无需 `?wlInputDemo=` 就能跑交互式客户端 |
| `/usr/bin/git`（`kind:"program"`） | 110,870,549 B，sha256 `de1c9a2c…89f8`，ELF `55b83504…e12b`（4,097,368 B：git 2.49.1 源码构建 + `strip --strip-all`），`argv` = `["git"]`，闭包 `ld-musl-x86_64.so.1` + `libz.so.1`（`libs: 'auto'` 解析 PT_INTERP/DT_NEEDED，按 dev:ino 折叠），已 lift 入模块（unsupported_insns=0）；来历见下 |
| `manifest.generatedAt` | `2026-12-08T04:06:58.329Z`（镜像的 `Created`） |
| `manifest.sourceSha256` | `617b834a…`（镜像 id，不是 tar 的 sha） |

<!-- 行宽豁免：下面块里的 sha256 全值与对齐的模块行都是不可断的字面量。 -->

```
image-uya.c6img.gz  eb6c3a2fc114f5d2eec8f69cc04264dd75acdeccba3b6da7dc798cae67763ebb
container (raw)     ce9a560b3afacf9b1f9ef0c29a5f44169cf3caacc778be53ae5e8fa515c821f9
module /bin/busybox               1927207c9b3da1996faf4744f304dc983a914a4f06b9626a736d8a88aebe8abd
  elf (pre-lift)                  6dcd5f0190e8f4b055c2823b3d97660704b97d70c60cd3d3cf9805922fde1302
module /usr/local/bin/uya-agent   67d1e9b558fd61c1263da35616c44e7d8a0493f4b5f246c05ce1824fa92464a6
module /sbin/apk                   9b10aa3429a484b531c9c8cc5134c3b1210a85dd0e5474428dc2951fe4d0e152
  elf (pre-lift, 8,207,592 B)     bbff24cf1211ec702e4fbe3a4a326cdf85dc8d0c03483fbe08d0f16e85fe8f4e
module /usr/bin/wl-demo            d748398b3b17b04664a8dc57e955396e493d8d4a892a717b645daca87ea0dfd2
  elf (static, unstripped, 745,704 B)
                                  bf80bce0c9c1488d2d185034b4caf7176cb4928ef6f8f7a570e344d62f96003f
module /usr/bin/wl-input-demo      786fffaf09791d7b2e0a59183aa6d4bc275874b2dfe7863f93dccc72f3b86f36
  elf (static, unstripped, 746,104 B)
                                  4a9e2bcb63f2a1bd0f1427bdba0a89f912cf9a168b47ba4be94964186b6e0023
module /usr/bin/git                de1c9a2c46bf5ecea3d701d1aa7dbb0d69b84c4b3d61f1dc5c200937a49889f8
  elf (stripped, 4,097,368 B)     55b835046cbb3b0762bb9287a036bcab4166e5cbd66c3c97baaf239e5fd4e12b
image id (sourceSha256)           617b834ae828d6c5225817b48411e32987a78531ef8a5a8e17aa08559b993938
```

**`/usr/bin/git` 的身世：源码构建，不是发行版包。** 上游
`git-2.49.1.tar.xz`（kernel.org）在 `alpine:3.22-uya` 容器里 `apk add
build-base linux-headers zlib-dev perl` 之后构建，配方脚本
`web/x64-alpine/image/git/build.sh`（`make git` 的注释里也抄了一份）：

```
make -j$(nproc) NO_CURL=1 NO_OPENSSL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_TCLTK=1 \
  NO_PERL=1 NO_PYTHON=1 NO_INSTALL_HARDLINKS=1 NO_REGEX=1 \
  CFLAGS="-Os -fno-strict-aliasing" prefix=/usr
make …同开关 prefix=/usr install DESTDIR=/tmp/gitsrc-install
strip --strip-all /tmp/gitsrc-install/usr/bin/git    # 19,301,936 -> 4,097,368 B
```

- **发行版那份 git 抬不动**：Alpine 的 git 链 `libpcre2-8.so.0`，lifter 在
  `pcre2_compile_8` 里撞到 `unsupported two-byte opcode 0x0f c5` 直接拒绝，所以
  这一份把可选依赖全关掉重编。
- **`strip --strip-all` 是必需的，方向和 wl-demo 相反**：未 strip 的 git 里
  `_start` 是 `NOTYPE`/size 0，lifter 报 `entry point is not the start of a
  sized function`。wl-demo 要 `.symtab` 是为了发现函数边界；git 是动态 PIE，
  符号表反而挡路，而且它不走 `--program-elf` 的静态 ELF 检查（`PROGRAMS` 里
  没有 `fromHost`）。
- **这一行在 2026-12-13 用修好的 lifter 重新 lift 过**：同一份 4,097,368 B
  ELF、同一组 `--argv`/闭包，模块从 115,207,267 B（sha256 `32b3dacb…`）变成
  110,870,549 B（sha256 `de1c9a2c…`），改动是 lifter 的冷跳转表发现 + direct
  后端多模块支持。容器是外科式替换：只换这一行的 blob、重算 `modulesBytes`
  与外部 pin，其余九个 module 行和 736 条 rootfs entry 逐字节未动（rootfs
  blob 的 sha256 `33375648…` 不变，`manifest.generatedAt`/`source` 也不变）。
- **没有 HTTPS**：`NO_CURL=1 NO_OPENSSL=1`，`git clone https://…`、`fetch`、
  `push` 都不可能工作。这一行的目标是本地仓库操作。
- **rootfs 只带能跑的部分**：`/usr/libexec/git-core` 是 139 条符号链接 + 21 个
  小 helper（大 ELF 靠 argv[0] 分派回 `/usr/bin/git`），`/usr/share/git-core`
  是 16 个 init 模板；`scalar`、`git-daemon`、`git-http-backend`、`git-shell`
  等 7 个大 ELF（约 87 MB）**没有打包**：没有 module 行它们本来也无法 exec。
- **诚实边界**：容器与 module 行都对（guest 里 `git --version` 回答
  `git version 2.49.1`），但 `git init` 目前在 guest 里失败：git 写出的
  `.git/config` 前 36 字节是 NUL，于是 `fatal: bad config line 1`。
  这不是缺 syscall（那条通路上每个 syscall 都返回成功且写满请求的字节数），
  而是 program 行写通路的数据完整性缺陷，属 `web/x64-alpine/web/adapter.mjs`
  的范围。`web/x64-alpine/tests/check-firmware-git-chromium.mjs` 把这个症状
  逐字钉住（KNOWN GAP 段），修好后那条断言会反过来报警。


`/bin/busybox` 行是从 `/1` 容器 `image/image.c6img.gz` **逐字节复用**的
（脚本先比对 rootfs 里 `/bin/busybox` 与 `/lib/libc.musl-x86_64.so.1` 的
sha256，对不上就拒绝复用），所以 shell 通路的身世仍是上面 §Guest 的记录，
这里不重复。

**`--argv` 是产物的一部分，不是可选装饰。** 同一个静态 ELF
（`/usr/local/bin/uya-agent`，8,207,592 B，sha256 `bbff24cf…`）抬三次得到
三个不同的模块：大小只差几字节（argv 的字节数不同），sha256 三个都不同。

| 抬法 | wasm |
|---|---:|
| 不带 `--argv` | 比提交值略大（非提交值） |
| `--argv /usr/local/bin/uya-agent` | 比提交值略小（非提交值） |
| `--argv uya-agent,--version` | **100,203,406 B**（提交的 program 行） |

`--argv` 被烘进模块的初始栈、并记在 module 行的 `argv` 字段上，所以复现时
少这一个旗标，module 行的 sha256 立刻对不上。

完整构建命令（三步；`<lifter-tree>` 是 §1 那条 44 片链建出来的 x64lang）：

```sh
# 0) 输入：alpine:3.22-uya（alpine:3.22 + 预编译静态 uya-agent 的 COPY-only
#    镜像）与它里面那份 /usr/local/bin/uya-agent（8,207,592 B / bbff24cf…）
#    docker image inspect --format '{{.Created}}' alpine:3.22-uya
#    -> 2026-12-08T12:06:58.329666033+08:00     （就是 generatedAt 的来源）

# 1) 把 rootfs 里那份 agent 抬成模块。--argv 原文：uya-agent,--version
X64LANG_RUNTIME_DIR=<lifter-tree>/wasm \
node tools/x64-docker-guest.mjs --rootfs <rootfs> \
  --exe /usr/local/bin/uya-agent --argv uya-agent,--version \
  --backend=direct --gzip \
  --x64lang <lifter-tree>/build/x64lang \
  --runtime-dir <lifter-tree>/wasm \
  --out /tmp/uya-image/agent.wasm
#    x64lang 真正收到的 argv 是：
#    <rootfs>/usr/local/bin/uya-agent --backend=direct --soft-mmu --lift-all \
#      --argv uya-agent,--version -o /tmp/uya-image/agent.wasm --stats
#    产物 100,203,406 B / 67d1e9b5…，即提交的 program 行

# 2) 打 /2 容器：复用 /1 的 /bin/busybox 行 + 上面的 agent 模块，gzip level 6
node web/x64-alpine/image/build-uya-image.mjs \
  --rootfs <rootfs> \
  --agent-wasm /tmp/uya-image/agent.wasm \
  --agent-argv uya-agent,--version \
  --generated-at 2026-12-08T12:06:58.329666033+08:00 \
  --source-sha256 617b834ae828d6c5225817b48411e32987a78531ef8a5a8e17aa08559b993938 \
  --out web/x64-alpine/image/image-uya.c6img.gz --verify
```

三件钉住 sha 的事实：

- **同输入同参数两次运行字节一致**。用同一棵 `--rootfs` 连跑两次
  `build-uya-image.mjs`，两次的长度与 sha256 都相同，`cmp` 无差异；
  `--generated-at` 缺省会退到 `docker image inspect` 的 `Created`（`--rootfs`
  模式下则直接报 `EGENERATEDAT`），**从不取墙钟**，所以这个字段不会自己漂。
- **rootfs 里每个 entry 都带 `mtimeMs`**，因此"同一棵树"是可复现的前提：
  重新 `docker export` + 解包会重新盖 11 条导出时才产生的目录/文件的
  mtime（`/`、`/dev`、`/dev/console`、`/dev/pts`、`/dev/shm`、`/.dockerenv`
  …），gzip 会随之差十几个字节。上表这组数字就是这样来的：从另一次
  导出的树重打，与当时提交的 `393771cd…` 的差别**只有那 11 条 mtime**（raw 大小、
  manifest 长度、blob 与十个 module 行都逐字节相同）。`--verify` 把这种差别
  变成硬失败，而不是悄悄换掉发布文件。
- **历史（保留，但不再代表当前发布物）**：本文件 `guest-x64-alpine-agent-gz`
  那条记录的 `uya-agent-tui.wasm.gz`（15,769,072 B，膨胀后 **172,940,902 B**）
  与 `docs/c6os-x4d-real-process.md` 里的 **44,805,228 B**（旧独立
  `uya-agent-tui.wasm` 原文）都是 `/2` 之前的交付形态；现在 agent 是 `/2`
  容器里的一行 `kind:"program"`（100,203,406 B），页面不再单独取这两个文件。

### Kernel

```sh
make build/wasm-load/c6os.wasm C6_ROOT="$HOME/c6" \
     WASM_CLANG=/usr/lib/llvm-19/bin/clang
```

This is the command CI would need to reproduce the kernel; it is not part of
the provenance gate (the gate only *reports* that the committed tree and the
shipped image are different generations).

## Superseded pins

`superseded` entries are history, not claims: they exist so the checker and
reviewers can recognise an old digest.  `docs/c6os-x4d-real-process.md` still
publishes one of them (`1f630001…`, the pre-jump-table agent gz) and is listed
as `mode: "watch"` because it is outside this record's edit scope; the checker
reports it as a named warning until that file is re-pinned.