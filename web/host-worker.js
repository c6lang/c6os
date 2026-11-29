/* B0 host worker: c6os.wasm + fake_agent.wasm inside a dedicated Web Worker.
 *
 * Why a worker: uya-agent's generated C calls `uya_wasm_syscall(...)` as a
 * synchronous function and expects an i64 back immediately.  On the browser
 * main thread `Atomics.wait` is forbidden, so this worker owns both wasm
 * instances and uses SharedArrayBuffer + Atomics.wait whenever the guest
 * syscall path has to wait for the page (terminal-output consumer).
 *
 * SAB layout (one SharedArrayBuffer, three regions):
 *
 *   [ 0,  64)                 control: 16 x Int32
 *   [ 64, 64+OUT_CAP)         output ring (UTF-8 terminal bytes)
 *   [ ... , +STATUS_CAP)      final status JSON (single, overwritten)
 *
 * Control indexes:
 *   0 STATE      0=boot 1=running 2=done-ok 3=error
 *   1 OUT_HEAD   monotonic bytes produced into the ring
 *   2 OUT_ACK    monotonic bytes consumed by the page
 *   3 READY      page attached a consumer (worker spins/waits for it)
 *   4 STATUS_LEN byte length of the status JSON
 *   5 WAITS      Atomics.wait() calls made by this worker
 *   6 ACK_TIMEOUTS  output acks that timed out
 *
 * The guest's `write` syscall is deliberately back-pressured: c6_wasm_write
 * publishes bytes to the ring and blocks in Atomics.wait until the page has
 * drained and acked them.  That is the same mechanism B2 will use for the
 * WebSocket relay / DoH helper thread.
 */
'use strict';

const CTRL_INTS = 16;
const CTRL_BYTES = CTRL_INTS * 4;
const OUT_CAP = 256 * 1024;
const STATUS_CAP = 128 * 1024;
const OUT_OFF = CTRL_BYTES;
const STATUS_OFF = OUT_OFF + OUT_CAP;
const SAB_SIZE = STATUS_OFF + STATUS_CAP;

const I_STATE = 0;
const I_HEAD = 1;
const I_ACK = 2;
const I_READY = 3;
const I_STATUS_LEN = 4;
const I_WAITS = 5;
const I_ACK_TIMEOUTS = 6;

const STATE_RUNNING = 1;
const STATE_OK = 2;
const STATE_ERR = 3;

// Scratch areas inside c6os linear memory.  Same offsets as
// tools/wasm-run/run-wasm-load.js; brk uses 0x100000..0x140000.
const MODULE_BYTES = 0x150000;
const MODULE_NAME = 0x158000;
const ARGV_PTRS = 0x159000;
const ARGV_TEXT = 0x159100;
const SCRATCH_A = 0x180000;
const SCRATCH_B = 0x188000;

const enc = new TextEncoder();
const statusDecoder = new TextDecoder();
const writeDecoder = new TextDecoder();
const writtenRaw = [];

const sab = new SharedArrayBuffer(SAB_SIZE);
const ctrl = new Int32Array(sab, 0, CTRL_INTS);
const out = new Uint8Array(sab, OUT_OFF, OUT_CAP);
const statusArea = new Uint8Array(sab, STATUS_OFF, STATUS_CAP);

let kernelModule = null;
let kernelInstance = null;
let hostExitCode = null;
let waitCalls = 0;
let ackTimeouts = 0;
let handshakeReady = false;

const syscalls = [];
const modules = new Map();
let nextModuleId = 1;

function countWait(result) {
  waitCalls++;
  Atomics.store(ctrl, I_WAITS, waitCalls);
  return result;
}

function waitReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Atomics.load(ctrl, I_READY) !== 1) {
    const remain = deadline - Date.now();
    if (remain <= 0) return false;
    countWait(Atomics.wait(ctrl, I_READY, 0, remain));
  }
  return true;
}

