'use strict';
// Host harness for `make check-wasm-load`.
//   node tools/wasm-run/run-wasm-load.js build/wasm-load/c6os.wasm \
//        build/wasm-load/fake_agent.wasm
// 验证 c6os_module_load -> start -> (agent syscall -> lx_syscall_wasm) -> exit
// 的生命周期。最后一行 PASS: wasm dynamic load。

const fs = require('fs');

const kernelFile = process.argv[2];
const agentFile = process.argv[3];
if (!kernelFile || !agentFile) {
  console.error('usage: node run-wasm-load.js <c6os.wasm> <fake-agent.wasm>');
  process.exit(2);
}

let inst = null;
const written = [];
const syscallLog = [];
const modules = new Map();
let nextModuleId = 1;
let hostExitCode = null;
const readQueue = Buffer.alloc(0);

// 线性内存里的暂存区：brk 只用 0x100000..0x140000，模块字节/argv/跨内存
// 拷贝放在 0x150000 以上，避免与 c6 侧数据和 lld 栈冲突。
const MODULE_BYTES = 0x150000;
const MODULE_NAME = 0x158000;
const ARGV_PTRS = 0x159000;
const ARGV_TEXT = 0x159100;
const SCRATCH_A = 0x180000;
const SCRATCH_B = 0x188000;

function mem() {
  return new Uint8Array(inst.exports.memory.buffer);
}
function view() {
  return new DataView(inst.exports.memory.buffer);
}
function asBig(x) {
  return typeof x === 'bigint' ? x : BigInt(x);
}
function fail(msg) {
  console.error('FAIL: wasm dynamic load: ' + msg);
  process.exit(1);
}

const imports = {
  env: {
    memset: (p, c, n) => { mem().fill(c & 0xff, p, p + n); return p; },
    memcpy: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
    memmove: (d, s, n) => { mem().copyWithin(d, s, s + n); return d; },
    c6_wasm_write: (p, n) => {
      const chunk = Buffer.from(mem().subarray(p, p + n));
      written.push(chunk.toString('utf8'));
      process.stdout.write('host_write=' + JSON.stringify(chunk.toString('utf8')) + '\n');
      return n;
    },
    c6_wasm_read: (p, n) => {
      const got = Math.min(n, readQueue.length);
      if (got > 0) mem().set(readQueue.subarray(0, got), p);
      return got;
    },
    c6_wasm_now: () => BigInt(Date.now()) * 1000000n,
    c6_wasm_exit: (code) => { hostExitCode = Number(code); },
    __c6_th_join_all: () => {},

    // P3 的 syscall 委托桩：本测试的假 agent 只走 gettid/write，其余给出
    // 确定性的 -ENOSYS，便于 P4 逐项替换成真实网络/文件实现。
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

    // 动态装载：宿主 instantiate，c6 侧只拿到 u32 id。
    c6_wasm_module_load: (namePtr, nameLen, bytesPtr, bytesLen) => {
      const name = Buffer.from(mem().subarray(namePtr, namePtr + nameLen)).toString('latin1');
      const bytes = Buffer.from(mem().subarray(bytesPtr, bytesPtr + bytesLen));
      console.log('host_module_load name=' + name + ' bytes=' + bytes.length);
      try {
        const module = new WebAssembly.Module(bytes);
        const rec = {
          name, module, instance: null, done: false, argc: 0, argv: [],
        };
        rec.instance = new WebAssembly.Instance(module, {
          env: {
            uya_wasm_syscall: (...args) => agentSyscall(rec, ...args),
          },
        });
        if (!rec.instance.exports.agent_step) return -22;
        const id = nextModuleId++;
        modules.set(id, rec);
        console.log('host_module_id=' + id +
                    ' agent_exports=' + WebAssembly.Module.exports(module).map((e) => e.name).join(','));
        return id;
      } catch (err) {
        console.error('host_module_load error: ' + err);
        return -22;
      }
    },
    c6_wasm_module_start: (id, argc, argvPtr) => {
      const rec = modules.get(id);
      if (!rec) return -9;
      const argv = [];
      for (let i = 0; i < argc; i++) {
        let p = view().getUint32(argvPtr + i * 4, true);
        let s = '';
        while (p < mem().length && mem()[p] !== 0) s += String.fromCharCode(mem()[p++]);
        argv.push(s);
      }
      // 跨 linear memory 拷贝 argv 到 agent 实例（wasm32 指针表 + 字符串）。
      const ag = new Uint8Array(rec.instance.exports.memory.buffer);
      const av = new DataView(rec.instance.exports.memory.buffer);
      if (ag.length < 0x3000) return -12;
      let off = 0x2000;
      rec.argv = argv;
      rec.argc = argc;
      for (let i = 0; i < argv.length; i++) {
        av.setUint32(0x1000 + i * 4, off, true);
        const b = Buffer.from(argv[i] + '\0', 'utf8');
        ag.set(b, off);
        off += b.length;
      }
      console.log('host_module_start id=' + id + ' argc=' + argc +
                  ' argv=' + JSON.stringify(argv));
      return 0;
    },
    c6_wasm_module_step: (id) => {
      const rec = modules.get(id);
      if (!rec || rec.done) return -9;
      const rc = Number(rec.instance.exports.agent_step());
      if (rc === 0) rec.done = true;
      console.log('host_module_step id=' + id + ' rc=' + rc);
      return rc;
    },
    c6_wasm_module_exit: (id, code) => {
      const rec = modules.get(id);
      if (!rec) return -9;
      modules.delete(id);
      console.log('host_module_exit id=' + id + ' name=' + rec.name + ' code=' + code);
      return 0;
    },
  },
};

