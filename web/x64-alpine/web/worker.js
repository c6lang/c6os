/*
 * worker.js — the browser Worker that hosts the SAME c6os wasm core and the
 * x86_64 Alpine BusyBox guest that the Node smoke uses.
 *
 * Responsibilities:
 *   - fetch c6os.wasm, the x64lang guest wasm and the Alpine image;
 *   - build the image VFS (read-only minirootfs + tmpfs overlay);
 *   - attach the SharedArrayBuffer TTY (tty-host.mjs SabTty) as the c6os
 *     console, so `read(0)`/`write(1)` in the kernel reach xterm;
 *   - run guest `_start` through web/adapter.mjs — the exact module
 *     smoke-node.mjs uses.  This Worker has no page-command path at all: the
 *     only guest program is the one built into the wasm by x64lang.
 *
 * Messages to the page:
 *   stage/log  -> boot lines (page prints with the [c6os] prefix)
 *   exit       -> { rc, stats } when the guest ends
 *   echo       -> periodic TTY counter snapshot while the page types
 */
import { createRuntime, lookupCachedGzip, storeCachedGzip } from './adapter.mjs';
import {
	firmwareStartBytes,
	parseFirmwareContainerAny,
} from './image-firmware.mjs';
import { createNetBridge } from './net-bridge.mjs';
import { ImageFs } from './vfs.mjs';
import { MountedFs } from './hostdir-mount.mjs';
import { HostFsBridge, HOSTFS, attachHostFs, takeHostCommand, replyHostCommand } from './hostdir-fs.mjs';
import { SabTty } from './tty-host.mjs';
import { TTY_INDEX as I } from './tty-layout.mjs';
import {
	inflateGzipBytes,
	isGzipStream,
	now,
	streamFetchBytes,
} from './load-progress.mjs';

/* Host logging is opt-in: the page passes `debug: true` in the start message
 * (window.__C6OS_PAGE.debug or `?debug=1`).  Off by default: no [worker] /
 * adapter console output; fatal errors still use console.error below. */
let debug = false;
const log = (line) => {
	if (debug) console.log('[worker] ' + line);
};
const post = (message) => self.postMessage(message);

let tty = null;
let rt = null;
let ctrl = null;
let pumpTimer = null;
let bridge = null;

/* Host-directory mount (page-granted FileSystemDirectoryHandle).
 *
 * `mountedFs` is the MountedFs facade around the image VFS: it is what the
 * adapter sees as `fs`.  `hostBridge` is this Worker's end of the SAB bridge;
 * the page's main thread owns the actual directory handle and awaits the real
 * File System Access calls while this Worker parks in Atomics.wait.
 *
 * Mount and unmount are *commands through that SAB*, not `postMessage`: once
 * the guest runs, this Worker never returns to its event loop (the guest's
 * blocking read(0) is a loop of Atomics.wait inside tty-host.mjs), so a
 * message posted after boot would sit in the queue forever.  The page submits
 * the command; `pumpHostControl()` picks it up from the tty idle hook
 * (`tty.onIdle`, one line in tty-host.mjs) and answers through the same SAB. */
let mountedFs = null;
let hostBridge = null;
let hostViews = null;
let hostPoint = '/host';
let hostName = '';

function mountSummary() {
	if (!mountedFs) return [];
	return mountedFs.mountInfo().map((m) => ({
		point: m.point, name: m.name, live: m.live, calls: m.calls, micros: m.micros,
	}));
}

/* Attach this Worker's end of the page's SAB (called once per boot; the page
 * creates the SAB before starting the Worker, so it also exists before the VFS
 * does and a mount command can already be waiting in it). */
function attachHostChannel(sab, payloadBytes, timeoutMs) {
	try {
		hostViews = attachHostFs(sab, payloadBytes || HOSTFS.PAYLOAD_BYTES);
	} catch (err) {
		hostViews = null;
		post({ type: 'log', line: 'host directory: cannot attach the shared channel: ' +
			String((err && err.message) || err) });
		return false;
	}
	if (hostBridge) {
		hostBridge.close('re-attached');
		hostBridge = null;
	}
	hostBridge = new HostFsBridge({
		sab,
		payloadBytes,
		post: (msg) => self.postMessage(msg),
		timeoutMs: timeoutMs || HOSTFS.DEFAULT_TIMEOUT_MS,
		log,
	});
	return true;
}

/* Mount the granted directory at `point` (validated here, authoritatively: the
 * page's check is syntax-only because only this side knows the image tree and
 * the live mount table).  A remount arrives as a second `mount` command with a
 * different point: the old mount goes first, so one bridge is one mount. */
