/* B2 nested network worker: browser-side async proxy for the wasm guest.
 *
 * Derived from web/net-worker.js in this repository (same command/SAB
 * protocol and relay contract); adapted for the Alpine TTY page, where the
 * main Worker runs /bin/sh through tools/wasm-linux/linux-host.mjs.
 *
 * Why a nested worker: the Alpine worker blocks inside Atomics.wait() for
 * every synchronous Linux syscall.  A blocked thread cannot service
 * WebSocket / fetch events, so all asynchronous I/O (WebSocket relay
 * transport, DoH-over-fetch, DNS wire answers) lives here, in a second
 * thread.  The two threads talk through one SharedArrayBuffer command slot:
 *
 *   tty worker (blocked)   --seq/kind/args/req-->  net-worker (event loop)
 *   tty worker (wakes)     <--ack/ret/aux/res---  net-worker
 *
 * The transport contract matches tools/ws-relay/PROTOCOL.md:
 *   ws(s)://<relay>/connect?host=<tcp-host>&port=<tcp-port>
 * is a transparent TCP byte tunnel; one binary frame payload = one opaque byte
 * chunk.  TLS is never terminated here (the guest keeps its own TLS stack, if
 * any; wget/TLS is out of scope for this image).
 *
 * DNS: there is no UDP in a browser.  The guest is given a virtual
 * /etc/resolv.conf with `nameserver 127.0.0.1`; its UDP:53 query is answered
 * here by a DNS-over-HTTPS (application/dns-json) lookup and re-encoded as a
 * DNS wire reply, so the guest's own resolver stays unchanged.  The DoH
 * endpoint list is runtime config (default: Cloudflare DNS; an explicitly
 * empty list disables DoH and answers SERVFAIL instead of pretending).
 *
 * No wasm interpreter and no mock output: this file only moves bytes.
 */
'use strict';

/* Command numbers; keep in sync with net-bridge.mjs. */
const CMD = Object.freeze({
  SOCKET: 1, CONNECT: 2, SEND: 3, RECV: 4, SENDTO: 5, RECVFROM: 6,
  CLOSE: 7, GETSOCKOPT: 8, POLL: 9, STATS: 10,
});

/* Linux asm-generic errno values (negative). */
const E = Object.freeze({
  EBADF: -9, EAGAIN: -11, EFAULT: -14, EINVAL: -22, EIO: -5, EPIPE: -32,
  ENOTSOCK: -88, EMSGSIZE: -90, ENOPROTOOPT: -92, EOPNOTSUPP: -95,
  EAFNOSUPPORT: -97, ECONNREFUSED: -111, ECONNRESET: -104, ETIMEDOUT: -110,
  ENETUNREACH: -101, EHOSTUNREACH: -113,
});

/* Shared command SAB layout (bytes).  Must match net-bridge.mjs. */
const F = Object.freeze({
  SEQ: 0, ACK: 1, KIND: 2, REQ_LEN: 3, RET: 4, RES_LEN: 5,
  AUX0: 6, AUX1: 7, AUX2: 8, AUX3: 9, ARG0: 10, READY: 18,
});
const REQ_OFF = 128;
const REQ_CAP = 64 * 1024;
const RES_OFF = REQ_OFF + REQ_CAP;
const RES_CAP = 256 * 1024;
const SAB_SIZE = RES_OFF + RES_CAP;

const POLLIN = 0x0001;
const POLLOUT = 0x0004;
const POLLERR = 0x0008;
const POLLHUP = 0x0010;
const POLLNVAL = 0x0020;

const DEFAULT_DOH = [
  'https://cloudflare-dns.com/dns-query',
  'https://1.1.1.1/dns-query',
];

let ctrl = null;
let reqArea = null;
let resArea = null;
let config = null;
let running = false;

let lastSeq = 0;
const sockets = new Map();

const stats = {
  relay: '',
  wsOpened: 0,
  wsClosed: 0,
  wsErrors: 0,
  framesIn: 0,
  framesOut: 0,
  bytesIn: 0,
  bytesOut: 0,
  connects: [],
  dohAttempts: 0,
  dohOk: 0,
  dohFailed: 0,
  dohVia: '',
  dnsQueries: 0,
  dnsAnswers: 0,
  lastQname: '',
  lastQtype: 0,
  lastError: '',
  events: [],
};

