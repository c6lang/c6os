'use strict';
// Host harness for `make check-wasm-core`.
//   node tools/wasm-run/run-wasm-core.js build/wasm-core/c6os.wasm
// Prints machine-readable facts; last line is PASS: wasm core on success.

const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('usage: node run-wasm-core.js <c6os.wasm>');
  process.exit(2);
}
const bytes = fs.readFileSync(file);
console.log('magic=' + bytes.subarray(0, 4).toString('hex'));

let instance = null;
const written = [];
let readQueue = Buffer.from('from-host\n', 'utf8');
let hostExitCode = null;
let nowCalls = 0;

function mem() {
  return new Uint8Array(instance.exports.memory.buffer);
}

class HostExit extends Error {}

const imports = {
  env: {
    // clang -nostdlib lowers llvm.memset/memcpy/memmove to these imports.
    memset: (p, c, n) => { mem().fill(c & 0xff, p, p + n); return p; },
    memcpy: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
    memmove: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
    // Kernel console => host stdout.
    c6_wasm_write: (p, n) => {
      const chunk = Buffer.from(mem().subarray(p, p + n));
      written.push(chunk.toString('utf8'));
      process.stdout.write('host_write=' + JSON.stringify(chunk.toString('utf8')) + '\n');
      return n;
    },
    // Task stdin: a fixed input queue supplied by the harness.
    c6_wasm_read: (p, n) => {
      const got = Math.min(n, readQueue.length);
      if (got > 0) {
        mem().set(readQueue.subarray(0, got), p);
        readQueue = readQueue.subarray(got);
      }
      return got;
    },
    // Wall clock in nanoseconds (i64 => JS BigInt).
    c6_wasm_now: () => {
      nowCalls++;
      return BigInt(Date.now()) * 1000000n;
    },
    c6_wasm_exit: (code) => {
      hostExitCode = Number(code);
      // 只记录，不抛异常：诊断路径下让 wasm 继续返回，宿主统一判定退出码。
    },
    __c6_th_join_all: () => {},
    // P3 新增的宿主委托导入：P2 测试任务不会调用，给出确定性的 ENOSYS 桩，
    // 保证本 harness 仍能链接含完整 hi 路径分发的 c6os.wasm。
    c6_wasm_socket_open: () => -38,
    c6_wasm_socket_connect: () => -38,
    c6_wasm_socket_send: () => -38,
    c6_wasm_socket_recv: () => -38,
    c6_wasm_socket_sendto: () => -38,
    c6_wasm_socket_recvfrom: () => -38,
    c6_wasm_socket_close: () => -38,
/* Window geometry: a fake host with no terminal answers 0 (= "unknown"),
     * and the kernel then uses its documented 80x24 default instead of a
     * 0x0 winsize.  No SAB here, so there is no resize sequence either. */
    c6_wasm_winsize_rows: () => 0,
    c6_wasm_winsize_cols: () => 0,
    c6_wasm_winsize_seq: () => 0,
    c6_wasm_poll_get: () => 0,
    c6_wasm_getsockopt: () => -38,
    c6_wasm_setsockopt: () => -38,
    c6_wasm_fs_open: () => -38,
    c6_wasm_fs_read: () => -38,
    c6_wasm_fs_write: () => -38,
    c6_wasm_fs_close: () => -38,
    c6_wasm_fs_fstat: () => -38,
    c6_wasm_fs_lseek: () => -38n,
    c6_wasm_fs_getcwd: () => -38,
    c6_wasm_fs_readlinkat: () => -38,
    c6_wasm_fs_mkdir: () => -38,
    c6_wasm_fs_stat: () => -38,
    c6_wasm_fs_access: () => -38,
    c6_wasm_fs_getdents64: () => -38,
    c6_wasm_fs_unlinkat: () => -38,
    c6_wasm_fs_renameat: () => -38,
    c6_wasm_fs_symlinkat: () => -38,
    c6_wasm_fs_chmod: () => -38,
    c6_wasm_fs_fchmod: () => -38,
    c6_wasm_fs_chdir: () => -38,
    c6_wasm_fs_fchdir: () => -38,
    c6_wasm_fs_umask: () => -38,
    c6_wasm_fs_pread64: () => -38,
    c6_wasm_fs_statfs: () => -38,
    c6_wasm_fs_fstatfs: () => -38,
    c6_wasm_fs_statx: () => -38,

/* UNIT-TEST-ONLY deterministic xorshift32 stub: fills the requested range
     * so callers see real-shaped entropy.  Production hosts use
     * crypto.randomFillSync / crypto.getRandomValues. */
    c6_wasm_getrandom: (() => {
      let randState = 0x12345678;
      return (buf, len) => {
        const p = buf >>> 0;
        const n = len >>> 0;
        const m = mem();
        if (p > m.length || n > m.length - p) return -14;
        for (let i = 0; i < n; i++) {
          randState ^= randState << 13;
          randState >>>= 0;
          randState ^= randState >>> 17;
          randState ^= randState << 5;
          randState >>>= 0;
          m[p + i] = randState & 0xff;
        }
        return n;
      };
    })(),
    c6_wasm_module_load: () => -38,
    c6_wasm_module_start: () => -38,
    c6_wasm_module_step: () => -38,
    c6_wasm_module_exit: () => -38,
  },
};

