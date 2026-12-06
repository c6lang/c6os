// P5: run the REAL full uya-agent.wasm on the c6os wasm backend.
//
//   node tools/wasm-host/run-agent.mjs [--tui|-t] [c6os.wasm] [agent.wasm] [-- extra...]
//
// Without --tui this is the one-shot headless probe (`uya-agent hi`); with
// --tui the generated Windows-target TUI runs against the real terminal:
// Win32 console imports (uya_win_*) are implemented on top of a shared-memory
// stdin worker (tty-input.mjs) and raw mode on process.stdin/stdout.
//
// The c6os instance owns the Linux ABI (lx_syscall_wasm).  The agent instance
// is created by c6os_module_load -> env.c6_wasm_module_load; its single import
// env.uya_wasm_syscall is bridged into c6os with explicit cross-linear-memory
// copies (I/O buffers, sockaddr, timespec/timeval, pollfd, stat).  c6os in
// turn delegates fs/socket work to the P4a node shim (imports.mjs), so there is
// only one network/DNS/proxy implementation in this tree.
//
// Secrets: read from the process environment (the shell wrapper sources
// ~/opencode-suppurt.conf); only env KEY NAMES and redacted reply snippets are
// ever logged.  No key/token/session is written to a file or stdout.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';
import { Worker } from 'node:worker_threads';
import { makeImports, SYS } from './imports.mjs';
import { resolveHost } from './dns.mjs';
import {
  TTY_CTRL_WORDS, TTY_RING_CAP, TTY_SEQ, TTY_WRITE, TTY_READ, TTY_EOF,
  TTY_SPACE_SEQ, TTY_STOP,
} from './tty-input.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// --tui/-t may appear anywhere; `--` marks extra agent argv (appended after
// the base argv).  The first two positional args stay kernel/agent wasm paths.
function parseCli(argv) {
  const out = { tui: false, positional: [], extra: [] };
  let rest = false;
  for (const arg of argv) {
    if (rest) { out.extra.push(arg); continue; }
    if (arg === '--') { rest = true; continue; }
    if (arg === '--tui' || arg === '-t') { out.tui = true; continue; }
    out.positional.push(arg);
  }
  return out;
}
const CLI = parseCli(process.argv.slice(2));
const TUI = CLI.tui;
const KERNEL = CLI.positional[0] || 'build/wasm-load/c6os.wasm';
const AGENT = CLI.positional[1] || 'build/wasm-probe/uya-full/agent.wasm';
const MODE = TUI ? '--tui' : 'hi';
const AGENT_ARGS = TUI ? ['uya-agent', '--tui'] : ['uya-agent', 'hi'];
if (CLI.extra.length) AGENT_ARGS.push(...CLI.extra);
const LABEL = 'wasm uya-agent ' + MODE;
const TRACE = process.env.UYA_WASM_TRACE === '1';
const AGENT_BUILD_SCRIPT = 'tools/wasm-probe/uya-full/run.sh';

// c6os linear memory scratch area.  Keep every pointer inside the kernel's
// WASM_MEM_LIMIT (0x200000); the 17 MB module image cannot fit there, so the
// host module-load import takes the bytes from a JS-side buffer (see below).
const C6 = Object.freeze({
  NAME: 0x158000, MODULE_BYTES: 0x150000, ARGV_PTRS: 0x159000, ARGV_TEXT: 0x159100,
  A: 0x180000, B: 0x188000, C: 0x18c000, POLL_ONE: 0x190000,
  TIMEVAL: 0x194000, TZ: 0x194020, CWD: 0x198000, STAT: 0x1a0000,
  SOCKADDR: 0x1a4000, ADDRLEN: 0x1a5000, PATH: 0x1a8000,
});

const SYSNAMES = Object.fromEntries(Object.entries(SYS).map(([k, v]) => [v, k]));
// Linux x86-64 numbers not present in the P4a SYS table but needed by the
// generated C99 agent (glibc-style open/access/dup/sigaltstack/getcwd).
const LX = Object.freeze({ OPEN: 2, DUP: 32, ACCESS: 21, SIGALTSTACK: 83, GETCWD: 79 });
const ENV_KEYS = [
  'UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY', 'UYA_AGENT_MODEL', 'UYA_AGENT_API',
  'UYA_AGENT_CONTEXT_WINDOW', 'UYA_AGENT_REASONING_EFFORT', 'UYA_AGENT_PROVIDER',
  'UYA_AGENT_WORKSPACE', 'UYA_AGENT_TUI', 'UYA_AGENT_TITLE', 'UYA_AGENT_WEB',
  'UYA_AGENT_DNS',
  'UYA_BIN', 'HOME', 'PATH', 'NO_COLOR', 'TERM', 'LANG',
];

