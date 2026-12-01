#!/usr/bin/env node
/*
 * Live GitHub Pages acceptance for the wasm Alpine BusyBox TTY.
 *
 *   node tools/wasm-browser/check-pages-alpine-live.mjs
 *   PAGES_URL=https://c6lang.github.io/c6os/ \
 *     node tools/wasm-browser/check-pages-alpine-live.mjs
 *
 * Unlike check-pages-alpine.mjs (static dist layout) and
 * tools/wasm-alpine-pages/browser/check-browser-tty.mjs (local COOP/COEP
 * server), this script talks to the deployed site and proves:
 *
 *   1. the live document is the Alpine TTY page: its <title> contains
 *      "Alpine", it loads alpine-page.js (not the legacy tui.js), it has a
 *      visible ./agent.html "uya-agent TUI" link, and the published image.json
 *      + image/bin/busybox + image/usr/bin/apk + image/usr/bin/curl +
 *      repo/wasm wasm package match their sha256;
 *   2. a fresh headless Chromium with the network cache disabled reaches the
 *      page, coi-serviceworker.js registers itself, the page reloads and the
 *      document becomes crossOriginIsolated === true (GitHub Pages cannot send
 *      COOP/COEP itself);
 *   3. the page starts the live alpine-worker.bundle.js as a DedicatedWorker,
 *      which downloads the real image and runs the real wasm ash; its BusyBox
 *      banner and cwd prompt "/home/user #" arrive through the SAB output
 *      ring;
 *   4. `echo ALPINE-WASM-OK` typed through window.__ALPINE.type() is echoed on
 *      the page's terminal screen (screenText()/localEchoText()) while the
 *      guest transcript (termText()) still carries an independent, exact
 *      ALPINE-WASM-OK output line and never the echoed command line;
 *   5. `help` is page-local UI: screenText() shows "[help]", the real 48
 *      BusyBox applets (including the built-in wget/ifconfig/ping), the
 *      /usr/bin/curl wget-compatible subset, /usr/bin/apk, /repo/wasm, Tab
 *      completion, colored ls and the "official x86_64 packages are not
 *      usable" note, while termText() contains no "[help]" at all; `ls /bin`
 *      still returns busybox from the real guest; `ifconfig lo` reports the
 *      guest 127.0.0.1 loopback only;
 *   6. `ls /` lists the image roots, the initial prompt is `/home/user #`,
 *      `cd /home` then `pwd` prints `/home` with prompt `/home #` and no
 *      can't-cd/RuntimeError/trap line, and `ls /home` still works;
 *   7. the integrated apk lifecycle runs online: `apk --version`,
 *      `apk add --root / --allow-untrusted --repository /repo/wasm hello`
 *      prints "Installing hello (1.0-r0)", `hello` prints
 *      "hello from wasm apk", `apk info` lists hello, and `apk del hello`
 *      prints "Purging hello (1.0-r0)";
 *   8. the deployed config.js is the build-generated defaults script: it
 *      parses to a __B3_DEFAULTS__ object whose public relayUrl is set, it
 *      carries no key/token field, and the live net bridge reports that
 *      relay (the page normalizes https:// to wss://) so
 *      status.netBridge.relay starts with wss://relay.ersunfu.cn/public;
 *   9. real external networking through that public relay: the guest runs
 *      `wget -T 30 -q -O - https://example.com/`, the guest transcript gets
 *      the real "Example Domain" body, the shell prompt returns, and the
 *      transcript has no bad-address / can't-connect / connection-refused
 *      line for that command; `curl -sS https://example.com/` (the generated
 *      wget-compatible front end) fetches the same real body; `ping -c 1
 *      127.0.0.1` either prints a real RTT and prompt, or is reported as a
 *      SKIP with the relay /icmp-unavailable reason (never a fake RTT).
 *  10. public-page qq.com reachability through that same real relay: the guest
 *      runs `wget -T 30 -q -O /dev/null https://qq.com/ ; echo QQ-RC=$?`, the
 *      transcript gets the exact output line `QQ-RC=0`, the ash prompt
 *      returns, and the fresh transcript carries no "Host is unreachable",
 *      "can't connect", 503 or relay connection-limit symptom (the reported
 *      public-page regression);
 *  11. the unbounded `ping 127.0.0.1` (no -c) Ctrl+C regression runs through
 *      that same public relay ICMP path: the guest keeps pinging until one
 *      real Ctrl+C byte is sent with window.__ALPINE.type('\x03') (never a
 *      CDP key shortcut), the ash prompt returns within 10 s, the
 *      "recvfrom: Resource temporarily unavailable" flood stops growing and
 *      guestOutBytes stops growing across two settle samples, and
 *      `echo PUBLIC-PING-ALIVE` still executes with its exact guest output
 *      line;
 *
 * Every assertion comes from the live deployment or the real guest's output;
 * there is no static fallback text.  The first visit can take a moment to
 * register the service worker, so the isolation wait is 120 s, followed by one
 * cache-bypassing reload and a shorter second wait if needed.
 *
 * Success ends with exactly:  PASS: live GitHub Pages Alpine TTY
 * Failure prints CDP errors, page console output, Worker errors, the
 * screenText() tail (including the local command line echo), the
 * localEchoText() tail and the guest transcript tail, then exits 1.
 *
 * Env:
 *   PAGES_URL=...                  default https://c6lang.github.io/c6os/
 *   CHROMIUM=/usr/bin/chromium
 *   PAGES_RELOAD_TIMEOUT_MS=120000 first service-worker/reload budget
 *   PAGES_RELOAD_RETRY_MS=60000    second budget after one cache-less reload
 *   PAGES_PROMPT_TIMEOUT_MS=120000 wait for banner + prompt
 *   PAGES_COMMAND_TIMEOUT_MS=30000 wait for each guest command
 *   PAGES_NET_BRIDGE_TIMEOUT_MS=30000 wait for the config.js relay bridge
 *   PAGES_EXTERNAL_WGET_TIMEOUT_MS=90000 real external https://example.com/
 *   PAGES_LIVE_FETCH_TIMEOUT_MS=45000  each plain HTTP asset fetch
 *   PAGES_EXPECTED_RELAY=wss://relay.ersunfu.cn/public
 *                                  effective relay the live page must report
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const EXPECTED_ECHO = 'ALPINE-WASM-OK';
const BANNER_RE = /BusyBox v\d+\.\d+\.\d+/;
const PROMPT_RE = /^(?:\/|~)[^\n]* #\s*$/m;
const INITIAL_PROMPT = '/home/user #';
const CDP_COMMAND_TIMEOUT_MS = 30000;
const EXPECTED_APPLET_COUNT = 48;
const EXPECTED_ASSET_VERSION = '13';
const APK_VERSION = 'apk-tools 2.14.13-r0, compiled for wasm32.';
const APK_ADD_COMMAND =
  'apk add --root / --allow-untrusted --repository /repo/wasm hello';
const APK_INSTALL_RE = /\(1\/1\) Installing hello \(1\.0-r0\)/;
const APK_PURGE_RE = /\(1\/1\) Purging hello \(1\.0-r0\)/;
const HELLO_LINE = 'hello from wasm apk';

/*
 * The deployment is expected to preset the public relay in its build-time
 * config.js (PAGES_RELAY_URL=https://relay.ersunfu.cn/public in
 * .github/workflows/pages.yml).  The page normalizes https:// to wss:// and
 * the net worker appends /connect?host=...&port=... per connection, so the
 * effective relay reported by status.netBridge.relay must start with this
 * public prefix.  This is a literal public URL, never a secret.
 */
const EXPECTED_PUBLIC_RELAY = String(
  process.env.PAGES_EXPECTED_RELAY || 'wss://relay.ersunfu.cn/public'
).trim().replace(/\/+$/, '');
const EXTERNAL_WGET_COMMAND =
  'wget -T 30 -q -O - https://example.com/';
const EXTERNAL_CURL_COMMAND =
  'curl -sS https://example.com/';
const PING_COMMAND = 'ping -c 1 127.0.0.1';
/*
 * Unbounded ping: no -c, so only a real terminal interrupt stops it.  The
 * public relay's real /icmp path is used; nothing here fakes an RTT or adds a
 * test-only echo endpoint.
 */
const UNBOUNDED_PING_COMMAND = 'ping 127.0.0.1';
const PING_BANNER_RE = /PING 127\.0\.0\.1\b/;
const PING_RTT_RE = /\btime[=<]\s*\d+(?:\.\d+)?\s*ms/i;
const PING_FLOOD_RE = /ping:\s*recvfrom:.*Resource temporarily unavailable/;
const PING_SETTLE_MS = 1500;
/* The prompt must come back within 10 s of the Ctrl+C byte. */
const CTRL_C_PROMPT_TIMEOUT_MS = 10000;
const PUBLIC_PING_ALIVE = 'PUBLIC-PING-ALIVE';
const EXAMPLE_DOMAIN_MARKER = 'Example Domain';
const WGET_FAILURE_RE = /\bbad address\b|can't connect|connection refused/i;
/*
 * Public-page qq.com regression.  The reported failure was the relay nginx
 * answering 503 because `limit_conn uya_relay_conn 2` was exhausted, which the
 * guest surfaced as "wget: can't connect to remote host (...) : Host is
 * unreachable".  The request below must really go through /public/connect and
 * real TLS to qq.com; only the guest's own exit status and the absence of
 * those symptoms are asserted (nothing is echoed locally or faked).
 */
const QQ_COMMAND =
  'wget -T 30 -q -O /dev/null https://qq.com/ ; echo QQ-RC=$?';
const QQ_RC_OK = 'QQ-RC=0';
const QQ_FAILURE_RE =
  /Host is unreachable|can't connect|connection refused|connection reset|limit_conn|uya_relay_conn|\b503\b/i;
const ICMP_UNAVAILABLE_RE =
  /ICMP|icmp|not available|unavailable|not supported|not permitted|operation not permitted|permission denied|unreachable|network is down|no route|no reply|0 (?:packets? )?received|packet loss|timed? ?out|can't|error/i;
const IF_CONFIG_LO_RE = /127\.0\.0\.1/;
/* config.js must never carry API keys/tokens, whatever the field name. */
const SECRET_CONFIG_KEY_RE =
  /^(?:api[-_]?key|key|token|access[-_]?token|secret|client[-_]?secret|password|passwd|authorization)$/i;
const SECRET_QUERY_RE =
  /[?&](?:api[-_]?key|key|token|access[-_]?token|secret|password|passwd|authorization)=/i;

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function normalizePagesUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch (error) {
    throw new Error('PAGES_URL is not a valid URL: ' + raw);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('PAGES_URL must be http(s), got ' + url.protocol);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

const PAGES_URL = normalizePagesUrl(
  process.env.PAGES_URL || 'https://c6lang.github.io/c6os/'
);
const RELOAD_TIMEOUT_MS = envInt('PAGES_RELOAD_TIMEOUT_MS', 120000);
const RELOAD_RETRY_MS = envInt('PAGES_RELOAD_RETRY_MS', 60000);
const PROMPT_TIMEOUT_MS = envInt('PAGES_PROMPT_TIMEOUT_MS', 120000);
const COMMAND_TIMEOUT_MS = envInt('PAGES_COMMAND_TIMEOUT_MS', 30000);
const NET_BRIDGE_TIMEOUT_MS = envInt('PAGES_NET_BRIDGE_TIMEOUT_MS', 30000);
const EXTERNAL_WGET_TIMEOUT_MS =
  envInt('PAGES_EXTERNAL_WGET_TIMEOUT_MS', 90000);
const LIVE_FETCH_TIMEOUT_MS = envInt('PAGES_LIVE_FETCH_TIMEOUT_MS', 45000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[pages-live]', ...args);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const hasWasmMagic = (buffer) => buffer.length >= 4 &&
  buffer[0] === 0x00 && buffer[1] === 0x61 && buffer[2] === 0x73 &&
  buffer[3] === 0x6d;
const isGzip = (buffer) => buffer.length >= 2 &&
  buffer[0] === 0x1f && buffer[1] === 0x8b;

function truncate(text, max) {
  const value = String(text == null ? '' : text);
  return value.length > max
    ? value.slice(0, max) + '\n... <' + (value.length - max) + ' chars>'
    : value;
}

/*
 * The guest really colors its output (TERM=xterm-256color, LS_COLORS set and
 * stdout is a tty), so the raw transcript carries sequences such as
 * "\x1b[1;32mbusybox\x1b[m".  Line-level comparisons are written against the
 * visible text, and a `\b` word boundary cannot match between the "m" that
 * terminates an SGR sequence and the entry's first letter: `/\bbusybox\b/`
 * fails on "\x1b[1;32mbusybox\x1b[m" even though the terminal shows busybox.
 * Strip CSI/OSC/Fe escapes for matching only.  The transcript itself is never
 * rewritten: raw-bytes assertions (the "[help]" transcript check) still read
 * `probe.text` straight out of the page.
 */
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_FE_RE = /\x1b[@-Z\\-_]/g;

function stripAnsi(text) {
  return String(text == null ? '' : text)
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_FE_RE, '');
}

function linesOf(text) {
  return stripAnsi(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''));
}

function tailLines(text, max) {
  return linesOf(text).slice(-max).join('\n');
}

/*
 * Relay URLs are compared with the trailing slash removed: the page may keep
 * one and the net worker strips it before appending /connect.  Only the
 * scheme changes are allowed (config.js keeps the plain https:// URL).
 */
function normalizedRelay(value) {
  return String(value == null ? '' : value).trim().replace(/\/+$/, '');
}

