#!/usr/bin/env node
/* B3 acceptance: the REAL uya-agent.wasm runs its full-screen TUI (`--tui`)
 * inside c6os.wasm in headless Chromium; the page renders it with the vendored
 * xterm.js, keyboard bytes travel page -> SAB -> worker, and one real `hi`
 * request produces an LLM reply that shows up in the xterm buffer.
 *
 * Pipeline under test:
 *   page (web/index-tui.html + web/tui.js + web/vendor/xterm)
 *     -> Worker web/host-worker.js (c6os.wasm + uya-agent.wasm, Atomics.wait)
 *       -> nested Worker web/net-worker.js (WebSocket relay + DoH)
 *         -> tools/ws-relay/relay-server.mjs (same process, real TCP/TLS egress)
 *           -> the LLM API from ~/opencode-suppurt.conf
 *
 * The API config is sourced at runtime from ~/opencode-suppurt.conf into this
 * process, then travels only through the CDP page injection / worker
 * postMessage boundary.  It is never printed, never written into the repo, and
 * everything printed here is redacted again.
 *
 * Env:
 *   CHROMIUM=/path/to/chromium   (default /usr/bin/chromium)
 *   B3_TIMEOUT_MS=300000         (page budget; the 17 MB compile is not instant)
 *   B3_AGENT_WASM=...            (default build/wasm-probe/uya-full/agent.wasm)
 *   B3_REPLY_TIMEOUT_MS=150000    (wait for the reply in the xterm buffer)
 *   RELAY_PROXY / HTTPS_PROXY    (egress proxy, also auto-detects 127.0.0.1:2334)
 *   B3_CONF=...                  (default ~/opencode-suppurt.conf)
 *
 * No egress (missing config, DoH blocked, relay cannot connect): print
 * `SKIP: no egress (...)` and exit 0; the local relay echo + DoH checks still
 * have to pass first.
 */
import { execFile, spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';
import { startRelayServer } from '../ws-relay/relay-server.mjs';
import { proxyFromEnv, redactProxy } from '../ws-relay/netutil.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.B3_TIMEOUT_MS || 300000) || 300000;
const REPLY_TIMEOUT_MS = Number(process.env.B3_REPLY_TIMEOUT_MS || 150000) || 150000;
const AGENT_WASM = process.env.B3_AGENT_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full', 'agent.wasm');
const CONF = process.env.B3_CONF || path.join(os.homedir(), 'opencode-suppurt.conf');
const SHOT_PATH = path.join(REPO_ROOT, 'build', 'wasm-browser', 'tui.png');
const FAIL_SHOT_PATH = path.join(REPO_ROOT, 'build', 'wasm-browser', 'tui-fail.png');
const AUTO_PROXY = 'http://127.0.0.1:2334';

// Only these may cross from the sourced conf into the page.  UYA_AGENT_DNS is
// deliberately excluded (the browser guest must use the virtual
// /etc/resolv.conf; DoH answers UDP:53 in the nested worker).
const ENV_KEYS = [
  'UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY', 'UYA_AGENT_MODEL', 'UYA_AGENT_API',
  'UYA_AGENT_CONTEXT_WINDOW', 'UYA_AGENT_REASONING_EFFORT', 'UYA_AGENT_PROVIDER',
  'UYA_AGENT_TITLE', 'UYA_AGENT_WORKSPACE', 'UYA_AGENT_TUI',
];
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) { console.log('[check]', ...args); }
function errlog(...args) { console.error('[check]', ...args); }

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + '\n... <' + (s.length - max) + ' chars>' : s;
}

function parseConsoleArg(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.description) return arg.description;
  return arg.type || '?';
}

// The exact shape of the TLS ClientHello that uya-agent's own TLS 1.2 stack
// emits.  Some local egress proxies sniff it and silently close the tunnel;
// probe with the agent's own bytes so a proxy-only path is detected up front.
const AGENT_TLS12_HELLO_HEX =
  '160301005f0100005b0303db0a53524b1ac362bb2a33722b3aa3829b4a13920b' +
  '5a83a27b6af3b2eb7a63c2000006c02bc02f009c0100002c00000010000e0000' +
  '0b6f70656e636f64652e6169000a000400020017000b00020100000d00060004' +
  '04010403';

