#!/usr/bin/env node
// WebSocket <-> TCP byte relay, plus an ICMP RTT probe endpoint.
//
// A client opens ws://relay/connect?host=<tcp-host>&port=<tcp-port>; the relay
// opens a plain TCP connection (optionally through RELAY_PROXY / an HTTP
// CONNECT proxy) and after the 101 response forwards every binary WebSocket
// frame payload to TCP and every TCP chunk back as one binary frame.
//
// TLS is never terminated here: for port 443 the relay only sees ciphertext.
//
// A browser cannot open an ICMP socket, so ws://relay/icmp?host=<host> runs the
// host's own `ping` (argv only, never a shell) for one echo attempt at a time
// and answers with its real RTT/TTL.  The echo *reply packet* handed to the
// guest is synthetic and PROTOCOL.md says so explicitly; the relay never
// fabricates a success, never falls back to TCP, and reports ok:false whenever
// ping is missing or its output carries no real `time=`.
//
// Run: node tools/ws-relay/relay-server.mjs --port 8787
// Env: RELAY_PORT, RELAY_HOST, RELAY_PROXY, RELAY_ORIGINS, RELAY_MAX_FRAME,
//      RELAY_CONNECT_TIMEOUT_MS, RELAY_TRACE, RELAY_PING_BIN,
//      RELAY_PING_CONCURRENCY, RELAY_PING_TIMEOUT_MS
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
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

/* ------------------------------------------------------------------------- */
/* /icmp: real host `ping` -> synthetic echo reply                           */
/* ------------------------------------------------------------------------- */

/*
 * Contract (see PROTOCOL.md):
 *   - one JSON text frame in per echo attempt,
 *   - one JSON text frame out per attempt,
 *   - one probe in flight per socket, RELAY_PING_CONCURRENCY probes per process.
 *
 * Only rttMs/ttl/src come from the host network.  The ICMP echo *packet* the
 * browser eventually hands to the guest is synthesised by the caller; the relay
 * never invents a reply and never treats a TCP connect as a ping result.
 */
const ICMP_MAX_TIMEOUT_MS = 30000;
const ICMP_MAX_PAYLOAD = 2048;
const ICMP_HOST_MAX = 255;
const ICMP_STDOUT_MAX = 64 * 1024;

function isIPv4Literal(value) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  return value.split('.').every(part => Number(part) <= 255);
}

// Same Origin allowlist / frame limits as /connect; IPv4 echo only (no ICMPv6).
function parseIcmpTarget(url) {
  const host = (url.searchParams.get('host') || '').trim();
  if (!host) throw httpError(400, 'missing host parameter');
  if (host.length > ICMP_HOST_MAX) throw httpError(400, 'host parameter too long');
  if (isIPv4Literal(host)) return { host };
  // Hostnames only.  Reject a leading '-' and '..' so the value can never be
  // read as a ping option even though spawn() is used without a shell.
  if (host.startsWith('-') || host.includes('..')) {
    throw httpError(400, 'invalid host parameter');
  }
  if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i.test(host)) {
    throw httpError(400, 'host must be an IPv4 literal or hostname');
  }
  return { host };
}

function decodeBase64Payload(text) {
  if (typeof text !== 'string' || text.length > ICMP_MAX_PAYLOAD * 4) return null;
  const trimmed = text.trim();
  if (!trimmed) return Buffer.alloc(0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) return null;
  const bytes = Buffer.from(trimmed, 'base64');
  return bytes.length > ICMP_MAX_PAYLOAD ? null : bytes;
}

/**
 * Parse the two numbers the relay is allowed to trust from `ping` stdout.
 * Anything else (summary-only output, "time&lt;1ms", a truncated line) yields
 * null so the caller answers ok:false instead of an invented RTT.
 */
