# x64-alpine — c6os + x64lang Alpine shell + uya-agent TUI

One self-contained static page that boots the canonical c6os wasm kernel and a
real x64lang-lifted x86_64 Alpine BusyBox `ash`, with the prebuilt `uya-agent`
TUI loadable from the guest shell's `uya-agent` builtin.  It is the GitHub
Pages root page and is served under the repository project prefix:

    https://<user>.github.io/c6os/

## Layout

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
    image/image.c6img.gz                THE DEFAULT IMAGE: a c6os-x64-alpine-image/2 container built from the
                                        alpine:3.22 docker image's own rootfs, carrying the image's own
                                        /bin/busybox (+ libc.musl-x86_64.so.1) lifted to one wasm module
    image/image-agent.c6img.gz          THE OPT-IN AGENT IMAGE: a second /2 container (alpine:3.22 + nodejs +
                                        uya-agent as a kind:"program" row).  Staged and deployed, but only
                                        ?firmware=./image/image-agent.c6img.gz ever fetches it
    image/manifest.json                 c6os-x64-alpine-image/1 manifest (520 entries): /1 fallback + node
    image/image.bin                     suites, NOT staged into web/dist any more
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

## The default image: one `/2` container built from the docker image

The published page boots **one** image file, `image/image.c6img.gz`, and gets
the guest out of it.  This replaces the old `/1` pair (`image/manifest.json` +
`image/image.bin`) *and* the separate `build/busybox-sh-uya.wasm` download: the
container is a `c6os-x64-alpine-image/2` build of the `alpine:3.22` docker
image's **own rootfs**, and its single module row is the image's **own**
`/bin/busybox` with its `libc.musl-x86_64.so.1` linked into the *same* wasm
module by the repo's own tool (`tools/x64-docker-guest.mjs`, direct backend,
`--soft-mmu --lift-all`).  `worker.js` boots that module as the guest
(`firmwareGuestModule()` in `web/image-firmware.mjs`), so the default path is
"the image's own shell", not a lookalike build.

Recorded facts — pinned by `web/x64-alpine/tests/check-default-image-node.mjs`
and re-checked by the deploy gate:

| fact | value |
| --- | --- |
| container format | `c6os-x64-alpine-image/2` |
| `manifest.source` | `alpine:3.22` (the **image reference**, never a `/tmp` path) |
| rootfs | 525 entries (90 files, 335 symlinks), 8,297,189 B blob |
| module row | `/bin/busybox`, `kind: image`, `needed: ["libc.musl-x86_64.so.1"]` |
| module bytes | 33,377,152 B, sha256 `4ebd94b97948c856…` |
| lifted from | the image's own ELF, `elfSha256 6dcd5f0190e8f4b0…` |
| container | 41,730,525 B uncompressed, 6,456,775 B gzip |

### Regenerating it

```sh
# 1. the container (needs docker + the x64lang lifter; the chain is built per
#    docs/x64lang-patch-chain.md §2/§1 -- this tree's reference lifter is
#    /tmp/ch27/build/x64lang)
node tools/x64-docker-guest.mjs alpine:3.22 --backend=direct \
    --x64lang /tmp/ch27/build/x64lang \
    --out /tmp/guest.wasm \
    --firmware web/x64-alpine/image/image.c6img.gz

# 2. validate + stage the page (the same gate CI runs; it inflates the
#    container, parses it with web/image-firmware.mjs, and fails if the format,
#    source, module row, wasm magic or expanded digest moved)
node tools/wasm-browser/build-x64-alpine.mjs --root web/dist

# 3. the node suite (no docker, no browser)
node web/x64-alpine/tests/check-default-image-node.mjs
node tools/ci/run-node-suites.mjs --only default-image
```

A regenerated container has to be re-baselined deliberately: `GZIP_ASSETS` in
`tools/wasm-browser/build-x64-alpine.mjs` pins its expanded size + sha256, and
`check-default-image-node.mjs` pins the entries, the module row and the
`busybox --list` reference.  Nothing regenerates it in CI (docker and x64lang
are not available there).

### What it changed for a default boot

| transfer | before (`/1` pair + guest wasm) | after (`/2` container) |
| --- | ---: | ---: |
| `build/busybox-sh-uya.wasm` | 11,346,777 B | 0 B (not fetched) |
| `image/image.bin` | 8,297,278 B | 0 B (not deployed) |
| `image/manifest.json` | 71,879 B | 0 B (not deployed) |
| `image/image.c6img.gz` | 0 B | 6,456,775 B |
| **image + guest total** | **19,715,934 B** | **6,456,775 B** |
| `build/uya-agent-tui.wasm.gz` (unchanged) | 15,769,072 B | 15,769,072 B |

So a default boot transfers ~13.26 MB less for the image + guest and makes one
container request instead of three (guest wasm + manifest + blob).  The
`uya-agent` module is staged exactly as before (fetched at boot, inflated only
when the guest builtin runs `uya-agent`) — its transfer is unchanged.

`build/busybox-sh-uya.wasm` is still **published**: it is the guest of a `/1`
container (and the `?guest=` override path), so `/1` still boots — it is just
no longer part of a default boot.  `uya-agent` is untouched at its pinned
`413d1823…` sha256 and is still started by **typing `uya-agent`** at the shell
prompt; nothing about it became automatic.

### Which image a boot uses (priority)