// Block until the page has consumed `targetHead` bytes of terminal output.
// This is a real cross-thread block: the page is another JS thread.
function waitAck(targetHead, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let ack = Atomics.load(ctrl, I_ACK);
  while (ack < targetHead) {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      ackTimeouts++;
      Atomics.store(ctrl, I_ACK_TIMEOUTS, ackTimeouts);
      return false;
    }
    countWait(Atomics.wait(ctrl, I_ACK, ack, remain));
    ack = Atomics.load(ctrl, I_ACK);
  }
  return true;
}

function say(text) {
  const bytes = enc.encode(String(text));
  let off = 0;
  while (off < bytes.length) {
    const head = Atomics.load(ctrl, I_HEAD);
    const ack = Atomics.load(ctrl, I_ACK);
    const inFlight = head - ack;
    const free = OUT_CAP - inFlight;
    if (free <= 0) {
      waitAck(head, 5000);
      continue;
    }
    const n = Math.min(bytes.length - off, free, 16384);
    for (let i = 0; i < n; i++) out[(head + i) % OUT_CAP] = bytes[off + i];
    Atomics.store(ctrl, I_HEAD, head + n);
    Atomics.notify(ctrl, I_HEAD);
    // The consumer on the main thread acks; if it never runs, continue after
    // a timeout so a broken page still reports an error instead of hanging.
    waitAck(head + n, 10000);
    off += n;
  }
}

function publishStatus(obj) {
  let json;
  try {
    json = enc.encode(JSON.stringify(obj));
  } catch (err) {
    json = enc.encode(JSON.stringify({ ok: false, error: 'status json: ' + err }));
  }
  const len = Math.min(json.length, STATUS_CAP);
  statusArea.set(json.subarray(0, len), 0);
  Atomics.store(ctrl, I_STATUS_LEN, len);
}

function finish(state, obj) {
  publishStatus(obj);
  Atomics.store(ctrl, I_STATE, state);
  Atomics.notify(ctrl, I_STATE);
}

function kernelMem() {
  if (!kernelInstance) throw new Error('kernel memory requested before instantiation');
  return new Uint8Array(kernelInstance.exports.memory.buffer);
}

function kernelView() {
  if (!kernelInstance) throw new Error('kernel memory requested before instantiation');
  return new DataView(kernelInstance.exports.memory.buffer);
}

function asBig(x) {
  return typeof x === 'bigint' ? x : BigInt(x);
}

function cstrFromMemory(bytesView, ptr, max) {
  let end = ptr;
  const limit = Math.min(bytesView.length, ptr + (max || 4096));
  while (end < limit && bytesView[end] !== 0) end++;
  return new TextDecoder().decode(bytesView.subarray(ptr, end));
}

