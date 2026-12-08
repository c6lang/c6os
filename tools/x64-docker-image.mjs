#!/usr/bin/env node
/*
 * x64-docker-image.mjs — turn ANY x86_64 Docker image (or an existing rootfs /
 * rootfs tarball) into ONE compressed firmware file the page can upload and
 * boot: `<name>_x86_64.c6img.gz`.
 *
 * WHAT IT DOES
 *   1. resolves the input to an amd64 root filesystem
 *        - docker path : docker pull --platform linux/amd64, docker create,
 *                        docker export -> rootfs tar -> extract
 *        - --image-tar : extract a rootfs tarball (docker export / rootfs tar)
 *        - --rootfs    : pack an already-extracted directory, no docker at all
 *   2. walks the rootfs and builds the page's image document (same shape as the
 *      Alpine `build-image.mjs` output):
 *        manifest.format      'c6os-x64-alpine-image/1'
 *        manifest.source      the original ref / URL (or the rootfs path)
 *        manifest.sourceSha256 docker image ID or digest (tar/rootfs sha256)
 *        manifest.blob        'image.bin'
 *        manifest.blobBytes   blob length
 *        manifest.writable    ['/tmp','/var/tmp','/root','/home','/run','/dev/shm']
 *        manifest.entries     [{path,kind,mode,mtimeMs,size?,target?,offset?,bytes?,
 *                              hardlink?}]
 *                             root '/' first, then a sorted depth-first walk;
 *                             files carry offset+bytes into the blob; device /
 *                             fifo / socket nodes become empty files.
 *      and one blob = every regular file's bytes concatenated in entry order.
 *   3. wraps manifest+blob in the single-file container defined in
 *      web/x64-alpine/web/image-firmware.mjs (magic "C6XIMG1\n", u32 LE manifest
 *      length, manifest JSON, blob) and gzips it -> `*.c6img.gz`.
 *
 * HARDLINKS
 *   Docker images hardlink their applets: busybox:1.36.1-uclibc has ~405 names
 *   in /bin pointing at the same inode as /bin/busybox (dev+ino identical,
 *   nlink=405).  Reading each name would pack the 1.2 MB busybox 405 times (a
 *   294 MB blob), so the walk keys every regular file with `nlink > 1` by
 *   `${st.dev}:${st.ino}`: the first path seen (the sorted walk makes that
 *   deterministic) is the payload owner and keeps the blob bytes, and every
 *   later path becomes an ordinary `kind: 'file'` row with `offset: 0,
 *   bytes: 0` plus `hardlink: '<owner path>'`.  Consumers that switch on `kind`
 *   therefore still see a regular file, and a reader that does not know the
 *   field still gets a valid (if empty) file.  image-firmware.mjs validates the
 *   field (absolute path, existing non-hardlink file target, no payload) and
 *   vfs.mjs aliases the target's bytes, so /bin/echo and /bin/busybox stat and
 *   read identically.
 *
 * INPUT FORMS (see normalizeImageRef())
 *   alpine:3.22
 *   docker.io/library/alpine:3.22
 *   ghcr.io/org/img:tag
 *   registry.example.com:5000/team/app@sha256:<64 hex>
 *   docker://ghcr.io/org/img:tag
 *   https://ghcr.io/v2/org/img/manifests/v1.0
 *   https://ghcr.io/v2/org/img/manifests/sha256:<64 hex>
 *   <anything else> is rejected cleanly (no silent guessing).
 *   The page itself is served over HTTP, so an image *tarball* URL is not
 *   fetched here; download it and pass --image-tar, or pass --rootfs.
 *
 * USAGE
 *   node tools/x64-docker-image.mjs <ref|url> [options]
 *   node tools/x64-docker-image.mjs --rootfs <dir> [options]
 *   node tools/x64-docker-image.mjs --image-tar <file.tar> [options]
 *
 * OPTIONS
 *   --ref <ref|url>        same as the positional argument
 *   --out <file.c6img.gz>  output file (default <repo>_<tag>_x86_64.c6img.gz)
 *   --rootfs <dir>         pack an existing rootfs directory, skip docker
 *   --image-tar <file>     extract this rootfs tarball, skip docker
 *   --no-pull              use the local image only (no docker pull)
 *   --keep                 keep the extracted rootfs under /tmp/c6os-docker-pack
 *   --docker <path>        docker executable (default $DOCKER or "docker")
 *   --tar <path>           tar executable (default $TAR or "tar")
 *   --gzip-level <1-9>     gzip level (default 6)
 *   --max-bytes <n|K|M|G>  abort if the packed blob would exceed n bytes
 *                          (also guards the tar size); default: no limit
 *   --source <label>       override manifest.source
 *   --generated-at <iso>   pin manifest.generatedAt (default: the wall clock,
 *                          which makes the sha256 change on every run)
 *   --json                 print one machine-readable JSON summary object
 *   --help                 this text
 *
 * NOTES
 *   - Registry pulls need the *docker daemon* to reach the registry.  If the
 *     daemon sits behind a proxy, configure dockerd (HTTPS_PROXY in the daemon
 *     environment, or ~/.docker/config.json "proxies") — this tool shells out to
 *     docker, so HTTPS_PROXY in *this* process only affects docker CLI plugins,
 *     not the daemon's registry traffic.
 *   - `docker export` tars are extracted with the system tar, preserving modes
 *     and symlinks.  As a non-root user device nodes cannot be created; GNU tar
 *     leaves empty regular-file placeholders, and any real special node is
 *     recorded as an empty file by the walker (never opened: reading a FIFO
 *     would block).
 *   - Temp state lives in /tmp/c6os-docker-pack/ and is removed unless --keep
 *     (also on SIGINT/SIGTERM).  Budget roughly twice the image size of free
 *     space there: the exported tar plus the extracted rootfs.  The container
 *     created for the export is always removed.
 *   - Memory: the blob is assembled in RAM.  Very large images (multi-GB
 *     rootfs) need that much memory; use --max-bytes to refuse them up front.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createGzip } from 'node:zlib';
import {
	FIRMWARE_FORMAT,
	FIRMWARE_HEADER_BYTES,
	FIRMWARE_WRITABLE,
	serializeFirmwareContainer,
} from '../web/x64-alpine/web/image-firmware.mjs';

/** Scratch root for pulled images, tars and extracted rootfs trees. */
export const TEMP_ROOT = '/tmp/c6os-docker-pack';

