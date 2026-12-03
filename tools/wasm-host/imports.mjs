// Reusable node host shim for uya-agent.wasm / c6os.wasm.
//
// makeImports({ c6os }) returns an imports object for WebAssembly.instantiate:
//   env.uya_wasm_syscall(nr, a1..a6) -> i64   (Linux x86_64 numbers, -errno)
// If the caller supplies a c6os instance exporting lx_syscall_wasm, calls are
// forwarded there; otherwise the self-contained JS default below is used.
//
// Guest linear memory is supplied as `memory` or `getMemory()`; the latter is
// needed when a wasm static initialiser makes a syscall before instantiate()
// returns.  attachMemory(imports, instance.exports.memory) is also available.
import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { CMD, ERR, TARGET } from './net-worker.mjs';

export const SYS = Object.freeze({
  READ: 0, WRITE: 1, CLOSE: 3, STAT: 4, FSTAT: 5, POLL: 7, LSEEK: 8,
  ACCESS: 21, SOCKET: 41, CONNECT: 42, SEND: 44, RECV: 45, SENDTO: 46, RECVFROM: 47,
  SETSOCKOPT: 54, GETSOCKOPT: 55, MKDIR: 83, GETTIMEOFDAY: 96,
  SETRLIMIT: 160, GETDENTS64: 217, SET_TID_ADDRESS: 218, CLOCK_GETTIME: 228,
  NEWFSTATAT: 262, SET_ROBUST_LIST: 273, PRLIMIT64: 302, RSEQ: 334,
  FACCESSAT2: 439, OPENAT: 257, NANOSLEEP: 35, GETTID: 186,
  // wasm-host extensions (well above the Linux number range)
  SETTLS: 0x5554, DNS: 0x5555,
});

const NAMES = Object.fromEntries(Object.entries(SYS).map(([k, v]) => [v, k]));
const E = {
  EBADF: -9, EAGAIN: -11, EFAULT: -14, ENOTTY: -25, ESPIPE: -29, EPIPE: -32,
  ERANGE: -34, ENOSYS: -38, ENOTSOCK: -88, EMSGSIZE: -90, ENOPROTOOPT: -92,
  EPROTONOSUPPORT: -93, EAFNOSUPPORT: -97, EINVAL: -22, EIO: -5,
};
const ERRNO_BY_CODE = {
  ENOENT: -2, EACCES: -13, EEXIST: -17, ENOTDIR: -20, EISDIR: -21,
  EINVAL: -22, EMFILE: -24, ENFILE: -23, ENOSPC: -28, EROFS: -30,
  ELOOP: -40, ENAMETOOLONG: -36, EIO: -5,
};
function fsErr(e) { return ERRNO_BY_CODE[e && e.code] || E.EIO; }
function i64(v) { return BigInt.asIntN(64, BigInt(v)); }
function n(v) { return Number(BigInt.asIntN(64, BigInt(v))); }
function ptr(v) { return n(v) >>> 0; }
function u32(v) { return n(v) >>> 0; }

function dotted(ipBytes) { return [...ipBytes].join('.'); }
function v6string(bytes) {
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push((bytes[i] << 8 | bytes[i + 1]).toString(16));
  return words.join(':').replace(/(^|:)0(?=:|$)/g, '$1');
}
// The worker runs from eval'd CommonJS source.  A plain ESM worker needs an
// event-loop turn to load its module, which is unavailable when a wasm guest
// issues its first syscall synchronously after instantiate().
let cachedWorkerSource = null;
function workerSource() {
  if (cachedWorkerSource) return cachedWorkerSource;
  let src = readFileSync(new URL('./net-worker.mjs', import.meta.url), 'utf8');
  src = src.replace(/\/\/ WORKER_SOURCE_PRELUDE_BEGIN[\s\S]*?\/\/ WORKER_SOURCE_PRELUDE_END/, [
    "const { workerData } = require('node:worker_threads');",
    "const net = require('node:net');",
    "const tls = require('node:tls');",
    "const dgram = require('node:dgram');",
    "const { isIP } = require('node:net');",
    "const writeSync = require('node:fs').writeSync;",
    'let resolveHost = null;',
  ].join('\n'));
  const dnsUrl = JSON.stringify(new URL('./dns.mjs', import.meta.url).href);
  src = src.replace(/\/\/ WORKER_SOURCE_BOOTSTRAP_BEGIN[\s\S]*?\/\/ WORKER_SOURCE_BOOTSTRAP_END/, [
    'if (hasSab) {',
    '  import(' + dnsUrl + ').then(m => { resolveHost = m.resolveHost; return startRpc(); })',
    "    .catch(e => console.error('[wasm-net] bootstrap failed: ' + e.message));",
    '}',
  ].join('\n'));
  cachedWorkerSource = src.replace(/^export /gm, '');
  return cachedWorkerSource;
}

