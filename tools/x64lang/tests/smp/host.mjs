#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
/* host.mjs -- the cooperative-scheduler host for the M1 thread tests.
 *
 * The runtime (X64_SMP) owns the task table, the run queues and the futex
 * state; this host owns what a kernel would own: the fd table, the monotonic
 * clock, the signal dispositions, and -- the one interesting part -- the
 * asyncify dance that turns one wasm instance into N guest tasks.
 *
 *   node host.mjs <guest.wasm> [--ncpu N] [--trace] [--stats] [--expect-exit N]
 *
 * The loop is exactly what the page adapter has to implement:
 *
 *   _start()                       run the guest until the first switch
 *   asyncify_stop_unwind()         settle the unwind that returned to us
 *   x64_sched_post_unwind()        copy the parent's spill image to a clone
 *   x64_sched_pick()               next task, or -1 all-blocked, or -2 group done
 *   x64_sched_prep(t)              swap the task's register file into %x64.state
 *   asyncify_start_rewind(slot)    resume that task's chain
 *   _start()                       replay to its parked syscall and continue
 *
 * No guest code runs between two `_start()` calls, so the runtime is the only
 * writer of guest state while this loop is in control.
 */
import fs from 'node:fs';

const argv = process.argv.slice(2);
if (argv.length === 0) {
  process.stderr.write('usage: host.mjs <guest.wasm> [--ncpu N] [--trace] [--stats]\n');
  process.exit(2);
}
const wasmPath = argv[0];
const flag = (n) => argv.includes(n);
const opt = (n, dflt) => {
  const i = argv.indexOf(n);
  return i >= 0 && i + 1 < argv.length ? Number(argv[i + 1]) : dflt;
};
const NCPU = opt('--ncpu', 4);
const TRACE = flag('--trace');
const STATS = flag('--stats');
const EXPECT_EXIT = argv.includes('--expect-exit') ? opt('--expect-exit', 0) : null;

/* ---- errno ---------------------------------------------------------------- */
const EPERM = -1, ESRCH = -3, EBADF = -9, ECHILD = -10, EAGAIN = -11,
      EFAULT = -14, EBUSY = -16, EINVAL = -22, ENOSYS = -38, ETIMEDOUT = -110;

/* ---- guest memory -------------------------------------------------------- */
let inst = null;
let ex = null;
const u8 = () => new Uint8Array(ex.memory.buffer);
const dv = () => new DataView(ex.memory.buffer);
const i32at = (o) => dv().getInt32(o, true);
const u32at = (o) => dv().getUint32(o, true);
const setI32 = (o, v) => dv().setInt32(o, v, true);
const setI64 = (o, v) => dv().setBigInt64(o, BigInt.asIntN(64, BigInt(v)), true);

/* ---- fd table ------------------------------------------------------------ */
/* fd -> { kind: 'out'|'in'|'pipe-r'|'pipe-w', pipe } */
const fds = new Map();
fds.set(0, { kind: 'in' });
fds.set(1, { kind: 'out', out: 1 });
fds.set(2, { kind: 'out', out: 2 });
let nextFd = 3;
let wakePending = new Set();

function newPipe() {
  const p = { chunks: [], len: 0, readers: 0, writers: 0 };
  return p;
}

function fdRead(fd, off, n) {
  const e = fds.get(fd);
  if (!e) return EBADF;
  if (e.kind === 'in') return 0;                    /* EOF: no stdin */
  if (e.kind !== 'pipe-r') return EBADF;
  const p = e.pipe;
  if (p.len === 0) {
    if (p.writers === 0) return 0;                  /* EOF */
    return EAGAIN;                                  /* park the task */
  }
  const buf = u8();
  let got = 0;
  while (got < n && p.len > 0) {
    const c = p.chunks[0];
    const take = Math.min(n - got, c.data.length - c.pos);
    buf.set(c.data.subarray(c.pos, c.pos + take), off + got);
    c.pos += take; got += take; p.len -= take;
    if (c.pos >= c.data.length) p.chunks.shift();
  }
  return got;
}

