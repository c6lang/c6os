#!/usr/bin/env node
/*
 * Build the wasm-alpine browser TTY bundle, image and static site.
 *
 *   node tools/wasm-alpine-pages/browser/build.mjs
 *
 *   node tools/wasm-alpine-pages/browser/build.mjs --net-worker-only
 *     Rebuilds only the classic network Worker (build/.../net-worker.bundle.js)
 *     and republishes web/x64-alpine/web/net-worker.bundle.js and
 *     web/alpine/net-worker.bundle.js — the DNS/relay Worker has no wasm
 *     dependency, so a network change never needs the image build.
 *
 * Outputs (all under build/, nothing is committed):
 *   build/wasm-alpine-pages/browser/alpine-worker.bundle.js
 *   build/wasm-alpine-pages/browser/image/          BusyBox + apk + local repo
 *   build/wasm-alpine-pages/browser/image.json      image manifest
 *   build/wasm-alpine-pages/browser/build-info.json sizes + sha256 evidence
 *   build/wasm-alpine-pages/browser/site/           what check-browser-tty.mjs
 *                                                   serves (bundle, image,
 *                                                   alpine.html + page + xterm
 *                                                   + the empty config.js stub)
 *
 * esbuild + memfs + path-browserify + buffer live in /tmp (never in the repo),
 * exactly like tools/wasm-alpine-pages/spike.  The bundle contains the real,
 * unmodified tools/wasm-linux/linux-host.mjs + vfs.mjs.
 *
 * Image: build/wasm-alpine-image/image (or WASM_ALPINE_IMAGE) is used when it
 * is complete (bin/busybox, bin/sh, usr/bin/apk, repo/wasm/wasm32/).  When it
 * is absent or stale, this script runs tools/wasm-alpine-image/build-image.sh,
 * the canonical builder that also generates the wasm apk repository.  There is
 * no second, apk-less minimal-image path: the browser page and the Node image
 * checker always see the same guest root.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const BUILD_ROOT = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'browser');
const IMAGE_DIR = path.join(BUILD_ROOT, 'image');
const SITE_DIR = path.join(BUILD_ROOT, 'site');
const BUNDLE = path.join(BUILD_ROOT, 'alpine-worker.bundle.js');
const NET_WORKER_ENTRY = path.join(HERE, 'net-worker.js');
const NET_WORKER_BUNDLE = path.join(BUILD_ROOT, 'net-worker.bundle.js');
/* The classic net worker bundle is published in both page trees.  They are
 * generated copies of NET_WORKER_BUNDLE, never hand-edited:
 *   node tools/wasm-alpine-pages/browser/build.mjs --net-worker-only
 * rebuilds the bundle and refreshes both (the full build only writes the
 * build/ output; a network-only change must not need the wasm image build). */
const NET_WORKER_PUBLISHED = [
	path.join(REPO_ROOT, 'web', 'x64-alpine', 'web', 'net-worker.bundle.js'),
	path.join(REPO_ROOT, 'web', 'alpine', 'net-worker.bundle.js'),
];
const NET_WORKER_ONLY = process.argv.includes('--net-worker-only');
const IMAGE_MANIFEST = path.join(BUILD_ROOT, 'image.json');
const BUILD_INFO = path.join(BUILD_ROOT, 'build-info.json');
const ENTRY = path.join(HERE, 'entry-worker.mjs');
const BUILD_IMAGE_SH = path.join(
	REPO_ROOT, 'tools', 'wasm-alpine-image', 'build-image.sh');
const XTERM_DIR = path.join(REPO_ROOT, 'web', 'vendor', 'xterm');
const COI_SCRIPT = path.join(REPO_ROOT, 'web', 'coi-serviceworker.js');
const DEPS_DIR = process.env.WASM_ALPINE_DEPS_DIR || '/tmp/alpine-spike-deps';
const DEPS_MODULES = path.join(DEPS_DIR, 'node_modules');

/* BusyBox applets verified to exist in build/wasm-linux/sh-async.wasm.
 * apk is a separate standalone wasm binary at /usr/bin/apk, and curl is a
 * generated /usr/bin/curl shell front end over wget, not an applet.
 * wget (with internal TLS) is only usable from the forkable sh-async.wasm:
 * its MMU TLS child is an in-guest fork, which busybox.wasm cannot do. */