function mountHostDir(point, name) {
	if (!mountedFs) return { ok: false, code: 'not-ready', error: 'the guest VFS is not ready yet' };
	if (!hostBridge) return { ok: false, code: 'no-channel', error: 'no host channel attached' };
	const check = mountedFs.validateMountPoint(point);
	if (!check.ok) {
		post({ type: 'log', line: `host directory: refused mount point ${JSON.stringify(point)}: ${check.message}` });
		return { ok: false, code: check.code, error: check.message, mounts: mountSummary() };
	}
	const nextPoint = check.point;
	const hidden = mountedFs.unmountByBridge(hostBridge);
	hostPoint = nextPoint;
	hostName = String(name || '');
	mountedFs.mount({ point: hostPoint, bridge: hostBridge, name: hostName });
	post({
		type: 'log',
		line: `host directory "${hostName || '(unnamed)'}" mounted at ${hostPoint} ` +
			'(read-write, File System Access API)',
	});
	return { ok: true, point: hostPoint, name: hostName, replaced: hidden > 0, mounts: mountSummary() };
}

function unmountHostDir() {
	if (!mountedFs) return { ok: true, mounts: [] };
	const had = mountedFs.unmountByBridge(hostBridge);
	post({ type: 'log', line: `host directory unmounted from ${had ? hostPoint : '(nothing mounted)'}` });
	return { ok: true, unmounted: had > 0, point: hostPoint, mounts: mountSummary() };
}

/* Service one pending mount/unmount command.  Cheap when there is nothing to
 * do (one Atomics.load), because it runs on every tty idle wake. */
function pumpHostControl() {
	if (!hostViews || !mountedFs) return false;
	if (Atomics.load(hostViews.ctrl, HOSTFS.IDX_CMD) === HOSTFS.CMD_IDLE) return false;
	const pending = takeHostCommand(hostViews);
	if (!pending) return false;
	const command = pending.command || {};
	let result;
	try {
		if (command.cmd === 'mount') result = mountHostDir(command.point, command.name);
		else if (command.cmd === 'unmount') result = unmountHostDir();
		/* The page asks for this after a refused remount: the mount table is
		 * the authority on what is actually mounted right now. */
		else if (command.cmd === 'status') result = { ok: true, mounts: mountSummary() };
		else result = { ok: false, error: 'unknown host-directory command' };
	} catch (err) {
		result = { ok: false, error: String((err && err.message) || err) };
	}
	replyHostCommand(hostViews, pending.seq, result);
	return true;
}

function snapshot() {
	if (!ctrl) return null;
	return {
		c6WriteCalls: Atomics.load(ctrl, I.C6_WRITE_CALLS),
		c6WriteBytes: Atomics.load(ctrl, I.C6_WRITE_BYTES),
		ttyEchoBytes: Atomics.load(ctrl, I.TTY_ECHO_BYTES),
		guestInBytes: Atomics.load(ctrl, I.GUEST_IN_BYTES),
		guestOutBytes: Atomics.load(ctrl, I.GUEST_OUT_BYTES),
		readCalls: Atomics.load(ctrl, I.READ_CALLS),
		waitCalls: Atomics.load(ctrl, I.WAIT_CALLS),
		inHead: Atomics.load(ctrl, I.IN_HEAD),
		inTail: Atomics.load(ctrl, I.IN_TAIL),
		outHead: Atomics.load(ctrl, I.OUT_HEAD),
		outTail: Atomics.load(ctrl, I.OUT_TAIL),
		state: Atomics.load(ctrl, I.GUEST_STATE),
	};
}

/* ---- loading progress --------------------------------------------------
 * Every boot asset is streamed here (not with a bare `res.arrayBuffer()`) so
 * the page can show real byte counters; `load-progress.mjs` owns the fetch,
 * the gzip inflate and the measurement rules, this file only sequences the
 * phases.  Messages to the page:
 *
 *   { type:'phase',  phase, state:'begin'|'done', ms }
 *   { type:'asset',  id, label, url, loaded, total, measured, done, ms, rate }
 *   { type:'asset-error',  id, label, url, phase, status, message }
 *   { type:'asset-retry',  id, label, url, phase }
 *
 * A failed asset does NOT abort the boot: the Worker reports it and parks on
 * `waitForRetry()` (it is still in its async boot section, so onmessage can
 * run), and the page's 重试 button posts `{ type:'retry', url }` to resume
 * exactly that one fetch.  `message.progress === false` (page flag
 * `?noprogress=1`) turns the per-chunk messages off; the staging is identical,
 * which is what makes the progress-overhead measurement a fair A/B. */
