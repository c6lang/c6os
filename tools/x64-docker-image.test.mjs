#!/usr/bin/env node
/*
 * x64-docker-image.test.mjs — tests for the Docker/rootfs -> .c6img.gz packer
 * and the shared firmware container module.
 *
 * Run with:  node tools/x64-docker-image.test.mjs
 *
 * Covers
 *   1. image reference / registry URL normalization (accepted + rejected forms)
 *   2. rootfs mode -> .c6img.gz -> gunzip -> parseFirmwareContainer, asserting
 *      entries, modes, symlinks, offsets, blob bytes, source and writable list
 *   3. serialize/parse roundtrip of the same document
 *   4. strict rejection: magic, truncation, oversize manifest, bad offset,
 *      non-absolute paths, duplicate paths, missing root, blob length mismatch,
 *      trailing bytes, malformed JSON
 *   5. --image-tar mode
 *   6. docker offline mode: docker import a tiny rootfs, pack with --no-pull,
 *      assert the image's /bin/hello bytes (skips with a clear message when the
 *      docker daemon is not reachable)
 *
 * Anything the tests produce lives under /tmp/c6os-docker-pack/tests; nothing
 * is written into the repository.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import {
	FIRMWARE_FORMAT,
	FIRMWARE_HEADER_BYTES,
	FIRMWARE_MAGIC,
	FIRMWARE_WRITABLE,
	parseFirmwareContainer,
	serializeFirmwareContainer,
} from '../web/x64-alpine/web/image-firmware.mjs';
import { defaultOutPath, normalizeImageRef, packImage, parseBytes } from './x64-docker-image.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, 'x64-docker-image.mjs');
const WORK = '/tmp/c6os-docker-pack/tests';

let passed = 0;
let failed = 0;
let skipped = 0;

async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`PASS ${name}`);
	} catch (err) {
		failed++;
		console.log(`FAIL ${name}: ${err && err.message ? err.message : err}`);
		if (err && err.stack && process.env.VERBOSE) console.log(err.stack);
	}
}

function skip(name, why) {
	skipped++;
	console.log(`SKIP ${name}: ${why}`);
}

/* --------------------------------------------------------------- helpers -- */

