/* Browser host worker for c6os.wasm.
 *
 * B0 mode: c6os.wasm + fake_agent.wasm (offline SAB/Worker acceptance).
 * B2 mode: the REAL uya-agent.wasm (17 MB, full Uya C99 -> wasm32) runs on the
 *          c6os Linux ABI backend, headless, one-shot `hi`, against a real LLM.
 *
 * Why a worker: uya-agent's generated C calls `uya_wasm_syscall(...)` as a
 * synchronous function and expects an i64 back immediately.  On the browser
 * main thread `Atomics.wait` is forbidden, so this worker owns the wasm
 * instances and blocks in Atomics.wait whenever a syscall must wait for the
 * page or for the nested net worker.
 *
 * Threads / SABs:
 *   UI SAB  (posted to the page): terminal output ring + final status JSON.
 *   NET SAB (posted to web/net-worker.js): one synchronous RPC slot.
 *
 * The nested net worker is a second thread, so it keeps its event loop while
 * this worker is blocked.  It maps
 *   socket(41)/connect(42)/send(44)/recv(45)/sendto(46)/recvfrom(47)/
 *   getsockopt(55)/close(3)/poll(7)
 * onto a WebSocket<->TCP relay tunnel (tools/ws-relay/PROTOCOL.md) and answers
 * the guest's UDP:53 DNS query with DNS-over-HTTPS (application/dns-json),
 * re-encoded as a DNS wire reply.  The guest keeps its own TLS stack.
 *
 * The guest gets a small in-memory VFS (/etc/resolv.conf, /etc/hosts, $HOME,
 * the workspace, session files).  Nothing is written to real disk; API keys and
 * other secrets only live in this worker's memory and in the agent's linear
 * memory, and every byte that leaves this worker (terminal ring, status JSON)
 * is redacted first.
 */
'use strict';

/* ------------------------------------------------------------------------- */
/* UI SAB layout                                                             */
/* ------------------------------------------------------------------------- */
/* B3 adds two regions to the B0/B2 layout (the old pages only ever read the
 * offsets they are told about, so growing the SAB is backwards compatible):
 *
 *   IN   page -> worker keyboard bytes (xterm `onData` / `__tuiType`)
 *   DIAG worker -> page diagnostics; in TUI mode the worker's own log lines
 *        must NOT be mixed into the terminal byte stream, so they get their
 *        own ring and the page prints them to the console instead.
 */
const CTRL_INTS = 20;
const CTRL_BYTES = CTRL_INTS * 4;
const OUT_CAP = 256 * 1024;
const STATUS_CAP = 128 * 1024;
const IN_CAP = 64 * 1024;
const DIAG_CAP = 64 * 1024;
const OUT_OFF = CTRL_BYTES;
const STATUS_OFF = OUT_OFF + OUT_CAP;
const IN_OFF = STATUS_OFF + STATUS_CAP;
const DIAG_OFF = IN_OFF + IN_CAP;
const SAB_SIZE = DIAG_OFF + DIAG_CAP;

const I_STATE = 0;
const I_HEAD = 1;
const I_ACK = 2;
const I_READY = 3;
const I_STATUS_LEN = 4;
const I_WAITS = 5;
const I_ACK_TIMEOUTS = 6;
const I_PROGRESS = 7;
const I_IN_HEAD = 8;   // producer (page) writes; increments by bytes pushed
const I_IN_TAIL = 9;   // consumer (worker) writes; page reads for flow control
const I_WS_ROWS = 10;  // TIOCGWINSZ row count, written by the page
const I_WS_COLS = 11;  // TIOCGWINSZ column count, written by the page
const I_IN_EOF = 12;   // page saw the terminal close
const I_DIAG_HEAD = 13;
const I_DIAG_TAIL = 14;
const I_WIN_READS = 15;      // uya_win_read calls / bytes delivered
const I_WIN_READ_BYTES = 16;
const I_READ_CALLS = 17;     // sys_read(0) calls / bytes delivered
const I_READ_BYTES = 18;
const I_POLL_CALLS = 19;     // c6_wasm_poll_get calls

const STATE_RUNNING = 1;
const STATE_OK = 2;
const STATE_ERR = 3;

/* ------------------------------------------------------------------------- */
/* Net SAB layout (must match web/net-worker.js)                             */
/* ------------------------------------------------------------------------- */
const NET_CMD = Object.freeze({
  SOCKET: 1, CONNECT: 2, SEND: 3, RECV: 4, SENDTO: 5, RECVFROM: 6,
  CLOSE: 7, GETSOCKOPT: 8, POLL: 9, STATS: 10,
});
const NFC = Object.freeze({
  SEQ: 0, ACK: 1, KIND: 2, REQ_LEN: 3, RET: 4, RES_LEN: 5,
  AUX0: 6, AUX1: 7, AUX2: 8, AUX3: 9, ARG0: 10, READY: 18,
});
const NET_REQ_OFF = 128;
const NET_REQ_CAP = 64 * 1024;
const NET_RES_OFF = NET_REQ_OFF + NET_REQ_CAP;
const NET_RES_CAP = 256 * 1024;
const NET_SAB_SIZE = NET_RES_OFF + NET_RES_CAP;

/* c6os linear-memory scratch area (kernel WASM_MEM_LIMIT is 2 MiB). */
const C6 = Object.freeze({
  NAME: 0x158000, MODULE_BYTES: 0x150000, ARGV_PTRS: 0x159000, ARGV_TEXT: 0x159100,
  A: 0x180000, B: 0x188000, C: 0x18c000, POLL_ONE: 0x190000,
  TIMEVAL: 0x194000, TZ: 0x194020, CWD: 0x198000, STAT: 0x1a0000,
  SOCKADDR: 0x1a4000, ADDRLEN: 0x1a5000, PATH: 0x1a8000,
});

/* Linux x86-64 syscall helpers used by the C99 agent shim. */
const LX = Object.freeze({
  OPEN: 2, DUP: 32, ACCESS: 21, MKDIR: 83, SIGALTSTACK: 131, GETCWD: 79,
  SETSOCKOPT: 54, MMAP: 9, MPROTECT: 10, MUNMAP: 11, MADVISE: 28,
});

const E = Object.freeze({
  EBADF: -9, EAGAIN: -11, EFAULT: -14, EINVAL: -22, EIO: -5, EPIPE: -32,
  ENOSYS: -38, ERANGE: -34, ENOENT: -2, EISDIR: -21, ENOTDIR: -20,
  ENOMEM: -12, ENOTSUP: -95, ENOPROTOOPT: -92, EMSGSIZE: -90,
});

const SYSNAMES = {
  0: 'READ', 1: 'WRITE', 2: 'OPEN', 3: 'CLOSE', 5: 'FSTAT', 7: 'POLL',
  8: 'LSEEK', 9: 'MMAP', 10: 'MPROTECT', 11: 'MUNMAP', 12: 'BRK',
  21: 'ACCESS', 28: 'MADVISE', 32: 'DUP', 33: 'DUP2', 35: 'NANOSLEEP',
  39: 'GETPID', 41: 'SOCKET', 42: 'CONNECT', 44: 'SEND', 45: 'RECV',
  46: 'SENDTO', 47: 'RECVFROM', 54: 'SETSOCKOPT', 55: 'GETSOCKOPT',
  60: 'EXIT', 72: 'FCNTL', 79: 'GETCWD', 83: 'SIGALTSTACK', 96: 'GETTIMEOFDAY',
  186: 'GETTID', 228: 'CLOCK_GETTIME', 257: 'OPENAT',
};

const enc = new TextEncoder();
const statusDecoder = new TextDecoder();
const writeDecoder = new TextDecoder();

const sab = new SharedArrayBuffer(SAB_SIZE);
const ctrl = new Int32Array(sab, 0, CTRL_INTS);
const out = new Uint8Array(sab, OUT_OFF, OUT_CAP);
const statusArea = new Uint8Array(sab, STATUS_OFF, STATUS_CAP);
const inRing = new Uint8Array(sab, IN_OFF, IN_CAP);
const diagRing = new Uint8Array(sab, DIAG_OFF, DIAG_CAP);

let kernelModule = null;
let kernelInstance = null;
let hostExitCode = null;
let waitCalls = 0;
let ackTimeouts = 0;
let handshakeReady = false;

const syscalls = [];       // ordered {nr, ret} (B0 status field)
const syscallNumbers = []; // unique first-seen order
const syscallCounts = Object.create(null);
const syscallTrace = [];
let syscallCount = 0;

const writtenRaw = [];
let writtenBytes = 0;
const modules = new Map();
let nextModuleId = 1;

let mode = 'b0';
let cfg = null;
let configResolve = null;
const configPromise = new Promise((resolve) => { configResolve = resolve; });

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type !== 'b2-config') return;
  if (cfg) return;
  cfg = normalizeConfig(msg.config || {});
  mode = cfg.mode;
  configResolve(cfg);
};

function normalizeConfig(raw) {
  const env = {};
  if (raw && raw.env && typeof raw.env === 'object') {
    for (const key of Object.keys(raw.env)) {
      const value = raw.env[key];
      if (value === undefined || value === null) continue;
      env[String(key)] = String(value);
    }
  }
  const requestedMode = String((raw && raw.mode) || 'b0');
  const modeOut = requestedMode === 'real' || requestedMode === 'tui'
    ? requestedMode : 'b0';
  const argv = Array.isArray(raw.argv) && raw.argv.length
    ? raw.argv.map(String)
    : (modeOut === 'tui' ? ['uya-agent', '--tui'] : ['uya-agent', 'hi']);
  return {
    mode: modeOut,
    relayUrl: String(raw.relayUrl || ''),
    dohEndpoints: Array.isArray(raw.dohEndpoints) ? raw.dohEndpoints.map(String) : [],
    agentUrl: String(raw.agentUrl || 'wasm/agent.wasm'),
    env,
    argv,
    rows: Number(raw.rows) > 0 ? Math.floor(Number(raw.rows)) : 0,
    cols: Number(raw.cols) > 0 ? Math.floor(Number(raw.cols)) : 0,
    home: String(raw.home || '/home/user'),
    workspace: String(raw.workspace || '/home/user/workspace'),
    files: raw.files && typeof raw.files === 'object' ? raw.files : {},
  };
}

function isRealMode() { return mode === 'real' || mode === 'tui'; }
function isTui() { return mode === 'tui'; }
function logTag() { return mode === 'tui' ? 'tui' : (mode === 'real' ? 'b2' : 'b0'); }

/* ------------------------------------------------------------------------- */
/* Secrets: everything published outside this worker is redacted              */
/* ------------------------------------------------------------------------- */
function secretValues() {
  if (!isRealMode() || !cfg) return [];
  const values = [];
  const env = cfg.env || {};
  for (const key of Object.keys(env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key) && env[key] && env[key].length >= 4) {
      values.push(env[key]);
    }
  }
  return values;
}

function redactAll(text) {
  let s = String(text == null ? '' : text)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  for (const secret of secretValues()) s = s.split(secret).join('<redacted>');
  return s
    .replace(/\bsk-[A-Za-z0-9._-]{8,}/g, '<redacted-key>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '<redacted-session>');
}

/* ------------------------------------------------------------------------- */
/* UI SAB helpers (same logic as B0)                                         */
/* ------------------------------------------------------------------------- */
function countWait(result) {
  waitCalls++;
  Atomics.store(ctrl, I_WAITS, waitCalls);
  return result;
}

function waitReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Atomics.load(ctrl, I_READY) !== 1) {
    const remain = deadline - Date.now();
    if (remain <= 0) return false;
    countWait(Atomics.wait(ctrl, I_READY, 0, remain));
  }
  return true;
}

function waitAck(targetHead, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let ack = Atomics.load(ctrl, I_ACK);
  while (ack < targetHead) {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      ackTimeouts++;
      Atomics.store(ctrl, I_ACK_TIMEOUTS, ackTimeouts);
      return false;
    }
    countWait(Atomics.wait(ctrl, I_ACK, ack, remain));
    ack = Atomics.load(ctrl, I_ACK);
  }
  return true;
}

function say(text) {
  // Redact before the bytes can reach the page DOM / DevTools console.
  const safe = isRealMode() ? redactAll(text) : String(text);
  if (isTui()) {
    // TUI: diagnostics must not land in the terminal ring (they would be
    // written into xterm between frames and corrupt the screen), so they go to
    // a separate ring the page prints to its console.
    diagWrite(enc.encode('\n[host] ' + safe));
    return;
  }
  const bytes = enc.encode(safe);
  let off = 0;
  while (off < bytes.length) {
    const head = Atomics.load(ctrl, I_HEAD);
    const ack = Atomics.load(ctrl, I_ACK);
    const inFlight = head - ack;
    const free = OUT_CAP - inFlight;
    if (free <= 0) {
      waitAck(head, 5000);
      continue;
    }
    const n = Math.min(bytes.length - off, free, 16384);
    for (let i = 0; i < n; i++) out[(head + i) % OUT_CAP] = bytes[off + i];
    Atomics.store(ctrl, I_HEAD, head + n);
    Atomics.notify(ctrl, I_HEAD);
    waitAck(head + n, 10000);
    off += n;
  }
}

/* Terminal bytes -> OUT ring.  No decode/re-encode: ANSI frames and UTF-8 text
 * must reach xterm byte-for-byte.  Secrets are still scrubbed at byte level
 * (the API key must never be able to appear on the screen, even if the agent
 * echoed a request). */
const secretBytesCache = { sig: '', list: [] };
function secretByteList() {
  const values = secretValues();
  const sig = values.join('\u0000');
  if (secretBytesCache.sig === sig) return secretBytesCache.list;
  secretBytesCache.sig = sig;
  secretBytesCache.list = values.map((v) => enc.encode(v)).filter((b) => b.length >= 4);
  return secretBytesCache.list;
}

function replaceBytes(hay, needle, repl) {
  if (!needle.length) return hay;
  let outBuf = null;
  let copied = 0;
  let i = 0;
  while (i <= hay.length - needle.length) {
    let hit = true;
    for (let k = 0; k < needle.length; k++) {
      if (hay[i + k] !== needle[k]) { hit = false; break; }
    }
    if (!hit) { i++; continue; }
    if (!outBuf) outBuf = [];
    if (i > copied) outBuf.push(hay.subarray(copied, i));
    outBuf.push(repl);
    i += needle.length;
    copied = i;
  }
  if (!outBuf) return hay;
  if (copied < hay.length) outBuf.push(hay.subarray(copied));
  let total = 0;
  for (const part of outBuf) total += part.length;
  const joined = new Uint8Array(total);
  let off = 0;
  for (const part of outBuf) { joined.set(part, off); off += part.length; }
  return joined;
}

