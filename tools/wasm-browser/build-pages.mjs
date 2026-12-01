#!/usr/bin/env node
/* B4 build: assemble the GitHub Pages static site into web/dist.
 *
 * Layout (all page references are relative, so the same tree works both at
 * https://<user>.github.io/<repo>/ and at a server root):
 *
 *   web/dist/
 *     index.html           (wasm Alpine BusyBox TTY: web/alpine/index.html)
 *     agent.html           (legacy uya-agent TUI: web/index-tui.html)
 *     alpine-page.js       (xterm + SAB page driver)
 *     alpine-worker.bundle.js (real linux-host/vfs + minimal BusyBox image)
 *     net-worker.bundle.js (nested DoH + WebSocket relay for guest sockets)
 *     tty-layout.mjs       (SAB layout shared by page and worker)
 *     image.json           (image manifest)
 *     image/**             (manifest-listed files, e.g. image/bin/busybox)
 *     licenses/**          (NOTICE + upstream license texts; NOT guest image files)
 *     tui.js host-worker.js net-worker.js coi-serviceworker.js
 *     config.js            (generated __B3_DEFAULTS__, never an API key)
 *     vendor/xterm/{xterm.js,xterm.css,LICENSE,VERSION}
 *     wasm/c6os.wasm       (build/wasm-load, kernel + host shims)
 *     wasm/uya-agent.wasm  (build/wasm-probe/uya-full, real 17 MB agent)
 *     .nojekyll            (GitHub Pages: do not run Jekyll)
 *
 * The root page is the Alpine TTY.  The old uya-agent TUI stays fully
 * available at /agent.html, together with tui.js and its workers.
 *
 * The build NEVER generates the agent wasm (17 MB compile).  It only copies
 * build/wasm-probe/uya-full/agent.wasm; the Makefile target runs
 * tools/wasm-probe/uya-full/run.sh first when that file is missing.
 *
 * The Alpine assets in web/alpine/ are prebuilt from
 * tools/wasm-alpine-pages/browser/build.mjs and committed as static files.
 * They are copied, never rebuilt here.  image.json is validated against the
 * files under web/alpine/image/ (size + sha256) before dist is touched.
 *
 * web/alpine/licenses/ is hand-maintained provenance material: the upstream
 * license texts and the deployment NOTICE.  It is copied to dist/licenses/
 * and is deliberately NOT part of image.json (the guest filesystem manifest).
 *
 * Optional page defaults come from the environment and are written to
 * config.js (the legacy TUI reads all of them; the Alpine page reads relayUrl
 * only, as a fallback after ?relay= and localStorage):
 *   PAGES_RELAY_URL=wss://relay.example.com/public
 *   PAGES_BASE_URL=https://api.example.com/v1/
 *   PAGES_MODEL=model-name
 *   PAGES_API_TYPE=openai-completions
 * http(s) relay URLs are accepted here and normalized to ws(s) by the page.
 * No API key env var is read or written: the browser keeps runtime settings in
 * localStorage, and config.js only ever contains the public defaults.
 *
 * Usage:
 *   node tools/wasm-browser/build-pages.mjs [--root web/dist] [--quiet]
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO_ROOT, 'web');
const ALPINE = path.join(WEB, 'alpine');
const ALPINE_IMAGE = path.join(ALPINE, 'image');
const ALPINE_LICENSES = path.join(ALPINE, 'licenses');
const DEFAULT_DIST = path.join(WEB, 'dist');
const C6OS_WASM = process.env.PAGES_C6OS_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-load', 'c6os.wasm');
const AGENT_WASM = process.env.PAGES_AGENT_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full', 'agent.wasm');

/* [source relative to web/, destination relative to dist/] */
const FILES = [
  ['index-tui.html', 'agent.html'],
  ['tui.js', 'tui.js'],
  ['config.js', 'config.js'],
  ['host-worker.js', 'host-worker.js'],
  ['net-worker.js', 'net-worker.js'],
  ['coi-serviceworker.js', 'coi-serviceworker.js'],
  ['vendor/xterm/xterm.js', 'vendor/xterm/xterm.js'],
  ['vendor/xterm/xterm.css', 'vendor/xterm/xterm.css'],
  ['vendor/xterm/LICENSE', 'vendor/xterm/LICENSE'],
  ['vendor/xterm/VERSION', 'vendor/xterm/VERSION'],
];

