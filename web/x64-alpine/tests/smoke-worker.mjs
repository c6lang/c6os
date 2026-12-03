/*
 * smoke-worker.mjs — Node worker thread for the /c6os/-staged page smoke.
 *
 * The worker imports the modules from the staged `web/dist/web/` tree (not
 * from the source directory), so the test proves the exact files that would
 * be deployed.  It is a thin shell: adapter.mjs + tty-host.mjs + vfs.mjs are
 * the same modules worker.js uses in the browser.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const load = (name) => import(pathToFileURL(path.join(workerData.modulesDir, name)).href);
const { createRuntime } = await load('adapter.mjs');
const { ImageFs } = await load('vfs.mjs');
const { SabTty } = await load('tty-host.mjs');

const tty = new SabTty(workerData.sab, { log: () => {} });
const manifest = JSON.parse(fs.readFileSync(path.join(workerData.imageDir, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(workerData.imageDir, manifest.blob || 'image.bin'));
const image = { manifest, blob, fs: new ImageFs(manifest, blob) };

const rt = await createRuntime({
	c6osWasm: fs.readFileSync(workerData.c6osPath),
	guestWasm: fs.readFileSync(workerData.guestPath),
	agentWasm: fs.readFileSync(workerData.agentPath),
	image,
	fs: image.fs,
	tty,
	log: () => {},
});
parentPort.postMessage({
	type: 'ready',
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