function pushEvent(kind, fd, code, detail) {
  if (stats.events.length >= 64) return;
  stats.events.push({
    t: Date.now() % 1000000,
    kind,
    fd: fd | 0,
    code: code | 0,
    detail: String(detail || '').slice(0, 80),
  });
}

function noteError(text) {
  const s = String(text == null ? '' : text).slice(0, 160);
  if (s) {
    stats.lastError = s;
    if (stats.connects.length < 32) {
      const last = stats.connects[stats.connects.length - 1];
      if (last && !last.error) last.error = s;
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/* Wait until pred() is true, waking immediately on socket activity. */
function waitFor(sock, pred, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  return new Promise((resolve) => {
    if (pred()) { resolve(true); return; }
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const remain = () => Math.max(1, deadline - Date.now());
    const arm = () => {
      timer = setTimeout(() => {
        if (pred() || Date.now() >= deadline) finish(true);
        else arm();
      }, Math.min(50, remain()));
    };
    // Waking up is not success: notify() fires on open/send/close too, and a
    // read must only complete when there is really data (or an error/EOF).
    // Resolving unconditionally made the guest's first TLS read return EAGAIN
    // one millisecond after the ClientHello, aborting every handshake.
    if (sock) sock.waiters.push(() => { if (pred()) finish(true); });
    if (pred()) { finish(true); return; }
    if (Date.now() >= deadline) { finish(false); return; }
    arm();
  });
}

function notify(sock) {
  if (!sock || !sock.waiters.length) return;
  const list = sock.waiters.splice(0);
  for (const fn of list) {
    try { fn(); } catch (_) { /* ignore */ }
  }
}

function sockOf(fd) {
  const s = sockets.get(fd | 0);
  if (!s) {
    const err = new Error('ENOTSOCK');
    err.syserrno = E.ENOTSOCK;
    throw err;
  }
  return s;
}

function errnoOf(e) {
  if (e && Number.isInteger(e.syserrno)) return e.syserrno;
  const code = e && e.code;
  if (code === 'ECONNREFUSED') return E.ECONNREFUSED;
  if (code === 'ECONNRESET') return E.ECONNRESET;
  if (code === 'ETIMEDOUT') return E.ETIMEDOUT;
  if (code === 'ENETUNREACH') return E.ENETUNREACH;
  if (code === 'EHOSTUNREACH') return E.EHOSTUNREACH;
  if (e && e.name === 'AbortError') return E.ETIMEDOUT;
  return E.EIO;
}

function cstr(bytes) {
  const end = bytes.indexOf(0);
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end < 0 ? bytes.length : end));
}

function bytesToText(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

function isIPv4(value) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  return value.split('.').every((p) => Number(p) <= 255);
}

function isIPv6(value) {
  if (typeof value !== 'string' || value.indexOf(':') < 0) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(value)) return false;
  try { new URL('http://[' + value + ']/'); return true; } catch (_) { return false; }
}