function termWrite(bytes) {
  if (!bytes.length) return;
  let data = bytes;
  const secrets = secretByteList();
  if (secrets.length) {
    const repl = enc.encode('<redacted>');
    for (const secret of secrets) data = replaceBytes(data, secret, repl);
  }
  let off = 0;
  while (off < data.length) {
    const head = Atomics.load(ctrl, I_HEAD);
    const ack = Atomics.load(ctrl, I_ACK);
    const free = OUT_CAP - (head - ack);
    if (free <= 0) {
      waitAck(head, 5000);
      continue;
    }
    const n = Math.min(data.length - off, free, 32768);
    for (let i = 0; i < n; i++) out[(head + i) % OUT_CAP] = data[off + i];
    Atomics.store(ctrl, I_HEAD, head + n);
    Atomics.notify(ctrl, I_HEAD);
    waitAck(head + n, 10000);
    off += n;
  }
}

/* Diagnostics ring: best effort, drop on overflow (never block the worker). */
function diagWrite(bytes) {
  let off = 0;
  while (off < bytes.length) {
    const head = Atomics.load(ctrl, I_DIAG_HEAD);
    const tail = Atomics.load(ctrl, I_DIAG_TAIL);
    const free = DIAG_CAP - (head - tail);
    if (free <= 0) return;
    const n = Math.min(bytes.length - off, free);
    for (let i = 0; i < n; i++) diagRing[(head + i) % DIAG_CAP] = bytes[off + i];
    Atomics.store(ctrl, I_DIAG_HEAD, head + n);
    off += n;
  }
}

/* ------------------------------------------------------------------------- */
/* TUI: keyboard input ring + window size                                    */
/* ------------------------------------------------------------------------- */
const READ_WAIT_MAX_MS = 300000;
let stdinNonblocking = false;
let stdinEofSeen = false;

function inputPending() {
  const head = Atomics.load(ctrl, I_IN_HEAD);
  const tail = Atomics.load(ctrl, I_IN_TAIL);
  return Math.max(0, head - tail);
}

function inputEof() {
  return stdinEofSeen || Atomics.load(ctrl, I_IN_EOF) === 1;
}

/* Copy up to `len` keyboard bytes out of the SAB rings into guest memory.
 *
 * `mem` defaults to the *kernel's* linear memory: the c6os `read()` bridge
 * copies into its own scratch page and then copyOut()s to the agent.  The
 * Win32 console shim (`uya_win_read`) is called with an **agent** pointer
 * instead and must pass the agent memory view — mixing the two silently
 * filled the wrong buffer and returned 0 bytes forever. */
function inputRead(ptr, len, mem) {
  if (!len || !ptr) return 0;
  const head = Atomics.load(ctrl, I_IN_HEAD);
  const tail = Atomics.load(ctrl, I_IN_TAIL);
  const avail = Math.max(0, Math.min(head - tail, IN_CAP));
  if (avail <= 0) return 0;
  const n = Math.min(len, avail);
  const dst = mem || kernelMem();
  if (ptr < 0 || ptr + n > dst.length) return E.EFAULT;
  for (let i = 0; i < n; i++) dst[ptr + i] = inRing[(tail + i) % IN_CAP];
  Atomics.store(ctrl, I_IN_TAIL, tail + n);
  Atomics.notify(ctrl, I_IN_TAIL);
  return n;
}

function inputsBlockingWait(deadline) {
  for (;;) {
    if (inputPending() > 0) return true;
    if (inputEof()) return false;
    const remain = deadline - Date.now();
    if (remain <= 0) return false;
    const head = Atomics.load(ctrl, I_IN_HEAD);
    countWait(Atomics.wait(ctrl, I_IN_HEAD, head, Math.min(remain, 250)));
  }
}

/* Win32 console size for the wasm agent (wincon_size): out[0]=cols,
 * out[1]=rows, nonzero return = success.  The page owns the real size. */
function agentWinSize(outPtr) {
  if (!isTui()) return 1;
  const ptr = num(outPtr) >>> 0;
  if (!ptr || ptr + 8 > agentBytes().length) return 0;
  const size = ttyWindowSize();
  const view = agentView();
  view.setInt32(ptr, size.cols, true);
  view.setInt32(ptr + 4, size.rows, true);
  return 1;
}

/* Win32 console read for the wasm agent (wincon_read): >0 bytes copied,
 * 0 = real EOF, -1 = no data this round.  timeout_ms > 0 may block; the TUI's
 * tui_poll_keys() passes its wait budget and expects -1 on timeout. */
function agentWinRead(bufPtr, cap, timeoutMs) {
  if (!isTui()) return -1;
  const ptr = num(bufPtr) >>> 0;
  const max = Math.min(num(cap) | 0, 4096);
  if (!ptr || max <= 0 || ptr + max > agentBytes().length) return -1;
  const calls = (Atomics.add(ctrl, I_WIN_READS, 1) + 1);
  const first = inputRead(ptr, max, agentBytes());
  if (first > 0) {
    Atomics.add(ctrl, I_WIN_READ_BYTES, first);
    if (calls <= 5 || calls % 200 === 0) {
      say('[tui] win_read #' + calls + ' cap=' + max + ' timeout=' + (num(timeoutMs) | 0) +
        ' -> ' + first + '\n');
    }
    return first;
  }
  if (inputEof()) return 0;
  const wait = num(timeoutMs) | 0;
  if (wait <= 0) return -1;
  const deadline = Date.now() + Math.min(wait, READ_WAIT_MAX_MS);
  if (!inputsBlockingWait(deadline)) return inputEof() ? 0 : -1;
  const got = inputRead(ptr, max, agentBytes());
  if (got > 0) {
    Atomics.add(ctrl, I_WIN_READ_BYTES, got);
    return got;
  }
  return inputEof() ? 0 : -1;
}

function ttyWindowSize() {
  let rows = Atomics.load(ctrl, I_WS_ROWS);
  let cols = Atomics.load(ctrl, I_WS_COLS);
  if (!(rows > 0)) rows = 24;
  if (!(cols > 0)) cols = 80;
  if (rows > 512) rows = 512;
  if (cols > 512) cols = 512;
  return { rows, cols };
}

function progress(code) {
  Atomics.store(ctrl, I_PROGRESS, code | 0);
}

function publishStatus(obj) {
  progress(90);
  let json;
  try {
    json = enc.encode(JSON.stringify(obj));
  } catch (err) {
    json = enc.encode(JSON.stringify({ ok: false, error: 'status json: ' + err }));
  }
  const len = Math.min(json.length, STATUS_CAP);
  statusArea.set(json.subarray(0, len), 0);
  Atomics.store(ctrl, I_STATUS_LEN, len);
}

function finish(state, obj) {
  publishStatus(obj);
  progress(92);
  Atomics.store(ctrl, I_STATE, state);
  progress(93);
  Atomics.notify(ctrl, I_STATE);
}

/* ------------------------------------------------------------------------- */
/* Memory helpers                                                            */
/* ------------------------------------------------------------------------- */
function kernelMem() {
  if (!kernelInstance) throw new Error('kernel memory requested before instantiation');
  return new Uint8Array(kernelInstance.exports.memory.buffer);
}

function kernelView() {
  if (!kernelInstance) throw new Error('kernel memory requested before instantiation');
  return new DataView(kernelInstance.exports.memory.buffer);
}

function asBig(x) { return typeof x === 'bigint' ? x : BigInt(x || 0); }
function num(x) { return Number(BigInt.asIntN(64, asBig(x))); }
function u32(x) { return num(x) >>> 0; }

function cstrFromMemory(bytesView, ptr, max) {
  let end = ptr;
  const limit = Math.min(bytesView.length, ptr + (max || 4096));
  while (end < limit && bytesView[end] !== 0) end++;
  return new TextDecoder().decode(bytesView.subarray(ptr, end));
}

function kcopyIn(dst, src) {
  const mem = kernelMem();
  if (!src.length) return;
  if (dst < 0 || dst + src.length > mem.length) throw new Error('kernel copyIn out of range');
  mem.set(src, dst);
}

function kread(ptr, len) {
  const mem = kernelMem();
  const off = ptr >>> 0;
  const n = Math.min(Math.max(0, len | 0), Math.max(0, mem.length - off));
  return mem.slice(off, off + n);
}

/* ------------------------------------------------------------------------- */
/* Nested net worker                                                         */
/* ------------------------------------------------------------------------- */
let netWorker = null;
let netCtrl = null;
let netReq = null;
let netRes = null;
let netSeq = 0;
let netBroken = false;
let netConfigOk = false;

function startNetWorker(config) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker('net-worker.js');
    } catch (err) {
      reject(new Error('cannot start web/net-worker.js: ' + err));
      return;
    }
    netWorker = worker;
    const netSab = new SharedArrayBuffer(NET_SAB_SIZE);
    netCtrl = new Int32Array(netSab, 0, 32);
    netReq = new Uint8Array(netSab, NET_REQ_OFF, NET_REQ_CAP);
    netRes = new Uint8Array(netSab, NET_RES_OFF, NET_RES_CAP);
    const timer = setTimeout(() => reject(new Error('net worker did not become ready')), 15000);
    worker.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'b2-net-ready') {
        clearTimeout(timer);
        netConfigOk = true;
        resolve(msg);
      } else if (msg.type === 'b2-net-fatal') {
        netBroken = true;
        say('[b2] net worker fatal: ' + msg.error + '\n');
      }
    };
    worker.onerror = (event) => {
      netBroken = true;
      say('[b2] net worker error: ' + ((event && event.message) || '') + '\n');
    };
    worker.postMessage({ type: 'b2-net-config', config, sab: netSab });
  });
}

function netRequest(kind, args, reqBytes, timeoutMs) {
  if (!netCtrl || netBroken) return { ret: E.EIO, buf: new Uint8Array(0) };
  const req = reqBytes || new Uint8Array(0);
  if (req.length > NET_REQ_CAP) return { ret: E.EMSGSIZE, buf: new Uint8Array(0) };
  const seq = ++netSeq;
  netReq.set(req, 0);
  for (let i = 0; i < 8; i++) netCtrl[NFC.ARG0 + i] = Number(args[i] || 0) | 0;
  netCtrl[NFC.REQ_LEN] = req.length;
  netCtrl[NFC.KIND] = kind;
  Atomics.store(netCtrl, NFC.SEQ, seq);
  Atomics.notify(netCtrl, NFC.SEQ);
  const deadline = Date.now() + (timeoutMs || 60000);
  let ack = Atomics.load(netCtrl, NFC.ACK);
  while (ack < seq) {
    if (Date.now() > deadline) {
      netBroken = true;
      say('[b2] net worker request timed out (kind=' + kind + ')\n');
      return { ret: E.EIO, buf: new Uint8Array(0) };
    }
    countWait(Atomics.wait(netCtrl, NFC.ACK, ack, 100));
    ack = Atomics.load(netCtrl, NFC.ACK);
  }
  const ret = netCtrl[NFC.RET] | 0;
  const len = Math.min(Math.max(0, netCtrl[NFC.RES_LEN] | 0), NET_RES_CAP);
  const buf = netRes.slice(0, len);
  return {
    ret,
    buf,
    aux0: netCtrl[NFC.AUX0] | 0,
    aux1: netCtrl[NFC.AUX1] | 0,
    aux2: netCtrl[NFC.AUX2] | 0,
    aux3: netCtrl[NFC.AUX3] | 0,
  };
}

/* ------------------------------------------------------------------------- */
/* Virtual file system                                                       */
/* ------------------------------------------------------------------------- */
const O_CREAT = 0x40;
const O_TRUNC = 0x200;
const O_APPEND = 0x400;
const O_DIRECTORY = 0x10000;
const S_IFREG = 0x8000;
const S_IFDIR = 0x4000;
const S_IFCHR = 0x2000;

const vfs = new Map();       // absolute path -> { dir, data, mode, mtime }
const openFiles = new Map(); // fd -> { path, pos, flags, readable, writable, append, dir }
const fdKinds = new Map();   // fd -> 'file' | 'socket'
let nextFd = 3;
const fsStats = { opens: 0, reads: 0, writes: 0, missing: 0, paths: [] };

function allocFd() {
  while (fdKinds.has(nextFd)) nextFd++;
  const fd = nextFd++;
  return fd;
}

function noteFsPath(path) {
  if (fsStats.paths.length < 48 && !fsStats.paths.includes(path)) fsStats.paths.push(path);
}

function normPath(base, value) {
  let path = String(value || '');
  if (!path.startsWith('/')) path = String(base || '/').replace(/\/+$/, '') + '/' + path;
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return '/' + parts.join('/');
}

function dirname(path) {
  const idx = String(path).lastIndexOf('/');
  return idx <= 0 ? '/' : String(path).slice(0, idx);
}

function vfsPut(path, text, mode) {
  const data = typeof text === 'string' ? enc.encode(text) : new Uint8Array(text);
  vfs.set(path, { dir: false, data, mode: mode || (S_IFREG | 0o644), mtime: Math.floor(Date.now() / 1000) });
}

function vfsMkdir(path) {
  vfs.set(path, { dir: true, data: new Uint8Array(0), mode: S_IFDIR | 0o755, mtime: Math.floor(Date.now() / 1000) });
}

function seedVfs(config) {
  const home = config.home || '/home/user';
  const workspace = config.workspace || home + '/workspace';
  vfsMkdir('/');
  for (const dir of ['/etc', '/tmp', '/dev', '/home', home, workspace,
    home + '/.uya-agent', home + '/.config', home + '/.cache', '/etc/ssl', '/etc/ssl/certs']) {
    vfsMkdir(dir);
  }
  // The agent's resolver reads this file in full (not just the first 512
  // bytes) and takes the first IPv4 nameserver; UDP:53 to it is answered by
  // the nested net worker with DoH, so no real UDP is needed.
  vfsPut('/etc/resolv.conf',
    'nameserver 127.0.0.1\noptions timeout:5 attempts:2\n');
  vfsPut('/etc/hosts', '127.0.0.1 localhost\n::1 localhost\n');
  vfsPut('/etc/hostname', 'c6os-wasm\n');
  // TUI 首次请求时 tls_noise_mute 会把 fd 2 重定向到 /dev/null（dup2 往返）。
  // 没有这个字符设备时 open 失败，TLS 的 [HS] 噪声会直接刷进 TUI 帧。
  vfsPut('/dev/null', '', S_IFCHR | 0o666);
  vfs.get('/dev/null').nullDevice = true;
  if (config.files && typeof config.files === 'object') {
    for (const name of Object.keys(config.files)) {
      const value = config.files[name];
      if (typeof value === 'string') vfsPut(normPath('/', name), value);
    }
  }
  fsStats.cwd = workspace;
  fsStats.home = home;
  say('[b2] vfs: ' + vfs.size + ' entries, cwd=' + workspace + '\n');
}