function fdWrite(fd, off, n) {
  const e = fds.get(fd);
  if (!e) return EBADF;
  const data = Buffer.from(u8().subarray(off, off + n));
  if (e.kind === 'out') {
    fs.writeSync(e.out, data);
    return n;
  }
  if (e.kind === 'pipe-w') {
    const p = e.pipe;
    if (p.readers === 0) return -13 /* EPIPE */;
    p.chunks.push({ data, pos: 0 });
    p.len += n;
    wakePending.add(fdOfPipe(p, 'r'));
    return n;
  }
  return EBADF;
}

function fdOfPipe(p, kind) {
  for (const [fd, e] of fds) if (e.pipe === p && e.kind === 'pipe-' + kind) return fd;
  return -1;
}

function fdReady(fd) {
  const e = fds.get(fd);
  if (!e) return 0;
  if (e.kind === 'in') return 1;
  if (e.kind === 'pipe-r') {
    const p = e.pipe;
    if (p.len > 0 || p.writers === 0) return 1;
    return 0;
  }
  if (e.kind === 'pipe-w') return 1;
  return 1;
}

/* ---- signal state (the wasm kernel keeps the dispositions on the page; here
 * a plain table is enough for the thread-directed tests) ------------------- */
const actions = new Map();      /* sig -> { handler, flags, restorer, mask } */
let sigPending = 0n;            /* process-directed */
let sigBlocked = 0n;

const SIGKILL = 9;
const isFatalDefault = (sig) => {
  const a = actions.get(sig);
  if (!a || a.handler === 0) return true;
  if (a.handler === 1) return false;   /* SIG_IGN */
  return false;
};

/* ---- the linux.syscall surface ------------------------------------------ */
let clockBase = process.hrtime.bigint();
function nowNs() {
  return Number(process.hrtime.bigint() - clockBase);
}

function syscall(nr, a1, a2, a3, a4, a5, a6) {
  const a = [a1, a2, a3, a4, a5, a6].map(Number);
  switch (nr) {
    case 0: { /* read */
      const r = fdRead(a[0], a[1], a[2]);
      if (r === EAGAIN) return BigInt(EAGAIN);
      return BigInt(r);
    }
    case 1: { /* write */
      const r = fdWrite(a[0], a[1], a[2]);
      flushWakes();
      return BigInt(r);
    }
    case 2: { /* open: not needed by these guests */
      return BigInt(ENOSYS);
    }
    case 3: { /* close */
      const e = fds.get(a[0]);
      if (!e) return BigInt(EBADF);
      if (e.kind === 'pipe-r') e.pipe.readers--;
      if (e.kind === 'pipe-w') e.pipe.writers--;
      fds.delete(a[0]);
      flushWakes();
      return 0n;
    }
    case 16: { /* ioctl */
      return BigInt(-25 /* ENOTTY */);
    }
    case 35: { /* nanosleep: only for a non-SMP build */
      const sec = Number(dv().getBigInt64(a[0], true));
      const nsec = Number(dv().getBigInt64(a[0] + 8, true));
      sleepNs(sec * 1e9 + nsec);
      return 0n;
    }
    case 39: return 1n;                        /* getpid */
    case 62: {                                 /* kill */
      if (a[1] < 0 || a[1] > 64) return BigInt(EINVAL);
      sigPending |= 1n << BigInt(a[1] - 1);
      return 0n;
    }
    case 13: {                                 /* rt_sigaction */
      const sig = a[0], act = a[1], old = a[2];
      if (sig < 1 || sig > 64 || a[3] !== 8) return BigInt(EINVAL);
      const prev = actions.get(sig) ?? { handler: 0, flags: 0, restorer: 0, mask: 0 };
      if (old !== 0) {
        setI64(old, prev.handler); setI64(old + 8, prev.flags);
        setI64(old + 16, prev.restorer); setI64(old + 24, prev.mask);
      }
      if (act !== 0) {
        actions.set(sig, {
          handler: Number(dv().getBigInt64(act, true)),
          flags: Number(dv().getBigInt64(act + 8, true)),
          restorer: Number(dv().getBigInt64(act + 16, true)),
          mask: Number(dv().getBigInt64(act + 24, true)),
        });
      }
      return 0n;
    }
    case 14: {                                 /* rt_sigprocmask */
      if (a[3] !== 8) return BigInt(EINVAL);
      const word = a[1] !== 0 ? dv().getBigUint64(a[1], true) : 0n;
      if (a[2] !== 0) setI64(a[2], sigBlocked);
      if (a[1] !== 0) {
        if (a[0] === 0) sigBlocked |= word;
        else if (a[0] === 1) sigBlocked &= ~word;
        else sigBlocked = word;
      }
      return 0n;
    }
    case 15: return 0n;                        /* rt_sigreturn: engine-internal */
    case 202: return BigInt(ENOSYS);           /* futex: the runtime owns it */
    case 228: {                                /* clock_gettime */
      const ns = a[0] === 0 ? Number(process.hrtime.bigint() / 1000000n) * 1000000 : nowNs();
      setI64(a[1], Math.floor(ns / 1e9));
      setI64(a[1] + 8, ns % 1e9);
      return 0n;
    }
    case 293: {                                /* pipe2 */
      const p = newPipe();
      const r = nextFd++, w = nextFd++;
      fds.set(r, { kind: 'pipe-r', pipe: p });
      fds.set(w, { kind: 'pipe-w', pipe: p });
      p.readers = 1; p.writers = 1;
      setI32(a[0], r); setI32(a[0] + 4, w);
      return 0n;
    }
    case 334: return BigInt(ENOSYS);           /* rseq: not modelled */
    default:
      return BigInt(ENOSYS);
  }
}

