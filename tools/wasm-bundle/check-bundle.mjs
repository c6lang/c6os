#!/usr/bin/env node
/*
 * Acceptance for the wasm tty bundle.
 *
 *   node tools/wasm-bundle/check-bundle.mjs [tar.gz] [--docker] [--keep]
 *
 * Unpacks build/c6os-wasm-tty-<date>.tar.gz into a fresh mktemp directory and:
 *   1. requires the three wasm modules and every host/entry file;
 *   2. scans every extracted file for real key material: `oc_sk_` tokens, a
 *      non-placeholder value assigned to the agent key env var, or the caller's
 *      own key value.  (agent.wasm embeds a help string with a `sk-...`
 *      placeholder; that is not a secret and is accepted.)
 *   3. runs `bin/run-busybox.sh sh -c 'echo hi | grep hi'` and asserts `hi`;
 *   4. if API env vars are present, runs the TUI on a small pty via
 *      check-tui.py and asserts the first frame + a real reply (SKIP on no
 *      egress); otherwise prints an explicit SKIP line;
 *   5. static-checks tools/wasm-bundle/Dockerfile (no key, Alpine/nodejs,
 *      COPY + ENTRYPOINT).  `--docker` additionally builds the image via
 *      docker-build.sh and smoke-tests BusyBox inside it; a build/pull failure
 *      is reported as SKIP, never as a bundle failure.
 *
 * Success ends with: PASS: wasm tty bundle
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const BUILD = path.join(ROOT, 'build');
const ENV_KEY_NAME = 'UYA_AGENT_API_KEY';
const ASSIGN_RE = new RegExp(
  '\\b' + ENV_KEY_NAME + '\\s*=\\s*(?:"([^"\\n]*)"|\'([^\'\\n]*)\'|([^\\s"\'`;#]+))', 'g');

const ARGS = process.argv.slice(2);
const WANT_DOCKER = ARGS.includes('--docker');
const KEEP = ARGS.includes('--keep') || process.env.WASM_BUNDLE_KEEP === '1';
const TAR_ARG = ARGS.find((a) => !a.startsWith('--'));

let TMP = null;
process.once('exit', () => {
  if (TMP && !KEEP) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  } else if (TMP && KEEP) {
    console.log('[check] kept extracted bundle: ' + TMP);
  }
});

function fail(message) {
  console.error('FAIL: wasm tty bundle: ' + message);
  process.exit(1);
}

function pickTar() {
  if (TAR_ARG) {
    const p = path.resolve(TAR_ARG);
    if (!fs.existsSync(p)) fail('tar not found: ' + TAR_ARG);
    return p;
  }
  let names = [];
  try { names = fs.readdirSync(BUILD); } catch { /* handled below */ }
  names = names.filter((n) => /^c6os-wasm-tty-\d{8}\.tar\.gz$/.test(n));
  if (!names.length) {
    fail('no build/c6os-wasm-tty-*.tar.gz; run node tools/wasm-bundle/build-bundle.mjs first');
  }
  names.sort((a, b) => fs.statSync(path.join(BUILD, a)).mtimeMs -
                      fs.statSync(path.join(BUILD, b)).mtimeMs);
  return path.join(BUILD, names[names.length - 1]);
}

function listFiles(dir) {
  const out = [];
  const visit = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const a = path.join(abs, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) visit(a, r);
      else if (ent.isFile()) out.push({ abs: a, rel: r });
    }
  };
  visit(dir, '');
  return out;
}

function isPlaceholder(value) {
  const v = String(value || '').trim();
  if (!v) return true;
  if (/^(?:\.{3,}|…+|<[^>]*>|\{[^}]*\}|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\[[^\]]*\]|x{4,}|X{4,}|-{3,}|_+)$/.test(v)) return true;
  if (/^(?:sk-)?\.{3,}$/.test(v)) return true;
  if (/your[-_ ]?(?:api[-_ ]?)?(?:key|token|secret)/i.test(v)) return true;
  if (/(?:^|[-_.:/@])(?:fake|dummy|mock|sample|example|test|testing|placeholder|redacted|changeme|change-me|session|demo)(?:$|[-_.:/@])/i.test(v)) return true;
  return ['null', 'undefined', 'none', 'true', 'false'].includes(v.toLowerCase());
}

