#!/usr/bin/env node
/*
 * Install the generated wasm-alpine browser site into web/alpine/.
 *
 *   node tools/wasm-alpine-pages/browser/build.mjs
 *   node tools/wasm-alpine-pages/browser/install-web.mjs
 *
 * Why this script exists: web/alpine/ is the committed deployment tree that
 * tools/wasm-browser/build-pages.mjs later copies to web/dist/.  The worker
 * bundle must never be edited by hand, and the image (BusyBox + /usr/bin/apk +
 * /repo/wasm) must be copied as one unit so image.json cannot describe a
 * mixture of old and new files.  This script copies only the generated
 * payload; README.md and the source tooling stay where they are.
 *
 * Outputs (overwritten in place):
 *   web/alpine/index.html                  from site/alpine.html
 *   web/alpine/alpine-page.js              generated page driver
 *   web/alpine/config.js                   empty __B3_DEFAULTS__ stub (deploy fills it)
 *   web/alpine/alpine-worker.bundle.js     generated esbuild bundle
 *   web/alpine/net-worker.bundle.js        nested DoH/WebSocket-relay worker
 *   web/alpine/tty-layout.mjs              shared SAB layout
 *   web/alpine/image.json                  image manifest
 *   web/alpine/image/**                    every manifest file
 *
 * The vendor xterm assets and coi-serviceworker.js stay at the web/ root and
 * are copied to the Pages root by tools/wasm-browser/build-pages.mjs, exactly
 * like before.
 *
 * Success ends with exactly:  web-alpine-assets-updated
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SITE = path.join(REPO, 'build', 'wasm-alpine-pages', 'browser', 'site');
const BUILD_INFO = path.join(REPO, 'build', 'wasm-alpine-pages', 'browser',
	'build-info.json');
const DEST = path.join(REPO, 'web', 'alpine');

const FILES = [
	['alpine.html', 'index.html'],
	['alpine-page.js', 'alpine-page.js'],
	['config.js', 'config.js'],
	['alpine-worker.bundle.js', 'alpine-worker.bundle.js'],
	['net-worker.bundle.js', 'net-worker.bundle.js'],
	['tty-layout.mjs', 'tty-layout.mjs'],
	['image.json', 'image.json'],
];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const relative = (file) => path.relative(REPO, file).split(path.sep).join('/');

function fail(message) {
	console.error('FAIL: install-web: ' + message);
	process.exit(1);
}

if (!fs.existsSync(SITE)) {
	fail('missing generated site ' + relative(SITE) +
		'; run: node tools/wasm-alpine-pages/browser/build.mjs');
}
if (!fs.existsSync(BUILD_INFO)) {
	fail('missing ' + relative(BUILD_INFO) +
		'; run: node tools/wasm-alpine-pages/browser/build.mjs');
}
for (const [src] of FILES) {
	const file = path.join(SITE, src);
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
		fail('generated site is missing ' + src);
	}
}
const siteImage = path.join(SITE, 'image');
if (!fs.existsSync(siteImage) || !fs.statSync(siteImage).isDirectory()) {
	fail('generated site is missing image/');
}
for (const rel of ['bin/busybox', 'usr/bin/apk',
	'repo/wasm/wasm32/APKINDEX.tar.gz',
	'repo/wasm/wasm32/hello-1.0-r0.apk',
	'etc/apk/arch', 'lib/apk/db/installed']) {
	if (!fs.existsSync(path.join(siteImage, rel))) {
		fail('generated image is missing /' + rel);
	}
}

const info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
const bundle = fs.readFileSync(path.join(SITE, 'alpine-worker.bundle.js'));
if (sha256(bundle) !== info.bundleSha256) {
	fail('generated bundle sha256 does not match build-info.json');
}
const netWorker = fs.readFileSync(path.join(SITE, 'net-worker.bundle.js'));
const netWorkerSha256 = String(info.netWorkerSha256 || '').toLowerCase();
if (!/^[0-9a-f]{64}$/.test(netWorkerSha256)) {
	fail('build-info.json has no netWorkerSha256 for net-worker.bundle.js');
}
if (Number.isInteger(info.netWorkerBytes) &&
	netWorker.length !== info.netWorkerBytes) {
	fail('generated net worker is ' + netWorker.length +
		' bytes, build-info.json says ' + info.netWorkerBytes);
}
if (sha256(netWorker) !== netWorkerSha256) {
	fail('generated net worker sha256 does not match build-info.json');
}
const manifestText = fs.readFileSync(path.join(SITE, 'image.json'), 'utf8');
if (sha256(Buffer.from(manifestText, 'utf8')) !== info.image.manifestSha256) {
	fail('generated image.json sha256 does not match build-info.json');
}
const manifest = JSON.parse(manifestText);
if (!manifest.apk || manifest.apk.path !== '/usr/bin/apk') {
	fail('generated image.json has no apk metadata for /usr/bin/apk');
}
if (!manifest.repo || manifest.repo.path !== '/repo/wasm') {
	fail('generated image.json has no local /repo/wasm metadata');
}

/* Version consistency, checked before and after the copy. */
function assetVersion(text) {
	const match = /\bASSET_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text);
	return match ? match[1] : null;
}
const pageSource = fs.readFileSync(path.join(SITE, 'alpine-page.js'), 'utf8');
const version = assetVersion(pageSource);
if (!version) fail('generated alpine-page.js has no ASSET_VERSION');
const html = fs.readFileSync(path.join(SITE, 'alpine.html'), 'utf8');
if (!html.includes('alpine-page.js?v=' + version)) {
	fail('generated index.html does not load alpine-page.js?v=' + version);
}
if (!pageSource.includes("'./tty-layout.mjs?v=" + version + "'")) {
	fail('generated alpine-page.js does not import tty-layout.mjs?v=' + version);
}
if (!pageSource.includes('assetVersion: ASSET_VERSION')) {
	fail('generated alpine-page.js does not forward ASSET_VERSION to the Worker');
}
const pageConfig = fs.readFileSync(path.join(SITE, 'config.js'), 'utf8');
if (!pageConfig.includes('__B3_DEFAULTS__')) {
	fail('generated config.js does not define window.__B3_DEFAULTS__');
}
if (!html.includes('./config.js')) {
	fail('generated index.html does not load ./config.js');
}
const workerSource = fs.readFileSync(
	path.join(SITE, 'alpine-worker.bundle.js'), 'utf8');
