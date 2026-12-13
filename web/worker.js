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
	firmwareGuestModule,
	firmwareStartBytes,
	installExtraProgram,
	parseFirmwareContainerAny,
} from './image-firmware.mjs';
import { HostFsBridge, HOSTFS, attachHostFs, takeHostCommand, replyHostCommand } from './hostdir-fs.mjs';
/* The page-side host bindings are built through the browser arch module
 * (docs/c6os-arch.md §4.1): SabTty, the nested net worker bridge and the
 * MountedFs(ImageFs) image VFS all come from one factory, so "how this end
 * starts c6os" is stated once instead of in three constructors here.  The
 * factory returns exactly the objects the code below used to `new` itself. */
import { createBrowserArch } from './c6os-arch-browser.mjs';
import { TTY_INDEX as I } from './tty-layout.mjs';
/* W3 — the page GUI layer (docs/wasm-page-gui-wayland.md): W1 turned a guest
 * `connect(/run/user/0/wayland-0)` into an endpoint on `rt.waylandEndpoints`,
 * W2 is the transport-free Wayland core.  This is the seam between them plus
 * the pixel ring the page blits.  Nothing here is reachable unless the start
 * message carries `guiSab`, so the tty-only boot path stays byte-identical. */
import { createWaylandServer } from './wayland-server.mjs';
import { attachGuiViews, createGuiLayer } from './gui-layout.mjs';
import {
	inflateGzipBytes,
	isGzipStream,
	now,
	streamFetchBytes,
} from './load-progress.mjs';
import {
	createKernelCache,
	createRootfsCache,
	loadKernelBytes,
	loadRootfsImage,
} from './rootfs-cache.mjs';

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
/* The browser arch factory (createBrowserArch): built once per boot from the
 * start message's SAB and this Worker's log hook, then used for the tty, the
 * net bridge and the image VFS. */
let arch = null;

/* ---- page GUI (milestone W3) -----------------------------------------
 * `gui` is the layer (window table + pump + pixel ring), `guiServer` the
 * Wayland core it drives.  Both stay null unless the page allocated the GUI
 * SharedArrayBuffer, and every entry point below tolerates null: the terminal
 * is never affected by a GUI that was not asked for.
 *
 * The pump runs from two places, and both matter: the adapter's idle hook
 * (`options.idle`, reached when a GUI client blocks in recvfrom) and
 * `tty.onIdle` (reached when the *shell* waits for the page).  A Worker inside
 * rt.run() never drains its message queue, so the ring in the SAB is the input
 * transport and `gui-input` is only the wake-up. */
let gui = null;
let guiServer = null;

const pumpGui = () => {
	if (!gui) return 0;
	try {
		const r = gui.pump();
		return r && r.served ? r.served : 0;
	} catch (err) {
		log(`gui pump: ${(err && err.message) || err}`);
		return -1;
	}
};

/* Build the layer + server from the page's SAB.  Returns null (and says why,
 * as a log message the page prints) for a page that shipped no buffer, a
 * truncated buffer or a buffer whose header is not a GUI layout. */
function startGui(message) {
	if (!message || !message.guiSab) return null;
	const width = Math.max(64, Math.round(message.guiWidth || 1280));
	const height = Math.max(64, Math.round(message.guiHeight || 800));
	try {
		const views = attachGuiViews(message.guiSab);
		/* The server samples its size from the same numbers the page sized its
		 * canvases with, and the layer mirrors them into the header. */
		const layer = createGuiLayer({
			views,
			width: views.geom.maxWidth,
			height: views.geom.maxHeight,
			post,
			log,
			now: () => Math.round(performance.now()),
			/* W1's endpoint list: a client appears here the moment its
			 * connect() lands.  A guest that hangs up only drops its own end of
			 * the pair, so the entry survives with `peerOpen()` false and
			 * `closed` still false (adapter.mjs _pairDestroy() is what prunes
			 * this list, and it needs both ends released) — that is why the
			 * pump, not this list, owns the death decision: it detaches an
			 * endpoint once, and the ep.close() it issues is what finally takes
			 * the entry out of here.  Reading this list every frame must stay
			 * cheap, so a retired endpoint is skipped without a second look. */
			discover: () => (rt && Array.isArray(rt.waylandEndpoints)
				? rt.waylandEndpoints : []),
		});
		layer.setScreen(views.geom.maxWidth, views.geom.maxHeight);
		const server = createWaylandServer({
			width: views.geom.maxWidth,
			height: views.geom.maxHeight,
			now: () => Math.round(performance.now()),
			/* W2's only pixel hook; the server itself reads no memory. */
			onCommit: (info) => layer.onCommit(info),
		});
		layer.bindServer(server);
		gui = layer;
		guiServer = server;
		post({
			type: 'gui-ready',
			slots: views.geom.slots,
			frames: views.geom.frames,
			maxWidth: views.geom.maxWidth,
			maxHeight: views.geom.maxHeight,
			width: server.width,
			height: server.height,
			sabBytes: message.guiSab.byteLength,
		});
		post({
			type: 'log',
			line: `gui: ${views.geom.slots} window slot(s) of ${views.geom.maxWidth}x` +
				`${views.geom.maxHeight}, server ${server.width}x${server.height}`,
		});
		return layer;
	} catch (err) {
		const error = String((err && err.message) || err);
		post({ type: 'log', line: 'gui: disabled: ' + error });
		return null;
	}
}

/* A page input event that did not fit the ring (or a harness that posts one
 * directly): route it through the same table the ring feeds.  Accepts both the
 * ring's numeric shape {kind,win,a,b,c,d} and the DOM-ish one
 * {kind:'motion',win,x,y} / {kind:'down',win,button} / {kind:'key',win,key,
 * state} / {kind:'resize',win,width,height}. */
