# WebSocket ↔ TCP relay protocol (v1)

The relay is a **transparent byte tunnel**. It opens one TCP connection for each
WebSocket and forwards payloads in both directions. It does **not** terminate
TLS, parse HTTP, or resolve DNS for the browser; the browser's TLS/DNS stack
stays end-to-end.

A second endpoint, `/icmp`, exists because a browser cannot open an ICMP
socket: it runs the relay host's real `ping` and reports the measured RTT/TTL.
It is **not** a byte tunnel and never falls back to TCP. See
[`/icmp`](#icmp-measured-rtt--synthetic-echo-reply).

## Endpoint (`/connect`)

```
ws://<relay-host>:<port>/connect?host=<tcp-host>&port=<tcp-port>
wss://<relay-host>/connect?host=<tcp-host>&port=<tcp-port>   (deployed behind TLS)
```

- `host`: hostname, IPv4 literal, or IPv6 literal. IPv6 may be encoded raw
  (`host=::1`) or bracketed (`host=%5B::1%5D`); percent-encode it in the query
  string. The relay resolves hostnames with the system resolver of the relay
  host, not DoH. The browser can use `doh.mjs` for the DNS answer it needs; the
  `host` parameter remains a name so TLS SNI/verification works on the client.
- `port`: decimal 1..65535.
- Wrong path, missing/invalid parameters, or a malformed upgrade → HTTP `400`
  (or `404` for a wrong path) and the socket is closed **before** the WebSocket
  handshake.
- Upstream TCP connect failure → HTTP `502` before the WebSocket handshake.
- Optional `RELAY_ORIGINS` allowlist → HTTP `403` for a non-listed browser
  `Origin`. Clients that do not send `Origin` are allowed (server-to-server).
- `Sec-WebSocket-Protocol` is not used. Extensions are not negotiated
  (`permessage-deflate` offered by the client is ignored), so frames are never
  compressed.
- The HTTP `101` response is sent **only after** the upstream TCP connection is
  established. Browser `onopen` therefore means "TCP connected", not just
  "relay reachable".

## Frames

- Canonical transport: **binary frames**. The payload is an opaque byte slice
  of the TCP stream.
- One TCP chunk is sent as one binary frame, but this is not a message
  protocol: WebSocket fragmentation, Nagle/coalescing, TLS record sizes and
  proxies may split or merge bytes. Treat the tunnel as a stream, not as
  records.
- There is no length prefix, encoding, or TLS inside a frame.
- Fragmented binary messages and continuation frames are forwarded in order.
  Interleaved ping/pong/close control frames are handled by the relay.
- Text frames are also accepted by this implementation and tunneled as their
  UTF-8 bytes (debugging convenience). New clients should send `ArrayBuffer` /
  typed arrays only.
- Control frames are limited to 125 bytes by RFC 6455. Data frames larger than
  `RELAY_MAX_FRAME` (default 4 MiB) are rejected with close code `1009`.
- Client frames must be masked, as required by RFC 6455; an unmasked client
  frame closes with `1002`.

## Close semantics

| Event | Relay behaviour |
|---|---|
| client sends close | sends FIN to upstream TCP, echoes a close frame with the same/validated code, then closes |
| upstream TCP FIN | sends close `1000` on the WebSocket after flushing pending data, then closes |
| upstream TCP error | sends close `1011` with a short error code text, closes |
| WebSocket close/error | closes/destroys the upstream TCP socket |
| protocol violation | close `1002` (bad frame/continuation), `1003` not used, `1009` too large |
| relay killed / network drop | browser sees abnormal close `1006`; reconnect and reopen the TCP target |

A close code received from the client is validated. `1005`/`1006` are never
sent on the wire; an empty close frame is treated as `1000`.

## Browser client sketch

No library and no wasm are needed:

```js
const ws = new WebSocket(
  `wss://relay.example.com/connect?host=${encodeURIComponent(host)}&port=${port}`
);
ws.binaryType = 'arraybuffer';