function freshDir(name) {
	const dir = path.join(WORK, name);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function runTool(args) {
	const r = spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
	return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runToolOk(args) {
	const r = runTool(args);
	assert.equal(r.status, 0, `tool exited ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return r.stdout;
}

function toolJson(args) {
	const out = runToolOk([...args, '--json']);
	let summary;
	try {
		summary = JSON.parse(out);
	} catch (err) {
		throw new Error(`tool did not print JSON: ${err.message}\n${out}`);
	}
	assert.equal(summary.ok, true, `tool reported failure: ${out}`);
	return summary;
}

function writeFileWithMode(file, data, mode) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, data);
	fs.chmodSync(file, mode);
}

/** Fixture rootfs: dirs, 0755 file, 0644 file, symlink, zero-byte file. */
function makeRootfs(dir) {
	const root = freshDir(dir);
	fs.chmodSync(root, 0o755);
	for (const d of ['bin', 'etc', 'var', 'lib']) {
		fs.mkdirSync(path.join(root, d), { recursive: true });
		fs.chmodSync(path.join(root, d), 0o755);
	}
	writeFileWithMode(path.join(root, 'bin/hello'), '#!/bin/sh\necho hello from c6os\n', 0o755);
	writeFileWithMode(path.join(root, 'etc/passwd'), 'root:x:0:0:root:/root:/bin/sh\n', 0o644);
	writeFileWithMode(path.join(root, 'var/empty'), '', 0o644);
	fs.symlinkSync('../bin/hello', path.join(root, 'lib/link'));
	return root;
}

function entryByPath(manifest, p) {
	const e = manifest.entries.find((x) => x.path === p);
	assert.ok(e, `manifest has no entry for ${p} (paths: ${manifest.entries.map((x) => x.path).join(' ')})`);
	return e;
}

function fileBytes(manifest, blob, p) {
	const e = entryByPath(manifest, p);
	assert.equal(e.kind, 'file', `${p} is not a file`);
	return Buffer.from(blob.subarray(e.offset, e.offset + e.bytes));
}

function tinyManifest(blobLength, overrides = {}) {
	return {
		format: FIRMWARE_FORMAT,
		source: 'test://tiny',
		sourceSha256: '0123456789abcdef',
		generatedAt: '2026-01-01T00:00:00.000Z',
		blob: 'image.bin',
		blobBytes: blobLength,
		writable: [...FIRMWARE_WRITABLE],
		entries: [
			{ path: '/', kind: 'dir', mode: 0o755, mtimeMs: 1700000000000 },
			{ path: '/a', kind: 'file', mode: 0o644, size: blobLength, mtimeMs: 1700000000000, offset: 0, bytes: blobLength },
		],
		...overrides,
	};
}

/** Build a container without validation, to exercise the parser's checks. */
function rawContainer(manifestOrJson, blob = Buffer.alloc(0), opts = {}) {
	const json = Buffer.from(typeof manifestOrJson === 'string' ? manifestOrJson : JSON.stringify(manifestOrJson), 'utf8');
	const header = Buffer.alloc(FIRMWARE_HEADER_BYTES);
	header.write(FIRMWARE_MAGIC, 0, 'ascii');
	header.writeUInt32LE(opts.manifestLength ?? json.length, FIRMWARE_MAGIC.length);
	const parts = [header, json, blob];
	if (opts.trailing) parts.push(Buffer.from(opts.trailing));
	return Buffer.concat(parts);
}

function codeOf(fn) {
	try {
		fn();
	} catch (err) {
		return err.code ?? `${err.name}: ${err.message}`;
	}
	return null;
}

function assertRejects(bytes, expectedCode, what) {
	const code = codeOf(() => parseFirmwareContainer(bytes));
	assert.equal(code, expectedCode, `${what}: expected ${expectedCode}, got ${code}`);
}

const MINI_64 = 'a'.repeat(64);

/* ------------------------------------------------------- 1. ref handling -- */

await test('normalizeImageRef: accepted forms', () => {
	const cases = [
		{
			in: 'alpine:3.22',
			expect: { ref: 'alpine:3.22', registry: 'docker.io', repository: 'library/alpine', tag: '3.22', digest: null, normalized: 'docker.io/library/alpine:3.22', kind: 'ref' },
		},
		{
			in: 'docker://alpine:3.22',
			expect: { ref: 'alpine:3.22', registry: 'docker.io', repository: 'library/alpine', tag: '3.22', normalized: 'docker.io/library/alpine:3.22', kind: 'ref' },
		},
		{
			in: 'docker.io/library/alpine:3.22',
			expect: { ref: 'docker.io/library/alpine:3.22', registry: 'docker.io', repository: 'library/alpine', tag: '3.22', normalized: 'docker.io/library/alpine:3.22' },
		},
		{
			in: 'ghcr.io/org/img:tag',
			expect: { ref: 'ghcr.io/org/img:tag', registry: 'ghcr.io', repository: 'org/img', tag: 'tag', normalized: 'ghcr.io/org/img:tag', kind: 'ref' },
		},
		{
			in: 'registry.example.com:5000/team/app:1.2.3',
			expect: { registry: 'registry.example.com:5000', repository: 'team/app', tag: '1.2.3', normalized: 'registry.example.com:5000/team/app:1.2.3' },
		},
		{
			in: 'localhost:5000/app',
			expect: { registry: 'localhost:5000', repository: 'app', tag: 'latest', normalized: 'localhost:5000/app:latest' },
		},
		{
			in: 'ghcr.io/org/img',
			expect: { registry: 'ghcr.io', repository: 'org/img', tag: 'latest', normalized: 'ghcr.io/org/img:latest' },
		},
		{
			in: 'https://ghcr.io/v2/org/img/manifests/v1.0',
			expect: { ref: 'ghcr.io/org/img:v1.0', registry: 'ghcr.io', repository: 'org/img', tag: 'v1.0', digest: null, normalized: 'ghcr.io/org/img:v1.0', kind: 'url' },
		},
		{
			in: `https://ghcr.io/v2/org/img/manifests/sha256:${MINI_64}`,
			expect: { ref: `ghcr.io/org/img@sha256:${MINI_64}`, registry: 'ghcr.io', repository: 'org/img', tag: null, digest: `sha256:${MINI_64}`, normalized: `ghcr.io/org/img@sha256:${MINI_64}`, kind: 'url' },
		},
		{
			in: `alpine@sha256:${MINI_64}`,
			expect: { ref: `alpine@sha256:${MINI_64}`, registry: 'docker.io', repository: 'library/alpine', tag: null, digest: `sha256:${MINI_64}` },
		},
		{
			in: `docker://ghcr.io/org/img@sha256:${MINI_64}`,
			expect: { ref: `ghcr.io/org/img@sha256:${MINI_64}`, registry: 'ghcr.io', repository: 'org/img', digest: `sha256:${MINI_64}` },
		},
	];
	for (const { in: input, expect } of cases) {
		const got = normalizeImageRef(input);
		for (const [k, v] of Object.entries(expect)) {
			assert.deepEqual(got[k], v, `${input}: ${k} expected ${JSON.stringify(v)} got ${JSON.stringify(got[k])}`);
		}
		assert.equal(got.input, input.trim(), `${input}: input is echoed`);
	}
});

