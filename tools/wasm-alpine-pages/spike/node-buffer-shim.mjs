/*
 * node:buffer shim for @jsonjoy.com/fs-node-builtins/lib/buffer.
 * The `buffer` npm polyfill is the same class memfs already links against;
 * re-exporting enables both `require("node:buffer").Buffer` (CJS getter style)
 * and `import { Buffer } from ...` (ESM style).
 */
import bufferPkg from 'buffer';

export const Buffer = bufferPkg.Buffer;
export const SlowBuffer = bufferPkg.SlowBuffer;
export const INSPECT_MAX_BYTES = bufferPkg.INSPECT_MAX_BYTES;
export const kMaxLength = bufferPkg.kMaxLength;
export const constants = bufferPkg.constants;
export default bufferPkg;