function fail(msg) {
  console.error('FAIL: wasm core: ' + msg);
  process.exit(1);
}

(async () => {
  const { module, instance: inst } = await WebAssembly.instantiate(bytes, imports);
  instance = inst;
  const exports = WebAssembly.Module.exports(module).map((e) => e.name);
  const importsSeen = WebAssembly.Module.imports(module)
    .map((e) => e.module + '.' + e.name);
  console.log('exports=' + exports.join(','));
  console.log('imports=' + importsSeen.join(','));

  for (const name of ['memory', 'c6os_init', 'c6os_tick', 'c6os_run',
                      'c6os_tick_count', 'c6os_yield_count']) {
    if (!exports.includes(name)) fail('missing export ' + name);
  }
  for (const imp of importsSeen) {
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.split('.')[1])) {
      fail('unresolved import ' + imp);
    }
  }

  instance.exports.c6os_init();
  console.log('c6os_init=ok');
  const ticksBefore = Number(instance.exports.c6os_tick_count());
  if (ticksBefore !== 0) fail('tick count nonzero after init: ' + ticksBefore);
  for (let i = 0; i < 3; i++) instance.exports.c6os_tick();
  const ticksAfterHost = Number(instance.exports.c6os_tick_count());
  console.log('ticks_after_host_ticks=' + ticksAfterHost);
  if (ticksAfterHost !== 3) fail('host tick did not advance ticks');

  let code = null;
  try {
    code = instance.exports.c6os_run();
  } catch (err) {
    if (!(err instanceof HostExit)) throw err;
    code = hostExitCode;
  }
  const ticksEnd = Number(instance.exports.c6os_tick_count());
  const yields = Number(instance.exports.c6os_yield_count());
  console.log('c6os_run_return=' + code);
  console.log('final_ticks=' + ticksEnd + ' yields=' + yields + ' now_calls=' + nowCalls);
  const text = written.join('');

  const checks = [
    ['hello', /c6os wasm core: hello\n/],
    ['ticks', new RegExp('c6os wasm core: ticks=' + ticksAfterHost + '\\n')],
    ['clock', /c6os wasm core: clock=ok\n/],
    ['sleep', /c6os wasm core: sleep=2\n/],
    ['echo', /c6os wasm core: echo=from-host\n/],
    ['brk', /c6os wasm core: brk=ok\n/],
    ['badfd', /c6os wasm core: badfd=ok\n/],
    /* P0: the guest entry must reject a kernel .rodata pointer with -EFAULT. */
    ['ptrguard', /c6os wasm core: ptrguard=ok\n/],
  ];
  for (const [name, re] of checks) {
    if (!re.test(text)) fail('missing ' + name + ' in host writes: ' + JSON.stringify(text));
  }
  const m = text.match(/c6os wasm core: tick_after_sleep=(\d+)\n/);
  if (!m || Number(m[1]) <= ticksAfterHost) fail('nanosleep did not advance ticks');
  console.log('tick_after_sleep=' + m[1]);
  if (nowCalls < 1) fail('c6_wasm_now() import was never called');
  if (code !== 0) fail('nonzero exit code ' + code);

  console.log('PASS: wasm core');
})().catch((err) => {
  console.error('ERR ' + err);
  process.exit(1);
});
