#!/usr/bin/env node
/* Static server for the B0 wasm page.
 *
 * IMPORTANT: this server deliberately does NOT send
 *   Cross-Origin-Opener-Policy
 *   Cross-Origin-Embedder-Policy
 * i.e. it behaves like GitHub Pages.  Cross-origin isolation in the browser
 * must come from web/coi-serviceworker.js, not from the server.
 *
 * Layout served:
 *   /                 -> web/ (index.html, coi-serviceworker.js, host-worker.js)
 *   /wasm/<name>      -> build/wasm-load/<name>
 *   /build/wasm-load/<name> -> build/wasm-load/<name>  (repo-root fallback)
 *
 * Usage:
 *   node tools/wasm-browser/serve.mjs [--port 8080] [--root web] [--quiet]
 */
import http from 'node:http';
import dns from 'node:dns/promises';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dohQuery } from '../ws-relay/doh.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_ROOT = path.join(REPO_ROOT, 'web');
const DEFAULT_WASM_DIR = path.join(REPO_ROOT, 'build', 'wasm-load');
const DEFAULT_AGENT_DIR = path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

function isInside(base, target) {
  return target === base || target.startsWith(base + path.sep);
}

function sendText(res, status, body, extraHeaders) {
  const headers = Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(body);
}

function resolveRequestPath(pathname, root, wasmDir, agentDir) {
  // /wasm/<name> and /build/wasm-load/<name> are aliases for the build output
  // so the page can live at the static-site root while the wasm stays in
  // build/wasm-load during B0.
  let base = root;
  let rel = pathname.replace(/^\/+/, '');
  if (pathname.startsWith('/wasm/')) {
    base = (pathname === '/wasm/agent.wasm' || pathname === '/wasm/uya-agent.wasm')
      ? agentDir : wasmDir;
    rel = pathname.slice('/wasm/'.length);
  } else if (pathname.startsWith('/build/wasm-load/')) {
    base = wasmDir;
    rel = pathname.slice('/build/wasm-load/'.length);
  } else if (pathname.startsWith('/build/wasm-probe/uya-full/')) {
    base = agentDir;
    rel = pathname.slice('/build/wasm-probe/uya-full/'.length);
  }
  const target = path.resolve(base, rel || '.');
  if (!isInside(path.resolve(base), target)) return null;
  return target;
}

/* ------------------------------------------------------------------------- */
/* Test DoH endpoint                                                         */
/* ------------------------------------------------------------------------- */
/* The B2 browser test can point the page at this same-origin endpoint instead
 * of the public Cloudflare DoH service.  It performs a real DoH query (fetch
 * or the RELAY_PROXY CONNECT fallback, both via tools/ws-relay/doh.mjs) and
 * re-encodes the answer in the application/dns-json shape the page expects.
 * Only the test harness uses this URL; the page default stays public DoH. */
const dohCache = new Map();
const DOH_TTL_MS = 60000;

async function dohJson(name, type) {
  const key = name + '|' + type;
  const hit = dohCache.get(key);
  if (hit && Date.now() - hit.at < DOH_TTL_MS) return hit.json;

  const answer = [];
  let status = 2; // SERVFAIL
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(name) || name.includes(':');
  if (isIp) {
    status = 0;
    answer.push({ name, type: name.includes(':') ? 28 : 1, TTL: 60, data: name });
  } else {
    const hasProxy = Object.prototype.hasOwnProperty.call(process.env, 'RELAY_PROXY');
    try {
      const result = await dohQuery(name, type, Object.assign({
        endpoints: ['https://cloudflare-dns.com/dns-query'],
        timeoutMs: 5000,
      }, hasProxy ? { proxy: process.env.RELAY_PROXY } : {}));
      status = 0;
      for (const record of result.records) {
        answer.push({ name: record.name || name, type: record.type, TTL: record.TTL || 60, data: record.data });
      }
    } catch (dohErr) {
      // Last-resort fallback so a machine with working system DNS but blocked
      // DoH can still run the end-to-end relay test.
      try {
        const list = type === 'AAAA' ? await dns.resolve6(name) : await dns.resolve4(name);
        status = 0;
        for (const value of list) {
          answer.push({ name, type: type === 'AAAA' ? 28 : 1, TTL: 60, data: value });
        }
      } catch (sysErr) {
        status = 2;
      }
    }
  }
  const json = { Status: status, Answer: answer };
  dohCache.set(key, { at: Date.now(), json });
  return json;
}

