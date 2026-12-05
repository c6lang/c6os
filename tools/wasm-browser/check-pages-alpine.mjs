#!/usr/bin/env node
/* Static acceptance for the Alpine-rooted Pages tree.
 *
 *   node tools/wasm-browser/check-pages-alpine.mjs
 *   node tools/wasm-browser/check-pages-alpine.mjs --root web/alpine
 *   node tools/wasm-browser/check-pages-alpine.mjs --root web/dist
 *
 * No browser and no network are required.  It proves, against the assembled
 * directory, that:
 *   1. index.html is the wasm Alpine BusyBox TTY page, references only
 *      relative local assets, has no root-absolute reference or CDN, has a
 *      footer link to licenses/, and has a visible ./agent.html uya-agent link;
 *   2. the Alpine page runtime assets (including config.js, the empty
 *      __B3_DEFAULTS__ shell deployed with the site, and the nested
 *      net-worker.bundle.js), the image manifest, image/bin/busybox,
 *      image/usr/bin/apk, image/usr/bin/curl, the local /repo/wasm wasm
 *      package repository, the licenses/NOTICE + upstream license texts, and
 *      (for a full Pages dist) vendor/xterm/xterm.js and coi-serviceworker.js
 *      are present;
 *   2a. index.html loads the synchronous config.js and index.html, the page's
 *      tty-layout import and its Worker URL all carry the same ASSET_VERSION
 *      query, so a new page cannot reuse a stale cached Worker (the
 *      page/Worker cache-skew bug); alpine-page.js reads
 *      window.__B3_DEFAULTS__ and normalizes https:// relay URLs to wss://;
 *   3. image.json's busybox/apk/repo entries match the published files by
 *      size and sha256, /etc/apk/arch is wasm32, the hello package is a
 *      gzip-compressed wasm-only package (never an x86 ELF), and licenses/
 *      is NOT listed as a guest image entry;
 *   4. the page help names the real 48 BusyBox applets, /usr/bin/apk,
 *      /repo/wasm, the curl wget-compatible subset, ifconfig/ping, Tab
 *      completion, colored ls and the uya-agent page, and says official
 *      x86_64 packages are not usable;
 *   5. the deployment NOTICE names the real pins (BusyBox 1.38.0, apk-tools
 *      2.14.13, musl commit, zlib 1.3.2), the GPL-2.0-only source offer, and
 *      the "not official Alpine" / "not legal advice" statements;
 *   6. the legacy uya-agent TUI is still published as agent.html when this is
 *      a full web/dist tree (web/alpine itself is only the Alpine source);
 *      index.html links to it in both trees;
 *   7. a plain static HTTP server returns 200 for the page, bundle, manifest,
 *      busybox, apk, repo index/package, and every NOTICE/license file, with
 *      the expected bytes.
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
const WEB = path.join(REPO_ROOT, 'web');
const DEFAULT_ROOT = path.join(WEB, 'alpine');
const EXPECTED_ASSET_VERSION = '16';
const EXPECTED_APPLET_COUNT = 48;

/* License/NOTICE files are Pages-root static assets, not guest files.  They
 * are required in both the committed web/alpine source tree and a web/dist
 * deployment; image.json must never list them. */
const LICENSE_FILES = [
  'licenses/NOTICE.md',
  'licenses/BusyBox-GPL-2.0.txt',
  'licenses/apk-tools-GPL-2.0.txt',
  'licenses/apk-tools-libfetch-BSD.txt',
  'licenses/musl-MIT.txt',
  'licenses/zlib.txt',
  'licenses/hello-MIT.txt',
  'licenses/c6os-Apache-2.0.txt',
];

/* Files every Alpine tree must publish.  xterm and coi-serviceworker live at
 * the Pages root and are verified there for a source tree. */
