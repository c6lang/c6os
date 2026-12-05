/*
 * smoke-image-upload-worker.mjs — Node worker thread for the upload smoke.
 *
 * Mirrors what web/worker.js `boot()` does when it receives
 * `imageFirmwareBytes` (minus the browser fetch/Worker plumbing): sniff the
 * gzip magic, inflate with DecompressionStream, parse the container with the
 * shared `image-firmware.mjs`, build the ImageFs, then run the same lifted
 * Alpine guest through adapter.mjs + SabTty that the page uses.
 *
 * The parent drives it with the smoke-shell-agent pattern (SAB IN/OUT rings),
 * so the guest is the real interactive BusyBox ash reading from the uploaded
 * image's VFS.  Modules come from `modulesDir` (the staged web/dist/web tree
 * when --dist is used, otherwise the source tree).
 */
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const load = (name) => import(pathToFileURL(path.join(workerData.modulesDir, name)).href);
const { createRuntime } = await load('adapter.mjs');
const { ImageFs } = await load('vfs.mjs');
const { SabTty } = await load('tty-host.mjs');
const { parseFirmwareContainer } = await load('image-firmware.mjs');

const tty = new SabTty(workerData.sab, { log: () => {} });

const fileBytes = new Uint8Array(fs.readFileSync(workerData.firmwarePath));
const encoding = fileBytes.length >= 2 && fileBytes[0] === 0x1f && fileBytes[1] === 0x8b
	? 'gzip' : 'raw';
let container = fileBytes;
if (encoding === 'gzip') {
	const stream = new Blob([fileBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	container = new Uint8Array(await new Response(stream).arrayBuffer());
}
const { manifest, blob, meta } = parseFirmwareContainer(container);
const image = { manifest, blob, fs: new ImageFs(manifest, blob) };

const rt = await createRuntime({
	c6osWasm: fs.readFileSync(workerData.c6osPath),
	guestWasm: fs.readFileSync(workerData.guestPath),
	image,
	fs: image.fs,
	tty,
	log: () => {},
});
parentPort.postMessage({
	type: 'ready',
	image: {
		source: 'upload',
		format: manifest.format,
		entries: meta.entries,
		blobBytes: meta.blobBytes,
		writable: manifest.writable,
	},
	encoding,
	fileBytes: fileBytes.length,
	containerBytes: container.length,
	envImports: rt.envImports,
	kernelMemory: rt.kernelMemory.buffer.byteLength,
	guestMemory: rt.guestMemory.buffer.byteLength,
});
try {
	const result = rt.run();
	parentPort.postMessage({
		type: 'exit',
		rc: result.exitCode,
		exitNr: result.exitNr,
		returned: result.returned,
		stats: rt.stats(),
	});
} catch (err) {
	parentPort.postMessage({
		type: 'error',
		error: String((err && err.stack) || err),
		stats: rt.stats(),
	});
}
