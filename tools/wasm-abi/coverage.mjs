#!/usr/bin/env node
/*
 * wasm-linux ABI 覆盖清单生成器。
 *
 * 输入（见 tools/wasm-abi/README.md）：
 *   - abi/wasm-linux/wasm_syscall.c6：实际实现分支（WASM_LX_SYS_* 或数值）。
 *   - abi/wasm-linux/wasm_abi.h：WASM_LX_SYS_* -> LX_SYS_* -> x86-64 号。
 *   - tombl/musl 的 arch/wasm32/bits/syscall.h.in：guest 实际使用的
 *     asm-generic 号（pin 见 MUSL_PIN）。
 *
 * 输出：
 *   - docs/wasm-linux-abi-coverage.md（自动生成，表不要手改）。
 *   - stdout 末行固定为：
 *       coverage: implemented=N stub=N missing=M total=T
 *
 * 用法：
 *   node tools/wasm-abi/coverage.mjs            # 生成/覆盖文档
 *   node tools/wasm-abi/coverage.mjs --check    # 只比较，不写文件
 *   MUSL_SYSCALL_H=/path/bits/syscall.h.in node tools/wasm-abi/coverage.mjs
 *
 * 许可：脚本本身随 c6os（Apache-2.0）。vendored 的 musl 头为 MIT，见
 * vendor/musl/COPYRIGHT；x86-64 号是 ABI 事实，来源是 Linux 内核的
 * arch/x86/entry/syscalls/syscall_64.tbl（Linux 6.x，uapi 编号）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_REL = 'docs/wasm-linux-abi-coverage.md';
const OUT_ABS = path.join(REPO_ROOT, OUT_REL);

const C6_SYSCALL = path.join(REPO_ROOT, 'abi/wasm-linux/wasm_syscall.c6');
const C6_ABI_HEADER = path.join(REPO_ROOT, 'abi/wasm-linux/wasm_abi.h');
const VENDORED_MUSL = path.join(__dirname, 'vendor/musl/arch/wasm32/bits/syscall.h.in');

/* tombl/musl 的 wasm32 端口。固定 commit，避免 guest 号表漂移。 */
const MUSL_PIN = '637b0d25dafa7e4740357f25fb0b5e3949f1ed1f';
const MUSL_URL =
  `https://raw.githubusercontent.com/tombl/musl/${MUSL_PIN}/arch/wasm32/bits/syscall.h.in`;
const MUSL_SHA256 =
  '295ad2317cacd61a0594b798049bd6aea533dad932eb54efdeb54342e6485b6b';

/* --------------------------------------------------------------------------
 * Linux x86-64 syscall 号（name:nr，空白分隔）。
 *
 * 转录自 Linux 6.x 的 arch/x86/entry/syscalls/syscall_64.tbl；这里只保留
 * name/number 事实，不复制内核代码。400+ 的高号段也保留，方便以后把
 * modern syscall 接到 c6os 内部 x86-64 分发上。
 * ------------------------------------------------------------------------ */