function vfsStat(path) {
  const ent = vfs.get(path);
  if (ent) return ent;
  // Parent directories implicitly exist for any known file.
  for (const key of vfs.keys()) {
    if (key.startsWith(path + '/')) {
      return { dir: true, data: new Uint8Array(0), mode: S_IFDIR | 0o755, mtime: 0 };
    }
  }
  return null;
}

function fillStat(ptr, ent, sizeHint) {
  const view = kernelView();
  const mem = kernelMem();
  const cap = mem.length - (ptr >>> 0);
  if (cap < 144) return false;
  mem.fill(0, ptr, ptr + 144);
  const size = ent && !ent.dir ? (sizeHint === undefined ? ent.data.length : sizeHint) : 0;
  const mode = ent ? ent.mode : (S_IFREG | 0o644);
  view.setBigInt64(ptr, 1n, true);              // st_dev
  view.setBigInt64(ptr + 8, 1n, true);          // st_ino
  view.setBigInt64(ptr + 16, 1n, true);         // st_nlink
  view.setUint32(ptr + 24, mode, true);         // st_mode
  view.setUint32(ptr + 28, 1000, true);         // st_uid
  view.setUint32(ptr + 32, 1000, true);         // st_gid
  view.setBigInt64(ptr + 40, 0n, true);         // st_rdev
  view.setBigInt64(ptr + 48, BigInt(size), true);      // st_size
  view.setBigInt64(ptr + 56, 4096n, true);      // st_blksize
  view.setBigInt64(ptr + 64, BigInt(Math.ceil(size / 512)), true); // st_blocks
  const now = Date.now();
  const sec = Math.floor(now / 1000);
  const nsec = (now % 1000) * 1000000;
  for (const off of [72, 88, 104]) {
    view.setBigInt64(ptr + off, BigInt(sec), true);
    view.setBigInt64(ptr + off + 8, BigInt(nsec), true);
  }
  return true;
}

function fsOpen(dirfd, pathPtr, pathLen, flags, openMode) {
  const raw = cstrFromMemory(kernelMem(), pathPtr, Math.max(0, pathLen) + 1);
  let base = fsStats.cwd || '/';
  if (dirfd !== -100) {
    const dirRec = openFiles.get(dirfd);
    if (dirRec && dirRec.path) base = dirRec.dir ? dirRec.path : dirname(dirRec.path);
  }
  let path = normPath(base, raw);
  // wincon_null_device() returns "NUL" for the Windows target this wasm agent
  // is built for; treat it as the same writable-and-discard char device.
  if (/^nul(::|$)/i.test(raw.trim())) path = '/dev/null';
  noteFsPath(path);
  fsStats.opens++;
  let ent = vfs.get(path);
  if (!ent) ent = vfsStat(path);
  if (!ent) {
    if (flags & O_CREAT) {
      vfs.set(path, { dir: false, data: new Uint8Array(0), mode: S_IFREG | (openMode || 0o644), mtime: 0 });
      ent = vfs.get(path);
    } else {
      fsStats.missing++;
      return E.ENOENT;
    }
  }
  if (ent.dir && !(flags & O_DIRECTORY)) {
    // Opening a directory read-only is legal on Linux; read() on it fails.
    if ((flags & 3) !== 0) return E.EISDIR;
  }
  const access = flags & 3;
  const rec = {
    path,
    pos: (flags & O_APPEND) ? ent.data.length : 0,
    flags,
    readable: access === 0 || access === 2,
    writable: access === 1 || access === 2,
    append: Boolean(flags & O_APPEND),
    dir: ent.dir,
  };
  if (ent.dir && (flags & 3) === 0 && (flags & O_TRUNC)) return E.EISDIR;
  if (!ent.dir && (flags & O_TRUNC) && (access === 1 || access === 2)) {
    ent.data = new Uint8Array(0);
    rec.pos = 0;
  }
  const fd = allocFd();
  openFiles.set(fd, rec);
  fdKinds.set(fd, 'file');
  return fd;
}

function fsRead(fd, bufPtr, len) {
  const rec = openFiles.get(fd);
  if (!rec) return E.EBADF;
  if (rec.dir) return E.EISDIR;
  if (!rec.readable) return E.EBADF;
  fsStats.reads++;
  const ent = vfs.get(rec.path);
  if (!ent) return E.EIO;
  if (ent.nullDevice) return 0;         // /dev/null: EOF forever
  const remain = ent.data.length - rec.pos;
  if (remain <= 0) return 0;
  const n = Math.min(Math.max(0, len), remain);
  kcopyIn(bufPtr, ent.data.subarray(rec.pos, rec.pos + n));
  rec.pos += n;
  return n;
}

function fsWrite(fd, bufPtr, len) {
  const rec = openFiles.get(fd);
  if (!rec) return E.EBADF;
  if (rec.dir) return E.EISDIR;
  if (!rec.writable) return E.EBADF;
  fsStats.writes++;
  const ent = vfs.get(rec.path);
  if (!ent) return E.EIO;
  const n = Math.max(0, len);
  if (ent.nullDevice) {
    // /dev/null: accept and discard (tls_noise_mute writes its noise here).
    if (n && bufPtr >>> 0) kread(bufPtr, Math.min(n, 1 << 20));
    return n;
  }
  const data = kread(bufPtr, n);
  const pos = rec.append ? ent.data.length : rec.pos;
  const size = Math.max(ent.data.length, pos + data.length);
  const next = new Uint8Array(size);
  next.set(ent.data, 0);
  next.set(data, pos);
  ent.data = next;
  rec.pos = pos + data.length;
  return data.length;
}

function fsClose(fd) {
  if (fd >= 0 && fd <= 2) return 0;
  if (!fdKinds.has(fd)) return E.EBADF;
  openFiles.delete(fd);
  fdKinds.delete(fd);
  return 0;
}

function fsFstat(fd, ptr) {
  if (fd === 1 || fd === 2 || fd === 0) {
    const mem = kernelMem();
    if (mem.length - (ptr >>> 0) < 144) return E.EFAULT;
    mem.fill(0, ptr, ptr + 144);
    kernelView().setUint32(ptr + 24, S_IFCHR | 0o666, true);
    kernelView().setUint32(ptr + 16, 1, true);
    return 0;
  }
  const rec = openFiles.get(fd);
  if (!rec) return E.EBADF;
  const ent = vfs.get(rec.path) || { dir: rec.dir, mode: rec.dir ? S_IFDIR | 0o755 : S_IFREG | 0o644, data: new Uint8Array(0) };
  return fillStat(ptr, ent) ? 0 : E.EFAULT;
}

function fsLseek(fd, off, whence) {
  const rec = openFiles.get(fd);
  if (!rec) return BigInt(E.EBADF);
  const ent = vfs.get(rec.path);
  const size = ent ? ent.data.length : 0;
  let base = 0;
  if (whence === 1) base = rec.pos;
  else if (whence === 2) base = size;
  else if (whence !== 0) return BigInt(E.EINVAL);
  const pos = base + num(off);
  if (pos < 0) return BigInt(E.EINVAL);
  rec.pos = pos;
  return BigInt(pos);
}

function fsGetcwd(bufPtr, len) {
  const cwd = fsStats.cwd || '/home/user/workspace';
  const bytes = enc.encode(cwd + '\0');
  if (len >>> 0 < bytes.length) return E.ERANGE;
  kcopyIn(bufPtr, bytes);
  return cwd.length;
}

/* readlinkat(267): the browser VFS has no symlink objects yet.  Resolve the
 * path so missing entries get ENOENT (the common /proc/self/exe probe), and
 * report ENOSYS for anything that would need a real host readlink channel
 * instead of silently fabricating a target. */
function fsReadlinkat(dirfd, pathPtr, pathLen, bufPtr, bufsiz) {
  const raw = cstrFromMemory(kernelMem(), pathPtr, Math.max(0, pathLen) + 1);
  let base = fsStats.cwd || '/';
  if (dirfd !== -100) {
    const dirRec = openFiles.get(dirfd);
    if (!dirRec || !dirRec.path) return E.EBADF;
    base = dirRec.dir ? dirRec.path : dirname(dirRec.path);
  }
  const path = normPath(base, raw);
  const ent = vfs.get(path) || vfsStat(path);
  if (!ent) return E.ENOENT;
  if (typeof ent.symlink === 'string') {
    const bytes = enc.encode(ent.symlink);
    const n = Math.min(bytes.length, bufsiz >>> 0);
    kcopyIn(bufPtr, bytes.subarray(0, n));
    return n;
  }
  return E.ENOSYS;
}

/* M3 path metadata over the in-page VFS.  These channels receive kernel
 * linear-memory offsets from the canonical linux_syscall entry. */
function fsResolve(dirfd, pathPtr, pathLen) {
  const raw = cstrFromMemory(kernelMem(), pathPtr, Math.max(0, pathLen) + 1);
  let base = fsStats.cwd || '/';
  if (dirfd !== -100) {
    const dirRec = openFiles.get(dirfd);
    if (!dirRec || !dirRec.path) return { err: E.EBADF };
    base = dirRec.dir ? dirRec.path : dirname(dirRec.path);
  }
  return { path: normPath(base, raw), raw };
}

function fsMkdir(dirfd, pathPtr, pathLen, mode) {
  const r = fsResolve(dirfd, pathPtr, pathLen);
  if (r.err !== undefined) return r.err;
  if (vfsStat(r.path)) return E.EEXIST;
  if (!vfsStat(dirname(r.path))) return E.ENOENT;
  vfs.set(r.path, {
    dir: true,
    data: new Uint8Array(0),
    mode: S_IFDIR | ((mode >>> 0) & 0o7777),
    mtime: Math.floor(Date.now() / 1000),
  });
  return 0;
}

function fsStat(dirfd, pathPtr, pathLen, flags, ptr) {
  const r = fsResolve(dirfd, pathPtr, pathLen);
  if (r.err !== undefined) return r.err;
  const ent = vfsStat(r.path);
  if (!ent) return E.ENOENT;
  return fillStat(ptr, ent) ? 0 : E.EFAULT;
}

function fsAccess(dirfd, pathPtr, pathLen, mode, flags) {
  if ((mode >>> 0) & ~7) return E.EINVAL;
  const r = fsResolve(dirfd, pathPtr, pathLen);
  if (r.err !== undefined) return r.err;
  // The browser VFS has no uid/gid ownership: existence is the access answer,
  // matching a world-readable tree.
  return vfsStat(r.path) ? 0 : E.ENOENT;
}

function fsGetdents64(fd, bufPtr, count) {
  const rec = openFiles.get(fd);
  if (!rec) return E.EBADF;
  if (!rec.dir) return E.ENOTDIR;
  const cap = count >>> 0;
  if (!cap) return 0;
  if (kernelMem().length - (bufPtr >>> 0) < cap) return E.EFAULT;
  if (!rec.dirents) {
    rec.dirents = [{ name: '.', type: 4 }, { name: '..', type: 4 }];
    const prefix = rec.path === '/' ? '/' : rec.path + '/';
    for (const key of Array.from(vfs.keys()).sort()) {
      if (!key.startsWith(prefix) || key === rec.path) continue;
      const rest = key.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      const ent = vfs.get(key);
      rec.dirents.push({
        name: rest,
        type: ent && ent.dir ? 4 : (ent && typeof ent.symlink === 'string' ? 10 : 8),
      });
    }
    rec.direntIndex = 0;
  }
  let written = 0;
  const view = kernelView();
  while (rec.direntIndex < rec.dirents.length) {
    const ent = rec.dirents[rec.direntIndex];
    const name = enc.encode(ent.name);
    const reclen = (19 + name.length + 1 + 7) & ~7;
    if (written + reclen > cap) break;
    const p = (bufPtr >>> 0) + written;
    view.setBigUint64(p, BigInt(rec.direntIndex + 1), true);   // d_ino
    view.setBigInt64(p + 8, BigInt(rec.direntIndex + 1), true); // d_off
    view.setUint16(p + 16, reclen, true);
    view.setUint8(p + 18, ent.type & 0xff);
    kcopyIn(p + 19, name);
    kernelMem()[p + 19 + name.length] = 0;
    written += reclen;
    rec.direntIndex += 1;
  }
  return written;
}

/* ------------------------------------------------------------------------- */
/* Agent (guest) argv / envp / helpers                                       */
/* ------------------------------------------------------------------------- */
let agentInstance = null;
let agentRec = null;
let agentEnvpPtr = 0;
let agentArgc = 0;
let agentArgvPtr = 0;
let envCount = 0;
let envAreaEnd = 0;
let stagedEnv = Object.create(null);
const extraAgentEnv = new Map();
// Keys removed with unsetenv() after envp was staged.  The envp bytes cannot be
// rewritten safely (the guest may hold interior pointers), so getenv() filters
// on this set instead; setenv() clears an entry when it re-adds the key.
const unsetAgentEnv = new Set();

const ENV_KEYS = [
  'UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY', 'UYA_AGENT_MODEL', 'UYA_AGENT_API',
  'UYA_AGENT_CONTEXT_WINDOW', 'UYA_AGENT_REASONING_EFFORT', 'UYA_AGENT_PROVIDER',
  'UYA_AGENT_WORKSPACE', 'UYA_AGENT_TITLE',
  'UYA_BIN', 'HOME', 'PATH', 'NO_COLOR', 'TERM', 'LANG',
];

function ensureAgentCapacity(mem, need) {
  if (mem.buffer.byteLength >= need) return;
  const pages = Math.ceil((need - mem.buffer.byteLength) / 65536);
  mem.grow(pages);
}

function agentBytes() {
  if (!agentInstance) throw new Error('agent memory requested before instantiation');
  return new Uint8Array(agentInstance.exports.memory.buffer);
}

function agentView() {
  if (!agentInstance) throw new Error('agent memory requested before instantiation');
  return new DataView(agentInstance.exports.memory.buffer);
}

function agentCstr(ptr, cap, max) {
  const bytes = agentBytes();
  const start = ptr >>> 0;
  let end = start;
  const limit = Math.min(bytes.length, start + (cap || 4096));
  while (end < limit && bytes[end] !== 0) end++;
  return new TextDecoder().decode(bytes.subarray(start, end));
}

