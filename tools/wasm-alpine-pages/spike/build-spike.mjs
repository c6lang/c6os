#!/usr/bin/env node
/*
 * Build the wasm-linux browser spike Worker bundle.
 *
 *   node tools/wasm-alpine-pages/spike/build-spike.mjs
 *
 * esbuild + memfs + path-browserify + buffer are installed under
 * /tmp/alpine-spike-deps (never in the repository).  The bundle is written to
 * build/wasm-alpine-pages/spike/spike-worker.bundle.js and contains the real,
 * unmodified tools/wasm-linux/linux-host.mjs + vfs.mjs.
 *
 * Browser-only Node APIs are replaced at bundle time:
 *   node:fs           -> spike/fs-shim.mjs          (memfs + real stdio fds)
 *   node:path         -> path-browserify
 *   node:crypto       -> spike/crypto-shim.mjs      (Web Crypto)
 *   node:child_process-> spike/child-process-shim.mjs
 *   node:url          -> spike/url-shim.mjs
 *   free process      -> spike/process-shim.mjs     (esbuild --inject)
 *   free Buffer       -> buffer npm polyfill        (esbuild --inject)
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const DEPS_DIR = process.env.SPIKE_DEPS_DIR || '/tmp/alpine-spike-deps';
const DEPS_MODULES = path.join(DEPS_DIR, 'node_modules');
const OUT_DIR = path.join(REPO_ROOT, 'build', 'wasm-alpine-pages', 'spike');
const OUT_FILE = path.join(OUT_DIR, 'spike-worker.bundle.js');
const BUILD_INFO = path.join(OUT_DIR, 'spike-build.json');
const HELLO_WASM = path.join(REPO_ROOT, 'build', 'wasm-linux', 'hello.wasm');
const ENTRY = path.join(HERE, 'entry-worker.mjs');

function log(...args) {
	console.log('[build-spike]', ...args);
}

function fail(message) {
	console.error('[build-spike] ' + message);
	process.exit(1);
}

function sha256(buffer) {
	return createHash('sha256').update(buffer).digest('hex');
}

function relative(file) {
	return path.relative(REPO_ROOT, file).split(path.sep).join('/');
}

function ensureDeps() {
	const marker = path.join(DEPS_MODULES, 'esbuild', 'package.json');
	if (fs.existsSync(marker)) return;
	log('dependency directory missing; installing into ' + DEPS_DIR);
	log('(repository package.json is not touched)');
	fs.mkdirSync(DEPS_DIR, { recursive: true });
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

/* Replace Node builtin imports with browser modules.  This runs before
 * esbuild's default resolver, so no Node builtin is ever loaded. */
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
		name: 'browser-node-shims',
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

async function main() {
	ensureDeps();
	const deps = loadDeps();

	if (!fs.existsSync(HELLO_WASM)) {
		fail(
			'missing ' + relative(HELLO_WASM) +
			'; build the existing wasm-linux hello first ' +
			'(node tools/wasm-linux/check-hello.mjs)'
		);
	}
	fs.mkdirSync(OUT_DIR, { recursive: true });

	log('deps: ' + DEPS_DIR + ' (esbuild ' + deps.esbuildVersion + ', memfs ' +
		deps.memfsVersion + ')');
	log('entry: ' + relative(ENTRY));
	log('hello.wasm: ' + relative(HELLO_WASM) + ' (' +
		fs.statSync(HELLO_WASM).size + ' bytes)');

	const result = await deps.esbuild.build({
		entryPoints: [ENTRY],
		outfile: OUT_FILE,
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

	const bundle = fs.readFileSync(OUT_FILE);
	const hello = fs.readFileSync(HELLO_WASM);
	const inputs = Object.keys(result.metafile.inputs);
	const hasInput = (needle) => inputs.some((file) => file.includes(needle));
	for (const [label, needle] of [
		['linux-host.mjs', 'tools/wasm-linux/linux-host.mjs'],
		['vfs.mjs', 'tools/wasm-linux/vfs.mjs'],
		['fs-shim.mjs', 'wasm-alpine-pages/spike/fs-shim.mjs'],
		['memfs', 'node_modules/memfs/'],
		['buffer polyfill', 'node_modules/buffer/'],
		['path-browserify', 'node_modules/path-browserify/'],
	]) {
		if (!hasInput(needle)) fail('bundle is missing expected input: ' + label);
	}

	const info = {
		builtAt: new Date().toISOString(),
		nodeVersion: process.version,
		esbuildVersion: deps.esbuildVersion,
		memfsVersion: deps.memfsVersion,
		entry: relative(ENTRY),
		bundle: relative(OUT_FILE),
		bundleBytes: bundle.length,
		bundleSha256: sha256(bundle),
		helloWasm: relative(HELLO_WASM),
		helloWasmBytes: hello.length,
		helloWasmSha256: sha256(hello),
		inputs: inputs.map(relative).sort(),
	};
	fs.writeFileSync(BUILD_INFO, JSON.stringify(info, null, '\t') + '\n');

	log('bundle: ' + relative(OUT_FILE) + ' (' + bundle.length + ' bytes)');
	log('bundle sha256: ' + info.bundleSha256);
	log('bundled real host: tools/wasm-linux/linux-host.mjs + vfs.mjs');
	log('bundled browser shims: fs/process/crypto/child_process/url + memfs');
	log('build info: ' + relative(BUILD_INFO));
	log('OK');
}

main().catch((err) => {
	console.error('[build-spike] fatal: ' + ((err && err.stack) || err));
	process.exit(1);
});
