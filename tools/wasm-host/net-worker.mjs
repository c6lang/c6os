// Network worker for the node wasm host shim.
//
// wasm syscalls are synchronous; node sockets are asynchronous.  The guest
// stays on the main thread, this worker owns all sockets and answers syscall
// RPCs through a SharedArrayBuffer.  Atomics.wait on the main thread therefore
// lets this worker's event loop deliver data while a guest poll/nanosleep
// blocks.  No wasm interpreter is involved.
// WORKER_SOURCE_PRELUDE_BEGIN
import { parentPort, workerData } from 'node:worker_threads';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { isIP } from 'node:net';
import { writeSync } from 'node:fs';
import { resolveHost } from './dns.mjs';
// WORKER_SOURCE_PRELUDE_END

export const CMD = Object.freeze({
  SOCKET: 1, CONNECT: 2, SEND: 3, RECV: 4, SENDTO: 5, RECVFROM: 6,
  CLOSE: 7, GETSOCKOPT: 8, POLL: 9, SETTLS: 10, DNS: 11, SETSOCKOPT: 12,
});
export const ERR = Object.freeze({
  EAGAIN: -11, EFAULT: -14, ENOTSOCK: -88, EPIPE: -32, EINVAL: -22,
  EIO: -5, ECONNREFUSED: -111, ETIMEDOUT: -110, ECONNRESET: -104,
  ENETUNREACH: -101, EHOSTUNREACH: -113, EMFILE: -24, EAFNOSUPPORT: -97,
  ENOPROTOOPT: -92,
});
export const TARGET = Object.freeze({
  SAB_SIZE: 256 + 65536 + 65536,
  CTRL: 0, ARGS: 64, RET: 128, REQ: 256, RES: 256 + 65536,
  CAP: 65536,
  IDLE: 0, COMMAND: 1, BUSY: 2, RESPONSE: 3,
});

const ERRNO = {
  EAGAIN: ERR.EAGAIN, ETIMEDOUT: ERR.ETIMEDOUT, ECONNREFUSED: ERR.ECONNREFUSED,
  ECONNRESET: ERR.ECONNRESET, ENETUNREACH: ERR.ENETUNREACH,
  EHOSTUNREACH: ERR.EHOSTUNREACH, EPIPE: ERR.EPIPE, EBADF: -9,
  ENOTSOCK: ERR.ENOTSOCK, EINVAL: ERR.EINVAL, EACCES: -13,
};
function errno(e) { return ERRNO[e && e.code] || ERR.EIO; }
function trace(msg) {
  if (process.env.UYA_WASM_NET_TRACE === '1' && typeof writeSync === 'function') {
    writeSync(2, '[wasm-net] ' + msg + '\n');
  }
}

// ---------- proxy policy (NO_PROXY semantics) ----------
function noProxyEntries() {
  return (process.env.no_proxy || process.env.NO_PROXY || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
export function bypassProxy(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h)) return true;
  if ((process.env.no_proxy || process.env.NO_PROXY || '').trim() === '*') return true;
  for (const e of noProxyEntries()) {
    if (e === '*') return true;
    if (e.startsWith('.')) { if (h.endsWith(e) || h === e.slice(1)) return true; }
    else if (e === h) return true;
    else if (e.includes('/') && isIP(h) === 4) {
      const [netAddr, bits] = e.split('/');
      if (isIP(netAddr) !== 4) continue;
      const ipNum = s => s.split('.').reduce((n, b) => (n << 8) | Number(b), 0) >>> 0;
      const mask = bits === '0' ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
      if ((ipNum(h) & mask) === (ipNum(netAddr) & mask)) return true;
    }
  }
  return false;
}
function proxyFor(host, tlsWanted) {
  const env = process.env;
  let url = (tlsWanted && (env.https_proxy || env.HTTPS_PROXY)) ||
            env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY ||
            'http://localhost:2334';
  if (bypassProxy(host)) { trace('NO_PROXY direct ' + host); return null; }
  try {
    const u = new URL(url);
    if (!(u.protocol === 'http:' || u.protocol === 'https:')) {
      trace('unsupported proxy scheme ' + u.protocol + ' for ' + host + '; direct');
      return null;
    }
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch { return null; }
}

// ---------- socket state ----------
const sockets = new Map();
function sockOf(fd) {
  const s = sockets.get(fd);
  if (!s) throw Object.assign(new Error('ENOTSOCK'), { syserrno: ERR.ENOTSOCK });
  return s;
}
function cstr(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end < 0 ? buf.length : end).toString('utf8');
}
function onceEvent(emitter, event, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    const ok = (...a) => { cleanup(); resolve(a); };
    const bad = e => { cleanup(); reject(e); };
    function cleanup() { clearTimeout(timer); emitter.removeListener(event, ok); emitter.removeListener('error', bad); }
    emitter.once(event, ok);
    emitter.once('error', bad);
  });
}

