// P4a self-contained acceptance: local mock HTTP gateway + minimal wasm guest
// performing connect/send/poll/recv through the JS syscall shim.
// The gateway runs in its own thread: while the guest blocks in poll(), the
// main thread cannot service libuv callbacks.
import { Worker } from 'node:worker_threads';
import { makeImports, SYS } from './imports.mjs';
import { runGuest } from './runner.mjs';

const wasmPath = process.argv[2] || 'build/wasm-host/net_roundtrip.wasm';
const SESSION = 'p4a-session-42';

function shimSelfTest() {
  const mem = { buffer: new ArrayBuffer(65536) };
  const imports = makeImports({ memory: mem });
  const sc = imports.env.uya_wasm_syscall;
  const dv = new DataView(mem.buffer);
  const read = sc(SYS.READ, 0, 1024, 16, 0, 0, 0);
  // pollfd for a non-socket fd: must NOT be reported ready.
  dv.setInt32(0, 99, true); dv.setInt16(4, 1, true); dv.setInt16(6, -1, true);
  const poll = sc(SYS.POLL, 0, 1, 0, 0, 0, 0);
  sc(SYS.CLOCK_GETTIME, 0, 256, 0, 0, 0, 0);
  const sec = dv.getBigInt64(256, true), nsec = dv.getBigInt64(264, true);
  sc(SYS.NANOSLEEP, 512, 640, 0, 0, 0, 0); // strict pointers; no traps
  const rem = dv.getBigInt64(640, true);
  imports.close();
  const ok = read === -11n && poll === 0n && sec > 0n && nsec >= 0n && rem === 0n;
  console.log('shim-selftest: read=' + read + ' (EAGAIN) poll-nonsocket=' + poll +
              ' clock=' + sec + '.' + nsec + ' nanosleep-rem=' + rem +
              (ok ? ' OK' : ' FAIL'));
  return ok;
}

const gatewaySource = `
const http = require('node:http');
const { parentPort } = require('node:worker_threads');
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    parentPort.postMessage({ kind: 'request', body: body, session: req.headers['x-opencode-session'] || '' });
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-echo-session': String(req.headers['x-opencode-session'] || ''),
    });
    res.end(JSON.stringify({
      ok: true,
      echo: 'MOCK-GATEWAY-ECHO: hi',
      session: String(req.headers['x-opencode-session'] || ''),
      path: req.url,
      body_len: body.length,
    }));
  });
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ port: server.address().port }));
`;
const gateway = new Worker(gatewaySource, { eval: true, type: 'commonjs' });
const port = await new Promise(resolve => {
  gateway.once('message', m => { if (m.port) resolve(m.port); });
});
gateway.on('message', m => {
  if (m.kind === 'request' && process.env.UYA_WASM_TRACE_SYSCALLS === '1') {
    console.error('[mock] got ' + JSON.stringify(m.body));
  }
});
console.log('mock-gateway: http://127.0.0.1:' + port + '/hi');

let ok = shimSelfTest();
try {
  const { rc, output } = await runGuest(wasmPath, {
    1: '127.0.0.1', 2: String(port), 3: '/hi', 4: SESSION,
    5: '', 6: '', 7: 0, 8: '127.0.0.1',
  }, { trace: process.env.UYA_WASM_NET_TRACE === '1' });
  console.log('guest-rc=' + rc);
  console.log('guest-output:');
  console.log(output.split('\n').map(l => '  ' + l).join('\n'));
  ok = ok && rc === 0 &&
       output.includes('HTTP/1.1 200') &&
       output.includes('MOCK-GATEWAY-ECHO: hi') &&
       output.includes('"session":"' + SESSION + '"') &&
       output.includes('x-echo-session: ' + SESSION);
} catch (e) {
  console.error('run failed: ' + (e && e.stack || e));
  ok = false;
}
await gateway.terminate();
console.log(ok ? 'PASS: wasm host net' : 'FAIL: wasm host net');
process.exitCode = ok ? 0 : 1;