function big(x) { return typeof x === 'bigint' ? x : BigInt(x || 0); }
function num(x) { return Number(BigInt.asIntN(64, big(x))); }
function fail(msg) {
  console.error('FAIL: ' + LABEL + ': ' + msg);
  process.exitCode = 1;
  throw new Error(msg);
}
function redactAll(text, secrets) {
  let s = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  for (const sec of secrets) {
    if (sec && sec.length >= 4) s = s.split(sec).join('<redacted>');
  }
  s = s.replace(/\bsk-[A-Za-z0-9._-]{8,}/g, '<redacted-key>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<redacted-session>');
  return s.replace(/\s+/g, ' ').trim();
}
// A completed tool call reports the command, its exit status and the captured
// stdout instead of a greeting ("✓ Bash ... exit 0", "Command: ... Exact
// stdout: ...").  Accept that shape, but never mistake TLS/handshake logging
// for the model's answer.
function toolReply(text) {
  const t = String(text || '');
  if (!t || /\[TLS\]|\[HS\]|ClientHello/i.test(t)) return '';
  return /✓\s*Bash|exact stdout|Command:|exit(?:\s+code)?\s+0\b/i.test(t) ? t : '';
}
function replyFromWrites(written, secrets) {
  const chunks = written.map(w => redactAll(w.buf.toString('utf8'), secrets).trim());
  // The final answer is written as several small chunks after the handshake.
  let start = chunks.length;
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (/Handshake complete!|"content"\s*:/.test(chunks[i])) { start = i + 1; break; }
  }
  const tail = chunks.slice(start).filter(Boolean).join('').trim();
  if (/^(Hi|Hello|Hey)\b/.test(tail) || /"content"\s*:/.test(tail)) return tail.slice(0, 220);
  if (toolReply(tail)) return tail.slice(0, 220);
  for (let i = chunks.length - 1; i >= 0; i--) {
    const t = chunks[i];
    if (t && t.length <= 500 && !t.includes('[') && /^(Hi|Hello|Hey)\b/.test(t)) return t;
  }
  return '';
}
function replySnippet(output, secrets) {
  const clean = redactAll(output, secrets);
  const contents = [];
  const re = /"content"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let m;
  while ((m = re.exec(clean)) && contents.length < 8) {
    let v;
    try { v = JSON.parse('"' + m[1] + '"'); } catch { v = m[1]; }
    if (v && !/^\[/.test(v)) contents.push(String(v));
  }
  if (contents.length) return contents.join('').slice(0, 220);
  const line = clean.split('\n').find(l =>
    /\b(Hello|Hi)[!., ]/.test(l) && !/api[_-]?key|session|authorization/i.test(l));
  return (line || '').slice(0, 220);
}

// ---------------------------------------------------------------------------
// Win32 console shim (TUI mode).  The generated agent was built for the Windows
// funnel, so its terminal access is uya_win_prepare/restore/is_console/read/
// size/timer_period instead of read(0)/ioctl.  is_console() is probed *before*
// prepare() by the guest (term_tty_tty_probe), so it reports tty availability
// rather than the prepared flag.
// ---------------------------------------------------------------------------
const STDIN_TTY = !!process.stdin.isTTY;
const STDOUT_TTY = !!process.stdout.isTTY;
const ttyState = { prepared: false, raw: false, worker: null, ctrl: null, ring: null };
let agentMemory = null; // WebAssembly.Memory of the agent, set by module_load
let ttyPending = [];
let ttyPendingBytes = 0;
let ttyCleanedUp = false;
const TUI_FLUSH_BYTES = 8192;

// Console bytes are produced by the guest one byte at a time (c6os port_putc),
// so batch them into a few real writes.  Every console import flushes before it
// may block, which is exactly where the guest has finished drawing a frame.
function ttyFlush() {
  if (!ttyPending.length) return;
  const chunks = ttyPending;
  ttyPending = [];
  ttyPendingBytes = 0;
  let i = 0;
  while (i < chunks.length) {
    const fd = chunks[i].fd;
    let j = i + 1;
    while (j < chunks.length && chunks[j].fd === fd) j++;
    const buf = j === i + 1 ? chunks[i].buf
      : Buffer.concat(chunks.slice(i, j).map(c => c.buf));
    const out = fd === 2 ? process.stderr : process.stdout;
    try { out.write(buf); } catch (e) {
      if (TRACE) console.error('[tty] write failed: ' + (e && e.message || e));
    }
    i = j;
  }
}
function ttyEmit(fd, buf) {
  const copy = Buffer.from(buf);
  ttyPending.push({ fd, buf: copy });
  ttyPendingBytes += copy.length;
  if (ttyPendingBytes >= TUI_FLUSH_BYTES) ttyFlush();
}
function ttyStartWorker() {
  if (ttyState.worker) return true;
  if (typeof SharedArrayBuffer !== 'function') return false;
  try {
    const sab = new SharedArrayBuffer(TTY_CTRL_WORDS * 4 + TTY_RING_CAP);
    ttyState.ctrl = new Int32Array(sab, 0, TTY_CTRL_WORDS);
    ttyState.ring = new Uint8Array(sab, TTY_CTRL_WORDS * 4, TTY_RING_CAP);
    const w = new Worker(new URL('./tty-input.mjs', import.meta.url), {
      workerData: { sab, trace: TRACE },
    });
    w.on('error', (e) => {
      if (TRACE) console.error('[tty] input worker error: ' + (e && e.message || e));
    });
    // Never let a worker blocked in readSync(0) keep the process alive; the
    // explicit terminate/process.exit paths below still run.
    if (typeof w.unref === 'function') w.unref();
    ttyState.worker = w;
  } catch (e) {
    ttyState.worker = null;
    ttyState.ctrl = null;
    ttyState.ring = null;
    if (TRACE) console.error('[tty] input worker start failed: ' + (e && e.message || e));
    return false;
  }
  return true;
}
function ttyStopWorker() {
  const w = ttyState.worker;
  const ctrl = ttyState.ctrl;
  ttyState.worker = null;
  if (ctrl) {
    try { Atomics.store(ctrl, TTY_STOP, 1); Atomics.notify(ctrl, TTY_STOP); } catch (_) { /* ignore */ }
  }
  ttyState.ctrl = null;
  ttyState.ring = null;
  if (w) { try { w.terminate(); } catch (_) { /* ignore */ } }
}
function ttyRestore() {
  ttyFlush();
  ttyStopWorker();
  if (ttyState.raw && process.stdin.isTTY) {
    try { process.stdin.setRawMode(false); } catch (_) { /* ignore */ }
  }
  ttyState.raw = false;
  ttyState.prepared = false;
}
function ttyCleanup() {
  if (ttyCleanedUp) return;
  ttyCleanedUp = true;
  try { ttyRestore(); } catch (_) { /* ignore */ }
}
function installTuiLifecycle() {
  if (!TUI) return;
  process.once('exit', ttyCleanup);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.once(sig, () => {
      ttyCleanup();
      process.exit(code);
    });
  }
}
function ttyPrepare() {
  if (!TUI) return 0;
  if (!STDIN_TTY || !STDOUT_TTY) return 0;
  if (!ttyState.raw) {
    try { process.stdin.setRawMode(true); ttyState.raw = true; } catch (_) { return 0; }
  }
  if (!ttyStartWorker()) { ttyRestore(); return 0; }
  ttyState.prepared = true;
  return 1;
}
function ttyRingRead(dst, ptr, max) {
  const ctrl = ttyState.ctrl;
  const ring = ttyState.ring;
  if (!ctrl || !ring) return 0;
  const w = Atomics.load(ctrl, TTY_WRITE);
  const r = Atomics.load(ctrl, TTY_READ);
  const avail = Math.min(w - r, TTY_RING_CAP);
  if (avail <= 0) return 0;
  const n = Math.min(max, avail);
  const off = r % TTY_RING_CAP;
  const first = Math.min(n, TTY_RING_CAP - off);
  dst.set(ring.subarray(off, off + first), ptr);
  if (n > first) dst.set(ring.subarray(0, n - first), ptr + first);
  Atomics.store(ctrl, TTY_READ, r + n);
  Atomics.add(ctrl, TTY_SPACE_SEQ, 1);
  Atomics.notify(ctrl, TTY_SPACE_SEQ);
  return n;
}
// uya_win_read: >0 bytes copied, 0 = EOF, -1 = no data this round.  timeout_ms
// is a real budget (Atomics.wait on the worker's sequence word); the Node event
// loop is already blocked by the synchronous wasm guest, so nothing is starved.
function ttyWinRead(ptrRaw, capRaw, timeoutRaw) {
  if (!TUI || !ttyState.prepared || !ttyState.worker || !agentMemory) return -1;
  const mem = agentMemory;
  const ptr = Number(ptrRaw) >>> 0;
  const cap = Math.max(0, Math.min(Number(capRaw) | 0, TTY_RING_CAP));
  if (!ptr || cap <= 0 || ptr + cap > mem.buffer.byteLength) return -1;
  ttyFlush();
  const dst = new Uint8Array(mem.buffer);
  let got = ttyRingRead(dst, ptr, cap);
  if (got > 0) return got;
  const ctrl = ttyState.ctrl;
  if (Atomics.load(ctrl, TTY_EOF) === 1) return 0;
  const wait = Number(timeoutRaw) | 0;
  if (wait <= 0) return -1;
  const deadline = Date.now() + Math.min(wait, 300000);
  for (;;) {
    const seq = Atomics.load(ctrl, TTY_SEQ);
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    Atomics.wait(ctrl, TTY_SEQ, seq, Math.min(remain, 250));
    got = ttyRingRead(new Uint8Array(mem.buffer), ptr, cap);
    if (got > 0) return got;
    if (Atomics.load(ctrl, TTY_EOF) === 1) return 0;
  }
  return Atomics.load(ctrl, TTY_EOF) === 1 ? 0 : -1;
}
function ttyWinSize(outPtr) {
  if (!TUI) return 1; // headless stub, unchanged
  if (!agentMemory) return 0;
  const ptr = Number(outPtr) >>> 0;
  if (!ptr || ptr + 8 > agentMemory.buffer.byteLength) return 0;
  let cols = Number(process.stdout.columns) || 0;
  let rows = Number(process.stdout.rows) || 0;
  if (cols <= 0) cols = 80;
  if (rows <= 0) rows = 24;
  const view = new DataView(agentMemory.buffer);
  view.setInt32(ptr, cols, true);
  view.setInt32(ptr + 4, rows, true);
  ttyFlush();
  return 1;
}

