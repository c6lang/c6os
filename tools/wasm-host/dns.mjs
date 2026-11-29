// Raw DNS over UDP 53.  Deliberately no dns.lookup/getaddrinfo: the uya-agent
// DNS path reads /etc/resolv.conf and speaks DNS itself, so the host shim must
// do the same (NSS/dlopen is unavailable in a static wasm build).
import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';
import { isIP } from 'node:net';

const A = 1;
const AAAA = 28;

export function readResolvConf(path = '/etc/resolv.conf') {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { /* use fallback */ }
  const servers = [];
  let search = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(nameserver|search|domain)\s+(.+)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === 'nameserver') {
      let addr = m[2].trim().split(/\s+/)[0].replace(/%.*$/, '');
      if (isIP(addr)) servers.push(addr);
    } else if (key === 'search') {
      search = m[2].trim().split(/\s+/);
    } else if (key === 'domain') {
      search = [m[2].trim().split(/\s+/)[0]];
    }
  }
  if (!servers.length) servers.push('127.0.0.1');
  return { servers, search };
}

function encodeName(name) {
  const out = [];
  for (const label of String(name).replace(/\.$/, '').split('.')) {
    if (!label) continue;
    const b = Buffer.from(label, 'utf8');
    if (b.length > 63) throw new Error('DNS label too long');
    out.push(b.length, ...b);
  }
  out.push(0);
  return Buffer.from(out);
}

function parseName(buf, at) {
  let pos = at.pos;
  const parts = [];
  let jumped = false;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[pos];
    if (len === undefined) throw new Error('truncated DNS name');
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) at.pos = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      jumped = true;
      continue;
    }
    if (!len) { pos++; if (!jumped) at.pos = pos; return parts.join('.'); }
    parts.push(buf.subarray(pos + 1, pos + 1 + len).toString('utf8'));
    pos += len + 1;
  }
  throw new Error('DNS name loop');
}

export function encodeQuery(name, qtype, id = Math.floor(Math.random() * 65535) + 1) {
  const q = encodeName(name);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x0100, 2); // RD, no recursion wanted from us but server will do it
  head.writeUInt16BE(1, 4);      // QDCOUNT
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2);      // IN
  // This host's resolver silently drops non-EDNS0 queries (dig sends an OPT
  // record too), so always append one: root / OPT / 1232-byte UDP size.
  head.writeUInt16BE(1, 10);     // ARCOUNT
  const opt = Buffer.alloc(11);
  opt[0] = 0;
  opt.writeUInt16BE(41, 1);      // OPT
  opt.writeUInt16BE(1232, 3);    // UDP payload size
  return { id, packet: Buffer.concat([head, q, tail, opt]) };
}

// Returns { address, type } for the first A/AAAA answer (CNAMEs are followed).
export function decodeResponse(packet, id, qtype) {
  if (packet.length < 12) throw new Error('short DNS reply');
  if (packet.readUInt16BE(0) !== id) throw new Error('DNS id mismatch');
  const flags = packet.readUInt16BE(2);
  if (flags & 0x000f) throw new Error('DNS rcode=' + (flags & 0x000f));
  const qd = packet.readUInt16BE(4);
  const an = packet.readUInt16BE(6);
  const at = { pos: 12 };
  for (let i = 0; i < qd; i++) {
    parseName(packet, at);
    at.pos += 4;
  }
  let cname = null;
  for (let i = 0; i < an; i++) {
    parseName(packet, at);
    if (at.pos + 10 > packet.length) break;
    const type = packet.readUInt16BE(at.pos);
    const rc = packet.readUInt16BE(at.pos + 2);
    const rdlen = packet.readUInt16BE(at.pos + 8);
    const rdata = packet.subarray(at.pos + 10, at.pos + 10 + rdlen);
    at.pos += 10 + rdlen;
    if (type === 5) { cname = rdata.toString('utf8'); continue; }
    if (type === A && rdata.length === 4) {
      return { address: [...rdata].join('.'), type: 'A', cname };
    }
    if (type === AAAA && rdata.length === 16) {
      const words = [];
      for (let w = 0; w < 8; w++) words.push(rdata.readUInt16BE(w * 2).toString(16));
      return { address: words.join(':').replace(/(^|:)0(?=:|$)/g, '$1'), type: 'AAAA', cname };
    }
  }
  if (cname) throw new Error('DNS CNAME only: ' + cname);
  throw new Error('no A/AAAA answer');
}

function udpQuery(server, packet, timeout) {
  return new Promise((resolve, reject) => {
    const udpType = isIP(server) === 6 ? 'udp6' : 'udp4';
    const sock = dgram.createSocket(udpType);
    let done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error('DNS timeout ' + server)), timeout);
    sock.on('message', msg => finish(resolve, msg));
    sock.on('error', err => finish(reject, err));
    try { sock.send(packet, 53, server); } catch (e) { finish(reject, e); }
  });
}

export async function resolveHost(host, { family = 4, timeout = 1200, attempts = 2, conf = null } = {}) {
  if (isIP(host)) return { address: host, type: isIP(host) === 6 ? 'AAAA' : 'A', literal: true };
  if (host === 'localhost') {
    return { address: family === 6 ? '::1' : '127.0.0.1', type: family === 6 ? 'AAAA' : 'A', literal: true };
  }
  const cfg = conf || readResolvConf();
  const names = [host];
  if (!host.includes('.') && cfg.search.length) names.push(...cfg.search.map(s => host + '.' + s));
  const qtype = family === 6 ? AAAA : A;
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    for (const server of cfg.servers) {
      for (const name of names) {
        const { id, packet } = encodeQuery(name, qtype);
        try {
          const reply = await udpQuery(server, packet, timeout);
          const res = decodeResponse(reply, id, qtype);
          return { ...res, server, query: name };
        } catch (e) { lastError = e; }
      }
    }
  }
  throw new Error('DNS resolve failed for ' + host + ': ' + (lastError && lastError.message));
}

if (process.argv[1] && import.meta.url === 'file://' + process.argv[1]) {
  const host = process.argv[2] || 'opencode.ai';
  const cfg = readResolvConf();
  console.log('resolv.conf servers=' + cfg.servers.join(',') + ' search=' + cfg.search.join(','));
  const r = await resolveHost(host);
  console.log(host + ' -> ' + r.address + ' (' + r.type + ' via UDP 53 ' + r.server + ', query=' + r.query + ')');
}