function flushWakes() {
  if (wakePending.size === 0) return;
  const w = [...wakePending];
  wakePending.clear();
  for (const fd of w) if (fd >= 0) ex.x64_sched_wake_fd(BigInt(fd));
}

/* ---- scheduling host imports -------------------------------------------- */
let idleSleeps = 0;
let idleNs = 0;
let switchCount = 0;

const sab = new Int32Array(new SharedArrayBuffer(4));
function sleepNs(ns) {
  if (!(ns > 0)) return;
  const ms = Math.max(1, Math.ceil(ns / 1e6));
  Atomics.wait(sab, 0, 0, ms);
}

/* Monotonic nanoseconds for the runtime's deadlines.  process.hrtime is
 * monotonic; the arithmetic stays inside Number for the durations these tests
 * measure (< 2^53 ns ~ 104 days). */
clockBase = process.hrtime.bigint();
function hostNowNs() {
  return nowNs();
}

const env = {
  __x64_host_smp: () => {
    const v = (NCPU << 8) | 1;
    if (TRACE) process.stderr.write(`SMP ${v}\n`);
    return BigInt(v);
  },
  __x64_host_now_ns: () => BigInt(hostNowNs()),
  __x64_host_fd_ready: (fd) => BigInt(fdReady(Number(fd)) ? 1 : 0),
  __x64_host_switch: (why) => {
    switchCount++;
    if (TRACE) {
      process.stderr.write(`SWITCH ${Number(why)} cur=${Number(ex.x64_sched_stat(5n))}\n`);
    }
    if (ex.asyncify_get_state() === 2) {   /* rewind pass: resume the task */
      ex.asyncify_stop_rewind();
      return 0n;
    }
    const buf = Number(ex.x64_switch_buf());
    ex.asyncify_start_unwind(buf);
    return 0n;
  },
  __x64_host_signal_pending: () => BigInt(sigPending),
  __x64_host_signal_take: () => {
    for (let s = 1; s <= 64; s++) {
      const bit = 1n << BigInt(s - 1);
      if ((sigPending & bit) === 0n) continue;
      sigPending &= ~bit;
      return BigInt(s);
    }
    return 0n;
  },
  __x64_host_signal_info: (sig, kind) => {
    const a = actions.get(Number(sig));
    if (!a) return 0n;
    const k = Number(kind);
    if (k === 0) return BigInt(a.handler);
    if (k === 1) return BigInt(a.flags);
    if (k === 2) return BigInt(a.restorer);
    return BigInt(a.mask);
  },
  __x64_host_signal_blocked: () => BigInt(sigBlocked),
  /* X64_ENABLE_FORK is on (the shipped guest's profile), so the module imports
   * the fork services even though no test forks: answer honestly. */
  __x64_host_fork: () => BigInt(ENOSYS),
  __x64_host_wait4: () => BigInt(ECHILD),
  __x64_host_execve: () => BigInt(ENOSYS),
  /* these three are i32 in and out (x64_init_stack's argv shape) */
  __x64_host_argc: () => 0,
  __x64_host_envc: () => 0,
  __x64_host_arg: () => -1,
  __x64_host_env: () => -1,
};

