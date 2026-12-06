#!/usr/bin/env node
/* Build the GitHub Pages site (web/dist) from web/x64-alpine.
 *
 * The source tree is already a complete static page: index.html + web/ page
 * modules + the xterm vendor copy + the prebuilt wasm binaries (plus the
 * gzip delivery copy of the uya-agent module) + the Alpine image blob.  This
 * script only copies that tree, adds the .nojekyll marker, and validates the
 * result before the workflow force-pushes it to gh-pages.  It NEVER rebuilds
 * the wasm binaries (they need the Uya compiler and x64lang) and never
 * fetches them from the network.
 *
 * The same build also stages the full-feature wasm32 Alpine page from
 * web/alpine under full/.  That page is the 48-BusyBox-applet alternate route
 * (/c6os/full/); it reuses the shared coi-serviceworker.js and vendored
 * xterm from web/x64-alpine.  The main x64 guest is not touched.
 *
 * All page references are relative, so the same dist works at a server root
 * and under the GitHub project-page prefix https://<user>.github.io/<repo>/.
 *
 * Usage:
 *   node tools/wasm-browser/build-x64-alpine.mjs [--root web/dist] [--quiet]
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SRC = path.join(REPO_ROOT, 'web', 'x64-alpine');
const ALPINE = path.join(REPO_ROOT, 'web', 'alpine');
const ALPINE_IMAGE = path.join(ALPINE, 'image');
const ALPINE_LICENSES = path.join(ALPINE, 'licenses');
const DEFAULT_DIST = path.join(REPO_ROOT, 'web', 'dist');
const PUBLIC_RELAY_URL = 'https://relay.ersunfu.cn/public';

/* Every deployed file, source-relative to destination-relative. */
const FILES = [
  ['index.html', 'index.html'],
  ['coi-serviceworker.js', 'coi-serviceworker.js'],
  ['README.md', 'README.md'],
  ['web/page.js', 'web/page.js'],
  ['web/worker.js', 'web/worker.js'],
  /* The liveness watchdog runs on its own thread so it can still observe (and
   * terminate the guest Worker) when the page thread is blocked.  page.js
   * creates it by URL, so it must ship next to page.js. */
  ['web/supervisor.js', 'web/supervisor.js'],
  /* Loading progress: page.js renders the #boot-loader overlay from this
   * module and worker.js streams/inflates every boot asset through it, so it
   * belongs to both module graphs and must ship next to them. */
  ['web/load-progress.mjs', 'web/load-progress.mjs'],
  ['web/adapter.mjs', 'web/adapter.mjs'],
  ['web/vfs.mjs', 'web/vfs.mjs'],
  /* vfs.mjs imports this module (the synthetic read-only image nodes); the
   * Worker is a module graph, so a missing copy breaks the whole page. */
  ['web/image-extra.mjs', 'web/image-extra.mjs'],
  /* Host-directory mount (File System Access API): the guest Worker imports
   * hostdir-mount.mjs (the mount table / MountedFs facade), which imports
   * hostdir-fs.mjs (the SAB bridge and errno mapping); page.js imports
   * hostdir-executor.mjs (the async executor on the page's main thread).  A
   * missing copy breaks the module graph of one side or the other. */
  ['web/hostdir-fs.mjs', 'web/hostdir-fs.mjs'],
  ['web/hostdir-executor.mjs', 'web/hostdir-executor.mjs'],
  ['web/hostdir-mount.mjs', 'web/hostdir-mount.mjs'],
  /* page.js + worker.js import the shared firmware container parser for the
   * HUD image upload; it must ship in the same module graph. */
  ['web/image-firmware.mjs', 'web/image-firmware.mjs'],
  ['web/image-cache.mjs', 'web/image-cache.mjs'],
  /* adapter.mjs/worker.js import the OPFS wasm-asset cache, so it must ship in
   * the same module graph or the page fails to load the agent module. */
  ['web/agent-cache.mjs', 'web/agent-cache.mjs'],
  ['web/procfs.mjs', 'web/procfs.mjs'],
  ['web/tty-host.mjs', 'web/tty-host.mjs'],
  ['web/net-host.mjs', 'web/net-host.mjs'],
  ['web/net-bridge.mjs', 'web/net-bridge.mjs'],
  ['web/net-worker.bundle.js', 'web/net-worker.bundle.js'],
  ['web/tty-layout.mjs', 'web/tty-layout.mjs'],
  ['web/vendor/xterm/xterm.js', 'web/vendor/xterm/xterm.js'],
  ['web/vendor/xterm/xterm.css', 'web/vendor/xterm/xterm.css'],
  ['web/vendor/xterm/LICENSE', 'web/vendor/xterm/LICENSE'],
  ['web/vendor/xterm/VERSION', 'web/vendor/xterm/VERSION'],
  ['build/busybox-sh-uya.wasm', 'build/busybox-sh-uya.wasm'],
  ['build/uya-agent-tui.wasm.gz', 'build/uya-agent-tui.wasm.gz'],
  ['image/manifest.json', 'image/manifest.json'],
  ['image/image.bin', 'image/image.bin'],
  ['c6os/build/wasm-load/c6os.wasm', 'c6os/build/wasm-load/c6os.wasm'],
];

