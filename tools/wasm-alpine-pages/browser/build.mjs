#!/usr/bin/env node
/*
 * Build the wasm-alpine browser TTY bundle, minimal image and static site.
 *
 *   node tools/wasm-alpine-pages/browser/build.mjs
 *
 * Outputs (all under build/, nothing is committed):
 *   build/wasm-alpine-pages/browser/alpine-worker.bundle.js
 *   build/wasm-alpine-pages/browser/image/          minimal BusyBox image
 *   build/wasm-alpine-pages/browser/image.json      image manifest
 *   build/wasm-alpine-pages/browser/build-info.json sizes + sha256 evidence
 *   build/wasm-alpine-pages/browser/site/           what check-browser-tty.mjs
 *                                                   serves (bundle, image,
 *                                                   alpine.html + page + xterm)
 *
 * esbuild + memfs + path-browserify + buffer live in /tmp (never in the repo),
 * exactly like tools/wasm-alpine-pages/spike.  The bundle contains the real,
 * unmodified tools/wasm-linux/linux-host.mjs + vfs.mjs.
 *
 * Image reuse: if tools/wasm-alpine-image/image exists (or WASM_ALPINE_IMAGE
 * points at one) it is used as the image source; otherwise a minimal image is
 * generated from build/wasm-linux/sh-async.wasm (BusyBox v1.38.0, ash +
 * 20 applets).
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
const IMAGE_MANIFEST = path.join(BUILD_ROOT, 'image.json');
const BUILD_INFO = path.join(BUILD_ROOT, 'build-info.json');
const ENTRY = path.join(HERE, 'entry-worker.mjs');
const SH_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'sh-async.wasm');
const XTERM_DIR = path.join(REPO_ROOT, 'web', 'vendor', 'xterm');
const COI_SCRIPT = path.join(REPO_ROOT, 'web', 'coi-serviceworker.js');
const DEPS_DIR = process.env.WASM_ALPINE_DEPS_DIR || '/tmp/alpine-spike-deps';
const DEPS_MODULES = path.join(DEPS_DIR, 'node_modules');

/* BusyBox applets verified to exist in build/wasm-linux/sh-async.wasm. */
const APPLETS = [
	'ash', 'awk', 'cat', 'cut', 'echo', 'false', 'grep', 'head', 'ls',
	'mkdir', 'printf', 'pwd', 'rm', 'sed', 'sh', 'sort', 'stat', 'tail',
	'touch', 'tr', 'true', 'uname', 'wc',
];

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

function findExistingImage() {
	const candidates = [];
	if (process.env.WASM_ALPINE_IMAGE) {
		candidates.push(path.resolve(process.env.WASM_ALPINE_IMAGE));
	}
	candidates.push(path.join(REPO_ROOT, 'tools', 'wasm-alpine-image', 'image'));
	for (const candidate of candidates) {
		if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) continue;
		const busybox = path.join(candidate, 'bin', 'busybox');
		const shell = path.join(candidate, 'bin', 'sh');
		if (!fs.existsSync(busybox)) {
			log('ignoring image ' + candidate + ': no bin/busybox');
			continue;
		}
		if (!fs.existsSync(shell)) {
			log('ignoring image ' + candidate + ': no bin/sh');
			continue;
		}
		return candidate;
	}
	return null;
}