/* ---- instantiate -------------------------------------------------------- */
const mod = new WebAssembly.Module(fs.readFileSync(wasmPath));
const imports = { env, linux: { syscall: (nr, a1, a2, a3, a4, a5, a6) =>
  syscall(Number(nr), a1, a2, a3, a4, a5, a6) } };

for (const im of WebAssembly.Module.imports(mod)) {
  if (!imports[im.module] || !(im.name in imports[im.module])) {
    process.stderr.write(`HOST: missing import ${im.module}.${im.name}\n`);
    process.exit(2);
  }
}
inst = new WebAssembly.Instance(mod, imports);
ex = inst.exports;

/* ---- the scheduler loop ------------------------------------------------- */
let deadlock = false;
let trap = null;

function runGuest() {
  ex._start();
}

function drive() {
  runGuest();
  for (;;) {
    if (TRACE) process.stderr.write(`state=${ex.asyncify_get_state()}\n`);
    if (ex.asyncify_get_state() === 1) {
      ex.asyncify_stop_unwind();
      if (TRACE) process.stderr.write('stopped unwind\n');
      ex.x64_sched_post_unwind();
      if (TRACE) process.stderr.write('posted\n');
    }
    const pick = Number(ex.x64_sched_pick());
    if (TRACE) process.stderr.write(`PICK ${pick}\n`);
    if (pick === -2) return Number(ex.x64_sched_exit_code());
    if (pick === -1) {
      const ns = Number(ex.x64_sched_idle_ns());
      if (!(ns > 0)) { deadlock = true; return 111; }
      idleSleeps++;
      idleNs += ns;
      sleepNs(ns);
      continue;
    }
    const buf = Number(ex.x64_sched_prep(BigInt(pick)));
    ex.asyncify_start_rewind(buf);
    runGuest();
  }
}

const t0 = process.hrtime.bigint();
const cpu0 = process.cpuUsage();
let rc;
try {
  rc = drive();
} catch (e) {
  trap = e;
  rc = 127;
}
const wallNs = Number(process.hrtime.bigint() - t0);
const cpu = process.cpuUsage(cpu0);

/* Anything the last task printed without a syscall boundary is already out;
 * the bytes went through fs.writeSync. */
flushWakes();

if (trap) {
  process.stderr.write(`HOST: guest trapped: ${trap && trap.stack}\n`);
} else if (deadlock) {
  process.stderr.write('HOST: deadlock: every task is blocked and no timer is pending\n');
}

if (STATS) {
  const stat = (i) => Number(ex.x64_sched_stat(BigInt(i)));
  process.stdout.write('\nHOSTSTATS ' + JSON.stringify({
    ncpu: NCPU,
    wall_ns: wallNs,
    switches: stat(0),
    creates: stat(1),
    wakes: stat(2),
    idle_ns: idleNs,
    idle_sleeps: idleSleeps,
    cpu_user_us: cpu.user,
    cpu_sys_us: cpu.system,
    tasks_max: stat(3),
    exits: rc,
  }) + '\n');
}

if (EXPECT_EXIT !== null && rc !== EXPECT_EXIT) {
  process.stderr.write(`HOST: exit ${rc}, expected ${EXPECT_EXIT}\n`);
  process.exit(100);
}
process.exit(rc & 0xff);