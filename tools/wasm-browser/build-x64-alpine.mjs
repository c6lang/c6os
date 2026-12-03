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
const DEFAULT_DIST = path.join(REPO_ROOT, 'web', 'dist');

/* Every deployed file, source-relative to destination-relative. */
const FILES = [
  ['index.html', 'index.html'],
  ['coi-serviceworker.js', 'coi-serviceworker.js'],
  ['README.md', 'README.md'],
  ['web/page.js', 'web/page.js'],
  ['web/worker.js', 'web/worker.js'],
  ['web/adapter.mjs', 'web/adapter.mjs'],
  ['web/vfs.mjs', 'web/vfs.mjs'],
  ['web/tty-host.mjs', 'web/tty-host.mjs'],
  ['web/tty-layout.mjs', 'web/tty-layout.mjs'],
  ['web/vendor/xterm/xterm.js', 'web/vendor/xterm/xterm.js'],
  ['web/vendor/xterm/xterm.css', 'web/vendor/xterm/xterm.css'],
  ['web/vendor/xterm/LICENSE', 'web/vendor/xterm/LICENSE'],
  ['web/vendor/xterm/VERSION', 'web/vendor/xterm/VERSION'],
  ['build/busybox-sh-uya.wasm', 'build/busybox-sh-uya.wasm'],
  ['build/uya-agent-tui.wasm', 'build/uya-agent-tui.wasm'],
  ['build/uya-agent-tui.wasm.gz', 'build/uya-agent-tui.wasm.gz'],
  ['image/manifest.json', 'image/manifest.json'],
  ['image/image.bin', 'image/image.bin'],
  ['c6os/build/wasm-load/c6os.wasm', 'c6os/build/wasm-load/c6os.wasm'],
];

/* The deploy gate's required files (also checked by pages.yml). */
const REQUIRED = [
  'index.html',
  'web/page.js',
  'web/worker.js',
  'web/vendor/xterm/xterm.js',
  'build/busybox-sh-uya.wasm',
  'build/uya-agent-tui.wasm',
  'build/uya-agent-tui.wasm.gz',
  'image/image.bin',
];

/* Text files that must never contain a root-relative asset URL. */
const TEXT_FILES = [
  'index.html',
  'web/page.js',
  'web/worker.js',
  'web/adapter.mjs',
  'web/vfs.mjs',
  'web/tty-host.mjs',
  'web/tty-layout.mjs',
  'coi-serviceworker.js',
];

const WASM_MIN_BYTES = {
  'build/busybox-sh-uya.wasm': 100000,
  'build/uya-agent-tui.wasm': 1000000,
  'c6os/build/wasm-load/c6os.wasm': 10000,
};

/* Gzip delivery assets: the browser fetches these as ordinary files and
 * inflates them in JS (GitHub Pages has no content-encoding negotiation), so
 * the deploy gate must prove the magic and that each .gz inflates byte-for-
 * byte to its raw .wasm sibling. */
const GZIP_ASSETS = {
  'build/uya-agent-tui.wasm.gz': {
    raw: 'build/uya-agent-tui.wasm',
    minBytes: 1000000,
  },
};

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

async function readText(rel) {
  return fsp.readFile(path.join(SRC, rel), 'utf8');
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
    const st = await fsp.stat(path.join(SRC, rel)).catch(() => null);
    if (!st || !st.isFile()) throw new Error('source missing: web/x64-alpine/' + rel);
  }
  for (const rel of TEXT_FILES) assertRelativeUrls(rel, await readText(rel));

  const manifest = JSON.parse(await readText('image/manifest.json'));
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

  for (const [rel, spec] of Object.entries(GZIP_ASSETS)) {
    const gz = await fsp.readFile(path.join(SRC, rel));
    if (gz.length < 2 || gz[0] !== 0x1f || gz[1] !== 0x8b) {
      throw new Error(rel + ' is not a gzip stream (magic 0x' +
        gz.subarray(0, 2).toString('hex') + '; expected 1f8b)');
    }
    if (gz.length < spec.minBytes) throw new Error(rel + ' is truncated (' + gz.length + ' B)');
    const raw = await fsp.readFile(path.join(SRC, spec.raw));
    if (gz.length >= raw.length) {
      throw new Error(rel + ' (' + gz.length + ' B) is not smaller than ' + spec.raw +
        ' (' + raw.length + ' B)');
    }
    let expanded;
    try {
      expanded = gunzipSync(gz);
    } catch (err) {
      throw new Error(rel + ' does not gunzip: ' + ((err && err.message) || err));
    }
    if (expanded.length !== raw.length || sha256(expanded) !== sha256(raw)) {
      throw new Error(rel + ' does not inflate byte-for-byte to ' + spec.raw +
        ' (got ' + expanded.length + ' B)');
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

  for (const rel of REQUIRED) {
    const st = await fsp.stat(path.join(dist, rel)).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) {
      throw new Error('built dist is missing required file: ' + rel);
    }
  }

  /* Report the hashes that identify the prebuilt binary assets. */
  const hashes = [];
  for (const rel of REQUIRED.filter((r) => /\.(wasm|bin|gz)$/.test(r))) {
    hashes.push(rel + ' sha256=' + sha256(await fsp.readFile(path.join(dist, rel))));
  }
  const rawAgent = await fsp.stat(path.join(dist, 'build/uya-agent-tui.wasm'));
  const gzAgent = await fsp.stat(path.join(dist, 'build/uya-agent-tui.wasm.gz'));
  log('agent delivery: raw=' + rawAgent.size + ' B gzip=' + gzAgent.size + ' B (' +
    (100 * gzAgent.size / rawAgent.size).toFixed(2) + '% of raw)');
  log('built ' + path.relative(REPO_ROOT, dist) + ': ' + FILES.length + ' files, ' +
    total + ' B (+ .nojekyll)');
  for (const line of hashes) log(line);
  log('PASS: web/dist staged from web/x64-alpine');
}

main(process.argv.slice(2)).catch((err) => {
  console.error('[x64-alpine-pages] FAIL: ' + ((err && (err.stack || err.message)) || err));
  process.exit(1);
});
