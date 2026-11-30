#!/usr/bin/env node
/* Static acceptance for the Alpine-rooted Pages tree.
 *
 *   node tools/wasm-browser/check-pages-alpine.mjs --root /tmp/alpine-dist
 *
 * No browser and no network are required.  It proves, against the assembled
 * dist directory, that:
 *   1. dist/index.html is the wasm Alpine BusyBox TTY page, references only
 *      relative local assets, and has no root-absolute reference or CDN;
 *   2. the Alpine page runtime assets, the image manifest, image/bin/busybox,
 *      vendor/xterm/xterm.js and coi-serviceworker.js are present;
 *   2a. index.html, the page's tty-layout import and its Worker URL all carry
 *      the same ASSET_VERSION query, so a new page cannot reuse a stale
 *      cached Worker (the page/Worker cache-skew bug);
 *   3. the legacy uya-agent TUI is still published as agent.html;
 *   4. image.json's busybox bytes/sha256 match the actual image file;
 *   5. a plain static HTTP server returns 200 for /, /alpine-worker.bundle.js,
 *      /image.json, /image/bin/busybox and /agent.html, with the expected
 *      bytes (the same relative-URL semantics GitHub Pages uses).
 *
 * Success ends with exactly:  PASS: Alpine Pages layout
 * Failure prints the reason and exits 1; the script is read-only and safe to
 * run repeatedly.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_ROOT = path.join(REPO_ROOT, 'web', 'dist');

/* Files the integrated Pages root must publish.  (xterm.css is not listed
 * here but index.html's <link> is resolved below, so a missing stylesheet is
 * caught as a broken relative reference.) */
const REQUIRED_FILES = [
  'index.html',
  'agent.html',
  'alpine-page.js',
  'alpine-worker.bundle.js',
  'image.json',
  'image/bin/busybox',
  'vendor/xterm/xterm.js',
  'coi-serviceworker.js',
];

const HTTP_PATHS = [
  '/',
  '/alpine-worker.bundle.js',
  '/image.json',
  '/image/bin/busybox',
  '/agent.html',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const isInside = (base, target) =>
  target === base || target.startsWith(base + path.sep);
const log = (...args) => console.log('[pages-alpine]', ...args);

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

async function readJson(file, label) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (_) {
    throw new Error(label + ' missing: ' + file);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(label + ' is not valid JSON: ' + err.message);
  }
}

async function requireFile(root, rel, minBytes) {
  const file = path.join(root, rel);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw new Error('missing file: ' + rel);
  if (minBytes && st.size < minBytes) {
    throw new Error(rel + ' is only ' + st.size + ' bytes (expected >= ' +
      minBytes + ')');
  }
  return st;
}

