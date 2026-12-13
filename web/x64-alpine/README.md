# x64-alpine — c6os + x64lang Alpine shell + uya-agent TUI

One self-contained static page that boots ONE firmware file: a
`c6os-x64-alpine-image/2` container holding the `alpine:3.22-uya` rootfs, its
own x64lang-lifted `/bin/busybox` as the guest row, and the prebuilt
`uya-agent` as a program row the guest shell can `execve()`.  It is the GitHub
Pages root page and is served under the repository project prefix:

    https://<user>.github.io/c6os/

## Layout

<!-- 行宽豁免：4 空格缩进的两列清单，列对齐就是语义，断行反而读不懂；
     本文件自 5467395f 起即如此排列（AGENTS.md 边界 3）。勿按 80 码点重排。 -->

    index.html                          xterm.js terminal page
    coi-serviceworker.js                COOP/COEP shim for GitHub Pages
    web/page.js                         page driver (xterm <-> SAB rings)
    web/worker.js                       module Worker: c6os + guest + TUI host
    web/adapter.mjs                     c6os <-> x86_64 linux.syscall adapter
    web/vfs.mjs                         image.bin VFS
    web/tty-host.mjs                    SAB tty line discipline host
    web/net-host.mjs                    c6os socket imports -> synchronous net bridge
    web/net-bridge.mjs                  SAB RPC bridge to the nested network Worker
    web/net-worker.bundle.js            generated WebSocket relay + DoH Worker
    web/tty-layout.mjs                  SAB layout shared by page and Worker
    web/supervisor.js                   liveness watchdog Worker (own thread; owns the guest Worker handle)
    web/vendor/xterm/                   vendored xterm.js 5.x (MIT)
    build/busybox-sh-uya.wasm           /1 fallback guest wasm, 48 applets, soft MMU (pinned in docs/PROVENANCE.md)
                                        -- NOT fetched by a default boot any more
    build/uya-agent-tui.wasm.gz         gzip-only uya-agent TUI, soft MMU (pinned in docs/PROVENANCE.md)
    rootfs-version.json                 THE ROOTFS VERSION MANIFEST: 684 B, ONE `default` slot whose
                                        urls[0] is the same-origin path ./image/image-uya.c6img.gz
                                        (tools/x64-rootfs-publish.mjs writes it; Pages ships both)
    web/rootfs-cache.mjs                manifest parse + version compare + atomic OPFS rootfs cache
    image/image-uya.c6img.gz            THE SINGLE-FILE FIRMWARE: one c6os-x64-alpine-image/2 container,
                                        the alpine:3.22-uya rootfs + TEN module rows — /bin/busybox
                                        kind:"image" (that row IS the guest), /usr/local/bin/uya-agent
                                        kind:"program" (what execve() swaps in), and eight more
                                        program rows (getent/iconv/getconf/scanelf/apk/wl-demo/
                                        wl-input-demo/git).  Staged and deployed; producer:
                                        image/build-uya-image.mjs
    image/image.c6img.gz                the base /2 container: the byte-identical busybox row source
                                        and the rootfs-only build input.  Source file only, NOT staged
    image/image-agent.c6img.gz          the SUPERSEDED opt-in agent container (alpine:3.22 + nodejs).
                                        Build fixture only, NOT staged (see below)
    image/manifest.json                 c6os-x64-alpine-image/1 manifest (520 entries): /1 fallback + node
    image/image.bin                     suites, NOT staged into web/dist any more
    image/build-uya-image.mjs           producer of image/image-uya.c6img.gz (commands below)
    c6os/build/wasm-load/c6os.wasm      shipped c6os wasm kernel (pinned in docs/PROVENANCE.md)

The shell path is the **X4d real process model**: ash uses real
`clone`/`fork`/`vfork`, `execve` and `wait4`; every guest process has its own
c6os fd table and signal-disposition/mask row. The same guest carries X4e
path-mutation syscalls and X4f `clone3`/`pipe2`; kernel pipes are nonblocking
in-memory rings, and `echo hi | cat` is a real shell pipeline test.  `ls` is a real
fork + execve + wait4 child (`forkCount=1 execCount=1`, child pid 2), and the
shell's `exit` reaches `exit_group`.  `web/adapter.mjs` keeps one
`WebAssembly.Instance` per process, snapshots the parent's linear memory on
fork, and runs the child from a private copy; the same dispatch closure serves
the out-of-band `uya-agent` module.

Everything in `index.html` and `web/` uses relative URLs.  The page and Worker
therefore work both at a server root and under `/c6os/` without a `<base>` tag
or a build-time prefix rewrite.  `page.js` resolves the configurable asset
paths (`firmwareUrl`, `guestUrl`, `agentUrl`, `agentGzUrl`, `c6osUrl`,
`imageManifestUrl`, `imageBlobUrl`) against `document.baseURI` and creates the
Worker with `new URL('./worker.js', import.meta.url)`.

GitHub Pages cannot send `content-encoding`, so the page never relies on
server-side gzip: the Worker fetches `build/uya-agent-tui.wasm.gz` as an
ordinary `application/gzip` file and inflates it with the platform
`DecompressionStream('gzip')`.  The agent is **gzip-only**: the expanded module
is 172,940,902 B (pinned in `docs/PROVENANCE.md`), which exceeds GitHub's
100 MiB per-file limit, so the raw `.wasm` is not committed or served.  There is no raw fallback for the agent: a
failed fetch or inflate is reported explicitly (the shell and the BusyBox guest
remain ordinary uncompressed files).  The same helper is used by the Node smoke
worker, so the page and Worker work on a plain static host.

GitHub Pages cannot send custom response headers, so `coi-serviceworker.js`
registers a same-origin service worker that adds `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`; the page then
gets `crossOriginIsolated === true` and `SharedArrayBuffer` on the reload.
There is no page-side command API: every byte typed in xterm travels through
the shared-memory IN ring to the c6os tty host and the guest's `read(2)`.

## The single-file firmware: ONE container, ten rows

The published page boots **one** file, `image/image-uya.c6img.gz`.  It is a
`c6os-x64-alpine-image/2` container built from the `alpine:3.22-uya` docker
image's **own rootfs**, plus ten module rows: the guest, the agent, every other
executable the lifter can take today, and git:

<!-- 行宽豁免：GFM 表格一行就是一整行，断行会破坏表格；列宽由内容决定。 -->

| row | kind | path | bytes | what it is for |
| --- | --- | --- | ---: | --- |
| 0 | `image` | `/bin/busybox` | 33,377,673 | THE guest. `firmwareGuestModule()` returns this row, so a boot downloads **no** separate guest wasm |
| 1 | `program` | `/usr/local/bin/uya-agent` | 100,203,406 | the agent. `execve("/usr/local/bin/uya-agent")` in the guest swaps this module in, so `uya-agent` typed at the prompt is the image's own file |
| 2 | `program` | `/usr/bin/getent` | 9,186,446 | `getent` lifted direct (`libc.musl` linked in), argv `["getent"]` |
| 3 | `program` | `/usr/bin/iconv` | 9,069,683 | `iconv`, same shape |
| 4 | `program` | `/usr/bin/getconf` | 9,091,952 | `getconf`, same shape |
| 5 | `program` | `/usr/bin/scanelf` | 9,906,371 | `scanelf`, same shape |
| 6 | `program` | `/sbin/apk` | 105,085,157 | `apk` (apk-tools 2.14.13) lifted direct with its `libcrypto.so.3`/`libz.so.1`/`libapk.so.2.14.10` closure, argv `["apk"]`, sha256 `9b10aa34…` |
| 7 | `program` | `/usr/bin/wl-demo` | 9,189,719 | the Wayland demo client (`tests/linux/wl_demo.c`), a HOST build (`--program-elf`): it is not in the docker image. Empty DSO closure (static, no `PT_INTERP`); in the firmware so a plain page load opens a window with **no `?wlDemo=`** |
| 8 | `program` | `/usr/bin/wl-input-demo` | 9,198,069 | the interactive Wayland client (`tests/linux/wl_input_demo.c`), same host-build route, empty DSO closure. Binds `wl_seat`, repaints at every `wl_pointer.motion`, exits 0 after three motions + a `wl_display.sync`; runs with **no `?wlInputDemo=`** |
| 9 | `program` | `/usr/bin/git` | 115,207,267 | git 2.49.1 built FROM SOURCE (`build-git.sh`: `NO_CURL/NO_OPENSSL/NO_EXPAT/NO_GETTEXT/NO_TCLTK/NO_PERL/NO_PYTHON/NO_REGEX`, then `strip --strip-all` -> 4,097,368 B ELF — the lifter refuses an unsized `_start`, the opposite of the wl-demo rule) and lifted with its musl + libz closure folded in, `argv: ["git"]`. Ships so a guest shell can run `git` with nothing downloaded; the plumbing arrives as `/usr/libexec/git-core` symlinks and the templates as `/usr/share/git-core` files |

Row 0 is the image's own `/bin/busybox` with `libc.musl-x86_64.so.1` linked into
the *same* wasm module (lifted by `tools/x64-docker-guest.mjs`, direct backend,
`--soft-mmu --lift-all`), and it is reused **byte-identically** from
`image/image.c6img.gz` — the two containers therefore cannot disagree about
`busybox --list`.  Rows 1-8 are `kind:"program"` rows: they are not the guest,
they are what the shell's `execve()` resolves to.

**The file row of every module path carries no bytes at all.**
`build-uya-image.mjs` zeroes the blob window of each module path after
`packRootfs()`: `path`, `mode` and `mtimeMs` stay, `size` becomes 0.
`execve()` resolves a path to its module row without ever reading the file
(`_installedProgramFor()`; `/proc/self/exe` is mapped back to `execPath`),
so the rootfs copy was 14,797,608 B of dead weight (the ten ELFs summed:
808,712 + 8,207,592 + 18,480 + 14,152 + 22,344 + 67,504 + 69,648 + 745,704
+ 746,104 + 4,097,368).
`ls -l` therefore shows `0` for `/bin/busybox` and the nine programs — by
design, and pinned by §2b of `check-single-file-boot-node.mjs`.