function ipv6Bytes(text) {
  // Expand `::` and write 16 bytes.  The guest only needs A for the hi path,
  // but AAAA queries must still produce well-formed rdata.
  const halves = text.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  if (halves.length > 2) throw new Error('bad IPv6');
  const missing = 8 - head.length - tail.length;
  const words = head.concat(Array(Math.max(0, missing)).fill('0'), tail);
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const w = parseInt(words[i] || '0', 16) || 0;
    out[i * 2] = (w >> 8) & 0xff;
    out[i * 2 + 1] = w & 0xff;
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* DNS wire <-> DoH                                                          */
/* ------------------------------------------------------------------------- */

function parseDnsQuestion(query) {
  if (query.length < 12) throw new Error('short DNS query');
  const id = (query[0] << 8) | query[1];
  let off = 12;
  const labels = [];
  while (off < query.length) {
    const len = query[off];
    if (len === 0) { off += 1; break; }
    if ((len & 0xc0) === 0xc0) { off += 2; break; } // queries never compress
    labels.push(bytesToText(query.subarray(off + 1, off + 1 + len)));
    off += 1 + len;
  }
  if (off + 4 > query.length) throw new Error('truncated DNS question');
  const qtype = (query[off] << 8) | query[off + 1];
  const qclass = (query[off + 2] << 8) | query[off + 3];
  return {
    id,
    name: labels.join('.'),
    qtype,
    qclass,
    question: query.subarray(12, off + 4),
    qname: query.subarray(12, off),
  };
}

function buildDnsReply(question, answers, rcode) {
  const head = new Uint8Array(12);
  head[0] = question.id >> 8;
  head[1] = question.id & 0xff;
  head[2] = 0x81;                       // QR | RD
  head[3] = 0x80 | (rcode & 0x0f);      // RA | rcode
  head[4] = 0; head[5] = 1;             // QDCOUNT
  const an = answers.length;
  head[6] = an >> 8; head[7] = an & 0xff;
  const parts = [head, question.question];
  for (const ip of answers) {
    const v6 = ip.indexOf(':') >= 0;
    const rdata = v6 ? ipv6Bytes(ip) : Uint8Array.from(ip.split('.').map(Number));
    const rr = new Uint8Array(question.qname.length + 10 + rdata.length);
    // Uncompressed answer name: the guest parser accepts both, and the node
    // P5 DNS relay used uncompressed names as well.
    rr.set(question.qname, 0);
    let p = question.qname.length;
    rr[p] = question.qtype >> 8; rr[p + 1] = question.qtype & 0xff;
    rr[p + 2] = 0; rr[p + 3] = 1;       // CLASS IN
    rr[p + 4] = 0; rr[p + 5] = 0; rr[p + 6] = 0; rr[p + 7] = 60; // TTL 60
    rr[p + 8] = rdata.length >> 8; rr[p + 9] = rdata.length & 0xff;
    rr.set(rdata, p + 10);
    parts.push(rr);
  }
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) { out.set(part, off); off += part.length; }
  return out;
}

function dohEndpoints() {
  if (!config) return DEFAULT_DOH;
  // An explicitly empty list disables DoH: the guest then gets SERVFAIL, not
  // a silent trip to a resolver the page never configured.
  if (Array.isArray(config.dohEndpoints)) {
    return config.dohEndpoints.filter((ep) => typeof ep === 'string' && ep);
  }
  return DEFAULT_DOH;
}

