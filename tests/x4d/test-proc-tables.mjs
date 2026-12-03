/* X4d evidence: c6os per-process fd table and signal-mask rows are real
 * kernel state, not adapter bookkeeping.  This probes the exported kernel
 * hooks directly after creating the same runtime the shell uses.
 *
 *   node test-proc-tables.mjs
 */
import fs from 'node:fs';
import { createRuntime } from '../../web/x64-alpine/web/adapter.mjs';
import { loadImage, MemoryTty } from './node-host.mjs';

const HERE = new URL('.', import.meta.url).pathname;
const c6osWasm = fs.readFileSync(HERE + '../../web/x64-alpine/c6os/build/wasm-load/c6os.wasm');
const guestWasm = fs.readFileSync(HERE + '../../web/x64-alpine/build/busybox-sh-uya.wasm');
const img = loadImage(HERE + '../../web/x64-alpine/image');
const rt = await createRuntime({
	c6osWasm, guestWasm, tty: new MemoryTty({ input: '', echo: false }),
	fs: img.fs, argv: ['busybox', 'sh'], envp: ['PATH=/bin:/sbin:/usr/bin:/usr/sbin'],
});
const k = rt.kernel.exports;
const kernelMem = new Uint8Array(rt.kernelMemory.buffer);

function fail(msg) { throw new Error(msg); }
function eq(actual, expected, what) {
	if (actual !== expected) fail(`${what}: expected ${expected}, got ${actual}`);
}

/* Slot 0 is the initial shell; wasm_proc_clone(0, 1) is the fd-table half of
 * fork(2) in c6os (the adapter calls it through the kernel). */
eq(Number(k.wasm_proc_fd_count(0)), 3, 'initial fd count');
eq(Number(k.wasm_proc_clone(0, 1)), 0, 'wasm_proc_clone');
eq(Number(k.wasm_proc_fd_count(0)), 3, 'parent fd count after clone');
eq(Number(k.wasm_proc_fd_count(1)), 3, 'child fd count after clone');

/* linux_syscall(rt_sigprocmask, SIG_SETMASK, set, old, 8) on slot 0.
 * SIG_SETMASK exercises the same per-process `sig_blocked` register that
 * SIG_BLOCK/SIG_UNBLOCK update; the readback below proves the syscall
 * actually wrote kernel state. */
const SIGUSR1 = 10;
const bit = 1n << BigInt(SIGUSR1 - 1);
const setPtr = 0x180000; /* c6os SCRATCH, inside its 2 MiB memory */
const oldPtr = 0x180100;
const view = new DataView(rt.kernelMemory.buffer);
view.setBigUint64(setPtr, bit, true);
view.setBigUint64(oldPtr, 0n, true);
k.wasm_proc_select(0);
const rc = Number(BigInt.asIntN(64, k.linux_syscall(14n, 2n, BigInt(setPtr), BigInt(oldPtr), 8n, 0n, 0n)));
eq(rc, 0, 'rt_sigprocmask(SIG_SETMASK)');
eq(BigInt.asUintN(64, view.getBigUint64(oldPtr, true)), 0n, 'old mask before set');
const parentMask = BigInt.asUintN(64, k.wasm_proc_sig_mask(0));
const childMask = BigInt.asUintN(64, k.wasm_proc_sig_mask(1));
eq(parentMask, bit, 'slot 0 blocked mask');
eq(childMask, 0n, 'slot 1 blocked mask stays isolated');
const rc2 = Number(BigInt.asIntN(64, k.linux_syscall(14n, 2n, BigInt(setPtr), BigInt(oldPtr), 8n, 0n, 0n)));
eq(rc2, 0, 'rt_sigprocmask second set');
eq(BigInt.asUintN(64, view.getBigUint64(oldPtr, true)), bit, 'old mask readback');

console.log(JSON.stringify({
	ok: true,
	fd: { parent: Number(k.wasm_proc_fd_count(0)), child: Number(k.wasm_proc_fd_count(1)) },
	signal: { parent: '0x' + parentMask.toString(16), child: '0x' + childMask.toString(16) },
	syscallRc: rc,
}, null, 2));