function scanText(label, text, findings, secretValue) {
  let m;
  const oc = /oc_sk_[A-Za-z0-9_-]{10,}/g;
  while ((m = oc.exec(text)) !== null) {
    findings.push(label + ': oc_sk_ token (redacted, len ' + m[0].length + ')');
  }
  ASSIGN_RE.lastIndex = 0;
  while ((m = ASSIGN_RE.exec(text)) !== null) {
    const value = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : (m[3] || ''));
    if (!isPlaceholder(value)) {
      findings.push(label + ': ' + ENV_KEY_NAME + ' assignment (redacted, len ' + value.length + ')');
    }
  }
  if (secretValue && secretValue.length >= 8 && text.includes(secretValue)) {
    findings.push(label + ': contains the caller\'s ' + ENV_KEY_NAME + ' value');
  }
}

function tail(text, n = 2) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  return lines.slice(-n).join(' | ');
}

function staticCheckDockerfile() {
  const file = path.join(HERE, 'Dockerfile');
  if (!fs.existsSync(file)) fail('tools/wasm-bundle/Dockerfile is missing');
  const src = fs.readFileSync(file, 'utf8');
  const required = [
    ['FROM alpine:', 'Alpine base image'],
    ['apk add --no-cache nodejs', 'apk nodejs'],
    ['COPY build/wasm-tty /opt/c6os', 'bundle COPY'],
    ['WORKDIR /opt/c6os', 'workdir'],
    ['ENTRYPOINT ["./bin/run-tui.sh"]', 'TUI entrypoint'],
  ];
  for (const [needle, what] of required) {
    if (!src.includes(needle)) fail('Dockerfile is missing ' + what + ' (' + needle + ')');
  }
  const findings = [];
  scanText('Dockerfile', src, findings, process.env[ENV_KEY_NAME]);
  if (findings.length) fail('Dockerfile has key material: ' + findings[0]);
  console.log('[check] Dockerfile: static checks OK');
}

