/*
 * image-upload-fixture.mjs — build one tiny `.c6img.gz` for the upload tests.
 *
 * The fixture is produced by the real packer (`tools/x64-docker-image.mjs
 * --rootfs <dir>`), not hand-written, so the node and Chromium upload tests
 * exercise exactly the container the user would download from the docs.  The
 * rootfs carries one marker file `/UPLOADED` (whose content the guest `cat`s)
 * plus `/tmp` and `/etc/passwd`; it is deliberately too small to be mistaken
 * for the fetched Alpine image.
 *
 * No docker call is involved: `--rootfs` only walks the directory.
 */
import { spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const PACKER = path.join(REPO, 'tools', 'x64-docker-image.mjs');

/** Marker file content the guest reads back with `cat /UPLOADED`. */
export const UPLOAD_MARKER = 'uploaded-image-marker\n';

/**
 * Pack a tiny rootfs into a `.c6img.gz`.
 *
 * @param {{marker?:string}} [options]
 * @returns {Promise<{dir:string, rootfs:string, path:string, bytes:Uint8Array,
 *   summary:object|null, cleanup:() => Promise<void>}>} `bytes` is the gzipped
 *   file exactly as an upload would carry it.
 */
export async function buildTinyFirmware(options = {}) {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'c6os-image-upload-'));
	const cleanup = async () => {
		await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
	};
	try {
		const rootfs = path.join(dir, 'rootfs');
		await fsp.mkdir(path.join(rootfs, 'tmp'), { recursive: true });
		await fsp.mkdir(path.join(rootfs, 'etc'), { recursive: true });
		await fsp.writeFile(path.join(rootfs, 'UPLOADED'),
			options.marker === undefined ? UPLOAD_MARKER : String(options.marker));
		/* Only present so a shell/tool that looks for a passwd entry finds one;
		 * the guest has no /bin/busybox here on purpose (the applets are built
		 * into the lifted wasm, so the marker file is all this image needs). */
		await fsp.writeFile(path.join(rootfs, 'etc', 'passwd'),
			'root:x:0:0:root:/root:/bin/sh\n');
		const out = path.join(dir, 'tiny.c6img.gz');
		const res = spawnSync(process.execPath, [
			PACKER, '--rootfs', rootfs, '--out', out, '--json',
		], { cwd: REPO, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
		if (res.status !== 0) {
			throw new Error('packer failed (' + res.status + '):\n' +
				String(res.stdout || '').slice(-2000) + '\n' +
				String(res.stderr || '').slice(-2000));
		}
		let summary = null;
		try {
			summary = JSON.parse(String(res.stdout || '').trim());
		} catch { /* --json also prints a human line in some builds */ }
		const bytes = new Uint8Array(await fsp.readFile(out));
		return { dir, rootfs, path: out, bytes, summary, cleanup };
	} catch (err) {
		await cleanup();
		throw err;
	}
}