function parsePingOutput(stdout) {
  const time = /\btime[=:]\s*(\d+(?:\.\d+)?)\s*ms\b/i.exec(stdout);
  const ttl = /\bttl[=:]\s*(\d+)\b/i.exec(stdout);
  if (!time || !ttl) return null;
  const rttMs = Number(time[1]);
  const ttlValue = Number(ttl[1]);
  if (!Number.isFinite(rttMs) || rttMs < 0) return null;
  if (!Number.isInteger(ttlValue) || ttlValue < 1 || ttlValue > 255) return null;
  // -4 is passed above, so the responder is an IPv4 literal.  Capture it
  // without the ':' that separates it from icmp_seq/ttl in ping's line.
  const source = /\bbytes from\s+(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(stdout);
  return { rttMs, ttl: ttlValue, src: source ? source[1] : '' };
}

/**
 * Run one real ICMP echo through the host's ping binary.
 * Resolves to { ok: true, rttMs, ttl, src } or { ok: false, code, error }.
 * Never rejects: every failure is reported as a value.
 */
function runPingProbe(host, timeoutMs, icmp, hooks = {}) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  // argv array, no shell: `host` was validated by parseIcmpTarget.
  const args = ['-n', '-4', '-c', '1', '-W', String(seconds), '-w', String(seconds + 1), host];
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    let timer = null;

    function finish(value) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hooks.onClose) {
        try { hooks.onClose(); } catch { /* ignore */ }
      }
      resolve(value);
    }

    try {
      child = spawn(icmp.pingBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({
        ok: false,
        code: 'ping-missing',
        error: 'cannot run ' + icmp.pingBin + ': ' + String((error && (error.code || error.message)) || error),
      });
      return;
    }
    if (hooks.onSpawn) {
      try { hooks.onSpawn(child); } catch { /* ignore */ }
    }

    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({
        ok: false,
        code: 'timeout',
        error: 'ping did not answer within ' + timeoutMs + ' ms',
      });
    }, Math.min(timeoutMs + 2000, ICMP_MAX_TIMEOUT_MS + 5000));
    if (timer.unref) timer.unref();

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < ICMP_STDOUT_MAX) stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        if (stderr.length < 4096) stderr += chunk;
      });
    }
    child.on('error', error => {
      const code = error && error.code === 'ENOENT' ? 'ping-missing' : 'ping-spawn';
      finish({
        ok: false,
        code,
        error: 'cannot run ping (' + icmp.pingBin + '): ' +
          String((error && (error.code || error.message)) || error),
      });
    });
    child.on('close', exitCode => {
      const parsed = parsePingOutput(stdout);
      if (!parsed) {
        const detail = (stderr || stdout).replace(/\s+/g, ' ').trim().slice(0, 200);
        finish({
          ok: false,
          code: 'no-answer',
          error: 'ping reported no RTT (exit ' + exitCode + ')' + (detail ? ': ' + detail : ''),
        });
        return;
      }
      finish({ ok: true, rttMs: parsed.rttMs, ttl: parsed.ttl, src: parsed.src || host });
    });
  });
}

/**
 * JSON echo protocol on an upgraded socket.  Text frames only; fragmented
 * messages are reassembled; a protocol violation answers ok:false and then
 * closes 1002.  A failed probe answers ok:false and keeps the socket usable
 * so one `ping -c 4` costs one WebSocket, not four.
 */
