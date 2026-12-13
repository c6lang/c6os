#!/usr/bin/env node
/* Build the GitHub Pages site (web/dist) from web/x64-alpine.
 *
 * The source tree is already a complete static page: index.html + web/ page
 * modules + the xterm vendor copy + the prebuilt wasm binaries (plus the
 * gzip delivery copy of the uya-agent module) + ONE `/2` container,
 * `image/image-uya.c6img.gz`: the alpine:3.22 rootfs, its own lifted
 * /bin/busybox as a `kind:"image"` row and the prebuilt `uya-agent` as a
 * `kind:"program"` row.  This script only copies that tree, adds the .nojekyll
 * marker, and validates the result before the workflow force-pushes it to
 * gh-pages.  It NEVER rebuilds the wasm binaries or the container (they need
 * the Uya compiler, x64lang and docker) and never fetches them from the
 * network.
 *
 * ONE CONTAINER, SAME ORIGIN.  That single container is the whole image: the
 * page boots its `kind:"image"` row as the guest (no separate guest wasm
 * download) and `execve("/usr/local/bin/uya-agent")` swaps in the
 * `kind:"program"` row, so `uya-agent` in the shell is the real lifted agent.
 * It ships IN the Pages artifact, next to the page, and `rootfs-version.json`
 * names it by a relative `./image/...` path: same-origin fetches need no CORS
 * (a GitHub Release download URL answers without
 * `Access-Control-Allow-Origin`, measured 2026-12-08) and a relative URL keeps
 * working under the /<repo>/ project-page prefix.  The manifest is the page's
 * version key: a first visit downloads the container into OPFS, every later
 * one compares the `version` string and boots from disk.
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SRC = path.join(REPO_ROOT, 'web', 'x64-alpine');
const ALPINE = path.join(REPO_ROOT, 'web', 'alpine');
const ALPINE_IMAGE = path.join(ALPINE, 'image');
const ALPINE_LICENSES = path.join(ALPINE, 'licenses');
const DEFAULT_DIST = path.join(REPO_ROOT, 'web', 'dist');
const PUBLIC_RELAY_URL = 'https://relay.ersunfu.cn/public';

/* ---- page build id --------------------------------------------------------
 * GitHub Pages caches a same-named asset for ~10 minutes and every page module
 * has a fixed name, so a deploy that only changed web/page.js used to be
 * invisible to a tab that reloaded inside that window: index.html asked for the
 * same URL and the browser answered from the HTTP cache ("部署了但感觉都没有
 * 更新").  The fix is the ordinary one: put a version in the query string,
 * because the query string is a cache key.
 *
 * The version is a content hash of the page's own code (the list below), not a
 * hand-bumped integer.  Touching any of those files changes the id, which
 * changes index.html's module script URL and page.js's Worker URL, which is
 * exactly the cache-busting a deploy needs -- nobody has to remember to bump
 * anything before shipping.
 *
 * Only index.html is rewritten here.  web/page.js is staged byte-for-byte
 * (check-cursor-blink.mjs asserts that) and reads the same id out of its own
 * `?v=` URL at runtime instead; the layout module page.js imports statically is
 * versioned by the import map in index.html.
 *
 * The source tree keeps the literal placeholder `?v=dev`, so serving
 * web/x64-alpine/ directly (no build step) still works: a query string is not
 * part of a file name, so every static server hands back the same file. */
const VERSION_PLACEHOLDER = '?v=dev';
const VERSION_SOURCES = [
  'web/page.js',
  'web/worker.js',
  'web/supervisor.js',
  'web/tty-layout.mjs',
  'web/tty-host.mjs',
  'web/load-progress.mjs',
  'web/adapter.mjs',
  'web/vfs.mjs',
  'web/procfs.mjs',
  'web/image-firmware.mjs',
  'web/image-cache.mjs',
  'web/rootfs-cache.mjs',
  'web/hostdir-fs.mjs',
  'web/hostdir-executor.mjs',
  'web/hostdir-mount.mjs',
  'web/net-host.mjs',
  'web/net-bridge.mjs',
  'web/agent-cache.mjs',
  /* The arch layer (docs/c6os-arch.md): the Worker builds its host bindings
   * through web/c6os-arch-browser.mjs, which is the browser face of the shared
   * contract web/c6os-arch-contract.mjs.  Both ship next to worker.js: a
   * missing copy is a module-graph 404 inside the Worker (the page itself
   * would still load, which is exactly how this fails silently), so they are
   * staged AND hashed into the page build id. */
  'web/c6os-arch-contract.mjs',
  'web/c6os-arch-browser.mjs',
  /* The page GUI (docs/wasm-page-gui-wayland.md, milestone W3).  web/worker.js
   * imports BOTH modules statically (wayland-server.mjs for the transport-free
   * Wayland core, gui-layout.mjs for the shared frame/input rings), and a
   * Worker is a module graph: a missing copy is a 404 inside the Worker, which
   * kills the guest thread entirely -- not "no GUI", but no terminal either.
   * So they are staged AND hashed into the page build id, like the arch pair. */
  'web/wayland-server.mjs',
  'web/gui-layout.mjs',
];
/* Files whose staged text gets the id substituted into the placeholder. */
const VERSIONED_FILES = ['index.html'];

