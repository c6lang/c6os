/* esbuild --inject shim: replace the free `process` identifier. */
import { processShim } from './process-shim.mjs';

export const process = processShim;
