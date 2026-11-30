#!/usr/bin/env node
/*
 * Acceptance checks for tools/wasm-alpine (Alpine-edge BusyBox 1.38.0 on
 * wasm32-wasip1, fork-free subset).
 *
 * If build/wasm-alpine/busybox.wasm is missing this runs build.sh first.
 * Set WASM_ALPINE_SKIP_BUILD=1 to fail instead (useful when CI builds alone).
 *
 * Success ends with exactly: PASS: wasm alpine busybox
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const WASM = path.join(REPO_ROOT, 'build', 'wasm-alpine', 'busybox.wasm');
const BUILD_SH = path.join(__dirname, 'build.sh');
const RUN_MJS = path.join(__dirname, 'run.mjs');
const CHILD_ENV = { ...process.env, NODE_NO_WARNINGS: '1' };

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

if (!fs.existsSync(WASM)) {
  if (process.env.WASM_ALPINE_SKIP_BUILD === '1') {
    fail(`${path.relative(REPO_ROOT, WASM)} is missing; run bash tools/wasm-alpine/build.sh first`);
  }
  console.log(`[check] ${path.relative(REPO_ROOT, WASM)} missing; running build.sh first`);
  const build = spawnSync('bash', [BUILD_SH], { cwd: REPO_ROOT, stdio: 'inherit' });
  if (build.error) fail(`could not run build.sh: ${build.error.message}`);
  if (build.status !== 0) fail(`build.sh exited with status ${build.status}`);
  if (!fs.existsSync(WASM)) fail('build.sh succeeded but busybox.wasm is still missing');
}

function invoke(args, { input, cwd } = {}) {
  const options = {
    cwd: cwd || REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: CHILD_ENV
  };
  if (input !== undefined) options.input = input;
  return spawnSync(process.execPath, [RUN_MJS, ...args], options);
}

let checks = 0;
let failures = 0;

function describeFailure(result) {
  const parts = [];
  if (result.error) parts.push(`spawn error: ${result.error.message}`);
  parts.push(`status: ${result.status}`);
  parts.push(`stdout: ${JSON.stringify(result.stdout || '')}`);
  if (result.stderr) {
    const tail = String(result.stderr).trim().split('\n').slice(-3).join(' | ');
    parts.push(`stderr tail: ${tail}`);
  }
  return parts.join('\n  ');
}

function check(name, args, expected, opts = {}) {
  checks++;
  const result = invoke(args, opts);
  const got = result.stdout || '';
  const ok = !result.error && result.status === 0 && got === expected;
  if (ok) {
    console.log(`ok ${name}: ${JSON.stringify(expected)}`);
    return true;
  }
  failures++;
  console.error(`FAIL ${name}: node tools/wasm-alpine/run.mjs ${args.map((a) => JSON.stringify(a)).join(' ')}`);
  console.error(`  expected: ${JSON.stringify(expected)}`);
  console.error(`  ${describeFailure(result)}`);
  return false;
}

// Required shell/applet behaviour.
check('echo hi', ['echo', 'hi'], 'hi\n');
check('ash pipe grep', ['sh', '-c', 'echo hi | grep hi'], 'hi\n');
check('ash pipe sort', ['sh', '-c', 'printf "b\\na\\n" | sort'], 'a\nb\n');
check('awk field', ['awk', '{ print $2 }'], 'b\nd\n', { input: 'a b\nc d\n' });
check('sed substitute', ['sed', 's/foo/bar/'], 'bar bar\n', { input: 'foo bar\n' });

// Redirection + preopened cwd (one redirected command per shell invocation;
// the vendored fork-free shim does not restore fd 1 across commands yet).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-alpine-check-'));
try {
  const write = invoke(['sh', '-c', 'echo hi > out.txt'], { cwd: tmp });
  checks++;
  let ok = !write.error && write.status === 0 && write.stdout === '';
  let fileText = null;
  try {
    fileText = fs.readFileSync(path.join(tmp, 'out.txt'), 'utf8');
  } catch {
    fileText = null;
  }
  if (ok && fileText === 'hi\n') {
    console.log('ok redirect write: out.txt == "hi\\n"');
  } else {
    failures++;
    ok = false;
    console.error('FAIL redirect write: sh -c \'echo hi > out.txt\'');
    console.error(`  expected out.txt == "hi\\n"`);
    console.error(`  ${describeFailure(write)}`);
    console.error(`  out.txt: ${JSON.stringify(fileText)}`);
  }

  if (ok) {
    check('redirect read', ['cat', 'out.txt'], 'hi\n', { cwd: tmp });
  } else {
    checks++;
    failures++;
    console.error('FAIL redirect read: skipped because redirect write failed');
  }

  fs.writeFileSync(path.join(tmp, 'in.txt'), 'x foo\n');
  check('sed file', ['sed', 's/foo/bar/', 'in.txt'], 'x bar\n', { cwd: tmp });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`FAIL: wasm alpine busybox (${failures}/${checks} checks failed)`);
  process.exit(1);
}

console.log(`[check] ${checks}/${checks} checks passed`);
console.log('PASS: wasm alpine busybox');