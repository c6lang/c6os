#!/usr/bin/env node
/*
 * Acceptance: AGENT-DRIVEN V1-V3 clone+build inside wasm-linux.
 *
 * Unlike tools/wasm-v4/check-vps-session.mjs (scripted by the host), this
 * driver only stages a guest root and then asks the real uya-agent.wasm to
 * make exactly two `bash` tool calls:
 *
 *   call 1  git clone <url> /work/c6os      (native git via the V1 host bridge)
 *   call 2  make check-wasm-core            (guest /bin/make.wasm, cwd /work/c6os)
 *
 * The patched agent wasm (build/wasm-probe/uya-full/agent-guest-exec.wasm)
 * routes its bash tool through env.uya_guest_exec; tools/wasm-host/
 * guest-exec-run.mjs then chooses the native-git or guest-make route.  The
 * agent, not this script, issues both commands.  If the agent does not make
 * the two calls, this script FAILs; it never runs the commands itself to
 * fabricate a pass.
 *
 * Default clone URL is file://<this repo> (offline).  `--https` uses
 * https://github.com/c6lang/c6os.git and reports BLOCKED on network failure.
 *
 * Requires the API config in the environment (source ~/opencode-suppurt.conf);
 * values are never printed.  If UYA_AGENT_PROXY is set it is forwarded to the
 * host https_proxy/HTTPS_PROXY and to the agent as `--proxy`.
 *
 * Exit codes: 0 = PASS, 1 = FAIL, 3 = BLOCKED.
 * Success ends with exactly:
 *   PASS: agent-driven V1-V3 clone+build inside wasm-linux
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const LINUX_BUILD = path.resolve(
  process.env.WASM_LINUX_BUILD_DIR || path.join(REPO_ROOT, 'build/wasm-linux')
);
const C6_BUILD = path.resolve(
  process.env.WASM_C6_BUILD_DIR || '/tmp/build/wasm-c6'
);

const SH_WASM = path.join(LINUX_BUILD, 'sh-async.wasm');
const MAKE_WASM = path.join(LINUX_BUILD, 'make-recipe-async.wasm');
const BUSYBOX_WASM = path.join(LINUX_BUILD, 'busybox.wasm');
const C6_WASM = path.join(C6_BUILD, 'c6.wasm');
const LINK_WASM = path.join(C6_BUILD, 'wasm-ll-link.wasm');
const MERGE_WASM = path.join(C6_BUILD, 'wasm-merge.wasm');
const VALIDATE_WASM = path.join(C6_BUILD, 'wasm-validate.wasm');

const KERNEL = path.join(REPO_ROOT, 'build/wasm-load/c6os.wasm');
const RUNNER = path.join(REPO_ROOT, 'tools/wasm-host/run-agent.mjs');
const PATCHED_AGENT = path.join(
  REPO_ROOT, 'build/wasm-probe/uya-full/agent-guest-exec.wasm'
);
const PRISTINE_C = path.join(
  REPO_ROOT, 'build/wasm-probe/uya-full/agent.wasm.c'
);
const PATCH_PY = path.join(
  REPO_ROOT, 'tools/wasm-probe/uya-full/guest-exec-patch.py'
);
const BUILD_SH = path.join(
  REPO_ROOT, 'tools/wasm-probe/uya-full/build-guest-exec.sh'
);

const USE_HTTPS = process.argv.includes('--https');
const CLONE_URL = USE_HTTPS
  ? 'https://github.com/c6lang/c6os.git'
  : `file://${REPO_ROOT}`;
const GUEST_WORK = '/work/c6os';
const GUEST_ARTIFACT = `${GUEST_WORK}/build/wasm-core/c6os.wasm`;
const EXPECTED_SIZE = 127639;
const WASM_MAGIC = '0061736d';

const KEEP_ROOT = process.env.WASM_GUEST_KEEP === '1';

function stage(name) {
  console.log('\n== ' + name + ' ==');
}
function note(msg) {
  console.log('  ' + msg);
}
function tail(text, n = 2500) {
  const s = String(text || '');
  return s.length > n ? s.slice(-n) : s;
}
function fail(stageName, msg) {
  console.error(`FAIL at stage ${stageName}: ${msg}`);
  process.exit(1);
}
function blocked(stageName, msg) {
  console.error(`BLOCKED at stage ${stageName}: ${msg}`);
  process.exit(3);
}

function rel(p) {
  const r = path.relative(REPO_ROOT, p);
  return r.startsWith('..') ? p : r;
}

function ensurePatchedAgent() {
  if (!fs.existsSync(PRISTINE_C)) {
    blocked(
      'patched-agent',
      `missing ${rel(PRISTINE_C)}; run tools/wasm-probe/uya-full/run.sh once`
    );
  }
  const newestInput = Math.max(
    fs.statSync(PRISTINE_C).mtimeMs,
    fs.statSync(PATCH_PY).mtimeMs,
    fs.statSync(BUILD_SH).mtimeMs
  );
  if (
    fs.existsSync(PATCHED_AGENT) &&
    fs.statSync(PATCHED_AGENT).mtimeMs >= newestInput
  ) {
    note(`reusing ${rel(PATCHED_AGENT)}`);
    return PATCHED_AGENT;
  }
  stage('build patched agent');
  const r = spawnSync('bash', [BUILD_SH], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    fail('patched-agent', `cannot run build-guest-exec.sh: ${r.error.message}`);
  }
  if (r.status !== 0) {
    fail(
      'patched-agent',
      `build-guest-exec.sh exited ${r.status}\n${tail(r.stdout)}\n${tail(r.stderr)}`
    );
  }
  if (!fs.existsSync(PATCHED_AGENT)) {
    fail('patched-agent', 'build script succeeded but artifact is missing');
  }
  note(`built ${rel(PATCHED_AGENT)} (${fs.statSync(PATCHED_AGENT).size} bytes)`);
  return PATCHED_AGENT;
}

function stageGuestRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vps-'));
  for (const d of ['bin', 'dev', 'home', 'tmp', 'work']) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  const installs = [
    [SH_WASM, 'bin/sh'],
    [MAKE_WASM, 'bin/make.wasm'],
    [C6_WASM, 'bin/c6.wasm'],
    [LINK_WASM, 'bin/wasm-ll-link.wasm'],
    [MERGE_WASM, 'bin/wasm-merge.wasm'],
    [VALIDATE_WASM, 'bin/wasm-validate.wasm'],
    [BUSYBOX_WASM, 'bin/mkdir'],
    [BUSYBOX_WASM, 'bin/cat'],
    [BUSYBOX_WASM, 'bin/rm'],
    [BUSYBOX_WASM, 'bin/echo'],
  ];
  for (const [src, guestRel] of installs) {
    const dest = path.join(root, guestRel);
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755); // guest PATH lookup checks X_OK
  }
  fs.writeFileSync(path.join(root, 'dev/null'), '');
  return root;
}

function makePrompt() {
  return [
    'Use the bash tool exactly twice, in this exact order, and never merge the two commands:',
    `Call 1: command must be exactly "git clone ${CLONE_URL} ${GUEST_WORK}" and you must omit workdir.`,
    `Call 2: workdir must be "${GUEST_WORK}" and command must be exactly "make check-wasm-core".`,
    'Do not use cd, pipes, &&, ;, redirections or any other command; the bridge rejects compound commands.',
    'After the two calls, report both exit codes and whether /work/c6os/build/wasm-core/c6os.wasm exists.',
  ].join(' ');
}

function runAgent(agentWasm, root) {
  if (!fs.existsSync(KERNEL)) {
    blocked('kernel', `missing ${rel(KERNEL)}`);
  }
  if (!process.env.UYA_AGENT_BASE_URL || !process.env.UYA_AGENT_API_KEY) {
    blocked(
      'api-config',
      'UYA_AGENT_BASE_URL / UYA_AGENT_API_KEY are unset; ' +
      'source ~/opencode-suppurt.conf before running this script ' +
      '(values are never printed)'
    );
  }
  const logDir = path.join(root, 'tmp', 'guest-exec-logs');
  const env = {
    ...process.env,
    UYA_GUEST_EXEC_ROOT: root,
    UYA_GUEST_EXEC_LOG_DIR: logDir,
  };
  const proxy = process.env.UYA_AGENT_PROXY;
  if (proxy) {
    env.https_proxy = proxy;
    env.HTTPS_PROXY = proxy;
    env.http_proxy = proxy;
    env.HTTP_PROXY = proxy;
  }
  // run-agent.mjs resolves its kernel positional against ROOT with
  // path.join(ROOT, arg), so an absolute path would be duplicated.
  const kernelArg = path.relative(REPO_ROOT, KERNEL);
  const args = [RUNNER, kernelArg, agentWasm, '--'];
  if (proxy) args.push('--proxy', proxy);
  args.push(makePrompt());
  note(`runner: node ${rel(RUNNER)} <kernel> <patched-agent>${proxy ? ' --proxy <set>' : ''} -- <two-step prompt>`);
  const r = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 20 * 60 * 1000,
    maxBuffer: 128 * 1024 * 1024,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  fs.writeFileSync(path.join(root, 'agent-run.log'), out);
  if (r.error) {
    fail('agent-run', `runner failed to launch: ${r.error.message}`);
  }
  return { status: r.status, out, logDir };
}

function readRouteLog(dir, route) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return '';
  }
  const picked = names.filter(
    (n) => /^guest-exec-\d+-/.test(n) && n.includes('-' + route + '.')
  );
  return picked
    .map((n) => {
      try {
        return fs.readFileSync(path.join(dir, n), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
}

function assertAgentLoop(result) {
  const calls = [];
  const re = /\[guest-exec\] route=(\S+) rc=(-?\d+) out=(\d+)B err=(\d+)B/g;
  let m;
  while ((m = re.exec(result.out))) {
    calls.push({ route: m[1], rc: Number(m[2]), out: Number(m[3]) });
  }
  note(
    'bash calls: ' +
    (calls.length
      ? calls.map((c) => `${c.route} rc=${c.rc} out=${c.out}B`).join(', ')
      : '(none)')
  );
  note(
    `runner rc=${result.status}` +
    (result.status === 0 ? '' : ' (reply heuristic only; assertions use logs/artifacts)')
  );
  const ok = calls.filter((c) => c.rc === 0);
  if (calls.length === 0) {
    fail(
      'agent-loop',
      'the agent made no bash call at all\n--- runner tail ---\n' + tail(result.out)
    );
  }
  if (ok.length !== 2) {
    fail(
      'agent-loop',
      `expected exactly two successful bash calls, got ${ok.length} ` +
      `(all calls: ${calls.map((c) => c.route + ' rc=' + c.rc).join(', ')})\n` +
      '--- runner tail ---\n' + tail(result.out)
    );
  }
  if (ok[0].route !== 'native-git-clone') {
    fail(
      'agent-loop',
      `first successful call was ${ok[0].route}, expected native-git-clone\n` +
      '--- runner tail ---\n' + tail(result.out)
    );
  }
  if (ok[1].route !== 'guest-make') {
    fail(
      'agent-loop',
      `second successful call was ${ok[1].route}, expected guest-make\n` +
      '--- runner tail ---\n' + tail(result.out)
    );
  }
}

function assertClone(root, logDir) {
  if (!fs.existsSync(path.join(root, 'work', 'c6os', '.git'))) {
    fail(
      'clone',
      `${GUEST_WORK}/.git is missing after the agent-driven clone\n` +
      '--- clone log ---\n' + tail(readRouteLog(logDir, 'native-git-clone'))
    );
  }
  const log = readRouteLog(logDir, 'native-git-clone');
  if (!log.includes('[guest-exec] native git clone -> rc=0')) {
    fail(
      'clone',
      'clone route log lacks the native-git rc=0 marker\n' +
      '--- clone log ---\n' + tail(log)
    );
  }
  note('clone: native git via V1 host bridge; .git present');
}

function assertMake(root, logDir) {
  const log = readRouteLog(logDir, 'guest-make');
  if (!log.includes('[guest-exec] guest make.wasm -> rc=0 (hostExec=disabled)')) {
    fail(
      'guest-make',
      'make route log lacks the guest make.wasm rc=0 / hostExec=disabled marker\n' +
      '--- make log tail ---\n' + tail(log)
    );
  }
  if (!log.includes('PASS: wasm-validate: c6os')) {
    fail(
      'guest-make',
      'guest make output lacks "PASS: wasm-validate: c6os"\n' +
      '--- make log tail ---\n' + tail(log)
    );
  }
  note('make: guest make.wasm with hostExec=disabled; validator PASS printed');
}

function assertArtifact(root) {
  const artifact = path.join(root, GUEST_WORK, 'build', 'wasm-core', 'c6os.wasm');
  if (!fs.existsSync(artifact)) {
    fail('artifact', `missing ${artifact}`);
  }
  const st = fs.statSync(artifact);
  const magic = fs.readFileSync(artifact).subarray(0, 4).toString('hex');
  note(
    `artifact: ${GUEST_ARTIFACT} size=${st.size} magic=${magic}`
  );
  if (st.size !== EXPECTED_SIZE) {
    fail(
      'artifact',
      `${GUEST_ARTIFACT} is ${st.size} bytes, expected ${EXPECTED_SIZE}`
    );
  }
  if (magic !== WASM_MAGIC) {
    fail('artifact', `${GUEST_ARTIFACT} magic is ${magic}, expected ${WASM_MAGIC}`);
  }
}

function cleanup(root) {
  if (KEEP_ROOT) return;
  // Keep the runner log/artifacts on failure; on success the evidence was
  // already printed and the root is a temp dir.
}

(async () => {
  stage('prerequisites');
  const tools = [
    [SH_WASM, 'sh-async.wasm'],
    [MAKE_WASM, 'make-recipe-async.wasm'],
    [BUSYBOX_WASM, 'busybox.wasm'],
    [C6_WASM, 'c6.wasm'],
    [LINK_WASM, 'wasm-ll-link.wasm'],
    [MERGE_WASM, 'wasm-merge.wasm'],
    [VALIDATE_WASM, 'wasm-validate.wasm'],
  ];
  for (const [p, label] of tools) {
    if (!fs.existsSync(p)) {
      blocked(
        'guest-tools',
        `missing ${label}: ${p} (run node tools/wasm-v4/check-vps-session.mjs once to build them)`
      );
    }
  }
  const agentWasm = ensurePatchedAgent();
  note(`clone url: ${USE_HTTPS ? CLONE_URL : 'file://<repo>'}`);

  stage('stage guest root');
  const root = stageGuestRoot();
  note(`root=${root}`);
  note('bin: sh, make.wasm, c6.wasm, wasm-ll-link/merge/validate.wasm, busybox(mkdir/cat/rm/echo)');

  stage('agent-driven two-step session');
  const result = runAgent(agentWasm, root);
  assertAgentLoop(result);
  assertClone(root, result.logDir);
  assertMake(root, result.logDir);
  assertArtifact(root);
  note(`runner log kept at ${path.join(root, 'agent-run.log')}`);
  cleanup(root);

  console.log('\nPASS: agent-driven V1-V3 clone+build inside wasm-linux');
})().catch((e) => {
  console.error('FAIL at stage harness: ' + (e && e.stack || e));
  process.exit(1);
});