/* The exact URLs the two sides must agree on, checked in source and in dist. */
const PAGE_SCRIPT_URL = './web/page.js' + VERSION_PLACEHOLDER;
const LAYOUT_IMPORT_URL = './web/tty-layout.mjs' + VERSION_PLACEHOLDER;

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
  /* worker.js imports the rootfs distribution layer (version manifest + OPFS
   * container cache); a missing copy breaks the default boot's module graph. */
  ['web/rootfs-cache.mjs', 'web/rootfs-cache.mjs'],
  /* adapter.mjs/worker.js import the OPFS wasm-asset cache, so it must ship in
   * the same module graph or the page fails to load the agent module. */
  ['web/agent-cache.mjs', 'web/agent-cache.mjs'],
  ['web/procfs.mjs', 'web/procfs.mjs'],
  ['web/tty-host.mjs', 'web/tty-host.mjs'],
  ['web/net-host.mjs', 'web/net-host.mjs'],
  ['web/net-bridge.mjs', 'web/net-bridge.mjs'],
  ['web/net-worker.bundle.js', 'web/net-worker.bundle.js'],
  ['web/tty-layout.mjs', 'web/tty-layout.mjs'],
  /* Milestone W3's page GUI modules.  worker.js imports them by relative URL
   * (`./wayland-server.mjs` / `./gui-layout.mjs`), so they must sit next to the
   * staged worker.js: without them the Worker's module graph 404s and the boot
   * dies before the shell ever starts. */
  ['web/wayland-server.mjs', 'web/wayland-server.mjs'],
  ['web/gui-layout.mjs', 'web/gui-layout.mjs'],
  ['web/vendor/xterm/xterm.js', 'web/vendor/xterm/xterm.js'],
  ['web/vendor/xterm/xterm.css', 'web/vendor/xterm/xterm.css'],
  ['web/vendor/xterm/LICENSE', 'web/vendor/xterm/LICENSE'],
  ['web/vendor/xterm/VERSION', 'web/vendor/xterm/VERSION'],
  ['build/busybox-sh-uya.wasm', 'build/busybox-sh-uya.wasm'],
  ['build/uya-agent-tui.wasm.gz', 'build/uya-agent-tui.wasm.gz'],
  /* THE ROOTFS, AND THE ONLY CONTAINER THE DEPLOY CARRIES.  It ships in the
   * Pages artifact next to the page (the manifest names it by a relative
   * `./image/...` path, so the fetch is same-origin and needs no CORS), and it
   * is the whole image: the `kind:"image"` /bin/busybox row is the guest and
   * the `kind:"program"` /usr/local/bin/uya-agent row is what that shell
   * execve()s.  The older `image/image.c6img.gz` (rootfs-only, 9.0 MB) and
   * `image/image-agent.c6img.gz` (opt-in agent image, 14.9 MB) stay in the tree
   * as build inputs for this container and for the node suites, but neither is
   * staged any more: one container, one download, no opt-in variant to keep in
   * step. */
  ['rootfs-version.json', 'rootfs-version.json'],
  ['image/image-uya.c6img.gz', 'image/image-uya.c6img.gz'],
  ['c6os/build/wasm-load/c6os.wasm', 'c6os/build/wasm-load/c6os.wasm'],
  /* The arch layer (docs/c6os-arch.md §4.1).  web/worker.js imports
   * web/c6os-arch-browser.mjs, which builds this page's SAB tty / net bridge /
   * image VFS; web/c6os-arch-contract.mjs is the shared contract v1 module the
   * arch tools and the page graph resolve.  A missing copy is a 404 inside the
   * Worker's module graph, so both are staged here (and versioned above). */
  ['web/c6os-arch-contract.mjs', 'web/c6os-arch-contract.mjs'],
  ['web/c6os-arch-browser.mjs', 'web/c6os-arch-browser.mjs'],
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
  /* The Worker's GUI module graph (milestone W3): web/worker.js imports both
   * of these statically, so a deploy missing either one fails the Worker's
   * module graph -- the terminal dies with it, not just the windows. */
  'web/wayland-server.mjs',
  'web/gui-layout.mjs',
  'web/vendor/xterm/xterm.js',
  'build/busybox-sh-uya.wasm',
  'build/uya-agent-tui.wasm.gz',
  /* THE SINGLE CONTAINER: the rootfs + the image's own busybox row + the
   * lifted agent row.  Required and pinned (GZIP_ASSETS) because every default
   * boot downloads exactly this file; the rootfs-only `image/image.c6img.gz`
   * and the opt-in `image/image-agent.c6img.gz` are NOT in this list -- the
   * former is a build input for this container, the latter is superseded by
   * it, and staging either would put a second container in the deploy. */
  'image/image-uya.c6img.gz',
  /* The version manifest: the page reads it on EVERY boot (that is the whole
   * cache protocol -- compare `version`, download only when it moved), so it
   * must exist and be non-empty, and its content is gated below (format,
   * single slot, version, sha256, byte count, a same-origin URL this deploy
   * really carries). */
  'rootfs-version.json',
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

/* The one container the deploy carries, and the two rows that make it a
 * single-file firmware: `kind:"image"` /bin/busybox (the guest the page boots,
 * byte-identical to the alpine:3.22 image's own busybox) and `kind:"program"`
 * /usr/local/bin/uya-agent (what the shell's PATH resolves and what the
 * adapter's module store swaps in on execve()). */