function relayToWebSocketUrl(value) {
  const text = String(value == null ? '' : value).trim();
  if (/^https:\/\//i.test(text)) return 'wss://' + text.slice('https://'.length);
  if (/^http:\/\//i.test(text)) return 'ws://' + text.slice('http://'.length);
  return text;
}

/*
 * The guest transcript ends with the ash prompt after a command finishes.
 * A body that does not end in a newline can share its last line with the
 * prompt, so accept a prompt suffix instead of requiring a fresh whole row.
 */
const PROMPT_TAIL_RE = /(?:\/|~)[^\n]* #\s*$/;
function endsWithPrompt(text) {
  return PROMPT_TAIL_RE.test(String(text || '').replace(/\r\n/g, '\n'));
}

/* Last ash prompt row of a transcript/screen text, or '' when there is none. */
function lastPromptLine(text) {
  return linesOf(text).filter((line) => PROMPT_TAIL_RE.test(line))
    .slice(-1)[0] || '';
}

/*
 * Guest output byte counter, read from status() either at the top level or
 * under stats.  NaN when the page exposes no numeric value, so a missing
 * counter can never be mistaken for "stopped growing".
 */
function guestOutBytesOf(value) {
  const status = (value && value.status) || {};
  const stats = status.stats || {};
  for (const candidate of [status.guestOutBytes, stats.guestOutBytes]) {
    const bytes = Number(candidate);
    if (Number.isFinite(bytes)) return bytes;
  }
  return NaN;
}

/*
 * config.js is a build-generated script, not JSON:
 *   window.__B3_DEFAULTS__ = Object.freeze({"relayUrl":"https://..."});
 * Parse the frozen object literal first so the checker never executes
 * deployed code; fall back to one evaluation in an isolated vm context with
 * only `window` defined if the build ever changes shape.  Only the default
 * relay is read here; the object must not contain a key/token field.
 */
function parseConfigScript(text) {
  const source = String(text || '');
  const frozen = /__B3_DEFAULTS__\s*=\s*Object\.freeze\(\s*(\{[\s\S]*?\})\s*\)/
    .exec(source);
  if (frozen) {
    try {
      return JSON.parse(frozen[1]);
    } catch (error) {
      throw new Error('config.js __B3_DEFAULTS__ is not valid JSON: ' +
        ((error && error.message) || error));
    }
  }
  const sandbox = { window: {} };
  try {
    vm.runInNewContext(source, sandbox, { timeout: 1000 });
  } catch (error) {
    throw new Error('config.js does not evaluate: ' +
      ((error && error.message) || error));
  }
  const defaults = sandbox.window.__B3_DEFAULTS__;
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
    throw new Error('config.js does not define a __B3_DEFAULTS__ object');
  }
  return defaults;
}

function assertNoSecretsInConfig(defaults) {
  for (const [name, value] of Object.entries(defaults)) {
    if (SECRET_CONFIG_KEY_RE.test(name)) {
      throw new Error('live config.js exposes a secret-like field ' +
        JSON.stringify(name) + '; the deployment must only carry public defaults');
    }
    if (typeof value === 'string' && SECRET_QUERY_RE.test(value)) {
      throw new Error('live config.js field ' + JSON.stringify(name) +
        ' embeds a key/token query parameter; the deployment must only ' +
        'carry public defaults');
    }
  }
}

/* ---- live deployment preflight (Node, no browser, no cache) -------------- */

async function fetchLive(url, label) {
  let response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      redirect: 'follow',
      headers: {
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'User-Agent': 'c6os-live-pages-check/1',
      },
      signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error('GET ' + label + ' failed: ' +
      ((error && error.message) || error) + ' (' + url + ')');
  }
  let body;
  try {
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error('GET ' + label + ' body failed: ' +
      ((error && error.message) || error));
  }
  if (!response.ok) {
    throw new Error('GET ' + label + ' -> HTTP ' + response.status + ' (' + url + ')');
  }
  return {
    url,
    status: response.status,
    contentType: String(response.headers.get('content-type') || ''),
    body,
  };
}

async function checkLiveDeployment() {
  const page = await fetchLive(PAGES_URL, 'page document');
  const html = page.body.toString('utf8');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!titleMatch) {
    throw new Error('live page has no <title>: ' + PAGES_URL);
  }
  const title = titleMatch[1].replace(/\s+/g, ' ').trim();
  if (!/Alpine/i.test(title)) {
    throw new Error('live <title> is ' + JSON.stringify(title) +
      '; expected it to contain "Alpine"');
  }
  if (!/alpine-page\.js/i.test(html)) {
    throw new Error('live page does not load alpine-page.js (not the Alpine TTY page)');
  }
  if (/tui\.js/i.test(html)) {
    throw new Error('live page still loads tui.js (legacy TUI leaked into the root page)');
  }
  if (!/coi-serviceworker\.js/i.test(html)) {
    throw new Error('live page does not load coi-serviceworker.js');
  }
  if (!/(?:href)\s*=\s*["'](?:\.\/)?agent\.html(?:[?#][^"']*)?["']/i.test(html)) {
    throw new Error('live page has no visible ./agent.html link (uya-agent TUI)');
  }
  if (!/uya-agent\s+TUI/i.test(html)) {
    throw new Error('live page does not label the agent.html link "uya-agent TUI"');
  }
  log('live document: HTTP ' + page.status + ', ' + page.body.length +
    ' bytes, <title>=' + JSON.stringify(title) + ', agent.html link present');

  /*
   * Check the page script version before asserting apk/repo entries.  GitHub
   * Pages/CDN can keep serving the previous release for a while after deploy;
   * an old image.json legitimately has no /usr/bin/apk, which must not be
   * reported as a checker/code regression.  Only once assetVersion is the
   * expected value do the apk/repo assertions mean anything.
   */
  const pageJsRes = await fetchLive(
    new URL('alpine-page.js', PAGES_URL).href, 'alpine-page.js');
  const pageJs = pageJsRes.body.toString('utf8');
  const assetVersionMatch = /\bASSET_VERSION\s*=\s*['"]([^'"]+)['"]/
    .exec(pageJs);
  const assetVersion = assetVersionMatch && assetVersionMatch[1];
  if (assetVersion !== EXPECTED_ASSET_VERSION) {
    throw new Error('live alpine-page.js ASSET_VERSION=' +
      JSON.stringify(assetVersion) + ', expected ' + EXPECTED_ASSET_VERSION +
      '; the deployment/CDN may still be serving the previous release. ' +
      'Wait for the Pages build to finish or hard-refresh, then retry; ' +
      'this is not a code/checker assertion failure.');
  }
  if (!html.includes('alpine-page.js?v=' + assetVersion) ||
      !pageJs.includes("'./tty-layout.mjs?v=" + assetVersion + "'") ||
      !pageJs.includes("workerUrl: 'alpine-worker.bundle.js?v=' + ASSET_VERSION")) {
    throw new Error('live page/tty-layout/Worker cache versions disagree at v=' +
      assetVersion);
  }
  log('live page script: ASSET_VERSION=' + assetVersion +
    ' (index + tty-layout import + Worker URL all v=' + assetVersion + ')');

  /*
   * The deployed config.js is the build-time page-defaults script.  The
   * Alpine page reads relayUrl from it as the default relay; a missing or
   * empty value would silently leave the deployed page offline, and a key or
   * token would mean the build smuggled a secret into a public asset.
   */
  const configRes = await fetchLive(
    new URL('config.js', PAGES_URL).href, 'config.js');
  const configDefaults = parseConfigScript(configRes.body.toString('utf8'));
  assertNoSecretsInConfig(configDefaults);
  const configRelay = String(configDefaults.relayUrl == null
    ? '' : configDefaults.relayUrl).trim();
  if (!configRelay) {
    throw new Error('live config.js has no non-empty relayUrl; the deployed ' +
      'page would be offline by default (check PAGES_RELAY_URL in ' +
      '.github/workflows/pages.yml)');
  }
  let configRelayUrl;
  try {
    configRelayUrl = new URL(configRelay);
  } catch (error) {
    throw new Error('live config.js relayUrl is not a parseable absolute URL: ' +
      JSON.stringify(configRelay));
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(configRelayUrl.protocol) ||
      !configRelayUrl.host) {
    throw new Error('live config.js relayUrl is not a public http(s)/ws(s) URL: ' +
      JSON.stringify(configRelay));
  }
  if (configRelayUrl.username || configRelayUrl.password) {
    throw new Error('live config.js relayUrl embeds credentials; it must be a ' +
      'plain public URL, never a secret');
  }
  const configEffectiveRelay = normalizedRelay(
    relayToWebSocketUrl(configRelay));
  if (!configEffectiveRelay.startsWith(EXPECTED_PUBLIC_RELAY)) {
    throw new Error('live config.js relayUrl normalizes to ' +
      JSON.stringify(configEffectiveRelay) + ', expected it to start with ' +
      JSON.stringify(EXPECTED_PUBLIC_RELAY) + '; the deployment/CDN may still ' +
      'be serving the previous release, or PAGES_RELAY_URL is not the public ' +
      'default (this is a deployment assertion, not a checker failure)');
  }
  log('live config.js: relayUrl=' + JSON.stringify(configRelay) +
    ' -> ' + JSON.stringify(configEffectiveRelay) +
    ' (public default, no key/token fields)');

  const manifestRes = await fetchLive(
    new URL('image.json', PAGES_URL).href, 'image.json');
  let manifest;
  try {
    manifest = JSON.parse(manifestRes.body.toString('utf8'));
  } catch (error) {
    throw new Error('live image.json is not valid JSON: ' +
      ((error && error.message) || error));
  }
  if (!manifest || manifest.format !== 'wasm-linux-alpine-image/1' ||
      !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    throw new Error('live image.json is not a wasm-linux-alpine-image/1 manifest');
  }
  const busyboxEntry = manifest.entries.find((entry) =>
    entry && entry.kind === 'file' && entry.path === '/bin/busybox');
  const busyboxMeta = manifest.busybox || busyboxEntry || {};
  const busyboxBytes = Number(busyboxMeta.bytes);
  const busyboxSha256 = String(
    busyboxMeta.sha256 || (busyboxEntry && busyboxEntry.sha256) || '').toLowerCase();
  if (!Number.isInteger(busyboxBytes) || busyboxBytes <= 0) {
    throw new Error('live image.json has no valid busybox size: ' +
      JSON.stringify(busyboxMeta.bytes));
  }
  if (!/^[0-9a-f]{64}$/.test(busyboxSha256)) {
    throw new Error('live image.json has no valid busybox sha256: ' +
      JSON.stringify(busyboxMeta.sha256 || ''));
  }
  if (!busyboxEntry) {
    throw new Error('live image.json has no /bin/busybox file entry');
  }

  const busyboxRes = await fetchLive(
    new URL('image/bin/busybox', PAGES_URL).href, 'image/bin/busybox');
  const actualBusyboxBytes = busyboxRes.body.length;
  const actualBusyboxSha256 = sha256(busyboxRes.body);
  if (actualBusyboxBytes !== busyboxBytes) {
    throw new Error('live image/bin/busybox is ' + actualBusyboxBytes +
      ' bytes, image.json says ' + busyboxBytes);
  }
  if (actualBusyboxSha256 !== busyboxSha256) {
    throw new Error('live image/bin/busybox sha256 ' + actualBusyboxSha256 +
      ' != image.json ' + busyboxSha256);
  }
  log('live image: ' + manifest.entries.length + ' entries, busybox ' +
    busyboxBytes + ' bytes sha256 ' + busyboxSha256);

  const apkEntry = manifest.entries.find((entry) =>
    entry && entry.kind === 'file' && entry.path === '/usr/bin/apk');
  const apkMeta = manifest.apk || apkEntry || {};
  if (!apkEntry || apkMeta.path !== '/usr/bin/apk') {
    throw new Error('live image.json has no /usr/bin/apk entry');
  }
  if (apkMeta.version !== 'apk-tools 2.14.13-r0') {
    throw new Error('live image apk version is ' +
      JSON.stringify(apkMeta.version));
  }
  const apkBytes = Number(apkMeta.bytes || apkEntry.bytes);
  const apkSha256 = String(apkMeta.sha256 || apkEntry.sha256 || '').toLowerCase();
  if (!Number.isInteger(apkBytes) || apkBytes <= 0 ||
      !/^[0-9a-f]{64}$/.test(apkSha256)) {
    throw new Error('live image.json has invalid apk bytes/sha256');
  }
  const apkRes = await fetchLive(
    new URL('image/usr/bin/apk', PAGES_URL).href, 'image/usr/bin/apk');
  if (apkRes.body.length !== apkBytes || sha256(apkRes.body) !== apkSha256) {
    throw new Error('live image/usr/bin/apk does not match image.json ' +
      '(' + apkRes.body.length + ' B, sha256 ' + sha256(apkRes.body) + ')');
  }
  if (!hasWasmMagic(apkRes.body)) {
    throw new Error('live image/usr/bin/apk is not a wasm binary');
  }
  log('live apk: ' + apkBytes + ' bytes sha256 ' + apkSha256 +
    ' (' + apkMeta.version + ')');

  /* The generated /usr/bin/curl shell front end is a real image file too. */
  const curlEntry = manifest.entries.find((entry) =>
    entry && entry.kind === 'file' && entry.path === '/usr/bin/curl');
  if (!curlEntry) {
    throw new Error('live image.json has no /usr/bin/curl entry');
  }
  const curlRes = await fetchLive(
    new URL('image/usr/bin/curl', PAGES_URL).href, 'image/usr/bin/curl');
  if (curlRes.body.length !== Number(curlEntry.bytes)) {
    throw new Error('live image/usr/bin/curl is ' + curlRes.body.length +
      ' bytes, image.json says ' + curlEntry.bytes);
  }
  if (curlEntry.sha256 &&
      sha256(curlRes.body) !== String(curlEntry.sha256).toLowerCase()) {
    throw new Error('live image/usr/bin/curl sha256 does not match image.json');
  }
  if (!/^#!\/bin\/sh/.test(curlRes.body.toString('utf8'))) {
    throw new Error('live image/usr/bin/curl is not the generated sh front end');
  }
  log('live curl: ' + curlRes.body.length + ' bytes (wget-compatible sh front end)');

  const repoIndexEntry = manifest.entries.find((entry) =>
    entry && entry.kind === 'file' &&
    entry.path === '/repo/wasm/wasm32/APKINDEX.tar.gz');
  const repoPackageEntry = manifest.entries.find((entry) =>
    entry && entry.kind === 'file' &&
    entry.path === '/repo/wasm/wasm32/hello-1.0-r0.apk');
  if (!repoIndexEntry || !repoPackageEntry || !manifest.repo ||
      manifest.repo.path !== '/repo/wasm') {
    throw new Error('live image.json has no /repo/wasm wasm package repo');
  }
  const repoIndexRes = await fetchLive(
    new URL('image/repo/wasm/wasm32/APKINDEX.tar.gz', PAGES_URL).href,
    'repo wasm APKINDEX.tar.gz');
  const repoPackageRes = await fetchLive(
    new URL('image/repo/wasm/wasm32/hello-1.0-r0.apk', PAGES_URL).href,
    'repo hello-1.0-r0.apk');
  if (repoIndexRes.body.length !== Number(repoIndexEntry.bytes)) {
    throw new Error('live APKINDEX.tar.gz size does not match image.json');
  }
  if (repoPackageRes.body.length !== Number(repoPackageEntry.bytes) ||
      (repoPackageEntry.sha256 &&
        sha256(repoPackageRes.body) !==
          String(repoPackageEntry.sha256).toLowerCase())) {
    throw new Error('live hello-1.0-r0.apk size/sha256 does not match image.json');
  }
  if (!isGzip(repoPackageRes.body)) {
    throw new Error('live hello-1.0-r0.apk is not gzip-compressed');
  }
  log('live repo: /repo/wasm index ' + repoIndexRes.body.length +
    ' B, hello-1.0-r0.apk ' + repoPackageRes.body.length + ' B (wasm payload)');

  if (!pageJs.includes('/repo/wasm') ||
      !/apk-tools 2\.14\.13/.test(pageJs) ||
      !/Official Alpine x86_64 packages are NOT usable/.test(pageJs)) {
    throw new Error('live help does not describe the wasm apk repo and x86 limits');
  }
  for (const [needle, label] of [
    ['ifconfig', 'ifconfig'],
    ['ping', 'ping'],
    ['curl', 'curl'],
    ['Tab', 'Tab completion'],
    ['LS_COLORS', 'colored ls'],
    ['agent.html', 'uya-agent link'],
  ]) {
    if (!pageJs.includes(needle)) {
      throw new Error('live help does not mention ' + label);
    }
  }

  const bundleRes = await fetchLive(
    new URL('alpine-worker.bundle.js', PAGES_URL).href,
    'alpine-worker.bundle.js');
  const bundleBytes = bundleRes.body.length;
  if (bundleBytes < 100000) {
    throw new Error('live alpine-worker.bundle.js is only ' + bundleBytes + ' bytes');
  }
  if (!/javascript/i.test(bundleRes.contentType)) {
    throw new Error('live alpine-worker.bundle.js content-type is ' +
      JSON.stringify(bundleRes.contentType));
  }
  log('live worker bundle: HTTP ' + bundleRes.status + ', ' + bundleBytes +
    ' bytes, ' + bundleRes.contentType);

  // agent.html is part of the accepted deployment: the Alpine page visibly
  // links it as "uya-agent TUI", so the target must really be published.
  const agentRes = await fetchLive(
    new URL('agent.html', PAGES_URL).href, 'agent.html');
  if (!/text\/html/i.test(agentRes.contentType)) {
    throw new Error('live agent.html content-type is ' +
      JSON.stringify(agentRes.contentType));
  }
  if (!/uya-agent/i.test(agentRes.body.toString('utf8'))) {
    throw new Error('live agent.html does not look like the uya-agent TUI page');
  }
  const agentBytes = agentRes.body.length;
  log('live agent.html: HTTP ' + agentRes.status + ', ' + agentBytes +
    ' bytes (uya-agent TUI page, required by the Alpine footer link)');

  return {
    entries: manifest.entries.length,
    busyboxBytes,
    busyboxSha256,
    apkBytes,
    apkSha256,
    repoPackageBytes: repoPackageRes.body.length,
    bundleBytes,
    agentBytes,
    assetVersion,
    relay: configRelay,
    effectiveRelay: configEffectiveRelay,
  };
}

