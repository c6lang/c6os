#!/usr/bin/env node
/*
 * x64-rootfs-publish.mjs — regenerate `web/x64-alpine/rootfs-version.json`,
 * the version manifest the page reads before it boots the container.
 *
 * ONE CONTAINER, SAME ORIGIN.  The page ships exactly one `/2` container
 * (`image/image-uya.c6img.gz`: the alpine:3.22 rootfs, its own /bin/busybox as
 * the `kind:"image"` row and `uya-agent` as the `kind:"program"` row) and this
 * manifest names it by a RELATIVE, same-origin path.  That is the deliberate
 * half of the old design that changed: GitHub Release download URLs answer
 * without `Access-Control-Allow-Origin` on the final hop (measured 2026-12-08),
 * so they cannot be a browser's download source, and a same-origin Pages file
 * needs no CORS at all.  A relative URL is also prefix-safe: the same manifest
 * works at a server root and under https://<user>.github.io/<repo>/.
 *
 * This tool measures a container file and writes the manifest that points at
 * it, so the publish step is one command and the manifest can never drift from
 * the bytes it names:
 *
 *   node tools/x64-rootfs-publish.mjs \
 *     --file web/x64-alpine/image/image-uya.c6img.gz \
 *     --slot default --version alpine3.22-uya-20261208-4aa8dfa02b00 \
 *     --url ./image/image-uya.c6img.gz --check
 *
 * What it derives, in order:
 *   1. the delivered (gzip) byte count and sha256 -- the integrity gate the
 *      browser checks before it trusts anything;
 *   2. the INFLATED container: size, sha256, `format`, and the docker image
 *      reference it records, parsed with the page's own container reader
 *      (web/x64-alpine/web/image-firmware.mjs), so a manifest can never be
 *      published for a file the page cannot boot;
 *   3. the `version` string, when --version is not given:
 *      `<source-slug>-<source-date>-<sha12>`; content-derived, so a regenerated
 *      rootfs (or a re-lifted module row) always moves it and never moves it
 *      twice for the same bytes.
 *
 * It refuses to write a manifest whose URLs are unusable from a browser: a
 * same-origin `./` path, or an absolute https URL that is anonymous (no
 * credentials, no query string, no token-shaped path segment) on a host that
 * answers CORS.  A GitHub Release *download* URL is refused outright: it
 * redirects to a host that sends no `Access-Control-Allow-Origin` header, so a
 * manifest that named it would describe bytes no visitor can fetch.
 *
 * Existing slots not named by --slot are preserved verbatim.
 *
 * Exit codes: 0 wrote (or, with --check, the file already matches); 1 a bad
 * argument, an unparsable container, or a manifest that would not work.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const MANIFEST_REL = path.join('web', 'x64-alpine', 'rootfs-version.json');
const FIRMWARE_MODULE = path.join(REPO, 'web', 'x64-alpine', 'web', 'image-firmware.mjs');

const FORMAT = 'c6os-rootfs-distribution/1';

/* Hosts proven to answer with `Access-Control-Allow-Origin: *` (measured: see
 * docs / web/x64-alpine/README.md).  A URL on another host is only usable from
 * the page through a CORS-enabled mirror. */
const CORS_HOSTS = [
	'raw.githubusercontent.com',
	'media.githubusercontent.com',
	'objects.githubusercontent.com',
	'cdn.jsdelivr.net',
];
const CORS_SUFFIXES = ['.github.io'];

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const log = (...args) => console.log('[rootfs-publish]', ...args);
const fail = (message) => { throw new Error(message); };

/** `alpine:3.22` -> `alpine3.22`; anything a path segment may carry stays. */
function sourceSlug(source) {
	const slug = String(source || 'rootfs')
		.toLowerCase()
		.replace(/[^a-z0-9.]+/g, '')
		.replace(/^\.+|\.+$/g, '');
	/* A container may record a long provenance string as its source (e.g.
	 * "alpine:3.22-uya (COPY-only: alpine:3.22 + the prebuilt uya-agent)"), and
	 * the version is capped at 64 printable chars by the page's own validator:
	 * clamp the slug so a long source can never build an unusable version. */
	return (slug || 'rootfs').slice(0, 24).replace(/[^a-z0-9]+$/g, '') || 'rootfs';
}

/** YYYYMMDD in UTC from a mtime (the deterministic half of a version id). */
function dateTag(ms) {
	const d = new Date(Number(ms) || Date.now());
	const pad = (n) => String(n).padStart(2, '0');
	return String(d.getUTCFullYear()) + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
}

