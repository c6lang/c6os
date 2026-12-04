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
    build/busybox-sh-uya.wasm           x64lang Alpine BusyBox, 47 applets (4,898,638 B)
    build/uya-agent-tui.wasm            real uya-agent TUI module (44.8 MB)
    build/uya-agent-tui.wasm.gz         gzip -9 delivery copy (9.5 MB, fetched by default)
    image/manifest.json                 c6os-x64-alpine-image/1 manifest
    image/image.bin                     Alpine minirootfs image blob (8.3 MB)
    c6os/build/wasm-load/c6os.wasm      canonical c6os kernel (457,599 B)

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
`DecompressionStream('gzip')`.  If that fetch or decompression fails it falls
back to the raw `build/uya-agent-tui.wasm`; the same helper is used by the
Node smoke worker.  The page and Worker therefore work on a plain static host.

GitHub Pages cannot send custom response headers, so `coi-serviceworker.js`
registers a same-origin service worker that adds `Cross-Origin-Opener-Policy:
same-origin` and `Cross-Origin-Embedder-Policy: require-corp`; the page then
gets `crossOriginIsolated === true` and `SharedArrayBuffer` on the reload.
There is no page-side command API: every byte typed in xterm travels through
the shared-memory IN ring to the c6os tty host and the guest's `read(2)`.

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
# ps/top/wget/ifconfig/ping (ps/top/ifconfig kernel gaps are reported, not fatal).
node web/x64-alpine/tests/check-full-applets-node.mjs

# Headless Chromium against http://127.0.0.1:<port>/c6os/ (GitHub Pages
# semantics: no COOP/COEP headers; isolation comes from coi-serviceworker).
node web/x64-alpine/tests/check-shell-agent.mjs

# Headless Chromium for the alternate 48-applet wasm32 page at /c6os/full/:
# worker + crossOriginIsolated + BusyBox v1.38.0 + guest echo.
node web/x64-alpine/tests/check-full-page.mjs
```

## Provenance

The prebuilt binaries are copied byte-for-byte from the full-applet build; the
build script prints their sha256.  They are build products, not regenerated by this
page or by CI:

    busybox-sh-uya.wasm     273b225bcf9136791de85543b92f1aa52c13ed4fce9cd16755dd3e952f0bd14e
    uya-agent-tui.wasm      e6af2920f11c28c6c0cd9cf057617f6227ed55e22aa0a1d23772d8d373332be5
    uya-agent-tui.wasm.gz   12a730615d78ee7e4430db1c1bfa23b94aed2e62802fc3c6d727ebc6dda7b378
    c6os.wasm               e79fe5fc7bdd4c9ea09a27a0d9ce48ad3e5b764cfceaf92d38aa1a1fe9884dbc
    manifest.json           c7722ca87b34680aaff29fb7db26a4e6e30d3289b445f5f1ef605e26eb46f62e
    image.bin               64327505bcfc30c828e68a3f1015f269ff50645747dd6803887eb0fcd521e7b1