/* ---- minimal CDP client --------------------------------------------------- */

function parseConsoleArg(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) {
    return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  }
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.description) return arg.description;
  return arg.type || '?';
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    const listeners = new Map();
    let nextId = 1;
    let opened = false;
    let closed = false;

    const api = {
      send(method, params = {}) {
        if (closed) return Promise.reject(new Error('CDP socket closed before ' + method));
        const id = nextId++;
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error('CDP timeout: ' + method));
          }, CDP_COMMAND_TIMEOUT_MS);
          pending.set(id, {
            resolve: (value) => { clearTimeout(timer); res(value); },
            reject: (error) => { clearTimeout(timer); rej(error); },
          });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      on(method, fn) {
        if (!listeners.has(method)) listeners.set(method, []);
        listeners.get(method).push(fn);
      },
      close() {
        try { ws.close(); } catch { /* ignore */ }
      },
    };

    ws.addEventListener('open', () => {
      opened = true;
      resolve(api);
    });
    ws.addEventListener('error', () => {
      if (!opened) reject(new Error('DevTools websocket error'));
    });
    ws.addEventListener('close', () => {
      closed = true;
      for (const entry of pending.values()) entry.reject(new Error('CDP socket closed'));
      pending.clear();
    });
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id) {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.error) {
          entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
        } else {
          entry.resolve(message.result);
        }
      } else if (message.method) {
        for (const fn of listeners.get(message.method) || []) {
          try {
            fn(message.params || {});
          } catch (error) {
            console.error('[pages-live] listener error: ' + error);
          }
        }
      }
    });
  });
}

async function waitDevToolsPort(profileDir, timeoutMs) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await fsp.readFile(file, 'utf8');
      const port = parseInt(text.split(/\r?\n/)[0], 10);
      if (Number.isInteger(port) && port > 0) return port;
    } catch { /* not written yet */ }
    await sleep(50);
  }
  throw new Error('chromium did not write DevToolsActivePort within ' + timeoutMs + 'ms');
}

async function waitPageTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list');
      if (response.ok) {
        const list = await response.json();
        const page = list.find((target) =>
          target.type === 'page' && target.webSocketDebuggerUrl);
        if (page) return page;
      }
      lastError = new Error('/json/list -> HTTP ' + response.status);
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error('no page target from DevTools: ' +
    ((lastError && lastError.message) || 'timeout'));
}

async function evalInPage(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: false,
    userGesture: true,
  });
  if (result && result.exceptionDetails) {
    return { __exception: result.exceptionDetails.text || 'exception' };
  }
  return result && result.result ? result.result.value : undefined;
}

/*
 * Records the document.title sequence from document-start.  The page driver
 * sets document.title to its state ("BOOT", "RUNNING", ...), so the static
 * <title> from the served HTML is only visible to an observer installed
 * before the module script runs.
 */
const TITLE_OBSERVER_SOURCE = `(() => {
  'use strict';
  if (window.__PAGES_TITLE_LOG) return;
  window.__PAGES_TITLE_LOG = [];
  const record = () => {
    let title = '';
    try { title = String(document.title || ''); } catch (error) { return; }
    const list = window.__PAGES_TITLE_LOG;
    if (title && list[list.length - 1] !== title) list.push(title.slice(0, 200));
  };
  try {
    new MutationObserver(record).observe(document, {
      childList: true, subtree: true, characterData: true
    });
  } catch (error) { /* engines without MutationObserver */ }
  record();
  document.addEventListener('DOMContentLoaded', record);
  window.addEventListener('load', record);
})();`;

const PROBE_EXPR = `(() => {
  const alpine = window.__ALPINE || null;
  let status = null;
  let statusError = null;
  let text = '';
  let textLen = 0;
  let screen = '';
  let screenLen = 0;
  let localEcho = '';
  let localEchoLen = 0;
  let pending = '';
  if (alpine) {
    try { status = alpine.status(); }
    catch (error) { statusError = String((error && error.message) || error); }
    try { text = String(alpine.termText() || ''); }
    catch (error) { text = ''; }
    textLen = text.length;
    text = text.slice(-200000);
    try { screen = String(alpine.screenText() || ''); }
    catch (error) { screen = ''; }
    screenLen = screen.length;
    screen = screen.slice(-200000);
    try { localEcho = String(alpine.localEchoText() || ''); }
    catch (error) { localEcho = ''; }
    localEchoLen = localEcho.length;
    localEcho = localEcho.slice(-200000);
    try { pending = String(alpine.pendingLine() || ''); }
    catch (error) { pending = ''; }
  }
  let controller = null;
  try {
    controller = navigator.serviceWorker && navigator.serviceWorker.controller
      ? navigator.serviceWorker.controller.scriptURL : null;
  } catch (error) { controller = null; }
  return JSON.stringify({
    href: String(location.href),
    title: String(document.title || ''),
    titleLog: Array.isArray(window.__PAGES_TITLE_LOG)
      ? window.__PAGES_TITLE_LOG.slice(-12) : [],
    hasAlpine: !!alpine,
    coi: window.crossOriginIsolated === true,
    sab: typeof SharedArrayBuffer === 'function',
    b0: window.__B0_COI__ || null,
    swController: controller,
    userAgent: String(navigator.userAgent || ''),
    status: status,
    statusError: statusError,
    text: text,
    textLen: textLen,
    screen: screen,
    screenLen: screenLen,
    localEcho: localEcho,
    localEchoLen: localEchoLen,
    pendingLine: pending
  });
})()`;

async function probe(cdp) {
  const raw = await evalInPage(cdp, PROBE_EXPR);
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function probeSafe(cdp) {
  try {
    return await probe(cdp);
  } catch {
    return null;
  }
}

function describeProbe(value) {
  if (!value) return 'no probe (page context not available yet)';
  const status = value.status || {};
  return 'href=' + JSON.stringify(value.href) + ' coi=' + value.coi +
    ' hasAlpine=' + value.hasAlpine + ' title=' + JSON.stringify(value.title) +
    ' state=' + JSON.stringify(status.state) +
    ' stage=' + JSON.stringify(status.stage) +
    ' b0=' + JSON.stringify(value.b0) +
    ' swController=' + JSON.stringify(value.swController);
}

/*
 * Guest output can start on the same line as the cwd-aware shell prompt:
 * ash writes "/home/user # " without a newline and a command's first output
 * byte follows it.  Strip a leading prompt before comparing, while still
 * rejecting the echoed "echo <word>" command line.
 */
const PROMPT_PREFIX_RE = /^(?:(?:\/|~)[^\n]*? #\s*)+/;
function stripPromptPrefix(line) {
  return String(line).replace(PROMPT_PREFIX_RE, '').trim();
}

function findGuestOutputLine(text, expected) {
  return linesOf(text).filter((line) => stripPromptPrefix(line) === expected);
}

function findLine(text, regex) {
  return linesOf(text).filter((line) => regex.test(line));
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/*
 * A command line rendered by the page's local line editor: the guest has
 * already written a cwd prompt such as "/home/user # " and the page appends
 * the typed bytes after it.  This only matches screenText(), never the guest
 * transcript, unless a bug makes the guest echo the command itself (which the
 * echo assertions reject).
 */
function findPromptCommandLine(text, command) {
  return linesOf(text).filter((line) => {
    if (!PROMPT_PREFIX_RE.test(line)) return false;
    return stripPromptPrefix(line) === command;
  });
}

/*
 * A terminal row that is exactly `expected`: guest output after the page's
 * local Enter moved the cursor to the next row, not the echoed command line.
 */
function findStandaloneLine(text, expected) {
  return linesOf(text).filter((line) => line.trim() === expected);
}

/*
 * Return only guest output produced after `mark` (an absolute transcript
 * length measured before typing).  Probe transcripts are tail-capped, so map
 * the absolute mark into the returned window.
 */
function freshText(value, mark) {
  const text = String(value.text || '');
  const dropped = Math.max(0, Number(value.textLen || text.length) - text.length);
  return text.slice(Math.max(0, mark - dropped));
}

async function waitFor(cdp, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  let nextNote = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      last = await probe(cdp);
      if (last && last.status && last.status.state === 'FAILED') {
        throw new Error('page FAILED: ' + (last.status.error || '<no error>') +
          (last.status.workerError && last.status.workerError.stack
            ? '\n' + last.status.workerError.stack
            : ''));
      }
      if (last && predicate(last)) return last;
    } catch (error) {
      if (String((error && error.message) || error).startsWith('page FAILED')) {
        throw error;
      }
      lastError = error;
    }
    if (Date.now() >= nextNote) {
      log('still waiting for ' + label + ' (' +
        Math.max(0, Math.round((deadline - Date.now()) / 1000)) + 's left): ' +
        describeProbe(last));
      nextNote += 5000;
    }
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + label + ' after ' + timeoutMs +
    'ms: ' + describeProbe(last) +
    (last ? '\nscreen tail (screenText, includes local echo):\n' +
      truncate(tailLines(last.screen, 30), 4000) : '') +
    (last ? '\nlocal echo tail (localEchoText):\n' +
      truncate(tailLines(last.localEcho, 20), 2000) : '') +
    (last ? '\nguest transcript tail (termText):\n' +
      truncate(tailLines(last.text, 30), 3000) : '') +
    (lastError ? '\nlast probe error: ' + ((lastError && lastError.message) || lastError) : ''));
}

async function waitForIsolation(cdp, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  let nextNote = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      last = await probe(cdp);
      if (last && last.b0) {
        const state = String(last.b0.state || '');
        if (state === 'gave-up' || state === 'register-failed' ||
            state === 'insecure-context' || state === 'no-service-worker') {
          const error = new Error('coi-serviceworker ' + state + ': ' +
            (last.b0.error || '<no error>'));
          error.coiFatal = true;
          throw error;
        }
      }
      if (last && last.hasAlpine && last.coi) return last;
    } catch (error) {
      if (error && error.coiFatal) throw error;
      lastError = error;
    }
    if (Date.now() >= nextNote) {
      log('waiting for cross-origin isolation (' + label + ', ' +
        Math.max(0, Math.round((deadline - Date.now()) / 1000)) + 's left): ' +
        describeProbe(last));
      nextNote += 5000;
    }
    await sleep(150);
  }
  const error = new Error('timeout waiting for crossOriginIsolated after ' +
    timeoutMs + 'ms (' + label + '): ' + describeProbe(last) +
    (last ? '\nterminal tail:\n' + truncate(tailLines(last.text, 20), 2000) : '') +
    (lastError ? '\nlast probe error: ' + ((lastError && lastError.message) || lastError) : ''));
  error.coiTimeout = true;
  throw error;
}

