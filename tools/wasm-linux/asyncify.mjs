#!/usr/bin/env node
/*
 * Add the Asyncify pass to a wasm32-linux guest that imports `linux.fork`.
 *
 * Usage:
 *   node tools/wasm-linux/asyncify.mjs <in.wasm> <out.wasm>
 *
 * Why this pass is required: Asyncify can only suspend at imports it was
 * built to instrument.  A normal syscall import (`linux.syscall`) cannot be
 * turned into a suspension point afterwards, so fork uses a separate async
 * import (`linux.fork`) and binaryen is told to instrument exactly that
 * import.  The resulting module exports asyncify_start_unwind /
 * asyncify_stop_unwind / asyncify_start_rewind / asyncify_stop_rewind /
 * asyncify_get_state; tools/wasm-linux/linux-host.mjs uses them to fork.
 *
 * Compile the input with `-Wl,--export=__stack_pointer` so the host can
 * restore the guest stack pointer together with its linear-memory snapshot.
 * WASM_OPT can override the binaryen executable (default `wasm-opt`, v120).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , input, output, ...extra] = process.argv;
if (!input || !output) {
	console.error('usage: node asyncify.mjs <in.wasm> <out.wasm> [wasm-opt flags...]');
	process.exit(2);
}

const wasmOpt = process.env.WASM_OPT || 'wasm-opt';
const args = [
	input,
	'--asyncify',
	'--pass-arg=asyncify-imports@linux.fork',
	...extra,
	'-o',
	output,
];
const res = spawnSync(wasmOpt, args, { stdio: 'inherit' });
if (res.error) {
	console.error(`asyncify: cannot run ${wasmOpt}: ${res.error.message}`);
	process.exit(1);
}
if (res.status !== 0) {
	console.error(`asyncify: ${wasmOpt} exited with ${res.status ?? 'signal'}`);
	process.exit(res.status || 1);
}
console.error(`asyncify: ${path.basename(input)} -> ${path.basename(output)} (${wasmOpt})`);