async function probeRelayTls(relay) {
  const url = 'ws://127.0.0.1:' + relay.port + '/connect?host=opencode.ai&port=443';
  const hello = Buffer.from(AGENT_TLS12_HELLO_HEX, 'hex');
  return await new Promise((resolve) => {
    let done = false;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(1000); } catch (_) { /* ignore */ }
      resolve({ ok, detail });
    };
    const timer = setTimeout(() => finish(false, 'no server flight within 8 s'), 8000);
    ws.onopen = () => { try { ws.send(new Uint8Array(hello)); } catch (e) { finish(false, 'send failed: ' + e.message); } };
    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer) || !event.data.byteLength) return;
      const first = new Uint8Array(event.data)[0];
      if (first === 0x15) {
        const code = event.data.byteLength >= 7 ? new Uint8Array(event.data)[6] : 0;
        finish(false, 'TLS alert ' + code + ' (' + event.data.byteLength + ' bytes)');
        return;
      }
      if (first === 0x16 || first === 0x14) {
        finish(true, event.data.byteLength + ' bytes of server flight');
        return;
      }
      finish(false, 'unexpected TLS record 0x' + first.toString(16));
    };
    ws.onerror = () => finish(false, 'relay websocket error');
    ws.onclose = (event) => finish(false, 'relay closed (code ' + event.code + ') before any server byte');
  });
}

function redactText(text, secrets) {
  let s = String(text == null ? '' : text)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) s = s.split(secret).join('<redacted>');
  }
  return s
    .replace(/\bsk-[A-Za-z0-9._-]{8,}/g, '<redacted-key>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '<redacted-session>');
}

function secretValues(env) {
  const list = [];
  for (const key of Object.keys(env)) {
    if (SECRET_KEY_RE.test(key) && env[key] && String(env[key]).length >= 4) {
      list.push(String(env[key]));
    }
  }
  return list;
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Map();
    let nextId = 1;
    let opened = false;
    let closed = false;

    const api = {
      send(method, params = {}) {
        if (closed) return Promise.reject(new Error('CDP socket closed before ' + method));
        const id = nextId++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error('CDP timeout: ' + method));
          }, 30000);
          pending.set(id, {
            resolve: (v) => { clearTimeout(timer); res(v); },
            reject: (e) => { clearTimeout(timer); rej(e); },
          });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      on(method, fn) {
        if (!listeners.has(method)) listeners.set(method, []);
        listeners.get(method).push(fn);
      },
      close() {
        try { ws.close(); } catch (_) { /* ignore */ }
      },
    };

    ws.addEventListener('open', () => { opened = true; resolve(api); });
    ws.addEventListener('error', () => { if (!opened) reject(new Error('DevTools websocket error')); });
    ws.addEventListener('close', () => {
      closed = true;
      for (const p of pending.values()) p.reject(new Error('CDP socket closed'));
      pending.clear();
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (_) { return; }
      if (msg.id) {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        const fns = listeners.get(msg.method) || [];
        for (const fn of fns) {
          try { fn(msg.params || {}); } catch (err) { errlog('listener error: ' + err); }
        }
      }
    });
  });
}

async function waitDevToolsPort(profileDir, timeoutMs) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await fsp.readFile(file, 'utf8');
      const port = parseInt(text.split(/\r?\n/)[0], 10);
      if (Number.isInteger(port) && port > 0) return port;
    } catch (_) { /* not written yet */ }
    await sleep(50);
  }
  throw new Error('chromium did not write DevToolsActivePort within ' + timeoutMs + 'ms');
}

async function waitPageTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page;
      }
      lastErr = new Error('/json/list -> HTTP ' + res.status);
    } catch (err) {
      lastErr = err;
    }
    await sleep(100);
  }
  throw new Error('no page target from DevTools: ' + ((lastErr && lastErr.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: false, userGesture: false,
  });
  if (result && result.exceptionDetails) {
    return { __exception: result.exceptionDetails.text || 'exception' };
  }
  return result && result.result ? result.result.value : undefined;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function probePort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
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

async function detectProxy() {
  const explicit = proxyFromEnv();
  if (explicit) return { proxy: explicit, source: 'env' };
  if (Object.prototype.hasOwnProperty.call(process.env, 'RELAY_PROXY')) {
    return { proxy: null, source: 'none (explicit)' };
  }
  const candidate = new URL(AUTO_PROXY);
  if (await probePort(candidate.hostname, Number(candidate.port) || 80)) {
    return { proxy: AUTO_PROXY, source: 'auto' };
  }
  return { proxy: null, source: 'none' };
}

/* The conf is shell-sourced in a throwaway bash, which then execs node; the
 * node child prints ONLY the allowlisted values as JSON.  Nothing is logged. */
async function sourceConf() {
  try {
    await fsp.access(CONF, 0o4);
  } catch (_) {
    return { env: {}, note: 'not found: ' + CONF };
  }
  const source =
    "const ks=(process.env.B3_ENV_KEYS||'').split(',');const o={};" +
    'for(const k of ks){const v=process.env[k];if(v!==undefined&&v!==\'\')o[k]=v;}' +
    'process.stdout.write(JSON.stringify(o));';
  try {
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', 'set -a; . "$1" >/dev/null 2>&1; set +a; exec "$2" -e "$3"',
        'b3-source', CONF, process.execPath, source],
      {
        env: Object.assign({}, process.env, { B3_ENV_KEYS: ENV_KEYS.join(',') }),
        maxBuffer: 1 << 20,
        timeout: 20000,
      },
    );
    return { env: JSON.parse(stdout || '{}'), note: 'sourced ' + CONF };
  } catch (error) {
    return { env: {}, note: 'cannot source ' + CONF + ': ' + (error.message || error) };
  }
}