const APPLETS = [
	'ash', 'awk', 'cat', 'clear', 'cut', 'date', 'df', 'dmesg', 'du', 'echo',
	'env', 'false', 'find', 'free', 'grep', 'gzip', 'head', 'ifconfig', 'kill',
	'less', 'ls', 'mkdir', 'mount', 'nc', 'nslookup', 'ping', 'printf', 'ps',
	'pwd', 'rm', 'sed', 'sh', 'sleep', 'sort', 'stat', 'tail', 'tar', 'top',
	'touch', 'tr', 'true', 'uname', 'uptime', 'vi', 'wc', 'wget', 'which',
	'xargs',
];

const APK_VERSION = 'apk-tools 2.14.13-r0';
const REPO_INDEX = '/repo/wasm/wasm32/APKINDEX.tar.gz';
const REPO_PACKAGE = '/repo/wasm/wasm32/hello-1.0-r0.apk';

const log = (...args) => console.log('[build-browser]', ...args);

function fail(message) {
	console.error('[build-browser] ' + message);
	process.exit(1);
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const relative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join('/');
const oct = (mode) => (mode & 0o777).toString(8).padStart(4, '0');

function rmrf(dir) {
	fs.rmSync(dir, { recursive: true, force: true });
}

function mkdirp(dir) {
	fs.mkdirSync(dir, { recursive: true });
}

function writeFile(file, data, mode) {
	mkdirp(path.dirname(file));
	fs.writeFileSync(file, data);
	if (mode !== undefined) fs.chmodSync(file, mode);
}

/* ---- dependencies -------------------------------------------------------- */

function ensureDeps() {
	const marker = path.join(DEPS_MODULES, 'esbuild', 'package.json');
	if (fs.existsSync(marker)) return;
	log('dependency directory missing; installing into ' + DEPS_DIR);
	log('(repository package.json is not touched)');
	mkdirp(DEPS_DIR);
	const result = spawnSync(
		'npm',
		['install', '--no-save', '--no-audit', '--no-fund',
			'esbuild', 'memfs', 'path-browserify', 'buffer'],
		{ cwd: DEPS_DIR, stdio: 'inherit' }
	);
	if (result.status !== 0) fail('npm install failed with status ' + result.status);
}

function loadDeps() {
	const require = createRequire(path.join(DEPS_DIR, 'resolve-from-here.cjs'));
	const pkg = (name) =>
		JSON.parse(fs.readFileSync(path.join(DEPS_MODULES, name, 'package.json'), 'utf8'));
	return {
		esbuild: require('esbuild'),
		esbuildVersion: pkg('esbuild').version,
		memfsVersion: pkg('memfs').version,
		pathBrowserify: require.resolve('path-browserify'),
	};
}

/* Replace Node builtin imports with browser modules before esbuild resolves. */
function browserNodeShims(deps) {
	const aliases = new Map([
		['node:fs', path.join(HERE, 'fs-shim.mjs')],
		['fs', path.join(HERE, 'fs-shim.mjs')],
		['node:path', deps.pathBrowserify],
		['path', deps.pathBrowserify],
		['node:crypto', path.join(HERE, 'crypto-shim.mjs')],
		['node:child_process', path.join(HERE, 'child-process-shim.mjs')],
		['node:url', path.join(HERE, 'url-shim.mjs')],
		// Transitive memfs builtins (@jsonjoy.com/fs-node-builtins):
		['node:buffer', path.join(HERE, 'node-buffer-shim.mjs')],
		['node:events', path.join(HERE, 'events-shim.mjs')],
		['node:stream', path.join(HERE, 'stream-shim.mjs')],
	]);
	return {
		name: 'wasm-alpine-browser-node-shims',
		setup(build) {
			build.onResolve(
				{ filter: /^(node:)?(fs|path|crypto|child_process|url|buffer|events|stream)$/ },
				(args) => {
					const target = aliases.get(args.path);
					return target ? { path: target } : null;
				}
			);
		},
	};
}

/* ---- image --------------------------------------------------------------- */

function completeImage(candidate) {
	if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
		return 'not a directory';
	}
	for (const rel of ['bin/busybox', 'bin/sh', 'usr/bin/apk',
		'usr/bin/curl', REPO_INDEX, REPO_PACKAGE]) {
		if (!fs.existsSync(path.join(candidate, rel))) return 'missing /' + rel;
	}
	return null;
}

