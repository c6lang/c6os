// Node-only socket helpers shared by the relay and the DoH proxy fallback.
//
// relay-server.mjs uses connectTcp() to open the upstream TCP tunnel;
// doh.mjs dynamically imports this module only when running under node and a
// proxy is configured, so the browser-side DoH module stays dependency-free.
import net from 'node:net';
import tls from 'node:tls';

// ---------------------------------------------------------------------------
// proxy selection (NO_PROXY semantics, similar to tools/wasm-host/net-worker)
// ---------------------------------------------------------------------------

export function proxyFromEnv(env = process.env) {
  // An explicitly-set RELAY_PROXY wins, including an empty value which means
  // "never use a proxy even if HTTPS_PROXY/ALL_PROXY is present".
  if (Object.prototype.hasOwnProperty.call(env, 'RELAY_PROXY')) {
    return String(env.RELAY_PROXY || '').trim() || null;
  }
  const value = env.HTTPS_PROXY || env.https_proxy ||
                env.ALL_PROXY || env.all_proxy ||
                env.HTTP_PROXY || env.http_proxy || '';
  return String(value).trim() || null;
}

export function redactProxy(value) {
  try {
    const u = new URL(String(value));
    const auth = u.username || u.password ? '***@' : '';
    return u.protocol + '//' + auth + u.host;
  } catch {
    return '<invalid proxy URL>';
  }
}

function noProxyEntries(env) {
  return String(env.no_proxy || env.NO_PROXY || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function ipv4Number(s) {
  return s.split('.').reduce((n, b) => ((n << 8) | Number(b)) >>> 0, 0);
}

export function bypassProxy(host, env = process.env) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h === '::') return true;
  if (/^127\./.test(h) || /^::ffff:127\./i.test(h)) return true;
  if (String(env.no_proxy || env.NO_PROXY || '').trim() === '*') return true;
  for (const entry of noProxyEntries(env)) {
    if (entry === '*') return true;
    if (entry.startsWith('.')) {
      if (h.endsWith(entry) || h === entry.slice(1)) return true;
      continue;
    }
    if (entry === h) return true;
    if (entry.includes('/') && net.isIP(h) === 4) {
      const [addr, bitsRaw] = entry.split('/');
      const bits = Number(bitsRaw);
      if (net.isIP(addr) !== 4 || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((ipv4Number(h) & mask) === (ipv4Number(addr) & mask)) return true;
    }
  }
  return false;
}

export function parseProxyUrl(value) {
  let u;
  try { u = new URL(String(value)); } catch { throw new Error('invalid proxy URL: ' + value); }
  if (u.protocol !== 'http:') {
    // https:// proxies would need TLS-to-proxy first; keep the surface small
    // and explicit instead of silently falling back to a direct connection.
    throw new Error('unsupported proxy scheme ' + u.protocol + ' (only http://)');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid proxy URL: ' + value);
  }
  let auth = '';
  if (u.username || u.password) {
    const user = decodeURIComponent(u.username);
    const pass = decodeURIComponent(u.password);
    auth = 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
  }
  return { host, port, auth };
}

// ---------------------------------------------------------------------------
// TCP connect (direct or HTTP CONNECT)
// ---------------------------------------------------------------------------

function connectDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`TCP connect timeout ${host}:${port}`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('connect', done);
      socket.removeListener('error', fail);
    }
    function done() {
      if (settled) return;
      settled = true;
      cleanup();
      try { socket.setNoDelay(true); } catch { /* not all sockets support it */ }
      resolve(socket);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    }
    socket.once('connect', done);
    socket.once('error', fail);
  });
}

