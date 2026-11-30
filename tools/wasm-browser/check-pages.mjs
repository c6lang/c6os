#!/usr/bin/env node
/* B4 acceptance: deploy the legacy browser TUI agent as a pure-static GitHub
 * Pages site and prove it works under *project-page* semantics.
 *
 * The Pages root is now the wasm Alpine BusyBox TTY (validated separately by
 * check-pages-alpine.mjs); this script exercises the old uya-agent TUI at
 * /c6os/agent.html so that capability stays covered.
 *
 * Pipeline under test:
 *   web/dist/ (assembled by `make wasm-pages`)
 *     served by tools/wasm-browser/serve-pages.mjs at /c6os/
 *     (NO COOP/COEP, no /wasm/ alias, no test endpoints, .nojekyll present)
 *       -> coi-serviceworker.js adds the isolation headers inside the /c6os/
 *          scope and reloads once
 *       -> settings are injected into localStorage (the page itself prompts for
 *          them on a first run) and the page reloads
 *       -> host-worker.js (c6os.wasm + uya-agent.wasm, Atomics.wait)
 *         -> net-worker.js (WebSocket relay + browser DoH)
 *           -> tools/ws-relay/relay-server.mjs (same process, real TCP/TLS)
 *             -> the LLM API from ~/opencode-suppurt.conf
 *
 * The API key is sourced at runtime from ~/opencode-suppurt.conf into this
 * node process, then travels only through the CDP localStorage injection.
 * It is never printed, never written into the repo, and every log line is
 * redacted again.  The script also scans web/dist/ and the page sources for
 * key patterns before touching the network.
 *
 * Env (all optional):
 *   CHROMIUM=/usr/bin/chromium
 *   B4_TIMEOUT_MS=300000          page+TUI budget (17 MB wasm + LLM round-trip)
 *   B4_REPLY_TIMEOUT_MS=150000    wait for the reply in the xterm buffer
 *   B4_CONFIG_TIMEOUT_MS=60000    first-run settings-panel/COI budget
 *   B4_AGENT_WASM=...             default build/wasm-probe/uya-full/agent.wasm
 *   B4_CONF=~/opencode-suppurt.conf
 *   RELAY_PROXY / HTTPS_PROXY     egress proxy, also auto-detects 127.0.0.1:2334
 *
 * No egress (missing config, DoH blocked, relay cannot connect): print
 * `SKIP: no egress (...)` and exit 0 after the local static/secret checks.
 * Success ends with the single line `B4-OK`.
 */
import { execFile, spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startPagesServer, startDohServer } from './serve-pages.mjs';
import { startRelayServer } from '../ws-relay/relay-server.mjs';
import { proxyFromEnv, redactProxy } from '../ws-relay/netutil.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO_ROOT, 'web');
const DIST = path.join(WEB, 'dist');
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.B4_TIMEOUT_MS || 300000) || 300000;
const REPLY_TIMEOUT_MS = Number(process.env.B4_REPLY_TIMEOUT_MS || 150000) || 150000;
const CONFIG_TIMEOUT_MS = Number(process.env.B4_CONFIG_TIMEOUT_MS || 60000) || 60000;
const AGENT_WASM = process.env.B4_AGENT_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full', 'agent.wasm');
const CONF = process.env.B4_CONF || path.join(os.homedir(), 'opencode-suppurt.conf');
const SHOT_PATH = path.join(REPO_ROOT, 'build', 'wasm-browser', 'pages.png');
const FAIL_SHOT_PATH = path.join(REPO_ROOT, 'build', 'wasm-browser', 'pages-fail.png');
const AUTO_PROXY = 'http://127.0.0.1:2334';
const PREFIX = '/c6os';
const STORE_KEY = 'c6os.pages.config';
const AGENT_URL = 'wasm/uya-agent.wasm';

const EXPECTED_DIST = [
  // Root page (Alpine TTY) and the legacy TUI page/worker assets.
  'index.html',
  'agent.html',
  'alpine-page.js',
  'alpine-worker.bundle.js',
  'tty-layout.mjs',
  'image.json',
  'image/bin/busybox',
  'tui.js',
  'host-worker.js',
  'net-worker.js',
  'coi-serviceworker.js',
  'vendor/xterm/xterm.js',
  'vendor/xterm/xterm.css',
  'vendor/xterm/LICENSE',
  'vendor/xterm/VERSION',
  'wasm/c6os.wasm',
  'wasm/uya-agent.wasm',
  '.nojekyll',
];

