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
import { createReadStream, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_ROOT = path.join(REPO_ROOT, 'web');
const DEFAULT_WASM_DIR = path.join(REPO_ROOT, 'build', 'wasm-load');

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

function resolveRequestPath(pathname, root, wasmDir) {
  // /wasm/<name> and /build/wasm-load/<name> are aliases for the build output
  // so the page can live at the static-site root while the wasm stays in
  // build/wasm-load during B0.
  let base = root;
  let rel = pathname.replace(/^\/+/, '');
  if (pathname.startsWith('/wasm/')) {
    base = wasmDir;
    rel = pathname.slice('/wasm/'.length);
  } else if (pathname.startsWith('/build/wasm-load/')) {
    base = wasmDir;
    rel = pathname.slice('/build/wasm-load/'.length);
  }
  const target = path.resolve(base, rel || '.');
  if (!isInside(path.resolve(base), target)) return null;
  return target;
}

export function startServer(options = {}) {
  const {
    root = DEFAULT_ROOT,
    wasmDir = DEFAULT_WASM_DIR,
    host = '127.0.0.1',
    port = 0,
    quiet = false,
  } = options;

  const absRoot = path.resolve(root);
  const absWasm = path.resolve(wasmDir);

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed\n', { Allow: 'GET, HEAD' });
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    } catch (_) {
      sendText(res, 400, 'bad request path\n');
      return;
    }
    if (pathname.includes('\0')) {
      sendText(res, 400, 'bad request path\n');
      return;
    }

    let target = resolveRequestPath(pathname, absRoot, absWasm);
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
        console.log('[serve] ' + url + ' (root=' + absRoot + ', wasm=' + absWasm + ')');
        console.log('[serve] intentionally no COOP/COEP headers (GitHub Pages semantics)');
      }
      const close = () => new Promise((done) => {
        try {
          server.closeAllConnections();
        } catch (_) { /* older node */ }
        server.close(() => done());
      });
      resolve({ server, host, port: addr.port, url, root: absRoot, wasmDir: absWasm, close });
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