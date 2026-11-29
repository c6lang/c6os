// Node harness for build/wasm-probe/uya/probe.wasm
// Provides env.uya_wasm_syscall as a wasm import: logs syscall nr + args,
// emulates SYS_write(1) by reading the payload from wasm memory, and prints
// the sentinel when the guest returns 0.
import { readFileSync } from 'node:fs';

const wasmPath = process.argv[2] || 'build/wasm-probe/uya/probe.wasm';
const bytes = readFileSync(wasmPath);

// Confirm wasm magic in the harness itself (0x00 0x61 0x73 0x6d).
if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    console.error('not a wasm module: bad magic');
    process.exit(1);
}

let memory = null;
const syscalls = [];

function decodeCStr(ptr) {
    if (memory === null || ptr === 0) return '';
    const u8 = new Uint8Array(memory.buffer);
    let end = ptr;
    while (end < u8.length && u8[end] !== 0 && end - ptr < 4096) end++;
    return new TextDecoder().decode(u8.subarray(ptr, end));
}

const imports = {
    env: {
        uya_wasm_syscall(nr, a1, a2, a3, a4, a5, a6) {
            const dec = (v) => Number(BigInt.asIntN(32, BigInt(v)));
            const n = dec(nr);
            const args = [a1, a2, a3, a4, a5, a6].map(dec);
            syscalls.push({ nr: n, args });
            if (n === 1) { // SYS_write
                const fd = args[0], ptr = args[1], len = args[2];
                const u8 = new Uint8Array(memory.buffer);
                const payload = new TextDecoder().decode(u8.subarray(ptr, ptr + len));
                process.stdout.write(payload);
                console.log(`syscall: nr=${n} fd=${fd} ptr=${ptr} len=${len} payload="${payload.trimEnd()}"`);
                return BigInt(len);
            }
            console.log(`syscall: nr=${n} args=${JSON.stringify(args)}`);
            return -38n; // -ENOSYS
        },
        // WASI-ish stubs in case generated C calls any libc helpers.
        // (Minimal probe does not need them.)
    },
};

WebAssembly.instantiate(bytes, imports).then(({ instance }) => {
    memory = instance.exports.memory || null;
    const exp = Object.keys(instance.exports);
    console.log('exports: ' + exp.join(','));
    const main = instance.exports.main || instance.exports._main || instance.exports.__main_argc_argv;
    if (typeof main !== 'function') {
        console.log('no main export');
        process.exit(1);
    }
    let rc = main(0, 0);
    if (typeof rc === 'bigint') rc = Number(rc);
    console.log(`guest main exit=${rc}`);
    console.log(`syscalls observed=${syscalls.length}`);
    if (rc === 0 && syscalls.some(s => s.nr === 1)) {
        console.log('wasm-uya-syscall-ok');
    } else {
        console.log('wasm-uya-syscall-FAIL');
        process.exit(1);
    }
}).catch((err) => {
    console.error(err);
    process.exit(1);
});