function makeKernelImports() {
  const env = {
    // Compiler helpers; c6os's current output does not import them, but the
    // dynamic-load harness has always supplied them.
    memset: (p, c, n) => {
      kernelMem().fill(c & 0xff, p, p + n);
      return p;
    },
    memcpy: (d, s, n) => {
      kernelMem().copyWithin(d, s, s + n);
      return d;
    },
    memmove: (d, s, n) => {
      kernelMem().copyWithin(d, s, s + n);
      return d;
    },

    c6_wasm_write: (p, n) => {
      const total = kernelMem().length;
      if (p < 0 || n < 0 || p + n > total) return -14; // EFAULT
      const chunk = kernelMem().slice(p, p + n);
      writtenRaw.push(chunk);
      // UTF-8 display is best effort if a multi-byte sequence is split; the
      // final writtenText is decoded from the concatenated bytes.
      say(new TextDecoder().decode(chunk));
      return n;
    },
    c6_wasm_read: () => 0,
    c6_wasm_now: () => BigInt(Date.now()) * 1000000n,
    c6_wasm_exit: (code) => {
      hostExitCode = Number(code);
      say('[b0] host_exit(' + hostExitCode + ')\n');
    },
    __c6_th_join_all: () => {},

    // Dynamic loading: the host does WebAssembly.Module/Instance creation and
    // hands c6os a small integer id, exactly like the node harness.
    c6_wasm_module_load: (namePtr, nameLen, bytesPtr, bytesLen) => {
      let name = '';
      try {
        name = new TextDecoder('latin1').decode(
          kernelMem().subarray(namePtr, namePtr + nameLen));
        const bytes = kernelMem().slice(bytesPtr, bytesPtr + bytesLen);
        say('[b0] host_module_load name=' + name + ' bytes=' + bytes.length + '\n');
        const module = new WebAssembly.Module(bytes);
        const rec = { name, module, instance: null, done: false, argc: 0, argv: [] };
        const agentEnv = {
          uya_wasm_syscall: (...args) => agentSyscall(rec, ...args),
        };
        const agentImports = WebAssembly.Module.imports(module);
        for (const imp of agentImports) {
          // The fake agent imports only uya_wasm_syscall.  Give any future
          // compiler-generated helper a deterministic -ENOSYS.
          const holder = imp.module === 'env' ? agentEnv : (agentEnv[imp.module] = {});
          if (!Object.prototype.hasOwnProperty.call(holder, imp.name)) {
            if (imp.module === 'env') holder[imp.name] = () => -38;
          }
        }
        rec.instance = new WebAssembly.Instance(module, { env: agentEnv });
        if (typeof rec.instance.exports.agent_step !== 'function') return -22;
        const id = nextModuleId++;
        modules.set(id, rec);
        say('[b0] host_module_id=' + id + ' agent_exports=' +
            WebAssembly.Module.exports(module).map((e) => e.name).join(',') + '\n');
        return id;
      } catch (err) {
        say('[b0] host_module_load error: ' + err + '\n');
        return -22;
      }
    },
    c6_wasm_module_start: (id, argc, argvPtr) => {
      const rec = modules.get(id);
      if (!rec) return -9;
      try {
        const argv = [];
        for (let i = 0; i < argc; i++) {
          const p = kernelView().getUint32(argvPtr + i * 4, true);
          argv.push(cstrFromMemory(kernelMem(), p, 4096));
        }
        const ag = new Uint8Array(rec.instance.exports.memory.buffer);
        const av = new DataView(rec.instance.exports.memory.buffer);
        if (ag.length < 0x3000) return -12;
        let off = 0x2000;
        rec.argv = argv;
        rec.argc = argc;
        for (let i = 0; i < argv.length; i++) {
          av.setUint32(0x1000 + i * 4, off, true);
          const b = enc.encode(argv[i] + '\0');
          ag.set(b, off);
          off += b.length;
        }
        say('[b0] host_module_start id=' + id + ' argc=' + argc +
            ' argv=' + JSON.stringify(argv) + '\n');
        return 0;
      } catch (err) {
        say('[b0] host_module_start error: ' + err + '\n');
        return -14;
      }
    },
    c6_wasm_module_step: (id) => {
      const rec = modules.get(id);
      if (!rec || rec.done) return -9;
      const rc = Number(rec.instance.exports.agent_step());
      if (rc === 0) rec.done = true;
      say('[b0] host_module_step id=' + id + ' rc=' + rc + '\n');
      return rc;
    },
    c6_wasm_module_exit: (id, code) => {
      const rec = modules.get(id);
      if (!rec) return -9;
      modules.delete(id);
      say('[b0] host_module_exit id=' + id + ' name=' + rec.name +
          ' code=' + Number(code) + '\n');
      return 0;
    },

    // Offline net/fs delegation: deterministic -ENOSYS stubs.  B2 replaces the
    // socket entries with the WebSocket relay / DoH helper.
    c6_wasm_socket_open: () => -38,
    c6_wasm_socket_connect: () => -38,
    c6_wasm_socket_send: () => -38,
    c6_wasm_socket_recv: () => -38,
    c6_wasm_socket_sendto: () => -38,
    c6_wasm_socket_recvfrom: () => -38,
    c6_wasm_socket_close: () => -38,
    c6_wasm_poll_get: () => 0,
    c6_wasm_getsockopt: () => -38,
    c6_wasm_fs_open: () => -38,
    c6_wasm_fs_read: () => -38,
    c6_wasm_fs_write: () => -38,
    c6_wasm_fs_close: () => -38,
    c6_wasm_fs_fstat: () => -38,
    c6_wasm_fs_lseek: () => -38n,
    c6_wasm_fs_getcwd: () => -38,
  };

  return { env };
}

