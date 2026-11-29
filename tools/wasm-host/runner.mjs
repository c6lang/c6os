// Shared guest runner: instantiate a wasm module with makeImports + cfg stubs
// and collect everything the guest writes to fd 1/2 (no token is ever logged
// from the request buffer; only explicit guest writes are captured).
import { readFileSync } from 'node:fs';
import { makeImports } from './imports.mjs';

export async function runGuest(wasmPath, cfg, { trace = false } = {}) {
  const bytes = readFileSync(wasmPath);
  const chunks = [];
  let instance = null;
  const imports = makeImports({
    trace,
    onSyscall: process.env.UYA_WASM_TRACE_SYSCALLS === '1'
      ? (nr, a, r) => console.error('[guest-syscall] nr=' + nr + ' args=' + a.map(String) + ' -> ' + r)
      : null,
    onWrite: (fd, buf) => { chunks.push(Buffer.from(buf)); },
  });
  // Guest configuration import.  Keys: 1 host, 2 port, 3 path, 4 session,
  // 5 bearer token, 6 model, 7 tls flag (return value), 8 pre-resolved IP.
  imports.env.uya_wasm_cfg = (key, p, cap) => {
    if (key === 7) return cfg[7] ? 1 : 0;
    const val = String(cfg[key] == null ? '' : cfg[key]);
    if (!p) return val.length;
    const b = Buffer.from(val + '\0', 'utf8');
    if (b.length > cap) return -1;
    const mem = instance && instance.exports.memory;
    if (!mem) return -1;
    new Uint8Array(mem.buffer, p >>> 0, b.length).set(b);
    return b.length - 1;
  };
  const result = await WebAssembly.instantiate(bytes, imports);
  instance = result.instance;
  imports.setMemory(instance.exports.memory);
  const entry = instance.exports.main || instance.exports.__main_argc_argv;
  if (typeof entry !== 'function') throw new Error('guest has no main export');
  const rc = instance.exports.main ? entry() : entry(0, 0);
  const output = Buffer.concat(chunks).toString('utf8');
  imports.close();
  return { rc, output, exports: Object.keys(instance.exports) };
}
