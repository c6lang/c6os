# tools/ws-relay — WebSocket ↔ TCP relay + DoH for the browser agent

This directory is task **B1** of `docs/archive/wasm-browser-design.md`.

A browser cannot open raw TCP sockets, send UDP DNS, or send ICMP. A static page
(GitHub Pages included) also has no server-side egress. The browser agent
therefore needs three separate pieces:

| Piece | Where it runs | What it does |
|---|---|---|
| this relay (`relay-server.mjs`) | a real host you deploy (node / Deno / Cloudflare Worker) | tunnels opaque bytes between one WebSocket and one TCP connection, and answers `/icmp` by running the host's real `ping` |
| DoH (`doh.mjs`) | the browser page itself | resolves A/AAAA over `fetch()` to Cloudflare DoH, no UDP 53 |
| `client.mjs` | node only | wraps the relay WebSocket as a `stream.Duplex` for `tls.connect({socket})` |

**GitHub Pages can host the static page, but not the relay.** The page must be
served over HTTPS, so the relay URL must be `wss://` (browsers block mixed
content). The relay never terminates TLS: on port 443 it only forwards TLS
ciphertext and never sees the HTTP body or API key.

## Files

- `relay-server.mjs` — dependency-free node WebSocket server (RFC 6455
  handshake/framing implemented locally) that bridges `/connect` to
  `net.connect` and answers `/icmp` by spawning the host `ping`. Supports
  multiple concurrent tunnels, close/error cleanup, optional `RELAY_PROXY` HTTP
  CONNECT egress and an `Origin` allowlist.
- `netutil.mjs` — node-only TCP/CONNECT/HTTPS helpers shared by the server and
  the node DoH fallback.
- `doh.mjs` — browser/node DoH JSON resolver. `resolveHost()` returns one
  A/AAAA; `resolveAll()` returns both; CORS-friendly, no node imports at load
  time.
- `client.mjs` — WebSocket → `stream.Duplex` and `tunnelUrl()` helper for node
  `tls.connect({ socket })`. Browsers use `WebSocket` directly.
- `check.mjs` — acceptance: local echo through the relay (raw browser-style
  WebSocket + two concurrent Duplex clients), DoH resolution, and a real TLS
  handshake + HTTP GET to `opencode.ai:443` through the relay.
- `check-icmp.mjs` — acceptance for `/icmp`: a real loopback probe, concurrent
  sockets, honest `ok:false` for unreachable/missing/no-RTT ping, host
  validation before the upgrade, the `1002` protocol close, and the browser net
  worker's `CMD.ICMP` path through the real command SAB (including the
  synthetic echo-reply packet). Fully local: no external egress.
- `PROTOCOL.md` — wire contract (TCP tunnel + ICMP endpoint) and the browser-side
  interface.
- `README.md` — this file.

## Quick start

```sh
# terminal 1: relay on a random-free local port
node tools/ws-relay/relay-server.mjs --port 8787 --host 127.0.0.1

curl -s http://127.0.0.1:8787/healthz          # {"ok":true,...}

# DoH directly in node (uses fetch; proxy env is optional)
node tools/ws-relay/doh.mjs opencode.ai A
node tools/ws-relay/doh.mjs opencode.ai --all

# full acceptance; local proxy needed only if direct HTTPS egress is blocked
RELAY_PROXY=http://localhost:2334 make check-relay

# ICMP acceptance: local only, no external egress needed
node tools/ws-relay/check-icmp.mjs
```

`make check-relay` prints the echo round-trips, the resolved DoH IP, the peer
certificate subject CN + HTTP status, and ends with the single line:

```
relay-ok
```

If external egress is unavailable it prints `SKIP: no egress (...)` and still
exits 0 after the local echo/DoH checks pass. If DoH itself cannot run, the
check fails (DoH is mandatory for the browser build).

`node tools/ws-relay/check-icmp.mjs` ends with:

```
PASS: ws-relay icmp echo
```