/* Cross-linear-memory bridge for the agent's unified syscall import.
 *
 * Pointer arguments live in the agent's memory; c6os only understands offsets
 * in its own memory.  Copy in/out through the scratch region, then call the
 * exported Linux ABI entry point with the same Linux x86-64 syscall number
 * and the -errno convention.  Views are re-created after the call because brk
 * may grow memory.
 */
function agentSyscall(rec, rawNr, ...rawArgs) {
  const nr = Number(rawNr);
  const args = rawArgs.map(asBig);
  const n = (i) => Number(args[i]);
  const agentBytes = () => new Uint8Array(rec.instance.exports.memory.buffer);
  const copyIn = (ptrIdx, len, dst) => {
    kernelMem().set(agentBytes().subarray(n(ptrIdx), n(ptrIdx) + len), dst);
  };
  const copyOut = (ptrIdx, len, src) => {
    agentBytes().set(kernelMem().subarray(src, src + len), n(ptrIdx));
  };
  const a = args.slice();

  if (nr === 1 || nr === 44 || nr === 46) { // write/send/sendto
    copyIn(1, n(2), SCRATCH_A);
    a[1] = BigInt(SCRATCH_A);
  }
  if (nr === 42) { // connect(sockaddr)
    copyIn(1, n(2), SCRATCH_B);
    a[1] = BigInt(SCRATCH_B);
  }
  if (nr === 46) { // sendto(dest_addr)
    copyIn(4, n(5), SCRATCH_B);
    a[4] = BigInt(SCRATCH_B);
  }
  if (nr === 228 || nr === 5) { // clock_gettime / fstat
    copyIn(1, nr === 5 ? 144 : 16, SCRATCH_A);
    a[1] = BigInt(SCRATCH_A);
  }
  if (nr === 96) { // gettimeofday
    copyIn(0, 16, SCRATCH_A);
    a[0] = BigInt(SCRATCH_A);
  }
  if (nr === 7) { // poll(fds, nfds, timeout)
    copyIn(0, n(1) * 8, SCRATCH_A);
    a[0] = BigInt(SCRATCH_A);
  }
  if (nr === 79) { // getcwd
    kernelMem().fill(0, SCRATCH_A, SCRATCH_A + n(1));
    a[0] = BigInt(SCRATCH_A);
  }

  const ret = kernelInstance.exports.lx_syscall_wasm(asBig(rawNr), ...a);
  const rv = Number(ret);

  if (nr === 0 || nr === 45 || nr === 47) { // read/recv/recvfrom buffer
    copyOut(1, n(2), SCRATCH_A);
  }
  if (nr === 228) copyOut(1, 16, SCRATCH_A);
  if (nr === 5) copyOut(1, 144, SCRATCH_A);
  if (nr === 96) copyOut(0, 16, SCRATCH_A);
  if (nr === 7) copyOut(0, n(1) * 8, SCRATCH_A);
  if (nr === 79) copyOut(0, n(1), SCRATCH_A);
  if (nr === 47 && n(5) !== 0) { // recvfrom: source sockaddr + addrlen
    agentBytes().set(kernelMem().subarray(SCRATCH_B, SCRATCH_B + 16), n(4));
    new DataView(rec.instance.exports.memory.buffer).setUint32(n(5), 16, true);
  }

  syscalls.push({ nr, ret: rv });
  say('[b0] agent_syscall nr=' + nr + ' ret=' + rv + '\n');
  return ret;
}

