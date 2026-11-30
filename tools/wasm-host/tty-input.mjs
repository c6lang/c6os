// stdin reader worker for the Win32 console shim in run-agent.mjs (T1).
//
// The wasm TUI runs synchronously on the main thread: while the guest is inside
// c6os_run() the Node event loop cannot turn, so the terminal has to be read on
// another OS thread.  This worker is the ONLY reader of fd 0:
//
//   fs.readSync(0) -> SharedArrayBuffer ring -> Atomics.notify(TTY_SEQ)
//   main thread uya_win_read -> Atomics.wait(TTY_SEQ, ...) -> copy to agent memory
//
// SharedArrayBuffer layout (see run-agent.mjs, which imports the constants):
//   Int32 control words [0 .. TTY_CTRL_WORDS), then a TTY_RING_CAP byte ring.
// Monotonic TTY_WRITE/TTY_READ counters address the ring modulo TTY_RING_CAP, so
// no extra index wrap bookkeeping is needed.  The worker blocks on a full ring
// (TTY_SPACE_SEQ) until the main thread drains it, and the main thread waits on
// TTY_SEQ for new bytes or EOF.
//
// The module is imported by the main thread too (for the constants); the read
// loop only runs when this file is the worker entry point.
import fs from 'node:fs';
import { isMainThread, workerData } from 'node:worker_threads';

export const TTY_CTRL_WORDS = 16;
export const TTY_RING_CAP = 65536;
export const TTY_SEQ = 0;        // bumped + notified after bytes or EOF
export const TTY_WRITE = 1;      // total bytes produced (monotonic)
export const TTY_READ = 2;       // total bytes consumed (monotonic)
export const TTY_EOF = 3;        // 1: fd 0 returned EOF (or a fatal read error)
export const TTY_ERROR = 4;      // 1: a non-retryable read error was seen
export const TTY_SPACE_SEQ = 5;  // bumped + notified when the main thread drains
export const TTY_STOP = 6;       // 1: main thread asked the worker to exit

function publishEof(ctrl, error) {
  if (error) Atomics.store(ctrl, TTY_ERROR, 1);
  Atomics.store(ctrl, TTY_EOF, 1);
  Atomics.add(ctrl, TTY_SEQ, 1);
  Atomics.notify(ctrl, TTY_SEQ);
}

function run() {
  const { sab, trace } = workerData;
  const ctrl = new Int32Array(sab, 0, TTY_CTRL_WORDS);
  const ring = new Uint8Array(sab, TTY_CTRL_WORDS * 4, TTY_RING_CAP);
  const chunk = Buffer.alloc(8192);
  for (;;) {
    if (Atomics.load(ctrl, TTY_STOP) === 1) return;
    const w = Atomics.load(ctrl, TTY_WRITE);
    const r = Atomics.load(ctrl, TTY_READ);
    const space = TTY_RING_CAP - Math.min(w - r, TTY_RING_CAP);
    if (space <= 0) {
      // Ring full: wait for the guest to drain it (bounded, so a late notify
      // can never wedge the worker).
      const sp = Atomics.load(ctrl, TTY_SPACE_SEQ);
      Atomics.wait(ctrl, TTY_SPACE_SEQ, sp, 100);
      continue;
    }
    let n = 0;
    try {
      n = fs.readSync(0, chunk, 0, Math.min(space, chunk.length), null);
    } catch (e) {
      const code = e && e.code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') {
        // libuv puts a tty fd in non-blocking mode; with VMIN=1/VTIME=0 a raw
        // tty read returns EAGAIN only when there is nothing to read yet.
        const seq = Atomics.load(ctrl, TTY_SEQ);
        Atomics.wait(ctrl, TTY_SEQ, seq, 10);
        continue;
      }
      if (trace) fs.writeSync(2, '[tty-input] read error: ' + (code || e) + '\n');
      publishEof(ctrl, true);
      return;
    }
    if (!n) {
      publishEof(ctrl, false);
      return;
    }
    const off = w % TTY_RING_CAP;
    const first = Math.min(n, TTY_RING_CAP - off);
    ring.set(chunk.subarray(0, first), off);
    if (n > first) ring.set(chunk.subarray(first, n), 0);
    Atomics.store(ctrl, TTY_WRITE, w + n);
    Atomics.add(ctrl, TTY_SEQ, 1);
    Atomics.notify(ctrl, TTY_SEQ);
  }
}

if (!isMainThread && workerData && workerData.sab) run();