ws.onopen = () => {
  // TCP is connected; send TLS ClientHello bytes from the in-browser TLS stack.
  ws.send(new Uint8Array([0x16, 0x03, 0x01 /* ... */]));
};

ws.onmessage = event => {
  if (event.data instanceof ArrayBuffer) {
    consumeTcpBytes(new Uint8Array(event.data));
  } else {
    throw new Error('relay sent a non-binary frame');
  }
};

ws.onclose = event => {
  // event.code === 1000: upstream FIN
  // event.code === 1011: upstream error
  // event.code === 1006: transport lost
};
```

Rules for a browser-side adapter:

1. One `WebSocket` per TCP socket. Do not try to multiplex several TCP
   connections on one relay WebSocket.
2. `readyState === WebSocket.OPEN` is the only time `send()` is valid.
3. There is no per-write acknowledgement. The relay's WebSocket backpressure is
   transparent; if the application needs flow control, track bytes in flight.
4. DNS is separate: resolve names with DoH (`doh.mjs` / `fetch`) and use the
   resolved IP only for the DNS wire response. Keep the hostname for TLS SNI
   and certificate checks; the relay connects to `host:port` itself.
5. GitHub Pages can serve this JavaScript, but it cannot host the relay. A
   `https://` page must use `wss://`; mixed `ws://` is blocked by browsers.

## `/icmp`: measured RTT + synthetic echo reply

### Endpoint

```
ws://<relay-host>:<port>/icmp?host=<ipv4-or-hostname>
wss://<relay-host>/icmp?host=<ipv4-or-hostname>   (deployed behind TLS)
```

- `host`: IPv4 literal or hostname. IPv6 is **not** supported (no ICMPv6).
- Same rules as `/connect` for the upgrade: `GET` + `Upgrade: websocket` +
  `Sec-WebSocket-Version: 13` + a valid `Sec-WebSocket-Key`; the `RELAY_ORIGINS`
  allowlist applies (`403` for a non-listed browser `Origin`); the
  `RELAY_MAX_FRAME` limit applies to every frame.
- A missing host, an over-long host, and any host that is neither an IPv4
  literal nor a plain hostname (including a leading `-`) → HTTP `400` **before**
  the 101. The relay closes the socket; the browser sees no open event.
- Any other path → HTTP `404`. A plain `GET /icmp?...` (no upgrade) → HTTP `400`
  with `expected a WebSocket upgrade`, which is how a client tells "the endpoint
  is not deployed" from "the request was wrong".
- `RELAY_PING_BIN` must point at a real ping binary on the relay host. The relay
  spawns it as an **argv array** (never a shell) once per echo attempt:
  `ping -n -4 -c 1 -W <ceil(timeoutMs/1000)> -w <ceil(timeoutMs/1000)+1> <host>`.

### Frames

One JSON **text** frame per echo attempt. The client sends:

```json
{"type":"echo","id":4660,"seq":7,"timeoutMs":1500,"payload":"YzZvcy1waW5n"}
```

| field | type | meaning |
|---|---|---|
| `type` | string | must be `"echo"` |
| `id` | u16 | ICMP header id (0..65535), echoed back for correlation |
| `seq` | u16 | ICMP header sequence (0..65535), echoed back |
| `timeoutMs` | int | requested probe budget; clamped to `[100, min(RELAY_PING_TIMEOUT_MS, 30000)]` |
| `payload` | string | base64 of the ICMP data area (≤ 2048 bytes decoded); echoed back unchanged |

The relay answers exactly one JSON text frame per attempt:

```json
{"type":"reply","ok":true,"id":4660,"seq":7,"rttMs":0.042,"ttl":64,
 "src":"127.0.0.1","payload":"YzZvcy1waW5n"}
```

```json
{"type":"reply","ok":false,"id":4660,"seq":7,"code":"ping-missing",
 "error":"cannot run ping (/nonexistent/ping): ENOENT"}
```