function generateMinimalImage() {
	if (!fs.existsSync(SH_WASM)) {
		fail(
			'missing ' + relative(SH_WASM) + '; build the async BusyBox first ' +
			'(e.g. node tools/wasm-v4/check-v4.mjs --build-only, or copy it from ' +
			'build/wasm-linux/)'
		);
	}
	rmrf(IMAGE_DIR);
	mkdirp(path.join(IMAGE_DIR, 'bin'));
	const busybox = fs.readFileSync(SH_WASM);
	writeFile(path.join(IMAGE_DIR, 'bin', 'busybox'), busybox, 0o755);
	for (const applet of APPLETS) {
		const link = path.join(IMAGE_DIR, 'bin', applet);
		try {
			fs.unlinkSync(link);
		} catch {
			// fresh directory: nothing to replace
		}
		fs.symlinkSync('busybox', link);
	}

	writeFile(
		path.join(IMAGE_DIR, 'etc', 'profile'),
		[
			'# Minimal wasm-linux Alpine image profile.',
			'export PATH=/bin:/usr/bin',
			'export HOME=/home/user',
			"export PS1='/ # '",
			'',
		].join('\n'),
		0o644
	);
	writeFile(
		path.join(IMAGE_DIR, 'etc', 'passwd'),
		[
			'root:x:0:0:root:/root:/bin/sh',
			'user:x:1000:1000:user:/home/user:/bin/sh',
			'',
		].join('\n'),
		0o644
	);
	writeFile(path.join(IMAGE_DIR, 'etc', 'hostname'), 'alpine-wasm\n', 0o644);
	// memfs has no device nodes: /dev/null is a zero-length regular file.  The
	// guest can open/read it (EOF) and redirect into it; the file simply grows.
	writeFile(path.join(IMAGE_DIR, 'dev', 'null'), '', 0o666);
	mkdirp(path.join(IMAGE_DIR, 'root'));
	mkdirp(path.join(IMAGE_DIR, 'home', 'user'));
	mkdirp(path.join(IMAGE_DIR, 'tmp'));
	mkdirp(path.join(IMAGE_DIR, 'proc', 'self'));
	// BusyBox ash with FEATURE_SH_STANDALONE re-execs bb_busybox_exec_path
	// ("/proc/self/exe") to run an applet after fork; point that at the real
	// guest busybox.  Relative target so the image also works under a host
	// prefix (the browser's memfs root is guest "/").
	fs.symlinkSync('../../bin/busybox', path.join(IMAGE_DIR, 'proc', 'self', 'exe'));

	return {
		source: relative(SH_WASM),
		sourceKind: 'generated-minimal-image',
	};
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

function buildImage() {
	const existing = findExistingImage();
	let source = null;
	if (existing) {
		source = {
			path: existing,
			source: relative(existing),
			sourceKind: 'reused-tools-image',
		};
		log('reusing image: ' + relative(existing));
	} else {
		const generated = generateMinimalImage();
		source = {
			path: IMAGE_DIR,
			source: generated.source,
			sourceKind: generated.sourceKind,
		};
		log('generated minimal image: ' + relative(IMAGE_DIR) +
			' (' + fs.statSync(path.join(IMAGE_DIR, 'bin', 'busybox')).size + ' byte busybox)');
	}

	const entries = walkImage(source.path);
	const busyboxEntry = entries.find((entry) => entry.path === '/bin/busybox');
	if (!busyboxEntry || busyboxEntry.kind !== 'file') {
		fail('image has no regular /bin/busybox: ' + source.source);
	}
	const busyboxBytes = fs.readFileSync(path.join(source.path, 'bin', 'busybox'));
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
		entries,
	};
	const manifestText = JSON.stringify(manifest, null, '\t') + '\n';
	writeFile(IMAGE_MANIFEST, manifestText, 0o644);
	log('image manifest: ' + relative(IMAGE_MANIFEST) + ' (' + entries.length + ' entries, ' +
		entries.filter((entry) => entry.kind === 'file').length + ' files)');
	return { source, manifest, manifestText, entries };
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
	copyFile(BUNDLE, path.join(SITE_DIR, 'alpine-worker.bundle.js'));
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

/* ---- main ---------------------------------------------------------------- */

async function main() {
	ensureDeps();
	const deps = loadDeps();
	log('deps: ' + DEPS_DIR + ' (esbuild ' + deps.esbuildVersion +
		', memfs ' + deps.memfsVersion + ')');
	log('entry: ' + relative(ENTRY));

	const image = buildImage();
	const bundle = await buildBundle(deps);
	log('bundle: ' + relative(BUNDLE) + ' (' + bundle.bytes + ' bytes)');
	log('bundle sha256: ' + bundle.sha256);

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
		image: {
			source: image.source.source,
			sourceKind: image.source.sourceKind,
			entries: image.entries.length,
			manifest: relative(IMAGE_MANIFEST),
			manifestSha256: sha256(image.manifestText),
			busyboxBytes: image.manifest.busybox.bytes,
			busyboxSha256: image.manifest.busybox.sha256,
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
	log('image manifest sha256: ' + info.image.manifestSha256);
	log('build info: ' + relative(BUILD_INFO));
	log('site entry: ' + relative(path.join(SITE_DIR, 'alpine.html')));
	log('OK');
}

main().catch((error) => {
	console.error('[build-browser] fatal: ' + ((error && error.stack) || error));
	process.exit(1);
});