await test('normalizeImageRef: rejected forms', () => {
	const rejects = [
		'',
		'   ',
		'https://example.com/foo',
		'https://ghcr.io/v2/org/img/tags/list',
		'https://ghcr.io/v2/org/img/manifests/v1?x=1',
		'ftp://ghcr.io/v2/org/img/manifests/v1',
		'Alpine:3.22',
		'alpine:',
		`ghcr.io/org/img@sha256:${'z'.repeat(64)}`,
		'alpine 3.22',
		'/repo:tag',
		'docker://',
	];
	for (const input of rejects) {
		const code = codeOf(() => normalizeImageRef(input));
		assert.equal(code, 'EBADREF', `expected EBADREF for ${JSON.stringify(input)}, got ${code}`);
	}
});

await test('defaultOutPath: <repo>_<tag>_x86_64.c6img.gz', () => {
	assert.equal(
		defaultOutPath({ repository: 'library/alpine', tag: '3.22', digest: null }, '/tmp/x'),
		'/tmp/x/alpine_3.22_x86_64.c6img.gz'
	);
	assert.equal(
		defaultOutPath({ repository: 'org/img', tag: null, digest: `sha256:${MINI_64}` }, '/tmp/x'),
		'/tmp/x/img_aaaaaaaaaaaa_x86_64.c6img.gz'
	);
});

await test('parseBytes: plain and suffixed sizes', () => {
	assert.equal(parseBytes('0'), 0);
	assert.equal(parseBytes('512'), 512);
	assert.equal(parseBytes('1K'), 1024);
	assert.equal(parseBytes('2M'), 2 * 1024 * 1024);
	assert.equal(parseBytes('1.5G'), Math.floor(1.5 * 1024 * 1024 * 1024));
	assert.throws(() => parseBytes('lots'));
});

/* ---------------------------------------------------- 2. rootfs -> .c6img.gz */

const rootfsDir = makeRootfs('rootfs-basic');
const basicOut = path.join(WORK, 'tiny-rootfs_x86_64.c6img.gz');
const basicSummary = toolJson(['--rootfs', rootfsDir, '--out', basicOut, '--source', 'test://rootfs-basic', '--gzip-level', '9']);
const basicContainer = gunzipSync(fs.readFileSync(basicOut));
const basic = parseFirmwareContainer(basicContainer);