if (!workerSource.includes('net-worker.bundle.js?v=') ||
	!workerSource.includes('config.assetVersion')) {
	fail('generated Worker bundle does not start the nested ' +
		'net worker as net-worker.bundle.js?v=<ASSET_VERSION>');
}

fs.rmSync(path.join(DEST, 'image'), { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });
for (const [src, dst] of FILES) {
	fs.copyFileSync(path.join(SITE, src), path.join(DEST, dst));
}
fs.cpSync(siteImage, path.join(DEST, 'image'), {
	recursive: true,
	force: true,
	dereference: false,
});

const copiedManifest = JSON.parse(
	fs.readFileSync(path.join(DEST, 'image.json'), 'utf8'));
const copiedImage = copiedManifest.entries.filter((entry) => entry.kind === 'file');
let totalBytes = 0;
for (const entry of copiedImage) {
	const file = path.join(DEST, entry.url || ('image' + entry.path));
	if (!fs.existsSync(file)) fail('copied image is missing ' + entry.path);
	const bytes = fs.readFileSync(file);
	if (Number.isInteger(entry.bytes) && bytes.length !== entry.bytes) {
		fail('copied ' + entry.path + ' is ' + bytes.length +
			' bytes, manifest says ' + entry.bytes);
	}
	if (entry.sha256 && sha256(bytes) !== entry.sha256) {
		fail('copied ' + entry.path + ' sha256 mismatch');
	}
	totalBytes += bytes.length;
}

const apkStat = fs.statSync(path.join(DEST, 'image/usr/bin/apk'));
const pkgStat = fs.statSync(
	path.join(DEST, 'image/repo/wasm/wasm32/hello-1.0-r0.apk'));
console.log('install-web: ' + relative(SITE) + ' -> ' + relative(DEST));
console.log('install-web: asset version ' + version + ', bundle ' +
	bundle.length + ' B, net worker ' + netWorker.length + ' B (sha256 ' +
	netWorkerSha256 + '), image entries ' + copiedManifest.entries.length +
	' (' + copiedImage.length + ' files, ' + totalBytes + ' B)');
console.log('install-web: /usr/bin/apk ' + apkStat.size + ' B, ' +
	'hello-1.0-r0.apk ' + pkgStat.size + ' B, ' +
	manifest.apk.version);
console.log('install-web: index.html, alpine-page.js, config.js, ' +
	'alpine-worker.bundle.js, net-worker.bundle.js, tty-layout.mjs, ' +
	'image.json, image/** updated');

/* licenses/ is hand-maintained, not generated by build.mjs: it is a Pages-root
 * static asset, not a guest image file.  Preserve it and fail if a copied
 * manifest ever tries to turn it into guest content. */
const noticeFile = path.join(DEST, 'licenses', 'NOTICE.md');
if (!fs.existsSync(noticeFile)) {
	fail('missing web/alpine/licenses/NOTICE.md; license/NOTICE files are ' +
		'hand-maintained and must not be dropped by install-web');
}
for (const entry of copiedManifest.entries) {
	const guestPath = String((entry && entry.path) || '');
	const url = String((entry && entry.url) || '');
	if (/(?:^|\/)licenses(?:\/|$)/i.test(guestPath) ||
		/(?:^|\/)licenses(?:\/|$)/i.test(url)) {
		fail('image.json must not list licenses/ (Pages-root asset, ' +
			'not a guest image file)');
	}
}
console.log('install-web: licenses/ preserved (NOTICE.md + upstream texts; ' +
	'not in image.json)');
console.log('web-alpine-assets-updated');