/* Prebuilt Alpine TTY assets.  vendor/xterm and coi-serviceworker.js are
 * already at the dist root above; do not duplicate them under web/alpine/.
 * web/alpine/config.js is the empty committed shell: the generated config.js
 * written below replaces it, so the deployed file carries the PAGES_* values. */
const ALPINE_FILES = [
  ['index.html', 'index.html'],
  ['alpine-page.js', 'alpine-page.js'],
  ['config.js', 'config.js'],
  ['alpine-worker.bundle.js', 'alpine-worker.bundle.js'],
  ['net-worker.bundle.js', 'net-worker.bundle.js'],
  ['tty-layout.mjs', 'tty-layout.mjs'],
  ['image.json', 'image.json'],
];

/* License/NOTICE files are published at the Pages root for humans and for
 * GPL-2.0/MIT/BSD/Zlib/Apache-2.0 notices.  They must never be treated as
 * guest filesystem entries in image.json. */
const LICENSE_FILES = [
  'NOTICE.md',
  'BusyBox-GPL-2.0.txt',
  'apk-tools-GPL-2.0.txt',
  'apk-tools-libfetch-BSD.txt',
  'musl-MIT.txt',
  'zlib.txt',
  'hello-MIT.txt',
  'c6os-Apache-2.0.txt',
];

/* Page text files scanned for absolute URLs / CDN references.  The generated
 * config.js is included too, so a bad PAGES_* value cannot smuggle a CDN or a
 * root-relative asset reference into the deployed site. */
const TEXT_FILES = ['index.html', 'agent.html', 'tui.js', 'config.js',
  'host-worker.js', 'net-worker.js', 'coi-serviceworker.js',
  'alpine-page.js', 'net-worker.bundle.js', 'tty-layout.mjs'];

/* Environment variables that become window.__B3_DEFAULTS__.  A key is
 * deliberately absent: the site can prefill a relay/base/model, never a secret. */
const PAGE_DEFAULT_VARS = [
  {
    key: 'relayUrl', name: 'PAGES_RELAY_URL',
    protocols: ['ws:', 'wss:', 'http:', 'https:'],
    expected: 'ws://, wss://, http:// or https://',
  },
  {
    key: 'baseUrl', name: 'PAGES_BASE_URL',
    protocols: ['http:', 'https:'],
    expected: 'http:// or https://',
  },
  { key: 'model', name: 'PAGES_MODEL' },
  { key: 'apiType', name: 'PAGES_API_TYPE' },
];

function log(...args) { console.log('[pages-build]', ...args); }

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isInside(base, target) {
  return target === base || target.startsWith(base + path.sep);
}

/* Validate the four supported PAGES_* values before touching dist.  Empty
 * means "not preset"; anything else must be a clean absolute URL (relay/base)
 * or a whitespace-free literal (model/apiType).  Throwing here keeps the
 * previous dist intact and makes the CLI exit 1. */
function resolvePageDefaults(env = process.env) {
  const defaults = {};
  for (const spec of PAGE_DEFAULT_VARS) {
    const raw = env[spec.name];
    if (raw === undefined || raw === null || raw === '') continue;
    const value = String(raw);
    if (/\s/.test(value)) {
      throw new Error(spec.name + ' must not contain whitespace or newlines: ' +
        JSON.stringify(value));
    }
    if (spec.protocols) {
      let parsed;
      try {
        parsed = new URL(value);
      } catch (_) {
        throw new Error(spec.name + ' must be a parseable absolute URL using ' +
          spec.expected + ': ' + JSON.stringify(value));
      }
      if (!spec.protocols.includes(parsed.protocol)) {
        throw new Error(spec.name + ' must use ' + spec.expected + ' (got ' +
          JSON.stringify(parsed.protocol) + '): ' + JSON.stringify(value));
      }
      if (!parsed.host) {
        throw new Error(spec.name + ' must include a host: ' + JSON.stringify(value));
      }
    }
    defaults[spec.key] = value;
  }
  return defaults;
}

function configScript(defaults) {
  return 'window.__B3_DEFAULTS__ = Object.freeze(' +
    JSON.stringify(defaults) + ');';
}