let progressEnabled = true;
let failFirst = null;          // test-only: { id, url } -> first attempt uses url
let retryResolver = null;

function waitForRetry() {
	return new Promise((resolve) => { retryResolver = resolve; });
}

function phaseBegin(phase) {
	if (progressEnabled) post({ type: 'phase', phase, state: 'begin' });
}

function phaseDone(phase, ms) {
	if (progressEnabled) post({ type: 'phase', phase, state: 'done', ms });
}

/* Run one synchronous, unobservable step (wasm compile / instantiate) and
 * report its real duration. `WebAssembly.compile` has no progress events, so
 * the page shows a spinner labelled with the measured elapsed time. */
async function measurePhase(phase, fn) {
	phaseBegin(phase);
	const started = now();
	const value = await fn();
	const elapsed = now() - started;
	phaseDone(phase, elapsed);
	return { value, elapsed };
}

const ASSET_LABELS = {
	kernel: '内核 (c6os.wasm)',
	guest: '客户机 (busybox wasm)',
	agent: '附加资源 (uya-agent gz)',
	'agent-inflate': '解压 uya-agent (inflate)',
	/* Shown only on an OPFS cache hit: the same two rows, renamed to what
	 * actually happened on that load (restored from disk, no network, no
	 * inflate).  See loadAgentAsset. */
	'agent-cached': '附加资源 (uya-agent, OPFS 缓存)',
	'agent-inflate-cached': '附加资源 (从 OPFS 缓存恢复, 免解压)',
	manifest: '镜像清单 (manifest.json)',
	image: '镜像 (image.bin)',
};

/* Stream one URL, reporting bytes, and keep retrying it (and only it) until
 * the page says the asset is reachable again.  Returns the same shape as
 * streamFetchBytes(). */
async function fetchAsset(id, url, phase) {
	const label = ASSET_LABELS[id] || id;
	let target = url;
	let first = true;
	for (;;) {
		if (first && failFirst && failFirst.id === id) target = failFirst.url;
		first = false;
		try {
			const result = await streamFetchBytes(target, {
				onProgress: (sample) => {
					if (!progressEnabled) return;
					post({
						type: 'asset', id, label, url: target, phase,
						loaded: sample.loaded, total: sample.total,
						measured: sample.measured, done: false,
						ms: sample.ms, rate: sample.rate,
					});
				},
			});
			post({
				type: 'asset', id, label, url: target, phase,
				loaded: result.bytes.byteLength, total: result.total,
				measured: result.measured, done: true,
				ms: result.ms, rate: result.rate,
				status: result.status,
			});
			return result;
		} catch (err) {
			const status = Number(err && err.status) || 0;
			const message = String((err && err.message) || err);
			post({
				type: 'asset-error', id, label, url: target, phase,
				status, message,
				received: Number(err && err.received) || 0,
			});
			const answer = await waitForRetry();
			if (answer && answer.url) target = answer.url;
			post({ type: 'asset-retry', id, label, url: target, phase });
		}
	}
}

/* The uya-agent module is delivered gz-only (see adapter.mjs); inflating it is
 * a second, measured step (15.7 MB -> 172.9 MB), so it gets its own row.
 *
 * Both steps are deterministic for a given asset, so the inflated module is
 * cached in OPFS (`agent-cache.mjs`, `lookupCachedGzip`/`storeCachedGzip` in
 * adapter.mjs): a reload restores 172.9 MB from disk instead of re-downloading
 * 15.7 MB and re-inflating it.  The lookup is cache-first — it only HEADs the
 * asset when a row actually exists, and a deploy (changed ETag/Last-Modified/
 * length) is a miss — so a cold load pays nothing and a stale module can never
 * be loaded after a deploy.  With OPFS unavailable this is exactly the old
 * path. */

/* The pending OPFS write, if any.  `loadAgentAsset` deliberately does not
 * await it (a boot must not wait on ~173 MB of disk), but the write IS tracked
 * so `tests/check-agent-cache-node.mjs` can run "load, reload" without racing
 * it, and so a bug here cannot hide behind "it probably finished by then".
 * Always a promise that resolves (storeCachedGzip never rejects). */
let agentCacheWrite = Promise.resolve(null);

/** Await the last agent-cache write (test seam; never rejects). */
export function agentCacheWriteSettled() {
	return agentCacheWrite;
}

