#!/usr/bin/env node
/*
 * Run one wasm32-linux guest under tools/wasm-linux/linux-host.mjs and return
 * its exit status.  Arguments: <module.wasm> '<json options>'.  JSON options
 * mirror runWasm's options (`root`, `argv`, `env`, `cwd`, `hostExec`, ...).
 * Keeping this as a child process makes stdout/stderr capture exact: the host
 * writes guest fds 1/2 with fs.writeSync, which cannot be intercepted by
 * overriding process.stdout.write in the caller.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWasm } from '../wasm-linux/linux-host.mjs';

const [, , wasmArg, jsonArg] = process.argv;
if (!wasmArg || !jsonArg) {
	console.error('usage: node guest-run.mjs <module.wasm> <json-options>');
	process.exit(2);
}

const wasm = path.resolve(process.cwd(), wasmArg);
let options;
try {
	options = JSON.parse(jsonArg);
} catch (err) {
	console.error(`guest-run: invalid JSON options: ${err.message}`);
	process.exit(2);
}

try {
	process.exitCode = runWasm(wasm, { verbose: false, ...options });
} catch (err) {
	if (err?.name === 'GuestExit') process.exitCode = err.code;
	else throw err;
}