const GUI_KIND = { motion: 1, down: 2, up: 3, key: 4, focus: 5, close: 6, resize: 7 };
const guiNum = (v, dflt) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : (dflt || 0);
};
function guiInput(message) {
	if (!gui || !message) return false;
	const ev = (message.ev && typeof message.ev === 'object') ? message.ev : message;
	const kind = guiNum(ev.kind, -1) > 0 ? guiNum(ev.kind) | 0
		: (GUI_KIND[String(ev.kind || '')] | 0);
	const win = guiNum(ev.win) | 0;
	if (kind === 1) {
		return gui.input({ kind, win, a: Math.round(guiNum(ev.a, guiNum(ev.x))),
			b: Math.round(guiNum(ev.b, guiNum(ev.y))) });
	}
	if (kind === 2 || kind === 3) {
		return gui.input({ kind, win, a: guiNum(ev.a, guiNum(ev.button)),
			b: Math.round(guiNum(ev.b, guiNum(ev.x))),
			c: Math.round(guiNum(ev.c, guiNum(ev.y))) });
	}
	if (kind === 4) {
		return gui.input({ kind, win, a: guiNum(ev.a, guiNum(ev.key)),
			b: guiNum(ev.b, guiNum(ev.state)) });
	}
	if (kind === 5 || kind === 6) return gui.input({ kind, win });
	if (kind === 7) {
		return gui.input({ kind, win, a: Math.round(guiNum(ev.a, guiNum(ev.width))),
			b: Math.round(guiNum(ev.b, guiNum(ev.height))) });
	}
	return false;
}

/* Tell the page what the layer knows: used by the harness and by a page that
 * reconnects after a reload. */
function guiSnapshot() {
	if (!gui) return null;
	const out = {
		type: 'gui-status',
		windows: gui.windows(),
		stats: gui.snapshot(),
	};
	if (guiServer && typeof guiServer.windows === 'function') {
		out.toplevels = guiServer.windows().map((w) => ({
			clientId: w.clientId, surfaceId: w.surfaceId, toplevelId: w.toplevelId,
			title: w.title, appId: w.appId, width: w.width, height: w.height,
			mapped: !!w.mapped, focused: !!w.focused,
		}));
	}
	return out;
}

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
	/* Shown only on an OPFS cache hit: the kernel row renamed to what actually
	 * happened on that load (restored from disk, no network).  See
	 * loadKernelAsset. */
	'kernel-cached': '内核 (c6os.wasm, OPFS 缓存)',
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
	/* The default image of the published page: the rootfs container named by
	 * `rootfs-version.json` (web/rootfs-cache.mjs), versioned and cached in
	 * OPFS instead of staged into web/dist. */
	firmware: '镜像 (rootfs 容器)',
	rootfs: '版本清单 (rootfs-version.json)',
};

/* Stream one URL, reporting bytes, and keep retrying it (and only it) until
 * the page says the asset is reachable again.  Returns the same shape as
 * streamFetchBytes().
 *
 * `finalRow: false` keeps the in-flight progress samples but suppresses the
 * closing `done` row: the kernel's done row is the OPFS-aware one posted by
 * `postKernelRow()`, and an asset must not report two different done rows
 * (the second one silently wins in the overlay, so the row would say
 * "measured download" on a boot that restored from disk). */
/* Does this guest image link the runtime signal engine?  Only a guest that
 * imports env.__x64_host_signal_take can receive handler delivery (the
 * module-mode lift); a direct (--soft-mmu) guest cannot, so SIGALRM-driven
 * applets such as BusyBox ping never send probes 2..N under it. */
async function guestHasSignalEngine(bytes) {
	try {
		const mod = await WebAssembly.compile(bytes);
		return WebAssembly.Module.imports(mod).some((imp) =>
			imp.module === 'env' && imp.name === '__x64_host_signal_take');
	} catch {
		return false;
	}
}

async function fetchAsset(id, url, phase, options = {}) {
	const { finalRow = true } = options;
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
			if (finalRow) {
				post({
					type: 'asset', id, label, url: target, phase,
					loaded: result.bytes.byteLength, total: result.total,
					measured: result.measured, done: true,
					ms: result.ms, rate: result.rate,
					status: result.status,
				});
			}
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
	post({ type: 'stage', stage: 'image-inflate' });
	const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* Parse the bytes of one firmware file (a `.c6img.gz` or already-inflated
 * container) into the manifest/blob/modules boot() needs.  Shared by the
 * page-supplied path (HUD upload, cached upload, `?firmware=`) and the default
 * container the Worker downloads itself, so both go through exactly one
 * parser and one module table. */
async function parseFirmwareStart(name, start) {
	/* `raw` means the page sent the cached/downloaded container: no inflate,
	 * no DecompressionStream, no image-inflate stage. */
	const container = start.encoding === 'gzip' ? await inflateGzip(start.bytes) : start.bytes;
	post({ type: 'stage', stage: 'image-parse' });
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
		/* Set by loadDefaultFirmware(): how many bytes the network actually
		 * carried.  0 for a container the page handed over (it was counted
		 * under the page's own asset row). */
		transferBytes: 0,
		url: '',
	};
}

async function loadUploadedFirmware(message) {
	const name = String(message.imageFirmware || 'uploaded.c6img');
	return parseFirmwareStart(name, firmwareStartBytes(message));
}

/* The page's DEFAULT image: it names a URL and the Worker downloads it here,
 * through the same measured, retryable asset path every other boot asset uses
 * (`fetchAsset` -> one row per attempt, `?fail=firmware` injection, and the
 * page's 重试 button replays exactly this URL).  The bytes are the
 * `.c6img.gz` as served (GitHub Pages has no content-encoding negotiation),
 * so the parse is the page-supplied one: sniff gzip, inflate, parse. */