/* Exported for `tests/check-agent-cache-node.mjs`: this is the precise code
 * path the browser TUI takes for the agent module, and the cache bug it had
 * (storing bytes without the validators the lookup then demands) is invisible
 * to any test that drives `adapter.mjs` directly.  A module Worker ignores
 * extra exports; nothing in the page imports this file. */
export async function loadAgentAsset(message) {
	const gzUrl = message.agentGzUrl || null;
	const rawUrl = message.agentUrl || null;
	const url = gzUrl || rawUrl;
	if (!url) return null;
	if (gzUrl) {
		const hit = await lookupCachedGzip({ url: gzUrl }, 'uya-agent-tui');
		if (hit) {
			const bytes = hit.bytes;
			/* Nothing crossed the network: report 0 B for the transfer row and
			 * the restore time (with `savedMs` = the inflate that was avoided)
			 * for the decompression row, so the loader can say "cached".
			 *
			 * The LABEL changes too, not just the numbers: this row used to be
			 * titled `解压 uya-agent (inflate)` on every load, so a user watching
			 * a fully cached reload still read "inflating" on a row that did no
			 * such thing.  On a hit the row must say it was restored from disk
			 * and how much decompression that saved -- otherwise the page is
			 * lying about the one thing the cache exists to fix. */
			post({
				type: 'asset', id: 'agent', label: ASSET_LABELS['agent-cached'], url, phase: 'guest',
				loaded: 0, total: hit.meta.gzBytes, measured: false, done: true,
				ms: hit.restoreMs, rate: 0, cached: true, savedMs: hit.meta.inflateMs, status: 200,
			});
			post({
				type: 'asset', id: 'agent-inflate',
				label: ASSET_LABELS['agent-inflate-cached'], url, phase: 'guest',
				loaded: bytes.byteLength, total: bytes.byteLength, measured: true, done: true,
				ms: hit.restoreMs, rate: 0, cached: true, savedMs: hit.meta.inflateMs, status: 200,
			});
			log('uya-agent restored from OPFS cache: ' + bytes.byteLength + ' B in ' +
				Math.round(hit.restoreMs) + ' ms (inflate saved ' +
				Math.round(hit.meta.inflateMs) + ' ms)');
			return {
				bytes,
				encoding: 'gzip',
				/* What a miss would have transferred; `cached: true` says it was
				 * not fetched this time. */
				transferBytes: hit.meta.gzBytes,
				cached: true,
				restoreMs: hit.restoreMs,
				inflateMs: hit.meta.inflateMs,
			};
		}
	}
	const fetched = await fetchAsset('agent', url, 'guest');
	const gzip = !!gzUrl || isGzipStream(fetched.bytes);
	if (!gzip) {
		return { bytes: fetched.bytes, encoding: 'raw', transferBytes: fetched.bytes.byteLength };
	}
	const inflateStarted = now();
	const inflated = await inflateGzipBytes(fetched.bytes, {
		onProgress: (sample) => {
			if (!progressEnabled) return;
			post({
				type: 'asset', id: 'agent-inflate',
				label: ASSET_LABELS['agent-inflate'], url, phase: 'guest',
				loaded: sample.loaded, total: sample.total,
				measured: sample.measured, done: false,
				ms: sample.ms, rate: sample.rate,
			});
		},
	});
	const inflateMs = now() - inflateStarted;
	post({
		type: 'asset', id: 'agent-inflate',
		label: ASSET_LABELS['agent-inflate'], url, phase: 'guest',
		loaded: inflated.bytes.byteLength, total: inflated.total,
		measured: inflated.measured, done: true,
		ms: inflateMs, rate: 0,
	});
	/* Best-effort and deliberately NOT awaited: a failed or unavailable OPFS
	 * write must never fail a boot that already has the bytes, and the first
	 * boot must not wait on ~173 MB of disk writes before the guest starts.
	 * `storeCachedGzip()` never rejects (it records into
	 * `wasmAssetLoad.gzipCacheErrors`), and an interrupted write leaves an
	 * orphan file with no index row, which a later load simply ignores.
	 *
	 * `validators` is NOT optional in practice.  `lookupCachedGzip()` above
	 * re-validates a row with one HEAD and requires EVERY validator it has to
	 * equal the recorded one ("unknown is never unchanged", agent-cache.mjs
	 * `matches()`); the GitHub Pages deploy answers a HEAD with
	 * `etag: "6b160dbd-f09df0"` + `last-modified: ...`.  Storing the bytes
	 * without them recorded `etag: ""`, so the very next load compared a real
	 * ETag against '' and missed -- permanently, since the miss re-stored the
	 * slot without validators again.  That was the whole bug: the cache was
	 * written on every load and never once read. */
	const stored = storeCachedGzip({ url }, {
		label: 'uya-agent-tui',
		bytes: inflated.bytes,
		gzBytes: fetched.bytes,
		inflateMs,
		validators: { etag: fetched.etag || '', lastModified: fetched.lastModified || '' },
	});
	/* Say out loud whether the write landed: a silently failed cache write is
	 * indistinguishable from a cache that is never consulted, which is how the
	 * missing validators went unnoticed. */
	agentCacheWrite = stored;
	void stored.then((row) => {
		log(row
			? 'uya-agent cached in OPFS: ' + inflated.bytes.byteLength + ' B (' +
				(row.etag || 'no etag') + ')'
			: 'uya-agent OPFS cache write did not land (quota/OPFS unavailable); ' +
				'this load still boots, the next one re-inflates');
	});
	return {
		bytes: inflated.bytes,
		encoding: 'gzip',
		transferBytes: fetched.bytes.byteLength,
		cached: false,
		inflateMs,
	};
}

