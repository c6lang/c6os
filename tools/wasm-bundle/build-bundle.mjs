#!/usr/bin/env node
/*
 * Build the user-facing wasm tty bundle.
 *
 * Inputs (all under build/, produced by the accepted wasm line):
 *   build/wasm-load/c6os.wasm
 *   build/wasm-probe/uya-full/agent.wasm
 *   build/wasm-alpine/busybox.wasm   (built on demand via build.sh)
 *
 * Output:
 *   build/wasm-tty/                  unpacked, ready to run
 *   build/c6os-wasm-tty-<YYYYMMDD>.tar.gz
 *
 * The bundle is self-contained: Node host modules, the three wasm modules and
 * two shell entry points.  It never contains API keys; run-tui reads config
 * from the caller's environment at runtime.
 *
 * Two local adaptations are applied to a *copy* of the hosts (the originals in
 * tools/wasm-host and tools/wasm-alpine stay untouched):
 *   - run-agent.mjs: ROOT is the bundle root (one level up instead of two) and
 *     the kernel path is resolved, so `run-tui.sh` can pass absolute paths.
 *     The DNS relay log moves to TMPDIR instead of writing a build/ tree into
 *     the extracted bundle.
 *   - bin/cli.js: the wasm path is wasm/busybox.wasm and the in-bundle
 *     `time` builtin spawns host/alpine-cli.js.
 *
 * Success ends with: PASS: wasm tty bundle built
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const BUILD = path.join(ROOT, 'build');
const OUT = path.join(BUILD, 'wasm-tty');
const KERNEL_SRC = path.join(BUILD, 'wasm-load', 'c6os.wasm');
const AGENT_SRC = path.join(BUILD, 'wasm-probe', 'uya-full', 'agent.wasm');
const BUSYBOX_SRC = path.join(BUILD, 'wasm-alpine', 'busybox.wasm');
const HOST_SRC = path.join(ROOT, 'tools', 'wasm-host');
const ALPINE_SRC = path.join(ROOT, 'tools', 'wasm-alpine');

function fail(message) {
  console.error('FAIL: wasm tty bundle: ' + message);
  process.exit(1);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate());
}

function needFile(file, label, hint) {
  let st;
  try { st = fs.statSync(file); } catch { st = null; }
  if (!st || !st.isFile() || st.size === 0) {
    fail(label + ' missing or empty: ' + path.relative(ROOT, file) +
      (hint ? ' (' + hint + ')' : ''));
  }
  return st.size;
}

function run(command, args, options) {
  const r = spawnSync(command, args, {
    stdio: 'inherit',
    timeout: 30 * 60 * 1000,
    ...options,
  });
  if (r.error) fail(command + ' failed: ' + r.error.message);
  if (r.status !== 0) fail(command + ' exited with status ' + r.status);
}

function copyFile(src, rel) {
  const dst = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, 0o644);
}

function writeFile(rel, content, mode = 0o644) {
  const dst = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, content);
  fs.chmodSync(dst, mode);
}

// Apply exactly one occurrence of each transformation; fail loudly if the
// upstream source drifted instead of silently shipping a broken host.
function transform(label, src, pairs) {
  let out = src;
  for (const { from, to } of pairs) {
    const count = out.split(from).length - 1;
    if (count !== 1) {
      fail(label + ' transformation expected exactly one match, found ' +
        count + ': ' + from.slice(0, 80));
    }
    out = out.replace(from, to);
  }
  return out;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: node tools/wasm-bundle/build-bundle.mjs');
  console.log('');
  console.log('Builds build/wasm-tty/ and build/c6os-wasm-tty-<YYYYMMDD>.tar.gz.');
  console.log('If build/wasm-alpine/busybox.wasm is missing, runs');
  console.log('tools/wasm-alpine/build.sh (set WASM_BUNDLE_SKIP_BUILD=1 to fail instead).');
  process.exit(0);
}

for (const p of [KERNEL_SRC, AGENT_SRC]) {
  needFile(p, path.basename(p));
}
if (!fs.existsSync(BUSYBOX_SRC)) {
  if (process.env.WASM_BUNDLE_SKIP_BUILD === '1') {
    fail('build/wasm-alpine/busybox.wasm is missing; run bash tools/wasm-alpine/build.sh first');
  }
  console.log('[bundle] build/wasm-alpine/busybox.wasm missing; running tools/wasm-alpine/build.sh');
  run('bash', [path.join(ALPINE_SRC, 'build.sh')], { cwd: ROOT });
}
needFile(BUSYBOX_SRC, 'busybox.wasm');

for (const f of ['run-agent.mjs', 'imports.mjs', 'net-worker.mjs', 'dns.mjs',
  'tty-input.mjs']) {
  needFile(path.join(HOST_SRC, f), 'tools/wasm-host/' + f);
}
for (const f of ['run.mjs', 'bin/cli.js', 'src/host.js', 'LICENSE.busybox-wasi']) {
  needFile(path.join(ALPINE_SRC, f), 'tools/wasm-alpine/' + f);
}

const kernelBytes = needFile(KERNEL_SRC, 'c6os.wasm');
const agentBytes = needFile(AGENT_SRC, 'agent.wasm');
const busyboxBytes = needFile(BUSYBOX_SRC, 'busybox.wasm');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'bin'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'host'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'wasm'), { recursive: true });

// ---- wasm payloads -------------------------------------------------------
copyFile(KERNEL_SRC, 'wasm/c6os.wasm');
copyFile(AGENT_SRC, 'wasm/uya-agent.wasm');
copyFile(BUSYBOX_SRC, 'wasm/busybox.wasm');

// ---- uya-agent TUI host --------------------------------------------------
for (const f of ['imports.mjs', 'net-worker.mjs', 'dns.mjs', 'tty-input.mjs']) {
  copyFile(path.join(HOST_SRC, f), 'host/' + f);
}

const runnerSrc = fs.readFileSync(path.join(HOST_SRC, 'run-agent.mjs'), 'utf8');
const runnerBundle = transform('host/run-agent.mjs', runnerSrc, [
  {
    from: "const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');",
    to: "const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');",
  },
  {
    from: 'const kernelBytes = fs.readFileSync(path.join(ROOT, KERNEL));',
    to: 'const kernelBytes = fs.readFileSync(path.resolve(ROOT, KERNEL));',
  },
  {
    from: "  const logfile = path.join(ROOT, 'build/wasm-host/dns-relay.log');",
    to: "  const logfile = path.join(process.env.TMPDIR || '/tmp', 'c6os-wasm-tty-dns-relay-' + process.pid + '.log');",
  },
]);
writeFile('host/run-agent.mjs',
  '// Generated copy of tools/wasm-host/run-agent.mjs for the wasm tty bundle.\n' +
  '// Local changes: ROOT is the bundle root, wasm paths are resolved\n' +
  '// (absolute paths work), and the DNS relay log lives in TMPDIR.\n' +
  runnerBundle);

// ---- BusyBox host --------------------------------------------------------
copyFile(path.join(ALPINE_SRC, 'src/host.js'), 'host/alpine-host.js');
copyFile(path.join(ALPINE_SRC, 'LICENSE.busybox-wasi'), 'LICENSE.busybox-wasi');

const cliSrc = fs.readFileSync(path.join(ALPINE_SRC, 'bin/cli.js'), 'utf8');
const cliBundle = transform('host/alpine-cli.js', cliSrc, [
  {
    from: "import { createBusyboxBridge, wrapWasiPipes } from '../src/host.js';",
    to: "import { createBusyboxBridge, wrapWasiPipes } from './alpine-host.js';",
  },
  {
    from: "  : path.join(__dirname, '..', '..', '..', 'build', 'wasm-alpine', 'busybox.wasm');",
    to: "  : path.join(__dirname, '..', 'wasm', 'busybox.wasm');",
  },
  {
    from: "      const res = spawnSync(process.execPath, [path.join(__dirname, 'cli.js'), ...subArgs], {",
    to: "      const res = spawnSync(process.execPath, [path.join(__dirname, 'alpine-cli.js'), ...subArgs], {",
  },
]);
const cliShebangEnd = cliBundle.startsWith('#!') ? cliBundle.indexOf('\n') + 1 : 0;
writeFile('host/alpine-cli.js',
  (cliShebangEnd ? cliBundle.slice(0, cliShebangEnd) : '#!/usr/bin/env node\n') +
  '// Generated copy of tools/wasm-alpine/bin/cli.js for the wasm tty bundle.\n' +
  '// Local changes: imports host/alpine-host.js, loads ../wasm/busybox.wasm and\n' +
  "// re-spawns host/alpine-cli.js for the `time` builtin.\n" +
  cliBundle.slice(cliShebangEnd));

writeFile('host/alpine-run.mjs', [
  '#!/usr/bin/env node',
  '// Bundle entry point for the Alpine-edge BusyBox 1.38.0 wasm shell.',
  "import './alpine-cli.js';",
  '',
].join('\n'));

// ---- entry scripts -------------------------------------------------------
writeFile('bin/run-tui.sh', [
  '#!/bin/sh',
  '# uya-agent TUI on c6os.wasm.  Must be run from a real terminal.',
  '# API config comes from the environment (source ~/opencode-suppurt.conf).',
  'set -eu',
  'DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
  'exec node "$DIR/host/run-agent.mjs" --tui "$DIR/wasm/c6os.wasm" "$DIR/wasm/uya-agent.wasm" "$@"',
  '',
].join('\n'), 0o755);

writeFile('bin/run-busybox.sh', [
  '#!/bin/sh',
  '# Alpine-edge BusyBox 1.38.0 shell running on wasm32-wasip1.',
  '# Arguments are forwarded to the BusyBox runner; the current directory is',
  '# the only preopened directory.',
  'set -eu',
  'DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
  'exec node "$DIR/host/alpine-run.mjs" "$@"',
  '',
].join('\n'), 0o755);

// ---- README --------------------------------------------------------------
const DATE = stamp();
const readme = [
  '# c6os wasm tty bundle (' + DATE + ')',
  '',
  '直接在 Node 上跑的 uya-agent TUI + Alpine edge BusyBox 1.38.0 wasm 包。',
  '**这不是完整的 Alpine 发行版**，也不是把 x86 ELF 当 wasm 跑：这里只有',
  'c6os.wasm（Linux ABI 垫片）、uya-agent.wasm（真实 agent）和 BusyBox 1.38.0',
  '的 fork-free wasm32-wasip1 重编。',
  '',
  '## 前置条件',
  '',
  '- Node.js（验收用 v24；需要 worker_threads、SharedArrayBuffer、`node:wasi`）。',
  '- 真实终端（TTY）：`run-tui.sh` 需要 stdin 和 stdout 都是 tty。',
  '- API 配置只放在运行时环境里。bundle 内没有任何 key。',
  '',
  '## 解包',
  '',
  '```sh',
  'tar -xzf c6os-wasm-tty-' + DATE + '.tar.gz -C c6os-wasm-tty',
  'cd c6os-wasm-tty',
  '```',
  '',
  '## 启动 agent TUI',
  '',
  '先把 API 配置导入当前 shell（仓库里的本机文件是 `~/opencode-suppurt.conf`）：',
  '',
  '```sh',
  'set -a; . ~/opencode-suppurt.conf; set +a',
  './bin/run-tui.sh',
  '```',
  '',
  '脚本用自身路径定位 host/wasm，因此从任意目录调用都可以。进入 TUI 后输入',
  '`hi` 回车会发起真实请求；Ctrl-C 退出并恢复终端。`--` 之后的参数会透传给',
  'agent，例如 `./bin/run-tui.sh -- --model ...`。',
  '',
  '## 跑 BusyBox wasm shell',
  '',
  '```sh',
  "./bin/run-busybox.sh sh -c 'echo hi | grep hi'",
  './bin/run-busybox.sh echo hi',
  './bin/run-busybox.sh awk \'{ print $2 }\'',
  '```',
  '',
  '参数原样转发给 BusyBox runner；调用时的当前目录是唯一 preopen 的目录，',
  'guest 看不到其它宿主机路径。支持 ash 变量/循环/函数/命令替换/管道，以及',
  'awk、sed、grep、sort、find 等常用 applet。',
  '',
  '边界：无 fork/exec（未知命令、外部二进制、`./script` 不可用）、无真正的',
  'signal、无网络 applet、无 apk/用户/权限模型。BusyBox 版本固定为 Alpine edge',
  '的 1.38.0，不等同于 Alpine 3.22 的 BusyBox 1.37。',
  '',
  '## 目录',
  '',
  '```',
  'bin/run-tui.sh          # uya-agent TUI',
  'bin/run-busybox.sh      # BusyBox wasm shell',
  'host/run-agent.mjs      # TUI 的 Node 宿主（含 Win32 console shim）',
  'host/imports.mjs        # c6os 的 fs/socket/poll Node shim',
  'host/net-worker.mjs     # socket/DNS worker（imports.mjs 依赖）',
  'host/dns.mjs            # DNS relay 解析器',
  'host/tty-input.mjs      # stdin worker（SharedArrayBuffer 环）',
  'host/alpine-run.mjs     # BusyBox 入口',
  'host/alpine-cli.js      # WASI Preview 1 宿主',
  'host/alpine-host.js     # in-memory pipe / env bridge',
  'wasm/c6os.wasm          # Linux ABI 内核',
  'wasm/uya-agent.wasm     # 真实 agent（约 17 MB）',
  'wasm/busybox.wasm       # Alpine edge BusyBox 1.38.0',
  'LICENSE.busybox-wasi    # BusyBox wasm 宿主代码的 GPL-2.0 文本',
  'README.md',
  '```',
  '',
  '## Docker',
  '',
  '镜像只是 Node 宿主，wasm 载荷在镜像里；key 只在 `docker run` 时通过',
  '`--env-file` 注入，不写进镜像层。',
  '',
  '```sh',
  'docker build -f tools/wasm-bundle/Dockerfile -t c6os-wasm-tty .',
  'docker run --rm -it --env-file ~/opencode-suppurt.conf c6os-wasm-tty',
  '```',
  '',
  '`build/` 在本仓库里可能是指向 worktree 外的符号链接；这种 checkout 请用',
  '`bash tools/wasm-bundle/docker-build.sh`（它会先组一个只含 bundle 的临时',
  '构建上下文），或在 `build/` 是真实目录的 checkout 里直接 `docker build`。',
  '',
  '## 安全',
  '',
  '- bundle 和镜像里没有任何 API key / token；检查用',
  '  `node tools/wasm-bundle/check-bundle.mjs`。',
  '- 不要把 `opencode-suppurt.conf` 复制进解包目录或镜像。',
  '- 版本/产物固定在本 bundle 内；上游源码树不随包分发。',
  '',
].join('\n');
writeFile('README.md', readme);

// ---- tar + verification --------------------------------------------------
const tarName = 'c6os-wasm-tty-' + DATE + '.tar.gz';
const tarPath = path.join(BUILD, tarName);
fs.rmSync(tarPath, { force: true });
run('tar', ['-czf', tarPath, '-C', OUT, '.']);

const listed = spawnSync('tar', ['-tzf', tarPath], { encoding: 'utf8', timeout: 120000 });
if (listed.error) fail('tar -tzf failed: ' + listed.error.message);
if (listed.status !== 0) fail('tar -tzf exited with status ' + listed.status);
const entries = new Set(String(listed.stdout || '').split('\n')
  .map((s) => s.replace(/^\.\//, '')).filter(Boolean));
const required = [
  'bin/run-tui.sh', 'bin/run-busybox.sh',
  'host/run-agent.mjs', 'host/imports.mjs', 'host/net-worker.mjs',
  'host/dns.mjs', 'host/tty-input.mjs',
  'host/alpine-run.mjs', 'host/alpine-cli.js', 'host/alpine-host.js',
  'wasm/c6os.wasm', 'wasm/uya-agent.wasm', 'wasm/busybox.wasm',
  'README.md',
];
for (const name of required) {
  if (!entries.has(name)) fail('tar is missing ' + name);
}
for (const script of ['bin/run-tui.sh', 'bin/run-busybox.sh']) {
  const mode = fs.statSync(path.join(OUT, script)).mode & 0o111;
  if (!mode) fail(script + ' is not executable');
}

const tarBytes = fs.statSync(tarPath).size;
const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex');
console.log('kernel bytes:  ' + kernelBytes);
console.log('agent bytes:   ' + agentBytes);
console.log('busybox bytes: ' + busyboxBytes);
console.log('bundle:        ' + path.relative(ROOT, OUT));
console.log('tar:           ' + path.relative(ROOT, tarPath) + ' (' + tarBytes + ' bytes)');
console.log('sha256:        ' + sha);
console.log('PASS: wasm tty bundle built');