async function loadDefaultFirmware(message) {
	const url = String(message.firmwareUrl || '');
	if (!url) return null;
	const fetched = await fetchAsset('firmware', url, 'firmware');
	const firmware = await parseFirmwareStart(
		String(message.firmwareName || 'image.c6img.gz'),
		firmwareStartBytes({ imageFirmwareBytes: fetched.bytes }));
	firmware.transferBytes = fetched.bytes.byteLength;
	firmware.url = url;
	return firmware;
}

/* The container's `kind:"program"` row, i.e. a wasm module the image installs
 * into its own VFS for execve() (the single-file container's uya-agent).  Its
 * presence means the boot ALREADY has that program: nothing else has to arrive
 * over the network for `uya-agent` to run.  `null` for a `/1` container (no
 * module table) or an image whose rows are all `kind:"image"`.
 *
 * @returns {{path:string, bytes:number, sha256:string}|null}
 */
function firmwareApplicationRow(firmware) {
	const rows = firmware && firmware.manifest && firmware.modules
		&& Array.isArray(firmware.manifest.modules)
		? firmware.manifest.modules
		: null;
	if (!rows || firmware.modules.size === 0) return null;
	const row = rows.find((entry) => entry && entry.kind === 'program');
	if (!row) return null;
	const key = row.path || row.module;
	const bytes = key ? firmware.modules.get(key) : null;
	if (!bytes || !bytes.byteLength) return null;
	return {
		path: String(key),
		bytes: bytes.byteLength,
		sha256: typeof row.sha256 === 'string' ? row.sha256 : '',
	};
}

/* Whichever image this boot uses: bytes from the page (HUD upload, a cached
 * upload, `?firmware=`), the published rootfs resolved through the version
 * manifest, or the container URL this page ships by itself.  `null` means "no
 * firmware": the /1 `image/manifest.json` + `image/image.bin` path, which a
 * page only takes when it configures neither. */
async function loadFirmwareAsset(message) {
	if (message.imageFirmwareBytes) return loadUploadedFirmware(message);
	if (message.rootfsVersionUrl) return loadRootfsFirmware(message);
	if (message.firmwareUrl) return loadDefaultFirmware(message);
	return null;
}

/* The published rootfs, through web/rootfs-cache.mjs: ONE manifest fetch, then
 * either the OPFS container (version match -> zero rootfs requests) or the
 * versioned GitHub asset (verified, atomically published, then used).  The
 * download goes through `fetchAsset('firmware', ...)`, so the overlay's row,
 * `?fail=firmware` and the 重试 button behave exactly as they did when the
 * container was a Pages file.  A manifest that cannot be read while OPFS holds
 * a container boots that container with a loud notice; a manifest that cannot
 * be read with nothing cached falls back to `message.firmwareUrl` only on a dev
 * origin (see rootfsDevAllowed), and otherwise reports a typed failure. */
let rootfsCache = null;
function getRootfsCache() {
	if (rootfsCache === null) {
		try {
			rootfsCache = createRootfsCache({ verifyCached: rootfsVerifyRequested() });
		} catch {
			rootfsCache = false;
		}
	}
	return rootfsCache || null;
}

function rootfsVerifyRequested() {
	try {
		return new URLSearchParams(self.location && self.location.search).has('rootfs_verify');
	} catch {
		return false;
	}
}

/* The manifest URL, resolved to an ABSOLUTE one and made unique per boot.
 *
 * Absolute, because the manifest's container URL is a same-origin relative path
 * (`./image/image-uya.c6img.gz`) and resolving it needs a real base; and unique
 * per boot, because GitHub Pages serves the manifest with
 * `cache-control: max-age=600`.  `streamFetchBytes` already sends
 * `cache: 'no-store'` (that covers the browser's own cache), but a shared/CDN
 * copy that still honours max-age would keep an old `version` string for ten
 * minutes after a deploy -- and a stale version string is exactly what makes
 * the page boot the previous container. */
function rootfsManifestUrl(rel) {
	const raw = String(rel || '');
	if (!raw) return '';
	try {
		const url = new URL(raw, self.location.href);
		url.searchParams.set('boot', String(Date.now()) + '-'
			+ Math.floor(Math.random() * 1e6).toString(36));
		return url.href;
	} catch {
		return raw;
	}
}