function wireIcmp(socket, target, head, options) {
  const icmp = options.icmp;
  const parser = new FrameParser(frame => onFrame(frame), options.maxFrame);
  let closeSent = false;
  let tornDown = false;
  let teardownTimer = null;
  let busy = false;
  let child = null;
  let fragments = [];
  let fragmentLength = 0;
  let fragmenting = false;

  function trace(message) {
    if (options.trace) console.log('[relay:icmp] ' + message);
  }

  function killChild() {
    if (!child) return;
    const victim = child;
    child = null;
    try { victim.kill('SIGKILL'); } catch { /* ignore */ }
  }

  function teardown() {
    if (tornDown) return;
    tornDown = true;
    if (teardownTimer) clearTimeout(teardownTimer);
    teardownTimer = null;
    killChild();
    try { socket.destroy(); } catch { /* ignore */ }
  }

  function scheduleTeardown() {
    if (teardownTimer) return;
    teardownTimer = setTimeout(teardown, 1000);
    if (teardownTimer.unref) teardownTimer.unref();
  }

  function sendFrame(opcode, payload) {
    if (closeSent || socket.destroyed) return;
    if (!socket.write(encodeFrame(opcode, payload))) socket.pause();
  }

  function sendJson(value) {
    sendFrame(OP.TEXT, Buffer.from(JSON.stringify(value), 'utf8'));
  }

  function sendClose(code, reason = '') {
    if (closeSent || socket.destroyed) return;
    closeSent = true;
    try {
      socket.end(encodeFrame(OP.CLOSE, closePayload(code, reason)));
    } catch {
      teardown();
      return;
    }
    scheduleTeardown();
  }

  function protocolError(code, message, extra) {
    trace('protocol error ' + code + ': ' + message);
    killChild();
    sendJson(Object.assign({ type: 'reply', ok: false, code: 'protocol', error: message }, extra || {}));
    sendClose(code, message);
  }

  async function probe(spec) {
    if (icmp.active >= icmp.concurrency) {
      trace('rejecting probe: ' + icmp.active + ' already in flight');
      sendJson({
        type: 'reply', ok: false, id: spec.id, seq: spec.seq, code: 'busy',
        error: 'relay is busy: ' + icmp.active + ' ICMP probes already in flight',
      });
      return;
    }
    busy = true;
    icmp.active++;
    let result;
    try {
      if (icmp.echoOnly) {
        // Test-only: the browser regression needs a deterministic local echo
        // relay whose reply is derived from the request it just received.
        // rttMs/ttl/src are fixed bookkeeping; the echo *packet* is built by
        // the caller from spec.id/seq/payload exactly as in the real path.
        result = { ok: true, rttMs: 0.2, ttl: 64, src: target.host };
      } else {
        result = await runPingProbe(target.host, spec.timeoutMs, icmp, {
          onSpawn(value) { child = value; },
          onClose() { child = null; },
        });
      }
    } catch (error) {
      result = {
        ok: false, code: 'internal',
        error: 'ping probe failed: ' + String((error && (error.message || error)) || error),
      };
    } finally {
      icmp.active = Math.max(0, icmp.active - 1);
      busy = false;
    }
    if (tornDown || closeSent) return;
    if (!result.ok) {
      trace('probe failed for ' + target.host + ': ' + result.error);
      sendJson({
        type: 'reply', ok: false, id: spec.id, seq: spec.seq,
        code: result.code || 'ping-failed',
        error: String(result.error || 'ICMP probe failed').slice(0, 300),
      });
      return;
    }
    trace('probe ' + target.host + ' rtt=' + result.rttMs + 'ms ttl=' + result.ttl +
      ' src=' + result.src);
    sendJson({
      type: 'reply', ok: true,
      id: spec.id, seq: spec.seq,
      rttMs: result.rttMs,
      ttl: result.ttl,
      src: result.src,
      payload: spec.payload,
    });
  }

  function onMessage(payload) {
    let msg;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      protocolError(1002, 'icmp frame is not valid JSON');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      protocolError(1002, 'icmp frame is not a JSON object');
      return;
    }
    if (msg.type !== 'echo') {
      protocolError(1002, 'unknown icmp message type: ' + String(msg.type).slice(0, 32));
      return;
    }
    const id = msg.id;
    const seq = msg.seq;
    if (!Number.isInteger(id) || id < 0 || id > 0xffff ||
        !Number.isInteger(seq) || seq < 0 || seq > 0xffff) {
      protocolError(1002, 'id and seq must be integers in 0..65535');
      return;
    }
    const payloadText = typeof msg.payload === 'string' ? msg.payload : '';
    const payloadBytes = decodeBase64Payload(payloadText);
    if (!payloadBytes) {
      protocolError(1002, 'payload must be base64 of at most ' + ICMP_MAX_PAYLOAD + ' bytes', { id, seq });
      return;
    }
    let requested = Number(msg.timeoutMs);
    if (!Number.isFinite(requested) || requested <= 0) requested = icmp.timeoutMs;
    const timeoutMs = Math.round(Math.min(
      Math.max(requested, 100),
      Math.min(icmp.timeoutMs, ICMP_MAX_TIMEOUT_MS),
    ));
    if (busy) {
      sendJson({
        type: 'reply', ok: false, id, seq, code: 'busy',
        error: 'one ICMP echo at a time per socket',
      });
      return;
    }
    // Fire and forget; `busy` keeps the next frame waiting behind this probe.
    probe({ id, seq, timeoutMs, payload: payloadText }).catch(error => {
      trace('probe threw: ' + (error && error.message));
      busy = false;
      if (!tornDown && !closeSent) {
        sendJson({
          type: 'reply', ok: false, id, seq, code: 'internal',
          error: 'ICMP probe failed',
        });
      }
    });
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
      sendClose(code === 1006 ? 1000 : code);
      return;
    }
    if (opcode === OP.PING) { sendFrame(OP.PONG, payload); return; }
    if (opcode === OP.PONG) return;

    if (opcode === OP.TEXT || opcode === OP.BINARY) {
      if (fragmenting) { protocolError(1002, 'new data frame during fragmented message'); return; }
      if (fin) { onMessage(payload); return; }
      fragmenting = true;
      fragments = [payload];
      fragmentLength = payload.length;
      return;
    }
    if (opcode === OP.CONT) {
      if (!fragmenting) { protocolError(1002, 'unexpected continuation frame'); return; }
      fragments.push(payload);
      fragmentLength += payload.length;
      if (fragmentLength > options.maxFrame) { protocolError(1009, 'message too large'); return; }
      if (fin) {
        fragmenting = false;
        const message = Buffer.concat(fragments);
        fragments = [];
        fragmentLength = 0;
        onMessage(message);
      }
      return;
    }
    protocolError(1002, 'unexpected opcode ' + opcode);
  }

  socket.on('data', chunk => {
    try {
      parser.push(chunk);
    } catch (e) {
      protocolError(e.wsCloseCode || 1002, e.message || 'frame parse error');
    }
  });
  socket.on('drain', () => {
    if (!tornDown && !closeSent && !socket.destroyed) socket.resume();
  });
  socket.on('error', err => {
    trace('socket error: ' + (err && err.message));
    teardown();
  });
  socket.on('close', () => teardown());

  if (head && head.length) {
    try { parser.push(head); } catch (e) {
      protocolError(e.wsCloseCode || 1002, e.message || 'frame parse error');
    }
  }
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