// uya-agent.wasm 的统一 syscall 入口 shim：I/O 指针参数在 agent 自己的
// linear memory 中，先拷进 c6os 的 scratch，再调用导出的 lx_syscall_wasm。
function agentSyscall(rec, rawNr, ...rawArgs) {
  const nr = Number(rawNr);
  const args = rawArgs.map(asBig);
  const n = (i) => Number(args[i]);
  const ag = () => new Uint8Array(rec.instance.exports.memory.buffer);
  const copyIn = (ptrIdx, len, dst) => {
    mem().set(Buffer.from(ag().subarray(n(ptrIdx), n(ptrIdx) + len)), dst);
  };
  const copyOut = (ptrIdx, len, src) => {
    ag().set(mem().subarray(src, src + len), n(ptrIdx));
  };
  const a = args.slice();

  // 指针参数：agent linear memory -> c6 scratch（c6 侧只认自己内存的偏移）。
  if (nr === 1 || nr === 44 || nr === 46) {
    copyIn(1, n(2), SCRATCH_A); a[1] = BigInt(SCRATCH_A);
  }
  if (nr === 42) {
    copyIn(1, n(2), SCRATCH_B); a[1] = BigInt(SCRATCH_B);
  }
  if (nr === 46) {
    copyIn(4, n(5), SCRATCH_B); a[4] = BigInt(SCRATCH_B);
  }
  if (nr === 228 || nr === 5) {
    copyIn(1, nr === 5 ? 144 : 16, SCRATCH_A); a[1] = BigInt(SCRATCH_A);
  }
  if (nr === 96) {
    copyIn(0, 16, SCRATCH_A); a[0] = BigInt(SCRATCH_A);
  }
  if (nr === 7) {
    const bytes = n(1) * 8;
    copyIn(0, bytes, SCRATCH_A); a[0] = BigInt(SCRATCH_A);
  }
  if (nr === 79) {
    mem().fill(0, SCRATCH_A, SCRATCH_A + n(1)); a[0] = BigInt(SCRATCH_A);
  }

  const ret = inst.exports.lx_syscall_wasm(asBig(rawNr), ...a);

  // 输出缓冲区：c6 scratch -> agent linear memory。
  if (nr === 0 || nr === 45 || nr === 47) copyOut(1, n(2), SCRATCH_A);
  if (nr === 228) copyOut(1, 16, SCRATCH_A);
  if (nr === 5) copyOut(1, 144, SCRATCH_A);
  if (nr === 96) copyOut(0, 16, SCRATCH_A);
  if (nr === 7) copyOut(0, n(1) * 8, SCRATCH_A);
  if (nr === 79) copyOut(0, n(1), SCRATCH_A);
  if (nr === 47 && n(5) !== 0) {
    ag().set(mem().subarray(SCRATCH_B, SCRATCH_B + 16), n(4));
    new DataView(rec.instance.exports.memory.buffer).setUint32(n(5), 16, true);
  }

  const rv = Number(ret);
  const argv = [n(0), n(1), n(2)].map(String).join(',');
  syscallLog.push({ nr, a1a3: argv, ret: rv });
  console.log('agent_syscall nr=' + nr + ' a1..a3=' + argv + ' ret=' + rv);
  return ret;
}

