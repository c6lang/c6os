#!/usr/bin/env node
// WebSocket <-> TCP byte relay.
//
// A client opens ws://relay/connect?host=<tcp-host>&port=<tcp-port>; the relay
// opens a plain TCP connection (optionally through RELAY_PROXY / an HTTP
// CONNECT proxy) and after the 101 response forwards every binary WebSocket
// frame payload to TCP and every TCP chunk back as one binary frame.
//
// TLS is never terminated here: for port 443 the relay only sees ciphertext.
//
// Run: node tools/ws-relay/relay-server.mjs --port 8787
// Env: RELAY_PORT, RELAY_HOST, RELAY_PROXY, RELAY_ORIGINS, RELAY_MAX_FRAME,
//      RELAY_CONNECT_TIMEOUT_MS, RELAY_TRACE
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { connectTcp, proxyFromEnv, redactProxy } from './netutil.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP = Object.freeze({
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}

function sendHttpError(socket, status, message) {
  try {
    const body = JSON.stringify({ error: message });
    socket.end(
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n' +
      '\r\n' + body,
    );
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return payload.length ? Buffer.concat([header, payload]) : header;
}

function closePayload(code, reason = '') {
  const text = Buffer.from(String(reason), 'utf8').subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

function validCloseCode(code) {
  if (code < 1000 || code > 4999) return false;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return false;
  if (code >= 1016 && code <= 2999) return false;
  return true;
}

class FrameError extends Error {
  constructor(closeCode, message) {
    super(message);
    this.wsCloseCode = closeCode;
  }
}

// Incremental RFC 6455 frame parser.  Client frames must be masked; only
// binary/text/continuation and control frames are accepted.  Payloads are
// forwarded as soon as a complete frame is available, so message boundaries
// are irrelevant for a byte tunnel.
class FrameParser {
  constructor(onFrame, maxFrame) {
    this.onFrame = onFrame;
    this.maxFrame = maxFrame;
    this.parts = [];
    this.length = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.parts.push(chunk);
    this.length += chunk.length;
    this.drain();
  }

  // Copy the first n bytes without consuming them.
  peek(n) {
    if (this.length < n) return null;
    const first = this.parts[0];
    if (first.length >= n) return first.subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    for (const part of this.parts) {
      const take = Math.min(part.length, n - offset);
      part.copy(out, offset, 0, take);
      offset += take;
      if (offset === n) break;
    }
    return out;
  }

  // Consume exactly n bytes.
  take(n) {
    this.length -= n;
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const part = this.parts[0];
      const take = Math.min(part.length, n - offset);
      part.copy(out, offset, 0, take);
      offset += take;
      if (take === part.length) this.parts.shift();
      else this.parts[0] = part.subarray(take);
    }
    return out;
  }

  drain() {
    for (;;) {
      if (this.length < 2) return;
      const head = this.peek(2);
      const b0 = head[0];
      const b1 = head[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let headerLength = 2;

      if (length === 126) {
        if (this.length < 4) return;
        const h = this.peek(4);
        length = h.readUInt16BE(2);
        headerLength = 4;
      } else if (length === 127) {
        if (this.length < 10) return;
        const h = this.peek(10);
        const big = h.readBigUInt64BE(2);
        if (big > BigInt(this.maxFrame)) throw new FrameError(1009, 'frame too large');
        length = Number(big);
        headerLength = 10;
      }

      if (rsv !== 0) throw new FrameError(1002, 'RSV bits set (extensions are not negotiated)');
      if (!masked) throw new FrameError(1002, 'client frames must be masked');
      if (opcode >= 0x8 && (!fin || length > 125)) {
        throw new FrameError(1002, 'invalid control frame');
      }
      if (opcode > 0xa || (opcode > 0x2 && opcode < 0x8)) {
        throw new FrameError(1002, 'unsupported opcode ' + opcode);
      }
      if (length > this.maxFrame) throw new FrameError(1009, 'frame too large');
      if (this.length < headerLength + 4 + length) return;

      const header = this.take(headerLength + 4);
      const mask = header.subarray(headerLength, headerLength + 4);
      const payload = this.take(length);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.onFrame({ fin, opcode, payload });
    }
  }
}

function wireRelay(tcp, ws, head, options) {
  let closeSent = false;
  let tornDown = false;
  let inDataMessage = false;
  let teardownTimer = null;

  const parser = new FrameParser(frame => onFrame(frame), options.maxFrame);

  function trace(message) {
    if (options.trace) console.log('[relay] ' + message);
  }

  function teardown() {
    if (tornDown) return;
    tornDown = true;
    if (teardownTimer) clearTimeout(teardownTimer);
    teardownTimer = null;
    try { tcp.destroy(); } catch { /* ignore */ }
    try { ws.destroy(); } catch { /* ignore */ }
  }

  function scheduleTeardown() {
    if (teardownTimer) return;
    teardownTimer = setTimeout(teardown, 1000);
    teardownTimer.unref();
  }

  function sendFrame(opcode, payload) {
    if (closeSent || ws.destroyed) return;
    const ok = ws.write(encodeFrame(opcode, payload));
    if (!ok) tcp.pause();
  }

  function sendClose(code, reason = '') {
    if (closeSent || ws.destroyed) return;
    closeSent = true;
    try {
      ws.end(encodeFrame(OP.CLOSE, closePayload(code, reason)));
    } catch {
      ws.destroy();
      return;
    }
    scheduleTeardown();
  }

  function protocolError(code, message) {
    trace('protocol error ' + code + ': ' + message);
    sendClose(code, message);
    try { tcp.destroy(); } catch { /* ignore */ }
  }

  function writeTcp(payload) {
    if (tornDown || closeSent || payload.length === 0) return;
    if (!tcp.write(payload)) ws.pause();
  }

  function onFrame({ fin, opcode, payload }) {
    if (opcode === OP.CLOSE) {
      if (payload.length === 1) { protocolError(1002, 'invalid close frame'); return; }
      let code = 1000;
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!validCloseCode(code)) { protocolError(1002, 'invalid close code'); return; }
      }
      trace('client close code=' + code);
      try { tcp.end(); } catch { /* ignore */ }
      sendClose(code === 1006 ? 1000 : code);
      return;
    }
    if (opcode === OP.PING) { sendFrame(OP.PONG, payload); return; }
    if (opcode === OP.PONG) return;

    if (opcode === OP.TEXT || opcode === OP.BINARY) {
      if (inDataMessage) { protocolError(1002, 'new data frame during fragmented message'); return; }
      inDataMessage = !fin;
      writeTcp(payload);
      return;
    }
    if (opcode === OP.CONT) {
      if (!inDataMessage) { protocolError(1002, 'unexpected continuation frame'); return; }
      writeTcp(payload);
      if (fin) inDataMessage = false;
      return;
    }
    protocolError(1002, 'unexpected opcode ' + opcode);
  }

  ws.on('data', chunk => {
    try {
      parser.push(chunk);
    } catch (e) {
      protocolError(e.wsCloseCode || 1002, e.message || 'frame parse error');
    }
  });
  ws.on('drain', () => {
    if (!tornDown && !closeSent) tcp.resume();
  });
  ws.on('error', err => {
    trace('websocket error: ' + (err && err.message));
    teardown();
  });
  ws.on('close', () => teardown());

  tcp.on('data', chunk => {
    if (tornDown || closeSent || ws.destroyed) return;
    if (!ws.write(encodeFrame(OP.BINARY, chunk))) tcp.pause();
  });
  tcp.on('drain', () => {
    if (!tornDown && !closeSent) ws.resume();
  });
  tcp.on('end', () => {
    trace('upstream EOF');
    sendClose(1000);
  });
  tcp.on('close', () => {
    if (!closeSent) sendClose(1000);
    if (ws.destroyed) teardown();
  });
  tcp.on('error', err => {
    trace('upstream error: ' + (err && (err.code || err.message)));
    sendClose(1011, 'upstream ' + String((err && (err.code || err.message)) || 'error').slice(0, 100));
    try { tcp.destroy(); } catch { /* ignore */ }
  });

  if (head && head.length) {
    try { parser.push(head); } catch (e) { protocolError(e.wsCloseCode || 1002, e.message); }
  }
}