export function classifyUrl(url) {
	/* A RELATIVE, same-origin path is the default and the preferred form: the
	 * container ships in the Pages artifact next to the page, so the fetch is
	 * same-origin (no CORS negotiation at all) and the manifest works unchanged
	 * under the /<repo>/ prefix.  `..` is refused: a manifest is a page-tree
	 * file and must not describe bytes outside the deployed tree. */
	if (/^\.\//.test(url)) {
		if (url.includes('..')) {
			return { ok: false, reason: 'same-origin path escapes the page'
				+ ' tree (..)', cors: false };
		}
		if (/[\s\x00-\x1f?#]/.test(url)) {
			return { ok: false, reason: 'same-origin path carries a query, fragment or'
				+ ' whitespace (a signed URL is not a versioned address)', cors: false };
		}
		return { ok: true, reason: '', cors: true, sameOrigin: true };
	}
	let parsed;
	try {
		parsed = new URL(url);
	} catch (_) {
		return { ok: false, reason: 'not an absolute URL or a ./ same-origin'
			+ ' path', cors: false };
	}
	if (parsed.protocol !== 'https:') {
		return { ok: false, reason: 'must be https', cors: false };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, reason: 'carries credentials', cors: false };
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, reason: 'carries a query or fragment (a signed URL is'
			+ ' not a versioned address)', cors: false };
	}
	if (/(?:^|\/)(?:[a-z0-9_-]*(?:token|secret|apikey|api-key|key|signature|sig))[a-z0-9_-]*(?:$|\/)/i
		.test(parsed.pathname)) {
		return { ok: false, reason: 'has a token-shaped path segment', cors: false };
	}
	/* GitHub Release downloads redirect to a host with no CORS header on the
	 * final hop (measured 2026-12-08), so a browser cannot fetch them: naming
	 * one as a mirror would only add a candidate that always fails. */
	if (/(?:^|\.)github\.com$/i.test(parsed.hostname)
		&& /^\/[^/]+\/[^/]+\/releases\/download\//.test(parsed.pathname)) {
		return {
			ok: false,
			reason: 'is a GitHub Release download URL, which answers without'
				+ ' Access-Control-Allow-Origin (a browser cannot fetch it)',
			cors: false,
		};
	}
	if (/^api\.github\.com$/i.test(parsed.hostname)
		&& /\/releases\/assets\//.test(parsed.pathname)) {
		return { ok: false, reason: 'is a GitHub API asset URL, which answers without'
			+ ' Access-Control-Allow-Origin (a browser cannot fetch it)', cors: false };
	}
	const host = parsed.hostname.toLowerCase();
	const cors = CORS_HOSTS.includes(host) || CORS_SUFFIXES.some((s) => host.endsWith(s));
	return { ok: true, reason: '', cors };
}

function sameOriginPath(value) {
	return typeof value === 'string' && value.startsWith('./') && !value.includes('..');
}