const IMAGE_CONTAINER = 'image/image-uya.c6img.gz';
const IMAGE_CONTAINER_FORMAT = 'c6os-x64-alpine-image/2';
const IMAGE_ROW_PATH = '/bin/busybox';
const PROGRAM_ROW_PATH = '/usr/local/bin/uya-agent';
/* The argv the row was lifted with.  It is recorded in the container, and the
 * published file was produced with `--argv uya-agent,--version`; the same ELF
 * lifted without it is 4 B larger, so the flag is part of the artifact's
 * identity (see web/x64-alpine/README.md, "Build the single-file
 * container"). */
const PROGRAM_ROW_ARGV = ['uya-agent', '--version'];

/* Gzip delivery assets: the browser fetches these as ordinary files and
 * inflates them in JS (GitHub Pages has no content-encoding negotiation), so
 * the deploy gate must prove the magic, that each .gz inflates, and that the
 * expanded bytes match the expected size + sha256.  The uya-agent module is
 * gz-only: its 172.9 MB raw form exceeds GitHub's 100 MB per-file limit, so no
 * raw sibling exists (or is allowed) to compare against.  The container is
 * gz-only for the same reason: it inflates to 412,699,199 B (394 MiB). */
const GZIP_ASSETS = {
  'build/uya-agent-tui.wasm.gz': {
    minBytes: 1000000,
    expandedBytes: 172940902,
    expandedSha256: '5857692cb7732d476d92128a896abdd66f66bacbe10a04bd0619442ce5bf0067',
  },
  /* THE SINGLE-FILE CONTAINER, pinned byte-for-byte: 33,822,260 B gz inflating
   * to 412,699,199 B (ten rows: the apk row lifted 6x more).
   *  This is what the page downloads on a cold boot, so a
   * re-packed rootfs, a re-lifted module row or a truncated upload must fail
   * HERE instead of shipping bytes the manifest vouches for.  Re-baselining
   * means re-running web/x64-alpine/image/build-uya-image.mjs and
   * tools/x64-rootfs-publish.mjs, in that order, and updating this pin.
   * (The drop from 18,843,293 B is the rootfs no longer carrying a second copy
   * of every module's ELF: those rows are 0-byte file rows now; the later
   * growth is the /sbin/apk program row, ELF 69,648 B lifted with its
   * libcrypto/libz/libapk closure into a 105,085,157 B module.  +893,180 B over
   * 23,444,205 B is the /usr/bin/wl-demo program row: the Wayland demo client,
   * tests/linux/wl_demo.c built `gcc -static -Os` (745,704 B, no PT_INTERP,
   * .symtab kept) and lifted to 9,189,719 B.  +895,303 B over 24,337,385 B is
   * the same treatment for /usr/bin/wl-input-demo (746,104 B ELF -> 9,198,069 B
   * module), so the page runs either client with no query parameter.  The last
   * +8,819,965 B over 25,232,688 B was /usr/bin/git: git 2.49.1 built from
   * source with NO_CURL/NO_OPENSSL/NO_EXPAT/NO_REGEX/NO_GETTEXT/NO_TCLTK/
   * NO_PERL/NO_PYTHON and `strip --strip-all` (4,097,368 B ELF) lifted with
   * its musl+libz closure to 115,207,267 B -- so `git init/add/commit/log`
   * works in the guest, and `git clone https://…` does not.  That row was then
   * RE-LIFTED from the same ELF with the lifter's cold jump-table discovery and
   * the direct backend's multi-module fix: 110,870,549 B instead of 115,207,267 B
   * (row 10, offset unchanged because it is the last row).  The other nine
   * rows are byte-identical to the 393771cd container's: same offsets, same
   * tableBase, same module digests, and all 736 rootfs entries unchanged (the
   * blob is the same byte string, so every entry's window is too). */
  'image/image-uya.c6img.gz': {
    minBytes: 1000000,
    /* 行宽豁免：sha256/字节数常量是单个不可断的字面量。 */
    gzBytes: 33822260,
    gzSha256: 'eb6c3a2fc114f5d2eec8f69cc04264dd75acdeccba3b6da7dc798cae67763ebb',
    expandedBytes: 412699199,
    expandedSha256: 'ce9a560b3afacf9b1f9ef0c29a5f44169cf3caacc778be53ae5e8fa515c821f9',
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

/* The page's build id: a 12-hex-digit content hash of the page's own code.  The
 * file name goes into the hash with its bytes so that a rename or a reorder can
 * never collide with the previous id. */
async function pageBuildId() {
  const hash = createHash('sha256');
  for (const rel of VERSION_SOURCES) {
    hash.update(rel);
    hash.update('\0');
    hash.update(await fsp.readFile(path.join(SRC, rel)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

/* Substitute the placeholder in one staged text file.  Only the two URLs that
 * must carry the id are touched -- prose in the same file may well discuss
 * `?v=dev`, and rewriting that would make the deployed comment lie.  A URL
 * that lost its placeholder is a build bug, not a file to skip silently. */
const VERSIONED_URLS = [PAGE_SCRIPT_URL, LAYOUT_IMPORT_URL];
function applyBuildId(rel, text, id) {
  let out = text;
  for (const placeholder of VERSIONED_URLS) {
    if (!out.includes(placeholder)) {
      throw new Error(rel + ' does not contain ' + placeholder + ' to version');
    }
    out = out.split(placeholder).join(placeholder.replace(VERSION_PLACEHOLDER, '?v=' + id));
  }
  return out;
}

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

/* ---- the rootfs version manifest ----------------------------------------
 * `rootfs-version.json` is the page's version key: the Worker reads it on every
 * boot, compares its `version` string with the copy already in OPFS, and
 * downloads the container only when it moved.  It must parse, name a version,
 * pin the exact bytes it points at, list exactly ONE slot (the single-file
 * container), and give at least one URL the page can really fetch.
 *
 * The preferred URL form is a RELATIVE, same-origin path (`./image/...`): the
 * container ships in the same Pages artifact, so no CORS applies at all and the
 * manifest keeps working under the /<repo>/ prefix.  An absolute https URL is
 * accepted as a mirror only on a host that answers CORS -- measured 2026-12-08:
 * `github.com/.../releases/download/...` and `api.github.com/.../releases/
 * assets/<id>` carry no `Access-Control-Allow-Origin` on the final hop, while
 * raw.githubusercontent.com, the LFS media host, jsDelivr and any *.github.io
 * origin answer `*`.  A Release download URL is therefore refused outright by
 * both this gate and tools/x64-rootfs-publish.mjs. */
const ROOTFS_MANIFEST = 'rootfs-version.json';
const ROOTFS_MANIFEST_FORMAT = 'c6os-rootfs-distribution/1';
const ROOTFS_CORS_HOSTS = [
  'raw.githubusercontent.com',
  'media.githubusercontent.com',
  'objects.githubusercontent.com',
  'cdn.jsdelivr.net',
];

const RELEASE_DOWNLOAD_PATH = /^\/[^/]+\/[^/]+\/releases\/download\//;

function rootfsUrlVerdict(value) {
  /* A relative path is same-origin by construction: it needs no CORS
   * negotiation, and `..` is refused so a manifest can never describe bytes
   * outside the deployed tree. */
  if (typeof value === 'string' && value.startsWith('./')) {
    if (value.includes('..')) {
      return { ok: false, reason: 'escapes the page tree (..)', cors: false };
    }
    if (/[\s\x00-\x1f?#]/.test(value)) {
      return { ok: false, reason: 'is a same-origin path with a query, fragment'
        + ' or whitespace', cors: false };
    }
    return { ok: true, reason: '', cors: true, sameOrigin: true };
  }
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    return { ok: false, reason: 'is not an absolute URL or a ./ same-origin'
      + ' path', cors: false };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'is not https', cors: false };
  if (url.username || url.password) {
    return { ok: false, reason: 'carries credentials (a manifest is a public file)', cors: false };
  }
  if (url.search || url.hash) {
    return { ok: false, reason: 'carries a query/fragment: a signed URL is not a'
      + ' versioned address and expires', cors: false };
  }
  const host = url.hostname.toLowerCase();
  if (/^github\.com$/i.test(host) && RELEASE_DOWNLOAD_PATH.test(url.pathname)) {
    return {
      ok: false,
      reason: 'is a GitHub Release download URL, which answers without'
        + ' Access-Control-Allow-Origin (a browser cannot fetch it)',
      cors: false,
    };
  }
  const cors = ROOTFS_CORS_HOSTS.includes(host) || host.endsWith('.github.io');
  return { ok: true, reason: '', cors };
}

async function loadRootfsManifest(root) {
  const text = await fsp.readFile(path.join(root, ROOTFS_MANIFEST), 'utf8')
    .catch(() => null);
  if (text === null) throw new Error('missing ' + ROOTFS_MANIFEST + ': the page has no'
    + ' rootfs version manifest, so it cannot resolve the published container');
  if (Buffer.byteLength(text) > 64 * 1024) {
    throw new Error(ROOTFS_MANIFEST + ' is larger than 64 KiB; a version manifest is'
      + ' a few hundred bytes and the page fetches it on every boot');
  }
  assertNoSecrets(ROOTFS_MANIFEST, text);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(ROOTFS_MANIFEST + ' is not valid JSON: ' + err.message);
  }
  if (!doc || doc.format !== ROOTFS_MANIFEST_FORMAT) {
    throw new Error(ROOTFS_MANIFEST + ' format is ' + JSON.stringify(doc && doc.format)
      + ' (expected ' + ROOTFS_MANIFEST_FORMAT + ')');
  }
  if (!Array.isArray(doc.assets) || !doc.assets.length) {
    throw new Error(ROOTFS_MANIFEST + ' lists no assets[] entries');
  }
  /* ONE slot, on purpose.  The single container IS the rootfs and the agent, so
   * a second slot would mean a second container in the deploy (the opt-in
   * `image-agent` arrangement this round removed) and a page that can boot
   * something the pin below never measured. */
  if (doc.assets.length !== 1) {
    throw new Error(ROOTFS_MANIFEST + ' lists ' + doc.assets.length
      + ' assets; the single-file container is exactly one slot (default)');
  }
  const slots = new Map();
  for (const asset of doc.assets) {
    if (!asset || typeof asset.slot !== 'string' || slots.has(asset.slot)) {
      throw new Error(ROOTFS_MANIFEST + ' has a missing or duplicate asset slot');
    }
    if (typeof asset.version !== 'string' || !asset.version.length || asset.version.length > 64) {
      throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' has no usable version string');
    }
    if (!/^[0-9a-f]{64}$/.test(String(asset.sha256))) {
      throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' has no sha256 (64 lowercase hex)');
    }
    /* The container digest ships as TWO 32-hex keys: one 64-hex key is an
     * 89-codepoint line in rootfs-version.json and JSON cannot carry a
     * width-exemption comment.  Join them here so checkRootfsManifest below
     * still compares one field, and refuse a half or a single-key manifest
     * the way the page does (web/x64-alpine/web/rootfs-cache.mjs). */
    if (asset.containerSha256 !== undefined) {
      throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' carries one'
        + ' containerSha256; split it into containerSha256Head +'
        + ' containerSha256Tail (32 hex each)');
    }
    if (asset.containerSha256Head !== undefined
      || asset.containerSha256Tail !== undefined) {
      const head = String(asset.containerSha256Head);
      const tail = String(asset.containerSha256Tail);
      if (!/^[0-9a-f]{32}$/.test(head) || !/^[0-9a-f]{32}$/.test(tail)) {
        throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' has a'
          + ' malformed containerSha256Head/Tail (32 lowercase hex each)');
      }
      asset.containerSha256 = head + tail;
    }
    if (!Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
      throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' has no positive byte count');
    }
    const urls = Array.isArray(asset.urls) ? asset.urls : [];
    if (!urls.length) throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' lists no URL');
    let cors = 0;
    for (const url of urls) {
      const verdict = rootfsUrlVerdict(url);
      if (!verdict.ok) {
        throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' url ' + url + ' '
          + verdict.reason);
      }
      if (verdict.cors) cors += 1;
    }
    if (!cors) {
      throw new Error(ROOTFS_MANIFEST + ' slot ' + asset.slot + ' lists no CORS-readable URL:'
        + ' the page could not fetch any of ' + urls.join(', ') + ' from a browser');
    }
    slots.set(asset.slot, asset);
  }
  if (!slots.has('default')) {
    throw new Error(ROOTFS_MANIFEST + ' has no "default" slot: index.html points the'
      + ' boot at slot "default" (PAGE.rootfsSlot)');
  }
  return { doc, slots, text };
}