| field | meaning |
|---|---|
| `id` / `seq` | copied from the request (absent only when the frame could not be parsed) |
| `rttMs` | `time=` value parsed from the **real** ping stdout, non-negative number |
| `ttl` | `ttl=` value parsed from the real ping stdout, 1..255 |
| `src` | `bytes from <addr>` from the real ping stdout, else the requested host |
| `payload` | the request's `payload`, byte-identical |
| `code` | failure classifier (see below), present only with `ok:false` |

### Honesty rules (no fabricated ICMP)

- `ok:true` is emitted **only** when ping's stdout contained both a real
  `time=<n> ms` and a real `ttl=<n>`. Output without a `time=` (unreachable
  target, "time&lt;1ms", silence) is `ok:false` with `code:"no-answer"`.
- A missing/unusable ping binary is `ok:false` with `code:"ping-missing"`. The
  relay never retries over TCP, never pings via a TCP connect, and never
  invents an echo reply.
- The ICMP echo **reply packet** the browser hands to a guest is
  **synthetic**: the relay returns measurements only, and the browser builds an
  echo reply (type 0, code 0, checksum, id, seq, payload) from the request. Only
  `rttMs`, `ttl` and `src` are real measurements. A guest-visible `ping` is
  therefore "real RTT measured by the relay host, locally synthesised reply
  packet" — say that much and no more.
- The relay host must have IPv4 ICMP egress. A relay behind a network that drops
  ICMP answers `ok:false` (`no-answer`/`timeout`); it does not substitute TCP.

Failure `code` values:

| code | meaning | browser errno |
|---|---|---|
| `ping-missing` | `RELAY_PING_BIN` is absent/not executable | `EOPNOTSUPP` |
| `no-answer` | ping ran but produced no real `time=` | `EHOSTUNREACH` |
| `timeout` | the probe exceeded its budget (child killed) | `ETIMEDOUT` |
| `busy` | one probe already in flight on this socket, or the relay hit `RELAY_PING_CONCURRENCY` | `EAGAIN` |
| `protocol` | malformed JSON/frame/field; the relay closes `1002` after the reply | `EOPNOTSUPP` |
| `internal` | unexpected relay-side failure | `EIO` |

### Flow control and lifetime

- **One in-flight echo per socket.** A frame that arrives while a probe is
  running is answered immediately with `ok:false, code:"busy"`; it is not
  queued. A client that wants several probes sends them sequentially, or opens
  several sockets (the browser net worker keeps one socket per target host).
- Process-wide cap: `RELAY_PING_CONCURRENCY` (default 4) concurrent ping
  children. Beyond that, attempts get `code:"busy"`.
- Every child is killed on socket close, on `1002`/`1009`, and when its own
  budget expires, so a dropped browser tab cannot leak a `ping` process.
- Client close / ping / pong frames follow the same rules as `/connect`. A
  malformed frame, unknown `type`, out-of-range `id`/`seq`, non-base64 or
  oversized `payload` → `ok:false, code:"protocol"` then close `1002`
  (`1009` for an oversized message). The socket stays open after a *failed
  probe* so `ping -c 4` costs one WebSocket, not four.

### Browser client sketch

```js
const ws = new WebSocket(`wss://relay.example.com/icmp?host=${encodeURIComponent(host)}`);
ws.onopen = () => ws.send(JSON.stringify({
  type: 'echo', id: 0x1234, seq: 1, timeoutMs: 2000, payload: btoa(String.fromCharCode(...icmpPayload)),
}));
ws.onmessage = event => {
  const reply = JSON.parse(event.data);
  if (!reply.ok) throw new Error(`no ICMP: ${reply.code}: ${reply.error}`);
  // Only these three are measurements; the echo reply packet is synthetic.
  const { rttMs, ttl, src } = reply;
};
ws.onclose = event => {
  // 1006 before open: /icmp is not deployed on that relay (or the upgrade was
  // blocked). Report "ICMP relay unavailable" — never fall back to TCP.
};
```

### Browser-side interface (`net-bridge.mjs` → `linux-host.mjs`)

`net.icmpEcho(hostString, packetUint8Array, timeoutMs)` is synchronous (SAB RPC
to `net-worker.js`, command `ICMP = 11`) and returns:

```js
{ rttMs: number, ttl: number, src: string,
  packet: Uint8Array,       // ICMP echo reply message: type 0, code 0,
                            // checksum, id, seq, then the request's payload
  ipPacket: Uint8Array }    // same reply behind a synthetic 20-byte IPv4 header
