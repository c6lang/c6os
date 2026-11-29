# tools/ws-relay — WebSocket ↔ TCP relay + DoH for the browser agent

This directory is task **B1** of `docs/wasm-browser-design.md`.

A browser cannot open raw TCP sockets or send UDP DNS. A static page (GitHub
Pages included) also has no server-side egress. The browser agent therefore
needs two separate pieces:

| Piece | Where it runs | What it does |
|---|---|---|
| this relay (`relay-server.mjs`) | a real host you deploy (node / Deno / Cloudflare Worker) | tunnels opaque bytes between one WebSocket and one TCP connection |
| DoH (`doh.mjs`) | the browser page itself | resolves A/AAAA over `fetch()` to Cloudflare DoH, no UDP 53 |
| `client.mjs` | node only | wraps the relay WebSocket as a `stream.Duplex` for `tls.connect({socket})` |

**GitHub Pages can host the static page, but not the relay.** The page must be
served over HTTPS, so the relay URL must be `wss://` (browsers block mixed
content). The relay never terminates TLS: on port 443 it only forwards TLS
ciphertext and never sees the HTTP body or API key.

## Files

- `relay-server.mjs` — dependency-free node WebSocket server (RFC 6455
  handshake/framing implemented locally) that bridges `/connect` to
  `net.connect`. Supports multiple concurrent tunnels, close/error cleanup,
  optional `RELAY_PROXY` HTTP CONNECT egress and an `Origin` allowlist.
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
- `PROTOCOL.md` — wire contract and browser-side interface.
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
```

`make check-relay` prints the echo round-trips, the resolved DoH IP, the peer
certificate subject CN + HTTP status, and ends with the single line:

```
relay-ok
```

If external egress is unavailable it prints `SKIP: no egress (...)` and still
exits 0 after the local echo/DoH checks pass. If DoH itself cannot run, the
check fails (DoH is mandatory for the browser build).

## Server configuration

```text
usage: node tools/ws-relay/relay-server.mjs [--port 8787] [--host 0.0.0.0]
       [--proxy http://localhost:2334] [--origins https://site.example]
```

| env / flag | default | meaning |
|---|---|---|
| `RELAY_PORT` / `--port` | `8787` | listen port |
| `RELAY_HOST` / `--host` | `0.0.0.0` | listen address |
| `RELAY_PROXY` / `--proxy` | unset | HTTP CONNECT proxy for upstream TCP; loopback targets bypass it. Explicitly empty disables all proxy env fallback. `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` are fallback sources when `RELAY_PROXY` is absent. |
| `RELAY_ORIGINS` / `--origins` | unset = allow all | comma-separated browser `Origin` allowlist (`*` allowed). No `Origin` = allowed (server clients). |
| `RELAY_MAX_FRAME` / `--max-frame` | `4194304` | max data-frame payload; bigger frames close with `1009` |
| `RELAY_CONNECT_TIMEOUT_MS` / `--connect-timeout` | `15000` | upstream TCP connect timeout |
| `RELAY_TRACE=1` / `--trace` | off | log open/close/errors (no payload contents) |

`GET /healthz` returns `{"ok":true,"service":"c6os-ws-relay"}`; `GET /` returns
a small 404 with the correct `/connect` usage.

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
  location /healthz { proxy_pass http://127.0.0.1:8787; }
}
```

Then use `wss://relay.example.com/connect?host=...&port=...`. Configure the
host firewall so the relay process is only reachable from the reverse proxy.
Note that an unauthenticated relay is an open TCP egress; put auth/rate limits
in the reverse proxy, or keep `RELAY_ORIGINS` narrow.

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