async function dohLookup(name, type) {
  const endpoints = dohEndpoints();
  if (!endpoints.length) {
    noteError('doh not configured');
    stats.dohFailed++;
    return { answers: [], rcode: 2, via: '' }; // SERVFAIL
  }
  for (const endpoint of endpoints) {
    let url;
    try {
      url = new URL(endpoint);
      url.searchParams.set('name', name);
      url.searchParams.set('type', type);
    } catch (_) {
      continue;
    }
    stats.dohAttempts++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(url.toString(), {
        headers: { accept: 'application/dns-json' },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      const via = res.headers.get('x-b2-doh-transport') || url.host;
      stats.dohVia = via;
      if (json && json.Status === 3) return { answers: [], rcode: 3, via };
      const wantType = type === 'AAAA' ? 28 : 1;
      const answers = [];
      for (const record of Array.isArray(json && json.Answer) ? json.Answer : []) {
        if (!record || record.type !== wantType || typeof record.data !== 'string') continue;
        const value = record.data.trim();
        if (type === 'AAAA' ? isIPv6(value) : isIPv4(value)) answers.push(value);
      }
      stats.dohOk++;
      return { answers, rcode: 0, via };
    } catch (error) {
      stats.dohFailed++;
      noteError('doh ' + url.host + ': ' + (error && (error.message || error)));
    } finally {
      clearTimeout(timer);
    }
  }
  return { answers: [], rcode: 2, via: '' }; // SERVFAIL
}

// Answer one guest UDP:53 payload with a DoH lookup re-encoded as DNS wire.
async function answerDns(queryBytes, sock) {
  const query = new Uint8Array(queryBytes);
  let question;
  try {
    question = parseDnsQuestion(query);
  } catch (error) {
    noteError('dns parse: ' + (error && error.message));
    return null;
  }
  const qtype = question.qtype === 28 ? 'AAAA' : question.qtype === 1 ? 'A' : null;
  stats.dnsQueries++;
  stats.lastQname = question.name;
  stats.lastQtype = question.qtype;
  if (!qtype) {
    // Only A/AAAA are used by the agent; answer NOERROR with no records.
    return buildDnsReply(question, [], 0);
  }
  const result = await dohLookup(question.name, qtype);
  if (result.answers.length) stats.dnsAnswers++;
  if (result.rcode !== 0 || !result.answers.length) {
    noteError('dns ' + question.name + ' ' + qtype + ' rcode=' + result.rcode);
  }
  return buildDnsReply(question, result.answers, result.rcode);
}

/* ------------------------------------------------------------------------- */
/* WebSocket relay transport                                                 */
/* ------------------------------------------------------------------------- */

function relayBase() {
  // Accept the URL forms a user is likely to paste; WebSocket needs ws(s).
  let base = String((config && config.relayUrl) || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.startsWith('https://')) base = 'wss://' + base.slice('https://'.length);
  else if (base.startsWith('http://')) base = 'ws://' + base.slice('http://'.length);
  else if (base.startsWith('//')) base = 'wss:' + base;
  return base;
}

function relayUrlFor(host, port) {
  const base = relayBase();
  if (!base) throw Object.assign(new Error('no relay url'), { syserrno: E.EINVAL });
  return base + '/connect?host=' + encodeURIComponent(host) + '&port=' + port;
}

function connectTcp(sock, host, port) {
  sock.state = 'connecting';
  sock.err = 0;
  const entry = { host: String(host), port: port | 0, relay: true, ok: false, error: '' };
  if (stats.connects.length < 32) stats.connects.push(entry);
  let ws;
  try {
    ws = new WebSocket(relayUrlFor(host, port));
  } catch (error) {
    // A malformed relay URL (or a blocked port) throws here instead of
    // delivering an asynchronous error event: count it the same way so the
    // page's stats still show a failed network attempt.
    sock.err = E.EINVAL;
    sock.state = 'error';
    stats.wsErrors++;
    entry.error = 'WebSocket ctor: ' + (error && error.message);
    pushEvent('error', sock.fd, 0, sock.err);
    noteError(entry.error);
    return;
  }
  ws.binaryType = 'arraybuffer';
  sock.ws = ws;
  ws.onopen = () => {
    sock.state = 'connected';
    entry.ok = true;
    stats.wsOpened++;
    pushEvent('open', sock.fd, 0, host + ':' + port);
    for (const chunk of sock.pending) {
      try {
        ws.send(chunk);
        stats.framesOut++;
        stats.bytesOut += chunk.length;
        pushEvent('tx', sock.fd, chunk.length, 'bytes');
      } catch (_) { /* ignore */ }
    }
    sock.pending = [];
    notify(sock);
  };
  ws.onmessage = (event) => {
    const data = event.data;
    if (typeof data === 'string') return; // relay only sends binary frames
    const chunk = new Uint8Array(data);
    if (chunk.length) {
      sock.rx.push(chunk);
      stats.framesIn++;
      stats.bytesIn += chunk.length;
      pushEvent('rx', sock.fd, chunk.length, 'bytes');
    }
    notify(sock);
  };
  ws.onerror = () => {
    if (!sock.err) sock.err = E.EHOSTUNREACH;
    stats.wsErrors++;
    entry.error = 'relay websocket error';
    pushEvent('error', sock.fd, 0, sock.err);
    noteError(entry.error);
    notify(sock);
  };
  ws.onclose = (ev) => {
    stats.wsClosed++;
    sock.closeCode = ev && ev.code ? ev.code : 0;
    entry.closeCode = sock.closeCode;
    pushEvent('close', sock.fd, sock.closeCode, ev && ev.reason ? ev.reason : '');
    if (!sock.eof && !sock.err) {
      if (sock.closeCode === 1011) sock.err = E.ECONNRESET;
      else if (sock.closeCode === 1006) sock.err = E.EHOSTUNREACH;
    }
    sock.eof = true;
    if (sock.state !== 'error') sock.state = 'closed';
    notify(sock);
  };
}

function readiness(sock) {
  if (!sock) return POLLNVAL;
  let mask = 0;
  if (sock.err) mask |= POLLERR;
  if (sock.rx.length || sock.eof) mask |= POLLIN;
  if (sock.eof) mask |= POLLHUP;
  if (sock.state === 'connected' || sock.state === 'closed') mask |= POLLOUT;
  return mask;
}

/* ------------------------------------------------------------------------- */
/* Command dispatch                                                          */
/* ------------------------------------------------------------------------- */

const EMPTY = new Uint8Array(0);

async function dispatch(kind, args, req) {
  switch (kind) {
    case CMD.SOCKET: {
      const fd = args[0] | 0;
      const domain = args[1] | 0;
      const type = args[2] | 0;
      if (domain !== 2 && domain !== 10) return { ret: E.EAFNOSUPPORT };
      if (type !== 1 && type !== 2) return { ret: E.EAFNOSUPPORT };
      sockets.set(fd, {
        fd, domain, type, kind: type === 2 ? 'udp' : 'tcp',
        state: 'new', rx: [], pending: [], eof: false, err: 0,
        ws: null, waiters: [], peer: null, defaultDest: null, dns: false,
        closeCode: 0,
      });
      return { ret: fd };
    }

    case CMD.CONNECT: {
      const sock = sockOf(args[0]);
      const port = args[1] | 0;
      const host = cstr(new Uint8Array(req));
      if (!host || !port) return { ret: E.EINVAL };
      if (sock.kind === 'udp') {
        sock.peer = { host, port };
        sock.dns = port === 53;
        sock.state = 'connected';
        return { ret: 0 };
      }
      connectTcp(sock, host, port);
      return { ret: 0 }; // non-blocking connect(2): the relay opens in the background
    }

    case CMD.SEND: {
      const sock = sockOf(args[0]);
      if (sock.kind === 'udp') {
        if (!(sock.dns || (sock.peer && sock.peer.port === 53) ||
              (sock.defaultDest && sock.defaultDest.port === 53))) {
          return { ret: E.EINVAL }; // only the virtual resolver is supported
        }
        const reply = await answerDns(req, sock);
        if (!reply) return { ret: E.EINVAL };
        sock.rx.push(reply);
        notify(sock);
        return { ret: req.length };
      }
      if (sock.err && sock.state !== 'connected') return { ret: sock.err };
      if (sock.state === 'connecting') {
        sock.pending.push(new Uint8Array(req));
        return { ret: req.length };
      }
      if (sock.state !== 'connected') return { ret: E.EPIPE };
      try {
        sock.ws.send(new Uint8Array(req));
        stats.framesOut++;
        stats.bytesOut += req.length;
        pushEvent('tx', sock.fd, req.length, 'bytes');
      } catch (error) {
        return { ret: errnoOf(error) };
      }
      return { ret: req.length };
    }

    case CMD.RECV: {
      const sock = sockOf(args[0]);
      const max = Math.max(0, args[1] | 0);
      await waitFor(sock, () => sock.rx.length > 0 || sock.err || sock.eof, 5000);
      const first = sock.rx[0];
      if (first) {
        const n = Math.min(first.length, max);
        if (n < first.length) sock.rx[0] = first.subarray(n);
        else sock.rx.shift();
        return { ret: n, buf: first.subarray(0, n) };
      }
      if (sock.err) return { ret: sock.err };
      if (sock.eof) return { ret: 0 };
      return { ret: E.EAGAIN };
    }

    case CMD.SENDTO: {
      const sock = sockOf(args[0]);
      if (sock.kind !== 'udp') return { ret: E.EINVAL };
      if (req.length < 5) return { ret: E.EINVAL };
      const port = (req[0] << 24 | req[1] << 16 | req[2] << 8 | req[3]) >>> 0;
      let at = 4;
      while (at < req.length && req[at] !== 0) at++;
      const host = bytesToText(req.subarray(4, at));
      const payload = req.subarray(Math.min(at + 1, req.length));
      sock.defaultDest = { host, port };
      if (port !== 53) return { ret: E.EINVAL };
      sock.dns = true;
      const reply = await answerDns(payload, sock);
      if (!reply) return { ret: E.EINVAL };
      sock.rx.push(reply);
      notify(sock);
      return { ret: payload.length };
    }

    case CMD.RECVFROM: {
      const sock = sockOf(args[0]);
      const max = Math.max(0, args[1] | 0);
      await waitFor(sock, () => sock.rx.length > 0 || sock.err || sock.eof, 5000);
      const first = sock.rx.shift();
      if (!first) {
        if (sock.err) return { ret: sock.err };
        if (sock.eof) return { ret: 0 };
        return { ret: E.EAGAIN };
      }
      const n = Math.min(first.length, max);
      const peer = sock.peer || sock.defaultDest || { host: '127.0.0.1', port: 53 };
      const head = new Uint8Array(4);
      head[0] = (peer.port >>> 24) & 0xff;
      head[1] = (peer.port >>> 16) & 0xff;
      head[2] = (peer.port >>> 8) & 0xff;
      head[3] = peer.port & 0xff;
      const hostBytes = new TextEncoder().encode(String(peer.host) + '\0');
      const out = new Uint8Array(head.length + hostBytes.length + n);
      out.set(head, 0);
      out.set(hostBytes, head.length);
      out.set(first.subarray(0, n), head.length + hostBytes.length);
      return { ret: n, buf: out };
    }

    case CMD.GETSOCKOPT: {
      const sock = sockOf(args[0]);
      const level = args[1] | 0;
      const opt = args[2] | 0;
      if (level !== 1 || opt !== 4) return { ret: E.ENOPROTOOPT }; // SOL_SOCKET/SO_ERROR
      return { ret: sock.err || 0 };
    }

    case CMD.CLOSE: {
      const sock = sockets.get(args[0] | 0);
      pushEvent('closeCmd', args[0], 0, sock ? sock.kind : 'no-socket');
      if (!sock) return { ret: E.ENOTSOCK };
      try { if (sock.ws) sock.ws.close(); } catch (_) { /* ignore */ }
      sockets.delete(args[0] | 0);
      return { ret: 0 };
    }

    case CMD.POLL: {
      const fd = args[0] | 0;
      const want = args[1] | 0;
      const timeout = Math.max(0, Math.min(args[2] | 0, 30000));
      const sock = sockets.get(fd);
      if (!sock) return { ret: 0 }; // stdin/stdout/file fds never block here
      const maskOf = () => readiness(sock) & (want | POLLERR | POLLHUP | POLLNVAL);
      if (timeout === 0) return { ret: maskOf() };
      await waitFor(sock, () => maskOf() !== 0, timeout);
      return { ret: maskOf() };
    }

    case CMD.STATS:
      return { ret: 0, buf: new TextEncoder().encode(JSON.stringify(stats)) };

    default:
      return { ret: -38 }; // ENOSYS
  }
}

/* ------------------------------------------------------------------------- */
/* SAB command loop                                                          */
/* ------------------------------------------------------------------------- */

async function loop() {
  running = true;
  for (;;) {
    let seq = Atomics.load(ctrl, F.SEQ);
    while (seq === lastSeq) {
      Atomics.wait(ctrl, F.SEQ, lastSeq, 250);
      seq = Atomics.load(ctrl, F.SEQ);
    }
    lastSeq = seq;
    const kind = Atomics.load(ctrl, F.KIND);
    const reqLen = Math.min(Math.max(0, Atomics.load(ctrl, F.REQ_LEN)), REQ_CAP);
    const args = [];
    for (let i = 0; i < 8; i++) args.push(Atomics.load(ctrl, F.ARG0 + i));
    const req = reqArea.slice(0, reqLen);
    let out;
    try {
      out = await dispatch(kind, args, req);
    } catch (error) {
      noteError('cmd ' + kind + ': ' + (error && (error.message || error)));
      out = { ret: errnoOf(error) };
    }
    const buf = out && out.buf ? out.buf : EMPTY;
    const n = Math.min(buf.length, RES_CAP);
    if (n) resArea.set(buf.subarray(0, n), 0);
    Atomics.store(ctrl, F.RET, (out && out.ret ? out.ret : 0) | 0);
    Atomics.store(ctrl, F.RES_LEN, n);
    Atomics.store(ctrl, F.AUX0, (out && out.aux0) | 0);
    Atomics.store(ctrl, F.AUX1, (out && out.aux1) | 0);
    Atomics.store(ctrl, F.AUX2, (out && out.aux2) | 0);
    Atomics.store(ctrl, F.AUX3, (out && out.aux3) | 0);
    Atomics.store(ctrl, F.ACK, seq);
    Atomics.notify(ctrl, F.ACK);
  }
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type !== 'b2-net-config') return;
  if (running) return;
  config = msg.config || {};
  stats.relay = String(config.relayUrl || '');
  ctrl = new Int32Array(msg.sab, 0, 32);
  reqArea = new Uint8Array(msg.sab, REQ_OFF, REQ_CAP);
  resArea = new Uint8Array(msg.sab, RES_OFF, RES_CAP);
  Atomics.store(ctrl, F.READY, 1);
  Atomics.notify(ctrl, F.READY);
  self.postMessage({ type: 'b2-net-ready', relay: stats.relay });
  loop().catch((error) => {
    self.postMessage({ type: 'b2-net-fatal', error: String((error && error.message) || error) });
  });
};