function parseSockaddr(view, mem, p, len) {
  if (len < 4 || p + len > mem.byteLength) {
    throw Object.assign(new Error('bad sockaddr'), { syserrno: E.EINVAL });
  }
  const family = view.getUint16(p, true);
  const port = view.getUint16(p + 2, false);
  if (family === 2) {
    return { family, port, host: dotted(new Uint8Array(mem, p + 4, 4)) };
  }
  if (family === 10) {
    return { family, port, host: v6string(new Uint8Array(mem, p + 8, 16)) };
  }
  throw Object.assign(new Error('af'), { syserrno: E.EAFNOSUPPORT });
}
function writeIp(bytes, host) {
  if (host.includes(':')) {
    const parts = host.split(':');
    for (let i = 0; i < 8; i++) {
      const val = parseInt(parts[i] || '0', 16) || 0;
      bytes[i * 2] = val >> 8; bytes[i * 2 + 1] = val & 0xff;
    }
    return 16;
  }
  const parts = host.split('.').map(Number);
  for (let i = 0; i < 4; i++) bytes[i] = parts[i] || 0;
  return 4;
}

export function makeImports(options = {}) {
  const {
    c6os = null, memory = null, getMemory = null, onWrite = null,
    onSyscall = null, trace = false,
  } = options;
  let memOverride = memory;
  let worker = null;
  let workerBroken = false;

  function memoryBuffer() {
    const m = typeof getMemory === 'function' ? getMemory() || memOverride : memOverride;
    if (!m || !m.buffer) throw Object.assign(new Error('no wasm memory attached'), { syserrno: E.EFAULT });
    return m.buffer;
  }
  function view() { return new DataView(memoryBuffer()); }
  function bytes(p, len) {
    const buf = memoryBuffer();
    const off = ptr(p);
    if (off + len > buf.byteLength) throw Object.assign(new Error('fault'), { syserrno: E.EFAULT });
    return Buffer.from(buf, off, len);
  }
  function str(p, max = 4096) {
    const buf = Buffer.from(memoryBuffer());
    let end = ptr(p);
    const limit = Math.min(buf.length, end + max);
    while (end < limit && buf[end] !== 0) end++;
    return buf.subarray(ptr(p), end).toString('utf8');
  }
  function put(p, b) {
    const buf = memoryBuffer();
    const off = ptr(p);
    if (off + b.length > buf.byteLength) throw Object.assign(new Error('fault'), { syserrno: E.EFAULT });
    Buffer.from(buf, off, b.length).set(b);
  }

  function ensureWorker() {
    if (workerBroken) throw Object.assign(new Error('net worker broken'), { syserrno: E.EIO });
    if (worker) return worker;
    const sab = new SharedArrayBuffer(TARGET.SAB_SIZE);
    new Int32Array(sab, TARGET.CTRL, 16)[0] = TARGET.IDLE;
    worker = new Worker(workerSource(), { eval: true, type: 'commonjs', workerData: { sab } });
    worker.unref();
    worker.on('error', e => { workerBroken = true; if (trace) console.error('[wasm-host] net worker: ' + e.message); });
    Object.assign(workerState, { sab, ctrl: new Int32Array(sab, TARGET.CTRL, 16),
      args: new BigInt64Array(sab, TARGET.ARGS, 8), ret: new BigInt64Array(sab, TARGET.RET, 1),
      req: Buffer.from(sab, TARGET.REQ, TARGET.CAP), res: Buffer.from(sab, TARGET.RES, TARGET.CAP) });
    return worker;
  }
  const workerState = { sab: null };
  function rpc(cmd, a = [], req = Buffer.alloc(0)) {
    ensureWorker();
    if (req.length > TARGET.CAP) return { ret: ERR.EMSGSIZE, buf: Buffer.alloc(0) };
    const { sab, ctrl, args, ret, req: reqArea, res: resArea } = workerState;
    Atomics.store(ctrl, 1, cmd);
    for (let i = 0; i < 8; i++) args[i] = BigInt(i < a.length ? (a[i] | 0) : 0);
    if (req.length) reqArea.set(req, 0);
    Atomics.store(ctrl, 2, req.length);
    Atomics.store(ctrl, 3, 0); Atomics.store(ctrl, 4, 0);
    Atomics.store(ctrl, 0, TARGET.COMMAND);
    Atomics.notify(ctrl, 0);
    const deadline = Date.now() + 60000;
    while (Atomics.load(ctrl, 0) !== TARGET.RESPONSE) {
      if (Date.now() > deadline) throw Object.assign(new Error('net worker timeout'), { syserrno: E.EIO });
      const state = Atomics.load(ctrl, 0);
      Atomics.wait(ctrl, 0, state, 20);
    }
    const code = Number(ret[0]);
    const len = Math.min(Atomics.load(ctrl, 2), TARGET.CAP);
    const buf = Buffer.from(resArea.subarray(0, len));
    const aux = Atomics.load(ctrl, 3), aux2 = Atomics.load(ctrl, 4);
    Atomics.store(ctrl, 0, TARGET.IDLE);
    Atomics.notify(ctrl, 0);
    return { ret: code, buf, aux, aux2 };
  }

  // Guest fd table.  Sockets are owned by the network worker but registered
  // here with readable/writable/nonblocking bits; plain files stay in node fs.
  const fds = new Map();
  let nextFd = 3;
  function allocFd() {
    while (fds.has(nextFd)) nextFd++;
    const fd = nextFd++;
    return fd;
  }
  function entry(fd, kind) {
    const e = fds.get(fd);
    if (!e || (kind && e.kind !== kind)) {
      throw Object.assign(new Error('EBADF'), { syserrno: E.EBADF });
    }
    return e;
  }
  function sleep(ms) {
    const shared = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(shared, 0, 0, Math.max(0, Math.min(ms, 0x7fffffff)));
  }

  const syscall = (nrRaw, ...rest) => {
    const nr = n(nrRaw);
    const a = rest.slice(0, 6);
    let result;
    try {
      const forward = c6os && (typeof c6os.lx_syscall_wasm === 'function' ? c6os.lx_syscall_wasm
        : c6os.exports && typeof c6os.exports.lx_syscall_wasm === 'function' ? c6os.exports.lx_syscall_wasm : null);
      if (forward) {
        result = i64(forward(nr, ...a.map(i64)));
      } else {
        result = i64(defaultSyscall(nr, a));
      }
    } catch (e) {
      result = i64(e && Number.isInteger(e.syserrno) ? e.syserrno : E.EIO);
      if (trace) console.error('[wasm-host] syscall ' + (NAMES[nr] || nr) + ' error: ' + (e && e.message));
    }
    if (onSyscall) onSyscall(nr, a, result);
    return result;
  };

  /* Linux x86-64 struct stat (144 bytes). Node Stats already carries the file
   * type bits in .mode, so st_mode can be copied verbatim. */
  function fillStatFromNode(p, st) {
    const mem = memoryBuffer();
    if (!p || p + 144 > mem.byteLength) return false;
    new Uint8Array(mem).fill(0, p, p + 144);
    const v = view();
    v.setBigUint64(p, BigInt(st.dev || 0), true);
    v.setBigUint64(p + 8, BigInt(st.ino || 0), true);
    v.setBigUint64(p + 16, BigInt(st.nlink || 1), true);
    v.setUint32(p + 24, st.mode >>> 0, true);
    v.setUint32(p + 28, st.uid >>> 0, true);
    v.setUint32(p + 32, st.gid >>> 0, true);
    v.setBigUint64(p + 40, BigInt(st.rdev || 0), true);
    v.setBigInt64(p + 48, BigInt(st.size || 0), true);
    v.setBigInt64(p + 56, BigInt(st.blksize || 4096), true);
    v.setBigInt64(p + 64, BigInt(st.blocks || 0), true);
    const setTimes = (off, ms) => {
      let n = Number.isFinite(ms) ? ms : 0;
      const sec = Math.floor(n / 1000);
      const nsec = Math.round((n - sec * 1000) * 1e6);
      v.setBigInt64(p + off, BigInt(sec), true);
      v.setBigInt64(p + off + 8, BigInt(nsec), true);
    };
    setTimes(72, st.atimeMs);
    setTimes(88, st.mtimeMs);
    setTimes(104, st.ctimeMs);
    return true;
  }

  /* dirfd + path -> a path Node's fs can open. AT_FDCWD keeps the process cwd;
   * other dirfds are real host fds, so /proc/self/fd/<fd>/<rel> resolves them. */
  function nodePath(dirfd, pathPtr) {
    const raw = str(pathPtr);
    if (dirfd !== -100 && !raw.startsWith('/')) {
      return `/proc/self/fd/${dirfd}/${raw}`;
    }
    return raw;
  }

  /* linux_dirent64 records for one getdents64 read. Node has no readdir(fd), but
   * /proc/self/fd/<fd> is a symlink to the open directory, so readdirSync sees
   * the real entries; "." and ".." are added explicitly like Linux does. */
  function buildDirents(fd) {
    const base = `/proc/self/fd/${fd}`;
    const dirStat = fs.fstatSync(fd);
    const entries = [
      { name: '.', type: 4, ino: dirStat.ino },
      { name: '..', type: 4, ino: dirStat.ino },
    ];
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      let type = 0;
      if (ent.isDirectory()) type = 4;
      else if (ent.isSymbolicLink()) type = 10;
      else if (ent.isFile()) type = 8;
      else if (ent.isFIFO()) type = 1;
      else if (ent.isSocket()) type = 12;
      else if (ent.isCharacterDevice()) type = 2;
      else if (ent.isBlockDevice()) type = 6;
      let ino = 0n;
      try { ino = BigInt(fs.lstatSync(`${base}/${ent.name}`).ino || 0); } catch { /* keep 0 */ }
      entries.push({ name: ent.name, type, ino });
    }
    return entries;
  }

  function formatDirent64(ent, offset, pos) {
    const name = Buffer.from(ent.name, 'utf8');
    const reclen = (19 + name.length + 1 + 7) & ~7;
    const out = Buffer.alloc(reclen);
    out.writeBigUInt64LE(BigInt(ent.ino || 0), 0);
    out.writeBigInt64LE(BigInt(offset), 8);
    out.writeUInt16LE(reclen, 16);
    out.writeUInt8(ent.type & 0xff, 18);
    name.copy(out, 19);
    return out;
  }

  function defaultSyscall(nr, a) {
    switch (nr) {
      case SYS.GETTID:
        return 1;
      case SYS.WRITE: {
        const fd = n(a[0]), data = bytes(a[1], u32(a[2]));
        const e = fds.get(fd);
        if (!e && (fd === 1 || fd === 2)) {
          if (onWrite) onWrite(fd, Buffer.from(data));
          else (fd === 1 ? process.stdout : process.stderr).write(data);
          return data.length;
        }
        if (!e || !e.writable) return E.EBADF;
        if (e.kind === 'file') return fs.writeSync(e.handle, data, 0, data.length, e.pos);
        return rpc(CMD.SEND, [fd], data).ret;
      }
      case SYS.READ: {
        const fd = n(a[0]), max = u32(a[1]);
        const e = fds.get(fd);
        if (!e && fd === 0) return E.EAGAIN; // non-blocking stdin: nothing pending
        if (!e || !e.readable) return E.EBADF;
        if (e.kind === 'file') {
          const buf = Buffer.alloc(Math.min(max, 1 << 20));
          const got = fs.readSync(e.handle, buf, 0, buf.length, e.pos);
          e.pos += got;
          put(a[1], buf.subarray(0, Math.max(0, got)));
          return got;
        }
        const r = rpc(CMD.RECV, [fd, Math.min(max, TARGET.CAP)]);
        if (r.ret > 0) put(a[1], r.buf.subarray(0, r.ret));
        return r.ret;
      }
      case SYS.OPENAT: {
        const path = str(a[1]);
        const flags = n(a[2]);
        const fd = allocFd();
        try {
          const handle = fs.openSync(path, flags, u32(a[3]) || 0o666);
          const acc = flags & 3;
          fds.set(fd, { fd, kind: 'file', handle, pos: 0,
            readable: acc === 0 || acc === 2, writable: acc === 1 || acc === 2,
            nonblocking: Boolean(flags & 0x800), path });
          return fd;
        } catch (err) { return fsErr(err); }
      }
      case SYS.STAT:
      case SYS.NEWFSTATAT: {
        // stat(path, st) or newfstatat(dirfd, path, st, flags)
        const isAt = nr === SYS.NEWFSTATAT;
        const dirfd = isAt ? n(a[0]) : -100;
        const pathArg = isAt ? a[1] : a[0];
        const stArg = isAt ? a[2] : a[1];
        const flags = isAt ? n(a[3]) : 0;
        const p = ptr(stArg);
        if (!p || p + 144 > memoryBuffer().byteLength) return E.EFAULT;
        const raw = str(pathArg);
        try {
          let st = null;
          if (raw === '') {
            if (!(flags & 0x1000)) return E.ENOENT; // AT_EMPTY_PATH
            const e = fds.get(dirfd);
            if (!e) return E.EBADF;
            st = fs.fstatSync(e.handle);
          } else {
            const full = nodePath(dirfd, pathArg);
            st = (flags & 0x100) ? fs.lstatSync(full) : fs.statSync(full);
          }
          return fillStatFromNode(p, st) ? 0 : E.EFAULT;
        } catch (err) { return fsErr(err); }
      }
      case SYS.ACCESS:
      case SYS.FACCESSAT2: {
        const isAt = nr === SYS.FACCESSAT2;
        const dirfd = isAt ? n(a[0]) : -100;
        const pathArg = isAt ? a[1] : a[0];
        const mode = n(isAt ? a[2] : a[1]) & 7;
        const flags = isAt ? n(a[3]) : 0;
        if (flags & ~(0x100 | 0x200 | 0x1000)) return E.EINVAL;
        const raw = str(pathArg);
        try {
          if (raw === '') {
            if (!(flags & 0x1000)) return E.ENOENT; // AT_EMPTY_PATH
            const e = fds.get(dirfd);
            if (!e) return E.EBADF;
            fs.accessSync(`/proc/self/fd/${e.fd}`, mode);
          } else {
            fs.accessSync(nodePath(dirfd, pathArg), mode);
          }
          return 0;
        } catch (err) { return fsErr(err); }
      }
      case SYS.MKDIR: {
        try {
          fs.mkdirSync(str(a[0]), n(a[1]) & 0o7777);
          return 0;
        } catch (err) { return fsErr(err); }
      }
      case SYS.GETDENTS64: {
        const fd = n(a[0]);
        const e = fds.get(fd);
        if (!e) return E.EBADF;
        const p = ptr(a[1]);
        const count = u32(a[2]);
        const mem = memoryBuffer();
        if (count !== 0 && (!p || p + count > mem.byteLength)) return E.EFAULT;
        if (count === 0) return 0;
        if (!e.dirents) {
          try { e.dirents = buildDirents(fd); } catch (err) { return fsErr(err); }
          e.direntPos = 0;
        }
        let written = 0;
        while (e.direntPos < e.dirents.length) {
          const rec = formatDirent64(e.dirents[e.direntPos], e.direntPos + 1, e.direntPos);
          if (written + rec.length > count) break;
          Buffer.from(mem, p + written, rec.length).set(rec);
          written += rec.length;
          e.direntPos += 1;
        }
        return written;
      }
      case SYS.CLOSE: {
        const fd = n(a[0]);
        const e = fds.get(fd);
        if (!e) return E.EBADF;
        try {
          if (e.kind === 'file') fs.closeSync(e.handle);
          else rpc(CMD.CLOSE, [fd]);
        } catch (err) { return fsErr(err); }
        fds.delete(fd);
        return 0;
      }
      case SYS.CLOCK_GETTIME: {
        const id = n(a[0]);
        if (![0, 1, 2, 3, 4, 5, 6].includes(id)) return E.EINVAL;
        let sec, nsec;
        if (id === 0 || id === 4) {
          const ms = Date.now(); sec = Math.floor(ms / 1000); nsec = (ms % 1000) * 1e6;
        } else {
          const ns = process.hrtime.bigint();
          sec = Number(ns / 1000000000n); nsec = Number(ns % 1000000000n);
        }
        const v = view(); const p = ptr(a[1]);
        v.setBigInt64(p, BigInt(sec), true); v.setBigInt64(p + 8, BigInt(nsec), true);
        return 0;
      }
      case SYS.GETTIMEOFDAY: {
        const p = ptr(a[0]);
        if (p) {
          const ms = Date.now();
          const v = view();
          v.setBigInt64(p, BigInt(Math.floor(ms / 1000)), true);
          v.setBigInt64(p + 8, BigInt((ms % 1000) * 1000), true);
          if (n(a[1])) { // struct timezone { int tz_minuteswest; int tz_dsttime; }
            v.setInt32(ptr(a[1]), 0, true); v.setInt32(ptr(a[1]) + 4, 0, true);
          }
        }
        return 0;
      }
      case SYS.NANOSLEEP: {
        // Strict pointer ABI: BOTH arguments are timespec pointers.
        const v = view();
        const sec = Number(v.getBigInt64(ptr(a[0]), true));
        const nsec = Number(v.getBigInt64(ptr(a[0]) + 8, true));
        const ms = Math.max(0, sec * 1000 + Math.floor(nsec / 1e6));
        sleep(ms);
        const rem = ptr(a[1]);
        if (rem) { v.setBigInt64(rem, 0n, true); v.setBigInt64(rem + 8, 0n, true); }
        return 0;
      }
      case SYS.SOCKET: {
        const domain = n(a[0]), typeRaw = n(a[1]);
        const type = typeRaw & 0xff;
        if ((domain !== 2 && domain !== 10) || (type !== 1 && type !== 2)) return E.EAFNOSUPPORT;
        const fd = allocFd();
        const r = rpc(CMD.SOCKET, [fd, domain, type, n(a[2])]);
        if (r.ret < 0) return r.ret;
        // Linux non-blocking socket semantics: recv with no queued data is EAGAIN.
        fds.set(fd, { fd, kind: 'socket', proto: type === 2 ? 'udp' : 'tcp', readable: true,
          writable: true, nonblocking: true, requestedNonblock: Boolean(typeRaw & 0x800) });
        return fd;
      }
      case SYS.CONNECT: {
        const e = entry(n(a[0]), 'socket');
        const v = view();
        const sa = parseSockaddr(v, memoryBuffer(), ptr(a[1]), u32(a[2]));
        const req = Buffer.from(sa.host + '\0', 'utf8');
        const r = rpc(CMD.CONNECT, [e.fd, sa.port, 0], req);
        return r.ret;
      }
      case SYS.SEND: {
        const e = entry(n(a[0]), 'socket');
        const data = bytes(a[1], u32(a[2]));
        return rpc(CMD.SEND, [e.fd], data).ret;
      }
      case SYS.RECV: {
        const e = entry(n(a[0]), 'socket');
        const r = rpc(CMD.RECV, [e.fd, Math.min(u32(a[2]), TARGET.CAP)]);
        if (r.ret > 0) put(a[1], r.buf.subarray(0, r.ret));
        return r.ret;
      }
      case SYS.SENDTO: {
        const e = entry(n(a[0]), 'socket');
        const data = bytes(a[1], u32(a[2]));
        // Linux sendto(fd, buf, len, flags, NULL, 0) is send() on a connected
        // socket.  c6os canonical 44 (sendto) forwards to legacy 46 and passes
        // addr=0/addrlen=0 for the common connected case, so accept it here.
        if (!ptr(a[4]) || !u32(a[5])) return rpc(CMD.SEND, [e.fd], data).ret;
        const sa = parseSockaddr(view(), memoryBuffer(), ptr(a[4]), u32(a[5]));
        const head = Buffer.alloc(4); head.writeUInt32BE(sa.port, 0);
        const req = Buffer.concat([head, Buffer.from(sa.host + '\0', 'utf8'), data]);
        return rpc(CMD.SENDTO, [e.fd], req).ret;
      }
      case SYS.RECVFROM: {
        const e = entry(n(a[0]), 'socket');
        const r = rpc(CMD.RECVFROM, [e.fd, Math.min(u32(a[2]), TARGET.CAP), n(a[5])]);
        if (r.ret >= 0 && r.buf.length >= 4) {
          const port = r.buf.readUInt32BE(0);
          const end = r.buf.indexOf(0, 4);
          const host = r.buf.subarray(4, end < 0 ? r.buf.length : end).toString('utf8');
          const payload = r.buf.subarray((end < 0 ? r.buf.length : end) + 1);
          put(a[1], payload.subarray(0, Math.max(0, Math.min(r.ret, payload.length))));
          const saPtr = ptr(a[4]);
          if (saPtr) {
            const v = view();
            const family = host.includes(':') ? 10 : 2;
            v.setUint16(saPtr, family, true);
            v.setUint16(saPtr + 2, port, false);
            const written = writeIp(new Uint8Array(memoryBuffer(), saPtr + 4, 16), host);
            if (a[5]) v.setUint32(ptr(a[5]), written === 16 ? 28 : 16, true);
          }
        }
        return r.ret;
      }
      case SYS.SETSOCKOPT: {
        const e = entry(n(a[0]), 'socket');
        const level = n(a[1]);
        const optname = n(a[2]);
        const optlen = u32(a[4]);
        const off = ptr(a[3]);
        const mem = memoryBuffer();
        let value = 0;
        if (level === 1 && optname === 9) {           // SOL_SOCKET / SO_KEEPALIVE
          if (optlen < 4) return E.EINVAL;
          if (!off || off + 4 > mem.byteLength) return E.EFAULT;
          value = view().getInt32(off, true);
        } else if (level === 6 && optname === 1) {    // IPPROTO_TCP / TCP_NODELAY
          if (optlen < 4) return E.EINVAL;
          if (!off || off + 4 > mem.byteLength) return E.EFAULT;
          value = view().getInt32(off, true);
        } else if (level === 1 && (optname === 20 || optname === 21)) {
          // SOL_SOCKET / SO_RCVTIMEO or SO_SNDTIMEO: struct timeval (16 B).
          if (optlen < 16) return E.EINVAL;
          if (!off || off + 16 > mem.byteLength) return E.EFAULT;
          const sec = view().getBigInt64(off, true);
          const usec = view().getBigInt64(off + 8, true);
          if (sec < 0n || usec < 0n || usec >= 1000000n) return E.EINVAL;
          const ms = sec * 1000n + usec / 1000n;
          value = ms > 2147483647n ? 2147483647 : Number(ms);
        } else {
          return E.ENOPROTOOPT;
        }
        return rpc(CMD.SETSOCKOPT, [e.fd, level, optname, value]).ret;
      }
      case SYS.GETSOCKOPT: {
        const e = entry(n(a[0]), 'socket');
        if (n(a[1]) !== 1 || n(a[2]) !== 4) return E.ENOPROTOOPT; // SOL_SOCKET / SO_ERROR
        const r = rpc(CMD.GETSOCKOPT, [e.fd]);
        if (ptr(a[3])) view().setInt32(ptr(a[3]), r.ret, true);
        if (ptr(a[5])) view().setUint32(ptr(a[5]), 4, true);
        return 0;
      }
      case SYS.POLL: {
        const v = view();
        const nfds = u32(a[1]);
        const timeout = n(a[2]);
        const fdsToPoll = [], slots = [], events = [];
        for (let i = 0; i < nfds; i++) {
          const p = ptr(a[0]) + i * 8;
          const fd = v.getInt32(p, true);
          if (fds.get(fd) && fds.get(fd).kind === 'socket') {
            fdsToPoll.push(fd); slots.push(p); events.push(v.getInt16(p + 4, true));
          }
        }
        let count = 0;
        if (fdsToPoll.length) {
          const rp = Math.min(8, fdsToPoll.length);
          const evBuf = Buffer.alloc(rp * 2);
          for (let i = 0; i < rp; i++) evBuf.writeUInt16LE(events[i] & 0xffff, i * 2);
          const r = rpc(CMD.POLL, [rp, timeout, ...fdsToPoll.slice(0, rp)], evBuf);
          for (let i = 0; i < rp; i++) {
            const revents = r.buf.length >= (i + 1) * 2 ? r.buf.readUInt16LE(i * 2) : 0;
            v.setInt16(slots[i] + 6, revents, true);
            if (revents) count++;
          }
          if (fdsToPoll.length > rp) {
            const n2 = Math.min(8, fdsToPoll.length - rp);
            const ev2 = Buffer.alloc(n2 * 2);
            for (let i = 0; i < n2; i++) ev2.writeUInt16LE(events[rp + i] & 0xffff, i * 2);
            const r2 = rpc(CMD.POLL, [n2, 0, ...fdsToPoll.slice(rp, rp + 8)], ev2);
            for (let i = 0; i < Math.min(8, fdsToPoll.length - rp); i++) {
              const revents = r2.buf.length >= (i + 1) * 2 ? r2.buf.readUInt16LE(i * 2) : 0;
              v.setInt16(slots[rp + i] + 6, revents, true);
              if (revents) count++;
            }
          }
        } else if (timeout > 0) {
          sleep(Math.min(timeout, 30000));
        }
        return count;
      }
      case SYS.FSTAT: {
        const fd = n(a[0]);
        const e = fds.get(fd);
        const p = ptr(a[1]);
        const v = view();
        v.fill(0, p, p + 144);
        let size = 0, mode = 0;
        if (!e && (fd === 0 || fd === 1 || fd === 2)) mode = 0x2000 | 0o666; // S_IFCHR
        else if (!e) return E.EBADF;
        else if (e.kind === 'file') {
          const st = fs.fstatSync(e.handle);
          size = st.size;
          mode = 0x8000 | (st.mode & 0xfff); // S_IFREG
          v.setBigUint64(p, BigInt(st.dev || 0), true);
          v.setBigUint64(p + 8, BigInt(st.ino || 0), true);
          v.setBigUint64(p + 16, BigInt(st.nlink || 1), true);
        } else mode = 0xc000 | 0o666; // S_IFSOCK
        v.setUint32(p + 24, mode, true);
        v.setBigInt64(p + 48, BigInt(size), true);
        v.setBigInt64(p + 56, 4096n, true);
        return 0;
      }
      case SYS.LSEEK: {
        const e = entry(n(a[0]));
        if (e.kind !== 'file') return E.ESPIPE;
        const off = n(a[1]), whence = n(a[2]);
        let base = 0;
        if (whence === 1) base = e.pos;
        else if (whence === 2) base = fs.fstatSync(e.handle).size;
        else if (whence !== 0) return E.EINVAL;
        const pos = base + off;
        if (pos < 0) return E.EINVAL;
        e.pos = pos;
        return pos;
      }
      case SYS.GETCWD: {
        const cwd = process.cwd() + '\0';
        const cap = u32(a[1]);
        if (!ptr(a[0])) return E.EFAULT;
        if (cap < cwd.length) return E.ERANGE;
        put(a[0], Buffer.from(cwd, 'utf8'));
        return cwd.length - 1;
      }
      case SYS.SETTLS: {
        const e = entry(n(a[0]), 'socket');
        const name = str(a[1], u32(a[2]) || 256);
        rpc(CMD.SETTLS, [e.fd], Buffer.from(name + '\0', 'utf8'));
        return 0;
      }
      case SYS.DNS: {
        const name = str(a[0], u32(a[1]) || 256);
        const r = rpc(CMD.DNS, [n(a[4]) === 6 ? 6 : 4], Buffer.from(name + '\0', 'utf8'));
        if (r.ret < 0) return r.ret;
        const ip = r.buf.subarray(0, Math.max(0, r.buf.indexOf(0))).toString('utf8');
        put(a[2], Buffer.from(ip + '\0', 'utf8'));
        return ip.length;
      }
      default:
        if (trace) console.error('[wasm-host] ENOSYS nr=' + nr);
        return E.ENOSYS;
    }
  }

  function attachMemory(m) { memOverride = m; }
  // Bare wasm32 guests frequently import compiler-generated memory helpers.
  // Keep them here (not in the guest) so any test wasm links without libc.
  const memoryStubs = {
    memcpy: (d, s, n) => { put(d, bytes(s, u32(n))); return d; },
    memmove: (d, s, n) => { put(d, bytes(s, u32(n))); return d; },
    memset: (d, c, n) => { put(d, Buffer.alloc(u32(n), n(c) & 0xff)); return d; },
  };
  // Create the worker eagerly: node's ESM worker loader needs an event-loop
  // turn before the first synchronous Atomics.wait, and instantiate() below
  // provides exactly that turn in the normal embedding path.
  ensureWorker();
  const imports = { env: { uya_wasm_syscall: syscall, ...memoryStubs } };
  Object.defineProperties(imports, {
    setMemory: { value: attachMemory, enumerable: false },
    close: { value: () => { try { worker && worker.terminate(); } catch { /* ignore */ } worker = null; }, enumerable: false },
    syscall: { value: syscall, enumerable: false },
  });
  return imports;
}

export function attachMemory(imports, memory) {
  if (typeof imports.setMemory === 'function') imports.setMemory(memory);
  return imports;
}