async function handleDoh(req, res, url, quiet) {
  const name = url.searchParams.get('name') || '';
  const type = (url.searchParams.get('type') || 'A').toUpperCase();
  let json;
  let code = 200;
  if (!name || (type !== 'A' && type !== 'AAAA')) {
    code = 400;
    json = { Status: 2, Error: 'name/type required' };
  } else {
    json = await dohJson(name, type);
  }
  if (!quiet) {
    console.log('[serve] GET /dns-query name=' + name + ' type=' + type + ' status=' + json.Status +
      ' answers=' + json.Answer.length);
  }
  const body = JSON.stringify(json);
  const headers = {
    'Content-Type': 'application/dns-json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-B2-Doh-Transport': 'local-dns-json-relay',
  };
  res.writeHead(code, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

export function startServer(options = {}) {
  const {
    root = DEFAULT_ROOT,
    wasmDir = DEFAULT_WASM_DIR,
    agentDir = DEFAULT_AGENT_DIR,
    host = '127.0.0.1',
    port = 0,
    quiet = false,
  } = options;

  const absRoot = path.resolve(root);
  const absWasm = path.resolve(wasmDir);
  const absAgent = path.resolve(agentDir);

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed\n', { Allow: 'GET, HEAD' });
      return;
    }

    let url;
    let pathname;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
    } catch (_) {
      sendText(res, 400, 'bad request path\n');
      return;
    }
    if (pathname.includes('\0')) {
      sendText(res, 400, 'bad request path\n');
      return;
    }
    if (pathname === '/dns-query') {
      await handleDoh(req, res, url, quiet);
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    let target = resolveRequestPath(pathname, absRoot, absWasm, absAgent);
    if (!target) {
      sendText(res, 403, 'forbidden\n');
      return;
    }

    let stat;
    try {
      stat = await fsp.stat(target);
      if (stat.isDirectory()) {
        target = path.join(target, 'index.html');
        stat = await fsp.stat(target);
      }
      if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    } catch (err) {
      const code = err && err.code;
      sendText(res, code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500,
        (code === 'ENOENT' || code === 'ENOTDIR' ? 'not found: ' : 'server error: ') +
        pathname + '\n');
      if (!quiet) console.log('[serve] ' + method + ' ' + pathname + ' -> ' +
        (code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500));
      return;
    }

    const headers = {
      'Content-Type': contentType(target),
      'Content-Length': stat.size,
      // Deterministic reloads for the COI service worker; not isolation.
      'Cache-Control': 'no-store',
      'X-B0-Server': 'static-no-coop-no-coep',
      // NOTE: intentionally no Cross-Origin-Opener-Policy / Embedder-Policy.
    };
    res.writeHead(200, headers);
    if (method === 'HEAD') {
      res.end();
    } else {
      const stream = createReadStream(target);
      stream.on('error', (err) => {
        console.error('[serve] stream error: ' + err.message);
        res.destroy(err);
      });
      stream.pipe(res);
    }
    if (!quiet) {
      console.log('[serve] ' + method + ' ' + pathname + ' -> 200 ' +
        stat.size + 'B ' + headers['Content-Type']);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const url = 'http://' + host + ':' + addr.port + '/';
      if (!quiet) {
        console.log('[serve] ' + url + ' (root=' + absRoot + ', wasm=' + absWasm +
          ', agent=' + absAgent + ')');
        console.log('[serve] intentionally no COOP/COEP headers (GitHub Pages semantics)');
        console.log('[serve] test DoH endpoint: ' + url + 'dns-query?name=example.com&type=A');
      }
      const close = () => new Promise((done) => {
        try {
          server.closeAllConnections();
        } catch (_) { /* older node */ }
        server.close(() => done());
      });
      resolve({
        server, host, port: addr.port, url, root: absRoot, wasmDir: absWasm,
        agentDir: absAgent, dohUrl: url + 'dns-query', close,
      });
    });
  });
}

function parseCli(argv) {
  const opts = { port: 8080, root: DEFAULT_ROOT, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--root') opts.root = path.resolve(argv[++i]);
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node tools/wasm-browser/serve.mjs [--port N] [--root DIR] [--quiet]');
      process.exit(0);
    }
  }
  if (!Number.isFinite(opts.port) || opts.port < 0) {
    console.error('bad --port');
    process.exit(2);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCli(process.argv.slice(2));
  startServer(opts).then((srv) => {
    const stop = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((err) => {
    console.error('[serve] failed: ' + err);
    process.exit(1);
  });
}