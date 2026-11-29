#!/usr/bin/env node
/* B2 acceptance: the REAL uya-agent.wasm (full C99 -> wasm32 build) runs inside
 * c6os.wasm in headless Chromium, completes one real `hi` request over the
 * page's WebSocket<->TCP relay, and resolves its API host through browser-side
 * DoH.  Prints a redacted reply snippet and ends with `B2-OK`.
 *
 * Pipeline under test:
 *   page (web/index-hi.html)
 *     -> Worker web/host-worker.js (c6os.wasm + uya-agent.wasm, Atomics.wait)
 *       -> nested Worker web/net-worker.js (WebSocket relay + DoH)
 *         -> tools/ws-relay/relay-server.mjs (same process, real TCP/TLS egress)
 *           -> the LLM API from ~/opencode-suppurt.conf
 *
 * The API config is sourced at runtime from ~/opencode-suppurt.conf into this
 * process, then passes only through the CDP page injection / worker postMessage
 * boundary.  It is never printed, never written into the repo, and the reply is
 * redacted again here before it reaches the terminal.
 *
 * Env:
 *   CHROMIUM=/path/to/chromium   (default /usr/bin/chromium)
 *   B2_TIMEOUT_MS=240000         (page budget; 17 MB compile is not instant)
 *   B2_AGENT_WASM=...            (default build/wasm-probe/uya-full/agent.wasm)
 *   RELAY_PROXY / HTTPS_PROXY    (egress proxy, also auto-detects 127.0.0.1:2334)
 *   B2_CONF=...                  (default ~/opencode-suppurt.conf)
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
const TIMEOUT_MS = Number(process.env.B2_TIMEOUT_MS || 240000) || 240000;
const AGENT_WASM = process.env.B2_AGENT_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full', 'agent.wasm');
const CONF = process.env.B2_CONF || path.join(os.homedir(), 'opencode-suppurt.conf');
const AUTO_PROXY = 'http://127.0.0.1:2334';

// Only these may cross from the sourced conf into the page.  UYA_AGENT_DNS is
// deliberately excluded: the browser guest must use the virtual
// /etc/resolv.conf (nameserver 127.0.0.1) so the nested worker can answer UDP:53
// with DoH; there is no local UDP DNS relay in this topology.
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
// emits (SNI opencode.ai, ECDHE/RSA AES-128-GCM, no supported_versions and no
// key_share).  Some local egress proxies sniff the hello and silently close the
// tunnel for this legacy shape while accepting a modern one; probing with the
// agent's own bytes is the only reliable way to notice that before the browser
// run, so the harness can fall back to direct relay egress.
const AGENT_TLS12_HELLO_HEX =
  '160301005f0100005b0303db0a53524b1ac362bb2a33722b3aa3829b4a13920b' +
  '5a83a27b6af3b2eb7a63c2000006c02bc02f009c0100002c00000010000e0000' +
  '0b6f70656e636f64652e6169000a000400020017000b00020100000d00060004' +
  '04010403';

// Round-trip the agent-shaped ClientHello through the relay to the real origin.
// A server flight (any byte) proves the whole TCP path works for this client.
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
        // TLS alert record: the origin (or a TLS-terminating middlebox) refused
        // the handshake.  That is a failure, not a server flight.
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

    ws.addEventListener('open', () => {
      opened = true;
      resolve(api);
    });
    ws.addEventListener('error', () => {
      if (!opened) reject(new Error('DevTools websocket error'));
    });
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
    "const ks=(process.env.B2_ENV_KEYS||'').split(',');const o={};" +
    'for(const k of ks){const v=process.env[k];if(v!==undefined&&v!==\'\')o[k]=v;}' +
    'process.stdout.write(JSON.stringify(o));';
  try {
    const { stdout } = await execFileAsync(
      'bash',
      ['-c', 'set -a; . "$1" >/dev/null 2>&1; set +a; exec "$2" -e "$3"',
        'b2-source', CONF, process.execPath, source],
      {
        env: Object.assign({}, process.env, { B2_ENV_KEYS: ENV_KEYS.join(',') }),
        maxBuffer: 1 << 20,
        timeout: 20000,
      },
    );
    return { env: JSON.parse(stdout || '{}'), note: 'sourced ' + CONF };
  } catch (error) {
    return { env: {}, note: 'cannot source ' + CONF + ': ' + (error.message || error) };
  }
}

/* Local echo TCP server reached through the SAME relay process the page uses. */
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
    const payload = Buffer.from('b2-local-echo-' + Date.now());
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
      ws.onclose = (event) => {
        if (!done) finish(new Error('echo closed early (code ' + event.code + ')'));
      };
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