It starts its own relay on a random loopback port and probes `127.0.0.1` with
the host's real `ping`; the only prerequisites are a `ping` binary and working
loopback ICMP.

## ICMP (`/icmp`)

A browser cannot create an ICMP socket, so `ping` in the wasm guest is served by
a separate WebSocket endpoint:

```
wss://<relay>/icmp?host=<ipv4-or-hostname>
```

- The client sends one JSON text frame per echo attempt
  (`{"type":"echo","id","seq","timeoutMs","payload":"<base64>"}`) and gets one
  JSON reply (`{"type":"reply","ok":true,"rttMs","ttl","src","payload"}`).
- The relay runs `ping -n -4 -c 1 -W <s> -w <s+1> <host>` as an argv array
  (**never** through a shell), parses the real `time=`/`ttl=` from stdout, and
  caps concurrency (`RELAY_PING_CONCURRENCY`) and per-probe time
  (`RELAY_PING_TIMEOUT_MS`).
- **The echo reply packet is synthetic.** Only `rttMs`, `ttl` and `src` are
  measurements; the browser builds the type-0 reply the guest reads.
- If `ping` is missing, its output has no real `time=`, the host has no ICMP
  egress, or the relay is too busy, the reply is `ok:false` with a `code`. The
  relay **never** falls back to a TCP connect, never reports a fabricated RTT,
  and never invents an echo reply. An undeployed `/icmp` surfaces in the guest
  as `EOPNOTSUPP` / "ICMP relay unavailable".
- The relay host needs IPv4 ICMP egress and a usable `ping`; both are deployment
  prerequisites, not something the page can work around.

Exact frame schemas, `code` values and errno mapping: `PROTOCOL.md`.


## Server configuration

```text
usage: node tools/ws-relay/relay-server.mjs [--port 8787] [--host 0.0.0.0]
       [--proxy http://localhost:2334] [--origins https://site.example]
       [--ping /usr/bin/ping] [--ping-concurrency 4] [--ping-timeout 4000]
```

| env / flag | default | meaning |
|---|---|---|
| `RELAY_PORT` / `--port` | `8787` | listen port |
| `RELAY_HOST` / `--host` | `0.0.0.0` | listen address |
| `RELAY_PROXY` / `--proxy` | unset | HTTP CONNECT proxy for upstream TCP; loopback targets bypass it. Explicitly empty disables all proxy env fallback. `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` are fallback sources when `RELAY_PROXY` is absent. `/icmp` never uses it: ping runs on the relay host. |
| `RELAY_ORIGINS` / `--origins` | unset = allow all | comma-separated browser `Origin` allowlist (`*` allowed) for `/connect` **and** `/icmp`. No `Origin` = allowed (server clients). |
| `RELAY_MAX_FRAME` / `--max-frame` | `4194304` | max data-frame payload; bigger frames close with `1009` (applies to `/connect` and `/icmp` messages) |
| `RELAY_CONNECT_TIMEOUT_MS` / `--connect-timeout` | `15000` | upstream TCP connect timeout |
| `RELAY_PING_BIN` / `--ping` | `ping` (PATH) | binary the `/icmp` endpoint runs; point it at iputils/busybox ping, or at nothing to disable real probes (every echo then answers `ok:false, code=ping-missing`) |
| `RELAY_PING_CONCURRENCY` / `--ping-concurrency` | `4` | max concurrent `ping` children process-wide; excess attempts get `ok:false, code=busy` |
| `RELAY_PING_TIMEOUT_MS` / `--ping-timeout` | `4000` | per-probe budget (also the cap applied to a client `timeoutMs`, hard max 30000) |
| `RELAY_TRACE=1` / `--trace` | off | log open/close/errors and each `/icmp` probe result (no payload contents) |

`GET /healthz` returns `{"ok":true,"service":"c6os-ws-relay","icmp":{...}}`;
`GET /connect` returns a 400 with the correct usage, `GET /icmp` a 400 "expected
a WebSocket upgrade", and any other path a small 404.

## Deployment

### Any node host (reference implementation)