1. `?firmware=<url>` — fetched/inflated/validated by the page, then handed to
   the Worker as `imageFirmwareBytes` (a rejected URL falls through, it never
   stops the page);
2. a firmware picked in this tab (`upload image`) or restored from the OPFS
   image cache;
3. the bundled `image/image.c6img.gz`, downloaded by the **Worker** under its
   own measured `firmware` phase (`startMessage.firmwareUrl`), so the loading
   overlay's byte counter, its 重试 button and `?fail=firmware` all cover it.

A second container is bundled next to it — `image/image-agent.c6img.gz`, the
same alpine:3.22 rootfs with `uya-agent` installed as a program — and is only
ever used through option 1 (`?firmware=./image/image-agent.c6img.gz`); see
[the agent image](#the-agent-image-an-opt-in-second-container-with-uya-agent-installed).

The guest follows the same table: `?guest=` / a picked guest wasm wins, else
the container's own `/bin/busybox` module boots (no separate download).  A `/1`
container has no module table, so such a boot still fetches
`build/busybox-sh-uya.wasm` as before.

## The agent image: an OPT-IN second container with `uya-agent` installed

`image/image-agent.c6img.gz` is a second `/2` container, built from
`image/Dockerfile.agent` (`FROM alpine:3.22`, `apk add --no-cache nodejs`, the
host's `uya-agent` at `/usr/local/bin/uya-agent`).  It boots the *same* guest
shell as the default image and additionally has the agent **installed as a
program**: typing `uya-agent --version` at the guest prompt execs the lifted
agent, exactly as it would in the container.

It is **not** the default and the page never fetches it unless asked:

```
http://localhost:8080/?firmware=./image/image-agent.c6img.gz
```

(The path is relative to the page; `index.html` still points
`startMessage.firmwareUrl` at the 6.4 MB default container, and the test below
asserts that.)  Serving `web/x64-alpine` directly is enough for this URL, and so
is the deployed site: the Pages build ships this container too — it is in
`tools/wasm-browser/build-x64-alpine.mjs`'s copy list **and** its `REQUIRED`
list, its shipped gz (14,914,732 B) and inflated size + sha256 are pinned in
`GZIP_ASSETS`, and `.github/workflows/pages.yml` requires it in both of its
gates.  It is shipped but **opt-in**: `index.html`, `page.js` and `worker.js`
never name it, so a default boot's download set is exactly what it was before
this container existed.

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
| row 0 | `kind:"image"` `/bin/busybox` 33,377,152 B, sha256 `4ebd94b9…`, elf `6dcd5f01…` |
| row 1 | `kind:"program"` `/usr/local/bin/uya-agent` 96,571,789 B, sha256 `e368c860…`, elf `7ad1a05e…`, `argv:["uya-agent","--version"]` |
| gz file | 14,914,732 B (raw 146,349,702 B), sha256 `37d38e5e…` |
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
  /usr/local/bin/uya-agent (96571789 B module, …)`, i.e. the exec really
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
| default page image (`image.c6img.gz`, unchanged) | 41,730,525 B | **6,456,775 B** |
| agent image, WITH the agent row (shipped) | 146,349,702 B | **14,914,732 B** |
| the same rootfs WITHOUT the agent row | 49,777,557 B | 8,943,269 B |
| → the agent row alone | 96,572,145 B | 5,971,463 B |

So the default page download does not change at all (still ~6.4 MB), and opting
in costs **~14.9 MB over the wire and ~146 MB inflated**.  The inflation matters
as much as the download: a `/2` module is one flat wasm, and exec is
synchronous, so the whole 96 MB module is fetched and compiled even if the user
never types `uya-agent`.  There is no per-module lazy fetch in the page today;
that is why this is a separate asset behind `?firmware=` instead of a second
row in the default container.  A smaller row needs a smaller agent build (or the
lifter emitting lazily-compilable sections), not a page change.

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
  instead of re-fetching the default `image/image.c6img.gz` container;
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
`image/image.c6img.gz` (rootfs + the image's own lifted `/bin/busybox`).  You
can point it at artifacts you supply instead — in particular at the **dynamic**
guest of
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
`guest: image /bin/busybox (.c6wasm, the container's own module) · 33377152 B
· sha256 4ebd94b9…` by default, `guest: ?guest=/tmp/busybox-dyn.wasm ·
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
the same file list the builder's `REQUIRED` list names, then force-pushes
`web/dist` to `gh-pages`.  It ships **both** image containers —
`image/image.c6img.gz` (the default boot) and `image/image-agent.c6img.gz` (the
opt-in agent image, 14.9 MB, well under GitHub's 100 MB per-file limit).  The
agent container is published but **opt-in**: no page file names it, so it only
travels when a visitor opens `?firmware=./image/image-agent.c6img.gz`.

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

# Node check: the DEFAULT image is the /2 container (alpine:3.22 rootfs + the
# image's own /bin/busybox as its module row); it boots through ImageFs +
# createRuntime({ modules }) with no upload, --list is byte-identical to the
# docker image's busybox, bad containers are refused with typed codes, and the
# ?firmware= > upload > bundled priority holds.  No docker, no browser.
node web/x64-alpine/tests/check-default-image-node.mjs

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
| `web/x64-alpine/c6os/build/wasm-load/c6os.wasm` | 556,732 | `a6f943da3b0f07bcf1138cd545b8957fc1510b230029d483758cd3dbc487bb53` |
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