const X86_64_RAW = `
  read:0 write:1 open:2 close:3 stat:4 fstat:5
  lstat:6 poll:7 lseek:8 mmap:9 mprotect:10 munmap:11
  brk:12 rt_sigaction:13 rt_sigprocmask:14 rt_sigreturn:15 ioctl:16 pread64:17
  pwrite64:18 readv:19 writev:20 access:21 pipe:22 select:23
  sched_yield:24 mremap:25 msync:26 mincore:27 madvise:28 shmget:29
  shmat:30 shmctl:31 dup:32 dup2:33 pause:34 nanosleep:35
  getitimer:36 alarm:37 setitimer:38 getpid:39 sendfile:40 socket:41
  connect:42 accept:43 sendto:44 recvfrom:45 sendmsg:46 recvmsg:47
  shutdown:48 bind:49 listen:50 getsockname:51 getpeername:52 socketpair:53
  setsockopt:54 getsockopt:55 clone:56 fork:57 vfork:58 execve:59
  exit:60 wait4:61 kill:62 uname:63 semget:64 semop:65
  semctl:66 shmdt:67 msgget:68 msgsnd:69 msgrcv:70 msgctl:71
  fcntl:72 flock:73 fsync:74 fdatasync:75 truncate:76 ftruncate:77
  getdents:78 getcwd:79 chdir:80 fchdir:81 rename:82 mkdir:83
  rmdir:84 creat:85 link:86 unlink:87 symlink:88 readlink:89
  chmod:90 fchmod:91 chown:92 fchown:93 lchown:94 umask:95
  gettimeofday:96 getrlimit:97 getrusage:98 sysinfo:99 times:100 ptrace:101
  getuid:102 syslog:103 getgid:104 setuid:105 setgid:106 geteuid:107
  getegid:108 setpgid:109 getppid:110 getpgrp:111 setsid:112 setreuid:113
  setregid:114 getgroups:115 setgroups:116 setresuid:117 getresuid:118 setresgid:119
  getresgid:120 getpgid:121 setfsuid:122 setfsgid:123 getsid:124 capget:125
  capset:126 rt_sigpending:127 rt_sigtimedwait:128 rt_sigqueueinfo:129 rt_sigsuspend:130 sigaltstack:131
  utime:132 mknod:133 uselib:134 personality:135 ustat:136 statfs:137
  fstatfs:138 sysfs:139 getpriority:140 setpriority:141 sched_setparam:142 sched_getparam:143
  sched_setscheduler:144 sched_getscheduler:145 sched_get_priority_max:146 sched_get_priority_min:147 sched_rr_get_interval:148 mlock:149
  munlock:150 mlockall:151 munlockall:152 vhangup:153 modify_ldt:154 pivot_root:155
  _sysctl:156 prctl:157 arch_prctl:158 adjtimex:159 setrlimit:160 chroot:161
  sync:162 acct:163 settimeofday:164 mount:165 umount2:166 swapon:167
  swapoff:168 reboot:169 sethostname:170 setdomainname:171 iopl:172 ioperm:173
  create_module:174 init_module:175 delete_module:176 get_kernel_syms:177 query_module:178 quotactl:179
  nfsservctl:180 getpmsg:181 putpmsg:182 afs_syscall:183 tuxcall:184 security:185
  gettid:186 readahead:187 setxattr:188 lsetxattr:189 fsetxattr:190 getxattr:191
  lgetxattr:192 fgetxattr:193 listxattr:194 llistxattr:195 flistxattr:196 removexattr:197
  lremovexattr:198 fremovexattr:199 tkill:200 time:201 futex:202 sched_setaffinity:203
  sched_getaffinity:204 set_thread_area:205 io_setup:206 io_destroy:207 io_getevents:208 io_submit:209
  io_cancel:210 get_thread_area:211 lookup_dcookie:212 epoll_create:213 epoll_ctl_old:214 epoll_wait_old:215
  remap_file_pages:216 getdents64:217 set_tid_address:218 restart_syscall:219 semtimedop:220 fadvise64:221
  timer_create:222 timer_settime:223 timer_gettime:224 timer_getoverrun:225 timer_delete:226 clock_settime:227
  clock_gettime:228 clock_getres:229 clock_nanosleep:230 exit_group:231 epoll_wait:232 epoll_ctl:233
  tgkill:234 utimes:235 vserver:236 mbind:237 set_mempolicy:238 get_mempolicy:239
  mq_open:240 mq_unlink:241 mq_timedsend:242 mq_timedreceive:243 mq_notify:244 mq_getsetattr:245
  kexec_load:246 waitid:247 add_key:248 request_key:249 keyctl:250 ioprio_set:251
  ioprio_get:252 inotify_init:253 inotify_add_watch:254 inotify_rm_watch:255 migrate_pages:256 openat:257
  mkdirat:258 mknodat:259 fchownat:260 futimesat:261 newfstatat:262 unlinkat:263
  renameat:264 linkat:265 symlinkat:266 readlinkat:267 fchmodat:268 faccessat:269
  pselect6:270 ppoll:271 unshare:272 set_robust_list:273 get_robust_list:274 splice:275
  tee:276 sync_file_range:277 vmsplice:278 move_pages:279 utimensat:280 epoll_pwait:281
  signalfd:282 timerfd_create:283 eventfd:284 fallocate:285 timerfd_settime:286 timerfd_gettime:287
  accept4:288 signalfd4:289 eventfd2:290 epoll_create1:291 dup3:292 pipe2:293
  inotify_init1:294 preadv:295 pwritev:296 rt_tgsigqueueinfo:297 perf_event_open:298 recvmmsg:299
  fanotify_init:300 fanotify_mark:301 prlimit64:302 name_to_handle_at:303 open_by_handle_at:304 clock_adjtime:305
  syncfs:306 sendmmsg:307 setns:308 getcpu:309 process_vm_readv:310 process_vm_writev:311
  kcmp:312 finit_module:313 sched_setattr:314 sched_getattr:315 renameat2:316 seccomp:317
  getrandom:318 memfd_create:319 kexec_file_load:320 bpf:321 execveat:322 userfaultfd:323
  membarrier:324 mlock2:325 copy_file_range:326 preadv2:327 pwritev2:328 pkey_mprotect:329
  pkey_alloc:330 pkey_free:331 statx:332 io_pgetevents:333 rseq:334 uretprobe:335
  pidfd_send_signal:424 io_uring_setup:425 io_uring_enter:426 io_uring_register:427 open_tree:428 move_mount:429
  fsopen:430 fsconfig:431 fsmount:432 fspick:433 pidfd_open:434 clone3:435
  close_range:436 openat2:437 pidfd_getfd:438 faccessat2:439 process_madvise:440 epoll_pwait2:441
  mount_setattr:442 quotactl_fd:443 landlock_create_ruleset:444 landlock_add_rule:445 landlock_restrict_self:446 memfd_secret:447
  process_mrelease:448 futex_waitv:449 set_mempolicy_home_node:450
`;