/* ---- manual firmware upload -------------------------------------------- */
/* page.js has already inflated and validated the file (so a bad upload never
 * reaches this Worker and the previous guest keeps running), and after the
 * first boot it caches the DECOMPRESSED container.  The start message carries
 * either shape:
 *   - a container (`imageFirmwareIsContainer: true`, and no gzip magic): use it
 *     as-is, so a restart/reload never inflates again;
 *   - the original `.c6img.gz` bytes (older callers / a direct upload): inflate
 *     here, as before.
 * `firmwareStartBytes()` (image-firmware.mjs) makes that decision from the gzip
 * magic, so an incorrectly set flag can never skip a real gzip.  Then parse the
 * container with the same shared module the packer uses.  `imageManifestUrl` /
 * `imageBlobUrl` are ignored when firmware is supplied. */
/* Kept for the upload path's own callers/tests (the gzip decision itself now
 * lives in firmwareStartBytes so it can be tested without a Worker). */
function isGzip(bytes) {
	return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function inflateGzip(bytes) {
	if (typeof DecompressionStream !== 'function') {
		throw new Error('gzip firmware needs DecompressionStream (not available in this Worker)');
	}
	post({ type: 'stage', stage: 'upload-inflate' });
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadUploadedFirmware(message) {
	const name = String(message.imageFirmware || 'uploaded.c6img');
	const start = firmwareStartBytes(message);
	/* `raw` means the page sent the cached/downloaded container: no inflate,
	 * no DecompressionStream, no upload-inflate stage. */
	const container = start.encoding === 'gzip' ? await inflateGzip(start.bytes) : start.bytes;
	post({ type: 'stage', stage: 'upload-parse' });
	/* `parseFirmwareContainerAny()` accepts both `c6os-x64-alpine-image/1` and
	 * `/2`.  A `/2` container carries the installed wasm modules after the /1
	 * blob: the rootfs entries and blob are the same, so the page builds the
	 * identical VFS, and `modules` is the parsed `path -> bytes` map the
	 * adapter's module store resolves execve/dlopen through.  A `/1` container
	 * goes through the strict `/1` parser exactly as before (same manifest,
	 * blob and meta, no `modules` key).  A bad magic, a lying length or a
	 * corrupt payload fails here as a typed FirmwareError before any VFS
	 * exists, instead of as a decode/JSON error halfway through. */
	const parsed = parseFirmwareContainerAny(container);
	return {
		name, encoding: start.encoding, fileBytes: start.bytes, container,
		manifest: parsed.manifest,
		blob: parsed.blob,
		modules: parsed.modules || null,
		meta: parsed.manifest.modules
			? { ...parsed.meta, moduleCount: parsed.manifest.modules.length }
			: parsed.meta,
	};
}

async function startNetBridge(message) {
	const relayUrl = String(message.relayUrl ?? message.net?.relayUrl ?? '');
	const dohEndpoints = Array.isArray(message.dohEndpoints)
		? message.dohEndpoints
		: (Array.isArray(message.net?.dohEndpoints) ? message.net.dohEndpoints : undefined);
	post({ type: 'stage', stage: 'net-bridge-start', relay: relayUrl });
	try {
		bridge = await createNetBridge({
			// The nested worker must carry the same asset version as this module;
			// import.meta.url resolves under /web/ for the browser Worker.
			workerUrl: new URL('./net-worker.bundle.js', import.meta.url).href,
			config: {
				relayUrl,
				dohEndpoints,
			},
			readyTimeoutMs: 2500,
		});
		post({
			type: 'stage',
			stage: 'net-bridge',
			ready: bridge.ready === true,
			error: bridge.error || '',
			workerUrl: bridge.workerUrl,
			relay: relayUrl,
		});
		if (bridge.ready) {
			post({
				type: 'log',
				line: 'net bridge ready' + (relayUrl
					? ' relay=' + relayUrl
					: ' (no relay configured; external TCP will report an error)'),
			});
			return bridge.net || null;
		}
		post({ type: 'log', line: 'net bridge unavailable: ' + (bridge.error || 'not ready') });
		return null;
	} catch (err) {
		const error = String((err && (err.message || err)) || err);
		bridge = null;
		post({ type: 'stage', stage: 'net-bridge', ready: false, error, workerUrl: '', relay: relayUrl });
		post({ type: 'log', line: 'net bridge error: ' + error });
		return null;
	}
}

async function boot(message) {
	const started = performance.now();
	ctrl = new Int32Array(message.sab, 0, message.ctrlInts);
	tty = new SabTty(message.sab, { log });
	/* The page's drain is driven by this message, not by a page timer: a timer
	 * in a hidden Chromium tab is throttled to 1/s and then 1/min, and stops
	 * entirely while the tab is frozen, which is what made an idle page look
	 * dead (see OUT_NOTIFY in tty-layout.mjs).  A message task is not a timer
	 * and runs whenever the page runs at all. */
	tty.onOutput = () => post({ type: 'tty-out', out: Atomics.load(ctrl, I.OUT_HEAD) });
	/* The page creates the host-directory SAB before starting this Worker, so
	 * the channel exists even before the VFS does.  `onIdle` is the only hook a
	 * running guest gives us (see tty-host.mjs). */
	if (message.hostSab) {
		attachHostChannel(message.hostSab, message.hostPayloadBytes, message.hostTimeoutMs);
		tty.onIdle = pumpHostControl;
	}
	Atomics.store(ctrl, I.GUEST_STATE, 0);
	Atomics.store(ctrl, I.COLS, message.cols || 100);
	Atomics.store(ctrl, I.ROWS, message.rows || 30);

	/* The first (spinner) phase is the net bridge: it has a bounded ready
	 * timeout, and showing it means the overlay is already moving before the
	 * first byte of the kernel is fetched. */
	phaseBegin('prepare');
	const net = await startNetBridge(message);

	post({ type: 'stage', stage: 'fetch' });
	/* Uploaded firmware replaces the fetched image pair entirely; otherwise
	 * the page boots the staged image/manifest.json + image/image.bin. */
	const firmware = message.imageFirmwareBytes
		? await loadUploadedFirmware(message)
		: null;
	/* Phase order is the user-visible order (see load-progress.mjs):
	 * kernel download -> kernel compile -> guest download -> guest compile ->
	 * image -> instantiate -> shell.  Downloads are streamed and measured;
	 * the compile/instantiate steps are real, unobservable-to-percent steps
	 * whose elapsed time is reported honestly instead of a fake bar. */
	phaseBegin('kernel');
	const kernelFetch = await fetchAsset('kernel', message.c6osUrl, 'kernel');
	const c6osBytes = kernelFetch.bytes;
	phaseDone('kernel', kernelFetch.ms);

	await measurePhase('kernel-compile', async () => {
		await WebAssembly.compile(c6osBytes);
	});

	phaseBegin('guest');
	const guestStarted = now();
	const [guestFetch, agentAsset] = await Promise.all([
		fetchAsset('guest', message.guestUrl, 'guest'),
		loadAgentAsset(message),
	]);
	const guestBytes = guestFetch.bytes;
	phaseDone('guest', now() - guestStarted);

	await measurePhase('guest-compile', async () => {
		await WebAssembly.compile(guestBytes);
	});

	let manifest;
	let blob;
	if (firmware) {
		/* An uploaded firmware file already carries the image: no download to
		 * measure, so the phase completes immediately. */
		phaseDone('image', 0);
		manifest = firmware.manifest;
		blob = firmware.blob;
	} else {
		phaseBegin('image');
		const imageStarted = now();
		const [manifestFetch, blobFetch] = await Promise.all([
			fetchAsset('manifest', message.imageManifestUrl, 'image'),
			fetchAsset('image', message.imageBlobUrl, 'image'),
		]);
		manifest = JSON.parse(new TextDecoder('utf-8').decode(manifestFetch.bytes));
		blob = blobFetch.bytes;
		phaseDone('image', now() - imageStarted);
	}
	const imageSource = firmware ? 'upload' : manifest.source;
	const agentBytes = agentAsset ? agentAsset.bytes : null;
	post({
		type: 'meta',
		image: {
			format: manifest.format,
			entries: manifest.entries.length,
			blobBytes: manifest.blobBytes,
			writable: manifest.writable,
			source: imageSource,
		},
		wasm: {
			c6osBytes: c6osBytes.length,
			guestBytes: guestBytes.length,
			agentBytes: agentBytes ? agentBytes.length : 0,
			agentEncoding: agentAsset ? agentAsset.encoding : null,
			agentTransferBytes: agentAsset ? agentAsset.transferBytes : 0,
		},
	});
	post({ type: 'log', line: `c6os kernel: ${c6osBytes.length} B (canonical linux_syscall ABI)` });
	post({ type: 'log', line: `guest: x64lang x86_64 wasm, ${guestBytes.length} B, imports [linux.syscall]` });
	if (agentBytes) {
		post({
			type: 'log',
			line: `agent module staged out-of-band: ${agentBytes.length} B ` +
				`(${agentAsset.encoding}` +
				(agentAsset.encoding === 'gzip'
					? (agentAsset.cached
						? `, restored from OPFS cache in ${Math.round(agentAsset.restoreMs || 0)} ms)`
						: `, ${agentAsset.transferBytes} B fetched)`) : ')') +
				'; loaded only when the guest shell runs `uya-agent`',
		});
	}
	post({
		type: 'log',
		line: `VFS: ${manifest.format}, ${manifest.entries.length} entries, ` +
			`${manifest.blobBytes} B image.bin, tmpfs ${manifest.writable.join(' ')}`,
	});
	if (firmware) {
		post({
			type: 'log',
			line: `image: uploaded firmware ${firmware.name} (${firmware.encoding}, ` +
				`${firmware.fileBytes.byteLength} B file -> ${firmware.container.byteLength} B container, ` +
				`${firmware.meta.entries} entries, ${firmware.meta.blobBytes} B blob)`,
		});
	}

	/* The adapter's `fs` is the MountedFs facade: the image VFS is the default
	 * backend and a page-granted host directory can be mounted on top of it
	 * (see hostdir-mount.mjs).  Wrapping instead of editing ImageFs keeps the
	 * image table the single source of truth for the rootfs. */
	const imageFs = new ImageFs(manifest, blob);
	mountedFs = new MountedFs(imageFs, { log });
	const fs = mountedFs;
	/* A mount command may already be waiting (the page can grant a directory
	 * while the guest is still booting): service it before the guest starts. */
	pumpHostControl();
	const image = { manifest, blob };
	post({ type: 'stage', stage: 'instantiate' });
	phaseBegin('instantiate');
	const instantiateStarted = now();
	rt = await createRuntime({
		c6osWasm: c6osBytes,
		guestWasm: guestBytes,
		agentWasm: agentBytes || undefined,
		agentWasmEncoding: agentAsset ? agentAsset.encoding : undefined,
		agentWasmTransferBytes: agentAsset ? agentAsset.transferBytes : 0,
		image,
		/* Installed modules from a /2 firmware: a store the adapter resolves
		 * execve/dlopen through.  Undefined for every /1 image, which keeps the
		 * old behaviour exactly. */
		modules: firmware && firmware.modules
			? { manifest: firmware.manifest, modules: firmware.modules }
			: null,
		fs,
		tty,
		net: net || null,
		/* Opt-in enforcement: the page config `requireSoftMmu` turns a
		 * non-MMU guest into a clean boot failure instead of silently
		 * running with window range checks only.  Default false. */
		requireSoftMmu: message.requireSoftMmu === true,
		log: (line) => {
			log(line);
			post({ type: 'log', line });
		},
	});
	phaseDone('instantiate', now() - instantiateStarted);
	const mmuStats = rt.stats();
	const mmu = {
		mode: mmuStats.mmu,
		present: mmuStats.mmu === 'soft',
		api: mmuStats.mmuApi,
	};
	const counter = {
		envImports: rt.envImports,
		kernelMemory: rt.kernelMemory.buffer.byteLength,
		guestMemory: rt.guestMemory.buffer.byteLength,
		agentBytes: agentBytes ? agentBytes.length : 0,
	};
	post({ type: 'booted', counter, mmu, mmuApi: mmu.api });
	post({
		type: 'log',
		line: `guest MMU capability: ${mmu.mode}` +
			(mmu.mode === 'soft'
				? ` (${mmu.api.length} x64_mmu_* exports, software page tables)`
				: ' (no x64_mmu_* exports; window range checks only)'),
	});

	/* Run the guest.  The worker thread is synchronous inside _start; the page
	 * may type meanwhile and those bytes queue in the SAB input ring. */
	post({ type: 'stage', stage: 'running' });
	/* The page completes this phase itself: the shell is "started" when the
	 * first guest byte (the ash prompt) reaches xterm, not when run() is
	 * entered. */
	phaseBegin('shell');
	Atomics.store(ctrl, I.GUEST_STATE, 1);
	let result;
	try {
		result = rt.run();
	} catch (err) {
		Atomics.store(ctrl, I.GUEST_STATE, 3);
		post({
			type: 'exit',
			rc: -1,
			error: `${err && err.stack ? err.stack : (err && err.message)}`,
			stats: rt.stats(),
			net: bridge && bridge.ready ? bridge.stats() : null,
			sab: snapshot(),
			elapsedMs: Math.round(performance.now() - started),
		});
		return;
	}
	Atomics.store(ctrl, I.GUEST_STATE, 2);
	post({ type: 'stage', stage: 'exited' });

	/* Non-interactive guest (sh -c): its stdin was part of the command line,
	 * so typed keys were only seen by the TTY driver.  Drain them once here so
	 * the canonical line and ECHO counters are complete. */
	try {
		tty.pumpInput();
	} catch (err) {
		log(`pumpInput: ${err && err.message}`);
	}

	const stats = rt.stats();
	post({
		type: 'exit',
		rc: result.exitCode,
		code: result.exitCode,
		exitNr: result.exitNr,
		returned: result.returned,
		stats,
		net: bridge && bridge.ready ? bridge.stats() : null,
		sab: snapshot(),
		elapsedMs: Math.round(performance.now() - started),
	});

	/* Keep the TTY host alive so the page's typed bytes still exercise the
	 * line-discipline echo path (counters + xterm output) after the guest is
	 * gone.  This is not a shell: the guest process has exited.  The beat is
	 * bumped here too: the Worker is still alive and still consuming input,
	 * so the page's stall watchdog must not call this "not responding". */
	pumpTimer = setInterval(() => {
		if (!tty) return;
		try {
			tty.pumpInput();
			tty.beat();
		} catch (err) {
			log(`pumpInput: ${err && err.message}`);
		}
		post({ type: 'echo', sab: snapshot() });
	}, 120);
}

self.onmessage = async (event) => {
	const message = event.data;
	if (!message || typeof message !== 'object') return;
	try {
		if (message.type === 'start') {
			debug = message.debug === true;
			progressEnabled = message.progress !== false;
			failFirst = message.failFirst && message.failFirst.id ? message.failFirst : null;
			await boot(message);
		} else if (message.type === 'retry') {
			/* Resume exactly the asset that failed (see fetchAsset/waitForRetry).
			 * `url` lets the page supply the real URL after a test-only 404
			 * override, or after a CDN/cache-busting fix. */
			if (retryResolver) {
				const resolve = retryResolver;
				retryResolver = null;
				resolve({ id: message.id || '', url: typeof message.url === 'string' ? message.url : null });
			}
		} else if (message.type === 'poke') {
			if (!tty) return;
			tty.pumpInput();
			post({ type: 'echo', sab: snapshot() });
		} else if (message.type === 'hostdir-status') {
			post({ type: 'hostdir-status', mounts: mountSummary() });
		} else if (message.type === HOSTFS.MSG_MOUNT || message.type === HOSTFS.MSG_UNMOUNT) {
			/* Kept only for a mount sent before the guest runs (boot order): the
			 * page normally submits it through the SAB, because a booted Worker
			 * cannot see postMessage. */
			pumpHostControl();
		} else if (message.type === 'close') {
			if (pumpTimer) clearInterval(pumpTimer);
			if (hostBridge) { hostBridge.close('worker closed'); hostBridge = null; }
			if (bridge) { bridge.terminate(); bridge = null; }
			if (tty) tty.pageClosed();
		}
	} catch (err) {
		console.error('[worker] fatal: ' + (err && err.stack ? err.stack : err));
		post({ type: 'error', error: String((err && err.message) || err) });
	}
};