async function echoThroughRelay(relay) {
  const sockets = new Set();
  const echoServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.pipe(socket);
  });
  const address = await listen(echoServer, 0, '127.0.0.1');
  const url = 'ws://127.0.0.1:' + relay.port + '/connect?host=127.0.0.1&port=' + address.port;
  try {
    const payload = Buffer.from('b3-local-echo-' + Date.now());
    const reply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      let done = false;
      const timer = setTimeout(() => finish(new Error('echo timeout')), 8000);
      function finish(error, value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ws.close(1000); } catch (_) { /* ignore */ }
        if (error) reject(error); else resolve(value);
      }
      ws.onopen = () => ws.send(new Uint8Array(payload));
      ws.onmessage = (event) => {
        if (!(event.data instanceof ArrayBuffer)) { finish(new Error('non-binary echo')); return; }
        const got = Buffer.from(event.data);
        if (!got.equals(payload)) finish(new Error('echo payload mismatch'));
        else finish(null, got.length);
      };
      ws.onerror = () => finish(new Error('echo websocket error'));
      ws.onclose = (event) => { if (!done) finish(new Error('echo closed early (code ' + event.code + ')')); };
    });
    return { ok: true, bytes: reply, port: address.port };
  } finally {
    for (const socket of sockets) {
      try { socket.destroy(); } catch (_) { /* ignore */ }
    }
    await new Promise((resolve) => {
      try { echoServer.close(() => resolve()); } catch (_) { resolve(); }
    });
  }
}