function summarizeDefaults(defaults) {
  return 'relay=' + (defaults.relayUrl || '(none)') +
    ' base=' + (defaults.baseUrl || '(none)') +
    ' model=' + (defaults.model || '(none)') +
    ' apiType=' + (defaults.apiType || '(none)');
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
    throw new Error(label + ' is only ' + st.size + ' bytes (expected >= ' +
      minBytes + '): ' + file);
  }
  return st;
}

async function copyFile(src, dst, label) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  await fsp.copyFile(src, dst);
  const st = await fsp.stat(dst);
  log(label + ' <- ' + path.relative(REPO_ROOT, src) + ' (' + st.size + ' B)');
}

async function verifyText(dir, rel) {
  const file = path.join(dir, rel);
  const text = await fsp.readFile(file, 'utf8');
  // Every page-side asset reference must be relative ("." or a bare name);
  // an absolute /wasm/... alias only works at a server root, not under the
  // GitHub project-page prefix /<repo>/.
  if (/(?:src|href)\s*=\s*["']\/(?!\/)/i.test(text)) {
    throw new Error(rel + ' contains an absolute (root-relative) src/href');
  }
  if (/https?:\/\/(?:cdn|unpkg|cdnjs|jsdelivr)\./i.test(text)) {
    throw new Error(rel + ' references a CDN; the site must stay self-contained');
  }
  // The same tree is deployed under an arbitrary project path; the repo name
  // must never be baked into the assets/service-worker scope.
  if (text.includes('/c6os/')) {
    throw new Error(rel + ' hardcodes the /c6os/ project-page prefix');
  }
  return text;
}

/* A license/NOTICE file is not a guest filesystem object.  Catch a manifest
 * that tries to smuggle licenses/ into the image (or a future automated edit
 * that confuses the Pages-root asset with a guest path). */
function assertManifestHasNoLicenses(manifest) {
  for (const entry of (manifest && manifest.entries) || []) {
    if (!entry) continue;
    const guestPath = String(entry.path || '');
    const url = String(entry.url || '');
    if (/(?:^|\/)licenses(?:\/|$)/i.test(guestPath) ||
        /(?:^|\/)licenses(?:\/|$)/i.test(url)) {
      throw new Error('Alpine image manifest must not list licenses/ ' +
        '(they are Pages-root static assets): ' + (guestPath || url));
    }
  }
  if (manifest && manifest.licenses !== undefined) {
    throw new Error('Alpine image manifest must not have a licenses section');
  }
}

/* Read and cross-check the committed Alpine image manifest before dist is
 * removed.  Every manifest file must exist under web/alpine/, match its
 * recorded size and sha256, and keep its URL relative to the site root. */
async function loadAlpineManifest() {
  let text;
  try {
    text = await fsp.readFile(path.join(ALPINE, 'image.json'), 'utf8');
  } catch (_) {
    throw new Error('Alpine image manifest missing: ' + path.join(ALPINE, 'image.json'));
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    throw new Error('Alpine image manifest is not valid JSON: ' + err.message);
  }
  if (!manifest || manifest.format !== 'wasm-linux-alpine-image/1') {
    throw new Error('Alpine image manifest format is ' +
      JSON.stringify(manifest && manifest.format) +
      ' (expected wasm-linux-alpine-image/1)');
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('Alpine image manifest has no entries');
  }
  assertManifestHasNoLicenses(manifest);
  const files = manifest.entries.filter((entry) =>
    entry && entry.kind === 'file');
  const busyboxEntry = files.find((entry) => entry.path === '/bin/busybox');
  if (!busyboxEntry) {
    throw new Error('Alpine image manifest has no /bin/busybox file entry');
  }
  const busybox = manifest.busybox || {};
  if (busybox.path && busybox.path !== '/bin/busybox') {
    throw new Error('Alpine image manifest busybox.path is ' + busybox.path);
  }
  const bytes = Number.isInteger(busybox.bytes) ? busybox.bytes : busyboxEntry.bytes;
  const digest = String(busybox.sha256 || busyboxEntry.sha256 || '').toLowerCase();
  if (!Number.isInteger(bytes) || bytes <= 0) {
    throw new Error('Alpine busybox size is invalid: ' + JSON.stringify(bytes));
  }
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error('Alpine busybox sha256 is invalid: ' + JSON.stringify(digest));
  }

  for (const entry of files) {
    const rel = entry.url || ('image' + entry.path);
    if (rel.startsWith('/') || path.isAbsolute(rel)) {
      throw new Error('Alpine image entry URL must stay relative: ' + rel);
    }
    const src = path.resolve(ALPINE, rel);
    if (!isInside(ALPINE, src)) {
      throw new Error('Alpine image entry escapes web/alpine/: ' + rel);
    }
    const st = await statFile(src, 'Alpine image file');
    if (Number.isInteger(entry.bytes) && st.size !== entry.bytes) {
      throw new Error('Alpine image file ' + rel + ' is ' + st.size +
        ' B, manifest says ' + entry.bytes + ' B');
    }
    if (entry.sha256) {
      const actual = sha256(await fsp.readFile(src));
      if (actual !== String(entry.sha256).toLowerCase()) {
        throw new Error('Alpine image file ' + rel + ' sha256 ' + actual +
          ' != manifest ' + entry.sha256);
      }
    }
  }

  const busyboxRel = busyboxEntry.url || 'image/bin/busybox';
  if (busyboxRel.startsWith('/') || path.isAbsolute(busyboxRel)) {
    throw new Error('Alpine busybox URL must stay relative: ' + busyboxRel);
  }
  const busyboxSrc = path.resolve(ALPINE, busyboxRel);
  if (!isInside(ALPINE, busyboxSrc)) {
    throw new Error('Alpine busybox escapes web/alpine/: ' + busyboxRel);
  }
  const busyboxStat = await statFile(busyboxSrc, 'Alpine busybox', 100000);
  if (busyboxStat.size !== bytes) {
    throw new Error('Alpine busybox is ' + busyboxStat.size +
      ' B, manifest says ' + bytes + ' B');
  }
  const busyboxSha = sha256(await fsp.readFile(busyboxSrc));
  if (busyboxSha !== digest) {
    throw new Error('Alpine busybox sha256 ' + busyboxSha +
      ' != manifest ' + digest);
  }

  return {
    manifest,
    files,
    busybox: { bytes: busyboxStat.size, sha256: busyboxSha },
  };
}