// Only these may cross from the sourced conf into the page.  UYA_AGENT_DNS is
// deliberately excluded (the browser guest must use the virtual resolv.conf;
// DoH answers UDP:53 in the nested worker).
const ENV_KEYS = [
  'UYA_AGENT_BASE_URL', 'UYA_AGENT_API_KEY', 'UYA_AGENT_MODEL', 'UYA_AGENT_API',
  'UYA_AGENT_CONTEXT_WINDOW', 'UYA_AGENT_REASONING_EFFORT', 'UYA_AGENT_PROVIDER',
  'UYA_AGENT_TITLE', 'UYA_AGENT_WORKSPACE', 'UYA_AGENT_TUI',
];
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD/i;
// Key-shaped literals (OpenAI-style).  These must never be baked into the
// static site or its page sources.
const KEY_PATTERN = /(?:sk|rk|pk)-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/;
const KEY_ASSIGN_PATTERN =
  /(?:api[_-]?key|apikey|access[_-]?token|secret[_-]?key)\s*[:=]\s*["'][A-Za-z0-9._+/=-]{16,}["']/i;
const TEXT_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.txt',
  '.md', '.map', '.svg', '.xml', '.nojekyll']);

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

// The exact TLS ClientHello shape of uya-agent's own TLS 1.2 stack: some local
// egress proxies sniff it and silently close the tunnel, so probe with the
// agent's own bytes before trusting a proxy path.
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
    ws.onopen = () => {
      try { ws.send(new Uint8Array(hello)); } catch (e) { finish(false, 'send failed: ' + e.message); }
    };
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
    "const ks=(process.env.B4_ENV_KEYS||'').split(',');const o={};" +
    'for(const k of ks){const v=process.env[k];if(v!==undefined&&v!==\'\')o[k]=v;}' +
    'process.stdout.write(JSON.stringify(o));';
  try {
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', 'set -a; . "$1" >/dev/null 2>&1; set +a; exec "$2" -e "$3"',
        'b4-source', CONF, process.execPath, source],
      {
        env: Object.assign({}, process.env, { B4_ENV_KEYS: ENV_KEYS.join(',') }),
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
    const payload = Buffer.from('b4-local-echo-' + Date.now());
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

async function checkDoh(doh) {
  const url = doh.dohUrl + '?name=opencode.ai&type=A';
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

/* ------------------------------------------------------------------ dist scan */

async function walkFiles(root) {
  const out = [];
  async function visit(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await visit(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  await visit(root);
  return out;
}

function relOf(file) {
  return path.relative(REPO_ROOT, file);
}

async function assertDistTree() {
  const checks = [];
  for (const rel of EXPECTED_DIST) {
    const st = await fsp.stat(path.join(DIST, rel)).catch(() => null);
    if (!st || !st.isFile()) throw new Error('web/dist is missing ' + rel +
      '; run `make wasm-pages`');
    checks.push(rel + '=' + st.size + 'B');
  }
  if (await fsp.stat(path.join(DIST, 'index-hi.html')).catch(() => null)) {
    throw new Error('web/dist must not contain the B2 index-hi.html page');
  }
  const agent = await fsp.stat(path.join(DIST, 'wasm', 'uya-agent.wasm'));
  if (agent.size < 1000000) {
    throw new Error('web/dist/wasm/uya-agent.wasm is only ' + agent.size + ' B');
  }

  const html = await fsp.readFile(path.join(DIST, 'agent.html'), 'utf8');
  if (!/\.\/tui\.js/.test(html)) throw new Error('dist agent.html does not load ./tui.js');
  if (/(?:src|href)\s*=\s*["']\/(?!\/)/i.test(html)) {
    throw new Error('dist agent.html has a root-absolute src/href');
  }
  if (/https?:\/\/(?:cdn|unpkg|cdnjs|jsdelivr)\./i.test(html)) {
    throw new Error('dist agent.html references a CDN');
  }
  if (html.includes('/c6os/')) {
    throw new Error('dist agent.html hardcodes the /c6os/ project prefix');
  }
  const refs = [];
  const re = /(?:src|href)\s*=\s*"([^"]+)"/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const value = m[1];
    if (!value || value.startsWith('#') || value.startsWith('data:') ||
        /^https?:/i.test(value)) continue;
    const rel = value.replace(/^\.\//, '').split(/[?#]/)[0];
    refs.push(rel);
    const st = await fsp.stat(path.join(DIST, rel)).catch(() => null);
    if (!st || !st.isFile()) {
      throw new Error('dist agent.html references a missing local asset: ' + value);
    }
  }
  checks.push('agent-relative-assets=' + refs.join(','));

  // The root page must be the Alpine TTY, not the legacy TUI.  The Alpine
  // layout itself is checked in detail by check-pages-alpine.mjs.
  const alpineHtml = await fsp.readFile(path.join(DIST, 'index.html'), 'utf8');
  if (!/\.\/alpine-page\.js/.test(alpineHtml)) {
    throw new Error('dist index.html does not load ./alpine-page.js');
  }
  if (/(?:src|href)\s*=\s*["']\/(?!\/)/i.test(alpineHtml)) {
    throw new Error('dist index.html has a root-absolute src/href');
  }
  if (alpineHtml.includes('/c6os/')) {
    throw new Error('dist index.html hardcodes the /c6os/ project prefix');
  }
  checks.push('index=alpine-tty');

  const tui = await fsp.readFile(path.join(DIST, 'tui.js'), 'utf8');
  const host = await fsp.readFile(path.join(DIST, 'host-worker.js'), 'utf8');
  if (!/new\s+Worker\(\s*'host-worker\.js'\s*\)/.test(tui)) {
    throw new Error('tui.js must start a relative host-worker.js');
  }
  if (!/new\s+Worker\(\s*'net-worker\.js'\s*\)/.test(host)) {
    throw new Error('host-worker.js must start a relative net-worker.js');
  }
  checks.push('workers=relative');

  const sw = await fsp.readFile(path.join(DIST, 'coi-serviceworker.js'), 'utf8');
  if (!/new URL\('\.\/', location\.href\)\.pathname/.test(sw)) {
    throw new Error('coi-serviceworker.js must derive its scope from the page URL');
  }
  checks.push('sw-scope=relative');

  const nojekyll = await fsp.stat(path.join(DIST, '.nojekyll'));
  if (nojekyll.size !== 0) throw new Error('dist .nojekyll must be an empty file');
  checks.push('nojekyll=empty');
  return checks;
}

async function scanSecrets(secrets) {
  const files = await walkFiles(DIST);
  for (const name of ['index-tui.html', 'tui.js', 'host-worker.js', 'net-worker.js',
    'coi-serviceworker.js']) {
    files.push(path.join(WEB, name));
  }
  const secretBuffers = secrets.filter((s) => s).map((s) => Buffer.from(s, 'utf8'));
  const findings = [];
  let textScanned = 0;
  for (const file of files) {
    const buf = await fsp.readFile(file);
    for (let i = 0; i < secretBuffers.length; i++) {
      if (buf.indexOf(secretBuffers[i]) >= 0) {
        findings.push(relOf(file) + ': contains the injected API key value');
      }
    }
    const ext = path.extname(file).toLowerCase();
    if (!TEXT_EXT.has(ext) && path.basename(file) !== '.nojekyll') continue;
    textScanned++;
    const text = buf.toString('utf8');
    const key = text.match(KEY_PATTERN);
    if (key) findings.push(relOf(file) + ': key-shaped literal ' + truncate(key[0], 12) + '…');
    const assign = text.match(KEY_ASSIGN_PATTERN);
    if (assign) {
      findings.push(relOf(file) + ': hardcoded key assignment ' +
        truncate(assign[0], 24) + '…');
    }
  }
  return { findings, files: files.length, textScanned };
}

/* ------------------------------------------------------------ Pages semantics */

async function checkPagesServer(server) {
  const checks = [];
  const base = server.url.replace(/\/$/, '');

  const rootPage = await fetch(server.url, { cache: 'no-store' });
  if (!rootPage.ok) throw new Error('/c6os/ -> HTTP ' + rootPage.status);
  const rootHtml = await rootPage.text();
  if (!rootHtml.includes('./alpine-page.js')) {
    throw new Error('/c6os/ is not the Alpine TTY page');
  }
  checks.push('/c6os/=200 alpine html');

  const page = await fetch(server.url + 'agent.html', { cache: 'no-store' });
  if (!page.ok) throw new Error('/c6os/agent.html -> HTTP ' + page.status);
  const ctype = page.headers.get('content-type') || '';
  if (!/text\/html/.test(ctype)) {
    throw new Error('/c6os/agent.html content-type is ' + ctype);
  }
  const isolation = [];
  page.headers.forEach((value, name) => {
    if (name === 'cross-origin-opener-policy' ||
        name === 'cross-origin-embedder-policy') {
      isolation.push(name + '=' + value);
    }
  });
  if (isolation.length) {
    throw new Error('Pages server sent isolation headers: ' + isolation.join(', '));
  }
  const html = await page.text();
  if (!html.includes('./tui.js')) {
    throw new Error('/c6os/agent.html is not the legacy TUI page');
  }
  checks.push('/c6os/agent.html=200 html no-COOP/COEP');

  const noSlash = await fetch(base, { redirect: 'manual', cache: 'no-store' });
  if (noSlash.status !== 301 || (noSlash.headers.get('location') || '') !== PREFIX + '/') {
    throw new Error('/c6os redirect is ' + noSlash.status + ' -> ' +
      (noSlash.headers.get('location') || '<none>'));
  }
  checks.push('/c6os->301 ' + PREFIX + '/');

  const miss = await fetch(server.url + 'no-such-file.js', { cache: 'no-store' });
  if (miss.status !== 404) throw new Error('unknown file -> HTTP ' + miss.status);
  checks.push('unknown=404');

  const rootAlias = await fetch('http://127.0.0.1:' + server.port + '/wasm/c6os.wasm',
    { cache: 'no-store' });
  if (rootAlias.status !== 404) {
    throw new Error('/wasm/ alias must not exist on Pages (HTTP ' + rootAlias.status + ')');
  }
  checks.push('/wasm/alias=404');

  const dohOnPages = await fetch('http://127.0.0.1:' + server.port +
    '/dns-query?name=example.com&type=A', { cache: 'no-store' });
  if (dohOnPages.status !== 404) {
    throw new Error('Pages server must be pure static; /dns-query -> HTTP ' +
      dohOnPages.status);
  }
  checks.push('/dns-query=404');

  const wasm = await fetch(server.url + 'wasm/c6os.wasm', { cache: 'no-store' });
  if (!wasm.ok) throw new Error('/c6os/wasm/c6os.wasm -> HTTP ' + wasm.status);
  if (!/application\/wasm/.test(wasm.headers.get('content-type') || '')) {
    throw new Error('c6os.wasm content-type is ' +
      (wasm.headers.get('content-type') || '<none>'));
  }
  await wasm.arrayBuffer();
  checks.push('/c6os/wasm/c6os.wasm=200 application/wasm');

  const agentHead = await fetch(server.url + 'wasm/uya-agent.wasm', {
    method: 'HEAD', cache: 'no-store',
  });
  const agentLen = Number(agentHead.headers.get('content-length') || 0);
  if (!agentHead.ok || agentLen < 1000000) {
    throw new Error('/c6os/wasm/uya-agent.wasm HEAD -> ' + agentHead.status +
      ' len=' + agentLen);
  }
  checks.push('/c6os/wasm/uya-agent.wasm=200 ' + agentLen + 'B');

  const nojekyll = await fetch(server.url + '.nojekyll', { cache: 'no-store' });
  if (!nojekyll.ok) throw new Error('/c6os/.nojekyll -> HTTP ' + nojekyll.status);
  checks.push('/c6os/.nojekyll=200');

  const js = await fetch(server.url + 'tui.js', { cache: 'no-store' });
  if (!js.ok || !/javascript/.test(js.headers.get('content-type') || '')) {
    throw new Error('/c6os/tui.js is not javascript');
  }
  checks.push('tui.js=200 javascript');

  return checks;
}

/* ---------------------------------------------------------------- TUI text */

// Lines that are clearly the TUI's own chrome / live counters, never a model
// reply.  Matching them avoids "the spinner changed" looking like a reply.
const CHROME_LINE_RE = new RegExp(
  '^[\\s\\u2500-\\u257f\\u2580-\\u259f\\u25a0-\\u25ff\\u2800-\\u28ff·•|]+$|' +
  'tok/s|tokens?/s|CPU|[0-9]+\\.[0-9]+s\\b|elapsed|MEM|goal|/status|ctrl\\+c|' +
  'esc to|shift\\+tab|^\\s*(hi|>|\\$|❯|›)\\s*$', 'i');

const HUD_LINE_RE = new RegExp(
  'Full access|tab mode|ctrl\\+p commands|Ask anything|hy4-flash-free|' +
  '^~/|\\bmax\\b|opencode-support|0\\.[0-9]+\\.[0-9]+\\s*$|' +
  '✦|⎿|▌\\s*(Chat|Plan|Build)|' +
  '[\\u2800-\\u28ff]|思考中|Thinking|thinking|esc\\s*中断|esc to interrupt|' +
  '中断本回合|已中断|tokens?|tok/s', 'i');

function meaningfulLines(text) {
  return String(text || '').split('\n').map((line) => line.trim())
    .filter((line) => line.length >= 8 && !CHROME_LINE_RE.test(line));
}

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

function replyEvidence(before, after) {
  const fresh = newReplyLines(before, after);
  const chars = fresh.join('\n').replace(/\s+/g, ' ').trim();
  const prose = fresh.filter((l) => l.length >= 10);
  const ok = prose.length >= 1 && chars.length >= 12;
  return { fresh, chars, ok, prose };
}

function visibleText(cdp) {
  return evalInPage(cdp,
    'window.__B3 && typeof window.__B3.termText === "function" ? window.__B3.termText() : ""');
}

/* ------------------------------------------------------------------- main */

async function main() {
  const started = Date.now();
  let server = null;
  let doh = null;
  let relay = null;
  let child = null;
  let cdp = null;
  let profileDir = null;
  const consoleLines = [];
  const chromiumLog = [];
  const frames = [];
  let secretLeakInConsole = false;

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
    if (doh) { try { await doh.close(); } catch (_) { /* ignore */ } }
    if (server) { try { await server.close(); } catch (_) { /* ignore */ } }
    if (profileDir) {
      try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  };

  const dumpPage = async (status, label) => {
    if (cdp) {
      try {
        const dbg = await evalInPage(cdp,
          'window.__B3 && window.__B3.debugInfo ? JSON.stringify(window.__B3.debugInfo()) : null');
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
    console.error('B4-FAIL: ' + reason);
    await cleanup();
    process.exit(1);
  };

  const skip = async (reason) => {
    console.log('SKIP: no egress (' + reason + ')');
    await cleanup();
    process.exit(0);
  };

  try {
    await fsp.access(CHROMIUM, 0o1).catch(() => {
      throw new Error('chromium not executable: ' + CHROMIUM +
        ' (set CHROMIUM=/path/to/chromium)');
    });
    const agentStat = await fsp.stat(AGENT_WASM).catch(() => null);
    if (!agentStat || !agentStat.isFile() || agentStat.size < 1000000) {
      throw new Error('real agent.wasm missing at ' + AGENT_WASM +
        '; build it with: bash tools/wasm-probe/uya-full/run.sh');
    }

    sourced = await sourceConf();
    const configEnv = sourced.env;
    const secrets = secretValues(configEnv);
    const haveConfig = Boolean(configEnv.UYA_AGENT_BASE_URL &&
      configEnv.UYA_AGENT_API_KEY && configEnv.UYA_AGENT_MODEL);
    log('config: ' + sourced.note + '; keys=' +
      JSON.stringify(Object.keys(configEnv)) +
      '; injectable=' + haveConfig);

    // ---- static tree + secret scan (no network needed) ----------------------
    const distChecks = await assertDistTree();
    log('dist layout: ' + distChecks.join('; '));
    const scan = await scanSecrets(secrets);
    log('secret scan: ' + scan.files + ' files (' + scan.textScanned +
      ' text) under web/dist + page sources: ' +
      (scan.findings.length ? scan.findings.join('; ') : 'no API-key patterns'));
    if (scan.findings.length) {
      await fail('secret scan failed: ' + scan.findings.join('; '), null);
    }

    const detected = await detectProxy();
    log('proxy: ' + (detected.proxy
      ? redactProxy(detected.proxy) + ' (' + detected.source + ')'
      : detected.source));

    // ---- pages server at a project subpath ----------------------------------
    server = await startPagesServer({ quiet: true });
    log('pages server: ' + server.url + ' (root=' +
      path.relative(REPO_ROOT, server.root) + ', prefix=' + server.prefix +
      ', no COOP/COEP)');
    const pagesChecks = await checkPagesServer(server);
    log('Pages semantics: ' + pagesChecks.join('; '));

    // Test-only DoH sidecar: the Pages server itself stays pure static.
    doh = await startDohServer({ quiet: true, proxy: detected.proxy });
    log('test DoH sidecar: ' + doh.dohUrl + ' (outside the published tree)');
    const dohCheck = await checkDoh(doh);
    if (dohCheck.ok) {
      log('DoH: opencode.ai -> ' + dohCheck.sample +
        ' (Status=0, answers=' + dohCheck.count + ')');
    } else {
      log('DoH: FAILED (' +
        (dohCheck.error || ('Status=' + dohCheck.status + ', answers=0')) + ')');
    }

    // ---- relay with real egress ---------------------------------------------
    relay = await startRelayServer({
      host: '127.0.0.1', port: 0, proxy: detected.proxy,
      trace: process.env.B4_RELAY_TRACE === '1',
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
        trace: process.env.B4_RELAY_TRACE === '1',
      });
      relayUrl = 'ws://127.0.0.1:' + relay.port;
      const directProbe = await probeRelayTls(relay);
      if (!directProbe.ok) {
        await skip('relay TLS probe failed: ' + directProbe.detail);
      }
      log('relay egress: direct (the proxy only serves the DoH sidecar)');
    } else {
      log('relay egress probe: ' + proxiedProbe.detail +
        (detected.proxy ? ' via proxy' : ' (direct)'));
    }

    const echo = await echoThroughRelay(relay);
    log('local echo through relay: ' + echo.bytes +
      ' bytes round-trip (tcp port ' + echo.port + ')');

    if (!haveConfig) {
      await skip('configuration incomplete: API base URL / key / model not available in ' +
        CONF);
    }
    if (!dohCheck.ok) await skip('browser DoH unavailable');

    // ---- browser ------------------------------------------------------------
    profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b4-chromium-'));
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

    const noteLeak = (raw) => {
      for (const secret of secrets) {
        if (secret && String(raw).includes(secret)) secretLeakInConsole = true;
      }
    };
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const line = '[page:' + (params.type || 'log') + '] ' +
        (params.args || []).map(parseConsoleArg).join(' ');
      noteLeak(line);
      const safe = redactText(line, secrets);
      consoleLines.push(safe);
      console.log('[check] ' + truncate(safe, 1000));
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text = (details.exception && details.exception.description) ||
        details.text || 'uncaught exception';
      noteLeak(text);
      const line = redactText('[page:exception] ' + text, secrets);
      consoleLines.push(line);
      errlog('[check] ' + truncate(line, 1000));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      const raw = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
        (entry.url ? ' ' + entry.url : '');
      noteLeak(raw);
      const line = redactText(raw, secrets);
      consoleLines.push(line);
      console.log('[check] ' + truncate(line, 1000));
    });

    // The guest's socket syscalls show up in the page console as they happen.
    const SOCKET_MARKS = ['CONNECT(42)', 'SEND(44)', 'RECV(45)'];
    const liveSocketEvidence = () => {
      const live = consoleLines.join('\n') + '\n' + (status && status.diag ? status.diag : '');
      return SOCKET_MARKS.filter((mark) => live.includes(mark));
    };

    const statusExpr =
      '(() => { try { const s = window.__B3_STATUS__;' +
      ' if (!s) return null;' +
      ' const o = { state: s.state, error: s.error, phase: s.phase, diag: s.diag,' +
      ' syscalls: s.syscalls, cols: s.cols, rows: s.rows, term: s.term,' +
      ' termBytes: s.termBytes, skip: s.skip, reason: s.reason,' +
      ' configSource: s.configSource, configComplete: s.configComplete,' +
      ' crossOriginIsolated: s.crossOriginIsolated, workerStatus: s.workerStatus };' +
      ' return JSON.stringify(o); }' +
      ' catch (e) { return "SERIALIZE-ERROR: " + String(e); } })()';

    const panelExpr =
      '(() => { try {' +
      ' const p = document.getElementById("settings");' +
      ' const k = document.getElementById("set-key");' +
      ' const ids = ["set-relay","set-base","set-model","set-key","set-api"];' +
      ' return JSON.stringify({' +
      '  visible: !!p && !p.hidden,' +
      '  fields: ids.filter((id) => !!document.getElementById(id)),' +
      '  keyValueEmpty: !k || k.value === "",' +
      '  keyPlaceholder: k ? k.placeholder : "",' +
      '  banner: (document.getElementById("banner") || {}).textContent || ""' +
      ' }); } catch (e) { return "PANEL-ERROR: " + String(e); } })()';

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1400, height: 900, deviceScaleFactor: 1, mobile: false,
      });
    } catch (_) { /* optional */ }

    // ---- first run: COI + missing-config panel ------------------------------
    let status = null;
    const pageUrl = server.url + 'agent.html';
    await cdp.send('Page.navigate', { url: pageUrl });
    log('navigated to ' + pageUrl +
      ' with empty localStorage; expecting the COI reload + CONFIG panel');

    const firstDeadline = Date.now() + CONFIG_TIMEOUT_MS;
    let firstPanel = null;
    let firstState = null;
    while (Date.now() < firstDeadline) {
      let raw;
      try {
        raw = await evalInPage(cdp, statusExpr);
      } catch (err) {
        lastEvalError = err;
        await sleep(250);
        continue;
      }
      if (typeof raw === 'string' && raw.length && !raw.startsWith('SERIALIZE-ERROR')) {
        try { status = JSON.parse(raw); } catch (_) { /* partial */ }
      }
      const state = status && status.state;
      if (state && state !== firstState && state !== 'BOOT') {
        firstState = state;
        log('first-run page state: ' + state);
      }
      if (state === 'B3-FAIL') {
        await fail('page reported B3-FAIL before settings: ' +
          (status.error || 'unknown'), status);
      }
      if (state === 'RUNNING' || state === 'B3-OK') {
        await fail('the wasm worker started even though no settings were stored', status);
      }
      if (status && status.crossOriginIsolated === true && state === 'CONFIG') {
        const rawPanel = await evalInPage(cdp, panelExpr);
        if (typeof rawPanel === 'string' && !rawPanel.startsWith('PANEL-ERROR')) {
          try { firstPanel = JSON.parse(rawPanel); } catch (_) { /* retry */ }
        }
        if (firstPanel && firstPanel.visible) break;
      }
      await sleep(250);
    }
    if (!status || !firstPanel || !firstPanel.visible) {
      await fail('the first-run settings panel did not appear (state=' +
        (status && status.state) + ', crossOriginIsolated=' +
        (status && status.crossOriginIsolated) + ')', status);
    }
    if (status.configSource !== 'none') {
      await fail('first run unexpectedly reported config source ' + status.configSource, status);
    }
    if (firstPanel.fields.length !== 5) {
      await fail('settings panel is missing fields (found: ' +
        firstPanel.fields.join(',') + ')', status);
    }
    if (!firstPanel.keyValueEmpty) {
      await fail('the API-key input must never be prefilled from storage', status);
    }
    log('first-run CONFIG panel visible: fields=' + firstPanel.fields.join(',') +
      '; key input empty=' + firstPanel.keyValueEmpty +
      '; rel/COI reload completed');

    // ---- inject the runtime settings into localStorage ----------------------
    const panelConfig = {
      relayUrl,
      baseUrl: configEnv.UYA_AGENT_BASE_URL,
      model: configEnv.UYA_AGENT_MODEL,
      apiKey: configEnv.UYA_AGENT_API_KEY,
      apiType: configEnv.UYA_AGENT_API || 'openai-completions',
      contextWindow: configEnv.UYA_AGENT_CONTEXT_WINDOW || '',
      reasoningEffort: configEnv.UYA_AGENT_REASONING_EFFORT || '',
      provider: configEnv.UYA_AGENT_PROVIDER || '',
      agentUrl: AGENT_URL,
      dohEndpoints: [doh.dohUrl],
      // A deterministic grid (the same one B3 used) makes the frame text and
      // screenshot reproducible; the settings panel itself does not store it.
      cols: 120,
      rows: 36,
    };
    const storeLiteral = JSON.stringify(STORE_KEY);
    const valueLiteral = JSON.stringify(JSON.stringify(panelConfig));
    const storeExpr =
      '(() => { try { localStorage.setItem(' + storeLiteral + ', ' + valueLiteral + ');' +
      ' return true; } catch (e) { return "STORE-ERROR:" + (e && e.name); } })()';
    const stored = await evalInPage(cdp, storeExpr);
    if (stored !== true) {
      await fail('could not store the settings in localStorage: ' +
        truncate(JSON.stringify(stored), 200), status);
    }
    const storedLen = Number(await evalInPage(cdp,
      '(() => { try { const v = localStorage.getItem(' + storeLiteral + ');' +
      ' return v ? v.length : 0; } catch (e) { return -1; } })()'));
    if (!(storedLen > 0)) {
      await fail('localStorage read-back failed after injection', status);
    }
    // Never keep the secret in the live DOM for the reload window.
    await evalInPage(cdp,
      '(() => { const k = document.getElementById("set-key");' +
      ' if (k) { k.value = ""; } return true; })()');
    log('localStorage "' + STORE_KEY + '" injected (' + storedLen +
      ' chars; relay/base/model/api/key; key never logged)');

    await cdp.send('Page.reload', { ignoreCache: true });
    log('reloaded with stored settings; waiting for the TUI frame (timeout ' +
      TIMEOUT_MS + ' ms)');

    // ---- TUI frame ----------------------------------------------------------
    const deadline = Date.now() + TIMEOUT_MS;
    let lastState = null;
    let frameText = '';
    let frameSeenAt = 0;
    let reloadStarted = Date.now();
    let configAfterInjectSince = 0;

    while (Date.now() < deadline) {
      let raw;
      try {
        raw = await evalInPage(cdp, statusExpr);
      } catch (err) {
        // The reload destroys the execution context once.
        lastEvalError = err;
        await sleep(200);
        continue;
      }
      if (typeof raw === 'string' && raw.length && !raw.startsWith('SERIALIZE-ERROR')) {
        try { status = JSON.parse(raw); } catch (_) { /* partial */ }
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
      if (state === 'CONFIG' && reloadStarted && Date.now() - reloadStarted > 6000) {
        if (!configAfterInjectSince) configAfterInjectSince = Date.now();
        if (Date.now() - configAfterInjectSince > 6000) {
          await fail('the page still shows CONFIG after the localStorage injection ' +
            '(configSource=' + (status && status.configSource) + ')', status);
        }
      } else {
        configAfterInjectSince = 0;
      }
      if (state === 'B3-FAIL' || state === 'B3-SKIP') break;
      if (state === 'RUNNING' && frameText) {
        const meaningful = meaningfulLines(frameText);
        // A real TUI frame is the block-art header + the composer/footer; on a
        // wide window the chrome-only lines are sparse, so accept either two
        // substantive lines or a recognizable TUI signature.
        const looksLikeTui = /Ask anything|Full access|uya-agent|opencode|▌/i.test(frameText);
        if (frameText.length >= 200 && (meaningful.length >= 2 || looksLikeTui)) {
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
      await skip(status.reason || 'page reported skip');
    }
    if (status.state === 'B3-FAIL') {
      await fail('page reported B3-FAIL: ' + (status.error || 'unknown'), status);
    }
    if (!frameSeenAt) {
      await fail('no TUI frame appeared in the xterm buffer within ' + TIMEOUT_MS +
        ' ms (last state=' + status.state + ')', status);
    }

    const frame0 = redactText(frameText, secrets);
    log('TUI frame captured after ' + ((frameSeenAt - started) / 1000).toFixed(1) +
      ' s; cols=' + status.cols + ' rows=' + status.rows +
      ' bufferLines=' + frame0.split('\n').length);
    log('TUI frame (redacted, first 18 lines):');
    for (const line of frame0.split('\n').slice(0, 18)) log('  | ' + truncate(line, 200));
    if (!/uya|agent|─|╭|╰|TUI|model|workspace/i.test(frame0)) {
      await fail('the captured screen does not look like the uya-agent TUI', status);
    }

    // ---- keyboard: CDP key events first, SAB fallback second -----------------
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
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0),
        nativeVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
    };
    const keyUpParams = (ch) => {
      if (ch === '\r') {
        return { type: 'keyUp', key: 'Enter', code: 'Enter',
          windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      }
      return { type: 'keyUp', key: ch, code: 'Key' + ch.toUpperCase(),
        windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0),
        nativeVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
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
    log('input path: ' + inputPath + ' (input ring inHead ' +
      inHeadBefore + ' -> ' + inHeadAfter + ')');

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
      if (FAILURE_RE.test(visible)) {
        log('xterm buffer shows a network failure (redacted tail):');
        log(truncate(visible, 2000));
        const diagText = redactText(status.diag || '', secrets);
        const evidence = /CONNECT\(42\)|SEND\(44\)|RECV\(45\)/.test(diagText)
          ? 'guest did issue socket syscalls' : 'no guest socket syscall observed';
        log('worker diag network evidence: ' + evidence);
        await skip('agent could not reach the API');
      }
      log('visible screen at failure (redacted):');
      log(truncate(redactText(finalText, secrets), 4000));
      await fail('no real reply appeared in the xterm buffer within ' +
        REPLY_TIMEOUT_MS + ' ms after typing hi<Enter>', status);
    }

    // ---- evidence that this was a real request, not a local echo -------------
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

    // ---- runtime secret containment ----------------------------------------
    if (secrets.length) {
      const probeRaw = await evalInPage(cdp,
        '(() => { try { const s = ' + JSON.stringify(secrets[0]) + ';' +
        ' const html = document.documentElement.outerHTML || "";' +
        ' const k = document.getElementById("set-key");' +
        ' return JSON.stringify({' +
        '  dom: s ? html.indexOf(s) >= 0 : false,' +
        '  url: s ? location.href.indexOf(s) >= 0 : false,' +
        '  keyInput: !k || k.value === ""' +
        ' }); } catch (e) { return "LEAK-ERROR:" + String(e); } })()');
      let probe = null;
      try { probe = JSON.parse(probeRaw); } catch (_) { /* ignore */ }
      if (!probe) {
        await fail('could not verify runtime secret containment: ' +
          truncate(String(probeRaw), 200), status);
      }
      if (probe.dom || probe.url || !probe.keyInput || secretLeakInConsole) {
        await fail('the API key leaked into the page (dom=' + probe.dom +
          ' url=' + probe.url + ' console=' + secretLeakInConsole +
          ' keyInputEmpty=' + probe.keyInput + ')', status);
      }
      if (pageTerm.includes(secrets[0])) {
        await fail('the API key leaked into the terminal buffer', status);
      }
      log('runtime secret containment: DOM/URL/console/xterm clean; key input empty');
    }
    if (/c6os\.pages\.config/.test(pageTerm) && !/存储|saved|保存/i.test(pageTerm)) {
      log('note: the storage key name appears in the terminal buffer (not a secret value)');
    }

    // ---- screenshot ---------------------------------------------------------
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      if (!shot || !shot.data) throw new Error('empty screenshot');
      await fsp.mkdir(path.dirname(SHOT_PATH), { recursive: true });
      await fsp.writeFile(SHOT_PATH, Buffer.from(shot.data, 'base64'));
      screenshotPath = path.relative(REPO_ROOT, SHOT_PATH);
      const st = await fsp.stat(SHOT_PATH);
      log('screenshot: ' + screenshotPath + ' (' + st.size +
        ' bytes, 1400x900 viewport, xterm grid ' + status.cols + 'x' + status.rows + ')');
      if (st.size < 5000) throw new Error('screenshot looks empty (' + st.size + ' bytes)');
    } catch (err) {
      await fail('could not save the pages screenshot: ' + (err.message || err), status);
    }

    log('reply snippet (redacted): ' + JSON.stringify(truncate(replyText, 280)));
    log('reply lines: ' + reply.fresh.length + ', chars=' + replyText.length);
    log('syscalls seen by page diag: ' +
      ((status.syscalls || []).join(',') || '<none>'));
    log('project-page URL: ' + pageUrl + ' (COI scope ' + PREFIX + '/)');
    log('elapsed: ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');
    console.log('B4-OK');
    await cleanup();
  } catch (error) {
    await fail((error && (error.stack || error.message)) || String(error), null);
  }
}

main().catch((error) => {
  console.error('B4-FAIL: ' + ((error && (error.stack || error.message)) || error));
  process.exit(1);
});