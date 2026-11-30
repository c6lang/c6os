/*
 * Install the browser polyfills as Worker globals BEFORE memfs is evaluated.
 *
 * memfs/@jsonjoy probe `globalThis.process` at module scope, and some of its
 * transitive code uses the free `process`/`Buffer` identifiers (esbuild
 * --inject covers those).  This module is imported first by entry-worker.mjs,
 * so ESM depth-first evaluation guarantees the globals exist before the
 * wasm-linux host and memfs modules run.
 *
 * This is still a browser Worker: globalThis is a DedicatedWorkerGlobalScope,
 * not Node's global object.
 */
import { Buffer } from 'buffer';
import { processShim } from './process-shim.mjs';

if (typeof globalThis !== 'undefined') {
	if (!globalThis.Buffer) globalThis.Buffer = Buffer;
	globalThis.process = processShim;
}
