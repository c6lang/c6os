#!/usr/bin/env node
// PROTOTYPE ONLY: host side of the explicit `env.uya_guest_exec` bridge used
// by a patched full-agent wasm (tools/wasm-probe/uya-full/guest-exec-patch.py).
//
// It is NOT a fork/exec implementation and does not claim V4 guest semantics.
// Three explicit routes, chosen from the exact command text:
//
//   pure `git clone <url> <guest-abs-dest>`  -> native git on the host, with
//       the checkout written into the exported guest root (V1 host bridge;
//       there is no usable guest git self-bootstrap in this tree).
//   pure `make check-wasm-core`              -> guest /bin/make.wasm via
//       runWasm(), because make's /proc/self/exe re-exec path does not work
//       through a `sh -c` wrapper in this VFS.
//   anything else                            -> guest /bin/sh -c via runWasm.
//
// A command that starts with `git clone` or `make` but is not one of the two
// exact, non-compound forms is rejected with rc=2 instead of silently falling
// back to a shell.
//
// Request JSON (argv[2], or UYA_GUEST_EXEC_REQ):
//   { root: "/host/dir", cwd: "/guest/abs/path", cmd: "...", allowGit: bool }
//
// Guest stdout/stderr are the host process's stdout/stderr, because
// tools/wasm-linux/linux-host.mjs maps guest fd 1/2 onto host fd 1/2.  The
// caller (run-agent.mjs) captures both and copies them back into agent
// linear memory.  Marker lines below are intentionally secret-free.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runWasm } from '../wasm-linux/linux-host.mjs';

const MARK = '[guest-exec]';

function die(msg, rc) {
  console.error(MARK + ' ' + msg);
  process.exit(rc);
}

const raw = process.argv[2] ?? process.env.UYA_GUEST_EXEC_REQ;
if (!raw) die('missing JSON request (argv[2] or UYA_GUEST_EXEC_REQ)', 2);

let req;
try {
  req = JSON.parse(raw);
} catch (e) {
  die('bad JSON request: ' + (e && e.message || e), 2);
}
if (!req || typeof req !== 'object' || Array.isArray(req)) {
  die('request must be a JSON object', 2);
}

const root = typeof req.root === 'string' && req.root ? path.resolve(req.root) : '';
const cmd = typeof req.cmd === 'string' ? req.cmd : '';
const cwdReq = typeof req.cwd === 'string' && req.cwd ? req.cwd : '/';
if (!root) die('request.root is required', 2);
if (!cmd) die('request.cmd is empty', 2);

let rootStat;
try {
  rootStat = fs.statSync(root);
} catch {
  die('guest root does not exist: ' + root, 2);
}
if (!rootStat.isDirectory()) die('guest root is not a directory: ' + root, 2);

/* ---- shell-ish tokenizer (no expansion, only enough to reject compounds) -- */
function shellWords(text) {
  const words = [];
  let cur = '';
  let have = false;
  let compound = false;
  let i = 0;
  const n = text.length;
  const flush = () => {
    if (have) {
      words.push(cur);
      cur = '';
      have = false;
    }
  };
  while (i < n) {
    const c = text[i];
    if (c === "'") {
      i += 1;
      have = true;
      while (i < n && text[i] !== "'") {
        cur += text[i];
        i += 1;
      }
      if (i >= n) return null;
      i += 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      have = true;
      while (i < n && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < n) {
          const next = text[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            cur += next;
            i += 2;
            continue;
          }
        }
        cur += text[i];
        i += 1;
      }
      if (i >= n) return null;
      i += 1;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= n) return null;
      have = true;
      cur += text[i + 1];
      i += 2;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      flush();
      i += 1;
      continue;
    }
    if (c === '\n') {
      compound = true;
      flush();
      i += 1;
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '<' || c === '>' ||
        c === '(' || c === ')' || c === '`') {
      compound = true;
      flush();
      if ((c === '&' || c === '|') && text[i + 1] === c) i += 2;
      else i += 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      compound = true;
      flush();
      i += 2;
      continue;
    }
    have = true;
    cur += c;
    i += 1;
  }
  flush();
  if (!words.length) return null;
  return { words, compound };
}

function mapGuestPath(guestRoot, guestPath) {
  if (typeof guestPath !== 'string' || guestPath[0] !== '/') return null;
  const parts = guestPath.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return null;
  const host = path.join(guestRoot, ...parts);
  const rel = path.relative(guestRoot, host);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return host;
}

function isGuestDir(guestRoot, guestPath) {
  const host = mapGuestPath(guestRoot, guestPath);
  if (!host) return false;
  try {
    return fs.statSync(host).isDirectory();
  } catch {
    return false;
  }
}

function unsupported(detail) {
  die('unsupported compound command: ' + detail, 2);
}