Run the process behind a TLS terminator; browsers on an HTTPS page need `wss`.
Minimal nginx front:

```nginx
server {
  listen 443 ssl http2;
  server_name relay.example.com;
  # ssl_certificate ...; ssl_certificate_key ...;

  location /connect {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
  }
  # /icmp is a WebSocket endpoint like /connect, with a short idle timeout
  # because a probe answers in milliseconds.
  location /icmp {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 10m;
    proxy_send_timeout 10m;
  }
  location /healthz { proxy_pass http://127.0.0.1:8787; }
}
```

Then use `wss://relay.example.com/connect?host=...&port=...` and
`wss://relay.example.com/icmp?host=...`. Configure the host firewall so the
relay process is only reachable from the reverse proxy. Note that an
unauthenticated relay is an open TCP egress *and* an open ICMP probe; put
auth/rate limits in the reverse proxy, or keep `RELAY_ORIGINS` narrow. The relay
host also needs IPv4 ICMP egress and a usable `ping`.

**`/icmp` is a protocol extension: an existing deployment must be upgraded and
its vhost extended before the page can ping.** Until then the endpoint answers
404 and the guest must report `ICMP relay unavailable` (`EOPNOTSUPP`) rather
than a fake reply.

### Reference deployment (Shenzhen host, 2026-11-30)

A working instance is deployed next to the old c6sim gateway; the two are not
interchangeable (c6sim's `wss://wss.ersunfu.cn/ws` speaks SLIP, this relay
speaks raw TCP bytes):

- Page setting / relay base: `wss://relay.ersunfu.cn/<TOKEN>` (the page appends
  `/connect?host=...&port=...`).
- Health: `https://relay.ersunfu.cn/<TOKEN>/health`.
- Native client: `wss://relay.ersunfu.cn/<TOKEN>/connect?host=...&port=...`.
- Backend: static Node 22 under `/opt/uya-relay/`, systemd `uya-relay.service`
  (DynamicUser, listens on `127.0.0.1:8795`); nginx vhost
  `/etc/nginx/conf.d/relay.ersunfu.cn.conf` terminates TLS with the existing
  `*.ersunfu.cn` wildcard certificate, forwards only the token-scoped
  `/connect` location, enforces an Origin allowlist for browsers and limits
  each IP to 4 concurrent tunnels.
- The token is a 128-bit random path segment; keep it in browser localStorage /
  the page settings, never in the repository. Rotate it by replacing the path
  in the nginx vhost and reloading nginx.

Verified from a normal client: WSS → TCP → TLS (`CN=opencode.ai`) →
`HTTP/1.1 200`; allowed Origin handshake returns `101`, non-allowlisted
Origin returns `403`.

### Per-IP concurrency / request limits (Shenzhen deployment)

The deployed vhost is server-side configuration, not repository code:
`/etc/nginx/conf.d/relay.ersunfu.cn.conf` on `sz.ersunfu.cn`. It limits each
client IP (`$binary_remote_addr`) with two zones:

| zone | locations | limit |
|---|---|---|
| `uya_relay_conn` (10m) | `<token>/connect` | 4 concurrent connections |
| | `/public/connect` | 8 concurrent connections |
| | `/public/icmp` | 8 concurrent connections |
| `uya_relay_req` (10m, `rate=2r/s`) | `/public/connect`, `/public/icmp` | `burst=5 nodelay` |

Measured 2026-12-05 from one egress IP (all sockets held open, handshakes
spaced ~600 ms): 8 tunnels to `/public/connect` → `101`, the 9th → nginx `503`
with `limiting connections by zone "uya_relay_conn"` in
`/var/log/nginx/uya-relay.error.log`; the same for `/public/icmp`. Ten
immediate handshakes gave `6 × 101 + 4 × 503` with
`limiting requests, excess: ~6 by zone "uya_relay_req"`.

Things the numbers do not say by themselves:

- **All three locations share one per-IP counter.** The token limit of 4 and
  the public limit of 8 are not independent: 4 token tunnels plus 4 public
  tunnels already reach 8, and `/public/icmp` competes with `/public/connect`
  for the same slots.
