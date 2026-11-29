// Node harness for build/wasm-probe/uya-full/agent.wasm.
//
// Goal: confirm magic + export table, call the exported entry point, and stop
// at the FIRST syscall (printing its number).  Running the whole agent is out
// of scope: it needs API keys, filesystem and a network stack.
import { readFileSync } from 'node:fs';

const wasmPath = process.argv[2] || 'build/wasm-probe/uya-full/agent.wasm';
const bytes = readFileSync(wasmPath);
const magic = bytes.subarray(0, 8);
console.log('wasm magic: ' + [...magic].map(b => b.toString(16).padStart(2, '0')).join(' '));
if (magic[0] !== 0 || magic[1] !== 0x61 || magic[2] !== 0x73 || magic[3] !== 0x6d) {
    console.error('not a wasm module: bad magic');
    process.exit(1);
}

// Minimal wasm binary reader: map each imported function name to its result
// valtype so generic env stubs return the right JS type (BigInt for i64).
function uleb(buf, at) {
    let n = 0, shift = 0, byte;
    do { byte = buf[at.pos++]; n |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
    return n;
}
function name(buf, at) {
    const len = uleb(buf, at);
    const s = Buffer.from(buf.subarray(at.pos, at.pos + len)).toString('utf8');
    at.pos += len;
    return s;
}
function importResults(buf) {
    const at = { pos: 8 };
    const types = [];
    const result = new Map();
    while (at.pos < buf.length) {
        const id = buf[at.pos++];
        const size = uleb(buf, at);
        const end = at.pos + size;
        if (id === 1) {
            const count = uleb(buf, at);
            for (let i = 0; i < count; i++) {
                if (buf[at.pos++] !== 0x60) break;
                const np = uleb(buf, at); at.pos += np;
                const nr = uleb(buf, at);
                types.push(nr > 0 ? buf[at.pos] : 0x7f);
                if (nr > 0) at.pos += nr;
            }
        } else if (id === 2) {
            const count = uleb(buf, at);
            for (let i = 0; i < count; i++) {
                const mod = name(buf, at);
                const field = name(buf, at);
                const kind = buf[at.pos++];
                let tidx = 0;
                if (kind === 0) tidx = uleb(buf, at);
                else if (kind === 1) { at.pos++; const fl = uleb(buf, at); at.pos += fl; }
                else if (kind === 2) { at.pos += 2; }
                else if (kind === 3) { at.pos += 2; }
                if (kind === 0) result.set(`${mod}.${field}`, types[tidx] || 0x7f);
            }
        }
        at.pos = end;
    }
    return result;
}

const results = importResults(bytes);
class FirstSyscall extends Error {}

let memory = null;
let syscallCount = 0;
const env = {};
for (const [key, vt] of results) {
    const dot = key.indexOf('.');
    const mod = key.slice(0, dot), field = key.slice(dot + 1);
    const ret = vt === 0x7e ? 0n : 0;
    env[field] = (...args) => {
        if (field === 'uya_wasm_syscall') {
            const dec = v => Number(BigInt.asIntN(32, BigInt(v)));
            const nr = dec(args[0]);
            const a = args.slice(1, 7).map(dec);
            syscallCount++;
            console.log(`first-syscall: nr=${nr} args=[${a.join(',')}]`);
            throw new FirstSyscall();
        }
        if (syscallCount < 8) console.log(`extern: ${field}(${args.length} args) -> 0`);
        return ret;
    };
}
// Ensure the shim's funnel import exists even if the binary reader missed it.
if (!env.uya_wasm_syscall) {
    env.uya_wasm_syscall = (...args) => {
        syscallCount++;
        console.log(`first-syscall: nr=${Number(BigInt.asIntN(32, BigInt(args[0])))}`);
        throw new FirstSyscall();
    };
}

WebAssembly.instantiate(bytes, { env }).then(({ instance }) => {
    memory = instance.exports.memory || null;
    const exp = Object.keys(instance.exports);
    console.log('exports(' + exp.length + '): ' + exp.slice(0, 40).join(',') +
                (exp.length > 40 ? ',...' : ''));
    const main = instance.exports.main || instance.exports.__main_argc_argv ||
                 instance.exports._main;
    if (typeof main !== 'function') {
        console.log('wasm-uya-full-no-entry');
        process.exit(1);
    }
    console.log('entry: ' + (instance.exports.main ? 'main' : '__main_argc_argv'));
    try {
        const rc = instance.exports.main ? main() : main(0, 0);
        console.log(`guest main returned=${rc}`);
        console.log('wasm-uya-full-no-syscall');
        process.exit(1);
    } catch (e) {
        if (e instanceof FirstSyscall) {
            console.log('syscalls observed=' + syscallCount);
            console.log('wasm-uya-full-ok');
            return;
        }
        console.error('guest trapped: ' + (e && e.message ? e.message : e));
        process.exit(1);
    }
}).catch(e => {
    // A static initialiser can reach a syscall before main() is exported.
    if (e instanceof FirstSyscall) {
        console.log('syscalls observed=' + syscallCount);
        console.log('wasm-uya-full-ok');
        return;
    }
    console.error('instantiate failed: ' + (e && e.message ? e : e));
    process.exit(1);
});