function parseTarget(url) {
  let host = (url.searchParams.get('host') || '').trim();
  const portText = (url.searchParams.get('port') || '').trim();
  if (!host) throw httpError(400, 'missing host parameter');
  if (host.length > 255) throw httpError(400, 'host parameter too long');
  if (/^\[[0-9a-f:.]+\]$/i.test(host)) {
    host = host.slice(1, -1);
  } else if (!/^[a-z0-9._:-]+$/i.test(host)) {
    throw httpError(400, 'host must be a hostname or IP literal');
  }
  if (!/^[0-9]{1,5}$/.test(portText)) throw httpError(400, 'invalid port parameter');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw httpError(400, 'port out of range');
  }
  return { host, port };
}

function normalizeOrigins(value) {
  if (value === undefined || value === null) return [];
  return String(value).split(',').map(s => s.trim()).filter(Boolean);
}

function checkOrigin(origin, allowed) {
  if (allowed.length === 0 || allowed.includes('*')) return;
  // Non-browser clients normally omit Origin; allowed when an allowlist is set
  // so that server-to-server tunnels still work.
  if (!origin) return;
  if (!allowed.includes(origin)) throw httpError(403, 'origin not allowed');
}

function validWebSocketKey(key) {
  if (typeof key !== 'string' || key.length < 16) return false;
  try {
    return Buffer.from(key, 'base64').length === 16;
  } catch {
    return false;
  }
}