const DEFAULT_GZIP_LEVEL = 6;
const DEFAULT_OUT_SUFFIX = '_x86_64.c6img.gz';

/* ------------------------------------------------------------------ refs -- */

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST_RE = /^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[0-9a-fA-F]{32,}$/;
const REPO_SEGMENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::[0-9]{1,5})?$/;

function refFail(message) {
	const err = new Error(`image reference: ${message}`);
	err.code = 'EBADREF';
	throw err;
}

function checkRepository(repository) {
	if (!repository) refFail('empty repository name');
	for (const seg of repository.split('/')) {
		if (!REPO_SEGMENT_RE.test(seg)) {
			refFail(
				`invalid repository segment ${JSON.stringify(seg)} in ${JSON.stringify(repository)} ` +
					'(lowercase alphanumerics with ".", "_", "__" or "-" separators)'
			);
		}
	}
	return repository;
}

function checkTag(tag) {
	if (!TAG_RE.test(tag)) refFail(`invalid tag ${JSON.stringify(tag)} (expected [A-Za-z0-9_][A-Za-z0-9_.-]{0,127})`);
	return tag;
}

function checkDigest(digest) {
	if (!DIGEST_RE.test(digest) || !/^[a-z0-9]+:[0-9a-fA-F]/.test(digest)) {
		refFail(`invalid digest ${JSON.stringify(digest)} (expected <algorithm>:<hex>)`);
	}
	const hex = digest.slice(digest.indexOf(':') + 1);
	if (digest.startsWith('sha256:') && hex.length !== 64) refFail(`sha256 digest must have 64 hex chars: ${JSON.stringify(digest)}`);
	if (!/^[0-9a-fA-F]+$/.test(hex)) refFail(`digest hex is not hexadecimal: ${JSON.stringify(digest)}`);
	return digest.toLowerCase().startsWith('sha256:') ? `sha256:${hex.toLowerCase()}` : `${digest.split(':')[0].toLowerCase()}:${hex.toLowerCase()}`;
}

function finishRef(input, nameRef, registry, repository, tag, digest, kind) {
	const normalized = `${registry}/${repository}${digest ? `@${digest}` : `:${tag}`}`;
	return {
		input,
		/** what `docker pull/create` should be handed (original spelling, minus docker://) */
		ref: nameRef,
		registry,
		repository,
		tag: digest ? null : tag,
		digest,
		/** canonical `registry/repo(:tag|@digest)` for display and file naming */
		normalized,
		kind,
	};
}

/** Split `<name>[:tag][@digest]` into its pieces (no validation yet). */
function splitRefTail(nameRef) {
	let name = nameRef;
	let digest = null;
	let tag = null;
	const at = name.indexOf('@');
	if (at >= 0) {
		if (name.indexOf('@', at + 1) >= 0) refFail(`more than one "@" in ${JSON.stringify(nameRef)}`);
		digest = name.slice(at + 1);
		name = name.slice(0, at);
	}
	const slash = name.lastIndexOf('/');
	const colon = name.lastIndexOf(':');
	if (colon > slash) {
		tag = name.slice(colon + 1);
		name = name.slice(0, colon);
	}
	return { name, tag, digest };
}

/**
 * Normalize any accepted input to `{ref, registry, repository, tag, digest,
 * normalized, kind}`.
 *
 * Throws an Error with `code === 'EBADREF'` for anything unsupported; never
 * silently reinterprets a URL as a local path or vice versa.
 */