- **Rejections are nginx's default HTML `503`** (no `limit_*_status`
  override), which a browser's `WebSocket` surface turns into a generic error;
  the guest's `wget` reports it as `EHOSTUNREACH`. The page cannot distinguish
  "too many connections from this IP" from "host unreachable" — the error log
  is the only place that says which zone fired.
- **Burst behaviour**: `burst=5 nodelay` at 2 r/s admits roughly six
  handshakes immediately, then 503s until the queue drains; sequential
  connects that each close first stay inside the burst.
- **`GET /public/health` carries neither limit** and must stay reachable, so
  probes never 503 while a client is at its connection cap.
- A relay behind a NAT shares one counter for everyone behind that NAT: that
  is why the public limits are 8 rather than 2 (see the `qq.com` incident in
  `docs/archive/wasm-alpine-network-tools-plan.md`) — do not tighten them without
  re-running the live `curl https://qq.com` check.

Re-verify after any change (keep the sockets open): 8 spaced handshakes with
`Origin: https://c6lang.github.io` to
`/public/connect?host=example.com&port=80` must return `101` and the 9th `503`,
with the `limiting connections by zone` line in the error log; repeat for
`/public/icmp?host=127.0.0.1`. Changing the values means editing the vhost,
`nginx -t`, then `systemctl reload nginx`.

### Deno Deploy / Deno host

Deno can implement the same contract with `Deno.serve` + `Deno.upgradeWebSocket`
and `Deno.connect({ hostname, port })`; the framing/close rules are exactly
those in `PROTOCOL.md`. `netutil.mjs`/`relay-server.mjs` themselves use node
APIs and are not directly runnable on Deno.

### Cloudflare Worker

Workers cannot run `relay-server.mjs` as-is. A Worker port needs
`import { connect } from 'cloudflare:sockets'` (raw TCP is only available on
paid Workers plans) plus a Durable Object / WebSocket Hibernation handler that
owns the socket and bridges it to `WebSocketPair`. Keep the same URL contract,
binary-frame semantics and close codes from `PROTOCOL.md`. Worker CPU/time and
subrequest limits apply; long-lived tunnels should use the paid plan.

### GitHub Pages

Pages is static hosting only. Deploy `web/` (B0/B2/B4) to Pages and point its
configured relay URL at a separately deployed `wss://` relay. Without that
separate service the page has no external TCP egress. DoH is fetched by the
browser directly from `cloudflare-dns.com`/`1.1.1.1` (both send
`Access-Control-Allow-Origin: *`), so it does need normal browser internet
access but no relay.

## DoH notes

`doh.mjs` uses the JSON API:

```
GET https://cloudflare-dns.com/dns-query?name=<name>&type=A
Accept: application/dns-json
```

- Returns `{ address, type, answers, endpoint, transport }`; IP literals and
  `localhost` are returned without a network query.
- Tries `cloudflare-dns.com` first, then `1.1.1.1`.
- In node, if a proxy is configured and direct `fetch()` is blocked, it falls
  back to an HTTPS-over-CONNECT GET (`netutil.mjs`). In the browser it just uses
  the page's normal `fetch`.
- Only ASCII/punycode names are accepted; pass Unicode hostnames already
  converted to punycode.
- The B2 browser host should call `resolveHost(host, { family: 4 })` (or
  `resolveAll`) and write the returned address into its DNS socket response.
  It should still pass the original hostname in the relay URL so TLS SNI and
  certificate verification use the name.

## Security boundary

- TLS to `:443` is end-to-end between the browser's TLS implementation and the
  destination. The relay sees only ciphertext; it has no key material and no
  TLS termination.
- Plain `:80`/other protocols are plaintext to the relay. Prefer TLS.
- Do not put an API key in the relay URL or Relay logs. B2 keeps it in page
  memory/localStorage only and sends it through the TLS tunnel.
- The relay sees destination host/port, byte counts and timing. Treat the relay
  operator as part of your trust boundary.