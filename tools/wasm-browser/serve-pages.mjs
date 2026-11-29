#!/usr/bin/env node
/* B4 static server driven by GitHub Pages semantics.
 *
 * Two deliberate properties:
 *
 *  1. The site is served from a PROJECT SUBPATH (default /c6os/) to emulate
 *     https://<user>.github.io/<repo>/.  All page assets are relative, no
 *     /wasm/ root alias exists, and the service worker registers within the
 *     subpath scope.
 *  2. It sends NO Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy
 *     headers (GitHub Pages cannot), no redirects to a server root, no DoH or
 *     health endpoints, and no Jekyll processing: only the files in web/dist
 *     plus .nojekyll.  Everything else is 404, exactly like Pages.
 *
 * The browser-side test still needs a DoH endpoint it can `fetch()`; that is
 * test infrastructure, deliberately kept OUT of the Pages server, so
 * `startDohServer()` below listens on its own loopback port.  It is not part
 * of the published site.
 *
 * Usage:
 *   node tools/wasm-browser/serve-pages.mjs [--port 8080] [--prefix /c6os]
 *        [--root web/dist] [--quiet]
 */
import http from 'node:http';
import dns from 'node:dns/promises';
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dohQuery } from '../ws-relay/doh.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_ROOT = path.join(REPO_ROOT, 'web', 'dist');
const DEFAULT_PREFIX = '/c6os';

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
    'Cache-Control': 'no-cache',
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(body);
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

function parseRequestUrl(req) {
  const url = new URL(req.url || '/', 'http://pages.invalid');
  return { url, pathname: decodeURIComponent(url.pathname) };
}

/* ------------------------------------------------------------------------- */
/* GitHub Pages static server                                                */
/* ------------------------------------------------------------------------- */
export async function startPagesServer(options = {}) {
  const {
    root = DEFAULT_ROOT,
    prefix = DEFAULT_PREFIX,
    host = '127.0.0.1',
    port = 0,
    quiet = false,
  } = options;

  const absRoot = path.resolve(root);
  const pfx = String(prefix || '/').replace(/\/+$/, '') || '';
  const nojekyll =
    await fsp.stat(path.join(absRoot, '.nojekyll')).then((s) => s.isFile()).catch(() => false);
  if (!nojekyll) {
    throw new Error('.nojekyll missing under ' + absRoot + '; run `make wasm-pages` first');
  }
  const indexHtml = await fsp.stat(path.join(absRoot, 'index.html'))
    .then((s) => s.isFile()).catch(() => false);
  if (!indexHtml) {
    throw new Error('index.html missing under ' + absRoot + '; run `make wasm-pages` first');
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed\n', { Allow: 'GET, HEAD' });
      return;
    }

    let url;
    let pathname;
    try {
      const parsed = parseRequestUrl(req);
      url = parsed.url;
      pathname = parsed.pathname;
    } catch (_) {
      sendText(res, 400, 'bad request path\n');
      return;
    }
    if (pathname.includes('\0')) {
      sendText(res, 400, 'bad request path\n');
      return;
    }

    // GitHub Pages redirects /<repo> to /<repo>/ so relative URLs resolve
    // inside the project site.
    if (pfx && pathname === pfx) {
      res.writeHead(301, {
        Location: pfx + '/' + (url.search || ''),
        'Content-Length': 0,
        'Cache-Control': 'no-cache',
      });
      res.end();
      return;
    }
    if (pfx && !pathname.startsWith(pfx + '/')) {
      // No aliases and no site at the host root: this is a project page.
      sendText(res, 404, '404: not part of the project site\n');
      return;
    }

    const rel = pfx ? pathname.slice(pfx.length + 1) : pathname.replace(/^\/+/, '');
    let target = path.resolve(absRoot, rel || '.');
    if (!isInside(absRoot, target)) {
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
      const notFound = code === 'ENOENT' || code === 'ENOTDIR';
      sendText(res, notFound ? 404 : 500,
        (notFound ? '404: no such file: ' : 'server error: ') + pathname + '\n');
      return;
    }

    // Deliberately no COOP/COEP: isolation must come from coi-serviceworker.js,
    // which is exactly the constraint GitHub Pages imposes.
    const headers = {
      'Content-Type': contentType(target),
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    };
    res.writeHead(200, headers);
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(target);
    stream.on('error', (err) => {
      console.error('[pages] stream error: ' + err.message);
      res.destroy(err);
    });
    stream.pipe(res);
  });

  const address = await listen(server, port, host);
  const base = 'http://' + host + ':' + address.port;
  const siteUrl = base + (pfx || '') + '/';
  if (!quiet) {
    console.log('[pages] ' + siteUrl + ' -> ' + absRoot + ' (prefix "' + (pfx || '/') + '")');
    console.log('[pages] GitHub Pages semantics: no COOP/COEP, no aliases, .nojekyll present');
  }
  return {
    server,
    host,
    port: address.port,
    url: siteUrl,
    root: absRoot,
    prefix: pfx,
    nojekyll,
    close: () => new Promise((done) => {
      try { server.closeAllConnections(); } catch (_) { /* older node */ }
      server.close(() => done());
    }),
  };
}