function acceptUpgrade(socket, key) {
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    '\r\n',
  );
}

async function handleUpgrade(req, socket, head, options) {
  let url;
  let key;
  try {
    if (req.method !== 'GET') throw httpError(405, 'only GET upgrades are supported');
    url = new URL(req.url || '/', 'http://relay.invalid');
    if (url.pathname !== '/connect' && url.pathname !== '/icmp') {
      throw httpError(404, 'use /connect?host=<host>&port=<port> or /icmp?host=<host>');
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
  } catch (e) {
    sendHttpError(socket, e.httpStatus || 400, e.message);
    return;
  }

  /* ---- /icmp: reject a bad host with 400 before the upgrade --------------- */
  if (url.pathname === '/icmp') {
    let icmpTarget;
    try {
      icmpTarget = parseIcmpTarget(url);
    } catch (e) {
      sendHttpError(socket, e.httpStatus || 400, e.message);
      return;
    }
    try {
      acceptUpgrade(socket, key);
    } catch {
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    try { socket.setNoDelay(true); } catch { /* ignore */ }
    if (options.trace) {
      console.log('[relay] icmp open host=' + icmpTarget.host +
        ' ping=' + options.icmp.pingBin);
    }
    wireIcmp(socket, icmpTarget, head, options);
    socket.resume();
    return;
  }

  let target;
  try {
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

  try {
    acceptUpgrade(socket, key);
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
    icmp: {
      // A path or bare name; spawn() searches PATH for a bare name, so an
      // operator can point RELAY_PING_BIN at iputils, busybox ping, etc.
      pingBin: options.pingBin !== undefined
        ? String(options.pingBin)
        : String(process.env.RELAY_PING_BIN || 'ping'),
      concurrency: Number.isInteger(options.pingConcurrency) && options.pingConcurrency > 0
        ? options.pingConcurrency : envInt('RELAY_PING_CONCURRENCY', 4),
      // Hard ceiling for one probe, also the cap applied to a client timeoutMs.
      timeoutMs: Math.min(
        Number.isInteger(options.pingTimeoutMs) && options.pingTimeoutMs > 0
          ? options.pingTimeoutMs : envInt('RELAY_PING_TIMEOUT_MS', 4000),
        ICMP_MAX_TIMEOUT_MS,
      ),
      // Deterministic, host-independent probe used by browser regression
      // tests: answer each /icmp echo from the request's own id/seq/payload
      // instead of spawning `ping`.  Production leaves this false, so the
      // real RTT/TTL probe below stays the only deployed behaviour.
      echoOnly: options.icmpEchoOnly === true,
      active: 0,
    },
  };
  if (opts.proxy === undefined) opts.proxy = null;

  const activeSockets = new Set();
  const server = http.createServer((req, res) => {
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://relay.invalid').pathname; } catch { /* keep / */ }
    if (pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        service: 'c6os-ws-relay',
        icmp: {
          enabled: true,
          probe: opts.icmp.echoOnly ? 'request-echo' : 'ping',
          concurrency: opts.icmp.concurrency,
        },
      });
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
    if (pathname === '/icmp') {
      // Plain GET (or a proxy that already stripped Upgrade): the endpoint
      // exists, so answer 400 "upgrade required" rather than 404 — a client
      // uses that to tell "no /icmp deployed" from "wrong request".
      const body = JSON.stringify({
        error: 'expected a WebSocket upgrade on /icmp?host=<ipv4-or-hostname>',
      });
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      });
      res.end(body);
      return;
    }
    const body = JSON.stringify({
      error: 'not found; use /connect?host=..&port=.. or /icmp?host=..',
    });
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
    else if (m[1] === 'ping-concurrency') value = Number(value);
    else if (m[1] === 'ping-timeout') value = Number(value);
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
    console.log('       [--ping /usr/bin/ping] [--ping-concurrency 4] [--ping-timeout 4000]');
    console.log('env: RELAY_PORT RELAY_HOST RELAY_PROXY RELAY_ORIGINS RELAY_MAX_FRAME');
    console.log('     RELAY_CONNECT_TIMEOUT_MS RELAY_PING_BIN RELAY_PING_CONCURRENCY');
    console.log('     RELAY_PING_TIMEOUT_MS RELAY_TRACE=1');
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
    pingBin: args.ping,
    pingConcurrency: args['ping-concurrency'],
    pingTimeoutMs: args['ping-timeout'],
    trace: args.trace,
  });
  console.log(`ws-relay listening on ${started.url}/connect?host=<host>&port=<port>`);
  console.log(`             and ${started.url}/icmp?host=<ipv4-or-hostname>`);
  console.log('icmp probe: ' + started.server.relayOptions.icmp.pingBin +
    ' (concurrency ' + started.server.relayOptions.icmp.concurrency +
    ', timeout ' + started.server.relayOptions.icmp.timeoutMs + 'ms)');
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