// Local UDP-53 relay: the agent's own DNS query lacks the EDNS0 OPT record
// that this machine's resolver silently drops.  The relay answers using the
// P4a resolver (raw UDP 53 + EDNS0), so the agent still does a real DNS query.
async function startDnsRelay() {
  // The relay MUST live in a worker: the main thread blocks in Atomics.wait
  // for the net worker while the guest runs, so a main-thread dgram socket
  // could never see the agent's UDP query.
  const dnsUrl = JSON.stringify(new URL('./dns.mjs', import.meta.url).href);
  const src = `
const dgram = require('node:dgram');
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const trace = workerData.trace;
const dbg = s => { if (trace) fs.appendFileSync(workerData.logfile, s + '\\n'); };
const socket = dgram.createSocket('udp4');
const modP = import(${dnsUrl});
function servfail(msg, rinfo) {
  socket.send(Buffer.concat([msg.subarray(0, 2), Buffer.from([0x81, 0x82, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0])]), rinfo.port, rinfo.address);
}
socket.on('message', async (msg, rinfo) => {
  if (trace) dbg('[dns-relay] query len=' + msg.length + ' from=' + rinfo.address + ':' + rinfo.port);
  try {
    const { resolveHost } = await modP;
    let off = 12; const labels = [];
    while (off < msg.length && msg[off] !== 0) {
      const len = msg[off++]; labels.push(msg.subarray(off, off + len).toString('ascii')); off += len;
    }
    off++; // NUL
    const qtype = msg.readUInt16BE(off);
    const name = labels.join('.');
    if (trace) dbg('[dns-relay] qname=' + name + ' qtype=' + qtype);
    if (!name || qtype !== 1) return servfail(msg, rinfo);
    const r = await resolveHost(name, { family: 4 });
    if (trace) dbg('[dns-relay] answer ' + name + ' -> ' + r.address);
    const qname = msg.subarray(12, off);
    const question = msg.subarray(12, off + 4);
    const ans = Buffer.alloc(10); // uncompressed name, so the guest's small DNS parser can read it
    ans.writeUInt16BE(1, 0); ans.writeUInt16BE(1, 2);
    ans.writeUInt32BE(60, 4); ans.writeUInt16BE(4, 8);
    const ip = Buffer.from(r.address.split('.').map(Number));
    const reply = Buffer.concat([msg.subarray(0, 2), Buffer.from([0x81, 0x80]),
      Buffer.from([0, 1, 0, 1, 0, 0, 0, 0]), question, qname, ans, ip]);
    if (trace) dbg('[dns-relay] reply hex=' + reply.toString('hex'));
    socket.send(reply, rinfo.port, rinfo.address);
  } catch (e) {
    if (trace) dbg('[dns-relay] error: ' + (e && e.message || e));
    servfail(msg, rinfo);
  }
});
socket.bind(0, '127.0.0.1', () => {
  parentPort.postMessage({ port: socket.address().port });
});
`;
  const logfile = path.join(ROOT, 'build/wasm-host/dns-relay.log');
  fs.mkdirSync(path.dirname(logfile), { recursive: true });
  fs.writeFileSync(logfile, '');
  const worker = new Worker(src, { eval: true, type: 'commonjs', workerData: { trace: TRACE, logfile } });
  const port = await new Promise((resolve, reject) => {
    worker.once('message', m => m.error ? reject(new Error(m.error)) : resolve(m.port));
    worker.once('error', reject);
  });
  return { worker, port };
}

function ensureAgentWasm() {
  if (!fs.existsSync(AGENT)) {
    console.log('agent wasm missing: running ' + AGENT_BUILD_SCRIPT);
    const r = spawnSync('bash', [AGENT_BUILD_SCRIPT], { cwd: ROOT, stdio: 'inherit', timeout: 1800000 });
    console.log('agent build rc=' + r.status);
  }
  if (!fs.existsSync(AGENT)) fail('agent wasm unavailable: ' + AGENT);
  const bytes = fs.readFileSync(AGENT);
  if (bytes.subarray(0, 4).toString('hex') !== '0061736d') fail('bad agent wasm magic');
  return bytes;
}