async function fetchWasm(name) {
  const here = new URL('.', self.location.href);
  const candidates = [
    new URL('wasm/' + name, here),
    new URL('../build/wasm-load/' + name, here),
  ];
  let lastErr = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url.href, { cache: 'no-store' });
      if (res.ok) {
        const bytes = await res.arrayBuffer();
        say('[b0] fetched ' + url.pathname + ' (' + bytes.byteLength + ' bytes)\n');
        return { bytes, url: url.pathname };
      }
      lastErr = new Error(url.pathname + ' -> HTTP ' + res.status);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('wasm fetch failed');
}

async function main() {
  const t0 = performance.now();
  handshakeReady = waitReady(15000);
  Atomics.store(ctrl, I_STATE, STATE_RUNNING);
  Atomics.store(ctrl, I_WAITS, waitCalls);
  say('[b0] host worker: crossOriginIsolated=' + self.crossOriginIsolated +
      ' SharedArrayBuffer=' + (typeof SharedArrayBuffer === 'function') +
      ' ready=' + handshakeReady + '\n');

  if (!handshakeReady) {
    say('[b0] warning: page did not attach a SAB consumer in time\n');
  }

  const kernelFile = await fetchWasm('c6os.wasm');
  const agentFile = await fetchWasm('fake_agent.wasm');
  const kernelBytes = kernelFile.bytes;
  const agentBytes = agentFile.bytes;
  const kernelMagic = new Uint8Array(kernelBytes, 0, 4);
  if (kernelMagic[0] !== 0x00 || kernelMagic[1] !== 0x61 ||
      kernelMagic[2] !== 0x73 || kernelMagic[3] !== 0x6d) {
    throw new Error('c6os.wasm has a bad magic');
  }

  kernelModule = new WebAssembly.Module(kernelBytes);
  const kernelExports = WebAssembly.Module.exports(kernelModule).map((e) => e.name);
  const kernelImportList = WebAssembly.Module.imports(kernelModule);
  const imports = makeKernelImports();
  const unresolved = [];
  for (const imp of kernelImportList) {
    if (imp.module !== 'env') {
      unresolved.push(imp.module + '.' + imp.name);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(imports.env, imp.name)) {
      // Unknown future import: deterministic -ENOSYS rather than a LinkError.
      imports.env[imp.name] = () => -38;
      unresolved.push('?env.' + imp.name);
    }
  }
  say('[b0] c6os exports=' + kernelExports.join(',') + '\n');
  if (unresolved.length) say('[b0] fallback imports=' + unresolved.join(',') + '\n');

  kernelInstance = new WebAssembly.Instance(kernelModule, imports);
  kernelInstance.exports.c6os_init();
  say('[b0] c6os_init=ok\n');

  const required = ['memory', 'c6os_init', 'c6os_run', 'lx_syscall_wasm',
    'c6os_module_load', 'c6os_module_start', 'c6os_module_exit',
    'c6os_module_count', 'c6os_module_state'];
  const missing = required.filter((n) => !kernelExports.includes(n));
  if (missing.length) throw new Error('c6os missing exports: ' + missing.join(','));

  const agentModule = new WebAssembly.Module(agentBytes);
  const agentImports = WebAssembly.Module.imports(agentModule)
    .map((e) => e.module + '.' + e.name);
  say('[b0] agent imports=' + agentImports.join(',') + '\n');

  const name = enc.encode('fake-agent');
  kernelMem().set(name, MODULE_NAME);
  kernelMem().set(new Uint8Array(agentBytes), MODULE_BYTES);
  const id = Number(kernelInstance.exports.c6os_module_load(
    MODULE_NAME, name.length, MODULE_BYTES, agentBytes.byteLength));
  say('[b0] module_load_id=' + id + '\n');
  if (!(id > 0)) throw new Error('c6os_module_load returned ' + id);
  if (Number(kernelInstance.exports.c6os_module_count()) !== 1) {
    throw new Error('module was not registered');
  }
  const loadedState = Number(kernelInstance.exports.c6os_module_state(id));
  if (loadedState !== 1) throw new Error('bad loaded state ' + loadedState);

  const argvText = enc.encode('hi\0');
  kernelMem().set(argvText, ARGV_TEXT);
  kernelView().setUint32(ARGV_PTRS, ARGV_TEXT, true);
  const startRc = Number(kernelInstance.exports.c6os_module_start(id, 1, ARGV_PTRS));
  if (startRc !== 0) throw new Error('c6os_module_start returned ' + startRc);
  const runningState = Number(kernelInstance.exports.c6os_module_state(id));
  if (runningState !== 2) throw new Error('bad running state ' + runningState);

  const runCode = Number(kernelInstance.exports.c6os_run());
  if (runCode !== 0) throw new Error('c6os_run returned ' + runCode);
  const doneState = Number(kernelInstance.exports.c6os_module_state(id));
  if (doneState !== 3) throw new Error('module did not finish, state=' + doneState);

  const writtenText = writeDecoder.decode(concatBytes(writtenRaw));
  if (!writtenText.includes('fake-agent: hi\n')) {
    throw new Error('agent write did not reach c6_wasm_write: ' +
      JSON.stringify(writtenText));
  }
  const gettids = syscalls.filter((s) => s.nr === 186 && s.ret > 0);
  const writes = syscalls.filter((s) => s.nr === 1 && s.ret === 15);
  if (gettids.length !== 1) throw new Error('expected one gettid(186) with positive ret');
  if (writes.length !== 1) throw new Error('expected one write(1) of 15 bytes');

  const exitRc = Number(kernelInstance.exports.c6os_module_exit(id, 0));
  if (exitRc !== 0) throw new Error('c6os_module_exit returned ' + exitRc);
  const countAfterExit = Number(kernelInstance.exports.c6os_module_count());

  const result = {
    ok: true,
    kind: 'b0',
    crossOriginIsolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    c6osUrl: kernelFile.url,
    agentUrl: agentFile.url,
    exports: kernelExports,
    agentImports,
    agentSyscalls: syscalls.map((s) => s.nr),
    syscallTrace: syscalls,
    writtenText,
    checks: {
      loadedState,
      runningState,
      doneState,
      runCode,
      startRc,
      exitRc,
      moduleCountAfterExit: countAfterExit,
      hostModulesAfterExit: modules.size,
      hostExitCode,
    },
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
    elapsedMs: Math.round(performance.now() - t0),
  };
  say('[b0] B0-OK\n');
  finish(STATE_OK, result);
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return all;
}