function candidateImages() {
	const candidates = [];
	if (process.env.WASM_ALPINE_IMAGE) {
		candidates.push(path.resolve(process.env.WASM_ALPINE_IMAGE));
	}
	candidates.push(path.join(REPO_ROOT, 'build', 'wasm-alpine-image', 'image'));
	candidates.push(path.join(REPO_ROOT, 'tools', 'wasm-alpine-image', 'image'));
	return [...new Set(candidates)];
}

function findExistingImage() {
	for (const candidate of candidateImages()) {
		const problem = completeImage(candidate);
		if (problem) {
			if (fs.existsSync(candidate)) {
				log('ignoring image ' + relative(candidate) + ': ' + problem);
			}
			continue;
		}
		return candidate;
	}
	return null;
}

function buildCanonicalImage() {
	if (!fs.existsSync(BUILD_IMAGE_SH)) {
		fail('missing image builder: ' + relative(BUILD_IMAGE_SH));
	}
	log('running ' + relative(BUILD_IMAGE_SH) +
		' to build a complete BusyBox + apk + /repo/wasm image');
	const result = spawnSync('bash', [BUILD_IMAGE_SH], {
		cwd: REPO_ROOT,
		stdio: 'inherit',
		env: process.env,
	});
	if (result.error) {
		fail('could not run build-image.sh: ' + result.error.message);
	}
	if (result.status !== 0) {
		fail('build-image.sh exited with status ' + result.status);
	}
}

function buildImage() {
	let existing = findExistingImage();
	if (!existing) {
		buildCanonicalImage();
		existing = findExistingImage();
	}
	if (!existing) {
		fail('build-image.sh did not produce a complete image with ' +
			'/usr/bin/apk, /usr/bin/curl and /repo/wasm');
	}
	log('reusing image: ' + relative(existing));

	const source = {
		path: existing,
		source: relative(existing),
		sourceKind: 'reused-tools-image',
	};
	const entries = walkImage(source.path);
	const busyboxEntry = entries.find((entry) => entry.path === '/bin/busybox');
	if (!busyboxEntry || busyboxEntry.kind !== 'file') {
		fail('image has no regular /bin/busybox: ' + source.source);
	}
	const apkEntry = entries.find((entry) => entry.path === '/usr/bin/apk');
	if (!apkEntry || apkEntry.kind !== 'file') {
		fail('image has no regular /usr/bin/apk: ' + source.source);
	}
	const repoIndexEntry = entries.find((entry) => entry.path === REPO_INDEX);
	const repoPkgEntry = entries.find((entry) => entry.path === REPO_PACKAGE);
	if (!repoIndexEntry || repoIndexEntry.kind !== 'file' ||
		!repoPkgEntry || repoPkgEntry.kind !== 'file') {
		fail('image has no local wasm apk repository at /repo/wasm/wasm32');
	}
	const busyboxBytes = fs.readFileSync(path.join(source.path, 'bin', 'busybox'));
	const apkBytes = fs.readFileSync(path.join(source.path, 'usr/bin/apk'));
	const indexBytes = fs.readFileSync(path.join(source.path, REPO_INDEX));
	const pkgBytes = fs.readFileSync(path.join(source.path, REPO_PACKAGE));
	const manifest = {
		format: 'wasm-linux-alpine-image/1',
		generatedAt: new Date().toISOString(),
		source: source.source,
		sourceKind: source.sourceKind,
		busybox: {
			path: '/bin/busybox',
			bytes: busyboxBytes.length,
			sha256: sha256(busyboxBytes),
			applets: APPLETS,
		},
		apk: {
			path: '/usr/bin/apk',
			bytes: apkBytes.length,
			sha256: sha256(apkBytes),
			version: APK_VERSION,
			arch: 'wasm32',
			signed: false,
		},
		repo: {
			path: '/repo/wasm',
			arch: 'wasm32',
			index: {
				path: REPO_INDEX,
				bytes: indexBytes.length,
				sha256: sha256(indexBytes),
			},
			packages: [{
				name: 'hello',
				version: '1.0-r0',
				path: REPO_PACKAGE,
				bytes: pkgBytes.length,
				sha256: sha256(pkgBytes),
				payload: 'wasm32',
			}],
		},
		entries,
	};
	const manifestText = JSON.stringify(manifest, null, '\t') + '\n';
	writeFile(IMAGE_MANIFEST, manifestText, 0o644);
	log('image manifest: ' + relative(IMAGE_MANIFEST) + ' (' + entries.length + ' entries, ' +
		entries.filter((entry) => entry.kind === 'file').length + ' files)');
	log('image apk: /usr/bin/apk ' + apkBytes.length + ' B sha256 ' +
		sha256(apkBytes) + ' (' + APK_VERSION + ')');
	log('image repo: ' + REPO_INDEX + ' ' + indexBytes.length + ' B, ' +
		'hello-1.0-r0.apk ' + pkgBytes.length + ' B (wasm payload, no ELF)');
	return { source, manifest, manifestText, entries };
}