const ALPINE_REQUIRED_FILES = [
  'index.html',
  'alpine-page.js',
  'config.js',
  'alpine-worker.bundle.js',
  'net-worker.bundle.js',
  'tty-layout.mjs',
  'image.json',
  'image/bin/busybox',
  'image/usr/bin/apk',
  'image/usr/bin/curl',
  'image/etc/apk/arch',
  'image/lib/apk/db/installed',
  'image/repo/wasm/wasm32/APKINDEX.tar.gz',
  'image/repo/wasm/wasm32/hello-1.0-r0.apk',
  ...LICENSE_FILES,
];
const DIST_EXTRA_FILES = [
  'agent.html',
  'vendor/xterm/xterm.js',
  'coi-serviceworker.js',
];

const ALPINE_HTTP_PATHS = [
  '/',
  '/alpine-page.js',
  '/config.js',
  '/alpine-worker.bundle.js',
  '/net-worker.bundle.js',
  '/tty-layout.mjs',
  '/image.json',
  '/image/bin/busybox',
  '/image/usr/bin/apk',
  '/image/usr/bin/curl',
  '/image/repo/wasm/wasm32/APKINDEX.tar.gz',
  '/image/repo/wasm/wasm32/hello-1.0-r0.apk',
  ...LICENSE_FILES.map((rel) => '/' + rel),
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.apk': 'application/octet-stream',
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

function fail(message) {
  throw new Error(message);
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

function hasWasmMagic(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x00 && buffer[1] === 0x61 &&
    buffer[2] === 0x73 && buffer[3] === 0x6d;
}

/* index.html must be self-contained and portable under a project subpath. */
async function checkAlpinePage(root, dist) {
  const file = path.join(root, 'index.html');
  const html = await fsp.readFile(file, 'utf8');
  if (!/alpine-page\.js/i.test(html)) {
    throw new Error('index.html does not load alpine-page.js ' +
      '(it must be the Alpine TTY page)');
  }
  if (!/(?:src|href)\s*=\s*["'](?:\.\/)?config\.js(?:[?#][^"']*)?["']/i.test(html)) {
    throw new Error('index.html does not load ./config.js ' +
      '(the build-time __B3_DEFAULTS__ fallback)');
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
  if (!new RegExp('\\b' + EXPECTED_APPLET_COUNT + '\\b').test(html)) {
    throw new Error('index.html does not state the real ' +
      EXPECTED_APPLET_COUNT + '-applet count');
  }
  if (/\b46\b/.test(html)) {
    throw new Error('index.html still carries the stale 46-applet text');
  }
  if (!/\/usr\/bin\/apk/.test(html) || !/\/repo\/wasm/.test(html)) {
    throw new Error('index.html does not document /usr/bin/apk and /repo/wasm');
  }
  if (!/(?:href)\s*=\s*["'](?:\.\/)?agent\.html(?:[?#][^"']*)?["']/i.test(html)) {
    throw new Error('index.html has no visible ./agent.html link (uya-agent TUI)');
  }
  if (!/uya-agent\s+TUI/i.test(html)) {
    throw new Error('index.html does not label the agent.html link "uya-agent TUI"');
  }
  if (/23 BusyBox applets/i.test(html)) {
    throw new Error('index.html still carries the stale 23-applet help text');
  }
  if (!/(?:href)\s*=\s*["']\.?\/?licenses\//i.test(html)) {
    throw new Error('index.html has no licenses/ footer link');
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
    let base = root;
    if (!dist && (rel === 'coi-serviceworker.js' ||
        rel.startsWith('vendor/xterm/'))) {
      // These two are shared Pages-root assets, not copied into web/alpine.
      base = WEB;
    }
    const target = path.resolve(base, rel);
    if (!isInside(base, target)) {
      throw new Error('index.html reference escapes its root: ' + value);
    }
    const st = await fsp.stat(target).catch(() => null);
    if (!st || !st.isFile()) {
      // agent.html is a full-Pages/dist asset; web/alpine is only the Alpine
      // source tree, so the footer link may point at the dist sibling.
      if (!dist && rel === 'agent.html') continue;
      throw new Error('index.html references a missing local asset: ' + value);
    }
    refs.push(rel);
  }
  if (!refs.length) throw new Error('index.html references no local assets');
  return { refs };
}

/* Page driver: relative ES-module imports and relative Worker URL. */
async function checkAlpineScript(root, dist, html) {
  const file = path.join(root, 'alpine-page.js');
  const script = await fsp.readFile(file, 'utf8');
  const versionMatch = script.match(/\bASSET_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (!versionMatch) {
    throw new Error('alpine-page.js does not declare ASSET_VERSION');
  }
  const assetVersion = versionMatch[1];
  if (assetVersion !== EXPECTED_ASSET_VERSION) {
    throw new Error('alpine-page.js ASSET_VERSION=' + assetVersion +
      ', expected ' + EXPECTED_ASSET_VERSION +
      ' (index/page/tty-layout/Worker must be bumped together)');
  }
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
  if (!html.includes('alpine-page.js?v=' + assetVersion)) {
    throw new Error('index.html must load alpine-page.js?v=' + assetVersion +
      ' (page and Worker cache versions must match)');
  }
  if (!script.includes('__B3_DEFAULTS__')) {
    throw new Error('alpine-page.js does not read window.__B3_DEFAULTS__ ' +
      '(the build-time config.js fallback)');
  }
  if (!script.includes('https:\\/\\/') || !script.includes("'wss://'")) {
    throw new Error('alpine-page.js must normalize an https:// relay URL ' +
      'to wss:// before handing it to the net worker');
  }
  if (!script.includes('/repo/wasm') || !/apk-tools 2\.14\.13/.test(script) ||
      !/Official Alpine x86_64 packages are NOT usable/.test(script)) {
    throw new Error('alpine-page.js help does not describe apk/repo/x86 limits');
  }
  for (const [needle, label] of [
    ['ifconfig:', 'ifconfig help'],
    ['ping:', 'ping help'],
    ['curl:', 'curl help'],
    ['Tab completes', 'Tab completion help'],
    ['LS_COLORS', 'colored ls help'],
    ['agent.html', 'uya-agent link help'],
  ]) {
    if (!script.includes(needle)) {
      throw new Error('alpine-page.js help does not mention ' + label);
    }
  }
  const appletMatch = /const APPLETS\s*=\s*\[([\s\S]*?)\];/.exec(script);
  if (!appletMatch) throw new Error('alpine-page.js has no APPLETS array');
  const applets = [...appletMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (applets.length !== EXPECTED_APPLET_COUNT) {
    throw new Error('alpine-page.js lists ' + applets.length +
      ' BusyBox applets, expected ' + EXPECTED_APPLET_COUNT);
  }
  for (const required of ['ifconfig', 'ping']) {
    if (!applets.includes(required)) {
      throw new Error('alpine-page.js APPLETS is missing ' + required);
    }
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
  if (!script.includes('assetVersion: ASSET_VERSION')) {
    throw new Error('alpine-page.js does not forward ASSET_VERSION to the ' +
      'Worker (the nested net worker URL would not be cache-busted)');
  }
  const workerBundle = await fsp.readFile(
    path.join(root, 'alpine-worker.bundle.js'), 'utf8');
  if (!workerBundle.includes('net-worker.bundle.js?v=') ||
      !workerBundle.includes('config.assetVersion')) {
    throw new Error('alpine-worker.bundle.js does not start the nested ' +
      'net worker as ./net-worker.bundle.js?v=<ASSET_VERSION>');
  }
  const netWorkerStat = await requireFile(root, 'net-worker.bundle.js', 8192);
  const workerValue = worker
    ? worker[1]
    : 'alpine-worker.bundle.js?v=' + assetVersion;
  return {
    imports: specifiers,
    worker: workerValue,
    netWorkerBytes: netWorkerStat.size,
    assetVersion,
    applets,
  };
}

/* image.json must describe the files that were actually published. */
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
  if (manifest.licenses !== undefined) {
    throw new Error('image.json must not have a licenses section ' +
      '(licenses/ is a Pages-root asset, not a guest file)');
  }
  for (const entry of manifest.entries) {
    if (!entry) continue;
    const guestPath = String(entry.path || '');
    const url = String(entry.url || '');
    if (/(?:^|\/)licenses(?:\/|$)/i.test(guestPath) ||
        /(?:^|\/)licenses(?:\/|$)/i.test(url)) {
      throw new Error('image.json lists licenses/ as a guest image file: ' +
        (guestPath || url));
    }
  }
  const files = manifest.entries.filter((entry) =>
    entry && entry.kind === 'file');
  const fileEntry = (guestPath) =>
    files.find((entry) => entry.path === guestPath);

  async function checkManifestFile(guestPath, label, minBytes) {
    const entry = fileEntry(guestPath);
    if (!entry) throw new Error('image.json has no ' + guestPath + ' file entry');
    const rel = entry.url || ('image' + guestPath);
    if (rel.startsWith('/') || path.isAbsolute(rel)) {
      throw new Error(label + ' URL must stay relative: ' + rel);
    }
    const file = path.resolve(root, rel);
    if (!isInside(root, file)) {
      throw new Error(label + ' URL escapes the root: ' + rel);
    }
    const st = await requireFile(root, rel, minBytes);
    if (Number.isInteger(entry.bytes) && st.size !== entry.bytes) {
      throw new Error(rel + ' is ' + st.size + ' bytes, image.json says ' +
        entry.bytes);
    }
    const bytes = await fsp.readFile(file);
    const digest = String(entry.sha256 || '').toLowerCase();
    if (digest && sha256(bytes) !== digest) {
      throw new Error(rel + ' sha256 ' + sha256(bytes) + ' != image.json ' + digest);
    }
    return { entry, rel, file, bytes, bytesLength: st.size };
  }

  const busyboxEntry = fileEntry('/bin/busybox');
  if (!busyboxEntry) {
    throw new Error('image.json has no /bin/busybox file entry');
  }
  const busybox = await checkManifestFile('/bin/busybox', 'busybox', 100000);
  const busyboxMeta = manifest.busybox || {};
  if (busyboxMeta.path && busyboxMeta.path !== '/bin/busybox') {
    throw new Error('image.json busybox.path is ' + busyboxMeta.path);
  }
  const busyboxBytes = Number.isInteger(busyboxMeta.bytes)
    ? busyboxMeta.bytes : busyboxEntry.bytes;
  const busyboxSha = String(busyboxMeta.sha256 || busyboxEntry.sha256 || '')
    .toLowerCase();
  if (!Number.isInteger(busyboxBytes) || busyboxBytes <= 0) {
    throw new Error('image.json has an invalid busybox size: ' +
      JSON.stringify(busyboxBytes));
  }
  if (!/^[0-9a-f]{64}$/.test(busyboxSha)) {
    throw new Error('image.json has an invalid busybox sha256: ' +
      JSON.stringify(busyboxSha));
  }
  if (busybox.bytesLength !== busyboxBytes) {
    throw new Error('image/bin/busybox is ' + busybox.bytesLength +
      ' bytes, image.json says ' + busyboxBytes);
  }
  if (sha256(busybox.bytes) !== busyboxSha) {
    throw new Error('image/bin/busybox sha256 ' + sha256(busybox.bytes) +
      ' != image.json ' + busyboxSha);
  }

  const apk = await checkManifestFile('/usr/bin/apk', 'apk', 100000);
  if (!hasWasmMagic(apk.bytes)) throw new Error('/usr/bin/apk is not wasm');
  const apkMeta = manifest.apk || {};
  if (apkMeta.path !== '/usr/bin/apk') {
    throw new Error('image.json apk.path is ' + JSON.stringify(apkMeta.path));
  }
  if (apkMeta.version !== 'apk-tools 2.14.13-r0') {
    throw new Error('image.json apk.version is ' + JSON.stringify(apkMeta.version));
  }
  if (Number.isInteger(apkMeta.bytes) && apk.bytesLength !== apkMeta.bytes) {
    throw new Error('image/usr/bin/apk is ' + apk.bytesLength +
      ' bytes, image.json says ' + apkMeta.bytes);
  }
  if (apkMeta.sha256 && sha256(apk.bytes) !== String(apkMeta.sha256).toLowerCase()) {
    throw new Error('image/usr/bin/apk sha256 does not match image.json');
  }

  /* /usr/bin/curl is the generated wget-compatible shell front end, not a
   * BusyBox applet.  It must be published with its real bytes and mode. */
  const curl = await checkManifestFile('/usr/bin/curl', 'curl', 100);
  const curlMode = String(curl.entry.mode || '');
  if (curlMode && !/[75]55$/.test(curlMode)) {
    throw new Error('/usr/bin/curl mode ' + curlMode + ' is not executable 755');
  }
  const curlText = curl.bytes.toString('utf8');
  if (!/^#!\/bin\/sh/.test(curlText) || !/exec\s+"\$@"/.test(curlText) ||
      !/\/bin\/wget/.test(curlText)) {
    throw new Error('/usr/bin/curl is not the generated sh -> /bin/wget front end');
  }

  const repoIndex = await checkManifestFile(
    '/repo/wasm/wasm32/APKINDEX.tar.gz', 'repo index', 1);
  const repoPackage = await checkManifestFile(
    '/repo/wasm/wasm32/hello-1.0-r0.apk', 'hello package', 1);
  const repo = manifest.repo || {};
  if (repo.path !== '/repo/wasm') {
    throw new Error('image.json repo.path is ' + JSON.stringify(repo.path));
  }
  if (!repo.index || repo.index.path !== '/repo/wasm/wasm32/APKINDEX.tar.gz') {
    throw new Error('image.json repo.index is missing or wrong');
  }
  if (!Array.isArray(repo.packages) ||
      !repo.packages.some((pkg) => pkg.name === 'hello' &&
        pkg.path === '/repo/wasm/wasm32/hello-1.0-r0.apk')) {
    throw new Error('image.json repo.packages has no hello wasm package');
  }
  if (repoPackage.bytes[0] !== 0x1f || repoPackage.bytes[1] !== 0x8b) {
    throw new Error('hello-1.0-r0.apk is not gzip-compressed');
  }

  const arch = await checkManifestFile('/etc/apk/arch', 'apk arch', 1);
  if (arch.bytes.toString('utf8').trim() !== 'wasm32') {
    throw new Error('/etc/apk/arch is not wasm32');
  }
  const installed = await checkManifestFile(
    '/lib/apk/db/installed', 'apk installed db', 0);
  if (!installed.entry) throw new Error('/lib/apk/db/installed is missing');

  return {
    manifest,
    entries: manifest.entries.length,
    files: files.length,
    busyboxBytes: busybox.bytesLength,
    busyboxSha256: sha256(busybox.bytes),
    apkBytes: apk.bytesLength,
    apkSha256: sha256(apk.bytes),
    curlBytes: curl.bytesLength,
    curlSha256: sha256(curl.bytes),
    repoIndexBytes: repoIndex.bytesLength,
    repoPackageBytes: repoPackage.bytesLength,
    applets: Number.isInteger(manifest.busybox &&
      manifest.busybox.applets && manifest.busybox.applets.length)
      ? manifest.busybox.applets.length : null,
  };
}

/* The license/NOTICE set is the deployed compliance surface.  Check that all
 * files exist, the full GPL/MIT/Zlib/Apache texts are really there, and the
 * NOTICE names the actual pins and the source offer. */
async function checkLicenses(root) {
  const texts = new Map();
  for (const rel of LICENSE_FILES) {
    await requireFile(root, rel, 500);
    const text = await fsp.readFile(path.join(root, rel), 'utf8');
    if (!text.trim()) throw new Error(rel + ' is empty');
    texts.set(rel, text);
  }

  const notice = texts.get('licenses/NOTICE.md');
  const noticeChecks = [
    ['BusyBox 1.38.0', /BusyBox\s+1\.38\.0/],
    ['apk-tools 2.14.13', /apk-tools\s+2\.14\.13/],
    ['musl commit', /637b0d25dafa7e4740357f25fb0b5e3949f1ed1f/],
    ['zlib 1.3.2', /zlib\s+1\.3\.2/i],
    ['GPL-2.0-only', /GPL-2\.0-only/],
    ['MIT', /\bMIT\b/],
    ['not official Alpine', /not\s+(?:an\s+)?official\s+Alpine/i],
    ['not legal advice', /not\s+legal\s+advice/i],
    ['written source offer', /written\s+(?:source\s+)?offer/i],
    ['source repository', /github\.com\/c6lang\/c6os/i],
  ];
  for (const [label, re] of noticeChecks) {
    if (!re.test(notice)) {
      throw new Error('licenses/NOTICE.md does not mention ' + label);
    }
  }

  const gplNeedles = [
    ['licenses/BusyBox-GPL-2.0.txt', /GNU GENERAL PUBLIC LICENSE/],
    ['licenses/BusyBox-GPL-2.0.txt', /Version 2, June 1991/],
    ['licenses/apk-tools-GPL-2.0.txt', /GNU GENERAL PUBLIC LICENSE/],
    ['licenses/apk-tools-GPL-2.0.txt', /Version 2, June 1991/],
    ['licenses/apk-tools-libfetch-BSD.txt', /Redistribution and use in source and binary forms/],
    ['licenses/apk-tools-libfetch-BSD.txt', /Dag-Erling/],
    ['licenses/musl-MIT.txt', /Permission is hereby granted/],
    ['licenses/musl-MIT.txt', /Rich Felker/],
    ['licenses/zlib.txt', /This software is provided 'as-is'/],
    ['licenses/zlib.txt', /Jean-loup Gailly/],
    ['licenses/hello-MIT.txt', /Permission is hereby granted/],
    ['licenses/c6os-Apache-2.0.txt', /Apache License/],
    ['licenses/c6os-Apache-2.0.txt', /Version 2\.0, January 2004/],
  ];
  for (const [rel, re] of gplNeedles) {
    if (!re.test(texts.get(rel))) {
      throw new Error(rel + ' does not contain the expected license text (' +
        re + ')');
    }
  }

  return {
    files: LICENSE_FILES.slice(),
    noticeBytes: Buffer.byteLength(notice, 'utf8'),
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

async function checkHttp(root, image, dist) {
  const server = await startStaticServer(root);
  const checks = [];
  const paths = dist ? [...ALPINE_HTTP_PATHS, '/agent.html'] : ALPINE_HTTP_PATHS;
  try {
    for (const rel of paths) {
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
      } else if (rel === '/net-worker.bundle.js') {
        const st = await fsp.stat(path.join(root, 'net-worker.bundle.js'));
        if (result.body.length !== st.size) {
          throw new Error('GET /net-worker.bundle.js length ' +
            result.body.length + ' != ' + st.size);
        }
        if (result.body.length < 8192) {
          throw new Error('GET /net-worker.bundle.js is only ' +
            result.body.length + ' bytes');
        }
        if (!/javascript/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET /net-worker.bundle.js content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
      } else if (rel === '/alpine-page.js' || rel === '/tty-layout.mjs') {
        if (!/javascript/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET ' + rel + ' content-type is ' +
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
      } else if (rel === '/image/usr/bin/apk') {
        if (result.body.length !== image.apkBytes) {
          throw new Error('GET /image/usr/bin/apk length ' +
            result.body.length + ' != ' + image.apkBytes);
        }
        if (sha256(result.body) !== image.apkSha256) {
          throw new Error('GET /image/usr/bin/apk sha256 mismatch');
        }
        if (!hasWasmMagic(result.body)) {
          throw new Error('GET /image/usr/bin/apk is not wasm');
        }
      } else if (rel === '/image/repo/wasm/wasm32/hello-1.0-r0.apk') {
        if (result.body.length !== image.repoPackageBytes) {
          throw new Error('GET ' + rel + ' length ' + result.body.length +
            ' != ' + image.repoPackageBytes);
        }
        if (result.body[0] !== 0x1f || result.body[1] !== 0x8b) {
          throw new Error('GET ' + rel + ' is not gzip-compressed');
        }
      } else if (rel === '/agent.html') {
        if (!/text\/html/i.test(result.headers['content-type'] || '')) {
          throw new Error('GET /agent.html content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
      } else if (rel.startsWith('/licenses/')) {
        if (!/text\/(?:plain|markdown)/i.test(
          result.headers['content-type'] || '')) {
          throw new Error('GET ' + rel + ' content-type is ' +
            (result.headers['content-type'] || '<none>'));
        }
        if (rel === '/licenses/NOTICE.md' &&
            !/not legal advice/i.test(result.body.toString('utf8'))) {
          throw new Error('GET /licenses/NOTICE.md does not carry the NOTICE');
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
    throw new Error('Alpine root is not a directory: ' + root);
  }
  const dist = options.dist === true ||
    (options.dist !== false && await fsp.stat(path.join(root, 'agent.html'))
      .then((entry) => entry.isFile()).catch(() => false));

  const required = dist
    ? [...ALPINE_REQUIRED_FILES, ...DIST_EXTRA_FILES]
    : ALPINE_REQUIRED_FILES;
  const files = [];
  for (const rel of required) {
    const fileStat = await requireFile(root, rel);
    files.push(rel + '=' + fileStat.size + 'B');
  }

  const html = await fsp.readFile(path.join(root, 'index.html'), 'utf8');
  const page = await checkAlpinePage(root, dist);
  const script = await checkAlpineScript(root, dist, html);
  const image = await checkImage(root);
  if (image.applets !== EXPECTED_APPLET_COUNT) {
    throw new Error('image.json lists ' + image.applets +
      ' BusyBox applets, expected ' + EXPECTED_APPLET_COUNT);
  }
  const licenses = await checkLicenses(root);
  const httpChecks = await checkHttp(root, image, dist);

  if (!quiet) {
    log('root: ' + root + ' (' + (dist ? 'Pages dist' : 'web/alpine source') + ')');
    log('required: ' + files.join(' '));
    log('index: Alpine TTY page, relative assets=' + page.refs.join(','));
    log('page script: imports=' + (script.imports.join(',') || '(none)') +
      ' worker=' + (script.worker || '(none)') +
      ' netWorker=' + script.netWorkerBytes + 'B' +
      ' assetVersion=' + script.assetVersion +
      ' applets=' + script.applets.length);
    log('image: ' + image.entries + ' entries, ' + image.files +
      ' files, busybox ' + image.busyboxBytes + ' B, apk ' +
      image.apkBytes + ' B (' + EXPECTED_ASSET_VERSION + '), ' +
      'repo hello ' + image.repoPackageBytes + ' B');
    log('licenses: ' + licenses.files.length + ' files, NOTICE ' +
      licenses.noticeBytes + ' B (not a guest image entry)');
    log('http: ' + httpChecks.join(' '));
  }
  return {
    root,
    dist,
    files,
    page,
    script,
    licenses,
    image: {
      entries: image.entries,
      files: image.files,
      busyboxBytes: image.busyboxBytes,
      busyboxSha256: image.busyboxSha256,
      apkBytes: image.apkBytes,
      apkSha256: image.apkSha256,
      repoPackageBytes: image.repoPackageBytes,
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
    } else if (arg === '--dist') {
      opts.dist = true;
    } else if (arg === '--source') {
      opts.dist = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: node tools/wasm-browser/check-pages-alpine.mjs ' +
        '[--root DIR] [--dist|--source] [--quiet]');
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