/* The manifest must describe the container in THIS tree.  That cross-check is
 * what replaces the old GZIP_ASSETS pin: a regenerated rootfs moves the sha, and
 * a manifest that was not re-published fails the deploy instead of shipping a
 * version string that points at stale bytes.  With the container staged, the
 * manifest's URL is also checked against the file it will actually resolve to:
 * a relative path that names anything but the shipped container (or nothing at
 * all) would 404 on the deployed site. */
function checkRootfsManifest(manifest, measured) {
  const asset = manifest.slots.get('default');
  for (const [field, want, got] of [
    ['sha256', asset.sha256, measured.gzSha256],
    ['bytes', asset.bytes, measured.gzBytes],
    ['containerSha256', asset.containerSha256, measured.containerSha256],
    ['containerBytes', asset.containerBytes, measured.containerBytes],
  ]) {
    if (want === undefined) continue;
    if (want !== got) {
      throw new Error('rootfs-version.json slot default ' + field + ' is ' + got
        + ' but web/x64-alpine/' + IMAGE_CONTAINER + ' is ' + want
        + ': re-publish the manifest (tools/x64-rootfs-publish.mjs) or restore the file');
    }
  }
  if (asset.format && asset.format !== measured.format) {
    throw new Error('rootfs-version.json slot default format is ' + asset.format
      + ' but the container is ' + measured.format);
  }
  /* The manifest names the image REFERENCE ("alpine:3.22-uya"); the container
   * may record a longer provenance string that starts with it, because that
   * string is baked into the bytes and cannot be shortened afterwards. */
  const sourceOk = measured.source === asset.source
    || measured.source.startsWith(asset.source + ' ');
  if (asset.source && !sourceOk) {
    throw new Error(ROOTFS_MANIFEST + ' slot default source is ' + asset.source
      + ' but the container records ' + measured.source);
  }
  /* The URL the page will fetch must BE the file this deploy carries.  A
   * relative path is resolved against the manifest's own directory, so
   * './image/image-uya.c6img.gz' at the Pages root is exactly the staged copy;
   * anything else (a stale name, another container, an external host) would
   * download bytes the pin above did not measure. */
  if (!(asset.urls || []).includes('./' + IMAGE_CONTAINER)) {
    throw new Error(ROOTFS_MANIFEST + ' slot default urls '
      + JSON.stringify(asset.urls) + ' do not include ./' + IMAGE_CONTAINER
      + ': the manifest must name the container this deploy stages');
  }
  return asset;
}