async function handleUpgrade(req, socket, head, options) {
  let target;
  let key;
  try {
    if (req.method !== 'GET') throw httpError(405, 'only GET upgrades are supported');
    const url = new URL(req.url || '/', 'http://relay.invalid');
    if (url.pathname !== '/connect') {
      throw httpError(404, 'use /connect?host=<host>&port=<port>');
    }
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      throw httpError(400, 'expected a WebSocket upgrade');
    }
    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      throw httpError(400, 'unsupported WebSocket version');
    }
    key = req.headers['sec-websocket-key'];
    if (!validWebSocketKey(key)) throw httpError(400, 'bad Sec-WebSocket-Key');
    checkOrigin(req.headers.origin, options.origins);
    target = parseTarget(url);
  } catch (e) {
    sendHttpError(socket, e.httpStatus || 400, e.message);
    return;
  }

  let tcp;
  try {
    tcp = await connectTcp({
      host: target.host,
      port: target.port,
      proxy: options.proxy,
      timeoutMs: options.connectTimeoutMs,
    });
  } catch (e) {
    if (options.trace) {
      console.log('[relay] upstream connect failed ' + target.host + ':' + target.port + ': ' +
        (e.code || e.message));
    }
    sendHttpError(socket, 502, 'upstream connect failed: ' + (e.code || e.message));
    return;
  }

  if (socket.destroyed) {
    try { tcp.destroy(); } catch { /* ignore */ }
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  try {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
    );
  } catch {
    try { tcp.destroy(); } catch { /* ignore */ }
    try { socket.destroy(); } catch { /* ignore */ }
    return;
  }

  try { tcp.setNoDelay(true); } catch { /* ignore */ }
  try { socket.setNoDelay(true); } catch { /* ignore */ }
  if (options.trace) {
    console.log('[relay] open ' + target.host + ':' + target.port +
      (options.proxy ? ' via ' + redactProxy(options.proxy) : ' direct'));
  }
  wireRelay(tcp, socket, head, options);
  socket.resume();
  tcp.resume();
}