const X86_64 = new Map(
  X86_64_RAW.trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((pair) => {
      const sep = pair.lastIndexOf(':');
      return [pair.slice(0, sep), Number(pair.slice(sep + 1))];
    })
);
const X86_64_BY_NR = new Map();
for (const [name, nr] of X86_64) {
  if (!X86_64_BY_NR.has(nr)) X86_64_BY_NR.set(nr, name);
}

/* musl 头里的 3264/*64 别名折叠：两边是同一个 syscall。 */
const MUSL_ALIASES = {
  _llseek: 'lseek',
  fadvise64_64: 'fadvise64',
  fcntl64: 'fcntl',
  fstat64: 'fstat',
  fstatat64: 'fstatat',
  fstatfs64: 'fstatfs',
  ftruncate64: 'ftruncate',
  sendfile64: 'sendfile',
  statfs64: 'statfs',
  truncate64: 'truncate'
};

/* 同名但 x86-64/asm-generic 叫法不同的 syscall。 */
const X86_64_NAME_ALIASES = {
  fstatat: 'newfstatat',
  newfstatat: 'fstatat'
};

/* 名字互认：c6os 以后用哪个名字实现都能对上同一行。 */
const CROSS_ALIASES = {
  fstatat: ['newfstatat'],
  newfstatat: ['fstatat']
};

/* 分支存在但只是“返回 0”的语义 stub（当前实现见 wasm_syscall.c6）。 */
const STUB_NAMES = new Set(['rt_sigaction', 'rt_sigprocmask']);

