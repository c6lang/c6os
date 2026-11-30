/* esbuild --inject shim: replace the free `Buffer` identifier with the
 * browser `buffer` npm polyfill (installed under /tmp, not the repo). */
export { Buffer } from 'buffer';
