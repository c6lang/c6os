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
const { createRuntime, loadWasmAsset } = await load('adapter.mjs');
const { ImageFs } = await load('vfs.mjs');
const { SabTty } = await load('tty-host.mjs');

const tty = new SabTty(workerData.sab, { log: () => {} });
const manifest = JSON.parse(fs.readFileSync(path.join(workerData.imageDir, 'manifest.json'), 'utf8'));
const blob = fs.readFileSync(path.join(workerData.imageDir, manifest.blob || 'image.bin'));
const image = { manifest, blob, fs: new ImageFs(manifest, blob) };

/* Node mirrors the browser Worker: prefer the gzip asset, fall back to the
 * raw .wasm only if one is actually present.  The shipped page is gz-only (the
 * raw 115.7 MB module exceeds GitHub's 100 MB limit), so agentPath is normally
 * absent and the gz must inflate on its own. */
const agentAsset = await loadWasmAsset({
	gzBytes: workerData.agentGzPath && fs.existsSync(workerData.agentGzPath)
		? fs.readFileSync(workerData.agentGzPath) : null,
	bytes: workerData.agentPath && fs.existsSync(workerData.agentPath)
		? fs.readFileSync(workerData.agentPath) : null,
}, 'uya-agent-tui');

/* `envp` is the guest's *whole* environment vector (same slot worker.js
 * fills in the browser): createRuntime appends its PATH/ENV defaults to
 * whatever the test passes and never reads this process's own environment,
 * so a caller can rename/point the guest at a fake endpoint without a host
 * variable leaking in.  Undefined keeps the old default-only vector. */
const rt = await createRuntime({
	envp: workerData.envp,
	c6osWasm: fs.readFileSync(workerData.c6osPath),
	guestWasm: fs.readFileSync(workerData.guestPath),
	agentWasm: agentAsset.bytes,
	agentWasmEncoding: agentAsset.encoding,
	agentWasmTransferBytes: agentAsset.transferBytes,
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
	agentEncoding: agentAsset.encoding,
	agentTransferBytes: agentAsset.transferBytes,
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