/* THE SINGLE-FILE FIRMWARE.  A `/2` container is rootfs + installed wasm
 * modules, and this deploy ships exactly one of them.  What must hold:
 *
 *   - format `c6os-x64-alpine-image/2`: a `/1` container carries no module
 *     table, so the boot would need a separate guest wasm (the arrangement this
 *     round removed);
 *   - a `kind:"image"` row at /bin/busybox that really carries a wasm module:
 *     `firmwareGuestModule()` in the page boots that row as the guest, so a
 *     missing or truncated row means the page cannot boot at all;
 *   - a `kind:"program"` row at /usr/local/bin/uya-agent carrying the argv it
 *     was lifted with: the shell execve()s that path and the adapter's module
 *     store swaps this row in, so without it `uya-agent` is a dead path;
 *   - `source`: the docker image reference (never the build machine's
 *     directory), which is what the manifest's `source` is compared against.
 *
 * Returns the measured facts the manifest gate and the log need. */
function checkShippedContainer(parsed) {
  const manifest = parsed.manifest;
  const rows = Array.isArray(manifest.modules) ? manifest.modules : [];
  if (manifest.format !== IMAGE_CONTAINER_FORMAT) {
    throw new Error(IMAGE_CONTAINER + ' format is '
      + JSON.stringify(manifest.format) + ' (expected ' + IMAGE_CONTAINER_FORMAT
      + ': a /1 container has no module table, so the boot would need a'
      + ' separate guest wasm)');
  }
  const source = manifest.source;
  if (typeof source !== 'string' || source.length === 0) {
    throw new Error(IMAGE_CONTAINER + ' manifest.source is empty: it must'
      + ' record the docker image reference (e.g. "alpine:3.22-uya"), not be'
      + ' blank');
  }
  if (source.startsWith('/') || source.startsWith('file:')) {
    throw new Error(IMAGE_CONTAINER + ' manifest.source is a local path ('
      + JSON.stringify(source) + '): it must be the image reference, not the'
      + " build machine's directory");
  }
  const imageRow = rows.find((row) => row && row.kind === 'image');
  if (!imageRow) {
    throw new Error(IMAGE_CONTAINER + ' has no kind:"image" row: the boot would'
      + ' fall back to the bundled busybox-sh-uya.wasm');
  }
  if (imageRow.path !== IMAGE_ROW_PATH) {
    throw new Error(IMAGE_CONTAINER + ' image row is '
      + JSON.stringify(imageRow.path) + ', expected ' + IMAGE_ROW_PATH);
  }
  const imageBytes = parsed.modules && parsed.modules.get(imageRow.path);
  if (!imageBytes || !imageBytes.byteLength) {
    throw new Error(IMAGE_CONTAINER + ' carries no bytes for its image row '
      + imageRow.path);
  }
  if (imageBytes.subarray(0, 4).toString('hex') !== '0061736d') {
    const magic = imageBytes.subarray(0, 4).toString('hex');
    throw new Error(IMAGE_CONTAINER + ' image row ' + imageRow.path
      + ' is not a wasm module (magic 0x' + magic + ')');
  }
  if (imageBytes.byteLength < 100000) {
    throw new Error(IMAGE_CONTAINER + ' image row ' + imageRow.path
      + ' is truncated (' + imageBytes.byteLength + ' B)');
  }
  if (Number(imageRow.bytes) !== imageBytes.byteLength) {
    throw new Error(IMAGE_CONTAINER + ' image row says ' + imageRow.bytes
      + ' B but the module table carries ' + imageBytes.byteLength + ' B');
  }
  checkRowDigests(imageRow, imageRow.path);
  const programRow = rows.find((row) => row && row.kind === 'program'
    && row.path === PROGRAM_ROW_PATH);
  if (!programRow) {
    throw new Error(IMAGE_CONTAINER + ' has no kind:"program" row at '
      + PROGRAM_ROW_PATH + ' (rows: '
      + rows.map((row) => row && row.kind + ' ' + row.path).join(', ')
      + '): the single container IS the agent image, that is its whole point');
  }
  const programBytes = parsed.modules && parsed.modules.get(programRow.path);
  if (!programBytes || programBytes.byteLength < 1000000) {
    throw new Error(IMAGE_CONTAINER + ' program row ' + PROGRAM_ROW_PATH
      + ' carries ' + (programBytes ? programBytes.byteLength : 0) + ' B: the'
      + ' lifted agent is ~98 MB and a truncated row boots a dead `uya-agent`');
  }
  if (programBytes.subarray(0, 4).toString('hex') !== '0061736d') {
    throw new Error(IMAGE_CONTAINER + ' program row ' + PROGRAM_ROW_PATH
      + ' is not a wasm module');
  }
  if (Number(programRow.bytes) !== programBytes.byteLength) {
    throw new Error(IMAGE_CONTAINER + ' program row says ' + programRow.bytes
      + ' B but the module table carries ' + programBytes.byteLength + ' B');
  }
  checkRowDigests(programRow, PROGRAM_ROW_PATH);
  /* The argv the row was lifted with is part of the artifact's identity: the
   * same ELF lifted without `--argv` is a different wasm (98,920,570 vs
   * 98,920,563 B), so a re-lift that dropped the flag must not ship. */
  if (JSON.stringify(programRow.argv) !== JSON.stringify(PROGRAM_ROW_ARGV)) {
    throw new Error(IMAGE_CONTAINER + ' program row argv is '
      + JSON.stringify(programRow.argv) + ', expected '
      + JSON.stringify(PROGRAM_ROW_ARGV) + ': rebuild the container with'
      + ' --argv ' + PROGRAM_ROW_ARGV.join(','));
  }
  return {
    format: manifest.format,
    source,
    imageBytes: imageBytes.byteLength,
    programBytes: programBytes.byteLength,
    argv: programRow.argv.slice(),
  };
}