/* Full-feature wasm32 Alpine page: web/alpine source files copied under
 * full/.  config.js is generated below (the committed web/alpine/config.js is
 * only an empty stub), and agent.html is generated as a link back to the main
 * x64 page that hosts the actual uya-agent TUI. */
const FULL_FILES = [
  ['index.html', 'full/index.html'],
  ['alpine-page.js', 'full/alpine-page.js'],
  ['alpine-worker.bundle.js', 'full/alpine-worker.bundle.js'],
  ['net-worker.bundle.js', 'full/net-worker.bundle.js'],
  ['tty-layout.mjs', 'full/tty-layout.mjs'],
  ['image.json', 'full/image.json'],
  ['README.md', 'full/README.md'],
];

/* Shared Pages assets from web/x64-alpine (the Alpine tree deliberately does
 * not duplicate them).  A relative copy under full/ keeps the page a
 * self-contained subtree with a correct service-worker scope. */
const FULL_SHARED_FILES = [
  ['coi-serviceworker.js', 'full/coi-serviceworker.js'],
  ['web/vendor/xterm/xterm.js', 'full/vendor/xterm/xterm.js'],
  ['web/vendor/xterm/xterm.css', 'full/vendor/xterm/xterm.css'],
  ['web/vendor/xterm/LICENSE', 'full/vendor/xterm/LICENSE'],
  ['web/vendor/xterm/VERSION', 'full/vendor/xterm/VERSION'],
];

/* License/NOTICE files are Pages-root static assets, not guest image files;
 * the full page footer links to ./licenses/NOTICE.md, so publish them too. */
const FULL_LICENSE_FILES = [
  'NOTICE.md',
  'BusyBox-GPL-2.0.txt',
  'apk-tools-GPL-2.0.txt',
  'apk-tools-libfetch-BSD.txt',
  'musl-MIT.txt',
  'zlib.txt',
  'hello-MIT.txt',
  'c6os-Apache-2.0.txt',
];

const FULL_REQUIRED = [
  'full/index.html',
  'full/alpine-page.js',
  'full/alpine-worker.bundle.js',
  'full/net-worker.bundle.js',
  'full/tty-layout.mjs',
  'full/image.json',
  'full/README.md',
  'full/config.js',
  'full/agent.html',
  'full/coi-serviceworker.js',
  'full/vendor/xterm/xterm.js',
  'full/vendor/xterm/xterm.css',
  'full/vendor/xterm/LICENSE',
  'full/vendor/xterm/VERSION',
  'full/image/bin/busybox',
  'full/licenses/NOTICE.md',
];

/* The deploy gate's required files (also checked by pages.yml). */
const REQUIRED = [
  'index.html',
  'web/page.js',
  'web/worker.js',
  'web/supervisor.js',
  'web/hostdir-fs.mjs',
  'web/hostdir-executor.mjs',
  'web/hostdir-mount.mjs',
  'web/net-worker.bundle.js',
  'web/vendor/xterm/xterm.js',
  'build/busybox-sh-uya.wasm',
  'build/uya-agent-tui.wasm.gz',
  'image/image.bin',
];