function buildStagedEnv() {
  stagedEnv = Object.create(null);
  unsetAgentEnv.clear(); // a full re-stage reads the current env again
  const env = (cfg && cfg.env) || {};
  for (const key of ENV_KEYS) {
    if (env[key] !== undefined) stagedEnv[key] = env[key];
  }
  // Non-secret defaults (never API settings).  TUI mode must look like a real
  // xterm: TERM=xterm-256color, colors on (NO_COLOR must be *absent*: the agent
  // treats its presence as "no color"), UYA_AGENT_TUI=1.
  if (isTui()) {
    if (stagedEnv.UYA_AGENT_TUI === undefined) stagedEnv.UYA_AGENT_TUI = '1';
    if (stagedEnv.UYA_AGENT_TITLE === undefined) stagedEnv.UYA_AGENT_TITLE = '1';
    if (stagedEnv.TERM === undefined) stagedEnv.TERM = 'xterm-256color';
  } else {
    if (stagedEnv.UYA_AGENT_TUI === undefined) stagedEnv.UYA_AGENT_TUI = '0';
    if (stagedEnv.UYA_AGENT_TITLE === undefined) stagedEnv.UYA_AGENT_TITLE = '0';
    if (stagedEnv.NO_COLOR === undefined) stagedEnv.NO_COLOR = '1';
    if (stagedEnv.TERM === undefined) stagedEnv.TERM = 'dumb';
  }
  if (stagedEnv.HOME === undefined) stagedEnv.HOME = (cfg && cfg.home) || '/home/user';
  if (stagedEnv.PATH === undefined) stagedEnv.PATH = '/bin:/usr/bin';
  if (stagedEnv.LANG === undefined) stagedEnv.LANG = 'C.UTF-8';
  if (stagedEnv.UYA_AGENT_WORKSPACE === undefined && cfg && cfg.workspace) {
    stagedEnv.UYA_AGENT_WORKSPACE = cfg.workspace;
  }
  for (const [key, value] of extraAgentEnv.entries()) stagedEnv[key] = value;
}

function stageAgentArgvEnv(rec, argv) {
  const mem = rec.instance.exports.memory;
  const base = rec.base;
  const list = argv && argv.length ? argv : ['uya-agent', 'hi'];
  rec.argv = list;
  rec.argc = list.length;
  rec.argvPtr = base;
  rec.envpPtr = base + (list.length + 1) * 8; // agent main() hardcodes *8 (x86-64)
  agentArgvPtr = rec.argvPtr;
  agentEnvpPtr = rec.envpPtr;
  agentArgc = list.length;
  buildStagedEnv();
  ensureAgentCapacity(mem, base + 0x4000);
  const ag = () => new Uint8Array(mem.buffer);
  const av = () => new DataView(mem.buffer);
  let off = base + 0x1000;
  for (let i = 0; i < list.length; i++) {
    const bytes = enc.encode(list[i] + '\0');
    ensureAgentCapacity(mem, off + bytes.length + 0x1000);
    ag().set(bytes, off);
    av().setUint32(rec.argvPtr + i * 4, off, true);
    off += bytes.length;
  }
  av().setUint32(rec.argvPtr + list.length * 4, 0, true);
  off = base + 0x2000;
  envCount = 0;
  for (const key of Object.keys(stagedEnv)) {
    if (envCount >= 60) break;
    const bytes = enc.encode(key + '=' + stagedEnv[key] + '\0');
    ensureAgentCapacity(mem, off + bytes.length + 0x1000);
    ag().set(bytes, off);
    av().setUint32(rec.envpPtr + envCount * 4, off, true);
    off += bytes.length;
    envCount++;
  }
  av().setUint32(rec.envpPtr + envCount * 4, 0, true);
  envAreaEnd = off;
  say('[b2] agent env keys=' + Object.keys(stagedEnv).join(',') +
    ' argv=' + JSON.stringify(list) + ' argc=' + list.length + '\n');
}

function getenvFromAgent(ptr) {
  const mem = agentInstance && agentInstance.exports.memory;
  if (!mem || !agentEnvpPtr) return 0;
  const buf = new Uint8Array(mem.buffer);
  const key = agentCstr(ptr >>> 0, 256);
  if (unsetAgentEnv.has(key)) return 0;
  const view = new DataView(mem.buffer);
  let found = 0;
  for (let i = 0; i < 128; i++) {
    const ep = view.getUint32(agentEnvpPtr + i * 4, true);
    if (!ep) break;
    let e = ep;
    while (e < buf.length && buf[e] !== 0) e++;
    const entry = buf.subarray(ep, e);
    const eq = entry.indexOf(0x3d);
    if (eq > 0 && new TextDecoder().decode(entry.subarray(0, eq)) === key) {
      // setenv() appends, so the newest entry for a key wins (POSIX replace).
      found = ep + eq + 1;
    }
  }
  return found;
}

function setenvAgent(keyPtr, valuePtr) {
  const key = agentCstr(keyPtr >>> 0, 256);
  const value = agentCstr(valuePtr >>> 0, 4096);
  if (!key || key.includes('\0') || key.includes('=')) return -22;
  unsetAgentEnv.delete(key);
  extraAgentEnv.set(key, value);
  stagedEnv[key] = value;
  const mem = agentInstance && agentInstance.exports.memory;
  if (!mem || !agentEnvpPtr) return 0;
  if (envCount >= 120) return -12;
  ensureAgentCapacity(mem, envAreaEnd + key.length + value.length + 0x2000);
  const bytes = enc.encode(key + '=' + value + '\0');
  new Uint8Array(mem.buffer).set(bytes, envAreaEnd);
  new DataView(mem.buffer).setUint32(agentEnvpPtr + envCount * 4, envAreaEnd, true);
  envCount++;
  new DataView(mem.buffer).setUint32(agentEnvpPtr + envCount * 4, 0, true);
  envAreaEnd += bytes.length;
  return 0;
}

function unsetenvAgent(keyPtr) {
  const key = agentCstr(keyPtr >>> 0, 256);
  // EINVAL: empty name or one containing '=' (POSIX unsetenv).
  if (!key || key.includes('=')) return -22;
  unsetAgentEnv.add(key);
  extraAgentEnv.delete(key);
  delete stagedEnv[key];
  return 0;
}

function agentStat(pathPtr, statPtr, sret) {
  if (!agentInstance) return;
  const path = agentCstr(pathPtr >>> 0, 4096);
  const view = new DataView(agentInstance.exports.memory.buffer);
  const ent = path ? vfsStat(normPath(fsStats.cwd || '/', path)) : null;
  if (!ent) {
    if (sret) {
      view.setUint32(sret >>> 0, 2, true); // ENOENT
      view.setInt32((sret >>> 0) + 4, 0, true);
    }
    return;
  }
  const ptr = statPtr >>> 0;
  const mem = new Uint8Array(agentInstance.exports.memory.buffer);
  if (ptr + 144 > mem.length) return;
  mem.fill(0, ptr, ptr + 144);
  const size = ent.dir ? 0 : (ent.data ? ent.data.length : 0);
  const mode = ent.mode || (ent.dir ? S_IFDIR | 0o755 : S_IFREG | 0o644);
  view.setBigUint64(ptr, 1n, true);
  view.setBigUint64(ptr + 8, 1n, true);
  view.setBigUint64(ptr + 16, 1n, true);
  view.setUint32(ptr + 24, mode, true);
  view.setBigUint64(ptr + 48, BigInt(size), true);
  view.setBigUint64(ptr + 56, 4096n, true);
  if (sret) {
    view.setUint32(sret >>> 0, 0, true);
    view.setInt32((sret >>> 0) + 4, 0, true);
  }
}

function agentGetsockopt(fd, level, optname, val, len) {
  const r = netRequest(NET_CMD.GETSOCKOPT, [fd, level, optname], null);
  if (r.ret === E.ENOPROTOOPT) return E.ENOPROTOOPT;
  const view = agentView();
  if (val) view.setInt32(val >>> 0, r.ret, true); // SO_ERROR reports the socket error
  if (len) view.setUint32(len >>> 0, 4, true);
  return 0;
}

const strerrorStrings = new Map();
let strerrorOff = 0;
function recStrerror(err) {
  if (!agentInstance) return 0;
  if (strerrorStrings.has(err)) return strerrorStrings.get(err);
  const mem = agentInstance.exports.memory;
  if (!strerrorOff) strerrorOff = mem.buffer.byteLength - 8192;
  const text = enc.encode('errno ' + err + '\0');
  const maxLen = 4096;
  if (strerrorOff + text.length > mem.buffer.byteLength) strerrorOff = mem.buffer.byteLength - maxLen;
  new Uint8Array(mem.buffer, strerrorOff, text.length).set(text);
  const ptr = strerrorOff;
  strerrorOff += text.length;
  strerrorStrings.set(err, ptr);
  return ptr;
}

