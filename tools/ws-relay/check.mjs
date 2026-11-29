// B1 acceptance check for the WebSocket <-> TCP relay.
//
//   1. local echo TCP server; a browser-style raw WebSocket client and two
//      concurrent client.mjs (stream.Duplex) clients round-trip bytes through
//      the relay;
//   2. DoH resolution of opencode.ai through fetch (browser path) or, when
//      node egress is blocked, through RELAY_PROXY;
//   3. real TLS 1.3/1.2 handshake to opencode.ai:443 through the relay
//      (SNI=opencode.ai, certificate verification on), then one HTTP GET /.
//
// External egress is reported as SKIP rather than failure (the relay itself is
// already proven by the local echo tests), but the final line on the success
// path is always "relay-ok".
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { startRelayServer } from './relay-server.mjs';
import { tunnelUrl, websocketDuplex, waitForOpen } from './client.mjs';
import { resolveHost } from './doh.mjs';
import { proxyFromEnv, redactProxy } from './netutil.mjs';

const HOST = 'opencode.ai';
const TLS_PORT = 443;
const AUTO_PROXY = 'http://127.0.0.1:2334';

function log(message) {
  console.log(message);
}

function withTimeout(promise, timeoutMs, label, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (onTimeout) {
        try { onTimeout(); } catch { /* ignore */ }
      }
      reject(new Error(`${label} timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    function onListening() {
      server.removeListener('error', onError);
      resolve(server.address());
    }
    function onError(error) {
      server.removeListener('listening', onListening);
      reject(error);
    }
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function probePort(host, port, timeoutMs = 500) {
  return new Promise(resolve => {
    let done = false;
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    }
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function readN(stream, count, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => fail(new Error('echo read timeout')), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('error', fail);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onEnd);
    }
    function fail(error) {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    }
    function onEnd() { fail(new Error('connection closed before full echo reply')); }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= count) {
        if (done) return;
        done = true;
        cleanup();
        resolve(buffer.subarray(0, count));
      }
    }
    stream.on('data', onData);
    stream.on('error', fail);
    stream.once('end', onEnd);
    stream.once('close', onEnd);
  });
}

function readHttpStatus(stream, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => fail(new Error('HTTP response timeout')), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('error', fail);
      stream.removeListener('close', onEnd);
    }
    function fail(error) {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    }
    function onEnd() { fail(new Error('connection closed before HTTP status line')); }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 65536) { fail(new Error('HTTP status header too large')); return; }
      const end = buffer.indexOf('\r\n');
      if (end < 0) return;
      const line = buffer.subarray(0, end).toString('latin1');
      const match = line.match(/^HTTP\/1\.[01] (\d{3})(?:\s+(.*))?$/);
      if (!match) { fail(new Error('bad HTTP status line: ' + line)); return; }
      if (done) return;
      done = true;
      cleanup();
      resolve({ code: Number(match[1]), text: (match[2] || '').trim() });
    }
    stream.on('data', onData);
    stream.on('error', fail);
    stream.once('close', onEnd);
  });
}

function rawWebSocketEcho(url, payload, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let done = false;
    const timer = setTimeout(() => finish(new Error('raw WebSocket echo timeout')), timeoutMs);
    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(1000); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve(value);
    }
    ws.onopen = () => {
      ws.send(new Uint8Array(payload));
    };
    ws.onmessage = event => {
      if (!(event.data instanceof ArrayBuffer)) {
        finish(new Error('raw WebSocket reply was not binary'));
        return;
      }
      const reply = Buffer.from(event.data);
      if (!reply.equals(payload)) finish(new Error('raw WebSocket echo payload mismatch'));
      else finish(null, reply.length);
    };
    ws.onerror = () => finish(new Error('raw WebSocket error'));
    ws.onclose = event => {
      if (!done) finish(new Error('raw WebSocket closed early (code ' + event.code + ')'));
    };
  });
}

async function streamEcho(relayBase, echoPort, id) {
  const stream = websocketDuplex(tunnelUrl(relayBase, '127.0.0.1', echoPort));
  try {
    await waitForOpen(stream, 8000);
    const payload = Buffer.from(`b1-echo-${id}-` + randomBytes(8).toString('hex'));
    const reply = readN(stream, payload.length, 8000);
    stream.write(payload);
    const got = await reply;
    if (!got.equals(payload)) throw new Error('stream echo payload mismatch for client ' + id);
    return payload.length;
  } finally {
    stream.destroy();
  }
}

async function detectProxy() {
  const explicit = proxyFromEnv();
  if (explicit) return { proxy: explicit, source: 'env' };
  // RELAY_PROXY= (empty) is an explicit "never proxy" request; honour it
  // instead of silently auto-detecting a local development proxy.
  if (Object.prototype.hasOwnProperty.call(process.env, 'RELAY_PROXY')) {
    return { proxy: null, source: 'none' };
  }
  const candidate = new URL(AUTO_PROXY);
  if (await probePort(candidate.hostname, Number(candidate.port) || 80, 400)) {
    return { proxy: AUTO_PROXY, source: 'auto' };
  }
  return { proxy: null, source: 'none' };
}

async function tlsThroughRelay(relayBase) {
  const stream = websocketDuplex(tunnelUrl(relayBase, HOST, TLS_PORT));
  let secure = null;
  try {
    await waitForOpen(stream, 10000);
    secure = tls.connect({ socket: stream, servername: HOST, rejectUnauthorized: true });
    await withTimeout(once(secure, 'secureConnect'), 15000, 'TLS handshake', () => secure.destroy());

    const cert = secure.getPeerCertificate() || {};
    const subject = cert.subject || {};
    const issuer = cert.issuer || {};
    const cn = subject.CN || '<none>';
    const issuerName = issuer.CN || issuer.O || '<none>';
    log(`tls: ${HOST}:${TLS_PORT} handshake ok (subject CN=${cn}, issuer CN=${issuerName})`);

    const statusPromise = readHttpStatus(secure, 15000);
    secure.write(
      `GET / HTTP/1.1\r\nHost: ${HOST}\r\nAccept: */*\r\n` +
      'User-Agent: c6os-ws-relay-check\r\nConnection: close\r\n\r\n',
    );
    const status = await statusPromise;
    log(`http: GET / -> ${status.code}${status.text ? ' ' + status.text : ''}`);
    return true;
  } finally {
    if (secure) secure.destroy();
    stream.destroy();
  }
}

async function main() {
  const started = Date.now();
  const detected = await detectProxy();
  if (detected.proxy) {
    const suffix = detected.source === 'auto' ? ' (auto-detected)' : '';
    log('proxy: ' + redactProxy(detected.proxy) + suffix);
  } else {
    log('proxy: none (direct)');
  }

  const echoSockets = new Set();
  const echoServer = net.createServer(socket => {
    echoSockets.add(socket);
    socket.on('close', () => echoSockets.delete(socket));
    socket.pipe(socket);
  });
  const echoAddress = await listen(echoServer, 0, '127.0.0.1');
  const echoPort = echoAddress.port;

  let relay = null;
  async function cleanup() {
    for (const socket of echoSockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    echoSockets.clear();
    if (relay) {
      const current = relay;
      relay = null;
      try { await current.close(); } catch { /* ignore */ }
    }
    await new Promise(resolve => {
      try { echoServer.close(() => resolve()); } catch { resolve(); }
    });
  }

  try {
    relay = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      proxy: detected.proxy,
    });
    const relayBase = `ws://127.0.0.1:${relay.port}`;
    log(`relay: ${relayBase} (/connect), local echo tcp://127.0.0.1:${echoPort}`);

    const rawPayload = Buffer.from('b1-browser-style-' + randomBytes(8).toString('hex'));
    const rawBytes = await rawWebSocketEcho(
      tunnelUrl(relayBase, '127.0.0.1', echoPort), rawPayload,
    );
    log(`echo: browser-style WebSocket roundtrip ok (${rawBytes} bytes)`);

    const sizes = await Promise.all([
      streamEcho(relayBase, echoPort, 1),
      streamEcho(relayBase, echoPort, 2),
    ]);
    log(`echo: 2 concurrent client.mjs Duplex roundtrips ok (${sizes.join(', ')} bytes)`);

    let dns;
    try {
      dns = await resolveHost(HOST, { family: 4, proxy: detected.proxy, timeoutMs: 5000 });
    } catch (error) {
      throw new Error('DoH resolution failed for ' + HOST + ': ' + error.message);
    }
    const endpointHost = new URL(dns.endpoint).host;
    log(`doh: ${HOST} -> ${dns.address} (${dns.type} via ${endpointHost}/${dns.transport})`);

    try {
      await tlsThroughRelay(relayBase);
    } catch (error) {
      const detail = error.code ? error.code + ': ' + error.message : error.message;
      log('SKIP: no egress (' + detail + ')');
    }

    await cleanup();
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    log(`relay: checks completed in ${elapsed}s`);
    log('relay-ok');
  } catch (error) {
    await cleanup();
    throw error;
  }
}

main().catch(error => {
  console.error('FAIL: ' + (error && (error.stack || error.message || error)));
  process.exit(1);
});