async function loadRootfsFirmware(message) {
	const name = String(message.firmwareName || 'rootfs.c6img.gz');
	const cache = getRootfsCache();
	const devFallback = rootfsDevAllowed() && !!message.firmwareUrl;
	const started = now();
	const manifestUrl = rootfsManifestUrl(message.rootfsVersionUrl);
	let loaded;
	try {
		loaded = await loadRootfsImage({
			manifestUrl,
			slot: String(message.rootfsSlot || 'default'),
			cache,
			/* ONE attempt: a failure is expected (offline, a first paint while the
			 * CDN still serves an old page) and rootfs-cache.mjs then decides
			 * between "boot the cached version with a notice" and "there is
			 * nothing to boot".
			 *
			 * This is the WARM path (OPFS already holds the container), and the
			 * version manifest is then the one request the whole boot still
			 * makes -- a few hundred bytes that decide between "cache hit" and
			 * "download 14.9 MB".  It is reported as a measured row on both
			 * paths (the cold one goes through `fetchManifestRetry` below), so
			 * the boot plan never leaves a planned row on "等待". */
			fetchManifest: async (url) => {
				const result = await streamFetchBytes(url);
				post({
					type: 'asset', id: 'rootfs',
					label: ASSET_LABELS.rootfs, url, phase: 'firmware',
					loaded: result.bytes.byteLength, total: result.total,
					measured: result.measured, done: true,
					ms: result.ms, rate: result.rate, status: result.status,
				});
				return new TextDecoder().decode(result.bytes);
			},
			/* Deployed, a cold visitor has no cache to fall back to, so the
			 * manifest goes through the shared measured/retryable asset path
			 * (`?fail=rootfs`, one row, and the 重试 button replays this URL).
			 * On a dev origin the in-tree container is the fallback instead --
			 * an endless retry loop there would be a lie about a missing release. */
			fetchManifestRetry: devFallback
				? null
				: async (url) => new TextDecoder().decode(
					(await fetchAsset('rootfs', url, 'firmware')).bytes),
			/* The BYTES, not the record. `loadRootfsImage` hashes + parses what
			 * this returns (`asBytes(bytes, 'asset bytes')`), while the shared
			 * path resolves to the measured `{ bytes, total, ... }` object --
			 * the same unwrap `fetchManifestRetry` above does.  Returning the
			 * wrapper made every cold deploy boot die with "asset bytes must
			 * be a Uint8Array/ArrayBuffer". */
			fetchAsset: async (url) =>
				(await fetchAsset('firmware', url, 'firmware')).bytes,
			/* The manifest's same-origin dev paths are candidates only off a Pages
			 * origin -- see rootfsDevAllowed(). */
			allowDevUrls: rootfsDevAllowed(),
			inspect: (bytes) => parseFirmwareStart(name, firmwareStartBytes({
				imageFirmwareBytes: bytes,
			})),
			note: (line) => log(line),
			warn: (line) => post({ type: 'log', line: '[rootfs] ' + line }),
		});
	} catch (err) {
		if (!err || err.code !== 'ENOROOTFS') throw err;
		if (!devFallback) throw err;
		post({
			type: 'log',
			line: '[rootfs] ' + err.message + '; dev origin: booting the in-tree '
				+ 'container ' + message.firmwareUrl,
		});
		return loadDefaultFirmware(message);
	}
	const firmware = loaded.container
		|| await parseFirmwareStart(name, firmwareStartBytes({ imageFirmwareBytes: loaded.bytes }));
	firmware.transferBytes = loaded.transferBytes;
	firmware.url = loaded.url;
	firmware.version = loaded.version;
	firmware.rootfs = loaded.source;
	firmware.notice = loaded.notice;
	firmware.ms = now() - started;
	post({
		type: 'stage',
		stage: 'rootfs-' + loaded.source,
		version: loaded.version,
		bytes: loaded.bytes.byteLength,
		transferBytes: loaded.transferBytes,
		url: loaded.url,
	});
	post({
		type: 'asset',
		id: 'firmware',
		label: '镜像 (rootfs ' + loaded.version + ')',
		url: loaded.url,
		phase: 'firmware',
		loaded: loaded.bytes.byteLength,
		total: loaded.bytes.byteLength,
		measured: loaded.source !== 'cache',
		cached: loaded.source === 'cache',
		done: true,
		ms: firmware.ms,
		rate: 0,
		status: 0,
	});
	return firmware;
}

/* Only a tree that actually serves the container next to the page may use it as
 * a fallback: same-origin, and not the deployed Pages origin.  A github.io
 * deploy has no container staged, so this can never silently resurrect it. */
function rootfsDevAllowed() {
	try {
		const here = new URL(self.location.href);
		if (here.protocol !== 'http:' && here.protocol !== 'https:') return true;
		return /(^|\.)github\.io$/i.test(here.hostname) === false;
	} catch {
		return false;
	}
}

/* ---- the kernel, out of OPFS on a warm boot -----------------------------
 *
 * `c6os.wasm` is 543.7 KB of deterministic bytes for a given URL, and it used
 * to be downloaded in full on EVERY boot -- including a reload that restored
 * the 14.9 MB container from OPFS, so the loader showed "来自 OPFS 缓存" for
 * the container and then pulled 543.7 KB of network for the kernel.
 * `web/rootfs-cache.mjs` (its kernel section) keeps the bytes in OPFS and
 * re-validates them for the
 * price of one conditional request (304 => 0 body bytes); the policy and the
 * atomic publish live there, this file only sequences the step and reports the
 * row.
 *
 * The 重试 path is unchanged for the one case that can fail visibly (a real
 * download): `fetchAsset('kernel', ...)` still parks on `waitForRetry()`.  A
 * failed *revalidation probe* is not a failed boot -- the cached kernel is
 * digest-verified -- so it boots from disk and says why. */
let kernelCache = null;
function getKernelCache() {
	if (kernelCache === null) {
		try {
			kernelCache = createKernelCache();
		} catch {
			kernelCache = false;
		}
	}
	return kernelCache || null;
}

/* The one conditional request the kernel cache asks for: 304 means the cached
 * bytes are still what the host serves (no body, nothing to stream), 200 means
 * the asset moved and this response's body IS the new kernel. */
async function revalidateKernel(url, headers) {
	const probe = await streamFetchBytes(url, { headers });
	if (probe.notModified) return probe;
	return {
		notModified: false,
		bytes: probe.bytes,
		measured: probe.measured === true,
		etag: probe.etag || '',
		lastModified: probe.lastModified || '',
	};
}

/* The kernel row in the loading overlay.  A cache hit must not read like a
 * download (see formatAssetRow in load-progress.mjs): the row is renamed,
 * `measured:false` and `cached:true`, and `transferBytes` is 0 -- the number
 * the page's HUD and window.__C6OS_load show. */
function postKernelRow(url, result) {
	const hit = result.source === 'cache' || result.source === 'cache-stale';
	post({
		type: 'asset', id: 'kernel',
		label: hit ? ASSET_LABELS['kernel-cached'] : ASSET_LABELS.kernel,
		url, phase: 'kernel',
		loaded: result.bytes.byteLength, total: result.bytes.byteLength,
		measured: hit ? false : result.measured === true,
		done: true, cached: hit,
		ms: hit ? result.restoreMs : result.ms,
		rate: 0, status: hit ? 304 : 200,
		transferBytes: hit ? 0 : result.transferBytes,
	});
}