function walkImage(root) {
	const entries = [];
	const visit = (dir, guestDir) => {
		for (const name of fs.readdirSync(dir).sort()) {
			const absolute = path.join(dir, name);
			const guest = guestDir + '/' + name;
			const stat = fs.lstatSync(absolute);
			if (stat.isDirectory()) {
				entries.push({ path: guest, kind: 'dir', mode: oct(stat.mode) });
				visit(absolute, guest);
			} else if (stat.isSymbolicLink()) {
				entries.push({
					path: guest,
					kind: 'symlink',
					target: fs.readlinkSync(absolute),
				});
			} else if (stat.isFile()) {
				const bytes = fs.readFileSync(absolute);
				entries.push({
					path: guest,
					kind: 'file',
					mode: oct(stat.mode),
					bytes: bytes.length,
					sha256: sha256(bytes),
					url: 'image' + guest,
				});
			} else {
				fail('unsupported image node: ' + guest);
			}
		}
	};
	visit(root, '');
	const depth = (entry) => entry.path.split('/').filter(Boolean).length;
	entries.sort((a, b) => {
		const rank = (kind) => (kind === 'dir' ? 0 : kind === 'file' ? 1 : 2);
		return rank(a.kind) - rank(b.kind) ||
			depth(a) - depth(b) ||
			a.path.localeCompare(b.path);
	});
	return entries;
}

/* ---- site ---------------------------------------------------------------- */

function copyFile(from, to) {
	mkdirp(path.dirname(to));
	fs.copyFileSync(from, to);
}

function buildSite(image) {
	rmrf(SITE_DIR);
	mkdirp(SITE_DIR);

	copyFile(path.join(HERE, 'alpine.html'), path.join(SITE_DIR, 'alpine.html'));
	copyFile(path.join(HERE, 'alpine.html'), path.join(SITE_DIR, 'index.html'));
	copyFile(path.join(HERE, 'alpine-page.js'), path.join(SITE_DIR, 'alpine-page.js'));
	copyFile(path.join(HERE, 'tty-layout.mjs'), path.join(SITE_DIR, 'tty-layout.mjs'));
	/* Deployed page defaults.  This committed/generated stub must stay empty:
	 * tools/wasm-browser/build-pages.mjs overwrites config.js at publish time
	 * with the PAGES_* values (including the public relay), so no relay URL is
	 * baked into the repository. */
	writeFile(path.join(SITE_DIR, 'config.js'),
		'window.__B3_DEFAULTS__ = window.__B3_DEFAULTS__ || {};\n', 0o644);
	copyFile(BUNDLE, path.join(SITE_DIR, 'alpine-worker.bundle.js'));
	// A separate classic Worker, not inlined into the TTY bundle: the entry
	// Worker spawns it at net-worker.bundle.js?v=<ASSET_VERSION>.
	copyFile(NET_WORKER_BUNDLE, path.join(SITE_DIR, 'net-worker.bundle.js'));
	writeFile(path.join(SITE_DIR, 'image.json'), image.manifestText, 0o644);

	if (!fs.existsSync(path.join(XTERM_DIR, 'xterm.js')) ||
		!fs.existsSync(path.join(XTERM_DIR, 'xterm.css'))) {
		fail('missing vendored xterm assets in ' + relative(XTERM_DIR));
	}
	for (const name of fs.readdirSync(XTERM_DIR)) {
		const from = path.join(XTERM_DIR, name);
		if (!fs.statSync(from).isFile()) continue;
		copyFile(from, path.join(SITE_DIR, 'vendor', 'xterm', name));
	}
	if (fs.existsSync(COI_SCRIPT)) {
		copyFile(COI_SCRIPT, path.join(SITE_DIR, 'coi-serviceworker.js'));
	}

	for (const entry of image.entries) {
		if (entry.kind !== 'file') continue; // symlinks/dirs live in image.json
		copyFile(
			path.join(image.source.path, entry.path),
			path.join(SITE_DIR, entry.url)
		);
	}

	const files = [];
	const visit = (dir, prefix) => {
		for (const name of fs.readdirSync(dir).sort()) {
			const absolute = path.join(dir, name);
			const stat = fs.statSync(absolute);
			if (stat.isDirectory()) visit(absolute, prefix + name + '/');
			else files.push({
				path: prefix + name,
				bytes: stat.size,
				sha256: sha256(fs.readFileSync(absolute)),
			});
		}
	};
	visit(SITE_DIR, '');
	return files;
}

