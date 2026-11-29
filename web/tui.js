/* B3 TUI page: xterm.js <-> SAB <-> host-worker.js (c6os.wasm + uya-agent.wasm).
 *
 * Flow:
 *   worker OUT ring -> TextDecoder(stream) -> term.write()        (terminal)
 *   term.onData      -> TextEncoder -> input ring -> Atomics.notify (keys)
 *   term.resize      -> winsize ints in ctrl -> worker TIOCGWINSZ
 *   worker DIAG ring -> console + diagnostics panel               (host logs)
 *
 * The worker owns the wasm instances; this page owns rendering and the keyboard.
 * No secret ever reaches this document: runtime config travels page -> worker
 * via postMessage only, and the worker redacts everything it publishes.
 */
'use strict';
(function () {
  const HERE = new URL('.', location.href);
  const $ = (id) => document.getElementById(id);
  const bannerEl = $('banner');
  const diagEl = $('diag');
  const kvCols = $('kv-cols');
  const kvRows = $('kv-rows');
  const kvSys = $('kv-syscalls');
  const kvWaits = $('kv-waits');
  const kvBytes = $('kv-bytes');
  const coi = window.__B0_COI__ || window.__B2_COI__ || window.__B3_COI__ || null;
  const DEFAULT_TIMEOUT_MS = 300000;

  // GitHub Pages build (B4): the API/relay settings live only in this browser.
  // The stored object never contains DOM/log/URL copies of the API key, and
  // the key input is always rendered empty (a stored key is kept by idling the
  // field).  Runtime harnesses may pre-seed the same key through CDP.
  const PAGES_STORE_KEY = 'c6os.pages.config';
  const LEGACY_STORE_KEY = 'b3-config';
  const DEFAULT_AGENT = 'wasm/uya-agent.wasm';

  // Build-time defaults written by tools/wasm-browser/build-pages.mjs into
  // config.js.  They may contain a public relay/base/model/apiType, never a
  // key.  Keep the read defensive: a missing or foreign config.js must degrade
  // to the plain first-run settings panel, not break the page.
  const PAGE_DEFAULTS = (window.__B3_DEFAULTS__ &&
    typeof window.__B3_DEFAULTS__ === 'object') ? window.__B3_DEFAULTS__ : {};

  function pageDefaultText(name) {
    const value = PAGE_DEFAULTS[name];
    return typeof value === 'string' ? value.trim() : '';
  }

  // Users may paste a bare host, an http(s) URL or even a complete
  // /connect?host=... tunnel URL.  Only a real ws(s) base URL survives:
  // https->wss, http->ws, trailing slashes removed and a /connect suffix plus
  // its query stripped (net-worker appends /connect?... itself).  Anything
  // with an unacceptable scheme (javascript:, data:, ftp:, ...) becomes ''.
  function normalizeRelayUrl(value) {
    if (typeof value !== 'string') return '';
    let text = value.trim();
    if (!text || /\s/.test(text)) return '';
    if (text.slice(0, 2) === '//') {
      text = 'wss:' + text;
    } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
      // No scheme delimiter yet: bare host, optionally with :port and path.
      text = 'wss://' + text;
    }
    let parsed;
    try { parsed = new URL(text); } catch (_) { return ''; }
    let protocol;
    if (parsed.protocol === 'https:') protocol = 'wss:';
    else if (parsed.protocol === 'http:') protocol = 'ws:';
    else if (parsed.protocol === 'wss:' || parsed.protocol === 'ws:') protocol = parsed.protocol;
    else return '';
    if (!parsed.host) return '';
    let pathname = parsed.pathname || '';
    while (pathname.length > 1 && pathname.endsWith('/')) {
      pathname = pathname.slice(0, -1);
    }
    if (pathname.endsWith('/connect')) {
      pathname = pathname.slice(0, -'/connect'.length);
      while (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }
      parsed.search = '';
    }
    if (pathname === '/') pathname = '';
    return protocol + '//' + parsed.host + pathname + (parsed.search || '');
  }

  const PAGE_RELAY_URL = normalizeRelayUrl(PAGE_DEFAULTS.relayUrl);
  const PAGE_BASE_URL = pageDefaultText('baseUrl');
  const PAGE_MODEL = pageDefaultText('model');
  const PAGE_API_TYPE = pageDefaultText('apiType');

  // Fill base/model/apiType from the build defaults when the explicit config
  // lacks them.  UYA_AGENT_API_KEY is intentionally never filled.
  function withPageEnvDefaults(source) {
    const out = Object.assign({}, source && typeof source === 'object' ? source : {});
    const fill = (key, fallback) => {
      if (!fallback) return;
      const current = out[key];
      if (current === undefined || current === null ||
          String(current).trim() === '') {
        out[key] = fallback;
      }
    };
    fill('UYA_AGENT_BASE_URL', PAGE_BASE_URL);
    fill('UYA_AGENT_MODEL', PAGE_MODEL);
    fill('UYA_AGENT_API', PAGE_API_TYPE);
    return out;
  }

  function readStore(key) {
    let raw = null;
    try { raw = localStorage.getItem(key); } catch (_) { return null; }
    if (!raw) return null;
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' ? value : null;
    } catch (_) { return null; }
  }

  function envFromPanel(panel) {
    const out = {};
    if (!panel || typeof panel !== 'object') return out;
    const put = (key, value) => {
      if (value === undefined || value === null) return;
      const text = String(value).trim();
      if (text) out[key] = text;
    };
    put('UYA_AGENT_BASE_URL', panel.baseUrl);
    put('UYA_AGENT_API_KEY', panel.apiKey);
    put('UYA_AGENT_MODEL', panel.model);
    put('UYA_AGENT_API', panel.apiType);
    put('UYA_AGENT_CONTEXT_WINDOW', panel.contextWindow);
    put('UYA_AGENT_REASONING_EFFORT', panel.reasoningEffort);
    put('UYA_AGENT_PROVIDER', panel.provider);
    put('UYA_AGENT_TITLE', panel.title);
    put('UYA_AGENT_WORKSPACE', panel.workspace);
    put('UYA_AGENT_TUI', panel.tui);
    return out;
  }

  // A stored panel object {relayUrl, baseUrl, model, apiKey, apiType, …} is
  // converted to the internal shape; an already-internal object (env+) passes
  // through so an injected harness/legacy value keeps working.  An empty
  // explicit relay falls back to the build default.
  function configFromStore(stored) {
    if (stored.env && typeof stored.env === 'object') {
      return Object.assign({}, stored, {
        relayUrl: normalizeRelayUrl(stored.relayUrl) || PAGE_RELAY_URL,
        env: withPageEnvDefaults(stored.env),
      });
    }
    return {
      mode: 'tui',
      relayUrl: normalizeRelayUrl(stored.relayUrl) || PAGE_RELAY_URL,
      agentUrl: stored.agentUrl || DEFAULT_AGENT,
      dohEndpoints: Array.isArray(stored.dohEndpoints) ? stored.dohEndpoints : [],
      env: withPageEnvDefaults(envFromPanel(stored)),
      argv: ['uya-agent', '--tui'],
      cols: stored.cols,
      rows: stored.rows,
      timeoutMs: stored.timeoutMs,
    };
  }

  function fromQuery() {
    const params = new URLSearchParams(location.search || '');
    const env = {};
    const envJson = params.get('env');
    if (envJson) {
      try { Object.assign(env, JSON.parse(envJson)); } catch (_) { /* ignore */ }
    }
    const cfg = {
      mode: 'tui',
      relayUrl: normalizeRelayUrl(params.get('relay')) || PAGE_RELAY_URL,
      agentUrl: params.get('agent') || DEFAULT_AGENT,
      env: withPageEnvDefaults(env),
    };
    if (params.get('doh')) cfg.dohEndpoints = [params.get('doh')];
    if (params.get('timeout')) cfg.timeoutMs = Number(params.get('timeout'));
    if (params.get('cols')) cfg.cols = Number(params.get('cols'));
    if (params.get('rows')) cfg.rows = Number(params.get('rows'));
    const argv = params.get('argv');
    if (argv) cfg.argv = argv.split(' ');
    return cfg;
  }

  const injectedConfig = window.__B3_CONFIG__;
  const injected = Boolean(injectedConfig && typeof injectedConfig === 'object');
  const hasQuery = Boolean(location.search && location.search.length > 1);
  let configSource = 'none';
  let rawCfg = {};
  if (injected) {
    configSource = 'injected';
    rawCfg = injectedConfig;
  } else if (hasQuery) {
    configSource = 'query';
    rawCfg = fromQuery();
  } else {
    const stored = readStore(PAGES_STORE_KEY) || readStore(LEGACY_STORE_KEY);
    if (stored) {
      configSource = 'storage';
      rawCfg = configFromStore(stored);
    }
  }

  const cfg = rawCfg || {};
  const env = withPageEnvDefaults(Object.assign({}, envFromPanel(cfg),
    (cfg.env && typeof cfg.env === 'object') ? cfg.env : {}));
  const config = {
    mode: 'tui',
    relayUrl: normalizeRelayUrl(cfg.relayUrl) || PAGE_RELAY_URL,
    dohEndpoints: Array.isArray(cfg.dohEndpoints) ? cfg.dohEndpoints.map(String) : [],
    agentUrl: String(cfg.agentUrl || DEFAULT_AGENT),
    env,
    argv: Array.isArray(cfg.argv) && cfg.argv.length
      ? cfg.argv.map(String) : ['uya-agent', '--tui'],
    home: '/home/user',
    workspace: '/home/user/workspace',
    files: cfg.files && typeof cfg.files === 'object' ? cfg.files : {},
    rows: Number(cfg.rows) > 0 ? Number(cfg.rows) : 0,
    cols: Number(cfg.cols) > 0 ? Number(cfg.cols) : 0,
  };
  const timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const configComplete = Boolean(
    config.relayUrl.trim() &&
    env.UYA_AGENT_BASE_URL &&
    env.UYA_AGENT_API_KEY &&
    env.UYA_AGENT_MODEL);
  // Only the localStorage (Pages) path gates on the panel; an injected/query
  // config always proceeds so the B3 harness and dev URLs keep their behavior
  // (the worker itself reports SKIP when an injected config is incomplete).
  const panelRequired = !injected && !hasQuery;

  const status = {
    state: 'BOOT',
    mode: 'tui',
    crossOriginIsolated: window.crossOriginIsolated === true,
    secureContext: window.isSecureContext === true,
    sabAvailable: typeof SharedArrayBuffer === 'function',
    workerStarted: false,
    relayUrl: config.relayUrl,
    dohEndpoints: config.dohEndpoints,
    envKeys: Object.keys(env),
    configSource,
    configComplete,
    argv: config.argv,
    error: null,
    skip: false,
    cols: 0,
    rows: 0,
    termBytes: 0,
    lastFrame: '',
    syscalls: [],
    coi,
  };
  window.__B3_STATUS__ = status;

  const api = {
    term: '',
    live: 0,
    type(text) { pushInput(String(text)); },
    resize(cols, rows) { applySize(Number(cols) || 0, Number(rows) || 0, true); },
    termText() { return readTermText(); },
    debugInfo() {
      if (!ctrl) return { pageState: status.state, attached: false };
      return {
        pageState: status.state,
        attached: true,
        state: Atomics.load(ctrl, layout.indexes.state),
        head: Atomics.load(ctrl, layout.indexes.head),
        ack: Atomics.load(ctrl, layout.indexes.ack),
        progress: Atomics.load(ctrl, layout.indexes.progress),
        inHead: Atomics.load(ctrl, layout.indexes.inHead),
        inTail: Atomics.load(ctrl, layout.indexes.inTail),
        winReads: Atomics.load(ctrl, layout.indexes.winReads),
        winReadBytes: Atomics.load(ctrl, layout.indexes.winReadBytes),
        readCalls: Atomics.load(ctrl, layout.indexes.readCalls),
        readBytes: Atomics.load(ctrl, layout.indexes.readBytes),
        pollCalls: Atomics.load(ctrl, layout.indexes.pollCalls),
        wsRows: Atomics.load(ctrl, layout.indexes.wsRows),
        wsCols: Atomics.load(ctrl, layout.indexes.wsCols),
        waits: Atomics.load(ctrl, layout.indexes.waits),
        ackTimeouts: Atomics.load(ctrl, layout.indexes.ackTimeouts),
        termBytes: status.termBytes,
        live: api.live,
      };
    },
  };
  window.__B3 = api;
  window.__tuiType = function (text) { pushInput(String(text)); };

  // Independent liveness probe (the checker uses it to tell "idle" from "dead").
  setInterval(function () { api.live++; }, 100);

  // ---- config safety echo (no values, only key names) ----------------------
  console.log('[B3] boot relay=' + (config.relayUrl || '(none)') +
    ' envKeys=' + JSON.stringify(Object.keys(env)) +
    ' source=' + configSource + ' complete=' + configComplete +
    ' argv=' + JSON.stringify(config.argv));

  // ---- GitHub Pages settings panel (localStorage only) ---------------------
  const settingsEl = $('settings');
  const settingsForm = $('settings-form');
  const settingsHint = $('settings-hint');
  const openSettingsBtn = $('open-settings');
  const PRESET_RELAY_NOTE =
    'relay 已预置，只需填 API key；也可改成自己的 relay。';

  function field(id) { return $(id); }
  function fieldValue(id) {
    const el = field(id);
    return el && el.value !== undefined ? el.value : '';
  }
  function fieldSet(id, value) {
    const el = field(id);
    if (el) el.value = value === undefined || value === null ? '' : String(value);
  }

  function prefillSettings() {
    const stored = readStore(PAGES_STORE_KEY) || {};
    const storedEnv = (stored.env && typeof stored.env === 'object') ? stored.env : {};
    fieldSet('set-relay', normalizeRelayUrl(stored.relayUrl) ||
      config.relayUrl || PAGE_RELAY_URL);
    fieldSet('set-base', stored.baseUrl || storedEnv.UYA_AGENT_BASE_URL ||
      env.UYA_AGENT_BASE_URL || PAGE_BASE_URL);
    fieldSet('set-model', stored.model || storedEnv.UYA_AGENT_MODEL ||
      env.UYA_AGENT_MODEL || PAGE_MODEL);
    fieldSet('set-api', stored.apiType || storedEnv.UYA_AGENT_API ||
      env.UYA_AGENT_API || PAGE_API_TYPE || 'openai-completions');
    // A stored key is never rendered into the DOM: the password input stays
    // empty and an empty submit keeps the existing value.
    const keyEl = field('set-key');
    if (keyEl) {
      keyEl.value = '';
      const hasKey = Boolean(stored.apiKey || storedEnv.UYA_AGENT_API_KEY ||
        env.UYA_AGENT_API_KEY);
      keyEl.placeholder = hasKey ? '已保存（留空保持不变）' : '粘贴 API key';
    }
  }

  function showSettings(message) {
    if (!settingsEl) return;
    prefillSettings();
    if (settingsHint) {
      settingsHint.textContent = message ||
        (PAGE_RELAY_URL ? PRESET_RELAY_NOTE : '');
    }
    settingsEl.hidden = false;
    const first = PAGE_RELAY_URL ? field('set-key') : field('set-relay');
    if (first) first.focus();
  }

  function hideSettings() {
    if (settingsEl) settingsEl.hidden = true;
  }

  function panelFromForm() {
    const previous = readStore(PAGES_STORE_KEY) || {};
    const previousEnv = (previous.env && typeof previous.env === 'object')
      ? previous.env : {};
    const apiKey = fieldValue('set-key') || previous.apiKey ||
      previousEnv.UYA_AGENT_API_KEY || '';
    const rawRelay = String(fieldValue('set-relay')).trim();
    const normalizedRelay = normalizeRelayUrl(rawRelay);
    const panel = {
      relayUrl: normalizedRelay || (rawRelay ? '' : PAGE_RELAY_URL),
      baseUrl: String(fieldValue('set-base')).trim(),
      model: String(fieldValue('set-model')).trim(),
      apiKey: String(apiKey || ''),
      apiType: String(fieldValue('set-api')).trim() || 'openai-completions',
      agentUrl: previous.agentUrl || config.agentUrl || DEFAULT_AGENT,
      dohEndpoints: Array.isArray(previous.dohEndpoints) ? previous.dohEndpoints : [],
    };
    const complete = Boolean(
      panel.relayUrl && panel.baseUrl && panel.model && panel.apiKey);
    return { panel, complete, relayInvalid: Boolean(rawRelay && !normalizedRelay) };
  }

  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', function () { showSettings(''); });
  }

  if (settingsForm) {
    settingsForm.addEventListener('submit', function (event) {
      event.preventDefault();
      const { panel, complete, relayInvalid } = panelFromForm();
      if (relayInvalid) {
        if (settingsHint) {
          settingsHint.textContent =
            'Relay URL 无效：请填 ws://、wss://、http://、https:// 或裸域名。';
        }
        return;
      }
      if (!complete) {
        if (settingsHint) {
          settingsHint.textContent = PAGE_RELAY_URL
            ? '请填写 API key（relay 已预置；Base URL / Model 也可修改）。'
            : '请填写 Relay URL、Base URL、Model 和 API key（API 类型默认 openai-completions）。';
        }
        return;
      }
      try {
        localStorage.setItem(PAGES_STORE_KEY, JSON.stringify(panel));
      } catch (err) {
        if (settingsHint) {
          settingsHint.textContent = '浏览器禁止 localStorage，无法保存设置：' + err;
        }
        return;
      }
      // The secret lives in localStorage from here on; never leave a copy in
      // the live DOM while the page reloads.
      fieldSet('set-key', '');
      hideSettings();
      location.reload();
    });
  }

  const clearSettingsBtn = $('set-clear');
  if (clearSettingsBtn) {
    clearSettingsBtn.addEventListener('click', function () {
      try {
        localStorage.removeItem(PAGES_STORE_KEY);
        localStorage.removeItem(LEGACY_STORE_KEY);
      } catch (_) { /* ignore */ }
      fieldSet('set-key', '');
      hideSettings();
      location.reload();
    });
  }

  let worker = null;
  let ctrl = null;
  let layout = null;
  let out = null;
  let inRing = null;
  let diagRing = null;
  let outDecoder = null;
  let outAck = 0;
  let diagAck = 0;
  let workerSab = null;
  let drainTimer = null;
  let statusTimer = null;
  let pendingInput = [];
  let finished = false;
  let watchdog = null;

  const enc = new TextEncoder();

  // ---- terminal ------------------------------------------------------------
  const term = new Terminal({
    cols: 120,
    rows: 36,
    scrollback: 4000,
    cursorBlink: true,
    convertEol: false,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
    fontSize: 15,
    lineHeight: 1.0,
    theme: {
      background: '#000000', foreground: '#d4d4d4', cursor: '#ffffff',
      selectionBackground: '#264f78',
      black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
      blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
      brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b',
      brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6',
      brightCyan: '#29b8db', brightWhite: '#e5e5e5',
    },
    allowProposedApi: true,
  });
  const termEl = $('term');
  term.open(termEl);
  term.focus();
  termEl.addEventListener('mousedown', function () { term.focus(); });

  function cellSize() {
    try {
      const core = term._core;
      const dims = core && core._renderService && core._renderService.dimensions;
      const cell = dims && dims.css && dims.css.cell;
      if (cell && cell.width > 0 && cell.height > 0) {
        return { w: cell.width, h: cell.height };
      }
    } catch (_) { /* fall through */ }
    return { w: 9, h: 18 };
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function applySize(cols, rows, explicit) {
    const cell = cellSize();
    let nextCols = cols;
    let nextRows = rows;
    if (!explicit || !(nextCols >= 20) || !(nextRows >= 8)) {
      const availW = Math.max(480, (window.innerWidth || 1280) - 56);
      const availH = Math.max(240, (window.innerHeight || 900) - 196);
      nextCols = clamp(Math.floor(availW / cell.w), 40, 220);
      nextRows = clamp(Math.floor(availH / cell.h), 10, 80);
    }
    nextCols = clamp(nextCols, 20, 300);
    nextRows = clamp(nextRows, 8, 120);
    term.resize(nextCols, nextRows);
    termEl.style.width = Math.ceil(nextCols * cell.w) + 'px';
    termEl.style.height = Math.ceil(nextRows * cell.h) + 'px';
    status.cols = nextCols;
    status.rows = nextRows;
    kvCols.textContent = String(nextCols);
    kvRows.textContent = String(nextRows);
    if (ctrl) {
      Atomics.store(ctrl, layout.indexes.wsRows, nextRows);
      Atomics.store(ctrl, layout.indexes.wsCols, nextCols);
    }
    return { cols: nextCols, rows: nextRows };
  }

  if (config.cols && config.rows) applySize(config.cols, config.rows, true);
  else applySize(0, 0, false);
  setInterval(function () {
    // xterm computes its cell metrics asynchronously after the first open; keep
    // the container exactly on the requested grid (never re-fit here: an
    // explicit __B3.resize() must survive).
    applySize(status.cols, status.rows, true);
  }, 2000);
  window.addEventListener('resize', function () { applySize(0, 0, false); });

  term.onData(function (data) {
    if (!ctrl) return;
    pushInput(data);
  });

  // ---- SAB plumbing --------------------------------------------------------
  function renderStatus() {
    bannerEl.textContent = status.state;
    bannerEl.className = status.state.toLowerCase();
    kvWaits.textContent = status.atomicsWaitCalls == null
      ? '-' : String(status.atomicsWaitCalls);
    kvBytes.textContent = String(status.termBytes);
    kvSys.textContent = (status.syscalls && status.syscalls.length)
      ? status.syscalls.join(',') : '-';
  }

  function setState(next, extra) {
    status.state = next;
    if (extra) Object.assign(status, extra);
    document.title = next;
    renderStatus();
  }

  function fail(message, extra) {
    if (finished) return;
    finished = true;
    if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    status.error = String(message);
    setState('B3-FAIL', extra || {});
    console.error('[B3] FAIL: ' + status.error);
  }

  function boot() {
    renderStatus();
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      fail('page must be served over http(s) (service workers and SAB need http(s))');
      return;
    }
    if (!status.crossOriginIsolated) {
      setState('WAIT_COI');
      watchdog = setTimeout(function () {
        if (window.__B3_STATUS__.state === 'WAIT_COI') {
          fail('crossOriginIsolated is still false after coi-serviceworker reload(s): ' +
            JSON.stringify(window.__B0_COI__ || window.__B2_COI__ || null));
        }
      }, 12000);
      return;
    }
    if (!status.sabAvailable) {
      fail('crossOriginIsolated is true but SharedArrayBuffer is unavailable');
      return;
    }
    setState('COI-OK');
    if (panelRequired && !configComplete) {
      // GitHub Pages first run: ask for relay/API settings *before* the wasm
      // worker starts (a real request is impossible without them).  A build
      // may already provide relay/base/model, so only the key is missing.
      setState('CONFIG');
      showSettings(PAGE_RELAY_URL
        ? PRESET_RELAY_NOTE +
          '设置只保存在本浏览器 localStorage，不会写入 URL / 日志 / 仓库。'
        : '首次使用：请填写 Relay URL、Base URL、Model、API key 后保存。' +
          '设置只保存在本浏览器 localStorage，不会写入 URL / 日志 / 仓库。');
      return;
    }
    hideSettings();
    startWorker();
  }

  function startWorker() {
    try {
      worker = new Worker('host-worker.js');
    } catch (err) {
      fail('cannot create host-worker.js: ' + err);
      return;
    }
    worker.onmessage = function (event) {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'b0-sab') attach(msg);
      else if (msg.type === 'b0-fatal' && !finished) fail('worker fatal: ' + msg.error);
    };
    worker.onerror = function (event) {
      if (!finished) fail('worker error: ' + (event.message || 'unknown worker error'));
    };
    worker.onmessageerror = function () {
      if (!finished) fail('worker message could not be deserialized');
    };
    // Real config (incl. the API key) crosses the worker boundary only here.
    worker.postMessage({
      type: 'b2-config',
      config: Object.assign({}, config, {
        mode: 'tui',
        rows: status.rows,
        cols: status.cols,
        argv: config.argv.length ? config.argv : ['uya-agent', '--tui'],
      }),
    });
  }

  function attach(msg) {
    if (ctrl) return;
    workerSab = msg.sab;
    layout = msg.layout;
    ctrl = new Int32Array(msg.sab, 0, layout.ctrlInts);
    out = new Uint8Array(msg.sab, layout.outOff, layout.outCap);
    inRing = new Uint8Array(msg.sab, layout.inOff, layout.inCap);
    diagRing = new Uint8Array(msg.sab, layout.diagOff, layout.diagCap);
    outDecoder = new TextDecoder();
    Atomics.store(ctrl, layout.indexes.wsRows, status.rows || 36);
    Atomics.store(ctrl, layout.indexes.wsCols, status.cols || 120);
    Atomics.store(ctrl, layout.indexes.ready, 1);
    Atomics.notify(ctrl, layout.indexes.ready);
    status.workerStarted = true;
    setState('RUNNING');
    console.log('[B3] SAB attached outCap=' + layout.outCap + ' inCap=' + layout.inCap +
      ' winsize=' + status.cols + 'x' + status.rows + '; release worker');
    drainTimer = setInterval(drain, 16);
    statusTimer = setInterval(pollStatus, 250);
    drain();
    // Flush anything typed before the SAB existed (checker typing race).
    flushPendingInput();
  }

  function drain() {
    if (!ctrl || finished) return;
    const idx = layout.indexes;
    const head = Atomics.load(ctrl, idx.head);
    if (head > outAck) {
      const len = head - outAck;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = out[(outAck + i) % layout.outCap];
      outAck = head;
      status.termBytes += len;
      // Streaming decode: a UTF-8 sequence split across two ring chunks must
      // not become two replacement chars.
      const text = outDecoder.decode(bytes, { stream: true });
      if (text) term.write(text);
      Atomics.store(ctrl, idx.ack, outAck);
      Atomics.notify(ctrl, idx.ack);
      kvBytes.textContent = String(status.termBytes);
    }
    // Diagnostics: never written into the terminal.
    const dhead = Atomics.load(ctrl, idx.diagHead);
    if (dhead > diagAck) {
      const len = Math.min(dhead - diagAck, layout.diagCap);
      let text = '';
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = diagRing[(diagAck + i) % layout.diagCap];
      diagAck = dhead;
      Atomics.store(ctrl, idx.diagTail, diagAck);
      text = new TextDecoder().decode(bytes);
      if (text) {
        status.diag = (status.diag || '') + text;
        if (status.diag.length > 60000) status.diag = status.diag.slice(-60000);
        diagEl.textContent = status.diag;
        for (const line of text.split('\n')) {
          if (line.trim()) console.log(line);
        }
      }
    }
    status.atomicsWaitCalls = Atomics.load(ctrl, idx.waits);
    status.progress = Atomics.load(ctrl, idx.progress);
  }

  function pollStatus() {
    if (!ctrl || finished) return;
    const idx = layout.indexes;
    const len = Math.min(Atomics.load(ctrl, idx.statusLen), layout.statusCap);
    if (len > 0) {
      try {
        const copy = new Uint8Array(len);
        // status area offset is not exposed as a view (kept small); read via
        // the same SAB slice the worker wrote.
        const area = new Uint8Array(workerSab, layout.statusOff, layout.statusCap);
        copy.set(area.subarray(0, len));
        const obj = JSON.parse(new TextDecoder().decode(copy));
        status.statusLen = len;
        status.workerStatus = obj;
        if (Array.isArray(obj.syscallNumbers)) {
          status.syscalls = obj.syscallNumbers;
          kvSys.textContent = obj.syscallNumbers.join(',');
        }
        if (obj.phase) status.phase = obj.phase;
        if (obj.ok === false && obj.skip) {
          status.skip = true;
          setState('B3-SKIP', { error: null, reason: obj.reason || 'no egress' });
          finished = true;
          if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
          if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
          return;
        }
      } catch (err) {
        status.statusParseError = String(err);
      }
    }
    const state = Atomics.load(ctrl, idx.state);
    if (state === layout.states.ok && !finished) {
      // The worker only sets OK when the agent's main() returned (TUI quit).
      finished = true;
      if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
      if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
      const workerStatus = status.workerStatus || {};
      setState('B3-OK', {
        error: null,
        lifecycle: workerStatus.lifecycle || null,
        net: workerStatus.net || null,
      });
      updateTermCache();
    } else if (state === layout.states.error) {
      fail('worker reported an error');
    }
  }

  // ---- input ring ----------------------------------------------------------
  function pushInput(text) {
    if (!text) return;
    const bytes = enc.encode(text);
    if (!ctrl) { pendingInput.push(bytes); return; }
    pushBytes(bytes);
  }

  function flushPendingInput() {
    const list = pendingInput;
    pendingInput = [];
    for (const bytes of list) pushBytes(bytes);
  }

  function pushBytes(bytes) {
    let off = 0;
    while (off < bytes.length) {
      const idx = layout.indexes;
      const head = Atomics.load(ctrl, idx.inHead);
      const tail = Atomics.load(ctrl, idx.inTail);
      const free = layout.inCap - (head - tail);
      if (free <= 0) {
        const rest = bytes.subarray(off);
        pendingInput.push(rest);
        setTimeout(flushPendingInput, 8);
        return;
      }
      const n = Math.min(bytes.length - off, free);
      for (let i = 0; i < n; i++) inRing[(head + i) % layout.inCap] = bytes[off + i];
      Atomics.store(ctrl, idx.inHead, head + n);
      Atomics.notify(ctrl, idx.inHead);
      if (window.__B3.diagPushCount === undefined) window.__B3.diagPushCount = 0;
      if (window.__B3.diagPushCount < 8) {
        window.__B3.diagPushCount++;
        console.log('[B3] push ' + n + 'B head=' + (head + n) +
          ' tail=' + Atomics.load(ctrl, idx.inTail) +
          ' free=' + (layout.inCap - (head + n - Atomics.load(ctrl, idx.inTail))) +
          ' data=' + JSON.stringify(decodeURIComponent(escape(String.fromCharCode
            .apply(null, Array.from(bytes.subarray(off, Math.min(bytes.length, off + n))).slice(0, 40))))));
      }
      off += n;
    }
  }

  // ---- terminal text snapshot ---------------------------------------------
  function readTermText() {
    const buf = term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) { lines.push(''); continue; }
      lines.push(line.translateToString(true));
    }
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n');
  }

  let termCacheTimer = 0;
  function updateTermCache() {
    const now = Date.now();
    if (now - termCacheTimer < 150) return;
    termCacheTimer = now;
    api.term = readTermText();
    status.term = api.term;
    status.lastFrame = api.term.split('\n').slice(-6).join('\n');
    status.termLines = api.term ? api.term.split('\n').length : 0;
  }
  setInterval(updateTermCache, 400);

  boot();
})();