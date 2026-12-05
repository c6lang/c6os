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
    web/vendor/xterm/                   vendored xterm.js 5.x (MIT)
    build/busybox-sh-uya.wasm           x64lang Alpine BusyBox, 47 applets, soft MMU (11,058,873 B, signal-engine runtime)
    build/uya-agent-tui.wasm.gz         gzip-only uya-agent TUI, soft MMU (11,267,624 B)
    image/manifest.json                 c6os-x64-alpine-image/1 manifest
    image/image.bin                     Alpine minirootfs image blob (8.3 MB)
    c6os/build/wasm-load/c6os.wasm      canonical c6os kernel (515,479 B)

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
paths (`guestUrl`, `agentUrl`, `agentGzUrl`, `c6osUrl`, `imageManifestUrl`,
`imageBlobUrl`) against `document.baseURI` and creates the Worker with
`new URL('./worker.js', import.meta.url)`.

GitHub Pages cannot send `content-encoding`, so the page never relies on
server-side gzip: the Worker fetches `build/uya-agent-tui.wasm.gz` as an
ordinary `application/gzip` file and inflates it with the platform
`DecompressionStream('gzip')`.  The agent is **gzip-only**: the expanded module
is 115,719,512 B, which exceeds GitHub's 100 MiB per-file limit, so the raw
`.wasm` is not committed or served.  There is no raw fallback for the agent: a
failed fetch or inflate is reported explicitly (the shell and the BusyBox guest
remain ordinary uncompressed files).  The same helper is used by the Node smoke
worker, so the page and Worker work on a plain static host.

GitHub Pages cannot send custom response headers, so `coi-serviceworker.js`
registers a same-origin service worker that adds `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`; the page then
gets `crossOriginIsolated === true` and `SharedArrayBuffer` on the reload.
There is no page-side command API: every byte typed in xterm travels through
the shared-memory IN ring to the c6os tty host and the guest's `read(2)`.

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

The shipped artifacts were built from an x64lang tree with three guest-side
fixes that are required for the tools to work: the PANDN operand order
(`~dst & src`), the x64 runtime unknown-ioctl argument / `ppoll` / `mkdir` /
`utimensat` forwarding, and the soft-MMU stack window mapping
`STACK_SIZE + LF_STACK_PAD` (the 4 KiB pad).  The current sizes are 10.6 MB for
the shell and 11.3 MB gzip for the agent (the expanded agent is 115.7 MB and is
not shipped raw); the agent is loaded only when the shell's `uya-agent` builtin
runs.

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

```sh
# Stage web/dist (copies the committed files, writes .nojekyll, validates
# required files and relative URLs).  The wasm binaries are never rebuilt.
node tools/wasm-browser/build-x64-alpine.mjs

# Node smoke: real ash -> echo hi/ls / -> uya-agent TUI -> Ctrl-C -> shell.
node web/x64-alpine/tests/smoke-shell-agent-node.mjs

# Node check: the shipped guest is the full 47-applet BusyBox; --list contains
# ps/top/wget/ifconfig/ping.
node web/x64-alpine/tests/check-full-applets-node.mjs

# Adapter-level check for ifconfig/top and fork+exec cwd inheritance (real
# guest output: lo 127.0.0.1, top batch/interactive, wc/touch/mkdir).
node web/x64-alpine/tests/check-top-ifconfig-node.mjs

# Guest software-MMU capability: shipped guest reports 'soft' + API names,
# a non-MMU module reports 'none', requireSoftMmu:true rejects it cleanly.
node web/x64-alpine/tests/check-mmu-capability-node.mjs

# Headless Chromium against http://127.0.0.1:<port>/c6os/ (GitHub Pages
# semantics: no COOP/COEP headers; isolation comes from coi-serviceworker).
# The 98 MB agent module makes the first TUI start slower; allow 300 s.
node web/x64-alpine/tests/check-shell-agent.mjs

# Headless Chromium for the alternate 48-applet wasm32 page at /c6os/full/:
# worker + crossOriginIsolated + BusyBox v1.38.0 + guest echo.
node web/x64-alpine/tests/check-full-page.mjs
```

## Provenance

The prebuilt binaries are copied byte-for-byte from the full-applet build; the
build script prints their sha256.  They are build products, not regenerated by this
page or by CI.  The agent module ships gzip-only (its expanded form is
115,719,512 B, sha256
`6bae96fadacfe6066fcb15e5a4cf6e05a10e2b30f65fc0bef997a742522d88ab`, above the
GitHub 100 MiB per-file limit); the `.gz` is what the Worker fetches and inflates:

    busybox-sh-uya.wasm     d30b3f46d5b1ee8be7e492eab6721298ee515b6a0fb4f7ed2ba89cf627c8fe08
    uya-agent-tui.wasm.gz   1f63000199096873dfea1bf0211a69b24b009b169f10df3824d121391c783f43
    c6os.wasm               77d27fc9e785737d5ae1ba9c099ee8adfdc9a4884451424cda50407f1d23cc93
    manifest.json           c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e
    image.bin               64327505bcfc30c828e68a3f1015f269ff50645747dd6803887eb0fcd521e7b1

## Known limitations (2026-12-05)

- **BusyBox `wget` HTTPS**: the BusyBox build routes HTTPS through
  `FEATURE_WGET_OPENSSL`/`FEATURE_WGET_HTTPS`, which creates an
  `AF_UNIX`/`SOCK_STREAM` `socketpair()` and runs a child TLS helper
  (`openssl`/`ssl_client`). The x4d per-process adapter and the browser kernel
  have no AF_UNIX socketpair and cannot exec an external helper, so
  `wget https://…` is not supported. Plain `wget http://…` works; `curl` is the
  wget-compatible wrapper and inherits the same HTTPS limit. The real
  `uya-agent` TUI does its TLS in-process and is not affected.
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