function makeAgentEnv() {
  return {
    env: {
      uya_wasm_syscall: (...args) => agentSyscall(args),
      uya_win_envp: () => agentEnvpPtr,
      // The wasm agent is built with the Windows funnel (shim.c defines
      // UYA_TARGET_WINDOWS), so the TUI's terminal probe/read/size go through
      // these Win32-console shims, not Linux ioctl/read.  In TUI mode stdin is
      // the xterm-backed SAB ring, which is exactly a console with VT input.
      uya_win_prepare: () => (isTui() ? 1 : 0),
      uya_win_restore: () => {},
      uya_win_is_console: () => (isTui() ? 1 : 0),
      uya_win_read: (bufPtr, cap, timeoutMs) => agentWinRead(bufPtr, cap, timeoutMs),
      uya_win_size: (outPtr) => agentWinSize(outPtr),
      uya_win_timer_period: () => (isTui() ? 1 : 16),
      uya_win_clip_kind: () => 0,
      uya_win_clip_text: () => 0,
      uya_win_clip_dib: () => 0,
      getenv: (ptr) => getenvFromAgent(ptr),
      getsockopt: (fd, level, optname, val, len) => agentGetsockopt(fd, level, optname, val, len),
      uya_windows_stat: (pathPtr, statPtr, sret) => agentStat(pathPtr, statPtr, sret),
      setsid: () => -1,
      uya_windows_host_opendir: () => 0,
      uya_windows_host_readdir_fill: () => 0,
      uya_windows_host_closedir: () => 0,
      sigaction: () => 0,
      setenv: (keyPtr, valuePtr) => setenvAgent(keyPtr, valuePtr),
      unsetenv: (keyPtr) => unsetenvAgent(keyPtr),
      __multi3: (retPtr, lo1, hi1, lo2, hi2) => {
        const a = (asBig(hi1) << 64n) | (asBig(lo1) & 0xffffffffffffffffn);
        const b = (asBig(hi2) << 64n) | (asBig(lo2) & 0xffffffffffffffffn);
        const r = BigInt.asUintN(128, a * b);
        const view = new DataView(agentInstance.exports.memory.buffer);
        view.setBigInt64(retPtr >>> 0, BigInt.asIntN(64, r & 0xffffffffffffffffn), true);
        view.setBigInt64((retPtr >>> 0) + 8, BigInt.asIntN(64, r >> 64n), true);
      },
      strerror: (err) => recStrerror(num(err)),
      atoi: (ptr) => {
        const text = agentCstr(ptr >>> 0, 64);
        const match = /^\s*(-?\d+)/.exec(text);
        return match ? Number(match[1]) | 0 : 0;
      },
      memcpy: (dst, src, n) => {
        agentBytes().copyWithin(dst >>> 0, src >>> 0, (src >>> 0) + num(n));
        return dst;
      },
      memmove: (dst, src, n) => {
        agentBytes().copyWithin(dst >>> 0, src >>> 0, (src >>> 0) + num(n));
        return dst;
      },
      memset: (dst, c, n) => {
        agentBytes().fill(num(c) & 0xff, dst >>> 0, (dst >>> 0) + num(n));
        return dst;
      },
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Cross-linear-memory syscall bridge: agent -> c6os lx_syscall_wasm         */
/* ------------------------------------------------------------------------- */
let pollCtx = null;
const syscallErrLogged = Object.create(null);

function recordSyscall(nr, ret) {
  syscallCount++;
  syscallCounts[nr] = (syscallCounts[nr] || 0) + 1;
  if (!syscallNumbers.includes(nr)) syscallNumbers.push(nr);
  if (syscallTrace.length < 120) syscallTrace.push({ nr, name: SYSNAMES[nr] || ('nr' + nr), ret: ret | 0 });
  if (mode === 'b0') {
    syscalls.push({ nr, ret: ret | 0 });
    say('[b0] agent_syscall nr=' + nr + ' ret=' + (ret | 0) + '\n');
  } else if (syscallCounts[nr] === 1 || ret < 0 && ret !== E.EAGAIN) {
    // First hit of every number, then at most a few error repeats: the diag
    // ring feeds the page console, so a retry loop must not drown the UI.
    if (syscallCounts[nr] === 1 || (syscallErrLogged[nr] = (syscallErrLogged[nr] || 0) + 1) <= 2) {
      say('[' + logTag() + '] syscall ' + (SYSNAMES[nr] || nr) + '(' + nr + ') -> ' + (ret | 0) + '\n');
    }
  }
}

function agentSyscall(rawArgs) {
  const nr = num(rawArgs[0]);
  const a = rawArgs.slice(1, 7).map(asBig);
  const n = (i) => num(a[i]);
  const set = a.slice();
  pollCtx = null;

  const copyIn = (idx, len, dst) => {
    const l = Math.max(0, Math.min(len | 0, 1 << 20));
    if (n(idx) && l) kcopyIn(dst, agentBytes().subarray(n(idx), n(idx) + l));
  };
  const copyOut = (idx, len, src) => {
    const l = Math.max(0, Math.min(len | 0, 1 << 20));
    if (!n(idx) || !l) return;
    const buf = agentBytes();
    if (n(idx) + l <= buf.length) buf.set(kernelMem().subarray(src, src + l), n(idx));
  };

  // mmap family: the agent's allocator needs anonymous mappings.  c6os cannot
  // own the agent's linear memory, so serve them from a bump region inside it.
  if (nr === LX.MMAP || nr === LX.MUNMAP || nr === LX.MPROTECT || nr === LX.MADVISE) {
    let ret = 0;
    if (nr === LX.MMAP) {
      if (n(0) !== 0 || n(4) !== -1) {
        ret = E.ENOSYS;
      } else {
        const mem = agentInstance.exports.memory;
        const len = Math.max(65536, n(1));
        const size = Math.ceil(len / 65536) * 65536;
        const start = agentRec.mmapNext;
        ensureAgentCapacity(mem, start + size);
        new Uint8Array(mem.buffer, start, size).fill(0);
        agentRec.mmapNext = start + size;
        agentRec.mmapCount++;
        agentRec.mmapBytes += size;
        ret = start;
      }
    }
    recordSyscall(nr, ret);
    return BigInt(ret);
  }

  // setsockopt(SO_RCVTIMEO/SO_SNDTIMEO): the host recv already waits for the
  // peer's flight, so accepting the call is semantically sufficient.
  if (nr === LX.SETSOCKOPT) {
    recordSyscall(nr, 0);
    return 0n;
  }
  if (nr === LX.MKDIR) {
    // Flat in-memory VFS: every parent implied by a known file already exists,
    // so mkdir(2) succeeds without a real directory entry.
    recordSyscall(nr, 0);
    return 0n;
  }
  if (nr === LX.SIGALTSTACK) {
    recordSyscall(nr, 0);
    return 0n;
  }

  // clock_gettime: answer from the browser clock.  c6os's CLOCK_MONOTONIC is
  // os_tick_get(), which only advances when the scheduler ticks — while the
  // agent runs a long turn that counter is frozen, so deadline loops in the TUI
  // would never expire.  time(2) is a host clock, so this is the right owner.
  if (nr === 228) {
    const clk = n(0);
    const ptr = n(1) >>> 0;
    let ns = 0n;
    if (clk === 0) ns = BigInt(Date.now()) * 1000000n;
    else if (clk === 1) ns = BigInt(Math.round(performance.now() * 1e6));
    else if (clk === 4) ns = BigInt(Date.now()) * 1000000n; // CLOCK_MONOTONIC_RAW-ish
    else {
      recordSyscall(nr, E.EINVAL);
      return BigInt(E.EINVAL);
    }
    const buf = agentBytes();
    if (!ptr || ptr + 16 > buf.length) {
      recordSyscall(nr, E.EFAULT);
      return BigInt(E.EFAULT);
    }
    const view = agentView();
    const sec = ns / 1000000000n;
    const nsec = ns % 1000000000n;
    view.setBigInt64(ptr, sec, true);
    view.setBigInt64(ptr + 8, nsec, true);
    recordSyscall(nr, 0);
    return 0n;
  }

  // ioctl(16): the browser page owns the window size, so TIOCGWINSZ/TIOCSWINSZ
  // are answered here straight from the SAB (xterm knows cols/rows; c6os
  // cannot import the SAB without breaking the fixed kernel import surface).
  // TCGETS/TCSETS fall through to c6os, which keeps a termios image.
  if (nr === 16) {
    const fd = n(0);
    const req = u32(a[1]);
    const arg = n(2);
    const TTY = { TCGETS: 0x5401, TCSETS: 0x5402, GWINSZ: 0x5413, SWINSZ: 0x5414 };
    let ioctlRet = null;
    if (req === TTY.GWINSZ || req === TTY.SWINSZ) {
      const buf = agentBytes();
      if (arg <= 0 || arg + 8 > buf.length) {
        ioctlRet = E.EFAULT;
      } else if (req === TTY.GWINSZ) {
        const size = ttyWindowSize();
        const view = agentView();
        view.setUint16(arg, size.rows, true);
        view.setUint16(arg + 2, size.cols, true);
        view.setUint16(arg + 4, 0, true);
        view.setUint16(arg + 6, 0, true);
        ioctlRet = 0;
      } else {
        let rows = agentView().getUint16(arg, true);
        let cols = agentView().getUint16(arg + 2, true);
        if (rows > 0 && rows <= 512) Atomics.store(ctrl, I_WS_ROWS, rows);
        if (cols > 0 && cols <= 512) Atomics.store(ctrl, I_WS_COLS, cols);
        ioctlRet = 0;
      }
      recordSyscall(nr, ioctlRet);
      return BigInt(ioctlRet);
    }
  }

  switch (nr) {
    case 1: case 44: case 46: { // write/send/sendto(data)
      copyIn(1, n(2), C6.A);
      set[1] = BigInt(C6.A);
      if (nr === 46 && n(5)) { // sendto(dest_addr)
        copyIn(4, n(5), C6.B);
        set[4] = BigInt(C6.B);
      }
      break;
    }
    case 42: // connect(sockaddr)
      copyIn(1, n(2), C6.B);
      set[1] = BigInt(C6.B);
      break;
    case 0: case 45: case 47: { // read/recv/recvfrom buffer
      const cap = Math.min(n(2), 0x7000);
      kernelMem().fill(0, C6.A, C6.A + cap);
      set[1] = BigInt(C6.A);
      if (nr === 47) {
        let alen = 16;
        if (n(5)) {
          const dv = new DataView(agentInstance.exports.memory.buffer);
          alen = dv.getUint32(n(5), true);
          if (alen < 16 || alen > 128) alen = 16;
        }
        copyIn(4, alen, C6.B);
        kernelView().setUint32(C6.ADDRLEN, alen, true);
        set[4] = BigInt(C6.B);
        set[5] = BigInt(C6.ADDRLEN);
      }
      break;
    }
    case 5: // fstat
      kernelMem().fill(0, C6.STAT, C6.STAT + 144);
      set[1] = BigInt(C6.STAT);
      break;
    case 7: { // poll(fds, nfds, timeout)
      const nfds = Math.min(n(1), 64);
      copyIn(0, nfds * 8, C6.A);
      pollCtx = { nfds, timeout: n(2) };
      set[0] = BigInt(C6.A);
      break;
    }
    case LX.OPEN:
    case LX.ACCESS:
    case 257: { // open/openat/access -> c6os openat(AT_FDCWD, ...)
      // open(path, flags, mode) and access(path, mode) put the path in a0;
      // openat(dirfd, path, flags, mode) puts it in a1.
      const pathArg = nr === 257 ? 1 : 0;
      const pathPtr = n(pathArg);
      const pathEnd = findAgentCstrEnd(pathPtr);
      const plen = Math.min(pathEnd - pathPtr + 1, 4096);
      copyIn(pathArg, plen, C6.PATH);
      set[0] = BigInt(-100); // AT_FDCWD: the VFS has one flat root
      set[1] = BigInt(C6.PATH);
      if (nr === 257) {
        // a2=flags, a3=mode already in place
      } else if (nr === LX.OPEN) {
        set[2] = a[1]; // flags
        set[3] = a[2]; // mode
      } else {
        set[2] = 0n;   // access(mode): open read-only, then close
        set[3] = 0n;
      }
      break;
    }
    case 16: { // ioctl: TCGETS/TCSETS forward to c6os via kernel scratch
      if (n(2) && n(2) + 60 <= agentBytes().length) {
        copyIn(2, 60, C6.A);
        set[2] = BigInt(C6.A);
      } else {
        set[2] = 0n;
      }
      break;
    }
    case 35: // nanosleep
      copyIn(0, 16, C6.A);
      set[0] = BigInt(C6.A);
      if (n(1)) {
        kernelMem().fill(0, C6.C, C6.C + 16);
        set[1] = BigInt(C6.C);
      }
      break;
    case 228: // clock_gettime
      kernelMem().fill(0, C6.A, C6.A + 16);
      set[1] = BigInt(C6.A);
      break;
    case 96: // gettimeofday
      kernelMem().fill(0, C6.TIMEVAL, C6.TIMEVAL + 16);
      set[0] = BigInt(C6.TIMEVAL);
      set[1] = n(1) ? BigInt(C6.TZ) : 0n;
      break;
    case 79: { // getcwd
      const cap = Math.min(n(1), 4096);
      kernelMem().fill(0, C6.CWD, C6.CWD + cap);
      set[0] = BigInt(C6.CWD);
      break;
    }
    default:
      break;
  }

  let forwardNr = nr;
  if (nr === LX.OPEN || nr === LX.ACCESS) forwardNr = 257; // -> c6os openat
  let ret;
  try {
    ret = kernelInstance.exports.lx_syscall_wasm(BigInt(forwardNr), ...set);
  } catch (err) {
    ret = BigInt(E.EIO);
    say('[b2] kernel trap nr=' + nr + ': ' + ((err && err.message) || err) + '\n');
  }
  const rv = num(ret);

  if (nr === 16 && rv === 0 && u32(a[1]) === 0x5401 && n(2) && n(2) + 60 <= agentBytes().length) {
    copyOut(2, 60, C6.A);  // TCGETS wrote the termios image into kernel scratch
  }
  if (nr === 72) {
    // Mirror fcntl's O_NONBLOCK on stdin so the host read can answer EAGAIN.
    if (n(0) === 0 && n(1) === 4) stdinNonblocking = (n(2) & 0x800) !== 0;
  }

  switch (nr) {
    case 0: case 45:
      if (rv > 0) copyOut(1, Math.min(rv, n(2)), C6.A);
      break;
    case 47:
      if (rv > 0) copyOut(1, Math.min(rv, n(2)), C6.A);
      if (n(4)) {
        const alen = kernelView().getUint32(C6.ADDRLEN, true);
        copyOut(4, Math.min(alen, 128), C6.B);
        if (n(5)) new DataView(agentInstance.exports.memory.buffer).setUint32(n(5), alen, true);
      }
      break;
    case 5:
      copyOut(1, 144, C6.STAT);
      break;
    case 228:
      copyOut(1, 16, C6.A);
      break;
    case 35:
      if (n(1)) copyOut(1, 16, C6.C);
      break;
    case 96:
      copyOut(0, 16, C6.TIMEVAL);
      break;
    case 7:
      if (pollCtx) copyOut(0, pollCtx.nfds * 8, C6.A);
      break;
    case 79:
      if (rv > 0) copyOut(0, Math.min(rv, n(1)), C6.CWD);
      break;
    default:
      break;
  }
  if (nr === LX.ACCESS && rv >= 0) {
    kernelInstance.exports.lx_syscall_wasm(3n, BigInt(rv), 0n, 0n, 0n, 0n, 0n);
  }
  recordSyscall(nr, rv);
  return ret;
}

function findAgentCstrEnd(ptr) {
  const buf = agentBytes();
  const start = ptr >>> 0;
  let end = start;
  while (end < buf.length && buf[end] !== 0 && end - start < 4096) end++;
  return end;
}

/* ------------------------------------------------------------------------- */
/* c6os host imports                                                         */
/* ------------------------------------------------------------------------- */
function c6PollGet(fd) {
  const pollCalls = Atomics.add(ctrl, I_POLL_CALLS, 1) + 1;
  if (pollCalls <= 5 || pollCalls % 500 === 0) {
    say('[tui] poll_get #' + pollCalls + ' fd=' + fd + ' nfds=' +
      (pollCtx ? pollCtx.nfds : '-') + ' timeout=' + (pollCtx ? pollCtx.timeout : '-') +
      ' pending=' + inputPending() + '\n');
  }
  if (fd === 0) {
    // TUI: stdin readiness comes from the SAB input ring.  Only a poll that
    // waits on stdin alone may actually block (the agent's tty_read_stdin does
    // exactly poll(fd 0, timeout) then read), so idle TUI loops sleep here
    // instead of spinning.  B0/B2 keep the old "stdin never ready" answer.
    if (!isTui()) return 0;
    if (inputPending() > 0) return 0x1;
    if (inputEof()) return 0x1 | 0x10;
    if (!pollCtx || pollCtx.nfds !== 1 || pollCtx.timeout === 0) return 0;
    const rawTimeout = pollCtx.timeout;
    const deadline = rawTimeout < 0
      ? Date.now() + READ_WAIT_MAX_MS
      : Date.now() + Math.max(0, rawTimeout);
    if (inputsBlockingWait(deadline)) return 0x1;
    return inputEof() ? (0x1 | 0x10) : 0;
  }
  if (fd === 1 || fd === 2) return 0x4; // a terminal is always writable
  if (fdKinds.get(fd) === 'file') return 0x5; // regular files are always ready
  const view = kernelView();
  let events = 0x5;
  if (pollCtx && pollCtx.nfds > 0) {
    for (let i = 0; i < pollCtx.nfds; i++) {
      const p = C6.A + i * 8;
      if (view.getInt32(p, true) === fd) {
        events = view.getInt16(p + 4, true) & 0xffff;
        break;
      }
    }
  }
  const raw = pollCtx ? pollCtx.timeout : 20;
  const timeout = raw < 0 ? 3000 : Math.max(1, Math.min(raw, 3000));
  const r = netRequest(NET_CMD.POLL, [fd, events, timeout], null, timeout + 30000);
  return (r.ret >>> 0);
}

function kernelSocket(ring) {
  const name = functionNameOfSocket(ring);
  return (...args) => {
    if (!isRealMode() || netBroken) return -38;
    return socketImport(name, args);
  };
}

function functionNameOfSocket(kind) { return kind; }

function socketImport(kind, args) {
  switch (kind) {
    case 'open': {
      const domain = args[0] | 0;
      const type = args[1] | 0;
      if (domain !== 2 && domain !== 10) return -97;
      if (type !== 1 && type !== 2) return -97;
      const fd = allocFd();
      const r = netRequest(NET_CMD.SOCKET, [fd, domain, type], null);
      if (r.ret < 0) return r.ret;
      fdKinds.set(fd, 'socket');
      return r.ret;
    }
    case 'connect': {
      const fd = args[0] | 0;
      const addr = args[1] >>> 0;
      const len = args[2] >>> 0;
      const mem = kernelMem();
      if (len < 4 || addr + len > mem.length) return E.EFAULT;
      const view = kernelView();
      const family = view.getUint16(addr, true);
      const port = view.getUint16(addr + 2, false);
      let host = '';
      if (family === 2) {
        host = [mem[addr + 4], mem[addr + 5], mem[addr + 6], mem[addr + 7]].join('.');
      } else if (family === 10) {
        const words = [];
        for (let i = 0; i < 8; i++) {
          words.push(((mem[addr + 8 + i * 2] << 8) | mem[addr + 8 + i * 2 + 1]).toString(16));
        }
        host = words.join(':');
      } else {
        return -97; // EAFNOSUPPORT
      }
      const req = enc.encode(host + '\0');
      return netRequest(NET_CMD.CONNECT, [fd, port], req).ret;
    }
    case 'send': {
      const fd = args[0] | 0;
      const buf = args[1] >>> 0;
      const len = args[2] >>> 0;
      if (len > NET_REQ_CAP) return E.EMSGSIZE;
      return netRequest(NET_CMD.SEND, [fd], kread(buf, len)).ret;
    }
    case 'recv': {
      const fd = args[0] | 0;
      const buf = args[1] >>> 0;
      const len = Math.min(args[2] >>> 0, NET_RES_CAP);
      const r = netRequest(NET_CMD.RECV, [fd, len], null);
      if (r.ret > 0) kcopyIn(buf, r.buf.subarray(0, Math.min(r.ret, len)));
      return r.ret;
    }
    case 'sendto': {
      const fd = args[0] | 0;
      const buf = args[1] >>> 0;
      const len = args[2] >>> 0;
      const addr = args[4] >>> 0;
      const addrlen = args[5] >>> 0;
      if (len > NET_REQ_CAP - 128) return E.EMSGSIZE;
      const mem = kernelMem();
      let port = 0;
      let host = '';
      if (addr) {
        if (addrlen < 4 || addr + addrlen > mem.length) return E.EFAULT;
        const family = kernelView().getUint16(addr, true);
        port = kernelView().getUint16(addr + 2, false);
        if (family === 2) host = [mem[addr + 4], mem[addr + 5], mem[addr + 6], mem[addr + 7]].join('.');
        else if (family === 10) {
          const words = [];
          for (let i = 0; i < 8; i++) words.push(((mem[addr + 8 + i * 2] << 8) | mem[addr + 8 + i * 2 + 1]).toString(16));
          host = words.join(':');
        } else return -97;
      }
      const payload = kread(buf, len);
      const head = new Uint8Array(4);
      head[0] = (port >>> 24) & 0xff; head[1] = (port >>> 16) & 0xff;
      head[2] = (port >>> 8) & 0xff; head[3] = port & 0xff;
      const hostBytes = enc.encode(host + '\0');
      const req = new Uint8Array(head.length + hostBytes.length + payload.length);
      req.set(head, 0); req.set(hostBytes, 4); req.set(payload, 4 + hostBytes.length);
      return netRequest(NET_CMD.SENDTO, [fd], req).ret;
    }
    case 'recvfrom': {
      const fd = args[0] | 0;
      const buf = args[1] >>> 0;
      const len = Math.min(args[2] >>> 0, NET_RES_CAP);
      const addr = args[4] >>> 0;
      const addrlenp = args[5] >>> 0;
      const r = netRequest(NET_CMD.RECVFROM, [fd, len], null);
      if (r.ret >= 0 && r.buf.length >= 4) {
        const port = (r.buf[0] << 24 | r.buf[1] << 16 | r.buf[2] << 8 | r.buf[3]) >>> 0;
        let at = 4;
        while (at < r.buf.length && r.buf[at] !== 0) at++;
        const host = new TextDecoder().decode(r.buf.subarray(4, at));
        const payload = r.buf.subarray(Math.min(at + 1, r.buf.length));
        kcopyIn(buf, payload.subarray(0, Math.max(0, Math.min(r.ret, payload.length))));
        const view = kernelView();
        if (addr && addr + 16 <= kernelMem().length) {
          const family = host.includes(':') ? 10 : 2;
          view.setUint16(addr, family, true);
          view.setUint16(addr + 2, port, false);
          const mem = kernelMem();
          if (family === 2) {
            const parts = host.split('.').map(Number);
            for (let i = 0; i < 4; i++) mem[addr + 4 + i] = parts[i] || 0;
            mem.fill(0, addr + 8, addr + 16);
          } else {
            const bytes = ipv6HostBytes(host);
            mem.set(bytes, addr + 8);
          }
        }
        if (addrlenp) view.setUint32(addrlenp, host.includes(':') ? 28 : 16, true);
      }
      return r.ret;
    }
    case 'close': {
      const fd = args[0] | 0;
      fdKinds.delete(fd);
      return netRequest(NET_CMD.CLOSE, [fd], null).ret;
    }
    case 'setsockopt': {
      // The browser transport is a WebSocket tunnel; it cannot apply TCP
      // socket options.  Never acknowledge an option the host cannot honor.
      return E.ENOPROTOOPT;
    }
    case 'getsockopt': {
      const fd = args[0] | 0;
      const level = args[1] | 0;
      const opt = args[2] | 0;
      const val = args[3] >>> 0;
      const lenp = args[4] >>> 0;
      const r = netRequest(NET_CMD.GETSOCKOPT, [fd, level, opt], null);
      if (r.ret === E.ENOPROTOOPT) return r.ret;
      if (val) kernelView().setInt32(val, r.ret, true);
      if (lenp) kernelView().setUint32(lenp, 4, true);
      return 0;
    }
    default:
      return -38;
  }
}

function ipv6HostBytes(host) {
  const halves = String(host).split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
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

function makeKernelImports() {
  const env = {
    memset: (p, c, n) => { kernelMem().fill(c & 0xff, p, p + n); return p; },
    memcpy: (d, s, n) => { kernelMem().copyWithin(d, s, s + n); return d; },
    memmove: (d, s, n) => { kernelMem().copyWithin(d, s, s + n); return d; },
    __c6_th_join_all: () => {},

    c6_wasm_write: (p, n) => {
      const total = kernelMem().length;
      if (p < 0 || n < 0 || p + n > total) return E.EFAULT;
      const chunk = kernelMem().slice(p, p + n);
      if (isTui()) {
        // Raw terminal bytes (ANSI frames, UTF-8) go straight to the page's
        // xterm; only a bounded tail is kept for diagnostics.
        termWrite(chunk);
        writtenRaw.push(chunk);
        if (writtenBytes > 4 * 1024 * 1024) {
          while (writtenRaw.length > 1 && writtenBytes > 4 * 1024 * 1024) {
            writtenBytes -= writtenRaw[0].length;
            writtenRaw.shift();
          }
        }
        writtenBytes += chunk.length;
        return n;
      }
      writtenRaw.push(chunk);
      writtenBytes += chunk.length;
      const text = writeDecoder.decode(chunk);
      say(text);
      return n;
    },
    c6_wasm_read: (p, n) => {
      if (!isTui()) return 0;
      const calls = Atomics.add(ctrl, I_READ_CALLS, 1) + 1;
      // Blocking tty read: the guest only reaches this after poll(0) reported
      // POLLIN, but a genuine blocking read must still wait instead of
      // returning 0 (EOF) — the agent treats 0 on stdin as "terminal gone".
      if (n <= 0) return 0;
      const deadline = Date.now() + READ_WAIT_MAX_MS;
      for (;;) {
        const got = inputRead(p, n);
        if (got > 0) {
          Atomics.add(ctrl, I_READ_BYTES, got);
          if (calls <= 5 || calls % 100 === 0) {
            say('[tui] sys_read(0) #' + calls + ' len=' + n + ' -> ' + got + '\n');
          }
          return got;
        }
        if (got < 0) return got;
        stdinEofSeen = stdinEof();
        if (stdinEofSeen) return 0;
        if (stdinNonblocking) return E.EAGAIN;
        if (!inputsBlockingWait(deadline)) {
          return stdinNonblocking ? E.EAGAIN : 0;
        }
      }
    },
    c6_wasm_now: () => BigInt(Date.now()) * 1000000n,
    c6_wasm_exit: (code) => {
      hostExitCode = Number(code);
      say('[' + logTag() + '] host_exit(' + hostExitCode + ')\n');
    },

    c6_wasm_socket_open: (...a) => kernelSocket('open')(...a),
    c6_wasm_socket_connect: (...a) => kernelSocket('connect')(...a),
    c6_wasm_socket_send: (...a) => kernelSocket('send')(...a),
    c6_wasm_socket_recv: (...a) => kernelSocket('recv')(...a),
    c6_wasm_socket_sendto: (...a) => kernelSocket('sendto')(...a),
    c6_wasm_socket_recvfrom: (...a) => kernelSocket('recvfrom')(...a),
    c6_wasm_socket_close: (...a) => kernelSocket('close')(...a),
    /* Window geometry: a TUI lays out for the terminal's real grid, so a
     * compiled-in 80x24 makes its boxes ragged.  These are the ABI's
     * terminal-size imports; the page already keeps the size in the SAB
     * (I_WS_ROWS/I_WS_COLS).  This legacy host has no resize-sequence word,
     * so seq answers 0 = "no resize events here" (the x64-alpine adapter owns
     * that path) and the guest simply re-reads TIOCGWINSZ when it redraws. */
    c6_wasm_winsize_rows: () => ttyWindowSize().rows,
    c6_wasm_winsize_cols: () => ttyWindowSize().cols,
    c6_wasm_winsize_seq: () => 0,
    c6_wasm_poll_get: (fd) => (isRealMode() ? c6PollGet(fd) : 0),
    c6_wasm_getsockopt: (...a) => (isRealMode() ? socketImport('getsockopt', a) : -38),
    c6_wasm_setsockopt: (...a) => (isRealMode() ? socketImport('setsockopt', a) : -38),

    c6_wasm_fs_open: (...a) => (isRealMode() ? fsOpen(...a) : -38),
    c6_wasm_fs_read: (...a) => (isRealMode() ? fsRead(...a) : -38),
    c6_wasm_fs_write: (...a) => (isRealMode() ? fsWrite(...a) : -38),
    c6_wasm_fs_close: (...a) => (isRealMode() ? fsClose(...a) : -38),
    c6_wasm_fs_fstat: (...a) => (isRealMode() ? fsFstat(...a) : -38),
    c6_wasm_fs_lseek: (...a) => (isRealMode() ? fsLseek(...a) : -38n),
    c6_wasm_fs_getcwd: (...a) => (isRealMode() ? fsGetcwd(...a) : -38),
    c6_wasm_fs_readlinkat: (...a) => (isRealMode() ? fsReadlinkat(...a) : -38),
    c6_wasm_fs_mkdir: (...a) => (isRealMode() ? fsMkdir(...a) : -38),
    c6_wasm_fs_stat: (...a) => (isRealMode() ? fsStat(...a) : -38),
    c6_wasm_fs_access: (...a) => (isRealMode() ? fsAccess(...a) : -38),
    c6_wasm_fs_getdents64: (...a) => (isRealMode() ? fsGetdents64(...a) : -38),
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

    /* getrandom(318): REAL WebCrypto entropy (never a deterministic fake).
     * getRandomValues() fills at most 65536 bytes, so fill in chunks. */
    c6_wasm_getrandom: (buf, len, flags) => {
      const mem = kernelMem();
      const p = buf >>> 0;
      const n = len >>> 0;
      if (p > mem.length || n > mem.length - p) return E.EFAULT;
      for (let off = 0; off < n; off += 65536) {
        const end = Math.min(n, off + 65536);
        globalThis.crypto.getRandomValues(mem.subarray(p + off, p + end));
      }
      return n;
    },

    c6_wasm_module_load: (namePtr, nameLen, bytesPtr, bytesLen) => {
      let name = '';
      try {
        name = cstrFromMemory(kernelMem(), namePtr, nameLen);
        const real = isRealMode();
        let bytes;
        if (real) {
          bytes = pendingRealBytes;
          if (!bytes || bytes.length < 1000000) return E.EINVAL;
        } else {
          bytes = kernelMem().slice(bytesPtr, bytesPtr + bytesLen);
        }
        say('[' + logTag() + '] host_module_load name=' + name + ' bytes=' + bytes.length + '\n');
        const module = new WebAssembly.Module(bytes);
        const instance = new WebAssembly.Instance(module, makeAgentEnv());
        agentInstance = instance;
        const mem = instance.exports.memory;
        if (!mem) return E.EINVAL;
        const base = mem.buffer.byteLength;
        // Mirror the P5 host: +32 MiB in one grow (argv/envp + bump allocator
        // for anonymous mmap; the guest's malloc depends on it).
        ensureAgentCapacity(mem, base + 512 * 65536);
        const rec = {
          name, module, instance, done: false, argc: 0, argv: [],
          base, mmapNext: base + 0x100000, mmapCount: 0, mmapBytes: 0,
          entry: instance.exports.__main_argc_argv || instance.exports.main || null,
          exports: Object.keys(instance.exports).join(','),
        };
        agentRec = rec;
        const id = nextModuleId++;
        modules.set(id, rec);
        say('[' + logTag() + '] host_module_id=' + id + ' agent_exports=' +
          WebAssembly.Module.exports(module).map((e) => e.name).join(',') + '\n');
        return id;
      } catch (err) {
        say('[' + logTag() + '] host_module_load error: ' + err + '\n');
        return E.EINVAL;
      }
    },
    c6_wasm_module_start: (id, argc, argvPtr) => {
      const rec = modules.get(id);
      if (!rec) return E.EBADF;
      try {
        const argv = [];
        if (isRealMode()) {
          for (let i = 0; i < argc; i++) {
            const p = kernelView().getUint32(argvPtr + i * 4, true);
            argv.push(cstrFromMemory(kernelMem(), p, 4096));
          }
        } else {
          for (let i = 0; i < argc; i++) {
            const p = kernelView().getUint32(argvPtr + i * 4, true);
            argv.push(cstrFromMemory(kernelMem(), p, 4096));
          }
        }
        if (isRealMode()) {
          stageAgentArgvEnv(rec, argv.length ? argv : cfg.argv);
        } else {
          const ag = new Uint8Array(rec.instance.exports.memory.buffer);
          const av = new DataView(rec.instance.exports.memory.buffer);
          if (ag.length < 0x3000) return E.ENOMEM;
          let off = 0x2000;
          rec.argv = argv;
          rec.argc = argc;
          for (let i = 0; i < argv.length; i++) {
            av.setUint32(0x1000 + i * 4, off, true);
            const b = enc.encode(argv[i] + '\0');
            ag.set(b, off);
            off += b.length;
          }
        }
        say('[' + logTag() + '] host_module_start id=' + id + ' argc=' + argc +
          ' argv=' + JSON.stringify(rec.argv) + '\n');
        return 0;
      } catch (err) {
        say('[' + logTag() + '] host_module_start error: ' + err + '\n');
        return E.EFAULT;
      }
    },
    c6_wasm_module_step: (id) => {
      const rec = modules.get(id);
      if (!rec || rec.done) return E.EBADF;
      if (mode === 'b0') {
        const rc = Number(rec.instance.exports.agent_step());
        if (rc === 0) rec.done = true;
        say('[b0] host_module_step id=' + id + ' rc=' + rc + '\n');
        return rc;
      }
      if (!rec.entry) { rec.done = true; rec.trapped = 'no __main_argc_argv export'; return -1; }
      if (rec.started) { rec.done = true; return 0; } // one-shot headless request
      rec.started = true;
      try {
        rec.agentRc = Number(rec.entry(rec.argc, rec.argvPtr));
      } catch (err) {
        rec.trapped = String((err && err.message) || err);
        rec.done = true;
        say('[b2] module_step trapped: ' + rec.trapped + '\n');
        return -1;
      }
      rec.done = true;
      say('[b2] module_step id=' + id + ' rc=' + rec.agentRc + '\n');
      return 0;
    },
    c6_wasm_module_exit: (id, code) => {
      const rec = modules.get(id);
      if (!rec) return E.EBADF;
      modules.delete(id);
      say('[' + logTag() + '] host_module_exit id=' + id + ' name=' + rec.name +
        ' code=' + Number(code) + '\n');
      return 0;
    },
  };
  return { env };
}

let pendingRealBytes = null;

/* ------------------------------------------------------------------------- */
/* wasm fetch                                                                */
/* ------------------------------------------------------------------------- */
async function fetchWasm(name) {
  const here = new URL('.', self.location.href);
  const candidates = [
    new URL(name, here),
    new URL('wasm/' + name, here),
    new URL('../build/wasm-load/' + name, here),
  ];
  let lastErr = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url.href, { cache: 'no-store' });
      if (res.ok) {
        const bytes = await res.arrayBuffer();
        say('[' + logTag() + '] fetched ' + url.pathname + ' (' + bytes.byteLength + ' bytes)\n');
        return { bytes, url: url.pathname };
      }
      lastErr = new Error(url.pathname + ' -> HTTP ' + res.status);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('wasm fetch failed');
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const all = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) { all.set(chunk, off); off += chunk.length; }
  return all;
}

/* ------------------------------------------------------------------------- */
/* Reply extraction (same idea as tools/wasm-host/run-agent.mjs)             */
/* ------------------------------------------------------------------------- */
function extractReply(chunks) {
  const texts = chunks.map((chunk) => writeDecoder.decode(chunk));
  let start = -1;
  for (let i = texts.length - 1; i >= 0; i--) {
    if (/Handshake complete!/.test(texts[i])) { start = i + 1; break; }
  }
  let reply = (start >= 0 ? texts.slice(start) : []).join('');
  if (!reply) {
    // Fallback: plumbing that prints a JSON payload or a greeting line.
    const whole = redactAll(texts.join(''));
    const contents = [];
    const re = /"content"\s*:\s*"((?:\\.|[^"\\])*)"/g;
    let match;
    while ((match = re.exec(whole)) && contents.length < 8) {
      let value;
      try { value = JSON.parse('"' + match[1] + '"'); } catch (_) { value = match[1]; }
      if (value && value[0] !== '[') contents.push(String(value));
    }
    if (contents.length) {
      reply = contents.join('');
    } else {
      // Last resort: the one-shot path prints the model answer to stdout as
      // plain text.  Drop the worker's own bracketed diagnostics and the
      // echoed prompt, then keep the trailing answer block.
      const lines = whole.split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 2)
        .filter((line) => !/^\[(host|b2|b0|tui|task|check)\]/.test(line))
        .filter((line) => !/^(hi|hello)$/i.test(line));
      if (lines.length) reply = lines.slice(-3).join(' ');
    }
  }
  reply = redactAll(reply)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return reply.slice(0, 300);
}

