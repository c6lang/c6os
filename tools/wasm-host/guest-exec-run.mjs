#!/usr/bin/env node
// PROTOTYPE ONLY: run one command through the guest /bin/sh.
//
// This is the host side of the explicit `env.uya_guest_exec` bridge used by a
// patched full-agent wasm (tools/wasm-probe/uya-full/guest-exec-patch.py).
// It is NOT a fork/exec implementation and does not claim V4 guest semantics:
// it executes the guest wasm-linux /bin/sh in a separate node process whose
// VFS root is the caller-supplied guest root.
//
// Request JSON (argv[2], or UYA_GUEST_EXEC_REQ):
//   { root: "/host/dir", cwd: "/guest/abs/path", cmd: "...", allowGit: bool }
//
// Guest stdout/stderr are the host process's stdout/stderr, because
// tools/wasm-linux/linux-host.mjs maps guest fd 1/2 onto host fd 1/2.  The
// caller (run-agent.mjs) captures both and copies them back into agent
// linear memory; the host-side marker below is intentionally secret-free and
// proves the guest shell actually ran.
import fs from 'node:fs';
import path from 'node:path';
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

// The agent's c6os cwd is a host path (e.g. the repo root), which normally is
// not a directory inside the staged guest root.  A relative or host-absolute
// path cannot be guessed safely, so fall back to the guest / and say so.
function isGuestDir(guestRoot, guestPath) {
  if (typeof guestPath !== 'string' || guestPath[0] !== '/') return false;
  const parts = guestPath.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) return false;
  let host;
  try {
    host = path.join(guestRoot, ...parts);
  } catch {
    return false;
  }
  const rel = path.relative(guestRoot, host);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    return fs.statSync(host).isDirectory();
  } catch {
    return false;
  }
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