/* ---- native V1 git clone ------------------------------------------------ */
function runNativeGitClone(words) {
  const args = words.slice(2);
  if (args.length !== 2) {
    unsupported('git clone must be the exact form `git clone <url> <guest-abs-dest>`');
  }
  const url = args[0];
  const guestDest = args[1];
  if (!url || url.startsWith('-') || !guestDest || guestDest.startsWith('-')) {
    unsupported('git clone options are not supported; pass url and guest-absolute dest only');
  }
  const hostDest = mapGuestPath(root, guestDest);
  if (!hostDest) {
    unsupported('git clone dest must be a guest-absolute path inside the guest root');
  }
  try {
    fs.mkdirSync(path.dirname(hostDest), { recursive: true });
  } catch (e) {
    die('cannot create clone parent: ' + (e && e.message || e), 1);
  }
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const r = spawnSync('git', ['clone', url, hostDest], {
    cwd: root,
    env,
    encoding: null,
    timeout: 20 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.stdout && r.stdout.length) process.stdout.write(r.stdout);
  if (r.stderr && r.stderr.length) process.stderr.write(r.stderr);
  let rc;
  if (r.error) {
    console.error(MARK + ' native git clone spawn failed: ' + (r.error.message || r.error));
    rc = r.error.code === 'ENOENT' ? 127 : 1;
  } else {
    rc = typeof r.status === 'number' ? r.status : 1;
  }
  // No URL and no token in this marker; dest is a guest path we validated.
  console.error(MARK + ' native git clone -> rc=' + rc + ' (dest=' + guestDest + ')');
  process.exit(rc);
}

/* ---- guest make.wasm ---------------------------------------------------- */
function runGuestMake(words) {
  const args = words.slice(1);
  if (args.length !== 1 || args[0] !== 'check-wasm-core') {
    unsupported('only `make check-wasm-core` is supported (no options, no other targets)');
  }
  if (!isGuestDir(root, cwdReq)) {
    die('guest make cwd is not a directory in the guest root: ' + JSON.stringify(cwdReq), 2);
  }
  const makePath = path.join(root, 'bin', 'make.wasm');
  if (!fs.existsSync(makePath)) {
    die('guest /bin/make.wasm not found at ' + makePath, 127);
  }
  const env = {
    PATH: '/bin',
    HOME: '/home',
    TMPDIR: '/tmp',
    TZ: 'UTC',
    LANG: 'C',
    LC_ALL: 'C',
    WASM_GUEST: '1',
    WASM_C6: '/bin/c6.wasm',
    WASM_LL_LINK: '/bin/wasm-ll-link.wasm',
    WASM_MERGE: '/bin/wasm-merge.wasm',
    WASM_VALIDATE: '/bin/wasm-validate.wasm',
  };
  console.error(MARK + ' guest make.wasm start (cwd=' + cwdReq + ', hostExec=disabled)');
  let code = 1;
  try {
    code = runWasm(makePath, {
      root,
      cwd: cwdReq,
      argv: ['make', 'check-wasm-core'],
      env,
      hostExec: { enabled: false },
      verbose: false,
    });
  } catch (e) {
    console.error(MARK + ' guest make.wasm failed: ' + (e && e.stack || e));
    process.exit(126);
  }
  if (typeof code !== 'number') code = 1;
  console.error(MARK + ' guest make.wasm -> rc=' + code + ' (hostExec=disabled)');
  process.exit(code);
}

/* ---- dispatch ----------------------------------------------------------- */
const looksGitClone = /^\s*git\s+clone\b/.test(cmd);
const looksMake = /^\s*make\b/.test(cmd);
const parsed = shellWords(cmd);

if ((looksGitClone || looksMake) && !parsed) {
  unsupported('cannot parse the command text');
}

if (parsed && parsed.words[0] === 'git' && parsed.words[1] === 'clone') {
  if (parsed.compound) unsupported('git clone must be a single command with no pipes/&&/redirections');
  runNativeGitClone(parsed.words);
  // not reached
}

if (parsed && parsed.words[0] === 'make') {
  if (parsed.compound) unsupported('make must be a single command with no pipes/&&/redirections');
  runGuestMake(parsed.words);
  // not reached
}

/* ---- default: guest /bin/sh -c ----------------------------------------- */
const shPath = path.join(root, 'bin', 'sh');
let shStat = null;
try {
  shStat = fs.statSync(shPath);
} catch {
  shStat = null;
}
if (!shStat || !shStat.isFile()) {
  die(
    'guest /bin/sh not found at ' + shPath +
    ' (prototype root needs build/wasm-linux/sh-async.wasm copied to /bin/sh)',
    127
  );
}

let cwd = cwdReq;
if (!isGuestDir(root, cwd)) {
  console.error(
    MARK + ' cwd ' + JSON.stringify(cwdReq) +
    ' is not a directory in the guest root; running in /'
  );
  cwd = '/';
}

const allowGit = req.allowGit === true;
const hostExec = allowGit
  ? { enabled: true, allow: ['git'] }
  : { enabled: false };
const env = {
  PATH: '/bin',
  HOME: '/home',
  TMPDIR: '/tmp',
  LANG: 'C',
  LC_ALL: 'C',
};

console.error(
  MARK + ' running guest /bin/sh -c (cmd_len=' + Buffer.byteLength(cmd) +
  ', cwd=' + cwd + ', allowGit=' + allowGit + ', root=' + root + ')'
);

let code = 1;
try {
  code = runWasm(shPath, {
    root,
    cwd,
    argv: ['/bin/sh', '-c', cmd],
    env,
    hostExec,
    verbose: false,
  });
} catch (e) {
  console.error(MARK + ' guest /bin/sh failed: ' + (e && e.stack || e));
  process.exit(126);
}
process.exit(typeof code === 'number' ? code : 1);