async function main(argv) {
	const opts = { urls: [], devUrls: [], slot: 'default', check: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--file') opts.file = argv[++i];
		else if (arg === '--slot') opts.slot = argv[++i];
		else if (arg === '--version') opts.version = argv[++i];
		else if (arg === '--source') opts.source = argv[++i];
		else if (arg === '--url') opts.urls.push(argv[++i]);
		else if (arg === '--dev-url') opts.devUrls.push(argv[++i]);
		else if (arg === '--check') opts.check = true;
		else if (arg === '--help' || arg === '-h') {
			console.log('usage: node tools/x64-rootfs-publish.mjs --file <a.c6img.gz>'
				+ ' [--slot default] [--version <id>] [--source <image-ref>]'
				+ ' --url ./image/a.c6img.gz [--url <mirror> ...]'
				+ ' [--dev-url ./image/a.c6img.gz] [--check]');
			return 0;
		} else fail('unknown argument: ' + arg);
	}
	if (!opts.file) fail('--file is required');
	if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(opts.slot)) fail('bad --slot: ' + opts.slot);

	const file = path.resolve(REPO, opts.file);
	const gz = await fsp.readFile(file).catch(() => null);
	if (!gz || !gz.length) fail('cannot read --file: ' + opts.file);
	if (gz[0] !== 0x1f || gz[1] !== 0x8b) fail(opts.file + ' is not a gzip stream');
	let container;
	try {
		container = gunzipSync(gz);
	} catch (err) {
		fail(opts.file + ' does not gunzip: ' + err.message);
	}

	/* Parse with the page's own reader: the manifest may only name a container
	 * this page can boot, and the format/source fields come from the container,
	 * not from a flag someone might get wrong. */
	const { parseFirmwareContainerAny } = await import(pathToFileURL(FIRMWARE_MODULE).href);
	let parsed;
	try {
		parsed = parseFirmwareContainerAny(container);
	} catch (err) {
		fail(opts.file + ' is not a firmware container this page can boot: '
			+ ((err && (err.code ? err.code + ': ' : '') + err.message) || err));
	}
	const stat = await fsp.stat(file);
	const source = opts.source || parsed.manifest.source || '';
	if (!source) fail('no --source and the container records no manifest.source');
	const version = opts.version
		|| (sourceSlug(source) + '-' + dateTag(stat.mtimeMs) + '-' + sha256(gz).slice(0, 12));

	const urls = [];
	let corsOk = 0;
	for (const url of opts.urls) {
		const verdict = classifyUrl(url);
		if (!verdict.ok) fail('--url ' + url + ' is not usable from the page: ' + verdict.reason);
		if (verdict.cors) corsOk += 1;
		urls.push(url);
	}
	if (!urls.length) {
		fail('no --url: a manifest with no download address cannot serve the rootfs');
	}
	if (!corsOk) {
		fail('none of the --url values is CORS-readable from a browser; add a'
			+ ' raw.githubusercontent.com / LFS-media / jsDelivr mirror of the same'
			+ ' bytes (a GitHub Release download URL alone will 404-then-CORS-fail'
			+ ' for every visitor)');
	}
	const devUrls = opts.devUrls.filter(sameOriginPath);
	if (devUrls.length !== opts.devUrls.length) {
		fail('--dev-url must be a relative ./ path inside the page tree');
	}

	/* The container digest goes out as TWO 32-hex keys: a single
	 * `containerSha256` key is an 89-codepoint line in rootfs-version.json,
	 * over the 80-codepoint ceiling, and JSON has no comment syntax to declare
	 * an exemption.  web/rootfs-cache.mjs joins the halves, and refuses a
	 * manifest that carries only one of them. */
	const containerSha2 = sha256(container);
	const asset = {
		slot: opts.slot,
		version,
		sha256: sha256(gz),
		bytes: gz.length,
		encoding: 'gzip',
		urls,
		format: parsed.manifest.format,
		source,
		containerSha256Head: containerSha2.slice(0, 32),
		containerSha256Tail: containerSha2.slice(32),
		containerBytes: container.length,
	};
	if (devUrls.length) asset.devUrls = devUrls;

	const manifestFile = path.join(REPO, MANIFEST_REL);
	const before = await readManifest(manifestFile);
	const assets = (before && before.assets ? before.assets : [])
		.filter((entry) => entry && entry.slot !== opts.slot);
	const doc = {
		format: FORMAT,
		generatedBy: 'tools/x64-rootfs-publish.mjs',
		published: new Date().toISOString().slice(0, 10),
		assets: [asset, ...assets].sort((a, b) => (a.slot === 'default' ? -1
			: b.slot === 'default' ? 1 : a.slot.localeCompare(b.slot))),
	};
	const text = JSON.stringify(doc, null, '\t') + '\n';
	const current = before === null ? null : await fsp.readFile(manifestFile, 'utf8');
	if (current === text) {
		log('unchanged: ' + path.relative(REPO, manifestFile));
		report(asset);
		return 0;
	}
	if (opts.check) {
		/* --check asks a narrower question than "is the text identical": does the
		 * committed manifest still describe THIS file?  The generated date and an
		 * mtime-derived version suffix may legitimately differ (touching the
		 * container or re-running without --version rewrites them), and the
		 * `published` field is metadata, not identity.  What must never drift is
		 * the content hash, the size, the encoding, the download addresses, the
		 * container format/source and the version's hash suffix — those are the
		 * fields the page compares and verifies against. */
		const drift = [];
		if (!before) drift.push('file missing');
		else {
			const row = before.assets.find((entry) => entry && entry.slot === opts.slot);
			if (!row) drift.push('no asset for slot ' + opts.slot);
			else {
				for (const field of ['sha256', 'bytes', 'encoding', 'format', 'source',
					'containerSha256Head', 'containerSha256Tail',
					'containerBytes']) {
					if (row[field] !== asset[field]) {
						drift.push(field + ': ' + JSON.stringify(row[field])
							+ ' != ' + JSON.stringify(asset[field]));
					}
				}
				if (JSON.stringify(row.urls) !== JSON.stringify(asset.urls)) drift.push('urls');
				if (JSON.stringify(row.devUrls || []) !== JSON.stringify(asset.devUrls || [])) drift.push('devUrls');
				if (typeof row.version !== 'string' || !row.version.endsWith(asset.version.slice(-12))) {
					drift.push('version does not carry this container hash');
				}
			}
		}
		if (drift.length) {
			fail(path.relative(REPO, manifestFile) + ' is out of date for ' + opts.slot + ': '
				+ drift.join(', ') + ' (run tools/x64-rootfs-publish.mjs)');
		}
		log('up to date for ' + opts.slot + ': ' + path.relative(REPO, manifestFile));
		report(asset);
		return 0;
	}
	await fsp.writeFile(manifestFile, text);
	log('wrote ' + path.relative(REPO, manifestFile));
	report(asset);
	return 0;
}

async function readManifest(file) {
	const text = await fsp.readFile(file, 'utf8').catch(() => null);
	if (text === null) return null;
	try {
		const doc = JSON.parse(text);
		return doc && typeof doc === 'object' && Array.isArray(doc.assets) ? doc : null;
	} catch (_) {
		return null;
	}
}

function report(asset) {
	log('slot ' + asset.slot + ': version ' + asset.version);
	log('  delivered ' + asset.bytes + ' B gz, sha256 ' + asset.sha256);
	log('  container ' + asset.containerBytes + ' B, sha256 '
		+ asset.containerSha256Head + asset.containerSha256Tail
		+ ', format ' + asset.format + ', source ' + asset.source);
	for (const url of asset.urls) log('  url ' + url + (classifyUrl(url).cors ? '' : '  [no CORS]'));
	if (asset.devUrls) for (const url of asset.devUrls) log('  dev ' + url);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
		console.error('[rootfs-publish] FAIL: ' + ((err && err.message) || err));
		process.exit(1);
	});
}