/* ------------------------------------------------------------------------- */
/* Test-only DoH endpoint (NOT part of the published site)                  */
/* ------------------------------------------------------------------------- */
/* The coi-serviceworker-isolated page cannot reach a public DoH endpoint on
 * a CI box whose egress rides an HTTP proxy.  The harness therefore starts
 * this sidecar on a second loopback port and injects its URL through the
 * runtime config; the Pages server itself stays a pure static file server. */
const dohCache = new Map();
const DOH_TTL_MS = 60000;

async function dohJson(name, type, proxy) {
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
    try {
      const result = await dohQuery(name, type, {
        endpoints: ['https://cloudflare-dns.com/dns-query'],
        timeoutMs: 5000,
        proxy: proxy || null,
      });
      status = 0;
      for (const record of result.records) {
        answer.push({
          name: record.name || name, type: record.type,
          TTL: record.TTL || 60, data: record.data,
        });
      }
    } catch (dohErr) {
      // System DNS fallback for boxes where DoH itself is blocked but the
      // relay path works; this still exercises the browser's DNS shim.
      try {
        const list = type === 'AAAA' ? await dns.resolve6(name) : await dns.resolve4(name);
        status = 0;
        for (const value of list) {
          answer.push({ name, type: type === 'AAAA' ? 28 : 1, TTL: 60, data: value });
        }
      } catch (_) {
        status = 2;
      }
    }
  }
  const json = { Status: status, Answer: answer };
  dohCache.set(key, { at: Date.now(), json });
  return json;
}

export async function startDohServer(options = {}) {
  const {
    host = '127.0.0.1',
    port = 0,
    proxy = null,
    quiet = false,
  } = options;
  const stats = { requests: 0, ok: 0, failed: 0, lastQname: '' };

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed\n', { Allow: 'GET, HEAD' });
      return;
    }
    let url;
    try {
      url = new URL(req.url || '/', 'http://doh.invalid');
    } catch (_) {
      sendText(res, 400, 'bad request\n');
      return;
    }
    if (url.pathname !== '/dns-query') {
      sendText(res, 404, 'not found\n');
      return;
    }
    const name = url.searchParams.get('name') || '';
    const type = (url.searchParams.get('type') || 'A').toUpperCase();
    stats.requests++;
    stats.lastQname = name + '/' + type;
    let json;
    if (!name || (type !== 'A' && type !== 'AAAA')) {
      stats.failed++;
      json = { Status: 2, Error: 'name/type required (A|AAAA)' };
    } else {
      json = await dohJson(name, type, proxy);
      if (json.Status === 0 && json.Answer.length) stats.ok++;
      else stats.failed++;
    }
    const body = JSON.stringify(json);
    const headers = {
      'Content-Type': 'application/dns-json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      // The browser fetches this cross-origin from the isolated page/worker.
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  const address = await listen(server, port, host);
  const url = 'http://' + host + ':' + address.port;
  if (!quiet) {
    console.log('[doh] test endpoint ' + url + '/dns-query (proxy=' +
      (proxy || 'direct') + ')');
  }
  return {
    server,
    host,
    port: address.port,
    url,
    dohUrl: url + '/dns-query',
    stats,
    close: () => new Promise((done) => {
      try { server.closeAllConnections(); } catch (_) { /* older node */ }
      server.close(() => done());
    }),
  };
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */
function parseCli(argv) {
  const opts = { port: 8080, root: DEFAULT_ROOT, prefix: DEFAULT_PREFIX, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--prefix') opts.prefix = argv[++i];
    else if (a === '--root') opts.root = path.resolve(argv[++i]);
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node tools/wasm-browser/serve-pages.mjs [--port N] ' +
        '[--prefix /c6os] [--root DIR] [--quiet]');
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
  startPagesServer(parseCli(process.argv.slice(2))).then((srv) => {
    const stop = async () => {
      await srv.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((err) => {
    console.error('[pages] failed: ' + ((err && (err.stack || err.message)) || err));
    process.exit(1);
  });
}