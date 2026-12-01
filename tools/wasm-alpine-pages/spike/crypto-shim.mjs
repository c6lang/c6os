/* node:crypto shim.  linux-host.mjs only uses crypto.randomBytes() for the
 * guest getrandom(278) syscall; Web Crypto fills the same bytes. */
import { Buffer } from 'buffer';

const MAX_GET_RANDOM_BYTES = 65536;

export function randomBytes(size) {
	size = size >>> 0;
	const bytes = new Uint8Array(size);
	const webCrypto = globalThis.crypto;
	if (!webCrypto || typeof webCrypto.getRandomValues !== 'function') {
		throw new Error('crypto.randomBytes: Web Crypto getRandomValues is unavailable');
	}
	for (let offset = 0; offset < size; offset += MAX_GET_RANDOM_BYTES) {
		webCrypto.getRandomValues(
			bytes.subarray(offset, Math.min(offset + MAX_GET_RANDOM_BYTES, size))
		);
	}
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export default { randomBytes };