/* L0-L4 来自 docs/wasm-linux-generic-design.md §3；L4 同时兜底“暂不承诺”。 */
const PRIORITY = new Map();
function addPriority(level, names) {
  for (const name of names) {
    if (!PRIORITY.has(name)) PRIORITY.set(name, level);
  }
}
addPriority('L0', [
  'wasm_get_args', 'set_thread_area', 'set_tid_address',
  'write', 'exit', 'exit_group', 'brk'
]);
addPriority('L1', [
  'read', 'openat', 'close', 'fstat', 'lseek', 'getcwd',
  'clock_gettime', 'clock_gettime64', 'gettimeofday',
  'nanosleep', 'clock_nanosleep_time64',
  'ioctl', 'fcntl', 'dup', 'dup2', 'dup3',
  'getpid', 'gettid', 'rt_sigaction', 'rt_sigprocmask'
]);
addPriority('L2', [
  'fstatat', 'newfstatat', 'statx', 'getdents64', 'mkdirat', 'mknodat',
  'unlinkat', 'renameat', 'renameat2', 'fsync', 'fdatasync', 'sync',
  'syncfs', 'ftruncate', 'truncate', 'fallocate', 'readv', 'writev',
  'pread64', 'pwrite64', 'readlinkat', 'symlinkat', 'linkat', 'faccessat',
  'faccessat2', 'chdir', 'fchdir', 'umask', 'fchmod', 'fchmodat', 'fchownat',
  'flock', 'utimensat', 'sendfile', 'copy_file_range', 'fadvise64',
  'statfs', 'fstatfs', 'getrandom', 'uname', 'sysinfo', 'prlimit64',
  'getrlimit', 'clock_getres', 'ppoll', 'pselect6', 'getuid', 'geteuid',
  'getgid', 'getegid', 'getgroups', 'poll', 'times', 'getrusage',
  'getitimer', 'setitimer', 'alarm'
]);
addPriority('L3', [
  'socket', 'connect', 'sendto', 'recvfrom', 'bind', 'listen', 'accept',
  'accept4', 'getsockname', 'getpeername', 'setsockopt', 'getsockopt',
  'shutdown', 'sendmsg', 'recvmsg', 'socketpair', 'sendmmsg', 'recvmmsg',
  'epoll_create1', 'epoll_ctl', 'epoll_pwait', 'epoll_pwait2', 'eventfd2',
  'send', 'recv'
]);
/* clone/execve/wait4/futex/... 未列出的都落到 L4。 */

const PRIORITY_ORDER = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };
const STATUS_ORDER = { implemented: 0, stub: 1, missing: 2 };

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function displayPath(file) {
  const rel = path.relative(REPO_ROOT, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return file;
  return rel;
}

function readText(file, label) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`cannot read ${label} at ${file}: ${err.message}`);
  }
}

/* --------------------------------------------------------------------------
 * musl bits/syscall.h.in
 * ------------------------------------------------------------------------ */
