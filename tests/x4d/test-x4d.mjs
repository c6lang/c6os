import fs from 'node:fs';
import { createRuntime } from '../../web/x64-alpine/web/adapter.mjs';
import { loadImage, MemoryTty } from './node-host.mjs';

const HERE = new URL('.', import.meta.url).pathname;
const c6osWasm = fs.readFileSync(HERE + '../../web/x64-alpine/c6os/build/wasm-load/c6os.wasm');
const guestWasm = fs.readFileSync(process.env.GUEST || HERE + '../../web/x64-alpine/build/busybox-sh-uya.wasm');
const img = loadImage(HERE + '../../web/x64-alpine/image');
const tty = new MemoryTty({ input: process.env.INPUT || '', echo: true });
const x4dLog = [];
const rt = await createRuntime({
  c6osWasm, guestWasm, tty, fs: img.fs,
  argv: JSON.parse(process.env.ARGV || '["busybox","sh","-c","echo hi; ls /; exit"]'),
  envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
  log: (line) => {
    const s = String(line);
    if (s.startsWith('[x4d]')) { x4dLog.push(s); console.log('X4D_LOG=' + s); }
  },
});
console.log('guestMemory=' + rt.guestMemory.buffer.byteLength + ' imports=' + rt.envImports);
let result;
try {
  result = rt.run();
  console.log('RUN=' + JSON.stringify(result));
} catch (e) {
  console.log('ERROR=' + (e && e.stack || e));
  result = { error: String(e) };
}
console.log('OUTPUT_START');
process.stdout.write(tty.output());
console.log('\nOUTPUT_END');
const stats = rt.stats();
console.log('STATS=' + JSON.stringify(stats, null, 2));
const parent = stats.processes.find((p) => p.pid === 1);
const child = stats.processes.find((p) => p.pid === 2);
const wait4 = x4dLog.find((l) => l.includes('wait4'));
const wait4Match = wait4 && wait4.match(/status=(\d+)/);
const evidence = {
  forkCount: stats.forkCount,
  execCount: stats.execCount,
  parentPid: parent ? parent.pid : null,
  childPid: child ? child.pid : null,
  childPpid: child ? child.ppid : null,
  wait4Status: wait4Match ? Number(wait4Match[1]) : null,
};
console.log('X4D_EVIDENCE=' + JSON.stringify(evidence));
if (result && typeof result === 'object' && result.error) {
  process.exitCode = 1;
} else if (process.env.X4D_ALLOW_NO_FORK !== '1') {
  const ok = evidence.forkCount === 1 && evidence.execCount === 1 &&
    evidence.parentPid === 1 && evidence.childPid === 2 && evidence.childPpid === 1 &&
    evidence.wait4Status === 0 && !!wait4;
  if (!ok) {
    console.error('FAIL: X4d evidence mismatch');
    process.exitCode = 1;
  } else {
    console.log('PASS: X4d real process model');
  }
}
