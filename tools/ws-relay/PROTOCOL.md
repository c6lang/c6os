# WebSocket ↔ TCP relay protocol (v1)

The relay is a **transparent byte tunnel**. It opens one TCP connection for each
WebSocket and forwards payloads in both directions. It does **not** terminate
TLS, parse HTTP, or resolve DNS for the browser; the browser's TLS/DNS stack
stays end-to-end.

## Endpoint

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

## What the relay can see

- For `port=443`, it sees a TLS byte stream (ciphertext). It cannot read HTTP
  or API keys, and it does not hold any certificate or private key for the
  destination.
- For `port=80` or other plaintext protocols, it sees plaintext. Use TLS for
  anything sensitive.
- The relay sees the requested destination host/port and traffic timing/size.
  Whoever operates it can log or block those, so deploy it somewhere trusted
  and restrict origins where possible.