/* Fetch (or restore) the kernel.  Returns the same `{bytes}` shape the call
 * sites used before, plus the provenance the meta message and the HUD need:
 * `source`, `transferBytes`, `restoreMs`, the validators and `notice`. */
async function loadKernelAsset(message) {
	const url = String(message.c6osUrl || '');
	const result = await loadKernelBytes({
		url,
		cache: getKernelCache(),
		/* The shared measured/retryable path: one row, `?fail=kernel`, and the
		 * 重试 button replays this URL. */
		fetchBytes: async (target) => fetchAsset('kernel', target, 'kernel',
			/* The OPFS-aware done row is postKernelRow's; see fetchAsset. */
			{ finalRow: false }),
		revalidate: revalidateKernel,
	});
	postKernelRow(url, result);
	if (result.source === 'cache' || result.source === 'cache-stale') {
		log('kernel restored from OPFS cache: ' + result.bytes.byteLength
			+ ' B in ' + Math.round(result.restoreMs) + ' ms, 0 B transferred ('
			+ result.validated + ')'
			+ (result.notice ? '; ' + result.notice : ''));
	} else {
		log('kernel downloaded: ' + result.transferBytes + ' B ('
			+ result.validated + ')'
			+ (result.stored ? ', cached in OPFS' : ', not cached'));
	}
	if (result.notice) post({ type: 'log', line: '[kernel] ' + result.notice });
	return result;
}