await test('rootfs mode: file is a gzip firmware container', () => {
	assert.ok(fs.existsSync(basicOut), `${basicOut} exists`);
	assert.ok(fs.statSync(basicOut).size > 0);
	assert.equal(basicContainer.subarray(0, FIRMWARE_MAGIC.length).toString('ascii'), FIRMWARE_MAGIC);
	assert.equal(basicSummary.out, basicOut);
	assert.equal(basicSummary.mode, 'rootfs');
	assert.equal(basicSummary.gzipLevel, 9);
	assert.equal(basicSummary.compressedBytes, fs.statSync(basicOut).size);
	assert.equal(basicSummary.sha256, execFileSync('sha256sum', [basicOut], { encoding: 'utf8' }).split(' ')[0]);
});

await test('rootfs mode: manifest header fields', () => {
	assert.equal(basic.manifest.format, FIRMWARE_FORMAT);
	assert.equal(basic.manifest.source, 'test://rootfs-basic');
	assert.equal(typeof basic.manifest.sourceSha256, 'string');
	assert.equal(basic.manifest.blob, 'image.bin');
	assert.equal(basic.manifest.blobBytes, basic.blob.byteLength);
	assert.deepEqual(basic.manifest.writable, FIRMWARE_WRITABLE);
	assert.ok(!Number.isNaN(Date.parse(basic.manifest.generatedAt)), 'generatedAt is an ISO timestamp');
	assert.equal(basic.meta.totalBytes, basicContainer.byteLength);
	assert.equal(basic.meta.manifestBytes, basicContainer.byteLength - FIRMWARE_HEADER_BYTES - basic.blob.byteLength);
});

await test('rootfs mode: entries, modes, symlink, zero-byte file', () => {
	assert.deepEqual(
		basic.manifest.entries.map((e) => e.path),
		['/', '/bin', '/bin/hello', '/etc', '/etc/passwd', '/lib', '/lib/link', '/var', '/var/empty']
	);
	const root = entryByPath(basic.manifest, '/');
	assert.equal(root.kind, 'dir');
	assert.equal(entryByPath(basic.manifest, '/bin').kind, 'dir');
	assert.equal(entryByPath(basic.manifest, '/bin').mode, 0o755);

	const hello = entryByPath(basic.manifest, '/bin/hello');
	assert.equal(hello.kind, 'file');
	assert.equal(hello.mode, 0o755);
	assert.equal(hello.bytes, Buffer.byteLength('#!/bin/sh\necho hello from c6os\n'));
	assert.equal(hello.size, hello.bytes);
	assert.equal(hello.offset, 0);

	const passwd = entryByPath(basic.manifest, '/etc/passwd');
	assert.equal(passwd.kind, 'file');
	assert.equal(passwd.mode, 0o644);
	assert.equal(passwd.offset, hello.bytes, 'files are contiguous in manifest order');

	const empty = entryByPath(basic.manifest, '/var/empty');
	assert.equal(empty.kind, 'file');
	assert.equal(empty.bytes, 0);
	assert.equal(empty.offset, hello.bytes + passwd.bytes, 'zero-byte file still gets an offset');
	assert.equal(entryByPath(basic.manifest, '/var').kind, 'dir');

	const link = entryByPath(basic.manifest, '/lib/link');
	assert.equal(link.kind, 'symlink');
	assert.equal(link.target, '../bin/hello');
	assert.equal(link.mode, 0o777);
	assert.equal(link.offset, undefined);
});

