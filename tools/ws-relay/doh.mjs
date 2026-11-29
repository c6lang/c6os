// DNS over HTTPS (DoH) resolver usable from both the browser and node.
//
// Browser: global fetch() -> https://cloudflare-dns.com/dns-query with
// Accept: application/dns-json (the endpoint sends Access-Control-Allow-Origin:
// *) and https://1.1.1.1/dns-query as the fallback.
// Node: same fetch path first, plus an optional HTTP CONNECT fallback when
// direct egress is blocked (RELAY_PROXY / HTTPS_PROXY / ALL_PROXY).
//
// This file deliberately has no static node: imports so it can be imported by
// the browser host worker unchanged.
const DOH_ENDPOINTS = Object.freeze([
  'https://cloudflare-dns.com/dns-query',
  'https://1.1.1.1/dns-query',
]);

const DOH_ACCEPT = 'application/dns-json';
const DEFAULT_TIMEOUT = 5000;

function envProxy() {
  if (typeof process === 'undefined' || !process.env) return '';
  if (!process.versions || !process.versions.node) return ''; // browser process shim
  const env = process.env;
  if (Object.prototype.hasOwnProperty.call(env, 'RELAY_PROXY')) {
    return String(env.RELAY_PROXY || '').trim();
  }
  return String(
    env.HTTPS_PROXY || env.https_proxy ||
    env.ALL_PROXY || env.all_proxy ||
    env.HTTP_PROXY || env.http_proxy || '',
  ).trim();
}

function ipType(value) {
  if (value.includes(':')) {
    try {
      // WHATWG URL parses and validates IPv6 literals; no node:net needed.
      new URL(`http://[${value}]/`);
      return 'AAAA';
    } catch {
      return null;
    }
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!m) return null;
  if (m.slice(1).some(part => Number(part) > 255)) return null;
  return 'A';
}

function normalizeName(name) {
  let value = String(name === undefined || name === null ? '' : name).trim();
  if (!value) throw new Error('empty DNS name');
  if (value.endsWith('.')) value = value.slice(0, -1);
  if (!value || value.length > 253) throw new Error('invalid DNS name length');
  if (!ipType(value) && !/^[a-z0-9._-]+$/i.test(value)) {
    throw new Error('invalid DNS name (ASCII/punycode only): ' + value);
  }
  return value;
}

function makeQueryUrl(endpoint, name, type) {
  const url = new URL(endpoint);
  url.searchParams.set('name', name);
  url.searchParams.set('type', type);
  return url;
}