/* Both module rows declare the wasm sha256 and the sha256 of the native ELF
 * they were lifted from; the page's own reader trusts them, so a malformed
 * digest is a broken artifact, not a cosmetic defect. */
function checkRowDigests(row, path) {
  for (const label of ['sha256', 'elfSha256']) {
    const value = String(row[label]);
    if (!/^[0-9a-f]{64}$/.test(value)) {
      throw new Error(IMAGE_CONTAINER + ' row ' + path + ' has no valid '
        + label + ' (got ' + JSON.stringify(row[label]) + ')');
    }
  }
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

  /* The build id is only useful if the source really carries the placeholders,
   * so prove that here, before a single byte is staged: a deploy that lost one
   * of them would silently go back to "same URL, cached bytes". */
  const sourceHtml = await readText(SRC, 'index.html');
  const pageScripts = sourceHtml.split(PAGE_SCRIPT_URL).length - 1;
  if (pageScripts !== 1) {
    throw new Error('web/x64-alpine/index.html must load ' + PAGE_SCRIPT_URL +
      ' exactly once (found ' + pageScripts + '); that query string is the page cache key');
  }
  if (!sourceHtml.includes(LAYOUT_IMPORT_URL)) {
    throw new Error('web/x64-alpine/index.html must map the static layout import to ' +
      LAYOUT_IMPORT_URL + ' in its import map (page and Worker SAB layout must match)');
  }
  if (!(await readText(SRC, 'web/page.js')).includes("searchParams.get('v')")) {
    throw new Error("web/x64-alpine/web/page.js must read its build id from its own " +
      "?v= URL (searchParams.get('v')): that is what its Worker URL is versioned with");
  }
  const buildId = await pageBuildId();
  const fullImage = await loadFullImage();
  const fullConfig = makeFullConfig(process.env);

  /* THE SINGLE-FILE FIRMWARE.  Validated with the very parser the page ships,
   * so a broken container fails THIS deploy instead of every browser that
   * loads the page; checkShippedContainer() lists what has to hold. */
  const { parseFirmwareContainerAny } = await import(
    pathToFileURL(path.join(SRC, 'web', 'image-firmware.mjs')).href);
  const imageContainerGz = await fsp.readFile(path.join(SRC, IMAGE_CONTAINER));
  let imageContainer;
  try {
    imageContainer = parseFirmwareContainerAny(gunzipSync(imageContainerGz));
  } catch (err) {
    const detail = (err && (err.code ? err.code + ': ' : '') + err.message)
      || err;
    throw new Error(IMAGE_CONTAINER + ' does not parse as a firmware'
      + ' container: ' + detail);
  }
  const shipped = checkShippedContainer(imageContainer);

  /* THE VERSION MANIFEST GATE.  The page reads this on every boot and downloads
   * the container only when `version` moved, so the manifest and the staged
   * bytes must agree: (a) it parses with its own format, (b) it lists exactly
   * one slot with a version plus sha256/byte count, (c) its URL resolves to the
   * container THIS deploy carries, and (d) it describes THIS container -- so
   * a regenerated rootfs, a stale manifest, an expired signed URL or a
   * hand-edited version string all fail the deploy instead of shipping a page
   * that downloads the wrong (or no) image. */
  const rootfsManifest = await loadRootfsManifest(SRC);
  const rootfsAsset = checkRootfsManifest(rootfsManifest, {
    gzBytes: imageContainerGz.length,
    gzSha256: sha256(imageContainerGz),
    containerBytes: imageContainer.meta.totalBytes,
    containerSha256: sha256(gunzipSync(imageContainerGz)),
    format: shipped.format,
    source: shipped.source,
  });
  if (!quiet) {
    log('rootfs container: ' + IMAGE_CONTAINER + ' ' + imageContainerGz.length +
      ' B gz, ' + shipped.imageBytes + ' B busybox row + ' +
      shipped.programBytes + ' B agent row, version ' + rootfsAsset.version);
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
    if (spec.gzBytes !== undefined && gz.length !== spec.gzBytes) {
      throw new Error(rel + ' is ' + gz.length + ' B gz; expected ' + spec.gzBytes +
        ' B (the published file is pinned byte-for-byte)');
    }
    if (spec.gzSha256 !== undefined) {
      const gotGzSha = sha256(gz);
      if (gotGzSha !== spec.gzSha256) {
        throw new Error(rel + ' has gz sha256 ' + gotGzSha + '; expected ' + spec.gzSha256);
      }
    }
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

  /* Stamp the build id into the staged document.  index.html is the only page
   * file whose text changes: page.js stays byte-identical to its source and
   * reads the same id from its own ?v= URL at runtime. */
  log('page build id: ' + buildId + ' (sha256 of ' + VERSION_SOURCES.length +
    ' page modules; index.html versioned, page.js reads it from its own module URL)');
  for (const rel of VERSIONED_FILES) {
    const file = path.join(dist, rel);
    const before = await fsp.readFile(file, 'utf8');
    const after = applyBuildId(rel, before, buildId);
    await fsp.writeFile(file, after);
    total += Buffer.byteLength(after) - Buffer.byteLength(before);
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
  /* EXACTLY ONE CONTAINER may be staged.  The rootfs-only `image.c6img.gz` is a
   * build input for the shipped one and the opt-in `image-agent.c6img.gz` is
   * superseded by it (the single container installs the agent itself), so
   * staging either would put a second container in the Pages artifact -- two
   * files claiming to be "the image", one of them unverified.  The /1
   * manifest+blob pair is banned for the older reason: the /2 container
   * replaces it. */
  for (const banned of [
    'image/image.c6img.gz',
    'image/image-agent.c6img.gz',
    'image/image.bin',
    'image/manifest.json',
  ]) {
    const st = await fsp.stat(path.join(dist, banned)).catch(() => null);
    if (st) {
      throw new Error('built dist stages ' + banned + ': the deploy carries'
        + ' exactly one container, ' + IMAGE_CONTAINER + ' (named by '
        + ROOTFS_MANIFEST + ')');
    }
  }
  /* The staged manifest must be byte-identical to the source one: the deploy
   * gate's numbers are the page's numbers, and a build-time rewrite would make
   * the two disagree. */
  const stagedManifest = await fsp.readFile(path.join(dist, ROOTFS_MANIFEST));
  const sourceManifest = await fsp.readFile(path.join(SRC, ROOTFS_MANIFEST));
  if (sha256(stagedManifest) !== sha256(sourceManifest)) {
    throw new Error('staged ' + ROOTFS_MANIFEST + ' differs from the source manifest;'
      + ' the build must not rewrite it');
  }
  /* The manifest's same-origin URL must resolve to the staged copy, byte for
   * byte: that path is exactly what a cold visitor downloads, so a manifest
   * that names a moved or renamed container would 404 on the deployed site
   * while every other gate stayed green. */
  for (const url of rootfsAsset.urls) {
    if (!String(url).startsWith('./')) continue;
    const staged = path.join(dist, String(url).slice(2));
    const st = await fsp.stat(staged).catch(() => null);
    if (!st || !st.isFile()) {
      throw new Error(ROOTFS_MANIFEST + ' names ' + url + ' but the deploy'
        + ' does not stage that file');
    }
    const bytes = await fsp.readFile(staged);
    const wrongBytes = bytes.length !== rootfsAsset.bytes;
    if (wrongBytes || sha256(bytes) !== rootfsAsset.sha256) {
      throw new Error('staged ' + url + ' does not match ' + ROOTFS_MANIFEST
        + ' (byte count or sha256 differs): re-publish the manifest');
    }
  }

  /* The deployed document must carry the id, the placeholder URLs must be gone,
   * and every URL that has to stay in step must carry the same id. */
  const stagedHtml = await fsp.readFile(path.join(dist, 'index.html'), 'utf8');
  for (const placeholder of VERSIONED_URLS) {
    if (stagedHtml.includes(placeholder)) {
      throw new Error('staged index.html still contains the unversioned ' + placeholder);
    }
  }
  const expectedPageUrl = './web/page.js?v=' + buildId;
  if (stagedHtml.split(expectedPageUrl).length - 1 !== 1) {
    throw new Error('staged index.html must load ' + expectedPageUrl + ' exactly once');
  }
  const expectedLayoutUrl = './web/tty-layout.mjs?v=' + buildId;
  if (!stagedHtml.includes(expectedLayoutUrl)) {
    throw new Error('staged index.html must map the layout import to ' + expectedLayoutUrl);
  }
  if (!/id="build"/.test(stagedHtml) || !/id="boot-build"/.test(stagedHtml)) {
    throw new Error('staged index.html has no #build/#boot-build element to show the build id');
  }
  /* page.js is staged byte-for-byte and derives the id from its own URL; a
   * difference here would mean two sources of truth for the build. */
  const sourcePageBytes = await fsp.readFile(path.join(SRC, 'web', 'page.js'));
  const stagedPageBytes = await fsp.readFile(path.join(dist, 'web', 'page.js'));
  if (sha256(sourcePageBytes) !== sha256(stagedPageBytes)) {
    throw new Error('staged web/page.js is not byte-identical to its source ' +
      '(it must read the build id from its own ?v= URL, not carry one)');
  }
  if (!sourcePageBytes.toString('utf8').includes("searchParams.get('v')")) {
    throw new Error('staged web/page.js does not read its build id from its own ?v= URL');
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
  log('single-file firmware: ' + IMAGE_CONTAINER + ' '
    + imageContainerGz.length + ' B gz -> ' + imageContainer.meta.totalBytes
    + ' B container, ' + shipped.format + ', ' + imageContainer.meta.entries
    + ' entries, ' + imageContainer.meta.modules + ' module rows '
    + imageContainer.meta.moduleBytes + ' B of .c6wasm');
  log('  rows: image ' + IMAGE_ROW_PATH + ' ' + shipped.imageBytes + ' B,'
    + ' program ' + PROGRAM_ROW_PATH + ' ' + shipped.programBytes + ' B, argv '
    + JSON.stringify(shipped.argv) + '; image '
    + JSON.stringify(shipped.source));
  log('rootfs version: ' + ROOTFS_MANIFEST + ' slot default '
    + rootfsAsset.version + ' -> ' + rootfsAsset.bytes + ' B gz (sha256 '
    + String(rootfsAsset.sha256).slice(0, 16) + '…); the container IS staged:'
    + ' a cold boot downloads it once, OPFS serves every later one');
  log('  download urls: ' + rootfsAsset.urls.map((url) => {
    const verdict = rootfsUrlVerdict(url);
    return url + (verdict.sameOrigin ? ' [same origin: no CORS needed]'
      : verdict.cors ? ' [CORS ok]' : ' [no CORS header: CLI/CI mirror only]');
  }).join(', '));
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