async function ensureIsolation(cdp) {
  try {
    return await waitForIsolation(cdp, RELOAD_TIMEOUT_MS, 'first load');
  } catch (firstError) {
    if (firstError && !firstError.coiFatal && !firstError.coiTimeout) throw firstError;
    const before = await probeSafe(cdp);
    log('cross-origin isolation not reached on the first pass: ' +
      ((firstError && firstError.message) || firstError));
    log('first pass probe: ' + describeProbe(before));
    log('retrying once with a cache-bypassing reload (up to ' +
      RELOAD_RETRY_MS + 'ms)');
    try {
      await cdp.send('Page.reload', { ignoreCache: true });
    } catch (error) {
      throw new Error('Page.reload failed: ' +
        ((error && error.message) || error) + ' (after: ' +
        ((firstError && firstError.message) || firstError) + ')');
    }
    try {
      return await waitForIsolation(cdp, RELOAD_RETRY_MS, 'retry');
    } catch (secondError) {
      secondError.message += '\n(after one retry; first pass: ' +
        ((firstError && firstError.message) || firstError) + ')';
      throw secondError;
    }
  }
}

async function typeInPage(cdp, text) {
  const expression =
    '(() => { try { return window.__ALPINE.type(' + JSON.stringify(text) + '); } ' +
    'catch (error) { return "ERR:" + error; } })()';
  return evalInPage(cdp, expression);
}

async function typeWithCdp(cdp, text) {
  await evalInPage(cdp, 'window.__ALPINE ? window.__ALPINE.focus() : false');
  for (const char of text) {
    if (char === '\r' || char === '\n') {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Enter', code: 'Enter',
        windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        text: '\r', unmodifiedText: '\r',
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter',
        windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
      continue;
    }
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: char, text: char, unmodifiedText: char,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: char,
    });
  }
}