await test('rootfs mode: blob bytes match the files', () => {
	assert.equal(basic.blob.byteLength, Buffer.byteLength('#!/bin/sh\necho hello from c6os\n') + Buffer.byteLength('root:x:0:0:root:/root:/bin/sh\n'));
	assert.equal(
		fileBytes(basic.manifest, basic.blob, '/bin/hello').toString('utf8'),
		'#!/bin/sh\necho hello from c6os\n'
	);
	assert.equal(
		fileBytes(basic.manifest, basic.blob, '/etc/passwd').toString('utf8'),
		'root:x:0:0:root:/root:/bin/sh\n'
	);
	assert.equal(fileBytes(basic.manifest, basic.blob, '/var/empty').byteLength, 0);
	/* every file window must be inside the blob and non-overlapping in order */
	let cursor = 0;
	for (const e of basic.manifest.entries) {
		if (e.kind !== 'file') continue;
		assert.equal(e.offset, cursor, `${e.path} offset follows the previous file`);
		cursor += e.bytes;
	}
	assert.equal(cursor, basic.blob.byteLength);
});

await test('rootfs mode: --max-bytes refuses a too-large rootfs', () => {
	const out = path.join(WORK, 'should-not-exist.c6img.gz');
	const r = runTool(['--rootfs', rootfsDir, '--out', out, '--max-bytes', '4']);
	assert.equal(r.status, 1, 'tool must fail');
	assert.match(r.stderr, /max-bytes/i);
	assert.ok(!fs.existsSync(out), 'no firmware written');
});

/* -------------------------------------------------------- 3. roundtrip -- */

await test('serializeFirmwareContainer -> parseFirmwareContainer roundtrip', () => {
	const blob = Buffer.from('roundtrip-blob');
	const manifest = tinyManifest(blob.byteLength, { source: 'test://roundtrip' });
	const bytes = serializeFirmwareContainer(manifest, blob);
	assert.ok(bytes instanceof Uint8Array);
	const again = parseFirmwareContainer(bytes);
	assert.deepEqual(again.manifest, manifest);
	assert.deepEqual(Buffer.from(again.blob), blob);
	assert.equal(again.meta.blobBytes, blob.byteLength);
	assert.equal(again.meta.entries, 2);

	/* idempotent: re-serializing the parsed manifest reproduces the bytes */
	const bytes2 = serializeFirmwareContainer(again.manifest, again.blob);
	assert.deepEqual(Buffer.from(bytes2), Buffer.from(bytes));
});

await test('serializeFirmwareContainer: Buffer and ArrayBuffer inputs', () => {
	const blob = Buffer.from('abc');
	const manifest = tinyManifest(blob.byteLength);
	const fromBuffer = serializeFirmwareContainer(manifest, blob);
	const fromArrayBuffer = serializeFirmwareContainer(manifest, blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
	assert.deepEqual(Buffer.from(fromBuffer), Buffer.from(fromArrayBuffer));
	assert.equal(parseFirmwareContainer(fromArrayBuffer.buffer).blob.byteLength, 3);
});

/* --------------------------------------------------------- 4. rejection -- */

await test('reject: bad magic', () => {
	const good = serializeFirmwareContainer(tinyManifest(3), Buffer.from('abc'));
	const bad = Buffer.from(good);
	bad[0] = 0x58; /* 'X' */
	assertRejects(bad, 'EBADMAGIC', 'bad magic');
});

await test('reject: truncated header and truncated manifest', () => {
	const good = serializeFirmwareContainer(tinyManifest(3), Buffer.from('abc'));
	assertRejects(good.subarray(0, 5), 'ETRUNCATED', 'short header');
	assertRejects(good.subarray(0, FIRMWARE_HEADER_BYTES + 2), 'ETRUNCATED', 'manifest cut short');
});

await test('reject: oversized manifest length', () => {
	const blob = Buffer.from('abc');
	const bad = rawContainer(tinyManifest(blob.byteLength), blob, { manifestLength: 0xfffffff0 });
	assertRejects(bad, 'EOVERSIZE', 'manifest length over the cap');
});

await test('reject: manifest is not JSON / not UTF-8', () => {
	assertRejects(rawContainer('{not json'), 'EBADMANIFEST', 'malformed JSON');
	const notUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
	const bad = Buffer.concat([
		Buffer.from(FIRMWARE_MAGIC, 'ascii'),
		Buffer.alloc(4),
		notUtf8,
	]);
	bad.writeUInt32LE(notUtf8.length, FIRMWARE_MAGIC.length);
	assertRejects(bad, 'EBADMANIFEST', 'invalid UTF-8');
});

await test('reject: wrong manifest format', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength, { format: 'something/else' });
	assertRejects(rawContainer(m, blob), 'EBADMANIFEST', 'format mismatch');
});