/* Check that dist/index.html is the Alpine page and dist/agent.html is the
 * legacy TUI page; this catches a swapped FILES/ALPINE_FILES entry. */
async function verifyPageRoles(dist) {
  const index = await fsp.readFile(path.join(dist, 'index.html'), 'utf8');
  if (!/\.\/alpine-page\.js/.test(index)) {
    throw new Error('dist/index.html does not load ./alpine-page.js ' +
      '(it must be the Alpine TTY page)');
  }
  if (/\.\/tui\.js/.test(index)) {
    throw new Error('dist/index.html still loads ./tui.js (TUI page leaked into root)');
  }
  if (!/licenses\//.test(index)) {
    throw new Error('dist/index.html has no licenses/ link in its footer');
  }
  const agent = await fsp.readFile(path.join(dist, 'agent.html'), 'utf8');
  if (!/\.\/tui\.js/.test(agent)) {
    throw new Error('dist/agent.html does not load ./tui.js ' +
      '(the legacy uya-agent TUI must stay reachable)');
  }
}

/* Copy the hand-maintained license/NOTICE files verbatim and verify them by
 * sha256.  They are NOT added to image.json. */
async function verifyLicenses(dist) {
  const checks = [];
  for (const rel of LICENSE_FILES) {
    const src = await fsp.readFile(path.join(ALPINE_LICENSES, rel));
    const dstFile = path.join(dist, 'licenses', rel);
    let dst;
    try {
      dst = await fsp.readFile(dstFile);
    } catch (_) {
      throw new Error('dist licenses/' + rel + ' is missing');
    }
    if (sha256(src) !== sha256(dst)) {
      throw new Error('dist licenses/' + rel + ' sha256 mismatch');
    }
    checks.push('licenses/' + rel + '=' + dst.length + 'B');
  }
  return checks;
}