function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function fetchJson(url, fetchImpl, timeoutMs) {
  const timeout = timeoutSignal(timeoutMs);
  try {
    const response = await fetchImpl(url.toString(), {
      headers: { accept: DOH_ACCEPT },
      signal: timeout.signal,
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('non-JSON DoH response');
    }
    return { json, url: url.toString() };
  } finally {
    timeout.clear();
  }
}

let netutilPromise = null;
async function proxyJson(url, proxy, timeoutMs) {
  if (!netutilPromise) netutilPromise = import('./netutil.mjs');
  const { httpsGetViaProxy } = await netutilPromise;
  const response = await httpsGetViaProxy(url, {
    proxy,
    timeoutMs,
    headers: { accept: DOH_ACCEPT },
  });
  if (response.status !== 200) throw new Error('HTTP ' + response.status);
  let json;
  try {
    json = JSON.parse(response.body.toString('utf8'));
  } catch {
    throw new Error('non-JSON DoH response');
  }
  return { json, url: url.toString() };
}

function parseAnswers(json, name, type) {
  if (!json || typeof json !== 'object') throw new Error('empty DoH response');
  if (json.Status !== 0) throw new Error('DNS response status ' + json.Status);
  const want = type === 'AAAA' ? 28 : 1;
  const answers = [];
  const records = [];
  for (const record of Array.isArray(json.Answer) ? json.Answer : []) {
    if (!record || typeof record.data !== 'string') continue;
    if (record.type === want) {
      const value = record.data.trim();
      if (ipType(value) === type) {
        answers.push(value);
        records.push(record);
      }
    }
  }
  if (answers.length === 0) throw new Error('no ' + type + ' answer for ' + name);
  return { answers, records };
}

function buildAttempts(options) {
  const attempts = [];
  if (options.fetch) attempts.push({ kind: 'fetch', fetch: options.fetch });
  const hasExplicitProxy = Object.prototype.hasOwnProperty.call(options, 'proxy');
  const proxy = hasExplicitProxy ? options.proxy : envProxy();
  if (proxy) attempts.push({ kind: 'proxy', proxy });
  if (!options.fetch && typeof globalThis.fetch === 'function') {
    attempts.push({ kind: 'fetch', fetch: globalThis.fetch });
  }
  if (attempts.length === 0) {
    throw new Error('no fetch implementation available for DoH');
  }
  return attempts;
}

/**
 * Query one DNS record type through DoH.
 * Returns { answers, records, endpoint, url, transport }.
 */
export async function dohQuery(name, type = 'A', options = {}) {
  const queryName = normalizeName(name);
  const queryType = String(type).toUpperCase();
  if (queryType !== 'A' && queryType !== 'AAAA') {
    throw new Error('only A and AAAA DoH queries are supported');
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT;
  const endpoints = Array.isArray(options.endpoints) && options.endpoints.length
    ? options.endpoints : DOH_ENDPOINTS;
  const attempts = buildAttempts(options);
  const errors = [];

  for (const endpoint of endpoints) {
    const url = makeQueryUrl(endpoint, queryName, queryType);
    for (const attempt of attempts) {
      try {
        const raw = attempt.kind === 'proxy'
          ? await proxyJson(url, attempt.proxy, timeoutMs)
          : await fetchJson(url, attempt.fetch, timeoutMs);
        const parsed = parseAnswers(raw.json, queryName, queryType);
        return {
          answers: parsed.answers,
          records: parsed.records,
          query: queryName,
          type: queryType,
          endpoint: new URL(endpoint).toString(),
          url: raw.url,
          transport: attempt.kind,
        };
      } catch (error) {
        const label = attempt.kind === 'proxy' ? 'proxy' : 'fetch';
        errors.push(`${label}@${new URL(endpoint).host}: ${error.code || ''}${error.message}`);
      }
    }
  }
  throw new Error(`DoH query failed for ${queryName} ${queryType} (${errors.join('; ')})`);
}

/**
 * Resolve a hostname (or IP literal) to one address.
 * Mirrors the resolveHost() shape used by tools/wasm-host/dns.mjs.
 */
export async function resolveHost(name, options = {}) {
  const value = normalizeName(name);
  const literalType = ipType(value);
  if (literalType) {
    return {
      address: value,
      type: literalType,
      answers: [value],
      query: value,
      literal: true,
    };
  }
  if (value.toLowerCase() === 'localhost') {
    const type = options.family === 6 ? 'AAAA' : 'A';
    const address = type === 'AAAA' ? '::1' : '127.0.0.1';
    return { address, type, answers: [address], query: value, literal: true };
  }
  const type = String(options.type || (options.family === 6 ? 'AAAA' : 'A')).toUpperCase();
  const result = await dohQuery(value, type, options);
  return {
    address: result.answers[0],
    type,
    answers: result.answers,
    records: result.records,
    query: value,
    endpoint: result.endpoint,
    url: result.url,
    transport: result.transport,
  };
}

/**
 * Resolve A and AAAA concurrently.  Never rejects unless both families fail;
 * partial results are returned with an `errors` array.
 */
export async function resolveAll(name, options = {}) {
  const value = normalizeName(name);
  const literalType = ipType(value);
  if (literalType) {
    return literalType === 'A'
      ? { A: [value], AAAA: [], errors: [] }
      : { A: [], AAAA: [value], errors: [] };
  }
  const [a, aaaa] = await Promise.allSettled([
    dohQuery(value, 'A', options),
    dohQuery(value, 'AAAA', options),
  ]);
  const out = { A: [], AAAA: [], errors: [] };
  for (const [type, settled] of [['A', a], ['AAAA', aaaa]]) {
    if (settled.status === 'fulfilled') {
      out[type] = settled.value.answers;
      out.endpoint = settled.value.endpoint;
      out.transport = settled.value.transport;
    } else {
      out.errors.push(type + ': ' + settled.reason.message);
    }
  }
  if (out.A.length === 0 && out.AAAA.length === 0) {
    throw new Error('DoH resolve failed for ' + value + ' (' + out.errors.join('; ') + ')');
  }
  return out;
}

async function main(argv) {
  const all = argv.includes('--all');
  const positional = argv.filter(arg => !arg.startsWith('--'));
  const name = positional[0] || 'opencode.ai';
  if (all) {
    const result = await resolveAll(name);
    console.log(`${name} A: ${result.A.join(', ') || '<none>'}`);
    console.log(`${name} AAAA: ${result.AAAA.join(', ') || '<none>'}`);
    return;
  }
  const type = (positional[1] || 'A').toUpperCase();
  const result = await resolveHost(name, { type });
  if (result.literal) {
    console.log(`${name} ${type} -> ${result.address} (literal)`);
    return;
  }
  const endpointHost = new URL(result.endpoint).host;
  console.log(`${name} ${type} -> ${result.address} (via ${endpointHost}, ${result.transport})`);
}

if (typeof process !== 'undefined' && process.versions && process.versions.node &&
    Array.isArray(process.argv) && process.argv[1]) {
  import('node:url').then(({ pathToFileURL }) => {
    if (import.meta.url !== pathToFileURL(process.argv[1]).href) return;
    main(process.argv.slice(2)).catch(error => {
      console.error('doh: ' + (error && (error.stack || error.message || error)));
      process.exit(1);
    });
  }).catch(() => { /* browser: no node:url */ });
}