/* Text files that must never contain a root-relative asset URL. */
const TEXT_FILES = [
  'index.html',
  'web/page.js',
  'web/worker.js',
  'web/supervisor.js',
  'web/load-progress.mjs',
  'web/adapter.mjs',
  'web/vfs.mjs',
  'web/hostdir-fs.mjs',
  'web/hostdir-executor.mjs',
  'web/hostdir-mount.mjs',
  'web/tty-host.mjs',
  'web/net-host.mjs',
  'web/net-bridge.mjs',
  'web/tty-layout.mjs',
  'coi-serviceworker.js',
];

/* Full-page text files checked for the same relative-URL constraint. */
const FULL_TEXT_FILES = ['index.html', 'alpine-page.js', 'tty-layout.mjs'];

const WASM_MIN_BYTES = {
  'build/busybox-sh-uya.wasm': 100000,
  'c6os/build/wasm-load/c6os.wasm': 10000,
};

/* The x64 page's nested network worker is a generated classic JS bundle (no
 * wasm magic).  Require a non-empty `"use strict"` prologue and a sane
 * minimum size so a missing, empty or accidentally substituted stub cannot be
 * deployed as the browser net bridge. */
const JS_BUNDLE_MIN_BYTES = {
  'web/net-worker.bundle.js': 8192,
};
const JS_BUNDLE_PROLOGUE = /^\s*(?:"use strict"|'use strict')\s*;/;

/* Gzip delivery assets: the browser fetches these as ordinary files and
 * inflates them in JS (GitHub Pages has no content-encoding negotiation), so
 * the deploy gate must prove the magic, that each .gz inflates, and that the
 * expanded bytes match the expected size + sha256.  The uya-agent module is
 * gz-only: its 172.9 MB raw form exceeds GitHub's 100 MB per-file limit, so no
 * raw sibling exists (or is allowed) to compare against. */
const GZIP_ASSETS = {
  'build/uya-agent-tui.wasm.gz': {
    minBytes: 1000000,
    expandedBytes: 172940902,
    expandedSha256: '5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067',
  },
};

/* The full page's config.js must never carry credentials.  The relay URL is
 * a public endpoint; reject any key/token-shaped name or query parameter. */
const SECRET_PATTERN = /(?:api[_-]?key|apikey|access[_-]?key|secret|token|passwd|password|bearer)/i;