Programs the lifter cannot take yet keep their bytes: only
`/usr/bin/ssl_client` remains on this image (it links `libcrypto.so.3`,
whose AVX-512 encodings the lifter does not decode alone).  `/sbin/apk`
used to sit in that list; the lifter's EVEX/VEX fixed-length decode
plus its direct-backend constructor pass (DT_INIT/DT_INIT_ARRAY run
before the entry, as the loader does) promoted it to row 6, and
`apk --version` / `apk list --installed` now answer docker-identically.

Recorded facts, pinned by `web/x64-alpine/tests/check-default-image-node.mjs`,
`check-single-file-boot-node.mjs` and the deploy gate:

<!-- 行宽豁免：GFM 表格行不可断行，列宽由内容决定。 -->

| fact | value |
| --- | --- |
| container format | `c6os-x64-alpine-image/2` |
| `manifest.source` | `alpine:3.22-uya (COPY-only: alpine:3.22 + the prebuilt static uya-agent)` |
| `manifest.sourceSha256` | the docker image id, `617b834ae828…` |
| `manifest.generatedAt` | `2026-12-08T04:06:58.329Z` (the image's `Created`, UTC, ms) |
| rootfs | 736 entries (107 dirs, 155 files, 474 symlinks), 7,435,424 B blob |
| row 0 | `/bin/busybox`, `kind: image`, `needed: ["libc.musl-x86_64.so.1"]`, wasm sha256 `1927207c…`, lifted from `6dcd5f01…` |
| row 1 | `/usr/local/bin/uya-agent`, `kind: program`, wasm sha256 `67d1e9b5…`, lifted from `bbff24cf…`, `argv: ["uya-agent","--version"]` |
| rows 2-6 | `getent` `b5da84d1…`, `iconv` `dafc4f9e…`, `getconf` `6ed2d7ea…`, `scanelf` `c2570176…`, `apk` `9b10aa34…` (`kind: program`, `argv: [basename]`; apk ELF `ada6a5f4…`) |
| row 7 | `/usr/bin/wl-demo`, `kind: program`, 9,189,719 B, wasm sha256 `d748398b…`, lifted from the static ELF `bf80bce0…` (745,704 B), `argv: ["wl-demo"]`, and an **empty** DSO closure — a static binary has no `PT_INTERP` and no `DT_NEEDED`. It is not in `alpine:3.22-uya`, so `--program-elf` installs it (step 3b); this is what lets the page open a Wayland window with **no `?wlDemo=` parameter** |
| row 8 | `/usr/bin/wl-input-demo`, `kind: program`, 9,198,069 B, wasm sha256 `786fffaf…`, lifted from the static ELF `4a9e2bcb…` (746,104 B, no `PT_INTERP`, no `.dynamic`), `argv: ["wl-input-demo"]`, **empty** DSO closure. Same route (row 7): `--program-elf` installs `tests/linux/wl_input_demo.c`'s build, so `wl-input-demo --socket=/run/user/0/wayland-0 --width=160 --height=160` runs with **no `?wlInputDemo=` parameter** |
| modules blob | 409,515,743 B (all ten rows, the container's bulk) |
| container | 417,035,917 B uncompressed (sha256 head `8fcc6e65…` / tail `300ecab0…`), 34,052,653 B gzip (sha256 `393771cd…`) |
| version manifest | `rootfs-version.json`, 684 B, one slot, version `alpine3.22-uya-20261213-393771cd3c40b` |

The container digest is carried as **two 32-hex keys**,
`containerSha256Head` + `containerSha256Tail`: one 64-hex `containerSha256`
key made an 89-codepoint line in the manifest, over the 80-codepoint ceiling,
and JSON has no comment syntax for a width exemption.  `web/rootfs-cache.mjs`
joins the halves before its second integrity gate and refuses a manifest that
carries the old single key or only one half;
`tools/ci/check-rootfs-manifest.mjs` refuses the same two shapes at deploy
time, and `tools/x64-rootfs-publish.mjs` writes the halves.

### Building it

The producer is committed: `web/x64-alpine/image/build-uya-image.mjs`.  It needs
docker (the `alpine:3.22-uya` image = `alpine:3.22` plus one `COPY` of the
host-local static `uya-agent`) and the x64lang lifter:

```sh
# 0. the image: alpine:3.22 + the host's uya-agent at /usr/local/bin/uya-agent
#    docker build --platform linux/amd64 -t alpine:3.22-uya <context>

# 1. the Wayland demo client the firmware ships: a static, UNSTRIPPED ELF
#    (no -s!) lifted by the producer that documents why `-s` is a hard refusal
X64LANG_BIN=/tmp/v6k/build/x64lang node web/x64-alpine/image/build-wl-demo.mjs \
    --socket /run/user/0/wayland-0 --width 320 --height 200 \
    --out /tmp/c6os-fw/wl-demo.wasm          # 9,189,719 B, gzip -6 893,204 B
#    and the interactive client (tests/linux/wl_input_demo.c), same recipe
X64LANG_BIN=/tmp/v6k/build/x64lang make wl-input-demo
#    build/wl-input-demo.elf 746,104 B -> build/wl-input-demo.wasm 9,198,069 B

# 1b. the tenth row, /usr/bin/git.  NOT our C: an upstream source build, so the
#     recipe needs docker + network and lives in a script instead of a make rule
#     (NO_CURL/NO_OPENSSL = no HTTPS; `strip --strip-all` is REQUIRED here and
#     forbidden for wl-demo — the unstripped `_start` is NOTYPE/size 0 and the
#     direct backend refuses it).
web/x64-alpine/image/git/build.sh build/git.elf    # -> 4,097,368 B ELF
X64LANG_BIN=/tmp/v6k/build/x64lang make git
#    lifts it TWICE with --argv git plus the musl + libz closure, requires the
#    two modules to agree, and asserts the container's row: 115,207,267 B,
#    sha256 32b3dacb…. Without build/git.elf the same target extracts the row
#    out of the committed container and asserts the same pin, so `make git`
#    needs no network in CI and still cannot drift.

# 2. the container: docker export -> pack -> lift PROGRAMS -> zero their bytes
#    -> gzip level 6.  /usr/bin/wl-demo and /usr/bin/wl-input-demo are the two
#    PROGRAMS entries the image does not ship, so --program-elf installs them
#    into the tree first (step 3b); --program-wasm then reuses the modules
#    lifted above instead of re-lifting.  /usr/bin/git is the tenth PROGRAMS
#    entry (build-uya-image.mjs), and it behaves the same way: the ELF is
#    dropped into the tree, its lift is passed back as a program-wasm.
node web/x64-alpine/image/build-uya-image.mjs \
    --agent ~/.local/bin/uya-agent \
    --x64lang /tmp/v6k/build/x64lang \
    --program-elf /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.elf \
    --program-elf /usr/bin/wl-input-demo=build/wl-input-demo.elf \
    --program-elf /usr/bin/git=build/git.elf \
    --program-wasm /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.wasm \
    --program-wasm /usr/bin/wl-input-demo=build/wl-input-demo.wasm \
    --program-wasm /usr/bin/git=build/git.wasm

# 2. the version manifest, then the gate that re-checks both
node tools/x64-rootfs-publish.mjs \
    --file web/x64-alpine/image/image-uya.c6img.gz --slot default \
    --version alpine3.22-uya-20261213-393771cd3c40b \
    --source alpine:3.22-uya --url ./image/image-uya.c6img.gz
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist

# 3. the suites (no docker, no browser)
node web/x64-alpine/tests/check-single-file-boot-node.mjs
node web/x64-alpine/tests/check-default-image-node.mjs
node web/x64-alpine/tests/check-rootfs-cache-node.mjs
```

The one lift the build runs, verbatim — `--argv` is part of the artifact:

    x64lang <rootfs>/usr/local/bin/uya-agent --backend=direct --soft-mmu \
            --lift-all --argv uya-agent,--version -o agent.wasm --stats

The same ELF lifted with a different argv is a different module, so the flag is
not a cosmetic default: the shipped `--argv uya-agent,--version` module is
100,203,406 B, and the other two argv spellings land a few bytes either side of
it (each is its own module with its own sha256).  That is why the
producer keeps `--agent-argv` (default `uya-agent,--version`) and why the row
records the argv it was lifted with.

Reproducible by construction: `manifest.generatedAt` comes from
`docker image inspect --format '{{.Created}}' alpine:3.22-uya` (never the wall
clock) and every other input is the image or the base container, so a rebuild
from the same inputs reproduces the committed bytes.  Both halves can be
checked without rebuilding the image:

```sh
# repack from an already-exported rootfs + the already-lifted modules: every
# PROGRAMS entry is reused through --program-wasm (no lifter at all), and the
# two host builds are installed into the tree first with --program-elf (step
# 3b).  --agent '' skips the host-binary cross-check (the row must describe the
# TREE's /usr/local/bin/uya-agent, which is what ships).
node web/x64-alpine/image/build-uya-image.mjs \
    --rootfs /tmp/rootfs --agent '' --agent-wasm /tmp/uya-agent.wasm \
    --generated-at 2026-12-08T12:06:58.329666033+08:00 \
    --source-sha256 617b834ae828d6c5225817b48411e32987a78531ef8a5a8e17aa08559b993938 \
    --program-elf /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.elf \
    --program-elf /usr/bin/wl-input-demo=/tmp/c6os-fw/wl-input-demo.elf \
    --program-wasm /usr/bin/wl-demo=/tmp/c6os-fw/wl-demo.wasm \
    --program-wasm /usr/bin/wl-input-demo=/tmp/c6os-fw/wl-input-demo.wasm \
    --program-wasm /usr/bin/getent=/tmp/c6os-fw/getent.wasm \
    --program-wasm /usr/bin/iconv=/tmp/c6os-fw/iconv.wasm \
    --program-wasm /usr/bin/getconf=/tmp/c6os-fw/getconf.wasm \
    --program-wasm /usr/bin/scanelf=/tmp/c6os-fw/scanelf.wasm \
    --program-wasm /sbin/apk=/tmp/c6os-fw/apk.wasm \
    --out /tmp/check/image-uya.c6img.gz --verify
# verify  byte-identical to web/x64-alpine/image/image-uya.c6img.gz: 34052653 B
#         sha 393771cd3c40bb81d0a258c93a70be3402e1ad4ab6c78cc04200d07804096720
```

(`--generated-at` is normalised through `new Date(...).toISOString()`, so the
docker string above becomes the manifest's `2026-12-08T04:06:58.329Z` — the same
instant, and the only form that repacks to the committed bytes.)

A regenerated container has to be re-baselined deliberately: `GZIP_ASSETS` in
`tools/wasm-browser/build-x64-alpine.mjs` pins its gz size + sha256 ∧ its
expanded size + sha256, `rootfs-version.json` pins the published bytes, and the
suites pin the rows.  Nothing rebuilds it in CI (docker and x64lang are not
available there).

### What a default boot transfers

<!-- 行宽豁免：GFM 表格行不可断行，列宽由内容决定。 -->

| transfer | before (`/1` pair + guest wasm + opt-in agent container) | after (one file) |
| --- | ---: | ---: |
| `rootfs-version.json` | 824 B | 684 B |
| `c6os/build/wasm-load/c6os.wasm` | 556,732 B every boot | 557,467 B once, then **0 B** (OPFS, conditional 304) |
| `image/image-uya.c6img.gz` | — | 34,052,653 B once, then 0 B (OPFS) |
| `image/image.c6img.gz` (the old default) | 6,456,775 B | 0 B (no longer booted) |
| `build/busybox-sh-uya.wasm` | 11,346,777 B | 0 B (the `kind:"image"` row is the guest) |
| `build/uya-agent-tui.wasm.gz` | 15,769,072 B | 0 B on the shell path (`uya-agent` is now the container's own row) |
| **image + guest + agent** | **33.6 MB, plus a 14.9 MB opt-in** | **24.1 MB gz (287.7 MB raw), one container** |

A cold boot pays exactly **25,790,839 B once** (manifest 684 B +
kernel 557,467 B + container 34,052,653 B: 684 + 557,467 + 34,052,653).
Approx. 24.6 MB; the exact sum above is the figure to quote.  Every later
boot pays the **684 B** manifest alone: the kernel comes out of OPFS after one
conditional request that answers `304` (zero body bytes), the container comes
out of OPFS after the version compare, and the guest is a row *inside* those
bytes, so nothing else is fetched at all.  The shell path no longer fetches the
172.9 MB `uya-agent` TUI module either: `uya-agent` at the prompt execve()s the
container's 100.2 MB program row, which the container already carried.

### The busybox four do not regress

`check-single-file-boot-node.mjs` boots the committed bytes through the page's
own `createRuntime()` and compares the answer with the docker image's own
`/bin/busybox`:

| command | guest | `alpine:3.22-uya` |
| --- | --- | --- |
| `busybox echo hello` | `hello\n`, exit 0 | identical |
| `busybox --list` | 2,031 B, sha256 `7a85e4b7…` | identical |
| `busybox sh -c 'echo hi'` | `hi\n`, exit 0 | identical |
| `busybox df -h` | the 67 B header, no data row | the same header (the guest's /proc has no mount table — see "`df -h` before / after") |

and `uya-agent --version` typed at the prompt prints `uya-agent 1.1.0` and exits
0.  The counter-check lives in the same suite: with the adapter's default
`PATH=/bin:/sbin:/usr/bin:/usr/sbin` the bare name is **not** found, which is
why `worker.js` hands the guest
`PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin`.
## The container and its manifest ship together (same origin)

Nothing about the firmware comes from GitHub storage any more.  The Pages
artifact carries the container itself, and `rootfs-version.json` (684 B)
names it with a **same-origin relative path**:

    ./image/image-uya.c6img.gz

so there is no CORS negotiation and no third-party address to trust: the browser
fetches the bytes next to the page.  Measured on the deployed site, same-origin
responses carry `access-control-allow-origin: *` and
`cache-control: max-age=600` — which is why the Worker asks for the manifest
with `cache: 'no-store'` **and** a per-boot `?boot=` parameter
(`rootfsManifestUrl()` in `web/worker.js`).  `no-store` covers the browser's own
cache; the parameter covers a shared copy that still honours max-age, because a
ten-minute-old manifest keeps an old `version` string and that string is exactly
what decides which container boots.

### How a boot resolves the image

1. `GET rootfs-version.json` (absolute, cache-busted — one request);
2. compare its `version` string with the OPFS row for this slot.  That
   comparison is the whole policy, and it is pure: `decideRootfs()`;
3. version equal → read `rootfs-<sha256>.c6img.gz` from disk, inflate, parse.
   **Zero container requests.**  The loader row says `来自 OPFS 缓存 · 无需下载`,
   and the Node suite counts the requests ("SECOND boot: the version string
   matches, so ZERO asset requests");
4. version moved, or nothing cached → fetch the manifest's `./` URL, resolved
   against the **manifest URL** and never the page origin (`downloadAsset()` in
   `web/rootfs-cache.mjs`), verify length + sha256, inflate + parse **before**
   caching, publish atomically, boot.

### The kernel is cached too

`c6os.wasm` used to be the one boot asset with no OPFS copy, so every warm boot
streamed all 557,467 B again.  `createKernelCache()` (same module, same atomic
publish: write the bytes, verify them on disk, write `index.json` last) keeps
`c6os-kernel/kernel-<sha256(url)>.wasm` plus a row carrying the response's
`etag`/`last-modified`; `loadKernelBytes()` is the whole policy:

- row with a validator → **one conditional request** (`If-None-Match` /
  `If-Modified-Since`): `304` is a hit with zero body bytes, a `200` is a new
  kernel and is re-stored;
- row without a validator → the sha256 of the stored bytes is the validation and
  **no request is sent**;
- the probe itself fails (offline) → boot the digest-verified copy with a
  notice.

A warm boot therefore transfers the 684 B manifest and nothing else: the kernel
row reports `cached: true, measured: false, transferBytes: 0` and the HUD says
`内核 (c6os.wasm, OPFS 缓存)` with the restore time.  `LOAD_ASSETS` in
`web/load-progress.mjs` lists only the four assets this page really requests
(kernel, guest, firmware, rootfs), so no plan row can sit on `等待` forever.

### Publishing a new container

```sh
node tools/x64-rootfs-publish.mjs \
    --file web/x64-alpine/image/image-uya.c6img.gz --slot default \
    --version alpine3.22-uya-20261213-393771cd3c40b --source alpine:3.22-uya \
    --url ./image/image-uya.c6img.gz
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist   # re-checks it
node tools/ci/check-rootfs-manifest.mjs --dist web/dist        # the deploy gate
```

`urls[0]` must be a `./` path that stays inside the deployed tree (`..`, a query
and a fragment are refused) and it must name a staged file whose length + sha256
match the manifest exactly; `build-x64-alpine.mjs` and
`tools/ci/check-rootfs-manifest.mjs` both enforce that, and `pages.yml` runs the
latter in both of its gates.  `https` mirrors are still accepted after it (a
CORS-readable host only), so a self-hosted tree can list more than one address —
but the same-origin path is the default and the only one that needs no CORS at
all.

**The CORS fact behind the refusal.**  A GitHub Release *download* URL answers
302 → `release-assets.githubusercontent.com`, and that final response carries no
`Access-Control-Allow-Origin`, so a `fetch()` from `https://<user>.github.io/…`
fails for every visitor.  Measured 2026-12-08 with `curl -L -w
'%{http_code} %{header_json}'` (`Origin: https://c6lang.github.io`), headers of
the **final** hop:

<!-- 行宽豁免：GFM 表格行不可断行，列宽由内容决定。 -->

| URL form | ACAO on the final hop | usable from the page |
| --- | --- | --- |
| `github.com/<o>/<r>/releases/download/<tag>/<f>` | none | no (curl/CI only) — refused by the tool |
| `api.github.com/repos/<o>/<r>/releases/assets/<id>` | 302 yes, final none | no — refused by the tool |
| `raw.githubusercontent.com/<o>/<r>/<ref>/<path>` | `*` | yes (mirror only; unreachable from this host on 2026-12-08) |
| `media.githubusercontent.com/<o>/<r>/<ref>/<path>` (LFS) | `*` | yes |
| `cdn.jsdelivr.net/gh/<o>/<r>@<ref>/<path>` | `*` | yes |
| `<user>.github.io/…` (same origin) | `*` | yes — and no CORS check happens at all |

`x64-rootfs-publish.mjs` refuses a Release-download / assets-API URL outright,
and `build-x64-alpine.mjs` refuses any slot with no same-origin or CORS-readable
URL, because such a manifest would describe bytes nobody can fetch.

`urls` entries must be `./` paths or anonymous `https:` (no credentials, no
query).  The one exception is a **loopback** `http:` URL — `127.x.x.x`,
`localhost`, `[::1]` — accepted so a locally generated manifest can point at
`python3 -m http.server`: plain http on a routable host is still refused with
`EMANIFESTURL`, because a mixed-content download from a `https://*.github.io`
page would fail anyway and the loader must not pretend otherwise.
### Failure semantics

<!-- 行宽豁免：GFM 表格行不可断行，列宽由内容决定。 -->

| situation | what happens |
| --- | --- |
| version unchanged | boot from OPFS; 0 rootfs asset requests |
| version moved, download ok | download once, verify, publish, boot |
| manifest unreachable, cache present | boot the CACHED version, with a notice naming the version and saying it is unconfirmed |
| manifest unreachable, nothing cached, dev origin | boot the in-tree `image/image-uya.c6img.gz` and say so (`[rootfs] … dev origin: booting …`) |
| manifest unreachable, nothing cached, deployed | loader row + 重试; `ENOROOTFS` if it stays unreachable |
| download fails, cache present | boot the cached version with a `download failed` notice |
| download fails, nothing cached | typed error; **no** silent fallback to any in-tree artifact |
| sha256/length mismatch | `EHASH`/`ESIZE`; nothing is committed, the next boot retries |
| OPFS missing or full | boot still works (it downloads every time) and warns why |

Nothing half-cached is possible: the bytes are written to `staging-<nonce>.part`
first, verified **on disk** (length + sha256 of what a later boot will read, not
of what is in memory), then written again under their content-addressed name and
*that* file is re-read and re-checked (length + sha256) before `index.json` is
written — that last write is the commit point, so an interrupted publish leaves
an unreferenced file (swept on the next write) and a host that mangles the second
write fails with `EPUBLISH` instead of poisoning the cache.  OPFS has no rename
primitive in the shipped File System Access API (`FileSystemFileHandle.move()` is
not cross-browser), so the commit is this two-step copy.  The copy deliberately
writes the bytes it already holds rather than handing the staging handle to
`write({data: fileHandle})`: headless Chromium **accepts** that call without
throwing and stores a ~29-byte structured-clone stub instead of the
34,052,653-byte file, which would publish garbage on every browser.  The Node
fake OPFS models that behaviour, so a regression fails in the suite and not
only in a browser.

Delivered (gzip) bytes are cached rather than the 178.3 MB container on purpose:
the manifest's sha256 then describes exactly the bytes on disk, the OPFS
footprint stays the size of the asset, and a warm reload pays one inflate
instead of a download.

**Rollback** is a manifest edit (point `version`/`urls` back at the previous
release).  Rows are keyed per slot *and* version, the cap keeps two, and files
are content-addressed — so if the browser still holds those bytes the switch is
local: the test "a rollback to a still-cached version costs zero bytes" counts
exactly one request, the manifest.


### Which image a boot uses (priority)

1. `?firmware=<url>` — fetched/inflated/validated by the page, then handed to
   the Worker as `imageFirmwareBytes` (a rejected URL falls through, it never
   stops the page).  This path is unchanged and deliberately bypasses the rootfs
   version cache: a URL parameter is not a durable choice;
2. a firmware picked in this tab (`upload image`) or restored from the OPFS
   image cache;
3. the published firmware, resolved by the **Worker** through
   `rootfs-version.json` + OPFS (`startMessage.rootfsVersionUrl`, see above), so
   the loading overlay's byte counter, its 重试 button and
   `?fail=firmware`/`?fail=rootfs` all cover it.  On a dev origin only, a page
   with no readable manifest and nothing cached falls back to
   `startMessage.firmwareUrl` = the in-tree `image/image-uya.c6img.gz`.

The guest follows the same table: `?guest=` / a picked guest wasm wins, else the
container's own `/bin/busybox` module boots (no separate download).  A `/1`
container has no module table, so such a boot still fetches
`build/busybox-sh-uya.wasm` as before.

The superseded `image/image-agent.c6img.gz` (alpine:3.22 + nodejs) is still in
the tree as a build fixture and can be booted from a self-hosted copy with
`?firmware=./image/image-agent.c6img.gz`, but nothing stages it any more: its
agent now ships inside the default container as the `kind:"program"` row.
## The superseded opt-in agent container (kept as a build fixture)

`image/image-agent.c6img.gz` was the previous answer to "the agent in the
guest": a second `/2` container built from `image/Dockerfile.agent`
(`FROM alpine:3.22`, `apk add --no-cache nodejs`, the host's `uya-agent` at
`/usr/local/bin/uya-agent`), shipped but never named by the page, so a default
boot's download set was unchanged and only
`?firmware=./image/image-agent.c6img.gz` fetched it.

The single-file firmware above **replaces it**: the same two rows
(`/bin/busybox` as `kind:"image"`, `/usr/local/bin/uya-agent` as
`kind:"program"`, plus four more lifted programs) now live in the default
container, without `apk add nodejs`,
which is why a default boot has the agent and pays 23.4 MB (gz) instead of
6.4 MB + a 14.9 MB opt-in.  `image-agent.c6img.gz`, `Dockerfile.agent` and
`build-agent-image.mjs` stay in the tree as fixtures (their suite
`check-agent-image-node.mjs` still boots them and still passes), but nothing
stages either container into `web/dist` any more and `pages.yml` bans them.

The three findings below are the ones worth keeping: the runtime fix is still
load-bearing for the default container, and the node facts explain why the
single-file container carries no node row.
### Rebuilding it

The agent binary is **not** in this repository (8 MB, rebuilt per host), so the
builder takes its path — and the lifter's path — as arguments:

```
# 1. the agent ELF for this host (whatever your install produced)
ls -l ~/.local/bin/uya-agent

# 2. build the container: docker build/create/export of Dockerfile.agent, then
#    one x64lang direct lift of /usr/local/bin/uya-agent, then the /2 pack
node web/x64-alpine/image/build-agent-image.mjs \
  --agent ~/.local/bin/uya-agent \
  --x64lang /tmp/v6k/build/x64lang \
  --try-node                       # optional: attempt the node lift, record its refusal

# 3. prove it the page's way (no browser, no docker)
node web/x64-alpine/tests/check-agent-image-node.mjs
```

`--help` lists the rest (`--tag`, `--rootfs` to reuse an exported rootfs,
`--out`, `--busybox-from` the default container, `--agent-argv`, `--keep`,
`--json`).  The build is reproducible in the sense that matters: the entry row
is copied from `image/image.c6img.gz` (and the rootfs ELF is checked against
that row's `elfSha256`), and the script prints every size/sha256 it recorded in
the manifest.  The agent row itself is only byte-reproducible against the same
agent ELF and the same x64lang build.

### What the container says about itself

| field | value |
| --- | --- |
| format | `c6os-x64-alpine-image/2` |
| source image | `alpine:3.22` (`apk add --no-cache nodejs` → nodejs 22.23.5-r0) |
| rootfs | 534 entries (91 files, 336 symlinks), 16,323,130 B blob |
| row 0 | `kind:"image"` `/bin/busybox` 33,377,673 B, sha256 `1927207c…`, elf `6dcd5f01…` |
| row 1 | `kind:"program"` `/usr/local/bin/uya-agent` 100,203,406 B, sha256 `67d1e9b5…`, elf `bbff24cf…`, `argv:["uya-agent","--version"]` (same module as the single-file container's row 1) |
| gz file | 15,191,148 B (raw 150,184,667 B), sha256 `1d93c5cb…` |
| `notLifted` | node, with the lifter's own refusal line (below) |
| `withheld` | 141 file(s) + 251 symlink(s), 71,567,169 B — recorded in `manifest.withheld.paths` |

### What it changed for a boot (and the one runtime fix it needed)

`tests/check-agent-image-node.mjs` boots this container through the page's own
path (`ImageFs` + `createRuntime({modules})`), and asserts:

* the entry row is the default image's `/bin/busybox` — `busybox --list` is
  2,031 B with the same sha256 `7a85e4b7…`, so the shell is untouched;
* from that shell, `/usr/local/bin/uya-agent --version` **and** the bare
  `uya-agent --version` (through the `/usr/bin` symlink) both print exactly
  `uya-agent 1.1.0` and exit 0 — an installed program, not the built-in host
  agent;
* the adapter's log records `exec pid=2 -> installed image
  /usr/local/bin/uya-agent (100203406 B module, …)`, i.e. the exec really
  swapped in the row's module.

That last point needed a runtime fix: an exec'd program is a *different* wasm
module, so it has its own `__w_win_table` (soft-MMU window rows).  The adapter
used to keep the initial guest's table for every process, so the exec'd agent
was handed brk/mmap windows that did not exist in its own table and trapped
(`guest trap at 0x401270 reason 5 -> exit 132`) on its first allocation.  Each
process now reads its own instance's table at creation
(`_createGuestProcess` → `windows`, published by `_activateProcess`), and the
agent runs.

### Size: what it costs, honestly

| container | raw | gzip |
| --- | --- | --- |
| the then-default page image (`image.c6img.gz`, no longer fetched) | 41,730,525 B | **6,456,775 B** |
| agent image, WITH the agent row (shipped) | 146,349,702 B | **14,914,732 B** |
| the same rootfs WITHOUT the agent row | 49,777,557 B | 8,943,269 B |
| → the agent row alone | 96,572,145 B | 5,971,463 B |

So this container was **~14.9 MB over the wire and ~146 MB inflated** on top of
the then-default ~6.4 MB, which is why it was opt-in rather than the default.
The single-file firmware above replaces both: one 23.4 MB (gz) container
carrying the same agent row, so nothing here is fetched any more.  The inflation still matters
as much as the download: a `/2` module is one flat wasm, and exec is
synchronous, so the whole 100.2 MB agent module is fetched and compiled even if
the user never types `uya-agent`, and a cached second boot pays that inflate
again.  There is no per-module lazy fetch in the page today; the corpus now pays
it once, in the one container the page would have fetched anyway.  A smaller row
needs a smaller agent build (or the lifter emitting lazily-compilable
sections), not a page change.

### node is in the image, but cannot be a row yet

`Dockerfile.agent` really installs node (`/usr/bin/node`, 55,702,976 B, sha256
`ab1c95f4…`; nodejs 22.23.5-r0 — `node --version` works *inside the docker
image*).  Lifting it through `tools/x64-docker-guest.mjs` (which resolves the
DT_NEEDED closure and passes one `--lib` per DSO) gets as far as:

```
plan    modules: 20/64
plan    total: 71.4 MiB in 20 module(s)
x64lang: …/guest.fixed.elf: a function needs more bytes than MAX_INSNS at 0x000000000002216a
```

That is the direct backend's per-function instruction cap, not a missing file:
`libz.so.1` and the other 19 modules resolve, the plan fits the hard limits (64
modules × 256 MiB, 2048 MiB total), and one function still exceeds
`MAX_INSNS`.  So the shipped container has **no** node row; it records the
refusal in `manifest.notLifted[0]` (`refusal`, `plan`, `command`) and it
*withholds* the files `apk add nodejs` added — 141 files + 251 symlinks,
71,567,169 B, listed in `manifest.withheld.paths` — because shipping ~71 MB of
a dynamic tree that only node could use would inflate the opt-in asset for
nothing.  To ship the faithful image anyway (node present in the rootfs, still
no row), build with `--with-node-payload`:

```
/2 with agent row    217,961,148 B uncompressed, 41,293,096 B gzip
```

Do not make node a row until it lifts: a row that traps on exec is worse than
an honest `notLifted` record.

## Uploaded firmware cache (OPFS)

The HUD "upload image" box reads a local `.c6img.gz` in the page, inflates it
once with `DecompressionStream` and validates it (`web/image-firmware.mjs`),
then boots the Worker from the **decompressed** container.  The same container
is written to the Origin Private File System (`web/image-cache.mjs`, directory
`c6os-images/`), so:

- a guest restart (the HUD restart or the liveness recovery) sends the cached
  container and never inflates again;
- reloading the page restores the last uploaded image before the first boot,
  instead of re-fetching the default `image/image-uya.c6img.gz` container;
- the newest 3 uploads are kept (`img-<sha256>.c6img` plus `index.json`, which
  is written last), oldest first; the key is the SHA-256 of the picked file, so
  re-uploading the same file replaces its row;
- OPFS is origin-private: the image never leaves the browser and is not sent to
  a server.  "Clear site data" for the site removes it (the module also exposes
  `clear()` for tests);
- without OPFS, or when it is full, the cache is a no-op: the upload still
  boots, but a reload goes back to the default image — the previous in-memory
  behaviour.  The HUD appends `· cached in OPFS`, `· not cached` or
  `· restored from image cache` so the state is visible;
- every row records the firmware container format and a cache schema version,
  and restoring re-parses the bytes and checks both.  Bump the format in
  `image-firmware.mjs` and old cached images are dropped automatically; there
  is no in-place migration;
- the cache stores decompressed bytes, so it uses more disk than the uploaded
  `.c6img.gz`; that is the price of not inflating on every start.

Tests: `node --test web/x64-alpine/tests/image-cache.test.mjs` (in-memory fake
OPFS, no browser, no guest wasm).

## Boot your own guest wasm / firmware

The page boots one bundled artifact: the `/2` container
`image/image-uya.c6img.gz` (the rootfs + the image's own lifted `/bin/busybox`
as the guest row + the agent as its program row).  You can point it at artifacts
you supply instead — in particular at the **dynamic** guest of
`docs/x64lang-dynamic-linking.md` §9, which resolves `/lib/c6os/*.c6wasm`
modules out of the firmware image:

```sh
python3 -m http.server 8088 --directory web/x64-alpine
# then, in the address bar:
#   http://127.0.0.1:8088/?guest=...            (relative to the page, or an http(s) URL)
#   http://127.0.0.1:8088/?firmware=fw/busybox-dyn.c6img.gz
```

Or pick/drop the file in the page: the HUD has a `guest wasm` box next to
`upload image`, and dropping a `.wasm` / `.c6img(.gz)` anywhere on the page
does the same (the name routes it; when the name says nothing the first four
bytes do).

**Priority order** (one implementation: `chooseBootSource()` in
`web/load-progress.mjs`):

1. `?guest=` / `?firmware=`;
2. a file picked in the HUD or dropped on the page (or the OPFS-cached upload);
3. the bundled `/2` container (`PAGE.firmwareUrl`), whose own module is the
   guest unless step 1 or 2 chose one.

A URL parameter decides the *first* boot; picking or dropping a file in that
same tab supersedes it for the rest of the tab (page.js clears `?guest=` then),
and a reload goes back to the parameter / bundled default — a picked guest is
memory-only and a `?firmware=` override is deliberately **not** written to the
OPFS image cache.

### What is validated, and what a rejection does

Guest (`?guest=` and the `guest wasm` box; `validateGuestWasm()`):

- the value must be a relative path, a protocol-relative `//host/path`, or an
  `http(s)` URL.  An empty value, whitespace/control characters and any other
  scheme (`javascript:`, `data:`, `file:`, `blob:`) are refused
  (`EBADURL` / `EBADSCHEME`) before anything is fetched;
- the bytes must carry the wasm magic `\0asm` and version 1
  (`ETOOSHORT` / `EBADMAGIC` / `EBADVERSION` / `EEMPTY`) **and** pass
  `WebAssembly.validate()` (`EINVALID`) — the same gate
  `WebAssembly.compile()` would apply, run before the running guest is
  touched, so a rejected file cannot kill the shell;
- a file whose name is not `*.wasm` still boots if the bytes are a module, with
  one advisory line (`guestWasmNameWarning`).

Firmware (`?firmware=` and `upload image`): the gzip/raw container is inflated
and parsed by `web/image-firmware.mjs` (the existing upload path, unchanged).
Its `FirmwareError` codes (`EBADMAGIC`, `ETRUNCATED`, `EBADBLOBLEN`, …) reject
the file while the current guest keeps running; a name that is not
`.c6img`/`.c6img.gz` only warns (`firmwareNameWarning`).

A rejection never stops the page: the active source stays what it was (the
bundled container and its guest), and the reason is shown in the HUD next to
the build id
(`guest: bundled … · rejected my.wasm: EBADMAGIC …`) and returned as data by
`window.__C6OS.bootSource()` / `status().guestSource`.

### Handoff to the Worker (no second loader)

- **guest**: the page fetches (or reads) and validates the bytes, then passes a
  `blob:` URL as `startMessage.guestUrl`.  worker.js keeps its single
  `fetchAsset('guest') -> WebAssembly.compile -> createRuntime({ guestWasm })`
  path, and an 11 MB override crosses the network once, not twice;
- **firmware**: the decompressed container goes in
  `startMessage.imageFirmwareBytes`, exactly like a HUD upload.  worker.js
  re-parses it (`loadUploadedFirmware`), so a `/2` container's `modules` table
  becomes `createRuntime({ modules })` -> `createModuleStore` ->
  `__x64_host_load_module` — the *existing* installed-module store.  A guest
  that needs `/lib/c6os/*.c6wasm` finds them there, and a missing one stays a
  typed `ModuleStoreError` rather than a silent ENOENT;
- **the default container**: `startMessage.firmwareUrl` (plus `firmwareName` /
  `imageSource`) and no bytes.  The Worker downloads it with
  `fetchAsset('firmware')`, parses it through the same
  `parseFirmwareStart()`/`parseFirmwareContainerAny()` path, and — because
  `startMessage.guestFromFirmware` is true — uses the container's own module
  row as `guestWasm` and its `modules` map as the store.  There is still one
  loader and one parser; the container is just a URL like the kernel.

### What the HUD says

`#guest-source` sits next to the build id (the boot overlay repeats it):
`guest: image /bin/busybox (.c6wasm, the container's own module) · 33377673 B
· sha256 1927207c…` by default, `guest: ?guest=/tmp/busybox-dyn.wasm ·
11346841 B · sha256 a1b2c3d4…` or `guest: uploaded my-guest.wasm …`, in the
warning colour while the last override was rejected.  The full text (including
the Worker's `guestUrl`) is in the element's tooltip, and
`window.__C6OS.bootSource()` returns the same facts as data — `guest.sha256` is
the digest of exactly the bytes that were booted, which is how a reader proves
an override really replaced the bundled guest.

## uya-agent asset cache (OPFS)

`build/uya-agent-tui.wasm.gz` is 15.7 MB on the wire and 172.9 MB inflated, and
the bytes are deterministic for a given asset — so inflating them again on
every page refresh was pure waste (the loader showed `解压 uya-agent (inflate)
164.9 MB · 430 MB/s` on a reload).  `web/agent-cache.mjs` keeps the
**inflated** module in OPFS (directory `c6os-agents/`, `agent-<key>.wasm` plus
an `index.json` written last), and `adapter.mjs` (`lookupCachedGzip` /
`storeCachedGzip`, used by both `loadWasmAsset` and `worker.js`) makes the
delivery cache-first:

- the cache is consulted **before** the network: the index is read first, and
  only if a row exists is the asset HEADed once (a few hundred bytes) and the
  stored `etag` / `last-modified` / gzip length compared with the live ones.
  A match means **no 15.7 MB body fetch and no inflate** — the module is read
  back from disk.  A cold cache sends no HEAD at all;
- the delivery URL is not content-addressed (`./build/uya-agent-tui.wasm.gz`),
  so a changed asset — a deploy — is a **miss**: the row records the gzip
  bytes' SHA-256 and length plus the HTTP validators, and a mismatch can never
  serve a stale agent.  The gzip body keeps `cache: 'no-store'` for the same
  reason; the HEAD uses `cache: 'no-cache'` so it revalidates;
- the first load of a deploy is fetched + inflated exactly once and stored
  best-effort; with OPFS unavailable or full the module is never written and
  every load behaves exactly as before (the page must still boot).  The write
  is deliberately not awaited (the boot must not wait on ~173 MB of disk), so
  a reload within ~1 s of a cold visit can still miss; later reloads hit;
- the newest row only (`maxEntries = 1`: one 172.9 MB module is the whole
  point), and an `AGENT_CACHE_VERSION` bump evicts old rows instead of loading
  them.

`wasmAssetLoad` reports the accounting: `gzipCacheHits`, `gzipFetchSkipped`,
`gzipCacheBytes`, `gzipInflateSavedMs` (what a refresh saved) against
`gzipInflates`, `gzipInflateMs`, `gzipBytes` (what it really cost);
`gzipCacheMisses` / `gzipCacheErrors` explain a cache that never hits.

Tests: `node web/x64-alpine/tests/check-agent-cache-node.mjs` (fake OPFS +
fake `fetch` with per-method counts, no browser, no guest wasm).

## Software MMU

Both shipped guests are x64lang **software-MMU** builds: the lift uses
`--soft-mmu` and the wasm link adds `-DX64_SOFT_MMU=1` plus
`wasm/x64_mmu.c`.  Guest loads/stores resolve through real 4 KiB page tables
with an inline L1 TLB, a 2 MiB block TLB and a C 4-way TLB; `mprotect` is
enforced, `PROT_NONE`/read-only accesses fault, and the runtime implements
refcounted copy-on-write frames.  The BusyBox guest also keeps the X4d
fork/execve/wait4 process model.

The page adapter still runs one `WebAssembly.Instance` per process and
snapshots the parent's linear memory on fork.  Each instance therefore gets its
own copy of the page tables and frames: protection/fault/COW semantics are
real inside a process, but frames are **not** shared across processes, so the
page does not claim cross-process COW or a memory saving on fork.  A real
hardware MMU is still out of scope.

### Frames are the memory numbers

`/proc/meminfo`, `/proc/<pid>/status` and `top` bill these frames, not the
linear-memory reservation: `MemTotal` is the frame pool the live processes
hold, `VmRSS` / `top`'s RSS column / stat field 24 is the frames a process
actually has, and `VmSize` / stat field 23 stays the address space.  A reaped
or zombie child bills nothing.  The definitions, the non-MMU fallback and the
before/after measurements are in `docs/x64-proc-memory-accounting.md`.

### Capability, not proof

The guest wasm is loaded by the page adapter as an opaque module, so c6os can
only inspect its exports.  A soft-MMU build exports the opt-in API
(`x64_mmu_bootstrap`, `x64_mmu_init`, `x64_mmu_map`, `x64_mmu_protect`,
`x64_mmu_translate`, `x64_mmu_stat`, `x64_mmu_fork`, …); a plain build exports
none of them.  `detectSoftMmu()` (in `web/adapter.mjs`) reports
`{ present, api, stats }`, the runtime stores it as `rt.mmu`, and `rt.stats()`
adds `mmu: 'soft' | 'none'`, `mmuApi` and `mmuStats`.  The Worker forwards the
same capability in its `booted` message; `window.__C6OS.status().mmu` and the
HUD (`crossOriginIsolated · MMU soft|none`) show it, and it is carried in the
exit stats.

**What c6os cannot know:** exporting the names is a capability claim, not proof
that every guest load/store goes through the page table.  A modified module
could export stubs, and the adapter would still report `'soft'`.  Nothing in
the host can validate the lifted instruction stream, so the UI and this README
call it a capability rather than a guarantee.  A non-MMU guest reports `'none'`
honestly, but the host cannot turn a lying module into a real MMU.

**What changes for a non-MMU guest:** guest pointers are only range-checked
against the linear memory window; `mprotect` is not enforced,
`PROT_NONE`/read-only accesses do not fault, there is no COW page sharing, and
fork is a full linear-memory snapshot (which it already is per process).  The
wasm-instance/host-adapter boundary is unchanged: the same `linux.syscall`
import, the same per-process `WebAssembly.Instance` table, the same VFS and the
same SAB TTY.  A non-MMU guest is still a real x86_64 guest; it just has a
weaker memory-isolation story inside the process.

Enforcement is opt-in through the page config `requireSoftMmu` (default
`false`).  When it is `true` and the guest exports no MMU API, the Worker's
`createRuntime()` fails with a `requireSoftMmu:` error, which reaches the
page's existing `fail()` path instead of booting a guest that would silently
run with window range checks only.  It is not enabled by default because the
alternate `/full/` wasm32 route is a different guest and does not use x64lang's
MMU.

The shipped artifacts are build products of a pinned x64lang snapshot, not of
the current x64lang tree: the snapshot's `wasm/x64_runtime.c` and
`wasm/x64_mmu.c`, the patch series that applies on top and the exact build
command are recorded in `docs/PROVENANCE.md`, together with the input hashes
(IR, runtime, patches).  The current upstream x64lang tree has no
`wasm/x64_mmu.c` and zero `X64_SOFT_MMU` references, so it cannot rebuild this
guest.  The guest carries the signal engine, the X4d process model, the
sendmsg/recvmsg DNS path and the PANDN / unknown-ioctl / stack-pad fixes; the
agent is loaded only when the shell's `uya-agent` builtin runs.

## Host debug logging

Page and Worker host logging is OFF by default: no `[c6os]` boot lines are
written into xterm and no `[c6os-page]` / `[worker]` / adapter lines reach the
host console.  Guest output and the `window.__C6OS` acceptance surface are
unchanged either way; fatal errors always appear in the `#err` box and via
`console.error`.  To opt in, load the page with `?debug=1` (also `?debug` or
`?debug=true`) or set `debug: true` in `window.__C6OS_PAGE` in `index.html`.

## Browser network bridge

The x64 page starts a browser net bridge when `window.__C6OS_PAGE.relayUrl`
is configured (the committed page uses the public
`wss://relay.ersunfu.cn/public`).  `web/worker.js` creates the nested
`web/net-worker.bundle.js` through `web/net-bridge.mjs`, and `web/adapter.mjs`
routes guest socket imports through `web/net-host.mjs` into that bridge.  With
no relay configured, or where no Worker is available (the Node smoke), the
bridge is absent and every socket entry point remains a clean `-ENOSYS`
failure: the page never fabricates a successful connection.

`ping` uses `AF_INET/SOCK_RAW/IPPROTO_ICMP`: `web/net-host.mjs` accepts that
one raw combination only when the bridge can really ask the relay
(`net.icmpEcho`), otherwise `socket()` fails with `-EOPNOTSUPP`; the nested
worker turns `SENDTO` into one `/icmp` probe and queues the reply packet for
`RECV`/`RECVFROM`.  The relay measures the round trip with its own `ping`; the
echo-reply packet the guest reads is synthetic, and `rttMs`/`ttl`/`src` are the
only measured values.  `ping -c 1` therefore prints a real RTT; probes 2..N of
`ping -c N` need `setitimer`/SIGALRM in the guest runtime, which is still
missing (see `docs/c6os-wasm-ping-raw-socket.md`).

## writev(2): the syscall musl stdio writes through

### What was missing

`writev(2)` is x86-64 syscall 20, and until this fix **nobody implemented it**:
the c6os wasm ABI's `wasm_syscall_impl` has no row for 20 (it ends in
`-ENOSYS`), and `web/adapter.mjs` only carried the *name* — `20: 'writev'` in
the name map, plus an `nrBig === 20n` clause in `kernelCall()`'s console-split
tagging that could never fire — with no `case 20:` in `dispatchInner`'s switch
and no `sysWritev` anywhere.

The consequence was not a visible error but **silence**.  musl's
`__stdio_write()` (`src/stdio/__stdio_write.c`) treats `cnt < 0` as "throw the
buffer away": it clears `wbase`/`wpos`/`wend`, sets `F_ERR` and returns 0, and
no applet checks `printf`'s return value.  So every applet that prints through
stdio wrote into a hole and exited 0:

| command | mechanism | before (page path, alpine:3.22 pair) |
| --- | --- | --- |
| `cat /etc/os-release`, `echo hello`, `busybox --list` | `write(2)` | real bytes (188 B / 6 B / 2031 B) |
| `ls /`, `uname -a`, `df -h` | `writev(2)` | **0 B, exit 0** — `writev×1` in `stats().syscalls`, no bytes |

`docs/x64lang-s5-tcb-argv-plan.md` §5.6.4 has the full profile that separates
the two groups; `writev` was exactly the dividing line.

### What the adapter now implements

`sysWritev(fd, iov, iovcnt)` sits next to `sysWrite()` and is dispatched by
`case 20:`; the ABI is `man 2 writev`, the reference implementation is Linux
`fs/read_write.c` (`do_writev()` → `vfs_writev()` → `import_iovec()` /
`do_iter_writev()`):

- **fd first, then the vector.**  `fdget()` runs before `vfs_writev()`, so a bad
  fd is `-EBADF` even when the vector is malformed, and not one byte moves.
  The descriptor question is answered by `fdIsOpenForWrite()`: the three
  descriptor kinds the adapter owns itself (socketpair ends, no-relay control
  sockets, relay sockets) have no kernel row, everything else (files, pipes,
  ptys, the console) is the same `fstat(2)` probe `lowestFdOf()` documents.  The
  probe goes through `kernelProbe()`, i.e. it is *not* counted into
  `stats().syscalls`: the guest asked for a writev, not for an fstat.
- **`iovcnt`.** 64-bit compare: `< 0` or `> IOV_MAX` (`UIO_MAXIOV` = 1024) is
  `-EINVAL` (so a `2^32` argument is refused instead of wrapping to 0), `0` is
  success with 0 — after the fd check, as in Linux.
- **The vector.** `struct iovec { void *iov_base; size_t iov_len; }`
  (`include/uapi/linux/uio.h`), 16 bytes per entry on x86-64, read out of guest
  memory; an array that does not fit there, an `iov_base`/`iov_len` past the end
  of guest memory, or a length past 4 GiB are `-EFAULT` — the host never faults
  on a guest address.
- **Order and partials.** Segments are written in order and the loop stops at
  the first error, answering the bytes already written when there are any
  (Linux accumulates `tot_len` and returns it), and a short write ends the call
  the way a short `vfs_write` does.  Zero-length segments are skipped.
- **One write implementation, not two.**  Each segment is handed to
  `sysWrite()` unchanged, so the console-byte tagging (`consoleSplit` /
  `_splitFd`), the `EAGAIN` blocking path, the SIGPIPE-then-EPIPE order and the
  socketpair-end path are literally the same code `write(2)` uses.  A writev to
  a console fd produces the same tagged output as the equivalent sequence of
  writes — pinned by the test, both for fd 1 and fd 2.
- **Pointers.** 20 is not in x64lang's `WM_SYS_PTR` table, so the emitter hands
  over guest addresses (the array and every `iov_base`); `ptrOf()` translates
  them through the module's window rows exactly as it does for `write(2)`, and
  passing the raw base to `sysWrite()` keeps that one translation path.

`stats().syscalls` shows both halves of the truth for a writev: the guest's ask
(`writev`) and the kernel writes it turned into (`write`) — `df -h` is
`writev×1, write×2, open, fstat×3, read×2, close, exit_group`.

### Tests

`web/x64-alpine/tests/check-writev-node.mjs` (registered as the `writev` suite in
`tools/ci/run-node-suites.mjs`; 39 assertions):

- **dispatch leg** (through `rt._guestDispatch`, the closure wired as the guest's
  `linux.syscall` import): one iovec == the same `write(2)` (count, bytes and
  console tagging); several iovecs concatenate in program order across buffers;
  `iovcnt` 0 → 0; `-1` / `1025` / `2^32` → `-EINVAL`; a bad fd → `-EBADF` with
  nothing written, and `-EBADF` outranks a malformed vector; out-of-range
  `iov_base`, an `iov_len` past 4 GiB and an iovec array that does not fit →
  `-EFAULT`; a fault on a later segment → the partial count with only the prefix
  written; zero-length segments skipped; the fd probe not charged to the guest
  profile; fd 2 tagging identical for `write` and `writev`.
- **boot leg** (runs when `WRITEV_GUEST=` or `/tmp/all_df.wasm` exists): the real
  direct `busybox df -h` guest boots through the page path
  (`ImageFs` + `createRuntime`, the construction
  `tools/x64lang/s5-four-commands.mjs` uses) and prints its header.

### `df -h` before / after (same artifact, page path)

```
before:  rc=0  bytes=0   syscalls writev×1, open, fstat×3, read×2, close, exit_group
after:   rc=0  bytes=67  syscalls writev×1, write×2, open, fstat×3, read×2, close, exit_group
         Filesystem                Size      Used Available Use% Mounted on
```

The 67-byte header is byte-identical to the one the native `alpine:3.22`
container prints (`docker run --rm alpine:3.22 /bin/busybox df -h`).  The same
fix gives `ls /` its 283 B back (the length the plan doc records for native) and
`uname -a` 57 B — its content is the guest's own `utsname`, which §5.2 of the
plan doc already compares as `uname-fields`, not as bytes.

### What `df` still needs (not a syscall)

The row after the header is missing because of the **mount table**, not because
of a missing syscall: `/proc/mounts` is one line, `rootfs / rootfs rw,relatime 0
0` (`web/procfs.mjs`'s `mountsText()`, plus whatever `fs.procMounts()` reports),
and busybox `df` prints only the header from it — `df /` answers `df: /: can't
find mount point`.  Appending the container-shaped line `overlay / overlay
rw,relatime 0 0` through the documented `fs.procMounts()` hook makes the same
guest print a real row and call `statfs(137)`, so the next owner is the
`/proc/mounts` content (and the numeric columns still come from different
filesystems — `docs/x64lang-s5-tcb-argv-plan.md` §5.6.7 already says not to
compare them byte for byte).

## Alternate full-feature route: `/c6os/full/`

The build also stages the committed `web/alpine/` page under `full/`: the
48-BusyBox-applet wasm32 Alpine shell with `ps`, `top`, `wget`, `ifconfig`,
`ping`, the `apk` package manager, the `curl` wrapper, procfs and the
WebSocket/DoH net bridge.  The link in this page's HUD (`full tools`) opens
`./full/index.html`; `full/config.js` carries only the public relay default
(overridable with `PAGES_RELAY_URL` at build time), and `full/agent.html`
redirects back to this page because the actual uya-agent TUI lives here.  The
main x64 guest, its adapter and its sockets are unchanged.

## Build and test

The deploy pipeline (`.github/workflows/pages.yml`) runs
`node tools/wasm-browser/build-x64-alpine.mjs --root web/dist`, then requires
the same file list the builder's `REQUIRED` list names, then
`node tools/ci/check-rootfs-manifest.mjs --dist web/dist`, then force-pushes
`web/dist` to `gh-pages`.  It ships **two** rootfs files and nothing else:
`rootfs-version.json` and the one container it names,
`image/image-uya.c6img.gz` (23.4 MB gz / 283.3 MB raw, well under GitHub's 100 MB per-file
limit).  Both gates ban `image/image.c6img.gz`, `image/image-agent.c6img.gz`,
`image/image.bin`, `image/manifest.json` and a stray `image/image.c6img.gz`, and
both fail if the manifest disagrees with the container in this tree — the
manifest's `./` URL must be a staged file whose length and sha256 match.

```sh
# Stage web/dist (copies the committed files, writes .nojekyll, validates
# required files and relative URLs).  The wasm binaries are never rebuilt.
node tools/wasm-browser/build-x64-alpine.mjs

# Node smoke: real ash -> echo hi/ls / -> uya-agent TUI -> Ctrl-C -> shell.
node web/x64-alpine/tests/smoke-shell-agent-node.mjs

# Node check: the shipped guest is the full 48-applet BusyBox; --list contains
# ps/top/wget/ifconfig/ping.
node web/x64-alpine/tests/check-full-applets-node.mjs

# The same gate on ANY guest wasm (the dynamic guest included):
GUEST=/tmp/busybox-dyn.wasm node web/x64-alpine/tests/check-full-applets-node.mjs --dist web/x64-alpine
# GUEST= works like check-agent-argv.mjs (resolved path, staged default when
# unset); the kernel and the image still come from --dist.

# Node check: the DEFAULT firmware is ONE /2 container (alpine:3.22-uya rootfs
# + TWO rows: /bin/busybox kind:"image" and /usr/local/bin/uya-agent
# kind:"program"); it boots through ImageFs + createRuntime({ modules }) with no
# upload, --list is byte-identical to the docker image's busybox, bad containers
# are refused with typed codes, and the ?firmware= > upload > bundled priority
# holds.  No docker, no browser.
node web/x64-alpine/tests/check-default-image-node.mjs

# Node check: that container actually BOOTS the way the page boots it — the
# busybox four (echo hello, --list, sh -c, df -h) stay docker-identical, and
# `uya-agent --version` typed at the shell prints `uya-agent 1.1.0` with exit 0
# because PATH finds the name and execve() swaps in the container's program row
# (with the adapter's default PATH it is NOT found, so worker.js's envp is
# load-bearing).  No docker, no browser.
# Memory-heavy: this one and every guest/agent suite go through the gate, so
# two never run at once (a second exits 75) and RSS is capped with systemd-run.
# Budgets and why `ulimit -v` is not usable: docs/c6os-x4d-real-process.md
# 内存预算.
node tools/ci/heavy-run.mjs --max 12G -- \
    node web/x64-alpine/tests/check-single-file-boot-node.mjs

# Real-browser check for the tenth row: boots the staged deploy with NO git
# parameter and types `git --version` at the shell — 115,207,267 B of module
# instantiates in the browser and answers `git version 2.49.1` (exit 0).
# KNOWN GAP, pinned verbatim on purpose: `git init /tmp/gap` fails with
# `fatal: bad config line 1 in file /tmp/gap/.git/config` (exit 128), because
# the promoted program rows' write path stores the config rewrite as NULs —
# no syscall on that path failed, so it is NOT an unmapped-syscall problem and
# `git add/commit/log` are blocked behind it.  When the write path is fixed
# this suite turns RED and says to promote those checks (see the file header).
# HTTPS is absent by construction: NO_CURL=1 NO_OPENSSL=1, so clone/fetch/push
# cannot work and are not graded.
node tools/wasm-browser/build-x64-alpine.mjs
node web/x64-alpine/tests/check-firmware-git-chromium.mjs

# The deploy gate on a staged tree: exactly one slot, a same-origin ./ URL, and
# a staged file whose length + sha256 match the manifest.
node tools/ci/check-rootfs-manifest.mjs --dist web/dist

# Node check: the rootfs DISTRIBUTION layer — manifest fields are required, the
# cache decision is a pure version compare, the OPFS publish is atomic (temp
# object -> verify on disk -> content-addressed name -> index.json last), a
# sha/length mismatch caches nothing, and a SECOND boot with an unchanged version
# makes ZERO asset requests.  Fake OPFS + counting fake fetch, no browser.
node web/x64-alpine/tests/check-rootfs-cache-node.mjs

# Node check: ?guest= / ?firmware= override (a byte-different guest really
# boots, an invalid wasm falls back with a message, /2 firmware modules resolve
# through the existing module store).
node web/x64-alpine/tests/check-guest-override-node.mjs

# Adapter-level check for ifconfig/top and fork+exec cwd inheritance (real
# guest output: lo 127.0.0.1, top batch/interactive, wc/touch/mkdir).
node web/x64-alpine/tests/check-top-ifconfig-node.mjs

# Guest software-MMU capability: shipped guest reports 'soft' + API names,
# a non-MMU module reports 'none', requireSoftMmu:true rejects it cleanly.
node web/x64-alpine/tests/check-mmu-capability-node.mjs

# writev(2) (nr 20), the syscall musl stdio writes through: every iovec in
# order through write(2)'s own path, -EBADF/-EINVAL/-EFAULT, partial writes,
# console tagging, plus the real `busybox df -h` guest when WRITEV_GUEST=
# (or /tmp/all_df.wasm) is present.
node web/x64-alpine/tests/check-writev-node.mjs

# Headless Chromium against http://127.0.0.1:<port>/c6os/ (GitHub Pages
# semantics: no COOP/COEP headers; isolation comes from coi-serviceworker).
# The 172.9 MB inflated agent module makes the first TUI start slower; allow 300 s.
node web/x64-alpine/tests/check-shell-agent.mjs

# Headless Chromium for the alternate 48-applet wasm32 page at /c6os/full/:
# worker + crossOriginIsolated + BusyBox v1.38.0 + guest echo.
node web/x64-alpine/tests/check-full-page.mjs
```

## Provenance

`docs/PROVENANCE.md` is the single machine-readable record of every shipped
artifact: bytes, sha256, the source tree and toolchain that produced it, the
exact build command and the input hashes.  The table and the applet manifest
below are **generated from that record** and validated by
`make check-wasm-provenance`, which recomputes every digest from the files on
disk (it also inflates the agent `.gz` and boots the guest to run its
`busybox --list`).  Do not edit them by hand: rebuild the artifact, then run
`make check-wasm-provenance-update`, which re-pins the record and regenerates
this section.

The prebuilt binaries are build products committed next to the page, not
regenerated by this page or by CI.  The guest was lifted from x86_64 BusyBox
1.38.0 with x64lang's soft-MMU runtime from a content-pinned snapshot (not the
current upstream x64lang tree — see `docs/PROVENANCE.md`), and the agent TUI
module ships gzip-only because its expanded 172,940,902 B form is above
GitHub's 100 MiB per-file limit: the Worker fetches the `.gz` and inflates it
with `DecompressionStream`.

<!-- provenance:table:begin -->
| artifact | bytes | sha256 |
| --- | ---: | --- |
| `web/x64-alpine/build/busybox-sh-uya.wasm` | 11,346,777 | `e2edd99ddf121b1d343114ab8bfc84fd28ff36c954cc4167f7a3cbae6d6a9f54` |
| `web/x64-alpine/build/uya-agent-tui.wasm.gz` | 15,769,072 | `413d1823fc3de6738f7a95992808e0e5c6a8fdb826c8765a4438997125e38762` |
| `build/uya-agent-tui.wasm` (inflated from the shipped `.gz`; not committed) | 172,940,902 | `5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067` |
| `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 557,467 | `521e99a042bfa0815ac8bd9ef93aa229880466b8de65795ceafbd28a8d253c6a` |
| `web/x64-alpine/image/manifest.json` | 71,879 | `c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e` |
| `web/x64-alpine/image/image.bin` | 8,297,278 | `64327505bcfc30c828e68a3f1015f269ff50645747dd6803887eb0fcd521e7b1` |
<!-- provenance:table:end -->

<!-- provenance:applets:begin -->
Shipped guest `busybox --list` — 48 applets, checked by booting the emitted artifact:

`ash` `busybox` `cat` `clear` `cut` `date` `df` `dmesg`
`du` `echo` `env` `false` `find` `free` `grep` `gzip`
`head` `ifconfig` `kill` `less` `ls` `mkdir` `mount` `nc`
`nslookup` `ping` `printf` `ps` `pwd` `rm` `sed` `sh`
`sleep` `sort` `stat` `tail` `tar` `top` `touch` `tr`
`true` `uname` `uptime` `vi` `wc` `wget` `which` `xargs`

Not built in (the same probe checks each name is absent): `awk` `base64` `bzip2` `chmod` `chown` `cp` `curl` `dd` `diff` `hostname` `id` `ln` `mktemp` `mv` `netstat` `nproc` `route` `sha256sum` `telnet` `tftp` `udhcpc` `unzip` `xz`

`curl` is the `/usr/bin/curl` POSIX-sh wrapper plus the `$ENV`-injected `curl()` function, not a BusyBox applet; `nproc` is absent, so `/proc/cpuinfo` is probed with `grep -c '^processor'`.
<!-- provenance:applets:end -->

## Known limitations (2026-12-05)

- **The default guest IS the image's `/bin/busybox`** — lifted together with
  its own libc.  The `/2` container carries the image's `/bin/busybox`
  (Alpine 3.22, BusyBox `v1.37.0`, `ELF 64-bit LSB pie ... dynamically
  linked, interpreter /lib/ld-musl-x86_64.so.1`, 304 applets) as a wasm module
  in which `libc.musl-x86_64.so.1` has already been resolved and linked by
  `tools/x64-docker-guest.mjs`; the wasm runtime therefore still has no
  general ELF/`PT_INTERP` loader, it just never needs one for this guest.
  Measured against `docker run --rm --entrypoint /bin/busybox alpine:3.22 …`:
  `--list` is byte-identical (2,031 B, sha256 `7a85e4b7…`), and `df -h`,
  `du -h`, `ls -h` and `id -u` all agree now (human-readable output / `0`),
  because the applet surface is the image's own `.config` rather than a
  48-applet subset.  `web/x64-alpine/tests/check-default-image-node.mjs` boots
  the committed container and pins both the `--list` digest and `echo`'s
  output.
- **The 48-applet `build/busybox-sh-uya.wasm` is now only the `/1` fallback**
  (and the `?guest=` alternative).  It is a *static* lift of BusyBox 1.38.0
  with a different `.config`; the divergences below are real, but they
  describe the fallback guest, not a default boot.  "A program lifted from the
  image behaves like the same binary natively" holds for the *same* binary
  (that is what `tools/parity/applets.json` gates); measured divergences of the
  fallback config:

  | invocation | Docker (`alpine:3.22`) | the `/1` fallback guest |
  | --- | --- | --- |
  | `df -h` | human-readable table, rc 0 | `df: unrecognized option: h` + usage `df [-PkT]`, rc 1 |
  | `du -h` | human-readable size, rc 0 | `du: unrecognized option: h` + usage `du [-aHLdclsxk]`, rc 1 |
  | `ls -h` | human-readable size, rc 0 | `ls: unrecognized option: h` + usage `ls [-1AaCxdlins]`, rc 1 |
  | `df -k` / `df -P` / `free -m` | table | same table shape (statvfs(2)//proc work) |
  | `id -u` | `0` | `id: applet not found` (applet not in the 48) |

  The cause is that fallback guest's `.config`, not the kernel: `df --help`
  prints `df [-PkT]` (no `h`/`m`/`a`/`i`/`B`), `getopt32` rejects the flag
  before any syscall, and the same BusyBox 1.38.0 built natively with
  `CONFIG_FEATURE_HUMAN_READABLE` unset reproduces both the usage line and the
  rejection (`df [-PkmhT]` + a working `df -h` once the symbol is on).
  Fixing it would mean rebuilding that artifact (recipe: docs/PROVENANCE.md
  `build_command`, plus `CONFIG_FEATURE_HUMAN_READABLE=y` in the x86_64-musl
  `.config`), which is why it is left to the `/1` fallback: the default image
  does not have the problem.
  `web/x64-alpine/tests/check-full-applets-node.mjs` pins the fallback's
  current surface (`FLAG_SURFACE`) so a rebuild cannot land silently.
- **BusyBox `wget` HTTPS works through an adapter-owned socketpair**:
  `FEATURE_WGET_HTTPS` (internal TLS, `BB_MMU`) makes `wget` call
  `socketpair(AF_UNIX, SOCK_STREAM, 0, sp)`, fork, and run the TLS copier
  *inside the same binary* (`spawn_ssl_client` in `networking/wget.c`); there is
  no external `openssl`/`ssl_client` helper to exec. Syscall 53 is now
  forwarded by the x64lang runtime (`tools/x64lang/patches/socketpair.patch`)
  and answered by the page adapter, which materialises the pair itself -- the
  wasm kernel still has no `AF_UNIX` and no `socketpair` branch. The pair ends
  are ordinary fds out of the page's shared fd pool, they survive `fork`
  (BusyBox moves one end to fd 0 and dup2's it onto fd 1 in the child), and a
  blocking read on one end steps the other guest process instead of returning
  `-EAGAIN` (which BusyBox's copier treats as fatal) -- bounded by a 120 s
  wall-clock cap, `-EINTR` on `^C`, EOF when the peer's last descriptor closes.
  `wget http://… -> https://…` redirects now complete; `curl` is the
  wget-compatible wrapper and inherits the same support. Proof:
  `node web/x64-alpine/tests/check-wget-tls-node.mjs` boots the shipped guest
  against a real relay and a real TLS 1.2 server and checks the handshake, the
  body and the pair counters. `/dev/urandom` exists (WebCrypto-backed) because
  the TLS handshake reads its randomness there.
- **Server sockets**: browser pages cannot listen; `listen`/`accept` stay
  `-ENOSYS`.
- **resize/SIGWINCH**: the page fits xterm to the viewport and updates the SAB
  winsize, but no SIGWINCH is delivered to a running foreground process
  (pre-existing).
- **Docker image pulls**: `tools/x64-docker-image.mjs` works from a local
  daemon/`--rootfs`/`--image-tar`; this host's rootless dockerd currently maps
  `127.0.0.1:2334` into an unreachable slirp netns (`10.0.2.2:2334` is the
  working address), so online `docker pull` needs the daemon's `HTTPS_PROXY`
  fixed first. The tool itself needs no change.