function parseDefines(text) {
  const defines = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*#\s*define\s+(__NR(?:3264)?_[A-Za-z0-9_]+)\s+(.+?)\s*$/);
    if (!m) continue;
    defines.set(m[1], m[2].replace(/\/\*.*?\*\//g, '').trim());
  }
  return defines;
}

function numberExpr(expr, defines, archNr, depth) {
  if (expr == null || depth > 8) return null;
  const clean = expr.replace(/\/\*.*?\*\//g, '').trim();
  if (/^\d+$/.test(clean)) return Number(clean);
  const alias = clean.match(/^__NR(?:3264)?_([A-Za-z0-9_]+)$/);
  if (alias) {
    const raw = defines.get(`__NR_${alias[1]}`) ?? defines.get(`__NR3264_${alias[1]}`);
    if (raw !== undefined) return numberExpr(raw, defines, archNr, depth + 1);
  }
  const arch = clean.match(/^\(\s*__NR_arch_specific_syscall\s*\+\s*(\d+)\s*\)$/);
  if (arch && archNr != null) return archNr + Number(arch[1]);
  return null;
}

function muslShortName(token) {
  return token.replace(/^__NR3264_/, '').replace(/^__NR_/, '');
}

function parseMuslHeader(text) {
  const defines = parseDefines(text);
  const archNr = numberExpr(defines.get('__NR_arch_specific_syscall'), defines, null, 0);
  const byName = new Map();
  const rawAliases = new Map();

  for (const [token, raw] of defines) {
    if (token === '__NR_arch_specific_syscall' || token === '__NR_syscalls') continue;
    const short = muslShortName(token);
    const canonical = MUSL_ALIASES[short] ?? short;
    const nr = numberExpr(raw, defines, archNr, 0);
    const prev = byName.get(canonical);
    if (prev) {
      if (prev.asmNr !== nr) {
        console.error(
          `[warn] ${canonical}: conflicting asm-generic numbers ` +
            `${prev.asmNr} (${prev.asmRaw}) vs ${nr} (${short})`
        );
      } else {
        rawAliases.get(canonical)?.push(short);
      }
      continue;
    }
    byName.set(canonical, { name: canonical, asmNr: nr, asmRaw: short });
    rawAliases.set(canonical, [short]);
  }
  return [...byName.values()];
}

/* --------------------------------------------------------------------------
 * c6os 实现分支
 * ------------------------------------------------------------------------ */
function parseC6Macros(headerText) {
  const lx = new Map();
  for (const line of headerText.split('\n')) {
    const m = line.match(/^\s*#\s*define\s+LX_SYS_([A-Za-z0-9_]+)\s+(\d+)\s*$/);
    if (m) lx.set(m[1], Number(m[2]));
  }
  return lx;
}

function parseImplemented(sourceText, lx) {
  const impl = new Map();
  for (const m of sourceText.matchAll(/WASM_LX_SYS_([A-Za-z0-9_]+)/g)) {
    const name = m[1];
    if (impl.has(name)) continue;
    const nr = lx.get(name) ?? null;
    impl.set(name, { name, nr, numeric: false });
  }
  /* 兼容“数值分支”：if (nr == 1) / if (nr == (i64)1)。 */
  for (const m of sourceText.matchAll(/\bnr\s*==\s*(?:\(\s*i64\s*\)\s*)?(\d+)\b/g)) {
    const nr = Number(m[1]);
    const name = X86_64_BY_NR.get(nr);
    if (!name || impl.has(name)) continue;
    impl.set(name, { name, nr, numeric: true });
  }
  return impl;
}

/* --------------------------------------------------------------------------
 * 输入定位
 * ------------------------------------------------------------------------ */
async function resolveMuslHeader() {
  const env = process.env.MUSL_SYSCALL_H;
  if (env) {
    if (!fs.existsSync(env)) {
      fail(`MUSL_SYSCALL_H points to a missing file: ${env}`);
    }
    return { file: path.resolve(env), source: 'MUSL_SYSCALL_H' };
  }

  const candidates = [
    VENDORED_MUSL,
    path.join(REPO_ROOT, 'tools/wasm-linux/musl/arch/wasm32/bits/syscall.h.in'),
    path.join(REPO_ROOT, 'third_party/musl/arch/wasm32/bits/syscall.h.in')
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return { file, source: 'local' };
  }

  const cache = path.join(
    REPO_ROOT,
    'build/wasm-abi/musl/arch/wasm32/bits/syscall.h.in'
  );
  if (fs.existsSync(cache)) return { file: cache, source: 'cache' };

  console.log(`[wasm-abi] musl header missing; downloading pinned ${MUSL_PIN.slice(0, 12)}...`);
  try {
    const res = await fetch(MUSL_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (sha256(text) !== MUSL_SHA256) {
      throw new Error('sha256 mismatch against pinned header');
    }
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, text);
    return { file: cache, source: 'download' };
  } catch (err) {
    fail(
      `musl wasm32 syscall header unavailable (${err.message}); set ` +
        `MUSL_SYSCALL_H=/path/to/bits/syscall.h.in, or vendor the pinned ` +
        `header at ${displayPath(VENDORED_MUSL)}`
    );
  }
}

/* --------------------------------------------------------------------------
 * 建表
 * ------------------------------------------------------------------------ */
function x86NrFor(name) {
  if (X86_64.has(name)) return X86_64.get(name);
  const alias = X86_64_NAME_ALIASES[name];
  return alias && X86_64.has(alias) ? X86_64.get(alias) : null;
}

function buildRows(muslRows, impl) {
  const rows = muslRows.map((row) => ({
    name: row.name,
    asmNr: row.asmNr,
    x86Nr: x86NrFor(row.name),
    extra: false
  }));

  /* c6os 已实现、但 musl 号表里没有的 x86-only 名字（poll/send/recv）。
   * 这些分支对 musl guest 会被 ppoll/sendto/recvfrom 绕过；保留成额外行，
   * 避免“实现了却从清单里消失”。 */
  const rowNames = new Set(rows.map((row) => row.name));
  for (const rec of impl.values()) {
    if (rowNames.has(rec.name)) continue;
    const cross = CROSS_ALIASES[rec.name] ?? [];
    if (cross.some((name) => rowNames.has(name))) continue;
    rows.push({
      name: rec.name,
      asmNr: null,
      x86Nr: x86NrFor(rec.name),
      extra: true
    });
    rowNames.add(rec.name);
  }

  for (const row of rows) {
    const hit =
      impl.get(row.name) ??
      (CROSS_ALIASES[row.name] ?? [])
        .map((name) => impl.get(name))
        .find(Boolean) ??
      null;
    row.impl = hit;
    row.status = !hit ? 'missing' : STUB_NAMES.has(row.name) ? 'stub' : 'implemented';
    row.priority = PRIORITY.get(row.name) ?? 'L4';
  }

  rows.sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority] ?? 4;
    const pb = PRIORITY_ORDER[b.priority] ?? 4;
    if (pa !== pb) return pa - pb;
    const na = a.asmNr ?? Number.MAX_SAFE_INTEGER;
    const nb = b.asmNr ?? Number.MAX_SAFE_INTEGER;
    if (na !== nb) return na - nb;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return rows;
}

function summarize(rows) {
  const total = { implemented: 0, stub: 0, missing: 0, total: rows.length };
  for (const row of rows) total[row.status] += 1;
  return total;
}

function summarizeByPriority(rows) {
  const out = new Map();
  for (const row of rows) {
    if (!out.has(row.priority)) {
      out.set(row.priority, { implemented: 0, stub: 0, missing: 0, total: 0 });
    }
    const bucket = out.get(row.priority);
    bucket[row.status] += 1;
    bucket.total += 1;
  }
  return out;
}

function renderDoc({ rows, warnings, musl }) {
  const all = summarize(rows);
  const byPriority = summarizeByPriority(rows);
  const extraRows = rows.filter((row) => row.extra);
  const muslText = fs.readFileSync(musl.file, 'utf8');
  const muslHash = sha256(muslText);
  const lines = [];

  lines.push('# wasm-linux ABI coverage');
  lines.push('');
  lines.push(
    '> 本文件由 `node tools/wasm-abi/coverage.mjs` 生成。**不要手改表格**；' +
      '重跑方法、输入 pin 与许可见 `tools/wasm-abi/README.md`。'
  );
  lines.push('');
  lines.push('## 输入');
  lines.push('');
  lines.push(
    '- c6os ABI：`abi/wasm-linux/wasm_syscall.c6` + `abi/wasm-linux/wasm_abi.h`' +
      '（以实际分支名判定 implemented，内部号仍是 x86-64 风格）。'
  );
  lines.push(
    `- guest ABI：\`tombl/musl\` @ \`${MUSL_PIN}\` 的 ` +
      '`arch/wasm32/bits/syscall.h.in`（asm-generic 号）。'
  );
  lines.push(
    `- 本次使用：\`${displayPath(musl.file)}\`（sha256 ` +
      `\`${muslHash.slice(0, 16)}…\`，来源 ${musl.source}）。`
  );
  lines.push(
    '- x86-64 号：Linux 6.x `arch/x86/entry/syscalls/syscall_64.tbl`；' +
      '只转录 name/number，见脚本顶部注释。'
  );
  lines.push('');
  lines.push('## 判定');
  lines.push('');
  lines.push('- `implemented`：`wasm_syscall.c6` 有该名字的分支。**不代表号/结构布局已经正确**。');
  lines.push('- `stub`：分支存在，但固定返回 0（当前是 `rt_sigaction`/`rt_sigprocmask`）。');
  lines.push('- `missing`：未实现，走到分发末尾的 `-ENOSYS`。');
  lines.push('- `x86_64 nr` 的 `—`：asm-generic 独有的号（`wasm_get_args`、`wasm_sem_*`）、' +
    'arch-specific 号，或 x86-64 用同一个基础 syscall 承载的 `*_time64` 变体。');
  lines.push(
    '- `L0`-`L4`：`docs/wasm-linux-generic-design.md` 的交付级别；`L4` 同时兜底' +
      '“之后再做/不承诺”。名字以 musl/asm-generic 为准；`fstatat` 在 x86-64 叫 ' +
      '`newfstatat`。'
  );
  lines.push('');
  lines.push('## 统计');
  lines.push('');
  lines.push(
    `- **implemented ${all.implemented} / stub ${all.stub} / ` +
      `missing ${all.missing} / total ${all.total}**`
  );
  lines.push('');
  lines.push('| 级别 | implemented | stub | missing | total |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const level of ['L0', 'L1', 'L2', 'L3', 'L4']) {
    const b = byPriority.get(level);
    if (!b) continue;
    lines.push(
      `| ${level} | ${b.implemented} | ${b.stub} | ${b.missing} | ${b.total} |`
    );
  }
  lines.push(
    `| all | ${all.implemented} | ${all.stub} | ${all.missing} | ${all.total} |`
  );
  lines.push('');

  if (warnings.length) {
    lines.push('## 号表漂移警告');
    lines.push('');
    lines.push(
      '以下 c6os 宏的数值与 Linux x86-64 不一致。脚本仍按**名字**判定 ' +
        'implemented（分支确实存在），但 L1 翻译层必须按本表的 asm-generic 号重新' +
        '映射，不能把 c6os 的 `WASM_LX_SYS_*` 数值当 Linux 号：'
    );
    lines.push('');
    for (const warning of warnings) lines.push(`- ${warning}`);
    lines.push('');
  }

  if (extraRows.length) {
    lines.push('## 不在 musl 号表里的 c6os 分支');
    lines.push('');
    lines.push(
      '这些分支在 musl wasm32 上会被别的入口绕过（`poll`→`ppoll`、' +
        '`send`/`recv`→`sendto`/`recvfrom`），只作为现有 ABI 存量列出：'
    );
    lines.push('');
    for (const row of extraRows) lines.push(`- \`${row.name}\``);
    lines.push('');
  }

  lines.push('## 清单');
  lines.push('');
  lines.push('| name | x86_64 nr | asm-generic nr | c6os | priority |');
  lines.push('|---|---|---|---|---|');
  for (const row of rows) {
    const x86 = row.x86Nr == null ? '—' : String(row.x86Nr);
    const asm = row.asmNr == null ? '—' : String(row.asmNr);
    lines.push(
      `| \`${row.name}\` | ${x86} | ${asm} | ${row.status} | ${row.priority} |`
    );
  }
  lines.push('');
  lines.push(
    '> 末行统计由脚本打印；完整口径以脚本输出为准：' +
      `\`coverage: implemented=${all.implemented} stub=${all.stub} ` +
      `missing=${all.missing} total=${all.total}\`。`
  );
  lines.push('');
  return lines.join('\n');
}

/* --------------------------------------------------------------------------
 * main
 * ------------------------------------------------------------------------ */
async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log('usage: node tools/wasm-abi/coverage.mjs [--check]');
    return;
  }

  const musl = await resolveMuslHeader();
  const muslRows = parseMuslHeader(readText(musl.file, 'musl syscall header'));
  const lx = parseC6Macros(readText(C6_ABI_HEADER, 'wasm ABI header'));
  const impl = parseImplemented(readText(C6_SYSCALL, 'wasm syscall dispatcher'), lx);

  const warnings = [];
  for (const rec of impl.values()) {
    const expected = X86_64.get(rec.name);
    if (expected != null && rec.nr != null && expected !== rec.nr) {
      warnings.push(
        `\`${rec.name}\`: c6os=${rec.nr}, Linux x86-64=${expected}`
      );
    }
  }
  warnings.sort();

  const rows = buildRows(muslRows, impl);
  const stats = summarize(rows);
  const doc = renderDoc({ rows, warnings, musl });

  if (args.has('--check')) {
    const current = fs.existsSync(OUT_ABS) ? fs.readFileSync(OUT_ABS, 'utf8') : null;
    if (current !== doc) {
      fail(`${OUT_REL} is stale; rerun node tools/wasm-abi/coverage.mjs`);
    }
    console.log(`ok: ${OUT_REL} is up to date`);
  } else {
    fs.writeFileSync(OUT_ABS, doc);
    console.log(`[wasm-abi] wrote ${OUT_REL}`);
  }
  console.log(`[wasm-abi] musl header: ${displayPath(musl.file)} (pin ${MUSL_PIN.slice(0, 12)})`);
  if (warnings.length) {
    console.error(`[warn] ${warnings.length} number drift(s) vs Linux x86-64`);
    for (const warning of warnings) console.error(`[warn] ${warning}`);
  }
  /* 契约：这一行必须是 stdout 最后一行。 */
  console.log(
    `coverage: implemented=${stats.implemented} stub=${stats.stub} ` +
      `missing=${stats.missing} total=${stats.total}`
  );
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));