function reportFatal(err) {
  const message = String((err && err.message) || err);
  const stack = err && err.stack ? String(err.stack) : null;
  try {
    say('\n[b0] FAILED: ' + message + '\n');
  } catch (_) { /* page may not be attached */ }
  finish(STATE_ERR, {
    ok: false,
    kind: 'b0',
    crossOriginIsolated: (typeof self !== 'undefined') ? self.crossOriginIsolated : false,
    error: message,
    stack,
    exports: kernelModule
      ? WebAssembly.Module.exports(kernelModule).map((e) => e.name) : [],
    agentSyscalls: syscalls.map((s) => s.nr),
    writtenText: writtenRaw.length ? writeDecoder.decode(concatBytes(writtenRaw)) : '',
    atomicsWaitCalls: waitCalls,
    ackTimeouts,
    handshakeReady,
  });
}

self.postMessage({
  type: 'b0-sab',
  sab,
  layout: {
    ctrlInts: CTRL_INTS,
    outOff: OUT_OFF,
    outCap: OUT_CAP,
    statusOff: STATUS_OFF,
    statusCap: STATUS_CAP,
    indexes: {
      state: I_STATE,
      head: I_HEAD,
      ack: I_ACK,
      ready: I_READY,
      statusLen: I_STATUS_LEN,
      waits: I_WAITS,
      ackTimeouts: I_ACK_TIMEOUTS,
    },
    states: { running: STATE_RUNNING, ok: STATE_OK, error: STATE_ERR },
  },
});

main().catch((err) => {
  reportFatal(err);
  self.postMessage({ type: 'b0-fatal', error: String((err && err.message) || err) });
});