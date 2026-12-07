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
const { parseFirmwareContainerAny } = await load('image-firmware.mjs');

const tty = new SabTty(workerData.sab, { log: () => {} });

const fileBytes = new Uint8Array(fs.readFileSync(workerData.firmwarePath));
const encoding = fileBytes.length >= 2 && fileBytes[0] === 0x1f && fileBytes[1] === 0x8b
	? 'gzip' : 'raw';
let container = fileBytes;
if (encoding === 'gzip') {
	const stream = new Blob([fileBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	container = new Uint8Array(await new Response(stream).arrayBuffer());
}
/* The Worker path accepts both container versions (see web/worker.js
 * `loadUploadedFirmware`): `/1` is the rootfs alone, `/2` is the same rootfs
 * plus a `modules[]` table whose bytes the adapter's module store resolves. */
const parsed = parseFirmwareContainerAny(container);
const { manifest, blob, meta } = parsed;
const image = { manifest, blob, fs: new ImageFs(manifest, blob) };

const rt = await createRuntime({
	c6osWasm: fs.readFileSync(workerData.c6osPath),
	guestWasm: fs.readFileSync(workerData.guestPath),
	image,
	fs: image.fs,
	/* Exactly the option web/worker.js passes for a `/2` firmware: without it
	 * the adapter has no installed-module store at all. */
	modules: parsed.modules ? { manifest, modules: parsed.modules } : null,
	tty,
	log: () => {},
});

/* Report what the adapter's store made of the firmware's modules[] table, so
 * the parent can assert path/soname resolution without a second parser. */
const moduleChecks = [];
if (parsed.modules) {
	for (const row of manifest.modules) {
		for (const key of [row.path, row.soname]) {
			if (!key) continue;
			try {
				const { entry, bytes } = rt.moduleStore.lookup(key);
				moduleChecks.push({
					key, path: entry.path, kind: entry.kind, bytes: bytes.length,
				});
			} catch (err) {
				moduleChecks.push({
					key, error: String(err.code || err.name || 'Error'),
					message: String(err.message || err),
				});
			}
		}
	}
	try {
		rt.moduleStore.lookup('/lib/not-installed.so.9');
		moduleChecks.push({ key: '/lib/not-installed.so.9', error: 'no error thrown' });
	} catch (err) {
		moduleChecks.push({
			key: '/lib/not-installed.so.9',
			error: String(err.code || err.name || 'Error'),
			name: String(err.name || ''),
			message: String(err.message || err),
		});
	}
}
parentPort.postMessage({
	type: 'ready',
	image: {
		source: 'upload',
		format: manifest.format,
		entries: meta.entries,
		blobBytes: meta.blobBytes,
		writable: manifest.writable,
	},
	modules: parsed.modules ? moduleChecks : null,
	moduleStoreEntries: rt.moduleStore ? rt.moduleStore.entries.length : 0,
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
