# x64 Alpine tools/network parity — design note

## Goal

The public `web/x64-alpine` shell should provide the common BusyBox commands
users expect from an Alpine shell and should make the real `uya-agent` client
network path work when a relay is configured. The current x64lang guest is a
deliberately minimal 7-applet BusyBox (`cat echo ls pwd true false ash`), and
`web/x64-alpine/web/adapter.mjs` returns `-ENOSYS` for every socket import.
The legacy `web/alpine` page has a 48-applet wasm32 BusyBox and a proven
browser WebSocket relay, but is not the x64lang guest.

## Decomposition

1. **Applet inventory/build**: establish whether the x86_64-musl BusyBox tree
   used for the x64lang lift can enable `ps`, `top`, `wget`, `ifconfig` and
   `ping` (plus dependencies) without breaking the X4d ash/fork patches and
   the 2 MiB c6os kernel memory limit. Build in scratch first; only replace
   the committed guest artifact after a real shell smoke passes.
2. **Curl boundary**: `curl` is not a BusyBox applet. Either provide the
   legacy page's POSIX `wget`-compatible `/usr/bin/curl` wrapper (clearly not
   libcurl, unsupported flags fail honestly) or report it as unavailable.
   Do not pretend a missing binary works.
3. **Browser client network**: wire the existing synchronous
   `net-bridge.mjs`/`net-worker.bundle.js` WebSocket relay into the
   `web/x64-alpine` adapter socket imports (`socket/connect/send/recv/
   sendto/recvfrom/close/getsockopt/setsockopt`), keeping no-relay behavior a
   clean documented failure and never accepting server sockets. Add page
   relay configuration/default only from public config, never an API key.
4. **uya-agent**: the prebuilt TUI is a one-import `linux.syscall` guest; once
   guest sockets and DNS work, its `--probe` path must reach the local mock
   and/or real endpoint. `--tls-verify=none` is a TLS policy, not a socket
   substitute; report a missing relay or `-ENOSYS` as a failure, not success.
5. **Acceptance**: `busybox --list` contains the target applets; real shell
   commands (`ps`, `top -b -n 1`, `ifconfig`, `wget` to a local mock, `ping`
   where relay ICMP exists) succeed or fail with explicit errors; `uya-agent`
   reaches the configured endpoint; existing X4d/pipe2/Chromium smoke suites
   do not regress; deploy only after the staged tree passes.

## Acceptance criteria

- No regression in `web/x64-alpine/tests/smoke-shell-agent-node.mjs`,
  `smoke-pipe2-node.mjs`, or `check-shell-agent.mjs`.
- The new guest's `busybox --list` proves `ps`, `top`, `wget`, `ifconfig`,
  `ping` are present; real command output comes from the guest, not static
  page text.
- A local relay integration proves the browser path carries guest TCP bytes
  and DNS without `-ENOSYS` on the reached path.
- `uya-agent --probe` against a local mock (and the real endpoint when
  credentials are available) has a real HTTP status and body; failures are
  reported verbatim.
- Raw TCP server sockets remain `-ENOSYS` and are documented as a browser
  boundary.

## Current status

- `f5e697a` adds the tested `/c6os/full/` alternate page from `web/alpine`:
  Chromium PASS, `crossOriginIsolated=true`, 48 BusyBox applets, curl
  compatibility layer, procfs, and the WebSocket/DoH relay.
- `5467395` wires the x64 adapter/worker/page socket path through the same
  browser net bridge. The `SocketHost` unit test and real-kernel socket test
  PASS; Node/no-relay runs remain `-ENOSYS`, and no-relay browser runs report
  a clean failure. The shipped x64 guest is now the 47-applet build with
  procfs-backed `ps` from `45ea64e`.
- **2026-12-04 resolved**: `top` and `ifconfig` now produce real guest output.
  `top -b -n 1` reads `/proc/meminfo`/`/proc/stat` (PANDN lifter fix), uses
  `sysinfo(99)` and the real tty winsize, and exits on `q`/Ctrl-C; `ifconfig`
  / `ifconfig lo` print `lo 127.0.0.1 Mask:255.0.0.0` through the adapter's
  `SIOCGIF*` control socket (no relay required). The shipped guests are also
  software-MMU builds now. Acceptance:
  `node web/x64-alpine/tests/check-top-ifconfig-node.mjs`; see
  `docs/x64lang-soft-mmu-page.md` and `docs/c6os-x4d-real-process.md`.
- The x64lang full-applet build now ships as the x64 guest (47 applets,
  9,308,932 B soft-MMU build). Shell/TUI/pipe2/Chromium smoke pass.

## Phase 2 (in progress)

The remaining work is to make the x64 main page itself useful rather than
requiring the `/full/` detour:

- Replace the shipped minimal x64lang guest with the 47-applet
  `busybox-full.wasm` artifact only after shell/TUI/pipe2 smoke passes.
- Port the verified procfs provider and loopback `SIOCGIF*`/`/proc/net`
  prototypes so `ps`, `top -b -n 1` and `ifconfig lo` produce genuine guest
  output; no static text.
- Add a synthetic `/etc/resolv.conf` (`nameserver 127.0.0.1`) and the legacy
  wget-compatible `curl` wrapper where the image/VFS can provide it; document
  that this is not libcurl and HTTPS has no CA verification.
- Exercise `wget` and the uya-agent socket path through the browser net bridge
  with a local relay/mock; report any failing applet or missing base-url
  configuration rather than claiming success.

## uya-agent status

The committed `build/uya-agent-tui.wasm` is a TUI build, not the separate
`--probe` artifact. It has a default base URL of `http://127.0.0.1:9/v1` and
needs a real `UYA_AGENT_BASE_URL` / model / API key configuration to make a
live request. The browser socket bridge is now wired and unit/kernel tested,
but `--probe --tls-verify=none` only changes TLS verification; it cannot turn
the TUI into a network probe or supply a missing base URL. A live request will
therefore report a network/config error until those values are provided.

## Risks / boundaries

- Full BusyBox x64lang lift may be too large or may hit unsupported guest
  instructions; a failed/partial build must be reported, not turned into a
  textual stub.
- Browser pages cannot create listening TCP sockets; only client TCP through
  the WebSocket relay is in scope. ICMP requires a relay `/icmp` endpoint.
- `wget` uses BusyBox internal TLS without CA verification; `curl` remains a
  compatibility wrapper at best, not libcurl.
- The c6os kernel's 2 MiB linear memory and the x64lang per-process snapshot
  size are hard constraints; applet expansion must be measured.