async function runGuestCommand(cdp, command, mark, matcher, label,
  timeoutMs = COMMAND_TIMEOUT_MS) {
  const typed = await typeInPage(cdp, command);
  if (typeof typed === 'string' && typed.startsWith('ERR:')) {
    throw new Error('window.__ALPINE.type() failed: ' + typed);
  }
  log('typed via window.__ALPINE.type(' + JSON.stringify(command) +
    ') -> bytes queued=' + JSON.stringify(typed));
  try {
    return await waitFor(
      cdp,
      (value) => value.hasAlpine && value.status &&
        matcher(freshText(value, mark)),
      timeoutMs,
      label
    );
  } catch (firstError) {
    log('window.__ALPINE.type() produced no ' + label +
      ' within ' + timeoutMs + 'ms; falling back to CDP key events');
    await typeWithCdp(cdp, command);
    const retryMs = Math.min(timeoutMs, COMMAND_TIMEOUT_MS);
    try {
      return await waitFor(
        cdp,
        (value) => value.hasAlpine && value.status &&
          matcher(freshText(value, mark)),
        retryMs,
        label + ' (CDP keys)'
      );
    } catch (secondError) {
      secondError.message += '\n(first attempt via __ALPINE.type(): ' +
        ((firstError && firstError.message) || firstError) + ')';
      throw secondError;
    }
  }
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
  const startedAt = Date.now();
  let chromium = null;
  let cdp = null;
  let profileDir = null;
  const consoleLines = [];
  const chromiumLog = [];
  const networkFailures = [];
  const requestUrls = new Map();
  const mainFrameNavigations = [];

  const cleanup = async () => {
    if (cdp) cdp.close();
    if (chromium) {
      try { chromium.kill('SIGKILL'); } catch { /* ignore */ }
      if (chromium.exitCode === null && chromium.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 3000);
          chromium.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    if (profileDir) {
      try {
        await fsp.rm(profileDir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  };

  const dumpDiagnostics = async (lastProbe) => {
    console.error('[pages-live] page console (last 60):');
    if (!consoleLines.length) console.error('[pages-live]   <none>');
    for (const line of consoleLines.slice(-60)) {
      console.error('[pages-live]   ' + truncate(line, 900));
    }
    console.error('[pages-live] network failures (last 20):');
    if (!networkFailures.length) console.error('[pages-live]   <none>');
    for (const failure of networkFailures.slice(-20)) {
      console.error('[pages-live]   ' + truncate(JSON.stringify(failure), 900));
    }
    console.error('[pages-live] chromium stderr/stdout (tail):');
    const tail = chromiumLog.slice(-20);
    if (!tail.length) console.error('[pages-live]   <none>');
    for (const line of tail) console.error('[pages-live]   ' + truncate(line, 900));
    if (!lastProbe) return;
    console.error('[pages-live] page probe:');
    console.error(truncate(JSON.stringify({
      href: lastProbe.href,
      title: lastProbe.title,
      titleLog: lastProbe.titleLog,
      crossOriginIsolated: lastProbe.coi,
      sharedArrayBuffer: lastProbe.sab,
      serviceWorker: lastProbe.b0,
      serviceWorkerController: lastProbe.swController,
      navigations: mainFrameNavigations,
    }, null, 2), 6000));
    console.error('[pages-live] window.__ALPINE.status():');
    console.error(truncate(JSON.stringify(lastProbe.status, null, 2), 10000));
    if (lastProbe.statusError) {
      console.error('[pages-live] status() error: ' + lastProbe.statusError);
    }
    const workerLog = (lastProbe.status && lastProbe.status.workerLog) || [];
    if (workerLog.length) {
      console.error('[pages-live] worker log (tail):');
      for (const line of workerLog.slice(-20)) {
        console.error('[pages-live]   ' + truncate(line, 900));
      }
    }
    console.error('[pages-live] screen tail (screenText, includes local echo):');
    console.error(truncate(tailLines(lastProbe.screen, 40), 6000));
    console.error('[pages-live] local echo tail (localEchoText):');
    console.error(truncate(tailLines(lastProbe.localEcho, 30), 4000));
    console.error('[pages-live] pending line: ' +
      JSON.stringify(lastProbe.pendingLine || ''));
    console.error('[pages-live] guest transcript tail (termText, guest bytes only):');
    console.error(truncate(tailLines(lastProbe.text, 40), 5000));
  };

  try {
    await fsp.access(CHROMIUM, 0o1).catch(() => {
      throw new Error('chromium not executable: ' + CHROMIUM +
        ' (set CHROMIUM=/path/to/chromium)');
    });

    log('pages url: ' + PAGES_URL);
    const live = await checkLiveDeployment();

    profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pages-alpine-live-'));
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      '--window-size=1280,900',
      '--remote-allow-origins=*',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      'about:blank',
    ];
    chromium = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    chromium.stdout.on('data', (buffer) => {
      for (const line of String(buffer).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stdout: ' + line);
      }
    });
    chromium.stderr.on('data', (buffer) => {
      for (const line of String(buffer).split(/\r?\n/)) {
        if (line.trim()) chromiumLog.push('stderr: ' + line);
      }
    });
    chromium.once('error', (error) => chromiumLog.push('spawn error: ' + error.message));

    const devtoolsPort = await waitDevToolsPort(profileDir, 20000);
    const version = await (await fetch(
      'http://127.0.0.1:' + devtoolsPort + '/json/version')).json();
    log('chromium pid=' + chromium.pid + ' devtools port=' + devtoolsPort);
    log('chromium: ' + version.Browser);

    const target = await waitPageTarget(devtoolsPort, 10000);
    cdp = await connectCdp(target.webSocketDebuggerUrl);

    cdp.on('Runtime.consoleAPICalled', (params) => {
      const line = '[page:' + (params.type || 'log') + '] ' +
        (params.args || []).map(parseConsoleArg).join(' ');
      consoleLines.push(line);
      log(truncate(line, 1000));
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      const text = (details.exception && details.exception.description) ||
        details.text || 'uncaught exception';
      const line = '[page:exception] ' + text;
      consoleLines.push(line);
      console.error('[pages-live] ' + truncate(line, 1000));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      const line = '[page:' + (entry.level || 'log') + '] ' + (entry.text || '') +
        (entry.url ? ' ' + entry.url : '');
      consoleLines.push(line);
      if (entry.level === 'error') console.error('[pages-live] ' + truncate(line, 1000));
      else log(truncate(line, 1000));
    });
    cdp.on('Page.frameNavigated', (params) => {
      const frame = params.frame || {};
      if (!frame.parentId && frame.url && frame.url !== 'about:blank') {
        mainFrameNavigations.push(frame.url);
        log('main-frame navigation #' + mainFrameNavigations.length + ': ' + frame.url);
      }
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      if (params.requestId && params.request && params.request.url) {
        requestUrls.set(params.requestId, params.request.url);
        if (requestUrls.size > 1000) {
          const oldest = requestUrls.keys().next().value;
          requestUrls.delete(oldest);
        }
      }
    });
    cdp.on('Network.loadingFailed', (params) => {
      networkFailures.push({
        type: params.type || '?',
        errorText: params.errorText || '?',
        blockedReason: params.blockedReason || null,
        url: requestUrls.get(params.requestId) || null,
        canceled: params.canceled === true,
      });
      if (networkFailures.length > 100) networkFailures.shift();
    });
    cdp.on('ServiceWorker.workerVersionUpdated', (params) => {
      for (const versionInfo of params.versions || []) {
        log('service worker version: ' + JSON.stringify({
          scriptURL: versionInfo.scriptURL,
          status: versionInfo.status,
          runningStatus: versionInfo.runningStatus,
        }));
      }
    });
    cdp.on('ServiceWorker.workerErrorReported', (params) => {
      const message = (params.errorMessage && params.errorMessage.errorMessage) || '?';
      const line = '[service-worker:error] ' + message;
      consoleLines.push(line);
      console.error('[pages-live] ' + truncate(line, 1000));
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    try {
      await cdp.send('Network.clearBrowserCache');
    } catch { /* optional */ }
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: TITLE_OBSERVER_SOURCE,
    });
    try {
      await cdp.send('ServiceWorker.enable');
    } catch (error) {
      log('ServiceWorker domain unavailable: ' +
        ((error && error.message) || error));
    }

    const navigation = await cdp.send('Page.navigate', { url: PAGES_URL });
    if (navigation && navigation.errorText) {
      log('Page.navigate reported: ' + navigation.errorText);
    }
    log('navigated; waiting for coi-serviceworker reload and ' +
      'crossOriginIsolated (first budget ' + RELOAD_TIMEOUT_MS + 'ms)');

    const isolated = await ensureIsolation(cdp);
    const currentUrl = new URL(isolated.href);
    const wantedUrl = new URL(PAGES_URL);
    if (currentUrl.origin !== wantedUrl.origin ||
        !currentUrl.pathname.startsWith(wantedUrl.pathname)) {
      throw new Error('page settled on ' + isolated.href + ', expected ' + PAGES_URL);
    }
    log('page url: ' + isolated.href);
    log('crossOriginIsolated: ' + isolated.coi +
      ' (sharedArrayBuffer=' + isolated.sab + ')');
    log('document title now: ' + JSON.stringify(isolated.title));
    log('title log: ' + JSON.stringify(isolated.titleLog));
    if (!isolated.titleLog.some((title) => /Alpine/i.test(String(title)))) {
      log('note: the page driver overwrites document.title with its state; ' +
        'the served <title> ' + JSON.stringify(isolated.title) +
        ' was checked live before navigation');
    }
    log('service worker: controller=' + JSON.stringify(isolated.swController) +
      ' reloads=' + JSON.stringify(isolated.b0) +
      ' navigations=' + mainFrameNavigations.length);

    const ready = await waitFor(
      cdp,
      (value) => value.hasAlpine && value.coi && value.status &&
        value.status.worker === true &&
        BANNER_RE.test(value.text) && PROMPT_RE.test(value.text),
      PROMPT_TIMEOUT_MS,
      'real BusyBox banner and cwd prompt'
    );
    const status = ready.status;
    const env = status.workerEnv || {};

    /*
     * The deployed page must start its network bridge with the public relay
     * from config.js.  The net-bridge stage is posted before the manifest and
     * the shell, but keep a bounded wait so a slow nested Worker cannot race
     * this assertion.  A trailing slash is allowed: the page normalizes
     * https:// to wss:// and the net worker strips trailing slashes before it
     * appends /connect?host=...&port=....
     */
    const bridgeProbe = await waitFor(
      cdp,
      (value) => {
        const bridge = value && value.status && value.status.netBridge;
        return !!(value.hasAlpine && bridge && bridge.ready === true &&
          normalizedRelay(bridge.relay).startsWith(EXPECTED_PUBLIC_RELAY));
      },
      NET_BRIDGE_TIMEOUT_MS,
      'live net bridge relay ' + EXPECTED_PUBLIC_RELAY
    );
    const bridgeRelay = String(bridgeProbe.status.netBridge.relay || '');
    log('assertion: live net bridge ready, status.netBridge.relay=' +
      JSON.stringify(bridgeRelay) + ' (config.js relay ' +
      JSON.stringify(live.relay) + ' -> ' +
      JSON.stringify(live.effectiveRelay) + ')');

    if (status.worker !== true) throw new Error('page status.worker is false');
    if (env.crossOriginIsolated !== true) {
      throw new Error('worker is not cross-origin isolated: ' + JSON.stringify(env));
    }
    if (env.hasWindow !== false) {
      throw new Error('Alpine is not running in a Worker: scope=' +
        JSON.stringify(env.scope) + ' hasWindow=' + JSON.stringify(env.hasWindow));
    }
    if (env.sharedArrayBuffer !== true) {
      throw new Error('SharedArrayBuffer is unavailable inside the Worker');
    }
    log('worker scope: ' + env.scope + ' (hasWindow=' + env.hasWindow +
      ', crossOriginIsolated=' + env.crossOriginIsolated +
      ', sharedArrayBuffer=' + env.sharedArrayBuffer + ')');
    log('worker location: ' + env.location);
    log('worker UA: ' + (env.userAgent || 'n/a'));
    log('tty: ' + status.cols + 'x' + status.rows +
      '; hostExec=' + JSON.stringify(status.options && status.options.hostExec));

    const bannerLine = findLine(ready.text, BANNER_RE).slice(-1)[0];
    log('guest banner: ' + JSON.stringify(String(bannerLine || '').trim()));
    const promptLine = findLine(ready.text, PROMPT_RE).slice(-1)[0];
    const promptText = String(promptLine || '').trim();
    if (promptText !== INITIAL_PROMPT) {
      throw new Error('initial guest prompt is ' + JSON.stringify(promptText) +
        ', expected ' + JSON.stringify(INITIAL_PROMPT));
    }
    log('guest prompt: ' + JSON.stringify(promptText));

    const workerImage = status.image || {};
    const workerBusybox = workerImage.busybox || {};
    if (Number.isInteger(workerImage.entries) && workerImage.entries !== live.entries) {
      throw new Error('worker installed ' + workerImage.entries +
        ' image entries, live manifest has ' + live.entries);
    }
    if (!workerBusybox.sha256) {
      log('warning: worker image metadata has no busybox sha256; ' +
        'using the live manifest value');
    } else if (String(workerBusybox.sha256).toLowerCase() !== live.busyboxSha256) {
      throw new Error('worker busybox sha256 ' + workerBusybox.sha256 +
        ' != live image/bin/busybox ' + live.busyboxSha256);
    }
    if (Number.isInteger(workerBusybox.bytes) &&
        workerBusybox.bytes !== live.busyboxBytes) {
      throw new Error('worker busybox bytes ' + workerBusybox.bytes +
        ' != live image/bin/busybox ' + live.busyboxBytes);
    }
    const workerApk = workerImage.apk || {};
    if (Number.isInteger(workerApk.bytes) && workerApk.bytes !== live.apkBytes) {
      throw new Error('worker apk bytes ' + workerApk.bytes +
        ' != live image/usr/bin/apk ' + live.apkBytes);
    }
    if (workerApk.sha256 &&
        String(workerApk.sha256).toLowerCase() !== live.apkSha256) {
      throw new Error('worker apk sha256 ' + workerApk.sha256 +
        ' != live image/usr/bin/apk ' + live.apkSha256);
    }
    log('image: entries=' + (workerImage.entries || '?') +
      ' files=' + (workerImage.files || '?') +
      ' links=' + (workerImage.links || '?') +
      ' copiedBytes=' + (workerImage.copiedBytes || '?') +
      ' busybox=' + JSON.stringify({
        bytes: workerBusybox.bytes || live.busyboxBytes,
        sha256: workerBusybox.sha256 || live.busyboxSha256,
      }) +
      ' apk=' + JSON.stringify({
        bytes: workerApk.bytes || live.apkBytes,
        sha256: workerApk.sha256 || live.apkSha256,
      }));

    // ---- command 1: echo (page local echo + independent guest output) ------
    const beforeEcho = await probeSafe(cdp);
    const echoMark = beforeEcho ? beforeEcho.textLen : ready.textLen;
    // window.__ALPINE.type('echo ALPINE-WASM-OK\r')
    const echoCommand = 'echo ' + EXPECTED_ECHO;
    const echoProbe = await runGuestCommand(
      cdp,
      echoCommand + '\r',
      echoMark,
      (text) => findGuestOutputLine(text, EXPECTED_ECHO).length > 0,
      'guest output line ' + EXPECTED_ECHO
    );
    const echoFresh = freshText(echoProbe, echoMark);
    const echoLines = findGuestOutputLine(echoFresh, EXPECTED_ECHO);
    if (!echoLines.length) {
      throw new Error('no exact guest output line ' + EXPECTED_ECHO);
    }
    // The command line may only exist as page-local echo.  If the guest
    // transcript itself carries "echo ALPINE-WASM-OK", the assertion would be
    // matching fabricated/echoed input rather than real output.
    const echoedGuestCommandLines = findPromptCommandLine(echoFresh, echoCommand);
    if (echoedGuestCommandLines.length) {
      throw new Error('guest transcript contains the echoed command line ' +
        JSON.stringify(echoCommand) + ': ' +
        JSON.stringify(echoedGuestCommandLines.slice(-1)[0].trim()));
    }

    const echoScreenProbe = await waitFor(
      cdp,
      (value) => {
        if (!value.hasAlpine || !value.status) return false;
        const screen = String(value.screen || '');
        return findPromptCommandLine(screen, echoCommand).length > 0 &&
          findStandaloneLine(screen, EXPECTED_ECHO).length > 0 &&
          String(value.localEcho || '').includes(echoCommand) &&
          String(value.pendingLine || '') === '';
      },
      COMMAND_TIMEOUT_MS,
      'screenText() command line ' + JSON.stringify(echoCommand) +
        ' plus localEchoText()'
    );
    const echoScreenLines = findPromptCommandLine(
      echoScreenProbe.screen, echoCommand);
    const echoScreenOutputs = findStandaloneLine(
      echoScreenProbe.screen, EXPECTED_ECHO);
    log('assertion: screenText() 包含本地命令行回显 ' +
      JSON.stringify(echoScreenLines.slice(-1)[0].trim()) +
      ' and an independent guest output row ' +
      JSON.stringify(echoScreenOutputs.slice(-1)[0].trim()));
    log('assertion: localEchoText() contains ' + JSON.stringify(echoCommand) +
      ' (pendingLine=' + JSON.stringify(echoScreenProbe.pendingLine) + ')');
    log('assertion: guest transcript has exact output line ' +
      JSON.stringify(EXPECTED_ECHO) + ' (raw line ' +
      JSON.stringify(echoLines.slice(-1)[0].trim()) +
      ') and no echoed command line');

    // ---- command 2: help (page-local UI; must not reach the guest) --------
    const beforeHelp = await probeSafe(cdp);
    const helpMark = beforeHelp ? beforeHelp.textLen : echoProbe.textLen;
    const helpTyped = await typeInPage(cdp, 'help\r');
    if (typeof helpTyped === 'string' && helpTyped.startsWith('ERR:')) {
      throw new Error('window.__ALPINE.type("help\\r") failed: ' + helpTyped);
    }
    log('typed via window.__ALPINE.type("help\\\\r") -> bytes queued=' +
      JSON.stringify(helpTyped));
    const helpProbe = await waitFor(
      cdp,
      (value) => {
        if (!value.hasAlpine || !value.status) return false;
        const screen = String(value.screen || '');
        return screen.includes('[help]') &&
          new RegExp('BusyBox applets in this image \\(' +
            EXPECTED_APPLET_COUNT + '\\):').test(screen) &&
          /apk-tools 2\.14\.13/.test(screen) &&
          /\/repo\/wasm/.test(screen) &&
          /Official Alpine x86_64 packages are NOT usable/.test(screen) &&
          /\bgit\b/.test(screen) && /\bwget\b/.test(screen) &&
          /\bifconfig\b/.test(screen) && /\bping\b/.test(screen) &&
          /\bcurl\b/.test(screen) && /\bTab\b/.test(screen) &&
          /LS_COLORS/.test(screen) && /agent\.html/.test(screen) &&
          String(value.localEcho || '').includes('help') &&
          String(value.pendingLine || '') === '';
      },
      COMMAND_TIMEOUT_MS,
      'page-local [help] with ' + EXPECTED_APPLET_COUNT +
        ' applets, apk, /repo/wasm, curl, ifconfig/ping, Tab, LS_COLORS, ' +
        'agent.html and the x86_64 note'
    );
    const helpScreen = String(helpProbe.screen || '');
    const helpHeaderLine = findLine(
      helpScreen, /BusyBox applets in this image \(\d+\):/).slice(-1)[0] || '';
    if (!new RegExp('\\(' + EXPECTED_APPLET_COUNT + '\\):').test(helpHeaderLine)) {
      throw new Error('local help does not list ' + EXPECTED_APPLET_COUNT +
        ' applets: ' + JSON.stringify(helpHeaderLine.trim()));
    }
    const helpApkLine = findLine(
      helpScreen, /apk-tools 2\.14\.13/).slice(-1)[0] || '';
    const helpRepoLine = findLine(helpScreen, /\/repo\/wasm/).slice(-1)[0] || '';
    const helpX86Line = findLine(
      helpScreen, /Official Alpine x86_64 packages are NOT usable/).slice(-1)[0] || '';
    const helpMissingLine = findLine(
      helpScreen, /Not in this (?:wasm )?image:.*\bgit\b/).slice(-1)[0] || '';
    if (!helpApkLine || !helpRepoLine || !helpX86Line) {
      throw new Error('local help does not explain apk, /repo/wasm and x86 limits: ' +
        JSON.stringify(tailLines(helpScreen, 30)));
    }
    const helpToolLines = [
      findLine(helpScreen, /\bifconfig\b/).slice(-1)[0] || '',
      findLine(helpScreen, /\bping\b/).slice(-1)[0] || '',
      findLine(helpScreen, /\bcurl\b/).slice(-1)[0] || '',
      findLine(helpScreen, /\bTab\b/).slice(-1)[0] || '',
      findLine(helpScreen, /LS_COLORS/).slice(-1)[0] || '',
      findLine(helpScreen, /agent\.html/).slice(-1)[0] || '',
    ];
    if (helpToolLines.some((line) => !line)) {
      throw new Error('local help does not mention ifconfig/ping/curl/Tab/' +
        'LS_COLORS/agent.html: ' + JSON.stringify(tailLines(helpScreen, 40)));
    }
    if (!helpMissingLine || /\bwget\b/.test(helpMissingLine)) {
      throw new Error('local help must list only git as missing ' +
        '(wget is built in): ' + JSON.stringify(tailLines(helpScreen, 30)));
    }
    if (String(helpProbe.text || '').includes('[help]')) {
      throw new Error('guest transcript contains page-only [help] output');
    }
    const helpGuestCommandLines =
      findPromptCommandLine(freshText(helpProbe, helpMark), 'help');
    if (helpGuestCommandLines.length) {
      throw new Error('guest transcript contains the page-local help command: ' +
        JSON.stringify(helpGuestCommandLines.slice(-1)[0].trim()));
    }
    log('assertion: screenText() shows page-local [help] with ' +
      JSON.stringify(helpHeaderLine.trim()) + ', ' +
      JSON.stringify(helpApkLine.trim()) + ', ' +
      JSON.stringify(helpRepoLine.trim()) + ', ' +
      JSON.stringify(helpX86Line.trim()) + ' and ' +
      JSON.stringify(helpMissingLine.trim()));
    log('assertion: help names ifconfig/ping/curl/Tab/LS_COLORS/agent.html: ' +
      JSON.stringify(helpToolLines.map((line) => line.trim())));
    log('assertion: guest transcript (termText) contains no [help] and never ' +
      'received the "help" line (page-local UI only)');

    // ---- command 3: ls /bin ----------------------------------------------
    const beforeLs = await probeSafe(cdp);
    const lsMark = beforeLs ? beforeLs.textLen : helpProbe.textLen;
    const lsProbe = await runGuestCommand(
      cdp,
      'ls /bin\r',
      lsMark,
      (text) => findLine(text, /\bbusybox\b/).length > 0,
      'ls /bin guest output containing busybox'
    );
    const lsLines = findLine(freshText(lsProbe, lsMark), /\bbusybox\b/);
    if (!lsLines.length) throw new Error('ls /bin output does not contain busybox');
    log('assertion: ls /bin guest output contains busybox: ' +
      JSON.stringify(lsLines.slice(-2).map((line) => line.trim())));

    // ---- command 4: ls / (the deployed image root must not be empty) -----
    const beforeRoot = await probeSafe(cdp);
    const rootMark = beforeRoot ? beforeRoot.textLen : lsProbe.textLen;
    const ROOT_ENTRIES = ['bin', 'dev', 'etc', 'home', 'proc', 'root', 'tmp'];
    await typeWithCdp(cdp, 'ls /\r');
    log('typed via CDP key events: "ls /\\\\r"');
    const rootProbe = await waitFor(
      cdp,
      (value) => value.hasAlpine && value.status &&
        ROOT_ENTRIES.every((name) =>
          findLine(freshText(value, rootMark), new RegExp('\\b' + name + '\\b'))
            .length > 0),
      COMMAND_TIMEOUT_MS,
      'ls / guest output listing ' + ROOT_ENTRIES.join(',')
    );
    const rootFresh = freshText(rootProbe, rootMark);
    const missingRootEntries = ROOT_ENTRIES.filter((name) =>
      !findLine(rootFresh, new RegExp('\\b' + name + '\\b')).length);
    if (missingRootEntries.length) {
      throw new Error('ls / is missing image roots ' +
        JSON.stringify(missingRootEntries) + '; guest tail:\n' +
        truncate(tailLines(rootFresh, 25), 2500));
    }
    if (!findPromptCommandLine(rootProbe.screen, 'ls /').length) {
      throw new Error('local echo of "ls /" not found on the live screen; tail:\n' +
        truncate(tailLines(rootProbe.screen, 30), 2500));
    }
    log('assertion: ls / listed ' + ROOT_ENTRIES.join(',') +
      ' (guest lines ' +
      JSON.stringify(findLine(rootFresh,
        /\b(?:bin|dev|etc|home|proc|root|tmp)\b/)
        .slice(-2).map((line) => line.trim())) + ')');

    // ---- command 5: cd /home + pwd ---------------------------------------
    const beforeCd = await probeSafe(cdp);
    const cdMark = beforeCd ? beforeCd.textLen : rootProbe.textLen;
    await typeWithCdp(cdp, 'cd /home\r');
    log('typed via CDP key events: "cd /home\\\\r"');
    // Type pwd only after ash has printed the prompt for cd, exactly like a
    // person would; otherwise the local echo can land before the prompt and
    // the screen row is a bare "pwd" rather than "/home # pwd".  The last
    // non-empty row must now end in "/home #"; the guest may concatenate two
    // prompt writes without a newline, so don't require the row to be exactly
    // the prompt.
    await waitFor(
      cdp,
      (value) => {
        if (!value.hasAlpine || !value.status) return false;
        const rows = linesOf(value.screen || '');
        const cdRow = rows.findIndex((line) =>
          stripPromptPrefix(line) === 'cd /home');
        const after = rows.slice(cdRow + 1).filter((line) => line.trim());
        return cdRow >= 0 && after.length > 0 &&
          after[after.length - 1].trim().endsWith('/home #');
      },
      COMMAND_TIMEOUT_MS,
      'ash prompt /home # after cd /home'
    );
    await typeWithCdp(cdp, 'pwd\r');
    log('typed via CDP key events: "pwd\\\\r"');
    const cdProbe = await waitFor(
      cdp,
      (value) => value.hasAlpine && value.status &&
        findGuestOutputLine(freshText(value, cdMark), '/home').length > 0,
      COMMAND_TIMEOUT_MS,
      'pwd guest output /home after cd /home'
    );
    const cdFresh = freshText(cdProbe, cdMark);
    const cdErrors = findLine(cdFresh,
      /can't cd|No such file|not a directory|RuntimeError|trap/i);
    if (cdErrors.length) {
      throw new Error('cd /home reported an error or trap: ' +
        JSON.stringify(cdErrors.slice(-3)) + '\nscreen tail:\n' +
        truncate(tailLines(cdProbe.screen, 30), 2500));
    }
    if (!findPromptCommandLine(cdProbe.screen, 'cd /home').length ||
        !findPromptCommandLine(cdProbe.screen, 'pwd').length) {
      throw new Error('local echo of cd /home or pwd missing on the live ' +
        'screen; tail:\n' + truncate(tailLines(cdProbe.screen, 30), 2500));
    }
    log('assertion: cd /home -> pwd guest line ' +
      JSON.stringify(findGuestOutputLine(cdFresh, '/home').slice(-1)[0].trim()));

    // ---- command 6: ls /home (the shell is still alive) ------------------
    const beforeHome = await probeSafe(cdp);
    const homeMark = beforeHome ? beforeHome.textLen : cdProbe.textLen;
    await typeWithCdp(cdp, 'ls /home\r');
    log('typed via CDP key events: "ls /home\\\\r"');
    const homeProbe = await waitFor(
      cdp,
      (value) => value.hasAlpine && value.status &&
        findLine(freshText(value, homeMark), /\buser\b/).length > 0,
      COMMAND_TIMEOUT_MS,
      'ls /home guest output containing user'
    );
    const homeFresh = freshText(homeProbe, homeMark);
    const homeLines = findLine(homeFresh, /\buser\b/);
    if (!homeLines.length) throw new Error('ls /home output does not contain user');
    log('assertion: ls /home guest output contains user: ' +
      JSON.stringify(homeLines.slice(-2).map((line) => line.trim())));

    // ---- command 6b: ifconfig lo (guest loopback only) -------------------
    const beforeIfconfig = await probeSafe(cdp);
    const ifconfigMark = beforeIfconfig
      ? beforeIfconfig.textLen : homeProbe.textLen;
    const ifconfigProbe = await runGuestCommand(
      cdp,
      'ifconfig lo\r',
      ifconfigMark,
      (text) => IF_CONFIG_LO_RE.test(text) && /\bUP\b/.test(text) &&
        /\bLOOPBACK\b/.test(text),
      'ifconfig lo 127.0.0.1/UP/LOOPBACK'
    );
    const ifconfigFresh = freshText(ifconfigProbe, ifconfigMark);
    if (!/255\.0\.0\.0/.test(ifconfigFresh)) {
      throw new Error('ifconfig lo printed no /8 netmask: ' +
        truncate(tailLines(ifconfigFresh, 20), 2500));
    }
    if (/\beth[0-9]+\b/.test(ifconfigFresh)) {
      throw new Error('ifconfig invented a non-loopback NIC: ' +
        JSON.stringify(findLine(ifconfigFresh, /\beth[0-9]+\b/).slice(0, 2)));
    }
    if (/RuntimeError|VfsError|not found|trap/i.test(ifconfigFresh)) {
      throw new Error('ifconfig lo failed or crashed: ' +
        truncate(tailLines(ifconfigFresh, 20), 2500));
    }
    log('assertion: ifconfig lo -> ' + JSON.stringify(
      findLine(ifconfigFresh, /127\.0\.0\.1/).slice(-1)[0].trim()) +
      ' (virtual loopback only)');

    // ---- command 7: apk --version ----------------------------------------
    const beforeApkVersion = await probeSafe(cdp);
    const apkVersionMark = beforeApkVersion
      ? beforeApkVersion.textLen : homeProbe.textLen;
    const apkVersionProbe = await runGuestCommand(
      cdp,
      'apk --version\r',
      apkVersionMark,
      (text) => findGuestOutputLine(text, APK_VERSION).length > 0,
      'apk --version line ' + JSON.stringify(APK_VERSION)
    );
    const apkVersionFresh = freshText(apkVersionProbe, apkVersionMark);
    if (/RuntimeError|VfsError|not found|can't execute/.test(apkVersionFresh)) {
      throw new Error('apk --version reported a shell/trap failure: ' +
        truncate(tailLines(apkVersionFresh, 20), 2500));
    }
    log('assertion: apk --version -> ' + JSON.stringify(
      findGuestOutputLine(apkVersionFresh, APK_VERSION).slice(-1)[0].trim()));

    // ---- command 8: apk add hello ----------------------------------------
    const beforeApkAdd = await probeSafe(cdp);
    const apkAddMark = beforeApkAdd ? beforeApkAdd.textLen : apkVersionProbe.textLen;
    const apkAddProbe = await runGuestCommand(
      cdp,
      APK_ADD_COMMAND + '\r',
      apkAddMark,
      (text) => linesOf(text).some((line) => APK_INSTALL_RE.test(line)),
      'apk add "Installing hello (1.0-r0)"'
    );
    const apkAddFresh = freshText(apkAddProbe, apkAddMark);
    if (!/OK:\s+\d+\s+MiB in 1 packages/.test(apkAddFresh)) {
      throw new Error('apk add did not print "OK: ... in 1 packages"; tail:\n' +
        truncate(tailLines(apkAddFresh, 25), 2500));
    }
    if (/RuntimeError|VfsError|unable to select|not found/.test(apkAddFresh)) {
      throw new Error('apk add reported a failure: ' +
        truncate(tailLines(apkAddFresh, 25), 2500));
    }
    log('assertion: apk add line ' + JSON.stringify(
      linesOf(apkAddFresh).find((line) => APK_INSTALL_RE.test(line)).trim()) +
      ' plus "OK: ... in 1 packages"');

    // ---- command 9: hello (unpacked wasm payload) ------------------------
    const beforeHello = await probeSafe(cdp);
    const helloMark = beforeHello ? beforeHello.textLen : apkAddProbe.textLen;
    const helloProbe = await runGuestCommand(
      cdp,
      'hello\r',
      helloMark,
      (text) => findGuestOutputLine(text, HELLO_LINE).length > 0,
      'hello output ' + JSON.stringify(HELLO_LINE)
    );
    const helloFresh = freshText(helloProbe, helloMark);
    if (/not found|can't execute|RuntimeError|VfsError/.test(helloFresh)) {
      throw new Error('hello reported a shell/trap failure: ' +
        truncate(tailLines(helloFresh, 20), 2500));
    }
    log('assertion: hello printed ' + JSON.stringify(
      findGuestOutputLine(helloFresh, HELLO_LINE).slice(-1)[0].trim()));

    // ---- command 10: apk info lists hello --------------------------------
    const beforeApkInfo = await probeSafe(cdp);
    const apkInfoMark = beforeApkInfo ? beforeApkInfo.textLen : helloProbe.textLen;
    const apkInfoProbe = await runGuestCommand(
      cdp,
      'apk info\r',
      apkInfoMark,
      (text) => findGuestOutputLine(text, 'hello').length > 0,
      'apk info output listing hello'
    );
    const apkInfoFresh = freshText(apkInfoProbe, apkInfoMark);
    if (/RuntimeError|VfsError|not found|can't execute/.test(apkInfoFresh)) {
      throw new Error('apk info reported a shell/trap failure: ' +
        truncate(tailLines(apkInfoFresh, 20), 2500));
    }
    log('assertion: apk info listed hello');

    // ---- command 11: apk del hello ---------------------------------------
    const beforeApkDel = await probeSafe(cdp);
    const apkDelMark = beforeApkDel ? beforeApkDel.textLen : apkInfoProbe.textLen;
    const apkDelProbe = await runGuestCommand(
      cdp,
      'apk del hello\r',
      apkDelMark,
      (text) => linesOf(text).some((line) => APK_PURGE_RE.test(line)) &&
        /OK:\s+\d+\s+MiB in 0 packages/.test(text),
      'apk del "Purging hello (1.0-r0)" plus "OK: ... in 0 packages"'
    );
    const apkDelFresh = freshText(apkDelProbe, apkDelMark);
    if (!/OK:\s+\d+\s+MiB in 0 packages/.test(apkDelFresh)) {
      throw new Error('apk del did not print "OK: ... in 0 packages"; tail:\n' +
        truncate(tailLines(apkDelFresh, 25), 2500));
    }
    if (/RuntimeError|VfsError|not found|can't execute/.test(apkDelFresh)) {
      throw new Error('apk del reported a shell/trap failure: ' +
        truncate(tailLines(apkDelFresh, 25), 2500));
    }
    log('assertion: apk del line ' + JSON.stringify(
      linesOf(apkDelFresh).find((line) => APK_PURGE_RE.test(line)).trim()) +
      ' plus "OK: ... in 0 packages"');

    // ---- command 12: real external HTTPS through the public relay --------
    /*
     * No mock server and no host-side download: BusyBox wget runs inside the
     * wasm guest, DNS goes through DoH, TCP goes through the live public
     * relay, and TLS terminates in the guest.  Wait for the body row and the
     * returning ash prompt so a truncated body is not accepted.  A terminal
     * failure (bad address / can't connect / connection refused) is also
     * accepted by the predicate, but only so the checker reports it
     * immediately after the wait instead of burning the whole budget.
     */
    const beforeExternal = await probeSafe(cdp);
    const externalMark = beforeExternal
      ? beforeExternal.textLen : apkDelProbe.textLen;
    const externalProbe = await runGuestCommand(
      cdp,
      EXTERNAL_WGET_COMMAND + '\r',
      externalMark,
      (text) => endsWithPrompt(text) &&
        (text.includes(EXAMPLE_DOMAIN_MARKER) ||
          WGET_FAILURE_RE.test(text)),
      'real external HTTPS wget body "' + EXAMPLE_DOMAIN_MARKER +
        '" and returning prompt',
      EXTERNAL_WGET_TIMEOUT_MS
    );
    const externalFresh = freshText(externalProbe, externalMark);
    const externalErrorLines = findLine(externalFresh, WGET_FAILURE_RE);
    if (externalErrorLines.length) {
      throw new Error('external wget through the live public relay ' +
        JSON.stringify(EXPECTED_PUBLIC_RELAY) + ' failed: ' +
        JSON.stringify(externalErrorLines.slice(-3)
          .map((line) => line.trim())) + '\ntranscript tail:\n' +
        truncate(tailLines(externalFresh, 30), 3000));
    }
    if (!externalFresh.includes(EXAMPLE_DOMAIN_MARKER)) {
      throw new Error('external wget printed no "' + EXAMPLE_DOMAIN_MARKER +
        '" body; transcript tail:\n' +
        truncate(tailLines(externalFresh, 30), 3000));
    }
    const externalBodyLines = findLine(
      externalFresh, new RegExp(escapeRegExp(EXAMPLE_DOMAIN_MARKER)));
    const externalPromptLine = linesOf(externalFresh)
      .filter((line) => PROMPT_TAIL_RE.test(line)).slice(-1)[0] || '';
    for (const line of externalBodyLines.slice(-3)) {
      log('guest wget external: ' +
        JSON.stringify(stripPromptPrefix(line).trim()));
    }
    log('assertion: real external https://example.com/ through the public ' +
      'relay returned "' + EXAMPLE_DOMAIN_MARKER + '" (' +
      externalBodyLines.length + ' body line(s)), no bad-address/connect ' +
      'error, and the prompt returned: ' +
      JSON.stringify(externalPromptLine.trim()));

    // ---- command 13: curl front end over the real /bin/wget -------------
    const beforeCurl = await probeSafe(cdp);
    const curlMark = beforeCurl ? beforeCurl.textLen : externalProbe.textLen;
    const curlProbe = await runGuestCommand(
      cdp,
      EXTERNAL_CURL_COMMAND + '\r',
      curlMark,
      (text) => endsWithPrompt(text) &&
        (text.includes(EXAMPLE_DOMAIN_MARKER) || WGET_FAILURE_RE.test(text)),
      'real external HTTPS curl body "' + EXAMPLE_DOMAIN_MARKER +
        '" and returning prompt',
      EXTERNAL_WGET_TIMEOUT_MS
    );
    const curlFresh = freshText(curlProbe, curlMark);
    const curlErrorLines = findLine(curlFresh, WGET_FAILURE_RE);
    if (curlErrorLines.length) {
      throw new Error('external curl through the live public relay ' +
        JSON.stringify(EXPECTED_PUBLIC_RELAY) + ' failed: ' +
        JSON.stringify(curlErrorLines.slice(-3)
          .map((line) => line.trim())) + '\ntranscript tail:\n' +
        truncate(tailLines(curlFresh, 30), 3000));
    }
    if (/unsupported option|not found|No such file/i.test(curlFresh)) {
      throw new Error('curl is not usable in the live guest; tail:\n' +
        truncate(tailLines(curlFresh, 30), 3000));
    }
    if (!curlFresh.includes(EXAMPLE_DOMAIN_MARKER)) {
      throw new Error('external curl printed no "' + EXAMPLE_DOMAIN_MARKER +
        '" body; transcript tail:\n' +
        truncate(tailLines(curlFresh, 30), 3000));
    }
    const curlBodyLines = findLine(
      curlFresh, new RegExp(escapeRegExp(EXAMPLE_DOMAIN_MARKER)));
    log('assertion: curl -sS https://example.com/ through the public relay ' +
      'returned "' + EXAMPLE_DOMAIN_MARKER + '" (' + curlBodyLines.length +
      ' body line(s)) and the prompt returned');

    // ---- command 13b: qq.com through the same real public relay ----------
    /*
     * This is the public-page regression from the report: the guest reached
     * the relay, relay nginx answered 503 because `limit_conn uya_relay_conn`
     * was exhausted, and BusyBox wget printed "Host is unreachable".  The only
     * acceptable evidence now is the guest's own status row `QQ-RC=0`, a
     * returned ash prompt, and no unreachable / can't-connect / 503 /
     * connection-limit row in the fresh transcript.  The request goes through
     * the real /public/connect endpoint with real TLS to qq.com; nothing is
     * echoed locally and no body is faked.
     */
    const beforeQq = await probeSafe(cdp);
    const qqMark = beforeQq ? beforeQq.textLen : curlProbe.textLen;
    const qqProbe = await runGuestCommand(
      cdp,
      QQ_COMMAND + '\r',
      qqMark,
      (text) => endsWithPrompt(text) &&
        (findGuestOutputLine(text, QQ_RC_OK).length > 0 ||
          QQ_FAILURE_RE.test(text)),
      'exact guest output line ' + QQ_RC_OK + ' for https://qq.com/ and a ' +
        'returning prompt',
      EXTERNAL_WGET_TIMEOUT_MS
    );
    const qqFresh = freshText(qqProbe, qqMark);
    const qqFailureLines = findLine(qqFresh, QQ_FAILURE_RE);
    if (qqFailureLines.length) {
      throw new Error('https://qq.com/ through the live public relay ' +
        JSON.stringify(EXPECTED_PUBLIC_RELAY) + ' hit the reported ' +
        'unreachable/503/connection-limit symptom: ' +
        JSON.stringify(qqFailureLines.slice(-3).map((line) => line.trim())) +
        '\ntranscript tail:\n' + truncate(tailLines(qqFresh, 30), 3000));
    }
    const qqRcLines = findGuestOutputLine(qqFresh, QQ_RC_OK);
    if (!qqRcLines.length) {
      const guestRcLines = findLine(qqFresh, /^QQ-RC=\d+$/);
      throw new Error('the live guest printed no exact ' +
        JSON.stringify(QQ_RC_OK) + ' line for https://qq.com/ (guest status ' +
        'lines: ' + JSON.stringify(guestRcLines.slice(-3)
          .map((line) => line.trim())) + '); transcript tail:\n' +
        truncate(tailLines(qqFresh, 30), 3000));
    }
    if (!endsWithPrompt(qqFresh)) {
      throw new Error('the ash prompt did not return after the qq.com wget; ' +
        'tail:\n' + truncate(tailLines(qqFresh, 25), 2500));
    }
    const qqScreenEcho = findPromptCommandLine(qqProbe.screen, QQ_COMMAND);
    if (!qqScreenEcho.length) {
      throw new Error('local echo of ' + JSON.stringify(QQ_COMMAND) +
        ' missing on the live screen; tail:\n' +
        truncate(tailLines(qqProbe.screen, 30), 2500));
    }
    log('assertion: real https://qq.com/ through the public relay printed the ' +
      'exact guest output line ' +
      JSON.stringify(stripPromptPrefix(qqRcLines.slice(-1)[0]).trim()) +
      ', the prompt returned ' + JSON.stringify(lastPromptLine(qqFresh)) +
      ', and the fresh transcript carried no "Host is unreachable", ' +
      '"can\'t connect", 503 or relay limit_conn row');

    // ---- command 14: ping loopback: real RTT, or honest SKIP ------------
    /*
     * The relay may or may not expose the /icmp endpoint.  When it does, the
     * guest must print a real RTT and return to the prompt; when it does not,
     * ping must report a clear unavailable error and this checker prints SKIP
     * with that reason.  A fake RTT is never accepted, and a crash is a
     * failure rather than a skip.
     */
    const beforePing = await probeSafe(cdp);
    const pingMark = beforePing ? beforePing.textLen : curlProbe.textLen;
    const pingProbe = await runGuestCommand(
      cdp,
      PING_COMMAND + '\r',
      pingMark,
      (text) => endsWithPrompt(text) &&
        (/\btime[=<]\s*\d+(?:\.\d+)?\s*ms/i.test(text) ||
          /round-trip[^\n]*\d+(?:\.\d+)?/i.test(text) ||
          ICMP_UNAVAILABLE_RE.test(text)),
      'ping -c 1 127.0.0.1 RTT or a clear unavailable error'
    );
    const pingFresh = freshText(pingProbe, pingMark);
    if (/RuntimeError|VfsError|unreachable|trap/i.test(pingFresh) &&
        !ICMP_UNAVAILABLE_RE.test(pingFresh)) {
      throw new Error('ping crashed the live guest; tail:\n' +
        truncate(tailLines(pingFresh, 25), 2500));
    }
    const pingRttLine = findLine(pingFresh,
      /\btime[=<]\s*\d+(?:\.\d+)?\s*ms/i).slice(-1)[0] ||
      findLine(pingFresh, /round-trip[^\n]*\d+(?:\.\d+)?/i).slice(-1)[0] || '';
    if (pingRttLine) {
      if (!endsWithPrompt(pingFresh)) {
        throw new Error('ping printed an RTT but no ash prompt returned; tail:\n' +
          truncate(tailLines(pingFresh, 25), 2500));
      }
      log('assertion: ping -c 1 127.0.0.1 -> ' +
        JSON.stringify(stripPromptPrefix(pingRttLine).trim()) +
        ' and the prompt returned');
    } else {
      const reasonLine = findLine(pingFresh, ICMP_UNAVAILABLE_RE)
        .slice(-1)[0] || '';
      if (/applet not found|ping: not found/i.test(pingFresh) ||
          !reasonLine) {
        throw new Error('ping printed neither a real RTT nor a clear ' +
          'unavailable error; tail:\n' +
          truncate(tailLines(pingFresh, 25), 2500));
      }
      log('SKIP: ping -c 1 127.0.0.1 produced no ICMP RTT from the live ' +
        'relay (no fake RTT is asserted); guest reason: ' +
        JSON.stringify(stripPromptPrefix(reasonLine).trim()));
    }


    // ---- evidence ---------------------------------------------------------
    const final = await probeSafe(cdp) || apkDelProbe;
    const finalStatus = final.status || status;
    const finalEnv = finalStatus.workerEnv || env;
    const guestOutBytes = Number(finalStatus.guestOutBytes ||
      (finalStatus.stats && finalStatus.stats.guestOutBytes) || 0);
    const guestInBytes = Number(finalStatus.guestInBytes ||
      (finalStatus.stats && finalStatus.stats.guestInBytes) || 0);
    if (!(guestOutBytes > 0)) {
      throw new Error('guest output byte counter is not positive: ' +
        JSON.stringify(finalStatus.guestOutBytes));
    }
    log('page url: ' + final.href);
    log('crossOriginIsolated: window=' + final.coi +
      ' worker=' + finalEnv.crossOriginIsolated);
    log('worker scope: ' + finalEnv.scope +
      ' (hasWindow=' + finalEnv.hasWindow +
      ', sharedArrayBuffer=' + finalEnv.sharedArrayBuffer + ')');
    log('service worker: controller=' + JSON.stringify(final.swController) +
      ' state=' + JSON.stringify(final.b0));
    log('public relay: ' + JSON.stringify(bridgeRelay) +
      ' (config.js relayUrl ' + JSON.stringify(live.relay) + ')');
    log('image sha256: ' + (workerBusybox.sha256 || live.busyboxSha256) +
      ' (busybox ' + (workerBusybox.bytes || live.busyboxBytes) + ' bytes)');
    log('guest bytes: in=' + guestInBytes + ' out=' + guestOutBytes +
      ' readCalls=' + finalStatus.readCalls +
      ' waitCalls=' + finalStatus.waitCalls);
    log('worker stages: ' + JSON.stringify(finalStatus.stage));
    log('guest stats: ' + JSON.stringify(finalStatus.stats || null));
    const finalScreen = String(final.screen || '');
    const finalEchoScreen = findPromptCommandLine(finalScreen, echoCommand);
    const finalHelpScreen = findLine(
      finalScreen,
      new RegExp('BusyBox applets in this image \\(' +
        EXPECTED_APPLET_COUNT + '\\):'));
    const finalRootScreen = findPromptCommandLine(finalScreen, 'ls /');
    const finalCdScreen = findPromptCommandLine(finalScreen, 'cd /home');
    const finalPwdScreen = findPromptCommandLine(finalScreen, 'pwd');
    const finalApkVersionScreen = findLine(
      finalScreen, new RegExp(escapeRegExp(APK_VERSION)));
    const finalApkAddScreen = findLine(finalScreen, APK_INSTALL_RE);
    const finalHelloScreen = findLine(
      finalScreen, new RegExp(escapeRegExp(HELLO_LINE)));
    const finalApkDelScreen = findLine(finalScreen, APK_PURGE_RE);
    const finalWgetScreen = findPromptCommandLine(
      finalScreen, EXTERNAL_WGET_COMMAND);
    const finalWgetBody = findLine(
      finalScreen, new RegExp(escapeRegExp(EXAMPLE_DOMAIN_MARKER)));
    if (!finalEchoScreen.length || !finalHelpScreen.length ||
        !finalRootScreen.length || !finalCdScreen.length ||
        !finalPwdScreen.length || !finalApkVersionScreen.length ||
        !finalApkAddScreen.length || !finalHelloScreen.length ||
        !finalApkDelScreen.length || !finalWgetScreen.length ||
        !finalWgetBody.length) {
      throw new Error('final screenText() no longer shows the local command ' +
        'line echo, [help], ls /, cd /home, pwd, the apk lifecycle and the ' +
        'external wget command/body: ' +
        JSON.stringify(tailLines(finalScreen, 60)));
    }
    const finalGuestEcho = findPromptCommandLine(
      String(final.text || ''), echoCommand);
    const finalGuestHelp = String(final.text || '').includes('[help]');
    const finalGuestApkVersion = findLine(
      String(final.text || ''), new RegExp(escapeRegExp(APK_VERSION)));
    const finalGuestApkAdd = findLine(String(final.text || ''), APK_INSTALL_RE);
    const finalGuestHello = findGuestOutputLine(
      String(final.text || ''), HELLO_LINE);
    const finalGuestApkDel = findLine(String(final.text || ''), APK_PURGE_RE);
    const finalGuestWget = findLine(
      String(final.text || ''), new RegExp(escapeRegExp(EXAMPLE_DOMAIN_MARKER)));
    const finalGuestWgetErrors = findLine(
      String(final.text || ''), WGET_FAILURE_RE);
    if (finalGuestEcho.length || finalGuestHelp) {
      throw new Error('guest transcript leaked page-local UI: echoedCommand=' +
        JSON.stringify(finalGuestEcho.slice(-1)) +
        ' [help]=' + finalGuestHelp);
    }
    if (finalGuestWgetErrors.length) {
      throw new Error('guest transcript contains an external-network error: ' +
        JSON.stringify(finalGuestWgetErrors.slice(-3)
          .map((line) => line.trim())));
    }
    if (!finalGuestApkVersion.length || !finalGuestApkAdd.length ||
        !finalGuestHello.length || !finalGuestApkDel.length ||
        !finalGuestWget.length) {
      throw new Error('guest transcript lost the apk lifecycle or external ' +
        'wget output: ' +
        JSON.stringify({
          version: finalGuestApkVersion.length,
          install: finalGuestApkAdd.length,
          hello: finalGuestHello.length,
          purge: finalGuestApkDel.length,
          externalWget: finalGuestWget.length,
        }));
    }
    log('assertion: apk lifecycle present in the guest transcript: ' +
      JSON.stringify(finalGuestApkVersion.slice(-1)[0].trim()) + ', ' +
      JSON.stringify(finalGuestApkAdd.slice(-1)[0].trim()) + ', ' +
      JSON.stringify(finalGuestHello.slice(-1)[0].trim()) + ', ' +
      JSON.stringify(finalGuestApkDel.slice(-1)[0].trim()));
    log('assertion: real external wget body present in the guest transcript: ' +
      JSON.stringify(finalGuestWget.slice(-1)[0].trim()));
    log('assertion: 包含本地命令行回显 ' +
      JSON.stringify(finalEchoScreen.slice(-1)[0].trim()) +
      ' on screenText(); page-local [help] ' +
      JSON.stringify(finalHelpScreen.slice(-1)[0].trim()) +
      ' is not in termText()');
    log('assertion: screenText() kept ls /, cd /home and pwd local echoes ' +
      'plus the external wget/curl bodies; guest transcript kept the ' +
      'independent output line ' +
      JSON.stringify(EXPECTED_ECHO) + ', ls /bin busybox, ls / roots, ' +
      'cd/pwd /home, ls /home user, ifconfig lo, the real apk lifecycle ' +
      '(version, Installing hello, hello from wasm apk, Purging hello), and ' +
      'the external https://example.com/ "' + EXAMPLE_DOMAIN_MARKER +
      '" body through the public relay; no local echo/[help] leaked');
    log('screen tail (screenText, includes local command line echo + page help):');
    const screenTail = tailLines(finalScreen, 80).trimEnd();
    if (screenTail) console.log(screenTail);
    log('guest transcript tail (termText, guest bytes only):');
    const transcriptTail = tailLines(final.text, 40).trimEnd();
    if (transcriptTail) console.log(transcriptTail);

    // ---- command 15: unbounded ping must stop on a real Ctrl+C -----------
    /*
     * This runs after the final-screen evidence above on purpose: an
     * unbounded ping legitimately floods thousands of "recvfrom" rows, which
     * scrolls every earlier command row out of the terminal's scrollback.  The
     * final screenText()/termText() evidence is therefore captured first, and
     * only this section is responsible for the flood/interrupt window.
     *
     * `ping 127.0.0.1` without -c never reads stdin: it loops on its raw ICMP
     * socket, and every echo goes through the live public relay's real /icmp
     * endpoint (there is no test echo endpoint and no synthetic RTT here).  A
     * terminal interrupt is a line-discipline action taken when the 0x03 byte
     * arrives, so a foreground process that is not blocked in read(0) must
     * still receive SIGINT.  A page/Worker that only consumes 0x03 inside
     * ttyRead() leaves the byte queued and the unbounded ping floods
     * "recvfrom: Resource temporarily unavailable" forever.  This section runs
     * that exact loop on the deployed page, sends a real Ctrl+C byte through
     * window.__ALPINE.type(), and requires the prompt, a quiet guest and a
     * working shell afterwards.  Only the real public ICMP path is acceptable:
     * when the bounded ping above reported no RTT, the section is an honest
     * SKIP instead of a fake.
     */
    if (!pingRttLine) {
      log('SKIP: unbounded ping Ctrl+C regression not asserted because the ' +
        'live public relay exposed no ICMP RTT for ping -c 1 127.0.0.1 ' +
        '(see the ICMP SKIP above); no fake RTT or test echo endpoint is used');
    } else {
      const beforeUnbounded = await probeSafe(cdp);
      const unboundedMark = beforeUnbounded
        ? beforeUnbounded.textLen : pingProbe.textLen;
      const unboundedTyped = await typeInPage(cdp, UNBOUNDED_PING_COMMAND + '\r');
      if (typeof unboundedTyped === 'string' && unboundedTyped.startsWith('ERR:')) {
        throw new Error('window.__ALPINE.type("ping 127.0.0.1\\r") failed: ' +
          unboundedTyped);
      }
      log('typed via window.__ALPINE.type(' +
        JSON.stringify(UNBOUNDED_PING_COMMAND + '\r') + ') -> bytes queued=' +
        JSON.stringify(unboundedTyped) + ' (no -c)');
      // The banner is the first guest row of the new ping.  Record it, then
      // the first relay-measured RTT (or the busy flood), as soon as they
      // appear: an honest EAGAIN flood can push both out of the 200k
      // transcript tail before the Ctrl+C byte is processed.
      const pingBannerProbe = await waitFor(
        cdp,
        (value) => {
          const fresh = freshText(value, unboundedMark);
          return PING_BANNER_RE.test(fresh) || PING_FLOOD_RE.test(fresh);
        },
        COMMAND_TIMEOUT_MS,
        'unbounded ping 127.0.0.1 banner (or its recvfrom flood)'
      );
      const bannerFresh = freshText(pingBannerProbe, unboundedMark);
      const runningBanner =
        findLine(bannerFresh, PING_BANNER_RE).slice(-1)[0] || '';

      const pingRunning = await waitFor(
        cdp,
        (value) => {
          const fresh = freshText(value, unboundedMark);
          // The bug floods recvfrom errors so fast that the banner can scroll
          // out of the captured tail; a flood row is itself proof that the
          // unbounded ping owns the foreground.  On a healthy ICMP path the
          // first RTT is the relay's real measurement for this same loop.
          return PING_RTT_RE.test(fresh) || PING_FLOOD_RE.test(fresh);
        },
        COMMAND_TIMEOUT_MS,
        'unbounded ping 127.0.0.1 relay-measured RTT (or its recvfrom flood)'
      );
      const runningFresh = freshText(pingRunning, unboundedMark);
      if (endsWithPrompt(runningFresh)) {
        throw new Error('unbounded ping returned a prompt before Ctrl+C, so it ' +
          'never stayed in the foreground; tail:\n' +
          truncate(tailLines(runningFresh, 20), 2500));
      }
      if (/RuntimeError|VfsError|trap/i.test(runningFresh)) {
        throw new Error('unbounded ping crashed the live guest; tail:\n' +
          truncate(tailLines(runningFresh, 20), 2500));
      }
      const runningRtt = findLine(runningFresh, PING_RTT_RE).slice(-1)[0] || '';
      const runningFlood = findLine(runningFresh, PING_FLOOD_RE);
      log('assertion: unbounded ping 127.0.0.1 is running: banner=' +
        JSON.stringify(stripPromptPrefix(runningBanner).trim()) +
        ' rtt=' + JSON.stringify(stripPromptPrefix(runningRtt).trim()) +
        ' floodLines=' + runningFlood.length);

      // A real Ctrl+C byte through the page's own input path, not CDP keys.
      const ctrlCTyped = await typeInPage(cdp, '\x03');
      if (typeof ctrlCTyped === 'string' && ctrlCTyped.startsWith('ERR:')) {
        throw new Error('window.__ALPINE.type("\\x03") failed: ' + ctrlCTyped);
      }
      log('sent Ctrl+C byte through window.__ALPINE.type("\\u0003") while ' +
        'unbounded ping was running -> bytes queued=' +
        JSON.stringify(ctrlCTyped));

      const pingInterrupted = await waitFor(
        cdp,
        (value) => value.hasAlpine && value.status &&
          endsWithPrompt(freshText(value, unboundedMark)),
        CTRL_C_PROMPT_TIMEOUT_MS,
        'ash prompt within ' + (CTRL_C_PROMPT_TIMEOUT_MS / 1000) +
          's after Ctrl+C interrupted the unbounded ping'
      );
      const interruptedFresh = freshText(pingInterrupted, unboundedMark);
      if (/RuntimeError|VfsError|trap/i.test(interruptedFresh)) {
        throw new Error('Ctrl+C on the unbounded ping reported a host ' +
          'failure; tail:\n' + truncate(tailLines(interruptedFresh, 25), 2500));
      }
      log('assertion: Ctrl+C stopped unbounded ping 127.0.0.1 and the ash ' +
        'prompt returned within ' + (CTRL_C_PROMPT_TIMEOUT_MS / 1000) + 's: ' +
        JSON.stringify(lastPromptLine(interruptedFresh)));

      // The interrupt is terminal input, not a request for more replies.  The
      // SAB may still hold already-produced flood bytes, so let the page drain
      // it, then prove the guest is quiet across two settle samples.
      await sleep(PING_SETTLE_MS);
      const settledA = await probeSafe(cdp);
      await sleep(PING_SETTLE_MS);
      const settledB = await probeSafe(cdp);
      if (!settledA || !settledB) {
        throw new Error('page probe became unavailable while checking that ' +
          'the interrupted ping stays quiet');
      }
      const settledFreshA = freshText(settledA, unboundedMark);
      const settledFreshB = freshText(settledB, unboundedMark);
      const floodA = findLine(settledFreshA, PING_FLOOD_RE).length;
      const floodB = findLine(settledFreshB, PING_FLOOD_RE).length;
      const bytesA = guestOutBytesOf(settledA);
      const bytesB = guestOutBytesOf(settledB);
      if (floodB > floodA) {
        throw new Error('ping kept flooding after SIGINT: ' + floodA + ' -> ' +
          floodB + ' recvfrom errors\n' +
          truncate(tailLines(settledFreshB, 20), 2500));
      }
      if (!Number.isFinite(bytesA) || !Number.isFinite(bytesB)) {
        throw new Error('page status has no numeric guestOutBytes, so the ' +
          'interrupted ping cannot be proven quiet: ' +
          JSON.stringify((settledB.status || {}).guestOutBytes));
      }
      if (bytesB !== bytesA) {
        throw new Error('guest kept writing after SIGINT: guestOutBytes ' +
          bytesA + ' -> ' + bytesB + ' across two settle samples\n' +
          truncate(tailLines(settledFreshB, 20), 2500));
      }
      if (!endsWithPrompt(settledFreshB)) {
        throw new Error('ash prompt did not remain after the interrupted ping: ' +
          JSON.stringify(lastPromptLine(settledFreshB)));
      }
      log('assertion: no continuing recvfrom flood after SIGINT (' +
        'floodLines ' + floodA + ' -> ' + floodB + '), guestOutBytes stopped ' +
        'growing (' + bytesA + ' -> ' + bytesB + ' across two settle samples) ' +
        'and the prompt remained ' +
        JSON.stringify(lastPromptLine(settledFreshB)));

      // A subsequent command must still run in the same shell; only the exact
      // guest output line is accepted, and the echoed command line must stay
      // page-local.
      const aliveMark = Number(settledB.textLen) || 0;
      const aliveCommand = 'echo ' + PUBLIC_PING_ALIVE;
      const aliveTyped = await typeInPage(cdp, aliveCommand + '\r');
      if (typeof aliveTyped === 'string' && aliveTyped.startsWith('ERR:')) {
        throw new Error('window.__ALPINE.type(' +
          JSON.stringify(aliveCommand + '\r') + ') failed: ' + aliveTyped);
      }
      log('typed via window.__ALPINE.type(' +
        JSON.stringify(aliveCommand + '\r') + ') -> bytes queued=' +
        JSON.stringify(aliveTyped));
      const aliveProbe = await waitFor(
        cdp,
        (value) => value.hasAlpine && value.status &&
          findGuestOutputLine(freshText(value, aliveMark), PUBLIC_PING_ALIVE)
            .length > 0 &&
          String(value.pendingLine || '') === '',
        COMMAND_TIMEOUT_MS,
        'guest output line ' + PUBLIC_PING_ALIVE +
          ' after the interrupted ping'
      );
      const aliveFresh = freshText(aliveProbe, aliveMark);
      const aliveLines = findGuestOutputLine(aliveFresh, PUBLIC_PING_ALIVE);
      if (!aliveLines.length) {
        throw new Error('no exact guest output line ' + PUBLIC_PING_ALIVE +
          ' after the interrupted ping; tail:\n' +
          truncate(tailLines(aliveFresh, 20), 2500));
      }
      const aliveGuestCommandLines =
        findPromptCommandLine(aliveFresh, aliveCommand);
      if (aliveGuestCommandLines.length) {
        throw new Error('guest transcript contains the echoed command line ' +
          JSON.stringify(aliveCommand) + ' after the interrupted ping: ' +
          JSON.stringify(aliveGuestCommandLines.slice(-1)[0].trim()));
      }
      const aliveScreenLines =
        findPromptCommandLine(aliveProbe.screen, aliveCommand);
      if (!aliveScreenLines.length) {
        throw new Error('local echo of ' + JSON.stringify(aliveCommand) +
          ' missing on the live screen; tail:\n' +
          truncate(tailLines(aliveProbe.screen, 30), 2500));
      }
      log('assertion: the shell still executes a command after the ' +
        'interrupted ping: screenText() shows ' +
        JSON.stringify(aliveScreenLines.slice(-1)[0].trim()) + ' and ' +
        'termText() has the exact guest output line ' +
        JSON.stringify(aliveLines.slice(-1)[0].trim()) +
        ' (no echoed command line in the guest transcript)');
    }

    await cleanup();
    console.log('PASS: live GitHub Pages Alpine TTY');
    return 0;
  } catch (error) {
    const reason = (error && (error.stack || error.message)) || String(error);
    let lastProbe = null;
    try {
      if (cdp) lastProbe = await probe(cdp);
    } catch { /* ignore */ }
    await dumpDiagnostics(lastProbe);
    console.error('[pages-live] elapsed ' +
      ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
    console.error('[pages-live] FAIL: ' + reason);
    await cleanup();
    return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error('[pages-live] fatal: ' + ((error && error.stack) || error));
    console.error('FAIL: live GitHub Pages Alpine TTY');
    process.exit(1);
  });