/* index.html must be self-contained and portable under a project subpath. */
async function checkAlpinePage(root) {
  const file = path.join(root, 'index.html');
  const html = await fsp.readFile(file, 'utf8');
  if (!/alpine-page\.js/i.test(html)) {
    throw new Error('index.html does not load alpine-page.js ' +
      '(it must be the Alpine TTY page)');
  }
  if (/tui\.js/i.test(html)) {
    throw new Error('index.html still loads tui.js (legacy TUI leaked into root)');
  }
  if (!/Alpine\s+BusyBox|wasm-linux Alpine/i.test(html)) {
    throw new Error('index.html does not look like the Alpine BusyBox TTY page');
  }
  if (/(?:src|href)\s*=\s*["']\/(?!\/)/i.test(html)) {
    throw new Error('index.html has a root-absolute src/href');
  }
  if (/https?:\/\/(?:cdn|unpkg|cdnjs|jsdelivr)\./i.test(html)) {
    throw new Error('index.html references a CDN');
  }

  const refs = [];
  const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const value = match[1].trim();
    if (!value || value.startsWith('#') || /^data:/i.test(value) ||
        /^mailto:/i.test(value)) {
      continue;
    }
    if (value.startsWith('//')) {
      throw new Error('index.html has a protocol-relative reference: ' + value);
    }
    if (value.startsWith('/')) {
      throw new Error('index.html has a root-absolute reference: ' + value);
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
      throw new Error('index.html references an external URL: ' + value);
    }
    const rel = value.replace(/^\.\//, '').split(/[?#]/)[0];
    if (!rel) continue;
    const target = path.resolve(root, rel);
    if (!isInside(root, target)) {
      throw new Error('index.html reference escapes the root: ' + value);
    }
    const st = await fsp.stat(target).catch(() => null);
    if (!st || !st.isFile()) {
      throw new Error('index.html references a missing local asset: ' + value);
    }
    refs.push(rel);
  }
  if (!refs.length) throw new Error('index.html references no local assets');
  return { refs };
}

/* Page driver: relative ES-module imports and relative Worker URL. */
async function checkAlpineScript(root) {
  const file = path.join(root, 'alpine-page.js');
  const script = await fsp.readFile(file, 'utf8');
  const versionMatch = script.match(/\bASSET_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (!versionMatch) {
    throw new Error('alpine-page.js does not declare ASSET_VERSION');
  }
  const assetVersion = versionMatch[1];
  if (/https?:\/\/(?:cdn|unpkg|cdnjs|jsdelivr)\./i.test(script)) {
    throw new Error('alpine-page.js references a CDN');
  }
  const specifiers = [];
  const importRe = /\bimport\s+[^'"]*?from\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(script)) !== null) specifiers.push(match[1]);
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicRe.exec(script)) !== null) specifiers.push(match[1]);
  for (const spec of specifiers) {
    if (/^(?:https?:)?\/\//i.test(spec) || spec.startsWith('/')) {
      throw new Error('alpine-page.js has an absolute import: ' + spec);
    }
    if (!spec.startsWith('.')) {
      throw new Error('alpine-page.js import must be relative: ' + spec);
    }
  }
  if (!specifiers.includes('./tty-layout.mjs?v=' + assetVersion)) {
    throw new Error('alpine-page.js must import ./tty-layout.mjs?v=' +
      assetVersion + '; got ' + JSON.stringify(specifiers));
  }
  if (!script.includes("workerUrl: 'alpine-worker.bundle.js?v=' + ASSET_VERSION")) {
    throw new Error('alpine-page.js must version its Worker URL with ' +
      'ASSET_VERSION');
  }
  const html = await fsp.readFile(path.join(root, 'index.html'), 'utf8');
  if (!html.includes('alpine-page.js?v=' + assetVersion)) {
    throw new Error('index.html must load alpine-page.js?v=' + assetVersion +
      ' (page and Worker cache versions must match)');
  }
  const workerRe = /new\s+Worker\s*\(\s*['"]([^'"]+)['"]/;
  const worker = workerRe.exec(script);
  if (worker) {
    const value = worker[1];
    if (/^(?:https?:)?\/\//i.test(value) || value.startsWith('/')) {
      throw new Error('alpine-page.js has an absolute Worker URL: ' + value);
    }
    const target = path.resolve(root, value.split(/[?#]/)[0]);
    if (!isInside(root, target)) {
      throw new Error('alpine-page.js Worker URL escapes the root: ' + value);
    }
    const st = await fsp.stat(target).catch(() => null);
    if (!st || !st.isFile()) {
      throw new Error('alpine-page.js Worker bundle is missing: ' + value);
    }
  }
  const workerValue = worker
    ? worker[1]
    : 'alpine-worker.bundle.js?v=' + assetVersion;
  return { imports: specifiers, worker: workerValue, assetVersion };
}

/* image.json must describe the busybox file that was actually published. */
async function checkImage(root) {
  const manifestPath = path.join(root, 'image.json');
  const manifest = await readJson(manifestPath, 'image.json');
  if (!manifest || manifest.format !== 'wasm-linux-alpine-image/1') {
    throw new Error('image.json format is ' +
      JSON.stringify(manifest && manifest.format) +
      ' (expected wasm-linux-alpine-image/1)');
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('image.json has no entries array');
  }
  const files = manifest.entries.filter((entry) =>
    entry && entry.kind === 'file');
  const busyboxEntry = files.find((entry) => entry.path === '/bin/busybox');
  if (!busyboxEntry) {
    throw new Error('image.json has no /bin/busybox file entry');
  }
  const busybox = manifest.busybox || {};
  if (busybox.path && busybox.path !== '/bin/busybox') {
    throw new Error('image.json busybox.path is ' + busybox.path);
  }
  const bytes = Number.isInteger(busybox.bytes) ? busybox.bytes : busyboxEntry.bytes;
  const digest = String(busybox.sha256 || busyboxEntry.sha256 || '').toLowerCase();
  if (!Number.isInteger(bytes) || bytes <= 0) {
    throw new Error('image.json has an invalid busybox size: ' +
      JSON.stringify(bytes));
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error('image.json has an invalid busybox sha256: ' +
      JSON.stringify(digest));
  }
  const file = path.join(root, 'image', 'bin', 'busybox');
  const st = await requireFile(root, 'image/bin/busybox', 100000);
  if (st.size !== bytes) {
    throw new Error('image/bin/busybox is ' + st.size +
      ' bytes, image.json says ' + bytes);
  }
  const actual = sha256(await fsp.readFile(file));
  if (actual !== digest) {
    throw new Error('image/bin/busybox sha256 ' + actual +
      ' != image.json ' + digest);
  }
  return {
    manifest,
    entries: manifest.entries.length,
    files: files.length,
    busyboxBytes: st.size,
    busyboxSha256: actual,
  };
}

function startStaticServer(root) {
  const base = path.resolve(root);
  const server = http.createServer((request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url || '/',
        'http://127.0.0.1').pathname);
    } catch (_) {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('bad url');
      return;
    }
    if (pathname === '/' || pathname === '') pathname = '/index.html';
    const file = path.resolve(base, '.' + pathname);
    if (!isInside(base, file)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('forbidden');
      return;
    }
    fsp.readFile(file).then((data) => {
      response.writeHead(200, {
        'Content-Type': contentType(file),
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      response.end(data);
    }).catch(() => {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('not found: ' + pathname);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        url: 'http://127.0.0.1:' + address.port,
      });
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    request.on('error', reject);
    request.setTimeout(15000, () => {
      request.destroy(new Error('HTTP timeout: ' + url));
    });
  });
}

async function checkHttp(root, image) {
  const server = await startStaticServer(root);
  const checks = [];
  try {
    for (const rel of HTTP_PATHS) {
      const result = await httpGet(server.url + rel);
      if (result.status !== 200) {
        throw new Error('GET ' + rel + ' -> HTTP ' + result.status);
      }
      checks.push(rel + '=200 ' + result.body.length + 'B');
      if (rel === '/') {
        if (!/text\/html/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET / content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
        const html = result.body.toString('utf8');
        if (!/alpine-page\.js/i.test(html) || /tui\.js/i.test(html)) {
          throw new Error('GET / is not the Alpine page');
        }
      } else if (rel === '/alpine-worker.bundle.js') {
        const st = await fsp.stat(path.join(root, 'alpine-worker.bundle.js'));
        if (result.body.length !== st.size) {
          throw new Error('GET /alpine-worker.bundle.js length ' +
            result.body.length + ' != ' + st.size);
        }
        if (!/javascript/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET /alpine-worker.bundle.js content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
      } else if (rel === '/image.json') {
        const manifest = JSON.parse(result.body.toString('utf8'));
        if (!manifest || !Array.isArray(manifest.entries)) {
          throw new Error('GET /image.json did not return the manifest');
        }
      } else if (rel === '/image/bin/busybox') {
        if (result.body.length !== image.busyboxBytes) {
          throw new Error('GET /image/bin/busybox length ' +
            result.body.length + ' != ' + image.busyboxBytes);
        }
        if (sha256(result.body) !== image.busyboxSha256) {
          throw new Error('GET /image/bin/busybox sha256 mismatch');
        }
      } else if (rel === '/agent.html') {
        if (!/text\/html/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET /agent.html content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
      }
    }
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
  return checks;
}

export async function checkPagesAlpine(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const quiet = Boolean(options.quiet);
  const st = await fsp.stat(root).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new Error('dist root is not a directory: ' + root);
  }

  const files = [];
  for (const rel of REQUIRED_FILES) {
    const fileStat = await requireFile(root, rel);
    files.push(rel + '=' + fileStat.size + 'B');
  }
  const page = await checkAlpinePage(root);
  const script = await checkAlpineScript(root);
  const image = await checkImage(root);
  const httpChecks = await checkHttp(root, image);

  if (!quiet) {
    log('root: ' + root);
    log('required: ' + files.join(' '));
    log('index: Alpine TTY page, relative assets=' + page.refs.join(','));
    log('page script: imports=' + (script.imports.join(',') || '(none)') +
      ' worker=' + (script.worker || '(none)') +
      ' assetVersion=' + script.assetVersion);
    log('image: ' + image.entries + ' entries, ' + image.files +
      ' files, busybox ' + image.busyboxBytes + ' B sha256 ' +
      image.busyboxSha256);
    log('http: ' + httpChecks.join(' '));
  }
  return {
    root,
    files,
    page,
    script,
    image: {
      entries: image.entries,
      files: image.files,
      busyboxBytes: image.busyboxBytes,
      busyboxSha256: image.busyboxSha256,
    },
    http: httpChecks,
  };
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[++i];
      if (!value) {
        console.error('--root needs a directory');
        process.exit(2);
      }
      opts.root = path.resolve(value);
    } else if (arg === '--quiet') {
      opts.quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: node tools/wasm-browser/check-pages-alpine.mjs ' +
        '[--root DIR] [--quiet]');
      process.exit(0);
    } else {
      console.error('unknown argument: ' + arg);
      process.exit(2);
    }
  }
  return opts;
}

if (process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkPagesAlpine(parseCli(process.argv.slice(2))).then(() => {
    console.log('PASS: Alpine Pages layout');
  }).catch((error) => {
    console.error('[pages-alpine] FAIL: ' +
      ((error && (error.stack || error.message)) || error));
    process.exit(1);
  });
}