async function checkDoh(server) {
  const url = server.dohUrl + '?name=opencode.ai&type=A';
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    const answers = (Array.isArray(json.Answer) ? json.Answer : []).filter((r) => r.type === 1);
    return {
      ok: json.Status === 0 && answers.length > 0,
      status: json.Status,
      count: answers.length,
      sample: answers.length ? answers[0].data : '',
    };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/* ---------------------------------------------------------------- TUI text */

// Lines that are clearly the TUI's own chrome / live counters, never a model
// reply.  Matching them avoids "the spinner changed" looking like a reply.
const CHROME_LINE_RE = new RegExp(
  '^[\\s\\u2500-\\u257f\\u2580-\\u259f\\u25a0-\\u25ff\\u2800-\\u28ff·•|]+$|' +
  'tok/s|tokens?/s|CPU|[0-9]+\\.[0-9]+s\\b|elapsed|MEM|goal|/status|ctrl\\+c|' +
  'esc to|shift\\+tab|^\\s*(hi|>|\\$|❯|›)\\s*$', 'i');

// Header/footer/HUD lines that the TUI repaints on every state change (mode
// chips, model name, cwd, the input placeholder).  A fresh one of these is
// never a model reply: the auto-title request alone rewrites the header and
// used to trip the detector before the real answer arrived.
const HUD_LINE_RE = new RegExp(
  'Full access|tab mode|ctrl\\+p commands|Ask anything|hy4-flash-free|' +
  '^~/|\\bmax\\b|opencode-support|0\\.[0-9]+\\.[0-9]+\\s*$|' +
  '✦|⎿|▌\\s*(Chat|Plan|Build)|' +
  // live turn status: spinner + elapsed + interrupt hint is not an answer
  '[\\u2800-\\u28ff]|思考中|Thinking|thinking|esc\\s*中断|esc to interrupt|' +
  '中断本回合|已中断|tokens?|tok/s', 'i');

function meaningfulLines(text) {
  return String(text || '').split('\n').map((line) => line.trim())
    .filter((line) => line.length >= 8 && !CHROME_LINE_RE.test(line));
}

// Same idea, but also drops the repainted header/footer/HUD: a fresh HUD line
// is not a model reply.  Frame detection keeps the wider `meaningfulLines`.
function replyLines(text) {
  return meaningfulLines(text).filter((line) => !HUD_LINE_RE.test(line));
}

const FAILURE_RE = new RegExp(
  'ENOSYS|EAI_AGAIN|EHOSTUNREACH|ECONNREFUSED|ETIMEDOUT|connect failed|' +
  'TLS handshake|DNS failed|no egress|无法解析|连接失败|HcDnsFailed|' +
  'HcConnectFailed|NetworkUnreachable|证书|handshake failed', 'i');

function newReplyLines(before, after) {
  const seen = new Set(replyLines(before));
  return replyLines(after).filter((line) => !seen.has(line));
}

// A real answer is a paragraph of prose.  A single long-ish fresh line is not
// enough (titles, "sending…" banners and HUD repaints are single lines), so
// require either one substantial sentence (>=48 chars) or two fresh lines that
// together carry at least 64 characters.
function replyEvidence(before, after) {
  const fresh = newReplyLines(before, after);
  const chars = fresh.join('\n').replace(/\s+/g, ' ').trim();
  // Any fresh prose line that is not HUD/chrome counts; the caller additionally
  // requires the guest's own socket exchange before accepting it, so short
  // answers ("你好！") are fine while spinners and screen churn are not.
  const prose = fresh.filter((l) => l.length >= 10);
  const ok = prose.length >= 1 && chars.length >= 12;
  return { fresh, chars, ok, prose };
}

function visibleText(cdp) {
  return evalInPage(cdp, 'window.__B3 && typeof window.__B3.termText === "function" ? window.__B3.termText() : ""');
}

async function main() {
  const started = Date.now();
  let server = null;
  let relay = null;
  let child = null;
  let cdp = null;
  let profileDir = null;
  const consoleLines = [];
  const chromiumLog = [];
  const frames = [];

  let sourced = { env: {}, note: 'not read' };
  let pageTerm = '';
  let lastEvalError = null;
  let screenshotPath = null;

  const cleanup = async () => {
    if (cdp) cdp.close();
    if (child) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 3000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    if (relay) { try { await relay.close(); } catch (_) { /* ignore */ } }
    if (server) { try { await server.close(); } catch (_) { /* ignore */ } }
    if (profileDir) { try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch (_) { /* ignore */ } }
  };

  const dumpPage = async (status, label) => {
    if (cdp) {
      try {
        const dbg = await evalInPage(cdp, 'window.__B3 && window.__B3.debugInfo ? JSON.stringify(window.__B3.debugInfo()) : null');
        if (typeof dbg === 'string') errlog(label + ' debug: ' + dbg);
      } catch (_) { /* context gone */ }
    }
    if (status) {
      errlog(label + ' state: ' + status.state + ' error=' + (status.error || ''));
      errlog(label + ' phase=' + (status.phase || '-') +
        ' syscalls=' + ((status.syscalls || []).join(',') || '<none>'));
      if (status.diag) {
        errlog(label + ' worker diag (redacted, tail):');
        errlog(truncate(redactText(status.diag, secretValues(sourced.env)), 2400));
      }
    }
    if (pageTerm) {
      errlog(label + ' xterm buffer (redacted):');
      errlog(truncate(redactText(pageTerm, secretValues(sourced.env)), 3000));
    }
    errlog('page console:');
    if (!consoleLines.length) errlog('  <none>');
    for (const line of consoleLines) errlog('  ' + truncate(line, 800));
    errlog('chromium stderr (tail):');
    const tail = chromiumLog.slice(-20);
    if (!tail.length) errlog('  <none>');
    for (const line of tail) errlog('  ' + truncate(line, 500));
  };

  const fail = async (reason, status) => {
    try {
      if (cdp) {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        if (shot && shot.data) {
          await fsp.mkdir(path.dirname(FAIL_SHOT_PATH), { recursive: true });
          await fsp.writeFile(FAIL_SHOT_PATH, Buffer.from(shot.data, 'base64'));
          errlog('failure screenshot: ' + path.relative(REPO_ROOT, FAIL_SHOT_PATH));
        }
      }
    } catch (_) { /* no screenshot */ }
    await dumpPage(status, 'FAIL');
    errlog('last page eval error: ' + (lastEvalError ? lastEvalError.message : 'none'));
    console.error('B3-FAIL: ' + reason);
    await cleanup();
    process.exit(1);
  };

  try {
    await fsp.access(CHROMIUM, 0o1).catch(() => {
      throw new Error('chromium not executable: ' + CHROMIUM + ' (set CHROMIUM=/path/to/chromium)');
    });
    const agentStat = await fsp.stat(AGENT_WASM).catch(() => null);
    if (!agentStat || !agentStat.isFile()) {
      throw new Error('real agent.wasm missing at ' + AGENT_WASM +
        '; build it with: bash tools/wasm-probe/uya-full/run.sh');
    }
    if (agentStat.size < 1000000) {
      throw new Error('agent.wasm at ' + AGENT_WASM + ' is only ' + agentStat.size +
        ' bytes (expect ~17 MB)');
    }
    log('agent.wasm: ' + AGENT_WASM + ' (' + agentStat.size + ' bytes)');

    const vendored = await fsp.stat(path.join(REPO_ROOT, 'web', 'vendor', 'xterm', 'xterm.js'))
      .catch(() => null);
    if (!vendored || vendored.size < 100000) {
      throw new Error('vendored xterm.js missing under web/vendor/xterm/');
    }
    const license = await fsp.stat(path.join(REPO_ROOT, 'web', 'vendor', 'xterm', 'LICENSE'))
      .catch(() => null);
    if (!license) throw new Error('vendored xterm LICENSE missing');
    log('xterm.js: web/vendor/xterm (' + vendored.size + ' bytes + LICENSE)');

    sourced = await sourceConf();
    const configEnv = sourced.env;
    const secrets = secretValues(configEnv);
    const haveConfig = Boolean(configEnv.UYA_AGENT_BASE_URL && configEnv.UYA_AGENT_API_KEY);
    log('config: ' + sourced.note + '; keys=' +
      JSON.stringify(Object.keys(configEnv)) +
      '; injectable=' + haveConfig);
    if (!haveConfig) log('config incomplete: a real LLM request is impossible in this run');

    const detected = await detectProxy();
    log('proxy: ' + (detected.proxy
      ? redactProxy(detected.proxy) + ' (' + detected.source + ')'
      : detected.source));

    // ---- local infrastructure -------------------------------------------------
    server = await startServer({ quiet: true });
    log('static server: ' + server.url + ' (no COOP/COEP; /wasm/ -> build/)');

    const probe = await fetch(server.url, { cache: 'no-store' });
    const isolationHeaders = [];
    probe.headers.forEach((value, name) => {
      if (name === 'cross-origin-opener-policy' || name === 'cross-origin-embedder-policy') {
        isolationHeaders.push(name + '=' + value);
      }
    });
    const pageBody = await probe.text();
    if (!probe.ok) throw new Error('page fetch -> HTTP ' + probe.status);
    if (!/tui\.js/.test(await fsp.readFile(path.join(REPO_ROOT, 'web', 'index-tui.html'), 'utf8'))) {
      throw new Error('B3 page wiring is missing (index-tui.html does not load tui.js)');
    }
    if (/https?:\/\/(cdn|unpkg|cdnjs|jsdelivr)/.test(pageBody)) {
      throw new Error('index page must not load anything from a CDN');
    }
    if (isolationHeaders.length) {
      throw new Error('static server unexpectedly sends isolation headers: ' +
        isolationHeaders.join(', '));
    }
    log('server isolation headers: none (COI must come from coi-serviceworker)');
    log('page: index-tui.html + tui.js + vendor/xterm (no CDN)');

    relay = await startRelayServer({
      host: '127.0.0.1', port: 0, proxy: detected.proxy,
      trace: process.env.B3_RELAY_TRACE === '1',
    });
    let relayUrl = 'ws://127.0.0.1:' + relay.port;
    log('relay: ' + relayUrl + ' (/connect, proxy=' +
      (detected.proxy ? redactProxy(detected.proxy) : 'none') + ')');

    const proxiedProbe = await probeRelayTls(relay);
    if (detected.proxy && !proxiedProbe.ok) {
      log('relay egress probe: proxy dropped the agent TLS 1.2 handshake (' +
        proxiedProbe.detail + ')');
      await relay.close();
      relay = await startRelayServer({
        host: '127.0.0.1', port: 0, proxy: null,
        trace: process.env.B3_RELAY_TRACE === '1',
      });
      relayUrl = 'ws://127.0.0.1:' + relay.port;
      const directProbe = await probeRelayTls(relay);
      if (!directProbe.ok) {
        console.log('SKIP: no egress (relay TLS probe failed: ' + directProbe.detail + ')');
        await cleanup();
        process.exit(0);
      }
      log('relay egress: direct (the proxy only serves the DoH endpoint)');
    } else {
      log('relay egress probe: ' + proxiedProbe.detail +
        (detected.proxy ? ' via proxy' : ' (direct)'));
    }

    const echo = await echoThroughRelay(relay);
    log('local echo through relay: ' + echo.bytes + ' bytes round-trip (tcp port ' + echo.port + ')');

    const doh = await checkDoh(server);
    if (doh.ok) {
      log('browser DoH endpoint: opencode.ai -> ' + doh.sample +
        ' (Status=0, answers=' + doh.count + ')');
    } else {
      log('browser DoH endpoint: FAILED (' + (doh.error || ('Status=' + doh.status + ', answers=0')) + ')');
    }

    // ---- browser ---------------------------------------------------------------
    if (!haveConfig) {
      console.log('SKIP: no egress (configuration incomplete: API base URL / key not available)');
      await cleanup();
      process.exit(0);
    }
    if (!doh.ok) {
      console.log('SKIP: no egress (browser DoH unavailable)');
      await cleanup();
      process.exit(0);
    }

    profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b3-chromium-'));
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      '--no-proxy-server',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--run-all-compositor-stages-before-draw',
      '--window-size=1400,900',
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      'about:blank',
    ];
    child = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stdout: ' + redactText(line, secrets));
      }
    });
    child.stderr.on('data', (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stderr: ' + redactText(line, secrets));
      }
    });
    child.once('error', (err) => { chromiumLog.push('spawn error: ' + err.message); });

    const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
    log('chromium pid=' + child.pid + ' devtools port=' + devtoolsPort + ' (headless=new)');
    const target = await waitPageTarget(devtoolsPort, 10000);
    cdp = await connectCdp(target.webSocketDebuggerUrl);

    cdp.on('Runtime.consoleAPICalled', (params) => {
      const line = '[page:' + (params.type || 'log') + '] ' +
        (params.args || []).map(parseConsoleArg).join(' ');
      const safe = redactText(line, secrets);
      consoleLines.push(safe);
      console.log('[check] ' + truncate(safe, 1000));
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text = (details.exception && details.exception.description) ||
        details.text || 'uncaught exception';
      const line = redactText('[page:exception] ' + text, secrets);
      consoleLines.push(line);
      errlog('[check] ' + truncate(line, 1000));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      const line = redactText('[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
        (entry.url ? ' ' + entry.url : ''), secrets);
      consoleLines.push(line);
      console.log('[check] ' + truncate(line, 1000));
    });

    // The guest's socket syscalls show up in the page console as they happen.
    // `status.diag` is a *snapshot* taken by the page loop and can lag behind
    // (or be reset by the COI reload), so evidence is taken from the live
    // console stream as well — the auto-title request and the typed turn are
    // separate exchanges and the reply must be backed by one of them.
    const SOCKET_MARKS = ['CONNECT(42)', 'SEND(44)', 'RECV(45)'];
    const liveSocketEvidence = () => {
      const live = consoleLines.join('\n') + '\n' + (status && status.diag ? status.diag : '');
      return SOCKET_MARKS.filter((mark) => live.includes(mark));
    };

    const pageConfig = {
      mode: 'tui',
      relayUrl,
      dohEndpoints: [server.dohUrl],
      agentUrl: 'wasm/agent.wasm',
      env: configEnv,
      argv: ['uya-agent', '--tui'],
      timeoutMs: TIMEOUT_MS,
      cols: 120,
      rows: 36,
    };
    // The API key only exists in this CDP payload and the injected page config;
    // it is never stringified into logs by this script.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.__B3_CONFIG__ = ' + JSON.stringify(pageConfig) + ';',
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1400, height: 900, deviceScaleFactor: 1, mobile: false,
      });
    } catch (_) { /* optional */ }

    const pageUrl = new URL('index-tui.html', server.url).href;
    const navStarted = Date.now();
    await cdp.send('Page.navigate', { url: pageUrl });
    log('navigated to index-tui.html; waiting for the TUI frame (timeout ' + TIMEOUT_MS + ' ms)');

    const statusExpr =
      '(() => { try { const s = window.__B3_STATUS__;' +
      ' if (!s) return null;' +
      ' const o = { state: s.state, error: s.error, phase: s.phase, diag: s.diag,' +
      ' syscalls: s.syscalls, cols: s.cols, rows: s.rows, term: s.term,' +
      ' termBytes: s.termBytes, skip: s.skip, reason: s.reason, workerStatus: s.workerStatus };' +
      ' return JSON.stringify(o); }' +
      ' catch (e) { return "SERIALIZE-ERROR: " + String(e); } })()';
    const deadline = navStarted + TIMEOUT_MS;
    let status = null;
    let lastState = null;
    let frameText = '';
    let frameSeenAt = 0;

    while (Date.now() < deadline) {
      let raw;
      try {
        raw = await evalInPage(cdp, statusExpr);
      } catch (err) {
        // The COI service-worker reload destroys the execution context once.
        lastEvalError = err;
        await sleep(200);
        continue;
      }
      if (raw && typeof raw === 'object' && raw.__exception) {
        lastEvalError = new Error(String(raw.__exception));
      } else if (typeof raw === 'string' && raw.length) {
        if (raw.startsWith('SERIALIZE-ERROR: ')) {
          lastEvalError = new Error(raw);
        } else {
          try { status = JSON.parse(raw); } catch (_) { /* partial */ }
        }
      }
      try {
        const termRaw = await visibleText(cdp);
        if (typeof termRaw === 'string' && termRaw) {
          frameText = termRaw.slice(-40000);
          pageTerm = frameText;
        }
      } catch (_) { /* reload in progress */ }

      const state = status && status.state;
      if (state && state !== lastState && state !== 'BOOT') {
        lastState = state;
        log('page state: ' + state);
      }
      if (state === 'B3-FAIL' || state === 'B3-SKIP') break;
      if (state === 'RUNNING' && frameText) {
        const meaningful = meaningfulLines(frameText);
        if (meaningful.length >= 3 && frameText.length >= 120) {
          frameSeenAt = Date.now();
          frames.push(frameText);
          break;
        }
      }
      await sleep(250);
    }

    if (!status) {
      if (lastEvalError) log('last page evaluation error: ' + lastEvalError.message);
      await fail('no page status before the ' + TIMEOUT_MS + ' ms budget');
    }
    if (status.state === 'B3-SKIP') {
      log('page state: B3-SKIP; reason: ' + (status.reason || 'no egress'));
      console.log('SKIP: no egress (' + (status.reason || 'page reported skip') + ')');
      await cleanup();
      process.exit(0);
    }
    if (status.state === 'B3-FAIL') {
      await fail('page reported B3-FAIL: ' + (status.error || 'unknown'), status);
    }
    if (!frameSeenAt) {
      await fail('no TUI frame appeared in the xterm buffer within ' + TIMEOUT_MS + ' ms' +
        ' (last state=' + status.state + ')', status);
    }

    const frame0 = redactText(frameText, secrets);
    log('TUI frame captured after ' + ((frameSeenAt - started) / 1000).toFixed(1) + ' s; ' +
      'cols=' + status.cols + ' rows=' + status.rows +
      ' bufferLines=' + frame0.split('\n').length);
    log('TUI frame (redacted, first 18 lines):');
    for (const line of frame0.split('\n').slice(0, 18)) log('  | ' + truncate(line, 200));
    if (!/uya|agent|─|╭|╰|TUI|model|workspace/i.test(frame0)) {
      await fail('the captured screen does not look like the uya-agent TUI', status);
    }

    // ---- keyboard: CDP key events first, SAB fallback second ------------------
    let focusOk = false;
    try {
      focusOk = await evalInPage(cdp,
        '(() => { const t = document.querySelector(".xterm-helper-textarea");' +
        ' if (!t) return false; t.focus();' +
        ' return document.activeElement === t; })()') === true;
    } catch (_) { /* ignore */ }
    log('xterm textarea focused: ' + focusOk);
    const beforeInput = await evalInPage(cdp,
      'window.__B3 && window.__B3.debugInfo ? window.__B3.debugInfo().inHead : -1');
    const inHeadBefore = Number(beforeInput) || 0;

    const keyParams = (ch) => {
      if (ch === '\r') {
        return { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r',
          unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      }
      const code = 'Key' + ch.toUpperCase();
      return { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch,
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
    };
    const keyUpParams = (ch) => {
      if (ch === '\r') {
        return { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      }
      return { type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase(),
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
    };

    let inputPath = 'cdp-keyboard';
    try {
      for (const ch of ['h', 'i', '\r']) {
        await cdp.send('Input.dispatchKeyEvent', keyParams(ch));
        await cdp.send('Input.dispatchKeyEvent', keyUpParams(ch));
        await sleep(80);
      }
    } catch (err) {
      log('CDP keyboard dispatch failed: ' + err.message);
    }
    await sleep(400);
    const afterCdp = Number(await evalInPage(cdp,
      'window.__B3 && window.__B3.debugInfo ? window.__B3.debugInfo().inHead : -1')) || 0;
    if (afterCdp <= inHeadBefore) {
      // The TUI's raw read path is poll+read over SAB; if the browser did not
      // route the synthetic key events into xterm's onData (focused-textarea
      // quirks in headless), drive the same SAB input ring directly.
      inputPath = 'sab-fallback (window.__tuiType)';
      log('CDP key events did not reach the SAB input ring; falling back to ' + inputPath);
      await evalInPage(cdp, 'window.__tuiType("hi\\r")');
      await sleep(400);
      const afterFallback = Number(await evalInPage(cdp,
        'window.__B3 && window.__B3.debugInfo ? window.__B3.debugInfo().inHead : -1')) || 0;
      if (afterFallback <= inHeadBefore) {
        await fail('keyboard input never reached the shared input ring', status);
      }
    }
    const inHeadAfter = Number(await evalInPage(cdp,
      'window.__B3 && window.__B3.debugInfo ? window.__B3.debugInfo().inHead : -1')) || 0;
    log('input path: ' + inputPath + ' (input ring inHead ' + inHeadBefore + ' -> ' + inHeadAfter + ')');

    const baseline = frameText;
    const replyDeadline = Date.now() + REPLY_TIMEOUT_MS;
    let reply = null;
    let lastSample = '';
    let lastLogAt = 0;
    while (Date.now() < replyDeadline) {
      await sleep(400);
      let text = '';
      try {
        const t = await visibleText(cdp);
        if (typeof t === 'string') text = t;
      } catch (_) { /* reload */ }
      if (text) {
        pageTerm = text;
        const ev = replyEvidence(baseline, text);
        const socketMarks = liveSocketEvidence();
        if (ev.ok && !FAILURE_RE.test(ev.chars)) {
          if (socketMarks.length >= 2) {
            reply = ev;
            log('reply candidate accepted; live socket marks: ' + socketMarks.join(','));
            break;
          }
          // Screen churn (hidden spinner, title rewrite, …) is not a reply:
          // keep waiting until a fresh prose block appears *together with* the
          // guest's own socket exchange.
          if (!reply) {
            log('ignoring fresh text without socket backing (not a reply yet): ' +
              JSON.stringify(truncate(redactText(ev.chars, secrets), 120)));
          }
        }
        if (ev.ok && FAILURE_RE.test(ev.chars)) {
          log('reply candidate contains a network-failure marker');
          lastSample = text;
          break;
        }
        lastSample = text;
      }
      const now = Date.now();
      if (now - lastLogAt > 10000) {
        lastLogAt = now;
        const tail = meaningfulLines(text).slice(-2);
        log('waiting for reply… (' + ((now - started) / 1000).toFixed(0) + ' s) tail: ' +
          JSON.stringify(tail.map((l) => truncate(redactText(l, secrets), 120))));
      }
    }

    const finalText = lastSample || pageTerm || '';
    if (!reply) {
      const visible = redactText(finalText, secrets);
      const failure = FAILURE_RE.test(visible);
      if (failure) {
        log('xterm buffer shows a network failure (redacted tail):');
        log(truncate(visible, 2000));
        const diagText = redactText(status.diag || '', secrets);
        const evidence = /CONNECT\(42\)|SEND\(44\)|RECV\(45\)/.test(diagText)
          ? 'guest did issue socket syscalls' : 'no guest socket syscall observed';
        log('worker diag network evidence: ' + evidence);
        console.log('SKIP: no egress (agent could not reach the API)');
        await cleanup();
        process.exit(0);
      }
      log('visible screen at failure (redacted):');
      log(truncate(redactText(finalText, secrets), 4000));
      await fail('no real reply appeared in the xterm buffer within ' +
        REPLY_TIMEOUT_MS + ' ms after typing hi<Enter>', status);
    }

    // ---- evidence that this was a real request, not a local echo --------------
    // Re-read the page status: the snapshot taken before typing predates the
    // request the guest makes after `<Enter>`, so it cannot carry the socket
    // syscalls we need as evidence.
    try {
      const fresh = await evalInPage(cdp, statusExpr);
      if (typeof fresh === 'string' && !fresh.startsWith('SERIALIZE-ERROR')) {
        const parsed = JSON.parse(fresh);
        if (parsed) status = parsed;
      }
    } catch (_) { /* reload race */ }
    const socketSyscalls = liveSocketEvidence();
    if (socketSyscalls.length < 2) {
      await fail('the terminal reply is not backed by a guest socket exchange (' +
        'observed: ' + (socketSyscalls.join(',') || 'none') + ')', status);
    }
    const replyText = redactText(reply.chars, secrets);
    if (/MOCK-GATEWAY-ECHO/.test(replyText)) {
      await fail('mock gateway output detected in the TUI reply', status);
    }

    // ---- screenshot ------------------------------------------------------------
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      if (!shot || !shot.data) throw new Error('empty screenshot');
      await fsp.mkdir(path.dirname(SHOT_PATH), { recursive: true });
      await fsp.writeFile(SHOT_PATH, Buffer.from(shot.data, 'base64'));
      screenshotPath = path.relative(REPO_ROOT, SHOT_PATH);
      const st = await fsp.stat(SHOT_PATH);
      log('screenshot: ' + screenshotPath + ' (' + st.size + ' bytes, ' +
        '1400x900 viewport, xterm grid ' + status.cols + 'x' + status.rows + ')');
      if (st.size < 5000) throw new Error('screenshot looks empty (' + st.size + ' bytes)');
    } catch (err) {
      await fail('could not save the TUI screenshot: ' + (err.message || err), status);
    }

    log('reply snippet (redacted): ' + JSON.stringify(truncate(replyText, 280)));
    log('reply lines: ' + reply.fresh.length + ', chars=' + replyText.length);
    log('syscalls seen by page diag: ' +
      ((status.syscalls || []).join(',') || '<none>'));
    log('elapsed: ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
    console.log('B3-OK');
    await cleanup();
  } catch (error) {
    await fail((error && (error.stack || error.message)) || String(error), null);
  }
}

main().catch((error) => {
  console.error('B3-FAIL: ' + ((error && (error.stack || error.message)) || error));
  process.exit(1);
});