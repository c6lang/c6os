#!/usr/bin/env node
/* Headless acceptance for B0: static page over a server that does NOT send
 * COOP/COEP, coi-serviceworker enables cross-origin isolation, the page starts
 * the SAB worker, and c6os.wasm + fake_agent.wasm finish with B0-OK.
 *
 * The browser is Chromium driven over the DevTools protocol; node 24's global
 * WebSocket talks to --remote-debugging-port.  Prints evidence and ends with
 * the single line `B0-OK` on success, or `B0-FAIL: <reason>` and exit 1.
 *
 * Usage:
 *   node tools/wasm-browser/check-offline.mjs
 * Env:
 *   CHROMIUM=/path/to/chromium      (default /usr/bin/chromium)
 *   B0_TIMEOUT_MS=90000             (page budget)
 */
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';

const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const TIMEOUT_MS = Number(process.env.B0_TIMEOUT_MS || 90000) || 90000;
const REQUIRED_EXPORTS = [
  'memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
  'c6os_module_load', 'c6os_module_start', 'c6os_module_exit',
  'c6os_module_count', 'c6os_module_state',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(...args) {
  console.log('[check]', ...args);
}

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
          try { fn(msg.params || {}); } catch (err) { console.error('[check] listener error: ' + err); }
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
  throw new Error('no page target from DevTools: ' +
    ((lastErr && lastErr.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
  });
  if (result && result.exceptionDetails) {
    return { __exception: result.exceptionDetails.text || 'exception' };
  }
  return result && result.result ? result.result.value : undefined;
}

async function main() {
  let server = null;
  let child = null;
  let cdp = null;
  let profileDir = null;
  const consoleLines = [];
  const chromiumLog = [];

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
    if (server) {
      try { await server.close(); } catch (_) { /* ignore */ }
    }
    if (profileDir) {
      try { await fsp.rm(profileDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  };

  const failReason = (reason) => {
    console.error('[check] page console:');
    if (!consoleLines.length) console.error('[check]   <none>');
    for (const line of consoleLines) console.error('[check]   ' + truncate(line, 500));
    console.error('[check] chromium stderr (tail):');
    const tail = chromiumLog.slice(-30);
    if (!tail.length) console.error('[check]   <none>');
    for (const line of tail) console.error('[check]   ' + truncate(line, 500));
    console.error('B0-FAIL: ' + reason);
    return 1;
  };

  try {
    await fsp.access(CHROMIUM, 0o1 /* X_OK */).catch(() => {
      throw new Error('chromium not executable: ' + CHROMIUM +
        ' (set CHROMIUM=/path/to/chromium)');
    });

    server = await startServer({ quiet: true });
    const pageUrl = server.url;
    log('server: ' + pageUrl + ' (web/, /wasm/ -> build/wasm-load/, no COOP/COEP)');

    // Prove the server itself is not providing isolation headers.
    const probe = await fetch(pageUrl, { cache: 'no-store' });
    const headerNames = [];
    probe.headers.forEach((value, name) => {
      if (name === 'cross-origin-opener-policy' || name === 'cross-origin-embedder-policy') {
        headerNames.push(name + '=' + value);
      }
    });
    const body = await probe.text();
    if (!probe.ok) throw new Error('page fetch -> HTTP ' + probe.status);
    if (!/host-worker\.js/.test(body)) throw new Error('page does not reference host-worker.js');
    if (headerNames.length) {
      throw new Error('server unexpectedly sends isolation headers: ' + headerNames.join(', '));
    }
    log('isolation headers from server: none (GitHub Pages semantics)');
    log('page bytes: ' + Buffer.byteLength(body));

    profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b0-chromium-'));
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
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      'about:blank',
    ];
    child = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stdout: ' + line);
      }
    });
    child.stderr.on('data', (buf) => {
      for (const line of String(buf).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stderr: ' + line);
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
      consoleLines.push(line);
      console.log('[check] ' + truncate(line, 1000));
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text = (details.exception && details.exception.description) ||
        details.text || 'uncaught exception';
      const line = '[page:exception] ' + text;
      consoleLines.push(line);
      console.error('[check] ' + truncate(line, 1000));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
        (entry.url ? ' ' + entry.url : '');
      consoleLines.push(line);
      console.log('[check] ' + truncate(line, 1000));
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: pageUrl });
    log('navigated; waiting for crossOriginIsolated + worker B0-OK (timeout ' +
        TIMEOUT_MS + 'ms)');

    const statusExpr =
      '(() => { try { return window.__B0_STATUS__ ? JSON.stringify(window.__B0_STATUS__) : null; } catch (e) { return null; } })()';
    const deadline = Date.now() + TIMEOUT_MS;
    let status = null;
    let lastLoggedState = null;
    let lastPageError = null;
    while (Date.now() < deadline) {
      let raw;
      try {
        raw = await evalInPage(cdp, statusExpr);
      } catch (err) {
        // The reload that activates the service worker destroys the execution
        // context; retry until the new document is ready.
        lastPageError = err;
        await sleep(200);
        continue;
      }
      if (raw && typeof raw === 'object' && raw.__exception) {
        lastPageError = new Error(String(raw.__exception));
      } else if (typeof raw === 'string' && raw.length) {
        try {
          status = JSON.parse(raw);
        } catch (_) { /* ignore partial JSON */ }
      }
      if (status && (status.state === 'B0-OK' || status.state === 'B0-FAIL')) break;
      const nowState = status && status.state;
      if (nowState && nowState !== 'BOOT' && nowState !== lastLoggedState) {
        lastLoggedState = nowState;
        log('page state: ' + nowState);
      }
      await sleep(200);
    }
    if (!status && lastPageError) {
      log('last page evaluation error: ' + lastPageError.message);
    }

    let dom = '';
    try {
      dom = String(await evalInPage(cdp, 'document.body ? document.body.innerText : ""') || '');
    } catch (_) { /* ignore */ }
    let title = '';
    try {
      title = String(await evalInPage(cdp, 'document.title || ""') || '');
    } catch (_) { /* ignore */ }

    if (!status) {
      throw Object.assign(new Error('page never exposed window.__B0_STATUS__'), { dom });
    }

    const problems = [];
    if (status.state !== 'B0-OK') {
      problems.push('state=' + status.state + (status.error ? ' error=' + status.error : ''));
    }
    if (status.crossOriginIsolated !== true) problems.push('crossOriginIsolated=' + status.crossOriginIsolated);
    if (status.sabAvailable !== true) problems.push('SharedArrayBuffer unavailable');
    const exportsList = Array.isArray(status.exports) ? status.exports : [];
    for (const name of REQUIRED_EXPORTS) {
      if (!exportsList.includes(name)) problems.push('missing c6os export ' + name);
    }
    const syscalls = Array.isArray(status.agentSyscalls) ? status.agentSyscalls : [];
    if (syscalls.join(',') !== '186,1') problems.push('agent syscalls=' + syscalls.join(','));
    const writtenText = String(status.writtenText || '');
    if (!writtenText.includes('fake-agent: hi\n')) {
      problems.push('write text=' + JSON.stringify(writtenText));
    }
    if (!dom.includes('B0-OK')) problems.push('DOM has no B0-OK');
    if (!dom.includes('fake-agent: hi')) problems.push('DOM has no agent write text');
    if (title !== 'B0-OK') problems.push('document.title=' + JSON.stringify(title));

    if (problems.length) {
      console.error('[check] status: ' + truncate(JSON.stringify(status), 4000));
      console.error('[check] DOM:\n' + truncate(dom, 4000));
      throw Object.assign(new Error(problems.join('; ')), { dom });
    }

    log('crossOriginIsolated: ' + status.crossOriginIsolated +
        ' (worker=' + status.workerStarted + ', SharedArrayBuffer=' +
        status.sabAvailable + ')');
    log('c6os exports: ' + exportsList.join(','));
    log('agent imports: ' + (status.agentImports || []).join(','));
    log('agent syscalls: ' + syscalls.join(','));
    log('write text: ' + JSON.stringify(writtenText));
    log('Atomics.wait calls: ' + status.atomicsWaitCalls +
        ' (ack timeouts: ' + status.ackTimeouts + ', elapsed: ' +
        status.elapsedMs + 'ms)');
    log('document.title: ' + title);
    log('DOM excerpt:\n' + truncate(dom, 2500));

    await cleanup();
    console.log('B0-OK');
    return 0;
  } catch (err) {
    const reason = (err && err.message) || String(err);
    const code = failReason(reason);
    await cleanup();
    return code;
  }
}

main().then((code) => {
  process.exit(code);
}).catch((err) => {
  console.error('[check] fatal: ' + ((err && err.stack) || err));
  console.error('B0-FAIL: ' + ((err && err.message) || err));
  process.exit(1);
});