export async function buildPages(options = {}) {
  const dist = path.resolve(options.dist || DEFAULT_DIST);
  const quiet = Boolean(options.quiet);

  // Validate (and snapshot) the page defaults first: an invalid URL or a stray
  // newline must fail before dist is removed or any file is written.
  const defaults = resolvePageDefaults(options.env || process.env);

  await statFile(C6OS_WASM, 'c6os.wasm kernel', 10000);
  await statFile(AGENT_WASM, 'real uya-agent.wasm', 1000000);
  for (const [src] of FILES) {
    await statFile(path.join(WEB, src), 'page asset');
  }
  for (const [src] of ALPINE_FILES) {
    await statFile(path.join(ALPINE, src), 'Alpine page asset');
  }
  await statFile(path.join(ALPINE, 'alpine-worker.bundle.js'),
    'Alpine worker bundle', 100000);
  await statFile(path.join(ALPINE, 'net-worker.bundle.js'),
    'Alpine net worker bundle', 8192);
  const imageDir = await fsp.stat(ALPINE_IMAGE).catch(() => null);
  if (!imageDir || !imageDir.isDirectory()) {
    throw new Error('Alpine image directory missing: ' + ALPINE_IMAGE);
  }
  for (const rel of LICENSE_FILES) {
    await statFile(path.join(ALPINE_LICENSES, rel), 'Alpine license file', 500);
  }
  const alpine = await loadAlpineManifest();

  // Rebuild from scratch so a repeated `make wasm-pages` leaves exactly the
  // same tree (stale files from older builds cannot survive).
  await fsp.rm(dist, { recursive: true, force: true });
  await fsp.mkdir(dist, { recursive: true });

  // Legacy uya-agent TUI: index-tui.html becomes agent.html.
  for (const [src, dst] of FILES) {
    await copyFile(path.join(WEB, src), path.join(dist, dst), dst);
  }
  // Alpine TTY: the root page and its page/worker/manifest assets.
  for (const [src, dst] of ALPINE_FILES) {
    await copyFile(path.join(ALPINE, src), path.join(dist, dst), dst);
  }
  // The whole image tree (manifest-listed files only; the symlink layout is
  // described by image.json and is not materialized as files).
  await fsp.cp(ALPINE_IMAGE, path.join(dist, 'image'), {
    recursive: true,
    force: true,
    dereference: false,
  });
  log('image/ <- web/alpine/image (' + alpine.files.length + ' files, ' +
    alpine.manifest.entries.length + ' manifest entries, busybox ' +
    alpine.busybox.bytes + ' B)');

  // License texts and the deployment NOTICE are Pages-root static assets.
  // They are copied as one directory so a partial update cannot publish a
  // NOTICE that refers to a missing license text.
  await fsp.cp(ALPINE_LICENSES, path.join(dist, 'licenses'), {
    recursive: true,
    force: true,
    dereference: false,
  });
  log('licenses/ <- web/alpine/licenses (' + LICENSE_FILES.length +
    ' required files; not part of image.json)');

  // Overwrite the committed empty shell with the build's public defaults.
  // Even with no PAGES_* environment this emits `{}` so the deployed page
  // always has a config.js (and never a key).  The Alpine page reads relayUrl
  // from it as a fallback; the legacy TUI reads the other fields.
  const configText = configScript(defaults);
  const configPath = path.join(dist, 'config.js');
  await fsp.writeFile(configPath, configText);
  log('defaults: ' + summarizeDefaults(defaults));
  log('config.js (' + Buffer.byteLength(configText) + ' B, Alpine relay ' +
    'fallback + legacy TUI)');

  await copyFile(C6OS_WASM, path.join(dist, 'wasm', 'c6os.wasm'), 'wasm/c6os.wasm');
  await copyFile(AGENT_WASM, path.join(dist, 'wasm', 'uya-agent.wasm'), 'wasm/uya-agent.wasm');

  // GitHub Pages runs Jekyll unless .nojekyll exists; Jekyll would otherwise
  // drop/transform files and is not needed for this fully static site.
  const nojekyll = path.join(dist, '.nojekyll');
  await fsp.writeFile(nojekyll, '');
  log('.nojekyll (0 B)');

  for (const rel of TEXT_FILES) await verifyText(dist, rel);
  await verifyPageRoles(dist);

  // The binary manifest must describe exactly what we just published.
  const busyboxDst = path.join(dist, 'image', 'bin', 'busybox');
  const busyboxStat = await statFile(busyboxDst, 'dist image busybox', 100000);
  if (busyboxStat.size !== alpine.busybox.bytes) {
    throw new Error('dist image/bin/busybox size ' + busyboxStat.size +
      ' != manifest ' + alpine.busybox.bytes);
  }
  const busyboxSha = sha256(await fsp.readFile(busyboxDst));
  if (busyboxSha !== alpine.busybox.sha256) {
    throw new Error('dist image/bin/busybox sha256 ' + busyboxSha +
      ' != manifest ' + alpine.busybox.sha256);
  }
  for (const entry of alpine.files) {
    const rel = entry.url || ('image' + entry.path);
    const st = await statFile(path.join(dist, rel), 'dist image file');
    if (Number.isInteger(entry.bytes) && st.size !== entry.bytes) {
      throw new Error('dist ' + rel + ' is ' + st.size +
        ' B, manifest says ' + entry.bytes + ' B');
    }
  }
  const licenseChecks = await verifyLicenses(dist);

  const agent = await fsp.stat(path.join(dist, 'wasm', 'uya-agent.wasm'));
  const kernel = await fsp.stat(path.join(dist, 'wasm', 'c6os.wasm'));
  if (agent.size !== (await fsp.stat(AGENT_WASM)).size) {
    throw new Error('wasm/uya-agent.wasm size mismatch after copy');
  }
  if (kernel.size !== (await fsp.stat(C6OS_WASM)).size) {
    throw new Error('wasm/c6os.wasm size mismatch after copy');
  }
  const workerBytes = (await fsp.stat(
    path.join(dist, 'alpine-worker.bundle.js'))).size;
  const netWorkerBytes = (await fsp.stat(
    path.join(dist, 'net-worker.bundle.js'))).size;

  if (!quiet) {
    log('dist: ' + path.relative(REPO_ROOT, dist));
    log('index.html = wasm Alpine BusyBox TTY (web/alpine/index.html)');
    log('agent.html = legacy uya-agent TUI (web/index-tui.html)');
    log('alpine worker (' + workerBytes + ' B) + net worker (' +
      netWorkerBytes + ' B) + image.json (' +
      alpine.manifest.entries.length + ' entries) + image/bin/busybox (' +
      alpine.busybox.bytes + ' B, sha256 ' + alpine.busybox.sha256 + ')');
    log('licenses/: ' + licenseChecks.join(' '));
    log('legacy TUI: tui.js + workers + vendored xterm + ' +
      'wasm/c6os.wasm (' + kernel.size + ' B) + wasm/uya-agent.wasm (' +
      agent.size + ' B)');
    log('all page references are relative; no CDN; .nojekyll present');
  }
  return {
    dist,
    defaults,
    files: [...FILES.map(([, dst]) => dst),
      ...ALPINE_FILES.map(([, dst]) => dst), 'licenses/', 'image/'],
    indexKind: 'wasm-alpine-tty',
    index: { kind: 'wasm-alpine-tty', file: 'index.html', source: 'web/alpine/index.html' },
    agent: { file: 'agent.html', source: 'web/index-tui.html' },
    licenses: { dir: 'licenses/', files: LICENSE_FILES },
    alpine: {
      workerBytes,
      netWorkerBytes,
      imageEntries: alpine.manifest.entries.length,
      imageFiles: alpine.files.length,
      busyboxBytes: alpine.busybox.bytes,
      busyboxSha256: alpine.busybox.sha256,
    },
    busyboxBytes: alpine.busybox.bytes,
    busyboxSha256: alpine.busybox.sha256,
    imageEntries: alpine.manifest.entries.length,
    c6osBytes: kernel.size,
    agentBytes: agent.size,
  };
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.dist = path.resolve(argv[++i]);
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node tools/wasm-browser/build-pages.mjs [--root DIR] [--quiet]');
      process.exit(0);
    } else {
      console.error('unknown argument: ' + a);
      process.exit(2);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPages(parseCli(process.argv.slice(2))).catch((err) => {
    console.error('[pages-build] FAIL: ' + ((err && (err.stack || err.message)) || err));
    process.exit(1);
  });
}