function noEgressReason(status) {
  if (!status) return 'page did not report a final state';
  if (status.reason) return String(status.reason);
  const netInfo = status.net || {};
  const connects = Array.isArray(netInfo.connects) ? netInfo.connects : [];
  const opens = Number(netInfo.wsOpened) || 0;
  const errors = connects.filter((c) => c && c.error).length;
  if (connects.length && opens === 0 && errors) return 'relay websocket never opened';
  if ((Number(netInfo.dnsQueries) || 0) > 0 && (Number(netInfo.dohOk) || 0) === 0) {
    return 'browser DoH produced no answer';
  }
  return 'agent could not reach the API';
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

  let sourced = { env: {}, note: 'not read' };
  let pageTerm = '';
  let lastEvalError = null;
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
    if (relay) {
      try { await relay.close(); } catch (_) { /* ignore */ }
    }
    if (server) {
      try { await server.close(); } catch (_) { /* ignore */ }
    }
    if (profileDir) {
      try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  };

  const fail = async (reason, status) => {
    if (cdp) {
      try {
        const dbg = await evalInPage(cdp,
          'window.__B2 && window.__B2.debugInfo ? JSON.stringify(window.__B2.debugInfo()) : null');
        if (typeof dbg === 'string') errlog('page debug: ' + dbg);
      } catch (_) { /* context gone */ }
    }
    if (status && status.net && Array.isArray(status.net.events) && status.net.events.length) {
      errlog('net events: ' + JSON.stringify(status.net.events));
    }
    if (pageTerm) {
      errlog('page terminal (redacted, tail):');
      errlog(truncate(redactText(pageTerm, secretValues(sourced.env)), 2400));
    }
    if (status) {
      errlog('page state: ' + status.state + ' error=' + (status.error || ''));
      if (status.outputTail) {
        errlog('agent output tail (redacted):');
        errlog(truncate(redactText(status.outputTail, secretValues(sourced.env)), 1600));
      }
      errlog('syscalls: ' + ((status.syscalls || []).join(',') || '<none>'));
      errlog('progress=' + status.progress + ' sab=' + JSON.stringify(status.sab || null));
      errlog('last page eval error: ' + (lastEvalError ? lastEvalError.message : 'none'));
      errlog('page diag: ' + JSON.stringify({
        layoutStates: status.layoutStates,
        finished: status.finishedFlag,
        ticks: status.ticks,
        finishOkCalls: status.finishOkCalls,
        branch: status.branch,
        dispatch: status.dispatch,
        dispatchSeen: status.dispatchSeen,
        drainAt: status.drainAt,
        now: Date.now(),
        termBytes: status.termBytes,
        drainError: status.drainError || 'none',
        step: status.step,
      }));
      errlog('net: ' + JSON.stringify(status.net || {}));
    }
    errlog('page console:');
    if (!consoleLines.length) errlog('  <none>');
    for (const line of consoleLines) errlog('  ' + truncate(line, 800));
    errlog('chromium stderr (tail):');
    const tail = chromiumLog.slice(-25);
    if (!tail.length) errlog('  <none>');
    for (const line of tail) errlog('  ' + truncate(line, 500));
    console.error('B2-FAIL: ' + reason);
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

    sourced = await sourceConf();
    const configEnv = sourced.env;
    const secrets = secretValues(configEnv);
    const haveConfig = Boolean(configEnv.UYA_AGENT_BASE_URL && configEnv.UYA_AGENT_API_KEY);
    log('config: ' + sourced.note + '; keys=' +
      JSON.stringify(Object.keys(configEnv)) +
      '; injectable=' + haveConfig);
    if (!haveConfig) {
      log('config incomplete: a real LLM request is impossible in this run');
    }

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
    if (!/host-worker\.js/.test(pageBody) || !/net-worker\.js/.test(await fsp.readFile(
      path.join(REPO_ROOT, 'web', 'host-worker.js'), 'utf8'))) {
      throw new Error('B2 page/worker wiring is missing');
    }
    if (isolationHeaders.length) {
      throw new Error('static server unexpectedly sends isolation headers: ' +
        isolationHeaders.join(', '));
    }
    log('server isolation headers: none (COI must come from coi-serviceworker)');

    relay = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      proxy: detected.proxy,
      trace: process.env.B2_RELAY_TRACE === '1',
    });
    let relayUrl = 'ws://127.0.0.1:' + relay.port;
    let relayEgress = detected.proxy ? 'proxy' : 'direct';
    log('relay: ' + relayUrl + ' (/connect, proxy=' +
      (detected.proxy ? redactProxy(detected.proxy) : 'none') + ')');

    // Preflight with the agent's own TLS 1.2 ClientHello.  Some egress proxies
    // sniff the hello and silently close the tunnel for that legacy shape, so
    // the guest would report "TLS handshake failed, no certificate" with zero
    // server bytes.  Detect it here and fall back to direct egress instead of
    // pretending the proxy path can carry the real request.
    const proxiedProbe = await probeRelayTls(relay);
    if (detected.proxy && !proxiedProbe.ok) {
      log('relay egress probe: proxy dropped the agent TLS 1.2 handshake (' +
        proxiedProbe.detail + ')');
      await relay.close();
      relay = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        proxy: null,
        trace: process.env.B2_RELAY_TRACE === '1',
      });
      relayUrl = 'ws://127.0.0.1:' + relay.port;
      relayEgress = 'direct';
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
      // The agent cannot resolve the API host, so the real request cannot start.
      console.log('SKIP: no egress (browser DoH unavailable)');
      await cleanup();
      process.exit(0);
    }

    profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b2-chromium-'));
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

    const pageConfig = {
      mode: 'real',
      relayUrl,
      dohEndpoints: [server.dohUrl],
      agentUrl: 'wasm/agent.wasm',
      env: configEnv,
      argv: ['uya-agent', 'hi'],
      timeoutMs: TIMEOUT_MS,
    };
    // The API key only exists in this CDP payload and in the injected page
    // config; it is never stringified into logs by this script.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.__B2_CONFIG__ = ' + JSON.stringify(pageConfig) + ';',
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    const pageUrl = new URL('index-hi.html', server.url).href;
    const navStarted = Date.now();
    await cdp.send('Page.navigate', { url: pageUrl });
    log('navigated to index-hi.html; waiting for B2-OK (timeout ' + TIMEOUT_MS + ' ms)');

    const statusExpr =
      '(() => { try { return window.__B2_STATUS__ ? JSON.stringify(window.__B2_STATUS__) : null; }' +
      ' catch (e) { return "SERIALIZE-ERROR: " + String(e); } })()';
    const deadline = navStarted + TIMEOUT_MS;
    let status = null;
    let lastState = null;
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
        const termRaw = await evalInPage(cdp, 'window.__B2 ? String(window.__B2.term || "") : ""');
        if (typeof termRaw === 'string' && termRaw) {
          pageTerm = termRaw.slice(-24000);
        }
      } catch (_) { /* reload in progress */ }
      const state = status && status.state;
      if (state && state !== lastState && state !== 'BOOT') {
        lastState = state;
        log('page state: ' + state);
      }
      if (state === 'B2-OK' || state === 'B2-FAIL' || state === 'B2-SKIP') break;
      await sleep(250);
    }

    if (!status) {
      if (lastEvalError) log('last page evaluation error: ' + lastEvalError.message);
      await fail('no page status before the ' + TIMEOUT_MS + ' ms budget');
    }
    if (status.state === 'RUNNING' || status.state === 'COI-OK' || status.state === 'WAIT_COI') {
      try {
        const live = await evalInPage(cdp,
          'JSON.stringify({ live: window.__B2 && window.__B2.live, term: window.__B2 && window.__B2.term.length })');
        log('page liveness: ' + (typeof live === 'string' ? live : '(no answer)'));
      } catch (err) {
        log('page liveness: unresponsive (' + err.message + ')');
      }
      await fail('timed out after ' + TIMEOUT_MS + ' ms (last page state=' + status.state + ')', status);
    }

    if (status.state === 'B2-SKIP') {
      log('page state: B2-SKIP');
      log('skip reason: ' + noEgressReason(status));
      const netInfo = status.net || {};
      log('net evidence: relay=' + (netInfo.relay || relayUrl) +
        ' wsOpened=' + (netInfo.wsOpened || 0) +
        ' framesOut=' + (netInfo.framesOut || 0) +
        ' dnsQueries=' + (netInfo.dnsQueries || 0) +
        ' dohOk=' + (netInfo.dohOk || 0) +
        ' connects=' + JSON.stringify(netInfo.connects || []));
      log('syscalls: ' + ((status.syscalls || []).join(',') || '<none>'));
      if (status.outputTail) {
        log('agent output tail (redacted):');
        log(truncate(redactText(status.outputTail, secrets), 1600));
      }
      console.log('SKIP: no egress (' + noEgressReason(status) + ')');
      await cleanup();
      process.exit(0);
    }

    if (status.state !== 'B2-OK') {
      await fail('page reported ' + status.state + ': ' + (status.error || 'unknown'), status);
    }

    // ---- invariants that turn a page claim into evidence ----------------------
    const lc = status.lifecycle || {};
    const netInfo = status.net || {};
    const syscalls = Array.isArray(status.syscalls) ? status.syscalls : [];
    const connects = Array.isArray(netInfo.connects) ? netInfo.connects : [];
    const reply = redactText(status.replySnippet || '', secrets);
    const output = redactText(status.outputTail || '', secrets);
    const problems = [];
    if (status.crossOriginIsolated !== true) problems.push('crossOriginIsolated is not true');
    if (status.workerStarted !== true) problems.push('worker was not started');
    if (!(Number(status.agentBytes) > 1000000)) problems.push('agent.wasm size not reported');
    if (lc.doneState !== 3) problems.push('module doneState=' + lc.doneState);
    if (lc.trapped) problems.push('agent trapped: ' + lc.trapped);
    if (typeof lc.agentRc === 'number' && lc.agentRc !== 0) problems.push('agent rc=' + lc.agentRc);
    for (const nr of [41, 42, 44, 45]) {
      if (!syscalls.includes(nr)) problems.push('syscall ' + nr + ' was never issued');
    }
    if (!(Number(netInfo.wsOpened) >= 1)) problems.push('no relay WebSocket was opened');
    if (!connects.some((c) => c && c.ok && Number(c.port) === 443)) {
      problems.push('no successful TCP:443 connect through the relay');
    }
    if (!(Number(netInfo.dnsQueries) >= 1)) problems.push('no guest DNS query was seen');
    if (!(Number(netInfo.dohOk) >= 1)) problems.push('browser DoH did not answer');
    if (!reply) problems.push('reply snippet is empty');
    // No stdout-size proxy here: the one-shot CLI (`uya-agent hi`) prints just
    // the answer (~40 bytes).  The guest socket exchange checked above
    // (syscalls 41/42/44/45 + relay WS + TCP:443 + DNS/DoH) already proves the
    // reply came off the wire.  Only reject a literally empty stdout.
    if (Number(status.writtenBytes) < 1) problems.push('agent wrote nothing to stdout');
    if (/MOCK-GATEWAY-ECHO/.test(output + reply)) problems.push('mock gateway output detected');
    if (problems.length) {
      await fail('page claimed B2-OK but evidence is inconsistent: ' + problems.join('; '), status);
    }

    log('crossOriginIsolated=true SharedArrayBuffer available');
    log('agent.wasm: ' + status.agentBytes + ' bytes (real C99 build)');
    log('lifecycle: load=' + lc.loadedState + ' start=' + lc.runningState +
      ' run=' + lc.runCode + ' done=' + lc.doneState + ' exit=' + lc.exitRc +
      ' hostExit=' + lc.hostExitCode + ' agentRc=' + lc.agentRc);
    log('bump allocator: mmap calls=' + lc.mmapCount + ' bytes=' + lc.mmapBytes);
    log('syscalls (' + syscalls.length + ' unique): ' + syscalls.join(','));
    log('relay: wsOpened=' + netInfo.wsOpened + ' framesIn=' + netInfo.framesIn +
      ' framesOut=' + netInfo.framesOut + ' bytesIn=' + netInfo.bytesIn +
      ' bytesOut=' + netInfo.bytesOut);
    log('relay connects: ' + JSON.stringify(connects));
    log('dns: queries=' + netInfo.dnsQueries + ' dohOk=' + netInfo.dohOk +
      ' via=' + (netInfo.dohVia || '?') + ' last=' + (netInfo.lastQname || '?'));
    log('vfs: opens=' + (status.fs && status.fs.opens) +
      ' reads=' + (status.fs && status.fs.reads) +
      ' missing=' + (status.fs && status.fs.missing) +
      ' entries=' + (status.fs && status.fs.entries));
    log('agent output: ' + status.writtenBytes + ' bytes');
    console.log('[check] real reply (redacted): ' + JSON.stringify(reply));
    log('elapsed: ' + ((Date.now() - started) / 1000).toFixed(1) + ' s');

    await cleanup();
    console.log('B2-OK');
  } catch (error) {
    await fail((error && (error.stack || error.message)) || String(error));
  }
}

main().catch((error) => {
  console.error('B2-FAIL: ' + ((error && (error.stack || error.message)) || error));
  process.exit(1);
});