async function connectDirect(s, host, port) {
  let ip = host;
  try {
    const r = await resolveHost(host, { family: s.domain === 10 ? 6 : 4 });
    ip = r.address;
    trace('DNS ' + host + ' -> ' + ip + ' (UDP 53 ' + (r.server || '') + ')');
  } catch (e) {
    trace('DNS failed for ' + host + ': ' + e.message);
  }
  const opts = { host: ip, port };
  let sock;
  if (s.wantTls) {
    sock = tls.connect({ ...opts, servername: s.servername || host, rejectUnauthorized: true });
    await onceEvent(sock, 'secureConnect', 8000);
  } else {
    sock = net.connect(opts);
    trace('net.connect fd=' + s.fd + ' -> ' + ip + ':' + port);
    await onceEvent(sock, 'connect', 8000);
    trace('net.connect ok fd=' + s.fd);
  }
  sock.setTimeout(0);
  return sock;
}
async function connectProxy(proxy, host, port, wantTls, servername) {
  const raw = net.connect({ host: proxy.host, port: proxy.port });
  await onceEvent(raw, 'connect', 8000);
  trace('CONNECT ' + host + ':' + port + ' via ' + proxy.host + ':' + proxy.port);
  raw.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\n' +
            'Host: ' + host + ':' + port + '\r\n' +
            'Proxy-Connection: Keep-Alive\r\n\r\n');
  const header = await new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const timer = setTimeout(() => { cleanup(); reject(new Error('CONNECT timeout')); }, 8000);
    const onData = chunk => {
      acc = Buffer.concat([acc, chunk]);
      const at = acc.indexOf('\r\n\r\n');
      if (at >= 0) { cleanup(); resolve({ head: acc.subarray(0, at + 4).toString('latin1'), rest: acc.subarray(at + 4) }); }
    };
    const onErr = e => { cleanup(); reject(e); };
    function cleanup() { clearTimeout(timer); raw.removeListener('data', onData); raw.removeListener('error', onErr); }
    raw.on('data', onData); raw.on('error', onErr);
  });
  const status = Number((header.head.match(/^HTTP\/1\.[01]\s+(\d+)/) || [])[1] || 0);
  if (status !== 200) { raw.destroy(); throw new Error('CONNECT status ' + status); }
  if (!wantTls) return { sock: raw, rest: header.rest };
  // tls.connect({ socket }) is the supported way to wrap an existing tunnel;
  // `new tls.TLSSocket(raw)` can stall the handshake on a reused stream.
  const secured = tls.connect({ socket: raw, servername: servername || host, rejectUnauthorized: true });
  await onceEvent(secured, 'secureConnect', 8000);
  return { sock: secured, rest: header.rest };
}
function attach(s, sock, prefix) {
  s.err = 0; // a failed direct attempt must not poison a successful proxy tunnel
  s.socket = sock;
  if (s.nodelay !== null) {
    try { sock.setNoDelay(s.nodelay); } catch { /* best effort */ }
  }
  if (s.keepalive !== null) {
    try { sock.setKeepAlive(s.keepalive); } catch { /* best effort */ }
  }
  trace('attach fd=' + s.fd + ' state=' + s.state);
  if (prefix && prefix.length) { try { sock.unshift(prefix); } catch { /* best effort */ } }
  sock.on('data', chunk => { s.rx.push(chunk); });
  sock.on('end', () => { s.eof = true; });
  sock.on('close', () => { s.eof = true; });
  sock.on('error', e => { s.err = errno(e); trace('socket error: ' + (e && e.code) + ' -> ' + s.err); if (s.state === 'connecting') s.state = 'error'; });
  for (const b of s.pending) sock.write(b);
  s.pending.length = 0;
  s.state = 'connected';
}
function beginConnect(s, host, port) {
  s.state = 'connecting';
  const proxy = proxyFor(host, s.wantTls);
  const run = async () => {
    try {
      if (!proxy) {
        attach(s, await connectDirect(s, host, port));
      } else if (process.env.UYA_WASM_FORCE_PROXY === '1') {
        const { sock, rest } = await connectProxy(proxy, host, port, s.wantTls, s.servername);
        attach(s, sock, rest);
      } else {
        // Direct first; fall back to HTTP CONNECT when egress is not direct.
        try {
          attach(s, await connectDirect(s, host, port));
          trace('direct egress ok for ' + host);
        } catch (e) {
          trace('direct failed (' + e.code + '); using HTTP CONNECT proxy');
          const { sock, rest } = await connectProxy(proxy, host, port, s.wantTls, s.servername);
          attach(s, sock, rest);
        }
      }
    } catch (e) {
      s.err = errno(e);
      s.state = 'error';
      trace('connect failed ' + host + ':' + port + ' errno=' + s.err);
    }
  };
  run(); // non-blocking: connect() returns 0 like a Linux non-blocking socket
}