function main() {
  const tar = pickTar();
  const tarBytes = fs.statSync(tar).size;
  console.log('[check] bundle tar: ' + path.relative(ROOT, tar) + ' (' + tarBytes + ' bytes)');

  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-wasm-tty-check-'));
  const x = spawnSync('tar', ['-xzf', tar, '-C', TMP], { encoding: 'utf8', timeout: 120000 });
  if (x.error) fail('tar extraction failed: ' + x.error.message);
  if (x.status !== 0) fail('tar extraction exited with status ' + x.status + ': ' + tail(x.stderr, 1));
  console.log('[check] extracted to: ' + TMP);

  const required = [
    'bin/run-tui.sh', 'bin/run-busybox.sh',
    'host/run-agent.mjs', 'host/imports.mjs', 'host/net-worker.mjs',
    'host/dns.mjs', 'host/tty-input.mjs',
    'host/alpine-run.mjs', 'host/alpine-cli.js', 'host/alpine-host.js',
    'wasm/c6os.wasm', 'wasm/uya-agent.wasm', 'wasm/busybox.wasm',
    'README.md',
  ];
  for (const rel of required) {
    const p = path.join(TMP, rel);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) fail('missing from bundle: ' + rel);
  }
  for (const rel of ['bin/run-tui.sh', 'bin/run-busybox.sh']) {
    if (!(fs.statSync(path.join(TMP, rel)).mode & 0o111)) fail(rel + ' is not executable');
  }

  const wasms = ['wasm/c6os.wasm', 'wasm/uya-agent.wasm', 'wasm/busybox.wasm'];
  for (const rel of wasms) {
    const buf = fs.readFileSync(path.join(TMP, rel));
    if (buf.length < 8 || buf.subarray(0, 4).toString('hex') !== '0061736d' ||
        buf.subarray(4, 8).toString('hex') !== '01000000') {
      fail(rel + ' is not a WebAssembly module');
    }
    console.log('[check] ' + rel + ': ' + buf.length + ' bytes, wasm magic OK');
  }

  const files = listFiles(TMP);
  const findings = [];
  const secretValue = process.env[ENV_KEY_NAME] || '';
  for (const f of files) {
    const buf = fs.readFileSync(f.abs);
    scanText(f.rel, buf.toString('latin1'), findings, secretValue);
  }
  if (findings.length) {
    for (const f of findings) console.error('  secret: ' + f);
    fail(findings.length + ' key material finding(s) in the bundle');
  }
  console.log('[check] secret scan: clean (' + files.length + ' files, sk-... placeholders ignored)');

  const busybox = spawnSync(path.join(TMP, 'bin', 'run-busybox.sh'),
    ['sh', '-c', 'echo hi | grep hi'], {
      cwd: TMP,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
  if (busybox.error) fail('run-busybox.sh failed to start: ' + busybox.error.message);
  if (busybox.status !== 0) {
    fail('run-busybox.sh exited ' + busybox.status + ': ' + tail(busybox.stderr, 2));
  }
  if (String(busybox.stdout || '').trim() !== 'hi') {
    fail("run-busybox.sh sh -c 'echo hi | grep hi' printed " +
      JSON.stringify(String(busybox.stdout || '').trim()));
  }
  console.log("[check] busybox: sh -c 'echo hi | grep hi' -> hi");

  // The runner must not depend on the caller's cwd: invoke the same script by
  // absolute path from an unrelated directory.
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'c6os-wasm-tty-cwd-'));
  try {
    const echo = spawnSync(path.join(TMP, 'bin', 'run-busybox.sh'), ['echo', 'cwd-ok'], {
      cwd: away,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    if (echo.status !== 0 || String(echo.stdout || '').trim() !== 'cwd-ok') {
      fail('run-busybox.sh does not work from another cwd: ' + tail(echo.stderr, 1));
    }
  } finally {
    fs.rmSync(away, { recursive: true, force: true });
  }

  staticCheckDockerfile();

  const missing = ['UYA_AGENT_BASE_URL', ENV_KEY_NAME].filter((k) => !process.env[k]);
  let tui = 'SKIP';
  if (process.env.WASM_BUNDLE_SKIP_TUI === '1') {
    console.log('SKIP: wasm tty bundle TUI (WASM_BUNDLE_SKIP_TUI=1)');
  } else if (missing.length) {
    console.log('SKIP: wasm tty bundle TUI (config incomplete: missing ' + missing.join(',') + ')');
  } else if (spawnSync('python3', ['--version'], { encoding: 'utf8' }).error) {
    console.log('SKIP: wasm tty bundle TUI (python3 not available for the pty harness)');
  } else {
    const t = spawnSync('python3', [path.join(HERE, 'check-tui.py'), TMP], {
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    if (t.stdout) process.stdout.write(t.stdout);
    if (t.error) fail('pty TUI runner failed: ' + t.error.message);
    if (t.status !== 0) {
      if (t.stderr) process.stderr.write(t.stderr);
      fail('bundle TUI check exited ' + t.status);
    }
    if (/PASS: bundle TUI/.test(String(t.stdout || ''))) tui = 'PASS';
    else if (/SKIP: no egress/.test(String(t.stdout || ''))) tui = 'SKIP';
    else fail('bundle TUI check neither PASSed nor SKIPped');
  }
  console.log('[check] TUI: ' + tui);

  if (WANT_DOCKER) {
    const tag = 'c6os-wasm-tty:check-' + process.pid;
    const b = spawnSync('bash', [path.join(HERE, 'docker-build.sh'), tag], {
      encoding: 'utf8',
      timeout: 600000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
    if (b.error || b.status !== 0) {
      console.log('SKIP: docker build (docker unavailable or base image pull failed: ' +
        tail(b.stderr || b.stdout || (b.error && b.error.message), 1) + ')');
    } else {
      const r = spawnSync('docker', ['run', '--rm', '--entrypoint', './bin/run-busybox.sh', tag,
        'sh', '-c', 'echo hi | grep hi'], {
        encoding: 'utf8',
        timeout: 180000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (r.status !== 0 || String(r.stdout || '').trim() !== 'hi') {
        fail('docker image BusyBox smoke failed: ' + tail(r.stderr, 1));
      }
      console.log('[check] docker image: busybox smoke OK (' + tag + ')');
      spawnSync('docker', ['rmi', '-f', tag], { encoding: 'utf8', timeout: 60000 });
    }
  } else {
    console.log('[check] docker build: not requested (use --docker)');
  }

  console.log('PASS: wasm tty bundle');
}

main();