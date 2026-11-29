#!/usr/bin/env node
/* B4 build: assemble the GitHub Pages static site into web/dist.
 *
 * Layout (all page references are relative, so the same tree works both at
 * https://<user>.github.io/<repo>/ and at a server root):
 *
 *   web/dist/
 *     index.html           (TUI page: web/index-tui.html)
 *     tui.js host-worker.js net-worker.js coi-serviceworker.js
 *     config.js            (generated __B3_DEFAULTS__, never an API key)
 *     vendor/xterm/{xterm.js,xterm.css,LICENSE,VERSION}
 *     wasm/c6os.wasm       (build/wasm-load, kernel + host shims)
 *     wasm/uya-agent.wasm  (build/wasm-probe/uya-full, real 17 MB agent)
 *     .nojekyll            (GitHub Pages: do not run Jekyll)
 *
 * The build NEVER generates the agent wasm (17 MB compile).  It only copies
 * build/wasm-probe/uya-full/agent.wasm; the Makefile target runs
 * tools/wasm-probe/uya-full/run.sh first when that file is missing.
 *
 * Optional page defaults come from the environment and are written to
 * config.js:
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
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WEB = path.join(REPO_ROOT, 'web');
const DEFAULT_DIST = path.join(WEB, 'dist');
const C6OS_WASM = process.env.PAGES_C6OS_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-load', 'c6os.wasm');
const AGENT_WASM = process.env.PAGES_AGENT_WASM ||
  path.join(REPO_ROOT, 'build', 'wasm-probe', 'uya-full', 'agent.wasm');

/* [source relative to web/, destination relative to dist/] */
const FILES = [
  ['index-tui.html', 'index.html'],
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

/* Page text files scanned for absolute URLs / CDN references.  The generated
 * config.js is included too, so a bad PAGES_* value cannot smuggle a CDN or a
 * root-relative asset reference into the deployed site. */
const TEXT_FILES = ['index.html', 'tui.js', 'config.js', 'host-worker.js',
  'net-worker.js', 'coi-serviceworker.js'];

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

  // Rebuild from scratch so a repeated `make wasm-pages` leaves exactly the
  // same tree (stale files from older builds cannot survive).
  await fsp.rm(dist, { recursive: true, force: true });
  await fsp.mkdir(dist, { recursive: true });

  for (const [src, dst] of FILES) {
    await copyFile(path.join(WEB, src), path.join(dist, dst), dst);
  }
  // Overwrite the committed empty shell with the build's public defaults.
  // Even with no PAGES_* environment this emits `{}` so the deployed page
  // always has a config.js (and never a key).
  const configText = configScript(defaults);
  const configPath = path.join(dist, 'config.js');
  await fsp.writeFile(configPath, configText);
  log('defaults: ' + summarizeDefaults(defaults));
  log('config.js (' + Buffer.byteLength(configText) + ' B)');

  await copyFile(C6OS_WASM, path.join(dist, 'wasm', 'c6os.wasm'), 'wasm/c6os.wasm');
  await copyFile(AGENT_WASM, path.join(dist, 'wasm', 'uya-agent.wasm'), 'wasm/uya-agent.wasm');

  // GitHub Pages runs Jekyll unless .nojekyll exists; Jekyll would otherwise
  // drop/transform files and is not needed for this fully static site.
  const nojekyll = path.join(dist, '.nojekyll');
  await fsp.writeFile(nojekyll, '');
  log('.nojekyll (0 B)');

  for (const rel of TEXT_FILES) await verifyText(dist, rel);

  const agent = await fsp.stat(path.join(dist, 'wasm', 'uya-agent.wasm'));
  const kernel = await fsp.stat(path.join(dist, 'wasm', 'c6os.wasm'));
  if (agent.size !== (await fsp.stat(AGENT_WASM)).size) {
    throw new Error('wasm/uya-agent.wasm size mismatch after copy');
  }
  if (kernel.size !== (await fsp.stat(C6OS_WASM)).size) {
    throw new Error('wasm/c6os.wasm size mismatch after copy');
  }

  if (!quiet) {
    log('dist: ' + path.relative(REPO_ROOT, dist));
    log('index.html + workers + vendored xterm + wasm/c6os.wasm (' +
      kernel.size + ' B) + wasm/uya-agent.wasm (' + agent.size + ' B)');
    log('all page references are relative; no CDN; .nojekyll present');
  }
  return {
    dist,
    defaults,
    files: FILES.map(([, dst]) => dst),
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