await test('reject: blobBytes mismatch', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(99);
	assertRejects(rawContainer(m, blob), 'EBADBLOBLEN', 'blobBytes larger than blob');
});

await test('reject: file window past the blob end', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.entries[1].bytes = blob.byteLength + 10;
	assertRejects(rawContainer(m, blob), 'EBADOFFSET', 'offset+bytes past blob');
});

await test('reject: non-absolute entry path', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.entries[1].path = 'a';
	assertRejects(rawContainer(m, blob), 'EBADPATH', 'relative entry path');
});

await test('reject: non-absolute writable mount', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.writable = [...FIRMWARE_WRITABLE, 'tmp/relative'];
	assertRejects(rawContainer(m, blob), 'EBADPATH', 'relative writable');
});

await test('reject: duplicate entry paths', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.entries.push({ ...m.entries[1] });
	assertRejects(rawContainer(m, blob), 'EBADPATH', 'duplicate path');
});

await test('reject: missing root entry', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.entries = m.entries.slice(1);
	assertRejects(rawContainer(m, blob), 'EBADMANIFEST', 'no "/" entry');
});

await test('reject: trailing bytes after the blob', () => {
	const blob = Buffer.from('abc');
	const bad = rawContainer(tinyManifest(blob.byteLength), blob, { trailing: 'junk' });
	assertRejects(bad, 'ELENGTH', 'trailing bytes');
});

await test('reject: serialize refuses an invalid manifest', () => {
	const blob = Buffer.from('abc');
	const m = tinyManifest(blob.byteLength);
	m.entries[1].offset = 4; /* past the 3-byte blob */
	assert.equal(codeOf(() => serializeFirmwareContainer(m, blob)), 'EBADOFFSET');
	assert.equal(codeOf(() => serializeFirmwareContainer(tinyManifest(9), blob)), 'EBADBLOBLEN');
	assert.equal(codeOf(() => serializeFirmwareContainer(null, blob)), 'EBADMANIFEST');
});

/* ------------------------------------------------------- 5. --image-tar -- */

await test('image-tar mode: extract, pack, read back /bin/hello', () => {
	const src = makeRootfs('rootfs-tar-src');
	const tarFile = path.join(WORK, 'rootfs-tar.tar');
	execFileSync('tar', ['-C', src, '-cf', tarFile, '.']);
	const out = path.join(WORK, 'tiny-tar_x86_64.c6img.gz');
	const summary = toolJson(['--image-tar', tarFile, '--out', out, '--source', 'test://image-tar']);
	const parsed = parseFirmwareContainer(gunzipSync(fs.readFileSync(out)));
	assert.equal(summary.mode, 'image-tar');
	assert.equal(parsed.manifest.source, 'test://image-tar');
	assert.equal(
		fileBytes(parsed.manifest, parsed.blob, '/bin/hello').toString('utf8'),
		'#!/bin/sh\necho hello from c6os\n'
	);
	assert.equal(entryByPath(parsed.manifest, '/lib/link').target, '../bin/hello');
	assert.equal(summary.sha256, execFileSync('sha256sum', [out], { encoding: 'utf8' }).split(' ')[0]);
});