```

- The request `packet` may be an ICMP echo request message or a whole IPv4
  packet with `IPPROTO_ICMP`; an IPv4 header is stripped, and the ICMP id/seq
  and data area are preserved in the reply.
- `packet`/`ipPacket` are the *synthetic* reply described above. Consumers that
  read a raw ICMP socket can use `ipPacket`; consumers that only need the ICMP
  message use `packet`. The IPv4 header's destination is the guest's virtual
  loopback (this image has no other local address), and it is bookkeeping only.
- On failure it **throws** `Error` with `syserrno` set to the negative errno in
  the table above (`-EOPNOTSUPP` when `/icmp` is unavailable), which
  `linux-host.mjs` turns into the guest's `errno` and error text.

### Guest `AF_INET/SOCK_RAW/IPPROTO_ICMP` sockets

Both browser hosts expose ping's raw socket on top of the same `/icmp`
endpoint; nothing else is emulated.

- **wasm32 page** (`tools/wasm-linux/linux-host.mjs`): `socket(2,3,1)` returns
  an `icmp` descriptor. `sendto` calls `net.icmpEcho()` synchronously and queues
  the reply; `recvfrom` returns the synthetic IPv4+ICMP bytes; with no
  `net.icmpEcho` the `socket()` itself fails with `-EOPNOTSUPP`.
- **x64 c6os-wasm page** (`web/x64-alpine/web/net-host.mjs` +
  `net-worker.js`): `net-host.open()` accepts only
  `AF_INET + SOCK_RAW + IPPROTO_ICMP` (`-EOPNOTSUPP` without `icmpEcho`,
  `-EPROTONOSUPPORT` for any other raw protocol). The worker's `SOCKET` command
  creates a `kind:'icmp'` socket; `SENDTO` carries the guest's echo request and
  performs one probe (`icmpEcho`, bounded budget), `RECV`/`RECVFROM` dequeue
  the reply with `-EAGAIN` when none is pending, `POLL` reports `POLLIN` only
  with a queued reply, and `CLOSE` drops the socket (and the host's `/icmp`
  WebSocket when no other socket uses it). A closed fd answers `-ENOTSOCK`.
- The raw socket reports the bytes the caller sent from `sendto`, and the
  reply bytes a raw reader gets are the *synthetic* IPv4+ICMP packet described
  above; only `rttMs`/`ttl`/`src` are measurements.
- One probe per `sendto` and no timer: probes 2..N of `ping -c N` would need
  `setitimer`/SIGALRM in the guest runtime, which is a separate feature.
  Relay-side failures arrive as the guest's `errno` (`-EOPNOTSUPP`,
  `-EHOSTUNREACH`, `-ETIMEDOUT`, `-EAGAIN`); no packet is ever invented.

## What the relay can see

- For `port=443`, it sees a TLS byte stream (ciphertext). It cannot read HTTP
  or API keys, and it does not hold any certificate or private key for the
  destination.
- For `port=80` or other plaintext protocols, it sees plaintext. Use TLS for
  anything sensitive.
- The relay sees the requested destination host/port and traffic timing/size.
  Whoever operates it can log or block those, so deploy it somewhere trusted
  and restrict origins where possible.
- For `/icmp`, the relay runs `ping` as its own OS user, so it sees the target
  host, the measured RTT/TTL and the base64 payload you send. The relay host
  must allow ICMP egress, and an unprivileged ping or a ping without
  `CAP_NET_RAW` may fail — which surfaces as `ok:false`, never as a fake reply.