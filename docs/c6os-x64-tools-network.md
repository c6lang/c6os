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
- **2026-12-07 resolved (uya-agent reachability)**: with a working relay the
  agent's whole chain runs — /etc/resolv.conf → UDP/53 DNS → TCP → in-guest
  TLS (TOFU) → HTTP — so the "网络或 TLS 校验" report was configuration, not a
  missing stack. Two adapter bugs were the cause: schemeless `--base-url`
  (`160.202.238.28:7866/v1` → `HcBadUrl`, zero sockets) and the baked dead
  loopback default (`connect(127.0.0.1,9) = -ECONNREFUSED`). Both are fixed at
  the launch line (normalization + no injected endpoint + a visible notice);
  acceptance: `web/x64-alpine/tests/check-agent-net-node.mjs` (new required
  suite `agent-net`) and `web/x64-alpine/tests/check-agent-argv.mjs`.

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

The committed `build/uya-agent-tui.wasm.gz` is the full agent, TUI included,
and it also implements `--probe` (HTTP status + observed leaf SHA-256 + body
head). The shell builtin launches it with `--tui --no-save --no-dsh-config
--no-mcp --no-sandbox --no-worktree --agent-home /root/.uya-agent
--tls-verify=tofu` and **no injected endpoint**: a bare `uya-agent` uses the
agent's own default `https://api.deepseek.com/v1`. The page no longer bakes a
dead loopback endpoint (that was the "网络还不通" false alarm); the old
`http://127.0.0.1:9/v1` + `sk-c6os-x4b-offline` + `--model deepseek-chat`
triple is now the documented opt-in `UYA_AGENT_OFFLINE=1` path only.

### Configuring an endpoint (the page's launch line)

`--base-url VALUE`, `--base-url=VALUE` and `UYA_AGENT_BASE_URL` are all
accepted, and user argv is appended last (so it also overrides the TLS policy).
A value **without a scheme is what users type**, and the agent's URL parser
rejects it as `HcBadUrl` *before opening a socket*; the adapter therefore
normalizes a schemeless value to `https://…` and leaves an explicit `http://…`
/ `https://…` byte-identical:

| what the user types | what reaches the agent |
| --- | --- |
| `uya-agent --base-url 160.202.238.28:7866/v1` | `https://160.202.238.28:7866/v1` |
| `uya-agent --base-url=host.example/v1` | `https://host.example/v1` |
| `UYA_AGENT_BASE_URL=127.0.0.1:8080/v1 uya-agent` | `https://127.0.0.1:8080/v1` |
| `uya-agent --base-url http://127.0.0.1:8080/v1` | unchanged |
| `uya-agent` (no endpoint) | agent default, plus one `[agent] …` notice |

Every launch reports its endpoint decision in exactly one `[agent] …` line:
`endpoint=https://host/v1 (source: argv|env)` when one was configured, or the
no-endpoint notice below. The bare-launch notice is user-facing, not debug:
the page writes one
`[c6os] [agent] uya-agent: no endpoint configured …` line to the terminal and
keeps `agent: no endpoint` in the HUD (a later launch with an endpoint clears
that marker). It says what to set
(`UYA_AGENT_BASE_URL`, or `--base-url https://host/v1`) instead of letting the
agent's generic 「请求失败（网络或 TLS 校验）」 suggest a broken network.
`UYA_AGENT_OFFLINE=1` is the explicit opt-in for the dead loopback default (a
user endpoint always wins over it).

Gates:

- `node web/x64-alpine/tests/check-agent-argv.mjs` — the launch plan
  (normalization of every shape, no dead endpoint next to a user endpoint,
  opt-in offline, one bare-launch notice) plus the real agent's
  `--print-config` for the default/env/argv cases.
- `node web/x64-alpine/tests/check-agent-net-node.mjs` — the whole chain from
  inside the guest against local mocks: DNS through the page UDP/53 relay
  contract, guest TCP, in-guest TLS with TOFU pinning the mock leaf, HTTP 200.
  It asserts the adapter's own counters for
  `socket(41) / connect(42) / sendto(44) / recvfrom(45) / setsockopt(54)` and
  no `-ENOSYS`/`-EINVAL`/`-EFAULT` on that path.

That chain is what the live diagnosis measured (with a real endpoint:
`https://example.com` 405 and `https://160.202.238.28:7866/v1` 401 + JSON
body); syscalls 46/47/53 never occur because the guest runtime folds
`sendmsg`/`recvmsg` onto 44/45 and `socketpair` is adapter-owned.

### TLS trust model (measured through the guest, 2026-12-07)

`web/x64-alpine/tests/check-agent-tls-policy-node.mjs` drives the shipped
build from inside the guest and pins the model:

| `--tls-verify` | trust input | notes |
| --- | --- | --- |
| `tofu` (default) | `<agent-home>/tls_pins`, or `$UYA_AGENT_TLS_PINS` | first handshake pins the leaf; same leaf trusted later; a rotated leaf fails closed and the report names the pin file. `--agent-home /root/.uya-agent` is what makes the store explicit and writable on the guest tmpfs. |
| `pin` | `--tls-pin <sha256 hex>` | no CA needed; mismatches fail closed. |
| `chain` | `/etc/ssl/certs/ca-certificates.crt`, then `/etc/pki/tls/certs/ca-bundle.crt`, then `/etc/ssl/cert.pem` | the three paths are hard-coded in the shipped build: `--ca-bundle` and `SSL_CERT_FILE` do **not** affect chain mode (the test proves it). To trust a private CA in chain mode, install it at one of those image paths. |
| `none` | none | still prints the observed leaf, so it is a deliberate downgrade for fingerprinting, never a fix. |

`--ca-bundle` / `SSL_CERT_FILE` are the TOFU **learn** input: with `tofu` (and
learn on, the default) a rotated leaf is first chain-checked against that CA
and only then appended to the pin store.

Two consequences for the reported `160.202.238.28:7866` case:

- Its certificate is issued by `CN=Freeshare Internal CA, O=Freeshare`. The
  server sends only the leaf and the leaf has no caIssuers/AIA extension, so
  the CA certificate cannot be obtained, no bundle can contain it, and `chain`
  can never verify that endpoint. `tofu` (the default) can and does: the
  observed leaf `1e7c7edf…63f48c67` is pinned on first use.
- `error: 请求失败（网络或 TLS 校验）。…可先用 --probe --tls-verify=none 看指纹。`
  is the agent's generic *transport* report, emitted only when no leaf was
  observed at all. A real certificate failure has its own text and prints the
  observed leaf, the pin file, and (for TOFU) the CA reason. Measured triggers
  are a `--base-url` the agent cannot parse (e.g. no scheme:
  `160.202.238.28:7866/v1` → `HcBadUrl`) and transport I/O failures
  (`HcIoFailed`/`HcTimeout`/`HcBadResponse`); neither is a certificate
  problem, and `--tls-verify=none` cannot change either. `--probe` names the
  exact error (`probe: request failed, error name = …`), which is what the
  hint should be read as telling you to run. The no-scheme trigger is now
  fixed at the launch line: `planAgentModuleArgv()` prepends `https://` to
  `--base-url`/`UYA_AGENT_BASE_URL` values, so `160.202.238.28:7866/v1`
  reaches the agent as `https://160.202.238.28:7866/v1` (see the table above).

Working argv (verified end-to-end through the guest; a real completion came
back from the real endpoint):

    uya-agent --no-tui --no-dsh-config --no-save --chat --api=openai-completions \
      --base-url https://160.202.238.28:7866/v1 "reply with exactly: pong"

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