/* ------------------------------------------------------------------------- */
/* Main flows                                                                */
/* ------------------------------------------------------------------------- */
async function main() {
  const t0 = performance.now();
  handshakeReady = waitReady(15000);
  Atomics.store(ctrl, I_STATE, STATE_RUNNING);
  Atomics.store(ctrl, I_WAITS, waitCalls);
  if (!cfg) {
    // The page always posts a config right after creating the worker.  Keep a
    // short, safe fallback for a page that does not (older checkers).
    cfg = await Promise.race([
      configPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (!cfg) cfg = normalizeConfig({ mode: 'b0' });
    mode = cfg.mode;
  }
  progress(10);
  if (mode === 'tui') return mainTui(t0);
  if (mode === 'real') return mainReal(t0);
  return mainB0(t0);
}

async function mainB0(t0) {
  say('[b0] host worker: crossOriginIsolated=' + self.crossOriginIsolated +
    ' SharedArrayBuffer=' + (typeof SharedArrayBuffer === 'function') +
    ' ready=' + handshakeReady + '\n');
  if (!handshakeReady) say('[b0] warning: page did not attach a SAB consumer in time\n');

  const kernelFile = await fetchWasm('c6os.wasm');
  const agentFile = await fetchWasm('fake_agent.wasm');
  const kernelBytes = kernelFile.bytes;
  const agentBytes = agentFile.bytes;
  const kernelMagic = new Uint8Array(kernelBytes, 0, 4);
  if (kernelMagic[0] !== 0x00 || kernelMagic[1] !== 0x61 ||
      kernelMagic[2] !== 0x73 || kernelMagic[3] !== 0x6d) {
    throw new Error('c6os.wasm has a bad magic');
  }
  kernelModule = new WebAssembly.Module(kernelBytes);
  const kernelExports = WebAssembly.Module.exports(kernelModule).map((e) => e.name);
  const kernelImportList = WebAssembly.Module.imports(kernelModule);
  const imports = makeKernelImports();
  const unresolved = [];
  for (const imp of kernelImportList) {
    if (imp.module !== 'env') { unresolved.push(imp.module + '.' + imp.name); continue; }
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.name)) {
      imports.env[imp.name] = () => -38;
      unresolved.push('?env.' + imp.name);
    }
  }
  say('[b0] c6os exports=' + kernelExports.join(',') + '\n');
  if (unresolved.length) say('[b0] fallback imports=' + unresolved.join(',') + '\n');
  kernelInstance = new WebAssembly.Instance(kernelModule, imports);
  kernelInstance.exports.c6os_init();
  say('[b0] c6os_init=ok\n');

  const required = ['memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
    'c6os_module_load', 'c6os_module_start', 'c6os_module_exit',
    'c6os_module_count', 'c6os_module_state'];
  const missing = required.filter((name) => !kernelExports.includes(name));
  if (missing.length) throw new Error('c6os missing exports: ' + missing.join(','));

  const agentModule = new WebAssembly.Module(agentBytes);
  const agentImports = WebAssembly.Module.imports(agentModule).map((e) => e.module + '.' + e.name);
  say('[b0] agent imports=' + agentImports.join(',') + '\n');

  const name = enc.encode('fake-agent');
  kernelMem().set(name, C6.NAME);
  kernelMem().set(new Uint8Array(agentBytes), C6.MODULE_BYTES);
  const id = Number(kernelInstance.exports.c6os_module_load(
    C6.NAME, name.length, C6.MODULE_BYTES, agentBytes.byteLength));
  say('[b0] module_load_id=' + id + '\n');
  if (!(id > 0)) throw new Error('c6os_module_load returned ' + id);
  if (Number(kernelInstance.exports.c6os_module_count()) !== 1) throw new Error('module was not registered');
  const loadedState = Number(kernelInstance.exports.c6os_module_state(id));
  if (loadedState !== 1) throw new Error('bad loaded state ' + loadedState);

  const argvText = enc.encode('hi\0');
  kernelMem().set(argvText, C6.ARGV_TEXT);
  kernelView().setUint32(C6.ARGV_PTRS, C6.ARGV_TEXT, true);
  const startRc = Number(kernelInstance.exports.c6os_module_start(id, 1, C6.ARGV_PTRS));
  if (startRc !== 0) throw new Error('c6os_module_start returned ' + startRc);
  const runningState = Number(kernelInstance.exports.c6os_module_state(id));
  if (runningState !== 2) throw new Error('bad running state ' + runningState);

  const runCode = Number(kernelInstance.exports.c6os_run());
  if (runCode !== 0) throw new Error('c6os_run returned ' + runCode);
  const doneState = Number(kernelInstance.exports.c6os_module_state(id));
  if (doneState !== 3) throw new Error('module did not finish, state=' + doneState);

  const writtenText = writeDecoder.decode(concatBytes(writtenRaw));
  if (!writtenText.includes('fake-agent: hi\n')) {
    throw new Error('agent write did not reach c6_wasm_write: ' + JSON.stringify(writtenText));
  }
  const gettids = syscalls.filter((s) => s.nr === 186 && s.ret > 0);
  const writes = syscalls.filter((s) => s.nr === 1 && s.ret === 15);
  if (gettids.length !== 1) throw new Error('expected one gettid(186) with positive ret');
  if (writes.length !== 1) throw new Error('expected one write(1) of 15 bytes');

  const exitRc = Number(kernelInstance.exports.c6os_module_exit(id, 0));
  if (exitRc !== 0) throw new Error('c6os_module_exit returned ' + exitRc);
  const countAfterExit = Number(kernelInstance.exports.c6os_module_count());

  const result = {
    ok: true,
    kind: 'b0',
    mode: 'b0',
    crossOriginIsolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    c6osUrl: kernelFile.url,
    agentUrl: agentFile.url,
    exports: kernelExports,
    agentImports,
    agentSyscalls: syscalls.map((s) => s.nr),
    syscallTrace: syscalls,
    writtenText,
    checks: {
      loadedState, runningState, doneState, runCode, startRc, exitRc,
      moduleCountAfterExit: countAfterExit,
      hostModulesAfterExit: modules.size,
      hostExitCode,
    },
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
    elapsedMs: Math.round(performance.now() - t0),
  };
  say('[b0] B0-OK\n');
  finish(STATE_OK, result);
}