export function normalizeImageRef(input) {
	if (typeof input !== 'string') refFail('input must be a string');
	const raw = input.trim();
	if (!raw) refFail('input is empty');
	if (/[\u0000-\u0020\u007f]/.test(raw)) refFail(`input contains whitespace or control characters: ${JSON.stringify(raw)}`);
	if (/[?#]/.test(raw)) refFail(`input must not contain a query string or fragment: ${JSON.stringify(raw)}`);

	/* registry manifest URL: https://<registry>/v2/<repo>/manifests/<tag|digest> */
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
		if (!/^docker:\/\//i.test(raw)) return normalizeManifestUrl(raw);
	}

	const stripped = raw.replace(/^docker:\/\//i, '');
	const { name, tag, digest } = splitRefTail(stripped);
	if (!name) refFail(`no repository name in ${JSON.stringify(raw)}`);
	/* `repo@sha256:...` and `repo:tag@sha256:...` are both fine; the digest
	 * wins for identity and the tag is kept for display only. */
	let registry = 'docker.io';
	let repository = name;
	const parts = name.split('/');
	if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost')) {
		registry = parts.shift();
		repository = parts.join('/');
		if (!REGISTRY_RE.test(registry)) refFail(`invalid registry host ${JSON.stringify(registry)}`);
	}
	checkRepository(repository);
	if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
	const finalTag = digest ? null : checkTag(tag ?? 'latest');
	const finalDigest = digest ? checkDigest(digest) : null;
	return finishRef(raw, stripped, registry, repository, finalTag, finalDigest, 'ref');
}

/**
 * Loose validation for a *local* docker image spec: the local daemon is the
 * authority, so this only rejects input docker could never accept — empty
 * strings, whitespace/control characters, and query/fragment markers.  Bare
 * image IDs (`9bf0751cbb6f`), `sha256:<64 hex>` IDs and local-only names that
 * no registry knows are all left for `docker image inspect` to accept/reject.
 *
 * Throws an Error with `code === 'EUSAGE'` (the callers map that to exit 2).
 */
export function parseLocalImageSpec(raw) {
	const usageFail = (message) => {
		const err = new Error(`image reference: ${message}`);
		err.code = 'EUSAGE';
		throw err;
	};
	if (typeof raw !== 'string') usageFail('input must be a string');
	if (!raw) usageFail('input is empty');
	if (/[\u0000-\u0020\u007f]/.test(raw)) usageFail(`input contains whitespace or control characters: ${JSON.stringify(raw)}`);
	if (/[?#]/.test(raw)) usageFail(`input must not contain a query string or fragment: ${JSON.stringify(raw)}`);
	return raw;
}

/**
 * Ask the local docker daemon whether `raw` resolves to an image, *without*
 * pulling or normalizing the reference.  Returns `{found, id, shortId}`;
 * a "no such image" answer is a plain miss, while a broken docker client
 * surfaces as the usual `EDOCKER` error.
 *
 * `opts.docker` overrides the docker executable (tests/`--docker`).
 */
export function probeLocalImage(raw, opts = {}) {
	if (opts.docker) executables.docker = opts.docker;
	let out;
	try {
		out = runDocker(['image', 'inspect', '--format', '{{.Id}}', raw], {
			options: opts.timeoutMs ? { timeout: opts.timeoutMs } : {},
		});
	} catch (err) {
		/* a non-zero exit is "not here" (docker prints "No such image"); a
		 * spawn failure (/docker missing, daemon down) is a real error */
		if (typeof err?.status === 'number') return { found: false, id: null, shortId: null };
		throw err;
	}
	const id = String(out || '').trim().split('\n')[0].trim();
	if (!/^sha256:[0-9a-f]{64}$/i.test(id) && !/^[0-9a-f]{12,64}$/i.test(id)) return { found: false, id: null, shortId: null };
	const hex = id.replace(/^sha256:/i, '');
	return { found: true, id, shortId: hex.slice(0, 12) };
}

function normalizeManifestUrl(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		refFail(`not a valid URL: ${JSON.stringify(raw)}`);
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		refFail(`unsupported URL scheme ${JSON.stringify(url.protocol)} (expected https:// or http://)`);
	}
	if (!url.host) refFail(`URL has no host: ${JSON.stringify(raw)}`);
	const m = /^\/v2\/(.+)\/manifests\/([^/]+)\/?$/.exec(url.pathname);
	if (!m) {
		refFail(
			`not a registry manifest URL (expected https://<registry>/v2/<repo>/manifests/<tag-or-digest>): ` +
				JSON.stringify(raw)
		);
	}
	const repository = checkRepository(m[1]);
	let ident;
	try {
		ident = decodeURIComponent(m[2]);
	} catch {
		ident = m[2];
	}
	if (!REGISTRY_RE.test(url.host)) refFail(`invalid registry host ${JSON.stringify(url.host)}`);
	const refName = `${url.host}/${repository}`;
	if (/^[a-z0-9]+:[0-9a-fA-F]+$/.test(ident)) {
		const digest = checkDigest(ident);
		return finishRef(raw, `${refName}@${digest}`, url.host, repository, null, digest, 'url');
	}
	const tag = checkTag(ident);
	return finishRef(raw, `${refName}:${tag}`, url.host, repository, tag, null, 'url');
}

/* ---------------------------------------------------------------- packing -- */

/** Indirection so tests (and --docker/--tar) can override the executables. */
const executables = { docker: null, tar: null };

/* precedence: --docker/--tar flag, then $DOCKER/$TAR, then the plain name */
function dockerBin() {
	return executables.docker || process.env.DOCKER || 'docker';
}

function tarBin() {
	return executables.tar || process.env.TAR || 'tar';
}

function runDocker(args, opts = {}) {
	const bin = dockerBin();
	try {
		return execFileSync(bin, args, {
			encoding: 'utf8',
			stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
			maxBuffer: 64 * 1024 * 1024,
			...opts.options,
		});
	} catch (err) {
		const stderr = String(err.stderr || '').trim();
		const status = err.status ?? '?';
		const hints = [];
		if (/docker daemon|Cannot connect|connection refused/i.test(stderr)) {
			hints.push('is the docker daemon running and on DOCKER_HOST?');
		}
		if (/proxy|TLS handshake|timeout|no such host|i\/o timeout|proxyconnect/i.test(stderr)) {
			hints.push('registry unreachable — configure the proxy/mirror on the docker *daemon*, or use --rootfs/--image-tar');
		}
		if (/pull access denied|unauthorized|authentication required/i.test(stderr)) {
			hints.push('registry auth — docker login, or use a local image with --no-pull');
		}
		if (args[0] === 'pull' && hints.length === 0) {
			hints.push('the daemon could not fetch the image (see its output above) — fix the daemon proxy/mirror, use --no-pull with a local image, or pass --rootfs/--image-tar');
		}
		const label = ['image', 'container', 'network', 'volume', 'system'].includes(args[0]) && args[1] && !args[1].startsWith('-') ? `${args[0]} ${args[1]}` : args[0];
		const err2 = new Error(
			`docker ${label} failed (exit ${status})` +
				(hints.length ? `: ${hints.join('; ')}` : '') +
				(stderr ? `\n${stderr}` : '')
		);
		err2.code = 'EDOCKER';
		err2.status = status;
		throw err2;
	}
}

function sha256File(file) {
	const hash = createHash('sha256');
	const fd = fs.openSync(file, 'r');
	try {
		const buf = Buffer.allocUnsafe(1 << 20);
		let n;
		while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest('hex');
}

function sha256Hex(text) {
	return createHash('sha256').update(text).digest('hex');
}

/**
 * Walk `rootDir` into manifest rows (sorted, depth-first, root first) and build
 * the contiguous blob.  Files are read in entry order; device/fifo/socket nodes
 * and unreadable files become empty rows so paths still resolve.
 *
 * Hardlinks are deduplicated: a regular file with more than one link is keyed by
 * `${dev}:${ino}`, the first path seen owns the payload and every later path
 * becomes a `kind: 'file'` row with `hardlink` set to that owner and no bytes in
 * the blob (see the HARDLINKS note at the top of this file).
 */
export function packRootfs(rootDir, opts = {}) {
	let rootStat;
	try {
		rootStat = fs.statSync(rootDir);
	} catch (err) {
		const e = new Error(`rootfs not found: ${rootDir} (${err.code || err.message})`);
		e.code = 'ENOROOTFS';
		throw e;
	}
	if (!rootStat.isDirectory()) {
		const e = new Error(`rootfs is not a directory: ${rootDir}`);
		e.code = 'ENOROOTFS';
		throw e;
	}
	const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 0;
	const rootMtimeMs = Number.isFinite(rootStat.mtimeMs) ? Math.floor(rootStat.mtimeMs) : 1700000000000;

	const entries = [{ path: '/', kind: 'dir', mode: 0o755, mtimeMs: rootMtimeMs }];
	/* `${dev}:${ino}` -> first guest path seen for that inode.  The sorted walk
	 * makes the owner deterministic; only regular files with nlink > 1 take part,
	 * so an ordinary rootfs never touches this map. */
	const hardlinkOwners = new Map();

	function walk(dir, rel) {
		let names;
		try {
			names = fs.readdirSync(dir).sort();
		} catch (err) {
			const e = new Error(`cannot read directory ${dir}: ${err.code || err.message}`);
			e.code = 'EREAD';
			throw e;
		}
		for (const name of names) {
			const abs = path.join(dir, name);
			const p = `${rel}/${name}`;
			let st;
			try {
				st = fs.lstatSync(abs);
			} catch {
				continue; /* vanished between readdir and lstat; skip like tar would */
			}
			const mode = st.mode & 0o7777;
			if (st.isDirectory()) {
				entries.push({ path: p, kind: 'dir', mode: mode || 0o755, mtimeMs: Math.floor(st.mtimeMs) });
				walk(abs, p);
			} else if (st.isSymbolicLink()) {
				let target;
				try {
					target = fs.readlinkSync(abs);
				} catch {
					continue;
				}
				entries.push({ path: p, kind: 'symlink', mode: 0o777, target, mtimeMs: Math.floor(st.mtimeMs) });
			} else if (st.isFile()) {
				const linkKey = st.nlink > 1 && st.ino > 0 ? `${st.dev}:${st.ino}` : null;
				const owner = linkKey ? hardlinkOwners.get(linkKey) : undefined;
				if (owner !== undefined) {
					/* A later name for an inode already packed: regular file row,
					 * real mode/size/mtime, no payload of its own. */
					entries.push({
						path: p,
						kind: 'file',
						mode,
						size: st.size,
						mtimeMs: Math.floor(st.mtimeMs),
						hardlink: owner,
					});
				} else {
					if (linkKey) hardlinkOwners.set(linkKey, p);
					entries.push({ path: p, kind: 'file', mode, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
				}
			} else {
				/* device/fifo/socket: never open it (a FIFO read would block),
				 * record an empty file so the path still resolves in the VFS. */
				entries.push({ path: p, kind: 'file', mode, size: 0, mtimeMs: Math.floor(st.mtimeMs), special: true });
			}
		}
	}
	walk(rootDir, '');

	const chunks = [];
	let offset = 0;
	for (const e of entries) {
		if (e.kind !== 'file') continue;
		/* A hardlink names its owner instead of carrying bytes: no offset window,
		 * nothing appended to the blob, and the walker's size is left alone (it is
		 * the real file size, which is what stat(2) must report). */
		if (e.hardlink) {
			e.offset = 0;
			e.bytes = 0;
			continue;
		}
		let data = Buffer.alloc(0);
		if (!e.special) {
			try {
				data = fs.readFileSync(path.join(rootDir, e.path));
			} catch {
				data = Buffer.alloc(0);
				e.special = true;
			}
		}
		if (maxBytes > 0 && offset + data.length > maxBytes) {
			const err = new Error(
				`rootfs exceeds --max-bytes ${maxBytes}: ${e.path} would push the blob to ${offset + data.length} bytes`
			);
			err.code = 'EMAXBYTES';
			throw err;
		}
		e.size = e.special ? 0 : data.length;
		e.offset = offset;
		e.bytes = data.length;
		offset += data.length;
		chunks.push(data);
	}
	const blob = Buffer.concat(chunks);

	const sourceSha256 =
		opts.sourceSha256 ??
		(opts.sourceTar && fs.existsSync(opts.sourceTar) ? sha256File(opts.sourceTar) : sha256Hex(`rootfs:${rootDir}`));
	const manifest = {
		format: FIRMWARE_FORMAT,
		source: opts.source ?? rootDir,
		sourceSha256,
		generatedAt: opts.generatedAt ?? new Date().toISOString(),
		blob: 'image.bin',
		blobBytes: blob.length,
		writable: [...(opts.writable ?? FIRMWARE_WRITABLE)],
		entries,
	};
	const counts = {
		entries: entries.length,
		dirs: entries.filter((e) => e.kind === 'dir').length,
		files: entries.filter((e) => e.kind === 'file').length,
		/* informational: hardlinks are files too, they just share a payload */
		hardlinks: entries.filter((e) => e.hardlink).length,
		symlinks: entries.filter((e) => e.kind === 'symlink').length,
	};
	return { manifest, blob, counts };
}

/* --------------------------------------------------------------- firmware -- */

/**
 * Build the uncompressed container bytes and write the gzipped firmware file.
 * @returns {Promise<{bytes:number, sha256:string, containerBytes:number, manifestBytes:number}>}
 */
export async function writeFirmware(outPath, manifest, blob, level = DEFAULT_GZIP_LEVEL) {
	if (!Number.isInteger(level) || level < 1 || level > 9) {
		const e = new Error(`--gzip-level must be an integer 1..9, got ${JSON.stringify(level)}`);
		e.code = 'EBADLEVEL';
		throw e;
	}
	const container = serializeFirmwareContainer(manifest, blob);
	const payload = Buffer.from(container.buffer, container.byteOffset, container.byteLength);
	const manifestBytes = payload.length - FIRMWARE_HEADER_BYTES - blob.length;
	const absOut = path.resolve(outPath);
	fs.mkdirSync(path.dirname(absOut), { recursive: true });

	const hash = createHash('sha256');
	let bytes = 0;
	const gzip = createGzip({ level });
	const tap = async function* (source) {
		for await (const chunk of source) {
			bytes += chunk.length;
			hash.update(chunk);
			yield chunk;
		}
	};
	/* write beside the destination and rename, so an interrupted or failed run
	 * never leaves a half-written .c6img.gz that looks uploadable */
	const partial = `${absOut}.part-${process.pid}`;
	try {
		await pipeline(Readable.from([payload]), gzip, tap, fs.createWriteStream(partial));
		fs.renameSync(partial, absOut);
	} catch (err) {
		try {
			fs.rmSync(partial, { force: true });
		} catch {
			/* ignore */
		}
		throw err;
	}
	return { bytes, sha256: hash.digest('hex'), containerBytes: payload.length, manifestBytes };
}

/* ------------------------------------------------------------------ docker -- */

/* ---------------------------------------------------------- cleanup state -- */

/*
 * Containers and temp trees that must not survive this process, even when it is
 * interrupted (Ctrl-C during a multi-GB pull/export).  Handlers are installed
 * lazily, the first time we own something, so importing the module is inert.
 */
const activeContainers = new Set();
const activeTempDirs = new Set();
let cleanupHandlersInstalled = false;

function installCleanupHandlers() {
	if (cleanupHandlersInstalled) return;
	cleanupHandlersInstalled = true;
	const purge = () => {
		for (const dir of activeTempDirs) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
		activeTempDirs.clear();
		for (const cid of activeContainers) {
			try {
				execFileSync(dockerBin(), ['rm', '-f', cid], { stdio: 'ignore', timeout: 60000 });
			} catch {
				/* ignore */
			}
		}
		activeContainers.clear();
	};
	process.on('exit', purge);
	for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(sig, () => {
			purge();
			process.exit(sig === 'SIGINT' ? 130 : 143);
		});
	}
}

function ownContainer(cid) {
	if (!cid) return cid;
	activeContainers.add(cid);
	installCleanupHandlers();
	return cid;
}

function releaseContainer(cid) {
	activeContainers.delete(cid);
}

function ownTempDir(dir) {
	if (!dir) return dir;
	activeTempDirs.add(dir);
	installCleanupHandlers();
	return dir;
}

function releaseTempDir(dir) {
	activeTempDirs.delete(dir);
}

function ensureDir(dir) {
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function tempDir(prefix) {
	const root = fs.existsSync('/tmp') && process.platform !== 'win32' ? TEMP_ROOT : path.join(os.tmpdir(), 'c6os-docker-pack');
	ensureDir(root);
	return ownTempDir(fs.mkdtempSync(path.join(root, `${prefix}-`)));
}

function rmTree(dir, keep) {
	if (!dir) return;
	if (keep) return;
	releaseTempDir(dir);
	try {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	} catch {
		/* best effort: never fail a good pack because cleanup hiccuped */
	}
}

/**
 * Extract a rootfs tarball into `destDir` with system tar.
 * As non-root, device nodes cannot be created: GNU tar then leaves empty
 * regular-file placeholders, which is exactly what the walker wants.  If tar
 * fails only on such nodes we accept the result; anything else is fatal.
 */
export function extractRootfsTar(tarPath, destDir, opts = {}) {
	ensureDir(destDir);
	const bin = opts.tar || tarBin();
	let stderr = '';
	try {
		execFileSync(bin, ['-C', destDir, '-xf', tarPath, '--no-same-owner', '--numeric-owner'], {
			stdio: ['ignore', 'pipe', 'pipe'],
			encoding: 'utf8',
			maxBuffer: 64 * 1024 * 1024,
			...opts.options,
		});
	} catch (err) {
		stderr = String(err.stderr || '').trim();
		const benign = /Cannot mknod|Operation not permitted|Cannot utime|Cannot change ownership|Cannot chown/i;
		const lines = stderr.split('\n').filter((l) => l.trim());
		const onlyNodeProblems = lines.length > 0 && lines.every((l) => benign.test(l));
		if (!onlyNodeProblems) {
			const e = new Error(`tar failed to extract ${tarPath}${stderr ? `:\n${stderr}` : ` (exit ${err.status})`}`);
			e.code = 'ETAR';
			throw e;
		}
	}
	const listing = fs.readdirSync(destDir);
	if (listing.length === 0) {
		const e = new Error(`tar produced an empty rootfs from ${tarPath}`);
		e.code = 'ETAR';
		throw e;
	}
	return destDir;
}

/** `docker inspect` JSON for an image reference (or id). */
export function inspectImage(ref) {
	const out = runDocker(['image', 'inspect', ref]);
	let parsed;
	try {
		parsed = JSON.parse(out);
	} catch (err) {
		const e = new Error(`cannot parse docker image inspect output for ${ref}: ${err.message}`);
		e.code = 'EDOCKER';
		throw e;
	}
	if (!Array.isArray(parsed) || parsed.length === 0) {
		const e = new Error(`docker image inspect returned nothing for ${ref}`);
		e.code = 'EDOCKER';
		throw e;
	}
	const img = parsed[0];
	const repoDigest = Array.isArray(img.RepoDigests) && img.RepoDigests.length > 0 ? img.RepoDigests[0] : null;
	const digestHex = repoDigest && repoDigest.includes('@')
		? repoDigest.slice(repoDigest.lastIndexOf('@') + 1).replace(/^sha256:/, '')
		: null;
	const idHex = typeof img.Id === 'string' ? img.Id.replace(/^sha256:/, '') : null;
	return {
		id: img.Id ?? null,
		os: img.Os ?? null,
		architecture: img.Architecture ?? null,
		variant: img.Variant ?? null,
		repoDigest,
		digestHex,
		sha256: digestHex || idHex,
	};
}

/**
 * Pull (unless disabled), export and extract an image into a fresh rootfs dir.
 * Returns `{rootfs, image, pulled, cleanup}`; `cleanup()` removes the temp tree.
 */
export function exportDockerRootfs(refInfo, opts = {}) {
	if (opts.docker) executables.docker = opts.docker;
	const dir = tempDir(sanitizeName(refInfo.repository.split('/').pop() || 'image'));
	const cleanup = () => rmTree(dir, opts.keep);
	try {
		if (!opts.noPull) {
			/* inherit stdio so the user sees layer progress */
			runDocker(['pull', '--platform', 'linux/amd64', refInfo.ref], { stdio: ['ignore', 'inherit', 'inherit'], options: {} });
		}
		let image;
		try {
			image = inspectImage(refInfo.ref);
		} catch (err) {
			const e = new Error(
				`image ${refInfo.ref} is not available locally${opts.noPull ? ' (--no-pull)' : ''}\n${err.message}`
			);
			e.code = 'ENOIMAGE';
			throw e;
		}
		if (image.os && image.os !== 'linux') {
			const e = new Error(`image ${refInfo.ref} is ${image.os}/${image.architecture}, expected linux/amd64`);
			e.code = 'EBADARCH';
			throw e;
		}
		if (image.architecture && image.architecture !== 'amd64') {
			const e = new Error(
				`image ${refInfo.ref} is linux/${image.architecture}${image.variant ? `/${image.variant}` : ''}, expected linux/amd64`
			);
			e.code = 'EBADARCH';
			throw e;
		}
		const cid = String(runDocker(['create', '--platform', 'linux/amd64', refInfo.ref, 'true'], {})).trim();
		if (!/^[0-9a-f]{12,}$/.test(cid)) {
			const e = new Error(`docker create returned an unexpected container id: ${JSON.stringify(cid)}`);
			e.code = 'EDOCKER';
			throw e;
		}
		ownContainer(cid);
		const tarPath = path.join(dir, 'rootfs.tar');
		try {
			runDocker(['export', '-o', tarPath, cid], { stdio: ['ignore', 'inherit', 'inherit'], options: {} });
		} finally {
			try {
				runDocker(['rm', '-f', cid], {});
				releaseContainer(cid);
			} catch {
				/* container may already be gone; never mask the real error */
			}
		}
		const tarBytes = fs.statSync(tarPath).size;
		if (opts.maxBytes > 0 && tarBytes > opts.maxBytes * 1.05 + (16 << 20)) {
			const e = new Error(`exported rootfs tar is ${tarBytes} bytes, larger than --max-bytes ${opts.maxBytes}`);
			e.code = 'EMAXBYTES';
			throw e;
		}
		const rootfs = path.join(dir, 'rootfs');
		extractRootfsTar(tarPath, rootfs, { tar: opts.tar, options: opts.tarOptions });
		return { rootfs, tarPath, tarBytes, image, tempDir: dir, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}

/* ------------------------------------------------------------------- misc -- */

/** `1`, `512`, `512K`, `2M`, `3G` -> bytes. */
export function parseBytes(value, what = 'bytes') {
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || value < 0) throw new Error(`${what}: expected a non-negative number`);
		return Math.floor(value);
	}
	const m = /^(\d+(?:\.\d+)?)\s*([KkMmGgTt])?[Bb]?$/.exec(String(value).trim());
	if (!m) throw new Error(`${what}: cannot parse size ${JSON.stringify(value)} (use e.g. 512M)`);
	const mult = { k: 1 << 10, m: 1 << 20, g: 1 << 30, t: 1 << 40 }[(m[2] || '').toLowerCase()] ?? 1;
	return Math.floor(Number(m[1]) * mult);
}

/**
 * An ISO-8601 instant for `manifest.generatedAt`, normalised to UTC with
 * milliseconds (`Date.prototype.toISOString`).  Pinning it is what makes two
 * builds of the same input byte-identical; the wall clock otherwise moves the
 * field and the gzip length by a few bytes on every run.
 */
export function parseGeneratedAt(value, what = '--generated-at') {
	const text = String(value ?? '').trim();
	const ms = Date.parse(text);
	if (!text || Number.isNaN(ms)) {
		throw new Error(`${what}: cannot parse date ${JSON.stringify(value)} (use an ISO-8601 instant, e.g. 2026-12-08T04:06:58.329Z)`);
	}
	return new Date(ms).toISOString();
}

function sanitizeName(name) {
	const clean = String(name || 'image').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
	return clean || 'image';
}

/** Default output filename for a resolved ref (or rootfs/tar label). */
export function defaultOutPath(refInfo, cwd = process.cwd()) {
	const repo = sanitizeName((refInfo.repository || 'image').split('/').pop());
	const tag = refInfo.digest ? refInfo.digest.slice(refInfo.digest.indexOf(':') + 1).slice(0, 12) : sanitizeName(refInfo.tag || 'latest');
	return path.resolve(cwd, `${repo}_${tag}${DEFAULT_OUT_SUFFIX}`);
}



/* -------------------------------------------------------------------- CLI -- */

const USAGE = `usage: node tools/x64-docker-image.mjs <ref|url> [options]
       node tools/x64-docker-image.mjs --rootfs <dir> [options]
       node tools/x64-docker-image.mjs --image-tar <file.tar> [options]

  <ref|url>             alpine:3.22 | docker.io/library/alpine:3.22 |
                        ghcr.io/org/img:tag | docker://<ref> |
                        https://<registry>/v2/<repo>/manifests/<tag-or-digest>
  --out <file>          output .c6img.gz (default <repo>_<tag>_x86_64.c6img.gz)
  --rootfs <dir>        pack an existing rootfs directory (no docker)
  --image-tar <file>    extract and pack this rootfs tarball (no docker)
  --no-pull             only use an image that is already local
  --keep                keep the extracted rootfs for debugging
  --docker <path>       docker executable (default "docker" or $DOCKER)
  --tar <path>          tar executable (default "tar" or $TAR)
  --gzip-level <1-9>    gzip level (default 6)
  --max-bytes <n|K|M|G> abort if the packed blob would exceed this size
  --source <label>      override manifest.source
  --generated-at <iso>  pin manifest.generatedAt (default: the wall clock, so
                        two runs differ by a few bytes and the sha moves)
  --json                print a machine-readable JSON summary
  --help                this text
`;

function parseArgs(argv) {
	const opts = {
		ref: null,
		out: null,
		rootfs: null,
		imageTar: null,
		noPull: false,
		keep: false,
		docker: null,
		tar: null,
		gzipLevel: DEFAULT_GZIP_LEVEL,
		maxBytes: 0,
		source: null,
		generatedAt: null,
		json: false,
		help: false,
	};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const need = (name) => {
			const v = argv[i + 1];
			if (v === undefined || (v.startsWith('--') && v.length > 2)) throw new Error(`${name} needs a value`);
			i++;
			return v;
		};
		switch (arg) {
			case '--ref':
				opts.ref = need('--ref');
				break;
			case '--out':
			case '-o':
				opts.out = need('--out');
				break;
			case '--rootfs':
				opts.rootfs = need('--rootfs');
				break;
			case '--image-tar':
				opts.imageTar = need('--image-tar');
				break;
			case '--no-pull':
				opts.noPull = true;
				break;
			case '--keep':
				opts.keep = true;
				break;
			case '--docker':
				opts.docker = need('--docker');
				break;
			case '--tar':
				opts.tar = need('--tar');
				break;
			case '--gzip-level': {
				const raw = need('--gzip-level');
				const n = Number(raw);
				if (!Number.isInteger(n) || n < 1 || n > 9) throw new Error(`--gzip-level must be an integer 1..9, got ${raw}`);
				opts.gzipLevel = n;
				break;
			}
			case '--max-bytes':
				opts.maxBytes = parseBytes(need('--max-bytes'), '--max-bytes');
				break;
			case '--source':
				opts.source = need('--source');
				break;
			case '--generated-at':
				opts.generatedAt = parseGeneratedAt(need('--generated-at'));
				break;
			case '--json':
				opts.json = true;
				break;
			case '--help':
			case '-h':
				opts.help = true;
				break;
			default:
				if (arg.startsWith('-') && arg !== '-') throw new Error(`unknown option ${arg}`);
				positional.push(arg);
		}
	}
	if (!opts.ref && positional.length === 1) opts.ref = positional[0];
	else if (positional.length > 1) throw new Error(`too many positional arguments: ${positional.join(' ')}`);
	if (opts.ref && (opts.rootfs || opts.imageTar)) {
		throw new Error('pass either an image ref/URL, or --rootfs, or --image-tar (not several at once)');
	}
	if (opts.rootfs && opts.imageTar) throw new Error('--rootfs and --image-tar are mutually exclusive');
	if (!opts.ref && !opts.rootfs && !opts.imageTar && !opts.help) {
		throw new Error('no input: pass an image ref/URL, --rootfs <dir>, or --image-tar <file>');
	}
	return opts;
}

/**
 * Programmatic entry point: do everything the CLI does, but return a summary
 * object instead of printing.
 */
export async function packImage(opts) {
	if (opts.docker) executables.docker = opts.docker;
	if (opts.tar) executables.tar = opts.tar;
	if (opts.imageTar && opts.rootfs) throw new Error('--rootfs and --image-tar are mutually exclusive');
	if (!opts.imageTar && !opts.rootfs && !opts.ref) {
		throw new Error('no input: pass an image ref/URL, --rootfs <dir>, or --image-tar <file>');
	}

	let refInfo = null;
	let rootfs = null;
	let tempDirToClean = null;
	let cleanup = null;
	let source;
	let sourceSha256;
	let imageInfo = null;
	let tarPath = null;

	if (opts.rootfs) {
		rootfs = path.resolve(opts.rootfs);
		source = opts.source ?? rootfs;
		sourceSha256 = sha256Hex(`rootfs:${source}`);
	} else if (opts.imageTar) {
		tarPath = path.resolve(opts.imageTar);
		if (!fs.existsSync(tarPath)) {
			const e = new Error(`--image-tar file not found: ${tarPath}`);
			e.code = 'ENOENT';
			throw e;
		}
		const tarBytes = fs.statSync(tarPath).size;
		if (opts.maxBytes > 0 && tarBytes > opts.maxBytes * 1.05 + (16 << 20)) {
			const e = new Error(`--image-tar is ${tarBytes} bytes, larger than --max-bytes ${opts.maxBytes}`);
			e.code = 'EMAXBYTES';
			throw e;
		}
		sourceSha256 = sha256File(tarPath);
		source = opts.source ?? path.basename(tarPath);
		tempDirToClean = tempDir('tar');
		rootfs = path.join(tempDirToClean, 'rootfs');
		extractRootfsTar(tarPath, rootfs, { tar: opts.tar });
	} else {
		refInfo = normalizeImageRef(opts.ref);
		source = opts.source ?? refInfo.input;
		const exported = exportDockerRootfs(refInfo, opts);
		rootfs = exported.rootfs;
		tempDirToClean = exported.tempDir;
		cleanup = exported.cleanup;
		tarPath = exported.tarPath;
		imageInfo = exported.image;
		sourceSha256 = opts.sourceSha256 ?? exported.image?.sha256 ?? sha256File(exported.tarPath);
	}

	let packed;
	const dropTemp = () => (cleanup ? cleanup() : rmTree(tempDirToClean, opts.keep));
	try {
		packed = packRootfs(rootfs, {
			source,
			sourceSha256,
			maxBytes: opts.maxBytes ?? 0,
			writable: opts.writable,
			sourceTar: tarPath,
			generatedAt: opts.generatedAt,
		});
	} catch (err) {
		dropTemp();
		throw err;
	}

	let outRef = null;
	if (refInfo) outRef = refInfo;
	else if (opts.imageTar) {
		const base = path.basename(tarPath).replace(/\.(tar\.gz|tar\.xz|tar\.zst|tgz|tar)$/i, '');
		outRef = { repository: base, tag: 'rootfs', digest: null };
	} else {
		outRef = { repository: path.basename(rootfs), tag: 'rootfs', digest: null };
	}
	const outPath = opts.out ? path.resolve(opts.out) : defaultOutPath(outRef);
	let written;
	try {
		written = await writeFirmware(outPath, packed.manifest, packed.blob, opts.gzipLevel ?? DEFAULT_GZIP_LEVEL);
	} catch (err) {
		dropTemp();
		throw err;
	}
	dropTemp();

	const summary = {
		ok: true,
		mode: refInfo ? 'docker' : opts.imageTar ? 'image-tar' : 'rootfs',
		input: opts.ref ?? opts.imageTar ?? opts.rootfs,
		ref: refInfo?.ref ?? null,
		normalized: refInfo?.normalized ?? null,
		registry: refInfo?.registry ?? null,
		repository: refInfo?.repository ?? null,
		tag: refInfo?.tag ?? null,
		digest: refInfo?.digest ?? null,
		imageId: imageInfo?.id ?? null,
		imageDigest: imageInfo?.repoDigest ?? null,
		architecture: imageInfo?.architecture ?? null,
		source: packed.manifest.source,
		sourceSha256: packed.manifest.sourceSha256,
		rootfs: tempDirToClean && opts.keep ? rootfs : undefined,
		format: packed.manifest.format,
		entries: packed.counts.entries,
		dirs: packed.counts.dirs,
		files: packed.counts.files,
		hardlinks: packed.counts.hardlinks,
		symlinks: packed.counts.symlinks,
		blobBytes: packed.blob.length,
		manifestBytes: written.manifestBytes,
		containerBytes: written.containerBytes,
		compressedBytes: written.bytes,
		sha256: written.sha256,
		gzipLevel: opts.gzipLevel ?? DEFAULT_GZIP_LEVEL,
		generatedAt: packed.manifest.generatedAt,
		generatedAtPinned: Boolean(opts.generatedAt),
		out: outPath,
		uploadHint: `upload ${path.basename(outPath)} in the page's firmware upload box (.c6img.gz)`,
	};
	return summary;
}

function printSummary(summary) {
	const lines = [];
	lines.push(`x64-docker-image: wrote ${summary.out}`);
	lines.push(
		`  ${summary.mode === 'docker' ? 'image' : 'input'}:   ${summary.normalized ?? summary.source}` +
			`${summary.imageId ? ` (${summary.imageId})` : ''}`
	);
	if (summary.mode === 'docker' && summary.architecture) lines.push(`  arch:    linux/${summary.architecture}`);
	lines.push(
		`  rootfs:  ${summary.entries} entries (${summary.dirs} dirs, ${summary.files} files` +
			`${summary.hardlinks ? ` incl. ${summary.hardlinks} hardlinks` : ''}, ` +
			`${summary.symlinks} symlinks), blob ${summary.blobBytes} B, manifest ${summary.manifestBytes} B`
	);
	lines.push(
		`  gzip:    level ${summary.gzipLevel} -> ${summary.compressedBytes} B compressed (${summary.containerBytes} B container)`
	);
	lines.push(`  sha256:  ${summary.sha256}`);
	lines.push(
		`  at:      ${summary.generatedAt} (manifest.generatedAt` +
			`${summary.generatedAtPinned ? ', pinned by --generated-at' : ', wall clock'})`
	);
	if (!summary.generatedAtPinned) {
		lines.push(
			'  note:    manifest.generatedAt is the wall clock, so this sha256 is not' +
				' reproducible; pass --generated-at <iso> to pin it'
		);
	}
	lines.push(`  upload:  ${summary.uploadHint}`);
	if (summary.rootfs) lines.push(`  kept:    ${summary.rootfs}`);
	return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		console.error(`x64-docker-image: ${err.message}\n\n${USAGE}`);
		process.exitCode = 2;
		return null;
	}
	if (opts.help) {
		process.stdout.write(USAGE);
		return null;
	}
	try {
		const summary = await packImage(opts);
		if (opts.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
		else process.stdout.write(`${printSummary(summary)}\n`);
		return summary;
	} catch (err) {
		if (opts.json) {
			process.stdout.write(`${JSON.stringify({ ok: false, error: err.message, code: err.code ?? null }, null, 2)}\n`);
		} else {
			console.error(`x64-docker-image: ${err.message}`);
			if (err.code === 'EBADREF') {
				console.error(
					'accepted inputs: alpine:3.22 | docker.io/library/alpine:3.22 | ghcr.io/org/img:tag | ' +
						'docker://<ref> | https://<registry>/v2/<repo>/manifests/<tag-or-digest>'
				);
			} else if (err.code === 'EDOCKER') {
				console.error(
					'hint: registry pulls happen inside the docker daemon — configure its proxy/mirror, ' +
						'use --no-pull for a local image, or pass --rootfs <dir> / --image-tar <file>'
				);
			} else if (err.code === 'ENOIMAGE') {
				console.error('hint: drop --no-pull to pull it, or pass --rootfs <dir> / --image-tar <file>');
			}
		}
		process.exitCode = 1;
		return null;
	}
}

const invokedDirectly =
	typeof process !== 'undefined' &&
	Array.isArray(process.argv) &&
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
	main().catch((err) => {
		console.error(`x64-docker-image: ${err?.stack || err}`);
		process.exitCode = 1;
	});
}