/* ------------------------------------------------ 6. docker offline mode -- */

function dockerAvailable() {
	try {
		execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'pipe', timeout: 20000 });
		return true;
	} catch {
		return false;
	}
}

if (!dockerAvailable()) {
	skip('docker offline mode', 'docker daemon not reachable (docker info failed)');
} else {
	const TEST_TAG = 'c6os-test:tiny';
	const root = makeRootfs('rootfs-docker-src');
	let imported = false;
	try {
		execFileSync('sh', ['-c', `tar -C ${JSON.stringify(root)} -c . | docker import - ${TEST_TAG}`], {
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 120000,
		});
		imported = true;
		const out = path.join(WORK, 'tiny-docker_x86_64.c6img.gz');
		const summary = toolJson(['--ref', TEST_TAG, '--no-pull', '--out', out]);
		const parsed = parseFirmwareContainer(gunzipSync(fs.readFileSync(out)));
		assert.equal(summary.mode, 'docker');
		assert.equal(summary.ref, TEST_TAG);
		assert.equal(summary.normalized, `docker.io/library/${TEST_TAG}`);
		assert.match(summary.imageId, /^sha256:[0-9a-f]{64}$/, `imageId looks like a docker image id: ${summary.imageId}`);
		assert.equal(summary.architecture, 'amd64');
		assert.equal(parsed.manifest.source, TEST_TAG);
		assert.equal(
			fileBytes(parsed.manifest, parsed.blob, '/bin/hello').toString('utf8'),
			'#!/bin/sh\necho hello from c6os\n'
		);
		assert.equal(entryByPath(parsed.manifest, '/bin/hello').mode, 0o755);
		assert.equal(entryByPath(parsed.manifest, '/lib/link').kind, 'symlink');
		assert.match(summary.sha256, /^[0-9a-f]{64}$/);
		console.log(
			`PASS docker offline mode: ${out} (${summary.compressedBytes} B, image ${summary.imageId}, ` +
				`sha256 ${summary.sha256})`
		);
		passed++;
	} catch (err) {
		failed++;
		console.log(`FAIL docker offline mode: ${err && err.message ? err.message : err}`);
	} finally {
		if (imported) {
			try {
				execFileSync('docker', ['rmi', '-f', TEST_TAG], { stdio: 'ignore', timeout: 60000 });
			} catch {
				/* the image may already be gone; nothing to clean up */
			}
		}
	}
}

/* ------------------------------------------------------------- 7. summary -- */

await test('CLI: --help exits 0 and documents the container', () => {
	const r = runTool(['--help']);
	assert.equal(r.status, 0);
	assert.match(r.stdout, /--rootfs/);
	assert.match(r.stdout, /--image-tar/);
	assert.match(r.stdout, /--no-pull/);
});

await test('CLI: no input is an error with usage', () => {
	const r = runTool([]);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /usage:/i);
});

await test('packImage() programmatic API returns a summary', async () => {
	const out = path.join(WORK, 'tiny-api_x86_64.c6img.gz');
	const summary = await packImage({
		rootfs: rootfsDir,
		out,
		source: 'test://api',
		gzipLevel: 6,
		maxBytes: 0,
	});
	assert.equal(summary.mode, 'rootfs');
	assert.equal(summary.out, out);
	assert.equal(summary.entries, 9);
	assert.equal(summary.format, FIRMWARE_FORMAT);
	assert.ok(summary.blobBytes > 0);
	assert.match(summary.sha256, /^[0-9a-f]{64}$/);
	assert.equal(parseFirmwareContainer(gunzipSync(fs.readFileSync(out))).manifest.source, 'test://api');
});

/* ---------------------------------------------------------------- report -- */

console.log('');
console.log(`x64-docker-image tests: ${passed} passed, ${failed} failed, ${skipped} skipped`);
console.log(`artifacts: ${WORK}`);
if (failed > 0) process.exitCode = 1;