async function mainReal(t0) {
  say('[b2] host worker: crossOriginIsolated=' + self.crossOriginIsolated +
    ' SharedArrayBuffer=' + (typeof SharedArrayBuffer === 'function') +
    ' ready=' + handshakeReady + '\n');
  progress(11);
  const env = cfg.env || {};
  if (!env.UYA_AGENT_BASE_URL || !env.UYA_AGENT_API_KEY) {
    say('[b2] no API config injected (BASE_URL/API_KEY missing)\n');
    finish(STATE_OK, {
      ok: false, kind: 'b2', mode: 'real', skip: true, noEgress: true,
      reason: 'config incomplete (UYA_AGENT_BASE_URL / UYA_AGENT_API_KEY missing)',
      crossOriginIsolated: self.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
      envKeys: Object.keys(env),
      handshakeReady,
      elapsedMs: Math.round(performance.now() - t0),
    });
    return;
  }
  if (!cfg.relayUrl) throw new Error('real mode requires a relay URL (ws:// or wss://)');

  const kernelFile = await fetchWasm('c6os.wasm');
  progress(12);
  const agentFile = await fetchWasm(cfg.agentUrl);
  progress(13);
  const kernelBytes = kernelFile.bytes;
  const agentBytes = agentFile.bytes;
  if (agentBytes.byteLength < 1000000) {
    throw new Error('refusing a tiny agent.wasm (' + agentBytes.byteLength + ' B); build it with ' +
      'bash tools/wasm-probe/uya-full/run.sh');
  }
  const magic = new Uint8Array(kernelBytes, 0, 4);
  if (magic[0] !== 0x00 || magic[1] !== 0x61 || magic[2] !== 0x73 || magic[3] !== 0x6d) {
    throw new Error('c6os.wasm has a bad magic');
  }
  kernelModule = new WebAssembly.Module(kernelBytes);
  const kernelExports = WebAssembly.Module.exports(kernelModule).map((e) => e.name);
  const required = ['memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
    'c6os_module_load', 'c6os_module_start', 'c6os_module_exit',
    'c6os_module_count', 'c6os_module_state'];
  const missing = required.filter((name) => !kernelExports.includes(name));
  if (missing.length) throw new Error('c6os missing exports: ' + missing.join(','));
  say('[b2] c6os exports=' + kernelExports.join(',') + '\n');

  const imports = makeKernelImports();
  for (const imp of WebAssembly.Module.imports(kernelModule)) {
    if (imp.module !== 'env') throw new Error('unexpected import module ' + imp.module);
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.name)) {
      imports.env[imp.name] = () => -38;
      say('[b2] fallback import env.' + imp.name + ' -> -ENOSYS\n');
    }
  }
  kernelInstance = new WebAssembly.Instance(kernelModule, imports);
  kernelInstance.exports.c6os_init();
  progress(14);
  say('[b2] c6os_init=ok\n');

  seedVfs(cfg);
  await startNetWorker({ relayUrl: cfg.relayUrl, dohEndpoints: cfg.dohEndpoints });
  progress(15);
  say('[b2] net worker ready relay=' + cfg.relayUrl + '\n');

  // While the agent is not yet loaded, keep the raw module bytes host-side:
  // 17 MB cannot live in c6os's 2 MiB linear memory.  c6os only stores a
  // descriptor and hands the id back to this import.
  pendingRealBytes = new Uint8Array(agentBytes);
  const name = enc.encode('uya-agent');
  kernelMem().set(name, C6.NAME);
  kernelMem().set(new Uint8Array([0, 0, 0, 0]), C6.MODULE_BYTES);
  const id = Number(kernelInstance.exports.c6os_module_load(C6.NAME, name.length, C6.MODULE_BYTES, 4));
  progress(16);
  say('[b2] module_load_ret=' + id + '\n');
  if (!(id > 0)) throw new Error('c6os_module_load returned ' + id);
  if (Number(kernelInstance.exports.c6os_module_count()) !== 1) throw new Error('module not registered');
  const loadedState = Number(kernelInstance.exports.c6os_module_state(id));
  if (loadedState !== 1) throw new Error('bad loaded state ' + loadedState);

  const argv = cfg.argv && cfg.argv.length ? cfg.argv : ['uya-agent', 'hi'];
  let textOff = C6.ARGV_TEXT;
  for (let i = 0; i < argv.length; i++) {
    const bytes = enc.encode(argv[i] + '\0');
    kernelMem().set(bytes, textOff);
    kernelView().setUint32(C6.ARGV_PTRS + i * 4, textOff, true);
    textOff += bytes.length;
  }
  const startRc = Number(kernelInstance.exports.c6os_module_start(id, argv.length, C6.ARGV_PTRS));
  progress(17);
  if (startRc !== 0) throw new Error('c6os_module_start returned ' + startRc);
  const runningState = Number(kernelInstance.exports.c6os_module_state(id));
  if (runningState !== 2) throw new Error('bad running state ' + runningState);

  const runCode = Number(kernelInstance.exports.c6os_run());
  progress(18);
  const doneState = Number(kernelInstance.exports.c6os_module_state(id));
  if (runCode !== 0) throw new Error('c6os_run returned ' + runCode);
  if (agentRec && agentRec.trapped) throw new Error('agent trapped: ' + agentRec.trapped);
  if (doneState !== 3) throw new Error('module did not finish, state=' + doneState);

  const exitRc = Number(kernelInstance.exports.c6os_module_exit(id, 0));
  const countAfterExit = Number(kernelInstance.exports.c6os_module_count());

  progress(19);
  const outputBytes = concatBytes(writtenRaw);
  const cleanOutput = redactAll(writeDecoder.decode(outputBytes));
  const reply = extractReply(writtenRaw);
  let net = null;
  if (netConfigOk && !netBroken) {
    try {
      const statsReply = netRequest(NET_CMD.STATS, [], null, 15000);
      net = JSON.parse(new TextDecoder().decode(statsReply.buf));
    } catch (err) {
      net = { error: String((err && err.message) || err) };
    }
  }

  const connects = net && Array.isArray(net.connects) ? net.connects : [];
  const connectErrors = connects.filter((c) => c && c.error).length;
  const wsOpened = net ? Number(net.wsOpened) || 0 : 0;
  const dnsQueries = net ? Number(net.dnsQueries) || 0 : 0;
  const dohOk = net ? Number(net.dohOk) || 0 : 0;
  const egressFail = (connects.length > 0 && wsOpened === 0 && connectErrors > 0) ||
    (dnsQueries > 0 && dohOk === 0);
  const outputNoEgress = /ENOSYS|EAI_AGAIN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|connect failed|DNS failed|no egress|无法解析|连接失败|HcDnsFailed|HcConnectFailed|NetworkUnreachable/i.test(cleanOutput);
  const hasReply = reply.length > 0;
  const noEgress = !hasReply && (egressFail || outputNoEgress);
  const mock = /MOCK-GATEWAY-ECHO/.test(cleanOutput);
  const ok = hasReply && !mock && !noEgress;

  progress(20);
  const result = {
    ok,
    kind: 'b2',
    mode: 'real',
    crossOriginIsolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    c6osUrl: kernelFile.url,
    agentUrl: agentFile.url,
    agentBytes: agentBytes.byteLength,
    exports: kernelExports,
    agentImports: WebAssembly.Module.imports(agentRec.module).map((e) => e.module + '.' + e.name),
    lifecycle: {
      loadedState, runningState, doneState, runCode, startRc, exitRc,
      moduleCountAfterExit: countAfterExit,
      hostModulesAfterExit: modules.size,
      hostExitCode,
      agentRc: agentRec ? (agentRec.agentRc | 0) : null,
      trapped: agentRec ? (agentRec.trapped || null) : null,
      mmapCount: agentRec ? agentRec.mmapCount : 0,
      mmapBytes: agentRec ? agentRec.mmapBytes : 0,
      entry: agentRec && agentRec.entry ? 'entry(args)' : 'none',
    },
    envKeys: Object.keys(stagedEnv),
    argv: agentRec ? agentRec.argv : argv,
    syscallNumbers,
    syscallCounts,
    syscallTrace,
    syscallCount,
    net,
    fs: {
      opens: fsStats.opens, reads: fsStats.reads, writes: fsStats.writes,
      missing: fsStats.missing, paths: fsStats.paths,
      entries: vfs.size, cwd: fsStats.cwd,
    },
    writtenBytes: outputBytes.length,
    outputTail: cleanOutput.slice(-3000),
    replySnippet: reply,
    redacted: true,
    skip: noEgress,
    noEgress,
    reason: noEgress
      ? ('no egress: ' + (net && net.lastError ? net.lastError : 'connect/DNS failure'))
      : (mock ? 'mock gateway output detected'
        : (hasReply ? '' : 'no non-empty real reply')),
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
    elapsedMs: Math.round(performance.now() - t0),
  };
  progress(21);
  say('[b2] syscalls=' + syscallNumbers.join(',') + '\n');
  progress(22);
  say('[b2] reply: ' + (reply || '<empty>') + '\n');
  progress(23);
  say('[b2] ' + (ok ? 'B2-OK' : (noEgress ? 'B2-SKIP' : 'B2-FAIL')) + '\n');
  progress(24);
  finish(STATE_OK, result);
}