(async () => {
  const kbytes = fs.readFileSync(kernelFile);
  const abytes = fs.readFileSync(agentFile);
  console.log('kernel_magic=' + kbytes.subarray(0, 4).toString('hex'));
  console.log('agent_magic=' + abytes.subarray(0, 4).toString('hex'));
  if (kbytes.subarray(0, 4).toString('hex') !== '0061736d') fail('bad kernel wasm');
  if (abytes.subarray(0, 4).toString('hex') !== '0061736d') fail('bad agent wasm');

  const { module, instance } = await WebAssembly.instantiate(kbytes, imports);
  inst = instance;
  const exports = WebAssembly.Module.exports(module).map((e) => e.name);
  const importsSeen = WebAssembly.Module.imports(module)
    .map((e) => e.module + '.' + e.name);
  console.log('exports=' + exports.join(','));
  console.log('imports=' + importsSeen.join(','));

  for (const name of ['memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
                      'c6os_module_load', 'c6os_module_start',
                      'c6os_module_exit', 'c6os_module_count',
                      'c6os_module_state']) {
    if (!exports.includes(name)) fail('missing export ' + name);
  }
  for (const imp of importsSeen) {
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.split('.')[1])) {
      fail('unresolved import ' + imp);
    }
  }

  const agentModule = new WebAssembly.Module(abytes);
  console.log('agent_imports=' + WebAssembly.Module.imports(agentModule)
    .map((e) => e.module + '.' + e.name).join(','));

  inst.exports.c6os_init();
  console.log('c6os_init=ok');

  const name = Buffer.from('fake-agent', 'utf8');
  mem().set(name, MODULE_NAME);
  mem().set(abytes, MODULE_BYTES);
  const id = Number(inst.exports.c6os_module_load(
    MODULE_NAME, name.length, MODULE_BYTES, abytes.length));
  console.log('module_load_id=' + id);
  if (id <= 0) fail('module load returned ' + id);
  if (Number(inst.exports.c6os_module_count()) !== 1) fail('module not registered');
  const stateLoaded = Number(inst.exports.c6os_module_state(id));
  console.log('module_state_loaded=' + stateLoaded);
  if (stateLoaded !== 1) fail('bad loaded state ' + stateLoaded);

  // argc/argv 写入 c6 线性内存，宿主 start 时跨内存拷入 agent 实例。
  const av = new DataView(inst.exports.memory.buffer);
  const arg = Buffer.from('hi\0', 'utf8');
  mem().set(arg, ARGV_TEXT);
  av.setUint32(ARGV_PTRS, ARGV_TEXT, true);
  const sr = Number(inst.exports.c6os_module_start(id, 1, ARGV_PTRS));
  console.log('module_start_rc=' + sr);
  if (sr !== 0) fail('module start returned ' + sr);
  const stateRunning = Number(inst.exports.c6os_module_state(id));
  console.log('module_state_running=' + stateRunning);
  if (stateRunning !== 2) fail('bad running state ' + stateRunning);

  const code = Number(inst.exports.c6os_run());
  console.log('c6os_run_return=' + code);
  if (code !== 0) fail('nonzero exit code ' + code);
  const stateDone = Number(inst.exports.c6os_module_state(id));
  console.log('module_state_done=' + stateDone);
  if (stateDone !== 3) fail('module did not finish');

  const text = written.join('');
  if (!/fake-agent: hi\n/.test(text)) {
    fail('agent write did not reach c6 wasm console: ' + JSON.stringify(text));
  }
  const tids = syscallLog.filter((c) => c.nr === 186 && c.ret > 0);
  const writes = syscallLog.filter((c) => c.nr === 1 && c.ret === 15);
  if (tids.length !== 1) fail('expected one gettid(186) with positive ret');
  if (writes.length !== 1) fail('expected one write(1) of 15 bytes');
  console.log('agent_syscalls=' + syscallLog.map((c) => c.nr).join(','));

  const er = Number(inst.exports.c6os_module_exit(id, 0));
  console.log('module_exit_rc=' + er);
  if (er !== 0) fail('module exit returned ' + er);
  console.log('module_count_after_exit=' + Number(inst.exports.c6os_module_count()));
  console.log('host_modules_after_exit=' + modules.size);
  if (Number(inst.exports.c6os_module_count()) !== 0 || modules.size !== 0) {
    fail('module registry not cleaned');
  }

  console.log('PASS: wasm dynamic load');
})().catch((err) => {
  console.error('ERR ' + err);
  process.exit(1);
});