(async () => {
  // A TUI that cannot touch a terminal must fail loudly instead of silently
  // running the non-interactive fallback (the guest ignores prepare()'s result).
  if (TUI && !(STDIN_TTY && STDOUT_TTY)) {
    fail('requires a tty on stdin and stdout (run it in a real terminal or pty)');
    return;
  }
  installTuiLifecycle();

  let dnsRelay = null;
  const kernelBytes = fs.readFileSync(path.join(ROOT, KERNEL));
  if (kernelBytes.subarray(0, 4).toString('hex') !== '0061736d') fail('bad kernel wasm magic');
  const agentBytes = ensureAgentWasm();
  const agentModule = new WebAssembly.Module(agentBytes);
  const agentImports = WebAssembly.Module.imports(agentModule).map(i => i.module + '.' + i.name);
  console.log('kernel=' + KERNEL + ' bytes=' + kernelBytes.length);
  console.log('agent=' + AGENT + ' bytes=' + agentBytes.length);
  console.log('agent_imports=' + agentImports.join(','));

  const secrets = [process.env.UYA_AGENT_API_KEY || ''];
  const cfgEnv = ENV_KEYS.filter(k => process.env[k] !== undefined);
  if (!process.env.UYA_AGENT_BASE_URL || !process.env.UYA_AGENT_API_KEY) {
    console.log('SKIP: no egress (config incomplete)');
    return;
  }
  // Host-side defaults.  The headless, one-shot path keeps its old values; the
  // TUI path enables the guest TUI and must NOT force NO_COLOR (the TUI needs
  // its ANSI colours), so NO_COLOR is only forwarded when the caller set it.
  if (TUI) {
    process.env.UYA_AGENT_TUI = '1';
    if (!process.env.UYA_AGENT_TITLE) process.env.UYA_AGENT_TITLE = '0';
  } else {
    if (!process.env.UYA_AGENT_TUI) process.env.UYA_AGENT_TUI = '0';
    if (!process.env.UYA_AGENT_TITLE) process.env.UYA_AGENT_TITLE = '0';
    if (!process.env.NO_COLOR) process.env.NO_COLOR = '1';
  }
  // The agent reads /etc/resolv.conf itself; its generated file bridge is not
  // part of the P3 syscall set.  Give it a local UDP-53 relay that answers with
  // the P4a resolver, so the guest still issues a real DNS query over UDP.
  if (!process.env.UYA_AGENT_DNS) {
    const relay = await startDnsRelay();
    dnsRelay = relay.worker;
    process.env.UYA_AGENT_DNS = '127.0.0.1:' + relay.port;
    console.log('dns-relay: 127.0.0.1:' + relay.port + ' -> resolv.conf UDP 53 (EDNS0)');
  }
  const pushEnv = TUI
    ? ['UYA_AGENT_TUI', 'UYA_AGENT_TITLE', 'UYA_AGENT_DNS']
    : ['UYA_AGENT_TUI', 'UYA_AGENT_TITLE', 'NO_COLOR', 'UYA_AGENT_DNS'];
  for (const k of pushEnv) {
    if (!cfgEnv.includes(k)) cfgEnv.push(k);
  }

  let c6 = null;
  const written = [];
  const captureWrites = !TUI;
  const syscallSeq = [];
  const seenSyscalls = new Set();
  // The P4a shim operates on c6os linear memory.  It is deliberately created
  // WITHOUT a c6os forwarder here: c6os calls back into these same functions
  // through the c6_wasm_* imports below, so forwarding would recurse.
  const host = makeImports({
    getMemory: () => c6 && c6.exports.memory,
    onWrite: (fd, buf) => {
      if (!captureWrites) { ttyEmit(fd, buf); return; }
      written.push({ fd, buf: Buffer.from(buf) });
    },
    onSyscall: (nr, a, r) => {
      if (TRACE) console.error('[c6-host] ' + (SYSNAMES[nr] || 'nr' + nr) + '(' + a.map(String).join(',') + ') -> ' + r);
    },
    trace: TRACE,
  });
  function hs(nr, ...a) {
    const args = Array.from({ length: 6 }, (_, i) => big(a[i]));
    return host.syscall(nr, ...args);
  }
  const cmem = () => new Uint8Array(c6.exports.memory.buffer);
  const cview = () => new DataView(c6.exports.memory.buffer);

  // ---- c6os imports: fs/socket/clock/console delegate to the one P4a shim ----
  function c6PollGet(fd) {
    // c6's poll ABI passes only fd; recover each fd's requested events from
    // the pollfd array that the bridge copied into C6.A for this syscall.
    const v = cview();
    let events = SYS ? 0x0005 : 0x0005; // POLLIN | POLLOUT
    if (pollCtx && pollCtx.nfds > 0) {
      for (let i = 0; i < pollCtx.nfds; i++) {
        const p = C6.A + i * 8;
        if (v.getInt32(p, true) === fd) { events = v.getInt16(p + 4, true) & 0xffff; break; }
      }
    }
    const timeout = pollCtx ? Math.max(1, Math.min(pollCtx.timeout, 1000)) : 20;
    const p = C6.POLL_ONE;
    v.setInt32(p, fd, true);
    v.setInt16(p + 4, events, true);
    v.setInt16(p + 6, 0, true);
    const r = Number(hs(SYS.POLL, p, 1, timeout));
    return r > 0 ? (v.getInt16(p + 6, true) & 0xffff) >>> 0 : 0;
  }
  let pollCtx = null;
  let mmapNext = 0;
  let pendingBytes = null;
  let agentRec = null;
  let agentInstance = null;
  let agentArgv = AGENT_ARGS.slice();
  let agentArgvPtr = 0;
  let agentEnvpPtr = 0;
  const extraAgentEnv = new Map();

  const c6env = {
    memset: (p, c, n) => { cmem().fill(c & 0xff, p, p + n); return p; },
    memcpy: (d, s, n) => { cmem().copyWithin(d, s, s + n); return d; },
    memmove: (d, s, n) => { cmem().copyWithin(d, s, s + n); return d; },
    __c6_th_join_all: () => {},
    c6_wasm_write: (p, n) => num(hs(SYS.WRITE, 1, p, n)),
    c6_wasm_read: (p, n) => num(hs(SYS.READ, 0, p, n)),
    c6_wasm_now: () => big(Date.now()) * 1000000n,
    c6_wasm_exit: (code) => { c6ExitCode = num(code); },
    c6_wasm_socket_open: (d, t, p) => num(hs(SYS.SOCKET, d, t, p)),
    c6_wasm_socket_connect: (fd, a, n) => {
      if (TRACE) {
        const v = cview();
        console.error('[c6] connect fd=' + fd + ' family=' + v.getUint16(a, true) +
          ' port=' + v.getUint16(a + 2, false) + ' host=' + [...cmem().subarray(a + 4, a + 8)].join('.'));
      }
      return num(hs(SYS.CONNECT, fd, a, n));
    },
    c6_wasm_socket_send: (fd, b, n, f) => num(hs(SYS.SEND, fd, b, n, f)),
    c6_wasm_socket_recv: (fd, b, n, f) => num(hs(SYS.RECV, fd, b, n, f)),
    c6_wasm_socket_sendto: (fd, b, n, f, a, al) => num(hs(SYS.SENDTO, fd, b, n, f, a, al)),
    c6_wasm_socket_recvfrom: (fd, b, n, f, a, alp) => num(hs(SYS.RECVFROM, fd, b, n, f, a, alp)),
    c6_wasm_socket_close: (fd) => num(hs(SYS.CLOSE, fd)),
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
     * and the kernel then uses its documented 80x24 default instead of a
     * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
    c6_wasm_winsize_rows: () => 0,
    c6_wasm_winsize_cols: () => 0,
    c6_wasm_winsize_seq: () => 0,
    c6_wasm_poll_get: (fd) => c6PollGet(fd),
    c6_wasm_getsockopt: (fd, l, o, val, lenp) => num(hs(SYS.GETSOCKOPT, fd, l, o, val, 0, lenp)),
    c6_wasm_setsockopt: (fd, l, o, val, len) => num(hs(SYS.SETSOCKOPT, fd, l, o, val, len, 0)),
    c6_wasm_fs_open: (dirfd, p, plen, flags, mode) => {
      if (TRACE) console.error('[c6] fs_open path=' + Buffer.from(cmem().subarray(p, p + plen)).toString('utf8').replace(/\0.*$/, ''));
      return num(hs(SYS.OPENAT, dirfd, p, plen, flags, mode));
    },
    c6_wasm_fs_read: (fd, b, n) => num(hs(SYS.READ, fd, b, n)),
    c6_wasm_fs_write: (fd, b, n) => num(hs(SYS.WRITE, fd, b, n)),
    c6_wasm_fs_close: (fd) => num(hs(SYS.CLOSE, fd)),
    c6_wasm_fs_fstat: (fd, st) => num(hs(SYS.FSTAT, fd, st)),
    c6_wasm_fs_lseek: (fd, off, whence) => hs(SYS.LSEEK, fd, off, whence),
    c6_wasm_fs_readlinkat: (dirfd, p, plen, buf, bufsiz) => {
      const rel = Buffer.from(cmem().subarray(p, p + plen)).toString('utf8');
      let full = rel;
      if (dirfd !== -100 && !rel.startsWith('/')) full = `/proc/self/fd/${dirfd}/${rel}`;
      try {
        const target = fs.readlinkSync(full, { encoding: 'buffer' });
        const n = Math.min(target.length, bufsiz >>> 0);
        if (n > 0) cmem().set(target.subarray(0, n), buf >>> 0);
        return n;
      } catch (e) {
        const map = { ENOENT: -2, EACCES: -13, EINVAL: -22, ELOOP: -40, ENAMETOOLONG: -36, ENOTDIR: -20 };
        return map[e && e.code] || -5;
      }
    },
    c6_wasm_fs_getcwd: (p, n) => {
      const cwd = Buffer.from(process.cwd() + '\0', 'utf8');
      if (cwd.length > n) return -34;
      cmem().set(cwd, p);
      return cwd.length - 1;
    },
    /* M3 canonical-path imports: this harness drives the legacy uya_wasm_syscall
     * path, where mkdir/access are handled in agentSyscall; the canonical
     * linux_syscall entry is not used here. Keep deterministic stubs so the
     * kernel links if a module still references them. */
    c6_wasm_fs_mkdir: () => -38,
    c6_wasm_fs_stat: () => -38,
    c6_wasm_fs_access: () => -38,
    c6_wasm_fs_getdents64: () => -38,
    c6_wasm_fs_unlinkat: () => -38,
    c6_wasm_fs_renameat: () => -38,
    c6_wasm_fs_symlinkat: () => -38,
    c6_wasm_fs_chmod: () => -38,
    c6_wasm_fs_fchmod: () => -38,
    c6_wasm_fs_chdir: () => -38,
    c6_wasm_fs_fchdir: () => -38,
    c6_wasm_fs_umask: () => -38,
    c6_wasm_fs_pread64: () => -38,
    c6_wasm_fs_statfs: () => -38,
    c6_wasm_fs_fstatfs: () => -38,
    c6_wasm_fs_statx: () => -38,

    /* getrandom(318) host channel: REAL Node CSPRNG entropy (never a
     * deterministic fake).  buf/len are kernel linear-memory offsets already
     * validated by the canonical entry. */
    c6_wasm_getrandom: (buf, len, flags) => {
      const mem = cmem();
      const p = buf >>> 0;
      const n = len >>> 0;
      if (p > mem.length || n > mem.length - p) return -14;
      crypto.randomFillSync(mem, p, n);
      return n;
    },

    // ---- dynamic module lifecycle (c6os holds only a u32 host id) ----
    c6_wasm_module_load: (namePtr, nameLen, bytesPtr, bytesLen) => {
      const name = Buffer.from(cmem().subarray(namePtr, namePtr + nameLen)).toString('utf8');
      // WASM_MEM_LIMIT is 2 MiB but the real agent image is ~17 MB: c6os's
      // mem_range_ok() check is satisfied with a tiny in-memory descriptor, and
      // the host import reads the actual bytes staged out-of-band.
      const bytes = pendingBytes;
      if (!bytes || bytes.length < 1000000) return -22;
      try {
        const imports = makeAgentImports();
        const mod = new WebAssembly.Module(bytes);
        const instance = new WebAssembly.Instance(mod, imports);
        const mem = instance.exports.memory;
        if (!mem) return -22;
        const oldEnd = mem.buffer.byteLength;
        // Grow once: 1 MiB for argv/envp, the rest is the bump allocator used
        // by the bridge for anonymous mmap (the agent's malloc depends on it).
        mem.grow(512);
        mmapNext = oldEnd + 0x100000;
        agentRec = { id: null, name, instance, imports, module: mod, done: false,
          argc: 0, argvPtr: 0, base: oldEnd,
          exports: Object.keys(instance.exports).join(',') };
        agentInstance = instance;
        agentMemory = mem;
        const id = ++hostModuleId;
        agentRec.id = id;
        modules.set(id, agentRec);
        console.log('module_load id=' + id + ' name=' + name + ' bytes=' + bytes.length +
                    ' agent_exports=' + agentRec.exports);
        return id;
      } catch (e) {
        console.error('module_load error: ' + (e && e.message || e));
        return -22;
      }
    },
    c6_wasm_module_start: (id, argc, argvPtr) => {
      const rec = modules.get(id);
      if (!rec || !rec.instance) return -9;
      const argv = [];
      const v = cview();
      for (let i = 0; i < argc; i++) {
        const p = v.getUint32(argvPtr + i * 4, true);
        let s = '';
        for (let k = p; k < cmem().length && cmem()[k] !== 0; k++) s += String.fromCharCode(cmem()[k]);
        argv.push(s);
      }
      agentArgv = argv.length ? argv : AGENT_ARGS.slice();
      stageAgentArgvEnv(rec);
      console.log('module_start id=' + id + ' argc=' + argc +
                  ' argv=' + JSON.stringify(agentArgv) + ' env_keys=' + cfgEnv.join(','));
      return 0;
    },
    c6_wasm_module_step: (id) => {
      const rec = modules.get(id);
      if (!rec || rec.done) return -9;
      // The agent's entry is one-shot: it runs the whole headless request in
      // a single step (network calls are serviced synchronously by the host
      // worker).  Returning a positive rc to the c6 scheduler would re-enter
      // main() forever, so record rc but finish the module in one step.
      if (rec.started) { rec.done = true; return 0; }
      rec.started = true;
      const entry = rec.instance.exports.__main_argc_argv || rec.instance.exports.main;
      if (typeof entry !== 'function') return -22;
      try {
        rec.agentRc = num(rec.instance.exports.main ? entry() : entry(rec.argc, rec.argvPtr));
      } catch (e) {
        rec.done = true;
        console.error('module_step trapped: ' + (e && e.message || e));
        return -1;
      }
      console.log('module_step id=' + id + ' rc=' + rec.agentRc);
      rec.done = true;
      return 0;
    },
    c6_wasm_module_exit: (id, code) => {
      const rec = modules.get(id);
      if (!rec) return -9;
      modules.delete(id);
      console.log('module_exit id=' + id + ' name=' + rec.name + ' code=' + num(code));
      return 0;
    },
  };
  let c6ExitCode = 0;
  let hostModuleId = 0;
  const modules = new Map();

  // ---- agent imports: envp/getenv plus the C99 bridge externs ----
  function stageAgentArgvEnv(rec) {
    const mem = rec.instance.exports.memory;
    const ag = () => new Uint8Array(mem.buffer);
    const av = () => new DataView(mem.buffer);
    const base = rec.base;
    rec.argvPtr = base;
    agentArgvPtr = rec.argvPtr;
    // main() computes envp as argv + (argc + 1) * 8 (x86-64 codegen constant).
    const envpPtr = rec.argvPtr + (agentArgv.length + 1) * 8;
    agentEnvpPtr = envpPtr;
    let off = base + 0x1000;
    for (let i = 0; i < agentArgv.length; i++) {
      const b = Buffer.from(agentArgv[i] + '\0', 'utf8');
      ag().set(b, off);
      av().setUint32(rec.argvPtr + i * 4, off, true);
      off += b.length;
    }
    av().setUint32(rec.argvPtr + agentArgv.length * 4, 0, true);
    off = base + 0x2000;
    let n = 0;
    for (const k of cfgEnv) {
      if (n >= 64) break;
      const value = extraAgentEnv.get(k) || process.env[k] || '';
      const b = Buffer.from(k + '=' + value + '\0', 'utf8');
      ag().set(b, off);
      av().setUint32(envpPtr + n * 4, off, true);
      off += b.length;
      n++;
    }
    av().setUint32(envpPtr + n * 4, 0, true);
    rec.argc = agentArgv.length;
  }
  function getenvFromAgent(ptr) {
    const mem = agentInstance && agentInstance.exports.memory;
    if (!mem || !agentEnvpPtr) return 0;
    const buf = Buffer.from(mem.buffer);
    let p = ptr >>> 0, end = p;
    while (end < buf.length && buf[end] !== 0) end++;
    const key = buf.subarray(p, end).toString('utf8');
    const dv = new DataView(mem.buffer);
    for (let i = 0; i < 128; i++) {
      const ep = dv.getUint32(agentEnvpPtr + i * 4, true);
      if (!ep) break;
      let q = ep, e = ep;
      while (e < buf.length && buf[e] !== 0) e++;
      const entry = buf.subarray(q, e);
      const eq = entry.indexOf(0x3d);
      if (eq > 0 && entry.subarray(0, eq).toString('utf8') === key) {
        if (TRACE) console.error('[getenv] ' + key + ' envp=' + agentEnvpPtr + ' slot=' + i + ' -> ptr=' + (ep + eq + 1));
        return ep + eq + 1;
      }
    }
    if (TRACE) console.error('[getenv] ' + key + ' envp=' + agentEnvpPtr + ' -> NULL');
    return 0;
  }
  function agentStat(pathPtr, statPtr, sret) {
    const ag = () => new Uint8Array(agentInstance.exports.memory.buffer);
    let p = pathPtr >>> 0, e = p;
    const buf = Buffer.from(ag().buffer);
    while (e < buf.length && buf[e] !== 0) e++;
    const path = buf.subarray(p, e).toString('utf8');
    const cp = C6.PATH;
    const b = Buffer.from(path + '\0', 'utf8');
    if (cp + b.length > 0x200000) return;
    cmem().set(b, cp);
    const fd = num(hs(SYS.OPENAT, -100, cp, b.length - 1, 0, 0));
    const dv = new DataView(agentInstance.exports.memory.buffer);
    if (fd < 0) {
      dv.setUint32(sret >>> 0, -fd, true);
      dv.setInt32((sret >>> 0) + 4, 0, true);
      return;
    }
    hs(SYS.FSTAT, fd, C6.STAT);
    ag().set(cmem().subarray(C6.STAT, C6.STAT + 144), statPtr >>> 0);
    hs(SYS.CLOSE, fd);
    dv.setUint32(sret >>> 0, 0, true);
    dv.setInt32((sret >>> 0) + 4, 0, true);
  }
  function makeAgentImports() {
    const ag = () => new Uint8Array(agentInstance.exports.memory.buffer);
    const cstr = (p, cap = 4096) => {
      const buf = Buffer.from(ag().buffer);
      const s = p >>> 0;
      let e = s;
      while (e < buf.length && buf[e] !== 0 && e - s < cap) e++;
      return buf.subarray(s, e).toString('utf8');
    };
    // PROTOTYPE ONLY: optional explicit host spawn bridge for the patched
    // full agent (tools/wasm-probe/uya-full/guest-exec-patch.py).  The default
    // agent artifact never imports this, and unpatched builds are unaffected.
    // It is enabled only when UYA_GUEST_EXEC_ROOT points at a staged guest
    // root; otherwise it returns -ENOSYS, preserving the old behaviour.
    const ENOSYS = 38;
    const GUEST_EXEC_RUN = path.join(ROOT, 'tools/wasm-host/guest-exec-run.mjs');
    const writeGuestCString = (ptr, cap, bytes) => {
      const p = ptr >>> 0;
      const c = num(cap);
      if (!p || c <= 0) return;
      const mem = new Uint8Array(agentInstance.exports.memory.buffer);
      const n = Math.min(bytes.length, c - 1);
      mem.set(bytes.subarray(0, n), p);
      mem[p + n] = 0;
    };
    let guestExecSeq = 0;
    const guestExecRoute = (cmd) => {
      if (/^\s*git\s+clone\b/.test(cmd)) return 'native-git-clone';
      if (/^\s*make\b/.test(cmd)) return 'guest-make';
      return 'guest-sh';
    };
    const redactGuestBytes = (buf) => {
      const key = process.env.UYA_AGENT_API_KEY;
      if (!key || !buf.length) return buf;
      if (buf.indexOf(Buffer.from(key, 'utf8')) < 0) return buf;
      return Buffer.from(buf.toString('utf8').split(key).join('<redacted>'), 'utf8');
    };
    const guestExec = (cmdPtr, cwdPtr, outPtr, outCap, errPtr, errCap) => {
      const root = process.env.UYA_GUEST_EXEC_ROOT;
      if (!root) return -ENOSYS;
      if (!fs.existsSync(root)) {
        console.error('[guest-exec] UYA_GUEST_EXEC_ROOT does not exist: ' + root);
        return -1;
      }
      const cmd = cstr(cmdPtr, 65536);
      const cwd = cstr(cwdPtr, 4096) || '/';
      if (!cmd) return -1;
      const route = guestExecRoute(cmd);
      const req = JSON.stringify({
        root, cwd, cmd, allowGit: cmd.includes('git clone'),
      });
      // clone/make can legitimately take many minutes; keep this above the
      // child's own 20-minute guard.
      const r = spawnSync(process.execPath, [GUEST_EXEC_RUN, req], {
        encoding: null, timeout: 25 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
      });
      const stdout = r.stdout && r.stdout.length ? r.stdout : Buffer.alloc(0);
      const stderr = r.stderr && r.stderr.length ? r.stderr : Buffer.alloc(0);
      writeGuestCString(outPtr, outCap, stdout);
      writeGuestCString(errPtr, errCap, stderr);
      const rc = r.error ? -1 : (typeof r.status === 'number' ? r.status : -1);
      // Never log the command text, URL or any environment value.
      console.error('[guest-exec] route=' + route + ' rc=' + rc +
                    ' out=' + stdout.length + 'B err=' + stderr.length + 'B');
      // Opt-in evidence capture for the acceptance harness: one .out/.err/.json
      // triple per call, with the active API key redacted.  Off by default.
      const logDir = process.env.UYA_GUEST_EXEC_LOG_DIR;
      if (logDir) {
        try {
          fs.mkdirSync(logDir, { recursive: true });
          guestExecSeq += 1;
          const base = path.join(logDir, 'guest-exec-' + guestExecSeq + '-' + route);
          fs.writeFileSync(base + '.out', redactGuestBytes(stdout));
          fs.writeFileSync(base + '.err', redactGuestBytes(stderr));
          fs.writeFileSync(base + '.json', JSON.stringify({
            route, rc, out: stdout.length, err: stderr.length,
          }));
        } catch (e) {
          console.error('[guest-exec] log write failed: ' + (e && e.message || e));
        }
      }
      return rc;
    };
    const env = {
      uya_wasm_syscall: (...args) => agentSyscall(args),
      uya_guest_exec: (cmdPtr, cwdPtr, outPtr, outCap, errPtr, errCap) =>
        guestExec(cmdPtr, cwdPtr, outPtr, outCap, errPtr, errCap),
      uya_win_envp: () => agentEnvpPtr,
      uya_win_prepare: () => ttyPrepare(),
      uya_win_restore: () => { ttyRestore(); },
      uya_win_is_console: () => (TUI && STDIN_TTY && STDOUT_TTY ? 1 : 0),
      uya_win_read: (ptr, cap, timeoutMs) => ttyWinRead(ptr, cap, timeoutMs),
      uya_win_size: (outPtr) => ttyWinSize(outPtr),
      uya_win_timer_period: () => 16,
      uya_win_clip_kind: () => 0,
      uya_win_clip_text: () => 0,
      uya_win_clip_dib: () => 0,
      getenv: (p) => getenvFromAgent(p),
      getsockopt: (fd, level, optname, val, len) => {
        const vp = C6.C, lp = C6.ADDRLEN;
        cview().setUint32(lp, 4, true);
        const r = num(hs(SYS.GETSOCKOPT, fd, level, optname, vp, 0, lp));
        if (val) ag().set(cmem().subarray(vp, vp + 4), val >>> 0);
        if (len) new DataView(agentInstance.exports.memory.buffer).setUint32(len >>> 0, 4, true);
        return r;
      },
      uya_windows_stat: (p, st, sret) => agentStat(p, st, sret),
      setsid: () => -1,
      uya_windows_host_opendir: () => 0,
      uya_windows_host_readdir_fill: () => 0,
      uya_windows_host_closedir: () => 0,
      sigaction: () => 0,
      setenv: (kp, vp) => { extraAgentEnv.set(cstr(kp), cstr(vp)); return 0; },
      // The accepted 12 MB agent imports env.unsetenv (used by its own SHELL
      // selftest); without this import WebAssembly.Instance rejects the whole
      // module ("function import requires a callable").
      unsetenv: (kp) => { extraAgentEnv.delete(cstr(kp)); return 0; },
      __multi3: (ret, lo1, hi1, lo2, hi2) => {
        const a = (big(hi1) << 64n) | (big(lo1) & 0xffffffffffffffffn);
        const b = (big(hi2) << 64n) | (big(lo2) & 0xffffffffffffffffn);
        const r = BigInt.asUintN(128, a * b);
        const dv = new DataView(agentInstance.exports.memory.buffer);
        dv.setBigInt64(ret >>> 0, BigInt.asIntN(64, r & 0xffffffffffffffffn), true);
        dv.setBigInt64((ret >>> 0) + 8, BigInt.asIntN(64, r >> 64n), true);
      },
      strerror: (err) => {
        const msg = 'errno ' + num(err);
        const p = recStrerror(num(err));
        return p;
      },
      atoi: (p) => { const s = cstr(p); const m = /^\s*(-?\d+)/.exec(s); return m ? Number(m[1]) | 0 : 0; },
      memcpy: (d, s, n) => { ag().copyWithin(d >>> 0, s >>> 0, (s >>> 0) + num(n)); return d; },
      memmove: (d, s, n) => { ag().copyWithin(d >>> 0, s >>> 0, (s >>> 0) + num(n)); return d; },
      memset: (d, c, n) => { ag().fill(num(c) & 0xff, d >>> 0, (d >>> 0) + num(n)); return d; },
    };
    return { env };
  }
  const strerrorStrings = new Map();
  let strerrorOff = 0;
  function recStrerror(err) {
    if (!agentInstance) return 0;
    if (strerrorStrings.has(err)) return strerrorStrings.get(err);
    const mem = agentInstance.exports.memory;
    if (!strerrorOff) strerrorOff = mem.buffer.byteLength - 4096;
    const b = Buffer.from('errno ' + err + '\0', 'utf8');
    new Uint8Array(mem.buffer, strerrorOff, b.length).set(b);
    const p = strerrorOff;
    strerrorOff += b.length;
    strerrorStrings.set(err, p);
    return p;
  }

  // ---- cross-linear-memory bridge: agent syscall -> c6os lx_syscall_wasm ----
  function agentSyscall(raw) {
    const nr = num(raw[0]);
    const a = raw.slice(1, 7).map(big);
    const n = (i) => num(a[i]);
    const ag = () => new Uint8Array(agentInstance.exports.memory.buffer);
    const copyIn = (idx, len, dst) => {
      const l = Math.max(0, Math.min(len | 0, 1 << 20));
      if (n(idx) && l) cmem().set(ag().subarray(n(idx), n(idx) + l), dst);
    };
    const copyOut = (idx, len, src) => {
      const l = Math.max(0, Math.min(len | 0, 1 << 20));
      if (n(idx) && l) ag().set(cmem().subarray(src, src + l), n(idx));
    };
    const set = a.slice();
    pollCtx = null;
    // mmap/munmap/mprotect are not in the P3 syscall table.  The agent's
    // malloc() needs anonymous mmap, so the bridge serves it from a grown
    // region of the agent's own linear memory (bump allocator).
    if (nr === 9 || nr === 10 || nr === 11 || nr === 28) {
      let ret = 0n;
      if (nr === 9) {
        const len = Math.max(65536, n(1));
        if (n(0) !== 0 || n(4) !== -1) ret = big(-38); // only anonymous MAP_PRIVATE
        else {
          const mem = agentInstance.exports.memory;
          const size = Math.ceil(len / 65536) * 65536;
          if (mmapNext + size > mem.buffer.byteLength) {
            mem.grow(Math.ceil((mmapNext + size - mem.buffer.byteLength) / 65536));
          }
          new Uint8Array(mem.buffer, mmapNext, size).fill(0);
          ret = big(mmapNext);
          mmapNext += size;
        }
      }
      if (!seenSyscalls.has(nr)) {
        seenSyscalls.add(nr);
        syscallSeq.push(({ 9: 'mmap:9', 10: 'mprotect:10', 11: 'munmap:11', 28: 'madvise:28' })[nr]);
      }
      if (TRACE) console.error('[agent-bridge] ' + (nr === 9 ? 'mmap' : nr === 10 ? 'mprotect' : nr === 11 ? 'munmap' : 'madvise') + ' -> ' + ret);
      return ret;
    }
    switch (nr) {
      case SYS.WRITE: case SYS.SEND: case SYS.SENDTO:
        copyIn(1, n(2), C6.A); set[1] = big(C6.A); break;
      case SYS.CONNECT:
        copyIn(1, n(2), C6.B); set[1] = big(C6.B); break;
      case SYS.READ: case SYS.RECV: case SYS.RECVFROM: {
        // c6 checks pointer ranges in its own (2 MiB) memory.
        const cap = Math.min(n(2), 0x7000);
        cmem().fill(0, C6.A, C6.A + cap);
        set[1] = big(C6.A);
        break;
      }
      case LX.OPEN:
      case LX.ACCESS:
      case SYS.OPENAT: {
        // open(path, flags, mode) / access(path, mode) put the path in a0;
        // openat(dirfd, path, flags, mode) puts it in a1.  Copy exactly the
        // NUL-terminated path: copying a fixed 4096 bytes would hide the
        // terminator and make openat() fail with ENOENT.
        const pathArg = nr === SYS.OPENAT ? 1 : 0;
        const pathPtr = n(pathArg);
        const agbuf = Buffer.from(ag().buffer);
        let end = pathPtr;
        while (end < agbuf.length && agbuf[end] !== 0 && end - pathPtr < 4096) end++;
        const rawPath = agbuf.subarray(pathPtr, end).toString('utf8');
        // The Windows-target agent mutes TLS handshake noise by opening its
        // null device ("NUL"); alias it to /dev/null in TUI mode like the
        // browser VFS does, otherwise [HS] logs would be painted into the TUI.
        const flags = nr === SYS.OPENAT ? n(2) : (nr === LX.OPEN ? n(1) : 0);
        const trimmed = rawPath.trim();
        const isNull = TUI && /^nul(::|:|$)/i.test(trimmed);
        const pathText = isNull ? '/dev/null' : rawPath;
        const pb = Buffer.from(pathText + '\0', 'utf8');
        cmem().set(pb, C6.PATH);
        if (TRACE) console.error('[bridge] path=' + JSON.stringify(pathText) + ' plen=' + pb.length +
          ' flags=' + flags + ' hex=' + pb.toString('hex'));
        set[0] = big(-100); // AT_FDCWD: the node VFS has one working-directory root
        set[1] = big(C6.PATH);
        if (nr === SYS.OPENAT) {
          // a2=flags, a3=mode are already in place.
        } else if (nr === LX.OPEN) {
          set[2] = a[1]; // flags
          set[3] = a[2]; // mode
        } else {
          set[2] = 0n;   // access(mode): open read-only, then close
          set[3] = 0n;
        }
        break;
      }
      case SYS.RECVFROM: {
        let alen = 16;
        if (n(5)) alen = new DataView(agentInstance.exports.memory.buffer).getUint32(n(5), true);
        copyIn(4, alen, C6.B);
        cview().setUint32(C6.ADDRLEN, alen, true);
        set[4] = big(C6.B); set[5] = big(C6.ADDRLEN);
        break;
      }
      case SYS.NANOSLEEP:
        copyIn(0, 16, C6.A); set[0] = big(C6.A);
        if (n(1)) { cmem().fill(0, C6.C, C6.C + 16); set[1] = big(C6.C); }
        break;
      case SYS.CLOCK_GETTIME:
        cmem().fill(0, C6.A, C6.A + 16); set[1] = big(C6.A); break;
      case SYS.GETTIMEOFDAY:
        cmem().fill(0, C6.TIMEVAL, C6.TIMEVAL + 16); set[0] = big(C6.TIMEVAL);
        set[1] = n(1) ? big(C6.TZ) : 0n;
        break;
      case SYS.FSTAT:
        cmem().fill(0, C6.STAT, C6.STAT + 144); set[1] = big(C6.STAT); break;
      case SYS.POLL: {
        const nfds = Math.min(n(1), 64);
        copyIn(0, nfds * 8, C6.A);
        pollCtx = { nfds, timeout: n(2) };
        set[0] = big(C6.A); break;
      }
      case LX.GETCWD: {
        const len = Math.min(n(1), 4096);
        cmem().fill(0, C6.CWD, C6.CWD + len);
        set[0] = big(C6.CWD); break;
      }
      default: break;
    }
    if (nr === 54) { // setsockopt(SO_RCVTIMEO/SO_SNDTIMEO): host worker RPC has its own timeout
      if (!seenSyscalls.has(nr)) { seenSyscalls.add(nr); syscallSeq.push('SETSOCKOPT:54[bridge]'); }
      if (TRACE) console.error('[agent-bridge] setsockopt -> 0');
      return 0n;
    }
    if (nr === LX.SIGALTSTACK) {
      const ret = 0n;
      if (!seenSyscalls.has(nr)) { seenSyscalls.add(nr); syscallSeq.push((SYSNAMES[nr] || 'nr' + nr) + ':' + nr + '[bridge]'); }
      if (TRACE) console.error('[agent-bridge] ' + (SYSNAMES[nr] || 'nr' + nr) + ' -> ' + ret);
      return ret;
    }
    // glibc open()/access() are not in the P3 syscall table: route them
    // through c6's openat(AT_FDCWD, ...) with the same copied path.
    // dup(2) (nr 32) is NOT short-circuited: the TUI dup(1)s its output fd and
    // closes the duplicate, so it needs c6os's real descriptor table.
    let forwardNr = nr;
    if (nr === LX.OPEN || nr === LX.ACCESS) {
      forwardNr = SYS.OPENAT;
      if (nr === LX.ACCESS) { set[2] = 0n; set[3] = 0n; }
    }
    let ret;
    try {
      ret = c6.exports.lx_syscall_wasm(big(forwardNr), ...set);
    } catch (e) {
      ret = big(-5);
      if (TRACE) console.error('[agent-syscall] trap nr=' + nr + ': ' + (e && e.message || e));
    }
    const rv = num(ret);
    switch (nr) {
      case SYS.READ: case SYS.RECV:
        if (rv > 0) copyOut(1, Math.min(rv, n(2)), C6.A); break;
      case SYS.RECVFROM:
        if (rv > 0) copyOut(1, Math.min(rv, n(2)), C6.A);
        if (n(4)) {
          const alen = cview().getUint32(C6.ADDRLEN, true);
          copyOut(4, Math.min(alen, 128), C6.B);
          if (n(5)) new DataView(agentInstance.exports.memory.buffer).setUint32(n(5), alen, true);
        }
        break;
      case SYS.CLOCK_GETTIME: case SYS.NANOSLEEP:
        copyOut(nr === SYS.NANOSLEEP ? 1 : 1, 16, C6.A); break;
      case SYS.GETTIMEOFDAY: copyOut(0, 16, C6.TIMEVAL); break;
      case SYS.FSTAT: copyOut(1, 144, C6.STAT); break;
      case SYS.POLL: copyOut(0, pollCtx ? pollCtx.nfds * 8 : 0, C6.A); break;
      case LX.GETCWD:
        if (rv > 0) copyOut(0, rv, C6.CWD); break;
      default: break;
    }
    if (nr === LX.ACCESS && rv >= 0) c6.exports.lx_syscall_wasm(big(SYS.CLOSE), big(rv), 0n, 0n, 0n, 0n, 0n);
    if (!seenSyscalls.has(nr)) { seenSyscalls.add(nr); syscallSeq.push((SYSNAMES[nr] || 'nr' + nr) + ':' + nr); }
    if (TRACE) console.error('[agent] ' + (SYSNAMES[nr] || 'nr' + nr) + '(' + a.map(String).join(',') + ') -> ' + rv);
    return ret;
  }

  // ---- instantiate c6os and drive the documented module lifecycle ----
  const { instance } = await WebAssembly.instantiate(kernelBytes, { env: c6env });
  c6 = instance;
  c6.exports.c6os_init();
  console.log('c6os_init=ok');

  const name = Buffer.from('uya-agent', 'utf8');
  cmem().set(name, C6.NAME);
  cmem().set(new Uint8Array([0, 0, 0, 0]), C6.MODULE_BYTES);
  pendingBytes = agentBytes;
  const id = num(c6.exports.c6os_module_load(C6.NAME, name.length, C6.MODULE_BYTES, 4));
  console.log('module_load_ret=' + id);
  if (id <= 0) fail('c6os_module_load returned ' + id);
  if (num(c6.exports.c6os_module_count()) !== 1) fail('module not registered');
  console.log('module_state_loaded=' + num(c6.exports.c6os_module_state(id)));
  if (num(c6.exports.c6os_module_state(id)) !== 1) fail('bad loaded state');

  const argvText = Buffer.from(agentArgv.join('\0') + '\0', 'utf8');
  if (C6.ARGV_TEXT + argvText.length > 0x200000) fail('agent argv too large');
  cmem().set(argvText, C6.ARGV_TEXT);
  let argvOff = 0;
  for (let i = 0; i < agentArgv.length; i++) {
    cview().setUint32(C6.ARGV_PTRS + i * 4, C6.ARGV_TEXT + argvOff, true);
    argvOff += Buffer.byteLength(agentArgv[i], 'utf8') + 1;
  }
  const sr = num(c6.exports.c6os_module_start(id, agentArgv.length, C6.ARGV_PTRS));
  console.log('module_start_rc=' + sr);
  if (sr !== 0) fail('c6os_module_start returned ' + sr);
  console.log('module_state_running=' + num(c6.exports.c6os_module_state(id)));

  const runRc = num(c6.exports.c6os_run());
  if (TUI) {
    // The guest's main() only returns when the user leaves the TUI (or it
    // trapped); there is no one-shot request to summarise here.
    console.log('c6os_run_return=' + runRc);
    try { console.log('module_state_after_run=' + num(c6.exports.c6os_module_state(id))); } catch (_) { /* gone */ }
    try { console.log('module_exit_rc=' + num(c6.exports.c6os_module_exit(id, 0))); } catch (_) { /* ignore */ }
    try { host.close(); } catch (_) { /* ignore */ }
    if (dnsRelay) { try { dnsRelay.terminate(); } catch (_) { /* ignore */ } }
    ttyRestore();
    ttyCleanedUp = true;
    console.log('TUI exited (rc=' + runRc + '); tty restored');
    process.exit(runRc === 0 ? 0 : 1);
    return;
  }
  console.log('c6os_run_return=' + runRc);
  console.log('module_state_after_run=' + num(c6.exports.c6os_module_state(id)));
  console.log('syscalls=' + syscallSeq.join(','));
  console.log('agent_writes_bytes=' + written.reduce((s, w) => s + w.buf.length, 0));
  for (const w of written) {
    if (w.fd === 2) {
      const line = redactAll(w.buf.toString('utf8'), secrets).slice(0, 300);
      if (line) console.log('agent_stderr: ' + line);
    }
  }
  const output = Buffer.concat(written.map(w => w.buf)).toString('utf8');
  if (TRACE) fs.writeFileSync(path.join(ROOT, 'build/wasm-host/agent-writes.log'),
    written.map((w, i) => i + ':' + JSON.stringify(redactAll(w.buf.toString('utf8'), secrets))).join('\n'));
  const snippet = replyFromWrites(written, secrets) || replySnippet(output, secrets);
  console.log('reply snippet: ' + (snippet || '<empty>'));

  const er = num(c6.exports.c6os_module_exit(id, 0));
  console.log('module_exit_rc=' + er);
  console.log('module_count_after_exit=' + num(c6.exports.c6os_module_count()));
  host.close();
  if (dnsRelay) dnsRelay.terminate();

  const clean = redactAll(output, secrets);
  const hasReply = /"content"\s*:/.test(clean) || !!replyFromWrites(written, secrets);
  const noEgress = /ENOSYS|EAI_AGAIN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|connect failed|DNS failed|no egress|无法解析|连接失败/i.test(clean) &&
                   !hasReply;
  if (noEgress) {
    console.log('SKIP: no egress (' + (clean.match(/[^\s]*(ENOSYS|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|DNS failed|无法解析|连接失败)[^\s]*/i) || ['network error'])[0] + ')');
    return;
  }
  if (runRc !== 0 || !snippet || !hasReply || /MOCK-GATEWAY-ECHO/.test(clean)) {
    console.log('agent_output (redacted): ' + clean.slice(0, 6000));
    fail('no non-empty real LLM reply (rc=' + runRc + ')');
    return;
  }
  console.log('PASS: wasm uya-agent hi (reply: ' + snippet.slice(0, 120) + ')');
})().catch((e) => {
  if (!process.exitCode) { console.error('FAIL: ' + LABEL + ': ' + (e && e.stack || e)); process.exitCode = 1; }
});