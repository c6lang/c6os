'use strict';
// Generic node harness for the wasm-probe artifacts.
//   node run_wasm.js <file.wasm>
// Prints machine-readable facts so run.sh can assert them.
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('usage: node run_wasm.js <file.wasm>');
  process.exit(2);
}
const bytes = fs.readFileSync(file);
console.log('magic=' + bytes.subarray(0, 4).toString('hex'));

let instance;
const calls = [];
const imports = {
  env: {
    // clang lowers @llvm.memset.p0.i64 to an env.memset import on wasm32.
    memset: (p, c, n) => {
      const mem = new Uint8Array(instance.exports.memory.buffer);
      mem.fill(c & 0xff, p, p + n);
      return p;
    },
    // installed c6 prefixes C extern declarations with "c6_" and types them i64.
    c6_log_i32: (v) => { calls.push(Number(v)); return 0n; },
    // wasm-targeted c6 keeps the declared name and uses i32.
    log_i32: (v) => { calls.push(Number(v)); },
    __c6_th_join_all: () => 0n,
  },
};

WebAssembly.instantiate(bytes, imports).then(({ module, instance: inst }) => {
  instance = inst;
  console.log('exports=' + WebAssembly.Module.exports(module).map((e) => e.name).join(','));
  console.log('calls_after_instantiate=' + JSON.stringify(calls));
  const ret = instance.exports.main(0, 0);
  console.log('calls_after_main=' + JSON.stringify(calls));
  console.log('main_return=' + ret);
}).catch((err) => {
  console.error('ERR ' + err);
  process.exit(1);
});
