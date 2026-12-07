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
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const PACKER = path.join(REPO, 'tools', 'x64-docker-image.mjs');
const WEB = path.join(REPO, 'web', 'x64-alpine', 'web');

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

/** The fake installed module a `/2` upload carries: one `.c6wasm` blob shared
 * by two rows (a program and a DSO that aliases its bytes), with a real
 * soname so the store can be resolved both ways.  The bytes are deliberately
 * not a valid wasm module: this fixture proves the container/format plumbing,
 * not the loader, and the guest never dlopens them. */
export const FIXTURE_MODULE_PATH = '/lib/c6os/libc.musl-x86_64.so.1.c6wasm';
export const FIXTURE_MODULE_SONAME = 'libc.musl-x86_64.so.1';
export const FIXTURE_MODULE_BYTES = new Uint8Array(
	Array.from({ length: 96 }, (_, i) => (i * 7 + 3) & 0xff));

/** One `modules[]` row for `FIXTURE_MODULE_BYTES`: the entry document the
 * installer writes, plus the container window (`offset`/`bytes`). */
function fixtureModuleRows(sha256) {
	const bytes = FIXTURE_MODULE_BYTES.length;
	return [
		{
			path: '/bin/busybox', kind: 'image', soname: null, needed: [],
			module: '/bin/busybox', sha256, elfSha256: sha256,
			offset: 0, bytes,
		},
		{
			path: FIXTURE_MODULE_PATH, kind: 'dso', soname: FIXTURE_MODULE_SONAME,
			needed: ['libc.musl-x86_64.so.1'],
			module: FIXTURE_MODULE_PATH, sha256, elfSha256: sha256,
			offset: 0, bytes,
		},
	];
}

/**
 * Build a `c6os-x64-alpine-image/2` `.c6img.gz` around the same tiny rootfs as
 * `buildTinyFirmware()`, adding the fixture module table.
 *
 * The `/1` half is produced by the real packer and then re-serialized through
 * the shared `serializeFirmwareContainerV2()`, so the entries and blob are
 * byte-identical to the `/1` upload fixture and only `format`/`modules[]`
 * change.  This is the file the page's upload box receives for a dynamic
 * image.
 *
 * @returns {Promise<{dir:string, rootfs:string, path:string, bytes:Uint8Array,
 *   summary:object|null, v1Path:string, v1Container:Uint8Array,
 *   cleanup:() => Promise<void>}>}
 */
export async function buildTinyFirmwareV2(options = {}) {
	const v1 = await buildTinyFirmware(options);
	const modulesDir = options.modulesDir || WEB;
	const { parseFirmwareContainer, serializeFirmwareContainerV2, FIRMWARE_FORMAT_V2 } =
		await import(pathToFileURL(path.join(modulesDir, 'image-firmware.mjs')).href);
	try {
		const v1Container = new Uint8Array(gunzipSync(v1.bytes));
		const parsed = parseFirmwareContainer(v1Container);
		const manifest = {
			...parsed.manifest,
			format: FIRMWARE_FORMAT_V2,
			modules: fixtureModuleRows(
				createHash('sha256').update(FIXTURE_MODULE_BYTES).digest('hex')),
		};
		const container = serializeFirmwareContainerV2(
			manifest, parsed.blob, FIXTURE_MODULE_BYTES);
		const out = path.join(v1.dir, 'tiny-v2.c6img.gz');
		await fsp.writeFile(out, gzipSync(container, { level: 9 }));
		return {
			...v1,
			path: out,
			bytes: new Uint8Array(await fsp.readFile(out)),
			v1Path: v1.path,
			v1Container,
			summary: {
				...(v1.summary || {}),
				format: FIRMWARE_FORMAT_V2,
				modules: manifest.modules.length,
				modulesBytes: FIXTURE_MODULE_BYTES.length,
			},
		};
	} catch (err) {
		await v1.cleanup();
		throw err;
	}
}