/* ------------------------------------------------------------------------- */
/* B3: interactive TUI session (long-running, keyboard over SAB)             */
/* ------------------------------------------------------------------------- */
async function mainTui(t0) {
  say('[tui] host worker: crossOriginIsolated=' + self.crossOriginIsolated +
    ' SharedArrayBuffer=' + (typeof SharedArrayBuffer === 'function') +
    ' ready=' + handshakeReady + '\n');
  progress(11);
  const env = cfg.env || {};
  if (!env.UYA_AGENT_BASE_URL || !env.UYA_AGENT_API_KEY) {
    say('[tui] no API config injected (BASE_URL/API_KEY missing)\n');
    finish(STATE_OK, {
      ok: false, kind: 'b3', mode: 'tui', skip: true, noEgress: true,
      reason: 'config incomplete (UYA_AGENT_BASE_URL / UYA_AGENT_API_KEY missing)',
      crossOriginIsolated: self.crossOriginIsolated,
      sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
      envKeys: Object.keys(env),
      handshakeReady,
      elapsedMs: Math.round(performance.now() - t0),
    });
    return;
  }
  if (!cfg.relayUrl) throw new Error('TUI mode requires a relay URL (ws:// or wss://)');

  const kernelFile = await fetchWasm('c6os.wasm');
  progress(12);
  const agentFile = await fetchWasm(cfg.agentUrl);
  progress(13);
  const kernelBytes = kernelFile.bytes;
  const agentBytes = agentFile.bytes;
  if (agentBytes.byteLength < 1000000) {
    throw new Error('refusing a tiny agent.wasm (' + agentBytes.byteLength + ' B); build it with ' +
      'bash tools/wasm-probe/uya-full/run.sh');
  }
  const magic = new Uint8Array(kernelBytes, 0, 4);
  if (magic[0] !== 0x00 || magic[1] !== 0x61 || magic[2] !== 0x73 || magic[3] !== 0x6d) {
    throw new Error('c6os.wasm has a bad magic');
  }
  kernelModule = new WebAssembly.Module(kernelBytes);
  const kernelExports = WebAssembly.Module.exports(kernelModule).map((e) => e.name);
  const required = ['memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
    'c6os_module_load', 'c6os_module_start', 'c6os_module_exit',
    'c6os_module_count', 'c6os_module_state'];
  const missing = required.filter((name) => !kernelExports.includes(name));
  if (missing.length) throw new Error('c6os missing exports: ' + missing.join(','));
  const imports = makeKernelImports();
  for (const imp of WebAssembly.Module.imports(kernelModule)) {
    if (imp.module !== 'env') throw new Error('unexpected import module ' + imp.module);
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.name)) {
      imports.env[imp.name] = () => -38;
      say('[tui] fallback import env.' + imp.name + ' -> -ENOSYS\n');
    }
  }
  kernelInstance = new WebAssembly.Instance(kernelModule, imports);
  kernelInstance.exports.c6os_init();
  progress(14);
  say('[tui] c6os_init=ok\n');

  seedVfs(cfg);
  await startNetWorker({ relayUrl: cfg.relayUrl, dohEndpoints: cfg.dohEndpoints });
  progress(15);
  say('[tui] net worker ready relay=' + cfg.relayUrl + '\n');

  pendingRealBytes = new Uint8Array(agentBytes);
  const name = enc.encode('uya-agent');
  kernelMem().set(name, C6.NAME);
  kernelMem().set(new Uint8Array([0, 0, 0, 0]), C6.MODULE_BYTES);
  const id = Number(kernelInstance.exports.c6os_module_load(C6.NAME, name.length, C6.MODULE_BYTES, 4));
  progress(16);
  if (!(id > 0)) throw new Error('c6os_module_load returned ' + id);
  if (Number(kernelInstance.exports.c6os_module_count()) !== 1) throw new Error('module not registered');
  const loadedState = Number(kernelInstance.exports.c6os_module_state(id));
  if (loadedState !== 1) throw new Error('bad loaded state ' + loadedState);

  const argv = cfg.argv && cfg.argv.length ? cfg.argv : ['uya-agent', '--tui'];
  let textOff = C6.ARGV_TEXT;
  for (let i = 0; i < argv.length; i++) {
    const bytes = enc.encode(argv[i] + '\0');
    kernelMem().set(bytes, textOff);
    kernelView().setUint32(C6.ARGV_PTRS + i * 4, textOff, true);
    textOff += bytes.length;
  }
  const startRc = Number(kernelInstance.exports.c6os_module_start(id, argv.length, C6.ARGV_PTRS));
  progress(17);
  if (startRc !== 0) throw new Error('c6os_module_start returned ' + startRc);
  const runningState = Number(kernelInstance.exports.c6os_module_state(id));
  if (runningState !== 2) throw new Error('bad running state ' + runningState);

  if (!Atomics.load(ctrl, I_WS_ROWS) || !Atomics.load(ctrl, I_WS_COLS)) {
    const size = ttyWindowSize();
    Atomics.store(ctrl, I_WS_ROWS, size.rows);
    Atomics.store(ctrl, I_WS_COLS, size.cols);
  }
  publishStatus({
    ok: true, kind: 'b3', mode: 'tui', phase: 'agent-start',
    crossOriginIsolated: self.crossOriginIsolated,
    agentBytes: agentBytes.byteLength, argv,
    winsize: ttyWindowSize(),
    envKeys: Object.keys(env), handshakeReady,
    elapsedMs: Math.round(performance.now() - t0),
  });
  progress(18);
  say('[tui] agent started argv=' + JSON.stringify(argv) +
    ' winsize=' + JSON.stringify(ttyWindowSize()) + '\n');

  // Blocks for the whole interactive session: the guest's TUI loop returns
  // only when it quits (Ctrl-C twice) or the page dies with the renderer.
  const runCode = Number(kernelInstance.exports.c6os_run());
  const doneState = Number(kernelInstance.exports.c6os_module_state(id));
  progress(19);
  const exitRc = Number(kernelInstance.exports.c6os_module_exit(id, 0));
  const countAfterExit = Number(kernelInstance.exports.c6os_module_count());

  let net = null;
  if (netConfigOk && !netBroken) {
    try {
      const statsReply = netRequest(NET_CMD.STATS, [], null, 15000);
      net = JSON.parse(new TextDecoder().decode(statsReply.buf));
    } catch (err) {
      net = { error: String((err && err.message) || err) };
    }
  }
  const output = redactAll(writeDecoder.decode(concatBytes(writtenRaw)));
  const result = {
    ok: true,
    kind: 'b3',
    mode: 'tui',
    crossOriginIsolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    c6osUrl: kernelFile.url,
    agentUrl: agentFile.url,
    agentBytes: agentBytes.byteLength,
    lifecycle: {
      loadedState, runningState, doneState, runCode, startRc, exitRc,
      moduleCountAfterExit: countAfterExit,
      hostModulesAfterExit: modules.size,
      hostExitCode,
      agentRc: agentRec ? (agentRec.agentRc | 0) : null,
      trapped: agentRec ? (agentRec.trapped || null) : null,
      mmapCount: agentRec ? agentRec.mmapCount : 0,
      mmapBytes: agentRec ? agentRec.mmapBytes : 0,
    },
    envKeys: Object.keys(stagedEnv),
    argv: agentRec ? agentRec.argv : argv,
    syscallNumbers,
    syscallCounts,
    syscallTrace,
    syscallCount,
    net,
    fs: {
      opens: fsStats.opens, reads: fsStats.reads, writes: fsStats.writes,
      missing: fsStats.missing, paths: fsStats.paths,
      entries: vfs.size, cwd: fsStats.cwd,
    },
    writtenBytes: writtenBytes,
    outputTail: output.slice(-3000),
    winsize: ttyWindowSize(),
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
    elapsedMs: Math.round(performance.now() - t0),
  };
  say('[tui] session ended syscalls=' + syscallNumbers.join(',') + '\n');
  finish(STATE_OK, result);
}

function reportFatal(err) {
  const message = String((err && err.message) || err);
  const stack = err && err.stack ? String(err.stack) : null;
  try {
    say('\n[' + logTag() + '] FAILED: ' + message + '\n');
  } catch (_) { /* page may not be attached */ }
  let net = null;
  try {
    if (netConfigOk && !netBroken) {
      const reply = netRequest(NET_CMD.STATS, [], null, 8000);
      net = JSON.parse(new TextDecoder().decode(reply.buf));
    }
  } catch (_) { /* ignore */ }
  const output = redactAll(writeDecoder.decode(concatBytes(writtenRaw)));
  progress(80);
  finish(STATE_ERR, {
    ok: false,
    kind: mode === 'tui' ? 'b3' : (mode === 'real' ? 'b2' : 'b0'),
    mode,
    crossOriginIsolated: (typeof self !== 'undefined') ? self.crossOriginIsolated : false,
    error: message,
    stack,
    // Note: stacks/frames never include env values; still redact defensively.
    stackRedacted: stack ? redactAll(stack) : null,
    exports: kernelModule
      ? WebAssembly.Module.exports(kernelModule).map((e) => e.name) : [],
    agentImports: agentRec && agentRec.module
      ? WebAssembly.Module.imports(agentRec.module).map((e) => e.module + '.' + e.name) : [],
    agentSyscalls: mode === 'b0' ? syscalls.map((s) => s.nr) : syscallNumbers,
    syscallTrace,
    net,
    fs: fsStats,
    writtenText: mode === 'b0' ? output : undefined,
    outputTail: output.slice(-3000),
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
  });
}

/* ------------------------------------------------------------------------- */
/* Worker bootstrap                                                          */
/* ------------------------------------------------------------------------- */
self.postMessage({
  type: 'b0-sab', // historical name; the page treats it as the UI SAB
  sab,
  layout: {
    ctrlInts: CTRL_INTS,
    outOff: OUT_OFF,
    outCap: OUT_CAP,
    statusOff: STATUS_OFF,
    statusCap: STATUS_CAP,
    inOff: IN_OFF,
    inCap: IN_CAP,
    diagOff: DIAG_OFF,
    diagCap: DIAG_CAP,
    indexes: {
      state: I_STATE,
      head: I_HEAD,
      ack: I_ACK,
      ready: I_READY,
      statusLen: I_STATUS_LEN,
      waits: I_WAITS,
      ackTimeouts: I_ACK_TIMEOUTS,
      progress: I_PROGRESS,
      inHead: I_IN_HEAD,
      inTail: I_IN_TAIL,
      wsRows: I_WS_ROWS,
      wsCols: I_WS_COLS,
      inEof: I_IN_EOF,
      diagHead: I_DIAG_HEAD,
      diagTail: I_DIAG_TAIL,
      winReads: I_WIN_READS,
      winReadBytes: I_WIN_READ_BYTES,
      readCalls: I_READ_CALLS,
      readBytes: I_READ_BYTES,
      pollCalls: I_POLL_CALLS,
    },
    states: { running: STATE_RUNNING, ok: STATE_OK, error: STATE_ERR },
  },
});

main().catch((err) => {
  reportFatal(err);
  self.postMessage({ type: 'b0-fatal', error: String((err && err.message) || err) });
});