function readiness(s) {
  if (!s) return 0;
  let r = 0;
  if (s.err) r |= 0x08;              // POLLERR
  if (s.rx.length || s.eof) r |= 0x01; // POLLIN
  if (s.eof) r |= 0x10;              // POLLHUP
  if (s.state === 'connected') r |= 0x04; // POLLOUT
  return r;
}
function anyReady(fds) { return fds.some(fd => readiness(sockets.get(fd)) !== 0); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function dispatch(cmd, a, req) {
  switch (cmd) {
    case CMD.SOCKET: {
      const fd = a[0], domain = a[1], type = a[2];
      if ((domain !== 2 && domain !== 10) || (type !== 1 && type !== 2)) return { ret: ERR.EAFNOSUPPORT };
      const s = {
        fd, domain, type, kind: type === 2 ? 'udp' : 'tcp', state: 'new',
        rx: [], pending: [], eof: false, err: 0, wantTls: false, servername: '',
        socket: null, dgram: null, peer: null, nonblocking: true,
        nodelay: null, keepalive: null, rcvTimeoutMs: null, sndTimeoutMs: null,
        unsupportedOpts: [],
      };
      if (s.kind === 'udp') {
        s.dgram = dgram.createSocket(domain === 10 ? 'udp6' : 'udp4');
        s.dgram.on('message', (msg, rinfo) => s.rx.push({ data: msg, addr: rinfo.address, port: rinfo.port }));
        s.dgram.on('error', e => { s.err = errno(e); });
      }
      sockets.set(fd, s);
      return { ret: fd };
    }
    case CMD.SETTLS: {
      const s = sockOf(a[0]);
      s.wantTls = true;
      s.servername = cstr(req);
      trace('SETTLS fd=' + a[0] + ' servername=' + s.servername);
      return { ret: 0 };
    }
    case CMD.CONNECT: {
      const s = sockOf(a[0]);
      const host = cstr(req);
      if (!host) return { ret: ERR.EINVAL };
      if (s.kind === 'udp') { s.peer = { host, port: a[1] }; s.state = 'connected'; return { ret: 0 }; }
      trace('CONNECT host=' + host + ':' + a[1] + ' tls=' + s.wantTls + ' sni=' + s.servername);
      beginConnect(s, host, a[1]);
      return { ret: 0 };
    }
    case CMD.SEND: {
      const s = sockOf(a[0]);
      if (s.err && s.state !== 'connected') return { ret: s.err };
      if (s.kind === 'udp') {
        if (!s.dgram) return { ret: ERR.ENOTSOCK };
        if (s.peer) s.dgram.send(req, s.peer.port, s.peer.host);
        else if (s.defaultDest) s.dgram.send(req, s.defaultDest.port, s.defaultDest.host);
        else return { ret: ERR.EINVAL };
        return { ret: req.length };
      }
      if (s.state === 'connecting') { s.pending.push(Buffer.from(req)); return { ret: req.length }; }
      if (s.state !== 'connected') return { ret: ERR.EPIPE };
      const wrote = s.socket.write(req);
      if (!wrote && s.sndTimeoutMs !== null) {
        if (s.sndTimeoutMs === 0) return { ret: ERR.EAGAIN };
        try { await onceEvent(s.socket, 'drain', s.sndTimeoutMs); }
        catch (e) { return { ret: errno(e) }; }
      }
      return { ret: req.length };
    }
    case CMD.SENDTO: {
      const s = sockOf(a[0]);
      if (s.kind !== 'udp') return { ret: ERR.EINVAL };
      const port = req.readUInt32BE(0);
      const host = cstr(req.subarray(4));
      const at = req.indexOf(0, 4);
      const payload = req.subarray(at + 1);
      s.defaultDest = { host, port };
      s.dgram.send(payload, port, host);
      return { ret: payload.length };
    }
    case CMD.RECV: {
      const s = sockOf(a[0]);
      // The agent's TLS reader treats EAGAIN as a fatal transport error, so
      // wait briefly for the peer's flight instead of returning immediately.
      // This also lets libuv flush UDP writes for guests that spin on recv().
      // SO_RCVTIMEO overrides the default 5 s adapter wait (0 = poll once).
      const waitMs = s.rcvTimeoutMs === null ? 5000 : Math.max(0, s.rcvTimeoutMs);
      const deadline = Date.now() + waitMs;
      while (!s.rx.length && !s.err && !s.eof && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const item = s.rx[0];
      if (item) {
        const data = Buffer.isBuffer(item) ? item : item.data;
        const n = Math.min(data.length, a[1]);
        const out = data.subarray(0, n);
        if (n < data.length) s.rx[0] = Buffer.isBuffer(item) ? data.subarray(n) : { ...item, data: data.subarray(n) };
        else s.rx.shift();
        return { ret: n, buf: out };
      }
      if (s.err) return { ret: s.err };
      if (s.eof) return { ret: 0 };
      return { ret: ERR.EAGAIN };
    }
    case CMD.RECVFROM: {
      const s = sockOf(a[0]);
      // Same blocking wait as CMD.RECV: c6os canonical recvfrom(45) maps to
      // legacy 47 and guests issue it as a blocking read, not a poll.
      const waitMs = s.rcvTimeoutMs === null ? 5000 : Math.max(0, s.rcvTimeoutMs);
      const deadline = Date.now() + waitMs;
      while (!s.rx.length && !s.err && !s.eof && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const item = s.rx.shift();
      if (!item) return s.err ? { ret: s.err } : s.eof ? { ret: 0 } : { ret: ERR.EAGAIN };
      const data = Buffer.isBuffer(item) ? item : item.data;
      const n = Math.min(data.length, a[1]);
      const addr = Buffer.isBuffer(item) ? '' : (item.addr || '0.0.0.0');
      const port = Buffer.isBuffer(item) ? 0 : (item.port || 0);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(port, 0);
      const out = Buffer.concat([head, Buffer.from(addr + '\0', 'utf8'), data.subarray(0, n)]);
      return { ret: n, buf: out, aux: port, aux2: a[2] };
    }
    case CMD.SETSOCKOPT: {
      const s = sockOf(a[0]);
      const level = a[1], optname = a[2], value = a[3];
      if (s.kind !== 'tcp') return { ret: ERR.ENOPROTOOPT };
      if (level === 1 && optname === 9) {           // SOL_SOCKET / SO_KEEPALIVE
        s.keepalive = value !== 0;
        if (s.socket) { try { s.socket.setKeepAlive(s.keepalive); } catch { /* best effort */ } }
        return { ret: 0 };
      }
      if (level === 6 && optname === 1) {           // IPPROTO_TCP / TCP_NODELAY
        s.nodelay = value !== 0;
        if (s.socket) { try { s.socket.setNoDelay(s.nodelay); } catch { /* best effort */ } }
        return { ret: 0 };
      }
      if (level === 1 && (optname === 20 || optname === 21)) {
        if (optname === 20) s.rcvTimeoutMs = value;
        else s.sndTimeoutMs = value;
        return { ret: 0 };
      }
      // Unrepresentable option: record it and return a deterministic errno
      // instead of pretending the kernel accepted arbitrary setsockopt calls.
      s.unsupportedOpts.push([level, optname]);
      trace('setsockopt unsupported fd=' + a[0] + ' level=' + level + ' opt=' + optname);
      return { ret: ERR.ENOPROTOOPT };
    }
    case CMD.GETSOCKOPT: {
      const s = sockOf(a[0]);
      return { ret: s.err || 0 };
    }
    case CMD.CLOSE: {
      const s = sockets.get(a[0]);
      if (!s) return { ret: ERR.ENOTSOCK };
      try { if (s.socket) s.socket.destroy(); } catch { /* ignore */ }
      try { if (s.dgram) s.dgram.close(); } catch { /* ignore */ }
      sockets.delete(a[0]);
      return { ret: 0 };
    }
    case CMD.POLL: {
      const n = a[0], timeout = a[1];
      const fds = [];
      for (let i = 0; i < n; i++) fds.push(a[2 + i]);
      const deadline = Date.now() + (timeout < 0 ? 30000 : timeout);
      const requestedFor = i => req.length >= (i + 1) * 2 ? req.readUInt16LE(i * 2) : 0xffff;
      // Wait for the requested events specifically; POLLOUT being set from a
      // completed connect must not make a POLLIN-only poll return instantly.
      const masked = i => readiness(sockets.get(fds[i])) & (requestedFor(i) | 0x08 | 0x10 | 0x20);
      while (!fds.some((_, i) => masked(i)) && Date.now() < deadline) {
        await sleep(Math.min(10, Math.max(1, deadline - Date.now())));
      }
      const revents = Buffer.alloc(n * 2);
      let count = 0;
      for (let i = 0; i < n; i++) {
        const r = masked(i);
        revents.writeUInt16LE(r, i * 2);
        if (r) count++;
      }
      return { ret: count, buf: revents };
    }
    case CMD.DNS: {
      try {
        const r = await resolveHost(cstr(req), { family: a[0] === 6 ? 6 : 4 });
        return { ret: 0, buf: Buffer.from(r.address + '\0', 'utf8'), aux: r.type === 'AAAA' ? 6 : 4 };
      } catch (e) { trace('DNS command failed: ' + e.message); return { ret: ERR.EHOSTUNREACH }; }
    }
    default:
      return { ret: -38 }; // ENOSYS
  }
}

// ---------- SharedArrayBuffer RPC loop ----------
const hasSab = Boolean(workerData && workerData.sab);
const ctrl = hasSab ? new Int32Array(workerData.sab, TARGET.CTRL, 16) : null;
const argsView = hasSab ? new BigInt64Array(workerData.sab, TARGET.ARGS, 8) : null;
const retView = hasSab ? new BigInt64Array(workerData.sab, TARGET.RET, 1) : null;
const reqArea = hasSab ? Buffer.from(workerData.sab, TARGET.REQ, TARGET.CAP) : null;
const resArea = hasSab ? Buffer.from(workerData.sab, TARGET.RES, TARGET.CAP) : null;

async function startRpc() {
  for (;;) {
    // The main thread owns the IDLE transition after consuming a response;
    // a worker-side reset here would race with a startup command.
    while (Atomics.load(ctrl, 0) !== TARGET.COMMAND) {
      Atomics.wait(ctrl, 0, Atomics.load(ctrl, 0), 100);
    }
    Atomics.store(ctrl, 0, TARGET.BUSY);
    const cmd = Atomics.load(ctrl, 1);
    const reqLen = Math.min(Atomics.load(ctrl, 2), TARGET.CAP);
    const a = Array.from(argsView, v => Number(v));
    const req = Buffer.from(reqArea.subarray(0, reqLen));
    let out;
    try { out = await dispatch(cmd, a, req); }
    catch (e) { out = { ret: e.syserrno || errno(e) }; }
    const buf = out.buf || Buffer.alloc(0);
    if (buf.length <= TARGET.CAP) resArea.set(buf, 0);
    Atomics.store(ctrl, 2, Math.min(buf.length, TARGET.CAP));
    Atomics.store(ctrl, 3, out.aux || 0);
    Atomics.store(ctrl, 4, out.aux2 || 0);
    retView[0] = BigInt(out.ret | 0);
    Atomics.store(ctrl, 0, TARGET.RESPONSE);
    Atomics.notify(ctrl, 0);
  }
}

// WORKER_SOURCE_BOOTSTRAP_BEGIN
if (hasSab) startRpc();
// WORKER_SOURCE_BOOTSTRAP_END