function connectViaProxy(proxy, host, port, timeoutMs) {
  const p = parseProxyUrl(proxy);
  return new Promise((resolve, reject) => {
    let socket = null;
    let settled = false;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`proxy CONNECT timeout ${host}:${port}`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      if (!socket) return;
      socket.removeListener('data', onData);
      socket.removeListener('error', fail);
      socket.removeListener('close', onClose);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      if (socket) socket.destroy();
      reject(err);
    }
    function onClose() {
      fail(new Error('proxy closed during CONNECT handshake'));
    }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 65536) {
        fail(new Error('proxy CONNECT response too large'));
        return;
      }
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buf.subarray(0, end).toString('latin1');
      const firstLine = head.split('\r\n')[0] || '';
      const m = firstLine.match(/^HTTP\/1\.[01] (\d{3})\b/);
      if (!m) { fail(new Error('bad proxy CONNECT response: ' + firstLine)); return; }
      const status = Number(m[1]);
      if (status !== 200) {
        fail(Object.assign(new Error(`proxy CONNECT refused (${status}) for ${host}:${port}`), {
          code: 'ECONNREFUSED',
        }));
        return;
      }
      const rest = buf.subarray(end + 4);
      settled = true;
      cleanup();
      // Keep bytes the proxy sent after the header block (rare, but legal).
      socket.pause();
      if (rest.length) socket.unshift(rest);
      try { socket.setNoDelay(true); } catch { /* ignore */ }
      resolve(socket);
    }

    connectDirect(p.host, p.port, timeoutMs).then(s => {
      if (settled) { s.destroy(); return; }
      socket = s;
      socket.on('data', onData);
      socket.once('error', fail);
      socket.once('close', onClose);
      const target = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
      const auth = p.auth ? `Proxy-Authorization: ${p.auth}\r\n` : '';
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`);
    }, fail);
  });
}

export async function connectTcp({
  host, port, proxy = null, timeoutMs = 15000,
  secure = false, servername, rejectUnauthorized = true,
}) {
  const target = String(host || '').replace(/^\[|\]$/g, '');
  const targetPort = Number(port);
  if (!target || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error('invalid TCP target ' + host + ':' + port);
  }
  let socket;
  if (proxy && !bypassProxy(target)) {
    socket = await connectViaProxy(proxy, target, targetPort, timeoutMs);
  } else {
    socket = await connectDirect(target, targetPort, timeoutMs);
  }
  if (!secure) return socket;

  const options = { socket, host: target, rejectUnauthorized };
  if (servername !== undefined) options.servername = servername;
  else if (!net.isIP(target)) options.servername = target;
  const secureSocket = tls.connect(options);
  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`TLS handshake timeout ${target}:${targetPort}`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      secureSocket.removeListener('secureConnect', done);
      secureSocket.removeListener('error', fail);
      secureSocket.removeListener('close', onClose);
    }
    function done() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      secureSocket.destroy();
      reject(err);
    }
    function onClose() {
      fail(new Error(`TLS socket closed during handshake ${target}:${targetPort}`));
    }
    secureSocket.once('secureConnect', done);
    secureSocket.once('error', fail);
    secureSocket.once('close', onClose);
  });
  return secureSocket;
}

// ---------------------------------------------------------------------------
// Minimal HTTPS GET through an HTTP CONNECT tunnel.
//
// Used only by doh.mjs as a node fallback when direct fetch() is blocked but a
// local proxy is available.  The DoH JSON payload is tiny, so the response is
// buffered; HTTP/1.1 with Connection: close and no ALPN (server uses 1.1).
// ---------------------------------------------------------------------------

function decodeChunked(body) {
  const chunks = [];
  let pos = 0;
  for (let guard = 0; guard < 100000; guard++) {
    const lineEnd = body.indexOf('\r\n', pos);
    if (lineEnd < 0) throw new Error('truncated chunked body');
    const sizeText = body.subarray(pos, lineEnd).toString('latin1').split(';')[0].trim();
    const size = parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size < 0) throw new Error('bad chunk size');
    pos = lineEnd + 2;
    if (size === 0) return Buffer.concat(chunks);
    if (pos + size > body.length) throw new Error('truncated chunk data');
    chunks.push(body.subarray(pos, pos + size));
    pos += size + 2; // skip CRLF
  }
  throw new Error('too many chunks');
}

function parseHttpResponse(buf, maxBody) {
  const sep = buf.indexOf('\r\n\r\n');
  if (sep < 0) throw new Error('short HTTPS response (no header terminator)');
  const lines = buf.subarray(0, sep).toString('latin1').split('\r\n');
  const m = (lines[0] || '').match(/^HTTP\/1\.[01] (\d{3})(?:\s+(.*))?$/);
  if (!m) throw new Error('bad HTTPS status line: ' + lines[0]);
  const headers = {};
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  let body = buf.subarray(sep + 4);
  if ((headers['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
    body = decodeChunked(body);
  } else if (headers['content-length']) {
    const n = Number(headers['content-length']);
    if (Number.isFinite(n) && n >= 0) body = body.subarray(0, n);
  }
  if (body.length > maxBody) throw new Error('HTTPS response too large');
  return { status: Number(m[1]), statusText: (m[2] || '').trim(), headers, body };
}

export async function httpsGetViaProxy(input, {
  proxy, headers = {}, timeoutMs = 10000, maxBody = 1024 * 1024,
} = {}) {
  if (!proxy) throw new Error('httpsGetViaProxy requires a proxy');
  const url = input instanceof URL ? input : new URL(String(input));
  if (url.protocol !== 'https:') throw new Error('httpsGetViaProxy only supports https: URLs');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || 443;
  const socket = await connectTcp({
    host, port, proxy, timeoutMs,
    secure: true,
    servername: net.isIP(host) ? undefined : host,
  });

  const requestHeaders = { host: url.host, connection: 'close', 'accept-encoding': 'identity' };
  for (const [key, value] of Object.entries(headers)) {
    requestHeaders[String(key).toLowerCase()] = String(value);
  }
  const headerText = Object.entries(requestHeaders)
    .map(([key, value]) => `${key}: ${value}\r\n`).join('');
  const request = `GET ${url.pathname}${url.search} HTTP/1.1\r\n${headerText}\r\n`;

  return await new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => {
      fail(Object.assign(new Error('HTTPS response timeout'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('error', fail);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBody + 65536) {
        fail(new Error('HTTPS response too large'));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(parseHttpResponse(Buffer.concat(chunks), maxBody));
      } catch (e) {
        reject(e);
      }
    }
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('error', fail);
    socket.write(request);
  });
}