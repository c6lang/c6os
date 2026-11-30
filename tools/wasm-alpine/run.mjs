#!/usr/bin/env node
/*
 * Repository entry point for the BusyBox wasm32-wasip1 shell.
 *
 * The Node WASI host + pipe bridge implementation lives in bin/cli.js, adapted
 * from breeze833/busybox-wasi (GPL-2.0-only; see LICENSE.busybox-wasi).
 *
 * Examples:
 *   node tools/wasm-alpine/run.mjs echo hi
 *   node tools/wasm-alpine/run.mjs sh -c 'echo hi | grep hi'
 *   node tools/wasm-alpine/run.mjs sh -c 'printf "b\na\n" | sort'
 */

import './bin/cli.js';