export function createRelayServer(options = {}) {
  const opts = {
    proxy: options.proxy !== undefined ? options.proxy : proxyFromEnv(),
    origins: normalizeOrigins(options.origins !== undefined ? options.origins : process.env.RELAY_ORIGINS),
    maxFrame: Number.isInteger(options.maxFrame) && options.maxFrame > 0
      ? options.maxFrame : envInt('RELAY_MAX_FRAME', 4 * 1024 * 1024),
    connectTimeoutMs: Number.isInteger(options.connectTimeoutMs) && options.connectTimeoutMs > 0
      ? options.connectTimeoutMs : envInt('RELAY_CONNECT_TIMEOUT_MS', 15000),
    trace: options.trace !== undefined ? Boolean(options.trace) : process.env.RELAY_TRACE === '1',
  };
  if (opts.proxy === undefined) opts.proxy = null;

  const activeSockets = new Set();
  const server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://relay.invalid').pathname; } catch { /* keep / */ }
    if (pathname === '/healthz') {
      const body = JSON.stringify({ ok: true, service: 'c6os-ws-relay' });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    if (pathname === '/connect') {
      const body = JSON.stringify({
        error: 'expected a WebSocket upgrade on /connect?host=<host>&port=<port>',
      });
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      });
      res.end(body);
      return;
    }
    const body = JSON.stringify({ error: 'not found; use /connect?host=..&port=..' });
    res.writeHead(404, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  server.on('connection', socket => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });
  server.on('clientError', (err, socket) => {
    if (socket.writable && !socket.destroyed) sendHttpError(socket, 400, 'bad request');
    else socket.destroy();
    if (opts.trace) console.log('[relay] client error: ' + err.message);
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', err => {
      if (opts.trace) console.log('[relay] socket error: ' + (err && err.message));
    });
    socket.pause();
    handleUpgrade(req, socket, head, opts).catch(err => {
      if (opts.trace) console.log('[relay] upgrade failed: ' + (err && err.stack));
      sendHttpError(socket, 500, 'relay internal error');
    });
  });

  Object.defineProperties(server, {
    relayOptions: { value: opts, enumerable: false },
    activeSockets: { value: activeSockets, enumerable: false },
    destroyRelaySockets: {
      value: () => {
        for (const socket of activeSockets) {
          try { socket.destroy(); } catch { /* ignore */ }
        }
      },
      enumerable: false,
    },
  });
  return server;
}

export async function startRelayServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port === undefined ? 0 : Number(options.port);
  const server = createRelayServer(options);
  await new Promise((resolve, reject) => {
    function onListening() {
      server.removeListener('error', onError);
      resolve();
    }
    function onError(err) {
      server.removeListener('listening', onListening);
      reject(err);
    }
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  const address = server.address();
  const displayHost = address.address.includes(':') ? `[${address.address}]` : address.address;
  return {
    server,
    host: address.address,
    port: address.port,
    url: `ws://${displayHost}:${address.port}`,
    close: () => new Promise(resolve => {
      try { server.close(() => resolve()); } catch { resolve(); return; }
      server.destroyRelaySockets();
    }),
  };
}

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    const m = arg.match(/^--([^=]+)(?:=(.*))?$/);
    if (!m) throw new Error('unknown argument: ' + arg);
    let value = m[2];
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) throw new Error('missing value for --' + m[1]);
    }
    if (m[1] === 'port') value = Number(value);
    else if (m[1] === 'max-frame') value = Number(value);
    else if (m[1] === 'connect-timeout') value = Number(value);
    else if (m[1] === 'trace') value = value !== '0' && value !== 'false';
    out[m[1]] = value;
  }
  return out;
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node tools/ws-relay/relay-server.mjs [--port 8787] [--host 0.0.0.0]');
    console.log('       [--proxy http://localhost:2334] [--origins https://site.example]');
    console.log('env: RELAY_PORT RELAY_HOST RELAY_PROXY RELAY_ORIGINS RELAY_MAX_FRAME');
    console.log('     RELAY_CONNECT_TIMEOUT_MS RELAY_TRACE=1');
    return;
  }
  const host = args.host || process.env.RELAY_HOST || '0.0.0.0';
  const port = args.port || envInt('RELAY_PORT', envInt('PORT', 8787));
  const started = await startRelayServer({
    host,
    port,
    proxy: args.proxy !== undefined ? args.proxy : undefined,
    origins: args.origins,
    maxFrame: args['max-frame'],
    connectTimeoutMs: args['connect-timeout'],
    trace: args.trace,
  });
  console.log(`ws-relay listening on ${started.url}/connect?host=<host>&port=<port>`);
  if (started.server.relayOptions.proxy) {
    console.log('upstream proxy: ' + redactProxy(started.server.relayOptions.proxy));
  }
  if (started.server.relayOptions.origins.length) {
    console.log('allowed origins: ' + started.server.relayOptions.origins.join(', '));
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch(err => {
    console.error('ws-relay: ' + (err && (err.stack || err.message || err)));
    process.exit(1);
  });
}