const FULL_AGENT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=../index.html">
<title>uya-agent TUI — c6os main page</title></head>
<body><p>uya-agent TUI is the main c6os x64-alpine page: <a href="../index.html">open it here</a> and type <code>uya-agent</code> at the shell prompt.</p></body></html>
`;

const log = (...args) => console.log('[x64-alpine-pages]', ...args);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isInside = (base, target) => target === base || target.startsWith(base + path.sep);

function assertRelativeUrls(rel, text) {
  const bad = [
    [/(?:src|href)\s*=\s*["']\/(?!\/)/i, 'root-relative src/href'],
    [/\bfetch\s*\(\s*["']\/(?!\/)/, 'root-relative fetch()'],
    [/\bnew\s+Worker\s*\(\s*["']\/(?!\/)/, 'root-relative Worker()'],
    [/["']\/(?:web|build|image|c6os)\//, 'hardcoded /web|/build|/image|/c6os path'],
  ];
  for (const [re, what] of bad) {
    if (re.test(text)) {
      throw new Error(rel + ' contains a ' + what + '; the page must stay relative');
    }
  }
}

function assertNoSecrets(rel, text) {
  const match = String(text).match(SECRET_PATTERN);
  if (match) {
    throw new Error(rel + ' contains a key/token-like value: ' + match[0]);
  }
}

async function readText(root, rel) {
  return fsp.readFile(path.join(root, rel), 'utf8');
}

async function statFile(file, label, minBytes) {
  let st;
  try {
    st = await fsp.stat(file);
  } catch (_) {
    throw new Error(label + ' missing: ' + file);
  }
  if (!st.isFile()) throw new Error(label + ' is not a file: ' + file);
  if (minBytes && st.size < minBytes) {
    throw new Error(label + ' is only ' + st.size + ' bytes (expected >= ' + minBytes + '): ' + file);
  }
  return st;
}

/* Validate web/alpine/image.json against the committed image tree before dist
 * is touched.  This is the same manifest the full page's worker consumes; a
 * stale/missing image file must fail the build, not 404 in the guest later. */
async function loadFullImage() {
  let text;
  try {
    text = await fsp.readFile(path.join(ALPINE, 'image.json'), 'utf8');
  } catch (_) {
    throw new Error('full-page image manifest missing: web/alpine/image.json');
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    throw new Error('web/alpine/image.json is not valid JSON: ' + err.message);
  }
  if (!manifest || manifest.format !== 'wasm-linux-alpine-image/1') {
    throw new Error('web/alpine/image.json format is ' +
      JSON.stringify(manifest && manifest.format) + ' (expected wasm-linux-alpine-image/1)');
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('web/alpine/image.json has no entries');
  }
  const files = manifest.entries.filter((entry) => entry && entry.kind === 'file');
  const busyboxEntry = files.find((entry) => entry.path === '/bin/busybox');
  if (!busyboxEntry) {
    throw new Error('web/alpine/image.json has no /bin/busybox file entry');
  }
  for (const entry of files) {
    const rel = entry.url || ('image' + entry.path);
    if (rel.startsWith('/') || path.isAbsolute(rel)) {
      throw new Error('full-page image entry URL must stay relative: ' + rel);
    }
    const src = path.resolve(ALPINE, rel);
    if (!isInside(ALPINE, src)) {
      throw new Error('full-page image entry escapes web/alpine/: ' + rel);
    }
    const st = await statFile(src, 'full-page image file');
    if (Number.isInteger(entry.bytes) && st.size !== entry.bytes) {
      throw new Error('full-page image file ' + rel + ' is ' + st.size +
        ' B, manifest says ' + entry.bytes + ' B');
    }
    if (entry.sha256) {
      const actual = sha256(await fsp.readFile(src));
      if (actual !== String(entry.sha256).toLowerCase()) {
        throw new Error('full-page image file ' + rel + ' sha256 ' + actual +
          ' != manifest ' + entry.sha256);
      }
    }
  }
  const busybox = manifest.busybox || {};
  const bytes = Number.isInteger(busybox.bytes) ? busybox.bytes : busyboxEntry.bytes;
  const digest = String(busybox.sha256 || busyboxEntry.sha256 || '').toLowerCase();
  const busyboxRel = busyboxEntry.url || 'image/bin/busybox';
  const busyboxSrc = path.resolve(ALPINE, busyboxRel);
  const busyboxStat = await statFile(busyboxSrc, 'full-page image busybox', 100000);
  if (Number.isInteger(bytes) && busyboxStat.size !== bytes) {
    throw new Error('full-page image/bin/busybox is ' + busyboxStat.size +
      ' B, manifest says ' + bytes + ' B');
  }
  if (digest && /^[0-9a-f]{64}$/.test(digest)) {
    const actual = sha256(await fsp.readFile(busyboxSrc));
    if (actual !== digest) {
      throw new Error('full-page image/bin/busybox sha256 ' + actual + ' != manifest ' + digest);
    }
  }
  return { manifest, files };
}

/* Generate full/config.js from PAGES_RELAY_URL when present; otherwise use
 * the public relay.  Nothing here can carry an API key: only relayUrl is
 * emitted and the result is scanned by assertNoSecrets. */
function makeFullConfig(env = process.env) {
  let relayUrl = PUBLIC_RELAY_URL;
  const raw = env.PAGES_RELAY_URL;
  if (raw !== undefined && raw !== null && raw !== '') {
    const value = String(raw);
    if (/\s/.test(value)) {
      throw new Error('PAGES_RELAY_URL must not contain whitespace or newlines: ' +
        JSON.stringify(value));
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (_) {
      throw new Error('PAGES_RELAY_URL must be a parseable absolute URL using ' +
        'ws://, wss://, http:// or https://: ' + JSON.stringify(value));
    }
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol) || !parsed.host) {
      throw new Error('PAGES_RELAY_URL must use ws://, wss://, http:// or https:// and include a host: ' +
        JSON.stringify(value));
    }
    relayUrl = value;
  }
  const text = 'window.__B3_DEFAULTS__ = Object.freeze(' +
    JSON.stringify({ relayUrl }) + ');';
  assertNoSecrets('full/config.js', text);
  return { text, relayUrl };
}

async function main(argv) {
  let dist = DEFAULT_DIST;
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') dist = path.resolve(argv[++i]);
    else if (argv[i] === '--quiet') quiet = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node tools/wasm-browser/build-x64-alpine.mjs [--root web/dist] [--quiet]');
      return;
    } else {
      throw new Error('unknown argument: ' + argv[i]);
    }
  }

  if (!isInside(REPO_ROOT, dist)) {
    throw new Error('dist must stay inside the repository: ' + dist);
  }
  if (dist === REPO_ROOT || dist === path.join(REPO_ROOT, 'web')) {
    throw new Error('refusing to replace repository source tree: ' + dist);
  }

  /* Validate every source file and all page text before touching dist. */
  for (const [rel] of FILES) {
    await statFile(path.join(SRC, rel), 'source');
  }
  for (const [rel] of FULL_FILES) {
    await statFile(path.join(ALPINE, rel), 'full-page source');
  }
  for (const [rel] of FULL_SHARED_FILES) {
    await statFile(path.join(SRC, rel), 'full-page shared source');
  }
  for (const rel of FULL_LICENSE_FILES) {
    await statFile(path.join(ALPINE_LICENSES, rel), 'full-page license', 500);
  }
  const imageDir = await fsp.stat(ALPINE_IMAGE).catch(() => null);
  if (!imageDir || !imageDir.isDirectory()) {
    throw new Error('full-page image directory missing: web/alpine/image');
  }
  for (const rel of TEXT_FILES) assertRelativeUrls(rel, await readText(SRC, rel));
  for (const rel of FULL_TEXT_FILES) {
    assertRelativeUrls('web/alpine/' + rel, await readText(ALPINE, rel));
  }
  const fullImage = await loadFullImage();
  const fullConfig = makeFullConfig(process.env);

  const manifest = JSON.parse(await readText(SRC, 'image/manifest.json'));
  const imageBlob = await fsp.readFile(path.join(SRC, 'image', 'image.bin'));
  if (manifest.format !== 'c6os-x64-alpine-image/1') {
    throw new Error('image/manifest.json format is ' + JSON.stringify(manifest.format));
  }
  if (Number(manifest.blobBytes) !== imageBlob.length) {
    throw new Error('image.bin is ' + imageBlob.length + ' B but manifest.blobBytes is ' +
      manifest.blobBytes);
  }
  if (manifest.blob && manifest.blob !== 'image.bin') {
    throw new Error('image/manifest.json blob is ' + JSON.stringify(manifest.blob));
  }

  for (const [rel, minBytes] of Object.entries(WASM_MIN_BYTES)) {
    const buf = await fsp.readFile(path.join(SRC, rel));
    const magic = buf.subarray(0, 4).toString('hex');
    if (magic !== '0061736d') throw new Error(rel + ' is not a wasm binary (magic 0x' + magic + ')');
    if (buf.length < minBytes) throw new Error(rel + ' is truncated (' + buf.length + ' B)');
  }

  for (const [rel, minBytes] of Object.entries(JS_BUNDLE_MIN_BYTES)) {
    const buf = await fsp.readFile(path.join(SRC, rel));
    if (buf.length < minBytes) throw new Error(rel + ' is truncated (' + buf.length + ' B)');
    const prologue = buf.subarray(0, 64).toString('utf8');
    if (!JS_BUNDLE_PROLOGUE.test(prologue)) {
      throw new Error(rel + ' is not a JavaScript bundle (missing "use strict" prologue)');
    }
    if (buf.subarray(0, 4).toString('hex') === '0061736d') {
      throw new Error(rel + ' is a wasm binary, not a JS bundle');
    }
  }

  for (const [rel, spec] of Object.entries(GZIP_ASSETS)) {
    const gz = await fsp.readFile(path.join(SRC, rel));
    if (gz.length < 2 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
      throw new Error(rel + ' is not a gzip stream (magic 0x' +
        gz.subarray(0, 2).toString('hex') + '; expected 1f8b)');
    }
    if (gz.length < spec.minBytes) throw new Error(rel + ' is truncated (' + gz.length + ' B)');
    let expanded;
    try {
      expanded = gunzipSync(gz);
    } catch (err) {
      throw new Error(rel + ' does not gunzip: ' + ((err && err.message) || err));
    }
    if (expanded.length !== spec.expandedBytes) {
      throw new Error(rel + ' inflates to ' + expanded.length + ' B; expected ' +
        spec.expandedBytes + ' B');
    }
    const gotSha = sha256(expanded);
    if (gotSha !== spec.expandedSha256) {
      throw new Error(rel + ' inflates to sha256 ' + gotSha + '; expected ' +
        spec.expandedSha256);
    }
  }

  /* Rebuild from scratch so repeated builds leave exactly the same tree. */
  await fsp.rm(dist, { recursive: true, force: true });
  await fsp.mkdir(dist, { recursive: true });
  await fsp.writeFile(path.join(dist, '.nojekyll'), '');

  let total = 0;
  for (const [srcRel, dstRel] of FILES) {
    const src = path.join(SRC, srcRel);
    const dst = path.join(dist, dstRel);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(src, dst);
    const st = await fsp.stat(dst);
    total += st.size;
    if (!quiet) log(dstRel + ' <- ' + st.size + ' B');
  }

  /* Full-feature alternate page (/c6os/full/). */
  for (const [srcRel, dstRel] of FULL_FILES) {
    const src = path.join(ALPINE, srcRel);
    const dst = path.join(dist, dstRel);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(src, dst);
    const st = await fsp.stat(dst);
    total += st.size;
    if (!quiet) log(dstRel + ' <- web/alpine/' + srcRel + ' (' + st.size + ' B)');
  }
  for (const [srcRel, dstRel] of FULL_SHARED_FILES) {
    const src = path.join(SRC, srcRel);
    const dst = path.join(dist, dstRel);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(src, dst);
    const st = await fsp.stat(dst);
    total += st.size;
    if (!quiet) log(dstRel + ' <- web/x64-alpine/' + srcRel + ' (' + st.size + ' B)');
  }
  await fsp.cp(ALPINE_IMAGE, path.join(dist, 'full', 'image'), {
    recursive: true,
    force: true,
    dereference: false,
  });
  for (const entry of fullImage.files) {
    const rel = path.join('full', entry.url || ('image' + entry.path));
    total += (await fsp.stat(path.join(dist, rel))).size;
  }
  if (!quiet) {
    log('full/image/ <- web/alpine/image (' + fullImage.files.length + ' files, ' +
      fullImage.manifest.entries.length + ' manifest entries)');
  }
  await fsp.cp(ALPINE_LICENSES, path.join(dist, 'full', 'licenses'), {
    recursive: true,
    force: true,
    dereference: false,
  });
  for (const rel of FULL_LICENSE_FILES) {
    total += (await fsp.stat(path.join(dist, 'full', 'licenses', rel))).size;
  }
  await fsp.writeFile(path.join(dist, 'full', 'config.js'), fullConfig.text);
  await fsp.writeFile(path.join(dist, 'full', 'agent.html'), FULL_AGENT_HTML);
  total += Buffer.byteLength(fullConfig.text) + Buffer.byteLength(FULL_AGENT_HTML);

  for (const rel of REQUIRED) {
    const st = await fsp.stat(path.join(dist, rel)).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) {
      throw new Error('built dist is missing required file: ' + rel);
    }
  }
  for (const rel of FULL_REQUIRED) {
    const st = await fsp.stat(path.join(dist, rel)).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) {
      throw new Error('built dist is missing required full-page file: ' + rel);
    }
  }
  for (const [rel, minBytes] of Object.entries(JS_BUNDLE_MIN_BYTES)) {
    const st = await fsp.stat(path.join(dist, rel));
    if (st.size < minBytes) {
      throw new Error('built ' + rel + ' is truncated (' + st.size + ' B)');
    }
  }

  /* Full-page gates: the busybox image must be a real wasm module and the
   * generated config must not contain a key/token. */
  const fullBusybox = await fsp.readFile(path.join(dist, 'full', 'image', 'bin', 'busybox'));
  const fullBusyboxMagic = fullBusybox.subarray(0, 4).toString('hex');
  if (fullBusyboxMagic !== '0061736d') {
    throw new Error('full/image/bin/busybox is not a wasm binary (magic 0x' +
      fullBusyboxMagic + ')');
  }
  if (fullBusybox.length < 100000) {
    throw new Error('full/image/bin/busybox is truncated (' + fullBusybox.length + ' B)');
  }
  const builtConfig = await fsp.readFile(path.join(dist, 'full', 'config.js'), 'utf8');
  assertNoSecrets('built full/config.js', builtConfig);
  const agentRedirect = await fsp.readFile(path.join(dist, 'full', 'agent.html'), 'utf8');
  if (!/href=["']\.\.\/index\.html["']/.test(agentRedirect)) {
    throw new Error('full/agent.html does not link back to ../index.html');
  }
  for (const entry of fullImage.files) {
    const rel = path.join('full', entry.url || ('image' + entry.path));
    const st = await fsp.stat(path.join(dist, rel));
    if (Number.isInteger(entry.bytes) && st.size !== entry.bytes) {
      throw new Error('built ' + rel + ' is ' + st.size + ' B, manifest says ' +
        entry.bytes + ' B');
    }
  }

  /* Report the hashes that identify the prebuilt binary assets. */
  const hashes = [];
  for (const rel of REQUIRED.filter((r) => /\.(wasm|bin|gz)$/.test(r))) {
    hashes.push(rel + ' sha256=' + sha256(await fsp.readFile(path.join(dist, rel))));
  }
  hashes.push('full/image/bin/busybox sha256=' + sha256(fullBusybox));
  const agentGzRel = 'build/uya-agent-tui.wasm.gz';
  const gzAgent = await fsp.stat(path.join(dist, agentGzRel));
  const netWorker = await fsp.stat(path.join(dist, 'web/net-worker.bundle.js'));
  log('agent delivery: ' + agentGzRel + ' ' + gzAgent.size + ' B -> ' +
    GZIP_ASSETS[agentGzRel].expandedBytes + ' B expanded, gz-only (the raw module ' +
    'exceeds the GitHub 100 MB per-file limit and is not in the repo)');
  log('x64 net bridge: web/net-worker.bundle.js ' + netWorker.size + ' B (JS bundle)');
  log('full page: ' + FULL_FILES.length + ' page files + ' + FULL_SHARED_FILES.length +
    ' shared + image/' + fullImage.files.length + ' files + ' + FULL_LICENSE_FILES.length +
    ' licenses; relay=' + JSON.stringify(fullConfig.relayUrl) + ' (public defaults only)');
  log('built ' + path.relative(REPO_ROOT, dist) + ': ' +
    (FILES.length + FULL_FILES.length + FULL_SHARED_FILES.length) +
    ' copied files, ' + total + ' B (+ .nojekyll)');
  for (const line of hashes) log(line);
  log('PASS: web/dist staged from web/x64-alpine + web/alpine (full/ route)');
}

main(process.argv.slice(2)).catch((err) => {
  console.error('[x64-alpine-pages] FAIL: ' + ((err && (err.stack || err.message)) || err));
  process.exit(1);
});