/* ---- bundle -------------------------------------------------------------- */

async function buildBundle(deps) {
	if (!fs.existsSync(ENTRY)) fail('missing entry: ' + relative(ENTRY));
	mkdirp(BUILD_ROOT);
	const result = await deps.esbuild.build({
		entryPoints: [ENTRY],
		outfile: BUNDLE,
		bundle: true,
		format: 'esm',
		platform: 'browser',
		target: ['chrome110'],
		nodePaths: [DEPS_MODULES],
		inject: [
			path.join(HERE, 'inject-process.mjs'),
			path.join(HERE, 'inject-buffer.mjs'),
		],
		plugins: [browserNodeShims(deps)],
		metafile: true,
		sourcemap: false,
		legalComments: 'none',
		logLevel: 'warning',
	});
	const inputs = Object.keys(result.metafile.inputs);
	const hasInput = (needle) => inputs.some((file) => file.includes(needle));
	for (const [label, needle] of [
		['linux-host.mjs', 'tools/wasm-linux/linux-host.mjs'],
		['vfs.mjs', 'tools/wasm-linux/vfs.mjs'],
		['fs-shim.mjs', 'wasm-alpine-pages/browser/fs-shim.mjs'],
		['tty-state.mjs', 'wasm-alpine-pages/browser/tty-state.mjs'],
		['tty-layout.mjs', 'wasm-alpine-pages/browser/tty-layout.mjs'],
		['net-bridge.mjs', 'wasm-alpine-pages/browser/net-bridge.mjs'],
		['memfs', 'node_modules/memfs/'],
		['buffer polyfill', 'node_modules/buffer/'],
		['path-browserify', 'node_modules/path-browserify/'],
	]) {
		if (!hasInput(needle)) fail('bundle is missing expected input: ' + label);
	}
	return {
		bytes: fs.statSync(BUNDLE).size,
		sha256: sha256(fs.readFileSync(BUNDLE)),
		inputs: inputs.map(relative).sort(),
	};
}

/* ---- nested net worker --------------------------------------------------- */

/*
 * The relay/DoH worker is deliberately a classic Worker (self.onmessage) and
 * a separate file: it keeps its own event loop alive while the TTY Worker is
 * parked in Atomics.wait() inside a guest syscall.  Bundling it separately
 * also keeps the big TTY bundle from re-downloading for network-only changes.
 */
async function buildNetWorker(deps) {
	if (!fs.existsSync(NET_WORKER_ENTRY)) {
		fail('missing net worker: ' + relative(NET_WORKER_ENTRY));
	}
	mkdirp(BUILD_ROOT);
	const result = await deps.esbuild.build({
		entryPoints: [NET_WORKER_ENTRY],
		outfile: NET_WORKER_BUNDLE,
		bundle: true,
		format: 'iife',
		platform: 'browser',
		target: ['chrome110'],
		metafile: true,
		sourcemap: false,
		legalComments: 'none',
		logLevel: 'warning',
	});
	const inputs = Object.keys(result.metafile.inputs);
	if (!inputs.some((file) => file.endsWith('net-worker.js'))) {
		fail('net worker bundle is missing net-worker.js');
	}
	const text = fs.readFileSync(NET_WORKER_BUNDLE, 'utf8');
	// The contract must survive bundling: a relay URL builder (used by both the
	// TCP tunnel and DNS-over-TCP), the DoH accept type, and the DNS-over-TCP
	// framing path itself.
	for (const needle of ['/connect?host=', 'application/dns-json',
		'dnsTcpAttempts', 'dnsReplyProblem']) {
		if (!text.includes(needle)) fail('net worker bundle is missing ' + needle);
	}
	if (/^\s*(?:import|export)\s/m.test(text)) {
		fail('net worker bundle must stay classic (no ESM import/export)');
	}
	return {
		bytes: fs.statSync(NET_WORKER_BUNDLE).size,
		sha256: sha256(fs.readFileSync(NET_WORKER_BUNDLE)),
		inputs: inputs.map(relative).sort(),
	};
}