async function startNetBridge(message) {
	const relayUrl = String(message.relayUrl ?? message.net?.relayUrl ?? '');
	const dohEndpoints = Array.isArray(message.dohEndpoints)
		? message.dohEndpoints
		: (Array.isArray(message.net?.dohEndpoints) ? message.net.dohEndpoints : undefined);
	post({ type: 'stage', stage: 'net-bridge-start', relay: relayUrl });
	try {
		bridge = await arch.createNet({
			// The nested worker must carry the same asset version as this module;
			// c6os-arch-browser.mjs sits next to this Worker, so its default
			// workerUrl resolves to the same ./net-worker.bundle.js href.
			config: {
				relayUrl,
				dohEndpoints,
			},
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
	arch = createBrowserArch({ sab: message.sab, log });
	tty = arch.createTty();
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
	/* The page GUI rides the same idle hooks the hostdir mount pump does: the
	 * layer is built before the guest exists, so `options.idle` below is in
	 * place before the first connect() can land, and the tty hook is chained
	 * (not replaced) so the hostdir pump keeps its frame slot. */
	startGui(message);
	if (gui) {
		const chained = tty.onIdle || null;
		tty.onIdle = () => {
			if (chained) {
				try { chained(); } catch { /* the tty host must keep working */ }
			}
			pumpGui();
		};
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
	/* The image: a page-supplied container (HUD upload / cached upload /
	 * `?firmware=`), the published rootfs resolved through the version manifest
	 * (web/rootfs-cache.mjs), or the container URL this page ships by itself.
	 * Any of the three replaces the fetched image/manifest.json +
	 * image/image.bin pair entirely; only a page with neither still takes it. */
	const hasFirmware = !!(message.imageFirmwareBytes || message.firmwareUrl
		|| message.rootfsVersionUrl);
	phaseBegin('firmware');
	const firmwareStarted = now();
	const firmware = await loadFirmwareAsset(message);
	if (hasFirmware) phaseDone('firmware', now() - firmwareStarted);
	/* The container's own guest module: a `/2` container carries the lifted
	 * `/bin/busybox` itself, so the default boot needs no separate
	 * `busybox-sh-uya.wasm` transfer.  `guestFromFirmware:false` (an explicit
	 * `?guest=`/uploaded guest) keeps the old separate fetch. */
	const fwGuest = firmware && message.guestFromFirmware !== false
		? firmwareGuestModule(firmware)
		: null;
	/* W4 distribution (docs/wasm-gui-w4-lift-findings.md §6, the "module store,
	 * runtime install" route): a program the container does NOT carry, fetched
	 * here and appended to the parsed firmware, so the guest shell can exec it.
	 * The container itself stays byte-identical -- it is content-addressed and
	 * the deploy gate pins its sha256 -- and a program still being iterated on
	 * cannot be a row of it.  After this, `manifest.modules` has one more
	 * kind:"program" row and `manifest.entries` a 0-byte 0755 file row, which is
	 * exactly how the published container lists the ELF of a module it installs:
	 * the name exists for `ls`/`stat`/ash's PATH search, and the bytes execve
	 * runs come from the store (web/adapter.mjs `_installedProgramFor`).
	 *
	 * `message.extraPrograms` is absent for every boot this page has ever made,
	 * so the tty route is untouched: no fetch, no VFS row, no store row. */
	if (firmware && Array.isArray(message.extraPrograms)) {
		for (const extra of message.extraPrograms) {
			if (!extra || !extra.path || !extra.url) continue;
			post({ type: 'stage', stage: 'fetch' });
			let programBytes = null;
			try {
				const fetched = await streamFetchBytes(extra.url);
				/* `inflateGzipBytes()` answers a measurement record
				 * ({ bytes, total, declared, ms, rate }), not the bytes. */
				programBytes = isGzipStream(fetched.bytes)
					? (await inflateGzipBytes(fetched.bytes, {})).bytes
					: fetched.bytes;
				installExtraProgram(firmware, {
					path: extra.path, bytes: programBytes, argv: extra.argv,
				});
				post({
					type: 'log',
					line: 'program: installed ' + extra.path + ' ('
						+ programBytes.byteLength + ' B from ' + extra.url
						+ (isGzipStream(fetched.bytes) ? ', gzip' : '')
						+ '); execve resolves it from the module store',
				});
			} catch (err) {
				post({
					type: 'log',
					line: 'program: ' + String((err && err.message) || err)
						+ ' -- ' + extra.path + ' NOT installed; the shell will'
						+ ' report command not found',
				});
			}
		}
	}
	/* Set below when the container guest links no signal engine and the
	 * legacy fallback guest does: both the boot guest and the execve
	 * module store then see the fallback bytes. */
	let guestOverrideBytes = null;
	/* The agent module the container already installs (`kind:"program"`): when
	 * that row exists, an out-of-band `agentGzUrl`/`agentUrl` is a duplicate of
	 * bytes this boot is holding anyway, so it is ignored -- and SAID so, with
	 * the row and the URL, instead of silently staging 172.9 MB twice.  A page
	 * that boots a container sends neither field (web/page.js), so this only
	 * fires for a stale config or a hand-made start message. */
	const fwProgram = firmwareApplicationRow(firmware);
	const legacyAgentUrl = String(message.agentGzUrl || message.agentUrl || '');
	const agentFromContainer = !!fwProgram && !!legacyAgentUrl;
	/* The guest URL: the page's own (a `?guest=`/uploaded blob:, or a `/1`
	 * page's configured wasm), or -- when a container boot withheld it -- the
	 * legacy fallback reached for ONLY if the container carries no module
	 * table.  A `/2` container therefore makes zero guest requests. */
	const guestUrl = fwGuest
		? ''
		: String(message.guestUrl || message.guestFallbackUrl || '');
	if (fwGuest && message.guestFallbackUrl) {
		/* A direct container guest links no signal engine: BusyBox ping's
		 * probes 2..N are sent from its SIGALRM handler, which such a guest
		 * can never run.  When the page's legacy fallback guest IS
		 * signal-capable, boot it instead and splice its bytes over the
		 * container row in the module store below, so execve sees the same
		 * guest.  One attempt, no retry modal: failure keeps the container
		 * guest and says so. */
		if (await guestHasSignalEngine(fwGuest.bytes)) {
			post({
				type: 'log',
				line: 'guest: ' + fwGuest.path + ' from the container (signal-capable); '
					+ 'the legacy ' + message.guestFallbackUrl + ' fallback was not requested',
			});
		} else {
			try {
				const fetched = await streamFetchBytes(message.guestFallbackUrl);
				if (fetched.bytes && await guestHasSignalEngine(fetched.bytes)) {
					guestOverrideBytes = fetched.bytes;
					post({
						type: 'log',
						line: 'guest: ' + fwGuest.path + ' from the container links no signal '
							+ 'engine; substituted ' + message.guestFallbackUrl + ' ('
							+ fetched.bytes.byteLength + ' B) for boot + execve',
					});
				} else {
					post({
						type: 'log',
						line: 'guest: ' + fwGuest.path + ' from the container links no signal '
							+ 'engine and the fallback ' + message.guestFallbackUrl
							+ ' is not signal-capable either; keeping the container guest',
					});
				}
			} catch (err) {
				post({
					type: 'log',
					line: 'guest: ' + fwGuest.path + ' from the container links no signal '
						+ 'engine; fallback ' + message.guestFallbackUrl + ' unavailable ('
						+ String((err && err.message) || err) + '); keeping the container guest',
				});
			}
		}
	}
	if (agentFromContainer) {
		post({
			type: 'log',
			line: 'agent module: the container already installs ' + fwProgram.path
				+ ' (kind:"program", ' + fwProgram.bytes + ' B); ignoring the '
				+ 'out-of-band ' + legacyAgentUrl,
		});
	}
	/* Phase order is the user-visible order (see load-progress.mjs):
	 * kernel download -> kernel compile -> guest download -> guest compile ->
	 * image -> instantiate -> shell.  Downloads are streamed and measured;
	 * the compile/instantiate steps are real, unobservable-to-percent steps
	 * whose elapsed time is reported honestly instead of a fake bar. */
	phaseBegin('kernel');
	const kernelStarted = now();
	/* The kernel comes out of OPFS on a warm boot (0 bytes transferred, one
	 * conditional request at most) and is streamed + cached on a cold one; the
	 * row it reports says which (see loadKernelAsset). */
	const kernelFetch = await loadKernelAsset(message);
	const c6osBytes = kernelFetch.bytes;
	phaseDone('kernel', kernelFetch.ms || (now() - kernelStarted));
	const kernelCached = kernelFetch.source === 'cache'
		|| kernelFetch.source === 'cache-stale';

	await measurePhase('kernel-compile', async () => {
		await WebAssembly.compile(c6osBytes);
	});

	phaseBegin('guest');
	const guestStarted = now();
	if (fwGuest) {
		/* No guest download: the bytes arrived with the container.  Report
		 * that row with the module's real size and no invented percentage,
		 * so the overlay says where the guest came from instead of showing
		 * an idle "waiting" row. */
		post({
			type: 'asset', id: 'guest',
			label: '客户机 (镜像内 ' + fwGuest.path + ')',
			url: firmware.url || '', phase: 'guest',
			loaded: (guestOverrideBytes || fwGuest.bytes).byteLength,
			total: (guestOverrideBytes || fwGuest.bytes).byteLength,
			measured: false, carried: true, done: true, ms: 0, rate: 0, status: 0,
		});
	}
	if (!fwGuest && !guestUrl) {
		/* Nothing can supply the guest wasm: no module table in whatever image
		 * this boot has, and no URL from the page.  Failing here is honest --
		 * the alternative is fetchAsset(undefined), which would loop on the
		 * retry gate forever. */
		throw new Error('no guest module: the image carries no kind:"image" '
			+ 'module table and the page sent no guestUrl '
			+ '(a /1 page must configure PAGE.guestUrl)');
	}
	const [guestFetch, agentAsset] = await Promise.all([
		fwGuest ? Promise.resolve(null) : fetchAsset('guest', guestUrl, 'guest'),
		agentFromContainer ? Promise.resolve(null) : loadAgentAsset(message),
	]);
	const guestBytes = guestOverrideBytes || (fwGuest ? fwGuest.bytes : guestFetch.bytes);
	phaseDone('guest', fwGuest ? 0 : now() - guestStarted);

	await measurePhase('guest-compile', async () => {
		await WebAssembly.compile(guestBytes);
	});

	let manifest;
	let blob;
	if (firmware) {
		/* The container already carries the image: no download to measure, so
		 * the phase completes immediately. */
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
	/* Where the image came from: the page's own label for the container
	 * ('default' for the published one, 'upload'/'cache'/'query'), else the
	 * manifest's own `source` (the image reference) on the /1 pair path. */
	const imageSource = firmware
		? String(message.imageSource || (message.imageFirmwareBytes ? 'upload' : 'default'))
		: manifest.source;
	const agentBytes = agentAsset ? agentAsset.bytes : null;
	post({
		type: 'meta',
		image: {
			format: manifest.format,
			entries: manifest.entries.length,
			blobBytes: manifest.blobBytes,
			writable: manifest.writable,
			source: imageSource,
			/* The image reference the container was built from (alpine:3.22),
			 * independent of how it reached this boot. */
			imageRef: typeof manifest.source === 'string' ? manifest.source : '',
			/* null on the /1 pair path; otherwise what actually arrived. */
			firmware: firmware
				? {
					name: firmware.name,
					url: firmware.url || '',
					encoding: firmware.encoding,
					transferBytes: firmware.transferBytes,
					/* The rootfs identity of this boot: the manifest version and
					 * how the bytes reached us ('cache' = zero requests,
					 * 'download' = a version move, 'cache-stale' = offline with
					 * an older version, '' = a page-supplied container). */
					version: firmware.version || '',
					rootfs: firmware.rootfs || '',
					notice: firmware.notice || '',
					containerBytes: firmware.container.byteLength,
					modules: firmware.modules ? firmware.modules.size : 0,
				}
				: null,
		},
		wasm: {
			c6osBytes: c6osBytes.length,
			/* How the kernel reached this boot: `c6osCached` is the OPFS hit,
			 * `c6osTransferBytes` the network bytes it cost (0 on a hit), and
			 * `c6osKernelSource` why (`cache` / `cache-stale` / `download`).
			 * The HUD and window.__C6OS_load read these, so a warm boot can
			 * say "kernel restored from disk" instead of implying a download. */
			c6osCached: kernelCached,
			c6osTransferBytes: kernelFetch.transferBytes || 0,
			c6osRestoreMs: Math.round(kernelFetch.restoreMs || 0),
			c6osKernelSource: kernelFetch.source,
			c6osKernelValidated: kernelFetch.validated || '',
			guestBytes: guestBytes.length,
			agentBytes: agentBytes ? agentBytes.length : 0,
			agentEncoding: agentAsset ? agentAsset.encoding : null,
			agentTransferBytes: agentAsset ? agentAsset.transferBytes : 0,
		},
		/* Which guest wasm this boot really ran, and for a container guest the
		 * evidence that it is the image's own binary (path in the image, module
		 * sha256, and the sha256 of the native ELF it was lifted from). */
		guest: fwGuest
			? {
				source: guestOverrideBytes ? 'fallback-substituted' : 'firmware',
				path: fwGuest.path,
				bytes: guestBytes.length, sha256: guestOverrideBytes ? '' : fwGuest.sha256,
				elfSha256: guestOverrideBytes ? '' : fwGuest.elfSha256,
				needed: guestOverrideBytes ? [] : fwGuest.needed,
			}
			: { source: 'url', path: null, bytes: guestBytes.length, sha256: '', elfSha256: '', needed: [] },
	});
	post({
		type: 'log',
		line: `c6os kernel: ${c6osBytes.length} B (canonical linux_syscall ABI)`
			+ (kernelCached
				? `, restored from OPFS cache in `
					+ `${Math.round(kernelFetch.restoreMs || 0)} ms (0 B transferred`
					+ `${kernelFetch.validated ? ', ' + kernelFetch.validated : ''})`
				: `, ${kernelFetch.transferBytes} B downloaded`)
			+ (kernelFetch.notice ? `; ${kernelFetch.notice}` : ''),
	});
	post({
		type: 'log',
		line: fwGuest
			? (guestOverrideBytes
				? `guest: ${fwGuest.path} replaced by the signal-capable fallback guest `
					+ `(${guestBytes.length} B) for boot + execve; the container's own `
					+ `direct guest (${fwGuest.bytes.byteLength} B) cannot run SIGALRM handlers`
				: `guest: ${fwGuest.path} module ${guestBytes.length} B from the image container ` +
					`(sha256 ${String(fwGuest.sha256).slice(0, 16)}…, lifted from ELF sha256 ` +
					`${String(fwGuest.elfSha256).slice(0, 16)}…, needed ` +
					`${JSON.stringify(fwGuest.needed || [])}); no separate guest download`)
			: `guest: x64lang x86_64 wasm, ${guestBytes.length} B, imports [linux.syscall]`,
	});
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
			`${manifest.blobBytes} B image blob, tmpfs ${manifest.writable.join(' ')}`,
	});
	if (firmware) {
		post({
			type: 'log',
			line: `image: ${firmware.url ? 'container ' + firmware.url : 'firmware ' + firmware.name} ` +
				`(${firmware.encoding}, ${firmware.fileBytes.byteLength} B file` +
				(firmware.transferBytes ? ` / ${firmware.transferBytes} B transferred` : '') +
				` -> ${firmware.container.byteLength} B container, ` +
				`${firmware.meta.entries} entries, ${firmware.meta.blobBytes} B blob, ` +
				`${firmware.modules ? firmware.modules.size : 0} installed module(s)` +
				(firmware.manifest.source ? `, image ${firmware.manifest.source}` : '') + ')',
		});
	}

	/* The adapter's `fs` is the MountedFs facade: the image VFS is the default
	 * backend and a page-granted host directory can be mounted on top of it
	 * (see hostdir-mount.mjs).  The arch factory wraps instead of editing
	 * ImageFs, which keeps the image table the single source of truth for the
	 * rootfs. */
	mountedFs = arch.createFs(manifest, blob, { log });
	const fs = mountedFs;
	/* A mount command may already be waiting (the page can grant a directory
	 * while the guest is still booting): service it before the guest starts. */
	pumpHostControl();
	const image = { manifest, blob };
	/* The terminal name the guest gets: `?term=` on the page (forwarded as
	 * `message.term`, the tests use the same field) or the browser terminal's
	 * own value.  The shape check is not cosmetic: envp is a list of strings
	 * joined with `=`, so anything else could smuggle in a second entry. */
	const termName = typeof message.term === 'string'
		&& /^[A-Za-z0-9._-]{1,40}$/.test(message.term)
		? message.term
		: 'xterm-256color';
	/* One additive field on the existing stage message: the page ignores it, a
	 * reader (and the arch acceptance) gets the descriptor of exactly the
	 * module that built this boot's host bindings. */
	post({ type: 'stage', stage: 'instantiate', arch: arch.describe() });
	phaseBegin('instantiate');
	const instantiateStarted = now();
	/* The execve module store must see the same substituted guest the boot
	 * process runs, or execve('/bin/busybox') swaps the direct container
	 * guest back in.  Copy the Map/object and splice the override bytes
	 * over the container row's key. */
	const modulesForRuntime = !guestOverrideBytes || !fwGuest
		? (firmware && firmware.modules)
		: (() => {
			const copy = firmware.modules instanceof Map
				? new Map(firmware.modules)
				: { ...firmware.modules };
			if (copy instanceof Map) copy.set(fwGuest.path, guestOverrideBytes);
			else copy[fwGuest.path] = guestOverrideBytes;
			return copy;
		})();

	rt = await createRuntime({
		c6osWasm: c6osBytes,
		guestWasm: guestBytes,
		agentWasm: agentBytes || undefined,
		agentWasmEncoding: agentAsset ? agentAsset.encoding : undefined,
		agentWasmTransferBytes: agentAsset ? agentAsset.transferBytes : 0,
		image,
		/* PATH must contain /usr/local/bin: the single container installs
		 * `uya-agent` there, and that is the name a user types at the prompt.
		 * The adapter's default (/bin:/sbin:/usr/bin:/usr/sbin) would make the
		 * bare name "not found" and leave only the absolute path working.
		 * The rest is what a real terminal hands its shell, and the image has
		 * no /etc/profile to supply it: the TUI reads TERM for its colour
		 * depth and its scroll gate (src/term/tui/frame.uya, mp4svg.uya), the
		 * agent reads HOME for its session directory and SHELL for the
		 * `/tty` pane's command.  With an empty TERM the agent still runs,
		 * but it silently picks its 16-colour palette and the "no SU" scroll
		 * path, which is wrong for the browser terminal it is drawn on. */
		envp: ['PATH=/usr/local/bin:/bin:/sbin:/usr/bin:/usr/sbin',
			'HOME=/root',
			'SHELL=/bin/sh',
			`TERM=${termName}`,
			'COLORTERM=truecolor',
		],
		/* Installed modules from a /2 firmware: a store the adapter resolves
		 * execve/dlopen through.  Undefined for every /1 image, which keeps the
		 * old behaviour exactly. */
		modules: firmware && firmware.modules
			? { manifest: firmware.manifest, modules: modulesForRuntime }
			: null,
		fs,
		tty,
		/* The default boot's first process is the image's own interactive
		 * shell: give it a controlling terminal (a pty slave whose master is
		 * this page's SAB) instead of the console object, which has no session
		 * and therefore no job control.  See adapter.mjs _installConsolePty. */
		consolePty: true,
		net: net || null,
		/* The GUI pump needs a frame slot inside a blocking wait (a Wayland
		 * client parks in recvfrom, and the Worker's message queue never runs
		 * while rt.run() holds the thread).  Only installed when the page asked
		 * for a GUI: without `guiSab` this object stays exactly the options the
		 * terminal-only boot has always passed. */
		...(gui ? { idle: pumpGui } : {}),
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
	/* One last GUI pass: a client that exited mid-frame still has replies the
	 * server owes it, and the page must see its window close rather than keep
	 * a canvas up for a process that is gone. */
	pumpGui();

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
		/* The GUI keeps its own pump here: with the guest gone this is what
		 * detaches a dead endpoint and tells the page to drop the canvas. */
		pumpGui();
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
			pumpGui();
			post({ type: 'echo', sab: snapshot() });
		} else if (message.type === 'hostdir-status') {
			post({ type: 'hostdir-status', mounts: mountSummary() });
		} else if (message.type === 'gui-input') {
			/* Input bytes ride the SAB ring (a booted Worker does not drain its
			 * message queue); this message is the wake-up, and — when the ring
			 * was full, or a harness posts an event directly — the payload. */
			if (!gui) return;
			if (message.ev || message.kind) guiInput(message);
			pumpGui();
		} else if (message.type === 'gui-status') {
			const snap = guiSnapshot();
			if (snap) post(snap);
		} else if (message.type === 'gui-close' || message.type === 'gui-focus') {
			if (gui) {
				gui.input({
					kind: message.type === 'gui-close' ? 6 : 5,
					win: message.win | 0,
				});
				pumpGui();
			}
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
			/* The page is going away: stop pumping the GUI so the pixel ring is
			 * never written again (the page's SAB dies with the tab anyway). */
			gui = null;
			guiServer = null;
		}
	} catch (err) {
		console.error('[worker] fatal: ' + (err && err.stack ? err.stack : err));
		post({ type: 'error', error: String((err && err.message) || err) });
	}
};