/* ---- main ---------------------------------------------------------------- */

async function main() {
	ensureDeps();
	const deps = loadDeps();
	log('deps: ' + DEPS_DIR + ' (esbuild ' + deps.esbuildVersion +
		', memfs ' + deps.memfsVersion + ')');

	if (NET_WORKER_ONLY) {
		/* Rebuild only the classic network Worker and republish the two
		 * committed copies.  No image, no TTY bundle, no site: a DNS/relay
		 * change must be verifiable without the wasm toolchain. */
		const netWorker = await buildNetWorker(deps);
		log('net worker: ' + relative(NET_WORKER_BUNDLE) +
			' (' + netWorker.bytes + ' bytes)');
		log('net worker sha256: ' + netWorker.sha256);
		const bytes = fs.readFileSync(NET_WORKER_BUNDLE);
		for (const target of NET_WORKER_PUBLISHED) {
			writeFile(target, bytes, 0o644);
			log('published: ' + relative(target));
		}
		log('OK');
		return;
	}
	log('entry: ' + relative(ENTRY));

	const image = buildImage();
	const bundle = await buildBundle(deps);
	log('bundle: ' + relative(BUNDLE) + ' (' + bundle.bytes + ' bytes)');
	log('bundle sha256: ' + bundle.sha256);
	const netWorker = await buildNetWorker(deps);
	log('net worker: ' + relative(NET_WORKER_BUNDLE) +
		' (' + netWorker.bytes + ' bytes)');
	log('net worker sha256: ' + netWorker.sha256);

	const siteFiles = buildSite(image);
	log('site: ' + relative(SITE_DIR) + ' (' + siteFiles.length + ' files)');

	const info = {
		builtAt: new Date().toISOString(),
		nodeVersion: process.version,
		esbuildVersion: deps.esbuildVersion,
		memfsVersion: deps.memfsVersion,
		entry: relative(ENTRY),
		bundle: relative(BUNDLE),
		bundleBytes: bundle.bytes,
		bundleSha256: bundle.sha256,
		netWorker: relative(NET_WORKER_BUNDLE),
		netWorkerBytes: netWorker.bytes,
		netWorkerSha256: netWorker.sha256,
		image: {
			source: image.source.source,
			sourceKind: image.source.sourceKind,
			entries: image.entries.length,
			manifest: relative(IMAGE_MANIFEST),
			manifestSha256: sha256(image.manifestText),
			busyboxBytes: image.manifest.busybox.bytes,
			busyboxSha256: image.manifest.busybox.sha256,
			apkBytes: image.manifest.apk.bytes,
			apkSha256: image.manifest.apk.sha256,
			apkVersion: image.manifest.apk.version,
			repoIndexBytes: image.manifest.repo.index.bytes,
			repoPackageBytes: image.manifest.repo.packages[0].bytes,
		},
		site: {
			dir: relative(SITE_DIR),
			files: siteFiles,
		},
		inputs: bundle.inputs,
	};
	writeFile(BUILD_INFO, JSON.stringify(info, null, '\t') + '\n', 0o644);

	log('image source: ' + info.image.source + ' (' + info.image.sourceKind + ')');
	log('busybox: ' + info.image.busyboxBytes + ' bytes sha256=' + info.image.busyboxSha256);
	log('apk: ' + info.image.apkBytes + ' bytes sha256=' + info.image.apkSha256 +
		' (' + info.image.apkVersion + ')');
	log('repo: hello-1.0-r0.apk ' + info.image.repoPackageBytes +
		' bytes, index ' + info.image.repoIndexBytes + ' bytes');
	log('image manifest sha256: ' + info.image.manifestSha256);
	log('build info: ' + relative(BUILD_INFO));
	log('site entry: ' + relative(path.join(SITE_DIR, 'alpine.html')));
	log('OK');
}

main().catch((error) => {
	console.error('[build-browser] fatal: ' + ((error && error.stack) || error));
	process.exit(1);
});
